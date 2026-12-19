import {
  accuracyNote,
  addCustomCrs,
  covers,
  crsSystem,
  formatCoords,
  fromWgs84,
  isCustomCrs,
  listCustomCrs,
  projectCrs,
  removeCustomCrs,
  searchSystems,
  setProjectCrs,
  suggestCrs,
  SYSTEMS,
  toWgs84,
  type CrsSystem,
} from '../geodesy';
import { mgrsToWgs84, parseLatLonString } from '../crs_tools';

import { showCrsConverter } from './crs_converter';
import { $, esc, icon } from './dom';
import { coordRole, persist } from './form';
import { bindGeoidSection, geoidSectionHtml } from './geoids';
import { map } from './map';
import { askConfirm, closeSheet, openSheet, toast } from './sheet';
import { activeMap, current } from './state';

// --- coordinate nel sistema del progetto ----------------------------------

export function currentCrs(): number | null {
  return current ? projectCrs(current.local) : null;
}

/// Coordinate del mirino nel sistema del progetto, sotto il nome del layer.
export function updateDrawCoords() {
  const el = document.getElementById('d-coords');
  if (!el) return;
  const c = map.getCenter();
  const code = currentCrs();
  const label = code ? crsSystem(code)?.short : 'WGS84';
  el.innerHTML = `${esc(formatCoords(code, c.lng, c.lat))}<small>${esc(label ?? '')} · tap to enter</small>`;
}

/// Porta il mirino su coordinate scritte a mano nel CRS del progetto, in un altro CRS
/// (es. Gauss-Boaga 3003/3004), in WGS84 DD/DMS oppure in MGRS NATO.
export function showGoToCoordinates() {
  const code = currentCrs() ?? 4326;
  const system = crsSystem(code)!;
  const c = map.getCenter();
  const options = [
    `<option value="${code}">${esc(system.name)} (project)</option>`,
    ...SYSTEMS.filter((s) => s.code !== code).map((s) => `<option value="${s.code}">${esc(s.name)} (EPSG:${s.code})</option>`),
    `<option value="mgrs">MGRS (NATO Grid)</option>`,
  ].join('');
  const sheet = openSheet(`
    <div class="sheet-head"><div><div class="eyebrow">${esc(system.name)}</div><h2>Go to coordinates</h2></div>
      <button class="icon-btn" data-close>${icon('x')}</button></div>
    <form id="goto-form">
      <div class="field"><label for="g-crs">Input CRS / format</label><select id="g-crs">${options}</select></div>
      <div id="g-xy-wrap">
        <div class="field"><label for="g-x" id="g-x-lbl">${system.geographic ? 'Longitude (°)' : 'Easting (m)'}</label><input id="g-x" inputmode="decimal" placeholder="${system.geographic ? c.lng.toFixed(6) : '276512.34'}"></div>
        <div class="field"><label for="g-y" id="g-y-lbl">${system.geographic ? 'Latitude (°)' : 'Northing (m)'}</label><input id="g-y" inputmode="decimal" placeholder="${system.geographic ? c.lat.toFixed(6) : '4678901.22'}"></div>
      </div>
      <div class="field" id="g-single-wrap" hidden><label for="g-single" id="g-single-lbl">MGRS or DMS</label><input id="g-single" placeholder="33T TG 92280 41705" autocapitalize="characters"></div>
      <p class="muted" id="g-note">${esc(accuracyNote(code, c.lng, c.lat))}</p>
      <button class="btn primary wide" type="submit">${icon('check')} Move the crosshair here</button>
    </form>`);
  sheet.querySelector<HTMLElement>('[data-close]')!.onclick = closeSheet;
  const crsSel = $<HTMLSelectElement>('#g-crs', sheet);
  const updateMode = () => {
    const val = crsSel.value;
    const isMgrs = val === 'mgrs';
    $('#g-xy-wrap', sheet).hidden = isMgrs;
    $('#g-single-wrap', sheet).hidden = !isMgrs;
    if (!isMgrs) {
      const selCode = Number(val);
      const geo = !!crsSystem(selCode)?.geographic;
      $('#g-x-lbl', sheet).textContent = geo ? 'Longitude (° or DMS)' : 'Easting (m)';
      $('#g-y-lbl', sheet).textContent = geo ? 'Latitude (° or DMS)' : 'Northing (m)';
      $('#g-note', sheet).textContent = accuracyNote(selCode, c.lng, c.lat);
    } else {
      $('#g-note', sheet).textContent = 'Enter NATO MGRS grid reference (e.g. 33T TG 92280 41705).';
    }
  };
  crsSel.onchange = updateMode;
  updateMode();
  $<HTMLFormElement>('#goto-form', sheet).onsubmit = (ev) => {
    ev.preventDefault();
    const val = crsSel.value;
    if (val === 'mgrs') {
      const p = mgrsToWgs84($<HTMLInputElement>('#g-single', sheet).value);
      if (!p) return toast('Invalid MGRS grid reference');
      closeSheet();
      map.jumpTo({ center: [p.lon, p.lat], zoom: Math.max(map.getZoom(), 19) });
      toast(`Crosshair at ${formatCoords(code, p.lon, p.lat)}`);
      return;
    }
    const selCode = Number(val);
    const geo = !!crsSystem(selCode)?.geographic;
    const rawX = $<HTMLInputElement>('#g-x', sheet).value.trim();
    const rawY = $<HTMLInputElement>('#g-y', sheet).value.trim();
    if (geo && (/[°'"NSEW]/i.test(rawX) || /[°'"NSEW]/i.test(rawY))) {
      const parsed = parseLatLonString(`${rawY}, ${rawX}`);
      if (!parsed) return toast('Enter valid coordinates (decimal or DMS)');
      closeSheet();
      map.jumpTo({ center: [parsed.lon, parsed.lat], zoom: Math.max(map.getZoom(), 19) });
      toast(`Crosshair at ${formatCoords(code, parsed.lon, parsed.lat)}`);
      return;
    }
    // Accetta "276512,34", "276.512,34" e "276512.34".
    const num = (raw: string) => {
      const clean = raw.replace(/\s/g, '');
      const normalized = /,\d+$/.test(clean) ? clean.replace(/\./g, '').replace(',', '.') : clean.replace(/,/g, '');
      return Number(normalized);
    };
    const x = num(rawX);
    const y = num(rawY);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return toast('Enter two numbers');
    const p = toWgs84(selCode, x, y);
    if (!(Math.abs(p.y) <= 85 && Math.abs(p.x) <= 180)) return toast('Coordinates outside the chosen system: check easting and northing');
    closeSheet();
    map.jumpTo({ center: [p.x, p.y], zoom: Math.max(map.getZoom(), 19) });
    toast(`Crosshair at ${formatCoords(code, p.x, p.y)}`);
  };
}

/// Ricalcola i campi numerici `easting` / `northing` di tutti i layer puntuali nel nuovo CRS metrico.
function recalculateLayerCoords(code: number): number {
  if (!current || crsSystem(code)?.geographic) return 0;
  let updated = 0;
  for (const l of activeMap().layers) {
    if (l.dataset.geometry_type !== 'Point') continue;
    const eIdx = l.dataset.fields.findIndex((f) => coordRole(f) === 'easting');
    const nIdx = l.dataset.fields.findIndex((f) => coordRole(f) === 'northing');
    if (eIdx < 0 && nIdx < 0) continue;
    for (const f of l.dataset.features) {
      const pt = (f.geometry as { Point?: { x: number; y: number } } | undefined)?.Point;
      if (!pt) continue;
      const c = fromWgs84(code, pt.x, pt.y);
      if (eIdx >= 0) f.attrs[eIdx] = { Float: Math.round(c.x * 1000) / 1000 };
      if (nIdx >= 0) f.attrs[nIdx] = { Float: Math.round(c.y * 1000) / 1000 };
      updated++;
    }
  }
  return updated;
}

/// Il sistema di riferimento del progetto: si salva dove lo salva RustGIS e si sincronizza.
/// In alto i sistemi personalizzati (PROJ4) e l'elenco curato (RDN2008, Gauss-Boaga, ETRS89,
/// WGS84, ED50, Web Mercator); sotto la ricerca nel catalogo mondiale EPSG e il geoide.
export function showProjectCrs() {
  if (!current) return;
  const code = currentCrs();
  const c = map.getCenter();
  const here: [number, number] = [c.lng, c.lat];
  const suggested = suggestCrs(c.lng, c.lat);
  const chosen = code ?? 4326;
  const customs = listCustomCrs();
  const item = (s: CrsSystem) => `<li><label><input type="radio" name="crs" value="${s.code}"${s.code === chosen ? ' checked' : ''}>
        <span>${esc(s.name)}<br><small>${isCustomCrs(s.code) ? 'Custom PROJ4' : `EPSG:${s.code}`}${s.code === suggested ? ' · recommended here' : ''}${
          !s.curated && !covers(s, c.lng, c.lat) ? ' · <span class="warn">not defined here</span>' : ''
        }</small></span></label>${isCustomCrs(s.code) ? `<div class="row-actions"><button class="link danger" data-custom-del="${s.code}">Delete</button></div>` : ''}</li>`;
  const currentOther =
    code != null && !SYSTEMS.some((s) => s.code === code) && !customs.some((s) => s.code === code)
      ? crsSystem(code)
      : undefined;
  const primaryList = [...customs, ...(currentOther ? [currentOther] : []), ...SYSTEMS];
  const sheet = openSheet(`
    <div class="sheet-head"><div><div class="eyebrow">${esc(current.title)}</div><h2>Coordinate reference system</h2></div>
      <button class="icon-btn" data-close>${icon('x')}</button></div>
    <button class="btn wide" id="crs-open-conv" style="margin-bottom:10px">${icon('locate')} Multi-CRS converter &amp; geodetic factors</button>
    <ul class="list toggles">${primaryList.map(item).join('')}</ul>
    <details class="settings" id="crs-more"><summary>Other systems (EPSG, worldwide — 3,580+)</summary>
      <div class="field"><label for="crs-q">EPSG code or name</label><input id="crs-q" type="search" autocomplete="off" placeholder="2154, Lambert 93, British National Grid…"></div>
      <p class="muted" id="crs-count"></p>
      <ul class="list toggles" id="crs-results"></ul>
    </details>
    <details class="settings" id="crs-custom-box"><summary>Custom CRS (PROJ4 string)</summary>
      <p class="muted">Define a custom Transverse Mercator, Cassini-Soldner, Lambert or local grid using standard PROJ4 parameters.</p>
      <div class="field"><label for="cc-name">Name</label><input id="cc-name" placeholder="Local Site TM"></div>
      <div class="field"><label for="cc-proj">PROJ4 definition</label><textarea id="cc-proj" rows="3" placeholder="+proj=tmerc +lat_0=42 +lon_0=12.5 +k=1 +x_0=1000 +y_0=2000 +ellps=GRS80 +units=m +no_defs"></textarea></div>
      <button type="button" class="btn wide" id="cc-add">${icon('plus')} Save custom CRS</button>
    </details>
    <label class="check" style="margin-top:14px"><input type="checkbox" id="crs-recalc" checked> Recalculate Easting/Northing fields of existing points</label>
    <p class="muted">Geometries are stored in WGS84: the chosen system is used to show, enter, calculate and export them.
    RustGIS will display the map in this system. Every EPSG system is checked against PROJ to the millimetre.</p>
    <button class="btn primary wide" id="crs-save">${icon('check')} Use this system</button>
    <div id="geoid-section">${geoidSectionHtml(c.lng, c.lat)}</div>`,
    true,
  );
  sheet.querySelector<HTMLElement>('[data-close]')!.onclick = closeSheet;
  $('#crs-open-conv', sheet).onclick = () => showCrsConverter();
  const results = $('#crs-results', sheet);
  const query = $<HTMLInputElement>('#crs-q', sheet);
  const render = () => {
    const shownCodes = new Set(primaryList.map((s) => s.code));
    const all = searchSystems(query.value, here, 5000).filter((s) => !shownCodes.has(s.code));
    const list = all.slice(0, 40);
    $('#crs-count', sheet).textContent = query.value.trim()
      ? `${all.length} found${all.length > list.length ? `, first ${list.length} shown` : ''}`
      : `${all.length} systems defined at this place${all.length > list.length ? ` (first ${list.length}; type to search)` : ''}`;
    results.innerHTML = list.map(item).join('');
  };
  query.oninput = render;
  $('#crs-more', sheet).addEventListener('toggle', render, { once: true });
  $('#cc-add', sheet).onclick = () => {
    try {
      const added = addCustomCrs({
        name: $<HTMLInputElement>('#cc-name', sheet).value,
        proj: $<HTMLTextAreaElement>('#cc-proj', sheet).value,
      });
      toast(`Custom CRS “${added.name}” added`);
      showProjectCrs();
    } catch (e) {
      toast((e as Error).message, 5000);
    }
  };
  sheet.querySelectorAll<HTMLElement>('[data-custom-del]').forEach((b) => {
    b.onclick = async () => {
      const delCode = Number(b.dataset.customDel);
      if (!(await askConfirm('Delete this custom PROJ4 CRS?', 'Delete', true))) return;
      removeCustomCrs(delCode);
      showProjectCrs();
    };
  });
  const bindGeoids = () =>
    bindGeoidSection(sheet, () => {
      $('#geoid-section', sheet).innerHTML = geoidSectionHtml(c.lng, c.lat);
      bindGeoids();
    });
  bindGeoids();
  $('#crs-save', sheet).onclick = async () => {
    if (!current) return;
    const picked = sheet.querySelector<HTMLInputElement>('input[name=crs]:checked');
    if (!picked) return toast('Choose a system');
    const chosenCode = Number(picked.value);
    setProjectCrs(current.local, chosenCode);
    const recalc = $<HTMLInputElement>('#crs-recalc', sheet).checked;
    const nUpdated = recalc ? recalculateLayerCoords(chosenCode) : 0;
    await persist();
    closeSheet();
    const note = accuracyNote(chosenCode, c.lng, c.lat);
    const updNote = nUpdated ? ` · ${nUpdated} pts recalculated` : '';
    toast(`Project CRS: ${crsSystem(chosenCode)?.name}${updNote}${note ? ` · ${note}` : ''}`, note ? 6000 : 3500);
  };
}
