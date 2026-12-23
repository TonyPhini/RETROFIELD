import { attrToJs, type Layer } from '../rgis';
import { addLayer as addProjectLayer, TOPO, TOPO_LAYERS } from '../newproject';
import { crsSystem, fromWgs84, toWgs84 } from '../geodesy';
import { applyLocalization, localize, type Localization } from '../topo';

import { currentCrs } from './coords';
import { esc, icon } from './dom';
import { coordRole, featureTitle, persist } from './form';
import { renderProject } from './layers';
import { layerByName } from './links';
import { map } from './map';
import { closeSheet, openSheet } from './sheet';
import { activeMap, current, findLayer, mode } from './state';
import { attrOf, mm, setAttr } from './survey';

// --- localizzazione (calibrazione del sito) -------------------------------------------

type Feature = Layer['dataset']['features'][number];

interface ControlPoint {
  f: Feature;
  name: string;
  /// Posizione misurata col GNSS nel sistema del progetto (quota se c'è).
  measured: [number, number, number | null] | null;
  known: [number, number, number | null] | null;
  use: boolean;
}

const localizationKey = () => `rf.localization.off.${current?.key ?? ''}`;

function localizationOff(): boolean {
  try {
    return localStorage.getItem(localizationKey()) === '1';
  } catch {
    return false;
  }
}

/// I punti d'appoggio del layer «Control points» (null senza layer o senza sistema metrico).
function controlPoints(): { layer: Layer; code: number; points: ControlPoint[] } | null {
  const layer = layerByName(TOPO.control);
  const code = currentCrs();
  if (!layer || code == null || crsSystem(code)?.geographic) return null;
  const hi = layer.dataset.fields.findIndex((x) => coordRole(x) === 'elevation');
  const num = (f: Feature, name: string) => {
    const v = attrOf(layer, f, name);
    return typeof v === 'number' ? v : null;
  };
  const points = layer.dataset.features.map((f): ControlPoint => {
    const g = (f.geometry as { Point?: { x: number; y: number } } | undefined)?.Point;
    const h = hi >= 0 ? attrToJs(f.attrs[hi]) : null;
    const c = g ? fromWgs84(code, g.x, g.y) : null;
    const [ke, kn] = [num(f, 'known_e'), num(f, 'known_n')];
    // Punto importato e non ancora misurato: la geometria è ancora sulle coordinate note.
    const unmeasured = c && ke != null && kn != null && Math.hypot(c.x - ke, c.y - kn) < 0.002;
    return {
      f,
      name: String(attrOf(layer, f, 'name') ?? '') || featureTitle(layer, f),
      measured: c && !unmeasured ? [c.x, c.y, typeof h === 'number' ? h : null] : null,
      known: ke != null && kn != null ? [ke, kn, num(f, 'known_h')] : null,
      use: attrOf(layer, f, 'use') !== false,
    };
  });
  return { layer, code, points };
}

const usablePoints = (cp: { points: ControlPoint[] }) => cp.points.filter((p) => p.use && p.measured && p.known);

/// La localizzazione attiva del progetto, calcolata dai punti d'appoggio (null se spenta o
/// senza punti utilizzabili).
export function siteLocalization(): Localization | null {
  if (!current || localizationOff()) return null;
  const cp = controlPoints();
  return cp ? localize(usablePoints(cp).map((p) => ({ from: p.measured!, to: p.known! }))) : null;
}

/// Si sta misurando un punto d'appoggio, o si torna su uno già misurato: la sua geometria è
/// nelle coordinate misurate. Uno importato e non ancora misurato sta invece sulle coordinate
/// note, e ci si arriva con la posizione localizzata.
function onMeasuredControl(): boolean {
  if (mode.kind !== 'draw' && mode.kind !== 'stake') return false;
  if (findLayer(mode.layerId)?.name !== TOPO.control) return false;
  if (mode.kind === 'draw') return true;
  const fid = mode.fid;
  return !!controlPoints()?.points.find((p) => p.f.id === fid)?.measured;
}

/// Posizione misurata (GNSS) → sistema dei punti noti. I punti d'appoggio stessi restano
/// misurati, altrimenti la localizzazione si correggerebbe da sola. Ogni posizione che si
/// confronta con i punti del progetto (salvarla, picchettare, mostrarla sulla mappa) passa di qui.
export function localizeMeasured(lon: number, lat: number, h: number | null): [number, number, number | null] {
  if (onMeasuredControl()) return [lon, lat, h];
  const L = siteLocalization();
  const code = currentCrs();
  if (!L || code == null) return [lon, lat, h];
  const g = fromWgs84(code, lon, lat);
  const [e, n, hh] = applyLocalization(L, g.x, g.y, h);
  const w = toWgs84(code, e, n);
  return [w.x, w.y, hh == null ? null : Math.round(hh * 1000) / 1000];
}

/// Dove cade sulla mappa una posizione misurata.
export function onMap(lngLat: [number, number]): [number, number] {
  const [lon, lat] = localizeMeasured(lngLat[0], lngLat[1], null);
  return [lon, lat];
}

/// Scheda della localizzazione: parametri, scarti per punto, punti da usare o escludere.
export async function showLocalization() {
  if (!current) return;
  const code = currentCrs();
  const metric = code != null && !crsSystem(code)?.geographic;
  const cp = metric ? controlPoints() : null;
  const usable = cp ? usablePoints(cp) : [];
  const L = localize(usable.map((p) => ({ from: p.measured!, to: p.known! })));
  // Gli scarti vanno anche nel layer, per vederli in tabella e in RustGIS. Si salva (e conta
  // come modifica da sincronizzare) solo se sono cambiati: aprire la scheda non modifica nulla.
  if (cp) {
    const before = JSON.stringify(cp.points.map((p) => p.f.attrs));
    let k = 0;
    for (const p of cp.points) {
      const r = L && usable.includes(p) ? L.residuals[k++] : null;
      setAttr(cp.layer, p.f.attrs, 'res_e', r ? mm(r.de) : null);
      setAttr(cp.layer, p.f.attrs, 'res_n', r ? mm(r.dn) : null);
      setAttr(cp.layer, p.f.attrs, 'res_h', r?.dh != null ? mm(r.dh) : null);
    }
    if (JSON.stringify(cp.points.map((p) => p.f.attrs)) !== before) await persist();
  }
  const off = localizationOff();
  const cmf = (v: number) => `${(v * 100).toFixed(1)} cm`;
  const params = L
    ? `<ul class="list">
        <li><span>Model</span><small>${L.model === 'similarity' ? 'Rotation, scale and shift' : L.model === 'rigid' ? 'Rotation and shift (scale 1)' : 'Shift only'} · ${usable.length} point${usable.length > 1 ? 's' : ''}</small></li>
        <li><span>Rotation</span><small>${((L.theta * 180) / Math.PI).toFixed(5)}° (${((L.theta * 200) / Math.PI).toFixed(5)} gon)</small></li>
        <li><span>Scale</span><small>${((L.scale - 1) * 1e6).toFixed(1)} ppm</small></li>
        <li><span>Shift at the centre</span><small>E ${(L.e1 - L.e0).toFixed(3)} m · N ${(L.n1 - L.n0).toFixed(3)} m</small></li>
        <li><span>Elevation</span><small>${L.vertical === 'none' ? 'not corrected (no known elevations)' : `${L.c0 >= 0 ? '+' : ''}${L.c0.toFixed(3)} m${L.vertical === 'plane' || L.vertical === 'line' ? ` · slope E ${(L.c1 * 1000).toFixed(2)} mm/m, N ${(L.c2 * 1000).toFixed(2)} mm/m` : ''}`}</small></li>
        <li><span>RMS</span><small>${L.rmsH || L.rmsV ? `horizontal ${cmf(L.rmsH)}${L.vertical !== 'none' ? ` · vertical ${cmf(L.rmsV)}` : ''}` : 'no check: add more points'}</small></li>
      </ul>`
    : '';
  let k = 0;
  const rows = (cp?.points ?? [])
    .map((p) => {
      const r = L && usable.includes(p) ? L.residuals[k++] : null;
      const big = r && Math.hypot(r.de, r.dn) > 0.05;
      const info = !p.measured
        ? 'not measured yet'
        : !p.known
          ? 'type the known coordinates in the record'
          : r
            ? `ΔE ${cmf(r.de)} · ΔN ${cmf(r.dn)}${r.dh != null ? ` · ΔH ${cmf(r.dh)}` : ''}`
            : 'excluded';
      return `<li><label><input type="checkbox" data-use="${p.f.id}" ${p.use ? 'checked' : ''} ${p.measured && p.known ? '' : 'disabled'}>
        <span>${esc(p.name)}</span><small class="${big ? 'warn' : ''}">${esc(info)}</small></label></li>`;
    })
    .join('');
  const sheet = openSheet(`
    <div class="sheet-head"><div><div class="eyebrow">Site calibration</div><h2>Localization</h2></div>
      <button class="icon-btn" data-close>${icon('x')}</button></div>
    ${!metric
      ? '<p class="warn">Choose a metric CRS for the project first (Layers → CRS).</p>'
      : !cp
        ? `<p class="muted">Measure some points of known coordinates (benchmarks, IGM or cadastral points, site grid) and RETROFIELD computes the transformation that brings the GNSS onto them, with the residual of every point.</p>
           <button class="btn wide primary" id="lc-add">${icon('plus')} Add the «Control points» layer</button>`
        : `<p class="muted">Measure each known point with the GNSS in «Control points» (they are never localized), then open its record and type the known easting, northing and elevation. One point: shift; two: rotation and shift; three or more: also scale and an inclined plane for the elevation.</p>
           <ul class="list toggles"><li><label><input type="checkbox" id="lc-on" ${off ? '' : 'checked'}><span>Apply to the points measured from now on</span></label></li></ul>
           ${params}
           <h3 class="group">Control points</h3>
           ${rows ? `<ul class="list toggles">${rows}</ul>` : '<p class="muted">No control points yet.</p>'}
           ${L && L.residuals.some((r) => Math.hypot(r.de, r.dn) > 0.05) ? '<p class="warn">A residual is over 5 cm: check that point (wrong coordinates or wrong target), or exclude it.</p>' : ''}
           ${L?.vertical === 'line' ? '<p class="warn">The points with a known elevation are almost in a line: elevations are corrected along it, not to its sides. Add a point well off the line.</p>' : ''}
           ${L && Math.abs(L.scale - 1) > 1e-3 ? `<p class="warn">The scale is off by ${((L.scale - 1) * 1e6).toFixed(0)} ppm: usually it is within a few hundred. Check the known coordinates (easting and northing swapped? another CRS?) before measuring.</p>` : ''}
           <p class="muted">Points measured before are not moved. Residuals are also saved in the layer.</p>`}`);
  sheet.querySelector<HTMLElement>('[data-close]')!.onclick = closeSheet;
  document.getElementById('lc-add')?.addEventListener('click', async () => {
    const c = map.getCenter();
    addProjectLayer(activeMap(), TOPO_LAYERS.find((s) => s.name === TOPO.control)!, [c.lng, c.lat]);
    await persist();
    await renderProject(false);
    showLocalization();
  });
  document.getElementById('lc-on')?.addEventListener('change', (e) => {
    try {
      if ((e.target as HTMLInputElement).checked) localStorage.removeItem(localizationKey());
      else localStorage.setItem(localizationKey(), '1');
    } catch {
      /* senza memoria del browser resta com'è */
    }
    showLocalization();
  });
  sheet.querySelectorAll<HTMLInputElement>('[data-use]').forEach((cb) => {
    cb.onchange = async () => {
      if (!cp) return;
      const f = cp.layer.dataset.features.find((x) => x.id === Number(cb.dataset.use));
      if (f) setAttr(cp.layer, f.attrs, 'use', cb.checked);
      await persist();
      showLocalization();
    };
  });
}
