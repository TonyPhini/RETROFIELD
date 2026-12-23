// Giro completo dell'app nel browser (Chrome senza finestra): progetto demo, misura col GPS e col
// ricevitore simulato, tabella dei punti, localizzazione, picchettamento, import DXF/CSV,
// esportazioni, struttura, sincronizzazione (anche con un punto aggiunto durante l'attesa),
// cambio di progetto durante la misura, etichette senza rete. Ogni passo controlla un risultato:
// se uno fallisce il comando esce con errore.
//
// Uso, da apps/retrofield:   npm run e2e            (tutto)
//                           npm run e2e -- sync    (solo i passi che iniziano con «sync»)
// Più giri insieme: E2E_PORT ed E2E_SERVER_PORT diverse, ognuno con «demo project» per primo.
// Avvia da solo Vite (porta 5173) e il server di sincronizzazione (porta 8787, dati in una
// cartella temporanea) e li chiude alla fine. Chrome: CHROME_PATH, altrimenti quello installato.
// È questo giro ad aver trovato, il 4/11/2026, i punti persi durante la sincronizzazione.

import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import puppeteer from 'puppeteer-core';

const ROOT = resolve(import.meta.dirname, '..');
const REPO = resolve(ROOT, '../..');
const PORT = process.env.E2E_PORT ?? '5173';
const SERVER_PORT = process.env.E2E_SERVER_PORT ?? '8787';
const URL0 = `http://localhost:${PORT}/`;
const only = process.argv.slice(2);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const tmp = mkdtempSync(join(tmpdir(), 'retrofield-e2e-'));

function chrome(): string {
  const candidates = [
    process.env.CHROME_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
  ];
  const found = candidates.find((c) => c && existsSync(c));
  if (!found) throw new Error('Chrome not found: set CHROME_PATH');
  return found;
}

async function waitFor(url: string, what: string, seconds = 240) {
  for (let i = 0; i < seconds * 2; i++) {
    try {
      if ((await fetch(url)).ok) return;
    } catch {
      /* non ancora */
    }
    await sleep(500);
  }
  throw new Error(`${what} did not start (${url})`);
}

const children: ChildProcess[] = [];
function start(cmd: string, args: string[], cwd: string, quiet = false) {
  // Vite ripete nel terminale gli errori della pagina (le mappe bloccate apposta): zitto.
  const c = spawn(cmd, args, { cwd, stdio: ['ignore', 'ignore', quiet ? 'ignore' : 'inherit'] });
  children.push(c);
  return c;
}
const stopAll = () => children.forEach((c) => c.kill('SIGTERM'));
process.on('exit', stopAll);

start('cargo', ['run', '-q', '-p', 'retrofield-server', '--', '--data', join(tmp, 'server'), '--port', SERVER_PORT], REPO);
start('npx', ['vite', '--port', PORT, '--strictPort'], ROOT, true);
const SERVER = `http://127.0.0.1:${SERVER_PORT}`;
await waitFor(`${SERVER}/api/projects`, 'sync server');
await waitFor(URL0, 'Vite');

const browser = await puppeteer.launch({ executablePath: chrome(), headless: true, args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--no-sandbox'] });
const ctx = await browser.createBrowserContext();
await ctx.overridePermissions(`http://localhost:${PORT}`, ['geolocation', 'accelerometer', 'gyroscope', 'magnetometer']);
const p = await ctx.newPage();
await p.setViewport({ width: 430, height: 900 });
await p.setGeolocation({ latitude: 41.9028, longitude: 12.4964, accuracy: 3 });

const errors: string[] = [];
const fontRequests: string[] = [];
p.on('pageerror', (e) => errors.push(`PAGEERROR ${(e as Error).message}`));
p.on('console', (m) => {
  const t = m.text();
  if (m.type() === 'error' && !/Failed to load resource|tile\.openstreetmap|arcgisonline|net::ERR|Failed to fetch|e2e test error/.test(t)) errors.push(`console.error ${t.slice(0, 300)}`);
});
// Sincronizzazione rallentata a comando; niente tile da internet (come in campo senza rete).
let syncDelay = 0;
/// La prossima sincronizzazione arriva al server, ma la risposta si perde per strada.
let loseAnswer = false;
await p.setRequestInterception(true);
p.on('request', async (req) => {
  const u = req.url();
  if (/\/fonts\/|demotiles/.test(u)) fontRequests.push(u);
  const isSync = /\/api\/projects\/[^/]+\/sync$/.test(u);
  if (syncDelay && isSync) await sleep(syncDelay);
  if (loseAnswer && isSync) {
    loseAnswer = false;
    await fetch(u.replace(/^https?:\/\/[^/]+/, SERVER), { method: 'POST', headers: { 'content-type': 'application/json' }, body: req.postData() ?? (await req.fetchPostData()) });
    return req.abort();
  }
  if (/tile\.openstreetmap|arcgisonline|demotiles|googleapis|gstatic/.test(u)) return req.abort();
  req.continue();
});

const ev = <T>(f: (...a: any[]) => T, ...a: unknown[]) => p.evaluate(f as any, ...a) as Promise<Awaited<T>>;
const click = async (sel: string, wait = 400) => {
  const ok = await ev((s: string) => {
    const el = document.querySelector<HTMLElement>(s);
    el?.click();
    return !!el;
  }, sel);
  if (!ok) throw new Error(`missing ${sel}`);
  await sleep(wait);
};
const setValue = (sel: string, v: string, event = 'change') =>
  ev((s: string, v: string, e: string) => {
    const el = document.querySelector<HTMLInputElement>(s)!;
    el.value = v;
    el.dispatchEvent(new Event(e, { bubbles: true }));
  }, sel, v, event);
const text = (sel: string) => ev((s: string) => document.querySelector<HTMLElement>(s)?.innerText.replace(/\s+/g, ' ').trim().slice(0, 400) ?? '(none)', sel);
const toast = () => text('#toast');
const holdOk = async () => {
  await ev(() => document.querySelector('.dialog [data-ok]')!.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })));
  await sleep(900);
};
type Saved = { key: string; title: string; edits: number; version: number | null; layers: Record<string, number>; names: string[] };
const projects = () =>
  ev(async () => {
    const req = indexedDB.open('retrofield', 2);
    const db: IDBDatabase = await new Promise((r) => (req.onsuccess = () => r(req.result)));
    const all: any[] = await new Promise((r) => {
      const q = db.transaction('projects').objectStore('projects').getAll();
      q.onsuccess = () => r(q.result);
    });
    return all.map((x) => {
      const pts = x.local.maps[0].layers.find((l: any) => l.name === 'Survey points');
      const ni = pts ? pts.dataset.fields.findIndex((f: any) => f.name === 'name') : -1;
      return {
        key: x.key,
        title: x.title,
        edits: x.edits,
        version: x.server?.version ?? null,
        layers: Object.fromEntries(x.local.maps[0].layers.map((l: any) => [l.name, l.dataset.features.length])),
        names: pts ? pts.dataset.features.map((f: any) => f.attrs[ni]?.Text ?? '') : [],
      };
    });
  }) as Promise<Saved[]>;
const demo = async () => (await projects()).find((x) => x.title === 'Demo survey')!;
const check = (ok: unknown, msg: string) => {
  if (!ok) throw new Error(msg);
};
const closeAll = async () => {
  await ev(() => {
    document.querySelectorAll<HTMLElement>('.dialog-scrim [data-cancel]').forEach((b) => b.click());
    document.querySelector<HTMLElement>('.pano-modal #pv-close')?.click();
    document.querySelector<HTMLElement>('.sketch-modal #sk-cancel')?.click();
    document.querySelector<HTMLElement>('.clino [data-x]')?.click();
    if (!document.querySelector<HTMLElement>('#sheet')!.hidden) document.querySelector<HTMLElement>('#scrim')!.click();
    document.querySelector<HTMLElement>('#drawbar:not([hidden]) #d-cancel')?.click();
  });
  await sleep(250);
};
const openTable = async (layer: string) => {
  await click('#btn-layers');
  const id = await ev((n: string) => [...document.querySelectorAll<HTMLElement>('[data-table]')].find((b) => b.innerText.includes(n))?.dataset.table, layer);
  check(id, `no table for ${layer}`);
  await click(`[data-table="${id}"]`);
};

let failed = 0;
const step = async (name: string, fn: () => Promise<void>) => {
  if (only.length && !only.some((o) => name.startsWith(o))) return;
  const before = errors.length;
  try {
    await fn();
    check(errors.length === before, `errors in the page: ${errors.slice(before).join(' | ')}`);
    console.log(`ok    ${name}`);
  } catch (e) {
    failed++;
    console.log(`FAIL  ${name}: ${(e as Error).message}`);
    await p.screenshot({ path: join(tmp, `fail-${name.replace(/\W+/g, '_')}.png`) });
  }
  await closeAll();
};

await p.goto(`${URL0}?debug`, { waitUntil: 'networkidle2' });
await sleep(1200);

await step('demo project from the debug panel (?debug)', async () => {
  check(await ev(() => !!document.querySelector('#dbg-demo')), '?debug did not open the debug panel');
  await click('#dbg-demo', 2500);
  const d = await demo();
  check(d.layers['Survey points'] === 12 && d.layers['Structures'] === 14 && d.edits === 0, `unexpected demo ${JSON.stringify(d.layers)}`);
});

await step('labels without network (fonts in the app)', async () => {
  // Le etichette si disegnano dopo lo stile e i dati: su una macchina lenta (CI) ci vuole di più.
  for (let i = 0; i < 30 && !fontRequests.length; i++) await sleep(500);
  check(fontRequests.length, 'no font requested in 15 s');
  check(!fontRequests.some((u) => /demotiles/.test(u)), 'fonts still requested from the internet');
});

await step('localization: opening it twice changes nothing', async () => {
  await click('#btn-layers');
  await click('#btn-localize', 600);
  check(/RMS|Rotation/.test(await text('#sheet')), 'no localization parameters');
  const e0 = (await demo()).edits;
  await closeAll();
  await click('#btn-layers');
  await click('#btn-localize', 600);
  check((await demo()).edits === e0, 'opening Localization counted as an edit');
});

await step('points table: search, sort, title is the point name', async () => {
  await click('#btn-points', 500);
  const n = await ev(() => document.querySelectorAll('#pt-body tr').length);
  await setValue('#pt-q', 'mu', 'input');
  const m = await ev(() => document.querySelectorAll('#pt-body tr').length);
  check(n === 12 && m === 4, `rows ${n}, with MU ${m}`);
  await setValue('#pt-q', '', 'input');
  for (const k of ['name', 'code', 'e', 'n', 'h', 'q']) await click(`th[data-sort="${k}"] button`, 80);
  await click('#pt-body tr', 500);
  check(/^\d+$/.test(await text('#sheet h2')), `form title is not a point name: ${await text('#sheet h2')}`);
});

await step('measure with the phone GPS: code chips, B, next name, duplicate name', async () => {
  await click('#btn-add', 800);
  await click('[data-qc="MU"]', 200);
  await click('[data-ctrl="B"]', 200);
  await click('#d-name', 300);
  await ev(() => {
    document.querySelector<HTMLInputElement>('#dlg-input')!.value = 'P100';
    document.querySelector<HTMLElement>('.dialog [data-ok]')!.click();
  });
  await sleep(300);
  await click('#d-gps', 1500);
  await click('#d-add', 900);
  check(/Point P100 · MU2 B saved/.test(await toast()), `first point: ${await toast()}`);
  await click('#d-gps', 800);
  await click('#d-add', 900);
  check(/Point P101 · MU2 saved/.test(await toast()), `second point: ${await toast()}`);
  await click('#d-name', 300);
  await ev(() => {
    document.querySelector<HTMLInputElement>('#dlg-input')!.value = '1';
    document.querySelector<HTMLElement>('.dialog [data-ok]')!.click();
  });
  await sleep(300);
  await click('#d-add', 600);
  await click('[data-choice="keep"]', 900);
  check(/Point 13 /.test(await toast()), `duplicate: ${await toast()}`);
  check((await demo()).layers['Survey points'] === 15, 'points not saved');
  await click('#d-cancel', 300);
});

await step('a new project while measuring ends the measure', async () => {
  await click('#btn-add', 600);
  await click('#btn-projects', 600);
  await click('#btn-new-project', 400);
  await ev(() => {
    document.querySelector<HTMLInputElement>('#np-name')!.value = 'Second';
    const r = [...document.querySelectorAll<HTMLInputElement>('input[name=tpl]')].find((x) => x.value === 'archaeology');
    if (r) r.checked = true;
    document.querySelector<HTMLFormElement>('#new-project-form')!.requestSubmit();
  });
  await sleep(1500);
  check(await ev(() => document.querySelector<HTMLElement>('#drawbar')!.hidden), 'the measure bar is still open in the other project');
  await click('#btn-projects', 600);
  const key = (await demo()).key;
  await click(`[data-open="${key}"]`, 1200);
});

await step('simulated receiver: 5 epochs, quality in the status bar', async () => {
  await click('#btn-layers');
  await click('#btn-receiver', 400);
  await setValue('#gnss-rule', 'detail');
  await click('#gnss-sim', 1500);
  await closeAll();
  await sleep(5000);
  await click('#btn-add', 800);
  await click('#d-measure', 300);
  await sleep(7000);
  check(/Point 14 .*saved/.test(await toast()), `receiver point: ${await toast()}`);
  check(/FIX/.test(await text('#survey-status')), 'no FIX in the status bar');
  await click('#d-cancel', 300);
  await click('#btn-layers');
  await click('#btn-receiver', 400);
  await click('#gnss-sim', 500);
});

await step('clinometer opens from a structure record', async () => {
  await openTable('Structures');
  await click('#sheet [data-row]', 500);
  await click('#btn-clino', 1000);
  check(await ev(() => !!document.querySelector('.clino')), 'clinometer did not open');
});

await step('stereonet', async () => {
  await click('#btn-layers');
  await click('#btn-stereo', 600);
  check(/Measurements 14/.test(await text('#sheet .kv')), 'stereonet without the 14 measurements');
  await click('#sn-gc', 200);
  await click('#sn-poles', 200);
});

await step('stake out a design point and store it', async () => {
  // Il ricevitore simulato è spento: da qui la posizione è quella del telefono.
  await p.setGeolocation({ latitude: 41.9028, longitude: 12.4964, accuracy: 3 });
  await openTable('Design points');
  await click('#sheet [data-row]', 500);
  await click('#btn-stake', 800);
  check(/Stake out: D\d/.test(await text('#drawbar')), `stake bar: ${await text('#drawbar')}`);
  await click('#s-next', 500);
  await click('#s-store', 800);
  check(/Stored: [\d.]+ (m|cm) from the target · phone GPS/.test(await toast()), `store: ${await toast()}`);
  await click('#s-exit', 300);
});

await step('import a DXF (point, line, polyline) and stake out a line', async () => {
  const dxf = ['0', 'SECTION', '2', 'HEADER', '9', '$ACADVER', '1', 'AC1015', '0', 'ENDSEC', '0', 'SECTION', '2', 'ENTITIES',
    '0', 'POINT', '8', 'PTS', '10', '291830.000', '20', '4641900.000', '30', '40.0',
    '0', 'TEXT', '8', 'PTS', '10', '291830.200', '20', '4641900.200', '30', '40.0', '40', '0.5', '1', 'X1',
    '0', 'LINE', '8', 'EDGE', '10', '291800', '20', '4641880', '30', '0', '11', '291860', '21', '4641880', '31', '0',
    '0', 'LWPOLYLINE', '8', 'WALL', '90', '3', '70', '0', '10', '291800', '20', '4641890', '10', '291820', '20', '4641895', '10', '291840', '20', '4641890',
    '0', 'ENDSEC', '0', 'EOF'].join('\r\n');
  writeFileSync(join(tmp, 't.dxf'), dxf);
  await click('#btn-layers');
  await click('#btn-import-pts', 400);
  await (await p.$('#ip-file'))!.uploadFile(join(tmp, 't.dxf'));
  await sleep(800);
  await setValue('#ip-crs', '32633');
  await click('#ip-go', 1500);
  check(/1 point imported, 2 lines/.test(await toast()), `dxf import: ${await toast()}`);
  await openTable('Design lines');
  await click('#sheet [data-row]', 500);
  await click('#btn-stake', 800);
  check(/Stake out: \w+-1/.test(await text('#drawbar')), `line stake bar: ${await text('#drawbar')}`);
  await click('#s-exit', 300);
});

await step('import a CSV into control points, skipping duplicates', async () => {
  writeFileSync(join(tmp, 't.csv'), 'Name;E;N;Z;Code\nCS1;291000,000;4641000,000;50,0;CS\nK9;291010,5;4641010,5;51,2;CS\n');
  await click('#btn-layers');
  await click('#btn-import-pts', 400);
  await (await p.$('#ip-file'))!.uploadFile(join(tmp, 't.csv'));
  await sleep(600);
  await setValue('#ip-target', 'control');
  await click('#ip-go', 600);
  await click('[data-choice="skip"]', 1200);
  check(/1 point imported, 1 skipped/.test(await toast()), `csv import: ${await toast()}`);
});

await step('import a Shapefile .zip in another system: names, codes, elevations, position', async () => {
  const zip = await ev(async () => {
    const { newProject } = await import('/src/newproject.ts' as string);
    const { exportProjectShapefileZip } = await import('/src/formats.ts' as string);
    const project = newProject('Zip', 'topo', [12.4965, 41.9029], 3004);
    const layer = project.maps[0].layers.find((l: any) => l.name === 'Survey points');
    const values: Record<string, unknown> = { name: { Text: 'ZIP 1' }, code: { Text: 'MU' }, elevation: { Float: 61.25 } };
    layer.dataset.features.push({ id: 1, geometry: { Point: { x: 12.4965, y: 41.9029 } }, attrs: layer.dataset.fields.map((f: any) => values[f.name] ?? 'Null') });
    return [...(exportProjectShapefileZip(project, 3004) as Uint8Array)];
  });
  writeFileSync(join(tmp, 't.shp.zip'), Uint8Array.from(zip));
  await click('#btn-layers');
  await click('#btn-import-pts', 400);
  await (await p.$('#ip-file'))!.uploadFile(join(tmp, 't.shp.zip'));
  await sleep(800);
  check(/1 points.*Coordinates in .*(Monte Mario|Gauss)/.test(await text('#ip-info')), `info: ${await text('#ip-info')}`);
  check(await ev(() => document.querySelector<HTMLElement>('#ip-crs-field')!.hidden), 'the file says its system, but the app still asks');
  await click('#ip-go', 1200);
  check(/1 point imported/.test(await toast()), `zip import: ${await toast()}`);
  const got = await ev(async () => {
    const req = indexedDB.open('retrofield', 2);
    const db: IDBDatabase = await new Promise((r) => (req.onsuccess = () => r(req.result)));
    const all: any[] = await new Promise((r) => {
      const q = db.transaction('projects').objectStore('projects').getAll();
      q.onsuccess = () => r(q.result);
    });
    const l = all.find((x) => x.title === 'Demo survey').local.maps[0].layers.find((x: any) => x.name === 'Design points');
    const at = (n: string) => l.dataset.fields.findIndex((f: any) => f.name === n);
    const f = l.dataset.features.find((x: any) => x.attrs[at('name')]?.Text === 'ZIP 1');
    return f && { ...f.geometry.Point, code: f.attrs[at('code')]?.Text, h: f.attrs[at('elevation')]?.Float };
  });
  // Andata e ritorno Gauss-Boaga: entro un millimetro (1e-8 gradi).
  check(got && got.code === 'MU' && got.h === 61.25 && Math.hypot(got.x - 12.4965, got.y - 41.9029) < 2e-8, `imported ${JSON.stringify(got)}`);
});

await step('exports from the project list', async () => {
  await click('#btn-projects', 800);
  for (const [kind, label] of [['landxml', 'LandXML'], ['dxf', 'DXF']]) {
    await ev((k: string) => document.querySelector<HTMLElement>(`[data-gis="${k}"]`)!.click(), kind);
    await sleep(1200);
    check(new RegExp(`${label} downloaded`).test(await toast()), `${kind}: ${await toast()}`);
  }
});

await step('structure: new layer, new field, draw a line', async () => {
  await click('#btn-layers');
  await click('#btn-structure', 400);
  await click('#btn-add-layer', 300);
  await ev(() => {
    document.querySelector<HTMLInputElement>('#nl-name')!.value = 'Walls';
    document.querySelector<HTMLSelectElement>('#nl-geom')!.value = 'Polyline';
    document.querySelector<HTMLFormElement>('#new-layer-form')!.requestSubmit();
  });
  await sleep(800);
  check(/Layer “Walls” created/.test(await toast()), `new layer: ${await toast()}`);
  await openTable('Walls');
  await click('#tbl-new', 500);
  await click('#d-add', 200);
  await p.mouse.move(215, 450);
  await p.mouse.down();
  await p.mouse.move(260, 420, { steps: 5 });
  await p.mouse.up();
  await sleep(300);
  await click('#d-add', 200);
  await click('#d-done', 600);
  await ev(() => document.querySelector<HTMLFormElement>('#feature-form')!.requestSubmit());
  await sleep(600);
  check(/Feature added/.test(await toast()), `line: ${await toast()}`);
});

await step('go to typed coordinates', async () => {
  await click('#btn-add', 500);
  await click('#d-coords', 300);
  await ev(() => {
    document.querySelector<HTMLInputElement>('#g-x')!.value = '291830,00';
    document.querySelector<HTMLInputElement>('#g-y')!.value = '4641900,00';
    document.querySelector<HTMLFormElement>('#goto-form')!.requestSubmit();
  });
  await sleep(500);
  check(/Crosshair at/.test(await toast()), `goto: ${await toast()}`);
  await click('#d-cancel', 300);
});

await step('world CRS: search Lambert-93, then back to RDN2008; load a GTX geoid', async () => {
  const gtx = readFileSync(new URL('../../../crates/retrofield-geodesy/tests/data/egm2008_sample.gtx', import.meta.url)).toString('base64');
  await click('#btn-layers');
  await click('#btn-crs', 500);
  await ev(() => document.querySelector<HTMLDetailsElement>('#crs-more')!.open = true);
  await setValue('#crs-q', '2154', 'input');
  await sleep(200);
  check(/Lambert-93/.test(await text('#crs-results')), `search: ${await text('#crs-results')}`);
  await click('#crs-results input[value="2154"]', 100);
  await click('#crs-save', 400);
  check(/Lambert-93/.test(await toast()) && /outside the area/.test(await toast()), `save: ${await toast()}`);
  await click('#btn-layers');
  check(/Lambert-93/.test(await text('#btn-crs')), `toolbar: ${await text('#btn-crs')}`);
  await click('#btn-crs', 500);
  await click('input[name=crs][value="7792"]', 100);
  await ev(async (b64: string) => {
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const input = document.querySelector<HTMLInputElement>('#geoid-file')!;
    const dt = new DataTransfer();
    dt.items.add(new File([bytes], 'egm2008_sample.gtx'));
    input.files = dt.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }, gtx);
  await sleep(800);
  check(/Geoid loaded: egm2008_sample\.gtx \(49×49/.test(await toast()), `geoid: ${await toast()}`);
  check(/egm2008_sample\.gtx/.test(await text('#geoid-section')), `geoid list: ${await text('#geoid-section')}`);
  await click('input[name=crs][value="7792"]', 100);
  await click('#crs-save', 400);
  check(/RDN2008 \/ UTM zone 33N/.test(await toast()), `back: ${await toast()}`);
});

await step('sync: publish, a point added while syncing is kept, then everything is sent once', async () => {
  await click('#btn-sync', 500);
  await ev((n: string) => {
    document.querySelector<HTMLInputElement>('#dlg-input')!.value = n;
    document.querySelector<HTMLElement>('.dialog [data-ok]')!.click();
  }, `demo-${Date.now()}`);
  await sleep(2500);
  check(/Published as/.test(await toast()), `publish: ${await toast()}`);
  await click('#btn-add', 700);
  await click('#d-gps', 800);
  await click('#d-add', 900);
  syncDelay = 2500;
  await click('#btn-sync', 300);
  await click('#d-gps', 300);
  await click('#d-add', 900);
  const during = (await demo()).layers['Survey points'];
  await sleep(4500);
  syncDelay = 0;
  check((await demo()).layers['Survey points'] === during, 'the point added during the sync was lost');
  await click('#btn-sync', 2500);
  const d = await demo();
  const dup = d.names.filter((n, i) => d.names.indexOf(n) !== i);
  check(d.edits === 0 && d.layers['Survey points'] === during && !dup.length, `after the second sync: edits ${d.edits}, points ${d.layers['Survey points']}/${during}, duplicates ${dup}`);
  await click('#d-cancel', 300);
});

await step('sync with a colleague: order kept, a lost answer doubles nothing, an open form is not lost', async () => {
  const name = encodeURIComponent((await demo()).key.replace(/^srv:/, ''));
  const latest = async () => (await fetch(`${SERVER}/api/projects/${name}`)).json() as Promise<{ version: number; project: any }>;
  const points = (project: any) => {
    const l = project.maps[0].layers.find((x: any) => x.name === 'Survey points');
    const col = (n: string) => l.dataset.fields.findIndex((x: any) => x.name === n);
    return { l, col, list: l.dataset.features.map((x: any) => ({ id: x.id as number, name: x.attrs[col('name')]?.Text as string })) as { id: number; name: string }[] };
  };
  const colleague = async (...names: string[]) => {
    const { version, project } = await latest();
    const { l, col } = points(project);
    for (const n of names) {
      const attrs = l.dataset.fields.map(() => 'Null');
      attrs[col('name')] = { Text: n };
      attrs[col('surveyor')] = { Text: 'Bruno' };
      l.dataset.features.push({ id: Math.max(...l.dataset.features.map((x: any) => x.id)) + 1, geometry: { Point: { x: 12.4966, y: 41.9029 } }, attrs });
    }
    const res = await fetch(`${SERVER}/api/projects/${name}/sync`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ base_version: version, project }) });
    check(res.ok, `colleague: ${await res.text()}`);
  };
  const add = async () => {
    await click('#d-gps', 500);
    await click('#d-add', 700);
    return (await demo()).names.at(-1)!;
  };
  const once = (list: { name: string }[], names: string[], what: string) => {
    for (const n of names) check(list.filter((x) => x.name === n).length === 1, `${what}: ${n} found ${list.filter((x) => x.name === n).length} times`);
  };
  await click('#btn-add', 700);
  // Un punto del collega, tre miei: prendono altri numeri, ma restano nell'ordine di misura.
  const mine = [await add(), await add(), await add()];
  await colleague('BR1');
  await click('#btn-sync', 2000);
  let server = points((await latest()).project).list;
  once(server, [...mine, 'BR1'], 'server');
  const order = [...server].sort((a, b) => a.id - b.id).map((x) => x.name).filter((n) => mine.includes(n));
  check(order.join() === mine.join(), `order ${order} instead of ${mine}`);
  // La risposta si perde e nessun numero cambia.
  const alone = await add();
  loseAnswer = true;
  await click('#btn-sync', 2000);
  check(!loseAnswer, 'the answer was not lost');
  await click('#btn-sync', 2000);
  check(/Synced|Updated|up to date/i.test(await toast()), `lost answer with nothing renumbered: ${await toast()}`);
  once(points((await latest()).project).list, [...mine, alone, 'BR1'], 'server');
  mine.push(alone);
  // La risposta si perde; il collega va avanti e io pure.
  const lost = await add();
  await colleague('BR2');
  loseAnswer = true;
  await click('#btn-sync', 2000);
  check(!loseAnswer && /offline|unreachable/i.test(await toast()), `lost answer: ${await toast()}`);
  await colleague('BR3');
  const later = await add();
  await click('#btn-sync', 2500);
  check(/Synced: version/.test(await toast()), `after the lost answer: ${await toast()}`);
  server = points((await latest()).project).list;
  once(server, [...mine, lost, later, 'BR1', 'BR2', 'BR3'], 'server');
  let d = await demo();
  check(d.edits === 0 && d.names.length === server.length, `phone ${d.names.length} points and ${d.edits} edits, server ${server.length}`);
  await click('#d-cancel', 300);
  // La scheda aperta mentre arriva la risposta scrive sul progetto giusto.
  await openTable('Structures');
  await colleague('BR4');
  syncDelay = 2000;
  await click('#btn-sync', 200);
  await click('#sheet [data-row]', 500);
  const field = await ev(() => [...document.querySelectorAll<HTMLElement>('#feature-form label')].find((l) => /notes|description/i.test(l.innerText))?.getAttribute('for') ?? null);
  check(field, `no text field in the form: ${await text('#feature-form')}`);
  await sleep(3000);
  syncDelay = 0;
  await setValue(`#${field}`, 'written during the sync');
  await ev(() => document.querySelector<HTMLFormElement>('#feature-form')!.requestSubmit());
  await sleep(700);
  d = await demo();
  check(d.names.includes('BR4') && d.edits === 1, `the answer did not arrive: edits ${d.edits}`);
  await click('#btn-sync', 2000);
  check(JSON.stringify((await latest()).project).includes('written during the sync'), 'what was written in the form is lost');
});

await step('LandXML: two surveyors with the same point names keep their own walls', async () => {
  const out = await ev(async () => {
    const { newProject } = await import('/src/newproject.ts' as string);
    const { projectLandXml } = await import('/src/export.ts' as string);
    const { fromVertices } = await import('/src/rgis.ts' as string);
    const project = newProject('Two walls', 'topo', [12.5, 42.0], 7792);
    const layer = (n: string) => project.maps[0].layers.find((l: any) => l.name === n);
    const add = (l: any, geometry: unknown, values: Record<string, unknown>) =>
      l.dataset.features.push({ id: l.dataset.features.length + 1, geometry, attrs: l.dataset.fields.map((f: any) => values[f.name] ?? 'Null') });
    for (const [who, x] of [['Anna', 12.5], ['Bruno', 12.501]] as const) {
      const at: [number, number][] = [[x, 42], [x, 42.0001]];
      at.forEach((p, i) => add(layer('Survey points'), fromVertices('Point', p.length ? [p] : []), { name: { Text: `P ${i + 1}` }, code: { Text: 'MU' }, surveyor: { Text: who }, elevation: { Float: 100 + i } }));
      add(layer('Linework'), fromVertices('Polyline', at), { code: { Text: 'MU' }, line: { Text: '1' }, points: { Text: 'P 1 P 2' }, closed: { Bool: false } });
    }
    return (await projectLandXml(project, 7792).text()) as string;
  });
  const starts = [...out.matchAll(/<Start pntRef="([^"]+)">([^<]+)</g)].map((m) => [m[1], m[2]]);
  check(starts.length === 2 && starts[0][0] === 'P 1' && starts[1][0] === 'P 1_2', `starts ${JSON.stringify(starts)}`);
  const east = starts.map((s) => Number(s[1].split(' ')[1]));
  check(Math.abs(east[1] - east[0] - 82.8) < 1, `walls ${(east[1] - east[0]).toFixed(1)} m apart instead of 83`);
  check(/PntList3D/.test(out), 'the elevations are gone');
});

await step('offset point: the compass gives an azimuth from the north of the map', async () => {
  await click('#btn-add', 700);
  await click('#d-offset', 600);
  check((await ev(() => document.querySelector<HTMLInputElement>('#of-az')!.value)) === '', 'an azimuth nobody measured');
  await setValue('#of-decl', '4', 'input');
  // Android: l'evento relativo (qui 200°) non dice dov'è il nord e non va usato; in piedi, a est.
  await ev(() => {
    const send = (type: string, alpha: number, absolute: boolean) =>
      window.dispatchEvent(new DeviceOrientationEvent(type, { alpha, beta: 90, gamma: 0, absolute }));
    (window as any).compassTimer = setInterval(() => {
      send('deviceorientationabsolute', 270, true);
      send('deviceorientation', 160, false);
    }, 50);
  });
  await sleep(200);
  await click('#of-compass', 400);
  const az = Number(await ev(() => document.querySelector<HTMLInputElement>('#of-az')!.value));
  // Est magnetico + 4° di declinazione, meno la convergenza (nel sito della prova −1,6°).
  check(Math.abs(az - 95.6) < 0.5, `azimuth ${az}`);
  check(/5°.*0\.44 m at 5 m/.test(await text('#of-note')), `note: ${await text('#of-note')}`);
  await ev(() => clearInterval((window as any).compassTimer));
  await setValue('#of-decl', '0', 'input');
});

await step('ruler tool: distance, area and Escape closes it', async () => {
  await click('#btn-layers');
  await click('#btn-ruler', 400);
  await click('#r-add', 150);
  await p.mouse.move(215, 450);
  await p.mouse.down();
  await p.mouse.move(265, 450, { steps: 4 });
  await p.mouse.up();
  await sleep(200);
  await click('#r-add', 150);
  await p.mouse.move(215, 450);
  await p.mouse.down();
  await p.mouse.move(215, 400, { steps: 4 });
  await p.mouse.up();
  await sleep(200);
  check(/Total .*Seg .*Area/.test(await text('#d-measure-info')), `ruler info: ${await text('#d-measure-info')}`);
  await p.keyboard.press('Escape');
  await sleep(250);
  check(await ev(() => document.querySelector<HTMLElement>('#drawbar')!.hidden), 'Escape did not close ruler');
});

await step('vertex editing & snapping on an existing line', async () => {
  await openTable('Walls');
  await click('#sheet [data-row]', 400);
  await click('#btn-geom', 500);
  check(/Vtx 1\/2/.test(await text('#drawbar')), `vertex bar: ${await text('#drawbar')}`);
  await p.mouse.move(215, 450);
  await p.mouse.down();
  await p.mouse.move(240, 430, { steps: 3 });
  await p.mouse.up();
  await sleep(200);
  await click('#v-ins', 200);
  check(/Vtx 2\/3/.test(await text('#drawbar')), `after insert: ${await text('#drawbar')}`);
  await click('#d-done', 600);
  check(/Geometry updated/.test(await toast()), `vertex save: ${await toast()}`);
});

await step('GPS tracks: import GPX, elevation SVG profile & follow route', async () => {
  const gpx = `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="RETROFIELD">
  <trk><name>Sentiero E2E</name><trkseg>
    <trkpt lat="41.9028" lon="12.4964"><ele>45</ele><time>2026-12-15T10:00:00Z</time></trkpt>
    <trkpt lat="41.9035" lon="12.4970"><ele>58</ele><time>2026-12-15T10:02:00Z</time></trkpt>
    <trkpt lat="41.9042" lon="12.4978"><ele>71</ele><time>2026-12-15T10:04:00Z</time></trkpt>
  </trkseg></trk>
</gpx>`;
  writeFileSync(join(tmp, 'route.gpx'), gpx);
  await click('#btn-layers');
  await click('#btn-tracks', 400);
  await (await p.$('#tr-import'))!.uploadFile(join(tmp, 'route.gpx'));
  await sleep(900);
  check(/Imported 1 track/.test(await toast()), `gpx import: ${await toast()}`);
  await click('[data-tr]', 400);
  check(await ev(() => !!document.querySelector('#sheet svg')), 'missing elevation profile SVG');
  await click('#td-follow', 400);
  check(await ev(() => !document.querySelector<HTMLElement>('#track-bar')!.hidden), 'track HUD bar not shown');
  await click('#tb-open', 400);
  await click('#tr-stop-follow', 300);
});

await step('COGO (polar & quality report) + Shapefile (.zip) export', async () => {
  await click('#btn-layers');
  await click('#btn-cogo', 400);
  check(/Horiz\. dist/.test(await text('#cg-out')), `cogo inv: ${await text('#cg-out')}`);
  await click('[data-ctab="polar"]', 250);
  await setValue('#cp-name', 'POL-E2E', 'input');
  await click('#cp-save', 700);
  check(/POL-E2E.*saved/.test(await toast()), `cogo polar: ${await toast()}`);
  await click('#btn-layers');
  await click('#btn-cogo', 400);
  await click('[data-ctab="quality"]', 250);
  check(/Observations/.test(await text('#cogo-body')), `cogo quality: ${await text('#cogo-body')}`);
  await closeAll();
  await click('#btn-projects', 600);
  await ev(() => document.querySelector<HTMLElement>('[data-gis="shp"]')!.click());
  await sleep(1000);
  check(/Shapefile \(\.zip\) downloaded/.test(await toast()), `shp export: ${await toast()}`);
});

await step('DTM / TIN, Contours generation, Section SVG, Volumes; no cadastral tools', async () => {
  await click('#btn-layers');
  await click('#btn-dtm', 500);
  check(/triangles/.test(await text('#dtm-body')), `tin stats: ${await text('#dtm-body')}`);
  await click('#dtm-gen', 900);
  check(/Generated \d+ contour lines/.test(await toast()), `contours: ${await toast()}`);
  check(((await demo()).layers['Contours'] ?? 0) > 0, 'Contours layer not saved');
  await click('#btn-layers');
  await click('#btn-dtm', 400);
  await click('[data-dtab="section"]', 250);
  check(await ev(() => !!document.querySelector('#sec-svg svg')), 'section SVG missing');
  await click('[data-dtab="volume"]', 250);
  check(/Cut \(Sterro\)/.test(await text('#vol-out')), `volumes: ${await text('#vol-out')}`);
  // Il catasto resta nascosto finché le origini non sono quelle vere (CATASTO_READY).
  check(await ev(() => !document.querySelector('[data-dtab="catasto"]')), 'the Catasto tab is visible');
});

await step('Khimaira Bridge: 3D Helmert georeferencing from markers.csv + poses.csv', async () => {
  await click('#btn-layers');
  await click('#btn-khimaira', 400);
  await click('[data-ktab="import"]', 250);
  await ev(() => {
    const mCsv = 'marker_id,label,tx,ty,tz\nM001,1,0.0,0.0,0.0\nM002,2,10.0,0.5,0.0\nM003,3,0.0,-0.2,-10.0\n';
    const inp = document.querySelector<HTMLInputElement>('#kh-f-markers')!;
    const dt = new DataTransfer();
    dt.items.add(new File([mCsv], 'markers.csv', { type: 'text/csv' }));
    inp.files = dt.files;
    inp.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await sleep(400);
  await ev(() => {
    const pCsv = 't_rel_s,tx,ty,tz\n1.0,0.0,0.0,0.0\n2.0,5.0,0.1,-2.0\n3.0,9.0,0.2,-4.0\n';
    const inp = document.querySelector<HTMLInputElement>('#kh-f-traj')!;
    const dt = new DataTransfer();
    dt.items.add(new File([pCsv], 'poses.csv', { type: 'text/csv' }));
    inp.files = dt.files;
    inp.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await sleep(400);
  check(/3D Helmert Georeference \(3 matched markers\)/i.test(await text('#kh-body')), `khimaira: ${await text('#kh-body')}`);
  await click('#kh-imp-map', 900);
  check(/Imported 3 Khimaira marker/.test(await toast()), `khimaira map: ${await toast()}`);
  const d = await demo();
  check(d.layers['Khimaira Markers'] === 3 && d.layers['Khimaira Paths'] === 1, `khimaira layers: ${JSON.stringify(d.layers)}`);
});

await step('photo 1-bit stamp + EXIF GPS + sketch text dialog + 360 viewer + server dashboard', async () => {
  await openTable('Structures');
  await click('#sheet [data-row]', 400);
  await ev(async () => {
    const c = document.createElement('canvas');
    c.width = 640;
    c.height = 480;
    const ctx = c.getContext('2d')!;
    ctx.fillStyle = '#cccccc';
    ctx.fillRect(0, 0, 640, 480);
    const blob: Blob = await new Promise((r) => c.toBlob((b) => r(b!), 'image/jpeg', 0.9));
    const inp = document.querySelector<HTMLInputElement>('[data-photo]')!;
    const dt = new DataTransfer();
    dt.items.add(new File([blob], 'field.jpg', { type: 'image/jpeg' }));
    inp.files = dt.files;
    inp.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await sleep(1000);
  check(await ev(() => !!document.querySelector('.photo-item img')), 'stamped photo thumbnail missing');
  // Apri l'editor Sketch 1-bit e verifica il dialogo di testo (non window.prompt!) sopra .sketch-modal
  await click('[data-p-sketch]', 500);
  check(await ev(() => !!document.querySelector('.sketch-modal')), 'sketch modal did not open');
  await click('.sketch-modal [data-tool="text"]', 150);
  await ev(() => {
    const cv = document.querySelector<HTMLCanvasElement>('#sk-canvas')!;
    const r = cv.getBoundingClientRect();
    cv.dispatchEvent(new PointerEvent('pointerdown', { clientX: r.left + 40, clientY: r.top + 40, bubbles: true }));
  });
  await sleep(250);
  check(await ev(() => !!document.querySelector('.dialog-scrim #dlg-input')), '1-bit text dialog did not appear over sketch');
  await ev(() => {
    document.querySelector<HTMLInputElement>('#dlg-input')!.value = 'US-101';
    document.querySelector<HTMLElement>('.dialog [data-ok]')!.click();
  });
  await sleep(250);
  await click('#sk-save', 700);
  check(/Sketch saved/.test(await toast()), `sketch save: ${await toast()}`);
  // Apri il viewer 360° WebGL e chiudilo
  await click('[data-p-pano]', 500);
  check(await ev(() => !!document.querySelector('.pano-modal #pv-canvas')), '360 WebGL viewer did not open');
  await click('#pv-close', 250);
  await ev(() => document.querySelector<HTMLFormElement>('#feature-form')!.requestSubmit());
  await sleep(700);
  // Sincronizza sul server e verifica dashboard, /files, /diff e /download
  await click('#btn-sync', 2500);
  const srvProjects = (await (await fetch(`${SERVER}/api/projects`)).json()) as { name: string; version: number }[];
  check(srvProjects.length === 1 && srvProjects[0].version >= 2, `server projects: ${JSON.stringify(srvProjects)}`);
  const pname = srvProjects[0].name;
  const dashHtml = await (await fetch(`${SERVER}/dashboard`)).text();
  check(/RETROFIELD SERVER/.test(dashHtml), 'dashboard HTML invalid');
  const srvFiles = (await (await fetch(`${SERVER}/api/projects/${encodeURIComponent(pname)}/files`)).json()) as { path: string; size: number }[];
  check(srvFiles.some((f) => f.path.startsWith('foto/')), `photo not uploaded to server: ${JSON.stringify(srvFiles)}`);
  const photoPath = srvFiles.find((f) => f.path.startsWith('foto/'))!.path;
  const photoRes = await fetch(`${SERVER}/api/projects/${encodeURIComponent(pname)}/files/${photoPath}`);
  check(photoRes.ok && (await photoRes.arrayBuffer()).byteLength > 500, 'uploaded photo fetch failed');
  const diffJson = (await (await fetch(`${SERVER}/api/projects/${encodeURIComponent(pname)}/diff/1/2`)).json()) as { from: number; to: number };
  check(diffJson.from === 1 && diffJson.to === 2, `diff endpoint failed: ${JSON.stringify(diffJson)}`);
  const dlRes = await fetch(`${SERVER}/api/projects/${encodeURIComponent(pname)}/download`);
  check(dlRes.ok && /"Contours"/.test(await dlRes.text()), 'download .rgis missing Contours');
});

await step('CRS: Gauss-Boaga 3004, custom PROJ4, recalculate E/N & Multi-CRS converter (MGRS/factors)', async () => {
  await click('#btn-layers');
  await click('#btn-crs', 500);
  check(await ev(() => !!document.querySelector('input[name=crs][value="3004"]')), 'Gauss-Boaga 3004 not in curated CRS');
  check(await ev(() => !!document.querySelector('input[name=crs][value="7794"]')), 'RDN2008 7794 not in curated CRS');
  // Aggiungi un CRS personalizzato PROJ4
  await ev(() => {
    document.querySelector<HTMLDetailsElement>('#crs-custom-box')!.open = true;
    document.querySelector<HTMLInputElement>('#cc-name')!.value = 'Local Site TM';
    document.querySelector<HTMLTextAreaElement>('#cc-proj')!.value =
      '+proj=tmerc +lat_0=42 +lon_0=12.5 +k=1 +x_0=1000 +y_0=2000 +ellps=GRS80 +units=m +no_defs';
  });
  await click('#cc-add', 500);
  check(/Custom CRS “Local Site TM” added/.test(await toast()), `custom crs: ${await toast()}`);
  // Passa a Gauss-Boaga Est (3004) con ricalcolo attributi E/N, poi torna a RDN2008 UTM 33N (7792)
  await click('input[name=crs][value="3004"]', 100);
  await click('#crs-save', 600);
  check(/Gauss-Boaga/.test(await toast()) && /recalculated/.test(await toast()), `gb save: ${await toast()}`);
  await click('#btn-layers');
  await click('#btn-crs', 500);
  await click('input[name=crs][value="7792"]', 100);
  await click('#crs-save', 600);
  // Apri il convertitore multi-CRS e testa input MGRS + fattori geodetici
  await click('#btn-layers');
  await click('#btn-crs-conv', 450);
  await setValue('#cc-kind', 'mgrs');
  await sleep(250);
  await setValue('#cc-mgrs', '33T TG 92280 41705', 'input');
  await sleep(250);
  const out = await ev(() => document.querySelector<HTMLElement>('#cc-out')?.innerText ?? '');
  check(/Gauss-Boaga/i.test(out) && /Convergence/i.test(out) && /Combined CSF/i.test(out) && /ITRF/.test(out), `converter: ${out.slice(0, 300)}`);
});

await step('map coordinate grid overlay (Metric CRS & WGS84)', async () => {
  await click('#btn-layers');
  await click('#btn-grid', 300);
  check(/Metric CRS/.test(await text('#btn-grid')), `grid 1: ${await text('#btn-grid')}`);
  await click('#btn-grid', 300);
  check(/WGS84/.test(await text('#btn-grid')), `grid 2: ${await text('#btn-grid')}`);
  await click('#btn-grid', 300);
  check(/Off/.test(await text('#btn-grid')), `grid 3: ${await text('#btn-grid')}`);
});

await step('GeoJSON import/export & 1-bit printable Survey Report (.html)', async () => {
  const gj = JSON.stringify({
    type: 'FeatureCollection',
    features: [
      { type: 'Feature', properties: { name: 'GJ-PT1', elevation: 88.2 }, geometry: { type: 'Point', coordinates: [12.497, 41.903] } },
      {
        type: 'Feature',
        properties: { code: 'BOUNDARY' },
        geometry: { type: 'Polygon', coordinates: [[[12.496, 41.902], [12.498, 41.902], [12.498, 41.904], [12.496, 41.902]]] },
      },
    ],
  });
  writeFileSync(join(tmp, 'site.geojson'), gj);
  await click('#btn-layers');
  await click('#btn-import-pts', 400);
  await (await p.$('#ip-file'))!.uploadFile(join(tmp, 'site.geojson'));
  await sleep(700);
  await click('#ip-go', 1200);
  check(/1 point imported, 1 line/.test(await toast()), `geojson import: ${await toast()}`);
  await click('#btn-projects', 600);
  for (const [kind, label] of [['geojson', 'GeoJSON'], ['report', 'Survey Report']]) {
    await ev((k: string) => document.querySelector<HTMLElement>(`[data-gis="${k}"]`)!.click(), kind);
    await sleep(900);
    check(new RegExp(`${label} downloaded`).test(await toast()), `${kind}: ${await toast()}`);
  }
});

await step('COGO 2.0: Trilateration, Subdivide batch, Bowditch Traverse & Area Polygon', async () => {
  await closeAll();
  await click('#btn-layers');
  await click('#btn-cogo', 450);
  // Trilateration (Dist-Dist)
  await click('[data-ctab="intersect"]', 250);
  await setValue('#ci-mode', 'dd');
  await sleep(250);
  check(/Baseline AB/.test(await text('#cd-out')), `trilateration: ${await text('#cd-out')}`);
  await setValue('#cd-name', 'TRI-E2E', 'input');
  await click('#cd-save-l', 700);
  check(/TRI-E2E.*saved/.test(await toast()), `tri save: ${await toast()}`);
  // Subdivide batch (4 equal parts -> 3 points)
  await click('#btn-layers');
  await click('#btn-cogo', 450);
  await click('[data-ctab="offset"]', 250);
  await setValue('#co-mode', 'subdiv');
  await sleep(250);
  check(/Generates 3 points/.test(await text('#csb-out')), `subdiv: ${await text('#csb-out')}`);
  await click('#csb-save', 700);
  check(/3 points saved/.test(await toast()), `subdiv save: ${await toast()}`);
  // Traverse Bowditch adjustment
  await click('#btn-layers');
  await click('#btn-cogo', 450);
  await click('[data-ctab="traverse"]', 250);
  check(/Total length.*80\.000 m/.test(await text('#ct-out')), `traverse: ${await text('#ct-out')}`);
  await click('#ct-save', 700);
  check(/3 points saved/.test(await toast()), `traverse save: ${await toast()}`);
  // Polygon Area & Centroid
  await click('#btn-layers');
  await click('#btn-cogo', 450);
  await click('[data-ctab="area"]', 250);
  check(/Area/.test(await text('#car-out')) && /Perimeter/.test(await text('#car-out')), `area: ${await text('#car-out')}`);
  await click('#car-save-p', 700);
  check(/Polygon “AREA-1” saved/.test(await toast()), `area save: ${await toast()}`);
});

await step('Point Manager 2.0 (chips, direct stakeout, Stakeout 2.0 radar/beep/nearest) & Bookmarks', async () => {
  await closeAll();
  await click('#btn-points', 500);
  check(await ev(() => !!document.querySelector('#pt-chips [data-ptchip]')), 'point manager filter chips missing');
  // Test direct stakeout button from Point Manager + Stakeout 2.0 controls
  await click('[data-ptstake]', 600);
  check(/Stake out:/.test(await text('#drawbar')), `direct stakeout: ${await text('#drawbar')}`);
  await click('#s-radar', 250);
  check(await ev(() => !!document.querySelector('.stake-bullseye') || /Waiting for a position/.test(document.querySelector('#stake-live')?.textContent ?? '')), 'bullseye toggle failed');
  await click('#s-beep', 200);
  check(/Beep ON/.test(await text('#s-beep')), `beep toggle: ${await text('#s-beep')}`);
  await click('#s-nearest', 400);
  check(/Nearest|All staked/.test(await toast()), `nearest: ${await toast()}`);
  await click('#s-exit', 250);
  // Test Map Bookmarks save & fly-to
  await click('#btn-layers', 400);
  await click('#btn-bm-add', 300);
  await ev(() => {
    document.querySelector<HTMLInputElement>('#dlg-input')!.value = 'Site Overview';
    document.querySelector<HTMLElement>('.dialog [data-ok]')!.click();
  });
  await sleep(600);
  check(/Bookmark “Site Overview” saved/.test(await toast()), `bookmark save: ${await toast()}`);
  const bmText = await ev(() => [...document.querySelectorAll<HTMLElement>('[data-bm]')].map((el) => el.textContent ?? '').join('|'));
  check(/Site Overview/.test(bmText), `saved bookmark not listed: ${bmText}`);
  await click('[data-bm]', 300);
  // Test Ruler 2.0: Snap toggle & Save as feature
  await click('#btn-layers', 400);
  await click('#btn-ruler', 300);
  check(await ev(() => !!document.querySelector('#r-snap.on')), 'ruler snap not active');
  await click('#r-add', 150);
  await p.mouse.move(215, 450);
  await p.mouse.down();
  await p.mouse.move(265, 450, { steps: 3 });
  await p.mouse.up();
  await click('#r-add', 200);
  await click('#r-save', 400);
  check(/Save measurement as/.test(await text('#sheet h2')), `ruler save sheet: ${await text('#sheet h2')}`);
  await closeAll();
});

await step('GNSS Skyplot, SNR chart, NMEA logger, Eccentric Offset & CAD Parallel Line', async () => {
  // Avvia ricevitore simulato -> verifica Skyplot SVG, SNR chart, NMEA terminal & Record .nmea
  await click('#btn-layers');
  await click('#btn-receiver', 400);
  await click('#gnss-sim', 500);
  await click('#gnss-sky', 400);
  check(await ev(() => !!document.querySelector('#sky-wrap svg')), 'skyplot SVG missing');
  check(/GNGGA/.test(await text('.nmea-term')), `nmea term: ${await text('.nmea-term')}`);
  await click('#nmea-rec', 1200);
  await click('#nmea-export', 600);
  check(/Exported \d+ NMEA lines/.test(await toast()), `nmea export: ${await toast()}`);
  await click('#nmea-rec', 200);
  await click('#sky-back', 400);
  await click('#gnss-sim', 400);
  await closeAll();

  // Cattura punto eccentrico (Azimuth + Dist) dal drawbar Survey
  await click('#btn-add', 600);
  await click('#d-offset', 400);
  check(/Eccentric \/ Offset Capture/.test(await text('#sheet h2')), 'offset sheet missing');
  await setValue('#of-az', '45', 'input');
  await setValue('#of-d', '6.5', 'input');
  await click('#of-save', 700);
  check(/Point .* saved/.test(await toast()), `offset capture: ${await toast()}`);
  await click('#d-cancel', 300);

  // CAD Tools su una polilinea (Design lines -> Parallel Offset Line + Reverse)
  await openTable('Design lines');
  await click('#sheet [data-row]', 400);
  check(/Planar length/i.test(await text('#sheet .coords')), `shape coords: ${await text('#sheet .coords')}`);
  await click('#btn-cad', 350);
  await setValue('#cad-off', '3.0', 'input');
  await click('#cad-do-off', 700);
  check(/Parallel line saved/.test(await toast()), `cad offset: ${await toast()}`);
});

await step('exchange CSV: points measured with another program keep their quality, and go out the same', async () => {
  const survey = () =>
    ev(async () => {
      const load = (u: string) => import(u);
      const { fromWgs84, projectCrs } = await load('/src/geodesy.ts');
      const S = await load('/src/ui/state.ts');
      const l = S.activeMap().layers.find((l: any) => l.name === 'Survey points');
      const crs = projectCrs(S.current.local);
      return {
        crs,
        even: l.dataset.features.every((f: any) => f.attrs.length === l.dataset.fields.length),
        lines: S.activeMap().layers.find((l: any) => l.name === 'Linework').dataset.features.length,
        points: l.dataset.features.map((f: any) => {
          const c = fromWgs84(crs, f.geometry.Point.x, f.geometry.Point.y);
          return { x: c.x, y: c.y, ...Object.fromEntries(l.dataset.fields.map((x: any, i: number) => [x.name, f.attrs[i] === 'Null' ? null : Object.values(f.attrs[i])[0]])) };
        }),
      };
    });
  const before = await survey();
  const taken = before.points[0].name;
  // Lo stesso posto in UTM/WGS84: il file dice il suo sistema, il progetto ne ha un altro.
  const header = 'name,easting,northing,elevation,code,description,gnss_sol,gnss_sh,gnss_sat,h_ell,time_utc,base,cov_ee,cov_en,cov_nn,epsg';
  const rows = [
    `${taken},291000.111,4641000.222,50.5,MU7,"muro, è alto",Fix,0.0085,19,98.6,2024-12-28T09:10:11.4Z,AQUI,0.000036,0.000012,0.000036,32633`,
    'XP2,291005.000,4641001.000,50.6,MU7,,fix,0.009,18,98.7,2024-12-28T09:11:11Z,AQUI,,,,32633',
    'XP3,291009.000,4641001.000,50.7,QT,,float,0.2,9,98.8,28/12/2024,AQUI,,,,32633',
  ];
  const open = async (name: string, lines: string[]) => {
    writeFileSync(join(tmp, name), [header, ...lines].join('\r\n'));
    await click('#btn-layers');
    await click('#btn-import-pts', 400);
    await (await p.$('#ip-file'))!.uploadFile(join(tmp, name));
    await sleep(600);
  };
  await open('mixed.csv', [rows[1], rows[2].replace(/32633$/, '7792')]);
  check(/different systems/.test(await text('#ip-info')) && (await ev(() => document.querySelector<HTMLButtonElement>('#ip-go')!.disabled)), `mixed systems accepted: ${await text('#ip-info')}`);
  await closeAll();

  // «#7» senza virgolette è un commento, ma ha le coordinate: si dice. Con le virgolette è un punto.
  await open('hash.csv', [rows[1].replace('XP2', '#7'), rows[1].replace('XP2', '"#8"')]);
  check(/^1 points/.test((await text('#ip-info')).trim()) && /1 line with coordinates \(first: line 2, #7\)/.test(await text('#ip-info')), `names like comments: ${await text('#ip-info')}`);
  check(/#8/.test(await text('#ip-preview')) && !/#7/.test(await text('#ip-preview')), `preview: ${await text('#ip-preview')}`);
  await closeAll();

  await open('xpad.csv', rows);
  const info = await text('#ip-info');
  check(/Coordinates in WGS 84|Coordinates in WGS84/.test(info) && /gnss_sh.*h_ell.*cov_nn/.test(info) && /time_utc is not like/.test(info), `info: ${info}`);
  check(await ev(() => document.querySelector<HTMLElement>('#ip-crs-field')!.hidden && document.querySelector<HTMLSelectElement>('#ip-target')!.value === 'survey'), 'the file says its system and quality, but the app still asks');
  await click('#ip-go', 600);
  check(await ev(() => !document.querySelector('[data-choice="overwrite"]')), 'a measured point can be overwritten from a file');
  await click('[data-choice="rename"]', 1200);
  check(/3 points imported/.test(await toast()), `import: ${await toast()}`);
  const after = await survey();
  const got = after.points.slice(-3);
  check(after.even && after.points.length === before.points.length + 3, `points ${before.points.length} → ${after.points.length}`);
  check(JSON.stringify(after.points.slice(0, -3).map((q: any) => [q.name, q.x, q.y])) === JSON.stringify(before.points.map((q: any) => [q.name, q.x, q.y])), 'points already measured have changed');
  const [a, , c] = got;
  check(a.name === `${taken}_2` && a.code === 'MU' && a.line === '7' && a.description === 'muro, è alto', `names and codes: ${JSON.stringify(a)}`);
  check(a.gnss_sol === 'fix' && a.gnss_sh === 0.0085 && a.gnss_sat === 19 && a.h_ell === 98.6 && a.time_utc === '2024-12-28T09:10:11.4Z' && a.base === 'AQUI' && a.cov_en === 0.000012 && a.date === '2024-12-28' && a.surveyor === 'xpad.csv', `quality: ${JSON.stringify(a)}`);
  check(c.time_utc === null && c.gnss_sol === 'float', `third point: ${JSON.stringify(c)}`);
  check(got.every((q: any) => Math.hypot(q.x - q.easting, q.y - q.northing) < 0.001), `coordinates: ${JSON.stringify(got)}`);
  check(after.lines === before.lines + 1, `the wall of the file: ${before.lines} → ${after.lines} lines`);

  // Un lavoro X-PAD senza geoide: solo la quota ellissoidica. Quella sul mare si calcola, ma a
  // richiesta; annullando non entra niente.
  const flat = (n: string) => `${n},291020.000,4641005.000,,,,fix,0.0164,12,98.7654,,9001,,,,32633`;
  await open('flat.csv', [flat('XP8'), flat('XP9')]);
  check(/2 points have no elevation above sea level/.test(await text('#ip-info')) && /compute the elevation from the geoid/.test(await text('#ip-info')), `info: ${await text('#ip-info')}`);
  await click('#ip-go', 600);
  check(/geoid .+: here, minus \d\d\.\d{3} m/.test(await text('.dialog')), `question: ${await text('.dialog')}`);
  await click('.dialog [data-cancel]', 600);
  check((await survey()).points.length === after.points.length, 'cancelled, but the points are in');
  await click('#ip-go', 600);
  await click('[data-choice="geoid"]', 1200);
  check(/2 points imported.*elevations from /.test(await toast()), `geoid: ${await toast()}`);
  const n = await ev(async () => {
    const load = (u: string) => import(u);
    const G = await load('/src/geodesy.ts');
    const ll = G.toWgs84(32633, 291020, 4641005);
    return G.geoidUndulation(ll.x, ll.y);
  });
  const sea = (await survey()).points.slice(-2);
  check(n > 40 && sea.every((q: any) => Math.abs(q.elevation - (98.7654 - n)) < 0.0006 && q.h_ell === 98.7654), `elevations: ${JSON.stringify(sea)}, N ${n}`);
  await open('flat.csv', [flat('XP10')]);
  await click('#ip-go', 600);
  await click('[data-choice="file"]', 1200);
  const kept = (await survey()).points.at(-1);
  check(kept.name === 'XP10' && kept.elevation === null && kept.h_ell === 98.7654, `kept as in the file: ${JSON.stringify(kept)}`);
  const all = await survey();

  // In uscita: stessi punti, stessa qualità, nel sistema del progetto.
  await click('#btn-projects', 800);
  await ev(() => document.querySelector<HTMLElement>('[data-gis="points"]')!.click());
  await sleep(1000);
  check(/Points CSV with quality downloaded/.test(await toast()), `export: ${await toast()}`);
  const out = await ev(async () => {
    const load = (u: string) => import(u);
    const S = await load('/src/ui/state.ts');
    const { projectCrs } = await load('/src/geodesy.ts');
    const file = (await load('/src/export.ts')).projectPointsCsv(S.current.local, projectCrs(S.current.local));
    const r = (await load('/src/pointsio.ts')).parsePoints(await file.text());
    return { name: file.name, epsg: r.epsg, n: r.points.length, last: r.points.slice(-6, -3) };
  });
  check(out.epsg === after.crs && out.n === all.points.length, `exported ${out.n} points in EPSG:${out.epsg}`);
  check(out.last[0].quality.cov_en === 0.000012 && out.last[0].quality.time_utc === a.time_utc && out.last[0].code === 'MU7' && Math.abs(out.last[0].e - a.easting) < 0.0011, `exported: ${JSON.stringify(out.last[0])}`);
  await closeAll();
});

await step('remove a project (hold to confirm)', async () => {
  await click('#btn-projects', 800);
  const key = (await projects()).find((x) => x.title === 'Second')!.key;
  await ev((k: string) => document.querySelector<HTMLElement>(`[data-remove="${k}"]`)!.click(), key);
  await sleep(300);
  await holdOk();
  await sleep(800);
  check(!(await projects()).some((x) => x.title === 'Second'), 'project not removed');
});

await step('log survives a crash and the crash is reported at the next start', async () => {
  await ev(() => {
    console.error('e2e test error before the crash');
    // La pagina «muore» mentre è in uso: dopo, niente più scritture dello stato (come in una
    // chiusura improvvisa, dove non arriva né pagehide né il passaggio in secondo piano).
    localStorage.setItem('rf.session', JSON.stringify({ state: 'foreground', at: Date.now() }));
    const set = Storage.prototype.setItem;
    Storage.prototype.setItem = function (k: string, v: string) {
      if (k !== 'rf.session') set.call(this, k, v);
    };
  });
  await sleep(300);
  await p.reload({ waitUntil: 'networkidle2' });
  await sleep(1500);
  await closeAll();
  await click('#btn-projects', 800);
  for (let i = 0; i < 5; i++) await click('#app-version', 120);
  await sleep(300);
  const panel = await ev(() => document.querySelector<HTMLElement>('#sheet')!.innerText);
  check(/ENDED UNEXPECTEDLY/.test(panel), 'the crash was not detected');
  check(/e2e test error before the crash/.test(await text('#dbg-prev')), 'the previous log is not there');
});

await step('error report sent with the sync (opt-in)', async () => {
  await click('#btn-projects', 800);
  await ev(() => {
    document.querySelector<HTMLDetailsElement>('details.settings')!.open = true;
    document.querySelector<HTMLInputElement>('#s-report')!.checked = true;
    document.querySelector<HTMLFormElement>('#settings-form')!.requestSubmit();
  });
  await sleep(800);
  await closeAll();
  await click('#btn-sync', 3000);
  const { readdirSync, readFileSync } = await import('node:fs');
  const root = join(tmp, 'server', 'projects');
  const reports = readdirSync(root).flatMap((pr) => {
    const dir = join(root, pr, 'files', 'reports');
    return existsSync(dir) ? readdirSync(dir).map((f) => join(dir, f)) : [];
  });
  if (reports.length !== 1) {
    await click('#btn-projects', 800);
    for (let i = 0; i < 5; i++) await click('#app-version', 120);
    await sleep(300);
  }
  check(reports.length === 1, `reports on the server: ${reports.length}; toast ${await toast()}; panel ${(await text('#sheet .kv')).slice(-160)}`);
  const body = readFileSync(reports[0], 'utf8');
  check(/Automatic error report/.test(body) && /ended unexpectedly/.test(body), 'report without the crash');
  check(!/lngLat|latitude|41\.90/.test(body), 'the report contains a position');
  // Le tile non scaricate (qui bloccate apposta) non riempiono il registro di errori.
  check(!/ERROR .*Failed to fetch/.test(body), 'missing map tiles logged as errors');
  // Nessun errore nuovo: la sincronizzazione dopo non manda altro.
  await click('#btn-sync', 2500);
  const again = readdirSync(root).flatMap((pr) => {
    const dir = join(root, pr, 'files', 'reports');
    return existsSync(dir) ? readdirSync(dir) : [];
  });
  check(again.length === 1, 'a second report without new errors');
});

// Ricevitore comandato dalla prova: cinque epoche al secondo, con i difetti a richiesta. Il progetto
// demo ha una localizzazione di 0,35 m a est e 0,20 m a nord.
type Rx = { on: boolean; solution: string; sh: number; age: number | null; jump: number; lat: number; lon: number };
const rx = (x: Partial<Rx>, wait = 700) => ev((x: Partial<Rx>) => void Object.assign((window as any).__rx, x), x).then(() => sleep(wait));
const lastPoint = (layer: string) =>
  ev(async (layer: string) => {
    const load = (u: string) => import(u);
    const S = await load('/src/ui/state.ts');
    const { fromWgs84 } = await load('/src/geodesy.ts');
    const l = S.activeMap().layers.find((l: any) => l.name === layer);
    const f = l.dataset.features.at(-1);
    const a = Object.fromEntries(l.dataset.fields.map((x: any, i: number) => [x.name, f.attrs[i] === 'Null' ? null : Object.values(f.attrs[i])[0]]));
    const g = f.geometry.Point ?? f.geometry.Line[0][0];
    const [here, raw] = [fromWgs84(7792, g.x, g.y), fromWgs84(7792, (window as any).__rx.lon, (window as any).__rx.lat)];
    // Quanto il punto salvato è spostato rispetto alla posizione cruda del ricevitore.
    return { n: l.dataset.features.length, id: f.id, layerId: l.id, a, shift: [here.x - raw.x, here.y - raw.y] as [number, number] };
  }, layer);
const localized = (s: [number, number]) => Math.abs(Math.hypot(...s) - 0.403) < 0.02 && s[0] < -0.3 && s[1] > 0.15;

await step('receiver: bad positions are refused, by every button', async () => {
  await ev(async () => {
    const load = (u: string) => import(u);
    const G = await load('/src/gnss.ts');
    const w = window as any;
    // Fra i punti d'appoggio, a un paio di metri da un punto del rilievo.
    const near = (await load('/src/ui/state.ts')).activeMap().layers.find((l: any) => l.name === 'Survey points').dataset.features[4].geometry.Point;
    w.__rx = { on: true, solution: 'float', sh: 0.64, age: 1, jump: 0, lat: near.y + 0.00002, lon: near.x + 0.00002 };
    let k = 0;
    w.__rxTimer = setInterval(() => {
      const r = w.__rx;
      if (!r.on) return;
      k++;
      G.injectFix({
        time: k / 5, lat: r.lat + (k % 5 === 0 ? r.jump : 0) / 111132, lon: r.lon, h_ell: 300, h_msl: 251.08, solution: r.solution, satellites: 18,
        hdop: 0.7, pdop: 1.4, sigma_lat: r.sh / Math.SQRT2, sigma_lon: r.sh / Math.SQRT2, sigma_alt: 0.012, age: r.age, station: 'E2E',
      });
    }, 200);
  });
  await click('#btn-layers');
  await click('#btn-receiver', 400);
  await setValue('#gnss-rule', 'detail');
  check(await ev(() => JSON.parse(localStorage.getItem('retrofield.gnss')!).rule === 'detail'), 'the rule is not remembered');
  await closeAll();
  await sleep(600);
  await click('#btn-add', 800);
  const n0 = (await lastPoint('Survey points')).n;
  const count = async () => (await lastPoint('Survey points')).n - n0;
  const info = () => text('#d-measure-info');

  // «To GPS» + «Here» in float non aggira la regola, e nemmeno in fix quando servono cinque epoche.
  await click('#d-gps', 300);
  await click('#d-add', 600);
  check(/Not saved: solution float/.test(await toast()) && !(await count()), `float: ${await toast()}`);
  await rx({ solution: 'fix', sh: 0.008 });
  await click('#d-gps', 300);
  await click('#d-add', 600);
  check(/Not saved: this rule averages 5 epochs/.test(await toast()) && !(await count()), `one epoch: ${await toast()}`);
  // Correzioni vecchie, epoche sparse: «Measure» aspetta e dice perché.
  await rx({ age: 600 });
  await click('#d-measure', 2000);
  check(/corrections 600 s old/.test(await info()) && !(await count()), `old corrections: ${await info()}`);
  await rx({ age: 1, jump: 1 }, 3000);
  check(/39\.8 cm apart/.test(await info()) && !(await count()), `scattered epochs: ${await info()}`);
  // Tornato tutto a posto il punto esce da solo, localizzato e con la sua qualità.
  await rx({ jump: 0 }, 3000);
  const good = await lastPoint('Survey points');
  check(good.n === n0 + 1, `good point not saved: ${await info()}`);
  check(localized(good.shift), `not localized: ${good.shift}`);
  check(good.a.gnss_sol === 'fix' && good.a.gnss_ep === 5 && good.a.gnss_age === 1 && good.a.gnss_spr === 0, `quality: ${JSON.stringify(good.a)}`);
  check(good.a.h_ell === 298 && good.a.base === 'E2E' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/.test(good.a.time_utc), `height, base, time: ${JSON.stringify(good.a)}`);

  // La mappa segue il GPS: «Here» senza «To GPS» è lo stesso una posizione del ricevitore.
  await click('#btn-gps', 700);
  await click('#d-add', 600);
  check(/Not saved: this rule averages 5 epochs/.test(await toast()) && (await count()) === 1, `follow: ${await toast()}`);
  await click('#btn-gps', 300);

  // «Offset» 5 m a est: parte dalla stazione localizzata e non dichiara la precisione del ricevitore.
  await rx({ solution: 'float' }, 400);
  await click('#d-offset', 400);
  check(/station position does not meet the rule/.test(await toast()), `offset in float: ${await toast()}`);
  await rx({ solution: 'fix' }, 400);
  await click('#d-offset', 400);
  await setValue('#of-az', '90', 'input');
  await setValue('#of-d', '5', 'input');
  await click('#of-save', 900);
  const off = await lastPoint('Survey points');
  check((await count()) === 2 && localized([off.shift[0] - 5, off.shift[1]]), `offset: ${off.shift}`);
  check(off.a.gnss_sol === 'offset' && off.a.gnss_sh == null, `offset quality: ${JSON.stringify(off.a)}`);

  // Il ricevitore tace: il GPS del telefono, acceso, non prende il suo posto.
  await rx({ on: false }, 6000);
  await p.setGeolocation({ latitude: 41.9031, longitude: 12.4964, accuracy: 3 });
  await sleep(800);
  check(/RECEIVER: no position/.test(await text('#gps-chip')), `chip: ${await text('#gps-chip')}`);
  await click('#d-gps', 500);
  check(/No position from the receiver/.test(await toast()), `silent: ${await toast()}`);
  check((await count()) === 2, 'a point was saved from the phone GPS');
  await rx({ on: true }, 700);
  await click('#d-cancel', 300);

  // Un vertice preso con «To GPS» è localizzato come i punti.
  await ev(async () => {
    const load = (u: string) => import(u);
    const [S, D] = [await load('/src/ui/state.ts'), await load('/src/ui/draw.ts')];
    D.startDraw(S.activeMap().layers.find((l: any) => l.name === 'Linework').id);
  });
  await click('#d-gps', 400);
  await click('#d-add', 300);
  check(/Not saved/.test(await toast()), `vertex: ${await toast()}`);
  await click('#d-measure', 1800);
  const v = await ev(async () => {
    const S = await ((u: string) => import(u))('/src/ui/state.ts');
    const c = document.querySelector('#d-measure-info')?.textContent;
    return { c, v: S.mode.vertices, snap: S.gpsSnap };
  });
  check(v.v.length === 1 && Math.hypot(v.v[0][0] - v.snap.centre[0], v.v[0][1] - v.snap.centre[1]) < 1e-8, `vertex and crosshair differ: ${JSON.stringify(v)}`);
  await click('#d-cancel', 300);
});

await step('stake out with the localization on: the point just measured is 0 cm away', async () => {
  await click('#btn-add', 800);
  await click('#d-measure', 1800);
  await click('#d-cancel', 300);
  const good = await lastPoint('Survey points');
  await ev(async (l: number, f: number) => (await ((u: string) => import(u))('/src/ui/stake.ts')).startStake(l, f), good.layerId, good.id);
  await sleep(700);
  const live = () => text('#stake-live');
  const dist = () => text('.stake-dist');
  check(/^0\.00\d m/.test(await dist()), `distance: ${await live()}`);
  check(await ev(() => !!document.querySelector('.stake-arrow.on')), 'on the point, but not marked as such');
  // In float sullo stesso posto non si è «sul punto», e «Store» aspetta.
  await rx({ solution: 'float', sh: 0.64 });
  check(/Not precise enough: solution float/.test(await live()) && !(await ev(() => !!document.querySelector('.stake-arrow.on'))), `float: ${await live()}`);
  await click('#s-store', 1500);
  check(/Waiting: solution float/.test(await text('#s-measure-info')), `store in float: ${await text('#s-measure-info')}`);
  await rx({ solution: 'fix', sh: 0.008 }, 2500);
  check(/Stored: 0\.\d cm from the target · fix ±0\.8 cm/.test(await toast()), `store: ${await toast()}`);
  const s = await lastPoint('Stakeout');
  check(localized(s.shift) && s.a.distance < 0.002 && s.a.gnss_sol === 'fix' && s.a.gnss_ep === 5, `stakeout record: ${JSON.stringify(s)}`);
  // Un punto d'appoggio già misurato resta nelle coordinate misurate: tornandoci sopra, zero.
  await ev(async () => {
    const load = (u: string) => import(u);
    const S = await load('/src/ui/state.ts');
    const l = S.activeMap().layers.find((l: any) => l.name === 'Control points');
    const f = l.dataset.features[0];
    Object.assign((window as any).__rx, { lon: f.geometry.Point.x, lat: f.geometry.Point.y });
    (await load('/src/ui/stake.ts')).startStake(l.id, f.id);
  });
  await sleep(900);
  check(/^0\.00\d m/.test(await dist()), `control point: ${await live()}`);
  await click('#s-exit', 300);
});

await step('disconnecting the receiver gives the measure back to the phone GPS', async () => {
  await ev(() => clearInterval((window as any).__rxTimer));
  await click('#btn-layers');
  await click('#btn-receiver', 400);
  // Nel browser non c'è collegamento vero da chiudere: lo fa il ricevitore simulato, acceso e spento.
  await click('#gnss-sim', 600);
  await click('#gnss-sim', 600);
  await closeAll();
  await p.setGeolocation({ latitude: 41.9029, longitude: 12.4965, accuracy: 4 });
  await sleep(1200);
  check(/^GPS ±4\.0 m/.test(await text('#gps-chip')), `chip: ${await text('#gps-chip')}`);
  await click('#btn-add', 800);
  await click('#d-gps', 500);
  await click('#d-add', 900);
  const d = await lastPoint('Survey points');
  check(d.a.gnss_sol === 'phone' && d.a.gnss_sh === 4 && d.a.gnss_ep == null, `phone point: ${JSON.stringify(d.a)}`);
  await click('#d-cancel', 300);
});

await step('external receiver through the phone (Apple accessory): antenna asked, pole taken off, real precision', async () => {
  // La posizione arriva come quella del GPS del telefono, ma è di un'antenna in cima alla palina.
  const cdp = await p.createCDPSession();
  const site = await ev(async () => {
    const load = (u: string) => import(u);
    const near = (await load('/src/ui/state.ts')).activeMap().layers.find((l: any) => l.name === 'Survey points').dataset.features[4].geometry.Point;
    const [lat, lon] = [near.y + 0.00002, near.x + 0.00002];
    (window as any).__rx = { lat, lon };
    return { lat, lon, n: (await load('/src/geodesy.ts')).geoidUndulation(lon, lat) as number };
  });
  const feed = { on: true, accuracy: 0.014, altitude: 300, altitudeAccuracy: 0.021, north: 0 };
  let k = 0;
  const timer = setInterval(() => {
    if (!feed.on) return;
    void cdp.send('Emulation.setGeolocationOverride', { latitude: site.lat + feed.north / 111132 + (k++ % 2) * 1e-9, longitude: site.lon, accuracy: feed.accuracy, altitude: feed.altitude, altitudeAccuracy: feed.altitudeAccuracy } as any).catch(() => undefined);
  }, 300);
  /// Quota sul mare attesa, nel sistema del progetto (localizzazione compresa).
  const expected = (hEll: number) => ev(async (lon: number, lat: number, h: number) => (await import('/src/ui/localization.ts' as string)).localizeMeasured(lon, lat, h)[2] as number, site.lon, site.lat, hEll - site.n);
  const dialog = () => text('.dialog-scrim');
  /// «To GPS» + «Here», e l'avviso che ne esce. Chrome dà un errore finto a ogni posizione simulata,
  /// e il suo avviso coprirebbe l'altro: il flusso si ferma un momento.
  const refusal = async () => {
    await sleep(800);
    feed.on = false;
    await sleep(300);
    await click('#d-gps', 300);
    await click('#d-add', 600);
    feed.on = true;
    return toast();
  };
  try {
    await click('#btn-layers');
    await click('#btn-receiver', 400);
    await setValue('#gnss-rule', 'finds');
    await closeAll();
    await click('#btn-gps', 900);
    check(/external receiver \(±1\.4 cm\)/.test(await dialog()), `no question about the antenna: ${await dialog()}`);
    await click('.dialog-scrim [data-cancel]', 500);
    check(/^EXTERNAL ±1\.4 cm$/.test(await text('#gps-chip')), `chip: ${await text('#gps-chip')}`);

    // Senza sapere dov'è l'antenna non si salva niente: si chiede di nuovo.
    await click('#btn-add', 800);
    const n0 = (await lastPoint('Survey points')).n;
    await click('#d-gps', 400);
    await click('#d-add', 500);
    check((await lastPoint('Survey points')).n === n0 && /antenna or of the ground/.test(await dialog()), 'a point was saved without knowing the antenna');
    await click('[data-choice="pole"]', 300);
    await setValue('#dlg-input', '1,8', 'input');
    await click('.dialog [data-ok]', 600);

    // Il mirino era già sulla posizione: vale con l'antenna appena detta.
    await click('#d-add', 900);
    const q = await lastPoint('Survey points');
    check(q.n === n0 + 1 && q.a.gnss_sol === 'external' && q.a.gnss_sh === 0.014 && q.a.gnss_sv === 0.021 && q.a.gnss_sat === null, `quality: ${JSON.stringify(q.a)}`);
    check(q.a.h_ell === 298.2 && /pole 1\.800/.test(q.a.gnss_ant) && Math.abs(q.a.elevation - (await expected(298.2))) < 0.0015, `the pole is not taken off: ${q.a.elevation}, h_ell ${q.a.h_ell}, expected ${await expected(298.2)}`);
    check(Math.abs(Date.parse(q.a.time_utc) - Date.now()) < 10_000, `time ${q.a.time_utc}`);
    // «Measure» passa dalla media come con un ricevitore.
    await click('#d-measure', 1200);
    const m = await lastPoint('Survey points');
    check(m.n === n0 + 2 && m.a.gnss_sol === 'external' && m.a.h_ell === 298.2, `measure: ${JSON.stringify(m.a)}`);
    // L'antenna del ricevitore esterno non diventa quella degli altri ricevitori.
    check(await ev(() => JSON.parse(localStorage.getItem('retrofield.gnss')!).antenna.pole !== 1.8), 'the antenna height was remembered for the other receivers');

    // Precisione persa: la regola la rifiuta. Regola che vuole il fix: non si può sapere, si rifiuta.
    feed.accuracy = 0.45;
    const poor = await refusal();
    check(/Not saved: σH 45\.0 cm/.test(poor) && (await lastPoint('Survey points')).n === n0 + 2, `45 cm: ${poor}`);
    feed.accuracy = 0.014;
    await click('#d-cancel', 300);
    await click('#btn-layers');
    await click('#btn-receiver', 400);
    check(/EXTERNAL: the phone does not say/.test(await text('#gnss-live')), `panel: ${await text('#gnss-live')}`);
    await setValue('#gnss-rule', 'detail');
    await closeAll();
    await click('#btn-add', 800);
    const unknown = await refusal();
    check(/does not say if the solution is fix/.test(unknown) && (await lastPoint('Survey points')).n === n0 + 2, `detail: ${unknown}`);
    await click('#d-cancel', 300);

    // Nella traccia va la quota a terra.
    await click('#btn-layers');
    await click('#btn-tracks', 400);
    await click('#tr-start', 400);
    for (let i = 0; i < 4; i++) {
      feed.north += 3;
      await sleep(700);
    }
    const eles = await ev(async () => ((await import('/src/ui/tracks.ts' as string)).savedTracksForGeotag() as any[]).find((t) => /live/.test(t.name))?.points.map((x: any) => x.ele) ?? []);
    await ev(async () => (await import('/src/ui/tracks.ts' as string)).stopTrackTools(true));
    check(eles.length >= 2 && eles.every((h: number) => Math.abs(h - (298.2 - site.n)) < 0.0015), `track elevations ${eles.join(', ')}, expected ${298.2 - site.n}`);
    await closeAll();

    // Staccato il ricevitore, il GPS del telefono non ne prende il posto da solo.
    feed.accuracy = 4;
    await sleep(6500);
    check(/^RECEIVER: no position/.test(await text('#gps-chip')), `after unplugging: ${await text('#gps-chip')}`);
    await click('#btn-layers');
    await click('#btn-receiver', 400);
    await click('#gnss-disconnect', 900);
    await closeAll();
    await sleep(500);
    check(/^GPS ±4\.0 m/.test(await text('#gps-chip')), `released: ${await text('#gps-chip')}`);
    feed.on = false;

    // Come lo manda iOS: lo dice l'accessorio, anche a 3 m; le quote sono due e devono tornare fra loro.
    const send = (x: object) => ev(async (x: any, lon: number, lat: number) => {
      const R = await import('/src/ui/receiver.ts' as string);
      const used = R.takeExternal({ lat, lon, accuracy: 0.02, altitude: 251.08, altitudeAccuracy: 0.03, ellipsoidal: null, timestamp: Date.now(), ...x }, true);
      return { used, h: R.gnss.fix && [R.gnss.fix.h_ell, R.gnss.fix.h_msl] };
    }, x, site.lon, site.lat);
    check((await send({ accuracy: 3 })).used, 'the accessory at 3 m was taken for the phone');
    await sleep(300);
    await click('[data-choice="ground"]', 300);
    const both = await send({ altitude: 300 - site.n, ellipsoidal: 300 });
    check(both.used && both.h![0] === 300, `iOS heights: ${JSON.stringify(both)}`);
    await sleep(20);
    check((await send({ altitude: 300 - site.n, ellipsoidal: 0 })).h![0] === null, 'an ellipsoidal height that does not agree with the geoid was used');
    // Un'auto (CarPlay) non è un ricevitore da rilievo: si dice una volta e resta il GPS di prima.
    await click('#btn-layers');
    await click('#btn-receiver', 400);
    await click('#gnss-disconnect', 500);
    await closeAll();
    await send({ accuracy: 5 });
    await sleep(300);
    await click('[data-choice="no"]', 300);
    check(!(await send({ accuracy: 5 })).used, 'the car is still taken for a receiver');
    // Con un ricevitore collegato all'app l'accessorio non conta.
    check(!(await ev(async () => {
      const R = await import('/src/ui/receiver.ts' as string);
      R.gnss.external.ignored = false;
      R.gnss.bridge = 'test';
      const used = R.takeExternal({ lat: 42, lon: 11, accuracy: 0.02, altitude: null, altitudeAccuracy: null, timestamp: Date.now() }, true);
      R.gnss.bridge = '';
      return used;
    })), 'the accessory took the place of the connected receiver');
  } finally {
    clearInterval(timer);
    await cdp.detach();
  }
});

await browser.close();
stopAll();
console.log(failed ? `\n${failed} step(s) failed (screenshots in ${tmp})` : '\nall steps passed');
process.exit(failed ? 1 : 0);
