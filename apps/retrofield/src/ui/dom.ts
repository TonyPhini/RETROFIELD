// Primo modulo caricato (non importa altri moduli dell'interfaccia): crea la struttura della
// pagina, che ui/map e i pulsanti degli altri moduli trovano già pronta.
import 'maplibre-gl/dist/maplibre-gl.css';
import '../style.css';

// --- icone (tratto 2px, 24×24) --------------------------------------------

const ICONS: Record<string, string> = {
  menu: '<path d="M4 6h16M4 12h16M4 18h16"/>',
  layers: '<path d="M12 2 2 7l10 5 10-5-10-5z"/><path d="m2 17 10 5 10-5"/><path d="m2 12 10 5 10-5"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  locate: '<circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3"/><circle cx="12" cy="12" r="7"/>',
  sync: '<path d="M21 12a9 9 0 0 1-15.5 6.3L3 16"/><path d="M3 21v-5h5"/><path d="M3 12a9 9 0 0 1 15.5-6.3L21 8"/><path d="M21 3v5h-5"/>',
  camera: '<path d="M14.5 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3z"/><circle cx="12" cy="13" r="3"/>',
  check: '<path d="M20 6 9 17l-5-5"/>',
  x: '<path d="M18 6 6 18M6 6l12 12"/>',
  undo: '<path d="M3 7v6h6"/><path d="M21 17a9 9 0 0 0-15-6.7L3 13"/>',
  trash: '<path d="M3 6h18M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6M10 11v6M14 11v6M9 6V4h6v2"/>',
  pin: '<path d="M20 10c0 6-8 12-8 12s-8-6-8-12a8 8 0 0 1 16 0z"/><circle cx="12" cy="10" r="3"/>',
  edit: '<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/>',
};

export const icon = (name: string) =>
  `<svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="square" stroke-linejoin="miter">${ICONS[name]}</svg>`;

export const esc = (s: unknown) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

export const $ = <T extends HTMLElement = HTMLElement>(sel: string, root: ParentNode = document) =>
  root.querySelector(sel) as T;

// --- interfaccia di base ---------------------------------------------------

document.querySelector<HTMLDivElement>('#app')!.innerHTML = `
  <header class="topbar">
    <button class="icon-btn" id="btn-projects" aria-label="Projects">${icon('menu')}</button>
    <div class="title"><div id="title">RETROFIELD</div><div id="subtitle" class="muted">No project open</div></div>
    <button class="icon-btn sync" id="btn-sync" aria-label="Sync">${icon('sync')}<span id="badge" class="badge" hidden></span></button>
  </header>
  <div id="survey-status" class="survey-status" hidden></div>
  <div id="map"></div>
  <div id="crosshair" hidden><span></span></div>
  <div id="gps-chip" class="chip" hidden></div>
  <div id="track-bar" class="track-bar" hidden></div>
  <nav class="bottombar" id="bottombar">
    <button id="btn-layers">${icon('layers')}<span>Layer</span></button>
    <button id="btn-add" class="primary">${icon('plus')}<span>Add</span></button>
    <button id="btn-points" hidden>${icon('edit')}<span>Points</span></button>
    <button id="btn-gps">${icon('locate')}<span>GPS</span></button>
  </nav>
  <nav class="bottombar draw" id="drawbar" hidden></nav>
  <div id="scrim" hidden></div>
  <section id="sheet" class="sheet" hidden></section>
  <div id="toast" role="status" hidden></div>
`;
