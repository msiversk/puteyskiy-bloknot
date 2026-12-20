/**
 * Weighted acoustic distance for fast Russian speech & iOS/Gboard offline dictation errors.
 * Models real Russian phonetic confusions (unstressed vowels, voicing, б↔в, л↔р, с↔ш, liquid drops).
 * 100% offline, zero regex lookbehind (Safari 13 safe).
 */

const VOWELS = new Set(['а', 'о', 'у', 'ы', 'э', 'я', 'ё', 'ю', 'и', 'е']);
const UNSTRESSED_A = new Set(['а', 'о']);
const UNSTRESSED_I = new Set(['и', 'е', 'я', 'ё', 'э', 'ы']);
const LABIALS_BV = new Set(['б', 'в', 'п', 'ф']);
const SIBILANTS = new Set(['с', 'ш', 'щ', 'ц', 'ч', 'з', 'ж']);
const LIQUIDS = new Set(['л', 'р']);

const VOICING_PAIRS = new Set([
  'бп', 'пб', 'вф', 'фв', 'гк', 'кг', 'дт', 'тд', 'зс', 'сз', 'жш', 'шж',
]);

function normalizeChar(ch: string): string {
  const low = ch.toLowerCase();
  if (low === 'ё') return 'е';
  return low;
}

function subCost(a: string, b: string): number {
  if (a === b) return 0;
  if (UNSTRESSED_A.has(a) && UNSTRESSED_A.has(b)) return 0.15;
  if (UNSTRESSED_I.has(a) && UNSTRESSED_I.has(b)) return 0.15;
  if ((a === 'у' && b === 'ю') || (a === 'ю' && b === 'у')) return 0.15;
  if (VOWELS.has(a) && VOWELS.has(b)) return 0.35;

  if (VOICING_PAIRS.has(a + b)) return 0.25;
  if (LABIALS_BV.has(a) && LABIALS_BV.has(b)) return 0.35;
  if (SIBILANTS.has(a) && SIBILANTS.has(b)) return 0.35;
  if (LIQUIDS.has(a) && LIQUIDS.has(b)) return 0.4;
  if ((a === 'г' && b === 'х') || (a === 'х' && b === 'г') || (a === 'к' && b === 'х') || (a === 'х' && b === 'к')) {
    return 0.45;
  }
  if ((a === 'й' && (b === 'и' || b === 'е')) || (b === 'й' && (a === 'и' || a === 'е'))) {
    return 0.25;
  }
  return 1.0;
}

function insDelCost(ch: string): number {
  if (ch === 'ь' || ch === 'ъ') return 0.1;
  if (VOWELS.has(ch)) return 0.45;
  if (ch === 'л' || ch === 'р' || ch === 'в' || ch === 'й') return 0.55;
  return 0.9;
}

export function cleanCyrForAcoustic(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^а-яё]/g, '')
    .replace(/([аоуыэяеёию])г([оа](?=$|[а-яё]))/g, '$1в$2')
    .replace(/стн/g, 'сн')
    .replace(/здн/g, 'зн')
    .replace(/чн/g, 'шн')
    .replace(/[ьъ]/g, '')
    .replace(/(.)\1+/g, '$1');
}

/**
 * Computes normalized weighted acoustic distance in [0..1] between two Russian phonetic strings.
 */
export function weightedAcousticDistance(rawA: string, rawB: string): number {
  const a = cleanCyrForAcoustic(rawA);
  const b = cleanCyrForAcoustic(rawB);
  const m = a.length;
  const n = b.length;
  if (m === 0 && n === 0) return 0;
  if (m === 0 || n === 0) return 1;

  let prev = new Float32Array(n + 1);
  let curr = new Float32Array(n + 1);

  for (let j = 1; j <= n; j += 1) {
    prev[j] = prev[j - 1] + insDelCost(normalizeChar(b[j - 1]));
  }

  for (let i = 1; i <= m; i += 1) {
    const ca = normalizeChar(a[i - 1]);
    curr[0] = prev[0] + insDelCost(ca);
    for (let j = 1; j <= n; j += 1) {
      const cb = normalizeChar(b[j - 1]);
      const del = prev[j] + insDelCost(ca);
      const ins = curr[j - 1] + insDelCost(cb);
      const sub = prev[j - 1] + subCost(ca, cb);
      curr[j] = del < ins ? (del < sub ? del : sub) : (ins < sub ? ins : sub);
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }

  const maxLen = Math.max(m, n);
  return prev[n] / maxLen;
}

/**
 * Picks the best candidate from a narrow closed domain set using weighted acoustic distance,
 * supporting both Russian inputs AND accidental Latin tokens via `hypotheses`.
 * Enforces BOTH `maxDist` AND `minMargin` to second-best candidate so ambiguous inputs stay untouched!
 */
export function pickBestAcousticCandidate(
  observedVariants: string[],
  candidates: string[],
  maxDist: number,
  minMargin = 0.08
): { candidate: string; score: number } | null {
  if (observedVariants.length === 0 || candidates.length === 0) return null;

  let bestCand: string | null = null;
  let bestScore = Infinity;
  let secondScore = Infinity;

  for (const cand of candidates) {
    let candMin = Infinity;
    for (const obs of observedVariants) {
      const d = weightedAcousticDistance(obs, cand);
      if (d < candMin) candMin = d;
    }
    if (candMin < bestScore) {
      secondScore = bestScore;
      bestScore = candMin;
      bestCand = cand;
    } else if (candMin < secondScore) {
      secondScore = candMin;
    }
  }

  if (!bestCand || bestScore > maxDist) return null;
  if (candidates.length > 1 && secondScore - bestScore < minMargin) return null;
  return { candidate: bestCand, score: bestScore };
}
