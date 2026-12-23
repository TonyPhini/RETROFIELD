// I comandi nativi (Rust, Swift, Kotlin) passano da qui invece che direttamente da Tauri: un
// comando che fallisce finisce nel registro dell'app, anche quando l'interfaccia mostra solo un
// avviso (scanner, Bluetooth, NTRIP, file…). La funzione interna di Tauri non si può sostituire
// (su Android è in sola lettura): per questo tutti i moduli importano `invoke` da qui.

import { invoke as tauriInvoke, type InvokeArgs, type InvokeOptions } from '@tauri-apps/api/core';

import { logEvent } from './bugreport';
import { isLocalAddress } from './localnet';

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

/// Da Android 17 un'app non raggiunge la rete locale (ricevitore Wi-Fi, server in ufficio) finché
/// chi la usa non lo permette, e senza permesso il collegamento scade e basta. Qui lo si chiede
/// prima di collegarsi, e se manca lo si dice. Sugli altri telefoni non succede niente.
export async function allowLocalNetwork(address: string) {
  if (!/Android/i.test(navigator.userAgent) || !isLocalAddress(address)) return;
  if (await invoke<boolean>('plugin:device|local_network')) return;
  throw new Error('Android does not let RETROFIELD reach devices on the local network: allow “Nearby devices” in the phone settings, Apps → RETROFIELD → Permissions');
}
