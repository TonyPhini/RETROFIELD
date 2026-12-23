// Ponte nativo RETROFIELD ↔ Khimaira Mobile / Legion (logica pura senza DOM):
// - Export GCP (gcp_khimaira.csv) con coordinate proiettate, WGS84 e qualità RTK
// - Export pose priors metrici per COLMAP 3.11 (colmap_pose_priors.txt)
// - Import markers.csv (K_*) e traiettorie poses.csv (K_*) / percorso_copertura.csv (X_* MAX)
// - Georeferenziazione rigida 3D (rototraslazione piana + quota + matrice 4×4) con residui e RMS.

import { csvFirst } from './pointsio.ts';
import { rigid2d } from './topo.ts';

export interface GcpPoint {
  name: string;
  code: string;
  e: number;
  n: number;
  h: number | null;
  lon: number;
  lat: number;
  sigmaH?: number | null;
  sigmaV?: number | null;
  solution?: string;
}

export interface PosePriorStation {
  imageName: string;
  e: number;
  n: number;
  /// null = il punto non ha quota: la foto non entra nel file, che vuole tutte e tre le coordinate.
  h: number | null;
}

export interface KhimairaMarker {
  id: string;
  label: string;
  /// Coordinate locali orizzontali/verticali derivate da ARKit Y-up: eLoc = x, nLoc = -z, hLoc = y
  eLoc: number;
  nLoc: number;
  hLoc: number;
  rawX: number;
  rawY: number;
  rawZ: number;
  snapshot: string;
}

export interface KhimairaPose {
  tRelS: number;
  eLoc: number;
  nLoc: number;
  hLoc: number;
}

export interface GeorefMatch {
  marker: KhimairaMarker;
  gcp: GcpPoint;
  de: number;
  dn: number;
  dh: number | null;
}

export interface KhimairaGeorefResult {
  matched: GeorefMatch[];
  rotationDeg: number; // rotazione oraria in gradi
  thetaRad: number; // rotazione antioraria in radianti
  tx: number;
  ty: number;
  dh: number;
  rmsH: number;
  rmsV: number | null;
  markersWorld: { marker: KhimairaMarker; e: number; n: number; h: number }[];
  trajectoryWorld: { tRelS: number; e: number; n: number; h: number }[];
  /// Matrice 4×4 riga-per-riga che porta ARKit (X, Y, Z) -> Progetto (E, N, H)
  matrix4x4: number[][];
}

// --- 1. Export RETROFIELD -> Khimaira / COLMAP / Metashape -----------------

function csvCell(s: string): string {
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function exportKhimairaGcpCsv(points: GcpPoint[], epsg: number): string {
  const header = 'name,code,easting,northing,elevation,lon_wgs84,lat_wgs84,epsg,sigma_h,sigma_v,solution';
  const rows = points.map((p) =>
    [
      csvFirst(p.name), // Khimaira salta le righe che cominciano con «#»
      csvCell(p.code),
      p.e.toFixed(4),
      p.n.toFixed(4),
      p.h != null ? p.h.toFixed(4) : '',
      p.lon.toFixed(8),
      p.lat.toFixed(8),
      String(epsg),
      p.sigmaH != null ? p.sigmaH.toFixed(4) : '',
      p.sigmaV != null ? p.sigmaV.toFixed(4) : '',
      csvCell(p.solution ?? ''),
    ].join(','),
  );
  return [header, ...rows].join('\n') + '\n';
}

export function exportColmapPosePriors(stations: PosePriorStation[], crsLabel: string): string {
  const lines = [
    '# RETROFIELD -> Khimaira / COLMAP 3.11 (pose_prior_mapper)',
    `# Coordinate: ${crsLabel} (CARTESIAN, metri, Easting Northing Elevation)`,
    '# Formato: IMAGE_NAME TX TY TZ',
    // Una quota che manca non è 0: con 0 la foto finirebbe centinaia di metri sotto il rilievo.
    ...stations.flatMap((s) => (s.h == null ? [] : [`${s.imageName} ${s.e.toFixed(4)} ${s.n.toFixed(4)} ${s.h.toFixed(4)}`])),
  ];
  return lines.join('\n') + '\n';
}

export interface PhotoGeoIndexRow {
  imageName: string;
  layer: string;
  feature: string;
  e: number;
  n: number;
  h: number | null;
  lon: number;
  lat: number;
  headingDeg: number | null;
}

/// Esporta una tabella CSV universale con le coordinate di tutte le foto e panorami 360° del progetto.
export function exportPhotoGeoIndexCsv(rows: PhotoGeoIndexRow[], epsg: number): string {
  const header = 'image,layer,feature,easting,northing,elevation,lon_wgs84,lat_wgs84,epsg,heading_deg';
  const body = rows.map((r) =>
    [
      csvFirst(r.imageName),
      csvCell(r.layer),
      csvCell(r.feature),
      r.e.toFixed(4),
      r.n.toFixed(4),
      r.h != null ? r.h.toFixed(3) : '',
      r.lon.toFixed(8),
      r.lat.toFixed(8),
      String(epsg),
      r.headingDeg != null ? r.headingDeg.toFixed(1) : '',
    ].join(','),
  );
  return [header, ...body].join('\n') + '\n';
}

// --- 2. Import Khimaira Mobile (markers.csv, poses.csv, percorso_copertura.csv)

function splitCsvLine(line: string): string[] {
  const out: string[] = [];
  let cur = '';
  let inQ = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQ) {
      if (ch === '"' && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (ch === '"') {
        inQ = false;
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      inQ = true;
    } else if (ch === ',') {
      out.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  out.push(cur);
  return out;
}

/// Legge `markers.csv` di Khimaira Mobile (preferisce `target_x/y/z` sul bersaglio LiDAR se presenti).
export function parseKhimairaMarkersCsv(text: string): KhimairaMarker[] {
  const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length < 2) return [];
  const hdr = splitCsvLine(lines[0]).map((h) => h.trim().toLowerCase());
  const col = (...names: string[]) => names.map((n) => hdr.indexOf(n)).find((i) => i >= 0) ?? -1;
  const iId = col('marker_id', 'id');
  const iLbl = col('label', 'name');
  const iTx = col('tx', 'x', 'tx_m');
  const iTy = col('ty', 'y', 'ty_m');
  const iTz = col('tz', 'z', 'tz_m');
  const iTgtX = col('target_x');
  const iTgtY = col('target_y');
  const iTgtZ = col('target_z');
  const iSnap = col('snapshot_file');

  const out: KhimairaMarker[] = [];
  for (let i = 1; i < lines.length; i++) {
    const f = splitCsvLine(lines[i]);
    const num = (idx: number) => (idx >= 0 && f[idx]?.trim() ? Number(f[idx].trim()) : NaN);
    const hasTgt = Number.isFinite(num(iTgtX)) && Number.isFinite(num(iTgtY)) && Number.isFinite(num(iTgtZ));
    const rx = hasTgt ? num(iTgtX) : num(iTx);
    const ry = hasTgt ? num(iTgtY) : num(iTy);
    const rz = hasTgt ? num(iTgtZ) : num(iTz);
    if (!Number.isFinite(rx) || !Number.isFinite(ry) || !Number.isFinite(rz)) continue;
    const id = (iId >= 0 ? f[iId]?.trim() : '') || `M${String(i).padStart(3, '0')}`;
    const label = (iLbl >= 0 ? f[iLbl]?.trim() : '') || id;
    out.push({
      id,
      label,
      // ARKit right-handed Y-up: X = est locale, -Z = nord locale, Y = quota locale
      eLoc: rx,
      nLoc: -rz,
      hLoc: ry,
      rawX: rx,
      rawY: ry,
      rawZ: rz,
      snapshot: iSnap >= 0 ? (f[iSnap]?.trim() ?? '') : '',
    });
  }
  return out;
}

/// Legge `poses.csv` (modalità K_*) oppure `percorso_copertura.csv` (modalità MAX X_*).
export function parseKhimairaTrajectoryCsv(text: string, maxPoints = 400): KhimairaPose[] {
  const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length < 2) return [];
  const hdr = splitCsvLine(lines[0]).map((h) => h.trim().toLowerCase());
  const col = (...names: string[]) => names.map((n) => hdr.indexOf(n)).find((i) => i >= 0) ?? -1;
  const iT = col('t_rel_s', 't_ar_s', 't_s', 'timestamp', 'time');
  const iX = col('tx', 'tx_m', 'x');
  const iY = col('ty', 'ty_m', 'y');
  const iZ = col('tz', 'tz_m', 'z');
  if (iX < 0 || iY < 0 || iZ < 0) return [];

  const all: KhimairaPose[] = [];
  for (let i = 1; i < lines.length; i++) {
    const f = splitCsvLine(lines[i]);
    const x = Number(f[iX]);
    const y = Number(f[iY]);
    const z = Number(f[iZ]);
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue;
    const tRelS = iT >= 0 && Number.isFinite(Number(f[iT])) ? Number(f[iT]) : i;
    all.push({ tRelS, eLoc: x, nLoc: -z, hLoc: y });
  }
  if (all.length <= maxPoints) return all;
  const step = Math.ceil(all.length / maxPoints);
  return all.filter((_, i) => i % step === 0 || i === all.length - 1);
}

// --- 3. Georeferenziazione rigida 3D (Helmert su marker comuni) ------------

export function georeferenceKhimairaSession(
  markers: KhimairaMarker[],
  trajectory: KhimairaPose[],
  knownPoints: GcpPoint[],
): KhimairaGeorefResult | null {
  const byKey = new Map<string, GcpPoint>();
  for (const p of knownPoints) {
    const k = p.name.trim().toUpperCase();
    if (k && !byKey.has(k)) byKey.set(k, p);
  }
  const pairs: { marker: KhimairaMarker; gcp: GcpPoint }[] = [];
  for (const m of markers) {
    const hit = byKey.get(m.label.trim().toUpperCase()) ?? byKey.get(m.id.trim().toUpperCase());
    if (hit) pairs.push({ marker: m, gcp: hit });
  }
  if (!pairs.length) return null;

  const fit = rigid2d(
    pairs.map((p) => ({
      from: [p.marker.eLoc, p.marker.nLoc] as [number, number],
      to: [p.gcp.e, p.gcp.n] as [number, number],
    })),
    0,
  );
  if (!fit) return null;

  const hDiffs = pairs
    .filter((p) => p.gcp.h != null && Number.isFinite(p.gcp.h))
    .map((p) => p.gcp.h! - p.marker.hLoc);
  const dh = hDiffs.length ? hDiffs.reduce((s, d) => s + d, 0) / hDiffs.length : 0;

  const c = Math.cos(fit.theta);
  const s = Math.sin(fit.theta);
  const transform = (eLoc: number, nLoc: number, hLoc: number) => ({
    e: c * eLoc - s * nLoc + fit.tx,
    n: s * eLoc + c * nLoc + fit.ty,
    h: hLoc + dh,
  });

  const matched: GeorefMatch[] = pairs.map((p, i) => {
    const [de, dn] = fit.residuals[i];
    const dhRes = p.gcp.h != null ? p.marker.hLoc + dh - p.gcp.h : null;
    return { marker: p.marker, gcp: p.gcp, de, dn, dh: dhRes };
  });

  const rmsH =
    matched.length >= 2
      ? Math.sqrt(matched.reduce((acc, m) => acc + m.de * m.de + m.dn * m.dn, 0) / matched.length)
      : 0;
  const vRes = matched.map((m) => m.dh).filter((d): d is number => d != null);
  const rmsV = vRes.length >= 2 ? Math.sqrt(vRes.reduce((acc, d) => acc + d * d, 0) / vRes.length) : null;

  let rotationDeg = (-fit.theta * 180) / Math.PI;
  rotationDeg = ((rotationDeg + 540) % 360) - 180;

  // ARKit (X, Y, Z) -> eLoc = X, nLoc = -Z, hLoc = Y
  // E = c*X + s*Z + tx ; N = s*X - c*Z + ty ; H = Y + dh
  const matrix4x4 = [
    [c, 0, s, fit.tx],
    [s, 0, -c, fit.ty],
    [0, 1, 0, dh],
    [0, 0, 0, 1],
  ];

  return {
    matched,
    rotationDeg,
    thetaRad: fit.theta,
    tx: fit.tx,
    ty: fit.ty,
    dh,
    rmsH,
    rmsV,
    markersWorld: markers.map((m) => ({ marker: m, ...transform(m.eLoc, m.nLoc, m.hLoc) })),
    trajectoryWorld: trajectory.map((p) => ({ tRelS: p.tRelS, ...transform(p.eLoc, p.nLoc, p.hLoc) })),
    matrix4x4,
  };
}
