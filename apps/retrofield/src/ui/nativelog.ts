import { inApp } from '../api';
import { logEvent } from '../bugreport';
import { invoke } from '../invoke';

// --- errori del codice nativo nel registro dell'app --------------------------------------
//
// I comandi nativi falliti li registra src/invoke.ts. Le chiusure improvvise del codice nativo
// (eccezione o segnale in Swift, eccezione non gestita in Kotlin, panic in Rust) le scrive il
// plugin in un file sul telefono; all'avvio successivo il comando `native_log` lo legge (e lo
// svuota) e il testo entra nel registro.

/// Da chiamare all'avvio. Non lancia mai: il registro non deve fermare l'app.
export async function collectNativeLog() {
  if (!inApp) return;
  try {
    const text = ((await invoke<string>('plugin:device|native_log')) ?? '').trim();
    if (!text) return;
    const lines = text.split('\n').filter(Boolean);
    logEvent('error', `Native code stopped in the previous session (${lines.length} line${lines.length > 1 ? 's' : ''}):`);
    for (const l of lines.slice(-25)) logEvent('error', `native: ${l}`);
  } catch (e) {
    logEvent('warn', `native log not readable: ${typeof e === 'string' ? e : (e as Error)?.message}`);
  }
}
