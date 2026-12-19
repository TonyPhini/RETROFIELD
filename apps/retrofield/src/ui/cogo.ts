// Interfaccia COGO 2.0:
// - Inverso, Polare (° / gon)
// - Intersezioni: Retta–Retta, Trilaterazione (Dist–Dist), Azimut–Azimut, Stazione Libera 3 pt (Pothenot)
// - Baseline: Progressiva/Offset singolo e Suddivisione batch (N parti o passo fisso in m)
// - Poligonale (aperta o chiusa) con compensazione Bowditch (regola della bussola)
// - Area piana, perimetro e baricentro da sequenza di punti (+ salvataggio poligono/baricentro)
// - Picchettamento da coordinate e Report di qualità GNSS.

import { addLayer as addProjectLayer, DESIGN_LAYER, TOPO, type LayerSpec } from '../newproject';
import { crsSystem, fromWgs84, projectCrs, toWgs84 } from '../geodesy';
import { fromVertices, nextFeatureId, type Attr, type Layer } from '../rgis';
import { shareFiles } from '../export';
import {
  cogoBearingIntersection,
  cogoDistanceIntersection,
  cogoInverse,
  cogoLineIntersection,
  cogoPolar,
  cogoPolygonMetrics,
  cogoResection3Pt,
  cogoStationOffset,
  cogoSubdivide,
  cogoSubdivideByInterval,
  computeQualityReport,
  computeTraverse,
  type Point3,
  type SurveyObservation,
  type TraverseLeg,
} from '../cogo';

import { $, esc, icon } from './dom';
import { persist } from './form';
import { renderProject } from './layers';
import { layerByName } from './links';
import { map } from './map';
import { closeSheet, openSheet, toast } from './sheet';
import { startStake } from './stake';
import { activeMap, current } from './state';
import { attrOf, setAttr } from './survey';

type CogoTab = 'inverse' | 'polar' | 'intersect' | 'offset' | 'traverse' | 'area' | 'stake' | 'quality';
type IntersectMode = 'll' | 'dd' | 'aa' | 'resect';
type OffsetMode = 'single' | 'subdiv';

interface NamedPt extends Point3 {
  label: string;
  shortName: string;
  layerName: string;
}

const COGO_POLY_SPEC: LayerSpec = {
  name: 'COGO Polygons',
  geometry: 'Polygon',
  fields: [
    { name: 'name', type: 'Text', alias: 'Name' },
    { name: 'area_m2', type: 'Double', alias: 'Area (m²)' },
    { name: 'perimeter_m', type: 'Double', alias: 'Perimeter (m)' },
    { name: 'source', type: 'Text', alias: 'Source' },
  ],
};

function projectPoints(crs: number): NamedPt[] {
  if (!current) return [];
  const out: NamedPt[] = [];
  for (const l of activeMap().layers) {
    if (l.dataset.geometry_type !== 'Point') continue;
    for (const f of l.dataset.features) {
      const g = f.geometry as { Point?: { x: number; y: number } } | undefined;
      if (!g?.Point) continue;
      const shortName = String(attrOf(l, f, 'name') ?? attrOf(l, f, 'code') ?? `${l.name} #${f.id}`);
      const eAttr = attrOf(l, f, 'easting');
      const nAttr = attrOf(l, f, 'northing');
      const hAttr = attrOf(l, f, 'elevation');
      let e: number;
      let n: number;
      if (typeof eAttr === 'number' && typeof nAttr === 'number') {
        e = eAttr;
        n = nAttr;
      } else {
        const p = fromWgs84(crs, g.Point.x, g.Point.y);
        e = p.x;
        n = p.y;
      }
      out.push({
        label: `${shortName} (${l.name})`,
        shortName,
        layerName: l.name,
        e,
        n,
        h: typeof hAttr === 'number' ? hAttr : null,
      });
    }
  }
  return out;
}

async function saveDesignPoints(
  items: { name: string; pt: Point3 }[],
  crs: number,
  source: string,
  stakeLast = false,
) {
  if (!current || !items.length) return;
  const c = map.getCenter();
  const layer: Layer = layerByName(TOPO.design) ?? addProjectLayer(activeMap(), DESIGN_LAYER, [c.lng, c.lat]);
  let lastFid = 0;
  let lastLl: [number, number] = [c.lng, c.lat];
  for (const it of items) {
    const ll = toWgs84(crs, it.pt.e, it.pt.n);
    const fid = nextFeatureId(layer);
    const attrs: Attr[] = layer.dataset.fields.map(() => 'Null' as Attr);
    setAttr(layer, attrs, 'name', it.name || `COGO-${fid}`);
    setAttr(layer, attrs, 'code', 'COGO');
    setAttr(layer, attrs, 'easting', Math.round(it.pt.e * 1000) / 1000);
    setAttr(layer, attrs, 'northing', Math.round(it.pt.n * 1000) / 1000);
    setAttr(layer, attrs, 'elevation', it.pt.h != null ? Math.round(it.pt.h * 1000) / 1000 : null);
    setAttr(layer, attrs, 'source', source);
    layer.dataset.features.push({ id: fid, geometry: { Point: { x: ll.x, y: ll.y } }, attrs });
    lastFid = fid;
    lastLl = [ll.x, ll.y];
  }
  await persist();
  await renderProject(false);
  map.flyTo({ center: lastLl, zoom: Math.max(map.getZoom(), 18), duration: 250 });
  closeSheet();
  if (stakeLast && items.length === 1) {
    startStake(layer.id, lastFid);
    toast(`Staking out “${items[0].name}”`);
  } else if (items.length === 1) {
    toast(`Point “${items[0].name}” saved in ${TOPO.design}`);
  } else {
    toast(`${items.length} points saved in ${TOPO.design}`);
  }
}

async function saveDesignPoint(name: string, pt: Point3, crs: number, source: string, stakeNow = false) {
  await saveDesignPoints([{ name, pt }], crs, source, stakeNow);
}

async function saveCogoPolygon(name: string, pts: Point3[], areaM2: number, perimeterM: number, crs: number) {
  if (!current || pts.length < 3) return;
  const c = map.getCenter();
  const layer: Layer = layerByName(COGO_POLY_SPEC.name) ?? addProjectLayer(activeMap(), COGO_POLY_SPEC, [c.lng, c.lat]);
  const verts: [number, number][] = pts.map((p) => {
    const ll = toWgs84(crs, p.e, p.n);
    return [ll.x, ll.y];
  });
  const fid = nextFeatureId(layer);
  const attrs: Attr[] = layer.dataset.fields.map(() => 'Null' as Attr);
  setAttr(layer, attrs, 'name', name || `POLY-${fid}`);
  setAttr(layer, attrs, 'area_m2', Math.round(areaM2 * 1000) / 1000);
  setAttr(layer, attrs, 'perimeter_m', Math.round(perimeterM * 1000) / 1000);
  setAttr(layer, attrs, 'source', 'COGO Area');
  layer.dataset.features.push({ id: fid, geometry: fromVertices('Polygon', verts), attrs });
  await persist();
  await renderProject(false);
  closeSheet();
  toast(`Polygon “${name || `POLY-${fid}`}” saved (${areaM2.toFixed(1)} m²)`);
}

function collectObservations(crs: number): SurveyObservation[] {
  if (!current) return [];
  const obs: SurveyObservation[] = [];
  for (const name of [TOPO.points, TOPO.control]) {
    const l = layerByName(name);
    if (!l) continue;
    for (const f of l.dataset.features) {
      const g = f.geometry as { Point?: { x: number; y: number } } | undefined;
      const eAttr = attrOf(l, f, 'easting');
      const nAttr = attrOf(l, f, 'northing');
      let e = typeof eAttr === 'number' ? eAttr : null;
      let n = typeof nAttr === 'number' ? nAttr : null;
      if ((e == null || n == null) && g?.Point) {
        const p = fromWgs84(crs, g.Point.x, g.Point.y);
        e = p.x;
        n = p.y;
      }
      const num = (col: string) => {
        const v = attrOf(l, f, col);
        return typeof v === 'number' ? v : null;
      };
      const str = (col: string) => {
        const v = attrOf(l, f, col);
        return v == null ? '' : String(v);
      };
      obs.push({
        name: str('name') || `Pt ${f.id}`,
        e,
        n,
        h: num('elevation'),
        solution: str('gnss_sol') || 'phone',
        sigmaH: num('gnss_sh'),
        sigmaV: num('gnss_sv'),
        pdop: num('gnss_pdop'),
        epochs: num('gnss_ep'),
        antenna: str('gnss_ant'),
        corrections: str('gnss_corr'),
      });
    }
  }
  return obs;
}

const parseDec = (s: string) => Number(s.trim().replace(',', '.'));

export function showCogo(initialTab: CogoTab = 'inverse') {
  if (!current) return toast('Open a project first');
  const crs = projectCrs(current.local) ?? 7791;
  const crsInfo = crsSystem(crs);
  if (crsInfo?.geographic) {
    toast('COGO needs a projected metric CRS (Layers → CRS)', 5000);
    return;
  }
  const pts = projectPoints(crs);
  const opts = pts.map((p, i) => `<option value="${i}">${esc(p.label)} (${p.e.toFixed(2)}, ${p.n.toFixed(2)})</option>`).join('');
  let tab: CogoTab = initialTab;
  let intMode: IntersectMode = 'll';
  let offMode: OffsetMode = 'single';

  // Stato persistente nella sessione del foglio per Poligonale e Area
  const travLegs: TraverseLeg[] = [
    { label: 'T1', azimuthDeg: 90, distance: 20, dH: 0 },
    { label: 'T2', azimuthDeg: 180, distance: 20, dH: 0 },
    { label: 'T3', azimuthDeg: 270, distance: 20, dH: 0 },
    { label: 'T4', azimuthDeg: 0, distance: 20, dH: 0 },
  ];
  let travStartIdx = 0;
  let travCloseMode: 'open' | 'loop' | 'point' = 'loop';
  let travCloseIdx = Math.min(1, Math.max(0, pts.length - 1));
  let areaSelected: number[] = pts.slice(0, Math.min(4, pts.length)).map((_, i) => i);

  const sheet = openSheet(
    `<div class="sheet-head"><div><div class="eyebrow">${esc(crsInfo?.short ?? `EPSG:${crs}`)}</div><h2>COGO &amp; Quality</h2></div>
      <button class="icon-btn" data-close>${icon('x')}</button></div>
    <div class="seg wrap" id="cogo-tabs">
      <button type="button" data-ctab="inverse">Inv</button>
      <button type="button" data-ctab="polar">Polar</button>
      <button type="button" data-ctab="intersect">Int</button>
      <button type="button" data-ctab="offset">Line</button>
      <button type="button" data-ctab="traverse">Trav</button>
      <button type="button" data-ctab="area">Area</button>
      <button type="button" data-ctab="stake">Stake</button>
      <button type="button" data-ctab="quality">Qual</button>
    </div>
    <div id="cogo-body" style="margin-top:10px"></div>`,
    true,
  );
  sheet.querySelector<HTMLElement>('[data-close]')!.onclick = closeSheet;

  const render = () => {
    sheet.querySelectorAll<HTMLElement>('[data-ctab]').forEach((b) => b.classList.toggle('on', b.dataset.ctab === tab));
    const body = $('#cogo-body', sheet);

    if (tab === 'inverse') {
      if (pts.length < 2) {
        body.innerHTML = '<p class="muted">Need at least 2 points in the project for inverse calculation.</p>';
        return;
      }
      body.innerHTML = `
        <div class="field"><label for="cg-a">From point A</label><select id="cg-a">${opts}</select></div>
        <div class="field"><label for="cg-b">To point B</label><select id="cg-b">${opts}</select></div>
        <div id="cg-out" class="card"></div>`;
      const sa = $<HTMLSelectElement>('#cg-a', body);
      const sb = $<HTMLSelectElement>('#cg-b', body);
      sb.selectedIndex = Math.min(1, pts.length - 1);
      const calc = () => {
        const r = cogoInverse(pts[Number(sa.value)], pts[Number(sb.value)]);
        $('#cg-out', body).innerHTML = `<dl class="kv">
          <dt>Horiz. dist</dt><dd><b>${r.horizDist.toFixed(3)} m</b></dd>
          <dt>Azimuth</dt><dd>${r.azimuthDeg.toFixed(4)}° (${r.azimuthGon.toFixed(4)} gon)</dd>
          <dt>ΔE / ΔN</dt><dd>${r.dE.toFixed(3)} m / ${r.dN.toFixed(3)} m</dd>
          <dt>ΔH / Slope</dt><dd>${r.dH != null ? `${r.dH.toFixed(3)} m (${r.slopePct?.toFixed(2) ?? '—'}%)` : '—'}</dd>
          <dt>Slope dist</dt><dd>${r.slopeDist != null ? `${r.slopeDist.toFixed(3)} m` : '—'}</dd>
        </dl>`;
      };
      sa.onchange = sb.onchange = calc;
      calc();
    } else if (tab === 'polar') {
      if (!pts.length) {
        body.innerHTML = '<p class="muted">Need at least 1 point as origin.</p>';
        return;
      }
      body.innerHTML = `
        <div class="field"><label for="cp-o">Origin point</label><select id="cp-o">${opts}</select></div>
        <div class="range">
          <div class="field"><label for="cp-az">Azimuth</label><input id="cp-az" inputmode="decimal" value="0"></div>
          <div class="field"><label for="cp-unit">Angle unit</label><select id="cp-unit"><option value="deg">Degrees (°)</option><option value="gon">Gradians (gon)</option></select></div>
        </div>
        <div class="range">
          <div class="field"><label for="cp-d">Horiz. dist (m)</label><input id="cp-d" inputmode="decimal" value="10"></div>
          <div class="field"><label for="cp-dh">ΔH (m)</label><input id="cp-dh" inputmode="decimal" value="0"></div>
        </div>
        <div class="field"><label for="cp-name">New point name</label><input id="cp-name" value="POL-1"></div>
        <div id="cp-out" class="card"></div>
        <div class="photo-btns" style="margin-top:8px">
          <button class="btn" id="cp-save">Save point</button>
          <button class="btn primary" id="cp-stake">Save &amp; Stake out</button>
        </div>`;
      const getRes = () => {
        const o = pts[Number($<HTMLSelectElement>('#cp-o', body).value)];
        const rawAz = parseDec($<HTMLInputElement>('#cp-az', body).value);
        const unit = $<HTMLSelectElement>('#cp-unit', body).value;
        const az = unit === 'gon' ? (rawAz * 360) / 400 : rawAz;
        const dist = parseDec($<HTMLInputElement>('#cp-d', body).value);
        const dh = parseDec($<HTMLInputElement>('#cp-dh', body).value);
        if (!Number.isFinite(az) || !Number.isFinite(dist)) return null;
        return cogoPolar(o, az, dist, Number.isFinite(dh) ? dh : 0);
      };
      const showRes = () => {
        const p = getRes();
        $('#cp-out', body).innerHTML = p
          ? `E <b>${p.e.toFixed(3)}</b> · N <b>${p.n.toFixed(3)}</b>${p.h != null ? ` · H <b>${p.h.toFixed(3)}</b>` : ''}`
          : 'Enter valid numbers';
      };
      body.querySelectorAll('input,select').forEach((el) => el.addEventListener('input', showRes));
      body.querySelectorAll('select').forEach((el) => el.addEventListener('change', showRes));
      showRes();
      $('#cp-save', body).onclick = () => {
        const p = getRes();
        if (p) void saveDesignPoint($<HTMLInputElement>('#cp-name', body).value.trim(), p, crs, 'COGO Polar', false);
      };
      $('#cp-stake', body).onclick = () => {
        const p = getRes();
        if (p) void saveDesignPoint($<HTMLInputElement>('#cp-name', body).value.trim(), p, crs, 'COGO Polar', true);
      };
    } else if (tab === 'intersect') {
      body.innerHTML = `
        <div class="field"><label for="ci-mode">Intersection method</label>
          <select id="ci-mode">
            <option value="ll"${intMode === 'll' ? ' selected' : ''}>Line–Line (4 points)</option>
            <option value="dd"${intMode === 'dd' ? ' selected' : ''}>Trilateration · Dist–Dist (2 points + 2 distances)</option>
            <option value="aa"${intMode === 'aa' ? ' selected' : ''}>Forward · Azimuth–Azimuth (2 points + 2 azimuths)</option>
            <option value="resect"${intMode === 'resect' ? ' selected' : ''}>3-Point Resection · Pothenot (3 points + α, β)</option>
          </select>
        </div>
        <div id="ci-sub"></div>`;
      const modeSel = $<HTMLSelectElement>('#ci-mode', body);
      modeSel.onchange = () => {
        intMode = modeSel.value as IntersectMode;
        render();
      };
      const sub = $('#ci-sub', body);

      if (intMode === 'll') {
        if (pts.length < 4) {
          sub.innerHTML = '<p class="muted">Need at least 4 points to compute a line–line intersection.</p>';
          return;
        }
        sub.innerHTML = `
          <div class="field"><label for="ci-a">Line 1 — Point A</label><select id="ci-a">${opts}</select></div>
          <div class="field"><label for="ci-b">Line 1 — Point B</label><select id="ci-b">${opts}</select></div>
          <div class="field"><label for="ci-c">Line 2 — Point C</label><select id="ci-c">${opts}</select></div>
          <div class="field"><label for="ci-d">Line 2 — Point D</label><select id="ci-d">${opts}</select></div>
          <div class="field"><label for="ci-name">Intersection name</label><input id="ci-name" value="INT-1"></div>
          <div id="ci-out" class="card"></div>
          <div class="photo-btns" style="margin-top:8px">
            <button class="btn" id="ci-save">Save point</button>
            <button class="btn primary" id="ci-stake">Save &amp; Stake out</button>
          </div>`;
        $<HTMLSelectElement>('#ci-b', sub).selectedIndex = 1;
        $<HTMLSelectElement>('#ci-c', sub).selectedIndex = 2;
        $<HTMLSelectElement>('#ci-d', sub).selectedIndex = 3;
        const getRes = (): Point3 | null => {
          const p = (id: string) => pts[Number($<HTMLSelectElement>(id, sub).value)];
          const [a, b, c, d] = [p('#ci-a'), p('#ci-b'), p('#ci-c'), p('#ci-d')];
          const ix = cogoLineIntersection([a.e, a.n], [b.e, b.n], [c.e, c.n], [d.e, d.n]);
          return ix ? { e: ix[0], n: ix[1], h: null } : null;
        };
        const showRes = () => {
          const r = getRes();
          $('#ci-out', sub).innerHTML = r ? `E <b>${r.e.toFixed(3)}</b> · N <b>${r.n.toFixed(3)}</b>` : 'Lines are parallel';
        };
        sub.querySelectorAll('select').forEach((el) => el.addEventListener('change', showRes));
        showRes();
        $('#ci-save', sub).onclick = () => {
          const r = getRes();
          if (r) void saveDesignPoint($<HTMLInputElement>('#ci-name', sub).value.trim(), r, crs, 'COGO Line-Line', false);
        };
        $('#ci-stake', sub).onclick = () => {
          const r = getRes();
          if (r) void saveDesignPoint($<HTMLInputElement>('#ci-name', sub).value.trim(), r, crs, 'COGO Line-Line', true);
        };
      } else if (intMode === 'dd') {
        if (pts.length < 2) {
          sub.innerHTML = '<p class="muted">Need at least 2 known points for trilateration.</p>';
          return;
        }
        const defDist = Math.max(5, Math.round(Math.hypot(pts[1].e - pts[0].e, pts[1].n - pts[0].n) * 0.75 * 100) / 100);
        sub.innerHTML = `
          <div class="field"><label for="cd-a">Known point A</label><select id="cd-a">${opts}</select></div>
          <div class="field"><label for="cd-b">Known point B</label><select id="cd-b">${opts}</select></div>
          <div class="range">
            <div class="field"><label for="cd-ra">Distance rA (m)</label><input id="cd-ra" inputmode="decimal" value="${defDist}"></div>
            <div class="field"><label for="cd-rb">Distance rB (m)</label><input id="cd-rb" inputmode="decimal" value="${defDist}"></div>
          </div>
          <div class="field"><label for="cd-name">Point name</label><input id="cd-name" value="TRI-1"></div>
          <div id="cd-out" class="card"></div>
          <div class="photo-btns" style="margin-top:8px">
            <button class="btn" id="cd-save-l">Save Left</button>
            <button class="btn primary" id="cd-save-r">Save Right</button>
          </div>`;
        $<HTMLSelectElement>('#cd-b', sub).selectedIndex = 1;
        const getRes = () => {
          const a = pts[Number($<HTMLSelectElement>('#cd-a', sub).value)];
          const b = pts[Number($<HTMLSelectElement>('#cd-b', sub).value)];
          const ra = parseDec($<HTMLInputElement>('#cd-ra', sub).value);
          const rb = parseDec($<HTMLInputElement>('#cd-rb', sub).value);
          return cogoDistanceIntersection(a, ra, b, rb);
        };
        const showRes = () => {
          const r = getRes();
          if (!r) {
            $('#cd-out', sub).innerHTML = '<span class="warn">Circles do not intersect (check distances vs baseline).</span>';
            return;
          }
          $('#cd-out', sub).innerHTML = `<dl class="kv">
            <dt>Baseline AB</dt><dd>${r.baseline.toFixed(3)} m${r.tangent ? ' (tangent)' : ''}</dd>
            <dt>Left of A→B</dt><dd>E <b>${r.left.e.toFixed(3)}</b> · N <b>${r.left.n.toFixed(3)}</b></dd>
            <dt>Right of A→B</dt><dd>E <b>${r.right.e.toFixed(3)}</b> · N <b>${r.right.n.toFixed(3)}</b></dd>
          </dl>`;
        };
        sub.querySelectorAll('input,select').forEach((el) => el.addEventListener('input', showRes));
        sub.querySelectorAll('select').forEach((el) => el.addEventListener('change', showRes));
        showRes();
        $('#cd-save-l', sub).onclick = () => {
          const r = getRes();
          if (r) void saveDesignPoint($<HTMLInputElement>('#cd-name', sub).value.trim() || 'TRI-L', r.left, crs, 'COGO Trilateration (L)', false);
        };
        $('#cd-save-r', sub).onclick = () => {
          const r = getRes();
          if (r) void saveDesignPoint($<HTMLInputElement>('#cd-name', sub).value.trim() || 'TRI-R', r.right, crs, 'COGO Trilateration (R)', false);
        };
      } else if (intMode === 'aa') {
        if (pts.length < 2) {
          sub.innerHTML = '<p class="muted">Need at least 2 known stations for azimuth–azimuth intersection.</p>';
          return;
        }
        sub.innerHTML = `
          <div class="field"><label for="ca-a">Station A</label><select id="ca-a">${opts}</select></div>
          <div class="field"><label for="ca-b">Station B</label><select id="ca-b">${opts}</select></div>
          <div class="range">
            <div class="field"><label for="ca-aza">Azimuth A (°)</label><input id="ca-aza" inputmode="decimal" value="45"></div>
            <div class="field"><label for="ca-azb">Azimuth B (°)</label><input id="ca-azb" inputmode="decimal" value="315"></div>
          </div>
          <div class="field"><label for="ca-name">Point name</label><input id="ca-name" value="FWD-1"></div>
          <div id="ca-out" class="card"></div>
          <div class="photo-btns" style="margin-top:8px">
            <button class="btn" id="ca-save">Save point</button>
            <button class="btn primary" id="ca-stake">Save &amp; Stake out</button>
          </div>`;
        $<HTMLSelectElement>('#ca-b', sub).selectedIndex = 1;
        const getRes = () => {
          const a = pts[Number($<HTMLSelectElement>('#ca-a', sub).value)];
          const b = pts[Number($<HTMLSelectElement>('#ca-b', sub).value)];
          const azA = parseDec($<HTMLInputElement>('#ca-aza', sub).value);
          const azB = parseDec($<HTMLInputElement>('#ca-azb', sub).value);
          if (!Number.isFinite(azA) || !Number.isFinite(azB)) return null;
          return cogoBearingIntersection(a, azA, b, azB);
        };
        const showRes = () => {
          const r = getRes();
          if (!r) {
            $('#ca-out', sub).innerHTML = '<span class="warn">Rays are parallel.</span>';
            return;
          }
          $('#ca-out', sub).innerHTML = `<dl class="kv">
            <dt>Coordinates</dt><dd>E <b>${r.point.e.toFixed(3)}</b> · N <b>${r.point.n.toFixed(3)}</b></dd>
            <dt>Dist A / B</dt><dd>${r.distA.toFixed(3)} m / ${r.distB.toFixed(3)} m${r.forward ? '' : ' <span class="warn">(backward ray)</span>'}</dd>
          </dl>`;
        };
        sub.querySelectorAll('input,select').forEach((el) => el.addEventListener('input', showRes));
        sub.querySelectorAll('select').forEach((el) => el.addEventListener('change', showRes));
        showRes();
        $('#ca-save', sub).onclick = () => {
          const r = getRes();
          if (r) void saveDesignPoint($<HTMLInputElement>('#ca-name', sub).value.trim(), r.point, crs, 'COGO Forward Int', false);
        };
        $('#ca-stake', sub).onclick = () => {
          const r = getRes();
          if (r) void saveDesignPoint($<HTMLInputElement>('#ca-name', sub).value.trim(), r.point, crs, 'COGO Forward Int', true);
        };
      } else {
        if (pts.length < 3) {
          sub.innerHTML = '<p class="muted">Need at least 3 known points (A, B, C) for Pothenot resection.</p>';
          return;
        }
        sub.innerHTML = `
          <p class="muted">Clockwise horizontal angles measured from unknown station P: α = ∠APB, β = ∠BPC.</p>
          <div class="field"><label for="cr-a">Known point A</label><select id="cr-a">${opts}</select></div>
          <div class="field"><label for="cr-b">Known point B</label><select id="cr-b">${opts}</select></div>
          <div class="field"><label for="cr-c">Known point C</label><select id="cr-c">${opts}</select></div>
          <div class="range">
            <div class="field"><label for="cr-al">Angle α (A→B, °)</label><input id="cr-al" inputmode="decimal" value="45"></div>
            <div class="field"><label for="cr-be">Angle β (B→C, °)</label><input id="cr-be" inputmode="decimal" value="45"></div>
          </div>
          <div class="field"><label for="cr-name">Station name</label><input id="cr-name" value="STN-1"></div>
          <div id="cr-out" class="card"></div>
          <div class="photo-btns" style="margin-top:8px">
            <button class="btn" id="cr-save">Save station</button>
            <button class="btn primary" id="cr-stake">Save &amp; Stake out</button>
          </div>`;
        $<HTMLSelectElement>('#cr-b', sub).selectedIndex = 1;
        $<HTMLSelectElement>('#cr-c', sub).selectedIndex = 2;
        const getRes = () => {
          const a = pts[Number($<HTMLSelectElement>('#cr-a', sub).value)];
          const b = pts[Number($<HTMLSelectElement>('#cr-b', sub).value)];
          const c = pts[Number($<HTMLSelectElement>('#cr-c', sub).value)];
          const al = parseDec($<HTMLInputElement>('#cr-al', sub).value);
          const be = parseDec($<HTMLInputElement>('#cr-be', sub).value);
          if (!Number.isFinite(al) || !Number.isFinite(be)) return null;
          return cogoResection3Pt(a, b, c, al, be);
        };
        const showRes = () => {
          const r = getRes();
          if (!r) {
            $('#cr-out', sub).innerHTML = '<span class="warn">No valid solution (danger circle or inconsistent angles).</span>';
            return;
          }
          const warn = r.dangerRatio < 0.08 ? ' <span class="warn">(near danger circle!)</span>' : '';
          $('#cr-out', sub).innerHTML = `<dl class="kv">
            <dt>Station P</dt><dd>E <b>${r.point.e.toFixed(3)}</b> · N <b>${r.point.n.toFixed(3)}</b></dd>
            <dt>Geometry</dt><dd>sep/R ${(r.dangerRatio * 100).toFixed(1)}% · check ${r.residualDeg.toFixed(4)}°${warn}</dd>
          </dl>`;
        };
        sub.querySelectorAll('input,select').forEach((el) => el.addEventListener('input', showRes));
        sub.querySelectorAll('select').forEach((el) => el.addEventListener('change', showRes));
        showRes();
        $('#cr-save', sub).onclick = () => {
          const r = getRes();
          if (r) void saveDesignPoint($<HTMLInputElement>('#cr-name', sub).value.trim(), r.point, crs, 'COGO Pothenot 3pt', false);
        };
        $('#cr-stake', sub).onclick = () => {
          const r = getRes();
          if (r) void saveDesignPoint($<HTMLInputElement>('#cr-name', sub).value.trim(), r.point, crs, 'COGO Pothenot 3pt', true);
        };
      }
    } else if (tab === 'offset') {
      if (pts.length < 2) {
        body.innerHTML = '<p class="muted">Need at least 2 points to define a baseline.</p>';
        return;
      }
      body.innerHTML = `
        <div class="field"><label for="co-mode">Baseline operation</label>
          <select id="co-mode">
            <option value="single"${offMode === 'single' ? ' selected' : ''}>Single Station / Offset point</option>
            <option value="subdiv"${offMode === 'subdiv' ? ' selected' : ''}>Batch Subdivide (N equal parts or step m)</option>
          </select>
        </div>
        <div class="field"><label for="co-a">Baseline start A</label><select id="co-a">${opts}</select></div>
        <div class="field"><label for="co-b">Baseline end B</label><select id="co-b">${opts}</select></div>
        <div id="co-sub"></div>`;
      $<HTMLSelectElement>('#co-b', body).selectedIndex = 1;
      const modeSel = $<HTMLSelectElement>('#co-mode', body);
      modeSel.onchange = () => {
        offMode = modeSel.value as OffsetMode;
        render();
      };
      const sub = $('#co-sub', body);

      if (offMode === 'single') {
        sub.innerHTML = `
          <div class="range">
            <div class="field"><label for="co-st">Station along AB (m)</label><input id="co-st" inputmode="decimal" value="5"></div>
            <div class="field"><label for="co-off">Offset (+R / −L, m)</label><input id="co-off" inputmode="decimal" value="0"></div>
          </div>
          <div class="field"><label for="co-name">Point name</label><input id="co-name" value="STA-1"></div>
          <div id="co-out" class="card"></div>
          <div class="photo-btns" style="margin-top:8px">
            <button class="btn" id="co-save">Save point</button>
            <button class="btn primary" id="co-stake">Save &amp; Stake out</button>
          </div>`;
        const getRes = () => {
          const a = pts[Number($<HTMLSelectElement>('#co-a', body).value)];
          const b = pts[Number($<HTMLSelectElement>('#co-b', body).value)];
          const st = parseDec($<HTMLInputElement>('#co-st', sub).value);
          const off = parseDec($<HTMLInputElement>('#co-off', sub).value);
          if (!Number.isFinite(st) || !Number.isFinite(off)) return null;
          return cogoStationOffset(a, b, st, off);
        };
        const showRes = () => {
          const r = getRes();
          $('#co-out', sub).innerHTML = r
            ? `E <b>${r.e.toFixed(3)}</b> · N <b>${r.n.toFixed(3)}</b>${r.h != null ? ` · H <b>${r.h.toFixed(3)}</b>` : ''}`
            : 'Invalid baseline or values';
        };
        body.querySelectorAll('input,select').forEach((el) => el.addEventListener('input', showRes));
        body.querySelectorAll('select').forEach((el) => el.addEventListener('change', showRes));
        showRes();
        $('#co-save', sub).onclick = () => {
          const r = getRes();
          if (r) void saveDesignPoint($<HTMLInputElement>('#co-name', sub).value.trim(), r, crs, 'COGO Station/Offset', false);
        };
        $('#co-stake', sub).onclick = () => {
          const r = getRes();
          if (r) void saveDesignPoint($<HTMLInputElement>('#co-name', sub).value.trim(), r, crs, 'COGO Station/Offset', true);
        };
      } else {
        sub.innerHTML = `
          <div class="range">
            <div class="field"><label for="csb-by">Divide by</label>
              <select id="csb-by"><option value="parts">Equal parts (N)</option><option value="step">Fixed interval (m)</option></select>
            </div>
            <div class="field"><label for="csb-val">Value (N or m)</label><input id="csb-val" inputmode="decimal" value="4"></div>
          </div>
          <div class="range">
            <div class="field"><label for="csb-off">Offset (+R / −L, m)</label><input id="csb-off" inputmode="decimal" value="0"></div>
            <div class="field"><label for="csb-pre">Name prefix</label><input id="csb-pre" value="SUB-"></div>
          </div>
          <div id="csb-out" class="card"></div>
          <button class="btn primary wide" id="csb-save" style="margin-top:8px">${icon('check')} Save all points to Design</button>`;
        const getList = (): { name: string; pt: Point3 }[] => {
          const a = pts[Number($<HTMLSelectElement>('#co-a', body).value)];
          const b = pts[Number($<HTMLSelectElement>('#co-b', body).value)];
          const by = $<HTMLSelectElement>('#csb-by', sub).value;
          const val = parseDec($<HTMLInputElement>('#csb-val', sub).value);
          const off = parseDec($<HTMLInputElement>('#csb-off', sub).value) || 0;
          const pre = $<HTMLInputElement>('#csb-pre', sub).value.trim() || 'SUB-';
          if (by === 'parts') {
            const n = Math.min(200, Math.floor(val));
            if (!(n >= 2)) return [];
            const len = Math.hypot(b.e - a.e, b.n - a.n);
            if (Math.abs(off) < 1e-9) {
              return cogoSubdivide(a, b, n).map((pt, i) => ({ name: `${pre}${i + 1}`, pt }));
            }
            const out: { name: string; pt: Point3 }[] = [];
            for (let i = 1; i < n; i++) {
              const p = cogoStationOffset(a, b, (len * i) / n, off);
              if (p) out.push({ name: `${pre}${i}`, pt: p });
            }
            return out;
          }
          if (!(val > 0)) return [];
          return cogoSubdivideByInterval(a, b, val, off, false).map((s, i) => ({ name: `${pre}${i + 1}`, pt: s.point }));
        };
        const showRes = () => {
          const a = pts[Number($<HTMLSelectElement>('#co-a', body).value)];
          const b = pts[Number($<HTMLSelectElement>('#co-b', body).value)];
          const len = Math.hypot(b.e - a.e, b.n - a.n);
          const list = getList();
          $('#csb-out', sub).innerHTML = list.length
            ? `Baseline <b>${len.toFixed(3)} m</b> · Generates <b>${list.length}</b> point${list.length > 1 ? 's' : ''}<br><small class="muted">First: ${esc(list[0].name)} (${list[0].pt.e.toFixed(2)}, ${list[0].pt.n.toFixed(2)})</small>`
            : `Baseline ${len.toFixed(3)} m · Enter N ≥ 2 or step < baseline.`;
        };
        body.querySelectorAll('input,select').forEach((el) => el.addEventListener('input', showRes));
        body.querySelectorAll('select').forEach((el) => el.addEventListener('change', showRes));
        showRes();
        $('#csb-save', sub).onclick = () => {
          const list = getList();
          if (!list.length) return toast('No points to generate');
          void saveDesignPoints(list, crs, 'COGO Subdivide', false);
        };
      }
    } else if (tab === 'traverse') {
      if (!pts.length) {
        body.innerHTML = '<p class="muted">Need at least 1 starting point in the project.</p>';
        return;
      }
      body.innerHTML = `
        <div class="field"><label for="ct-start">Start station</label><select id="ct-start">${opts}</select></div>
        <div class="range">
          <div class="field"><label for="ct-close">Closure</label>
            <select id="ct-close">
              <option value="loop"${travCloseMode === 'loop' ? ' selected' : ''}>Closed loop (to start)</option>
              <option value="point"${travCloseMode === 'point' ? ' selected' : ''}>Close to known point</option>
              <option value="open"${travCloseMode === 'open' ? ' selected' : ''}>Open (unadjusted)</option>
            </select>
          </div>
          <div class="field" id="ct-end-wrap" ${travCloseMode === 'point' ? '' : 'hidden'}><label for="ct-end">Closing point</label><select id="ct-end">${opts}</select></div>
        </div>
        <h3>Legs (Azimuth ° · Dist m · ΔH m)</h3>
        <div id="ct-legs"></div>
        <div class="photo-btns" style="margin:8px 0">
          <button class="btn" id="ct-add-leg">${icon('plus')} Add leg</button>
          <button class="btn" id="ct-del-leg"${travLegs.length <= 1 ? ' disabled' : ''}>Remove last</button>
        </div>
        <div id="ct-out" class="card"></div>
        <button class="btn primary wide" id="ct-save" style="margin-top:8px">${icon('check')} Save adjusted stations to Design</button>`;

      const sStart = $<HTMLSelectElement>('#ct-start', body);
      const sEnd = $<HTMLSelectElement>('#ct-end', body);
      const sClose = $<HTMLSelectElement>('#ct-close', body);
      sStart.selectedIndex = Math.min(travStartIdx, pts.length - 1);
      sEnd.selectedIndex = Math.min(travCloseIdx, pts.length - 1);

      const legsWrap = $('#ct-legs', body);
      legsWrap.innerHTML = travLegs
        .map(
          (l, i) => `<div class="trav-row" data-leg="${i}">
            <input class="tr-lbl" value="${esc(l.label)}" aria-label="Station ${i + 1}">
            <input class="tr-az" inputmode="decimal" value="${l.azimuthDeg}" placeholder="Az°">
            <input class="tr-d" inputmode="decimal" value="${l.distance}" placeholder="Dist m">
            <input class="tr-dh" inputmode="decimal" value="${l.dH ?? 0}" placeholder="ΔH">
          </div>`,
        )
        .join('');

      const readLegs = () => {
        legsWrap.querySelectorAll<HTMLElement>('[data-leg]').forEach((row) => {
          const i = Number(row.dataset.leg);
          const lbl = $<HTMLInputElement>('.tr-lbl', row).value.trim() || `T${i + 1}`;
          const az = parseDec($<HTMLInputElement>('.tr-az', row).value);
          const d = parseDec($<HTMLInputElement>('.tr-d', row).value);
          const dh = parseDec($<HTMLInputElement>('.tr-dh', row).value);
          travLegs[i] = {
            label: lbl,
            azimuthDeg: Number.isFinite(az) ? az : 0,
            distance: Number.isFinite(d) ? d : 0,
            dH: Number.isFinite(dh) ? dh : 0,
          };
        });
      };

      const computeNow = () => {
        readLegs();
        travStartIdx = Number(sStart.value);
        travCloseIdx = Number(sEnd.value);
        travCloseMode = sClose.value as 'open' | 'loop' | 'point';
        const start = pts[travStartIdx];
        const target = travCloseMode === 'loop' ? start : travCloseMode === 'point' ? pts[travCloseIdx] : null;
        return computeTraverse(start, travLegs, target);
      };

      const showRes = () => {
        const res = computeNow();
        const prec =
          res.precisionDenom == null
            ? '—'
            : !Number.isFinite(res.precisionDenom)
              ? 'Exact (0 mm)'
              : `1 : ${Math.round(res.precisionDenom).toLocaleString()}`;
        const rowsHtml = res.stations
          .slice(1)
          .map(
            (s) =>
              `<tr><td><b>${esc(s.label)}</b></td><td class="num">${s.adjusted.e.toFixed(3)}</td><td class="num">${s.adjusted.n.toFixed(3)}</td><td class="num">${s.adjusted.h != null ? s.adjusted.h.toFixed(3) : '—'}</td></tr>`,
          )
          .join('');
        $('#ct-out', body).innerHTML = `<dl class="kv">
          <dt>Total length</dt><dd><b>${res.totalLength.toFixed(3)} m</b> (${travLegs.length} legs)</dd>
          ${
            res.closed
              ? `<dt>Misclosure</dt><dd>fE ${res.misclosureE!.toFixed(3)} · fN ${res.misclosureN!.toFixed(3)} · <b>fL ${res.linearMisclosure!.toFixed(3)} m</b></dd>
                 <dt>Precision</dt><dd><b>${prec}</b>${res.misclosureH != null ? ` · fH ${res.misclosureH.toFixed(3)} m` : ''}</dd>`
              : '<dt>Mode</dt><dd>Open traverse (no Bowditch adjustment)</dd>'
          }
        </dl>
        <div class="pt-wrap"><table class="pts"><thead><tr><th>Stn</th><th style="text-align:right">E adj</th><th style="text-align:right">N adj</th><th style="text-align:right">H</th></tr></thead><tbody>${rowsHtml}</tbody></table></div>`;
      };

      sClose.onchange = () => {
        travCloseMode = sClose.value as 'open' | 'loop' | 'point';
        $('#ct-end-wrap', body).hidden = travCloseMode !== 'point';
        showRes();
      };
      sStart.onchange = sEnd.onchange = showRes;
      legsWrap.querySelectorAll('input').forEach((el) => el.addEventListener('input', showRes));
      $('#ct-add-leg', body).onclick = () => {
        readLegs();
        travLegs.push({ label: `T${travLegs.length + 1}`, azimuthDeg: 0, distance: 10, dH: 0 });
        render();
      };
      $('#ct-del-leg', body).onclick = () => {
        readLegs();
        if (travLegs.length > 1) travLegs.pop();
        render();
      };
      $('#ct-save', body).onclick = () => {
        const res = computeNow();
        const toSave = res.stations
          .slice(1, travCloseMode === 'loop' ? -1 : undefined)
          .map((s) => ({ name: s.label, pt: s.adjusted }));
        const finalSave = toSave.length ? toSave : res.stations.slice(1).map((s) => ({ name: s.label, pt: s.adjusted }));
        void saveDesignPoints(finalSave, crs, res.closed ? 'COGO Traverse (Bowditch)' : 'COGO Traverse (Open)', false);
      };
      showRes();
    } else if (tab === 'area') {
      if (pts.length < 3) {
        body.innerHTML = '<p class="muted">Need at least 3 points in the project to compute a polygon area.</p>';
        return;
      }
      areaSelected = areaSelected.filter((i) => i >= 0 && i < pts.length);
      const layers = [...new Set(pts.map((p) => p.layerName))];
      body.innerHTML = `
        <div class="field"><label for="car-name">Polygon / Centroid name</label><input id="car-name" value="AREA-1"></div>
        <div class="photo-btns" style="margin-bottom:8px">
          ${layers.map((ln) => `<button class="btn" data-pick-layer="${esc(ln)}">All ${esc(ln)}</button>`).join('')}
          <button class="btn" id="car-clear">Clear</button>
        </div>
        <div id="car-out" class="card"></div>
        <div class="photo-btns" style="margin:8px 0">
          <button class="btn" id="car-save-c">Save Centroid</button>
          <button class="btn primary" id="car-save-p">Save Polygon</button>
        </div>
        <h3>Select vertices in perimeter order (${areaSelected.length} selected)</h3>
        <ul class="list toggles" id="car-list">${pts
          .map((p, i) => {
            const ord = areaSelected.indexOf(i);
            return `<li><label><input type="checkbox" data-ap="${i}" ${ord >= 0 ? 'checked' : ''}>
              <span>${ord >= 0 ? `<b>#${ord + 1}</b> ` : ''}${esc(p.label)}</span>
              <small>${p.e.toFixed(1)}, ${p.n.toFixed(1)}</small></label></li>`;
          })
          .join('')}</ul>`;

      const selectedPts = () => areaSelected.map((i) => pts[i]);
      const m = cogoPolygonMetrics(selectedPts());
      $('#car-out', body).innerHTML = m
        ? `<dl class="kv">
            <dt>Area</dt><dd><b>${m.areaM2.toFixed(2)} m²</b> (${m.areaHa.toFixed(4)} ha)</dd>
            <dt>Perimeter</dt><dd><b>${m.perimeterM.toFixed(3)} m</b> (${areaSelected.length} vertices)</dd>
            <dt>Centroid</dt><dd>E ${m.centroid.e.toFixed(3)} · N ${m.centroid.n.toFixed(3)}${m.centroid.h != null ? ` · H ${m.centroid.h.toFixed(2)}` : ''}</dd>
          </dl>`
        : '<span class="muted">Select at least 3 non-collinear points in order.</span>';

      body.querySelectorAll<HTMLInputElement>('[data-ap]').forEach((cb) => {
        cb.onchange = () => {
          const idx = Number(cb.dataset.ap);
          if (cb.checked) {
            if (!areaSelected.includes(idx)) areaSelected.push(idx);
          } else {
            areaSelected = areaSelected.filter((x) => x !== idx);
          }
          render();
        };
      });
      body.querySelectorAll<HTMLElement>('[data-pick-layer]').forEach((b) => {
        b.onclick = () => {
          const ln = b.dataset.pickLayer!;
          areaSelected = pts.map((p, i) => (p.layerName === ln ? i : -1)).filter((i) => i >= 0);
          render();
        };
      });
      $('#car-clear', body).onclick = () => {
        areaSelected = [];
        render();
      };
      $('#car-save-c', body).onclick = () => {
        if (!m) return toast('Select at least 3 points');
        const nm = $<HTMLInputElement>('#car-name', body).value.trim() || 'CENTROID';
        void saveDesignPoint(`${nm}-C`, m.centroid, crs, 'COGO Centroid', false);
      };
      $('#car-save-p', body).onclick = () => {
        if (!m) return toast('Select at least 3 points');
        const nm = $<HTMLInputElement>('#car-name', body).value.trim() || 'AREA-1';
        void saveCogoPolygon(nm, selectedPts(), m.areaM2, m.perimeterM, crs);
      };
    } else if (tab === 'stake') {
      const c = map.getCenter();
      const def = fromWgs84(crs, c.lng, c.lat);
      body.innerHTML = `
        <p class="muted">Enter target coordinates in ${esc(crsInfo?.name ?? `EPSG:${crs}`)} to stake out directly.</p>
        <div class="field"><label for="cs-name">Point name</label><input id="cs-name" value="STK-1"></div>
        <div class="field"><label for="cs-e">Easting (m)</label><input id="cs-e" inputmode="decimal" value="${def.x.toFixed(3)}"></div>
        <div class="field"><label for="cs-n">Northing (m)</label><input id="cs-n" inputmode="decimal" value="${def.y.toFixed(3)}"></div>
        <div class="field"><label for="cs-h">Elevation (m, optional)</label><input id="cs-h" inputmode="decimal" value=""></div>
        <button class="btn primary wide" id="cs-go">${icon('locate')} Save &amp; Stake out</button>`;
      $('#cs-go', body).onclick = () => {
        const e = parseDec($<HTMLInputElement>('#cs-e', body).value);
        const n = parseDec($<HTMLInputElement>('#cs-n', body).value);
        const hStr = $<HTMLInputElement>('#cs-h', body).value.trim();
        const h = hStr ? parseDec(hStr) : null;
        if (!Number.isFinite(e) || !Number.isFinite(n)) return toast('Enter valid Easting and Northing');
        void saveDesignPoint(
          $<HTMLInputElement>('#cs-name', body).value.trim() || 'STK-1',
          { e, n, h: h != null && Number.isFinite(h) ? h : null },
          crs,
          'Typed coordinates',
          true,
        );
      };
    } else {
      const obs = collectObservations(crs);
      const qr = computeQualityReport(obs);
      const solList = Object.entries(qr.bySolution)
        .map(([k, v]) => `${k.toUpperCase()}: ${v}`)
        .join(' · ');
      body.innerHTML = `
        <dl class="kv">
          <dt>Observations</dt><dd><b>${qr.total}</b> (${esc(solList || 'none')})</dd>
          <dt>σH mean / max</dt><dd>${qr.meanSigmaH != null ? `${(qr.meanSigmaH * 100).toFixed(1)} cm / ${(qr.maxSigmaH! * 100).toFixed(1)} cm` : '—'}</dd>
          <dt>σV mean / max</dt><dd>${qr.meanSigmaV != null ? `${(qr.meanSigmaV * 100).toFixed(1)} cm / ${(qr.maxSigmaV! * 100).toFixed(1)} cm` : '—'}</dd>
          <dt>PDOP mean</dt><dd>${qr.meanPdop != null ? qr.meanPdop.toFixed(2) : '—'}</dd>
          <dt>Total epochs</dt><dd>${qr.totalEpochs}</dd>
          <dt>Antennas</dt><dd>${esc(qr.antennas.join(', ') || '—')}</dd>
          <dt>Corrections</dt><dd>${esc(qr.casters.join(', ') || '—')}</dd>
        </dl>
        <h3>Repeated / Check points (${qr.repeated.length})</h3>
        ${
          qr.repeated.length
            ? `<div class="pt-wrap"><table class="pts"><thead><tr><th>Point</th><th>Obs</th><th style="text-align:right">RMS H</th><th style="text-align:right">RMS V</th></tr></thead><tbody>${qr.repeated
                .map(
                  (r) => `<tr><td><b>${esc(r.name)}</b></td><td>${r.count}</td><td class="num">${(r.rmsH * 100).toFixed(1)} cm</td><td class="num">${r.rmsV != null ? `${(r.rmsV * 100).toFixed(1)} cm` : '—'}</td></tr>`,
                )
                .join('')}</tbody></table></div>`
            : '<p class="muted">No repeated point names found.</p>'
        }
        <button class="btn primary wide" id="qr-export" style="margin-top:12px">${icon('check')} Export quality report (.txt)</button>`;
      $('#qr-export', body).onclick = async () => {
        const lines = [
          `RETROFIELD GNSS Quality Report — ${current!.title}`,
          `Date: ${new Date().toISOString()}`,
          `CRS: ${crsInfo?.name ?? `EPSG:${crs}`}`,
          `Total observations: ${qr.total} (${solList})`,
          `Sigma H mean/max: ${qr.meanSigmaH != null ? `${qr.meanSigmaH.toFixed(4)} / ${qr.maxSigmaH!.toFixed(4)} m` : 'n/a'}`,
          `Sigma V mean/max: ${qr.meanSigmaV != null ? `${qr.meanSigmaV.toFixed(4)} / ${qr.maxSigmaV!.toFixed(4)} m` : 'n/a'}`,
          `Mean PDOP: ${qr.meanPdop != null ? qr.meanPdop.toFixed(2) : 'n/a'}`,
          `Total epochs: ${qr.totalEpochs}`,
          `Antennas: ${qr.antennas.join(', ') || 'n/a'}`,
          `Corrections: ${qr.casters.join(', ') || 'n/a'}`,
          '',
          'Repeated points:',
          ...qr.repeated.map((r) => `  ${r.name}: n=${r.count}, RMS_H=${r.rmsH.toFixed(4)}m, RMS_V=${r.rmsV != null ? `${r.rmsV.toFixed(4)}m` : 'n/a'}`),
        ];
        const safe = current!.title.replace(/[^\p{L}\p{N}_. -]/gu, '_').trim() || 'retrofield';
        await shareFiles([new File([lines.join('\n') + '\n'], `${safe}-quality.txt`, { type: 'text/plain' })]);
      };
    }
  };

  sheet.querySelectorAll<HTMLElement>('[data-ctab]').forEach((b) => {
    b.onclick = () => {
      tab = b.dataset.ctab as CogoTab;
      render();
    };
  });
  render();
}
