/**
 * Continuous Speech Remark Auto-Segmenter (v4.0 — Stage 3.5 in inspectionParser).
 * Splits long multi-defect utterances inside a single object into clean numbered remarks
 * while enforcing 5 ironclad VETO guards so compound phrases ("прокладку и 4 шайбы",
 * "Там же", БДП restrictions/closures, paired same-spot geometry) are NEVER broken.
 *
 * 100% offline, deterministic, zero regex lookbehind (Safari 13 safe).
 */

const ABBREV_DOT_RE = /(?:^|\.)(?:шт|ст|зв|огр|п\.м|ж\.д|т\.д|т\.п|руб|год|ул|р|им|о\.п|д|с|г|п|к|др|пр|тыс)$/i;

/** VETO 2: Continuation phrases, БДП safety directives & journal actions ALWAYS stay attached to their defect! */
const CONTINUATION_OR_SAFETY_TAIL_RE =
  /^(?:там\s+же|также|кроме\s+того|дополнительно|при\s+этом|однако|ограничени[а-яё]*|ограничить|скорост[ьию]|предупреждени[а-яё]*|выдан[оа]?|выдать|действует|ду-?61|закрыти[а-яё]*|закрыть|запрещ[а-яё]*|запретить|прекрат[а-яё]*|движени[а-яё]*|записат[ья]|записан[оа]?|внести|внесен[оа]?|взять\s+на\s+контроль|одр(?=$|[^а-яё])|остродефектн|iv\s*ст|4-?[йя]\s*ст|устранит[ья]|срок\s+устранен|ответственн|сообщил|передан|уведомл)/i;

/** VETO 1: Conjunctions / prepositions at left end mean the clause is NOT finished */
const DANGLING_LEFT_END_RE =
  /(?:^|[\s,])(?:и|а|но|или|с|со|в|во|на|по|под|над|за|к|от|до|при|без|против|через|для|из|у|о)$/i;

/** Bare locative left clause without any defect or verb (must never become an orphan remark) */
const HAS_DEFECT_OR_VERB_RE =
  /(?:\d+\s*(?:мм|см|м(?=$|[^а-яё])|шт|п\.м\.)|просадк|перекос|уширен|сужен|выплеск|износ|зазор|уровен|ширин|шаблон|накат|наплыв|трещин|скол|куст|провис|неприлеган|отставан|понижен|выкрашиван|смещен|смяти|седловин|угон|излом|обрыв|промер|шаг\s+остряка|ординат|ослабл|отсутств|оборван|сломан|погнут|гнил|негодн|замен|установ|закреп|убрат|очист|выруб|подбит|перешит|выправ|подтян|протян|добит|наплав|провер|отрегулир|пополн|рихтовк|подбивк)/i;

/** Paired geometry of the same spot (VETO 3: keep "Ширина колеи 1540 мм, уровень +20 мм" together) */
const PAIRED_SAME_SPOT_RIGHT_RE = /^(?:уровень|ширина\s+колеи|шаблон|перекос|просадка|уширение|сужение)(?=$|[^а-яёa-z0-9])/i;

/** Strong, unambiguous new-remark heads inside long UNPUNCTUATED run-on streams */
const RUNON_REMARK_HEAD_RE =
  /^(?:промер\s+по\s+пшв?|понижени[а-яё]+\s+(?:(?:левого|правого)\s+)?остряк|шаг\s+остряка|ширин[а-яё]+\s+контррельсов|уширени[а-яё]+\s+контррельсов|сужени[а-яё]+\s+контррельсов|ж[её]лоб[а-яё]*\s+в\s+горле\s+крестовин|выкрашивани[а-яё]+|неприлегани[а-яё]+|отставани[а-яё]+|сбиты\s+ординат|обрыв\s+рельсов|в\s+изостык[а-яё]*|скреплени[а-яё]*\s+(?:жбр|кб|арс|до|пандрол)|на\s+скреплени[а-яё]*\s+(?:жбр|кб|арс|до|пандрол)|ослаблен[ыао]?\s+(?:[а-яё]+\s+)?болт|отсутству[а-яё]+\s+(?:[а-яё]+\s+)?болт|заменить\s+(?:\d+\s+[а-яё]+|торцев[а-яё]+\s+прокладк|подрельсов[а-яё]+)|куст\s+из\s+\d+)/i;

function wordCount(s: string): number {
  const m = s.trim().match(/[а-яёa-z0-9-]+/gi);
  return m ? m.length : 0;
}

/**
 * Pass 1: Splits by clear sentence periods (". " or "! ") when BOTH sides are complete independent remarks
 * and the right side is NOT a continuation ("Там же") or БДП directive ("Ограничение...", "Записать в ПУ-28").
 */
function splitBySentencePeriods(text: string): string[] {
  if (!/[.!]/.test(text)) return [text];

  const re = /([а-яёa-z0-9.+-]+)([.!])([ \t]+)([А-ЯЁа-яё0-9])/g;
  const cuts: number[] = [];

  let m: RegExpExecArray | null;
  let lastCut = 0;
  while ((m = re.exec(text)) !== null) {
    const prevToken = m[1];
    const punct = m[2];
    const splitPos = m.index + prevToken.length + punct.length;
    const rightStart = splitPos + m[3].length;

    if (punct === '.' && (ABBREV_DOT_RE.test(prevToken) || /^[А-ЯЁ]$/.test(prevToken))) {
      continue;
    }

    const leftPart = text.slice(lastCut, splitPos).trim();
    const rightPart = text.slice(rightStart).trim();

    if (wordCount(leftPart) < 2 || wordCount(rightPart) < 2) continue;
    if (DANGLING_LEFT_END_RE.test(leftPart)) continue;
    if (!HAS_DEFECT_OR_VERB_RE.test(leftPart)) continue;
    // Right-side orphan guard: don't split off a short bare noun list with no verb/defect/measurement ("РОЧ деформационный шов")
    if (wordCount(rightPart) <= 4 && !HAS_DEFECT_OR_VERB_RE.test(rightPart)) continue;
    if (CONTINUATION_OR_SAFETY_TAIL_RE.test(rightPart)) continue;
    // Keep "Ширина колеи 1540 мм. Уровень +20 мм" if not already merged
    if (/\d+\s*мм$/i.test(leftPart) && PAIRED_SAME_SPOT_RIGHT_RE.test(rightPart)) continue;

    cuts.push(rightStart);
    lastCut = rightStart;
  }

  if (cuts.length === 0) return [text];

  const pieces: string[] = [];
  let start = 0;
  for (const pos of cuts) {
    const chunk = text.slice(start, pos).replace(/[.!\s]+$/, '').trim();
    if (chunk) pieces.push(chunk);
    start = pos;
  }
  const tail = text.slice(start).trim();
  if (tail) pieces.push(tail);
  return pieces.length > 0 ? pieces : [text];
}

/**
 * Pass 2: Splits long unpunctuated run-on streams (>= 10 words with no commas separating clauses)
 * at high-confidence remark boundaries (after completed measurement OR >= 4-word defect clause
 * immediately followed by an unambiguous new-remark head).
 */
function splitUnpunctuatedRunOn(text: string): string[] {
  const words = text.trim().split(/\s+/);
  if (words.length < 10) return [text];

  const cuts: number[] = [];
  let lastWordCut = 0;

  for (let i = 3; i <= words.length - 2; i += 1) {
    const leftWords = words.slice(lastWordCut, i);
    const rightWords = words.slice(i);
    if (leftWords.length < 3 || rightWords.length < 2) continue;

    const prevWord = leftWords[leftWords.length - 1];
    // Respect explicit commas/semicolons — if the speaker put a comma, keep their phrasing intact
    if (/[,;:]$/.test(prevWord)) continue;

    const leftText = leftWords.join(' ');
    const rightText = rightWords.join(' ');

    if (DANGLING_LEFT_END_RE.test(leftText)) continue;
    if (CONTINUATION_OR_SAFETY_TAIL_RE.test(rightText)) continue;
    if (!HAS_DEFECT_OR_VERB_RE.test(leftText)) continue;

    if (!RUNON_REMARK_HEAD_RE.test(rightText)) continue;
    // Never split between an adjective/qualifier and "жёлоба" ("уширение контррельсового | жёлоба")
    if (
      /^ж[её]лоб/i.test(rightText) &&
      /(?:ого|его|ой|ый|ий|уширени[а-яё]*|сужени[а-яё]*|ширин[а-яё]*)$/i.test(prevWord)
    ) {
      continue;
    }

    // Score the left closure: measurement end (+3) or >= 4-word completed defect clause (+2)
    const endsWithMeasurement = /(?:мм|см|м|шт|п\.м\.|\d+)$/i.test(prevWord.replace(/[.,]+$/, ''));
    const hasLongCompleteLeft = leftWords.length >= 4 && !/^(?:в|на|по|к|за|под|от|до)$/i.test(prevWord);

    if (endsWithMeasurement || hasLongCompleteLeft) {
      // Do not split "Ширина колеи 1540 мм уровень 18 мм" (paired geometry)
      if (endsWithMeasurement && PAIRED_SAME_SPOT_RIGHT_RE.test(rightText)) continue;

      cuts.push(i);
      lastWordCut = i;
    }
  }

  if (cuts.length === 0) return [text];

  const pieces: string[] = [];
  let start = 0;
  for (const idx of cuts) {
    const chunk = words.slice(start, idx).join(' ').trim();
    if (chunk) pieces.push(chunk);
    start = idx;
  }
  const tail = words.slice(start).join(' ').trim();
  if (tail) pieces.push(tail);
  return pieces.length > 0 ? pieces : [text];
}

/**
 * Splits a single object's continuous remark text into 1 or more clean remarks.
 * Short single remarks pass through completely untouched.
 */
export function segmentContinuousRemarks(remarkText: string): string[] {
  const clean = remarkText.trim();
  if (!clean) return [];

  const byPeriods = splitBySentencePeriods(clean);
  const result: string[] = [];
  for (const piece of byPeriods) {
    const sub = splitUnpunctuatedRunOn(piece);
    for (const s of sub) {
      if (s.trim()) result.push(s.trim());
    }
  }
  return result.length > 0 ? result : [clean];
}
