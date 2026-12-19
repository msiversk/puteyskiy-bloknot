/**
 * Safe single wrapper for haptic vibration feedback (Android Chrome / supported browsers).
 * Silently no-ops on iOS Safari or when disabled in settings.
 */
export function triggerHaptic(pattern: number | number[], enabled = true): void {
  if (!enabled) return;
  if (typeof navigator === 'undefined' || typeof navigator.vibrate !== 'function') return;
  try {
    navigator.vibrate(pattern);
  } catch {
    // Ignore browser intervention or unsupported device
  }
}
