import { api, describeTarget, inApp, loadSettings, saveSettings, type Mode as SyncMode } from '../api';
import { parseProject } from '../rgis';
import { PROFILES, type ProfileId } from '../newproject';
import { projectCrs } from '../geodesy';
import { outcomeText, projectCsv, projectDxf, projectGeoJson, projectGpkg, projectLandXml, projectPenzd, projectPointsCsv, projectReportHtml, shareFiles } from '../export';
import { exportProjectShapefileZip } from '../formats';
import { files, projects, type LocalProject } from '../store';

import { backupNow } from './backup';
import { $, esc, icon } from './dom';
import { renderProject, updateHeader } from './layers';
import { applyProfileUi, profile, setProfile } from './profile';
import { versionTapped } from './debug';
import { APP_VERSION, startBugReport } from './report';
import { askConfirm, closeSheet, openSheet, toast } from './sheet';
import { stopTool } from './stake';
import { activeMap, current, setState, visibility } from './state';
import { showNewProject } from './structure';
import { showConflicts, sync } from './sync';
import { stopTrackTools } from './tracks';
import { setVolumeMeasure } from './volume';

// --- progetti --------------------------------------------------------------

/// Misura, picchettamento o orientamento in corso finiscono: valevano per i layer del progetto
/// che si chiude (lo stesso id in un altro progetto è un altro layer).
function endTools(projectRemoved = false) {
  stopTool();
  setVolumeMeasure(false);
  stopTrackTools(projectRemoved);
}

export async function openProject(p: LocalProject) {
  // La copia di sicurezza del progetto che si lascia, se ha modifiche non ancora copiate.
  await backupNow();
  endTools();
  setState({ current: p });
  visibility.clear();
  const tiles = (activeMap().tiles ?? []).filter((t) => t.kind === 'raster' && t.url.includes('{z}'));
  const firstVisible = tiles.findIndex((t) => t.visible !== false);
  setState({ basemap: firstVisible >= 0 ? firstVisible : -1 });
  try {
    localStorage.setItem('retrofield.last', p.key);
  } catch {
    /* non essenziale */
  }
  await renderProject(true);
}

export function clone<T>(v: T): T {
  return structuredClone(v);
}

async function importFile(file: File) {
  const project = parseProject(await file.text());
  // Lo stesso file aperto di nuovo (magari aggiornato da un collega): le modifiche fatte qui
  // sulla copia precedente andrebbero perse.
  const existing = await projects.get(`file:${file.name}`);
  if (
    existing?.edits &&
    !(await askConfirm(`“${existing.title}” is already on this device with ${existing.edits === 1 ? '1 change' : `${existing.edits} changes`} not exported or synced. Replace it with this file?`, 'Replace', true))
  )
    return;
  const p: LocalProject = {
    key: `file:${file.name}`,
    title: project.name || file.name,
    base: clone(project),
    local: project,
    edits: 0,
    updated: Date.now(),
  };
  await projects.put(p);
  await openProject(p);
  closeSheet();
  toast(`Opened “${p.title}”`);
}

/// Chiave sul dispositivo di un progetto scaricato: `srv:` dal server, `dav:` da WebDAV.
export function remoteKey(mode: SyncMode, name: string): string {
  return `${mode === 'webdav' ? 'dav' : 'srv'}:${name}`;
}

async function download(name: string) {
  const mode = loadSettings().mode;
  const { version, project } = await api.latest(name);
  const existing = await projects.get(remoteKey(mode, name));
  if (existing?.edits && !(await askConfirm('This device has unsynced changes: sync instead of downloading. Overwrite anyway?', 'Overwrite', true)))
    return;
  const p: LocalProject = {
    key: remoteKey(mode, name),
    title: project.name || name,
    server: { name, version, mode },
    base: clone(project),
    local: project,
    edits: 0,
    updated: Date.now(),
  };
  await projects.put(p);
  await openProject(p);
  closeSheet();
  toast(`Downloaded “${p.title}”, version ${version}`);
}

async function exportRgis(p: LocalProject) {
  // Progetti creati sul telefono (`loc:<numero>`): il nome del file è il titolo.
  const base = p.server?.name ?? (p.key.startsWith('file:') ? p.key.slice(5).replace(/\.rgis$/, '') : p.title);
  const name = `${base.replace(/[^\p{L}\p{N}_. -]/gu, '_').trim() || 'project'}.rgis`;
  try {
    await shareFiles([new File([JSON.stringify(p.local)], name, { type: 'application/json' })]);
  } catch (e) {
    toast((e as Error).message, 7000);
  }
}

export async function showProjects() {
  const local = (await projects.all()).sort((a, b) => b.updated - a.updated);
  const photosToSend = new Map<string, number>();
  for (const p of local) photosToSend.set(p.key, await files.pendingCount(p.key).catch(() => 0));
  const s = loadSettings();
  const sheet = openSheet(
    `<div class="sheet-head"><h2>Projects</h2>${current ? `<button class="icon-btn" data-close>${icon('x')}</button>` : ''}</div>
    <div class="seg" role="radiogroup" aria-label="I work in">${(Object.keys(PROFILES) as ProfileId[])
      .map((id) => `<button type="button" role="radio" data-profile="${id}" aria-checked="${profile() === id}" class="${profile() === id ? 'on' : ''}">${esc(PROFILES[id].label)}</button>`)
      .join('')}</div>
    <h3>On this device</h3>
    ${local.length ? `<ul class="list cards">${local
      .map((p) => `<li class="${p.key === current?.key ? 'active' : ''}">
        <button data-open="${esc(p.key)}"><span>${esc(p.title)}</span><small>${
          p.edits ? (p.edits === 1 ? '1 change to sync' : `${p.edits} changes to sync`) : p.server ? `Synced · version ${p.server.version}` : 'Only on this device'
        }${photosToSend.get(p.key) ? ` · ${photosToSend.get(p.key) === 1 ? '1 photo' : `${photosToSend.get(p.key)} photos`} to send` : ''}${p.conflicts?.length ? ` · <b class="warn">${p.conflicts.length} to review</b>` : ''}</small></button>
        <div class="row-actions">${p.key === current?.key && p.conflicts?.length ? '<button class="link warn" data-conflicts>View conflicts</button>' : ''}
        <button class="link" data-export="${esc(p.key)}">Export .rgis</button>
        <button class="link" data-csv="${esc(p.key)}">Export CSV</button>
        <button class="link" data-gis="gpkg" data-key="${esc(p.key)}">GeoPackage (QGIS)</button>
        <button class="link" data-gis="shp" data-key="${esc(p.key)}">Shapefile (.zip)</button>
        <button class="link" data-gis="geojson" data-key="${esc(p.key)}">GeoJSON</button>
        <button class="link" data-gis="dxf" data-key="${esc(p.key)}">DXF (CAD)</button>
        <button class="link" data-gis="landxml" data-key="${esc(p.key)}">LandXML</button>
        <button class="link" data-gis="penzd" data-key="${esc(p.key)}">Points CSV (PENZD)</button>
        <button class="link" data-gis="points" data-key="${esc(p.key)}">Points CSV with quality</button>
        <button class="link" data-gis="report" data-key="${esc(p.key)}">Survey Report (HTML/PDF)</button>
        <button class="link danger" data-remove="${esc(p.key)}">Remove</button></div></li>`)
      .join('')}</ul>` : '<p class="muted">No projects yet. Download one from the server or open an .rgis file.</p>'}
    <button class="btn primary wide" id="btn-new-project">${icon('plus')} New project</button>
    <button class="btn wide" id="btn-report-p">${icon('camera')} Report a problem</button>
    <p class="muted" id="app-version">RETROFIELD ${esc(APP_VERSION)}</p>
    <label class="btn wide">Open an .rgis file…<input type="file" accept=".rgis,application/json" hidden id="file-input"></label>
    <h3>${esc(describeTarget(s))}</h3><div id="server-list" class="muted">Loading…</div>
    <details class="settings"><summary>Sync settings</summary>
      <form id="settings-form">
        ${inApp ? `<div class="field"><label for="s-mode">Sync with</label><select id="s-mode">
          <option value="server"${s.mode === 'server' ? ' selected' : ''}>RETROFIELD server</option>
          <option value="webdav"${s.mode === 'webdav' ? ' selected' : ''}>WebDAV / Nextcloud folder</option></select></div>` : ''}
        <div class="field"><label for="s-user">Your name<small>signs the versions</small></label><input id="s-user" value="${esc(s.user)}" autocomplete="name"></div>
        <div data-mode="server">
          <div class="field"><label for="s-server">Server address${inApp ? '' : '<small>empty = this one</small>'}</label><input id="s-server" placeholder="http://192.168.1.10:8787" value="${esc(s.server)}" autocapitalize="off" autocorrect="off"></div>
          <div class="field"><label for="s-token">Token</label><input id="s-token" type="password" value="${esc(s.token)}" autocomplete="off"></div>
        </div>
        <div data-mode="webdav">
          <div class="field"><label for="s-dav-url">Folder address</label><input id="s-dav-url" placeholder="https://cloud.example.org/remote.php/dav/files/user/RETROFIELD" value="${esc(s.webdavUrl)}" autocapitalize="off" autocorrect="off"></div>
          <div class="field"><label for="s-dav-user">User</label><input id="s-dav-user" value="${esc(s.webdavUser)}" autocapitalize="off" autocorrect="off"></div>
          <div class="field"><label for="s-dav-pass">Password<small>use an app password</small></label><input id="s-dav-pass" type="password" value="${esc(s.webdavPassword)}" autocomplete="off"></div>
        </div>
        <label class="check"><input type="checkbox" id="s-report"${s.reportErrors ? ' checked' : ''}> Send error reports with each sync</label>
        <p class="muted">Only when the app logged errors: the app log and device details go into the project's folder on your server or WebDAV (reports/), for whoever maintains the app. Never your position, never to other services.</p>
        <button class="btn primary" type="submit">Save</button>
      </form></details>`,
    true,
  );
  sheet.querySelector<HTMLElement>('[data-close]')?.addEventListener('click', closeSheet);
  $('#btn-new-project', sheet).onclick = showNewProject;
  sheet.querySelectorAll<HTMLElement>('[data-profile]').forEach((b) => {
    b.onclick = () => {
      setProfile(b.dataset.profile as ProfileId);
      applyProfileUi();
      sheet.querySelectorAll<HTMLElement>('[data-profile]').forEach((x) => {
        x.classList.toggle('on', x === b);
        x.setAttribute('aria-checked', String(x === b));
      });
      toast(`${PROFILES[profile()].label}: templates and tools for ${PROFILES[profile()].label.toLowerCase()} first`);
    };
  });
  document.getElementById('btn-report-p')?.addEventListener('click', startBugReport);
  // Cinque tocchi sulla versione: pannello di debug.
  document.getElementById('app-version')?.addEventListener('click', versionTapped);
  sheet.querySelectorAll<HTMLElement>('[data-open]').forEach((b) => {
    b.onclick = async () => {
      const p = await projects.get(b.dataset.open!);
      if (p) {
        await openProject(p);
        closeSheet();
      }
    };
  });
  sheet.querySelector<HTMLElement>('[data-conflicts]')?.addEventListener('click', showConflicts);
  sheet.querySelectorAll<HTMLElement>('[data-export]').forEach((b) => {
    b.onclick = async () => {
      const p = await projects.get(b.dataset.export!);
      if (p) exportRgis(p);
    };
  });
  // GeoPackage (tutti i layer, per QGIS) e DXF (punti, linee e poligoni in 3D, per il CAD),
  // nel sistema del progetto.
  sheet.querySelectorAll<HTMLElement>('[data-gis]').forEach((b) => {
    b.onclick = async () => {
      const p = await projects.get(b.dataset.key!);
      if (!p) return;
      const kind = b.dataset.gis as 'gpkg' | 'shp' | 'geojson' | 'dxf' | 'landxml' | 'penzd' | 'points' | 'report';
      const label = {
        gpkg: 'GeoPackage',
        shp: 'Shapefile (.zip)',
        geojson: 'GeoJSON',
        dxf: 'DXF',
        landxml: 'LandXML',
        penzd: 'Points CSV',
        points: 'Points CSV with quality',
        report: 'Survey Report',
      }[kind];
      try {
        toast(`Preparing the ${label}…`, 20000);
        const code = projectCrs(p.local);
        const notes: string[] = [];
        const safeName = (p.title.replace(/[^\p{L}\p{N}_. -]/gu, '_').trim() || 'retrofield') + '.shp.zip';
        const file =
          kind === 'dxf'
            ? projectDxf(p.local, code)
            : kind === 'landxml'
              ? projectLandXml(p.local, code)
              : kind === 'penzd'
                ? projectPenzd(p.local, code)
                : kind === 'points'
                  ? projectPointsCsv(p.local, code)
                  : kind === 'geojson'
                    ? projectGeoJson(p.local, code)
                    : kind === 'report'
                      ? projectReportHtml(p.local, code)
                      : kind === 'shp'
                        ? new File([exportProjectShapefileZip(p.local, code, notes).slice()], safeName, { type: 'application/zip' })
                        : await projectGpkg(p.local, code);
        const outcome = outcomeText(await shareFiles([file]), label);
        toast(notes.length ? `${outcome}. Not everything fits in a Shapefile: ${notes.join('; ')}. GeoPackage keeps it all.` : outcome, notes.length ? 12000 : undefined);
      } catch (e) {
        toast(typeof e === 'string' ? e : (e as Error).message, 7000);
      }
    };
  });
  sheet.querySelectorAll<HTMLElement>('[data-csv]').forEach((b) => {
    b.onclick = async () => {
      const p = await projects.get(b.dataset.csv!);
      if (!p) return;
      try {
        toast(outcomeText(await shareFiles([projectCsv(p.local, projectCrs(p.local))]), 'CSV (one file, all layers)'));
      } catch (e) {
        toast((e as Error).message, 7000);
      }
    };
  });
  sheet.querySelectorAll<HTMLElement>('[data-remove]').forEach((b) => {
    b.onclick = async () => {
      const p = await projects.get(b.dataset.remove!);
      if (!p) return;
      // Con il progetto se ne vanno anche le sue foto e scansioni salvate nell'app: quelle non
      // ancora inviate si perdono, e la conferma lo dice.
      const unsent = await files.pendingCount(p.key).catch(() => 0);
      const lost = [
        ...(p.edits ? [p.edits === 1 ? '1 unsynced change' : `${p.edits} unsynced changes`] : []),
        ...(unsent ? [unsent === 1 ? '1 photo not sent yet' : `${unsent} photos not sent yet`] : []),
      ];
      if (!(await askConfirm(lost.length ? `“${p.title}” has ${lost.join(' and ')} that will be lost. Remove it?` : `Remove “${p.title}” from this device?`, 'Remove', true)))
        return;
      await projects.remove(p.key);
      await files.removeAll(p.key).catch(() => 0);
      if (current?.key === p.key) {
        endTools(true);
        setState({ current: null });
        await renderProject(false);
        updateHeader();
      }
      showProjects();
    };
  });
  $<HTMLInputElement>('#file-input', sheet).onchange = (ev) => {
    const f = (ev.target as HTMLInputElement).files?.[0];
    if (f) importFile(f).catch((e) => toast(e.message));
  };
  const modeSelect = sheet.querySelector<HTMLSelectElement>('#s-mode');
  const showMode = () =>
    sheet.querySelectorAll<HTMLElement>('[data-mode]').forEach((el) => {
      el.hidden = el.dataset.mode !== (modeSelect?.value ?? 'server');
    });
  modeSelect?.addEventListener('change', showMode);
  showMode();
  $<HTMLFormElement>('#settings-form', sheet).onsubmit = (ev) => {
    ev.preventDefault();
    const value = (id: string) => $<HTMLInputElement>(id, sheet).value.trim();
    const webdavUrl = value('#s-dav-url');
    if (webdavUrl && !/^https?:\/\//.test(webdavUrl)) return toast('The WebDAV address must start with https://');
    saveSettings({
      mode: (modeSelect?.value as SyncMode | undefined) ?? 'server',
      server: value('#s-server'),
      user: value('#s-user'),
      token: value('#s-token'),
      webdavUrl,
      webdavUser: value('#s-dav-user'),
      webdavPassword: $<HTMLInputElement>('#s-dav-pass', sheet).value,
      reportErrors: $<HTMLInputElement>('#s-report', sheet).checked,
    });
    toast('Settings saved');
    showProjects();
  };

  const box = $('#server-list', sheet);
  try {
    const list = await api.list();
    box.className = '';
    box.innerHTML = list.length
      ? `<ul class="list cards">${list
          .map((sp) => {
            const mine = local.find((p) => p.key === remoteKey(s.mode, sp.name));
            return `<li><button data-dl="${esc(sp.name)}"><span>${esc(sp.title)}</span><small>version ${sp.version}${
              mine ? (mine.server!.version < sp.version ? ' · update available' : ' · already on this device') : ''
            }</small></button></li>`;
          })
          .join('')}</ul>`
      : '<p class="muted">No projects on the server.</p>';
    box.querySelectorAll<HTMLElement>('[data-dl]').forEach((b) => {
      b.onclick = async () => {
        const mine = local.find((p) => p.key === remoteKey(s.mode, b.dataset.dl!));
        try {
          if (mine) {
            await openProject(mine);
            closeSheet();
            await sync();
          } else await download(b.dataset.dl!);
        } catch (e) {
          toast((e as Error).message);
        }
      };
    });
  } catch (e) {
    box.textContent = (e as Error).message;
  }
}

$('#btn-projects').onclick = showProjects;
