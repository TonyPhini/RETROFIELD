import { logEvent } from '../bugreport';

import { $, esc } from './dom';
import { setSelected } from './layers';
import { objectUrls } from './state';
import { haptic } from './touch';

// --- avvisi, pannelli e finestre di dialogo -------------------------------

export function toast(msg: string, ms = 3200) {
  logEvent('info', `toast: ${msg}`);
  const t = $('#toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout((toast as any).timer);
  (toast as any).timer = setTimeout(() => (t.hidden = true), ms);
}

// Avvisi dai moduli che non conoscono l'interfaccia (impostazioni, archivio sicuro).
window.addEventListener('rf:warn', (e) => toast(String((e as CustomEvent).detail), 7000));

/// Da fare quando il pannello aperto ora si chiude o viene sostituito da un altro (per esempio
/// togliere le foto scattate in una scheda poi non salvata). Vale per un pannello solo.
let onLeave: (() => void) | null = null;
export function whenSheetCloses(fn: () => void) {
  onLeave = fn;
}
function leaveSheet() {
  const fn = onLeave;
  onLeave = null;
  try {
    fn?.();
  } catch (e) {
    logEvent('error', `sheet cleanup: ${(e as Error)?.message ?? e}`);
  }
}

export function openSheet(html: string, full = false) {
  leaveSheet();
  const sheet = $('#sheet');
  sheet.className = `sheet${full ? ' full' : ''}`;
  sheet.innerHTML = `<div class="grip"></div>${html}`;
  sheet.hidden = false;
  $('#scrim').hidden = false;
  sheet.scrollTop = 0;
  return sheet;
}

export function closeSheet() {
  leaveSheet();
  $('#sheet').hidden = true;
  $('#scrim').hidden = true;
  objectUrls.splice(0).forEach(URL.revokeObjectURL);
  setSelected(null);
}

$('#scrim').onclick = closeSheet;

/// Chiusura ordinata con il tasto Indietro di Android (o Esc sul computer): prima un dialogo,
/// poi il clinometro, poi il pannello aperto, poi lo strumento di misura/picchettamento.
/// Restituisce true se ha chiuso qualcosa (Android non deve uscire dall'app).
export function handleBack(): boolean {
  const dlgCancel = document.querySelector<HTMLElement>('.dialog-scrim [data-cancel]');
  if (dlgCancel) {
    dlgCancel.click();
    return true;
  }
  const pvClose = document.querySelector<HTMLElement>('.pano-modal #pv-close');
  if (pvClose) {
    pvClose.click();
    return true;
  }
  const skCancel = document.querySelector<HTMLElement>('.sketch-modal #sk-cancel');
  if (skCancel) {
    skCancel.click();
    return true;
  }
  const clinoClose = document.querySelector<HTMLElement>('.clino [data-x]');
  if (clinoClose) {
    clinoClose.click();
    return true;
  }
  if (!$('#sheet').hidden) {
    closeSheet();
    return true;
  }
  const drawCancel = document.querySelector<HTMLElement>('#drawbar:not([hidden]) #d-cancel');
  if (drawCancel) {
    drawCancel.click();
    return true;
  }
  return false;
}
(window as unknown as { __rfBack?: () => boolean }).__rfBack = handleBack;
window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') handleBack();
});

/// Al posto di confirm() e prompt(), che nella WebView di iOS dentro Tauri non compaiono e
/// rispondono subito «annulla». Con `input` chiede un testo; restituisce null se annullato.
export function ask(message: string, opts: { ok?: string; danger?: boolean; input?: string } = {}): Promise<string | null> {
  return new Promise((resolve) => {
    const box = document.createElement('div');
    box.className = 'dialog-scrim';
    box.innerHTML = `<form class="dialog"><p>${esc(message)}</p>${
      opts.input != null ? `<input id="dlg-input" value="${esc(opts.input)}" autocapitalize="off" autocorrect="off">` : ''
    }${opts.danger ? '<p class="hold-hint">Hold the red button to confirm.</p>' : ''}<div class="dialog-actions"><button type="button" class="btn" data-cancel>Cancel</button>
      <button type="${opts.danger ? 'button' : 'submit'}" class="btn ${opts.danger ? 'danger hold' : 'primary'}" data-ok>${esc(opts.ok ?? 'OK')}</button></div></form>`;
    document.body.append(box);
    const input = box.querySelector<HTMLInputElement>('#dlg-input');
    input?.focus();
    const done = (value: string | null) => {
      box.remove();
      resolve(value);
    };
    box.querySelector<HTMLElement>('[data-cancel]')!.onclick = () => done(null);
    // Azione distruttiva: niente Invio né tocco rapido, solo pressione lunga.
    if (opts.danger) holdButton(box.querySelector<HTMLElement>('[data-ok]')!, () => done(input ? input.value : ''));
    box.querySelector('form')!.onsubmit = (ev) => {
      ev.preventDefault();
      if (!opts.danger) done(input ? input.value : '');
    };
  });
}

export async function askConfirm(message: string, ok: string, danger = false): Promise<boolean> {
  return (await ask(message, { ok, danger })) !== null;
}

/// Scelta fra più risposte (per esempio «Sovrascrivi» / «Tieni entrambi»). Le scelte `danger`
/// vanno tenute premute. Restituisce l'id scelto, o null se annullato.
export function choose(message: string, choices: { id: string; label: string; danger?: boolean; primary?: boolean }[]): Promise<string | null> {
  return new Promise((resolve) => {
    const box = document.createElement('div');
    box.className = 'dialog-scrim';
    const anyDanger = choices.some((c) => c.danger);
    box.innerHTML = `<div class="dialog"><p>${esc(message)}</p>${anyDanger ? '<p class="hold-hint">Hold the red button to confirm.</p>' : ''}
      <div class="dialog-actions column">${choices
        .map((c) => `<button type="button" class="btn ${c.danger ? 'danger hold' : c.primary ? 'primary' : ''}" data-choice="${esc(c.id)}">${esc(c.label)}</button>`)
        .join('')}<button type="button" class="btn" data-cancel>Cancel</button></div></div>`;
    document.body.append(box);
    const done = (v: string | null) => {
      box.remove();
      resolve(v);
    };
    box.querySelector<HTMLElement>('[data-cancel]')!.onclick = () => done(null);
    box.querySelectorAll<HTMLElement>('[data-choice]').forEach((b) => {
      const c = choices.find((x) => x.id === b.dataset.choice)!;
      if (c.danger) holdButton(b, () => done(c.id));
      else b.onclick = () => done(c.id);
    });
  });
}

/// Pulsante che agisce solo se tenuto premuto (`ms`): si riempie mentre si tiene il dito,
/// vibra alla fine; un tocco rapido mostra solo il suggerimento.
export const HOLD_MS = 700;
export function holdButton(el: HTMLElement, action: () => void, ms = HOLD_MS) {
  el.classList.add('hold');
  el.style.setProperty('--hold-ms', `${ms}ms`);
  let timer: number | undefined;
  const stop = () => {
    clearTimeout(timer);
    timer = undefined;
    el.classList.remove('holding');
  };
  el.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    el.classList.add('holding');
    timer = window.setTimeout(() => {
      stop();
      haptic('warning');
      action();
    }, ms);
  });
  for (const ev of ['pointerup', 'pointerleave', 'pointercancel'] as const)
    el.addEventListener(ev, () => {
      if (timer !== undefined && ev === 'pointerup') toast('Hold the button to confirm', 1800);
      stop();
    });
  el.addEventListener('click', (e) => e.preventDefault());
  el.addEventListener('contextmenu', (e) => e.preventDefault());
}
