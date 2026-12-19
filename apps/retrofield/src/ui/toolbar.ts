import { cameraToView, viewToCamera } from '../rgis';
import { TOPO } from '../newproject';
import { crsSystem, projectCrs } from '../geodesy';

import { showCogo } from './cogo';
import { showProjectCrs } from './coords';
import { showCrsConverter } from './crs_converter';
import { $, esc, icon } from './dom';
import { chooseLayerToAdd, startDraw } from './draw';
import { showDtm } from './dtm';
import { persist } from './form';
import { cycleGridMode, gridModeLabel } from './grid';
import { showImportPoints } from './importpoints';
import { showKhimairaBridge } from './khimaira';
import { layerByName, showGlobalSearch, showTable } from './links';
import { showLocalization, siteLocalization } from './localization';
import { map } from './map';
import { showOfflineMaps } from './offlinemaps';
import { profile } from './profile';
import { gnss, receiverActive, showReceiver } from './receiver';
import { startBugReport } from './report';
import { startRuler } from './ruler';
import { ask, closeSheet, openSheet, toast } from './sheet';
import { activeMap, basemap, current, isVisible, setState, visibility } from './state';
import { dipLayers, showStereonet } from './stereonet';
import { showStructure } from './structure';
import { showTracks, trackMenuBadge } from './tracks';
import { showGear360Geotag } from './pano360';
import { activeWmsCount, showWmsManager } from './wms';

// --- layer, sfondi, segnalibri ---------------------------------------------

$('#btn-layers').onclick = () => {
  if (!current) return toast('Open a project first');
  const m = activeMap();
  const tiles = (m.tiles ?? []).filter((t) => t.kind === 'raster' && t.url.includes('{z}'));
  const hasOsm = tiles.some((t) => t.url.includes('openstreetmap.org'));
  const bms = [
    ...tiles.map((t, i) => ({ i, name: t.name })),
    ...(hasOsm ? [] : [{ i: -1, name: 'OpenStreetMap' }]),
    { i: -2, name: 'No basemap' },
  ];
  const sheet = openSheet(`
    <div class="sheet-head"><h2>Layer</h2><button class="icon-btn" data-close>${icon('x')}</button></div>
    <ul class="list toggles">${m.layers
      .filter((l) => l.dataset.geometry_type !== 'None')
      .map((l) => `<li><label><input type="checkbox" data-vis="${l.id}" ${isVisible(l) ? 'checked' : ''}>
        <span>${esc(l.name)}</span><small>${l.dataset.features.length}</small></label></li>`)
      .join('')}</ul>
    <h3>Tables</h3>
    <ul class="list">${m.layers
      .filter((l) => l.dataset.geometry_type !== 'None')
      .map((l) => `<li><button data-table="${l.id}"><span>${esc(l.name)}</span><small>${l.dataset.features.length} records</small></button></li>`)
      .join('')}</ul>
    <button class="btn wide" id="btn-search">${icon('edit')} Search features</button>
    <button class="btn wide" id="btn-ruler">${icon('pin')} Measure distance / area</button>
    <button class="btn wide" id="btn-tracks">${icon('locate')} GPS Tracks &amp; GPX/KML${esc(trackMenuBadge())}</button>
    <button class="btn wide" id="btn-gear360">${icon('camera')} Gear 360° Geotag (SM-C200)</button>
    <button class="btn wide" id="btn-cogo">${icon('locate')} COGO &amp; Quality report</button>
    <button class="btn wide" id="btn-dtm">${icon('layers')} DTM, Contours, Volumes &amp; Catasto</button>
    <button class="btn wide" id="btn-khimaira">${icon('locate')} Khimaira Bridge (GCP / 3D)</button>
    <button class="btn wide" id="btn-structure">${icon('edit')} Edit layers and fields</button>
    <button class="btn wide" id="btn-receiver">${icon('locate')} GNSS receiver${receiverActive() ? ` · ${esc(gnss.fix!.solution.toUpperCase())}` : ''}</button>
    <button class="btn wide" id="btn-offline">${icon('layers')} Offline maps &amp; PMTiles/MBTiles</button>
    <button class="btn wide" id="btn-wms">${icon('layers')} WMS &amp; Custom overlays${activeWmsCount() ? ` · ${activeWmsCount()} on` : ''}</button>
    <button class="btn wide" id="btn-crs">${icon('locate')} CRS: ${esc(crsSystem(projectCrs(current.local) ?? 4326)?.short ?? 'WGS84')}</button>
    <button class="btn wide" id="btn-crs-conv">${icon('locate')} Coordinate converter &amp; geodetic factors</button>
    <button class="btn wide" id="btn-grid">${icon('layers')} Map grid: ${esc(gridModeLabel())}</button>
    <button class="btn wide" id="btn-report">${icon('camera')} Report a problem</button>
    <button class="btn wide" id="btn-localize">${icon('locate')} Localization${(() => { const L = siteLocalization(); return L ? ` · on, ${L.residuals.length} point${L.residuals.length > 1 ? 's' : ''}` : ''; })()}</button>
    <button class="btn wide" id="btn-import-pts">${icon('plus')} Import points (DXF, LandXML, GSI, Pregeo, SHP, GeoJSON, CSV)</button>
    ${dipLayers().length ? `<button class="btn wide" id="btn-stereo">${icon('locate')} Stereonet</button>` : ''}
    <h3>Basemap</h3>
    <ul class="list toggles">${bms
      .map((b) => `<li><label><input type="radio" name="bm" value="${b.i}" ${basemap === b.i ? 'checked' : ''}><span>${esc(b.name)}</span></label></li>`)
      .join('')}</ul>
    <h3>Bookmarks</h3>
    ${m.bookmarks?.length ? `<ul class="list">${m.bookmarks
      .map((b, i) => `<li class="bm-row"><button data-bm="${i}">${icon('pin')}<span>${esc(b.name)}</span></button><button class="icon-btn bm-del" data-bm-del="${i}" aria-label="Delete ${esc(b.name)}">${icon('trash')}</button></li>`)
      .join('')}</ul>` : '<p class="muted">No saved views yet.</p>'}
    <button class="btn wide" id="btn-bm-add">${icon('plus')} Save current map view as bookmark</button>`);
  sheet.querySelector<HTMLElement>('[data-close]')!.onclick = closeSheet;
  $('#btn-search', sheet).onclick = showGlobalSearch;
  $('#btn-ruler', sheet).onclick = () => {
    closeSheet();
    startRuler();
  };
  $('#btn-tracks', sheet).onclick = showTracks;
  $('#btn-gear360', sheet).onclick = showGear360Geotag;
  $('#btn-cogo', sheet).onclick = () => showCogo('inverse');
  $('#btn-dtm', sheet).onclick = () => showDtm('tin');
  $('#btn-khimaira', sheet).onclick = () => showKhimairaBridge('export');
  $('#btn-wms', sheet).onclick = showWmsManager;
  $('#btn-structure', sheet).onclick = showStructure;
  $('#btn-crs', sheet).onclick = showProjectCrs;
  $('#btn-crs-conv', sheet).onclick = () => showCrsConverter();
  $('#btn-grid', sheet).onclick = () => {
    const m = cycleGridMode();
    $('#btn-grid', sheet).innerHTML = `${icon('layers')} Map grid: ${esc(gridModeLabel(m))}`;
    toast(`Map grid: ${gridModeLabel(m)}`);
  };
  $('#btn-localize', sheet).onclick = showLocalization;
  $('#btn-import-pts', sheet).onclick = showImportPoints;
  sheet.querySelector<HTMLElement>('#btn-stereo')?.addEventListener('click', () => showStereonet());
  $('#btn-report', sheet).onclick = startBugReport;
  $('#btn-offline', sheet).onclick = showOfflineMaps;
  $('#btn-receiver', sheet).onclick = showReceiver;
  sheet.querySelectorAll<HTMLElement>('[data-table]').forEach((b) => {
    b.onclick = () => showTable(Number(b.dataset.table));
  });
  sheet.querySelectorAll<HTMLInputElement>('[data-vis]').forEach((cb) => {
    cb.onchange = () => {
      const id = Number(cb.dataset.vis);
      visibility.set(id, cb.checked);
      const vis = cb.checked ? 'visible' : 'none';
      for (const suffix of ['fill', 'line', 'pt', 'lbl', 'dip'])
        if (map.getLayer(`rf-l${id}-${suffix}`)) map.setLayoutProperty(`rf-l${id}-${suffix}`, 'visibility', vis);
    };
  });
  sheet.querySelectorAll<HTMLInputElement>('input[name=bm]').forEach((r) => {
    r.onchange = () => {
      setState({ basemap: Number(r.value) });
      for (const l of map.getStyle().layers)
        if (l.id.startsWith('rf-bm') || l.id === 'rf-osm')
          map.setLayoutProperty(l.id, 'visibility', l.id === (basemap === -1 ? 'rf-osm' : `rf-bm${basemap}`) ? 'visible' : 'none');
    };
  });
  sheet.querySelectorAll<HTMLElement>('[data-bm]').forEach((b) => {
    b.onclick = () => {
      map.flyTo(cameraToView(m.bookmarks![Number(b.dataset.bm)].camera));
      closeSheet();
    };
  });
  sheet.querySelectorAll<HTMLElement>('[data-bm-del]').forEach((b) => {
    b.onclick = async () => {
      const idx = Number(b.dataset.bmDel);
      const removed = m.bookmarks?.splice(idx, 1)[0];
      if (!removed) return;
      await persist();
      toast(`Bookmark “${removed.name}” removed`);
      $('#btn-layers').click();
    };
  });
  $('#btn-bm-add', sheet).onclick = async () => {
    const name = await ask('Bookmark name', { ok: 'Save', input: `View ${(m.bookmarks?.length ?? 0) + 1}` });
    if (!name || !name.trim()) return;
    const c = map.getCenter();
    if (!m.bookmarks) m.bookmarks = [];
    m.bookmarks.push({ name: name.trim(), camera: viewToCamera([c.lng, c.lat], map.getZoom()) });
    await persist();
    toast(`Bookmark “${name.trim()}” saved`);
    $('#btn-layers').click();
  };
};

$('#btn-add').onclick = () => {
  // Survey: «Measure» va diretto ai punti del rilievo (nessuna scelta del layer).
  const pts = profile() === 'survey' && current ? layerByName(TOPO.points) : undefined;
  if (pts) return startDraw(pts.id);
  chooseLayerToAdd();
};
$('#btn-points').onclick = () => {
  const pts = current ? layerByName(TOPO.points) : undefined;
  if (pts) showTable(pts.id);
};
