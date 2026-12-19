export const APP_VERSION: string =
  typeof __APP_VERSION__ !== 'undefined' ? __APP_VERSION__ : '2.2.0';

export type PwaUpdateResult = 'updated' | 'up-to-date' | 'offline' | 'unsupported' | 'error';

/**
 * Checks for a new Service Worker bundle and reloads cleanly after flushing pending saves.
 * Safely handles iOS PWA skipWaiting + controllerchange lifecycle, offline state, and dev mode.
 */
export async function checkForPwaUpdate(
  onBeforeReload?: () => void
): Promise<PwaUpdateResult> {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) {
    return 'unsupported';
  }
  if (!navigator.onLine) {
    return 'offline';
  }

  try {
    const reg = await navigator.serviceWorker.getRegistration();
    if (!reg) {
      return 'unsupported';
    }

    const triggerSafeReload = () => {
      try {
        onBeforeReload?.();
      } catch {
        // ignore flush error before reload
      }
      window.location.reload();
    };

    // If an updated SW is already waiting, activate & reload
    if (reg.waiting) {
      await new Promise<void>((resolve) => {
        const onChange = () => {
          navigator.serviceWorker.removeEventListener('controllerchange', onChange);
          resolve();
        };
        navigator.serviceWorker.addEventListener('controllerchange', onChange);
        reg.waiting?.postMessage({ type: 'SKIP_WAITING' });
        window.setTimeout(resolve, 2500);
      });
      triggerSafeReload();
      return 'updated';
    }

    let foundNewWorker = false;
    const waitForActivation = new Promise<boolean>((resolve) => {
      let settled = false;
      const done = (val: boolean) => {
        if (settled) return;
        settled = true;
        navigator.serviceWorker.removeEventListener('controllerchange', onControllerChange);
        reg.removeEventListener('updatefound', onUpdateFound);
        window.clearTimeout(timeoutId);
        resolve(val);
      };

      const onControllerChange = () => done(true);

      const watchWorker = (worker: ServiceWorker | null) => {
        if (!worker) return;
        foundNewWorker = true;
        worker.addEventListener('statechange', () => {
          if (worker.state === 'activated' && navigator.serviceWorker.controller) {
            done(true);
          } else if (worker.state === 'installed' && reg.waiting) {
            reg.waiting.postMessage({ type: 'SKIP_WAITING' });
          } else if (worker.state === 'redundant') {
            done(false);
          }
        });
      };

      const onUpdateFound = () => {
        watchWorker(reg.installing);
      };

      navigator.serviceWorker.addEventListener('controllerchange', onControllerChange);
      reg.addEventListener('updatefound', onUpdateFound);

      const timeoutId = window.setTimeout(() => done(false), 18000);

      reg
        .update()
        .then(() => {
          if (reg.installing) {
            watchWorker(reg.installing);
          } else if (reg.waiting) {
            foundNewWorker = true;
            reg.waiting.postMessage({ type: 'SKIP_WAITING' });
          } else if (!foundNewWorker) {
            // Give the browser a short grace window to fire updatefound
            window.setTimeout(() => {
              if (!foundNewWorker && !reg.installing && !reg.waiting) {
                done(false);
              }
            }, 900);
          }
        })
        .catch(() => done(false));
    });

    const didUpdate = await waitForActivation;
    if (didUpdate) {
      triggerSafeReload();
      return 'updated';
    }
    return 'up-to-date';
  } catch {
    return 'error';
  }
}
