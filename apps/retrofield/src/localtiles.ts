// Mappe offline locali PMTiles v3 (in puro TypeScript, 100% offline su browser/iOS/Android)
// e MBTiles (via SQLite nativo dentro Tauri su iOS/Android).
// Le tile sono servite a MapLibre tramite il protocollo `rflocal://<id>/{z}/{x}/{y}`.

import * as maplibregl from 'maplibre-gl';
import { inApp } from './api';
import { invoke } from './invoke';

export const LOCAL_PROTOCOL = 'rflocal';

export interface LocalMapEntry {
  id: string;
  name: string;
  kind: 'pmtiles' | 'mbtiles';
  minZoom: number;
  maxZoom: number;
  bounds: [number, number, number, number];
  bytes: number;
  enabled: boolean;
  created: number;
}

// --- PMTiles v3 header & directory parser ----------------------------------

interface PmHeader {
  rootOffset: number;
  rootLength: number;
  leafOffset: number;
  leafLength: number;
  tileDataOffset: number;
  tileDataLength: number;
  internalCompression: number;
  tileType: number;
  minZoom: number;
  maxZoom: number;
  bounds: [number, number, number, number];
}

interface DirEntry {
  tileId: number;
  offset: number;
  length: number;
  runLength: number;
}

function readVarint(buf: Uint8Array, pos: { i: number }): number {
  let val = 0;
  let shift = 0;
  while (pos.i < buf.length) {
    const b = buf[pos.i++];
    val += (b & 0x7f) * 2 ** shift;
    if ((b & 0x80) === 0) break;
    shift += 7;
  }
  return val;
}

async function maybeGunzip(bytes: Uint8Array, compression: number): Promise<Uint8Array> {
  if (compression !== 2) return bytes;
  if (typeof DecompressionStream === 'undefined') throw new Error('Gzip decompression not supported');
  const ds = new DecompressionStream('gzip');
  const w = ds.writable.getWriter();
  w.write(bytes.slice());
  w.close();
  const ab = await new Response(ds.readable).arrayBuffer();
  return new Uint8Array(ab);
}

export function parsePmHeader(buf: Uint8Array): PmHeader {
  if (buf.byteLength < 127) throw new Error('File too small to be PMTiles');
  const magic = String.fromCharCode(...buf.subarray(0, 7));
  if (magic !== 'PMTiles' || buf[7] !== 3) throw new Error('Only PMTiles v3 archives are supported');
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const u64 = (off: number) => Number(dv.getBigUint64(off, true));
  return {
    rootOffset: u64(8),
    rootLength: u64(16),
    leafOffset: u64(40),
    leafLength: u64(48),
    tileDataOffset: u64(56),
    tileDataLength: u64(64),
    internalCompression: buf[97],
    tileType: buf[99],
    minZoom: buf[100],
    maxZoom: buf[101],
    bounds: [
      dv.getInt32(102, true) / 1e7,
      dv.getInt32(106, true) / 1e7,
      dv.getInt32(110, true) / 1e7,
      dv.getInt32(114, true) / 1e7,
    ],
  };
}

function decodeDirectory(bytes: Uint8Array): DirEntry[] {
  const pos = { i: 0 };
  const n = readVarint(bytes, pos);
  const entries: DirEntry[] = new Array(n);
  let lastId = 0;
  for (let i = 0; i < n; i++) {
    lastId += readVarint(bytes, pos);
    entries[i] = { tileId: lastId, offset: 0, length: 0, runLength: 0 };
  }
  for (let i = 0; i < n; i++) entries[i].runLength = readVarint(bytes, pos);
  for (let i = 0; i < n; i++) entries[i].length = readVarint(bytes, pos);
  for (let i = 0; i < n; i++) {
    const tmp = readVarint(bytes, pos);
    if (tmp === 0 && i > 0) entries[i].offset = entries[i - 1].offset + entries[i - 1].length;
    else entries[i].offset = tmp - 1;
  }
  return entries;
}

/// Converte (z, x, y) in TileID PMTiles v3 (curva di Hilbert).
export function zxyToTileId(z: number, x: number, y: number): number {
  if (z === 0) return 0;
  let base = 0;
  for (let i = 0; i < z; i++) base += 4 ** i;
  let rx = 0, ry = 0, d = 0;
  let tx = x, ty = y;
  const n = 2 ** z;
  for (let s = n / 2; s >= 1; s = Math.floor(s / 2)) {
    rx = (tx & s) > 0 ? 1 : 0;
    ry = (ty & s) > 0 ? 1 : 0;
    d += s * s * ((3 * rx) ^ ry);
    if (ry === 0) {
      if (rx === 1) {
        tx = n - 1 - tx;
        ty = n - 1 - ty;
      }
      const tmp = tx;
      tx = ty;
      ty = tmp;
    }
  }
  return base + d;
}

function findEntry(entries: DirEntry[], tileId: number): DirEntry | null {
  let lo = 0;
  let hi = entries.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const e = entries[mid];
    if (tileId < e.tileId) hi = mid - 1;
    else if (e.runLength > 0 && tileId >= e.tileId + e.runLength) lo = mid + 1;
    else if (e.runLength === 0 && mid + 1 < entries.length && tileId >= entries[mid + 1].tileId) lo = mid + 1;
    else return e;
  }
  return null;
}

async function readPmTile(blob: Blob, header: PmHeader, z: number, x: number, y: number): Promise<ArrayBuffer | null> {
  const tileId = zxyToTileId(z, x, y);
  let dirOff = header.rootOffset;
  let dirLen = header.rootLength;
  for (let depth = 0; depth < 3; depth++) {
    const raw = new Uint8Array(await blob.slice(dirOff, dirOff + dirLen).arrayBuffer());
    const entries = decodeDirectory(await maybeGunzip(raw, header.internalCompression));
    const hit = findEntry(entries, tileId);
    if (!hit) return null;
    if (hit.runLength > 0) {
      const start = header.tileDataOffset + hit.offset;
      return blob.slice(start, start + hit.length).arrayBuffer();
    }
    dirOff = header.leafOffset + hit.offset;
    dirLen = hit.length;
  }
  return null;
}

// --- Archivio IndexedDB per PMTiles locali ---------------------------------

let dbp: Promise<IDBDatabase> | null = null;
function db(): Promise<IDBDatabase> {
  dbp ??= new Promise((resolve, reject) => {
    const req = indexedDB.open('retrofield-localmaps', 1);
    req.onupgradeneeded = () => {
      req.result.createObjectStore('meta', { keyPath: 'id' });
      req.result.createObjectStore('blobs');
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

const pmCache = new Map<string, { blob: Blob; header: PmHeader }>();

export async function listLocalMaps(): Promise<LocalMapEntry[]> {
  const pm = await run<LocalMapEntry[]>('meta', 'readonly', (s) => s.getAll()).catch(() => []);
  if (!inApp) return pm.sort((a, b) => b.created - a.created);
  try {
    const mb = await invoke<Omit<LocalMapEntry, 'kind' | 'enabled'>[]>('mbtiles_list');
    const enabledSet = new Set(loadEnabledIds());
    const mbEntries: LocalMapEntry[] = mb.map((m) => ({
      ...m,
      kind: 'mbtiles',
      enabled: enabledSet.has(m.id),
    }));
    return [...pm, ...mbEntries].sort((a, b) => b.created - a.created);
  } catch {
    return pm.sort((a, b) => b.created - a.created);
  }
}

const ENABLED_MB_KEY = 'retrofield.mbtiles.on';
function loadEnabledIds(): string[] {
  try {
    return JSON.parse(localStorage.getItem(ENABLED_MB_KEY) ?? '[]');
  } catch {
    return [];
  }
}
function saveEnabledIds(ids: string[]) {
  try {
    localStorage.setItem(ENABLED_MB_KEY, JSON.stringify(ids));
  } catch {
    /* ignore */
  }
}

export async function importLocalMap(file: File): Promise<LocalMapEntry> {
  if (/\.mbtiles$/i.test(file.name)) {
    if (!inApp) throw new Error('MBTiles files require the iPhone or Android app (use .pmtiles in the browser)');
    const bytes = new Uint8Array(await file.arrayBuffer());
    const meta = await invoke<Omit<LocalMapEntry, 'kind' | 'enabled'>>('mbtiles_import', bytes, {
      headers: { 'x-name': encodeURIComponent(file.name.replace(/\.mbtiles$/i, '')) },
    });
    const ids = [...new Set([...loadEnabledIds(), meta.id])];
    saveEnabledIds(ids);
    return { ...meta, kind: 'mbtiles', enabled: true };
  }
  const head = new Uint8Array(await file.slice(0, 127).arrayBuffer());
  const header = parsePmHeader(head);
  if (header.tileType === 1) throw new Error('Vector MVT PMTiles are not supported yet; use raster PNG/JPEG/WebP PMTiles');
  const id = `pm-${Date.now()}`;
  const entry: LocalMapEntry = {
    id,
    name: file.name.replace(/\.pmtiles$/i, ''),
    kind: 'pmtiles',
    minZoom: header.minZoom,
    maxZoom: header.maxZoom,
    bounds: header.bounds,
    bytes: file.size,
    enabled: true,
    created: Date.now(),
  };
  await run('blobs', 'readwrite', (s) => s.put(file, id));
  await run('meta', 'readwrite', (s) => s.put(entry));
  pmCache.set(id, { blob: file, header });
  return entry;
}

export async function setLocalMapEnabled(entry: LocalMapEntry, enabled: boolean) {
  if (entry.kind === 'mbtiles') {
    const ids = new Set(loadEnabledIds());
    if (enabled) ids.add(entry.id);
    else ids.delete(entry.id);
    saveEnabledIds([...ids]);
  } else {
    await run('meta', 'readwrite', (s) => s.put({ ...entry, enabled }));
  }
}

export async function deleteLocalMap(entry: LocalMapEntry) {
  if (entry.kind === 'mbtiles') {
    await invoke('mbtiles_delete', { id: entry.id });
    saveEnabledIds(loadEnabledIds().filter((x) => x !== entry.id));
  } else {
    pmCache.delete(entry.id);
    await run('blobs', 'readwrite', (s) => s.delete(entry.id));
    await run('meta', 'readwrite', (s) => s.delete(entry.id));
  }
}

/// Registra il protocollo `rflocal://` su MapLibre una sola volta all'avvio.
let protocolDone = false;
export function registerLocalTileProtocol() {
  if (protocolDone) return;
  protocolDone = true;
  maplibregl.addProtocol(LOCAL_PROTOCOL, async (params) => {
    const raw = params.url.slice(`${LOCAL_PROTOCOL}://`.length);
    const [kind, id, zs, xs, ys] = raw.split('/');
    const [z, x, y] = [Number(zs), Number(xs), Number(ys)];
    if (kind === 'mbtiles') {
      const buf = await invoke<ArrayBuffer>('mbtiles_tile', { id, z, x, y });
      if (!buf || buf.byteLength === 0) throw new Error('Tile not found');
      return { data: buf };
    }
    let cached = pmCache.get(id);
    if (!cached) {
      const blob = await run<Blob | undefined>('blobs', 'readonly', (s) => s.get(id));
      if (!blob) throw new Error('Local map not found');
      const header = parsePmHeader(new Uint8Array(await blob.slice(0, 127).arrayBuffer()));
      cached = { blob, header };
      pmCache.set(id, cached);
    }
    const tile = await readPmTile(cached.blob, cached.header, z, x, y);
    if (!tile) throw new Error('Tile not found');
    return { data: tile };
  });
}

/// Applica le mappe offline locali attive sulla mappa MapLibre.
export async function syncLocalMapsOnMap(map: maplibregl.Map) {
  if (!map.isStyleLoaded()) return;
  const style = map.getStyle();
  if (!style) return;
  for (const l of style.layers) {
    if (l.id.startsWith('rf-local-')) map.removeLayer(l.id);
  }
  for (const s of Object.keys(style.sources)) {
    if (s.startsWith('rf-local-')) map.removeSource(s);
  }
  const firstVector = style.layers.find(
    (l) => l.id.startsWith('rf-l') || l.id.startsWith('rf-track') || l.id.startsWith('rf-sketch'),
  )?.id;
  const list = await listLocalMaps();
  for (const m of list) {
    if (!m.enabled) continue;
    const sid = `rf-local-${m.id}`;
    map.addSource(sid, {
      type: 'raster',
      tiles: [`${LOCAL_PROTOCOL}://${m.kind}/${m.id}/{z}/{x}/{y}`],
      tileSize: 256,
      minzoom: m.minZoom,
      maxzoom: m.maxZoom,
      bounds: m.bounds,
    });
    map.addLayer({ id: sid, type: 'raster', source: sid }, firstVector);
  }
}
