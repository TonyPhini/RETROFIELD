// Regole di accettazione dei punti misurati e media delle epoche, come in
// crates/retrofield-gnss (stesse soglie; docs/GEODESIA_SENSORI.md §3). Solo conti, niente
// interfaccia né comandi nativi: si prova con `node scripts/check-gnss-rules.ts`.

/// Una posizione del ricevitore, come la manda retrofield_gnss::Fix.
export interface Fix {
  /// Secondi dall'inizio del giorno UTC, e la data (anno, mese, giorno) se il ricevitore la dà.
  time: number;
  date?: [number, number, number] | null;
  lat: number;
  lon: number;
  h_ell: number | null;
  h_msl: number | null;
  solution: Solution;
  /// null se la fonte non lo dice (ricevitore esterno visto dal telefono).
  satellites: number | null;
  hdop: number | null;
  pdop: number | null;
  sigma_lat: number | null;
  sigma_lon: number | null;
  sigma_alt: number | null;
  age: number | null;
  station: string | null;
}

/// `external`: ricevitore esterno le cui posizioni arrivano dal telefono (external.ts). Il telefono
/// non dice se la soluzione è fix o float: dove basta il float garantisce la σH richiesta dalla
/// regola, dove serve il fix si rifiuta.
export type Solution = 'invalid' | 'other' | 'single' | 'dgps' | 'external' | 'float' | 'fix';
const RANK: Record<Solution, number> = { invalid: 0, other: 1, single: 2, dgps: 3, external: 4, float: 4, fix: 5 };

export const sigmaH = (f: Fix) => (f.sigma_lat != null && f.sigma_lon != null ? Math.hypot(f.sigma_lat, f.sigma_lon) : null);

export function cm(m: number) {
  return m < 1 ? `${(m * 100).toFixed(1)} cm` : `${m.toFixed(2)} m`;
}

export interface Rule {
  id: 'detail' | 'finds' | 'any';
  label: string;
  min: Solution;
  maxSigmaH: number | null;
  maxSigmaV: number | null;
  maxPdop: number | null;
  /// Età massima delle correzioni, secondi.
  maxAge: number | null;
  /// Dispersione massima delle epoche intorno alla media, m: un'epoca saltata o la palina che
  /// si muove non si vedono dalla σ dichiarata dal ricevitore.
  maxSpreadH: number | null;
  maxSpreadV: number | null;
  epochs: number;
}

/// Le regole di retrofield_gnss::Rule (docs/GEODESIA_SENSORI.md §3).
export const RULES: Rule[] = [
  {
    id: 'detail',
    label: 'Detail survey: fix, σH ≤ 2 cm, σV ≤ 3 cm, 5 epochs within 2 cm',
    min: 'fix', maxSigmaH: 0.02, maxSigmaV: 0.03, maxPdop: 4, maxAge: 10, maxSpreadH: 0.02, maxSpreadV: 0.03, epochs: 5,
  },
  {
    id: 'finds',
    label: 'Finds: fix or float, σH ≤ 10 cm, 1 epoch',
    min: 'float', maxSigmaH: 0.1, maxSigmaV: null, maxPdop: 6, maxAge: 30, maxSpreadH: null, maxSpreadV: null, epochs: 1,
  },
  {
    id: 'any',
    label: 'Any valid position, 1 epoch',
    min: 'single', maxSigmaH: null, maxSigmaV: null, maxPdop: null, maxAge: null, maxSpreadH: null, maxSpreadV: null, epochs: 1,
  },
];

/// Perché un'epoca non va bene (vuoto se va bene).
export function problems(rule: Rule, f: Fix): string[] {
  const out: string[] = [];
  if (RANK[f.solution] < RANK[rule.min])
    out.push(f.solution === 'external' ? `the phone does not say if the solution is ${rule.min}, and this rule needs it` : `solution ${f.solution} (needs ${rule.min})`);
  // Correzioni vecchie: il ricevitore può restare in fix con una σ ottimista mentre deriva.
  if (rule.maxAge != null && f.age != null && f.age > rule.maxAge) out.push(`corrections ${f.age.toFixed(0)} s old (max ${rule.maxAge} s)`);
  const sh = sigmaH(f);
  if (rule.maxSigmaH != null) {
    if (sh == null) out.push('no precision from the receiver (turn on GST)');
    else if (sh > rule.maxSigmaH) out.push(`σH ${cm(sh)} (max ${cm(rule.maxSigmaH)})`);
  }
  if (rule.maxSigmaV != null) {
    if (f.sigma_alt == null) {
      if (sh != null) out.push('no vertical precision from the receiver (GST)');
    } else if (f.sigma_alt > rule.maxSigmaV) out.push(`σV ${cm(f.sigma_alt)} (max ${cm(rule.maxSigmaV)})`);
  }
  // Di un ricevitore esterno il telefono non dà né PDOP né satelliti: restano σ e dispersione.
  if (rule.maxPdop != null && f.solution !== 'external') {
    // Senza GSA niente PDOP: vale almeno l'HDOP della GGA, che è sempre più piccolo.
    const dop = f.pdop ?? f.hdop;
    if (dop == null) out.push('no PDOP from the receiver (turn on GSA)');
    else if (dop > rule.maxPdop) out.push(`${f.pdop != null ? 'PDOP' : 'HDOP'} ${dop.toFixed(1)} (max ${rule.maxPdop})`);
  }
  return out;
}

/// Perché una posizione presa al volo (un'epoca sola) non rispetta la regola; null se va bene.
export function oneEpochProblem(rule: Rule, f: Fix): string | null {
  return problems(rule, f)[0] ?? (rule.epochs > 1 ? `this rule averages ${rule.epochs} epochs` : null);
}

export interface Average {
  epochs: number;
  lat: number;
  lon: number;
  hEll: number | null;
  hMsl: number | null;
  solution: Solution;
  sigmaH: number | null;
  sigmaV: number | null;
  spreadH: number;
  spreadV: number | null;
  /// La peggiore età delle correzioni tra le epoche usate, s.
  age: number | null;
  pdop: number | null;
  satellites: number | null;
  /// Ora dell'ultima epoca e stazione di riferimento.
  time: number;
  date: [number, number, number] | null;
  station: string | null;
}

const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
const allOf = (fixes: Fix[], get: (f: Fix) => number | null) => {
  const v = fixes.map(get);
  return v.every((x): x is number => x != null) ? v : null;
};

export function average(fixes: Fix[]): Average | null {
  if (!fixes.length) return null;
  const lat = mean(fixes.map((f) => f.lat));
  const lon = mean(fixes.map((f) => f.lon));
  const mLat = 110574;
  const mLon = mLat * Math.cos((lat * Math.PI) / 180);
  const spreadH = Math.sqrt(mean(fixes.map((f) => ((f.lat - lat) * mLat) ** 2 + ((f.lon - lon) * mLon) ** 2)));
  const he = allOf(fixes, (f) => f.h_ell);
  const hm = allOf(fixes, (f) => f.h_msl);
  const sh = allOf(fixes, sigmaH);
  const sv = allOf(fixes, (f) => f.sigma_alt);
  const pd = allOf(fixes, (f) => f.pdop);
  const sats = allOf(fixes, (f) => f.satellites);
  const ages = fixes.map((f) => f.age).filter((a): a is number => a != null);
  const h = he ?? hm;
  const last = fixes[fixes.length - 1];
  const spreadV = h && Math.sqrt(mean(h.map((x) => (x - mean(h)) ** 2)));
  return {
    epochs: fixes.length,
    lat,
    lon,
    hEll: he && mean(he),
    hMsl: hm && mean(hm),
    solution: fixes.reduce((w, f) => (RANK[f.solution] < RANK[w] ? f.solution : w), 'fix' as Solution),
    sigmaH: sh && mean(sh),
    sigmaV: sv && mean(sv),
    spreadH,
    spreadV,
    age: ages.length ? Math.max(...ages) : null,
    pdop: pd && mean(pd),
    satellites: sats && Math.min(...sats),
    time: last.time,
    date: last.date ?? null,
    station: last.station,
  };
}

/// Perché una media non va bene: le epoche sono più sparse di quanto la regola ammette.
export function spreadProblems(rule: Rule, a: Average): string[] {
  const out: string[] = [];
  if (rule.maxSpreadH != null && a.spreadH > rule.maxSpreadH) out.push(`epochs ${cm(a.spreadH)} apart (max ${cm(rule.maxSpreadH)}), hold the pole still`);
  if (rule.maxSpreadV != null && a.spreadV != null && a.spreadV > rule.maxSpreadV) out.push(`heights ${cm(a.spreadV)} apart (max ${cm(rule.maxSpreadV)}), hold the pole still`);
  return out;
}

/// Un punto misurato: epoche buone consecutive; un'epoca scartata, o epoche troppo sparse fra
/// loro, fanno ripartire il conteggio.
export class Occupation {
  good: Fix[] = [];
  lastProblems: string[] = [];
  readonly rule: Rule;
  constructor(rule: Rule) {
    this.rule = rule;
  }

  push(f: Fix): Average | null {
    const p = problems(this.rule, f);
    if (p.length) return this.restart(p);
    this.good.push(f);
    const avg = this.good.length >= this.rule.epochs ? average(this.good) : null;
    const scattered = avg ? spreadProblems(this.rule, avg) : [];
    if (scattered.length) return this.restart(scattered);
    // Il motivo resta scritto per tutto il nuovo giro: a 5 Hz un'epoca sola non si leggerebbe.
    if (avg) this.lastProblems = [];
    return avg;
  }

  private restart(why: string[]): null {
    this.good = [];
    this.lastProblems = why;
    return null;
  }
}
