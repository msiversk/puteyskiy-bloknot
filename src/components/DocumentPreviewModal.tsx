import React, { useMemo, useState } from 'react';
import { Check, FileText, Share2, X } from 'lucide-react';
import { formatDefaultDateTitle, InspectionGroup, NoteItem } from '../storage/db';
import {
  computeNoteSummary,
  formatGroupsAsDocumentBody,
  formatObjectBreakdownLine,
  parseDocumentBodyToGroups,
} from '../utils/inspectionParser';

interface DocumentPreviewModalProps {
  note: NoteItem;
  onApplyEdits: (patch: { title: string; groups: InspectionGroup[] }) => void;
  onSaveAndShare: (patch: { title: string; groups: InspectionGroup[] } | null) => void;
  onClose: () => void;
}

export const DocumentPreviewModal: React.FC<DocumentPreviewModalProps> = ({
  note,
  onApplyEdits,
  onSaveAndShare,
  onClose,
}) => {
  const initialBody = useMemo(() => formatGroupsAsDocumentBody(note.groups), [note.groups]);
  const [draftTitle, setDraftTitle] = useState(note.title);
  const [draftBody, setDraftBody] = useState(initialBody);

  const isDirty = draftTitle !== note.title || draftBody !== initialBody;

  const liveGroups = useMemo(
    () => parseDocumentBodyToGroups(draftBody, note.groups),
    [draftBody, note.groups]
  );
  const liveSummary = useMemo(() => computeNoteSummary(liveGroups), [liveGroups]);
  const liveBreakdown = useMemo(() => formatObjectBreakdownLine(liveSummary), [liveSummary]);

  const dateStr = new Date(note.createdAt).toLocaleDateString('ru-RU', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
  });
  const datePlaceholder = formatDefaultDateTitle(note.createdAt);

  const handleSave = () => {
    if (isDirty) {
      onApplyEdits({ title: draftTitle, groups: liveGroups });
    }
    onClose();
  };

  const handleShare = () => {
    onSaveAndShare(isDirty ? { title: draftTitle, groups: liveGroups } : null);
  };

  return (
    <div className="modal-backdrop" onClick={handleSave}>
      <div className="modal-sheet doc-modal-sheet" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <h3 className="modal-title">
            <FileText size={20} style={{ color: 'var(--accent)' }} />
            Итоговый документ
          </h3>
          <button
            type="button"
            className="icon-btn"
            onClick={onClose}
            aria-label="Закрыть без сохранения"
            title="Закрыть"
          >
            <X size={22} />
          </button>
        </div>

        <div className="doc-modal-hint">
          Так осмотр уйдёт получателю. Можно сразу поправить любой текст — изменения сохранятся в осмотре.
        </div>

        <div className="doc-modal-paper">
          <input
            className="doc-modal-title-input"
            value={draftTitle}
            onChange={(e) => setDraftTitle(e.target.value)}
            placeholder={datePlaceholder}
            aria-label="Название осмотра"
          />
          <div className="doc-modal-date">Дата осмотра: {dateStr}</div>

          <textarea
            className="doc-modal-textarea"
            value={draftBody}
            onChange={(e) => setDraftBody(e.target.value)}
            placeholder={'Стрелочный перевод №5:\n1. Ослабление болтов\n2. Уширение +6 мм'}
            spellCheck
          />

          <div className="doc-modal-summary">
            <div className="doc-modal-summary-line">
              Итого выявлено замечаний: <strong>{liveSummary.totalRemarks}</strong>
            </div>
            {liveBreakdown && (
              <div className="doc-modal-summary-line" style={{ fontSize: 12.5 }}>
                {liveBreakdown}
              </div>
            )}
            {liveSummary.restrictionsCount > 0 && (
              <div className="doc-modal-summary-line restriction">
                • с ограничением скорости / ОДР: <strong>{liveSummary.restrictionsCount}</strong>
              </div>
            )}
            {liveSummary.closuresCount > 0 && (
              <div className="doc-modal-summary-line closure">
                • с закрытием: <strong>{liveSummary.closuresCount}</strong>
              </div>
            )}
          </div>
        </div>

        <div className="doc-modal-footer">
          <button
            type="button"
            className="btn-secondary"
            style={{ height: 46, padding: '0 16px' }}
            onClick={handleShare}
          >
            <Share2 size={18} />
            Поделиться
          </button>
          <button
            type="button"
            className="btn-primary"
            style={{ flex: 1, height: 46 }}
            onClick={handleSave}
          >
            <Check size={19} />
            {isDirty ? 'Сохранить правки' : 'Готово'}
          </button>
        </div>
      </div>
    </div>
  );
};
