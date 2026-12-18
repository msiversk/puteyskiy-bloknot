import { DEFAULT_RAILWAY_RULES, DictionaryRule } from '../data/railwayDictionary';
import { detectDeviceProfile } from '../utils/deviceProfile';

export type RemarkSeverity = 'normal' | 'restriction' | 'closure';

export type InspectionType =
  | 'current'
  | 'commission'
  | 'seasonal'
  | 'isso'
  | 'unscheduled';

export const INSPECTION_TYPE_LABELS: Record<InspectionType, string> = {
  current: 'Текущий обход',
  commission: 'Комиссионный (КМО)',
  seasonal: 'Сезонный осмотр',
  isso: 'Осмотр ИССО',
  unscheduled: 'Внеочередной',
};

export interface InspectionPassport {
  inspectionType: InspectionType;
  location: string;
  trackInfo: string;
}

export interface InspectorProfile {
  division: string;
  section: string;
  role: string;
  fullName: string;
}

export interface InspectionRemark {
  id: string;
  text: string;
  createdAt: number;
  /** Set ONLY when edited more than 5 minutes after createdAt */
  editedAt?: number;
  /** Neutral user highlight toggled via long-press */
  highlighted?: boolean;
}

export interface InspectionGroup {
  id: string;
  /** Empty string for ungrouped/general remarks at the start of a note */
  objectName: string;
  createdAt: number;
  /** Neutral user highlight for the whole block toggled via long-press */
  highlighted?: boolean;
  remarks: InspectionRemark[];
}

export interface NoteItem {
  id: string;
  /** User-entered title (empty means display auto date placeholder) */
  title: string;
  passport?: InspectionPassport;
  groups: InspectionGroup[];
  createdAt: number;
  updatedAt: number;
  pinned?: boolean;
}

export type WhisperModelId =
  | 'onnx-community/whisper-small'
  | 'onnx-community/whisper-base'
  | 'onnx-community/whisper-tiny';
export type ThemeMode = 'auto' | 'light' | 'dark';

export interface AppSettings {
  selectedModel: WhisperModelId;
  autoCorrect: boolean;
  /** Start/stop beep volume 0..100, default 50 */
  soundVolume: number;
  theme: ThemeMode;
  fieldMode: boolean;
  /** Optional stronger wind/train noise filter */
  windFilter: boolean;
  profile: InspectorProfile;
}

export const DEFAULT_PROFILE: InspectorProfile = {
  division: '',
  section: '',
  role: '',
  fullName: '',
};

export const DEFAULT_PASSPORT: InspectionPassport = {
  inspectionType: 'current',
  location: '',
  trackInfo: '',
};

export function createDefaultSettings(): AppSettings {
  const { recommendedModel } = detectDeviceProfile();
  return {
    selectedModel: recommendedModel,
    autoCorrect: true,
    soundVolume: 50,
    theme: 'auto',
    fieldMode: false,
    windFilter: false,
    profile: { ...DEFAULT_PROFILE },
  };
}

export const DEFAULT_SETTINGS: AppSettings = createDefaultSettings();

export const EDIT_GRACE_PERIOD_MS = 5 * 60 * 1000; // 5 minutes

const DB_NAME = 'puteyskiy-bloknot-db';
const DB_VERSION = 2;
const STORE_NOTES = 'notes';
const STORE_SETTINGS = 'settings';

let dbPromise: Promise<IDBDatabase> | null = null;

function openDB(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;

  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);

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

    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });

  return dbPromise;
}

function txDone<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export function generateId(): string {
  if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) {
    return crypto.randomUUID();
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

export function getNoteDisplayTitle(note: Pick<NoteItem, 'title' | 'createdAt'>): string {
  return note.title.trim() || formatDefaultDateTitle(note.createdAt);
}

function normalizeNoteRecord(raw: Record<string, unknown>): NoteItem {
  const now = typeof raw.createdAt === 'number' ? raw.createdAt : Date.now();
  const updatedAt = typeof raw.updatedAt === 'number' ? raw.updatedAt : now;
  const id = typeof raw.id === 'string' ? raw.id : generateId();
  const title = typeof raw.title === 'string' ? raw.title : '';
  const pinned = Boolean(raw.pinned);
  const passport =
    raw.passport && typeof raw.passport === 'object'
      ? { ...DEFAULT_PASSPORT, ...(raw.passport as Partial<InspectionPassport>) }
      : undefined;

  if (Array.isArray(raw.groups)) {
    return {
      id,
      title,
      passport,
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

  return { id, title, passport, groups, createdAt: now, updatedAt, pinned };
}

// ---------- NOTES ----------

export async function getAllNotes(): Promise<NoteItem[]> {
  const db = await openDB();
  const tx = db.transaction(STORE_NOTES, 'readonly');
  const rawNotes = await txDone(tx.objectStore(STORE_NOTES).getAll());
  const notes = rawNotes.map((r) => normalizeNoteRecord(r as Record<string, unknown>));
  return notes.sort((a, b) => {
    if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
    return b.updatedAt - a.updatedAt;
  });
}

export async function saveNote(note: NoteItem): Promise<NoteItem> {
  const db = await openDB();
  const tx = db.transaction(STORE_NOTES, 'readwrite');
  await txDone(tx.objectStore(STORE_NOTES).put(note));
  return note;
}

export async function saveNotesBatch(notes: NoteItem[]): Promise<void> {
  const db = await openDB();
  const tx = db.transaction(STORE_NOTES, 'readwrite');
  const store = tx.objectStore(STORE_NOTES);
  for (const n of notes) {
    store.put(n);
  }
  await new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function deleteNote(noteId: string): Promise<void> {
  const db = await openDB();
  const tx = db.transaction(STORE_NOTES, 'readwrite');
  await txDone(tx.objectStore(STORE_NOTES).delete(noteId));
}

export function createEmptyNote(): NoteItem {
  const now = Date.now();
  return {
    id: generateId(),
    title: '',
    passport: { ...DEFAULT_PASSPORT },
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

// ---------- SETTINGS & DICTIONARY ----------

export async function loadSettings(): Promise<AppSettings> {
  const db = await openDB();
  const tx = db.transaction(STORE_SETTINGS, 'readonly');
  const row = await txDone(tx.objectStore(STORE_SETTINGS).get('appSettings'));
  const defaults = createDefaultSettings();
  if (!row?.value) return defaults;
  return {
    ...defaults,
    ...row.value,
    profile: { ...DEFAULT_PROFILE, ...(row.value.profile || {}) },
  };
}

export async function saveSettings(settings: AppSettings): Promise<void> {
  const db = await openDB();
  const tx = db.transaction(STORE_SETTINGS, 'readwrite');
  await txDone(tx.objectStore(STORE_SETTINGS).put({ key: 'appSettings', value: settings }));
}

export async function loadDictionaryRules(): Promise<DictionaryRule[]> {
  const db = await openDB();
  const tx = db.transaction(STORE_SETTINGS, 'readonly');
  const row = await txDone(tx.objectStore(STORE_SETTINGS).get('dictionaryRules'));

  if (!row?.value || !Array.isArray(row.value)) {
    return DEFAULT_RAILWAY_RULES.map((r) => ({ ...r, patterns: [...r.patterns] }));
  }

  const saved: DictionaryRule[] = row.value;
  const savedMap = new Map(saved.map((r) => [r.id, r]));

  const mergedBuiltins = DEFAULT_RAILWAY_RULES.map((def) => {
    const existing = savedMap.get(def.id);
    if (existing) return existing;
    return { ...def, patterns: [...def.patterns] };
  });

  const customRules = saved.filter((r) => r.isCustom);
  return [...customRules, ...mergedBuiltins];
}

export async function saveDictionaryRules(rules: DictionaryRule[]): Promise<void> {
  const db = await openDB();
  const tx = db.transaction(STORE_SETTINGS, 'readwrite');
  await txDone(tx.objectStore(STORE_SETTINGS).put({ key: 'dictionaryRules', value: rules }));
}
