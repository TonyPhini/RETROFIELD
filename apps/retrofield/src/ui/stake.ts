import * as maplibregl from 'maplibre-gl';
import { attrToJs, nextFeatureId, type Attr, type Layer } from '../rgis';
import { addLayer as addProjectLayer, TOPO, TOPO_LAYERS } from '../newproject';
import * as G from '../gnss';
import { polylineLength, stakeToLine, stakeToPoint } from '../topo';

import { $, esc, icon } from './dom';
import { coordRole, featureTitle, persist } from './form';
import { startGps } from './gps';
import { refreshLayer, renderProject } from './layers';
import { layerByName } from './links';
import { localizeMeasured } from './localization';
import { map } from './map';
import { antennaMissing, gnss, phoneQuality, receiverActive, receiverElevation, receiverInUse, RECEIVER_SILENT, updateMeasureInfo } from './receiver';
import { closeSheet, toast } from './sheet';
import { activeMap, findLayer, gps, gpsFresh, mode, setState } from './state';
import { attrOf, mm, newAttrs, planar, setAttr } from './survey';
import { haptic } from './touch';

// --- picchettamento 2.0 (Bullseye 1-bit, audio prossimità, Nearest unstaked, passo linea) ---

type StakeTarget = { layer: Layer; title: string; pt: [number, number] | null; line: [number, number][] | null; h: number | null };

let beepEnabled = false;
let forceBullseye = false;
let lastBeepAt = 0;
let wasClose = false;
let audioCtx: AudioContext | null = null;

// Picchettamento linea a progressiva fissata (null = perpendicolare libera sulla linea).
let lineStationTarget: number | null = null;
let lineStationStep = 5;

function playBeep(freq: number, ms = 55) {
  if (!beepEnabled) return;
  try {
    const Ctx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctx) return;
    if (!audioCtx) audioCtx = new Ctx();
    if (audioCtx.state === 'suspended') void audioCtx.resume();
    const osc = audioCtx.createOscillator();
    const gain = audioCtx.createGain();
    osc.type = 'square';
    osc.frequency.value = freq;
    gain.gain.value = 0.06;
    osc.connect(gain);
    gain.connect(audioCtx.destination);
    osc.start();
    osc.stop(audioCtx.currentTime + ms / 1000);
  } catch {
    /* audio non disponibile */
  }
}

function maybeProximityBeep(distance: number, close: boolean) {
  if (close && !wasClose) haptic('success');
  wasClose = close;
  if (!beepEnabled) return;
  const now = Date.now();
  if (close) {
    if (now - lastBeepAt >= 650) {
      lastBeepAt = now;
      playBeep(1320, 75);
    }
  } else if (distance < 0.5) {
    if (now - lastBeepAt >= 360) {
      lastBeepAt = now;
      playBeep(980, 45);
    }
  } else if (distance < 2.0) {
    if (now - lastBeepAt >= 750) {
      lastBeepAt = now;
      playBeep(740, 45);
    }
  } else if (distance < 5.0) {
    if (now - lastBeepAt >= 1400) {
      lastBeepAt = now;
      playBeep(520, 40);
    }
  }
}

/// Interpola il punto sulla polilinea piana alla progressiva `station` (m).
function pointAtStation(line: [number, number][], station: number): [number, number] {
  const s = Math.max(0, station);
  let run = 0;
  for (let i = 1; i < line.length; i++) {
    const [a, b] = [line[i - 1], line[i]];
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (len < 1e-9) continue;
    if (run + len >= s || i === line.length - 1) {
      const t = Math.min(1, Math.max(0, (s - run) / len));
      return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
    }
    run += len;
  }
  return line[line.length - 1];
}

/// Nomi di bersagli già picchettati nel layer «Stakeout».
function stakedTargetsSet(): Set<string> {
  const out = new Set<string>();
  const l = layerByName(TOPO.stakeout);
  if (!l) return out;
  for (const f of l.dataset.features) {
    const t = attrOf(l, f, 'target');
    if (typeof t === 'string' && t) out.add(t);
  }
  return out;
}

/// Renderizza il mirino concentrico 1-bit (Bullseye Radar) con scala adattiva.
function bullseyeSvg(dE: number, dN: number, mapBearingDeg: number, close: boolean): string {
  const dist = Math.hypot(dE, dN);
  const maxR = dist < 0.15 ? 0.15 : dist < 0.5 ? 0.5 : 2.0;
  // Ruota il vettore (rover rispetto al bersaglio: -dE, -dN) secondo l'orientamento mappa
  // oppure mostra dove andare (target rispetto al rover: dE, dN) centrato sul bersaglio:
  // Convenzione controller GNSS: il centro è il TARGET, il pallino è il ROVER (-dE, -dN) così
  // l'operatore porta il pallino al centro del mirino.
  const rad = (mapBearingDeg * Math.PI) / 180;
  const rx0 = -dE;
  const ry0 = -dN;
  const rx = rx0 * Math.cos(rad) - ry0 * Math.sin(rad);
  const ry = rx0 * Math.sin(rad) + ry0 * Math.cos(rad);
  const clampR = Math.min(dist, maxR);
  const scale = dist > 1e-9 ? (clampR / dist) * (34 / maxR) : 0;
  const px = rx * scale;
  const py = -ry * scale;
  const ringLabel = maxR < 1 ? `±${Math.round(maxR * 100)}cm` : `±${maxR.toFixed(0)}m`;
  return `<svg class="stake-bullseye" viewBox="-40 -40 80 80" aria-label="Bullseye radar">
    <circle r="36" fill="none" stroke="currentColor" stroke-width="2"/>
    <circle r="22" fill="none" stroke="currentColor" stroke-width="1.3" stroke-dasharray="3 2"/>
    <circle r="9" fill="none" stroke="currentColor" stroke-width="1.5"/>
    <path d="M-36 0H36M0-36V36" stroke="currentColor" stroke-width="1" stroke-dasharray="2 2"/>
    <circle r="2.5" fill="currentColor"/>
    <line x1="0" y1="0" x2="${px.toFixed(1)}" y2="${py.toFixed(1)}" stroke="${close ? '#e3001b' : 'currentColor'}" stroke-width="1.8"/>
    <circle cx="${px.toFixed(1)}" cy="${py.toFixed(1)}" r="${close ? '5.5' : '4.5'}" fill="${close ? '#e3001b' : '#ffffff'}" stroke="currentColor" stroke-width="2"/>
    <text x="0" y="34" text-anchor="middle" font-size="8" font-family="monospace" fill="currentColor">${ringLabel}</text>
  </svg>`;
}

function stakeTarget(): StakeTarget | null {
  if (mode.kind !== 'stake') return null;
  const layer = findLayer(mode.layerId);
  const f = layer.dataset.features.find((x) => x.id === (mode as { fid: number }).fid);
  if (!f) return null;
  const g = f.geometry as { Point?: { x: number; y: number }; Line?: { x: number; y: number }[][]; Polygon?: { x: number; y: number }[][][] };
  const hi = layer.dataset.fields.findIndex((x) => coordRole(x) === 'elevation');
  const h = hi >= 0 ? attrToJs(f.attrs[hi]) : null;
  const pts = g?.Line?.[0] ?? g?.Polygon?.[0]?.[0];
  return {
    layer,
    title: featureTitle(layer, f),
    pt: g?.Point ? [g.Point.x, g.Point.y] : null,
    line: pts && pts.length >= 2 ? pts.map((p) => [p.x, p.y] as [number, number]) : null,
    h: typeof h === 'number' ? h : null,
  };
}

export const stakeable = (g: unknown) => {
  const x = g as { Point?: unknown; Line?: unknown; Polygon?: unknown } | null;
  return !!(x?.Point || x?.Line || x?.Polygon);
};

/// Dove si è ora, nel sistema del progetto: con la localizzazione attiva la posizione è spostata
/// come quella dei punti salvati, altrimenti si picchetterebbe fuori di quanto vale lo spostamento.
/// `problem`: perché la posizione del ricevitore non rispetta la regola scelta. Quota solo dal ricevitore.
function herePosition(): { lngLat: [number, number]; h: number | null; accuracy: number; fix: G.Fix | null; problem: string | null } | null {
  if (!gps || !gpsFresh()) return null;
  const f = gps.fix;
  const [lon, lat, h] = localizeMeasured(...gps.lngLat, f ? receiverElevation(f.h_ell, f.h_msl, ...gps.lngLat) : null);
  return { lngLat: [lon, lat], h, accuracy: gps.accuracy, fix: f, problem: f ? (G.problems(gnss.rule, f)[0] ?? null) : null };
}

export function startStake(layerId: number, fid: number) {
  closeSheet();
  lineStationTarget = null;
  wasClose = false;
  gnss.occupation = null; // una misura cominciata per un altro punto non vale per questo
  setState({ mode: { kind: 'stake', layerId, fid } });
  startGps();
  $('#crosshair').hidden = true;
  $('#bottombar').hidden = true;
  $('#drawbar').hidden = false;
  const t = stakeTarget();
  const p = t?.pt ?? t?.line?.[0];
  if (p) map.easeTo({ center: p, zoom: Math.max(map.getZoom(), 19) });
  renderStakeBar();
}

/// Chiude il picchettamento e torna alla mappa.
export function stopTool() {
  lineStationTarget = null;
  wasClose = false;
  gnss.occupation = null;
  setState({ mode: { kind: 'idle' } });
  $('#crosshair').hidden = true;
  $('#bottombar').hidden = false;
  $('#drawbar').hidden = true;
  (map.getSource('rf-sketch') as maplibregl.GeoJSONSource | undefined)?.setData({ type: 'FeatureCollection', features: [] });
}

function renderStakeBar() {
  const t = stakeTarget();
  if (!t || mode.kind !== 'stake') return stopTool();
  const pointTargets = t.pt ? t.layer.dataset.features.filter((f) => (f.geometry as { Point?: unknown })?.Point) : [];
  const stakedSet = stakedTargetsSet();
  const thisKey = `${t.layer.name}: ${t.title}`;
  const isStaked = stakedSet.has(thisKey);
  const stakedCount = pointTargets.filter((f) => stakedSet.has(`${t.layer.name}: ${featureTitle(t.layer, f)}`)).length;

  const lineLen = t.line ? polylineLength(t.line.map(([x, y]) => planar().to(x, y))) : 0;
  const lineStaBar = t.line
    ? `<div class="code-bar" id="s-sta-bar">
        <button id="s-sta-prev">−${lineStationStep}m</button>
        <button id="s-sta-toggle" class="${lineStationTarget != null ? 'on' : ''}">${
          lineStationTarget != null ? `Sta ${lineStationTarget.toFixed(1)}m` : 'Free line'
        }</button>
        <button id="s-sta-next">+${lineStationStep}m</button>
        <button id="s-sta-step">Step ${lineStationStep}m</button>
      </div>`
    : '';

  $('#drawbar').innerHTML = `
    <div class="draw-info"><b>Stake out: ${esc(t.title)}${isStaked ? ' ✓' : ''}</b><span class="muted">${esc(t.layer.name)}${
      pointTargets.length > 1 ? ` · ${stakedCount}/${pointTargets.length} staked` : ''
    }${t.h != null ? ` · H ${t.h.toFixed(3)}` : ''}</span></div>
    <div id="stake-live" class="stake-live"></div>
    <div id="s-measure-info" class="muted"></div>
    ${lineStaBar}
    <div class="draw-buttons">
      <button id="s-exit">${icon('x')}<span>Exit</span></button>
      <button id="s-radar" class="${forceBullseye ? 'on' : ''}">${icon('locate')}<span>Radar</span></button>
      <button id="s-beep" class="${beepEnabled ? 'on' : ''}">${icon('pin')}<span>${beepEnabled ? 'Beep ON' : 'Beep'}</span></button>
      <button id="s-center">${icon('locate')}<span>Fit</span></button>
      ${pointTargets.length > 1 ? `<button id="s-nearest">${icon('locate')}<span>Near</span></button><button id="s-next">${icon('plus')}<span>Next</span></button>` : ''}
      <button id="s-store" class="primary">${icon('check')}<span>Store</span></button>
    </div>`;

  $('#s-exit').onclick = stopTool;
  $('#s-radar').onclick = () => {
    forceBullseye = !forceBullseye;
    renderStakeBar();
  };
  $('#s-beep').onclick = () => {
    beepEnabled = !beepEnabled;
    if (beepEnabled) playBeep(880, 50);
    renderStakeBar();
  };
  $('#s-center').onclick = () => {
    const here = herePosition();
    const p = t.pt ?? t.line?.[0];
    if (here && p)
      map.fitBounds(
        [
          [Math.min(here.lngLat[0], p[0]), Math.min(here.lngLat[1], p[1])],
          [Math.max(here.lngLat[0], p[0]), Math.max(here.lngLat[1], p[1])],
        ],
        { padding: 90, maxZoom: 21, duration: 300 },
      );
  };

  if (t.line) {
    const setStation = (station: number | null) => {
      lineStationTarget = station;
      gnss.occupation = null; // bersaglio nuovo: la misura in corso era per quello di prima
      renderStakeBar();
    };
    $('#s-sta-toggle').onclick = () => setStation(lineStationTarget == null ? 0 : null);
    $('#s-sta-prev').onclick = () => setStation(Math.max(0, (lineStationTarget ?? 0) - lineStationStep));
    $('#s-sta-next').onclick = () => setStation(Math.min(lineLen, (lineStationTarget ?? 0) + lineStationStep));
    $('#s-sta-step').onclick = () => {
      const steps = [1, 2, 5, 10, 20, 50];
      lineStationStep = steps[(steps.indexOf(lineStationStep) + 1) % steps.length];
      renderStakeBar();
    };
  }

  document.getElementById('s-next')?.addEventListener('click', () => {
    if (mode.kind !== 'stake') return;
    const ids = pointTargets.map((f) => f.id).sort((a, b) => a - b);
    const next = ids.find((id) => id > (mode as { fid: number }).fid) ?? ids[0];
    startStake(t.layer.id, next);
  });

  document.getElementById('s-nearest')?.addEventListener('click', () => {
    if (mode.kind !== 'stake') return;
    const here = herePosition();
    const P = planar();
    const ref = here ? P.to(...here.lngLat) : t.pt ? P.to(...t.pt) : [0, 0];
    const currentId = (mode as { fid: number }).fid;
    const others = pointTargets.filter((f) => f.id !== currentId);
    if (!others.length) return;
    const unstaked = others.filter((f) => !stakedSet.has(`${t.layer.name}: ${featureTitle(t.layer, f)}`));
    const pool = unstaked.length ? unstaked : others;
    let bestId = pool[0].id;
    let bestD = Infinity;
    for (const f of pool) {
      const pt = (f.geometry as { Point: { x: number; y: number } }).Point;
      const xy = P.to(pt.x, pt.y);
      const d = Math.hypot(xy[0] - ref[0], xy[1] - ref[1]);
      if (d < bestD) {
        bestD = d;
        bestId = f.id;
      }
    }
    startStake(t.layer.id, bestId);
    toast(unstaked.length ? `Nearest unstaked (${bestD.toFixed(1)} m)` : `All staked · nearest (${bestD.toFixed(1)} m)`);
  });

  $('#s-store').onclick = storeStake;
  updateStake();
  updateMeasureInfo();
}

/// Frecce / Bullseye e distanze verso il punto (o la linea) da picchettare; si aggiorna a ogni posizione.
export function updateStake() {
  const live = document.getElementById('stake-live');
  const t = stakeTarget();
  if (!live || !t) return;
  const here = herePosition();
  const sketch = map.getSource('rf-sketch') as maplibregl.GeoJSONSource | undefined;
  const feats: GeoJSON.Feature[] = [];
  if (t.pt) feats.push({ type: 'Feature', properties: {}, geometry: { type: 'Point', coordinates: t.pt } });
  if (t.line) feats.push({ type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: t.line } });
  if (!here) {
    live.innerHTML = `<p class="muted">${receiverInUse() ? esc(RECEIVER_SILENT) : 'Waiting for a position…'}</p>`;
    sketch?.setData({ type: 'FeatureCollection', features: feats });
    return;
  }
  const P = planar();
  const me = P.to(...here.lngLat);
  const fmt = (v: number) => (Math.abs(v) < 10 ? `${Math.abs(v).toFixed(3)} m` : `${Math.abs(v).toFixed(2)} m`);
  const quality = here.fix ? `${here.fix.solution.toUpperCase()} ±${G.cm(here.accuracy)}` : `phone GPS ±${G.cm(here.accuracy)}`;
  let goal: [number, number];
  let rows: string;
  let distance: number;
  let vecE: number;
  let vecN: number;

  if (t.pt) {
    const s = stakeToPoint(me, here.h, P.to(...t.pt), t.h);
    goal = t.pt;
    distance = s.distance;
    vecE = s.dE;
    vecN = s.dN;
    rows = `<div>${fmt(s.dN)} ${s.dN >= 0 ? 'north' : 'south'} · ${fmt(s.dE)} ${s.dE >= 0 ? 'east' : 'west'}</div>
      ${s.dH != null ? `<div>${s.dH >= 0 ? 'Fill' : 'Cut'} ${fmt(s.dH)} <small class="muted">(target H − here)</small></div>` : ''}`;
  } else {
    const linePlanar = t.line!.map(([x, y]) => P.to(x, y));
    if (lineStationTarget != null) {
      const targetXY = pointAtStation(linePlanar, lineStationTarget);
      const s = stakeToPoint(me, here.h, targetXY, null);
      goal = P.from(...targetXY);
      distance = s.distance;
      vecE = s.dE;
      vecN = s.dN;
      feats.push({ type: 'Feature', properties: { active: 1 }, geometry: { type: 'Point', coordinates: goal } });
      rows = `<div>Target station <b>${lineStationTarget.toFixed(2)} m</b></div>
        <div>${fmt(s.dN)} ${s.dN >= 0 ? 'north' : 'south'} · ${fmt(s.dE)} ${s.dE >= 0 ? 'east' : 'west'}</div>`;
    } else {
      const r = stakeToLine(me, linePlanar)!;
      goal = P.from(...r.foot);
      distance = Math.abs(r.offset);
      vecE = r.foot[0] - me[0];
      vecN = r.foot[1] - me[1];
      rows = `<div>Station ${r.station.toFixed(3)} m of ${r.length.toFixed(2)}${r.beyond ? ` · beyond the ${r.beyond}` : ''}</div>
        <div>${fmt(r.offset)} ${r.offset >= 0 ? 'right' : 'left'} of the line</div>`;
    }
  }

  const bearing = stakeToPoint(me, null, P.to(...goal), null).bearing - map.getBearing();
  // Sul punto solo se la posizione rispetta la regola: in float a ±60 cm «vicino» non vuol dire nulla.
  const close = distance < (here.fix ? 0.03 : 1) && !here.problem;
  maybeProximityBeep(distance, close);
  const useBullseye = forceBullseye || distance <= 2.0;
  const visual = useBullseye
    ? bullseyeSvg(vecE, vecN, map.getBearing(), close)
    : `<svg viewBox="-12 -12 24 24" style="transform: rotate(${bearing.toFixed(1)}deg)">${close ? '<circle r="7" fill="currentColor"/>' : '<path d="M0-10 6 6 0 2-6 6z" fill="currentColor"/>'}</svg>`;

  live.innerHTML = `
    <div class="stake-arrow${close ? ' on' : ''}">${visual}</div>
    <div class="stake-text"><div class="stake-dist">${fmt(distance)}</div>${rows}<div class="muted">${esc(quality)}</div>${
      here.problem ? `<div class="warn">Not precise enough: ${esc(here.problem)}</div>` : ''
    }</div>`;
  feats.push({ type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: [here.lngLat, goal] } });
  sketch?.setData({ type: 'FeatureCollection', features: feats });
}

/// «Store»: col ricevitore il picchetto si misura con la regola scelta (epoche buone e media,
/// come «Measure»); col GPS del telefono si prende la posizione di adesso.
function storeStake() {
  if (receiverInUse()) {
    if (!receiverActive()) return toast(RECEIVER_SILENT, 6000);
    if (antennaMissing()) return;
    gnss.occupation = new G.Occupation(gnss.rule);
    return updateMeasureInfo();
  }
  if (!gps || !gpsFresh()) return toast('No position yet');
  return finishStake(...gps.lngLat, null, phoneQuality(gps.accuracy));
}

/// Registra il punto picchettato nel layer «Stakeout» con gli scarti dal teorico. La posizione
/// arriva come misurata: qui passa nel sistema del progetto.
export async function finishStake(measuredLon: number, measuredLat: number, measuredH: number | null, quality: Record<string, Attr>) {
  const t = stakeTarget();
  if (!t) return;
  const [lon, lat, h] = localizeMeasured(measuredLon, measuredLat, measuredH);
  let layer = layerByName(TOPO.stakeout);
  if (!layer) {
    layer = addProjectLayer(activeMap(), TOPO_LAYERS.find((s) => s.name === TOPO.stakeout)!);
    await renderProject(false);
  }
  const P = planar();
  const me = P.to(lon, lat);
  const geometry = { Point: { x: lon, y: lat } };
  setState({ pendingElevation: h, pendingQuality: quality });
  const attrs = newAttrs(layer, geometry);
  setState({ pendingElevation: null, pendingQuality: null });
  let dE: number, dN: number, dH: number | null;
  let targetLabel = `${t.layer.name}: ${t.title}`;
  if (t.pt) {
    const s = stakeToPoint(me, h, P.to(...t.pt), t.h);
    [dE, dN, dH] = [s.dE, s.dN, s.dH];
  } else {
    const linePlanar = t.line!.map(([x, y]) => P.to(x, y));
    if (lineStationTarget != null) {
      const targetXY = pointAtStation(linePlanar, lineStationTarget);
      [dE, dN, dH] = [targetXY[0] - me[0], targetXY[1] - me[1], null];
      targetLabel = `${t.layer.name}: ${t.title} @ ${lineStationTarget.toFixed(2)}m`;
    } else {
      const r = stakeToLine(me, linePlanar)!;
      [dE, dN, dH] = [r.foot[0] - me[0], r.foot[1] - me[1], null];
    }
  }
  setAttr(layer, attrs, 'target', targetLabel);
  setAttr(layer, attrs, 'd_east', mm(dE));
  setAttr(layer, attrs, 'd_north', mm(dN));
  setAttr(layer, attrs, 'd_h', dH == null ? null : mm(dH));
  setAttr(layer, attrs, 'distance', mm(Math.hypot(dE, dN)));
  layer.dataset.features.push({ id: nextFeatureId(layer), geometry, attrs });
  refreshLayer(layer);
  await persist();
  renderStakeBar();
  const [sol, sh] = [attrToJs(quality.gnss_sol), attrToJs(quality.gnss_sh ?? 'Null')];
  toast(`Stored: ${G.cm(Math.hypot(dE, dN))} from the target · ${sol === 'phone' ? 'phone GPS' : sol}${typeof sh === 'number' ? ` ±${G.cm(sh)}` : ''}`, 5000);
}
