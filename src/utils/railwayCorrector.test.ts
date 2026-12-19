import { describe, expect, it } from 'vitest';
import { DEFAULT_RAILWAY_RULES, DictionaryRule } from '../data/railwayDictionary';
import { applyRailwayCorrection } from './railwayCorrector';

describe('applyRailwayCorrection', () => {
  it('replaces ПШ and ПШВ without ПШ breaking ПШВ', () => {
    const res = applyRailwayCorrection(
      'замер по шаблону пэ ша и штангенциркулю пэ шэ вэ',
      DEFAULT_RAILWAY_RULES
    );
    expect(res.text).toBe('Замер по шаблону ПШ и штангенциркулю ПШВ');
  });

  it('normalizes kilometer, picket, and millimeter spoken numbers', () => {
    const res = applyRailwayCorrection(
      'сто сорок второй километр пикет третий просадка двенадцать миллиметров',
      DEFAULT_RAILWAY_RULES
    );
    expect(res.text).toBe('142 км ПК3 просадка 12 мм');
  });

  it('fixes railway terms like выплеск, остряк, контррельс, Р65, КБ-65, ПУ-28', () => {
    const res = applyRailwayCorrection(
      'выблеск в стыке эр 65 скрепление ка бэ 65 контр рельс и астряк записать в пу 28',
      DEFAULT_RAILWAY_RULES
    );
    expect(res.text).toBe(
      'Выплеск в стыке Р65 скрепление КБ-65 контррельс и остряк записать в ПУ-28'
    );
  });

  it('handles turnout numbers, frog grades, and +/- deviations', () => {
    const res = applyRailwayCorrection(
      'стрелка номер пять марка один к одиннадцати уширение плюс шесть миллиметров',
      DEFAULT_RAILWAY_RULES
    );
    expect(res.text).toBe('Стрелка №5 марка 1/11 уширение +6 мм');
  });

  it('prioritizes custom user rules over defaults', () => {
    const custom: DictionaryRule[] = [
      ...DEFAULT_RAILWAY_RULES,
      {
        id: 'custom-1',
        patterns: ['сиверский', 'сиверская'],
        replacement: 'ст. Сиверская',
        category: 'custom',
        enabled: true,
        isCustom: true,
      },
    ];
    const res = applyRailwayCorrection('осмотр сиверская пикет пять', custom);
    expect(res.text).toBe('Осмотр ст. Сиверская ПК5');
  });

  it('handles 4-digit km, gauge 1542 mm, picket ranges, ДКР, СПК, полочка остряка, острожка, куст из шпал from real inspection acts', () => {
    const r1 = applyRailwayCorrection(
      'две тысячи тридцать шестой километр пикет 8-10 вырубить дэ ка эр',
      DEFAULT_RAILWAY_RULES
    );
    expect(r1.text).toBe('2036 км ПК8-10 вырубить ДКР');

    const r2 = applyRailwayCorrection(
      'в спк за корнем остряка куст из пяти, шаблон тысяча пятьсот сорок два',
      DEFAULT_RAILWAY_RULES
    );
    expect(r2.text).toBe('В СПК за корнем остряка куст из 5, шаблон 1542 мм');

    const r3 = applyRailwayCorrection(
      'не прилегание правого остряка по осторожке до пяти миллиметров, установить сплинты на серьгах',
      DEFAULT_RAILWAY_RULES
    );
    expect(r3.text).toBe(
      'Неприлегание правого остряка по острожке до 5 мм, установить шплинты на серьгах'
    );

    const r4 = applyRailwayCorrection(
      'палочка левого остряка, провесы на четырёх шпалах и куст из одиннадцати шпал, сигнал эн 3',
      DEFAULT_RAILWAY_RULES
    );
    expect(r4.text).toBe(
      'Полочка левого остряка, провисы на 4 шпалах и куст из 11 шпал, сигнал Н-3'
    );
  });

  it('repairs real Whisper Small Russian case errors, phonetic typos, and ИССО terms', () => {
    expect(
      applyRailwayCorrection('рихтовка в контрельсе левом', DEFAULT_RAILWAY_RULES).text
    ).toBe('Рихтовка в контррельсе левом');

    expect(
      applyRailwayCorrection(
        'Становить шпалы по эпюре с такого равного реальса.',
        DEFAULT_RAILWAY_RULES
      ).text
    ).toBe('Установить шпалы по эпюре стыкового рамного рельса.');

    expect(
      applyRailwayCorrection(
        'кусты из 5-й негодных деревянных шпал, куста из 5 железобетонных швал',
        DEFAULT_RAILWAY_RULES
      ).text
    ).toBe('Куст из 5 негодных деревянных шпал, куст из 5 железобетонных шпал');

    expect(
      applyRailwayCorrection(
        'на мосту поврежден контр уголок, подферменик и шкапная стенка, аголовок трубы под мыв, записать в пу 30',
        DEFAULT_RAILWAY_RULES
      ).text
    ).toBe(
      'На мосту поврежден контруголок, подферменник и шкафная стенка, оголовок трубы подмыв, записать в ПУ-30'
    );

    expect(
      applyRailwayCorrection(
        'закрепите лапки у дедушки в крестовине, заменить гравер и моно регулятор',
        DEFAULT_RAILWAY_RULES
      ).text
    ).toBe('Закрепите лапки удержки в крестовине, заменить гровер и монорегулятор');
  });

  it('fixes v2.3 audit bugs: выплеск (no double к), охранный брус, стрелочный привод ШЧ, dative numbers, folk ASR terms & мм units', () => {
    expect(applyRailwayCorrection('выплеск на 4 шпалах, выплески в стыке', DEFAULT_RAILWAY_RULES).text).toBe(
      'Выплеск на 4 шпалах, выплески в стыке'
    );
    expect(applyRailwayCorrection('размыв земляного полотна, охранные бруса на мосту', DEFAULT_RAILWAY_RULES).text).toBe(
      'Размыв земляного полотна, охранный брус на мосту'
    );
    expect(applyRailwayCorrection('ослабление стрелочных приводов шч, записать в ду 46', DEFAULT_RAILWAY_RULES).text).toBe(
      'Ослабление стрелочных приводов ШЧ, записать в ДУ-46'
    );
    expect(applyRailwayCorrection('по второму главному пути просадка 18, недостаток баланса, нарушение и пюре', DEFAULT_RAILWAY_RULES).text).toBe(
      'По 2-му главному пути просадка 18 мм, недостаток балласта, нарушение эпюры'
    );
    expect(applyRailwayCorrection('промер 1472, условие или условик, австряк износ 6', DEFAULT_RAILWAY_RULES).text).toBe(
      'Промер 1472 мм, условие или усовик, остряк износ 6 мм'
    );
  });

  it('repairs v2.4 anchor collocations & unforeseen ASR mishearings without corrupting valid words', () => {
    // Exact real iPhone mishearing reported by user: "стака" -> "остряка", "по строжке" -> "по острожке"
    expect(
      applyRailwayCorrection(
        'износ стака 6, неприлегание правого стака по строжке, полочка левого астрака',
        DEFAULT_RAILWAY_RULES
      ).text
    ).toBe('Износ остряка 6 мм, неприлегание правого остряка по острожке, полочка левого остряка');

    // Unforeseen phonetic variants next to anchors ("корень стряга", "выкрашивание усика", "равного рельса", "контроль рельса")
    expect(
      applyRailwayCorrection(
        'корень стряга ослабли болты, выкрашивание усика, наплыв равного рельса, зазор контроль рельса',
        DEFAULT_RAILWAY_RULES
      ).text
    ).toBe('Корень остряка ослабли болты, выкрашивание усовика, наплыв рамного рельса, зазор контррельса');

    // Safety guard: valid words next to anchors MUST NOT be overwritten!
    expect(
      applyRailwayCorrection('износ накладки 4, трещина плиты, ослабление болтов опоры', DEFAULT_RAILWAY_RULES).text
    ).toBe('Износ накладки 4 мм, трещина плиты, ослабление болтов опоры');
  });

  it('repairs v2.5 folk ASR mishearings ("стекло на рельса", "встык у равного рельса") and reverse ordinal turnouts/tracks', () => {
    expect(
      applyRailwayCorrection('стекло на рельса просадка 8', DEFAULT_RAILWAY_RULES).text
    ).toBe('В стыке рамного рельса просадка 8 мм');

    expect(
      applyRailwayCorrection('встык у равного рельса просадка', DEFAULT_RAILWAY_RULES).text
    ).toBe('В стыке рамного рельса просадка');

    expect(
      applyRailwayCorrection('в стекле рамного рельса выплеск', DEFAULT_RAILWAY_RULES).text
    ).toBe('В стыке рамного рельса выплеск');

    // Guard: unrelated "стекло" without "рельс" stays untouched
    expect(
      applyRailwayCorrection('разбито стекло светофора', DEFAULT_RAILWAY_RULES).text
    ).toBe('Разбито стекло светофора');

    // Reverse ordinal turnouts & tracks
    expect(
      applyRailwayCorrection('на четвёртой стрелке, на втором стрелочном переводе, по третьему пути', DEFAULT_RAILWAY_RULES).text
    ).toBe('На 4-й стрелке, на 2-м стрелочном переводе, по 3-му пути');
  });
});
