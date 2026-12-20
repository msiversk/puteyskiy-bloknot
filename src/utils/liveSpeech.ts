/**
 * Internal pause marker inserted between speech chunks separated by a short pause (>= 3s).
 * Never displayed to the user (stripped in UI emission), but allows the parser to
 * 100% recognize a new object after a pause without inserting ugly periods mid-remark.
 */
export const PAUSE_BOUNDARY_MARKER = '\u241e';

/** Short pause (~3s) marks a safe boundary if the inspector names a new object right after. */
export const PAUSE_BOUNDARY_MS = 3000;

/** Walking pause (~8.5s of silence with buffered text) auto-commits the finished phrase into the note. */
export const AUTO_COMMIT_SILENCE_MS = 8500;

/** Extended silence (2 minutes) auto-stops dictation with sound & vibration to save battery. */
export const AUTO_STOP_SILENCE_MS = 120000;

export interface LiveSpeechCallbacks {
  onLiveText: (confirmed: string, interim: string) => void;
  onError: (
    code:
      | 'not-supported'
      | 'network'
      | 'not-allowed'
      | 'audio-capture'
      | 'language-not-supported'
      | 'unknown',
    message: string,
    remainingText?: string
  ) => void;
  onStoppedUnexpectedly?: (remainingText?: string) => void;
  /** Fired automatically after a walking pause (~8.5s silence) when there is buffered speech. */
  onAutoCommit?: (text: string) => void;
  /** Fired automatically after 2 minutes of silence; session is already stopped. */
  onAutoStop?: (remainingText: string) => void;
}

export interface LiveSpeechOptions {
  pauseBoundaryMs?: number;
  autoCommitSilenceMs?: number;
  autoStopSilenceMs?: number;
}

export interface LiveSpeechSession {
  /** Stops dictation and returns remaining unspoken/unflushed text. */
  stop: () => string;
  /** Cancels dictation immediately without returning text. */
  cancel: () => void;
  /**
   * Commits and clears the current live buffer WITHOUT turning off the microphone,
   * seamlessly restarting the underlying recognizer so old results never echo back.
   */
  cutSegment: () => string;
  /**
   * Deletes the last recognized word from the live buffer immediately (supports rapid taps).
   * Returns true if a word was removed, false if the buffer was already empty.
   */
  deleteLastWord: () => boolean;
}

export interface SpeechAlternativeLike {
  transcript: string;
  confidence?: number;
}

export interface SpeechResultLike extends ArrayLike<SpeechAlternativeLike> {
  isFinal: boolean;
}

interface BrowserSpeechRecognitionEvent {
  resultIndex: number;
  results: ArrayLike<SpeechResultLike>;
}

const RAILWAY_RESCORE_BIGRAMS: RegExp[] = [
  /рамн[а-яё]+\s+рельс/gi,
  /в\s+стык[еу](?=$|[^а-яё])/gi,
  /по\s+эпюр[еуы]/gi,
  /куст\s+из(?=$|[^а-яё])/gi,
  /в\s+острие(?=$|[^а-яё])/gi,
  /в\s+корне(?=$|[^а-яё])/gi,
  /переводн[а-яё]+\s+(?:брус|крив)/gi,
  /лапк[аиуе]\s+удержк/gi,
  /стрелочн[а-яё]+\s+перевод/gi,
  /стыков[а-яё]+\s+(?:болт|зазор|наклад)/gi,
  /клеммн[а-яё]+\s+болт/gi,
  /закладн[а-яё]+\s+болт/gi,
  /серьгов[а-яё]+\s+болт/gi,
  /рабоч[а-яё]+\s+тяг/gi,
  /уравнительн[а-яё]+\s+(?:стык|рельс|прол[её]т)/gi,
  /деформационн[а-яё]+\s+шв/gi,
  /оголов[а-яё]+\s+труб/gi,
  /мостов[а-яё]+\s+брус/gi,
  /охранн[а-яё]+\s+брус/gi,
  /резинокордов[а-яё]+\s+настил/gi,
  /подрельсов[а-яё]+\s+проклад/gi,
  /нашпальн[а-яё]+\s+проклад/gi,
  /шпальн[а-яё]+\s+ящик/gi,
  /главн[а-яё]+\s+пут/gi,
  /боков[а-яё]+\s+пут/gi,
  /при[её]мо-?\s*отправочн/gi,
  /сортировочн[а-яё]+\s+пут/gi,
  /ограничени[а-яё]+\s+скорост/gi,
  /закрыти[а-яё]+\s+(?:движен|пут|стрелк)/gi,
  /запрещается\s+эксплуатац/gi,
  /ширин[аы]\s+колеи/gi,
  /(?:боков|вертикальн)[а-яё]+\s+износ/gi,
  /неприлегани[а-яё]+\s+остряк/gi,
];

const RAILWAY_RESCORE_WORDS_RE =
  /(^|[^а-яё])(остряк|крестовин|усовик|сердечник|контррельс|изостык|эпюр|выплеск|просадк|уширени|сужени|перекос|рихтовк|подбивк|перешивк|выправк|наплавк|острожк|балласт|шпал|брусь|клемм|костыл|шплинт|скользун|замыкател|противоугон|соединител|подферменник|контругол|кювет|пикет|километр|звен|стрелк|тупик|переезд|путепровод|тоннел|пшв|пш|одр|дкр|жбр|арс|пу-?27|пу-?28|ду-?46|рельс|стык)[а-яё]*/gi;

const STRAY_LATIN_WORD_RE = /(^|[^a-zа-яё])(?!iv\b|km\b|mm\b)[a-z]{3,}(?=$|[^a-zа-яё])/gi;

/**
 * Scores Web Speech API alternatives (up to maxAlternatives = 5) and picks the best
 * railway-domain hypothesis BEFORE running the text corrector.
 * Falls back cleanly to result[0] when the browser only provides 1 alternative.
 */
export function pickBestRailwayAlternative(result: SpeechResultLike): string {
  const first = (result[0]?.transcript ?? '').trim();
  const count = typeof result.length === 'number' ? result.length : first ? 1 : 0;
  if (count <= 1 || !result.isFinal) return first;

  let bestText = first;
  let bestScore = -Infinity;

  for (let k = 0; k < count; k += 1) {
    const alt = result[k];
    const text = (alt?.transcript ?? '').trim();
    if (!text) continue;

    // Slight rank prior favors alt[0] on ties; confidence gives extra credit when provided by engine
    const conf = typeof alt.confidence === 'number' && alt.confidence > 0 ? alt.confidence : 0;
    let score = -k * 0.65 + conf * 1.2;

    for (const re of RAILWAY_RESCORE_BIGRAMS) {
      re.lastIndex = 0;
      const matches = text.match(re);
      if (matches) score += matches.length * 4.0;
    }

    RAILWAY_RESCORE_WORDS_RE.lastIndex = 0;
    const wordMatches = text.match(RAILWAY_RESCORE_WORDS_RE);
    if (wordMatches) score += wordMatches.length * 1.8;

    STRAY_LATIN_WORD_RE.lastIndex = 0;
    const latinMatches = text.match(STRAY_LATIN_WORD_RE);
    if (latinMatches) score -= latinMatches.length * 3.0;

    if (score > bestScore) {
      bestScore = score;
      bestText = text;
    }
  }

  return bestText;
}

interface BrowserSpeechRecognition {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  maxAlternatives: number;
  onresult: ((ev: BrowserSpeechRecognitionEvent) => void) | null;
  onerror: ((ev: { error: string }) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
  abort: () => void;
}

type SpeechRecognitionCtor = new () => BrowserSpeechRecognition;

function getSpeechRecognitionCtor(): SpeechRecognitionCtor | null {
  if (typeof window === 'undefined') return null;
  const w = window as unknown as {
    SpeechRecognition?: SpeechRecognitionCtor;
    webkitSpeechRecognition?: SpeechRecognitionCtor;
  };
  return w.SpeechRecognition || w.webkitSpeechRecognition || null;
}

export function isLiveSpeechSupported(): boolean {
  return getSpeechRecognitionCtor() !== null;
}

/**
 * Pure helper: strips internal pause markers for clean UI display.
 */
export function stripPauseMarkers(text: string): string {
  return text.replace(new RegExp(`\\s*${PAUSE_BOUNDARY_MARKER}+\\s*`, 'g'), ' ').trim();
}

/**
 * Pure helper: removes the last word (and trailing punctuation) from live dictated text.
 */
export function removeLastWordFromText(text: string): string {
  const trimmed = stripPauseMarkers(text);
  if (!trimmed) return '';
  const parts = trimmed.split(/\s+/);
  parts.pop();
  return parts.join(' ').replace(/[,;:\-–—]+$/, '').trim();
}

/**
 * Starts instant live Russian streaming speech recognition (Apple Speech on iOS Safari,
 * Google Speech on Android/Desktop Chrome). Auto-restarts seamlessly across mobile silence pauses,
 * marks short pauses (>= 3s) for reliable object switching, auto-commits finished phrases on
 * walking pauses (~8.5s), auto-stops after 2 minutes of silence, and supports mid-dictation
 * segment splitting (+Замечание / +Объект) and word-by-word deletion.
 */
export function startLiveSpeech(
  callbacks: LiveSpeechCallbacks,
  options?: LiveSpeechOptions
): LiveSpeechSession | null {
  const Ctor = getSpeechRecognitionCtor();
  if (!Ctor) {
    callbacks.onError(
      'not-supported',
      'Голосовой ввод в этом браузере недоступен — можно надиктовать через микрофон клавиатуры.'
    );
    return null;
  }

  const pauseBoundaryMs = options?.pauseBoundaryMs ?? PAUSE_BOUNDARY_MS;
  const autoCommitMs = options?.autoCommitSilenceMs ?? AUTO_COMMIT_SILENCE_MS;
  const autoStopMs = options?.autoStopSilenceMs ?? AUTO_STOP_SILENCE_MS;

  let active = true;
  let recognition: BrowserSpeechRecognition | null = null;
  let restartTimer: number | null = null;
  let deleteRestartTimer: number | null = null;
  let autoCommitTimer: number | null = null;
  let autoStopTimer: number | null = null;
  let fatalError = false;
  let pausedForHidden = false;
  let rapidEmptyEndCount = 0;
  let lastEmptyEndAt = 0;

  // Accumulated finalized chunks across auto-restarts / word edits
  let committedBeforeRestart = '';
  let currentSessionFinal = '';
  let currentInterim = '';

  // Silence tracking for short pause boundary, walking auto-commit, and 2-min auto-stop
  let lastSpeechAt = Date.now();
  let lastObservedDisplayText = '';
  let pauseMarkerInsertedForCurrentSession = false;
  let lastSeenResultCount = 0;
  let pauseBeforeResultIndices = new Set<number>();

  const getCombinedConfirmedRaw = () =>
    [committedBeforeRestart, currentSessionFinal].filter(Boolean).join(' ').trim();

  const getFullLiveTextRaw = () =>
    [committedBeforeRestart, currentSessionFinal, currentInterim]
      .filter(Boolean)
      .join(' ')
      .trim();

  const emit = () => {
    callbacks.onLiveText(
      stripPauseMarkers(getCombinedConfirmedRaw()),
      stripPauseMarkers(currentInterim)
    );
  };

  const clearAutoCommitTimer = () => {
    if (autoCommitTimer) {
      window.clearTimeout(autoCommitTimer);
      autoCommitTimer = null;
    }
  };

  const clearAutoStopTimer = () => {
    if (autoStopTimer) {
      window.clearTimeout(autoStopTimer);
      autoStopTimer = null;
    }
  };

  const detachVisibilityListener = () => {
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    }
  };

  const clearPendingTimers = () => {
    if (restartTimer) {
      window.clearTimeout(restartTimer);
      restartTimer = null;
    }
    if (deleteRestartTimer) {
      window.clearTimeout(deleteRestartTimer);
      deleteRestartTimer = null;
    }
    clearAutoCommitTimer();
    clearAutoStopTimer();
  };

  const teardownCurrentRecognizer = (mode: 'stop' | 'abort', onClosed?: () => void) => {
    if (!recognition) {
      onClosed?.();
      return;
    }
    const old = recognition;
    recognition = null;
    old.onresult = null;
    old.onerror = null;

    if (onClosed) {
      let called = false;
      const done = () => {
        if (called) return;
        called = true;
        old.onend = null;
        onClosed();
      };
      old.onend = done;
      window.setTimeout(done, 280);
    } else {
      old.onend = null;
    }

    try {
      if (mode === 'abort') old.abort();
      else old.stop();
    } catch {
      onClosed?.();
    }
  };

  const scheduleRespawn = (delayMs: number) => {
    if (pausedForHidden) return;
    if (restartTimer) {
      window.clearTimeout(restartTimer);
      restartTimer = null;
    }
    restartTimer = window.setTimeout(() => {
      restartTimer = null;
      if (active && !fatalError && !pausedForHidden) {
        try {
          spawn();
        } catch {
          active = false;
          clearPendingTimers();
          detachVisibilityListener();
          callbacks.onStoppedUnexpectedly?.(getFullLiveTextRaw());
        }
      }
    }, delayMs);
  };

  const cutBufferInternal = (): string => {
    const fullText = getFullLiveTextRaw();
    const hadActiveResults = Boolean(currentSessionFinal || currentInterim);

    committedBeforeRestart = '';
    currentSessionFinal = '';
    currentInterim = '';
    lastObservedDisplayText = '';
    pauseMarkerInsertedForCurrentSession = false;
    lastSeenResultCount = 0;
    pauseBeforeResultIndices = new Set<number>();
    clearAutoCommitTimer();
    emit();

    // Restart recognizer cleanly only if current recognition already holds results,
    // waiting for old.onend (with 280ms fallback) so mobile mic teardown never collides.
    if (hadActiveResults) {
      if (restartTimer) {
        window.clearTimeout(restartTimer);
        restartTimer = null;
      }
      if (deleteRestartTimer) {
        window.clearTimeout(deleteRestartTimer);
        deleteRestartTimer = null;
      }
      teardownCurrentRecognizer('abort', () => {
        if (active && !fatalError && !pausedForHidden) {
          // 170ms gives iOS Safari WebKit enough time to release its audio session before respawning
          scheduleRespawn(170);
        }
      });
    }
    return fullText;
  };

  function handleVisibilityChange(): void {
    if (!active || fatalError || typeof document === 'undefined') return;
    if (document.visibilityState === 'hidden') {
      pausedForHidden = true;
      if (restartTimer) {
        window.clearTimeout(restartTimer);
        restartTimer = null;
      }
      const buffered = stripPauseMarkers(getFullLiveTextRaw());
      if (buffered) {
        const committed = cutBufferInternal();
        if (stripPauseMarkers(committed)) {
          callbacks.onAutoCommit?.(committed);
        }
      }
      teardownCurrentRecognizer('abort');
    } else if (document.visibilityState === 'visible' && pausedForHidden) {
      pausedForHidden = false;
      rapidEmptyEndCount = 0;
      if (active && !fatalError && !recognition) {
        scheduleRespawn(160);
      }
    }
  }

  const scheduleAutoCommit = () => {
    clearAutoCommitTimer();
    if (!active || fatalError || autoCommitMs <= 0) return;
    if (!stripPauseMarkers(getFullLiveTextRaw())) return;

    autoCommitTimer = window.setTimeout(() => {
      autoCommitTimer = null;
      if (!active || fatalError) return;
      const buffered = stripPauseMarkers(getFullLiveTextRaw());
      if (!buffered) return;
      const committed = cutBufferInternal();
      if (stripPauseMarkers(committed)) {
        callbacks.onAutoCommit?.(committed);
      }
    }, autoCommitMs);
  };

  const resetAutoStop = () => {
    clearAutoStopTimer();
    if (!active || fatalError || autoStopMs <= 0) return;

    autoStopTimer = window.setTimeout(() => {
      autoStopTimer = null;
      if (!active || fatalError) return;
      active = false;
      clearPendingTimers();
      detachVisibilityListener();
      const remaining = getFullLiveTextRaw();
      teardownCurrentRecognizer('stop');
      callbacks.onAutoStop?.(remaining);
    }, autoStopMs);
  };

  const spawn = () => {
    if (!active || fatalError || pausedForHidden) return;

    const rec = new Ctor();
    rec.lang = 'ru-RU';
    rec.continuous = true;
    rec.interimResults = true;
    rec.maxAlternatives = 5;

    currentSessionFinal = '';
    currentInterim = '';
    pauseMarkerInsertedForCurrentSession = false;
    lastSeenResultCount = 0;
    pauseBeforeResultIndices = new Set<number>();

    rec.onresult = (ev) => {
      if (!active || rec !== recognition) return;
      const now = Date.now();
      rapidEmptyEndCount = 0;

      // Continuous browsers (e.g. Desktop Chrome) may keep one recognizer alive across a >= 3s pause:
      // mark the first new result index after a pause so object switches split reliably.
      if (
        lastSeenResultCount > 0 &&
        ev.results.length > lastSeenResultCount &&
        now - lastSpeechAt >= pauseBoundaryMs
      ) {
        pauseBeforeResultIndices.add(lastSeenResultCount);
      }
      lastSeenResultCount = ev.results.length;

      let finals = '';
      let interims = '';
      let prevFinalPiece = '';

      // Rebuild session text safely from results list (deduplicates Android Chrome cumulative-final glitches)
      for (let i = 0; i < ev.results.length; i++) {
        const res = ev.results[i];
        const piece = pickBestRailwayAlternative(res);
        if (!piece) continue;
        const sep = pauseBeforeResultIndices.has(i) ? ` ${PAUSE_BOUNDARY_MARKER} ` : ' ';
        if (res.isFinal) {
          const pieceLow = piece.toLowerCase();
          const prevLow = prevFinalPiece.toLowerCase();
          if (prevLow && pieceLow === prevLow) {
            continue;
          }
          if (prevLow && pieceLow.startsWith(`${prevLow} `) && finals.toLowerCase().endsWith(prevLow)) {
            const delta = piece.slice(prevFinalPiece.length).trim();
            if (delta) {
              finals = `${finals} ${delta}`;
            }
            prevFinalPiece = piece;
            continue;
          }
          finals = finals ? `${finals}${sep}${piece}` : piece;
          prevFinalPiece = piece;
        } else {
          interims = interims ? `${interims}${sep}${piece}` : piece;
        }
      }

      const incomingNonEmpty = Boolean(finals || interims);

      // If speech resumed after a short pause (>= 3s) following a mobile auto-restart,
      // insert an internal pause marker so a new object spoken after the pause 100% splits cleanly.
      if (
        incomingNonEmpty &&
        committedBeforeRestart &&
        !pauseMarkerInsertedForCurrentSession &&
        now - lastSpeechAt >= pauseBoundaryMs
      ) {
        if (!committedBeforeRestart.endsWith(PAUSE_BOUNDARY_MARKER)) {
          committedBeforeRestart = `${committedBeforeRestart} ${PAUSE_BOUNDARY_MARKER}`;
        }
        pauseMarkerInsertedForCurrentSession = true;
      }

      currentSessionFinal = finals;
      currentInterim = interims;

      const nextDisplay = stripPauseMarkers(getFullLiveTextRaw());
      if (nextDisplay && nextDisplay !== lastObservedDisplayText) {
        lastSpeechAt = now;
        lastObservedDisplayText = nextDisplay;
        scheduleAutoCommit();
        resetAutoStop();
      }

      emit();
    };

    rec.onerror = (ev) => {
      if (!active || rec !== recognition) return;
      const err = ev.error || 'unknown';

      // Ignore harmless silence timeout — onend will auto-restart seamlessly
      if (err === 'no-speech' || err === 'aborted') {
        return;
      }

      fatalError = true;
      active = false;
      const remaining = getFullLiveTextRaw();
      clearPendingTimers();
      detachVisibilityListener();

      if (err === 'not-allowed' || err === 'service-not-allowed') {
        callbacks.onError(
          'not-allowed',
          'Нет доступа к микрофону. Разрешите микрофон в настройках браузера или используйте микрофон клавиатуры.',
          remaining
        );
      } else if (err === 'network') {
        callbacks.onError(
          'network',
          'Нет интернета для потоковой диктовки — используйте микрофон на клавиатуре телефона.',
          remaining
        );
      } else if (err === 'audio-capture') {
        callbacks.onError(
          'audio-capture',
          'Микрофон занят или недоступен — используйте микрофон на клавиатуре телефона.',
          remaining
        );
      } else if (err === 'language-not-supported') {
        callbacks.onError(
          'language-not-supported',
          'На телефоне не установлен голосовой пакет русского языка — используйте микрофон клавиатуры.',
          remaining
        );
      } else {
        callbacks.onError(
          'unknown',
          'Не удалось распознать речь. Попробуйте ещё раз или нажмите микрофон на клавиатуре.',
          remaining
        );
      }
    };

    rec.onend = () => {
      if (rec !== recognition) return;
      recognition = null;

      // Save whatever was recognized in this segment before mobile auto-stopped
      const segText = [currentSessionFinal, currentInterim].filter(Boolean).join(' ').trim();
      if (segText) {
        committedBeforeRestart = committedBeforeRestart
          ? `${committedBeforeRestart} ${segText}`
          : segText;
        rapidEmptyEndCount = 0;
      } else {
        const now = Date.now();
        if (now - lastEmptyEndAt < 3000) {
          rapidEmptyEndCount += 1;
        } else {
          rapidEmptyEndCount = 1;
        }
        lastEmptyEndAt = now;
      }
      currentSessionFinal = '';
      currentInterim = '';
      pauseMarkerInsertedForCurrentSession = false;
      emit();

      if (active && !fatalError && !pausedForHidden) {
        // Circuit breaker: stop cleanly on rapid abort loops (e.g., incoming call / audio session stolen)
        if (rapidEmptyEndCount >= 5) {
          active = false;
          clearPendingTimers();
          detachVisibilityListener();
          callbacks.onStoppedUnexpectedly?.(getFullLiveTextRaw());
          return;
        }
        const delay = rapidEmptyEndCount >= 2 ? 320 : 160;
        scheduleRespawn(delay);
      }
    };

    recognition = rec;
    try {
      rec.start();
    } catch {
      fatalError = true;
      active = false;
      const remaining = getFullLiveTextRaw();
      clearPendingTimers();
      detachVisibilityListener();
      callbacks.onError(
        'unknown',
        'Не удалось запустить микрофон. Попробуйте ещё раз.',
        remaining
      );
    }
  };

  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', handleVisibilityChange);
  }

  resetAutoStop();
  spawn();

  // If initial synchronous rec.start() threw, return null so caller never enters stuck recording state!
  if (fatalError || !active) {
    detachVisibilityListener();
    return null;
  }

  return {
    stop: () => {
      active = false;
      clearPendingTimers();
      detachVisibilityListener();
      const fullText = getFullLiveTextRaw();
      teardownCurrentRecognizer('stop');
      return fullText;
    },
    cancel: () => {
      active = false;
      clearPendingTimers();
      detachVisibilityListener();
      teardownCurrentRecognizer('abort');
    },
    cutSegment: () => {
      if (!active) return '';
      lastSpeechAt = Date.now();
      resetAutoStop();
      return cutBufferInternal();
    },
    deleteLastWord: () => {
      if (!active) return false;
      const fullText = getFullLiveTextRaw();
      if (!stripPauseMarkers(fullText)) return false;

      const hadActiveResults = Boolean(currentSessionFinal || currentInterim);
      committedBeforeRestart = removeLastWordFromText(fullText);
      currentSessionFinal = '';
      currentInterim = '';
      pauseMarkerInsertedForCurrentSession = false;
      lastSeenResultCount = 0;
      pauseBeforeResultIndices = new Set<number>();
      lastSpeechAt = Date.now();
      lastObservedDisplayText = stripPauseMarkers(getFullLiveTextRaw());
      if (lastObservedDisplayText) {
        scheduleAutoCommit();
      } else {
        clearAutoCommitTimer();
      }
      resetAutoStop();
      emit();

      // Debounce recognizer reset so rapid multi-taps erase words instantly without resurrecting deleted words
      if (hadActiveResults || recognition) {
        if (deleteRestartTimer) window.clearTimeout(deleteRestartTimer);
        if (hadActiveResults) {
          teardownCurrentRecognizer('abort');
        }
        deleteRestartTimer = window.setTimeout(() => {
          deleteRestartTimer = null;
          if (!active || fatalError || pausedForHidden) return;
          if (!recognition) {
            scheduleRespawn(40);
          }
        }, 220);
      }
      return true;
    },
  };
}
