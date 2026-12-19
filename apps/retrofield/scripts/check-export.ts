// Controlla src/export.ts: DXF e dati del GeoPackage da un piccolo rilievo.
//   node scripts/check-export.ts [cartella]   (con la cartella scrive lì il DXF, per ogrinfo/QGIS)

import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';

import { projectDxf, projectGpkgDoc } from '../src/gisexport.ts';
import { fromWgs84 } from '../src/geodesy.ts';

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
const text = await dxf.text();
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
  writeFileSync(`${out}/prova.dxf`, text);
  writeFileSync(`${out}/prova-gpkg.json`, JSON.stringify(doc));
}
console.log('export: DXF e GeoPackage OK');
