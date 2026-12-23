// I comandi nativi (Rust, Swift, Kotlin) passano da qui invece che direttamente da Tauri: un
// comando che fallisce finisce nel registro dell'app, anche quando l'interfaccia mostra solo un
// avviso (scanner, Bluetooth, NTRIP, file…). La funzione interna di Tauri non si può sostituire
// (su Android è in sola lettura): per questo tutti i moduli importano `invoke` da qui.

import { invoke as tauriInvoke, type InvokeArgs, type InvokeOptions } from '@tauri-apps/api/core';

import { logEvent } from './bugreport';
import { isLocalAddress } from './localnet';
import { base64Parts } from './parts';

// Comandi che falliscono per motivi normali (archivio sicuro o log nativo assente sul computer).
const QUIET = /^plugin:device\|(native_log|secret_get)$/;

async function run<T>(cmd: string, args?: InvokeArgs, options?: InvokeOptions): Promise<T> {
  try {
    return await tauriInvoke<T>(cmd, args, options);
  } catch (e) {
    if (!QUIET.test(cmd)) logEvent('warn', `native ${cmd} failed: ${typeof e === 'string' ? e : ((e as Error)?.message ?? JSON.stringify(e))}`);
    throw e;
  }
}

/// Un comando con i suoi argomenti per nome. Per i byte di un file c'è `invokeBytes`: passati qui
/// su Android non arriverebbero, e per questo il tipo non li accetta.
export const invoke = <T>(cmd: string, args?: Record<string, unknown>): Promise<T> => run<T>(cmd, args);

/// Un comando che riceve un file: byte nel corpo, il resto nelle intestazioni. Su Android Tauri
/// non può leggere il corpo di una richiesta: i byte vanno prima, a pezzi in Base64, e il comando
/// porta solo il loro nome (dal lato nativo li ricompone `request_bytes`, plugin device).
export async function invokeBytes<T>(cmd: string, data: Blob | Uint8Array<ArrayBuffer>, headers: Record<string, string> = {}): Promise<T> {
  const blob = data instanceof Blob ? data : new Blob([data]);
  if (!blob.size || !/Android/i.test(navigator.userAgent)) return run<T>(cmd, new Uint8Array(await blob.arrayBuffer()), { headers });
  const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  for await (const part of base64Parts(blob)) await invoke('plugin:device|bytes_part', { id, ...part });
  return run<T>(cmd, {}, { headers: { ...headers, 'x-bytes': id } });
}

/// Da Android 17 un'app non raggiunge la rete locale (ricevitore Wi-Fi, server in ufficio) finché
/// chi la usa non lo permette, e senza permesso il collegamento scade e basta. Qui lo si chiede
/// prima di collegarsi, e se manca lo si dice. Sugli altri telefoni non succede niente.
export async function allowLocalNetwork(address: string) {
  if (!/Android/i.test(navigator.userAgent) || !isLocalAddress(address)) return;
  if (await invoke<boolean>('plugin:device|local_network')) return;
  throw new Error('Android does not let RETROFIELD reach devices on the local network: allow “Nearby devices” in the phone settings, Apps → RETROFIELD → Permissions');
}
