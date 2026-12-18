import React, { useRef } from 'react';
import { Pin, Share2, X } from 'lucide-react';
import { getNoteDisplayTitle, NoteItem } from '../storage/db';
import { computeNoteSummary, getNotePreviewText } from '../utils/inspectionParser';

interface NoteListItemProps {
  note: NoteItem;
  isActive: boolean;
  isOpening: boolean;
  isSelectedForAction: boolean;
  onOpen: () => void;
  onSelectForAction: () => void;
  onClearSelection: () => void;
  onShare: () => void;
}

export const NoteListItem: React.FC<NoteListItemProps> = ({
  note,
  isActive,
  isOpening,
  isSelectedForAction,
  onOpen,
  onSelectForAction,
  onClearSelection,
  onShare,
}) => {
  const longPressTimerRef = useRef<number | null>(null);
  const longPressFiredRef = useRef(false);
  const pointerDownPosRef = useRef<{ x: number; y: number } | null>(null);

  const sum = computeNoteSummary(note.groups);
  const preview = getNotePreviewText(note);
  const dateStr = new Date(note.updatedAt).toLocaleDateString('ru-RU', {
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });

  const cancelLongPress = () => {
    if (longPressTimerRef.current) {
      window.clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
  };

  // Long press selects the whole inspection card (never text) to quickly Share
  const handlePointerDown = (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    longPressFiredRef.current = false;
    pointerDownPosRef.current = { x: e.clientX, y: e.clientY };
    cancelLongPress();
    longPressTimerRef.current = window.setTimeout(() => {
      longPressFiredRef.current = true;
      longPressTimerRef.current = null;
      if (typeof navigator !== 'undefined' && 'vibrate' in navigator) {
        try {
          navigator.vibrate(25);
        } catch {
          // ignore
        }
      }
      onSelectForAction();
    }, 450);
  };

  const handlePointerMove = (e: React.PointerEvent) => {
    const start = pointerDownPosRef.current;
    if (!start || !longPressTimerRef.current) return;
    if (Math.abs(e.clientX - start.x) > 8 || Math.abs(e.clientY - start.y) > 8) {
      cancelLongPress();
    }
  };

  const handlePointerUpOrCancel = () => {
    pointerDownPosRef.current = null;
    cancelLongPress();
  };

  const handleCardClick = (e?: React.MouseEvent) => {
    e?.stopPropagation();
    if (longPressFiredRef.current) {
      longPressFiredRef.current = false;
      return;
    }
    if (isSelectedForAction) {
      onClearSelection();
      return;
    }
    onOpen();
  };

  return (
    <div
      role="button"
      tabIndex={0}
      className={[
        'note-card',
        isActive ? 'active' : '',
        isOpening ? 'opening' : '',
        isSelectedForAction ? 'selected-for-action' : '',
      ]
        .filter(Boolean)
        .join(' ')}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUpOrCancel}
      onPointerCancel={handlePointerUpOrCancel}
      onContextMenu={(e) => e.preventDefault()}
      onClick={handleCardClick}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          handleCardClick();
        }
      }}
    >
      <div className="note-card-head">
        <div className="note-card-title">
          {note.pinned && <Pin size={14} style={{ color: 'var(--accent)' }} />}
          <span>{getNoteDisplayTitle(note)}</span>
        </div>
        <span className="note-card-date">{dateStr}</span>
      </div>
      <div className="note-card-preview">
        {preview || 'Пустая заметка — нажмите, чтобы диктовать…'}
      </div>
      {sum.totalRemarks > 0 && (
        <div className="note-card-stats">
          <span className="stat-chip">Замечаний: {sum.totalRemarks}</span>
          {sum.restrictionsCount > 0 && (
            <span className="stat-chip restriction">Огр/ОДР: {sum.restrictionsCount}</span>
          )}
          {sum.closuresCount > 0 && (
            <span className="stat-chip alert">Закр: {sum.closuresCount}</span>
          )}
        </div>
      )}

      {/* Inline action bar shown directly on card when long-pressed (Share only, no accidental Delete) */}
      {isSelectedForAction && (
        <div
          className="note-card-action-bar"
          onClick={(e) => e.stopPropagation()}
          onPointerDown={(e) => e.stopPropagation()}
        >
          <button
            type="button"
            className="mini-btn accent"
            style={{ flex: 1, height: 38, justifyContent: 'center', fontSize: 13.5 }}
            onClick={() => {
              onClearSelection();
              onShare();
            }}
          >
            <Share2 size={16} />
            Поделиться осмотром
          </button>
          <button
            type="button"
            className="mini-btn"
            style={{ height: 38, width: 38, padding: 0, justifyContent: 'center' }}
            onClick={onClearSelection}
            aria-label="Снять выделение"
          >
            <X size={16} />
          </button>
        </div>
      )}
    </div>
  );
};
