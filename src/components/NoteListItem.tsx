import React, { useRef, useState } from 'react';
import { Pin, Share2, Trash2, X } from 'lucide-react';
import { getNoteDisplayTitle, NoteItem } from '../storage/db';
import { computeNoteSummary, getNotePreviewText } from '../utils/inspectionParser';

interface NoteListItemProps {
  note: NoteItem;
  isActive: boolean;
  isSelectedForAction: boolean;
  isSwipedOpen: boolean;
  onOpen: () => void;
  onSelectForAction: () => void;
  onClearSelection: () => void;
  onSwipeOpen: () => void;
  onSwipeClose: () => void;
  onShare: () => void;
  onDelete: () => void;
}

const SWIPE_REVEAL_PX = 144;

export const NoteListItem: React.FC<NoteListItemProps> = ({
  note,
  isActive,
  isSelectedForAction,
  isSwipedOpen,
  onOpen,
  onSelectForAction,
  onClearSelection,
  onSwipeOpen,
  onSwipeClose,
  onShare,
  onDelete,
}) => {
  const longPressTimerRef = useRef<number | null>(null);
  const longPressFiredRef = useRef(false);
  const pointerDownPosRef = useRef<{ x: number; y: number } | null>(null);
  const touchStartRef = useRef<{ x: number; y: number; baseOffset: number } | null>(null);
  const isHorizontalSwipeRef = useRef(false);
  const dragOffsetRef = useRef<number | null>(null);
  const [dragOffset, setDragOffset] = useState<number | null>(null);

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

  // --- Long press (works with both touch and mouse) ---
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
      onSwipeClose();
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

  // --- Horizontal swipe left to reveal Share & Delete ---
  const handleTouchStart = (e: React.TouchEvent) => {
    if (!e.touches || e.touches.length !== 1) return;
    const t = e.touches[0];
    touchStartRef.current = {
      x: t.clientX,
      y: t.clientY,
      baseOffset: isSwipedOpen ? -SWIPE_REVEAL_PX : 0,
    };
    isHorizontalSwipeRef.current = false;
    dragOffsetRef.current = null;
  };

  const handleTouchMove = (e: React.TouchEvent) => {
    const start = touchStartRef.current;
    if (!start || !e.touches || e.touches.length !== 1) return;
    const t = e.touches[0];
    const dx = t.clientX - start.x;
    const dy = t.clientY - start.y;

    if (Math.abs(dx) > 8 || Math.abs(dy) > 8) {
      cancelLongPress();
    }

    if (!isHorizontalSwipeRef.current) {
      if (Math.abs(dx) > 12 && Math.abs(dx) > Math.abs(dy) * 1.35) {
        isHorizontalSwipeRef.current = true;
      } else if (Math.abs(dy) > 12) {
        touchStartRef.current = null;
        return;
      } else {
        return;
      }
    }

    const raw = start.baseOffset + dx;
    const clamped = Math.max(-SWIPE_REVEAL_PX - 18, Math.min(12, raw));
    dragOffsetRef.current = clamped;
    setDragOffset(clamped);
  };

  const handleTouchEnd = () => {
    cancelLongPress();
    if (!isHorizontalSwipeRef.current) {
      touchStartRef.current = null;
      dragOffsetRef.current = null;
      setDragOffset(null);
      return;
    }

    const finalOffset = dragOffsetRef.current ?? (isSwipedOpen ? -SWIPE_REVEAL_PX : 0);
    dragOffsetRef.current = null;
    setDragOffset(null);
    touchStartRef.current = null;

    if (finalOffset < -SWIPE_REVEAL_PX * 0.4) {
      onClearSelection();
      onSwipeOpen();
    } else {
      onSwipeClose();
    }
  };

  const handleCardClick = (e?: React.MouseEvent) => {
    e?.stopPropagation();
    if (longPressFiredRef.current) {
      longPressFiredRef.current = false;
      return;
    }
    if (isHorizontalSwipeRef.current) {
      isHorizontalSwipeRef.current = false;
      return;
    }
    if (isSwipedOpen) {
      onSwipeClose();
      return;
    }
    if (isSelectedForAction) {
      onClearSelection();
      return;
    }
    onOpen();
  };

  const translateX = dragOffset !== null ? dragOffset : isSwipedOpen ? -SWIPE_REVEAL_PX : 0;

  return (
    <div className="note-swipe-wrapper">
      {/* Revealed action buttons behind card on swipe left */}
      <div className="note-swipe-actions" aria-hidden={!isSwipedOpen} onClick={(e) => e.stopPropagation()}>
        <button
          type="button"
          className="swipe-action-btn share"
          onClick={() => {
            onSwipeClose();
            onShare();
          }}
        >
          <Share2 size={18} />
          <span>Поделиться</span>
        </button>
        <button
          type="button"
          className="swipe-action-btn delete"
          onClick={() => {
            onSwipeClose();
            onDelete();
          }}
        >
          <Trash2 size={18} />
          <span>Удалить</span>
        </button>
      </div>

      {/* Main Note Card */}
      <div
        role="button"
        tabIndex={0}
        className={[
          'note-card',
          isActive ? 'active' : '',
          isSelectedForAction ? 'selected-for-action' : '',
        ]
          .filter(Boolean)
          .join(' ')}
        style={{
          transform: `translateX(${translateX}px)`,
          transition: dragOffset !== null ? 'none' : 'transform 0.2s ease',
        }}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUpOrCancel}
        onPointerCancel={handlePointerUpOrCancel}
        onTouchStart={handleTouchStart}
        onTouchMove={handleTouchMove}
        onTouchEnd={handleTouchEnd}
        onTouchCancel={handleTouchEnd}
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

        {/* Inline action bar shown directly on card when long-pressed */}
        {isSelectedForAction && (
          <div
            className="note-card-action-bar"
            onClick={(e) => e.stopPropagation()}
            onPointerDown={(e) => e.stopPropagation()}
            onTouchStart={(e) => e.stopPropagation()}
          >
            <button
              type="button"
              className="mini-btn accent"
              style={{ flex: 1, height: 36, justifyContent: 'center' }}
              onClick={() => {
                onClearSelection();
                onShare();
              }}
            >
              <Share2 size={15} />
              Поделиться
            </button>
            <button
              type="button"
              className="mini-btn danger"
              style={{ flex: 1, height: 36, justifyContent: 'center' }}
              onClick={() => {
                onClearSelection();
                onDelete();
              }}
            >
              <Trash2 size={15} />
              Удалить
            </button>
            <button
              type="button"
              className="mini-btn"
              style={{ height: 36, width: 36, padding: 0, justifyContent: 'center' }}
              onClick={onClearSelection}
              aria-label="Снять выделение"
            >
              <X size={16} />
            </button>
          </div>
        )}
      </div>
    </div>
  );
};
