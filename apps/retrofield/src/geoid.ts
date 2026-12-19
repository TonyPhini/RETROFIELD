// Geoidi caricabili: griglie di ondulazione N (m) nei formati aperti GTX (quello di PROJ) e ISG
// (International Service for the Geoid, 1.0 e 2.0, gradi decimali o gradi-primi-secondi).
// Stessa logica di crates/retrofield-geodesy/src/geoid.rs, verificata sugli stessi file contro
// PROJ (scripts/check-geodesy.ts). Quota ortometrica = quota ellissoidica − N.

export class GeoidGrid {
  name: string;
  west: number;
  south: number;
  dlon: number;
  dlat: number;
  cols: number;
  rows: number;
  /// N in metri, righe da sud a nord; NaN dove manca il dato.
  private values: Float32Array;

  constructor(name: string, west: number, south: number, dlon: number, dlat: number, cols: number, rows: number, values: Float32Array) {
    if (cols < 2 || rows < 2 || values.length !== cols * rows) throw new Error(`geoid file: ${cols}×${rows} nodes but ${values.length} values`);
    if (!(dlon > 0 && dlat > 0 && Number.isFinite(west) && Number.isFinite(south))) throw new Error('geoid file: invalid grid spacing or origin');
    this.name = name;
    this.west = west;
    this.south = south;
    this.dlon = dlon;
    this.dlat = dlat;
    this.cols = cols;
    this.rows = rows;
    this.values = values;
  }

  /// GTX: intestazione big-endian di 40 byte (lat e lon del nodo in basso a sinistra, passi,
  /// righe, colonne), poi float32 big-endian, righe da sud a nord; -88.8888 = dato mancante.
  static fromGtx(name: string, buf: ArrayBuffer): GeoidGrid {
    if (buf.byteLength < 40) throw new Error('geoid file: GTX file too short');
    const v = new DataView(buf);
    const [south, west0, dlat, dlon] = [0, 8, 16, 24].map((i) => v.getFloat64(i, false));
    const [rows, cols] = [v.getInt32(32, false), v.getInt32(36, false)];
    if (rows < 2 || cols < 2) throw new Error('geoid file: GTX: invalid size');
    if (buf.byteLength < 40 + 4 * rows * cols) throw new Error(`geoid file: GTX: ${rows}×${cols} nodes, file truncated`);
    const values = new Float32Array(rows * cols);
    for (let i = 0; i < values.length; i++) {
      const x = v.getFloat32(40 + 4 * i, false);
      values[i] = Math.abs(x + 88.8888) < 1e-3 || !Number.isFinite(x) ? NaN : x;
    }
    return new GeoidGrid(name, west0 >= 180 ? west0 - 360 : west0, south, dlon, dlat, cols, rows, values);
  }

  /// ISG: intestazione tra begin_of_head ed end_of_head, poi i valori da nord a sud. Nodi sui
  /// bordi o al centro delle celle: si riconosce da nrows; il passo si ricalcola dai limiti.
  static fromIsg(name: string, text: string): GeoidGrid {
    const lines = text.split(/\r?\n/);
    const head = new Map<string, string>();
    let i = 0;
    let inHead = false;
    for (; i < lines.length; i++) {
      const l = lines[i].trim();
      if (l.startsWith('begin_of_head')) {
        inHead = true;
        continue;
      }
      if (l.startsWith('end_of_head')) {
        i++;
        break;
      }
      if (!inHead) continue;
      const m = l.match(/^([^=:]+)[=:](.*)$/);
      if (m) head.set(m[1].trim().toLowerCase(), m[2].trim());
    }
    if (!head.size) throw new Error('geoid file: ISG header not found (begin_of_head … end_of_head)');
    const dms = (head.get('coord units') ?? '').toLowerCase() === 'dms';
    const angle = (key: string) => {
      const raw = head.get(key);
      const x = raw == null ? null : parseAngle(raw, dms);
      if (x == null) throw new Error(`geoid file: ISG «${key}» missing or not understood`);
      return x;
    };
    const count = (key: string) => {
      const x = Number(head.get(key));
      if (!Number.isInteger(x) || x < 2) throw new Error(`geoid file: ISG «${key}» missing`);
      return x;
    };
    if ((head.get('data format') ?? '').toLowerCase() === 'sparse') throw new Error('geoid file: ISG sparse data not supported, only grids');
    const [latMin, latMax, lonMin, lonMax] = [angle('lat min'), angle('lat max'), angle('lon min'), angle('lon max')];
    const [dlat0, dlon0] = [angle('delta lat'), angle('delta lon')];
    const [rows, cols] = [count('nrows'), count('ncols')];
    const nodata = Number(head.get('nodata') ?? -9999);
    const spanRows = Math.round((latMax - latMin) / dlat0);
    const spanCols = Math.round((lonMax - lonMin) / dlon0);
    let south: number, west: number, dlat: number, dlon: number;
    if (rows === spanRows + 1 && cols === spanCols + 1) {
      [dlat, dlon] = [(latMax - latMin) / (rows - 1), (lonMax - lonMin) / (cols - 1)];
      [south, west] = [latMin, lonMin];
    } else if (rows === spanRows && cols === spanCols) {
      [dlat, dlon] = [(latMax - latMin) / rows, (lonMax - lonMin) / cols];
      [south, west] = [latMin + dlat / 2, lonMin + dlon / 2];
    } else throw new Error(`geoid file: ISG ${rows}×${cols} nodes do not match the limits and spacing`);
    const nts: number[] = [];
    for (; i < lines.length; i++)
      for (const tok of lines[i].trim().split(/\s+/)) {
        if (!tok) continue;
        const x = Number(tok);
        if (!Number.isFinite(x)) throw new Error(`geoid file: ISG value «${tok}» not understood`);
        nts.push(Math.abs(x - nodata) < 1e-6 ? NaN : x);
      }
    if (nts.length !== rows * cols) throw new Error(`geoid file: ISG ${nts.length} values instead of ${rows * cols}`);
    const values = new Float32Array(rows * cols);
    for (let r = 0; r < rows; r++) values.set(nts.slice((rows - 1 - r) * cols, (rows - r) * cols), r * cols);
    return new GeoidGrid(name, west, south, dlon, dlat, cols, rows, values);
  }

  /// Riconosce il formato dal contenuto: ISG se c'è begin_of_head, altrimenti GTX.
  static fromBytes(name: string, buf: ArrayBuffer): GeoidGrid {
    const head = new TextDecoder('latin1').decode(new Uint8Array(buf, 0, Math.min(4096, buf.byteLength)));
    return head.includes('begin_of_head') ? GeoidGrid.fromIsg(name, new TextDecoder('latin1').decode(buf)) : GeoidGrid.fromGtx(name, buf);
  }

  private get global() {
    return this.dlon * this.cols >= 360 - 1e-9;
  }

  /// Ondulazione N (m), null fuori dalla griglia o vicino a nodi senza dato.
  undulation(lon: number, lat: number): number | null {
    const r = (lat - this.south) / this.dlat;
    if (!(r >= 0 && r <= this.rows - 1)) return null;
    let c: number;
    if (this.global) c = ((((lon - this.west) % 360) + 360) % 360) / this.dlon;
    else {
      const span = this.dlon * (this.cols - 1);
      const x = [lon - this.west, lon - this.west + 360, lon - this.west - 360].find((d) => d >= 0 && d <= span);
      if (x == null) return null;
      c = x / this.dlon;
    }
    const r0 = Math.min(Math.floor(r), this.rows - 2);
    let c0: number, c1: number, fc: number;
    if (this.global) {
      c0 = Math.floor(c) % this.cols;
      c1 = (c0 + 1) % this.cols;
      fc = c - Math.floor(c);
    } else {
      c0 = Math.min(Math.floor(c), this.cols - 2);
      c1 = c0 + 1;
      fc = c - c0;
    }
    const fr = r - r0;
    const at = (rr: number, cc: number) => this.values[rr * this.cols + cc];
    const v = (1 - fr) * ((1 - fc) * at(r0, c0) + fc * at(r0, c1)) + fr * ((1 - fc) * at(r0 + 1, c0) + fc * at(r0 + 1, c1));
    return Number.isFinite(v) ? v : null;
  }
}

/// «41.5», «41°30'00"», «41 30 00», «-12°15'30.5"».
export function parseAngle(v: string, dms: boolean): number | null {
  v = v.trim();
  if (!dms && v !== '' && Number.isFinite(Number(v))) return Number(v);
  const neg = v.startsWith('-');
  const parts = v.replace(/^[-+]/, '').split(/[^\d.]+/).filter(Boolean).map(Number);
  if (!parts.length || parts.length > 3 || parts.some((p) => !Number.isFinite(p))) return null;
  const x = parts[0] + (parts[1] ?? 0) / 60 + (parts[2] ?? 0) / 3600;
  return neg ? -x : x;
}
