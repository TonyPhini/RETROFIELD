import { addPluginListener } from '@tauri-apps/api/core';
import { invoke } from '../invoke';
import { inApp } from '../api';
import { logEvent } from '../bugreport';

import { jumpToGps } from './form';
import { gnss, receiverActive, receiverInUse, RECEIVER_SILENT, startMeasure } from './receiver';
import { toast } from './sheet';
import { gpsFresh, mode } from './state';

// --- tasti del volume per misurare (come nei controller GNSS) ---------------
//
// Il codice nativo (plugin device) intercetta i tasti solo mentre è attivo: fuori dalla misura
// dei punti del rilievo il volume del telefono funziona come sempre.

let enabled = false;
let listening: Promise<unknown> | null = null;

/// Volume cambiato a telefono bloccato o in un'altra app (in tasca, il Centro di controllo):
/// iOS lo segnala al ritorno, come se fosse un tasto. Per un attimo dopo il ritorno si ignora.
const RESUME_QUIET_MS = 1500;
let visibleSince = Date.now();
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') visibleSince = Date.now();
});

export function setVolumeMeasure(on: boolean) {
  if (!inApp || on === enabled) return;
  enabled = on;
  if (on && !listening)
    listening = addPluginListener('device', 'volume', onVolumeKey).catch((e) => {
      listening = null;
      logEvent('error', `volume listener: ${e}`);
    });
  invoke('plugin:device|volume_keys', { enabled: on }).catch((e) => logEvent('error', `volume_keys: ${e}`));
}

/// Un tasto del volume (su o giù) = «Measure» col ricevitore, oppure «To GPS» + «Here» col GPS
/// del telefono. Durante una misura in corso il tasto non fa nulla.
export function onVolumeKey() {
  if (!enabled || mode.kind !== 'draw') return;
  if (document.visibilityState !== 'visible' || Date.now() - visibleSince < RESUME_QUIET_MS) return;
  // Una finestra di dialogo o un pannello aperto (codici, coordinate, clinometro, schizzo/360°): il punto
  // non si misura alla cieca.
  if (document.querySelector('.dialog-scrim, .clino, .sketch-modal') || !document.getElementById('sheet')!.hidden) return;
  if (receiverActive()) {
    if (!gnss.occupation) startMeasure();
    return;
  }
  if (receiverInUse()) return toast(RECEIVER_SILENT, 6000);
  if (!gpsFresh()) return toast('No GPS position yet');
  jumpToGps();
  document.getElementById('d-add')?.click();
}
