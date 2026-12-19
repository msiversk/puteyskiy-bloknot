import { DictionaryRule } from '../data/railwayDictionary';
import {
  generateId,
  InspectionGroup,
  InspectionObjectType,
  InspectionRemark,
  NoteItem,
  RemarkSeverity,
  updateRemarkWithGrace,
} from '../storage/db';
import { PAUSE_BOUNDARY_MARKER } from './liveSpeech';
import { applyRailwayCorrection } from './railwayCorrector';

export interface ObjectBreakdown {
  switches: number;
  tracks: number;
  isso: number;
  other: number;
}

export interface NoteSummary {
  totalRemarks: number;
  restrictionsCount: number;
  closuresCount: number;
  objectBreakdown: ObjectBreakdown;
}

export interface ParsedSegment {
  /** Non-null when this segment switches to a new object header */
  objectName: string | null;
  /** Semantic type of the extracted object (computed under the hood) */
  objectType: InspectionObjectType;
  /** True when explicitly triggered by "объект / станция / перегон" */
  isExplicitSection?: boolean;
  /** Original normalized full text before splitting objectName */
  fullNormalizedText?: string;
  /** The remark text (may be empty if the user only named the next object) */
  remarkText: string;
  appliedTerms: string[];
}

// ============================================================================
// STAGE 1: ASR SPEECH HYGIENE & SPOKEN PUNCTUATION
// ============================================================================

const HALLUCINATION_PATTERNS: RegExp[] = [
  /субтитр[а-яё\s]*сделал[а-яёa-z0-9\s.:_-]*/gi,
  /редактор\s+субтитров[а-яёa-z0-9\s.:_-]*/gi,
  /корректор[а-яё\s]*субтитров[а-яёa-z0-9\s.:_-]*/gi,
  /продолжение\s+следует\.*/gi,
  /спасибо\s+за\s+просмотр[!\s.]*/gi,
  /подписывайтесь\s+на\s+канал[!\s.]*/gi,
  /ставьте\s+лайк[иа]?\b[!\s.]*/gi,
  /dimatorzok/gi,
  /amara\.org/gi,
  /\[(?:музыка|аплодисменты|смех|тишина|шум)\]/gi,
  /\((?:музыка|аплодисменты|смех|тишина|шум)\)/gi,
];

/**
 * Strips known ASR noise hallucinations, repeated loop phrases, and trailing clipped commands.
 */
export function cleanWhisperHallucinations(raw: string): string {
  let text = raw.trim();
  if (!text) return '';

  for (const re of HALLUCINATION_PATTERNS) {
    text = text.replace(re, ' ');
  }

  // Strip truncated trailing command like "...шпал. След" or "...просадка дальше."
  // while preserving natural Russian endings like "...и так далее", "...чуть дальше", and noun "...виден след".
  text = text.replace(
    /(^|[.!?,;:\s]+)(след\.?|следую?щ[а-яё]*|нов(?:ая|ой)\s+строк[а-яё]*|нов(?:ое|ого)\s+замечан[а-яё]*|далее|дальше)[.!?]*\s*$/i,
    (match, sep: string, word: string, offset: number, full: string) => {
      if (/^след\.?$/i.test(word)) {
        // Only strip trailing "след" when it starts a sentence (not a noun like "виден след")
        if (offset > 0 && !/[.!?]\s*$/.test(sep)) {
          return match;
        }
      }
      if (/^(?:далее|дальше)$/i.test(word)) {
        const leftContext = full.slice(Math.max(0, offset - 20), offset + sep.length).trim();
        if (/(?:^|[\s,])(?:и\s+так|так|чуть|немного|ещ[её]|не)$/i.test(leftContext)) {
          return match;
        }
      }
      return '';
    }
  );

  text = text.replace(/\s+/g, ' ').trim();

  if (!/[а-яёa-z0-9]{2,}/i.test(text)) {
    return '';
  }

  const words = text.toLowerCase().split(/\s+/);
  if (words.length >= 4 && new Set(words).size === 1) {
    return '';
  }
  if (words.length >= 6 && new Set(words).size <= 2) {
    return '';
  }

  return text;
}

const SPOKEN_DECIMAL_LEFT_RE =
  /(?:^|[\s,.;:(])(?:\d{1,2}|ноль|один|одна|два|две|три|четыре|пять|шесть|семь|восемь|девять|десять|одиннадцать|двенадцать|тринадцать|четырнадцать|пятнадцать|шестнадцать|семнадцать|восемнадцать|девятнадцать|двадцать|тридцать|сорок|пятьдесят)\s*$/i;
const SPOKEN_DECIMAL_RIGHT_RE =
  /^\s*(?:[1-9]|один|одна|два|две|три|четыре|пять|шесть|семь|восемь|девять)(?=$|[^а-яёa-z0-9])/i;

function applySpokenPunctuation(input: string): string {
  let out = input;

  // Convert direct digit decimals ("2 запятая 5", "2 точка 5") before punctuation expansion
  out = out.replace(/(\d{1,2})\s+(?:запятая|точка)\s+([0-9])(?=$|[^а-яёa-z0-9])/gi, '$1,$2');

  out = out.replace(/(^|[^а-яёa-z0-9])тире(?=$|[^а-яёa-z0-9])/gi, '$1 — ');
  out = out.replace(
    /(^|[^а-яёa-z0-9])запятая(?=$|[^а-яёa-z0-9])/gi,
    (match, p1: string, offset: number, full: string) => {
      const left = full.slice(Math.max(0, offset - 25), offset + p1.length);
      const right = full.slice(offset + match.length, offset + match.length + 20);
      if (SPOKEN_DECIMAL_LEFT_RE.test(left) && SPOKEN_DECIMAL_RIGHT_RE.test(right)) {
        return match; // Preserve for Layer 4 decimal normalizer ("два запятая пять" -> "2,5")
      }
      return `${p1}, `;
    }
  );
  out = out.replace(/(^|[^а-яёa-z0-9])двоеточие(?=$|[^а-яёa-z0-9])/gi, '$1: ');
  out = out.replace(
    /(^|[^а-яёa-z0-9])точка(?!\s+(?:промер|осмотр|измерен|контрол))(?=$|[^а-яёa-z0-9])/gi,
    (match, p1: string, offset: number, full: string) => {
      const left = full.slice(Math.max(0, offset - 25), offset + p1.length);
      const right = full.slice(offset + match.length, offset + match.length + 20);
      if (SPOKEN_DECIMAL_LEFT_RE.test(left) && SPOKEN_DECIMAL_RIGHT_RE.test(right)) {
        return match;
      }
      return `${p1}. `;
    }
  );

  return out
    .replace(/\s+([,.:;!?])/g, '$1')
    .replace(/\s+—\s+/g, ' — ')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

// ============================================================================
// SEVERITY DETECTION (EXPLICIT SPOKEN TRIGGERS ONLY + FALSE-POSITIVE GUARDS)
// ============================================================================

// Non-track objects in EITHER word order: "закрыть люк", "крышка шкафа не закрыта", "закрытый переезд"
const NON_TRACK_CLOSURE_OBJ =
  '(?:люк|крышк|коробк|шкаф|двер|калитк|окн|ворот|щит|кожух|лоток|лотк|шлагбаум|переезд|наряд|ведомост|видимост[а-яё]*\\s+сигнал)';

const NON_TRACK_CLOSURE_FORWARD_RE = new RegExp(
  `закрыт(?:ь|о|а|ы|ый|ая|ое|ые|ом|ой|ым)?\\s+(?:[а-яё]+\\s+){0,2}${NON_TRACK_CLOSURE_OBJ}`,
  'i'
);

const NON_TRACK_CLOSURE_REVERSE_RE = new RegExp(
  `${NON_TRACK_CLOSURE_OBJ}[а-яё\\s,]{0,28}(?:не\\s+)?закрыт(?:а|о|ы|ь)?(?=$|[^а-яё])`,
  'i'
);

const NEGATED_CLOSURE_RE = /(?:закрыти[еяю]\s+(?:снят|отменен)|снят[оа]?\s+закрыти|без\s+закрыти)/i;
const NEGATED_RESTRICTION_RE =
  /(?:ограничени[еяю]\s+(?:снят|отменен)|снят[оа]?\s+ограничени|без\s+ограничени)/i;

/**
 * Determines remark severity ONLY when explicitly stated by the inspector
 * (closure, speed restriction, ОДР, broken rail, broken joint), guarded against
 * household/equipment closures and negations.
 */
export function detectRemarkSeverity(text: string): RemarkSeverity {
  const lower = text.toLowerCase();

  // Explicit closure keywords (guarded against lids/hatches/cabinets/barriers/negations)
  if (
    !NEGATED_CLOSURE_RE.test(lower) &&
    !NON_TRACK_CLOSURE_FORWARD_RE.test(lower) &&
    !NON_TRACK_CLOSURE_REVERSE_RE.test(lower) &&
    /(^|[^а-яё])(закрыти[еяю]|закрыт[аоы]?|закрыть|закрывается)(?=$|[^а-яё])/i.test(lower)
  ) {
    return 'closure';
  }

  // Explicit speed restriction / ОДР / broken rail / broken joint (guarded against negations)
  if (
    !NEGATED_RESTRICTION_RE.test(lower) &&
    /(^|[^а-яё])(ограничени[еяю]|ограничить|ограничен[аоы]?|огр\.?|выдан[оа]?\s+предупреждени[ея]|выдать\s+предупреждени[ея]|предупреждени[ея]\s+(?:по\s+скорости|(?:на\s+|до\s+)?\d+\s*км\/ч)|скорость\s+(?:до|не\s+более)?\s*\d+\s*(?:км\/ч)?|выдано\s+\d+\s*км\/ч|одр|остродефектн[а-яё]*|излом\s+рельс[а-яё]*|разрыв\s+стык[а-яё]*)(?=$|[^а-яё])/i.test(
      lower
    )
  ) {
    return 'restriction';
  }

  return 'normal';
}

// ============================================================================
// SINGLE SOURCE OF TRUTH: OBJECT TYPE CLASSIFICATION & SUMMARY BREAKDOWN
// ============================================================================

export function inferObjectType(objectName: string): InspectionObjectType {
  const clean = objectName.trim();
  if (!clean) return 'general';

  if (/^станци[яиею]/i.test(clean) || /^ст\.\s/i.test(clean)) return 'station';
  if (/^перегон/i.test(clean)) return 'haul';
  if (
    /^(?:пешеходн[а-яё]+\s+мост|водопропускн[а-яё]+\s+труб|подпорн[а-яё]+\s+стен|мост(?=$|[^а-яё])|путепровод|тоннел|труб[аеуы]|переезд|искусственн|иссо(?=$|[^а-яё]))/i.test(
      clean
    )
  ) {
    return 'isso';
  }
  if (/^(?:стрелочн[а-яё]+\s+перевод|стрелк[аеи]|сп\s*№?\d|съезд|интервал)/i.test(clean)) {
    return 'switch';
  }
  if (
    /^(?:пут[ьи](?=$|[^а-яё])|\d+(?:-?(?:й|ый|ой|му|м))?\s+(?:главн|боков|при[её]мо|подъездн|станционн|сортировочн)?[а-яё-]*\s*пут[ьи]|(?:главн|боков|ч[её]тн|неч[её]тн|при[её]мо|подъездн|станционн|сортировочн)[а-яё-]*\s+пут[ьи])/i.test(
      clean
    )
  ) {
    return 'track';
  }
  if (/^(?:\d+\s*км|ПК\d)/i.test(clean)) return 'km';

  return 'general';
}

export function computeNoteSummary(groups: InspectionGroup[]): NoteSummary {
  let totalRemarks = 0;
  let restrictionsCount = 0;
  let closuresCount = 0;
  const objectBreakdown: ObjectBreakdown = {
    switches: 0,
    tracks: 0,
    isso: 0,
    other: 0,
  };

  for (const g of groups) {
    const type = g.objectType ?? inferObjectType(g.objectName);
    for (const r of g.remarks) {
      totalRemarks += 1;
      const sev = detectRemarkSeverity(r.text);
      if (sev === 'closure') closuresCount += 1;
      else if (sev === 'restriction') restrictionsCount += 1;

      if (type === 'switch') objectBreakdown.switches += 1;
      else if (type === 'track' || type === 'haul' || type === 'km') objectBreakdown.tracks += 1;
      else if (type === 'isso') objectBreakdown.isso += 1;
      else objectBreakdown.other += 1;
    }
  }

  return { totalRemarks, restrictionsCount, closuresCount, objectBreakdown };
}

/**
 * Formats a concise human-readable object breakdown line for the inspection footer.
 * Returns null if there are no categorized objects (only general remarks).
 */
export function formatObjectBreakdownLine(summary: NoteSummary): string | null {
  const { switches, tracks, isso, other } = summary.objectBreakdown;
  if (switches === 0 && tracks === 0 && isso === 0) {
    return null;
  }

  const parts: string[] = [];
  if (switches > 0) parts.push(`стрелочные переводы — ${switches}`);
  if (tracks > 0) parts.push(`путь — ${tracks}`);
  if (isso > 0) parts.push(`ИССО — ${isso}`);
  if (other > 0) parts.push(`прочее — ${other}`);

  return `По объектам: ${parts.join(', ')}`;
}

// ============================================================================
// STAGE 4: REMARK POLISHING (UNITS, PUNCTUATION, CAPITALIZATION)
// ============================================================================

function normalizeSpeedMentions(text: string): string {
  return text.replace(
    /(ограничени[ея]\s*(?:скорости)?\s*(?:до\s*)?)(\d{1,3})(?!\d)(?!\s*(?:км\/ч|км(?=$|[^а-яё])|мм|м(?=$|[^а-яё])|см|[-–—]))/gi,
    (_, prefix: string, speed: string) => {
      const hasSkorosti = /скорости/i.test(prefix);
      const isCap = /^[А-ЯЁ]/.test(prefix);
      const base = hasSkorosti
        ? prefix.trim()
        : isCap
          ? 'Ограничение скорости'
          : 'ограничение скорости';
      return `${base} ${speed} км/ч`;
    }
  );
}

const ABBREV_BEFORE_DOT_RE = /(?:^|\.)(?:шт|км|мм|см|м|ст|зв|огр|п\.м|ж\.д|т\.д|т\.п|руб|год|ул)$/i;

/**
 * Cleans punctuation artifacts and ensures proper sentence capitalization
 * without falsely capitalizing after railway abbreviations (шт., п.м., ст., зв., т.д.).
 */
export function finalizeRemarkPunctuation(input: string): string {
  let out = input
    .replace(/^[\s,.:;—-]+/, '')
    .replace(/[\s,:;—-]+$/, '')
    .replace(/\.{2,}/g, '.')
    .replace(/,\./g, '.')
    .replace(/\.,/g, ',')
    .replace(/,,+/g, ',')
    .replace(/\s+([,.;:!?])/g, '$1')
    .replace(/\s{2,}/g, ' ')
    .trim();

  if (!out) return '';

  if (/^[а-яё]/.test(out[0])) {
    out = out[0].toUpperCase() + out.slice(1);
  }

  // Capture dotted abbreviations like "п.м" or "т.д" before the trailing period
  out = out.replace(
    /([а-яёa-z0-9.]+)?([.!?])\s+([а-яё])/gi,
    (m, prevToken: string | undefined, punct: string, nextChar: string) => {
      if (punct === '.' && prevToken && ABBREV_BEFORE_DOT_RE.test(prevToken)) {
        return m;
      }
      return `${prevToken ?? ''}${punct} ${nextChar.toUpperCase()}`;
    }
  );

  return out;
}

function polishRemarkText(raw: string): string {
  return finalizeRemarkPunctuation(normalizeSpeedMentions(raw));
}

// ============================================================================
// STAGE 3: OBJECT CLASSIFICATION & EXTRACTION (ON ALREADY NORMALIZED TEXT)
// ============================================================================

function formatObjectName(raw: string): string {
  let name = raw.replace(/^[\s.,:;—-]+|[\s.,:;—-]+$/g, '').trim();
  if (!name) return '';

  name = name.replace(
    /^(?:стрелочн[а-яё]{2,3}\s+перевод[а-яё]{0,2}|стрелк[ае]|сп)\s*(?:№|номер)?\s*(\d+[а-яёa-z]?(?:-\d+)?)(.*)$/i,
    (_, num: string, rest: string) => `Стрелочный перевод №${num}${rest}`
  );

  // Reverse ordinal turnout header: "4-я стрелка" / "4-й стрелке" / "2-й стрелочный перевод" -> "Стрелочный перевод №4"
  name = name.replace(
    /^(\d+[а-яёa-z]?)(?:-(?:я|ая|й|ой|ей|ю|ую|м|ом|ем|му))?\s+(?:стрелочн[а-яё]{2,3}\s+перевод[а-яё]{0,2}|стрелк[аеу])(.*)$/i,
    (_, num: string, rest: string) => `Стрелочный перевод №${num}${rest}`
  );

  if (/^[а-яё]/.test(name[0])) {
    name = name[0].toUpperCase() + name.slice(1);
  }
  return name;
}

function normalizeTrackHeaderNominative(rawTrack: string): string {
  let out = rawTrack.trim();

  // "2-му главному пути" / "2-м главном пути" -> "2-й главный путь"
  out = out.replace(
    /^(\d+)(?:-?(?:му|ему|м|ом|ем|й|ый|ой|ий))?\s+(главн(?:ый|ому|ом)|боков(?:ой|ому|ом)|при[её]мо-отправочн(?:ый|ому|ом)|подъездн(?:ой|ому|ом)|станционн(?:ый|ому|ом))\s+пут[ьи]/i,
    (_m, num: string, adj: string) => {
      const a = adj.toLowerCase();
      const nomAdj = a.startsWith('главн')
        ? 'главный'
        : a.startsWith('боков')
          ? 'боковой'
          : a.startsWith('при')
            ? 'приёмо-отправочный'
            : a.startsWith('подъезд')
              ? 'подъездной'
              : 'станционный';
      return `${num}-й ${nomAdj} путь`;
    }
  );

  // "2-му пути" / "3-м пути" / "3-й путь" / "2 пути" -> "Путь №2" / "Путь №3"
  out = out.replace(/^(\d+)(?:-?(?:му|ему|м|ом|ем|й|ый|ой|ий))?\s+пут[ьи](?=$|[^а-яё])/i, 'Путь №$1');

  // "пути №3" / "путь 3" -> "Путь №3"
  out = out.replace(/^пут[иь]\s*(?:№|номер)?\s*(\d+)/i, 'Путь №$1');

  // Adjective + track without number
  out = out
    .replace(/^главн(?:ому|ом)\s+пути/i, 'Главный путь')
    .replace(/^боков(?:ому|ом)\s+пути/i, 'Боковой путь')
    .replace(/^ч[её]тн(?:ому|ом)\s+пути/i, 'Чётный путь')
    .replace(/^неч[её]тн(?:ому|ом)\s+пути/i, 'Нечётный путь')
    .replace(/^при[её]мо-отправочн(?:ому|ом)\s+пути/i, 'Приёмо-отправочный путь')
    .replace(/^подъездн(?:ому|ом)\s+пути/i, 'Подъездной путь')
    .replace(/^станционн(?:ому|ом)\s+пути/i, 'Станционный путь')
    .replace(/\s+на\s+(\d+\s*км)/i, ', $1');

  return formatObjectName(out);
}

const SECTION_PREDICATE_GUARD_RE =
  /^(?:закрыт|открыт|свобод|занят|проверен|требу|имеет|находит|осмотрен|работа)/i;

const SECTION_DEFECT_WORD_RE =
  /^(?:просадк|перекос|уширен|сужен|выплеск|износ|накат|наплыв|трещин|скол|излом|подмыв|размыв|замен|установ|закреп|очист|выруб|пополн|ослабл|отсутств|негодн|гнил|куст|провис|дефект|ограничен|закрыт|шаблон|зазор|уровен|болт|шпал|рельс|остряк|крестовин|брус|неприлегани|выкрашивани|рихтовк|подбивк|перешивк|выправк|шлифовк|наплавк|пучин|в\s+стык|по\s+пш)/i;

const TRACK_PREDICATE_GUARD_RE =
  /^(?:требу(?:ет|ют)|закрыт[аоы]?|открыт[аоы]?|свобод(?:ен|ны)|занят[аоы]?|име(?:ет|ют)|просаж|перекош|осмотрен[аоы]?|проверен[аоы]?|в\s+исправн)/i;

// Known child object starts that may immediately follow a Station/Haul name without punctuation
const CHILD_OBJECT_START_RE =
  /(?:(?:на|по)\s+)?(?:\d+\s*км|ПК\d+|стрелочн[а-яё]{2,3}\s+перевод|стрелк[ае]\s*(?:№|\d)|сп\s*№?\d|\d+(?:-(?:я|ая|й|ой|ей|ю|ую|м|ом|ем|му))?\s+(?:стрелочн[а-яё]{2,3}\s+перевод|стрелк[аеу])|мост[ауе]?\s+(?:на\s+)?\d|путепровод|водопропускн|труб[аеу]\s+\d|переезд[ауе]?\s+\d|пут[иь]\s*(?:№|\d)|\d+(?:-?(?:й|ый|ой|ий|му|ему|м|ом|ем))?\s+(?:главн|боков|при[её]мо|подъездн|станционн)?[а-яё-]*\s*пут[ьи])/i;

interface ExtractedObject {
  objectName: string | null;
  objectType: InspectionObjectType;
  isSection: boolean;
  remarkText: string;
  /** Optional second chained segment (e.g. "Станция Белая Калитва" + "Стрелка 4 ...") */
  chainedRemainder?: string;
}

/**
 * Extracts a leading railway or ИССО object header from an ALREADY-NORMALIZED segment.
 */
function extractLeadingObject(text: string): ExtractedObject {
  const trimmed = text.replace(/^[\s.,:;—–-]+/, '').trim();
  if (!trimmed) {
    return { objectName: null, objectType: 'general', isSection: false, remarkText: '' };
  }

  // Pattern 0: Top-level section "Станция ..." / "Перегон ..." (supports 1-2 word names & "А — Б")
  const sectionStartRe = /^(?:на\s+)?(станци[яиею]|перегон[аеу]?)(?=$|[\s.,:;—-])(.*)$/i;
  const mSecStart = trimmed.match(sectionStartRe);
  if (mSecStart) {
    const kindWord = /^станц/i.test(mSecStart[1]) ? 'Станция' : 'Перегон';
    const objType: InspectionObjectType = kindWord === 'Станция' ? 'station' : 'haul';
    const rest = (mSecStart[2] || '').trim();

    if (!rest) {
      return { objectName: kindWord, objectType: objType, isSection: true, remarkText: '' };
    }

    // Punctuation right after keyword: "Перегон. ..." or "Станция: ..."
    if (/^[.,:;—-]+/.test(rest)) {
      const afterPunct = rest.replace(/^[.,:;—-\s]+/, '');
      return {
        objectName: kindWord,
        objectType: objType,
        isSection: true,
        remarkText: polishRemarkText(afterPunct),
      };
    }

    // Guard against predicates like "Станция закрыта"
    if (SECTION_PREDICATE_GUARD_RE.test(rest)) {
      return {
        objectName: null,
        objectType: 'general',
        isSection: false,
        remarkText: polishRemarkText(trimmed),
      };
    }

    // Match 1-2 word name or "Name1 — Name2" (incl. 2-word station names like "Белая Калитва — Лихая")
    const nameMatch = rest.match(
      /^([А-ЯЁа-яёA-Za-z0-9-]+(?:\s+[А-ЯЁ][а-яё-]+)?\s*[—–-]\s*[А-ЯЁа-яёA-Za-z0-9-]+(?:\s+[А-ЯЁ][а-яё-]+)?|[А-ЯЁа-яёA-Za-z0-9-]+(?:\s+[А-ЯЁа-яёA-Za-z0-9-]+)?)(.*)$/
    );
    if (nameMatch) {
      let rawName = nameMatch[1].trim();
      let tail = (nameMatch[2] || '').trim();

      // Push 2nd word back to tail when it is a preposition, child object, number, predicate, defect word,
      // or lowercase word after a capitalized station/haul name (preserves "Белая Калитва", splits "Сиверская просадка")
      const nameWords = rawName.split(/\s+/);
      if (
        nameWords.length === 2 &&
        !rawName.includes('—') &&
        !rawName.includes('–') &&
        (/^(?:на|по|в|у|за|до|от|при)$/i.test(nameWords[1]) ||
          CHILD_OBJECT_START_RE.test(nameWords[1]) ||
          /^\d+$/.test(nameWords[1]) ||
          SECTION_PREDICATE_GUARD_RE.test(nameWords[1]) ||
          SECTION_DEFECT_WORD_RE.test(nameWords[1]) ||
          (/^[А-ЯЁ]/.test(nameWords[0]) && /^[а-яё]/.test(nameWords[1])))
      ) {
        rawName = nameWords[0];
        tail = `${nameWords[1]} ${tail}`.trim();
      }

      const fullLabel = `${kindWord} ${rawName}`;
      const cleanTail = tail.replace(/^[.,:;—-\s]+/, '').trim();

      // If tail itself starts with a child object ("на 142 км ПК3 стрелка 4..."), chain it!
      if (cleanTail && CHILD_OBJECT_START_RE.test(cleanTail)) {
        return {
          objectName: formatObjectName(fullLabel),
          objectType: objType,
          isSection: true,
          remarkText: '',
          chainedRemainder: cleanTail,
        };
      }

      return {
        objectName: formatObjectName(fullLabel),
        objectType: objType,
        isSection: true,
        remarkText: polishRemarkText(cleanTail),
      };
    }
  }

  // Pattern 1: ИССО artificial structures at start (higher priority than bare km/PK!)
  const issoRe =
    /^(?:(?:на|по)\s+)?((?:пешеходн(?:ый|ом|ого|ому)\s+мост[ауе]?|водопропускн(?:ая|ой|ую)\s+труб[аеу]|подпорн(?:ая|ой|ую)\s+стен(?:к[аеу]|а|е|у)|мост[ауе]?|путепровод[ауе]?|тоннел[ьеяю]|труб[аеу]|переезд[ауе]?)(?:\s+(?:на\s+)?(?:\d+\s*км(?:\s*ПК\d+(?:-\d+)?)?|№\s*\d+|через\s+(?:(?:реку|р\.|ручей|овраг|канал|дорогу|автодорогу|трассу|шоссе|улицу|путь|пути)\s+[а-яёa-z0-9-]+|[а-яёa-z0-9-]+))))(?:[\s.,:;—-]+(.*))?$/i;
  const mIsso = trimmed.match(issoRe);
  if (mIsso) {
    let rawIsso = mIsso[1];
    let issoTail = (mIsso[2] || '').trim();
    // If "через <Word1>" is followed by a capitalized 2nd proper noun (e.g. "через Белую Калитву"), include it!
    const nextCapMatch = issoTail.match(/^([А-ЯЁ][а-яё-]+)(?:[\s.,:;—-]+(.*))?$/);
    if (
      /через\s+/i.test(rawIsso) &&
      nextCapMatch &&
      !SECTION_DEFECT_WORD_RE.test(nextCapMatch[1]) &&
      !SECTION_PREDICATE_GUARD_RE.test(nextCapMatch[1])
    ) {
      rawIsso = `${rawIsso} ${nextCapMatch[1]}`;
      issoTail = (nextCapMatch[2] || '').trim();
    }
    const cleanIsso = rawIsso
      .replace(/^пешеходн(?:ом|ого|ому)\s+мост[ауе]?/i, 'Пешеходный мост')
      .replace(/^подпорн(?:ой|ую)\s+стен(?:к[аеу]|е|у)/i, 'Подпорная стенка')
      .replace(/^мост[ауе](?=$|[^а-яё])/i, 'Мост')
      .replace(/^путепровод[ауе](?=$|[^а-яё])/i, 'Путепровод')
      .replace(/^водопропускн(?:ой|ую)\s+труб[еу]/i, 'Водопропускная труба')
      .replace(/^труб[еу](?=$|[^а-яё])/i, 'Труба')
      .replace(/^переезд[ауе](?=$|[^а-яё])/i, 'Переезд')
      .replace(/^тоннел[еяю](?=$|[^а-яё])/i, 'Тоннель')
      .replace(/\s+на\s+(\d+\s*км)/i, ' $1');
    return {
      objectName: formatObjectName(cleanIsso),
      objectType: 'isso',
      isSection: false,
      remarkText: polishRemarkText(issoTail),
    };
  }

  // Pattern 2A: Composite address "На 142 км ПК3 стрелка 4 ..." / "На 142 км ПК3 4-я стрелка ..." -> switch with coords preserved!
  const coordPlusTurnoutRe =
    /^(?:на\s+)?(\d+\s*км(?:\s*ПК\d+(?:-\d+)?)?)\s*,?\s*(?:(?:на|по)\s+)?((?:стрелочн[а-яё]{2,3}\s+перевод[а-яё]{0,2}|стрелк[ае]|сп)\s*(?:№|номер)?\s*\d+[а-яёa-z]?(?:-\d+)?|\d+[а-яёa-z]?(?:-(?:я|ая|й|ой|ей|ю|ую|м|ом|ем|му))?\s+(?:стрелочн[а-яё]{2,3}\s+перевод[а-яё]{0,2}|стрелк[аеу]))(?:[\s.,:;—-]+(.*))?$/i;
  const mCoordTurnout = trimmed.match(coordPlusTurnoutRe);
  if (mCoordTurnout) {
    const swName = formatObjectName(mCoordTurnout[2]);
    const coord = mCoordTurnout[1].replace(/\s+/g, ' ').trim();
    return {
      objectName: `${swName} (${coord})`,
      objectType: 'switch',
      isSection: false,
      remarkText: polishRemarkText(mCoordTurnout[3] || ''),
    };
  }

  // Pattern 2B: Turnout / turnout range (both "Стрелка 4" and reverse ordinal "4-я стрелка" / "на 4-й стрелке" / "2-й стрелочный перевод")
  const turnoutRe =
    /^(?:(?:на|по)\s+)?((?:стрелочн[а-яё]{2,3}\s+перевод[а-яё]{0,2}|стрелк[ае]|сп)\s*(?:№|номер)?\s*\d+[а-яёa-z]?(?:-\d+)?(?:\s*,?\s*(?:звен[оа]|зв\.?)\s*\d+)?|\d+[а-яёa-z]?(?:-(?:я|ая|й|ой|ей|ю|ую|м|ом|ем|му))?\s+(?:стрелочн[а-яё]{2,3}\s+перевод[а-яё]{0,2}|стрелк[аеу])(?:\s*,?\s*(?:звен[оа]|зв\.?)\s*\d+)?)(?:[\s.,:;—-]+(.*))?$/i;
  const mTurnout = trimmed.match(turnoutRe);
  if (mTurnout) {
    return {
      objectName: formatObjectName(mTurnout[1]),
      objectType: 'switch',
      isSection: false,
      remarkText: polishRemarkText(mTurnout[2] || ''),
    };
  }

  // Pattern 3: Crossover / Interval: "Съезд 1/13", "Интервал СП№10-16"
  const specialObjRe =
    /^(?:на\s+)?((?:съезд[ае]?\s+\d+\/\d+|интервал[ае]?\s+(?:стрелочных\s+переводов\s+\d+\s*[-–—]\s*\d+|сп\s*№?\s*\d+\s*[-–—]\s*\d+|\d+\s*[-–—]\s*\d+|\d+\/\d+)(?:\s+зв\d+)?))(?:[\s.,:;—-]+(.*))?$/i;
  const mSpecial = trimmed.match(specialObjRe);
  if (mSpecial) {
    const normObj = mSpecial[1]
      .replace(/^интервал[ае]?\s+стрелочных\s+переводов\s*/i, 'Интервал СП№')
      .replace(/^интервал[ае]?\s+(\d+\s*[-–—]\s*\d+)/i, 'Интервал СП№$1')
      .replace(/^интервал[ае]?/i, 'Интервал')
      .replace(/^съезд[ае]?/i, 'Съезд')
      .replace(/\s*[-–—]\s*/g, '-');
    return {
      objectName: formatObjectName(normObj),
      objectType: 'switch',
      isSection: false,
      remarkText: polishRemarkText(mSpecial[2] || ''),
    };
  }

  // Pattern 4: Track + optional coordinates ("По 2-му главному пути 124 км ПК5 ...", "По 3-му пути", "На 5-м пути", "Путь 3")
  const trackRe =
    /^(?:(?:по|на)\s+)?((?:пут[иь]\s*(?:№|номер)?\s*\d+|\d+(?:-?(?:й|ый|ой|ий|му|ему|м|ом|ем|го))?\s+(?:главн(?:ый|ому|ом|ого)|при[её]мо-отправочн(?:ый|ому|ом|ого)|боков(?:ой|ому|ом|ого)|подъездн(?:ой|ому|ом|ого)|станционн(?:ый|ому|ом|ого))?\s*пут[ьи]|(?:главн(?:ый|ому|ом)|ч[её]тн(?:ый|ому|ом)|неч[её]тн(?:ый|ому|ом)|боков(?:ой|ому|ом)|при[её]мо-отправочн(?:ый|ому|ом)|подъездн(?:ой|ому|ом)|станционн(?:ый|ому|ом))\s+пут[ьи](?:\s*(?:№|номер)?\s*\d+)?))(?:\s+(?:на\s+)?(\d+\s*км(?:\s*,?\s*ПК\d+(?:-\d+)?)?))?(?:[\s.,:;—-]+(.*))?$/i;
  const mTrack = trimmed.match(trackRe);
  if (mTrack) {
    const rawTrackPart = mTrack[1];
    const coordPart = (mTrack[2] || '').replace(/,\s*/, ' ').trim();
    const restPart = (mTrack[3] || '').trim();

    // Guard: "Главный путь требует выправки" OR bare plural count "2 пути требуют выправки"
    const hasPreposition = /^(?:по|на)\s+/i.test(trimmed);
    const hasNumber = /\d/.test(rawTrackPart);
    const isBarePluralCount = !hasPreposition && /^\d+\s+пути$/i.test(rawTrackPart.trim());
    if (
      !hasPreposition &&
      !coordPart &&
      (!hasNumber || isBarePluralCount) &&
      TRACK_PREDICATE_GUARD_RE.test(restPart)
    ) {
      return {
        objectName: null,
        objectType: 'general',
        isSection: false,
        remarkText: polishRemarkText(trimmed),
      };
    }

    const trackHeader = normalizeTrackHeaderNominative(rawTrackPart);

    // Preserve backward-compatible "Главный путь, 2020 км ПК2" when there's no track number,
    // and move coords into remark prefix when track has an explicit number ("2-й главный путь" + "124 км ПК5 — ...")
    if (coordPart && hasNumber) {
      const rem = restPart ? `${coordPart} — ${restPart}` : coordPart;
      return {
        objectName: trackHeader,
        objectType: 'track',
        isSection: false,
        remarkText: polishRemarkText(rem),
      };
    }

    const combinedHeader = coordPart ? `${trackHeader}, ${coordPart}` : trackHeader;
    return {
      objectName: combinedHeader,
      objectType: 'track',
      isSection: false,
      remarkText: polishRemarkText(restPart),
    };
  }

  // Pattern 5: Bare track coordinates at start ("220 км ПК8 ...")
  const coordRe =
    /^(?:на\s+)?((?:\d+\s*км(?:[\s,.:;—-]+ПК\d+(?:-\d+)?)?|ПК\d+(?:-\d+)?)(?:[\s,]+(?:звен[оа]|зв\.?)\s*\d+)?)(?:[\s.,:;—-]+(.*))?$/i;
  const mCoord = trimmed.match(coordRe);
  if (mCoord) {
    const cleanCoord = mCoord[1].replace(/(\d+\s*км)[\s,.:;—-]+(ПК\d+)/i, '$1 $2');
    return {
      objectName: formatObjectName(cleanCoord),
      objectType: 'km',
      isSection: false,
      remarkText: polishRemarkText(mCoord[2] || ''),
    };
  }

  return {
    objectName: null,
    objectType: 'general',
    isSection: false,
    remarkText: polishRemarkText(trimmed),
  };
}

// Verbs/actions right before "на стрелочном переводе N" / "по пути N" that mean it's part of the defect, NOT a new section
const DEFECT_ACTION_BEFORE_OBJ_RE =
  /(?:перешит[а-яё]*|выправ[а-яё]*|подбит[а-яё]*|рихт[а-яё]*|замен[а-яё]*|установ[а-яё]*|закреп[а-яё]*|провер[а-яё]*|очист[а-яё]*|выруб[а-яё]*|выдано|предупреждени[а-яё]*|ограничени[а-яё]*|скорост[а-яё]*|км\/ч|закрыти[а-яё]*|движени[а-яё]*|излом|разрыв|наплыв|путь|рельс[а-яё]*|шпал[а-яё]*)\s*$/i;

/**
 * Clean 4-stage dictation pipeline:
 * Stage 1: Speech hygiene & spoken punctuation
 * Stage 2: Full railway terminology + spoken numbers normalization (BEFORE object splitting!)
 * Stage 3: Unified typed object segmentation (with predicate guards — never splits mid-clause defects)
 * Stage 4: Remark polishing (speed units, capitalization, punctuation)
 */
export function parseDictationToSegments(
  rawTranscript: string,
  rules: DictionaryRule[],
  autoCorrect = true
): ParsedSegment[] {
  // Stage 1: Clean ASR noise & spoken punctuation
  const cleaned = cleanWhisperHallucinations(rawTranscript);
  if (!cleaned) return [];
  const withPunct = applySpokenPunctuation(cleaned);

  // Stage 2: Normalize numbers & railway terminology BEFORE splitting objects
  const corr = autoCorrect
    ? applyRailwayCorrection(withPunct, rules)
    : { text: withPunct, changesCount: 0, appliedTerms: [] };

  let marked = corr.text
    .replace(/(^|[^а-яё])стрелочн(?:ая|ой|ую)\s+перевод(?=$|[^а-яё])/gi, '$1стрелочный перевод');

  // Stage 3: Segmentation on already-normalized text
  // 3a. Explicit object commands (allow punctuation like "Новый объект: Стрелка 4", guard bare "объект закрыт")
  marked = marked.replace(
    /(^|[.!?,;:\s]+)(?:новый\s+объект|новое\s+место|объект(?!\s+(?:закрыт|открыт|проверен|осмотрен|сдан|требует)))[\s.,:;—–-]+/gi,
    '\n@@OBJECT@@'
  );

  // 3b. Section/object switches after a clear sentence boundary OR a dictation pause (>= 3s)
  const boundaryPattern = `(?:[.!?]+\\s+|\\s*${PAUSE_BOUNDARY_MARKER}+\\s*)`;
  marked = marked.replace(
    new RegExp(`${boundaryPattern}((?:на\\s+)?(?:станци[яиею]|перегон[аеу]?))(?=[.,:;—\\s]|$)`, 'gi'),
    '\n$1'
  );
  marked = marked.replace(
    new RegExp(
      `${boundaryPattern}((?:на\\s+|по\\s+)?(?:(?:стрелочн[а-яё]{2,3}\\s+перевод[а-яё]{0,2}|стрелк[ае]|сп|пешеходн(?:ый|ом|ого|ому)\\s+мост[ауе]?|подпорн(?:ая|ой|ую)\\s+стен(?:к[аеу]|а|е|у)|мост[ауе]?|путепровод[ауе]?|тоннел[ьеяю]|водопропускн(?:ая|ой)\\s+труб[аеу]|труб[аеу]|переезд[ауе]?|пут[иь])\\s*(?:№|номер|\\d+\\s*км|\\d+)|съезд[ае]?\\s+\\d+\\/\\d+|интервал[ае]?\\s+(?:стрелочных\\s+переводов\\s+|сп\\s*№?\\s*)?\\d+\\s*[-–—\\/]\\s*\\d+|\\d+[а-яёa-z]?(?:-(?:я|ая|й|ой|ей|ю|ую|м|ом|ем|му))?\\s+(?:стрелочн[а-яё]{2,3}\\s+перевод[а-яё]{0,2}|стрелк[аеу])|\\d+(?:-?(?:й|ый|ой|ий|му|ему|м|ом|ем))?\\s+(?:(?:главн|боков|при[её]мо-отправочн|подъездн|станционн)[а-яё-]*\\s+)?пут[ьи]|\\d+\\s*км(?:\\s*ПК\\d+(?:-\\d+)?)?|ПК\\d+(?:-\\d+)?))`,
      'gi'
    ),
    '\n$1'
  );

  // 3c. Mid-utterance prepositional switches ONLY when NOT preceded by a defect action verb AND NOT trailing empty
  marked = marked.replace(
    /(\s+)((?:на|по)\s+(?:стрелочн[а-яё]{2,3}\s+переводе\s*(?:№|номер)?\s*\d+|\d+[а-яёa-z]?(?:-(?:й|ой|ей|м|ом|ем))?\s+(?:стрелк[ае]|стрелочном\s+переводе)|пути\s*(?:№|номер)\s*\d+|\d+(?:-?(?:му|ему|м|ом|ем))\s+(?:(?:главн|боков|при[её]мо-отправочн|подъездн|станционн)[а-яё-]*\s+)?пути))(?!\s*(?:$|[.!?]))/gi,
    (match, _ws: string, phrase: string, offset: number, full: string) => {
      const leftContext = full.slice(Math.max(0, offset - 45), offset).trim();
      if (DEFECT_ACTION_BEFORE_OBJ_RE.test(leftContext)) {
        return match;
      }
      return `\n${phrase}`;
    }
  );

  // 3d. Remark-break commands with expanded noun guard (including standalone "далее" and "дальше")
  marked = marked.replace(
    /(^|[.!?,;:\s]+)(?:с\s+новой\s+строки|новая\s+строка|(?:следую?щ(?:ее|ая|ий|ей|ую)|нов(?:ое|ая)|далее|дальше)\s+замечани[ея]|(?:(?:и|на)\s+)?следую?щ(?:ее|ая|ий|ей))(?!\s+(?:шпал|брус|стык|рельс|опор|прол[её]т|пикет|метр|километр|стрелк|пут|накладк|день|смен|пункт\s+плана))(?=$|[.,:;—\s])/gi,
    '\n@@REMARK@@'
  );
  marked = marked.replace(
    /(^|[.!?,;:\s]+)(?:(?:и|а)\s+)?(далее|дальше)(?!\s+(?:по\s+(?:пути(?!\s*(?:№|номер|\d))|перегону|участку|тексту|списку|направлению)|от(?=$|\s)|чем(?=$|\s)|не(?=$|\s)|продолжа))(?=$|[.,:;—\s])/gi,
    (match, sep: string, _word: string, offset: number, full: string) => {
      // Never split "и так далее" / "так далее" / "чуть дальше" / "не дальше" / "на 10 м дальше"
      const leftContext = full.slice(Math.max(0, offset - 25), offset + sep.length).trim();
      if (
        /(?:^|[\s,])(?:и\s+так|так|чуть|немного|ещ[её]|не)$/i.test(leftContext) ||
        /\d+\s*(?:м|метров|метра|шпал|шпалы|шагов|см|км)$/i.test(leftContext)
      ) {
        return match;
      }
      return '\n@@REMARK@@';
    }
  );

  // Strip any remaining pause markers using HORIZONTAL whitespace only (never eat \n before @@REMARK@@ / @@OBJECT@@!)
  marked = marked.replace(new RegExp(`[ \\t]*${PAUSE_BOUNDARY_MARKER}+[ \\t]*`, 'g'), ' ');

  // Defense-in-depth: ensure any internal sentinel tag ALWAYS starts on its own line
  marked = marked.replace(/([^\n])(@@(?:OBJECT|REMARK)@@)/g, '$1\n$2');

  const rawChunks = marked
    .split('\n')
    .map((c) => c.trim())
    .filter(Boolean);

  const results: ParsedSegment[] = [];

  const pushExtracted = (bodyText: string, isExplicitObject: boolean) => {
    const cleanBody = bodyText
      .replace(/@@(?:OBJECT|REMARK)@@/g, '')
      .replace(/^[\s.,:;—–-]+/, '')
      .trim();
    if (!cleanBody) return;
    const extracted = extractLeadingObject(cleanBody);

    if (isExplicitObject && !extracted.objectName) {
      const sepMatch = cleanBody.match(/^([^.:;—\n]+)(?:[.:;—]+\s*(.*))?$/);
      const objName = formatObjectName(sepMatch ? sepMatch[1] : cleanBody);
      const remText = polishRemarkText(sepMatch?.[2] || '');
      results.push({
        objectName: objName || null,
        objectType: inferObjectType(objName),
        isExplicitSection: true,
        fullNormalizedText: polishRemarkText(cleanBody),
        remarkText: remText,
        appliedTerms: corr.appliedTerms,
      });
      return;
    }

    results.push({
      objectName: extracted.objectName,
      objectType: extracted.objectType,
      isExplicitSection: isExplicitObject || extracted.isSection,
      fullNormalizedText: polishRemarkText(cleanBody),
      remarkText: extracted.remarkText,
      appliedTerms: corr.appliedTerms,
    });

    if (extracted.chainedRemainder) {
      pushExtracted(extracted.chainedRemainder, false);
    }
  };

  for (const chunk of rawChunks) {
    const isExplicitObject = chunk.startsWith('@@OBJECT@@');
    const body = chunk.replace(/@@(?:OBJECT|REMARK)@@/g, '').trim();
    pushExtracted(body, isExplicitObject);
  }

  return results;
}

export function appendSegmentsToGroups(
  existingGroups: InspectionGroup[],
  segments: ParsedSegment[],
  now = Date.now()
): {
  groups: InspectionGroup[];
  addedRemarkIds: string[];
  addedGroupIds: string[];
  activeGroupId: string | null;
} {
  const groups: InspectionGroup[] = existingGroups.map((g) => ({
    ...g,
    objectType: g.objectType ?? inferObjectType(g.objectName),
    remarks: [...g.remarks],
  }));
  const addedRemarkIds: string[] = [];
  const addedGroupIds: string[] = [];

  // Track active haul (Перегон) across inline ИССО bridges/culverts (Variant A: chronological order!)
  let activeHaulName: string | null = null;
  for (const g of groups) {
    const t = g.objectType ?? inferObjectType(g.objectName);
    if (t === 'haul') activeHaulName = g.objectName;
    else if (t === 'station') activeHaulName = null;
  }

  for (const seg of segments) {
    const lastGroup = groups[groups.length - 1];
    const lastType = lastGroup ? (lastGroup.objectType ?? inferObjectType(lastGroup.objectName)) : null;

    // Update haul/station context
    if (seg.objectName) {
      if (seg.objectType === 'haul') activeHaulName = seg.objectName;
      else if (seg.objectType === 'station') activeHaulName = null;
    }

    // Rule 1: Inside a switch (СП), "По боковому пути ..." / "По прямому пути ..." stays inside the switch!
    if (
      lastGroup &&
      lastType === 'switch' &&
      seg.objectType === 'track' &&
      !seg.isExplicitSection &&
      seg.objectName &&
      /^(?:боковой|прямой)\s+путь$/i.test(seg.objectName.trim()) &&
      seg.fullNormalizedText
    ) {
      const newRemark: InspectionRemark = {
        id: generateId(),
        text: seg.fullNormalizedText,
        createdAt: now,
      };
      lastGroup.remarks.push(newRemark);
      addedRemarkIds.push(newRemark.id);
      continue;
    }

    // Rule 2: Bare km/PK coordinates inside an active Peregon (Перегон)
    // - If lastGroup is already that Peregon -> keep as remark inside it
    // - If we just passed an ИССО (e.g. Мост) on that Peregon -> start a new chronological continuation block of Peregon below!
    if (seg.objectType === 'km' && !seg.isExplicitSection && activeHaulName && seg.fullNormalizedText) {
      if (lastGroup && lastType === 'haul') {
        const newRemark: InspectionRemark = {
          id: generateId(),
          text: seg.fullNormalizedText,
          createdAt: now,
        };
        lastGroup.remarks.push(newRemark);
        addedRemarkIds.push(newRemark.id);
        continue;
      }

      if (lastType === 'isso') {
        const continuationGroup: InspectionGroup = {
          id: generateId(),
          objectName: activeHaulName,
          objectType: 'haul',
          createdAt: now,
          remarks: [],
        };
        groups.push(continuationGroup);
        addedGroupIds.push(continuationGroup.id);

        const newRemark: InspectionRemark = {
          id: generateId(),
          text: seg.fullNormalizedText,
          createdAt: now,
        };
        continuationGroup.remarks.push(newRemark);
        addedRemarkIds.push(newRemark.id);
        continue;
      }
    }

    // Rule 3: Normal object header creation (ИССО, СП, Путь, Станция, Перегон, КМ)
    if (seg.objectName) {
      const sameAsLast =
        lastGroup &&
        lastGroup.objectName.trim().toLowerCase() === seg.objectName.trim().toLowerCase();

      if (!sameAsLast) {
        const newGroup: InspectionGroup = {
          id: generateId(),
          objectName: seg.objectName,
          objectType: seg.objectType,
          createdAt: now,
          remarks: [],
        };
        groups.push(newGroup);
        addedGroupIds.push(newGroup.id);
      }
    }

    if (seg.remarkText) {
      let targetGroup = groups[groups.length - 1];
      if (!targetGroup) {
        targetGroup = {
          id: generateId(),
          objectName: '',
          objectType: 'general',
          createdAt: now,
          remarks: [],
        };
        groups.push(targetGroup);
        addedGroupIds.push(targetGroup.id);
      }

      const newRemark: InspectionRemark = {
        id: generateId(),
        text: seg.remarkText,
        createdAt: now,
      };
      targetGroup.remarks.push(newRemark);
      addedRemarkIds.push(newRemark.id);
    }
  }

  const activeGroupId = groups.length > 0 ? groups[groups.length - 1].id : null;
  return { groups, addedRemarkIds, addedGroupIds, activeGroupId };
}

// ============================================================================
// FORMATTING & UNIFIED DOCUMENT ROUND-TRIP
// ============================================================================

export function formatTimeHM(timestamp: number): string {
  return new Date(timestamp).toLocaleTimeString('ru-RU', {
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function getNotePreviewText(note: NoteItem): string {
  const parts: string[] = [];
  for (const g of note.groups) {
    if (g.objectName) parts.push(`${g.objectName}:`);
    for (const r of g.remarks) {
      parts.push(r.text);
    }
  }
  return parts.join(' ').trim();
}

export function formatGroupsAsDocumentBody(groups: InspectionGroup[]): string {
  const lines: string[] = [];
  let index = 0;

  for (const group of groups) {
    if (group.remarks.length === 0 && !group.objectName.trim()) continue;
    if (group.objectName.trim()) {
      lines.push(`${group.objectName.trim()}:`);
    }
    for (const remark of group.remarks) {
      const cleanText = remark.text.replace(/\s*\n+\s*/g, '; ').trim();
      if (!cleanText) continue;
      index += 1;
      lines.push(`${index}. ${cleanText}`);
    }
    lines.push('');
  }

  return lines.join('\n').trim();
}

const NUMBERED_OR_BULLET_LINE_RE = /^(?:\d+[.)]\s+|[-•*—–]\s+)/;
const TRAILING_SUMMARY_LINE_RE =
  /^(?:-{3,}|—{2,}|итого\s+выявлено|по\s+объектам\s*:|•\s*с\s+(?:ограничением|закрытием)|дата\s+осмотра\s*:)/i;
// Proper Cyrillic-aware object header hint (no broken JS \w*!)
const OBJECT_HEADER_HINT_RE =
  /^(?:стрелочн[а-яё]*\s+перевод|стрелк[а-яё]*\s*(?:№|\d)|сп\s*№?\d|съезд\s+\d|интервал\s+|перегон(?=$|[\s:])|станци[яиею](?=$|[\s:])|ст\.\s|пут[ьи]\s*№?\d|\d+(?:-?й)?\s+(?:главн[а-яё]*\s+)?пут[ьи]|мост\s+(?:\d|№)|путепровод\s+(?:\d|№)|водопропускн[а-яё]*\s+труб[а-яё]*\s+(?:\d|№)|труб[а-яё]*\s+(?:\d|№)|переезд\s+(?:\d|№)|иссо(?=$|[\s:])|\d{1,4}\s*км)/i;

/**
 * Parses an edited unified document text back into structured InspectionGroup[]
 * while preserving existing timestamps, edit grace period (5 min), highlights, and objectType.
 */
export function parseDocumentBodyToGroups(
  bodyText: string,
  existingGroups: InspectionGroup[],
  now: number = Date.now()
): InspectionGroup[] {
  const rawLines = bodyText.replace(/\r\n/g, '\n').split('\n');
  const trimmedLines = rawLines.map((l) => l.trim());

  interface DraftGroup {
    objectName: string;
    remarks: string[];
  }

  const drafts: DraftGroup[] = [];

  const ensureCurrentDraft = (): DraftGroup => {
    if (drafts.length === 0) {
      drafts.push({ objectName: '', remarks: [] });
    }
    return drafts[drafts.length - 1];
  };

  for (let i = 0; i < trimmedLines.length; i += 1) {
    const line = trimmedLines[i];
    if (!line) continue;
    // Drop empty numbered placeholders like "1." or "2)" cleanly instead of saving literal "1."
    if (/^\d+[.)]\s*$/.test(line)) continue;
    if (TRAILING_SUMMARY_LINE_RE.test(line)) {
      if (/^итого\s+выявлено/i.test(line)) {
        break;
      }
      if (/^-{3,}$/.test(line)) {
        // Only treat "---" as end-of-document divider if followed by "Итого выявлено" or end-of-text
        const restNonEmpty = trimmedLines.slice(i + 1).find(Boolean) || '';
        if (!restNonEmpty || /^итого\s+выявлено/i.test(restNonEmpty)) {
          break;
        }
      }
      continue;
    }

    const isNumberedOrBullet = NUMBERED_OR_BULLET_LINE_RE.test(line);
    if (!isNumberedOrBullet) {
      const endsWithColon = line.endsWith(':') && line.length > 1;
      let nextNonEmpty = '';
      for (let j = i + 1; j < trimmedLines.length; j += 1) {
        if (trimmedLines[j]) {
          nextNonEmpty = trimmedLines[j];
          break;
        }
      }
      const nextIsNumbered = Boolean(nextNonEmpty) && NUMBERED_OR_BULLET_LINE_RE.test(nextNonEmpty);
      const looksLikeObjectHeader =
        endsWithColon ||
        (nextIsNumbered && line.length <= 90) ||
        (OBJECT_HEADER_HINT_RE.test(line) && line.length <= 75 && !line.includes(','));

      if (looksLikeObjectHeader) {
        const cleanHeader = line.replace(/:+$/, '').trim();
        drafts.push({ objectName: cleanHeader, remarks: [] });
        continue;
      }
    }

    const cleanRemark = line.replace(NUMBERED_OR_BULLET_LINE_RE, '').trim();
    if (!cleanRemark) continue;
    ensureCurrentDraft().remarks.push(cleanRemark);
  }

  const nonEmptyDrafts = drafts.filter((d) => d.objectName.length > 0 || d.remarks.length > 0);

  const usedOldGroupIds = new Set<string>();
  const usedOldRemarkIds = new Set<string>();
  const allOldRemarks: InspectionRemark[] = existingGroups.flatMap((g) => g.remarks);

  return nonEmptyDrafts.map((draft, draftIdx) => {
    const normName = draft.objectName.trim().toLowerCase();

    let matchedOldGroup = existingGroups.find(
      (g) => !usedOldGroupIds.has(g.id) && g.objectName.trim().toLowerCase() === normName
    );
    if (!matchedOldGroup && draftIdx < existingGroups.length) {
      const positional = existingGroups[draftIdx];
      if (!usedOldGroupIds.has(positional.id)) {
        matchedOldGroup = positional;
      }
    }
    if (matchedOldGroup) {
      usedOldGroupIds.add(matchedOldGroup.id);
    }

    const groupOldRemarks = matchedOldGroup ? matchedOldGroup.remarks : [];

    const resolvedRemarks: Array<InspectionRemark | null> = draft.remarks.map((text) => {
      const exactInGroup = groupOldRemarks.find(
        (r) => !usedOldRemarkIds.has(r.id) && r.text.trim() === text
      );
      if (exactInGroup) {
        usedOldRemarkIds.add(exactInGroup.id);
        return { ...exactInGroup };
      }
      const exactGlobal = allOldRemarks.find(
        (r) => !usedOldRemarkIds.has(r.id) && r.text.trim() === text
      );
      if (exactGlobal) {
        usedOldRemarkIds.add(exactGlobal.id);
        return { ...exactGlobal };
      }
      return null;
    });

    const remainingOldInGroup = groupOldRemarks.filter((r) => !usedOldRemarkIds.has(r.id));
    let remainingCursor = 0;

    const finalRemarks: InspectionRemark[] = draft.remarks.map((text, rIdx) => {
      const exact = resolvedRemarks[rIdx];
      if (exact) return exact;

      if (remainingCursor < remainingOldInGroup.length) {
        const oldRemark = remainingOldInGroup[remainingCursor];
        remainingCursor += 1;
        usedOldRemarkIds.add(oldRemark.id);
        return updateRemarkWithGrace(oldRemark, text, now);
      }

      return {
        id: generateId(),
        text,
        createdAt: now,
      };
    });

    return {
      id: matchedOldGroup ? matchedOldGroup.id : generateId(),
      objectName: draft.objectName,
      objectType: inferObjectType(draft.objectName),
      createdAt: matchedOldGroup ? matchedOldGroup.createdAt : now,
      highlighted: matchedOldGroup?.highlighted,
      remarks: finalRemarks,
    };
  });
}
