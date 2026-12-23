import { attrToJs, formToAttr, fromVertices, nextFeatureId, type Attr, type Layer } from '../rgis';
import { addLayer as addProjectLayer, AUTO_AUTHOR_FIELD, LINE_CTRL, TOPO, TOPO_LAYERS } from '../newproject';
import { crsSystem, fromWgs84, toWgs84 } from '../geodesy';
import {
  buildLinework,
  formatCode,
  metresPerDegree,
  nextName,
  parseCode,
  polylineLength,
  type CodedPoint,
  type CodeEntry,
  type CodeKind,
  type Ctrl,
} from '../topo';

import { currentCrs } from './coords';
import { $, esc, icon } from './dom';
import { renderDrawbar } from './draw';
import { autoCoords, autoValue, coordRole, persist } from './form';
import { refreshLayer, renderProject } from './layers';
import { layerByName } from './links';
import { map } from './map';
import { ask, choose, closeSheet, openSheet, toast } from './sheet';
import { activeMap, current, pendingElevation, pendingQuality } from './state';
import { haptic } from './touch';

// --- rilievo topografico: codici punto e linee automatiche -------------------

/// Metri piani per i calcoli (picchettamento, lunghezze): nel sistema del progetto se è
/// metrico, altrimenti locali attorno al centro della mappa (piano tangente).
export function planar(): { to: (lon: number, lat: number) => [number, number]; from: (e: number, n: number) => [number, number] } {
  const code = currentCrs();
  if (code != null && !crsSystem(code)?.geographic)
    return {
      to: (lon, lat) => {
        const p = fromWgs84(code, lon, lat);
        return [p.x, p.y];
      },
      from: (e, n) => {
        const p = toWgs84(code, e, n);
        return [p.x, p.y];
      },
    };
  const c = map.getCenter();
  const m = metresPerDegree(c.lat);
  return { to: (lon, lat) => [(lon - c.lng) * m.lon, (lat - c.lat) * m.lat], from: (e, n) => [c.lng + e / m.lon, c.lat + n / m.lat] };
}

/// Valore di un campo per nome (null se il campo non c'è).
export function attrOf(layer: Layer, feature: { attrs: Attr[] }, name: string): string | number | boolean | null {
  const i = layer.dataset.fields.findIndex((f) => f.name === name);
  return i >= 0 ? attrToJs(feature.attrs[i]) : null;
}

export function setAttr(layer: Layer, attrs: Attr[], name: string, v: string | number | boolean | null) {
  const i = layer.dataset.fields.findIndex((f) => f.name === name);
  if (i < 0) return;
  const ty = layer.dataset.fields[i].ty;
  attrs[i] =
    v == null || v === ''
      ? 'Null'
      : typeof v === 'boolean'
        ? { Bool: v }
        : typeof v === 'number'
          ? ty === 'Integer'
            ? { Int: Math.round(v) }
            : { Float: v }
          : { Text: v };
}

/// Gli attributi di un elemento nuovo come li proporrebbe la scheda: coordinate, quota e
/// qualità GNSS del punto in corso, data, rilevatore.
export function newAttrs(layer: Layer, geometry: unknown): Attr[] {
  const coords = autoCoords(geometry);
  return layer.dataset.fields.map((f): Attr => {
    const role = coordRole(f);
    let v: unknown = null;
    if (coords && (role === 'easting' || role === 'northing')) v = coords[role];
    else if (role === 'elevation' && pendingElevation != null) v = pendingElevation;
    else if (pendingQuality?.[f.name]) return pendingQuality[f.name];
    else v = autoValue(f, layer);
    return v == null || v === '' ? 'Null' : formToAttr(String(v), f.ty);
  });
}

export const mm = (v: number) => Math.round(v * 1000) / 1000;

/// Codice in uso per i punti del rilievo: resta da un punto all'altro; il comando (B, C, E)
/// vale solo per il punto successivo.
/// `nextName`: nome scritto a mano per il prossimo punto (vuoto = si continua dall'ultimo).
export const topo: { entry: CodeEntry; nextName: string } = { entry: { code: '', line: '', ctrl: '' }, nextName: '' };
try {
  const saved = JSON.parse(localStorage.getItem('retrofield.topo') ?? 'null');
  if (saved?.entry) topo.entry = { ...topo.entry, ...saved.entry, ctrl: '' };
  if (typeof saved?.nextName === 'string') topo.nextName = saved.nextName;
} catch {
  /* niente */
}
function saveTopo() {
  try {
    localStorage.setItem('retrofield.topo', JSON.stringify({ entry: topo.entry, nextName: topo.nextName }));
  } catch {
    /* niente */
  }
}

export const isTopoPoints = (layer: Layer) => layer.name === TOPO.points && layer.dataset.geometry_type === 'Point';

/// La libreria dei codici (layer «Point codes»).
function codeLibrary(): { code: string; description: string; kind: CodeKind }[] {
  const lib = layerByName(TOPO.codes);
  if (!lib) return [];
  return lib.dataset.features
    .map((f) => ({
      code: String(attrOf(lib, f, 'code') ?? '').trim().toUpperCase(),
      description: String(attrOf(lib, f, 'description') ?? ''),
      kind: (['point', 'line', 'area'].includes(String(attrOf(lib, f, 'kind'))) ? attrOf(lib, f, 'kind') : 'point') as CodeKind,
    }))
    .filter((c) => c.code);
}

/// Il numero di linea più alto già usato con un codice.
function maxLine(code: string): number {
  const pts = layerByName(TOPO.points);
  if (!pts) return 0;
  return pts.dataset.features
    .filter((f) => String(attrOf(pts, f, 'code') ?? '').toUpperCase() === code)
    .reduce((m, f) => Math.max(m, Number(attrOf(pts, f, 'line')) || 0), 0);
}

/// Ricostruisce il layer «Linework» dai punti codificati (è un layer derivato: si rifà tutto).
export function updateLinework() {
  const lw = layerByName(TOPO.linework);
  const features = lineworkFeatures();
  if (!lw || !features) return;
  lw.dataset.features = features;
  refreshLayer(lw);
}

/// Rifà le linee dopo una sincronizzazione. Vero se sono cambiate: se sono le stesse restano
/// com'erano, con i loro numeri, e non c'è niente da inviare.
export function redrawLinework(): boolean {
  const lw = layerByName(TOPO.linework);
  const features = lineworkFeatures();
  if (!lw || !features) return false;
  // La lunghezza, in un progetto senza sistema metrico, dipende un po' da dov'è la mappa.
  const skip = lw.dataset.fields.findIndex((f) => f.name === 'length_m');
  const same = (list: Layer['dataset']['features']) =>
    list.map((f) => JSON.stringify([f.geometry, f.attrs.filter((_, i) => i !== skip)])).sort().join('\n');
  if (same(features) === same(lw.dataset.features)) return false;
  lw.dataset.features = features;
  return true;
}

function lineworkFeatures(): Layer['dataset']['features'] | null {
  const pts = layerByName(TOPO.points);
  const lw = layerByName(TOPO.linework);
  if (!pts || !lw) return null;
  const kinds = new Map(codeLibrary().map((c) => [c.code, c.kind]));
  const coded: CodedPoint[] = [];
  for (const f of pts.dataset.features) {
    const p = (f.geometry as { Point?: { x: number; y: number } })?.Point;
    if (!p) continue;
    const parsed = parseCode(`${attrOf(pts, f, 'code') ?? ''}`);
    coded.push({
      order: f.id,
      name: String(attrOf(pts, f, 'name') ?? f.id),
      code: parsed?.code ?? '',
      line: String(attrOf(pts, f, 'line') ?? parsed?.line ?? ''),
      ctrl: (String(attrOf(pts, f, 'ctrl') ?? '').toUpperCase() as Ctrl) || parsed?.ctrl || '',
      by: String(attrOf(pts, f, AUTO_AUTHOR_FIELD) ?? ''),
      xy: [p.x, p.y],
    });
  }
  const P = planar();
  return buildLinework(coded, kinds).map((l, i) => {
    const attrs: Attr[] = lw.dataset.fields.map(() => 'Null');
    setAttr(lw, attrs, 'code', l.code);
    setAttr(lw, attrs, 'line', l.line);
    setAttr(lw, attrs, 'closed', l.closed);
    setAttr(lw, attrs, 'points', l.names.join(' '));
    setAttr(lw, attrs, 'length_m', mm(polylineLength(l.coords.map(([x, y]) => P.to(x, y)))));
    return { id: i + 1, geometry: fromVertices('Polyline', l.coords), attrs };
  });
}

/// Punto del rilievo salvato senza scheda: nome successivo, codice in uso, coordinate, quota e
/// qualità GNSS. Si resta nel disegno per il punto dopo.
export async function quickSavePoint(layer: Layer, geometry: unknown) {
  const attrs = newAttrs(layer, geometry);
  let name = peekNextName(layer);
  const used = { ...topo.entry };
  // Nome già usato: si sceglie se sovrascrivere il punto vecchio (tenendo premuto) o tenerli entrambi.
  const twin = findPointByName(layer, name);
  let replace: (typeof layer.dataset.features)[number] | null = null;
  if (twin) {
    const free = freeName(layer, name);
    const pick = await choose(`Point ${name} already exists.`, [
      { id: 'keep', label: `Keep both: save as ${free}`, primary: true },
      { id: 'overwrite', label: `Overwrite ${name}`, danger: true },
    ]);
    if (pick == null) return false;
    if (pick === 'keep') name = free;
    else replace = twin;
  }
  setAttr(layer, attrs, 'name', name);
  setAttr(layer, attrs, 'code', used.code);
  setAttr(layer, attrs, 'line', used.line);
  setAttr(layer, attrs, 'ctrl', used.ctrl);
  if (replace) {
    replace.geometry = geometry;
    replace.attrs = attrs;
  } else layer.dataset.features.push({ id: nextFeatureId(layer), geometry, attrs });
  topo.nextName = '';
  if (used.ctrl) topo.entry.ctrl = '';
  saveTopo();
  refreshLayer(layer);
  updateLinework();
  await persist();
  haptic('success');
  toast(`Point ${name}${used.code ? ` · ${formatCode(used)}` : ''} ${replace ? 'overwritten' : 'saved'}`);
  return true;
}

const pointName = (layer: Layer, f: { attrs: Attr[] }) => String(attrOf(layer, f, 'name') ?? '').trim();

export function findPointByName(layer: Layer, name: string) {
  const n = name.trim().toUpperCase();
  return layer.dataset.features.find((f) => pointName(layer, f).toUpperCase() === n) ?? null;
}

/// Il primo nome libero dopo `name` (P12 → P13 → P14…).
function freeName(layer: Layer, name: string): string {
  let n = nextName(name);
  for (let i = 0; i < 10000 && findPointByName(layer, n); i++) n = nextName(n);
  return n;
}

/// Nome del prossimo punto: quello scritto a mano, oppure il successivo dell'ultimo misurato.
export function peekNextName(layer: Layer): string {
  if (topo.nextName) return topo.nextName;
  const last = [...layer.dataset.features]
    .sort((a, b) => b.id - a.id)
    .map((f) => pointName(layer, f))
    .find((v) => v !== '');
  return nextName(last || null);
}

/// Codici a un tocco: prima gli ultimi usati, poi quelli della libreria.
export function quickCodes(layer: Layer): string[] {
  const recent: string[] = [];
  for (const f of [...layer.dataset.features].sort((a, b) => b.id - a.id)) {
    const c = String(attrOf(layer, f, 'code') ?? '').trim().toUpperCase();
    if (c && !recent.includes(c)) recent.push(c);
    if (recent.length >= 6) break;
  }
  const lib = codeLibrary().map((c) => c.code).filter((c) => !recent.includes(c));
  return [...recent, ...lib];
}

/// Tocco su un codice della barra: lo stesso codice di nuovo lo toglie; un codice di linea
/// continua l'ultima linea di quel codice.
export function pickQuickCode(code: string) {
  if (topo.entry.code === code) topo.entry = { code: '', line: '', ctrl: '' };
  else {
    const kind = codeLibrary().find((c) => c.code === code)?.kind ?? 'point';
    topo.entry = { code, line: kind === 'point' ? '' : String(Math.max(1, maxLine(code))), ctrl: '' };
  }
  saveTopo();
}

/// B, C, E sulla barra: valgono per il prossimo punto; B apre una linea nuova con il codice in uso.
let lineBeforeB: string | null = null;
export function toggleCtrl(ctrl: Ctrl) {
  const e = topo.entry;
  // Togliendo la B si torna alla linea di prima.
  if (e.ctrl === 'B' && lineBeforeB != null) e.line = lineBeforeB;
  lineBeforeB = null;
  if (e.ctrl === ctrl) e.ctrl = '';
  else {
    e.ctrl = ctrl;
    if (ctrl === 'B' && e.code) {
      lineBeforeB = e.line;
      e.line = String(maxLine(e.code) + 1);
    }
  }
  saveTopo();
}

export async function editNextName(layer: Layer) {
  const v = await ask('Name of the next point (the following ones continue from it)', { ok: 'Use', input: peekNextName(layer) });
  if (v == null) return;
  topo.nextName = v.trim();
  saveTopo();
}

/// Scelta del codice per i punti successivi: dalla libreria o scritto («MU1», «ED2 C»).
export function showCodePicker() {
  const lib = codeLibrary();
  const e = topo.entry;
  const kindLabel: Record<CodeKind, string> = { point: 'point', line: 'line', area: 'area' };
  const sheet = openSheet(`
    <div class="sheet-head"><div><div class="eyebrow">Next point</div><h2>Point code</h2></div>
      <button class="icon-btn" data-close>${icon('x')}</button></div>
    <div class="field"><label for="cp-code">Code<small>letters</small></label><input id="cp-code" autocapitalize="characters" autocorrect="off" value="${esc(e.code)}"></div>
    <div class="field"><label for="cp-line">Line no.<small>points with the same code and number are joined</small></label>
      <input id="cp-line" inputmode="numeric" value="${esc(e.line)}"></div>
    <button class="btn wide" id="cp-newline">${icon('plus')} New line with this code</button>
    <div class="field"><label for="cp-ctrl">Command for the next point only</label><select id="cp-ctrl">
      <option value="">–</option>${LINE_CTRL.map(([v, l]) => `<option value="${v}"${e.ctrl === v ? ' selected' : ''}>${esc(l)}</option>`).join('')}</select></div>
    <button class="btn primary wide" id="cp-use">${icon('check')} Use</button>
    ${lib.length ? `<ul class="list">${lib
      .map((c) => `<li><button data-code="${esc(c.code)}" data-kind="${c.kind}"><span>${esc(c.code)} · ${esc(c.description)}</span><small>${kindLabel[c.kind]}</small></button></li>`)
      .join('')}</ul>` : `<p class="muted">No code library in this project (layer “${TOPO.codes}”).</p>`}`);
  sheet.querySelector<HTMLElement>('[data-close]')!.onclick = closeSheet;
  const codeIn = $<HTMLInputElement>('#cp-code', sheet);
  const lineIn = $<HTMLInputElement>('#cp-line', sheet);
  const kindOf = (code: string) => lib.find((c) => c.code === code)?.kind ?? 'point';
  $('#cp-newline', sheet).onclick = () => {
    const code = codeIn.value.trim().toUpperCase();
    if (!code) return toast('Choose a code first');
    lineIn.value = String(maxLine(code) + 1);
    $<HTMLSelectElement>('#cp-ctrl', sheet).value = '';
  };
  sheet.querySelectorAll<HTMLElement>('[data-code]').forEach((b) => {
    b.onclick = () => {
      const code = b.dataset.code ?? '';
      codeIn.value = code;
      // Codice di linea: si continua l'ultima linea di quel codice (o la prima).
      lineIn.value = kindOf(code) === 'point' ? '' : String(Math.max(1, maxLine(code)));
    };
  });
  $('#cp-use', sheet).onclick = () => {
    const typed = parseCode(`${codeIn.value} ${lineIn.value}`.trim());
    if (codeIn.value.trim() && !typed) return toast('A code is made of letters (for example MU, ED, QT)');
    topo.entry = {
      code: typed?.code ?? '',
      line: typed?.line ?? '',
      ctrl: ($<HTMLSelectElement>('#cp-ctrl', sheet).value as Ctrl) || typed?.ctrl || '',
    };
    saveTopo();
    closeSheet();
    renderDrawbar();
  };
}

/// Aggiunge al progetto i layer del rilievo topografico che mancano.
export async function addTopoLayers() {
  if (!current) return;
  const c = map.getCenter();
  const missing = TOPO_LAYERS.filter((s) => !layerByName(s.name));
  // Il primo aggiunto finisce sotto: si parte dall'ultimo così i punti restano in cima.
  for (const spec of [...missing].reverse()) addProjectLayer(activeMap(), spec, [c.lng, c.lat]);
  await persist();
  await renderProject(false);
  toast(`Added: ${missing.map((s) => s.name).join(', ')}`);
}
