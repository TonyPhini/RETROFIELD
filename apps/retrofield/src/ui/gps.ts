import * as maplibregl from 'maplibre-gl';
import { addPluginListener } from '@tauri-apps/api/core';
import { inApp } from '../api';
import { logEvent } from '../bugreport';
import { IS_ANDROID } from '../export';
import type { PhonePosition } from '../external';
import { invoke } from '../invoke';

import { $ } from './dom';
import { elevationFromGps, jumpToGps } from './form';
import { onMap } from './localization';
import { map } from './map';
import { updateSurveyStatus } from './profile';
import { gnss, receiverActive, receiverInUse, takeExternal, updateMeasureInfo } from './receiver';
import { toast } from './sheet';
import { updateStake } from './stake';
import { followGps, gps, gpsFresh, mode, setState, waitingForGps } from './state';
import { recordTrackSample } from './tracks';

// --- GPS -------------------------------------------------------------------

function circle([lng, lat]: [number, number], meters: number): GeoJSON.Polygon {
  const ring: [number, number][] = [];
  for (let i = 0; i <= 48; i++) {
    const a = (i / 48) * 2 * Math.PI;
    ring.push([lng + ((meters / 111320) * Math.cos(a)) / Math.cos((lat * Math.PI) / 180), lat + (meters / 110540) * Math.sin(a)]);
  }
  return { type: 'Polygon', coordinates: [ring] };
}

export function updateGpsLayer() {
  if (mode.kind === 'stake') updateStake();
  const src = map.getSource('rf-gps') as maplibregl.GeoJSONSource | undefined;
  if (!src) return;
  // Con la localizzazione attiva il punto blu sta dove finirebbe un punto misurato lì.
  const here = gps && onMap(gps.lngLat);
  src.setData({
    type: 'FeatureCollection',
    features: gps && here
      ? [
          { type: 'Feature', properties: {}, geometry: circle(here, gps.accuracy) },
          { type: 'Feature', properties: {}, geometry: { type: 'Point', coordinates: here } },
        ]
      : [],
  });
}

let watchId: number | null = null;
/// L'ultima posizione del telefono, anche mentre si misura col ricevitore: serve solo di massima
/// (la GGA per le reti VRS prima che il ricevitore ne abbia una sua, le basi più vicine).
export let phonePosition: [number, number] | null = null;

let approximateWarned = false;

let watchingAccessory = false;
/// Su iPhone un ricevitore certificato Apple (MFi) prende il posto del GPS interno, e la pagina non
/// lo vede: il lato nativo manda a parte le posizioni che iOS attribuisce a un accessorio. Si
/// comincia dopo la prima posizione, quando il permesso c'è già.
function watchAccessory() {
  if (watchingAccessory || !inApp || IS_ANDROID) return;
  watchingAccessory = true;
  addPluginListener<PhonePosition>('device', 'accessory-position', (p) => {
    if (Date.now() - p.timestamp > 10000) return;
    phonePosition = [p.lon, p.lat];
    takeExternal(p, true);
  })
    .then(() => invoke('plugin:device|accessory_watch'))
    .catch((e) => {
      watchingAccessory = false;
      logEvent('error', `accessory_watch: ${e}`);
    });
}

/// Avvia (o, con `restart`, riavvia) la lettura del GPS del telefono.
export function startGps(restart = false) {
  if (watchId != null && !restart) return;
  if (!('geolocation' in navigator)) return toast('GPS not available on this device');
  if (watchId != null) navigator.geolocation.clearWatch(watchId);
  watchId = navigator.geolocation.watchPosition(
    (pos) => {
      // Posizioni rimaste in memoria da prima (per esempio da casa): non servono.
      if (Date.now() - pos.timestamp > 10000) return;
      phonePosition = [pos.coords.longitude, pos.coords.latitude];
      watchAccessory();
      const c = pos.coords;
      if (takeExternal({ lat: c.latitude, lon: c.longitude, accuracy: c.accuracy, altitude: c.altitude, altitudeAccuracy: c.altitudeAccuracy, timestamp: pos.timestamp }, false)) return;
      if (receiverActive()) return;
      // Il ricevitore esterno ha la precedenza anche quando tace: il telefono completa la traccia
      // (ogni suo punto ha la precisione scritta), ma non diventa la posizione con cui si misura.
      if (receiverInUse()) return recordTrackSample(c.longitude, c.latitude, elevationFromGps(c.altitude, c.longitude, c.latitude), c.accuracy);
      const gps = { lngLat: [pos.coords.longitude, pos.coords.latitude] as [number, number], accuracy: pos.coords.accuracy, altitude: pos.coords.altitude, at: Date.now(), fix: null };
      setState({ gps });
      if (pos.coords.accuracy > 1000 && !approximateWarned) {
        approximateWarned = true;
        toast(
          IS_ANDROID
            ? 'Location is approximate: in Android Settings → Apps → RETROFIELD → Permissions → Location, turn on Use precise location'
            : 'Location is approximate: in iOS Settings → RETROFIELD → Location, turn on Precise Location',
          8000,
        );
      }
      const chip = $('#gps-chip');
      chip.hidden = false;
      chip.textContent = `GPS ±${gps.accuracy < 10 ? gps.accuracy.toFixed(1) : Math.round(gps.accuracy)} m`;
      chip.className = `chip ${gps.accuracy <= 5 ? 'good' : gps.accuracy <= 20 ? 'fair' : 'poor'}`;
      updateGpsLayer();
      updateSurveyStatus();
      recordTrackSample(gps.lngLat[0], gps.lngLat[1], elevationFromGps(gps.altitude, ...gps.lngLat), gps.accuracy);
      if (followGps) map.easeTo({ center: onMap(gps.lngLat) });
      if (waitingForGps) jumpToGps();
    },
    (err) =>
      toast(
        err.code === 1
          ? IS_ANDROID
            ? 'Location permission denied: allow it in Android Settings → Apps → RETROFIELD → Permissions → Location'
            : 'Location permission denied: allow it in iOS Settings → RETROFIELD → Location'
          : 'Location not available',
      ),
    { enableHighAccuracy: true, maximumAge: 0 },
  );
}

// iOS sospende la pagina quando lo schermo si blocca o si cambia app, e la lettura del GPS può
// non ripartire: al ritorno la si riavvia.
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && watchId != null) startGps(true);
});

// Senza posizioni recenti l'indicatore lo dice, invece di mostrare l'ultima come se fosse buona.
setInterval(() => {
  const rx = receiverInUse();
  if (gpsFresh() || (!gps && !rx)) return;
  const chip = $('#gps-chip');
  chip.hidden = false;
  chip.textContent = `${rx ? 'RECEIVER' : 'GPS'}: no position${gps ? ` for ${Math.round((Date.now() - gps.at) / 1000)} s` : ''}`;
  chip.className = 'chip poor';
  if (mode.kind === 'stake') updateStake();
  if (gnss.occupation) updateMeasureInfo();
}, 1000);

$('#btn-gps').onclick = () => {
  startGps(!gpsFresh());
  setState({ followGps: !followGps });
  $('#btn-gps').classList.toggle('on', followGps);
  if (followGps && gpsFresh()) map.easeTo({ center: onMap(gps!.lngLat), zoom: Math.max(map.getZoom(), 17) });
  else if (followGps) toast('Finding your location…');
};
map.on('dragstart', () => {
  if (followGps) {
    setState({ followGps: false });
    $('#btn-gps').classList.remove('on');
  }
});
