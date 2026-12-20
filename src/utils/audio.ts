import { triggerHaptic } from './haptics';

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
      if (!Ctor) return null;
      sharedBeepCtx = new Ctor();
    }
    const state = sharedBeepCtx.state as string;
    if (state === 'suspended' || state === 'interrupted') {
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
 * Plays a short start/stop/auto-stop confirmation chime (plus Android haptic feedback).
 * Handles iOS Safari 'suspended' and post-phone-call 'interrupted' AudioContext states.
 * Volume is 0..100 (default 50). 0 = muted.
 */
export function playRecordBeep(
  kind: 'start' | 'stop' | 'autostop',
  volumePercent: number,
  vibrationEnabled = true
): void {
  const clamped = Math.max(0, Math.min(100, volumePercent));

  if (kind === 'autostop') {
    triggerHaptic([60, 80, 60, 80, 110], vibrationEnabled);
  } else {
    triggerHaptic(kind === 'start' ? 35 : [25, 45, 25], vibrationEnabled);
  }

  if (clamped <= 0) return;

  const ctx = getSharedBeepCtx();
  if (!ctx) return;

  const emitTones = () => {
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
      } else if (kind === 'autostop') {
        // Unmistakable double descending chime for 2-minute silence auto-stop
        scheduleTone(780, 0, 0.08);
        scheduleTone(560, 0.09, 0.1);
        scheduleTone(640, 0.26, 0.08);
        scheduleTone(440, 0.35, 0.15);
      } else {
        scheduleTone(780, 0, 0.08);
        scheduleTone(520, 0.09, 0.12);
      }
    } catch {
      // Non-fatal
    }
  };

  if (ctx.state === 'running') {
    emitTones();
  } else {
    ctx.resume().then(emitTones).catch(() => {});
  }
}

export function formatDuration(seconds: number): string {
  const mins = Math.floor(seconds / 60);
  const secs = Math.floor(seconds % 60);
  return `${mins}:${secs.toString().padStart(2, '0')}`;
}
