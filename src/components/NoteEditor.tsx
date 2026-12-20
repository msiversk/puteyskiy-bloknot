import React, { useEffect, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronLeft,
  Delete,
  FolderPlus,
  Highlighter,
  Mic,
  MoreVertical,
  Pin,
  Plus,
  Share2,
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
  KeepScreenAwakeMode,
  NoteItem,
  updateRemarkWithGrace,
} from '../storage/db';
import { playRecordBeep, prepareBeepAudio } from '../utils/audio';
import { sharePlainTextSnippet } from '../utils/exportNote';
import { triggerHaptic } from '../utils/haptics';
import {
  computeNoteSummary,
  detectRemarkSeverity,
  formatEditedTime,
  formatObjectBreakdownLine,
  formatTimeHM,
  inferObjectType,
} from '../utils/inspectionParser';
import { deleteWordAtCursor } from '../utils/textCursor';
import { useScreenWakeLock } from '../utils/wakeLock';

export interface UndoSnapshot {
  noteId: string;
  sessionId?: string;
  previousGroups: InspectionGroup[];
}

interface NoteEditorProps {
  note: NoteItem;
  autoFocusTitle?: boolean;
  isEditorVisible: boolean;
  fontSize: FontSizeMode;
  soundVolume: number;
  vibrationEnabled: boolean;
  keepScreenAwake: KeepScreenAwakeMode;
  undoSnapshot: UndoSnapshot | null;
  onBack: () => void;
  onUpdateNote: (patch: Partial<NoteItem>) => void;
  onRequestDeleteNote: () => void;
  onDictationFinished: (
    rawText: string,
    options?: { forceNewObject?: boolean; silent?: boolean; sessionId?: string }
  ) => void;
  onUndoLastDictation: () => void;
  onOpenShare: () => void;
  onNotify: (msg: string) => void;
}

function pluralizeRemarksRu(count: number): string {
  const mod100 = count % 100;
  const mod10 = count % 10;
  if (mod100 >= 11 && mod100 <= 14) return `${count} замечаний`;
  if (mod10 === 1) return `${count} замечание`;
  if (mod10 >= 2 && mod10 <= 4) return `${count} замечания`;
  return `${count} замечаний`;
}

/**
 * Auto-growing textarea with ResizeObserver mounted ONCE and Enter-key support.
 */
const AutoTextarea: React.FC<{
  value: string;
  disabled?: boolean;
  placeholder?: string;
  className?: string;
  enterKeyHint?: 'enter' | 'done' | 'go' | 'next' | 'previous' | 'search' | 'send';
  fontSize: FontSizeMode;
  onChange: (val: string) => void;
  onKeyDown?: (e: React.KeyboardEvent<HTMLTextAreaElement>) => void;
  onBlur?: () => void;
  textareaRef?: (el: HTMLTextAreaElement | null) => void;
}> = ({
  value,
  disabled,
  placeholder,
  className = 'remark-input',
  enterKeyHint = 'next',
  fontSize,
  onChange,
  onKeyDown,
  onBlur,
  textareaRef,
}) => {
  const localRef = useRef<HTMLTextAreaElement | null>(null);

  const resize = () => {
    const el = localRef.current;
    if (!el || !el.offsetWidth) return;
    el.style.height = 'auto';
    el.style.height = `${el.scrollHeight}px`;
  };

  useEffect(() => {
    const el = localRef.current;
    if (!el) return;
    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(() => resize());
      ro.observe(el);
      return () => ro.disconnect();
    }
    // Fallback for iOS 13.0–13.3 without ResizeObserver
    window.addEventListener('resize', resize);
    return () => window.removeEventListener('resize', resize);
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
      className={className}
      rows={1}
      enterKeyHint={enterKeyHint}
      value={value}
      disabled={disabled}
      placeholder={placeholder}
      onKeyDown={onKeyDown}
      onBlur={onBlur}
      onChange={(e) => onChange(e.target.value)}
    />
  );
};

export const NoteEditor: React.FC<NoteEditorProps> = ({
  note,
  autoFocusTitle,
  isEditorVisible,
  fontSize,
  soundVolume,
  vibrationEnabled,
  keepScreenAwake,
  undoSnapshot,
  onBack,
  onUpdateNote,
  onRequestDeleteNote,
  onDictationFinished,
  onUndoLastDictation,
  onOpenShare,
  onNotify,
}) => {
  const titleInputRef = useRef<HTMLTextAreaElement | null>(null);
  const editorScrollRef = useRef<HTMLDivElement | null>(null);
  const dictationInputRef = useRef<HTMLTextAreaElement | null>(null);
  const dictationSessionIdRef = useRef<string | null>(null);
  const remarkInputRefs = useRef<Map<string, HTMLTextAreaElement>>(new Map());
  const groupInputRefs = useRef<Map<string, HTMLInputElement>>(new Map());
  const longPressTimerRef = useRef<number | null>(null);
  const longPressStartPos = useRef<{ x: number; y: number } | null>(null);
  const longPressFiredRef = useRef(false);
  const cancelConfirmTimerRef = useRef<number | null>(null);
  const deleteHoldTimeoutRef = useRef<number | null>(null);
  const deleteHoldIntervalRef = useRef<number | null>(null);
  const deleteUndoTimerRef = useRef<number | null>(null);
  const hadLiveCommitsRef = useRef(false);
  const activeCursorRef = useRef<number>(0);
  const editingGroupPrevNameRef = useRef<string>('');

  const [isDictating, setIsDictating] = useState(false);
  const [awaitingNewObject, setAwaitingNewObject] = useState(false);
  const [dictationDraft, setDictationDraft] = useState('');
  const [dictationUndoStack, setDictationUndoStack] = useState<
    Array<{ text: string; cursor: number }>
  >([]);
  const [confirmCancel, setConfirmCancel] = useState(false);

  // Inline editing & long-press action bar state
  const [editingRemarkId, setEditingRemarkId] = useState<string | null>(null);
  const [editingGroupId, setEditingGroupId] = useState<string | null>(null);
  const [actionRemarkId, setActionRemarkId] = useState<string | null>(null);
  const [actionGroupId, setActionGroupId] = useState<string | null>(null);
  const [confirmDeleteGroupId, setConfirmDeleteGroupId] = useState<string | null>(null);
  const [deletedUndo, setDeletedUndo] = useState<{
    label: string;
    previousGroups: InspectionGroup[];
  } | null>(null);
  const [overflowOpen, setOverflowOpen] = useState(false);

  // Fresh refs for cleanup & hold-to-delete callbacks
  const isDictatingRef = useRef(isDictating);
  isDictatingRef.current = isDictating;
  const dictationDraftRef = useRef(dictationDraft);
  dictationDraftRef.current = dictationDraft;
  const awaitingNewObjectRef = useRef(awaitingNewObject);
  awaitingNewObjectRef.current = awaitingNewObject;
  const onDictationFinishedRef = useRef(onDictationFinished);
  onDictationFinishedRef.current = onDictationFinished;
  const vibrationEnabledRef = useRef(vibrationEnabled);
  vibrationEnabledRef.current = vibrationEnabled;

  const dismissAllEditing = () => {
    if (document.activeElement instanceof HTMLElement) {
      document.activeElement.blur();
    }
    setEditingRemarkId(null);
    setEditingGroupId(null);
    setActionRemarkId(null);
    setActionGroupId(null);
    setOverflowOpen(false);
  };

  // Horizontal swipe-right gesture to exit back to the main notes list
  const backSwipeStartRef = useRef<{ x: number; y: number } | null>(null);
  const isBackSwipingRef = useRef(false);
  const backSwipeXRef = useRef(0);
  const [backSwipeX, setBackSwipeX] = useState(0);

  const handleEditorTouchStart = (e: React.TouchEvent) => {
    if (
      isDictating ||
      overflowOpen ||
      confirmDeleteGroupId ||
      (typeof window !== 'undefined' && window.innerWidth >= 860) ||
      !e.touches ||
      e.touches.length !== 1
    ) {
      return;
    }
    const target = e.target as HTMLElement | null;
    if (
      target &&
      (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA') &&
      document.activeElement === target
    ) {
      return;
    }
    const t = e.touches[0];
    // Only trigger swipe-back from the left edge (<= 40px) so diagonal scrolling in gloves never exits the inspection
    if (t.clientX > 40) {
      return;
    }
    backSwipeStartRef.current = { x: t.clientX, y: t.clientY };
    isBackSwipingRef.current = false;
    backSwipeXRef.current = 0;
  };

  const handleEditorTouchMove = (e: React.TouchEvent) => {
    const start = backSwipeStartRef.current;
    if (!start || isDictating || !e.touches || e.touches.length !== 1) return;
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

  const handleEditorTouchCancel = () => {
    backSwipeStartRef.current = null;
    isBackSwipingRef.current = false;
    backSwipeXRef.current = 0;
    setBackSwipeX(0);
  };

  // Keep screen awake during dictation OR throughout the whole visible inspection
  useScreenWakeLock(isDictating || (keepScreenAwake === 'editor' && isEditorVisible));

  useEffect(() => {
    if (autoFocusTitle && !note.title && titleInputRef.current) {
      titleInputRef.current.focus();
    }
  }, [autoFocusTitle, note.id, note.title]);

  useEffect(() => {
    setEditingRemarkId(null);
    setEditingGroupId(null);
    setActionRemarkId(null);
    setActionGroupId(null);
    setConfirmDeleteGroupId(null);
    setDeletedUndo(null);
    setOverflowOpen(false);
    setConfirmCancel(false);
    setAwaitingNewObject(false);
    setIsDictating(false);
    setDictationDraft('');
    setDictationUndoStack([]);
    hadLiveCommitsRef.current = false;
    dictationSessionIdRef.current = null;
    return () => {
      if (cancelConfirmTimerRef.current) {
        window.clearTimeout(cancelConfirmTimerRef.current);
        cancelConfirmTimerRef.current = null;
      }
      if (deleteHoldTimeoutRef.current) {
        window.clearTimeout(deleteHoldTimeoutRef.current);
        deleteHoldTimeoutRef.current = null;
      }
      if (deleteHoldIntervalRef.current) {
        window.clearInterval(deleteHoldIntervalRef.current);
        deleteHoldIntervalRef.current = null;
      }
      if (deleteUndoTimerRef.current) {
        window.clearTimeout(deleteUndoTimerRef.current);
        deleteUndoTimerRef.current = null;
      }
      if (isDictatingRef.current && dictationDraftRef.current.trim()) {
        onDictationFinishedRef.current(dictationDraftRef.current, {
          forceNewObject: awaitingNewObjectRef.current || undefined,
          silent: true,
          sessionId: dictationSessionIdRef.current ?? undefined,
        });
      }
    };
  }, [note.id]);

  // Keep the offline dictation box scrolled into view while dictating
  useEffect(() => {
    if (!isDictating) return;
    const el = editorScrollRef.current;
    if (!el) return;
    requestAnimationFrame(() => {
      el.scrollTop = el.scrollHeight;
    });
  }, [isDictating, dictationDraft, note.groups.length]);

  const summary = useMemo(() => computeNoteSummary(note.groups), [note.groups]);
  const breakdownLine = useMemo(() => formatObjectBreakdownLine(summary), [summary]);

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

  // During active dictation: show ONLY the 2 most recent objects clearly + offline dictation box
  const visibleGroups = useMemo(() => {
    if (!isDictating) return numberedGroups;
    if (numberedGroups.length <= 2) return numberedGroups;
    return numberedGroups.slice(-2);
  }, [isDictating, numberedGroups]);

  // ---------- LONG-PRESS ACTION MENU (480ms, NO iOS LOUPE!) ----------

  const startLongPress = (e: React.PointerEvent, onTrigger: () => void) => {
    if (isDictating) return;
    longPressFiredRef.current = false;
    longPressStartPos.current = { x: e.clientX, y: e.clientY };
    if (longPressTimerRef.current) window.clearTimeout(longPressTimerRef.current);
    longPressTimerRef.current = window.setTimeout(() => {
      longPressTimerRef.current = null;
      longPressFiredRef.current = true;
      triggerHaptic(22, vibrationEnabled);
      onTrigger();
    }, 480);
  };

  const moveLongPress = (e: React.PointerEvent) => {
    if (!longPressStartPos.current || !longPressTimerRef.current) return;
    const dx = Math.abs(e.clientX - longPressStartPos.current.x);
    const dy = Math.abs(e.clientY - longPressStartPos.current.y);
    // 20px drift tolerance so a gloved finger moving slightly while walking never cancels long-press
    if (dx > 20 || dy > 20) {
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

  const showDeleteUndo = (label: string, previousGroups: InspectionGroup[]) => {
    if (deleteUndoTimerRef.current) {
      window.clearTimeout(deleteUndoTimerRef.current);
    }
    setDeletedUndo({ label, previousGroups });
    deleteUndoTimerRef.current = window.setTimeout(() => {
      deleteUndoTimerRef.current = null;
      setDeletedUndo(null);
    }, 8500);
  };

  const handleRestoreDeleted = () => {
    if (!deletedUndo) return;
    if (deleteUndoTimerRef.current) {
      window.clearTimeout(deleteUndoTimerRef.current);
      deleteUndoTimerRef.current = null;
    }
    onUpdateNote({ groups: deletedUndo.previousGroups });
    setDeletedUndo(null);
    onNotify('Удаление отменено');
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
    setActionGroupId(null);
    onNotify(nextState ? 'Объект выделен' : 'Выделение объекта снято');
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
    setActionRemarkId(null);
    onNotify(nextState ? 'Строка выделена' : 'Выделение снято');
  };

  const toggleRemarkResolved = (groupId: string, remarkId: string) => {
    let nextState = false;
    onUpdateNote({
      groups: note.groups.map((g) => {
        if (g.id !== groupId) return g;
        return {
          ...g,
          remarks: g.remarks.map((r) => {
            if (r.id !== remarkId) return r;
            nextState = !r.resolved;
            return { ...r, resolved: nextState };
          }),
        };
      }),
    });
    setActionRemarkId(null);
    onNotify(nextState ? 'Отмечено как устранено' : 'Отметка об устранении снята');
  };

  const findParentSectionName = (targetGroupId: string): string | null => {
    let currentSection: string | null = null;
    for (const g of note.groups) {
      if (g.id === targetGroupId) {
        const ownType = g.objectType ?? inferObjectType(g.objectName);
        if (ownType === 'station' || ownType === 'haul') return null;
        return currentSection;
      }
      const t = g.objectType ?? inferObjectType(g.objectName);
      if ((t === 'station' || t === 'haul') && g.objectName.trim()) {
        currentSection = g.objectName.trim();
      }
    }
    return null;
  };

  const formatShortNoteContext = () => {
    const d = new Date(note.createdAt);
    const dd = String(d.getDate()).padStart(2, '0');
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const yyyy = d.getFullYear();
    const shortDate = `${dd}.${mm}.${yyyy}`;
    const title = note.title.trim();
    return title ? `${title} (${shortDate})` : `Осмотр от ${shortDate}`;
  };

  const handleShareSingleRemark = async (group: InspectionGroup, remark: InspectionRemark) => {
    setActionRemarkId(null);
    const cleanText = remark.text.trim();
    if (!cleanText) {
      onNotify('Строка пустая');
      return;
    }
    const sev = detectRemarkSeverity(cleanText);
    const sevTag = sev === 'closure' ? '[ЗАКРЫТИЕ] ' : sev === 'restriction' ? '[ОГР] ' : '';
    const parentSection = findParentSectionName(group.id);
    const obj = group.objectName.trim();
    const fullObj = parentSection && obj ? `${parentSection} · ${obj}` : obj || parentSection || '';
    const body = fullObj ? `${fullObj} — ${sevTag}${cleanText}` : `${sevTag}${cleanText}`;
    const text = `${formatShortNoteContext()}\n${body}`;
    const res = await sharePlainTextSnippet(text);
    if (res === 'copied') {
      onNotify('Замечание скопировано в буфер');
    } else if (res === 'failed') {
      onNotify('Не удалось поделиться строкой');
    }
  };

  const handleShareSingleGroup = async (group: InspectionGroup) => {
    setActionGroupId(null);
    const header = group.objectName.trim();
    const parentSection = findParentSectionName(group.id);
    const lines: string[] = [formatShortNoteContext()];
    if (parentSection && header) {
      lines.push(`${parentSection} · ${header}:`);
    } else if (header) {
      lines.push(`${header}:`);
    }
    let count = 0;
    group.remarks.forEach((r) => {
      const t = r.text.trim();
      if (!t) return;
      count += 1;
      const sev = detectRemarkSeverity(t);
      const sevTag = sev === 'closure' ? '[ЗАКРЫТИЕ] ' : sev === 'restriction' ? '[ОГР] ' : '';
      lines.push(`${count}. ${sevTag}${t}`);
    });
    if (count === 0 && !header) {
      onNotify('В этом объекте пока нет текста');
      return;
    }
    const text = lines.join('\n').trim();
    const res = await sharePlainTextSnippet(text);
    if (res === 'copied') {
      onNotify('Объект скопирован в буфер');
    } else if (res === 'failed') {
      onNotify('Не удалось поделиться объектом');
    }
  };

  const handleRenameGroup = (groupId: string, objectName: string) => {
    onUpdateNote({
      groups: note.groups.map((g) =>
        g.id === groupId
          ? { ...g, objectName, objectType: inferObjectType(objectName) }
          : g
      ),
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
    const snapshot = note.groups.map((g) => ({
      ...g,
      remarks: g.remarks.map((r) => ({ ...r })),
    }));
    const nextGroups = note.groups
      .map((g) =>
        g.id === groupId
          ? { ...g, remarks: g.remarks.filter((r) => r.id !== remarkId) }
          : g
      )
      .filter((g) => g.remarks.length > 0 || g.objectName.trim().length > 0);
    onUpdateNote({ groups: nextGroups });
    if (actionRemarkId === remarkId) setActionRemarkId(null);
    if (editingRemarkId === remarkId) setEditingRemarkId(null);
    showDeleteUndo('Строка удалена', snapshot);
  };

  const handleRequestDeleteGroup = (group: InspectionGroup) => {
    setActionGroupId(null);
    const nonEmptyCount = group.remarks.filter((r) => r.text.trim().length > 0).length;
    if (nonEmptyCount > 0) {
      setConfirmDeleteGroupId(group.id);
      return;
    }
    const snapshot = note.groups.map((g) => ({
      ...g,
      remarks: g.remarks.map((r) => ({ ...r })),
    }));
    onUpdateNote({ groups: note.groups.filter((g) => g.id !== group.id) });
    if (editingGroupId === group.id) setEditingGroupId(null);
    showDeleteUndo('Объект удалён', snapshot);
  };

  const handleConfirmDeleteGroup = () => {
    if (!confirmDeleteGroupId) return;
    const targetId = confirmDeleteGroupId;
    const snapshot = note.groups.map((g) => ({
      ...g,
      remarks: g.remarks.map((r) => ({ ...r })),
    }));
    setConfirmDeleteGroupId(null);
    onUpdateNote({ groups: note.groups.filter((g) => g.id !== targetId) });
    if (editingGroupId === targetId) setEditingGroupId(null);
    showDeleteUndo('Объект удалён', snapshot);
  };

  const handleAddManualRemark = (targetGroupId?: string, afterRemarkId?: string) => {
    const now = Date.now();
    const newRemark: InspectionRemark = {
      id: generateId(),
      text: '',
      createdAt: now,
    };

    let nextGroups: InspectionGroup[];
    if (targetGroupId) {
      nextGroups = note.groups.map((g) => {
        if (g.id !== targetGroupId) return g;
        if (!afterRemarkId) {
          return { ...g, remarks: [...g.remarks, newRemark] };
        }
        const idx = g.remarks.findIndex((r) => r.id === afterRemarkId);
        if (idx === -1) return { ...g, remarks: [...g.remarks, newRemark] };
        const copy = [...g.remarks];
        copy.splice(idx + 1, 0, newRemark);
        return { ...g, remarks: copy };
      });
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

    flushSync(() => {
      onUpdateNote({ groups: nextGroups });
      setEditingGroupId(null);
      setActionRemarkId(null);
      setActionGroupId(null);
      setEditingRemarkId(newRemark.id);
    });
    const el = remarkInputRefs.current.get(newRemark.id);
    if (el) {
      el.focus();
    }
  };

  const handleRemarkKeyDown = (
    e: React.KeyboardEvent<HTMLTextAreaElement>,
    group: InspectionGroup,
    remark: InspectionRemark
  ) => {
    if (e.key !== 'Enter' || e.shiftKey) return;
    e.preventDefault();

    // On an empty remark line -> close keyboard cleanly instead of spawning endless empty numbers
    if (!remark.text.trim()) {
      const cleanedGroups = note.groups
        .map((g) =>
          g.id === group.id
            ? { ...g, remarks: g.remarks.filter((r) => r.id !== remark.id) }
            : g
        )
        .filter((g) => g.remarks.length > 0 || g.objectName.trim().length > 0);
      onUpdateNote({ groups: cleanedGroups });
      setEditingRemarkId(null);
      e.currentTarget.blur();
      return;
    }

    // Split remark cleanly at cursor position if Enter is pressed in the middle of the text (like native Notes!)
    const selStart = e.currentTarget.selectionStart ?? remark.text.length;
    const selEnd = e.currentTarget.selectionEnd ?? remark.text.length;
    const before = remark.text.slice(0, selStart).replace(/[\s,;:—–-]+$/, '').trim();
    const afterRaw = remark.text.slice(selEnd).replace(/^[\s,;:—–-]+/, '').trim();
    if (before && afterRaw) {
      const afterText = /^[а-яё]/.test(afterRaw[0])
        ? afterRaw[0].toUpperCase() + afterRaw.slice(1)
        : afterRaw;
      const now = Date.now();
      const splitRemark: InspectionRemark = {
        id: generateId(),
        text: afterText,
        createdAt: now,
      };
      const nextGroups = note.groups.map((g) => {
        if (g.id !== group.id) return g;
        const idx = g.remarks.findIndex((r) => r.id === remark.id);
        if (idx === -1) return g;
        const copy = [...g.remarks];
        copy[idx] = updateRemarkWithGrace(remark, before);
        copy.splice(idx + 1, 0, splitRemark);
        return { ...g, remarks: copy };
      });
      flushSync(() => {
        onUpdateNote({ groups: nextGroups });
        setEditingGroupId(null);
        setActionRemarkId(null);
        setActionGroupId(null);
        setEditingRemarkId(splitRemark.id);
      });
      const el = remarkInputRefs.current.get(splitRemark.id);
      if (el) {
        el.focus();
        el.setSelectionRange(0, 0);
      }
      return;
    }

    handleAddManualRemark(group.id, remark.id);
  };

  const handleAddManualObject = () => {
    const now = Date.now();
    const newGroup: InspectionGroup = {
      id: generateId(),
      objectName: '',
      objectType: 'general',
      createdAt: now,
      remarks: [{ id: generateId(), text: '', createdAt: now }],
    };
    flushSync(() => {
      onUpdateNote({ groups: [...note.groups, newGroup] });
      setActionRemarkId(null);
      setActionGroupId(null);
      setEditingRemarkId(null);
      setEditingGroupId(newGroup.id);
    });
    const el = groupInputRefs.current.get(newGroup.id);
    if (el) {
      el.focus();
    }
  };

  // ---------- 100% OFFLINE DICTATION OVER NATIVE KEYBOARD ----------

  const stopDeleteHold = () => {
    if (deleteHoldTimeoutRef.current) {
      window.clearTimeout(deleteHoldTimeoutRef.current);
      deleteHoldTimeoutRef.current = null;
    }
    if (deleteHoldIntervalRef.current) {
      window.clearInterval(deleteHoldIntervalRef.current);
      deleteHoldIntervalRef.current = null;
    }
  };

  const clearTimers = () => {
    if (cancelConfirmTimerRef.current) {
      window.clearTimeout(cancelConfirmTimerRef.current);
      cancelConfirmTimerRef.current = null;
    }
    stopDeleteHold();
  };

  const focusDictationInput = (cursorPos?: number) => {
    const el = dictationInputRef.current;
    if (!el) return;
    el.focus();
    if (typeof cursorPos === 'number') {
      const clamped = Math.max(0, Math.min(el.value.length, cursorPos));
      el.setSelectionRange(clamped, clamped);
    }
  };

  const handleStartDictation = () => {
    if (isDictating) return;
    clearTimers();
    prepareBeepAudio();
    playRecordBeep('start', soundVolume, vibrationEnabled);

    dictationSessionIdRef.current = generateId();
    hadLiveCommitsRef.current = false;
    activeCursorRef.current = 0;

    flushSync(() => {
      setEditingRemarkId(null);
      setEditingGroupId(null);
      setActionRemarkId(null);
      setActionGroupId(null);
      setOverflowOpen(false);
      setConfirmCancel(false);
      setAwaitingNewObject(false);
      setDictationDraft('');
      setDictationUndoStack([]);
      setIsDictating(true);
    });

    // Synchronous focus inside user tap opens iPhone / Android keyboard immediately
    focusDictationInput(0);
  };

  const handleCommitDictationChunk = () => {
    const chunk = dictationDraftRef.current.trim();
    if (!chunk) {
      if (awaitingNewObject) {
        onNotify('Сначала назовите новый объект');
      } else {
        onNotify('Продиктуйте замечание, затем нажмите «+ Замечание»');
      }
      focusDictationInput();
      return;
    }

    triggerHaptic(20, vibrationEnabled);
    hadLiveCommitsRef.current = true;
    const forceObj = awaitingNewObject;

    flushSync(() => {
      setAwaitingNewObject(false);
      setConfirmCancel(false);
      setDictationDraft('');
      setDictationUndoStack([]);
      onDictationFinished(chunk, {
        forceNewObject: forceObj || undefined,
        sessionId: dictationSessionIdRef.current ?? undefined,
      });
    });
    dictationDraftRef.current = '';
    activeCursorRef.current = 0;
    focusDictationInput(0);
  };

  const handleDictationNewObject = () => {
    const chunk = dictationDraftRef.current.trim();
    triggerHaptic(24, vibrationEnabled);

    if (chunk) {
      hadLiveCommitsRef.current = true;
      const forceObj = awaitingNewObject;
      flushSync(() => {
        setConfirmCancel(false);
        setDictationDraft('');
        setDictationUndoStack([]);
        setAwaitingNewObject(true);
        onDictationFinished(chunk, {
          forceNewObject: forceObj || undefined,
          sessionId: dictationSessionIdRef.current ?? undefined,
        });
      });
      dictationDraftRef.current = '';
      activeCursorRef.current = 0;
      onNotify('Назовите новый объект (стрелка, путь, мост…)');
      focusDictationInput(0);
      return;
    }

    const next = !awaitingNewObject;
    setAwaitingNewObject(next);
    onNotify(
      next
        ? 'Назовите новый объект (стрелка, путь, мост…)'
        : 'Режим нового объекта отменён'
    );
    focusDictationInput();
  };

  const applySingleWordDelete = (useLiveSelection: boolean): boolean => {
    const curText = dictationDraftRef.current;
    if (!curText) return false;

    const el = dictationInputRef.current;
    let selStart = activeCursorRef.current;
    let selEnd = activeCursorRef.current;

    if (useLiveSelection && el) {
      selStart = el.selectionStart ?? curText.length;
      selEnd = el.selectionEnd ?? curText.length;
    }

    const res = deleteWordAtCursor(curText, selStart, selEnd);
    if (!res.changed) return false;

    const prevSnapshot = { text: curText, cursor: selEnd };
    dictationDraftRef.current = res.text;
    activeCursorRef.current = res.cursor;

    flushSync(() => {
      setDictationUndoStack((prev) => [...prev.slice(-24), prevSnapshot]);
      setDictationDraft(res.text);
    });

    if (el) {
      el.focus();
      el.setSelectionRange(res.cursor, res.cursor);
    }
    return true;
  };

  const handleDeleteWordDown = (e: React.PointerEvent) => {
    e.preventDefault();
    stopDeleteHold();

    const changed = applySingleWordDelete(true);
    if (!changed) return;

    triggerHaptic(14, vibrationEnabled);

    if (!dictationDraftRef.current) return;

    window.addEventListener('pointerup', stopDeleteHold, { once: true });
    window.addEventListener('pointercancel', stopDeleteHold, { once: true });

    deleteHoldTimeoutRef.current = window.setTimeout(() => {
      deleteHoldIntervalRef.current = window.setInterval(() => {
        if (!applySingleWordDelete(false)) {
          stopDeleteHold();
          return;
        }
        triggerHaptic(10, vibrationEnabledRef.current);
      }, 190);
    }, 380);
  };

  const handleUndoDictationWord = () => {
    if (dictationUndoStack.length === 0) return;
    const prev = dictationUndoStack[dictationUndoStack.length - 1];
    dictationDraftRef.current = prev.text;
    activeCursorRef.current = prev.cursor;

    flushSync(() => {
      setDictationUndoStack((stack) => stack.slice(0, -1));
      setDictationDraft(prev.text);
    });
    triggerHaptic(12, vibrationEnabled);
    focusDictationInput(prev.cursor);
  };

  const handleFinishDictation = () => {
    clearTimers();
    const finalText = dictationDraftRef.current.trim();
    const forceObj = awaitingNewObject;
    const sid = dictationSessionIdRef.current ?? undefined;
    dictationSessionIdRef.current = null;
    const hadCommits = hadLiveCommitsRef.current;
    hadLiveCommitsRef.current = false;

    if (dictationInputRef.current) {
      dictationInputRef.current.blur();
    }

    setIsDictating(false);
    setAwaitingNewObject(false);
    setConfirmCancel(false);
    setDictationDraft('');
    setDictationUndoStack([]);
    dictationDraftRef.current = '';

    playRecordBeep('stop', soundVolume, vibrationEnabled);

    if (!finalText) {
      if (hadCommits) {
        onNotify('Диктовка завершена');
      }
      return;
    }

    onDictationFinished(finalText, {
      forceNewObject: forceObj || undefined,
      sessionId: sid,
    });
  };

  const handleCancelTap = () => {
    // If nothing is typed/dictated in the box yet -> close immediately in 1 tap
    if (!dictationDraftRef.current.trim()) {
      clearTimers();
      dictationSessionIdRef.current = null;
      hadLiveCommitsRef.current = false;
      if (dictationInputRef.current) {
        dictationInputRef.current.blur();
      }
      setIsDictating(false);
      setAwaitingNewObject(false);
      setConfirmCancel(false);
      setDictationDraft('');
      setDictationUndoStack([]);
      return;
    }

    if (!confirmCancel) {
      setConfirmCancel(true);
      onNotify('Нажмите «✕» ещё раз, чтобы сбросить набранный текст');
      if (cancelConfirmTimerRef.current) window.clearTimeout(cancelConfirmTimerRef.current);
      cancelConfirmTimerRef.current = window.setTimeout(() => {
        setConfirmCancel(false);
      }, 3000);
      return;
    }

    clearTimers();
    dictationSessionIdRef.current = null;
    hadLiveCommitsRef.current = false;
    if (dictationInputRef.current) {
      dictationInputRef.current.blur();
    }
    setIsDictating(false);
    setAwaitingNewObject(false);
    setConfirmCancel(false);
    setDictationDraft('');
    setDictationUndoStack([]);
    dictationDraftRef.current = '';
    onNotify('Текущая фраза сброшена');
  };

  const datePlaceholder = formatDefaultDateTitle(note.createdAt);
  const dateLabel = new Date(note.createdAt).toLocaleDateString('ru-RU', {
    day: '2-digit',
    month: 'long',
    year: 'numeric',
  });
  const canUndo = undoSnapshot?.noteId === note.id && !isDictating;
  const hasDraftText = dictationDraft.length > 0;
  const currentTargetObjectName =
    note.groups.length > 0 ? note.groups[note.groups.length - 1].objectName.trim() : '';
  const groupPendingDelete = confirmDeleteGroupId
    ? note.groups.find((g) => g.id === confirmDeleteGroupId) ?? null
    : null;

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
      onTouchCancel={handleEditorTouchCancel}
    >
      {/* ULTRA-CLEAN TOP BAR (NO DUPLICATE «ДОКУМЕНТ» BUTTON — THIS SCREEN IS THE DOCUMENT) */}
      <header className="editor-topbar">
        <button
          className="icon-btn accent mobile-only"
          onClick={onBack}
          disabled={isDictating}
          style={{ paddingLeft: 2, flexShrink: 0 }}
        >
          <ChevronLeft size={22} />
          <span>Осмотры</span>
        </button>

        <div className="icon-actions" style={{ marginLeft: 'auto', flexShrink: 0 }}>
          <button
            className="icon-btn accent"
            onClick={onOpenShare}
            disabled={isDictating}
            title="Отправить осмотр в техотдел или мастеру"
          >
            <Share2 size={18} />
            <span>Поделиться</span>
          </button>

          <button
            className="icon-btn"
            onClick={() => setOverflowOpen((v) => !v)}
            disabled={isDictating}
            aria-label="Ещё действия"
            title="Ещё"
          >
            <MoreVertical size={19} />
          </button>
        </div>

        {overflowOpen && !isDictating && (
          <div className="overflow-menu" onClick={(e) => e.stopPropagation()}>
            <button
              className="overflow-item"
              onClick={() => {
                setOverflowOpen(false);
                onUpdateNote({ pinned: !note.pinned });
              }}
            >
              <Pin size={16} />
              {note.pinned ? 'Открепить осмотр' : 'Закрепить вверху'}
            </button>
            <button
              className="overflow-item danger"
              onClick={() => {
                setOverflowOpen(false);
                onRequestDeleteNote();
              }}
            >
              <Trash2 size={16} />
              Удалить осмотр
            </button>
          </div>
        )}
      </header>

      {/* MAIN SCROLL AREA — CLEAN NATIVE-NOTES PLAIN TEXT DOCUMENT */}
      <div
        ref={editorScrollRef}
        className="editor-scroll doc-plain-scroll"
        onClick={() => {
          if (!isDictating) {
            dismissAllEditing();
          }
        }}
      >
        {/* HIDDEN EARLIER OBJECTS NOTICE DURING DICTATION */}
        {isDictating && numberedGroups.length > visibleGroups.length && (
          <div className="focus-hint">
            Показаны 2 последних объекта (ещё {numberedGroups.length - visibleGroups.length} откроются
            после завершения)
          </div>
        )}

        <article className={`plain-doc-sheet ${isDictating ? 'is-recording' : ''}`}>
          {/* DOCUMENT TITLE, DATE & QUIET 1-LINE GESTURE HINT */}
          {!isDictating && (
            <div className="plain-doc-header" onClick={(e) => e.stopPropagation()}>
              <AutoTextarea
                className="editor-title-input"
                enterKeyHint="done"
                fontSize={fontSize}
                value={note.title}
                placeholder={datePlaceholder}
                textareaRef={(el) => {
                  titleInputRef.current = el;
                }}
                onChange={(val) => onUpdateNote({ title: val.replace(/\r?\n/g, ' ') })}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    e.currentTarget.blur();
                  }
                }}
              />
              <div className="plain-doc-date">{dateLabel}</div>
              {summary.totalRemarks > 0 && (
                <div className="plain-doc-gesture-hint">
                  Нажмите — править · удерживайте — выделить, поделиться, удалить
                </div>
              )}
            </div>
          )}

          {/* EMPTY DOCUMENT SHEET — TAP ANYWHERE TO START TYPING ITEM 1 */}
          {visibleGroups.length === 0 && !isDictating ? (
            <div
              className="plain-doc-empty"
              onClick={(e) => {
                e.stopPropagation();
                handleAddManualRemark();
              }}
            >
              <p className="plain-doc-empty-text">
                Нажмите <strong>«Диктовать»</strong> внизу или коснитесь этого листа, чтобы
                написать п. 1
              </p>
            </div>
          ) : (
            <div className="plain-doc-body">
              {visibleGroups.map(({ group, items }, idx) => {
                const isCurrentFocus = isDictating && idx === visibleGroups.length - 1;
                const isPrevFocus = isDictating && idx < visibleGroups.length - 1;
                const isEditingHeader = !isDictating && editingGroupId === group.id;
                const isHeaderMenuOpen = !isDictating && actionGroupId === group.id;
                const showHeader =
                  Boolean(group.objectName.trim()) ||
                  isEditingHeader ||
                  isHeaderMenuOpen ||
                  (note.groups.length > 1 && idx > 0);

                return (
                  <section
                    key={group.id}
                    className={[
                      'plain-doc-section',
                      idx === 0 ? 'is-first' : '',
                      group.highlighted ? 'highlighted' : '',
                      isCurrentFocus ? 'focus-active' : '',
                      isPrevFocus ? 'focus-previous' : '',
                    ]
                      .filter(Boolean)
                      .join(' ')}
                  >
                    {showHeader && (
                      <div className="plain-obj-block">
                        <div
                          className={`plain-obj-heading ${isHeaderMenuOpen ? 'menu-open' : ''}`}
                          onPointerDown={(e) => {
                            if (isEditingHeader) return;
                            startLongPress(e, () => {
                              setEditingRemarkId(null);
                              setEditingGroupId(null);
                              setActionRemarkId(null);
                              setActionGroupId(group.id);
                            });
                          }}
                          onPointerMove={moveLongPress}
                          onPointerUp={cancelLongPress}
                          onPointerCancel={cancelLongPress}
                          onContextMenu={(e) => {
                            if (!isEditingHeader) e.preventDefault();
                          }}
                          onClick={(e) => {
                            e.stopPropagation();
                            if (isDictating) return;
                            if (longPressFiredRef.current) {
                              longPressFiredRef.current = false;
                              return;
                            }
                            if (isEditingHeader) return;
                            if (actionRemarkId || actionGroupId) {
                              setActionRemarkId(null);
                              setActionGroupId(null);
                              return;
                            }
                            editingGroupPrevNameRef.current = group.objectName.trim();
                            flushSync(() => {
                              setEditingRemarkId(null);
                              setEditingGroupId(group.id);
                            });
                            const grpInput = groupInputRefs.current.get(group.id);
                            if (grpInput) {
                              grpInput.focus();
                              grpInput.setSelectionRange(
                                grpInput.value.length,
                                grpInput.value.length
                              );
                            }
                          }}
                        >
                          {isEditingHeader ? (
                            <input
                              ref={(el) => {
                                if (el) groupInputRefs.current.set(group.id, el);
                                else groupInputRefs.current.delete(group.id);
                              }}
                              className="plain-obj-input"
                              autoFocus
                              value={group.objectName}
                              placeholder="Стрелка №…, путь, тупик, мост…"
                              onChange={(e) => handleRenameGroup(group.id, e.target.value)}
                              onBlur={() => {
                                if (
                                  !group.objectName.trim() &&
                                  editingGroupPrevNameRef.current &&
                                  group.remarks.some((r) => r.text.trim())
                                ) {
                                  handleRenameGroup(group.id, editingGroupPrevNameRef.current);
                                }
                                setEditingGroupId(null);
                              }}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter') {
                                  e.currentTarget.blur();
                                }
                              }}
                            />
                          ) : (
                            <div
                              className={`plain-obj-title ${
                                !group.objectName.trim() ? 'is-placeholder' : ''
                              }`}
                            >
                              {group.objectName.trim() || 'Без названия (нажмите, чтобы назвать)'}
                            </div>
                          )}
                        </div>

                        {isHeaderMenuOpen && (
                          <div
                            className="plain-action-bar"
                            onClick={(e) => e.stopPropagation()}
                            onPointerDown={(e) => e.stopPropagation()}
                          >
                            <button
                              type="button"
                              className="mini-btn"
                              onClick={() => handleAddManualRemark(group.id)}
                            >
                              <Plus size={15} />
                              Строка
                            </button>
                            <button
                              type="button"
                              className={`mini-btn ${group.highlighted ? 'highlight-on' : ''}`}
                              onClick={() => toggleGroupHighlight(group.id)}
                            >
                              <Highlighter size={15} />
                              {group.highlighted ? 'Снять' : 'Выделить'}
                            </button>
                            <button
                              type="button"
                              className="mini-btn accent"
                              onClick={() => handleShareSingleGroup(group)}
                            >
                              <Share2 size={15} />
                              Поделиться
                            </button>
                            <button
                              type="button"
                              className="mini-btn danger"
                              onClick={() => handleRequestDeleteGroup(group)}
                            >
                              <Trash2 size={15} />
                              Удалить
                            </button>
                          </div>
                        )}
                      </div>
                    )}

                    <div className="plain-remarks-list">
                      {items.map(({ num, remark }) => {
                        const severity = detectRemarkSeverity(remark.text);
                        const isClosure = severity === 'closure';
                        const isRestriction = severity === 'restriction';
                        const isEditingThis = !isDictating && editingRemarkId === remark.id;
                        const isMenuOpen = !isDictating && actionRemarkId === remark.id;

                        return (
                          <div
                            key={remark.id}
                            className={[
                              'plain-remark-row',
                              isClosure ? 'is-closure' : '',
                              isRestriction ? 'is-restriction' : '',
                              remark.highlighted ? 'highlighted' : '',
                              remark.resolved ? 'resolved' : '',
                              isMenuOpen ? 'menu-open' : '',
                              isEditingThis ? 'editing' : '',
                            ]
                              .filter(Boolean)
                              .join(' ')}
                            onPointerDown={(e) => {
                              if (isEditingThis) return;
                              startLongPress(e, () => {
                                setEditingRemarkId(null);
                                setEditingGroupId(null);
                                setActionGroupId(null);
                                setActionRemarkId(remark.id);
                              });
                            }}
                            onPointerMove={moveLongPress}
                            onPointerUp={cancelLongPress}
                            onPointerCancel={cancelLongPress}
                            onContextMenu={(e) => {
                              if (!isEditingThis) e.preventDefault();
                            }}
                            onClick={(e) => {
                              e.stopPropagation();
                              if (isDictating) return;
                              if (longPressFiredRef.current) {
                                longPressFiredRef.current = false;
                                return;
                              }
                              if (isEditingThis) return;

                              // If an action bar was open -> dismiss cleanly on first tap
                              if (actionRemarkId || actionGroupId) {
                                setActionRemarkId(null);
                                setActionGroupId(null);
                                return;
                              }

                              // 1 tap -> immediate synchronous editing (iOS Safari keyboard-safe!)
                              flushSync(() => {
                                setEditingGroupId(null);
                                setEditingRemarkId(remark.id);
                              });
                              const el = remarkInputRefs.current.get(remark.id);
                              if (el) {
                                el.focus();
                                el.setSelectionRange(el.value.length, el.value.length);
                              }
                            }}
                          >
                            <div className="plain-remark-main">
                              <span className="plain-remark-num">{num}.</span>

                              {isEditingThis ? (
                                <AutoTextarea
                                  value={remark.text}
                                  disabled={isDictating}
                                  fontSize={fontSize}
                                  placeholder="Введите замечание..."
                                  textareaRef={(el) => {
                                    if (el) remarkInputRefs.current.set(remark.id, el);
                                    else remarkInputRefs.current.delete(remark.id);
                                  }}
                                  onKeyDown={(ev) => handleRemarkKeyDown(ev, group, remark)}
                                  onBlur={() => {
                                    setEditingRemarkId((cur) => (cur === remark.id ? null : cur));
                                  }}
                                  onChange={(val) => handleEditRemark(group.id, remark.id, val)}
                                />
                              ) : (
                                <div
                                  className={`plain-remark-text ${
                                    !remark.text.trim() ? 'is-placeholder' : ''
                                  }`}
                                >
                                  {remark.text || 'Нажмите, чтобы ввести замечание…'}
                                </div>
                              )}

                              <span className="remark-time">
                                {formatTimeHM(remark.createdAt)}
                                {remark.editedAt && (
                                  <span className="remark-time-edited">
                                    ред. {formatEditedTime(remark.createdAt, remark.editedAt)}
                                  </span>
                                )}
                              </span>
                            </div>

                            {isMenuOpen && (
                              <div
                                className="plain-action-bar"
                                onClick={(e) => e.stopPropagation()}
                                onPointerDown={(e) => e.stopPropagation()}
                              >
                                <button
                                  type="button"
                                  className={`mini-btn ${remark.resolved ? 'resolved-on' : ''}`}
                                  onClick={() => toggleRemarkResolved(group.id, remark.id)}
                                >
                                  <CheckCircle2 size={15} />
                                  {remark.resolved ? 'Вернуть' : 'Устранено'}
                                </button>
                                <button
                                  type="button"
                                  className={`mini-btn ${remark.highlighted ? 'highlight-on' : ''}`}
                                  onClick={() => toggleRemarkHighlight(group.id, remark.id)}
                                >
                                  <Highlighter size={15} />
                                  {remark.highlighted ? 'Снять' : 'Выделить'}
                                </button>
                                <button
                                  type="button"
                                  className="mini-btn accent"
                                  onClick={() => handleShareSingleRemark(group, remark)}
                                >
                                  <Share2 size={15} />
                                  Поделиться
                                </button>
                                <button
                                  type="button"
                                  className="mini-btn danger"
                                  onClick={() => handleDeleteRemark(group.id, remark.id)}
                                >
                                  <Trash2 size={15} />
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

          {/* SUBTLE TEXT LINKS FOR MANUAL ENTRY */}
          {!isDictating && visibleGroups.length > 0 && (
            <div className="plain-inline-links" onClick={(e) => e.stopPropagation()}>
              <button
                type="button"
                className="plain-text-link"
                onClick={() => handleAddManualRemark()}
              >
                <Plus size={15} />
                замечание
              </button>
              <button
                type="button"
                className="plain-text-link"
                onClick={handleAddManualObject}
              >
                <FolderPlus size={15} />
                новый объект
              </button>
            </div>
          )}

          {/* INLINE SUMMARY FOOTER RIGHT AT THE BOTTOM OF THE TEXT DOCUMENT */}
          {!isDictating && summary.totalRemarks > 0 && (
            <footer className="plain-doc-summary" onClick={(e) => e.stopPropagation()}>
              <div className="plain-summary-total">
                Итого выявлено замечаний: <strong>{summary.totalRemarks}</strong>
              </div>
              {breakdownLine && <div className="plain-summary-breakdown">{breakdownLine}</div>}
              {summary.restrictionsCount > 0 && (
                <div className="plain-summary-flag restriction">
                  • с ограничением скорости / ОДР: <strong>{summary.restrictionsCount}</strong>
                </div>
              )}
              {summary.closuresCount > 0 && (
                <div className="plain-summary-flag closure">
                  • с закрытием: <strong>{summary.closuresCount}</strong>
                </div>
              )}
              {summary.resolvedCount > 0 && (
                <div className="plain-summary-flag resolved">
                  • устранено: <strong>{summary.resolvedCount}</strong> из {summary.totalRemarks}
                </div>
              )}
            </footer>
          )}
        </article>

        {/* 100% OFFLINE DICTATION PANEL OVER NATIVE PHONE KEYBOARD */}
        {isDictating && (
          <section
            className={`live-transcript-card offline-dict-card ${
              awaitingNewObject ? 'awaiting-object' : ''
            }`}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="offline-dict-head">
              <div
                className={`offline-dict-label ${awaitingNewObject ? 'awaiting' : ''}`}
                title={
                  awaitingNewObject
                    ? 'Новый объект'
                    : currentTargetObjectName
                      ? `В объект: ${currentTargetObjectName}`
                      : 'Диктовка (офлайн)'
                }
              >
                <span className={`offline-dict-dot ${awaitingNewObject ? 'awaiting' : ''}`} />
                <span className="offline-dict-label-text">
                  {awaitingNewObject
                    ? 'Новый объект'
                    : currentTargetObjectName
                      ? `В объект: ${currentTargetObjectName}`
                      : 'Диктовка (офлайн)'}
                </span>
              </div>

              <div className="offline-dict-actions">
                <button
                  type="button"
                  className="offline-dict-icon-btn"
                  disabled={dictationUndoStack.length === 0}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={handleUndoDictationWord}
                  aria-label="Вернуть стёртое слово"
                  title="Вернуть стёртое слово"
                >
                  <Undo2 size={17} />
                </button>
                <button
                  type="button"
                  className={`offline-dict-icon-btn cancel ${confirmCancel ? 'confirming' : ''}`}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={handleCancelTap}
                  aria-label={confirmCancel ? 'Подтвердить сброс' : 'Закрыть диктовку'}
                  title={
                    hasDraftText
                      ? confirmCancel
                        ? 'Нажмите ещё раз, чтобы сбросить текст'
                        : 'Сбросить текущую фразу (2 нажатия)'
                      : 'Закрыть диктовку'
                  }
                >
                  <X size={18} />
                </button>
                <button
                  type="button"
                  className="offline-dict-done-btn"
                  onClick={handleFinishDictation}
                >
                  <Check size={16} />
                  <span>Готово</span>
                </button>
              </div>
            </div>

            <textarea
              ref={dictationInputRef}
              className="offline-dict-textarea"
              rows={3}
              enterKeyHint="send"
              value={dictationDraft}
              placeholder={
                awaitingNewObject
                  ? 'Назовите объект (Стрелка 12, Путь 3, Мост…) и нажмите «Создать»'
                  : 'Нажмите микрофон на клавиатуре и говорите…'
              }
              onChange={(e) => {
                const rawVal = e.target.value;
                const nativeEv = e.nativeEvent as InputEvent | undefined;
                // Handle Android/iOS soft-keyboard Return (insertLineBreak) & prevent stray "\n" after Enter
                if (nativeEv?.inputType === 'insertLineBreak') {
                  const cleaned = rawVal.replace(/\r?\n/g, ' ').trim();
                  if (cleaned) {
                    dictationDraftRef.current = cleaned;
                    handleCommitDictationChunk();
                  } else {
                    dictationDraftRef.current = '';
                    activeCursorRef.current = 0;
                    setDictationDraft('');
                  }
                  return;
                }
                const val = rawVal.trim() === '' && /[\r\n]/.test(rawVal) ? '' : rawVal;
                dictationDraftRef.current = val;
                activeCursorRef.current = e.target.selectionStart ?? val.length;
                setDictationDraft(val);
                if (confirmCancel) setConfirmCancel(false);
              }}
              onSelect={(e) => {
                activeCursorRef.current =
                  e.currentTarget.selectionStart ?? e.currentTarget.value.length;
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  handleCommitDictationChunk();
                }
              }}
            />
          </section>
        )}
      </div>

      {/* INLINE UNDO BAR AFTER DELETING A REMARK / EMPTY OBJECT */}
      {!isDictating && deletedUndo && (
        <div className="delete-undo-bar">
          <span>{deletedUndo.label}</span>
          <button type="button" className="delete-undo-btn" onClick={handleRestoreDeleted}>
            <Undo2 size={15} />
            Отменить
          </button>
        </div>
      )}

      {/* OFFLINE DICTATION THUMB CONTROLS RIGHT ABOVE KEYBOARD (NEVER CLOSES KEYBOARD!) */}
      {isDictating && (
        <div className="live-controls-bar offline-controls-bar">
          <button
            type="button"
            className="live-ctrl-btn primary"
            onMouseDown={(e) => e.preventDefault()}
            onClick={handleCommitDictationChunk}
          >
            <Plus size={18} />
            <span>{awaitingNewObject ? 'Создать' : 'Замечание'}</span>
          </button>

          <button
            type="button"
            className={`live-ctrl-btn ${awaitingNewObject ? 'active-obj' : ''}`}
            onMouseDown={(e) => e.preventDefault()}
            onClick={handleDictationNewObject}
          >
            <FolderPlus size={18} />
            <span>Новый объект</span>
          </button>

          <button
            type="button"
            className="live-ctrl-btn erase"
            disabled={!hasDraftText}
            onPointerDown={handleDeleteWordDown}
            onPointerUp={stopDeleteHold}
            onPointerCancel={stopDeleteHold}
            onPointerLeave={stopDeleteHold}
            onMouseDown={(e) => e.preventDefault()}
            onContextMenu={(e) => e.preventDefault()}
            title="Удаляет слово слева от курсора (или выделенный фрагмент); удерживайте для быстрого удаления"
          >
            <Delete size={18} />
            <span>Слово</span>
          </button>
        </div>
      )}

      {/* BOTTOM SINGLE-BUTTON DICTATION BAR (HIDDEN WHILE KEYBOARD PANEL IS OPEN) */}
      {!isDictating && (
        <div className="dictation-bar">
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
        </div>
      )}

      {/* CONFIRMATION DIALOG FOR DELETING AN OBJECT WITH REMARKS */}
      {groupPendingDelete && (
        <div
          className="confirm-backdrop"
          onClick={() => setConfirmDeleteGroupId(null)}
          role="dialog"
          aria-modal="true"
          aria-labelledby="confirm-del-obj-title"
        >
          <div className="confirm-dialog" onClick={(e) => e.stopPropagation()}>
            <div className="confirm-icon-circle">
              <AlertTriangle size={24} />
            </div>
            <h3 id="confirm-del-obj-title" className="confirm-title">
              Удалить объект?
            </h3>
            <p className="confirm-warning-text">
              Будет удалён объект{' '}
              <strong>«{groupPendingDelete.objectName.trim() || 'Без названия'}»</strong> и{' '}
              {pluralizeRemarksRu(
                groupPendingDelete.remarks.filter((r) => r.text.trim().length > 0).length
              )}
              .
            </p>
            <div className="confirm-actions">
              <button
                type="button"
                className="btn-secondary confirm-btn"
                onClick={() => setConfirmDeleteGroupId(null)}
              >
                Отмена
              </button>
              <button
                type="button"
                className="confirm-btn-danger"
                onClick={handleConfirmDeleteGroup}
              >
                <Trash2 size={16} />
                Удалить
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
