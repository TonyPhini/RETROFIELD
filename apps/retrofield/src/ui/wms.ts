// Layer WMS (Geoportale Nazionale, Catasto, ortofoto regionali, server personalizzati)
// sovrapposti alla mappa tramite tile {bbox-epsg-3857} supportate nativamente da MapLibre GL.

import { $, esc, icon } from './dom';
import { map } from './map';
import { closeSheet, openSheet, toast } from './sheet';

export interface WmsLayerConfig {
  id: string;
  name: string;
  url: string; // URL completo GetMap con BBOX={bbox-epsg-3857} oppure template {z}/{x}/{y}
  enabled: boolean;
  opacity: number;
}

const WMS_KEY = 'retrofield.wms';

export const WMS_PRESETS: Omit<WmsLayerConfig, 'enabled'>[] = [
  {
    id: 'catasto-it',
    name: 'Catasto Italia (Agenzia Entrate)',
    url: 'https://wms.cartografia.agenziaentrate.gov.it/inspire/wms/ows01.php?SERVICE=WMS&VERSION=1.3.0&REQUEST=GetMap&LAYERS=CP.CadastralParcel,fabbricati,strade,acque&STYLES=&CRS=EPSG:3857&BBOX={bbox-epsg-3857}&WIDTH=256&HEIGHT=256&FORMAT=image/png&TRANSPARENT=TRUE',
    opacity: 0.75,
  },
  {
    id: 'pcn-ortofoto',
    name: 'Geoportale Nazionale (Ortofoto 2012)',
    url: 'https://wms.pcn.minambiente.it/ogc?map=/ms_ogc/WMS_v1.3/raster/ortofoto_colore_12.map&SERVICE=WMS&VERSION=1.3.0&REQUEST=GetMap&LAYERS=OI.ORTOIMMAGINI.2012&STYLES=&CRS=EPSG:3857&BBOX={bbox-epsg-3857}&WIDTH=256&HEIGHT=256&FORMAT=image/jpeg',
    opacity: 1,
  },
  {
    id: 'opentopomap',
    name: 'OpenTopoMap (Curve di livello)',
    url: 'https://tile.opentopomap.org/{z}/{x}/{y}.png',
    opacity: 0.85,
  },
];

export function loadWmsLayers(): WmsLayerConfig[] {
  try {
    const raw = localStorage.getItem(WMS_KEY);
    if (raw) {
      const list = JSON.parse(raw) as WmsLayerConfig[];
      if (Array.isArray(list) && list.length) return list;
    }
  } catch {
    /* ignore */
  }
  return WMS_PRESETS.map((p) => ({ ...p, enabled: false }));
}

function saveWmsLayers(list: WmsLayerConfig[]) {
  try {
    localStorage.setItem(WMS_KEY, JSON.stringify(list));
  } catch {
    /* ignore */
  }
}

/// Costruisce un URL WMS GetMap EPSG:3857 a partire dall'endpoint base e dai nomi dei layer.
export function buildWmsTileUrl(baseUrl: string, layers: string, version: '1.1.1' | '1.3.0' = '1.3.0'): string {
  const sep = baseUrl.includes('?') ? (baseUrl.endsWith('&') || baseUrl.endsWith('?') ? '' : '&') : '?';
  const crsParam = version === '1.3.0' ? 'CRS=EPSG:3857' : 'SRS=EPSG:3857';
  return `${baseUrl}${sep}SERVICE=WMS&VERSION=${version}&REQUEST=GetMap&LAYERS=${encodeURIComponent(layers)}&STYLES=&${crsParam}&BBOX={bbox-epsg-3857}&WIDTH=256&HEIGHT=256&FORMAT=image/png&TRANSPARENT=TRUE`;
}

/// Applica tutti i layer WMS attivi sulla mappa MapLibre subito sopra gli sfondi.
export function syncWmsOnMap() {
  if (!map.isStyleLoaded()) return;
  const style = map.getStyle();
  if (!style) return;
  for (const l of style.layers) {
    if (l.id.startsWith('rf-wms-')) map.removeLayer(l.id);
  }
  for (const s of Object.keys(style.sources)) {
    if (s.startsWith('rf-wms-')) map.removeSource(s);
  }
  // Inserisci sotto il primo layer vettoriale del progetto così i dati restano sempre sopra.
  const firstVector = style.layers.find(
    (l) => l.id.startsWith('rf-l') || l.id.startsWith('rf-track') || l.id.startsWith('rf-sketch'),
  )?.id;

  for (const w of loadWmsLayers()) {
    if (!w.enabled) continue;
    const sid = `rf-wms-${w.id}`;
    map.addSource(sid, { type: 'raster', tiles: [w.url], tileSize: 256 });
    map.addLayer(
      {
        id: sid,
        type: 'raster',
        source: sid,
        paint: { 'raster-opacity': w.opacity },
      },
      firstVector,
    );
  }
}

export function activeWmsCount(): number {
  return loadWmsLayers().filter((w) => w.enabled).length;
}

export function showWmsManager() {
  const list = loadWmsLayers();
  const sheet = openSheet(
    `<div class="sheet-head"><div><div class="eyebrow">External raster overlays</div><h2>WMS &amp; Custom layers</h2></div>
      <button class="icon-btn" data-close>${icon('x')}</button></div>
    <p class="muted">Toggle national/regional WMS overlays or add any WMS 1.3.0 / XYZ service.</p>
    <ul class="list toggles">${list
      .map(
        (w, idx) => `<li>
          <label><input type="checkbox" data-wms-on="${idx}" ${w.enabled ? 'checked' : ''}>
          <span>${esc(w.name)}</span>
          <small>${Math.round(w.opacity * 100)}%</small></label>
          <div class="row-actions">
            <input type="range" min="20" max="100" value="${Math.round(w.opacity * 100)}" data-wms-op="${idx}" style="width:120px">
            ${!WMS_PRESETS.some((p) => p.id === w.id) ? `<button class="link danger" data-wms-del="${idx}">Delete</button>` : ''}
          </div>
        </li>`,
      )
      .join('')}</ul>
    <h3>Add custom WMS</h3>
    <form id="wms-add-form">
      <div class="field"><label for="wms-name">Name</label><input id="wms-name" placeholder="Regional CTR / Orthophoto" required></div>
      <div class="field"><label for="wms-url">WMS Base URL</label><input id="wms-url" placeholder="https://geoportale.regione.../wms" autocapitalize="off" required></div>
      <div class="field"><label for="wms-layers">Layer name(s)</label><input id="wms-layers" placeholder="ctr_10k,ortofoto" autocapitalize="off" required></div>
      <button class="btn primary wide" type="submit">${icon('plus')} Add WMS overlay</button>
    </form>`,
    true,
  );
  sheet.querySelector<HTMLElement>('[data-close]')!.onclick = closeSheet;
  sheet.querySelectorAll<HTMLInputElement>('[data-wms-on]').forEach((cb) => {
    cb.onchange = () => {
      list[Number(cb.dataset.wmsOn)].enabled = cb.checked;
      saveWmsLayers(list);
      syncWmsOnMap();
    };
  });
  sheet.querySelectorAll<HTMLInputElement>('[data-wms-op]').forEach((rng) => {
    rng.oninput = () => {
      const idx = Number(rng.dataset.wmsOp);
      list[idx].opacity = Number(rng.value) / 100;
      saveWmsLayers(list);
      const id = `rf-wms-${list[idx].id}`;
      if (map.getLayer(id)) map.setPaintProperty(id, 'raster-opacity', list[idx].opacity);
    };
  });
  sheet.querySelectorAll<HTMLElement>('[data-wms-del]').forEach((btn) => {
    btn.onclick = () => {
      list.splice(Number(btn.dataset.wmsDel), 1);
      saveWmsLayers(list);
      syncWmsOnMap();
      showWmsManager();
    };
  });
  $<HTMLFormElement>('#wms-add-form', sheet).onsubmit = (ev) => {
    ev.preventDefault();
    const name = $<HTMLInputElement>('#wms-name', sheet).value.trim();
    const base = $<HTMLInputElement>('#wms-url', sheet).value.trim();
    const layers = $<HTMLInputElement>('#wms-layers', sheet).value.trim();
    if (!name || !base || !layers) return;
    const url = base.includes('{bbox-epsg-3857}') || base.includes('{z}') ? base : buildWmsTileUrl(base, layers);
    list.push({ id: `custom-${Date.now()}`, name, url, enabled: true, opacity: 0.85 });
    saveWmsLayers(list);
    syncWmsOnMap();
    toast(`WMS “${name}” added`);
    showWmsManager();
  };
}

window.addEventListener('rf:rendered', syncWmsOnMap);
