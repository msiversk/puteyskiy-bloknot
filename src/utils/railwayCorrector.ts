import { BASE_WHISPER_RAILWAY_PROMPT, DictionaryRule } from '../data/railwayDictionary';
import { applyContextSlotFrames } from './contextSlotFrames';
import {
  cleanKeyboardPausePeriods,
  cleanKeyboardStuttersAndDuplicates,
  cleanMidSentenceCapitals,
  normalizeKeyboardUnicode,
} from './keyboardHygiene';
import { normalizeKnownRailwayLatin } from './latinBridge';

export interface CorrectionResult {
  text: string;
  changesCount: number;
  appliedTerms: string[];
}

const WORD_CHAR_RE = /[а-яёa-z0-9]/i;

function escapeRegex(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildBoundaryRegex(phrase: string): RegExp {
  const escaped = escapeRegex(phrase.trim()).replace(/\s+/g, '\\s+');
  return new RegExp(`(^|[^а-яёa-z0-9])(${escaped})(?=$|[^а-яёa-z0-9])`, 'gi');
}

// ============================================================================
// LAYER 0: PRECOMPILED RULE CACHE (WeakMap — zero repeated RegExp compilation)
// ============================================================================

interface CompiledDictionaryEntry {
  regex: RegExp;
  replacement: string;
  isAllCapsOrAcronym: boolean;
}

const compiledRulesCache = new WeakMap<DictionaryRule[], CompiledDictionaryEntry[]>();

function getCompiledRules(rules: DictionaryRule[]): CompiledDictionaryEntry[] {
  const cached = compiledRulesCache.get(rules);
  if (cached) return cached;

  const pairs: Array<{ pattern: string; replacement: string; isCustom: boolean }> = [];
  for (const rule of rules) {
    if (!rule.enabled) continue;
    const rep = rule.replacement.trim();
    if (!rep) continue;
    for (const pat of rule.patterns) {
      const cleaned = pat.trim();
      if (!cleaned) continue;
      if (cleaned.toLowerCase() === rep.toLowerCase() && cleaned === rep) continue;
      pairs.push({
        pattern: cleaned,
        replacement: rep,
        isCustom: Boolean(rule.isCustom),
      });
    }
  }

  pairs.sort((a, b) => {
    if (a.isCustom !== b.isCustom) return a.isCustom ? -1 : 1;
    return b.pattern.length - a.pattern.length;
  });

  const compiled: CompiledDictionaryEntry[] = pairs.map(({ pattern, replacement }) => ({
    regex: buildBoundaryRegex(pattern),
    replacement,
    isAllCapsOrAcronym:
      replacement === replacement.toUpperCase() && WORD_CHAR_RE.test(replacement),
  }));

  compiledRulesCache.set(rules, compiled);
  return compiled;
}

// ============================================================================
// LAYER 1: MORPHOLOGICAL STEM RULES (PRESERVING RUSSIAN CASE ENDINGS)
// ============================================================================

function preserveInitialCase(sourceWord: string, replacement: string): string {
  if (!sourceWord || !replacement) return replacement;
  const first = sourceWord[0];
  if (first === first.toUpperCase() && first !== first.toLowerCase()) {
    return replacement[0].toUpperCase() + replacement.slice(1);
  }
  return replacement;
}

function applyMorphologicalStemRules(input: string, applied: Set<string>): string {
  let out = input;

  // 0. Proclitic preposition merges (Apple Speech fusion: "встыке", "востряке", "визостыке", "вкрестовине", "настрелке")
  out = out.replace(
    /(^|[^а-яё])(в|на)(стык[аеу]|остряк[ае]|изостык[ае]?|крестовин[еу]|контр?рельс[ае]?|усовик[ае]|сердечник[ае]|стрелк[еу])(?=$|[^а-яё])/gi,
    (full, p1: string, prep: string, noun: string) => {
      const orig = full.slice(p1.length);
      const fixedNoun = noun.toLowerCase() === 'стыку' ? 'стыке' : noun.toLowerCase();
      applied.add(`${prep.toLowerCase()} ${fixedNoun}`);
      return `${p1}${preserveInitialCase(orig, `${prep.toLowerCase()} ${fixedNoun}`)}`;
    }
  );

  // 1. Контррельс (all cases incl. single-р "контрельс*", 5–6 char adj endings "контррельсового/контррельсовых", "контур/контор рельс*")
  out = out.replace(
    /(^|[^а-яё])(?:контр(?:[\s-]+р|р?)|контрол[ья]?[\s-]?р|контра[\s-]?р|контур[\s-]+р|контор[\s-]+р)ел[ь]?с([а-яё]{0,6})(?=$|[^а-яё])/gi,
    (full, p1: string, end: string) => {
      const orig = full.slice(p1.length);
      const rep = preserveInitialCase(orig, `контррельс${end}`);
      if (orig === rep) return full;
      applied.add('контррельс');
      return `${p1}${rep}`;
    }
  );

  // 2. "в стыку" -> "в стыке", "встык у равного рельса" / "стекло на рельса" / "ссыку рамного рельса" / "с топу нова рельса" -> "в стыке рамного рельса",
  //    and "с такого равного/рамного реальса" -> "стыкового рамного рельса"
  out = out.replace(
    /(^|[^а-яё])(?:(?:в\s+)?стекл[ое]\s+(?:на|у)\s+(?:(?:рамн|равн|ранн|рамочн|районн)[а-яё]*\s+)?|в\s+стекле\s+(?:рамн|равн|ранн|рамочн|районн)[а-яё]*\s+|стекл[ое]\s+(?:рамн|равн|ранн|рамочн|районн)[а-яё]*\s+|(?:встык|в\s+стык|в\s+стыке)\s+у\s+(?:рамн|равн|ранн|рамочн|районн)[а-яё]*\s+|(?:встык|в\s+стыку|ссыку|вссыку|стыку|с\s+топу|стопу|с\s+тыку)\s+(?:рамн[а-яё]*|равн[а-яё]*|ранн[а-яё]*|рамочн[а-яё]*|районн[а-яё]*|рам\s+нова|нова)\s+)реа?ль?с([а-яё]{0,3})(?=$|[^а-яё])/gi,
    (full, p1: string) => {
      const orig = full.slice(p1.length);
      applied.add('в стыке рамного рельса');
      return `${p1}${preserveInitialCase(orig, 'в стыке рамного рельса')}`;
    }
  );
  // Context-guarded "в стекле / в стеке / в стике" -> "в стыке" (general joint defects)
  if (/(просадк|зазор|болт|наклад|ступен|трещин|рельс|выплеск|провис|накат|наплыв|излом|разрыв)/i.test(out)) {
    out = out.replace(
      /(^|[^а-яё])(в\s+(?:стекле|стеке|стике))(?=$|[^а-яё])/gi,
      (_m, p1: string, phrase: string) => {
        applied.add('в стыке');
        return `${p1}${preserveInitialCase(phrase, 'в стыке')}`;
      }
    );
  }
  out = out.replace(/(^|[^а-яё])(в\s+стыку)(?=$|[^а-яё])/gi, (_m, p1: string, phrase: string) => {
    applied.add('в стыке');
    return `${p1}${preserveInitialCase(phrase, 'в стыке')}`;
  });
  out = out.replace(
    /(^|[^а-яё])(с\s+такого)\s+(рамн|равн|ранн|реа?ль?с|болт|зазор|наклад)/gi,
    (_m, p1: string, phrase: string, next: string) => {
      applied.add('стыкового');
      return `${p1}${preserveInitialCase(phrase, 'стыкового')} ${next}`;
    }
  );

  // 2b. "в острие остряка/остряков/сердечника/рамного рельса" (iPhone ASR: "в австрии остряка", "в австрии правого равного рельса", "в острее остряка", "в острие стака")
  out = out.replace(
    /(^|[^а-яё])(?:в\s+(?:австрии|острее|острые|острове|острие)|во\s+стрие)\s+(?:(левого|правого)\s+)?(остряк[а-яё]{0,3}|астряк[а-яё]{0,3}|астрак[а-яё]{0,3}|острик[а-яё]{0,3}|стак[а-яё]{0,2}|сердечник[а-яё]{0,3}|(?:рамн|равн|ранн|рамочн|районн)ого\s+реа?ль?са)(?=$|[^а-яё])/gi,
    (full, p1: string, side: string | undefined, target: string) => {
      const orig = full.slice(p1.length);
      const tLow = target.toLowerCase();
      let fixedTarget = target;
      if (/^(?:стак|астряк|астрак|острик|остряк)/.test(tLow)) {
        fixedTarget = tLow.endsWith('ов') ? 'остряков' : 'остряка';
      } else if (tLow.startsWith('сердечник')) {
        fixedTarget = 'сердечника';
      } else if (/реа?ль?са$/i.test(tLow)) {
        fixedTarget = 'рамного рельса';
      }
      const rep = preserveInitialCase(
        orig,
        side ? `в острие ${side} ${fixedTarget}` : `в острие ${fixedTarget}`
      );
      if (orig === rep) return full;
      applied.add('в острие');
      return `${p1}${rep}`;
    }
  );

  // 2c. "боковой/вертикальный износ" typos & ASR mishearings ("быковой износ", "вериткальный", "боковой снос")
  out = out.replace(
    /(^|[^а-яё])(быков|бокав)(ой|ого|ым|ом)(\s+(?:износ|подрез|пут|и\s+снос|снос))/gi,
    (_m, p1: string, w: string, end: string, tail: string) => {
      applied.add('боковой износ');
      return `${p1}${preserveInitialCase(w, `боков${end}`)}${tail}`;
    }
  );
  out = out.replace(
    /(^|[^а-яё])(вериткальн)([а-яё]{2,3})(?=$|[^а-яё])/gi,
    (_m, p1: string, w: string, end: string) => {
      applied.add('вертикальный');
      return `${p1}${preserveInitialCase(w, `вертикальн${end}`)}`;
    }
  );
  out = out.replace(
    /(^|[^а-яё])(боков[а-яё]{2,3}|вертикальн[а-яё]{2,3})\s+(?:и\s+)?снос([а-яё]{0,3})(?=$|[^а-яё])/gi,
    (_m, p1: string, adj: string, end: string) => {
      applied.add('износ');
      return `${p1}${adj} износ${end}`;
    }
  );
  // Gender agreement: iPhone ASR "боковое/боковая износ" -> "боковой износ", "вертикальное/вертикальная износ" -> "вертикальный износ"
  out = out.replace(
    /(^|[^а-яё])(боков)(?:ое|ая)(\s+износ)(?=$|[^а-яё])/gi,
    (_m, p1: string, stem: string, tail: string) => {
      applied.add('боковой износ');
      return `${p1}${preserveInitialCase(stem, 'боковой')}${tail}`;
    }
  );
  out = out.replace(
    /(^|[^а-яё])(вертикальн)(?:ое|ая)(\s+износ)(?=$|[^а-яё])/gi,
    (_m, p1: string, stem: string, tail: string) => {
      applied.add('вертикальный износ');
      return `${p1}${preserveInitialCase(stem, 'вертикальный')}${tail}`;
    }
  );
  // iPhone ASR "Корни левого/правого остряка" -> "В корне левого/правого остряка"
  out = out.replace(
    /(^|[^а-яё])(?:в\s+)?(корни)(\s+(?:(?:левого|правого)\s+)?остряка)(?=$|[^а-яё])/gi,
    (full, p1: string, _w: string, tail: string) => {
      const orig = full.slice(p1.length);
      applied.add('в корне остряка');
      return `${p1}${preserveInitialCase(orig, 'в корне')}${tail}`;
    }
  );
  // iPhone ASR case mismatch: "основную рельсовый стыкового соединитель" -> "основной рельсовый стыковой соединитель"
  out = out.replace(
    /(^|[^а-яё])(основн)(?:ую|ое|ая)(\s+(?:рельсов[а-яё]*\s+)?(?:стыков[а-яё]*\s+)?соединитель)/gi,
    (_m, p1: string, stem: string, tail: string) => {
      applied.add('основной соединитель');
      return `${p1}${preserveInitialCase(stem, 'основной')}${tail}`;
    }
  );
  out = out.replace(
    /(^|[^а-яё])(стыков)(?:ого|ую|ое|ая)(\s+соединитель)(?=$|[^а-яё])/gi,
    (_m, p1: string, stem: string, tail: string) => {
      applied.add('стыковой соединитель');
      return `${p1}${preserveInitialCase(stem, 'стыковой')}${tail}`;
    }
  );

  // 2d. Field jargon "в левой/правой раме" / "левой/правой рамы" -> official PCh "левого/правого рамного рельса" / "по левому/правому рамному рельсу"
  //     Also catches ASR mishearings ("в левой драме", "в правой ране")
  out = out.replace(
    /(^|[^а-яё])((?:(?:боков[а-яё]*|вертикальн[а-яё]*|горизонтальн[а-яё]*)\s+)?(?:износ[а-яё]*|накат[а-яё]*|выкрашивани[а-яё]*|подрез[а-яё]*|отслоени[а-яё]*|наплыв[а-яё]*|трещин[а-яё]*|седловин[а-яё]*|просадк[а-яё]*|стык[а-яё]*|угон[а-яё]*)(?:\s+(?:в\s+острие\s+(?:остряк[а-яё]*|сердечник[а-яё]*)|в\s+стык[еа]))?\s+)(?:(?:в|по|на)\s+)?(лев|прав)(?:ой|ую)\s+(?:рам[еыу]|драм[еыу]|ран[еыу])(?=$|[^а-яё])/gi,
    (_m, p1: string, defectPrefix: string, sideStem: string) => {
      const side = sideStem.toLowerCase() === 'лев' ? 'левого' : 'правого';
      applied.add(`${side} рамного рельса`);
      return `${p1}${defectPrefix}${side} рамного рельса`;
    }
  );
  out = out.replace(
    /(^|[^а-яё])(?:(?:в|по|на)\s+)(лев|прав)ой\s+(?:раме|драме|ране)(?=$|[^а-яё])/gi,
    (full, p1: string, sideStem: string) => {
      const orig = full.slice(p1.length);
      // Guard "драме/ране" unless track/switch context is present in utterance
      if (/(?:драме|ране)/i.test(orig) && !/(стрелк|сп(?=$|[^а-яё])|износ|просадк|остряк|стык|рельс|уширен|перекос|накат|наплыв|крестовин|пшв?|путь|пути)/i.test(out)) {
        return full;
      }
      const side = sideStem.toLowerCase() === 'лев' ? 'левому' : 'правому';
      applied.add(`по ${side} рамному рельсу`);
      return `${p1}${preserveInitialCase(orig, `по ${side} рамному рельсу`)}`;
    }
  );
  out = out.replace(
    /(^|[^а-яё])(лев|прав)ой\s+рамы(?=$|[^а-яё])/gi,
    (full, p1: string, sideStem: string) => {
      const orig = full.slice(p1.length);
      const side = sideStem.toLowerCase() === 'лев' ? 'левого' : 'правого';
      applied.add(`${side} рамного рельса`);
      return `${p1}${preserveInitialCase(orig, `${side} рамного рельса`)}`;
    }
  );

  // 3. Рамный рельс (all cases + soft-stem "ранний/раннего/раннем" + "равн*" / "рамочн*" / "районн*" / "реальс*")
  const SOFT_TO_HARD_ADJ: Record<string, string> = {
    ий: 'ый',
    его: 'ого',
    ему: 'ому',
    ем: 'ом',
    им: 'ым',
    ие: 'ые',
    их: 'ых',
    ими: 'ыми',
  };
  out = out.replace(
    /(^|[^а-яё])(равн|ранн|рамочн|районн|рамн)(ый|ий|ого|его|ому|ему|ым|им|ом|ем|ые|ие|ых|их|ыми|ими)\s+реа?ль?с([а-яё]{0,3})(?=$|[^а-яё])/gi,
    (full, p1: string, stem: string, adjEnd: string, nounEnd: string) => {
      const orig = full.slice(p1.length);
      const hardEnd = SOFT_TO_HARD_ADJ[adjEnd.toLowerCase()] ?? adjEnd.toLowerCase();
      const rep = preserveInitialCase(orig, `рамн${hardEnd} рельс${nounEnd}`);
      if (orig === rep) return full;
      if (stem.toLowerCase() !== 'рамн' || /реаль/i.test(orig)) {
        applied.add('рамный рельс');
      }
      return `${p1}${rep}`;
    }
  );
  // Field jargon ASR: "равник / ранник" -> "рамный рельс" (preserving case)
  out = out.replace(
    /(^|[^а-яё])(равник|ранник)([ауе]?)(?=$|[^а-яё])/gi,
    (full, p1: string, _w: string, end: string) => {
      const orig = full.slice(p1.length);
      const e = end.toLowerCase();
      const rep =
        e === 'а'
          ? 'рамного рельса'
          : e === 'у'
            ? 'рамному рельсу'
            : e === 'е'
              ? 'рамном рельсе'
              : 'рамный рельс';
      applied.add('рамный рельс');
      return `${p1}${preserveInitialCase(orig, rep)}`;
    }
  );

  // 3b. Real iPhone ASR mishearing: "стака/стаков" -> "остряка/остряков" (runs BEFORE "палочка остряка"!)
  out = out.replace(
    /(^|[^а-яё])(стака|стаков)(?=$|[^а-яё])/gi,
    (match, p1: string, w: string, offset: number, full: string) => {
      const left = full.slice(Math.max(0, offset - 25), offset);
      // Guard if preceded by joint-only anchors like "зазор" or "болты" where speaker meant "стыка"
      if (/(?:зазор|болт[а-яё]*|накладк[а-яё]*|разрыв)\s*$/i.test(left)) {
        return match;
      }
      const rep = w.toLowerCase().endsWith('ов') ? 'остряков' : 'остряка';
      applied.add('остряк');
      return `${p1}${preserveInitialCase(w, rep)}`;
    }
  );

  // 4. Полочка (левого/правого) остряка — preserves side!
  out = out.replace(
    /(^|[^а-яё])(палочк)([аиуе])\s+(?:(левого|правого)\s+)?([ао]стр[яиа][кга-яё]{1,4})(?=$|[^а-яё])/gi,
    (full, p1: string, _w: string, end: string, side: string | undefined, ost: string) => {
      const orig = full.slice(p1.length);
      const fixedOst = ost.replace(/^[ао]стр[яиа][кг]/i, 'остряк');
      const phrase = side
        ? `полочк${end} ${side} ${fixedOst}`
        : `полочк${end} ${fixedOst}`;
      applied.add('полочка остряка');
      return `${p1}${preserveInitialCase(orig, phrase)}`;
    }
  );

  // 4b. Лапка/лапки удержки (Apple/Google Speech hears "лапки у дедушки" / "лапку у девушки"!)
  out = out.replace(
    /(^|[^а-яё])(лапк[аиуе])\s+(?:у\s+дедушки|у\s+девушки|у\s+держки|поддержки)(?=$|[^а-яё])/gi,
    (_m, p1: string, lapka: string) => {
      applied.add('лапки удержки');
      return `${p1}${lapka} удержки`;
    }
  );

  // 5. Стрелочная перевод -> Стрелочный перевод (gender & singular/plural agreement)
  out = out.replace(
    /(^|[^а-яё])(стрелочн)(?:ая|ой|ую)\s+(перевод)(?=$|[^а-яё])/gi,
    (full, p1: string) => {
      const orig = full.slice(p1.length);
      applied.add('стрелочный перевод');
      return `${p1}${preserveInitialCase(orig, 'стрелочный перевод')}`;
    }
  );
  out = out.replace(
    /(^|[^а-яё])стрелочн(?:ые|ых)\s+перевод(?:ы|ов)(\s*(?:№|номер)?\s*\d+[а-яёa-z]?)(?!\s*(?:[-–—]|и\s+\d|,\s*\d))(?=$|[^а-яё0-9])/gi,
    (full, p1: string, numPart: string) => {
      const orig = full.slice(p1.length);
      applied.add('стрелочный перевод');
      return `${p1}${preserveInitialCase(orig, 'стрелочный перевод')}${numPart}`;
    }
  );
  out = out.replace(
    /(^|[^а-яё])(на\s+боковую\s+путь)(?=$|[^а-яё])/gi,
    (_m, p1: string, phrase: string) => {
      applied.add('на боковой путь');
      return `${p1}${preserveInitialCase(phrase, 'на боковой путь')}`;
    }
  );

  // 6. Dropped unstressed prefix "у-": "Становить шпалы/болты..." -> "Установить..."
  out = out.replace(
    /(^|[^а-яё])(становить)(\s+(?:шпал|брус|болт|шплинт|проклад|знак|противоугон|наклад))/gi,
    (_full, p1: string, verb: string, tail: string) => {
      applied.add('установить');
      return `${p1}${preserveInitialCase(verb, 'установить')}${tail}`;
    }
  );

  // 7. Пикет with unstressed vowel error ("пекет", "пыкет" -> "пикет" so number normalizer turns into ПК)
  out = out.replace(
    /(^|[^а-яё])(п[еы]кет)([а-яё]{0,3})(?=$|[^а-яё])/gi,
    (_m, p1: string, word: string, end: string) => {
      applied.add('ПК');
      return `${p1}${preserveInitialCase(word, `пикет${end}`)}`;
    }
  );

  // 8. Стыковые болты & накладки without injecting "ослаблены"
  out = out.replace(
    /(^|[^а-яё])(стаков)(ые|ых|ым|ой|ого|ом|ая|ую)(\s+(?:болт[а-яё]{0,3}|накладк[а-яё]{1,3}))(?=$|[^а-яё])/gi,
    (_m, p1: string, w: string, end: string, tail: string) => {
      applied.add('стыковой');
      return `${p1}${preserveInitialCase(w, `стыков${end}`)}${tail}`;
    }
  );
  out = out.replace(
    /(^|[^а-яё])(ослабленн(?:ая|ое|ые)|ослаблена)(\s+стыков(?:ые|ых)\s+болт)/gi,
    (match, p1: string, w: string, tail: string, offset: number, full: string) => {
      if (w.toLowerCase() === 'ослабленные') {
        const left = full.slice(Math.max(0, offset - 25), offset + p1.length);
        if (/(?:заменить|подтянуть|протянуть|закрепить|установить|выявлены|обнаружены)\s+$/i.test(left)) {
          return match;
        }
      }
      applied.add('ослаблены');
      return `${p1}${preserveInitialCase(w, 'ослаблены')}${tail}`;
    }
  );

  // 9. Stem replacements preserving inflections across common railway & ИССО terms
  const stemRules: Array<[RegExp, string, string]> = [
    [/(^|[^а-яё])(астряк|австряк|астрак|острик|острек|остряг|стряк|стряг)([а-яё]{0,3})(?=$|[^а-яё])/gi, 'остряк', 'остряк'],
    [/(^|[^а-яё])(кристовин|хрестовин|креставин)([а-яё]{0,3})(?=$|[^а-яё])/gi, 'крестовин', 'крестовина'],
    [/(^|[^а-яё])(усовник|условик|усовек|высовик|осовик|кусовик|усовык)([а-яё]{0,3})(?=$|[^а-яё])/gi, 'усовик', 'усовик'],
    [/(^|[^а-яё])(наклатк|наклаток)([а-яё]{0,3})(?=$|[^а-яё])/gi, 'накладк', 'накладка'],
    [/(^|[^а-яё])(выблеск|выплюск|выплиск|выплекс|выплес)([а-яё]{0,3})(?=$|[^а-яё])/gi, 'выплеск', 'выплеск'],
    [/(^|[^а-яё])(прасадк|просатк|присадк)([а-яё]{0,3})(?=$|[^а-яё])/gi, 'просадк', 'просадка'],
    [/(^|[^а-яё])(пирикос|перикос|перекоз)([а-яё]{0,3})(?=$|[^а-яё])/gi, 'перекос', 'перекос'],
    [/(^|[^а-яё])(рехтовк|рыхтовк|лихтовк|ректовк|рихтофк)([а-яё]{0,3})(?=$|[^а-яё])/gi, 'рихтовк', 'рихтовка'],
    [/(^|[^а-яё])(рехтов|рыхтов)(ат[ья]|ан[а-яё]{0,2})(?=$|[^а-яё])/gi, 'рихтов', 'рихтовка'],
    [/(^|[^а-яё])(подвивк|падбивк|подбифк)([а-яё]{0,3})(?=$|[^а-яё])/gi, 'подбивк', 'подбивка'],
    [/(^|[^а-яё])(переживк|перишивк|перешифк)([а-яё]{0,3})(?=$|[^а-яё])/gi, 'перешивк', 'перешивка'],
    [/(^|[^а-яё])(выпрафк)([а-яё]{0,3})(?=$|[^а-яё])/gi, 'выправк', 'выправка'],
    [/(^|[^а-яё])(шлефовк|шлифофк)([а-яё]{0,3})(?=$|[^а-яё])/gi, 'шлифовк', 'шлифовка'],
    [/(^|[^а-яё])(направк)([а-яё]{0,3})(?=$|[^а-яё])/gi, 'наплавк', 'наплавка'],
    [/(^|[^а-яё])(сердешник|серединчик|середичник)([а-яё]{0,3})(?=$|[^а-яё])/gi, 'сердечник', 'сердечник'],
    [/(^|[^а-яё])(кивет|кувет)([а-яё]{0,3})(?=$|[^а-яё])/gi, 'кювет', 'кювет'],
    [/(^|[^а-яё])(ипер|ипюр|эпир)([а-яё]{1,3})(?=$|[^а-яё])/gi, 'эпюр', 'эпюра'],
    [/(^|[^а-яё])(подферменик|подфермерник)([а-яё]{0,3})(?=$|[^а-яё])/gi, 'подферменник', 'подферменник'],
    [/(^|[^а-яё])(аголовок)([а-яё]{0,3})(?=$|[^а-яё])/gi, 'оголовок', 'оголовок'],
    [/(^|[^а-яё])(баласт|болласт)([а-яё]{0,4})(?=$|[^а-яё])/gi, 'балласт', 'балласт'],
    [/(^|[^а-яё])(клемн)([а-яё]{1,4})(?=$|[^а-яё])/gi, 'клеммн', 'клеммный'],
    [/(^|[^а-яё])(клем)(а|ы|у|е|ой|ам|ами|ах)(?=$|[^а-яё])/gi, 'клемм', 'клемма'],
    [/(^|[^а-яё])(кастыл)([а-яё]{1,4})(?=$|[^а-яё])/gi, 'костыл', 'костыль'],
    [/(^|[^а-яё])(шаблом)([а-яё]{0,3})(?=$|[^а-яё])/gi, 'шаблон', 'шаблон'],
    [/(^|[^а-яё])(астрожк|осторожк|острижк|остружк)([а-яё]{1,2})(?=$|[^а-яё])/gi, 'острожк', 'острожка'],
    [/(^|[^а-яё])(выкрашеван|выкрошиван)([а-яё]{1,3})(?=$|[^а-яё])/gi, 'выкрашиван', 'выкрашивание'],
    [/(^|[^а-яё])(вкладиш|кладиш|кладыш)([а-яё]{0,3})(?=$|[^а-яё])/gi, 'вкладыш', 'вкладыш'],
    [/(^|[^а-яё])(пандрок|пантрол)([а-яё]{0,2})(?=$|[^а-яё])/gi, 'Пандрол', 'Пандрол'],
    [/(^|[^а-яё])(правис|провиз|правес|пробес)([а-яё]{0,3})(?=$|[^а-яё])/gi, 'провис', 'провисы'],
    [/(^|[^а-яё])(башмок|бошмак)([а-яё]{0,3})(?=$|[^а-яё])/gi, 'башмак', 'башмак'],
    [/(^|[^а-яё])(падушк)([а-яё]{1,3})(?=$|[^а-яё])/gi, 'подушк', 'подушка'],
    [/(^|[^а-яё])(падкладк|подклатк|подклаток|падкладок)([а-яё]{0,3})(?=$|[^а-яё])/gi, 'подкладк', 'подкладка'],
    [/(^|[^а-яё])(пракладк|пракладок)([а-яё]{0,3})(?=$|[^а-яё])/gi, 'прокладк', 'прокладка'],
    [/(^|[^а-яё])(ребард|риборд)([а-яё]{1,3})(?=$|[^а-яё])/gi, 'реборд', 'реборда'],
    [/(^|[^а-яё])(струбцын|струпцин|струпцын)([а-яё]{1,3})(?=$|[^а-яё])/gi, 'струбцин', 'струбцина'],
    [/(^|[^а-яё])(гобарит|габорит)([а-яё]{0,3})(?=$|[^а-яё])/gi, 'габарит', 'габарит'],
    [/(^|[^а-яё])(горлавин|гарловин)([а-яё]{1,3})(?=$|[^а-яё])/gi, 'горловин', 'горловина'],
    [/(^|[^а-яё])(флюгерк|флюгорк)([а-яё]{1,3})(?=$|[^а-яё])/gi, 'флюгарк', 'флюгарка'],
    [/(^|[^а-яё])(ардинат)([а-яё]{1,3})(?=$|[^а-яё])/gi, 'ординат', 'ордината'],
    [/(^|[^а-яё])(буксавин|боксовин)([а-яё]{1,3})(?=$|[^а-яё])/gi, 'буксовин', 'буксовина'],
    [/(^|[^а-яё])(сидловин|седлавин)([а-яё]{1,3})(?=$|[^а-яё])/gi, 'седловин', 'седловина'],
    [/(^|[^а-яё])(дринаж)([а-яё]{0,3})(?=$|[^а-яё])/gi, 'дренаж', 'дренаж'],
    [/(^|[^а-яё])(порубачн|парубочн)([а-яё]{2,3})(?=$|[^а-яё])/gi, 'порубочн', 'порубочные'],
    [/(^|[^а-яё])(сухасто)([а-яё]{1,2})(?=$|[^а-яё])/gi, 'сухосто', 'сухостой'],
    [/(^|[^а-яё])(уровнител)([а-яё]{2,5})(?=$|[^а-яё])/gi, 'уравнител', 'уравнительный'],
    [/(^|[^а-яё])(тратуар)([а-яё]{0,4})(?=$|[^а-яё])/gi, 'тротуар', 'тротуар'],
    [/(^|[^а-яё])(перилл)([а-яё]{0,3})(?=$|[^а-яё])/gi, 'перил', 'перила'],
    [/(^|[^а-яё])(скальзун|кользун)([а-яё]{0,3})(?=$|[^а-яё])/gi, 'скользун', 'скользун'],
    [/(^|[^а-яё])(выбаин|выбойн)([а-яё]{1,3})(?=$|[^а-яё])/gi, 'выбоин', 'выбоина'],
    [/(^|[^а-яё])(палзун)([а-яё]{0,3})(?=$|[^а-яё])/gi, 'ползун', 'ползун'],
    [/(^|[^а-яё])(ослоени)([а-яё]{1,3})(?=$|[^а-яё])/gi, 'отслоени', 'отслоение'],
    [/(^|[^а-яё])(тарцов)([а-яё]{2,3})(?=$|[^а-яё])/gi, 'торцов', 'торцовая'],
    [/(^|[^а-яё])(анкарн)([а-яё]{2,3})(?=$|[^а-яё])/gi, 'анкерн', 'анкерный'],
    [/(^|[^а-яё])(резинокардов|резинокортов|резино-кордов)([а-яё]{2,3})(?=$|[^а-яё])/gi, 'резинокордов', 'резинокордовые'],
    [/(^|[^а-яё])(контр-угол)([а-яё]{1,4})(?=$|[^а-яё])/gi, 'контругол', 'контруголок'],
    [/(^|[^а-яё])(переездн)(ый)(?=\s+настил)/gi, 'переездн', 'переездной'],
    [/(^|[^а-яё])(декаэр|дикаэр)()(?:(?=$|[^а-яё]))/gi, 'ДКР', 'ДКР'],
    // v3.0 ИССО / ВСП / дефектоскопия all-case stem repairs
    [/(^|[^а-яё])(сплинт)([а-яё]{0,3})(?=$|[^а-яё])/gi, 'шплинт', 'шплинт'],
    [/(^|[^а-яё])(карози|корози)([а-яё]{1,3})(?=$|[^а-яё])/gi, 'коррози', 'коррозия'],
    [/(^|[^а-яё])(раслоени|раз\s+слоени)([а-яё]{1,3})(?=$|[^а-яё])/gi, 'расслоени', 'расслоение'],
    [/(^|[^а-яё])(пробоксовк)([а-яё]{1,2})(?=$|[^а-яё])/gi, 'пробуксовк', 'пробуксовка'],
    [/(^|[^а-яё])(тонел)([ьеяюи][а-яё]{0,2})(?=$|[^а-яё])/gi, 'тоннел', 'тоннель'],
    [/(^|[^а-яё])(ахранн)([а-яё]{2,3})(?=$|[^а-яё])/gi, 'охранн', 'охранный'],
    [/(^|[^а-яё])(прамоин)([а-яё]{1,3})(?=$|[^а-яё])/gi, 'промоин', 'промоина'],
    [/(^|[^а-яё])(мастов)([а-яё]{2,3})(?=\s+брус)/gi, 'мостов', 'мостовой брус'],
    [/(^|[^а-яё])(под\s+ферменн)([а-яё]{2,3})(?=$|[^а-яё])/gi, 'подферменн', 'подферменная'],
    [/(^|[^а-яё])(выщелачивань)([а-яё]{1,2})(?=$|[^а-яё])/gi, 'выщелачивани', 'выщелачивание'],
    // v3.4.0 stem rules from PTM/STM manuals & expert council (preserve all 6 cases!)
    [/(^|[^а-яё])(тарелочн)([а-яё]{2,3})(?=\s+шайб)/gi, 'тарельчат', 'тарельчатая шайба'],
    [/(^|[^а-яё])(пучин|пучен)(ые|ых|ым|ыми|ая|ой|ую)(?=\s+(?:подклад|карточ|костыл|горб))/gi, 'пучинн', 'пучинные'],
    [/(^|[^а-яё])(лапочн|лапат)([а-яё]{2,3})(?=\s+болт)/gi, 'лапчат', 'лапчатые болты'],
  ];

  for (const [re, canonStem, tag] of stemRules) {
    out = out.replace(re, (_m, p1: string, matchedStem: string, end: string) => {
      const mLow = matchedStem.toLowerCase();
      if (mLow === 'наклаток' && !end) {
        applied.add(tag);
        return `${p1}${preserveInitialCase(matchedStem, 'накладок')}`;
      }
      if ((mLow === 'подклаток' || mLow === 'падкладок') && !end) {
        applied.add(tag);
        return `${p1}${preserveInitialCase(matchedStem, 'подкладок')}`;
      }
      if (mLow === 'пракладок' && !end) {
        applied.add(tag);
        return `${p1}${preserveInitialCase(matchedStem, 'прокладок')}`;
      }
      if (mLow === 'переездн' && end.toLowerCase() === 'ый') {
        applied.add(tag);
        return `${p1}${preserveInitialCase(matchedStem, 'переездной')}`;
      }
      applied.add(tag);
      return `${p1}${preserveInitialCase(matchedStem, `${canonStem}${end}`)}`;
    });
  }

  // Case-accurate "заусениц*" -> "заусенец / заусенцы / заусенцев" (never produces broken "заусенц"!)
  const ZAUSEN_MAP: Record<string, string> = {
    заусеница: 'заусенец',
    заусеницы: 'заусенцы',
    заусениц: 'заусенцев',
    заусеницу: 'заусенец',
    заусеницей: 'заусенцем',
    заусеницам: 'заусенцам',
    заусеницами: 'заусенцами',
    заусеницах: 'заусенцах',
  };
  out = out.replace(
    /(^|[^а-яё])(заусениц(?:ами|ах|ам|ей|а|ы|у)?)(?=$|[^а-яё])/gi,
    (_m, p1: string, word: string) => {
      const rep = ZAUSEN_MAP[word.toLowerCase()];
      if (!rep) return `${p1}${word}`;
      applied.add('заусенцы');
      return `${p1}${preserveInitialCase(word, rep)}`;
    }
  );

  // Context-guarded folk ASR mishearings: "баланс" -> "балласт", "и пюре / пюре" -> "эпюра"
  if (/(недостат|выплеск|плеч|призм|откос|шпал|пути|путь|загрязн|пополн|подсып|щебн)/i.test(out)) {
    out = out.replace(
      /(^|[^а-яё])(баланс)([а-яё]{0,3})(?=$|[^а-яё])/gi,
      (_m, p1: string, w: string, end: string) => {
        applied.add('балласт');
        return `${p1}${preserveInitialCase(w, `балласт${end}`)}`;
      }
    );
  }
  // Also catches Apple iOS English slip "по pure" and vowel shifts "по пюрэ / по пире / по перу"
  out = out.replace(
    /(^|[^а-яёa-z])(по|нарушени[а-яё]*)\s+(?:и\s+)?(?:пюр[еэ]|pure|пир[еэ])(?=$|[^а-яёa-z])/gi,
    (_m, p1: string, prep: string) => {
      applied.add('эпюра');
      const form = prep.toLowerCase() === 'по' ? 'эпюре' : 'эпюры';
      return `${p1}${prep} ${form}`;
    }
  );
  if (/(шпал|установ|улож|разлож|пути|путь|стрелк|брус)/i.test(out)) {
    out = out.replace(
      /(^|[^а-яёa-z])(по)\s+(?:перу|пюре|пюрэ|pure|пире)(?=$|[^а-яёa-z])/gi,
      (_m, p1: string, prep: string) => {
        applied.add('эпюра');
        return `${p1}${prep} эпюре`;
      }
    );
  }
  // iPhone ASR Latin slip "pandrol" -> "Пандрол"
  out = out.replace(/(^|[^а-яёa-z])pandrol(?=$|[^а-яёa-z])/gi, '$1Пандрол');
  // iPhone ASR case agreement: "негодным деревянных шпал" -> "негодных деревянных шпал"
  out = out.replace(
    /(^|[^а-яё])(негодн)ым(\s+(?:деревянн|железобетонн|жб)[а-яё]*\s+шпал|\s+шпал)/gi,
    (_m, p1: string, w: string, tail: string) => {
      applied.add('негодных шпал');
      return `${p1}${preserveInitialCase(w, 'негодных')}${tail}`;
    }
  );
  // iPhone ASR drops initial "к-" or swaps "из" -> "с" in "куст из N шпал/брусьев":
  // "Уст из пяти негодных шпал" / "Кусты с трёх негодных брусьев" -> "куст из ..."
  out = out.replace(
    /(^|[^а-яё])(?:уст|пуст|густ|хруст|куст(?:ы|а|ов)?)(\s+(?:из|с)\s+(?:\d+|одного|двух|тр[её]х|четыр[её]х|пяти|шести|семи|восьми|девяти|десяти)\s+(?:(?:негодн|гнил|деревянн|железобетонн|переводн|мостов|жб)[а-яё]*\s+){0,2}(?:шпал|брус))/gi,
    (full, p1: string, tail: string) => {
      const orig = full.slice(p1.length);
      const fixedTail = tail.replace(/^(\s+)с(\s+)/i, '$1из$2');
      const rep = `${preserveInitialCase(orig, 'куст')}${fixedTail}`;
      if (orig === rep) return full;
      applied.add('куст из');
      return `${p1}${rep}`;
    }
  );
  // iPhone ASR splits "двести двадцатый километр" into "две двадцатый / две 20-й километр" -> "двести ... км"
  out = out.replace(
    /(^|[^а-яёa-z0-9])две\s+(двадцат|тридцат|сорок|пятьдесят|шестьдесят|семьдесят|восемьдесят|девяност)([а-яё]*\s+(?:км|километр))/gi,
    (full, p1: string, tens: string, tail: string) => {
      const orig = full.slice(p1.length);
      applied.add('200+ км');
      return `${p1}${preserveInitialCase(orig, 'двести')} ${tens}${tail}`;
    }
  );
  out = out.replace(
    /(^|[^а-яёa-z0-9])две\s+(\d{2})(?:-?(?:й|ый|ой|го|му|м|ом))?\s*(?:км|километр[а-яё]*)(?=$|[^а-яёa-z0-9])/gi,
    (_m, p1: string, twoDigits: string) => {
      applied.add(`2${twoDigits} км`);
      return `${p1}2${twoDigits} км`;
    }
  );
  // "дозор 24 мм" / "стыковой дозор" -> "зазор"
  out = out.replace(
    /(^|[^а-яё])(дозор)([а-яё]{0,3})(?=\s+(?:\d+|в\s+стык|рельс|контррельс))/gi,
    (_m, p1: string, w: string, end: string) => {
      applied.add('зазор');
      return `${p1}${preserveInitialCase(w, `зазор${end}`)}`;
    }
  );

  // Explicit multi-word folk ASR mishearings preserving case & inflection
  // "противо угон*" / "против угона" -> "противоугон*"
  out = out.replace(
    /(^|[^а-яё])(противо\s+угон|против\s+угон)([а-яё]{0,3})(?=$|[^а-яё])/gi,
    (_m, p1: string, w: string, end: string) => {
      applied.add('противоугон');
      return `${p1}${preserveInitialCase(w, `противоугон${end}`)}`;
    }
  );
  // "креста вины / креста вина / креста вине" -> "крестовин*"
  out = out.replace(
    /(^|[^а-яё])(креста\s+вин)([а-яё]{1,2})(?=$|[^а-яё])/gi,
    (_m, p1: string, w: string, end: string) => {
      applied.add('крестовина');
      return `${p1}${preserveInitialCase(w, `крестовин${end}`)}`;
    }
  );
  // "за мыкатель*" -> "замыкатель*", "на плыв*" -> "наплыв*", "седла/седло вина" -> "седловина"
  out = out.replace(
    /(^|[^а-яё])(за\s+мыкател)([а-яё]{1,3})(?=$|[^а-яё])/gi,
    (_m, p1: string, w: string, end: string) => {
      applied.add('замыкатель');
      return `${p1}${preserveInitialCase(w, `замыкател${end}`)}`;
    }
  );
  out = out.replace(
    /(^|[^а-яё])(на\s+плыв)([а-яё]{0,3})(?=$|[^а-яё])/gi,
    (_m, p1: string, w: string, end: string) => {
      applied.add('наплыв');
      return `${p1}${preserveInitialCase(w, `наплыв${end}`)}`;
    }
  );
  out = out.replace(
    /(^|[^а-яё])(седл[ао]\s+вин)([а-яё]{1,2})(?=$|[^а-яё])/gi,
    (_m, p1: string, w: string, end: string) => {
      applied.add('седловина');
      return `${p1}${preserveInitialCase(w, `седловин${end}`)}`;
    }
  );
  // "провес/провеса/провесы" -> "провис/провиса/провисы" near sleepers/beams/joints/track
  // (NEVER corrupt contact-wire "провес контактного провода"!)
  if (
    /(шпал|брус|стык|пути|путь|стрелк|сп(?=$|[^а-яё])|крестовин|остряк|рельс|на\s+\d+)/i.test(out) &&
    !/(провод|трос|кабел|контактн|лэп|эчк)/i.test(out)
  ) {
    out = out.replace(
      /(^|[^а-яё])провес(ы|ов|ах|ам|ами|а|у|е)?(?=$|[^а-яё])/gi,
      (full, p1: string, end: string | undefined) => {
        const orig = full.slice(p1.length);
        applied.add('провисы');
        return `${p1}${preserveInitialCase(orig, `провис${end ?? ''}`)}`;
      }
    );
  }
  // Railway genitive plural: "брусов" -> "брусьев"
  out = out.replace(
    /(^|[^а-яё])брусов(?=$|[^а-яё])/gi,
    (full, p1: string) => {
      const orig = full.slice(p1.length);
      applied.add('брусьев');
      return `${p1}${preserveInitialCase(orig, 'брусьев')}`;
    }
  );
  out = out.replace(
    /(^|[^а-яё])((?:по|неприлегани[а-яё]*\s+по|износ\s+по|зазор\s+по)\s+)(строжк)([а-яё]{1,2})(?=$|[^а-яё])/gi,
    (_m, p1: string, anchor: string, w: string, end: string) => {
      applied.add('острожка');
      return `${p1}${anchor}${preserveInitialCase(w, `острожк${end}`)}`;
    }
  );
  // "усик/усика/усике" -> "усовик*" ONLY near turnout/defect anchors (with optional левого/правого)
  out = out.replace(
    /(^|[^а-яё])((?:выкрашивани[а-яё]*|накат[а-яё]*|износ[а-яё]*|трещин[а-яё]*|наплавк[а-яё]*|скол|в\s+крестовин[а-яё]*|болт[а-яё]*)\s+(?:(?:левого|правого)\s+)?)(усик)([а-яё]{0,3})(?=$|[^а-яё])/gi,
    (_m, p1: string, anchor: string, w: string, end: string) => {
      applied.add('усовик');
      return `${p1}${anchor}${preserveInitialCase(w, `усовик${end}`)}`;
    }
  );

  // Additional PCh / ПТЭ / ПУ-28 / ПУ-29 multi-word folk ASR mishearings
  // "изо стык / из остык / и за стык / из-за стыка" -> "изостык*"
  out = out.replace(
    /(^|[^а-яё])(?:из\s+остык|и\s+за\s+стык|и\s+застык|изо\s+стык|иза\s+стык|изо\s+стек|из-за\s+стык)([а-яё]{0,3})(?=$|[^а-яё])/gi,
    (full, p1: string, end: string) => {
      const orig = full.slice(p1.length);
      applied.add('изостык');
      return `${p1}${preserveInitialCase(orig, `изостык${end}`)}`;
    }
  );
  // "без стыковой" / "без тыковой" -> "бесстыковой" (NEVER breaks "без стыковых болтов / накладок"!)
  out = out.replace(
    /(^|[^а-яё])без\s+(?:стыков|тыков)([а-яё]{2,3})(?!\s+(?:болт|накладк|зазор|соединител|шайб|гаек|гайк))(?=$|[^а-яё])/gi,
    (full, p1: string, end: string) => {
      const orig = full.slice(p1.length);
      applied.add('бесстыковой');
      return `${p1}${preserveInitialCase(orig, `бесстыков${end}`)}`;
    }
  );
  // "двух ветковая шайба" -> "двухвитковая шайба", "резино кордовые" -> "резинокордовые"
  out = out.replace(
    /(^|[^а-яё])двух\s+ветков([а-яё]{2,3})(\s+шайб[а-яё]*)/gi,
    (full, p1: string, end: string, tail: string) => {
      const orig = full.slice(p1.length);
      applied.add('двухвитковая шайба');
      return `${p1}${preserveInitialCase(orig, `двухвитков${end}`)}${tail}`;
    }
  );
  out = out.replace(
    /(^|[^а-яё])резино\s+кордов([а-яё]{2,3})(?=$|[^а-яё])/gi,
    (full, p1: string, end: string) => {
      const orig = full.slice(p1.length);
      applied.add('резинокордовые');
      return `${p1}${preserveInitialCase(orig, `резинокордов${end}`)}`;
    }
  );
  // "противо шерстн*" / "противошерсн*" -> "противошёрстн*", "по шерстн*" / "пошерсн*" -> "пошёрстн*"
  out = out.replace(
    /(^|[^а-яё])противо\s?ш[её]рс[т]?н([а-яё]{2,3})(?=$|[^а-яё])/gi,
    (full, p1: string, end: string) => {
      const orig = full.slice(p1.length);
      const rep = preserveInitialCase(orig, `противошёрстн${end}`);
      if (orig === rep) return full;
      applied.add('противошёрстный');
      return `${p1}${rep}`;
    }
  );
  out = out.replace(
    /(^|[^а-яё])по\s?ш[её]рс[т]?н([а-яё]{2,3})(?=\s+(?:направлени|движени|стрелк))/gi,
    (full, p1: string, end: string) => {
      const orig = full.slice(p1.length);
      const rep = preserveInitialCase(orig, `пошёрстн${end}`);
      if (orig === rep) return full;
      applied.add('пошёрстный');
      return `${p1}${rep}`;
    }
  );
  // "жалоба / жалобов" -> "жёлоб / желоба / желобов" ONLY in switch/crossing/cleaning context
  // (NEVER corrupts "жалоба машиниста / жителей / пассажиров"!)
  if (/(крестовин|контррельс|переезд|стрелк|уширен|сужен|очист|загрязн|забит|ширин)/i.test(out)) {
    out = out.replace(
      /(^|[^а-яё])жалоб(ов|ах|ам|ами|а|ы|у|е)(?!\s+(?:машинист|жител|пассажир|водител|локомотив|бригад|граждан|на\s+))(?=$|[^а-яё])/gi,
      (full, p1: string, end: string, offset: number, str: string) => {
        const orig = full.slice(p1.length);
        const left = str.slice(Math.max(0, offset - 24), offset);
        if (/(?:поступил|от\s+(?:жител|машинист|граждан))\s*$/i.test(left)) {
          return full;
        }
        const e = end.toLowerCase();
        const rep =
          e === 'ы'
            ? /(?:уширен|сужен|ширин)/i.test(left)
              ? 'жёлоба'
              : 'желоба'
            : e === 'е'
              ? 'жёлобе'
              : e === 'у'
                ? 'жёлобу'
                : e === 'а'
                  ? 'желоба'
                  : `желоб${e}`;
        applied.add('жёлоб');
        return `${p1}${preserveInitialCase(orig, rep)}`;
      }
    );
  }
  // "огон остряка / пути / плети" -> "угон ..."
  out = out.replace(
    /(^|[^а-яё])огон(\s+(?:остряк|рамн|пути|плети|рельс))/gi,
    (full, p1: string, tail: string) => {
      const orig = full.slice(p1.length);
      applied.add('угон');
      return `${p1}${preserveInitialCase(orig, 'угон')}${tail}`;
    }
  );

  // Systematic compound & prefix-split repairs (inflection-preserving across all Russian cases!)
  const splitCompoundRules: Array<[RegExp, string, string]> = [
    [/(^|[^а-яё])(?:водо|вода)\s+отвод([а-яё]{0,4})(?=$|[^а-яё])/gi, 'водоотвод', 'водоотвод'],
    [/(^|[^а-яё])(?:водо|вода)\s+пропускн([а-яё]{2,3})(?=$|[^а-яё])/gi, 'водопропускн', 'водопропускная'],
    [/(^|[^а-яё])(?:под|пад)\s+рельсов([а-яё]{2,3})(?=$|[^а-яё])/gi, 'подрельсов', 'подрельсовый'],
    [/(^|[^а-яё])на\s+(?:шпальн|спальн)([а-яё]{2,3})(?=$|[^а-яё])/gi, 'нашпальн', 'нашпальная'],
    [/(^|[^а-яё])(?:клее|клей|клея)\s+болтов([а-яё]{2,3})(?=$|[^а-яё])/gi, 'клееболтов', 'клееболтовой'],
    [/(^|[^а-яё])(?:колесо|кол[её]са)\s+сбрасывающ([а-яё]{2,3})(?=$|[^а-яё])/gi, 'колесосбрасывающ', 'колесосбрасывающий'],
    [/(^|[^а-яё])(?:рельсо|рельса)\s+шпальн([а-яё]{2,3})(?=$|[^а-яё])/gi, 'рельсошпальн', 'рельсошпальная'],
    [/(^|[^а-яё])(?:рельсо|рельса)\s+смазывател([а-яё]{1,3})(?=$|[^а-яё])/gi, 'рельсосмазывател', 'рельсосмазыватель'],
    [/(^|[^а-яё])электро\s+привод([а-яё]{0,3})(?=$|[^а-яё])/gi, 'электропривод', 'электропривод'],
    [/(^|[^а-яё])меж(?:ду)?\s+остряков([а-яё]{2,3})(?=$|[^а-яё])/gi, 'межостряков', 'межостряковая'],
    [/(^|[^а-яё])гидр[оа]\s+изоляци([а-яё]{1,3})(?=$|[^а-яё])/gi, 'гидроизоляци', 'гидроизоляция'],
    [/(^|[^а-яё])(?:зем|зим)\s+полотн([а-яё]{1,2})(?=$|[^а-яё])/gi, 'земполотн', 'земполотно'],
    [/(^|[^а-яё])(?:контр|контур|контроль)\s+банкет([а-яё]{0,3})(?=$|[^а-яё])/gi, 'контрбанкет', 'контрбанкет'],
    [/(^|[^а-яё])(?:контр|контур|контроль)\s+угол(ок|ка|ку|ке|ки|ков|кам|ками)?(?=$|[^а-яё])/gi, 'контругол', 'контруголок'],
    [/(^|[^а-яё])(?:пути|путе)\s+провод([а-яё]{0,3})(?=$|[^а-яё])/gi, 'путепровод', 'путепровод'],
    [/(^|[^а-яё])под\s+фермен?н?ик([а-яё]{0,3})(?=$|[^а-яё])/gi, 'подферменник', 'подферменник'],
    [/(^|[^а-яё])(?:моно|мона)\s+регулятор([а-яё]{0,3})(?=$|[^а-яё])/gi, 'монорегулятор', 'монорегулятор'],
    [/(^|[^а-яё])между\s+пут(?:ь|и)([еяю])(?=$|[^а-яё])/gi, 'междупуть', 'междупутье'],
    [/(^|[^а-яё])за\s+крестовинн([а-яё]{2,3})(?=$|[^а-яё])/gi, 'закрестовинн', 'закрестовинная'],
    [/(^|[^а-яё])не\s+прил[еи]гани([а-яё]{1,3})(?=$|[^а-яё])/gi, 'неприлегани', 'неприлегание'],
    [/(^|[^а-яё])под\s+мыв([а-яё]{0,3})(?=$|[^а-яё])/gi, 'подмыв', 'подмыв'],
    [/(^|[^а-яё])сухо\s+сто([йяюе])(?=$|[^а-яё])/gi, 'сухосто', 'сухостой'],
    [/(^|[^а-яё])алюмо\s+термитн([а-яё]{2,3})(?=$|[^а-яё])/gi, 'алюмотермитн', 'алюмотермитный'],
    [/(^|[^а-яё])(?:железо|железа)\s+бетонн([а-яё]{2,3})(?=$|[^а-яё])/gi, 'железобетонн', 'железобетонный'],
    // Prefix-to-preposition splits (0% FP — guarded against ИССО masonry "на кладке устоя"!)
    [/(^|[^а-яё])у\s+совик([а-яё]{0,3})(?=$|[^а-яё])/gi, 'усовик', 'усовик'],
    [/(^|[^а-яё])под\s+кладк([аие]|ой|ам|ами|ах)(?=$|[^а-яё])/gi, 'подкладк', 'подкладка'],
    [/(^|[^а-яё])под\s+кладку(?!\s+(?:усто|опор|стен|мост|труб))(?=$|[^а-яё])/gi, 'подкладку', 'подкладка'],
    [/(^|[^а-яё])под\s+кладок(?=$|[^а-яё])/gi, 'подкладок', 'подкладка'],
    [/(^|[^а-яё])на\s+кладк([аи]|ам|ами|ах)(?=$|[^а-яё])/gi, 'накладк', 'накладка'],
    [/(^|[^а-яё])на\s+кладок(?=$|[^а-яё])/gi, 'накладок', 'накладка'],
    [/(^|[^а-яё])про\s+кладк([аиуе]|ой|ам|ами|ах)(?=$|[^а-яё])/gi, 'прокладк', 'прокладка'],
    [/(^|[^а-яё])про\s+кладок(?=$|[^а-яё])/gi, 'прокладок', 'прокладка'],
    [/(^|[^а-яё])пере\s+(?:кос|коз)([а-яё]{0,3})(?=$|[^а-яё])/gi, 'перекос', 'перекос'],
    [/(^|[^а-яё])пере\s+шивк([а-яё]{1,3})(?=$|[^а-яё])/gi, 'перешивк', 'перешивка'],
    [/(^|[^а-яё])про\s+садк([а-яё]{1,3})(?=$|[^а-яё])/gi, 'просадк', 'просадка'],
    [/(^|[^а-яё])про\s+садок(?=$|[^а-яё])/gi, 'просадок', 'просадка'],
    [/(^|[^а-яё])вы\s+плеск([а-яё]{0,3})(?=$|[^а-яё])/gi, 'выплеск', 'выплеск'],
    [/(^|[^а-яё])вы\s+крашивани([а-яё]{1,3})(?=$|[^а-яё])/gi, 'выкрашивани', 'выкрашивание'],
    [/(^|[^а-яё])под\s+бивк([а-яё]{1,3})(?=$|[^а-яё])/gi, 'подбивк', 'подбивка'],
    [/(^|[^а-яё])вы\s+правк([а-яё]{1,3})(?=$|[^а-яё])/gi, 'выправк', 'выправка'],
    [/(^|[^а-яё])на\s+плавк([а-яё]{1,3})(?=$|[^а-яё])/gi, 'наплавк', 'наплавка'],
    [/(^|[^а-яё])на\s+кат([аыуе]?|ов|ами|ах)(?=$|[^а-яё])/gi, 'накат', 'накат'],
    [/(^|[^а-яё])под\s+рез([а-яё]{0,3})(?=$|[^а-яё])/gi, 'подрез', 'подрез'],
    [/(^|[^а-яё])от\s+слоени([а-яё]{1,3})(?=$|[^а-яё])/gi, 'отслоени', 'отслоение'],
    [/(^|[^а-яё])про\s+вис([а-яё]{0,3})(?=$|[^а-яё])/gi, 'провис', 'провисы'],
    [/(^|[^а-яё])у\s+ширени([а-яё]{1,3})(?=$|[^а-яё])/gi, 'уширени', 'уширение'],
    [/(^|[^а-яё])за\s+иливани([а-яё]{1,3})(?=$|[^а-яё])/gi, 'заиливани', 'заиливание'],
    [/(^|[^а-яё])кю\s+вет([а-яё]{0,3})(?=$|[^а-яё])/gi, 'кювет', 'кювет'],
    [/(^|[^а-яё])сколь\s+зун([а-яё]{0,3})(?=$|[^а-яё])/gi, 'скользун', 'скользун'],
    [/(^|[^а-яё])в\s+кладыш([а-яё]{0,3})(?=$|[^а-яё])/gi, 'вкладыш', 'вкладыш'],
    [/(^|[^а-яё])(?:под\s+уклонк|поду\s+клонк)([а-яё]{1,2})(?=$|[^а-яё])/gi, 'подуклонк', 'подуклонка'],
  ];

  for (const [re, canonStem, tag] of splitCompoundRules) {
    out = out.replace(re, (full, p1: string, end: string | undefined) => {
      const orig = full.slice(p1.length);
      applied.add(tag);
      return `${p1}${preserveInitialCase(orig, `${canonStem}${end ?? ''}`)}`;
    });
  }

  // Case-preserving hyphenation: "шуруп дюбель / дебель / дубель / дюпель" -> "шуруп*-дюбел*"
  out = out.replace(
    /(^|[^а-яё])(шуруп[а-яё]{0,2})\s+(?:дюб|деб|дуб|дюп)ел([а-яё]{1,3})(?=$|[^а-яё])/gi,
    (_m, p1: string, w1: string, end: string) => {
      applied.add('шуруп-дюбель');
      return `${p1}${w1}-дюбел${end}`;
    }
  );

  // "ЖБ шпалы/брусья/плиты/опоры/лотки/трубы" (all cases)
  out = out.replace(
    /(^|[^а-яё])(?:жэ\s+бэ|ж\s+б|жб)(\s+(?:шпал|брус|плит|опор|лотк|лоток|труб|прол[её]т|мост|сва))/gi,
    (_m, p1: string, tail: string) => {
      applied.add('ЖБ');
      return `${p1}ЖБ${tail}`;
    }
  );

  // Expert PCh field ASR mishearings (strictly context-guarded -> 0% false positives!)
  // "спальные/швальные ящики" -> "шпальные ящики"
  out = out.replace(
    /(^|[^а-яё])(?:спальн|швальн)([а-яё]{2,3})(\s+ящик[а-яё]{0,3})/gi,
    (full, p1: string, end: string, tail: string) => {
      const orig = full.slice(p1.length);
      applied.add('шпальные ящики');
      return `${p1}${preserveInitialCase(orig, `шпальн${end}`)}${tail}`;
    }
  );
  // "предельный/пикетный столик(и)" -> "предельный/пикетный столбик(и)"
  out = out.replace(
    /(^|[^а-яё])((?:предельн|придельн|пикетн|пекетн)[а-яё]{2,3}\s+)столик([а-яё]{0,3})(?=$|[^а-яё])/gi,
    (_m, p1: string, adj: string, end: string) => {
      const fixedAdj = adj.replace(/^придельн/i, (s) => preserveInitialCase(s, 'предельн')).replace(/^пекетн/i, (s) => preserveInitialCase(s, 'пикетн'));
      applied.add('столбик');
      return `${p1}${fixedAdj}столбик${end}`;
    }
  );
  // "путинные/пученые/пучиные карточки/горб" -> "пучинные карточки / пучинный горб"
  out = out.replace(
    /(^|[^а-яё])(?:путинн|пученн|пучен|пучин)([а-яё]{2,3})(\s+(?:карточк|горб))/gi,
    (full, p1: string, end: string, tail: string) => {
      const orig = full.slice(p1.length);
      applied.add('пучинные');
      return `${p1}${preserveInitialCase(orig, `пучинн${end}`)}${tail}`;
    }
  );
  // "маячная/моечная/маечная спала/шпала" -> "маячная шпала"
  out = out.replace(
    /(^|[^а-яё])(маячн|моечн|маечн)([а-яё]{2,3})\s+(?:спал|шпал)([а-яё]{0,3})(?=$|[^а-яё])/gi,
    (full, p1: string, _w: string, adjEnd: string, nounEnd: string) => {
      const orig = full.slice(p1.length);
      const rep = preserveInitialCase(orig, `маячн${adjEnd} шпал${nounEnd}`);
      if (orig === rep) return full;
      applied.add('маячная шпала');
      return `${p1}${rep}`;
    }
  );
  // "приводной брус / переводные бруса" -> "переводной брус / переводные брусья"
  out = out.replace(
    /(^|[^а-яё])приводн([а-яё]{2,3})(\s+брус[а-яё]{0,4})/gi,
    (full, p1: string, end: string, tail: string) => {
      const orig = full.slice(p1.length);
      applied.add('переводной брус');
      return `${p1}${preserveInitialCase(orig, `переводн${end}`)}${tail}`;
    }
  );
  out = out.replace(
    /(^|[^а-яё])((?:переводн|мостов|отбойн|охранн)ые\s+)бруса(?=$|[^а-яё])/gi,
    (_m, p1: string, adj: string) => {
      applied.add('брусья');
      return `${p1}${adj}брусья`;
    }
  );
  // "выход/добивка/добить костей/кости" -> "костылей/костыли"
  out = out.replace(
    /(^|[^а-яё])((?:выход|добивк[аеу]|добит[ья]|забит[ья]|отсутстви[ея]|выдерг[а-яё]*)\s+)кост(ей|и)(?=$|[^а-яё])/gi,
    (_m, p1: string, anchor: string, end: string) => {
      applied.add('костыли');
      return `${p1}${anchor}${end.toLowerCase() === 'ей' ? 'костылей' : 'костыли'}`;
    }
  );
  // "пережить колею/путь/стрелку" -> "перешить ...", "направить крестовину/сердечник/усовик/остряк" -> "наплавить ..."
  out = out.replace(
    /(^|[^а-яё])пережить(\s+(?:колею|путь|стрелк[уае]|перевод))/gi,
    (full, p1: string, tail: string) => {
      const orig = full.slice(p1.length);
      applied.add('перешить');
      return `${p1}${preserveInitialCase(orig, 'перешить')}${tail}`;
    }
  );
  out = out.replace(
    /(^|[^а-яё])направить(\s+(?:крестовин[уе]|сердечник|усовик|остряк|рельс|стык))/gi,
    (full, p1: string, tail: string) => {
      const orig = full.slice(p1.length);
      applied.add('наплавить');
      return `${p1}${preserveInitialCase(orig, 'наплавить')}${tail}`;
    }
  );
  // "разгон/разгонка/слитой/нулевой дозор(ов/ы)" / "слитые заборы" -> "зазор..."
  out = out.replace(
    /(^|[^а-яё])((?:разгон(?:к[аеу])?|слит[а-яё]{2,3}|нулев[а-яё]{2,3}|растянут[а-яё]{2,3}|стыков[а-яё]{2,3})\s+)(?:дозор|забор)([а-яё]{0,3})(?=$|[^а-яё])/gi,
    (_m, p1: string, anchor: string, end: string) => {
      applied.add('зазор');
      return `${p1}${anchor}зазор${end}`;
    }
  );
  // "под рельсами прокладка" -> "подрельсовая прокладка", "на спальне прокладка" -> "нашпальная прокладка"
  out = out.replace(
    /(^|[^а-яё])под\s+рельсами\s+(прокладк[а-яё]{1,2})(?=$|[^а-яё])/gi,
    (full, p1: string, noun: string) => {
      const orig = full.slice(p1.length);
      applied.add('подрельсовая прокладка');
      return `${p1}${preserveInitialCase(orig, 'подрельсовая')} ${noun}`;
    }
  );
  out = out.replace(
    /(^|[^а-яё])на\s+спальне\s+(прокладк[а-яё]{1,2})(?=$|[^а-яё])/gi,
    (full, p1: string, noun: string) => {
      const orig = full.slice(p1.length);
      applied.add('нашпальная прокладка');
      return `${p1}${preserveInitialCase(orig, 'нашпальная')} ${noun}`;
    }
  );

  // ---------- v3.4.0: CONTEXT-GATED KEYBOARD TRAPS, ACT VERBS & GRAMMAR ----------

  // 1. Context-gated keyboard ASR traps (strictly gated so common words stay intact!)
  // "снятие головки рельса / в стыке / сердечника / усовика / конца рельса" -> "смятие ..." (NEVER "снятие ограничения"!)
  out = out.replace(
    /(^|[^а-яё])сняти(е|я|ю|ем|и)(\s+(?:головк[а-яё]*|конц[а-яё]*\s+рельс|в\s+стык[а-яё]*|сердечник[а-яё]*|усовик[а-яё]*|остряк[а-яё]*|рельс[а-яё]*))(?=$|[^а-яё])/gi,
    (_m, p1: string, end: string, tail: string) => {
      const orig = _m.slice(p1.length);
      applied.add('смятие');
      return `${p1}${preserveInitialCase(orig, `смяти${end}`)}${tail}`;
    }
  );
  // "выкашивание металла / сердечника / усовика / остряка / головки" -> "выкрашивание ..."
  out = out.replace(
    /(^|[^а-яё])выкашивани(е|я|ю|ем|и)(\s+(?:металл[а-яё]*|сердечник[а-яё]*|усовик[а-яё]*|остряк[а-яё]*|головк[а-яё]*|в\s+усовик|в\s+сердечник|на\s+головк))(?=$|[^а-яё])/gi,
    (_m, p1: string, end: string, tail: string) => {
      const orig = _m.slice(p1.length);
      applied.add('выкрашивание');
      return `${p1}${preserveInitialCase(orig, `выкрашивани${end}`)}${tail}`;
    }
  );
  // "заливание лотка / трубы / кювета / оголовка / дренажа" -> "заиливание ..."
  out = out.replace(
    /(^|[^а-яё])заливани(е|я|ю|ем|и)(\s+(?:лотк[а-яё]*|труб[а-яё]*|кювет[а-яё]*|оголовк[а-яё]*|дренаж[а-яё]*|канав[а-яё]*))(?=$|[^а-яё])/gi,
    (_m, p1: string, end: string, tail: string) => {
      const orig = _m.slice(p1.length);
      applied.add('заиливание');
      return `${p1}${preserveInitialCase(orig, `заиливани${end}`)}${tail}`;
    }
  );
  // "природная / приводная кривая" -> "переводная кривая"
  out = out.replace(
    /(^|[^а-яё])при(?:родн|водн)([а-яё]{2,3})(\s+крив[а-яё]{2,3})(?=$|[^а-яё])/gi,
    (_m, p1: string, end: string, tail: string) => {
      const orig = _m.slice(p1.length);
      applied.add('переводная кривая');
      return `${p1}${preserveInitialCase(orig, `переводн${end}`)}${tail}`;
    }
  );
  // "на участке до добить костыли / костыльного скрепления" -> "на участке ДО ..." (never "до 5 км")
  out = out.replace(
    /(^|[^а-яё])(на\s+участк[а-яё]+\s+)до(\s+(?:добит|забит|замен|костыл|шпал|подклад|шайб|скреплен))/gi,
    (_m, p1: string, left: string, tail: string) => {
      applied.add('ДО');
      return `${p1}${left}ДО${tail}`;
    }
  );

  // v3.4.1: Real iPhone offline keyboard traps observed in live 20-phrase test
  // "по ПВ" in measurement/wear context -> "по ПШВ" (and "7 м по ПШВ" -> "7 мм по ПШВ", since ПШВ measures in mm!)
  if (/(?:износ|промер|шаблон|остряк|рельс|крестовин|коле[яию]|мм|\d+\s*м(?=$|[^а-яё]))/i.test(out)) {
    out = out.replace(
      /(^|[^а-яё])по\s+пв(?=$|[^а-яё0-9])/gi,
      (_m, p1: string) => {
        applied.add('по ПШВ');
        return `${p1}по ПШВ`;
      }
    );
  }
  out = out.replace(
    /(^|[^а-яёa-z0-9])(\d+(?:[.,]\d+)?)\s*м(\s+по\s+пшв?)(?=$|[^а-яё0-9])/gi,
    (_m, p1: string, num: string, tail: string) => {
      applied.add(`${num} мм`);
      return `${p1}${num} мм${tail}`;
    }
  );
  // "по строке" near switch blade / wear -> "по острожке"
  if (/(?:остряк|неприлеган|износ|рамн|стрелк|отставан)/i.test(out)) {
    out = out.replace(
      /(^|[^а-яё])по\s+строке(?=$|[^а-яё])/gi,
      (_m, p1: string) => {
        applied.add('по острожке');
        return `${p1}по острожке`;
      }
    );
  }
  // "потянуть тягу / болты / гайки / клеммы / шурупы" -> "подтянуть ..."
  out = out.replace(
    /(^|[^а-яё])потянуть(\s+(?:рабоч[а-яё]*|контрольн[а-яё]*|межостряков[а-яё]*|тяг[а-яё]*|болт[а-яё]*|гайк[а-яё]*|клемм[а-яё]*|шуруп[а-яё]*|скреплени[а-яё]*))/gi,
    (_m, p1: string, tail: string) => {
      const orig = _m.slice(p1.length);
      applied.add('подтянуть');
      return `${p1}${preserveInitialCase(orig, 'подтянуть')}${tail}`;
    }
  );
  // "пример по ПШВ / 1472 / 1540" -> "промер ..."
  out = out.replace(
    /(^|[^а-яё])пример(\s+(?:по\s+пшв?|по\s+шаблон|попы\s+sv|14\d{2}|15\d{2}))/gi,
    (_m, p1: string, tail: string) => {
      const orig = _m.slice(p1.length);
      applied.add('промер');
      return `${p1}${preserveInitialCase(orig, 'промер')}${tail}`;
    }
  );
  // "жлоба" / "жлоб" near guard rail / frog / crossing -> "жёлоба" / "жёлоб"
  if (/(?:контррельс|крестовин|настил|переезд|горл|уширен|сужен|очист)/i.test(out)) {
    out = out.replace(
      /(^|[^а-яё])жлоб(а|е|у|ы|ов|ах)?(?=$|[^а-яё])/gi,
      (_m, p1: string, end: string | undefined) => {
        applied.add('жёлоб');
        return `${p1}жёлоб${end ?? ''}`;
      }
    );
  }
  // "отбивка" near track tamping/alignment -> "подбивка" ("рихтовка отбивка" -> "рихтовка и подбивка")
  out = out.replace(
    /(^|[^а-яё])(рихтовк[аеу])\s+отбивк(а|е|у|ой)(?=$|[^а-яё])/gi,
    (_m, p1: string, rih: string, end: string) => {
      applied.add('подбивка');
      return `${p1}${rih} и подбивк${end}`;
    }
  );
  if (/(?:рихтовк|крив|стрелк|шпал|брус|путь|пути|выправк)/i.test(out)) {
    out = out.replace(
      /(^|[^а-яё])отбивк(а|е|у|ой)(?=$|[^а-яё])/gi,
      (_m, p1: string, end: string) => {
        applied.add('подбивка');
        return `${p1}подбивк${end}`;
      }
    );
  }
  // "с НКД" / "НКД" near КБС / insulated joint / mm -> "накат"
  if (/(?:кбс|изостык|затык|стык|крестовин|усовик|сердечник|\d+\s*мм)/i.test(out)) {
    out = out.replace(
      /(^|[^а-яё])(?:с\s+)?нкд(?=\s+\d)/gi,
      (_m, p1: string) => {
        applied.add('накат');
        return `${p1}накат`;
      }
    );
  }
  // "шарика 148 мм" -> "шаг остряка 148 мм" (strictly within switch throw range 120..175!)
  out = out.replace(
    /(^|[^а-яё])шарика(\s+(?:1[2-7]\d)(?:\s*мм)?)(?=$|[^а-яё0-9])/gi,
    (_m, p1: string, numTail: string) => {
      applied.add('шаг остряка');
      return `${p1}шаг остряка${numTail}`;
    }
  );
  // "под рисовые" near pads/fasteners -> "подрельсовые"
  if (/(?:проклад|нашпальн|шпал|скреплен|замен)/i.test(out)) {
    out = out.replace(
      /(^|[^а-яё])под\s+рисов(ые|ых|ую|ая)(?=$|[^а-яё])/gi,
      (_m, p1: string, end: string) => {
        applied.add('подрельсовые');
        return `${p1}подрельсов${end}`;
      }
    );
  }
  // "растянуты стыкового зазор" / "стыкового зазор" / "на скрепления АРС..." / "сбитая ординаты"
  out = out.replace(
    /(^|[^а-яё])растянуты\s+стыков(?:ого|ой)\s+зазор(?=$|[^а-яё])/gi,
    (_m, p1: string) => {
      applied.add('растянутый стыковой зазор');
      return `${p1}растянутый стыковой зазор`;
    }
  );
  out = out.replace(
    /(^|[^а-яё])стыкового\s+зазор(?=$|[^а-яё])/gi,
    (_m, p1: string) => {
      applied.add('стыковой зазор');
      return `${p1}стыковой зазор`;
    }
  );
  out = out.replace(
    /(^|[^а-яё])(на\s+)скрепления(\s+(?:арс|ars|кб|жбр|до|пандрол))/gi,
    (_m, p1: string, prep: string, tail: string) => {
      applied.add('на скреплении');
      return `${p1}${prep}скреплении${tail}`;
    }
  );
  out = out.replace(
    /(^|[^а-яё])сбитая\s+ординаты(?=$|[^а-яё])/gi,
    (_m, p1: string) => {
      applied.add('сбиты ординаты');
      return `${p1}сбиты ординаты`;
    }
  );

  // 2. Inspection-report verbs: imperative 2nd-person plural (-те) -> strict act infinitive
  // Strictly avoids homonyms ("устой", "застой", "три", "смотрите", "давайте") and singular imperatives!
  const ACT_VERB_IMP_TO_INF: Record<string, string> = {
    замените: 'заменить',
    подтяните: 'подтянуть',
    протяните: 'протянуть',
    затяните: 'затянуть',
    установите: 'установить',
    закрепите: 'закрепить',
    выправьте: 'выправить',
    поправьте: 'поправить',
    исправьте: 'исправить',
    оправьте: 'оправить',
    подбейте: 'подбить',
    добейте: 'добить',
    забейте: 'забить',
    перешейте: 'перешить',
    отрихтуйте: 'отрихтовать',
    рихтуйте: 'рихтовать',
    отрегулируйте: 'отрегулировать',
    пополните: 'пополнить',
    подсыпьте: 'подсыпать',
    очистите: 'очистить',
    прочистите: 'прочистить',
    вырубите: 'вырубить',
    скосите: 'скосить',
    уберите: 'убрать',
    наплавьте: 'наплавить',
    отшлифуйте: 'отшлифовать',
    шлифуйте: 'шлифовать',
    зачистите: 'зачистить',
    приварите: 'приварить',
    заварите: 'заварить',
    смажьте: 'смазать',
    покрасьте: 'покрасить',
    обновите: 'обновить',
    восстановите: 'восстановить',
    усильте: 'усилить',
    промерьте: 'промерить',
    проверьте: 'проверить',
    разгоните: 'разогнать',
    прогоните: 'прогнать',
    срежьте: 'срезать',
    вырежьте: 'вырезать',
    выровняйте: 'выровнять',
    демонтируйте: 'демонтировать',
    смонтируйте: 'смонтировать',
    зашплинтуйте: 'зашплинтовать',
    запишите: 'записать',
    ограничьте: 'ограничить',
    закройте: 'закрыть',
    уложите: 'уложить',
    разложите: 'разложить',
    разберите: 'разобрать',
    переберите: 'перебрать',
  };
  const actVerbRe = new RegExp(
    `(^|[^а-яё])(${Object.keys(ACT_VERB_IMP_TO_INF).join('|')})(?=$|[^а-яё])`,
    'gi'
  );
  out = out.replace(actVerbRe, (_m, p1: string, verb: string) => {
    const inf = ACT_VERB_IMP_TO_INF[verb.toLowerCase()];
    if (!inf) return _m;
    applied.add(inf);
    return `${p1}${preserveInitialCase(verb, inf)}`;
  });
  // Context-gated act verbs: "направьте крестовину -> наплавить", "снимите накат -> снять", etc.
  out = out.replace(
    /(^|[^а-яё])направьте(\s+(?:крестовин[уе]|сердечник[а-яё]*|усовик[а-яё]*|остряк[а-яё]*|рельс[а-яё]*|стык[а-яё]*))/gi,
    (_m, p1: string, tail: string) => {
      const orig = _m.slice(p1.length);
      applied.add('наплавить');
      return `${p1}${preserveInitialCase(orig, 'наплавить')}${tail}`;
    }
  );
  out = out.replace(
    /(^|[^а-яё])направьте(\s+(?:заявк|письм|уведомлен|телеграмм))/gi,
    (_m, p1: string, tail: string) => {
      const orig = _m.slice(p1.length);
      applied.add('направить');
      return `${p1}${preserveInitialCase(orig, 'направить')}${tail}`;
    }
  );
  out = out.replace(
    /(^|[^а-яё])снимите(\s+(?:накат|наплыв|заусенц|ограничени|предупреждени|фаск))/gi,
    (_m, p1: string, tail: string) => {
      const orig = _m.slice(p1.length);
      applied.add('снять');
      return `${p1}${preserveInitialCase(orig, 'снять')}${tail}`;
    }
  );
  out = out.replace(
    /(^|[^а-яё])сбейте(\s+(?:накат|заусенц|наплыв|л[её]д|налед))/gi,
    (_m, p1: string, tail: string) => {
      const orig = _m.slice(p1.length);
      applied.add('сбить');
      return `${p1}${preserveInitialCase(orig, 'сбить')}${tail}`;
    }
  );
  out = out.replace(
    /(^|[^а-яё])выдайте(\s+(?:предупреждени|ограничени|бланк|ду-?61))/gi,
    (_m, p1: string, tail: string) => {
      const orig = _m.slice(p1.length);
      applied.add('выдать');
      return `${p1}${preserveInitialCase(orig, 'выдать')}${tail}`;
    }
  );
  out = out.replace(
    /(^|[^а-яё])поставьте(\s+(?:накладк|струбцин|болт|шплинт|знак|отметк|шайб|прокладк))/gi,
    (_m, p1: string, tail: string) => {
      const orig = _m.slice(p1.length);
      applied.add('поставить');
      return `${p1}${preserveInitialCase(orig, 'поставить')}${tail}`;
    }
  );
  out = out.replace(
    /(^|[^а-яё])примите(\s+меры)/gi,
    (_m, p1: string, tail: string) => {
      const orig = _m.slice(p1.length);
      applied.add('принять');
      return `${p1}${preserveInitialCase(orig, 'принять')}${tail}`;
    }
  );

  // 3. Railway grammar: gender / case / number agreement fixes
  // "по главной пути / на боковой пути / на 1-й пути" -> masculine "путь"
  out = out.replace(
    /(^|[^а-яё])(по\s+)(главной|боковой|при[её]мо-?\s*отправочной|вытяжной|соединительной|сортировочной|обгонной|ходовой|подъездной)(\s+пути)(?=$|[^а-яё])/gi,
    (_m, p1: string, prep: string, adj: string, tail: string) => {
      const adjLow = adj.toLowerCase();
      const fixedAdj = adjLow.endsWith('ой') ? `${adj.slice(0, -2)}ому` : adj;
      applied.add('по пути');
      return `${p1}${prep}${fixedAdj}${tail}`;
    }
  );
  out = out.replace(
    /(^|[^а-яё])(на\s+)(главной|боковой|при[её]мо-?\s*отправочной|вытяжной|соединительной|сортировочной|обгонной|ходовой|подъездной)(\s+пути)(?=$|[^а-яё])/gi,
    (_m, p1: string, prep: string, adj: string, tail: string) => {
      const fixedAdj = adj.toLowerCase().endsWith('ой') ? `${adj.slice(0, -2)}ом` : adj;
      applied.add('на пути');
      return `${p1}${prep}${fixedAdj}${tail}`;
    }
  );
  out = out.replace(
    /(^|[^а-яё])(главная|боковая|вытяжная|соединительная|сортировочная|обгонная|ходовая|подъездная)(\s+путь)(?=$|[^а-яё])/gi,
    (_m, p1: string, adj: string, tail: string) => {
      const low = adj.toLowerCase();
      const mascEnd = /^(?:боков|вытяжн|ходов)$/.test(low.slice(0, -2)) ? 'ой' : 'ый';
      applied.add('путь');
      return `${p1}${adj.slice(0, -2)}${mascEnd}${tail}`;
    }
  );
  out = out.replace(
    /(^|[^а-яё])(по\s+)(\d+)-й(\s+пути)(?=$|[^а-яё])/gi,
    (_m, p1: string, prep: string, num: string, tail: string) => {
      applied.add(`по ${num}-му пути`);
      return `${p1}${prep}${num}-му${tail}`;
    }
  );
  out = out.replace(
    /(^|[^а-яё])(на\s+)(\d+)-й(\s+пути)(?=$|[^а-яё])/gi,
    (_m, p1: string, prep: string, num: string, tail: string) => {
      applied.add(`на ${num}-м пути`);
      return `${p1}${prep}${num}-м${tail}`;
    }
  );
  // "по левому/правому нити", "на левом/правом нити" -> feminine "нить"
  out = out.replace(
    /(^|[^а-яё])((?:по|на)\s+)(левому|правому|левом|правом)(\s+нити)(?=$|[^а-яё])/gi,
    (_m, p1: string, prep: string, side: string, tail: string) => {
      const fixed = side.toLowerCase().startsWith('лев') ? 'левой' : 'правой';
      applied.add(`${fixed} нити`);
      return `${p1}${prep}${preserveInitialCase(side, fixed)}${tail}`;
    }
  );
  // Side agreement on switch elements ("левой остряка" -> "левого остряка", "в корне левый остряк" -> "в корне левого остряка")
  out = out.replace(
    /(^|[^а-яё])(левой|правой)(\s+(?:остряка|рамного\s+рельса))(?=$|[^а-яё])/gi,
    (_m, p1: string, side: string, tail: string) => {
      const fixed = side.toLowerCase().startsWith('лев') ? 'левого' : 'правого';
      applied.add(fixed);
      return `${p1}${preserveInitialCase(side, fixed)}${tail}`;
    }
  );
  out = out.replace(
    /(^|[^а-яё])(в\s+(?:корне|острие)\s+)(левый|правый)\s+остряк(?=$|[^а-яё])/gi,
    (_m, p1: string, loc: string, side: string) => {
      const fixed = side.toLowerCase().startsWith('лев') ? 'левого' : 'правого';
      applied.add(`${fixed} остряка`);
      return `${p1}${loc}${fixed} остряка`;
    }
  );
  // Plural predicates before plural fastener/bolt nouns ("отсутствует клеммные болты" -> "отсутствуют ...")
  out = out.replace(
    /(^|[^а-яё])отсутствует(\s+(?:(?:стыковые|клеммные|закладные|корневые|контррельсовые|упорные|лапчатые|высокопрочные)\s+болты|болты|клеммы|гайки|шайбы|костыли|шурупы|противоугоны|прокладки|шплинты))(?=$|[^а-яё])/gi,
    (_m, p1: string, tail: string) => {
      const orig = _m.slice(p1.length);
      applied.add('отсутствуют');
      return `${p1}${preserveInitialCase(orig, 'отсутствуют')}${tail}`;
    }
  );
  out = out.replace(
    /(^|[^а-яё])ослаблен(?:а|о)?(\s+(?:(?:клеммные|закладные|корневые|контррельсовые|упорные|лапчатые|высокопрочные)\s+болты|клеммы|гайки|шурупы))(?=$|[^а-яё])/gi,
    (_m, p1: string, tail: string) => {
      const orig = _m.slice(p1.length);
      applied.add('ослаблены');
      return `${p1}${preserveInitialCase(orig, 'ослаблены')}${tail}`;
    }
  );
  // Accusative instead of prepositional after defects ("просадка в стык / в изостык / в крестовину / в горло крестовины")
  out = out.replace(
    /(^|[^а-яё])((?:просадк[а-яё]*|выплеск[а-яё]*|накат[а-яё]*|наплыв[а-яё]*|седловин[а-яё]*|ступеньк[а-яё]*|зазор[а-яё]*|смяти[а-яё]*|трещин[а-яё]*|выкрашивани[а-яё]*)\s+в\s+)(стык|изостыку?|крестовину|горло\s+крестовины|хвост\s+крестовины)(?=$|[^а-яё])/gi,
    (_m, p1: string, left: string, loc: string) => {
      const l = loc.toLowerCase();
      const fixed =
        l === 'стык'
          ? 'стыке'
          : l.startsWith('изостык')
            ? 'изостыке'
            : l === 'крестовину'
              ? 'крестовине'
              : l.startsWith('горло')
                ? 'горле крестовины'
                : 'хвосте крестовины';
      applied.add(`в ${fixed}`);
      return `${p1}${left}${fixed}`;
    }
  );
  // "ширина/сужение/перешивка колея" -> "... колеи"
  out = out.replace(
    /(^|[^а-яё])(ширин[а-яё]*|сужени[а-яё]*|перешивк[а-яё]*)\s+колея(?=$|[^а-яё])/gi,
    (_m, p1: string, left: string) => {
      applied.add('колеи');
      return `${p1}${left} колеи`;
    }
  );
  // Common gender mismatches on railway & ИССО terms
  const genderPairs: Array<[RegExp, string, string]> = [
    [/(^|[^а-яё])(подрельсовый)(\s+прокладка)(?=$|[^а-яё])/gi, 'подрельсовая', 'подрельсовая прокладка'],
    [/(^|[^а-яё])(нашпальный)(\s+прокладка)(?=$|[^а-яё])/gi, 'нашпальная', 'нашпальная прокладка'],
    [/(^|[^а-яё])(тарельчатый)(\s+шайба)(?=$|[^а-яё])/gi, 'тарельчатая', 'тарельчатая шайба'],
    [/(^|[^а-яё])(двухвитковый)(\s+шайба)(?=$|[^а-яё])/gi, 'двухвитковая', 'двухвитковая шайба'],
    [/(^|[^а-яё])(стыковой)(\s+накладка)(?=$|[^а-яё])/gi, 'стыковая', 'стыковая накладка'],
    [/(^|[^а-яё])(переходной)(\s+накладка)(?=$|[^а-яё])/gi, 'переходная', 'переходная накладка'],
    [/(^|[^а-яё])(контрольный)(\s+тяга)(?=$|[^а-яё])/gi, 'контрольная', 'контрольная тяга'],
    [/(^|[^а-яё])(рабочий)(\s+тяга)(?=$|[^а-яё])/gi, 'рабочая', 'рабочая тяга'],
    [/(^|[^а-яё])(межостряковый)(\s+тяга)(?=$|[^а-яё])/gi, 'межостряковая', 'межостряковая тяга'],
    [/(^|[^а-яё])(нулевая)(\s+зазор)(?=$|[^а-яё])/gi, 'нулевой', 'нулевой зазор'],
    [/(^|[^а-яё])(слитая)(\s+зазор)(?=$|[^а-яё])/gi, 'слитой', 'слитой зазор'],
    [/(^|[^а-яё])(растянутая)(\s+зазор)(?=$|[^а-яё])/gi, 'растянутый', 'растянутый зазор'],
    [/(^|[^а-яё])(температурная)(\s+зазор)(?=$|[^а-яё])/gi, 'температурный', 'температурный зазор'],
    [/(^|[^а-яё])(привед[её]нн(?:ое|ая))(\s+износ)(?=$|[^а-яё])/gi, 'приведённый', 'приведённый износ'],
    [/(^|[^а-яё])(волнообразн(?:ое|ая))(\s+износ)(?=$|[^а-яё])/gi, 'волнообразный', 'волнообразный износ'],
    [/(^|[^а-яё])(деформационн(?:ая|ое))(\s+шов)(?=$|[^а-яё])/gi, 'деформационный', 'деформационный шов'],
    [/(^|[^а-яё])(переездн(?:ая|ое))(\s+настил)(?=$|[^а-яё])/gi, 'переездной', 'переездной настил'],
    [/(^|[^а-яё])(резинокордов(?:ая|ое))(\s+настил)(?=$|[^а-яё])/gi, 'резинокордовый', 'резинокордовый настил'],
    [/(^|[^а-яё])(прол[её]тный)(\s+строение)(?=$|[^а-яё])/gi, 'пролётное', 'пролётное строение'],
    [/(^|[^а-яё])(мостовой)(\s+полотно)(?=$|[^а-яё])/gi, 'мостовое', 'мостовое полотно'],
    [/(^|[^а-яё])(балластный)(\s+корыто)(?=$|[^а-яё])/gi, 'балластное', 'балластное корыто'],
    [/(^|[^а-яё])(водопропускной)(\s+труба)(?=$|[^а-яё])/gi, 'водопропускная', 'водопропускная труба'],
    [/(^|[^а-яё])(шкафной)(\s+стенка)(?=$|[^а-яё])/gi, 'шкафная', 'шкафная стенка'],
    [/(^|[^а-яё])(подферменный)(\s+площадка)(?=$|[^а-яё])/gi, 'подферменная', 'подферменная площадка'],
  ];
  for (const [re, fixed, tag] of genderPairs) {
    out = out.replace(re, (_m, p1: string, adj: string, tail: string) => {
      applied.add(tag);
      return `${p1}${preserveInitialCase(adj, fixed)}${tail}`;
    });
  }

  // Utterance-guarded folk homophones (strictly gated by railway domain hints!)
  if (/(остряк|стрелк|подушк|башмак|смаз|сух|выработк|сп(?=$|[^а-яё])|износ)/i.test(out)) {
    out = out.replace(
      /(^|[^а-яё])скользнул(ы|ов|ах|ам|ами|а|у|е)?(?=$|[^а-яё])/gi,
      (full, p1: string, end: string | undefined) => {
        const orig = full.slice(p1.length);
        applied.add('скользун');
        return `${p1}${preserveInitialCase(orig, `скользун${end ?? ''}`)}`;
      }
    );
  }
  if (/(тяг|остряк|шплинт|болт|люфт|выработк|стрелк|сп(?=$|[^а-яё]))/i.test(out)) {
    out = out.replace(
      /(^|[^а-яё])сер[её]ж(ки|ка|ку|ке|ек|кам|ках)(?=$|[^а-яё])/gi,
      (full, p1: string, end: string) => {
        const orig = full.slice(p1.length);
        const e = end.toLowerCase();
        const map: Record<string, string> = {
          ки: 'серьги',
          ка: 'серьга',
          ку: 'серьгу',
          ке: 'серьге',
          ек: 'серёг',
          кам: 'серьгам',
          ках: 'серьгах',
        };
        applied.add('серьги');
        return `${p1}${preserveInitialCase(orig, map[e] ?? 'серьги')}`;
      }
    );
  }
  if (/(рамн|остряк|стрелк|сп(?=$|[^а-яё])|болт|ослабл|подтян)/i.test(out) && !/(снег|мусор|трав|куст|порубоч|территор|помещен)/i.test(out)) {
    out = out.replace(
      /(^|[^а-яё])уборк(а|и|у|е|ой|ам|ах)(?=$|[^а-яё])/gi,
      (full, p1: string, end: string) => {
        const orig = full.slice(p1.length);
        applied.add('упорка');
        return `${p1}${preserveInitialCase(orig, `упорк${end}`)}`;
      }
    );
  }
  if (/(пути|путь|в\s+стык|по\s+лев|по\s+прав|нит|пк|км|стрелк|сп(?=$|[^а-яё])|\d+\s*мм)/i.test(out) && !/(дерев|куст|пассажир|вагон|лес|растен)/i.test(out)) {
    out = out.replace(
      /(^|[^а-яё])посадк(а|и|у|е|ой)(?=$|[^а-яё])/gi,
      (full, p1: string, end: string) => {
        const orig = full.slice(p1.length);
        applied.add('просадка');
        return `${p1}${preserveInitialCase(orig, `просадк${end}`)}`;
      }
    );
  }
  if (/(уровн|пути|путь|пк|км|стрелк|сп(?=$|[^а-яё])|\d+\s*мм|степен)/i.test(out)) {
    out = out.replace(
      /(^|[^а-яё])перекус([а-яё]{0,3})(?=$|[^а-яё])/gi,
      (full, p1: string, end: string) => {
        const orig = full.slice(p1.length);
        applied.add('перекос');
        return `${p1}${preserveInitialCase(orig, `перекос${end}`)}`;
      }
    );
  }
  if (/(водоотвод|междупут|крышк|очист|заил|засор|жб|бетон|кювет)/i.test(out)) {
    out = out.replace(
      /(^|[^а-яё])лат(ок|ка|ку|ке|ки|ков)(?=$|[^а-яё])/gi,
      (full, p1: string, end: string) => {
        const orig = full.slice(p1.length);
        applied.add('лоток');
        return `${p1}${preserveInitialCase(orig, `лот${end}`)}`;
      }
    );
  }
  if (/(крив|высотн|пути|пк|км|покрас|установ|столб|сбит)/i.test(out)) {
    out = out.replace(
      /(^|[^а-яё])(?:рэпер|реппер)([а-яё]{0,3})(?=$|[^а-яё])/gi,
      (full, p1: string, end: string) => {
        const orig = full.slice(p1.length);
        applied.add('репер');
        return `${p1}${preserveInitialCase(orig, `репер${end}`)}`;
      }
    );
  }
  if (/(головк|подошв|рельс|сердечник|усовик|металл|крестовин)/i.test(out)) {
    out = out.replace(
      /(^|[^а-яё])(?:вы\s+кол|выкал)([а-яё]{0,3})(?=$|[^а-яё])/gi,
      (full, p1: string, end: string) => {
        const orig = full.slice(p1.length);
        applied.add('выкол');
        return `${p1}${preserveInitialCase(orig, `выкол${end}`)}`;
      }
    );
  }
  if (/(арс|кб|жбр|сб|скреплен|замен|отсутств|ослабл|сломан|подтян|протян)/i.test(out)) {
    out = out.replace(
      /(^|[^а-яё])клейм(а|ы|у|е|ах)(?=$|[^а-яё])/gi,
      (full, p1: string, end: string) => {
        const orig = full.slice(p1.length);
        const e = end.toLowerCase();
        const rep = e === 'а' || e === 'ы' ? 'клеммы' : `клемм${e}`;
        applied.add('клеммы');
        return `${p1}${preserveInitialCase(orig, rep)}`;
      }
    );
  }
  if (/(арс|скреплен|шпал|вырыв|сломан|трещин|монорегулятор)/i.test(out)) {
    out = out.replace(
      /(^|[^а-яё])анкара(?=$|[^а-яё])/gi,
      (full, p1: string) => {
        const orig = full.slice(p1.length);
        applied.add('анкера');
        return `${p1}${preserveInitialCase(orig, 'анкера')}`;
      }
    );
  }
  // "в условиях крестовины" / "условия крестовины" / "условие крестовины" -> "в усовике крестовины" / "усовика крестовины" / "усовик крестовины"
  out = out.replace(
    /(^|[^а-яё])(в\s+)?услови(ях|я|е)\s+(крестовин[а-яё]{1,2})(?=$|[^а-яё])/gi,
    (full, p1: string, prep: string | undefined, end: string, tail: string) => {
      const orig = full.slice(p1.length);
      const e = end.toLowerCase();
      const rep = prep
        ? `в усовике ${tail}`
        : e === 'я'
          ? `усовика ${tail}`
          : `усовик ${tail}`;
      applied.add('усовик');
      return `${p1}${preserveInitialCase(orig, rep)}`;
    }
  );

  // Context-guarded fastener/turnout/book/defect/ИССО ASR mishearings (zero false positives!)
  out = out.replace(
    /(^|[^а-яё])(серг|серёг|серег)(ов[а-яё]{2,3})(\s+болт[а-яё]{0,3})/gi,
    (_m, p1: string, w: string, end: string, tail: string) => {
      applied.add('серьговые болты');
      return `${p1}${preserveInitialCase(w, `серьг${end}`)}${tail}`;
    }
  );
  out = out.replace(
    /(^|[^а-яё])(заплатн|складн)([а-яё]{2,3})(\s+болт[а-яё]{0,3})/gi,
    (_m, p1: string, w: string, end: string, tail: string) => {
      applied.add('закладные болты');
      return `${p1}${preserveInitialCase(w, `закладн${end}`)}${tail}`;
    }
  );
  out = out.replace(
    /(^|[^а-яё])(клеймов|клемов)([а-яё]{2,3})((?:\s+и\s+[а-яё]+)?\s+болт[а-яё]{0,3})/gi,
    (_m, p1: string, w: string, end: string, tail: string) => {
      applied.add('клеммные болты');
      return `${p1}${preserveInitialCase(w, `клеммн${end}`)}${tail}`;
    }
  );
  // "выпуск в стыке / в стекле / на шпалах" -> "выплеск ..."
  out = out.replace(
    /(^|[^а-яё])(выпуск)([а-яё]{0,2})(\s+(?:в\s+(?:стык|стекл)|на\s+(?:\d+\s+)?шпал|балласт|под\s+стык))/gi,
    (_m, p1: string, w: string, end: string, tail: string) => {
      applied.add('выплеск');
      return `${p1}${preserveInitialCase(w, `выплеск${end}`)}${tail}`;
    }
  );
  // ИССО contextual repairs: "деф шв*" (all cases), "головк* трубы", "всплыв откоса", "под фермером"
  out = out.replace(
    /(^|[^а-яё])деф\.?\s+ш(ов|ва|ву|ве|вом|вы|вов|вах)(?=$|[^а-яё])/gi,
    (full, p1: string, end: string) => {
      const orig = full.slice(p1.length);
      const e = end.toLowerCase();
      const adjMap: Record<string, string> = {
        ов: 'деформационный шов',
        ва: 'деформационного шва',
        ву: 'деформационному шву',
        ве: 'деформационном шве',
        вом: 'деформационным швом',
        вы: 'деформационные швы',
        вов: 'деформационных швов',
        вах: 'деформационных швах',
      };
      applied.add('деформационный шов');
      return `${p1}${preserveInitialCase(orig, adjMap[e] || `деформационный ш${e}`)}`;
    }
  );
  out = out.replace(
    /(^|[^а-яё])головк(а|и|е|у|ой)(\s+(?:водопропускной\s+)?труб[ыеу])/gi,
    (full, p1: string, end: string, tail: string) => {
      const orig = full.slice(p1.length);
      const e = end.toLowerCase();
      const map: Record<string, string> = {
        а: 'оголовок',
        и: 'оголовка',
        е: 'оголовке',
        у: 'оголовок',
        ой: 'оголовком',
      };
      applied.add('оголовок трубы');
      return `${p1}${preserveInitialCase(orig, map[e] || 'оголовок')}${tail}`;
    }
  );
  out = out.replace(
    /(^|[^а-яё])всплыв(\s+откос[а-яё]{0,3})/gi,
    (full, p1: string, tail: string) => {
      const orig = full.slice(p1.length);
      applied.add('сплыв откоса');
      return `${p1}${preserveInitialCase(orig, 'сплыв')}${tail}`;
    }
  );
  out = out.replace(
    /(^|[^а-яё])под\s+фермером(?=$|[^а-яё])/gi,
    (full, p1: string) => {
      const orig = full.slice(p1.length);
      applied.add('подферменник');
      return `${p1}${preserveInitialCase(orig, 'подферменником')}`;
    }
  );
  // Contextual acronyms: АРС, ДО, ДР, РОЧ, ПАШ (only in unmistakably safe railway contexts!)
  if (/(скреплен|клемм|анкер|монорегулятор|болт|шпал|пут[ьи]|стрелк|плеть|плет[ьи]|пандрол|жбр|кб)/i.test(out)) {
    out = out.replace(/(^|[^а-яёa-z0-9])арс(?=$|[^а-яёa-z0-9])/gi, '$1АРС');
    out = out.replace(/(^|[^а-яёa-z0-9])дэ\s+о(?=$|[^а-яёa-z0-9])/gi, '$1ДО');
  }
  if (/(рельс|код|дефект|одр|отверсти|головк|подошв|шейк|рдм|авикон|пу-?27|пу-?80)/i.test(out)) {
    out = out.replace(/(^|[^а-яёa-z0-9])д[эе]\s*эр(?=$|[^а-яёa-z0-9])/gi, '$1ДР');
  }
  if (/(мост|опор|прол[её]т|подфермен|бмп|устой|иссо|балл?к)/i.test(out)) {
    out = out.replace(/(^|[^а-яёa-z0-9])роч(?=$|[^а-яёa-z0-9])/gi, '$1РОЧ');
  }
  if (/(переезд|шлагбаум|брус|узп|апс|настил)/i.test(out)) {
    out = out.replace(/(^|[^а-яёa-z0-9])паш(?=$|[^а-яёa-z0-9])/gi, '$1ПАШ');
  }
  out = out.replace(
    /(^|[^а-яё])(карнев)([а-яё]{2,3})(\s+(?:болт|мостик|вкладыш))/gi,
    (_m, p1: string, w: string, end: string, tail: string) => {
      applied.add('корневой');
      return `${p1}${preserveInitialCase(w, `корнев${end}`)}${tail}`;
    }
  );
  out = out.replace(
    /(^|[^а-яё])(приводн)([а-яё]{2,3})(\s+крив[а-яё]{2,3})/gi,
    (_m, p1: string, w: string, end: string, tail: string) => {
      applied.add('переводная кривая');
      return `${p1}${preserveInitialCase(w, `переводн${end}`)}${tail}`;
    }
  );
  out = out.replace(
    /(^|[^а-яё])(шкапн)([а-яё]{2,3})(\s+стенк[а-яё]{1,2})/gi,
    (_m, p1: string, w: string, end: string, tail: string) => {
      applied.add('шкафная стенка');
      return `${p1}${preserveInitialCase(w, `шкафн${end}`)}${tail}`;
    }
  );
  out = out.replace(
    /(^|[^а-яё])координат([аы])(\s+переводн[а-яё]{2,3}\s+крив[а-яё]{2,3})/gi,
    (full, p1: string, end: string, tail: string) => {
      const orig = full.slice(p1.length);
      applied.add('ордината');
      return `${p1}${preserveInitialCase(orig, `ординат${end}`)}${tail}`;
    }
  );
  // Context-guarded "спал*" -> "шпал*" ONLY right after unmistakable sleeper modifiers (all forms: спал/спалы/спала/спалах)
  out = out.replace(
    /(^|[^а-яё])((?:деревянн[а-яё]{2,3}|железобетонн[а-яё]{2,3}|жб|негодн[а-яё]{2,3}|гнил[а-яё]{2,3}|маячн[а-яё]{2,3}|куст[а-яё]*\s+из\s+\d+|провис[а-яё]*|эпюр[аеы]|замен[а-яё]*\s+\d+)\s+)спал([аы]?)(?=$|[^а-яё])/gi,
    (_m, p1: string, anchor: string, end: string) => {
      applied.add('шпалы');
      return `${p1}${anchor}шпал${end}`;
    }
  );
  // Safe contextual "в до 46" / "журнал до 46" -> "ДУ-46" (never breaks "уширение до 46 мм"!)
  out = out.replace(
    /(^|[^а-яё])((?:запис[а-яё]*|внес[а-яё]*)\s+в\s+)(?:пу[-\s]*)?(?:два\s+а|2\s*а)(?:\s*,?\s*(?:и\s+)?(?:до|ду)[-\s]*46)(?=$|[^а-яё0-9])/gi,
    (_m, p1: string, anchor: string) => {
      applied.add('ПУ-2а, ДУ-46');
      return `${p1}${anchor}ПУ-2а, ДУ-46`;
    }
  );
  out = out.replace(
    /(^|[^а-яё])((?:в|журнал[а-яё]*|книг[а-яё]*|запис[а-яё]*\s+в)\s+)до\s+46(?=$|[^а-яё0-9])/gi,
    (_m, p1: string, anchor: string) => {
      applied.add('ДУ-46');
      return `${p1}${anchor}ДУ-46`;
    }
  );
  // Safe contextual defect codes "дефект 30 в" / "код 30 г" / "расслоение 30 в" -> "30В" / "30Г" (never breaks "просадка 30 в стыке"!)
  out = out.replace(
    /(^|[^а-яё])((?:дефект[а-яё]*|код[а-яё]*|рельс[а-яё]*|расслоени[а-яё]*|одр|др)\s+)30\s*([вг])(?=$|[^а-яё])/gi,
    (_m, p1: string, anchor: string, letter: string) => {
      const code = `30${letter.toUpperCase()}`;
      applied.add(code);
      return `${p1}${anchor}${code}`;
    }
  );

  // 10. Context-guarded "швал*" -> "шпал*" (only when sleeper context is present in utterance)
  if (
    /(деревян|железобетон|жб|негодн|куст|эпюр|провис|гнил|подклад|костыл|из\s+\d+|шт)/i.test(
      out
    )
  ) {
    out = out.replace(
      /(^|[^а-яё])(швал)([а-яё]{0,3})(?=$|[^а-яё])/gi,
      (_m, p1: string, stem: string, end: string) => {
        applied.add('шпалы');
        return `${p1}${preserveInitialCase(stem, `шпал${end}`)}`;
      }
    );
  }

  return out;
}

// ============================================================================
// LAYER 2: RUSSIAN PHONETIC KEY + SAFE FUZZY STEM MATCHING (ZERO LLM)
// ============================================================================

const RUSSIAN_ENDINGS = [
  'иями', 'иях', 'иям', 'ием', 'ией',
  'ого', 'его', 'ому', 'ему', 'ыми', 'ими', 'ами', 'ями', 'ать', 'ять',
  'ых', 'их', 'ую', 'юю', 'ым', 'им',
  'ов', 'ев', 'ей', 'ой', 'ий', 'ый', 'ая', 'яя', 'ое', 'ее', 'ые', 'ие', 'ия', 'ию', 'ии',
  'ам', 'ям', 'ах', 'ях', 'ом', 'ем', 'у', 'ю', 'а', 'я', 'е', 'и', 'ы', 'о',
];

function splitRussianStem(word: string): { stem: string; ending: string } {
  const lower = word.toLowerCase();
  if (lower.length < 5) return { stem: lower, ending: '' };
  for (const end of RUSSIAN_ENDINGS) {
    if (lower.endsWith(end) && lower.length - end.length >= 4) {
      return { stem: lower.slice(0, -end.length), ending: end };
    }
  }
  return { stem: lower, ending: '' };
}

/**
 * Collapses Russian unstressed vowel reductions (о/а, е/и/я/ы, у/ю),
 * consonant voicing pairs (б/п, в/ф, г/к, д/т, ж/ш, з/с), and double letters.
 */
export function ruPhoneticKey(stem: string): string {
  return stem
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[ьъ]/g, '')
    .replace(/[ао]/g, 'а')
    .replace(/[еияы]/g, 'и')
    .replace(/[ую]/g, 'у')
    .replace(/б/g, 'п')
    .replace(/в/g, 'ф')
    .replace(/г/g, 'к')
    .replace(/д/g, 'т')
    .replace(/ж/g, 'ш')
    .replace(/з/g, 'с')
    .replace(/щ/g, 'ш')
    .replace(/(.)\1+/g, '$1');
}

const CONFUSABLE_PAIRS = new Set([
  'оа', 'ао', 'еи', 'ие', 'ея', 'яе', 'иы', 'ыи',
  'бп', 'пб', 'вф', 'фв', 'гк', 'кг', 'дт', 'тд',
  'жш', 'шж', 'зс', 'сз', 'пв', 'вп', 'её', 'ёе',
]);

function weightedEditDistance(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (Math.abs(m - n) > 2) return 99;

  const dp: number[][] = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
  for (let i = 0; i <= m; i++) dp[i][0] = i;
  for (let j = 0; j <= n; j++) dp[0][j] = j;

  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const ca = a[i - 1];
      const cb = b[j - 1];
      let cost = 1;
      if (ca === cb) cost = 0;
      else if (CONFUSABLE_PAIRS.has(ca + cb)) cost = 0.35;

      let best = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        best = Math.min(best, dp[i - 2][j - 2] + 0.8);
      }
      dp[i][j] = best;
    }
  }
  return dp[m][n];
}

// Common Russian words that must NEVER be fuzzy-rewritten into railway jargon
const SAFE_COMMON_WORDS = new Set([
  'проверка', 'проверить', 'осмотр', 'осмотреть', 'замечание', 'замечания',
  'направление', 'направлению', 'расстояние', 'движение', 'движения',
  'правый', 'левый', 'правого', 'левого', 'прямой', 'прямому', 'боковой', 'боковому',
  'главный', 'главного', 'главному', 'негодный', 'негодных', 'деревянный', 'деревянных',
  'железобетонный', 'железобетонных', 'установить', 'закрепить', 'заменить',
  'убрать', 'скосить', 'вырубить', 'пополнить', 'поправить', 'отрегулировать',
  'протянуть', 'усилить', 'записать', 'ослабление', 'ослаблены', 'смещение',
  'критический', 'критическое', 'вертикальный', 'вертикальная', 'горизонтальный',
  'горизонтальная', 'деформирован', 'деформирована', 'отсутствует', 'отсутствуют',
  'сломана', 'сломан', 'требуется', 'необходимо', 'переход', 'переходе',
  'переезд', 'переезде', 'участок', 'участке', 'станция', 'станции', 'перегон',
  'перегоне', 'следующий', 'следующая', 'следующее', 'погнутая', 'погнута',
  'вторая', 'первая', 'третья', 'задний', 'передний', 'сторона', 'стороны',
  // Guards against Layer 3 fuzzy false positives on valid common/railway words
  'перенос', 'переноса', 'переносе', 'переносы', 'перекоп', 'перекопа', 'перекопать',
  'перекус', 'выкашивание', 'выкашивания', 'заливание', 'заливания', 'оголовье',
  'гравий', 'гравия', 'гравием', 'буксование', 'буксования', 'буксовании', 'буксованием',
  'выщелачивание', 'выщелачивания', 'выщелачивании',
]);

// Canonical domain words — stems are derived using the EXACT same splitRussianStem()
// so valid Russian forms never get doubled endings or truncated roots.
const CANONICAL_DOMAIN_WORDS: Array<{ word: string; tag: string }> = [
  { word: 'контррельс', tag: 'контррельс' },
  { word: 'крестовина', tag: 'крестовина' },
  { word: 'крестовинный', tag: 'крестовинный' },
  { word: 'остряк', tag: 'остряк' },
  { word: 'усовик', tag: 'усовик' },
  { word: 'сердечник', tag: 'сердечник' },
  { word: 'изостык', tag: 'изостык' },
  { word: 'выплеск', tag: 'выплеск' },
  { word: 'просадка', tag: 'просадка' },
  { word: 'просадок', tag: 'просадка' },
  { word: 'перекос', tag: 'перекос' },
  { word: 'рихтовка', tag: 'рихтовка' },
  { word: 'рихтовок', tag: 'рихтовка' },
  { word: 'уширение', tag: 'уширение' },
  { word: 'уширенный', tag: 'уширение' },
  { word: 'выкрашивание', tag: 'выкрашивание' },
  { word: 'неприлегание', tag: 'неприлегание' },
  { word: 'острожка', tag: 'острожка' },
  { word: 'острожек', tag: 'острожка' },
  { word: 'противоугон', tag: 'противоугон' },
  { word: 'противоугонный', tag: 'противоугон' },
  { word: 'подрельсовых', tag: 'подрельсовый' },
  { word: 'флюгарка', tag: 'флюгарка' },
  { word: 'флюгарок', tag: 'флюгарка' },
  { word: 'буксовина', tag: 'буксовина' },
  { word: 'горловина', tag: 'горловина' },
  { word: 'междупутье', tag: 'междупутье' },
  { word: 'междупутий', tag: 'междупутье' },
  { word: 'междупутный', tag: 'междупутье' },
  { word: 'порубочные', tag: 'порубочные' },
  { word: 'закрестовинная', tag: 'закрестовинная' },
  { word: 'бесстыковой', tag: 'бесстыковой' },
  { word: 'двухвитковая', tag: 'двухвитковая' },
  { word: 'резинокордовые', tag: 'резинокордовые' },
  { word: 'уравнитель', tag: 'уравнительный' },
  { word: 'уравнительный', tag: 'уравнительный' },
  { word: 'противошёрстный', tag: 'противошёрстный' },
  // ИССО & roadbed
  { word: 'путепровод', tag: 'путепровод' },
  { word: 'путепроводный', tag: 'путепровод' },
  { word: 'водопропуск', tag: 'водопропускная' },
  { word: 'водопропускная', tag: 'водопропускная' },
  { word: 'контруголок', tag: 'контруголок' },
  { word: 'контруголка', tag: 'контруголок' },
  { word: 'подферменник', tag: 'подферменник' },
  { word: 'деформационный', tag: 'деформационный' },
  { word: 'гидроизоляция', tag: 'гидроизоляция' },
  { word: 'гидроизоляций', tag: 'гидроизоляция' },
  { word: 'оголовок', tag: 'оголовок' },
  { word: 'оголовка', tag: 'оголовок' },
  { word: 'заиливание', tag: 'заиливание' },
  { word: 'выщелачивание', tag: 'выщелачивание' },
  { word: 'земполотно', tag: 'земполотно' },
  { word: 'контрбанкет', tag: 'контрбанкет' },
  { word: 'водоотвод', tag: 'водоотвод' },
  { word: 'водоотводная', tag: 'водоотводная' },
];

const CANONICAL_DOMAIN_STEMS: Array<{ stem: string; tag: string }> = CANONICAL_DOMAIN_WORDS.map(
  ({ word, tag }) => ({
    stem: splitRussianStem(word).stem,
    tag,
  })
);

const PHONETIC_INDEX = new Map<string, Array<{ stem: string; tag: string }>>();
const CANONICAL_STEM_SET = new Set<string>();

for (const entry of CANONICAL_DOMAIN_STEMS) {
  CANONICAL_STEM_SET.add(entry.stem);
  const key = ruPhoneticKey(entry.stem);
  const list = PHONETIC_INDEX.get(key) ?? [];
  list.push(entry);
  PHONETIC_INDEX.set(key, list);
}

// ============================================================================
// LAYER 2.7: SPACE-INVARIANT PHONETIC PHRASE MATCHER (v3.4 — BANDED + INFLECTION-SAFE)
// ============================================================================
// Catches cross-word boundary shifts where iPhone/Google offline keyboard ASR splits or merges a
// railway phrase into everyday Russian words with the same spoken sounds/consonants:
// e.g. "высоты курам нова рельса" -> "в стыке рамного рельса" (100% same consonants!)

function ruSpokenPhraseKey(raw: string): string {
  const s = raw
    .toLowerCase()
    .replace(/[^а-яё]/g, '')
    // Spoken Russian genitive "-ого/-его" sounds like "-ова/-ева" ("рамного" == "рам нова"!)
    .replace(/([аоуыэяеёию])г([оа](?=$|[а-яё]))/g, '$1в$2')
    // Fast-speech Russian consonant cluster reductions ("сердешник", "противошёрсный", "сч->ш")
    .replace(/стн/g, 'сн')
    .replace(/здн/g, 'зн')
    .replace(/вств/g, 'ств')
    .replace(/чн/g, 'шн')
    .replace(/[сз]ч/g, 'ш')
    .replace(/(?:ть?с|дс)/g, 'ц')
    .replace(/[ьъ]/g, '')
    .replace(/о/g, 'а')
    .replace(/[ёеяэы]/g, 'и')
    .replace(/ю/g, 'у')
    .replace(/щ/g, 'ш')
    // Keep 'й' distinct as 'j' in phon key so "переводная" != "переводной"
    .replace(/й/g, 'j')
    .replace(/б/g, 'п')
    .replace(/в/g, 'ф')
    .replace(/г/g, 'к')
    .replace(/д/g, 'т')
    .replace(/ж/g, 'ш')
    .replace(/з/g, 'с');
  return s.replace(/(.)\1+/g, '$1');
}

function ruConsonantSkeleton(phoneticKey: string): string {
  return phoneticKey.replace(/[аиуj]/g, '').replace(/(.)\1+/g, '$1');
}

function countPhonVowels(phoneticKey: string): number {
  let c = 0;
  for (let i = 0; i < phoneticKey.length; i += 1) {
    const ch = phoneticKey[i];
    if (ch === 'а' || ch === 'и' || ch === 'у') c += 1;
  }
  return c;
}

// Zero-allocation banded Ukkonen Levenshtein (O(m * (2k+1)))
let levPrev = new Int16Array(128);
let levCurr = new Int16Array(128);

function fastLevenshtein(a: string, b: string, maxLimit: number): number {
  const m = a.length;
  const n = b.length;
  if (Math.abs(m - n) > maxLimit) return maxLimit + 1;
  if (m === 0) return n;
  if (n === 0) return m;
  if (n + 1 > levPrev.length) {
    const nextCap = Math.max(n + 16, levPrev.length * 2);
    levPrev = new Int16Array(nextCap);
    levCurr = new Int16Array(nextCap);
  }
  const INF = maxLimit + 2;
  for (let j = 0; j <= Math.min(n, maxLimit); j += 1) levPrev[j] = j;

  for (let i = 1; i <= m; i += 1) {
    const jMin = Math.max(1, i - maxLimit);
    const jMax = Math.min(n, i + maxLimit);
    if (jMin === 1) {
      levCurr[0] = i;
    } else {
      levCurr[jMin - 1] = INF;
    }
    if (jMax < n) {
      levPrev[jMax + 1] = INF;
    }

    let rowMin = i <= maxLimit ? i : INF;
    const ca = a[i - 1];
    for (let j = jMin; j <= jMax; j += 1) {
      const cost = ca === b[j - 1] ? 0 : 1;
      const del = j <= i - 1 + maxLimit ? levPrev[j] + 1 : INF;
      const ins = j > jMin ? levCurr[j - 1] + 1 : i <= maxLimit ? levCurr[0] + 1 : INF;
      const sub = levPrev[j - 1] + cost;
      const val = del < ins ? (del < sub ? del : sub) : (ins < sub ? ins : sub);
      levCurr[j] = val;
      if (val < rowMin) rowMin = val;
    }
    if (rowMin > maxLimit) return maxLimit + 1;
    const tmp = levPrev;
    levPrev = levCurr;
    levCurr = tmp;
  }
  return levPrev[n];
}

interface PhoneticPhraseSpec {
  canonical: string;
  tag: string;
  spokenVariants: string[];
  minWords: number;
  maxWords: number;
  anchorRe: RegExp;
  guardRe?: RegExp;
  utteranceHintRe?: RegExp;
  maxPhonRatio: number;
  maxConsDist: number;
}

interface CompiledPhoneticPhrase extends PhoneticPhraseSpec {
  canonicalWords: string[];
  canonicalContentStems: string[];
  utteranceAnchorRe: RegExp;
  targets: Array<{ phon: string; cons: string; vowels: number }>;
}

const PHONETIC_PHRASE_SPECS: PhoneticPhraseSpec[] = [
  // Switch & rail joint phrases (highest ASR boundary-shift rate!)
  {
    canonical: 'в стыке рамного рельса',
    tag: 'в стыке рамного рельса',
    spokenVariants: ['в стыке рамного рельса', 'в стыку рамного рельса'],
    minWords: 3,
    maxWords: 5,
    anchorRe: /рель?с[а-яё]*/i,
    guardRe: /(?:левого|правого|к\s+рамн|от\s+рамн|износ|накат|подрез|по\s+левом|по\s+правом|боков|вертикальн)/i,
    maxPhonRatio: 0.24,
    maxConsDist: 2,
  },
  {
    canonical: 'в острие правого рамного рельса',
    tag: 'в острие правого рамного рельса',
    spokenVariants: ['в острие правого рамного рельса'],
    minWords: 4,
    maxWords: 6,
    anchorRe: /рель?с[а-яё]*/i,
    guardRe: /(?:левого|в\s+стык|в\s+корн)/i,
    maxPhonRatio: 0.22,
    maxConsDist: 2,
  },
  {
    canonical: 'в острие левого рамного рельса',
    tag: 'в острие левого рамного рельса',
    spokenVariants: ['в острие левого рамного рельса'],
    minWords: 4,
    maxWords: 6,
    anchorRe: /рель?с[а-яё]*/i,
    guardRe: /(?:правого|в\s+стык|в\s+корн)/i,
    maxPhonRatio: 0.22,
    maxConsDist: 2,
  },
  {
    canonical: 'в корне левого остряка',
    tag: 'в корне левого остряка',
    spokenVariants: ['в корне левого остряка', 'корни левого остряка'],
    minWords: 3,
    maxWords: 5,
    anchorRe: /(?:остряк|астряк|астрак|острик|стак|стряк|корн|карн)/i,
    guardRe: /(?:правого|острие)/i,
    maxPhonRatio: 0.22,
    maxConsDist: 2,
  },
  {
    canonical: 'в корне правого остряка',
    tag: 'в корне правого остряка',
    spokenVariants: ['в корне правого остряка', 'корни правого остряка'],
    minWords: 3,
    maxWords: 5,
    anchorRe: /(?:остряк|астряк|астрак|острик|стак|стряк|корн|карн)/i,
    guardRe: /(?:левого|острие)/i,
    maxPhonRatio: 0.22,
    maxConsDist: 2,
  },
  {
    canonical: 'в острие остряка',
    tag: 'в острие остряка',
    spokenVariants: ['в острие остряка'],
    minWords: 2,
    maxWords: 4,
    anchorRe: /(?:остряк|астряк|астрак|острик|стак|стряк|остри|австри)/i,
    guardRe: /(?:остряков|корне|левого|правого|рамного|износ|неприлеган)/i,
    maxPhonRatio: 0.22,
    maxConsDist: 1,
  },
  {
    canonical: 'в острие остряков',
    tag: 'в острие остряков',
    spokenVariants: ['в острие остряков'],
    minWords: 2,
    maxWords: 4,
    anchorRe: /(?:остряков|стаков|астряков)/i,
    guardRe: /(?:корне|левого|правого|рамного|износ|неприлеган)/i,
    maxPhonRatio: 0.22,
    maxConsDist: 1,
  },
  {
    canonical: 'в корне остряка',
    tag: 'в корне остряка',
    spokenVariants: ['в корне остряка'],
    minWords: 2,
    maxWords: 4,
    anchorRe: /(?:корн|карн|остряк|стак|стряк)/i,
    guardRe: /(?:левого|правого|острие)/i,
    maxPhonRatio: 0.2,
    maxConsDist: 1,
  },
  {
    canonical: 'в конце строжки остряка',
    tag: 'в конце строжки остряка',
    spokenVariants: ['в конце строжки остряка', 'в конце острожки остряка'],
    minWords: 3,
    maxWords: 5,
    anchorRe: /(?:строжк|острожк|остряк|стак)/i,
    maxPhonRatio: 0.22,
    maxConsDist: 2,
  },
  {
    canonical: 'корневое крепление',
    tag: 'корневое крепление',
    spokenVariants: ['корневое крепление'],
    minWords: 2,
    maxWords: 4,
    anchorRe: /креплен/i,
    maxPhonRatio: 0.2,
    maxConsDist: 1,
  },
  {
    canonical: 'корневой вкладыш',
    tag: 'корневой вкладыш',
    spokenVariants: ['корневой вкладыш'],
    minWords: 2,
    maxWords: 4,
    anchorRe: /(?:вкладыш|кладыш|кладез|корн|карн)/i,
    guardRe: /контррельс|упорн|деревянн/i,
    maxPhonRatio: 0.22,
    maxConsDist: 1,
  },
  {
    canonical: 'понижение остряка',
    tag: 'понижение остряка',
    spokenVariants: ['понижение остряка'],
    minWords: 2,
    maxWords: 4,
    anchorRe: /(?:понижен|ниже|остряк|стак|стряк|австряк)/i,
    guardRe: /левого|правого|неприлеган|отставан/i,
    maxPhonRatio: 0.2,
    maxConsDist: 1,
  },
  {
    canonical: 'шаг остряка',
    tag: 'шаг остряка',
    spokenVariants: ['шаг остряка'],
    minWords: 2,
    maxWords: 3,
    anchorRe: /(?:ша[гхр]|остряк|стак|острик)/i,
    guardRe: /левого|правого|износ|корн/i,
    maxPhonRatio: 0.2,
    maxConsDist: 1,
  },
  {
    canonical: 'межостряковая тяга',
    tag: 'межостряковая тяга',
    spokenVariants: ['межостряковая тяга', 'междуостряковая тяга'],
    minWords: 2,
    maxWords: 4,
    anchorRe: /тяг/i,
    guardRe: /тяги|тяге|тягу|тягой|рабоч|контрольн/i,
    maxPhonRatio: 0.22,
    maxConsDist: 2,
  },
  {
    canonical: 'подушки стрелочных башмаков',
    tag: 'подушки стрелочных башмаков',
    spokenVariants: ['подушки стрелочных башмаков'],
    minWords: 3,
    maxWords: 5,
    anchorRe: /башмак|бошмак|подуш|душк/i,
    maxPhonRatio: 0.22,
    maxConsDist: 2,
  },
  {
    canonical: 'контррельсовый жёлоб',
    tag: 'контррельсовый жёлоб',
    spokenVariants: ['контррельсовый жёлоб', 'контррельсовый желоб'],
    minWords: 2,
    maxWords: 4,
    anchorRe: /(?:ж[её]лоб|жалоб|контр|контур)/i,
    guardRe: /вкладыш|болт|настил/i,
    maxPhonRatio: 0.22,
    maxConsDist: 2,
  },
  {
    canonical: 'контррельсовый вкладыш',
    tag: 'контррельсовый вкладыш',
    spokenVariants: ['контррельсовый вкладыш'],
    minWords: 2,
    maxWords: 4,
    anchorRe: /(?:вкладыш|кладыш)/i,
    guardRe: /корнев|упорн|деревянн/i,
    maxPhonRatio: 0.22,
    maxConsDist: 2,
  },
  {
    canonical: 'сердечник крестовины',
    tag: 'сердечник крестовины',
    spokenVariants: ['сердечник крестовины'],
    minWords: 2,
    maxWords: 3,
    anchorRe: /(?:крестовин|кристовин|хрестовин|сердеч|сердеш|середич)/i,
    guardRe: /усовик|горле|хвосте/i,
    maxPhonRatio: 0.2,
    maxConsDist: 1,
  },
  {
    canonical: 'в горле крестовины',
    tag: 'в горле крестовины',
    spokenVariants: ['в горле крестовины'],
    minWords: 2,
    maxWords: 4,
    anchorRe: /(?:крестовин|кристовин|хрестовин)/i,
    guardRe: /усовик|хвосте|сердечник|под\s+крестовин|за\s+крестовин/i,
    maxPhonRatio: 0.2,
    maxConsDist: 1,
  },
  {
    canonical: 'в хвосте крестовины',
    tag: 'в хвосте крестовины',
    spokenVariants: ['в хвосте крестовины'],
    minWords: 2,
    maxWords: 4,
    anchorRe: /(?:крестовин|кристовин|хрестовин)/i,
    guardRe: /усовик|горле|сердечник|за\s+хвостом/i,
    maxPhonRatio: 0.2,
    maxConsDist: 1,
  },
  {
    canonical: 'в усовике крестовины',
    tag: 'в усовике крестовины',
    spokenVariants: ['в усовике крестовины'],
    minWords: 2,
    maxWords: 4,
    anchorRe: /(?:крестовин|кристовин|хрестовин)/i,
    guardRe: /(?:^усовик|усовиках|горле|хвосте|сердечник|контррельс|под\s+крестовин|за\s+крестовин)/i,
    maxPhonRatio: 0.22,
    maxConsDist: 2,
  },
  {
    canonical: 'упорная накладка',
    tag: 'упорная накладка',
    spokenVariants: ['упорная накладка'],
    minWords: 2,
    maxWords: 3,
    anchorRe: /накладк/i,
    guardRe: /стыков|переходн|четыр|шести/i,
    maxPhonRatio: 0.2,
    maxConsDist: 1,
  },
  {
    canonical: 'переводные брусья',
    tag: 'переводные брусья',
    spokenVariants: ['переводные брусья'],
    minWords: 2,
    maxWords: 3,
    anchorRe: /брус/i,
    guardRe: /мостов|отбойн|охранн|подферм/i,
    maxPhonRatio: 0.2,
    maxConsDist: 1,
  },
  {
    canonical: 'лапки удержки',
    tag: 'лапки удержки',
    spokenVariants: ['лапки удержки'],
    minWords: 2,
    maxWords: 4,
    anchorRe: /лапк/i,
    guardRe: /удержк/i,
    maxPhonRatio: 0.25,
    maxConsDist: 2,
  },
  {
    canonical: 'подрельсовая прокладка',
    tag: 'подрельсовая прокладка',
    spokenVariants: ['подрельсовая прокладка'],
    minWords: 2,
    maxWords: 4,
    anchorRe: /проклад/i,
    guardRe: /(?:^подрельсов|нашпальн|спальн|торцов|регулиров)/i,
    maxPhonRatio: 0.2,
    maxConsDist: 1,
  },
  {
    canonical: 'нашпальная прокладка',
    tag: 'нашпальная прокладка',
    spokenVariants: ['нашпальная прокладка'],
    minWords: 2,
    maxWords: 4,
    anchorRe: /проклад/i,
    guardRe: /(?:^нашпальн|подрельс|рельс|торцов|регулиров)/i,
    maxPhonRatio: 0.2,
    maxConsDist: 1,
  },
  {
    canonical: 'торцовая прокладка',
    tag: 'торцовая прокладка',
    spokenVariants: ['торцовая прокладка'],
    minWords: 2,
    maxWords: 3,
    anchorRe: /проклад/i,
    guardRe: /(?:подрельс|нашпальн|регулиров)/i,
    maxPhonRatio: 0.2,
    maxConsDist: 1,
  },
  {
    canonical: 'неприлегание остряка',
    tag: 'неприлегание остряка',
    spokenVariants: ['неприлегание остряка'],
    minWords: 2,
    maxWords: 4,
    anchorRe: /(?:прилеган|остряк|стак|стряк)/i,
    guardRe: /острожк|отставан|левого|правого/i,
    maxPhonRatio: 0.2,
    maxConsDist: 1,
  },
  {
    canonical: 'отставание остряка от рамного рельса',
    tag: 'отставание остряка от рамного рельса',
    spokenVariants: ['отставание остряка от рамного рельса'],
    minWords: 4,
    maxWords: 6,
    anchorRe: /рель?с/i,
    maxPhonRatio: 0.2,
    maxConsDist: 2,
  },
  {
    canonical: 'рельсовый стыковой соединитель',
    tag: 'рельсовый стыковой соединитель',
    spokenVariants: ['рельсовый стыковой соединитель'],
    minWords: 3,
    maxWords: 5,
    anchorRe: /соединител/i,
    guardRe: /электротяг|дроссел|штепсел/i,
    maxPhonRatio: 0.22,
    maxConsDist: 2,
  },
  {
    canonical: 'температурный зазор',
    tag: 'температурный зазор',
    spokenVariants: ['температурный зазор'],
    minWords: 2,
    maxWords: 3,
    anchorRe: /(?:температур|зазор|дозор|забор)/i,
    guardRe: /стыков|нулев|слит/i,
    maxPhonRatio: 0.2,
    maxConsDist: 1,
  },
  {
    canonical: 'разрядка напряжений',
    tag: 'разрядка напряжений',
    spokenVariants: ['разрядка напряжений'],
    minWords: 2,
    maxWords: 3,
    anchorRe: /напряжен/i,
    maxPhonRatio: 0.2,
    maxConsDist: 1,
  },
  {
    canonical: 'клеммный болт',
    tag: 'клеммный болт',
    spokenVariants: ['клеммный болт'],
    minWords: 2,
    maxWords: 3,
    anchorRe: /болт/i,
    guardRe: /закладн|стыков|корнев|лапчат|упорн|высокопрочн|контррельс/i,
    maxPhonRatio: 0.2,
    maxConsDist: 1,
  },
  {
    canonical: 'закладной болт',
    tag: 'закладной болт',
    spokenVariants: ['закладной болт'],
    minWords: 2,
    maxWords: 3,
    anchorRe: /болт/i,
    guardRe: /клеммн|стыков|корнев|лапчат|упорн|высокопрочн|контррельс/i,
    maxPhonRatio: 0.2,
    maxConsDist: 1,
  },
  {
    canonical: 'лапчатые болты',
    tag: 'лапчатые болты',
    spokenVariants: ['лапчатые болты'],
    minWords: 2,
    maxWords: 3,
    anchorRe: /болт/i,
    guardRe: /клеммн|закладн|стыков|корнев|упорн|высокопрочн|контррельс/i,
    maxPhonRatio: 0.22,
    maxConsDist: 1,
  },
  {
    canonical: 'пружинная клемма',
    tag: 'пружинная клемма',
    spokenVariants: ['пружинная клемма'],
    minWords: 2,
    maxWords: 3,
    anchorRe: /клем|клейм/i,
    guardRe: /упруг/i,
    maxPhonRatio: 0.2,
    maxConsDist: 1,
  },
  {
    canonical: 'реборда подкладки',
    tag: 'реборда подкладки',
    spokenVariants: ['реборда подкладки'],
    minWords: 2,
    maxWords: 4,
    anchorRe: /подклад|реборд|ребард|риборд/i,
    maxPhonRatio: 0.2,
    maxConsDist: 1,
  },
  {
    canonical: 'нарушение эпюры шпал',
    tag: 'нарушение эпюры шпал',
    spokenVariants: ['нарушение эпюры шпал', 'нарушение ипюры шпал'],
    minWords: 3,
    maxWords: 4,
    anchorRe: /(?:нарушен|шпал|спал|пюр|эпюр|ипюр)/i,
    maxPhonRatio: 0.22,
    maxConsDist: 2,
  },
  {
    canonical: 'выплеск балласта',
    tag: 'выплеск балласта',
    spokenVariants: ['выплеск балласта'],
    minWords: 2,
    maxWords: 3,
    anchorRe: /(?:балласт|баланс|выплеск|выпуск|выблеск)/i,
    guardRe: /призм|корыт/i,
    maxPhonRatio: 0.2,
    maxConsDist: 1,
  },
  {
    canonical: 'плечо балластной призмы',
    tag: 'плечо балластной призмы',
    spokenVariants: ['плечо балластной призмы'],
    minWords: 3,
    maxWords: 4,
    anchorRe: /призм/i,
    maxPhonRatio: 0.22,
    maxConsDist: 2,
  },
  {
    canonical: 'угон рельсовой плети',
    tag: 'угон рельсовой плети',
    spokenVariants: ['угон рельсовой плети'],
    minWords: 3,
    maxWords: 4,
    anchorRe: /(?:плет|плит|рельсов)/i,
    maxPhonRatio: 0.2,
    maxConsDist: 1,
  },
  {
    canonical: 'наплыв металла',
    tag: 'наплыв металла',
    spokenVariants: ['наплыв металла'],
    minWords: 2,
    maxWords: 4,
    anchorRe: /метал/i,
    guardRe: /выкраш|отслоен|выкол/i,
    maxPhonRatio: 0.2,
    maxConsDist: 1,
  },
  {
    canonical: 'выкрашивание металла',
    tag: 'выкрашивание металла',
    spokenVariants: ['выкрашивание металла'],
    minWords: 2,
    maxWords: 3,
    anchorRe: /метал/i,
    guardRe: /наплыв|отслоен|выкол/i,
    maxPhonRatio: 0.22,
    maxConsDist: 2,
  },
  {
    canonical: 'седловина в стыке',
    tag: 'седловина в стыке',
    spokenVariants: ['седловина в стыке'],
    minWords: 3,
    maxWords: 5,
    anchorRe: /(?:седл|сидл|стык|стекл)/i,
    guardRe: /выплеск|просадк|зазор/i,
    maxPhonRatio: 0.22,
    maxConsDist: 2,
  },
  {
    canonical: 'волнообразный износ',
    tag: 'волнообразный износ',
    spokenVariants: ['волнообразный износ'],
    minWords: 2,
    maxWords: 4,
    anchorRe: /износ/i,
    guardRe: /боков|вертикальн|приведен|приведён/i,
    maxPhonRatio: 0.2,
    maxConsDist: 1,
  },
  {
    canonical: 'шпальные ящики',
    tag: 'шпальные ящики',
    spokenVariants: ['шпальные ящики'],
    minWords: 2,
    maxWords: 3,
    anchorRe: /ящик/i,
    guardRe: /ящиков|ящиках|ящикам/i,
    maxPhonRatio: 0.2,
    maxConsDist: 1,
  },
  {
    canonical: 'шпальных ящиков',
    tag: 'шпальные ящики',
    spokenVariants: ['шпальных ящиков'],
    minWords: 2,
    maxWords: 3,
    anchorRe: /ящиков/i,
    maxPhonRatio: 0.2,
    maxConsDist: 1,
  },
  {
    canonical: 'предельный столбик',
    tag: 'предельный столбик',
    spokenVariants: ['предельный столбик'],
    minWords: 2,
    maxWords: 3,
    anchorRe: /столб|столик/i,
    guardRe: /пикетн/i,
    maxPhonRatio: 0.2,
    maxConsDist: 1,
  },
  {
    canonical: 'пикетный столбик',
    tag: 'пикетный столбик',
    spokenVariants: ['пикетный столбик'],
    minWords: 2,
    maxWords: 3,
    anchorRe: /столб|столик/i,
    guardRe: /предельн/i,
    maxPhonRatio: 0.2,
    maxConsDist: 1,
  },
  {
    canonical: 'деформационный шов',
    tag: 'деформационный шов',
    spokenVariants: ['деформационный шов'],
    minWords: 2,
    maxWords: 4,
    anchorRe: /ш[оа]в|шв/i,
    guardRe: /шве|шва|шву|швы/i,
    maxPhonRatio: 0.2,
    maxConsDist: 1,
  },
  {
    canonical: 'подферменная площадка',
    tag: 'подферменная площадка',
    spokenVariants: ['подферменная площадка'],
    minWords: 2,
    maxWords: 4,
    anchorRe: /площадк/i,
    maxPhonRatio: 0.2,
    maxConsDist: 1,
  },
  {
    canonical: 'шкафная стенка устоя',
    tag: 'шкафная стенка устоя',
    spokenVariants: ['шкафная стенка устоя'],
    minWords: 3,
    maxWords: 4,
    anchorRe: /стенк|усто/i,
    maxPhonRatio: 0.2,
    maxConsDist: 1,
  },
  {
    canonical: 'оголовок водопропускной трубы',
    tag: 'оголовок водопропускной трубы',
    spokenVariants: ['оголовок водопропускной трубы'],
    minWords: 3,
    maxWords: 5,
    anchorRe: /труб/i,
    maxPhonRatio: 0.22,
    maxConsDist: 2,
  },
  {
    canonical: 'балластное корыто',
    tag: 'балластное корыто',
    spokenVariants: ['балластное корыто'],
    minWords: 2,
    maxWords: 3,
    anchorRe: /корыт/i,
    maxPhonRatio: 0.2,
    maxConsDist: 1,
  },
  {
    canonical: 'гарнитура электропривода',
    tag: 'гарнитура электропривода',
    spokenVariants: ['гарнитура электропривода'],
    minWords: 2,
    maxWords: 4,
    anchorRe: /привод/i,
    maxPhonRatio: 0.22,
    maxConsDist: 2,
  },
  {
    canonical: 'остродефектный рельс',
    tag: 'остродефектный рельс',
    spokenVariants: ['остродефектный рельс'],
    minWords: 2,
    maxWords: 4,
    anchorRe: /рель?с/i,
    guardRe: /рамн|уравнител|контр|охранн/i,
    maxPhonRatio: 0.2,
    maxConsDist: 1,
  },
  {
    canonical: 'резинокордовый настил',
    tag: 'резинокордовый настил',
    spokenVariants: ['резинокордовый настил'],
    minWords: 2,
    maxWords: 4,
    anchorRe: /настил/i,
    guardRe: /переездн|тротуарн/i,
    maxPhonRatio: 0.2,
    maxConsDist: 1,
  },
  {
    canonical: 'уравнительный стык',
    tag: 'уравнительный стык',
    spokenVariants: ['уравнительный стык'],
    minWords: 2,
    maxWords: 4,
    anchorRe: /стык/i,
    guardRe: /стыка|стыке|стыку|сварн|изол|алюмотермит/i,
    maxPhonRatio: 0.2,
    maxConsDist: 1,
  },
  {
    canonical: 'уравнительный пролёт',
    tag: 'уравнительный пролёт',
    spokenVariants: ['уравнительный пролёт'],
    minWords: 2,
    maxWords: 4,
    anchorRe: /прол[её]т/i,
    guardRe: /^уравнительн/i,
    maxPhonRatio: 0.2,
    maxConsDist: 1,
  },
  {
    canonical: 'переводная кривая',
    tag: 'переводная кривая',
    spokenVariants: ['переводная кривая'],
    minWords: 2,
    maxWords: 3,
    anchorRe: /крив/i,
    guardRe: /кривой|кривую|закрестовин/i,
    maxPhonRatio: 0.22,
    maxConsDist: 2,
  },
  {
    canonical: 'переводной кривой',
    tag: 'переводная кривая',
    spokenVariants: ['переводной кривой'],
    minWords: 2,
    maxWords: 3,
    anchorRe: /кривой/i,
    guardRe: /закрестовин/i,
    maxPhonRatio: 0.22,
    maxConsDist: 2,
  },
  {
    canonical: 'ширина колеи',
    tag: 'ширина колеи',
    spokenVariants: ['ширина колеи'],
    minWords: 2,
    maxWords: 3,
    anchorRe: /(?:ширин|коле|коли)/i,
    guardRe: /уширен|сужен|перешивк/i,
    maxPhonRatio: 0.2,
    maxConsDist: 1,
  },
  {
    canonical: 'по эпюре',
    tag: 'эпюра',
    spokenVariants: ['по эпюре', 'по ипюре'],
    minWords: 2,
    maxWords: 3,
    anchorRe: /^по\s+/i,
    guardRe: /перегону|пути|стрелке|уровню|шаблону|пш|острожке/i,
    utteranceHintRe: /(?:шпал|установ|улож|разлож|сбит|нарушен|перегон|путь|пути|стрелк)/i,
    maxPhonRatio: 0.26,
    maxConsDist: 0,
  },
];

function extractContentStems(words: string[]): string[] {
  const stems: string[] = [];
  for (const w of words) {
    const low = w.toLowerCase();
    if (low.length >= 4) {
      let stem = splitRussianStem(low).stem;
      // For short 4-char nouns ("тяга"/"тяги", "шпал"/"шпалы", "путь"/"пути"), strip 1-char case ending so inflections match
      if (stem.length === 4 && /[аяиыуюеь]$/.test(stem)) {
        stem = stem.slice(0, 3);
      }
      stems.push(stem);
    }
  }
  return stems;
}

const COMPILED_PHONETIC_PHRASES: CompiledPhoneticPhrase[] = PHONETIC_PHRASE_SPECS.map((spec) => {
  const canonicalWords = spec.canonical.split(/\s+/);
  // Strip leading ^ from anchorRe so we can pre-filter specs across the whole utterance once
  const src = spec.anchorRe.source.startsWith('^')
    ? spec.anchorRe.source.slice(1)
    : spec.anchorRe.source;
  return {
    ...spec,
    canonicalWords,
    canonicalContentStems: extractContentStems(canonicalWords),
    utteranceAnchorRe: new RegExp(src, 'i'),
    targets: spec.spokenVariants.map((v) => {
      const phon = ruSpokenPhraseKey(v);
      return { phon, cons: ruConsonantSkeleton(phon), vowels: countPhonVowels(phon) };
    }),
  };
});

const EXACT_CANONICAL_SET = new Set<string>(COMPILED_PHONETIC_PHRASES.map((s) => s.canonical));

/**
 * Returns true if the candidate window is ALREADY a valid grammatical inflection of `spec.canonical`
 * (e.g. "трещина подферменной площадки", "замена остродефектного рельса", "на резинокордовом настиле")
 * so Layer 2.7 NEVER flattens valid indirect cases back into nominative!
 */
function isAlreadyValidInflection(windowWords: string[], spec: CompiledPhoneticPhrase): boolean {
  if (windowWords.length !== spec.canonicalWords.length) return false;
  if (spec.canonicalContentStems.length === 0) return false;

  const candStems = extractContentStems(windowWords);
  if (candStems.length !== spec.canonicalContentStems.length) return false;

  for (let i = 0; i < candStems.length; i += 1) {
    if (candStems[i] !== spec.canonicalContentStems[i]) {
      return false;
    }
  }
  return true;
}

/**
 * Space-invariant phonetic phrase repair (Layer 2.7).
 * Slides a 2..6 word window over horizontal-whitespace-separated tokens (never crossing punctuation or digits)
 * and restores railway phrases whose spoken consonant skeleton + phonetics closely match a canonical phrase.
 */
function applyPhoneticPhraseRepair(input: string, applied: Set<string>): string {
  // Fast utterance-level pre-filter: skip specs whose anchor or hint cannot appear anywhere in input
  const activeSpecs = COMPILED_PHONETIC_PHRASES.filter(
    (s) =>
      s.utteranceAnchorRe.test(input) &&
      (!s.utteranceHintRe || s.utteranceHintRe.test(input))
  );
  if (activeSpecs.length === 0) return input;

  // Split into alternating word tokens and separator tokens so punctuation/newlines are preserved intact
  const parts = input.split(/([а-яёa-z]+)/gi).filter((p) => p.length > 0);
  if (parts.length < 3) return input;

  // Collect indices of Cyrillic word tokens
  const wordPartIndices: number[] = [];
  for (let i = 0; i < parts.length; i += 1) {
    if (/^[а-яё]+$/i.test(parts[i])) {
      wordPartIndices.push(i);
    }
  }
  if (wordPartIndices.length < 2) return input;

  const result = [...parts];
  let wi = 0;

  while (wi < wordPartIndices.length) {
    // Pass A: O(1) skip if an already-exact canonical phrase starts at `wi`
    let exactSpan = 0;
    const maxWin = Math.min(6, wordPartIndices.length - wi);
    for (let winSize = maxWin; winSize >= 2; winSize -= 1) {
      const firstPartIdx = wordPartIndices[wi];
      const lastPartIdx = wordPartIndices[wi + winSize - 1];
      let cleanGap = true;
      for (let p = firstPartIdx + 1; p < lastPartIdx; p += 1) {
        if (!/^[а-яё]+$/i.test(parts[p]) && !/^[ \t]+$/.test(parts[p])) {
          cleanGap = false;
          break;
        }
      }
      if (!cleanGap) continue;
      const windowLower = parts.slice(firstPartIdx, lastPartIdx + 1).join('').toLowerCase();
      if (EXACT_CANONICAL_SET.has(windowLower)) {
        exactSpan = winSize;
        break;
      }
    }
    if (exactSpan > 0) {
      wi += exactSpan;
      continue;
    }

    // Pass B: evaluate ALL valid windows [2..maxWin] and pick the highest-precision match
    // (no blind greedy break, plus boundary-bloat guard so "по ширине колеи" never swallows "по"!)
    let bestPhrase: CompiledPhoneticPhrase | null = null;
    let bestSpan = 0;
    let bestScore = Infinity;

    for (let winSize = maxWin; winSize >= 2; winSize -= 1) {
      const firstPartIdx = wordPartIndices[wi];
      const lastPartIdx = wordPartIndices[wi + winSize - 1];

      const firstWordLow = parts[firstPartIdx].toLowerCase();
      const lastWordLow = parts[lastPartIdx].toLowerCase();
      if (/^(?:и|а|но|или)$/.test(firstWordLow) || /^[вискоуа]$/.test(lastWordLow)) {
        continue;
      }

      let cleanGap = true;
      for (let p = firstPartIdx + 1; p < lastPartIdx; p += 1) {
        if (!/^[а-яё]+$/i.test(parts[p]) && !/^[ \t]+$/.test(parts[p])) {
          cleanGap = false;
          break;
        }
      }
      if (!cleanGap) continue;

      const windowText = parts.slice(firstPartIdx, lastPartIdx + 1).join('');
      const windowLower = windowText.toLowerCase();
      const windowWords = windowLower.split(/[ \t]+/);

      let candPhon: string | null = null;
      let candCons = '';
      let candVowels = 0;

      for (const spec of activeSpecs) {
        if (winSize < spec.minWords || winSize > spec.maxWords) continue;
        if (windowLower === spec.canonical) continue;
        if (!spec.anchorRe.test(windowText)) continue;
        if (spec.guardRe && spec.guardRe.test(windowText)) continue;
        if (isAlreadyValidInflection(windowWords, spec)) continue;

        // Lazy phonetic key computation ONCE per window across all specs
        if (candPhon === null) {
          candPhon = ruSpokenPhraseKey(windowText);
          if (candPhon.length < 6) break;
          candCons = ruConsonantSkeleton(candPhon);
          candVowels = countPhonVowels(candPhon);
        }

        for (const t of spec.targets) {
          // Adaptive consonant threshold: short skeletons (<= 3 consonants like "ппр") require exact skeleton match
          const effectiveMaxCons =
            t.cons.length <= 3
              ? 0
              : t.cons.length <= 6
                ? Math.min(spec.maxConsDist, 1)
                : Math.min(spec.maxConsDist, 2);

          // Check short consonant skeleton FIRST (rejects ~90% of non-matches fast)
          if (Math.abs(candCons.length - t.cons.length) > effectiveMaxCons) continue;
          const consDist = fastLevenshtein(candCons, t.cons, effectiveMaxCons);
          if (consDist > effectiveMaxCons) continue;

          // Prevent swallowing/dropping 2+ syllables
          const maxVowelDiff = Math.max(2, Math.floor(t.vowels * 0.35));
          if (Math.abs(candVowels - t.vowels) > maxVowelDiff) continue;

          const maxLen = Math.max(candPhon.length, t.phon.length);
          const maxPhonEdits = Math.max(1, Math.floor(maxLen * spec.maxPhonRatio));
          const phonDist = fastLevenshtein(candPhon, t.phon, maxPhonEdits);
          if (phonDist > maxPhonEdits) continue;

          // Boundary-bloat guard: if window has MORE words than canonical, reject if trimming first or last word is just as good or better!
          if (winSize > spec.canonicalWords.length) {
            const trimFirst = windowWords.slice(1).join(' ');
            const trimLast = windowWords.slice(0, -1).join(' ');
            const tfPhon = ruSpokenPhraseKey(trimFirst);
            const tlPhon = ruSpokenPhraseKey(trimLast);
            const tfCons = ruConsonantSkeleton(tfPhon);
            const tlCons = ruConsonantSkeleton(tlPhon);
            const tfConsDist = fastLevenshtein(tfCons, t.cons, effectiveMaxCons);
            const tlConsDist = fastLevenshtein(tlCons, t.cons, effectiveMaxCons);
            if (
              (tfConsDist <= consDist && fastLevenshtein(tfPhon, t.phon, maxPhonEdits) <= phonDist) ||
              (tlConsDist <= consDist && fastLevenshtein(tlPhon, t.phon, maxPhonEdits) <= phonDist)
            ) {
              continue;
            }
          }

          const combinedScore =
            consDist * 3.0 +
            (phonDist / maxLen) * 2.0 -
            Math.min(spec.canonicalWords.length, 5) * 0.12;
          if (combinedScore < bestScore) {
            bestScore = combinedScore;
            bestPhrase = spec;
            bestSpan = winSize;
          }
        }
      }
    }

    if (bestPhrase && bestSpan > 0) {
      const firstPartIdx = wordPartIndices[wi];
      const lastPartIdx = wordPartIndices[wi + bestSpan - 1];
      const windowText = parts.slice(firstPartIdx, lastPartIdx + 1).join('');
      const replacement = preserveInitialCase(windowText, bestPhrase.canonical);
      result[firstPartIdx] = replacement;
      for (let p = firstPartIdx + 1; p <= lastPartIdx; p += 1) {
        result[p] = '';
      }
      applied.add(bestPhrase.tag);
      wi += bestSpan;
    } else {
      wi += 1;
    }
  }

  return result.join('');
}

// ============================================================================
// LAYER 2.5: CONTEXT-GATED ANCHOR COLLOCATION + PHONETIC MATCHING
// ============================================================================
// Only repairs a distorted word when BOTH:
//   (1) a known railway anchor word sits immediately to its left, AND
//   (2) the word is phonetically close to one of the narrow expected terms for that anchor.
// This catches unforeseen ASR mishearings ("износ астрака", "корень стряга", "по астружке")
// WITHOUT ever corrupting unrelated ordinary words ("износ накладки", "износ плиты").

const ANCHOR_PROTECTED_WORDS = new Set([
  'рельса', 'рельсов', 'рельсу', 'рельсе', 'шпалы', 'шпал', 'шпале',
  'накладки', 'накладку', 'накладке', 'подкладки', 'подкладку', 'прокладки', 'прокладку',
  'пути', 'путь', 'болта', 'болтов', 'болты', 'бруса', 'брусьев', 'брусья',
  'плиты', 'плит', 'опоры', 'устоя', 'кладки', 'колеи', 'стыка', 'стыков',
  'стрелки', 'перевода', 'тяги', 'серьги', 'башмака', 'подушки', 'кожуха',
  'моста', 'трубы', 'переезда', 'настила', 'настиле', 'знака', 'столба', 'клеммы', 'клемму',
  'участка', 'полотна', 'призмы', 'балласта', 'откоса', 'кювета', 'головки',
  'подошвы', 'шейки', 'металла', 'поверхности', 'профиля', 'габарита',
  'гравий', 'гравия', 'гравием',
]);

// Valid inflected stems that Layer 2.5 MUST NOT rewrite to another case/number
// (e.g., "заменить 2 костыля", "выкрашивание усовиков", "наплыв на остряк")
const VALID_DOMAIN_STEMS = new Set<string>([
  ...Array.from(CANONICAL_STEM_SET),
  'костыл',
  'шплинт',
  'гровер',
  'замыкател',
  'монорегулятор',
  'противоугон',
  'грави',
]);

interface AnchorContextGroup {
  anchorRe: RegExp;
  candidates: Array<{ form: string; tag: string }>;
  maxPhoneticDist: number;
  requireUtteranceHint?: RegExp;
}

const ANCHOR_CONTEXT_GROUPS: AnchorContextGroup[] = [
  {
    // Genitive turnout elements after measurement/defect anchors:
    // e.g. "износ астрака", "корень стряга", "неприлегание правого астрака", "полочка стак"
    anchorRe:
      /(^|[^а-яё])((?:износ[а-яё]*|корен[ьья]|корн[ея]|шаг[а-яё]*|полочк[аиуе]|отставани[ея]|понижени[ея]|неприлегани[ея]|прилегани[ея]|выкрашивани[ея]|накат[а-яё]*|наплавк[аиу]|вылет[а-яё]*|трещин[аыу]|излом[а-яё]*)\s+(?:(?:вертикальн[а-яё]*|боков[а-яё]*|правого|левого)\s+){0,2})([а-яё]{4,14})(?=$|[^а-яё])/gi,
    candidates: [
      { form: 'остряка', tag: 'остряк' },
      { form: 'остряков', tag: 'остряк' },
      { form: 'сердечника', tag: 'сердечник' },
      { form: 'усовика', tag: 'усовик' },
      { form: 'контррельса', tag: 'контррельс' },
      { form: 'крестовины', tag: 'крестовина' },
    ],
    maxPhoneticDist: 1.35,
  },
  {
    // Turnout surfaces/parts after "по / в / на" when turnout context exists
    anchorRe:
      /(^|[^а-яё])((?:неприлегани[а-яё]*\s+по|прилегани[а-яё]*\s+по|износ\s+по|по|в|на)\s+)([а-яё]{5,14})(?=$|[^а-яё])/gi,
    candidates: [
      { form: 'острожке', tag: 'острожка' },
      { form: 'крестовине', tag: 'крестовина' },
      { form: 'контррельсе', tag: 'контррельс' },
      { form: 'усовике', tag: 'усовик' },
      { form: 'сердечнике', tag: 'сердечник' },
      { form: 'остряке', tag: 'остряк' },
    ],
    maxPhoneticDist: 1.15,
    requireUtteranceHint:
      /(остряк|крестовин|стрелк|сп(?=$|[^а-яё])|неприлегани|подушк|башмак|контррельс|усовик|сердечник|острожк|пшв)/i,
  },
  {
    // Fastener/hardware parts after maintenance verbs
    anchorRe:
      /(^|[^а-яё])((?:заменить|подтянуть|установить|закрепить|протянуть|ослаблен[а-яё]*|ослабл[а-яё]*|отсутству[а-яё]*|срез)\s+(?:\d+\s+)?)([а-яё]{5,15})(?=$|[^а-яё])/gi,
    candidates: [
      { form: 'шплинт', tag: 'шплинт' },
      { form: 'шплинты', tag: 'шплинты' },
      { form: 'гровер', tag: 'гровер' },
      { form: 'гроверы', tag: 'гроверы' },
      { form: 'костыль', tag: 'костыль' },
      { form: 'костыли', tag: 'костыли' },
      { form: 'противоугон', tag: 'противоугон' },
      { form: 'противоугоны', tag: 'противоугон' },
      { form: 'замыкатель', tag: 'замыкатель' },
      { form: 'монорегулятор', tag: 'монорегулятор' },
    ],
    maxPhoneticDist: 1.15,
  },
];

function applyAnchorContextRepair(input: string, applied: Set<string>): string {
  let out = input;

  for (const group of ANCHOR_CONTEXT_GROUPS) {
    if (group.requireUtteranceHint && !group.requireUtteranceHint.test(out)) {
      continue;
    }

    const exactForms = new Set(group.candidates.map((c) => c.form));
    group.anchorRe.lastIndex = 0;

    out = out.replace(
      group.anchorRe,
      (fullMatch, prefix: string, anchor: string, rawWord: string) => {
        const lower = rawWord.toLowerCase();
        if (
          exactForms.has(lower) ||
          SAFE_COMMON_WORDS.has(lower) ||
          ANCHOR_PROTECTED_WORDS.has(lower) ||
          VALID_DOMAIN_STEMS.has(splitRussianStem(lower).stem)
        ) {
          return fullMatch;
        }

        const wordKey = ruPhoneticKey(lower);
        let best: { form: string; tag: string; dist: number } | null = null;
        let tie = false;

        for (const cand of group.candidates) {
          const candKey = ruPhoneticKey(cand.form);
          const dist = weightedEditDistance(wordKey, candKey);
          if (dist <= group.maxPhoneticDist) {
            if (!best || dist < best.dist - 0.05) {
              best = { form: cand.form, tag: cand.tag, dist };
              tie = false;
            } else if (Math.abs(dist - best.dist) <= 0.05) {
              tie = true;
            }
          }
        }

        if (best && !tie) {
          applied.add(best.tag);
          return `${prefix}${anchor}${preserveInitialCase(rawWord, best.form)}`;
        }
        return fullMatch;
      }
    );
  }

  return out;
}

function applyPhoneticFuzzyRepair(input: string, applied: Set<string>): string {
  return input.replace(/[а-яё]{5,}/gi, (word) => {
    const lower = word.toLowerCase();
    if (SAFE_COMMON_WORDS.has(lower)) return word;

    const { stem, ending } = splitRussianStem(lower);
    if (stem.length < 5 || CANONICAL_STEM_SET.has(stem)) return word;

    const key = ruPhoneticKey(stem);
    const exactBucket = PHONETIC_INDEX.get(key);
    if (exactBucket && exactBucket.length === 1) {
      const cand = exactBucket[0];
      // Never strip a valid double "нн" adjective suffix (e.g. "крестовинный" != "крестовиный")
      if (
        !(stem.endsWith('нн') && cand.stem === stem.slice(0, -1)) &&
        weightedEditDistance(stem, cand.stem) <= 1.45
      ) {
        applied.add(cand.tag);
        return preserveInitialCase(word, `${cand.stem}${ending}`);
      }
    }

    // For long technical words (>= 7 chars), check close edit distance with same initial phonetic char
    // Stricter threshold for 7-char stems (<= 0.85: only confusable vowels/voicing/transposition)
    // to prevent corrupting common words like "перенос" -> "перекос".
    if (stem.length >= 7) {
      const maxDist = stem.length === 7 ? 0.85 : 1.15;
      let best: { stem: string; tag: string; dist: number } | null = null;
      let tie = false;

      for (const cand of CANONICAL_DOMAIN_STEMS) {
        if (Math.abs(cand.stem.length - stem.length) > 1) continue;
        if (ruPhoneticKey(cand.stem[0]) !== key[0]) continue;
        if (stem.endsWith('нн') && cand.stem === stem.slice(0, -1)) continue;
        const d = weightedEditDistance(stem, cand.stem);
        if (d <= maxDist) {
          if (!best || d < best.dist) {
            best = { ...cand, dist: d };
            tie = false;
          } else if (Math.abs(d - best.dist) < 0.05) {
            tie = true;
          }
        }
      }

      if (best && !tie) {
        applied.add(best.tag);
        return preserveInitialCase(word, `${best.stem}${ending}`);
      }
    }

    return word;
  });
}

// ============================================================================
// LAYER 3: SPOKEN RUSSIAN NUMBERS (0..9999) & RAILWAY UNIT NORMALIZATION
// ============================================================================

const THOUSAND_MULTIPLIERS: Record<string, number> = {
  одна: 1, две: 2, два: 2, три: 3, четыре: 4, пять: 5, шесть: 6, семь: 7, восемь: 8, девять: 9,
};
const THOUSAND_WORDS = new Set(['тысяча', 'тысячи', 'тысяч', 'тысячный', 'тысячного']);

const HUNDREDS: Record<string, number> = {
  сто: 100, ста: 100, сотый: 100, сотого: 100, сотом: 100,
  двести: 200, двухсот: 200, двухсотый: 200,
  триста: 300, трёхсот: 300, трехсот: 300, трёхсотый: 300, трехсотый: 300,
  четыреста: 400, четырёхсот: 400, четырехсот: 400, четырёхсотый: 400, четырехсотый: 400,
  пятьсот: 500, пятисот: 500, пятисотый: 500,
  шестьсот: 600, шестисот: 600, шестисотый: 600,
  семьсот: 700, семисот: 700, семисотый: 700,
  восемьсот: 800, восьмисот: 800, восьмисотый: 800,
  девятьсот: 900, девятисот: 900, девятисотый: 900,
};

const TENS: Record<string, number> = {
  двадцать: 20, двадцати: 20, двадцатый: 20, двадцатого: 20, двадцатом: 20, двадцатому: 20, двадцатая: 20, двадцатой: 20, двадцатую: 20,
  тридцать: 30, тридцати: 30, тридцатый: 30, тридцатого: 30, тридцатом: 30, тридцатому: 30, тридцатая: 30, тридцатой: 30, тридцатую: 30,
  сорок: 40, сорока: 40, сороковой: 40, сорокового: 40, сороковом: 40, сороковому: 40, сороковая: 40, сороковую: 40,
  пятьдесят: 50, пятидесяти: 50, пятидесятый: 50, пятидесятом: 50, пятидесятому: 50, пятидесятая: 50, пятидесятой: 50,
  шестьдесят: 60, шестидесяти: 60, шестидесятый: 60, шестидесятом: 60, шестидесятая: 60, шестидесятой: 60,
  семьдесят: 70, семидесяти: 70, семидесятый: 70, семидесятом: 70, семидесятая: 70, семидесятой: 70,
  восемьдесят: 80, восьмидесяти: 80, восьмидесятый: 80, восьмидесятом: 80, восьмидесятая: 80, восьмидесятой: 80,
  девяносто: 90, девяноста: 90, девяностый: 90, девяностом: 90, девяностая: 90, девяностой: 90,
};

const TEENS_AND_UNITS: Record<string, number> = {
  ноль: 0, нуля: 0, нулевой: 0, нулевого: 0, нулевому: 0,
  один: 1, одна: 1, одно: 1, одного: 1, одному: 1, одном: 1, одним: 1, одной: 1, одну: 1, первый: 1, первого: 1, первом: 1, первому: 1, первая: 1, первую: 1, первой: 1, первое: 1,
  два: 2, две: 2, двух: 2, двум: 2, двумя: 2, второй: 2, второго: 2, втором: 2, второму: 2, вторая: 2, вторую: 2, второе: 2,
  три: 3, трёх: 3, трех: 3, трём: 3, трем: 3, тремя: 3, третий: 3, третьего: 3, третьем: 3, третьему: 3, третья: 3, третью: 3, третьей: 3, третье: 3,
  четыре: 4, четырёх: 4, четырех: 4, четырём: 4, четырем: 4, четвёртый: 4, четвертый: 4, четвёртого: 4, четвертого: 4, четвёртом: 4, четвертом: 4, четвёртому: 4, четвертому: 4, четвёртая: 4, четвертая: 4, четвёртой: 4, четвертой: 4, четвёртую: 4, четвертую: 4, четвёртое: 4, четвертое: 4,
  пять: 5, пяти: 5, пятый: 5, пятого: 5, пятом: 5, пятому: 5, пятая: 5, пятой: 5, пятую: 5, пятое: 5,
  шесть: 6, шести: 6, шестой: 6, шестого: 6, шестом: 6, шестому: 6, шестая: 6, шестую: 6,
  семь: 7, семи: 7, седьмой: 7, седьмого: 7, седьмом: 7, седьмому: 7, седьмая: 7, седьмую: 7,
  восемь: 8, восьми: 8, восьмой: 8, восьмого: 8, восьмом: 8, восьмому: 8, восьмая: 8, восьмую: 8,
  девять: 9, девяти: 9, девятый: 9, девятого: 9, девятом: 9, девятому: 9, девятая: 9, девятой: 9, девятую: 9,
  десять: 10, десяти: 10, десятый: 10, десятого: 10, десятом: 10, десятому: 10, десятая: 10, десятой: 10, десятую: 10,
  одиннадцать: 11, одиннадцати: 11, одиннадцатый: 11, одиннадцатого: 11, одиннадцатом: 11, одиннадцатому: 11, одиннадцатая: 11, одиннадцатой: 11,
  двенадцать: 12, двенадцати: 12, двенадцатый: 12, двенадцатого: 12, двенадцатом: 12, двенадцатому: 12, двенадцатая: 12, двенадцатой: 12,
  тринадцать: 13, тринадцати: 13, тринадцатый: 13, тринадцатого: 13, тринадцатом: 13, тринадцатому: 13, тринадцатая: 13, тринадцатой: 13,
  четырнадцать: 14, четырнадцати: 14, четырнадцатый: 14, четырнадцатого: 14, четырнадцатом: 14, четырнадцатому: 14, четырнадцатая: 14, четырнадцатой: 14,
  пятнадцать: 15, пятнадцати: 15, пятнадцатый: 15, пятнадцатого: 15, пятнадцатом: 15, пятнадцатому: 15, пятнадцатая: 15, пятнадцатой: 15,
  шестнадцать: 16, шестнадцати: 16, шестнадцатый: 16, шестнадцатого: 16, шестнадцатом: 16, шестнадцатому: 16, шестнадцатая: 16, шестнадцатой: 16,
  семнадцать: 17, семнадцати: 17, семнадцатый: 17, семнадцатого: 17, семнадцатом: 17, семнадцатому: 17, семнадцатая: 17, семнадцатой: 17,
  восемнадцать: 18, восемнадцати: 18, восемнадцатый: 18, восемнадцатого: 18, восемнадцатом: 18, восемнадцатому: 18, восемнадцатая: 18, восемнадцатой: 18,
  девятнадцать: 19, девятнадцати: 19, девятнадцатый: 19, девятнадцатого: 19, девятнадцатом: 19, девятнадцатому: 19, девятнадцатая: 19, девятнадцатой: 19,
};

export function parseSpokenRussianNumber(phrase: string): number | null {
  const words = phrase.toLowerCase().trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return null;

  let total = 0;
  let used = false;
  let idx = 0;

  if (THOUSAND_WORDS.has(words[idx])) {
    total += 1000;
    used = true;
    idx += 1;
  } else if (
    idx + 1 < words.length &&
    words[idx] in THOUSAND_MULTIPLIERS &&
    THOUSAND_WORDS.has(words[idx + 1])
  ) {
    total += THOUSAND_MULTIPLIERS[words[idx]] * 1000;
    used = true;
    idx += 2;
  }

  let stage = 0;
  for (; idx < words.length; idx++) {
    const w = words[idx];
    if (w in HUNDREDS && stage < 1) {
      total += HUNDREDS[w];
      stage = 1;
      used = true;
    } else if (w in TENS && stage < 2) {
      total += TENS[w];
      stage = 2;
      used = true;
    } else if (w in TEENS_AND_UNITS && stage < 3) {
      const val = TEENS_AND_UNITS[w];
      if (stage === 2 && val >= 10) return null;
      total += val;
      stage = 3;
      used = true;
    } else {
      return null;
    }
  }

  return used ? total : null;
}

const ALL_NUM_WORDS = Array.from(
  new Set([
    ...Array.from(THOUSAND_WORDS),
    ...Object.keys(THOUSAND_MULTIPLIERS),
    ...Object.keys(HUNDREDS),
    ...Object.keys(TENS),
    ...Object.keys(TEENS_AND_UNITS),
  ])
).sort((a, b) => b.length - a.length);

const NUM_WORD_GROUP = `(?:${ALL_NUM_WORDS.join('|')})`;
const SPOKEN_NUM_SEQ = `${NUM_WORD_GROUP}(?:\\s+${NUM_WORD_GROUP}){0,4}`;

const CLUSTER_RE = new RegExp(
  `(^|[^а-яёa-z0-9])(куст[а-яё]*\\s+из|провис[а-яё]*(?:\\s+на)?)\\s+(${SPOKEN_NUM_SEQ})(?=$|[^а-яёa-z0-9])`,
  'gi'
);

const BEFORE_UNIT_ADJ =
  '(?:(?:переводн|мостов|отбойн|охранн|деревянн|негодн|железобетонн|стыков|клеммн|закладн|лапчат|корнев|тарельчат|двухвитков|подрельсов|нашпальн|торцов|пучинн|путев|высокопрочн)[а-яё]*\\s+)?';

const BEFORE_UNIT_RE = new RegExp(
  `(^|[^а-яёa-z0-9])(${SPOKEN_NUM_SEQ})\\s+(километр[а-яё]*|км|пикет[а-яё]*|пк|миллиметр[а-яё]*|мм|сантиметр[а-яё]*|см|погонн[а-яё]*\\s+метр[а-яё]*|метр[а-яё]*|${BEFORE_UNIT_ADJ}(?:шпал[а-яё]*|брус[а-яё]*|прокладк[а-яё]*|подкладк[а-яё]*|костыл[а-яё]*|болт[а-яё]*|шайб[а-яё]*|монорегулятор[а-яё]*|клемм[а-яё]*|шуруп[а-яё]*|накладк[а-яё]*|вкладыш[а-яё]*)|опор[а-яё]*|прол[её]т[а-яё]*|звен[а-яё]*|штук[аи]?|шт|стрелочн[а-яё]*\\s+перевод[а-яё]*|стрелк[а-яё]*|тупик[а-яё]*|(?:главн|боков|при[её]мо[-\\s]?отправочн|сортировочн|вытяжн|ходо?в|обгонн|соединительн|погрузочн|деповск)[а-яё]*\\s+пут[а-яё]*|главн(?:ому|ом|ый)|путь|пути)(?=$|[^а-яёa-z0-9])`,
  'gi'
);

const AFTER_KEYWORD_RE = new RegExp(
  `(^|[^а-яёa-z0-9])(километр[а-яё]*|км|пикет[а-яё]*|пк|номер|№|стрелк[а-яё]*|перевод[а-яё]*|сп|звен[а-яё]*|зв|путь|пути|опор[а-яё]*|плюс|минус|шаблон|просадка|уширение|сужение|перекос|износ|зазор|уровень|рихтовка|накат|ступень[а-яё]*|скорост[а-яё]*|ограничени[а-яё]*|код[а-яё]*|до)\\s+(${SPOKEN_NUM_SEQ})(?=$|[^а-яёa-z0-9])`,
  'gi'
);

const FROG_MAP: Array<[RegExp, string]> = [
  [/(^|[^а-яёa-z0-9])(один\s+(?:к|дробь)\s+двадцати\s+двум|одн(?:а|ой|у)\s+двадцать\s+втор(?:ая|ой|ую)|1\s+(?:к|дробь)\s+22(?:-?ти)?|1\s*\/\s*22)(?=$|[^а-яёa-z0-9])/gi, '1/22'],
  [/(^|[^а-яёa-z0-9])(один\s+(?:к|дробь)\s+восемнадцати|одн(?:а|ой|у)\s+восемнадцат(?:ая|ой|ую)|1\s+(?:к|дробь)\s+18(?:-?ти)?|1\s*\/\s*18)(?=$|[^а-яёa-z0-9])/gi, '1/18'],
  [/(^|[^а-яёa-z0-9])(один\s+(?:к|дробь)\s+тринадцати|одн(?:а|ой|у)\s+тринадцат(?:ая|ой|ую)|1\s+(?:к|дробь)\s+13(?:-?ти)?|1\s*\/\s*13)(?=$|[^а-яёa-z0-9])/gi, '1/13'],
  [/(^|[^а-яёa-z0-9])(один\s+(?:к|дробь)\s+одиннадцати|одн(?:а|ой|у)\s+одиннадцат(?:ая|ой|ую)|1\s+(?:к|дробь)\s+11(?:-?ти)?|1\s*\/\s*11)(?=$|[^а-яёa-z0-9])/gi, '1/11'],
  [/(^|[^а-яёa-z0-9])(один\s+(?:к|дробь)\s+девяти|одн(?:а|ой|у)\s+девят(?:ая|ой|ую)|1\s+(?:к|дробь)\s+9(?:-?ти)?|1\s*\/\s*9)(?=$|[^а-яёa-z0-9])/gi, '1/9'],
  [/(^|[^а-яёa-z0-9])(один\s+(?:к|дробь)\s+восьми|одн(?:а|ой|у)\s+восьм(?:ая|ой|ую)|1\s+(?:к|дробь)\s+8(?:-?ти)?|1\s*\/\s*8)(?=$|[^а-яёa-z0-9])/gi, '1/8'],
  [/(^|[^а-яёa-z0-9])(один\s+(?:к|дробь)\s+семи|одн(?:а|ой|у)\s+седьм(?:ая|ой|ую)|1\s+(?:к|дробь)\s+7(?:-?ти)?|1\s*\/\s*7)(?=$|[^а-яёa-z0-9])/gi, '1/7'],
  [/(^|[^а-яёa-z0-9])(один\s+(?:к|дробь)\s+шести|одн(?:а|ой|у)\s+шест(?:ая|ой|ую)|1\s+(?:к|дробь)\s+6(?:-?ти)?|1\s*\/\s*6)(?=$|[^а-яёa-z0-9])/gi, '1/6'],
  [/(^|[^а-яёa-z0-9])(два\s+(?:к|дробь)\s+девяти|2\s+(?:к|дробь)\s+9(?:-?ти)?|2\s*\/\s*9)(?=$|[^а-яёa-z0-9])/gi, '2/9'],
  [/(^|[^а-яёa-z0-9])(два\s+(?:к|дробь)\s+одиннадцати|2\s+(?:к|дробь)\s+11(?:-?ти)?|2\s*\/\s*11)(?=$|[^а-яёa-z0-9])/gi, '2/11'],
];

const SINGLE_DIGIT_WORDS: Record<string, number> = {
  один: 1, одна: 1, два: 2, две: 2, три: 3, четыре: 4, пять: 5, шесть: 6, семь: 7, восемь: 8, девять: 9,
};
const SINGLE_DIGIT_GROUP = `(?:[1-9]|${Object.keys(SINGLE_DIGIT_WORDS).join('|')})`;

function parseDigitOrSpoken(raw: string): number | null {
  const trimmed = raw.trim().toLowerCase();
  if (/^\d+$/.test(trimmed)) return Number(trimmed);
  if (trimmed in SINGLE_DIGIT_WORDS) return SINGLE_DIGIT_WORDS[trimmed];
  return parseSpokenRussianNumber(trimmed);
}

const DEFECT_QUALIFIER_GROUP =
  '(?:по\\s+пшв?|по\\s+шаблону|пучинн[а-яё]*\\s+горб[а-яё]*|просадк[а-яё]*|перекос[а-яё]*|уширени[а-яё]*|сужени[а-яё]*|зазор[а-яё]*|уров(?:ен[ь]?|н[яюе][а-яё]*)|отставани[а-яё]*|понижени[а-яё]*|шаг|износ[а-яё]*|просвет[а-яё]*|ступен[а-яё]*|угон[а-яё]*|накат[а-яё]*|неприлегани[а-яё]*|глубин(?:а|ы|е|у|ой|ою)|в\\s+сечени[ия])(?:\\s+(?:в\\s+острие|в\\s+корне|в\\s+горле|в\\s+хвосте|в\\s+уравнительном\\s+стыке|по\\s+острожк[а-яё]*|по|от|против|до|левого|правого|левому|правому|рамного|рамному|температурн[а-яё]*|головк[а-яё]*|седловин[а-яё]*|плет[ьи]|коле[ияю]|остряк[а-яё]*|сердечник[а-яё]*|усовик[а-яё]*|крестовин[а-яё]*|контррельс[а-яё]*|накладк[а-яё]*|рельс[а-яё]*|ж[её]лоб[а-яё]*|пшв?|шаблону)){0,5}';

const NON_MM_FOLLOW_GUARD =
  '(?!\\s*(?:[.,:]\\d|-(?:[а-яё]|–|—)|[-–—]\\s*\\d|мм|см|м(?=$|[^а-яё])|км|шт|п\\.м\\.|%|°|\\/|миллиметр|сантиметр|метр|километр|штук|погонн|степен|балл|раз(?=$|[^а-яё])|шпал|болт|брус|наклад|рельс|пут[ьиея]|главн[а-яё]*\\s+пут|боков[а-яё]*\\s+пут|при[её]мо|стрелк|стрелочн|сп(?=$|[^а-яё])|пк(?=$|[^а-яё0-9])|пикет|звен|зв\\.?|опор|прол[её]т|с\\s+половин|запят|цел[а-яё]*|и\\s+(?:[1-9]|один|одна|два|две|три|четыре|пять|шесть|семь|восемь|девять)(?=$|[^а-яё0-9])))';

function normalizeRailwayNumbersAndUnits(input: string, applied: Set<string>): string {
  let out = input;

  for (const [re, val] of FROG_MAP) {
    out = out.replace(re, (_m, p1: string) => {
      applied.add(val);
      return `${p1}${val}`;
    });
  }

  // Context-gated frog grades from keyboard dictation ("марка 1 11", "марки 1-9", "марка 1:9", "марка 1 на 11")
  out = out.replace(
    /(^|[^а-яёa-z0-9])((?:марк[аиеу](?:\s+крестовин[ые]?)?|крестовин[аеуы]|перевод[а-яё]*\s+марк[аиеу])\s+)0?1[\s:-]+(6|7|8|9|11|13|18|22)(?=$|[^а-яёa-z0-9])/gi,
    (_m, p1: string, anchor: string, denom: string) => {
      applied.add(`1/${denom}`);
      return `${p1}${anchor}1/${denom}`;
    }
  );
  out = out.replace(
    /(^|[^а-яёa-z0-9])((?:марк[аиеу](?:\s+крестовин[ые]?)?|крестовин[аеуы])\s+)(?:1|один)\s+на\s+(9|11|девять|одиннадцать)(?=$|[^а-яёa-z0-9])/gi,
    (_m, p1: string, anchor: string, dRaw: string) => {
      const denom = /9|девят/i.test(dRaw) ? '9' : '11';
      applied.add(`1/${denom}`);
      return `${p1}${anchor}1/${denom}`;
    }
  );

  // v3.4.0: Spaced / clock-time 4-digit track gauge & frog measurements from iOS/Gboard
  // ("ширина колеи 15 40", "шаблон 15:38", "промер 14 72", "колея 1 540 мм", "по шаблону пятнадцать сорок")
  const GAUGE_ANCHOR =
    '(?:шаблон[а-яё]*|ширин[а-яё]*\\s+коле[яеию]|коле[яеию]|уширени[а-яё]*|сужени[а-яё]*|промер[а-яё]*|контррельс[а-яё]*|пшв?|ординат[а-яё]*|сердечник[а-яё]*|усовик[а-яё]*)';
  out = out.replace(
    new RegExp(
      `(^|[^а-яёa-z0-9])(${GAUGE_ANCHOR}\\s+)(15|14)[\\s:]+([0-5]\\d|7\\d|8\\d)(?=$|[^а-яёa-z0-9])`,
      'gi'
    ),
    (match, p1: string, anchor: string, hi: string, lo: string) => {
      const joined = `${hi}${lo}`;
      const num = Number(joined);
      if (!((num >= 1500 && num <= 1560) || (num >= 1430 && num <= 1489))) return match;
      applied.add(joined);
      return `${p1}${anchor}${joined}`;
    }
  );
  // Thousand-space separator in measurements ("1 540 мм", "1 520 мм", "1 472 мм")
  out = out.replace(
    /(^|[^а-яёa-z0-9])1\s+(\d{3})(?=\s*(?:мм|миллиметр|км|километр|м(?=$|[^а-яё])))/gi,
    (_m, p1: string, tail3: string) => {
      applied.add(`1${tail3}`);
      return `${p1}1${tail3}`;
    }
  );
  // Spoken 2-part gauge ("по шаблону пятнадцать сорок" -> "по шаблону 1540")
  out = out.replace(
    new RegExp(
      `(^|[^а-яёa-z0-9])(${GAUGE_ANCHOR}\\s+)(пятнадцать|четырнадцать)\\s+(двадцать|тридцать|сорок|пятьдесят|семьдесят|восемьдесят)(?:\\s+(один|два|три|четыре|пять|шесть|семь|восемь|девять))?(?=$|[^а-яёa-z0-9])`,
      'gi'
    ),
    (_m, p1: string, anchor: string, hiW: string, tensW: string, unitW: string | undefined) => {
      const hi = hiW.toLowerCase() === 'пятнадцать' ? '15' : '14';
      const tensVal = parseSpokenRussianNumber(unitW ? `${tensW} ${unitW}` : tensW);
      if (tensVal === null) return _m;
      const joined = `${hi}${String(tensVal).padStart(2, '0')}`;
      applied.add(joined);
      return `${p1}${anchor}${joined}`;
    }
  );

  // "плюс минус N" -> "±N"
  out = out.replace(
    /(^|[^а-яёa-z0-9])плюс\s+минус\s+(\d+(?:[.,]\d+)?)/gi,
    (_m, p1: string, num: string) => {
      applied.add(`±${num}`);
      return `${p1}±${num}`;
    }
  );

  // "полмиллиметра" / "полсантиметра" / "полметра" -> "0,5 мм / см / м"
  out = out.replace(/(^|[^а-яёa-z0-9])полмиллиметра(?=$|[^а-яёa-z0-9])/gi, (_m, p1: string) => {
    applied.add('0,5 мм');
    return `${p1}0,5 мм`;
  });
  out = out.replace(/(^|[^а-яёa-z0-9])полсантиметра(?=$|[^а-яёa-z0-9])/gi, (_m, p1: string) => {
    applied.add('0,5 см');
    return `${p1}0,5 см`;
  });
  out = out.replace(/(^|[^а-яёa-z0-9])полметра(?=$|[^а-яёa-z0-9])/gi, (_m, p1: string) => {
    applied.add('0,5 м');
    return `${p1}0,5 м`;
  });

  // Signals & traffic lights: сигнал / светофор Н-3, М8, Ч, Ч-2, ЧМ-2, НМ-1
  out = out.replace(
    /(^|[^а-яёa-z0-9])(сигнал[а-яё]*|светофор[а-яё]*)\s+(эн|н)\s*[-]?\s*(\d+)(?=$|[^а-яёa-z0-9])/gi,
    (full, p1: string, sig: string, _let: string, num: string) => {
      const rep = `${p1}${sig} Н-${num}`;
      if (rep !== full) applied.add(`Н-${num}`);
      return rep;
    }
  );
  out = out.replace(
    /(^|[^а-яёa-z0-9])(сигнал[а-яё]*|светофор[а-яё]*)\s+(эм|м)\s*[-]?\s*(\d+)(?=$|[^а-яёa-z0-9])/gi,
    (full, p1: string, sig: string, _let: string, num: string) => {
      const rep = `${p1}${sig} М${num}`;
      if (rep !== full) applied.add(`М${num}`);
      return rep;
    }
  );
  out = out.replace(
    /(^|[^а-яёa-z0-9])(сигнал[а-яё]*|светофор[а-яё]*)\s+(чэ|че|ч)\s*[-]?\s*(\d+)(?=$|[^а-яёa-z0-9])/gi,
    (full, p1: string, sig: string, _let: string, num: string) => {
      const rep = `${p1}${sig} Ч-${num}`;
      if (rep !== full) applied.add(`Ч-${num}`);
      return rep;
    }
  );
  out = out.replace(
    /(^|[^а-яёa-z0-9])(сигнал[а-яё]*|светофор[а-яё]*)\s+(чэ|че|ч)(?=$|[^а-яёa-z0-9])/gi,
    (full, p1: string, sig: string) => {
      const rep = `${p1}${sig} Ч`;
      if (rep !== full) applied.add('сигнал Ч');
      return rep;
    }
  );

  const normSign = (s?: string): string => {
    if (!s) return '';
    const low = s.trim().toLowerCase();
    if (low === 'плюс' || low === '+') return '+';
    if (low === 'минус' || low === '-') return '-';
    return '';
  };

  // Spoken decimals & fractions (BEFORE integer BEFORE_UNIT_RE / AFTER_KEYWORD_RE!)
  // 1. "(плюс/минус/+-) полтора миллиметра / сантиметра / метра / километра" -> "[+-]1,5 мм / см / м / км"
  out = out.replace(
    /(^|[^а-яёa-z0-9])(?:(плюс|минус|[+-])\s*)?полтор[аы]\s+(миллиметр[а-яё]*|мм|сантиметр[а-яё]*|см|километр[а-яё]*|км|погонн[а-яё]*\s+метр[а-яё]*|метр[а-яё]*)(?=$|[^а-яёa-z0-9])/gi,
    (_m, p1: string, signRaw: string | undefined, unit: string) => {
      const sign = normSign(signRaw);
      const u = unit.toLowerCase();
      const shortU = u.startsWith('милли') || u === 'мм'
        ? 'мм'
        : u.startsWith('санти') || u === 'см'
          ? 'см'
          : u.startsWith('кило') || u === 'км'
            ? 'км'
            : u.startsWith('погон')
              ? 'п.м.'
              : 'м';
      applied.add(`${sign}1,5 ${shortU}`);
      return `${p1}${sign}1,5 ${shortU}`;
    }
  );
  // "понижение остряка полтора" / "уровень минус полтора" -> "... -1,5 мм"
  out = out.replace(
    new RegExp(`(^|[^а-яёa-z0-9])(${DEFECT_QUALIFIER_GROUP})\\s+(?:(плюс|минус|[+-])\\s*)?полтор[аы]${NON_MM_FOLLOW_GUARD}(?=$|[^а-яёa-z0-9])`, 'gi'),
    (_m, p1: string, kw: string, signRaw: string | undefined) => {
      const sign = normSign(signRaw);
      applied.add(`${sign}1,5 мм`);
      return `${p1}${kw} ${sign}1,5 мм`;
    }
  );
  // 2. "[+-]X с половиной/половины <unit>" or "<defect> [+-]X с половиной/половины" -> "[+-]X,5 <unit|мм>"
  out = out.replace(
    new RegExp(
      `(^|[^а-яёa-z0-9])(?:(плюс|минус|[+-])\\s*)?(\\d{1,2}|${SPOKEN_NUM_SEQ})\\s+с\\s+половин(?:ой|ы)\\s+(миллиметр[а-яё]*|мм|сантиметр[а-яё]*|см|километр[а-яё]*|км|погонн[а-яё]*\\s+метр[а-яё]*|метр[а-яё]*)(?=$|[^а-яёa-z0-9])`,
      'gi'
    ),
    (match, p1: string, signRaw: string | undefined, numRaw: string, unit: string) => {
      const n = parseDigitOrSpoken(numRaw);
      if (n === null || n > 99) return match;
      const sign = normSign(signRaw);
      const u = unit.toLowerCase();
      const shortU = u.startsWith('милли') || u === 'мм'
        ? 'мм'
        : u.startsWith('санти') || u === 'см'
          ? 'см'
          : u.startsWith('кило') || u === 'км'
            ? 'км'
            : u.startsWith('погон')
              ? 'п.м.'
              : 'м';
      applied.add(`${sign}${n},5 ${shortU}`);
      return `${p1}${sign}${n},5 ${shortU}`;
    }
  );
  out = out.replace(
    new RegExp(
      `(^|[^а-яёa-z0-9])(${DEFECT_QUALIFIER_GROUP})\\s+(?:(плюс|минус|[+-])\\s*)?(\\d{1,2}|${SPOKEN_NUM_SEQ})\\s+с\\s+половин(?:ой|ы)${NON_MM_FOLLOW_GUARD}(?=$|[^а-яёa-z0-9])`,
      'gi'
    ),
    (match, p1: string, kw: string, signRaw: string | undefined, numRaw: string) => {
      const n = parseDigitOrSpoken(numRaw);
      if (n === null || n > 99) return match;
      const sign = normSign(signRaw);
      applied.add(`${sign}${n},5 мм`);
      return `${p1}${kw} ${sign}${n},5 мм`;
    }
  );
  // 2.5. Rail defect codes (НТД/ЦП) with dot, comma, spaced dot, OR space ("код 21 1", "код 30Г 1", "дефект 53. 1", "ОДР 30В, 2")
  const normalizeDefectCodes = (s: string): string => {
    let r = s.replace(
      new RegExp(
        `(^|[^а-яёa-z0-9])((?:код[а-яё]*|дефект[а-яё]*|одр|др|расслоени[а-яё]*)\\s+)(\\d{2}|${SPOKEN_NUM_SEQ})(?:\\s*(вэ|гэ|в|г))?\\s*(?:точка|[.,])\\s*(${SINGLE_DIGIT_GROUP})(?=$|[^а-яёa-z0-9])`,
        'gi'
      ),
      (match, p1: string, anchor: string, codeRaw: string, letRaw: string | undefined, subRaw: string) => {
        const codeVal = parseDigitOrSpoken(codeRaw);
        const subVal = parseDigitOrSpoken(subRaw);
        if (codeVal === null || codeVal < 10 || codeVal > 99 || subVal === null || subVal > 3) return match;
        const letter = letRaw
          ? letRaw.toLowerCase().startsWith('г')
            ? 'Г'
            : 'В'
          : '';
        const formatted = `${codeVal}${letter}.${subVal}`;
        applied.add(formatted);
        return `${p1}${anchor}${formatted}`;
      }
    );
    // Space-separated defect code ("код 21 1", "код 30Г 1", "ОДР 30 в 2", "код двадцать один один")
    r = r.replace(
      new RegExp(
        `(^|[^а-яёa-z0-9])((?:код[а-яё]*|дефект[а-яё]*|одр|др|расслоени[а-яё]*)\\s+)(\\d{2}|${SPOKEN_NUM_SEQ})(?:\\s*(вэ|гэ|в|г))?\\s+([1-3]|один|два|три)(?!\\s*(?:-[а-яё]|мм|см|м(?=$|[^а-яё])|км|шт|п\\.м\\.|пут[ьи]|стрелк|шпал|брус|болт|пк|пикет|звен|зв|степен))(?=$|[^а-яёa-z0-9])`,
        'gi'
      ),
      (match, p1: string, anchor: string, codeRaw: string, letRaw: string | undefined, subRaw: string) => {
        const codeVal = parseDigitOrSpoken(codeRaw);
        const subVal = parseDigitOrSpoken(subRaw);
        if (codeVal === null || codeVal < 10 || codeVal > 99 || subVal === null || subVal > 3) return match;
        const letter = letRaw
          ? letRaw.toLowerCase().startsWith('г')
            ? 'Г'
            : 'В'
          : '';
        const formatted = `${codeVal}${letter}.${subVal}`;
        applied.add(formatted);
        return `${p1}${anchor}${formatted}`;
      }
    );
    return r;
  };
  out = normalizeDefectCodes(out);
  // 3. "X запятая/точка Y" and "X целых Y десятых" -> "X,Y"
  out = out.replace(
    new RegExp(
      `(^|[^а-яёa-z0-9])(\\d{1,2}|${SPOKEN_NUM_SEQ})\\s+(?:(?:запятая|точка)\\s+(${SINGLE_DIGIT_GROUP})|(?:целых\\s+)?(${SINGLE_DIGIT_GROUP})\\s+десятых)(?=$|[^а-яёa-z0-9])`,
      'gi'
    ),
    (match, p1: string, intRaw: string, fracA: string | undefined, fracB: string | undefined) => {
      const intVal = parseDigitOrSpoken(intRaw);
      const fracVal = parseDigitOrSpoken(fracA || fracB || '');
      if (intVal === null || intVal > 99 || fracVal === null) return match;
      applied.add(`${intVal},${fracVal}`);
      return `${p1}${intVal},${fracVal}`;
    }
  );
  // 4. "ноль пять миллиметра" / "<defect> ноль пять" -> "0,5 мм"
  out = out.replace(
    new RegExp(
      `(^|[^а-яёa-z0-9])(?:ноль|0)\\s+(${SINGLE_DIGIT_GROUP})\\s+(миллиметр[а-яё]*|мм|сантиметр[а-яё]*|см|метр[а-яё]*)(?=$|[^а-яёa-z0-9])`,
      'gi'
    ),
    (match, p1: string, fracRaw: string, unit: string) => {
      const fracVal = parseDigitOrSpoken(fracRaw);
      if (fracVal === null) return match;
      const u = unit.toLowerCase();
      const shortU = u.startsWith('милли') || u === 'мм' ? 'мм' : u.startsWith('санти') || u === 'см' ? 'см' : 'м';
      applied.add(`0,${fracVal} ${shortU}`);
      return `${p1}0,${fracVal} ${shortU}`;
    }
  );
  out = out.replace(
    new RegExp(
      `(^|[^а-яёa-z0-9])(${DEFECT_QUALIFIER_GROUP})\\s+(?:ноль|0)\\s+(${SINGLE_DIGIT_GROUP})${NON_MM_FOLLOW_GUARD}(?=$|[^а-яёa-z0-9])`,
      'gi'
    ),
    (match, p1: string, kw: string, fracRaw: string) => {
      const fracVal = parseDigitOrSpoken(fracRaw);
      if (fracVal === null) return match;
      applied.add(`0,${fracVal} мм`);
      return `${p1}${kw} 0,${fracVal} мм`;
    }
  );
  // 5. Strictly guarded "X и Y" -> "X,Y" ONLY before unit OR right after defect qualifier
  out = out.replace(
    new RegExp(
      `(^|[^а-яёa-z0-9])(\\d{1,2}|${SPOKEN_NUM_SEQ})\\s+и\\s+(${SINGLE_DIGIT_GROUP})\\s+(миллиметр[а-яё]*|мм|сантиметр[а-яё]*|см|метр[а-яё]*|м(?=$|[^а-яё]))(?=$|[^а-яёa-z0-9])`,
      'gi'
    ),
    (match, p1: string, intRaw: string, fracRaw: string, unit: string) => {
      const intVal = parseDigitOrSpoken(intRaw);
      const fracVal = parseDigitOrSpoken(fracRaw);
      if (intVal === null || intVal > 50 || fracVal === null) return match;
      const u = unit.toLowerCase();
      const shortU = u.startsWith('милли') || u === 'мм' ? 'мм' : u.startsWith('санти') || u === 'см' ? 'см' : 'м';
      applied.add(`${intVal},${fracVal} ${shortU}`);
      return `${p1}${intVal},${fracVal} ${shortU}`;
    }
  );
  out = out.replace(
    new RegExp(
      `(^|[^а-яёa-z0-9])(${DEFECT_QUALIFIER_GROUP})\\s+(\\d{1,2}|${SPOKEN_NUM_SEQ})\\s+и\\s+(${SINGLE_DIGIT_GROUP})${NON_MM_FOLLOW_GUARD}(?=$|[^а-яёa-z0-9])`,
      'gi'
    ),
    (match, p1: string, kw: string, intRaw: string, fracRaw: string) => {
      const intVal = parseDigitOrSpoken(intRaw);
      const fracVal = parseDigitOrSpoken(fracRaw);
      if (intVal === null || intVal > 50 || fracVal === null) return match;
      applied.add(`${intVal},${fracVal} мм`);
      return `${p1}${kw} ${intVal},${fracVal} мм`;
    }
  );
  // Collapse ASR space after decimal comma before unit: "2, 5 мм" -> "2,5 мм"
  out = out.replace(/(\d+),\s+(\d)(?=\s*(?:мм|см|м(?=$|[^а-яё])|км|п\.м\.|миллиметр))/gi, '$1,$2');

  // Spoken cluster & sag counts
  out = out.replace(CLUSTER_RE, (match, prefix: string, kw: string, numPhrase: string) => {
    const parsed = parseSpokenRussianNumber(numPhrase);
    if (parsed === null) return match;
    const cleanKw = /^куст/i.test(kw) ? preserveInitialCase(kw, 'куст из') : kw;
    applied.add(`${cleanKw} ${parsed}`);
    return `${prefix}${cleanKw} ${parsed}`;
  });

  // Normalize Whisper's mangled "кусты из 5-й" / "куста из 5" -> "куст из 5"
  out = out.replace(
    /(^|[^а-яёa-z0-9])(куст(?:ы|а|ов|е)?)\s+из\s+(\d+)(?:-[а-яё]{1,3})?(?=$|[^а-яёa-z0-9])/gi,
    (_m, p1: string, w: string, num: string) => {
      applied.add(`куст из ${num}`);
      return `${p1}${preserveInitialCase(w, 'куст')} из ${num}`;
    }
  );
  // Strip bogus ordinal suffix after "из": "из 5-й негодных" -> "из 5 негодных"
  out = out.replace(
    /(^|[^а-яёa-z0-9])из\s+(\d+)-(?:й|и|ти|х|ой)(?=\s+[а-яё])/gi,
    (_m, p1: string, num: string) => `${p1}из ${num}`
  );

  out = out.replace(BEFORE_UNIT_RE, (match, prefix: string, numPhrase: string, unit: string) => {
    const parsed = parseSpokenRussianNumber(numPhrase);
    if (parsed === null) return match;
    const u = unit.toLowerCase();
    if (u.startsWith('километр') || u === 'км') {
      applied.add(`${parsed} км`);
      return `${prefix}${parsed} км`;
    }
    if (u.startsWith('пикет') || u === 'пк') {
      applied.add(`ПК${parsed}`);
      return `${prefix}ПК${parsed}`;
    }
    if (u.startsWith('миллиметр') || u === 'мм') {
      applied.add(`${parsed} мм`);
      return `${prefix}${parsed} мм`;
    }
    if (u.startsWith('сантиметр') || u === 'см') {
      applied.add(`${parsed} см`);
      return `${prefix}${parsed} см`;
    }
    if (u.startsWith('погонн')) {
      applied.add(`${parsed} п.м.`);
      return `${prefix}${parsed} п.м.`;
    }
    if (u.startsWith('штук') || u === 'шт') {
      applied.add(`${parsed} шт`);
      return `${prefix}${parsed} шт`;
    }
    if (/(?:главн|боков|при[её]мо|сортировочн|вытяжн|ходо?в|обгонн|соединительн|погрузочн|деповск|тупик|пут|стрелк|стрелочн|опор|прол[её]т)/.test(u)) {
      const lowerNum = numPhrase.toLowerCase().trim();
      const isMascNominativeTrack =
        /(?:главн(?:ый)|боков(?:ой)|при[её]мо-?\s*отправочн(?:ый)|сортировочн(?:ый)|вытяжн(?:ой)|путь(?=$|[^а-яё]))/.test(
          u
        );
      const suffix = lowerNum.endsWith('ому') || lowerNum.endsWith('ему')
        ? '-му'
        : lowerNum.endsWith('ого') || lowerNum.endsWith('его')
          ? '-го'
          : lowerNum.endsWith('ом') || lowerNum.endsWith('ем')
            ? '-м'
            : lowerNum.endsWith('ая') || lowerNum.endsWith('ья')
              ? isMascNominativeTrack
                ? '-й'
                : '-я'
              : lowerNum.endsWith('ую') || lowerNum.endsWith('ью')
                ? isMascNominativeTrack
                  ? '-й'
                  : '-ю'
                : lowerNum.endsWith('ый') || lowerNum.endsWith('ой') || lowerNum.endsWith('ий') || lowerNum.endsWith('ей')
                  ? '-й'
                  : '';
      applied.add(`${parsed}${suffix} ${unit}`);
      return `${prefix}${parsed}${suffix} ${unit}`;
    }
    applied.add(`${parsed} ${unit}`);
    return `${prefix}${parsed} ${unit}`;
  });

  out = out.replace(AFTER_KEYWORD_RE, (match, prefix: string, kw: string, numPhrase: string) => {
    const parsed = parseSpokenRussianNumber(numPhrase);
    if (parsed === null) return match;
    const k = kw.toLowerCase();
    if (k.startsWith('километр') || k === 'км') {
      applied.add(`${parsed} км`);
      return `${prefix}${parsed} км`;
    }
    if (k.startsWith('пикет') || k === 'пк') {
      applied.add(`ПК${parsed}`);
      return `${prefix}ПК${parsed}`;
    }
    if (k.startsWith('звен') || k === 'зв') {
      applied.add(`зв${parsed}`);
      return `${prefix}зв${parsed}`;
    }
    if (k === 'номер' || k === '№') {
      applied.add(`№${parsed}`);
      return `${prefix}№${parsed}`;
    }
    if (k === 'плюс') {
      applied.add(`+${parsed}`);
      return `${prefix}+${parsed}`;
    }
    if (k === 'минус') {
      applied.add(`-${parsed}`);
      return `${prefix}-${parsed}`;
    }
    applied.add(`${kw} ${parsed}`);
    return `${prefix}${kw} ${parsed}`;
  });

  // Second pass on defect codes AFTER AFTER_KEYWORD_RE (catches spoken "код двадцать один один" -> "код 21 1" -> "код 21.1")
  out = normalizeDefectCodes(out);

  // Spoken range second number after dash: "ПК8 — десять" -> "ПК8-10", "10 — шестнадцать" -> "10-16"
  out = out.replace(
    new RegExp(`(ПК\\d+|\\d+)\\s*[—–-]\\s*(${SPOKEN_NUM_SEQ})(?=$|[^а-яёa-z0-9])`, 'gi'),
    (match, left: string, rightPhrase: string) => {
      const parsed = parseSpokenRussianNumber(rightPhrase);
      if (parsed === null) return match;
      applied.add(`${left}-${parsed}`);
      return `${left}-${parsed}`;
    }
  );

  // Speed in km/h BEFORE bare "км" rule so "40 километров в час" -> "40 км/ч" (never "40 км/ч км в час"!)
  out = out.replace(
    /(^|[^а-яёa-z0-9])(\d{1,3})\s*(?:километр[а-яё]*|км\.?)\s+в\s+час(?=$|[^а-яёa-z0-9])/gi,
    (_, p1: string, speed: string) => {
      applied.add(`${speed} км/ч`);
      return `${p1}${speed} км/ч`;
    }
  );

  // iPhone/Gboard clock-time lengths: "05:05 метра" / "02:50 м" / "брус длиной 05:05" -> "5,05 м" / "2,50 м"
  // Case 1: explicit length unit right after HH:MM (even without left anchor; guards against "в 05:05 м.")
  out = out.replace(
    /(^|[^а-яёa-z0-9])0?(\d{1,2}):(\d{2})\s*(метр[а-яё]*|м(?=$|[^а-яё])|сантиметр[а-яё]*|см|миллиметр[а-яё]*|мм|погонн[а-яё]*\s+метр[а-яё]*|п\.м\.)(?=$|[^а-яёa-z0-9])/gi,
    (match, p1: string, whole: string, frac: string, unit: string, offset: number, full: string) => {
      const u = unit.toLowerCase();
      if (u === 'м') {
        const leftCtx = full.slice(Math.max(0, offset - 6), offset + p1.length);
        if (/(?:^|\s)в\s+$/i.test(leftCtx)) return match;
      }
      const cleanWhole = String(Number(whole));
      const shortU = u.startsWith('милли') || u === 'мм'
        ? 'мм'
        : u.startsWith('санти') || u === 'см'
          ? 'см'
          : u.startsWith('погон') || u === 'п.м.'
            ? 'п.м.'
            : 'м';
      applied.add(`${cleanWhole},${frac} ${shortU}`);
      return `${p1}${cleanWhole},${frac} ${shortU}`;
    }
  );
  // Case 2: dimensional anchor on left even without unit ("брус длиной 05:05" -> "брус длиной 5,05 м")
  out = out.replace(
    /(^|[^а-яёa-z0-9])((?:длин(?:а|ы|е|у|ой|ою)|ширин(?:а|ы|е|у|ой|ою)|высот(?:а|ы|е|у|ой|ою)|глубин(?:а|ы|е|у|ой|ою)|протяж[её]нност[ьию]|расстояни[а-яё]*|брус[а-яё]*)\s+)0?(\d{1,2}):(\d{2})(?!\s*(?:м|см|мм))(?=$|[^а-яёa-z0-9])/gi,
    (match, p1: string, anchor: string, whole: string, frac: string) => {
      const wNum = Number(whole);
      if (wNum === 14 || wNum === 15) return match; // gauge values handled above
      applied.add(`${wNum},${frac} м`);
      return `${p1}${anchor}${wNum},${frac} м`;
    }
  );

  // Decimal dot -> comma before explicit units ("7.5 мм" -> "7,5 мм"), strictly skipping defect codes
  out = out.replace(
    /(^|[^а-яёa-z0-9])([+-]?\d{1,3})\.(\d{1,2})(?=\s*(?:мм|см|м(?=$|[^а-яё])|км|п\.м\.|миллиметр|сантиметр|метр))/gi,
    (match, p1: string, intPart: string, fracPart: string, offset: number, full: string) => {
      const leftCtx = full.slice(Math.max(0, offset - 20), offset + p1.length);
      if (/(?:код[а-яё]*|дефект[а-яё]*|одр|др|пункт[а-яё]*|п\.)\s+$/i.test(leftCtx)) {
        return match;
      }
      applied.add(`${intPart},${fracPart}`);
      return `${p1}${intPart},${fracPart}`;
    }
  );

  // Numeric coordinates, ranges, links, gauges, units (supports ordinal "2020-й километр" -> "2020 км"!)
  out = out.replace(
    /(^|[^а-яёa-z0-9])(\d+)(?:-?(?:й|ый|ой|ий|го|му|м|ом|ем))?\s*(?:километр[а-яё]*|км\.?)(?!\/ч)(?=$|[^а-яёa-z0-9])/gi,
    (fullMatch, p1: string, num: string) => {
      const rep = `${p1}${num} км`;
      if (rep !== fullMatch) applied.add(`${num} км`);
      return rep;
    }
  );
  out = out.replace(
    /(^|[^а-яёa-z0-9])километр[а-яё]*\s+(\d+)(?=$|[^а-яёa-z0-9])/gi,
    (_, p1: string, num: string) => {
      applied.add(`${num} км`);
      return `${p1}${num} км`;
    }
  );

  // Step 1: Reverse picket ("105 км 3 пикет 2 звено" -> "105 км ПК3 2 звено") BEFORE forward picket
  out = out.replace(
    /(^|[^а-яёa-z0-9])(\d+)(?:-?(?:й|ый|ой|ий|го|му|м|ом|ем))?\s+п[иеы]кет[а-яё]*(?=$|[^а-яёa-z0-9])/gi,
    (fullMatch, p1: string, num: string) => {
      const rep = `${p1}ПК${num}`;
      if (rep !== fullMatch) applied.add(`ПК${num}`);
      return rep;
    }
  );

  // Step 2: Forward picket ranges & single pickets ("пикет 3 звено 2" -> "ПК3 звено 2") BEFORE reverse link!
  out = out.replace(
    /(^|[^а-яёa-z0-9])(?:п[иеы]кет[а-яё]*|пк)\s*(\d+)\s*[-–—]\s*(\d+)(?=$|[^а-яёa-z0-9])/gi,
    (fullMatch, p1: string, a: string, b: string) => {
      const rep = `${p1}ПК${a}-${b}`;
      if (rep !== fullMatch) applied.add(`ПК${a}-${b}`);
      return rep;
    }
  );
  out = out.replace(
    /(^|[^а-яёa-z0-9])(?:п[иеы]кет[а-яё]*|пк)\s*(\d+)(?=$|[^а-яёa-z0-9])/gi,
    (fullMatch, p1: string, num: string) => {
      const rep = `${p1}ПК${num}`;
      if (rep !== fullMatch) applied.add(`ПК${num}`);
      return rep;
    }
  );

  // Clean separator between км and ПК: "220 км: ПК8" -> "220 км ПК8"
  out = out.replace(/(\d+\s*км)\s*[:,]\s*(ПК\d+(?:-\d+)?)/gi, '$1 $2');

  // Step 3: Reverse link ("ПК3 2 звено" / "2-е звено" -> "ПК3 зв2") BEFORE forward link
  out = out.replace(
    /(^|[^а-яёa-z0-9])(\d+)(?:-?(?:е|ое|ье|его|ему|ем|м))?\s+звен[оауе](?=$|[^а-яёa-z0-9])/gi,
    (fullMatch, p1: string, num: string) => {
      const rep = `${p1}зв${num}`;
      if (rep !== fullMatch) applied.add(`зв${num}`);
      return rep;
    }
  );

  // Step 4: Forward link shorthand ("звено 2" -> "зв2")
  out = out.replace(
    /(^|[^а-яёa-z0-9])(?:звен[оа]|зв\.?)\s*(\d+)(?=$|[^а-яёa-z0-9])/gi,
    (fullMatch, p1: string, num: string) => {
      const rep = `${p1}зв${num}`;
      if (rep !== fullMatch) applied.add(`зв${num}`);
      return rep;
    }
  );

  // Millimeters, centimeters & linear meters
  out = out.replace(
    /(^|[^а-яёa-z0-9])([+-]?\d+(?:[.,]\d+)?)\s*миллиметр[а-яё]*(?=$|[^а-яёa-z0-9])/gi,
    (_, p1: string, num: string) => {
      applied.add(`${num} мм`);
      return `${p1}${num} мм`;
    }
  );
  out = out.replace(
    /(^|[^а-яёa-z0-9])([+-]?\d+(?:[.,]\d+)?)\s*сантиметр[а-яё]*(?=$|[^а-яёa-z0-9])/gi,
    (_, p1: string, num: string) => {
      applied.add(`${num} см`);
      return `${p1}${num} см`;
    }
  );
  out = out.replace(
    /(^|[^а-яёa-z0-9])(\d+(?:[.,]\d+)?)\s*погонн[а-яё]*\s+метр[а-яё]*(?=$|[^а-яёa-z0-9])/gi,
    (_, p1: string, num: string) => {
      applied.add(`${num} п.м.`);
      return `${p1}${num} п.м.`;
    }
  );

  // Move "+N", "-N", "№N" BEFORE auto-мм so "уширение плюс 6" -> "уширение +6 мм"
  out = out.replace(/(^|[^а-яёa-z0-9])плюс\s+(\d+(?:[.,]\d+)?)/gi, (_, p1: string, num: string) => {
    applied.add(`+${num}`);
    return `${p1}+${num}`;
  });
  out = out.replace(/(^|[^а-яёa-z0-9])минус\s+(\d+(?:[.,]\d+)?)/gi, (_, p1: string, num: string) => {
    applied.add(`-${num}`);
    return `${p1}-${num}`;
  });
  // Collapse spaced signs from keyboard ("уровень + 20" -> "уровень +20", "уровень - 5" -> "уровень -5", never ranges "10 - 15"!)
  out = out.replace(
    /(^|[^а-яёa-z0-9])((?:уров(?:ен[ь]?|н[яюе][а-яё]*)|перекос[а-яё]*|возвышени[а-яё]*|отклонени[а-яё]*|рихтовк[а-яё]*|уширени[а-яё]*|сужени[а-яё]*|температур[а-яё]*|по\s+пшв?)\s+)([+-])\s+(\d+(?:[.,]\d+)?)/gi,
    (_m, p1: string, anchor: string, sign: string, num: string) => {
      applied.add(`${sign}${num}`);
      return `${p1}${anchor}${sign}${num}`;
    }
  );
  out = out.replace(/(^|[^а-яёa-z0-9])(?:номер|№)\s+(\d+)/gi, (_, p1: string, num: string) => {
    applied.add(`№${num}`);
    return `${p1}№${num}`;
  });

  // Track gauge & frog check values without explicit "мм": 15xx, 1472, 1435
  out = out.replace(
    /(^|[^а-яёa-z0-9])(шаблон[а-яё]*|уширени[а-яё]*|сужени[а-яё]*|коле[яеию]|промер[а-яё]*|контррельс[а-яё]*|ординат[а-яё]*|пшв?|сердечник[а-яё]*|усовик[а-яё]*)\s+(15\d{2}|147\d|143\d)(?!\s*мм)(?=$|[^а-яёa-z0-9])/gi,
    (_, p1: string, kw: string, gauge: string) => {
      applied.add(`${gauge} мм`);
      return `${p1}${kw} ${gauge} мм`;
    }
  );

  // Spoken numbers after multi-word defect measurements (hardened against degrees, tracks, switches, meters, ranges)
  out = out.replace(
    new RegExp(
      `(^|[^а-яёa-z0-9])(${DEFECT_QUALIFIER_GROUP})\\s+(${SPOKEN_NUM_SEQ})${NON_MM_FOLLOW_GUARD}(?=$|[^а-яёa-z0-9])`,
      'gi'
    ),
    (match, p1: string, kw: string, numPhrase: string) => {
      const parsed = parseSpokenRussianNumber(numPhrase);
      if (parsed === null) return match;
      applied.add(`${parsed} мм`);
      return `${p1}${kw} ${parsed} мм`;
    }
  );

  // Defect depth/width/wear/gap measurements (and ranges like "10-15") without explicit "мм":
  out = out.replace(
    new RegExp(
      `(^|[^а-яёa-z0-9])(${DEFECT_QUALIFIER_GROUP})\\s+([+-]?\\d+(?:[.,]\\d+)?(?:\\s*[-–—]\\s*\\d+(?:[.,]\\d+)?)?)${NON_MM_FOLLOW_GUARD}(?=$|[^а-яёa-z0-9-])`,
      'gi'
    ),
    (_, p1: string, kw: string, val: string) => {
      const cleanVal = val.replace(/\s*[-–—]\s*/, '-');
      applied.add(`${cleanVal} мм`);
      return `${p1}${kw} ${cleanVal} мм`;
    }
  );
  // "длиной N" -> "длиной N мм" ONLY for rail/point metal defects (выкрашивание/выбоина/трещина/буксовина/накат),
  // NEVER for track-length defects like "просадка длиной 15" (which is in meters)!
  if (/(выкрашиван|выбоин|трещин|буксовин|накат|наплыв|отслоен|выкол)/i.test(out)) {
    out = out.replace(
      new RegExp(
        `(^|[^а-яёa-z0-9])(длин(?:а|ы|е|у|ой|ою))\\s+(\\d+(?:[.,]\\d+)?)${NON_MM_FOLLOW_GUARD}(?=$|[^а-яёa-z0-9-])`,
        'gi'
      ),
      (_, p1: string, kw: string, val: string) => {
        applied.add(`${val} мм`);
        return `${p1}${kw} ${val} мм`;
      }
    );
  }

  // Post-number contextual pass (catches spoken-number inputs like "дозор двадцать четыре", "куст из пяти спал", "в до сорок шесть", "дефект тридцать в")
  out = out.replace(
    /(^|[^а-яё])(дозор)([а-яё]{0,3})(?=\s+(?:\d+|в\s+стык|рельс|контррельс))/gi,
    (_m, p1: string, w: string, end: string) => {
      applied.add('зазор');
      return `${p1}${preserveInitialCase(w, `зазор${end}`)}`;
    }
  );
  out = out.replace(
    /(^|[^а-яё])((?:куст[а-яё]*\s+из\s+\d+|замен[а-яё]*\s+\d+)\s+)спал(?=$|[^а-яё])/gi,
    (_m, p1: string, anchor: string) => {
      applied.add('шпал');
      return `${p1}${anchor}шпал`;
    }
  );
  out = out.replace(
    /(^|[^а-яё])((?:запис[а-яё]*|внес[а-яё]*)\s+в\s+)(?:пу[-\s]*)?(?:два\s+а|2\s*а)(?:\s*,?\s*(?:и\s+)?(?:до|ду)[-\s]*46)(?=$|[^а-яё0-9])/gi,
    (_m, p1: string, anchor: string) => {
      applied.add('ПУ-2а, ДУ-46');
      return `${p1}${anchor}ПУ-2а, ДУ-46`;
    }
  );
  out = out.replace(
    /(^|[^а-яё])((?:в|журнал[а-яё]*|книг[а-яё]*|запис[а-яё]*\s+в)\s+)до\s+46(?=$|[^а-яё0-9])/gi,
    (_m, p1: string, anchor: string) => {
      applied.add('ДУ-46');
      return `${p1}${anchor}ДУ-46`;
    }
  );
  out = out.replace(
    /(^|[^а-яё])((?:дефект[а-яё]*|код[а-яё]*|рельс[а-яё]*|расслоени[а-яё]*|одр|др)\s+)30\s*([вг])(?=$|[^а-яё])/gi,
    (_m, p1: string, anchor: string, letter: string) => {
      const code = `30${letter.toUpperCase()}`;
      applied.add(code);
      return `${p1}${anchor}${code}`;
    }
  );

  return out;
}

// ============================================================================
// PUBLIC API
// ============================================================================

export function applyRailwayCorrection(
  rawText: string,
  rules: DictionaryRule[]
): CorrectionResult {
  if (!rawText || !rawText.trim()) {
    return { text: rawText, changesCount: 0, appliedTerms: [] };
  }

  let text = normalizeKeyboardUnicode(rawText);
  const applied = new Set<string>();

  // 0.5. Keyboard stutter, false-start & immediate duplicate cleanup ("В ОСТ В острие..." -> "В острие...")
  text = cleanKeyboardStuttersAndDuplicates(text, applied);

  // 0.7. Cross-script Latin acronym / homoglyph normalization ("ARS 4" -> "АРС-4", "KBS" -> "КБС", "P65" -> "Р65")
  text = normalizeKnownRailwayLatin(text, applied);

  // 1. Morphological stem rules (inflection-preserving)
  text = applyMorphologicalStemRules(text, applied);

  // 2. Exact & custom dictionary rules (precompiled)
  const compiled = getCompiledRules(rules);
  for (const entry of compiled) {
    entry.regex.lastIndex = 0;
    text = text.replace(entry.regex, (fullMatch, prefix: string, matched: string) => {
      if (matched === entry.replacement) return fullMatch;
      const finalRep = entry.isAllCapsOrAcronym
        ? entry.replacement
        : preserveInitialCase(matched, entry.replacement);
      applied.add(entry.replacement);
      return `${prefix}${finalRep}`;
    });
  }

  // 2.2. Space-invariant phonetic phrase repair (predicts ASR word-boundary merges like "высоты курам нова рельса" -> "в стыке рамного рельса")
  text = applyPhoneticPhraseRepair(text, applied);

  // 2.5. Context-gated anchor collocation + phonetic matching ("износ астрака" -> "износ остряка")
  text = applyAnchorContextRepair(text, applied);

  // 2.8. v4.0 Bi-Directional Context Slot-Filling Frames (Latin WSOY/SV, sandwich recovery, connector cluster, washer modifier)
  text = applyContextSlotFrames(text, applied);

  // 3. Phonetic fuzzy stem repair (catches unforeseen keyboard/ASR typos)
  text = applyPhoneticFuzzyRepair(text, applied);

  // 4. Railway numbers, gauges, clusters, and units normalization
  text = normalizeRailwayNumbersAndUnits(text, applied);

  // 4.2. Post-number micro-agreement & real iOS grammar/split-word fixes (v4.0.1)
  text = text
    .replace(
      /(^|[^а-яё0-9])([234])\s+(переводн|мостов|отбойн|охранн)ые\s+брусья(?=$|[^а-яё])/gi,
      (_m, p1: string, num: string, adjStem: string) => {
        applied.add(`${num} ${adjStem}ых бруса`);
        return `${p1}${num} ${adjStem}ых бруса`;
      }
    )
    // "5 негодных деревянных шпалы" -> "5 негодных деревянных шпал"
    .replace(
      /(^|[^а-яё0-9])([5-9]|[1-9]\d)\s+((?:[а-яё]+ых\s+){0,2})шпалы(?=$|[^а-яё])/gi,
      (_m, p1: string, num: string, adjs: string) => {
        applied.add('шпал');
        return `${p1}${num} ${adjs}шпал`;
      }
    )
    // "2,5 мм или метра" -> "2,5 мм" & "2,5 мм сечение 50" -> "2,5 мм в сечении 50 мм"
    .replace(
      /(\d+(?:,\d+)?)\s*мм\s+или\s+метра(?=$|[^а-яё])/gi,
      (_m, num: string) => {
        applied.add(`${num} мм`);
        return `${num} мм`;
      }
    )
    .replace(
      /(\d+(?:,\d+)?\s*мм)\s+сечени[еи]\s+(50|40|20)(?!\s*мм)(?=$|[^а-яё0-9])/gi,
      (_m, mmPart: string, sec: string) => {
        applied.add(`в сечении ${sec} мм`);
        return `${mmPart} в сечении ${sec} мм`;
      }
    )
    // Compound splits & iOS speech grammar artifacts
    .replace(/(^|[^а-яё])электро\s+тягов([а-яё]+)/gi, (_m, p1: string, end: string) => {
      applied.add(`электротягов${end}`);
      return `${p1}электротягов${end}`;
    })
    .replace(/(^|[^а-яё])шкаф\s+ной\s+(стенк[а-яё]*)/gi, (_m, p1: string, noun: string) => {
      applied.add(`шкафной ${noun}`);
      return `${p1}шкафной ${noun}`;
    })
    .replace(/(^|[^а-яё])плечо\s+балластный\s+призм[аы](?=$|[^а-яё])/gi, (_m, p1: string) => {
      applied.add('плечо балластной призмы');
      return `${p1}плечо балластной призмы`;
    })
    .replace(/(^|[^а-яё])с\s+смяти[яе]\s+(головк[а-яё]*|рельс[а-яё]*|конц[а-яё]*)/gi, (_m, p1: string, tail: string) => {
      applied.add('смятие');
      return `${p1}смятие ${tail}`;
    })
    .replace(/(^|[^а-яё])(очистить)\s+подферменная\s+площадка(?=$|[^а-яё])/gi, (_m, p1: string, verb: string) => {
      applied.add('подферменную площадку');
      return `${p1}${verb} подферменную площадку`;
    })
    .replace(/(^|(?:\d+\s*км|[.!?])\s+)устоя\s+(опоры\s+\d+)/gi, (_m, p1: string, tail: string) => {
      applied.add('Устой');
      return `${p1}Устой ${tail}`;
    })
    .replace(/(^|[^а-яё])(ослабленн(?:ый|ые|ое))\s+болты(?=$|[^а-яё])/gi, (_m, p1: string, w: string) => {
      applied.add('ослаблены болты');
      return `${p1}${preserveInitialCase(w, 'ослаблены')} болты`;
    })
    .replace(/(^|[^а-яё])(сбит(?:ый|ая|ое))\s+ординат[ыа](?=$|[^а-яё])/gi, (_m, p1: string, w: string) => {
      applied.add('сбиты ординаты');
      return `${p1}${preserveInitialCase(w, 'сбиты')} ординаты`;
    })
    .replace(/(^|[^а-яё])рихтовк[аи]\s+под\s+подбивк[аи](?=$|[^а-яё])/gi, (_m, p1: string) => {
      applied.add('рихтовка и подбивка');
      return `${p1}рихтовка и подбивка`;
    })
    // "четвёртой степени" -> "4-й степени", "третьей степени" -> "3-й степени"
    .replace(
      /(^|[^а-яё])(перв|втор|треть|четв[её]рт)(?:ой|ая|ую)\s+степени(?=$|[^а-яё])/gi,
      (_m, p1: string, stem: string) => {
        const s = stem.toLowerCase();
        const num = s.startsWith('перв') ? '1' : s.startsWith('втор') ? '2' : s.startsWith('треть') ? '3' : '4';
        applied.add(`${num}-й степени`);
        return `${p1}${num}-й степени`;
      }
    )
    // Stuttered measurement duplication ("3 мм. 3 мм к подушкам" -> "3 мм к подушкам")
    .replace(/(\d+(?:,\d+)?\s*мм)[.,\s]+\1(?=$|[^а-яё0-9])/gi, '$1');

  // 5. Keyboard pause-period merge & mid-sentence capitalization hygiene (preserving "Там же", objects & acronyms)
  text = cleanKeyboardPausePeriods(text, applied);
  text = cleanMidSentenceCapitals(text, 'conservative', applied);

  // Final pass: collapse any duplicate preposition introduced by phonetic phrase substitution ("в в горле" -> "в горле")
  text = text.replace(
    /(^|[^а-яё])(в|на|по|за|под|от|до|из|с|к|у)\s+\2(?=\s+[а-яё])/gi,
    (_m, p1: string, prep: string) => `${p1}${prep}`
  );

  text = text
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/ +([,.;:!?])/g, '$1')
    .trim();

  if (text.length > 0 && /^[а-яё]/.test(text[0])) {
    text = text[0].toUpperCase() + text.slice(1);
  }

  return {
    text,
    changesCount: applied.size,
    appliedTerms: Array.from(applied),
  };
}

export function applyRailwayCorrectionMultiline(
  content: string,
  rules: DictionaryRule[]
): CorrectionResult {
  const lines = content.split('\n');
  const allApplied = new Set<string>();
  const correctedLines = lines.map((line) => {
    if (!line.trim()) return line;
    const res = applyRailwayCorrection(line, rules);
    res.appliedTerms.forEach((t) => allApplied.add(t));
    return res.text;
  });
  return {
    text: correctedLines.join('\n'),
    changesCount: allApplied.size,
    appliedTerms: Array.from(allApplied),
  };
}

/**
 * Builds a compact (< 75 BPE tokens) Whisper <|startofprev|> prompt combining core
 * railway + ИССО terms with up to 10 custom user dictionary terms.
 */
export function buildWhisperPrompt(rules: DictionaryRule[]): string {
  const customTerms = rules
    .filter((r) => r.enabled && r.isCustom && r.replacement.trim())
    .map((r) => r.replacement.trim());

  if (customTerms.length === 0) {
    return BASE_WHISPER_RAILWAY_PROMPT;
  }

  const uniqueCustom = Array.from(new Set(customTerms)).slice(0, 10);
  return `${BASE_WHISPER_RAILWAY_PROMPT} ${uniqueCustom.join(', ')}.`;
}
