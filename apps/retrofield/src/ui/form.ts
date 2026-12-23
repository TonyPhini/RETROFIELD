import { apiFor, loadSettings } from '../api';
import { cogoOffsetPolyline, cogoPolygonMetrics, type Point3 } from '../cogo';
import {
  attrToJs,
  fieldLabel,
  formToAttr,
  fromVertices,
  isPhotoField,
  nextFeatureId,
  type Attr,
  type Layer,
} from '../rgis';
import { addLayer as addProjectLayer, DESIGN_LINES_LAYER, TOPO, AUTO_AUTHOR_FIELD, AUTO_DATE_FIELD, domainFor, type LayerSpec } from '../newproject';
import { crsSystem, formatCoords, fromWgs84, geoidUndulation, toWgs84 } from '../geodesy';
import { PERIODS, RELATIONS, TABLE_LAYERS } from '../vocab';
import { files, projects } from '../store';
import { formatPlane } from '../geology';
import type { Fix } from '../gnss_rules';
import { isPanoramaSize } from '../pano360';
import { metresPerDegree, polylineLength } from '../topo';

import { scheduleBackup } from './backup';
import { showClinometer } from './clino';
import { currentCrs } from './coords';
import { showCrsConverter } from './crs_converter';
import { $, esc, icon } from './dom';
import { startDraw } from './draw';
import { refreshLayer, renderProject, setSelected, updateHeader } from './layers';
import { nextCode, polygonArea, relationCodes, spatialLinks, tableGeometry } from './links';
import { onMap } from './localization';
import { map } from './map';
import { receiverElevation } from './receiver';
import { ask, askConfirm, closeSheet, openSheet, toast, whenSheetCloses } from './sheet';
import { stakeable, startStake } from './stake';
import { activeMap, current, findLayer, gps, mode, objectUrls, pendingElevation, pendingQuality, setState } from './state';
import { updateLinework } from './survey';
import { openPanoViewer } from './pano360';
import { magneticHeading } from './compass';
import {
  applyPhotoExif,
  exifOf,
  photoStampEnabled,
  setPhotoStampEnabled,
  stampPhoto1Bit,
  withPhotoFacts,
  type PhotoStampInfo,
} from './photostamp';
import { openPhotoSketch } from './sketch';
import { haptic } from './touch';

// --- salvataggio -----------------------------------------------------------

export async function persist(edited = true) {
  if (!current) return;
  if (edited) current.edits += 1;
  await projects.put(current);
  updateHeader();
  if (edited) scheduleBackup();
}

// --- modulo dell'elemento --------------------------------------------------

async function photoUrl(path: string): Promise<string | null> {
  if (!current || !path) return null;
  let blob = (await files.get(current.key, path))?.blob;
  if (!blob && current.server) {
    try {
      blob = await apiFor(current.server.mode ?? 'server').getFile(current.server.name, path);
      await files.put({ project: current.key, path, blob, uploaded: true });
    } catch {
      return null;
    }
  }
  if (!blob) return null;
  const url = URL.createObjectURL(blob);
  objectUrls.push(url);
  return url;
}

export function openForm(layerId: number, fid: number | null, geometry?: unknown) {
  const layer = findLayer(layerId);
  const feature = fid != null ? layer.dataset.features.find((f) => f.id === fid) : undefined;
  setSelected(fid != null ? { layerId, fid } : null);
  const fields = layer.dataset.fields;
  const coords = autoCoords(feature?.geometry ?? geometry);
  const area = polygonArea(feature?.geometry ?? geometry);
  const links = feature ? {} : spatialLinks(geometry);
  // Misure strutturali (geologia): immersione e inclinazione si misurano col telefono.
  const dipCols = (() => {
    const dd = fields.findIndex((f) => f.name === 'dip_direction');
    const d = fields.findIndex((f) => f.name === 'dip');
    return dd >= 0 && d >= 0 ? { dd, d } : null;
  })();

  const inputs = fields
    .map((f, i) => {
      const role = coordRole(f);
      const v =
        coords && (role === 'easting' || role === 'northing')
          ? coords[role]
          : role === 'area' && area != null
            ? area
            : role === 'elevation' && !feature && pendingElevation != null
              ? pendingElevation
              : !feature && pendingQuality?.[f.name]
                ? attrToJs(pendingQuality[f.name])
                : feature
                ? attrToJs(feature.attrs[i])
                : (links[f.name] ?? autoValue(f, layer));
      const locked = (coords && (role === 'easting' || role === 'northing')) || (role === 'area' && area != null);
      const id = `f${i}`;
      const domain = domainFor(layer, f.name);
      const hint =
        domain?.kind === 'range'
          ? `${domain.min} – ${domain.max}`
          : locked
            ? 'automatic'
            : f.ty === 'Text' || domain
              ? ''
            : f.ty === 'Integer'
              ? 'integer'
              : f.ty === 'Double'
                ? 'number'
                : f.ty === 'Boolean'
                  ? 'yes/no'
                  : f.ty;
      const label = `<label for="${id}">${esc(fieldLabel(f))}<small>${esc(hint)}</small></label>`;
      const related = relationCodes(f.name);
      if (related) {
        const cur = String(v ?? '');
        return `<div class="field">${label}<select id="${id}"><option value="">–</option>${related
          .map((c) => `<option value="${esc(c)}"${c === cur ? ' selected' : ''}>${esc(c)}</option>`)
          .join('')}${cur && !related.includes(cur) ? `<option value="${esc(cur)}" selected>${esc(cur)} (not found)</option>` : ''}</select></div>`;
      }
      if (domain?.kind === 'coded') {
        const known = domain.options.some((o) => String(o.value) === String(v ?? ''));
        return `<div class="field">${label}<select id="${id}"><option value="">–</option>${domain.options
          .map((o) => `<option value="${esc(o.value)}"${String(o.value) === String(v ?? '') ? ' selected' : ''}>${esc(o.label)}</option>`)
          .join('')}${v != null && v !== '' && !known ? `<option value="${esc(v)}" selected>${esc(v)} (not in list)</option>` : ''}</select></div>`;
      }
      if (isPhotoField(f))
        return `<div class="field">${label}<input type="hidden" id="${id}" value="${esc(v)}">
          <div class="photo" data-for="${id}"><div class="thumb">${v ? 'loading…' : 'No photo'}</div>
          <label class="check" style="margin:6px 0"><input type="checkbox" data-photo-stamp${photoStampEnabled() ? ' checked' : ''}> 1-bit technical stamp (E/N/H, date, heading)</label>
          <div class="photo-btns">
            <label class="btn">${icon('camera')} Camera<input type="file" accept="image/*" capture="environment" hidden data-photo="${id}"></label>
            <label class="btn">${icon('plus')} Gallery<input type="file" accept="image/*" multiple hidden data-photo="${id}"></label>
          </div></div></div>`;
      if (f.ty === 'Boolean')
        return `<div class="field">${label}<select id="${id}"><option value="">–</option>
          <option value="true"${v === true ? ' selected' : ''}>Yes</option><option value="false"${v === false ? ' selected' : ''}>No</option></select></div>`;
      if (f.ty === 'Integer' || f.ty === 'Double')
        return `<div class="field">${label}<input id="${id}" inputmode="decimal" value="${esc(v)}"${locked ? ' readonly' : ''}></div>`;
      const long = typeof v === 'string' && v.length > 40;
      return `<div class="field">${label}${long ? `<textarea id="${id}" rows="4">${esc(v)}</textarea>` : `<input id="${id}" value="${esc(v)}">`}</div>`;
    })
    .join('');
  // Quota e qualità del punto appena misurato sono ora nella scheda: non devono finire anche
  // nel prossimo elemento nuovo (una tabella, un'altra scheda annullata, dopo una scansione).
  if (!feature) setState({ pendingElevation: null, pendingQuality: null });

  const sheet = openSheet(`
    <div class="sheet-head">
      <div><div class="eyebrow">${esc(layer.name)}</div><h2>${feature ? esc(featureTitle(layer, feature)) : 'New feature'}</h2>${pointCoords(feature?.geometry ?? geometry)}${shapeMetrics(feature?.geometry ?? geometry)}</div>
      <button class="icon-btn" data-close aria-label="Chiudi">${icon('x')}</button>
    </div>
    <form id="feature-form">${dipCols ? `<button type="button" class="btn wide" id="btn-clino" style="margin:0 0 12px">${icon('locate')} Measure dip with the phone</button>` : ''}${inputs || '<p class="muted">This layer has no fields.</p>'}
      <div class="actions">
        ${feature && !TABLE_LAYERS.has(layer.name) && stakeable(feature.geometry) ? `<button type="button" class="btn" id="btn-stake">${icon('locate')} Stake out</button>` : ''}
        ${feature && (layer.dataset.geometry_type === 'Polyline' || layer.dataset.geometry_type === 'Polygon') ? `<button type="button" class="btn" id="btn-cad">${icon('edit')} CAD</button>` : ''}
        ${feature ? `<button type="button" class="btn danger icon-only" id="btn-del" aria-label="Delete" title="Delete">${icon('trash')}</button>
          <button type="button" class="btn" id="btn-geom">${icon('edit')} Geometry</button>` : ''}
        <button type="submit" class="btn primary">${icon('check')} Save</button>
      </div>
    </form>`);

  sheet.querySelector<HTMLElement>('[data-close]')!.onclick = closeSheet;
  sheet.querySelector<HTMLElement>('.coords')?.addEventListener('click', () => {
    const pt = ((feature?.geometry ?? geometry) as { Point?: { x: number; y: number } } | undefined)?.Point;
    if (!pt) return;
    const eleIdx = fields.findIndex((f) => coordRole(f) === 'elevation');
    const eleVal = eleIdx >= 0 ? Number(sheet.querySelector<HTMLInputElement>(`#f${eleIdx}`)?.value.replace(',', '.')) : NaN;
    showCrsConverter({
      lon: pt.x,
      lat: pt.y,
      h: Number.isFinite(eleVal) ? eleVal : null,
      label: feature ? featureTitle(layer, feature) : layer.name,
    });
  });

  // Scelto il periodo, si propongono gli anni (si possono correggere).
  const col = (name: string) => fields.findIndex((f) => f.name === name);
  const setYear = (name: string, year: number | null) => {
    const i = col(name);
    if (i >= 0) $<HTMLInputElement>(`#f${i}`, sheet).value = year == null ? '' : String(year);
  };
  for (const [periodField, from, to] of [['period', true, true], ['period_from', true, false], ['period_to', false, true]] as const) {
    const i = col(periodField);
    if (i < 0) continue;
    $<HTMLSelectElement>(`#f${i}`, sheet).addEventListener('change', (ev) => {
      const p = PERIODS.find((x) => x.name === (ev.target as HTMLSelectElement).value);
      if (!p) return;
      if (from) setYear('year_from', p.from);
      if (to) setYear('year_to', p.to);
    });
  }

  // Foto scattate in questa scheda: se la scheda si chiude senza salvare, o la foto viene
  // rifatta, quelle rimaste senza scheda si tolgono (altrimenti restavano in coda e venivano
  // inviate alla sincronizzazione, collegate a nulla).
  const projectKey = current?.key;
  const taken: string[] = [];
  let keep: string[] = [];
  whenSheetCloses(() => {
    if (!projectKey) return;
    for (const path of taken) if (!keep.includes(path)) void files.remove(projectKey, path).catch(() => undefined);
  });

  const buildStampInfo = (): PhotoStampInfo => {
    const crsCode = currentCrs();
    const crsInfo = crsCode != null ? crsSystem(crsCode) : undefined;
    const g = (feature?.geometry ?? geometry) as { Point?: { x: number; y: number } } | undefined;
    const lon = g?.Point?.x ?? gps?.lngLat[0] ?? null;
    const lat = g?.Point?.y ?? gps?.lngLat[1] ?? null;
    const eleCol = fields.findIndex((f) => coordRole(f) === 'elevation');
    const eleInput = eleCol >= 0 ? Number(sheet.querySelector<HTMLInputElement>(`#f${eleCol}`)?.value.replace(',', '.')) : NaN;
    const elevation = Number.isFinite(eleInput) ? eleInput : (gps ? gpsElevation(gps) : null);
    return {
      project: current?.title ?? 'RETROFIELD',
      label: feature ? featureTitle(layer, feature) : layer.name,
      crsShort: crsInfo?.short ?? 'WGS84',
      easting: coords?.easting ?? null,
      northing: coords?.northing ?? null,
      elevation,
      lon,
      lat,
      headingDeg: magneticHeading(),
      headingRef: 'M',
      timestampMs: Date.now(),
    };
  };
  sheet.querySelectorAll<HTMLInputElement>('[data-photo-stamp]').forEach((cb) => {
    cb.onchange = () => {
      setPhotoStampEnabled(cb.checked);
      sheet.querySelectorAll<HTMLInputElement>('[data-photo-stamp]').forEach((o) => (o.checked = cb.checked));
    };
  });

  // Foto: anteprima di tutte le foto presenti (anche più d'una, separate da `;`), scatto,
  // aggiunta da galleria, timbro 1-bit + EXIF GPS, schizzo 1-bit, viewer 360° e rimozione singola.
  const splitPhotos = (v: string) => v.split(';').map((s) => s.trim()).filter(Boolean);
  sheet.querySelectorAll<HTMLElement>('.photo').forEach(async (box) => {
    const input = $<HTMLInputElement>(`#${box.dataset.for}`, sheet);
    const thumb = box.querySelector<HTMLElement>('.thumb')!;
    const show = async () => {
      const list = splitPhotos(input.value);
      if (!list.length) {
        thumb.innerHTML = 'No photo';
        return;
      }
      const items = await Promise.all(
        list.map(async (path, idx) => {
          const url = await photoUrl(path);
          return `<div class="photo-item">
            ${url ? `<img src="${url}" alt="">` : `<div class="muted" style="padding:12px">Photo not available offline</div>`}
            <div class="photo-item-actions">
              <button type="button" class="link" data-p-stamp="${idx}">Stamp</button>
              <button type="button" class="link" data-p-pano="${idx}">360°</button>
              <button type="button" class="link" data-p-sketch="${idx}">Sketch</button>
              <button type="button" class="link danger" data-p-del="${idx}">Remove</button>
            </div>
          </div>`;
        }),
      );
      thumb.innerHTML = `<div class="photo-gallery">${items.join('')}</div>`;
      thumb.querySelectorAll<HTMLElement>('[data-p-del]').forEach((b) => {
        b.onclick = async () => {
          const cur = splitPhotos(input.value);
          cur.splice(Number(b.dataset.pDel), 1);
          input.value = cur.join(';');
          await show();
        };
      });
      thumb.querySelectorAll<HTMLElement>('[data-p-stamp]').forEach((b) => {
        b.onclick = async () => {
          if (!current) return;
          const idx = Number(b.dataset.pStamp);
          const cur = splitPhotos(input.value);
          const rec = await files.get(current.key, cur[idx]);
          if (!rec?.blob) return toast('Photo not available offline');
          const stamped = await stampPhoto1Bit(rec.blob, await withPhotoFacts(buildStampInfo(), rec.blob));
          const newPath = `foto/${layer.id}_${Date.now()}_st.jpg`;
          await files.put({ project: current.key, path: newPath, blob: stamped, uploaded: false });
          taken.push(newPath);
          cur[idx] = newPath;
          input.value = cur.join(';');
          await show();
          toast('1-bit technical stamp + EXIF GPS applied');
        };
      });
      thumb.querySelectorAll<HTMLElement>('[data-p-pano]').forEach((b) => {
        b.onclick = async () => {
          if (!current) return;
          const idx = Number(b.dataset.pPano);
          const cur = splitPhotos(input.value);
          const rec = await files.get(current.key, cur[idx]);
          if (!rec?.blob) return toast('Photo not available offline');
          openPanoViewer(rec.blob, feature ? featureTitle(layer, feature) : layer.name);
        };
      });
      thumb.querySelectorAll<HTMLElement>('[data-p-sketch]').forEach((b) => {
        b.onclick = async () => {
          if (!current) return;
          const idx = Number(b.dataset.pSketch);
          const cur = splitPhotos(input.value);
          const oldPath = cur[idx];
          const rec = await files.get(current.key, oldPath);
          if (!rec?.blob) return toast('Photo not available offline');
          const drawn = await openPhotoSketch(rec.blob);
          if (!drawn) return;
          // Lo schizzo ridisegna l'immagine: posizione, data e fotocamera sono quelle della foto.
          const edited = await applyPhotoExif(drawn, exifOf(await withPhotoFacts(buildStampInfo(), rec.blob)));
          const newPath = `foto/${layer.id}_${Date.now()}_sk.jpg`;
          await files.put({ project: current.key, path: newPath, blob: edited, uploaded: false });
          taken.push(newPath);
          cur[idx] = newPath;
          input.value = cur.join(';');
          await show();
          toast('Sketch saved');
        };
      });
    };
    if (input.value) show();
    const onPickPhoto = async (ev: Event) => {
      const inp = ev.target as HTMLInputElement;
      const picked = Array.from(inp.files ?? []);
      if (!picked.length || !current) return;
      const cur = splitPhotos(input.value);
      const stampInfo = buildStampInfo();
      const useStamp = photoStampEnabled();
      for (const file of picked) {
        const info = await withPhotoFacts(stampInfo, file);
        const { blob: shrunk, isPano } = await shrinkPhoto(file);
        // Sui panorami 360° (rapporto 2:1, es. Gear 360 SM-C200) si scrivono i metadati EXIF GPS
        // senza dipingere la banda bianca sul polo inferiore della sfera (resta disponibile col tasto Stamp).
        const blob =
          useStamp && !isPano
            ? await stampPhoto1Bit(shrunk, info)
            : await applyPhotoExif(shrunk, exifOf(info));
        const ext = blob.type === 'image/jpeg' ? 'jpg' : (file.type.split('/')[1] || 'jpg').replace('jpeg', 'jpg');
        const path = `foto/${layer.id}_${Date.now()}_${Math.floor(Math.random() * 1000)}.${ext}`;
        await files.put({ project: current.key, path, blob, uploaded: false });
        taken.push(path);
        cur.push(path);
      }
      inp.value = '';
      input.value = cur.join(';');
      await show();
    };
    box.querySelectorAll<HTMLInputElement>('[data-photo]').forEach((inp) => {
      inp.onchange = onPickPhoto;
    });
  });

  // Due tocchi rapidi su «Save»: il secondo arrivava mentre il primo stava ancora salvando e
  // aggiungeva un secondo elemento uguale.
  let saving = false;
  $<HTMLFormElement>('#feature-form', sheet).onsubmit = async (ev) => {
    ev.preventDefault();
    if (saving) return;
    let attrs: Attr[];
    try {
      attrs = fields.map((f, i) => {
        const el = $<HTMLInputElement>(`#f${i}`, sheet);
        const attr = formToAttr(el.value, f.ty);
        const domain = domainFor(layer, f.name);
        const n = attrToJs(attr);
        if (domain?.kind === 'range' && typeof n === 'number' && (n < domain.min || n > domain.max))
          throw new Error(`${fieldLabel(f)}: ${n} is outside the range ${domain.min} – ${domain.max}`);
        return attr;
      });
    } catch (err) {
      haptic('warning');
      toast((err as Error).message);
      return;
    }
    // Una sincronizzazione finita mentre la scheda era aperta può aver cambiato i campi del layer.
    if (layer.dataset.fields !== fields) attrs = layer.dataset.fields.map((f) => attrs[fields.findIndex((x) => x.name === f.name)] ?? 'Null');
    saving = true;
    // Le foto che la scheda salvata cita restano (anche più foto separate da `;`).
    keep = attrs
      .map((a) => attrToJs(a))
      .filter((v): v is string => typeof v === 'string')
      .flatMap((v) => v.split(';').map((s) => s.trim()).filter(Boolean));
    if (feature) {
      feature.attrs = attrs;
    } else {
      layer.dataset.features.push({ id: nextFeatureId(layer), geometry: geometry ?? tableGeometry(layer, attrs), attrs });
    }
    refreshLayer(layer);
    if (layer.name === TOPO.points || layer.name === TOPO.codes) updateLinework();
    await persist();
    closeSheet();
    haptic('success');
    toast(feature ? 'Changes saved' : 'Feature added');
  };

  sheet.querySelector<HTMLElement>('#btn-stake')?.addEventListener('click', () => feature && startStake(layer.id, feature.id));
  sheet.querySelector<HTMLElement>('#btn-clino')?.addEventListener('click', () =>
    showClinometer((p) => {
      $<HTMLInputElement>(`#f${dipCols!.dd}`, sheet).value = String(p.dipDir);
      $<HTMLInputElement>(`#f${dipCols!.d}`, sheet).value = String(p.dip);
      toast(`Dip ${formatPlane(p)} written in the form: Save to keep it`);
    }),
  );
  if (feature) {
    $('#btn-del', sheet).onclick = async () => {
      if (!(await askConfirm(`Delete feature ${feature.id} from “${layer.name}”?`, 'Delete', true))) return;
      layer.dataset.features = layer.dataset.features.filter((f) => f !== feature);
      refreshLayer(layer);
      if (layer.name === TOPO.points || layer.name === TOPO.codes) updateLinework();
      await persist();
      closeSheet();
      toast('Feature deleted');
    };
    $('#btn-geom', sheet).onclick = () => {
      closeSheet();
      startDraw(layer.id, feature.id);
    };
    sheet.querySelector<HTMLElement>('#btn-cad')?.addEventListener('click', () => openCadTools(layer, feature));
  }
}

const COGO_POLY_LAYER: LayerSpec = {
  name: 'COGO Polygons',
  geometry: 'Polygon',
  fields: [
    { name: 'name', type: 'Text', alias: 'Name' },
    { name: 'area_m2', type: 'Double', alias: 'Area (m²)' },
    { name: 'perimeter_m', type: 'Double', alias: 'Perimeter (m)' },
    { name: 'source', type: 'Text', alias: 'Source' },
  ],
};

function planarBridge(geometry: unknown) {
  const crs = currentCrs();
  if (crs != null && !crsSystem(crs)?.geographic) {
    return {
      to: (x: number, y: number): [number, number] => {
        const p = fromWgs84(crs, x, y);
        return [p.x, p.y];
      },
      from: (e: number, n: number): [number, number] => {
        const p = toWgs84(crs, e, n);
        return [p.x, p.y];
      },
    };
  }
  const g = geometry as { Line?: { x: number; y: number }[][]; Polygon?: { x: number; y: number }[][][] } | undefined;
  const first = g?.Line?.[0]?.[0] ?? g?.Polygon?.[0]?.[0]?.[0] ?? { x: 12.5, y: 42.0 };
  const m = metresPerDegree(first.y);
  return {
    to: (x: number, y: number): [number, number] => [(x - first.x) * m.lon, (y - first.y) * m.lat],
    from: (e: number, n: number): [number, number] => [first.x + e / m.lon, first.y + n / m.lat],
  };
}

function shapeVertsLonLat(geometry: unknown): { kind: 'Polyline' | 'Polygon'; ring: [number, number][] } | null {
  const g = geometry as { Line?: { x: number; y: number }[][]; Polygon?: { x: number; y: number }[][][] } | undefined;
  if (g?.Line?.[0]?.length && g.Line[0].length >= 2) {
    return { kind: 'Polyline', ring: g.Line[0].map((p) => [p.x, p.y]) };
  }
  if (g?.Polygon?.[0]?.[0]?.length && g.Polygon[0][0].length >= 3) {
    const raw = g.Polygon[0][0].map((p) => [p.x, p.y] as [number, number]);
    const pts =
      raw.length > 1 && raw[0][0] === raw[raw.length - 1][0] && raw[0][1] === raw[raw.length - 1][1]
        ? raw.slice(0, -1)
        : raw;
    return { kind: 'Polygon', ring: pts };
  }
  return null;
}

function shapeMetrics(geometry: unknown): string {
  const s = shapeVertsLonLat(geometry);
  if (!s) return '';
  const P = planarBridge(geometry);
  const xy = s.ring.map(([x, y]) => P.to(x, y));
  if (s.kind === 'Polyline') {
    const len = polylineLength(xy);
    return `<div class="coords">${len.toFixed(2)} m · ${s.ring.length} vertices<small>Planar length (${esc(crsSystem(currentCrs() ?? 4326)?.short ?? 'WGS84')})</small></div>`;
  }
  const pm = cogoPolygonMetrics(xy.map(([e, n]) => ({ e, n, h: null })));
  if (!pm) return '';
  const areaStr = pm.areaM2 >= 10_000 ? `${pm.areaHa.toFixed(3)} ha (${Math.round(pm.areaM2)} m²)` : `${pm.areaM2.toFixed(1)} m²`;
  return `<div class="coords">${areaStr} · ${pm.perimeterM.toFixed(2)} m<small>Area · Perimeter (${s.ring.length} vertices)</small></div>`;
}

function openCadTools(layer: Layer, feature: { id: number; geometry: unknown; attrs: Attr[] }) {
  const s = shapeVertsLonLat(feature.geometry);
  if (!s || !current) return toast('Unsupported geometry');
  const title = featureTitle(layer, feature);
  const sheet = openSheet(`
    <div class="sheet-head"><div><div class="eyebrow">${esc(layer.name)}</div><h2>CAD Tools · ${esc(title)}</h2></div>
      <button class="icon-btn" data-close>${icon('x')}</button></div>
    <h3>Parallel Offset Polyline</h3>
    <div class="range">
      <div class="field"><label for="cad-off">Offset (+R / −L, m)</label><input id="cad-off" inputmode="decimal" value="2.00"></div>
      <div class="field"><label for="cad-name">New line name</label><input id="cad-name" value="${esc(`${title}-OFF`)}"></div>
    </div>
    <button class="btn primary wide" id="cad-do-off">${icon('plus')} Create parallel line in ${esc(TOPO.designLines)}</button>
    <h3 style="margin-top:14px">Geometry Actions</h3>
    <button class="btn wide" id="cad-rev">${icon('sync')} Reverse vertex direction (A ↔ B)</button>
    ${
      s.kind === 'Polyline'
        ? `<button class="btn wide" id="cad-to-poly" ${s.ring.length >= 3 ? '' : 'disabled'}>${icon('check')} Convert to closed Polygon (COGO Polygons)</button>`
        : `<button class="btn wide" id="cad-to-line">${icon('edit')} Extract boundary to ${esc(TOPO.designLines)}</button>`
    }
    <button class="btn wide" id="cad-back" style="margin-top:10px">Back to feature</button>`);
  sheet.querySelector<HTMLElement>('[data-close]')!.onclick = closeSheet;
  $('#cad-back', sheet).onclick = () => openForm(layer.id, feature.id);

  $('#cad-do-off', sheet).onclick = async () => {
    const off = Number($<HTMLInputElement>('#cad-off', sheet).value.replace(',', '.'));
    if (!Number.isFinite(off) || Math.abs(off) < 1e-6) return toast('Enter a non-zero offset distance (m)');
    const P = planarBridge(feature.geometry);
    const closedRing = s.kind === 'Polygon' ? [...s.ring, s.ring[0]] : s.ring;
    const pts: Point3[] = closedRing.map(([x, y]) => {
      const [e, n] = P.to(x, y);
      return { e, n, h: null };
    });
    const shifted = cogoOffsetPolyline(pts, off);
    if (shifted.length < 2) return toast('Offset collapsed geometry');
    const outVerts: [number, number][] = shifted.map((p) => P.from(p.e, p.n));
    const len = polylineLength(shifted.map((p) => [p.e, p.n]));
    const c = map.getCenter();
    const target =
      activeMap().layers.find((l) => l.name === TOPO.designLines) ??
      addProjectLayer(activeMap(), DESIGN_LINES_LAYER, [c.lng, c.lat]);
    const fid = nextFeatureId(target);
    const attrs: Attr[] = target.dataset.fields.map((f) => {
      if (f.name === 'name') return { Text: $<HTMLInputElement>('#cad-name', sheet).value.trim() || `${title}-OFF` };
      if (f.name === 'code') return { Text: 'OFFSET' };
      if (f.name === 'length_m') return { Float: Math.round(len * 1000) / 1000 };
      if (f.name === 'source') return { Text: `Offset ${off >= 0 ? '+' : ''}${off.toFixed(2)} m` };
      return 'Null';
    });
    target.dataset.features.push({ id: fid, geometry: fromVertices('Polyline', outVerts), attrs });
    await persist();
    await renderProject(false);
    closeSheet();
    toast(`Parallel line saved (${len.toFixed(2)} m) in ${TOPO.designLines}`);
  };

  $('#cad-rev', sheet).onclick = async () => {
    const rev = [...s.ring].reverse();
    feature.geometry = fromVertices(s.kind, rev);
    refreshLayer(layer);
    await persist();
    toast('Vertex direction reversed');
    openForm(layer.id, feature.id);
  };

  if (s.kind === 'Polyline') {
    $('#cad-to-poly', sheet).onclick = async () => {
      if (s.ring.length < 3) return;
      const P = planarBridge(feature.geometry);
      const pm = cogoPolygonMetrics(
        s.ring.map(([x, y]) => {
          const [e, n] = P.to(x, y);
          return { e, n, h: null };
        }),
      );
      if (!pm) return toast('Line does not form a valid polygon');
      const c = map.getCenter();
      const target =
        activeMap().layers.find((l) => l.name === COGO_POLY_LAYER.name) ??
        addProjectLayer(activeMap(), COGO_POLY_LAYER, [c.lng, c.lat]);
      const fid = nextFeatureId(target);
      const attrs: Attr[] = target.dataset.fields.map((f) => {
        if (f.name === 'name') return { Text: title };
        if (f.name === 'area_m2') return { Float: Math.round(pm.areaM2 * 1000) / 1000 };
        if (f.name === 'perimeter_m') return { Float: Math.round(pm.perimeterM * 1000) / 1000 };
        if (f.name === 'source') return { Text: `From ${layer.name}` };
        return 'Null';
      });
      target.dataset.features.push({ id: fid, geometry: fromVertices('Polygon', s.ring), attrs });
      await persist();
      await renderProject(false);
      closeSheet();
      toast(`Converted to Polygon (${pm.areaM2.toFixed(1)} m²)`);
    };
  } else {
    $('#cad-to-line', sheet).onclick = async () => {
      const ring = [...s.ring, s.ring[0]];
      const P = planarBridge(feature.geometry);
      const len = polylineLength(ring.map(([x, y]) => P.to(x, y)));
      const c = map.getCenter();
      const target =
        activeMap().layers.find((l) => l.name === TOPO.designLines) ??
        addProjectLayer(activeMap(), DESIGN_LINES_LAYER, [c.lng, c.lat]);
      const fid = nextFeatureId(target);
      const attrs: Attr[] = target.dataset.fields.map((f) => {
        if (f.name === 'name') return { Text: `${title}-BND` };
        if (f.name === 'code') return { Text: 'BOUNDARY' };
        if (f.name === 'length_m') return { Float: Math.round(len * 1000) / 1000 };
        if (f.name === 'source') return { Text: `Boundary from ${layer.name}` };
        return 'Null';
      });
      target.dataset.features.push({ id: fid, geometry: fromVertices('Polyline', ring), attrs });
      await persist();
      await renderProject(false);
      closeSheet();
      toast(`Boundary extracted (${len.toFixed(2)} m) to ${TOPO.designLines}`);
    };
  }
}

/// Foto ridotte a 2560 px sul lato lungo (4096 px per i panorami 360° 2:1), JPEG 85%: 1–2 MB
/// invece di 4–8, più rapide da inviare con poca rete. Se il telefono non riesce a leggerla, resta l'originale.
async function shrinkPhoto(file: File): Promise<{ blob: Blob; isPano: boolean }> {
  try {
    const img = await createImageBitmap(file);
    const isPano = isPanoramaSize(img.width, img.height);
    const maxDim = isPano ? 4096 : 2560;
    const scale = Math.min(1, maxDim / Math.max(img.width, img.height));
    if (scale === 1 && file.size < (isPano ? 5e6 : 2.5e6)) return { blob: file, isPano };
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(img.width * scale);
    canvas.height = Math.round(img.height * scale);
    canvas.getContext('2d')!.drawImage(img, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise<Blob | null>((r) => canvas.toBlob(r, 'image/jpeg', 0.85));
    return { blob: blob && blob.size < file.size ? blob : file, isPano };
  } catch {
    return { blob: file, isPano: false };
  }
}

/// Il titolo di una scheda (e l'etichetta dei GCP): nei layer topografici e in quelli senza
/// codice il nome del punto («P12»: il codice «MU» è lo stesso per molti punti), negli altri il
/// codice dell'elemento («2026-UR-001»), poi il nome.
export function featureTitle(layer: Layer, feature: { id: number; attrs: Attr[] }): string {
  const fields = layer.dataset.fields;
  const topo = (Object.values(TOPO) as string[]).includes(layer.name) || !fields.some((f) => f.name === 'code');
  for (const name of topo ? ['name', 'code'] : ['code', 'name']) {
    const col = fields.findIndex((f) => f.name === name);
    const v = col >= 0 ? attrToJs(feature.attrs[col]) : null;
    if ((typeof v === 'string' && v.trim()) || typeof v === 'number') return String(v).trim();
  }
  return `Feature ${feature.id}`;
}

/// Coordinate di un punto nel sistema del progetto, sotto il titolo della scheda (toccabili per aprire il convertitore multi-CRS).
function pointCoords(geometry: unknown): string {
  const p = (geometry as { Point?: { x: number; y: number } } | undefined)?.Point;
  if (!p) return '';
  const code = currentCrs();
  return `<div class="coords" style="cursor:pointer" title="Tap to open Multi-CRS converter">${esc(formatCoords(code, p.x, p.y))}<small>${esc(crsSystem(code ?? 4326)?.short ?? '')} · tap to convert</small></div>`;
}

/// Valore iniziale dei campi compilati da soli negli elementi nuovi: data, rilevatore,
/// numero progressivo (number/numero) e sacchetto (bag/sacchetto: «S12» → «S13»).
export function autoValue(field: { name: string; ty: string }, layer: Layer): string | number | null {
  const name = field.name;
  const col = layer.dataset.fields.findIndex((f) => f.name === name);
  if (/^(number|numero|n)$/i.test(name) && field.ty === 'Integer') {
    const nums = layer.dataset.features.map((f) => attrToJs(f.attrs[col])).filter((n): n is number => typeof n === 'number');
    return nums.length ? Math.max(...nums) + 1 : 1;
  }
  if (name === 'code' && field.ty === 'Text') return nextCode(layer);
  // Il sacchetto collegato: si propone l'ultimo creato (i reperti di solito vanno lì).
  if (RELATIONS[name] === 'Bags') return relationCodes(name)?.[0] ?? null;
  if (/^sacchetto$/i.test(name)) {
    const last = [...layer.dataset.features].sort((a, b) => b.id - a.id).map((f) => attrToJs(f.attrs[col])).find((v) => v != null && v !== '');
    const m = String(last ?? '').match(/^(.*?)(\d+)$/);
    if (m) return `${m[1]}${String(Number(m[2]) + 1).padStart(m[2].length, '0')}`;
    return null;
  }
  // `data` e `rilevatore`: i progetti creati quando l'app era in italiano.
  if (name === AUTO_DATE_FIELD || name === 'data') return new Date().toISOString().slice(0, 10);
  if (name === AUTO_AUTHOR_FIELD || name === 'rilevatore') return loadSettings().user || null;
  return null;
}

// --- coordinate e quota compilate da sole -----------------------------------

type CoordRole = 'easting' | 'northing' | 'elevation' | 'area';

/// Campi numerici chiamati easting/est, northing/nord, elevation/quota.
export function coordRole(f: { name: string; ty: string }): CoordRole | null {
  if (f.ty !== 'Double' && f.ty !== 'Integer') return null;
  if (/^(easting|est)$/i.test(f.name)) return 'easting';
  if (/^(northing|nord)$/i.test(f.name)) return 'northing';
  if (/^(elevation|quota)$/i.test(f.name)) return 'elevation';
  if (/^(area_m2|superficie_m2)$/i.test(f.name) && f.ty === 'Double') return 'area';
  return null;
}

/// Est e Nord di un punto nel sistema del progetto (al millimetro); null se non è un punto
/// o se il sistema non è metrico.
export function autoCoords(geometry: unknown): { easting: number; northing: number } | null {
  const p = (geometry as { Point?: { x: number; y: number } } | undefined)?.Point;
  const code = currentCrs();
  if (!p || code == null || crsSystem(code)?.geographic) return null;
  const c = fromWgs84(code, p.x, p.y);
  return { easting: Math.round(c.x * 1000) / 1000, northing: Math.round(c.y * 1000) / 1000 };
}

/// Quota sul livello del mare del punto messo «al GPS». L'iPhone sembra dare già la quota sul
/// livello del mare (da verificare su un punto noto); gli altri dispositivi danno quella
/// ellissoidica, a cui si toglie il geoide EGM2008.
export function elevationFromGps(altitude: number | null, lon: number, lat: number): number | null {
  if (altitude == null) return null;
  if (altitudeIsSeaLevel()) return Math.round(altitude * 100) / 100;
  const n = geoidUndulation(lon, lat);
  return n == null ? null : Math.round((altitude - n) * 100) / 100;
}

export const altitudeIsSeaLevel = () => /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

/// Quota sul mare di una posizione, del ricevitore (a terra, senza palina) o del telefono.
export function gpsElevation(g: { lngLat: [number, number]; altitude: number | null; fix: Fix | null }): number | null {
  return g.fix ? receiverElevation(g.fix.h_ell, g.fix.h_msl, ...g.lngLat) : elevationFromGps(g.altitude, ...g.lngLat);
}

/// Porta il mirino sulla posizione GPS (del ricevitore esterno, se collegato) e la ricorda.
export function jumpToGps() {
  if (!gps || mode.kind !== 'draw') return;
  setState({ waitingForGps: false });
  const centre = onMap(gps.lngLat);
  setState({ gpsSnap: { lngLat: [...gps.lngLat], centre, altitude: gps.altitude, accuracy: gps.accuracy, fix: gps.fix } });
  map.jumpTo({ center: centre, zoom: Math.max(map.getZoom(), 18) });
}
