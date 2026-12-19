export interface LiveSpeechCallbacks {
  onLiveText: (confirmed: string, interim: string) => void;
  onError: (code: 'not-supported' | 'network' | 'not-allowed' | 'unknown', message: string) => void;
  onStoppedUnexpectedly?: () => void;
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

interface BrowserSpeechRecognitionEvent {
  resultIndex: number;
  results: ArrayLike<{
    isFinal: boolean;
    0: { transcript: string };
  }>;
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
 * Pure helper: removes the last word (and trailing punctuation) from live dictated text.
 */
export function removeLastWordFromText(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return '';
  const parts = trimmed.split(/\s+/);
  parts.pop();
  return parts.join(' ').replace(/[,;:\-–—]+$/, '').trim();
}

/**
 * Starts instant live Russian streaming speech recognition (Apple Speech on iOS Safari,
 * Google Speech on Android/Desktop Chrome). Auto-restarts seamlessly across mobile silence pauses
 * and supports mid-dictation segment splitting (+Замечание / +Объект) and word-by-word deletion.
 */
export function startLiveSpeech(callbacks: LiveSpeechCallbacks): LiveSpeechSession | null {
  const Ctor = getSpeechRecognitionCtor();
  if (!Ctor) {
    callbacks.onError(
      'not-supported',
      'Голосовой ввод в этом браузере недоступен — можно надиктовать через микрофон клавиатуры.'
    );
    return null;
  }

  let active = true;
  let recognition: BrowserSpeechRecognition | null = null;
  let restartTimer: number | null = null;
  let deleteRestartTimer: number | null = null;
  let fatalError = false;

  // Accumulated finalized chunks across auto-restarts / word edits
  let committedBeforeRestart = '';
  let currentSessionFinal = '';
  let currentInterim = '';

  const getCombinedConfirmed = () =>
    [committedBeforeRestart, currentSessionFinal].filter(Boolean).join(' ').trim();

  const getFullLiveText = () =>
    [committedBeforeRestart, currentSessionFinal, currentInterim]
      .filter(Boolean)
      .join(' ')
      .trim();

  const emit = () => {
    callbacks.onLiveText(getCombinedConfirmed(), currentInterim.trim());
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
  };

  const teardownCurrentRecognizer = (mode: 'stop' | 'abort') => {
    if (!recognition) return;
    const old = recognition;
    recognition = null;
    old.onresult = null;
    old.onerror = null;
    old.onend = null;
    try {
      if (mode === 'abort') old.abort();
      else old.stop();
    } catch {
      // ignore
    }
  };

  const scheduleRespawn = (delayMs: number) => {
    if (restartTimer) {
      window.clearTimeout(restartTimer);
      restartTimer = null;
    }
    restartTimer = window.setTimeout(() => {
      restartTimer = null;
      if (active && !fatalError) {
        try {
          spawn();
        } catch {
          active = false;
          callbacks.onStoppedUnexpectedly?.();
        }
      }
    }, delayMs);
  };

  const spawn = () => {
    if (!active || fatalError) return;

    const rec = new Ctor();
    rec.lang = 'ru-RU';
    rec.continuous = true;
    rec.interimResults = true;
    rec.maxAlternatives = 1;

    currentSessionFinal = '';
    currentInterim = '';

    rec.onresult = (ev) => {
      if (!active || rec !== recognition) return;
      let finals = '';
      let interims = '';

      // Rebuild session text safely from results list (prevents Android Chrome duplicate glitches)
      for (let i = 0; i < ev.results.length; i++) {
        const res = ev.results[i];
        const piece = (res[0]?.transcript ?? '').trim();
        if (!piece) continue;
        if (res.isFinal) {
          finals = finals ? `${finals} ${piece}` : piece;
        } else {
          interims = interims ? `${interims} ${piece}` : piece;
        }
      }

      currentSessionFinal = finals;
      currentInterim = interims;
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

      if (err === 'not-allowed' || err === 'service-not-allowed') {
        callbacks.onError(
          'not-allowed',
          'Нет доступа к микрофону. Разрешите микрофон в настройках браузера или используйте микрофон клавиатуры.'
        );
      } else if (err === 'network') {
        callbacks.onError(
          'network',
          'Нет интернета для потоковой диктовки — используйте микрофон на клавиатуре телефона.'
        );
      } else {
        callbacks.onError(
          'unknown',
          'Не удалось распознать речь. Попробуйте ещё раз или нажмите микрофон на клавиатуре.'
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
      }
      currentSessionFinal = '';
      currentInterim = '';
      emit();

      if (active && !fatalError) {
        // Mobile Safari & Chrome stop on long pauses — transparently restart
        scheduleRespawn(160);
      }
    };

    recognition = rec;
    try {
      rec.start();
    } catch {
      fatalError = true;
      active = false;
      callbacks.onError(
        'unknown',
        'Не удалось запустить микрофон. Попробуйте ещё раз.'
      );
    }
  };

  spawn();

  return {
    stop: () => {
      active = false;
      clearPendingTimers();
      const fullText = getFullLiveText();
      teardownCurrentRecognizer('stop');
      return fullText;
    },
    cancel: () => {
      active = false;
      clearPendingTimers();
      teardownCurrentRecognizer('abort');
    },
    cutSegment: () => {
      if (!active) return '';
      const fullText = getFullLiveText();
      const hadActiveResults = Boolean(currentSessionFinal || currentInterim);

      committedBeforeRestart = '';
      currentSessionFinal = '';
      currentInterim = '';
      emit();

      // Restart recognizer cleanly only if current recognition already holds results,
      // so old ev.results won't reappear in the new remark
      if (hadActiveResults) {
        clearPendingTimers();
        teardownCurrentRecognizer('abort');
        scheduleRespawn(90);
      }
      return fullText;
    },
    deleteLastWord: () => {
      if (!active) return false;
      const fullText = getFullLiveText();
      if (!fullText) return false;

      const hadActiveResults = Boolean(currentSessionFinal || currentInterim);
      committedBeforeRestart = removeLastWordFromText(fullText);
      currentSessionFinal = '';
      currentInterim = '';
      emit();

      // Debounce recognizer reset so rapid multi-taps erase words instantly without resurrecting deleted words
      if (hadActiveResults || recognition) {
        if (deleteRestartTimer) window.clearTimeout(deleteRestartTimer);
        if (hadActiveResults) {
          teardownCurrentRecognizer('abort');
        }
        deleteRestartTimer = window.setTimeout(() => {
          deleteRestartTimer = null;
          if (!active || fatalError) return;
          if (!recognition) {
            scheduleRespawn(40);
          }
        }, 220);
      }
      return true;
    },
  };
}
