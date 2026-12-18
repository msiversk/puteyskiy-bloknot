import React, { useState } from 'react';
import {
  Clock,
  Copy,
  FileText,
  Loader2,
  Share2,
  X,
} from 'lucide-react';
import { getNoteDisplayTitle, InspectorProfile, NoteItem } from '../storage/db';
import { exportNoteFile, formatNoteAsPlainText } from '../utils/exportNote';

interface ShareModalProps {
  note: NoteItem;
  profile?: InspectorProfile;
  onClose: () => void;
  onNotify: (msg: string) => void;
}

export const ShareModal: React.FC<ShareModalProps> = ({ note, profile, onClose, onNotify }) => {
  const [includeTime, setIncludeTime] = useState(false);
  const [busyFormat, setBusyFormat] = useState<'pdf' | 'docx' | 'txt' | null>(null);

  const handleShareText = async () => {
    const text = formatNoteAsPlainText(note, { includeTime, profile });
    if (navigator.share) {
      try {
        await navigator.share({
          title: getNoteDisplayTitle(note),
          text,
        });
        onClose();
        return;
      } catch (err) {
        if (err instanceof Error && err.name === 'AbortError') return;
      }
    }
    try {
      await navigator.clipboard.writeText(text);
      onNotify('Текст осмотра скопирован в буфер обмена');
      onClose();
    } catch {
      onNotify('Не удалось скопировать текст');
    }
  };

  const handleCopyText = async () => {
    const text = formatNoteAsPlainText(note, { includeTime, profile });
    try {
      await navigator.clipboard.writeText(text);
      onNotify('Текст осмотра скопирован');
      onClose();
    } catch {
      onNotify('Не удалось скопировать текст');
    }
  };

  const handleExportFile = async (format: 'pdf' | 'docx' | 'txt') => {
    setBusyFormat(format);
    try {
      const mode = await exportNoteFile(note, format, { includeTime, profile });
      onNotify(
        mode === 'shared'
          ? `Файл ${format.toUpperCase()} готов к отправке`
          : `Файл ${format.toUpperCase()} сохранён`
      );
      onClose();
    } catch (err) {
      onNotify(
        err instanceof Error ? err.message : `Ошибка формирования ${format.toUpperCase()}`
      );
    } finally {
      setBusyFormat(null);
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className="modal-sheet"
        style={{ maxWidth: 460 }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-header">
          <h3 className="modal-title">
            <Share2 size={18} />
            Поделиться осмотром
          </h3>
          <button className="icon-btn" onClick={onClose} aria-label="Закрыть">
            <X size={20} />
          </button>
        </div>

        <div className="modal-body">
          {/* Include timestamp toggle (OFF by default) */}
          <div className="card-box">
            <div className="toggle-row">
              <div className="toggle-text">
                <strong style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  <Clock size={15} />
                  Включить время выявления
                </strong>
                <span>
                  Добавит время [ЧЧ:ММ] и пометку ред. к каждому замечанию в документе
                </span>
              </div>
              <button
                type="button"
                className={`switch ${includeTime ? 'on' : ''}`}
                onClick={() => setIncludeTime((v) => !v)}
                aria-label="Включить время выявления"
              />
            </div>
          </div>

          <div className="export-grid">
            <button
              type="button"
              className="export-option-btn"
              disabled={busyFormat !== null}
              onClick={handleShareText}
            >
              <div className="export-icon-badge accent">
                <Share2 size={19} />
              </div>
              <div className="export-option-text">
                <strong>Отправить текстом</strong>
                <span>В Telegram, WhatsApp, почту или SMS</span>
              </div>
            </button>

            <button
              type="button"
              className="export-option-btn"
              disabled={busyFormat !== null}
              onClick={handleCopyText}
            >
              <div className="export-icon-badge">
                <Copy size={18} />
              </div>
              <div className="export-option-text">
                <strong>Скопировать текст</strong>
                <span>Весь осмотр с нумерацией и итогом в буфер обмена</span>
              </div>
            </button>

            <button
              type="button"
              className="export-option-btn"
              disabled={busyFormat !== null}
              onClick={() => handleExportFile('pdf')}
            >
              <div className="export-icon-badge pdf">
                {busyFormat === 'pdf' ? <Loader2 size={18} className="spin" /> : 'PDF'}
              </div>
              <div className="export-option-text">
                <strong>Файл PDF (.pdf)</strong>
                <span>Открывается на всех устройствах · ограничения и закрытия красным</span>
              </div>
            </button>

            <button
              type="button"
              className="export-option-btn"
              disabled={busyFormat !== null}
              onClick={() => handleExportFile('docx')}
            >
              <div className="export-icon-badge docx">
                {busyFormat === 'docx' ? <Loader2 size={18} className="spin" /> : 'DOCX'}
              </div>
              <div className="export-option-text">
                <strong>Документ Word (.docx)</strong>
                <span>Редактируемый файл для Word / Pages / ПК · с красным выделением</span>
              </div>
            </button>

            <button
              type="button"
              className="export-option-btn"
              disabled={busyFormat !== null}
              onClick={() => handleExportFile('txt')}
            >
              <div className="export-icon-badge">
                {busyFormat === 'txt' ? (
                  <Loader2 size={18} className="spin" />
                ) : (
                  <FileText size={18} />
                )}
              </div>
              <div className="export-option-text">
                <strong>Текстовый файл (.txt)</strong>
                <span>Лёгкий универсальный формат (UTF-8) для любой системы</span>
              </div>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
