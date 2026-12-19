import { attrToJs, type Layer } from '../rgis';
import { equalArea, fisherMean, formatPlane, greatCircle, poleOf, type Plane } from '../geology';
import { shareFiles } from '../export';

import { $, esc, icon } from './dom';
import { closeSheet, openSheet, toast } from './sheet';
import { activeMap, findLayer } from './state';

// --- stereogramma (Schmidt, equiareale, emisfero inferiore) delle misure strutturali ---------

export const hasDips = (l: Layer) => {
  const n = l.dataset.fields.map((f) => f.name);
  return n.includes('dip_direction') && n.includes('dip');
};

export const dipLayers = () => activeMap().layers.filter(hasDips);

interface Measure {
  plane: Plane;
  kind: string;
}

function measures(layer: Layer): Measure[] {
  const idx = (n: string) => layer.dataset.fields.findIndex((f) => f.name === n);
  const [dd, d, k] = [idx('dip_direction'), idx('dip'), idx('kind')];
  const out: Measure[] = [];
  for (const f of layer.dataset.features) {
    const dipDir = attrToJs(f.attrs[dd]);
    const dip = attrToJs(f.attrs[d]);
    if (typeof dipDir !== 'number' || typeof dip !== 'number' || dip < 0 || dip > 90) continue;
    const kind = k >= 0 ? attrToJs(f.attrs[k]) : null;
    out.push({ plane: { dipDir, dip }, kind: kind == null ? '' : String(kind) });
  }
  return out;
}

const pt = ([x, y]: [number, number]) => `${x.toFixed(4)},${(-y).toFixed(4)}`;
const path = (pts: [number, number][]) => `M${pts.map(pt).join('L')}`;

/// SVG dello stereogramma (autonomo: si può anche esportare).
export function stereonetSvg(ms: Measure[], opts: { circles: boolean; poles: boolean; title: string; standalone?: boolean }): string {
  const grid = [30, 60].map((p) => `<circle r="${Math.hypot(...equalArea(0, p)).toFixed(4)}" class="grid"/>`).join('');
  const axes = `<path d="M-1,0L1,0M0,-1L0,1" class="grid"/>`;
  const gcs = opts.circles ? ms.map((m) => `<path d="${path(greatCircle(m.plane, 60))}" class="gc"/>`).join('') : '';
  const poles = opts.poles
    ? ms
        .map((m) => {
          const p = poleOf(m.plane);
          const [x, y] = equalArea(p.trend, p.plunge);
          return `<circle cx="${x.toFixed(4)}" cy="${(-y).toFixed(4)}" r="0.022" class="pole"/>`;
        })
        .join('')
    : '';
  const mean = fisherMean(ms.map((m) => m.plane));
  const meanSvg =
    mean && ms.length >= 2
      ? (() => {
          const p = poleOf(mean.plane);
          const [x, y] = equalArea(p.trend, p.plunge);
          return `<path d="${path(greatCircle(mean.plane, 90))}" class="mean"/><rect x="${(x - 0.028).toFixed(4)}" y="${(-y - 0.028).toFixed(4)}" width="0.056" height="0.056" class="meanpole"/>`;
        })()
      : '';
  const labels = `<text x="0" y="-1.05">N</text><text x="1.08" y="0.025">E</text><text x="0" y="1.11">S</text><text x="-1.08" y="0.025">W</text>`;
  return `<svg xmlns="http://www.w3.org/2000/svg" class="stereo" viewBox="-1.18 -1.18 2.36 2.36" role="img" aria-label="${esc(opts.title)}">
    ${opts.standalone ? `<style>.prim{fill:#fff;stroke:#000;stroke-width:.01}.grid{fill:none;stroke:#ccc;stroke-width:.004}.gc{fill:none;stroke:#555;stroke-width:.006;opacity:.85}.pole{fill:#e3001b}.mean{fill:none;stroke:#000;stroke-width:.014}.meanpole{fill:#000}text{font:.075px monospace;fill:#000;text-anchor:middle}</style>` : ""}
    <circle r="1" class="prim"/>${grid}${axes}${gcs}${poles}${meanSvg}${labels}</svg>`;
}

export function showStereonet(layerId?: number) {
  const layers = dipLayers();
  if (!layers.length) return toast('No layer with dip and dip direction fields');
  let layer = layerId != null ? findLayer(layerId) : layers[0];
  const opts = { circles: true, poles: true, kind: '' };
  const render = () => {
    const all = measures(layer);
    const kinds = [...new Set(all.map((m) => m.kind).filter(Boolean))].sort();
    const ms = opts.kind ? all.filter((m) => m.kind === opts.kind) : all;
    const mean = fisherMean(ms.map((m) => m.plane));
    const sheet = openSheet(
      `<div class="sheet-head"><div><div class="eyebrow">Equal area, lower hemisphere</div><h2>Stereonet</h2></div>
        <button class="icon-btn" data-close>${icon('x')}</button></div>
      <div class="pt-tools">
        ${layers.length > 1 ? `<select id="sn-layer">${layers.map((l) => `<option value="${l.id}"${l.id === layer.id ? ' selected' : ''}>${esc(l.name)}</option>`).join('')}</select>` : ''}
        <select id="sn-kind"><option value="">All structures (${all.length})</option>${kinds
          .map((k) => `<option value="${esc(k)}"${k === opts.kind ? ' selected' : ''}>${esc(k)} (${all.filter((m) => m.kind === k).length})</option>`)
          .join('')}</select>
      </div>
      ${stereonetSvg(ms, { circles: opts.circles, poles: opts.poles, title: `${layer.name} stereonet` })}
      <div class="stereo-legend"><span><i style="background:#555555"></i>planes</span><span><i style="background:var(--rosso)"></i>poles</span><span><i style="background:#000000"></i>mean (Fisher)</span></div>
      <ul class="list toggles">
        <li><label><input type="checkbox" id="sn-gc" ${opts.circles ? 'checked' : ''}><span>Great circles</span></label></li>
        <li><label><input type="checkbox" id="sn-poles" ${opts.poles ? 'checked' : ''}><span>Poles</span></label></li>
      </ul>
      <dl class="kv">
        <dt>Measurements</dt><dd>${ms.length}</dd>
        ${mean && ms.length >= 2 ? `<dt>Mean plane</dt><dd>${formatPlane(mean.plane)}</dd>
        <dt>Concentration k</dt><dd>${mean.k == null ? '–' : mean.k > 999 ? '> 999' : mean.k.toFixed(1)}</dd>
        <dt>Cone α95</dt><dd>${mean.a95 == null ? '–' : `${mean.a95.toFixed(1)}°`}</dd>` : ''}
      </dl>
      <button class="btn wide" id="sn-export">${icon('layers')} Export SVG</button>`,
      true,
    );
    sheet.querySelector<HTMLElement>('[data-close]')!.onclick = closeSheet;
    sheet.querySelector<HTMLSelectElement>('#sn-layer')?.addEventListener('change', (e) => {
      layer = findLayer(Number((e.target as HTMLSelectElement).value));
      opts.kind = '';
      render();
    });
    $<HTMLSelectElement>('#sn-kind', sheet).onchange = (e) => {
      opts.kind = (e.target as HTMLSelectElement).value;
      render();
    };
    $<HTMLInputElement>('#sn-gc', sheet).onchange = (e) => {
      opts.circles = (e.target as HTMLInputElement).checked;
      render();
    };
    $<HTMLInputElement>('#sn-poles', sheet).onchange = (e) => {
      opts.poles = (e.target as HTMLInputElement).checked;
      render();
    };
    $('#sn-export', sheet).onclick = async () => {
      const svg = stereonetSvg(ms, { circles: opts.circles, poles: opts.poles, title: `${layer.name} stereonet`, standalone: true });
      const name = `${layer.name.replace(/[^\p{L}\p{N}_-]+/gu, '_')}_stereonet${opts.kind ? `_${opts.kind}` : ''}.svg`;
      try {
        await shareFiles([new File([svg], name, { type: 'image/svg+xml' })]);
      } catch (err) {
        toast((err as Error).message);
      }
    };
  };
  render();
}
