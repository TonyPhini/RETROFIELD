// Sistemi di riferimento lato app: stessa tabella della libreria Rust
// (crates/retrofield-geodesy/data/crs.json), stesso motore (proj4js ≈ proj4rs).
// Le coordinate dei progetti restano in gradi WGS84: qui si convertono per mostrarle,
// inserirle ed esportarle.
//
// Oltre all'elenco curato c'è il catalogo mondiale (data/epsg.json, circa 3.600 sistemi EPSG
// proiettati in metri, verificati contro PROJ entro 1 mm): si aggiunge all'avvio con
// addWorldCatalog(), da un pezzo a parte per non appesantire l'apertura dell'app.

import proj4 from 'proj4';

import catalogJson from '../../../crates/retrofield-geodesy/data/crs.json' with { type: 'json' };
import { GeoidGrid } from './geoid.ts';
import type { Project } from './rgis';

export interface CrsSystem {
  code: number;
  name: string;
  short: string;
  geographic?: boolean;
  proj: string;
  datum: string | null;
  /// Area d'uso EPSG [ovest, sud, est, nord] (solo il catalogo mondiale; ovest > est se passa l'antimeridiano).
  bbox?: [number, number, number, number];
  /// Vero per i sistemi dell'elenco curato, proposti per primi.
  curated?: boolean;
}

interface Variant {
  region: string;
  bbox: [number, number, number, number] | null;
  area?: [number, number][] | null;
  towgs84: string;
  /// Accuratezza dichiarata da EPSG (m); a volte EPSG non la dichiara.
  accuracy_m: number | null;
  epsg: string;
  note: string;
}

interface EpochParams {
  t0: number;
  t_mm: number[];
  r_mas: number[];
  s_ppb: number;
  dt_mm: number[];
  dr_mas: number[];
  ds_ppb: number;
}

interface BuiltinGeoid {
  name: string;
  west: number;
  south: number;
  step_deg: number;
  cols: number;
  rows: number;
  offset_m: number;
}

const catalog = catalogJson as unknown as {
  legacy_codes: Record<string, number>;
  systems: CrsSystem[];
  datums: Record<string, { name: string; variants: Variant[] }>;
  epoch: EpochParams;
  geoid: BuiltinGeoid;
};

/// L'elenco curato, proposto nelle liste.
export const SYSTEMS: CrsSystem[] = catalog.systems.map((s) => ({ ...s, curated: true }));

const byCode = new Map<number, CrsSystem>(SYSTEMS.map((s) => [s.code, s]));
let world: CrsSystem[] = [];
let customSystems: CrsSystem[] = [];

const CUSTOM_CRS_KEY = 'retrofield.customcrs';
const CUSTOM_CODE_BASE = 900001;

export interface CustomCrsInput {
  name: string;
  proj: string;
  short?: string;
}

/// Carica i sistemi di riferimento personalizzati (stringhe PROJ4) salvati sul dispositivo.
export function loadCustomCrs(): CrsSystem[] {
  if (typeof window === 'undefined') return customSystems;
  try {
    const raw = localStorage.getItem(CUSTOM_CRS_KEY);
    if (!raw) return customSystems;
    const arr = JSON.parse(raw) as { code: number; name: string; short?: string; proj: string }[];
    if (!Array.isArray(arr)) return customSystems;
    for (const old of customSystems) byCode.delete(old.code);
    customSystems = [];
    for (const item of arr) {
      if (!item || typeof item.code !== 'number' || !item.name || !item.proj) continue;
      const sys: CrsSystem = {
        code: item.code,
        name: item.name,
        short: item.short || item.name,
        proj: item.proj,
        datum: null,
        curated: true,
      };
      customSystems.push(sys);
      byCode.set(sys.code, sys);
    }
  } catch {
    /* localStorage non disponibile */
  }
  return customSystems;
}

function saveCustomCrs() {
  if (typeof window === 'undefined') return;
  try {
    localStorage.setItem(
      CUSTOM_CRS_KEY,
      JSON.stringify(customSystems.map(({ code, name, short, proj }) => ({ code, name, short, proj }))),
    );
  } catch {
    /* ignore */
  }
}

export function listCustomCrs(): CrsSystem[] {
  return [...customSystems];
}

/// Valida e aggiunge un CRS personalizzato tramite stringa PROJ4 (es. `+proj=tmerc ...`).
export function addCustomCrs(input: CustomCrsInput): CrsSystem {
  const name = input.name.trim();
  const proj = input.proj.trim();
  if (!name) throw new Error('Enter a name for the custom CRS');
  if (!proj.includes('+proj=')) throw new Error('PROJ string must contain +proj=…');
  // Test andata e ritorno su un punto di prova (Roma) per validare la definizione PROJ4.
  try {
    const conv = proj4('+proj=longlat +datum=WGS84 +no_defs', proj);
    const [x, y] = conv.forward([12.5, 42.0]);
    const [lon, lat] = conv.inverse([x, y]);
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(lon) || !Number.isFinite(lat)) {
      throw new Error('Non-finite projection output');
    }
  } catch (e) {
    throw new Error(`Invalid PROJ4 string: ${(e as Error).message}`);
  }
  const code = Math.max(CUSTOM_CODE_BASE, ...customSystems.map((s) => s.code + 1));
  const sys: CrsSystem = {
    code,
    name,
    short: (input.short || name).trim().slice(0, 22),
    proj,
    datum: null,
    curated: true,
  };
  customSystems.push(sys);
  byCode.set(code, sys);
  converters.clear();
  saveCustomCrs();
  return sys;
}

export function removeCustomCrs(code: number) {
  customSystems = customSystems.filter((s) => s.code !== code);
  byCode.delete(code);
  converters.clear();
  saveCustomCrs();
}

export function isCustomCrs(code: number): boolean {
  return code >= CUSTOM_CODE_BASE;
}

export interface WorldCatalog {
  systems: Omit<CrsSystem, 'short'>[];
  datums: Record<string, { name: string; variants: Variant[] }>;
}

/// Aggiunge il catalogo mondiale (una volta). I sistemi curati hanno la precedenza. Lo carica
/// chi usa il modulo: l'app con un import dinamico (main.ts, un pezzo a parte del pacchetto),
/// gli script di controllo leggendo il file.
export function addWorldCatalog(data: WorldCatalog): void {
  if (world.length) return;
  const legacy = new Set(Object.keys(catalog.legacy_codes).map(Number));
  world = data.systems
    .filter((s) => !byCode.has(s.code) && !legacy.has(s.code))
    .map((s) => ({ ...s, short: s.name }));
  for (const s of world) byCode.set(s.code, s);
  for (const [k, d] of Object.entries(data.datums)) catalog.datums[k] ??= d;
}

/// Tutti i sistemi disponibili (personalizzati, curati e, dopo addWorldCatalog, catalogo mondiale).
export function allSystems(): CrsSystem[] {
  return [...customSystems, ...SYSTEMS, ...world];
}

export function bboxContains([w, s, e, n]: [number, number, number, number], lon: number, lat: number): boolean {
  return lat >= s && lat <= n && (w <= e ? lon >= w && lon <= e : lon >= w || lon <= e);
}

/// Vero se il punto è nell'area d'uso del sistema (i curati non ne hanno: vero).
export function covers(s: CrsSystem, lon: number, lat: number): boolean {
  return !s.bbox || bboxContains(s.bbox, lon, lat);
}

/// Cerca per codice («2154», «EPSG:2154») o per parole del nome («lambert 93»). Prima i curati,
/// poi quelli che coprono il punto, poi gli altri. Senza parole: solo quelli che coprono il punto.
export function searchSystems(query: string, near: [number, number] | null, limit = 50): CrsSystem[] {
  const q = query.trim().toLowerCase().replace(/^epsg:\s*/, '');
  const words = q.split(/\s+/).filter(Boolean);
  const here = (s: CrsSystem) => !!near && covers(s, near[0], near[1]);
  return allSystems()
    .filter((s) => (words.length ? String(s.code).startsWith(q) || words.every((w) => s.name.toLowerCase().includes(w)) : !near || here(s)))
    .map((s) => ({ s, rank: s.curated ? 0 : here(s) ? 1 : 2 }))
    .sort((a, b) => a.rank - b.rank || a.s.name.localeCompare(b.s.name))
    .slice(0, limit)
    .map((x) => x.s);
}

/// Il codice in uso: uguale, oppure quello che sostituisce un codice vecchio. Fino al 12/11/2026
/// RDN2008 / UTM usava 6707/6708, le varianti con assi Nord-Est nel registro EPSG; ora 7791/7792
/// (Est-Nord). Stessi numeri: i progetti vecchi si aprono e si esportano con il codice nuovo.
export function canonicalCrs(code: number): number {
  return catalog.legacy_codes[String(code)] ?? code;
}

export function crsSystem(code: number): CrsSystem | undefined {
  return byCode.get(canonicalCrs(code));
}

function pointInPolygon(ring: [number, number][], x: number, y: number) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

function variantFor(system: CrsSystem, lon: number, lat: number): Variant | undefined {
  const datum = system.datum ? catalog.datums[system.datum] : undefined;
  if (!datum) return undefined;
  const contains = (v: Variant) =>
    v.bbox
      ? bboxContains(v.bbox, lon, lat)
      : v.area
        ? pointInPolygon(v.area, lon, lat)
        : false;
  return datum.variants.find(contains) ?? datum.variants.find((v) => !v.bbox && !v.area);
}

type Converter = { forward(p: [number, number]): number[]; inverse(p: [number, number]): number[] };
const converters = new Map<string, Converter>();

function converter(system: CrsSystem, variant: Variant | undefined) {
  const key = `${system.code}|${variant?.region ?? ''}`;
  let c = converters.get(key);
  if (!c) {
    const def = variant ? system.proj.replace('{towgs84}', variant.towgs84) : system.proj;
    c = proj4('+proj=longlat +datum=WGS84 +no_defs', def) as Converter;
    converters.set(key, c);
  }
  return c;
}

export interface Converted {
  x: number;
  y: number;
  /// Accuratezza della trasformazione di datum dichiarata da EPSG (m); assente se nessun cambio di datum.
  accuracy?: number;
  region?: string;
  note?: string;
}

export function fromWgs84(code: number, lon: number, lat: number): Converted {
  const system = crsSystem(code);
  if (!system) throw new Error(`CRS EPSG:${code} not available`);
  if (system.geographic) return { x: lon, y: lat };
  const v = variantFor(system, lon, lat);
  const [x, y] = converter(system, v).forward([lon, lat]);
  return { x, y, accuracy: v?.accuracy_m ?? undefined, region: v?.region, note: v?.note };
}

/// Inverso in due passaggi: la regione dei parametri dipende da dove cade il punto.
export function toWgs84(code: number, x: number, y: number): Converted {
  const system = crsSystem(code);
  if (!system) throw new Error(`CRS EPSG:${code} not available`);
  if (system.geographic) return { x, y };
  const fallback = variantFor(system, NaN, NaN);
  let [lon, lat] = converter(system, fallback).inverse([x, y]);
  const v = variantFor(system, lon, lat);
  if (v !== fallback) [lon, lat] = converter(system, v).inverse([x, y]);
  [lon, lat] = refineInverse(converter(system, v), x, y, lon, lat);
  return { x: lon, y: lat, accuracy: v?.accuracy_m ?? undefined, region: v?.region, note: v?.note };
}

/// Affina l'inverso con il metodo di Newton sull'andata (come to_wgs84 in Rust): alcune
/// proiezioni tornano indietro con 1–2 mm di scarto; così andata e ritorno coincidono e un
/// punto scritto a mano in Est/Nord non si sposta.
function refineInverse(c: Converter, x: number, y: number, lon: number, lat: number): [number, number] {
  for (let i = 0; i < 3; i++) {
    const [fx, fy] = c.forward([lon, lat]);
    const [dx, dy] = [x - fx, y - fy];
    if (!Number.isFinite(dx) || !Number.isFinite(dy) || Math.hypot(dx, dy) < 1e-7) break;
    const h = 1e-7;
    const [ax, ay] = c.forward([lon + h, lat]);
    const [bx, by] = c.forward([lon, lat + h]);
    const [j11, j21, j12, j22] = [(ax - fx) / h, (ay - fy) / h, (bx - fx) / h, (by - fy) / h];
    const det = j11 * j22 - j12 * j21;
    if (Math.abs(det) < 1e-12) break;
    lon += (j22 * dx - j12 * dy) / det;
    lat += (-j21 * dx + j11 * dy) / det;
  }
  return [lon, lat];
}

/// Come `suggest` della libreria Rust: in Italia RDN2008 / UTM per fuso (32/33/34), altrove WGS84 / UTM.
export function suggestCrs(lon: number, lat: number): number {
  if (lon >= 6.6 && lon <= 18.6 && lat >= 35.4 && lat <= 47.1) {
    return lon < 12 ? 7791 : lon < 18 ? 7792 : 7793;
  }
  const zone = Math.min(59, Math.max(0, Math.floor((lon + 180) / 6))) + 1;
  return (lat >= 0 ? 32600 : 32700) + zone;
}

/// Il sistema del progetto, salvato dove lo salva RustGIS: `map.projection = {"Custom": "EPSG:…"}`
/// (oppure stringa `+proj=…` per CRS personalizzati).
export function projectCrs(project: Project): number | null {
  const projection = project.maps[project.active_map ?? 0]?.projection as unknown;
  const custom = projection && typeof projection === 'object' ? (projection as { Custom?: string }).Custom : undefined;
  if (!custom) return null;
  const code = custom.match(/^EPSG:(\d+)$/)?.[1];
  if (code && crsSystem(Number(code))) return canonicalCrs(Number(code));
  if (custom.includes('+proj=')) {
    const existing = customSystems.find((s) => s.proj === custom);
    if (existing) return existing.code;
    try {
      return addCustomCrs({ name: 'Project Custom CRS', proj: custom }).code;
    } catch {
      return null;
    }
  }
  return null;
}

export function setProjectCrs(project: Project, code: number) {
  const sys = crsSystem(code);
  const val = code === 4326 ? 'WebMercator' : isCustomCrs(code) && sys ? { Custom: sys.proj } : { Custom: `EPSG:${code}` };
  for (const map of project.maps) map.projection = val;
}

const fmtMetres = new Intl.NumberFormat('en-GB', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const fmtDegrees = new Intl.NumberFormat('en-GB', { minimumFractionDigits: 7, maximumFractionDigits: 7 });

/// "E 276,512.34 · N 4,678,901.22" oppure "lon 12.2239000 · lat 42.2417000".
export function formatCoords(code: number | null, lon: number, lat: number): string {
  if (code == null || code === 4326) return `lon ${fmtDegrees.format(lon)} · lat ${fmtDegrees.format(lat)}`;
  const c = fromWgs84(code, lon, lat);
  return `E ${fmtMetres.format(c.x)} · N ${fmtMetres.format(c.y)}`;
}

/// Avviso sull'accuratezza della trasformazione, quando non è trascurabile.
export function accuracyNote(code: number | null, lon: number, lat: number): string {
  if (code == null) return '';
  const system = crsSystem(code);
  if (!system || system.geographic) return '';
  const c = fromWgs84(code, lon, lat);
  const outside = system.bbox && !covers(system, lon, lat) ? 'This point is outside the area where the system is defined. ' : '';
  if (system.datum === 'rdn2008') return `${outside}RDN2008 treated as WGS84 (today they differ by about 1 m)`;
  if (system.curated) {
    if (c.accuracy != null && c.accuracy >= 2)
      return `${outside}EPSG transformation ±${c.accuracy} m (${c.region}); centimetre accuracy needs the IGM grids`;
    return outside.trim();
  }
  if (!system.datum) return outside.trim();
  if (c.accuracy == null) return `${outside}Datum shift from EPSG (${c.region ?? 'default'}), accuracy not declared`;
  if (c.accuracy >= 2) return `${outside}Datum shift from EPSG ±${c.accuracy} m (${c.region}): for survey work use the national grids`;
  return outside.trim();
}

// --- epoca: dal GPS di oggi a RDN2008 (come itrf_to_etrf2000 della libreria Rust) ---

const GRS80_A = 6378137;
const GRS80_F = 1 / 298.257222101;
const E2 = GRS80_F * (2 - GRS80_F);
const RAD = Math.PI / 180;

function toEcef(lon: number, lat: number, h: number): [number, number, number] {
  const n = GRS80_A / Math.sqrt(1 - E2 * Math.sin(lat * RAD) ** 2);
  return [
    (n + h) * Math.cos(lat * RAD) * Math.cos(lon * RAD),
    (n + h) * Math.cos(lat * RAD) * Math.sin(lon * RAD),
    (n * (1 - E2) + h) * Math.sin(lat * RAD),
  ];
}

function fromEcef([x, y, z]: [number, number, number]): [number, number, number] {
  const p = Math.hypot(x, y);
  let lat = Math.atan2(z, p * (1 - E2));
  let h = 0;
  for (let i = 0; i < 10; i++) {
    const n = GRS80_A / Math.sqrt(1 - E2 * Math.sin(lat) ** 2);
    h = p / Math.cos(lat) - n;
    lat = Math.atan2(z, p * (1 - E2 * (n / (n + h))));
  }
  return [Math.atan2(y, x) / RAD, lat / RAD, h];
}

/// Da ITRF2020 (il WGS84 del GPS, all'epoca della misura) a ETRF2000 = RDN2008 (EPSG:10586).
export function itrfToEtrf2000(lon: number, lat: number, h: number, epoch = currentEpoch()): [number, number, number] {
  const p = catalog.epoch;
  const dt = epoch - p.t0;
  const mas = Math.PI / (180 * 3600 * 1000);
  const t = p.t_mm.map((v, i) => (v + p.dt_mm[i] * dt) * 1e-3);
  const [rx, ry, rz] = p.r_mas.map((v, i) => (v + p.dr_mas[i] * dt) * mas);
  const s = (p.s_ppb + p.ds_ppb * dt) * 1e-9;
  const [x, y, z] = toEcef(lon, lat, h);
  return fromEcef([
    t[0] + (1 + s) * x - rz * y + ry * z,
    t[1] + rz * x + (1 + s) * y - rx * z,
    t[2] - ry * x + rx * y + (1 + s) * z,
  ]);
}

export function currentEpoch(): number {
  return 1970 + Date.now() / 1000 / (365.2425 * 86400);
}

/// Il GPS va portato in ETRF2000 quando il progetto è in un sistema italiano o europeo:
/// RDN2008, ETRS89 e anche ED50, i cui parametri EPSG partono da ETRS89.
export function usesEtrf(code: number | null): boolean {
  return !!(code != null && crsSystem(code)?.datum);
}

// --- geoide: griglie caricate da file (GTX, ISG) ed EGM2008 sull'Italia ---------------

let userGeoids: GeoidGrid[] = [];

/// I geoidi caricati dall'utente, il più recente per primo: dove coprono il punto valgono loro.
export function setUserGeoids(grids: GeoidGrid[]) {
  userGeoids = grids;
}

export function loadedGeoids(): GeoidGrid[] {
  return userGeoids;
}

/// Il nome del geoide usato nel punto (per la scheda e il campo gnss_geoide), null se nessuno.
export function geoidNameAt(lon: number, lat: number): string | null {
  const g = userGeoids.find((g) => g.undulation(lon, lat) != null);
  if (g) return g.name;
  return builtinUndulation(lon, lat) != null ? `${catalog.geoid.name} (Italy)` : null;
}

/// Ondulazione N (m): quota ortometrica = ellissoidica − N. Prima i geoidi caricati, poi EGM2008
/// sull'Italia; `null` se nessuno copre il punto.
export function geoidUndulation(lon: number, lat: number): number | null {
  for (const g of userGeoids) {
    const n = g.undulation(lon, lat);
    if (n != null) return n;
  }
  return builtinUndulation(lon, lat);
}

let geoidData: DataView | null = null;

export function setGeoidData(buffer: ArrayBuffer) {
  geoidData = new DataView(buffer);
}

/// EGM2008 incorporato (data/egm2008_italia.bin).
function builtinUndulation(lon: number, lat: number): number | null {
  const g = catalog.geoid;
  if (!geoidData) return null;
  const c = (lon - g.west) / g.step_deg;
  const r = (lat - g.south) / g.step_deg;
  if (!(c >= 0 && r >= 0 && c <= g.cols - 1 && r <= g.rows - 1)) return null;
  const c0 = Math.min(Math.floor(c), g.cols - 2);
  const r0 = Math.min(Math.floor(r), g.rows - 2);
  const fc = c - c0;
  const fr = r - r0;
  const at = (rr: number, cc: number) => g.offset_m + geoidData!.getInt16(2 * (rr * g.cols + cc), true) / 1000;
  return (1 - fr) * ((1 - fc) * at(r0, c0) + fc * at(r0, c0 + 1)) + fr * ((1 - fc) * at(r0 + 1, c0) + fc * at(r0 + 1, c0 + 1));
}

export const GEOID_NAME = catalog.geoid.name;
