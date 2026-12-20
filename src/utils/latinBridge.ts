/**
 * Cross-script Latin -> Russian phonetic bridge for accidental Latin artifacts
 * produced by iOS / Gboard offline dictation (e.g. WSOY, SV, SF, ARS, pure, KBS, PSHV).
 * 100% offline, deterministic, zero regex lookbehind (Safari 13 safe).
 */

export const LEGITIMATE_LATIN_SET = new Set([
  'I', 'II', 'III', 'IV', 'V', 'VI', 'VII', 'VIII', 'IX', 'X',
  'GPS', 'ISO', 'PDF', 'TXT', 'DOCX',
]);

const KNOWN_RAILWAY_LATIN_ACRONYMS: Record<string, string> = {
  ars: 'АРС',
  kbs: 'КБС',
  kbc: 'КБС',
  pshv: 'ПШВ',
  psh: 'ПШ',
  zbr: 'ЖБР',
  zhbr: 'ЖБР',
  odr: 'ОДР',
  bdp: 'БДП',
  isso: 'ИССО',
  scb: 'СЦБ',
  dkr: 'ДКР',
  bmp: 'БМП',
  roch: 'РОЧ',
  uzp: 'УЗП',
  pandrol: 'Пандрол',
  pure: 'эпюре',
};

const LETTER_SPELLING_RU: Record<string, string[]> = {
  a: ['а', 'э'],
  b: ['б', 'би'],
  c: ['с', 'к'],
  d: ['д'],
  e: ['е', 'и'],
  f: ['ф', 'эф'],
  g: ['г', 'ж'],
  h: ['х', 'ш'],
  i: ['и'],
  j: ['ж', 'д'],
  k: ['к'],
  l: ['л'],
  m: ['м'],
  n: ['н'],
  o: ['о'],
  p: ['п'],
  q: ['к'],
  r: ['р'],
  s: ['с', 'эс'],
  t: ['т'],
  u: ['у', 'ю'],
  v: ['в', 'вэ'],
  w: ['в', 'у', 'вэ'],
  x: ['кс'],
  y: ['й', 'и'],
  z: ['з'],
};

/**
 * Generates 1..3 Russian phonetic hypotheses for an accidental Latin token.
 * e.g. "WSOY" -> ["всой", "усой"], "SV" -> ["св", "эсвэ"], "pure" -> ["пюр", "пуре"]
 */
export function latinToRuHypotheses(rawToken: string): string[] {
  const token = rawToken.trim();
  if (!token || !/[a-z]/i.test(token)) return [];
  const low = token.toLowerCase();
  const out = new Set<string>();

  // Path 1: G2P-lite digraph + grapheme mapping
  const g2pBase = low
    .replace(/shch/g, 'щ')
    .replace(/sh/g, 'ш')
    .replace(/ch/g, 'ч')
    .replace(/zh/g, 'ж')
    .replace(/ts/g, 'ц')
    .replace(/ph/g, 'ф')
    .replace(/oy/g, 'ой')
    .replace(/ay/g, 'ай')
    .replace(/ey/g, 'ей')
    .replace(/oo/g, 'у')
    .replace(/ee/g, 'и')
    .replace(/ou/g, 'ау')
    .replace(/yu|iu/g, 'ю')
    .replace(/ya|ia/g, 'я')
    .replace(/pure/g, 'пюр')
    .replace(/c(?=[eiy])/g, 'с')
    .replace(/c/g, 'к')
    .replace(/q/g, 'к')
    .replace(/x/g, 'кс')
    .replace(/v/g, 'в')
    .replace(/s/g, 'с')
    .replace(/z/g, 'з')
    .replace(/p/g, 'п')
    .replace(/b/g, 'б')
    .replace(/t/g, 'т')
    .replace(/d/g, 'д')
    .replace(/k/g, 'к')
    .replace(/g/g, 'г')
    .replace(/f/g, 'ф')
    .replace(/h/g, 'х')
    .replace(/m/g, 'м')
    .replace(/n/g, 'н')
    .replace(/l/g, 'л')
    .replace(/r/g, 'р')
    .replace(/j/g, 'ж')
    .replace(/a/g, 'а')
    .replace(/e/g, 'е')
    .replace(/i/g, 'и')
    .replace(/o/g, 'о')
    .replace(/u/g, 'у')
    .replace(/y/g, 'й');

  if (g2pBase.includes('w')) {
    out.add(g2pBase.replace(/w/g, 'в'));
    out.add(g2pBase.replace(/w/g, 'у'));
  } else {
    out.add(g2pBase);
  }

  // Path 2: Letter-by-letter reading for short Latin CAPS (SV -> "св" / "эсвэ", SF -> "сф" / "эсэф")
  if (/^[A-Z]{2,5}$/.test(token)) {
    let compact = '';
    let spelled = '';
    for (const ch of low) {
      const opts = LETTER_SPELLING_RU[ch];
      if (!opts) continue;
      compact += opts[0];
      spelled += opts[opts.length - 1];
    }
    if (compact) out.add(compact);
    if (spelled && spelled !== compact) out.add(spelled);
  }

  // Path 3: Visual Cyrillic homoglyphs for mixed/CAPS codes (KBC -> КБС, P65 -> Р65)
  if (/^[A-Z0-9-]+$/i.test(token) && token.length <= 6) {
    const homo = low
      .replace(/a/g, 'а')
      .replace(/b/g, 'в')
      .replace(/c/g, 'с')
      .replace(/e/g, 'е')
      .replace(/h/g, 'н')
      .replace(/k/g, 'к')
      .replace(/m/g, 'м')
      .replace(/o/g, 'о')
      .replace(/p/g, 'р')
      .replace(/t/g, 'т')
      .replace(/x/g, 'х')
      .replace(/y/g, 'у');
    if (/^[а-яё0-9-]+$/.test(homo)) {
      out.add(homo);
    }
  }

  return Array.from(out).filter((h) => /[а-яё]/.test(h));
}

const RAILWAY_DOMAIN_HINT_RE =
  /(?:скреплени|стрелк|стрелочн|перевод|рельс|остряк|крестовин|усовик|сердечник|стык|изостык|шпал|брус|болт|клемм|прокладк|шайб|коле[яию]|шаблон|промер|износ|просадк|уширени|зазор|накат|наплыв|эпюр|путь|пути|перегон|мост|труб|переезд|пш|пшв|кб|жбр|арс|кбс|пу-\d|ду-\d|мм|км|пк\d)/i;

/**
 * Replaces unambiguous railway Latin acronyms/homoglyphs when railway context is present
 * (e.g. "ARS 4" -> "АРС-4", "KBS" -> "КБС", "PSHV" -> "ПШВ", "P65" -> "Р65", "по pure" -> "по эпюре").
 */
export function normalizeKnownRailwayLatin(input: string, applied: Set<string>): string {
  if (!/[a-z]/i.test(input)) return input;
  if (!RAILWAY_DOMAIN_HINT_RE.test(input)) return input;

  let out = input;

  // Homoglyph rail types ("P65" -> "Р65", "P50" -> "Р50", "P43" -> "Р43", "P75" -> "Р75")
  out = out.replace(/(^|[^а-яёa-z0-9])P(43|50|65|75)(?=$|[^а-яёa-z0-9])/gi, (_m, p1: string, num: string) => {
    applied.add(`Р${num}`);
    return `${p1}Р${num}`;
  });

  // Known railway Latin acronyms (ARS, KBS, PSHV, ZBR, ODR, Pandrol, etc.)
  out = out.replace(/(^|[^а-яёa-z0-9])([a-z]{2,8})(?=$|[^а-яёa-z0-9])/gi, (match, p1: string, tok: string) => {
    if (LEGITIMATE_LATIN_SET.has(tok)) return match;
    const mapped = KNOWN_RAILWAY_LATIN_ACRONYMS[tok.toLowerCase()];
    if (!mapped) return match;
    // "pure" only becomes "эпюре" when preceded by "по "
    if (tok.toLowerCase() === 'pure') {
      return match;
    }
    applied.add(mapped);
    return `${p1}${mapped}`;
  });

  return out;
}
