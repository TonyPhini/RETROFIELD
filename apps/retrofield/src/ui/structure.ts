import { fieldLabel } from '../rgis';
import {
  addField,
  addLayer as addProjectLayer,
  PROFILES,
  AUTO_AUTHOR_FIELD,
  AUTO_DATE_FIELD,
  newProject,
  TEMPLATES,
  type FieldSpec,
  type FieldType,
  type GeometryKind,
  type TemplateId,
} from '../newproject';
import { crsSystem, setProjectCrs, suggestCrs, SYSTEMS } from '../geodesy';
import { projects, type LocalProject } from '../store';

import { $, esc, icon } from './dom';
import { persist } from './form';
import { renderProject } from './layers';
import { map } from './map';
import { profile } from './profile';
import { clone, openProject } from './projects';
import { closeSheet, openSheet, toast } from './sheet';
import { activeMap, current, findLayer, gps } from './state';

// --- progetto nuovo e struttura (layer e campi) -----------------------------

export function showNewProject() {
  // Prima i modelli del profilo (il primo già scelto), poi gli altri.
  const mine = PROFILES[profile()].templates;
  const others = (Object.keys(TEMPLATES) as TemplateId[]).filter((id) => !mine.includes(id));
  const item = (id: TemplateId, checked: boolean) => `<li><label><input type="radio" name="tpl" value="${id}"${checked ? ' checked' : ''}>
        <span>${esc(TEMPLATES[id].label)}<br><small>${esc(TEMPLATES[id].description)}</small></span></label></li>`;
  const options = mine.map((id, i) => item(id, i === 0)).join('') +
    (others.length ? `</ul><details class="settings"><summary>Other templates</summary><ul class="list toggles">${others.map((id) => item(id, false)).join('')}</ul></details><ul class="list toggles">` : '');
  const sheet = openSheet(
    `<div class="sheet-head"><h2>New project</h2><button class="icon-btn" data-close>${icon('x')}</button></div>
    <form id="new-project-form">
      <div class="field"><label for="np-name">Name</label><input id="np-name" required placeholder="Sutri survey 2026"></div>
      <h3>Template · ${esc(PROFILES[profile()].label)}</h3>
      <ul class="list toggles">${options}</ul>
      <div class="field"><label for="np-crs">Coordinate reference system</label><select id="np-crs">
        <option value="auto">Automatic: RDN2008 / UTM zone (recommended in Italy)</option>
        ${SYSTEMS.map((s) => `<option value="${s.code}">${esc(s.name)}</option>`).join('')}
      </select></div>
      <div class="field"><label for="np-epsg">…or any EPSG code<small>optional, e.g. 2154 or 27700; you can also search later in Layers → CRS</small></label><input id="np-epsg" inputmode="numeric" autocomplete="off" placeholder="EPSG code"></div>
      <p class="muted">The map starts at your GPS position (or where you are looking) with satellite imagery.
      You can change layers and fields later, from Layers → Edit layers and fields.</p>
      <button class="btn primary wide" type="submit">${icon('check')} Create</button>
    </form>`,
    true,
  );
  sheet.querySelector<HTMLElement>('[data-close]')!.onclick = closeSheet;
  $<HTMLFormElement>('#new-project-form', sheet).onsubmit = async (ev) => {
    ev.preventDefault();
    const name = $<HTMLInputElement>('#np-name', sheet).value.trim();
    if (!name) return toast('Give the project a name');
    const template = ($<HTMLInputElement>('input[name=tpl]:checked', sheet).value as TemplateId) ?? 'points';
    const c = map.getCenter();
    const center: [number, number] = gps ? gps.lngLat : [c.lng, c.lat];
    const project = newProject(name, template, center);
    const crsChoice = $<HTMLSelectElement>('#np-crs', sheet).value;
    const typed = $<HTMLInputElement>('#np-epsg', sheet).value.trim().replace(/^epsg:\s*/i, '');
    if (typed && !crsSystem(Number(typed))) return toast(`EPSG:${typed} is not available: search by name in Layers → CRS`, 5000);
    setProjectCrs(project, typed ? Number(typed) : crsChoice === 'auto' ? suggestCrs(center[0], center[1]) : Number(crsChoice));
    const p: LocalProject = {
      key: `loc:${Date.now()}`,
      title: name,
      base: clone(project),
      local: project,
      edits: 0,
      updated: Date.now(),
    };
    await projects.put(p);
    await openProject(p);
    if (!gps) map.jumpTo({ center, zoom: Math.max(map.getZoom(), 15) });
    closeSheet();
    toast(`Created “${name}”. Use the sync button to share it.`, 5000);
  };
}

const TYPE_LABELS: Record<FieldType | 'Foto', string> = {
  Text: 'Text',
  Integer: 'Whole number',
  Double: 'Decimal number',
  Boolean: 'Yes / no',
  Foto: 'Photo',
};
const GEOMETRY_LABELS: Record<GeometryKind, string> = { Point: 'Points', Polyline: 'Lines', Polygon: 'Polygons' };

/// Una modifica di struttura: si salva, si ridisegna e si conta come modifica da sincronizzare.
async function structureChanged(message: string) {
  await persist();
  await renderProject(false);
  toast(message);
  showStructure();
}

export function showStructure() {
  if (!current) return;
  const layers = activeMap().layers.filter((l) => l.dataset.geometry_type !== 'None');
  const sheet = openSheet(
    `<div class="sheet-head"><div><div class="eyebrow">${esc(current.title)}</div><h2>Layers and fields</h2></div>
      <button class="icon-btn" data-close>${icon('x')}</button></div>
    <ul class="list cards">${layers
      .map(
        (l) => `<li><button data-layer-fields="${l.id}"><span>${esc(l.name)}</span>
          <small>${GEOMETRY_LABELS[l.dataset.geometry_type as GeometryKind] ?? l.dataset.geometry_type} ·
          ${l.dataset.fields.map((f) => esc(fieldLabel(f))).join(', ') || 'no fields'}</small></button>
          <div class="row-actions"><button class="link" data-add-field="${l.id}">+ Field</button></div></li>`,
      )
      .join('')}</ul>
    <button class="btn primary wide" id="btn-add-layer">${icon('plus')} New layer</button>
    <p class="muted">Structure changes sync like any other change and also apply in RustGIS.
    Existing fields can't be deleted here, so no recorded data is lost.</p>`,
    true,
  );
  sheet.querySelector<HTMLElement>('[data-close]')!.onclick = closeSheet;
  $('#btn-add-layer', sheet).onclick = showNewLayer;
  sheet.querySelectorAll<HTMLElement>('[data-add-field]').forEach((b) => {
    b.onclick = () => showNewField(Number(b.dataset.addField));
  });
  sheet.querySelectorAll<HTMLElement>('[data-layer-fields]').forEach((b) => {
    b.onclick = () => showNewField(Number(b.dataset.layerFields));
  });
}

function showNewLayer() {
  const sheet = openSheet(
    `<div class="sheet-head"><h2>New layer</h2><button class="icon-btn" data-close>${icon('x')}</button></div>
    <form id="new-layer-form">
      <div class="field"><label for="nl-name">Name</label><input id="nl-name" required placeholder="Walls"></div>
      <div class="field"><label for="nl-geom">Type</label><select id="nl-geom">
        ${(Object.keys(GEOMETRY_LABELS) as GeometryKind[]).map((g) => `<option value="${g}">${GEOMETRY_LABELS[g]}</option>`).join('')}
      </select></div>
      <label class="check"><input type="checkbox" id="nl-common" checked> Add description, date, surveyor and photo</label>
      <button class="btn primary wide" type="submit">${icon('check')} Create layer</button>
    </form>`,
  );
  sheet.querySelector<HTMLElement>('[data-close]')!.onclick = showStructure;
  $<HTMLFormElement>('#new-layer-form', sheet).onsubmit = async (ev) => {
    ev.preventDefault();
    const name = $<HTMLInputElement>('#nl-name', sheet).value.trim();
    if (!name) return toast('Give the layer a name');
    if (activeMap().layers.some((l) => l.name.toLowerCase() === name.toLowerCase())) return toast(`A layer called “${name}” already exists`);
    const common: FieldSpec[] = $<HTMLInputElement>('#nl-common', sheet).checked
      ? [
          { name: 'description', type: 'Text', alias: 'Description' },
          { name: AUTO_DATE_FIELD, type: 'Text', alias: 'Date' },
          { name: AUTO_AUTHOR_FIELD, type: 'Text', alias: 'Surveyor' },
          { name: 'photo', type: 'Text', alias: 'Photo' },
        ]
      : [];
    addProjectLayer(activeMap(), {
      name,
      geometry: $<HTMLSelectElement>('#nl-geom', sheet).value as GeometryKind,
      fields: [{ name: 'name', type: 'Text', alias: 'Name' }, ...common],
    });
    await structureChanged(`Layer “${name}” created`);
  };
}

function showNewField(layerId: number) {
  const layer = findLayer(layerId);
  const sheet = openSheet(
    `<div class="sheet-head"><div><div class="eyebrow">${esc(layer.name)}</div><h2>New field</h2></div>
      <button class="icon-btn" data-close>${icon('x')}</button></div>
    <form id="new-field-form">
      <div class="field"><label for="nf-label">Display name</label><input id="nf-label" required placeholder="State of preservation"></div>
      <div class="field"><label for="nf-type">Type</label><select id="nf-type">
        ${(Object.keys(TYPE_LABELS) as (keyof typeof TYPE_LABELS)[]).map((t) => `<option value="${t}">${TYPE_LABELS[t]}</option>`).join('')}
      </select></div>
      <div class="field" id="nf-values-box"><label for="nf-values">Value list<small>one per line, optional</small></label>
        <textarea id="nf-values" rows="4" placeholder="Good&#10;Fair&#10;Poor"></textarea></div>
      <div class="field" id="nf-range-box" hidden><label>Range<small>optional</small></label>
        <div class="range"><input id="nf-min" inputmode="decimal" placeholder="min"><input id="nf-max" inputmode="decimal" placeholder="max"></div></div>
      <button class="btn primary wide" type="submit">${icon('check')} Add field</button>
    </form>`,
  );
  sheet.querySelector<HTMLElement>('[data-close]')!.onclick = showStructure;
  const type = $<HTMLSelectElement>('#nf-type', sheet);
  const sync = () => {
    $('#nf-values-box', sheet).hidden = !['Text', 'Integer'].includes(type.value);
    $('#nf-range-box', sheet).hidden = !['Integer', 'Double'].includes(type.value);
  };
  type.onchange = sync;
  sync();
  $<HTMLFormElement>('#new-field-form', sheet).onsubmit = async (ev) => {
    ev.preventDefault();
    const alias = $<HTMLInputElement>('#nf-label', sheet).value.trim();
    if (!alias) return toast('Give the field a name');
    // Nome interno: minuscolo, senza accenti né spazi (come vuole RustGIS); i campi foto iniziano per "foto".
    let name = alias
      .normalize('NFD')
      .replace(/[̀-ͯ]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '');
    if (!name || /^[0-9]/.test(name)) name = `field_${name}`;
    const kind = type.value as keyof typeof TYPE_LABELS;
    if (kind === 'Foto' && !/^(foto|photo)(_.*|\d*)$/.test(name)) name = `photo_${name}`;
    const spec: FieldSpec = { name, alias, type: kind === 'Foto' ? 'Text' : kind };
    const lines = $<HTMLTextAreaElement>('#nf-values', sheet)
      .value.split('\n')
      .map((v) => v.trim())
      .filter(Boolean);
    if (lines.length && (kind === 'Text' || kind === 'Integer')) {
      if (kind === 'Integer' && lines.some((v) => !Number.isInteger(Number(v)))) return toast('A whole-number field needs whole numbers in its list');
      spec.values = lines.map((v) => [kind === 'Integer' ? Number(v) : v, v]);
    }
    const min = $<HTMLInputElement>('#nf-min', sheet).value.trim();
    const max = $<HTMLInputElement>('#nf-max', sheet).value.trim();
    if ((kind === 'Integer' || kind === 'Double') && (min || max)) {
      const lo = Number(min.replace(',', '.'));
      const hi = Number(max.replace(',', '.'));
      if (!min || !max || !Number.isFinite(lo) || !Number.isFinite(hi) || lo > hi) return toast('Enter a valid range: a minimum and a maximum, with the minimum not above the maximum');
      spec.range = [lo, hi];
    }
    try {
      addField(layer, spec);
    } catch (e) {
      return toast((e as Error).message, 5000);
    }
    await structureChanged(`Field “${alias}” added to “${layer.name}”`);
  };
}
