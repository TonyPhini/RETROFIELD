// Archivio offline nel browser (IndexedDB): progetti scaricati con la loro base e le foto
// non ancora caricate. Nell'app Tauri lo stesso ruolo lo avrà il disco del telefono.

import type { Conflict, Mode, Receipt } from './api';
import type { Project } from './rgis';

export interface LocalProject {
  /// `srv:<nome sul server>`, `dav:<nome nella cartella WebDAV>` oppure `file:<nome file>`.
  key: string;
  title: string;
  /// Progetto sul server e versione da cui parte la copia locale.
  /// `mode`: con chi si sincronizza (assente nei progetti scaricati prima di WebDAV = server).
  server?: { name: string; version: number; mode?: Mode };
  /// L'ultima versione scaricata: serve al merge.
  base: Project;
  /// La copia che si modifica in campo.
  local: Project;
  /// Modifiche fatte dall'ultima sincronizzazione.
  edits: number;
  /// Vero se `base` non è una versione del server così com'è, ma la copia inviata con i numeri
  /// nuovi (si è continuato a misurare durante la sincronizzazione).
  baseRebuilt?: boolean;
  /// L'ultimo invio, finché il risultato non è stato messo nella copia locale. Si salva prima di
  /// inviare: se la risposta si perde (o l'app si chiude) si chiede al server se è arrivato.
  pending?: { id: string; sent: Project; edits: number; receipt?: Receipt };
  /// Conflitti delle ultime sincronizzazioni, da rivedere.
  conflicts?: (Conflict & { version: number })[];
  updated: number;
}

export interface StoredFile {
  id: string; // `${chiave progetto}|${percorso}`
  project: string;
  path: string;
  blob: Blob;
  uploaded: boolean;
  /// La chiave del progetto finché la foto non è inviata (poi assente): l'indice `waiting`
  /// conta e trova le foto da inviare senza leggerle. Leggere tutte le foto di tutti i
  /// progetti per contarle faceva chiudere la pagina all'iPhone (memoria).
  waiting?: string;
}

let dbp: Promise<IDBDatabase> | null = null;

function db(): Promise<IDBDatabase> {
  dbp ??= new Promise((resolve, reject) => {
    const req = indexedDB.open('retrofield', 2);
    req.onupgradeneeded = (ev) => {
      const tx = req.transaction!;
      if (ev.oldVersion < 1) {
        req.result.createObjectStore('projects', { keyPath: 'key' });
        req.result.createObjectStore('files', { keyPath: 'id' }).createIndex('project', 'project');
      }
      if (ev.oldVersion < 2) {
        const store = tx.objectStore('files');
        store.createIndex('waiting', 'waiting');
        // Le foto già salvate: una alla volta, per non tenerle tutte in memoria.
        store.openCursor().onsuccess = (e) => {
          const cursor = (e.target as IDBRequest<IDBCursorWithValue | null>).result;
          if (!cursor) return;
          const f = cursor.value as StoredFile;
          if (!f.uploaded && f.waiting !== f.project) cursor.update({ ...f, waiting: f.project });
          cursor.continue();
        };
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbp;
}

async function run<T>(store: string, mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  // Una scrittura è fatta quando è sul disco, non quando è stata accettata: se l'app si chiude un
  // istante dopo «Saved», il punto c'è. Anche la memoria piena si scopre solo alla fine.
  const tx = (await db()).transaction(store, mode, { durability: mode === 'readwrite' ? 'strict' : 'default' });
  return new Promise((resolve, reject) => {
    const req = fn(tx.objectStore(store));
    if (mode === 'readwrite') tx.oncomplete = () => resolve(req.result);
    else req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
    tx.onabort = () => reject(tx.error ?? req.error ?? new Error('Not saved: storage error'));
  });
}

export const projects = {
  all: () => run<LocalProject[]>('projects', 'readonly', (s) => s.getAll()),
  get: (key: string) => run<LocalProject | undefined>('projects', 'readonly', (s) => s.get(key)),
  put: (p: LocalProject) => run('projects', 'readwrite', (s) => s.put({ ...p, updated: Date.now() })),
  remove: (key: string) => run('projects', 'readwrite', (s) => s.delete(key)),
};

export const files = {
  get: (project: string, path: string) =>
    run<StoredFile | undefined>('files', 'readonly', (s) => s.get(`${project}|${path}`)),
  put: (f: Omit<StoredFile, 'id' | 'waiting'>) => {
    const { waiting: _, ...rest } = f as StoredFile;
    const record: StoredFile = { ...rest, id: `${f.project}|${f.path}` };
    if (!f.uploaded) record.waiting = f.project;
    return run('files', 'readwrite', (s) => s.put(record));
  },
  of: (project: string) => run<StoredFile[]>('files', 'readonly', (s) => s.index('project').getAll(project)),
  /// Solo le foto da inviare (le altre non si leggono).
  pending: (project: string) => run<StoredFile[]>('files', 'readonly', (s) => s.index('waiting').getAll(project)),
  /// Quante foto restano da inviare, senza leggerle.
  pendingCount: (project: string) => run<number>('files', 'readonly', (s) => s.index('waiting').count(project)),
  remove: (project: string, path: string) => run('files', 'readwrite', (s) => s.delete(`${project}|${path}`)),
  /// Tutti i file di un progetto tolto dal dispositivo (foto, scansioni, modelli): senza il
  /// progetto non sono più raggiungibili e occuperebbero spazio per sempre. Restituisce quanti.
  removeAll: async (project: string) => {
    const keys = await run<IDBValidKey[]>('files', 'readonly', (s) => s.index('project').getAllKeys(project));
    for (const k of keys) await run('files', 'readwrite', (s) => s.delete(k));
    return keys.length;
  },
  /// Le foto passano al nuovo nome del progetto (dopo la pubblicazione: `loc:…` → `dav:…`).
  rekey: async (from: string, to: string) => {
    for (const f of await files.of(from)) {
      await files.put({ project: to, path: f.path, blob: f.blob, uploaded: f.uploaded });
      await run('files', 'readwrite', (s) => s.delete(f.id));
    }
  },
};
