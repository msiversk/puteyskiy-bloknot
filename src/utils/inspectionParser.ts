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
import { applyRailwayCorrection } from './railwayCorrector';
import { cleanMidSentenceCapitals } from './keyboardHygiene';
import { segmentContinuousRemarks } from './remarkSegmenter';

/** Internal pause boundary sentinel used by the parser when segments have explicit pause boundaries. */
export const PAUSE_BOUNDARY_MARKER = '\u241e';

export interface ObjectBreakdown {
  switches: number;
  tracks: number;
  crossings: number;
  isso: number;
  other: number;
}

export interface NoteSummary {
  totalRemarks: number;
  restrictionsCount: number;
  closuresCount: number;
  resolvedCount: number;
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
  /(?:^|[\s,.;:(])(?:\d{1,2}(?:\s*(?:гэ|вэ|г|в))?|ноль|один|одна|два|две|три|четыре|пять|шесть|семь|восемь|девять|десять|одиннадцать|двенадцать|тринадцать|четырнадцать|пятнадцать|шестнадцать|семнадцать|восемнадцать|девятнадцать|двадцать|тридцать(?:\s*(?:гэ|вэ|г|в))?|сорок|пятьдесят|шестьдесят|семьдесят|восемьдесят|девяносто)\s*$/i;
const SPOKEN_DECIMAL_RIGHT_RE =
  /^\s*(?:[1-9]|один|одна|два|две|три|четыре|пять|шесть|семь|восемь|девять)(?=$|[^а-яёa-z0-9])/i;

function applySpokenPunctuation(input: string): string {
  let out = input;

  // Preserve rail defect codes with dot (НТД/ЦП): "код 53 точка 1" -> "код 53.1", "код 30 гэ точка 1" -> keep for Layer 4
  out = out.replace(
    /((?:код[а-яё]*|дефект[а-яё]*|одр|д[эе]\s*эр|др|расслоени[а-яё]*)\s+(?:[а-яё]+\s+)?\d{2})\s+точка\s+([1-9])(?=$|[^а-яёa-z0-9])/gi,
    '$1.$2'
  );

  // Convert direct digit decimals ("2 запятая 5", "2 точка 5") before punctuation expansion (NOT rail defect codes!)
  out = out.replace(
    /(\d{1,2})\s+(?:запятая|точка)\s+([0-9])(?=$|[^а-яёa-z0-9])/gi,
    (_match, a: string, b: string, offset: number, full: string) => {
      const left = full.slice(Math.max(0, offset - 25), offset);
      if (/(?:код[а-яё]*|дефект[а-яё]*|одр|д[эе]\s*эр|др)\s*$/i.test(left)) {
        return `${a}.${b}`;
      }
      return `${a},${b}`;
    }
  );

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

// Non-track / equipment / clerical objects in EITHER word order: "закрыть люк", "замечание не закрыто", "закрыть на плановое окно"
const NON_TRACK_CLOSURE_OBJ =
  '(?:люк|крышк|коробк|шкаф|двер|калитк|окн[оаеу]|ворот|щит|кожух|лоток|лотк|шлагбаум|наряд|ведомост|зазор|стыков[а-яё]*\\s+зазор|кювет|водоотвод|труб[аеуы]|ж[её]лоб|видимост[а-яё]*\\s+сигнал|замечан|дефект|пункт|акт|предупрежд|книг|журнал|бланк|вопрос|проход)';

const PLANNED_WINDOW_CLOSURE_RE =
  /закры(?:ть|тие|т[оаы]?|вать)\s+(?:[а-яё0-9-]+\s+){0,3}на\s+(?:планов[а-яё]*\s+)?окн[оаеу]/i;

const NON_TRACK_CLOSURE_FORWARD_RE = new RegExp(
  `закрыт(?:ь|о|а|ы|ый|ая|ое|ые|ом|ой|ым)?\\s+(?:[а-яё]+\\s+){0,2}${NON_TRACK_CLOSURE_OBJ}`,
  'i'
);

const NON_TRACK_CLOSURE_REVERSE_RE = new RegExp(
  `${NON_TRACK_CLOSURE_OBJ}[а-яё\\s,]{0,28}(?:не\\s+)?закрыт(?:а|о|ы|ь)?(?=$|[^а-яё])`,
  'i'
);

// Adjectival "закрытый переезд" (barrier/crossing closed to cars, NOT rail closure)
const ADJECTIVAL_CLOSED_CROSSING_RE =
  /(^|[^а-яё])закрыт(?:ый|ого|ому|ым|ом)\s+переезд/i;

// Explicit rail/movement closure (always beats local non-track context in the same clause)
const EXPLICIT_TRACK_CLOSURE_RE =
  /(^|[^а-яё])(?:(?:закрыти[еяюи]|закрытием|закрыт[аоы]?|закрыть|закрывать|закрываем|закрывается)\s+(?:для\s+)?(?:[а-яё0-9-]+\s+){0,2}(?:движени|пут[ьи]|перегон|стрелк|стрелочн|съезд|тупик)|(?:движени[ея]|пут[ьи]|перегон|стрелк[ауи]|стрелочн[а-яё]+\s+перевод|съезд|тупик)\s+(?:[а-яё]+\s+){0,2}закрыт(?:о|а|ы|ь|ие)?(?=$|[^а-яё]))/i;

// Emergency railway failures & PTE bans requiring immediate track/switch closure
const EMERGENCY_CLOSURE_RE =
  /(^|[^а-яё])(?:излом\s+(?:[а-яё]+\s+){0,2}(?:рельс|остряк|крестовин|усовик|сердечник|плет[ьи]|накладк|тяг[иа])|разъединени[ея]\s+(?:[а-яё]+\s+){0,1}остряк|лопнул[аои]?\s+(?:[а-яё]+\s+){0,1}(?:рельс|плет[ьи]|стык|накладк)|разрыв\s+(?:[а-яё]+\s+){0,2}(?:стык|плет[ьи]|рельс)|(?:угроза\s+)?выброс[ау]?\s+пут[ия]|запреща(?:ется|ть)\s+эксплуатац|запрет(?:ить|им)?\s+(?:эксплуатации|движени[а-яё]*|пропуска)|движени[ея]\s+(?:запретить|прекратить|запрещено|прекращено)|прекра(?:тить|щено|щение)\s+движени|выключен(?:ие|а|о)?\s+стрелк)/i;

const GENERIC_CLOSURE_RE =
  /(^|[^а-яё])(закрыти[еяюи]|закрытием|закрыт[аоы]?|закрыть|закрывать|закрываем|закрывается)(?=$|[^а-яё])/i;

const NEGATED_CLOSURE_RE =
  /(?:закрыти[еяюи]\s+(?:[а-яё]+\s+){0,2}(?:снят|отменен)|снят[оа]?\s+(?:[а-яё]+\s+){0,2}закрыти|без\s+закрыти)/i;

const NEGATED_RESTRICTION_RE =
  /(?:ограничени[еяюи]\s+(?:[а-яё]+\s+){0,2}(?:снят|отменен)|снят[оа]?\s+(?:[а-яё]+\s+){0,2}ограничени|без\s+ограничени)/i;

const RESTRICTION_TRIGGER_RE =
  /(^|[^а-яё])(ограничени[еяюи]|ограничением|ограничений|ограничить(?:\s+до\s+\d{1,3})?|ограничен[аоы]?|огр\.?|ду-?61|(?:выдан[оа]?|выдать|действует)\s+(?:по\s+форме\s+ду-?61\s+)?предупреждени[ея]|предупреждени[ея]\s+(?:о\s+снижении|по\s+скорости|(?:на\s+|до\s+)?\d{1,3}(?!\d)(?:\s*км\/ч)?)|снижени[еяю]\s+скорост[ьи]|снизить\s+скорост|уменьш(?:ить|ение)\s+скорост|(?:выдано|выдать|установить|ввести|введено|следовать|пропуск(?:ать|а)?)\s+(?:поездов\s+)?(?:со\s+скоростью\s+)?(?:до\s+|не\s+более\s+)?\d{1,3}\s*км\/ч|скорост[ьию]\s+(?:(?:движения|поездов|по\s+стрелке|по\s+боковому\s+пути|по\s+пути)\s+)?(?:до\s+|не\s+более\s+)?\d{1,3}(?!\d)(?:\s*км\/ч)?|v\s*=\s*\d{1,3}(?!\d)(?:\s*км\/ч)?|(?:iv|4(?:-?[йя])?)\s*(?:ст\.|степен[ьи])|одр|остродефектн[а-яё]*)(?=$|[^а-яё])/i;

function splitSeverityClauses(lower: string): string[] {
  // Split into sentence/clause units so a negated/non-track phrase in clause 1
  // never suppresses an active closure or speed restriction in clause 2.
  const rawClauses = lower
    .split(/[.;!?]+|,\s*(?=(?:а\s+|но\s+|и\s+)?(?:выдан|выдать|установ|введ|закрыт|путь\s+закрыт|движен|огранич|предупрежд|снижен|следовать|пропуск|запрещ|прекра|выключ|излом|разрыв|лопнул|выброс))/)
    .map((s) => s.trim())
    .filter(Boolean);
  return rawClauses.length > 0 ? rawClauses : [lower];
}

/**
 * Determines remark severity ONLY when explicitly stated by the inspector
 * (closure, PTE ban, broken rail/joint/CWR, speed restriction, 4th degree, ОДР),
 * evaluated clause-by-clause with guards against equipment closures, installed speed, and negations.
 */
export function detectRemarkSeverity(text: string): RemarkSeverity {
  const lower = text.toLowerCase();
  const clauses = splitSeverityClauses(lower);

  // Pass 1: check closures across all clauses (highest priority for safety)
  for (const clause of clauses) {
    if (NEGATED_CLOSURE_RE.test(clause)) continue;

    if (PLANNED_WINDOW_CLOSURE_RE.test(clause)) continue;

    if (EMERGENCY_CLOSURE_RE.test(clause)) {
      return 'closure';
    }

    if (EXPLICIT_TRACK_CLOSURE_RE.test(clause)) {
      return 'closure';
    }

    if (
      !NON_TRACK_CLOSURE_FORWARD_RE.test(clause) &&
      !NON_TRACK_CLOSURE_REVERSE_RE.test(clause) &&
      !ADJECTIVAL_CLOSED_CROSSING_RE.test(clause) &&
      GENERIC_CLOSURE_RE.test(clause)
    ) {
      return 'closure';
    }
  }

  // Pass 2: check speed restrictions / ОДР / IV degree across all clauses
  for (const clause of clauses) {
    if (NEGATED_RESTRICTION_RE.test(clause)) continue;

    // Strip normal/established line speed ("при установленной скорости 80 км/ч") without lookbehind
    // so older iOS Safari (< 16.4) works cleanly.
    const withoutEstablishedSpeed = clause.replace(
      /(?:при\s+)?установленн[а-яё]*\s+скорост[ьию]\s+(?:движения\s+)?\d{1,3}\s*(?:км\/ч)?/gi,
      ' '
    );

    if (RESTRICTION_TRIGGER_RE.test(withoutEstablishedSpeed)) {
      return 'restriction';
    }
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
    /^(?:(?:охраняем[а-яё]*|неохраняем[а-яё]*|регулируем[а-яё]*|нерегулируем[а-яё]*|железнодорожн[а-яё]*|ж\.?\s*д\.?)\s+)?переезд(?=$|[^а-яё])/i.test(
      clean
    )
  ) {
    return 'crossing';
  }
  if (
    /^(?:(?:пешеходн[а-яё]+|железобетонн[а-яё]+|металлическ[а-яё]+|железнодорожн[а-яё]+|автодорожн[а-яё]+|мал[а-яё]+|больш[а-яё]+|средн[а-яё]+|разводн[а-яё]+|гофрированн[а-яё]+|водопропускн[а-яё]+|водоотводн[а-яё]+|подпорн[а-яё]+)\s+){0,2}(?:мост(?=$|[^а-яё])|путепровод|тоннел|труб[аеуы]|стенк|стен[аеу]|эстакад|галере|виадук|скотопрогон|лоток|лотк|кювет|переход|искусственн|иссо(?=$|[^а-яё]))/i.test(
      clean
    )
  ) {
    return 'isso';
  }
  if (/^(?:стрелочн[а-яё]+\s+перевод|стрелк[аеи]|сп\s*№?\d|съезд|интервал)/i.test(clean)) {
    return 'switch';
  }
  if (
    /^(?:тупик(?=$|[^а-яё])|(?:предохранительн|улавливающ|погрузочн|выгрузочн|вытяжн|ходо?в|обгонн|соединительн|деповск)[а-яё]*\s+(?:тупик|пут[ьи])|бесстыков[а-яё]*\s+пут[ьи]|плет[ьи](?=$|[^а-яё])|уравнительн[а-яё]*\s+прол[её]т|пут[ьи](?=$|[^а-яё])|\d+(?:-?(?:й|ый|ой|му|м))?\s+(?:главн|боков|при[её]мо|подъездн|станционн|сортировочн|вытяжн|ходов|обгонн|соединительн|погрузочн|деповск)?[а-яё-]*\s*пут[ьи]|(?:главн|боков|ч[её]тн|неч[её]тн|при[её]мо|подъездн|станционн|сортировочн|вытяжн|ходов|обгонн|соединительн|погрузочн|деповск)[а-яё-]*\s+пут[ьи])/i.test(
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
  let resolvedCount = 0;
  const objectBreakdown: ObjectBreakdown = {
    switches: 0,
    tracks: 0,
    crossings: 0,
    isso: 0,
    other: 0,
  };

  for (const g of groups) {
    const type = g.objectType ?? inferObjectType(g.objectName);
    for (const r of g.remarks) {
      if (!r.text.trim()) continue;
      totalRemarks += 1;
      if (r.resolved) resolvedCount += 1;
      const sev = detectRemarkSeverity(r.text);
      if (sev === 'closure') closuresCount += 1;
      else if (sev === 'restriction') restrictionsCount += 1;

      if (type === 'switch') objectBreakdown.switches += 1;
      else if (type === 'track' || type === 'haul' || type === 'km') objectBreakdown.tracks += 1;
      else if (type === 'crossing') objectBreakdown.crossings += 1;
      else if (type === 'isso') objectBreakdown.isso += 1;
      else objectBreakdown.other += 1;
    }
  }

  return { totalRemarks, restrictionsCount, closuresCount, resolvedCount, objectBreakdown };
}

/**
 * Formats a concise human-readable object breakdown line for the inspection footer.
 * Returns null if there are no categorized objects (only general remarks).
 */
export function formatObjectBreakdownLine(summary: NoteSummary): string | null {
  const { switches, tracks, crossings, isso, other } = summary.objectBreakdown;
  if (switches === 0 && tracks === 0 && crossings === 0 && isso === 0) {
    return null;
  }

  const parts: string[] = [];
  if (switches > 0) parts.push(`стрелочные переводы — ${switches}`);
  if (tracks > 0) parts.push(`путь — ${tracks}`);
  if (crossings > 0) parts.push(`переезды — ${crossings}`);
  if (isso > 0) parts.push(`ИССО — ${isso}`);
  if (other > 0) parts.push(`прочее — ${other}`);

  return `По объектам: ${parts.join(', ')}`;
}

// ============================================================================
// STAGE 4: REMARK POLISHING (UNITS, PUNCTUATION, CAPITALIZATION)
// ============================================================================

function normalizeSpeedMentions(text: string): string {
  return text.replace(
    /(ограничени(?:е|я|ю|и|ем)\s*(?:скорости)?\s*(?:до\s*)?)(\d{1,3})(?!\d)(?!\s*(?:км\/ч|км(?=$|[^а-яё])|мм|м(?=$|[^а-яё])|см|[-–—]))/gi,
    (_, prefix: string, speed: string) => {
      const hasSkorosti = /скорости/i.test(prefix);
      const trimmedPrefix = prefix.trim();
      const base = hasSkorosti
        ? trimmedPrefix
        : `${trimmedPrefix} скорости`;
      return `${base} ${speed} км/ч`;
    }
  );
}

const ABBREV_BEFORE_DOT_RE = /(?:^|\.)(?:шт|км|мм|см|м|ст|зв|огр|п\.м|ж\.д|т\.д|т\.п|руб|год|ул)$/i;

/**
 * Cleans punctuation artifacts and ensures proper sentence capitalization
 * without falsely capitalizing after railway abbreviations (шт., п.м., ст., зв., т.д.).
 * Also lowercases stray mid-sentence capitals from Apple iOS / Android Gboard dictation
 * while protecting acronyms, Roman numerals, defect codes, brands and toponyms/surnames.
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

  out = cleanMidSentenceCapitals(out, 'final');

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
    /^(?:стрелочн[а-яё]{2,3}\s+перевод[а-яё]{0,2}|стрелк[аеиу]|сп)\s*(?:№|номер)?\s*(\d+[а-яёa-z]?(?:[-\/]\d+)?)(.*)$/i,
    (_, num: string, rest: string) => `Стрелочный перевод №${num}${rest}`
  );

  // Reverse ordinal turnout header: "4-я стрелка" / "4-й стрелке" / "2-й стрелочный перевод" -> "Стрелочный перевод №4"
  name = name.replace(
    /^(\d+[а-яёa-z]?(?:[-\/]\d+)?)(?:-(?:я|ая|й|ой|ей|ю|ую|м|ом|ем|му))?\s+(?:стрелочн[а-яё]{2,3}\s+перевод[а-яё]{0,2}|стрелк[аеу])(.*)$/i,
    (_, num: string, rest: string) => `Стрелочный перевод №${num}${rest}`
  );

  // Dead-end track / тупик normalization: "3-м тупике" / "тупик 3" -> "Тупик №3"
  name = name.replace(
    /^(\d+)(?:-?(?:й|ый|ой|м|ом|му))?\s+тупик[аеу]?(.*)$/i,
    (_, num: string, rest: string) => `Тупик №${num}${rest}`
  );
  name = name.replace(
    /^((?:(?:предохранительн|улавливающ|погрузочн|выгрузочн)[а-яё]*\s+)?)тупик[аеу]?\s*(?:№|номер)?\s*(\d+)(.*)$/i,
    (_, adj: string, num: string, rest: string) => {
      const a = adj.trim();
      if (!a) return `Тупик №${num}${rest}`;
      const normAdj = a
        .replace(/^предохранительн[а-яё]*/i, 'Предохранительный')
        .replace(/^улавливающ[а-яё]*/i, 'Улавливающий')
        .replace(/^погрузочн[а-яё]*/i, 'Погрузочный')
        .replace(/^выгрузочн[а-яё]*/i, 'Выгрузочный');
      return `${normAdj} тупик №${num}${rest}`;
    }
  );

  if (/^[а-яё]/.test(name[0])) {
    name = name[0].toUpperCase() + name.slice(1);
  }
  return name;
}

const TRACK_ADJ_PATTERN =
  '(?:главн(?:ый|ому|ом|ого)|боков(?:ой|ому|ом|ого)|ч[её]тн(?:ый|ому|ом|ого)|неч[её]тн(?:ый|ому|ом|ого)|при[её]мо-?\\s*отправочн(?:ый|ому|ом|ого)|подъездн(?:ой|ому|ом|ого)|станционн(?:ый|ому|ом|ого)|сортировочн(?:ый|ому|ом|ого)|вытяжн(?:ой|ому|ом|ого)|ходо?в(?:ой|ому|ом|ого)|обгонн(?:ый|ому|ом|ого)|соединительн(?:ый|ому|ом|ого)|погрузочн(?:ый|ому|ом|ого)|выгрузочн(?:ый|ому|ом|ого)|деповск(?:ой|ий|ому|ом|ого)|бесстыков(?:ой|ому|ом|ого))';

function toNominativeTrackAdj(rawAdj: string): string {
  const a = rawAdj.toLowerCase().trim();
  if (a.startsWith('главн')) return 'главный';
  if (a.startsWith('боков')) return 'боковой';
  if (a.startsWith('неч')) return 'нечётный';
  if (a.startsWith('ч')) return 'чётный';
  if (a.startsWith('при')) return 'приёмо-отправочный';
  if (a.startsWith('подъезд')) return 'подъездной';
  if (a.startsWith('станцион')) return 'станционный';
  if (a.startsWith('сортиров')) return 'сортировочный';
  if (a.startsWith('вытяж')) return 'вытяжной';
  if (a.startsWith('ход')) return 'ходовой';
  if (a.startsWith('обгон')) return 'обгонный';
  if (a.startsWith('соедин')) return 'соединительный';
  if (a.startsWith('погруз')) return 'погрузочный';
  if (a.startsWith('выгруз')) return 'выгрузочный';
  if (a.startsWith('депов')) return 'деповской';
  if (a.startsWith('бесстык')) return 'бесстыковой';
  return a;
}

function normalizeTrackHeaderNominative(rawTrack: string): string {
  let out = rawTrack.trim();

  // Colloquial "2-му главному" / "1-му главному" without literal word "путь"
  out = out.replace(
    /^(\d+)(?:-?(?:му|ему|м|ом|ем|й|ый|ой|ий|го))?\s+главн(?:ый|ому|ом|ого)$/i,
    '$1-й главный путь'
  );

  // "2-му главному пути" / "2-м главном пути" / iPhone misheard "2-ю главный путь" -> "2-й главный путь"
  out = out.replace(
    new RegExp(`^(\\d+)(?:-?(?:му|ему|м|ом|ем|й|ый|ой|ий|го|ю|ую))?\\s+(${TRACK_ADJ_PATTERN})\\s+пут[ьи]`, 'i'),
    (_m, num: string, adj: string) => `${num}-й ${toNominativeTrackAdj(adj)} путь`
  );

  // "2-му пути" / "3-м пути" / "3-й путь" / "2 пути" -> "Путь №2" / "Путь №3"
  out = out.replace(/^(\d+)(?:-?(?:му|ему|м|ом|ем|й|ый|ой|ий))?\s+пут[ьи](?=$|[^а-яё])/i, 'Путь №$1');

  // "пути №3" / "путь 3" -> "Путь №3"
  out = out.replace(/^пут[иь]\s*(?:№|номер)?\s*(\d+)/i, 'Путь №$1');

  // Adjective + track without leading number (e.g. "вытяжном пути №1", "бесстыковой путь")
  out = out.replace(
    new RegExp(`^(${TRACK_ADJ_PATTERN})\\s+пут[ьи](.*)$`, 'i'),
    (_m, adj: string, rest: string) => {
      const nom = toNominativeTrackAdj(adj);
      const cap = nom[0].toUpperCase() + nom.slice(1);
      const cleanRest = rest.replace(/^\s*(?:№|номер)\s*(\d+)/i, ' №$1');
      return `${cap} путь${cleanRest}`;
    }
  );

  out = out.replace(/\s+на\s+(\d+\s*км)/i, ', $1');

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
  /(?:(?:на|по|в)\s+)?(?:\d+\s*км|ПК\d+|стрелочн[а-яё]{2,3}\s+перевод|стрелк[аеу]\s*(?:№|\d)|сп\s*№?\d|\d+(?:-(?:я|ая|й|ой|ей|ю|ую|м|ом|ем|му))?\s+(?:стрелочн[а-яё]{2,3}\s+перевод|стрелк[аеу])|тупик[аеу]?\s*(?:№|\d)|(?:железобетонн|металлическ|железнодорожн|автодорожн|пешеходн|водопропускн|подпорн|охраняем|неохраняем|мал|больш)[а-яё]*\s+(?:мост|путепровод|тоннел|труб|стенк|переезд)|мост[ауе]?\s+(?:на\s+)?\d|путепровод|тоннел[ьеяю]\s*(?:№|\d)|водопропускн|труб[аеу]\s+\d|переезд[ауе]?\s+(?:на\s+)?\d|пут[иь]\s*(?:№|\d)|бесстыков[а-яё]*\s+пут[ьи]|\d+(?:-?(?:й|ый|ой|ий|му|ему|м|ом|ем))?\s+(?:(?:главн|боков|при[её]мо-?\s*отправочн|подъездн|станционн|сортировочн|вытяжн|ходо?в|обгонн|соединительн|погрузочн|деповск)[а-яё-]*\s+)?пут[ьи])/i;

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

  // Pattern 1A: ИССО artificial structures & Crossings at start (supports leading adjectives, "в тоннеле", "+25" picketage, and "88 км ПК1 через реку ...")
  const issoHeadPattern =
    '(?:(?:пешеходн(?:ый|ом|ого|ому|ую)|железобетонн(?:ый|ом|ого|ая|ой|ую)|металлическ(?:ий|ом|ого|ая|ой|ую)|железнодорожн(?:ый|ом|ого|ая|ой|ую)|ж\\.?\\s*д\\.?|автодорожн(?:ый|ом|ого)|мал(?:ый|ом|ого)|больш(?:ой|ом|ого)|средн(?:ий|ем|его)|гофрированн(?:ая|ой|ую)|водопропускн(?:ая|ой|ую)|водоотводн(?:ый|ом|ого)|подпорн(?:ая|ой|ую)|охраняем(?:ый|ом|ого)|неохраняем(?:ый|ом|ого)|регулируем(?:ый|ом|ого)|нерегулируем(?:ый|ом|ого))\\s+){0,2}(?:мост[ауе]?|путепровод[ауе]?|тоннел[ьеяю]|труб[аеу]|стен(?:к[аеу]|а|е|у)|переезд[ауе]?|переход[ауе]?|эстакад[аеу]|галере[еяю]|виадук[ауе]?|лоток|лотк[аеу]|кювет[ауе]?)';
  const issoCoordPattern =
    '(?:(?:на\\s+)?\\d+\\s*км(?:\\s*ПК\\d+(?:-\\d+)?(?:\\s*\\+\\s*\\d+)?)?(?:\\s+через\\s+(?:(?:реку|р\\.|ручей|овраг|канал|дорогу|автодорогу|трассу|шоссе|улицу|путь|пути)\\s+[а-яёa-z0-9-]+|[а-яёa-z0-9-]+))?|(?:на\\s+)?ПК\\d+(?:-\\d+)?|(?:на\\s+)?№\\s*\\d+|через\\s+(?:(?:реку|р\\.|ручей|овраг|канал|дорогу|автодорогу|трассу|шоссе|улицу|путь|пути)\\s+[а-яёa-z0-9-]+|[а-яёa-z0-9-]+))';
  const issoRe = new RegExp(
    `^(?:(?:на|по|в)\\s+)?(${issoHeadPattern}\\s+${issoCoordPattern})(?:[\\s.,:;—-]+(.*))?$`,
    'i'
  );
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
      .replace(/^пешеходн(?:ом|ого|ому)\s+тоннел[ьеяю]/i, 'Пешеходный тоннель')
      .replace(/^пешеходн(?:ом|ого|ому)\s+переход[ауе]?/i, 'Пешеходный переход')
      .replace(/^подпорн(?:ой|ую)\s+стен(?:к[аеу]|е|у)/i, 'Подпорная стенка')
      .replace(/^водопропускн(?:ой|ую)\s+труб[еу]/i, 'Водопропускная труба')
      .replace(/^охраняем(?:ом|ого|ому)\s+переезд[ауе]?/i, 'Охраняемый переезд')
      .replace(/^неохраняем(?:ом|ого|ому)\s+переезд[ауе]?/i, 'Неохраняемый переезд')
      .replace(/^железнодорожн(?:ом|ого|ому)\s+переезд[ауе]?/i, 'Железнодорожный переезд')
      .replace(/^железобетонн(?:ом|ого|ому)\s+мост[ауе]?/i, 'Железобетонный мост')
      .replace(/^мост[ауе](?=$|[^а-яё])/i, 'Мост')
      .replace(/^путепровод[ауе](?=$|[^а-яё])/i, 'Путепровод')
      .replace(/^труб[еу](?=$|[^а-яё])/i, 'Труба')
      .replace(/^переезд[ауе](?=$|[^а-яё])/i, 'Переезд')
      .replace(/^тоннел[еяю](?=$|[^а-яё])/i, 'Тоннель')
      .replace(/^эстакад[еу](?=$|[^а-яё])/i, 'Эстакада')
      .replace(/^галере[ею](?=$|[^а-яё])/i, 'Галерея')
      .replace(/\s+на\s+(\d+\s*км)/i, ' $1')
      .replace(/\s*\+\s*(\d+)/g, '+$1');
    const formattedIsso = formatObjectName(cleanIsso);
    return {
      objectName: formattedIsso,
      objectType: inferObjectType(formattedIsso),
      isSection: false,
      remarkText: polishRemarkText(issoTail),
    };
  }

  // Pattern 1B: Composite coordinate BEFORE ИССО or Crossing ("На 72 км ПК3 мост подмыв...", "На 74 км ПК1 переезд...")
  const coordPlusIssoRe =
    /^(?:на\s+)?(\d+\s*км(?:\s*ПК\d+(?:-\d+)?(?:\s*\+\s*\d+)?)?)\s*,?\s*(?:(?:на|по|в)\s+)?((?:(?:пешеходн|железобетонн|металлическ|водопропускн|подпорн|охраняем|неохраняем|железнодорожн|автодорожн|мал|больш)[а-яё]*\s+)?(?:мост[ауе]?|путепровод[ауе]?|тоннел[ьеяю]|труб[аеу]|стенк[аеу]|переезд[ауе]?|эстакад[аеу]|галере[еяю]))(?:[\s.,:;—-]+(.*))?$/i;
  const mCoordIsso = trimmed.match(coordPlusIssoRe);
  if (mCoordIsso) {
    const coord = mCoordIsso[1].replace(/\s+/g, ' ').replace(/\s*\+\s*(\d+)/g, '+$1').trim();
    const cleanKind = mCoordIsso[2]
      .replace(/^мост[ауе]$/i, 'Мост')
      .replace(/^путепровод[ауе]$/i, 'Путепровод')
      .replace(/^тоннел[еяю]$/i, 'Тоннель')
      .replace(/^труб[еу]$/i, 'Труба')
      .replace(/^переезд[ауе]$/i, 'Переезд');
    const objName = formatObjectName(`${cleanKind} ${coord}`);
    return {
      objectName: objName,
      objectType: inferObjectType(objName),
      isSection: false,
      remarkText: polishRemarkText(mCoordIsso[3] || ''),
    };
  }

  // Pattern 1C: Bare railway crossing at start ("На переезде очистить желоба..." -> object "Переезд")
  const bareCrossingRe =
    /^(?:(?:на|по)\s+)?((?:(?:охраняем|неохраняем|регулируем|нерегулируем|железнодорожн)[а-яё]*\s+)?переезд[аеу]?)(?:[\s.,:;—-]+(.+))$/i;
  const mBareCross = trimmed.match(bareCrossingRe);
  if (mBareCross && !/^(?:закрыт|открыт|исправен|оборудован|находится|расположен)/i.test(mBareCross[2].trim())) {
    const cleanCross = mBareCross[1]
      .replace(/^охраняем[а-яё]*\s+переезд[аеу]?/i, 'Охраняемый переезд')
      .replace(/^неохраняем[а-яё]*\s+переезд[аеу]?/i, 'Неохраняемый переезд')
      .replace(/^железнодорожн[а-яё]*\s+переезд[аеу]?/i, 'Железнодорожный переезд')
      .replace(/^переезд[аеу]?$/i, 'Переезд');
    return {
      objectName: formatObjectName(cleanCross),
      objectType: 'crossing',
      isSection: false,
      remarkText: polishRemarkText(mBareCross[2]),
    };
  }

  // Pattern 2A: Composite address "На 142 км ПК3 стрелка 4 ..." / "На 142 км ПК3 4-я стрелка ..." -> switch with coords preserved!
  const coordPlusTurnoutRe =
    /^(?:на\s+)?(\d+\s*км(?:\s*ПК\d+(?:-\d+)?)?)\s*,?\s*(?:(?:на|по)\s+)?((?:стрелочн[а-яё]{2,3}\s+перевод[а-яё]{0,2}|стрелк[аеиу]|сп)\s*(?:№|номер)?\s*\d+[а-яёa-z]?(?:[-\/]\d+)?|\d+[а-яёa-z]?(?:[-\/]\d+)?(?:-(?:я|ая|й|ой|ей|ю|ую|м|ом|ем|му))?\s+(?:стрелочн[а-яё]{2,3}\s+перевод[а-яё]{0,2}|стрелк[аеиу]))(?:[\s.,:;—-]+(.*))?$/i;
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

  // Pattern 2B: Turnout / turnout range (supports "Стрелка 4", "СП 1/3", "4-я стрелка", "на 4-й стрелке", iOS "на стрелки 6")
  const turnoutRe =
    /^(?:(?:на|по)\s+)?((?:стрелочн[а-яё]{2,3}\s+перевод[а-яё]{0,2}|стрелк[аеиу]|сп)\s*(?:№|номер)?\s*\d+[а-яёa-z]?(?:[-\/]\d+)?(?:\s*,?\s*(?:звен[оа]|зв\.?)\s*\d+)?|\d+[а-яёa-z]?(?:[-\/]\d+)?(?:-(?:я|ая|й|ой|ей|ю|ую|м|ом|ем|му))?\s+(?:стрелочн[а-яё]{2,3}\s+перевод[а-яё]{0,2}|стрелк[аеиу])(?:\s*,?\s*(?:звен[оа]|зв\.?)\s*\d+)?)(?:[\s.,:;—-]+(.*))?$/i;
  const mTurnout = trimmed.match(turnoutRe);
  if (mTurnout) {
    return {
      objectName: formatObjectName(mTurnout[1]),
      objectType: 'switch',
      isSection: false,
      remarkText: polishRemarkText(mTurnout[2] || ''),
    };
  }

  // Pattern 2C: Composite coordinate BEFORE Track ("На 142 км ПК5 по 2-му главному пути просадка 18...")
  const coordPlusTrackRe = new RegExp(
    `^(?:на\\s+)?(\\d+\\s*км(?:\\s*ПК\\d+(?:-\\d+)?)?(?:\\s*зв\\d+)?)\\s*,?\\s*(?:по|на)\\s+(пут[иь]\\s*(?:№|номер)?\\s*\\d+|\\d+(?:-?(?:й|ый|ой|ий|му|ему|м|ом|ем|го))?\\s+(?:${TRACK_ADJ_PATTERN}\\s+)?пут[ьи]|\\d+(?:-?(?:му|ему|м|ом|ем|й|ый|ой))?\\s+главн(?:ый|ому|ом|ого)(?!\\s+пут)|${TRACK_ADJ_PATTERN}\\s+пут[ьи](?:\\s*(?:№|номер)?\\s*\\d+)?)(?:[\\s.,:;—-]+(.*))?$`,
    'i'
  );
  const mCoordTrack = trimmed.match(coordPlusTrackRe);
  if (mCoordTrack) {
    const coord = mCoordTrack[1].replace(/\s+/g, ' ').trim();
    const trackHeader = normalizeTrackHeaderNominative(mCoordTrack[2]);
    const restPart = (mCoordTrack[3] || '').trim();
    const rem = restPart ? `${coord} — ${restPart}` : coord;
    return {
      objectName: trackHeader,
      objectType: 'track',
      isSection: false,
      remarkText: polishRemarkText(rem),
    };
  }

  // Pattern 3: Crossover / Interval / Dead-end track (Тупик)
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

  // Pattern 3B: Dead-end track / Тупик ("Тупик №3", "На 3-м тупике", "Предохранительный тупик №2")
  const tupikRe =
    /^(?:(?:на|по|в)\s+)?((?:(?:предохранительн|улавливающ|погрузочн|выгрузочн)[а-яё]*\s+)?тупик[аеу]?\s*(?:№|номер)?\s*\d+|\d+(?:-?(?:й|ый|ой|м|ом|му))?\s+тупик[аеу]?)(?:[\s.,:;—-]+(.*))?$/i;
  const mTupik = trimmed.match(tupikRe);
  if (mTupik) {
    return {
      objectName: formatObjectName(mTupik[1]),
      objectType: 'track',
      isSection: false,
      remarkText: polishRemarkText(mTupik[2] || ''),
    };
  }

  // Pattern 4: Track + optional coordinates ("По 2-му главному пути 124 км ПК5 ...", "Главный путь 2020 км ПК3 ...", "Бесстыковой путь 72 км ПК6 ...")
  const trackRe = new RegExp(
    `^(?:(?:по|на)\\s+)?((?:пут[иь]\\s*(?:№|номер)?\\s*\\d+(?!\\s*(?:км|километр)|-[а-яё])|\\d+(?:-?(?:й|ый|ой|ий|му|ему|м|ом|ем|го|ю|ую))?\\s+(?:${TRACK_ADJ_PATTERN}\\s+)?пут[ьи]|${TRACK_ADJ_PATTERN}\\s+пут[ьи](?:\\s*(?:№|номер)?\\s*\\d{1,2}(?!\\d|\\s*(?:км|километр)|-[а-яё]))?))(?:\\s+(?:на\\s+)?(\\d+\\s*км(?:\\s*,?\\s*ПК\\d+(?:-\\d+)?)?(?:\\s*,?\\s*зв\\d+)?))?(?:[\\s.,:;—-]+(.*))?$`,
    'i'
  );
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

  // Pattern 4B: Colloquial "По 2-му главному ..." / "По первому главному ..." (without literal word "путь")
  const shortMainTrackRe =
    /^(?:по|на)\s+(\d+(?:-?(?:му|ему|м|ом|ем|й|ый|ой))?\s+главн(?:ому|ом|ый))(?!\s+(?:пут|направлени|ходу))(?:\s+(?:на\s+)?(\d+\s*км(?:\s*,?\s*ПК\d+(?:-\d+)?)?))?(?:[\s.,:;—-]+(.*))?$/i;
  const mShortMain = trimmed.match(shortMainTrackRe);
  if (mShortMain) {
    const trackHeader = normalizeTrackHeaderNominative(mShortMain[1]);
    const coordPart = (mShortMain[2] || '').replace(/,\s*/, ' ').trim();
    const restPart = (mShortMain[3] || '').trim();
    const rem = coordPart ? (restPart ? `${coordPart} — ${restPart}` : coordPart) : restPart;
    return {
      objectName: trackHeader,
      objectType: 'track',
      isSection: false,
      remarkText: polishRemarkText(rem),
    };
  }

  // Pattern 5: Bare track coordinates at start ("220 км ПК8 ...")
  const coordRe =
    /^(?:на\s+)?((?:\d+\s*км(?:[\s,.:;—-]+ПК\d+(?:-\d+)?(?:\s*\+\s*\d+)?)?|ПК\d+(?:-\d+)?(?:\s*\+\s*\d+)?)(?:[\s,]+(?:звен[оа]|зв\.?)\s*\d+)?)(?:[\s.,:;—-]+(.*))?$/i;
  const mCoord = trimmed.match(coordRe);
  if (mCoord) {
    const cleanCoord = mCoord[1]
      .replace(/(\d+\s*км)[\s,.:;—-]+(ПК\d+)/i, '$1 $2')
      .replace(/\s*\+\s*(\d+)/g, '+$1');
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

// Verbs/actions/defect nouns or leading coordinates right before "на стрелочном переводе N" / "по пути N" that mean do NOT split!
const DEFECT_ACTION_BEFORE_OBJ_RE =
  /(?:перешит[а-яё]*|выправ[а-яё]*|подбит[а-яё]*|рихт[а-яё]*|замен[а-яё]*|установ[а-яё]*|закреп[а-яё]*|провер[а-яё]*|очист[а-яё]*|выруб[а-яё]*|выдано|выдать|предупреждени[а-яё]*|ограничени[а-яё]*|скорост[а-яё]*|км\/ч|закрыти[а-яё]*|закрыт[а-яё]*|движени[а-яё]*|излом|разрыв|наплыв|выплеск[а-яё]*|просадк[а-яё]*|уширени[а-яё]*|сужени[а-яё]*|перекос[а-яё]*|путь|рельс[а-яё]*|шпал[а-яё]*|балласт[а-яё]*|\d+\s*км(?:\s*ПК\d+(?:-\d+)?)?(?:\s*зв\d+)?)\s*$/i;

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
      `${boundaryPattern}((?:(?:на|по|в)\\s+)?(?:(?:стрелочн[а-яё]{2,3}\\s+перевод[а-яё]{0,2}|стрелк[аеу]|сп|тупик[аеу]?|(?:(?:пешеходн|железобетонн|металлическ|железнодорожн|автодорожн|мал|больш|средн|гофрированн|водопропускн|водоотводн|подпорн|охраняем|неохраняем)[а-яё]*\\s+){0,2}(?:мост[ауе]?|путепровод[ауе]?|тоннел[ьеяю]|труб[аеу]|стен(?:к[аеу]|а|е|у)|переезд[ауе]?|переход[ауе]?|эстакад[аеу]|галере[еяю])|пут[иь])\\s*(?:(?:на\\s+)?(?:№|номер|\\d+\\s*км|\\d+)|через\\s+[а-яёa-z])|съезд[ае]?\\s+\\d+\\/\\d+|интервал[ае]?\\s+(?:стрелочных\\s+переводов\\s+|сп\\s*№?\\s*)?\\d+\\s*[-–—\\/]\\s*\\d+|\\d+[а-яёa-z]?(?:[-\\/]\\d+)?(?:-(?:я|ая|й|ой|ей|ю|ую|м|ом|ем|му))?\\s+(?:стрелочн[а-яё]{2,3}\\s+перевод[а-яё]{0,2}|стрелк[аеу]|тупик[аеу]?)|\\d+(?:-?(?:й|ый|ой|ий|му|ему|м|ом|ем|го))?\\s+(?:${TRACK_ADJ_PATTERN}\\s+)?пут[ьи]|${TRACK_ADJ_PATTERN}\\s+пут[ьи](?:\\s*(?:№|номер|\\d+\\s*км|\\d+))|\\d+\\s*км(?:\\s*ПК\\d+(?:-\\d+)?)?|ПК\\d+(?:-\\d+)?))`,
      'gi'
    ),
    '\n$1'
  );

  // 3c. Mid-utterance prepositional switches ONLY when NOT preceded by a defect action verb/noun or leading km coordinate
  // Supports iOS "на стрелки 6", "на 10-м стрелочный переводе", "на трубе ПК9", "на переезде", and trailing switch after measurement ("7 мм на стрелки 6")
  const BDP_LEFT_END_RE =
    /(?:запрет[а-яё]*\s+движени[а-яё]*|движени[а-яё]*|км\/ч|ограничени[а-яё]*|скорост[а-яё]*|предупреждени[а-яё]*|закрыти[а-яё]*|закрыт[а-яё]*|ду-?61|ду-?46|пу-?28)\s*$/i;
  const CONTINUATION_TAIL_AFTER_OBJ_RE =
    /^(?:$|[.!?]|(?:до\s+(?:устранени|конц|окончани|сняти|особого)|на\s+(?:период|время|срок)|по\s+ду-?\d+|в\s+(?:пу-?\d+|ду-?\d+)|для\s+движени|с\s+выдач|со\s+скорост))/i;

  marked = marked.replace(
    new RegExp(
      `([,\\s]+)((?:на|по|в)\\s+(?:стрелочн[а-яё]{2,3}\\s+перевод[еу]\\s*(?:№|номер)?\\s*\\d+[а-яёa-z]?(?:[-\\/]\\d+)?|стрелк[еиу]\\s*(?:№|номер)?\\s*\\d+[а-яёa-z]?(?:[-\\/]\\d+)?|\\d+[а-яёa-z]?(?:[-\\/]\\d+)?(?:-(?:й|ой|ей|м|ом|ем))?\\s+(?:стрелк[аеи]|стрелочн(?:ом|ый|ому)\\s+переводе)|пути\\s*(?:№|номер)\\s*\\d+|\\d+(?:-?(?:му|ему|м|ом|ем))\\s+(?:${TRACK_ADJ_PATTERN}\\s+)?пути|\\d+(?:-?(?:му|ему|м|ом|ем))?\\s+тупик[еу]|\\d+\\s*км(?:\\s*ПК\\d+(?:-\\d+)?)?\\s+(?:мост[ауе]?|переезд[ауе]?|труб[аеу]|путепровод[ауе]?|тоннел[ьеяю])|(?:труб[еу]|тоннел[ею])\\s+(?:№\\s*\\d+|\\d+\\s*км(?:\\s*ПК\\d+)?|ПК\\d+)|переезд[е](?=\\s+[а-яё])))`,
      'gi'
    ),
    (match, _ws: string, phrase: string, offset: number, full: string) => {
      const leftContext = full.slice(Math.max(0, offset - 45), offset).trim();
      const rightContext = full.slice(offset + match.length).trim();
      if (DEFECT_ACTION_BEFORE_OBJ_RE.test(leftContext)) {
        // If left ended with a БДП directive ("запретить движение", "40 км/ч") AND right clearly starts a NEW defect (not just "до устранения"), DO split!
        const rightWords = rightContext.split(/\s+/).filter(Boolean).length;
        const canSplitAfterBdp =
          BDP_LEFT_END_RE.test(leftContext) &&
          rightWords >= 3 &&
          !CONTINUATION_TAIL_AFTER_OBJ_RE.test(rightContext);
        if (!canSplitAfterBdp) {
          return match;
        }
      }
      // If trailing at end of utterance (no right text), only split if it's a turnout switch preceded by a completed measurement ("7 мм на стрелки 6")
      if (!rightContext || /^[.!?]+$/.test(rightContext)) {
        if (!/(?:стрелк|перевод)/i.test(phrase) || !/(?:мм|см|м|\d+)$/i.test(leftContext)) {
          return match;
        }
      }
      return `\n${phrase}`;
    }
  );

  // 3c-2. v4.0.2: Unambiguous nominative object switches mid-stream (and trailing nominative "стрелочный перевод 3"!) even WITHOUT "№" or comma
  // ("...к подушкам башмаков стрелочный перевод 12 ...", "...25 км/ч 142 км ПК8 ...", "...подтянуть рабочую тягу стрелочный перевод 3")
  const NOMINATIVE_OBJ_BLOCK_RE =
    /(?:перешит[а-яё]*|выправ[а-яё]*|подбит[а-яё]*|рихт[а-яё]*|замен[а-яё]*|установ[а-яё]*|закреп[а-яё]*|провер[а-яё]*|очист[а-яё]*|выруб[а-яё]*|\d+\s*км(?:\s*ПК\d+(?:-\d+)?)?(?:\s*зв\d+)?)\s*$/i;

  marked = marked.replace(
    new RegExp(
      `([,\\s]+)((?:стрелочный\\s+перевод\\s*(?:№\\s*)?\\d+[а-яёa-z]?(?:[-\\/]\\d+)?|СП\\s*(?:№\\s*)?\\d+[а-яёa-z]?(?:[-\\/]\\d+)?|стрелка\\s*(?:№\\s*)?\\d+[а-яёa-z]?(?:[-\\/]\\d+)?|тупик\\s*(?:№\\s*)?\\d+|(?:мост|путепровод|тоннель|труба|переезд)\\s+(?:на\\s+)?(?:\\d+\\s*км(?:\\s+ПК\\d+)?|ПК\\d+)|\\d+(?:-?(?:й|ый|ой))\\s+(?:${TRACK_ADJ_PATTERN}\\s+)путь|\\d+\\s*км\\s+ПК\\d+(?:-\\d+)?))(?=$|[.!?]|\\s+[а-яёa-z0-9])`,
      'gi'
    ),
    (match, _ws: string, phrase: string, offset: number, full: string) => {
      const leftContext = full.slice(Math.max(0, offset - 55), offset).trim();
      const rightContext = full.slice(offset + match.length).trim();
      if (!leftContext) return match;
      // Never split if preceded by a preposition or object-modifying phrase ("на стрелочный перевод", "переводной кривой СП №18")
      if (/(?:^|[\s,])(?:в|во|на|по|к|от|до|за|у|о|при|перед|через|для|осмотр[а-яё]*|проверк[а-яё]*|участк[а-яё]*|и|или)$/i.test(leftContext)) {
        return match;
      }
      if (/^СП(?=$|[^а-яёa-z0-9])/i.test(phrase) && /(?:^|[\s,])крив[а-яё]*$/i.test(leftContext)) {
        return match;
      }
      if (NOMINATIVE_OBJ_BLOCK_RE.test(leftContext)) {
        return match;
      }
      // If trailing at the very end of a chunk, only split unambiguous nominative "стрелочный перевод N" / "стрелка N" / "СП №N"
      if (!rightContext || /^[.!?]+$/.test(rightContext)) {
        if (!/^(?:стрелочный\s+перевод|стрелка|СП)/i.test(phrase)) {
          return match;
        }
      }
      // For "\d+ км ПК\d+", NEVER detach it from a preceding track/haul/bridge/crossing object header!
      if (/^\d+\s*км/i.test(phrase)) {
        const currentLineLeft = leftContext.split('\n').pop() ?? '';
        if (
          /(?:^|[\s,])(?:пут[ьи]|перегон[а-яё]*|станц[а-яё]*|мост[а-яё]*|путепровод[а-яё]*|тоннел[а-яё]*|труб[а-яё]*|переезд[а-яё]*|тупик[а-яё]*)(?:\s+№?\d+)?$/i.test(
            currentLineLeft
          ) ||
          currentLineLeft.length < 18
        ) {
          return match;
        }
      }
      return `\n${phrase}`;
    }
  );

  // 3d. Remark-break commands with expanded noun guard (including standalone "далее" and "дальше")
  marked = marked.replace(
    /(^|[.!?,;:\s]+)(?:с\s+новой\s+строки|новая\s+строка|(?:следую?щ(?:ее|ая|ий|ей|ую)|нов(?:ое|ая)|далее|дальше)\s+замечани[ея]|(?:(?:и|на)\s+)?следую?щ(?:ее|ая|ий|ей|ем))(?!\s+(?:шпал|брус|стык|рельс|опор|прол[её]т|пикет|звен|съезд|крив|метр|километр|стрелк|пут|накладк|день|недел|смен|пункт\s+плана))(?=$|[.,:;—\s])/gi,
    '\n@@REMARK@@'
  );
  marked = marked.replace(
    /(^|[.!?,;:\s]+)(?:(?:и|а)\s+)?(далее|дальше)(?!\s+(?:по\s+(?:пути(?!\s*(?:№|номер|\d))|перегону|участку|тексту|списку|направлению)|от(?=$|\s)|до(?=$|\s)|чем(?=$|\s)|не(?=$|\s)|продолжа))(?=$|[.,:;—\s])/gi,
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

    const remarkPieces = extracted.remarkText
      ? segmentContinuousRemarks(extracted.remarkText)
      : [];

    if (remarkPieces.length <= 1) {
      results.push({
        objectName: extracted.objectName,
        objectType: extracted.objectType,
        isExplicitSection: isExplicitObject || extracted.isSection,
        fullNormalizedText: polishRemarkText(cleanBody),
        remarkText: remarkPieces[0] ? polishRemarkText(remarkPieces[0]) : extracted.remarkText,
        appliedTerms: corr.appliedTerms,
      });
    } else {
      remarkPieces.forEach((piece, pieceIdx) => {
        const polished = polishRemarkText(piece);
        if (!polished) return;
        results.push({
          objectName: pieceIdx === 0 ? extracted.objectName : null,
          objectType: pieceIdx === 0 ? extracted.objectType : 'general',
          isExplicitSection: pieceIdx === 0 ? isExplicitObject || extracted.isSection : false,
          fullNormalizedText: pieceIdx === 0 ? polishRemarkText(cleanBody) : polished,
          remarkText: polished,
          appliedTerms: corr.appliedTerms,
        });
      });
    }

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

  // Track active haul (Перегон) & track (Путь) across inline ИССО bridges/culverts and km/PK remarks
  let activeHaulName: string | null = null;
  let activeTrackName: string | null = null;
  for (const g of groups) {
    const t = g.objectType ?? inferObjectType(g.objectName);
    if (t === 'haul') {
      activeHaulName = g.objectName;
      activeTrackName = null;
    } else if (t === 'station') {
      activeHaulName = null;
      activeTrackName = null;
    } else if (t === 'track') {
      activeTrackName = g.objectName;
    } else if (t === 'switch') {
      activeTrackName = null;
    }
  }

  for (const seg of segments) {
    const lastGroup = groups[groups.length - 1];
    const lastType = lastGroup ? (lastGroup.objectType ?? inferObjectType(lastGroup.objectName)) : null;

    // Update haul / track / station context
    if (seg.objectName) {
      if (seg.objectType === 'haul') {
        activeHaulName = seg.objectName;
        activeTrackName = null;
      } else if (seg.objectType === 'station') {
        activeHaulName = null;
        activeTrackName = null;
      } else if (seg.objectType === 'track') {
        activeTrackName = seg.objectName;
      } else if (seg.objectType === 'switch') {
        activeTrackName = null;
      }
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

    // Rule 2: Bare km/PK coordinates inside an active Peregon (Перегон) or active Track ("2-й главный путь")
    // - If lastGroup is already that Peregon or Track -> keep as remark inside it
    // - If we just passed an ИССО (e.g. Мост) on that Peregon -> start a new chronological continuation block of Peregon below!
    if (seg.objectType === 'km' && !seg.isExplicitSection && (activeHaulName || activeTrackName) && seg.fullNormalizedText) {
      if (lastGroup && (lastType === 'haul' || lastType === 'track')) {
        const newRemark: InspectionRemark = {
          id: generateId(),
          text: seg.fullNormalizedText,
          createdAt: now,
        };
        lastGroup.remarks.push(newRemark);
        addedRemarkIds.push(newRemark.id);
        continue;
      }

      if (activeHaulName && (lastType === 'isso' || lastType === 'crossing')) {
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

    // Rule 2.5: Consecutive pickets on the SAME kilometer ("142 км ПК3" followed by "142 км ПК5")
    // Group cleanly under "142 км" with "ПК3 — ..." / "ПК5 — ..." instead of spawning 40 separate headers!
    if (
      seg.objectType === 'km' &&
      !seg.isExplicitSection &&
      lastGroup &&
      lastType === 'km' &&
      seg.objectName &&
      seg.remarkText
    ) {
      const segKmMatch = /^(\d+\s*км)(?:\s+(ПК\d+(?:-\d+)?(?:\s+зв\d+)?))?$/i.exec(seg.objectName.trim());
      const lastKmMatch = /^(\d+\s*км)(?:\s+(ПК\d+(?:-\d+)?(?:\s+зв\d+)?))?$/i.exec(lastGroup.objectName.trim());
      if (
        segKmMatch &&
        lastKmMatch &&
        segKmMatch[1].toLowerCase() === lastKmMatch[1].toLowerCase() &&
        segKmMatch[2] &&
        segKmMatch[2].toLowerCase() !== (lastKmMatch[2] ?? '').toLowerCase()
      ) {
        if (lastKmMatch[2]) {
          const oldPk = lastKmMatch[2];
          lastGroup.objectName = lastKmMatch[1];
          lastGroup.remarks = lastGroup.remarks.map((r) =>
            r.text.trim() && !r.text.startsWith(`${oldPk}`)
              ? { ...r, text: `${oldPk} — ${r.text}` }
              : r
          );
        }
        const newRemark: InspectionRemark = {
          id: generateId(),
          text: `${segKmMatch[2]} — ${seg.remarkText}`,
          createdAt: now,
        };
        lastGroup.remarks.push(newRemark);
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

export function formatEditedTime(createdAt: number, editedAt: number): string {
  const c = new Date(createdAt);
  const e = new Date(editedAt);
  const sameDay =
    c.getFullYear() === e.getFullYear() &&
    c.getMonth() === e.getMonth() &&
    c.getDate() === e.getDate();
  const hm = formatTimeHM(editedAt);
  if (sameDay) return hm;
  const dd = String(e.getDate()).padStart(2, '0');
  const mm = String(e.getMonth() + 1).padStart(2, '0');
  return `${dd}.${mm} ${hm}`;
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
  /^(?:стрелочн[а-яё]*\s+перевод|стрелк[а-яё]*\s*(?:№|\d)|сп\s*№?\d|съезд\s+\d|интервал\s+|перегон(?=$|[\s:])|станци[яиею](?=$|[\s:])|ст\.\s|тупик\s*№?\d|пут[ьи]\s*№?\d|\d+(?:-?й)?\s+(?:(?:главн|боков|при[её]мо-?отправочн|подъездн|станционн|сортировочн|вытяжн|ходо?в|обгонн|соединительн|погрузочн|деповск)[а-яё-]*\s+)?пут[ьи]|бесстыков[а-яё]*\s+пут[ьи]|(?:(?:пешеходн|железобетонн|металлическ|железнодорожн|автодорожн|водопропускн|подпорн|охраняем|неохраняем)[а-яё]*\s+){0,2}(?:мост|путепровод|тоннел|труб|стенк|переезд|эстакад|галере|виадук)(?:\s+(?:\d|№|через))|иссо(?=$|[\s:])|\d{1,4}\s*км)/i;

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
  const allOldRemarks: InspectionRemark[] = [];
  for (const g of existingGroups) {
    for (const r of g.remarks) {
      allOldRemarks.push(r);
    }
  }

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
