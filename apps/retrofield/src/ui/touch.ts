import { inApp } from '../api';
import { invoke } from '../invoke';

// --- tocco: vibrazione e stato «premuto» dei pulsanti -----------------------

/// Vibrazione al tocco (iPhone e Android; niente nel browser).
export function haptic(kind: 'light' | 'success' | 'warning' = 'light') {
  if (inApp) invoke('plugin:device|haptic', { kind }).catch(() => undefined);
}
// Pulsanti principali e Annulla: un piccolo colpo appena il dito tocca, prima del rilascio.
document.addEventListener('pointerdown', (e) => {
  const b = (e.target as HTMLElement).closest('button.primary, .btn.primary, #d-cancel');
  if (b && !(b as HTMLButtonElement).disabled) haptic('light');
});
// Stato «premuto» visibile col dito: nelle WebView :active non è affidabile; resta almeno 120 ms,
// così si vede anche un tocco rapido.
let pressedEl: HTMLElement | null = null;
let pressedAt = 0;
document.addEventListener('pointerdown', (e) => {
  pressedEl = (e.target as HTMLElement).closest<HTMLElement>('button, .btn, .list label, summary');
  pressedAt = performance.now();
  pressedEl?.classList.add('pressed');
});
const release = () => {
  const el = pressedEl;
  pressedEl = null;
  if (el) setTimeout(() => el.classList.remove('pressed'), Math.max(0, 120 - (performance.now() - pressedAt)));
};
for (const ev of ['pointerup', 'pointercancel', 'pointerleave', 'scroll'] as const) document.addEventListener(ev, release, { passive: true, capture: ev === 'scroll' });
