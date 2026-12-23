// Interfaccia 1-bit Topografia 2.0:
// - TIN / DTM (triangolazione Delaunay) + generazione Curve di livello (layer .rgis «Contours»)
// - Sezione topografica su TIN con grafico SVG 1-bit ed export SVG/CSV
// - Calcolo esatto Volumi Sterro / Riporto (verso piano di quota o tra due superfici)
// - Catasto Italia: proiezione Cassini-Soldner (31 origini) ed export/import Libretto Pregeo (.dat)

import {
  CATASTO_ORIGINS,
  CATASTO_READY,
  cassiniToWgs84,
  exportPregeoDat,
  nearestCatastoOrigin,
  parsePregeoDat,
  wgs84ToCassini,
  type PregeoPoint,
} from '../catasto';
import {
  computeSection,
  computeVolumeBetweenTins,
  computeVolumeToPlane,
  generateContours,
  sectionProfileSvg,
  triangulateTin,
  type TinMesh,
  type TinPoint,
} from '../dtm';
import { shareFiles } from '../export';
import { crsSystem, fromWgs84, projectCrs, toWgs84 } from '../geodesy';
import { addLayer as addProjectLayer, DESIGN_LAYER, TOPO, type LayerSpec } from '../newproject';
import { fromVertices, nextFeatureId, type Attr, type Layer } from '../rgis';

import { $, esc, icon } from './dom';
import { persist } from './form';
import { renderProject } from './layers';
import { layerByName } from './links';
import { map } from './map';
import { closeSheet, openSheet, toast } from './sheet';
import { activeMap, current } from './state';
import { attrOf, setAttr } from './survey';

type DtmTab = 'tin' | 'section' | 'volume' | 'catasto';

const CONTOURS_LAYER = 'Contours';
const CONTOURS_SPEC: LayerSpec = {
  name: CONTOURS_LAYER,
  geometry: 'Polyline',
  fields: [
    { name: 'elevation', type: 'Double', alias: 'Elevation (m)' },
    { name: 'index', type: 'Boolean', alias: 'Index contour' },
    { name: 'source', type: 'Text', alias: 'Source' },
  ],
};

function collectElevatedPoints(crs: number, layerFilter?: string): TinPoint[] {
  if (!current) return [];
  const out: TinPoint[] = [];
  for (const l of activeMap().layers) {
    if (l.dataset.geometry_type !== 'Point') continue;
    if (layerFilter && l.name !== layerFilter) continue;
    for (const f of l.dataset.features) {
      const hVal = attrOf(l, f, 'elevation');
      if (typeof hVal !== 'number' || !Number.isFinite(hVal)) continue;
      const g = f.geometry as { Point?: { x: number; y: number } } | undefined;
      if (!g?.Point) continue;
      const eAttr = attrOf(l, f, 'easting');
      const nAttr = attrOf(l, f, 'northing');
      let e: number;
      let n: number;
      if (typeof eAttr === 'number' && typeof nAttr === 'number') {
        e = eAttr;
        n = nAttr;
      } else {
        const p = fromWgs84(crs, g.Point.x, g.Point.y);
        e = p.x;
        n = p.y;
      }
      out.push({
        e,
        n,
        h: hVal,
        name: String(attrOf(l, f, 'name') ?? attrOf(l, f, 'code') ?? `${l.name}#${f.id}`),
      });
    }
  }
  return out;
}

function collectPregeoPoints(crs: number): PregeoPoint[] {
  if (!current) return [];
  const out: PregeoPoint[] = [];
  for (const l of activeMap().layers) {
    if (l.dataset.geometry_type !== 'Point') continue;
    for (const f of l.dataset.features) {
      const g = f.geometry as { Point?: { x: number; y: number } } | undefined;
      if (!g?.Point) continue;
      const p = fromWgs84(crs, g.Point.x, g.Point.y);
      const hVal = attrOf(l, f, 'elevation');
      out.push({
        name: String(attrOf(l, f, 'name') ?? attrOf(l, f, 'code') ?? `P${f.id}`),
        lon: g.Point.x,
        lat: g.Point.y,
        h: typeof hVal === 'number' && Number.isFinite(hVal) ? hVal : 0,
        e: p.x,
        n: p.y,
        code: String(attrOf(l, f, 'code') ?? ''),
      });
    }
  }
  return out;
}

export function showDtm(initialTab: DtmTab = 'tin') {
  if (!current) return toast('Open a project first');
  const crs = projectCrs(current.local) ?? 7791;
  const crsInfo = crsSystem(crs);
  let tab: DtmTab = initialTab;
  let sourceFilter = '';
  let cachedTin: TinMesh | null = null;

  const pointLayers = activeMap().layers.filter((l) => l.dataset.geometry_type === 'Point');

  const buildCurrentTin = (): { tin: TinMesh | null; error?: string } => {
    if (crsInfo?.geographic) return { tin: null, error: 'DTM requires a projected metric CRS (Layers → CRS).' };
    const pts = collectElevatedPoints(crs, sourceFilter || undefined);
    if (pts.length < 3) return { tin: null, error: `Found ${pts.length} point(s) with elevation (need at least 3).` };
    try {
      cachedTin = triangulateTin(pts);
      return { tin: cachedTin };
    } catch (e) {
      return { tin: null, error: (e as Error).message };
    }
  };

  const sheet = openSheet(
    `<div class="sheet-head"><div><div class="eyebrow">${esc(crsInfo?.short ?? `EPSG:${crs}`)}</div><h2>DTM &amp; Volumes</h2></div>
      <button class="icon-btn" data-close>${icon('x')}</button></div>
    <div class="seg" id="dtm-tabs">
      <button type="button" data-dtab="tin">TIN/Iso</button>
      <button type="button" data-dtab="section">Section</button>
      <button type="button" data-dtab="volume">Volumes</button>
      ${CATASTO_READY ? '<button type="button" data-dtab="catasto">Catasto</button>' : ''}
    </div>
    <div id="dtm-body" style="margin-top:12px"></div>`,
    true,
  );
  sheet.querySelector<HTMLElement>('[data-close]')!.onclick = closeSheet;

  const render = () => {
    sheet.querySelectorAll<HTMLElement>('[data-dtab]').forEach((b) => b.classList.toggle('on', b.dataset.dtab === tab));
    const body = $('#dtm-body', sheet);

    if (tab === 'tin') {
      const { tin, error } = buildCurrentTin();
      body.innerHTML = `
        <div class="field"><label for="dtm-src">Point source</label><select id="dtm-src">
          <option value=""${sourceFilter === '' ? ' selected' : ''}>All point layers with elevation</option>
          ${pointLayers.map((l) => `<option value="${esc(l.name)}"${sourceFilter === l.name ? ' selected' : ''}>${esc(l.name)}</option>`).join('')}
        </select></div>
        ${
          error || !tin
            ? `<p class="warn">${esc(error ?? 'Cannot build TIN')}</p>`
            : `<dl class="kv">
                <dt>Points / Triangles</dt><dd><b>${tin.points.length}</b> pts · <b>${tin.triangles.length}</b> triangles</dd>
                <dt>Elevation range</dt><dd>${tin.minH.toFixed(2)} – ${tin.maxH.toFixed(2)} m (Δ ${(tin.maxH - tin.minH).toFixed(2)} m)</dd>
                <dt>Surface 2D / 3D</dt><dd>${tin.area2D.toFixed(1)} m² / ${tin.area3D.toFixed(1)} m²</dd>
              </dl>
              <div class="field"><label for="dtm-int">Contour interval (m)</label><select id="dtm-int">
                <option value="0.25">0.25 m</option>
                <option value="0.5" selected>0.50 m</option>
                <option value="1">1.0 m</option>
                <option value="2">2.0 m</option>
                <option value="5">5.0 m</option>
              </select></div>
              <button class="btn primary wide" id="dtm-gen">${icon('check')} Generate &amp; save Contours layer</button>`
        }`;
      $<HTMLSelectElement>('#dtm-src', body).onchange = (ev) => {
        sourceFilter = (ev.target as HTMLSelectElement).value;
        render();
      };
      body.querySelector<HTMLElement>('#dtm-gen')?.addEventListener('click', async () => {
        if (!tin || !current) return;
        const interval = Number($<HTMLSelectElement>('#dtm-int', body).value);
        const contours = generateContours(tin, interval, 5);
        if (!contours.length) return toast('No contours fall inside the elevation range');
        const c = map.getCenter();
        const layer: Layer = layerByName(CONTOURS_LAYER) ?? addProjectLayer(activeMap(), CONTOURS_SPEC, [c.lng, c.lat]);
        layer.dataset.features = [];
        for (const cl of contours) {
          const ll = cl.coords.map(([e, n]) => {
            const w = toWgs84(crs, e, n);
            return [w.x, w.y] as [number, number];
          });
          const attrs: Attr[] = layer.dataset.fields.map(() => 'Null' as Attr);
          setAttr(layer, attrs, 'elevation', Math.round(cl.elevation * 1000) / 1000);
          setAttr(layer, attrs, 'index', cl.isIndex);
          setAttr(layer, attrs, 'source', `TIN ${interval}m`);
          layer.dataset.features.push({
            id: nextFeatureId(layer),
            geometry: fromVertices('Polyline', ll),
            attrs,
          });
        }
        await persist();
        await renderProject(false);
        toast(`Generated ${contours.length} contour lines (${interval} m) in “${CONTOURS_LAYER}”`, 5000);
        closeSheet();
      });
    } else if (tab === 'section') {
      const { tin, error } = buildCurrentTin();
      if (error || !tin) {
        body.innerHTML = `<p class="warn">${esc(error ?? 'Build TIN first')}</p>`;
        return;
      }
      const pts = tin.points;
      const opts = pts.map((p, i) => `<option value="${i}">${esc(p.name ?? `P${i + 1}`)} (Z ${p.h.toFixed(2)}m)</option>`).join('');
      body.innerHTML = `
        <div class="field"><label for="sec-a">Section start A</label><select id="sec-a">${opts}</select></div>
        <div class="field"><label for="sec-b">Section end B</label><select id="sec-b">${opts}</select></div>
        <div id="sec-svg" style="margin:10px 0"></div>
        <div id="sec-stats"></div>
        <div class="photo-btns" style="margin-top:8px">
          <button class="btn" id="sec-exp-svg">Export SVG</button>
          <button class="btn" id="sec-exp-csv">Export CSV</button>
        </div>`;
      const sa = $<HTMLSelectElement>('#sec-a', body);
      const sb = $<HTMLSelectElement>('#sec-b', body);
      sb.selectedIndex = Math.max(0, pts.length - 1);
      let lastProf = computeSection(tin, [[pts[0].e, pts[0].n], [pts[pts.length - 1].e, pts[pts.length - 1].n]]);
      const updateSec = () => {
        const a = pts[Number(sa.value)];
        const b = pts[Number(sb.value)];
        lastProf = computeSection(tin, [[a.e, a.n], [b.e, b.n]]);
        $('#sec-svg', body).innerHTML = sectionProfileSvg(lastProf);
        $('#sec-stats', body).innerHTML = `<dl class="kv">
          <dt>Length</dt><dd><b>${lastProf.lengthM.toFixed(2)} m</b> (${lastProf.samples.length} samples)</dd>
          <dt>Min / Max Z</dt><dd>${lastProf.minH.toFixed(2)} m / ${lastProf.maxH.toFixed(2)} m</dd>
          <dt>Gain / Loss</dt><dd>+${lastProf.gainM.toFixed(2)} m / −${lastProf.lossM.toFixed(2)} m</dd>
        </dl>`;
      };
      sa.onchange = sb.onchange = updateSec;
      updateSec();
      $('#sec-exp-svg', body).onclick = () => {
        const svg = sectionProfileSvg(lastProf, 800, 300);
        void shareFiles([new File([svg], 'retrofield-section.svg', { type: 'image/svg+xml' })]);
      };
      $('#sec-exp-csv', body).onclick = () => {
        const rows = ['station_m,easting,northing,elevation_m', ...lastProf.samples.map((s) => `${s.station.toFixed(3)},${s.e.toFixed(3)},${s.n.toFixed(3)},${s.h.toFixed(3)}`)];
        void shareFiles([new File([rows.join('\n') + '\n'], 'retrofield-section.csv', { type: 'text/csv' })]);
      };
    } else if (tab === 'volume') {
      const { tin, error } = buildCurrentTin();
      if (error || !tin) {
        body.innerHTML = `<p class="warn">${esc(error ?? 'Build TIN first')}</p>`;
        return;
      }
      const meanZ = ((tin.minH + tin.maxH) * 0.5).toFixed(2);
      const designPts = collectElevatedPoints(crs, TOPO.design);
      body.innerHTML = `
        <div class="field"><label for="vol-mode">Comparison mode</label><select id="vol-mode">
          <option value="plane">Reference elevation plane (exact analytical)</option>
          ${designPts.length >= 3 ? `<option value="design">TIN vs Design points (${designPts.length} pts)</option>` : ''}
        </select></div>
        <div class="field" id="vol-z-wrap"><label for="vol-z">Reference elevation Z (m)</label><input id="vol-z" inputmode="decimal" value="${meanZ}"></div>
        <div id="vol-out" class="card"></div>
        <button class="btn primary wide" id="vol-exp" style="margin-top:10px">${icon('check')} Export volume report (.txt)</button>`;
      const modeSel = $<HTMLSelectElement>('#vol-mode', body);
      const zInp = $<HTMLInputElement>('#vol-z', body);
      let lastReport = '';
      const calcVol = () => {
        const m = modeSel.value;
        $('#vol-z-wrap', body).hidden = m !== 'plane';
        const z = Number(zInp.value.replace(',', '.'));
        const res =
          m === 'design'
            ? computeVolumeBetweenTins(tin, triangulateTin(designPts))
            : Number.isFinite(z)
              ? computeVolumeToPlane(tin, z)
              : null;
        if (!res) {
          $('#vol-out', body).textContent = 'Enter a valid reference elevation';
          return;
        }
        $('#vol-out', body).innerHTML = `<dl class="kv">
          <dt>Cut (Sterro)</dt><dd><b>${res.cutM3.toFixed(2)} m³</b> (${res.cutAreaM2.toFixed(1)} m²)</dd>
          <dt>Fill (Riporto)</dt><dd><b>${res.fillM3.toFixed(2)} m³</b> (${res.fillAreaM2.toFixed(1)} m²)</dd>
          <dt>Net (Cut − Fill)</dt><dd><b>${res.netM3 >= 0 ? '+' : ''}${res.netM3.toFixed(2)} m³</b></dd>
          <dt>Total area</dt><dd>${res.totalAreaM2.toFixed(1)} m²</dd>
        </dl>`;
        lastReport = [
          `RETROFIELD Volume Report — ${current!.title}`,
          `Date: ${new Date().toISOString()}`,
          `Mode: ${m === 'plane' ? `Plane Z = ${z.toFixed(3)} m` : 'Survey TIN vs Design TIN'}`,
          `Cut (Sterro): ${res.cutM3.toFixed(3)} m3 (${res.cutAreaM2.toFixed(2)} m2)`,
          `Fill (Riporto): ${res.fillM3.toFixed(3)} m3 (${res.fillAreaM2.toFixed(2)} m2)`,
          `Net (Cut - Fill): ${res.netM3.toFixed(3)} m3`,
          `Total area: ${res.totalAreaM2.toFixed(2)} m2`,
        ].join('\n') + '\n';
      };
      modeSel.onchange = calcVol;
      zInp.oninput = calcVol;
      calcVol();
      $('#vol-exp', body).onclick = () => {
        if (lastReport) void shareFiles([new File([lastReport], 'retrofield-volumes.txt', { type: 'text/plain' })]);
      };
    } else {
      const center = map.getCenter();
      const nearOrigin = nearestCatastoOrigin(center.lng, center.lat);
      const pts = collectPregeoPoints(crs);
      body.innerHTML = `
        <p class="muted">Italian Cadastral projection (Cassini-Soldner, Bessel 1841) and Agenzia delle Entrate Pregeo (.dat) export/import.</p>
        <div class="field"><label for="cat-orig">Cassini-Soldner origin</label><select id="cat-orig">
          ${CATASTO_ORIGINS.map((o) => `<option value="${o.id}"${o.id === nearOrigin.id ? ' selected' : ''}>${esc(o.id)} — ${esc(o.name)}</option>`).join('')}
        </select></div>
        <div id="cat-center" class="card" style="margin-bottom:10px"></div>
        <div class="field"><label for="cat-com">Municipality (Comune)</label><input id="cat-com" value="COMUNE"></div>
        <div class="field"><label for="cat-fg">Sheet (Foglio)</label><input id="cat-fg" value="001"></div>
        <div class="photo-btns">
          <button class="btn primary" id="cat-exp">Export Pregeo .dat (${pts.length} pts)</button>
          <label class="btn">${icon('plus')} Import Pregeo .dat<input type="file" accept=".dat,text/plain" hidden id="cat-imp"></label>
        </div>`;
      const origSel = $<HTMLSelectElement>('#cat-orig', body);
      const getOrigin = () => CATASTO_ORIGINS.find((o) => o.id === origSel.value) ?? CATASTO_ORIGINS[0];
      const showCenter = () => {
        const o = getOrigin();
        const cs = wgs84ToCassini(center.lng, center.lat, o);
        $('#cat-center', body).innerHTML = `<div class="eyebrow">Map center in ${esc(o.name)}</div>
          X (Nord): <b>${cs.xNord.toFixed(3)} m</b> · Y (Est): <b>${cs.yEst.toFixed(3)} m</b>`;
      };
      origSel.onchange = showCenter;
      showCenter();
      $('#cat-exp', body).onclick = () => {
        if (!pts.length) return toast('No points in project to export');
        const dat = exportPregeoDat(current!.title, pts, {
          municipality: $<HTMLInputElement>('#cat-com', body).value.trim(),
          sheet: $<HTMLInputElement>('#cat-fg', body).value.trim(),
          origin: getOrigin(),
        });
        const safe = current!.title.replace(/[^\p{L}\p{N}_. -]/gu, '_').trim() || 'retrofield';
        void shareFiles([new File([dat], `${safe}.dat`, { type: 'text/plain' })]);
      };
      $<HTMLInputElement>('#cat-imp', body).onchange = async (ev) => {
        const f = (ev.target as HTMLInputElement).files?.[0];
        if (!f || !current) return;
        const recs = parsePregeoDat(await f.text());
        if (!recs.length) return toast('No type-8 coordinate records found in this Pregeo .dat');
        const o = getOrigin();
        const c = map.getCenter();
        const layer: Layer = layerByName(TOPO.design) ?? addProjectLayer(activeMap(), DESIGN_LAYER, [c.lng, c.lat]);
        const xs: number[] = [];
        const ys: number[] = [];
        for (const r of recs) {
          // Righe 8 Pregeo: r.n = X Nord, r.e = Y Est in Cassini-Soldner rispetto all'origine scelta.
          const ll = cassiniToWgs84(r.n, r.e, o);
          xs.push(ll.lon);
          ys.push(ll.lat);
          const attrs: Attr[] = layer.dataset.fields.map(() => 'Null' as Attr);
          setAttr(layer, attrs, 'name', r.name);
          setAttr(layer, attrs, 'code', r.code || 'PF');
          setAttr(layer, attrs, 'easting', r.e);
          setAttr(layer, attrs, 'northing', r.n);
          setAttr(layer, attrs, 'elevation', r.h);
          setAttr(layer, attrs, 'source', f.name);
          layer.dataset.features.push({
            id: nextFeatureId(layer),
            geometry: { Point: { x: ll.lon, y: ll.lat } },
            attrs,
          });
        }
        await persist();
        await renderProject(false);
        if (xs.length) {
          map.fitBounds([[Math.min(...xs), Math.min(...ys)], [Math.max(...xs), Math.max(...ys)]], { padding: 50, maxZoom: 19, duration: 0 });
        }
        closeSheet();
        toast(`Imported ${recs.length} Pregeo points (${o.id}) into “${TOPO.design}”`, 5000);
      };
    }
  };

  sheet.querySelectorAll<HTMLElement>('[data-dtab]').forEach((b) => {
    b.onclick = () => {
      tab = b.dataset.dtab as DtmTab;
      render();
    };
  });
  render();
}
