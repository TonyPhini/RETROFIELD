// Ricevitore GNSS esterno lato interfaccia: collegamento al ponte BLE o a un ricevitore in
// rete TCP (comandi nativi in src-tauri/src/gnss.rs), client NTRIP (src-tauri/src/ntrip.rs),
// altezza dell'antenna, ricevitore simulato per provare nel browser. Le regole di accettazione
// e la media delle epoche stanno in gnss_rules.ts.

import { allowLocalNetwork, invoke } from './invoke';
import { listen } from '@tauri-apps/api/event';
import type { Fix } from './gnss_rules';
import { nmeaWithChecksum, renderSkyplotSvg, renderSnrBarsSvg, type SkySat } from './skyplot';

export * from './gnss_rules';
export { nmeaWithChecksum, renderSkyplotSvg, renderSnrBarsSvg, type SkySat };

// --- collegamento ------------------------------------------------------------

export interface Bridge {
  index: number;
  name: string;
  rssi: number | null;
}

export interface NtripPreset {
  name: string;
  host: string;
  port: number;
  mountpoint: string;
  user: string;
  password: string;
  v2: boolean;
}

export const QUICK_NTRIP_TEMPLATES: NtripPreset[] = [
  { name: 'CentipedeRTK (Open FR/EU)', host: 'caster.centipede.fr', port: 2101, mountpoint: '', user: 'centipede', password: '', v2: false },
  { name: 'RTK2go (Community)', host: 'rtk2go.com', port: 2101, mountpoint: '', user: 'anonymous@example.com', password: '', v2: false },
  { name: 'ItalPoS / HxGN SmartNet', host: 'it.nrtk.eu', port: 2101, mountpoint: 'NRT3-RDN', user: '', password: '', v2: false },
];

type Listener = {
  fix: (f: Fix) => void;
  status: (line: string) => void;
  ntrip?: (s: NtripStatus) => void;
  sky?: (sats: SkySat[]) => void;
  nmea?: (line: string) => void;
};
let listeners: Listener | null = null;
let unlisten: (() => void)[] = [];

export async function startListening(l: Listener) {
  listeners = l;
  if (unlisten.length || !('__TAURI_INTERNALS__' in window)) return;
  unlisten.push(await listen<Fix>('gnss-fix', (e) => listeners?.fix(e.payload)));
  unlisten.push(await listen<string>('gnss-status', (e) => listeners?.status(e.payload)));
  unlisten.push(await listen<NtripStatus>('ntrip-status', (e) => listeners?.ntrip?.(e.payload)));
  unlisten.push(await listen<SkySat[]>('gnss-sky', (e) => listeners?.sky?.(e.payload)));
  unlisten.push(await listen<string>('gnss-nmea', (e) => listeners?.nmea?.(e.payload)));
}

const nativeError = (e: unknown) => new Error(typeof e === 'string' ? e : (e as Error).message);

export async function scanBridges(seconds = 5): Promise<Bridge[]> {
  return invoke<Bridge[]>('gnss_scan', { seconds }).catch((e) => Promise.reject(nativeError(e)));
}

export async function connectBridge(index: number) {
  return invoke('gnss_connect', { index }).catch((e) => Promise.reject(nativeError(e)));
}

/// Ricevitore in rete (Wi-Fi): un controller da campo (es. Raspberry Pi), un ricevitore con server TCP,
/// ser2net, str2str; per provare, `retrofield gnss-sim` sul Mac (porta 10110).
export async function connectTcp(host: string, port: number) {
  await allowLocalNetwork(host);
  return invoke('gnss_connect_tcp', { host, port }).catch((e) => Promise.reject(nativeError(e)));
}

export async function bridgeCommand(command: string) {
  return invoke('gnss_command', { command }).catch((e) => Promise.reject(nativeError(e)));
}

export async function disconnectBridge() {
  stopSimulation();
  return invoke('gnss_disconnect').catch(() => undefined);
}

// --- correzioni NTRIP --------------------------------------------------------

export interface Caster {
  host: string;
  port: number;
  mountpoint: string;
  user: string;
  password: string;
  /// NTRIP 2.0 invece di 1.0.
  v2: boolean;
}

/// Una sorgente della tabella del caster (retrofield_gnss::ntrip::Mount).
export interface Mount {
  name: string;
  identifier: string;
  format: string;
  details: string;
  systems: string;
  network: string;
  country: string;
  lat: number | null;
  lon: number | null;
  needs_gga: boolean;
  network_solution: boolean;
  authentication: string;
}

export interface NtripStatus {
  state: 'connecting' | 'streaming' | 'retrying' | 'error' | 'stopped';
  message: string;
  bytes: number;
  frames: number;
  badCrc: number;
  types: string;
  station: number | null;
  baselineKm: number | null;
  silentS: number;
  forwardErrors: number;
}

export async function sourcetable(c: Caster): Promise<Mount[]> {
  await allowLocalNetwork(c.host);
  return invoke<Mount[]>('ntrip_sourcetable', { args: c }).catch((e) => Promise.reject(nativeError(e)));
}

/// Avvia le correzioni; `near` è la posizione del telefono, per la GGA delle reti VRS finché
/// il ricevitore non ne dà una sua.
export async function ntripStart(c: Caster, near: [number, number] | null) {
  await allowLocalNetwork(c.host);
  return invoke('ntrip_start', { args: { ...c, lon: near?.[0] ?? null, lat: near?.[1] ?? null } }).catch((e) =>
    Promise.reject(nativeError(e)),
  );
}

export async function ntripStop() {
  return invoke('ntrip_stop').catch(() => undefined);
}

/// Distanza dalla base: oltre 20–30 km l'RTK fatica a fissare e la precisione peggiora
/// (circa 1 mm per km in orizzontale).
export function baselineNote(km: number | null): string {
  if (km == null) return '';
  return km > 30 ? `${km.toFixed(1)} km: too far for reliable RTK` : `${km.toFixed(1)} km`;
}

// --- antenna -----------------------------------------------------------------

/// Altezza della palina (dal punto a terra al riferimento dell'antenna, ARP) e offset del
/// centro di fase sopra l'ARP, in metri. Il ricevitore dà la quota del centro di fase.
export interface Antenna {
  pole: number;
  apc: number;
}

export const antennaLabel = (a: Antenna) => `pole ${a.pole.toFixed(3)} m + APC ${a.apc.toFixed(3)} m`;

/// La posizione portata a terra: stesse coordinate, quote meno palina e centro di fase.
export function toGround(f: Fix, a: Antenna): Fix {
  const d = a.pole + a.apc;
  if (!d) return f;
  return { ...f, h_ell: f.h_ell == null ? null : f.h_ell - d, h_msl: f.h_msl == null ? null : f.h_msl - d };
}

// --- ricevitore simulato (browser e prove) -----------------------------------

let simTimer: ReturnType<typeof setInterval> | null = null;

function simSatellites(t: number): SkySat[] {
  const shift = (t * 0.6) % 360;
  return [
    { constellation: 'GPS', prn: 3, elevation: 68, azimuth: (35 + shift) % 360, snr: 45, used: true },
    { constellation: 'GPS', prn: 12, elevation: 44, azimuth: (118 + shift) % 360, snr: 41, used: true },
    { constellation: 'GPS', prn: 19, elevation: 16, azimuth: (210 + shift) % 360, snr: 27, used: false },
    { constellation: 'GPS', prn: 24, elevation: 76, azimuth: (305 + shift) % 360, snr: 47, used: true },
    { constellation: 'GLO', prn: 71, elevation: 52, azimuth: (72 + shift) % 360, snr: 42, used: true },
    { constellation: 'GLO', prn: 78, elevation: 25, azimuth: (165 + shift) % 360, snr: 33, used: true },
    { constellation: 'GAL', prn: 5, elevation: 61, azimuth: (252 + shift) % 360, snr: 44, used: true },
    { constellation: 'GAL', prn: 11, elevation: 34, azimuth: (335 + shift) % 360, snr: 38, used: true },
    { constellation: 'BDS', prn: 21, elevation: 48, azimuth: (148 + shift) % 360, snr: 40, used: true },
    { constellation: 'BDS', prn: 29, elevation: 12, azimuth: (285 + shift) % 360, snr: 23, used: false },
  ];
}

function fmtNmeaCoord(val: number, degDigits: number, pos: string, neg: string): [string, string] {
  const hemi = val >= 0 ? pos : neg;
  const abs = Math.abs(val);
  const d = Math.floor(abs);
  const m = (abs - d) * 60;
  return [`${String(d).padStart(degDigits, '0')}${m.toFixed(5).padStart(8, '0')}`, hemi];
}

/// Un ricevitore RTK finto intorno a `center`: qualche secondo in float, poi fix con pochi mm
/// di rumore, telemetria Skyplot e frasi NMEA. Solo per provare l'interfaccia.
export function startSimulation(center: () => [number, number]) {
  stopSimulation();
  let t = 0;
  const emitEpoch = () => {
    t++;
    const [lon0, lat0] = center();
    const fixed = t > 4;
    const noise = (m: number) => ((Math.random() - 0.5) * 2 * m) / 111000;
    const lat = lat0 + noise(fixed ? 0.004 : 0.08);
    const lon = lon0 + noise(fixed ? 0.004 : 0.08);
    const sh = fixed ? 0.008 : 0.06;
    const sv = fixed ? 0.015 : 0.1;
    const sats = simSatellites(t);
    listeners?.fix({
      time: (Date.now() / 1000) % 86400,
      lat,
      lon,
      h_ell: 300 + (Math.random() - 0.5) * 0.01,
      h_msl: 251.08,
      solution: fixed ? 'fix' : 'float',
      satellites: sats.filter((s) => s.used).length + 10,
      hdop: 0.7,
      pdop: 1.4,
      sigma_lat: sh,
      sigma_lon: fixed ? 0.009 : 0.05,
      sigma_alt: sv,
      age: 1,
      station: 'SIM',
    });
    listeners?.sky?.(sats);
    const hh = String(Math.floor((t / 3600) % 24)).padStart(2, '0');
    const mm = String(Math.floor((t / 60) % 60)).padStart(2, '0');
    const ss = String(t % 60).padStart(2, '0');
    const [latStr, ns] = fmtNmeaCoord(lat, 2, 'N', 'S');
    const [lonStr, ew] = fmtNmeaCoord(lon, 3, 'E', 'W');
    listeners?.nmea?.(nmeaWithChecksum(`GNGGA,${hh}${mm}${ss}.00,${latStr},${ns},${lonStr},${ew},${fixed ? 4 : 5},18,0.7,251.08,M,48.92,M,1.0,SIM`));
    listeners?.nmea?.(nmeaWithChecksum(`GNGST,${hh}${mm}${ss}.00,0.012,0.010,0.008,45.0,${sh.toFixed(3)},${sh.toFixed(3)},${sv.toFixed(3)}`));
    listeners?.nmea?.(nmeaWithChecksum(`GPGSV,1,1,04,03,68,${Math.round(sats[0].azimuth!)},45,12,44,${Math.round(sats[1].azimuth!)},41,19,16,${Math.round(sats[2].azimuth!)},27,24,76,${Math.round(sats[3].azimuth!)},47`));
    listeners?.status(`#STATUS,sim,1,Simulated receiver,4`);
  };
  emitEpoch();
  simTimer = setInterval(emitEpoch, 1000);
}

export function stopSimulation() {
  if (simTimer) clearInterval(simTimer);
  simTimer = null;
}

/// Una posizione scelta a mano al posto di quella del ricevitore: la usa il giro di prova nel
/// browser (scripts/e2e.ts) per i casi cattivi (float, correzioni vecchie, epoche sparse).
export function injectFix(f: Fix) {
  listeners?.fix(f);
}
