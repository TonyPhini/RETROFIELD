import { api, apiFor, loadSettings, type Conflict, type SyncResult } from '../api';
import { files, projects, type LocalProject } from '../store';

import { sendErrorReport } from './autoreport';
import { $, esc, icon } from './dom';
import { persist } from './form';
import { renderProject, updateHeader } from './layers';
import { clone, remoteKey, showProjects } from './projects';
import { ask, closeSheet, openSheet, toast } from './sheet';
import { activeMap, current, setState } from './state';

// --- sincronizzazione ------------------------------------------------------

let syncing = false;

/// Il progetto `key` com'è adesso: quello aperto, oppure (se intanto se n'è aperto un altro)
/// quello salvato sul dispositivo; undefined se nel frattempo è stato tolto.
async function nowOf(key: string): Promise<LocalProject | undefined> {
  return current?.key === key ? current : projects.get(key);
}

export async function sync() {
  const p = current;
  if (!p || syncing) return;
  if (!p.server) return publish();
  syncing = true;
  $('#btn-sync').classList.add('spinning');
  try {
    const client = apiFor(p.server.mode ?? 'server');
    const left = await uploadPhotos(client, p.server.name, p.key);
    // Le modifiche fatte mentre si aspetta la risposta non sono nel progetto inviato: il
    // risultato non va applicato sopra di loro (le cancellerebbe).
    const sentEdits = p.edits;
    const res = await client.sync(p.server.name, p.server.version, p.base, p.local);
    const now = await nowOf(p.key);
    if (!now) return;
    if (now.edits !== sentEdits) {
      // Il server ha già le modifiche inviate: alla prossima sincronizzazione si ritrovano
      // uguali da entrambe le parti e non fanno conflitto.
      toast('You made changes while syncing: tap sync again to send them too', 6000);
      return;
    }
    await applySync(now, res, left);
    // Segnalazione automatica degli errori, se attivata (insieme alla sync, mai da sola).
    await sendErrorReport(client, p.server.name);
  } catch (e) {
    toast((e as Error).message, 5000);
  } finally {
    syncing = false;
    $('#btn-sync').classList.remove('spinning');
  }
}

/// Invia le foto una alla volta: se una non passa (rete debole) si continua con le altre e
/// con le schede; restano da inviare alla prossima sincronizzazione. Restituisce quante restano.
async function uploadPhotos(client: ReturnType<typeof apiFor>, name: string, key: string): Promise<number> {
  const pending = await files.pending(key);
  let left = 0;
  for (const [i, f] of pending.entries()) {
    toast(`Sending photo ${i + 1} of ${pending.length}…`, 60000);
    try {
      await client.putFile(name, f.path, f.blob);
      await files.put({ ...f, uploaded: true });
    } catch {
      left++;
    }
  }
  return left;
}

async function applySync(p: LocalProject, res: SyncResult, photosLeft = 0) {
  const sent = p.edits;
  p.base = clone(res.project);
  p.local = res.project;
  p.server = { ...p.server!, version: res.version };
  p.edits = 0;
  // I conflitti restano salvati finché non li si archivia: il valore locale non va perso.
  p.conflicts = [...(p.conflicts ?? []), ...res.conflicts.map((c) => ({ ...c, version: res.version }))];
  await projects.put(p);
  // Intanto si è aperto un altro progetto: questo resta salvato, la mappa non cambia.
  if (p !== current) return toast(`“${p.title}” synced: version ${res.version}`);
  updateHeader();
  await renderProject(false);
  const photos = photosLeft ? ` · ${photosLeft === 1 ? '1 photo' : `${photosLeft} photos`} still to send` : '';
  if (res.conflicts.length) showConflicts();
  else toast(`${res.created_version ? `Synced: version ${res.version} (${sent === 1 ? '1 change sent' : `${sent} changes sent`})` : `Updated to version ${res.version}`}${photos}`, photos ? 6000 : 3200);
}

function describeValue(v: unknown): string {
  if (v == null) return '—';
  if (typeof v === 'object' && v && !Array.isArray(v)) {
    const vals = Object.values(v as object);
    if (vals.length === 1 && typeof vals[0] !== 'object') return String(vals[0]);
  }
  if (v === 'Null') return '—';
  const s = JSON.stringify(v);
  return s.length > 80 ? `${s.slice(0, 80)}…` : s;
}

/// `maps[0].layers[id=10].features[id=45].note` → `Strisciate 1935–36 · elemento 45 · note`.
function describePath(path: string): string {
  const m = path.match(/layers\[id=(\d+)\](?:\.features\[id=(\d+)\])?(?:\.(.+))?/);
  if (!m) return path;
  const layer = activeMap().layers.find((l) => l.id === Number(m[1]))?.name ?? `layer ${m[1]}`;
  return [layer, m[2] && `feature ${m[2]}`, m[3]].filter(Boolean).join(' · ');
}

export function showConflicts() {
  if (!current) return;
  const conflicts = current.conflicts ?? [];
  const what: Record<Conflict['kind'], string> = {
    both_edited: 'Also edited by someone else: the server value was kept',
    edited_locally_deleted_remotely: 'Deleted by someone else: your edit was kept',
    deleted_locally_edited_remotely: 'Edited by someone else: your deletion was not applied',
    layer_missing: 'The layer no longer exists on the server',
  };
  const sheet = openSheet(`
    <div class="sheet-head"><div><div class="eyebrow">${conflicts.length === 1 ? '1 conflict' : `${conflicts.length} conflicts`}</div><h2>To review</h2></div>
    <button class="icon-btn" data-close>${icon('x')}</button></div>
    <ul class="list conflicts">${conflicts
      .map((c) => `<li><b>${esc(describePath(c.path))}</b>
        <span>${esc(what[c.kind])}</span>
        <div class="vs"><div><small>Yours</small>${esc(describeValue(c.ours))}</div><div><small>Server · v${c.version}</small>${esc(describeValue(c.theirs))}</div></div></li>`)
      .join('')}</ul>
    <p class="muted">The server value is already in the project. If yours was right, enter it again in the feature form.</p>
    <button class="btn wide" id="btn-archive">${icon('check')} Reviewed, archive</button>`);
  sheet.querySelector<HTMLElement>('[data-close]')!.onclick = closeSheet;
  $('#btn-archive', sheet).onclick = async () => {
    if (!current) return;
    current.conflicts = [];
    await persist(false);
    closeSheet();
    toast('Conflicts archived');
  };
}

async function publish() {
  if (!current || syncing) return;
  syncing = true;
  try {
    await publishAs();
  } finally {
    syncing = false;
  }
}

async function publishAs() {
  const p = current;
  if (!p) return;
  const suggested = (p.key.startsWith('file:') ? p.key.slice(5).replace(/\.rgis$/, '') : p.title)
    .replace(/[^\p{L}\p{N}_. -]/gu, '_')
    .trim();
  const name = (await ask('Project name on the server', { ok: 'Publish', input: suggested }))?.trim();
  if (!name) return;
  try {
    const mode = loadSettings().mode;
    const sentEdits = p.edits;
    const sentLocal = clone(p.local);
    await api.create(name, sentLocal);
    const { version, project } = await api.latest(name);
    const old = p.key;
    const now = await nowOf(old);
    if (!now) return toast(`Published as “${name}”`);
    // Modifiche fatte durante la pubblicazione: restano da sincronizzare sopra la versione pubblicata.
    const changed = now.edits !== sentEdits;
    const next: LocalProject = {
      ...now,
      key: remoteKey(mode, name),
      server: { name, version, mode },
      base: clone(project),
      local: changed ? now.local : project,
      edits: changed ? Math.max(1, now.edits - sentEdits) : 0,
    };
    await projects.put(next);
    await projects.remove(old);
    await files.rekey(old, next.key);
    if (current?.key === old) setState({ current: next });
    // Il progetto da riaprire all'avvio ha cambiato chiave (`loc:…` → `srv:…`/`dav:…`).
    try {
      if (localStorage.getItem('retrofield.last') === old) localStorage.setItem('retrofield.last', next.key);
    } catch {
      /* non essenziale */
    }
    updateHeader();
    const left = await uploadPhotos(apiFor(mode), name, next.key);
    await sendErrorReport(apiFor(mode), name);
    toast(`Published as “${name}”${left ? ` · ${left === 1 ? '1 photo' : `${left} photos`} still to send: tap sync later` : ''}`, left ? 6000 : 3200);
  } catch (e) {
    toast((e as Error).message, 5000);
  }
}

$('#btn-sync').onclick = () => (current ? sync() : showProjects());
