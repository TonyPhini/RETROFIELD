// Credenziali (token del server, password WebDAV e NTRIP) nell'archivio sicuro del telefono:
// Keychain su iPhone, Keystore su Android (comandi secret_* del plugin device). Nel browser e
// sul computer, dove l'archivio non c'è, restano nel localStorage come prima.
//
// Le impostazioni si leggono in modo sincrono (loadSettings): le credenziali si caricano una
// volta all'avvio (initSecrets) in una copia in memoria.

import { invoke } from './invoke';

import { inApp } from './api';
import { logEvent } from './bugreport';

export const SECRET = {
  token: 'settings.token',
  webdavPassword: 'settings.webdavPassword',
  ntripPassword: 'gnss.caster.password',
} as const;

const cache = new Map<string, string>();
/// Credenziali in memoria che l'archivio sicuro non ha ancora salvato.
const unsaved = new Set<string>();
let secure = false;

/// Vero se le credenziali stanno nel Keychain/Keystore (dopo initSecrets).
export const secureStorage = () => secure;

export function getSecret(key: string): string | undefined {
  return cache.get(key);
}

/// Salva (o cancella, con stringa vuota) una credenziale. Senza archivio sicuro non fa nulla:
/// chi chiama la tiene nel proprio salvataggio. Si risolve con true se l'archivio l'ha salvata.
export function setSecret(key: string, value: string): Promise<boolean> {
  if (!secure) return Promise.resolve(false);
  // Già salvata così: niente da fare (ma si riprova se l'ultimo salvataggio non era riuscito).
  if (cache.get(key) === value && !unsaved.has(key)) return Promise.resolve(true);
  if (value) cache.set(key, value);
  else cache.delete(key);
  const p = value ? invoke('plugin:device|secret_set', { key, value }) : invoke('plugin:device|secret_delete', { key });
  return p.then(
    () => {
      unsaved.delete(key);
      return true;
    },
    (e) => {
      unsaved.add(key);
      logEvent('error', `secret ${key}: ${e}`);
      return false;
    },
  );
}

function readJson(k: string): Record<string, any> | null {
  try {
    return JSON.parse(localStorage.getItem(k) ?? 'null');
  } catch {
    return null;
  }
}

function writeJson(k: string, v: unknown) {
  try {
    localStorage.setItem(k, JSON.stringify(v));
  } catch {
    /* niente */
  }
}

/// Carica le credenziali dall'archivio sicuro e vi sposta quelle ancora nel localStorage
/// (installazioni precedenti), togliendole da lì.
export async function initSecrets() {
  if (!inApp) return;
  try {
    // Mai bloccare l'avvio: senza risposta in pochi secondi si resta al localStorage.
    const values = await Promise.race([
      Promise.all(Object.values(SECRET).map((key) => invoke<string | null>('plugin:device|secret_get', { key }).then((v) => [key, v] as const))),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('timeout')), 4000)),
    ]);
    for (const [key, v] of values) if (v) cache.set(key, v);
    secure = true;
  } catch (e) {
    // Sul computer il plugin non ha l'archivio: si resta al localStorage.
    logEvent('info', `secure storage not available: ${e}`);
    return;
  }
  // Dal localStorage si toglie solo ciò che il Keychain/Keystore ha davvero salvato: se il
  // salvataggio non riesce la password resta dov'era (non va persa).
  const moveOut = async (key: string, value: unknown) => cache.has(key) || (await setSecret(key, String(value)));
  const settings = readJson('retrofield.settings');
  if (settings) {
    let moved = false;
    for (const [field, key] of [['token', SECRET.token], ['webdavPassword', SECRET.webdavPassword]] as const) {
      if (settings[field] && (await moveOut(key, settings[field]))) {
        delete settings[field];
        moved = true;
      }
    }
    if (moved) writeJson('retrofield.settings', settings);
  }
  const gnss = readJson('retrofield.gnss');
  if (gnss?.caster?.password && (await moveOut(SECRET.ntripPassword, gnss.caster.password))) {
    delete gnss.caster.password;
    writeJson('retrofield.gnss', gnss);
  }
}
