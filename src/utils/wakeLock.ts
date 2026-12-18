type WakeLockSentinelLike = {
  released?: boolean;
  release: () => Promise<void>;
};

/**
 * Keeps the phone screen awake during Field Mode (iOS Safari 16.4+ and Android Chrome).
 * Automatically re-acquires the lock when returning from background.
 */
export function useScreenWakeLock(enabled: boolean): () => void {
  let sentinel: WakeLockSentinelLike | null = null;
  let active = enabled;

  const acquire = async () => {
    if (!active) return;
    if (typeof navigator === 'undefined' || !('wakeLock' in navigator)) return;
    try {
      const nav = navigator as unknown as {
        wakeLock: { request: (type: 'screen') => Promise<WakeLockSentinelLike> };
      };
      sentinel = await nav.wakeLock.request('screen');
    } catch {
      // Non-fatal (e.g. battery saver mode or unsupported browser)
    }
  };

  const onVisibilityChange = () => {
    if (document.visibilityState === 'visible' && active) {
      acquire();
    }
  };

  if (enabled) {
    acquire();
    document.addEventListener('visibilitychange', onVisibilityChange);
  }

  return () => {
    active = false;
    document.removeEventListener('visibilitychange', onVisibilityChange);
    if (sentinel && !sentinel.released) {
      sentinel.release().catch(() => {});
    }
    sentinel = null;
  };
}
