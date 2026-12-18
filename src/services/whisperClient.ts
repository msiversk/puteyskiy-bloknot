import type { WhisperModelId } from '../storage/db';
import type { WorkerResponse } from '../workers/whisper.worker';
import {
  detectDeviceProfile,
  getStorageStatus,
  requestPersistentStorage,
} from '../utils/deviceProfile';

export interface ModelMeta {
  id: WhisperModelId;
  name: string;
  shortName: string;
  sizeLabel: string;
  approxMb: number;
  description: string;
}

export const WHISPER_MODELS: ModelMeta[] = [
  {
    id: 'onnx-community/whisper-small',
    name: 'Точная (русский, для мощных телефонов и ПК)',
    shortName: 'Точная (~237 МБ)',
    sizeLabel: '~237 МБ',
    approxMb: 237,
    description:
      'Максимальная точность на русской путейской терминологии. Рекомендуется при 6+ ГБ ОЗУ.',
  },
  {
    id: 'onnx-community/whisper-base',
    name: 'Средняя (рекомендуется для iPhone и Android 3–4 ГБ)',
    shortName: 'Средняя (~73 МБ)',
    sizeLabel: '~73 МБ',
    approxMb: 73,
    description:
      'Оптимальный баланс точности и памяти. Стабильно работает на iPhone и большинстве Android.',
  },
  {
    id: 'onnx-community/whisper-tiny',
    name: 'Лёгкая (для слабых Android 2 ГБ)',
    shortName: 'Лёгкая (~39 МБ)',
    sizeLabel: '~39 МБ',
    approxMb: 39,
    description:
      'Минимум памяти и быстрая расшифровка на бюджетных смартфонах.',
  },
];

export interface ModelProgressState {
  phase: 'idle' | 'downloading' | 'ready' | 'error';
  modelId: WhisperModelId | null;
  percent: number;
  currentFile?: string;
  errorMessage?: string;
}

type ProgressListener = (state: ModelProgressState) => void;

const TRANSFORMERS_CACHE_NAME = 'transformers-cache';
const TRANSCRIBE_TIMEOUT_MS = 90_000;

/**
 * Checks browser Cache API in ONE single open() call for all 3 Whisper models.
 */
export async function getCachedModelsMap(): Promise<Record<WhisperModelId, boolean>> {
  const result: Record<WhisperModelId, boolean> = {
    'onnx-community/whisper-small': false,
    'onnx-community/whisper-base': false,
    'onnx-community/whisper-tiny': false,
  };

  if (typeof caches === 'undefined') return result;

  try {
    const cache = await caches.open(TRANSFORMERS_CACHE_NAME);
    const keys = await cache.keys();
    const urls = keys.map((req) => req.url);

    for (const id of Object.keys(result) as WhisperModelId[]) {
      const hasEncoder = urls.some((u) => u.includes(id) && u.includes('encoder_model'));
      const hasDecoder = urls.some((u) => u.includes(id) && u.includes('decoder_model'));
      const hasConfig = urls.some((u) => u.includes(id) && u.includes('config.json'));
      result[id] = hasEncoder && hasDecoder && hasConfig;
    }
  } catch {
    // ignore
  }

  return result;
}

export async function clearOfflineModelCache(): Promise<void> {
  if (typeof caches === 'undefined') return;
  await caches.delete(TRANSFORMERS_CACHE_NAME);
}

class WhisperClient {
  private worker: Worker | null = null;
  private activeModelId: WhisperModelId | null = null;
  private listeners = new Set<ProgressListener>();
  private pending = new Map<
    string,
    { resolve: (text: string) => void; reject: (err: Error) => void; timer: number }
  >();
  private loadResolvers: Array<{ resolve: () => void; reject: (err: Error) => void }> = [];
  private fileProgress = new Map<string, { loaded: number; total: number }>();

  private idleTimer: number | null = null;
  private bgUnloadTimer: number | null = null;
  private lastEmitTime = 0;
  private lastEmitPercent = -1;

  public state: ModelProgressState = {
    phase: 'idle',
    modelId: null,
    percent: 0,
  };

  constructor() {
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden') {
          this.scheduleBackgroundUnload();
        } else {
          this.clearBackgroundUnload();
        }
      });
    }
  }

  private getBaseUrl(): string {
    return new URL(import.meta.env.BASE_URL, window.location.href).href;
  }

  private emit(next: Partial<ModelProgressState>, force = true) {
    this.state = { ...this.state, ...next };
    const now = Date.now();
    if (
      !force &&
      now - this.lastEmitTime < 160 &&
      this.state.percent === this.lastEmitPercent
    ) {
      return;
    }
    this.lastEmitTime = now;
    this.lastEmitPercent = this.state.percent;
    this.listeners.forEach((cb) => cb(this.state));
  }

  public subscribe(listener: ProgressListener): () => void {
    this.listeners.add(listener);
    listener(this.state);
    return () => this.listeners.delete(listener);
  }

  /**
   * Releases WASM linear memory back to the OS via worker.terminate() after idle period.
   */
  private touchIdleTimer() {
    if (this.idleTimer) window.clearTimeout(this.idleTimer);
    const { idleUnloadMs } = detectDeviceProfile();
    this.idleTimer = window.setTimeout(() => {
      if (this.pending.size === 0 && this.state.phase !== 'downloading' && this.worker) {
        this.terminateWorkerQuietly();
      }
    }, idleUnloadMs);
  }

  private scheduleBackgroundUnload() {
    this.clearBackgroundUnload();
    this.bgUnloadTimer = window.setTimeout(() => {
      if (
        document.visibilityState === 'hidden' &&
        this.pending.size === 0 &&
        this.state.phase !== 'downloading' &&
        this.worker
      ) {
        this.terminateWorkerQuietly();
      }
    }, 35_000);
  }

  private clearBackgroundUnload() {
    if (this.bgUnloadTimer) {
      window.clearTimeout(this.bgUnloadTimer);
      this.bgUnloadTimer = null;
    }
  }

  private terminateWorkerQuietly() {
    if (this.idleTimer) {
      window.clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    if (this.worker) {
      this.worker.terminate();
      this.worker = null;
    }
    this.activeModelId = null;
    this.emit({ phase: 'idle', modelId: null, percent: 0, currentFile: undefined }, true);
  }

  private ensureWorker(): Worker {
    if (this.worker) return this.worker;

    const worker = new Worker(new URL('../workers/whisper.worker.ts', import.meta.url), {
      type: 'module',
    });

    worker.addEventListener('message', (event: MessageEvent<WorkerResponse>) => {
      const msg = event.data;

      if (msg.type === 'progress') {
        if (
          msg.file &&
          typeof msg.loaded === 'number' &&
          typeof msg.total === 'number' &&
          msg.total > 0
        ) {
          this.fileProgress.set(msg.file, { loaded: msg.loaded, total: msg.total });
          let sumLoaded = 0;
          let sumTotal = 0;
          this.fileProgress.forEach((v) => {
            sumLoaded += v.loaded;
            sumTotal += v.total;
          });
          const percent =
            sumTotal > 0 ? Math.min(99, Math.round((sumLoaded / sumTotal) * 100)) : 0;
          this.emit(
            {
              phase: 'downloading',
              modelId: msg.modelId as WhisperModelId,
              percent,
              currentFile: msg.file.split('/').pop(),
              errorMessage: undefined,
            },
            false
          );
        } else if (typeof msg.progress === 'number') {
          this.emit(
            {
              phase: 'downloading',
              modelId: msg.modelId as WhisperModelId,
              percent: Math.min(99, Math.round(msg.progress)),
              currentFile: msg.file?.split('/').pop(),
              errorMessage: undefined,
            },
            false
          );
        }
        return;
      }

      if (msg.type === 'ready') {
        this.activeModelId = msg.modelId as WhisperModelId;
        this.emit(
          {
            phase: 'ready',
            modelId: msg.modelId as WhisperModelId,
            percent: 100,
            currentFile: undefined,
            errorMessage: undefined,
          },
          true
        );
        const resolvers = this.loadResolvers.splice(0);
        resolvers.forEach((r) => r.resolve());
        this.touchIdleTimer();
        return;
      }

      if (msg.type === 'result') {
        const entry = this.pending.get(msg.requestId);
        if (entry) {
          window.clearTimeout(entry.timer);
          this.pending.delete(msg.requestId);
          entry.resolve(msg.text);
        }
        this.touchIdleTimer();
        return;
      }

      if (msg.type === 'error') {
        const err = new Error(msg.message);
        if (msg.requestId && this.pending.has(msg.requestId)) {
          const entry = this.pending.get(msg.requestId)!;
          window.clearTimeout(entry.timer);
          this.pending.delete(msg.requestId);
          entry.reject(err);
        } else {
          this.emit({ phase: 'error', errorMessage: msg.message }, true);
          const resolvers = this.loadResolvers.splice(0);
          resolvers.forEach((r) => r.reject(err));
        }
      }
    });

    worker.addEventListener('error', (ev) => {
      const err = new Error(
        ev.message || 'Нехватка памяти или сбой движка распознавания. Попробуйте более лёгкую модель.'
      );
      // Terminate and clear dead worker so subsequent calls recover cleanly
      worker.terminate();
      if (this.worker === worker) {
        this.worker = null;
        this.activeModelId = null;
      }
      this.emit({ phase: 'error', errorMessage: err.message }, true);
      this.loadResolvers.splice(0).forEach((r) => r.reject(err));
      this.pending.forEach((p) => {
        window.clearTimeout(p.timer);
        p.reject(err);
      });
      this.pending.clear();
    });

    this.worker = worker;
    return worker;
  }

  /**
   * Warms the local ORT WASM runtime into Workbox runtimeCaching while on Wi-Fi.
   */
  private async prewarmOrtRuntime(): Promise<void> {
    try {
      const base = this.getBaseUrl();
      const norm = base.endsWith('/') ? base : `${base}/`;
      await Promise.all([
        fetch(`${norm}ort/ort-wasm-simd-threaded.mjs`),
        fetch(`${norm}ort/ort-wasm-simd-threaded.wasm`),
      ]);
    } catch {
      // Non-fatal if offline and already cached
    }
  }

  public async loadModel(modelId: WhisperModelId, localOnly = false): Promise<void> {
    if (this.state.phase === 'ready' && this.activeModelId === modelId && this.worker) {
      this.touchIdleTimer();
      return;
    }

    // Check available disk space before downloading a fresh model
    if (!localOnly) {
      await requestPersistentStorage();
      const meta = WHISPER_MODELS.find((m) => m.id === modelId);
      const storage = await getStorageStatus();
      if (meta && storage.freeMb !== null && storage.freeMb < meta.approxMb * 1.4) {
        throw new Error(
          `Недостаточно свободной памяти (${storage.freeMb} МБ). Выберите более лёгкую модель или освободите место.`
        );
      }
      await this.prewarmOrtRuntime();
    }

    // Prevent parallel dual-model OOM race when switching models mid-download
    if (this.worker && this.activeModelId !== modelId && this.state.phase === 'downloading') {
      this.reset();
    }

    this.fileProgress.clear();
    this.emit(
      {
        phase: 'downloading',
        modelId,
        percent: 1,
        errorMessage: undefined,
      },
      true
    );

    const worker = this.ensureWorker();
    return new Promise((resolve, reject) => {
      this.loadResolvers.push({ resolve, reject });
      worker.postMessage({
        type: 'load',
        modelId,
        baseUrl: this.getBaseUrl(),
        localOnly,
      });
    });
  }

  public async transcribe(
    audio: Float32Array,
    modelId: WhisperModelId,
    localOnly = false,
    prompt?: string
  ): Promise<string> {
    if (this.idleTimer) {
      window.clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }

    // If switching models cleanly, terminate old worker first to free its WASM heap
    if (this.worker && this.activeModelId && this.activeModelId !== modelId) {
      this.terminateWorkerQuietly();
    }

    const worker = this.ensureWorker();
    const requestId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

    if (this.state.phase !== 'ready' || this.activeModelId !== modelId) {
      this.fileProgress.clear();
      this.emit(
        {
          phase: 'downloading',
          modelId,
          percent: 1,
          errorMessage: undefined,
        },
        true
      );
    }

    return new Promise((resolve, reject) => {
      const timer = window.setTimeout(() => {
        if (this.pending.has(requestId)) {
          this.pending.delete(requestId);
          this.reset();
          reject(
            new Error(
              'Превышено время расшифровки. Если на телефоне мало ОЗУ, выберите в Настройках модель «Средняя» или «Лёгкая».'
            )
          );
        }
      }, TRANSCRIBE_TIMEOUT_MS);

      this.pending.set(requestId, { resolve, reject, timer });

      const transferable =
        audio.byteOffset === 0 && audio.byteLength === audio.buffer.byteLength
          ? audio
          : new Float32Array(audio);

      worker.postMessage(
        {
          type: 'transcribe',
          requestId,
          modelId,
          baseUrl: this.getBaseUrl(),
          audio: transferable,
          prompt,
          localOnly,
        },
        [transferable.buffer]
      );
    });
  }

  public reset() {
    if (this.idleTimer) {
      window.clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    this.clearBackgroundUnload();
    if (this.worker) {
      this.worker.terminate();
      this.worker = null;
    }
    this.activeModelId = null;
    this.pending.forEach((p) => {
      window.clearTimeout(p.timer);
      p.reject(new Error('Операция отменена'));
    });
    this.pending.clear();
    this.loadResolvers.splice(0);
    this.fileProgress.clear();
    this.emit(
      { phase: 'idle', modelId: null, percent: 0, currentFile: undefined, errorMessage: undefined },
      true
    );
  }
}

export const whisperClient = new WhisperClient();
