// La direzione in cui guarda il telefono: foto e punti fuori centro («Offset»).
//
// Android dà l'orientamento riferito al nord solo nell'evento «absolute»: l'altro parte da una
// direzione qualsiasi e non dice dov'è il nord. L'iPhone dà la bussola in webkitCompassHeading.
// Tutti e due danno il nord magnetico.

import { cameraHeading } from '../geology';

const DECL_KEY = 'rf.geo.declination';

/// Declinazione magnetica impostata (positiva verso est), la stessa del clinometro.
export function declination(): number {
  try {
    return Number(localStorage.getItem(DECL_KEY)) || 0;
  } catch {
    return 0;
  }
}

export function setDeclination(v: number) {
  try {
    localStorage.setItem(DECL_KEY, String(v));
  } catch {
    /* niente */
  }
}

let last: { heading: number; at: number } | null = null;

function onOrientation(ev: Event) {
  const e = ev as DeviceOrientationEvent & { webkitCompassHeading?: number };
  const ios = e.webkitCompassHeading;
  let heading: number | null = null;
  if (typeof ios === 'number') heading = Number.isFinite(ios) && ios >= 0 ? ios : null;
  else if ((e.absolute || ev.type === 'deviceorientationabsolute') && e.alpha != null && e.beta != null && e.gamma != null)
    heading = cameraHeading(e.alpha, e.beta, e.gamma);
  if (heading != null) last = { heading, at: Date.now() };
}
if (typeof window !== 'undefined' && 'DeviceOrientationEvent' in window) {
  window.addEventListener('deviceorientationabsolute', onOrientation, { passive: true });
  window.addEventListener('deviceorientation', onOrientation, { passive: true });
}

/// Direzione dal nord magnetico, in gradi; `null` se la bussola non c'è o non parla da un po'.
export function magneticHeading(): number | null {
  return last && Date.now() - last.at < 3000 ? last.heading : null;
}

/// L'iPhone dà la bussola solo dopo un permesso, da chiedere dentro un tocco. Falso se è negato.
export async function allowCompass(): Promise<boolean> {
  const DOE = window.DeviceOrientationEvent as unknown as { requestPermission?: () => Promise<string> } | undefined;
  if (typeof DOE?.requestPermission !== 'function') return !!DOE;
  try {
    return (await DOE.requestPermission()) === 'granted';
  } catch {
    return true; // già concesso o non richiesto
  }
}
