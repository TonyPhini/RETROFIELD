// Relazione tecnica del rilievo in stile 1-bit Khimaira (HTML autonomo stampabile A4 / PDF)
// con planimetria SVG incorporata, metadati CRS/geodesia/convergenza/scala, riepilogo layer
// e tabella completa delle coordinate (logica pura senza DOM, verificata da Node).

import { geodeticFactors } from './crs_tools.ts';
import { crsSystem, fromWgs84 } from './geodesy.ts';
import { attrToJs, type Layer, type Project } from './rgis.ts';

const esc = (s: unknown) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

type Pt = { x: number; y: number };

function attr(layer: Layer, attrs: unknown[], name: string): string | number | boolean | null {
  const i = layer.dataset.fields.findIndex((f) => f.name.toLowerCase() === name.toLowerCase());
  return i >= 0 ? attrToJs(attrs[i] as never) : null;
}

/// Disegna una planimetria SVG 1-bit dei punti, linee e poligoni del progetto.
function planimetrySvg(
  pts: { x: number; y: number; label: string }[],
  lines: [number, number][][],
  polys: [number, number][][],
  width = 720,
  height = 360,
): string {
  const allX: number[] = [...pts.map((p) => p.x)];
  const allY: number[] = [...pts.map((p) => p.y)];
  for (const l of lines) for (const [x, y] of l) { allX.push(x); allY.push(y); }
  for (const p of polys) for (const [x, y] of p) { allX.push(x); allY.push(y); }
  if (!allX.length) {
    return `<svg viewBox="0 0 ${width} ${height}" width="100%" style="border:2px solid #000;background:#fff"><text x="${width / 2}" y="${height / 2}" text-anchor="middle" font-family="monospace" font-size="14">No spatial geometries in project</text></svg>`;
  }
  const minX = Math.min(...allX);
  const maxX = Math.max(...allX);
  const minY = Math.min(...allY);
  const maxY = Math.max(...allY);
  const pad = 34;
  const spanX = Math.max(1e-6, maxX - minX);
  const spanY = Math.max(1e-6, maxY - minY);
  const scale = Math.min((width - 2 * pad) / spanX, (height - 2 * pad) / spanY);
  const offX = (width - spanX * scale) / 2;
  const offY = (height - spanY * scale) / 2;
  const sx = (x: number) => offX + (x - minX) * scale;
  const sy = (y: number) => height - (offY + (y - minY) * scale);

  const polyEls = polys
    .map(
      (ring) =>
        `<polygon points="${ring.map(([x, y]) => `${sx(x).toFixed(1)},${sy(y).toFixed(1)}`).join(' ')}" fill="#eeeeee" stroke="#000000" stroke-width="1.4" />`,
    )
    .join('');
  const lineEls = lines
    .map(
      (l) =>
        `<polyline points="${l.map(([x, y]) => `${sx(x).toFixed(1)},${sy(y).toFixed(1)}`).join(' ')}" fill="none" stroke="#000000" stroke-width="1.6" />`,
    )
    .join('');
  const showLabels = pts.length <= 60;
  const ptEls = pts
    .map(
      (p) =>
        `<circle cx="${sx(p.x).toFixed(1)}" cy="${sy(p.y).toFixed(1)}" r="3.2" fill="#e3001b" stroke="#000000" stroke-width="1" />${
          showLabels
            ? `<text x="${(sx(p.x) + 5).toFixed(1)}" y="${(sy(p.y) - 4).toFixed(1)}" font-family="monospace" font-size="9" fill="#000">${esc(p.label.slice(0, 12))}</text>`
            : ''
        }`,
    )
    .join('');

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="100%" style="display:block;border:2px solid #000;background:#fff">
    <rect x="0" y="0" width="${width}" height="${height}" fill="#fff" />
    ${polyEls}${lineEls}${ptEls}
    <g transform="translate(${width - 36}, 28)">
      <polygon points="0,-14 6,6 0,2 -6,6" fill="#e3001b" stroke="#000" stroke-width="1" />
      <text x="0" y="18" text-anchor="middle" font-family="monospace" font-size="11" font-weight="bold">N</text>
    </g>
    <text x="10" y="${height - 10}" font-family="monospace" font-size="10" fill="#555">BBox: ${minX.toFixed(2)}..${maxX.toFixed(2)} / ${minY.toFixed(2)}..${maxY.toFixed(2)}</text>
  </svg>`;
}

/// Genera una relazione tecnica HTML autonoma e stampabile A4/PDF in stile 1-bit Khimaira.
export function buildFieldReportHtml(project: Project, crsCode: number | null): string {
  const code = crsCode ?? 4326;
  const sys = crsSystem(code);
  const metric = !!(sys && !sys.geographic);
  const layers = (project.maps[project.active_map ?? 0]?.layers ?? []) as Layer[];
  const toXy = (p: Pt): [number, number] => {
    if (!metric) return [p.x, p.y];
    const c = fromWgs84(code, p.x, p.y);
    return [c.x, c.y];
  };

  const mapPts: { x: number; y: number; label: string }[] = [];
  const mapLines: [number, number][][] = [];
  const mapPolys: [number, number][][] = [];
  const wgsLons: number[] = [];
  const wgsLats: number[] = [];
  const pointRows: {
    layer: string;
    name: string;
    code: string;
    e: number;
    n: number;
    h: number | null;
    lon: number;
    lat: number;
    sol: string;
    sh: number | null;
    sv: number | null;
  }[] = [];

  const layerSummary: { name: string; geom: string; count: number; metricText: string }[] = [];

  for (const l of layers) {
    const gtype = l.dataset.geometry_type;
    if (gtype === 'None') continue;
    let totalLen = 0;
    let totalArea = 0;

    for (const f of l.dataset.features) {
      const g = f.geometry as { Point?: Pt; Line?: Pt[][]; Polygon?: Pt[][][] } | undefined;
      if (g?.Point) {
        wgsLons.push(g.Point.x);
        wgsLats.push(g.Point.y);
        const [x, y] = toXy(g.Point);
        const name = String(attr(l, f.attrs, 'name') ?? attr(l, f.attrs, 'code') ?? `#${f.id}`);
        const ptCode = String(attr(l, f.attrs, 'code') ?? '');
        const hVal = attr(l, f.attrs, 'elevation') ?? attr(l, f.attrs, 'quota');
        const shVal = attr(l, f.attrs, 'gnss_sh');
        const svVal = attr(l, f.attrs, 'gnss_sv');
        mapPts.push({ x, y, label: name });
        pointRows.push({
          layer: l.name,
          name,
          code: ptCode,
          e: x,
          n: y,
          h: typeof hVal === 'number' ? hVal : null,
          lon: g.Point.x,
          lat: g.Point.y,
          sol: String(attr(l, f.attrs, 'gnss_sol') ?? ''),
          sh: typeof shVal === 'number' ? shVal : null,
          sv: typeof svVal === 'number' ? svVal : null,
        });
      } else if (g?.Line) {
        for (const part of g.Line) {
          const pts = part.map((p) => {
            wgsLons.push(p.x);
            wgsLats.push(p.y);
            return toXy(p);
          });
          if (pts.length >= 2) {
            mapLines.push(pts);
            if (metric) {
              for (let i = 1; i < pts.length; i++) totalLen += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
            }
          }
        }
      } else if (g?.Polygon) {
        for (const poly of g.Polygon) {
          if (!poly[0]?.length) continue;
          const ring = poly[0].map((p) => {
            wgsLons.push(p.x);
            wgsLats.push(p.y);
            return toXy(p);
          });
          mapPolys.push(ring);
          if (metric && ring.length >= 3) {
            let s = 0;
            for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) s += (ring[j][0] + ring[i][0]) * (ring[j][1] - ring[i][1]);
            totalArea += Math.abs(s / 2);
          }
        }
      }
    }

    const metricText =
      gtype === 'Polyline' && totalLen > 0
        ? `${totalLen >= 1000 ? `${(totalLen / 1000).toFixed(3)} km` : `${totalLen.toFixed(1)} m`}`
        : gtype === 'Polygon' && totalArea > 0
          ? `${totalArea >= 10000 ? `${(totalArea / 10000).toFixed(3)} ha` : `${totalArea.toFixed(1)} m²`}`
          : '—';
    layerSummary.push({ name: l.name, geom: gtype, count: l.dataset.features.length, metricText });
  }

  const cLon = wgsLons.length ? wgsLons.reduce((a, b) => a + b, 0) / wgsLons.length : 12.5;
  const cLat = wgsLats.length ? wgsLats.reduce((a, b) => a + b, 0) / wgsLats.length : 42.0;
  const meanH = pointRows.filter((p) => p.h != null).reduce((s, p, _, arr) => s + (p.h! / arr.length), 0);
  const factors = geodeticFactors(code, cLon, cLat, meanH);
  const svg = planimetrySvg(mapPts, mapLines, mapPolys);
  const generated = new Date().toISOString().replace('T', ' ').slice(0, 19) + ' UTC';

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <title>RETROFIELD Report — ${esc(project.name)}</title>
  <style>
    * { box-sizing: border-box; }
    body { margin: 24px auto; max-width: 920px; padding: 0 18px 40px; background: #fff; color: #000; font: 13px/1.4 ui-monospace, SFMono-Regular, Menlo, monospace; }
    header { display: flex; justify-content: space-between; align-items: flex-end; border-bottom: 3px solid #000; padding-bottom: 10px; margin-bottom: 18px; }
    h1 { margin: 0; font-size: 22px; letter-spacing: 0.05em; }
    h2 { margin: 20px 0 8px; font-size: 15px; text-transform: uppercase; border-bottom: 2px solid #000; padding-bottom: 3px; }
    .meta { display: grid; grid-template-columns: repeat(2, 1fr); gap: 8px 18px; border: 2px solid #000; background: #eee; padding: 10px 12px; margin-bottom: 14px; }
    .meta div b { display: inline-block; min-width: 130px; }
    table { width: 100%; border-collapse: collapse; margin-top: 6px; font-size: 12px; }
    th, td { border: 1px solid #000; padding: 4px 6px; text-align: left; }
    th { background: #eee; text-transform: uppercase; }
    td.num { text-align: right; font-variant-numeric: tabular-nums; }
    .bar { margin-bottom: 14px; }
    .btn { border: 2px solid #000; background: #000; color: #fff; padding: 6px 12px; font: inherit; cursor: pointer; }
    @media print { .no-print { display: none; } body { margin: 0; max-width: none; } }
  </style>
</head>
<body>
  <div class="bar no-print"><button class="btn" onclick="window.print()">Print / Save PDF</button></div>
  <header>
    <div><div style="font-size:11px;color:#555">RETROFIELD FIELD SURVEY REPORT</div><h1>${esc(project.name)}</h1></div>
    <div style="text-align:right;font-size:11px">Generated ${esc(generated)}<br>CRS: <b>${esc(sys?.name ?? `EPSG:${code}`)} (EPSG:${code})</b></div>
  </header>
  <section class="meta">
    <div><b>Geoid model:</b> ${esc(factors.geoidName ?? 'Ellipsoidal')}${factors.geoidN != null ? ` (N = ${factors.geoidN.toFixed(3)} m)` : ''}</div>
    <div><b>Convergence γ:</b> ${factors.convergenceDeg.toFixed(4)}° (${factors.convergenceGon.toFixed(4)} gon)</div>
    <div><b>Grid Scale k:</b> ${factors.gridScaleFactor.toFixed(7)}</div>
    <div><b>Combined CSF:</b> ${factors.combinedFactor.toFixed(7)} (${factors.combinedPpm >= 0 ? '+' : ''}${factors.combinedPpm.toFixed(1)} ppm)</div>
    <div><b>ITRF→ETRF2000:</b> ΔE ${(factors.epochShiftE * 100).toFixed(1)} cm · ΔN ${(factors.epochShiftN * 100).toFixed(1)} cm</div>
    <div><b>Total points:</b> ${pointRows.length} across ${layerSummary.length} layer(s)</div>
  </section>
  <h2>Planimetry</h2>
  ${svg}
  <h2>Layers summary</h2>
  <table>
    <thead><tr><th>Layer</th><th>Geometry</th><th class="num">Features</th><th class="num">Length / Area</th></tr></thead>
    <tbody>${layerSummary.map((r) => `<tr><td><b>${esc(r.name)}</b></td><td>${esc(r.geom)}</td><td class="num">${r.count}</td><td class="num">${esc(r.metricText)}</td></tr>`).join('')}</tbody>
  </table>
  <h2>Point coordinates (${esc(sys?.short ?? `EPSG:${code}`)})</h2>
  ${
    pointRows.length
      ? `<table>
    <thead><tr><th>Layer</th><th>Point</th><th>Code</th><th class="num">${metric ? 'Easting (m)' : 'Lon (°)'}</th><th class="num">${metric ? 'Northing (m)' : 'Lat (°)'}</th><th class="num">H (m)</th><th>GNSS</th><th class="num">σH / σV</th></tr></thead>
    <tbody>${pointRows
      .map(
        (p) =>
          `<tr><td>${esc(p.layer)}</td><td><b>${esc(p.name)}</b></td><td>${esc(p.code)}</td><td class="num">${metric ? p.e.toFixed(3) : p.e.toFixed(7)}</td><td class="num">${metric ? p.n.toFixed(3) : p.n.toFixed(7)}</td><td class="num">${p.h != null ? p.h.toFixed(3) : '—'}</td><td>${esc(p.sol || '—')}</td><td class="num">${p.sh != null ? `${(p.sh * 100).toFixed(1)} / ${p.sv != null ? (p.sv * 100).toFixed(1) : '—'} cm` : '—'}</td></tr>`,
      )
      .join('')}</tbody>
  </table>`
      : '<p>No point features recorded.</p>'
  }
</body>
</html>`;
}
