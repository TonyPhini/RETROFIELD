import { fromVertices, nextFeatureId, type Attr, type Layer } from '../rgis';
import { addField, addLayer as addProjectLayer, AUTO_AUTHOR_FIELD, AUTO_DATE_FIELD, DESIGN_LAYER, DESIGN_LINES_LAYER, TOPO, TOPO_LAYERS } from '../newproject';
import { crsSystem, fromWgs84, geoidNameAt, geoidUndulation, projectCrs, SYSTEMS, toWgs84 } from '../geodesy';
import { CATASTO_READY, cassiniToWgs84, nearestCatastoOrigin, parsePregeoDat } from '../catasto';
import { QUALITY_FIELDS } from '../pointquality';
import { COLUMN_ORDERS, onlyEllipsoidal, parsePoints, seaLevelHeights, swappedShare, type ColumnOrder, type ParsedPoints, type PointRecord } from '../pointsio';
import { parseCode } from '../topo';
import { decodeDxf, parseDxf, type LineRecord, type ParsedDxf } from '../dxfin';
import { parseGeoJson, parseGsi, parseLandXml, parseProjectCsv, parseShapefileSet, unpackZip, type ParsedSurveyFile } from '../formats';

import { $, esc, icon } from './dom';
import { persist } from './form';
import { renderProject } from './layers';
import { layerByName } from './links';
import { siteLocalization } from './localization';
import { map } from './map';
import { choose, closeSheet, openSheet, toast } from './sheet';
import { activeMap, current } from './state';
import { attrOf, mm, setAttr, updateLinework } from './survey';

// --- import di punti e linee già rilevati (DXF, CSV/TXT di stazione totale, GNSS o CAD) -------
//
// Destinazioni: «Design points» (da picchettare), «Control points» con le coordinate note (per la
// localizzazione: poi si misurano col GNSS dalla scheda, «Geometry») e, se il file dice con che
// qualità sono stati misurati, «Survey points» (rilievo fatto con un altro programma).

type Target = 'design' | 'control' | 'survey';

/// Le quote sul mare di punti che hanno solo l'ellissoidica, col geoide che l'app usa in quel posto.
function withGeoid(points: PointRecord[], code: number) {
  const names = new Set<string>();
  const r = seaLevelHeights(points, (p) => {
    const ll = toWgs84(code, p.e, p.n);
    const n = geoidUndulation(ll.x, ll.y);
    if (n != null) names.add(geoidNameAt(ll.x, ll.y) ?? '');
    return n;
  });
  return { ...r, geoid: [...names].join(' + ') };
}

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
    <p class="muted">DXF, LandXML (.xml), Leica GSI (.gsi), Shapefile (the .zip, or .shp, .dbf and .prj chosen together), GeoJSON (.geojson), a CSV exported by RETROFIELD, or CSV/TXT from a total station/GNSS: points and lines imported as Design or Control points, or as Survey points if the file has their quality.</p>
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
  const declared = () => {
    if (structured) return structured.crs ?? null;
    const s = typeof parsed?.epsg === 'number' ? crsSystem(parsed.epsg) : undefined;
    return s && !s.geographic ? s.code : null;
  };
  const fileCrs = () => declared() ?? Number(crs.value);
  const render = () => {
    if (dxf) parsed = { points: dxf.points, skipped: [], delimiter: '', order: 'header', header: null };
    else if (structured) parsed = { points: structured.points, skipped: [], delimiter: '', order: 'header', header: null };
    else parsed = parsePoints(text, order.value as ColumnOrder);
    const p = parsed;
    // Punti già misurati: si possono mettere nel rilievo solo se il file ne dice la qualità.
    const measured = p.points.some((x) => x.quality);
    if (measured && !survey.isConnected) {
      target.prepend(survey);
      target.value = 'survey';
    } else if (!measured) survey.remove();
    $('#ip-control-note', sheet).hidden = target.value !== 'control';
    $('#ip-crs-field', sheet).hidden = target.value === 'control' || declared() != null;
    const kept = QUALITY_FIELDS.filter((f) => p.points.some((x) => x.quality?.[f.name] != null)).map((f) => f.name);
    const system = declared();
    const warnings = [
      ...(p.epsg === 'mixed' ? ['The points are in different systems (column epsg): split the file'] : []),
      ...(typeof p.epsg === 'number' && system == null ? [`The file says EPSG:${p.epsg}, which is not a metric system RETROFIELD knows: choose it below`] : []),
      ...(p.notes ?? []),
      ...(target.value !== 'control' && onlyEllipsoidal(p.points).length
        ? [withGeoid(p.points, fileCrs()).computed ? 'RETROFIELD can compute the elevation from the geoid: it asks when you import' : 'No geoid covers these points: load one in Layers, CRS, or surfaces and volumes will not use them correctly']
        : []),
    ];
    const extraLines = dxf?.lines ?? structured?.lines ?? [];
    const swapped = crsSystem(fileCrs())?.name.includes('UTM') && swappedShare(p.points) > 0.5;
    const how = dxf
      ? `DXF ${dxf.version}${dxf.lines.length ? ` · ${dxf.lines.length} lines (${[...new Set(dxf.lines.map((l) => l.layer))].slice(0, 4).join(', ')})` : ''}`
      : structured
        ? `${structured.format}${structured.lines.length ? ` · ${structured.lines.length} lines` : ''}`
        : p.order === 'header'
          ? `columns from the header (${p.header!.filter((c) => !kept.includes(c.trim().toLowerCase())).join(', ')})`
          : `columns ${ORDER_LABEL[p.order as ColumnOrder]}`;
    const linesNote = extraLines.length && target.value === 'control' ? '<br><span class="warn">Lines go only into Design lines: choose «Design points» to import them too.</span>' : '';
    $('#ip-info', sheet).innerHTML = `<b>${p.points.length} points</b> in ${esc(fileName)} · ${esc(how)}${
      p.skipped.length ? ` · ${p.skipped.length} lines skipped (first: line ${p.skipped[0].line})` : ''
    }${swapped ? `<br><span class="warn">Easting is larger than northing: ${dxf || structured ? 'check the CRS of the file' : 'the E and N columns look swapped. Try P, N, E, Z'}.</span>` : ''}${
      system != null ? `<br>Coordinates in ${esc(crsSystem(system)?.name ?? `EPSG:${system}`)}` : ''
    }${kept.length ? `<br>${target.value === 'survey' ? 'Quality' : 'Quality, kept only in “Survey points”'}: ${esc(kept.join(', '))}` : ''}${
      warnings.map((w) => `<br><span class="warn">${esc(w)}.</span>`).join('')
    }${structured?.note ? `<br><span class="warn">${esc(structured.note)}.</span>` : ''}${linesNote}`;
    $('#ip-preview', sheet).innerHTML = p.points
      .slice(0, 6)
      .map((r) => `<tr><td><b>${esc(r.name)}</b></td><td>${esc(r.code)}</td><td class="num">${r.e.toFixed(3)}</td><td class="num">${r.n.toFixed(3)}</td><td class="num">${r.h == null ? '' : r.h.toFixed(3)}</td></tr>`)
      .join('');
    $<HTMLButtonElement>('#ip-go', sheet).disabled = p.epsg === 'mixed' || (!p.points.length && !(extraLines.length && target.value === 'design'));
  };
  const target = $<HTMLSelectElement>('#ip-target', sheet);
  const survey = new Option('Survey points, with their quality', 'survey');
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
  target.onchange = render;
  $('#ip-go', sheet).onclick = async () => {
    if (!parsed) return;
    const t = target.value as Target;
    // Punti d'appoggio: coordinate note così come sono; la geometria provvisoria nel sistema del progetto.
    const code = t === 'control' ? (project ?? Number(crs.value)) : fileCrs();
    // Le coordinate note vanno nel sistema del progetto: se il file dichiara il suo, si convertono.
    const from = declared();
    if (t === 'control' && from != null && from !== code && !crsSystem(code)?.geographic)
      parsed = {
        ...parsed,
        points: parsed.points.map((p) => {
          const ll = toWgs84(from, p.e, p.n);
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
  const spec = target === 'design' ? DESIGN_LAYER : TOPO_LAYERS.find((s) => s.name === (target === 'survey' ? TOPO.points : TOPO.control))!;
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
  let rename = false;
  if (dups.length) {
    const pick = await choose(`${dups.length} of these points are already in “${L.name}” (${dups.slice(0, 3).map((d) => d.name).join(', ')}${dups.length > 3 ? '…' : ''}).`, [
      { id: 'skip', label: 'Skip them, import the others', primary: true },
      // Un punto misurato non si sovrascrive da un file: due strumenti numerano tutti e due da 1.
      target === 'survey' ? { id: 'rename', label: `Import them too, as “${dups[0].name}_2”…` } : { id: 'overwrite', label: 'Overwrite them', danger: true },
    ]);
    if (pick == null) return null;
    overwrite = pick === 'overwrite';
    rename = pick === 'rename';
  }
  // Solo la quota ellissoidica: quella sul mare si calcola, ma lo decide chi importa.
  let incoming = parsed.points.filter((p) => overwrite || rename || !byName.has(p.name.toUpperCase()));
  let geoid = '';
  const sea = target === 'control' ? null : withGeoid(incoming, code);
  if (sea?.computed) {
    const n = sea.computed;
    const minus = sea.max - sea.min < 0.001 ? `${sea.max.toFixed(3)} m` : `${sea.min.toFixed(3)} to ${sea.max.toFixed(3)} m`;
    const pick = await choose(
      `${n === 1 ? '1 point has' : `${n} points have`} only the ellipsoidal height. Compute the elevation above sea level? Ellipsoidal height minus the geoid ${sea.geoid}: here, minus ${minus}.${
        sea.missing ? ` No geoid covers ${sea.missing} more: ${sea.missing === 1 ? 'it stays' : 'they stay'} as in the file.` : ''
      }${siteLocalization() ? ' The site localization does not move points from a file, neither in position nor in height.' : ''}`,
      [
        { id: 'geoid', label: 'Compute the elevations', primary: true },
        { id: 'file', label: 'Keep the heights as in the file' },
      ],
    );
    if (pick == null) return null;
    if (pick === 'geoid') {
      incoming = sea.points;
      geoid = sea.geoid;
    }
  }
  if (target === 'survey')
    // I progetti di prima e la covarianza non hanno tutti i campi: si aggiungono quelli che servono.
    for (const f of QUALITY_FIELDS)
      if (parsed.points.some((p) => p.quality?.[f.name] != null) && !L.dataset.fields.some((x) => x.name === f.name)) addField(L, f);
  // Le linee solo ora: aggiunte prima della domanda, con «Cancel» restavano nel progetto senza
  // essere né salvate né disegnate, e a un secondo import raddoppiavano.
  const nLines = lines.length ? addDesignLines(lines, code, source) : 0;
  let added = 0;
  let updated = 0;
  const project = projectCrs(current!.local);
  for (const p of incoming) {
    const old = byName.get(p.name.toUpperCase());
    if (target === 'survey') {
      let name = p.name;
      for (let k = 2; rename && byName.has(name.toUpperCase()); k++) name = `${p.name}_${k}`;
      const ll = toWgs84(code, p.e, p.n);
      const here = project != null && project !== code && !crsSystem(project)?.geographic ? fromWgs84(project, ll.x, ll.y) : { x: p.e, y: p.n };
      const attrs: Attr[] = L.dataset.fields.map(() => 'Null' as Attr);
      const entry = parseCode(p.code);
      setAttr(L, attrs, 'name', name);
      setAttr(L, attrs, 'code', entry?.code ?? (p.code || null));
      setAttr(L, attrs, 'line', entry?.line || null);
      setAttr(L, attrs, 'ctrl', entry?.ctrl || null);
      setAttr(L, attrs, 'description', p.description || null);
      setAttr(L, attrs, 'easting', mm(here.x));
      setAttr(L, attrs, 'northing', mm(here.y));
      setAttr(L, attrs, 'elevation', p.h);
      for (const [field, v] of Object.entries(p.quality ?? {})) setAttr(L, attrs, field, v);
      const day = typeof p.quality?.time_utc === 'string' ? p.quality.time_utc.slice(0, 10) : null;
      setAttr(L, attrs, AUTO_DATE_FIELD, day);
      // Il file al posto del rilevatore: dice da dove viene il punto, e tiene le sue linee
      // separate da quelle misurate con lo stesso codice e numero.
      setAttr(L, attrs, AUTO_AUTHOR_FIELD, source);
      const feature = { id: nextFeatureId(L), geometry: { Point: { x: ll.x, y: ll.y } }, attrs };
      L.dataset.features.push(feature);
      if (rename) byName.set(name.toUpperCase(), feature);
      added++;
      continue;
    }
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
  if (target === 'survey') updateLinework();
  await persist();
  await renderProject(false);
  fitImported(code, parsed.points, lines);
  const skipped = dups.length && !overwrite && !rename ? `, ${dups.length} skipped` : '';
  const crsNote = code !== projectCrs(current!.local) ? ' (converted to the project CRS)' : '';
  toast(
    `${created ? `Layer “${L.name}” created. ` : ''}${added} point${added === 1 ? '' : 's'} imported${updated ? `, ${updated} overwritten` : ''}${skipped}${
      nLines ? `, ${nLines} line${nLines === 1 ? '' : 's'} into “${TOPO.designLines}”` : ''
    }${target === 'control' ? '' : crsNote}${geoid ? `, elevations from ${geoid}` : ''}.${
      target === 'control' ? ' Measure each one: open it → Geometry.' : target === 'survey' ? ' They are survey points now, with their own quality.' : ' Open one to stake it out.'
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
