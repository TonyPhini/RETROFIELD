import { attrToJs, isPhotoField, type Attr, type Layer } from '../rgis';
import { crsSystem, fromWgs84 } from '../geodesy';
import { CODE_PREFIX, RELATIONS, TABLE_LAYERS } from '../vocab';

import { currentCrs } from './coords';
import { $, esc, icon } from './dom';
import { startDraw } from './draw';
import { openForm } from './form';
import { map } from './map';
import { closeSheet, openSheet } from './sheet';
import { showPointsTable } from './pointstable';
import { activeMap, current, findLayer } from './state';
import { isTopoPoints } from './survey';

// --- codici e collegamenti tra layer ----------------------------------------

/// Il prossimo codice del layer: «2026-UR-001», numerato per anno e prefisso.
export function nextCode(layer: Layer): string | null {
  const col = layer.dataset.fields.findIndex((f) => f.name === 'code');
  const codes = layer.dataset.features.map((f) => attrToJs(f.attrs[col])).filter((v): v is string => typeof v === 'string');
  const prefix = CODE_PREFIX[layer.name] ?? codes.map((c) => c.match(/^\d{4}-([A-Z]+)-\d+$/)?.[1]).find(Boolean);
  if (!prefix) return null;
  const year = new Date().getFullYear();
  const re = new RegExp(`^${year}-${prefix}-(\\d+)$`);
  const nums = codes.map((c) => Number(c.match(re)?.[1] ?? 0));
  return `${year}-${prefix}-${String(Math.max(0, ...nums) + 1).padStart(3, '0')}`;
}

export function layerByName(name: string): Layer | undefined {
  return activeMap().layers.find((l) => l.name === name);
}

/// I codici del layer a cui rimanda un campo (survey_unit → Survey units…), dal più recente.
export function relationCodes(field: string): string[] | null {
  const target = RELATIONS[field] ? layerByName(RELATIONS[field]) : undefined;
  if (!target) return null;
  const col = target.dataset.fields.findIndex((f) => f.name === 'code');
  if (col < 0) return null;
  return [...target.dataset.features]
    .sort((a, b) => b.id - a.id)
    .map((f) => attrToJs(f.attrs[col]))
    .filter((c): c is string => typeof c === 'string' && c !== '');
}

type LngLat = { x: number; y: number };

/// Un punto rappresentativo: il punto stesso, il primo vertice di una linea, la media dei
/// vertici di un poligono.
function representativePoint(geometry: unknown): LngLat | null {
  const g = geometry as { Point?: LngLat; Line?: LngLat[][]; Polygon?: LngLat[][][] } | undefined;
  if (g?.Point) return g.Point;
  if (g?.Line?.[0]?.[0]) return g.Line[0][0];
  const ring = g?.Polygon?.[0]?.[0];
  if (ring?.length) {
    const pts = ring.slice(0, -1).length ? ring.slice(0, -1) : ring;
    return { x: pts.reduce((s, p) => s + p.x, 0) / pts.length, y: pts.reduce((s, p) => s + p.y, 0) / pts.length };
  }
  return null;
}

function inRing(ring: LngLat[], p: LngLat) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [a, b] = [ring[i], ring[j]];
    if (a.y > p.y !== b.y > p.y && p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x) inside = !inside;
  }
  return inside;
}

/// I campi di collegamento compilati dalla posizione: il codice dell'UR o dell'UT in cui cade
/// l'elemento (solo verso layer di poligoni).
export function spatialLinks(geometry: unknown): Record<string, string> {
  const p = representativePoint(geometry);
  const out: Record<string, string> = {};
  if (!p || !current) return out;
  for (const [field, layerName] of Object.entries(RELATIONS)) {
    const target = layerByName(layerName);
    if (target?.dataset.geometry_type !== 'Polygon') continue;
    const col = target.dataset.fields.findIndex((f) => f.name === 'code');
    if (col < 0) continue;
    const hit = target.dataset.features.find((f) =>
      ((f.geometry as { Polygon?: LngLat[][][] })?.Polygon ?? []).some((poly) => poly[0] && inRing(poly[0], p) && !poly.slice(1).some((hole) => inRing(hole, p))),
    );
    const code = hit ? attrToJs(hit.attrs[col]) : null;
    if (typeof code === 'string' && code) out[field] = code;
  }
  return out;
}

/// Superficie di un poligono in m²: nel sistema del progetto se è metrico, altrimenti con una
/// proiezione locale (errore trascurabile per un campo o un sito).
export function polygonArea(geometry: unknown): number | null {
  const polys = (geometry as { Polygon?: LngLat[][][] } | undefined)?.Polygon;
  if (!polys?.length) return null;
  const code = currentCrs();
  const metric = code != null && !crsSystem(code)?.geographic;
  const ringArea = (ring: LngLat[]) => {
    const lat0 = (ring[0].y * Math.PI) / 180;
    const pts = ring.map((p) => {
      if (metric) {
        const c = fromWgs84(code!, p.x, p.y);
        return [c.x, c.y];
      }
      return [p.x * 111320 * Math.cos(lat0), p.y * 110540];
    });
    let s = 0;
    for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) s += (pts[j][0] + pts[i][0]) * (pts[j][1] - pts[i][1]);
    return Math.abs(s / 2);
  };
  const total = polys.reduce((sum, poly) => sum + ringArea(poly[0]) - poly.slice(1).reduce((h, r) => h + ringArea(r), 0), 0);
  return Math.round(total * 10) / 10;
}

/// La posizione di un record compilato da tabella: quella del sacchetto collegato, altrimenti
/// il centro della mappa.
export function tableGeometry(layer: Layer, attrs: Attr[]): unknown {
  const bagCol = layer.dataset.fields.findIndex((f) => f.name === 'bag');
  const bagCode = bagCol >= 0 ? attrToJs(attrs[bagCol]) : null;
  const bags = layerByName('Bags');
  if (bags && bagCode) {
    const col = bags.dataset.fields.findIndex((f) => f.name === 'code');
    const bag = bags.dataset.features.find((f) => attrToJs(f.attrs[col]) === bagCode);
    const p = representativePoint(bag?.geometry);
    if (p) return { Point: { x: p.x, y: p.y } };
  }
  const c = map.getCenter();
  return { Point: { x: c.lng, y: c.lat } };
}

/// Elenco dei record di un layer, con ricerca testuale istantanea e salto sulla mappa.
export function showTable(layerId: number) {
  const layer = findLayer(layerId);
  // Punti del rilievo: tabella con coordinate, ricerca e ordinamento.
  if (isTopoPoints(layer)) return showPointsTable(layerId);
  const fields = layer.dataset.fields;
  const codeCol = fields.findIndex((f) => f.name === 'code' || f.name === 'name');
  const summary = (attrs: Attr[]) =>
    fields
      .map((f, i) => (i === codeCol || isPhotoField(f) ? null : attrToJs(attrs[i])))
      .filter((v) => v != null && v !== '')
      .slice(0, 3)
      .join(' · ');
  const allRows = [...layer.dataset.features].sort((a, b) => b.id - a.id);
  const sheet = openSheet(
    `<div class="sheet-head"><div><div class="eyebrow" id="tbl-count">${allRows.length} records</div><h2>${esc(layer.name)}</h2></div>
      <button class="icon-btn" data-close>${icon('x')}</button></div>
    <div class="field"><input id="tbl-search" placeholder="Search in ${esc(layer.name)}…" autocomplete="off"></div>
    <button class="btn primary wide" id="tbl-new">${icon('plus')} New record</button>
    <div id="tbl-list"></div>`,
    true,
  );
  sheet.querySelector<HTMLElement>('[data-close]')!.onclick = closeSheet;
  $('#tbl-new', sheet).onclick = () => (TABLE_LAYERS.has(layer.name) ? openForm(layer.id, null, null) : (closeSheet(), startDraw(layer.id)));
  const renderRows = (query: string) => {
    const q = query.trim().toLowerCase();
    const filtered = !q
      ? allRows
      : allRows.filter((f) =>
          f.attrs.some((a) => {
            const v = attrToJs(a);
            return v != null && String(v).toLowerCase().includes(q);
          }),
        );
    $('#tbl-count', sheet).textContent = q ? `${filtered.length} of ${allRows.length} records` : `${allRows.length} records`;
    $('#tbl-list', sheet).innerHTML = filtered.length
      ? `<ul class="list cards">${filtered
          .map(
            (f) => `<li>
              <button data-row="${f.id}"><span>${esc((codeCol >= 0 && attrToJs(f.attrs[codeCol])) || `Record ${f.id}`)}</span><small>${esc(summary(f.attrs))}</small></button>
              <div class="row-actions"><button class="link" data-zoom="${f.id}">Show on map</button></div>
            </li>`,
          )
          .join('')}</ul>`
      : '<p class="muted">No matching records.</p>';
    sheet.querySelectorAll<HTMLElement>('[data-row]').forEach((b) => {
      b.onclick = () => openForm(layer.id, Number(b.dataset.row));
    });
    sheet.querySelectorAll<HTMLElement>('[data-zoom]').forEach((b) => {
      b.onclick = () => {
        const feat = layer.dataset.features.find((x) => x.id === Number(b.dataset.zoom));
        const p = representativePoint(feat?.geometry);
        if (p) map.flyTo({ center: [p.x, p.y], zoom: Math.max(map.getZoom(), 18), duration: 250 });
        closeSheet();
      };
    });
  };
  $<HTMLInputElement>('#tbl-search', sheet).oninput = (ev) => renderRows((ev.target as HTMLInputElement).value);
  renderRows('');
}

/// Ricerca globale su tutti i layer del progetto aperto.
export function showGlobalSearch() {
  if (!current) return;
  const layers = activeMap().layers.filter((l) => l.dataset.geometry_type !== 'None');
  const sheet = openSheet(
    `<div class="sheet-head"><div><div class="eyebrow">All layers</div><h2>Search features</h2></div>
      <button class="icon-btn" data-close>${icon('x')}</button></div>
    <div class="field"><input id="gs-q" placeholder="Type code, name, note…" autocomplete="off"></div>
    <div id="gs-out"></div>`,
    true,
  );
  sheet.querySelector<HTMLElement>('[data-close]')!.onclick = closeSheet;
  const input = $<HTMLInputElement>('#gs-q', sheet);
  const run = () => {
    const q = input.value.trim().toLowerCase();
    const hits: { layer: Layer; fid: number; title: string; sub: string; pt: LngLat | null }[] = [];
    for (const l of layers) {
      const titleCol = l.dataset.fields.findIndex((f) => f.name === 'name' || f.name === 'code');
      for (const f of l.dataset.features) {
        const vals = f.attrs.map((a) => attrToJs(a)).filter((v) => v != null && v !== '');
        if (q && !vals.some((v) => String(v).toLowerCase().includes(q)) && !l.name.toLowerCase().includes(q)) continue;
        hits.push({
          layer: l,
          fid: f.id,
          title: String((titleCol >= 0 && attrToJs(f.attrs[titleCol])) || `${l.name} #${f.id}`),
          sub: `${l.name} · ${vals.slice(0, 3).join(' · ')}`,
          pt: representativePoint(f.geometry),
        });
        if (hits.length >= 80) break;
      }
      if (hits.length >= 80) break;
    }
    $('#gs-out', sheet).innerHTML = hits.length
      ? `<ul class="list cards">${hits
          .map(
            (h, i) => `<li>
              <button data-gs-open="${i}"><span>${esc(h.title)}</span><small>${esc(h.sub)}</small></button>
              ${h.pt ? `<div class="row-actions"><button class="link" data-gs-zoom="${i}">Zoom</button></div>` : ''}
            </li>`,
          )
          .join('')}</ul>`
      : '<p class="muted">No matching features.</p>';
    sheet.querySelectorAll<HTMLElement>('[data-gs-open]').forEach((b) => {
      const h = hits[Number(b.dataset.gsOpen)];
      b.onclick = () => openForm(h.layer.id, h.fid);
    });
    sheet.querySelectorAll<HTMLElement>('[data-gs-zoom]').forEach((b) => {
      const h = hits[Number(b.dataset.gsZoom)];
      b.onclick = () => {
        if (h.pt) map.flyTo({ center: [h.pt.x, h.pt.y], zoom: Math.max(map.getZoom(), 18), duration: 250 });
        closeSheet();
      };
    });
  };
  input.oninput = run;
  run();
  input.focus();
}
