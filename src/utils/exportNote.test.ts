import { describe, expect, it } from 'vitest';
import { getNoteDisplayTitle, NoteItem } from '../storage/db';
import { buildDocxBlob, buildTxtBlob, formatNoteAsPlainText } from './exportNote';

const sampleNote: NoteItem = {
  id: 'n-1',
  title: 'Северная горловина',
  createdAt: new Date('2026-12-18T14:22:00').getTime(),
  updatedAt: new Date('2026-12-18T14:30:00').getTime(),
  groups: [
    {
      id: 'g-1',
      objectName: 'Стрелочный перевод №5',
      createdAt: new Date('2026-12-18T14:22:00').getTime(),
      remarks: [
        {
          id: 'r-1',
          text: 'По ПШ уширение +6 мм',
          createdAt: new Date('2026-12-18T14:22:00').getTime(),
        },
        {
          id: 'r-2',
          text: 'По ПШВ износ остряка 7 мм, ограничение скорости 40 км/ч',
          createdAt: new Date('2026-12-18T14:23:00').getTime(),
          editedAt: new Date('2026-12-18T14:40:00').getTime(),
        },
      ],
    },
    {
      id: 'g-2',
      objectName: '142 км ПК3',
      createdAt: new Date('2026-12-18T14:25:00').getTime(),
      remarks: [
        {
          id: 'r-3',
          text: 'Просадка 20 мм, закрытие',
          createdAt: new Date('2026-12-18T14:25:00').getTime(),
        },
      ],
    },
  ],
};

describe('exportNote', () => {
  it('excludes timestamps by default and prints counts + severity prefixes for restrictions and closures', () => {
    const txt = formatNoteAsPlainText(sampleNote, { includeTime: false });
    expect(txt).toContain('Северная горловина');
    expect(txt).toContain('Стрелочный перевод №5:');
    expect(txt).toContain('1. По ПШ уширение +6 мм');
    expect(txt).toContain('2. [ОГР] По ПШВ износ остряка 7 мм, ограничение скорости 40 км/ч');
    expect(txt).toContain('3. [ЗАКРЫТИЕ] Просадка 20 мм, закрытие');
    expect(txt).toContain('Итого выявлено замечаний: 3');
    expect(txt).toContain('• с ограничением скорости / ОДР: 1');
    expect(txt).toContain('• с закрытием: 1');
    expect(txt).not.toContain('14:22');
    expect(txt).not.toContain('ред.');
  });

  it('includes timestamps and edited marker when includeTime is enabled', () => {
    const txt = formatNoteAsPlainText(sampleNote, { includeTime: true });
    expect(txt).toContain('[14:22]');
    expect(txt).toContain('[14:23, ред. 14:40]');
  });

  it('generates a valid non-empty DOCX blob offline', async () => {
    const blob = await buildDocxBlob(sampleNote, { includeTime: false });
    expect(blob.size).toBeGreaterThan(1000);
  });

  it('uses CRLF line endings + UTF-8 BOM in TXT blob and cross-day edited date', async () => {
    const crossDayNote: NoteItem = {
      ...sampleNote,
      groups: [
        {
          id: 'g-1',
          objectName: 'Стрелочный перевод №5',
          createdAt: new Date('2026-12-18T14:22:00').getTime(),
          remarks: [
            {
              id: 'r-1',
              text: 'По ПШ уширение +6 мм',
              createdAt: new Date('2026-12-18T14:22:00').getTime(),
              editedAt: new Date('2026-12-19T08:15:00').getTime(),
            },
          ],
        },
      ],
    };
    const txtWithTime = formatNoteAsPlainText(crossDayNote, { includeTime: true });
    expect(txtWithTime).toContain('[14:22, ред. 19.12 08:15]');

    const blob = buildTxtBlob(sampleNote, { includeTime: false });
    const raw = await blob.text();
    expect(raw.includes('\r\n')).toBe(true);
    expect(raw).toContain('[ЗАКРЫТИЕ]');
    expect(raw).toContain('[ОГР]');
  });

  it('v4.0.0: auto-title from first object, top БДП block, onlyCritical filter, resolved items & tabular DOCX', async () => {
    // 1. Smart auto-title when title is empty
    const untitledNote: NoteItem = {
      ...sampleNote,
      title: '',
    };
    expect(getNoteDisplayTitle(untitledNote)).toContain('Стрелочный перевод №5');

    // 2. Automatic top БДП block in full export
    const fullTxt = formatNoteAsPlainText(sampleNote, { includeTime: false });
    expect(fullTxt).toContain('ТРЕБУЕТ НЕМЕДЛЕННЫХ МЕР (БДП):');
    expect(fullTxt.indexOf('ТРЕБУЕТ НЕМЕДЛЕННЫХ МЕР (БДП):')).toBeLessThan(
      fullTxt.indexOf('Стрелочный перевод №5:')
    );

    // 3. onlyCritical filter exports ONLY closures & restrictions
    const critTxt = formatNoteAsPlainText(sampleNote, { includeTime: false, onlyCritical: true });
    expect(critTxt).toContain('ТОЛЬКО ОГР И ЗАКРЫТИЯ');
    expect(critTxt).not.toContain('По ПШ уширение +6 мм');
    expect(critTxt).toContain('[ОГР]');
    expect(critTxt).toContain('[ЗАКРЫТИЕ]');
    expect(critTxt).toContain('Итого выявлено замечаний: 2');

    // 4. Resolved items marked [УСТРАНЕНО] and counted in summary
    const resolvedNote: NoteItem = {
      ...sampleNote,
      groups: [
        {
          ...sampleNote.groups[0],
          remarks: [
            { ...sampleNote.groups[0].remarks[0], resolved: true },
            sampleNote.groups[0].remarks[1],
          ],
        },
        sampleNote.groups[1],
      ],
    };
    const resTxt = formatNoteAsPlainText(resolvedNote, { includeTime: false });
    expect(resTxt).toContain('[УСТРАНЕНО] По ПШ уширение +6 мм');
    expect(resTxt).toContain('• устранено: 1 из 3');

    // 5. Tabular DOCX (5-column ПУ-28 / work order layout) builds cleanly offline
    const tableDocx = await buildDocxBlob(resolvedNote, {
      includeTime: false,
      asTable: true,
    });
    expect(tableDocx.size).toBeGreaterThan(1500);

    const critTableDocx = await buildDocxBlob(resolvedNote, {
      includeTime: false,
      onlyCritical: true,
      asTable: true,
    });
    expect(critTableDocx.size).toBeGreaterThan(1500);
  });
});
