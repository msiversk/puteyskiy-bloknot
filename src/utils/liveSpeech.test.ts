import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  PAUSE_BOUNDARY_MARKER,
  pickBestRailwayAlternative,
  removeLastWordFromText,
  startLiveSpeech,
  stripPauseMarkers,
} from './liveSpeech';

describe('removeLastWordFromText (live word-by-word deletion)', () => {
  it('removes words one by one cleanly and strips trailing punctuation and pause markers', () => {
    expect(removeLastWordFromText('Закрепить лапки у дедушки')).toBe('Закрепить лапки у');
    expect(removeLastWordFromText('Закрепить лапки у')).toBe('Закрепить лапки');
    expect(removeLastWordFromText('Стрелка 5, уширение')).toBe('Стрелка 5');
    expect(removeLastWordFromText(`Стрелка 2 ${PAUSE_BOUNDARY_MARKER} просадка`)).toBe(
      'Стрелка 2'
    );
    expect(removeLastWordFromText('Стрелка 5')).toBe('Стрелка');
    expect(removeLastWordFromText('Стрелка')).toBe('');
    expect(removeLastWordFromText('   ')).toBe('');
  });
});

describe('startLiveSpeech silence tracking (v2.5)', () => {
  const originalWindow = globalThis.window;

  afterEach(() => {
    vi.useRealTimers();
    if (originalWindow === undefined) {
      delete (globalThis as unknown as { window?: unknown }).window;
    } else {
      (globalThis as unknown as { window: unknown }).window = originalWindow;
    }
  });

  function installMockSpeechRecognition() {
    const instances: Array<{
      onresult: ((ev: { resultIndex: number; results: Array<{ isFinal: boolean; 0: { transcript: string } }> }) => void) | null;
      onerror: ((ev: { error: string }) => void) | null;
      onend: (() => void) | null;
      start: ReturnType<typeof vi.fn>;
      stop: ReturnType<typeof vi.fn>;
      abort: ReturnType<typeof vi.fn>;
    }> = [];

    class MockSpeechRecognition {
      lang = '';
      continuous = false;
      interimResults = false;
      maxAlternatives = 1;
      onresult = null;
      onerror = null;
      onend = null;
      start = vi.fn();
      stop = vi.fn();
      abort = vi.fn();
      constructor() {
        instances.push(this);
      }
    }

    (globalThis as unknown as { window: Record<string, unknown> }).window = {
      webkitSpeechRecognition: MockSpeechRecognition,
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
    };

    return instances;
  }

  it('inserts hidden pause marker after >= 3s silence, auto-commits at 8.5s, and auto-stops at 2 min', () => {
    vi.useFakeTimers();
    const instances = installMockSpeechRecognition();

    const liveUpdates: Array<[string, string]> = [];
    const autoCommits: string[] = [];
    const autoStops: string[] = [];

    const session = startLiveSpeech(
      {
        onLiveText: (c, i) => liveUpdates.push([c, i]),
        onError: () => {},
        onAutoCommit: (text) => autoCommits.push(text),
        onAutoStop: (text) => autoStops.push(text),
      },
      {
        pauseBoundaryMs: 3000,
        autoCommitSilenceMs: 8500,
        autoStopSilenceMs: 120000,
      }
    );

    expect(session).not.toBeNull();
    expect(instances).toHaveLength(1);

    // 1. User speaks first phrase on turnout 2
    instances[0].onresult?.({
      resultIndex: 0,
      results: [{ isFinal: true, 0: { transcript: 'стрелка 2 просадка 8' } }],
    });

    // Simulate mobile Safari ending after ~2s silence and auto-restarting
    vi.advanceTimersByTime(2000);
    instances[0].onend?.();
    vi.advanceTimersByTime(200);
    expect(instances).toHaveLength(2);

    // Wait another 1.5s (total 3.7s since last speech >= 3s pause boundary) and speak turnout 4
    vi.advanceTimersByTime(1500);
    instances[1].onresult?.({
      resultIndex: 0,
      results: [{ isFinal: true, 0: { transcript: 'на четвёртой стрелке уширение 1532' } }],
    });

    // UI display MUST hide the internal pause marker
    const latestUi = liveUpdates[liveUpdates.length - 1];
    expect(latestUi[0]).toBe('стрелка 2 просадка 8 на четвёртой стрелке уширение 1532');
    expect(latestUi[0]).not.toContain(PAUSE_BOUNDARY_MARKER);

    // 2. Walking pause: 8.5s of silence -> auto-commits phrase WITH the hidden pause marker, mic stays alive!
    vi.advanceTimersByTime(8500);
    expect(autoCommits).toHaveLength(1);
    expect(autoCommits[0]).toContain(PAUSE_BOUNDARY_MARKER);
    expect(stripPauseMarkers(autoCommits[0])).toBe(
      'стрелка 2 просадка 8 на четвёртой стрелке уширение 1532'
    );
    expect(autoStops).toHaveLength(0);

    // 3. Remaining silence up to 120s total from last speech -> auto-stops!
    vi.advanceTimersByTime(111500);
    expect(autoStops).toHaveLength(1);
    expect(autoStops[0]).toBe('');
  });

  it('returns null on synchronous rec.start() throw and deduplicates Android cumulative isFinal results', () => {
    vi.useFakeTimers();
    const instances = installMockSpeechRecognition();

    // Android Chrome cumulative-final deduplication
    const updates: Array<[string, string]> = [];
    const session = startLiveSpeech({
      onLiveText: (c, i) => updates.push([c, i]),
      onError: () => {},
    });
    expect(session).not.toBeNull();
    instances[0].onresult?.({
      resultIndex: 0,
      results: [
        { isFinal: true, 0: { transcript: 'стрелка 5' } },
        { isFinal: true, 0: { transcript: 'стрелка 5 просадка 8' } },
      ],
    });
    expect(updates[updates.length - 1][0]).toBe('стрелка 5 просадка 8');
    session?.cancel();

    // Synchronous rec.start() throw MUST return null (never stuck recording UI!)
    class ThrowingSpeechRecognition {
      lang = '';
      continuous = false;
      interimResults = false;
      maxAlternatives = 1;
      onresult = null;
      onerror = null;
      onend = null;
      start() {
        throw new Error('mic busy');
      }
      stop = vi.fn();
      abort = vi.fn();
    }
    (globalThis as unknown as { window: Record<string, unknown> }).window.webkitSpeechRecognition =
      ThrowingSpeechRecognition;

    const errors: string[] = [];
    const failedSession = startLiveSpeech({
      onLiveText: () => {},
      onError: (_c, msg) => errors.push(msg),
    });
    expect(failedSession).toBeNull();
    expect(errors).toHaveLength(1);
  });

  it('v3.1 rescores maxAlternatives=5 to prefer railway phrases over everyday homophones and stray Latin', () => {
    const picked1 = pickBestRailwayAlternative({
      isFinal: true,
      length: 3,
      0: { transcript: 'высоты курам нова рельса просадка 12', confidence: 0.85 },
      1: { transcript: 'в стыку рамного рельса просадка 12', confidence: 0.78 },
      2: { transcript: 'высоты к рамам рельса просадка 12', confidence: 0.6 },
    });
    expect(picked1).toBe('в стыку рамного рельса просадка 12');

    const picked2 = pickBestRailwayAlternative({
      isFinal: true,
      length: 2,
      0: { transcript: 'установить шпалы по pure', confidence: 0.88 },
      1: { transcript: 'установить шпалы по эпюре', confidence: 0.72 },
    });
    expect(picked2).toBe('установить шпалы по эпюре');
  });
});
