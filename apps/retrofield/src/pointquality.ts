// Le colonne di qualità di un punto misurato col GNSS: gli stessi nomi nei campi dei layer e nel
// CSV di scambio (docs/FORMATO_CSV.md). Senza interfaccia: scripts/check-pointquality.ts.

export interface QualityField {
  name: string;
  type: 'Text' | 'Integer' | 'Double';
  alias: string;
}

/// Compilati dall'app quando il punto è misurato col ricevitore (docs/GEODESIA_SENSORI.md §1).
export const GNSS_FIELDS: QualityField[] = [
  { name: 'gnss_sol', type: 'Text', alias: 'GNSS solution' },
  { name: 'gnss_sh', type: 'Double', alias: 'σH (m)' },
  { name: 'gnss_sv', type: 'Double', alias: 'σV (m)' },
  { name: 'gnss_sat', type: 'Integer', alias: 'Satellites' },
  { name: 'gnss_pdop', type: 'Double', alias: 'PDOP' },
  { name: 'gnss_ep', type: 'Integer', alias: 'Epochs' },
  { name: 'gnss_spr', type: 'Double', alias: 'Spread of the epochs (m)' },
  { name: 'gnss_age', type: 'Double', alias: 'Age of the corrections (s)' },
  { name: 'gnss_ant', type: 'Text', alias: 'Antenna height' },
  { name: 'gnss_corr', type: 'Text', alias: 'Corrections source' },
  { name: 'h_ell', type: 'Double', alias: 'Ellipsoidal height (m)' },
  { name: 'time_utc', type: 'Text', alias: 'Time (UTC)' },
  { name: 'base', type: 'Text', alias: 'Base station' },
];

/// Covarianza in m², assi est, nord, alto nel punto. Un ricevitore NMEA non la dà: arriva solo
/// da un file, e il campo si aggiunge al layer quando serve.
export const COVARIANCE_FIELDS: QualityField[] = [
  { name: 'cov_ee', type: 'Double', alias: 'Covariance EE (m²)' },
  { name: 'cov_en', type: 'Double', alias: 'Covariance EN (m²)' },
  { name: 'cov_eu', type: 'Double', alias: 'Covariance EU (m²)' },
  { name: 'cov_nn', type: 'Double', alias: 'Covariance NN (m²)' },
  { name: 'cov_nu', type: 'Double', alias: 'Covariance NU (m²)' },
  { name: 'cov_uu', type: 'Double', alias: 'Covariance UU (m²)' },
];

export const QUALITY_FIELDS: QualityField[] = [...GNSS_FIELDS, ...COVARIANCE_FIELDS];

export type Quality = Record<string, string | number>;

export interface QualityColumn {
  field: QualityField;
  at: number;
}

/// Quali colonne dell'intestazione sono di qualità (maiuscole e spazi intorno non contano).
export function qualityColumns(header: string[]): QualityColumn[] {
  const names = header.map((h) => h.trim().toLowerCase());
  return QUALITY_FIELDS.map((field) => ({ field, at: names.indexOf(field.name) })).filter((c) => c.at >= 0);
}

const UTC = /^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d+)?)?Z$/;
/// Numeri che non possono essere negativi.
const POSITIVE = /^(gnss_(sh|sv|sat|pdop|ep|spr|age)|cov_(ee|nn|uu))$/;
const COV = COVARIANCE_FIELDS.map((f) => f.name);

/// La qualità di una riga. Un valore impossibile non si salva: `left` dice quale e perché.
export function readQuality(cells: string[], columns: QualityColumn[], num: (s: string) => number | null): { quality: Quality; left: string[] } {
  const quality: Quality = {};
  const left: string[] = [];
  for (const { field, at } of columns) {
    const raw = (cells[at] ?? '').trim();
    if (!raw) continue;
    if (field.type === 'Text') {
      if (field.name === 'time_utc' && !(UTC.test(raw) && Number.isFinite(Date.parse(raw)))) left.push('time_utc is not like 2026-12-23T14:03:05Z');
      else quality[field.name] = field.name === 'gnss_sol' ? raw.toLowerCase() : raw;
      continue;
    }
    const v = num(raw);
    if (v == null) left.push(`${field.name} is not a number`);
    else if (v < 0 && POSITIVE.test(field.name)) left.push(`${field.name} is negative`);
    else if (field.type === 'Integer' && !Number.isInteger(v)) left.push(`${field.name} is not a whole number`);
    else quality[field.name] = v;
  }
  const c = (n: string) => quality[n] as number | undefined;
  const dropCovariance = (why: string) => {
    left.push(why);
    for (const n of COV) delete quality[n];
  };
  // Una covarianza non può superare il prodotto delle due σ.
  const impossible = ([['ee', 'nn', 'en'], ['ee', 'uu', 'eu'], ['nn', 'uu', 'nu']] as const).some(([a, b, ab]) => {
    const [va, vb, cab] = [c(`cov_${a}`), c(`cov_${b}`), c(`cov_${ab}`)];
    return cab != null && cab !== 0 && (va == null || vb == null || Math.abs(cab) > Math.sqrt(va * vb) * 1.001);
  });
  const sh = () => (c('cov_ee') != null && c('cov_nn') != null ? Math.sqrt(c('cov_ee')! + c('cov_nn')!) : null);
  if (impossible) dropCovariance('the covariance is not possible');
  else if (sh() && c('gnss_sh') && Math.abs(Math.log10(sh()! / c('gnss_sh')!)) > 1) dropCovariance('the covariance does not match gnss_sh (is it in m²?)');
  const round = (v: number) => Math.round(v * 1e5) / 1e5;
  if (c('gnss_sh') == null && sh() != null) quality.gnss_sh = round(sh()!);
  if (c('gnss_sv') == null && c('cov_uu') != null) quality.gnss_sv = round(Math.sqrt(c('cov_uu')!));
  return { quality, left };
}

/// Data e ora UTC di un'epoca. Il ricevitore dà i secondi del giorno, e la data solo con la RMC:
/// senza, è il giorno che porta l'ora più vicina a quella del telefono.
export function utcTime(seconds: number, date: [number, number, number] | null | undefined, now = Date.now()): string | null {
  if (!Number.isFinite(seconds) || seconds < 0 || seconds > 86401) return null;
  const DAY = 86_400_000;
  let ms = date ? Date.UTC(date[0], date[1] - 1, date[2]) + seconds * 1000 : Math.floor(now / DAY) * DAY + seconds * 1000;
  if (!date) ms += ms - now > DAY / 2 ? -DAY : now - ms > DAY / 2 ? DAY : 0;
  return new Date(Math.round(ms)).toISOString().replace('.000Z', 'Z');
}
