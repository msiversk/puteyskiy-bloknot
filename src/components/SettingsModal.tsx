import React, { useRef } from 'react';
import {
  Database,
  HelpCircle,
  Monitor,
  Moon,
  Settings,
  ShieldCheck,
  Smartphone,
  Sun,
  Type,
  Upload,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import { AppSettings, FontSizeMode, ThemeMode } from '../storage/db';
import { playRecordBeep, prepareBeepAudio } from '../utils/audio';

interface SettingsModalProps {
  settings: AppSettings;
  notesCount: number;
  onUpdateSettings: (patch: Partial<AppSettings>) => void;
  onExportBackup: () => void;
  onImportBackup: (file: File) => void;
  onClose: () => void;
}

export const SettingsModal: React.FC<SettingsModalProps> = ({
  settings,
  notesCount,
  onUpdateSettings,
  onExportBackup,
  onImportBackup,
  onClose,
}) => {
  const backupInputRef = useRef<HTMLInputElement | null>(null);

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

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-sheet" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <h3 className="modal-title">
            <Settings size={20} />
            Настройки и памятка
          </h3>
          <button className="icon-btn" onClick={onClose} aria-label="Закрыть">
            <X size={22} />
          </button>
        </div>

        <div className="modal-body">
          {/* Clear step-by-step guide designed for all ages */}
          <div className="card-box guide-card">
            <h4 style={{ display: 'flex', alignItems: 'center', gap: 7, fontSize: 16 }}>
              <HelpCircle size={18} style={{ color: 'var(--accent)' }} />
              Как пользоваться приложением
            </h4>

            <ol className="guide-steps">
              <li>
                <strong>Создайте осмотр:</strong> нажмите большую оранжевую кнопку{' '}
                <strong>«+ Новая заметка»</strong>. Сверху можно сразу написать название (например,
                станцию или перегон) — если оставить пустым, подставится сегодняшняя дата.
              </li>
              <li>
                <strong>Нажмите «Диктовать» и говорите:</strong> слова сразу появятся на экране
                крупными буквами. Чтобы перейти к следующему замечанию, скажите{' '}
                <strong>«следующее»</strong> или <strong>«новая строка»</strong>. Если назовёте{' '}
                <strong>«Стрелка 5»</strong>, <strong>«Перегон»</strong>,{' '}
                <strong>«Станция»</strong>, <strong>«Мост 2042 км»</strong> или{' '}
                <strong>«Путь №3»</strong> — программа сама создаст отдельный блок.
              </li>
              <li>
                <strong>Нажмите «Остановить»:</strong> приложение само исправит путейские термины
                (ПШ, ПШВ, ПК, км, ДКР, СП и др.), пронумерует замечания, выделит ограничения и
                закрытия цветом и посчитает итог внизу. Если фраза записалась неточно — нажмите{' '}
                <strong>«Отменить»</strong> рядом с кнопкой диктовки.
              </li>
              <li>
                <strong>Правка и выделение:</strong> нажмите на любую строку, чтобы поправить текст
                вручную, выделить её цветом или удалить. Удерживайте заголовок блока пальцем, чтобы
                выделить весь объект.
              </li>
              <li>
                <strong>Единый документ и отправка:</strong> нажмите <strong>«Документ»</strong>{' '}
                вверху, чтобы сразу увидеть весь осмотр целиком ровно в том виде, в каком он уйдёт
                получателю, и при желании поправить любую строчку прямо там. Для отправки нажмите{' '}
                <strong>«Поделиться»</strong> (текст, <strong>PDF</strong>, <strong>Word</strong>{' '}
                или <strong>TXT</strong>). В главном списке можно <strong>удержать пальцем</strong>{' '}
                по нужному осмотру, чтобы сразу поделиться им, а внутри осмотра{' '}
                <strong>свайп вправо</strong> возвращает в главное меню.
              </li>
            </ol>
          </div>

          {/* Font size selector */}
          <div className="card-box">
            <h4 style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
              <Type size={17} />
              Размер шрифта
            </h4>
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
          </div>

          {/* Theme selector */}
          <div className="card-box">
            <h4>Тема экрана</h4>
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
          </div>

          {/* Sound signal volume */}
          <div className="card-box">
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <h4 style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
                {settings.soundVolume > 0 ? <Volume2 size={17} /> : <VolumeX size={17} />}
                Громкость сигнала старт / стоп
              </h4>
              <strong style={{ fontSize: 14, fontVariantNumeric: 'tabular-nums' }}>
                {settings.soundVolume === 0 ? 'Выкл' : `${settings.soundVolume}%`}
              </strong>
            </div>

            <div className="slider-row">
              <input
                type="range"
                className="volume-slider"
                min={0}
                max={100}
                step={5}
                value={settings.soundVolume}
                onChange={(e) => onUpdateSettings({ soundVolume: Number(e.target.value) })}
                aria-label="Громкость сигнала записи"
              />
              <button
                type="button"
                className="mini-btn accent"
                style={{ height: 36, padding: '0 12px' }}
                onClick={() => {
                  prepareBeepAudio();
                  playRecordBeep('start', settings.soundVolume);
                }}
                disabled={settings.soundVolume === 0}
              >
                Проверить
              </button>
            </div>
            <div style={{ fontSize: 13, color: 'var(--text-muted)' }}>
              Короткий звуковой сигнал при нажатии «Диктовать» и двойной — при остановке.
            </div>
          </div>

          {/* Full Journal Backup */}
          <div className="card-box">
            <h4 style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
              <Database size={17} />
              Резервная копия осмотров ({notesCount})
            </h4>
            <div style={{ fontSize: 13, color: 'var(--text-muted)', lineHeight: 1.45 }}>
              Сохраните все свои осмотры в файл на телефон, чтобы не потерять записи при смене
              телефона или очистке памяти.
            </div>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <button
                type="button"
                className="btn-secondary"
                style={{ flex: 1, height: 44 }}
                onClick={onExportBackup}
              >
                <ShieldCheck size={17} />
                Сохранить копию
              </button>
              <button
                type="button"
                className="btn-secondary"
                style={{ flex: 1, height: 44 }}
                onClick={() => backupInputRef.current?.click()}
              >
                <Upload size={17} />
                Восстановить
              </button>
              <input
                ref={backupInputRef}
                type="file"
                accept="application/json"
                style={{ display: 'none' }}
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) onImportBackup(f);
                  e.target.value = '';
                }}
              />
            </div>
          </div>

          {/* Detailed, beginner-friendly installation guide for iPhone and Android */}
          <div className="card-box">
            <h4 style={{ display: 'flex', alignItems: 'center', gap: 7, fontSize: 16 }}>
              <Smartphone size={18} style={{ color: 'var(--accent)' }} />
              Как установить иконку на экран телефона
            </h4>

            <div className="install-guide-block">
              <div className="install-platform-title">На iPhone (через браузер Safari):</div>
              <ol className="guide-steps">
                <li>
                  Откройте ссылку на это приложение именно в <strong>Safari</strong> (синий значок
                  компаса). Если ссылка открылась внутри Telegram или WhatsApp — нажмите значок
                  компаса в правом нижнем углу, чтобы перейти в Safari.
                </li>
                <li>
                  В самом низу экрана по центру нажмите кнопку <strong>«Поделиться»</strong> — это
                  значок <strong>квадрата со стрелкой вверх</strong>.
                </li>
                <li>
                  Пролистайте открывшееся меню немного вниз и нажмите строку{' '}
                  <strong>«На экран „Домой“»</strong> (значок плюса в квадрате).
                </li>
                <li>
                  В правом верхнем углу нажмите синюю кнопку <strong>«Добавить»</strong>. На рабочем
                  столе iPhone появится иконка <strong>«ПШ-Блокнот»</strong> — открывайте
                  приложение с неё.
                </li>
              </ol>

              <div className="install-platform-title" style={{ marginTop: 12 }}>
                На Android (через браузер Chrome):
              </div>
              <ol className="guide-steps">
                <li>
                  Откройте ссылку на приложение в браузере <strong>Google Chrome</strong>.
                </li>
                <li>
                  В правом верхнем углу экрана нажмите на <strong>три вертикальные точки (⋮)</strong>.
                </li>
                <li>
                  В меню выберите <strong>«Установить приложение»</strong> или{' '}
                  <strong>«Добавить на главный экран»</strong>.
                </li>
                <li>
                  Подтвердите нажатием <strong>«Установить» / «Добавить»</strong> — иконка появится
                  на экране телефона рядом с остальными программами.
                </li>
              </ol>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
