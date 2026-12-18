import {
  getNoteDisplayTitle,
  INSPECTION_TYPE_LABELS,
  InspectionRemark,
  InspectorProfile,
  NoteItem,
} from '../storage/db';
import {
  computeNoteSummary,
  detectRemarkSeverity,
  formatTimeHM,
} from './inspectionParser';

export interface ExportOptions {
  includeTime: boolean;
  profile?: InspectorProfile;
}

function formatRemarkTimeLabel(remark: InspectionRemark): string {
  const created = formatTimeHM(remark.createdAt);
  if (remark.editedAt) {
    return `${created}, ред. ${formatTimeHM(remark.editedAt)}`;
  }
  return created;
}

function makeSafeFilename(note: NoteItem, ext: string): string {
  const base = getNoteDisplayTitle(note)
    .replace(/[^a-zA-Zа-яА-ЯёЁ0-9._\-\s]+/g, '')
    .trim()
    .replace(/\s+/g, '_')
    .slice(0, 50);
  return `${base || 'osmotr'}.${ext}`;
}

function buildPassportLines(note: NoteItem, profile?: InspectorProfile): string[] {
  const lines: string[] = [];
  const dateStr = new Date(note.createdAt).toLocaleDateString('ru-RU', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
  });
  const typeLabel = note.passport?.inspectionType
    ? INSPECTION_TYPE_LABELS[note.passport.inspectionType]
    : '';

  const headerParts = [`Дата: ${dateStr}`];
  if (typeLabel) headerParts.push(`Вид: ${typeLabel}`);
  lines.push(headerParts.join(' · '));

  const unitParts: string[] = [];
  if (profile?.division?.trim()) unitParts.push(profile.division.trim());
  if (profile?.section?.trim()) unitParts.push(profile.section.trim());
  if (unitParts.length > 0) lines.push(`Подразделение: ${unitParts.join(', ')}`);

  const placeParts: string[] = [];
  if (note.passport?.location?.trim()) placeParts.push(note.passport.location.trim());
  if (note.passport?.trackInfo?.trim()) placeParts.push(`Путь: ${note.passport.trackInfo.trim()}`);
  if (placeParts.length > 0) lines.push(`Участок: ${placeParts.join(' · ')}`);

  return lines;
}

function buildSignatureLine(note: NoteItem, profile?: InspectorProfile): string {
  const role = profile?.role?.trim() || 'Должность';
  const name = profile?.fullName?.trim() || 'ФИО';
  if (note.passport?.inspectionType === 'commission') {
    return `Комиссия / Осмотр провёл: ${role} _______________ / ${name} /`;
  }
  return `Осмотр провёл: ${role} _______________ / ${name} /`;
}

/**
 * Formats the complete inspection note as clean, readable plain text.
 */
export function formatNoteAsPlainText(note: NoteItem, options: ExportOptions): string {
  const title = getNoteDisplayTitle(note);
  const passportLines = buildPassportLines(note, options.profile);

  const lines: string[] = [title, ...passportLines, ''];

  let index = 0;
  for (const group of note.groups) {
    if (group.remarks.length === 0 && !group.objectName) continue;

    if (group.objectName) {
      lines.push(`${group.objectName}:`);
    }

    for (const remark of group.remarks) {
      index += 1;
      const timeSuffix = options.includeTime ? ` [${formatRemarkTimeLabel(remark)}]` : '';
      lines.push(`${index}. ${remark.text}${timeSuffix}`);
    }

    lines.push('');
  }

  const summary = computeNoteSummary(note.groups);
  lines.push('---');
  lines.push(`Итого выявлено замечаний: ${summary.totalRemarks}`);
  if (summary.restrictionsCount > 0) {
    lines.push(`• с ограничением скорости / ОДР: ${summary.restrictionsCount}`);
  }
  if (summary.closuresCount > 0) {
    lines.push(`• с закрытием: ${summary.closuresCount}`);
  }

  if (options.profile?.fullName?.trim() || options.profile?.role?.trim()) {
    lines.push('');
    lines.push(buildSignatureLine(note, options.profile));
  }

  return lines.join('\n').trim();
}

export function buildTxtBlob(note: NoteItem, options: ExportOptions): Blob {
  const text = formatNoteAsPlainText(note, options);
  return new Blob(['\uFEFF', text], { type: 'text/plain;charset=utf-8' });
}

// ---------- LAZY OFFLINE CYRILLIC PDF GENERATION (DYNAMIC IMPORT!) ----------

let cachedFontBase64: { regular: string; bold: string } | null = null;

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  // Safe 8 KB chunk avoids RangeError on older Android WebView / iOS WebKit
  const chunkSize = 0x2000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...chunk);
  }
  return btoa(binary);
}

async function loadPdfCyrillicFonts(): Promise<{ regular: string; bold: string }> {
  if (cachedFontBase64) return cachedFontBase64;
  const baseUrl = new URL(import.meta.env.BASE_URL, window.location.href).href;
  const normalizedBase = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`;

  const [regRes, boldRes] = await Promise.all([
    fetch(`${normalizedBase}fonts/Roboto-Regular.ttf`),
    fetch(`${normalizedBase}fonts/Roboto-Bold.ttf`),
  ]);

  if (!regRes.ok || !boldRes.ok) {
    throw new Error('Не удалось загрузить кириллические шрифты для PDF');
  }

  const [regBuf, boldBuf] = await Promise.all([regRes.arrayBuffer(), boldRes.arrayBuffer()]);
  cachedFontBase64 = {
    regular: arrayBufferToBase64(regBuf),
    bold: arrayBufferToBase64(boldBuf),
  };
  return cachedFontBase64;
}

export async function buildPdfBlob(note: NoteItem, options: ExportOptions): Promise<Blob> {
  const [{ jsPDF }, fonts] = await Promise.all([import('jspdf'), loadPdfCyrillicFonts()]);
  const doc = new jsPDF({ unit: 'mm', format: 'a4', orientation: 'portrait' });

  doc.addFileToVFS('Roboto-Regular.ttf', fonts.regular);
  doc.addFont('Roboto-Regular.ttf', 'Roboto', 'normal');
  doc.addFileToVFS('Roboto-Bold.ttf', fonts.bold);
  doc.addFont('Roboto-Bold.ttf', 'Roboto', 'bold');

  const pageWidth = doc.internal.pageSize.getWidth();
  const pageHeight = doc.internal.pageSize.getHeight();
  const marginX = 16;
  const maxWidth = pageWidth - marginX * 2;
  let y = 17;

  const ensureSpace = (neededMm: number) => {
    if (y + neededMm > pageHeight - 16) {
      doc.addPage();
      y = 17;
    }
  };

  // Document title + passport header
  const title = getNoteDisplayTitle(note);
  const passportLines = buildPassportLines(note, options.profile);

  doc.setFont('Roboto', 'bold');
  doc.setFontSize(15.5);
  doc.setTextColor(15, 23, 42);
  const titleLines = doc.splitTextToSize(title, maxWidth);
  doc.text(titleLines, marginX, y);
  y += titleLines.length * 6.6;

  doc.setFont('Roboto', 'normal');
  doc.setFontSize(9.5);
  doc.setTextColor(71, 85, 105);
  for (const pLine of passportLines) {
    doc.text(pLine, marginX, y);
    y += 4.6;
  }

  y += 1.5;
  doc.setDrawColor(234, 88, 12);
  doc.setLineWidth(0.7);
  doc.line(marginX, y, pageWidth - marginX, y);
  y += 7;

  let index = 0;

  for (const group of note.groups) {
    if (group.remarks.length === 0 && !group.objectName) continue;

    if (group.objectName) {
      ensureSpace(11);
      doc.setFillColor(group.highlighted ? 239 : 241, group.highlighted ? 246 : 245, group.highlighted ? 255 : 249);
      doc.rect(marginX, y - 4.5, maxWidth, 7.5, 'F');
      doc.setFillColor(group.highlighted ? 59 : 234, group.highlighted ? 130 : 88, group.highlighted ? 246 : 12);
      doc.rect(marginX, y - 4.5, 1.5, 7.5, 'F');

      doc.setFont('Roboto', 'bold');
      doc.setFontSize(11);
      doc.setTextColor(15, 23, 42);
      doc.text(group.objectName, marginX + 4, y + 0.5);
      y += 8;
    }

    for (const remark of group.remarks) {
      index += 1;
      const severity = detectRemarkSeverity(remark.text);
      const isClosure = severity === 'closure';
      const isRestriction = severity === 'restriction';
      const numLabel = `${String(index).padStart(2, '0')}.`;
      const timeSuffix = options.includeTime ? `  [${formatRemarkTimeLabel(remark)}]` : '';
      const fullLine = `${remark.text}${timeSuffix}`;

      doc.setFont('Roboto', isClosure || isRestriction ? 'bold' : 'normal');
      doc.setFontSize(10.5);
      const wrapped = doc.splitTextToSize(fullLine, maxWidth - 11);
      const blockHeight = wrapped.length * 5.2 + 2.5;
      ensureSpace(blockHeight);

      if (remark.highlighted) {
        doc.setFillColor(239, 246, 255);
        doc.rect(marginX, y - 4, maxWidth, blockHeight, 'F');
      }

      // Color distinction: deep red for Closure, burnt orange-red for Restriction/ОДР, slate for Normal
      if (isClosure) {
        doc.setTextColor(185, 28, 28);
      } else if (isRestriction) {
        doc.setTextColor(194, 65, 12);
      } else {
        doc.setTextColor(100, 116, 139);
      }
      doc.setFont('Roboto', 'bold');
      doc.text(numLabel, marginX + 1, y);

      if (isClosure) {
        doc.setTextColor(185, 28, 28);
      } else if (isRestriction) {
        doc.setTextColor(194, 65, 12);
      } else {
        doc.setTextColor(15, 23, 42);
      }
      doc.setFont('Roboto', isClosure || isRestriction ? 'bold' : 'normal');
      doc.text(wrapped, marginX + 10, y);
      y += blockHeight;
    }

    y += 3;
  }

  // Summary box + signature block
  const summary = computeNoteSummary(note.groups);
  const summaryLines =
    1 + (summary.restrictionsCount > 0 ? 1 : 0) + (summary.closuresCount > 0 ? 1 : 0);
  const boxHeight = summaryLines * 6 + 9;
  ensureSpace(boxHeight + 22);

  y += 2;
  doc.setFillColor(248, 250, 252);
  doc.setDrawColor(203, 213, 225);
  doc.setLineWidth(0.35);
  doc.roundedRect(marginX, y, maxWidth, boxHeight, 2, 2, 'FD');

  let sy = y + 6.5;
  doc.setFont('Roboto', 'bold');
  doc.setFontSize(11);
  doc.setTextColor(15, 23, 42);
  doc.text(`Итого выявлено замечаний: ${summary.totalRemarks}`, marginX + 4, sy);
  sy += 6;

  if (summary.restrictionsCount > 0) {
    doc.setFont('Roboto', 'bold');
    doc.setFontSize(10.5);
    doc.setTextColor(194, 65, 12);
    doc.text(`• с ограничением скорости / ОДР: ${summary.restrictionsCount}`, marginX + 4, sy);
    sy += 6;
  }

  if (summary.closuresCount > 0) {
    doc.setFont('Roboto', 'bold');
    doc.setFontSize(10.5);
    doc.setTextColor(185, 28, 28);
    doc.text(`• с закрытием: ${summary.closuresCount}`, marginX + 4, sy);
  }

  // Official signature footer for ПЧ / ПУ-28 / ПУ-29 / ПУ-30 filing
  y += boxHeight + 11;
  doc.setFont('Roboto', 'normal');
  doc.setFontSize(10);
  doc.setTextColor(15, 23, 42);
  doc.text(buildSignatureLine(note, options.profile), marginX, y);

  return doc.output('blob');
}

// ---------- LAZY OFFLINE GENUINE DOCX GENERATION (DYNAMIC IMPORT!) ----------

export async function buildDocxBlob(note: NoteItem, options: ExportOptions): Promise<Blob> {
  const { BorderStyle, Document, Packer, Paragraph, ShadingType, TextRun } = await import('docx');

  const title = getNoteDisplayTitle(note);
  const passportLines = buildPassportLines(note, options.profile);

  const children = [
    new Paragraph({
      spacing: { after: 80 },
      children: [
        new TextRun({
          text: title,
          bold: true,
          size: 32,
          color: '0F172A',
          font: 'Arial',
        }),
      ],
    }),
    ...passportLines.map(
      (line, i) =>
        new Paragraph({
          spacing: { after: i === passportLines.length - 1 ? 220 : 40 },
          border:
            i === passportLines.length - 1
              ? { bottom: { color: 'EA580C', size: 12, style: BorderStyle.SINGLE } }
              : undefined,
          children: [
            new TextRun({
              text: line,
              size: 20,
              color: '475569',
              font: 'Arial',
            }),
          ],
        })
    ),
  ];

  let index = 0;

  for (const group of note.groups) {
    if (group.remarks.length === 0 && !group.objectName) continue;

    if (group.objectName) {
      children.push(
        new Paragraph({
          spacing: { before: 200, after: 100 },
          shading: {
            type: ShadingType.CLEAR,
            fill: group.highlighted ? 'EFF6FF' : 'F1F5F9',
          },
          border: {
            left: {
              color: group.highlighted ? '3B82F6' : 'EA580C',
              size: 18,
              style: BorderStyle.SINGLE,
            },
          },
          children: [
            new TextRun({
              text: ` ${group.objectName}`,
              bold: true,
              size: 24,
              color: '0F172A',
              font: 'Arial',
            }),
          ],
        })
      );
    }

    for (const remark of group.remarks) {
      index += 1;
      const severity = detectRemarkSeverity(remark.text);
      const isClosure = severity === 'closure';
      const isRestriction = severity === 'restriction';
      const textColor = isClosure ? 'B91C1C' : isRestriction ? 'C2410C' : '0F172A';
      const numColor = isClosure ? 'B91C1C' : isRestriction ? 'C2410C' : '64748B';

      const runs = [
        new TextRun({
          text: `${String(index).padStart(2, '0')}. `,
          bold: true,
          size: 22,
          color: numColor,
          font: 'Arial',
        }),
        new TextRun({
          text: remark.text,
          bold: isClosure || isRestriction,
          size: 22,
          color: textColor,
          font: 'Arial',
        }),
      ];

      if (options.includeTime) {
        runs.push(
          new TextRun({
            text: `  [${formatRemarkTimeLabel(remark)}]`,
            size: 18,
            color: '94A3B8',
            font: 'Arial',
          })
        );
      }

      children.push(
        new Paragraph({
          spacing: { after: 90 },
          shading: remark.highlighted
            ? { type: ShadingType.CLEAR, fill: 'EFF6FF' }
            : undefined,
          children: runs,
        })
      );
    }
  }

  const summary = computeNoteSummary(note.groups);
  children.push(
    new Paragraph({
      spacing: { before: 260, after: 80 },
      border: {
        top: { color: 'CBD5E1', size: 8, style: BorderStyle.SINGLE },
      },
      children: [
        new TextRun({
          text: `Итого выявлено замечаний: ${summary.totalRemarks}`,
          bold: true,
          size: 23,
          color: '0F172A',
          font: 'Arial',
        }),
      ],
    })
  );

  if (summary.restrictionsCount > 0) {
    children.push(
      new Paragraph({
        spacing: { after: 60 },
        children: [
          new TextRun({
            text: `• с ограничением скорости / ОДР: ${summary.restrictionsCount}`,
            bold: true,
            size: 22,
            color: 'C2410C',
            font: 'Arial',
          }),
        ],
      })
    );
  }

  if (summary.closuresCount > 0) {
    children.push(
      new Paragraph({
        spacing: { after: 60 },
        children: [
          new TextRun({
            text: `• с закрытием: ${summary.closuresCount}`,
            bold: true,
            size: 22,
            color: 'B91C1C',
            font: 'Arial',
          }),
        ],
      })
    );
  }

  // Signature block
  children.push(
    new Paragraph({
      spacing: { before: 320 },
      children: [
        new TextRun({
          text: buildSignatureLine(note, options.profile),
          size: 21,
          color: '0F172A',
          font: 'Arial',
        }),
      ],
    })
  );

  const doc = new Document({ sections: [{ children }] });
  return Packer.toBlob(doc);
}

// ---------- UNIFIED SHARE / DOWNLOAD ----------

export async function shareOrDownloadFile(
  blob: Blob,
  filename: string,
  mimeType: string,
  title: string
): Promise<'shared' | 'downloaded'> {
  if (typeof navigator !== 'undefined' && 'share' in navigator && 'canShare' in navigator) {
    try {
      const file = new File([blob], filename, { type: mimeType });
      if (navigator.canShare({ files: [file] })) {
        await navigator.share({ title, files: [file] });
        return 'shared';
      }
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') {
        return 'shared';
      }
    }
  }

  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  return 'downloaded';
}

export async function exportNoteFile(
  note: NoteItem,
  format: 'pdf' | 'docx' | 'txt',
  options: ExportOptions
): Promise<'shared' | 'downloaded'> {
  const title = getNoteDisplayTitle(note);

  if (format === 'txt') {
    const blob = buildTxtBlob(note, options);
    return shareOrDownloadFile(blob, makeSafeFilename(note, 'txt'), 'text/plain', title);
  }

  if (format === 'docx') {
    const blob = await buildDocxBlob(note, options);
    return shareOrDownloadFile(
      blob,
      makeSafeFilename(note, 'docx'),
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      title
    );
  }

  const blob = await buildPdfBlob(note, options);
  return shareOrDownloadFile(blob, makeSafeFilename(note, 'pdf'), 'application/pdf', title);
}
