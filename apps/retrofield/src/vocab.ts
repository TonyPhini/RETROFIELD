// Vocabolari controllati della ricognizione, in un solo posto (come i thesaurus delle banche
// dati archeologiche): i modelli di progetto li copiano nelle liste di valori dei layer.
// Valori in italiano, allineati per concetto alle schede GNA (MOPR, RCG, MOSI) e ICCD.
// La corrispondenza campo per campo con il template GNA va verificata sul manuale ICA prima
// di esportare verso il geopackage del Ministero (docs/BANCA_DATI.md).

const list = (values: string[]): [string, string][] => values.map((v) => [v, v]);

/// Periodi con anni indicativi (negativi = a.C.), per l'Italia centrale tirrenica: servono a
/// proporre l'intervallo di anni quando si sceglie il periodo; si correggono a mano.
export const PERIODS: { name: string; from: number | null; to: number | null }[] = [
  { name: 'Preistoria', from: null, to: -3500 },
  { name: 'Eneolitico', from: -3500, to: -2300 },
  { name: 'Età del Bronzo', from: -2300, to: -950 },
  { name: 'Prima età del Ferro', from: -950, to: -730 },
  { name: 'Età orientalizzante e arcaica', from: -730, to: -509 },
  { name: 'Età repubblicana', from: -509, to: -27 },
  { name: 'Età imperiale', from: -27, to: 284 },
  { name: 'Tarda antichità', from: 284, to: 568 },
  { name: 'Altomedioevo', from: 568, to: 1000 },
  { name: 'Bassomedioevo', from: 1000, to: 1492 },
  { name: 'Età moderna', from: 1492, to: 1815 },
  { name: 'Età contemporanea', from: 1815, to: null },
  { name: 'Non determinabile', from: null, to: null },
];

export const PERIOD_VALUES = list(PERIODS.map((p) => p.name));

export const LAND_USE = list([
  'Arato',
  'Fresato / erpicato',
  'Seminato',
  'Prato / pascolo',
  'Oliveto',
  'Vigneto',
  'Frutteto',
  'Bosco',
  'Incolto',
  'Urbanizzato',
  'Altro',
]);

/// Visibilità del suolo: codice numerico (per le analisi) e descrizione.
export const VISIBILITY: [number, string][] = [
  [0, '0 – nulla'],
  [1, '1 – scarsa'],
  [2, '2 – mediocre'],
  [3, '3 – discreta'],
  [4, '4 – buona'],
  [5, '5 – ottima'],
];

export const LIGHT = list(['Sole', 'Nuvoloso', 'Controluce', 'Dopo la pioggia']);

export const SURVEY_METHOD = list([
  'Sistematica per transetti',
  'Sistematica a griglia',
  'Non sistematica',
  'Mirata',
  'Verifica di segnalazione',
]);

export const SITE_TYPE = list([
  'Area di frammenti fittili',
  'Concentrazione di materiali',
  'Area di materiale edilizio',
  'Struttura affiorante',
  'Anomalia (traccia da foto aerea o da terreno)',
  'Rinvenimento sporadico',
]);

export const INTERPRETATION = list([
  'Insediamento',
  'Villa / fattoria',
  'Necropoli / sepoltura',
  'Area produttiva',
  'Luogo di culto',
  'Viabilità',
  'Opera idraulica',
  'Non determinabile',
]);

export const DENSITY = list(['Bassa', 'Media', 'Alta']);

export const RELIABILITY = list(['Certa', 'Probabile', 'Incerta']);

export const COLLECTION_METHOD = list([
  'Selettiva (diagnostici)',
  'Totale',
  'Per quadrati di griglia',
  'Campionamento',
]);

/// Classi dei materiali di superficie più comuni in Italia centrale.
export const CLASSES = list([
  "Ceramica d'impasto",
  'Ceramica comune',
  'Ceramica da fuoco',
  'Ceramica a vernice nera',
  'Terra sigillata',
  'Ceramica a pareti sottili',
  'Anfore',
  'Dolio',
  'Laterizi',
  'Ceramica medievale',
  'Maiolica',
  'Vetro',
  'Metallo',
  'Industria litica',
  'Moneta',
  'Intonaco / tessere',
  'Altro',
]);

export const PART = list(['Orlo', 'Ansa', 'Fondo', 'Piede', 'Parete', 'Parete decorata', 'Puntale', 'Profilo completo']);

export const MEDIA_TYPE = list(['Foto', 'Disegno', 'Rilievo', 'Video', 'Documento']);

/// Prefisso dei codici automatici per layer: «2026-UR-001». Il numero riparte ogni anno.
export const CODE_PREFIX: Record<string, string> = {
  'Project area': 'PR',
  'Survey units': 'UR',
  Sites: 'UT',
  Bags: 'S',
  Finds: 'R',
  'Lab inventory': 'INV',
  Media: 'M',
};

/// Campi che rimandano a un altro layer per codice: si scelgono da elenco e, se il punto cade
/// dentro un poligono del layer collegato, si compilano da soli.
export const RELATIONS: Record<string, string> = {
  survey_unit: 'Survey units',
  site: 'Sites',
  bag: 'Bags',
};

/// Layer che si compilano da tabella, senza mirino: la posizione è quella del sacchetto
/// collegato (o il centro della mappa).
export const TABLE_LAYERS = new Set(['Lab inventory', 'Media', 'Point codes']);
