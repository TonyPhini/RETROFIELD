// Controlla src/pointsio.ts: lettura dei file di punti, CSV PENZD e LandXML in uscita.
//   node scripts/check-pointsio.ts

import assert from 'node:assert/strict';

import { parsePoints, swappedShare, toLandXml, toPenzd } from '../src/pointsio.ts';

// PENZD senza intestazione, virgola
let r = parsePoints('1,292948.962,4652799.806,231.450,CS\n2,292950.000,4652801.000,,QT spot near wall\n');
assert.equal(r.order, 'PENZD');
assert.equal(r.points.length, 2);
assert.deepEqual(r.points[0], { name: '1', e: 292948.962, n: 4652799.806, h: 231.45, code: 'CS', description: '' });
assert.equal(r.points[1].h, null);
assert.equal(r.points[1].code, 'QT');
assert.equal(r.points[1].description, 'spot near wall');

// PNEZD scelto a mano
r = parsePoints('A1,4652799.806,292948.962,231.45,MU', 'PNEZD');
assert.equal(r.points[0].e, 292948.962);
assert.equal(r.points[0].n, 4652799.806);

// Intestazione italiana, punto e virgola e virgola decimale, BOM, riga vuota e commento
r = parsePoints('﻿Punto;Est;Nord;Quota;Codice\n# commento\nCS1;292948,962;4652799,806;231,45;CS\n\nCS2;292960,5;4652810,25;230;CS\n');
assert.equal(r.order, 'header');
assert.equal(r.delimiter, ';');
assert.equal(r.points.length, 2);
assert.deepEqual(r.points[1], { name: 'CS2', e: 292960.5, n: 4652810.25, h: 230, code: 'CS', description: '' });

// Intestazione inglese in altro ordine, con descrizione tra virgolette
r = parsePoints('Name,Northing,Easting,Elevation,Code,Description\nP1,4652799.8,292948.9,10.5,ED,"corner, north"\n');
assert.equal(r.points[0].e, 292948.9);
assert.equal(r.points[0].n, 4652799.8);
assert.equal(r.points[0].description, 'corner, north');

// Tabulazioni; spazi; solo E N Z
r = parsePoints('101\t1000.0\t2000.0\t50.0\n102\t1001.0\t2001.0\t51.0\n');
assert.equal(r.delimiter, '\t');
assert.equal(r.points[1].name, '102');
r = parsePoints('101  1000.0   2000.0  50.0  QT\n102 1001.0 2001.0 51.0 QT\n');
assert.equal(r.delimiter, ' ');
assert.equal(r.points[0].code, 'QT');
r = parsePoints('1000.0,2000.0,50.0\n1001.0,2001.0,51.0\n');
assert.equal(r.order, 'ENZ');
assert.equal(r.points[0].name, '1');
assert.equal(r.points[1].name, '2');

// Righe non valide
r = parsePoints('1,abc,2000,0,QT\n2,1000,2000,0,QT\n');
assert.equal(r.points.length, 1);
assert.deepEqual(r.skipped, [{ line: 1, reason: 'no easting/northing' }]);

// E e N scambiate (UTM)
assert.equal(swappedShare(parsePoints('1,4652799.8,292948.9,1,QT').points), 1);
assert.equal(swappedShare(parsePoints('1,292948.9,4652799.8,1,QT').points), 0);

// Uscita PENZD: ritorna uguale
const pts = parsePoints('1,292948.962,4652799.806,231.450,CS\n2,292950.000,4652801.000,,QT,"a, b"\n').points;
const csv = toPenzd(pts);
assert.equal(csv, '1,292948.962,4652799.806,231.450,CS\r\n2,292950.000,4652801.000,,QT,"a, b"\r\n');
assert.deepEqual(parsePoints(csv).points, pts);

// Nomi che sembrano commenti: tra virgolette in uscita, così tornano tutti. A capo: uno spazio.
{
  const p = (name: string, description = '') => ({ name, e: 293000.1, n: 4652000.2, h: 250.3, code: 'QT', description });
  const odd = [p('#1'), p('//2', '#3, vicino'), p('# 4'), p('#5 "bis"'), p('6#'), p('7/8')];
  const text = toPenzd(odd);
  assert.ok(text.startsWith('"#1",293000.100,') && text.includes('\r\n6#,') && text.includes('\r\n7/8,'), text);
  assert.deepEqual(parsePoints(text).points, odd);
  assert.equal(parsePoints(text).notes, undefined);
  const two = parsePoints(toPenzd([p('A', 'prima\r\nseconda'), p('B')]));
  assert.deepEqual([two.points.length, two.skipped.length, two.points[0].description], [2, 0, 'prima seconda']);
  // Senza virgolette resta un commento, ma se ha le coordinate si dice; un commento vero no.
  const bare = parsePoints('name;easting;northing\n# rilievo del 3;12\n// 1000;2000\n#1;293000,1;4652000,2\n//2;293000,1;4652000,2\nP3;293000,1;4652000,2\n');
  assert.deepEqual(bare.points.map((q) => q.name), ['P3']);
  assert.equal(bare.notes?.length, 1);
  assert.match(bare.notes![0], /2 lines with coordinates \(first: line 4, #1\)/);
  assert.match(parsePoints('#1,293000.1,4652000.2,1,QT\n2,293000.1,4652000.2,1,QT\n').notes![0], /1 line with coordinates \(first: line 1, #1\)/);
}

// LandXML: nord est quota, nomi unici, linee con riferimenti ai punti
const xml = toLandXml('Prova & <test>', [...pts, { ...pts[0] }], {
  crsName: 'RDN2008 / UTM zone 33N',
  epsg: 7792,
  lines: [{ name: 'MU1', code: 'MU', points: [pts[0], pts[1]], closed: false }],
  date: new Date('2026-11-03T20:00:00Z'),
});
assert.ok(xml.includes('<CgPoint name="1" code="CS">4652799.806 292948.962 231.450</CgPoint>'));
assert.ok(xml.includes('<CgPoint name="2" code="QT" desc="a, b">4652801.000 292950.000</CgPoint>'));
assert.ok(xml.includes('<CgPoint name="1_2" code="CS">'));
assert.ok(xml.includes('<Project name="Prova &amp; &lt;test&gt;"/>'));
assert.ok(xml.includes('epsgCode="7792"'));
assert.ok(xml.includes('<Start pntRef="1">4652799.806 292948.962</Start><End pntRef="2">4652801.000 292950.000</End><PntList2D>4652799.806 292948.962 4652801.000 292950.000</PntList2D>'));
assert.ok(xml.includes('date="2026-11-03" time="20:00:00"'));

console.log('pointsio: ok');

// --- DXF in ingresso (src/dxfin.ts) ---------------------------------------------------------
{
  const { parseDxf, decodeDxf } = await import('../src/dxfin.ts');
  const g = (...kv: (string | number)[]) => kv.map(String).join('\n');
  const dxf = g(
    0, 'SECTION', 2, 'HEADER', 9, '$ACADVER', 1, 'AC1015', 0, 'ENDSEC',
    0, 'SECTION', 2, 'BLOCKS',
    0, 'BLOCK', 2, 'CROSS', 8, '0',
    0, 'ATTDEF', 2, 'POINT-NAME', 1, 'Point name', 0, 'ATTDEF', 2, 'POINT-CODE', 1, 'Point code', 0, 'ATTDEF', 2, 'POINT-DESC', 1, 'Point description',
    0, 'ENDBLK', 0, 'ENDSEC',
    0, 'SECTION', 2, 'ENTITIES',
    // blocco con attributi (stile GeoMax): codice vero, descrizione = etichetta del modello
    0, 'INSERT', 8, 'POINTS', 2, 'CROSS', 66, 1, 10, 1000.5, 20, 2000.25, 30, 101.5,
    0, 'ATTRIB', 2, 'POINT-NAME', 1, 'S1', 0, 'ATTRIB', 2, 'POINT-CODE', 1, 'MU', 0, 'ATTRIB', 2, 'POINT-DESC', 1, 'Point description',
    0, 'SEQEND',
    // blocco simbolo senza attributi: non è un punto
    0, 'INSERT', 8, 'TREES', 2, 'TREE', 10, 5, 20, 5, 30, 0,
    // POINT con etichetta vicina, e uno senza
    0, 'POINT', 8, 'QT', 10, 1010, 20, 2010, 30, 99.1,
    0, 'TEXT', 8, 'NAMES', 10, 1010.3, 20, 2010.2, 1, 'Q7',
    0, 'TEXT', 8, 'ELEV', 10, 1010.1, 20, 2009.9, 1, '99.10',
    0, 'POINT', 8, '0', 10, 1050, 20, 2050, 30, 0,
    // linee
    0, 'LINE', 8, 'ROAD', 10, 0, 20, 0, 30, 1, 11, 10, 21, 0, 31, 2,
    0, 'LINE', 8, 'BROKEN', 10, 0, 20, 0, 11, 10, 20, 5,
    0, 'LWPOLYLINE', 8, 'BUILDING', 70, 1, 38, 5, 10, 0, 20, 0, 10, 4, 20, 0, 10, 4, 20, 3,
    0, 'POLYLINE', 8, 'WALL', 66, 1, 70, 8,
    0, 'VERTEX', 10, 1, 20, 1, 30, 7, 0, 'VERTEX', 10, 2, 20, 2, 30, 8, 0, 'SEQEND',
    // in spazio carta: ignorato
    0, 'LINE', 8, 'FRAME', 67, 1, 10, 0, 20, 0, 11, 1, 21, 1,
    0, 'ENDSEC', 0, 'EOF',
  );
  const d = parseDxf(dxf);
  assert.equal(d.version, 'AC1015');
  assert.deepEqual(d.points[0], { name: 'S1', e: 1000.5, n: 2000.25, h: 101.5, code: 'MU', description: '' });
  assert.equal(d.points.length, 3);
  assert.deepEqual(d.points[1], { name: 'Q7', e: 1010, n: 2010, h: 99.1, code: 'QT', description: '' });
  assert.equal(d.points[2].name, 'P1');
  assert.equal(d.points[2].code, '');
  assert.equal(d.lines.length, 3);
  assert.deepEqual(d.lines[0], { layer: 'ROAD', closed: false, coords: [[0, 0, 1], [10, 0, 2]] });
  assert.deepEqual(d.lines[1], { layer: 'BUILDING', closed: true, coords: [[0, 0, 5], [4, 0, 5], [4, 3, 5]] });
  assert.deepEqual(d.lines[2].coords, [[1, 1, 7], [2, 2, 8]]);
  assert.equal(d.counts.LINE, 2); // anche quella rovinata, che però non diventa una linea
  // Codifica: prima del 2007 Windows-1252, dopo UTF-8.
  const old = new Uint8Array([...new TextEncoder().encode('9\n$ACADVER\n1\nAC1015\n0\nTEXT\n1\nQuota '), 0xb0]);
  assert.ok(decodeDxf(old).endsWith('Quota °'));
  assert.throws(() => decodeDxf(new TextEncoder().encode('AutoCAD Binary DXF\r\n')), /Binary/);
  console.log('dxf: ok');
}
