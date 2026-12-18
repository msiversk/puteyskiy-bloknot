import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  BookPlus,
  ChevronDown,
  ChevronLeft,
  ChevronUp,
  ClipboardList,
  FolderPlus,
  Highlighter,
  Loader2,
  Mic,
  MoreVertical,
  Pin,
  Plus,
  RotateCcw,
  Share2,
  Square,
  Sun,
  Trash2,
  Undo2,
  Wand2,
  Wind,
  X,
} from 'lucide-react';
import { QUICK_INSERT_CHIPS } from '../data/railwayDictionary';
import {
  DEFAULT_PASSPORT,
  formatDefaultDateTitle,
  generateId,
  INSPECTION_TYPE_LABELS,
  InspectionGroup,
  InspectionPassport,
  InspectionRemark,
  InspectionType,
  NoteItem,
  updateRemarkWithGrace,
} from '../storage/db';
import {
  ActiveRecorder,
  formatDuration,
  playRecordBeep,
  prepareBeepAudio,
  startAudioRecording,
} from '../utils/audio';
import {
  computeNoteSummary,
  detectRemarkSeverity,
  formatTimeHM,
} from '../utils/inspectionParser';
import { useScreenWakeLock } from '../utils/wakeLock';

export interface UndoSnapshot {
  noteId: string;
  previousGroups: InspectionGroup[];
}

interface NoteEditorProps {
  note: NoteItem;
  autoFocusTitle?: boolean;
  isModelCached: boolean;
  isOnline: boolean;
  isTranscribing: boolean;
  fieldMode: boolean;
  windFilter: boolean;
  soundVolume: number;
  undoSnapshot: UndoSnapshot | null;
  hasFailedAudioRetry: boolean;
  onBack: () => void;
  onToggleFieldMode: () => void;
  onToggleWindFilter: () => void;
  onUpdateNote: (patch: Partial<NoteItem>) => void;
  onDeleteNote: () => void;
  onApplyDictionaryToNote: () => void;
  onQuickLearnWord: (wrongPattern: string, rightTerm: string) => void;
  onDictationCaptured: (blob: Blob) => Promise<void>;
  onRetryFailedAudio: () => Promise<void>;
  onUndoLastDictation: () => void;
  onOpenShare: () => void;
  onOpenSettings: () => void;
  onNotify: (msg: string) => void;
}

const MAX_RECORDING_SEC = 120;
const WARN_RECORDING_SEC = 90;

/**
 * Auto-growing textarea with ResizeObserver mounted ONCE (no churn on every keystroke).
 */
const AutoTextarea: React.FC<{
  value: string;
  disabled?: boolean;
  placeholder?: string;
  fieldMode?: boolean;
  onChange: (val: string) => void;
  onFocus?: () => void;
  onSelectText?: (selected: string) => void;
  textareaRef?: (el: HTMLTextAreaElement | null) => void;
}> = ({
  value,
  disabled,
  placeholder,
  fieldMode,
  onChange,
  onFocus,
  onSelectText,
  textareaRef,
}) => {
  const localRef = useRef<HTMLTextAreaElement | null>(null);

  const resize = () => {
    const el = localRef.current;
    if (!el || !el.offsetWidth) return;
    el.style.height = 'auto';
    el.style.height = `${el.scrollHeight}px`;
  };

  // Mount ResizeObserver ONCE for container width changes / orientation / mobile open
  useEffect(() => {
    const el = localRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => resize());
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Recalculate height on text or font-size change without recreating observer
  useEffect(() => {
    resize();
    const raf = requestAnimationFrame(resize);
    return () => cancelAnimationFrame(raf);
  }, [value, fieldMode]);

  const handleSelect = () => {
    const el = localRef.current;
    if (!el || !onSelectText) return;
    const start = el.selectionStart ?? 0;
    const end = el.selectionEnd ?? 0;
    if (end > start) {
      onSelectText(el.value.slice(start, end).trim());
    }
  };

  return (
    <textarea
      ref={(el) => {
        localRef.current = el;
        textareaRef?.(el);
      }}
      className="remark-input"
      rows={1}
      value={value}
      disabled={disabled}
      placeholder={placeholder}
      onFocus={onFocus}
      onSelect={handleSelect}
      onMouseUp={handleSelect}
      onTouchEnd={handleSelect}
      onChange={(e) => onChange(e.target.value)}
    />
  );
};

export const NoteEditor: React.FC<NoteEditorProps> = ({
  note,
  autoFocusTitle,
  isModelCached,
  isOnline,
  isTranscribing,
  fieldMode,
  windFilter,
  soundVolume,
  undoSnapshot,
  hasFailedAudioRetry,
  onBack,
  onToggleFieldMode,
  onToggleWindFilter,
  onUpdateNote,
  onDeleteNote,
  onApplyDictionaryToNote,
  onQuickLearnWord,
  onDictationCaptured,
  onRetryFailedAudio,
  onUndoLastDictation,
  onOpenShare,
  onOpenSettings,
  onNotify,
}) => {
  const titleInputRef = useRef<HTMLInputElement | null>(null);
  const recorderRef = useRef<ActiveRecorder | null>(null);
  const timerRef = useRef<number | null>(null);
  const remarkInputRefs = useRef<Map<string, HTMLTextAreaElement>>(new Map());
  const longPressTimerRef = useRef<number | null>(null);
  const longPressStartPos = useRef<{ x: number; y: number } | null>(null);

  // Direct DOM refs for 0-rerender audio level bars (fixes 60 FPS lag on weak Android)
  const meterFillRef = useRef<HTMLDivElement | null>(null);
  const buttonLevelRef = useRef<HTMLDivElement | null>(null);
  const highNoiseRef = useRef(false);
  const stopRef = useRef<() => void>(() => {});

  const [isRecording, setIsRecording] = useState(false);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [highNoise, setHighNoise] = useState(false);
  const [confirmCancel, setConfirmCancel] = useState(false);
  const cancelConfirmTimerRef = useRef<number | null>(null);

  const [passportOpen, setPassportOpen] = useState(false);
  const [activeRemarkId, setActiveRemarkId] = useState<string | null>(null);
  const [learnRemarkId, setLearnRemarkId] = useState<string | null>(null);
  const [learnWrong, setLearnWrong] = useState('');
  const [learnRight, setLearnRight] = useState('');
  const [selectedWord, setSelectedWord] = useState('');
  const [overflowOpen, setOverflowOpen] = useState(false);

  const isLocked = isRecording || isTranscribing;
  const passport: InspectionPassport = note.passport ?? DEFAULT_PASSPORT;

  useEffect(() => {
    const release = useScreenWakeLock(fieldMode || isRecording);
    return () => release();
  }, [fieldMode, isRecording]);

  useEffect(() => {
    if (autoFocusTitle && !note.title && titleInputRef.current) {
      titleInputRef.current.focus();
    }
  }, [autoFocusTitle, note.id, note.title]);

  useEffect(() => {
    setActiveRemarkId(null);
    setLearnRemarkId(null);
    setOverflowOpen(false);
    setPassportOpen(false);
    setConfirmCancel(false);
    return () => {
      if (timerRef.current) window.clearInterval(timerRef.current);
      if (cancelConfirmTimerRef.current) window.clearTimeout(cancelConfirmTimerRef.current);
      if (recorderRef.current) {
        recorderRef.current.cancel();
        recorderRef.current = null;
      }
    };
  }, [note.id]);

  const summary = useMemo(() => computeNoteSummary(note.groups), [note.groups]);

  const numberedGroups = useMemo(() => {
    let counter = 0;
    return note.groups.map((group) => ({
      group,
      items: group.remarks.map((remark) => {
        counter += 1;
        return { num: counter, remark };
      }),
    }));
  }, [note.groups]);

  const visibleGroups = useMemo(() => {
    if (!isLocked) return numberedGroups;
    if (numberedGroups.length <= 2) return numberedGroups;
    return numberedGroups.slice(-2);
  }, [isLocked, numberedGroups]);

  // ---------- LONG-PRESS NEUTRAL HIGHLIGHT ----------

  const startLongPress = (e: React.PointerEvent, onTrigger: () => void) => {
    if (isLocked) return;
    longPressStartPos.current = { x: e.clientX, y: e.clientY };
    if (longPressTimerRef.current) window.clearTimeout(longPressTimerRef.current);
    longPressTimerRef.current = window.setTimeout(() => {
      longPressTimerRef.current = null;
      if (typeof navigator !== 'undefined' && 'vibrate' in navigator) {
        try {
          navigator.vibrate(20);
        } catch {
          // ignore
        }
      }
      onTrigger();
    }, 480);
  };

  const moveLongPress = (e: React.PointerEvent) => {
    if (!longPressStartPos.current || !longPressTimerRef.current) return;
    const dx = Math.abs(e.clientX - longPressStartPos.current.x);
    const dy = Math.abs(e.clientY - longPressStartPos.current.y);
    if (dx > 8 || dy > 8) {
      window.clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
  };

  const cancelLongPress = () => {
    if (longPressTimerRef.current) {
      window.clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
    longPressStartPos.current = null;
  };

  // ---------- GROUP, PASSPORT & REMARK MUTATIONS ----------

  const updatePassport = (patch: Partial<InspectionPassport>) => {
    onUpdateNote({
      passport: { ...passport, ...patch },
    });
  };

  const toggleGroupHighlight = (groupId: string) => {
    const target = note.groups.find((g) => g.id === groupId);
    const nextState = !target?.highlighted;
    onUpdateNote({
      groups: note.groups.map((g) =>
        g.id === groupId ? { ...g, highlighted: nextState } : g
      ),
    });
    onNotify(nextState ? 'Блок выделен' : 'Выделение блока снято');
  };

  const toggleRemarkHighlight = (groupId: string, remarkId: string) => {
    let nextState = false;
    onUpdateNote({
      groups: note.groups.map((g) => {
        if (g.id !== groupId) return g;
        return {
          ...g,
          remarks: g.remarks.map((r) => {
            if (r.id !== remarkId) return r;
            nextState = !r.highlighted;
            return { ...r, highlighted: nextState };
          }),
        };
      }),
    });
    onNotify(nextState ? 'Замечание выделено' : 'Выделение снято');
  };

  const handleRenameGroup = (groupId: string, objectName: string) => {
    onUpdateNote({
      groups: note.groups.map((g) => (g.id === groupId ? { ...g, objectName } : g)),
    });
  };

  const handleEditRemark = (groupId: string, remarkId: string, newText: string) => {
    onUpdateNote({
      groups: note.groups.map((g) => {
        if (g.id !== groupId) return g;
        return {
          ...g,
          remarks: g.remarks.map((r) =>
            r.id === remarkId ? updateRemarkWithGrace(r, newText) : r
          ),
        };
      }),
    });
  };

  const handleDeleteRemark = (groupId: string, remarkId: string) => {
    const nextGroups = note.groups
      .map((g) =>
        g.id === groupId
          ? { ...g, remarks: g.remarks.filter((r) => r.id !== remarkId) }
          : g
      )
      .filter((g) => g.remarks.length > 0 || g.objectName.trim().length > 0);
    onUpdateNote({ groups: nextGroups });
    if (activeRemarkId === remarkId) setActiveRemarkId(null);
  };

  const handleDeleteGroup = (groupId: string) => {
    onUpdateNote({ groups: note.groups.filter((g) => g.id !== groupId) });
  };

  const handleAddManualRemark = (targetGroupId?: string) => {
    const now = Date.now();
    const newRemark: InspectionRemark = {
      id: generateId(),
      text: '',
      createdAt: now,
    };

    let nextGroups: InspectionGroup[];
    if (targetGroupId) {
      nextGroups = note.groups.map((g) =>
        g.id === targetGroupId ? { ...g, remarks: [...g.remarks, newRemark] } : g
      );
    } else if (note.groups.length > 0) {
      const lastIdx = note.groups.length - 1;
      nextGroups = note.groups.map((g, idx) =>
        idx === lastIdx ? { ...g, remarks: [...g.remarks, newRemark] } : g
      );
    } else {
      nextGroups = [
        {
          id: generateId(),
          objectName: '',
          createdAt: now,
          remarks: [newRemark],
        },
      ];
    }

    onUpdateNote({ groups: nextGroups });
    setActiveRemarkId(newRemark.id);
    requestAnimationFrame(() => {
      remarkInputRefs.current.get(newRemark.id)?.focus();
    });
  };

  const handleAddManualObject = () => {
    const now = Date.now();
    const newGroup: InspectionGroup = {
      id: generateId(),
      objectName: 'Стрелочный перевод №',
      createdAt: now,
      remarks: [{ id: generateId(), text: '', createdAt: now }],
    };
    onUpdateNote({ groups: [...note.groups, newGroup] });
    setActiveRemarkId(newGroup.remarks[0].id);
  };

  const insertChipIntoActiveRemark = (snippet: string) => {
    if (!activeRemarkId) return;
    const el = remarkInputRefs.current.get(activeRemarkId);
    for (const g of note.groups) {
      const r = g.remarks.find((item) => item.id === activeRemarkId);
      if (!r) continue;
      const start = el?.selectionStart ?? r.text.length;
      const end = el?.selectionEnd ?? r.text.length;
      const nextText = `${r.text.slice(0, start)}${snippet}${r.text.slice(end)}`;
      handleEditRemark(g.id, r.id, nextText);
      requestAnimationFrame(() => {
        if (el) {
          const pos = start + snippet.length;
          el.focus();
          el.setSelectionRange(pos, pos);
        }
      });
      return;
    }
  };

  // ---------- INLINE QUICK-LEARN DICTIONARY ----------

  const openInlineLearn = (remarkId: string) => {
    setLearnRemarkId(remarkId);
    setLearnWrong(selectedWord);
    setLearnRight('');
  };

  const submitInlineLearn = (e: React.FormEvent) => {
    e.preventDefault();
    const wrong = learnWrong.trim();
    const right = learnRight.trim();
    if (!wrong || !right) {
      onNotify('Укажите ошибочное слово и правильный вариант');
      return;
    }
    onQuickLearnWord(wrong, right);
    setLearnRemarkId(null);
    setLearnWrong('');
    setLearnRight('');
    setSelectedWord('');
  };

  // ---------- VOICE RECORDING FLOW (FIXED BEEP TIMING + 0-RERENDER METER + 120s GUARD) ----------

  const handleStopRecording = async () => {
    const rec = recorderRef.current;
    if (!rec) return;

    if (timerRef.current) {
      window.clearInterval(timerRef.current);
      timerRef.current = null;
    }
    if (cancelConfirmTimerRef.current) {
      window.clearTimeout(cancelConfirmTimerRef.current);
      cancelConfirmTimerRef.current = null;
    }
    recorderRef.current = null;
    setIsRecording(false);
    setConfirmCancel(false);
    highNoiseRef.current = false;
    setHighNoise(false);

    try {
      const captured = await rec.stop();
      // Play stop chime STRICTLY AFTER MediaRecorder stops so beep never enters audio blob!
      playRecordBeep('stop', soundVolume);
      await onDictationCaptured(captured.blob);
    } catch {
      onNotify('Не удалось завершить запись');
    }
  };

  stopRef.current = handleStopRecording;

  const handleStartRecording = async () => {
    // Unlock shared AudioContext synchronously on user tap (required for iOS Safari)
    prepareBeepAudio();

    if (!isModelCached && !isOnline) {
      onNotify('Сначала скачайте офлайн-модель 1 раз по Wi-Fi в Настройках');
      onOpenSettings();
      return;
    }

    if (document.activeElement instanceof HTMLElement) {
      document.activeElement.blur();
    }
    setActiveRemarkId(null);
    setLearnRemarkId(null);
    setOverflowOpen(false);
    setConfirmCancel(false);

    try {
      // Play start chime BEFORE starting MediaRecorder so start beep is not recorded
      playRecordBeep('start', soundVolume);
      const rec = await startAudioRecording((metrics) => {
        const pct = `${Math.max(5, Math.round(metrics.level * 100))}%`;
        if (meterFillRef.current) meterFillRef.current.style.width = pct;
        if (buttonLevelRef.current) buttonLevelRef.current.style.width = pct;
        if (metrics.highNoise !== highNoiseRef.current) {
          highNoiseRef.current = metrics.highNoise;
          setHighNoise(metrics.highNoise);
        }
      });

      recorderRef.current = rec;
      setIsRecording(true);
      setElapsedSec(0);
      highNoiseRef.current = false;
      setHighNoise(false);

      timerRef.current = window.setInterval(() => {
        setElapsedSec((prev) => {
          const next = prev + 1;
          if (next === WARN_RECORDING_SEC) {
            onNotify('Запись идёт 1.5 мин — на 2:00 остановится автоматически');
          }
          if (next >= MAX_RECORDING_SEC) {
            stopRef.current();
          }
          return next;
        });
      }, 1000);
    } catch (err) {
      const msg =
        err instanceof Error
          ? err.message
          : 'Не удалось получить доступ к микрофону. Проверьте разрешения браузера.';
      onNotify(msg);
    }
  };

  // Two-tap guard on Cancel (prevents losing a 2-min inspection dictation in winter gloves)
  const handleCancelTap = () => {
    if (!confirmCancel) {
      setConfirmCancel(true);
      onNotify('Нажмите «✕» ещё раз для отмены записи');
      if (cancelConfirmTimerRef.current) window.clearTimeout(cancelConfirmTimerRef.current);
      cancelConfirmTimerRef.current = window.setTimeout(() => {
        setConfirmCancel(false);
      }, 3000);
      return;
    }

    if (cancelConfirmTimerRef.current) {
      window.clearTimeout(cancelConfirmTimerRef.current);
      cancelConfirmTimerRef.current = null;
    }
    if (timerRef.current) {
      window.clearInterval(timerRef.current);
      timerRef.current = null;
    }
    if (recorderRef.current) {
      recorderRef.current.cancel();
      recorderRef.current = null;
    }
    setIsRecording(false);
    setConfirmCancel(false);
    setElapsedSec(0);
    highNoiseRef.current = false;
    setHighNoise(false);
    onNotify('Запись отменена');
  };

  const datePlaceholder = formatDefaultDateTitle(note.createdAt);
  const updatedLabel = new Date(note.updatedAt).toLocaleString('ru-RU', {
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  });
  const canUndo = undoSnapshot?.noteId === note.id && !isLocked;

  const passportSummaryText = [
    INSPECTION_TYPE_LABELS[passport.inspectionType],
    passport.location.trim(),
    passport.trackInfo.trim(),
  ]
    .filter(Boolean)
    .join(' · ');

  return (
    <div
      className={fieldMode ? 'field-mode' : ''}
      style={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 }}
    >
      {/* EDITOR TOP BAR */}
      <header className="editor-topbar">
        <button
          className="icon-btn accent mobile-only"
          onClick={onBack}
          disabled={isLocked}
          style={{ paddingLeft: 2, flexShrink: 0 }}
        >
          <ChevronLeft size={21} />
          <span>Заметки</span>
        </button>

        <div className="icon-actions" style={{ marginLeft: 'auto', flexShrink: 0 }}>
          <button
            className={`icon-btn ${windFilter ? 'field-active' : ''}`}
            onClick={onToggleWindFilter}
            disabled={isLocked}
            title={
              windFilter
                ? 'Фильтр ветра ВКЛ (нажмите, чтобы выключить)'
                : 'Фильтр ветра ВЫКЛ (включайте на сильном ветру)'
            }
            aria-label="Фильтр ветра"
          >
            <Wind size={17} />
          </button>

          <button
            className={`icon-btn ${fieldMode ? 'field-active' : ''}`}
            onClick={onToggleFieldMode}
            disabled={isLocked}
            title="Полевой режим: экран не гаснет, крупный контрастный шрифт"
          >
            <Sun size={17} />
            <span className="hide-on-narrow">Полевой</span>
          </button>

          <button
            className="icon-btn accent"
            onClick={onApplyDictionaryToNote}
            disabled={isLocked}
            title="Прогнать всю заметку через путейский словарь"
          >
            <Wand2 size={17} />
            <span className="hide-on-narrow">Словарь</span>
          </button>

          <button
            className="icon-btn accent"
            onClick={onOpenShare}
            disabled={isLocked}
            title="Поделиться (Текст, PDF, DOCX, TXT)"
          >
            <Share2 size={17} />
            <span>Поделиться</span>
          </button>

          <button
            className="icon-btn"
            onClick={() => setOverflowOpen((v) => !v)}
            disabled={isLocked}
            aria-label="Ещё действия"
            title="Ещё"
          >
            <MoreVertical size={18} />
          </button>
        </div>

        {overflowOpen && !isLocked && (
          <div className="overflow-menu" onClick={(e) => e.stopPropagation()}>
            <button
              className="overflow-item"
              onClick={() => {
                setOverflowOpen(false);
                setPassportOpen((v) => !v);
              }}
            >
              <ClipboardList size={16} />
              Паспорт осмотра (ПЧ / путь)
            </button>
            <button
              className="overflow-item"
              onClick={() => {
                setOverflowOpen(false);
                onUpdateNote({ pinned: !note.pinned });
              }}
            >
              <Pin size={16} />
              {note.pinned ? 'Открепить заметку' : 'Закрепить вверху'}
            </button>
            <button
              className="overflow-item"
              onClick={() => {
                setOverflowOpen(false);
                handleAddManualObject();
              }}
            >
              <FolderPlus size={16} />
              Добавить блок объекта
            </button>
            <button
              className="overflow-item danger"
              onClick={() => {
                setOverflowOpen(false);
                if (window.confirm('Удалить эту заметку осмотра?')) {
                  onDeleteNote();
                }
              }}
            >
              <Trash2 size={16} />
              Удалить заметку
            </button>
          </div>
        )}
      </header>

      {/* MAIN SCROLL AREA */}
      <div
        className="editor-scroll"
        onClick={() => {
          if (overflowOpen) setOverflowOpen(false);
        }}
      >
        {/* FOCUS RECORDING HEADER WHEN ACTIVE */}
        {isLocked ? (
          <div className="focus-recording-banner">
            <div className="focus-recording-head">
              <div className="rec-dot-label">
                {isRecording ? (
                  <>
                    <span className="rec-dot" />
                    Идёт диктовка · правка заблокирована
                  </>
                ) : (
                  <>
                    <Loader2 size={16} className="spin" />
                    Офлайн-расшифровка...
                  </>
                )}
              </div>
              {isRecording && <span className="rec-timer">{formatDuration(elapsedSec)}</span>}
            </div>

            {isRecording && (
              <>
                <div className="meter-track">
                  <div
                    ref={meterFillRef}
                    className={`meter-fill ${highNoise ? 'noisy' : ''}`}
                    style={{ width: '8%' }}
                  />
                </div>
                {highNoise && (
                  <div className="noise-warning">
                    <AlertTriangle size={15} />
                    Сильный шум / ветер — говорите чуть ближе к микрофону
                  </div>
                )}
                <div className="focus-hint">
                  Команды: «следующее» / «новая строка» · «Перегон» / «Станция» · «Мост / Труба /
                  СП №…»{windFilter ? ' · Фильтр ветра ВКЛ' : ''}
                </div>
              </>
            )}
          </div>
        ) : (
          /* NORMAL TITLE + COLLAPSIBLE PASSPORT + SUMMARY BAR */
          <div className="editor-header-card">
            <input
              ref={titleInputRef}
              className="editor-title-input"
              value={note.title}
              onChange={(e) => onUpdateNote({ title: e.target.value })}
              placeholder={datePlaceholder}
            />
            <div className="editor-status-row">
              <span>Обновлено: {updatedLabel}</span>
              <div className="editor-badges">
                <span className="stat-chip">Всего: {summary.totalRemarks}</span>
                {summary.restrictionsCount > 0 && (
                  <span className="stat-chip restriction">Огр/ОДР: {summary.restrictionsCount}</span>
                )}
                {summary.closuresCount > 0 && (
                  <span className="stat-chip alert">Закр: {summary.closuresCount}</span>
                )}
              </div>
            </div>

            {/* Compact 1-line collapsible Inspection Passport (for ПЧ / ПУ-28 / ПУ-29 / ПУ-30) */}
            <button
              type="button"
              className="passport-toggle"
              onClick={() => setPassportOpen((v) => !v)}
            >
              <span style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                <ClipboardList size={14} style={{ flexShrink: 0 }} />
                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {passportSummaryText}
                </span>
              </span>
              {passportOpen ? <ChevronUp size={15} /> : <ChevronDown size={15} />}
            </button>

            {passportOpen && (
              <div className="passport-panel">
                <label className="field-label">
                  Вид осмотра
                  <select
                    className="text-input"
                    value={passport.inspectionType}
                    onChange={(e) =>
                      updatePassport({ inspectionType: e.target.value as InspectionType })
                    }
                  >
                    {(Object.keys(INSPECTION_TYPE_LABELS) as InspectionType[]).map((key) => (
                      <option key={key} value={key}>
                        {INSPECTION_TYPE_LABELS[key]}
                      </option>
                    ))}
                  </select>
                </label>
                <div className="inline-learn-row">
                  <label className="field-label" style={{ flex: 1 }}>
                    Станция / перегон
                    <input
                      className="text-input"
                      placeholder="Напр. перегон 2036–2068 км"
                      value={passport.location}
                      onChange={(e) => updatePassport({ location: e.target.value })}
                    />
                  </label>
                  <label className="field-label" style={{ flex: 1 }}>
                    Путь и чётность
                    <input
                      className="text-input"
                      placeholder="Напр. 1-й гл. нечётный"
                      value={passport.trackInfo}
                      onChange={(e) => updatePassport({ trackInfo: e.target.value })}
                    />
                  </label>
                </div>
              </div>
            )}
          </div>
        )}

        {/* HIDDEN EARLIER GROUPS NOTICE DURING FOCUS RECORDING */}
        {isLocked && numberedGroups.length > visibleGroups.length && (
          <div className="focus-hint">
            Скрыто предыдущих блоков: {numberedGroups.length - visibleGroups.length} — полный
            список откроется после остановки записи
          </div>
        )}

        {/* EMPTY NOTE HINT */}
        {visibleGroups.length === 0 ? (
          <div className="empty-state" style={{ padding: '32px 20px' }}>
            <Mic size={36} style={{ color: 'var(--accent)' }} />
            <h3>{isLocked ? 'Слушаю замечания...' : 'Заметка готова к осмотру'}</h3>
            <p>
              {isLocked
                ? 'Назовите стрелку, перегон, мост или трубу и продиктуйте замечание.'
                : 'Нажмите «Диктовать» внизу. Замечания разделяйте словом «следующее» или «новая строка».'}
            </p>
            {!isLocked && (
              <button
                type="button"
                className="btn-secondary"
                onClick={() => handleAddManualRemark()}
              >
                <Plus size={16} />
                Написать вручную
              </button>
            )}
          </div>
        ) : (
          /* OBJECT GROUP CARDS */
          visibleGroups.map(({ group, items }, idx) => {
            const isCurrentFocus = isLocked && idx === visibleGroups.length - 1;
            const isPrevFocus = isLocked && idx < visibleGroups.length - 1;

            return (
              <section
                key={group.id}
                className={[
                  'object-card',
                  group.highlighted ? 'highlighted' : '',
                  isCurrentFocus ? 'focus-active' : '',
                  isPrevFocus ? 'focus-previous' : '',
                ]
                  .filter(Boolean)
                  .join(' ')}
              >
                {(group.objectName || !isLocked) && (
                  <div
                    className="object-card-header"
                    onPointerDown={(e) =>
                      startLongPress(e, () => toggleGroupHighlight(group.id))
                    }
                    onPointerMove={moveLongPress}
                    onPointerUp={cancelLongPress}
                    onPointerCancel={cancelLongPress}
                  >
                    <input
                      className="object-name-input"
                      value={group.objectName}
                      disabled={isLocked}
                      placeholder="Общие замечания (нажмите, чтобы указать объект)"
                      onChange={(e) => handleRenameGroup(group.id, e.target.value)}
                    />
                    <div className="object-header-meta">
                      <span className="object-count-pill">{items.length}</span>
                      {!isLocked && (
                        <>
                          <button
                            type="button"
                            className="icon-btn"
                            style={{ height: 32, minWidth: 32, padding: 0 }}
                            onClick={() => toggleGroupHighlight(group.id)}
                            title="Выделить весь блок (или удерживайте заголовок)"
                          >
                            <Highlighter
                              size={14}
                              style={{
                                color: group.highlighted
                                  ? 'var(--highlight-border)'
                                  : 'var(--text-muted)',
                              }}
                            />
                          </button>
                          <button
                            type="button"
                            className="icon-btn"
                            style={{ height: 32, minWidth: 32, padding: 0 }}
                            onClick={() => handleAddManualRemark(group.id)}
                            title="Добавить замечание в этот блок"
                          >
                            <Plus size={15} />
                          </button>
                          {items.length === 0 && (
                            <button
                              type="button"
                              className="icon-btn danger"
                              style={{ height: 32, minWidth: 32, padding: 0 }}
                              onClick={() => handleDeleteGroup(group.id)}
                              title="Удалить пустой блок"
                            >
                              <Trash2 size={14} />
                            </button>
                          )}
                        </>
                      )}
                    </div>
                  </div>
                )}

                <div className="remarks-list">
                  {items.map(({ num, remark }) => {
                    const severity = detectRemarkSeverity(remark.text);
                    const isClosure = severity === 'closure';
                    const isRestriction = severity === 'restriction';
                    const isEditingThis = !isLocked && activeRemarkId === remark.id;
                    const isLearningThis = !isLocked && learnRemarkId === remark.id;

                    return (
                      <div
                        key={remark.id}
                        className={[
                          'remark-row',
                          isClosure ? 'is-closure' : '',
                          isRestriction ? 'is-restriction' : '',
                          remark.highlighted ? 'highlighted' : '',
                          isEditingThis ? 'editing' : '',
                        ]
                          .filter(Boolean)
                          .join(' ')}
                        onPointerDown={(e) =>
                          startLongPress(e, () => toggleRemarkHighlight(group.id, remark.id))
                        }
                        onPointerMove={moveLongPress}
                        onPointerUp={cancelLongPress}
                        onPointerCancel={cancelLongPress}
                      >
                        <div className="remark-row-main">
                          <span className="remark-num">
                            {String(num).padStart(2, '0')}
                          </span>

                          <AutoTextarea
                            value={remark.text}
                            disabled={isLocked}
                            fieldMode={fieldMode}
                            placeholder="Введите замечание..."
                            textareaRef={(el) => {
                              if (el) remarkInputRefs.current.set(remark.id, el);
                              else remarkInputRefs.current.delete(remark.id);
                            }}
                            onFocus={() => {
                              if (!isLocked) {
                                setActiveRemarkId(remark.id);
                                setSelectedWord('');
                              }
                            }}
                            onSelectText={(sel) => setSelectedWord(sel)}
                            onChange={(val) => handleEditRemark(group.id, remark.id, val)}
                          />

                          <span className="remark-time">
                            {formatTimeHM(remark.createdAt)}
                            {remark.editedAt && (
                              <span className="remark-time-edited">
                                ред. {formatTimeHM(remark.editedAt)}
                              </span>
                            )}
                          </span>
                        </div>

                        {isEditingThis && (
                          <div className="remark-actions">
                            <button
                              type="button"
                              className="mini-btn accent"
                              onClick={() => openInlineLearn(remark.id)}
                            >
                              <BookPlus size={13} />
                              {selectedWord
                                ? `Запомнить «${selectedWord.slice(0, 14)}»`
                                : '+ В словарь'}
                            </button>

                            <button
                              type="button"
                              className={`mini-btn ${remark.highlighted ? 'highlight-on' : ''}`}
                              onClick={() => toggleRemarkHighlight(group.id, remark.id)}
                            >
                              <Highlighter size={13} />
                              {remark.highlighted ? 'Снять выделение' : 'Выделить'}
                            </button>

                            <button
                              type="button"
                              className="mini-btn danger"
                              onClick={() => handleDeleteRemark(group.id, remark.id)}
                            >
                              <Trash2 size={13} />
                              Удалить
                            </button>
                          </div>
                        )}

                        {isLearningThis && (
                          <form className="inline-learn-box" onSubmit={submitInlineLearn}>
                            <div style={{ fontSize: 12, fontWeight: 700, color: 'var(--accent-text)' }}>
                              Запомнить исправление в путейский словарь
                            </div>
                            <div className="inline-learn-row">
                              <input
                                placeholder="Как ошиблась диктовка"
                                value={learnWrong}
                                onChange={(e) => setLearnWrong(e.target.value)}
                              />
                              <input
                                placeholder="Как писать правильно"
                                value={learnRight}
                                onChange={(e) => setLearnRight(e.target.value)}
                                autoFocus
                              />
                            </div>
                            <div style={{ display: 'flex', gap: 6 }}>
                              <button
                                type="submit"
                                className="mini-btn accent"
                                style={{ height: 32 }}
                              >
                                Запомнить и исправить
                              </button>
                              <button
                                type="button"
                                className="mini-btn"
                                style={{ height: 32 }}
                                onClick={() => setLearnRemarkId(null)}
                              >
                                Отмена
                              </button>
                            </div>
                          </form>
                        )}
                      </div>
                    );
                  })}
                </div>
              </section>
            );
          })
        )}

        {/* MANUAL ADD BUTTONS */}
        {!isLocked && visibleGroups.length > 0 && (
          <div className="manual-add-row">
            <button
              type="button"
              className="btn-secondary"
              style={{ flex: 1, height: 42, fontSize: 13 }}
              onClick={() => handleAddManualRemark()}
            >
              <Plus size={15} />
              Добавить замечание
            </button>
            <button
              type="button"
              className="btn-secondary"
              style={{ flex: 1, height: 42, fontSize: 13 }}
              onClick={handleAddManualObject}
            >
              <FolderPlus size={15} />
              Новый объект
            </button>
          </div>
        )}

        {/* AUTOMATIC SUMMARY BLOCK */}
        {!isLocked && summary.totalRemarks > 0 && (
          <div className="summary-card">
            <div className="summary-title">Итого по осмотру</div>
            <div className="summary-row">
              <span>Выявлено замечаний</span>
              <span className="summary-value">{summary.totalRemarks}</span>
            </div>
            {summary.restrictionsCount > 0 && (
              <div className="summary-row restriction">
                <span>С ограничением скорости / ОДР</span>
                <span className="summary-value">{summary.restrictionsCount}</span>
              </div>
            )}
            {summary.closuresCount > 0 && (
              <div className="summary-row alert">
                <span>С закрытием</span>
                <span className="summary-value">{summary.closuresCount}</span>
              </div>
            )}
          </div>
        )}
      </div>

      {/* QUICK-INSERT RAILWAY + ИССО CHIPS: SHOWN ONLY WHILE MANUALLY EDITING */}
      {!isLocked && activeRemarkId && (
        <div className="chips-bar" aria-label="Быстрая вставка путейских терминов">
          {QUICK_INSERT_CHIPS.map((chip) => (
            <button
              key={chip.label}
              type="button"
              className="chip-btn"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => insertChipIntoActiveRemark(chip.insert)}
            >
              {chip.label}
            </button>
          ))}
        </div>
      )}

      {/* BOTTOM SINGLE-BUTTON DICTATION BAR */}
      <div className="dictation-bar">
        {isRecording ? (
          <>
            <button
              type="button"
              className={`cancel-rec-btn ${confirmCancel ? 'confirming' : ''}`}
              onClick={handleCancelTap}
              aria-label={confirmCancel ? 'Подтвердить отмену записи' : 'Отменить запись'}
              title={confirmCancel ? 'Нажмите ещё раз для отмены' : 'Отменить запись (2 нажатия)'}
            >
              <X size={22} />
            </button>
            <button
              type="button"
              className="mic-main-btn recording"
              onClick={handleStopRecording}
            >
              <div ref={buttonLevelRef} className="level-bar" style={{ width: '8%' }} />
              <Square size={18} fill="currentColor" />
              <span>Остановить · {formatDuration(elapsedSec)}</span>
            </button>
          </>
        ) : isTranscribing ? (
          <button type="button" className="mic-main-btn transcribing" disabled>
            <Loader2 size={20} className="spin" />
            <span>Офлайн-расшифровка...</span>
          </button>
        ) : (
          <>
            {hasFailedAudioRetry && (
              <button
                type="button"
                className="undo-btn retry-btn"
                onClick={onRetryFailedAudio}
                title="Повторить расшифровку последней неудачной записи"
              >
                <RotateCcw size={18} />
                <span className="hide-on-narrow">Повторить</span>
              </button>
            )}
            {canUndo && (
              <button
                type="button"
                className="undo-btn"
                onClick={onUndoLastDictation}
                title="Отменить последнюю диктовку"
              >
                <Undo2 size={18} />
                <span className="hide-on-narrow">Отменить</span>
              </button>
            )}
            <button
              type="button"
              className="mic-main-btn"
              onClick={handleStartRecording}
            >
              <Mic size={21} />
              <span>Диктовать</span>
            </button>
          </>
        )}
      </div>
    </div>
  );
};
