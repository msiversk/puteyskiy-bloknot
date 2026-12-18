import { DictionaryRule } from '../data/railwayDictionary';
import {
  generateId,
  InspectionGroup,
  InspectionRemark,
  NoteItem,
  RemarkSeverity,
  updateRemarkWithGrace,
} from '../storage/db';
import { applyRailwayCorrection } from './railwayCorrector';

export interface NoteSummary {
  totalRemarks: number;
  restrictionsCount: number;
  closuresCount: number;
}

export interface ParsedSegment {
  /** Non-null when this segment switches to a new object header */
  objectName: string | null;
  /** True when explicitly triggered by "объект / станция / перегон" */
  isExplicitSection?: boolean;
  /** Original normalized full text before splitting objectName */
  fullNormalizedText?: string;
  /** The remark text (may be empty if the user only named the next object) */
  remarkText: string;
  appliedTerms: string[];
}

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
 * Strips known Whisper noise hallucinations, repeated loop phrases, and trailing clipped commands.
 */
export function cleanWhisperHallucinations(raw: string): string {
  let text = raw.trim();
  if (!text) return '';

  for (const re of HALLUCINATION_PATTERNS) {
    text = text.replace(re, ' ');
  }

  // Strip truncated trailing command like "...шпал. След"
  text = text.replace(
    /(?:^|[.!?,;:\s]+)(?:след\.?|следую?щ[а-яё]*|нов(?:ая|ой)\s+строк[а-яё]*|нов(?:ое|ого)\s+замечан[а-яё]*|далее)\s*$/i,
    ''
  );

  text = text.replace(/\s+/g, ' ').trim();

  if (!/[а-яёa-z0-9]{2,}/i.test(text)) {
    return '';
  }

  const words = text.toLowerCase().split(/\s+/);
  // Single word repeated 4+ times
  if (words.length >= 4 && new Set(words).size === 1) {
    return '';
  }
  // 2-word loop hallucination ("и так и так и так")
  if (words.length >= 6 && new Set(words).size <= 2) {
    return '';
  }

  return text;
}

// False-positive closure guard: "закрыть люк/крышку/коробку/дверь/шкаф" is NOT a track closure
const NON_TRACK_CLOSURE_RE =
  /закрыт(?:ь|о|а|ы)?\s+(?:люк|крышк|коробк|шкаф|двер|калитк|окн|ворот|щит|кожух|лоток)/i;

/**
 * Determines remark severity from text.
 * Closure takes priority over speed restriction / critical safety defects (ОДР, излом, разрыв стыка).
 */
export function detectRemarkSeverity(text: string): RemarkSeverity {
  const lower = text.toLowerCase();

  // Closure keywords (guarded against closing lids/hatches/doors)
  if (
    !NON_TRACK_CLOSURE_RE.test(lower) &&
    /(^|[^а-яё])(закрыти[еяю]|закрыт[аоы]?|закрыть|закрывается)(?=$|[^а-яё])/i.test(lower)
  ) {
    return 'closure';
  }

  // Speed restriction & urgent traffic-safety defects (ОДР, излом, разрыв стыка, предупреждение)
  if (
    /(^|[^а-яё])(ограничени[еяю]|ограничить|ограничен[аоы]?|огр\.?|выдано\s+предупреждени[ея]|предупреждени[ея]\s+по\s+скорости|скорость\s+(?:до|не\s+более)?\s*\d+\s*(?:км\/ч)?|выдано\s+\d+\s*км\/ч|одр|излом\s+рельс[а-яё]*|разрыв\s+стык[а-яё]*)(?=$|[^а-яё])/i.test(
      lower
    )
  ) {
    return 'restriction';
  }

  return 'normal';
}

export function computeNoteSummary(groups: InspectionGroup[]): NoteSummary {
  let totalRemarks = 0;
  let restrictionsCount = 0;
  let closuresCount = 0;

  for (const g of groups) {
    for (const r of g.remarks) {
      totalRemarks += 1;
      const sev = detectRemarkSeverity(r.text);
      if (sev === 'closure') closuresCount += 1;
      else if (sev === 'restriction') restrictionsCount += 1;
    }
  }

  return { totalRemarks, restrictionsCount, closuresCount };
}

function normalizeSpeedMentions(text: string): string {
  return text.replace(
    /(ограничени[ея]\s*(?:скорости)?\s*(?:до\s*)?)(\d{1,3})(?!\s*(?:км\/ч|мм|м\b|см))/gi,
    (_, prefix: string, speed: string) => {
      const hasSkorosti = /скорости/i.test(prefix);
      return `${hasSkorosti ? prefix.trim() : 'ограничение скорости'} ${speed} км/ч`;
    }
  );
}

function applySpokenPunctuation(input: string): string {
  let out = input;

  out = out.replace(/(^|[^а-яёa-z0-9])тире(?=$|[^а-яёa-z0-9])/gi, '$1 — ');
  out = out.replace(/(^|[^а-яёa-z0-9])запятая(?=$|[^а-яёa-z0-9])/gi, '$1, ');
  out = out.replace(/(^|[^а-яёa-z0-9])двоеточие(?=$|[^а-яёa-z0-9])/gi, '$1: ');
  out = out.replace(
    /(^|[^а-яёa-z0-9])точка(?!\s+(?:промер|осмотр|измерен|контрол))(?=$|[^а-яёa-z0-9])/gi,
    '$1. '
  );

  return out
    .replace(/\s+([,.:;!?])/g, '$1')
    .replace(/\s+—\s+/g, ' — ')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

const ABBREV_BEFORE_DOT_RE = /(?:шт|км|мм|см|м|ст|зв|огр|п\.м|ж\.д|т\.д|т\.п|руб|год|ул)$/i;

/**
 * Cleans punctuation artifacts and ensures proper sentence capitalization
 * without falsely capitalizing after railway abbreviations (шт., п.м., ст., зв.).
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

  // Capitalize first letter
  if (/^[а-яё]/.test(out[0])) {
    out = out[0].toUpperCase() + out.slice(1);
  }

  // Capitalize after sentence-ending punctuation unless preceded by a short abbreviation
  out = out.replace(/([а-яёa-z0-9]+)?([.!?])\s+([а-яё])/gi, (m, prevWord: string | undefined, punct: string, nextChar: string) => {
    if (punct === '.' && prevWord && ABBREV_BEFORE_DOT_RE.test(prevWord)) {
      return m;
    }
    return `${prevWord ?? ''}${punct} ${nextChar.toUpperCase()}`;
  });

  return out;
}

function formatObjectName(raw: string): string {
  let name = raw.replace(/^[\s.,:;—-]+|[\s.,:;—-]+$/g, '').trim();
  if (!name) return '';

  name = name.replace(
    /^(?:стрелочн[а-яё]{2,3}\s+перевод[а-яё]{0,2}|стрелк[ае]|сп)\s*(?:№|номер)?\s*(\d+[а-яёa-z]?(?:-\d+)?)(.*)$/i,
    (_, num: string, rest: string) => `Стрелочный перевод №${num}${rest}`
  );

  if (/^[а-яё]/.test(name[0])) {
    name = name[0].toUpperCase() + name.slice(1);
  }
  return name;
}

/**
 * Extracts a leading railway or ИССО object header from a normalized segment.
 */
function extractLeadingObject(
  text: string
): { objectName: string | null; isSection: boolean; remarkText: string } {
  const trimmed = text.trim();
  if (!trimmed) return { objectName: null, isSection: false, remarkText: '' };

  // Pattern 0: Top-level section "Станция ..." / "Перегон ..."
  const sectionRe =
    /^(станция|перегон)(?:\s+([а-яёa-z0-9-]+(?:\s*[—–-]\s*[а-яёa-z0-9-]+)?))?(?:[.,:;—]+\s*(.*)|$)/i;
  const mSection = trimmed.match(sectionRe);
  if (mSection) {
    const label = mSection[2] ? `${mSection[1]} ${mSection[2]}` : mSection[1];
    return {
      objectName: formatObjectName(label),
      isSection: true,
      remarkText: finalizeRemarkPunctuation(mSection[3] || ''),
    };
  }

  // Pattern 1: ИССО artificial structures at start (Мост, Путепровод, Водопропускная труба, Тоннель, Подпорная стенка, Переезд)
  const issoRe =
    /^(?:на\s+)?((?:пешеходн(?:ый|ом)\s+мост[ауе]?|водопропускн(?:ая|ой|ую)\s+труб[аеу]|подпорн(?:ая|ой)\s+стен[акеу][а-яё]?|мост[ауе]?|путепровод[ауе]?|тоннел[ьея]|труб[аеу]|переезд[ауе]?)(?:\s+(?:на\s+)?(?:\d+\s*км(?:\s*ПК\d+(?:-\d+)?)?|№\s*\d+)))(?:[\s.,:;—-]+(.*))?$/i;
  const mIsso = trimmed.match(issoRe);
  if (mIsso) {
    const cleanIsso = mIsso[1]
      .replace(/^мост[ауе]\b/i, 'Мост')
      .replace(/^путепровод[ауе]\b/i, 'Путепровод')
      .replace(/^водопропускной\s+труб[еу]/i, 'Водопропускная труба')
      .replace(/^труб[еу]\b/i, 'Труба')
      .replace(/^переезд[ауе]\b/i, 'Переезд')
      .replace(/^тоннел[ея]\b/i, 'Тоннель')
      .replace(/\s+на\s+(\d+\s*км)/i, ' $1');
    return {
      objectName: formatObjectName(cleanIsso),
      isSection: false,
      remarkText: finalizeRemarkPunctuation(mIsso[2] || ''),
    };
  }

  // Pattern 2: Turnout / turnout range (any gender/case: "На стрелочном переводе №16", "Стрелочный перевод №94", "СП№5")
  const turnoutRe =
    /^(?:на\s+)?((?:стрелочн[а-яё]{2,3}\s+перевод[а-яё]{0,2}|стрелк[ае]|сп)\s*(?:№|номер)?\s*\d+[а-яёa-z]?(?:-\d+)?(?:\s*,?\s*(?:звен[оа]|зв\.?)\s*\d+)?)(?:[\s.,:;—-]+(.*))?$/i;
  const mTurnout = trimmed.match(turnoutRe);
  if (mTurnout) {
    return {
      objectName: formatObjectName(mTurnout[1]),
      isSection: false,
      remarkText: finalizeRemarkPunctuation(mTurnout[2] || ''),
    };
  }

  // Pattern 3: Crossover / Interval: "Съезд 1/13", "Интервал 10-16", "На интервале стрелочных переводов 10-16"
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
      isSection: false,
      remarkText: finalizeRemarkPunctuation(mSpecial[2] || ''),
    };
  }

  // Pattern 4: Combined track + optional coordinates ("По главному пути на 2020 км ПК2", "По пути №3", "1-й главный путь")
  const trackRe =
    /^(?:(?:по|на)\s+)?((?:пут[иь]\s*(?:№|номер)\s*\d+|\d+(?:-?(?:й|му|м))?\s+(?:главн(?:ый|ому|ом)|приёмо-отправочн(?:ый|ому|ом)|приемо-отправочн(?:ый|ому|ом)|боков(?:ой|ому|ом)|подъездн(?:ой|ому|ом)|станционн(?:ый|ому|ом))?\s*пут[ьи]|(?:главн(?:ый|ому|ом)|чётн(?:ый|ому|ом)|четн(?:ый|ому|ом)|нечётн(?:ый|ому|ом)|нечетн(?:ый|ому|ом)|боков(?:ой|ому|ом)|приёмо-отправочн(?:ый|ому|ом)|подъездн(?:ой|ому|ом))\s+пут[ьи](?:\s*(?:№|номер)?\s*\d+)?)(?:\s+(?:на\s+)?\d+\s*км(?:\s*,?\s*ПК\d+(?:-\d+)?)?)?)(?:[\s.,:;—-]+(.*))?$/i;
  const mTrack = trimmed.match(trackRe);
  if (mTrack) {
    const normTrack = mTrack[1]
      .replace(/^пути\s*/i, 'Путь ')
      .replace(/^главному\s+пути/i, 'Главный путь')
      .replace(/^боковому\s+пути/i, 'Боковой путь')
      .replace(/^чётн(?:ому|ом)\s+пути/i, 'Чётный путь')
      .replace(/^нечётн(?:ому|ом)\s+пути/i, 'Нечётный путь')
      .replace(/\s+на\s+(\d+\s*км)/i, ', $1');
    return {
      objectName: formatObjectName(normTrack),
      isSection: false,
      remarkText: finalizeRemarkPunctuation(mTrack[2] || ''),
    };
  }

  // Pattern 5: Track coordinates at start (allows colon/dot between км and ПК: "220 км: ПК8. ...")
  const coordRe =
    /^(?:на\s+)?((?:\d+\s*км(?:[\s,.:;—-]+ПК\d+(?:-\d+)?)?|ПК\d+(?:-\d+)?)(?:[\s,]+(?:звен[оа]|зв\.?)\s*\d+)?)(?:[\s.,:;—-]+(.*))?$/i;
  const mCoord = trimmed.match(coordRe);
  if (mCoord) {
    const cleanCoord = mCoord[1].replace(/(\d+\s*км)[\s,.:;—-]+(ПК\d+)/i, '$1 $2');
    return {
      objectName: formatObjectName(cleanCoord),
      isSection: false,
      remarkText: finalizeRemarkPunctuation(mCoord[2] || ''),
    };
  }

  return { objectName: null, isSection: false, remarkText: finalizeRemarkPunctuation(trimmed) };
}

/**
 * Parses a dictated utterance into structured inspection segments:
 * 1. Cleans Whisper hallucinations & clipped trailing commands.
 * 2. Pre-normalizes command triggers ("пекет" -> "пикет", "стрелочная перевод" -> "стрелочный перевод").
 * 3. Splits on explicit object commands, mid-utterance location switches, and remark breaks
 *    (with negative lookahead so "на следующей шпале" / "место выплеска" are never falsely split).
 * 4. Runs full railway + ИССО morphological & phonetic correction and clean punctuation.
 */
export function parseDictationToSegments(
  rawTranscript: string,
  rules: DictionaryRule[],
  autoCorrect = true
): ParsedSegment[] {
  const cleaned = cleanWhisperHallucinations(rawTranscript);
  if (!cleaned) return [];

  // Pass 1: Lightweight pre-normalization of triggers before splitting
  let marked = cleaned
    .replace(/(^|[^а-яё])п[еы]кет(?=$|[^а-яё])/gi, '$1пикет')
    .replace(/(^|[^а-яё])стрелочн(?:ая|ой|ую)\s+перевод(?=$|[^а-яё])/gi, '$1стрелочный перевод');

  // Explicit object commands (removed bare "место" to avoid breaking "место выплеска")
  marked = marked.replace(
    /(^|[.!?,;:\s]+)(?:новый\s+объект|объект|новое\s+место)\s+/gi,
    '\n@@OBJECT@@'
  );

  // Mid-utterance section or object switches after sentence boundary or explicit preposition
  marked = marked.replace(
    /([.!?]+\s+)(станция|перегон)(?=[.,:;—\s]|$)/gi,
    '\n$2'
  );
  marked = marked.replace(
    /([.!?]+\s+)((?:стрелочн[а-яё]{2,3}\s+перевод[а-яё]{0,2}|мост|путепровод|водопропускная\s+труба|труба)\s*(?:№|номер|\d+\s*км))/gi,
    '\n$2'
  );
  marked = marked.replace(
    /(\s+)(на\s+стрелочном\s+переводе\s*(?:№|номер)?\s*\d+|по\s+пути\s*(?:№|номер)\s*\d+)/gi,
    '\n$2'
  );

  // Remark-break commands with negative lookahead guarding real nouns ("следующей шпале", "следующая опора")
  marked = marked.replace(
    /(^|[.!?,;:\s]+)(?:с\s+новой\s+строки|новая\s+строка|(?:следую?щ(?:ее|ая|ий|ей|ую)|нов(?:ое|ая)|далее)\s+замечани[ея]|(?:(?:и|на)\s+)?следую?щ(?:ее|ая|ий|ей))(?!\s+(?:шпал|брус|стык|рельс|опор|прол[её]т|пикет|метр|километр|день|смен|пункт\s+плана))(?=$|[.,:;—\s])/gi,
    '\n@@REMARK@@'
  );

  const rawChunks = marked
    .split('\n')
    .map((c) => c.trim())
    .filter(Boolean);

  const results: ParsedSegment[] = [];

  for (const chunk of rawChunks) {
    const isExplicitObject = chunk.startsWith('@@OBJECT@@');
    const body = chunk.replace(/^@@(OBJECT|REMARK)@@/, '').trim();
    if (!body) continue;

    const withPunct = applySpokenPunctuation(body);
    const corr = autoCorrect
      ? applyRailwayCorrection(withPunct, rules)
      : { text: withPunct, changesCount: 0, appliedTerms: [] };
    const normalized = normalizeSpeedMentions(corr.text);

    if (isExplicitObject) {
      const extracted = extractLeadingObject(normalized);
      if (extracted.objectName) {
        results.push({
          objectName: extracted.objectName,
          isExplicitSection: true,
          fullNormalizedText: finalizeRemarkPunctuation(normalized),
          remarkText: extracted.remarkText,
          appliedTerms: corr.appliedTerms,
        });
      } else {
        const sepMatch = normalized.match(/^([^.:;—\n]+)(?:[.:;—]+\s*(.*))?$/);
        const objName = formatObjectName(sepMatch ? sepMatch[1] : normalized);
        const remText = finalizeRemarkPunctuation(sepMatch?.[2] || '');
        results.push({
          objectName: objName || null,
          isExplicitSection: true,
          fullNormalizedText: finalizeRemarkPunctuation(normalized),
          remarkText: remText,
          appliedTerms: corr.appliedTerms,
        });
      }
    } else {
      const extracted = extractLeadingObject(normalized);
      results.push({
        objectName: extracted.objectName,
        isExplicitSection: extracted.isSection,
        fullNormalizedText: finalizeRemarkPunctuation(normalized),
        remarkText: extracted.remarkText,
        appliedTerms: corr.appliedTerms,
      });
    }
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
    remarks: [...g.remarks],
  }));
  const addedRemarkIds: string[] = [];
  const addedGroupIds: string[] = [];

  for (const seg of segments) {
    const lastGroup = groups[groups.length - 1];
    const isInsidePeregon =
      Boolean(lastGroup) && /^перегон(?=$|[^а-яё])/i.test(lastGroup.objectName.trim());
    const isCoordHeader =
      Boolean(seg.objectName) && /(\d+\s*км|ПК\d+)/i.test(seg.objectName!.trim());

    if (isInsidePeregon && isCoordHeader && !seg.isExplicitSection && seg.fullNormalizedText) {
      const newRemark: InspectionRemark = {
        id: generateId(),
        text: seg.fullNormalizedText,
        createdAt: now,
      };
      lastGroup.remarks.push(newRemark);
      addedRemarkIds.push(newRemark.id);
      continue;
    }

    if (seg.objectName) {
      const sameAsLast =
        lastGroup &&
        lastGroup.objectName.trim().toLowerCase() === seg.objectName.trim().toLowerCase();

      if (!sameAsLast) {
        const newGroup: InspectionGroup = {
          id: generateId(),
          objectName: seg.objectName,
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

/**
 * Formats groups as the clean unified document body (exactly what recipients see,
 * without the auto-calculated summary footer so totals recalculate live).
 */
export function formatGroupsAsDocumentBody(groups: InspectionGroup[]): string {
  const lines: string[] = [];
  let index = 0;

  for (const group of groups) {
    if (group.remarks.length === 0 && !group.objectName.trim()) continue;
    if (group.objectName.trim()) {
      lines.push(`${group.objectName.trim()}:`);
    }
    for (const remark of group.remarks) {
      index += 1;
      lines.push(`${index}. ${remark.text}`);
    }
    lines.push('');
  }

  return lines.join('\n').trim();
}

const NUMBERED_OR_BULLET_LINE_RE = /^(?:\d+[.)]\s+|[-•*—–]\s+)/;
const TRAILING_SUMMARY_LINE_RE =
  /^(?:-{3,}|—{2,}|итого\s+выявлено|•\s*с\s+(?:ограничением|закрытием)|дата\s+осмотра\s*:)/i;
const OBJECT_HEADER_HINT_RE =
  /^(?:стрелочн\w*\s+перевод|стрелк\w*|сп\s*№?\d|перегон|станци\w*|ст\.\s|путь\s*№?\d|\d+\s*путь|мост|труб\w*|переезд|искусственн\w*|иссо|\d{1,4}\s*км)/i;

/**
 * Parses an edited unified document text back into structured InspectionGroup[]
 * while preserving existing timestamps, edit grace period (5 min), and highlights.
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
    if (TRAILING_SUMMARY_LINE_RE.test(line)) {
      if (/^-{3,}|^итого\s+выявлено/i.test(line)) {
        break;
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

  // Filter empty drafts
  const nonEmptyDrafts = drafts.filter((d) => d.objectName.length > 0 || d.remarks.length > 0);

  // Match drafts back to existing groups to preserve group & remark metadata
  const usedOldGroupIds = new Set<string>();
  const usedOldRemarkIds = new Set<string>();

  const allOldRemarks: InspectionRemark[] = existingGroups.flatMap((g) => g.remarks);

  return nonEmptyDrafts.map((draft, draftIdx) => {
    const normName = draft.objectName.trim().toLowerCase();

    // Find matching existing group (exact name first, then positional fallback)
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

    // Pass 1: exact text match (within matched group first, then globally)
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

    // Pass 2: positional match within the matched group for edited lines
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
      createdAt: matchedOldGroup ? matchedOldGroup.createdAt : now,
      highlighted: matchedOldGroup?.highlighted,
      remarks: finalRemarks,
    };
  });
}
