import { env, pipeline, type AutomaticSpeechRecognitionPipeline } from '@huggingface/transformers';

type WorkerRequest =
  | {
      type: 'load';
      modelId: string;
      baseUrl: string;
      localOnly?: boolean;
    }
  | {
      type: 'transcribe';
      requestId: string;
      modelId: string;
      baseUrl: string;
      audio: Float32Array;
      prompt?: string;
      localOnly?: boolean;
    };

export type WorkerResponse =
  | {
      type: 'progress';
      modelId: string;
      status: string;
      file?: string;
      progress?: number;
      loaded?: number;
      total?: number;
    }
  | {
      type: 'ready';
      modelId: string;
    }
  | {
      type: 'result';
      requestId: string;
      text: string;
    }
  | {
      type: 'error';
      requestId?: string;
      message: string;
    };

let currentModelId: string | null = null;
let transcriber: AutomaticSpeechRecognitionPipeline | null = null;
let loadingPromise: Promise<AutomaticSpeechRecognitionPipeline> | null = null;

// Cache encoded prompt tokens for fast reuse across utterances
let cachedPromptKey = '';
let cachedPromptTokens: number[] | null = null;

function configureOfflineEnv(baseUrl: string) {
  const normalizedBase = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`;
  env.allowLocalModels = false;
  env.useBrowserCache = true;
  env.allowRemoteModels = true;

  if (env.backends.onnx?.wasm) {
    env.backends.onnx.wasm.wasmPaths = {
      mjs: `${normalizedBase}ort/ort-wasm-simd-threaded.mjs`,
      wasm: `${normalizedBase}ort/ort-wasm-simd-threaded.wasm`,
    };
    env.backends.onnx.wasm.proxy = false;
    env.backends.onnx.wasm.numThreads =
      typeof SharedArrayBuffer !== 'undefined' && self.crossOriginIsolated ? 2 : 1;
  }
}

async function ensurePipeline(
  modelId: string,
  baseUrl: string,
  localOnly = false
): Promise<AutomaticSpeechRecognitionPipeline> {
  configureOfflineEnv(baseUrl);

  if (transcriber && currentModelId === modelId) {
    return transcriber;
  }

  if (loadingPromise && currentModelId === modelId) {
    return loadingPromise;
  }

  if (transcriber) {
    try {
      await transcriber.dispose();
    } catch {
      // ignore dispose errors
    }
    transcriber = null;
  }

  cachedPromptKey = '';
  cachedPromptTokens = null;
  currentModelId = modelId;

  loadingPromise = (async () => {
    const pipe = await pipeline('automatic-speech-recognition', modelId, {
      dtype: 'q8',
      device: 'wasm',
      local_files_only: localOnly,
      progress_callback: (info: Record<string, unknown>) => {
        const msg: WorkerResponse = {
          type: 'progress',
          modelId,
          status: String(info.status ?? 'loading'),
          file: typeof info.file === 'string' ? info.file : undefined,
          progress: typeof info.progress === 'number' ? info.progress : undefined,
          loaded: typeof info.loaded === 'number' ? info.loaded : undefined,
          total: typeof info.total === 'number' ? info.total : undefined,
        };
        self.postMessage(msg);
      },
    });
    transcriber = pipe;
    return pipe;
  })();

  try {
    const readyPipe = await loadingPromise;
    self.postMessage({ type: 'ready', modelId } satisfies WorkerResponse);
    return readyPipe;
  } catch (err) {
    currentModelId = null;
    loadingPromise = null;
    throw err;
  } finally {
    loadingPromise = null;
  }
}

/**
 * Builds native Whisper <|startofprev|> decoder_input_ids for Russian railway vocabulary biasing.
 */
function buildInitTokensWithPrompt(
  pipe: AutomaticSpeechRecognitionPipeline,
  promptText?: string
): number[] | null {
  try {
    const tokenizer = pipe.tokenizer as unknown as {
      convert_tokens_to_ids?: (tok: string) => number;
      encode?: (text: string, opts?: { add_special_tokens?: boolean }) => number[];
    };
    if (!tokenizer?.convert_tokens_to_ids || !tokenizer?.encode) return null;

    const sotId = tokenizer.convert_tokens_to_ids('<|startoftranscript|>');
    const ruId = tokenizer.convert_tokens_to_ids('<|ru|>');
    const transcribeId = tokenizer.convert_tokens_to_ids('<|transcribe|>');
    const noTimestampsId = tokenizer.convert_tokens_to_ids('<|notimestamps|>');
    const startOfPrevId = tokenizer.convert_tokens_to_ids('<|startofprev|>');

    if (
      !Number.isFinite(sotId) ||
      !Number.isFinite(ruId) ||
      !Number.isFinite(transcribeId) ||
      !Number.isFinite(noTimestampsId) ||
      sotId < 0 ||
      ruId < 0
    ) {
      return null;
    }

    const baseHeader = [sotId, ruId, transcribeId, noTimestampsId];

    if (!promptText || !promptText.trim() || !Number.isFinite(startOfPrevId) || startOfPrevId < 0) {
      return baseHeader;
    }

    const cacheKey = `${currentModelId}::${promptText}`;
    if (cachedPromptKey === cacheKey && cachedPromptTokens) {
      return cachedPromptTokens;
    }

    const encodedPrompt = tokenizer
      .encode(promptText.trim(), { add_special_tokens: false })
      .slice(0, 75);

    const fullInit =
      encodedPrompt.length > 0
        ? [startOfPrevId, ...encodedPrompt, ...baseHeader]
        : baseHeader;

    cachedPromptKey = cacheKey;
    cachedPromptTokens = fullInit;
    return fullInit;
  } catch {
    return null;
  }
}

/**
 * Splits audio > 29.5s on low-energy pause points between 20s and 28s so words aren't cut in half.
 */
function splitAudioByPauses(audio: Float32Array, sampleRate = 16000): Float32Array[] {
  const maxChunkSamples = Math.floor(29.5 * sampleRate);
  if (audio.length <= maxChunkSamples) {
    return [audio];
  }

  const chunks: Float32Array[] = [];
  const minCutOffset = Math.floor(20 * sampleRate);
  const maxCutOffset = Math.floor(28 * sampleRate);
  const overlapSamples = Math.floor(0.25 * sampleRate);
  const rmsWindow = Math.floor(0.05 * sampleRate); // 50ms energy scan

  let cursor = 0;
  while (cursor < audio.length) {
    const remaining = audio.length - cursor;
    if (remaining <= maxChunkSamples) {
      chunks.push(audio.subarray(cursor));
      break;
    }

    const searchStart = cursor + minCutOffset;
    const searchEnd = Math.min(audio.length - rmsWindow, cursor + maxCutOffset);
    let bestCut = searchEnd;
    let bestEnergy = Infinity;

    for (let pos = searchStart; pos < searchEnd; pos += rmsWindow) {
      let sq = 0;
      for (let i = 0; i < rmsWindow; i++) {
        const s = audio[pos + i];
        sq += s * s;
      }
      if (sq < bestEnergy) {
        bestEnergy = sq;
        bestCut = pos + Math.floor(rmsWindow / 2);
      }
    }

    chunks.push(audio.subarray(cursor, bestCut));
    cursor = Math.max(cursor + minCutOffset, bestCut - overlapSamples);
  }

  return chunks;
}

/**
 * Runs Whisper decoding WITHOUT no_repeat_ngram_size (which broke Russian BPE words),
 * using dynamic max_new_tokens and native <|startofprev|> railway vocabulary prompting.
 */
async function transcribeWithRailwayPrompt(
  pipe: AutomaticSpeechRecognitionPipeline,
  audio: Float32Array,
  promptText?: string
): Promise<string> {
  const initTokens = buildInitTokensWithPrompt(pipe, promptText);
  const processor = pipe.processor as unknown as (
    aud: Float32Array
  ) => Promise<{ input_features: unknown }>;
  const model = pipe.model as unknown as {
    generate: (kwargs: Record<string, unknown>) => Promise<{ [0]: { tolist: () => number[] } }>;
  };
  const tokenizer = pipe.tokenizer as unknown as {
    decode: (ids: number[], opts?: { skip_special_tokens?: boolean }) => string;
  };

  if (initTokens && processor && model?.generate && tokenizer?.decode) {
    try {
      const chunks = splitAudioByPauses(audio, 16000);
      const parts: string[] = [];

      for (const chunk of chunks) {
        const chunkSec = chunk.length / 16000;
        const maxNewTokens = Math.min(384, Math.max(48, Math.ceil(chunkSec * 14) + 24));
        const features = await processor(chunk);
        const generated = await model.generate({
          inputs: features.input_features,
          decoder_input_ids: initTokens,
          max_new_tokens: maxNewTokens,
          do_sample: false,
          num_beams: 1,
        });

        const tokenRow = generated[0].tolist().map((n) => Number(n));
        // Strip the injected prompt + header prefix tokens
        const outputOnly =
          tokenRow.length > initTokens.length ? tokenRow.slice(initTokens.length) : tokenRow;
        const decoded = tokenizer.decode(outputOnly, { skip_special_tokens: true }).trim();
        if (decoded) parts.push(decoded);
      }

      return parts.join(' ').trim();
    } catch {
      // Fall back cleanly to standard pipeline below
    }
  }

  // Fallback path (still without no_repeat_ngram_size: 3!)
  const durationSec = audio.length / 16000;
  const maxNewTokens = Math.min(384, Math.max(48, Math.ceil(durationSec * 14) + 24));
  const output = await pipe(audio, {
    language: 'russian',
    task: 'transcribe',
    max_new_tokens: maxNewTokens,
    ...(durationSec > 29.5 ? { chunk_length_s: 28, stride_length_s: 5 } : {}),
  });

  return Array.isArray(output)
    ? output.map((item) => item.text).join(' ').trim()
    : (output.text ?? '').trim();
}

self.addEventListener('message', async (event: MessageEvent<WorkerRequest>) => {
  const msg = event.data;

  try {
    if (msg.type === 'load') {
      await ensurePipeline(msg.modelId, msg.baseUrl, Boolean(msg.localOnly));
      return;
    }

    if (msg.type === 'transcribe') {
      const pipe = await ensurePipeline(msg.modelId, msg.baseUrl, Boolean(msg.localOnly));
      const text = await transcribeWithRailwayPrompt(pipe, msg.audio, msg.prompt);

      self.postMessage({
        type: 'result',
        requestId: msg.requestId,
        text,
      } satisfies WorkerResponse);
    }
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    let friendly = rawMsg;
    if (/failed to fetch|networkerror|offline|load failed/i.test(rawMsg)) {
      friendly =
        'Офлайн-модель ещё не загружена в память телефона. Подключитесь к Wi-Fi один раз и нажмите «Скачать офлайн-модель».';
    }
    self.postMessage({
      type: 'error',
      requestId: msg.type === 'transcribe' ? msg.requestId : undefined,
      message: friendly,
    } satisfies WorkerResponse);
  }
});
