// I comandi nativi (Rust, Swift, Kotlin) passano da qui invece che direttamente da Tauri: un
// comando che fallisce finisce nel registro dell'app, anche quando l'interfaccia mostra solo un
// avviso (scanner, Bluetooth, NTRIP, file…). La funzione interna di Tauri non si può sostituire
// (su Android è in sola lettura): per questo tutti i moduli importano `invoke` da qui.

import { invoke as tauriInvoke, type InvokeArgs, type InvokeOptions } from '@tauri-apps/api/core';

import { logEvent } from './bugreport';

// Comandi che falliscono per motivi normali (archivio sicuro o log nativo assente sul computer).
const QUIET = /^plugin:device\|(native_log|secret_get)$/;

export async function invoke<T>(cmd: string, args?: InvokeArgs, options?: InvokeOptions): Promise<T> {
  try {
    return await tauriInvoke<T>(cmd, args, options);
  } catch (e) {
    if (!QUIET.test(cmd)) logEvent('warn', `native ${cmd} failed: ${typeof e === 'string' ? e : ((e as Error)?.message ?? JSON.stringify(e))}`);
    throw e;
  }
}
