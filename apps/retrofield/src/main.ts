// Avvio dell'app. Gli import in quest'ordine caricano i moduli dell'interfaccia: ognuno
// collega i propri pulsanti; ui/dom crea per primo la struttura della pagina, ui/map la mappa.
import './ui/dom';
import './ui/state';
import './ui/sheet';
import './ui/map';
import './ui/touch';
import './ui/layers';
import './ui/form';
import './ui/receiver';
import './ui/links';
import './ui/survey';
import './ui/report';
import './ui/profile';
import './ui/localization';
import './ui/stake';
import './ui/draw';
import './ui/coords';
import './ui/gps';
import './ui/grid';
import './ui/toolbar';
import './ui/offlinemaps';
import './ui/projects';
import './ui/structure';
import './ui/sync';
import './ui/pointstable';
import './ui/volume';
import { initSecrets } from './secrets';
import { addWorldCatalog, loadCustomCrs, type WorldCatalog } from './geodesy';
import { loadUserGeoids } from './ui/geoids';
import { projects } from './store';

import { showDebug } from './ui/debug';
import { collectNativeLog } from './ui/nativelog';
import { logEvent } from './bugreport';
import { openProject, showProjects } from './ui/projects';
import { loadGnssSecrets } from './ui/receiver';

// --- avvio -----------------------------------------------------------------

(async () => {
  // Niente di quello che segue deve impedire all'app di aprirsi: un errore va nel registro e si
  // prosegue (il 4/11/2026 un errore qui lasciava l'app vuota su Android).
  try {
    // Chiusure improvvise del codice nativo della volta prima.
    await collectNativeLog();
    // Prima le credenziali (Keychain/Keystore): servono alla sincronizzazione e a NTRIP.
    await initSecrets();
    loadGnssSecrets();
  } catch (e) {
    logEvent('error', `startup: ${(e as Error)?.message ?? e}`);
  }
  // Il catalogo mondiale dei sistemi e i geoidi caricati: prima di aprire un progetto, che può
  // essere in un sistema del catalogo.
  try {
    // Vite ne fa un modulo JavaScript a parte (circa 140 kB compressi), caricato qui.
    const world = (await import('../../../crates/retrofield-geodesy/data/epsg.json')) as unknown as { default: WorldCatalog };
    addWorldCatalog(world.default);
  } catch (e) {
    logEvent('error', `world CRS catalogue: ${(e as Error)?.message ?? e}`);
  }
  try {
    loadCustomCrs();
    await loadUserGeoids();
  } catch (e) {
    logEvent('error', `geoids: ${(e as Error)?.message ?? e}`);
  }
  let last: string | null = null;
  try {
    last = localStorage.getItem('retrofield.last');
  } catch {
    /* niente progetto recente */
  }
  const p = last ? await projects.get(last).catch(() => undefined) : undefined;
  const debug = new URLSearchParams(location.search).has('debug');
  if (p) await openProject(p).catch((e) => logEvent('error', `opening the last project: ${(e as Error)?.message ?? e}`));
  // Con «?debug» si aspetta l'elenco dei progetti, che altrimenti coprirebbe il pannello.
  else if (debug) await showProjects();
  else showProjects();
  // Nel browser, «?debug» apre subito il pannello di debug (progetto demo, registro).
  if (debug) showDebug();
})();
