import { addPluginListener } from '@tauri-apps/api/core';
import { inApp } from '../api';
import { IS_ANDROID, shareFiles } from '../export';
import { invoke } from '../invoke';
import { type Attr, type Layer } from '../rgis';
import { formatCoords, geoidUndulation } from '../geodesy';
import * as G from '../gnss';
import { externalFix, looksExternal, type PhonePosition } from '../external';
import { QUALITY_FIELDS, utcTime } from '../pointquality';
import { getSecret, SECRET, secureStorage, setSecret } from '../secrets';

import { currentCrs } from './coords';
import { $, esc, icon } from './dom';
import { finishDraw, renderDrawbar, updateSketch } from './draw';
import { altitudeIsSeaLevel, autoCoords, coordRole, jumpToGps } from './form';
import { phonePosition, startGps, updateGpsLayer } from './gps';
import { polygonArea, spatialLinks } from './links';
import { localizeMeasured, onMap } from './localization';
import { map } from './map';
import { updateSurveyStatus } from './profile';
import { ask, choose, closeSheet, openSheet, toast } from './sheet';
import { finishStake } from './stake';
import { findLayer, followGps, gps, gpsSnap, mode, pendingElevation, pendingQuality, RECEIVER_FRESH_MS, setState, waitingForGps } from './state';
import { haptic } from './touch';
import { recordTrackSample } from './tracks';

// --- ricevitore GNSS esterno -----------------------------------------------

export const gnss: {
  fix: G.Fix | null;
  fixAt: number;
  /// Il ricevitore ha dato posizioni in questa sessione e nessuno lo ha scollegato a mano.
  inUse: boolean;
  bridge: string;
  receiverOnline: boolean;
  rule: G.Rule;
  devices: { name: string; address: string }[];
  occupation: G.Occupation | null;
  simulated: boolean;
  /// Impostazioni ricordate sul telefono: ricevitore in rete, antenna, caster NTRIP.
  net: { host: string; port: number };
  antenna: G.Antenna;
  /// Ricevitore esterno le cui posizioni arrivano dal telefono: la sua antenna (null finché chi
  /// misura non la dice), se si è detto che non è un ricevitore da rilievo, quando si è sentito.
  external: { antenna: G.Antenna | null; ignored: boolean; at: number };
  caster: G.Caster;
  ntrip: G.NtripStatus | null;
  mounts: G.Mount[];
  sky: G.SkySat[];
  nmeaRecent: string[];
  nmeaRecorded: string[];
  recordingNmea: boolean;
} = {
  fix: null,
  fixAt: 0,
  inUse: false,
  bridge: '',
  receiverOnline: false,
  rule: G.RULES[1],
  devices: [],
  occupation: null,
  simulated: false,
  net: { host: '192.168.4.1', port: 10110 },
  antenna: { pole: 2, apc: 0 },
  external: { antenna: null, ignored: false, at: 0 },
  caster: { host: '', port: 2101, mountpoint: '', user: '', password: '', v2: false },
  ntrip: null,
  mounts: [],
  sky: [],
  nmeaRecent: [],
  nmeaRecorded: [],
  recordingNmea: false,
};

const NTRIP_PRESETS_KEY = 'retrofield.ntrip.presets';
function loadNtripPresets(): G.NtripPreset[] {
  try {
    const raw = JSON.parse(localStorage.getItem(NTRIP_PRESETS_KEY) ?? '[]');
    return Array.isArray(raw) ? raw : [];
  } catch {
    return [];
  }
}
function saveNtripPresets(list: G.NtripPreset[]) {
  try {
    localStorage.setItem(NTRIP_PRESETS_KEY, JSON.stringify(list));
  } catch {
    /* non essenziale */
  }
}

const GNSS_KEY = 'retrofield.gnss';
try {
  const saved = JSON.parse(localStorage.getItem(GNSS_KEY) ?? 'null');
  if (saved?.net) gnss.net = { ...gnss.net, ...saved.net };
  if (saved?.antenna) gnss.antenna = { ...gnss.antenna, ...saved.antenna };
  if (saved?.caster) gnss.caster = { ...gnss.caster, ...saved.caster };
  // La regola scelta resta anche dopo un riavvio: altrimenti da «Detail» si tornava in silenzio a «Finds».
  gnss.rule = G.RULES.find((r) => r.id === saved?.rule) ?? gnss.rule;
} catch {
  /* niente impostazioni salvate */
}
/// Dopo initSecrets: la password NTRIP arriva dal Keychain/Keystore.
export function loadGnssSecrets() {
  // Se l'archivio sicuro non l'aveva salvata, resta quella delle impostazioni.
  if (secureStorage()) gnss.caster.password = getSecret(SECRET.ntripPassword) ?? gnss.caster.password ?? '';
}
function saveGnssSettings() {
  try {
    let caster = gnss.caster;
    if (secureStorage()) {
      // La password esce dalle impostazioni solo se il Keychain/Keystore l'ha salvata davvero.
      const full = gnss.caster;
      void setSecret(SECRET.ntripPassword, full.password).then((saved) => {
        if (saved || !full.password) return;
        try {
          localStorage.setItem(GNSS_KEY, JSON.stringify({ net: gnss.net, antenna: gnss.antenna, rule: gnss.rule.id, caster: full }));
        } catch {
          /* memoria del browser non disponibile */
        }
        toast('The phone could not save the NTRIP password in its secure storage: it is kept in the app settings instead.', 7000);
      });
      caster = { ...caster, password: '' };
    }
    localStorage.setItem(GNSS_KEY, JSON.stringify({ net: gnss.net, antenna: gnss.antenna, rule: gnss.rule.id, caster }));
  } catch {
    /* memoria del browser non disponibile */
  }
}

/// Il ricevitore esterno dà posizioni (negli ultimi 5 secondi): prende il posto del GPS del telefono.
export function receiverActive() {
  return !!gnss.fix && Date.now() - gnss.fixAt < RECEIVER_FRESH_MS && gnss.fix.solution !== 'invalid';
}

/// Si lavora col ricevitore esterno, anche se in questo momento tace. Il GPS del telefono (metri
/// invece di centimetri) non lo sostituisce mai da solo: prima va scollegato il ricevitore.
export const receiverInUse = () => gnss.inUse || !!gnss.bridge;

/// Le posizioni arrivano da un ricevitore esterno attraverso il telefono.
const externalInUse = () => gnss.fix?.solution === 'external';

/// L'antenna del ricevitore in uso. Quella di un ricevitore esterno vale solo finché è collegato:
/// se il suo programma toglie già la palina è zero, e zero non deve restare per gli altri.
const antennaInUse = (): G.Antenna => (externalInUse() ? (gnss.external.antenna ?? { pole: 0, apc: 0 }) : gnss.antenna);

export const RECEIVER_SILENT = 'No position from the receiver. To use the phone GPS instead, disconnect it in Layers → GNSS receiver';

/// Il ricevitore è stato scollegato a mano: da qui vale il GPS del telefono.
function releaseReceiver() {
  gnss.bridge = '';
  gnss.receiverOnline = false;
  gnss.inUse = false;
  gnss.fix = null;
  gnss.occupation = null;
  gnss.external = { antenna: null, ignored: false, at: 0 };
  externalAsked = false;
  setState({ gps: null, gpsSnap: null });
  updateGpsLayer();
  updateSurveyStatus();
  $('#gps-chip').hidden = true;
  startGps(true);
}

/// Quota sul livello del mare da una posizione del ricevitore: ellissoidica meno il geoide
/// EGM2008 (la stessa per tutti i ricevitori); se manca, quella del ricevitore.
export function receiverElevation(hEll: number | null, hMsl: number | null, lon: number, lat: number): number | null {
  const n = geoidUndulation(lon, lat);
  const h = hEll != null && n != null ? hEll - n : hMsl;
  return h == null ? null : Math.round(h * 1000) / 1000;
}

/// Nessuna qualità: un punto rimisurato non tiene i valori della misura di prima.
const NO_QUALITY: Record<string, Attr> = Object.fromEntries(QUALITY_FIELDS.map((f) => [f.name, 'Null' as Attr]));

function qualityAttrs(q: {
  solution: string; sigmaH: number | null; sigmaV: number | null; satellites: number | null; pdop: number | null; epochs: number;
  spreadH: number | null; age: number | null; hEll: number | null; time: number; date?: G.Fix['date']; station: string | null;
}): Record<string, Attr> {
  const f = (v: number | null, d = 3): Attr => (v == null ? 'Null' : { Float: Math.round(v * 10 ** d) / 10 ** d });
  const time = utcTime(q.time, q.date);
  return {
    ...NO_QUALITY,
    gnss_sol: { Text: q.solution },
    gnss_sh: f(q.sigmaH),
    gnss_sv: f(q.sigmaV),
    gnss_sat: q.satellites == null ? 'Null' : { Int: q.satellites },
    gnss_pdop: f(q.pdop, 1),
    gnss_ep: { Int: q.epochs },
    gnss_spr: f(q.spreadH),
    gnss_age: f(q.age, 1),
    gnss_ant: { Text: G.antennaLabel(antennaInUse()) },
    // Le correzioni di un ricevitore esterno non passano dall'app.
    gnss_corr: gnss.ntrip?.state === 'streaming' && q.solution !== 'external' ? { Text: `${gnss.caster.host}/${gnss.caster.mountpoint}` } : 'Null',
    h_ell: f(q.hEll),
    time_utc: time ? { Text: time } : 'Null',
    base: q.station ? { Text: q.station } : 'Null',
  };
}

/// Qualità di un'epoca sola (la dispersione non c'è).
export function fixQuality(f: G.Fix) {
  return qualityAttrs({ solution: f.solution, sigmaH: G.sigmaH(f), sigmaV: f.sigma_alt, satellites: f.satellites, pdop: f.pdop, epochs: 1, spreadH: null, age: f.age, hEll: f.h_ell, time: f.time, date: f.date, station: f.station });
}

/// Qualità di una media di epoche.
export function averageQuality(a: G.Average) {
  return qualityAttrs({ ...a, spreadH: a.epochs > 1 ? a.spreadH : null });
}

/// Punto preso col GPS del telefono: si scrive, così dopo non sembra un punto del ricevitore.
/// Sotto il metro si scrive al millimetro: arrotondata al decimetro, una precisione buona sarebbe 0.
export function phoneQuality(accuracy: number): Record<string, Attr> {
  const d = accuracy < 1 ? 1000 : 10;
  return { ...NO_QUALITY, gnss_sol: { Text: 'phone' }, gnss_sh: { Float: Math.round(accuracy * d) / d } };
}

/// La domanda sull'antenna si apre da sola una volta; poi solo quando si prova a misurare.
let externalAsked = false;
let lastExternalStamp = 0;
let lastAccessoryAt = 0;
/// L'ultima posizione del ricevitore esterno, all'altezza dell'antenna.
let lastExternal: G.Fix | null = null;

/// Una posizione del telefono viene da un ricevitore esterno? `accessory`: lo dice iOS; altrimenti
/// lo dice la precisione. Se sì passa da qui come quella di un ricevitore, con la sua antenna e la
/// regola scelta, e chi chiama non la usa come GPS del telefono (true).
export function takeExternal(p: PhonePosition, accessory: boolean): boolean {
  if (accessory ? !(p.accuracy > 0) : !looksExternal(p.accuracy)) return false;
  // Collegato all'app c'è già un ricevitore, anche se in questo momento tace: vale quello.
  if (gnss.bridge || (gnss.inUse && !externalInUse())) return false;
  gnss.external.at = Date.now();
  if (gnss.external.ignored) return false;
  // La stessa posizione arriva anche dalla pagina: un'epoca non vale per due.
  if (accessory) lastAccessoryAt = Date.now();
  else if (Date.now() - lastAccessoryAt < RECEIVER_FRESH_MS) return true;
  if (p.timestamp === lastExternalStamp) return true;
  lastExternalStamp = p.timestamp;
  const f = (lastExternal = externalFix(p, accessory || altitudeIsSeaLevel(), geoidUndulation(p.lon, p.lat)));
  // Finché non si sa dov'è l'antenna la quota del punto a terra non c'è.
  onReceiverFix(gnss.external.antenna ? f : { ...f, h_ell: null, h_msl: null });
  if (!externalAsked && !gnss.external.antenna) {
    // Non sopra un'altra finestra: si riprova alla posizione dopo.
    if (!document.querySelector('.dialog-scrim, .clino, .sketch-modal') && document.getElementById('sheet')!.hidden) void askExternalAntenna();
  }
  return true;
}

/// L'antenna del ricevitore esterno vale da subito, anche per il mirino già portato sulla posizione:
/// quella presa prima della risposta non aveva la quota.
function setExternalAntenna(a: G.Antenna) {
  gnss.external.antenna = a;
  if (lastExternal && receiverActive()) onReceiverFix(lastExternal);
  if (gpsSnap) jumpToGps();
}

/// Dov'è l'antenna del ricevitore esterno. Prima di questa risposta non si misura.
async function askExternalAntenna() {
  externalAsked = true;
  const sh = gnss.fix && G.sigmaH(gnss.fix);
  const where = await choose(`The phone takes its position from an external receiver${sh != null ? ` (±${G.cm(sh)})` : ''}. Are its heights those of the antenna or of the ground?`, [
    { id: 'pole', label: 'Of the antenna: write its height', primary: true },
    { id: 'ground', label: 'Of the ground: its own app takes the pole off' },
    { id: 'no', label: 'It is not a survey receiver (a car, for example)' },
  ]);
  if (where === 'no') {
    releaseReceiver();
    gnss.external.ignored = true;
    return;
  }
  if (where === 'ground') setExternalAntenna({ pole: 0, apc: 0 });
  else if (where === 'pole') {
    const typed = await ask('Height of the antenna above the ground point (m): pole plus phase centre', { ok: 'Use', input: String(gnss.antenna.pole) });
    if (typed == null) return;
    const pole = Number(typed.trim().replace(',', '.'));
    if (!typed.trim() || !Number.isFinite(pole) || pole < 0 || pole > 10) return toast('Check the antenna height (0–10 m)', 5000);
    setExternalAntenna({ pole, apc: 0 });
  } else return;
  toast(`External receiver: ${G.antennaLabel(antennaInUse())}. The phone does not say if it is fix or float: check it in the receiver's app`, 7000);
}

/// Ricevitore esterno di cui non si sa ancora dov'è l'antenna: non si misura, e si chiede.
export function antennaMissing(): boolean {
  if (!externalInUse() || !receiverInUse() || gnss.external.antenna) return false;
  if (!document.querySelector('.dialog-scrim')) void askExternalAntenna();
  return true;
}

function onReceiverFix(raw: G.Fix) {
  // Quote portate a terra (palina e centro di fase); le coordinate non cambiano.
  const f = G.toGround(raw, raw.solution === 'external' ? (gnss.external.antenna ?? { pole: 0, apc: 0 }) : gnss.antenna);
  gnss.fix = f;
  gnss.fixAt = Date.now();
  if (f.solution === 'invalid' || !Number.isFinite(f.lat)) return onNoSolution(f);
  gnss.inUse = true;
  const sh = G.sigmaH(f);
  const gps = { lngLat: [f.lon, f.lat] as [number, number], accuracy: sh ?? (f.hdop ?? 2) * 3, altitude: f.h_msl, at: Date.now(), fix: f };
  setState({ gps });
  const chip = $('#gps-chip');
  chip.hidden = false;
  chip.textContent = `${f.solution.toUpperCase()}${sh != null ? ` ±${G.cm(sh)}` : ''}${f.satellites != null ? ` · ${f.satellites} sat` : ''}`;
  chip.className = `chip ${f.solution === 'fix' ? 'good' : ['float', 'dgps', 'external'].includes(f.solution) ? 'fair' : 'poor'}`;
  updateGpsLayer();
  updateSurveyStatus();
  recordTrackSample(f.lon, f.lat, receiverElevation(f.h_ell, f.h_msl, f.lon, f.lat), gps.accuracy);
  if (followGps) map.easeTo({ center: onMap(gps.lngLat) });
  if (waitingForGps) jumpToGps();
  // Il ricevitore è appena arrivato durante il disegno: compare «Measure».
  if (mode.kind === 'draw' && !document.getElementById('d-measure')) renderDrawbar();
  if (gnss.occupation && (mode.kind === 'draw' || mode.kind === 'stake')) {
    const avg = gnss.occupation.push(f);
    if (avg) return mode.kind === 'stake' ? finishStakeMeasure(avg) : finishMeasure(avg);
    updateMeasureInfo();
  }
  const sheetInfo = document.getElementById('gnss-live');
  if (sheetInfo) sheetInfo.innerHTML = liveFixHtml();
}

/// Il ricevitore parla ma non ha una posizione (cielo coperto, appena acceso): quella di prima
/// non vale più, e un punto in corso riparte da capo.
function onNoSolution(f: G.Fix) {
  setState({ gps: null });
  const chip = $('#gps-chip');
  chip.hidden = false;
  chip.textContent = `RECEIVER: no position${f.satellites != null ? ` · ${f.satellites} sat` : ''}`;
  chip.className = 'chip poor';
  updateGpsLayer();
  updateSurveyStatus();
  if (gnss.occupation) {
    gnss.occupation.push({ ...f, solution: 'invalid' });
    updateMeasureInfo();
  }
}

function onReceiverStatus(line: string) {
  const [kind, ...rest] = line.split(',');
  if (kind === '#STATUS') {
    gnss.receiverOnline = rest[1] === '1';
    gnss.bridge = gnss.bridge || rest[2] || 'bridge';
  } else if (kind === '#DEVICE') {
    gnss.devices.push({ name: rest[0] || '(no name)', address: rest[1] });
    renderBridgeDevices();
  } else if (kind === '#SCAN_DONE') {
    renderBridgeDevices(true);
  } else if (kind === '#CONNECTED') {
    toast(`Receiver connected: ${rest[0]}`);
  } else if (kind === '#NOT_FOUND') {
    toast(`Receiver “${rest[0]}” not found: is it on? Retrying…`, 5000);
  } else if (kind === '#DISCONNECTED') {
    // Collegamento caduto, non chiuso da chi misura: il GPS del telefono non subentra.
    gnss.bridge = '';
    gnss.receiverOnline = false;
    toast(gnss.inUse ? 'Receiver disconnected: connect it again. Until then no points are measured' : 'GNSS bridge disconnected', 6000);
  } else if (kind === '#RECONNECTING') {
    // Ricevitore in rete: il lato nativo riprova da solo finché non lo si scollega a mano.
    gnss.receiverOnline = false;
    toast('Receiver connection lost: reconnecting. Until then no points are measured', 6000);
  } else if (kind === '#RECONNECTED') {
    toast('Receiver connected again');
  }
}

/// La caduta delle correzioni si dice una volta sola, non a ogni tentativo; poi il ritorno.
let correctionsDown = false;

function onNtripStatus(s: G.NtripStatus) {
  gnss.ntrip = s;
  if ((s.state === 'error' || s.state === 'retrying') && !correctionsDown) {
    correctionsDown = true;
    toast(`Corrections: ${s.message}`, 6000);
  } else if (s.state === 'streaming' && s.bytes && s.silentS < 2 && correctionsDown) {
    correctionsDown = false;
    toast('Corrections are back');
  } else if (s.state === 'stopped') correctionsDown = false;
  const el = document.getElementById('ntrip-live');
  if (el) el.innerHTML = ntripHtml();
  const btn = document.getElementById('ntrip-toggle');
  if (btn) btn.textContent = ntripRunning() ? 'Stop corrections' : 'Start corrections';
}

const ntripRunning = () => !!gnss.ntrip && ['connecting', 'streaming', 'retrying'].includes(gnss.ntrip.state);

function ntripHtml(): string {
  const s = gnss.ntrip;
  if (!s || s.state === 'stopped') return '<p class="muted">Corrections off.</p>';
  const rows: [string, string][] = [
    ['State', s.state === 'streaming' && s.silentS > 5 ? `waiting for data (${s.silentS.toFixed(0)} s)` : s.state],
    ['Source', s.message],
  ];
  if (s.bytes) rows.push(['Received', `${(s.bytes / 1024).toFixed(1)} kB · ${s.frames} messages${s.badCrc ? ` · ${s.badCrc} damaged` : ''}`]);
  if (s.types) rows.push(['Messages', s.types]);
  if (s.station != null) rows.push(['Base station', `${s.station}${s.baselineKm != null ? ` · ${G.baselineNote(s.baselineKm)}` : ''}`]);
  if (s.forwardErrors) rows.push(['Not delivered', `${s.forwardErrors} blocks (no receiver connected?)`]);
  return `<dl class="kv">${rows.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join('')}</dl>`;
}

function refreshSkyplotView() {
  const wrap = document.getElementById('sky-wrap');
  if (!wrap) return;
  const sats = gnss.sky;
  const used = sats.filter((s) => s.used).length;
  const counts: Record<string, number> = {};
  for (const s of sats) counts[s.constellation] = (counts[s.constellation] ?? 0) + 1;
  const snrs = sats.map((s) => s.snr).filter((x): x is number => x != null && x > 0);
  const meanSnr = snrs.length ? (snrs.reduce((a, b) => a + b, 0) / snrs.length).toFixed(1) : '—';
  const summary = sats.length
    ? `${sats.length} in view (${used} used) · ${Object.entries(counts)
        .map(([k, v]) => `${k}:${v}`)
        .join(' ')} · SNR avg ${meanSnr} dB-Hz`
    : 'No GSV satellite telemetry received yet (connect a receiver or start simulation).';
  const term = gnss.nmeaRecent.slice(-14).reverse().join('\n');
  wrap.innerHTML = `
    <p class="muted" style="margin:0 0 8px">${esc(summary)}</p>
    ${sats.length ? `<div class="sky-grid">${G.renderSkyplotSvg(sats, 232)}${G.renderSnrBarsSvg(sats, 320, 88)}</div>
      <p class="muted" style="font-size:15px;margin:4px 0 8px">○ GPS · □ GLO · △ GAL · ◇ BDS (filled = active in fix)</p>` : ''}
    <h3>NMEA Terminal ${gnss.recordingNmea ? `· REC (${gnss.nmeaRecorded.length})` : gnss.nmeaRecorded.length ? `· ${gnss.nmeaRecorded.length} logged` : ''}</h3>
    <pre class="nmea-term">${esc(term || 'Waiting for NMEA sentences…')}</pre>`;
  const recBtn = document.getElementById('nmea-rec');
  if (recBtn) {
    recBtn.className = `btn ${gnss.recordingNmea ? 'danger' : 'primary'}`;
    recBtn.innerHTML = `${icon('locate')} ${gnss.recordingNmea ? 'Stop NMEA Rec' : 'Record .nmea'}`;
  }
  const expBtn = document.getElementById('nmea-export') as HTMLButtonElement | null;
  if (expBtn) expBtn.disabled = gnss.nmeaRecorded.length === 0;
  const clrBtn = document.getElementById('nmea-clear') as HTMLButtonElement | null;
  if (clrBtn) clrBtn.disabled = gnss.nmeaRecorded.length === 0;
}

export function showSkyplotSheet() {
  const sheet = openSheet(
    `<div class="sheet-head"><div><div class="eyebrow">${esc(gnss.bridge || 'GNSS Diagnostics')}</div><h2>Skyplot &amp; NMEA Log</h2></div>
      <button class="icon-btn" data-close>${icon('x')}</button></div>
    <div id="sky-wrap"></div>
    <div class="photo-btns" style="margin-top:8px">
      <button class="btn ${gnss.recordingNmea ? 'danger' : 'primary'}" id="nmea-rec">${icon('locate')} ${gnss.recordingNmea ? 'Stop NMEA Rec' : 'Record .nmea'}</button>
      <button class="btn" id="nmea-export" ${gnss.nmeaRecorded.length ? '' : 'disabled'}>${icon('check')} Export .nmea</button>
      <button class="btn" id="nmea-clear" ${gnss.nmeaRecorded.length ? '' : 'disabled'}>Clear</button>
    </div>
    <button class="btn wide" id="sky-back" style="margin-top:8px">Back to Receiver</button>`,
    true,
  );
  sheet.querySelector<HTMLElement>('[data-close]')!.onclick = closeSheet;
  $('#nmea-rec', sheet).onclick = () => {
    gnss.recordingNmea = !gnss.recordingNmea;
    refreshSkyplotView();
    toast(gnss.recordingNmea ? 'Recording raw NMEA sentences' : `Stopped (${gnss.nmeaRecorded.length} lines buffered)`);
  };
  $('#nmea-clear', sheet).onclick = () => {
    gnss.nmeaRecorded.length = 0;
    refreshSkyplotView();
  };
  $('#nmea-export', sheet).onclick = async () => {
    if (!gnss.nmeaRecorded.length) return toast('No NMEA sentences recorded yet');
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const out = await shareFiles([new File([gnss.nmeaRecorded.join('\r\n') + '\r\n'], `RETROFIELD-${stamp}.nmea`, { type: 'text/plain' })]);
    if (out === 'downloaded') toast(`Exported ${gnss.nmeaRecorded.length} NMEA lines`);
  };
  $('#sky-back', sheet).onclick = showReceiver;
  refreshSkyplotView();
}

G.startListening({
  fix: onReceiverFix,
  status: onReceiverStatus,
  ntrip: onNtripStatus,
  sky: (sats) => {
    gnss.sky = sats;
    refreshSkyplotView();
  },
  nmea: (line) => {
    gnss.nmeaRecent.push(line);
    if (gnss.nmeaRecent.length > 80) gnss.nmeaRecent.shift();
    if (gnss.recordingNmea && gnss.nmeaRecorded.length < 50_000) gnss.nmeaRecorded.push(line);
    refreshSkyplotView();
  },
});

function liveFixHtml(): string {
  const f = gnss.fix;
  if (!f || !receiverActive()) return '<p class="muted">No position from the receiver yet.</p>';
  const sh = G.sigmaH(f);
  const external = f.solution === 'external';
  const rows: [string, string][] = [
    ['Solution', external ? "EXTERNAL: the phone does not say if it is fix or float, check it in the receiver's app" : f.solution.toUpperCase()],
    ['σH / σV', `${sh != null ? G.cm(sh) : '—'} / ${f.sigma_alt != null ? G.cm(f.sigma_alt) : '—'}`],
    ...(external ? [] : [['Satellites · PDOP', `${f.satellites ?? '—'} · ${f.pdop?.toFixed(1) ?? '—'}`] as [string, string]]),
    ['Corrections', external ? "through the receiver's own app" : f.age != null ? `${f.age.toFixed(0)} s old${f.station ? `, station ${f.station}` : ''}` : 'none'],
    ['Position', formatCoords(currentCrs(), f.lon, f.lat)],
    ['Ground height', external && !gnss.external.antenna ? 'not known: say where the antenna is' : f.h_ell != null ? `${f.h_ell.toFixed(3)} m ellipsoidal (${G.antennaLabel(antennaInUse())})` : f.h_msl != null ? `${f.h_msl.toFixed(3)} m above sea level, as the phone gives it (${G.antennaLabel(antennaInUse())})` : '—'],
  ];
  return `<dl class="kv">${rows.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join('')}</dl>`;
}

function renderBridgeDevices(done = false) {
  const box = document.getElementById('gnss-devices');
  if (!box) return;
  box.innerHTML = gnss.devices.length
    ? `<ul class="list">${gnss.devices
        .map((d, i) => `<li><button data-rx="${i}"><span>${esc(d.name)}</span><small>${esc(d.address)}</small></button></li>`)
        .join('')}</ul>`
    : `<p class="muted">${done ? 'No Bluetooth receivers found: is the receiver on and visible?' : 'Searching (about 10 seconds)…'}</p>`;
  box.querySelectorAll<HTMLElement>('[data-rx]').forEach((b) => {
    b.onclick = async () => {
      const d = gnss.devices[Number(b.dataset.rx)];
      const pin = ($<HTMLInputElement>('#gnss-pin').value || '0000').trim();
      try {
        await G.bridgeCommand(`#PIN ${pin}`);
        await G.bridgeCommand(`#NAME ${d.address}`);
        toast(`The bridge will connect to ${d.name}`);
      } catch (e) {
        toast((e as Error).message, 5000);
      }
    };
  });
}

/// Pannello del ricevitore: ponte BLE, ricevitore collegato al ponte, regola di misura.
export function showReceiver() {
  const sheet = openSheet(`
    <div class="sheet-head"><div><div class="eyebrow">${esc(gnss.bridge ? `Bridge: ${gnss.bridge}` : externalInUse() ? 'External receiver, through the phone' : 'Not connected')}</div><h2>GNSS receiver</h2></div>
      <button class="icon-btn" data-close>${icon('x')}</button></div>
    <div id="gnss-live">${liveFixHtml()}</div>
    ${externalInUse() && !gnss.external.antenna ? '<button class="btn primary wide" id="gnss-ext-ant" style="margin-bottom:10px">Say where its antenna is</button>' : ''}
    ${gnss.external.ignored && Date.now() - gnss.external.at < 10_000 ? '<button class="btn wide" id="gnss-ext-use" style="margin-bottom:10px">Use the external receiver the phone is connected to</button>' : ''}
    <button class="btn wide" id="gnss-sky" style="margin-bottom:10px">${icon('locate')} Skyplot, SNR &amp; NMEA Log${gnss.sky.length ? ` · ${gnss.sky.length} sat` : ''}${gnss.recordingNmea ? ' · REC' : ''}</button>
    <div class="field"><label for="gnss-rule">Rule for measured points</label><select id="gnss-rule">${G.RULES.map(
      (r) => `<option value="${r.id}"${r.id === gnss.rule.id ? ' selected' : ''}>${esc(r.label)}</option>`,
    ).join('')}</select></div>
    ${inApp ? `
      <button class="btn primary wide" id="gnss-scan">${icon('locate')} Find the Bluetooth bridge</button>
      <div id="gnss-bridges"></div>
      <details class="settings"><summary>Bridge setup: choose the receiver</summary>
        <p class="muted">The bridge connects to the receiver (for example a GeoMax Zenith 20) with classic Bluetooth. Turn the receiver on, search, then tap it.</p>
        <div class="field"><label for="gnss-pin">Receiver Bluetooth PIN</label><input id="gnss-pin" inputmode="numeric" value="0000"></div>
        <button class="btn wide" id="gnss-find-rx">Search receivers</button>
        <div id="gnss-devices"></div>
      </details>
      <details class="settings"><summary>Network receiver (Wi-Fi): field controllers and receivers with a TCP server</summary>
        <p class="muted">The receiver sends NMEA and takes RTCM corrections on the same TCP port. On the same Wi-Fi network as the phone. To try without hardware: <code>retrofield gnss-sim</code> on a computer, port 10110.</p>
        <div class="field"><label for="gnss-host">Address</label><input id="gnss-host" autocapitalize="off" autocorrect="off" value="${esc(gnss.net.host)}"></div>
        <div class="field"><label for="gnss-port">Port</label><input id="gnss-port" inputmode="numeric" value="${gnss.net.port}"></div>
        <button class="btn wide" id="gnss-tcp">Connect over the network</button>
      </details>
      ${
        IS_ANDROID
          ? `<details class="settings"><summary>Bluetooth Classic (SPP) — direct on Android (e.g. Zenith 20)</summary>
              <p class="muted">Connect directly to a paired Bluetooth Classic GNSS receiver without an ESP32 bridge.</p>
              <button class="btn wide" id="gnss-spp-list">List paired Bluetooth devices</button>
              <div id="gnss-spp-devices"></div>
            </details>`
          : ''
      }
      ${receiverInUse() ? `<button class="btn wide danger" id="gnss-disconnect">${gnss.bridge ? 'Disconnect and use the phone GPS' : 'Stop waiting for it and use the phone GPS'}</button>` : ''}
      <details class="settings"${ntripRunning() ? ' open' : ''}><summary>RTK corrections (NTRIP)</summary>
        <p class="muted">The phone downloads the corrections from a caster (regional network or your own base) and passes them to the receiver.</p>
        <div class="field"><label for="nt-preset">Saved presets &amp; templates</label>
          <select id="nt-preset">
            <option value="">— Choose saved preset or template —</option>
            ${loadNtripPresets().map((p, i) => `<option value="u:${i}">${esc(p.name)} (${esc(p.host)})</option>`).join('')}
            ${G.QUICK_NTRIP_TEMPLATES.map((p, i) => `<option value="t:${i}">${esc(p.name)}</option>`).join('')}
          </select>
        </div>
        <div class="photo-btns" style="margin-bottom:8px">
          <button class="btn" id="nt-preset-save">${icon('check')} Save preset</button>
          <button class="btn" id="nt-preset-del">Delete preset</button>
        </div>
        <div class="field"><label for="nt-host">Caster</label><input id="nt-host" autocapitalize="off" autocorrect="off" placeholder="caster address" value="${esc(gnss.caster.host)}"></div>
        <div class="field"><label for="nt-port">Port</label><input id="nt-port" inputmode="numeric" value="${gnss.caster.port}"></div>
        <div class="field"><label for="nt-user">User</label><input id="nt-user" autocapitalize="off" autocorrect="off" value="${esc(gnss.caster.user)}"></div>
        <div class="field"><label for="nt-pass">Password</label><input id="nt-pass" type="password" value="${esc(gnss.caster.password)}"></div>
        <label class="check"><input type="checkbox" id="nt-v2"${gnss.caster.v2 ? ' checked' : ''}> NTRIP 2.0</label>
        <div class="field"><label for="nt-mount">Mountpoint</label><input id="nt-mount" autocapitalize="off" autocorrect="off" value="${esc(gnss.caster.mountpoint)}"></div>
        <button class="btn wide" id="nt-list">List mountpoints</button>
        <div id="nt-mounts"></div>
        <button class="btn primary wide" id="ntrip-toggle">${ntripRunning() ? 'Stop corrections' : 'Start corrections'}</button>
        <div id="ntrip-live">${ntripHtml()}</div>
      </details>`
    : `<p class="muted">In the browser there is no Bluetooth: use the simulated receiver to try the measuring workflow.</p>
      <button class="btn primary wide" id="gnss-sim">${gnss.simulated ? 'Stop the simulated receiver' : 'Start a simulated receiver'}</button>
      ${externalInUse() && receiverInUse() ? '<button class="btn wide danger" id="gnss-disconnect">Stop using it and use the phone GPS</button>' : ''}`}
    <details class="settings"><summary>Antenna: ${esc(G.antennaLabel(antennaInUse()))}</summary>
      <p class="muted">Heights are brought down to the ground point: pole height to the antenna reference point (ARP), plus the phase centre offset above the ARP from the antenna data sheet.</p>
      <div class="field"><label for="ant-pole">Pole height (m)</label><input id="ant-pole" inputmode="decimal" value="${antennaInUse().pole}"></div>
      <div class="field"><label for="ant-apc">Phase centre above ARP (m)</label><input id="ant-apc" inputmode="decimal" value="${antennaInUse().apc}"></div>
    </details>`);
  sheet.querySelector<HTMLElement>('[data-close]')!.onclick = closeSheet;
  $('#gnss-sky', sheet).onclick = showSkyplotSheet;
  sheet.querySelector<HTMLElement>('#gnss-ext-ant')?.addEventListener('click', async () => {
    await askExternalAntenna();
    showReceiver();
  });
  sheet.querySelector<HTMLElement>('#gnss-ext-use')?.addEventListener('click', () => {
    gnss.external = { antenna: null, ignored: false, at: 0 };
    externalAsked = false;
    closeSheet();
  });
  $<HTMLSelectElement>('#gnss-rule', sheet).onchange = (ev) => {
    gnss.rule = G.RULES.find((r) => r.id === (ev.target as HTMLSelectElement).value) ?? G.RULES[1];
    saveGnssSettings();
  };
  const num = (id: string, fallback: number) => {
    const v = Number((sheet.querySelector<HTMLInputElement>(id)?.value ?? '').replace(',', '.'));
    return Number.isFinite(v) ? v : fallback;
  };
  const readAntenna = () => {
    const pole = num('#ant-pole', antennaInUse().pole);
    const apc = num('#ant-apc', antennaInUse().apc);
    if (pole < 0 || pole > 10 || Math.abs(apc) > 0.5) return toast('Check the antenna heights (pole 0–10 m, phase centre within ±0.5 m)', 5000);
    if (externalInUse()) setExternalAntenna({ pole, apc });
    else {
      gnss.antenna = { pole, apc };
      saveGnssSettings();
    }
    const sum = sheet.querySelector('#ant-pole')?.closest('details')?.querySelector('summary');
    if (sum) sum.textContent = `Antenna: ${G.antennaLabel(antennaInUse())}`;
  };
  sheet.querySelector<HTMLInputElement>('#ant-pole')!.onchange = readAntenna;
  sheet.querySelector<HTMLInputElement>('#ant-apc')!.onchange = readAntenna;
  const readCaster = (): G.Caster => {
    const v = (id: string) => (sheet.querySelector<HTMLInputElement>(id)?.value ?? '').trim();
    gnss.caster = {
      host: v('#nt-host'),
      port: num('#nt-port', 2101),
      mountpoint: v('#nt-mount'),
      user: v('#nt-user'),
      password: sheet.querySelector<HTMLInputElement>('#nt-pass')?.value ?? '',
      v2: !!sheet.querySelector<HTMLInputElement>('#nt-v2')?.checked,
    };
    saveGnssSettings();
    return gnss.caster;
  };
  sheet.querySelector<HTMLSelectElement>('#nt-preset')?.addEventListener('change', (ev) => {
    const val = (ev.target as HTMLSelectElement).value;
    if (!val) return;
    const [kind, idxStr] = val.split(':');
    const src = kind === 'u' ? loadNtripPresets()[Number(idxStr)] : G.QUICK_NTRIP_TEMPLATES[Number(idxStr)];
    if (!src) return;
    $<HTMLInputElement>('#nt-host', sheet).value = src.host;
    $<HTMLInputElement>('#nt-port', sheet).value = String(src.port);
    $<HTMLInputElement>('#nt-mount', sheet).value = src.mountpoint;
    $<HTMLInputElement>('#nt-user', sheet).value = src.user;
    $<HTMLInputElement>('#nt-pass', sheet).value = src.password;
    $<HTMLInputElement>('#nt-v2', sheet).checked = src.v2;
    readCaster();
    toast(`Loaded preset “${src.name}”`);
  });
  sheet.querySelector<HTMLElement>('#nt-preset-save')?.addEventListener('click', async () => {
    const c = readCaster();
    if (!c.host) return toast('Enter caster address first');
    const name = await ask('Preset name', { ok: 'Save', input: `${c.host}${c.mountpoint ? ` / ${c.mountpoint}` : ''}` });
    if (!name || !name.trim()) return;
    const list = loadNtripPresets().filter((p) => p.name !== name.trim());
    list.unshift({ name: name.trim(), ...c });
    saveNtripPresets(list);
    toast(`NTRIP preset “${name.trim()}” saved`);
    showReceiver();
  });
  sheet.querySelector<HTMLElement>('#nt-preset-del')?.addEventListener('click', () => {
    const sel = sheet.querySelector<HTMLSelectElement>('#nt-preset');
    const val = sel?.value ?? '';
    if (!val.startsWith('u:')) return toast('Select a saved user preset first');
    const idx = Number(val.slice(2));
    const list = loadNtripPresets();
    const removed = list.splice(idx, 1)[0];
    if (!removed) return;
    saveNtripPresets(list);
    toast(`Deleted preset “${removed.name}”`);
    showReceiver();
  });
  sheet.querySelector<HTMLElement>('#nt-list')?.addEventListener('click', async () => {
    const c = readCaster();
    const box = $('#nt-mounts', sheet);
    if (!c.host) return toast('Write the caster address');
    box.innerHTML = '<p class="muted">Asking the caster…</p>';
    try {
      gnss.mounts = await G.sourcetable(c);
      const here = gps?.lngLat ?? phonePosition;
      const dist = (m: G.Mount) =>
        here && m.lat != null && m.lon != null ? Math.hypot((m.lat - here[1]) * 111, (m.lon - here[0]) * 111 * Math.cos((here[1] * Math.PI) / 180)) : null;
      const list = gnss.mounts.map((m) => ({ m, d: dist(m) })).sort((a, b) => (a.d ?? 1e9) - (b.d ?? 1e9));
      box.innerHTML = list.length
        ? `<ul class="list">${list
            .slice(0, 60)
            .map(
              ({ m, d }) =>
                `<li><button data-mount="${esc(m.name)}"><span>${esc(m.name)}${m.network_solution ? ' · network' : ''}</span><small>${esc([m.format, m.systems, d != null ? `${d.toFixed(0)} km` : ''].filter(Boolean).join(' · '))}</small></button></li>`,
            )
            .join('')}</ul>`
        : '<p class="muted">The caster lists no mountpoints.</p>';
      box.querySelectorAll<HTMLElement>('[data-mount]').forEach((b) => {
        b.onclick = () => {
          $<HTMLInputElement>('#nt-mount', sheet).value = b.dataset.mount ?? '';
          readCaster();
          box.innerHTML = '';
        };
      });
    } catch (e) {
      box.innerHTML = `<p class="warn">${esc((e as Error).message)}</p>`;
    }
  });
  sheet.querySelector<HTMLElement>('#ntrip-toggle')?.addEventListener('click', async () => {
    if (ntripRunning()) {
      await G.ntripStop();
      return;
    }
    const c = readCaster();
    if (!c.host || !c.mountpoint) return toast('Write the caster address and choose a mountpoint');
    if (!gnss.bridge) toast('No receiver connected yet: corrections will reach it once it is', 5000);
    try {
      await G.ntripStart(c, gps?.lngLat ?? phonePosition);
    } catch (e) {
      toast((e as Error).message, 5000);
    }
  });
  sheet.querySelector<HTMLElement>('#gnss-spp-list')?.addEventListener('click', async () => {
    const box = $('#gnss-spp-devices', sheet);
    box.innerHTML = '<p class="muted">Reading paired Bluetooth devices…</p>';
    try {
      const devs = await invoke<{ name: string; address: string }[]>('plugin:device|spp_list');
      box.innerHTML = devs.length
        ? `<ul class="list">${devs
            .map((d) => `<li><button data-spp="${esc(d.address)}" data-spp-name="${esc(d.name)}"><span>${esc(d.name)}</span><small>${esc(d.address)}</small></button></li>`)
            .join('')}</ul>`
        : '<p class="muted">No paired devices. Pair the receiver in Android Bluetooth settings first.</p>';
      box.querySelectorAll<HTMLElement>('[data-spp]').forEach((b) => {
        b.onclick = async () => {
          const addr = b.dataset.spp!;
          const name = b.dataset.sppName || addr;
          try {
            await ensureSppListener();
            await invoke('plugin:device|spp_connect', { address: addr });
            gnss.bridge = `SPP:${name}`;
            gnss.receiverOnline = true;
            toast(`Connected via Bluetooth SPP: ${name}`);
            showReceiver();
          } catch (e) {
            toast((e as Error).message, 6000);
          }
        };
      });
    } catch (e) {
      box.innerHTML = `<p class="warn">${esc((e as Error).message)}</p>`;
    }
  });
  sheet.querySelector<HTMLElement>('#gnss-tcp')?.addEventListener('click', async () => {
    const host = ($<HTMLInputElement>('#gnss-host', sheet).value || '').trim();
    const port = num('#gnss-port', 10110);
    if (!host) return toast('Write the receiver address');
    gnss.net = { host, port };
    saveGnssSettings();
    try {
      await G.connectTcp(host, port);
      gnss.bridge = `${host}:${port}`;
      toast('Network receiver connected');
      showReceiver();
    } catch (e) {
      toast((e as Error).message, 6000);
    }
  });
  sheet.querySelector<HTMLElement>('#gnss-sim')?.addEventListener('click', () => {
    gnss.simulated = !gnss.simulated;
    if (gnss.simulated) {
      const c = map.getCenter();
      const start: [number, number] = [c.lng, c.lat];
      G.startSimulation(() => start);
      gnss.bridge = 'Simulated receiver';
    } else {
      G.stopSimulation();
      releaseReceiver();
    }
    showReceiver();
  });
  sheet.querySelector<HTMLElement>('#gnss-scan')?.addEventListener('click', async () => {
    const box = $('#gnss-bridges', sheet);
    box.innerHTML = '<p class="muted">Searching for the bridge…</p>';
    try {
      const found = await G.scanBridges(5);
      box.innerHTML = found.length
        ? `<ul class="list">${found.map((b) => `<li><button data-bridge="${b.index}"><span>${esc(b.name || 'RETROFIELD GNSS')}</span><small>${b.rssi ?? ''} dBm</small></button></li>`).join('')}</ul>`
        : '<p class="muted">No bridge found: is it powered and near the phone?</p>';
      box.querySelectorAll<HTMLElement>('[data-bridge]').forEach((btn) => {
        btn.onclick = async () => {
          try {
            await G.connectBridge(Number(btn.dataset.bridge));
            gnss.bridge = found.find((b) => b.index === Number(btn.dataset.bridge))?.name || 'RETROFIELD GNSS';
            toast('Bridge connected');
            showReceiver();
          } catch (e) {
            toast((e as Error).message, 5000);
          }
        };
      });
    } catch (e) {
      box.innerHTML = `<p class="warn">${esc((e as Error).message)}</p>`;
    }
  });
  sheet.querySelector<HTMLElement>('#gnss-find-rx')?.addEventListener('click', async () => {
    gnss.devices = [];
    renderBridgeDevices();
    try {
      await G.bridgeCommand('#SCAN');
    } catch (e) {
      toast((e as Error).message, 5000);
    }
  });
  sheet.querySelector<HTMLElement>('#gnss-disconnect')?.addEventListener('click', async () => {
    if (gnss.bridge.startsWith('SPP:')) {
      await invoke('plugin:device|spp_disconnect').catch(() => undefined);
    }
    await G.disconnectBridge().catch(() => undefined);
    releaseReceiver();
    showReceiver();
  });
}

$('#gps-chip').onclick = showReceiver;

/// Misura del punto con la regola scelta: il mirino segue il ricevitore, si raccolgono le
/// epoche buone e alla fine il punto va nella media.
export function startMeasure() {
  if (!receiverActive()) return toast('No position from the GNSS receiver');
  if (antennaMissing()) return;
  gnss.occupation = new G.Occupation(gnss.rule);
  updateMeasureInfo();
}

/// A che punto è la misura in corso, nella barra del disegno o del picchettamento.
export function updateMeasureInfo() {
  const el = document.getElementById('d-measure-info') ?? document.getElementById('s-measure-info');
  const occ = gnss.occupation;
  if (!el || !occ) return;
  const f = gnss.fix;
  const why = receiverActive() ? occ.lastProblems[0] : 'no position from the receiver';
  el.textContent = why && !occ.good.length || !receiverActive()
    ? `Waiting: ${why}`
    : `Measuring ${occ.good.length}/${occ.rule.epochs}${f ? ` · ${f.solution} ±${G.cm(G.sigmaH(f) ?? 0)}` : ''}${why ? ` · restarted: ${why}` : ''}`;
}

/// Fine della misura chiesta con «Store» nel picchettamento.
function finishStakeMeasure(avg: G.Average) {
  gnss.occupation = null;
  void finishStake(avg.lon, avg.lat, receiverElevation(avg.hEll, avg.hMsl, avg.lon, avg.lat), averageQuality(avg));
}

function finishMeasure(avg: G.Average) {
  gnss.occupation = null;
  if (mode.kind !== 'draw') return;
  // Con la localizzazione attiva il punto va nel sistema dei punti noti.
  const [lon, lat, h] = localizeMeasured(avg.lon, avg.lat, receiverElevation(avg.hEll, avg.hMsl, avg.lon, avg.lat));
  setState({ pendingElevation: h });
  setState({ pendingQuality: averageQuality(avg) });
  mode.vertices.push([lon, lat]);
  map.jumpTo({ center: [lon, lat] });
  haptic('success');
  toast(`Point measured: ${avg.epochs} epoch${avg.epochs > 1 ? 's' : ''}, ${avg.solution}, spread ${G.cm(avg.spreadH)}`);
  if (findLayer(mode.layerId).dataset.geometry_type === 'Point') finishDraw();
  else {
    renderDrawbar();
    updateSketch();
  }
}

/// Dopo uno spostamento della geometria: Est, Nord ed eventualmente quota si aggiornano.
export function updateCoordAttrs(layer: Layer, feature: { geometry: unknown; attrs: Attr[] }) {
  const coords = autoCoords(feature.geometry);
  const area = polygonArea(feature.geometry);
  const links = spatialLinks(feature.geometry);
  layer.dataset.fields.forEach((f, i) => {
    const role = coordRole(f);
    if (links[f.name]) feature.attrs[i] = { Text: links[f.name] };
    if (role === 'area' && area != null) feature.attrs[i] = { Float: area };
    if (coords && (role === 'easting' || role === 'northing')) feature.attrs[i] = { Float: coords[role] };
    if (role === 'elevation' && pendingElevation != null) feature.attrs[i] = { Float: pendingElevation };
    if (pendingQuality?.[f.name]) feature.attrs[i] = pendingQuality[f.name];
  });
}

// --- Ricevitore Bluetooth classico (SPP) su Android: decodifica NMEA GGA ---

let sppListening = false;
function parseNmeaDeg(val: string, hemi: string): number {
  const num = Number(val);
  if (!Number.isFinite(num)) return NaN;
  const deg = Math.floor(num / 100);
  const min = num - deg * 100;
  const out = deg + min / 60;
  return hemi === 'S' || hemi === 'W' ? -out : out;
}

function parseGgaToFix(line: string): G.Fix | null {
  if (!/^\$G[PNLA]GGA,/i.test(line)) return null;
  const clean = line.split('*')[0];
  const f = clean.split(',');
  if (f.length < 12) return null;
  const q = Number(f[6]);
  const solMap: Record<number, G.Fix['solution']> = {
    0: 'invalid',
    1: 'single',
    2: 'dgps',
    4: 'fix',
    5: 'float',
  };
  const solution = solMap[q] ?? 'single';
  const lat = parseNmeaDeg(f[2], f[3]);
  const lon = parseNmeaDeg(f[4], f[5]);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  const satellites = Number(f[7]) || 0;
  const hdop = f[8] ? Number(f[8]) : null;
  const h_msl = f[9] ? Number(f[9]) : null;
  const geoid = f[11] ? Number(f[11]) : null;
  const h_ell = h_msl != null && geoid != null ? h_msl + geoid : null;
  const diff_age = f[13] ? Number(f[13]) : null;
  const station = f[14] ? f[14].trim() || null : null;
  const [, hh, mm, ss] = f[1].match(/^(\d\d)(\d\d)(\d\d(?:\.\d+)?)$/) ?? [];
  return {
    time: hh ? Number(hh) * 3600 + Number(mm) * 60 + Number(ss) : (Date.now() / 1000) % 86400,
    lat,
    lon,
    h_ell,
    h_msl,
    solution,
    satellites,
    hdop: hdop != null && Number.isFinite(hdop) ? hdop : null,
    pdop: null,
    sigma_lat: null,
    sigma_lon: null,
    sigma_alt: null,
    age: diff_age != null && Number.isFinite(diff_age) ? diff_age : null,
    station,
  };
}

async function ensureSppListener() {
  if (sppListening) return;
  sppListening = true;
  try {
    // Le frasi passano al lato nativo una alla volta: in parallelo potrebbero scambiarsi di posto.
    let feeding: Promise<unknown> = Promise.resolve();
    await addPluginListener<{ line?: string; status?: string }>('device', 'spp-nmea', (ev) => {
      if (ev.status === 'disconnected') {
        if (gnss.bridge.startsWith('SPP:')) {
          gnss.bridge = '';
          gnss.receiverOnline = false;
          toast('Bluetooth receiver disconnected: connect it again. Until then no points are measured', 6000);
        }
        return;
      }
      if (ev.line) {
        // Passa ogni frase NMEA (GGA, GST, GSA, RMC) al ricevitore Rust completo, così
        // σH/σV/PDOP vengono letti da GST/GSA e il client NTRIP VRS riceve la posizione.
        const line = ev.line;
        feeding = feeding.then(() => invoke('gnss_feed_nmea', { line })).catch(() => {
          const fix = parseGgaToFix(line);
          if (fix) onReceiverFix(fix);
        });
      }
    });
  } catch {
    sppListening = false;
  }
}
