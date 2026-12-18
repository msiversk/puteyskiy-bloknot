import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronLeft,
  FileText,
  FolderPlus,
  Highlighter,
  Keyboard,
  Mic,
  MoreVertical,
  Pin,
  Plus,
  Share2,
  Square,
  Trash2,
  Undo2,
  X,
} from 'lucide-react';
import {
  FontSizeMode,
  formatDefaultDateTitle,
  generateId,
  InspectionGroup,
  InspectionRemark,
  NoteItem,
  updateRemarkWithGrace,
} from '../storage/db';
import { formatDuration, playRecordBeep, prepareBeepAudio } from '../utils/audio';
import {
  computeNoteSummary,
  detectRemarkSeverity,
  formatTimeHM,
} from '../utils/inspectionParser';
import { LiveSpeechSession, startLiveSpeech } from '../utils/liveSpeech';
import { useScreenWakeLock } from '../utils/wakeLock';
import { DocumentPreviewModal } from './DocumentPreviewModal';

export interface UndoSnapshot {
  noteId: string;
  previousGroups: InspectionGroup[];
}

interface NoteEditorProps {
  note: NoteItem;
  autoFocusTitle?: boolean;
  fontSize: FontSizeMode;
  soundVolume: number;
  undoSnapshot: UndoSnapshot | null;
  onBack: () => void;
  onUpdateNote: (patch: Partial<NoteItem>) => void;
  onDeleteNote: () => void;
  onDictationFinished: (rawText: string) => void;
  onUndoLastDictation: () => void;
  onOpenShare: () => void;
  onNotify: (msg: string) => void;
}

/**
 * Auto-growing textarea with ResizeObserver mounted ONCE.
 */
const AutoTextarea: React.FC<{
  value: string;
  disabled?: boolean;
  placeholder?: string;
  fontSize: FontSizeMode;
  onChange: (val: string) => void;
  onFocus?: () => void;
  textareaRef?: (el: HTMLTextAreaElement | null) => void;
}> = ({ value, disabled, placeholder, fontSize, onChange, onFocus, textareaRef }) => {
  const localRef = useRef<HTMLTextAreaElement | null>(null);

  const resize = () => {
    const el = localRef.current;
    if (!el || !el.offsetWidth) return;
    el.style.height = 'auto';
    el.style.height = `${el.scrollHeight}px`;
  };

  useEffect(() => {
    const el = localRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => resize());
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    resize();
    const raf = requestAnimationFrame(resize);
    return () => cancelAnimationFrame(raf);
  }, [value, fontSize]);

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
      onChange={(e) => onChange(e.target.value)}
    />
  );
};

export const NoteEditor: React.FC<NoteEditorProps> = ({
  note,
  autoFocusTitle,
  fontSize,
  soundVolume,
  undoSnapshot,
  onBack,
  onUpdateNote,
  onDeleteNote,
  onDictationFinished,
  onUndoLastDictation,
  onOpenShare,
  onNotify,
}) => {
  const titleInputRef = useRef<HTMLInputElement | null>(null);
  const speechSessionRef = useRef<LiveSpeechSession | null>(null);
  const timerRef = useRef<number | null>(null);
  const remarkInputRefs = useRef<Map<string, HTMLTextAreaElement>>(new Map());
  const longPressTimerRef = useRef<number | null>(null);
  const longPressStartPos = useRef<{ x: number; y: number } | null>(null);
  const cancelConfirmTimerRef = useRef<number | null>(null);

  const [isRecording, setIsRecording] = useState(false);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [liveConfirmed, setLiveConfirmed] = useState('');
  const [liveInterim, setLiveInterim] = useState('');
  const [confirmCancel, setConfirmCancel] = useState(false);

  const [keyboardModalOpen, setKeyboardModalOpen] = useState(false);
  const [keyboardDraft, setKeyboardDraft] = useState('');
  const [docModalOpen, setDocModalOpen] = useState(false);

  const [activeRemarkId, setActiveRemarkId] = useState<string | null>(null);
  const [overflowOpen, setOverflowOpen] = useState(false);

  // Horizontal swipe-right gesture to exit back to the main notes list
  const backSwipeStartRef = useRef<{ x: number; y: number } | null>(null);
  const isBackSwipingRef = useRef(false);
  const backSwipeXRef = useRef(0);
  const [backSwipeX, setBackSwipeX] = useState(0);

  const handleEditorTouchStart = (e: React.TouchEvent) => {
    if (isRecording || keyboardModalOpen || docModalOpen || !e.touches || e.touches.length !== 1) return;
    const target = e.target as HTMLElement | null;
    if (
      target &&
      (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA') &&
      document.activeElement === target
    ) {
      return;
    }
    const t = e.touches[0];
    backSwipeStartRef.current = { x: t.clientX, y: t.clientY };
    isBackSwipingRef.current = false;
    backSwipeXRef.current = 0;
  };

  const handleEditorTouchMove = (e: React.TouchEvent) => {
    const start = backSwipeStartRef.current;
    if (!start || isRecording || !e.touches || e.touches.length !== 1) return;
    const t = e.touches[0];
    const dx = t.clientX - start.x;
    const dy = Math.abs(t.clientY - start.y);

    if (!isBackSwipingRef.current) {
      if (dx > 18 && dx > dy * 1.5) {
        isBackSwipingRef.current = true;
      } else if (dy > 14 || dx < -12) {
        backSwipeStartRef.current = null;
        return;
      } else {
        return;
      }
    }

    const clamped = Math.min(180, Math.max(0, dx));
    backSwipeXRef.current = clamped;
    setBackSwipeX(clamped);
  };

  const handleEditorTouchEnd = () => {
    const shouldExit = isBackSwipingRef.current && backSwipeXRef.current >= 75;
    backSwipeStartRef.current = null;
    isBackSwipingRef.current = false;
    backSwipeXRef.current = 0;
    setBackSwipeX(0);
    if (shouldExit) {
      onBack();
    }
  };

  // Keep screen awake automatically while dictating
  useEffect(() => {
    const release = useScreenWakeLock(isRecording);
    return () => release();
  }, [isRecording]);

  useEffect(() => {
    if (autoFocusTitle && !note.title && titleInputRef.current) {
      titleInputRef.current.focus();
    }
  }, [autoFocusTitle, note.id, note.title]);

  useEffect(() => {
    setActiveRemarkId(null);
    setOverflowOpen(false);
    setConfirmCancel(false);
    return () => {
      if (timerRef.current) window.clearInterval(timerRef.current);
      if (cancelConfirmTimerRef.current) window.clearTimeout(cancelConfirmTimerRef.current);
      if (speechSessionRef.current) {
        speechSessionRef.current.cancel();
        speechSessionRef.current = null;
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

  // During active dictation: show ONLY the 2 most recent objects clearly + big live text box
  const visibleGroups = useMemo(() => {
    if (!isRecording) return numberedGroups;
    if (numberedGroups.length <= 2) return numberedGroups;
    return numberedGroups.slice(-2);
  }, [isRecording, numberedGroups]);

  // ---------- LONG-PRESS NEUTRAL HIGHLIGHT ----------

  const startLongPress = (e: React.PointerEvent, onTrigger: () => void) => {
    if (isRecording) return;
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

  // ---------- GROUP & REMARK MUTATIONS ----------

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

  // ---------- LIVE STREAMING DICTATION (INSTANT WORD-BY-WORD!) ----------

  const clearTimers = () => {
    if (timerRef.current) {
      window.clearInterval(timerRef.current);
      timerRef.current = null;
    }
    if (cancelConfirmTimerRef.current) {
      window.clearTimeout(cancelConfirmTimerRef.current);
      cancelConfirmTimerRef.current = null;
    }
  };

  const handleStartDictation = () => {
    prepareBeepAudio();

    if (document.activeElement instanceof HTMLElement) {
      document.activeElement.blur();
    }
    setActiveRemarkId(null);
    setOverflowOpen(false);
    setConfirmCancel(false);
    setLiveConfirmed('');
    setLiveInterim('');

    playRecordBeep('start', soundVolume);

    const session = startLiveSpeech({
      onLiveText: (confirmed, interim) => {
        setLiveConfirmed(confirmed);
        setLiveInterim(interim);
      },
      onError: (code, message) => {
        clearTimers();
        speechSessionRef.current = null;
        setIsRecording(false);
        setLiveConfirmed('');
        setLiveInterim('');

        if (code === 'network' || code === 'not-supported') {
          // Seamless offline fallback using the phone's built-in offline keyboard microphone
          setKeyboardDraft('');
          setKeyboardModalOpen(true);
          onNotify(message);
        } else {
          onNotify(message);
        }
      },
      onStoppedUnexpectedly: () => {
        clearTimers();
        setIsRecording(false);
      },
    });

    if (!session) return;

    speechSessionRef.current = session;
    setIsRecording(true);
    setElapsedSec(0);
    timerRef.current = window.setInterval(() => {
      setElapsedSec((prev) => prev + 1);
    }, 1000);
  };

  const handleStopDictation = () => {
    const session = speechSessionRef.current;
    if (!session) return;

    clearTimers();
    speechSessionRef.current = null;
    const finalSpokenText = session.stop();
    setIsRecording(false);
    setConfirmCancel(false);
    setLiveConfirmed('');
    setLiveInterim('');

    playRecordBeep('stop', soundVolume);

    if (!finalSpokenText.trim()) {
      onNotify('Речь не распознана — попробуйте говорить чуть громче');
      return;
    }

    onDictationFinished(finalSpokenText);
  };

  const handleCancelTap = () => {
    if (!confirmCancel) {
      setConfirmCancel(true);
      onNotify('Нажмите «✕» ещё раз для отмены диктовки');
      if (cancelConfirmTimerRef.current) window.clearTimeout(cancelConfirmTimerRef.current);
      cancelConfirmTimerRef.current = window.setTimeout(() => {
        setConfirmCancel(false);
      }, 3000);
      return;
    }

    clearTimers();
    if (speechSessionRef.current) {
      speechSessionRef.current.cancel();
      speechSessionRef.current = null;
    }
    setIsRecording(false);
    setConfirmCancel(false);
    setElapsedSec(0);
    setLiveConfirmed('');
    setLiveInterim('');
    onNotify('Диктовка отменена');
  };

  const handleSubmitKeyboardDraft = (e: React.FormEvent) => {
    e.preventDefault();
    const text = keyboardDraft.trim();
    if (!text) {
      setKeyboardModalOpen(false);
      return;
    }
    setKeyboardModalOpen(false);
    setKeyboardDraft('');
    onDictationFinished(text);
  };

  const datePlaceholder = formatDefaultDateTitle(note.createdAt);
  const dateLabel = new Date(note.createdAt).toLocaleDateString('ru-RU', {
    day: '2-digit',
    month: 'long',
    year: 'numeric',
  });
  const canUndo = undoSnapshot?.noteId === note.id && !isRecording;
  const hasLiveText = Boolean(liveConfirmed || liveInterim);

  return (
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        height: '100%',
        minHeight: 0,
        transform: backSwipeX > 0 ? `translateX(${backSwipeX}px)` : undefined,
        transition: backSwipeX > 0 ? 'none' : 'transform 0.18s ease',
      }}
      onTouchStart={handleEditorTouchStart}
      onTouchMove={handleEditorTouchMove}
      onTouchEnd={handleEditorTouchEnd}
      onTouchCancel={handleEditorTouchEnd}
    >
      {/* CLEAN TOP BAR */}
      <header className="editor-topbar">
        <button
          className="icon-btn accent mobile-only"
          onClick={onBack}
          disabled={isRecording}
          style={{ paddingLeft: 2, flexShrink: 0 }}
        >
          <ChevronLeft size={22} />
          <span>Заметки</span>
        </button>

        <div className="icon-actions" style={{ marginLeft: 'auto', flexShrink: 0 }}>
          <button
            className="icon-btn"
            onClick={() => {
              setOverflowOpen(false);
              setDocModalOpen(true);
            }}
            disabled={isRecording}
            title="Открыть и отредактировать весь осмотр единым текстом"
          >
            <FileText size={18} />
            <span>Документ</span>
          </button>

          <button
            className="icon-btn accent"
            onClick={onOpenShare}
            disabled={isRecording}
            title="Отправить осмотр в техотдел или мастеру"
          >
            <Share2 size={18} />
            <span>Поделиться</span>
          </button>

          <button
            className="icon-btn"
            onClick={() => setOverflowOpen((v) => !v)}
            disabled={isRecording}
            aria-label="Ещё действия"
            title="Ещё"
          >
            <MoreVertical size={19} />
          </button>
        </div>

        {overflowOpen && !isRecording && (
          <div className="overflow-menu" onClick={(e) => e.stopPropagation()}>
            <button
              className="overflow-item"
              onClick={() => {
                setOverflowOpen(false);
                setKeyboardDraft('');
                setKeyboardModalOpen(true);
              }}
            >
              <Keyboard size={16} />
              Диктовка с клавиатуры (офлайн)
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

      {/* MAIN SCROLL AREA — UNIFIED DOCUMENT SHEET */}
      <div
        className="editor-scroll"
        onClick={() => {
          if (overflowOpen) setOverflowOpen(false);
        }}
      >
        {/* HIDDEN EARLIER OBJECTS NOTICE DURING DICTATION */}
        {isRecording && numberedGroups.length > visibleGroups.length && (
          <div className="focus-hint">
            Показаны 2 последних объекта (ещё {numberedGroups.length - visibleGroups.length} откроются
            после остановки)
          </div>
        )}

        <article className={`doc-sheet ${isRecording ? 'is-recording' : ''}`}>
          {/* DOCUMENT HEADER: TITLE & DATE */}
          {!isRecording && (
            <div className="doc-sheet-header">
              <input
                ref={titleInputRef}
                className="editor-title-input"
                value={note.title}
                onChange={(e) => onUpdateNote({ title: e.target.value })}
                placeholder={datePlaceholder}
              />
              <div className="editor-status-row">
                <span>Дата: {dateLabel}</span>
                <div className="editor-badges">
                  <span className="stat-chip">Замечаний: {summary.totalRemarks}</span>
                  {summary.restrictionsCount > 0 && (
                    <span className="stat-chip restriction">Огр/ОДР: {summary.restrictionsCount}</span>
                  )}
                  {summary.closuresCount > 0 && (
                    <span className="stat-chip alert">Закр: {summary.closuresCount}</span>
                  )}
                </div>
              </div>
            </div>
          )}

          {/* DOCUMENT BODY: CONTINUOUS SECTIONS WITHOUT CARD BOXES */}
          {visibleGroups.length === 0 && !isRecording ? (
            <div className="empty-state" style={{ padding: '32px 16px' }}>
              <Mic size={40} style={{ color: 'var(--accent)' }} />
              <h3>Заметка готова к осмотру</h3>
              <p>
                Нажмите большую кнопку <strong>«Диктовать»</strong> внизу и говорите. Слова сразу
                появятся на экране крупными буквами.
              </p>
              <button
                type="button"
                className="btn-secondary"
                onClick={() => handleAddManualRemark()}
              >
                <Plus size={17} />
                Написать вручную
              </button>
            </div>
          ) : (
            <div className="doc-sections">
              {visibleGroups.map(({ group, items }, idx) => {
                const isCurrentFocus = isRecording && idx === visibleGroups.length - 1;
                const isPrevFocus = isRecording && idx < visibleGroups.length - 1;

                return (
                  <section
                    key={group.id}
                    className={[
                      'doc-section',
                      group.highlighted ? 'highlighted' : '',
                      isCurrentFocus ? 'focus-active' : '',
                      isPrevFocus ? 'focus-previous' : '',
                    ]
                      .filter(Boolean)
                      .join(' ')}
                  >
                    {(group.objectName || !isRecording) && (
                      <div
                        className="doc-section-header"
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
                          disabled={isRecording}
                          placeholder="Общие замечания (нажмите, чтобы указать стрелку/путь)"
                          onChange={(e) => handleRenameGroup(group.id, e.target.value)}
                        />
                        <div className="object-header-meta">
                          <span className="object-count-pill">{items.length}</span>
                          {!isRecording && (
                            <>
                              <button
                                type="button"
                                className="icon-btn"
                                style={{ height: 32, minWidth: 32, padding: 0 }}
                                onClick={() => handleAddManualRemark(group.id)}
                                title="Добавить замечание в этот раздел"
                                aria-label="Добавить замечание в этот раздел"
                              >
                                <Plus size={16} style={{ color: 'var(--accent-strong)' }} />
                              </button>
                              <button
                                type="button"
                                className="icon-btn"
                                style={{ height: 32, minWidth: 32, padding: 0 }}
                                onClick={() => toggleGroupHighlight(group.id)}
                                title="Выделить весь раздел"
                                aria-label="Выделить весь раздел"
                              >
                                <Highlighter
                                  size={15}
                                  style={{
                                    color: group.highlighted
                                      ? 'var(--highlight-border)'
                                      : 'var(--text-muted)',
                                  }}
                                />
                              </button>
                              {items.length === 0 && (
                                <button
                                  type="button"
                                  className="icon-btn danger"
                                  style={{ height: 32, minWidth: 32, padding: 0 }}
                                  onClick={() => handleDeleteGroup(group.id)}
                                  title="Удалить пустой раздел"
                                  aria-label="Удалить пустой раздел"
                                >
                                  <Trash2 size={15} />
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
                        const isEditingThis = !isRecording && activeRemarkId === remark.id;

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
                              <span className="remark-num">{num}.</span>

                              <AutoTextarea
                                value={remark.text}
                                disabled={isRecording}
                                fontSize={fontSize}
                                placeholder="Введите замечание..."
                                textareaRef={(el) => {
                                  if (el) remarkInputRefs.current.set(remark.id, el);
                                  else remarkInputRefs.current.delete(remark.id);
                                }}
                                onFocus={() => {
                                  if (!isRecording) setActiveRemarkId(remark.id);
                                }}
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
                                  className={`mini-btn ${remark.highlighted ? 'highlight-on' : ''}`}
                                  onClick={() => toggleRemarkHighlight(group.id, remark.id)}
                                >
                                  <Highlighter size={14} />
                                  {remark.highlighted ? 'Снять выделение' : 'Выделить'}
                                </button>

                                <button
                                  type="button"
                                  className="mini-btn danger"
                                  onClick={() => handleDeleteRemark(group.id, remark.id)}
                                >
                                  <Trash2 size={14} />
                                  Удалить
                                </button>
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  </section>
                );
              })}
            </div>
          )}

          {/* SUBTLE INLINE FOOTER ACTIONS ON THE DOCUMENT SHEET */}
          {!isRecording && visibleGroups.length > 0 && (
            <div className="doc-sheet-actions">
              <button
                type="button"
                className="doc-inline-btn"
                onClick={() => handleAddManualRemark()}
              >
                <Plus size={16} />
                Замечание
              </button>
              <button
                type="button"
                className="doc-inline-btn"
                onClick={handleAddManualObject}
              >
                <FolderPlus size={16} />
                Новый объект
              </button>
            </div>
          )}
        </article>

        {/* LIVE STREAMING BIG-LETTER DICTATION BOX */}
        {isRecording && (
          <section className="live-transcript-card">
            <div className="focus-recording-head">
              <div className="rec-dot-label">
                <span className="rec-dot" />
                Сейчас записывается
              </div>
              <span className="rec-timer">{formatDuration(elapsedSec)}</span>
            </div>

            <div className="live-transcript-body">
              {hasLiveText ? (
                <>
                  {liveConfirmed && <span>{liveConfirmed} </span>}
                  {liveInterim && <span className="live-interim">{liveInterim}</span>}
                </>
              ) : (
                <span className="live-placeholder">
                  Говорите — слова появятся здесь крупными буквами...
                </span>
              )}
            </div>

            <div className="live-hint">
              Разделяйте замечания словом <strong>«следующее»</strong> или{' '}
              <strong>«новая строка»</strong>
            </div>
          </section>
        )}
      </div>

      {/* SUMMARY BLOCK ANCHORED RIGHT ABOVE THE DICTATE BUTTON */}
      {!isRecording && summary.totalRemarks > 0 && (
        <div className="summary-dock">
          <div className="summary-dock-item">
            <span>Итого замечаний:</span>
            <strong>{summary.totalRemarks}</strong>
          </div>
          {summary.restrictionsCount > 0 && (
            <div className="summary-dock-item restriction">
              <span>Огр/ОДР:</span>
              <strong>{summary.restrictionsCount}</strong>
            </div>
          )}
          {summary.closuresCount > 0 && (
            <div className="summary-dock-item alert">
              <span>Закрытие:</span>
              <strong>{summary.closuresCount}</strong>
            </div>
          )}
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
              aria-label={confirmCancel ? 'Подтвердить отмену' : 'Отменить диктовку'}
              title={confirmCancel ? 'Нажмите ещё раз для отмены' : 'Отменить (2 нажатия)'}
            >
              <X size={24} />
            </button>
            <button
              type="button"
              className="mic-main-btn recording"
              onClick={handleStopDictation}
            >
              <Square size={19} fill="currentColor" />
              <span>Остановить · {formatDuration(elapsedSec)}</span>
            </button>
          </>
        ) : (
          <>
            {canUndo && (
              <button
                type="button"
                className="undo-btn"
                onClick={onUndoLastDictation}
                title="Отменить последнюю диктовку"
              >
                <Undo2 size={19} />
                <span>Отменить</span>
              </button>
            )}
            <button
              type="button"
              className="mic-main-btn"
              onClick={handleStartDictation}
            >
              <Mic size={22} />
              <span>Диктовать</span>
            </button>
          </>
        )}
      </div>

      {/* UNIFIED DOCUMENT PREVIEW & DIRECT-EDIT MODAL */}
      {docModalOpen && (
        <DocumentPreviewModal
          note={note}
          onApplyEdits={(patch) => {
            onUpdateNote(patch);
            onNotify('Изменения сохранены в осмотр');
          }}
          onSaveAndShare={(patch) => {
            onUpdateNote(patch);
            setDocModalOpen(false);
            onOpenShare();
          }}
          onClose={() => setDocModalOpen(false)}
        />
      )}

      {/* OFFLINE KEYBOARD-MIC FALLBACK MODAL (USES IPHONE/ANDROID BUILT-IN OFFLINE KEYBOARD MIC) */}
      {keyboardModalOpen && (
        <div className="modal-backdrop" onClick={() => setKeyboardModalOpen(false)}>
          <div
            className="modal-sheet"
            style={{ maxWidth: 520 }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="modal-header">
              <h3 className="modal-title">
                <Keyboard size={19} />
                Диктовка с клавиатуры (без интернета)
              </h3>
              <button className="icon-btn" onClick={() => setKeyboardModalOpen(false)}>
                <X size={20} />
              </button>
            </div>
            <form className="modal-body" onSubmit={handleSubmitKeyboardDraft}>
              <div style={{ fontSize: 14, color: 'var(--text-secondary)', lineHeight: 1.45 }}>
                Нажмите <strong>значок микрофона на клавиатуре телефона</strong> и продиктуйте
                замечания. Затем нажмите <strong>«Добавить в осмотр»</strong> — программа сама
                разложит текст по стрелкам/путям и исправит термины.
              </div>
              <textarea
                className="keyboard-dictation-box"
                rows={5}
                autoFocus
                placeholder="Нажмите микрофон на клавиатуре и говорите…"
                value={keyboardDraft}
                onChange={(e) => setKeyboardDraft(e.target.value)}
              />
              <button type="submit" className="btn-primary" style={{ width: '100%' }}>
                Добавить в осмотр
              </button>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
