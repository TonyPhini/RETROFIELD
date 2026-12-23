// Ricevitore esterno che passa dal telefono: un accessorio certificato Apple (MFi: Bad Elf, Emlid
// Reach RX) su iPhone, una posizione fittizia su Android. Le sue posizioni arrivano come quelle del
// GPS del telefono, ma sono dell'antenna in cima alla palina e al centimetro
// (docs/GEODESIA_SENSORI.md §3). Solo conti: si prova con `node scripts/check-external.ts`.

import type { Fix } from './gnss_rules';

/// Una posizione come la dà il telefono.
export interface PhonePosition {
  lat: number;
  lon: number;
  /// Precisioni dichiarate, m.
  accuracy: number;
  altitude: number | null;
  altitudeAccuracy: number | null;
  /// Quota ellissoidica: la dà solo il codice nativo di iOS.
  ellipsoidal?: number | null;
  /// Millisecondi dal 1970.
  timestamp: number;
}

/// Il GPS di un telefono non scende sotto il metro: chi dichiara meno è un ricevitore esterno.
export const PHONE_BEST_M = 1;
export const looksExternal = (accuracy: number) => accuracy > 0 && accuracy < PHONE_BEST_M;

/// Quanto la quota ellissoidica può staccarsi da «mare + geoide» prima di non crederle, m.
const GEOID_AGREES_M = 3;

/// La posizione come epoca di un ricevitore, all'altezza dell'antenna. `seaLevel`: la quota del
/// telefono è già sul mare (iOS) o è ellissoidica (gli altri). `undulation`: geoide EGM2008 lì.
export function externalFix(p: PhonePosition, seaLevel: boolean, undulation: number | null): Fix {
  // Alcuni accessori danno sempre quota 0 esatta: vuol dire che non c'è.
  const altitude = p.altitude != null && Number.isFinite(p.altitude) && p.altitude !== 0 && (p.altitudeAccuracy == null || p.altitudeAccuracy > 0) ? p.altitude : null;
  let hEll = seaLevel ? null : altitude;
  const hMsl = seaLevel ? altitude : null;
  if (seaLevel && hMsl != null && p.ellipsoidal != null && undulation != null && Math.abs(p.ellipsoidal - hMsl - undulation) <= GEOID_AGREES_M) hEll = p.ellipsoidal;
  const t = new Date(p.timestamp);
  const midnight = Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), t.getUTCDate());
  const sigma = p.accuracy / Math.SQRT2;
  return {
    time: (p.timestamp - midnight) / 1000,
    date: [t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate()],
    lat: p.lat,
    lon: p.lon,
    h_ell: hEll,
    h_msl: hMsl,
    solution: 'external',
    satellites: null,
    hdop: null,
    pdop: null,
    sigma_lat: sigma,
    sigma_lon: sigma,
    sigma_alt: altitude != null && p.altitudeAccuracy != null ? p.altitudeAccuracy : null,
    age: null,
    station: null,
  };
}
