import React, { useEffect } from 'react';
import { AlertTriangle, Trash2 } from 'lucide-react';
import { getNoteDisplayTitle, NoteItem } from '../storage/db';
import { computeNoteSummary } from '../utils/inspectionParser';

interface ConfirmDeleteModalProps {
  note: NoteItem;
  onCancel: () => void;
  onConfirm: () => void;
}

export const ConfirmDeleteModal: React.FC<ConfirmDeleteModalProps> = ({
  note,
  onCancel,
  onConfirm,
}) => {
  const summary = computeNoteSummary(note.groups);
  const dateStr = new Date(note.updatedAt).toLocaleDateString('ru-RU', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });

  const criticalParts: string[] = [];
  if (summary.restrictionsCount > 0) {
    criticalParts.push(`ограничений/ОДР: ${summary.restrictionsCount}`);
  }
  if (summary.closuresCount > 0) {
    criticalParts.push(`закрытий: ${summary.closuresCount}`);
  }

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onCancel();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onCancel]);

  return (
    <div className="confirm-backdrop" onClick={onCancel} role="dialog" aria-modal="true">
      <div className="confirm-dialog" onClick={(e) => e.stopPropagation()}>
        <div className="confirm-icon-circle">
          <Trash2 size={22} />
        </div>
        <h3 className="confirm-title">Удалить осмотр навсегда?</h3>

        <div className="confirm-summary-box">
          <div className="confirm-note-name">{getNoteDisplayTitle(note)}</div>
          <div className="confirm-note-meta">
            Изменён: {dateStr} · Замечаний: <strong>{summary.totalRemarks}</strong>
          </div>
          {criticalParts.length > 0 && (
            <div className="confirm-note-critical">
              <AlertTriangle size={14} />
              <span>Внутри есть {criticalParts.join(', ')}</span>
            </div>
          )}
        </div>

        <p className="confirm-warning-text">
          Восстановить удалённый осмотр будет нельзя.
        </p>

        <div className="confirm-actions">
          <button type="button" className="btn-secondary confirm-btn" onClick={onCancel}>
            Отмена
          </button>
          <button type="button" className="confirm-btn-danger" onClick={onConfirm}>
            Удалить
          </button>
        </div>
      </div>
    </div>
  );
};
