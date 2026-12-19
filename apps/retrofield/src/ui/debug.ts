import { inApp, loadSettings } from '../api';
import { previousEndedUnexpectedly, previousLog, recentLog } from '../bugreport';
import { addLayer as addProjectLayer, DESIGN_LAYER, GEOLOGY_LAYERS, newProject, TOPO } from '../newproject';
import { setProjectCrs, suggestCrs, toWgs84, fromWgs84 } from '../geodesy';
import { nextFeatureId, type Attr, type Layer, type Project } from '../rgis';
import { secureStorage } from '../secrets';
import { projects, type LocalProject } from '../store';

import { unreportedErrors } from './autoreport';
import { lastBackup } from './backup';
import { $, esc, icon } from './dom';
import { persist } from './form';
import { map } from './map';
import { profile } from './profile';
import { clone, openProject } from './projects';
import { gnss, receiverActive } from './receiver';
import { APP_VERSION } from './report';
import { closeSheet, openSheet, toast } from './sheet';
import { current, gps } from './state';
import { setAttr, updateLinework } from './survey';

// --- pannello di debug nascosto (5 tocchi sulla versione nell'elenco dei progetti) ----------
//
// Per chi sviluppa o prova l'app: registro, stato del dispositivo, un progetto dimostrativo con
// dati finti (rilievo, punti d'appoggio, punti da picchettare, misure geologiche).

let taps: number[] = [];

/// Da collegare all'etichetta della versione: al quinto tocco in 3 secondi apre il pannello.
export function versionTapped() {
  const now = Date.now();
  taps = [...taps.filter((t) => now - t < 3000), now];
  if (taps.length >= 5) {
    taps = [];
    showDebug();
  } else if (taps.length >= 3) toast(`${5 - taps.length} more taps for the debug panel`, 1200);
}

export function showDebug() {
  const s = loadSettings();
  const info: [string, string][] = [
    ['Version', `${APP_VERSION}${inApp ? '' : ' (web)'}`],
    ['Platform', navigator.userAgent.replace(/\s+/g, ' ').slice(0, 120)],
    ['Screen', `${screen.width}×${screen.height} @${devicePixelRatio}, viewport ${innerWidth}×${innerHeight}`],
    ['Profile', profile()],
    ['Project', current ? `${current.title} (${current.key})` : '—'],
    ['Credentials', secureStorage() ? 'Keychain / Keystore' : 'local storage'],
    ['Backup', lastBackup ? `${new Date(lastBackup.at).toLocaleTimeString()} · ${lastBackup.file.split('/').pop()}` : inApp ? 'none yet in this session' : 'only in the app'],
    ['Sync', `${s.mode}${s.mode === 'server' ? ` ${s.server || '(same origin)'}` : ` ${s.webdavUrl}`}`],
    ['GPS', gps ? `±${gps.accuracy.toFixed(1)} m, ${Math.round((Date.now() - gps.at) / 1000)} s ago` : '—'],
    ['Receiver', receiverActive() ? `${gnss.fix!.solution} via ${gnss.bridge || 'network'}` : 'not connected'],
    ['Previous session', previousLog().length ? `${previousLog().length} log entries${previousEndedUnexpectedly ? ', ENDED UNEXPECTEDLY' : ', closed normally'}` : '—'],
    ['Error reports', s.reportErrors ? `on, ${unreportedErrors()} errors not yet sent` : 'off (Sync settings)'],
  ];
  const log = recentLog().slice(-120).reverse();
  const prev = previousLog().slice(-80).reverse();
  const pre = (list: typeof log) =>
    list.map((e) => `<span class="${e.level}">${esc(e.t.slice(11, 19))} ${esc(e.level.toUpperCase().padEnd(5))} ${esc(e.msg)}</span>`).join('\n') || 'empty';
  const sheet = openSheet(
    `<div class="sheet-head"><div><div class="eyebrow">For testing</div><h2>Debug</h2></div>
      <button class="icon-btn" data-close>${icon('x')}</button></div>
    <dl class="kv">${info.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join('')}</dl>
    <button class="btn wide primary" id="dbg-demo">${icon('plus')} Create a demo project</button>
    <button class="btn wide" id="dbg-copy">${icon('layers')} Copy the log</button>
    <button class="btn wide" id="dbg-reload">${icon('undo')} Reload the app</button>
    <h3>Log (${log.length}, newest first)</h3>
    <pre class="dbg-log">${pre(log)}</pre>
    ${prev.length ? `<h3>Previous session${previousEndedUnexpectedly ? ' (ended unexpectedly)' : ''}</h3><pre class="dbg-log" id="dbg-prev">${pre(prev)}</pre>` : ''}`,
    true,
  );
  sheet.querySelector<HTMLElement>('[data-close]')!.onclick = closeSheet;
  $('#dbg-demo', sheet).onclick = createDemoProject;
  $('#dbg-reload', sheet).onclick = () => location.reload();
  $('#dbg-copy', sheet).onclick = async () => {
    const fmt = (list: typeof log) => list.map((e) => `${e.t} ${e.level.toUpperCase()} ${e.msg}`).join('\n');
    const text = `${fmt(recentLog())}${previousLog().length ? `\n\nPrevious session${previousEndedUnexpectedly ? ' (ended unexpectedly)' : ''}:\n${fmt(previousLog())}` : ''}`;
    try {
      await navigator.clipboard.writeText(`${info.map(([k, v]) => `${k}: ${v}`).join('\n')}\n\n${text}`);
      toast('Log copied');
    } catch {
      toast('Copy not available here');
    }
  };
}

// --- progetto dimostrativo -----------------------------------------------------------------

/// Generatore pseudo-casuale con seme: il progetto demo è sempre uguale.
function rng(seed: number) {
  return () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 2 ** 32 - 0.5;
  };
}

function add(layer: Layer, geometry: unknown, values: Record<string, string | number | boolean | null>) {
  const attrs: Attr[] = layer.dataset.fields.map(() => 'Null');
  for (const [k, v] of Object.entries(values)) setAttr(layer, attrs, k, v);
  layer.dataset.features.push({ id: nextFeatureId(layer), geometry, attrs });
}

/// Progetto «Demo»: rilievo con codici (muro, edificio, quote), punti d'appoggio con un piccolo
/// scarto, punti da picchettare e misure strutturali, attorno al centro della mappa.
export function demoProject(center: [number, number]): Project {
  const p = newProject('Demo survey', 'topo', center);
  const crs = suggestCrs(center[0], center[1]);
  setProjectCrs(p, crs);
  const m = p.maps[0];
  const o = fromWgs84(crs, center[0], center[1]);
  const E0 = Math.round(o.x);
  const N0 = Math.round(o.y);
  const r = rng(42);
  const at = (de: number, dn: number) => {
    const c = toWgs84(crs, E0 + de, N0 + dn);
    return { Point: { x: c.x, y: c.y } };
  };
  const byName = (n: string) => m.layers.find((l) => l.name === n)!;
  const today = new Date().toISOString().slice(0, 10);

  // Punti del rilievo
  const pts = byName(TOPO.points);
  const shots: [string, number, number, number, string, string, string][] = [
    // nome, dE, dN, quota, codice, linea, comando
    ['1', -20, 10, 231.42, 'MU', '1', ''],
    ['2', -8, 14, 231.55, 'MU', '1', ''],
    ['3', 4, 17, 231.61, 'MU', '1', ''],
    ['4', 15, 19, 231.7, 'MU', '1', 'E'],
    ['5', 0, -5, 230.9, 'ED', '1', ''],
    ['6', 12, -5, 230.95, 'ED', '1', ''],
    ['7', 12, -15, 230.85, 'ED', '1', ''],
    ['8', 0, -15, 230.8, 'ED', '1', 'C'],
    ['9', -15, -10, 230.4, 'QT', '', ''],
    ['10', 25, 0, 231.1, 'QT', '', ''],
    ['11', -5, 30, 232.05, 'QT', '', ''],
    ['12', 30, 25, 231.9, 'AL', '', ''],
  ];
  for (const [name, de, dn, h, code, line, ctrl] of shots) {
    const fix = r() > -0.4;
    add(pts, at(de + r() * 0.02, dn + r() * 0.02), {
      name,
      code,
      line: line || null,
      ctrl: ctrl || null,
      easting: E0 + de,
      northing: N0 + dn,
      elevation: h,
      gnss_sol: fix ? 'fix' : 'float',
      gnss_sh: fix ? 0.008 + Math.abs(r()) * 0.01 : 0.12,
      gnss_sv: fix ? 0.015 + Math.abs(r()) * 0.01 : 0.2,
      gnss_sat: 18 + Math.round(r() * 8),
      gnss_pdop: 1.4 + Math.abs(r()),
      gnss_ep: 5,
      date: today,
    });
  }

  // Punti d'appoggio: misurati con uno scarto di 0.35 m est, −0.20 m nord rispetto ai noti.
  const control = byName(TOPO.control);
  const known: [string, number, number, number][] = [
    ['CS1', -40, -40, 229.5],
    ['CS2', 45, -35, 230.2],
    ['CS3', 5, 50, 232.4],
  ];
  for (const [name, de, dn, h] of known)
    add(control, at(de + 0.35 + r() * 0.01, dn - 0.2 + r() * 0.01), {
      name,
      known_e: E0 + de,
      known_n: N0 + dn,
      known_h: h,
      use: true,
      elevation: h + 0.05,
      gnss_sol: 'fix',
      gnss_sh: 0.01,
    });

  // Punti da picchettare
  const design = addProjectLayer(m, DESIGN_LAYER, center);
  for (const [name, de, dn, h] of [
    ['D1', 20, -30, 230.5],
    ['D2', 30, -30, 230.5],
    ['D3', 30, -40, 230.4],
    ['D4', 20, -40, 230.4],
  ] as const)
    add(design, at(de, dn), { name, code: 'PI', easting: E0 + de, northing: N0 + dn, elevation: h, source: 'demo' });

  // Misure strutturali (stratificazione ~045/30 e due famiglie di fratture)
  const structures = addProjectLayer(m, GEOLOGY_LAYERS.find((s) => s.name === 'Structures')!, center);
  for (let i = 0; i < 14; i++) {
    const family = i < 8 ? 'Bedding' : 'Joint';
    const [dd, d] = i < 8 ? [45 + r() * 16, 30 + r() * 8] : i < 11 ? [135 + r() * 10, 82 + r() * 8] : [225 + r() * 10, 75 + r() * 10];
    add(structures, at(-60 + i * 8, 60 + r() * 10), {
      kind: family,
      dip_direction: Math.round((dd + 360) % 360),
      dip: Math.min(90, Math.round(d)),
      quality: 'Measured',
      date: today,
    });
  }
  return p;
}

async function createDemoProject() {
  const c = map.getCenter();
  const project = demoProject([c.lng, c.lat]);
  const lp: LocalProject = { key: `loc:${Date.now()}`, title: project.name, base: clone(project), local: project, edits: 0, updated: Date.now() };
  await projects.put(lp);
  await openProject(lp);
  updateLinework();
  await persist(false);
  closeSheet();
  toast('Demo project created: survey points with codes, control points, design points, structures');
}
