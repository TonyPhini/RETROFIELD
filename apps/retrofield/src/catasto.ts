// Catasto Italia: proiezione Cassini-Soldner su 31 origini (ellissoide Bessel 1841), da correggere (CATASTO_READY)
// e import/export del libretto Pregeo (.dat, Agenzia delle Entrate) — logica pura senza DOM.

import type { PointRecord } from './pointsio.ts';

/// La parte catastale non si vede nell'app finché non è verificata (rapporto del 23/12/2026, n. 24):
/// 28 delle 31 origini qui sotto non sono quelle del Catasto (all'Aquila 11 km di differenza), manca
/// il passaggio da WGS84 al datum catastale e nel libretto i punti senza quota valgono 0 m. Prima di
/// rimetterla: origini da Trevisani (2003), datum, e un file Pregeo vero con cui confrontarsi.
export const CATASTO_READY: boolean = false;

export interface CatastoOrigin {
  id: string;
  name: string;
  /// Latitudine e longitudine (WGS84 gradi) dell'origine catastale.
  lat: number;
  lon: number;
}

/// Origini Cassini-Soldner in coordinate WGS84: quasi tutte da sostituire con quelle vere del Catasto.
export const CATASTO_ORIGINS: CatastoOrigin[] = [
  { id: 'RM', name: 'Roma (Monte Mario)', lat: 41.924403, lon: 12.452130 },
  { id: 'MI', name: 'Milano (Duomo)', lat: 45.464161, lon: 9.191926 },
  { id: 'TO', name: 'Torino (Palazzo Madama)', lat: 45.071068, lon: 7.685769 },
  { id: 'GE', name: 'Genova (Osservatorio)', lat: 44.414320, lon: 8.921940 },
  { id: 'BO', name: 'Bologna (Osservatorio)', lat: 44.496970, lon: 11.352650 },
  { id: 'FI', name: 'Firenze (Osservatorio)', lat: 43.776560, lon: 11.255870 },
  { id: 'NA', name: 'Napoli (Capodimonte)', lat: 40.863050, lon: 14.255730 },
  { id: 'BA', name: 'Bari (Semaforo)', lat: 41.125750, lon: 16.866670 },
  { id: 'AN', name: 'Ancona (Monte Cappuccini)', lat: 43.621350, lon: 13.516950 },
  { id: 'VE', name: 'Venezia (San Marco)', lat: 45.434050, lon: 12.339020 },
  { id: 'VR', name: 'Verona (Torre Lamberti)', lat: 45.443050, lon: 10.997710 },
  { id: 'PD', name: 'Padova (Osservatorio)', lat: 45.402120, lon: 11.868650 },
  { id: 'UD', name: 'Udine (Castello)', lat: 46.063780, lon: 13.236750 },
  { id: 'PG', name: 'Perugia (Osservatorio)', lat: 43.112160, lon: 12.388780 },
  { id: 'AQ', name: 'L’Aquila (Forte)', lat: 42.354010, lon: 13.404680 },
  { id: 'CB', name: 'Campobasso (Castello)', lat: 41.563050, lon: 14.656210 },
  { id: 'PZ', name: 'Potenza (Torre Guevara)', lat: 40.638890, lon: 15.805560 },
  { id: 'CZ', name: 'Catanzaro (Torre)', lat: 38.909720, lon: 16.587500 },
  { id: 'PA', name: 'Palermo (Osservatorio)', lat: 38.111220, lon: 13.351940 },
  { id: 'CT', name: 'Catania (Osservatorio)', lat: 37.503610, lon: 15.083330 },
  { id: 'CA', name: 'Cagliari (Torre San Pancrazio)', lat: 39.221390, lon: 9.117220 },
  { id: 'SS', name: 'Sassari (Castello)', lat: 40.726670, lon: 8.560000 },
  { id: 'SI', name: 'Siena (Torre del Mangia)', lat: 43.318330, lon: 11.331670 },
  { id: 'LU', name: 'Lucca (Torre delle Ore)', lat: 43.843060, lon: 10.503610 },
  { id: 'MO', name: 'Modena (Osservatorio)', lat: 44.648060, lon: 10.929170 },
  { id: 'PR', name: 'Parma (Osservatorio)', lat: 44.801390, lon: 10.328060 },
  { id: 'BS', name: 'Brescia (Castello)', lat: 45.541390, lon: 10.225560 },
  { id: 'BG', name: 'Bergamo (Rocca)', lat: 45.703890, lon: 9.666940 },
  { id: 'TN', name: 'Trento (Castello)', lat: 46.071390, lon: 11.126940 },
  { id: 'BZ', name: 'Bolzano (Duomo)', lat: 46.498060, lon: 11.354720 },
  { id: 'TS', name: 'Trieste (Castello San Giusto)', lat: 45.646390, lon: 13.772220 },
];

// Ellissoide Bessel 1841 (usato dal Catasto Terreni italiano Cassini-Soldner)
const BESSEL_A = 6377397.155;
const BESSEL_F = 1 / 299.1528128;
const BESSEL_E2 = 2 * BESSEL_F - BESSEL_F * BESSEL_F;
const RAD = Math.PI / 180;

function meridianArc(phi: number): number {
  const e2 = BESSEL_E2;
  const e4 = e2 * e2;
  const e6 = e4 * e2;
  return (
    BESSEL_A *
    ((1 - e2 / 4 - (3 * e4) / 64 - (5 * e6) / 256) * phi -
      ((3 * e2) / 8 + (3 * e4) / 32 + (45 * e6) / 1024) * Math.sin(2 * phi) +
      ((15 * e4) / 256 + (45 * e6) / 1024) * Math.sin(4 * phi) -
      ((35 * e6) / 3072) * Math.sin(6 * phi))
  );
}

/// Converte WGS84 (lon, lat gradi) in coordinate catastali Cassini-Soldner (X = Nord, Y = Est in metri).
export function wgs84ToCassini(lonDeg: number, latDeg: number, origin: CatastoOrigin): { xNord: number; yEst: number } {
  const phi = latDeg * RAD;
  const phi0 = origin.lat * RAD;
  const dLam = (lonDeg - origin.lon) * RAD;
  const sinP = Math.sin(phi);
  const cosP = Math.cos(phi);
  const tanP = Math.tan(phi);
  const nu = BESSEL_A / Math.sqrt(1 - BESSEL_E2 * sinP * sinP);
  const A = dLam * cosP;
  const T = tanP * tanP;
  const C = (BESSEL_E2 / (1 - BESSEL_E2)) * cosP * cosP;
  const M = meridianArc(phi);
  const M0 = meridianArc(phi0);

  const yEst = nu * (A - (T * A ** 3) / 6 - ((8 - T + 8 * C) * T * A ** 5) / 120);
  const xNord = M - M0 + nu * tanP * ((A * A) / 2 + ((5 - T + 6 * C) * A ** 4) / 24);
  return { xNord, yEst };
}

/// Converte coordinate catastali Cassini-Soldner (X = Nord, Y = Est in metri) in WGS84 (lon, lat gradi).
export function cassiniToWgs84(xNord: number, yEst: number, origin: CatastoOrigin): { lon: number; lat: number } {
  const phi0 = origin.lat * RAD;
  const M1 = meridianArc(phi0) + xNord;
  const e2 = BESSEL_E2;
  const e1 = (1 - Math.sqrt(1 - e2)) / (1 + Math.sqrt(1 - e2));
  const mu1 = M1 / (BESSEL_A * (1 - e2 / 4 - (3 * e2 * e2) / 64 - (5 * e2 ** 3) / 256));
  const phi1 =
    mu1 +
    ((3 * e1) / 2 - (27 * e1 ** 3) / 32) * Math.sin(2 * mu1) +
    ((21 * e1 * e1) / 16 - (55 * e1 ** 4) / 32) * Math.sin(4 * mu1) +
    ((151 * e1 ** 3) / 96) * Math.sin(6 * mu1);

  const sin1 = Math.sin(phi1);
  const cos1 = Math.cos(phi1);
  const tan1 = Math.tan(phi1);
  const nu1 = BESSEL_A / Math.sqrt(1 - e2 * sin1 * sin1);
  const rho1 = (BESSEL_A * (1 - e2)) / (1 - e2 * sin1 * sin1) ** 1.5;
  const T1 = tan1 * tan1;
  const D = yEst / nu1;

  const lat = phi1 - ((nu1 * tan1) / rho1) * ((D * D) / 2 - ((1 + 3 * T1) * D ** 4) / 24);
  const lon = origin.lon * RAD + (D - (T1 * D ** 3) / 3 + ((1 + 3 * T1) * T1 * D ** 5) / 15) / cos1;
  return { lon: lon / RAD, lat: lat / RAD };
}

/// Trova l'origine catastale italiana più vicina a un punto WGS84.
export function nearestCatastoOrigin(lon: number, lat: number): CatastoOrigin {
  let best = CATASTO_ORIGINS[0];
  let bestD = Infinity;
  for (const o of CATASTO_ORIGINS) {
    const d = Math.hypot(o.lon - lon, o.lat - lat);
    if (d < bestD) {
      bestD = d;
      best = o;
    }
  }
  return best;
}

// --- Libretto Pregeo (.dat, Agenzia delle Entrate) -------------------------

const WGS84_A = 6378137.0;
const WGS84_E2 = 0.00669437999014;

function wgs84ToEcef(lonDeg: number, latDeg: number, h: number): [number, number, number] {
  const phi = latDeg * RAD;
  const lam = lonDeg * RAD;
  const sinP = Math.sin(phi);
  const cosP = Math.cos(phi);
  const N = WGS84_A / Math.sqrt(1 - WGS84_E2 * sinP * sinP);
  return [(N + h) * cosP * Math.cos(lam), (N + h) * cosP * Math.sin(lam), (N * (1 - WGS84_E2) + h) * sinP];
}

export interface PregeoPoint {
  name: string;
  lon: number;
  lat: number;
  h: number;
  e: number;
  n: number;
  code: string;
  antennaH?: number;
}

export interface PregeoOptions {
  municipality?: string;
  sheet?: string;
  surveyor?: string;
  origin?: CatastoOrigin;
}

/// Genera un libretto Pregeo (.dat) con righe 0 (testata), 9 (parametri), 1 (base GPS ECEF),
/// 2 (vettori GPS dX,dY,dZ) e 8 (coordinate catastali Cassini-Soldner / piane).
export function exportPregeoDat(title: string, points: PregeoPoint[], opts: PregeoOptions = {}): string {
  const today = new Date();
  const ddmmyyyy = `${String(today.getDate()).padStart(2, '0')}${String(today.getMonth() + 1).padStart(2, '0')}${today.getFullYear()}`;
  const lines: string[] = [
    `0|${ddmmyyyy}|0|${opts.municipality || 'COMUNE'}|${opts.sheet || '001'}|${title.slice(0, 20)}|${opts.surveyor || 'RETROFIELD'}|`,
    `9|20|10|0|-0|PREGEO 10|RETROFIELD|`,
  ];
  if (points.length) {
    const base = points[0];
    const [bx, by, bz] = wgs84ToEcef(base.lon, base.lat, base.h);
    lines.push(`1|${base.name}|${bx.toFixed(4)},${by.toFixed(4)},${bz.toFixed(4)}|${(base.antennaH ?? 2.0).toFixed(3)}|BASE RETROFIELD|`);
    for (let i = 1; i < points.length; i++) {
      const p = points[i];
      const [x, y, z] = wgs84ToEcef(p.lon, p.lat, p.h);
      const dx = x - bx;
      const dy = y - by;
      const dz = z - bz;
      lines.push(
        `2|${p.name}|${dx.toFixed(4)},${dy.toFixed(4)},${dz.toFixed(4)}|0.000400,0.000000,0.000000,0.000400,0.000000,0.000900|${(p.antennaH ?? 2.0).toFixed(3)}|${p.code || 'RIL'}|`,
      );
    }
    for (const p of points) {
      const c = opts.origin ? wgs84ToCassini(p.lon, p.lat, opts.origin) : { xNord: p.n, yEst: p.e };
      lines.push(`8|${p.name}|${c.xNord.toFixed(3)}|${c.yEst.toFixed(3)}|${p.h.toFixed(3)}|${p.code || 'PF'}|`);
    }
  }
  return lines.join('\r\n') + '\r\n';
}

/// Legge le righe di coordinate `8|<nome>|<Nord>|<Est>|[<Quota>]|<note>|` da un libretto Pregeo (.dat).
export function parsePregeoDat(text: string): PointRecord[] {
  const out: PointRecord[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line.startsWith('8|')) continue;
    const f = line.split('|');
    if (f.length < 4) continue;
    const name = f[1].trim();
    const n = Number(f[2].trim().replace(',', '.'));
    const e = Number(f[3].trim().replace(',', '.'));
    if (!name || !Number.isFinite(n) || !Number.isFinite(e)) continue;
    // In Pregeo riga 8: campo 4 può essere la quota oppure la descrizione/codice.
    const maybeH = f[4] ? Number(f[4].trim().replace(',', '.')) : NaN;
    const hasH = Number.isFinite(maybeH) && f[4].trim() !== '';
    const code = (hasH ? f[5] : f[4])?.trim() ?? '';
    out.push({ name, e, n, h: hasH ? maybeH : null, code, description: 'Pregeo .dat' });
  }
  return out;
}
