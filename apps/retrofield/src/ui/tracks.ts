// Registrazione tracce GPS in campo, profilo altimetrico 1-bit, guida su percorso
// (follow-route con avviso fuori traccia) e import/export GPX 1.1 / KML 2.2.

import * as maplibregl from 'maplibre-gl';
import { addLayer as addProjectLayer, type LayerSpec } from '../newproject';
import { attrToJs, fromVertices, nextFeatureId, type Attr, type Layer } from '../rgis';
import { shareFiles } from '../export';
import {
  computeTrackStats,
  elevationProfileSvg,
  exportGpx,
  exportKml,
  formatDistance,
  formatDuration,
  haversineM,
  parseGpx,
  parseKml,
  routeProgress,
  type ParsedTrack,
  type ParsedWaypoint,
  type TrackPoint,
} from '../tracks';

import { $, esc, icon } from './dom';
import { elevationFromGps, persist } from './form';
import { startGps } from './gps';
import { renderProject } from './layers';
import { layerByName } from './links';
import { map } from './map';
import { ask, askConfirm, closeSheet, openSheet, toast } from './sheet';
import { activeMap, current } from './state';
import { attrOf, setAttr } from './survey';
import { haptic } from './touch';

export const TRACKS_LAYER_NAME = 'Tracks';
export const WAYPOINTS_LAYER_NAME = 'Waypoints';

const TRACKS_SPEC: LayerSpec = {
  name: TRACKS_LAYER_NAME,
  geometry: 'Polyline',
  fields: [
    { name: 'name', type: 'Text', alias: 'Name' },
    { name: 'date', type: 'Text', alias: 'Date' },
    { name: 'distance_m', type: 'Double', alias: 'Distance (m)' },
    { name: 'gain_m', type: 'Double', alias: 'Elevation gain (m)' },
    { name: 'loss_m', type: 'Double', alias: 'Elevation loss (m)' },
    { name: 'duration_s', type: 'Integer', alias: 'Duration (s)' },
    { name: 'source', type: 'Text', alias: 'Source' },
  ],
};

const WAYPOINTS_SPEC: LayerSpec = {
  name: WAYPOINTS_LAYER_NAME,
  geometry: 'Point',
  fields: [
    { name: 'name', type: 'Text', alias: 'Name' },
    { name: 'description', type: 'Text', alias: 'Description' },
    { name: 'elevation', type: 'Double', alias: 'Elevation (m)' },
    { name: 'source', type: 'Text', alias: 'Source' },
  ],
};

const DETAIL_KEY = 'retrofield.trackdetail.';

function saveTrackDetail(projectKey: string, fid: number, pts: TrackPoint[]) {
  try {
    // Limita a ~2000 campioni per traccia per non riempire localStorage.
    const step = pts.length > 2000 ? Math.ceil(pts.length / 2000) : 1;
    const slim = step > 1 ? pts.filter((_, i) => i % step === 0 || i === pts.length - 1) : pts;
    localStorage.setItem(`${DETAIL_KEY}${projectKey}:${fid}`, JSON.stringify(slim));
  } catch {
    /* quota localStorage esaurita: la geometria resta comunque nel .rgis */
  }
}

function loadTrackDetail(projectKey: string, fid: number): TrackPoint[] | null {
  try {
    const raw = localStorage.getItem(`${DETAIL_KEY}${projectKey}:${fid}`);
    return raw ? (JSON.parse(raw) as TrackPoint[]) : null;
  } catch {
    return null;
  }
}

// --- stato registrazione e guida percorso ----------------------------------

const rec: {
  active: boolean;
  paused: boolean;
  startedAt: number;
  points: TrackPoint[];
} = {
  active: false,
  paused: false,
  startedAt: 0,
  points: [],
};

let followRoute: { name: string; coords: [number, number][]; lastOffWarn: number } | null = null;

export function isRecordingTrack() {
  return rec.active;
}

/// Chiamata a ogni nuova posizione GPS / GNSS.
export function recordTrackSample(lon: number, lat: number, altitude: number | null, accuracy?: number) {
  const now = Date.now();
  if (rec.active && !rec.paused) {
    const ele = elevationFromGps(altitude, lon, lat);
    const prev = rec.points[rec.points.length - 1];
    const dist = prev ? haversineM(prev.lon, prev.lat, lon, lat) : Infinity;
    const dt = prev ? now - prev.t : Infinity;
    // Registra se ci si è spostati di almeno 2 m oppure dopo 10 s (evita nuvole di punti da fermi).
    if (dist >= 2 || (dt >= 10_000 && dist >= 0.5)) {
      rec.points.push({ lon, lat, ele, t: now, acc: accuracy });
      updateTrackOverlay();
      updateTrackHud(lon, lat);
    }
  } else if (followRoute) {
    updateTrackHud(lon, lat);
  }
}

export function updateTrackOverlay() {
  const src = map.getSource('rf-track') as maplibregl.GeoJSONSource | undefined;
  if (!src) return;
  const features: GeoJSON.Feature[] = [];
  if (followRoute && followRoute.coords.length >= 2) {
    features.push({
      type: 'Feature',
      properties: { kind: 'route' },
      geometry: { type: 'LineString', coordinates: followRoute.coords },
    });
  }
  if (rec.active && rec.points.length >= 2) {
    features.push({
      type: 'Feature',
      properties: { kind: 'rec' },
      geometry: { type: 'LineString', coordinates: rec.points.map((p) => [p.lon, p.lat]) },
    });
  }
  src.setData({ type: 'FeatureCollection', features });
}

function updateTrackHud(lon?: number, lat?: number) {
  const bar = document.getElementById('track-bar');
  if (!bar) return;
  if (!rec.active && !followRoute) {
    bar.hidden = true;
    return;
  }
  const parts: string[] = [];
  let warn = false;
  if (rec.active) {
    const st = computeTrackStats(rec.points);
    const elapsed = rec.points.length >= 2 ? st.elapsedMs : Date.now() - rec.startedAt;
    parts.push(`${rec.paused ? 'PAUSED' : 'REC'} · ${formatDistance(st.distanceM)} · +${Math.round(st.gainM)}m · ${formatDuration(elapsed)}`);
  }
  if (followRoute && lon != null && lat != null) {
    const prog = routeProgress(lon, lat, followRoute.coords, 25);
    if (prog) {
      if (prog.offTrack) {
        warn = true;
        parts.push(`OFF TRACK ${Math.round(prog.distanceM)} m (${Math.round(prog.bearingDeg)}°)`);
        if (Date.now() - followRoute.lastOffWarn > 20_000) {
          followRoute.lastOffWarn = Date.now();
          haptic('warning');
        }
      } else {
        parts.push(`ROUTE · ${formatDistance(prog.remainingM)} left`);
      }
    }
  } else if (followRoute) {
    parts.push(`ROUTE: ${followRoute.name}`);
  }
  bar.hidden = false;
  bar.className = `track-bar${warn ? ' warn' : ''}`;
  bar.innerHTML = `<span>${esc(parts.join(' | '))}</span><button type="button" id="tb-open">Tracks</button>`;
  document.getElementById('tb-open')!.onclick = showTracks;
}

function featureCoords(geometry: unknown): [number, number][] {
  const g = geometry as { Line?: { x: number; y: number }[][] } | undefined;
  return (g?.Line?.[0] ?? []).map((p) => [p.x, p.y]);
}

function tracksFromProject(): { fid: number; name: string; coords: [number, number][]; detail: TrackPoint[] }[] {
  if (!current) return [];
  const layer = layerByName(TRACKS_LAYER_NAME);
  if (!layer) return [];
  return [...layer.dataset.features]
    .sort((a, b) => b.id - a.id)
    .map((f) => {
      const coords = featureCoords(f.geometry);
      const name = String(attrOf(layer, f, 'name') ?? `Track ${f.id}`);
      const detail =
        loadTrackDetail(current!.key, f.id) ??
        coords.map(([lon, lat]) => ({ lon, lat, ele: null, t: 0 }));
      return { fid: f.id, name, coords, detail };
    });
}

function ensureLayer(spec: LayerSpec): Layer {
  const existing = layerByName(spec.name);
  if (existing) return existing;
  const c = map.getCenter();
  return addProjectLayer(activeMap(), spec, [c.lng, c.lat]);
}

async function saveRecordedTrack() {
  if (!current) return;
  if (rec.points.length < 2) {
    toast('Need at least 2 GPS points to save a track');
    return;
  }
  const defaultName = `Track ${new Date().toISOString().slice(0, 16).replace('T', ' ')}`;
  const name = await ask('Name of the track:', { ok: 'Save track', input: defaultName });
  if (name == null) return;
  const stats = computeTrackStats(rec.points);
  const layer = ensureLayer(TRACKS_SPEC);
  const fid = nextFeatureId(layer);
  const attrs: Attr[] = layer.dataset.fields.map(() => 'Null' as Attr);
  setAttr(layer, attrs, 'name', name.trim() || defaultName);
  setAttr(layer, attrs, 'date', new Date().toISOString().slice(0, 10));
  setAttr(layer, attrs, 'distance_m', Math.round(stats.distanceM * 10) / 10);
  setAttr(layer, attrs, 'gain_m', Math.round(stats.gainM * 10) / 10);
  setAttr(layer, attrs, 'loss_m', Math.round(stats.lossM * 10) / 10);
  setAttr(layer, attrs, 'duration_s', Math.round(stats.elapsedMs / 1000));
  setAttr(layer, attrs, 'source', 'GPS');
  layer.dataset.features.push({
    id: fid,
    geometry: fromVertices('Polyline', rec.points.map((p) => [p.lon, p.lat])),
    attrs,
  });
  saveTrackDetail(current.key, fid, rec.points);
  rec.active = false;
  rec.paused = false;
  rec.points = [];
  await persist();
  await renderProject(false);
  updateTrackOverlay();
  updateTrackHud();
  haptic('success');
  toast(`Track saved (${formatDistance(stats.distanceM)}, +${Math.round(stats.gainM)} m)`);
  showTracks();
}

export async function exportProjectRoute(format: 'gpx' | 'kml') {
  if (!current) return toast('Open a project first');
  const tracks: ParsedTrack[] = tracksFromProject().map((t) => ({ name: t.name, points: t.detail }));
  // Aggiunge anche i layer di linee se non ci sono tracce dedicate.
  if (!tracks.length) {
    for (const l of activeMap().layers) {
      if (l.dataset.geometry_type !== 'Polyline') continue;
      for (const f of l.dataset.features) {
        const coords = featureCoords(f.geometry);
        if (coords.length >= 2) {
          tracks.push({
            name: String(attrOf(l, f, 'name') ?? attrOf(l, f, 'code') ?? `${l.name} ${f.id}`),
            points: coords.map(([lon, lat]) => ({ lon, lat, ele: null, t: 0 })),
          });
        }
      }
    }
  }
  const waypoints: ParsedWaypoint[] = [];
  for (const l of activeMap().layers) {
    if (l.dataset.geometry_type !== 'Point') continue;
    for (const f of l.dataset.features) {
      const pt = (f.geometry as { Point?: { x: number; y: number } })?.Point;
      if (!pt) continue;
      const eleVal = attrOf(l, f, 'elevation');
      waypoints.push({
        name: String(attrOf(l, f, 'name') ?? attrOf(l, f, 'code') ?? `${l.name} ${f.id}`),
        description: String(attrOf(l, f, 'description') ?? attrOf(l, f, 'code') ?? ''),
        lon: pt.x,
        lat: pt.y,
        ele: typeof eleVal === 'number' ? eleVal : null,
      });
    }
  }
  if (!tracks.length && !waypoints.length) return toast('No tracks or points to export');
  const content = format === 'gpx' ? exportGpx(current.title, tracks, waypoints) : exportKml(current.title, tracks, waypoints);
  const safe = current.title.replace(/[^\p{L}\p{N}_. -]/gu, '_').trim() || 'retrofield';
  const mime = format === 'gpx' ? 'application/gpx+xml' : 'application/vnd.google-earth.kml+xml';
  await shareFiles([new File([content], `${safe}.${format}`, { type: mime })]);
}

async function importRouteFile(file: File) {
  if (!current) return;
  const text = await file.text();
  const parsed = /\.kml$/i.test(file.name) ? parseKml(text) : parseGpx(text);
  if (!parsed.tracks.length && !parsed.waypoints.length) {
    return toast('No tracks or waypoints found in this file', 5000);
  }
  let allCoords: [number, number][] = [];
  if (parsed.tracks.length) {
    const layer = ensureLayer(TRACKS_SPEC);
    for (const tr of parsed.tracks) {
      const st = computeTrackStats(tr.points);
      const fid = nextFeatureId(layer);
      const attrs: Attr[] = layer.dataset.fields.map(() => 'Null' as Attr);
      setAttr(layer, attrs, 'name', tr.name);
      setAttr(layer, attrs, 'date', new Date().toISOString().slice(0, 10));
      setAttr(layer, attrs, 'distance_m', Math.round(st.distanceM * 10) / 10);
      setAttr(layer, attrs, 'gain_m', Math.round(st.gainM * 10) / 10);
      setAttr(layer, attrs, 'loss_m', Math.round(st.lossM * 10) / 10);
      setAttr(layer, attrs, 'duration_s', Math.round(st.elapsedMs / 1000));
      setAttr(layer, attrs, 'source', file.name);
      const coords = tr.points.map((p) => [p.lon, p.lat] as [number, number]);
      layer.dataset.features.push({ id: fid, geometry: fromVertices('Polyline', coords), attrs });
      saveTrackDetail(current.key, fid, tr.points);
      allCoords = allCoords.concat(coords);
    }
  }
  if (parsed.waypoints.length) {
    const layer = ensureLayer(WAYPOINTS_SPEC);
    for (const wp of parsed.waypoints) {
      const attrs: Attr[] = layer.dataset.fields.map(() => 'Null' as Attr);
      setAttr(layer, attrs, 'name', wp.name);
      setAttr(layer, attrs, 'description', wp.description || null);
      setAttr(layer, attrs, 'elevation', wp.ele);
      setAttr(layer, attrs, 'source', file.name);
      layer.dataset.features.push({
        id: nextFeatureId(layer),
        geometry: { Point: { x: wp.lon, y: wp.lat } },
        attrs,
      });
      allCoords.push([wp.lon, wp.lat]);
    }
  }
  await persist();
  await renderProject(false);
  if (allCoords.length) {
    const xs = allCoords.map((c) => c[0]);
    const ys = allCoords.map((c) => c[1]);
    map.fitBounds([[Math.min(...xs), Math.min(...ys)], [Math.max(...xs), Math.max(...ys)]], { padding: 50, maxZoom: 18, duration: 0 });
  }
  toast(`Imported ${parsed.tracks.length} track(s) and ${parsed.waypoints.length} waypoint(s)`, 5000);
  showTracks();
}

export function showTrackDetail(fid: number) {
  const list = tracksFromProject();
  const tr = list.find((t) => t.fid === fid);
  if (!tr) return;
  const st = computeTrackStats(tr.detail);
  const following = followRoute?.name === tr.name;
  const sheet = openSheet(
    `<div class="sheet-head"><div><div class="eyebrow">Track profile</div><h2>${esc(tr.name)}</h2></div>
      <button class="icon-btn" data-close>${icon('x')}</button></div>
    <div style="margin:8px 0 12px">${elevationProfileSvg(tr.detail)}</div>
    <dl class="kv">
      <dt>Distance</dt><dd>${esc(formatDistance(st.distanceM))}</dd>
      <dt>Gain / Loss</dt><dd>+${Math.round(st.gainM)} m / −${Math.round(st.lossM)} m</dd>
      <dt>Elevation</dt><dd>${st.minEle != null ? `${Math.round(st.minEle)} – ${Math.round(st.maxEle!)} m` : '—'}</dd>
      <dt>Duration</dt><dd>${st.elapsedMs > 0 ? esc(formatDuration(st.elapsedMs)) : '—'}</dd>
      <dt>Points</dt><dd>${tr.detail.length}</dd>
    </dl>
    <div class="actions">
      <button class="btn" id="td-back">Back</button>
      <button class="btn" id="td-zoom">${icon('pin')} Zoom</button>
      <button class="btn ${following ? 'danger' : 'primary'}" id="td-follow">${icon('locate')} ${following ? 'Stop following' : 'Follow route'}</button>
    </div>`,
  );
  sheet.querySelector<HTMLElement>('[data-close]')!.onclick = closeSheet;
  $('#td-back', sheet).onclick = showTracks;
  $('#td-zoom', sheet).onclick = () => {
    if (tr.coords.length >= 2) {
      const xs = tr.coords.map((c) => c[0]);
      const ys = tr.coords.map((c) => c[1]);
      map.fitBounds([[Math.min(...xs), Math.min(...ys)], [Math.max(...xs), Math.max(...ys)]], { padding: 50, duration: 0 });
    }
    closeSheet();
  };
  $('#td-follow', sheet).onclick = () => {
    if (following) {
      followRoute = null;
      toast('Stopped following route');
    } else {
      followRoute = { name: tr.name, coords: tr.coords, lastOffWarn: 0 };
      startGps();
      toast(`Following “${tr.name}” (off-track alert > 25 m)`);
    }
    updateTrackOverlay();
    updateTrackHud();
    closeSheet();
  };
}

export function showTracks() {
  if (!current) return toast('Open a project first');
  const saved = tracksFromProject();
  const liveStats = computeTrackStats(rec.points);
  const sheet = openSheet(
    `<div class="sheet-head"><div><div class="eyebrow">GPS recording & GPX / KML</div><h2>Tracks</h2></div>
      <button class="icon-btn" data-close>${icon('x')}</button></div>
    ${
      rec.active
        ? `<div class="card">
            <div class="eyebrow">${rec.paused ? 'Recording paused' : 'Recording live'}</div>
            <dl class="kv">
              <dt>Distance</dt><dd>${esc(formatDistance(liveStats.distanceM))}</dd>
              <dt>Gain / Loss</dt><dd>+${Math.round(liveStats.gainM)} m / −${Math.round(liveStats.lossM)} m</dd>
              <dt>Points</dt><dd>${rec.points.length}</dd>
            </dl>
            <div class="photo-btns" style="margin-top:8px">
              <button class="btn" id="tr-pause">${rec.paused ? 'Resume' : 'Pause'}</button>
              <button class="btn primary" id="tr-save">${icon('check')} Save track</button>
            </div>
            <button class="btn danger wide" id="tr-discard" style="margin-top:8px">Discard recording</button>
          </div>`
        : `<button class="btn primary wide" id="tr-start">${icon('locate')} Start GPS track recording</button>`
    }
    ${
      followRoute
        ? `<div class="card" style="margin-top:10px"><b>Following:</b> ${esc(followRoute.name)}
            <button class="btn danger wide" id="tr-stop-follow" style="margin-top:8px">Stop following route</button></div>`
        : ''
    }
    <h3>GPX / KML</h3>
    <div class="photo-btns">
      <label class="btn">${icon('plus')} Import GPX/KML<input type="file" accept=".gpx,.kml,application/gpx+xml,application/vnd.google-earth.kml+xml,text/xml" hidden id="tr-import"></label>
      <button class="btn" id="tr-exp-gpx">Export GPX</button>
      <button class="btn" id="tr-exp-kml">Export KML</button>
    </div>
    <h3>Saved tracks (${saved.length})</h3>
    ${
      saved.length
        ? `<ul class="list cards">${saved
            .map((t) => {
              const st = computeTrackStats(t.detail);
              return `<li><button data-tr="${t.fid}"><span>${esc(t.name)}</span><small>${esc(formatDistance(st.distanceM))} · +${Math.round(st.gainM)}m · ${t.coords.length} pts</small></button></li>`;
            })
            .join('')}</ul>`
        : '<p class="muted">No tracks recorded or imported yet.</p>'
    }`,
    true,
  );
  sheet.querySelector<HTMLElement>('[data-close]')!.onclick = closeSheet;
  sheet.querySelector<HTMLElement>('#tr-start')?.addEventListener('click', () => {
    rec.active = true;
    rec.paused = false;
    rec.startedAt = Date.now();
    rec.points = [];
    startGps(true);
    updateTrackOverlay();
    updateTrackHud();
    haptic('light');
    toast('GPS track recording started');
    closeSheet();
  });
  sheet.querySelector<HTMLElement>('#tr-pause')?.addEventListener('click', () => {
    rec.paused = !rec.paused;
    updateTrackHud();
    showTracks();
  });
  sheet.querySelector<HTMLElement>('#tr-save')?.addEventListener('click', saveRecordedTrack);
  sheet.querySelector<HTMLElement>('#tr-discard')?.addEventListener('click', async () => {
    if (!(await askConfirm('Discard the current GPS track recording?', 'Discard', true))) return;
    rec.active = false;
    rec.paused = false;
    rec.points = [];
    updateTrackOverlay();
    updateTrackHud();
    showTracks();
  });
  sheet.querySelector<HTMLElement>('#tr-stop-follow')?.addEventListener('click', () => {
    followRoute = null;
    updateTrackOverlay();
    updateTrackHud();
    showTracks();
  });
  $<HTMLInputElement>('#tr-import', sheet).onchange = async (ev) => {
    const f = (ev.target as HTMLInputElement).files?.[0];
    if (f) await importRouteFile(f);
  };
  $('#tr-exp-gpx', sheet).onclick = () => exportProjectRoute('gpx');
  $('#tr-exp-kml', sheet).onclick = () => exportProjectRoute('kml');
  sheet.querySelectorAll<HTMLElement>('[data-tr]').forEach((b) => {
    b.onclick = () => showTrackDetail(Number(b.dataset.tr));
  });
}

/// Espone le tracce salvate (e l'eventuale registrazione attiva) per il geotagging Gear 360.
export function savedTracksForGeotag(): { name: string; points: TrackPoint[] }[] {
  const out: { name: string; points: TrackPoint[] }[] = [];
  if (rec.active && rec.points.length >= 2) {
    out.push({ name: 'Active recording (live)', points: [...rec.points] });
  }
  for (const t of tracksFromProject()) {
    if (t.detail.length >= 2) out.push({ name: t.name, points: t.detail });
  }
  return out;
}

/// Interrompe l'eventuale guida su percorso (e la registrazione se non c'è più alcun progetto aperto).
export function stopTrackTools(projectRemoved = false) {
  followRoute = null;
  if (projectRemoved) {
    rec.active = false;
    rec.paused = false;
    rec.points = [];
  }
  updateTrackOverlay();
  updateTrackHud();
}

/// Ritorna il testo di stato breve da mostrare nel menu Layer.
export function trackMenuBadge(): string {
  if (rec.active) return rec.paused ? ' · paused' : ' · REC';
  if (followRoute) return ' · following';
  return '';
}

window.addEventListener('rf:rendered', updateTrackOverlay);
