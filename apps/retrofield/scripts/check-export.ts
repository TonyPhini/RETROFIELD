// Controlla src/export.ts: DXF e dati del GeoPackage da un piccolo rilievo.
//   node scripts/check-export.ts [cartella]   (con la cartella scrive lì il DXF, per ogrinfo/QGIS)

import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';

import { encodeDxf, projectDxf, projectGpkgDoc } from '../src/gisexport.ts';
import { fromWgs84 } from '../src/geodesy.ts';
import { decodeDxf } from '../src/dxfin.ts';

const f = (name: string, ty: string) => ({ name, ty });
const pt = (x: number, y: number) => ({ Point: { x, y } });
const project: any = {
  name: 'Prova rilievo',
  maps: [
    {
      layers: [
        {
          name: 'Survey points',
          dataset: {
            geometry_type: 'Point',
            fields: [f('name', 'Text'), f('code', 'Text'), f('elevation', 'Double')],
            features: [
              { id: 1, geometry: pt(12.5, 42.4), attrs: [{ Text: '1' }, { Text: 'MU' }, { Float: 250.5 }] },
              { id: 2, geometry: pt(12.5001, 42.4), attrs: [{ Text: '2' }, { Text: 'MU' }, { Float: 251.25 }] },
              { id: 3, geometry: pt(12.5001, 42.4001), attrs: [{ Text: '3' }, { Text: 'QT' }, 'Null'] },
            ],
          },
        },
        {
          name: 'Linework',
          dataset: {
            geometry_type: 'Polyline',
            fields: [f('code', 'Text'), f('closed', 'Boolean'), f('points', 'Text')],
            features: [{ id: 1, geometry: { Line: [[{ x: 12.5, y: 42.4 }, { x: 12.5001, y: 42.4 }]] }, attrs: [{ Text: 'MU' }, { Bool: false }, { Text: '1 2' }] }],
          },
        },
        {
          name: 'UT – ricognizione',
          dataset: {
            geometry_type: 'Polygon',
            fields: [f('code', 'Text')],
            features: [
              {
                id: 1,
                geometry: { Polygon: [[[{ x: 12.5, y: 42.4 }, { x: 12.5002, y: 42.4 }, { x: 12.5002, y: 42.4002 }, { x: 12.5, y: 42.4 }]]] },
                attrs: [{ Text: '2026-UT-001' }],
              },
            ],
          },
        },
        { name: 'Inventory', dataset: { geometry_type: 'None', fields: [f('find', 'Text')], features: [{ id: 1, geometry: null, attrs: [{ Text: 'coccio' }] }] } },
      ],
    },
  ],
};

const EPSG = 7792;
const dxf = projectDxf(project, EPSG);
// Il file è in Windows-1252, come dichiara $DWGCODEPAGE: letto come UTF-8 darebbe lettere rovinate.
const text = new TextDecoder('windows-1252').decode(await dxf.arrayBuffer());
assert.ok(text.includes('9\r\n$DWGCODEPAGE\r\n3\r\nANSI_1252\r\n'), 'code page declared');
const lines = text.split('\r\n');
// Struttura: sezioni, fine file, coppie codice/valore.
assert.equal(lines[1], 'SECTION');
assert.ok(text.trimEnd().endsWith('0\r\nEOF'));
assert.equal((lines.length - 1) % 2, 0, 'group code / value pairs');
// Layer per codice e per le etichette, la linea 3D con le quote dei punti 1 e 2.
for (const l of ['PT_MU', 'PT_MU_NAME', 'PT_MU_ELEV', 'PT_QT', 'LN_MU', 'UT_RICOGNIZIONE']) assert.ok(text.includes(`\r\n2\r\n${l}\r\n`), `layer ${l}`);
const p1 = fromWgs84(EPSG, 12.5, 42.4);
assert.ok(text.includes(`10\r\n${Math.round(p1.x * 1000) / 1000}`), 'point 1 easting');
assert.ok(/POLYLINE\r\n8\r\nLN_MU\r\n66\r\n1\r\n70\r\n8\r\n/.test(text), '3D polyline');
assert.ok(text.includes('30\r\n251.25\r\n70\r\n32'), 'vertex elevation from survey point 2');
assert.ok(/POLYLINE\r\n8\r\nUT_RICOGNIZIONE\r\n66\r\n1\r\n70\r\n1\r\n/.test(text), 'closed polygon');
assert.throws(() => projectDxf(project, 4326), /metric CRS/);

// Lettere accentate: un byte solo se stanno in Windows-1252, altrimenti \U+XXXX. Riaperte dall'app tornano uguali.
{
  const accents = structuredClone(project);
  const names = ['È più là', 'Città 45° €', 'Λόφος Ж'];
  accents.maps[0].layers[0].dataset.features.forEach((ft: any, i: number) => { ft.attrs[0] = { Text: names[i] }; });
  const bytes = new Uint8Array(await projectDxf(accents, EPSG).arrayBuffer());
  assert.ok(Buffer.from(bytes).includes(Buffer.from([0xc8, 0x20, 0x70, 0x69, 0xf9, 0x20, 0x6c, 0xe0])), 'one byte per accented letter');
  assert.ok(Buffer.from(bytes).includes(Buffer.from('\\U+039B')), 'Greek as \\U+XXXX');
  const back = decodeDxf(bytes);
  for (const n of names) assert.ok(back.includes(n), `“${n}” read back from the DXF`);
  // Virgolette curve, trattini lunghi e lettere scomposte (e + accento): solo caratteri che GDAL legge.
  assert.equal(Buffer.from(encodeDxf('l’area “A” – 3…\n')).toString('latin1'), 'l\'area "A" - 3...\n');
  assert.equal(Buffer.from(encodeDxf('e\u0300')).toString('latin1'), 'è');
}

// GeoPackage: punti con Z, tabelle senza geometria, valori.
const doc = projectGpkgDoc(project, EPSG);
assert.equal(doc.epsg, EPSG);
assert.equal(doc.layers.length, 4);
assert.equal((doc.layers[0].features[0].geometry as any).Point.length, 3);
assert.equal((doc.layers[0].features[2].geometry as any).Point.length, 2);
assert.deepEqual(doc.layers[0].features[0].values, ['1', 'MU', 250.5]);
assert.equal(doc.layers[3].features[0].geometry, null);

const out = process.argv[2];
if (out) {
  writeFileSync(`${out}/prova.dxf`, new Uint8Array(await dxf.arrayBuffer()));
  writeFileSync(`${out}/prova-gpkg.json`, JSON.stringify(doc));
}
console.log('export: DXF e GeoPackage OK');
