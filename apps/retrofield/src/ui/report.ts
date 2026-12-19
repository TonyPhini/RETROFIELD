import { inApp, loadSettings } from '../api';
import { EXPORTS_WHERE, shareFiles } from '../export';
import { logEvent, reportText } from '../bugreport';
import { invoke } from '../invoke';

import { currentCrs } from './coords';
import { $, esc, icon } from './dom';
import { siteLocalization } from './localization';
import { map } from './map';
import { gnss, receiverActive } from './receiver';
import { closeSheet, openSheet, toast } from './sheet';
import { activeMap, current, gpsFresh, mode } from './state';

// --- segnalazione dei problemi ---------------------------------------------------------

const REPORT_TO_KEY = 'rf.report.to';

/// Versione dell'app (package.json, uguale a tauri.conf.json e Cargo.toml), messa da Vite.
export const APP_VERSION: string = __APP_VERSION__;

function reportRecipient(): string {
  try {
    const saved = localStorage.getItem(REPORT_TO_KEY);
    if (saved) return saved;
  } catch {
    /* memoria del browser non disponibile */
  }
  // Indirizzo predefinito messo nella build (apps/retrofield/.env.local, non va su GitHub).
  return (import.meta.env.VITE_BUG_REPORT_EMAIL as string | undefined) ?? '';
}

/// Dati del dispositivo e dell'app per chi corregge (niente posizione, niente password).
export async function reportDiagnostics(): Promise<Record<string, unknown>> {
  const code = currentCrs();
  return {
    'App version': `${APP_VERSION}${inApp ? '' : ' (web)'}`,
    Device: navigator.userAgent,
    Screen: `${screen.width}×${screen.height} @${devicePixelRatio}x`,
    Online: navigator.onLine ? 'yes' : 'no',
    Project: current ? `${current.title} · ${activeMap().layers.length} layers` : 'none open',
    'Sync': current?.server ? `version ${current.server.version}` : 'local only',
    CRS: code ? `EPSG:${code}` : 'none',
    Localization: current && siteLocalization() ? 'on' : 'off',
    GNSS: receiverActive() ? `receiver, ${gnss.fix?.solution ?? '?'}` : gpsFresh() ? 'phone GPS' : 'no position',
    'Map zoom': map.getZoom().toFixed(1),
    'Tool in use': mode.kind,
  };
}

/// «Report a problem»: chiude il pannello, fotografa la schermata, poi apre il modulo.
export async function startBugReport() {
  closeSheet();
  await new Promise((r) => setTimeout(r, 400));
  let shot: string | null = null;
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  if (inApp) {
    try {
      shot = await invoke<string>('plugin:device|screenshot', { name: `RETROFIELD-report-${stamp}` });
    } catch (e) {
      logEvent('warn', `screenshot: ${String(e)}`);
    }
  }
  showBugReport(shot, stamp);
}

function showBugReport(shot: string | null, stamp: string) {
  const s = loadSettings();
  const sheet = openSheet(`
    <div class="sheet-head"><div><div class="eyebrow">Help fix RETROFIELD</div><h2>Report a problem</h2></div>
      <button class="icon-btn" data-close>${icon('x')}</button></div>
    <p class="muted">${shot ? `${icon('check')} A screenshot of the screen you were on is attached.` : 'Take a screenshot (side + volume up) and add it below, if useful.'}</p>
    <form id="br-form" class="form">
      <div class="field"><label for="br-what">What went wrong?</label><textarea id="br-what" rows="4" required placeholder="What you were doing, what happened, any error message"></textarea></div>
      <div class="field"><label for="br-expected">What did you expect?<small>optional</small></label><textarea id="br-expected" rows="2"></textarea></div>
      <div class="field"><label for="br-images">More photos or screenshots<small>optional</small></label><input id="br-images" type="file" accept="image/*" multiple></div>
      <div class="field"><label for="br-to">Send to</label><input id="br-to" type="email" autocapitalize="off" autocorrect="off" value="${esc(reportRecipient())}" placeholder="e-mail of whoever maintains the app"></div>
      <ul class="list toggles"><li><label><input type="checkbox" id="br-diag" checked><span>Include technical details</span></label></li></ul>
      <p class="muted">App log, device, project name, CRS and GNSS state. Never your position.</p>
      <button class="btn primary wide" type="submit">${icon('check')} Send the report</button>
      <p class="muted" id="br-state"></p>
    </form>`);
  sheet.querySelector<HTMLElement>('[data-close]')!.onclick = closeSheet;
  const state = $('#br-state', sheet);
  $<HTMLFormElement>('#br-form', sheet).onsubmit = async (ev) => {
    ev.preventDefault();
    const what = $<HTMLTextAreaElement>('#br-what', sheet).value;
    const expected = $<HTMLTextAreaElement>('#br-expected', sheet).value;
    const to = $<HTMLInputElement>('#br-to', sheet).value.trim();
    const images = [...($<HTMLInputElement>('#br-images', sheet).files ?? [])];
    try {
      if (to) localStorage.setItem(REPORT_TO_KEY, to);
    } catch {
      /* resta solo per questa volta */
    }
    state.className = 'muted';
    state.textContent = 'Preparing the report…';
    try {
      const body = reportText({ what, expected, reporter: s.user, diagnostics: $<HTMLInputElement>('#br-diag', sheet).checked ? await reportDiagnostics() : null });
      const subject = `RETROFIELD problem: ${what.trim().split('\n')[0].slice(0, 60) || 'report'}`;
      const txt = new File([body], `RETROFIELD-report-${stamp}.txt`, { type: 'text/plain' });
      if (!inApp) {
        await shareFiles([txt, ...images]);
        state.textContent = 'Report ready: send the file to whoever maintains the app.';
        return;
      }
      const paths: string[] = [];
      for (const f of [txt, ...images])
        paths.push(await invoke<string>('plugin:device|save_export', new Uint8Array(await f.arrayBuffer()), { headers: { 'x-name': encodeURIComponent(f.name) } }));
      if (shot) paths.push(shot);
      const r = await invoke<{ result: string }>('plugin:device|mail', { to: to ? [to] : [], subject, body, paths });
      if (r.result === 'unavailable') {
        // Nessun account in Mail: foglio di condivisione (WhatsApp, AirDrop, Gmail…).
        const shared = await invoke<{ completed: boolean }>('plugin:device|share', { paths });
        state.textContent = shared.completed ? 'Report sent. Thank you!' : `Not sent: the files stay in ${EXPORTS_WHERE}.`;
      } else if (r.result === 'sent' || r.result === 'opened') {
        // «opened» (Android): l'app di posta è aperta con tutto compilato, l'invio è lì.
        closeSheet();
        toast(r.result === 'sent' ? 'Report sent. Thank you!' : 'Report ready in your mail app: tap Send. Thank you!', 4000);
      } else state.textContent = r.result === 'saved' ? 'Saved as a draft in Mail.' : 'Not sent.';
    } catch (e) {
      state.textContent = typeof e === 'string' ? e : (e as Error).message;
      state.className = 'warn';
    }
  };
}
