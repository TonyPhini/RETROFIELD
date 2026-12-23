// Progetti nuovi creati dal telefono, nel formato di RustGIS 0.4.
//
// Le parti fisse (chiavi del progetto, della mappa e del layer) ricalcano un progetto
// creato da RustGIS 0.4 stesso con `rustgis-cli run --cmd project.new … layer.template …`:
// RustGIS ha bisogno di trovarle tutte. Le liste di valori vanno in `layer.design.domains`
// (`Coded` per un elenco, `Range` per un intervallo), come le scrive RustGIS.
//
// Niente dipendenze dal browser: il file si prova anche con Node
// (apps/retrofield/scripts/check-newproject.ts).

import type { Attr, Field, Layer, Project, RgisMap } from './rgis';
import * as V from './vocab.ts';

export type FieldType = 'Text' | 'Integer' | 'Double' | 'Boolean';
export type GeometryKind = 'Point' | 'Polyline' | 'Polygon';

export interface FieldSpec {
  name: string;
  type: FieldType;
  alias?: string;
  /// Lista di valori: [codice, descrizione]. Il codice è quello salvato.
  values?: [string | number, string][];
  /// Intervallo ammesso per i campi numerici.
  range?: [number, number];
}

export interface LayerSpec {
  name: string;
  geometry: GeometryKind;
  fields: FieldSpec[];
  /// Nascosto sulla mappa all'apertura (tabelle compilate da elenco: inventario, media).
  hidden?: boolean;
  /// Righe già presenti nel layer nuovo (per esempio la libreria dei codici punto).
  rows?: Record<string, string | number>[];
}

export type TemplateId = 'points' | 'topo' | 'survey' | 'archaeology' | 'geology' | 'empty';

/// Campi compilati da soli quando si crea un elemento (vedi main.ts). I progetti creati
/// prima, in italiano, usano `data` e `rilevatore`: main.ts riconosce anche quelli.
export const AUTO_DATE_FIELD = 'date';
export const AUTO_AUTHOR_FIELD = 'surveyor';

const COMMON: FieldSpec[] = [
  { name: AUTO_DATE_FIELD, type: 'Text', alias: 'Date' },
  { name: AUTO_AUTHOR_FIELD, type: 'Text', alias: 'Surveyor' },
];

/// Est, Nord (sistema del progetto) e quota: compilati dall'app (vedi coordRole in main.ts).
const COORDS: FieldSpec[] = [
  { name: 'easting', type: 'Double', alias: 'Easting (m)' },
  { name: 'northing', type: 'Double', alias: 'Northing (m)' },
  { name: 'elevation', type: 'Double', alias: 'Elevation (m a.s.l.)' },
];

/// Qualità della posizione dal ricevitore GNSS esterno: compilati dall'app quando il punto è
/// misurato col ricevitore (docs/GEODESIA_SENSORI.md §1).
const GNSS: FieldSpec[] = [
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
];

/// Rilievo topografico (field-to-finish): punti codificati, linee costruite dai codici,
/// libreria dei codici, registro del picchettamento. I nomi dei layer li usa main.ts.
export const TOPO = {
  points: 'Survey points',
  linework: 'Linework',
  codes: 'Point codes',
  stakeout: 'Stakeout',
  control: 'Control points',
  design: 'Design points',
  designLines: 'Design lines',
} as const;

export const CODE_KINDS: [string, string][] = [
  ['point', 'Point'],
  ['line', 'Line'],
  ['area', 'Area (closed line)'],
];

export const LINE_CTRL: [string, string][] = [
  ['B', 'B – begin a new line'],
  ['C', 'C – close on the first point'],
  ['E', 'E – end the line'],
];

/// Codici di partenza: si cambiano nel layer «Point codes» (anche in RustGIS).
const DEFAULT_CODES: [string, string, string][] = [
  ['QT', 'Quota / spot height', 'point'],
  ['CS', 'Caposaldo / control point', 'point'],
  ['PI', 'Picchetto / stake', 'point'],
  ['AL', 'Albero / tree', 'point'],
  ['MU', 'Muro / wall', 'line'],
  ['ST', 'Strada, margine / road edge', 'line'],
  ['SE', 'Sentiero / path', 'line'],
  ['FO', 'Fosso / ditch', 'line'],
  ['RE', 'Recinzione / fence', 'line'],
  ['CI', 'Ciglio / scarp edge', 'line'],
  ['PE', 'Piede di scarpata / toe of slope', 'line'],
  ['ED', 'Edificio / building', 'area'],
  ['SC', 'Saggio, scavo / trench', 'area'],
  ['TB', 'Tomba / tomb', 'area'],
];

export const TOPO_LAYERS: LayerSpec[] = [
  {
    name: TOPO.points,
    geometry: 'Point',
    fields: [
      { name: 'name', type: 'Text', alias: 'Point' },
      { name: 'code', type: 'Text', alias: 'Code' },
      { name: 'line', type: 'Text', alias: 'Line no.' },
      { name: 'ctrl', type: 'Text', alias: 'Line command', values: LINE_CTRL },
      { name: 'description', type: 'Text', alias: 'Description' },
      ...COORDS,
      ...GNSS,
      ...COMMON,
    ],
  },
  {
    name: TOPO.linework,
    geometry: 'Polyline',
    fields: [
      { name: 'code', type: 'Text', alias: 'Code' },
      { name: 'line', type: 'Text', alias: 'Line no.' },
      { name: 'closed', type: 'Boolean', alias: 'Closed' },
      { name: 'points', type: 'Text', alias: 'Points' },
      { name: 'length_m', type: 'Double', alias: 'Length (m)' },
    ],
  },
  {
    name: TOPO.stakeout,
    geometry: 'Point',
    fields: [
      { name: 'target', type: 'Text', alias: 'Target' },
      { name: 'd_east', type: 'Double', alias: 'ΔE (m)' },
      { name: 'd_north', type: 'Double', alias: 'ΔN (m)' },
      { name: 'd_h', type: 'Double', alias: 'ΔH, target − staked (m)' },
      { name: 'distance', type: 'Double', alias: 'Distance (m)' },
      ...COORDS,
      ...GNSS,
      ...COMMON,
    ],
  },
  {
    // Punti d'appoggio della localizzazione: posizione misurata col GNSS (geometria e quota)
    // e coordinate note scritte a mano; gli scarti li scrive l'app (main.ts, showLocalization).
    name: TOPO.control,
    geometry: 'Point',
    fields: [
      { name: 'name', type: 'Text', alias: 'Point' },
      { name: 'known_e', type: 'Double', alias: 'Known easting (m)' },
      { name: 'known_n', type: 'Double', alias: 'Known northing (m)' },
      { name: 'known_h', type: 'Double', alias: 'Known elevation (m)' },
      { name: 'use', type: 'Boolean', alias: 'Use in the localization' },
      { name: 'res_e', type: 'Double', alias: 'Residual E (m)' },
      { name: 'res_n', type: 'Double', alias: 'Residual N (m)' },
      { name: 'res_h', type: 'Double', alias: 'Residual H (m)' },
      { name: 'description', type: 'Text', alias: 'Description' },
      ...COORDS,
      ...GNSS,
      ...COMMON,
    ],
  },
  {
    name: TOPO.codes,
    geometry: 'Point',
    hidden: true,
    fields: [
      { name: 'code', type: 'Text', alias: 'Code' },
      { name: 'description', type: 'Text', alias: 'Description' },
      { name: 'kind', type: 'Text', alias: 'Draws', values: CODE_KINDS },
    ],
    rows: DEFAULT_CODES.map(([code, description, kind]) => ({ code, description, kind })),
  },
];

/// Punti di progetto da picchettare, importati da file (CSV di stazione o di CAD): si crea al
/// primo import, non fa parte del modello.
export const DESIGN_LAYER: LayerSpec = {
  name: TOPO.design,
  geometry: 'Point',
  fields: [
    { name: 'name', type: 'Text', alias: 'Point' },
    { name: 'code', type: 'Text', alias: 'Code' },
    { name: 'description', type: 'Text', alias: 'Description' },
    ...COORDS,
    { name: 'source', type: 'Text', alias: 'Imported from' },
  ],
};

/// Linee di progetto importate da DXF (assi, confini, scavi da tracciare): si picchettano come
/// le altre linee. Si crea al primo import.
export const DESIGN_LINES_LAYER: LayerSpec = {
  name: TOPO.designLines,
  geometry: 'Polyline',
  fields: [
    { name: 'name', type: 'Text', alias: 'Line' },
    { name: 'code', type: 'Text', alias: 'Code (DXF layer)' },
    { name: 'length_m', type: 'Double', alias: 'Length (m)' },
    { name: 'source', type: 'Text', alias: 'Imported from' },
  ],
};

const v = (...xs: string[]): [string, string][] => xs.map((x) => [x, x]);

/// Geologia: stazioni, misure strutturali (immersione e inclinazione), campioni, contatti, unità.
export const GEOLOGY_LAYERS: LayerSpec[] = [
  {
    name: 'Structures',
    geometry: 'Point',
    fields: [
      { name: 'station', type: 'Text', alias: 'Station' },
      { name: 'kind', type: 'Text', alias: 'Structure', values: v('Bedding', 'Joint', 'Fault', 'Foliation', 'Cleavage', 'Vein', 'Lineation', 'Fold axis', 'Contact') },
      { name: 'dip_direction', type: 'Double', alias: 'Dip direction (°)', range: [0, 360] },
      { name: 'dip', type: 'Double', alias: 'Dip (°)', range: [0, 90] },
      { name: 'plunge', type: 'Double', alias: 'Plunge, lineations (°)', range: [0, 90] },
      { name: 'trend', type: 'Double', alias: 'Trend, lineations (°)', range: [0, 360] },
      { name: 'quality', type: 'Text', alias: 'Quality', values: v('Measured', 'Estimated', 'Inferred') },
      { name: 'notes', type: 'Text', alias: 'Notes' },
      ...COORDS,
      ...COMMON,
      { name: 'photo', type: 'Text', alias: 'Photo' },
    ],
  },
  {
    name: 'Stations',
    geometry: 'Point',
    fields: [
      { name: 'code', type: 'Text', alias: 'Station' },
      { name: 'outcrop', type: 'Text', alias: 'Outcrop', values: v('Natural outcrop', 'Road cut', 'Quarry', 'Trench', 'Borehole', 'Float / loose blocks') },
      { name: 'lithology', type: 'Text', alias: 'Lithology', values: v('Sandstone', 'Siltstone', 'Mudstone / shale', 'Conglomerate', 'Limestone', 'Dolostone', 'Marl', 'Evaporite', 'Tuff', 'Lava', 'Granite', 'Basalt', 'Schist', 'Gneiss', 'Marble', 'Quartzite', 'Clay', 'Sand', 'Gravel', 'Soil') },
      { name: 'formation', type: 'Text', alias: 'Formation / unit' },
      { name: 'description', type: 'Text', alias: 'Description' },
      ...COORDS,
      ...GNSS,
      ...COMMON,
      { name: 'photo', type: 'Text', alias: 'Photo' },
    ],
  },
  {
    name: 'Samples',
    geometry: 'Point',
    fields: [
      { name: 'code', type: 'Text', alias: 'Sample' },
      { name: 'station', type: 'Text', alias: 'Station' },
      { name: 'kind', type: 'Text', alias: 'Type', values: v('Rock', 'Sediment', 'Soil', 'Fossil', 'Water', 'Mineral', 'Core') },
      { name: 'purpose', type: 'Text', alias: 'Purpose', values: v('Thin section', 'Geochemistry', 'Dating', 'Palaeontology', 'Grain size', 'Reference') },
      { name: 'depth_m', type: 'Double', alias: 'Depth (m)' },
      { name: 'description', type: 'Text', alias: 'Description' },
      ...COORDS,
      ...COMMON,
      { name: 'photo', type: 'Text', alias: 'Photo' },
    ],
  },
  {
    name: 'Contacts',
    geometry: 'Polyline',
    fields: [
      { name: 'kind', type: 'Text', alias: 'Contact', values: v('Stratigraphic', 'Unconformity', 'Fault', 'Thrust', 'Intrusive', 'Inferred') },
      { name: 'certainty', type: 'Text', alias: 'Certainty', values: v('Observed', 'Approximate', 'Inferred', 'Concealed') },
      { name: 'notes', type: 'Text', alias: 'Notes' },
      ...COMMON,
    ],
  },
  {
    name: 'Units',
    geometry: 'Polygon',
    fields: [
      { name: 'unit', type: 'Text', alias: 'Unit' },
      { name: 'lithology', type: 'Text', alias: 'Lithology' },
      { name: 'age', type: 'Text', alias: 'Age' },
      { name: 'area_m2', type: 'Double', alias: 'Area (m²)' },
      ...COMMON,
    ],
  },
];

/// Archeologia internazionale (vocabolari in inglese): reperti, unità di ricognizione, siti, evidenze.
export const ARCHAEOLOGY_LAYERS: LayerSpec[] = [
  {
    name: 'Finds',
    geometry: 'Point',
    fields: [
      { name: 'code', type: 'Text', alias: 'Find number' },
      { name: 'survey_unit', type: 'Text', alias: 'Survey unit' },
      { name: 'site', type: 'Text', alias: 'Site' },
      { name: 'material', type: 'Text', alias: 'Material', values: v('Pottery', 'Tile / brick', 'Glass', 'Metal', 'Stone', 'Lithic', 'Bone', 'Shell', 'Coin', 'Plaster', 'Other') },
      { name: 'type', type: 'Text', alias: 'Object / type' },
      { name: 'period', type: 'Text', alias: 'Period', values: v('Prehistoric', 'Bronze Age', 'Iron Age', 'Archaic', 'Classical', 'Hellenistic', 'Roman', 'Late Antique', 'Medieval', 'Post-medieval', 'Modern', 'Undated') },
      { name: 'quantity', type: 'Integer', alias: 'Quantity', range: [1, 9999] },
      { name: 'description', type: 'Text', alias: 'Description' },
      ...COORDS,
      ...GNSS,
      ...COMMON,
      { name: 'photo', type: 'Text', alias: 'Photo' },
    ],
  },
  {
    name: 'Features',
    geometry: 'Polygon',
    fields: [
      { name: 'code', type: 'Text', alias: 'Feature' },
      { name: 'kind', type: 'Text', alias: 'Type', values: v('Wall', 'Pit', 'Ditch', 'Floor', 'Burial', 'Hearth', 'Road', 'Structure', 'Scatter', 'Other') },
      { name: 'period', type: 'Text', alias: 'Period' },
      { name: 'description', type: 'Text', alias: 'Description' },
      { name: 'area_m2', type: 'Double', alias: 'Area (m²)' },
      ...COMMON,
      { name: 'photo', type: 'Text', alias: 'Photo' },
    ],
  },
  {
    name: 'Survey units',
    geometry: 'Polygon',
    fields: [
      { name: 'code', type: 'Text', alias: 'Survey unit' },
      { name: 'land_use', type: 'Text', alias: 'Land use', values: v('Ploughed', 'Arable, crops', 'Pasture', 'Olive grove / orchard', 'Vineyard', 'Woodland', 'Scrub', 'Built-up', 'Other') },
      { name: 'visibility', type: 'Integer', alias: 'Visibility (%)', range: [0, 100] },
      { name: 'walkers', type: 'Integer', alias: 'Walkers', range: [1, 50] },
      { name: 'spacing_m', type: 'Double', alias: 'Walker spacing (m)' },
      { name: 'finds_count', type: 'Integer', alias: 'Finds counted' },
      { name: 'area_m2', type: 'Double', alias: 'Area (m²)' },
      { name: 'notes', type: 'Text', alias: 'Notes' },
      ...COMMON,
    ],
  },
  {
    name: 'Sites',
    geometry: 'Polygon',
    fields: [
      { name: 'code', type: 'Text', alias: 'Site' },
      { name: 'name', type: 'Text', alias: 'Name' },
      { name: 'kind', type: 'Text', alias: 'Type', values: v('Settlement', 'Villa / farm', 'Cemetery', 'Sanctuary', 'Fortification', 'Production', 'Road', 'Find scatter', 'Other') },
      { name: 'period', type: 'Text', alias: 'Periods' },
      { name: 'description', type: 'Text', alias: 'Description' },
      { name: 'area_m2', type: 'Double', alias: 'Area (m²)' },
      ...COMMON,
    ],
  },
];

export type ProfileId = 'survey' | 'archaeology' | 'geology';

/// Profili di lavoro: i modelli proposti per primi e il layer principale di «Add».
export const PROFILES: Record<ProfileId, { label: string; templates: TemplateId[]; mainLayers: string[] }> = {
  survey: { label: 'Survey', templates: ['topo', 'points', 'empty'], mainLayers: [TOPO.points, TOPO.control, TOPO.stakeout] },
  archaeology: { label: 'Archaeology', templates: ['archaeology', 'survey', 'points', 'empty'], mainLayers: ['Finds', 'Reperti', 'Survey units', 'Sites'] },
  geology: { label: 'Geology', templates: ['geology', 'points', 'empty'], mainLayers: ['Structures', 'Stations', 'Samples'] },
};

export const TEMPLATES: Record<TemplateId, { label: string; description: string; layers: LayerSpec[] }> = {
  points: {
    label: 'Point survey',
    description: 'One point layer with name, description, date, surveyor and photo.',
    layers: [
      {
        name: 'Points',
        geometry: 'Point',
        fields: [
          { name: 'name', type: 'Text', alias: 'Name' },
          { name: 'description', type: 'Text', alias: 'Description' },
          ...COORDS,
          ...GNSS,
          ...COMMON,
          { name: 'photo', type: 'Text', alias: 'Photo' },
        ],
      },
    ],
  },
  geology: {
    label: 'Geological survey',
    description: 'Structural measurements (dip direction and dip), stations with lithology, samples, contacts and map units.',
    layers: GEOLOGY_LAYERS,
  },
  archaeology: {
    label: 'Archaeological survey (international)',
    description: 'Finds, features, survey units with visibility and walkers, and sites, with English value lists.',
    layers: ARCHAEOLOGY_LAYERS,
  },
  topo: {
    label: 'Topographic survey',
    description: 'Coded points with automatic linework, a code library and a stakeout log.',
    layers: TOPO_LAYERS,
  },
  survey: {
    label: 'Archaeological survey (GNA)',
    description:
      'Field survey aligned with the GNA records: project area, survey units, transects, sites, bags, finds, lab inventory and media. Italian values, codes like 2026-UR-001.',
    layers: [
      {
        name: 'Finds',
        geometry: 'Point',
        fields: [
          { name: 'code', type: 'Text', alias: 'Code' },
          { name: 'bag', type: 'Text', alias: 'Bag' },
          { name: 'survey_unit', type: 'Text', alias: 'Survey unit' },
          { name: 'site', type: 'Text', alias: 'Site' },
          { name: 'class', type: 'Text', alias: 'Class', values: V.CLASSES },
          { name: 'part', type: 'Text', alias: 'Part', values: V.PART },
          { name: 'quantity', type: 'Integer', alias: 'Quantity', range: [1, 9999] },
          { name: 'period', type: 'Text', alias: 'Period', values: V.PERIOD_VALUES },
          { name: 'year_from', type: 'Integer', alias: 'From year (− = BC)' },
          { name: 'year_to', type: 'Integer', alias: 'To year (− = BC)' },
          { name: 'description', type: 'Text', alias: 'Description' },
          ...COORDS,
          ...GNSS,
          ...COMMON,
          { name: 'photo', type: 'Text', alias: 'Photo' },
        ],
      },
      {
        name: 'Bags',
        geometry: 'Point',
        fields: [
          { name: 'code', type: 'Text', alias: 'Code' },
          { name: 'survey_unit', type: 'Text', alias: 'Survey unit' },
          { name: 'site', type: 'Text', alias: 'Site' },
          { name: 'collection_method', type: 'Text', alias: 'Collection method', values: V.COLLECTION_METHOD },
          { name: 'description', type: 'Text', alias: 'Contents / notes' },
          ...COMMON,
          { name: 'photo', type: 'Text', alias: 'Photo' },
        ],
      },
      {
        name: 'Transects',
        geometry: 'Polyline',
        fields: [
          { name: 'survey_unit', type: 'Text', alias: 'Survey unit' },
          { name: 'walker', type: 'Text', alias: 'Walker' },
          { name: 'visibility', type: 'Integer', alias: 'Visibility', values: V.VISIBILITY },
          { name: 'sherds', type: 'Integer', alias: 'Sherds counted', range: [0, 99999] },
          { name: 'notes', type: 'Text', alias: 'Notes' },
          ...COMMON,
        ],
      },
      {
        name: 'Sites',
        geometry: 'Polygon',
        fields: [
          { name: 'code', type: 'Text', alias: 'Code' },
          { name: 'survey_unit', type: 'Text', alias: 'Survey unit' },
          { name: 'site_type', type: 'Text', alias: 'Type', values: V.SITE_TYPE },
          { name: 'period_from', type: 'Text', alias: 'Period from', values: V.PERIOD_VALUES },
          { name: 'period_to', type: 'Text', alias: 'Period to', values: V.PERIOD_VALUES },
          { name: 'year_from', type: 'Integer', alias: 'From year (− = BC)' },
          { name: 'year_to', type: 'Integer', alias: 'To year (− = BC)' },
          { name: 'interpretation', type: 'Text', alias: 'Interpretation', values: V.INTERPRETATION },
          { name: 'density', type: 'Text', alias: 'Density of finds', values: V.DENSITY },
          { name: 'reliability', type: 'Text', alias: 'Reliability', values: V.RELIABILITY },
          { name: 'area_m2', type: 'Double', alias: 'Area (m²)' },
          { name: 'description', type: 'Text', alias: 'Description' },
          ...COMMON,
          { name: 'photo', type: 'Text', alias: 'Photo' },
        ],
      },
      {
        name: 'Survey units',
        geometry: 'Polygon',
        fields: [
          { name: 'code', type: 'Text', alias: 'Code' },
          { name: 'land_use', type: 'Text', alias: 'Land use', values: V.LAND_USE },
          { name: 'visibility', type: 'Integer', alias: 'Visibility', values: V.VISIBILITY },
          { name: 'light', type: 'Text', alias: 'Light', values: V.LIGHT },
          { name: 'method', type: 'Text', alias: 'Method', values: V.SURVEY_METHOD },
          { name: 'spacing', type: 'Double', alias: 'Walker spacing (m)', range: [1, 100] },
          { name: 'coverage_pct', type: 'Integer', alias: 'Area walked (%)', range: [0, 100] },
          { name: 'walkers', type: 'Text', alias: 'Walkers' },
          { name: 'area_m2', type: 'Double', alias: 'Area (m²)' },
          { name: 'notes', type: 'Text', alias: 'Notes' },
          ...COMMON,
          { name: 'photo', type: 'Text', alias: 'Photo' },
        ],
      },
      {
        name: 'Project area',
        geometry: 'Polygon',
        fields: [
          { name: 'code', type: 'Text', alias: 'Code' },
          { name: 'title', type: 'Text', alias: 'Title' },
          { name: 'gna_code', type: 'Text', alias: 'GNA project code (from ICA)' },
          { name: 'purpose', type: 'Text', alias: 'Purpose', values: [['Ricerca', 'Ricerca'], ['Archeologia preventiva', 'Archeologia preventiva'], ['Tesi', 'Tesi di laurea o dottorato'], ['Altro', 'Altro']] },
          { name: 'institution', type: 'Text', alias: 'Institution' },
          { name: 'director', type: 'Text', alias: 'Scientific director' },
          { name: 'date_start', type: 'Text', alias: 'Start date' },
          { name: 'date_end', type: 'Text', alias: 'End date' },
          { name: 'area_m2', type: 'Double', alias: 'Area (m²)' },
          { name: 'notes', type: 'Text', alias: 'Notes' },
        ],
      },
      {
        name: 'Lab inventory',
        geometry: 'Point',
        hidden: true,
        fields: [
          { name: 'code', type: 'Text', alias: 'Inventory no.' },
          { name: 'bag', type: 'Text', alias: 'Bag' },
          { name: 'class', type: 'Text', alias: 'Class', values: V.CLASSES },
          { name: 'part', type: 'Text', alias: 'Part', values: V.PART },
          { name: 'form', type: 'Text', alias: 'Form / type' },
          { name: 'quantity', type: 'Integer', alias: 'Quantity', range: [1, 99999] },
          { name: 'weight_g', type: 'Double', alias: 'Weight (g)' },
          { name: 'diagnostic', type: 'Boolean', alias: 'Diagnostic' },
          { name: 'period', type: 'Text', alias: 'Period', values: V.PERIOD_VALUES },
          { name: 'year_from', type: 'Integer', alias: 'From year (− = BC)' },
          { name: 'year_to', type: 'Integer', alias: 'To year (− = BC)' },
          { name: 'typology_ref', type: 'Text', alias: 'Typology / comparisons' },
          { name: 'description', type: 'Text', alias: 'Description' },
          ...COMMON,
          { name: 'photo', type: 'Text', alias: 'Photo' },
        ],
      },
      {
        name: 'Media',
        geometry: 'Point',
        hidden: true,
        fields: [
          { name: 'code', type: 'Text', alias: 'Code' },
          { name: 'record', type: 'Text', alias: 'Linked record (code)' },
          { name: 'media_type', type: 'Text', alias: 'Type', values: V.MEDIA_TYPE },
          { name: 'description', type: 'Text', alias: 'Description' },
          ...COMMON,
          { name: 'photo', type: 'Text', alias: 'File' },
        ],
      },
    ],
  },
  empty: {
    label: 'Empty',
    description: 'No layers: add your own.',
    layers: [],
  },
};

const R = 6378137;

/// Centro in gradi → camera di RustGIS (Web Mercator, metri per pixel).
function camera([lon, lat]: [number, number], res = 2.5) {
  const x = ((lon * Math.PI) / 180) * R;
  const y = R * Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360));
  return { center: { x, y }, res, bearing: 0.0, pitch: 0.0 };
}

const COLORS: [number, number, number][] = [
  [224, 123, 57],
  [46, 134, 193],
  [192, 57, 43],
  [39, 174, 96],
  [142, 68, 173],
  [243, 156, 18],
];

function renderer(geometry: GeometryKind, index: number) {
  const [r, g, b] = COLORS[index % COLORS.length];
  if (geometry === 'Point')
    return { Single: { fill: [r, g, b, 255], stroke: [255, 255, 255, 255], stroke_width: 1.0, size: 8.0, marker: 'Circle' } };
  if (geometry === 'Polyline')
    return { Single: { fill: [r, g, b, 255], stroke: [r, g, b, 255], stroke_width: 2.0, size: 0.0, marker: 'Circle' } };
  return { Single: { fill: [r, g, b, 60], stroke: [r, g, b, 255], stroke_width: 2.0, size: 0.0, marker: 'Circle' } };
}

function domainOf(spec: FieldSpec) {
  const attr = (v: string | number): Attr =>
    typeof v === 'number' ? (Number.isInteger(v) && spec.type === 'Integer' ? { Int: v } : { Float: v }) : { Text: v };
  if (spec.values?.length) return { field: spec.name, kind: { Coded: spec.values.map(([code, label]) => [attr(code), label]) } };
  if (spec.range) return { field: spec.name, kind: { Range: { min: spec.range[0], max: spec.range[1] } } };
  return null;
}

/// Un layer vuoto con le chiavi che RustGIS 0.4 si aspetta.
export function makeLayer(id: number, spec: LayerSpec, index = 0): Layer {
  const labelField = spec.fields.find((f) => f.type === 'Text' && !isAuto(f.name) && f.name !== 'photo' && f.name !== 'foto')?.name ?? null;
  return {
    id,
    name: spec.name,
    visible: !spec.hidden,
    dataset: {
      name: spec.name,
      geometry_type: spec.geometry,
      fields: spec.fields.map((f) => ({ name: f.name, ty: f.type, alias: f.alias ?? null })),
      features: [],
      source: null,
    },
    renderer: renderer(spec.geometry, index),
    labels: {
      enabled: labelField != null,
      field: labelField ?? '',
      size: 11.0,
      color: [30, 30, 30, 255],
      halo: true,
      bold: false,
      min_scale: null,
      max_scale: null,
      closest: null,
      farthest: null,
      placement: 'Auto',
    },
    transparency: 0.0,
    min_scale: null,
    max_scale: null,
    definition_query: null,
    selection: [],
    expanded: true,
    selectable: true,
    graphics: false,
    blend: 'Normal',
    mask: null,
    display_filters: [],
    aggregation: null,
    extrusion: null,
    priority: 0,
    design: {
      domains: spec.fields.map(domainOf).filter((d) => d != null),
      subtypes: null,
      rules: [],
      contingent: [],
      archive: null,
      templates: [],
    },
    geometry_rev: 0,
  };
}

function isAuto(name: string) {
  return name === AUTO_DATE_FIELD || name === AUTO_AUTHOR_FIELD;
}

/// Sfondi del progetto: il satellite di Esri acceso (solo online), OpenStreetMap in alternativa.
/// Sono sfondi online: per l'uso offline servono fonti che lo permettono (docs/ARCHITETTURA.md).
const TILES = [
  {
    name: 'Esri World Imagery (satellite)',
    kind: 'raster',
    url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
    minZoom: 0,
    maxZoom: 19,
    tileSize: 256,
    attribution: 'Tiles © Esri — Source: Esri, Maxar, Earthstar Geographics, and the GIS User Community',
    visible: true,
    opacity: 1.0,
  },
  {
    name: 'OpenStreetMap',
    kind: 'raster',
    url: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
    minZoom: 0,
    maxZoom: 19,
    tileSize: 256,
    attribution: '© OpenStreetMap contributors',
    visible: false,
    opacity: 1.0,
  },
];

/// Un progetto nuovo dal modello scelto, centrato su `center` (lon, lat).
export function newProject(name: string, template: TemplateId, center: [number, number]): Project {
  const specs = TEMPLATES[template].layers;
  const layers = specs.map((spec, i) => makeLayer(i + 1, spec, i));
  specs.forEach((spec, i) => fillRows(layers[i], spec, center));
  const map: RgisMap = {
    name: 'Map',
    layers,
    basemap: 'Paper',
    tiles: TILES.map((t) => ({ ...t })),
    camera: camera(center),
    bookmarks: [],
    graticule: false,
    projection: 'WebMercator',
    popup_mode: 'Topmost',
    label_display: { paused: false, locked: false, show_unplaced: false },
    editing: {
      relationships: [],
      snapping: { enabled: false, tolerance_px: 10.0, vertex: true, edge: true, end: true },
      topology: [],
      settings: { enabled: true, show_vertices: true, elevation: 'None', ground_to_grid: null },
    },
    swipe: null,
    view: {
      effects: {
        stars: true,
        sun_time: null,
        weather: 'None',
        vignette: false,
        edges: false,
        tilt_shift: false,
        grain: false,
        brightness: 0.0,
        contrast: 0.0,
        saturation: 0.0,
        sepia: 0.0,
      },
      wireframe: false,
      clip_distance: null,
      terrain: null,
    },
    animation: [],
    next_layer_id: layers.length + 1,
  };
  return {
    format: 1,
    name,
    maps: [map],
    active_map: 0,
    tables: [],
    next_table_id: 1,
    gp_history: [],
    layouts: [],
    folders: [],
    styles: [],
    ramps: [],
    tasks: [],
    gp_env: { extent: null, cell_size: null },
    models: [],
    workspaces: [],
    link_views: false,
    jobs: [],
    offline_areas: [],
    reports: [],
    presentations: [],
    notebooks: [],
    dl_models: [],
    shared: [],
    data_stores: [],
  };
}

/// Le righe iniziali di un layer (`spec.rows`), con un punto qualsiasi come geometria: sono
/// tabelle nascoste.
function fillRows(layer: Layer, spec: LayerSpec, at: [number, number]) {
  for (const row of spec.rows ?? [])
    layer.dataset.features.push({
      id: layer.dataset.features.length + 1,
      geometry: { Point: { x: at[0], y: at[1] } },
      attrs: layer.dataset.fields.map((f): Attr => {
        const v = row[f.name];
        return v == null ? 'Null' : typeof v === 'number' ? (f.ty === 'Integer' ? { Int: v } : { Float: v }) : { Text: v };
      }),
    });
}

/// Aggiunge un layer in cima alla mappa (in RustGIS il primo dell'elenco è quello sopra).
export function addLayer(map: RgisMap, spec: LayerSpec, at: [number, number] = [0, 0]): Layer {
  const next = typeof map.next_layer_id === 'number' ? map.next_layer_id : Math.max(0, ...map.layers.map((l) => l.id)) + 1;
  const layer = makeLayer(next, spec, map.layers.length);
  fillRows(layer, spec, at);
  map.layers.unshift(layer);
  map.next_layer_id = next + 1;
  return layer;
}

/// Aggiunge un campo a un layer: gli elementi già rilevati ricevono un valore vuoto.
export function addField(layer: Layer, spec: FieldSpec) {
  if (layer.dataset.fields.some((f) => f.name.toLowerCase() === spec.name.toLowerCase()))
    throw new Error(`Layer “${layer.name}” already has a field “${spec.name}”`);
  if (!/^[\p{L}_][\p{L}\p{N}_]*$/u.test(spec.name))
    throw new Error('A field name can only contain letters, digits and _ (no spaces), and cannot start with a digit');
  layer.dataset.fields.push({ name: spec.name, ty: spec.type, alias: spec.alias ?? null } as Field);
  for (const f of layer.dataset.features) f.attrs.push('Null');
  const domain = domainOf(spec);
  if (domain) {
    const design = (layer.design ??= { domains: [], subtypes: null, rules: [], contingent: [], archive: null, templates: [] }) as {
      domains: unknown[];
    };
    design.domains.push(domain);
  }
}

export type Domain =
  | { kind: 'coded'; options: { value: string | number | boolean | null; label: string }[] }
  | { kind: 'range'; min: number; max: number };

/// La lista di valori o l'intervallo di un campo, se RustGIS ne ha uno.
export function domainFor(layer: Layer, field: string): Domain | null {
  const design = layer.design as { domains?: { field: string; kind: any }[] } | undefined;
  const d = design?.domains?.find((x) => x.field.toLowerCase() === field.toLowerCase());
  if (!d) return null;
  if (d.kind?.Coded)
    return {
      kind: 'coded',
      options: (d.kind.Coded as [Attr, string][]).map(([code, label]) => {
        const value =
          code && typeof code === 'object'
            ? 'Text' in code
              ? code.Text
              : 'Int' in code
                ? code.Int
                : 'Float' in code
                  ? code.Float
                  : 'Bool' in code
                    ? code.Bool
                    : null
            : null;
        return { value, label: label || String(value) };
      }),
    };
  if (d.kind?.Range) return { kind: 'range', min: d.kind.Range.min, max: d.kind.Range.max };
  return null;
}
