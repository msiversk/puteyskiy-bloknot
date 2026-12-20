import React, { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  FileText,
  Plus,
  RefreshCw,
  Search,
  Settings,
  ShieldCheck,
  X,
} from 'lucide-react';
import { DEFAULT_RAILWAY_RULES } from './data/railwayDictionary';
import {
  AppSettings,
  createEmptyNote,
  DEFAULT_SETTINGS,
  deleteNote,
  generateId,
  getAllNotes,
  getNoteDisplayTitle,
  loadAutoBackupSnapshot,
  loadSettings,
  NoteItem,
  saveAutoBackupSnapshot,
  saveNote,
  saveNotesBatch,
  saveSettings,
} from './storage/db';
import {
  appendSegmentsToGroups,
  getNotePreviewText,
  parseDictationToSegments,
} from './utils/inspectionParser';
import { shareOrDownloadFile, triggerBlobDownload } from './utils/exportNote';
import { applyReadyPwaUpdate, watchForPwaUpdate } from './utils/pwaUpdate';
import { NoteEditor, UndoSnapshot } from './components/NoteEditor';
import { NoteListItem } from './components/NoteListItem';
import { ConfirmDeleteModal } from './components/ConfirmDeleteModal';

const SettingsModal = lazy(() =>
  import('./components/SettingsModal').then((m) => ({ default: m.SettingsModal }))
);
const ShareModal = lazy(() =>
  import('./components/ShareModal').then((m) => ({ default: m.ShareModal }))
);

export const App: React.FC = () => {
  const [notes, setNotes] = useState<NoteItem[]>([]);
  const [activeNoteId, setActiveNoteId] = useState<string | null>(null);
  const [mobileEditorOpen, setMobileEditorOpen] = useState(false);
  const [settings, setSettings] = useState<AppSettings>(DEFAULT_SETTINGS);
  const [searchQuery, setSearchQuery] = useState('');

  const [undoStack, setUndoStack] = useState<UndoSnapshot[]>([]);
  const [openModal, setOpenModal] = useState<'settings' | 'share' | null>(null);
  const [shareNoteId, setShareNoteId] = useState<string | null>(null);
  const [deleteConfirmNoteId, setDeleteConfirmNoteId] = useState<string | null>(null);
  const [selectedListNoteId, setSelectedListNoteId] = useState<string | null>(null);
  const [swipedListNoteId, setSwipedListNoteId] = useState<string | null>(null);
  const [openingNoteId, setOpeningNoteId] = useState<string | null>(null);
  const openTimerRef = useRef<number | null>(null);
  const [isDesktopViewport, setIsDesktopViewport] = useState(() =>
    typeof window !== 'undefined' ? window.matchMedia('(min-width: 860px)').matches : false
  );
  const [showIosBrowserHint, setShowIosBrowserHint] = useState(() => {
    try {
      if (typeof window === 'undefined' || typeof navigator === 'undefined') return false;
      const isIos = /iPhone|iPad|iPod/i.test(navigator.userAgent);
      const isStandalone =
        window.matchMedia?.('(display-mode: standalone)').matches ||
        Boolean((navigator as unknown as { standalone?: boolean }).standalone);
      const dismissed = window.localStorage?.getItem('pb_ios_hint_dismissed') === '1';
      return isIos && !isStandalone && !dismissed;
    } catch {
      return false;
    }
  });
  const [toast, setToast] = useState<string | null>(null);
  const toastTimerRef = useRef<number | null>(null);
  const [updateReady, setUpdateReady] = useState(false);
  const [updateBannerDismissed, setUpdateBannerDismissed] = useState(false);
  const [backupReminderSnoozed, setBackupReminderSnoozed] = useState(() => {
    try {
      const until = Number(window.localStorage?.getItem('pb_backup_remind_snooze_until') || '0');
      return Number.isFinite(until) && until > Date.now();
    } catch {
      return false;
    }
  });

  const notesRef = useRef<NoteItem[]>([]);
  notesRef.current = notes;
  const pendingSavesRef = useRef<Map<string, NoteItem>>(new Map());
  const saveTimerRef = useRef<number | null>(null);

  const flushPendingSaves = useCallback(() => {
    if (saveTimerRef.current) {
      window.clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    const items = Array.from(pendingSavesRef.current.values());
    if (items.length === 0) return;
    pendingSavesRef.current.clear();
    saveNotesBatch(items)
      .then(() => {
        void saveAutoBackupSnapshot(notesRef.current);
      })
      .catch(() => {
        Promise.all(items.map((n) => saveNote(n))).catch(() => {
          setToast('Ошибка сохранения — проверьте свободное место на телефоне');
        });
      });
  }, []);

  const scheduleNoteSave = useCallback(
    (note: NoteItem) => {
      pendingSavesRef.current.set(note.id, note);
      if (saveTimerRef.current) window.clearTimeout(saveTimerRef.current);
      saveTimerRef.current = window.setTimeout(flushPendingSaves, 350);
    },
    [flushPendingSaves]
  );

  const notify = useCallback((msg: string) => {
    setToast(msg);
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setToast(null), 3400);
  }, []);

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', settings.theme);
  }, [settings.theme]);

  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return;
    const mq = window.matchMedia('(min-width: 860px)');
    const onChange = (e: MediaQueryListEvent) => setIsDesktopViewport(e.matches);
    setIsDesktopViewport(mq.matches);
    if (typeof mq.addEventListener === 'function') {
      mq.addEventListener('change', onChange);
      return () => mq.removeEventListener('change', onChange);
    }
    mq.addListener(onChange);
    return () => mq.removeListener(onChange);
  }, []);

  useEffect(() => {
    return () => {
      if (openTimerRef.current) window.clearTimeout(openTimerRef.current);
    };
  }, []);

  // Quietly watch for new PWA versions in the background (never interrupts active dictation)
  useEffect(() => {
    return watchForPwaUpdate(() => {
      setUpdateReady(true);
    });
  }, []);

  useEffect(() => {
    let mounted = true;
    (async () => {
      let rawLoadedNotes: NoteItem[] = [];
      let loadedSettings: AppSettings = { ...DEFAULT_SETTINGS };
      try {
        [rawLoadedNotes, loadedSettings] = await Promise.all([
          getAllNotes(),
          loadSettings(),
        ]);
      } catch {
        if (mounted) {
          setToast('Хранилище браузера временно недоступно — данные сохраняются только в текущей вкладке');
        }
      }

      if (!mounted) return;

      let loadedNotes = rawLoadedNotes;
      // Automatic recovery from internal snapshot if main notes store was emptied unexpectedly
      if (loadedNotes.length === 0) {
        try {
          const snapshot = await loadAutoBackupSnapshot();
          if (snapshot && snapshot.notes.length > 0) {
            await saveNotesBatch(snapshot.notes);
            loadedNotes = await getAllNotes();
          }
        } catch {
          // ignore
        }
      }

      if (!mounted) return;

      if (loadedNotes.length === 0) {
        const now = Date.now();
        const starter: NoteItem = {
          id: generateId(),
          title: 'Пример осмотра пути',
          createdAt: now,
          updatedAt: now,
          pinned: false,
          groups: [
            {
              id: generateId(),
              objectName: 'Стрелочный перевод №5',
              createdAt: now,
              remarks: [
                {
                  id: generateId(),
                  text: 'По ПШ уширение +6 мм',
                  createdAt: now,
                },
                {
                  id: generateId(),
                  text: 'По ПШВ вертикальный износ остряка 7 мм, ограничение скорости 40 км/ч',
                  createdAt: now,
                },
              ],
            },
            {
              id: generateId(),
              objectName: '142 км ПК3',
              createdAt: now,
              remarks: [
                {
                  id: generateId(),
                  text: 'Просадка 38 мм, закрытие пути',
                  createdAt: now,
                },
                {
                  id: generateId(),
                  text: 'Выплеск в стыке Р65, записать в ПУ-28',
                  createdAt: now,
                },
              ],
            },
          ],
        };
        try {
          await saveNote(starter);
        } catch {
          // Allow working in-memory if storage quota is full or private mode blocks IndexedDB
        }
        setNotes([starter]);
        setActiveNoteId(starter.id);
      } else {
        setNotes(loadedNotes);
        setActiveNoteId(loadedNotes[0].id);
      }

      setSettings(loadedSettings);

      // Protect local notes against iOS 7-day cleanup
      if (typeof navigator !== 'undefined' && navigator.storage?.persist) {
        navigator.storage.persist().catch(() => {});
      }
    })();

    const onFlush = () => flushPendingSaves();
    window.addEventListener('pagehide', onFlush);
    document.addEventListener('visibilitychange', onFlush);

    return () => {
      mounted = false;
      flushPendingSaves();
      window.removeEventListener('pagehide', onFlush);
      document.removeEventListener('visibilitychange', onFlush);
    };
  }, [flushPendingSaves]);

  const activeNote = useMemo(
    () => notes.find((n) => n.id === activeNoteId) ?? null,
    [notes, activeNoteId]
  );

  const filteredNotes = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return notes;
    return notes.filter((n) => {
      const displayTitle = getNoteDisplayTitle(n).toLowerCase();
      const body = getNotePreviewText(n).toLowerCase();
      const d = new Date(n.createdAt);
      const shortDate = `${String(d.getDate()).padStart(2, '0')}.${String(d.getMonth() + 1).padStart(2, '0')}.${d.getFullYear()}`;
      const longDate = d
        .toLocaleDateString('ru-RU', { day: 'numeric', month: 'long', year: 'numeric' })
        .toLowerCase();
      return (
        displayTitle.includes(q) ||
        body.includes(q) ||
        shortDate.includes(q) ||
        longDate.includes(q)
      );
    });
  }, [notes, searchQuery]);

  // ---------- NOTES CRUD ----------

  const handleCreateNote = async () => {
    const fresh = createEmptyNote();
    try {
      await saveNote(fresh);
    } catch {
      notify('Хранилище переполнено — осмотр открыт в памяти');
    }
    setNotes((prev) => [fresh, ...prev]);
    setActiveNoteId(fresh.id);
    setUndoStack([]);
    setMobileEditorOpen(true);
  };

  const handleUpdateNote = useCallback(
    (noteId: string, patch: Partial<NoteItem>, options?: { preserveUndo?: boolean }) => {
      if (!options?.preserveUndo) {
        setUndoStack((prev) => prev.filter((item) => item.noteId !== noteId));
      }
      setNotes((prev) => {
        const isPinOnly = Object.keys(patch).length === 1 && 'pinned' in patch;
        const next = prev
          .map((n) =>
            n.id === noteId
              ? { ...n, ...patch, updatedAt: isPinOnly ? n.updatedAt : Date.now() }
              : n
          )
          .sort((a, b) => {
            if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
            return b.updatedAt - a.updatedAt;
          });
        notesRef.current = next;
        const updated = next.find((n) => n.id === noteId);
        if (updated) {
          scheduleNoteSave(updated);
        }
        return next;
      });
    },
    [scheduleNoteSave]
  );

  const handleDeleteNote = async (noteId: string) => {
    pendingSavesRef.current.delete(noteId);
    try {
      await deleteNote(noteId);
    } catch {
      notify('Не удалось удалить осмотр из хранилища');
      return;
    }
    const remaining = notesRef.current.filter((n) => n.id !== noteId);
    notesRef.current = remaining;
    setNotes(remaining);
    if (activeNoteId === noteId) {
      setActiveNoteId(remaining[0]?.id ?? null);
      setMobileEditorOpen(false);
    }
    // Always sync internal backup snapshot (including empty []) so deleted notes never resurrect on reload!
    void saveAutoBackupSnapshot(remaining);
    setUndoStack((prev) => prev.filter((item) => item.noteId !== noteId));
    notify('Осмотр удалён');
  };

  // ---------- SETTINGS & BACKUP ----------

  const handleUpdateSettings = async (patch: Partial<AppSettings>) => {
    const next = { ...settings, ...patch };
    setSettings(next);
    try {
      await saveSettings(next);
    } catch {
      // Non-fatal in private mode / quota-exceeded storage
    }
  };

  const handleExportBackup = async () => {
    flushPendingSaves();
    const payload = JSON.stringify(
      {
        version: 2,
        exportedAt: new Date().toISOString(),
        notes,
      },
      null,
      2
    );
    const blob = new Blob([payload], { type: 'application/json' });
    const dateStamp = new Date().toISOString().slice(0, 10);
    const filename = `putevoy-bloknot-backup-${dateStamp}.json`;

    const res = await shareOrDownloadFile(blob, filename, 'application/json');
    if (res.status === 'cancelled') return;
    if (res.status === 'needs-gesture') {
      triggerBlobDownload(blob, filename);
    }

    const now = Date.now();
    await handleUpdateSettings({ lastBackupAt: now });
    notify(
      res.status === 'shared'
        ? `Копия готова (${notes.length} осм.) — сохраните в «Файлы» или Telegram`
        : `Сохранена копия: осмотров ${notes.length}`
    );
  };

  const handleImportBackup = async (file: File) => {
    try {
      // FileReader fallback for older iOS Safari < 14.1 and Android Chrome < 76 (no Blob.prototype.text)
      const text =
        typeof file.text === 'function'
          ? await file.text()
          : await new Promise<string>((resolve, reject) => {
              const reader = new FileReader();
              reader.onload = () => resolve(String(reader.result ?? ''));
              reader.onerror = () => reject(reader.error ?? new Error('FileReader error'));
              reader.readAsText(file);
            });
      const parsed = JSON.parse(text);
      const incomingNotes: NoteItem[] = Array.isArray(parsed.notes) ? parsed.notes : [];
      if (incomingNotes.length === 0) {
        notify('В файле резервной копии не найдено осмотров');
        return;
      }

      const existingIds = new Set(notes.map((n) => n.id));
      const toAdd = incomingNotes.filter(
        (n) => n && typeof n.id === 'string' && Array.isArray(n.groups)
      );
      await saveNotesBatch(toAdd);

      const reloaded = await getAllNotes();
      setNotes(reloaded);
      void saveAutoBackupSnapshot(reloaded);
      if (!activeNoteId && reloaded[0]) setActiveNoteId(reloaded[0].id);

      const addedNew = toAdd.filter((n) => !existingIds.has(n.id)).length;
      notify(`Восстановлено осмотров: ${toAdd.length} (новых: ${addedNew})`);
    } catch {
      notify('Не удалось прочитать файл резервной копии');
    }
  };

  // ---------- INSTANT AUTOMATIC RAILWAY PARSING OF DICTATED TEXT ----------

  const handleDictationFinished = useCallback(
    (
      rawText: string,
      options?: { forceNewObject?: boolean; silent?: boolean; sessionId?: string }
    ) => {
      const currentNote = notesRef.current.find((n) => n.id === activeNoteId);
      if (!currentNote) return;

      const segments = parseDictationToSegments(rawText, DEFAULT_RAILWAY_RULES, true);
      if (segments.length === 0) {
        if (!options?.silent) {
          notify('Речь не разобрана — попробуйте ещё раз');
        }
        return;
      }

      if (options?.forceNewObject && segments.length > 0) {
        if (segments[0].objectName) {
          segments[0] = { ...segments[0], isExplicitSection: true };
        } else if (segments[0].remarkText) {
          // Split custom non-dictionary object header + defect on first ",", ".", "—", or ":"
          // e.g. "Южная горловина, ослабли стыковые болты" -> header "Южная горловина" + remark "Ослабли стыковые болты"
          const rawFirst = segments[0].remarkText.trim();
          const splitMatch = /^([^.,:—–-]{2,64})\s*[.,:—–-]\s+(.+)$/.exec(rawFirst);
          if (splitMatch && splitMatch[2].trim()) {
            const rest = splitMatch[2].trim();
            const capRest = /^[а-яё]/.test(rest[0]) ? rest[0].toUpperCase() + rest.slice(1) : rest;
            segments[0] = {
              ...segments[0],
              objectName: splitMatch[1].trim(),
              remarkText: capRest,
              isExplicitSection: true,
            };
          } else {
            segments[0] = {
              ...segments[0],
              objectName: rawFirst,
              remarkText: '',
              isExplicitSection: true,
            };
          }
        }
      }

      const prevGroupsCopy = currentNote.groups.map((g) => ({
        ...g,
        remarks: g.remarks.map((r) => ({ ...r })),
      }));

      const appended = appendSegmentsToGroups(currentNote.groups, segments, Date.now());
      handleUpdateNote(currentNote.id, { groups: appended.groups }, { preserveUndo: true });
      // Flush immediately after voice dictation so sudden mobile app swipe-close never loses spoken remarks
      window.setTimeout(() => flushPendingSaves(), 0);

      // Push per-commit snapshot (last 5 commits) so Undo reverts ONLY the last added item, never wiping 12 items at once!
      setUndoStack((prev) => [
        ...prev.filter((item) => item.noteId === currentNote.id).slice(-4),
        {
          noteId: currentNote.id,
          sessionId: options?.sessionId,
          previousGroups: prevGroupsCopy,
        },
      ]);

      if (options?.silent) return;

      const addedCount = appended.addedRemarkIds.length;
      const addedGroups = appended.addedGroupIds.length;
      if (addedCount > 1) {
        notify(`Добавлено замечаний: ${addedCount}`);
      } else if (addedCount === 1) {
        notify('Замечание добавлено');
      } else if (addedGroups > 0) {
        notify('Добавлен новый объект');
      }
    },
    [activeNoteId, handleUpdateNote, flushPendingSaves, notify]
  );

  const handleUndoLastDictation = () => {
    if (!activeNote) return;
    const noteUndoItems = undoStack.filter((item) => item.noteId === activeNote.id);
    if (noteUndoItems.length === 0) return;
    const last = noteUndoItems[noteUndoItems.length - 1];
    handleUpdateNote(activeNote.id, { groups: last.previousGroups }, { preserveUndo: true });
    setUndoStack((prev) => {
      const idx = prev.lastIndexOf(last);
      if (idx === -1) return prev;
      return [...prev.slice(0, idx), ...prev.slice(idx + 1)];
    });
    notify('Последний шаг диктовки отменён');
  };

  return (
    <div
      className={`app-shell font-${settings.fontSize} ${mobileEditorOpen ? 'mobile-editor-open' : ''}`}
    >
      {/* LEFT SIDEBAR: CLEAN TELEGRAM-STYLE INSPECTIONS LIST */}
      <aside className="sidebar">
        <header className="topbar tg-topbar">
          <div className="tg-brand-title">Путевой Блокнот</div>

          <button
            className="icon-btn tg-settings-btn"
            onClick={() => setOpenModal('settings')}
            title="Настройки и памятка"
            aria-label="Настройки и памятка"
          >
            <Settings size={21} />
          </button>
        </header>

        {/* Search notes */}
        <div className="search-wrap tg-search-wrap">
          <Search size={15} className="search-icon" />
          <input
            className="search-input tg-search-input"
            placeholder="Поиск по осмотрам и участкам…"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
          />
          {searchQuery && (
            <button
              className="search-clear"
              onClick={() => setSearchQuery('')}
              aria-label="Очистить поиск"
            >
              <X size={16} />
            </button>
          )}
        </div>

        {/* Calm 1-tap PWA update strip when a fresh version is ready in background */}
        {updateReady && !updateBannerDismissed && (
          <div className="pwa-update-banner">
            <div className="pwa-update-banner-text">
              <RefreshCw size={15} />
              <span>Вышла новая версия блокнота</span>
            </div>
            <div className="pwa-update-banner-actions">
              <button
                type="button"
                className="pwa-update-apply-btn"
                onClick={() => void applyReadyPwaUpdate(flushPendingSaves)}
              >
                Обновить
              </button>
              <button
                type="button"
                className="icon-btn"
                style={{ height: 28, minWidth: 28, padding: 0 }}
                onClick={() => setUpdateBannerDismissed(true)}
                aria-label="Скрыть уведомление об обновлении"
              >
                <X size={15} />
              </button>
            </div>
          </div>
        )}

        {/* Gentle 14-day backup reminder (only when >= 5 notes & no recent external backup) */}
        {!backupReminderSnoozed &&
          notes.length >= 5 &&
          (!settings.lastBackupAt ||
            Date.now() - settings.lastBackupAt > 14 * 24 * 60 * 60 * 1000) && (
            <div className="backup-remind-banner">
              <div className="backup-remind-text">
                <ShieldCheck size={15} />
                <span>Накопилось {notes.length} осм. — сохраните резервную копию</span>
              </div>
              <div className="pwa-update-banner-actions">
                <button
                  type="button"
                  className="backup-remind-btn"
                  onClick={() => void handleExportBackup()}
                >
                  Сохранить
                </button>
                <button
                  type="button"
                  className="icon-btn"
                  style={{ height: 28, minWidth: 28, padding: 0 }}
                  onClick={() => {
                    setBackupReminderSnoozed(true);
                    try {
                      window.localStorage?.setItem(
                        'pb_backup_remind_snooze_until',
                        String(Date.now() + 7 * 24 * 60 * 60 * 1000)
                      );
                    } catch {
                      // ignore
                    }
                  }}
                  aria-label="Напомнить позже"
                >
                  <X size={15} />
                </button>
              </div>
            </div>
          )}

        {/* Gentle one-time iOS Safari hint (only when NOT running as installed Home Screen PWA) */}
        {showIosBrowserHint && notes.length > 0 && (
          <div className="ios-safari-hint">
            <span
              style={{ flex: 1, cursor: 'pointer' }}
              onClick={() => setOpenModal('settings')}
            >
              Открыто в Safari: добавьте иконку на экран «Домой», чтобы iPhone не удалял осмотры
              после 7 дней простоя.
            </span>
            <button
              type="button"
              className="icon-btn"
              style={{ height: 28, minWidth: 28, padding: 0 }}
              onClick={() => {
                setShowIosBrowserHint(false);
                try {
                  window.localStorage?.setItem('pb_ios_hint_dismissed', '1');
                } catch {
                  // ignore
                }
              }}
              aria-label="Скрыть подсказку"
            >
              <X size={15} />
            </button>
          </div>
        )}

        {/* Notes list */}
        <div
          className="notes-list tg-notes-list"
          onScroll={() => {
            if (swipedListNoteId) setSwipedListNoteId(null);
          }}
          onClick={() => {
            if (selectedListNoteId) setSelectedListNoteId(null);
            if (swipedListNoteId) setSwipedListNoteId(null);
          }}
        >
          {filteredNotes.length === 0 ? (
            <div className="empty-state">
              <FileText size={38} />
              <h3>{searchQuery ? 'Ничего не найдено' : 'Нет осмотров'}</h3>
              <p>
                {searchQuery
                  ? 'Попробуйте другой запрос или очистите поиск.'
                  : 'Нажмите «+ Новый осмотр» внизу, чтобы начать.'}
              </p>
            </div>
          ) : (
            filteredNotes.map((note) => (
              <NoteListItem
                key={note.id}
                note={note}
                isActive={note.id === activeNoteId}
                isOpening={note.id === openingNoteId}
                isSelectedForAction={note.id === selectedListNoteId}
                hasAnySelection={selectedListNoteId !== null}
                isSwipedOpen={note.id === swipedListNoteId}
                hasAnySwipeOpen={swipedListNoteId !== null}
                vibrationEnabled={settings.vibrationEnabled}
                onOpen={() => {
                  if (openTimerRef.current) {
                    window.clearTimeout(openTimerRef.current);
                    openTimerRef.current = null;
                  }
                  setSwipedListNoteId(null);
                  setOpeningNoteId(note.id);
                  openTimerRef.current = window.setTimeout(() => {
                    openTimerRef.current = null;
                    setActiveNoteId(note.id);
                    setSelectedListNoteId(null);
                    setOpeningNoteId(null);
                    setMobileEditorOpen(true);
                  }, 190);
                }}
                onSelectForAction={() => {
                  setSwipedListNoteId(null);
                  setSelectedListNoteId(note.id);
                }}
                onClearSelection={() => setSelectedListNoteId(null)}
                onSwipeOpen={() => {
                  setSelectedListNoteId(null);
                  setSwipedListNoteId(note.id);
                }}
                onSwipeClose={() => setSwipedListNoteId(null)}
                onTogglePin={() => {
                  const nextPinned = !note.pinned;
                  handleUpdateNote(note.id, { pinned: nextPinned });
                  notify(nextPinned ? 'Осмотр закреплён вверху' : 'Осмотр откреплён');
                }}
                onShare={() => {
                  setShareNoteId(note.id);
                  setOpenModal('share');
                }}
                onRequestDelete={() => {
                  if (openTimerRef.current) {
                    window.clearTimeout(openTimerRef.current);
                    openTimerRef.current = null;
                    setOpeningNoteId(null);
                  }
                  setDeleteConfirmNoteId(note.id);
                }}
              />
            ))
          )}
        </div>

        {/* Clean docked bottom button (never overlaps right-side counters) */}
        <div className="list-bottom-dock">
          <button
            type="button"
            className="btn-primary list-new-btn"
            onClick={handleCreateNote}
          >
            <Plus size={20} />
            Новый осмотр
          </button>
        </div>
      </aside>

      {/* RIGHT MAIN PANE: SIMPLE NOTE EDITOR */}
      <main className="main-pane">
        {activeNote ? (
          <NoteEditor
            note={activeNote}
            autoFocusTitle={false}
            isEditorVisible={mobileEditorOpen || isDesktopViewport}
            fontSize={settings.fontSize}
            soundVolume={settings.soundVolume}
            vibrationEnabled={settings.vibrationEnabled}
            keepScreenAwake={settings.keepScreenAwake}
            undoSnapshot={
              undoStack.filter((item) => item.noteId === activeNote.id).slice(-1)[0] ?? null
            }
            onBack={() => setMobileEditorOpen(false)}
            onUpdateNote={(patch) => handleUpdateNote(activeNote.id, patch)}
            onRequestDeleteNote={() => setDeleteConfirmNoteId(activeNote.id)}
            onDictationFinished={handleDictationFinished}
            onUndoLastDictation={handleUndoLastDictation}
            onOpenShare={() => {
              setShareNoteId(activeNote.id);
              setOpenModal('share');
            }}
            onNotify={notify}
          />
        ) : (
          <div className="empty-state">
            <FileText size={42} />
            <h3>Выберите или создайте осмотр</h3>
            <p>Нажмите «Новый осмотр», чтобы диктовать замечания голосом.</p>
            <button className="btn-primary" onClick={handleCreateNote}>
              <Plus size={20} />
              Новый осмотр
            </button>
          </div>
        )}
      </main>

      {/* LAZY MODALS */}
      <Suspense fallback={null}>
        {openModal === 'settings' && (
          <SettingsModal
            settings={settings}
            notesCount={notes.length}
            onUpdateSettings={handleUpdateSettings}
            onExportBackup={handleExportBackup}
            onImportBackup={handleImportBackup}
            onBeforeReload={flushPendingSaves}
            onNotify={notify}
            onClose={() => setOpenModal(null)}
          />
        )}

        {openModal === 'share' &&
          (() => {
            const targetNote =
              notes.find((n) => n.id === shareNoteId) ?? activeNote;
            if (!targetNote) return null;
            return (
              <ShareModal
                note={targetNote}
                onClose={() => {
                  setOpenModal(null);
                  setShareNoteId(null);
                }}
                onNotify={notify}
              />
            );
          })()}
      </Suspense>

      {/* UNIFIED CUSTOM DELETE CONFIRMATION DIALOG */}
      {deleteConfirmNoteId &&
        (() => {
          const targetNote = notes.find((n) => n.id === deleteConfirmNoteId);
          if (!targetNote) return null;
          return (
            <ConfirmDeleteModal
              note={targetNote}
              onCancel={() => setDeleteConfirmNoteId(null)}
              onConfirm={() => {
                setDeleteConfirmNoteId(null);
                setSelectedListNoteId(null);
                setSwipedListNoteId(null);
                handleDeleteNote(targetNote.id);
              }}
            />
          );
        })()}

      {toast && <div className="toast">{toast}</div>}
    </div>
  );
};

export default App;
