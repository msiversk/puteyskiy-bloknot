import React, { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, Clock, Copy, Download, FileText, Loader2, Share2, Table2, X } from 'lucide-react';
import { getNoteDisplayTitle, NoteItem } from '../storage/db';
import {
  copyTextToClipboard,
  exportNoteFile,
  formatNoteAsPlainText,
  triggerBlobDownload,
  warmupExportDeps,
} from '../utils/exportNote';
import { computeNoteSummary } from '../utils/inspectionParser';

interface ShareModalProps {
  note: NoteItem;
  onClose: () => void;
  onNotify: (msg: string) => void;
}

interface PreparedFileState {
  formatLabel: string;
  file: File;
  blob: Blob;
  filename: string;
}

export const ShareModal: React.FC<ShareModalProps> = ({ note, onClose, onNotify }) => {
  // Always OFF by default per user requirement
  const [includeTime, setIncludeTime] = useState(false);
  const [onlyCritical, setOnlyCritical] = useState(false);
  const [asTable, setAsTable] = useState(false);
  const [busyFormat, setBusyFormat] = useState<'pdf' | 'docx' | 'txt' | null>(null);
  const [preparedFile, setPreparedFile] = useState<PreparedFileState | null>(null);

  const summary = useMemo(() => computeNoteSummary(note.groups), [note.groups]);
  const hasCritical = summary.closuresCount + summary.restrictionsCount > 0;
  const exportOpts = { includeTime, onlyCritical: hasCritical && onlyCritical, asTable };

  useEffect(() => {
    warmupExportDeps();
  }, []);

  const handleShareText = async () => {
    const text = formatNoteAsPlainText(note, exportOpts);
    if (navigator.share) {
      try {
        await navigator.share({
          title: getNoteDisplayTitle(note),
          text,
        });
        onClose();
        return;
      } catch (err) {
        const errName = (err as { name?: string })?.name;
        if (errName === 'AbortError') return;
      }
    }
    const ok = await copyTextToClipboard(text);
    if (ok) {
      onNotify('Текст осмотра скопирован в буфер обмена');
      onClose();
    } else {
      onNotify('Не удалось скопировать текст');
    }
  };

  const handleCopyText = async () => {
    const text = formatNoteAsPlainText(note, exportOpts);
    const ok = await copyTextToClipboard(text);
    if (ok) {
      onNotify('Текст осмотра скопирован');
      onClose();
    } else {
      onNotify('Не удалось скопировать текст');
    }
  };

  const handleExportFile = async (format: 'pdf' | 'docx' | 'txt') => {
    setBusyFormat(format);
    setPreparedFile(null);
    try {
      const result = await exportNoteFile(note, format, exportOpts);
      if (result.status === 'cancelled') {
        return;
      }
      if (result.status === 'needs-gesture' && result.file && result.blob && result.filename) {
        setPreparedFile({
          formatLabel: format.toUpperCase(),
          file: result.file,
          blob: result.blob,
          filename: result.filename,
        });
        return;
      }
      onNotify(
        result.status === 'shared'
          ? `Файл ${format.toUpperCase()} отправлен`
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

  // Synchronous first-line navigator.share call for iOS Safari guaranteed Share Sheet
  const handleTriggerPreparedShare = () => {
    if (!preparedFile) return;
    const { file, blob, filename, formatLabel } = preparedFile;
    if (navigator.share) {
      navigator
        .share({ files: [file] })
        .then(() => {
          setPreparedFile(null);
          onNotify(`Файл ${formatLabel} отправлен`);
          onClose();
        })
        .catch((err) => {
          const errName = (err as { name?: string })?.name;
          if (errName === 'AbortError') return;
          triggerBlobDownload(blob, filename);
          setPreparedFile(null);
          onNotify(`Файл ${formatLabel} сохранён`);
          onClose();
        });
      return;
    }
    triggerBlobDownload(blob, filename);
    setPreparedFile(null);
    onNotify(`Файл ${formatLabel} сохранён`);
    onClose();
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
          <div style={{ fontSize: 13.5, fontWeight: 700, color: 'var(--text-secondary)' }}>
            {getNoteDisplayTitle(note)}
          </div>

          {preparedFile && (
            <div className="card-box" style={{ borderColor: 'var(--accent)', background: 'var(--accent-soft)' }}>
              <div style={{ fontSize: 14, fontWeight: 700, color: 'var(--accent-text)' }}>
                Файл {preparedFile.formatLabel} сформирован и готов к отправке
              </div>
              <div style={{ display: 'flex', gap: 8, marginTop: 4 }}>
                <button
                  type="button"
                  className="btn-primary"
                  style={{ flex: 1, height: 44, fontSize: 14 }}
                  onClick={handleTriggerPreparedShare}
                >
                  <Share2 size={17} />
                  Открыть меню отправки
                </button>
                <button
                  type="button"
                  className="btn-secondary"
                  style={{ height: 44, padding: '0 12px' }}
                  onClick={() => {
                    triggerBlobDownload(preparedFile.blob, preparedFile.filename);
                    setPreparedFile(null);
                    onNotify(`Файл ${preparedFile.formatLabel} сохранён`);
                    onClose();
                  }}
                  title="Сохранить файл на телефон"
                  aria-label="Сохранить файл на телефон"
                >
                  <Download size={17} />
                </button>
              </div>
            </div>
          )}

          <div className="card-box" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div className="toggle-row">
              <div className="toggle-text">
                <strong style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  <Clock size={15} />
                  Включить время выявления
                </strong>
                <span>
                  Добавит время [ЧЧ:ММ] и пометку ред. к каждому замечанию
                </span>
              </div>
              <button
                type="button"
                className={`switch ${includeTime ? 'on' : ''}`}
                onClick={() => {
                  setIncludeTime((v) => !v);
                  setPreparedFile(null);
                }}
                aria-label="Включить время выявления"
              />
            </div>

            {hasCritical && (
              <div
                className="toggle-row"
                style={{ paddingTop: 10, borderTop: '1px solid var(--border)' }}
              >
                <div className="toggle-text">
                  <strong
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: 6,
                      color: 'var(--danger)',
                    }}
                  >
                    <AlertTriangle size={15} />
                    Только ОГР и закрытия
                  </strong>
                  <span>
                    Выжимка для ПЧД/ДСП (
                    {[
                      summary.closuresCount > 0 ? `закр.: ${summary.closuresCount}` : '',
                      summary.restrictionsCount > 0 ? `ОГР: ${summary.restrictionsCount}` : '',
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                    )
                  </span>
                </div>
                <button
                  type="button"
                  className={`switch ${onlyCritical ? 'on' : ''}`}
                  onClick={() => {
                    setOnlyCritical((v) => !v);
                    setPreparedFile(null);
                  }}
                  aria-label="Только ОГР и закрытия"
                />
              </div>
            )}

            <div
              className="toggle-row"
              style={{ paddingTop: 10, borderTop: '1px solid var(--border)' }}
            >
              <div className="toggle-text">
                <strong style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  <Table2 size={15} />
                  Оформить таблицей (для ПУ-28 / наряда)
                </strong>
                <span>
                  Графы «Объект», «Неисправность», «БДП», «Срок / Отметка» в PDF и Word
                </span>
              </div>
              <button
                type="button"
                className={`switch ${asTable ? 'on' : ''}`}
                onClick={() => {
                  setAsTable((v) => !v);
                  setPreparedFile(null);
                }}
                aria-label="Оформить таблицей"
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
                <span>Выбор приложения и получателя через меню телефона</span>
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
                <span>Открывается везде · ограничения и закрытия выделены цветом</span>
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
                <span>Редактируемый файл для техотдела и ПК · с выделением цветом</span>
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
                <span>Лёгкий универсальный формат для любой системы</span>
              </div>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
