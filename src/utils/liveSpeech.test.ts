import { describe, expect, it } from 'vitest';
import { removeLastWordFromText } from './liveSpeech';

describe('removeLastWordFromText (live word-by-word deletion)', () => {
  it('removes words one by one cleanly and strips trailing punctuation', () => {
    expect(removeLastWordFromText('Закрепить лапки у дедушки')).toBe('Закрепить лапки у');
    expect(removeLastWordFromText('Закрепить лапки у')).toBe('Закрепить лапки');
    expect(removeLastWordFromText('Стрелка 5, уширение')).toBe('Стрелка 5');
    expect(removeLastWordFromText('Стрелка 5')).toBe('Стрелка');
    expect(removeLastWordFromText('Стрелка')).toBe('');
    expect(removeLastWordFromText('   ')).toBe('');
  });
});
