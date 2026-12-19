// Segnalazione dei problemi: un registro degli ultimi errori e messaggi dell'app e il testo della
// segnalazione con i dati del dispositivo. La schermata e l'invio li fa ui/report.ts.
//
// Il registro si salva sul telefono (localStorage) mentre l'app gira: dopo una chiusura
// improvvisa, all'avvio successivo resta leggibile come «sessione precedente». Se l'app si era
// chiusa mentre era in uso (non in secondo piano, dove iOS può chiuderla normalmente) lo si
// segnala nel registro. Gli errori del codice nativo (Swift, Kotlin, Rust) li raccoglie
// ui/nativelog.ts.

export interface LogEntry {
  t: string;
  level: 'error' | 'warn' | 'info';
  msg: string;
}

const MAX = 200;
const LOG_KEY = 'rf.log.current';
const PREV_KEY = 'rf.log.previous';
const SESSION_KEY = 'rf.session';
const entries: LogEntry[] = [];
let previous: LogEntry[] = [];
/// La sessione precedente è finita mentre l'app era in primo piano (errore grave o chiusa dal sistema).
export let previousEndedUnexpectedly = false;

function load<T>(key: string, fallback: T): T {
  try {
    return (JSON.parse(localStorage.getItem(key) ?? 'null') as T) ?? fallback;
  } catch {
    return fallback;
  }
}

function store(key: string, value: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* memoria piena o non disponibile: il registro resta in memoria */
  }
}

let saveTimer: ReturnType<typeof setTimeout> | undefined;
function saveSoon(now = false) {
  clearTimeout(saveTimer);
  if (now) store(LOG_KEY, entries);
  else saveTimer = setTimeout(() => store(LOG_KEY, entries), 1500);
}

export function logEvent(level: LogEntry['level'], msg: string) {
  entries.push({ t: new Date().toISOString(), level, msg: msg.slice(0, 1000) });
  if (entries.length > MAX) entries.splice(0, entries.length - MAX);
  // Un errore si salva subito: potrebbe essere l'ultima cosa prima della chiusura.
  saveSoon(level === 'error');
}

export function recentLog(): LogEntry[] {
  return [...entries];
}

/// Il registro della sessione precedente (vuoto al primo avvio).
export function previousLog(): LogEntry[] {
  return [...previous];
}

const text = (v: unknown): string => {
  if (v instanceof Error) return `${v.name}: ${v.message}${v.stack ? `\n${v.stack.split('\n').slice(1, 4).join('\n')}` : ''}`;
  if (typeof v === 'string') return v;
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
};

const setSession = (state: 'foreground' | 'background' | 'closed') => store(SESSION_KEY, { state, at: Date.now() });

/// Errori non gestiti, promesse rifiutate e console.error/warn finiscono nel registro; il registro
/// della volta prima diventa la «sessione precedente».
export function installErrorLog() {
  previous = load<LogEntry[]>(LOG_KEY, []);
  const last = load<{ state?: string } | null>(SESSION_KEY, null);
  store(PREV_KEY, previous);
  store(LOG_KEY, []);
  setSession(document.visibilityState === 'visible' ? 'foreground' : 'background');
  document.addEventListener('visibilitychange', () => {
    setSession(document.visibilityState === 'visible' ? 'foreground' : 'background');
    if (document.visibilityState === 'hidden') saveSoon(true);
  });
  // Chiusura normale della pagina (ricarica, uscita): non è un errore.
  window.addEventListener('pagehide', () => {
    saveSoon(true);
    setSession('closed');
  });
  window.addEventListener('error', (e) => logEvent('error', `${e.message} (${e.filename?.split('/').pop() ?? ''}:${e.lineno ?? ''})`));
  window.addEventListener('unhandledrejection', (e) => logEvent('error', `Unhandled: ${text(e.reason)}`));
  for (const level of ['error', 'warn'] as const) {
    const original = console[level].bind(console);
    console[level] = (...args: unknown[]) => {
      logEvent(level, args.map(text).join(' '));
      original(...args);
    };
  }
  if (last?.state === 'foreground' && previous.length) {
    previousEndedUnexpectedly = true;
    const lastErr = [...previous].reverse().find((e) => e.level === 'error');
    logEvent('error', `The previous session ended unexpectedly while the app was in use (crash or closed by the system)${lastErr ? `; its last error: ${lastErr.msg.slice(0, 300)}` : ''}`);
  }
}

export interface ReportInput {
  what: string;
  expected: string;
  reporter: string;
  diagnostics: Record<string, unknown> | null;
}

const line = (e: LogEntry) => `${e.t.slice(0, 10)} ${e.t.slice(11, 19)} ${e.level.toUpperCase().padEnd(5)} ${e.msg.replace(/\s+/g, ' ')}`;

/// Testo della segnalazione (anche corpo della mail e delle segnalazioni automatiche).
export function reportText(r: ReportInput): string {
  const lines = [
    'RETROFIELD — problem report',
    `Date: ${new Date().toISOString()}`,
    r.reporter ? `From: ${r.reporter}` : '',
    '',
    'What went wrong',
    r.what.trim() || '(not described)',
    '',
  ];
  if (r.expected.trim()) lines.push('What was expected', r.expected.trim(), '');
  if (r.diagnostics) {
    lines.push('Device and app');
    for (const [k, v] of Object.entries(r.diagnostics)) lines.push(`- ${k}: ${v == null || v === '' ? '—' : String(v)}`);
    lines.push('');
    const log = recentLog().slice(-60);
    lines.push(`Recent app log (${log.length} entries, newest last)`);
    for (const e of log) lines.push(line(e));
    const prev = previous.slice(-40);
    if (prev.length) {
      lines.push('', `Previous session${previousEndedUnexpectedly ? ' (ended unexpectedly)' : ''} (${prev.length} entries, newest last)`);
      for (const e of prev) lines.push(line(e));
    }
  }
  return lines.filter((l, i, a) => !(l === '' && a[i - 1] === '')).join('\n');
}
