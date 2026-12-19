import { invoke } from '../invoke';
import { inApp } from '../api';
import { logEvent } from '../bugreport';
import { projects } from '../store';

import { current } from './state';

// --- copia di sicurezza automatica del progetto aperto ------------------------------------
//
// I progetti stanno nella memoria della WebView (IndexedDB): se l'app viene cancellata o il
// sistema ne svuota i dati, le modifiche non sincronizzate si perdono. Una copia .rgis del
// progetto aperto va nella cartella Exports (iPhone: app File → Sul mio iPhone → RETROFIELD →
// Exports), un minuto dopo l'ultima modifica e quando l'app va in secondo piano. Si riapre con
// «Open an .rgis file…». Le foto non ci sono (restano nell'app finché non si sincronizza).

const DELAY_MS = 60_000;
let timer: number | undefined;
let dirty = false;
const tags = new Map<string, string>();
export let lastBackup: { at: number; file: string } | null = null;

/// `tag`: aggiunto al nome quando un altro progetto sul dispositivo ha lo stesso titolo, perché
/// le due copie non si sovrascrivano.
export const backupName = (title: string, tag = '') =>
  `RETROFIELD backup - ${title.replace(/[^\p{L}\p{N}_. -]/gu, '_').trim() || 'project'}${tag ? ` (${tag})` : ''}.rgis`;

/// Un segno breve e stabile del progetto, dalla sua chiave (`loc:1730…` → le ultime cifre;
/// `srv:nome` → «srv»).
function keyTag(key: string): string {
  const [kind, rest = ''] = key.split(/:(.*)/s);
  return kind === 'loc' ? rest.slice(-5) : kind;
}

/// Da chiamare dopo ogni salvataggio del progetto aperto.
export function scheduleBackup() {
  if (!inApp) return;
  dirty = true;
  clearTimeout(timer);
  timer = window.setTimeout(() => void backupNow(), DELAY_MS);
}

export async function backupNow() {
  clearTimeout(timer);
  timer = undefined;
  const p = current;
  if (!inApp || !dirty || !p) return;
  dirty = false;
  try {
    // L'elenco dei progetti si legge una volta per progetto e titolo, non a ogni copia.
    const id = `${p.key}|${p.title}`;
    let tag = tags.get(id);
    if (tag === undefined) {
      const same = (await projects.all()).filter((x) => x.key !== p.key && x.title.trim().toLowerCase() === p.title.trim().toLowerCase());
      // Se anche il segno coincide (due file aperti con lo stesso titolo) si usa la chiave
      // intera, resa adatta a un nome di file.
      tag = !same.length ? '' : same.some((x) => keyTag(x.key) === keyTag(p.key)) ? p.key.replace(/[^\p{L}\p{N}_.-]/gu, '_').slice(-24) : keyTag(p.key);
      tags.set(id, tag);
    }
    const name = backupName(p.title, tag);
    const bytes = new TextEncoder().encode(JSON.stringify(p.local));
    const path = await invoke<string>('plugin:device|save_export', bytes, { headers: { 'x-name': encodeURIComponent(name) } });
    lastBackup = { at: Date.now(), file: path };
  } catch (e) {
    dirty = true;
    logEvent('error', `backup: ${typeof e === 'string' ? e : (e as Error).message}`);
  }
}

// In secondo piano (schermo bloccato, altra app) la copia si fa subito: dopo, iOS può chiudere l'app.
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') void backupNow();
});
