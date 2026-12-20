import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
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
    ).toBe('Закрепить лапки удержки в крестовине, заменить гровер и монорегулятор');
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

  it('v3.4.0 native offline keyboard dictation: stutters, pause periods, mid-capitals, act verbs, grammar, PTM/STM terms & numbers', () => {
    // 1. Stutters, false starts & duplicates (positive + critical negative guards!)
    expect(
      applyRailwayCorrection(
        'В ОСТ В острие остряков на на первой рабочей тяге замените шплинты',
        DEFAULT_RAILWAY_RULES
      ).text
    ).toBe('В острие остряков на первой рабочей тяге заменить шплинты');

    expect(
      applyRailwayCorrection(
        'в в стыке рамного рамного рельса просадка 10, в стыке в стыке выплеск, крест крестовины износ 5',
        DEFAULT_RAILWAY_RULES
      ).text
    ).toBe('В стыке рамного рельса просадка 10 мм, в стыке выплеск, крестовины износ 5 мм');

    // Negative stutter guards: "под подкладками", "на накладке", "по полочке", initials, digits MUST stay intact!
    expect(
      applyRailwayCorrection(
        'Смещение прокладок под подкладками КБ-65, износ на накладке Р65, замер по полочке остряка, ПД В. В. Иванов',
        DEFAULT_RAILWAY_RULES
      ).text
    ).toBe(
      'Смещение прокладок под подкладками КБ-65, износ на накладке Р65, замер по полочке остряка, ПД В. В. Иванов'
    );

    // 2. Stray keyboard pause periods & mid-sentence capitals (keeping "Там же", directives, acronyms, toponyms!)
    expect(
      applyRailwayCorrection(
        'В середине переводной кривой. Ширина колеи 1540 мм. Уровень +20 мм. Там же выплеск на 3 шпалах',
        DEFAULT_RAILWAY_RULES
      ).text
    ).toBe('В середине переводной кривой ширина колеи 1540 мм, уровень +20 мм. Там же выплеск на 3 шпалах');

    expect(
      applyRailwayCorrection(
        'В острие остряков Нужно На первой рабочей тяге закрепите болты. Ограничение скорости 40 км/ч',
        DEFAULT_RAILWAY_RULES
      ).text
    ).toBe('В острие остряков нужно на первой рабочей тяге закрепить болты. Ограничение скорости 40 км/ч');

    expect(
      applyRailwayCorrection(
        'Смещение прокладок. Под подкладками КБ-65, замер по ПШВ 1538 мм. Уровень -5 мм',
        DEFAULT_RAILWAY_RULES
      ).text
    ).toBe('Смещение прокладок под подкладками КБ-65, замер по ПШВ 1538 мм, уровень -5 мм');

    // 3. Layer 2.7 inflection preservation (fixed bugs!) + new PTM/STM terms
    expect(
      applyRailwayCorrection(
        'очистка шпальных ящиков, трещина подферменной площадки, замена остродефектного рельса, на резинокордовом настиле, по ширине колеи, в усовиках крестовины',
        DEFAULT_RAILWAY_RULES
      ).text
    ).toBe(
      'Очистка шпальных ящиков, трещина подферменной площадки, замена остродефектного рельса, на резинокордовом настиле, по ширине колеи, в усовиках крестовины'
    );

    expect(
      applyRailwayCorrection(
        'заменить 4 тарелочных шайб, лапочные болты на мосту, пучиных подкладок, плиты бэ эм пэ, эр о че, прокладка цэ пэ 143, записать в пу 2 а, по пашве 7',
        DEFAULT_RAILWAY_RULES
      ).text
    ).toBe(
      'Заменить 4 тарельчатых шайб, лапчатые болты на мосту, пучинных подкладок, плиты БМП, РОЧ, прокладка ЦП-143, записать в ПУ-2а, по ПШВ 7 мм'
    );

    // 4. Context-gated traps & act verbs (positive + negative!)
    expect(
      applyRailwayCorrection(
        'снятие головки рельса, выкашивание металла в усовике, заливание лотка, природная кривая, направьте крестовину, направьте заявку, снятие ограничения, выкашивание травы',
        DEFAULT_RAILWAY_RULES
      ).text
    ).toBe(
      'Смятие головки рельса, выкрашивание металла в усовике, заиливание лотка, переводная кривая, наплавить крестовину, направить заявку, снятие ограничения, выкашивание травы'
    );

    expect(
      applyRailwayCorrection(
        'подтяните болты, выправьте путь, добейте костыли, перешейте колею, устой опоры 2, застой воды, три шпалы, смотрите просадка 10',
        DEFAULT_RAILWAY_RULES
      ).text
    ).toBe(
      'Подтянуть болты, выправить путь, добить костыли, перешить колею, устой опоры 2, застой воды, 3 шпалы, смотрите просадка 10 мм'
    );

    // 5. Gender, case & number grammar fixes
    expect(
      applyRailwayCorrection(
        'по главной пути на боковой пути по левому нити левой остряка отсутствует клеммные болты просадка в стык ширина колея пролётный строение',
        DEFAULT_RAILWAY_RULES
      ).text
    ).toBe(
      'По главному пути на боковом пути по левой нити левого остряка отсутствуют клеммные болты просадка в стыке ширина колеи пролётное строение'
    );

    // 6. iOS/Gboard numbers, gauges, signed decimals, clock lengths, defect codes & frog grades
    expect(
      applyRailwayCorrection(
        'ширина колеи 15 40, промер 14 72, шаблон 15:38, колея 1\u00A0540 мм, по шаблону пятнадцать сорок',
        DEFAULT_RAILWAY_RULES
      ).text
    ).toBe('Ширина колеи 1540 мм, промер 1472 мм, шаблон 1538 мм, колея 1540 мм, по шаблону 1540 мм');

    expect(
      applyRailwayCorrection(
        'уровень + 20, уровень - 5, перекос \u22128, уровень минус полтора, уровень плюс два с половиной, зазор 7.5 мм, зазор полмиллиметра',
        DEFAULT_RAILWAY_RULES
      ).text
    ).toBe(
      'Уровень +20 мм, уровень -5 мм, перекос -8 мм, уровень -1,5 мм, уровень +2,5 мм, зазор 7,5 мм, зазор 0,5 мм'
    );

    expect(
      applyRailwayCorrection(
        'брус длиной 05:05, на расстоянии 02:50 м, 04:75 метра, осмотр в 05:05',
        DEFAULT_RAILWAY_RULES
      ).text
    ).toBe('Брус длиной 5,05 м, на расстоянии 2,50 м, 4,75 м, осмотр в 05:05');

    expect(
      applyRailwayCorrection(
        'код 21 1, код 30Г 1, дефект 53. 1, ОДР 30 в 2, код двадцать один один',
        DEFAULT_RAILWAY_RULES
      ).text
    ).toBe('Код 21.1, код 30Г.1, дефект 53.1, ОДР 30В.2, код 21.1');

    expect(
      applyRailwayCorrection(
        'марка 1 11, марки 1-9, крестовина марки одной одиннадцатой, марка 1:9, 1 к 11-ти, 1 / 9',
        DEFAULT_RAILWAY_RULES
      ).text
    ).toBe('Марка 1/11, марки 1/9, крестовина марки 1/11, марка 1/9, 1/11, 1/9');

    // Negative guard: "на участке до 5 км" must NOT turn "до" into "ДО"
    expect(
      applyRailwayCorrection('на участке до 5 км просадка 10', DEFAULT_RAILWAY_RULES).text
    ).toBe('На участке до 5 км просадка 10 мм');
  });

  it('v4.0.0 zero-LLM smart engine: Latin bridge, acoustic metric, context slot-filling frames, digit invariant & idempotency', () => {
    // 1. Cross-script Latin bridge + slot frames (including unseen phonetic variants like "попы SF")
    expect(
      applyRailwayCorrection('выкрашивание металла WSOY сердечника крестовины', DEFAULT_RAILWAY_RULES).text
    ).toBe('Выкрашивание металла усовика и сердечника крестовины');

    expect(
      applyRailwayCorrection('выкрашивание металла WSOY сердечники крестовины', DEFAULT_RAILWAY_RULES).text
    ).toBe('Выкрашивание металла в усовике и сердечнике крестовины');

    expect(
      applyRailwayCorrection('пример попы SF 1472 мм, пример попы SV 1474', DEFAULT_RAILWAY_RULES).text
    ).toBe('Промер по ПШВ 1472 мм, промер по ПШВ 1474 мм');

    expect(
      applyRailwayCorrection('ослаблено был три в корневом креплении, четыре тача четыре шайбы', DEFAULT_RAILWAY_RULES).text
    ).toBe('Ослаблены болты в корневом креплении, 4 тарельчатые шайбы');

    expect(
      applyRailwayCorrection(
        'заменить три переводные брусья, шарика 148 мм, шире контррельса жлоба в горле крестовины 46',
        DEFAULT_RAILWAY_RULES
      ).text
    ).toBe('Заменить 3 переводных бруса, шаг остряка 148 мм, ширина контррельсового жёлоба в горле крестовины 46 мм');

    expect(
      applyRailwayCorrection('установить шпалы по pure, стык KBS, скрепление ARS 4, рельс P65', DEFAULT_RAILWAY_RULES).text
    ).toBe('Установить шпалы по эпюре, стык КБС, скрепление АРС-4, рельс Р65');

    // 2. Digit-sequence invariant & idempotency f(f(x)) === f(x)
    const sampleInputs = [
      'выкрашивание металла WSOY сердечника крестовины 4 мм',
      'пример попы SV 1472 мм, шарика 148 мм',
      'заменить торцевую прокладку и четыре тача четыре шайбы',
      'заменить три переводные брусья на переводной кривой',
      'закрыть перегон при изломе рельса Р65 на 220 км ПК8',
    ];
    for (const raw of sampleInputs) {
      const once = applyRailwayCorrection(raw, DEFAULT_RAILWAY_RULES).text;
      const twice = applyRailwayCorrection(once, DEFAULT_RAILWAY_RULES).text;
      expect(twice).toBe(once);
    }

    // 3. Safeguard: normal Russian words without acoustic corruption stay intact
    expect(
      applyRailwayCorrection('выкрашивание металла рельса на 2 мм, замер по ПШ 1524 мм', DEFAULT_RAILWAY_RULES).text
    ).toBe('Выкрашивание металла рельса на 2 мм, замер по ПШ 1524 мм');

    // 4. Static Safari 13+ guard: ZERO regex lookbehind (?<= or (?<!) in any src/utils/*.ts source file
    const utilsDir = join(process.cwd(), 'src', 'utils');
    const utilFiles = readdirSync(utilsDir).filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'));
    for (const file of utilFiles) {
      const code = readFileSync(join(utilsDir, file), 'utf8');
      expect(code, `${file} contains Safari-13-unsafe lookbehind`).not.toMatch(/\(\?<[=!]/);
    }
  });
});
