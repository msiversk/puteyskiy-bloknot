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
      'Размыв земляного полотна, охранные брусья на мосту'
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

  it('repairs v2.6 switch tip, lateral/vertical wear, left/right frame rail (Variant A), and ПТЭ/ПУ-29 phrases with auto мм', () => {
    expect(
      applyRailwayCorrection('боковой снос в острие стака 6, вериткальный износ в левой раме 8', DEFAULT_RAILWAY_RULES).text
    ).toBe('Боковой износ в острие остряка 6 мм, вертикальный износ левого рамного рельса 8 мм');

    expect(
      applyRailwayCorrection('в австрии остряков быковой износ правой рамы 5', DEFAULT_RAILWAY_RULES).text
    ).toBe('В острие остряков боковой износ правого рамного рельса 5 мм');

    expect(
      applyRailwayCorrection('в правой раме просадка 12, в левой драме накат', DEFAULT_RAILWAY_RULES).text
    ).toBe('По правому рамному рельсу просадка 12 мм, по левому рамному рельсу накат');

    expect(
      applyRailwayCorrection(
        'понижение остряка против равного рельса в сечении 50 2,5, отставание остряка от рамного рельса 4',
        DEFAULT_RAILWAY_RULES
      ).text
    ).toBe(
      'Понижение остряка против рамного рельса в сечении 50 мм 2,5, отставание остряка от рамного рельса 4 мм'
    );

    expect(
      applyRailwayCorrection(
        'выкрашевание остряка в противо шерстном направлении глубиной 4 длиной 250, очистить жалобы в крестовине',
        DEFAULT_RAILWAY_RULES
      ).text
    ).toBe(
      'Выкрашивание остряка в противошёрстном направлении глубиной 4 мм длиной 250 мм, очистить желоба в крестовине'
    );

    expect(
      applyRailwayCorrection(
        'из остык на без стыковом пути, заменить двух ветковую шайбу и вкладиш, резино кордовые плиты',
        DEFAULT_RAILWAY_RULES
      ).text
    ).toBe(
      'Изостык на бесстыковом пути, заменить двухвитковую шайбу и вкладыш, резинокордовые плиты'
    );

    // v2.6.1: провисы шпал/брусьев, брусов -> брусьев, spoken numbers after боковой износ остряков / левой рамы
    expect(
      applyRailwayCorrection(
        'провесы переводных брусов, провес шпалы в стыке, провисы на четырёх брусьях',
        DEFAULT_RAILWAY_RULES
      ).text
    ).toBe('Провисы переводных брусьев, провис шпалы в стыке, провисы на 4 брусьях');

    expect(
      applyRailwayCorrection(
        'боковой износ стаков пять, вертикальный износ в левой раме восемь',
        DEFAULT_RAILWAY_RULES
      ).text
    ).toBe('Боковой износ остряков 5 мм, вертикальный износ левого рамного рельса 8 мм');
  });

  it('v2.7 full dictionary audit: unique IDs, no word-eating or false positives, and systematic ASR mishearings across all categories', () => {
    // 1. Every built-in dictionary rule ID must be unique
    const ids = DEFAULT_RAILWAY_RULES.map((r) => r.id);
    expect(new Set(ids).size).toBe(ids.length);

    // 2. No word-eating bugs & no false positives on normal phrases
    expect(
      applyRailwayCorrection(
        'скрепление кб, шаблон пеша, расширение колеи, пучиный горб, клеймы жбр',
        DEFAULT_RAILWAY_RULES
      ).text
    ).toBe('Скрепление КБ, шаблон ПШ, уширение колеи, пучинный горб, клеммы ЖБР');

    expect(
      applyRailwayCorrection(
        'уширение до 46 мм, просадка 30 в стыке, заиление трубы, подушки башмака',
        DEFAULT_RAILWAY_RULES
      ).text
    ).toBe('Уширение до 46 мм, просадка 30 мм в стыке, заиление трубы, подушки башмака');

    // 3. Safe contextual DУ-46 & defect codes 30В/30Г
    expect(
      applyRailwayCorrection('записать в до 46, дефект 30 в, код 30 г', DEFAULT_RAILWAY_RULES).text
    ).toBe('Записать в ДУ-46, дефект 30В, код 30Г');

    // 4. Systematic compound splits across all cases
    expect(
      applyRailwayCorrection(
        'очистить водо отводную канаву, заменить под рельсовые и на шпальные прокладки, клее болтового стыка, колесо сбрасывающего башмака',
        DEFAULT_RAILWAY_RULES
      ).text
    ).toBe(
      'Очистить водоотводную канаву, заменить подрельсовые и нашпальные прокладки, клееболтового стыка, колесосбрасывающего башмака'
    );

    expect(
      applyRailwayCorrection(
        'повреждение гидро изоляции, электро привода, шурупов дюбелей, контр уголка, меж остряковой тяги, уровнительного пролёта',
        DEFAULT_RAILWAY_RULES
      ).text
    ).toBe(
      'Повреждение гидроизоляции, электропривода, шурупов-дюбелей, контруголка, межостряковой тяги, уравнительного пролёта'
    );

    // 5. Folk/homophone ASR mishearings across turnouts, fasteners, roadbed & ИССО
    expect(
      applyRailwayCorrection(
        'заменить серговые болты, заплатные болты, клеймовые болты, карневой мостик, лапку у девушки',
        DEFAULT_RAILWAY_RULES
      ).text
    ).toBe(
      'Заменить серьговые болты, закладные болты, клеммные болты, корневой мостик, лапку удержки'
    );

    expect(
      applyRailwayCorrection(
        'координаты приводной кривой, условие крестовины, провисы спал, башмоки, ребарда, струбцына, гобарит, декаэр, трещина шкапной стенки',
        DEFAULT_RAILWAY_RULES
      ).text
    ).toBe(
      'Ординаты переводной кривой, усовик крестовины, провисы шпал, башмаки, реборда, струбцина, габарит, ДКР, трещина шкафной стенки'
    );
  });

  it('v2.8 3-expert audit: zero Layer 3/2.5/4 corruptions, spoken decimals, and field PCh mishearings', () => {
    // 1. Layer 3 oblique cases, fleeting vowels, double-нн & common words MUST NEVER be corrupted
    expect(
      applyRailwayCorrection(
        'устранение просадок земполотна, водоотвод, выкрашивания, уширения, неприлегания, в крестовинной части, перенос знака, выкашивание травы, заливание водой',
        DEFAULT_RAILWAY_RULES
      ).text
    ).toBe(
      'Устранение просадок земполотна, водоотвод, выкрашивания, уширения, неприлегания, в крестовинной части, перенос знака, выкашивание травы, заливание водой'
    );

    // 2. Layer 2.5 MUST NOT corrupt valid inflected nouns or "гравий"
    expect(
      applyRailwayCorrection(
        'заменить 2 костыля, заменить 3 замыкателя, заменить гравий, выкрашивание усовиков, наплыв на остряк',
        DEFAULT_RAILWAY_RULES
      ).text
    ).toBe(
      'Заменить 2 костыля, заменить 3 замыкателя, заменить гравий, выкрашивание усовиков, наплыв на остряк'
    );

    // 3. Layer 4 auto-мм guards: degrees, tracks, switches, ranges, meters/cm, and spoken decimals
    expect(
      applyRailwayCorrection(
        'просадка 3-й степени, уширение 4 степени, износ по 2-му пути, зазор 18-20 мм, просадка 10-15, глубина 15 сантиметров, просадка длиной 15',
        DEFAULT_RAILWAY_RULES
      ).text
    ).toBe(
      'Просадка 3-й степени, уширение 4 степени, износ по 2-му пути, зазор 18-20 мм, просадка 10-15 мм, глубина 15 см, просадка длиной 15'
    );

    expect(
      applyRailwayCorrection(
        'понижение остряка полтора миллиметра, износ остряка два с половиной миллиметра, шаг остряка ноль пять, зазор три и два, уширение плюс 6',
        DEFAULT_RAILWAY_RULES
      ).text
    ).toBe(
      'Понижение остряка 1,5 мм, износ остряка 2,5 мм, шаг остряка 0,5 мм, зазор 3,2 мм, уширение +6 мм'
    );

    // 4. Speed "40 километров в час", soft-stem "раннего рельса", "контрельсового", "заусениц", "провес провода" & "жалоба машиниста" guards
    expect(
      applyRailwayCorrection(
        'ограничение скорости 40 километров в час, износ раннего рельса 6, болт контрельсового вкладыша, снятие заусениц',
        DEFAULT_RAILWAY_RULES
      ).text
    ).toBe(
      'Ограничение скорости 40 км/ч, износ рамного рельса 6 мм, болт контррельсового вкладыша, снятие заусенцев'
    );

    expect(
      applyRailwayCorrection(
        '1-й путь, провес контактного провода, жалоба машиниста на переезде, путь без стыковых болтов',
        DEFAULT_RAILWAY_RULES
      ).text
    ).toBe(
      '1-й путь, провес контактного провода, жалоба машиниста на переезде, путь без стыковых болтов'
    );

    // 5. High-value PCh field mishearings, proclitic merges & prefix splits
    expect(
      applyRailwayCorrection(
        'востряке накат, встыке вы плеск, очистить спальные ящики, предельный столик, путинные карточки, маячная спала, выход костей',
        DEFAULT_RAILWAY_RULES
      ).text
    ).toBe(
      'В остряке накат, в стыке выплеск, очистить шпальные ящики, предельный столбик, пучинные карточки, маячная шпала, выход костылей'
    );

    expect(
      applyRailwayCorrection(
        'сухие скользнулы остряка, люфт серёжки тяги, пережить колею, направить крестовину, в условиях крестовины, замер по супу один, уширение по ПШ 1532',
        DEFAULT_RAILWAY_RULES
      ).text
    ).toBe(
      'Сухие скользуны остряка, люфт серьги тяги, перешить колею, наплавить крестовину, в усовике крестовины, замер по ЦУП-1, уширение по ПШ 1532 мм'
    );
  });
});
