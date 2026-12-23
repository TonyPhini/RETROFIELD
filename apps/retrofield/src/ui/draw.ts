import * as maplibregl from 'maplibre-gl';
import { cogoDistanceIntersection, cogoPolar, type Point3 } from '../cogo';
import { fromVertices, minVertices } from '../rgis';
import { TOPO, PROFILES } from '../newproject';
import { TABLE_LAYERS } from '../vocab';
import * as G from '../gnss';
import { formatCode, metresPerDegree, type Ctrl } from '../topo';

import { showGoToCoordinates, updateDrawCoords } from './coords';
import { $, esc, icon } from './dom';
import { elevationFromGps, jumpToGps, openForm, persist } from './form';
import { startGps } from './gps';
import { refreshLayer } from './layers';
import { layerByName } from './links';
import { localizeMeasured, onMap } from './localization';
import { map } from './map';
import { allowCompass, declination, magneticHeading, setDeclination } from './compass';
import { profile } from './profile';
import { fixQuality, gnss, phoneQuality, receiverActive, receiverElevation, receiverInUse, RECEIVER_SILENT, startMeasure, updateCoordAttrs } from './receiver';
import { closeSheet, openSheet, toast } from './sheet';
import { updateStake } from './stake';
import {
  activeMap,
  current,
  editable,
  findLayer,
  followGps,
  gps,
  gpsFresh,
  gpsSnap,
  mode,
  setState,
} from './state';
import {
  addTopoLayers,
  attrOf,
  editNextName,
  isTopoPoints,
  peekNextName,
  pickQuickCode,
  planar,
  quickCodes,
  quickSavePoint,
  showCodePicker,
  toggleCtrl,
  topo,
  updateLinework,
} from './survey';
import { setVolumeMeasure } from './volume';

let chipsScroll = 0;
let snapEnabled = true;

/// Estrae i vertici esistenti di una linea o poligono per la modifica puntuale dei vertici.
function extractVertices(geometry: unknown): [number, number][] {
  const g = geometry as { Line?: { x: number; y: number }[][]; Polygon?: { x: number; y: number }[][][] } | undefined;
  if (g?.Line?.[0]?.length) return g.Line[0].map((p) => [p.x, p.y]);
  if (g?.Polygon?.[0]?.[0]?.length) {
    const ring = g.Polygon[0][0];
    const pts = ring.length > 1 && ring[0].x === ring[ring.length - 1].x && ring[0].y === ring[ring.length - 1].y ? ring.slice(0, -1) : ring;
    return pts.map((p) => [p.x, p.y]);
  }
  return [];
}

/// Cerca il vertice più vicino nei layer visibili entro `maxPx` pixel dal mirino (snapping).
export function findSnapVertex(center: { lng: number; lat: number }, maxPx = 18): [number, number] | null {
  if (!snapEnabled || !current) return null;
  const cp = map.project([center.lng, center.lat]);
  let best: [number, number] | null = null;
  let bestDist = maxPx;
  const check = (x: number, y: number) => {
    const p = map.project([x, y]);
    const d = Math.hypot(p.x - cp.x, p.y - cp.y);
    if (d < bestDist) {
      bestDist = d;
      best = [x, y];
    }
  };
  for (const l of activeMap().layers) {
    if (l.dataset.geometry_type === 'None') continue;
    for (const f of l.dataset.features) {
      const g = f.geometry as { Point?: { x: number; y: number }; Line?: { x: number; y: number }[][]; Polygon?: { x: number; y: number }[][][] } | undefined;
      if (g?.Point) check(g.Point.x, g.Point.y);
      if (g?.Line) for (const part of g.Line) for (const pt of part) check(pt.x, pt.y);
      if (g?.Polygon) for (const poly of g.Polygon) for (const ring of poly) for (const pt of ring) check(pt.x, pt.y);
    }
  }
  return best;
}

// --- disegno con il mirino ------------------------------------------------

export function chooseLayerToAdd() {
  if (!current) return toast('Open a project first');
  // Prima i layer principali del profilo (Survey: punti del rilievo; Geology: misure strutturali…).
  const main = PROFILES[profile()].mainLayers;
  const rank = (name: string) => (main.includes(name) ? main.indexOf(name) : main.length);
  const layers = activeMap().layers.filter(editable).sort((a, b) => rank(a.name) - rank(b.name));
  // Senza layer modificabili resta comunque la proposta dei layer topografici.
  if (!layers.length && layerByName(TOPO.points)) return toast('No editable layers in this map');
  const kindName: Record<string, string> = { Point: 'points', Polyline: 'lines', Polygon: 'polygons' };
  const sheet = openSheet(`
    <div class="sheet-head"><h2>Add to…</h2><button class="icon-btn" data-close>${icon('x')}</button></div>
    <ul class="list">${layers
      .map((l) => `<li><button data-layer="${l.id}"><span>${esc(l.name)}</span><small>${kindName[l.dataset.geometry_type] ?? ''} · ${l.dataset.features.length}</small></button></li>`)
      .join('')}${
      layerByName(TOPO.points) ? '' : `<li><button data-topo><span>${icon('plus')} Topographic survey layers</span><small>coded points, automatic linework, code library, stakeout log</small></button></li>`
    }</ul>`);
  sheet.querySelector<HTMLElement>('[data-topo]')?.addEventListener('click', async () => {
    closeSheet();
    await addTopoLayers();
  });
  sheet.querySelector<HTMLElement>('[data-close]')!.onclick = closeSheet;
  sheet.querySelectorAll<HTMLElement>('[data-layer]').forEach((b) => {
    b.onclick = () => {
      const layer = findLayer(Number(b.dataset.layer));
      if (TABLE_LAYERS.has(layer.name)) return openForm(layer.id, null, null);
      closeSheet();
      startDraw(layer.id);
    };
  });
}

export function startDraw(layerId: number, editFid?: number) {
  const layer = findLayer(layerId);
  const existing = editFid != null ? layer.dataset.features.find((f) => f.id === editFid) : undefined;
  const initialVertices =
    existing && layer.dataset.geometry_type !== 'Point' ? extractVertices(existing.geometry) : [];
  setState({
    mode: {
      kind: 'draw',
      layerId,
      editFid,
      vertices: initialVertices,
      selectedVertex: initialVertices.length ? 0 : undefined,
    },
  });
  setState({ gpsSnap: null });
  setState({ pendingElevation: null });
  setState({ pendingQuality: null });
  setState({ waitingForGps: false });
  gnss.occupation = null;
  // In disegno il GPS serve quasi sempre: si accende da solo (non sposta la mappa).
  startGps();
  $('#crosshair').hidden = false;
  $('#bottombar').hidden = true;
  $('#drawbar').hidden = false;
  if (initialVertices.length) map.jumpTo({ center: initialVertices[0] });
  renderDrawbar();
  updateSketch();
  // Punti del rilievo: i tasti del volume misurano (solo finché si è in misura).
  setVolumeMeasure(isTopoPoints(layer) && editFid == null);
}

function stopDraw() {
  setVolumeMeasure(false);
  gnss.occupation = null;
  setState({ mode: { kind: 'idle' } });
  $('#crosshair').hidden = true;
  $('#bottombar').hidden = false;
  $('#drawbar').hidden = true;
  updateSketch();
}

export function renderDrawbar() {
  if (mode.kind !== 'draw') return;
  const layer = findLayer(mode.layerId);
  const kind = layer.dataset.geometry_type;
  const n = mode.vertices.length;
  const need = minVertices(kind);
  const bar = $('#drawbar');
  const survey = isTopoPoints(layer) && mode.editFid == null;
  const e = topo.entry;
  const codeBar = survey
    ? `<div class="code-bar">
        <button class="name-chip" id="d-name" title="Name of the next point">Pt <b>${esc(peekNextName(layer))}</b></button>
        <div class="code-chips" id="d-chips">${quickCodes(layer)
          .map((c) => `<button data-qc="${esc(c)}" class="${e.code === c ? 'on' : ''}">${esc(c)}${e.code === c && e.line ? `<small> ${esc(e.line)}</small>` : ''}</button>`)
          .join('')}<span class="sep"></span>${(['B', 'C', 'E'] as const)
          .map((c) => `<button data-ctrl="${c}" class="ctrl${e.ctrl === c ? ' on' : ''}">${c}</button>`)
          .join('')}</div>
      </div>`
    : '';
  const editingVertices = kind !== 'Point' && mode.editFid != null && n > 0;
  const selV = editingVertices ? Math.min(mode.selectedVertex ?? 0, n - 1) : -1;
  const vertexBar = editingVertices
    ? `<div class="code-bar">
        <button id="v-prev">◀ Prev</button>
        <span class="name-chip">Vtx <b>${selV + 1}/${n}</b></span>
        <button id="v-next">Next ▶</button>
        <button id="v-move" class="on">Move here</button>
        <button id="v-ins">+ Insert</button>
        <button id="v-del" ${n > need ? '' : 'disabled'}>Del</button>
      </div>`
    : '';
  bar.innerHTML = `
    <div class="draw-info"><b>${esc(layer.name)}</b><span class="muted" id="d-measure-info">${
      kind === 'Point'
        ? receiverActive()
          ? `Measure with the receiver (${gnss.rule.id})`
          : 'Put the crosshair on the point'
        : editingVertices
          ? `Edit vertex ${selV + 1} of ${n}`
          : `${n} vertices · minimum ${need}`
    }</span></div>
    <button class="draw-coords" id="d-coords" title="Enter coordinates"></button>
    ${codeBar}${vertexBar}
    <div class="draw-buttons">
      <button id="d-cancel" aria-label="Cancel">${icon('x')}<span>Cancel</span></button>
      <button id="d-snap" class="${snapEnabled ? 'on' : ''}">${icon('pin')}<span>Snap</span></button>
      ${survey ? `<button id="d-code">${icon('edit')}<span>${esc(e.code ? formatCode(e) : 'Code')}</span></button>` : ''}
      ${kind !== 'Point' && !editingVertices ? `<button id="d-undo" ${n ? '' : 'disabled'}>${icon('undo')}<span>Undo</span></button>` : ''}
      <button id="d-gps">${icon('locate')}<span>To GPS</span></button>
      ${kind === 'Point' && mode.editFid == null ? `<button id="d-offset">${icon('pin')}<span>Offset</span></button>` : ''}
      ${receiverActive() ? `<button id="d-measure">${icon('pin')}<span>Measure</span></button>` : ''}
      <button id="d-add" class="primary">${icon(kind === 'Point' ? 'check' : 'plus')}<span>${kind === 'Point' ? 'Here' : 'Vertex'}</span></button>
      ${kind !== 'Point' ? `<button id="d-done" class="primary" ${n >= need ? '' : 'disabled'}>${icon('check')}<span>Done</span></button>` : ''}
    </div>`;
  $('#d-cancel').onclick = stopDraw;
  $('#d-snap').onclick = () => {
    snapEnabled = !snapEnabled;
    renderDrawbar();
    updateSketch();
  };
  if (editingVertices) {
    $('#v-prev').onclick = () => {
      if (mode.kind !== 'draw') return;
      mode.selectedVertex = (selV - 1 + n) % n;
      map.easeTo({ center: mode.vertices[mode.selectedVertex], duration: 150 });
      renderDrawbar();
      updateSketch();
    };
    $('#v-next').onclick = () => {
      if (mode.kind !== 'draw') return;
      mode.selectedVertex = (selV + 1) % n;
      map.easeTo({ center: mode.vertices[mode.selectedVertex], duration: 150 });
      renderDrawbar();
      updateSketch();
    };
    $('#v-move').onclick = () => {
      if (mode.kind !== 'draw') return;
      const c = map.getCenter();
      const snapped = findSnapVertex(c);
      mode.vertices[selV] = snapped ?? [c.lng, c.lat];
      renderDrawbar();
      updateSketch();
    };
    $('#v-ins').onclick = () => {
      if (mode.kind !== 'draw') return;
      const c = map.getCenter();
      const snapped = findSnapVertex(c);
      mode.vertices.splice(selV + 1, 0, snapped ?? [c.lng, c.lat]);
      mode.selectedVertex = selV + 1;
      renderDrawbar();
      updateSketch();
    };
    $('#v-del').onclick = () => {
      if (mode.kind !== 'draw' || mode.vertices.length <= need) return;
      mode.vertices.splice(selV, 1);
      mode.selectedVertex = Math.min(selV, mode.vertices.length - 1);
      renderDrawbar();
      updateSketch();
    };
  }
  document.getElementById('d-code')?.addEventListener('click', showCodePicker);
  if (survey) {
    $('#d-name').onclick = async () => {
      await editNextName(layer);
      renderDrawbar();
    };
    const chips = $('#d-chips');
    // La barra dei codici si ridisegna a ogni tocco: resta allo stesso punto di scorrimento.
    chips.scrollLeft = chipsScroll;
    chips.onscroll = () => (chipsScroll = chips.scrollLeft);
    chips.querySelectorAll<HTMLElement>('[data-qc]').forEach((b) => {
      b.onclick = () => {
        pickQuickCode(b.dataset.qc!);
        renderDrawbar();
      };
    });
    chips.querySelectorAll<HTMLElement>('[data-ctrl]').forEach((b) => {
      b.onclick = () => {
        toggleCtrl(b.dataset.ctrl as Ctrl);
        renderDrawbar();
      };
    });
  }
  $('#d-coords').onclick = showGoToCoordinates;
  updateDrawCoords();
  document.getElementById('d-offset')?.addEventListener('click', showOffsetCapture);
  document.getElementById('d-measure')?.addEventListener('click', startMeasure);
  $('#d-gps').onclick = () => {
    if (gpsFresh()) return jumpToGps();
    // Ancora nessuna posizione: si accende il GPS e il mirino ci va appena arriva.
    setState({ waitingForGps: true });
    startGps(true);
    if (receiverInUse()) toast(RECEIVER_SILENT, 6000);
    else toast('Finding your location…');
  };
  $('#d-add').onclick = () => {
    if (mode.kind !== 'draw' || finishing) return;
    // La mappa segue il GPS: il mirino è la posizione di chi misura, come dopo «To GPS» (anche
    // se in questo istante la mappa sta ancora scorrendo verso l'ultima posizione).
    if (followGps && gps && gpsFresh() && metresFromCentre(onMap(gps.lngLat)) < 3) jumpToGps();
    const c = map.getCenter();
    const snap = gpsSnap && Math.abs(gpsSnap.centre[0] - c.lng) < 1e-7 && Math.abs(gpsSnap.centre[1] - c.lat) < 1e-7 ? gpsSnap : null;
    if (snap) {
      // Mirino esattamente sulla posizione GPS: è un punto misurato. Col ricevitore vale la
      // stessa regola di «Measure», con la localizzazione attiva va nel sistema dei punti noti.
      const why = snap.fix && G.oneEpochProblem(gnss.rule, snap.fix);
      if (why) return toast(`Not saved: ${why}. Use Measure, or change the rule in Layers → GNSS receiver`, 7000);
      const [x, y] = snap.lngLat;
      const measured = snap.fix ? receiverElevation(snap.fix.h_ell, snap.fix.h_msl, x, y) : elevationFromGps(snap.altitude, x, y);
      const [lon, lat, h] = localizeMeasured(x, y, measured);
      mode.vertices.push([lon, lat]);
      if (kind === 'Point') setState({ pendingElevation: h, pendingQuality: snap.fix ? fixQuality(snap.fix) : phoneQuality(snap.accuracy) });
    } else mode.vertices.push(findSnapVertex(c) ?? [c.lng, c.lat]);
    if (kind === 'Point') finishDraw();
    else {
      if (mode.editFid != null) mode.selectedVertex = mode.vertices.length - 1;
      renderDrawbar();
      updateSketch();
    }
  };
  if (kind !== 'Point') {
    document.getElementById('d-undo')?.addEventListener('click', () => {
      if (mode.kind !== 'draw') return;
      mode.vertices.pop();
      renderDrawbar();
      updateSketch();
    });
    $('#d-done').onclick = finishDraw;
  }
}

/// Distanza (m) del centro della mappa da una posizione.
function metresFromCentre([lon, lat]: [number, number]): number {
  const c = map.getCenter();
  const m = metresPerDegree(c.lat);
  return Math.hypot((lon - c.lng) * m.lon, (lat - c.lat) * m.lat);
}

/// Un punto del rilievo si sta salvando: un secondo tocco su «Here» (o un tasto del volume) in
/// quell'attimo salvava un altro punto nello stesso posto, col nome successivo.
let finishing = false;

export async function finishDraw() {
  if (mode.kind !== 'draw' || finishing) return;
  const { layerId, editFid, vertices } = mode;
  const layer = findLayer(layerId);
  const geometry = fromVertices(layer.dataset.geometry_type, vertices);
  if (editFid == null && isTopoPoints(layer)) {
    // Rilievo topografico: punto salvato subito, si resta pronti per il prossimo.
    finishing = true;
    try {
      await quickSavePoint(layer, geometry);
    } finally {
      finishing = false;
    }
    startDraw(layerId);
    return;
  }
  stopDraw();
  if (editFid != null) {
    const f = layer.dataset.features.find((x) => x.id === editFid);
    if (f) {
      f.geometry = geometry;
      updateCoordAttrs(layer, f);
    }
    setState({ pendingElevation: null, pendingQuality: null });
    refreshLayer(layer);
    if (layer.name === TOPO.points) updateLinework();
    await persist();
    toast('Geometry updated');
    openForm(layerId, editFid);
  } else {
    openForm(layerId, null, geometry);
  }
}

export function updateSketch() {
  const src = map.getSource('rf-sketch') as maplibregl.GeoJSONSource | undefined;
  if (!src) return;
  if (mode.kind !== 'draw') return src.setData({ type: 'FeatureCollection', features: [] });
  const c = map.getCenter();
  const snapped = findSnapVertex(c);
  const curPt: [number, number] = snapped ?? [c.lng, c.lat];
  const editingVertices = mode.editFid != null && mode.vertices.length > 0;
  const selV = mode.selectedVertex ?? 0;
  const pts = editingVertices ? mode.vertices : [...mode.vertices, curPt];
  const kind = findLayer(mode.layerId).dataset.geometry_type;
  const features: GeoJSON.Feature[] = mode.vertices.map((p, idx) => ({
    type: 'Feature',
    properties: { active: editingVertices && idx === selV ? 1 : 0 },
    geometry: { type: 'Point', coordinates: p },
  }));
  if (snapped) {
    features.push({ type: 'Feature', properties: { snap: 1 }, geometry: { type: 'Point', coordinates: snapped } });
  }
  if (kind === 'Polyline' && pts.length >= 2)
    features.push({ type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: pts } });
  if (kind === 'Polygon' && pts.length >= 3)
    features.push({ type: 'Feature', properties: {}, geometry: { type: 'Polygon', coordinates: [[...pts, pts[0]]] } });
  else if (kind === 'Polygon' && pts.length === 2)
    features.push({ type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: pts } });
  src.setData({ type: 'FeatureCollection', features });
}

/// Cattura punto eccentrico (laser / rotella / bussola): da stazione GPS attiva o mirino
/// proietta il punto nascosto tramite Azimut+Distanza (o Trilaterazione 2 distanze) e lo salva.
function showOffsetCapture() {
  if (mode.kind !== 'draw' || !current) return;
  const layerId = mode.layerId;
  const layer = findLayer(layerId);
  const P = planar();
  // La stazione: la posizione di adesso (con la sua epoca e la sua qualità) o il mirino.
  const station = gpsFresh() ? gps : null;
  const why = station?.fix ? G.problems(gnss.rule, station.fix)[0] : null;
  if (why) return toast(`The station position does not meet the rule: ${why}`, 6000);
  // La stazione va subito nel sistema del progetto: i punti noti da cui si trilatera ci sono già.
  const [baseLon, baseLat, baseH] = station
    ? localizeMeasured(
        ...station.lngLat,
        station.fix ? receiverElevation(station.fix.h_ell, station.fix.h_msl, ...station.lngLat) : elevationFromGps(station.altitude, ...station.lngLat),
      )
    : [map.getCenter().lng, map.getCenter().lat, null];
  const basePlanar = P.to(baseLon, baseLat);
  const origin: Point3 = { e: basePlanar[0], n: basePlanar[1], h: baseH };

  // Punti noti del progetto per l'eventuale trilaterazione 2-distanze
  const refPts: { label: string; pt: Point3 }[] = [];
  for (const l of activeMap().layers) {
    if (l.dataset.geometry_type !== 'Point') continue;
    for (const f of l.dataset.features) {
      const g = f.geometry as { Point?: { x: number; y: number } } | undefined;
      if (!g?.Point) continue;
      const xy = P.to(g.Point.x, g.Point.y);
      const hv = attrOf(l, f, 'elevation');
      const nm = String(attrOf(l, f, 'name') ?? attrOf(l, f, 'code') ?? `#${f.id}`);
      refPts.push({ label: `${nm} (${l.name})`, pt: { e: xy[0], n: xy[1], h: typeof hv === 'number' ? hv : null } });
    }
  }
  // La bussola dà il nord magnetico, le coordinate hanno quello della carta: si aggiunge la
  // declinazione e si guarda quanto quella direzione gira nel sistema del progetto.
  const gridAzimuth = (magnetic: number) => {
    const [a, d] = [((magnetic + declination()) * Math.PI) / 180, 1e-4];
    const [e, n] = P.to(baseLon + (d * Math.sin(a)) / Math.cos((baseLat * Math.PI) / 180), baseLat + d * Math.cos(a));
    return ((Math.atan2(e - origin.e, n - origin.n) * 180) / Math.PI + 360) % 360;
  };
  let offTab: 'polar' | 'tape' = 'polar';
  let tapeSide: 'left' | 'right' = 'left';

  const sheet = openSheet(
    `<div class="sheet-head"><div><div class="eyebrow">${esc(station ? (station.fix ? 'From the receiver' : 'From the phone GPS') : 'From crosshair')}</div><h2>Eccentric / Offset Capture</h2></div>
      <button class="icon-btn" data-close>${icon('x')}</button></div>
    <div class="seg" id="off-tabs">
      <button type="button" data-otab="polar" class="on">Azimuth + Dist</button>
      <button type="button" data-otab="tape">2-Dist Tape</button>
    </div>
    <div id="off-body"></div>`,
  );
  sheet.querySelector<HTMLElement>('[data-close]')!.onclick = closeSheet;

  const commitOffsetPt = async (target: Point3) => {
    const [lon, lat] = P.from(target.e, target.n);
    setState({
      pendingElevation: target.h == null ? null : Math.round(target.h * 1000) / 1000,
      // La precisione del ricevitore è quella della stazione, non del punto: su distanza e
      // azimut presi a mano non si sa nulla, e scriverla farebbe sembrare il punto buono al centimetro.
      pendingQuality: station
        ? { ...(station.fix ? fixQuality(station.fix) : {}), gnss_sol: { Text: 'offset' }, gnss_sh: 'Null', gnss_sv: 'Null', h_ell: 'Null' }
        : null,
    });
    closeSheet();
    const geom = fromVertices('Point', [[lon, lat]]);
    if (isTopoPoints(layer)) {
      await quickSavePoint(layer, geom);
      map.easeTo({ center: [lon, lat], duration: 200 });
      startDraw(layerId);
    } else {
      stopDraw();
      openForm(layerId, null, geom);
    }
  };

  const renderBody = () => {
    sheet.querySelectorAll<HTMLElement>('[data-otab]').forEach((b) => b.classList.toggle('on', b.dataset.otab === offTab));
    const body = $('#off-body', sheet);
    const parseD = (id: string) => Number(($<HTMLInputElement>(id, body)?.value ?? '').trim().replace(',', '.'));

    if (offTab === 'polar') {
      body.innerHTML = `
        <p class="muted">Stand at an open sky fix point, aim with laser/compass to the hidden target.</p>
        <div class="range">
          <div class="field"><label for="of-az">Azimuth</label><input id="of-az" inputmode="decimal" placeholder="from north"></div>
          <div class="field"><label for="of-unit">Angle</label><select id="of-unit"><option value="deg">Degrees (°)</option><option value="gon">Gradians (gon)</option></select></div>
        </div>
        <button class="btn wide" id="of-compass" style="margin-bottom:8px">${icon('locate')} Use the phone compass</button>
        <div class="field"><label for="of-decl">Magnetic declination<small>° east (+) or west (−); Italy ≈ +3 to +5. Added to the compass</small></label>
          <input id="of-decl" inputmode="decimal" value="${esc(declination())}"></div>
        <p class="muted" id="of-note" hidden></p>
        <div class="range">
          <div class="field"><label for="of-d">Horiz. dist (m)</label><input id="of-d" inputmode="decimal" value="5.00"></div>
          <div class="field"><label for="of-dh">ΔH target − stn (m)</label><input id="of-dh" inputmode="decimal" value="0"></div>
        </div>
        <div id="of-out" class="card"></div>
        <button class="btn primary wide" id="of-save" style="margin-top:8px">${icon('check')} Capture Offset Point</button>`;
      const compute = (): Point3 | null => {
        if (!$<HTMLInputElement>('#of-az', body).value.trim()) return null;
        const rawAz = parseD('#of-az');
        const unit = $<HTMLSelectElement>('#of-unit', body).value;
        const az = unit === 'gon' ? (rawAz * 360) / 400 : rawAz;
        const d = parseD('#of-d');
        const dh = parseD('#of-dh');
        if (!Number.isFinite(az) || !Number.isFinite(d) || d <= 0) return null;
        return cogoPolar(origin, az, d, Number.isFinite(dh) ? dh : 0);
      };
      const update = () => {
        const res = compute();
        $('#of-out', body).innerHTML = res
          ? `Target E <b>${res.e.toFixed(3)}</b> · N <b>${res.n.toFixed(3)}</b>${res.h != null ? ` · H <b>${res.h.toFixed(3)}</b>` : ''}`
          : '<span class="warn">Enter positive distance and valid azimuth</span>';
      };
      // La lettura della bussola resta: cambiando la declinazione l'azimut si rifà.
      let magnetic: number | null = null;
      const fromCompass = () => {
        if (magnetic == null) return;
        const az = gridAzimuth(magnetic);
        const unit = $<HTMLSelectElement>('#of-unit', body).value;
        $<HTMLInputElement>('#of-az', body).value = (unit === 'gon' ? (az * 400) / 360 : az).toFixed(1);
        const d = parseD('#of-d');
        const note = $('#of-note', body);
        note.hidden = false;
        note.textContent = `Compass ${magnetic.toFixed(0)}° from magnetic north. A phone compass is good to about 5°${
          d > 0 ? `: ${(d * Math.sin((5 * Math.PI) / 180)).toFixed(2)} m at ${d} m` : ''
        }; near iron or a car, much worse.`;
      };
      $('#of-compass', body).onclick = async () => {
        if (!(await allowCompass())) return toast('Motion access denied: allow it in Settings → RETROFIELD');
        // Dopo il permesso la prima lettura arriva con un attimo di ritardo.
        for (let i = 0; i < 10 && magneticHeading() == null; i++) await new Promise((r) => setTimeout(r, 100));
        magnetic = magneticHeading();
        if (magnetic == null) return toast('No compass on this device');
        fromCompass();
        update();
      };
      $('#of-az', body).addEventListener('input', () => {
        magnetic = null;
        $('#of-note', body).hidden = true;
      });
      $('#of-unit', body).addEventListener('change', fromCompass);
      $('#of-d', body).addEventListener('input', fromCompass);
      $('#of-decl', body).addEventListener('input', () => {
        setDeclination(parseD('#of-decl') || 0);
        fromCompass();
      });
      body.querySelectorAll('input,select').forEach((el) => el.addEventListener('input', update));
      body.querySelectorAll('select').forEach((el) => el.addEventListener('change', update));
      update();
      $('#of-save', body).onclick = () => {
        const res = compute();
        if (!res) return toast('Enter valid azimuth and distance');
        void commitOffsetPt(res);
      };
    } else {
      if (!refPts.length) {
        body.innerHTML = '<p class="muted">Need at least 1 saved reference point in the project as Hub B.</p>';
        return;
      }
      body.innerHTML = `
        <p class="muted">Trilaterate from Hub A (here) and a known point Hub B using two tape distances.</p>
        <div class="field"><label for="ot-b">Reference Hub B</label><select id="ot-b">${refPts
          .map((p, i) => `<option value="${i}">${esc(p.label)}</option>`)
          .join('')}</select></div>
        <div class="range">
          <div class="field"><label for="ot-ra">Dist from A (m)</label><input id="ot-ra" inputmode="decimal" value="5.00"></div>
          <div class="field"><label for="ot-rb">Dist from B (m)</label><input id="ot-rb" inputmode="decimal" value="5.00"></div>
        </div>
        <div class="seg" id="ot-side">
          <button type="button" data-side="left" class="${tapeSide === 'left' ? 'on' : ''}">Left of A→B</button>
          <button type="button" data-side="right" class="${tapeSide === 'right' ? 'on' : ''}">Right of A→B</button>
        </div>
        <div id="ot-out" class="card"></div>
        <button class="btn primary wide" id="ot-save" style="margin-top:8px">${icon('check')} Capture Trilaterated Point</button>`;
      const compute = () => {
        const b = refPts[Number($<HTMLSelectElement>('#ot-b', body).value)].pt;
        const ra = parseD('#ot-ra');
        const rb = parseD('#ot-rb');
        return cogoDistanceIntersection(origin, ra, b, rb);
      };
      const update = () => {
        const r = compute();
        if (!r) {
          $('#ot-out', body).innerHTML = '<span class="warn">Circles do not intersect (check distances vs A↔B)</span>';
          return;
        }
        const chosen = tapeSide === 'left' ? r.left : r.right;
        $('#ot-out', body).innerHTML = `A↔B ${r.baseline.toFixed(2)} m · E <b>${chosen.e.toFixed(3)}</b> · N <b>${chosen.n.toFixed(3)}</b>`;
      };
      body.querySelectorAll<HTMLElement>('[data-side]').forEach((b) => {
        b.onclick = () => {
          tapeSide = b.dataset.side as 'left' | 'right';
          body.querySelectorAll<HTMLElement>('[data-side]').forEach((x) => x.classList.toggle('on', x.dataset.side === tapeSide));
          update();
        };
      });
      body.querySelectorAll('input,select').forEach((el) => el.addEventListener('input', update));
      body.querySelectorAll('select').forEach((el) => el.addEventListener('change', update));
      update();
      $('#ot-save', body).onclick = () => {
        const r = compute();
        if (!r) return toast('No valid intersection');
        void commitOffsetPt(tapeSide === 'left' ? r.left : r.right);
      };
    }
  };

  sheet.querySelectorAll<HTMLElement>('[data-otab]').forEach((b) => {
    b.onclick = () => {
      offTab = b.dataset.otab as 'polar' | 'tape';
      renderBody();
    };
  });
  renderBody();
}

map.on('move', () => {
  if (mode.kind === 'stake') return updateStake();
  if (mode.kind !== 'draw') return;
  updateSketch();
  updateDrawCoords();
});
