export interface RecordingMetrics {
  /** Normalized speech/input level 0..1 */
  level: number;
  /** True when sustained clipping or heavy wind rumble is detected */
  highNoise: boolean;
}

export interface ActiveRecorder {
  stop: () => Promise<{ blob: Blob; mimeType: string; durationSec: number }>;
  cancel: () => void;
}

export interface CleanedWhisperAudio {
  pcm: Float32Array;
  hasSpeech: boolean;
}

const PREFERRED_MIME_TYPES = [
  'audio/webm;codecs=opus',
  'audio/webm',
  'audio/mp4',
  'audio/ogg;codecs=opus',
];

function getAudioContextCtor(): typeof AudioContext {
  return (
    window.AudioContext ||
    (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext
  );
}

// Single shared AudioContext for start/stop chimes (prevents iOS 4-context limit exhaustion)
let sharedBeepCtx: AudioContext | null = null;

function getSharedBeepCtx(): AudioContext | null {
  try {
    if (!sharedBeepCtx || sharedBeepCtx.state === 'closed') {
      const Ctor = getAudioContextCtor();
      sharedBeepCtx = new Ctor();
    }
    if (sharedBeepCtx.state === 'suspended') {
      sharedBeepCtx.resume().catch(() => {});
    }
    return sharedBeepCtx;
  } catch {
    return null;
  }
}

/**
 * Call synchronously inside a click handler BEFORE any await so iOS Safari unlocks audio playback.
 */
export function prepareBeepAudio(): void {
  getSharedBeepCtx();
}

/**
 * Synthesizes a clean offline start/stop confirmation chime (plus Android haptic tap).
 * Volume is 0..100 (default 50). 0 = muted.
 */
export function playRecordBeep(kind: 'start' | 'stop', volumePercent: number): void {
  const clamped = Math.max(0, Math.min(100, volumePercent));

  if (typeof navigator !== 'undefined' && 'vibrate' in navigator) {
    try {
      navigator.vibrate(kind === 'start' ? 35 : [25, 45, 25]);
    } catch {
      // Ignore iOS / unsupported vibrate
    }
  }

  if (clamped <= 0) return;

  const ctx = getSharedBeepCtx();
  if (!ctx) return;

  try {
    const now = ctx.currentTime;
    const peakGain = (clamped / 100) * 0.28;

    const scheduleTone = (freq: number, startOffset: number, dur: number) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(freq, now + startOffset);
      gain.gain.setValueAtTime(0.0001, now + startOffset);
      gain.gain.linearRampToValueAtTime(peakGain, now + startOffset + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + startOffset + dur);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + startOffset);
      osc.stop(now + startOffset + dur + 0.02);
    };

    if (kind === 'start') {
      scheduleTone(660, 0, 0.085);
      scheduleTone(880, 0.07, 0.1);
    } else {
      scheduleTone(780, 0, 0.08);
      scheduleTone(520, 0.09, 0.12);
    }
  } catch {
    // Non-fatal
  }
}

export function pickSupportedMimeType(): string {
  if (typeof MediaRecorder === 'undefined') return '';
  for (const type of PREFERRED_MIME_TYPES) {
    try {
      if (MediaRecorder.isTypeSupported(type)) {
        return type;
      }
    } catch {
      // Ignore Safari quirks
    }
  }
  return '';
}

/**
 * Starts microphone recording optimized for both iOS Safari (whole MP4 container, no timeslice)
 * and budget Android (32 kbps Opus, throttled 12 Hz metrics to avoid 60 FPS CPU load).
 */
export async function startAudioRecording(
  onMetrics?: (metrics: RecordingMetrics) => void
): Promise<ActiveRecorder> {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    throw new Error(
      'Доступ к микрофону недоступен. Откройте приложение по HTTPS или через localhost.'
    );
  }

  const stream = await navigator.mediaDevices.getUserMedia({
    audio: {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
      channelCount: 1,
    },
  });

  const mimeType = pickSupportedMimeType();
  let recorder: MediaRecorder;
  try {
    const opts: MediaRecorderOptions = { audioBitsPerSecond: 32000 };
    if (mimeType) opts.mimeType = mimeType;
    try {
      recorder = new MediaRecorder(stream, opts);
    } catch {
      recorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
    }
  } catch (err) {
    // Never leak microphone track if MediaRecorder construction fails
    stream.getTracks().forEach((t) => t.stop());
    throw err;
  }

  const chunks: BlobPart[] = [];
  const startedAt = Date.now();

  recorder.ondataavailable = (ev) => {
    if (ev.data && ev.data.size > 0) {
      chunks.push(ev.data);
    }
  };

  let rafId = 0;
  let audioCtx: AudioContext | null = null;
  if (onMetrics) {
    try {
      const AudioCtx = getAudioContextCtor();
      audioCtx = new AudioCtx();
      if (audioCtx.state === 'suspended') {
        audioCtx.resume().catch(() => {});
      }
      const source = audioCtx.createMediaStreamSource(stream);
      const analyser = audioCtx.createAnalyser();
      analyser.fftSize = 256;
      source.connect(analyser);
      const timeData = new Uint8Array(analyser.frequencyBinCount);
      const freqData = new Uint8Array(analyser.frequencyBinCount);

      let loudFrames = 0;
      let lastReport = 0;

      const tick = (ts: number) => {
        // Throttle to ~12 Hz to keep weak Android CPUs cool and responsive
        if (ts - lastReport >= 80) {
          lastReport = ts;
          analyser.getByteTimeDomainData(timeData);
          analyser.getByteFrequencyData(freqData);

          let sumSquares = 0;
          let peak = 0;
          for (let i = 0; i < timeData.length; i++) {
            const norm = Math.abs((timeData[i] - 128) / 128);
            sumSquares += norm * norm;
            if (norm > peak) peak = norm;
          }
          const rms = Math.sqrt(sumSquares / timeData.length);
          const lowEnergy = (freqData[0] + freqData[1] + freqData[2] + freqData[3]) / 4;

          if (peak > 0.92 || (lowEnergy > 185 && rms > 0.25)) {
            loudFrames = Math.min(10, loudFrames + 1);
          } else {
            loudFrames = Math.max(0, loudFrames - 1);
          }

          onMetrics({
            level: Math.min(1, rms * 3.5),
            highNoise: loudFrames >= 4,
          });
        }
        rafId = requestAnimationFrame(tick);
      };
      rafId = requestAnimationFrame(tick);
    } catch {
      if (audioCtx) {
        audioCtx.close().catch(() => {});
        audioCtx = null;
      }
    }
  }

  const cleanup = () => {
    if (rafId) cancelAnimationFrame(rafId);
    stream.getTracks().forEach((t) => t.stop());
    if (audioCtx) {
      audioCtx.close().catch(() => {});
      audioCtx = null;
    }
  };

  try {
    // CRITICAL iOS Safari fix: do NOT pass timeslice for audio/mp4 (avoids fragmented EncodingError)
    const isMp4 = (recorder.mimeType || mimeType).toLowerCase().includes('mp4');
    if (isMp4) {
      recorder.start();
    } else {
      recorder.start(1000);
    }
  } catch (err) {
    cleanup();
    throw err;
  }

  return {
    stop: () =>
      new Promise((resolve, reject) => {
        recorder.onstop = () => {
          const durationSec = Math.max(1, Math.round((Date.now() - startedAt) / 1000));
          const actualMime = recorder.mimeType || mimeType || 'audio/mp4';
          const blob = new Blob(chunks, { type: actualMime });
          cleanup();
          resolve({ blob, mimeType: actualMime, durationSec });
        };
        recorder.onerror = (ev) => {
          cleanup();
          reject(ev);
        };
        if (recorder.state !== 'inactive') {
          // Give 160ms tail margin so the very last syllable isn't clipped when tapping Stop
          window.setTimeout(() => {
            if (recorder.state !== 'inactive') {
              recorder.stop();
            }
          }, 160);
        } else {
          cleanup();
          reject(new Error('Запись уже остановлена'));
        }
      }),
    cancel: () => {
      recorder.onstop = null;
      if (recorder.state !== 'inactive') {
        try {
          recorder.stop();
        } catch {
          // ignore
        }
      }
      cleanup();
    },
  };
}

/**
 * Trims noisy/silent edges, adds 200ms trailing zero-padding (prevents Whisper clipping last word),
 * and gently normalizes quiet recordings.
 */
function trimAndNormalizePcm(pcm: Float32Array, sampleRate = 16000): CleanedWhisperAudio {
  const frameSize = Math.round(sampleRate * 0.02); // 20ms frames
  const totalFrames = Math.floor(pcm.length / frameSize);
  if (totalFrames === 0) {
    return { pcm, hasSpeech: false };
  }

  const frameRms = new Float32Array(totalFrames);
  let maxRms = 0;
  let sumRms = 0;

  for (let f = 0; f < totalFrames; f++) {
    let sq = 0;
    const offset = f * frameSize;
    for (let i = 0; i < frameSize; i++) {
      const s = pcm[offset + i];
      sq += s * s;
    }
    const rms = Math.sqrt(sq / frameSize);
    frameRms[f] = rms;
    sumRms += rms;
    if (rms > maxRms) maxRms = rms;
  }

  if (maxRms < 0.005) {
    return { pcm, hasSpeech: false };
  }

  const avgRms = sumRms / totalFrames;
  const threshold = Math.max(0.008, Math.min(maxRms * 0.18, avgRms * 0.7));

  let firstActive = 0;
  let lastActive = totalFrames - 1;

  while (firstActive < totalFrames && frameRms[firstActive] < threshold) firstActive++;
  while (lastActive > firstActive && frameRms[lastActive] < threshold) lastActive--;

  if (firstActive >= totalFrames) {
    return { pcm, hasSpeech: false };
  }

  const padFrames = 18; // ~360ms around speech
  const startSample = Math.max(0, (firstActive - padFrames) * frameSize);
  const endSample = Math.min(pcm.length, (lastActive + padFrames + 1) * frameSize);
  const tailSilenceSamples = Math.round(sampleRate * 0.2); // 200ms trailing silence for clean Whisper EOS
  const activeLen = endSample - startSample;

  const output = new Float32Array(activeLen + tailSilenceSamples);
  output.set(pcm.subarray(startSample, endSample), 0);

  let peak = 0;
  for (let i = 0; i < activeLen; i++) {
    const a = Math.abs(output[i]);
    if (a > peak) peak = a;
  }

  if (peak > 0.001 && peak < 0.55) {
    const gain = Math.min(2.8, 0.8 / peak);
    for (let i = 0; i < activeLen; i++) {
      output[i] = Math.max(-1, Math.min(1, output[i] * gain));
    }
  }

  return { pcm: output, hasSpeech: true };
}

/**
 * Low-RAM decoder: decodes directly at 16 kHz where supported, avoids duplicate channel/buffer copies,
 * and applies gentle 75 Hz filter (or optional 120–6500 Hz wind filter).
 */
export async function decodeAndCleanForWhisper(
  blob: Blob,
  windFilter = false
): Promise<CleanedWhisperAudio> {
  if (!blob || blob.size < 100) {
    return { pcm: new Float32Array(0), hasSpeech: false };
  }

  const arrayBuffer = await blob.arrayBuffer();
  const AudioCtx = getAudioContextCtor();
  const targetSampleRate = 16000;

  // Prefer native 16 kHz AudioContext (cuts RAM peak 3x vs 48 kHz) with safe Safari fallback
  let audioCtx: AudioContext;
  try {
    audioCtx = new AudioCtx({ sampleRate: targetSampleRate });
  } catch {
    audioCtx = new AudioCtx();
  }

  try {
    const decoded = await audioCtx.decodeAudioData(arrayBuffer);

    // If stereo/multi-channel, mix down in-place into channel 0 to avoid extra Float32Array allocation
    const ch0 = decoded.getChannelData(0);
    if (decoded.numberOfChannels > 1) {
      const numChannels = decoded.numberOfChannels;
      for (let i = 0; i < ch0.length; i++) {
        let sum = ch0[i];
        for (let ch = 1; ch < numChannels; ch++) {
          sum += decoded.getChannelData(ch)[i];
        }
        ch0[i] = sum / numChannels;
      }
    }

    // Fast path when already 16 kHz and windFilter is OFF
    if (decoded.sampleRate === targetSampleRate && !windFilter) {
      return trimAndNormalizePcm(ch0, targetSampleRate);
    }

    // OfflineAudioContext resampling + optional wind filter (no extra monoBuffer copy when already mono!)
    try {
      const OfflineCtor =
        window.OfflineAudioContext ||
        (window as unknown as { webkitOfflineAudioContext: typeof OfflineAudioContext })
          .webkitOfflineAudioContext;

      if (OfflineCtor) {
        const frameCount = Math.max(1, Math.ceil(decoded.duration * targetSampleRate));
        const offline = new OfflineCtor(1, frameCount, targetSampleRate);
        const source = offline.createBufferSource();
        source.buffer = decoded;

        if (windFilter) {
          const highPass = offline.createBiquadFilter();
          highPass.type = 'highpass';
          highPass.frequency.value = 120;
          highPass.Q.value = 0.8;

          const lowPass = offline.createBiquadFilter();
          lowPass.type = 'lowpass';
          lowPass.frequency.value = 6500;
          lowPass.Q.value = 0.7;

          const compressor = offline.createDynamicsCompressor();
          compressor.threshold.value = -20;
          compressor.knee.value = 20;
          compressor.ratio.value = 3;
          compressor.attack.value = 0.008;
          compressor.release.value = 0.2;

          source.connect(highPass);
          highPass.connect(lowPass);
          lowPass.connect(compressor);
          compressor.connect(offline.destination);
        } else {
          const gentleHighPass = offline.createBiquadFilter();
          gentleHighPass.type = 'highpass';
          gentleHighPass.frequency.value = 75;
          gentleHighPass.Q.value = 0.7;
          source.connect(gentleHighPass);
          gentleHighPass.connect(offline.destination);
        }

        source.start(0);
        const rendered = await offline.startRendering();
        return trimAndNormalizePcm(rendered.getChannelData(0), targetSampleRate);
      }
    } catch {
      // Fallback to linear resampling below
    }

    if (decoded.sampleRate === targetSampleRate) {
      return trimAndNormalizePcm(ch0, targetSampleRate);
    }

    const ratio = decoded.sampleRate / targetSampleRate;
    const newLength = Math.max(1, Math.round(ch0.length / ratio));
    const resampled = new Float32Array(newLength);
    for (let i = 0; i < newLength; i++) {
      const srcIdx = i * ratio;
      const idx0 = Math.floor(srcIdx);
      const idx1 = Math.min(idx0 + 1, ch0.length - 1);
      const frac = srcIdx - idx0;
      resampled[i] = ch0[idx0] * (1 - frac) + ch0[idx1] * frac;
    }
    return trimAndNormalizePcm(resampled, targetSampleRate);
  } finally {
    await audioCtx.close().catch(() => {});
  }
}

export function formatDuration(seconds: number): string {
  const mins = Math.floor(seconds / 60);
  const secs = Math.floor(seconds % 60);
  return `${mins}:${secs.toString().padStart(2, '0')}`;
}
