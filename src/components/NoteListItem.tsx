import React, { useEffect, useRef, useState } from 'react';
import {
  Check,
  ChevronRight,
  Pin,
  PinOff,
  Share2,
  Trash2,
  X,
} from 'lucide-react';
import { getNoteDisplayTitle, NoteItem } from '../storage/db';
import { computeNoteSummary } from '../utils/inspectionParser';
import { triggerHaptic } from '../utils/haptics';

interface NoteListItemProps {
  note: NoteItem;
  isActive: boolean;
  isOpening: boolean;
  isSelectedForAction: boolean;
  hasAnySelection: boolean;
  isSwipedOpen: boolean;
  hasAnySwipeOpen: boolean;
  vibrationEnabled: boolean;
  onOpen: () => void;
  onSelectForAction: () => void;
  onClearSelection: () => void;
  onSwipeOpen: () => void;
  onSwipeClose: () => void;
  onTogglePin: () => void;
  onShare: () => void;
  onRequestDelete: () => void;
}

const SWIPE_REVEAL_PX = 216; // 3 crisp 72px buttons: Pin / Share / Delete
const LONG_PRESS_MS = 520;

function formatCompactListDate(timestamp: number): string {
  const date = new Date(timestamp);
  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startOfYesterday = startOfToday - 86_400_000;

  if (timestamp >= startOfToday) {
    return date.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
  }
  if (timestamp >= startOfYesterday) {
    return 'Вчера';
  }
  return date
    .toLocaleDateString('ru-RU', { day: '2-digit', month: 'short' })
    .replace(/\.$/, '');
}

function getStructuredPreview(note: NoteItem): { objectPrefix: string; text: string } | null {
  for (const g of note.groups) {
    for (const r of g.remarks) {
      const cleaned = r.text.trim();
      if (cleaned) {
        return {
          objectPrefix: g.objectName.trim(),
          text: cleaned,
        };
      }
    }
  }
  return null;
}

export const NoteListItem: React.FC<NoteListItemProps> = ({
  note,
  isActive,
  isOpening,
  isSelectedForAction,
  hasAnySelection,
  isSwipedOpen,
  hasAnySwipeOpen,
  vibrationEnabled,
  onOpen,
  onSelectForAction,
  onClearSelection,
  onSwipeOpen,
  onSwipeClose,
  onTogglePin,
  onShare,
  onRequestDelete,
}) => {
  const fgRef = useRef<HTMLDivElement | null>(null);
  const longPressTimerRef = useRef<number | null>(null);
  const longPressFiredRef = useRef(false);
  const pointerDownPosRef = useRef<{ x: number; y: number } | null>(null);
  const suppressClickRef = useRef(false);

  const touchStateRef = useRef<{
    startX: number;
    startY: number;
    baseOffset: number;
    axis: 'none' | 'horizontal' | 'vertical';
  } | null>(null);
  const dragOffsetRef = useRef<number | null>(null);
  const [dragOffset, setDragOffset] = useState<number | null>(null);

  const sum = computeNoteSummary(note.groups);
  const preview = getStructuredPreview(note);
  const dateStr = formatCompactListDate(note.updatedAt);

  const cancelLongPress = () => {
    if (longPressTimerRef.current) {
      window.clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
  };

  useEffect(() => {
    return () => cancelLongPress();
  }, []);

  // Native non-passive touchmove listener for rock-solid horizontal axis-lock on iOS Safari & Android
  useEffect(() => {
    const el = fgRef.current;
    if (!el) return;

    const onTouchStart = (e: TouchEvent) => {
      if (!e.touches || e.touches.length !== 1) return;
      const target = e.target as HTMLElement | null;
      if (target?.closest('[data-stop-row]')) return;

      const t = e.touches[0];
      touchStateRef.current = {
        startX: t.clientX,
        startY: t.clientY,
        baseOffset: isSwipedOpen ? -SWIPE_REVEAL_PX : 0,
        axis: 'none',
      };
      dragOffsetRef.current = null;
    };

    const onTouchMove = (e: TouchEvent) => {
      const ts = touchStateRef.current;
      if (!ts || !e.touches || e.touches.length !== 1) return;
      const t = e.touches[0];
      const dx = t.clientX - ts.startX;
      const dy = t.clientY - ts.startY;

      if (Math.abs(dx) > 8 || Math.abs(dy) > 8) {
        cancelLongPress();
      }

      if (ts.axis === 'none') {
        if (Math.abs(dy) > 10 && Math.abs(dy) > Math.abs(dx) * 0.85) {
          ts.axis = 'vertical';
          return;
        }
        const wantsLeftSwipe = dx < -14 && Math.abs(dx) > Math.abs(dy) * 1.45;
        const wantsCloseSwipe = isSwipedOpen && dx > 14 && Math.abs(dx) > Math.abs(dy) * 1.45;
        if (wantsLeftSwipe || wantsCloseSwipe) {
          ts.axis = 'horizontal';
        } else {
          return;
        }
      }

      if (ts.axis !== 'horizontal') return;

      if (e.cancelable) {
        e.preventDefault();
      }

      const raw = ts.baseOffset + dx;
      // Hard stop at -SWIPE_REVEAL_PX (no full-swipe accidental delete!)
      const clamped = Math.max(-SWIPE_REVEAL_PX - 12, Math.min(8, raw));
      dragOffsetRef.current = clamped;
      setDragOffset(clamped);
    };

    const onTouchEnd = () => {
      const ts = touchStateRef.current;
      touchStateRef.current = null;
      cancelLongPress();

      if (!ts || ts.axis !== 'horizontal') {
        dragOffsetRef.current = null;
        setDragOffset(null);
        return;
      }

      suppressClickRef.current = true;
      window.setTimeout(() => {
        suppressClickRef.current = false;
      }, 260);

      const finalOffset = dragOffsetRef.current ?? (isSwipedOpen ? -SWIPE_REVEAL_PX : 0);
      dragOffsetRef.current = null;
      setDragOffset(null);

      if (finalOffset < -SWIPE_REVEAL_PX * 0.36) {
        onClearSelection();
        onSwipeOpen();
      } else {
        onSwipeClose();
      }
    };

    el.addEventListener('touchstart', onTouchStart, { passive: true });
    el.addEventListener('touchmove', onTouchMove, { passive: false });
    el.addEventListener('touchend', onTouchEnd, { passive: true });
    el.addEventListener('touchcancel', onTouchEnd, { passive: true });

    return () => {
      el.removeEventListener('touchstart', onTouchStart);
      el.removeEventListener('touchmove', onTouchMove);
      el.removeEventListener('touchend', onTouchEnd);
      el.removeEventListener('touchcancel', onTouchEnd);
    };
  }, [isSwipedOpen, onClearSelection, onSwipeClose, onSwipeOpen]);

  // Long press (touch + mouse) selects row without selecting text on iOS
  const handlePointerDown = (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    const target = e.target as HTMLElement | null;
    if (target?.closest('[data-stop-row]')) return;

    longPressFiredRef.current = false;
    pointerDownPosRef.current = { x: e.clientX, y: e.clientY };
    cancelLongPress();
    longPressTimerRef.current = window.setTimeout(() => {
      longPressFiredRef.current = true;
      longPressTimerRef.current = null;
      triggerHaptic(24, vibrationEnabled);
      onSwipeClose();
      onSelectForAction();
    }, LONG_PRESS_MS);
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

  const handleRowClick = (e?: React.MouseEvent) => {
    e?.stopPropagation();
    if (longPressFiredRef.current) {
      longPressFiredRef.current = false;
      return;
    }
    if (suppressClickRef.current) {
      suppressClickRef.current = false;
      return;
    }
    // If any row is swiped open, tapping closes the swipe cleanly
    if (isSwipedOpen || hasAnySwipeOpen) {
      onSwipeClose();
      return;
    }
    // If ANOTHER row is selected, tapping this row only clears selection (no accidental jump)
    if (hasAnySelection && !isSelectedForAction) {
      onClearSelection();
      return;
    }
    // If THIS row is selected OR nothing is selected -> open directly with 190ms highlight!
    onOpen();
  };

  const translateX = dragOffset !== null ? dragOffset : isSwipedOpen ? -SWIPE_REVEAL_PX : 0;

  const railClass = isSelectedForAction
    ? 'rail-selected'
    : sum.closuresCount > 0
      ? 'rail-closure'
      : sum.restrictionsCount > 0
        ? 'rail-odr'
        : '';

  return (
    <div className="tg-row-wrap">
      {/* Revealed swipe-left action buttons: Pin / Share / Delete */}
      <div
        className="tg-row-actions"
        aria-hidden={!isSwipedOpen && dragOffset === null}
        onClick={(e) => e.stopPropagation()}
      >
        <button
          type="button"
          className="tg-swipe-btn pin"
          onClick={() => {
            onSwipeClose();
            onTogglePin();
          }}
        >
          {note.pinned ? <PinOff size={18} /> : <Pin size={18} />}
          <span>{note.pinned ? 'Открепить' : 'Закрепить'}</span>
        </button>
        <button
          type="button"
          className="tg-swipe-btn share"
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
          className="tg-swipe-btn delete"
          onClick={() => {
            onSwipeClose();
            onRequestDelete();
          }}
        >
          <Trash2 size={18} />
          <span>Удалить</span>
        </button>
      </div>

      {/* Main Clean Full-Width Row */}
      <div
        ref={fgRef}
        role="button"
        tabIndex={0}
        className={[
          'tg-row-fg',
          note.pinned ? 'is-pinned' : '',
          isActive ? 'active' : '',
          isOpening ? 'opening' : '',
          isSelectedForAction ? 'selected-for-action' : '',
          isSwipedOpen ? 'swiped-open' : '',
        ]
          .filter(Boolean)
          .join(' ')}
        style={{
          transform: translateX !== 0 ? `translate3d(${translateX}px, 0, 0)` : undefined,
          transition:
            dragOffset !== null
              ? 'none'
              : 'transform 0.22s cubic-bezier(0.22, 1, 0.36, 1), background 0.14s ease, box-shadow 0.14s ease',
        }}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUpOrCancel}
        onPointerCancel={handlePointerUpOrCancel}
        onContextMenu={(e) => e.preventDefault()}
        onClick={handleRowClick}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            handleRowClick();
          }
        }}
      >
        {railClass && <span className={`tg-status-rail ${railClass}`} />}

        <div className="tg-row-content">
          {isSelectedForAction && (
            <span className="tg-sel-check" aria-hidden="true">
              <Check size={14} strokeWidth={3} />
            </span>
          )}

          <div className="tg-row-lines">
            {/* Line 1: Pin + Title + Compact Date (+ Chevron when selected) */}
            <div className="tg-row-top">
              <div className="tg-row-title">
                {note.pinned && (
                  <Pin size={13} className="tg-pin-icon" aria-label="Закреплено" />
                )}
                <span className="tg-row-title-text">{getNoteDisplayTitle(note)}</span>
              </div>
              <div className="tg-row-meta-right">
                <span className="tg-row-date">{dateStr}</span>
                {isSelectedForAction && (
                  <ChevronRight
                    size={16}
                    style={{ color: 'var(--highlight-border)' }}
                    aria-hidden="true"
                  />
                )}
              </div>
            </div>

            {/* Line 2: Structured Preview + Compact Badges */}
            <div className="tg-row-bottom">
              <div className="tg-row-preview">
                {preview ? (
                  <>
                    {preview.objectPrefix && (
                      <span className="tg-preview-object">{preview.objectPrefix}: </span>
                    )}
                    <span>{preview.text}</span>
                  </>
                ) : (
                  <span className="tg-preview-empty">
                    Пустой осмотр — нажмите, чтобы диктовать
                  </span>
                )}
              </div>

              {sum.totalRemarks > 0 && (
                <div className="tg-row-badges">
                  {sum.closuresCount > 0 && (
                    <span className="tg-badge closure">Закр {sum.closuresCount}</span>
                  )}
                  {sum.restrictionsCount > 0 && (
                    <span className="tg-badge odr">Огр {sum.restrictionsCount}</span>
                  )}
                  <span className="tg-badge count">{sum.totalRemarks}</span>
                </div>
              )}
            </div>
          </div>
        </div>

        {/* Long-press Action Bar: vertical icon+label buttons so they NEVER wrap or clip */}
        {isSelectedForAction && (
          <div
            className="tg-row-action-bar"
            data-stop-row="1"
            onClick={(e) => e.stopPropagation()}
            onPointerDown={(e) => e.stopPropagation()}
          >
            <button
              type="button"
              className="tg-act-btn neutral"
              onClick={() => {
                onClearSelection();
                onTogglePin();
              }}
            >
              {note.pinned ? <PinOff size={17} /> : <Pin size={17} />}
              <span>{note.pinned ? 'Открепить' : 'Закрепить'}</span>
            </button>
            <button
              type="button"
              className="tg-act-btn share"
              onClick={() => {
                onClearSelection();
                onShare();
              }}
            >
              <Share2 size={17} />
              <span>Поделиться</span>
            </button>
            <button
              type="button"
              className="tg-act-btn danger"
              onClick={() => {
                onClearSelection();
                onRequestDelete();
              }}
            >
              <Trash2 size={17} />
              <span>Удалить</span>
            </button>
            <button
              type="button"
              className="tg-act-close"
              onClick={onClearSelection}
              aria-label="Снять выделение"
              title="Снять выделение"
            >
              <X size={17} />
            </button>
          </div>
        )}
      </div>

      <div className="tg-inset-divider" />
    </div>
  );
};
