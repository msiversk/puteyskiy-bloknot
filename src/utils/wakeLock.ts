import { useEffect } from 'react';

type WakeLockSentinelLike = {
  released?: boolean;
  release: () => Promise<void>;
  addEventListener?: (type: 'release', listener: () => void) => void;
  removeEventListener?: (type: 'release', listener: () => void) => void;
};

/**
 * Keeps the phone screen awake while `enabled` is true (iOS Safari 16.4+ & Android Chrome).
 * Handles race conditions on rapid toggles, re-acquires on visibilitychange/pageshow,
 * and falls back to a one-shot pointerdown retry if iOS requires a fresh user gesture.
 */
export function useScreenWakeLock(enabled: boolean): void {
  useEffect(() => {
    if (!enabled) return;
    const navWake =
      typeof navigator !== 'undefined'
        ? (navigator as unknown as {
            wakeLock?: { request?: (type: 'screen') => Promise<WakeLockSentinelLike> };
          }).wakeLock
        : undefined;
    if (!navWake || typeof navWake.request !== 'function') return;

    let active = true;
    let sentinel: WakeLockSentinelLike | null = null;
    let gestureRetryAttached = false;

    const detachGestureRetry = () => {
      if (!gestureRetryAttached) return;
      gestureRetryAttached = false;
      window.removeEventListener('pointerdown', onGestureRetry);
    };

    const onSentinelRelease = () => {
      sentinel = null;
    };

    const acquire = async () => {
      if (!active) return;
      if (document.visibilityState !== 'visible') return;
      if (sentinel && !sentinel.released) return;

      try {
        const nav = navigator as unknown as {
          wakeLock: { request: (type: 'screen') => Promise<WakeLockSentinelLike> };
        };
        const acquired = await nav.wakeLock.request('screen');
        if (!active) {
          acquired.release().catch(() => {});
          return;
        }
        sentinel = acquired;
        sentinel.addEventListener?.('release', onSentinelRelease);
        detachGestureRetry();
      } catch (err) {
        const name = (err as { name?: string })?.name;
        if (name === 'NotAllowedError' && active && !gestureRetryAttached) {
          gestureRetryAttached = true;
          window.addEventListener('pointerdown', onGestureRetry, { passive: true });
        }
      }
    };

    const onGestureRetry = () => {
      detachGestureRetry();
      acquire();
    };

    const onVisibilityOrPageShow = () => {
      if (document.visibilityState === 'visible' && active) {
        acquire();
      }
    };

    acquire();
    document.addEventListener('visibilitychange', onVisibilityOrPageShow);
    window.addEventListener('pageshow', onVisibilityOrPageShow);

    return () => {
      active = false;
      detachGestureRetry();
      document.removeEventListener('visibilitychange', onVisibilityOrPageShow);
      window.removeEventListener('pageshow', onVisibilityOrPageShow);
      if (sentinel) {
        sentinel.removeEventListener?.('release', onSentinelRelease);
        if (!sentinel.released) {
          sentinel.release().catch(() => {});
        }
        sentinel = null;
      }
    };
  }, [enabled]);
}
