// Geoidi caricati dall'utente (GTX o ISG): stanno nell'archivio del dispositivo, fuori dai
// progetti (non si sincronizzano), e valgono dove coprono il punto; altrove resta EGM2008.

import { geoidNameAt, loadedGeoids, setUserGeoids } from '../geodesy';
import { GeoidGrid } from '../geoid';
import { files } from '../store';
import { logEvent } from '../bugreport';

import { $, esc, icon } from './dom';
import { askConfirm, toast } from './sheet';

/// Chiave dei geoidi nell'archivio dei file (non è un progetto: niente sincronizzazione).
const STORE = '@geoids';

/// Il nome mostrato: il percorso è «<ora>-<nome del file>», per tenerli in ordine.
const shown = (path: string) => path.replace(/^\d+-/, '');

/// Rilegge i geoidi salvati sul dispositivo, il più recente per primo.
export async function loadUserGeoids() {
  const stored = (await files.of(STORE)).sort((a, b) => b.path.localeCompare(a.path));
  const grids: GeoidGrid[] = [];
  for (const f of stored) {
    try {
      grids.push(GeoidGrid.fromBytes(shown(f.path), await f.blob.arrayBuffer()));
    } catch (e) {
      logEvent('error', `geoid ${f.path}: ${(e as Error)?.message ?? e}`);
    }
  }
  setUserGeoids(grids);
}

/// La sezione «Geoid» del foglio del sistema di riferimento.
export function geoidSectionHtml(lon: number, lat: number): string {
  const grids = loadedGeoids();
  const used = geoidNameAt(lon, lat);
  return `<h3>Geoid</h3>
    <p class="muted">Orthometric heights = ellipsoidal heights − geoid. Here: <b>${esc(used ?? 'none (heights stay ellipsoidal)')}</b>.
    A loaded grid is used where it covers the point; elsewhere the built-in EGM2008 for Italy.</p>
    <ul class="list" id="geoid-list">${grids
      .map(
        (g, i) => `<li><span>${esc(g.name)}<br><small>${g.cols}×${g.rows} nodes · ${g.undulation(lon, lat) != null ? 'covers this place' : 'elsewhere'}</small></span>
        <button class="icon-btn" data-geoid-remove="${i}" aria-label="Remove ${esc(g.name)}">${icon('trash')}</button></li>`,
      )
      .join('')}</ul>
    <label class="btn wide">${icon('plus')} Load a geoid grid (GTX or ISG)…<input type="file" accept=".gtx,.isg,.txt,.gri,application/octet-stream,text/plain" hidden id="geoid-file"></label>
    <p class="muted"><small>Open formats: GTX (PROJ) and ISG (International Service for the Geoid, ISG 1.0 and 2.0). National models such as ITALGEO are distributed by their agencies.</small></p>`;
}

/// Collega i pulsanti della sezione; `refresh` ridisegna il foglio dopo una modifica.
export function bindGeoidSection(sheet: HTMLElement, refresh: () => void) {
  $<HTMLInputElement>('#geoid-file', sheet).onchange = async (ev) => {
    const input = ev.target as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;
    if (file.size > 200 * 1024 * 1024) return toast('This file is larger than 200 MB: crop the grid to your area first', 6000);
    try {
      const grid = GeoidGrid.fromBytes(file.name, await file.arrayBuffer());
      await files.put({ project: STORE, path: `${Date.now()}-${file.name}`, blob: file, uploaded: true });
      await loadUserGeoids();
      toast(`Geoid loaded: ${grid.name} (${grid.cols}×${grid.rows} nodes)`);
      refresh();
    } catch (e) {
      toast(`Not a geoid grid: ${(e as Error)?.message ?? e}`, 6000);
    }
  };
  sheet.querySelectorAll<HTMLElement>('[data-geoid-remove]').forEach((btn) => {
    btn.onclick = async () => {
      const grid = loadedGeoids()[Number(btn.dataset.geoidRemove)];
      if (!grid || !(await askConfirm(`Remove the geoid ${grid.name} from this device?`, 'Remove', true))) return;
      const stored = (await files.of(STORE)).find((f) => shown(f.path) === grid.name);
      if (stored) await files.remove(STORE, stored.path);
      await loadUserGeoids();
      refresh();
    };
  });
}
