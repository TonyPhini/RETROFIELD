// Tracce GPS, statistiche di percorso, profilo altimetrico 1-bit, guida su traccia
// e import/export GPX 1.1 e KML 2.2 (logica pura senza DOM, verificata da scripts/check-tracks.ts).

export interface TrackPoint {
  lon: number;
  lat: number;
  ele: number | null;
  t: number; // timestamp ms UTC
  acc?: number;
}

export interface TrackStats {
  distanceM: number;
  elapsedMs: number;
  movingMs: number;
  avgSpeedKmh: number;
  movingSpeedKmh: number;
  gainM: number;
  lossM: number;
  minEle: number | null;
  maxEle: number | null;
  points: number;
}

export interface ParsedTrack {
  name: string;
  points: TrackPoint[];
}

export interface ParsedWaypoint {
  name: string;
  description: string;
  lon: number;
  lat: number;
  ele: number | null;
}

export interface ParsedRouteFile {
  tracks: ParsedTrack[];
  waypoints: ParsedWaypoint[];
}

export interface RouteProgress {
  distanceM: number;
  alongM: number;
  totalM: number;
  remainingM: number;
  bearingDeg: number;
  nearest: [number, number];
  offTrack: boolean;
}

const R_EARTH = 6371008.8;
const RAD = Math.PI / 180;

/// Distanza sferica (Haversine) in metri tra due coordinate WGS84.
export function haversineM(lon1: number, lat1: number, lon2: number, lat2: number): number {
  const dLat = (lat2 - lat1) * RAD;
  const dLon = (lon2 - lon1) * RAD;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1 * RAD) * Math.cos(lat2 * RAD) * Math.sin(dLon / 2) ** 2;
  return 2 * R_EARTH * Math.asin(Math.min(1, Math.sqrt(a)));
}

/// Azimut iniziale in gradi [0, 360) da (lon1, lat1) verso (lon2, lat2).
export function bearingDeg(lon1: number, lat1: number, lon2: number, lat2: number): number {
  const f1 = lat1 * RAD;
  const f2 = lat2 * RAD;
  const dl = (lon2 - lon1) * RAD;
  const y = Math.sin(dl) * Math.cos(f2);
  const x = Math.cos(f1) * Math.sin(f2) - Math.sin(f1) * Math.cos(f2) * Math.cos(dl);
  return ((Math.atan2(y, x) / RAD) + 360) % 360;
}

/// Calcola statistiche complete della traccia con filtro anti-rumore sulle quote (deadband 1.5 m).
export function computeTrackStats(points: TrackPoint[], deadbandM = 1.5): TrackStats {
  if (!points.length) {
    return {
      distanceM: 0,
      elapsedMs: 0,
      movingMs: 0,
      avgSpeedKmh: 0,
      movingSpeedKmh: 0,
      gainM: 0,
      lossM: 0,
      minEle: null,
      maxEle: null,
      points: 0,
    };
  }
  let distanceM = 0;
  let movingMs = 0;
  let gainM = 0;
  let lossM = 0;
  let minEle: number | null = null;
  let maxEle: number | null = null;
  let refEle: number | null = null;

  for (let i = 0; i < points.length; i++) {
    const p = points[i];
    if (p.ele != null && Number.isFinite(p.ele)) {
      if (minEle == null || p.ele < minEle) minEle = p.ele;
      if (maxEle == null || p.ele > maxEle) maxEle = p.ele;
      if (refEle == null) {
        refEle = p.ele;
      } else {
        const dz = p.ele - refEle;
        if (Math.abs(dz) >= deadbandM) {
          if (dz > 0) gainM += dz;
          else lossM += -dz;
          refEle = p.ele;
        }
      }
    }
    if (i > 0) {
      const prev = points[i - 1];
      const d = haversineM(prev.lon, prev.lat, p.lon, p.lat);
      distanceM += d;
      const dt = Math.max(0, p.t - prev.t);
      if (dt > 0 && dt < 120_000) {
        const speedMs = d / (dt / 1000);
        // Movimento reale: sopra ~0.35 m/s (1.26 km/h) e sotto 80 m/s.
        if (speedMs >= 0.35 && speedMs <= 80) movingMs += dt;
      }
    }
  }
  const elapsedMs = Math.max(0, points[points.length - 1].t - points[0].t);
  const avgSpeedKmh = elapsedMs > 0 ? (distanceM / 1000) / (elapsedMs / 3_600_000) : 0;
  const movingSpeedKmh = movingMs > 0 ? (distanceM / 1000) / (movingMs / 3_600_000) : 0;

  return {
    distanceM,
    elapsedMs,
    movingMs,
    avgSpeedKmh,
    movingSpeedKmh,
    gainM,
    lossM,
    minEle,
    maxEle,
    points: points.length,
  };
}

/// Distanza, progressiva e direzione rispetto a una traccia da seguire (`offTrackM` soglia avviso).
export function routeProgress(
  lon: number,
  lat: number,
  coords: [number, number][],
  offTrackM = 25,
): RouteProgress | null {
  if (coords.length < 2) return null;
  const lat0 = lat * RAD;
  const mLon = 111320 * Math.cos(lat0);
  const mLat = 110540;
  const toXY = (p: [number, number]): [number, number] => [(p[0] - lon) * mLon, (p[1] - lat) * mLat];

  let totalM = 0;
  let bestDist = Infinity;
  let bestAlong = 0;
  let bestNearest: [number, number] = coords[0];
  let cum = 0;

  for (let i = 1; i < coords.length; i++) {
    const a = coords[i - 1];
    const b = coords[i];
    const segLen = haversineM(a[0], a[1], b[0], b[1]);
    const [ax, ay] = toXY(a);
    const [bx, by] = toXY(b);
    const dx = bx - ax;
    const dy = by - ay;
    const len2 = dx * dx + dy * dy;
    const t = len2 > 1e-9 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len2)) : 0;
    const px = ax + t * dx;
    const py = ay + t * dy;
    const dist = Math.hypot(px, py);
    if (dist < bestDist) {
      bestDist = dist;
      bestAlong = cum + t * segLen;
      bestNearest = [a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1])];
    }
    cum += segLen;
  }
  totalM = cum;

  return {
    distanceM: bestDist,
    alongM: bestAlong,
    totalM,
    remainingM: Math.max(0, totalM - bestAlong),
    bearingDeg: bearingDeg(lon, lat, bestNearest[0], bestNearest[1]),
    nearest: bestNearest,
    offTrack: bestDist > offTrackM,
  };
}

/// Profilo altimetrico 1-bit in SVG pronto da inserire nella scheda della traccia.
export function elevationProfileSvg(points: TrackPoint[], width = 340, height = 120): string {
  const withEle: { dist: number; ele: number }[] = [];
  let dist = 0;
  for (let i = 0; i < points.length; i++) {
    if (i > 0) dist += haversineM(points[i - 1].lon, points[i - 1].lat, points[i].lon, points[i].lat);
    const e = points[i].ele;
    if (e != null && Number.isFinite(e)) withEle.push({ dist, ele: e });
  }
  if (withEle.length < 2) {
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="100%" height="${height}"><rect x="1" y="1" width="${width - 2}" height="${height - 2}" fill="#ffffff" stroke="#000000" stroke-width="2"/><text x="${width / 2}" y="${height / 2 + 4}" text-anchor="middle" font-family="monospace" font-size="13" fill="#555555">No elevation data</text></svg>`;
  }
  const padL = 42;
  const padR = 10;
  const padT = 12;
  const padB = 22;
  const plotW = width - padL - padR;
  const plotH = height - padT - padB;
  const maxD = Math.max(1, withEle[withEle.length - 1].dist);
  const minE = Math.min(...withEle.map((p) => p.ele));
  const maxE = Math.max(...withEle.map((p) => p.ele));
  const spanE = Math.max(5, maxE - minE);

  const xy = withEle.map((p) => {
    const x = padL + (p.dist / maxD) * plotW;
    const y = padT + (1 - (p.ele - minE) / spanE) * plotH;
    return [x, y] as const;
  });
  const line = xy.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(' ');
  const area = `${padL.toFixed(1)},${(padT + plotH).toFixed(1)} ${line} ${(padL + plotW).toFixed(1)},${(padT + plotH).toFixed(1)}`;
  const distLabel = maxD >= 1000 ? `${(maxD / 1000).toFixed(2)} km` : `${Math.round(maxD)} m`;

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="100%" height="${height}">
    <defs><pattern id="rf-dither" width="4" height="4" patternUnits="userSpaceOnUse"><rect width="2" height="2" fill="#000000" fill-opacity="0.18"/><rect x="2" y="2" width="2" height="2" fill="#000000" fill-opacity="0.18"/></pattern></defs>
    <rect x="1" y="1" width="${width - 2}" height="${height - 2}" fill="#ffffff" stroke="#000000" stroke-width="2"/>
    <line x1="${padL}" y1="${padT}" x2="${padL}" y2="${padT + plotH}" stroke="#000000" stroke-width="1.5"/>
    <line x1="${padL}" y1="${padT + plotH}" x2="${padL + plotW}" y2="${padT + plotH}" stroke="#000000" stroke-width="1.5"/>
    <polygon points="${area}" fill="url(#rf-dither)"/>
    <polyline points="${line}" fill="none" stroke="#e3001b" stroke-width="2.2" stroke-linejoin="miter"/>
    <text x="${padL - 4}" y="${padT + 9}" text-anchor="end" font-family="monospace" font-size="10" fill="#000000">${Math.round(maxE)}m</text>
    <text x="${padL - 4}" y="${padT + plotH}" text-anchor="end" font-family="monospace" font-size="10" fill="#000000">${Math.round(minE)}m</text>
    <text x="${padL}" y="${height - 6}" text-anchor="start" font-family="monospace" font-size="10" fill="#555555">0</text>
    <text x="${padL + plotW}" y="${height - 6}" text-anchor="end" font-family="monospace" font-size="10" fill="#000000">${distLabel}</text>
  </svg>`;
}

// --- GPX 1.1 & KML 2.2 export/import ---------------------------------------

function xmlEsc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c]!);
}

function xmlUnesc(s: string): string {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

export function exportGpx(name: string, tracks: ParsedTrack[], waypoints: ParsedWaypoint[] = []): string {
  const wpts = waypoints
    .map(
      (w) =>
        `  <wpt lat="${w.lat.toFixed(7)}" lon="${w.lon.toFixed(7)}">${
          w.ele != null ? `<ele>${w.ele.toFixed(2)}</ele>` : ''
        }<name>${xmlEsc(w.name)}</name>${w.description ? `<desc>${xmlEsc(w.description)}</desc>` : ''}</wpt>`,
    )
    .join('\n');
  const trks = tracks
    .map(
      (tr) =>
        `  <trk>\n    <name>${xmlEsc(tr.name)}</name>\n    <trkseg>\n${tr.points
          .map(
            (p) =>
              `      <trkpt lat="${p.lat.toFixed(7)}" lon="${p.lon.toFixed(7)}">${
                p.ele != null ? `<ele>${p.ele.toFixed(2)}</ele>` : ''
              }${p.t ? `<time>${new Date(p.t).toISOString()}</time>` : ''}</trkpt>`,
          )
          .join('\n')}\n    </trkseg>\n  </trk>`,
    )
    .join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>\n<gpx version="1.1" creator="RETROFIELD" xmlns="http://www.topografix.com/GPX/1/1">\n  <metadata><name>${xmlEsc(name)}</name><time>${new Date().toISOString()}</time></metadata>\n${wpts}${wpts && trks ? '\n' : ''}${trks}\n</gpx>\n`;
}

export function exportKml(name: string, tracks: ParsedTrack[], waypoints: ParsedWaypoint[] = []): string {
  const wpts = waypoints
    .map(
      (w) =>
        `    <Placemark><name>${xmlEsc(w.name)}</name>${
          w.description ? `<description>${xmlEsc(w.description)}</description>` : ''
        }<Point><coordinates>${w.lon.toFixed(7)},${w.lat.toFixed(7)},${(w.ele ?? 0).toFixed(2)}</coordinates></Point></Placemark>`,
    )
    .join('\n');
  const trks = tracks
    .map(
      (tr) =>
        `    <Placemark><name>${xmlEsc(tr.name)}</name><Style><LineStyle><color>ff1b00e3</color><width>3</width></LineStyle></Style><LineString><tessellate>1</tessellate><coordinates>${tr.points
          .map((p) => `${p.lon.toFixed(7)},${p.lat.toFixed(7)},${(p.ele ?? 0).toFixed(2)}`)
          .join(' ')}</coordinates></LineString></Placemark>`,
    )
    .join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>\n<kml xmlns="http://www.opengis.net/kml/2.2">\n  <Document>\n    <name>${xmlEsc(name)}</name>\n${wpts}${wpts && trks ? '\n' : ''}${trks}\n  </Document>\n</kml>\n`;
}

function tagText(xml: string, tag: string): string {
  const m = xml.match(new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`, 'i'));
  if (!m) return '';
  return xmlUnesc(m[1].replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').trim());
}

function attrVal(attrs: string, name: string): string | null {
  const m = attrs.match(new RegExp(`${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i'));
  return m ? (m[1] ?? m[2] ?? null) : null;
}

export function parseGpx(xml: string): ParsedRouteFile {
  const tracks: ParsedTrack[] = [];
  const waypoints: ParsedWaypoint[] = [];

  for (const m of xml.matchAll(/<wpt\b([^>]*)>([\s\S]*?)<\/wpt>/gi)) {
    const lat = Number(attrVal(m[1], 'lat'));
    const lon = Number(attrVal(m[1], 'lon'));
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    const eleStr = tagText(m[2], 'ele');
    const ele = eleStr ? Number(eleStr) : null;
    waypoints.push({
      name: tagText(m[2], 'name') || `WPT-${waypoints.length + 1}`,
      description: tagText(m[2], 'desc') || tagText(m[2], 'cmt'),
      lon,
      lat,
      ele: ele != null && Number.isFinite(ele) ? ele : null,
    });
  }

  for (const m of xml.matchAll(/<(?:trk|rte)\b[^>]*>([\s\S]*?)<\/(?:trk|rte)>/gi)) {
    const body = m[1];
    const name = tagText(body, 'name') || `Track ${tracks.length + 1}`;
    const points: TrackPoint[] = [];
    for (const pm of body.matchAll(/<(?:trkpt|rtept)\b([^>]*)(?:\/>|>([\s\S]*?)<\/(?:trkpt|rtept)>)/gi)) {
      const lat = Number(attrVal(pm[1], 'lat'));
      const lon = Number(attrVal(pm[1], 'lon'));
      if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
      const inner = pm[2] ?? '';
      const eleStr = tagText(inner, 'ele');
      const ele = eleStr ? Number(eleStr) : null;
      const timeStr = tagText(inner, 'time');
      const t = timeStr ? Date.parse(timeStr) : 0;
      points.push({
        lon,
        lat,
        ele: ele != null && Number.isFinite(ele) ? ele : null,
        t: Number.isFinite(t) ? t : 0,
      });
    }
    if (points.length >= 2) tracks.push({ name, points });
  }

  return { tracks, waypoints };
}

export function parseKml(xml: string): ParsedRouteFile {
  const tracks: ParsedTrack[] = [];
  const waypoints: ParsedWaypoint[] = [];

  for (const m of xml.matchAll(/<Placemark\b[^>]*>([\s\S]*?)<\/Placemark>/gi)) {
    const body = m[1];
    const name = tagText(body, 'name') || `Item ${tracks.length + waypoints.length + 1}`;
    const description = tagText(body, 'description');

    const ptMatch = body.match(/<Point\b[^>]*>[\s\S]*?<coordinates>([\s\S]*?)<\/coordinates>[\s\S]*?<\/Point>/i);
    if (ptMatch) {
      const parts = ptMatch[1].trim().split(',').map(Number);
      if (parts.length >= 2 && Number.isFinite(parts[0]) && Number.isFinite(parts[1])) {
        waypoints.push({
          name,
          description,
          lon: parts[0],
          lat: parts[1],
          ele: parts.length >= 3 && Number.isFinite(parts[2]) ? parts[2] : null,
        });
      }
      continue;
    }

    const lineMatch = body.match(/<LineString\b[^>]*>[\s\S]*?<coordinates>([\s\S]*?)<\/coordinates>[\s\S]*?<\/LineString>/i);
    if (lineMatch) {
      const points: TrackPoint[] = [];
      for (const token of lineMatch[1].trim().split(/\s+/)) {
        const parts = token.split(',').map(Number);
        if (parts.length >= 2 && Number.isFinite(parts[0]) && Number.isFinite(parts[1])) {
          points.push({
            lon: parts[0],
            lat: parts[1],
            ele: parts.length >= 3 && Number.isFinite(parts[2]) ? parts[2] : null,
            t: 0,
          });
        }
      }
      if (points.length >= 2) tracks.push({ name, points });
    }
  }

  return { tracks, waypoints };
}

export function formatDuration(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  return h > 0
    ? `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`
    : `${m}:${String(sec).padStart(2, '0')}`;
}

/// Una misura presa sulla mappa, al centimetro (al decimetro oltre il chilometro).
export function formatLength(m: number): string {
  return m >= 1000 ? `${(m / 1000).toFixed(4)} km` : `${m.toFixed(2)} m`;
}

/// Area di una misura, al centimetro quadrato per quelle piccole.
export function formatArea(m2: number): string {
  if (m2 >= 10_000) return `${(m2 / 10_000).toFixed(4)} ha (${m2.toFixed(1)} m²)`;
  return `${m2.toFixed(m2 < 10 ? 4 : 2)} m²`;
}

/// Lunghezza di un percorso camminato: al metro.
export function formatDistance(m: number): string {
  return m >= 1000 ? `${(m / 1000).toFixed(2)} km` : `${Math.round(m)} m`;
}
