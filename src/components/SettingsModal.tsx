import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Database,
  Download,
  HardDrive,
  Loader2,
  Monitor,
  Moon,
  Settings,
  ShieldCheck,
  Smartphone,
  Sun,
  Trash2,
  Upload,
  UserCheck,
  Volume2,
  VolumeX,
  Wifi,
  WifiOff,
  X,
} from 'lucide-react';
import { AppSettings, InspectorProfile, ThemeMode, WhisperModelId } from '../storage/db';
import { ModelProgressState, WHISPER_MODELS } from '../services/whisperClient';
import { playRecordBeep, prepareBeepAudio } from '../utils/audio';
import {
  detectDeviceProfile,
  getStorageStatus,
  StorageStatus,
} from '../utils/deviceProfile';

interface SettingsModalProps {
  settings: AppSettings;
  notesCount: number;
  isOnline: boolean;
  cachedModels: Record<WhisperModelId, boolean>;
  modelState: ModelProgressState;
  onUpdateSettings: (patch: Partial<AppSettings>) => void;
  onDownloadModel: (modelId: WhisperModelId) => void;
  onClearModelCache: () => void;
  onExportBackup: () => void;
  onImportBackup: (file: File) => void;
  onClose: () => void;
}

export const SettingsModal: React.FC<SettingsModalProps> = ({
  settings,
  notesCount,
  isOnline,
  cachedModels,
  modelState,
  onUpdateSettings,
  onDownloadModel,
  onClearModelCache,
  onExportBackup,
  onImportBackup,
  onClose,
}) => {
  const backupInputRef = useRef<HTMLInputElement | null>(null);
  const device = useMemo(() => detectDeviceProfile(), []);
  const [storage, setStorage] = useState<StorageStatus | null>(null);

  useEffect(() => {
    getStorageStatus().then(setStorage).catch(() => {});
  }, [cachedModels]);

  const isSelectedCached = cachedModels[settings.selectedModel];
  const isDownloading = modelState.phase === 'downloading';

  const updateProfile = (patch: Partial<InspectorProfile>) => {
    onUpdateSettings({
      profile: { ...settings.profile, ...patch },
    });
  };

  const themeOptions: Array<{ id: ThemeMode; label: string; icon: React.ReactNode }> = [
    { id: 'auto', label: 'Авто', icon: <Monitor size={14} /> },
    { id: 'light', label: 'Светлая', icon: <Sun size={14} /> },
    { id: 'dark', label: 'Тёмная', icon: <Moon size={14} /> },
  ];

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-sheet" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <h3 className="modal-title">
            <Settings size={19} />
            Настройки
          </h3>
          <button className="icon-btn" onClick={onClose} aria-label="Закрыть">
            <X size={20} />
          </button>
        </div>

        <div className="modal-body">
          {/* Inspector Profile for official PDF/DOCX acts */}
          <div className="card-box">
            <h4 style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <UserCheck size={16} />
              Профиль осмотрщика (для шапки и подписи в акте)
            </h4>
            <div className="inline-learn-row">
              <label className="field-label" style={{ flex: 1 }}>
                Дистанция (ПЧ)
                <input
                  className="text-input"
                  placeholder="Напр. ПЧ-12"
                  value={settings.profile.division}
                  onChange={(e) => updateProfile({ division: e.target.value })}
                />
              </label>
              <label className="field-label" style={{ flex: 1 }}>
                Околоток / участок
                <input
                  className="text-input"
                  placeholder="Напр. ПД-3 / ИССО"
                  value={settings.profile.section}
                  onChange={(e) => updateProfile({ section: e.target.value })}
                />
              </label>
            </div>
            <div className="inline-learn-row">
              <label className="field-label" style={{ flex: 1 }}>
                Должность
                <input
                  className="text-input"
                  placeholder="Напр. Дорожный мастер (ПД)"
                  value={settings.profile.role}
                  onChange={(e) => updateProfile({ role: e.target.value })}
                />
              </label>
              <label className="field-label" style={{ flex: 1 }}>
                ФИО
                <input
                  className="text-input"
                  placeholder="Напр. Иванов И.И."
                  value={settings.profile.fullName}
                  onChange={(e) => updateProfile({ fullName: e.target.value })}
                />
              </label>
            </div>
          </div>

          {/* Theme selector */}
          <div className="card-box">
            <h4>Оформление и тема</h4>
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

          {/* Sound signal volume (0..100%, default 50%) */}
          <div className="card-box">
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <h4 style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                {settings.soundVolume > 0 ? <Volume2 size={16} /> : <VolumeX size={16} />}
                Звуковой сигнал старт / стоп
              </h4>
              <strong style={{ fontSize: 13, fontVariantNumeric: 'tabular-nums' }}>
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
                onClick={() => {
                  prepareBeepAudio();
                  playRecordBeep('start', settings.soundVolume);
                }}
                disabled={settings.soundVolume === 0}
              >
                Проверить
              </button>
            </div>
            <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
              Короткий сигнал при нажатии «Диктовать» и двойной сигнал после остановки.
            </div>
          </div>

          {/* Offline Whisper Model + iOS persistence info */}
          <div className="card-box">
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
              <h4 style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <HardDrive size={16} />
                Офлайн-распознавание (Whisper)
              </h4>
              <span className={`status-tag ${isOnline ? 'done' : 'pending'}`}>
                {isOnline ? <Wifi size={12} /> : <WifiOff size={12} />}
                {isOnline ? 'В сети' : 'Офлайн'}
              </span>
            </div>

            {device.isIOS && !device.isStandalone && (
              <div className="noise-warning">
                <AlertTriangle size={15} style={{ flexShrink: 0 }} />
                <span>
                  Добавьте сайт на экран «Домой» в Safari — иначе iPhone может очистить скачанную
                  модель через 7 дней.
                </span>
              </div>
            )}

            <div style={{ fontSize: 12.5, color: 'var(--text-muted)', lineHeight: 1.45 }}>
              Модель скачивается <strong>один раз по Wi-Fi</strong> и автоматически выгружается из
              ОЗУ при простое, чтобы не разряжать телефон.
              {storage && storage.usageMb !== null && (
                <>
                  {' '}
                  Занято: <strong>{storage.usageMb} МБ</strong>
                  {storage.persisted && ' · память защищена ✓'}
                </>
              )}
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              {WHISPER_MODELS.map((m) => {
                const selected = settings.selectedModel === m.id;
                const cached = cachedModels[m.id];
                const isRecommendedHere = m.id === device.recommendedModel;
                const showRamWarning =
                  m.id === 'onnx-community/whisper-small' && device.isSmallModelRisky;
                return (
                  <button
                    key={m.id}
                    type="button"
                    onClick={() => onUpdateSettings({ selectedModel: m.id })}
                    style={{
                      textAlign: 'left',
                      padding: '10px 12px',
                      borderRadius: 10,
                      border: `1.5px solid ${selected ? 'var(--accent)' : 'var(--border)'}`,
                      background: selected ? 'var(--accent-soft)' : 'var(--surface)',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 4,
                    }}
                  >
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 8,
                        fontWeight: 700,
                        fontSize: 13.5,
                        flexWrap: 'wrap',
                      }}
                    >
                      <span>
                        {m.shortName}
                        {isRecommendedHere ? ' ★ для этого устройства' : ''}
                      </span>
                      {cached && (
                        <span className="status-tag done">
                          <CheckCircle2 size={12} /> В памяти
                        </span>
                      )}
                    </div>
                    <div style={{ fontSize: 12, color: 'var(--text-muted)', lineHeight: 1.35 }}>
                      {m.description}
                    </div>
                    {showRamWarning && (
                      <div style={{ fontSize: 11.5, color: 'var(--danger)', fontWeight: 600 }}>
                        ⚠ Требует много ОЗУ — на слабых Android и iPhone может перезагружать вкладку.
                      </div>
                    )}
                  </button>
                );
              })}
            </div>

            {isDownloading && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12 }}>
                  <span>Загрузка {modelState.currentFile || 'модели'}...</span>
                  <strong>{modelState.percent}%</strong>
                </div>
                <div className="progress-track">
                  <div className="progress-fill" style={{ width: `${modelState.percent}%` }} />
                </div>
              </div>
            )}

            {modelState.phase === 'error' && modelState.errorMessage && (
              <div style={{ fontSize: 12, color: 'var(--danger)' }}>{modelState.errorMessage}</div>
            )}

            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <button
                className="btn-primary"
                style={{ flex: 1, height: 42 }}
                disabled={isDownloading || (!isOnline && !isSelectedCached)}
                onClick={() => onDownloadModel(settings.selectedModel)}
              >
                {isDownloading ? (
                  <>
                    <Loader2 size={16} className="spin" /> Загрузка ({modelState.percent}%)...
                  </>
                ) : isSelectedCached ? (
                  <>
                    <CheckCircle2 size={16} /> Модель установлена (прогреть)
                  </>
                ) : (
                  <>
                    <Download size={16} /> Скачать офлайн-модель
                  </>
                )}
              </button>

              {(cachedModels['onnx-community/whisper-small'] ||
                cachedModels['onnx-community/whisper-base'] ||
                cachedModels['onnx-community/whisper-tiny']) && (
                <button
                  className="btn-danger-soft"
                  style={{ height: 42 }}
                  disabled={isDownloading}
                  onClick={() => {
                    if (window.confirm('Удалить скачанную офлайн-модель из памяти телефона?')) {
                      onClearModelCache();
                    }
                  }}
                >
                  <Trash2 size={15} />
                  Удалить кэш
                </button>
              )}
            </div>
          </div>

          {/* Dictionary & Wind filter preferences */}
          <div className="card-box">
            <div className="toggle-row">
              <div className="toggle-text">
                <strong>Автоисправление путейским словарём</strong>
                <span>ВСП, ИССО (мосты/трубы), земполотно, ПШ/ПШВ, км/ПК, ДКР и ваш словарь</span>
              </div>
              <button
                type="button"
                className={`switch ${settings.autoCorrect ? 'on' : ''}`}
                onClick={() => onUpdateSettings({ autoCorrect: !settings.autoCorrect })}
              />
            </div>

            <div className="toggle-row">
              <div className="toggle-text">
                <strong>Усиленный фильтр ветра и поездов</strong>
                <span>Также можно включать в 1 нажатие иконкой ветра прямо в редакторе</span>
              </div>
              <button
                type="button"
                className={`switch ${settings.windFilter ? 'on' : ''}`}
                onClick={() => onUpdateSettings({ windFilter: !settings.windFilter })}
              />
            </div>
          </div>

          {/* Full Inspection Journal Backup (JSON) */}
          <div className="card-box">
            <h4 style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <Database size={16} />
              Резервная копия журнала осмотров ({notesCount})
            </h4>
            <div style={{ fontSize: 12.5, color: 'var(--text-muted)', lineHeight: 1.4 }}>
              Сохраните все осмотры и настройки в файл JSON, чтобы не потерять архив при смене
              телефона или очистке браузера.
            </div>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <button
                type="button"
                className="btn-secondary"
                style={{ flex: 1, height: 40 }}
                onClick={onExportBackup}
              >
                <ShieldCheck size={16} />
                Сохранить копию
              </button>
              <button
                type="button"
                className="btn-secondary"
                style={{ flex: 1, height: 40 }}
                onClick={() => backupInputRef.current?.click()}
              >
                <Upload size={16} />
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

          {/* Install guide */}
          <div className="card-box">
            <h4 style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <Smartphone size={16} />
              Установка на телефон (как приложение)
            </h4>
            <div style={{ fontSize: 12.5, lineHeight: 1.5, color: 'var(--text-secondary)' }}>
              <strong>iPhone (Safari):</strong> «Поделиться» → <strong>«На экран „Домой“»</strong> → открыть с иконки по Wi-Fi и один раз скачать модель.
              <br />
              <strong>Android (Chrome):</strong> меню <strong>⋮</strong> → <strong>«Установить приложение»</strong> → один раз скачать модель по Wi-Fi.
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
