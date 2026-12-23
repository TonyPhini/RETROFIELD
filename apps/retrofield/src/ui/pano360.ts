// Viewer 360° offline in WebGL (equirettangolare 2:1 + dual-fisheye Samsung Gear 360 SM-C200)
// e strumento di geotagging automatico degli scatti 360° da una traccia GPS/RTK o file GPX.

import { addLayer as addProjectLayer, type LayerSpec } from '../newproject';
import { isSmC200DualFisheye, matchPhotosToTrack, parseExifDateTime } from '../pano360';
import { nextFeatureId, type Attr, type Layer } from '../rgis';
import { files } from '../store';
import { parseGpx, type TrackPoint } from '../tracks';

import { $, esc, icon } from './dom';
import { persist } from './form';
import { renderProject } from './layers';
import { layerByName } from './links';
import { map } from './map';
import { applyPhotoExif } from './photostamp';
import { closeSheet, openSheet, toast } from './sheet';
import { activeMap, current } from './state';
import { setAttr } from './survey';
import { savedTracksForGeotag } from './tracks';

export const PANORAMAS_LAYER_NAME = 'Panoramas 360';

const PANORAMAS_SPEC: LayerSpec = {
  name: PANORAMAS_LAYER_NAME,
  geometry: 'Point',
  fields: [
    { name: 'name', type: 'Text', alias: 'Station' },
    { name: 'date', type: 'Text', alias: 'Date' },
    { name: 'heading', type: 'Double', alias: 'Heading (°)' },
    { name: 'elevation', type: 'Double', alias: 'Elevation (m)' },
    { name: 'foto', type: 'Text', alias: '360° Photo' },
    { name: 'source', type: 'Text', alias: 'Camera / Track' },
  ],
};

// --- 1. Viewer WebGL 360° offline (Equirectangular + SM-C200 Dual-Fisheye) ---

const VERT_SRC = `
attribute vec2 a_pos;
varying vec2 v_uv;
void main() {
  v_uv = a_pos;
  gl_Position = vec4(a_pos, 0.0, 1.0);
}`;

const FRAG_SRC = `
precision highp float;
varying vec2 v_uv;
uniform sampler2D u_tex;
uniform float u_yaw;
uniform float u_pitch;
uniform float u_fov;
uniform float u_aspect;
uniform int u_mode; // 0 = equirectangular 2:1, 1 = SM-C200 dual-fisheye (195 deg)

const float PI = 3.14159265359;

vec3 dirFromScreen(vec2 ndc) {
  float tanHalf = tan(u_fov * 0.5);
  vec3 d = normalize(vec3(ndc.x * u_aspect * tanHalf, ndc.y * tanHalf, 1.0));
  // Pitch attorno a X
  float cp = cos(u_pitch), sp = sin(u_pitch);
  d = vec3(d.x, d.y * cp - d.z * sp, d.y * sp + d.z * cp);
  // Yaw attorno a Y
  float cy = cos(u_yaw), sy = sin(u_yaw);
  d = vec3(d.x * cy + d.z * sy, d.y, -d.x * sy + d.z * cy);
  return normalize(d);
}

vec4 sampleEquirect(vec3 d) {
  float lon = atan(d.x, d.z);
  float lat = asin(clamp(d.y, -1.0, 1.0));
  vec2 uv = vec2(lon / (2.0 * PI) + 0.5, 0.5 - lat / PI);
  return texture2D(u_tex, uv);
}

vec4 sampleDualFisheye(vec3 d) {
  // Samsung Gear 360 SM-C200: due emisferi affiancati (sinistra = fronte +Z, destra = retro -Z), ~195° FOV
  float halfFov = 195.0 * 0.5 * PI / 180.0;
  float rScale = 0.485; // raggio utile del cerchio fisheye nella metà fotogramma
  bool front = d.z >= 0.0;
  vec3 ld = front ? d : vec3(-d.x, d.y, -d.z);
  float theta = acos(clamp(ld.z, -1.0, 1.0));
  float r = (theta / halfFov) * rScale;
  float phi = atan(ld.y, ld.x);
  vec2 c = front ? vec2(0.25, 0.5) : vec2(0.75, 0.5);
  vec2 uv = vec2(c.x + r * cos(phi) * 0.5, c.y - r * sin(phi));
  return texture2D(u_tex, clamp(uv, 0.001, 0.999));
}

void main() {
  vec3 d = dirFromScreen(v_uv);
  gl_FragColor = (u_mode == 1) ? sampleDualFisheye(d) : sampleEquirect(d);
}`;

export function openPanoViewer(source: Blob, title = '360° Panorama') {
  const imgUrl = URL.createObjectURL(source);
  const img = new Image();
  img.onload = () => {
    const dualDefault = isSmC200DualFisheye(img.naturalWidth, img.naturalHeight);
    let mode = dualDefault ? 1 : 0;
    let yaw = 0;
    let pitch = 0;
    let fovDeg = 78;

    const box = document.createElement('div');
    box.className = 'sketch-modal pano-modal';
    box.innerHTML = `
      <div class="sketch-top">
        <button type="button" class="btn" id="pv-close">${icon('x')} Close</button>
        <div class="sketch-tools">
          <button type="button" class="btn${mode === 0 ? ' on' : ''}" id="pv-eq">Equirect</button>
          <button type="button" class="btn${mode === 1 ? ' on' : ''}" id="pv-df">SM-C200 Fisheye</button>
          <button type="button" class="btn" id="pv-zin">+</button>
          <button type="button" class="btn" id="pv-zout">−</button>
        </div>
        <span id="pv-hdg" style="font-size:16px;padding:0 6px">${esc(title)} · 000°</span>
      </div>
      <div class="sketch-stage" style="padding:0"><canvas id="pv-canvas" style="width:100%;height:100%;border:0"></canvas></div>`;
    document.body.append(box);

    const canvas = box.querySelector<HTMLCanvasElement>('#pv-canvas')!;
    const gl = (canvas.getContext('webgl', { antialias: true }) ||
      canvas.getContext('experimental-webgl')) as WebGLRenderingContext | null;
    const ctx2d = !gl ? canvas.getContext('2d') : null;
    if (!gl && !ctx2d) {
      URL.revokeObjectURL(imgUrl);
      box.remove();
      toast('Canvas not available for 360° viewer');
      return;
    }

    let uYaw: WebGLUniformLocation | null = null;
    let uPitch: WebGLUniformLocation | null = null;
    let uFov: WebGLUniformLocation | null = null;
    let uAspect: WebGLUniformLocation | null = null;
    let uMode: WebGLUniformLocation | null = null;

    if (gl) {
      const compile = (type: number, src: string) => {
        const sh = gl.createShader(type)!;
        gl.shaderSource(sh, src);
        gl.compileShader(sh);
        return sh;
      };
      const prog = gl.createProgram()!;
      gl.attachShader(prog, compile(gl.VERTEX_SHADER, VERT_SRC));
      gl.attachShader(prog, compile(gl.FRAGMENT_SHADER, FRAG_SRC));
      gl.linkProgram(prog);
      gl.useProgram(prog);

      const buf = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, buf);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
      const locPos = gl.getAttribLocation(prog, 'a_pos');
      gl.enableVertexAttribArray(locPos);
      gl.vertexAttribPointer(locPos, 2, gl.FLOAT, false, 0, 0);

      // Ridimensiona se l'immagine supera il limite texture GPU del telefono (es. 7776px su alcuni dispositivi).
      const maxTex = Math.min(4096, gl.getParameter(gl.MAX_TEXTURE_SIZE) || 4096);
      let texSource: TexImageSource = img;
      if (img.naturalWidth > maxTex || img.naturalHeight > maxTex) {
        const sc = maxTex / Math.max(img.naturalWidth, img.naturalHeight);
        const off = document.createElement('canvas');
        off.width = Math.round(img.naturalWidth * sc);
        off.height = Math.round(img.naturalHeight * sc);
        off.getContext('2d')!.drawImage(img, 0, 0, off.width, off.height);
        texSource = off;
      }

      const tex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, texSource);

      uYaw = gl.getUniformLocation(prog, 'u_yaw');
      uPitch = gl.getUniformLocation(prog, 'u_pitch');
      uFov = gl.getUniformLocation(prog, 'u_fov');
      uAspect = gl.getUniformLocation(prog, 'u_aspect');
      uMode = gl.getUniformLocation(prog, 'u_mode');
    }

    const draw = () => {
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const w = Math.max(1, Math.round(canvas.clientWidth * dpr));
      const h = Math.max(1, Math.round(canvas.clientHeight * dpr));
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
      }
      if (gl) {
        gl.viewport(0, 0, w, h);
        gl.uniform1f(uYaw, yaw);
        gl.uniform1f(uPitch, pitch);
        gl.uniform1f(uFov, (fovDeg * Math.PI) / 180);
        gl.uniform1f(uAspect, w / h);
        gl.uniform1i(uMode, mode);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      } else if (ctx2d) {
        // Fallback Canvas 2D se il limite contesti WebGL della WebView è saturo
        ctx2d.fillStyle = '#000';
        ctx2d.fillRect(0, 0, w, h);
        const iw = img.naturalWidth;
        const ih = img.naturalHeight;
        const viewFrac = Math.min(1, fovDeg / 140);
        const sw = Math.max(16, iw * viewFrac);
        const sh = Math.max(16, ih * viewFrac);
        const uNorm = (((yaw / (2 * Math.PI)) % 1) + 1) % 1;
        const vNorm = Math.max(0, Math.min(1 - sh / ih, 0.5 - pitch / Math.PI - (sh / ih) * 0.5));
        const sx = uNorm * iw;
        const sy = vNorm * ih;
        const firstW = Math.min(sw, iw - sx);
        const firstDestW = (firstW / sw) * w;
        ctx2d.drawImage(img, sx, sy, firstW, sh, 0, 0, firstDestW, h);
        if (firstW < sw) {
          ctx2d.drawImage(img, 0, sy, sw - firstW, sh, firstDestW, 0, w - firstDestW, h);
        }
      }
      const deg = ((Math.round((yaw * 180) / Math.PI) % 360) + 360) % 360;
      const lbl = box.querySelector('#pv-hdg');
      if (lbl) lbl.textContent = `${title} · ${String(deg).padStart(3, '0')}°`;
    };

    let dragging = false;
    let lastX = 0;
    let lastY = 0;
    canvas.addEventListener('pointerdown', (ev) => {
      dragging = true;
      lastX = ev.clientX;
      lastY = ev.clientY;
      canvas.setPointerCapture(ev.pointerId);
    });
    canvas.addEventListener('pointermove', (ev) => {
      if (!dragging) return;
      const dx = ev.clientX - lastX;
      const dy = ev.clientY - lastY;
      lastX = ev.clientX;
      lastY = ev.clientY;
      const sens = ((fovDeg * Math.PI) / 180) / Math.max(200, canvas.clientWidth);
      yaw -= dx * sens;
      pitch = Math.max(-1.45, Math.min(1.45, pitch + dy * sens));
      draw();
    });
    const endDrag = () => (dragging = false);
    canvas.addEventListener('pointerup', endDrag);
    canvas.addEventListener('pointercancel', endDrag);

    const setMode = (m: number) => {
      mode = m;
      box.querySelector('#pv-eq')?.classList.toggle('on', mode === 0);
      box.querySelector('#pv-df')?.classList.toggle('on', mode === 1);
      draw();
    };
    box.querySelector<HTMLElement>('#pv-eq')!.onclick = () => setMode(0);
    box.querySelector<HTMLElement>('#pv-df')!.onclick = () => setMode(1);
    box.querySelector<HTMLElement>('#pv-zin')!.onclick = () => {
      fovDeg = Math.max(35, fovDeg - 12);
      draw();
    };
    box.querySelector<HTMLElement>('#pv-zout')!.onclick = () => {
      fovDeg = Math.min(115, fovDeg + 12);
      draw();
    };
    const onResize = () => draw();
    window.addEventListener('resize', onResize);
    box.querySelector<HTMLElement>('#pv-close')!.onclick = () => {
      window.removeEventListener('resize', onResize);
      URL.revokeObjectURL(imgUrl);
      box.remove();
    };
    requestAnimationFrame(draw);
  };
  img.onerror = () => {
    URL.revokeObjectURL(imgUrl);
    toast('Cannot open 360° image');
  };
  img.src = imgUrl;
}

// --- 2. Geotagging automatico foto Gear 360 (SM-C200) da traccia GPS/RTK ---

export function showGear360Geotag() {
  if (!current) return toast('Open a project first');
  const tracks = savedTracksForGeotag();
  let externalTrack: { name: string; points: TrackPoint[] } | null = null;
  let pickedFiles: { file: File; ts: number }[] = [];

  const sheet = openSheet(
    `<div class="sheet-head"><div><div class="eyebrow">Samsung Gear 360 (SM-C200)</div><h2>360° Track Geotag</h2></div>
      <button class="icon-btn" data-close>${icon('x')}</button></div>
    <p class="muted">Match Gear 360 microSD photos (equirectangular or 7776×3888 dual-fisheye) to a RETROFIELD GPS/RTK track by EXIF timestamp, creating a <b>Panoramas 360</b> layer.</p>
    <div class="field"><label for="g360-trk">Reference GPS/RTK track</label>
      <select id="g360-trk">
        ${tracks.map((t, i) => `<option value="${i}">${esc(t.name)} (${t.points.length} pts)</option>`).join('')}
        ${!tracks.length ? '<option value="">No saved tracks yet — load a .gpx below</option>' : ''}
      </select>
    </div>
    <label class="btn wide" style="margin-bottom:10px">${icon('plus')} Or load external .gpx track…<input type="file" accept=".gpx,application/gpx+xml,text/xml" hidden id="g360-gpx"></label>
    <div class="field"><label for="g360-off">Camera clock offset (seconds)<small>+ if camera clock is behind GPS</small></label><input id="g360-off" inputmode="decimal" value="0"></div>
    <label class="btn primary wide">${icon('camera')} Select Gear 360 photos…<input type="file" accept="image/jpeg,image/*" multiple hidden id="g360-photos"></label>
    <div id="g360-preview" class="muted" style="margin:10px 0"></div>
    <button class="btn primary wide" id="g360-go" disabled>${icon('check')} Create Panoramas 360 stations</button>`,
    true,
  );
  sheet.querySelector<HTMLElement>('[data-close]')!.onclick = closeSheet;

  const sel = $<HTMLSelectElement>('#g360-trk', sheet);
  const offInp = $<HTMLInputElement>('#g360-off', sheet);
  const prevBox = $('#g360-preview', sheet);
  const goBtn = $<HTMLButtonElement>('#g360-go', sheet);

  const activeTrack = (): { name: string; points: TrackPoint[] } | null => {
    if (externalTrack) return externalTrack;
    const idx = Number(sel.value);
    return Number.isFinite(idx) && tracks[idx] ? tracks[idx] : null;
  };

  const updatePreview = () => {
    const tr = activeTrack();
    if (!pickedFiles.length) {
      prevBox.textContent = tr ? `Track ready: ${tr.name} (${tr.points.length} pts). Select photos.` : 'Select or load a GPS track first.';
      goBtn.disabled = true;
      return;
    }
    if (!tr) {
      prevBox.textContent = `${pickedFiles.length} photo(s) loaded. Choose or load a GPS track.`;
      goBtn.disabled = true;
      return;
    }
    const off = Number(offInp.value.replace(',', '.')) || 0;
    const matched = matchPhotosToTrack(
      pickedFiles.map((p) => ({ name: p.file.name, timestampMs: p.ts })),
      tr.points,
      off,
      120,
    );
    prevBox.innerHTML = `<b>${matched.length} of ${pickedFiles.length}</b> photos matched to <b>${esc(tr.name)}</b>${
      matched.length
        ? ` (max Δt ${Math.max(...matched.map((m) => m.deltaSec)).toFixed(1)} s)`
        : ' — check clock offset or track timestamps'
    }.`;
    goBtn.disabled = !matched.length;
  };

  $<HTMLInputElement>('#g360-gpx', sheet).onchange = async (ev) => {
    const f = (ev.target as HTMLInputElement).files?.[0];
    if (!f) return;
    const parsed = parseGpx(await f.text());
    if (!parsed.tracks.length) return toast('No tracks found in GPX');
    externalTrack = { name: f.name, points: parsed.tracks[0].points };
    sel.innerHTML = `<option value="ext" selected>${esc(f.name)} (${parsed.tracks[0].points.length} pts)</option>` + sel.innerHTML;
    updatePreview();
  };

  $<HTMLInputElement>('#g360-photos', sheet).onchange = async (ev) => {
    const list = Array.from((ev.target as HTMLInputElement).files ?? []);
    if (!list.length) return;
    pickedFiles = [];
    for (const file of list) {
      // Leggi i primi 64 kB per estrarre EXIF DateTimeOriginal senza caricare in RAM tutta la 30 MP.
      const head = new Uint8Array(await file.slice(0, 65536).arrayBuffer());
      const ts = parseExifDateTime(head) ?? file.lastModified;
      pickedFiles.push({ file, ts });
    }
    updatePreview();
  };

  sel.onchange = updatePreview;
  offInp.oninput = updatePreview;

  goBtn.onclick = async () => {
    const tr = activeTrack();
    if (!tr || !current) return;
    const off = Number(offInp.value.replace(',', '.')) || 0;
    const matched = matchPhotosToTrack(
      pickedFiles.map((p) => ({ name: p.file.name, timestampMs: p.ts })),
      tr.points,
      off,
      120,
    );
    if (!matched.length) return;
    const byName = new Map(pickedFiles.map((p) => [p.file.name, p.file]));
    const c = map.getCenter();
    const layer: Layer = layerByName(PANORAMAS_LAYER_NAME) ?? addProjectLayer(activeMap(), PANORAMAS_SPEC, [c.lng, c.lat]);
    toast(`Importing ${matched.length} 360° panoramas…`, 15000);
    for (const m of matched) {
      const file = byName.get(m.name);
      if (!file) continue;
      const tagged = await applyPhotoExif(file, {
        lon: m.lon,
        lat: m.lat,
        altitude: m.ele,
        headingDeg: m.headingDeg,
        timestampMs: m.timestampMs,
        make: 'SAMSUNG',
        model: 'SM-C200',
      });
      const path = `foto/360_${Date.now()}_${Math.floor(Math.random() * 1000)}.jpg`;
      await files.put({ project: current.key, path, blob: tagged, uploaded: false });
      const attrs: Attr[] = layer.dataset.fields.map(() => 'Null' as Attr);
      setAttr(layer, attrs, 'name', m.name.replace(/\.[^.]+$/, ''));
      setAttr(layer, attrs, 'date', new Date(m.timestampMs).toISOString().slice(0, 19).replace('T', ' '));
      setAttr(layer, attrs, 'heading', Math.round(m.headingDeg * 10) / 10);
      setAttr(layer, attrs, 'elevation', m.ele != null ? Math.round(m.ele * 100) / 100 : null);
      setAttr(layer, attrs, 'foto', path);
      setAttr(layer, attrs, 'source', `Gear 360 SM-C200 · ${tr.name}`);
      layer.dataset.features.push({
        id: nextFeatureId(layer),
        geometry: { Point: { x: m.lon, y: m.lat } },
        attrs,
      });
    }
    await persist();
    await renderProject(false);
    const xs = matched.map((m) => m.lon);
    const ys = matched.map((m) => m.lat);
    map.fitBounds([[Math.min(...xs), Math.min(...ys)], [Math.max(...xs), Math.max(...ys)]], { padding: 50, maxZoom: 19, duration: 0 });
    closeSheet();
    toast(`${matched.length} 360° station(s) added to “${PANORAMAS_LAYER_NAME}”`, 6000);
  };
}
