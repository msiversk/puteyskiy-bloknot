import React, { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  BookOpen,
  Download,
  FileText,
  Loader2,
  Pin,
  Plus,
  Search,
  Settings,
  WifiOff,
  X,
} from 'lucide-react';
import { DEFAULT_RAILWAY_RULES, DictionaryRule } from './data/railwayDictionary';
import {
  AppSettings,
  createEmptyNote,
  DEFAULT_SETTINGS,
  deleteNote,
  generateId,
  getAllNotes,
  getNoteDisplayTitle,
  loadDictionaryRules,
  loadSettings,
  NoteItem,
  saveDictionaryRules,
  saveNote,
  saveNotesBatch,
  saveSettings,
  updateRemarkWithGrace,
  WhisperModelId,
} from './storage/db';
import {
  clearOfflineModelCache,
  getCachedModelsMap,
  ModelProgressState,
  whisperClient,
} from './services/whisperClient';
import { decodeAndCleanForWhisper } from './utils/audio';
import { requestPersistentStorage } from './utils/deviceProfile';
import {
  appendSegmentsToGroups,
  computeNoteSummary,
  getNotePreviewText,
  parseDictationToSegments,
} from './utils/inspectionParser';
import { applyRailwayCorrection, buildWhisperPrompt } from './utils/railwayCorrector';
import { NoteEditor, UndoSnapshot } from './components/NoteEditor';

// Lazy-load secondary modals to minimize startup JS bundle on weak Android phones
const DictionaryModal = lazy(() =>
  import('./components/DictionaryModal').then((m) => ({ default: m.DictionaryModal }))
);
const SettingsModal = lazy(() =>
  import('./components/SettingsModal').then((m) => ({ default: m.SettingsModal }))
);
const ShareModal = lazy(() =>
  import('./components/ShareModal').then((m) => ({ default: m.ShareModal }))
);

export const App: React.FC = () => {
  const [notes, setNotes] = useState<NoteItem[]>([]);
  const [activeNoteId, setActiveNoteId] = useState<string | null>(null);
  const [newlyCreatedNoteId, setNewlyCreatedNoteId] = useState<string | null>(null);
  const [mobileEditorOpen, setMobileEditorOpen] = useState(false);
  const [rules, setRules] = useState<DictionaryRule[]>(DEFAULT_RAILWAY_RULES);
  const [settings, setSettings] = useState<AppSettings>(DEFAULT_SETTINGS);
  const [searchQuery, setSearchQuery] = useState('');

  const [isOnline, setIsOnline] = useState(
    typeof navigator !== 'undefined' ? navigator.onLine : true
  );
  const [cachedModels, setCachedModels] = useState<Record<WhisperModelId, boolean>>({
    'onnx-community/whisper-small': false,
    'onnx-community/whisper-base': false,
    'onnx-community/whisper-tiny': false,
  });
  const [modelState, setModelState] = useState<ModelProgressState>(whisperClient.state);
  const [isTranscribing, setIsTranscribing] = useState(false);
  const [undoSnapshot, setUndoSnapshot] = useState<UndoSnapshot | null>(null);

  // In-memory safety buffer for the last failed audio blob so dictation isn't lost on error
  const [failedAudio, setFailedAudio] = useState<{ noteId: string; blob: Blob } | null>(null);

  const [openModal, setOpenModal] = useState<'dictionary' | 'settings' | 'share' | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const toastTimerRef = useRef<number | null>(null);

  // Debounced IndexedDB note persistence (prevents eMMC stutter on budget Android)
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
    saveNotesBatch(items).catch(() => {
      items.forEach((n) => saveNote(n).catch(() => {}));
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
    toastTimerRef.current = window.setTimeout(() => setToast(null), 3600);
  }, []);

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', settings.theme);
  }, [settings.theme]);

  const refreshCachedModels = useCallback(async () => {
    const map = await getCachedModelsMap();
    setCachedModels(map);
  }, []);

  // Initial load from IndexedDB + single-pass cache check + storage persistence request
  useEffect(() => {
    let mounted = true;
    (async () => {
      const [loadedNotes, loadedRules, loadedSettings] = await Promise.all([
        getAllNotes(),
        loadDictionaryRules(),
        loadSettings(),
      ]);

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
                  text: 'Просадка 18 мм, закрытие пути',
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
        await saveNote(starter);
        setNotes([starter]);
        setActiveNoteId(starter.id);
      } else {
        setNotes(loadedNotes);
        setActiveNoteId(loadedNotes[0].id);
      }

      setRules(loadedRules);
      setSettings(loadedSettings);
      await refreshCachedModels();
      requestPersistentStorage().catch(() => {});
    })();

    const unsubscribe = whisperClient.subscribe((next) => {
      setModelState(next);
      if (next.phase === 'ready') {
        refreshCachedModels();
      }
    });

    const onOnline = () => setIsOnline(true);
    const onOffline = () => setIsOnline(false);
    const onFlush = () => flushPendingSaves();

    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    window.addEventListener('pagehide', onFlush);
    document.addEventListener('visibilitychange', onFlush);

    return () => {
      mounted = false;
      flushPendingSaves();
      unsubscribe();
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
      window.removeEventListener('pagehide', onFlush);
      document.removeEventListener('visibilitychange', onFlush);
    };
  }, [flushPendingSaves, refreshCachedModels]);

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
      return displayTitle.includes(q) || body.includes(q);
    });
  }, [notes, searchQuery]);

  const isSelectedModelCached = cachedModels[settings.selectedModel];

  // ---------- NOTES CRUD ----------

  const handleCreateNote = async () => {
    const fresh = createEmptyNote();
    await saveNote(fresh);
    setNotes((prev) => [fresh, ...prev]);
    setActiveNoteId(fresh.id);
    setNewlyCreatedNoteId(fresh.id);
    setUndoSnapshot(null);
    setMobileEditorOpen(true);
  };

  const handleUpdateNote = useCallback(
    (noteId: string, patch: Partial<NoteItem>) => {
      setNotes((prev) => {
        const next = prev
          .map((n) => (n.id === noteId ? { ...n, ...patch, updatedAt: Date.now() } : n))
          .sort((a, b) => {
            if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
            return b.updatedAt - a.updatedAt;
          });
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
    await deleteNote(noteId);
    setNotes((prev) => {
      const remaining = prev.filter((n) => n.id !== noteId);
      if (activeNoteId === noteId) {
        setActiveNoteId(remaining[0]?.id ?? null);
        setMobileEditorOpen(false);
      }
      return remaining;
    });
    if (undoSnapshot?.noteId === noteId) setUndoSnapshot(null);
    if (failedAudio?.noteId === noteId) setFailedAudio(null);
    notify('Заметка удалена');
  };

  const applyDictionaryToNote = useCallback(
    (note: NoteItem, rulesToUse: DictionaryRule[], silentIfNoChanges = false) => {
      const allTerms = new Set<string>();
      let changed = false;

      const nextGroups = note.groups.map((g) => ({
        ...g,
        remarks: g.remarks.map((r) => {
          const res = applyRailwayCorrection(r.text, rulesToUse);
          res.appliedTerms.forEach((t) => allTerms.add(t));
          if (res.text !== r.text) {
            changed = true;
            return updateRemarkWithGrace(r, res.text);
          }
          return r;
        }),
      }));

      if (!changed) {
        if (!silentIfNoChanges) notify('По словарю исправлений не найдено');
        return;
      }

      handleUpdateNote(note.id, { groups: nextGroups });
      const terms = Array.from(allTerms);
      const preview = terms.slice(0, 4).join(', ');
      notify(
        preview
          ? `Исправлено по словарю: ${preview}${terms.length > 4 ? '…' : ''}`
          : 'Заметка исправлена по путейскому словарю'
      );
    },
    [handleUpdateNote, notify]
  );

  // ---------- SETTINGS, DICTIONARY & FULL JOURNAL BACKUP ----------

  const handleUpdateSettings = async (patch: Partial<AppSettings>) => {
    const next = { ...settings, ...patch };
    setSettings(next);
    await saveSettings(next);
  };

  const handleChangeRules = async (nextRules: DictionaryRule[]) => {
    setRules(nextRules);
    await saveDictionaryRules(nextRules);
  };

  const handleQuickLearnWord = async (wrongPattern: string, rightTerm: string) => {
    const newRule: DictionaryRule = {
      id: `custom-${generateId()}`,
      patterns: [wrongPattern],
      replacement: rightTerm,
      category: 'custom',
      description: 'Добавлено из заметки',
      enabled: true,
      isCustom: true,
    };
    const nextRules = [newRule, ...rules];
    await handleChangeRules(nextRules);

    if (activeNote) {
      applyDictionaryToNote(activeNote, nextRules, true);
    }
    notify(`Запомнено: «${wrongPattern}» → «${rightTerm}»`);
  };

  const handleDownloadModel = async (modelId: WhisperModelId) => {
    try {
      const alreadyCached = cachedModels[modelId];
      await whisperClient.loadModel(modelId, !isOnline && alreadyCached);
      await refreshCachedModels();
      notify('Офлайн-модель установлена и готова к работе без сети');
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Ошибка загрузки модели');
    }
  };

  const handleClearModelCache = async () => {
    whisperClient.reset();
    await clearOfflineModelCache();
    await refreshCachedModels();
    notify('Кэш офлайн-модели очищен');
  };

  const handleExportBackup = () => {
    flushPendingSaves();
    const payload = JSON.stringify(
      {
        version: 2,
        exportedAt: new Date().toISOString(),
        notes,
        customRules: rules.filter((r) => r.isCustom),
        profile: settings.profile,
      },
      null,
      2
    );
    const blob = new Blob([payload], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    const dateStamp = new Date().toISOString().slice(0, 10);
    a.download = `puteyskiy-bloknot-backup-${dateStamp}.json`;
    a.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    notify(`Сохранена копия: осмотров ${notes.length}`);
  };

  const handleImportBackup = async (file: File) => {
    try {
      const text = await file.text();
      const parsed = JSON.parse(text);
      const incomingNotes: NoteItem[] = Array.isArray(parsed.notes) ? parsed.notes : [];
      if (incomingNotes.length === 0) {
        notify('В файле резервной копии не найдено осмотров');
        return;
      }

      const existingIds = new Set(notes.map((n) => n.id));
      const toAdd = incomingNotes.filter((n) => n && typeof n.id === 'string' && Array.isArray(n.groups));
      await saveNotesBatch(toAdd);

      const reloaded = await getAllNotes();
      setNotes(reloaded);
      if (!activeNoteId && reloaded[0]) setActiveNoteId(reloaded[0].id);

      if (Array.isArray(parsed.customRules) && parsed.customRules.length > 0) {
        const mergedCustom = [...parsed.customRules, ...rules.filter((r) => !r.isCustom)];
        await handleChangeRules(mergedCustom);
      }

      const addedNew = toAdd.filter((n) => !existingIds.has(n.id)).length;
      notify(`Восстановлено осмотров: ${toAdd.length} (новых: ${addedNew})`);
    } catch {
      notify('Не удалось прочитать файл резервной копии');
    }
  };

  // ---------- OFFLINE DICTATION WITH FAILED-AUDIO RETRY SAFETY ----------

  const runTranscriptionForNote = useCallback(
    async (targetNote: NoteItem, blob: Blob) => {
      setIsTranscribing(true);
      try {
        const cleanedAudio = await decodeAndCleanForWhisper(blob, settings.windFilter);
        if (!cleanedAudio.hasSpeech) {
          setFailedAudio({ noteId: targetNote.id, blob });
          notify('Сильный шум или тишина — попробуйте «Повторить» или продиктуйте заново');
          return;
        }

        const wasCached = cachedModels[settings.selectedModel];
        const rawText = await whisperClient.transcribe(
          cleanedAudio.pcm,
          settings.selectedModel,
          !isOnline && wasCached,
          buildWhisperPrompt(rules)
        );
        if (!wasCached) {
          await refreshCachedModels();
        }

        const segments = parseDictationToSegments(rawText, rules, settings.autoCorrect);
        if (segments.length === 0) {
          setFailedAudio({ noteId: targetNote.id, blob });
          notify('Речь не разобрана (шум/ветер) — можно нажать «Повторить»');
          return;
        }

        // Clear retry buffer on successful recognition
        setFailedAudio(null);

        const prevGroupsCopy = targetNote.groups.map((g) => ({
          ...g,
          remarks: g.remarks.map((r) => ({ ...r })),
        }));

        const appended = appendSegmentsToGroups(targetNote.groups, segments, Date.now());
        handleUpdateNote(targetNote.id, { groups: appended.groups });
        setUndoSnapshot({ noteId: targetNote.id, previousGroups: prevGroupsCopy });

        const appliedTerms = Array.from(new Set(segments.flatMap((s) => s.appliedTerms)));
        const addedCount = appended.addedRemarkIds.length;
        if (appliedTerms.length > 0) {
          notify(
            `Добавлено: ${addedCount || 1} · словарь: ${appliedTerms.slice(0, 3).join(', ')}`
          );
        } else {
          notify(
            addedCount > 1 ? `Добавлено замечаний: ${addedCount}` : 'Замечание добавлено'
          );
        }
      } catch (err) {
        setFailedAudio({ noteId: targetNote.id, blob });
        notify(
          err instanceof Error
            ? `${err.message} (можно нажать «Повторить»)`
            : 'Ошибка расшифровки — нажмите «Повторить»'
        );
      } finally {
        setIsTranscribing(false);
      }
    },
    [
      cachedModels,
      handleUpdateNote,
      isOnline,
      notify,
      refreshCachedModels,
      rules,
      settings.autoCorrect,
      settings.selectedModel,
      settings.windFilter,
    ]
  );

  const handleDictationCaptured = useCallback(
    async (blob: Blob) => {
      if (!activeNote) return;
      setFailedAudio(null);
      await runTranscriptionForNote(activeNote, blob);
    },
    [activeNote, runTranscriptionForNote]
  );

  const handleRetryFailedAudio = useCallback(async () => {
    if (!activeNote || !failedAudio || failedAudio.noteId !== activeNote.id) return;
    await runTranscriptionForNote(activeNote, failedAudio.blob);
  }, [activeNote, failedAudio, runTranscriptionForNote]);

  const handleUndoLastDictation = () => {
    if (!undoSnapshot || !activeNote || undoSnapshot.noteId !== activeNote.id) return;
    handleUpdateNote(activeNote.id, { groups: undoSnapshot.previousGroups });
    setUndoSnapshot(null);
    notify('Последняя диктовка отменена');
  };

  return (
    <div className={`app-shell ${mobileEditorOpen ? 'mobile-editor-open' : ''}`}>
      {/* LEFT SIDEBAR: NOTES LIST */}
      <aside className="sidebar">
        <header className="topbar">
          <div className="brand">
            <div className="brand-badge">ПШ</div>
            <div className="brand-text">
              <div className="brand-title">Путейский Блокнот</div>
              <div className="brand-sub">Осмотр пути и ИССО · офлайн</div>
            </div>
          </div>

          <div className="icon-actions">
            <button
              className="icon-btn"
              onClick={() => setOpenModal('dictionary')}
              title="Путейский словарь"
              aria-label="Путейский словарь"
            >
              <BookOpen size={19} />
            </button>

            <button
              className="icon-btn"
              onClick={() => setOpenModal('settings')}
              title="Настройки"
              aria-label="Настройки"
            >
              <Settings size={19} />
            </button>
          </div>
        </header>

        {/* Download banner shown ONLY while selected model is NOT cached yet */}
        {modelState.phase === 'downloading' ? (
          <div
            className="offline-banner downloading"
            onClick={() => setOpenModal('settings')}
          >
            <div className="offline-banner-left">
              <Loader2 size={16} className="spin" />
              <span>Загрузка офлайн-голоса: {modelState.percent}%</span>
            </div>
            <span className="offline-banner-action">Детали</span>
          </div>
        ) : !isSelectedModelCached ? (
          <div className="offline-banner" onClick={() => setOpenModal('settings')}>
            <div className="offline-banner-left">
              {isOnline ? <Download size={16} /> : <WifiOff size={16} />}
              <span>
                {isOnline
                  ? 'Скачайте офлайн-модель 1 раз по Wi-Fi'
                  : 'Нет сети · скачайте модель по Wi-Fi'}
              </span>
            </div>
            <span className="offline-banner-action">Скачать</span>
          </div>
        ) : null}

        {/* Search notes */}
        <div className="search-wrap">
          <Search size={16} className="search-icon" />
          <input
            className="search-input"
            placeholder="Поиск (стрелка, мост, км, ПК, дефект...)"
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

        {/* Notes list */}
        <div className="notes-list">
          {filteredNotes.length === 0 ? (
            <div className="empty-state">
              <FileText size={36} />
              <h3>{searchQuery ? 'Ничего не найдено' : 'Нет заметок'}</h3>
              <p>
                {searchQuery
                  ? 'Попробуйте другой запрос или очистите поиск.'
                  : 'Создайте заметку осмотра и продиктуйте замечания.'}
              </p>
            </div>
          ) : (
            filteredNotes.map((note) => {
              const sum = computeNoteSummary(note.groups);
              const preview = getNotePreviewText(note);
              const dateStr = new Date(note.updatedAt).toLocaleDateString('ru-RU', {
                day: '2-digit',
                month: '2-digit',
                hour: '2-digit',
                minute: '2-digit',
              });
              return (
                <button
                  key={note.id}
                  type="button"
                  className={`note-card ${note.id === activeNoteId ? 'active' : ''}`}
                  onClick={() => {
                    setActiveNoteId(note.id);
                    setNewlyCreatedNoteId(null);
                    setMobileEditorOpen(true);
                  }}
                >
                  <div className="note-card-head">
                    <div className="note-card-title">
                      {note.pinned && <Pin size={13} style={{ color: 'var(--accent)' }} />}
                      <span>{getNoteDisplayTitle(note)}</span>
                    </div>
                    <span className="note-card-date">{dateStr}</span>
                  </div>
                  <div className="note-card-preview">
                    {preview || 'Пустая заметка — нажмите, чтобы начать осмотр...'}
                  </div>
                  {sum.totalRemarks > 0 && (
                    <div className="note-card-stats">
                      <span className="stat-chip">Замечаний: {sum.totalRemarks}</span>
                      {sum.restrictionsCount > 0 && (
                        <span className="stat-chip restriction">
                          Огр/ОДР: {sum.restrictionsCount}
                        </span>
                      )}
                      {sum.closuresCount > 0 && (
                        <span className="stat-chip alert">Закр: {sum.closuresCount}</span>
                      )}
                    </div>
                  )}
                </button>
              );
            })
          )}
        </div>

        {/* Create new note button */}
        <div className="list-fab-bar">
          <button
            type="button"
            className="btn-primary"
            style={{ flex: 1 }}
            onClick={handleCreateNote}
          >
            <Plus size={20} />
            Новая заметка
          </button>
        </div>
      </aside>

      {/* RIGHT MAIN PANE: STRUCTURED NOTE EDITOR */}
      <main className="main-pane">
        {activeNote ? (
          <NoteEditor
            note={activeNote}
            autoFocusTitle={newlyCreatedNoteId === activeNote.id}
            isModelCached={isSelectedModelCached}
            isOnline={isOnline}
            isTranscribing={isTranscribing}
            fieldMode={settings.fieldMode}
            windFilter={settings.windFilter}
            soundVolume={settings.soundVolume}
            undoSnapshot={undoSnapshot}
            hasFailedAudioRetry={failedAudio?.noteId === activeNote.id}
            onBack={() => setMobileEditorOpen(false)}
            onToggleFieldMode={() => handleUpdateSettings({ fieldMode: !settings.fieldMode })}
            onToggleWindFilter={() => {
              const next = !settings.windFilter;
              handleUpdateSettings({ windFilter: next });
              notify(next ? 'Фильтр ветра и поездов включён' : 'Фильтр ветра выключен');
            }}
            onUpdateNote={(patch) => handleUpdateNote(activeNote.id, patch)}
            onDeleteNote={() => handleDeleteNote(activeNote.id)}
            onApplyDictionaryToNote={() => applyDictionaryToNote(activeNote, rules)}
            onQuickLearnWord={handleQuickLearnWord}
            onDictationCaptured={handleDictationCaptured}
            onRetryFailedAudio={handleRetryFailedAudio}
            onUndoLastDictation={handleUndoLastDictation}
            onOpenShare={() => setOpenModal('share')}
            onOpenSettings={() => setOpenModal('settings')}
            onNotify={notify}
          />
        ) : (
          <div className="empty-state">
            <FileText size={42} />
            <h3>Выберите или создайте осмотр</h3>
            <p>
              Все заметки и путейский словарь хранятся прямо в телефоне и работают без интернета.
            </p>
            <button className="btn-primary" onClick={handleCreateNote}>
              <Plus size={19} />
              Новая заметка
            </button>
          </div>
        )}
      </main>

      {/* LAZY MODALS */}
      <Suspense fallback={null}>
        {openModal === 'dictionary' && (
          <DictionaryModal
            rules={rules}
            onChangeRules={handleChangeRules}
            onClose={() => setOpenModal(null)}
            onNotify={notify}
          />
        )}

        {openModal === 'settings' && (
          <SettingsModal
            settings={settings}
            notesCount={notes.length}
            isOnline={isOnline}
            cachedModels={cachedModels}
            modelState={modelState}
            onUpdateSettings={handleUpdateSettings}
            onDownloadModel={handleDownloadModel}
            onClearModelCache={handleClearModelCache}
            onExportBackup={handleExportBackup}
            onImportBackup={handleImportBackup}
            onClose={() => setOpenModal(null)}
          />
        )}

        {openModal === 'share' && activeNote && (
          <ShareModal
            note={activeNote}
            profile={settings.profile}
            onClose={() => setOpenModal(null)}
            onNotify={notify}
          />
        )}
      </Suspense>

      {toast && <div className="toast">{toast}</div>}
    </div>
  );
};

export default App;
