// Il formato .rgis lato app: tipi, conversione in GeoJSON per MapLibre, simbologia,
// valori degli attributi. Le geometrie restano in gradi (lon/lat) come nel file.

export type Coord = { x: number; y: number };
export type Geometry =
  | { Point: Coord }
  | { MultiPoint: Coord[] }
  | { Line: Coord[][] }
  | { Polygon: Coord[][][] };
export type Attr = 'Null' | { Text: string } | { Int: number } | { Float: number } | { Bool: boolean };

export interface Field {
  name: string;
  ty: string;
  alias?: string | null;
  [k: string]: unknown;
}
export interface Feature {
  id: number;
  geometry: Geometry | unknown;
  attrs: Attr[];
  [k: string]: unknown;
}
export interface Layer {
  id: number;
  name: string;
  visible?: boolean;
  dataset: { name: string; geometry_type: string; fields: Field[]; features: Feature[]; [k: string]: unknown };
  renderer?: any;
  labels?: any;
  transparency?: number;
  selectable?: boolean;
  [k: string]: unknown;
}
export interface TileSource {
  name: string;
  kind: string;
  url: string;
  minZoom?: number;
  maxZoom?: number;
  tileSize?: number;
  attribution?: string;
  visible?: boolean;
  opacity?: number;
}
export interface RgisMap {
  name: string;
  layers: Layer[];
  tiles?: TileSource[];
  camera?: { center: Coord; res: number };
  bookmarks?: { name: string; camera: { center: Coord; res: number } }[];
  [k: string]: unknown;
}
export interface Project {
  format: number;
  name: string;
  maps: RgisMap[];
  active_map?: number;
  [k: string]: unknown;
}

export function parseProject(text: string): Project {
  const p = JSON.parse(text);
  if (p?.format !== 1 || !Array.isArray(p.maps)) throw new Error('Not a valid RustGIS project (.rgis)');
  return p;
}

// --- geometrie -------------------------------------------------------------

const ll = (c: Coord): [number, number] => [c.x, c.y];

export function toGeoJSON(g: any): GeoJSON.Geometry | null {
  if (!g || typeof g !== 'object') return null;
  if (g.Point) return { type: 'Point', coordinates: ll(g.Point) };
  if (g.MultiPoint) return { type: 'MultiPoint', coordinates: g.MultiPoint.map(ll) };
  if (g.Line) return { type: 'MultiLineString', coordinates: g.Line.map((p: Coord[]) => p.map(ll)) };
  if (g.Polygon)
    return {
      type: 'MultiPolygon',
      coordinates: g.Polygon.map((poly: Coord[][]) => poly.map((ring) => ring.map(ll))),
    };
  return null;
}

/// Geometria .rgis dai vertici disegnati in campo.
export function fromVertices(kind: string, pts: [number, number][]): Geometry {
  const c = pts.map(([x, y]) => ({ x, y }));
  if (kind === 'Point') return { Point: c[0] };
  if (kind === 'Polyline') return { Line: [c] };
  return { Polygon: [[[...c, c[0]]]] };
}

export function minVertices(kind: string): number {
  return kind === 'Point' ? 1 : kind === 'Polyline' ? 2 : 3;
}

// --- attributi -------------------------------------------------------------

export function attrToJs(a: Attr | undefined): string | number | boolean | null {
  if (!a || a === 'Null' || typeof a !== 'object') return null;
  if ('Text' in a) return a.Text;
  if ('Int' in a) return a.Int;
  if ('Float' in a) return a.Float;
  if ('Bool' in a) return a.Bool;
  return null;
}

/// Valore letto da un campo del modulo (stringa) → attributo del tipo del campo.
export function formToAttr(raw: string, ty: string): Attr {
  const v = raw.trim();
  if (v === '') return 'Null';
  switch (ty) {
    case 'Integer': {
      const n = Number(v.replace(',', '.'));
      if (!Number.isInteger(n)) throw new Error(`“${raw}” is not a whole number`);
      return { Int: n };
    }
    case 'Double': {
      const n = Number(v.replace(',', '.'));
      if (!Number.isFinite(n)) throw new Error(`“${raw}” is not a number`);
      return { Float: n };
    }
    case 'Boolean':
      return { Bool: v === 'true' };
    default:
      return { Text: raw };
  }
}

/// Campi foto: testo chiamato `foto`, `foto_…` o `foto2` (anche `photo`). Contengono il
/// percorso della foto. `fotoindice` o `fotogrammi` restano campi di testo normali.
export function isPhotoField(f: Field): boolean {
  return f.ty === 'Text' && /^(foto|photo)(_.*|\d*)$/i.test(f.name);
}

export function fieldLabel(f: Field): string {
  return f.alias || f.name;
}

/// Il layer com'era all'ultima sincronizzazione (lo dice ui/state.ts).
let syncedLayer: (id: number) => Layer | undefined = () => undefined;
export const setSyncedLayer = (f: typeof syncedLayer) => {
  syncedLayer = f;
};
const highest = (layer: Layer | undefined) => layer?.dataset.features.reduce((m, f) => Math.max(m, f.id), 0) ?? 0;
/// La copia sincronizzata non cambia: il suo numero più alto si cerca una volta sola.
const syncedHighest = new WeakMap<Layer, number>();

/// L'id di un elemento nuovo. Quello di un punto già sincronizzato e poi cancellato non si
/// riusa: alla sincronizzazione il punto nuovo sembrerebbe quello vecchio, modificato.
export function nextFeatureId(layer: Layer): number {
  const synced = syncedLayer(layer.id);
  if (synced && !syncedHighest.has(synced)) syncedHighest.set(synced, highest(synced));
  return Math.max(highest(layer), (synced && syncedHighest.get(synced)) ?? 0) + 1;
}

// --- simbologia ------------------------------------------------------------

export interface Sym {
  fill: string;
  fillOpacity: number;
  stroke: string;
  strokeOpacity: number;
  strokeWidth: number;
  size: number;
}

const rgba = (c: number[] | undefined, fallback: [number, number, number, number]) => {
  const [r, g, b, a] = c && c.length >= 3 ? [c[0], c[1], c[2], c[3] ?? 255] : fallback;
  return { color: `rgb(${r},${g},${b})`, opacity: a / 255 };
};

function toSym(s: any): Sym {
  const fill = rgba(s?.fill, [51, 136, 255, 90]);
  const stroke = rgba(s?.stroke, [30, 80, 180, 255]);
  return {
    fill: fill.color,
    fillOpacity: fill.opacity,
    stroke: stroke.color,
    strokeOpacity: stroke.opacity,
    strokeWidth: s?.stroke_width ?? 1.5,
    size: s?.size && s.size > 0 ? s.size : 10,
  };
}

/// Simbolo di un elemento secondo il renderer del layer (Single e Unique; gli altri
/// renderer di RustGIS per ora usano il loro simbolo di base).
export function symbolFor(layer: Layer, props: Record<string, unknown>): Sym {
  const r = layer.renderer;
  if (r?.Single) return toSym(r.Single);
  if (r?.Unique) {
    const v = props[r.Unique.field];
    const hit = (r.Unique.classes ?? []).find(([value]: [unknown]) => String(value) === String(v ?? ''));
    return toSym(hit ? hit[1] : r.Unique.other);
  }
  const inner = r && typeof r === 'object' ? (Object.values(r)[0] as any) : null;
  return toSym(inner?.symbol ?? inner?.other ?? inner);
}

export function layerOpacity(layer: Layer): number {
  const t = layer.transparency ?? 0;
  return Math.max(0, Math.min(1, 1 - (t > 1 ? t / 100 : t)));
}

/// GeoJSON di un layer, con le proprietà di stile già calcolate per MapLibre.
export function layerGeoJSON(layer: Layer): GeoJSON.FeatureCollection {
  const fields = layer.dataset.fields;
  const features: GeoJSON.Feature[] = [];
  for (const f of layer.dataset.features) {
    const geometry = toGeoJSON(f.geometry);
    if (!geometry) continue;
    const props: Record<string, unknown> = { _fid: f.id };
    fields.forEach((fd, i) => (props[fd.name] = attrToJs(f.attrs[i])));
    const s = symbolFor(layer, props);
    Object.assign(props, {
      _fill: s.fill,
      _fo: s.fillOpacity,
      _stroke: s.stroke,
      _so: s.strokeOpacity,
      _sw: s.strokeWidth,
      _size: s.size,
    });
    features.push({ type: 'Feature', id: f.id, geometry, properties: props });
  }
  return { type: 'FeatureCollection', features };
}

// --- camera ----------------------------------------------------------------

const R = 6378137;

/// La camera di RustGIS (centro in Web Mercator, metri per pixel) in centro/zoom di MapLibre.
export function cameraToView(cam: { center: Coord; res: number }): { center: [number, number]; zoom: number } {
  const lon = (cam.center.x / R) * (180 / Math.PI);
  const lat = (2 * Math.atan(Math.exp(cam.center.y / R)) - Math.PI / 2) * (180 / Math.PI);
  return { center: [lon, lat], zoom: Math.log2(78271.517 / cam.res) };
}

/// Inverso di `cameraToView`: salva una vista MapLibre come camera RustGIS (.rgis bookmark).
export function viewToCamera(center: [number, number], zoom: number): { center: Coord; res: number } {
  const x = ((center[0] * Math.PI) / 180) * R;
  const lat = Math.max(-85.0511, Math.min(85.0511, center[1]));
  const y = Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360)) * R;
  return { center: { x, y }, res: 78271.517 / 2 ** zoom };
}

export function bounds(p: RgisMap): [number, number, number, number] | null {
  let b: [number, number, number, number] | null = null;
  const add = (c: Coord) => {
    b = b
      ? [Math.min(b[0], c.x), Math.min(b[1], c.y), Math.max(b[2], c.x), Math.max(b[3], c.y)]
      : [c.x, c.y, c.x, c.y];
  };
  const walk = (v: any) => {
    if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v.x === 'number' && typeof v.y === 'number') add(v);
    else if (v && typeof v === 'object') Object.values(v).forEach(walk);
  };
  p.layers.forEach((l) => l.dataset.features.forEach((f) => walk(f.geometry)));
  return b;
}
