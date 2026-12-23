// Client di sincronizzazione. Due modalità con la stessa interfaccia:
// - server RETROFIELD (crates/retrofield-server), via HTTP: nel browser e nell'app;
// - cartella cloud WebDAV/Nextcloud (crates/retrofield-sync), con i comandi nativi di
//   Tauri: solo nell'app, perché dal browser il CORS blocca le chiamate WebDAV.

import { allowLocalNetwork, invoke, invokeBytes } from './invoke';

import type { Renumbering } from './rebase';
import type { Project } from './rgis';
import { getSecret, SECRET, secureStorage, setSecret } from './secrets';

export type Mode = 'server' | 'webdav';

export interface Settings {
  mode: Mode;
  /// Indirizzo del server; vuoto = lo stesso da cui è servita l'app (solo nel browser).
  server: string;
  user: string;
  token: string;
  /// Cartella WebDAV, per Nextcloud `https://<server>/remote.php/dav/files/<utente>/RETROFIELD`.
  webdavUrl: string;
  webdavUser: string;
  /// Per Nextcloud una password per applicazione, non quella dell'account.
  webdavPassword: string;
  /// Segnalazioni automatiche degli errori, con la sincronizzazione, nella cartella del progetto
  /// sul server o su WebDAV (mai a servizi esterni, mai la posizione). Spento di default.
  reportErrors: boolean;
}

export interface ServerProject {
  name: string;
  title: string;
  version: number;
  updated: number;
}

export interface Conflict {
  kind: 'both_edited' | 'edited_locally_deleted_remotely' | 'deleted_locally_edited_remotely' | 'layer_missing';
  path: string;
  ours: unknown;
  theirs: unknown;
}

/// Come è finito un invio: la versione creata, i numeri cambiati, i conflitti.
export interface Receipt extends Renumbering {
  version: number;
  conflicts?: Conflict[];
}

export interface SyncResult extends Receipt {
  project: Project;
  conflicts: Conflict[];
  created_version: boolean;
  /// Lo stesso mandato con l'invio, se chi risponde dà le ricevute (non i server fino alla 0.3.4).
  sync_id?: string;
}

export interface Upload {
  version: number;
  base: Project;
  /// Vero se `base` non è la versione `version` così com'è (LocalProject.baseRebuilt).
  baseRebuilt: boolean;
  project: Project;
  id: string;
}

/// Vero dentro l'app Tauri (iPhone, Android, desktop), falso nel browser.
export const inApp = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;

const KEY = 'retrofield.settings';
const DEFAULTS: Settings = {
  mode: 'server',
  server: '',
  user: '',
  token: '',
  webdavUrl: '',
  webdavUser: '',
  webdavPassword: '',
  reportErrors: false,
};

export function loadSettings(): Settings {
  try {
    const s = { ...DEFAULTS, ...JSON.parse(localStorage.getItem(KEY) ?? '{}') };
    if (!inApp) s.mode = 'server';
    // Con il Keychain/Keystore token e password stanno lì (secrets.ts).
    // Se l'archivio sicuro non è riuscito a salvarle restano nelle impostazioni (saveSettings).
    if (secureStorage()) {
      s.token = getSecret(SECRET.token) ?? s.token ?? '';
      s.webdavPassword = getSecret(SECRET.webdavPassword) ?? s.webdavPassword ?? '';
    }
    return s;
  } catch {
    return { ...DEFAULTS };
  }
}

export function saveSettings(s: Settings) {
  try {
    if (secureStorage()) {
      // Token e password escono dalle impostazioni solo dopo che il Keychain/Keystore li ha
      // salvati davvero: se non ci riesce restano qui (meno protetti, ma non persi al riavvio)
      // e l'app lo dice.
      const full = s;
      void Promise.all([setSecret(SECRET.token, full.token), setSecret(SECRET.webdavPassword, full.webdavPassword)]).then(([token, pass]) => {
        if (token && pass) return;
        try {
          localStorage.setItem(KEY, JSON.stringify({ ...full, token: token ? '' : full.token, webdavPassword: pass ? '' : full.webdavPassword }));
        } catch {
          /* archiviazione non disponibile */
        }
        if ((!token && full.token) || (!pass && full.webdavPassword))
          window.dispatchEvent(new CustomEvent('rf:warn', { detail: 'The phone could not save the password in its secure storage: it is kept in the app settings instead.' }));
      });
      s = { ...s, token: '', webdavPassword: '' };
    }
    localStorage.setItem(KEY, JSON.stringify(s));
  } catch {
    /* archiviazione non disponibile: le impostazioni valgono per questa sessione */
  }
}

/// Dove si sincronizza adesso, in parole: compare nell'elenco dei progetti.
export function describeTarget(s = loadSettings()): string {
  if (s.mode === 'webdav') {
    if (!s.webdavUrl) return 'WebDAV folder not set';
    // Un indirizzo scritto male non deve bloccare l'elenco dei progetti.
    try {
      return `WebDAV folder ${new URL(s.webdavUrl).host}`;
    } catch {
      return `WebDAV folder ${s.webdavUrl} (check the address)`;
    }
  }
  return s.server ? `Server ${s.server}` : 'Server';
}

// --- server RETROFIELD ------------------------------------------------------

const enc = (name: string) => encodeURIComponent(name);
const encPath = (path: string) => path.split('/').map(encodeURIComponent).join('/');

async function request(method: string, path: string, body?: BodyInit, json = true): Promise<Response> {
  const s = loadSettings();
  if (inApp && !s.server) throw new Error('Set the server address in the settings.');
  const headers: Record<string, string> = {};
  if (s.token) headers.authorization = `Bearer ${s.token}`;
  if (s.user) headers['x-retrofield-user'] = s.user;
  if (body && json) headers['content-type'] = 'application/json';
  const url = `${s.server.replace(/\/$/, '')}/api${path}`;
  if (inApp) return nativeRequest(method, url, headers, body);
  let res: Response;
  try {
    res = await fetch(url, { method, headers, body });
  } catch {
    throw new Error('Server unreachable: are you offline? Your changes stay on this device.');
  }
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: res.statusText }));
    throw new Error(err.error ?? `Error ${res.status}`);
  }
  return res;
}

/// Nell'app le richieste passano dal lato nativo (comando server_request): dalla pagina
/// tauri:// WebKit può bloccare l'HTTP in chiaro verso il server in rete locale.
async function nativeRequest(method: string, url: string, headers: Record<string, string>, body?: BodyInit): Promise<Response> {
  await allowLocalNetwork(url);
  const blob = body == null ? new Blob() : await new Response(body).blob();
  const h = (v: string) => encodeURIComponent(v);
  const data = await readable(
    invokeBytes<ArrayBuffer>('server_request', blob, { 'x-method': method, 'x-url': h(url), 'x-headers': h(JSON.stringify(headers)) }),
  );
  return new Response(data.byteLength ? data : null, { status: data.byteLength ? 200 : 204 });
}

async function call<T>(method: string, path: string, body?: BodyInit, json = true): Promise<T> {
  const res = await request(method, path, body, json);
  if (res.status === 204) return undefined as T;
  return res.json();
}

const server = {
  list: () => call<ServerProject[]>('GET', '/projects'),
  latest: (name: string) => call<{ version: number; project: Project }>('GET', `/projects/${enc(name)}`),
  create: async (name: string, p: Project) => {
    await call<{ version: number }>('POST', `/projects/${enc(name)}`, JSON.stringify(p));
  },
  // Il server tiene già la versione di partenza: `base` serve solo se è stata ricostruita.
  sync: (name: string, u: Upload) =>
    call<SyncResult>('POST', `/projects/${enc(name)}/sync`, JSON.stringify({ base_version: u.version, project: u.project, sync_id: u.id, ...(u.baseRebuilt ? { base: u.base } : {}) })),
  /// La ricevuta di un invio, null se non è arrivato (o se il server non dà le ricevute).
  applied: async (name: string, id: string): Promise<Receipt | null> => {
    try {
      return await call<Receipt | null>('GET', `/projects/${enc(name)}/sync/${enc(id)}`);
    } catch (e) {
      if (/\b40[45]\b|not found/i.test((e as Error).message)) return null;
      throw e;
    }
  },
  putFile: (name: string, path: string, blob: Blob) =>
    call<void>('PUT', `/projects/${enc(name)}/files/${encPath(path)}`, blob, false),
  getFile: async (name: string, path: string) =>
    (await request('GET', `/projects/${enc(name)}/files/${encPath(path)}`)).blob(),
};

// --- cartella cloud (comandi nativi dell'app) ------------------------------

function folderArgs() {
  const s = loadSettings();
  if (!s.webdavUrl) throw new Error('Set the WebDAV folder address in the settings.');
  return {
    folder: { kind: 'webdav', url: s.webdavUrl, user: s.webdavUser, password: s.webdavPassword },
    author: s.user || s.webdavUser || 'anonimo',
  };
}

/// Gli errori dei comandi nativi arrivano come testo già leggibile.
async function readable<T>(reply: Promise<T>): Promise<T> {
  try {
    return await reply;
  } catch (e) {
    throw new Error(typeof e === 'string' ? e : (e as Error).message);
  }
}

async function native<T>(cmd: string, args: Parameters<typeof invoke>[1]): Promise<T> {
  // Una cartella WebDAV può stare su un disco di rete dell'ufficio.
  await allowLocalNetwork(loadSettings().webdavUrl);
  return readable(invoke<T>(cmd, args));
}

const cloud = {
  list: () => native<ServerProject[]>('cloud_list', folderArgs()),
  latest: (name: string) => native<{ version: number; project: Project }>('cloud_latest', { ...folderArgs(), name }),
  create: async (name: string, project: Project) => {
    await native<number>('cloud_publish', { ...folderArgs(), name, project });
  },
  sync: async (name: string, u: Upload): Promise<SyncResult> => ({
    ...(await native<SyncResult>('cloud_sync', { ...folderArgs(), name, upload: u })),
    sync_id: u.id,
  }),
  applied: (name: string, id: string) => native<Receipt | null>('cloud_applied', { ...folderArgs(), name, syncId: id }),
  putFile: async (name: string, path: string, blob: Blob) => {
    const { folder, author } = folderArgs();
    // Le intestazioni accettano solo ASCII: i valori viaggiano codificati.
    const h = (v: string) => encodeURIComponent(v);
    await allowLocalNetwork(loadSettings().webdavUrl);
    await readable(
      invokeBytes<void>('cloud_put_file', blob, { 'x-folder': h(JSON.stringify(folder)), 'x-author': h(author), 'x-project': h(name), 'x-path': h(path) }),
    );
  },
  getFile: async (name: string, path: string) =>
    new Blob([await native<ArrayBuffer>('cloud_get_file', { ...folderArgs(), name, path })]),
};

export type Client = typeof server;

/// Il client di una modalità: un progetto si sincronizza sempre con quella da cui è
/// stato scaricato, anche se intanto le impostazioni sono cambiate.
export function apiFor(mode: Mode): Client {
  return mode === 'webdav' ? cloud : server;
}

/// Il client della modalità scelta nelle impostazioni (elenco, scaricamento, pubblicazione).
export const api = new Proxy({} as Client, {
  get: (_, key: keyof Client) => apiFor(loadSettings().mode)[key],
});
