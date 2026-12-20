/**
 * Post-processing hygiene for native offline keyboard dictation (iPhone iOS Neural Engine & Android Gboard).
 * 100% offline, deterministic, zero regex lookbehind (Safari 13 / iOS 13+ compatible).
 */

const PROTECTED_ACRONYMS = new Set([
  'ПШ', 'ПШВ', 'ПК', 'КБ', 'ЖБР', 'ЖБ', 'АРС', 'ДО', 'ДР', 'ОДР', 'БДП',
  'ИССО', 'СЦБ', 'ЭЦ', 'КР', 'СП', 'СПК', 'ИП', 'АТ', 'АТС', 'МГТ', 'ДКР',
  'ШЧ', 'ПЧ', 'ПД', 'ПДБ', 'ПДИ', 'ЦУП', 'ЭЧК', 'ЭЧ', 'РОЧ', 'ПАШ', 'УЗП',
  'АПС', 'РДМ', 'БМП', 'НТД', 'ПТЭ', 'ИСИ', 'ИДП', 'ЛЭП', 'РЖД', 'ГОСТ',
  'КБС', 'ЗПП', 'ДСП', 'ДНЦ', 'ПЧД', 'ПЧГ', 'ПЧУ', 'ПЧЗ', 'ШН', 'ШНС',
  'ЦП', 'ПУ', 'ДУ', 'ВСП', 'КД', 'МПТ', 'ЩОМ', 'РШП', 'ДГКу',
]);

const PROTECTED_BRANDS = new Set([
  'пандрол', 'фоссло', 'авикон', 'калибр', 'глонасс', 'шпалоподбойка',
]);

const REPEATABLE_PREPS = new Set([
  'в', 'во', 'на', 'по', 'за', 'под', 'над', 'от', 'до', 'из', 'у', 'к',
  'с', 'со', 'о', 'при', 'про', 'без', 'через', 'между', 'перед',
]);

/** Real Russian words that are prefixes of valid following railway words ("под подкладками КБ"!). */
const VALID_PREFIX_WORDS = new Set([
  'под', 'над', 'при', 'про', 'без', 'для', 'раз', 'меж', 'пред', 'все', 'всё',
  'как', 'так', 'там', 'тут', 'где', 'или', 'два', 'три', 'мост', 'путь',
  'стык', 'болт', 'шаг', 'ход', 'ряд', 'код', 'тип', 'шов', 'знак', 'верх',
  'низ', 'край', 'лист', 'угол', 'брус', 'рельс', 'свет', 'снег', 'лёд', 'лед',
  'вал', 'бак', 'лом', 'щит', 'шип', 'паз', 'рог', 'нос', 'бок', 'вид', 'вес',
  'род', 'год', 'час', 'день', 'срок', 'узел', 'опор', 'свод', 'срез', 'скол',
  'износ', 'упор', 'зазор', 'накат', 'уклон', 'отвод', 'откос', 'лоток',
  'стыка', 'пути', 'шпал', 'болта', 'бруса', 'края', 'угла',
]);

const ROMAN_RE = /^(?:I|II|III|IV|V|VI|VII|VIII|IX|X)$/;
// True dotted abbreviations in Russian (SI units мм/см/м/км do NOT take a dot, so "1540 мм. Уровень" is a pause period!)
const ABBREV_BEFORE_DOT_RE = /(?:^|\.)(?:шт|ст|зв|огр|п\.м|ж\.д|т\.д|т\.п|руб|год|ул|р|им|о\.п|д|с|г|п|к|др|пр|тыс)$/i;
const PROPER_NOUN_LEFT_MARKER_RE =
  /(?:^|[\s,.;:(])(?:ст\.|станц[а-яё]*|перегон[а-яё]*|о\.п\.|разъезд[а-яё]*|через|рек[аиуе]|р\.|ул\.|им\.|пд|пдб|пди|пч|пчу|пчз|пчг|дсп|днц|шн|шнс|мастер[а-яё]*|бригадир[а-яё]*|инженер[а-яё]*|машинист[а-яё]*|начальник[а-яё]*|ответственн[а-яё]*)\s+(?:[А-ЯЁ]\.\s*){0,2}(?:[А-ЯЁ][а-яё-]+\s+)?$/i;

const KEEP_PERIOD_NEXT_RE =
  /^(?:Там\s+же|Также|Кроме\s+того|Дополнительно|Примечание|В\s+том\s+числе|При\s+этом|Однако|Ограничени[а-яё]*|Выдан[оа]?|Выдать|Действует|Предупреждени[а-яё]*|Движени[а-яё]*|Закрыт[а-яё]*|Запрещ[а-яё]*|Прекрат[а-яё]*|Записат[ья]|Записан[оа]?|Внесен[оа]?|Сообщил[а-яё]*|Передан[оа]?|Уведомл[её]н[а-яё]*|Срок\s+устранен|Ответственн[а-яё]*)(?=$|[^а-яё])/i;

const OBJECT_OR_COMMAND_START_RE =
  /^(?:(?:На|По|В)\s+)?(?:Станци[яиею]|Перегон[аеу]?|Стрелочн[а-яё]+\s+перевод|Стрелк[аеу]\s*(?:№|\d)|СП\s*№?\d|Путь\s*(?:№|\d)|Пути\s*(?:№|\d)|\d+-?(?:й|ый|ой|м|му)\s+(?:[а-яё-]+\s+)?пут|\d+\s*км|ПК\d+|Мост|Путепровод|Тоннел|Труб[аеу]|Переезд|Тупик|Съезд|Интервал|Новый\s+объект|Новое\s+место|Новая\s+строка|Следующ|Далее|Дальше)(?=$|[^а-яё])/i;

const MEASUREMENT_NEXT_COMMA_RE =
  // ONLY paired geometry measurements of the SAME track spot ("Ширина колеи 1540 мм. Уровень +20 мм" -> ", уровень +20 мм").
  // Independent new defects & action verbs ("Выкрашивание", "Понижение", "Заменить") KEEP their period boundary for remark segmentation!
  /^(?:Уровень|Ширина|Шаблон|Перекос|Просадка|Уширение|Сужение|Зазор)(?=$|[^а-яё])/;

const MEASUREMENT_NEXT_SPACE_RE =
  /^(?:Правый|Левый|Правого|Левого|Правой|Левой|По|В|Во|На|Под|За|Над|От|До|Из|При|Глубиной|Длиной|Высотой|Шириной|Степени|Степень)(?=$|[^а-яё])/;

const PAUSE_FUNCTION_OR_MODAL_NEXT_RE =
  /^(?:На|В|Во|По|За|Под|Над|От|До|Из|При|Без|И|Или|Нужно|Надо|Необходимо|Требуется)(?=$|[^а-яё])/;

const CONSERVATIVE_LOWERCASE_RE =
  /^(?:В|Во|На|По|За|Под|Над|От|До|Из|К|С|Со|У|О|При|Про|Без|Через|Между|Перед|Для|И|А|Но|Или|Не|Нужно|Надо|Необходимо|Требуется|Соединитель[а-яё]*|Мусор[а-яё]*|Уровень|Ширин[а-яё]*|Шаблон[а-яё]*|Смещени[а-яё]*|Куст[а-яё]*|Просадк[а-яё]*|Перекос[а-яё]*|Уширени[а-яё]*|Сужени[а-яё]*|Выплеск[а-яё]*|Выкрашивани[а-яё]*|Наплыв[а-яё]*|Накат[а-яё]*|Смяти[а-яё]*|Износ[а-яё]*|Зазор[а-яё]*|Провис[а-яё]*|Трещин[а-яё]*|Скол[а-яё]*|Угон[а-яё]*|Боков[а-яё]*|Вертикальн[а-яё]*|Лево[а-яё]*|Право[а-яё]*|Лев[а-яё]{2,3}|Прав[а-яё]{2,3}|Перв[а-яё]{2,3}|Втор[а-яё]{2,3}|Треть[а-яё]{1,3}|Рабоч[а-яё]{2,3}|Контрольн[а-яё]{2,3}|Основн[а-яё]{2,3}|Рамн[а-яё]{2,3}|Стыков[а-яё]{2,3}|Остряк[а-яё]*|Крестовин[а-яё]*|Усовик[а-яё]*|Сердечник[а-яё]*|Контррельс[а-яё]*|Шпал[а-яё]*|Брус[а-яё]*|Болт[а-яё]*|Шплинт[а-яё]*|Клемм[а-яё]*|Прокладк[а-яё]*|Подкладк[а-яё]*|Накладк[а-яё]*|Шайб[а-яё]*|Костыл[а-яё]*|Шуруп[а-яё]*|Тяг[а-яё]*|Ослаблен[а-яё]*|Отсутств[а-яё]*|Оборван[а-яё]*|Сломан[а-яё]*|Погнут[а-яё]*|Убрать|Установить|Закрепить|Заменить|Очистить|Вырубить|Подбить|Перешить|Выправить|Проверить|Записать|Подтянуть|Протянуть|Добить|Наплавить|Отшлифовать|Приварить|Отрегулировать|Промерить|Пополнить|Длиной|Глубиной|Высотой|Металл[а-яё]*|Рельс[а-яё]*|Коле[яиюе])$/;

function simplePhoneticPrefix(word: string): string {
  return word
    .toLowerCase()
    .replace(/[ьъ]/g, '')
    .replace(/о/g, 'а')
    .replace(/[ёеяэы]/g, 'и')
    .replace(/ю/g, 'у')
    .replace(/б/g, 'п')
    .replace(/в/g, 'ф')
    .replace(/г/g, 'к')
    .replace(/д/g, 'т')
    .replace(/ж/g, 'ш')
    .replace(/з/g, 'с');
}

function transferInitialCase(fromWord: string, toWord: string): string {
  if (!fromWord || !toWord) return toWord;
  if (/^[А-ЯЁ]/.test(fromWord[0])) {
    return toWord[0].toUpperCase() + toWord.slice(1).toLowerCase();
  }
  return toWord.toLowerCase();
}

export function isProtectedToken(token: string, leftContext: string): boolean {
  if (!token) return true;
  if (PROTECTED_ACRONYMS.has(token) || (PROTECTED_ACRONYMS.has(token.toUpperCase()) && token === token.toUpperCase() && token.length >= 2)) {
    return true;
  }
  // 2+ Cyrillic uppercase letters inside token (ПШВ, КБ-65, ЖБР-65ПШ, ПУ-2а, ИССО, БМП, РОЧ)
  // NOTE: Unknown Latin CAPS like WSOY / SV are NOT protected so cross-script repair can process them!
  if (/[А-ЯЁ].*[А-ЯЁ]/.test(token)) {
    return true;
  }
  // Legitimate Latin technical tokens (Roman numerals I..X, GPS, ISO, V)
  if (/^(?:I|II|III|IV|V|VI|VII|VIII|IX|X|GPS|ISO|PDF|TXT|DOCX)$/.test(token)) {
    return true;
  }
  // Alphanumeric designations (Р65, Н-3, М8, 30Г.1, ПК3)
  if (/\d/.test(token)) {
    return true;
  }
  // Roman numerals (I..X)
  if (ROMAN_RE.test(token)) {
    return true;
  }
  // Known railway brands
  if (PROTECTED_BRANDS.has(token.toLowerCase())) {
    return true;
  }
  // Single capital letter after сигнал/светофор (сигнал Ч, светофор Н)
  if (/^[А-ЯЁ]$/.test(token) && /(?:сигнал[а-яё]*|светофор[а-яё]*|литер[а-яё]*)\s+$/i.test(leftContext)) {
    return true;
  }
  // Proper noun (station/river/surname) immediately following a left marker
  if (PROPER_NOUN_LEFT_MARKER_RE.test(leftContext)) {
    return true;
  }
  return false;
}

/**
 * Layer 0.1: normalize non-breaking/thin spaces and Unicode minus signs produced by iOS/Android keyboards.
 */
export function normalizeKeyboardUnicode(input: string): string {
  return input
    .replace(/[\u00A0\u202F\u2009\u2007]/g, ' ')
    .replace(/\u2212(?=\s*\d)/g, '-');
}

/**
 * Layer 0.5: remove false starts, speech stutters and immediate duplicates from keyboard dictation
 * ("В ОСТ В острие остряков" -> "В острие остряков", "на на первой" -> "на первой")
 * while strictly protecting valid phrases ("под подкладками КБ", "на накладке", "Р65", initials).
 */
export function cleanKeyboardStuttersAndDuplicates(
  input: string,
  applied: Set<string>
): string {
  const parts = input.split(/([а-яёa-z0-9-]+|[^\sа-яёa-z0-9-]+|\s+)/gi).filter((p) => p.length > 0);
  if (parts.length < 3) return input;

  const isWord = (s: string) => /^[а-яёa-z0-9-]+$/i.test(s);
  const isPureCyr = (s: string) => /^[а-яё]+$/i.test(s);
  const isHorizSpace = (s: string) => /^[ \t]+$/.test(s);
  const isSpaceOrComma = (s: string) => /^[ \t]+$|^,[ \t]+$/.test(s);

  const nextWordIdx = (arr: string[], from: number): number => {
    for (let i = from; i < arr.length; i += 1) {
      if (arr[i] && isWord(arr[i])) return i;
    }
    return -1;
  };

  const gapBetween = (arr: string[], a: number, b: number): string => {
    let g = '';
    for (let i = a + 1; i < b; i += 1) g += arr[i];
    return g;
  };

  const res = [...parts];

  // Pass A: [prep] [frag] [prep] [fullWord] -> [prep] [fullWord]
  // e.g. "В ОСТ В острие остряков" -> "В острие остряков"
  for (let i = 0; i < res.length; i += 1) {
    if (!res[i] || !isPureCyr(res[i])) continue;
    const p1 = res[i];
    if (!REPEATABLE_PREPS.has(p1.toLowerCase())) continue;

    const fIdx = nextWordIdx(res, i + 1);
    if (fIdx === -1 || !isHorizSpace(gapBetween(res, i, fIdx))) continue;
    const frag = res[fIdx];
    if (!isPureCyr(frag) || frag.length < 1 || frag.length > 6) continue;

    const p2Idx = nextWordIdx(res, fIdx + 1);
    if (p2Idx === -1 || !isSpaceOrComma(gapBetween(res, fIdx, p2Idx))) continue;
    const p2 = res[p2Idx];
    if (!isPureCyr(p2) || p2.toLowerCase() !== p1.toLowerCase()) continue;

    const fullIdx = nextWordIdx(res, p2Idx + 1);
    if (fullIdx === -1 || !isHorizSpace(gapBetween(res, p2Idx, fullIdx))) continue;
    const fullWord = res[fullIdx];
    if (!isPureCyr(fullWord) || fullWord.length < frag.length + 2) continue;

    const fragLow = frag.toLowerCase();
    const fullLow = fullWord.toLowerCase();
    if (PROTECTED_ACRONYMS.has(frag) && frag !== 'ОСТ') continue;

    const exactPrefix = fullLow.startsWith(fragLow);
    const phonPrefix =
      fragLow.length >= 2 &&
      simplePhoneticPrefix(fullLow).startsWith(simplePhoneticPrefix(fragLow));

    if (exactPrefix || phonPrefix) {
      res[p2Idx] = transferInitialCase(p1, p2);
      for (let k = i; k < p2Idx; k += 1) res[k] = '';
      applied.add('чистка фальстарта');
      i = fullIdx;
    }
  }

  // Pass B: [frag] [fullWord] (no repeated prep) -> [fullWord]
  // e.g. "В ОСТ острие остряков" -> "В острие остряков", "крест крестовины" -> "крестовины"
  for (let i = 0; i < res.length; i += 1) {
    if (!res[i] || !isPureCyr(res[i])) continue;
    const frag = res[i];
    const fragLow = frag.toLowerCase();
    if (frag.length < 3 || frag.length > 6) continue;
    if (VALID_PREFIX_WORDS.has(fragLow)) continue;
    if (PROTECTED_ACRONYMS.has(frag) && frag !== 'ОСТ') continue;

    const fullIdx = nextWordIdx(res, i + 1);
    if (fullIdx === -1 || !isHorizSpace(gapBetween(res, i, fullIdx))) continue;
    const fullWord = res[fullIdx];
    if (!isPureCyr(fullWord) || fullWord.length < frag.length + 2) continue;

    const fullLow = fullWord.toLowerCase();
    if (!fullLow.startsWith(fragLow)) continue;

    const isUpperFrag = /^[А-ЯЁ]{3,5}$/.test(frag) && !/^[А-ЯЁ]+$/.test(fullWord);
    const looksTruncatedStem =
      fragLow.length >= 4 && !/[аеёиоуыэюя]$/.test(fragLow) && !VALID_PREFIX_WORDS.has(fragLow);

    if (isUpperFrag || looksTruncatedStem) {
      res[fullIdx] = transferInitialCase(frag, fullWord);
      for (let k = i; k < fullIdx; k += 1) res[k] = '';
      applied.add('чистка фальстарта');
      i = fullIdx;
    }
  }

  // Pass C: immediate bigram duplicate "[w1 w2] [w1 w2]" -> "[w1 w2]"
  for (let i = 0; i < res.length; i += 1) {
    if (!res[i] || !isPureCyr(res[i])) continue;
    const w1a = res[i];
    const i2 = nextWordIdx(res, i + 1);
    if (i2 === -1 || !isHorizSpace(gapBetween(res, i, i2))) continue;
    const w2a = res[i2];
    if (!isPureCyr(w2a)) continue;

    const i3 = nextWordIdx(res, i2 + 1);
    if (i3 === -1 || !isSpaceOrComma(gapBetween(res, i2, i3))) continue;
    const w1b = res[i3];
    if (!isPureCyr(w1b) || w1b.toLowerCase() !== w1a.toLowerCase()) continue;

    const i4 = nextWordIdx(res, i3 + 1);
    if (i4 === -1 || !isHorizSpace(gapBetween(res, i3, i4))) continue;
    const w2b = res[i4];
    if (!isPureCyr(w2b) || w2b.toLowerCase() !== w2a.toLowerCase()) continue;

    for (let k = i2 + 1; k <= i4; k += 1) res[k] = '';
    applied.add('чистка повтора');
    i = i4;
  }

  // Pass D: immediate single-word duplicate "[w] [w]" -> "[w]"
  const SPOKEN_DIGIT_WORDS = new Set([
    'ноль', 'один', 'одна', 'два', 'две', 'три', 'четыре', 'пять', 'шесть', 'семь', 'восемь', 'девять',
  ]);
  for (let i = 0; i < res.length; i += 1) {
    if (!res[i] || !isPureCyr(res[i])) continue;
    const w1 = res[i];
    const w1Low = w1.toLowerCase();
    if (w1Low === 'чуть' || w1Low === 'еле' || SPOKEN_DIGIT_WORDS.has(w1Low)) continue;

    const i2 = nextWordIdx(res, i + 1);
    if (i2 === -1) continue;
    const gap = gapBetween(res, i, i2);
    const validGap = w1.length <= 2 ? isHorizSpace(gap) : isSpaceOrComma(gap);
    if (!validGap) continue;

    const w2 = res[i2];
    if (!isPureCyr(w2) || w2.toLowerCase() !== w1Low) continue;

    // Protect initials like "В В Иванов"
    if (w1.length === 1 && /^[А-ЯЁ]$/.test(w1) && /^[А-ЯЁ]$/.test(w2)) {
      const i3 = nextWordIdx(res, i2 + 1);
      if (i3 !== -1 && /^[А-ЯЁ][а-яё]{2,}$/.test(res[i3])) continue;
    }

    for (let k = i + 1; k <= i2; k += 1) res[k] = '';
    applied.add('чистка повтора');
    i = i2;
  }

  return res.join('');
}

function isIncompleteLocativeClause(clause: string): boolean {
  const c = clause.trim();
  if (!c) return false;
  if (!/^(?:в|во|на|по|за|под|у|перед|между|около|со\s+стороны)\s+/i.test(c)) {
    return false;
  }
  // If clause already contains an action verb or defect/measurement, it's a complete thought
  if (
    /(?:замен|установ|закреп|убрат|очист|выруб|подбит|перешит|выправ|ослабл|отсутств|оборван|сломан|погнут|требу|нужно|надо|подтян|протян|добит|наплав|провер|запис)/i.test(c)
  ) {
    return false;
  }
  if (
    /\d+\s*(?:мм|см|м(?=$|[^а-яё])|шт|п\.м\.)/i.test(c) ||
    /(?:просадк|перекос|уширен|сужен|выплеск|износ|зазор|уровен|ширин|шаблон|накат|наплыв|трещин|скол|куст|провис|неприлеган|отставан|понижен|выкрашиван|смещен|смяти|седловин|угон|излом|обрыв)/i.test(c)
  ) {
    return false;
  }
  return true;
}

/**
 * Layer 5a: merges stray pause periods inserted mid-phrase by iPhone/Android keyboards
 * ("В середине переводной кривой. Ширина колеи 1540 мм. Уровень +20 мм" ->
 *  "В середине переводной кривой ширина колеи 1540 мм, уровень +20 мм")
 * while ALWAYS preserving periods before "Там же", directives, object headers and abbreviations.
 */
export function cleanKeyboardPausePeriods(input: string, applied: Set<string>): string {
  if (!input.includes('.')) return input;

  // Match prevToken + "." + spaces + nextWord (no lookbehind)
  const re = /([а-яёa-z0-9.+-]+)(\.)([ \t]+)([А-ЯЁ][а-яё-]*)/g;
  let result = '';
  let lastIndex = 0;
  let lastSentenceStart = 0;

  let m: RegExpExecArray | null;
  while ((m = re.exec(input)) !== null) {
    const matchStart = m.index;
    const prevToken = m[1];
    const nextWord = m[4];
    const nextRest = input.slice(matchStart + prevToken.length + m[2].length + m[3].length);

    // 1. Always preserve abbreviations, single-letter initials, leading item numbers
    const isInitial = /^[А-ЯЁ]$/.test(prevToken);
    const isLeadingNum = /^\d+$/.test(prevToken) && matchStart === 0;
    if (
      ABBREV_BEFORE_DOT_RE.test(prevToken) ||
      isInitial ||
      isLeadingNum ||
      KEEP_PERIOD_NEXT_RE.test(nextRest) ||
      OBJECT_OR_COMMAND_START_RE.test(nextRest)
    ) {
      lastSentenceStart = matchStart + prevToken.length + m[2].length + m[3].length;
      continue;
    }

    const leftClause = input.slice(lastSentenceStart, matchStart + prevToken.length).trim();
    const prevLow = prevToken.toLowerCase();
    const leftForNext = `${prevToken} `;
    const loweredNext = isProtectedToken(nextWord, leftForNext)
      ? nextWord
      : `${nextWord[0].toLowerCase()}${nextWord.slice(1)}`;

    let replacementSep: string | null = null;

    // Case A: period right after preposition / conjunction
    if (REPEATABLE_PREPS.has(prevLow) || /^(?:и|а|но|или|не|для)$/.test(prevLow)) {
      replacementSep = ' ';
    }
    // Case B: incomplete locative phrase ("В середине переводной кривой. Ширина колеи 1540 мм")
    else if (isIncompleteLocativeClause(leftClause)) {
      replacementSep = ' ';
    }
    // Case C: chained measurements ("Ширина колеи 1540 мм. Уровень +20 мм" / "Уровень 18 мм. Правый")
    else if (/(?:мм|см|м|шт|п\.м\.|\d|левый|правый|левой|правой)$/i.test(leftClause)) {
      if (
        MEASUREMENT_NEXT_SPACE_RE.test(nextWord) &&
        !/^(?:На\s+переводн|В\s+закрестовинн|В\s+стык|В\s+корн|В\s+острие|За\s+хвост)/i.test(nextRest)
      ) {
        replacementSep = ' ';
      } else if (
        MEASUREMENT_NEXT_COMMA_RE.test(nextWord) &&
        !/^(?:уширени|сужени|ширин)[а-яё]*\s+контррельсов/i.test(nextRest)
      ) {
        replacementSep = ', ';
      }
    }
    // Case D: stray period before function/modal word ("Смещение прокладок. Под подкладками КБ")
    else if (PAUSE_FUNCTION_OR_MODAL_NEXT_RE.test(nextWord)) {
      replacementSep = ' ';
    }

    if (replacementSep !== null) {
      result += input.slice(lastIndex, matchStart) + prevToken + replacementSep + loweredNext;
      lastIndex = re.lastIndex;
      applied.add('чистка паузы');
    } else {
      lastSentenceStart = matchStart + prevToken.length + m[2].length + m[3].length;
    }
  }

  if (lastIndex === 0) return input;
  return result + input.slice(lastIndex);
}

/**
 * Layer 5b: lowercases stray mid-sentence capitals produced by iOS/Android keyboard pauses
 * while protecting acronyms, Roman numerals, alphanumeric codes, brands, and toponyms/surnames.
 *
 * - 'conservative' (inside applyRailwayCorrection, BEFORE object extraction): only lowercases
 *   known railway/function/verb words so object titles & station names stay untouched.
 * - 'final' (inside inspectionParser.finalizeRemarkPunctuation, AFTER object extraction):
 *   lowercases any remaining unprotected mid-sentence TitleCase word (len >= 2).
 */
export function cleanMidSentenceCapitals(
  input: string,
  mode: 'conservative' | 'final',
  applied?: Set<string>
): string {
  let out = input;

  for (let pass = 0; pass < 2; pass += 1) {
    out = out.replace(
      /([а-яёa-z0-9,)\]])([ \t]+)([А-ЯЁ][а-яё]+)(?=$|[^а-яёa-z0-9-])/g,
      (match, leftChar: string, sp: string, word: string, offset: number, full: string) => {
        // Never touch words immediately after a sentence boundary or line break
        const leftContext = full.slice(Math.max(0, offset - 40), offset + leftChar.length + sp.length);
        if (/[.!?][ \t]+$/.test(leftContext)) return match;
        if (isProtectedToken(word, leftContext)) return match;

        // Protect object/command starts before inspectionParser extracts them
        if (mode === 'conservative') {
          const restFromWord = full.slice(offset + leftChar.length + sp.length);
          if (OBJECT_OR_COMMAND_START_RE.test(restFromWord)) return match;
          if (!CONSERVATIVE_LOWERCASE_RE.test(word)) return match;
        }

        const lowered = `${word[0].toLowerCase()}${word.slice(1)}`;
        applied?.add('регистр');
        return `${leftChar}${sp}${lowered}`;
      }
    );
  }

  return out;
}
