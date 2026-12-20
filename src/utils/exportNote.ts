import { getNoteDisplayTitle, InspectionGroup, InspectionRemark, NoteItem } from '../storage/db';
import {
  computeNoteSummary,
  detectRemarkSeverity,
  formatEditedTime,
  formatObjectBreakdownLine,
  formatTimeHM,
  inferObjectType,
} from './inspectionParser';

export interface ExportOptions {
  includeTime: boolean;
  /** Export ONLY closure / speed-restriction / ОДР items */
  onlyCritical?: boolean;
  /** Format PDF / DOCX as a structured 5-column table for PCh tech dept (ПУ-28 / work order) */
  asTable?: boolean;
}

interface ExportRow {
  num: number;
  objectLabel: string;
  remark: InspectionRemark;
  severity: 'normal' | 'restriction' | 'closure';
}

function getEffectiveGroups(note: NoteItem, options: ExportOptions): InspectionGroup[] {
  const result: InspectionGroup[] = [];
  for (const g of note.groups) {
    const header = g.objectName.trim();
    const remarks = g.remarks.filter((r) => {
      if (!r.text.trim()) return false;
      if (options.onlyCritical) {
        return detectRemarkSeverity(r.text) !== 'normal';
      }
      return true;
    });
    if (options.onlyCritical) {
      if (remarks.length > 0) {
        result.push({ ...g, remarks });
      }
      continue;
    }
    const gType = g.objectType ?? inferObjectType(header);
    // Keep empty station/haul section dividers only if they have non-empty title; drop accidental empty general/switch stubs
    if (remarks.length === 0 && gType !== 'station' && gType !== 'haul') {
      continue;
    }
    if (remarks.length === 0 && !header) continue;
    result.push({ ...g, remarks });
  }
  return result;
}

function collectExportRows(groups: InspectionGroup[]): ExportRow[] {
  const rows: ExportRow[] = [];
  let num = 0;
  let currentSection = '';
  for (const g of groups) {
    const header = g.objectName.trim();
    const gType = g.objectType ?? inferObjectType(header);
    if ((gType === 'station' || gType === 'haul') && header) {
      currentSection = header;
    }
    for (const r of g.remarks) {
      if (!r.text.trim()) continue;
      num += 1;
      const objLabel =
        header && currentSection && header !== currentSection && gType !== 'station' && gType !== 'haul'
          ? `${currentSection} · ${header}`
          : header || currentSection || 'Общее';
      rows.push({
        num,
        objectLabel: objLabel,
        remark: r,
        severity: detectRemarkSeverity(r.text),
      });
    }
  }
  return rows;
}

function formatDateWithOptionalInterval(note: NoteItem, groups: InspectionGroup[], options: ExportOptions): string {
  const baseDate = formatShortDateDot(note.createdAt);
  if (!options.includeTime) return baseDate;
  let minTs = Infinity;
  let maxTs = -Infinity;
  for (const g of groups) {
    for (const r of g.remarks) {
      if (!r.text.trim()) continue;
      if (r.createdAt < minTs) minTs = r.createdAt;
      if (r.createdAt > maxTs) maxTs = r.createdAt;
    }
  }
  if (!Number.isFinite(minTs) || !Number.isFinite(maxTs)) return baseDate;
  const startHM = formatTimeHM(minTs);
  const endHM = formatTimeHM(maxTs);
  return startHM === endHM ? `${baseDate} (${startHM})` : `${baseDate} (${startHM}–${endHM})`;
}

function formatRemarkTimeLabel(remark: InspectionRemark): string {
  const created = formatTimeHM(remark.createdAt);
  if (remark.editedAt) {
    return `${created}, ред. ${formatEditedTime(remark.createdAt, remark.editedAt)}`;
  }
  return created;
}

function formatShortDateDot(timestamp: number): string {
  const d = new Date(timestamp);
  const dd = String(d.getDate()).padStart(2, '0');
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const yyyy = d.getFullYear();
  return `${dd}.${mm}.${yyyy}`;
}

function makeSafeFilename(note: NoteItem, ext: string): string {
  const dateStamp = formatShortDateDot(note.createdAt);
  const base = getNoteDisplayTitle(note)
    .replace(/[^a-zA-Zа-яА-ЯёЁ0-9._\-\s]+/g, '')
    .trim()
    .replace(/\s+/g, '_')
    .replace(/^\.+|\.+$/g, '')
    .slice(0, 46);
  const safeBase = base || 'osmotr';
  const withDate = safeBase.includes(dateStamp) ? safeBase : `${safeBase}_${dateStamp}`;
  return `${withDate}.${ext}`;
}

function getSeverityPrefix(text: string): string {
  const sev = detectRemarkSeverity(text);
  if (sev === 'closure') return '[ЗАКРЫТИЕ] ';
  if (sev === 'restriction') return '[ОГР] ';
  return '';
}

/**
 * Formats the complete inspection note as clean, readable plain text
 * with explicit [ЗАКРЫТИЕ] / [ОГР] tags and automatic top БДП summary when critical items exist.
 */
export function formatNoteAsPlainText(note: NoteItem, options: ExportOptions): string {
  const title = getNoteDisplayTitle(note);
  const groups = getEffectiveGroups(note, options);
  const dateStr = formatDateWithOptionalInterval(note, groups, options);
  const rows = collectExportRows(groups);
  const criticalRows = rows.filter((r) => r.severity !== 'normal');

  const lines: string[] = [
    options.onlyCritical ? `${title} (ТОЛЬКО ОГР И ЗАКРЫТИЯ)` : title,
    `Дата осмотра: ${dateStr}`,
    '',
  ];

  // Automatic top БДП highlight block (ONLY when critical items exist and full note is exported)
  if (!options.onlyCritical && criticalRows.length > 0) {
    lines.push('ТРЕБУЕТ НЕМЕДЛЕННЫХ МЕР (БДП):');
    for (const cr of criticalRows) {
      const tag = cr.severity === 'closure' ? '[ЗАКРЫТИЕ]' : '[ОГР]';
      lines.push(`• п. ${cr.num} ${tag} — ${cr.objectLabel}: ${cr.remark.text.trim()}`);
    }
    lines.push('');
  }

  let index = 0;
  for (const group of groups) {
    const header = group.objectName.trim();
    const nonEmptyRemarks = group.remarks.filter((r) => r.text.trim().length > 0);
    if (nonEmptyRemarks.length === 0 && !header) continue;

    if (header) {
      lines.push(`${header}:`);
    }

    for (const remark of nonEmptyRemarks) {
      index += 1;
      const sevPrefix = getSeverityPrefix(remark.text);
      const resPrefix = remark.resolved ? '[УСТРАНЕНО] ' : '';
      const timeSuffix = options.includeTime ? ` [${formatRemarkTimeLabel(remark)}]` : '';
      lines.push(`${index}. ${resPrefix}${sevPrefix}${remark.text}${timeSuffix}`);
    }

    lines.push('');
  }

  const summary = computeNoteSummary(groups);
  const breakdownLine = formatObjectBreakdownLine(summary);
  lines.push('---');
  lines.push(`Итого выявлено замечаний: ${summary.totalRemarks}`);
  if (breakdownLine) {
    lines.push(breakdownLine);
  }
  if (summary.restrictionsCount > 0) {
    lines.push(`• с ограничением скорости / ОДР: ${summary.restrictionsCount}`);
  }
  if (summary.closuresCount > 0) {
    lines.push(`• с закрытием: ${summary.closuresCount}`);
  }
  if (summary.resolvedCount > 0) {
    lines.push(`• устранено: ${summary.resolvedCount} из ${summary.totalRemarks}`);
  }

  return lines.join('\n').trim();
}

export function buildTxtBlob(note: NoteItem, options: ExportOptions): Blob {
  // Use CRLF (\r\n) + UTF-8 BOM so legacy Windows 7 / 10 Notepad in PCh tech departments displays line breaks cleanly
  const text = formatNoteAsPlainText(note, options).replace(/\r?\n/g, '\r\n');
  return new Blob(['\uFEFF', text], { type: 'text/plain;charset=utf-8' });
}

// ---------- LAZY OFFLINE CYRILLIC PDF GENERATION ----------

let cachedFontBase64: { regular: string; bold: string } | null = null;
let fontLoadPromise: Promise<{ regular: string; bold: string }> | null = null;

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  const parts: string[] = [];
  const chunkSize = 0x1000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const end = Math.min(i + chunkSize, bytes.length);
    let chunkStr = '';
    for (let j = i; j < end; j += 1) {
      chunkStr += String.fromCharCode(bytes[j]);
    }
    parts.push(chunkStr);
  }
  return btoa(parts.join(''));
}

async function loadPdfCyrillicFonts(): Promise<{ regular: string; bold: string }> {
  if (cachedFontBase64) return cachedFontBase64;
  if (fontLoadPromise) return fontLoadPromise;

  fontLoadPromise = (async () => {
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
  })().catch((err) => {
    fontLoadPromise = null;
    throw err;
  });

  return fontLoadPromise;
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
  let y = 18;

  const ensureSpace = (neededMm: number) => {
    if (y + neededMm > pageHeight - 16) {
      doc.addPage();
      y = 18;
    }
  };

  const groups = getEffectiveGroups(note, options);
  const rows = collectExportRows(groups);
  const criticalRows = rows.filter((r) => r.severity !== 'normal');
  const title = options.onlyCritical
    ? `${getNoteDisplayTitle(note)} (Только ОГР и закрытия)`
    : getNoteDisplayTitle(note);
  const dateStr = formatDateWithOptionalInterval(note, groups, options);

  doc.setFont('Roboto', 'bold');
  doc.setFontSize(16);
  doc.setTextColor(15, 23, 42);
  const titleLines = doc.splitTextToSize(title, maxWidth);
  doc.text(titleLines, marginX, y);
  y += titleLines.length * 6.8;

  doc.setFont('Roboto', 'normal');
  doc.setFontSize(10);
  doc.setTextColor(71, 85, 105);
  doc.text(`Дата осмотра: ${dateStr}`, marginX, y);
  y += 5;

  doc.setDrawColor(234, 88, 12);
  doc.setLineWidth(0.7);
  doc.line(marginX, y, pageWidth - marginX, y);
  y += 6;

  // Automatic top БДП highlight block (when critical items exist and full note is exported)
  if (!options.onlyCritical && criticalRows.length > 0) {
    doc.setFont('Roboto', 'bold');
    doc.setFontSize(9.5);
    const critRendered: Array<{ lines: string[]; isClosure: boolean }> = criticalRows.map((cr) => {
      const tag = cr.severity === 'closure' ? '[ЗАКРЫТИЕ]' : '[ОГР]';
      const line = `• п. ${cr.num} ${tag} — ${cr.objectLabel}: ${cr.remark.text.trim()}`;
      return {
        lines: doc.splitTextToSize(line, maxWidth - 8) as string[],
        isClosure: cr.severity === 'closure',
      };
    });
    const totalCritLines = critRendered.reduce((acc, item) => acc + item.lines.length, 0);
    const critBoxH = 9 + totalCritLines * 4.7 + 3;
    ensureSpace(critBoxH + 4);
    doc.setFillColor(254, 242, 242);
    doc.setDrawColor(252, 165, 165);
    doc.setLineWidth(0.35);
    doc.roundedRect(marginX, y, maxWidth, critBoxH, 2, 2, 'FD');

    let cy = y + 5.8;
    doc.setFont('Roboto', 'bold');
    doc.setFontSize(10);
    doc.setTextColor(185, 28, 28);
    doc.text('ТРЕБУЕТ НЕМЕДЛЕННЫХ МЕР (БДП):', marginX + 4, cy);
    cy += 5.4;

    doc.setFontSize(9.5);
    for (const item of critRendered) {
      doc.setTextColor(item.isClosure ? 185 : 194, item.isClosure ? 28 : 65, item.isClosure ? 28 : 12);
      doc.text(item.lines, marginX + 4, cy);
      cy += item.lines.length * 4.7;
    }
    y += critBoxH + 5;
  }

  if (options.asTable) {
    // 5-column work-order / ПУ-28 table layout: № | Объект / место | Выявленная неисправность | БДП | Срок / Отметка
    const colWidths = [10, 38, 78, 20, maxWidth - 146];
    const colHeaders = ['№', 'Объект / место', 'Выявленная неисправность', 'БДП', 'Срок / Отметка'];

    const drawTableHeader = () => {
      ensureSpace(12);
      doc.setFillColor(241, 245, 249);
      doc.setDrawColor(148, 163, 184);
      doc.setLineWidth(0.3);
      doc.rect(marginX, y, maxWidth, 8, 'FD');
      doc.setFont('Roboto', 'bold');
      doc.setFontSize(8.5);
      doc.setTextColor(15, 23, 42);
      let cx = marginX;
      colHeaders.forEach((h, i) => {
        if (i > 0) doc.line(cx, y, cx, y + 8);
        doc.text(h, cx + 1.8, y + 5.4);
        cx += colWidths[i];
      });
      y += 8;
    };

    drawTableHeader();

    for (const row of rows) {
      const isClosure = row.severity === 'closure';
      const isRestriction = row.severity === 'restriction';
      const bdpLabel = isClosure ? 'ЗАКР' : isRestriction ? 'ОГР' : '';
      const timeSuffix = options.includeTime ? ` [${formatRemarkTimeLabel(row.remark)}]` : '';
      const resPrefix = row.remark.resolved ? '[УСТРАНЕНО] ' : '';
      const defectText = `${resPrefix}${row.remark.text.trim()}${timeSuffix}`;

      doc.setFont('Roboto', 'normal');
      doc.setFontSize(8.8);
      const objLines = doc.splitTextToSize(row.objectLabel, colWidths[1] - 3.5) as string[];
      doc.setFont('Roboto', isClosure || isRestriction ? 'bold' : 'normal');
      const defLines = doc.splitTextToSize(defectText, colWidths[2] - 3.5) as string[];
      const maxLines = Math.max(1, objLines.length, defLines.length);
      const rowH = Math.max(7.5, maxLines * 4.3 + 3);

      if (y + rowH > pageHeight - 18) {
        doc.addPage();
        y = 18;
        drawTableHeader();
      }

      if (isClosure) {
        doc.setFillColor(254, 242, 242);
        doc.rect(marginX, y, maxWidth, rowH, 'F');
      } else if (isRestriction) {
        doc.setFillColor(255, 247, 237);
        doc.rect(marginX, y, maxWidth, rowH, 'F');
      }

      doc.setDrawColor(203, 213, 225);
      doc.setLineWidth(0.25);
      doc.rect(marginX, y, maxWidth, rowH, 'S');
      let cx = marginX;
      for (let i = 1; i < colWidths.length; i += 1) {
        cx += colWidths[i - 1];
        doc.line(cx, y, cx, y + rowH);
      }

      doc.setFont('Roboto', 'bold');
      doc.setFontSize(8.8);
      doc.setTextColor(71, 85, 105);
      doc.text(String(row.num), marginX + 1.8, y + 4.8);

      doc.setFont('Roboto', 'normal');
      doc.setTextColor(15, 23, 42);
      doc.text(objLines, marginX + colWidths[0] + 1.8, y + 4.8);

      doc.setFont('Roboto', isClosure || isRestriction ? 'bold' : 'normal');
      if (isClosure) doc.setTextColor(185, 28, 28);
      else if (isRestriction) doc.setTextColor(194, 65, 12);
      else doc.setTextColor(15, 23, 42);
      doc.text(defLines, marginX + colWidths[0] + colWidths[1] + 1.8, y + 4.8);

      if (bdpLabel) {
        doc.setFont('Roboto', 'bold');
        doc.text(bdpLabel, marginX + colWidths[0] + colWidths[1] + colWidths[2] + 1.8, y + 4.8);
      }

      y += rowH;
    }

    y += 4;
  } else {
    let index = 0;

    for (const group of groups) {
      const header = group.objectName.trim();
      const nonEmptyRemarks = group.remarks.filter((r) => r.text.trim().length > 0);
      if (nonEmptyRemarks.length === 0 && !header) continue;

      if (header) {
        doc.setFont('Roboto', 'bold');
        doc.setFontSize(11);
        const headerLines = doc.splitTextToSize(header, maxWidth - 8) as string[];
        const headerBoxH = Math.max(7.5, headerLines.length * 5.2 + 2.5);
        // Reserve room for header + at least 1 remark line so object headers never orphan at page bottom
        ensureSpace(headerBoxH + 14);
        doc.setFillColor(
          group.highlighted ? 239 : 241,
          group.highlighted ? 246 : 245,
          group.highlighted ? 255 : 249
        );
        doc.rect(marginX, y - 4.5, maxWidth, headerBoxH, 'F');
        doc.setFillColor(
          group.highlighted ? 59 : 234,
          group.highlighted ? 130 : 88,
          group.highlighted ? 246 : 12
        );
        doc.rect(marginX, y - 4.5, 1.5, headerBoxH, 'F');

        doc.setTextColor(15, 23, 42);
        doc.text(headerLines, marginX + 4, y + 0.5);
        y += headerBoxH + 1;
      }

      for (const remark of nonEmptyRemarks) {
        index += 1;
        const severity = detectRemarkSeverity(remark.text);
        const isClosure = severity === 'closure';
        const isRestriction = severity === 'restriction';
        const sevPrefix = getSeverityPrefix(remark.text);
        const resPrefix = remark.resolved ? '[УСТРАНЕНО] ' : '';
        const numLabel = `${index}.`;
        const numColWidth = index >= 100 ? 11.5 : index >= 10 ? 9 : 7.5;
        const timeSuffix = options.includeTime ? `  [${formatRemarkTimeLabel(remark)}]` : '';
        const fullLine = `${resPrefix}${sevPrefix}${remark.text}${timeSuffix}`;

        doc.setFont('Roboto', isClosure || isRestriction ? 'bold' : 'normal');
        doc.setFontSize(10.5);
        const wrapped = doc.splitTextToSize(fullLine, maxWidth - numColWidth - 1);
        const blockHeight = wrapped.length * 5.2 + 2.5;
        ensureSpace(blockHeight);

        if (remark.highlighted) {
          doc.setFillColor(239, 246, 255);
          doc.rect(marginX, y - 4, maxWidth, blockHeight, 'F');
        }

        if (isClosure) doc.setTextColor(185, 28, 28);
        else if (isRestriction) doc.setTextColor(194, 65, 12);
        else doc.setTextColor(100, 116, 139);
        doc.setFont('Roboto', 'bold');
        doc.text(numLabel, marginX + 1, y);

        if (remark.resolved) doc.setTextColor(100, 116, 139);
        else if (isClosure) doc.setTextColor(185, 28, 28);
        else if (isRestriction) doc.setTextColor(194, 65, 12);
        else doc.setTextColor(15, 23, 42);
        doc.setFont('Roboto', isClosure || isRestriction ? 'bold' : 'normal');
        doc.text(wrapped, marginX + numColWidth, y);
        y += blockHeight;
      }

      y += 3;
    }
  }

  const summary = computeNoteSummary(groups);
  const breakdownLine = formatObjectBreakdownLine(summary);
  // Set exact font/size BEFORE measuring breakdown line wrapping!
  doc.setFont('Roboto', 'normal');
  doc.setFontSize(10);
  const breakdownWrapped = breakdownLine
    ? (doc.splitTextToSize(breakdownLine, maxWidth - 8) as string[])
    : [];
  const summaryLines =
    1 +
    breakdownWrapped.length +
    (summary.restrictionsCount > 0 ? 1 : 0) +
    (summary.closuresCount > 0 ? 1 : 0) +
    (summary.resolvedCount > 0 ? 1 : 0);
  const boxHeight = summaryLines * 6 + 9;
  ensureSpace(boxHeight + (options.asTable ? 20 : 8));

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

  if (breakdownWrapped.length > 0) {
    doc.setFont('Roboto', 'normal');
    doc.setFontSize(10);
    doc.setTextColor(51, 65, 85);
    doc.text(breakdownWrapped, marginX + 4, sy);
    sy += breakdownWrapped.length * 6;
  }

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
    sy += 6;
  }

  if (summary.resolvedCount > 0) {
    doc.setFont('Roboto', 'bold');
    doc.setFontSize(10);
    doc.setTextColor(21, 128, 61);
    doc.text(`• устранено: ${summary.resolvedCount} из ${summary.totalRemarks}`, marginX + 4, sy);
  }

  if (options.asTable) {
    y += boxHeight + 10;
    ensureSpace(10);
    doc.setFont('Roboto', 'normal');
    doc.setFontSize(10);
    doc.setTextColor(51, 65, 85);
    doc.text('Осмотр произвёл: _______________________  /  _______________________', marginX, y);
  }

  // Stamp page numbers ("Стр. 1 из N") on every page for reliable printing in tech departments
  const totalPages = doc.getNumberOfPages();
  for (let p = 1; p <= totalPages; p += 1) {
    doc.setPage(p);
    doc.setFont('Roboto', 'normal');
    doc.setFontSize(8.5);
    doc.setTextColor(148, 163, 184);
    doc.text(`Стр. ${p} из ${totalPages}`, pageWidth - marginX, pageHeight - 8, {
      align: 'right',
    });
  }

  return doc.output('blob');
}

// ---------- LAZY OFFLINE GENUINE DOCX GENERATION ----------

export async function buildDocxBlob(note: NoteItem, options: ExportOptions): Promise<Blob> {
  const {
    AlignmentType,
    BorderStyle,
    Document,
    Footer,
    Packer,
    PageNumber,
    Paragraph,
    ShadingType,
    Table,
    TableCell,
    TableRow,
    TextRun,
    WidthType,
  } = await import('docx');

  const groups = getEffectiveGroups(note, options);
  const rows = collectExportRows(groups);
  const criticalRows = rows.filter((r) => r.severity !== 'normal');
  const title = options.onlyCritical
    ? `${getNoteDisplayTitle(note)} (Только ОГР и закрытия)`
    : getNoteDisplayTitle(note);
  const dateStr = formatDateWithOptionalInterval(note, groups, options);

  const children: Array<InstanceType<typeof Paragraph> | InstanceType<typeof Table>> = [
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
    new Paragraph({
      spacing: { after: 220 },
      border: {
        bottom: { color: 'EA580C', size: 12, style: BorderStyle.SINGLE },
      },
      children: [
        new TextRun({
          text: `Дата осмотра: ${dateStr}`,
          size: 20,
          color: '475569',
          font: 'Arial',
        }),
      ],
    }),
  ];

  // Automatic top БДП highlight block in DOCX
  if (!options.onlyCritical && criticalRows.length > 0) {
    children.push(
      new Paragraph({
        keepNext: true,
        spacing: { before: 40, after: 60 },
        shading: { type: ShadingType.CLEAR, fill: 'FEF2F2' },
        border: { left: { color: 'B91C1C', size: 18, style: BorderStyle.SINGLE } },
        indent: { left: 100 },
        children: [
          new TextRun({
            text: 'ТРЕБУЕТ НЕМЕДЛЕННЫХ МЕР (БДП):',
            bold: true,
            size: 21,
            color: 'B91C1C',
            font: 'Arial',
          }),
        ],
      })
    );
    for (const cr of criticalRows) {
      const tag = cr.severity === 'closure' ? '[ЗАКРЫТИЕ]' : '[ОГР]';
      const color = cr.severity === 'closure' ? 'B91C1C' : 'C2410C';
      children.push(
        new Paragraph({
          spacing: { after: 50 },
          shading: { type: ShadingType.CLEAR, fill: 'FEF2F2' },
          border: { left: { color: 'B91C1C', size: 18, style: BorderStyle.SINGLE } },
          indent: { left: 140 },
          children: [
            new TextRun({
              text: `• п. ${cr.num} ${tag} — ${cr.objectLabel}: ${cr.remark.text.trim()}`,
              bold: true,
              size: 19,
              color,
              font: 'Arial',
            }),
          ],
        })
      );
    }
    children.push(new Paragraph({ spacing: { after: 120 }, children: [] }));
  }

  if (options.asTable) {
    const cellBorders = {
      top: { style: BorderStyle.SINGLE, size: 4, color: 'CBD5E1' },
      bottom: { style: BorderStyle.SINGLE, size: 4, color: 'CBD5E1' },
      left: { style: BorderStyle.SINGLE, size: 4, color: 'CBD5E1' },
      right: { style: BorderStyle.SINGLE, size: 4, color: 'CBD5E1' },
    };
    const headerRow = new TableRow({
      tableHeader: true,
      children: [
        { text: '№', pct: 6 },
        { text: 'Объект / место', pct: 22 },
        { text: 'Выявленная неисправность', pct: 44 },
        { text: 'БДП', pct: 11 },
        { text: 'Срок / Отметка', pct: 17 },
      ].map(
        (col) =>
          new TableCell({
            width: { size: col.pct, type: WidthType.PERCENTAGE },
            shading: { type: ShadingType.CLEAR, fill: 'F1F5F9' },
            borders: cellBorders,
            children: [
              new Paragraph({
                spacing: { before: 40, after: 40 },
                children: [
                  new TextRun({
                    text: col.text,
                    bold: true,
                    size: 19,
                    color: '0F172A',
                    font: 'Arial',
                  }),
                ],
              }),
            ],
          })
      ),
    });

    const dataRows = rows.map((row) => {
      const isClosure = row.severity === 'closure';
      const isRestriction = row.severity === 'restriction';
      const bdpLabel = isClosure ? 'ЗАКР' : isRestriction ? 'ОГР' : '';
      const rowFill = isClosure ? 'FEF2F2' : isRestriction ? 'FFF7ED' : undefined;
      const textColor = isClosure ? 'B91C1C' : isRestriction ? 'C2410C' : '0F172A';
      const resPrefix = row.remark.resolved ? '[УСТРАНЕНО] ' : '';
      const timeSuffix = options.includeTime ? ` [${formatRemarkTimeLabel(row.remark)}]` : '';

      return new TableRow({
        cantSplit: true,
        children: [
          new TableCell({
            width: { size: 6, type: WidthType.PERCENTAGE },
            shading: rowFill ? { type: ShadingType.CLEAR, fill: rowFill } : undefined,
            borders: cellBorders,
            children: [
              new Paragraph({
                spacing: { before: 40, after: 40 },
                children: [new TextRun({ text: String(row.num), bold: true, size: 19, color: '475569', font: 'Arial' })],
              }),
            ],
          }),
          new TableCell({
            width: { size: 22, type: WidthType.PERCENTAGE },
            shading: rowFill ? { type: ShadingType.CLEAR, fill: rowFill } : undefined,
            borders: cellBorders,
            children: [
              new Paragraph({
                spacing: { before: 40, after: 40 },
                children: [new TextRun({ text: row.objectLabel, size: 19, color: '0F172A', font: 'Arial' })],
              }),
            ],
          }),
          new TableCell({
            width: { size: 44, type: WidthType.PERCENTAGE },
            shading: rowFill ? { type: ShadingType.CLEAR, fill: rowFill } : undefined,
            borders: cellBorders,
            children: [
              new Paragraph({
                spacing: { before: 40, after: 40 },
                children: [
                  new TextRun({
                    text: `${resPrefix}${row.remark.text.trim()}${timeSuffix}`,
                    bold: isClosure || isRestriction,
                    strike: Boolean(row.remark.resolved),
                    size: 19,
                    color: row.remark.resolved ? '64748B' : textColor,
                    font: 'Arial',
                  }),
                ],
              }),
            ],
          }),
          new TableCell({
            width: { size: 11, type: WidthType.PERCENTAGE },
            shading: rowFill ? { type: ShadingType.CLEAR, fill: rowFill } : undefined,
            borders: cellBorders,
            children: [
              new Paragraph({
                spacing: { before: 40, after: 40 },
                children: [new TextRun({ text: bdpLabel, bold: true, size: 19, color: textColor, font: 'Arial' })],
              }),
            ],
          }),
          new TableCell({
            width: { size: 17, type: WidthType.PERCENTAGE },
            shading: rowFill ? { type: ShadingType.CLEAR, fill: rowFill } : undefined,
            borders: cellBorders,
            children: [new Paragraph({ children: [] })],
          }),
        ],
      });
    });

    children.push(
      new Table({
        width: { size: 100, type: WidthType.PERCENTAGE },
        rows: [headerRow, ...dataRows],
      })
    );
  } else {
    let index = 0;

    for (const group of groups) {
      const header = group.objectName.trim();
      const nonEmptyRemarks = group.remarks.filter((r) => r.text.trim().length > 0);
      if (nonEmptyRemarks.length === 0 && !header) continue;

      if (header) {
        children.push(
          new Paragraph({
            keepNext: true,
            keepLines: true,
            indent: { left: 100 },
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
                text: header,
                bold: true,
                size: 24,
                color: '0F172A',
                font: 'Arial',
              }),
            ],
          })
        );
      }

      for (const remark of nonEmptyRemarks) {
        index += 1;
        const severity = detectRemarkSeverity(remark.text);
        const isClosure = severity === 'closure';
        const isRestriction = severity === 'restriction';
        const sevPrefix = getSeverityPrefix(remark.text);
        const resPrefix = remark.resolved ? '[УСТРАНЕНО] ' : '';
        const textColor = remark.resolved
          ? '64748B'
          : isClosure
            ? 'B91C1C'
            : isRestriction
              ? 'C2410C'
              : '0F172A';
        const numColor = isClosure ? 'B91C1C' : isRestriction ? 'C2410C' : '64748B';

        const runs: InstanceType<typeof TextRun>[] = [
          new TextRun({
            text: `${index}. `,
            bold: true,
            size: 22,
            color: numColor,
            font: 'Arial',
          }),
        ];

        if (resPrefix) {
          runs.push(
            new TextRun({
              text: resPrefix,
              bold: true,
              size: 20,
              color: '15803D',
              font: 'Arial',
            })
          );
        }

        if (sevPrefix) {
          runs.push(
            new TextRun({
              text: sevPrefix,
              bold: true,
              size: 22,
              color: textColor,
              font: 'Arial',
            })
          );
        }

        // Preserve explicit line breaks inside remarks for OOXML Word documents
        const textLines = remark.text.split('\n');
        textLines.forEach((lineText, lineIdx) => {
          runs.push(
            new TextRun({
              text: lineText,
              break: lineIdx > 0 ? 1 : undefined,
              bold: isClosure || isRestriction,
              strike: Boolean(remark.resolved),
              size: 22,
              color: textColor,
              font: 'Arial',
            })
          );
        });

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
            indent: { left: 380, hanging: 380 },
            spacing: { after: 90 },
            shading: remark.highlighted
              ? { type: ShadingType.CLEAR, fill: 'EFF6FF' }
              : undefined,
            children: runs,
          })
        );
      }
    }
  }

  const summary = computeNoteSummary(groups);
  const breakdownLine = formatObjectBreakdownLine(summary);
  const hasSummaryExtra =
    Boolean(breakdownLine) ||
    summary.restrictionsCount > 0 ||
    summary.closuresCount > 0 ||
    summary.resolvedCount > 0;
  children.push(
    new Paragraph({
      keepNext: hasSummaryExtra,
      keepLines: true,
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

  if (breakdownLine) {
    children.push(
      new Paragraph({
        keepNext: summary.restrictionsCount > 0 || summary.closuresCount > 0,
        keepLines: true,
        spacing: { after: 60 },
        children: [
          new TextRun({
            text: breakdownLine,
            size: 21,
            color: '334155',
            font: 'Arial',
          }),
        ],
      })
    );
  }

  if (summary.restrictionsCount > 0) {
    children.push(
      new Paragraph({
        keepNext: summary.closuresCount > 0,
        keepLines: true,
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
        keepLines: true,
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

  if (summary.resolvedCount > 0) {
    children.push(
      new Paragraph({
        keepLines: true,
        spacing: { after: 60 },
        children: [
          new TextRun({
            text: `• устранено: ${summary.resolvedCount} из ${summary.totalRemarks}`,
            bold: true,
            size: 21,
            color: '15803D',
            font: 'Arial',
          }),
        ],
      })
    );
  }

  if (options.asTable) {
    children.push(
      new Paragraph({
        spacing: { before: 240, after: 40 },
        children: [
          new TextRun({
            text: 'Осмотр произвёл: _______________________  /  _______________________',
            size: 21,
            color: '334155',
            font: 'Arial',
          }),
        ],
      })
    );
  }

  const doc = new Document({
    sections: [
      {
        footers: {
          default: new Footer({
            children: [
              new Paragraph({
                alignment: AlignmentType.RIGHT,
                children: [
                  new TextRun({ text: 'Стр. ', size: 17, color: '94A3B8', font: 'Arial' }),
                  new TextRun({
                    children: [PageNumber.CURRENT],
                    size: 17,
                    color: '94A3B8',
                    font: 'Arial',
                  }),
                  new TextRun({ text: ' из ', size: 17, color: '94A3B8', font: 'Arial' }),
                  new TextRun({
                    children: [PageNumber.TOTAL_PAGES],
                    size: 17,
                    color: '94A3B8',
                    font: 'Arial',
                  }),
                ],
              }),
            ],
          }),
        },
        children,
      },
    ],
  });
  return Packer.toBlob(doc);
}

// ---------- BACKGROUND WARMUP FOR INSTANT iOS SHARE SHEET ----------

let warmupStarted = false;

/**
 * Preloads jsPDF, Cyrillic Roboto fonts, and docx module when ShareModal opens
 * so clicking PDF/DOCX stays within iOS Safari's transient user-activation window.
 */
export function warmupExportDeps(): void {
  if (warmupStarted) return;
  warmupStarted = true;
  void import('jspdf').catch(() => {});
  void loadPdfCyrillicFonts().catch(() => {});
  void import('docx').catch(() => {});
}

// ---------- UNIFIED SHARE / DOWNLOAD ----------

export interface ShareFileResult {
  status: 'shared' | 'downloaded' | 'cancelled' | 'needs-gesture';
  file?: File;
  blob?: Blob;
  filename?: string;
}

export function triggerBlobDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

function getErrorName(err: unknown): string {
  return typeof err === 'object' && err !== null && 'name' in err
    ? String((err as { name?: unknown }).name ?? '')
    : '';
}

export async function shareOrDownloadFile(
  blob: Blob,
  filename: string,
  mimeType: string
): Promise<ShareFileResult> {
  if (typeof navigator !== 'undefined' && 'share' in navigator && 'canShare' in navigator) {
    let file: File | null = null;
    let canShareFile = false;
    try {
      file = new File([blob], filename, { type: mimeType });
      canShareFile = navigator.canShare({ files: [file] });
      // On iOS Safari 15–18, canShare({ files }) rejects 'application/json' — retry with 'text/plain' for backups
      if (!canShareFile && mimeType === 'application/json') {
        const plainFile = new File([blob], filename, { type: 'text/plain' });
        if (navigator.canShare({ files: [plainFile] })) {
          file = plainFile;
          canShareFile = true;
        }
      }
    } catch {
      canShareFile = false;
    }

    if (canShareFile && file) {
      try {
        await navigator.share({ files: [file] });
        return { status: 'shared' };
      } catch (err) {
        const errName = getErrorName(err);
        if (errName === 'AbortError') {
          return { status: 'cancelled' };
        }
        if (errName === 'NotAllowedError') {
          return { status: 'needs-gesture', file, blob, filename };
        }
      }
    }
  }

  triggerBlobDownload(blob, filename);
  return { status: 'downloaded', blob, filename };
}

export async function exportNoteFile(
  note: NoteItem,
  format: 'pdf' | 'docx' | 'txt',
  options: ExportOptions
): Promise<ShareFileResult> {
  if (format === 'txt') {
    const blob = buildTxtBlob(note, options);
    return shareOrDownloadFile(blob, makeSafeFilename(note, 'txt'), 'text/plain');
  }

  if (format === 'docx') {
    const blob = await buildDocxBlob(note, options);
    return shareOrDownloadFile(
      blob,
      makeSafeFilename(note, 'docx'),
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    );
  }

  const blob = await buildPdfBlob(note, options);
  return shareOrDownloadFile(blob, makeSafeFilename(note, 'pdf'), 'application/pdf');
}

/**
 * Cross-browser clipboard copy with legacy execCommand('copy') fallback
 * for older Android WebViews, older iOS Safari, and HTTP local previews.
 */
export async function copyTextToClipboard(text: string): Promise<boolean> {
  const clean = text.trim();
  if (!clean) return false;

  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(clean);
      return true;
    }
  } catch {
    // Fallback below
  }

  try {
    const ta = document.createElement('textarea');
    ta.value = clean;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.top = '0';
    ta.style.left = '-9999px';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    ta.setSelectionRange(0, ta.value.length);
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}

/**
 * Shares a plain-text snippet (single remark or single object with its remarks)
 * via native iOS/Android Share Sheet, falling back to clipboard copy on desktop.
 */
export async function sharePlainTextSnippet(
  text: string
): Promise<'shared' | 'copied' | 'cancelled' | 'failed'> {
  const clean = text.trim();
  if (!clean) return 'failed';

  if (typeof navigator !== 'undefined' && typeof navigator.share === 'function') {
    try {
      await navigator.share({ text: clean });
      return 'shared';
    } catch (err) {
      if (getErrorName(err) === 'AbortError') {
        return 'cancelled';
      }
    }
  }

  const ok = await copyTextToClipboard(clean);
  return ok ? 'copied' : 'failed';
}
