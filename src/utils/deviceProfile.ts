import type { WhisperModelId } from '../storage/db';

export interface DeviceProfile {
  isIOS: boolean;
  isAndroid: boolean;
  isMobile: boolean;
  isStandalone: boolean;
  deviceMemoryGb: number | null;
  recommendedModel: WhisperModelId;
  isSmallModelRisky: boolean;
  idleUnloadMs: number;
}

export function detectDeviceProfile(): DeviceProfile {
  if (typeof navigator === 'undefined' || typeof window === 'undefined') {
    return {
      isIOS: false,
      isAndroid: false,
      isMobile: false,
      isStandalone: false,
      deviceMemoryGb: 8,
      recommendedModel: 'onnx-community/whisper-small',
      isSmallModelRisky: false,
      idleUnloadMs: 180_000,
    };
  }

  const ua = navigator.userAgent || '';
  const isIOS =
    /iPhone|iPad|iPod/i.test(ua) ||
    (navigator.platform === 'MacIntel' && (navigator.maxTouchPoints ?? 0) > 1);
  const isAndroid = /Android/i.test(ua);
  const isMobile = isIOS || isAndroid || /Mobile/i.test(ua);

  const navAny = navigator as unknown as {
    deviceMemory?: number;
    standalone?: boolean;
  };
  const deviceMemoryGb =
    typeof navAny.deviceMemory === 'number' && navAny.deviceMemory > 0
      ? navAny.deviceMemory
      : null;

  const isStandalone =
    Boolean(navAny.standalone) ||
    (typeof window.matchMedia === 'function' &&
      window.matchMedia('(display-mode: standalone)').matches);

  let recommendedModel: WhisperModelId = 'onnx-community/whisper-small';
  let isSmallModelRisky = false;

  if (isIOS) {
    // iOS Safari hides deviceMemory and enforces strict Jetsam per-tab RAM limits
    recommendedModel = 'onnx-community/whisper-base';
    isSmallModelRisky = true;
  } else if (deviceMemoryGb !== null && deviceMemoryGb <= 2) {
    recommendedModel = 'onnx-community/whisper-tiny';
    isSmallModelRisky = true;
  } else if ((deviceMemoryGb !== null && deviceMemoryGb <= 4) || (isAndroid && deviceMemoryGb === null)) {
    recommendedModel = 'onnx-community/whisper-base';
    isSmallModelRisky = true;
  }

  const idleUnloadMs = isIOS || (deviceMemoryGb !== null && deviceMemoryGb <= 4) ? 60_000 : 180_000;

  return {
    isIOS,
    isAndroid,
    isMobile,
    isStandalone,
    deviceMemoryGb,
    recommendedModel,
    isSmallModelRisky,
    idleUnloadMs,
  };
}

export interface StorageStatus {
  persisted: boolean;
  usageMb: number | null;
  quotaMb: number | null;
  freeMb: number | null;
}

export async function requestPersistentStorage(): Promise<boolean> {
  try {
    if (typeof navigator === 'undefined' || !navigator.storage?.persist) return false;
    const already = await navigator.storage.persisted?.();
    if (already) return true;
    return await navigator.storage.persist();
  } catch {
    return false;
  }
}

export async function getStorageStatus(): Promise<StorageStatus> {
  try {
    if (typeof navigator === 'undefined' || !navigator.storage) {
      return { persisted: false, usageMb: null, quotaMb: null, freeMb: null };
    }
    const persisted = (await navigator.storage.persisted?.()) ?? false;
    const est = await navigator.storage.estimate?.();
    const usageMb = typeof est?.usage === 'number' ? Math.round(est.usage / (1024 * 1024)) : null;
    const quotaMb = typeof est?.quota === 'number' ? Math.round(est.quota / (1024 * 1024)) : null;
    const freeMb =
      usageMb !== null && quotaMb !== null ? Math.max(0, quotaMb - usageMb) : null;
    return { persisted, usageMb, quotaMb, freeMb };
  } catch {
    return { persisted: false, usageMb: null, quotaMb: null, freeMb: null };
  }
}
