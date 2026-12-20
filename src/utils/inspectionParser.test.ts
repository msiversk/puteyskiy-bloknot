import { describe, expect, it } from 'vitest';
import { DEFAULT_RAILWAY_RULES } from '../data/railwayDictionary';
import {
  appendSegmentsToGroups,
  cleanWhisperHallucinations,
  computeNoteSummary,
  detectRemarkSeverity,
  formatGroupsAsDocumentBody,
  formatObjectBreakdownLine,
  parseDictationToSegments,
  parseDocumentBodyToGroups,
  PAUSE_BOUNDARY_MARKER,
} from './inspectionParser';

describe('inspectionParser', () => {
  it('filters Whisper noise hallucinations on wind/silence', () => {
    expect(cleanWhisperHallucinations('Субтитры сделал DimaTorzok')).toBe('');
    expect(cleanWhisperHallucinations('Продолжение следует...')).toBe('');
    expect(cleanWhisperHallucinations('Спасибо за просмотр!')).toBe('');
    expect(cleanWhisperHallucinations('да да да да да')).toBe('');
    expect(cleanWhisperHallucinations('Просадка 12 мм. Продолжение следует...')).toBe(
      'Просадка 12 мм.'
    );
  });

  it('parses multi-remark dictation with object auto-detection and explicit object commands', () => {
    const raw =
      'Стрелка 5. По пэ ша уширение шесть миллиметров. Новое замечание. По пэ шэ вэ износ остряка семь миллиметров, ограничение скорости 40. Новый объект сто сорок второй километр пикет три. Просадка восемнадцать миллиметров, закрытие. Новая строка. Выблеск в стыке эр 65.';

    const segments = parseDictationToSegments(raw, DEFAULT_RAILWAY_RULES, true);
    const { groups } = appendSegmentsToGroups([], segments, 1700000000000);

    expect(groups).toHaveLength(2);
    expect(groups[0].objectName).toBe('Стрелочный перевод №5');
    expect(groups[0].remarks).toHaveLength(2);
    expect(groups[0].remarks[0].text).toBe('По ПШ уширение 6 мм');
    expect(groups[0].remarks[1].text).toContain('ПШВ');
    expect(groups[0].remarks[1].text).toContain('40 км/ч');

    expect(groups[1].objectName).toBe('142 км ПК3');
    expect(groups[1].remarks).toHaveLength(2);
    expect(groups[1].remarks[0].text).toContain('18 мм');
    expect(groups[1].remarks[0].text.toLowerCase()).toContain('закрытие');
    expect(groups[1].remarks[1].text).toBe('Выплеск в стыке Р65.');

    const summary = computeNoteSummary(groups);
    expect(summary).toMatchObject({
      totalRemarks: 4,
      restrictionsCount: 1,
      closuresCount: 1,
    });
  });

  it('keeps chronological order when returning to an earlier turnout later', () => {
    const seg1 = parseDictationToSegments('Стрелка 5. Просадка 10 мм', DEFAULT_RAILWAY_RULES);
    const seg2 = parseDictationToSegments('Стрелка 7. Выплеск', DEFAULT_RAILWAY_RULES);
    const seg3 = parseDictationToSegments('Стрелка 5. Оборван болт', DEFAULT_RAILWAY_RULES);

    let groups = appendSegmentsToGroups([], seg1, 1000).groups;
    groups = appendSegmentsToGroups(groups, seg2, 2000).groups;
    groups = appendSegmentsToGroups(groups, seg3, 3000).groups;

    expect(groups.map((g) => g.objectName)).toEqual([
      'Стрелочный перевод №5',
      'Стрелочный перевод №7',
      'Стрелочный перевод №5',
    ]);
    expect(computeNoteSummary(groups).totalRemarks).toBe(3);
  });

  it('prioritizes closure over speed restriction when both words appear', () => {
    expect(detectRemarkSeverity('Ограничение скорости 40 км/ч')).toBe('restriction');
    expect(detectRemarkSeverity('Просадка 20 мм, закрытие пути')).toBe('closure');
    expect(detectRemarkSeverity('Ограничение скорости 25, нет, закрытие')).toBe('closure');
    expect(detectRemarkSeverity('Ослаблен клеммный болт')).toBe('normal');
  });

  it('keeps km/PK one-liners grouped inside a Перегон section without fragmenting into separate cards', () => {
    const raw =
      'Перегон. 2042 км пк 8 пополнить плечо. Новая строка. 2043 км пк 9-10 дэ ка эр. Новая строка. 2045 км поправить знак опасного места. Станция. СП 5 в хвосте крестовины по прямому вертикальная ступень 7 миллиметров. Закрытие!';

    const segments = parseDictationToSegments(raw, DEFAULT_RAILWAY_RULES, true);
    const { groups } = appendSegmentsToGroups([], segments, 1700000000000);

    expect(groups[0].objectName).toBe('Перегон');
    expect(groups[0].remarks).toHaveLength(3);
    expect(groups[0].remarks[0].text).toBe('2042 км ПК8 пополнить плечо');
    expect(groups[0].remarks[1].text).toBe('2043 км ПК9-10 ДКР');
    expect(groups[0].remarks[2].text).toBe('2045 км поправить знак опасного места');

    expect(groups[1].objectName).toBe('Станция');
    expect(groups[2].objectName).toBe('Стрелочный перевод №5');
    expect(groups[2].remarks).toHaveLength(1);
    expect(groups[2].remarks[0].text).toContain('7 мм');
    expect(groups[2].remarks[0].text).toContain('Закрытие');
    expect(computeNoteSummary(groups)).toMatchObject({
      totalRemarks: 4,
      restrictionsCount: 0,
      closuresCount: 1,
    });
  });

  it('splits real spoken "следующая / на следующей" commands and prepositional objects ("На стрелочном переводе №16", "По пути №3")', () => {
    const raw =
      'На интервале стрелочных приводов 10-16 куст из пяти шпал, следующая смещение подрелись прокладок кб Следующая ослабленная стаковые болты На стрелочном переводе №16 закрепить шплинты второй рабочий тяги. На следующей наплыв металла в стыку равного рельса. Следующая закрытия на боковую путь. По пути №3 установить шпалы по ипере';

    const segments = parseDictationToSegments(raw, DEFAULT_RAILWAY_RULES, true);
    const { groups } = appendSegmentsToGroups([], segments, 1700000000000);

    expect(groups.map((g) => g.objectName)).toEqual([
      'Интервал СП№10-16',
      'Стрелочный перевод №16',
      'Путь №3',
    ]);
    const summary = computeNoteSummary(groups);
    expect(summary.totalRemarks).toBe(7);
    expect(summary.closuresCount).toBe(1);
    expect(groups[0].remarks[1].text).toContain('подрельсовых прокладок КБ');
    expect(groups[0].remarks[2].text).toContain('стыковые болты');
    expect(groups[1].remarks[0].text).toContain('рабочей тяги');
    expect(groups[1].remarks[1].text).toContain('в стыке рамного рельса');
    expect(groups[2].remarks[0].text).toContain('по эпюре');
  });

  it('fixes real 00:01 Whisper Small dictation (Пекет, Следущее, След, 220 км: Пекет 8, Стрелочная перевод №94) and ИССО objects', () => {
    const raw =
      'Выкрашивание сердечника. Следущее по главному пути на 2020 км Пекет 2, кусты из 5-й негодных деревянных шпал, 3 шт. Следующий интервал 10-16, куста из 5 железобетонных швал. След';
    const segs = parseDictationToSegments(raw, DEFAULT_RAILWAY_RULES, true);
    const { groups } = appendSegmentsToGroups([], segs, 1000);

    expect(groups).toHaveLength(3);
    expect(groups[0].remarks[0].text).toBe('Выкрашивание сердечника');
    expect(groups[1].objectName).toBe('Главный путь, 2020 км ПК2');
    expect(groups[1].remarks[0].text).toBe('Куст из 5 негодных деревянных шпал, 3 шт');
    expect(groups[2].objectName).toBe('Интервал СП№10-16');
    expect(groups[2].remarks[0].text).toBe('Куст из 5 железобетонных шпал');

    const raw2 =
      '220 км: Пекет 8. Ослабление стыковых болтов. Стрелочная перевод №94. Становить шпалы по эпюре с такого равного реальса. Мост 2042 км Пекет 3. Подмыв опоры и трещина кладки устоя.';
    const segs2 = parseDictationToSegments(raw2, DEFAULT_RAILWAY_RULES, true);
    const { groups: g2 } = appendSegmentsToGroups([], segs2, 2000);

    expect(g2.map((g) => g.objectName)).toEqual([
      '220 км ПК8',
      'Стрелочный перевод №94',
      'Мост 2042 км ПК3',
    ]);
    expect(g2[1].remarks[0].text).toBe('Установить шпалы по эпюре стыкового рамного рельса');
    expect(g2[2].remarks[0].text).toBe('Подмыв опоры и трещина кладки устоя.');
  });

  it('guards against false splits on real phrases and false closures on lids/hatches', () => {
    const segs = parseDictationToSegments(
      'На следующей шпале гниль, проверить место выплеска, закрыть люк лотка',
      DEFAULT_RAILWAY_RULES,
      true
    );
    expect(segs).toHaveLength(1);
    expect(detectRemarkSeverity('Закрыть люк лотка')).toBe('normal');
    expect(detectRemarkSeverity('ОДР в 2040 км ПК2')).toBe('restriction');
    expect(detectRemarkSeverity('Излом рельса в стыке')).toBe('closure');
  });

  it('round-trips unified document text editing while preserving timestamps and highlights', () => {
    const t0 = 1700000000000;
    const tLater = t0 + 10 * 60 * 1000;
    const initial = [
      {
        id: 'g1',
        objectName: 'Стрелочный перевод №5',
        createdAt: t0,
        highlighted: true,
        remarks: [
          { id: 'r1', text: 'По ПШ уширение +6 мм', createdAt: t0, highlighted: true },
          { id: 'r2', text: 'Ограничение скорости 40 км/ч', createdAt: t0 },
        ],
      },
      {
        id: 'g2',
        objectName: '142 км ПК3',
        createdAt: t0,
        remarks: [{ id: 'r3', text: 'Просадка 12 мм', createdAt: t0 }],
      },
    ];

    const body = formatGroupsAsDocumentBody(initial);
    expect(body).toContain('Стрелочный перевод №5:');
    expect(body).toContain('1. По ПШ уширение +6 мм');
    expect(body).toContain('3. Просадка 12 мм');

    const edited = [
      'Стрелочный перевод №5:',
      '1. По ПШ уширение +8 мм',
      '2. Ограничение скорости 40 км/ч',
      '',
      '142 км ПК3:',
      '3. Просадка 12 мм',
      '4. Закрытие движения по 1 пути',
      '---',
      'Итого выявлено замечаний: 4',
    ].join('\n');

    const parsed = parseDocumentBodyToGroups(edited, initial, tLater);
    expect(parsed).toHaveLength(2);
    expect(parsed[0].id).toBe('g1');
    expect(parsed[0].highlighted).toBe(true);
    expect(parsed[0].remarks[0].id).toBe('r1');
    expect(parsed[0].remarks[0].text).toBe('По ПШ уширение +8 мм');
    expect(parsed[0].remarks[0].createdAt).toBe(t0);
    expect(parsed[0].remarks[0].editedAt).toBe(tLater);
    expect(parsed[0].remarks[0].highlighted).toBe(true);
    expect(parsed[0].remarks[1].id).toBe('r2');
    expect(parsed[0].remarks[1].editedAt).toBeUndefined();
    expect(parsed[1].remarks).toHaveLength(2);
    expect(parsed[1].remarks[0].id).toBe('r3');
    expect(parsed[1].remarks[1].text).toBe('Закрытие движения по 1 пути');
    expect(computeNoteSummary(parsed)).toMatchObject({
      totalRemarks: 4,
      restrictionsCount: 1,
      closuresCount: 1,
    });
  });

  it('v2.3 pipeline: strictly separates object headers from defect text, preserves haul chronology across ИССО, and prevents false closures', () => {
    // 1. Mid-clause mention of switch ("Перешить путь на стрелочном переводе пять") must NOT split into empty group
    const s1 = parseDictationToSegments('перешить путь на стрелочном переводе пять', DEFAULT_RAILWAY_RULES, true);
    expect(s1).toHaveLength(1);
    expect(s1[0].objectName).toBeNull();
    expect(s1[0].remarkText).toBe('Перешить путь на стрелочном переводе 5');

    // 2. "По боковому пути закрытие движения" inside switch stays inside that switch
    const switchBase = appendSegmentsToGroups(
      [],
      parseDictationToSegments('Стрелка 12, ослабление болтов', DEFAULT_RAILWAY_RULES, true),
      1000
    ).groups;
    const afterSide = appendSegmentsToGroups(
      switchBase,
      parseDictationToSegments('по боковому пути закрытие движения, выплеск 4 шпал', DEFAULT_RAILWAY_RULES, true),
      2000
    ).groups;
    expect(afterSide).toHaveLength(1);
    expect(afterSide[0].objectName).toBe('Стрелочный перевод №12');
    expect(afterSide[0].remarks).toHaveLength(2);
    expect(afterSide[0].remarks[1].text).toBe('По боковому пути закрытие движения, выплеск 4 шпал');
    expect(detectRemarkSeverity(afterSide[0].remarks[1].text)).toBe('closure');

    // 3. Variant A chronology on Peregon: Перегон -> 2042 км -> Мост 2043 км (separate ИССО!) -> 2044 км (continuation Перегон!)
    const haulRoute = appendSegmentsToGroups(
      [],
      [
        ...parseDictationToSegments('Перегон Сиверская — Строганово. 2042 км пикет 8 пополнить плечо', DEFAULT_RAILWAY_RULES, true),
        ...parseDictationToSegments('Мост 2043 км подмыв опоры, крышка шкафа не закрыта', DEFAULT_RAILWAY_RULES, true),
        ...parseDictationToSegments('2044 км пикет 2 просадка 16', DEFAULT_RAILWAY_RULES, true),
      ],
      3000
    ).groups;
    expect(haulRoute.map((g) => g.objectName)).toEqual([
      'Перегон Сиверская — Строганово',
      'Мост 2043 км',
      'Перегон Сиверская — Строганово',
    ]);
    expect(haulRoute[1].objectType).toBe('isso');
    expect(detectRemarkSeverity(haulRoute[1].remarks[0].text)).toBe('normal'); // крышка шкафа не закрыта != closure!
    expect(haulRoute[2].remarks[0].text).toBe('2044 км ПК2 просадка 16 мм');

    // 4. Dative track header + coordinates + breakdown line
    const dativeSegs = parseDictationToSegments(
      'по второму главному пути 124 км пикет пять просадка 18, размыв земляного полотна',
      DEFAULT_RAILWAY_RULES,
      true
    );
    expect(dativeSegs[0].objectName).toBe('2-й главный путь');
    expect(dativeSegs[0].objectType).toBe('track');
    expect(dativeSegs[0].remarkText).toBe('124 км ПК5 — просадка 18 мм, размыв земляного полотна');

    // 5. Two-word station + composite "142 км ПК3 стрелка 4"
    const stSegs = parseDictationToSegments(
      'станция Белая Калитва на 142 км пикет 3 стрелка 4 износ остряка 6',
      DEFAULT_RAILWAY_RULES,
      true
    );
    expect(stSegs[0].objectName).toBe('Станция Белая Калитва');
    expect(stSegs[1].objectName).toBe('Стрелочный перевод №4 (142 км ПК3)');
    expect(stSegs[1].remarkText).toBe('Износ остряка 6 мм');

    // 6. Object breakdown line formatting
    const summary = computeNoteSummary([...afterSide, ...haulRoute]);
    expect(formatObjectBreakdownLine(summary)).toBe(
      'По объектам: стрелочные переводы — 2, путь — 2, ИССО — 1'
    );

    // 7. Negated restriction/closure guards
    expect(detectRemarkSeverity('Ограничение снято, без ограничения скорости')).toBe('normal');
    expect(detectRemarkSeverity('Закрытый переезд, закрыть наряд')).toBe('normal');
  });

  it('v2.5: standalone "далее"/"дальше", reverse ordinal turnouts/tracks, and pause-marker object switching', () => {
    // 1. Standalone "далее" and "дальше" split remarks cleanly
    const rawCmd =
      'Стрелка 2 стекло на рельса просадка 8 далее уширение 1532 дальше перекос 10';
    const { groups: gCmd } = appendSegmentsToGroups(
      [],
      parseDictationToSegments(rawCmd, DEFAULT_RAILWAY_RULES, true),
      1000
    );
    expect(gCmd).toHaveLength(1);
    expect(gCmd[0].objectName).toBe('Стрелочный перевод №2');
    expect(gCmd[0].remarks.map((r) => r.text)).toEqual([
      'В стыке рамного рельса просадка 8 мм',
      'Уширение 1532 мм',
      'Перекос 10 мм',
    ]);

    // 2. Guards: "и так далее" and "далее по перегону" must NOT split!
    const safe1 = parseDictationToSegments(
      'Отсутствуют болты, шайбы и так далее',
      DEFAULT_RAILWAY_RULES,
      true
    );
    expect(safe1).toHaveLength(1);
    expect(safe1[0].remarkText).toBe('Отсутствуют болты, шайбы и так далее');

    const safe2 = parseDictationToSegments(
      'Просадка 10 мм дальше по перегону выплеск',
      DEFAULT_RAILWAY_RULES,
      true
    );
    expect(safe2).toHaveLength(1);

    // 3. Reverse ordinal turnouts & tracks + count guard ("две стрелки")
    const revRaw =
      'на четвёртой стрелке встык у равного рельса просадка далее по третьему пути перекос 12';
    const { groups: gRev } = appendSegmentsToGroups(
      [],
      parseDictationToSegments(revRaw, DEFAULT_RAILWAY_RULES, true),
      2000
    );
    expect(gRev.map((g) => g.objectName)).toEqual(['Стрелочный перевод №4', 'Путь №3']);
    expect(gRev[0].remarks[0].text).toBe('В стыке рамного рельса просадка');
    expect(gRev[1].remarks[0].text).toBe('Перекос 12 мм');

    const rev2 = parseDictationToSegments(
      'на втором стрелочном переводе ослаблены болты',
      DEFAULT_RAILWAY_RULES,
      true
    );
    expect(rev2[0].objectName).toBe('Стрелочный перевод №2');
    expect(rev2[0].remarkText).toBe('Ослаблены болты');

    // Plural count guard: "две стрелки" MUST NOT create Стрелочный перевод №2
    const countGuard = parseDictationToSegments(
      'осмотрены две стрелки без замечаний',
      DEFAULT_RAILWAY_RULES,
      true
    );
    expect(countGuard[0].objectName).toBeNull();

    // 4. Short pause (3s): switches to new object 100%, while keeping a single split measurement intact!
    const switchAfterPause = parseDictationToSegments(
      `Стрелка 2 просадка 8 ${PAUSE_BOUNDARY_MARKER} четвёртая стрелка уширение 1532`,
      DEFAULT_RAILWAY_RULES,
      true
    );
    const { groups: gPause } = appendSegmentsToGroups([], switchAfterPause, 3000);
    expect(gPause.map((g) => g.objectName)).toEqual([
      'Стрелочный перевод №2',
      'Стрелочный перевод №4',
    ]);
    expect(gPause[0].remarks[0].text).toBe('Просадка 8 мм');
    expect(gPause[1].remarks[0].text).toBe('Уширение 1532 мм');

    // Short pause mid-remark (reading ПШ gauge): merges seamlessly with NO ugly period!
    const gaugePause = parseDictationToSegments(
      `Стрелка 2 в стыке рамного рельса просадка ${PAUSE_BOUNDARY_MARKER} восемь миллиметров`,
      DEFAULT_RAILWAY_RULES,
      true
    );
    expect(gaugePause).toHaveLength(1);
    expect(gaugePause[0].objectName).toBe('Стрелочный перевод №2');
    expect(gaugePause[0].remarkText).toBe('В стыке рамного рельса просадка 8 мм');

    // Regression v2.6.1: pause marker immediately before "далее"/"дальше"/"новый объект" MUST NEVER leak @@REMARK@@ or @@OBJECT@@!
    const pauseBeforeCmd = parseDictationToSegments(
      `Стрелка 2 просадка 8 ${PAUSE_BOUNDARY_MARKER} далее боковой износ остряков пять ${PAUSE_BOUNDARY_MARKER} дальше провисы шпал`,
      DEFAULT_RAILWAY_RULES,
      true
    );
    const { groups: gNoLeak } = appendSegmentsToGroups([], pauseBeforeCmd, 4000);
    expect(gNoLeak).toHaveLength(1);
    expect(gNoLeak[0].objectName).toBe('Стрелочный перевод №2');
    expect(gNoLeak[0].remarks.map((r) => r.text)).toEqual([
      'Просадка 8 мм',
      'Боковой износ остряков 5 мм',
      'Провисы шпал',
    ]);
    for (const r of gNoLeak[0].remarks) {
      expect(r.text).not.toContain('@@');
      expect(r.text).not.toContain('REMARK');
      expect(r.text).not.toContain('OBJECT');
    }
  });

  it('v2.8 expert audit: punctuation after commands, non-greedy station/bridge names, decimals, and trailing clause guards', () => {
    // 1. Comma/colon/period after Далее / Новый объект MUST still extract the next object cleanly!
    const punctCmd = parseDictationToSegments(
      'Стрелка 2 просадка 8. Далее, стрелка 4 уширение 1532. Новый объект: Путь 3 перекос 12',
      DEFAULT_RAILWAY_RULES,
      true
    );
    const { groups: gPunct } = appendSegmentsToGroups([], punctCmd, 1000);
    expect(gPunct.map((g) => g.objectName)).toEqual([
      'Стрелочный перевод №2',
      'Стрелочный перевод №4',
      'Путь №3',
    ]);

    // 2. Non-greedy 1-word Station & Bridge names + 2-word Перегон
    const st = parseDictationToSegments('Станция Сиверская просадка 10', DEFAULT_RAILWAY_RULES, true);
    expect(st[0].objectName).toBe('Станция Сиверская');
    expect(st[0].remarkText).toBe('Просадка 10 мм');

    const br = parseDictationToSegments('Мост через Оредеж подмыв опоры', DEFAULT_RAILWAY_RULES, true);
    expect(br[0].objectName).toBe('Мост через Оредеж');
    expect(br[0].remarkText).toBe('Подмыв опоры');

    // 3. Spoken decimal "два запятая пять" MUST NOT split on comma
    const dec = parseDictationToSegments(
      'Стрелка 5 понижение остряка два запятая пять миллиметра',
      DEFAULT_RAILWAY_RULES,
      true
    );
    expect(dec[0].remarkText).toBe('Понижение остряка 2,5 мм');

    // 4. Trailing prepositional clause must NOT create empty orphan group, and "ограничение 40 километров в час" stays clean
    const trailing = parseDictationToSegments(
      'Ограничение скорости 40 километров в час по 2-му главному пути',
      DEFAULT_RAILWAY_RULES,
      true
    );
    expect(trailing).toHaveLength(1);
    expect(trailing[0].remarkText).toBe('Ограничение скорости 40 км/ч по 2-му главному пути');

    // 5. Dangling "и далее" / "а дальше" + noun "виден след" + "на 10 м дальше"
    const conj = parseDictationToSegments(
      'Стрелка 2 ослаблены болты и далее просадка 8, а дальше перекос 10',
      DEFAULT_RAILWAY_RULES,
      true
    );
    const { groups: gConj } = appendSegmentsToGroups([], conj, 2000);
    expect(gConj[0].remarks.map((r) => r.text)).toEqual([
      'Ослаблены болты',
      'Просадка 8 мм',
      'Перекос 10 мм',
    ]);

    const nounSled = parseDictationToSegments('На остряке виден след', DEFAULT_RAILWAY_RULES, true);
    expect(nounSled[0].remarkText).toBe('На остряке виден след');
  });

  it('v3.0 railway expert field audit: БДП closures/restrictions, crossings breakdown, reverse coords, ИССО, and defect codes', () => {
    // 1. False closure guard ("стыковой зазор закрыт", "водоотвод закрыт льдом") vs true closures
    expect(detectRemarkSeverity('Выплеск в стыке и стыковой зазор закрыт')).toBe('normal');
    expect(detectRemarkSeverity('Водоотвод закрыт льдом')).toBe('normal');
    expect(detectRemarkSeverity('Закрытый переезд, закрыть шлагбаум')).toBe('normal');
    expect(detectRemarkSeverity('На переезде выплеск, путь закрыт для движения поездов')).toBe('closure');
    expect(detectRemarkSeverity('На переезде закрыть движение по 1-му пути')).toBe('closure');
    expect(detectRemarkSeverity('Запрещается эксплуатация стрелочного перевода')).toBe('closure');
    expect(detectRemarkSeverity('Излом правого рамного рельса, запись в ДУ-46 о закрытии пути')).toBe('closure');
    expect(detectRemarkSeverity('Лопнула плеть, угроза выброса пути')).toBe('closure');
    expect(detectRemarkSeverity('Разрыв уравнительного стыка')).toBe('closure');

    // 2. Speed restrictions in all cases + 4th degree + clause-local negation + installed speed guard
    expect(detectRemarkSeverity('Пропуск поездов с ограничением скорости 25 км/ч')).toBe('restriction');
    expect(detectRemarkSeverity('Запись в ДУ-46 об ограничении')).toBe('restriction');
    expect(detectRemarkSeverity('Снижение скорости движения до 40 км/ч')).toBe('restriction');
    expect(detectRemarkSeverity('Выдать 40 км/ч')).toBe('restriction');
    expect(detectRemarkSeverity('Следовать со скоростью не более 15 км/ч')).toBe('restriction');
    expect(detectRemarkSeverity('Уширение 1546 мм, 4 степень')).toBe('restriction');
    expect(detectRemarkSeverity('Ранее выданное ограничение снято, выдано ограничение 25 км/ч')).toBe('restriction');
    expect(detectRemarkSeverity('Ослаблены болты при установленной скорости 80 км/ч')).toBe('normal');

    // 3. Reverse coordinate order ("105 км 3 пикет 2 звено") AND forward ("68 км пикет 3 звено 2")
    const revCoords = parseDictationToSegments(
      'Перегон Сиверская Строганово 105 км 3 пикет 2 звено ослабление стыковых болтов',
      DEFAULT_RAILWAY_RULES,
      true
    );
    const { groups: gRevCoords } = appendSegmentsToGroups([], revCoords, 1000);
    expect(gRevCoords[0].remarks[0].text).toContain('105 км ПК3 зв2');
    const fwdCoords = parseDictationToSegments(
      'Перегон Сиверская Строганово 68 километр пикет 3 звено 2 пученый горб 22',
      DEFAULT_RAILWAY_RULES,
      true
    );
    const { groups: gFwdCoords } = appendSegmentsToGroups([], fwdCoords, 1000);
    expect(gFwdCoords[0].remarks[0].text).toContain('68 км ПК3 зв2 пучинный горб 22 мм');

    // 4. Composite "км ПК + путь", fractional turnout 1/3, тупик, сортировочный/вытяжной, ИССО & Переезд separate breakdown
    const compTrack = parseDictationToSegments(
      'на сто сорок втором километре пикет 5 по второму главному пути выпуск в стыку просадка 18 выдать 40 километров в час',
      DEFAULT_RAILWAY_RULES,
      true
    );
    expect(compTrack).toHaveLength(1);
    expect(compTrack[0].objectName).toBe('2-й главный путь');
    expect(compTrack[0].remarkText).toBe('142 км ПК5 — выплеск в стыке просадка 18 мм выдать 40 км/ч');

    const fracSwitch = parseDictationToSegments(
      'стрелочный перевод 1/3, вертикальный износ правого остряка 6 миллиметров',
      DEFAULT_RAILWAY_RULES,
      true
    );
    expect(fracSwitch[0].objectName).toBe('Стрелочный перевод №1/3');

    const tupikAndSort = parseDictationToSegments(
      'тупик номер 3 нет бруса упора. По пятому сортировочному пути скрепление арс ослаблены клеймовые и заплатные болты 6 штук',
      DEFAULT_RAILWAY_RULES,
      true
    );
    const { groups: gTracks } = appendSegmentsToGroups([], tupikAndSort, 1000);
    expect(gTracks.map((g) => g.objectName)).toEqual(['Тупик №3', '5-й сортировочный путь']);
    expect(gTracks[1].remarks[0].text).toContain('Скрепление АРС ослаблены клеммные и закладные болты');

    // 5. Crossings are counted separately from ИССО, and empty remarks are excluded from totalRemarks
    const issoAndCross = parseDictationToSegments(
      'На 72 км ПК3 мост подмыв конуса насыпи, на 74 км ПК1 переезд погнута планка габарита',
      DEFAULT_RAILWAY_RULES,
      true
    );
    const { groups: gMix } = appendSegmentsToGroups([], issoAndCross, 1000);
    gMix[0].remarks.push({ id: 'empty-1', text: '   ', createdAt: 1000 });
    const sumMix = computeNoteSummary(gMix);
    expect(sumMix.totalRemarks).toBe(2);
    expect(sumMix.objectBreakdown.isso).toBe(1);
    expect(sumMix.objectBreakdown.crossings).toBe(1);
    expect(formatObjectBreakdownLine(sumMix)).toBe('По объектам: переезды — 1, ИССО — 1');

    // 6. Defect codes НТД/ЦП + valid words ("буксование") + ПДИ + ЖБР-65ПШ + ordinals on опоры/пролёты
    const defects = parseDictationToSegments(
      '72 км ПК8 ОДР код двадцать один точка один, дэ эр код 53 точка 1, буксование, раслоение код 30 в точка 2, проверить рдм 2 и записать в пу 27',
      DEFAULT_RAILWAY_RULES,
      true
    );
    expect(defects[0].remarkText).toContain('код 21.1');
    expect(defects[0].remarkText).toContain('ДР код 53.1');
    expect(defects[0].remarkText).toContain('буксование');
    expect(defects[0].remarkText).toContain('расслоение код 30В.2');
    expect(defects[0].remarkText).toContain('РДМ-2');
    expect(defects[0].remarkText).toContain('ПУ-27');

    const issoFull = parseDictationToSegments(
      'Мост на 143 км ПК4 плюс 25 подмыв второй опоры, течь в деф шве, осмотр провёл пэ дэ и Иванов',
      DEFAULT_RAILWAY_RULES,
      true
    );
    expect(issoFull[0].objectName).toBe('Мост 143 км ПК4+25');
    expect(issoFull[0].remarkText).toContain('Подмыв 2-й опоры');
    expect(issoFull[0].remarkText).toContain('течь в деформационном шве');
    expect(issoFull[0].remarkText).toContain('ПДИ Иванов');
  });

  it('v3.1 real iPhone Safari field screenshot & space-invariant phonetic phrase prediction', () => {
    // 1. Exact iPhone ASR screenshot line 1: "Ссыку рамного рельса просадка"
    const s1 = parseDictationToSegments('Стрелка 2 Ссыку рамного рельса просадка', DEFAULT_RAILWAY_RULES, true);
    expect(s1[0].objectName).toBe('Стрелочный перевод №2');
    expect(s1[0].remarkText).toBe('В стыке рамного рельса просадка');

    // 2. Exact iPhone ASR screenshot line 6: "Высоты курам нова рельса Убрать Мусор и установить шпалы по pure"
    const s6 = parseDictationToSegments(
      'Стрелка 10 Высоты курам нова рельса Убрать Мусор и установить шпалы по pure',
      DEFAULT_RAILWAY_RULES,
      true
    );
    expect(s6[0].objectName).toBe('Стрелочный перевод №10');
    expect(s6[0].remarkText).toBe('В стыке рамного рельса убрать мусор и установить шпалы по эпюре');

    // 3. Unseen space-shifted phonetic variants predicted automatically by Layer 2.7!
    const unseen1 = parseDictationToSegments(
      'Стрелка 4 выстыку рамного рельса перекос 10',
      DEFAULT_RAILWAY_RULES,
      true
    );
    expect(unseen1[0].remarkText).toBe('В стыке рамного рельса перекос 10 мм');

    const unseen2 = parseDictationToSegments(
      'Стрелка 6 высоты курамного рельса выплеск',
      DEFAULT_RAILWAY_RULES,
      true
    );
    expect(unseen2[0].remarkText).toBe('В стыке рамного рельса выплеск');

    // 4. Exact iPhone ASR screenshot line 5: "2-ю главный путь Две 20-й километр ПК3 Уст из пяти негодным деревянных шпал"
    const s5 = parseDictationToSegments(
      '2-ю главный путь Две 20-й километр ПК3 Уст из пяти негодным деревянных шпал',
      DEFAULT_RAILWAY_RULES,
      true
    );
    expect(s5[0].objectName).toBe('2-й главный путь');
    expect(s5[0].remarkText).toBe('220 км ПК3 — куст из 5 негодных деревянных шпал');

    // 5. Exact iPhone ASR screenshot lines 3 & 4: mid-sentence stray capitalization cleaned, valid phrases untouched
    const s3 = parseDictationToSegments(
      'Стрелка 2 В корне левого остряка оборван основной Соединитель приварной',
      DEFAULT_RAILWAY_RULES,
      true
    );
    expect(s3[0].remarkText).toBe('В корне левого остряка оборван основной соединитель приварной');

    const s4 = parseDictationToSegments(
      'Стрелка 2 В середине переводной кривой ширина колеи 1540 мм Уровень 18 мм правый',
      DEFAULT_RAILWAY_RULES,
      true
    );
    expect(s4[0].remarkText).toBe('В середине переводной кривой ширина колеи 1540 мм уровень 18 мм правый');

    // 6. Real iPhone test round 2 (v3.1.1): "С топу нова рельса", "боковое износ", "Корни левого остряка",
    //    "Кусты с трёх негодных брусьев длиной 05:05 метра", and "Главный путь 2020-й километр ПК3"
    const r1 = parseDictationToSegments(
      'Стрелка 2 С топу нова рельса Смещение прокладок под подкладками КБ',
      DEFAULT_RAILWAY_RULES,
      true
    );
    expect(r1[0].remarkText).toBe('В стыке рамного рельса смещение прокладок под подкладками КБ');

    const r3 = parseDictationToSegments(
      'Стрелка 2 В острие остряков боковое износ рамного рельса 6',
      DEFAULT_RAILWAY_RULES,
      true
    );
    expect(r3[0].remarkText).toBe('В острие остряков боковой износ рамного рельса 6 мм');

    const r4 = parseDictationToSegments(
      'Стрелка 2 Корни левого остряка заменить и приварить основную рельсовый стыкового соединитель',
      DEFAULT_RAILWAY_RULES,
      true
    );
    expect(r4[0].remarkText).toBe(
      'В корне левого остряка заменить и приварить основной рельсовый стыковой соединитель'
    );

    const r7 = parseDictationToSegments(
      'Стрелка 2 За хвостом крестовины Кусты с трёх негодных брусьев длиной 05:05 метра',
      DEFAULT_RAILWAY_RULES,
      true
    );
    expect(r7[0].remarkText).toBe(
      'За хвостом крестовины куст из 3 негодных брусьев длиной 5,05 м'
    );

    const r8 = parseDictationToSegments(
      'Главный путь 2020-й километр ПК3 куст из 3 негодных деревянных шпал',
      DEFAULT_RAILWAY_RULES,
      true
    );
    expect(r8[0].objectName).toBe('Главный путь, 2020 км ПК3');
    expect(r8[0].remarkText).toBe('Куст из 3 негодных деревянных шпал');
  });

  it('v3.4.1 real iPhone offline-keyboard field test: no-comma object splits + iOS mishearings + adj-noun counts', () => {
    // 1. "7 м по ПВ" -> "7 мм по ПШВ"
    const t1 = parseDictationToSegments(
      'Стрелочный перевод №14 Боковой износ в острие правого рамного рельса 7 м по ПВ',
      DEFAULT_RAILWAY_RULES,
      true
    );
    expect(t1[0].objectName).toBe('Стрелочный перевод №14');
    expect(t1[0].remarkText).toBe('Боковой износ в острие правого рамного рельса 7 мм по ПШВ');

    // 2. No-comma mid-stream switch split + "по строке" -> "по острожке" + "в корневым креплений" -> "в корневом креплении"
    const t2 = parseDictationToSegments(
      'Стрелочный перевод №6 Неприлегание левого остряка по строке 3 мм к подушкам башмаков стрелочный перевод №12 ослаблены болты в корневым креплений заменить корневой вкладыш и шплинты на серьгах',
      DEFAULT_RAILWAY_RULES,
      true
    );
    expect(t2.length).toBe(2);
    expect(t2[0].objectName).toBe('Стрелочный перевод №6');
    expect(t2[0].remarkText).toBe('Неприлегание левого остряка по острожке 3 мм к подушкам башмаков');
    expect(t2[1].objectName).toBe('Стрелочный перевод №12');
    expect(t2[1].remarkText).toBe(
      'Ослаблены болты в корневом креплении заменить корневой вкладыш и шплинты на серьгах'
    );

    // 3. Long continuous iPhone stream: splits СП №8 -> СП №3 (auto-segmented into 5 clean items!) -> 220 км ПК8
    const t3 = parseDictationToSegments(
      'Стрелочный перевод №8 Проверить лапки удержки ими жест стрелковую тягу потянуть рабочую тягу стрелочный перевод №3 пример попы SV 1472 мм шарика 148 мм жлоба в в горле крестовины 46 заменить три переводные брусья на переводной привой сбитая ординаты за крестовины кривой рихтовка отбивка 220 км ПК8 затыки КБС с НКД 2 мм',
      DEFAULT_RAILWAY_RULES,
      true
    );
    const t3Groups = appendSegmentsToGroups([], t3).groups;
    expect(t3Groups.length).toBe(3);
    expect(t3Groups[0].objectName).toBe('Стрелочный перевод №8');
    expect(t3Groups[0].remarks[0].text).toBe(
      'Проверить лапки удержки и межостряковую тягу подтянуть рабочую тягу'
    );
    expect(t3Groups[1].objectName).toBe('Стрелочный перевод №3');
    expect(t3Groups[1].remarks.length).toBe(5);
    expect(t3Groups[1].remarks[0].text).toContain('Промер по ПШВ 1472 мм');
    expect(t3Groups[1].remarks[1].text).toContain('Шаг остряка 148 мм');
    expect(t3Groups[1].remarks[2].text).toContain('Жёлоба в горле крестовины');
    expect(t3Groups[1].remarks[2].text).not.toContain('в в горле');
    expect(t3Groups[1].remarks[3].text).toContain('Заменить 3 переводных бруса на переводной кривой');
    expect(t3Groups[1].remarks[4].text).toContain('Сбиты ординаты');
    expect(t3Groups[1].remarks[4].text).toContain('в закрестовинной кривой рихтовка и подбивка');
    expect(t3Groups[2].objectName).toBe('220 км ПК8');
    expect(t3Groups[2].remarks[0].text).toBe('В изостыке КБС накат 2 мм');

    // 4. Track stream: "растянуты стыкового зазор", "ЖБ 65 Щ", "крем на закладные болты", "под рисовые", "на скрепления ARS четыре", "два монорегулятора"
    const t4 = parseDictationToSegments(
      '1-й главный путь В уравнительном пролёте растянуты стыкового зазор 24 мм скрепление ЖБ 65 Щ протянуть крем на закладные болты заменить под рисовые прокладки на скрепления ARS четыре заменить два монорегулятора',
      DEFAULT_RAILWAY_RULES,
      true
    );
    const t4Groups = appendSegmentsToGroups([], t4).groups;
    expect(t4Groups.length).toBe(1);
    expect(t4Groups[0].objectName).toBe('1-й главный путь');
    const t4Combined = t4Groups[0].remarks.map((r) => r.text).join(' ');
    expect(t4Combined.toLowerCase()).toContain('растянутый стыковой зазор 24 мм');
    expect(t4Combined).toContain('ЖБР-65Ш');
    expect(t4Combined.toLowerCase()).toContain('протянуть клеммные и закладные болты');
    expect(t4Combined.toLowerCase()).toContain('заменить подрельсовые прокладки');
    expect(t4Combined.toLowerCase()).toContain('на скреплении арс-4 заменить 2 монорегулятора');
  });

  it('v4.0.0: БДП severity repair, full 70-word iPhone stream auto-segmentation, VETO guards, activeTrackName & same-km picket grouping', () => {
    // 1. Repaired БДП severity + false-closure guards
    expect(detectRemarkSeverity('Запретить движение по 2 пути до устранения')).toBe('closure');
    expect(detectRemarkSeverity('Излом накладки в стыке 142 км ПК3')).toBe('closure');
    expect(detectRemarkSeverity('Излом рабочей тяги на стрелке 4')).toBe('closure');
    expect(detectRemarkSeverity('Разъединение остряков, запись в ДУ-46')).toBe('closure');
    expect(detectRemarkSeverity('Выдать предупреждение 25 км/ч по ДУ-61')).toBe('restriction');
    expect(detectRemarkSeverity('Ограничить до 25 км/ч')).toBe('restriction');
    expect(detectRemarkSeverity('Замечание не закрыто с прошлой недели')).toBe('normal');
    expect(detectRemarkSeverity('Дефект не закрыт в книге ПУ-28')).toBe('normal');
    expect(detectRemarkSeverity('Закрыть перегон на плановое окно')).toBe('normal');

    // 2. Full real 70-word iPhone test stream (Latin WSOY/SV, connector cluster, тарельчатые шайбы, no-comma СП №18)
    const realStream = parseDictationToSegments(
      'Стрелочный перевод №3 выкрашивание металла WSOY сердечники крестовины пример попы SV 1472 мм понижение правого остряка против рамного рельса 2,5 мм шарика 148 мм шире контррельса жлоба в в горле крестовины 46 заменить три переводные брусья на переводной привой стрелка 18 сбитая ординаты за крестовины кривой рихтовка отбивка 220 км ПК8 а брюле рисового стыкового приборного и электротяга воссоединить затыки КБС с НКД 2 мм заменить торцевую прокладку и четыре тача четыре шайбы',
      DEFAULT_RAILWAY_RULES,
      true
    );
    const realGroups = appendSegmentsToGroups([], realStream).groups;
    const sp3 = realGroups.find((g) => g.objectName === 'Стрелочный перевод №3');
    const sp18 = realGroups.find((g) => g.objectName === 'Стрелочный перевод №18');
    const km220 = realGroups.find((g) => g.objectName === '220 км ПК8');
    expect(sp3).toBeTruthy();
    expect(sp18).toBeTruthy();
    expect(km220).toBeTruthy();
    expect(sp3!.remarks.length).toBeGreaterThanOrEqual(5);
    expect(sp18!.remarks.length).toBeGreaterThanOrEqual(1);
    expect(km220!.remarks.length).toBeGreaterThanOrEqual(2);

    const sp3All = sp3!.remarks.map((r) => r.text).join(' | ');
    expect(sp3All.toLowerCase()).toContain('выкрашивание металла в усовике и сердечнике крестовины');
    expect(sp3All).toContain('ПШВ 1472 мм');
    expect(sp3All.toLowerCase()).toContain('понижение правого остряка против рамного рельса 2,5 мм');
    expect(sp3All.toLowerCase()).toContain('шаг остряка 148 мм');
    expect(sp3All.toLowerCase()).toContain('ширина контррельсового жёлоба в горле крестовины 46 мм');
    expect(sp3All.toLowerCase()).toContain('заменить 3 переводных бруса на переводной кривой');

    const sp18All = sp18!.remarks.map((r) => r.text).join(' | ');
    expect(sp18All.toLowerCase()).toContain('сбиты ординаты');
    expect(sp18All.toLowerCase()).toContain('закрестовинной кривой рихтовка и подбивка');

    const km220All = km220!.remarks.map((r) => r.text).join(' | ');
    expect(km220All.toLowerCase()).toContain('обрыв рельсового стыкового приварного и электротягового соединителя');
    expect(km220All).toContain('КБС');
    expect(km220All.toLowerCase()).toContain('накат 2 мм');
    expect(km220All.toLowerCase()).toContain('4 тарельчатые шайбы');

    // 3. Period segmentation + VETO guards (must NOT split "Там же", БДП directives, paired geometry, or "и")
    const withVeto = parseDictationToSegments(
      'Стрелка 5. Ширина колеи 1540 мм. Уровень +20 мм. Там же выплеск на 3 шпалах. Ограничение скорости 40 км/ч. Понижение остряка 2,5 мм. Заменить 4 болта.',
      DEFAULT_RAILWAY_RULES,
      true
    );
    expect(withVeto.length).toBe(3);
    expect(withVeto[0].remarkText).toContain('Ширина колеи 1540 мм, уровень +20 мм');
    expect(withVeto[0].remarkText).toContain('Там же выплеск на 3 шпалах');
    expect(withVeto[0].remarkText).toContain('Ограничение скорости 40 км/ч');
    expect(withVeto[1].remarkText).toContain('Понижение остряка 2,5 мм');
    expect(withVeto[2].remarkText).toContain('Заменить 4 болта');

    // 4a. Track section keeps km/PK lines grouped under the active track without fragmenting
    const gTrack = appendSegmentsToGroups(
      [],
      parseDictationToSegments(
        '1-й главный путь 142 км ПК3 просадка 18 мм далее 142 км ПК5 выплеск на 4 шпалах',
        DEFAULT_RAILWAY_RULES,
        true
      )
    ).groups;
    expect(gTrack.length).toBe(1);
    expect(gTrack[0].objectName).toBe('1-й главный путь');
    expect(gTrack[0].remarks.length).toBe(2);

    // 4b. Consecutive standalone pickets on the same km collapse into a single "142 км" group
    const gKm = appendSegmentsToGroups(
      [],
      parseDictationToSegments(
        '142 км ПК3 просадка 18 мм далее 142 км ПК5 выплеск на 4 шпалах',
        DEFAULT_RAILWAY_RULES,
        true
      )
    ).groups;
    expect(gKm.length).toBe(1);
    expect(gKm[0].objectName).toBe('142 км');
    expect(gKm[0].remarks.length).toBe(2);
    expect(gKm[0].remarks[0].text).toContain('ПК3 —');
    expect(gKm[0].remarks[1].text).toContain('ПК5 —');
  });

  it('v4.0.1 real 33-item iPhone act: Latin IKE/Covey/Streaker, KБС на КД, ОТР->ОДР, карельского, аккорда, переезд, труба ПК9 & no-№ СП switches', () => {
    // 1. 220 км ПК8: электро тягового + за стыке КБС на КД 2 мм + два монорегулятора
    const s1 = parseDictationToSegments(
      '220 км ПК8 Обрыв рельсового стыкового приварного электро тягового соединителя за стыке КБС на КД 2 мм. Заменить торцевую прокладку и 4 тарельчатые шайбы там же. На скреплении АРС-4 заменить два монорегулятора',
      DEFAULT_RAILWAY_RULES,
      true
    );
    const g1 = appendSegmentsToGroups([], s1).groups;
    expect(g1[0].objectName).toBe('220 км ПК8');
    const g1Text = g1[0].remarks.map((r) => r.text).join(' | ');
    expect(g1Text).toContain('электротягового соединителя');
    expect(g1Text).toContain('В изостыке КБС накат 2 мм');
    expect(g1Text).toContain('заменить 2 монорегулятора');

    // 2. 105 км: IKE 3 зв2, 5 шпалы -> шпал, прописано 4 шпалах, балластный призма, с смятия, ОТР->ОДР + ПУ-2а ДУ-46, попы ша уширение кои 1536
    const s2 = parseDictationToSegments(
      '105 км IKE 3 зв2 куст из 5 негодных деревянных шпалы и нарушение эпюры шпал. В стыке рамного рельса выплеск балласта прописано 4 шпалах. Пополнить плечо балластный призма. По левой нити с смятия головки рельса и седловина в стыке. Выявлен ОТР код 30Г.1 записать в два а до 46. Попы ша уширение кои 1536 перекос 14 мм просадка 18 мм перешить колею и выправить путь',
      DEFAULT_RAILWAY_RULES,
      true
    );
    const g2 = appendSegmentsToGroups([], s2).groups;
    const g2Text = g2.flatMap((g) => g.remarks.map((r) => r.text)).join(' | ');
    expect(g2[0].objectName).toContain('ПК3');
    expect(g2[0].objectName).toContain('зв2');
    expect(g2Text).toContain('5 негодных деревянных шпал');
    expect(g2Text).toContain('провисы на 4 шпалах');
    expect(g2Text).toContain('плечо балластной призмы');
    expect(g2Text.toLowerCase()).toContain('по левой нити смятие головки рельса');
    expect(g2Text).toContain('Выявлен ОДР код 30Г.1 записать в ПУ-2а, ДУ-46');
    expect(detectRemarkSeverity('Выявлен ОДР код 30Г.1 записать в ПУ-2а, ДУ-46')).toBe('restriction');
    expect(g2Text.toLowerCase()).toContain('по пш уширение колеи 1536 мм');

    // 3. Мост 118 км -> Переезд -> Труба ПК9 (clean object splits + шкафной, подферменную площадку + РОЧ intact, резинокордового настила, заиливание оголовка, вырубить ДКР)
    const s3 = parseDictationToSegments(
      'Мост 118 км Устоя опоры 2 трещина шкаф ной стенки. Очистить подферменная площадка. РОЧ деформационный шов. На переезде очистить жёлоба из аккорда настила заменить отбойные брусья проверить УЗП. На трубе ПК9 устрани ли наливания головка и выруби ТКР',
      DEFAULT_RAILWAY_RULES,
      true
    );
    const g3 = appendSegmentsToGroups([], s3).groups;
    const bridge = g3.find((g) => g.objectName === 'Мост 118 км');
    const crossing = g3.find((g) => g.objectName === 'Переезд');
    const culvert = g3.find((g) => g.objectName === 'Труба ПК9');
    expect(bridge).toBeTruthy();
    expect(crossing).toBeTruthy();
    expect(culvert).toBeTruthy();
    const bridgeText = bridge!.remarks.map((r) => r.text).join(' | ');
    expect(bridgeText).toContain('Устой опоры 2 трещина шкафной стенки');
    expect(bridgeText).toContain('Очистить подферменную площадку');
    // "РОЧ деформационный шов" must NOT become an orphan standalone remark
    expect(bridge!.remarks.some((r) => r.text.trim() === 'РОЧ деформационный шов')).toBe(false);
    expect(crossing!.remarks[0].text.toLowerCase()).toContain('резинокордового настила');
    expect(culvert!.remarks[0].text).toContain('Устранить заиливание оголовка и вырубить ДКР');

    // 4. Turnout switches WITHOUT "№" & trailing "на стрелки 6" / "стрелочный перевод 3" + Latin Covey & Streaker + карельского + 2,5 мм или метра + под подбивка
    let groups = appendSegmentsToGroups(
      [],
      parseDictationToSegments(
        'Стрелочный перевод №14 Боковой в острие правого рамного рельса 7 мм на стрелки 6',
        DEFAULT_RAILWAY_RULES,
        true
      )
    ).groups;
    groups = appendSegmentsToGroups(
      groups,
      parseDictationToSegments(
        'Неприлегание левого остряка по стружке 3 мм. 3 мм к подушкам башмаков стрелочный перевод 12 ослабленный болты в корневом креплении',
        DEFAULT_RAILWAY_RULES,
        true
      )
    ).groups;
    groups = appendSegmentsToGroups(
      groups,
      parseDictationToSegments(
        'Стрелочный перевод №8 Проверить лапки удержки и мест Covey тягу. Подтянуть рабочую тягу стрелочный перевод 3',
        DEFAULT_RAILWAY_RULES,
        true
      )
    ).groups;
    groups = appendSegmentsToGroups(
      groups,
      parseDictationToSegments(
        'Пример по боковому направлению 1472 мм критическое расстояние. Понижение правого остряка против рамного рельса 2,5 мм или метра сечение 50 шаг Streaker 148 мм. Уширения карельского жёлоба в горле крестовины 46 мм. На переводной кривой стрелки 18 сбитый ординаты. В закрестовинной кривой рихтовка под подбивка требуется',
        DEFAULT_RAILWAY_RULES,
        true
      )
    ).groups;

    const sp14 = groups.find((g) => g.objectName === 'Стрелочный перевод №14');
    const sp6 = groups.find((g) => g.objectName === 'Стрелочный перевод №6');
    const sp12 = groups.find((g) => g.objectName === 'Стрелочный перевод №12');
    const sp8 = groups.find((g) => g.objectName === 'Стрелочный перевод №8');
    const sp3 = groups.find((g) => g.objectName === 'Стрелочный перевод №3');
    expect(sp14?.remarks[0].text).toBe('Боковой износ в острие правого рамного рельса 7 мм');
    expect(sp6?.remarks[0].text).toBe('Неприлегание левого остряка по острожке 3 мм к подушкам башмаков');
    expect(sp12?.remarks[0].text).toBe('Ослаблены болты в корневом креплении');
    expect(sp8?.remarks[0].text).toContain('межостряковую тягу');
    expect(sp8?.remarks.map((r) => r.text).join(' ')).not.toContain('стрелочный перевод 3');
    expect(sp3).toBeTruthy();
    const sp3Text = sp3!.remarks.map((r) => r.text).join(' | ');
    expect(sp3Text).toContain('Промер по боковому направлению 1472 мм');
    expect(sp3Text).toContain('2,5 мм в сечении 50 мм');
    expect(sp3Text).toContain('Шаг остряка 148 мм');
    expect(sp3Text).toContain('Уширение контррельсового жёлоба в горле крестовины 46 мм');
    expect(sp3Text).toContain('сбиты ординаты');
    expect(sp3Text).toContain('рихтовка и подбивка требуется');
  });

  it('v4.0.2 real Blocks 1-2 iPhone continuous stream: split after БДП directives + противо NOM, сергей, пул 28, ЖБИ 65 & от слоя', () => {
    const block1 = parseDictationToSegments(
      'Стрелочный перевод №1/3 В корне левого остряка излом накладки запретить движение на 4-й стрелке ослабление клеммных и закладных болтов на скреплении КБ-65 заменить две двух вековые шайбы и 3 путевых шурупа стрелочный перевод 7 в окрашивания остряка в противо NOM направлении глубиной 3,5 мм длиной 250 выдать предупреждение 40 км/ч по ДУ-61 на 10-м стрелочный переводе сухую скользун люфт в сергей рабочей тяги проверить зазор в корне остряка и чистит желоба в крестовине',
      DEFAULT_RAILWAY_RULES,
      true
    );
    const g1 = appendSegmentsToGroups([], block1).groups;
    expect(g1.map((g) => g.objectName)).toEqual([
      'Стрелочный перевод №1/3',
      'Стрелочный перевод №4',
      'Стрелочный перевод №7',
      'Стрелочный перевод №10',
    ]);
    expect(g1[0].remarks[0].text).toBe('В корне левого остряка излом накладки запретить движение');
    expect(detectRemarkSeverity(g1[0].remarks[0].text)).toBe('closure');
    expect(g1[1].remarks.map((r) => r.text).join(' ')).toContain('2 двухвитковые шайбы и 3 путевых шурупа');
    expect(detectRemarkSeverity(g1[1].remarks.map((r) => r.text).join(' '))).toBe('normal');
    expect(g1[2].remarks[0].text).toContain(
      'Выкрашивание остряка в противошёрстном направлении глубиной 3,5 мм длиной 250 мм выдать предупреждение 40 км/ч по ДУ-61'
    );
    expect(detectRemarkSeverity(g1[2].remarks[0].text)).toBe('restriction');
    expect(g1[3].remarks[0].text).toContain('Сухой скользун люфт в серьге рабочей тяги проверить зазор в корне остряка и очистить желоба в крестовине');
    expect(detectRemarkSeverity(g1[3].remarks[0].text)).toBe('normal');

    const block2 = parseDictationToSegments(
      '2-й главный путь 142 км ПК3 в уравнительном пролёте растянутый стыковой зазор 22 мм на скреплении ЖБИ 65 заменить 4 подрельсовые прокладки и 2 клеммы. 142 км ПК5 углы в плане просадка 24 мм четвёртой степени ограничение скорости 25 км/ч 142 км ПК8 от слоя наплавки на крестовине код дефекта 21 записать пул 28 замечания по прошлому обходу не закрыта',
      DEFAULT_RAILWAY_RULES,
      true
    );
    const g2 = appendSegmentsToGroups([], block2).groups;
    expect(g2.length).toBe(1);
    expect(g2[0].objectName).toBe('2-й главный путь');
    const pk3 = g2[0].remarks.find((r) => r.text.includes('142 км ПК3'));
    const pk5 = g2[0].remarks.find((r) => r.text.includes('142 км ПК5'));
    const pk8 = g2[0].remarks.find((r) => r.text.includes('142 км ПК8'));
    const g2All = g2[0].remarks.map((r) => r.text).join(' | ');
    expect(pk3?.text).toContain('растянутый стыковой зазор 22 мм');
    expect(g2All).toContain('На скреплении ЖБР-65 заменить 4 подрельсовые прокладки и 2 клеммы');
    expect(pk5?.text).toContain('4-й степени ограничение скорости 25 км/ч');
    expect(pk5?.text).not.toContain('142 км ПК8');
    expect(detectRemarkSeverity(pk5!.text)).toBe('restriction');
    expect(pk8?.text).toContain('отслоение наплавки на крестовине код дефекта 21 записать в ПУ-28 замечание по прошлому обходу не закрыто');
    expect(detectRemarkSeverity(pk8!.text)).toBe('normal');
  });
});
