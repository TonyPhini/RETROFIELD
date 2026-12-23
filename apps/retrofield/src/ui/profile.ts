import { TOPO, PROFILES, type ProfileId } from '../newproject';
import { crsSystem, fromWgs84 } from '../geodesy';
import * as G from '../gnss';
import { applyLocalization } from '../topo';

import { currentCrs } from './coords';
import { showCrsConverter } from './crs_converter';
import { $, esc, icon } from './dom';
import { elevationFromGps } from './form';
import { layerByName } from './links';
import { siteLocalization } from './localization';
import { receiverElevation, receiverInUse } from './receiver';
import { current, gps, gpsFresh } from './state';

// --- profilo di lavoro (Survey, Archaeology, Geology): ordine di modelli e layer --------
const PROFILE_KEY = 'rf.profile';
export function profile(): ProfileId {
  try {
    const p = localStorage.getItem(PROFILE_KEY) as ProfileId | null;
    if (p && p in PROFILES) return p;
  } catch {
    /* memoria del browser non disponibile */
  }
  return 'survey';
}
export function setProfile(p: ProfileId) {
  try {
    localStorage.setItem(PROFILE_KEY, p);
  } catch {
    /* resta per questa sessione */
  }
}

/// Barra e pannello secondo il profilo: Survey ha «Measure», «Points» e lo stato GNSS sempre in vista.
export function applyProfileUi() {
  const survey = profile() === 'survey' && !!current && !!layerByName(TOPO.points);
  const add = $('#btn-add');
  add.innerHTML = survey ? `${icon('locate')}<span>Measure</span>` : `${icon('plus')}<span>Add</span>`;
  $('#btn-points').hidden = !survey;
  $('#survey-status').hidden = !survey;
  // Il pannello mostra già la qualità: il chip sulla mappa sarebbe un doppione.
  document.documentElement.classList.toggle('survey', survey);
  updateSurveyStatus();
}

/// Pannello di stato del rilievo: coordinate e quota nel sistema del progetto (localizzate se
/// la localizzazione è attiva), soluzione, precisione, satelliti, PDOP, età delle correzioni.
export function updateSurveyStatus() {
  const el = document.getElementById('survey-status');
  if (!el || el.hidden) return;
  const code = currentCrs();
  if (!gpsFresh() || !gps) {
    el.innerHTML = `<div class="ss-row"><span class="ss-sol poor">NO POSITION</span><span class="muted">${
      receiverInUse() ? 'The receiver sends no position (Layers → GNSS receiver)' : 'Tap GPS, or connect the receiver (Layers → GNSS receiver)'
    }</span></div>`;
    return;
  }
  const rx = gps.fix;
  const [lon, lat] = gps.lngLat;
  let h = rx ? receiverElevation(rx.h_ell, rx.h_msl, lon, lat) : elevationFromGps(gps.altitude, lon, lat);
  let e: number | null = null, n: number | null = null;
  const L = current ? siteLocalization() : null;
  if (code != null && !crsSystem(code)?.geographic) {
    const c = fromWgs84(code, lon, lat);
    [e, n] = [c.x, c.y];
    if (L) {
      const [le, ln, lh] = applyLocalization(L, c.x, c.y, h);
      [e, n, h] = [le, ln, lh];
    }
  }
  const sol = rx ? rx.solution.toUpperCase() : 'GPS';
  const cls = rx ? (rx.solution === 'fix' ? 'good' : rx.solution === 'float' || rx.solution === 'dgps' ? 'fair' : 'poor') : gps.accuracy <= 5 ? 'fair' : 'poor';
  const sh = rx ? G.sigmaH(rx) : gps.accuracy;
  const fmt = (v: number | null, d = 3) => (v == null ? '—' : v.toLocaleString('en-GB', { minimumFractionDigits: d, maximumFractionDigits: d }));
  const coords = e != null && n != null
    ? `<span><small>E</small> ${fmt(e)}</span><span><small>N</small> ${fmt(n)}</span>`
    : `<span><small>lon</small> ${lon.toFixed(7)}</span><span><small>lat</small> ${lat.toFixed(7)}</span>`;
  const bits = [
    sh != null ? `σH ${G.cm(sh)}` : '',
    rx?.sigma_alt != null ? `σV ${G.cm(rx.sigma_alt)}` : '',
    rx ? `${rx.satellites} sat` : '',
    rx?.pdop != null ? `PDOP ${rx.pdop.toFixed(1)}` : '',
    rx?.age != null ? `age ${rx.age.toFixed(0)} s` : '',
    L ? 'LOC' : '',
  ].filter(Boolean);
  el.innerHTML = `<div class="ss-coords">${coords}<span><small>H</small> ${fmt(h, 2)}</span></div>
    <div class="ss-row"><span class="ss-sol ${cls}">${esc(sol)}</span><span class="muted">${esc(bits.join(' · '))}</span></div>`;
  el.style.cursor = 'pointer';
  el.onclick = () => showCrsConverter({ lon, lat, h, label: 'Live GPS' });
}
setInterval(updateSurveyStatus, 1000);
