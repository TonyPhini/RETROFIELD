// Reticolo cartografico live 1-bit sulla mappa MapLibre:
// - modalità 'crs': reticolo metrico nel CRS del progetto (RDN2008, Gauss-Boaga, UTM, PROJ custom)
// - modalità 'wgs84': graticola geografica in gradi
// - passo automatico in base allo zoom, etichette offline ai bordi, persistenza in localStorage.

import * as maplibregl from 'maplibre-gl';
import { crsSystem, fromWgs84, toWgs84 } from '../geodesy';

import { currentCrs } from './coords';
import { map } from './map';
import { current } from './state';

export type GridMode = 'off' | 'crs' | 'wgs84';

const GRID_KEY = 'retrofield.grid';

export function getGridMode(): GridMode {
  try {
    const v = localStorage.getItem(GRID_KEY);
    if (v === 'crs' || v === 'wgs84' || v === 'off') return v;
  } catch {
    /* ignore */
  }
  return 'off';
}

export function setGridMode(m: GridMode) {
  try {
    localStorage.setItem(GRID_KEY, m);
  } catch {
    /* ignore */
  }
  updateMapGrid();
}

export function cycleGridMode(): GridMode {
  const cur = getGridMode();
  const next: GridMode = cur === 'off' ? 'crs' : cur === 'crs' ? 'wgs84' : 'off';
  setGridMode(next);
  return next;
}

export function gridModeLabel(m = getGridMode()): string {
  if (m === 'crs') return 'Metric CRS';
  if (m === 'wgs84') return 'WGS84 (°)';
  return 'Off';
}

function niceStep(span: number, targetLines = 5, steps: number[]): number {
  const raw = span / targetLines;
  for (const s of steps) if (s >= raw) return s;
  return steps[steps.length - 1];
}

function buildGridGeoJson(mode: GridMode): GeoJSON.FeatureCollection {
  const empty: GeoJSON.FeatureCollection = { type: 'FeatureCollection', features: [] };
  if (mode === 'off' || !current) return empty;
  const b = map.getBounds();
  const [w, s, e, n] = [b.getWest(), b.getSouth(), b.getEast(), b.getNorth()];
  if (!(e > w && n > s)) return empty;

  const code = currentCrs();
  const useMetric = mode === 'crs' && code != null && !crsSystem(code)?.geographic;
  const features: GeoJSON.Feature[] = [];

  if (useMetric && code != null) {
    try {
      const corners = [
        fromWgs84(code, w, s),
        fromWgs84(code, e, s),
        fromWgs84(code, e, n),
        fromWgs84(code, w, n),
      ];
      const minE = Math.min(...corners.map((p) => p.x));
      const maxE = Math.max(...corners.map((p) => p.x));
      const minN = Math.min(...corners.map((p) => p.y));
      const maxN = Math.max(...corners.map((p) => p.y));
      const span = Math.max(maxE - minE, maxN - minN);
      if (!Number.isFinite(span) || span <= 0 || span > 2_000_000) return empty;
      const step = niceStep(span, 5, [5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000, 25000, 50000, 100000]);

      const startE = Math.ceil(minE / step) * step;
      const startN = Math.ceil(minN / step) * step;
      const fmt = (v: number) => (step >= 1000 ? `${(v / 1000).toFixed(step % 1000 ? 1 : 0)}k` : String(Math.round(v)));

      for (let gx = startE, k = 0; gx <= maxE && k < 24; gx += step, k++) {
        const coords: [number, number][] = [];
        for (let i = 0; i <= 8; i++) {
          const gy = minN + ((maxN - minN) * i) / 8;
          const ll = toWgs84(code, gx, gy);
          coords.push([ll.x, ll.y]);
        }
        features.push({ type: 'Feature', properties: { lbl: `E ${fmt(gx)}` }, geometry: { type: 'LineString', coordinates: coords } });
        const lblPt = toWgs84(code, gx, minN + (maxN - minN) * 0.08);
        features.push({ type: 'Feature', properties: { lbl: `E ${fmt(gx)}` }, geometry: { type: 'Point', coordinates: [lblPt.x, lblPt.y] } });
      }
      for (let gy = startN, k = 0; gy <= maxN && k < 24; gy += step, k++) {
        const coords: [number, number][] = [];
        for (let i = 0; i <= 8; i++) {
          const gx = minE + ((maxE - minE) * i) / 8;
          const ll = toWgs84(code, gx, gy);
          coords.push([ll.x, ll.y]);
        }
        features.push({ type: 'Feature', properties: { lbl: `N ${fmt(gy)}` }, geometry: { type: 'LineString', coordinates: coords } });
        const lblPt = toWgs84(code, minE + (maxE - minE) * 0.06, gy);
        features.push({ type: 'Feature', properties: { lbl: `N ${fmt(gy)}` }, geometry: { type: 'Point', coordinates: [lblPt.x, lblPt.y] } });
      }
      return { type: 'FeatureCollection', features };
    } catch {
      return empty;
    }
  }

  // Modalità WGS84 geografica
  const span = Math.max(e - w, n - s);
  const step = niceStep(span, 5, [0.0005, 0.001, 0.002, 0.005, 0.01, 0.02, 0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10]);
  const dec = step < 0.002 ? 4 : step < 0.02 ? 3 : step < 0.5 ? 2 : 1;
  for (let lon = Math.ceil(w / step) * step, k = 0; lon <= e && k < 24; lon += step, k++) {
    features.push({
      type: 'Feature',
      properties: {},
      geometry: { type: 'LineString', coordinates: [[lon, s], [lon, n]] },
    });
    features.push({
      type: 'Feature',
      properties: { lbl: `${lon.toFixed(dec)}°` },
      geometry: { type: 'Point', coordinates: [lon, s + (n - s) * 0.08] },
    });
  }
  for (let lat = Math.ceil(s / step) * step, k = 0; lat <= n && k < 24; lat += step, k++) {
    features.push({
      type: 'Feature',
      properties: {},
      geometry: { type: 'LineString', coordinates: [[w, lat], [e, lat]] },
    });
    features.push({
      type: 'Feature',
      properties: { lbl: `${lat.toFixed(dec)}°` },
      geometry: { type: 'Point', coordinates: [w + (e - w) * 0.06, lat] },
    });
  }
  return { type: 'FeatureCollection', features };
}

export function updateMapGrid() {
  if (!map.isStyleLoaded()) return;
  const mode = getGridMode();
  const data = buildGridGeoJson(mode);
  const existing = map.getSource('rf-grid') as maplibregl.GeoJSONSource | undefined;
  if (existing) {
    existing.setData(data);
    return;
  }
  if (mode === 'off') return;
  const style = map.getStyle();
  const before = style?.layers.find(
    (l) => l.id.startsWith('rf-l') || l.id.startsWith('rf-track') || l.id.startsWith('rf-sketch'),
  )?.id;
  map.addSource('rf-grid', { type: 'geojson', data });
  map.addLayer(
    {
      id: 'rf-grid-line',
      type: 'line',
      source: 'rf-grid',
      filter: ['==', '$type', 'LineString'],
      paint: { 'line-color': '#000000', 'line-width': 1, 'line-opacity': 0.35, 'line-dasharray': [4, 3] },
    },
    before,
  );
  map.addLayer(
    {
      id: 'rf-grid-lbl',
      type: 'symbol',
      source: 'rf-grid',
      filter: ['==', '$type', 'Point'],
      layout: {
        'text-field': ['get', 'lbl'],
        'text-font': ['Open Sans Semibold'],
        'text-size': 11,
        'text-allow-overlap': false,
      },
      paint: { 'text-color': '#000000', 'text-halo-color': '#ffffff', 'text-halo-width': 1.5 },
    },
    before,
  );
}

window.addEventListener('rf:rendered', updateMapGrid);
map.on('moveend', () => {
  if (getGridMode() !== 'off') updateMapGrid();
});
