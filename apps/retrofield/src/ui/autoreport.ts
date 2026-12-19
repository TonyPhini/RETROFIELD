import { loadSettings, type Client } from '../api';
import { logEvent, previousLog, recentLog, reportText } from '../bugreport';

import { reportDiagnostics } from './report';

// --- segnalazioni automatiche degli errori (facoltative, spente di default) -----------------
//
// Con «Send error reports with each sync» acceso, dopo una sincronizzazione riuscita, se dall'ultima
// segnalazione l'app ha registrato errori (anche nella sessione precedente, per esempio una
// chiusura improvvisa), il registro e i dati del dispositivo vanno nella cartella del progetto
// sul server RETROFIELD o su WebDAV: `files/reports/<data>-<nome>.txt`. Nessun servizio esterno,
// mai la posizione; chi mantiene l'app li legge lì.

const LAST_KEY = 'rf.report.last';

function lastSent(): string {
  try {
    return localStorage.getItem(LAST_KEY) ?? '';
  } catch {
    return '';
  }
}

/// Gli errori registrati dopo l'ultima segnalazione inviata.
export function unreportedErrors(): number {
  const since = lastSent();
  return [...previousLog(), ...recentLog()].filter((e) => e.level === 'error' && e.t > since).length;
}

export async function sendErrorReport(client: Client, project: string): Promise<boolean> {
  const s = loadSettings();
  if (!s.reportErrors) return false;
  const n = unreportedErrors();
  if (!n) return false;
  const now = new Date().toISOString();
  const who = (s.user || 'device').replace(/[^\p{L}\p{N}_-]+/gu, '_').slice(0, 40);
  const path = `reports/${now.replace(/[:.]/g, '-').slice(0, 19)}-${who}.txt`;
  try {
    const body = reportText({
      what: `Automatic error report: ${n} error${n > 1 ? 's' : ''} in the app log since the last report.`,
      expected: '',
      reporter: s.user,
      diagnostics: await reportDiagnostics(),
    });
    await client.putFile(project, path, new Blob([body], { type: 'text/plain' }));
    localStorage.setItem(LAST_KEY, now);
    logEvent('info', `error report sent: ${path}`);
    return true;
  } catch (e) {
    // La sincronizzazione è già riuscita: la segnalazione si riprova la prossima volta.
    logEvent('warn', `error report not sent: ${(e as Error).message}`);
    return false;
  }
}
