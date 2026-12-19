import { BASE_WHISPER_RAILWAY_PROMPT, DictionaryRule } from '../data/railwayDictionary';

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

  // 1. Контррельс (all cases: контрельсе -> контррельсе, контроль рельса -> контррельса)
  out = out.replace(
    /(^|[^а-яё])(?:контр[\s-]?|контрол[ья]?[\s-]?|контра[\s-]?)рел[ь]?с([а-яё]{0,4})(?=$|[^а-яё])/gi,
    (full, p1: string, end: string) => {
      const orig = full.slice(p1.length);
      const rep = preserveInitialCase(orig, `контррельс${end}`);
      if (orig === rep) return full;
      applied.add('контррельс');
      return `${p1}${rep}`;
    }
  );

  // 2. "в стыку" -> "в стыке", "встык у равного рельса" / "стекло на рельса" -> "в стыке рамного рельса",
  //    and "с такого равного/рамного реальса" -> "стыкового рамного рельса"
  out = out.replace(
    /(^|[^а-яё])(?:(?:в\s+)?стекл[ое]\s+(?:на|у)\s+(?:(?:рамн|равн|ранн|рамочн)[а-яё]*\s+)?|в\s+стекле\s+(?:рамн|равн|ранн|рамочн)[а-яё]*\s+|стекл[ое]\s+(?:рамн|равн|ранн|рамочн)[а-яё]*\s+|(?:встык|в\s+стык|в\s+стыке)\s+у\s+(?:рамн|равн|ранн|рамочн)[а-яё]*\s+|встык\s+(?:рамн|равн|ранн|рамочн)[а-яё]*\s+)реа?ль?с([а-яё]{0,3})(?=$|[^а-яё])/gi,
    (full, p1: string) => {
      const orig = full.slice(p1.length);
      applied.add('в стыке рамного рельса');
      return `${p1}${preserveInitialCase(orig, 'в стыке рамного рельса')}`;
    }
  );
  out = out.replace(/(^|[^а-яё])(в\s+стыку)(?=$|[^а-яё])/gi, (_m, p1: string, phrase: string) => {
    applied.add('в стыке');
    return `${p1}${preserveInitialCase(phrase, 'в стыке')}`;
  });
  out = out.replace(
    /(^|[^а-яё])с\s+такого\s+(рамн|равн|ранн|реа?ль?с|болт|зазор|наклад)/gi,
    (_m, p1: string, next: string) => {
      applied.add('стыкового');
      return `${p1}стыкового ${next}`;
    }
  );

  // 2b. "в острие остряка/остряков/сердечника" (iPhone ASR: "в австрии остряка", "в острее остряка", "в острые остряка", "в острие стака")
  out = out.replace(
    /(^|[^а-яё])(?:в\s+(?:австрии|острее|острые|острове|острие)|во\s+стрие)\s+(?:(левого|правого)\s+)?(остряк[а-яё]{0,3}|астряк[а-яё]{0,3}|острик[а-яё]{0,3}|стак[а-яё]{0,2}|сердечник[а-яё]{0,3})(?=$|[^а-яё])/gi,
    (full, p1: string, side: string | undefined, target: string) => {
      const orig = full.slice(p1.length);
      const tLow = target.toLowerCase();
      let fixedTarget = target;
      if (/^(?:стак|астряк|острик|остряк)/.test(tLow)) {
        fixedTarget = tLow.endsWith('ов') ? 'остряков' : 'остряка';
      } else if (tLow.startsWith('сердечник')) {
        fixedTarget = 'сердечника';
      }
      const rep = side ? `в острие ${side} ${fixedTarget}` : `в острие ${fixedTarget}`;
      applied.add('в острие остряка');
      return `${p1}${preserveInitialCase(orig, rep)}`;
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

  // 3. Рамный рельс (all cases + Whisper "реальс*" / "равн*" / "ранн*")
  out = out.replace(
    /(^|[^а-яё])(равн|ранн|рамн)(ый|ого|ому|ым|ом|ые|ых|ыми)\s+реа?ль?с([а-яё]{0,3})(?=$|[^а-яё])/gi,
    (full, p1: string, stem: string, adjEnd: string, nounEnd: string) => {
      const orig = full.slice(p1.length);
      const rep = preserveInitialCase(orig, `рамн${adjEnd} рельс${nounEnd}`);
      if (orig === rep) return full;
      if (stem.toLowerCase() !== 'рамн' || /реаль/i.test(orig)) {
        applied.add('рамный рельс');
      }
      return `${p1}${rep}`;
    }
  );

  // 4. Полочка (левого/правого) остряка — preserves side!
  out = out.replace(
    /(^|[^а-яё])(палочк)([аиуе])\s+(?:(левого|правого)\s+)?([ао]стр[яи][кга-яё]{1,4})(?=$|[^а-яё])/gi,
    (full, p1: string, _w: string, end: string, side: string | undefined, ost: string) => {
      const orig = full.slice(p1.length);
      const fixedOst = ost.replace(/^[ао]стр[яи][кг]/i, 'остряк');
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

  // 5. Стрелочная перевод -> Стрелочный перевод (gender agreement)
  out = out.replace(
    /(^|[^а-яё])(стрелочн)(?:ая|ой|ую)\s+(перевод)(?=$|[^а-яё])/gi,
    (full, p1: string) => {
      const orig = full.slice(p1.length);
      applied.add('стрелочный перевод');
      return `${p1}${preserveInitialCase(orig, 'стрелочный перевод')}`;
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

  // 8. Стыковые болты without injecting "ослаблены"
  out = out.replace(
    /(^|[^а-яё])(стаков)(ые|ых|ым|ой|ого|ом)(\s+болт[а-яё]{0,3})(?=$|[^а-яё])/gi,
    (_m, p1: string, w: string, end: string, tail: string) => {
      applied.add('стыковые болты');
      return `${p1}${preserveInitialCase(w, `стыков${end}`)}${tail}`;
    }
  );
  out = out.replace(
    /(^|[^а-яё])(ослабленн(?:ая|ое|ые)|ослаблена)(\s+стыков(?:ые|ых)\s+болт)/gi,
    (_m, p1: string, w: string, tail: string) => {
      applied.add('ослаблены');
      return `${p1}${preserveInitialCase(w, 'ослаблены')}${tail}`;
    }
  );

  // 9. Stem replacements preserving inflections across common railway & ИССО terms
  const stemRules: Array<[RegExp, string, string]> = [
    [/(^|[^а-яё])(астряк|австряк|острик|остряг|стряк|стряг)([а-яё]{0,3})(?=$|[^а-яё])/gi, 'остряк', 'остряк'],
    [/(^|[^а-яё])(кристовин|хрестовин|креставин)([а-яё]{0,3})(?=$|[^а-яё])/gi, 'крестовин', 'крестовина'],
    [/(^|[^а-яё])(усовник|условик|высовик|осовик|кусовик|усовык)([а-яё]{0,3})(?=$|[^а-яё])/gi, 'усовик', 'усовик'],
    [/(^|[^а-яё])(наклатк|наклаток)([а-яё]{0,3})(?=$|[^а-яё])/gi, 'накладк', 'накладка'],
    [/(^|[^а-яё])(выблеск|выплюск|выплиск)([а-яё]{0,3})(?=$|[^а-яё])/gi, 'выплеск', 'выплеск'],
    [/(^|[^а-яё])(прасадк|просатк|присадк)([а-яё]{0,3})(?=$|[^а-яё])/gi, 'просадк', 'просадка'],
    [/(^|[^а-яё])(пирикос|перикос|перекоз)([а-яё]{0,3})(?=$|[^а-яё])/gi, 'перекос', 'перекос'],
    [/(^|[^а-яё])(рехтовк|рыхтовк|лихтовк|ректовк)([а-яё]{0,3})(?=$|[^а-яё])/gi, 'рихтовк', 'рихтовка'],
    [/(^|[^а-яё])(подвивк|падбивк|подбифк)([а-яё]{0,3})(?=$|[^а-яё])/gi, 'подбивк', 'подбивка'],
    [/(^|[^а-яё])(переживк|перишивк|перешифк)([а-яё]{0,3})(?=$|[^а-яё])/gi, 'перешивк', 'перешивка'],
    [/(^|[^а-яё])(направк)([а-яё]{0,3})(?=$|[^а-яё])/gi, 'наплавк', 'наплавка'],
    [/(^|[^а-яё])(сердешник|серединчик)([а-яё]{0,3})(?=$|[^а-яё])/gi, 'сердечник', 'сердечник'],
    [/(^|[^а-яё])(кивет|кувет)([а-яё]{0,3})(?=$|[^а-яё])/gi, 'кювет', 'кювет'],
    [/(^|[^а-яё])(ипер|ипюр|эпир)([а-яё]{1,3})(?=$|[^а-яё])/gi, 'эпюр', 'эпюра'],
    [/(^|[^а-яё])(подферменик|подфермерник)([а-яё]{0,3})(?=$|[^а-яё])/gi, 'подферменник', 'подферменник'],
    [/(^|[^а-яё])(аголовок)([а-яё]{0,3})(?=$|[^а-яё])/gi, 'оголовок', 'оголовок'],
    [/(^|[^а-яё])(баласт|болласт)([а-яё]{0,4})(?=$|[^а-яё])/gi, 'балласт', 'балласт'],
    [/(^|[^а-яё])(клемн)([а-яё]{1,4})(?=$|[^а-яё])/gi, 'клеммн', 'клеммный'],
    [/(^|[^а-яё])(кастыл)([а-яё]{1,4})(?=$|[^а-яё])/gi, 'костыл', 'костыль'],
    [/(^|[^а-яё])(шаблом)([а-яё]{0,3})(?=$|[^а-яё])/gi, 'шаблон', 'шаблон'],
    [/(^|[^а-яё])(астрожк|осторожк|острижк|остружк)([а-яё]{1,2})(?=$|[^а-яё])/gi, 'острожк', 'острожка'],
    [/(^|[^а-яё])(выкрашеван|выкрошиван)([а-яё]{1,3})(?=$|[^а-яё])/gi, 'выкрашиван', 'выкрашивание'],
    [/(^|[^а-яё])(вкладиш)([а-яё]{0,3})(?=$|[^а-яё])/gi, 'вкладыш', 'вкладыш'],
    [/(^|[^а-яё])(заусениц)([а-яё]{0,3})(?=$|[^а-яё])/gi, 'заусенц', 'заусенцы'],
    [/(^|[^а-яё])(пандрок|пантрол)([а-яё]{0,2})(?=$|[^а-яё])/gi, 'Пандрол', 'Пандрол'],
    [/(^|[^а-яё])(правис|провиз|правес|пробес)([а-яё]{0,3})(?=$|[^а-яё])/gi, 'провис', 'провисы'],
    [/(^|[^а-яё])(башмок)([а-яё]{1,3})(?=$|[^а-яё])/gi, 'башмак', 'башмак'],
    [/(^|[^а-яё])(падушк)([а-яё]{1,3})(?=$|[^а-яё])/gi, 'подушк', 'подушка'],
    [/(^|[^а-яё])(падкладк|подклатк)([а-яё]{1,3})(?=$|[^а-яё])/gi, 'подкладк', 'подкладка'],
    [/(^|[^а-яё])(пракладк)([а-яё]{1,3})(?=$|[^а-яё])/gi, 'прокладк', 'прокладка'],
    [/(^|[^а-яё])(ребард|риборд)([а-яё]{1,3})(?=$|[^а-яё])/gi, 'реборд', 'реборда'],
    [/(^|[^а-яё])(струбцын|струпцин|струпцын)([а-яё]{1,3})(?=$|[^а-яё])/gi, 'струбцин', 'струбцина'],
    [/(^|[^а-яё])(гобарит|габорит)([а-яё]{0,3})(?=$|[^а-яё])/gi, 'габарит', 'габарит'],
    [/(^|[^а-яё])(горлавин|гарловин)([а-яё]{1,3})(?=$|[^а-яё])/gi, 'горловин', 'горловина'],
    [/(^|[^а-яё])(флюгерк|флюгорк)([а-яё]{1,3})(?=$|[^а-яё])/gi, 'флюгарк', 'флюгарка'],
    [/(^|[^а-яё])(ардинат)([а-яё]{1,3})(?=$|[^а-яё])/gi, 'ординат', 'ордината'],
    [/(^|[^а-яё])(буксавин|боксовин)([а-яё]{1,3})(?=$|[^а-яё])/gi, 'буксовин', 'буксовина'],
    [/(^|[^а-яё])(сидловин)([а-яё]{1,3})(?=$|[^а-яё])/gi, 'седловин', 'седловина'],
    [/(^|[^а-яё])(дринаж)([а-яё]{0,3})(?=$|[^а-яё])/gi, 'дренаж', 'дренаж'],
    [/(^|[^а-яё])(порубачн|парубочн)([а-яё]{2,3})(?=$|[^а-яё])/gi, 'порубочн', 'порубочные'],
    [/(^|[^а-яё])(сухасто)([а-яё]{1,2})(?=$|[^а-яё])/gi, 'сухосто', 'сухостой'],
    [/(^|[^а-яё])(уровнител)([а-яё]{2,5})(?=$|[^а-яё])/gi, 'уравнител', 'уравнительный'],
    [/(^|[^а-яё])(тратуарн)([а-яё]{2,3})(?=$|[^а-яё])/gi, 'тротуарн', 'тротуарный'],
    [/(^|[^а-яё])(перилл)([а-яё]{1,3})(?=$|[^а-яё])/gi, 'перил', 'перила'],
    [/(^|[^а-яё])(декаэр|дикаэр)()(?:(?=$|[^а-яё]))/gi, 'ДКР', 'ДКР'],
  ];

  for (const [re, canonStem, tag] of stemRules) {
    out = out.replace(re, (_m, p1: string, matchedStem: string, end: string) => {
      // Special case: "наклаток" -> "накладок"
      if (matchedStem.toLowerCase() === 'наклаток' && !end) {
        applied.add(tag);
        return `${p1}${preserveInitialCase(matchedStem, 'накладок')}`;
      }
      applied.add(tag);
      return `${p1}${preserveInitialCase(matchedStem, `${canonStem}${end}`)}`;
    });
  }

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
  out = out.replace(
    /(^|[^а-яё])(по|нарушени[а-яё]*)\s+(?:и\s+)?пюре(?=$|[^а-яё])/gi,
    (_m, p1: string, prep: string) => {
      applied.add('эпюра');
      const form = prep.toLowerCase() === 'по' ? 'эпюре' : 'эпюры';
      return `${p1}${prep} ${form}`;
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
  // "равный/рамочный/ранний рельс*" -> "рамный рельс*"
  out = out.replace(
    /(^|[^а-яё])(равн|рамочн|ранн)(ый|ого|ому|ом|ые|ых|ым)(\s+рельс[а-яё]{0,3})(?=$|[^а-яё])/gi,
    (_m, p1: string, w: string, end: string, tail: string) => {
      applied.add('рамный рельс');
      return `${p1}${preserveInitialCase(w, `рамн${end}`)}${tail}`;
    }
  );
  // "контроль рельс*" / "контра рельс*" -> "контррельс*"
  out = out.replace(
    /(^|[^а-яё])(контроль|контра)\s+рельс([а-яё]{0,3})(?=$|[^а-яё])/gi,
    (_m, p1: string, w: string, end: string) => {
      applied.add('контррельс');
      return `${p1}${preserveInitialCase(w, `контррельс${end}`)}`;
    }
  );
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
  // Real iPhone ASR mishearing: "стака/стаков" -> "остряка/остряков", "по строжке" -> "по острожке"
  out = out.replace(
    /(^|[^а-яё])(стака|стаков)(?=$|[^а-яё])/gi,
    (_m, p1: string, w: string) => {
      const rep = w.toLowerCase().endsWith('ов') ? 'остряков' : 'остряка';
      applied.add('остряк');
      return `${p1}${preserveInitialCase(w, rep)}`;
    }
  );
  // "провес/провеса/провесы" -> "провис/провиса/провисы" near sleepers/beams/joints/track
  if (/(шпал|брус|стык|пути|путь|стрелк|сп(?=$|[^а-яё])|крестовин|остряк|рельс|на\s+\d+)/i.test(out)) {
    out = out.replace(
      /(^|[^а-яё])провес(ы|ов|ах|ам|ами|а|у|е)?(?=$|[^а-яё])/gi,
      (full, p1: string, end: string | undefined) => {
        const orig = full.slice(p1.length);
        applied.add('провисы');
        return `${p1}${preserveInitialCase(orig, `провис${end ?? ''}`)}`;
      }
    );
  }
  // Railway genitive plural: "брусов" -> "брусьев" ("провисы брусов", "замена 3 брусов", "гниль переводных брусов")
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
  // "усик/усика/усике" -> "усовик*" ONLY near turnout/defect anchors
  out = out.replace(
    /(^|[^а-яё])((?:выкрашивани[а-яё]*|накат[а-яё]*|износ[а-яё]*|трещин[а-яё]*|наплавк[а-яё]*|скол|в\s+крестовин[а-яё]*|болт[а-яё]*)\s+)(усик)([а-яё]{0,3})(?=$|[^а-яё])/gi,
    (_m, p1: string, anchor: string, w: string, end: string) => {
      applied.add('усовик');
      return `${p1}${anchor}${preserveInitialCase(w, `усовик${end}`)}`;
    }
  );

  // Additional PCh / ПТЭ / ПУ-28 / ПУ-29 multi-word folk ASR mishearings
  // "из остык" / "и за стык" / "и застык" -> "изостык"
  out = out.replace(
    /(^|[^а-яё])(?:из\s+остык|и\s+за\s+стык|и\s+застык)([а-яё]{0,3})(?=$|[^а-яё])/gi,
    (full, p1: string, end: string) => {
      const orig = full.slice(p1.length);
      applied.add('изостык');
      return `${p1}${preserveInitialCase(orig, `изостык${end}`)}`;
    }
  );
  // "без стыковой" / "без тыковой" -> "бесстыковой"
  out = out.replace(
    /(^|[^а-яё])без\s+(?:стыков|тыков)([а-яё]{2,3})(?=$|[^а-яё])/gi,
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
      applied.add('противошёрстный');
      return `${p1}${preserveInitialCase(orig, `противошёрстн${end}`)}`;
    }
  );
  out = out.replace(
    /(^|[^а-яё])по\s?ш[её]рс[т]?н([а-яё]{2,3})(?=\s+(?:направлени|движени|стрелк))/gi,
    (full, p1: string, end: string) => {
      const orig = full.slice(p1.length);
      applied.add('пошёрстный');
      return `${p1}${preserveInitialCase(orig, `пошёрстн${end}`)}`;
    }
  );
  // "жалоба / жалобов" -> "жёлоб / желоба / желобов" ONLY in switch/crossing/cleaning context
  if (/(крестовин|контррельс|переезд|стрелк|уширен|сужен|очист|загрязн|забит|ширин)/i.test(out)) {
    out = out.replace(
      /(^|[^а-яё])жалоб(ов|ах|ам|ами|а|ы|у|е)(?=$|[^а-яё])/gi,
      (full, p1: string, end: string, offset: number, str: string) => {
        const orig = full.slice(p1.length);
        const e = end.toLowerCase();
        const left = str.slice(Math.max(0, offset - 20), offset);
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

  // Systematic compound splits (inflection-preserving across all Russian cases!)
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
  ];

  for (const [re, canonStem, tag] of splitCompoundRules) {
    out = out.replace(re, (full, p1: string, end: string | undefined) => {
      const orig = full.slice(p1.length);
      applied.add(tag);
      return `${p1}${preserveInitialCase(orig, `${canonStem}${end ?? ''}`)}`;
    });
  }

  // Case-preserving hyphenation: "шуруп дюбель" / "шурупа дюбеля" / "шурупов дюбелей" -> "шуруп*-дюбел*"
  out = out.replace(
    /(^|[^а-яё])(шуруп[а-яё]{0,2})\s+(дюбел[а-яё]{1,3})(?=$|[^а-яё])/gi,
    (_m, p1: string, w1: string, w2: string) => {
      applied.add('шуруп-дюбель');
      return `${p1}${w1}-${w2}`;
    }
  );

  // Context-guarded fastener/turnout/book/defect ASR mishearings (zero false positives!)
  out = out.replace(
    /(^|[^а-яё])(серг|серёг|серег)(ов[а-яё]{2,3})(\s+болт[а-яё]{0,3})/gi,
    (_m, p1: string, w: string, end: string, tail: string) => {
      applied.add('серьговые болты');
      return `${p1}${preserveInitialCase(w, `серьг${end}`)}${tail}`;
    }
  );
  out = out.replace(
    /(^|[^а-яё])(заплатн)([а-яё]{2,3})(\s+болт[а-яё]{0,3})/gi,
    (_m, p1: string, w: string, end: string, tail: string) => {
      applied.add('закладные болты');
      return `${p1}${preserveInitialCase(w, `закладн${end}`)}${tail}`;
    }
  );
  out = out.replace(
    /(^|[^а-яё])(клеймов|клемов)([а-яё]{2,3})(\s+болт[а-яё]{0,3})/gi,
    (_m, p1: string, w: string, end: string, tail: string) => {
      applied.add('клеммные болты');
      return `${p1}${preserveInitialCase(w, `клеммн${end}`)}${tail}`;
    }
  );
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
    /(^|[^а-яё])услови[ея]\s+(крестовин[а-яё]{1,2})(?=$|[^а-яё])/gi,
    (full, p1: string, tail: string) => {
      const orig = full.slice(p1.length);
      applied.add('усовик');
      return `${p1}${preserveInitialCase(orig, 'усовик')} ${tail}`;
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
  // Context-guarded "спал" -> "шпал" ONLY right after unmistakable sleeper modifiers
  out = out.replace(
    /(^|[^а-яё])((?:деревянных|железобетонных|жб|негодных|гнилых|маячных|куст[а-яё]*\s+из\s+\d+|провис[а-яё]*|эпюр[аеы]|замен[а-яё]*\s+\d+)\s+)спал(?=$|[^а-яё])/gi,
    (_m, p1: string, anchor: string) => {
      applied.add('шпал');
      return `${p1}${anchor}шпал`;
    }
  );
  // Safe contextual "в до 46" / "журнал до 46" -> "ДУ-46" (never breaks "уширение до 46 мм"!)
  out = out.replace(
    /(^|[^а-яё])((?:в|журнал[а-яё]*|книг[а-яё]*|запис[а-яё]*\s+в)\s+)до\s+46(?=$|[^а-яё0-9])/gi,
    (_m, p1: string, anchor: string) => {
      applied.add('ДУ-46');
      return `${p1}${anchor}ДУ-46`;
    }
  );
  // Safe contextual defect codes "дефект 30 в" / "код 30 г" -> "30В" / "30Г" (never breaks "просадка 30 в стыке"!)
  out = out.replace(
    /(^|[^а-яё])((?:дефект[а-яё]*|код[а-яё]*|рельс[а-яё]*|одр)\s+)30\s*([вг])(?=$|[^а-яё])/gi,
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
  'ого', 'его', 'ому', 'ему', 'ыми', 'ими', 'ами', 'ями', 'ать', 'ять',
  'ых', 'их', 'ую', 'юю', 'ым', 'им',
  'ов', 'ев', 'ей', 'ой', 'ий', 'ый', 'ая', 'яя', 'ое', 'ее', 'ые', 'ие',
  'ам', 'ям', 'ах', 'ях', 'ом', 'ем', 'у', 'ю', 'а', 'я', 'е', 'и', 'ы',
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
]);

// Canonical domain words — stems are derived using the EXACT same splitRussianStem()
// so valid Russian forms never get doubled endings or truncated roots.
const CANONICAL_DOMAIN_WORDS: Array<{ word: string; tag: string }> = [
  { word: 'контррельс', tag: 'контррельс' },
  { word: 'крестовина', tag: 'крестовина' },
  { word: 'остряк', tag: 'остряк' },
  { word: 'усовик', tag: 'усовик' },
  { word: 'сердечник', tag: 'сердечник' },
  { word: 'изостык', tag: 'изостык' },
  { word: 'выплеск', tag: 'выплеск' },
  { word: 'просадка', tag: 'просадка' },
  { word: 'перекос', tag: 'перекос' },
  { word: 'рихтовка', tag: 'рихтовка' },
  { word: 'уширение', tag: 'уширение' },
  { word: 'выкрашивание', tag: 'выкрашивание' },
  { word: 'неприлегание', tag: 'неприлегание' },
  { word: 'острожка', tag: 'острожка' },
  { word: 'противоугон', tag: 'противоугон' },
  { word: 'подрельсовых', tag: 'подрельсовый' },
  { word: 'флюгарка', tag: 'флюгарка' },
  { word: 'буксовина', tag: 'буксовина' },
  { word: 'горловина', tag: 'горловина' },
  { word: 'междупутье', tag: 'междупутье' },
  { word: 'порубочные', tag: 'порубочные' },
  { word: 'закрестовинная', tag: 'закрестовинная' },
  { word: 'бесстыковой', tag: 'бесстыковой' },
  { word: 'двухвитковая', tag: 'двухвитковая' },
  { word: 'резинокордовые', tag: 'резинокордовые' },
  { word: 'уравнительный', tag: 'уравнительный' },
  { word: 'противошёрстный', tag: 'противошёрстный' },
  // ИССО & roadbed
  { word: 'путепровод', tag: 'путепровод' },
  { word: 'водопропускная', tag: 'водопропускная' },
  { word: 'контруголок', tag: 'контруголок' },
  { word: 'контруголка', tag: 'контруголок' },
  { word: 'подферменник', tag: 'подферменник' },
  { word: 'деформационный', tag: 'деформационный' },
  { word: 'гидроизоляция', tag: 'гидроизоляция' },
  { word: 'оголовок', tag: 'оголовок' },
  { word: 'оголовка', tag: 'оголовок' },
  { word: 'заиливание', tag: 'заиливание' },
  { word: 'выщелачивание', tag: 'выщелачивание' },
  { word: 'земполотно', tag: 'земполотно' },
  { word: 'контрбанкет', tag: 'контрбанкет' },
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
  'моста', 'трубы', 'переезда', 'настила', 'знака', 'столба', 'клеммы', 'клемму',
  'участка', 'полотна', 'призмы', 'балласта', 'откоса', 'кювета', 'головки',
  'подошвы', 'шейки', 'металла', 'поверхности', 'профиля', 'габарита',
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
          ANCHOR_PROTECTED_WORDS.has(lower)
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
      if (weightedEditDistance(stem, cand.stem) <= 1.45) {
        applied.add(cand.tag);
        return preserveInitialCase(word, `${cand.stem}${ending}`);
      }
    }

    // For long technical words (>= 7 chars), check close edit distance with same initial phonetic char
    if (stem.length >= 7) {
      let best: { stem: string; tag: string; dist: number } | null = null;
      let tie = false;

      for (const cand of CANONICAL_DOMAIN_STEMS) {
        if (Math.abs(cand.stem.length - stem.length) > 1) continue;
        if (ruPhoneticKey(cand.stem[0]) !== key[0]) continue;
        const d = weightedEditDistance(stem, cand.stem);
        if (d <= 1.2) {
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
  сто: 100, сотый: 100, сотого: 100, сотом: 100,
  двести: 200, двухсотый: 200,
  триста: 300, трёхсотый: 300, трехсотый: 300,
  четыреста: 400, четырёхсотый: 400, четырехсотый: 400,
  пятьсот: 500, пятисотый: 500,
  шестьсот: 600, шестисотый: 600,
  семьсот: 700, семисотый: 700,
  восемьсот: 800, восьмисотый: 800,
  девятьсот: 900, девятисотый: 900,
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
  один: 1, одна: 1, одно: 1, одного: 1, первый: 1, первого: 1, первом: 1, первому: 1, первая: 1, первую: 1, первой: 1,
  два: 2, две: 2, двух: 2, второй: 2, второго: 2, втором: 2, второму: 2, вторая: 2, вторую: 2,
  три: 3, трёх: 3, трех: 3, третий: 3, третьего: 3, третьем: 3, третьему: 3, третья: 3, третью: 3, третьей: 3,
  четыре: 4, четырёх: 4, четырех: 4, четвёртый: 4, четвертый: 4, четвёртого: 4, четвертого: 4, четвёртом: 4, четвертом: 4, четвёртому: 4, четвертому: 4, четвёртая: 4, четвертая: 4, четвёртой: 4, четвертой: 4, четвёртую: 4, четвертую: 4,
  пять: 5, пяти: 5, пятый: 5, пятого: 5, пятом: 5, пятому: 5, пятая: 5, пятой: 5, пятую: 5,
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

const BEFORE_UNIT_RE = new RegExp(
  `(^|[^а-яёa-z0-9])(${SPOKEN_NUM_SEQ})\\s+(километр[а-яё]*|км|пикет[а-яё]*|пк|миллиметр[а-яё]*|мм|сантиметр[а-яё]*|см|погонн[а-яё]*\\s+метр[а-яё]*|метр[а-яё]*|шпал[а-яё]*|брус[а-яё]*|прокладк[а-яё]*|костыл[а-яё]*|болт[а-яё]*|опор[а-яё]*|прол[её]т[а-яё]*|звен[а-яё]*|штук[аи]?|шт|стрелочн[а-яё]*\\s+перевод[а-яё]*|стрелк[а-яё]*|главн[а-яё]*\\s+пут[а-яё]*|боков[а-яё]*\\s+пут[а-яё]*|при[её]мо[-\\s]?отправочн[а-яё]*\\s+пут[а-яё]*|путь|пути)(?=$|[^а-яёa-z0-9])`,
  'gi'
);

const AFTER_KEYWORD_RE = new RegExp(
  `(^|[^а-яёa-z0-9])(километр[а-яё]*|км|пикет[а-яё]*|пк|номер|№|стрелк[а-яё]*|перевод[а-яё]*|сп|звен[а-яё]*|зв|путь|пути|опор[а-яё]*|плюс|минус|шаблон|просадка|уширение|сужение|перекос|износ|зазор|уровень|рихтовка|накат|ступень[а-яё]*|скорост[а-яё]*|до)\\s+(${SPOKEN_NUM_SEQ})(?=$|[^а-яёa-z0-9])`,
  'gi'
);

const FROG_MAP: Array<[RegExp, string]> = [
  [/(^|[^а-яёa-z0-9])(один\s+к\s+тринадцати|одна\s+тринадцатая|1\s+к\s+13)(?=$|[^а-яёa-z0-9])/gi, '1/13'],
  [/(^|[^а-яёa-z0-9])(один\s+к\s+одиннадцати|одна\s+одиннадцатая|1\s+к\s+11)(?=$|[^а-яёa-z0-9])/gi, '1/11'],
  [/(^|[^а-яёa-z0-9])(один\s+к\s+девяти|одна\s+девятая|1\s+к\s+9)(?=$|[^а-яёa-z0-9])/gi, '1/9'],
  [/(^|[^а-яёa-z0-9])(один\s+к\s+шести|одна\s+шестая|1\s+к\s+6)(?=$|[^а-яёa-z0-9])/gi, '1/6'],
  [/(^|[^а-яёa-z0-9])(один\s+к\s+восемнадцати|одна\s+восемнадцатая|1\s+к\s+18)(?=$|[^а-яёa-z0-9])/gi, '1/18'],
];

function normalizeRailwayNumbersAndUnits(input: string, applied: Set<string>): string {
  let out = input;

  for (const [re, val] of FROG_MAP) {
    out = out.replace(re, (_m, p1: string) => {
      applied.add(val);
      return `${p1}${val}`;
    });
  }

  // Signals: Н-3, М8, Ч
  out = out.replace(
    /(^|[^а-яёa-z0-9])(сигнал[а-яё]*)\s+(эн|н)\s*[-]?\s*(\d+)(?=$|[^а-яёa-z0-9])/gi,
    (_m, p1: string, sig: string, _let: string, num: string) => {
      applied.add(`Н-${num}`);
      return `${p1}${sig} Н-${num}`;
    }
  );
  out = out.replace(
    /(^|[^а-яёa-z0-9])(сигнал[а-яё]*)\s+(эм|м)\s*[-]?\s*(\d+)(?=$|[^а-яёa-z0-9])/gi,
    (_m, p1: string, sig: string, _let: string, num: string) => {
      applied.add(`М${num}`);
      return `${p1}${sig} М${num}`;
    }
  );
  out = out.replace(
    /(^|[^а-яёa-z0-9])(сигнал[а-яё]*)\s+(чэ|че|ч)(?=$|[^а-яёa-z0-9])/gi,
    (_m, p1: string, sig: string) => {
      applied.add('сигнал Ч');
      return `${p1}${sig} Ч`;
    }
  );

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
    if (/(?:главн|боков|при[её]мо|пут|стрелк|стрелочн)/.test(u)) {
      const lowerNum = numPhrase.toLowerCase().trim();
      const suffix = lowerNum.endsWith('ому') || lowerNum.endsWith('ему')
        ? '-му'
        : lowerNum.endsWith('ом') || lowerNum.endsWith('ем')
          ? '-м'
          : lowerNum.endsWith('ая') || lowerNum.endsWith('ья')
            ? '-я'
            : lowerNum.endsWith('ую') || lowerNum.endsWith('ью')
              ? '-ю'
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

  // Numeric coordinates, ranges, links, gauges, units (only log applied when text actually changed)
  out = out.replace(
    /(^|[^а-яёa-z0-9])(\d+)\s*(?:километр[а-яё]*|км\.?)(?=$|[^а-яёa-z0-9])/gi,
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

  // Picket ranges & single pickets (also catches "пекет" / "ПК")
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

  // Link shorthand
  out = out.replace(
    /(^|[^а-яёa-z0-9])(?:звен[оа]|зв\.?)\s*(\d+)(?=$|[^а-яёa-z0-9])/gi,
    (fullMatch, p1: string, num: string) => {
      const rep = `${p1}зв${num}`;
      if (rep !== fullMatch) applied.add(`зв${num}`);
      return rep;
    }
  );

  // Millimeters & linear meters
  out = out.replace(
    /(^|[^а-яёa-z0-9])([+-]?\d+(?:[.,]\d+)?)\s*миллиметр[а-яё]*(?=$|[^а-яёa-z0-9])/gi,
    (_, p1: string, num: string) => {
      applied.add(`${num} мм`);
      return `${p1}${num} мм`;
    }
  );
  out = out.replace(
    /(^|[^а-яёa-z0-9])(\d+(?:[.,]\d+)?)\s*погонн[а-яё]*\s+метр[а-яё]*(?=$|[^а-яёa-z0-9])/gi,
    (_, p1: string, num: string) => {
      applied.add(`${num} п.м.`);
      return `${p1}${num} п.м.`;
    }
  );

  // Track gauge & frog check values without explicit "мм": 15xx, 1472, 1435
  out = out.replace(
    /(^|[^а-яёa-z0-9])(шаблон[а-яё]*|уширени[а-яё]*|сужени[а-яё]*|коле[яеию]|промер[а-яё]*|контррельс[а-яё]*|ординат[а-яё]*)\s+(15\d{2}|147\d|143\d)(?!\s*мм)(?=$|[^а-яёa-z0-9])/gi,
    (_, p1: string, kw: string, gauge: string) => {
      applied.add(`${gauge} мм`);
      return `${p1}${kw} ${gauge} мм`;
    }
  );

  // Spoken numbers after multi-word defect measurements:
  // e.g. "боковой износ остряков пять" -> "боковой износ остряков 5 мм",
  // "вертикальный износ левого рамного рельса восемь" -> "... 8 мм"
  const defectQualifierGroup =
    '(?:просадк[а-яё]*|перекос[а-яё]*|уширени[а-яё]*|сужени[а-яё]*|зазор[а-яё]*|уровен[а-яё]*|отставани[а-яё]*|понижени[а-яё]*|шаг|износ[а-яё]*|просвет[а-яё]*|ступен[а-яё]*|угон[а-яё]*|глубин[а-яё]*|длин[а-яё]*|в\\s+сечени[ия])(?:\\s+(?:в\\s+острие|в\\s+корне|в\\s+горле|в\\s+хвосте|по|от|против|до|левого|правого|левому|правому|рамного|рамному|остряк[а-яё]*|сердечник[а-яё]*|усовик[а-яё]*|крестовин[а-яё]*|контррельс[а-яё]*|накладк[а-яё]*|рельс[а-яё]*|ж[её]лоб[а-яё]*|пшв?|шаблону)){0,5}';

  out = out.replace(
    new RegExp(
      `(^|[^а-яёa-z0-9])(${defectQualifierGroup})\\s+(${SPOKEN_NUM_SEQ})(?!\\s*(?:мм|см|м(?=$|[^а-яё])|км|шт|шпал|болт|брус|наклад|рельс|п\\.м\\.|%|°|\\/|миллиметр|сантиметр|метр|километр|штук))(?=$|[^а-яёa-z0-9])`,
      'gi'
    ),
    (match, p1: string, kw: string, numPhrase: string) => {
      const parsed = parseSpokenRussianNumber(numPhrase);
      if (parsed === null) return match;
      applied.add(`${parsed} мм`);
      return `${p1}${kw} ${parsed} мм`;
    }
  );

  // Defect depth/width/wear/gap measurements without explicit "мм":
  // e.g. "просадка 18", "боковой износ левого рамного рельса 6", "вертикальный износ в острие правого остряка 5",
  // "понижение остряка против рамного рельса 2,5", "отставание остряка от рамного рельса 4", "в сечении 50", "глубиной 4"
  out = out.replace(
    new RegExp(
      `(^|[^а-яёa-z0-9])(${defectQualifierGroup})\\s+([+-]?\\d+(?:[.,]\\d+)?)(?!\\s*(?:мм|см|м(?=$|[^а-яё])|км|шт|шпал|болт|брус|наклад|рельс|п\\.м\\.|%|°|\\/))(?=$|[^а-яёa-z0-9])`,
      'gi'
    ),
    (_, p1: string, kw: string, val: string) => {
      applied.add(`${val} мм`);
      return `${p1}${kw} ${val} мм`;
    }
  );

  out = out.replace(/(^|[^а-яёa-z0-9])плюс\s+(\d+)/gi, (_, p1: string, num: string) => {
    applied.add(`+${num}`);
    return `${p1}+${num}`;
  });
  out = out.replace(/(^|[^а-яёa-z0-9])минус\s+(\d+)/gi, (_, p1: string, num: string) => {
    applied.add(`-${num}`);
    return `${p1}-${num}`;
  });
  out = out.replace(/(^|[^а-яёa-z0-9])номер\s+(\d+)/gi, (_, p1: string, num: string) => {
    applied.add(`№${num}`);
    return `${p1}№${num}`;
  });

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

  let text = rawText;
  const applied = new Set<string>();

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

  // 2.5. Context-gated anchor collocation + phonetic matching ("износ астрака" -> "износ остряка")
  text = applyAnchorContextRepair(text, applied);

  // 3. Phonetic fuzzy stem repair (catches unforeseen Whisper typos)
  text = applyPhoneticFuzzyRepair(text, applied);

  // 4. Railway numbers, gauges, clusters, and units normalization
  text = normalizeRailwayNumbersAndUnits(text, applied);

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
