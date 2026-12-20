import { describe, expect, it } from 'vitest';
import { deleteWordAtCursor } from './textCursor';

describe('deleteWordAtCursor (offline dictation cursor editing)', () => {
  it('deletes the last word cleanly when cursor is at the end', () => {
    const r1 = deleteWordAtCursor('Стрелка 2 просадка 12', 21, 21);
    expect(r1).toEqual({ text: 'Стрелка 2 просадка', cursor: 18, changed: true });

    const r2 = deleteWordAtCursor(r1.text, r1.cursor, r1.cursor);
    expect(r2).toEqual({ text: 'Стрелка 2', cursor: 9, changed: true });

    const r3 = deleteWordAtCursor('Стрелка 5, уширение,', 20, 20);
    expect(r3).toEqual({ text: 'Стрелка 5', cursor: 9, changed: true });
  });

  it('deletes the word immediately to the left of a mid-sentence cursor and keeps cursor in place', () => {
    const src = 'Стрелка 2 просадка 12 мм';
    // Cursor right after "просадка" (index 18)
    const r = deleteWordAtCursor(src, 18, 18);
    expect(r.text).toBe('Стрелка 2 12 мм');
    expect(r.cursor).toBe(10); // right after "Стрелка 2 ", ready to dictate replacement
    expect(r.changed).toBe(true);
  });

  it('deletes a highlighted multi-word selection and leaves cursor at the exact spot', () => {
    const src = 'Высоты курам нова рельса просадка 12';
    // Highlight "курам нова" (indices 7..17)
    const r = deleteWordAtCursor(src, 7, 17);
    expect(r.text).toBe('Высоты рельса просадка 12');
    expect(r.cursor).toBe(7);
    expect(r.changed).toBe(true);
  });

  it('handles cursor at 0 and empty string safely', () => {
    expect(deleteWordAtCursor('', 0, 0)).toEqual({ text: '', cursor: 0, changed: false });
    expect(deleteWordAtCursor('Стрелка 2', 0, 0)).toEqual({
      text: 'Стрелка 2',
      cursor: 0,
      changed: false,
    });
  });
});
