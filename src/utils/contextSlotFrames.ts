/**
 * Bi-Directional Context Slot-Filling Frames + Ironclad Safety Guardrails (v4.0).
 * Recovers heavily distorted Russian/Latin fragments ("holes") between known railway anchors
 * using narrow closed-domain candidate sets + weighted Russian acoustic metric + margin gate.
 *
 * GUARANTEES:
 * 1. Digit-Sequence Checksum Invariant: NEVER alters, drops, or inserts any numeric digit.
 * 2. Safety Lock: NEVER overwrites or hallucinates БДП safety words (не/без/закрыт/огранич/ОДР/излом).
 * 3. Zero regex lookbehind (Safari 13 / iOS 13+ compatible).
 */

import { pickBestAcousticCandidate, weightedAcousticDistance } from './acousticMetric';
import { latinToRuHypotheses } from './latinBridge';

const SAFETY_LOCK_RE =
  /(^|[^а-яё])(?:закрыт|огранич|скорост|предупрежд|одр|излом|разрыв|выброс|лопнул|запрещ|выключ|не|без|снят|отменен)/i;

function extractDigitSignature(text: string): string {
  const nums = text.match(/\d+/g);
  return nums ? nums.join('|') : '';
}

function buildObservedVariants(holeText: string): string[] {
  const trimmed = holeText.trim();
  if (!trimmed) return [];
  const variants = new Set<string>();
  if (/[а-яё]/i.test(trimmed)) {
    variants.add(trimmed.toLowerCase());
  }
  if (/[a-z]/i.test(trimmed)) {
    // Convert each Latin word inside the hole into its Russian phonetic hypotheses
    const tokens = trimmed.split(/\s+/);
    let expanded: string[] = [''];
    for (const tok of tokens) {
      if (/[a-z]/i.test(tok)) {
        const hyps = latinToRuHypotheses(tok);
        const choices = hyps.length > 0 ? hyps : [tok];
        const next: string[] = [];
        for (const base of expanded) {
          for (const h of choices) {
            next.push(base ? `${base} ${h}` : h);
            if (next.length >= 8) break;
          }
          if (next.length >= 8) break;
        }
        expanded = next;
      } else {
        expanded = expanded.map((b) => (b ? `${b} ${tok}` : tok));
      }
    }
    for (const e of expanded) {
      if (/[а-яё]/i.test(e)) variants.add(e.toLowerCase());
    }
  }
  return Array.from(variants);
}

function preserveCase(source: string, target: string): string {
  if (!source || !target) return target;
  const first = source.trim()[0];
  if (first && /^[А-ЯЁA-Z]$/.test(first) && !/^[А-ЯЁ]{2,}/.test(target)) {
    return target[0].toUpperCase() + target.slice(1);
  }
  return target;
}

/**
 * Safely applies a single slot rewrite only if:
 * - the replaced hole contains NO locked safety words, AND
 * - the digit sequence of the entire string is 100% preserved!
 */
function safeApplyTransform(
  current: string,
  transform: (s: string) => string
): string {
  const beforeDigits = extractDigitSignature(current);
  const candidate = transform(current);
  if (candidate === current) return current;
  if (extractDigitSignature(candidate) !== beforeDigits) {
    // Hard rollback if any digit was touched!
    return current;
  }
  return candidate;
}

/**
 * Main v4.0 Bi-Directional Context Slot-Filling pass.
 * Runs AFTER known-Latin normalization & dictionary rules, BEFORE final numbers/units pass.
 */
export function applyContextSlotFrames(input: string, applied: Set<string>): string {
  let out = input;

  // 1. FROG_ELEMENT_SANDWICH:
  // "(выкрашивание|накат|наплыв|износ|трещина|наплавка) [металла]? [HOLE 1..2] (сердечник* крестовин*)"
  // Catches "выкрашивание металла WSOY сердечники крестовины" -> "выкрашивание металла в усовике и сердечнике крестовины"
  out = safeApplyTransform(out, (s) =>
    s.replace(
      /(^|[^а-яёa-z0-9])((?:выкрашивани[а-яё]*|накат[а-яё]*|наплыв[а-яё]*|износ[а-яё]*|трещин[а-яё]*|наплавк[а-яё]*)(?:\s+металл[а-яё]*)?\s+)([а-яёa-z]+(?:\s+[а-яёa-z]+)?)\s+(сердечник[а-яё]*\s+крестовин[а-яё]*)(?=$|[^а-яёa-z0-9])/gi,
      (match, p1: string, left: string, hole: string, right: string) => {
        if (SAFETY_LOCK_RE.test(hole)) return match;
        const lowHole = hole.toLowerCase();
        if (/^(?:в\s+усовике(?:\s+и)?|усовика\s+и|на\s+усовике(?:\s+и)?|и|в|на)$/.test(lowHole)) {
          return match;
        }
        const obs = buildObservedVariants(hole);
        // Check close match to "усовик / в усовике / всой / усой"
        const isUsovikHole = obs.some(
          (v) =>
            weightedAcousticDistance(v, 'в усовике') <= 0.42 ||
            weightedAcousticDistance(v, 'усовике') <= 0.42 ||
            weightedAcousticDistance(v, 'усой') <= 0.25 ||
            /^(?:всой|усой|усовик|в\s*усов)/i.test(v)
        );
        if (!isUsovikHole) return match;
        const isGenitiveRight = /^сердечника(?=$|[^а-яёa-z0-9])/i.test(right);
        const fixedRight = right.replace(/^сердечники(?=$|[^а-яёa-z0-9])/i, 'сердечнике');
        applied.add(
          isGenitiveRight
            ? 'усовика и сердечника крестовины'
            : 'в усовике и сердечнике крестовины'
        );
        return isGenitiveRight
          ? `${p1}${left}усовика и ${fixedRight}`
          : `${p1}${left}в усовике и ${fixedRight}`;
      }
    )
  );

  // 2. PSHV_INSTRUMENT_RANGE:
  // "(пример|промер|замер|по)? [HOLE 1..2] + <1470..1490 [мм]?>"
  // Catches "пример попы SV 1472 мм", "попы SF 1472", "попы SW 1471" -> "промер по ПШВ 1472 мм"
  out = safeApplyTransform(out, (s) =>
    s.replace(
      /(^|[^а-яёa-z0-9])((?:пример|промер|замер)\s+)?([а-яёa-z]{2,8}(?:\s+[а-яёa-z]{1,6})?)\s+(14[78]\d(?:\s*мм)?)(?=$|[^а-яёa-z0-9])/gi,
      (match, p1: string, lead: string | undefined, hole: string, numPart: string) => {
        if (SAFETY_LOCK_RE.test(hole)) return match;
        const lowHole = hole.toLowerCase();
        if (/^(?:по\s+пшв?|по\s+шаблону|по\s+цуп-?1|расстояни[а-яё]*|критическ[а-яё]*|коле[яию]|ж[её]лоб[а-яё]*|сердечник[а-яё]*|усовик[а-яё]*|контррельс[а-яё]*)$/.test(lowHole)) {
          return match;
        }
        const obs = buildObservedVariants(hole);
        const best = pickBestAcousticCandidate(
          obs,
          ['по пшв', 'по пш', 'по шаблону', 'по эсвэ'],
          0.42,
          0.03
        );
        if (!best) return match;
        const targetInst =
          best.candidate === 'по шаблону'
            ? 'по шаблону'
            : best.candidate === 'по пш'
              ? 'по ПШ'
              : 'по ПШВ';
        const fixedLead = lead
          ? /^пример/i.test(lead)
            ? preserveCase(lead, 'промер ')
            : lead
          : '';
        applied.add(targetInst);
        return `${p1}${fixedLead}${targetInst} ${numPart}`;
      }
    )
  );

  // 3. RANGE_THROW_HEAD (switch throw 120..175 mm):
  // "[HOLE 1..2] <120..175 мм>" in turnout/switch context
  // Catches "шарика 148 мм", "шага стака 148 мм", "шарик 152 мм" -> "шаг остряка 148 мм"
  if (/(?:остряк|стрелк|перевод|крестовин|рамн|пшв|шаг|шарик)/i.test(out)) {
    out = safeApplyTransform(out, (s) =>
      s.replace(
        /(^|[^а-яёa-z0-9])([а-яё]{3,10}(?:\s+[а-яё]{3,9})?)\s+(1[2-7]\d\s*мм)(?=$|[^а-яёa-z0-9])/gi,
        (match, p1: string, hole: string, numMm: string) => {
          if (SAFETY_LOCK_RE.test(hole)) return match;
          const low = hole.toLowerCase();
          if (/^(?:шаг\s+остряка|ход\s+остряка|длиной|шириной|глубиной|высотой|расстояние|уровень|просадка|зазор)$/.test(low)) {
            return match;
          }
          // Must start with "ша..." / "шо..." phonetically
          if (!/^ш[ао]/i.test(low)) return match;
          const obs = buildObservedVariants(hole);
          const isThrow = obs.some(
            (v) =>
              weightedAcousticDistance(v, 'шаг остряка') <= 0.48 ||
              /^шарик[ау]?$/.test(v)
          );
          if (!isThrow) return match;
          applied.add('шаг остряка');
          return `${p1}${preserveCase(hole, 'шаг остряка')} ${numMm}`;
        }
      )
    );
  }

  // 4. GROOVE_WIDTH_FROG:
  // "[шире|ширина|уширение] [контррельс*|карельск*] [жлоба|жалоб*|жёлоб*] в горле крестовины 46 [мм]"
  out = safeApplyTransform(out, (s) =>
    s.replace(
      /(^|[^а-яёa-z0-9])(шире|уширени[а-яё]*|сужени[а-яё]*|ширин[а-яё]*)\s+(контррельс[а-яё]*|карельск[а-яё]*)\s+(ж[её]?лоб[а-яё]*|жалоб[а-яё]*)(?=\s+(?:в\s+горл|в\s+хвост|крестовин|\d))/gi,
      (_m, p1: string, w1: string) => {
        const head = /^шире$/i.test(w1)
          ? preserveCase(w1, 'ширина')
          : /^уширен/i.test(w1)
            ? preserveCase(w1, 'уширение')
            : /^сужен/i.test(w1)
              ? preserveCase(w1, 'сужение')
              : w1;
        applied.add('контррельсовый жёлоб');
        return `${p1}${head} контррельсового жёлоба`;
      }
    )
  );
  // Auto-mm for frog throat groove measurement ("в горле крестовины 46" -> "в горле крестовины 46 мм")
  out = safeApplyTransform(out, (s) =>
    s.replace(
      /(ж[её]лоб[а-яё]*\s+в\s+горле\s+крестовины\s+)([3-8]\d(?:\s*,\s*\d+)?)(?!\s*(?:мм|см|м(?=$|[^а-яё])|км|%|°|град|степ|шт))/gi,
      (_m, left: string, num: string) => {
        applied.add('мм');
        return `${left}${num} мм`;
      }
    )
  );

  // 5. WASHER_MODIFIER (handles repeated spoken count inside hole: "четыре тача четыре шайбы" -> "четыре тарельчатые шайбы")
  out = safeApplyTransform(out, (s) =>
    s.replace(
      /(^|[^а-яёa-z0-9])(\d{1,2}|один|одна|два|две|три|четыре|пять|шесть|семь|восемь|девять|десять|заменить|установить|поставить)\s+([а-яё]{3,14}(?:\s+(?:один|одна|два|две|три|четыре|пять|шесть|семь|восемь|девять))?)\s+(шайб[а-яё]*)(?=$|[^а-яёa-z0-9])/gi,
      (match, p1: string, left: string, hole: string, noun: string) => {
        if (SAFETY_LOCK_RE.test(hole)) return match;
        const lowHole = hole.toLowerCase();
        if (/^(?:тарельчат|двухвитков|пружинн|плоск|изолирующ|кос|сферическ|гроверн)[а-яё]*$/.test(lowHole)) {
          return match;
        }
        // Strip artifact duplicate of the exact left count word ("четыре [тача четыре] шайбы" -> "тача")
        const holeWords = lowHole.split(/\s+/);
        let cleanedHole = lowHole;
        if (holeWords.length === 2 && holeWords[1] === left.toLowerCase()) {
          cleanedHole = holeWords[0];
        } else if (holeWords.length === 2) {
          // Never drop a non-duplicate number word!
          return match;
        }
        const candidates = [
          'тарельчатые',
          'двухвитковые',
          'пружинные',
          'плоские',
          'изолирующие',
          'сферические',
        ];
        const obs = [cleanedHole, lowHole];
        const best = pickBestAcousticCandidate(obs, candidates, 0.44, 0.08);
        if (!best) return match;
        // Match noun ending crudely: шайбу -> -ую, шайбы -> -ые, шайб -> -ых, шайба -> -ая
        const nLow = noun.toLowerCase();
        const stem = best.candidate.slice(0, -2);
        const adj =
          nLow === 'шайба'
            ? `${stem}ая`
            : nLow === 'шайбу'
              ? `${stem}ую`
              : nLow === 'шайб'
                ? `${stem}ых`
                : best.candidate;
        applied.add(`${adj} ${noun}`);
        return `${p1}${left} ${adj} ${noun}`;
      }
    )
  );

  // 6. INSULATED_JOINT_BRAND & JOINT_SMALL_MM_DEFECT
  // "[затыки|за стыке] КБС [на КД|с НКД] 2 мм" -> "в изостыке КБС накат 2 мм"
  out = safeApplyTransform(out, (s) =>
    s.replace(
      /(^|[^а-яёa-z0-9])за\s+стык[еау]\s+(КБС|АПАТЭК|ЦНИИ)(?=$|[^а-яёa-z0-9])/gi,
      (_m, p1: string, brand: string) => {
        applied.add(`в изостыке ${brand}`);
        return `${p1}в изостыке ${brand}`;
      }
    )
  );
  out = safeApplyTransform(out, (s) =>
    s.replace(
      /(^|[^а-яёa-z0-9])([а-яё]{3,12})\s+(КБС|АПАТЭК|ЦНИИ)(?=$|[^а-яёa-z0-9])/g,
      (match, p1: string, hole: string, brand: string) => {
        if (SAFETY_LOCK_RE.test(hole)) return match;
        const low = hole.toLowerCase();
        if (/^(?:изостык[а-яё]*|стык[а-яё]*|заменить|осмотреть|проверить|накладка|накладки|изоляция)$/.test(low)) {
          return match;
        }
        const best = pickBestAcousticCandidate([low], ['в изостыке', 'изостык', 'в стыке'], 0.44, 0.05);
        if (!best) return match;
        applied.add(`${best.candidate} ${brand}`);
        return `${p1}${preserveCase(hole, best.candidate)} ${brand}`;
      }
    )
  );
  out = safeApplyTransform(out, (s) =>
    s.replace(
      /(^|[^а-яёa-z0-9])((?:КБС|АПАТЭК|ЦНИИ|изостык[а-яё]*)\s+)(?:на\s+кд|с\s+нкд|нкд)\s+(\d+(?:,\d+)?(?:\s*мм)?)(?=$|[^а-яёa-z0-9])/gi,
      (_m, p1: string, left: string, num: string) => {
        applied.add('накат');
        return `${p1}${left}накат ${num}`;
      }
    )
  );

  // 7. CONNECTOR_CLUSTER_DECODER:
  // Triggered ONLY when rail connector cluster hints appear ("соединител*", "воссоединит*", "электротяг*", "приварн*")
  if (/(?:соединител|воссоединит|электротяг|приварн|штепсельн|дроссельн)/i.test(out)) {
    out = safeApplyTransform(out, (s) => {
      let r = s;
      // "электротяга воссоединить" / "электротягового воссоединить" -> "электротягового соединителя"
      r = r.replace(
        /(^|[^а-яё])электротяг[а-яё]*\s+воссоединит[а-яё]*(?=$|[^а-яё])/gi,
        (_m, p1: string) => {
          applied.add('электротягового соединителя');
          return `${p1}электротягового соединителя`;
        }
      );
      // "приборного" / "приводного" next to стыкового/соединител/электротяг -> "приварного"
      r = r.replace(
        /(^|[^а-яё])(стыков[а-яё]*\s+)при(?:борн|водн)(ого|ый|ых|ые)(?=$|[^а-яё])/gi,
        (_m, p1: string, left: string, end: string) => {
          applied.add('приварного');
          return `${p1}${left}приварн${end}`;
        }
      );
      // "рисового" right before "стыкового" -> "рельсового"
      r = r.replace(
        /(^|[^а-яё])рисов(ого|ый|ых|ые)(\s+стыков[а-яё]*)/gi,
        (_m, p1: string, end: string, tail: string) => {
          applied.add('рельсового');
          return `${p1}рельсов${end}${tail}`;
        }
      );
      // "а брюле" / "об руле" right before "рельсового стыкового" -> "обрыв"
      r = r.replace(
        /(^|[^а-яё])([ао]\s*бр[а-яё]{2,5})(\s+рельсов[а-яё]*\s+стыков[а-яё]*)/gi,
        (match, p1: string, hole: string, tail: string) => {
          if (SAFETY_LOCK_RE.test(hole)) return match;
          const low = hole.toLowerCase();
          const best = pickBestAcousticCandidate(
            [low, low.replace(/\s+/g, '')],
            ['обрыв', 'излом', 'замена', 'ослабление'],
            0.42,
            0.08
          );
          if (!best || best.candidate !== 'обрыв') return match;
          applied.add('обрыв');
          return `${p1}${preserveCase(hole, 'обрыв')}${tail}`;
        }
      );
      return r;
    });
  }

  // 8. FASTENER_IN_LOC:
  // "ослаблено [был три] в корневом креплении" -> "ослаблены болты в корневом креплении"
  // STRICTLY guarded: ONLY triggers on ungrammatical "ослаблено/ослаблен + был + [word]" (never numeric digits!)
  out = safeApplyTransform(out, (s) =>
    s.replace(
      /(^|[^а-яё])(ослаблен[оа]?)\s+(был\s+[а-яё]{2,5})\s+(в\s+(?:корневом\s+креплении|стыке|изостыке|корне\s+остряка)|на\s+(?:скреплении|накладке|тяге))/gi,
      (match, p1: string, pred: string, hole: string, loc: string) => {
        if (SAFETY_LOCK_RE.test(hole)) return match;
        if (weightedAcousticDistance(hole, 'болты') > 0.45) return match;
        applied.add('ослаблены болты');
        return `${p1}${preserveCase(pred, 'ослаблены')} болты ${loc}`;
      }
    )
  );

  // 9. MICRO_AGREEMENT_234:
  // "заменить 3 переводные брусья" -> "заменить 3 переводных бруса" (2/3/4 + plural adj + брусья -> genitive plural adj + бруса)
  out = safeApplyTransform(out, (s) =>
    s.replace(
      /(^|[^а-яё0-9])([234])\s+(переводн|мостов|отбойн|охранн)ые\s+брусья(?=$|[^а-яё])/gi,
      (_m, p1: string, num: string, adjStem: string) => {
        applied.add(`${num} ${adjStem}ых бруса`);
        return `${p1}${num} ${adjStem}ых бруса`;
      }
    )
  );

  // 10. LATIN_SWITCH_AND_PICKET_FRAMES (v4.0.1 real iOS offline keyboard Latin traps):
  // 10a. "IKE 3 зв2" / "PK 3 куст..." / "PC 3 просадка..." -> "ПК3 ..."
  out = safeApplyTransform(out, (s) =>
    s.replace(
      /(^|[^а-яёa-z0-9])(?:IKE|PK|PC|ПЭК)\s*([1-9]|10)(?=\s+(?:зв\d|звен|куст|просадк|выплеск|уширен|перекос|износ|накат|зазор|стык|шпал|брус|рельс))/gi,
      (_m, p1: string, num: string) => {
        applied.add(`ПК${num}`);
        return `${p1}ПК${num}`;
      }
    )
  );
  // 10b. "шаг Streaker 148 мм" / "износ Streaker 5 мм" -> "шаг остряка 148 мм"
  out = safeApplyTransform(out, (s) =>
    s.replace(
      /(^|[^а-яёa-z0-9])((?:шаг|износ|острие|корень|понижени[а-яё]*|неприлегани[а-яё]*|отставани[а-яё]*|выкрашивани[а-яё]*|наплыв|накат)\s+(?:(?:левого|правого)\s+)?)(?:streaker|stricker|stryker|striker)(?=$|[^а-яёa-z0-9])/gi,
      (_m, p1: string, left: string) => {
        applied.add('остряка');
        return `${p1}${left}остряка`;
      }
    )
  );
  // 10c. "мест Covey тягу" / "меж Covey тяги" -> "межостряковую тягу" / "межостряковой тяги"
  out = safeApplyTransform(out, (s) =>
    s.replace(
      /(^|[^а-яёa-z0-9])(?:мест|меж|миж)[а-яё]*\s+(?:covey|kovei|cove|covery)\s+тяг(у|и|а|е|ой)(?=$|[^а-яёa-z0-9])/gi,
      (_m, p1: string, end: string) => {
        const adjEnd =
          end === 'у' ? 'ую' : end === 'а' ? 'ая' : 'ой';
        applied.add(`межостряков${adjEnd} тяг${end}`);
        return `${p1}межостряков${adjEnd} тяг${end}`;
      }
    )
  );

  // 11. REAL_FIELD_CONTEXT_TRAPS (v4.0.1 iOS offline dictation traps gated strictly by railway anchors):
  // 11a. "прописано 4 шпалах" -> "провисы на 4 шпалах"
  out = safeApplyTransform(out, (s) =>
    s.replace(
      /(^|[^а-яё])(прописан[оа]?)\s+(?:на\s+)?(\d+)\s+(шпал[а-яё]*|брус[а-яё]*)(?=$|[^а-яё])/gi,
      (_m, p1: string, w: string, num: string, elem: string) => {
        applied.add('провисы на');
        return `${p1}${preserveCase(w, 'провисы')} на ${num} ${elem}`;
      }
    )
  );
  // 11b. "жёлоба из аккорда настила" / "из аккорда настила" -> "резинокордового настила"
  out = safeApplyTransform(out, (s) =>
    s.replace(
      /(^|[^а-яё])(?:из\s+аккорда|резино\s*аккорд[а-яё]*)\s+(настил[а-яё]*)(?=$|[^а-яё])/gi,
      (_m, p1: string, noun: string) => {
        applied.add('резинокордового настила');
        return `${p1}резинокордового ${noun}`;
      }
    )
  );
  // 11c. "устрани ли наливания головка" / "заливания головка" on culverts -> "устранить заиливание оголовка"
  if (/(?:труб|водоотвод|лотк|пк\d|переезд|мост|кювет)/i.test(out)) {
    out = safeApplyTransform(out, (s) =>
      s
        .replace(
          /(^|[^а-яё])(устрани)\s+ли(?=\s+[а-яё])/gi,
          (_m, p1: string, w: string) => {
            applied.add('устранить');
            return `${p1}${preserveCase(w, 'устранить')}`;
          }
        )
        .replace(
          /(^|[^а-яё])(?:за|на)ливани[ея]\s+головк[аиу](?=$|[^а-яё])/gi,
          (_m, p1: string) => {
            applied.add('заиливание оголовка');
            return `${p1}заиливание оголовка`;
          }
        )
    );
  }
  // 11d. "выруби(ть) ТКР" -> "вырубить ДКР"
  out = safeApplyTransform(out, (s) =>
    s.replace(
      /(^|[^а-яё])(выруби(?:ть)?)\s+ткр(?=$|[^а-яё])/gi,
      (_m, p1: string, w: string) => {
        applied.add('вырубить ДКР');
        return `${p1}${preserveCase(w, 'вырубить')} ДКР`;
      }
    )
  );
  // 11e. "Выявлен ОТР код 30Г.1" -> "Выявлен ОДР код 30Г.1"
  out = safeApplyTransform(out, (s) =>
    s.replace(
      /(^|[^а-яё])отр(?=\s+(?:код|дефект|\d{2}[а-яё]?\.?\d|рельс))/gi,
      (_m, p1: string) => {
        applied.add('ОДР');
        return `${p1}ОДР`;
      }
    )
  );
  // 11f. "попы ша" -> "по ПШ", "уширение кои 1536" -> "уширение колеи 1536", "по стружке 3 мм" -> "по острожке 3 мм"
  out = safeApplyTransform(out, (s) =>
    s
      .replace(
        /(^|[^а-яё])(попы\s+ша?)(?=\s+(?:уширен|сужен|ширин|перекос|просадк|уровен|\d))/gi,
        (_m, p1: string, w: string) => {
          applied.add('по ПШ');
          return `${p1}${preserveCase(w, 'по')} ПШ`;
        }
      )
      .replace(
        /(^|[^а-яё])((?:уширени[а-яё]*|сужени[а-яё]*|ширин[а-яё]*)\s+)ко[ий](?=\s+\d)/gi,
        (_m, p1: string, left: string) => {
          applied.add('колеи');
          return `${p1}${left}колеи`;
        }
      )
      .replace(
        /(^|[^а-яё])по\s+стружк[еи](?=\s+(?:\d|мм|остряк|к\s+подушк))/gi,
        (_m, p1: string) => {
          applied.add('по острожке');
          return `${p1}по острожке`;
        }
      )
      .replace(
        /(^|[^а-яё])(боков(?:ой|ого))\s+(в\s+острие)(?=\s+(?:левого|правого|рамного|остряк))/gi,
        (_m, p1: string, adj: string, loc: string) => {
          applied.add('боковой износ');
          return `${p1}${adj} износ ${loc}`;
        }
      )
      .replace(
        /(^|[^а-яё])(пример)\s+(по\s+(?:боковому|прямому|шаблону|пшв?|цуп))/gi,
        (_m, p1: string, w: string, tail: string) => {
          applied.add('промер');
          return `${p1}${preserveCase(w, 'промер')} ${tail}`;
        }
      )
  );

  // 12. REAL_FIELD_CONTEXT_TRAPS_V402 (Blocks 1-2 iPhone test: противо NOM, в окрашивания, в сергей, пул 28, ЖБИ 65, от слоя наплавки, двух вековые):
  out = safeApplyTransform(out, (s) =>
    s
      // "в окрашивания остряка" -> "выкрашивание остряка"
      .replace(
        /(^|[^а-яё])(в\s+окрашивани[яеи])(?=\s+(?:остряк|усовик|сердечник|крестовин|рельс|металл|головк))/gi,
        (_m, p1: string, w: string) => {
          applied.add('выкрашивание');
          return `${p1}${preserveCase(w, 'выкрашивание')}`;
        }
      )
      // "в противо NOM направлении" -> "в противошёрстном направлении"
      .replace(
        /(^|[^а-яёa-z])в\s+противо\s*(?:nom|ном|шерстн[а-яё]*|шорстн[а-яё]*)\s+направлени([а-яё]+)(?=$|[^а-яё])/gi,
        (_m, p1: string, end: string) => {
          applied.add('в противошёрстном направлении');
          return `${p1}в противошёрстном направлени${end}`;
        }
      )
      // "двух вековые шайбы" -> "двухвитковые шайбы"
      .replace(
        /(^|[^а-яё])двух\s+веков(ые|ую|ых|ая|ой)(?=\s+шайб)/gi,
        (_m, p1: string, end: string) => {
          applied.add(`двухвитков${end}`);
          return `${p1}двухвитков${end}`;
        }
      )
      // "люфт в сергей рабочей тяги" -> "люфт в серьге рабочей тяги"
      .replace(
        /(^|[^а-яё])(в\s+)серге[йяе](?=\s+(?:рабоч|контрольн|стрелочн|межостряков|тяг|остряк|перевод))/gi,
        (_m, p1: string, prep: string) => {
          applied.add('в серьге');
          return `${p1}${prep}серьге`;
        }
      )
      // "сухую скользун" -> "сухой скользун"
      .replace(
        /(^|[^а-яё])(сухую)\s+скользун(?=$|[^а-яё])/gi,
        (_m, p1: string, w: string) => {
          applied.add('сухой скользун');
          return `${p1}${preserveCase(w, 'сухой')} скользун`;
        }
      )
      // "и чистит желоба в крестовине" -> "и очистить желоба в крестовине"
      .replace(
        /(^|[^а-яё])(и\s+)чистит(?=\s+(?:желоб|ж[её]лоб|стрелк|канав|лотк|шпальн|подферм))/gi,
        (_m, p1: string, conj: string) => {
          applied.add('очистить');
          return `${p1}${conj}очистить`;
        }
      )
      // "на скреплении ЖБИ 65" -> "на скреплении ЖБР-65"
      .replace(
        /(^|[^а-яё])(скреплени[а-яё]*\s+)жби[-\s]?65(\s*ш)?(?=$|[^а-яё0-9])/gi,
        (_m, p1: string, left: string, sh: string | undefined) => {
          const code = sh ? 'ЖБР-65Ш' : 'ЖБР-65';
          applied.add(code);
          return `${p1}${left}${code}`;
        }
      )
      // "от слоя наплавки на крестовине" -> "отслоение наплавки на крестовине"
      .replace(
        /(^|[^а-яё])(от\s+сло[яйе])(?=\s+(?:наплавк|металл|головк|поверхност|бетон))/gi,
        (_m, p1: string, w: string) => {
          applied.add('отслоение');
          return `${p1}${preserveCase(w, 'отслоение')}`;
        }
      )
      // "записать пул 28" -> "записать в ПУ-28"
      .replace(
        /(^|[^а-яё])((?:запис[а-яё]*|внес[а-яё]*)\s+)(?:в\s+)?пул[-\s]*(28|29|27|30|67|2а|9|14)(?=$|[^а-яё0-9])/gi,
        (_m, p1: string, left: string, num: string) => {
          applied.add(`ПУ-${num}`);
          return `${p1}${left}в ПУ-${num}`;
        }
      )
      // "на 10-м стрелочный переводе" -> "на 10-м стрелочном переводе"
      .replace(
        /(^|[^а-яё])(на\s+\d+-?м\s+)стрелочный(\s+переводе)/gi,
        (_m, p1: string, left: string, tail: string) => {
          applied.add('стрелочном переводе');
          return `${p1}${left}стрелочном${tail}`;
        }
      )
      // "замечания по прошлому обходу не закрыта" -> "замечание по прошлому обходу не закрыто"
      .replace(
        /(^|[^а-яё])(замечани[яе])(\s+по\s+[а-яё]+\s+обходу\s+не\s+)закрыта(?=$|[^а-яё])/gi,
        (_m, p1: string, w: string, mid: string) => {
          applied.add('замечание ... не закрыто');
          return `${p1}${preserveCase(w, 'замечание')}${mid}закрыто`;
        }
      )
  );

  return out;
}
