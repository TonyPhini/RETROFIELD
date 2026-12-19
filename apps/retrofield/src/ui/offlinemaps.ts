import {
  areas,
  clearTiles,
  countTiles,
  downloadArea,
  formatBytes,
  isOnlineOnly,
  isOsm,
  MAX_AREA_TILES,
  storageUsed,
} from '../offline';
import { deleteLocalMap, importLocalMap, listLocalMaps, setLocalMapEnabled, syncLocalMapsOnMap } from '../localtiles';

import { $, esc, icon } from './dom';
import { map, OSM_URL } from './map';
import { askConfirm, closeSheet, openSheet, toast } from './sheet';
import { activeMap, basemap, current } from './state';

// --- mappe offline ---------------------------------------------------------

let tileDownload: AbortController | null = null;

/// Lo sfondo visibile adesso: quello che si scarica.
function currentBasemap(): { name: string; url: string; maxZoom: number } | null {
  if (basemap === -1) return { name: 'OpenStreetMap', url: OSM_URL, maxZoom: 19 };
  const t = (activeMap().tiles ?? []).filter((t) => t.kind === 'raster' && t.url.includes('{z}'))[basemap];
  return t ? { name: t.name, url: t.url, maxZoom: t.maxZoom ?? 19 } : null;
}

export async function showOfflineMaps() {
  if (!current) return;
  const src = currentBasemap();
  const b = map.getBounds();
  const bbox: [number, number, number, number] = [b.getWest(), b.getSouth(), b.getEast(), b.getNorth()];
  const minZoom = Math.min(12, Math.floor(map.getZoom()));
  const maxZoom = src?.maxZoom ?? 19;
  // Sfondi che arrivano solo fino a zoom 14 o meno: si propone il loro massimo.
  const zooms = [15, 16, 17, 18, 19].filter((z) => z >= minZoom && z <= maxZoom);
  if (!zooms.length) zooms.push(Math.max(minZoom, maxZoom));
  const saved = (await areas.all()).sort((a, b) => b.created - a.created);
  const localMaps = await listLocalMaps();
  const sheet = openSheet(`
    <div class="sheet-head"><div><div class="eyebrow">${esc(src?.name ?? 'No basemap')}</div><h2>Offline maps</h2></div>
      <button class="icon-btn" data-close>${icon('x')}</button></div>
    <p class="muted">Every map tile you look at while online is kept on this device. To prepare a day in the field,
    download the area on screen now, at the detail you need.</p>
    ${
      !src
        ? '<p class="muted">Choose a basemap first (Layers → Basemap).</p>'
        : isOnlineOnly(src.url)
          ? '<p class="warn">The Esri satellite basemap is online only: its terms of use do not allow saving it on the device. For work without a connection, import your own map below (for example a drone or regional orthophoto with an open licence).</p>'
          : isOsm(src.url)
          ? '<p class="warn">OpenStreetMap does not allow bulk downloads: only the tiles you look at are kept. For a whole area, import your own map below.</p>'
          : `<div class="field"><label for="om-zoom">Detail up to zoom<small id="om-count"></small></label><select id="om-zoom">${zooms
              .map((z) => `<option value="${z}"${z === Math.min(18, zooms[zooms.length - 1]) ? ' selected' : ''}>${z}${z >= 18 ? ' (single finds)' : z >= 16 ? ' (fields)' : ''}</option>`)
              .join('')}</select></div>
            <div id="om-progress" class="muted"></div>
            <button class="btn primary wide" id="om-download">${icon('check')} Download the area on screen</button>`
    }
    <h3>Local offline maps (PMTiles / MBTiles)</h3>
    <p class="muted">Load your own drone orthophoto, IGM or CTR archive for 100% offline use.</p>
    <label class="btn wide">${icon('plus')} Import .pmtiles or .mbtiles…<input type="file" accept=".pmtiles,.mbtiles" hidden id="om-local-file"></label>
    ${
      localMaps.length
        ? `<ul class="list toggles" style="margin-top:8px">${localMaps
            .map(
              (m, idx) => `<li>
                <label><input type="checkbox" data-lm-on="${idx}" ${m.enabled ? 'checked' : ''}>
                <span>${esc(m.name)}</span>
                <small>${m.kind.toUpperCase()} · z${m.minZoom}–${m.maxZoom} · ${formatBytes(m.bytes)}</small></label>
                <div class="row-actions">
                  <button class="link" data-lm-go="${idx}">Zoom</button>
                  <button class="link danger" data-lm-del="${idx}">Delete</button>
                </div>
              </li>`,
            )
            .join('')}</ul>`
        : '<p class="muted">No local archives imported.</p>'
    }
    <h3>Downloaded areas</h3>
    ${
      saved.length
        ? `<ul class="list cards">${saved
            .map((a) => `<li><button data-area-go="${esc(a.id)}"><span>${esc(a.name)}</span><small>${esc(a.source)} · zoom ${a.minZoom}–${a.maxZoom} · ${a.tiles} tiles · ${formatBytes(a.bytes)}</small></button>
              <div class="row-actions"><button class="link danger" data-area-del="${esc(a.id)}">Delete</button></div></li>`)
            .join('')}</ul>`
        : '<p class="muted">None yet.</p>'
    }
    <p class="muted" id="om-storage"></p>
    <button class="btn wide danger" id="om-clear">Delete all saved maps</button>`);
  sheet.querySelector<HTMLElement>('[data-close]')!.onclick = () => {
    tileDownload?.abort();
    closeSheet();
  };
  $<HTMLInputElement>('#om-local-file', sheet).onchange = async (ev) => {
    const f = (ev.target as HTMLInputElement).files?.[0];
    if (!f) return;
    try {
      toast(`Importing ${f.name}…`, 15000);
      const entry = await importLocalMap(f);
      await syncLocalMapsOnMap(map);
      map.fitBounds([[entry.bounds[0], entry.bounds[1]], [entry.bounds[2], entry.bounds[3]]], { padding: 30, duration: 0 });
      toast(`Offline map “${entry.name}” loaded`);
      showOfflineMaps();
    } catch (e) {
      toast((e as Error).message, 6000);
    }
  };
  sheet.querySelectorAll<HTMLInputElement>('[data-lm-on]').forEach((cb) => {
    cb.onchange = async () => {
      const m = localMaps[Number(cb.dataset.lmOn)];
      await setLocalMapEnabled(m, cb.checked);
      await syncLocalMapsOnMap(map);
    };
  });
  sheet.querySelectorAll<HTMLElement>('[data-lm-go]').forEach((btn) => {
    btn.onclick = () => {
      const m = localMaps[Number(btn.dataset.lmGo)];
      closeSheet();
      map.fitBounds([[m.bounds[0], m.bounds[1]], [m.bounds[2], m.bounds[3]]], { padding: 30, duration: 0 });
    };
  });
  sheet.querySelectorAll<HTMLElement>('[data-lm-del]').forEach((btn) => {
    btn.onclick = async () => {
      const m = localMaps[Number(btn.dataset.lmDel)];
      if (!(await askConfirm(`Delete local map “${m.name}”?`, 'Delete', true))) return;
      await deleteLocalMap(m);
      await syncLocalMapsOnMap(map);
      showOfflineMaps();
    };
  });
  storageUsed().then((s) => {
    const el = document.getElementById('om-storage');
    if (el && s) el.textContent = `RETROFIELD uses ${s} on this device (projects, photos and maps).`;
  });
  sheet.querySelectorAll<HTMLElement>('[data-area-go]').forEach((btn) => {
    btn.onclick = () => {
      const a = saved.find((x) => x.id === btn.dataset.areaGo)!;
      closeSheet();
      map.fitBounds([[a.bbox[0], a.bbox[1]], [a.bbox[2], a.bbox[3]]], { duration: 0 });
    };
  });
  sheet.querySelectorAll<HTMLElement>('[data-area-del]').forEach((btn) => {
    btn.onclick = async () => {
      const a = saved.find((x) => x.id === btn.dataset.areaDel)!;
      if (!(await askConfirm(`Delete the offline map “${a.name}”?`, 'Delete', true))) return;
      await areas.remove(a);
      showOfflineMaps();
    };
  });
  $('#om-clear', sheet).onclick = async () => {
    if (!(await askConfirm('Delete all saved map tiles from this device? Projects and photos are kept.', 'Delete', true))) return;
    await clearTiles();
    toast('Saved maps deleted');
    showOfflineMaps();
  };
  const zoomSel = sheet.querySelector<HTMLSelectElement>('#om-zoom');
  if (!src || !zoomSel) return;
  const count = () => countTiles(bbox, minZoom, Number(zoomSel.value));
  const showCount = () => {
    const n = count();
    // Una tile satellitare pesa in media 15–30 kB.
    $('#om-count', sheet).textContent = `${n} tiles, about ${formatBytes(n * 22e3)}${n > MAX_AREA_TILES ? ` · too many: zoom in or lower the detail (max ${MAX_AREA_TILES})` : ''}`;
  };
  zoomSel.onchange = showCount;
  showCount();
  $('#om-download', sheet).onclick = async () => {
    if (tileDownload) {
      tileDownload.abort();
      return;
    }
    if (count() > MAX_AREA_TILES) return toast(`Too many tiles: zoom in on a smaller area or lower the detail (max ${MAX_AREA_TILES})`);
    navigator.storage?.persist?.().catch(() => undefined);
    tileDownload = new AbortController();
    const button = $('#om-download', sheet);
    button.textContent = 'Stop';
    const progress = $('#om-progress', sheet);
    try {
      const a = await downloadArea(
        {
          id: `${Date.now()}`,
          name: `${current!.title} · ${new Date().toISOString().slice(0, 10)}`,
          source: src.name,
          url: src.url,
          bbox,
          minZoom,
          maxZoom: Number(zoomSel.value),
        },
        (done, total) => (progress.textContent = `Downloading… ${done} / ${total}`),
        tileDownload.signal,
      );
      toast(`Offline map saved: ${a.tiles} tiles, ${formatBytes(a.bytes)}`);
      tileDownload = null;
      // Il pannello si aggiorna solo se è ancora aperto (chiuso col tocco fuori, lo scaricamento
      // continua e alla fine resta solo l'avviso).
      if (sheet.isConnected && !sheet.hidden && sheet.querySelector('#om-download')) showOfflineMaps();
    } catch (e) {
      tileDownload = null;
      progress.textContent = '';
      button.innerHTML = `${icon('check')} Download the area on screen`;
      toast((e as Error).message, 5000);
    }
  };
}
