import { fromVertices, nextFeatureId, type Attr, type Layer } from '../rgis';
import { addLayer as addProjectLayer, DESIGN_LAYER, DESIGN_LINES_LAYER, TOPO, TOPO_LAYERS } from '../newproject';
import { crsSystem, fromWgs84, projectCrs, SYSTEMS, toWgs84 } from '../geodesy';
import { CATASTO_READY, cassiniToWgs84, nearestCatastoOrigin, parsePregeoDat } from '../catasto';
import { COLUMN_ORDERS, parsePoints, swappedShare, type ColumnOrder, type ParsedPoints } from '../pointsio';
import { decodeDxf, parseDxf, type LineRecord, type ParsedDxf } from '../dxfin';
import { parseGeoJson, parseGsi, parseLandXml, parseProjectCsv, parseShapefileSet, unpackZip, type ParsedSurveyFile } from '../formats';

import { $, esc, icon } from './dom';
import { persist } from './form';
import { renderProject } from './layers';
import { layerByName } from './links';
import { map } from './map';
import { choose, closeSheet, openSheet, toast } from './sheet';
import { activeMap, current } from './state';
import { attrOf, setAttr } from './survey';

// --- import di punti e linee già rilevati (DXF, CSV/TXT di stazione totale, GNSS o CAD) -------
//
// Due destinazioni: «Design points» (da picchettare) oppure «Control points» con le coordinate
// note (per la localizzazione: poi si misurano col GNSS dalla scheda, «Geometry»).

type Target = 'design' | 'control';

const ORDER_LABEL: Record<ColumnOrder, string> = {
  auto: 'Automatic (header, or P E N Z D)',
  PENZD: 'P, E, N, Z, Code',
  PNEZD: 'P, N, E, Z, Code',
  PENZ: 'P, E, N, Z',
  PNEZ: 'P, N, E, Z',
  ENZ: 'E, N, Z',
  NEZ: 'N, E, Z',
};

export function showImportPoints() {
  if (!current) return toast('Open a project first');
  const project = projectCrs(current.local);
  // L'elenco curato, più il sistema del progetto se viene dal catalogo mondiale.
  const projectSystem = project != null ? crsSystem(project) : undefined;
  const metric = [...(projectSystem && !projectSystem.curated && !projectSystem.geographic ? [projectSystem] : []), ...SYSTEMS.filter((s) => !s.geographic)];
  const sheet = openSheet(
    `<div class="sheet-head"><div><div class="eyebrow">Points from a file</div><h2>Import points</h2></div>
      <button class="icon-btn" data-close>${icon('x')}</button></div>
    <p class="muted">DXF, LandXML (.xml), Leica GSI (.gsi), Shapefile (the .zip, or .shp, .dbf and .prj chosen together), GeoJSON (.geojson), a CSV exported by RETROFIELD, or CSV/TXT from a total station/GNSS: points and lines imported as Design or Control points.</p>
    <label class="btn wide">${icon('plus')} Choose a file…<input type="file" multiple accept=".dxf,.xml,.gsi,.zip,.shp,.shx,.dbf,.prj,.cpg,application/zip,.geojson,.json,.csv,.txt,.pts,.xyz,text/plain,text/csv,text/xml,application/xml,application/geo+json,application/json,image/vnd.dxf,application/dxf" hidden id="ip-file"></label>
    <div id="ip-body" hidden>
      <div class="field" id="ip-order-field"><label for="ip-order">Columns</label><select id="ip-order">${COLUMN_ORDERS.map((o) => `<option value="${o}">${esc(ORDER_LABEL[o])}</option>`).join('')}</select></div>
      <div class="field" id="ip-crs-field"><label for="ip-crs">Coordinates are in</label><select id="ip-crs">${metric
        .map((s) => `<option value="${s.code}"${s.code === project ? ' selected' : ''}>${esc(s.name)}${s.code === project ? ' (project)' : ''}</option>`)
        .join('')}</select></div>
      <div class="field"><label for="ip-target">Import into</label><select id="ip-target">
        <option value="design">Design points, to stake out</option>
        <option value="control">Control points, known coordinates for the localization</option></select></div>
      <p id="ip-control-note" class="muted" hidden>Known coordinates are kept as they are: project CRS or a local site grid. Each point then needs a GNSS measurement.</p>
      <p id="ip-info" class="muted"></p>
      <div class="pt-wrap"><table class="pts"><thead><tr><th>Point</th><th>Code</th><th style="text-align:right">E</th><th style="text-align:right">N</th><th style="text-align:right">Z</th></tr></thead><tbody id="ip-preview"></tbody></table></div>
      <button class="btn primary wide" id="ip-go">${icon('check')} Import</button>
    </div>`,
    true,
  );
  sheet.querySelector<HTMLElement>('[data-close]')!.onclick = closeSheet;
  let text = '';
  let fileName = '';
  let parsed: ParsedPoints | null = null;
  let dxf: ParsedDxf | null = null;
  let structured: ParsedSurveyFile | null = null;
  const order = $<HTMLSelectElement>('#ip-order', sheet);
  const crs = $<HTMLSelectElement>('#ip-crs', sheet);
  // Se il file dice in che sistema è, non si chiede (e non si può sbagliare a scegliere).
  const fileCrs = () => structured?.crs ?? Number(crs.value);
  const render = () => {
    $('#ip-crs-field', sheet).hidden = target.value === 'control' || structured?.crs != null;
    if (dxf) parsed = { points: dxf.points, skipped: [], delimiter: '', order: 'header', header: null };
    else if (structured) parsed = { points: structured.points, skipped: [], delimiter: '', order: 'header', header: null };
    else parsed = parsePoints(text, order.value as ColumnOrder);
    const p = parsed;
    const extraLines = dxf?.lines ?? structured?.lines ?? [];
    const swapped = crsSystem(fileCrs())?.name.includes('UTM') && swappedShare(p.points) > 0.5;
    const how = dxf
      ? `DXF ${dxf.version}${dxf.lines.length ? ` · ${dxf.lines.length} lines (${[...new Set(dxf.lines.map((l) => l.layer))].slice(0, 4).join(', ')})` : ''}`
      : structured
        ? `${structured.format}${structured.lines.length ? ` · ${structured.lines.length} lines` : ''}`
        : p.order === 'header'
          ? `columns from the header (${p.header!.join(', ')})`
          : `columns ${ORDER_LABEL[p.order as ColumnOrder]}`;
    const linesNote = extraLines.length && target.value === 'control' ? '<br><span class="warn">Lines go only into Design lines: choose «Design points» to import them too.</span>' : '';
    $('#ip-info', sheet).innerHTML = `<b>${p.points.length} points</b> in ${esc(fileName)} · ${esc(how)}${
      p.skipped.length ? ` · ${p.skipped.length} lines skipped (first: line ${p.skipped[0].line})` : ''
    }${swapped ? `<br><span class="warn">Easting is larger than northing: ${dxf || structured ? 'check the CRS of the file' : 'the E and N columns look swapped. Try P, N, E, Z'}.</span>` : ''}${
      structured?.crs != null ? `<br>Coordinates in ${esc(crsSystem(structured.crs)?.name ?? `EPSG:${structured.crs}`)}` : ''
    }${structured?.note ? `<br><span class="warn">${esc(structured.note)}.</span>` : ''}${linesNote}`;
    $('#ip-preview', sheet).innerHTML = p.points
      .slice(0, 6)
      .map((r) => `<tr><td><b>${esc(r.name)}</b></td><td>${esc(r.code)}</td><td class="num">${r.e.toFixed(3)}</td><td class="num">${r.n.toFixed(3)}</td><td class="num">${r.h == null ? '' : r.h.toFixed(3)}</td></tr>`)
      .join('');
    $<HTMLButtonElement>('#ip-go', sheet).disabled = !p.points.length && !(extraLines.length && target.value === 'design');
  };
  const target = $<HTMLSelectElement>('#ip-target', sheet);
  $<HTMLInputElement>('#ip-file', sheet).onchange = async (ev) => {
    const picked = [...((ev.target as HTMLInputElement).files ?? [])];
    // Di uno Shapefile si scelgono anche i file accanto: conta il `.shp`.
    const f = picked.find((x) => /\.shp$/i.test(x.name)) ?? picked[0];
    if (!f) return;
    if (picked.reduce((s, x) => s + x.size, 0) > 50_000_000) return toast('File too large (over 50 MB)');
    if (/\.(dbf|prj|shx|cpg)$/i.test(f.name)) return toast('Choose the .shp too (with its .dbf and .prj)', 6000);
    const bytes = async (x: File) => new Uint8Array(await x.arrayBuffer());
    const metricCrs = Number(crs.value) || project || 7791;
    fileName = f.name;
    dxf = null;
    structured = null;
    try {
      if (/\.dxf$/i.test(f.name)) dxf = parseDxf(decodeDxf(new Uint8Array(await f.arrayBuffer())));
      else if (/\.xml$/i.test(f.name)) structured = parseLandXml(await f.text());
      else if (/\.gsi$/i.test(f.name)) structured = parseGsi(await f.text());
      else if (/\.dat$/i.test(f.name)) {
        if (!CATASTO_READY) throw new Error('Pregeo files are not supported yet: RETROFIELD cannot place cadastral coordinates correctly');
        const recs = parsePregeoDat(await f.text());
        const c = map.getCenter();
        const orig = nearestCatastoOrigin(c.lng, c.lat);
        const code = Number(crs.value) || project || 7791;
        const pts = recs.map((r) => {
          const ll = cassiniToWgs84(r.n, r.e, orig);
          const prj = fromWgs84(code, ll.lon, ll.lat);
          return { name: r.name, e: prj.x, n: prj.y, h: r.h, code: r.code || 'PF', description: `Pregeo (${orig.id})` };
        });
        structured = { format: 'Pregeo', points: pts, lines: [] };
      }
      else if (/\.zip$/i.test(f.name)) structured = parseShapefileSet(await unpackZip(await bytes(f)), metricCrs);
      else if (/\.shp$/i.test(f.name)) {
        const stem = f.name.replace(/\.shp$/i, '');
        const set = new Map<string, Uint8Array>();
        for (const x of picked) if (x.name.replace(/\.\w+$/, '') === stem) set.set(x.name, await bytes(x));
        structured = parseShapefileSet(set, metricCrs);
        if (!set.has(`${stem}.dbf`) && ![...set.keys()].some((n) => /\.dbf$/i.test(n)))
          structured.note = [structured.note, 'Names and codes are in the .dbf file: choose it together with the .shp, or choose the .zip'].filter(Boolean).join('. ');
      }
      else if (/\.(geojson|json)$/i.test(f.name)) {
        structured = parseGeoJson(await f.text(), metricCrs, f.name.replace(/\.(geojson|json)$/i, ''));
      }
      else {
        text = await f.text();
        structured = parseProjectCsv(text, metricCrs);
      }
    } catch (e) {
      return toast((e as Error).message, 6000);
    }
    $('#ip-order-field', sheet).hidden = !!dxf || !!structured;
    $('#ip-body', sheet).hidden = false;
    render();
  };
  order.onchange = render;
  crs.onchange = render;
  target.onchange = () => {
    const control = target.value === 'control';
    $('#ip-control-note', sheet).hidden = !control;
    render();
  };
  $('#ip-go', sheet).onclick = async () => {
    if (!parsed) return;
    const t = target.value as Target;
    // Punti d'appoggio: coordinate note così come sono; la geometria provvisoria nel sistema del progetto.
    const code = t === 'control' ? (project ?? Number(crs.value)) : fileCrs();
    // Le coordinate note vanno nel sistema del progetto: se il file dichiara il suo, si convertono.
    if (t === 'control' && structured?.crs != null && structured.crs !== code && !crsSystem(code)?.geographic)
      parsed = {
        ...parsed,
        points: parsed.points.map((p) => {
          const ll = toWgs84(structured!.crs!, p.e, p.n);
          const c = fromWgs84(code, ll.x, ll.y);
          return { ...p, e: c.x, n: c.y };
        }),
      };
    const lines = t === 'design' ? (dxf?.lines ?? structured?.lines ?? []) : [];
    const n = await importInto(t, parsed, code, fileName, lines);
    if (n == null) return;
    closeSheet();
  };
}

/// Mette i punti nel layer scelto (creandolo se manca). Restituisce quanti punti sono stati
/// scritti, o null se annullato.
async function importInto(target: Target, parsed: ParsedPoints, code: number, source: string, lines: LineRecord[] = []): Promise<number | null> {
  if (!parsed.points.length) {
    const nLines = lines.length ? addDesignLines(lines, code, source) : 0;
    await persist();
    await renderProject(false);
    fitImported(code, [], lines);
    toast(`${nLines} line${nLines === 1 ? '' : 's'} imported into “${TOPO.designLines}”. Open one to stake it out.`, 7000);
    return nLines;
  }
  const c = map.getCenter();
  const spec = target === 'design' ? DESIGN_LAYER : TOPO_LAYERS.find((s) => s.name === TOPO.control)!;
  let layer: Layer | undefined = layerByName(spec.name);
  let created = false;
  if (!layer) {
    layer = addProjectLayer(activeMap(), spec, [c.lng, c.lat]);
    created = true;
  }
  const L = layer;
  const byName = new Map(L.dataset.features.map((f) => [String(attrOf(L, f, 'name') ?? '').toUpperCase(), f]));
  const dups = parsed.points.filter((p) => byName.has(p.name.toUpperCase()));
  let overwrite = false;
  if (dups.length) {
    const pick = await choose(`${dups.length} of these points are already in “${L.name}” (${dups.slice(0, 3).map((d) => d.name).join(', ')}${dups.length > 3 ? '…' : ''}).`, [
      { id: 'skip', label: 'Skip them, import the others', primary: true },
      { id: 'overwrite', label: 'Overwrite them', danger: true },
    ]);
    if (pick == null) return null;
    overwrite = pick === 'overwrite';
  }
  // Le linee solo ora: aggiunte prima della domanda, con «Cancel» restavano nel progetto senza
  // essere né salvate né disegnate, e a un secondo import raddoppiavano.
  const nLines = lines.length ? addDesignLines(lines, code, source) : 0;
  let added = 0;
  let updated = 0;
  for (const p of parsed.points) {
    const old = byName.get(p.name.toUpperCase());
    if (old && !overwrite) continue;
    const attrs: Attr[] = old ? [...old.attrs] : L.dataset.fields.map(() => 'Null' as Attr);
    setAttr(L, attrs, 'name', p.name);
    setAttr(L, attrs, 'description', p.description || null);
    if (target === 'design') {
      // Coordinate nel sistema del file: la geometria in WGS84, i campi E/N/quota come nel file.
      const ll = toWgs84(code, p.e, p.n);
      setAttr(L, attrs, 'code', p.code || null);
      setAttr(L, attrs, 'easting', p.e);
      setAttr(L, attrs, 'northing', p.n);
      setAttr(L, attrs, 'elevation', p.h);
      setAttr(L, attrs, 'source', source);
      const geometry = { Point: { x: ll.x, y: ll.y } };
      if (old) {
        old.attrs = attrs;
        old.geometry = geometry;
        updated++;
      } else {
        L.dataset.features.push({ id: nextFeatureId(L), geometry, attrs });
        added++;
      }
    } else {
      // Punto d'appoggio: solo le coordinate note; la posizione misurata arriva dal GNSS.
      setAttr(L, attrs, 'known_e', p.e);
      setAttr(L, attrs, 'known_n', p.n);
      setAttr(L, attrs, 'known_h', p.h);
      if (!old) setAttr(L, attrs, 'use', true);
      // La geometria parte sul punto noto (così si trova sulla mappa e si può raggiungere):
      // finché non viene misurato coincide con le coordinate note e la localizzazione non lo usa.
      const ll = toWgs84(code, p.e, p.n);
      const geometry = { Point: { x: ll.x, y: ll.y } };
      if (old) {
        old.attrs = attrs;
        updated++;
      } else {
        L.dataset.features.push({ id: nextFeatureId(L), geometry, attrs });
        added++;
      }
    }
  }
  await persist();
  await renderProject(false);
  fitImported(code, parsed.points, lines);
  const skipped = dups.length && !overwrite ? `, ${dups.length} skipped` : '';
  const crsNote = code !== projectCrs(current!.local) ? ' (converted to the project CRS)' : '';
  toast(
    `${created ? `Layer “${L.name}” created. ` : ''}${added} point${added === 1 ? '' : 's'} imported${updated ? `, ${updated} overwritten` : ''}${skipped}${
      nLines ? `, ${nLines} line${nLines === 1 ? '' : 's'} into “${TOPO.designLines}”` : ''
    }${target === 'design' ? crsNote : ''}.${
      target === 'control' ? ' Measure each one: open it → Geometry.' : ' Open one to stake it out.'
    }`,
    7000,
  );
  return added + updated + nLines;
}

/// Linee del DXF nel layer «Design lines» (creato se manca); restituisce quante.
function addDesignLines(lines: LineRecord[], code: number, source: string): number {
  const c = map.getCenter();
  const L = layerByName(TOPO.designLines) ?? addProjectLayer(activeMap(), DESIGN_LINES_LAYER, [c.lng, c.lat]);
  const count = new Map<string, number>();
  for (const l of lines) {
    const [first, last] = [l.coords[0], l.coords[l.coords.length - 1]];
    const pts = l.closed && (first[0] !== last[0] || first[1] !== last[1]) ? [...l.coords, first] : l.coords;
    const ll = pts.map(([e, n]) => {
      const w = toWgs84(code, e, n);
      return [w.x, w.y] as [number, number];
    });
    let len = 0;
    for (let i = 1; i < pts.length; i++) len += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
    const k = (count.get(l.layer) ?? 0) + 1;
    count.set(l.layer, k);
    const attrs: Attr[] = L.dataset.fields.map(() => 'Null' as Attr);
    setAttr(L, attrs, 'name', `${l.layer}-${k}`);
    setAttr(L, attrs, 'code', l.layer);
    setAttr(L, attrs, 'length_m', Math.round(len * 1000) / 1000);
    setAttr(L, attrs, 'source', source);
    L.dataset.features.push({ id: nextFeatureId(L), geometry: fromVertices('Polyline', ll), attrs });
  }
  return lines.length;
}

/// La mappa va sui dati importati (spesso lontani da dove si stava guardando).
function fitImported(code: number, points: { e: number; n: number }[], lines: LineRecord[]) {
  const xy = [...points.map((p) => [p.e, p.n]), ...lines.flatMap((l) => l.coords.map(([e, n]) => [e, n]))];
  if (!xy.length) return;
  const ll = xy.map(([e, n]) => toWgs84(code, e, n));
  const xs = ll.map((p) => p.x);
  const ys = ll.map((p) => p.y);
  const [w, s, e, n] = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
  if (w === e && s === n) map.jumpTo({ center: [w, s], zoom: Math.max(map.getZoom(), 18) });
  else map.fitBounds([[w, s], [e, n]], { padding: 60, maxZoom: 19, duration: 0 });
}
