// Strumenti geodetici e di conversione multi-CRS (logica pura senza DOM, verificata da Node):
// - Formattazione e parsing DMS / DM / Gradi decimali
// - Codifica e decodifica MGRS (NATO Military Grid Reference System, precisione 1 m)
// - Fattori geodetici puntuali: convergenza al meridiano γ, fattore di scala k, fattore combinato CSF (ppm),
//   deriva tettonica ITRF2020 → ETRF2000 (RDN2008) all'epoca corrente
// - Generatore ESRI WKT (.prj) per esportazioni Shapefile nel CRS nativo del progetto.

import proj4 from 'proj4';
import { nearestCatastoOrigin, wgs84ToCassini } from './catasto.ts';
import {
  canonicalCrs,
  crsSystem,
  currentEpoch,
  fromWgs84,
  geoidNameAt,
  geoidUndulation,
  itrfToEtrf2000,
} from './geodesy.ts';

const RAD = Math.PI / 180;
const GRS80_A = 6378137.0;
const GRS80_F = 1 / 298.257222101;
const GRS80_E2 = GRS80_F * (2 - GRS80_F);

// --- 1. DMS / DM / Decimal Degrees -----------------------------------------

export function formatDms(deg: number, axis: 'lat' | 'lon', decimals = 3): string {
  const hemi = axis === 'lat' ? (deg >= 0 ? 'N' : 'S') : deg >= 0 ? 'E' : 'W';
  const abs = Math.abs(deg);
  let d = Math.floor(abs);
  const mFloat = (abs - d) * 60;
  let m = Math.floor(mFloat);
  let s = (mFloat - m) * 60;
  const factor = 10 ** decimals;
  s = Math.round(s * factor) / factor;
  if (s >= 60) {
    s = 0;
    m += 1;
  }
  if (m >= 60) {
    m = 0;
    d += 1;
  }
  return `${d}° ${String(m).padStart(2, '0')}' ${s.toFixed(decimals).padStart(decimals + 3, '0')}" ${hemi}`;
}

function parseSingleAngle(raw: string): { value: number; hemi: 'N' | 'S' | 'E' | 'W' | null } | null {
  const s = raw.trim().toUpperCase();
  if (!s) return null;
  const hemiMatch = s.match(/[NSEW]/);
  const hemi = (hemiMatch?.[0] as 'N' | 'S' | 'E' | 'W' | undefined) ?? null;
  const cleaned = s
    .replace(/[NSEW]/g, ' ')
    .replace(/[°ºd]/gi, ' ')
    .replace(/[′'’m]/gi, ' ')
    .replace(/[″"”s]/gi, ' ')
    .trim();
  const sign = cleaned.startsWith('-') ? -1 : 1;
  const parts = cleaned
    .replace(/^[+-]/, '')
    .split(/\s+/)
    .filter(Boolean)
    .map((p) => Number(p.replace(',', '.')));
  if (!parts.length || parts.some((n) => !Number.isFinite(n))) return null;
  let val: number;
  if (parts.length === 1) val = parts[0];
  else if (parts.length === 2) val = parts[0] + parts[1] / 60;
  else val = parts[0] + parts[1] / 60 + parts[2] / 3600;
  val *= sign;
  if (hemi === 'S' || hemi === 'W') val = -Math.abs(val);
  else if (hemi === 'N' || hemi === 'E') val = Math.abs(val);
  return { value: val, hemi };
}

/// Interpreta una coppia di coordinate geografiche in DD, DM o DMS (es. "41°54'10\"N, 12°29'47\"E"
/// oppure "41.9028, 12.4964" oppure "12.4964 E 41.9028 N"). Restituisce { lon, lat } o null.
export function parseLatLonString(input: string): { lon: number; lat: number } | null {
  const trimmed = input.trim();
  if (!trimmed) return null;

  // 1) Se ci sono esplicitamente gli emisferi N/S ed E/W, estrai le due parti con regex.
  const hemiParts = trimmed.match(/[+-]?\d+(?:[.,]\d+)?(?:\s*[°ºd'′’"″”\s]\s*\d+(?:[.,]\d+)?){0,2}\s*[°º'"′″]?\s*[NSEW]/gi);
  if (hemiParts && hemiParts.length === 2) {
    const a = parseSingleAngle(hemiParts[0]);
    const b = parseSingleAngle(hemiParts[1]);
    if (a && b) {
      let lat: number | null = null;
      let lon: number | null = null;
      for (const p of [a, b]) {
        if (p.hemi === 'N' || p.hemi === 'S') lat = p.value;
        else if (p.hemi === 'E' || p.hemi === 'W') lon = p.value;
      }
      if (lat != null && lon != null && Math.abs(lat) <= 90 && Math.abs(lon) <= 180) {
        return { lon, lat };
      }
    }
  }

  // 2) Separatore virgola o punto e virgola: lat, lon (ordine standard GPS/Google Maps)
  const sep = trimmed.includes(';') ? ';' : trimmed.includes(',') ? ',' : null;
  if (sep) {
    const pieces = trimmed.split(sep).map((x) => x.trim()).filter(Boolean);
    if (pieces.length === 2) {
      const a = parseSingleAngle(pieces[0]);
      const b = parseSingleAngle(pieces[1]);
      if (a && b && Math.abs(a.value) <= 90 && Math.abs(b.value) <= 180) {
        return { lat: a.value, lon: b.value };
      }
    }
  }

  // 3) Due numeri separati da spazio: lat lon
  const sp = trimmed.split(/\s+/).filter(Boolean);
  if (sp.length === 2) {
    const a = parseSingleAngle(sp[0]);
    const b = parseSingleAngle(sp[1]);
    if (a && b && Math.abs(a.value) <= 90 && Math.abs(b.value) <= 180) {
      return { lat: a.value, lon: b.value };
    }
  }
  return null;
}

// --- 2. MGRS (NATO Military Grid Reference System) -------------------------

const MGRS_LAT_BANDS = 'CDEFGHJKLMNPQRSTUVWX'; // 80°S..84°N (banda X = 12°)
const SET1_E = 'ABCDEFGH';
const SET2_E = 'JKLMNPQR';
const SET3_E = 'STUVWXYZ';
const SET_N_ODD = 'ABCDEFGHJKLMNPQRSTUV';
const SET_N_EVEN = 'FGHJKLMNPQRSTUVABCDE';

function utmZoneFor(lon: number, lat: number): number {
  let zone = Math.floor((lon + 180) / 6) + 1;
  if (lat >= 56 && lat < 64 && lon >= 3 && lon < 12) zone = 32; // Norvegia
  if (lat >= 72 && lat < 84) {
    if (lon >= 0 && lon < 9) zone = 31;
    else if (lon >= 9 && lon < 21) zone = 33;
    else if (lon >= 21 && lon < 33) zone = 35;
    else if (lon >= 33 && lon < 42) zone = 37;
  }
  return Math.max(1, Math.min(60, zone));
}

function latBandFor(lat: number): string {
  if (lat < -80 || lat > 84) throw new Error('MGRS is defined between 80°S and 84°N');
  const idx = Math.min(19, Math.floor((lat + 80) / 8));
  return MGRS_LAT_BANDS[idx];
}

type UtmConverter = { forward(p: [number, number]): [number, number]; inverse(p: [number, number]): [number, number] };
const utmCache = new Map<string, UtmConverter>();
function utmProj(zone: number, north: boolean): UtmConverter {
  const key = `${zone}${north ? 'N' : 'S'}`;
  let p = utmCache.get(key);
  if (!p) {
    p = proj4(
      '+proj=longlat +datum=WGS84 +no_defs',
      `+proj=utm +zone=${zone}${north ? '' : ' +south'} +datum=WGS84 +units=m +no_defs`,
    ) as unknown as UtmConverter;
    utmCache.set(key, p);
  }
  return p;
}

/// Codifica WGS84 (lon, lat) in stringa MGRS (precisione 1..5 cifre; 5 = 1 metro).
export function wgs84ToMgrs(lon: number, lat: number, precision = 5): string {
  const p = Math.max(1, Math.min(5, Math.round(precision)));
  const zone = utmZoneFor(lon, lat);
  const band = latBandFor(lat);
  const [e, n] = utmProj(zone, lat >= 0).forward([lon, lat]);

  const eSet = (zone - 1) % 3 === 0 ? SET1_E : (zone - 1) % 3 === 1 ? SET2_E : SET3_E;
  const nSet = zone % 2 === 1 ? SET_N_ODD : SET_N_EVEN;
  const colIdx = Math.max(0, Math.min(7, Math.floor(e / 100000) - 1));
  const rowIdx = ((Math.floor(n / 100000) % 20) + 20) % 20;
  const sq = eSet[colIdx] + nSet[rowIdx];

  const div = 10 ** (5 - p);
  const eStr = String(Math.floor((e % 100000) / div)).padStart(p, '0');
  const nStr = String(Math.floor((n % 100000) / div)).padStart(p, '0');
  return `${zone}${band} ${sq} ${eStr} ${nStr}`;
}

/// Decodifica una stringa MGRS (es. "33T TG 92280 41705" o "33TTG9228041705") in WGS84 { lon, lat }.
export function mgrsToWgs84(raw: string): { lon: number; lat: number } | null {
  const clean = raw.trim().toUpperCase().replace(/\s+/g, '');
  const m = clean.match(/^(\d{1,2})([C-HJ-NP-X])([A-HJ-NP-Z])([A-HJ-NP-V])(\d{2,10})$/);
  if (!m) return null;
  const zone = Number(m[1]);
  const band = m[2];
  const colChar = m[3];
  const rowChar = m[4];
  const digits = m[5];
  if (zone < 1 || zone > 60 || digits.length % 2 !== 0) return null;

  const eSet = (zone - 1) % 3 === 0 ? SET1_E : (zone - 1) % 3 === 1 ? SET2_E : SET3_E;
  const nSet = zone % 2 === 1 ? SET_N_ODD : SET_N_EVEN;
  const colIdx = eSet.indexOf(colChar);
  const rowIdx = nSet.indexOf(rowChar);
  if (colIdx < 0 || rowIdx < 0) return null;

  const half = digits.length / 2;
  const scale = 10 ** (5 - half);
  const eRem = (Number(digits.slice(0, half)) + 0.5) * scale;
  const nRem = (Number(digits.slice(half)) + 0.5) * scale;
  const easting = (colIdx + 1) * 100000 + eRem;

  const bandIdx = MGRS_LAT_BANDS.indexOf(band);
  const north = bandIdx >= 10; // 'N' è indice 10
  const minLat = -80 + bandIdx * 8;
  const proj = utmProj(zone, north);
  const zoneCenterLon = (zone - 1) * 6 - 180 + 3;
  const minNorthing = proj.forward([zoneCenterLon, minLat])[1];

  let northing = rowIdx * 100000 + nRem;
  while (northing < minNorthing - 100000) northing += 2_000_000;
  // Gestisce il passaggio di ciclo da 2.000 km sul bordo inferiore della banda
  let [wLon, wLat] = proj.inverse([easting, northing]);
  if (wLat < minLat - 0.5) {
    northing += 2_000_000;
    [wLon, wLat] = proj.inverse([easting, northing]);
  }
  return { lon: wLon, lat: wLat };
}

// --- 3. Fattori Geodetici Puntuali (Convergenza γ, Fattore di Scala k, CSF, Deriva Epoca) ---

export interface GeodeticFactors {
  crsCode: number;
  crsName: string;
  /// Convergenza al meridiano (gradi, positiva quando il Nord geografico è a Est del Nord reticolo).
  convergenceDeg: number;
  convergenceGon: number;
  /// Fattore di scala cartografico k (es. 0.999600 sul meridiano centrale UTM).
  gridScaleFactor: number;
  /// Fattore di quota R / (R + h) (1 se h = 0).
  elevationFactor: number;
  /// Fattore combinato suolo→reticolo CSF = k * EF.
  combinedFactor: number;
  /// Scarto in ppm = (CSF - 1) * 1e6.
  combinedPpm: number;
  /// Ondulazione geoidica N (m) e nome del modello (EGM2008 / ITALGEO / GTX / ISG).
  geoidN: number | null;
  geoidName: string | null;
  /// Spostamento ITRF2020 → ETRF2000 (RDN2008) all'epoca corrente (metri).
  epochYear: number;
  epochShiftE: number;
  epochShiftN: number;
  epochShiftH: number;
}

/// Calcola convergenza al meridiano, fattore di scala cartografico, fattore combinato e deriva d'epoca.
export function geodeticFactors(code: number, lon: number, lat: number, hEll = 0, epoch = currentEpoch()): GeodeticFactors {
  const sys = crsSystem(code);
  const phi = lat * RAD;
  const sinP = Math.sin(phi);
  const cosP = Math.cos(phi);
  const denom = 1 - GRS80_E2 * sinP * sinP;
  // Raggi di curvatura principali dell'ellissoide GRS80 (meridiano M, gran normale N)
  const rhoM = (GRS80_A * (1 - GRS80_E2)) / denom ** 1.5;
  const nuN = GRS80_A / Math.sqrt(denom);
  const rMean = Math.sqrt(rhoM * nuN);

  let convergenceDeg = 0;
  let k = 1;
  if (sys && !sys.geographic) {
    const dLat = 1e-4; // ~11 m lungo il meridiano
    const p1 = fromWgs84(code, lon, lat - dLat);
    const p2 = fromWgs84(code, lon, lat + dLat);
    const dE = p2.x - p1.x;
    const dN = p2.y - p1.y;
    // Convergenza γ (convenzione IGM/EPSG: γ = (λ - λ₀) sin φ, Azimut reticolo = Azimut vero − γ)
    convergenceDeg = -Math.atan2(dE, dN) / RAD;
    const gridDistM = Math.hypot(dE, dN);
    const ellipDistM = rhoM * (2 * dLat * RAD);
    if (ellipDistM > 0 && Number.isFinite(gridDistM)) {
      k = gridDistM / ellipDistM;
    }
  }

  const elevationFactor = rMean / (rMean + hEll);
  const combinedFactor = k * elevationFactor;
  const combinedPpm = (combinedFactor - 1) * 1e6;

  // Deriva tettonica ITRF2020 → ETRF2000 (RDN2008) in metri locali (Est, Nord, Quota)
  const [eLon, eLat, eH] = itrfToEtrf2000(lon, lat, hEll, epoch);
  const epochShiftE = (eLon - lon) * RAD * nuN * cosP;
  const epochShiftN = (eLat - lat) * RAD * rhoM;
  const epochShiftH = eH - hEll;

  return {
    crsCode: sys?.code ?? code,
    crsName: sys?.name ?? `EPSG:${code}`,
    convergenceDeg,
    convergenceGon: convergenceDeg * (10 / 9),
    gridScaleFactor: k,
    elevationFactor,
    combinedFactor,
    combinedPpm,
    geoidN: geoidUndulation(lon, lat),
    geoidName: geoidNameAt(lon, lat),
    epochYear: epoch,
    epochShiftE,
    epochShiftN,
    epochShiftH,
  };
}

// --- 4. Conversione simultanea multi-CRS per un punto ----------------------

export interface MultiCrsSnapshot {
  lon: number;
  lat: number;
  h: number | null;
  dmsLat: string;
  dmsLon: string;
  project: { code: number; label: string; e: number; n: number; region?: string; accuracy?: number } | null;
  rdn2008: { code: number; label: string; e: number; n: number };
  gaussBoaga: { code: number; label: string; e: number; n: number; region?: string };
  mgrs: string | null;
  catasto: { originId: string; originName: string; xNord: number; yEst: number };
  factors: GeodeticFactors;
}

export function convertPointAllSystems(lon: number, lat: number, projectCode: number | null, h: number | null = null): MultiCrsSnapshot {
  const projSys = projectCode != null ? crsSystem(projectCode) : undefined;
  let project: MultiCrsSnapshot['project'] = null;
  if (projSys && !projSys.geographic) {
    const c = fromWgs84(projSys.code, lon, lat);
    project = { code: projSys.code, label: projSys.short, e: c.x, n: c.y, region: c.region, accuracy: c.accuracy };
  }

  const rdnCode = lon < 12 ? 7791 : lon < 18 ? 7792 : 7793;
  const rdnC = fromWgs84(rdnCode, lon, lat);
  const gbCode = lon < 12 ? 3003 : 3004;
  const gbC = fromWgs84(gbCode, lon, lat);

  let mgrs: string | null = null;
  try {
    mgrs = wgs84ToMgrs(lon, lat, 5);
  } catch {
    mgrs = null;
  }

  const orig = nearestCatastoOrigin(lon, lat);
  const cas = wgs84ToCassini(lon, lat, orig);
  const factors = geodeticFactors(projSys?.code ?? rdnCode, lon, lat, h ?? 0);

  return {
    lon,
    lat,
    h,
    dmsLat: formatDms(lat, 'lat'),
    dmsLon: formatDms(lon, 'lon'),
    project,
    rdn2008: { code: rdnCode, label: crsSystem(rdnCode)?.short ?? `EPSG:${rdnCode}`, e: rdnC.x, n: rdnC.y },
    gaussBoaga: { code: gbCode, label: crsSystem(gbCode)?.short ?? `EPSG:${gbCode}`, e: gbC.x, n: gbC.y, region: gbC.region },
    mgrs,
    catasto: { originId: orig.id, originName: orig.name, xNord: cas.xNord, yEst: cas.yEst },
    factors,
  };
}

// --- 5. ESRI WKT (.prj) per Shapefile proiettati ---------------------------

export const WGS84_ESRI_WKT =
  'GEOGCS["GCS_WGS_1984",DATUM["D_WGS_1984",SPHEROID["WGS_1984",6378137.0,298.257223563]],PRIMEM["Greenwich",0.0],UNIT["Degree",0.0174532925199433]]';

/// Restituisce il testo ESRI WKT (.prj) per i CRS supportati nativamente da Shapefile;
/// `null` per CRS esotici (in quel caso l'esportazione Shapefile usa WGS84).
export function esriPrjWkt(code: number | null): string | null {
  if (code == null) return null;
  const c = canonicalCrs(code);
  if (c === 4326) return WGS84_ESRI_WKT;
  if (c === 3857) {
    return 'PROJCS["WGS_1984_Web_Mercator_Auxiliary_Sphere",GEOGCS["GCS_WGS_1984",DATUM["D_WGS_1984",SPHEROID["WGS_1984",6378137.0,298.257223563]],PRIMEM["Greenwich",0.0],UNIT["Degree",0.0174532925199433]],PROJECTION["Mercator_Auxiliary_Sphere"],PARAMETER["False_Easting",0.0],PARAMETER["False_Northing",0.0],PARAMETER["Central_Meridian",0.0],PARAMETER["Standard_Parallel_1",0.0],PARAMETER["Auxiliary_Sphere_Type",0.0],UNIT["Meter",1.0]]';
  }
  if (c === 7791 || c === 7792 || c === 7793) {
    const zone = c === 7791 ? 32 : c === 7792 ? 33 : 34;
    const cm = zone * 6 - 183;
    return `PROJCS["RDN2008_UTM_zone_${zone}N",GEOGCS["GCS_RDN2008",DATUM["D_Rete_Dinamica_Nazionale_2008",SPHEROID["GRS_1980",6378137.0,298.257222101]],PRIMEM["Greenwich",0.0],UNIT["Degree",0.0174532925199433]],PROJECTION["Transverse_Mercator"],PARAMETER["False_Easting",500000.0],PARAMETER["False_Northing",0.0],PARAMETER["Central_Meridian",${cm}.0],PARAMETER["Scale_Factor",0.9996],PARAMETER["Latitude_Of_Origin",0.0],UNIT["Meter",1.0]]`;
  }
  if (c === 7794) {
    return 'PROJCS["RDN2008_Italy_zone",GEOGCS["GCS_RDN2008",DATUM["D_Rete_Dinamica_Nazionale_2008",SPHEROID["GRS_1980",6378137.0,298.257222101]],PRIMEM["Greenwich",0.0],UNIT["Degree",0.0174532925199433]],PROJECTION["Transverse_Mercator"],PARAMETER["False_Easting",7000000.0],PARAMETER["False_Northing",0.0],PARAMETER["Central_Meridian",12.0],PARAMETER["Scale_Factor",0.9985],PARAMETER["Latitude_Of_Origin",0.0],UNIT["Meter",1.0]]';
  }
  if (c === 3003 || c === 3004) {
    const zone = c === 3003 ? 1 : 2;
    const cm = c === 3003 ? 9 : 15;
    const fe = c === 3003 ? 1500000 : 2520000;
    return `PROJCS["Monte_Mario_Italy_${zone}",GEOGCS["GCS_Monte_Mario",DATUM["D_Monte_Mario",SPHEROID["International_1924",6378388.0,297.0]],PRIMEM["Greenwich",0.0],UNIT["Degree",0.0174532925199433]],PROJECTION["Transverse_Mercator"],PARAMETER["False_Easting",${fe}.0],PARAMETER["False_Northing",0.0],PARAMETER["Central_Meridian",${cm}.0],PARAMETER["Scale_Factor",0.9996],PARAMETER["Latitude_Of_Origin",0.0],UNIT["Meter",1.0]]`;
  }
  if (c >= 25828 && c <= 25838) {
    const zone = c - 25800;
    const cm = zone * 6 - 183;
    return `PROJCS["ETRS_1989_UTM_Zone_${zone}N",GEOGCS["GCS_ETRS_1989",DATUM["D_ETRS_1989",SPHEROID["GRS_1980",6378137.0,298.257222101]],PRIMEM["Greenwich",0.0],UNIT["Degree",0.0174532925199433]],PROJECTION["Transverse_Mercator"],PARAMETER["False_Easting",500000.0],PARAMETER["False_Northing",0.0],PARAMETER["Central_Meridian",${cm}.0],PARAMETER["Scale_Factor",0.9996],PARAMETER["Latitude_Of_Origin",0.0],UNIT["Meter",1.0]]`;
  }
  if (c >= 32601 && c <= 32660) {
    const zone = c - 32600;
    const cm = zone * 6 - 183;
    return `PROJCS["WGS_1984_UTM_Zone_${zone}N",GEOGCS["GCS_WGS_1984",DATUM["D_WGS_1984",SPHEROID["WGS_1984",6378137.0,298.257223563]],PRIMEM["Greenwich",0.0],UNIT["Degree",0.0174532925199433]],PROJECTION["Transverse_Mercator"],PARAMETER["False_Easting",500000.0],PARAMETER["False_Northing",0.0],PARAMETER["Central_Meridian",${cm}.0],PARAMETER["Scale_Factor",0.9996],PARAMETER["Latitude_Of_Origin",0.0],UNIT["Meter",1.0]]`;
  }
  if (c >= 32701 && c <= 32760) {
    const zone = c - 32700;
    const cm = zone * 6 - 183;
    return `PROJCS["WGS_1984_UTM_Zone_${zone}S",GEOGCS["GCS_WGS_1984",DATUM["D_WGS_1984",SPHEROID["WGS_1984",6378137.0,298.257223563]],PRIMEM["Greenwich",0.0],UNIT["Degree",0.0174532925199433]],PROJECTION["Transverse_Mercator"],PARAMETER["False_Easting",500000.0],PARAMETER["False_Northing",10000000.0],PARAMETER["Central_Meridian",${cm}.0],PARAMETER["Scale_Factor",0.9996],PARAMETER["Latitude_Of_Origin",0.0],UNIT["Meter",1.0]]`;
  }
  if (c === 23032 || c === 23033) {
    const zone = c === 23032 ? 32 : 33;
    const cm = zone * 6 - 183;
    return `PROJCS["ED_1950_UTM_Zone_${zone}N",GEOGCS["GCS_European_1950",DATUM["D_European_1950",SPHEROID["International_1924",6378388.0,297.0]],PRIMEM["Greenwich",0.0],UNIT["Degree",0.0174532925199433]],PROJECTION["Transverse_Mercator"],PARAMETER["False_Easting",500000.0],PARAMETER["False_Northing",0.0],PARAMETER["Central_Meridian",${cm}.0],PARAMETER["Scale_Factor",0.9996],PARAMETER["Latitude_Of_Origin",0.0],UNIT["Meter",1.0]]`;
  }
  return null;
}
