// Mappe offline: le tile degli sfondi si salvano nel telefono (IndexedDB) e la mappa le
// legge da lì quando non c'è rete. Due modi:
// - ogni tile vista con la rete resta salvata (come la cache di un browser);
// - «scarica quest'area»: tutte le tile di un riquadro fino a uno zoom scelto.
//
// MapLibre chiede le tile con l'indirizzo `rfcache://<indirizzo vero>`: il protocollo
// risponde con la copia salvata o, se manca, la scarica e la salva.
//
// OpenStreetMap vieta lo scaricamento massivo (tile usage policy): per OSM solo la cache
// delle tile viste. Le immagini di Esri (World Imagery) sono solo online: le condizioni d'uso
// di Esri non permettono di salvarle per l'uso offline, quindi non passano dalla cache e non si
// scaricano. Per gli altri sfondi l'area scaricabile ha un limite di tile.

import * as maplibregl from 'maplibre-gl';

export const PROTOCOL = 'rfcache';
export const MAX_AREA_TILES = 4000;

export interface OfflineArea {
  id: string;
  name: string;
  source: string;
  url: string;
  bbox: [number, number, number, number];
  minZoom: number;
  maxZoom: number;
  tiles: number;
  bytes: number;
  created: number;
}

let dbp: Promise<IDBDatabase> | null = null;

function db(): Promise<IDBDatabase> {
  dbp ??= new Promise((resolve, reject) => {
    const req = indexedDB.open('retrofield-tiles', 1);
    req.onupgradeneeded = () => {
      req.result.createObjectStore('tiles');
      req.result.createObjectStore('areas', { keyPath: 'id' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbp;
}

async function run<T>(store: string, mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const s = (await db()).transaction(store, mode).objectStore(store);
  return new Promise((resolve, reject) => {
    const req = fn(s);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

const getTile = (url: string) => run<Blob | undefined>('tiles', 'readonly', (s) => s.get(url));
const putTile = (url: string, blob: Blob) => run('tiles', 'readwrite', (s) => s.put(blob, url));

export const areas = {
  all: () => run<OfflineArea[]>('areas', 'readonly', (s) => s.getAll()),
  put: (a: OfflineArea) => run('areas', 'readwrite', (s) => s.put(a)),
  remove: async (a: OfflineArea) => {
    for (const [z, x, y] of tilesIn(a.bbox, a.minZoom, a.maxZoom)) await run('tiles', 'readwrite', (s) => s.delete(tileUrl(a.url, z, x, y)));
    await run('areas', 'readwrite', (s) => s.delete(a.id));
  },
};

/// Cancella tutte le tile salvate, anche quelle viste con la rete.
export async function clearTiles() {
  await run('tiles', 'readwrite', (s) => s.clear());
  await run('areas', 'readwrite', (s) => s.clear());
}

export function isOsm(url: string) {
  return /openstreetmap\.org/.test(url);
}

/// Sfondi solo online: non si salvano nel telefono (condizioni d'uso di Esri).
export function isOnlineOnly(url: string) {
  return /(^|[/.])arcgis(online)?\.com\//i.test(url);
}

/// Toglie dal telefono le tile e le aree salvate di sfondi solo online (copie fatte dalle
/// versioni precedenti, quando anche Esri passava dalla cache).
export async function purgeOnlineOnly() {
  const s = (await db()).transaction('tiles', 'readwrite').objectStore('tiles');
  await new Promise<void>((resolve, reject) => {
    const req = s.openCursor();
    req.onsuccess = () => {
      const c = req.result;
      if (!c) return resolve();
      if (isOnlineOnly(String(c.key))) c.delete();
      c.continue();
    };
    req.onerror = () => reject(req.error);
  });
  for (const a of await areas.all()) if (isOnlineOnly(a.url)) await run('areas', 'readwrite', (st) => st.delete(a.id));
}

export function tileUrl(template: string, z: number, x: number, y: number) {
  return template.replace('{z}', String(z)).replace('{x}', String(x)).replace('{y}', String(y));
}

function lonToX(lon: number, z: number) {
  return Math.floor(((lon + 180) / 360) * 2 ** z);
}

function latToY(lat: number, z: number) {
  const r = (lat * Math.PI) / 180;
  return Math.floor(((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * 2 ** z);
}

/// Le tile (z, x, y) che coprono il riquadro [ovest, sud, est, nord] da minZoom a maxZoom.
export function* tilesIn(bbox: [number, number, number, number], minZoom: number, maxZoom: number) {
  for (let z = minZoom; z <= maxZoom; z++) {
    const [x0, x1] = [lonToX(bbox[0], z), lonToX(bbox[2], z)];
    const [y0, y1] = [latToY(bbox[3], z), latToY(bbox[1], z)];
    for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) yield [z, x, y] as const;
  }
}

export function countTiles(bbox: [number, number, number, number], minZoom: number, maxZoom: number) {
  let n = 0;
  for (let z = minZoom; z <= maxZoom; z++)
    n += (lonToX(bbox[2], z) - lonToX(bbox[0], z) + 1) * (latToY(bbox[1], z) - latToY(bbox[3], z) + 1);
  return n;
}

/// Scarica le tile di un'area, sei alla volta; quelle già salvate si saltano.
export async function downloadArea(
  area: Omit<OfflineArea, 'tiles' | 'bytes' | 'created'>,
  onProgress: (done: number, total: number) => void,
  signal: AbortSignal,
): Promise<OfflineArea> {
  if (isOnlineOnly(area.url) || isOsm(area.url)) throw new Error('This basemap cannot be downloaded for offline use');
  const list = [...tilesIn(area.bbox, area.minZoom, area.maxZoom)];
  let done = 0;
  let bytes = 0;
  let failed = 0;
  let next = 0;
  const worker = async () => {
    while (next < list.length && !signal.aborted) {
      const [z, x, y] = list[next++];
      const url = tileUrl(area.url, z, x, y);
      try {
        let blob = await getTile(url);
        if (!blob) {
          const res = await fetch(url, { signal });
          if (!res.ok) throw new Error(String(res.status));
          blob = await res.blob();
          await putTile(url, blob);
        }
        bytes += blob.size;
      } catch {
        if (signal.aborted) return;
        failed++;
      }
      onProgress(++done, list.length);
    }
  };
  await Promise.all(Array.from({ length: 6 }, worker));
  if (signal.aborted) throw new Error('Download stopped');
  if (failed > list.length / 10) throw new Error(`${failed} of ${list.length} tiles could not be downloaded`);
  const saved: OfflineArea = { ...area, tiles: list.length - failed, bytes, created: Date.now() };
  await areas.put(saved);
  return saved;
}

/// Gli sfondi registrati: dal modello dell'indirizzo si ricavano z, x, y di una tile.
const templates = new Map<string, RegExp>();

function parseTile(url: string): { template: string; z: number; x: number; y: number } | null {
  for (const [template, re] of templates) {
    const m = url.match(re);
    if (m?.groups) return { template, z: Number(m.groups.z), x: Number(m.groups.x), y: Number(m.groups.y) };
  }
  return null;
}

/// Senza rete e senza la tile: si ingrandisce la parte giusta di una tile salvata dei livelli
/// sopra (fino a 6), così la mappa è meno nitida ma non vuota.
async function fromParent(url: string): Promise<ArrayBuffer | null> {
  const t = parseTile(url);
  if (!t) return null;
  for (let up = 1; up <= Math.min(6, t.z); up++) {
    const [pz, px, py] = [t.z - up, t.x >> up, t.y >> up];
    const parent = await getTile(tileUrl(t.template, pz, px, py)).catch(() => undefined);
    if (!parent) continue;
    const img = await createImageBitmap(parent);
    const n = 2 ** up;
    const size = img.width / n;
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 256;
    canvas.getContext('2d')!.drawImage(img, (t.x - px * n) * size, (t.y - py * n) * size, size, size, 0, 0, 256, 256);
    const blob = await new Promise<Blob | null>((r) => canvas.toBlob(r, 'image/png'));
    return blob ? blob.arrayBuffer() : null;
  }
  return null;
}

/// Le tile passano da qui: prima la copia salvata, poi la rete (e la copia si salva), infine
/// senza rete una tile dei livelli sopra ingrandita.
export function registerProtocol() {
  purgeOnlineOnly().catch(() => {
    /* niente da togliere o archivio non disponibile */
  });
  maplibregl.addProtocol(PROTOCOL, async (params, abort) => {
    const url = params.url.slice(PROTOCOL.length + 3);
    const saved = await getTile(url).catch(() => undefined);
    if (saved) return { data: await saved.arrayBuffer() };
    try {
      const res = await fetch(url, { signal: abort.signal });
      if (!res.ok) throw new Error(`Tile ${res.status}`);
      const blob = await res.blob();
      putTile(url, blob).catch(() => {
        /* spazio esaurito: la tile si mostra comunque */
      });
      return { data: await blob.arrayBuffer() };
    } catch (e) {
      if (abort.signal.aborted) throw e;
      const data = await fromParent(url);
      if (data) return { data };
      throw e;
    }
  });
}

/// L'indirizzo da dare a MapLibre per uno sfondo che passa dalla cache.
export function cached(template: string) {
  if (isOnlineOnly(template)) return template;
  if (!templates.has(template)) {
    const re = template
      .replace(/[.*+?^$()|[\]\\]/g, '\\$&')
      .replace('{z}', '(?<z>\\d+)')
      .replace('{x}', '(?<x>\\d+)')
      .replace('{y}', '(?<y>\\d+)');
    templates.set(template, new RegExp(`^${re}$`));
  }
  return `${PROTOCOL}://${template}`;
}

export async function storageUsed(): Promise<string> {
  const est = await navigator.storage?.estimate?.().catch(() => undefined);
  return est?.usage != null ? formatBytes(est.usage) : '';
}

export function formatBytes(n: number) {
  return n > 1e9 ? `${(n / 1e9).toFixed(1)} GB` : n > 1e6 ? `${(n / 1e6).toFixed(0)} MB` : `${Math.max(1, Math.round(n / 1e3))} kB`;
}
