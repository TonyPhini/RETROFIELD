// Controlla src/pointquality.ts e il CSV di scambio di src/pointsio.ts (docs/FORMATO_CSV.md).
//   node scripts/check-pointquality.ts

import assert from 'node:assert/strict';

import { QUALITY_FIELDS, utcTime } from '../src/pointquality.ts';
import { onlyEllipsoidal, parsePoints, seaLevelHeights, toPointsCsv } from '../src/pointsio.ts';

const HEADER = 'name,easting,northing,elevation,code,description,gnss_sol,gnss_sh,gnss_sv,gnss_sat,gnss_pdop,gnss_ep,gnss_spr,gnss_age,gnss_ant,gnss_corr,h_ell,time_utc,base,cov_ee,cov_en,cov_eu,cov_nn,cov_nu,cov_uu,epsg';

// Un file intero: ogni valore al suo posto, il sistema dal file, e in uscita torna uguale
const full = `${HEADER}\r\n1,372000.123,4679000.456,712.345,MU1,"muro, è alto",fix,0.0085,0.014,19,1.6,15,0.004,1.2,pole 2.000 m + APC 0.078 m,rete/MOUNT,760.125,2026-12-23T14:03:05.2Z,AQUI,0.000036,0.000012,-0.00002,0.000036,0.00001,0.0002,7792\r\n2,372001.000,4679001.000,,QT,,float,,,,,,,,,,,,,,,,,,,7792\r\n`;
let r = parsePoints(full);
assert.equal(r.order, 'header');
assert.equal(r.epsg, 7792);
assert.equal(r.notes, undefined, String(r.notes));
assert.deepEqual(r.points[0].quality, {
  gnss_sol: 'fix', gnss_sh: 0.0085, gnss_sv: 0.014, gnss_sat: 19, gnss_pdop: 1.6, gnss_ep: 15, gnss_spr: 0.004, gnss_age: 1.2,
  gnss_ant: 'pole 2.000 m + APC 0.078 m', gnss_corr: 'rete/MOUNT', h_ell: 760.125, time_utc: '2026-12-23T14:03:05.2Z', base: 'AQUI',
  cov_ee: 0.000036, cov_en: 0.000012, cov_eu: -0.00002, cov_nn: 0.000036, cov_nu: 0.00001, cov_uu: 0.0002,
});
assert.equal(r.points[0].description, 'muro, è alto');
assert.deepEqual(r.points[1].quality, { gnss_sol: 'float' });
const again = parsePoints(toPointsCsv(r.points, 7792));
assert.deepEqual(again, r, 'il file riletto non è uguale');
assert.equal(toPointsCsv([], 7792).trim(), HEADER);
assert.equal(HEADER, ['name', 'easting', 'northing', 'elevation', 'code', 'description', ...QUALITY_FIELDS.map((f) => f.name), 'epsg'].join(','));
// numeri piccolissimi (notazione esponenziale) e a capo nella descrizione
r = parsePoints(toPointsCsv([{ name: '1', e: 1, n: 2, h: 3, code: 'A', description: 'prima\nseconda', quality: { cov_ee: 1.23e-9, cov_nn: 4e-9 } }], 7792));
assert.equal(r.points.length, 1);
assert.equal(r.points[0].description, 'prima seconda');
assert.equal(r.points[0].quality!.cov_ee, 1.23e-9);

// I file di prima restano com'erano: nessuna chiave in più
r = parsePoints('Name,Easting,Northing,Elevation,Code\nP1,1000,2000,50,QT\n');
assert.deepEqual(r.points[0], { name: 'P1', e: 1000, n: 2000, h: 50, code: 'QT', description: '' });
assert.equal('epsg' in r || 'notes' in r, false);

// Colonne in un altro ordine, maiuscole, punto e virgola e virgola decimale
r = parsePoints('EPSG;Name;GNSS_SH;Easting;Northing;Gnss_Sol\n7791;P1;0,012;1000,5;2000,5;FIX\n');
assert.equal(r.epsg, 7791);
assert.deepEqual(r.points[0].quality, { gnss_sh: 0.012, gnss_sol: 'fix' });

const one = (columns: string, values: string) => parsePoints(`name,easting,northing,elevation,${columns}\nA,1,2,700,${values}\n`);
// Valori impossibili: non si salvano, e si dice
for (const [c, v, why] of [
  ['gnss_sh', 'abc', /gnss_sh is not a number/],
  ['gnss_sh', '-0.01', /gnss_sh is negative/],
  ['gnss_sat', '12.5', /whole number/],
  ['time_utc', '23/12/2026 14:03', /time_utc/],
  ['time_utc', '2026-12-23T14:03:05', /time_utc/],
  ['time_utc', '2026-13-45T14:03:05Z', /time_utc/],
] as const) {
  r = one(c, v);
  assert.equal(r.points[0].quality, undefined, `${c}=${v}`);
  assert.match(r.notes![0], why);
}
// Covarianza: σ ricavate, impossibile o in un'altra unità
r = one('cov_ee,cov_nn,cov_uu', '0.000036,0.000064,0.000225');
assert.equal(r.points[0].quality!.gnss_sh, 0.01);
assert.equal(r.points[0].quality!.gnss_sv, 0.015);
r = one('cov_ee,cov_en,cov_nn', '0.0001,0.0002,0.0001');
assert.equal(r.points[0].quality, undefined);
assert.match(r.notes![0], /not possible/);
r = one('cov_en', '0.0001');
assert.match(r.notes![0], /not possible/, 'una covarianza senza le sue varianze');
r = one('gnss_sh,cov_ee,cov_nn', '0.01,50,50');
assert.deepEqual(r.points[0].quality, { gnss_sh: 0.01 });
assert.match(r.notes![0], /m²/);
// La differenza fra 1 σ e il 95 % non basta a scartarla
assert.equal(one('gnss_sh,cov_ee,cov_nn', '0.0245,0.00005,0.00005').notes, undefined);

// Quota ellissoidica scritta anche come quota sul mare
assert.match(one('h_ell', '700').notes![0], /ellipsoidal/);
assert.equal(one('h_ell', '748.2').notes, undefined);

// Un lavoro X-PAD (punti inventati, forma dei file veri): niente geoide, quindi niente quota sul
// mare; σ dichiarate dal programma fra 0,6 e 2,4 volte quelle della covarianza. Entra tutto.
r = parsePoints(`${HEADER}
100,418491.3522,4761299.9252,,,,fix,0.0164,0.0272,12,1.700,15,,,pole 2.000 m + APC 0.078 m,,12.3456,,9001,0.000064000,0.000000000,-0.000021279,0.000081000,-0.000058140,0.000361000,32633
103,418486.1870,4761278.1985,,,,fix,0.0307,0.0205,11,2.700,15,,,pole 1.800 m + APC 0.078 m,,13.6661,,9001,0.000064000,0.000000000,-0.000071280,0.000100000,0.000033000,0.001089001,32633
104,418484.1059,4761280.0223,,,,float,0.0361,0.1015,11,2.800,15,,,pole 1.800 m + APC 0.078 m,,13.8185,,9001,0.000289000,-0.000000000,0.001118600,0.000324000,-0.000778320,0.008836001,32633
`);
assert.equal(r.epsg, 32633);
assert.deepEqual(r.notes, ['3 points have no elevation above sea level, only the ellipsoidal height']);
assert.ok(r.points.every((p) => p.h === null && Object.keys(p.quality!).length === 15));
assert.equal(r.points[2].quality!.gnss_sh, 0.0361, 'la σ dichiarata non si ricalcola');

// La quota sul mare dal geoide: h − N al millimetro, l'ellissoidica resta, chi non è coperto pure
let sea = seaLevelHeights(r.points, (p) => (p.name === '104' ? null : 44.4447));
assert.deepEqual([sea.computed, sea.missing, sea.min, sea.max], [2, 1, 44.4447, 44.4447]);
assert.deepEqual(sea.points.map((p) => p.h), [-32.099, -30.779, null]);
assert.equal(sea.points[0].quality!.h_ell, 12.3456);
assert.equal(r.points[0].h, null, 'i punti letti dal file non cambiano');
// La stessa quota nelle due colonne vuol dire ellissoidica; una quota vera sul mare non si tocca
sea = seaLevelHeights(parsePoints('name,easting,northing,elevation,h_ell\nA,1,2,700,700\nB,1,2,701.5,701.5\n').points, () => 48);
assert.deepEqual(sea.points.map((p) => p.h), [652, 653.5]);
const mixed = parsePoints('name,easting,northing,elevation,h_ell\nA,1,2,700,748\nB,1,2,,749\nC,1,2,650,\nD,1,2,749,749\n').points;
assert.deepEqual(onlyEllipsoidal(mixed).map((p) => p.name), ['B']);
assert.deepEqual(seaLevelHeights(mixed, () => 48).points.map((p) => p.h), [700, 701, 650, 749]);

// Un nome che sembra un commento torna con la sua qualità
{
  const p = { name: '#1', e: 293000.1, n: 4652000.2, h: 250.3, code: 'QT', description: '', quality: { gnss_sol: 'fix', base: '#9' } };
  const back = parsePoints(toPointsCsv([p, { ...p, name: '//2' }], 7792));
  assert.deepEqual(back.points, [p, { ...p, name: '//2' }]);
  assert.equal(back.epsg, 7792);
}

// Sistema: righe in disaccordo, riga vuota, non un numero
const two = (a: string, b: string) => parsePoints(`name,easting,northing,epsg\nA,1,2,${a}\nB,1,2,${b}\n`).epsg;
assert.equal(two('7792', '7792'), 7792);
assert.equal(two('7792', '7791'), 'mixed');
assert.equal(two('7792', ''), 'mixed');
assert.equal(two('', ''), undefined);

// Ora UTC: con la data del ricevitore, e senza vicino a mezzanotte
assert.equal(utcTime(50585.2, [2026, 12, 23]), '2026-12-23T14:03:05.200Z');
assert.equal(utcTime(0, [2024, 2, 29]), '2024-02-29T00:00:00Z');
const at = (s: string) => Date.parse(s);
assert.equal(utcTime(86395, null, at('2026-12-24T00:00:10Z')), '2026-12-23T23:59:55Z');
assert.equal(utcTime(5, null, at('2026-12-23T23:59:58Z')), '2026-12-24T00:00:05Z');
assert.equal(utcTime(43200, undefined, at('2026-12-23T12:00:01Z')), '2026-12-23T12:00:00Z');
assert.equal(utcTime(Number.NaN, null), null);
assert.equal(utcTime(1798034729, null), null, "secondi dal 1970, non dall'inizio del giorno");

console.log('point quality: ok');
