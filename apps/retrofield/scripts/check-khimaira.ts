// Verifica src/khimaira.ts: export GCP/COLMAP, parsing markers.csv / percorso_copertura.csv
// e georeferenziazione rigida 3D ARKit -> EPSG con residui e matrice 4×4.
//   node scripts/check-khimaira.ts

import assert from 'node:assert/strict';
import {
  exportColmapPosePriors,
  exportKhimairaGcpCsv,
  georeferenceKhimairaSession,
  parseKhimairaMarkersCsv,
  parseKhimairaTrajectoryCsv,
  type GcpPoint,
} from '../src/khimaira.ts';

const near = (a: number, b: number, tol = 1e-4, what = '') =>
  assert.ok(Math.abs(a - b) <= tol, `${what}: ${a} ≠ ${b}`);

// 1. Export GCP & COLMAP pose priors
const gcps: GcpPoint[] = [
  { name: 'PF01', code: 'CP', e: 300010.0, n: 4650020.0, h: 150.5, lon: 12.5, lat: 42.0, sigmaH: 0.012, sigmaV: 0.018, solution: 'fix' },
  { name: 'PF02', code: 'CP', e: 300018.660254, n: 4650025.0, h: 151.5, lon: 12.5001, lat: 42.0001, sigmaH: 0.011, sigmaV: 0.016, solution: 'fix' },
  { name: 'PF03', code: 'CP', e: 300005.0, n: 4650028.660254, h: 152.0, lon: 12.4999, lat: 42.0002, sigmaH: 0.014, sigmaV: 0.020, solution: 'fix' },
];
const csv = exportKhimairaGcpCsv(gcps, 7791);
assert.ok(csv.includes('name,code,easting,northing,elevation') && csv.includes('PF01,CP,300010.0000'));

// Khimaira salta le righe che cominciano con «#»: un punto con quel nome va tra virgolette.
assert.match(exportKhimairaGcpCsv([{ ...gcps[0], name: '#1' }], 7791), /\n"#1",CP,/);

const priors = exportColmapPosePriors([{ imageName: '360_0001.jpg', e: 300010, n: 4650020, h: 150.5 }], 'EPSG:7791');
assert.ok(priors.includes('360_0001.jpg 300010.0000 4650020.0000 150.5000'));
// Una foto su un punto senza quota resta fuori: non è a 0 m
const flat = exportColmapPosePriors([{ imageName: 'a.jpg', e: 1, n: 2, h: null }, { imageName: 'b.jpg', e: 1, n: 2, h: 0 }], 'EPSG:7791');
assert.ok(!flat.includes('a.jpg') && flat.includes('b.jpg 1.0000 2.0000 0.0000'));

// 2. Parsing markers.csv (ARKit Y-up -> eLoc=x, nLoc=-z, hLoc=y)
// Rotazione nota di +30° antioraria: (0,0)->(300010, 4650020), (10,0)->(300018.660254, 4650025), (0,10)->(300005, 4650028.660254)
const markersCsv = [
  'marker_id,label,frame_idx,t_ar_s,t_rel_s,t_utc_ms,tx,ty,tz,qx,qy,qz,qw,snapshot_file,note,target_x,target_y,target_z,target_dist_m',
  'M001,PF01,10,1.0,1.0,1000,0,0,0,0,0,0,1,markers/M001.jpg,,0.0,0.0,0.0,1.2',
  'M002,PF02,50,5.0,5.0,5000,0,0,0,0,0,0,1,markers/M002.jpg,,10.0,1.0,0.0,1.4',
  'M003,PF03,90,9.0,9.0,9000,0,0,0,0,0,0,1,markers/M003.jpg,,0.0,1.5,-10.0,1.3',
  'M004,EXTRA,120,12.0,12.0,12000,0,0,0,0,0,0,1,markers/M004.jpg,,5.0,2.0,-5.0,1.5',
].join('\n');
const markers = parseKhimairaMarkersCsv(markersCsv);
assert.equal(markers.length, 4);
near(markers[2].nLoc, 10, 1e-6, 'ARKit -Z -> nLoc');

// 3. Parsing percorso_copertura.csv (Modalità MAX X_*)
const trajCsv = [
  't_s,t_rel_s,tx_m,ty_m,tz_m,qx,qy,qz,qw,icp_ok,punti_icp,rms_icp_m',
  '100,0.0,0.0,0.0,0.0,0,0,0,1,1,400,0.01',
  '101,1.0,10.0,1.0,0.0,0,0,0,1,1,420,0.01',
].join('\n');
const traj = parseKhimairaTrajectoryCsv(trajCsv);
assert.equal(traj.length, 2);

// 4. Georeferenziazione rigida 3D esatta
const geo = georeferenceKhimairaSession(markers, traj, gcps)!;
assert.equal(geo.matched.length, 3);
near(geo.rmsH, 0, 1e-4, 'RMS H exact');
near(geo.dh, 150.5, 1e-4, 'vertical shift');
near(geo.rotationDeg, -30, 1e-3, 'rotation deg');
// Verifica trasformazione del secondo punto di traiettoria (10, 0, 1) -> PF02!
near(geo.trajectoryWorld[1].e, 300018.660254, 1e-3, 'traj E');
near(geo.trajectoryWorld[1].n, 4650025.0, 1e-3, 'traj N');
near(geo.trajectoryWorld[1].h, 151.5, 1e-3, 'traj H');

console.log('khimaira: GCP CSV, COLMAP priors, markers/MAX trajectory import, 3D Helmert georef OK');
