export interface LiveSpeechCallbacks {
  onLiveText: (confirmed: string, interim: string) => void;
  onError: (code: 'not-supported' | 'network' | 'not-allowed' | 'unknown', message: string) => void;
  onStoppedUnexpectedly?: () => void;
}

export interface LiveSpeechSession {
  stop: () => string;
  cancel: () => void;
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
 * Starts instant live Russian streaming speech recognition (Apple Speech on iOS Safari,
 * Google Speech on Android/Desktop Chrome). Auto-restarts seamlessly across mobile silence pauses
 * so inspectors can dictate continuously while walking, with words appearing live immediately.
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
  let fatalError = false;

  // Accumulated finalized chunks across auto-restarts
  let committedBeforeRestart = '';
  let currentSessionFinal = '';
  let currentInterim = '';

  const getCombinedConfirmed = () =>
    [committedBeforeRestart, currentSessionFinal].filter(Boolean).join(' ').trim();

  const emit = () => {
    callbacks.onLiveText(getCombinedConfirmed(), currentInterim.trim());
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
      if (!active) return;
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
      if (!active) return;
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
        restartTimer = window.setTimeout(() => {
          if (active && !fatalError) {
            try {
              spawn();
            } catch {
              active = false;
              callbacks.onStoppedUnexpectedly?.();
            }
          }
        }, 160);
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
      if (restartTimer) {
        window.clearTimeout(restartTimer);
        restartTimer = null;
      }
      const fullText = [committedBeforeRestart, currentSessionFinal, currentInterim]
        .filter(Boolean)
        .join(' ')
        .trim();

      if (recognition) {
        recognition.onresult = null;
        recognition.onerror = null;
        recognition.onend = null;
        try {
          recognition.stop();
        } catch {
          // ignore
        }
        recognition = null;
      }
      return fullText;
    },
    cancel: () => {
      active = false;
      if (restartTimer) {
        window.clearTimeout(restartTimer);
        restartTimer = null;
      }
      if (recognition) {
        recognition.onresult = null;
        recognition.onerror = null;
        recognition.onend = null;
        try {
          recognition.abort();
        } catch {
          // ignore
        }
        recognition = null;
      }
    },
  };
}
