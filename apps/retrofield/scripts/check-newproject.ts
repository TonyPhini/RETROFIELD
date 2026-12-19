// Crea i progetti di prova di newproject.ts in una cartella, per controllarli con
// `retrofield check` e con la CLI di RustGIS (scripts/check-newproject.sh).
//
//   node scripts/check-newproject.ts <cartella>

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { addField, addLayer, newProject, TEMPLATES, type TemplateId } from '../src/newproject.ts';
import type { Attr } from '../src/rgis.ts';

const dir = process.argv[2];
if (!dir) throw new Error('uso: node scripts/check-newproject.ts <cartella>');
mkdirSync(dir, { recursive: true });

const SUTRI: [number, number] = [12.2239, 42.2417];

for (const id of Object.keys(TEMPLATES) as TemplateId[]) {
  writeFileSync(join(dir, `modello-${id}.rgis`), JSON.stringify(newProject(`Prova ${id}`, id, SUTRI)));
}

// Un rilievo in corso: un punto già rilevato, poi un layer e un campo aggiunti dal telefono.
const p = newProject('Rilievo modificato', 'points', SUTRI);
const punti = p.maps[0].layers[0];
punti.dataset.features.push({
  id: 1,
  geometry: { Point: { x: 12.2239, y: 42.2417 } },
  // Un valore per ogni campo del layer (i campi cambiano quando si arricchisce il modello).
  attrs: punti.dataset.fields.map((f) =>
    (({ name: { Text: 'Pozzo' }, easting: { Float: 292948.961 }, northing: { Float: 4652799.81 }, date: { Text: '2026-10-29' }, surveyor: { Text: 'Antonio' } }) as Record<string, Attr>)[f.name] ?? 'Null',
  ),
});
addField(punti, { name: 'stato', type: 'Text', alias: 'Stato', values: [['B', 'Buono'], ['M', 'Mediocre'], ['C', 'Cattivo']] });
addField(punti, { name: 'profondita', type: 'Double', alias: 'Profondità (m)', range: [0, 100] });
addLayer(p.maps[0], {
  name: 'Tracce',
  geometry: 'Polyline',
  fields: [{ name: 'tipo', type: 'Text', values: [['strada', 'Strada'], ['muro', 'Muro']] }],
});
writeFileSync(join(dir, 'rilievo-modificato.rgis'), JSON.stringify(p));
console.log(`scritti ${Object.keys(TEMPLATES).length + 1} progetti in ${dir}`);
