// Editor di schizzo/annotazione 1-bit sopra una foto (penna rossa/nera/bianca, frecce, testo).

import { icon } from './dom';
import { ask } from './sheet';

type Tool = 'pen' | 'arrow' | 'text';
interface Stroke {
  tool: Tool;
  color: string;
  width: number;
  pts: [number, number][];
  text?: string;
}

/// Apre l'editor a schermo intero sopra la foto; restituisce il nuovo JPEG o null se annullato.
export function openPhotoSketch(source: Blob): Promise<Blob | null> {
  return new Promise((resolve) => {
    const imgUrl = URL.createObjectURL(source);
    const img = new Image();
    img.onload = () => {
      const box = document.createElement('div');
      box.className = 'sketch-modal';
      box.innerHTML = `
        <div class="sketch-top">
          <button type="button" class="btn" id="sk-cancel">${icon('x')} Cancel</button>
          <div class="sketch-tools">
            <button type="button" class="btn on" data-tool="pen">Pen</button>
            <button type="button" class="btn" data-tool="arrow">Arrow</button>
            <button type="button" class="btn" data-tool="text">Text</button>
            <button type="button" class="btn" data-color="#e3001b" style="background:#e3001b;color:#fff">R</button>
            <button type="button" class="btn" data-color="#000000" style="background:#000;color:#fff">B</button>
            <button type="button" class="btn" data-color="#ffffff" style="background:#fff;color:#000">W</button>
          </div>
          <button type="button" class="btn" id="sk-undo">${icon('undo')}</button>
          <button type="button" class="btn primary" id="sk-save">${icon('check')} Save</button>
        </div>
        <div class="sketch-stage"><canvas id="sk-canvas"></canvas></div>`;
      document.body.append(box);

      const canvas = box.querySelector<HTMLCanvasElement>('#sk-canvas')!;
      const maxDim = 1600;
      const scale = Math.min(1, maxDim / Math.max(img.naturalWidth, img.naturalHeight));
      canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
      canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
      const ctx = canvas.getContext('2d')!;

      let tool: Tool = 'pen';
      let color = '#e3001b';
      const strokes: Stroke[] = [];
      let active: Stroke | null = null;

      const redraw = () => {
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        for (const s of [...strokes, ...(active ? [active] : [])]) {
          ctx.strokeStyle = s.color;
          ctx.fillStyle = s.color;
          ctx.lineWidth = s.width;
          ctx.lineCap = 'round';
          ctx.lineJoin = 'round';
          if (s.tool === 'pen' && s.pts.length) {
            ctx.beginPath();
            ctx.moveTo(s.pts[0][0], s.pts[0][1]);
            for (let i = 1; i < s.pts.length; i++) ctx.lineTo(s.pts[i][0], s.pts[i][1]);
            ctx.stroke();
          } else if (s.tool === 'arrow' && s.pts.length >= 2) {
            const [x1, y1] = s.pts[0];
            const [x2, y2] = s.pts[s.pts.length - 1];
            ctx.beginPath();
            ctx.moveTo(x1, y1);
            ctx.lineTo(x2, y2);
            ctx.stroke();
            const ang = Math.atan2(y2 - y1, x2 - x1);
            const head = Math.max(18, s.width * 4);
            ctx.beginPath();
            ctx.moveTo(x2, y2);
            ctx.lineTo(x2 - head * Math.cos(ang - 0.45), y2 - head * Math.sin(ang - 0.45));
            ctx.lineTo(x2 - head * Math.cos(ang + 0.45), y2 - head * Math.sin(ang + 0.45));
            ctx.closePath();
            ctx.fill();
          } else if (s.tool === 'text' && s.pts.length && s.text) {
            const fontSize = Math.max(24, Math.round(canvas.width / 26));
            ctx.font = `bold ${fontSize}px monospace`;
            const [x, y] = s.pts[0];
            ctx.lineWidth = 4;
            ctx.strokeStyle = s.color === '#ffffff' ? '#000000' : '#ffffff';
            ctx.strokeText(s.text, x, y);
            ctx.fillStyle = s.color;
            ctx.fillText(s.text, x, y);
          }
        }
      };

      const toCanvas = (ev: PointerEvent): [number, number] => {
        const r = canvas.getBoundingClientRect();
        return [
          ((ev.clientX - r.left) / r.width) * canvas.width,
          ((ev.clientY - r.top) / r.height) * canvas.height,
        ];
      };

      canvas.addEventListener('pointerdown', async (ev) => {
        ev.preventDefault();
        const pt = toCanvas(ev);
        if (tool === 'text') {
          const label = (await ask('Annotation text:', { ok: 'Add', input: '' }))?.trim();
          if (label) {
            strokes.push({ tool: 'text', color, width: Math.max(4, canvas.width / 180), pts: [pt], text: label });
            redraw();
          }
          return;
        }
        canvas.setPointerCapture(ev.pointerId);
        active = { tool, color, width: Math.max(5, Math.round(canvas.width / 160)), pts: [pt] };
        redraw();
      });

      canvas.addEventListener('pointermove', (ev) => {
        if (!active) return;
        const pt = toCanvas(ev);
        if (active.tool === 'arrow') active.pts = [active.pts[0], pt];
        else active.pts.push(pt);
        redraw();
      });

      const endStroke = () => {
        if (!active) return;
        if (active.pts.length >= 2 || active.tool === 'pen') strokes.push(active);
        active = null;
        redraw();
      };
      canvas.addEventListener('pointerup', endStroke);
      canvas.addEventListener('pointercancel', endStroke);

      box.querySelectorAll<HTMLElement>('[data-tool]').forEach((b) => {
        b.onclick = () => {
          tool = b.dataset.tool as Tool;
          box.querySelectorAll<HTMLElement>('[data-tool]').forEach((x) => x.classList.toggle('on', x === b));
        };
      });
      box.querySelectorAll<HTMLElement>('[data-color]').forEach((b) => {
        b.onclick = () => {
          color = b.dataset.color!;
          box.querySelectorAll<HTMLElement>('[data-color]').forEach((x) => x.classList.toggle('on', x === b));
        };
      });
      box.querySelector<HTMLElement>('#sk-undo')!.onclick = () => {
        strokes.pop();
        redraw();
      };

      const finish = (out: Blob | null) => {
        URL.revokeObjectURL(imgUrl);
        box.remove();
        resolve(out);
      };
      box.querySelector<HTMLElement>('#sk-cancel')!.onclick = () => finish(null);
      box.querySelector<HTMLElement>('#sk-save')!.onclick = () => {
        canvas.toBlob((blob) => finish(blob), 'image/jpeg', 0.85);
      };

      redraw();
    };
    img.onerror = () => {
      URL.revokeObjectURL(imgUrl);
      resolve(null);
    };
    img.src = imgUrl;
  });
}
