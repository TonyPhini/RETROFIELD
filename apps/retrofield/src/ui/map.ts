import * as maplibregl from 'maplibre-gl';
// MapLibre 6 cerca il worker accanto al proprio modulo; con Vite va indicato esplicitamente.
import workerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?url';
import { setGeoidData } from '../geodesy';
import geoidUrl from '../../../../crates/retrofield-geodesy/data/egm2008_italia.bin?url';
import { registerProtocol } from '../offline';
import { registerLocalTileProtocol, syncLocalMapsOnMap } from '../localtiles';
import { IS_ANDROID } from '../export';
import { installErrorLog, logEvent } from '../bugreport';

import { $ } from './dom';

// --- mappa -----------------------------------------------------------------

// Registro degli errori per le segnalazioni dei problemi: attivo da subito.
installErrorLog();
if (IS_ANDROID) document.documentElement.classList.add('android');
maplibregl.setWorkerUrl(workerUrl);
registerProtocol();
registerLocalTileProtocol();
window.addEventListener('rf:rendered', () => {
  void syncLocalMapsOnMap(map);
});
fetch(geoidUrl)
  .then((r) => r.arrayBuffer())
  .then(setGeoidData)
  .catch(() => {
    /* senza geoide non si calcola la quota dal GPS */
  });

export const OSM_URL = 'https://tile.openstreetmap.org/{z}/{x}/{y}.png';

export const map = new maplibregl.Map({
  container: 'map',
  style: {
    version: 8,
    // Caratteri delle etichette dentro l'app (public/fonts, latino, latino esteso e punteggiatura):
    // in campo senza rete le etichette si vedono. Indirizzo assoluto costruito a mano: new URL()
    // codificherebbe le graffe dei segnaposto.
    glyphs: `${location.href.replace(/[?#].*$/, '').replace(/[^/]*$/, '')}fonts/{fontstack}/{range}.pbf`,
    sources: {},
    layers: [{ id: 'bg', type: 'background', paint: { 'background-color': '#eeeeee' } }],
  },
  center: [12.5, 42.0],
  zoom: 6,
  attributionControl: { compact: true },
});
map.addControl(new maplibregl.ScaleControl({ unit: 'metric' }), 'bottom-left');
// Errori della mappa: senza un gestore MapLibre li scrive tutti in console.error, e senza rete ogni
// tile mancante diventerebbe un errore nel registro (centinaia, che spingono fuori quelli utili).
// Le tile non scaricate diventano un avviso al minuto; gli altri errori restano errori.
let tileWarnAt = 0;
map.on('error', (ev) => {
  const e = ev as unknown as { error?: Error; tile?: unknown; sourceId?: string };
  const msg = e.error?.message ?? String(e.error ?? 'map error');
  const tile = !!e.tile || !!e.sourceId || /fetch|Tile \d|NetworkError|Load failed|AbortError/i.test(msg);
  if (!tile) return logEvent('error', `map: ${msg}`);
  if (Date.now() - tileWarnAt > 60_000) {
    tileWarnAt = Date.now();
    logEvent('warn', `map tiles not loading (${e.sourceId ?? 'basemap'}): ${msg}; offline?`);
  }
});
// Attribuzione chiusa all'avvio (si apre con la «i»): sul telefono copriva i pulsanti.
map.once('load', () => setTimeout(() => document.querySelector('.maplibregl-ctrl-attrib')?.classList.remove('maplibregl-compact-show'), 300));
// Il mirino sta nel riquadro della mappa: il suo centro è esattamente map.getCenter().
map.getContainer().appendChild($('#crosshair'));

export const ready = new Promise<void>((r) => map.once('load', () => r()));
