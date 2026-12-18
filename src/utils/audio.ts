function getAudioContextCtor(): typeof AudioContext {
  return (
    window.AudioContext ||
    (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext
  );
}

// Single shared AudioContext for start/stop chimes (safe on iOS Safari)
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
 * Call synchronously inside a click handler so iOS Safari unlocks audio playback.
 */
export function prepareBeepAudio(): void {
  getSharedBeepCtx();
}

/**
 * Plays a short start/stop confirmation chime (plus Android haptic tap).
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

export function formatDuration(seconds: number): string {
  const mins = Math.floor(seconds / 60);
  const secs = Math.floor(seconds % 60);
  return `${mins}:${secs.toString().padStart(2, '0')}`;
}
