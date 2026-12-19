import { formatPlane, planeFromNormal, screenNormal, type Plane } from '../geology';

import { esc, icon } from './dom';
import { toast } from './sheet';
import { haptic } from './touch';

// --- bussola-clinometro: giacitura col telefono appoggiato sul piano ------------------------
//
// Si usa l'orientamento del telefono (DeviceOrientationEvent): su Android l'evento «assoluto»
// riferito al nord; su iPhone l'angolo α è relativo e si allinea al nord con webkitCompassHeading.
// Il nord è quello magnetico: si aggiunge la declinazione impostata (positiva verso est).

const DECL_KEY = 'rf.geo.declination';
const N_SAMPLES = 25;

function declination(): number {
  try {
    return Number(localStorage.getItem(DECL_KEY)) || 0;
  } catch {
    return 0;
  }
}

/// Apre il clinometro; `onUse` riceve la giacitura (già corretta per la declinazione).
export async function showClinometer(onUse: (p: Plane) => void) {
  // iPhone: il permesso va chiesto dentro il tocco che apre il clinometro.
  const DOE = window.DeviceOrientationEvent as unknown as { requestPermission?: () => Promise<string> } | undefined;
  if (!DOE) return toast('This device has no orientation sensors');
  if (typeof DOE.requestPermission === 'function') {
    try {
      if ((await DOE.requestPermission()) !== 'granted') return toast('Motion access denied: allow it in Settings → RETROFIELD');
    } catch {
      /* già concesso o non richiesto */
    }
  }

  const box = document.createElement('div');
  box.className = 'clino';
  box.innerHTML = `
    <div class="clino-card">
      <div class="clino-head"><b>Dip / dip direction</b><button class="icon-btn" data-x aria-label="Close">${icon('x')}</button></div>
      <p class="muted">Lay the phone flat on the plane (back or screen on the rock) and hold it still.</p>
      <div class="clino-read"><span id="cl-val">–––/––</span><small id="cl-state">waiting for the sensors…</small></div>
      <svg class="clino-dial" viewBox="-110 -110 220 220" aria-hidden="true">
        <circle r="100" class="ring"/><text y="-84" class="n">N</text>
        <g id="cl-needle"><line x1="-70" y1="0" x2="70" y2="0" class="strike"/><line x1="0" y1="0" x2="0" y2="-40" class="tick"/></g>
      </svg>
      <div class="field"><label for="cl-decl">Magnetic declination<small>° east (+) or west (−); Italy ≈ +3 to +5</small></label>
        <input id="cl-decl" inputmode="decimal" value="${esc(declination())}"></div>
      <div class="dialog-actions"><button class="btn" id="cl-hold">Freeze</button><button class="btn primary" id="cl-use" disabled>${icon('check')} Use</button></div>
    </div>`;
  document.body.append(box);
  const $b = <T extends HTMLElement>(s: string) => box.querySelector<T>(s)!;

  const samples: [number, number, number][] = [];
  let frozen: Plane | null = null;
  let current: Plane | null = null;
  let iosOffset: number | null = null;
  let gotAbsolute = false;

  const decl = () => Number($b<HTMLInputElement>('#cl-decl').value.replace(',', '.')) || 0;
  const show = (p: Plane, steady: boolean) => {
    $b('#cl-val').textContent = formatPlane(p);
    $b('#cl-state').textContent = frozen ? 'frozen' : steady ? 'steady' : 'hold still…';
    $b('#cl-state').className = frozen || steady ? 'ok' : '';
    // Simbolo: la direzione orizzontale, il trattino verso l'immersione.
    $b('#cl-needle').setAttribute('transform', `rotate(${p.dipDir})`);
    $b<HTMLButtonElement>('#cl-use').disabled = false;
  };

  const onOrientation = (e: DeviceOrientationEvent, absolute: boolean) => {
    if (frozen || e.alpha == null || e.beta == null || e.gamma == null) return;
    if (absolute) gotAbsolute = true;
    else if (gotAbsolute) return;
    let alpha = e.alpha;
    const heading = (e as unknown as { webkitCompassHeading?: number }).webkitCompassHeading;
    if (!absolute && heading != null && heading >= 0) {
      // iPhone: α relativo; lo scarto dal nord si stima quando il telefono non è troppo inclinato.
      const off = (360 - heading - e.alpha + 720) % 360;
      if (Math.abs(e.beta) < 60 && Math.abs(e.gamma) < 60) iosOffset = iosOffset == null ? off : iosOffset + (((off - iosOffset + 540) % 360) - 180) * 0.1;
      if (iosOffset == null) return;
      alpha = e.alpha + iosOffset;
    } else if (!absolute && !(e as unknown as { absolute?: boolean }).absolute) {
      $b('#cl-state').textContent = 'no compass: dip only';
    }
    samples.push(screenNormal(alpha, e.beta, e.gamma));
    if (samples.length > N_SAMPLES) samples.shift();
    const sum = samples.reduce((s, v) => {
      // Normali verso l'alto prima di fare la media.
      const k = v[2] < 0 ? -1 : 1;
      return [s[0] + k * v[0], s[1] + k * v[1], s[2] + k * v[2]] as [number, number, number];
    }, [0, 0, 0] as [number, number, number]);
    const p = planeFromNormal(sum);
    // Stabile se le ultime letture stanno entro ~1°.
    const R = Math.hypot(...sum) / samples.length;
    const steady = samples.length >= 10 && R > 0.99985;
    current = { dipDir: (p.dipDir + decl() + 360) % 360, dip: p.dip };
    show(current, steady);
  };
  const onAbs = (e: Event) => onOrientation(e as DeviceOrientationEvent, true);
  const onRel = (e: Event) => onOrientation(e as DeviceOrientationEvent, false);
  window.addEventListener('deviceorientationabsolute', onAbs);
  window.addEventListener('deviceorientation', onRel);

  const close = () => {
    window.removeEventListener('deviceorientationabsolute', onAbs);
    window.removeEventListener('deviceorientation', onRel);
    box.remove();
  };
  $b('[data-x]').onclick = close;
  $b('#cl-decl').onchange = () => {
    try {
      localStorage.setItem(DECL_KEY, String(decl()));
    } catch {
      /* niente */
    }
    samples.length = 0;
  };
  $b('#cl-hold').onclick = () => {
    if (frozen) {
      frozen = null;
      samples.length = 0;
      $b('#cl-hold').textContent = 'Freeze';
      return;
    }
    if (!current) return;
    frozen = current;
    haptic('success');
    $b('#cl-hold').textContent = 'Measure again';
    show(frozen, true);
  };
  $b('#cl-use').onclick = () => {
    const p = frozen ?? current;
    if (!p) return;
    close();
    haptic('success');
    onUse({ dipDir: Math.round(p.dipDir * 10) / 10, dip: Math.round(p.dip * 10) / 10 });
  };
  setTimeout(() => {
    if (!samples.length && box.isConnected) $b('#cl-state').textContent = 'no orientation sensor (try on the phone)';
  }, 2500);
}
