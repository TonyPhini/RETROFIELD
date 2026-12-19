// Righello 2.0 sulla mappa: snapping ai vertici esistenti, distanze/azimut/aree nel CRS piano
// del progetto (° e gon), e conversione immediata della misura in feature salvabile.

import * as maplibregl from 'maplibre-gl';
import { cogoPolygonMetrics } from '../cogo';
import { fromVertices } from '../rgis';
import { formatDistance } from '../tracks';

import { $, esc, icon } from './dom';
import { findSnapVertex } from './draw';
import { openForm } from './form';
import { map } from './map';
import { closeSheet, openSheet, toast } from './sheet';
import { activeMap, current, editable, mode, setState } from './state';
import { planar } from './survey';

let rulerSnap = true;

function formatArea(m2: number): string {
  return m2 >= 10_000 ? `${(m2 / 10_000).toFixed(3)} ha (${Math.round(m2)} m²)` : `${m2.toFixed(1)} m²`;
}

export function startRuler() {
  setState({ mode: { kind: 'ruler', vertices: [] } });
  $('#crosshair').hidden = false;
  $('#bottombar').hidden = true;
  $('#drawbar').hidden = false;
  renderRulerBar();
  updateRulerSketch();
}

export function stopRuler() {
  if (mode.kind !== 'ruler') return;
  setState({ mode: { kind: 'idle' } });
  $('#crosshair').hidden = true;
  $('#bottombar').hidden = false;
  $('#drawbar').hidden = true;
  const src = map.getSource('rf-sketch') as maplibregl.GeoJSONSource | undefined;
  src?.setData({ type: 'FeatureCollection', features: [] });
}

export function updateRulerSketch() {
  if (mode.kind !== 'ruler') return;
  const src = map.getSource('rf-sketch') as maplibregl.GeoJSONSource | undefined;
  const c = map.getCenter();
  const snapped = rulerSnap ? findSnapVertex(c) : null;
  const cur: [number, number] = snapped ?? [c.lng, c.lat];
  const pts: [number, number][] = [...mode.vertices, cur];
  const features: GeoJSON.Feature[] = mode.vertices.map((p) => ({
    type: 'Feature',
    properties: {},
    geometry: { type: 'Point', coordinates: p },
  }));
  if (snapped) {
    features.push({ type: 'Feature', properties: { snap: 1 }, geometry: { type: 'Point', coordinates: snapped } });
  }
  if (pts.length >= 2) {
    features.push({ type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: pts } });
  }
  if (pts.length >= 3) {
    features.push({ type: 'Feature', properties: {}, geometry: { type: 'Polygon', coordinates: [[...pts, pts[0]]] } });
  }
  src?.setData({ type: 'FeatureCollection', features });

  const info = document.getElementById('d-measure-info');
  if (!info) return;
  if (!mode.vertices.length) {
    info.textContent = snapped ? 'Snapped to vertex — tap Point to start' : 'Move crosshair and tap Point to measure';
    return;
  }
  const P = planar();
  const planarPts = pts.map(([x, y]) => P.to(x, y));
  let total = 0;
  for (let i = 1; i < planarPts.length; i++) {
    total += Math.hypot(planarPts[i][0] - planarPts[i - 1][0], planarPts[i][1] - planarPts[i - 1][1]);
  }
  const prev = planarPts[planarPts.length - 2];
  const curr = planarPts[planarPts.length - 1];
  const dE = curr[0] - prev[0];
  const dN = curr[1] - prev[1];
  const seg = Math.hypot(dE, dN);
  const azDeg = ((Math.atan2(dE, dN) * 180) / Math.PI + 360) % 360;
  const azGon = (azDeg * 400) / 360;
  let areaText = '';
  if (planarPts.length >= 3) {
    const pm = cogoPolygonMetrics(planarPts.map(([e, n]) => ({ e, n, h: null })));
    if (pm) areaText = ` · Area ${formatArea(pm.areaM2)}`;
  }
  info.textContent = `Total ${formatDistance(total)} · Seg ${formatDistance(seg)} (${azDeg.toFixed(1)}° / ${azGon.toFixed(1)}g)${areaText}`;
}

function saveRulerAsFeature() {
  if (mode.kind !== 'ruler' || !current) return;
  const verts = [...mode.vertices];
  if (verts.length < 2) return toast('Add at least 2 points first');
  const allowed = verts.length >= 3 ? ['Polyline', 'Polygon'] : ['Polyline'];
  const layers = activeMap().layers.filter((l) => editable(l) && allowed.includes(l.dataset.geometry_type));
  if (!layers.length) return toast('No editable line or polygon layers in this map');
  const sheet = openSheet(`
    <div class="sheet-head"><div><div class="eyebrow">${verts.length} vertices</div><h2>Save measurement as…</h2></div>
      <button class="icon-btn" data-close>${icon('x')}</button></div>
    <ul class="list">${layers
      .map(
        (l) => `<li><button data-rl="${l.id}"><span>${esc(l.name)}</span><small>${esc(l.dataset.geometry_type)}</small></button></li>`,
      )
      .join('')}</ul>`);
  sheet.querySelector<HTMLElement>('[data-close]')!.onclick = closeSheet;
  sheet.querySelectorAll<HTMLElement>('[data-rl]').forEach((b) => {
    b.onclick = () => {
      const lid = Number(b.dataset.rl);
      const layer = layers.find((l) => l.id === lid)!;
      const geom = fromVertices(layer.dataset.geometry_type, verts);
      closeSheet();
      stopRuler();
      openForm(layer.id, null, geom);
    };
  });
}

function renderRulerBar() {
  if (mode.kind !== 'ruler') return;
  const n = mode.vertices.length;
  const bar = $('#drawbar');
  bar.innerHTML = `
    <div class="draw-info"><b>Ruler</b><span class="muted" id="d-measure-info">Move crosshair and tap Point to measure</span></div>
    <div class="draw-buttons">
      <button id="d-cancel" aria-label="Close">${icon('x')}<span>Close</span></button>
      <button id="r-snap" class="${rulerSnap ? 'on' : ''}">${icon('pin')}<span>Snap</span></button>
      <button id="r-undo" ${n ? '' : 'disabled'}>${icon('undo')}<span>Undo</span></button>
      <button id="r-clear" ${n ? '' : 'disabled'}>${icon('trash')}<span>Clear</span></button>
      <button id="r-save" ${n >= 2 ? '' : 'disabled'}>${icon('check')}<span>Save</span></button>
      <button id="r-add" class="primary">${icon('plus')}<span>Point</span></button>
    </div>`;
  $('#d-cancel').onclick = stopRuler;
  $('#r-snap').onclick = () => {
    rulerSnap = !rulerSnap;
    renderRulerBar();
    updateRulerSketch();
  };
  $('#r-undo').onclick = () => {
    if (mode.kind !== 'ruler') return;
    mode.vertices.pop();
    renderRulerBar();
    updateRulerSketch();
  };
  $('#r-clear').onclick = () => {
    if (mode.kind !== 'ruler') return;
    mode.vertices.length = 0;
    renderRulerBar();
    updateRulerSketch();
  };
  $('#r-save').onclick = saveRulerAsFeature;
  $('#r-add').onclick = () => {
    if (mode.kind !== 'ruler') return;
    const c = map.getCenter();
    const snapped = rulerSnap ? findSnapVertex(c) : null;
    mode.vertices.push(snapped ?? [c.lng, c.lat]);
    renderRulerBar();
    updateRulerSketch();
  };
}

map.on('move', () => {
  if (mode.kind === 'ruler') updateRulerSketch();
});
