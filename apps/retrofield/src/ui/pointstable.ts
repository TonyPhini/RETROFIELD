import { shareFiles } from '../export';
import { toPenzd } from '../pointsio';
import { type Layer } from '../rgis';

import { $, esc, icon } from './dom';
import { startDraw } from './draw';
import { autoCoords, openForm } from './form';
import { closeSheet, openSheet, toast } from './sheet';
import { startStake } from './stake';
import { current, findLayer } from './state';
import { attrOf } from './survey';

// --- tabella dei punti del rilievo 2.0 (Point Manager con chip filtro, riepilogo, stakeout diretto ed export filtrato) ---

type SortKey = 'time' | 'name' | 'code' | 'e' | 'n' | 'h' | 'q';

/// Ricerca, filtro rapido e ordinamento restano fra un'apertura e l'altra (durante la sessione).
const view: { q: string; chip: string; sort: SortKey; desc: boolean } = { q: '', chip: '', sort: 'time', desc: true };

interface Row {
  id: number;
  name: string;
  code: string;
  baseCode: string;
  description: string;
  e: number | null;
  n: number | null;
  h: number | null;
  sol: string;
  sh: number | null;
}

const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

function rows(layer: Layer): Row[] {
  return layer.dataset.features.map((f) => {
    const auto = autoCoords(f.geometry);
    const baseCode = String(attrOf(layer, f, 'code') ?? '').trim().toUpperCase();
    const code = [attrOf(layer, f, 'code'), attrOf(layer, f, 'line'), attrOf(layer, f, 'ctrl')].filter((v) => v != null && v !== '').join(' ');
    return {
      id: f.id,
      name: String(attrOf(layer, f, 'name') ?? f.id),
      code,
      baseCode,
      description: String(attrOf(layer, f, 'description') ?? ''),
      e: num(attrOf(layer, f, 'easting')) ?? auto?.easting ?? null,
      n: num(attrOf(layer, f, 'northing')) ?? auto?.northing ?? null,
      h: num(attrOf(layer, f, 'elevation')),
      sol: String(attrOf(layer, f, 'gnss_sol') ?? ''),
      sh: num(attrOf(layer, f, 'gnss_sh')),
    };
  });
}

/// Confronto «naturale»: P2 prima di P10.
const natural = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

function sorted(list: Row[]): Row[] {
  const k = view.sort;
  const val = (r: Row): string | number | null =>
    k === 'time' ? r.id : k === 'name' ? r.name : k === 'code' ? r.code : k === 'e' ? r.e : k === 'n' ? r.n : k === 'h' ? r.h : r.sh;
  const out = [...list].sort((a, b) => {
    const x = val(a);
    const y = val(b);
    // I vuoti sempre in fondo, in qualunque verso.
    if (x == null || x === '') return y == null || y === '' ? 0 : 1;
    if (y == null || y === '') return -1;
    const c = typeof x === 'number' && typeof y === 'number' ? x - y : natural.compare(String(x), String(y));
    return view.desc ? -c : c;
  });
  return out;
}

function matches(r: Row, q: string, chip: string) {
  if (chip === '__FIX__' && r.sol.toLowerCase() !== 'fix') return false;
  if (chip && chip !== '__FIX__' && r.baseCode !== chip) return false;
  if (!q) return true;
  const t = q.toUpperCase();
  return r.name.toUpperCase().includes(t) || r.code.toUpperCase().includes(t) || r.description.toUpperCase().includes(t);
}

const fmt = (v: number | null, d = 3) => (v == null ? '' : v.toFixed(d));
const quality = (r: Row) => {
  if (!r.sol) return '';
  const cls = r.sol === 'fix' ? 'good' : ['float', 'dgps', 'external'].includes(r.sol) ? 'fair' : 'poor';
  return `<span class="q ${cls}">${esc(r.sol.toUpperCase())}${r.sh != null ? ` ${(r.sh * 100).toFixed(1)}` : ''}</span>`;
};

const COLS: [SortKey, string, boolean][] = [
  ['name', 'Point', false],
  ['code', 'Code', false],
  ['e', 'E', true],
  ['n', 'N', true],
  ['h', 'H', true],
  ['q', 'Quality (cm)', false],
];

export function showPointsTable(layerId: number) {
  const layer = findLayer(layerId);
  const all = rows(layer);

  // Calcola statistiche sintetiche (quote min/max e % FIX) e codici più frequenti per i chip filtro.
  const hs = all.map((r) => r.h).filter((h): h is number => h != null);
  const fixCount = all.filter((r) => r.sol.toLowerCase() === 'fix').length;
  const gnssCount = all.filter((r) => r.sol !== '').length;
  const codeCounts = new Map<string, number>();
  for (const r of all) if (r.baseCode) codeCounts.set(r.baseCode, (codeCounts.get(r.baseCode) ?? 0) + 1);
  const topCodes = [...codeCounts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 8);
  // Se il chip salvato non esiste in questo layer, resetta a All
  if (view.chip && view.chip !== '__FIX__' && !codeCounts.has(view.chip)) view.chip = '';
  if (view.chip === '__FIX__' && !fixCount) view.chip = '';

  const summaryBits = [
    `${all.length} pts`,
    hs.length ? `H ${Math.min(...hs).toFixed(2)}–${Math.max(...hs).toFixed(2)} m` : '',
    gnssCount ? `FIX ${fixCount}/${gnssCount} (${Math.round((fixCount / gnssCount) * 100)}%)` : '',
  ]
    .filter(Boolean)
    .join(' · ');

  const chipsHtml =
    topCodes.length || fixCount
      ? `<div class="code-chips pt-chips" id="pt-chips">
          <button type="button" data-ptchip="" class="${view.chip === '' ? 'on' : ''}">All (${all.length})</button>
          ${fixCount ? `<button type="button" data-ptchip="__FIX__" class="${view.chip === '__FIX__' ? 'on' : ''}">FIX (${fixCount})</button>` : ''}
          ${topCodes.map(([c, n]) => `<button type="button" data-ptchip="${esc(c)}" class="${view.chip === c ? 'on' : ''}">${esc(c)} (${n})</button>`).join('')}
        </div>`
      : '';

  const sheet = openSheet(
    `<div class="sheet-head"><div><div class="eyebrow">${esc(summaryBits)}</div><h2>${esc(layer.name)}</h2></div>
      <button class="icon-btn" data-close>${icon('x')}</button></div>
    <div class="pt-tools">
      <input id="pt-q" type="search" placeholder="Search name, code, description" value="${esc(view.q)}" autocapitalize="characters" autocorrect="off">
      <select id="pt-sort" aria-label="Sort">
        <option value="time">Newest</option><option value="time-asc">Oldest</option>
        <option value="name">Name</option><option value="code">Code</option><option value="h">Elevation</option><option value="q">Precision</option>
      </select>
    </div>
    ${chipsHtml}
    <div class="pt-wrap"><table class="pts"><thead><tr>${COLS.map(([k, label, isNum]) => `<th data-sort="${k}" style="${isNum ? 'text-align:right' : ''}"><button>${label}</button></th>`).join('')}<th></th></tr></thead>
      <tbody id="pt-body"></tbody></table></div>
    <p class="pt-count" id="pt-count"></p>
    <div class="photo-btns">
      <button class="btn" id="pt-export" ${all.length ? '' : 'disabled'}>${icon('check')} Export CSV</button>
      <button class="btn primary" id="pt-new">${icon('locate')} Measure points</button>
    </div>`,
    true,
  );
  sheet.querySelector<HTMLElement>('[data-close]')!.onclick = closeSheet;
  const q = $<HTMLInputElement>('#pt-q', sheet);
  const sortSel = $<HTMLSelectElement>('#pt-sort', sheet);
  const syncSelect = () => {
    sortSel.value = view.sort === 'time' ? (view.desc ? 'time' : 'time-asc') : view.sort;
    if (!sortSel.value) sortSel.selectedIndex = -1;
  };
  let lastFiltered: Row[] = [];
  const render = () => {
    const list = sorted(all.filter((r) => matches(r, view.q.trim(), view.chip)));
    lastFiltered = list;
    $('#pt-body', sheet).innerHTML = list
      .map(
        (r) => `<tr data-row="${r.id}"><td><b>${esc(r.name)}</b></td><td>${esc(r.code)}</td>
          <td class="num">${fmt(r.e)}</td><td class="num">${fmt(r.n)}</td><td class="num">${fmt(r.h)}</td><td>${quality(r)}</td>
          <td class="pt-act"><button type="button" class="pt-stake-btn" data-ptstake="${r.id}" aria-label="Stake out ${esc(r.name)}" title="Stake out">${icon('locate')}</button></td></tr>`,
      )
      .join('');
    $('#pt-count', sheet).textContent =
      list.length === all.length
        ? all.length
          ? 'Tap a point to edit, or tap ⊕ to stake out directly.'
          : 'No points yet.'
        : `${list.length} of ${all.length} points`;
    sheet.querySelectorAll<HTMLElement>('th[data-sort]').forEach((th) => th.classList.toggle('sorted', th.dataset.sort === view.sort));
    sheet.querySelectorAll<HTMLElement>('[data-ptchip]').forEach((b) => b.classList.toggle('on', (b.dataset.ptchip ?? '') === view.chip));
    sheet.querySelectorAll<HTMLElement>('[data-row]').forEach((tr) => {
      tr.onclick = () => openForm(layer.id, Number(tr.dataset.row));
    });
    sheet.querySelectorAll<HTMLElement>('[data-ptstake]').forEach((btn) => {
      btn.onclick = (ev) => {
        ev.stopPropagation();
        startStake(layer.id, Number(btn.dataset.ptstake));
      };
    });
  };
  sheet.querySelectorAll<HTMLElement>('[data-ptchip]').forEach((b) => {
    b.onclick = () => {
      const next = b.dataset.ptchip ?? '';
      view.chip = view.chip === next ? '' : next;
      render();
    };
  });
  q.oninput = () => {
    view.q = q.value;
    render();
  };
  sortSel.onchange = () => {
    const v = sortSel.value;
    view.sort = (v === 'time-asc' ? 'time' : v) as SortKey;
    // Ultimi misurati in alto; nomi e codici dalla A; quote dalla più alta; precisione dalla migliore.
    view.desc = v === 'time' || v === 'h';
    render();
  };
  sheet.querySelectorAll<HTMLElement>('th[data-sort]').forEach((th) => {
    th.onclick = () => {
      const k = th.dataset.sort as SortKey;
      if (view.sort === k) view.desc = !view.desc;
      else {
        view.sort = k;
        view.desc = k === 'h';
      }
      syncSelect();
      render();
    };
  });
  $('#pt-export', sheet).onclick = async () => {
    const valid = lastFiltered.filter((r) => r.e != null && r.n != null);
    if (!valid.length) return toast('No points with coordinates to export');
    const csv = toPenzd(
      valid.map((r) => ({ name: r.name, e: r.e!, n: r.n!, h: r.h, code: r.code, description: r.description })),
    );
    const safe = `${current?.title ?? 'retrofield'}-${layer.name}${view.chip ? `-${view.chip.replace(/[^\w]/g, '')}` : ''}`
      .replace(/[^\p{L}\p{N}_. -]/gu, '_')
      .trim();
    const out = await shareFiles([new File([csv], `${safe}-penzd.csv`, { type: 'text/csv' })]);
    if (out === 'downloaded') toast(`${valid.length} points exported (PENZD CSV)`);
  };
  $('#pt-new', sheet).onclick = () => {
    closeSheet();
    startDraw(layer.id);
  };
  syncSelect();
  render();
}
