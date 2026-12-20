import React, { useRef, useState } from 'react';
import {
  ChevronDown,
  Database,
  HelpCircle,
  Loader2,
  Lock,
  Mic,
  Monitor,
  Moon,
  RefreshCw,
  Settings,
  ShieldCheck,
  Smartphone,
  Sun,
  SunMedium,
  Type,
  Upload,
  Vibrate,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import {
  AppSettings,
  FontSizeMode,
  KeepScreenAwakeMode,
  ThemeMode,
} from '../storage/db';
import { playRecordBeep, prepareBeepAudio } from '../utils/audio';
import { APP_VERSION, checkForPwaUpdate } from '../utils/pwaUpdate';

interface SettingsModalProps {
  settings: AppSettings;
  notesCount: number;
  onUpdateSettings: (patch: Partial<AppSettings>) => void;
  onExportBackup: () => void;
  onImportBackup: (file: File) => void;
  onBeforeReload: () => void;
  onNotify: (msg: string) => void;
  onClose: () => void;
}

type SectionId =
  | 'guide'
  | 'commands'
  | 'font'
  | 'theme'
  | 'sound'
  | 'vibration'
  | 'awake'
  | 'backup'
  | 'privacy'
  | 'install'
  | 'version';

export const SettingsModal: React.FC<SettingsModalProps> = ({
  settings,
  notesCount,
  onUpdateSettings,
  onExportBackup,
  onImportBackup,
  onBeforeReload,
  onNotify,
  onClose,
}) => {
  const backupInputRef = useRef<HTMLInputElement | null>(null);
  // All sections start collapsed; user can expand multiple sections independently
  const [openSections, setOpenSections] = useState<Set<SectionId>>(() => new Set());
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [updateStatusText, setUpdateStatusText] = useState<string | null>(null);

  const toggleSection = (id: SectionId) => {
    setOpenSections((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const fontLabels: Record<FontSizeMode, string> = {
    normal: 'Обычный',
    large: 'Крупный',
    xlarge: 'Очень крупный',
  };

  const themeLabels: Record<ThemeMode, string> = {
    auto: 'Авто',
    light: 'Светлая',
    dark: 'Тёмная',
  };

  const fontOptions: Array<{ id: FontSizeMode; label: string }> = [
    { id: 'normal', label: 'Обычный' },
    { id: 'large', label: 'Крупный' },
    { id: 'xlarge', label: 'Очень крупный' },
  ];

  const themeOptions: Array<{ id: ThemeMode; label: string; icon: React.ReactNode }> = [
    { id: 'auto', label: 'Авто', icon: <Monitor size={15} /> },
    { id: 'light', label: 'Светлая', icon: <Sun size={15} /> },
    { id: 'dark', label: 'Тёмная', icon: <Moon size={15} /> },
  ];

  const awakeOptions: Array<{ id: KeepScreenAwakeMode; label: string }> = [
    { id: 'dictation', label: 'Только при диктовке' },
    { id: 'editor', label: 'Всегда в осмотре' },
  ];

  const handleCheckUpdate = async () => {
    setCheckingUpdate(true);
    setUpdateStatusText('Проверяем наличие новой версии…');
    const result = await checkForPwaUpdate(onBeforeReload);
    setCheckingUpdate(false);

    if (result === 'updated') {
      setUpdateStatusText('Обновление установлено, перезагружаем…');
    } else if (result === 'up-to-date') {
      setUpdateStatusText('Установлена самая свежая версия');
      onNotify('Установлена самая свежая версия');
    } else if (result === 'offline') {
      setUpdateStatusText('Нет подключения к интернету');
      onNotify('Для проверки обновлений нужен интернет');
    } else if (result === 'unsupported') {
      setUpdateStatusText('Проверка работает в установленной версии с сайта');
    } else {
      setUpdateStatusText('Не удалось проверить обновления, попробуйте позже');
    }
  };

  const renderAccordionItem = (cfg: {
    id: SectionId;
    title: string;
    badge: string;
    icon: React.ReactNode;
    iconBg: string;
    children: React.ReactNode;
  }) => {
    const isOpen = openSections.has(cfg.id);
    return (
      <div className="tg-acc-item" key={cfg.id}>
        <button
          type="button"
          className="tg-acc-trigger"
          aria-expanded={isOpen}
          onClick={() => toggleSection(cfg.id)}
        >
          <span className="tg-acc-left">
            <span className="tg-set-icon" style={{ background: cfg.iconBg }}>
              {cfg.icon}
            </span>
            <span className="tg-acc-title">{cfg.title}</span>
          </span>
          <span className="tg-acc-right">
            <span className="tg-acc-badge">{cfg.badge}</span>
            <ChevronDown
              size={16}
              className={`tg-acc-chevron ${isOpen ? 'open' : ''}`}
            />
          </span>
        </button>
        {isOpen && <div className="tg-acc-body">{cfg.children}</div>}
      </div>
    );
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-sheet tg-settings-sheet" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <h3 className="modal-title">
            <Settings size={20} />
            Настройки и памятка
          </h3>
          <button className="icon-btn" onClick={onClose} aria-label="Закрыть">
            <X size={22} />
          </button>
        </div>

        <div className="modal-body tg-settings-body">
          {/* GROUP 1: GUIDE & VOICE COMMANDS */}
          <div className="tg-settings-section">
            <div className="tg-settings-label">Памятка и команды</div>
            <div className="tg-settings-group">
              {renderAccordionItem({
                id: 'guide',
                title: 'Как пользоваться приложением',
                badge: 'Памятка',
                icon: <HelpCircle size={16} />,
                iconBg: '#007aff',
                children: (
                  <ol className="guide-steps">
                    <li>
                      <strong>Создайте осмотр:</strong> нажмите кнопку{' '}
                      <strong>«+ Новый осмотр»</strong> внизу — кнопка <strong>«Диктовать»</strong>{' '}
                      сразу доступна. Если название оставить пустым, оно автоматически подставится
                      из первого продиктованного объекта или сегодняшней даты.
                    </li>
                    <li>
                      <strong>Нажмите «Диктовать» и говорите без интернета:</strong> в шапке панели
                      всегда видно, <strong>в какой объект</strong> пойдёт запись. Клавиша{' '}
                      <strong>Enter</strong> или <strong>«+ Замечание»</strong> фиксируют пункт не
                      закрывая клавиатуру, <strong>«Новый объект»</strong> начинает новую стрелку
                      или путь, <strong>«⌫ Слово»</strong> стирает слово слева от курсора, а{' '}
                      <strong>«↶»</strong> возвращает стёртое. Можно диктовать слитно — блокнот сам
                      исправит путейские термины, разобьёт длинную фразу на пронумерованные пункты и
                      выделит ограничения и закрытия. Кнопка <strong>«Отменить»</strong> внизу
                      откатывает только последний шаг (хранит до 5 шагов).
                    </li>
                    <li>
                      <strong>Чистый лист, правки и отметка «Устранено»:</strong>{' '}
                      <strong>один тап</strong> по строке открывает правку (клавиша{' '}
                      <strong>Enter</strong> в середине строки разделит её на два пункта), а{' '}
                      <strong>удержание пальцем</strong> открывает действия: «Устранено», «Выделить»,
                      «Поделиться» и «Удалить».
                    </li>
                    <li>
                      <strong>Выгрузка для техотдела и жесты:</strong> в окне{' '}
                      <strong>«Поделиться»</strong> можно выгрузить ведомость в текст, PDF, DOCX
                      или TXT, включить режим <strong>«Только ОГР и закрытия»</strong> (если они
                      выявлены) и <strong>«Оформить таблицей (для ПУ-28 / наряда)»</strong>. В
                      списке осмотров <strong>свайп влево</strong> или <strong>удержание</strong>{' '}
                      открывают «Закрепить», «Поделиться» и «Удалить»; внутри осмотра{' '}
                      <strong>свайп вправо</strong> возвращает в список.
                    </li>
                  </ol>
                ),
              })}

              {renderAccordionItem({
                id: 'commands',
                title: 'Голосовые команды',
                badge: 'Шпаргалка',
                icon: <Mic size={16} />,
                iconBg: '#ea580c',
                children: (
                  <div className="cmd-cheat-list">
                    <div className="cmd-cheat-row">
                      <strong>Новое замечание:</strong> скажите{' '}
                      <span className="cmd-pill">далее</span>,{' '}
                      <span className="cmd-pill">дальше</span>,{' '}
                      <span className="cmd-pill">следующее</span> или{' '}
                      <span className="cmd-pill">новая строка</span> — начнётся следующий пункт.
                    </div>
                    <div className="cmd-cheat-row">
                      <strong>Новый объект:</strong> просто назовите{' '}
                      <span className="cmd-pill">Стрелка 4</span>,{' '}
                      <span className="cmd-pill">на четвёртой стрелке</span>,{' '}
                      <span className="cmd-pill">Путь №3</span>,{' '}
                      <span className="cmd-pill">по третьему пути</span>,{' '}
                      <span className="cmd-pill">Перегон …</span>,{' '}
                      <span className="cmd-pill">Мост 2045 км</span> или{' '}
                      <span className="cmd-pill">220 км ПК 8</span>.
                    </div>
                    <div className="cmd-cheat-row">
                      <strong>Правка на ходу:</strong> нажмите <strong>Enter</strong> или{' '}
                      <strong>«+ Замечание»</strong>, чтобы зафиксировать пункт не закрывая
                      клавиатуру. Чтобы исправить слово в середине фразы — тапните после него и
                      нажмите <strong>«⌫ Слово»</strong> (кнопка <strong>«↶»</strong> вернёт
                      стёртое).
                    </div>
                    <div className="cmd-cheat-row">
                      <strong>Выделение цветом:</strong>{' '}
                      <span className="cmd-pill odr">ограничение / ОДР</span> выделится оранжевым,{' '}
                      <span className="cmd-pill closure">закрытие</span> — красным и попадёт в итог.
                    </div>
                    <div className="cmd-example-box">
                      <div className="cmd-example-title">Пример диктовки:</div>
                      <div>
                        «Стрелка 5, ослабли болты в корне остряка, <strong>далее</strong>, уширение
                        6 мм, ограничение 40»
                      </div>
                    </div>
                    <div className="tg-acc-hint">
                      Диктовка работает полностью офлайн через встроенный микрофон клавиатуры
                      телефона — голос никуда не передаётся.
                    </div>
                  </div>
                ),
              })}
            </div>
          </div>

          {/* GROUP 2: DISPLAY, SOUND & FIELD WORK */}
          <div className="tg-settings-section">
            <div className="tg-settings-label">Экран, звук и работа в поле</div>
            <div className="tg-settings-group">
              {renderAccordionItem({
                id: 'font',
                title: 'Размер шрифта',
                badge: fontLabels[settings.fontSize],
                icon: <Type size={16} />,
                iconBg: '#5856d6',
                children: (
                  <div className="segmented" role="radiogroup" aria-label="Размер шрифта">
                    {fontOptions.map((opt) => (
                      <button
                        key={opt.id}
                        type="button"
                        className={`segmented-btn ${settings.fontSize === opt.id ? 'active' : ''}`}
                        onClick={() => onUpdateSettings({ fontSize: opt.id })}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                ),
              })}

              {renderAccordionItem({
                id: 'theme',
                title: 'Тема экрана',
                badge: themeLabels[settings.theme],
                icon: <Sun size={16} />,
                iconBg: '#0ea5e9',
                children: (
                  <div className="segmented" role="radiogroup" aria-label="Выбор темы">
                    {themeOptions.map((opt) => (
                      <button
                        key={opt.id}
                        type="button"
                        className={`segmented-btn ${settings.theme === opt.id ? 'active' : ''}`}
                        onClick={() => onUpdateSettings({ theme: opt.id })}
                      >
                        {opt.icon}
                        <span>{opt.label}</span>
                      </button>
                    ))}
                  </div>
                ),
              })}

              {renderAccordionItem({
                id: 'sound',
                title: 'Звук сигнала старт / стоп',
                badge: settings.soundVolume === 0 ? 'Выкл' : `${settings.soundVolume}%`,
                icon: settings.soundVolume > 0 ? <Volume2 size={16} /> : <VolumeX size={16} />,
                iconBg: '#ff3b30',
                children: (
                  <div className="tg-acc-stack">
                    <div className="slider-row">
                      <input
                        type="range"
                        className="volume-slider"
                        min={0}
                        max={100}
                        step={5}
                        value={settings.soundVolume}
                        onChange={(e) =>
                          onUpdateSettings({ soundVolume: Number(e.target.value) })
                        }
                        aria-label="Громкость сигнала записи"
                      />
                      <button
                        type="button"
                        className="mini-btn accent"
                        style={{ height: 36, padding: '0 12px' }}
                        onClick={() => {
                          prepareBeepAudio();
                          playRecordBeep(
                            'start',
                            settings.soundVolume,
                            settings.vibrationEnabled
                          );
                        }}
                        disabled={settings.soundVolume === 0}
                      >
                        Проверить
                      </button>
                    </div>
                    <div className="tg-acc-hint">
                      Короткий звуковой сигнал при нажатии «Диктовать» и двойной — при остановке.
                    </div>
                  </div>
                ),
              })}

              {renderAccordionItem({
                id: 'vibration',
                title: 'Вибрация',
                badge: settings.vibrationEnabled ? 'Вкл' : 'Выкл',
                icon: <Vibrate size={16} />,
                iconBg: '#af52de',
                children: (
                  <div className="tg-acc-stack">
                    <div className="toggle-row">
                      <div className="toggle-text">
                        <strong>Виброотклик</strong>
                        <span>Короткая вибрация при старте/стопе диктовки и удержании</span>
                      </div>
                      <button
                        type="button"
                        className={`switch ${settings.vibrationEnabled ? 'on' : ''}`}
                        onClick={() =>
                          onUpdateSettings({ vibrationEnabled: !settings.vibrationEnabled })
                        }
                        aria-label="Вибрация"
                      />
                    </div>
                    <div className="tg-acc-hint">
                      Работает на Android; на iPhone браузер Safari ограничивает вибрацию.
                    </div>
                  </div>
                ),
              })}

              {renderAccordionItem({
                id: 'awake',
                title: 'Не гасить экран',
                badge: settings.keepScreenAwake === 'editor' ? 'В осмотре' : 'При диктовке',
                icon: <SunMedium size={16} />,
                iconBg: '#f59e0b',
                children: (
                  <div className="tg-acc-stack">
                    <div className="segmented cols-2" role="radiogroup" aria-label="Не гасить экран">
                      {awakeOptions.map((opt) => (
                        <button
                          key={opt.id}
                          type="button"
                          className={`segmented-btn ${
                            settings.keepScreenAwake === opt.id ? 'active' : ''
                          }`}
                          onClick={() => onUpdateSettings({ keepScreenAwake: opt.id })}
                        >
                          {opt.label}
                        </button>
                      ))}
                    </div>
                    <div className="tg-acc-hint">
                      В режиме «Всегда в осмотре» экран не заблокируется между замерами шаблоном
                      ПШ (чуть быстрее расходует заряд на морозе).
                    </div>
                  </div>
                ),
              })}
            </div>
          </div>

          {/* GROUP 3: DATA, INSTALL GUIDE (ALWAYS COLLAPSED AT BOTTOM) & VERSION */}
          <div className="tg-settings-section">
            <div className="tg-settings-label">Данные и приложение</div>
            <div className="tg-settings-group">
              {renderAccordionItem({
                id: 'backup',
                title: 'Резервная копия осмотров',
                badge: `${notesCount} осм.`,
                icon: <Database size={16} />,
                iconBg: '#34c759',
                children: (
                  <div className="tg-acc-stack">
                    <div className="tg-acc-hint">
                      Все осмотры хранятся <strong>только в памяти этого телефона</strong>. При
                      удалении иконки приложения (особенно на iPhone) или очистке данных браузера
                      записи стираются безвозвратно.
                    </div>
                    <div className="tg-acc-hint">
                      Нажмите <strong>«Сохранить копию»</strong>, чтобы выгрузить один файл{' '}
                      <code>.json</code> в папку <strong>«Файлы»</strong> на телефоне или на ПК.
                      После переустановки или смены телефона кнопка <strong>«Восстановить»</strong>{' '}
                      вернёт все осмотры обратно.
                    </div>
                    {settings.lastBackupAt && (
                      <div style={{ fontSize: 12.5, color: 'var(--text-secondary)', fontWeight: 600 }}>
                        Последняя внешняя копия:{' '}
                        {new Date(settings.lastBackupAt).toLocaleDateString('ru-RU', {
                          day: '2-digit',
                          month: '2-digit',
                          year: 'numeric',
                          hour: '2-digit',
                          minute: '2-digit',
                        })}
                      </div>
                    )}
                    <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                      <button
                        type="button"
                        className="btn-secondary"
                        style={{ flex: 1, height: 42 }}
                        onClick={onExportBackup}
                      >
                        <ShieldCheck size={17} />
                        Сохранить копию
                      </button>
                      <button
                        type="button"
                        className="btn-secondary"
                        style={{ flex: 1, height: 42 }}
                        onClick={() => backupInputRef.current?.click()}
                      >
                        <Upload size={17} />
                        Восстановить
                      </button>
                      <input
                        ref={backupInputRef}
                        type="file"
                        accept=".json,application/json"
                        style={{ display: 'none' }}
                        onChange={(e) => {
                          const f = e.target.files?.[0];
                          if (f) onImportBackup(f);
                          e.target.value = '';
                        }}
                      />
                    </div>
                  </div>
                ),
              })}

              {renderAccordionItem({
                id: 'privacy',
                title: 'Конфиденциальность и офлайн',
                badge: '0 серверов',
                icon: <Lock size={16} />,
                iconBg: '#0f766e',
                children: (
                  <div className="tg-acc-stack">
                    <div className="tg-acc-hint">
                      <strong>Без сервера и без слежки:</strong> приложение не содержит счётчиков,
                      аналитики, рекламы, регистрации и не отправляет голос или текст ни на какие
                      серверы. Интернет нужен только один раз при установке и при проверке обновлений.
                    </div>
                    <div className="tg-acc-hint">
                      <strong>100% офлайн на перегоне:</strong> диктовка, путейский словарь, сводная
                      по БДП и экспорт в PDF / DOCX / TXT работают прямо на телефоне даже в
                      авиарежиме.
                    </div>
                    <div className="install-guide-block" style={{ marginTop: 4 }}>
                      <div className="install-platform-title">
                        Как настроить 100% офлайн-диктовку (1 раз):
                      </div>
                      <ol className="guide-steps">
                        <li>
                          <strong>На iPhone (iOS 15 и новее):</strong> откройте{' '}
                          <strong>Настройки → Основные → Клавиатура → Включить диктовку</strong>.
                          Русская речь распознаётся прямо на процессоре iPhone без интернета.
                        </li>
                        <li>
                          <strong>На Android (клавиатура Gboard):</strong> откройте{' '}
                          <strong>Настройки клавиатуры → Голосовой ввод → Распознавание речи офлайн</strong>{' '}
                          и скачайте язык <strong>«Русский»</strong> (~45 МБ, один раз).
                        </li>
                        <li>
                          <strong>Проверка перед сменой:</strong> включите на телефоне{' '}
                          <strong>Авиарежим</strong>, нажмите <strong>«Диктовать»</strong> и
                          произнесите фразу через микрофон клавиатуры — если текст печатается, значит
                          телефон готов к работе без связи и голос точно никуда не уходит.
                        </li>
                      </ol>
                    </div>
                  </div>
                ),
              })}

              {renderAccordionItem({
                id: 'install',
                title: 'Как установить на экран телефона',
                badge: 'iPhone / Android',
                icon: <Smartphone size={16} />,
                iconBg: '#64748b',
                children: (
                  <div className="install-guide-block">
                    <div className="install-platform-title">На iPhone (через браузер Safari):</div>
                    <ol className="guide-steps">
                      <li>
                        Откройте ссылку на это приложение именно в <strong>Safari</strong> (синий
                        значок компаса). Если ссылка открылась внутри Telegram или WhatsApp —
                        нажмите значок компаса в правом нижнем углу.
                      </li>
                      <li>
                        В самом низу экрана по центру нажмите <strong>«Поделиться»</strong> —
                        значок квадрата со стрелкой вверх.
                      </li>
                      <li>
                        Пролистайте меню вниз и выберите <strong>«На экран „Домой“»</strong>.
                      </li>
                      <li>
                        Нажмите <strong>«Добавить»</strong> — на экране появится иконка{' '}
                        <strong>«Путевой Блокнот»</strong>.
                      </li>
                    </ol>

                    <div className="install-platform-title" style={{ marginTop: 12 }}>
                      На Android (через браузер Chrome):
                    </div>
                    <ol className="guide-steps">
                      <li>
                        Откройте ссылку на приложение в <strong>Google Chrome</strong>.
                      </li>
                      <li>
                        В правом верхнем углу нажмите на <strong>три точки (⋮)</strong>.
                      </li>
                      <li>
                        Выберите <strong>«Установить приложение»</strong> или{' '}
                        <strong>«Добавить на главный экран»</strong> и подтвердите.
                      </li>
                    </ol>
                  </div>
                ),
              })}

              {renderAccordionItem({
                id: 'version',
                title: 'Версия и обновления',
                badge: `v${APP_VERSION}`,
                icon: <RefreshCw size={16} />,
                iconBg: '#2aabee',
                children: (
                  <div className="tg-acc-stack">
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 10,
                        flexWrap: 'wrap',
                      }}
                    >
                      <div style={{ fontSize: 13.5, color: 'var(--text-secondary)' }}>
                        Установлена версия <strong>{APP_VERSION}</strong>
                      </div>
                      <button
                        type="button"
                        className="btn-secondary"
                        style={{ height: 38, padding: '0 14px', fontSize: 13 }}
                        disabled={checkingUpdate}
                        onClick={handleCheckUpdate}
                      >
                        {checkingUpdate ? (
                          <Loader2 size={15} className="spin" />
                        ) : (
                          <RefreshCw size={15} />
                        )}
                        Проверить обновления
                      </button>
                    </div>
                    {updateStatusText && (
                      <div className="tg-acc-hint" style={{ color: 'var(--text-secondary)' }}>
                        {updateStatusText}
                      </div>
                    )}
                  </div>
                ),
              })}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
