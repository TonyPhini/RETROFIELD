// Interfaccia 1-bit del ponte RETROFIELD ↔ Khimaira Mobile / Legion:
// - Export GCP (gcp_khimaira.csv) e pose priors COLMAP (colmap_pose_priors.txt)
// - Import sessioni Khimaira (markers.csv + poses.csv / percorso_copertura.csv),
//   georeferenziazione automatica sui punti RTK di RETROFIELD ed export matrice 4×4 (khimaira_georef.json).

import { shareFiles } from '../export';
import { crsSystem, fromWgs84, projectCrs, toWgs84 } from '../geodesy';
import {
  exportColmapPosePriors,
  exportKhimairaGcpCsv,
  exportPhotoGeoIndexCsv,
  georeferenceKhimairaSession,
  parseKhimairaMarkersCsv,
  parseKhimairaTrajectoryCsv,
  type GcpPoint,
  type KhimairaGeorefResult,
  type KhimairaMarker,
  type KhimairaPose,
  type PhotoGeoIndexRow,
  type PosePriorStation,
} from '../khimaira';
import { addLayer as addProjectLayer, type LayerSpec } from '../newproject';
import { fromVertices, isPhotoField, nextFeatureId, type Attr, type Layer } from '../rgis';

import { $, esc, icon } from './dom';
import { persist } from './form';
import { renderProject } from './layers';
import { layerByName } from './links';
import { map } from './map';
import { closeSheet, openSheet, toast } from './sheet';
import { activeMap, current } from './state';
import { attrOf, setAttr } from './survey';

type KhTab = 'export' | 'import';

const KH_MARKERS_LAYER = 'Khimaira Markers';
const KH_PATHS_LAYER = 'Khimaira Paths';

const KH_MARKERS_SPEC: LayerSpec = {
  name: KH_MARKERS_LAYER,
  geometry: 'Point',
  fields: [
    { name: 'name', type: 'Text', alias: 'Marker' },
    { name: 'marker_id', type: 'Text', alias: 'ID' },
    { name: 'easting', type: 'Double', alias: 'Easting (m)' },
    { name: 'northing', type: 'Double', alias: 'Northing (m)' },
    { name: 'elevation', type: 'Double', alias: 'Elevation (m)' },
    { name: 'source', type: 'Text', alias: 'Session' },
  ],
};

const KH_PATHS_SPEC: LayerSpec = {
  name: KH_PATHS_LAYER,
  geometry: 'Polyline',
  fields: [
    { name: 'name', type: 'Text', alias: 'Session' },
    { name: 'rms_h_cm', type: 'Double', alias: 'RMS H (cm)' },
    { name: 'points', type: 'Integer', alias: 'Poses' },
  ],
};

function collectGcps(crs: number): GcpPoint[] {
  if (!current) return [];
  const out: GcpPoint[] = [];
  for (const l of activeMap().layers) {
    if (l.dataset.geometry_type !== 'Point') continue;
    for (const f of l.dataset.features) {
      const g = f.geometry as { Point?: { x: number; y: number } } | undefined;
      if (!g?.Point) continue;
      const eAttr = attrOf(l, f, 'easting');
      const nAttr = attrOf(l, f, 'northing');
      const p =
        typeof eAttr === 'number' && typeof nAttr === 'number'
          ? { x: eAttr, y: nAttr }
          : fromWgs84(crs, g.Point.x, g.Point.y);
      const num = (col: string) => {
        const v = attrOf(l, f, col);
        return typeof v === 'number' && Number.isFinite(v) ? v : null;
      };
      const str = (col: string) => {
        const v = attrOf(l, f, col);
        return v == null ? '' : String(v);
      };
      out.push({
        name: str('name') || str('code') || `P${f.id}`,
        code: str('code'),
        e: p.x,
        n: p.y,
        h: num('elevation'),
        lon: g.Point.x,
        lat: g.Point.y,
        sigmaH: num('gnss_sh'),
        sigmaV: num('gnss_sv'),
        solution: str('gnss_sol'),
      });
    }
  }
  return out;
}

function collectPhotoStations(crs: number): PosePriorStation[] {
  if (!current) return [];
  const out: PosePriorStation[] = [];
  for (const l of activeMap().layers) {
    if (l.dataset.geometry_type !== 'Point') continue;
    const photoFields = l.dataset.fields.filter(isPhotoField);
    if (!photoFields.length) continue;
    for (const f of l.dataset.features) {
      const g = f.geometry as { Point?: { x: number; y: number } } | undefined;
      if (!g?.Point) continue;
      const p = fromWgs84(crs, g.Point.x, g.Point.y);
      const hVal = attrOf(l, f, 'elevation');
      const h = typeof hVal === 'number' && Number.isFinite(hVal) ? hVal : null;
      for (const pf of photoFields) {
        const raw = attrOf(l, f, pf.name);
        if (typeof raw !== 'string' || !raw.trim()) continue;
        for (const path of raw.split(';').map((s) => s.trim()).filter(Boolean)) {
          const base = path.split('/').pop() || path;
          out.push({ imageName: base, e: p.x, n: p.y, h });
        }
      }
    }
  }
  return out;
}

function collectPhotoGeoRows(crs: number): PhotoGeoIndexRow[] {
  if (!current) return [];
  const out: PhotoGeoIndexRow[] = [];
  for (const l of activeMap().layers) {
    if (l.dataset.geometry_type !== 'Point') continue;
    const photoFields = l.dataset.fields.filter(isPhotoField);
    if (!photoFields.length) continue;
    for (const f of l.dataset.features) {
      const g = f.geometry as { Point?: { x: number; y: number } } | undefined;
      if (!g?.Point) continue;
      const p = fromWgs84(crs, g.Point.x, g.Point.y);
      const hVal = attrOf(l, f, 'elevation');
      const hdgVal = attrOf(l, f, 'heading');
      const feat = String(attrOf(l, f, 'name') ?? attrOf(l, f, 'code') ?? `#${f.id}`);
      for (const pf of photoFields) {
        const raw = attrOf(l, f, pf.name);
        if (typeof raw !== 'string' || !raw.trim()) continue;
        for (const path of raw.split(';').map((s) => s.trim()).filter(Boolean)) {
          out.push({
            imageName: path.split('/').pop() || path,
            layer: l.name,
            feature: feat,
            e: p.x,
            n: p.y,
            h: typeof hVal === 'number' && Number.isFinite(hVal) ? hVal : null,
            lon: g.Point.x,
            lat: g.Point.y,
            headingDeg: typeof hdgVal === 'number' && Number.isFinite(hdgVal) ? hdgVal : null,
          });
        }
      }
    }
  }
  return out;
}

export function showKhimairaBridge(initialTab: KhTab = 'export') {
  if (!current) return toast('Open a project first');
  const crs = projectCrs(current.local) ?? 7791;
  const crsInfo = crsSystem(crs);
  if (crsInfo?.geographic) {
    toast('Khimaira Bridge requires a projected metric CRS (Layers → CRS)', 5000);
    return;
  }
  let tab: KhTab = initialTab;
  let loadedMarkers: KhimairaMarker[] = [];
  let loadedTrajectory: KhimairaPose[] = [];
  let sessionLabel = 'Khimaira Session';
  let lastGeoref: KhimairaGeorefResult | null = null;

  const sheet = openSheet(
    `<div class="sheet-head"><div><div class="eyebrow">${esc(crsInfo?.short ?? `EPSG:${crs}`)}</div><h2>Khimaira Bridge</h2></div>
      <button class="icon-btn" data-close>${icon('x')}</button></div>
    <div class="seg">
      <button type="button" data-ktab="export">Export → Khimaira</button>
      <button type="button" data-ktab="import">Import ← Khimaira</button>
    </div>
    <div id="kh-body" style="margin-top:12px"></div>`,
    true,
  );
  sheet.querySelector<HTMLElement>('[data-close]')!.onclick = closeSheet;

  const render = () => {
    sheet.querySelectorAll<HTMLElement>('[data-ktab]').forEach((b) => b.classList.toggle('on', b.dataset.ktab === tab));
    const body = $('#kh-body', sheet);
    const gcps = collectGcps(crs);

    if (tab === 'export') {
      const stations = collectPhotoStations(crs);
      const placed = stations.filter((s) => s.h != null).length;
      const flat = stations.length - placed;
      const photoRows = collectPhotoGeoRows(crs);
      body.innerHTML = `
        <p class="muted">Export surveyed RTK/Control points and photo/360° stations from RETROFIELD for <b>Khimaira / Legion / COLMAP / Metashape</b>.</p>
        <dl class="kv">
          <dt>GCP points</dt><dd><b>${gcps.length}</b> in ${esc(crsInfo?.name ?? `EPSG:${crs}`)}</dd>
          <dt>Photo / 360° stations</dt><dd><b>${stations.length}</b> georeferenced images</dd>
        </dl>
        ${flat ? `<p class="warn">${flat === 1 ? '1 photo is on a point' : `${flat} photos are on points`} without elevation: left out of colmap_pose_priors.txt.</p>` : ''}
        <button class="btn primary wide" id="kh-exp-gcp" ${gcps.length ? '' : 'disabled'}>${icon('check')} Export gcp_khimaira.csv</button>
        <button class="btn wide" id="kh-exp-colmap" style="margin-top:8px" ${placed ? '' : 'disabled'}>${icon('locate')} Export colmap_pose_priors.txt</button>
        <button class="btn wide" id="kh-exp-photos" style="margin-top:8px" ${photoRows.length ? '' : 'disabled'}>${icon('camera')} Export photos_geotag.csv</button>`;
      $('#kh-exp-gcp', body).onclick = () => {
        const csv = exportKhimairaGcpCsv(gcps, crs);
        const safe = current!.title.replace(/[^\p{L}\p{N}_. -]/gu, '_').trim() || 'retrofield';
        void shareFiles([new File([csv], `${safe}_gcp_khimaira.csv`, { type: 'text/csv' })]);
      };
      $('#kh-exp-colmap', body).onclick = () => {
        const txt = exportColmapPosePriors(stations, crsInfo?.name ?? `EPSG:${crs}`);
        void shareFiles([new File([txt], 'colmap_pose_priors.txt', { type: 'text/plain' })]);
      };
      $('#kh-exp-photos', body).onclick = () => {
        const csv = exportPhotoGeoIndexCsv(photoRows, crs);
        const safe = current!.title.replace(/[^\p{L}\p{N}_. -]/gu, '_').trim() || 'retrofield';
        void shareFiles([new File([csv], `${safe}_photos_geotag.csv`, { type: 'text/csv' })]);
      };
    } else {
      lastGeoref = loadedMarkers.length ? georeferenceKhimairaSession(loadedMarkers, loadedTrajectory, gcps) : null;
      body.innerHTML = `
        <p class="muted">Import <code>markers.csv</code> (and optionally <code>poses.csv</code> or <code>percorso_copertura.csv</code>) from a <b>Khimaira Mobile</b> session (<code>K_*</code> or <code>X_*</code>). Matching marker labels are georeferenced automatically onto RETROFIELD RTK points.</p>
        <div class="photo-btns">
          <label class="btn primary">${icon('plus')} Load markers.csv<input type="file" accept=".csv,text/csv" hidden id="kh-f-markers"></label>
          <label class="btn">${icon('plus')} + poses / percorso CSV<input type="file" accept=".csv,text/csv" hidden id="kh-f-traj"></label>
        </div>
        <div id="kh-status" style="margin-top:10px">${
          !loadedMarkers.length
            ? '<p class="muted">No Khimaira markers.csv loaded yet.</p>'
            : !lastGeoref
              ? `<p class="warn">Loaded ${loadedMarkers.length} marker(s) (${esc(loadedMarkers.map((m) => m.label).slice(0, 5).join(', '))}), but none match a point name in this RETROFIELD project. Rename markers or survey them first.</p>`
              : `<div class="card">
                  <div class="eyebrow">3D Helmert Georeference (${lastGeoref.matched.length} matched markers)</div>
                  <dl class="kv">
                    <dt>Rotation</dt><dd>${lastGeoref.rotationDeg.toFixed(3)}°</dd>
                    <dt>RMS H / V</dt><dd><b>${(lastGeoref.rmsH * 100).toFixed(1)} cm</b> / ${lastGeoref.rmsV != null ? `${(lastGeoref.rmsV * 100).toFixed(1)} cm` : '—'}</dd>
                    <dt>Trajectory poses</dt><dd>${lastGeoref.trajectoryWorld.length}</dd>
                  </dl>
                  <div class="pt-wrap" style="margin-top:8px"><table class="pts"><thead><tr><th>Marker</th><th style="text-align:right">ΔE</th><th style="text-align:right">ΔN</th><th style="text-align:right">ΔH</th></tr></thead><tbody>${lastGeoref.matched
                    .map(
                      (m) => `<tr><td><b>${esc(m.marker.label)}</b></td><td class="num">${(m.de * 100).toFixed(1)} cm</td><td class="num">${(m.dn * 100).toFixed(1)} cm</td><td class="num">${m.dh != null ? `${(m.dh * 100).toFixed(1)} cm` : '—'}</td></tr>`,
                    )
                    .join('')}</tbody></table></div>
                </div>
                <div class="photo-btns" style="margin-top:10px">
                  <button class="btn primary" id="kh-imp-map">${icon('check')} Import into map</button>
                  <button class="btn" id="kh-exp-json">Export khimaira_georef.json</button>
                </div>`
        }</div>`;

      $<HTMLInputElement>('#kh-f-markers', body).onchange = async (ev) => {
        const f = (ev.target as HTMLInputElement).files?.[0];
        if (!f) return;
        sessionLabel = f.name.replace(/\.csv$/i, '');
        loadedMarkers = parseKhimairaMarkersCsv(await f.text());
        render();
      };
      $<HTMLInputElement>('#kh-f-traj', body).onchange = async (ev) => {
        const f = (ev.target as HTMLInputElement).files?.[0];
        if (!f) return;
        loadedTrajectory = parseKhimairaTrajectoryCsv(await f.text());
        render();
      };
      body.querySelector<HTMLElement>('#kh-exp-json')?.addEventListener('click', () => {
        if (!lastGeoref) return;
        const payload = {
          generator: 'RETROFIELD',
          epsg: crs,
          crs_name: crsInfo?.name ?? `EPSG:${crs}`,
          session: sessionLabel,
          rotation_deg: lastGeoref.rotationDeg,
          rms_h_m: lastGeoref.rmsH,
          rms_v_m: lastGeoref.rmsV,
          arkit_to_project_matrix4x4: lastGeoref.matrix4x4,
          matched_markers: lastGeoref.matched.map((m) => ({
            id: m.marker.id,
            label: m.marker.label,
            gcp_e: m.gcp.e,
            gcp_n: m.gcp.n,
            gcp_h: m.gcp.h,
            res_e_m: m.de,
            res_n_m: m.dn,
            res_h_m: m.dh,
          })),
        };
        void shareFiles([new File([JSON.stringify(payload, null, 2) + '\n'], 'khimaira_georef.json', { type: 'application/json' })]);
      });
      body.querySelector<HTMLElement>('#kh-imp-map')?.addEventListener('click', async () => {
        if (!lastGeoref || !current) return;
        const c = map.getCenter();
        const mLayer: Layer = layerByName(KH_MARKERS_LAYER) ?? addProjectLayer(activeMap(), KH_MARKERS_SPEC, [c.lng, c.lat]);
        const xs: number[] = [];
        const ys: number[] = [];
        for (const mw of lastGeoref.markersWorld) {
          const ll = toWgs84(crs, mw.e, mw.n);
          xs.push(ll.x);
          ys.push(ll.y);
          const attrs: Attr[] = mLayer.dataset.fields.map(() => 'Null' as Attr);
          setAttr(mLayer, attrs, 'name', mw.marker.label);
          setAttr(mLayer, attrs, 'marker_id', mw.marker.id);
          setAttr(mLayer, attrs, 'easting', Math.round(mw.e * 1000) / 1000);
          setAttr(mLayer, attrs, 'northing', Math.round(mw.n * 1000) / 1000);
          setAttr(mLayer, attrs, 'elevation', Math.round(mw.h * 1000) / 1000);
          setAttr(mLayer, attrs, 'source', sessionLabel);
          mLayer.dataset.features.push({
            id: nextFeatureId(mLayer),
            geometry: { Point: { x: ll.x, y: ll.y } },
            attrs,
          });
        }
        if (lastGeoref.trajectoryWorld.length >= 2) {
          const pLayer: Layer = layerByName(KH_PATHS_LAYER) ?? addProjectLayer(activeMap(), KH_PATHS_SPEC, [c.lng, c.lat]);
          const coords = lastGeoref.trajectoryWorld.map((p) => {
            const ll = toWgs84(crs, p.e, p.n);
            xs.push(ll.x);
            ys.push(ll.y);
            return [ll.x, ll.y] as [number, number];
          });
          const attrs: Attr[] = pLayer.dataset.fields.map(() => 'Null' as Attr);
          setAttr(pLayer, attrs, 'name', sessionLabel);
          setAttr(pLayer, attrs, 'rms_h_cm', Math.round(lastGeoref.rmsH * 1000) / 10);
          setAttr(pLayer, attrs, 'points', coords.length);
          pLayer.dataset.features.push({
            id: nextFeatureId(pLayer),
            geometry: fromVertices('Polyline', coords),
            attrs,
          });
        }
        await persist();
        await renderProject(false);
        if (xs.length) {
          map.fitBounds([[Math.min(...xs), Math.min(...ys)], [Math.max(...xs), Math.max(...ys)]], { padding: 50, maxZoom: 19, duration: 0 });
        }
        closeSheet();
        toast(`Imported ${lastGeoref.markersWorld.length} Khimaira marker(s) (RMS H ${(lastGeoref.rmsH * 100).toFixed(1)} cm)`, 6000);
      });
    }
  };

  sheet.querySelectorAll<HTMLElement>('[data-ktab]').forEach((b) => {
    b.onclick = () => {
      tab = b.dataset.ktab as KhTab;
      render();
    };
  });
  render();
}
