import { setSyncedLayer, type Attr, type Layer, type RgisMap } from '../rgis';
import * as G from '../gnss';
import { type LocalProject } from '../store';

// --- stato -----------------------------------------------------------------

type Mode =
  | { kind: 'idle' }
  | { kind: 'draw'; layerId: number; editFid?: number; vertices: [number, number][]; selectedVertex?: number }
  | { kind: 'stake'; layerId: number; fid: number }
  | { kind: 'ruler'; vertices: [number, number][] };

export let current: LocalProject | null = null;
export let mode: Mode = { kind: 'idle' };
/// L'ultima posizione; `at` = quando è arrivata, `fix` = l'epoca del ricevitore esterno da cui
/// viene (null: GPS del telefono). Le coordinate sono quelle misurate, senza localizzazione.
export let gps: { lngLat: [number, number]; accuracy: number; altitude: number | null; at: number; fix: G.Fix | null } | null = null;
/// Una posizione più vecchia di così non si usa per mettere punti (telefono bloccato, app
/// sospesa). Il ricevitore ne manda almeno una al secondo: se tace, dopo 5 s non vale più.
const GPS_FRESH_MS = 15000;
export const RECEIVER_FRESH_MS = 5000;
export const gpsFresh = () => !!gps && Date.now() - gps.at < (gps.fix ? RECEIVER_FRESH_MS : GPS_FRESH_MS);
export let followGps = false;
export let basemap = 0; // indice in tiles; -1 OpenStreetMap; -2 nessuno
/// Visibilità scelta in campo: resta sul dispositivo, non cambia il progetto.
export const visibility = new Map<number, boolean>();
export const isVisible = (l: Layer) => visibility.get(l.id) ?? l.visible !== false;
export let selected: { layerId: number; fid: number } | null = null;
export const objectUrls: string[] = [];

export const activeMap = (): RgisMap => current!.local.maps[current!.local.active_map ?? 0] ?? current!.local.maps[0];
setSyncedLayer((id) => current?.base.maps[current.local.active_map ?? 0]?.layers.find((l) => l.id === id));
export const findLayer = (id: number) => activeMap().layers.find((l) => l.id === id)!;
export const editable = (l: Layer) => l.dataset.geometry_type !== 'None' && l.selectable !== false;

/// La posizione GPS su cui è stato portato il mirino («To GPS») e la quota del punto in corso.
/// `lngLat` è quella misurata, `centre` dove sta il mirino (localizzata, se la localizzazione è attiva).
export let gpsSnap: { lngLat: [number, number]; centre: [number, number]; altitude: number | null; accuracy: number; fix: G.Fix | null } | null = null;
export let waitingForGps = false;
export let pendingElevation: number | null = null;
/// Campi di qualità GNSS del punto in corso (gnss_sol, gnss_sh…).
export let pendingQuality: Record<string, Attr> | null = null;

/// Cambia lo stato condiviso dagli altri moduli (le variabili esportate si leggono ma non si assegnano da fuori).
export function setState(s: Partial<{ selected: typeof selected; waitingForGps: typeof waitingForGps; gpsSnap: typeof gpsSnap; gps: typeof gps; pendingElevation: typeof pendingElevation; pendingQuality: typeof pendingQuality; mode: typeof mode; followGps: typeof followGps; basemap: typeof basemap; current: typeof current }>) {
  if ('selected' in s) selected = s.selected as typeof selected;
  if ('waitingForGps' in s) waitingForGps = s.waitingForGps as typeof waitingForGps;
  if ('gpsSnap' in s) gpsSnap = s.gpsSnap as typeof gpsSnap;
  if ('gps' in s) gps = s.gps as typeof gps;
  if ('pendingElevation' in s) pendingElevation = s.pendingElevation as typeof pendingElevation;
  if ('pendingQuality' in s) pendingQuality = s.pendingQuality as typeof pendingQuality;
  if ('mode' in s) mode = s.mode as typeof mode;
  if ('followGps' in s) followGps = s.followGps as typeof followGps;
  if ('basemap' in s) basemap = s.basemap as typeof basemap;
  if ('current' in s) current = s.current as typeof current;
}
