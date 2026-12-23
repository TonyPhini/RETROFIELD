// Convertitore di coordinate Multi-CRS 1-bit e calcolatore di fattori geodetici puntuali
// (Project CRS, WGS84 DD/DMS, RDN2008, Gauss-Boaga 3003/3004, MGRS NATO, Catasto Cassini-Soldner,
//  convergenza al meridiano γ, fattore di scala k, fattore combinato CSF ppm, geoide e deriva ITRF→ETRF2000).

import { CATASTO_ORIGINS, CATASTO_READY, cassiniToWgs84, nearestCatastoOrigin } from '../catasto';
import {
  convertPointAllSystems,
  mgrsToWgs84,
  parseLatLonString,
  type MultiCrsSnapshot,
} from '../crs_tools';
import { crsSystem, fromWgs84, projectCrs, toWgs84 } from '../geodesy';
import { addLayer as addProjectLayer, DESIGN_LAYER, TOPO } from '../newproject';
import { nextFeatureId, type Attr, type Layer } from '../rgis';

import { $, esc, icon } from './dom';
import { persist } from './form';
import { renderProject } from './layers';
import { layerByName } from './links';
import { map } from './map';
import { closeSheet, openSheet, toast } from './sheet';
import { startStake } from './stake';
import { activeMap, current, gps, gpsFresh } from './state';
import { setAttr } from './survey';

type InputKind = 'project' | 'wgs84' | 'mgrs' | 'gb3003' | 'gb3004' | 'catasto';

export interface ConverterInit {
  lon?: number;
  lat?: number;
  h?: number | null;
  label?: string;
}

function parseLocaleNum(raw: string): number {
  const s = raw.trim().replace(/\s/g, '');
  const normalized = /,\d+$/.test(s) ? s.replace(/\./g, '').replace(',', '.') : s.replace(/,/g, '');
  return Number(normalized);
}

function formatCopyText(snap: MultiCrsSnapshot, label?: string): string {
  const f = snap.factors;
  const lines = [
    `RETROFIELD Coordinate Summary${label ? ` — ${label}` : ''}`,
    `WGS84: ${snap.lat.toFixed(7)}, ${snap.lon.toFixed(7)} (${snap.dmsLat} · ${snap.dmsLon})`,
    ...(snap.h != null ? [`Elevation (H): ${snap.h.toFixed(3)} m`] : []),
    ...(snap.project ? [`Project (${snap.project.label} EPSG:${snap.project.code}): E ${snap.project.e.toFixed(3)} · N ${snap.project.n.toFixed(3)}`] : []),
    `RDN2008 (${snap.rdn2008.label} EPSG:${snap.rdn2008.code}): E ${snap.rdn2008.e.toFixed(3)} · N ${snap.rdn2008.n.toFixed(3)}`,
    `Gauss-Boaga (${snap.gaussBoaga.label} EPSG:${snap.gaussBoaga.code}): E ${snap.gaussBoaga.e.toFixed(3)} · N ${snap.gaussBoaga.n.toFixed(3)}${snap.gaussBoaga.region ? ` [${snap.gaussBoaga.region}]` : ''}`,
    ...(snap.mgrs ? [`MGRS (NATO): ${snap.mgrs}`] : []),
    ...(CATASTO_READY ? [`Catasto (${snap.catasto.originId} ${snap.catasto.originName}): X(N) ${snap.catasto.xNord.toFixed(3)} · Y(E) ${snap.catasto.yEst.toFixed(3)}`] : []),
    `Geoid: ${f.geoidN != null ? `N = ${f.geoidN.toFixed(3)} m (${f.geoidName})` : 'n/a'}`,
    `Convergence γ: ${f.convergenceDeg.toFixed(4)}° (${f.convergenceGon.toFixed(4)} gon)`,
    `Scale k: ${f.gridScaleFactor.toFixed(7)} · Combined CSF: ${f.combinedFactor.toFixed(7)} (${f.combinedPpm >= 0 ? '+' : ''}${f.combinedPpm.toFixed(1)} ppm)`,
    `ITRF2020→ETRF2000 (${f.epochYear.toFixed(2)}): ΔE ${(f.epochShiftE * 100).toFixed(1)} cm · ΔN ${(f.epochShiftN * 100).toFixed(1)} cm`,
  ];
  return lines.join('\n');
}

export function showCrsConverter(init?: ConverterInit) {
  const c = map.getCenter();
  let lon = init?.lon ?? (gpsFresh() && gps ? gps.lngLat[0] : c.lng);
  let lat = init?.lat ?? (gpsFresh() && gps ? gps.lngLat[1] : c.lat);
  let h: number | null = init?.h ?? null;
  const projCode = current ? projectCrs(current.local) : null;
  const projSys = projCode != null ? crsSystem(projCode) : undefined;
  let kind: InputKind = projSys && !projSys.geographic ? 'project' : 'wgs84';
  let catOriginId = nearestCatastoOrigin(lon, lat).id;

  const sheet = openSheet(
    `<div class="sheet-head"><div><div class="eyebrow">${esc(init?.label || projSys?.short || 'Multi-CRS Geodesy')}</div><h2>Coordinate converter</h2></div>
      <button class="icon-btn" data-close>${icon('x')}</button></div>
    <div class="photo-btns" style="margin-bottom:10px">
      <button type="button" class="btn" id="cc-center">${icon('pin')} Map center</button>
      <button type="button" class="btn" id="cc-gps">${icon('locate')} Current GPS</button>
    </div>
    <div class="field"><label for="cc-kind">Input system / format</label><select id="cc-kind">
      ${projSys && !projSys.geographic ? `<option value="project">Project CRS (${esc(projSys.short)} · EPSG:${projSys.code})</option>` : ''}
      <option value="wgs84">WGS84 (Decimal or DMS)</option>
      <option value="mgrs">MGRS (NATO Grid)</option>
      <option value="gb3003">Monte Mario / Gauss-Boaga Ovest (EPSG:3003)</option>
      <option value="gb3004">Monte Mario / Gauss-Boaga Est (EPSG:3004)</option>
      ${CATASTO_READY ? '<option value="catasto">Catasto Cassini-Soldner (X Nord / Y Est)</option>' : ''}
    </select></div>
    <div id="cc-inputs"></div>
    <div id="cc-out" style="margin-top:10px"></div>
    <div class="photo-btns" style="margin-top:10px">
      <button type="button" class="btn" id="cc-copy">Copy all</button>
      <button type="button" class="btn" id="cc-jump">${icon('pin')} Jump map</button>
      ${current ? `<button type="button" class="btn primary" id="cc-stake">${icon('locate')} Stake out</button>` : ''}
    </div>`,
    true,
  );
  sheet.querySelector<HTMLElement>('[data-close]')!.onclick = closeSheet;

  const kindSel = $<HTMLSelectElement>('#cc-kind', sheet);
  kindSel.value = kind;
  const inputsBox = $('#cc-inputs', sheet);
  const outBox = $('#cc-out', sheet);

  let lastSnap: MultiCrsSnapshot | null = null;

  const renderOutput = () => {
    lastSnap = convertPointAllSystems(lon, lat, projCode, h);
    const s = lastSnap;
    const f = s.factors;
    outBox.innerHTML = `
      <div class="card">
        <div class="eyebrow">Converted coordinates</div>
        <dl class="kv" style="margin-bottom:0">
          ${s.project ? `<dt>${esc(s.project.label)}</dt><dd><b>E ${s.project.e.toFixed(3)} · N ${s.project.n.toFixed(3)}</b>${s.project.region ? `<br><small class="muted">EPSG:${s.project.code} · ${esc(s.project.region)}${s.project.accuracy ? ` (±${s.project.accuracy} m)` : ''}</small>` : ''}</dd>` : ''}
          <dt>WGS84 DD</dt><dd>${s.lat.toFixed(7)}°, ${s.lon.toFixed(7)}°</dd>
          <dt>WGS84 DMS</dt><dd>${esc(s.dmsLat)}<br>${esc(s.dmsLon)}</dd>
          <dt>${esc(s.rdn2008.label)}</dt><dd>E ${s.rdn2008.e.toFixed(3)} · N ${s.rdn2008.n.toFixed(3)}</dd>
          <dt>${esc(s.gaussBoaga.label)}</dt><dd>E ${s.gaussBoaga.e.toFixed(3)} · N ${s.gaussBoaga.n.toFixed(3)}${s.gaussBoaga.region ? `<br><small class="muted">EPSG:${s.gaussBoaga.code} · ${esc(s.gaussBoaga.region)}</small>` : ''}</dd>
          <dt>MGRS (NATO)</dt><dd><b>${esc(s.mgrs ?? '—')}</b></dd>
          ${CATASTO_READY ? `<dt>Catasto (${esc(s.catasto.originId)})</dt><dd>X(N) ${s.catasto.xNord.toFixed(3)} · Y(E) ${s.catasto.yEst.toFixed(3)}<br><small class="muted">${esc(s.catasto.originName)}</small></dd>` : ''}
        </dl>
      </div>
      <div class="card" style="margin-top:10px">
        <div class="eyebrow">Geodetic factors (${esc(f.crsName)})</div>
        <dl class="kv" style="margin-bottom:0">
          <dt>Geoid N</dt><dd>${f.geoidN != null ? `<b>${f.geoidN.toFixed(3)} m</b> <small class="muted">(${esc(f.geoidName)})</small>` : '—'}</dd>
          <dt>Convergence γ</dt><dd>${f.convergenceDeg.toFixed(4)}° (${f.convergenceGon.toFixed(4)} gon)</dd>
          <dt>Scale k</dt><dd>${f.gridScaleFactor.toFixed(7)}</dd>
          <dt>Combined CSF</dt><dd><b>${f.combinedFactor.toFixed(7)}</b> (${f.combinedPpm >= 0 ? '+' : ''}${f.combinedPpm.toFixed(1)} ppm)</dd>
          <dt>ITRF→ETRF2000</dt><dd>ΔE ${(f.epochShiftE * 100).toFixed(1)} cm · ΔN ${(f.epochShiftN * 100).toFixed(1)} cm <small class="muted">(${f.epochYear.toFixed(1)})</small></dd>
        </dl>
      </div>`;
  };

  const renderInputs = () => {
    const snap = convertPointAllSystems(lon, lat, projCode, h);
    if (kind === 'wgs84') {
      inputsBox.innerHTML = `
        <div class="field"><label for="cc-str">Latitude, Longitude (DD or DMS)</label>
          <input id="cc-str" value="${lat.toFixed(7)}, ${lon.toFixed(7)}" placeholder="41° 54' 10&quot; N, 12° 29' 47&quot; E"></div>
        <div class="field"><label for="cc-h">Elevation H (m, optional)</label><input id="cc-h" inputmode="decimal" value="${h != null ? h.toFixed(2) : ''}"></div>`;
      const apply = () => {
        const parsed = parseLatLonString($<HTMLInputElement>('#cc-str', inputsBox).value);
        const hRaw = $<HTMLInputElement>('#cc-h', inputsBox).value.trim();
        h = hRaw ? (Number.isFinite(parseLocaleNum(hRaw)) ? parseLocaleNum(hRaw) : null) : null;
        if (!parsed) return;
        lon = parsed.lon;
        lat = parsed.lat;
        renderOutput();
      };
      inputsBox.querySelectorAll('input').forEach((el) => el.addEventListener('input', apply));
    } else if (kind === 'mgrs') {
      inputsBox.innerHTML = `
        <div class="field"><label for="cc-mgrs">MGRS Grid Reference</label>
          <input id="cc-mgrs" value="${esc(snap.mgrs ?? '')}" placeholder="33T TG 92280 41705" autocapitalize="characters"></div>`;
      $<HTMLInputElement>('#cc-mgrs', inputsBox).oninput = (ev) => {
        const p = mgrsToWgs84((ev.target as HTMLInputElement).value);
        if (!p) return;
        lon = p.lon;
        lat = p.lat;
        renderOutput();
      };
    } else if (kind === 'catasto') {
      const orig = CATASTO_ORIGINS.find((o) => o.id === catOriginId) ?? nearestCatastoOrigin(lon, lat);
      catOriginId = orig.id;
      const cs = convertPointAllSystems(lon, lat, projCode, h).catasto;
      inputsBox.innerHTML = `
        <div class="field"><label for="cc-orig">Catasto Origin</label><select id="cc-orig">
          ${CATASTO_ORIGINS.map((o) => `<option value="${o.id}"${o.id === catOriginId ? ' selected' : ''}>${esc(o.id)} — ${esc(o.name)}</option>`).join('')}
        </select></div>
        <div class="range">
          <div class="field"><label for="cc-x">X Nord (m)</label><input id="cc-x" inputmode="decimal" value="${cs.xNord.toFixed(3)}"></div>
          <div class="field"><label for="cc-y">Y Est (m)</label><input id="cc-y" inputmode="decimal" value="${cs.yEst.toFixed(3)}"></div>
        </div>`;
      const apply = () => {
        catOriginId = $<HTMLSelectElement>('#cc-orig', inputsBox).value;
        const o = CATASTO_ORIGINS.find((x) => x.id === catOriginId) ?? CATASTO_ORIGINS[0];
        const xn = parseLocaleNum($<HTMLInputElement>('#cc-x', inputsBox).value);
        const ye = parseLocaleNum($<HTMLInputElement>('#cc-y', inputsBox).value);
        if (!Number.isFinite(xn) || !Number.isFinite(ye)) return;
        const w = cassiniToWgs84(xn, ye, o);
        lon = w.lon;
        lat = w.lat;
        renderOutput();
      };
      inputsBox.querySelectorAll('input,select').forEach((el) => el.addEventListener('input', apply));
      inputsBox.querySelector('select')?.addEventListener('change', apply);
    } else {
      const code = kind === 'gb3003' ? 3003 : kind === 'gb3004' ? 3004 : (projCode ?? 7791);
      const cur = fromWgs84(code, lon, lat);
      inputsBox.innerHTML = `
        <div class="range">
          <div class="field"><label for="cc-e">Easting (m)</label><input id="cc-e" inputmode="decimal" value="${cur.x.toFixed(3)}"></div>
          <div class="field"><label for="cc-n">Northing (m)</label><input id="cc-n" inputmode="decimal" value="${cur.y.toFixed(3)}"></div>
        </div>
        <div class="field"><label for="cc-h">Elevation H (m, optional)</label><input id="cc-h" inputmode="decimal" value="${h != null ? h.toFixed(2) : ''}"></div>`;
      const apply = () => {
        const e = parseLocaleNum($<HTMLInputElement>('#cc-e', inputsBox).value);
        const n = parseLocaleNum($<HTMLInputElement>('#cc-n', inputsBox).value);
        const hRaw = $<HTMLInputElement>('#cc-h', inputsBox).value.trim();
        h = hRaw ? (Number.isFinite(parseLocaleNum(hRaw)) ? parseLocaleNum(hRaw) : null) : null;
        if (!Number.isFinite(e) || !Number.isFinite(n)) return;
        try {
          const w = toWgs84(code, e, n);
          if (Math.abs(w.y) <= 85 && Math.abs(w.x) <= 180) {
            lon = w.x;
            lat = w.y;
            renderOutput();
          }
        } catch {
          /* ignore out-of-range typing */
        }
      };
      inputsBox.querySelectorAll('input').forEach((el) => el.addEventListener('input', apply));
    }
    renderOutput();
  };

  kindSel.onchange = () => {
    kind = kindSel.value as InputKind;
    renderInputs();
  };
  $('#cc-center', sheet).onclick = () => {
    const mc = map.getCenter();
    lon = mc.lng;
    lat = mc.lat;
    renderInputs();
  };
  $('#cc-gps', sheet).onclick = () => {
    if (!gpsFresh() || !gps) return toast('No fresh GPS position');
    lon = gps.lngLat[0];
    lat = gps.lngLat[1];
    renderInputs();
  };
  $('#cc-copy', sheet).onclick = async () => {
    if (!lastSnap) return;
    const text = formatCopyText(lastSnap, init?.label);
    try {
      await navigator.clipboard.writeText(text);
      toast('All coordinates copied');
    } catch {
      toast('Clipboard unavailable');
    }
  };
  $('#cc-jump', sheet).onclick = () => {
    closeSheet();
    map.jumpTo({ center: [lon, lat], zoom: Math.max(map.getZoom(), 18) });
    toast(`Map centered at ${lat.toFixed(6)}°, ${lon.toFixed(6)}°`);
  };
  sheet.querySelector<HTMLElement>('#cc-stake')?.addEventListener('click', async () => {
    if (!current) return;
    const crs = projCode ?? 7791;
    const mc = map.getCenter();
    const layer: Layer = layerByName(TOPO.design) ?? addProjectLayer(activeMap(), DESIGN_LAYER, [mc.lng, mc.lat]);
    const fid = nextFeatureId(layer);
    const prj = !crsSystem(crs)?.geographic ? fromWgs84(crs, lon, lat) : null;
    const attrs: Attr[] = layer.dataset.fields.map(() => 'Null' as Attr);
    setAttr(layer, attrs, 'name', init?.label ? `CVT-${init.label}` : `CVT-${fid}`);
    setAttr(layer, attrs, 'code', 'CVT');
    if (prj) {
      setAttr(layer, attrs, 'easting', Math.round(prj.x * 1000) / 1000);
      setAttr(layer, attrs, 'northing', Math.round(prj.y * 1000) / 1000);
    }
    setAttr(layer, attrs, 'elevation', h);
    setAttr(layer, attrs, 'source', 'CRS Converter');
    layer.dataset.features.push({ id: fid, geometry: { Point: { x: lon, y: lat } }, attrs });
    await persist();
    await renderProject(false);
    startStake(layer.id, fid);
    toast('Saved to Design points & staking out');
  });

  renderInputs();
}
