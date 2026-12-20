export type RemarkSeverity = 'normal' | 'restriction' | 'closure';

export type InspectionObjectType =
  | 'station'
  | 'haul'
  | 'switch'
  | 'track'
  | 'crossing'
  | 'isso'
  | 'km'
  | 'general';

export interface InspectionRemark {
  id: string;
  text: string;
  createdAt: number;
  /** Set ONLY when edited more than 5 minutes after createdAt */
  editedAt?: number;
  /** Neutral user highlight toggled via long-press or Highlight button */
  highlighted?: boolean;
  /** Marked as resolved/fixed by foreman after inspection */
  resolved?: boolean;
}

export interface InspectionGroup {
  id: string;
  /** Empty string for general remarks at the start of a note */
  objectName: string;
  /** Internal object classification used under the hood for grouping & summary breakdown */
  objectType?: InspectionObjectType;
  createdAt: number;
  /** Neutral user highlight for the whole block */
  highlighted?: boolean;
  remarks: InspectionRemark[];
}

export interface NoteItem {
  id: string;
  /** User-entered title (empty displays auto date placeholder) */
  title: string;
  groups: InspectionGroup[];
  createdAt: number;
  updatedAt: number;
  pinned?: boolean;
}

export type ThemeMode = 'auto' | 'light' | 'dark';
export type FontSizeMode = 'normal' | 'large' | 'xlarge';
export type KeepScreenAwakeMode = 'dictation' | 'editor';

export interface AppSettings {
  fontSize: FontSizeMode;
  theme: ThemeMode;
  /** Start/stop chime volume 0..100, default 50 */
  soundVolume: number;
  /** Haptic vibration feedback (Android / supported browsers), default true */
  vibrationEnabled: boolean;
  /** Keep phone screen awake during dictation only or throughout open inspection */
  keepScreenAwake: KeepScreenAwakeMode;
  /** Timestamp of the last external backup export (optional) */
  lastBackupAt?: number;
}

export const DEFAULT_SETTINGS: AppSettings = {
  fontSize: 'large',
  theme: 'auto',
  soundVolume: 50,
  vibrationEnabled: true,
  keepScreenAwake: 'dictation',
};

export const EDIT_GRACE_PERIOD_MS = 5 * 60 * 1000; // 5 minutes

const DB_NAME = 'puteyskiy-bloknot-db';
const DB_VERSION = 2;
const STORE_NOTES = 'notes';
const STORE_SETTINGS = 'settings';

let dbPromise: Promise<IDBDatabase> | null = null;

function openDB(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;

  dbPromise = new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      dbPromise = null;
      reject(new Error('IndexedDB unavailable'));
      return;
    }

    let req: IDBOpenDBRequest;
    try {
      req = indexedDB.open(DB_NAME, DB_VERSION);
    } catch (err) {
      dbPromise = null;
      reject(err);
      return;
    }

    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NOTES)) {
        const notesStore = db.createObjectStore(STORE_NOTES, { keyPath: 'id' });
        notesStore.createIndex('updatedAt', 'updatedAt', { unique: false });
      }
      if (!db.objectStoreNames.contains(STORE_SETTINGS)) {
        db.createObjectStore(STORE_SETTINGS, { keyPath: 'key' });
      }
      if (db.objectStoreNames.contains('recordings')) {
        db.deleteObjectStore('recordings');
      }
    };

    req.onsuccess = () => {
      const db = req.result;
      // iOS Safari routinely closes idle IndexedDB connections when PWA goes backgrounded —
      // clear cached promise so the next read/write reopens cleanly instead of failing forever!
      db.onclose = () => {
        dbPromise = null;
      };
      db.onversionchange = () => {
        dbPromise = null;
        try {
          db.close();
        } catch {
          // ignore
        }
      };
      resolve(db);
    };
    req.onerror = () => {
      dbPromise = null;
      reject(req.error);
    };
    req.onblocked = () => {
      dbPromise = null;
      reject(new Error('IndexedDB open blocked'));
    };
  });

  return dbPromise;
}

async function withDB<T>(op: (db: IDBDatabase) => Promise<T>): Promise<T> {
  try {
    const db = await openDB();
    return await op(db);
  } catch (err) {
    const name = (err as { name?: string })?.name ?? '';
    if (name === 'InvalidStateError' || name === 'TransactionInactiveError') {
      dbPromise = null;
      const freshDb = await openDB();
      return await op(freshDb);
    }
    throw err;
  }
}

function txDone<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function txComplete(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction error'));
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));
  });
}

export function generateId(): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID();
    }
  } catch {
    // Non-secure HTTP context or older WebView fallback
  }
  return `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export function formatDefaultDateTitle(timestamp: number): string {
  const dateLabel = new Date(timestamp).toLocaleDateString('ru-RU', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
  });
  return `Осмотр ${dateLabel}`;
}

export function getNoteDisplayTitle(
  note: Pick<NoteItem, 'title' | 'createdAt'> & { groups?: InspectionGroup[] }
): string {
  if (note.title.trim()) return note.title.trim();

  // Smart auto-title by first station / haul / object when user left title empty
  if (note.groups && note.groups.length > 0) {
    const stationOrHaul = note.groups.find((g) => {
      const name = g.objectName.trim();
      return (
        name.length > 0 &&
        (g.objectType === 'station' ||
          g.objectType === 'haul' ||
          /^(?:станци[яиею]|ст\.\s|перегон)/i.test(name))
      );
    });
    const leadRaw =
      stationOrHaul?.objectName.trim() ||
      note.groups.find((g) => g.objectName.trim().length > 0)?.objectName.trim();
    if (leadRaw) {
      const shortLead = leadRaw.replace(/^Станция\s+/i, 'Ст. ');
      const dateLabel = new Date(note.createdAt).toLocaleDateString('ru-RU', {
        day: '2-digit',
        month: '2-digit',
        year: 'numeric',
      });
      return `Осмотр — ${shortLead} (${dateLabel})`;
    }
  }

  return formatDefaultDateTitle(note.createdAt);
}

function normalizeNoteRecord(raw: Record<string, unknown>): NoteItem {
  const now = typeof raw.createdAt === 'number' ? raw.createdAt : Date.now();
  const updatedAt = typeof raw.updatedAt === 'number' ? raw.updatedAt : now;
  const id = typeof raw.id === 'string' ? raw.id : generateId();
  const title = typeof raw.title === 'string' ? raw.title : '';
  const pinned = Boolean(raw.pinned);

  if (Array.isArray(raw.groups)) {
    return {
      id,
      title,
      groups: raw.groups as InspectionGroup[],
      createdAt: now,
      updatedAt,
      pinned,
    };
  }

  const legacyContent = typeof raw.content === 'string' ? raw.content.trim() : '';
  const groups: InspectionGroup[] = [];
  if (legacyContent) {
    const lines = legacyContent
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);
    if (lines.length > 0) {
      groups.push({
        id: generateId(),
        objectName: '',
        createdAt: now,
        remarks: lines.map((line) => ({
          id: generateId(),
          text: line,
          createdAt: now,
        })),
      });
    }
  }

  return { id, title, groups, createdAt: now, updatedAt, pinned };
}

// ---------- NOTES ----------

export async function getAllNotes(): Promise<NoteItem[]> {
  return withDB(async (db) => {
    const tx = db.transaction(STORE_NOTES, 'readonly');
    const rawNotes = await txDone(tx.objectStore(STORE_NOTES).getAll());
    const notes = rawNotes.map((r) => normalizeNoteRecord(r as Record<string, unknown>));
    return notes.sort((a, b) => {
      if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
      return b.updatedAt - a.updatedAt;
    });
  });
}

export async function saveNote(note: NoteItem): Promise<NoteItem> {
  return withDB(async (db) => {
    const tx = db.transaction(STORE_NOTES, 'readwrite');
    tx.objectStore(STORE_NOTES).put(note);
    await txComplete(tx);
    return note;
  });
}

export async function saveNotesBatch(notes: NoteItem[]): Promise<void> {
  return withDB(async (db) => {
    const tx = db.transaction(STORE_NOTES, 'readwrite');
    const store = tx.objectStore(STORE_NOTES);
    for (const n of notes) {
      store.put(n);
    }
    await txComplete(tx);
  });
}

export async function deleteNote(noteId: string): Promise<void> {
  return withDB(async (db) => {
    const tx = db.transaction(STORE_NOTES, 'readwrite');
    tx.objectStore(STORE_NOTES).delete(noteId);
    await txComplete(tx);
  });
}

export function createEmptyNote(): NoteItem {
  const now = Date.now();
  return {
    id: generateId(),
    title: '',
    groups: [],
    createdAt: now,
    updatedAt: now,
    pinned: false,
  };
}

export function updateRemarkWithGrace(
  remark: InspectionRemark,
  newText: string,
  now = Date.now()
): InspectionRemark {
  if (newText === remark.text) return remark;
  const elapsed = now - remark.createdAt;
  return {
    ...remark,
    text: newText,
    editedAt: elapsed > EDIT_GRACE_PERIOD_MS ? now : remark.editedAt,
  };
}

// ---------- SETTINGS ----------

export async function loadSettings(): Promise<AppSettings> {
  return withDB(async (db) => {
    const tx = db.transaction(STORE_SETTINGS, 'readonly');
    const row = await txDone(tx.objectStore(STORE_SETTINGS).get('appSettings'));
    if (!row?.value) return { ...DEFAULT_SETTINGS };
    return {
      fontSize: row.value.fontSize ?? DEFAULT_SETTINGS.fontSize,
      theme: row.value.theme ?? DEFAULT_SETTINGS.theme,
      soundVolume:
        typeof row.value.soundVolume === 'number'
          ? row.value.soundVolume
          : DEFAULT_SETTINGS.soundVolume,
      vibrationEnabled:
        typeof row.value.vibrationEnabled === 'boolean'
          ? row.value.vibrationEnabled
          : DEFAULT_SETTINGS.vibrationEnabled,
      keepScreenAwake:
        row.value.keepScreenAwake === 'editor' || row.value.keepScreenAwake === 'dictation'
          ? row.value.keepScreenAwake
          : DEFAULT_SETTINGS.keepScreenAwake,
      lastBackupAt:
        typeof row.value.lastBackupAt === 'number' ? row.value.lastBackupAt : undefined,
    };
  });
}

export async function saveSettings(settings: AppSettings): Promise<void> {
  return withDB(async (db) => {
    const tx = db.transaction(STORE_SETTINGS, 'readwrite');
    tx.objectStore(STORE_SETTINGS).put({ key: 'appSettings', value: settings });
    await txComplete(tx);
  });
}

// ---------- AUTOMATIC INTERNAL SNAPSHOT BACKUP (INSIDE APP STORAGE) ----------

export interface AutoBackupSnapshot {
  savedAt: number;
  notes: NoteItem[];
}

export async function saveAutoBackupSnapshot(notes: NoteItem[]): Promise<void> {
  try {
    await withDB(async (db) => {
      const tx = db.transaction(STORE_SETTINGS, 'readwrite');
      const snapshot: AutoBackupSnapshot = {
        savedAt: Date.now(),
        notes,
      };
      tx.objectStore(STORE_SETTINGS).put({ key: 'autoBackupSnapshot', value: snapshot });
      await txComplete(tx);
    });
  } catch {
    // Non-fatal internal snapshot failure
  }
}

export async function loadAutoBackupSnapshot(): Promise<AutoBackupSnapshot | null> {
  try {
    return await withDB(async (db) => {
      const tx = db.transaction(STORE_SETTINGS, 'readonly');
      const row = await txDone(tx.objectStore(STORE_SETTINGS).get('autoBackupSnapshot'));
      if (!row?.value || !Array.isArray(row.value.notes)) return null;
      return row.value as AutoBackupSnapshot;
    });
  } catch {
    return null;
  }
}
