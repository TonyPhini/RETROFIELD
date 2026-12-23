// Esportazioni per QGIS e CAD: DXF R12 (scritto qui) e i dati per il GeoPackage (lo scrive
// Rust, crates/retrofield-export). Senza dipendenze dall'app, per provarlo con node
// (scripts/check-export.ts).

import { crsSystem, fromWgs84 } from './geodesy.ts';
import { attrToJs, type Layer, type Project } from './rgis.ts';

type Pt = { x: number; y: number };

function safeName(s: string) {
  return s.replace(/[^\p{L}\p{N}_. -]/gu, '_').trim() || 'layer';
}

type Xyz = [number, number] | [number, number, number];

const isElevation = (name: string) => /^(elevation|quota)$/i.test(name);

/// Le coordinate del progetto (sistema metrico) o in gradi WGS84, al millimetro.
function projector(code: number | null): { epsg: number; xy: (p: Pt) => [number, number] } {
  const crs = code != null && !crsSystem(code)?.geographic ? code : null;
  return {
    epsg: crs ?? 4326,
    xy: (p) => {
      if (!crs) return [p.x, p.y];
      const c = fromWgs84(crs, p.x, p.y);
      return [Math.round(c.x * 1000) / 1000, Math.round(c.y * 1000) / 1000];
    },
  };
}

function spatialLayers(project: Project): Layer[] {
  return project.maps.flatMap((m) => m.layers as Layer[]);
}

function numberAttr(layer: Layer, attrs: unknown[], name: string): number | null {
  const i = layer.dataset.fields.findIndex((f) => f.name === name);
  const v = i >= 0 ? attrToJs(attrs[i] as never) : null;
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function textAttr(layer: Layer, attrs: unknown[], name: string): string {
  const i = layer.dataset.fields.findIndex((f) => f.name === name);
  const v = i >= 0 ? attrToJs(attrs[i] as never) : null;
  return v == null ? '' : String(v);
}

/// Quota di un punto: il campo «elevation»/«quota» del layer, se c'è.
function pointZ(layer: Layer, attrs: unknown[]): number | null {
  const f = layer.dataset.fields.find((x) => isElevation(x.name) && (x.ty === 'Double' || x.ty === 'Integer'));
  return f ? numberAttr(layer, attrs, f.name) : null;
}

/// Il progetto per il comando `export_gpkg` (crates/retrofield-export): geometrie nel sistema
/// del progetto, punti con la quota come Z, un valore per campo.
export function projectGpkgDoc(project: Project, code: number | null) {
  const { epsg, xy } = projector(code);
  return {
    epsg,
    crs_name: crsSystem(epsg)?.name ?? '',
    layers: spatialLayers(project).map((layer) => ({
      name: layer.name,
      geometry: layer.dataset.geometry_type,
      fields: layer.dataset.fields.map((f) => ({ name: f.name, ty: f.ty })),
      features: layer.dataset.features.map((f) => {
        const g = f.geometry as any;
        let geometry: unknown = null;
        if (g?.Point) {
          const z = pointZ(layer, f.attrs);
          geometry = { Point: z == null ? xy(g.Point) : [...xy(g.Point), z] };
        } else if (g?.MultiPoint) geometry = { MultiPoint: g.MultiPoint.map(xy) };
        else if (g?.Line) geometry = { Lines: g.Line.map((l: Pt[]) => l.map(xy)) };
        else if (g?.Polygon) geometry = { Polygons: g.Polygon.map((poly: Pt[][]) => poly.map((r) => r.map(xy))) };
        return { id: f.id, geometry, values: f.attrs.map((a) => attrToJs(a)) };
      }),
    })),
  };
}

/// Nome di layer DXF (R12: lettere, cifre, $ - _, al massimo 31 caratteri, maiuscolo).
function dxfLayer(name: string): string {
  const s = name
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toUpperCase()
    .replace(/[^A-Z0-9$_-]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return (s || 'LAYER').slice(0, 31);
}

/// I DXF R12 sono in Windows-1252, dichiarata in $DWGCODEPAGE; quello che non ci sta (greco,
/// cirillico…) si scrive «\U+XXXX»: AutoCAD e questa app lo leggono, GDAL e QGIS lo mostrano così
/// com'è. Virgolette curve e trattini lunghi, che le tastiere dei telefoni mettono da sole, si
/// scrivono semplici: GDAL non riconosce quei byte.
const CP1252 = new Map([...new TextDecoder('windows-1252').decode(Uint8Array.from({ length: 128 }, (_, i) => i + 128))].map((c, i) => [c, i + 128]));
const PLAIN: Record<string, string> = { '‘': "'", '’': "'", '‚': ',', '“': '"', '”': '"', '„': '"', '–': '-', '—': '-', '…': '...', '•': '-' };
export function encodeDxf(text: string): Uint8Array<ArrayBuffer> {
  text = text.normalize('NFC').replace(/[‘’‚“”„–—…•]/g, (c) => PLAIN[c]);
  const out: number[] = [];
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    const byte = code < 128 ? code : CP1252.get(text[i]);
    if (byte != null) out.push(byte);
    else for (const c of `\\U+${code.toString(16).toUpperCase().padStart(4, '0')}`) out.push(c.charCodeAt(0));
  }
  return Uint8Array.from(out);
}

/// DXF R12 (AutoCAD, BricsCAD, QGIS, ogni CAD) nel sistema del progetto, in metri:
/// - punti come POINT 3D (con la quota), più il nome e la quota come TEXT su layer «_NAME» e
///   «_ELEV»; i punti del rilievo su un layer per codice (PT_<codice>);
/// - linee come POLYLINE 3D se tutti i vertici hanno la quota (la linework prende le quote dai
///   punti del rilievo per nome), altrimenti 2D; poligoni come POLYLINE chiuse.
export function projectDxf(project: Project, code: number | null, textHeight = 0.2): File {
  if (code == null || crsSystem(code)?.geographic) throw new Error('Choose a metric CRS for the project (Layers → CRS) to export DXF');
  const { xy } = projector(code);
  const layers = spatialLayers(project).filter((l) => l.dataset.geometry_type !== 'None');
  // Quote dei punti del rilievo per nome, per le linee costruite dai codici.
  const zByName = new Map<string, number>();
  for (const l of layers)
    if (l.dataset.geometry_type === 'Point')
      for (const f of l.dataset.features) {
        const name = textAttr(l, f.attrs, 'name');
        const z = pointZ(l, f.attrs);
        if (name && z != null && !zByName.has(name)) zByName.set(name, z);
      }
  const used = new Map<string, number>();
  const layerOf = (name: string) => {
    if (!used.has(name)) used.set(name, (used.size % 7) + 1);
    return name;
  };
  // Codici di gruppo 60–99: interi; gli altri numeri sono reali (al decimo di millimetro).
  const val = (codeNo: number, v: string | number) =>
    typeof v === 'string' ? v : codeNo >= 60 && codeNo < 100 ? String(Math.round(v)) : Number.isInteger(v) ? v.toFixed(1) : String(Math.round(v * 10000) / 10000);
  const out: string[] = [];
  const g = (codeNo: number, value: string | number) => out.push(String(codeNo), val(codeNo, value));
  const ents: string[] = [];
  const e = (codeNo: number, value: string | number) => ents.push(String(codeNo), val(codeNo, value));
  const text = (layer: string, x: number, y: number, z: number, s: string) => {
    e(0, 'TEXT'); e(8, layerOf(layer)); e(10, x); e(20, y); e(30, z); e(40, textHeight); e(1, s.replace(/[\r\n]+/g, ' '));
  };
  const polyline = (layer: string, pts: Xyz[], closed: boolean) => {
    if (pts.length < 2) return;
    const is3d = pts.every((p) => p.length === 3);
    e(0, 'POLYLINE'); e(8, layerOf(layer)); e(66, 1); e(70, (closed ? 1 : 0) | (is3d ? 8 : 0)); e(10, 0); e(20, 0); e(30, 0);
    for (const p of pts) {
      e(0, 'VERTEX'); e(8, layer); e(10, p[0]); e(20, p[1]); e(30, p.length === 3 ? p[2] : 0);
      if (is3d) e(70, 32);
    }
    e(0, 'SEQEND'); e(8, layer);
  };
  for (const l of layers) {
    const base = dxfLayer(l.name);
    const survey = l.dataset.fields.some((f) => f.name === 'code') && l.dataset.geometry_type === 'Point';
    for (const f of l.dataset.features) {
      const geom = f.geometry as any;
      if (geom?.Point || geom?.MultiPoint) {
        const pts: Pt[] = geom.Point ? [geom.Point] : geom.MultiPoint;
        const z = pointZ(l, f.attrs);
        const code = survey ? textAttr(l, f.attrs, 'code') : '';
        const layer = code ? dxfLayer(`PT_${code}`) : base;
        const label = textAttr(l, f.attrs, 'name') || textAttr(l, f.attrs, 'code') || String(f.id);
        for (const p of pts) {
          const [x, y] = xy(p);
          e(0, 'POINT'); e(8, layerOf(layer)); e(10, x); e(20, y); e(30, z ?? 0);
          text(`${layer.slice(0, 26)}_NAME`, x + textHeight / 2, y + textHeight / 2, z ?? 0, label);
          if (z != null) text(`${layer.slice(0, 26)}_ELEV`, x + textHeight / 2, y - textHeight * 1.5, z, z.toFixed(2));
        }
      } else if (geom?.Line) {
        const code = textAttr(l, f.attrs, 'code');
        const layer = code && l.dataset.fields.some((x) => x.name === 'points') ? dxfLayer(`LN_${code}`) : base;
        const names = textAttr(l, f.attrs, 'points').split(/\s+/).filter(Boolean);
        const closed = textAttr(l, f.attrs, 'closed') === 'true';
        for (const line of geom.Line as Pt[][]) {
          // Linework: le quote dai punti con lo stesso nome, nell'ordine dei vertici.
          const zs = geom.Line.length === 1 && names.length === line.length ? names.map((n) => zByName.get(n)) : [];
          const pts = line.map((p, i): Xyz => (zs.length && zs.every((z) => z != null) ? [...xy(p), zs[i]!] : xy(p)));
          // Linea chiusa ripetendo il primo punto: in DXF si chiude col flag.
          const shut = closed && pts.length > 2 && pts[0][0] === pts[pts.length - 1][0] && pts[0][1] === pts[pts.length - 1][1];
          polyline(layer, shut ? pts.slice(0, -1) : pts, closed);
        }
      } else if (geom?.Polygon) {
        for (const poly of geom.Polygon as Pt[][][])
          for (const ring of poly) {
            const pts = ring.map((p): Xyz => xy(p));
            const last = pts[pts.length - 1];
            polyline(base, pts.length > 3 && last[0] === pts[0][0] && last[1] === pts[0][1] ? pts.slice(0, -1) : pts, true);
          }
      }
    }
  }
  g(0, 'SECTION'); g(2, 'HEADER'); g(9, '$ACADVER'); g(1, 'AC1009'); g(9, '$DWGCODEPAGE'); g(3, 'ANSI_1252'); g(0, 'ENDSEC');
  g(0, 'SECTION'); g(2, 'TABLES');
  g(0, 'TABLE'); g(2, 'LTYPE'); g(70, 1);
  g(0, 'LTYPE'); g(2, 'CONTINUOUS'); g(70, 0); g(3, 'Solid line'); g(72, 65); g(73, 0); g(40, 0);
  g(0, 'ENDTAB');
  g(0, 'TABLE'); g(2, 'LAYER'); g(70, used.size);
  for (const [name, color] of used) {
    g(0, 'LAYER'); g(2, name); g(70, 0); g(62, color); g(6, 'CONTINUOUS');
  }
  g(0, 'ENDTAB'); g(0, 'ENDSEC');
  g(0, 'SECTION'); g(2, 'ENTITIES');
  out.push(...ents);
  g(0, 'ENDSEC'); g(0, 'EOF');
  return new File([encodeDxf(out.join('\r\n') + '\r\n')], `${safeName(project.name)}-EPSG${code}.dxf`, { type: 'application/dxf' });
}

