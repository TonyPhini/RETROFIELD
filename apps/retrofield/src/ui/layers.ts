import * as maplibregl from 'maplibre-gl';
import { bounds, cameraToView, layerGeoJSON, layerOpacity, type Layer } from '../rgis';
import { cached } from '../offline';

import { $, esc, icon } from './dom';
import { openForm } from './form';
import { updateGpsLayer } from './gps';
import { map, OSM_URL, ready } from './map';
import { applyProfileUi } from './profile';
import { closeSheet, openSheet } from './sheet';
import { activeMap, basemap, current, findLayer, isVisible, mode, selected, setState } from './state';

// --- layer del progetto sulla mappa, selezione, intestazione ---------------

export let interactive: string[] = [];

function clearProjectLayers() {
  for (const l of map.getStyle().layers) if (l.id.startsWith('rf-')) map.removeLayer(l.id);
  for (const s of Object.keys(map.getStyle().sources)) if (s.startsWith('rf-')) map.removeSource(s);
  interactive = [];
}

function renderBasemaps() {
  const tiles = (activeMap().tiles ?? []).filter((t) => t.kind === 'raster' && t.url.includes('{z}'));
  const sources = [
    ...tiles.map((t) => ({ url: t.url, size: t.tileSize ?? 256, max: t.maxZoom ?? 19, attr: t.attribution ?? '' })),
  ];
  sources.forEach((s, i) => {
    map.addSource(`rf-bm${i}`, { type: 'raster', tiles: [cached(s.url)], tileSize: s.size, maxzoom: s.max, attribution: s.attr });
    map.addLayer({ id: `rf-bm${i}`, type: 'raster', source: `rf-bm${i}`, layout: { visibility: basemap === i ? 'visible' : 'none' } });
  });
  map.addSource('rf-osm', {
    type: 'raster',
    tiles: [cached(OSM_URL)],
    tileSize: 256,
    maxzoom: 19,
    attribution: '© OpenStreetMap',
  });
  map.addLayer({ id: 'rf-osm', type: 'raster', source: 'rf-osm', layout: { visibility: basemap === -1 ? 'visible' : 'none' } });
}

function addLayer(layer: Layer) {
  const id = `rf-l${layer.id}`;
  const op = layerOpacity(layer);
  const vis = isVisible(layer) ? 'visible' : 'none';
  map.addSource(id, { type: 'geojson', data: layerGeoJSON(layer) });
  const none = ['==', ['get', '_fid'], -1] as any;
  const kind = layer.dataset.geometry_type;
  if (kind === 'Polygon') {
    map.addLayer({ id: `${id}-fill`, type: 'fill', source: id, layout: { visibility: vis },
      paint: { 'fill-color': ['get', '_fill'], 'fill-opacity': ['*', ['get', '_fo'], op] } });
    map.addLayer({ id: `${id}-line`, type: 'line', source: id, layout: { visibility: vis },
      paint: { 'line-color': ['get', '_stroke'], 'line-width': ['get', '_sw'], 'line-opacity': ['*', ['get', '_so'], op] } });
    map.addLayer({ id: `${id}-hl`, type: 'line', source: id, filter: none, paint: { 'line-color': '#e3001b', 'line-width': 4 } });
    interactive.push(`${id}-fill`);
  } else if (kind === 'Polyline') {
    map.addLayer({ id: `${id}-line`, type: 'line', source: id, layout: { visibility: vis, 'line-cap': 'round', 'line-join': 'round' },
      paint: { 'line-color': ['get', '_stroke'], 'line-width': ['max', ['get', '_sw'], 2], 'line-opacity': ['*', ['get', '_so'], op] } });
    map.addLayer({ id: `${id}-hl`, type: 'line', source: id, filter: none, paint: { 'line-color': '#e3001b', 'line-width': 5 } });
    interactive.push(`${id}-line`);
  } else if (kind === 'Point') {
    map.addLayer({ id: `${id}-pt`, type: 'circle', source: id, layout: { visibility: vis },
      paint: {
        'circle-radius': ['max', ['/', ['get', '_size'], 2], 5],
        'circle-color': ['get', '_fill'],
        'circle-opacity': ['*', ['get', '_fo'], op],
        'circle-stroke-color': ['get', '_stroke'],
        'circle-stroke-width': ['max', ['get', '_sw'], 1],
      } });
    map.addLayer({ id: `${id}-hl`, type: 'circle', source: id, filter: none,
      paint: { 'circle-radius': 12, 'circle-color': 'rgba(0,0,0,0)', 'circle-stroke-color': '#e3001b', 'circle-stroke-width': 3 } });
    interactive.push(`${id}-pt`);
    // Misure strutturali: simbolo di giacitura (direzione + trattino verso l'immersione) e inclinazione.
    const names = layer.dataset.fields.map((f) => f.name);
    if (names.includes('dip_direction') && names.includes('dip')) {
      addDipImage();
      map.addLayer({ id: `${id}-dip`, type: 'symbol', source: id,
        filter: ['all', ['has', 'dip_direction'], ['!=', ['get', 'dip_direction'], null], ['!=', ['get', 'dip'], null]] as any,
        layout: {
          visibility: vis,
          'icon-image': 'rf-dip',
          'icon-rotate': ['to-number', ['get', 'dip_direction']],
          'icon-rotation-alignment': 'map',
          'icon-allow-overlap': true,
          'icon-ignore-placement': true,
          'text-field': ['to-string', ['round', ['to-number', ['get', 'dip']]]],
          'text-font': ['Open Sans Semibold'],
          'text-size': 13,
          'text-offset': [1.3, 0.9],
          'text-anchor': 'left',
          'text-optional': true,
          'text-allow-overlap': true,
        },
        paint: { 'icon-opacity': op, 'text-color': '#111', 'text-halo-color': '#fff', 'text-halo-width': 1.6 } });
    }
  } else {
    return;
  }
  const lbl = layer.labels;
  if (lbl?.enabled && lbl.field) {
    const c = lbl.color ?? [20, 20, 20, 255];
    map.addLayer({ id: `${id}-lbl`, type: 'symbol', source: id, layout: {
        visibility: vis,
        'text-field': ['to-string', ['coalesce', ['get', lbl.field], '']],
        // Un solo carattere, dentro l'app (public/fonts): niente rete. Il grassetto non c'è.
        'text-font': ['Open Sans Semibold'],
        'text-size': lbl.size ?? 12,
        'text-offset': kind === 'Point' ? [1, 0] : [0, 0],
        'text-anchor': kind === 'Point' ? 'left' : 'center',
        'symbol-placement': kind === 'Polyline' ? 'line' : 'point',
        'text-optional': true,
      },
      paint: { 'text-color': `rgb(${c[0]},${c[1]},${c[2]})`, 'text-halo-color': lbl.halo ? '#fff' : 'rgba(0,0,0,0)', 'text-halo-width': 1.5 } });
  }
}

/// Il simbolo della giacitura, disegnato una volta: a rotazione 0 il trattino guarda a nord.
function addDipImage() {
  if (map.hasImage('rf-dip')) return;
  const s = 64;
  const c = document.createElement('canvas');
  c.width = c.height = s;
  const g = c.getContext('2d')!;
  g.lineCap = 'round';
  const draw = (color: string, w: number) => {
    g.strokeStyle = color;
    g.lineWidth = w;
    g.beginPath();
    g.moveTo(6, s / 2);
    g.lineTo(s - 6, s / 2);
    g.moveTo(s / 2, s / 2);
    g.lineTo(s / 2, s / 2 - 16);
    g.stroke();
  };
  draw('#ffffff', 10);
  draw('#111111', 5);
  map.addImage('rf-dip', g.getImageData(0, 0, s, s), { pixelRatio: 2 });
}

function renderSketchLayers() {
  map.addSource('rf-track', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
  map.addLayer({ id: 'rf-track-route', type: 'line', source: 'rf-track', filter: ['==', ['get', 'kind'], 'route'],
    paint: { 'line-color': '#000000', 'line-width': 4, 'line-dasharray': [2, 2] } });
  map.addLayer({ id: 'rf-track-rec', type: 'line', source: 'rf-track', filter: ['==', ['get', 'kind'], 'rec'],
    paint: { 'line-color': '#e3001b', 'line-width': 4 } });

  map.addSource('rf-sketch', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
  map.addLayer({ id: 'rf-sketch-fill', type: 'fill', source: 'rf-sketch', filter: ['==', '$type', 'Polygon'],
    paint: { 'fill-color': '#e3001b', 'fill-opacity': 0.22 } });
  map.addLayer({ id: 'rf-sketch-line', type: 'line', source: 'rf-sketch',
    paint: { 'line-color': '#e3001b', 'line-width': 3, 'line-dasharray': [2, 1] } });
  map.addLayer({ id: 'rf-sketch-pt', type: 'circle', source: 'rf-sketch', filter: ['==', '$type', 'Point'],
    paint: {
      'circle-radius': ['case', ['==', ['get', 'snap'], 1], 10, ['==', ['get', 'active'], 1], 9, 6],
      'circle-color': ['case', ['==', ['get', 'snap'], 1], 'rgba(227,0,27,0.18)', ['==', ['get', 'active'], 1], '#000000', '#ffffff'],
      'circle-stroke-color': '#e3001b',
      'circle-stroke-width': 3,
    } });

  map.addSource('rf-gps', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
  map.addLayer({ id: 'rf-gps-acc', type: 'fill', source: 'rf-gps', filter: ['==', '$type', 'Polygon'],
    paint: { 'fill-color': '#e3001b', 'fill-opacity': 0.14 } });
  map.addLayer({ id: 'rf-gps-dot', type: 'circle', source: 'rf-gps', filter: ['==', '$type', 'Point'],
    paint: { 'circle-radius': 8, 'circle-color': '#e3001b', 'circle-stroke-color': '#ffffff', 'circle-stroke-width': 3 } });
}

export async function renderProject(fit: boolean) {
  await ready;
  clearProjectLayers();
  applyProfileUi();
  if (!current) return;
  renderBasemaps();
  [...activeMap().layers].reverse().forEach(addLayer);
  renderSketchLayers();
  updateGpsLayer();
  if (fit) {
    const cam = activeMap().camera;
    const b = bounds(activeMap());
    // maxZoom: con un solo punto il riquadro è nullo e la mappa andrebbe allo zoom massimo.
    if (b) map.fitBounds([[b[0], b[1]], [b[2], b[3]]], { padding: 40, duration: 0, maxZoom: 18 });
    else if (cam) map.jumpTo(cameraToView(cam));
  }
  updateHeader();
  window.dispatchEvent(new CustomEvent('rf:rendered'));
}

export function refreshLayer(layer: Layer) {
  (map.getSource(`rf-l${layer.id}`) as maplibregl.GeoJSONSource | undefined)?.setData(layerGeoJSON(layer));
}

export function setSelected(sel: typeof selected) {
  const filter = (fid: number) => ['==', ['get', '_fid'], fid] as any;
  if (selected && map.getLayer(`rf-l${selected.layerId}-hl`)) map.setFilter(`rf-l${selected.layerId}-hl`, filter(-1));
  setState({ selected: sel });
  if (sel && map.getLayer(`rf-l${sel.layerId}-hl`)) map.setFilter(`rf-l${sel.layerId}-hl`, filter(sel.fid));
}

export function updateHeader() {
  $('#title').textContent = current?.title ?? 'RETROFIELD';
  const sub = !current
    ? 'No project open'
    : current.server
      ? `Server · version ${current.server.version}`
      : 'Only on this device';
  $('#subtitle').textContent = sub;
  const badge = $('#badge');
  badge.hidden = !current?.edits;
  badge.textContent = String(current?.edits ?? '');
}

map.on('click', (e: maplibregl.MapMouseEvent) => {
  if (!current || mode.kind !== 'idle') return;
  const p = e.point;
  const hits = map.queryRenderedFeatures(
    [
      [p.x - 10, p.y - 10],
      [p.x + 10, p.y + 10],
    ],
    { layers: interactive.filter((id) => map.getLayer(id)) },
  );
  const seen = new Set<string>();
  const found = hits
    .map((h) => ({ layerId: Number(h.layer.id.match(/^rf-l(\d+)/)![1]), fid: Number(h.properties._fid), props: h.properties }))
    .filter((h) => !seen.has(`${h.layerId}/${h.fid}`) && seen.add(`${h.layerId}/${h.fid}`));
  if (found.length === 1) return openForm(found[0].layerId, found[0].fid);
  if (found.length > 1) chooseFeature(found);
});

/// Più elementi sotto il dito: si sceglie da un elenco.
function chooseFeature(found: { layerId: number; fid: number; props: Record<string, unknown> }[]) {
  const label = (layerId: number, props: Record<string, unknown>) => {
    const layer = findLayer(layerId);
    const field = layer.labels?.field ?? layer.dataset.fields.find((f) => f.ty === 'Text')?.name;
    return field && props[field] != null ? String(props[field]) : '';
  };
  const sheet = openSheet(`
    <div class="sheet-head"><h2>${found.length} features here</h2><button class="icon-btn" data-close>${icon('x')}</button></div>
    <ul class="list cards">${found
      .map((h, i) => `<li><button data-pick="${i}"><span>${esc(label(h.layerId, h.props) || `Feature ${h.fid}`)}</span>
        <small>${esc(findLayer(h.layerId).name)} · ${h.fid}</small></button></li>`)
      .join('')}</ul>`);
  sheet.querySelector<HTMLElement>('[data-close]')!.onclick = closeSheet;
  sheet.querySelectorAll<HTMLElement>('[data-pick]').forEach((b) => {
    b.onclick = () => {
      const h = found[Number(b.dataset.pick)];
      openForm(h.layerId, h.fid);
    };
  });
}
