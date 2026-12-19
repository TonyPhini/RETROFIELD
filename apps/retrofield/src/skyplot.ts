// Generatori SVG 1-bit per Skyplot satellitare, grafico SNR dB-Hz e utilità NMEA 0183
// (modulo puro, senza dipendenze DOM o Tauri).

export interface SkySat {
  constellation: string;
  prn: number;
  elevation: number | null;
  azimuth: number | null;
  snr: number | null;
  used: boolean;
}

const escSvg = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

/// Calcola il checksum NMEA 0183 (`$BODY*CS`) per una frase senza `$`.
export function nmeaWithChecksum(body: string): string {
  let cs = 0;
  for (let i = 0; i < body.length; i++) cs ^= body.charCodeAt(i);
  return `$${body}*${cs.toString(16).toUpperCase().padStart(2, '0')}`;
}

/// Skyplot polare 1-bit SVG: zenith al centro (90°), orizzonte sul bordo (0°), Nord in alto.
/// Simboli: ○ GPS, □ GLONASS, △ Galileo, ◇ BeiDou; pieno = usato in soluzione, vuoto = tracciato/debole.
export function renderSkyplotSvg(sats: SkySat[], size = 240): string {
  const cx = size / 2;
  const cy = size / 2;
  const rMax = size * 0.41;
  const ring = (elDeg: number, dashed = false) => {
    const r = rMax * (1 - elDeg / 90);
    return `<circle cx="${cx}" cy="${cy}" r="${r.toFixed(1)}" fill="none" stroke="#111" stroke-width="${elDeg === 0 ? 1.8 : 0.9}"${dashed ? ' stroke-dasharray="3 3"' : ''}/>`;
  };
  const labels = [
    ['N', cx, cy - rMax - 6],
    ['E', cx + rMax + 9, cy + 4],
    ['S', cx, cy + rMax + 12],
    ['W', cx - rMax - 9, cy + 4],
  ]
    .map(
      ([t, x, y]) =>
        `<text x="${x}" y="${y}" text-anchor="middle" font-family="monospace" font-size="11" font-weight="700" fill="#111">${t}</text>`,
    )
    .join('');

  const marks = sats
    .filter((s) => s.elevation != null && s.azimuth != null && s.elevation >= 0 && s.elevation <= 90)
    .map((s) => {
      const r = rMax * (1 - s.elevation! / 90);
      const az = (s.azimuth! * Math.PI) / 180;
      const x = cx + r * Math.sin(az);
      const y = cy - r * Math.cos(az);
      const fill = s.used ? '#111' : '#fff';
      const stroke = s.used ? '#fff' : '#111';
      let glyph: string;
      if (s.constellation === 'GLO') {
        glyph = `<rect x="${(x - 6).toFixed(1)}" y="${(y - 6).toFixed(1)}" width="12" height="12" fill="${fill}" stroke="#111" stroke-width="1.4"/>`;
      } else if (s.constellation === 'GAL') {
        glyph = `<polygon points="${x.toFixed(1)},${(y - 7).toFixed(1)} ${(x + 6.5).toFixed(1)},${(y + 5.5).toFixed(1)} ${(x - 6.5).toFixed(1)},${(y + 5.5).toFixed(1)}" fill="${fill}" stroke="#111" stroke-width="1.4"/>`;
      } else if (s.constellation === 'BDS') {
        glyph = `<polygon points="${x.toFixed(1)},${(y - 7).toFixed(1)} ${(x + 7).toFixed(1)},${y.toFixed(1)} ${x.toFixed(1)},${(y + 7).toFixed(1)} ${(x - 7).toFixed(1)},${y.toFixed(1)}" fill="${fill}" stroke="#111" stroke-width="1.4"/>`;
      } else {
        glyph = `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="6.5" fill="${fill}" stroke="#111" stroke-width="1.4"/>`;
      }
      const prefix = s.constellation === 'GLO' ? 'R' : s.constellation === 'GAL' ? 'E' : s.constellation === 'BDS' ? 'C' : 'G';
      const lbl = `<text x="${(x + 8).toFixed(1)}" y="${(y + 3).toFixed(1)}" font-family="monospace" font-size="9" font-weight="700" fill="#111">${escSvg(`${prefix}${s.prn}`)}</text>`;
      const dot = s.used ? `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="1.5" fill="${stroke}"/>` : '';
      return `<g>${glyph}${dot}${lbl}</g>`;
    })
    .join('');

  return `<svg viewBox="0 0 ${size} ${size}" width="${size}" height="${size}" style="display:block;margin:0 auto;background:#fff;border:2px solid #111">
    ${ring(0)}${ring(30, true)}${ring(60, true)}
    <line x1="${cx - rMax}" y1="${cy}" x2="${cx + rMax}" y2="${cy}" stroke="#111" stroke-width="0.8" stroke-dasharray="2 3"/>
    <line x1="${cx}" y1="${cy - rMax}" x2="${cx}" y2="${cy + rMax}" stroke="#111" stroke-width="0.8" stroke-dasharray="2 3"/>
    ${labels}${marks}
  </svg>`;
}

/// Grafico a barre SNR (dB-Hz) per i satelliti in vista.
export function renderSnrBarsSvg(sats: SkySat[], w = 320, h = 92): string {
  const list = [...sats].sort((a, b) => (b.snr ?? 0) - (a.snr ?? 0)).slice(0, 16);
  if (!list.length) return '';
  const padB = 18;
  const chartH = h - padB - 10;
  const slot = (w - 16) / Math.max(1, list.length);
  const bw = Math.max(8, slot - 3);
  const bars = list
    .map((s, i) => {
      const snr = Math.max(0, Math.min(55, s.snr ?? 0));
      const bh = (snr / 55) * chartH;
      const x = 8 + i * slot;
      const y = h - padB - bh;
      const prefix = s.constellation === 'GLO' ? 'R' : s.constellation === 'GAL' ? 'E' : s.constellation === 'BDS' ? 'C' : 'G';
      return `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${bw.toFixed(1)}" height="${bh.toFixed(1)}" fill="${s.used ? '#111' : '#fff'}" stroke="#111" stroke-width="1.2"/>
        <text x="${(x + bw / 2).toFixed(1)}" y="${(h - 5).toFixed(1)}" text-anchor="middle" font-family="monospace" font-size="8" fill="#111">${escSvg(`${prefix}${s.prn}`)}</text>`;
    })
    .join('');
  const y30 = h - padB - (30 / 55) * chartH;
  return `<svg viewBox="0 0 ${w} ${h}" width="100%" style="display:block;background:#fff;border:2px solid #111">
    <line x1="4" y1="${y30.toFixed(1)}" x2="${w - 4}" y2="${y30.toFixed(1)}" stroke="#111" stroke-width="0.8" stroke-dasharray="3 2"/>
    ${bars}
  </svg>`;
}
