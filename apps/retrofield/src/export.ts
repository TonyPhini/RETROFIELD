// Esportazione: un CSV unico con tutti i layer e le coordinate nel sistema del progetto (per
// Excel, QGIS, la documentazione) e condivisione dei file. Nell'app il file si salva nella
// cartella Exports (visibile in File → Sul mio iPhone → RETROFIELD) e si apre il foglio di
// condivisione nativo di iOS; nel browser si usa quello della pagina o il download.

import { invoke, invokeBytes } from './invoke';

import { inApp } from './api';
import { crsSystem, fromWgs84 } from './geodesy';
import { projectGpkgDoc } from './gisexport';
import { buildFieldReportHtml } from './report_html';
import { attrToJs, fieldLabel, layerGeoJSON, type Layer, type Project } from './rgis';
import { TOPO } from './newproject';
import { QUALITY_FIELDS, type Quality } from './pointquality';
import { toLandXml, toPenzd, toPointsCsv, type PointRecord } from './pointsio';

type Pt = { x: number; y: number };

function csvCell(v: unknown): string {
  if (v == null) return '';
  const s = typeof v === 'number' ? String(v) : String(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function safeName(s: string) {
  return s.replace(/[^\p{L}\p{N}_. -]/gu, '_').trim() || 'layer';
}

/// Un CSV unico per tutto il progetto: una riga per elemento, con il nome del layer nella prima
/// colonna (si filtra in Excel o in QGIS). Colonne: layer, id, tipo di geometria, x/y nel
/// sistema del progetto e lon/lat WGS84 per i punti, geometria in WKT per tutti, poi i campi
/// di tutti i layer (un campo con lo stesso nome in più layer occupa una sola colonna).
export function projectCsv(project: Project, code: number | null): File {
  const crs = code != null && !crsSystem(code)?.geographic ? code : null;
  const label = crs ? `EPSG${crs}` : 'WGS84';
  const xy = (p: Pt): [number, number] => {
    if (!crs) return [p.x, p.y];
    const c = fromWgs84(crs, p.x, p.y);
    return [Math.round(c.x * 1000) / 1000, Math.round(c.y * 1000) / 1000];
  };
  const ring = (pts: Pt[]) => pts.map((p) => xy(p).join(' ')).join(', ');
  const wkt = (g: any): string => {
    if (g?.Point) return `POINT (${xy(g.Point).join(' ')})`;
    if (g?.MultiPoint) return `MULTIPOINT (${g.MultiPoint.map((p: Pt) => `(${xy(p).join(' ')})`).join(', ')})`;
    if (g?.Line) return g.Line.length === 1 ? `LINESTRING (${ring(g.Line[0])})` : `MULTILINESTRING (${g.Line.map((l: Pt[]) => `(${ring(l)})`).join(', ')})`;
    if (g?.Polygon)
      return g.Polygon.length === 1
        ? `POLYGON (${g.Polygon[0].map((r: Pt[]) => `(${ring(r)})`).join(', ')})`
        : `MULTIPOLYGON (${g.Polygon.map((poly: Pt[][]) => `(${poly.map((r) => `(${ring(r)})`).join(', ')})`).join(', ')})`;
    return '';
  };
  const layers = project.maps.flatMap((m) => m.layers as Layer[]).filter((l) => l.dataset.geometry_type !== 'None');
  // Colonne dei campi: in ordine di comparsa, una per nome.
  const columns: { name: string; label: string }[] = [];
  for (const l of layers)
    for (const f of l.dataset.fields)
      if (!columns.some((c) => c.name === f.name)) columns.push({ name: f.name, label: fieldLabel(f) });
  const header = ['layer', 'id', 'geometry', `x_${label}`, `y_${label}`, 'lon_WGS84', 'lat_WGS84', `wkt_${label}`, ...columns.map((c) => c.label)];
  const rows: unknown[][] = [];
  for (const layer of layers) {
    const index = new Map(layer.dataset.fields.map((f, i) => [f.name, i]));
    for (const f of layer.dataset.features) {
      const g = f.geometry as any;
      const pt = g?.Point as Pt | undefined;
      rows.push([
        layer.name,
        f.id,
        layer.dataset.geometry_type,
        ...(pt ? [...xy(pt), pt.x.toFixed(8), pt.y.toFixed(8)] : ['', '', '', '']),
        wkt(g),
        ...columns.map((c) => (index.has(c.name) ? attrToJs(f.attrs[index.get(c.name)!]) : '')),
      ]);
    }
  }
  const text = [header, ...rows].map((r) => r.map(csvCell).join(',')).join('\r\n');
  // BOM: Excel riconosce l'UTF-8 (accenti, °).
  return new File(['﻿', text], `${safeName(project.name)}.csv`, { type: 'text/csv' });
}

/// GeoJSON RFC 7946 unico con tutti i layer spaziali del progetto (WGS84 + attributi).
export function projectGeoJson(project: Project, code: number | null): File {
  const layers = project.maps.flatMap((m) => m.layers as Layer[]).filter((l) => l.dataset.geometry_type !== 'None');
  const features: GeoJSON.Feature[] = [];
  for (const l of layers) {
    const fc = layerGeoJSON(l);
    for (const f of fc.features) {
      const cleanProps: Record<string, unknown> = { _layer: l.name, _id: f.properties?._fid };
      for (const [k, v] of Object.entries(f.properties ?? {})) {
        if (!k.startsWith('_')) cleanProps[k] = v;
      }
      features.push({ type: 'Feature', geometry: f.geometry, properties: cleanProps });
    }
  }
  const out = {
    type: 'FeatureCollection',
    name: project.name,
    retrofield_crs: code ? `EPSG:${code}` : 'EPSG:4326',
    features,
  };
  return new File([JSON.stringify(out, null, 2) + '\n'], `${safeName(project.name)}.geojson`, { type: 'application/geo+json' });
}

/// Relazione tecnica del rilievo 1-bit in formato HTML autonomo stampabile A4 / PDF.
export function projectReportHtml(project: Project, code: number | null): File {
  return new File([buildFieldReportHtml(project, code)], `${safeName(project.name)}-report.html`, { type: 'text/html' });
}

/// GeoPackage del progetto (solo nell'app: lo scrive Rust, crates/retrofield-export).
export async function projectGpkg(project: Project, code: number | null): Promise<File> {
  if (!inApp) throw new Error('The GeoPackage is made in the RETROFIELD app');
  const bytes = await invoke<ArrayBuffer>('export_gpkg', { doc: projectGpkgDoc(project, code) });
  return new File([bytes], `${safeName(project.name)}.gpkg`, { type: 'application/geopackage+sqlite3' });
}

export { projectDxf } from './gisexport';

/// I punti del rilievo come li vogliono controller e software topografici: nome, E, N, quota
/// nel sistema del progetto, codice (con numero di linea e comando: «MU1 B»), descrizione.
/// Si prendono i «Survey points»; senza quel layer, tutti i layer di punti.
export function projectPoints(project: Project, code: number | null): PointRecord[] {
  return surveyPoints(project, code).map((p) => p.record);
}

/// Gli stessi punti con la posizione da cui vengono (WGS84), per ritrovarli nelle linee.
function surveyPoints(project: Project, code: number | null): { record: PointRecord; at: Pt }[] {
  if (code == null || crsSystem(code)?.geographic) throw new Error('Choose a metric CRS for the project first (Layers → CRS)');
  const layers = project.maps.flatMap((m) => m.layers as Layer[]).filter((l) => l.dataset.geometry_type === 'Point');
  const survey = layers.filter((l) => l.name === TOPO.points);
  const out: { record: PointRecord; at: Pt }[] = [];
  for (const layer of survey.length ? survey : layers) {
    const idx = (n: string) => layer.dataset.fields.findIndex((f) => f.name === n);
    const get = (f: { attrs: unknown[] }, n: string) => (idx(n) >= 0 ? attrToJs(f.attrs[idx(n)] as never) : null);
    for (const f of layer.dataset.features) {
      const p = (f.geometry as { Point?: Pt } | null)?.Point;
      if (!p) continue;
      const c = fromWgs84(code, p.x, p.y);
      const h = get(f, 'elevation');
      const codeTxt = [get(f, 'code'), get(f, 'line')].filter((v) => v != null && v !== '').join('');
      const ctrl = get(f, 'ctrl');
      const record: PointRecord = {
        name: String(get(f, 'name') ?? f.id),
        e: c.x,
        n: c.y,
        h: typeof h === 'number' ? h : null,
        code: ctrl ? `${codeTxt} ${ctrl}` : codeTxt,
        description: String(get(f, 'description') ?? ''),
      };
      const quality: Quality = {};
      for (const { name } of QUALITY_FIELDS) {
        const v = get(f, name);
        if (typeof v === 'number' || (typeof v === 'string' && v)) quality[name] = v;
      }
      if (Object.keys(quality).length) record.quality = quality;
      out.push({ record, at: p });
    }
  }
  if (!out.length) throw new Error('No points to export');
  return out;
}

/// CSV P,E,N,Z,D dei punti del rilievo.
export function projectPenzd(project: Project, code: number | null): File {
  return new File([toPenzd(projectPoints(project, code))], `${safeName(project.name)}_PENZD.csv`, { type: 'text/csv' });
}

/// CSV di scambio dei punti del rilievo, con la qualità e il sistema (docs/FORMATO_CSV.md).
export function projectPointsCsv(project: Project, code: number | null): File {
  return new File([toPointsCsv(projectPoints(project, code), code!)], `${safeName(project.name)}_points.csv`, { type: 'text/csv' });
}

/// LandXML 1.2: punti (CgPoints) e linee automatiche (PlanFeatures) dei «Linework».
export function projectLandXml(project: Project, code: number | null): File {
  const found = surveyPoints(project, code);
  const points = found.map((p) => p.record);
  // I vertici delle linee automatiche sono le posizioni dei punti: si ritrovano da lì, non dal
  // nome, che due rilevatori possono avere uguale.
  const at = (p: Pt) => `${p.x} ${p.y}`;
  const byPlace = new Map(found.map((p) => [at(p.at), p.record]));
  const vertex = (p: Pt): PointRecord => {
    const c = fromWgs84(code!, p.x, p.y);
    return byPlace.get(at(p)) ?? { name: '', e: c.x, n: c.y, h: null, code: '', description: '' };
  };
  const lw = project.maps.flatMap((m) => m.layers as Layer[]).find((l) => l.name === TOPO.linework);
  const lines = (lw?.dataset.features ?? []).flatMap((f) => {
    const get = (n: string) => {
      const i = lw!.dataset.fields.findIndex((x) => x.name === n);
      return i >= 0 ? attrToJs(f.attrs[i]) : null;
    };
    const closed = get('closed') === true;
    return ((f.geometry as { Line?: Pt[][] } | null)?.Line ?? []).map((part) => {
      const ring = closed && part.length > 2 && at(part[0]) === at(part[part.length - 1]) ? part.slice(0, -1) : part;
      return { name: `${get('code') ?? ''}${get('line') ?? ''}`, code: String(get('code') ?? ''), points: ring.map(vertex), closed };
    });
  });
  const sys = crsSystem(code!);
  const xmlText = toLandXml(project.name, points, { crsName: sys?.name, epsg: code, lines });
  return new File([xmlText], `${safeName(project.name)}.xml`, { type: 'application/xml' });
}

/// Dove restano i file esportati: sull'iPhone nell'app File; su Android nella memoria
/// dell'app, che l'utente non vede (si rimanda alla condivisione).
export const IS_ANDROID = typeof navigator !== 'undefined' && /Android/i.test(navigator.userAgent);
export const EXPORTS_WHERE = IS_ANDROID ? 'the app (export again to send it)' : 'Files → On My iPhone → RETROFIELD → Exports';

/// Com'è finita la condivisione.
export type ShareOutcome = 'shared' | 'cancelled' | 'downloaded';

/// Il messaggio dopo un'esportazione: inviato, scaricato (browser) o rimasto in Exports (app).
export function outcomeText(outcome: ShareOutcome, what: string): string {
  if (outcome === 'shared') return `${what} exported`;
  if (outcome === 'downloaded') return `${what} downloaded`;
  // Nel browser, condivisione annullata: il file non è stato salvato da nessuna parte.
  return inApp ? `${what} saved in ${EXPORTS_WHERE}` : `${what}: not shared`;
}

/// Condivide i file. Nell'app: salvati in Exports e foglio di condivisione nativo (funziona
/// anche con file grandi e preparati in qualche secondo, a differenza di quello della WebView).
/// Altrove: foglio di condivisione del browser o download.
export async function shareFiles(files: File[]): Promise<ShareOutcome> {
  if (!files.length) return 'cancelled';
  if (inApp) {
    const paths: string[] = [];
    try {
      for (const f of files)
        paths.push(
          await invokeBytes<string>('plugin:device|save_export', f, { 'x-name': encodeURIComponent(f.name) }),
        );
      const r = await invoke<{ completed: boolean }>('plugin:device|share', { paths });
      return r.completed ? 'shared' : 'cancelled';
    } catch (e) {
      const msg = typeof e === 'string' ? e : (e as Error).message;
      // Sul computer il foglio nativo non c'è: si prosegue col browser. Sul telefono l'errore
      // si mostra (il file resta comunque in Exports, se è stato salvato).
      if (!/not available on this platform/.test(msg)) throw new Error(paths.length ? `${msg} (the file is in ${EXPORTS_WHERE})` : msg);
    }
  }
  const isMobileWeb = typeof navigator !== 'undefined' && /iPhone|iPad|iPod|Android/i.test(navigator.userAgent);
  if (isMobileWeb && navigator.canShare?.({ files })) {
    try {
      await navigator.share({ files });
      return 'shared';
    } catch (e) {
      if ((e as Error).name === 'AbortError') return 'cancelled';
    }
  }
  for (const f of files) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(f);
    a.download = f.name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }
  return 'downloaded';
}
