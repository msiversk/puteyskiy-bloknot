import { describe, expect, it } from 'vitest';
import { NoteItem } from '../storage/db';
import { buildDocxBlob, formatNoteAsPlainText } from './exportNote';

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
  it('excludes timestamps by default and prints counts for restrictions and closures', () => {
    const txt = formatNoteAsPlainText(sampleNote, { includeTime: false });
    expect(txt).toContain('Северная горловина');
    expect(txt).toContain('Стрелочный перевод №5:');
    expect(txt).toContain('1. По ПШ уширение +6 мм');
    expect(txt).toContain('3. Просадка 20 мм, закрытие');
    expect(txt).toContain('Итого выявлено замечаний: 3');
    expect(txt).toContain('• с ограничением скорости / ОДР: 1');
    expect(txt).toContain('• с закрытием: 1');
    expect(txt).not.toContain('14:22');
    expect(txt).not.toContain('ред.');
  });

  it('includes inspector profile & signature line when provided', () => {
    const txt = formatNoteAsPlainText(sampleNote, {
      includeTime: false,
      profile: {
        division: 'ПЧ-12',
        section: 'ПД-3',
        role: 'Дорожный мастер',
        fullName: 'Иванов И.И.',
      },
    });
    expect(txt).toContain('Подразделение: ПЧ-12, ПД-3');
    expect(txt).toContain('Осмотр провёл: Дорожный мастер _______________ / Иванов И.И. /');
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
});
