// Dopo una sincronizzazione i punti nuovi possono avere un altro numero: un collega aveva già
// preso quello. Qui si riportano i numeri nuovi nelle copie sul telefono. Nessuna dipendenza:
// si prova con node (scripts/check-rebase.ts).

import type { Feature, Layer, Project } from './rgis';

export interface Renumbering {
  /// `layer` è l'id del layer dopo la sincronizzazione.
  /// Manca nelle ricevute, se nessun numero è cambiato.
  renumbered?: { map: number; layer: number; old_id: number; new_id: number }[];
  renumbered_layers?: { map: number; old_id: number; new_id: number }[];
}

/// Le funzioni che danno l'id nuovo di un layer e di un elemento.
export function renumbering(r: Renumbering) {
  const layers = new Map((r.renumbered_layers ?? []).map((x) => [`${x.map}/${x.old_id}`, x.new_id]));
  const features = new Map((r.renumbered ?? []).map((x) => [`${x.map}/${x.layer}/${x.old_id}`, x.new_id]));
  const layer = (map: number, id: number) => layers.get(`${map}/${id}`) ?? id;
  return {
    layer,
    /// `layerId` è l'id di prima.
    feature: (map: number, layerId: number, id: number) => features.get(`${map}/${layer(map, layerId)}/${id}`) ?? id,
  };
}

/// Il progetto con i numeri nuovi. `sent` è la copia che era stata inviata: gli elementi che non
/// c'erano sono stati fatti dopo, e se il loro numero è già preso ne ricevono uno libero, sempre
/// più alto degli altri (le linee automatiche seguono l'ordine dei numeri).
export function renumber(project: Project, r: Renumbering, sent: Project = project): Project {
  const ids = renumbering(r);
  return {
    ...project,
    maps: project.maps.map((m, i) => {
      const layers = m.layers.map((l): Layer => {
        const before = sent.maps[i]?.layers.find((x) => x.id === l.id);
        const wasSent = new Set(before?.dataset.features.map((f) => f.id));
        const next = l.dataset.features.map((f) => (wasSent.has(f.id) ? ids.feature(i, l.id, f.id) : null));
        const moved = r.renumbered?.some((x) => x.map === i && x.layer === ids.layer(i, l.id));
        let last = Math.max(highest(next), highest(l.dataset.features.map((f) => f.id)));
        const features = l.dataset.features.map((f, k): Feature => ({ ...f, id: next[k] ?? (moved ? ++last : f.id) }));
        return { ...l, id: ids.layer(i, l.id), dataset: { ...l.dataset, features } };
      });
      return { ...m, layers };
    }),
  };
}

const highest = (xs: (number | null)[]) => xs.reduce<number>((a, x) => Math.max(a, x ?? 0), 0);

/// Mette `next` al posto di `old` tenendo gli stessi oggetti per i layer e gli elementi che ci
/// sono ancora: una scheda aperta, o un punto che si sta salvando, li ha già in mano e scriverebbe
/// su una copia scartata.
export function adopt(old: Project, next: Project, r: Renumbering): Project {
  const ids = renumbering(r);
  return {
    ...next,
    maps: next.maps.map((m, i) => {
      const layers = new Map(old.maps[i]?.layers.map((l) => [ids.layer(i, l.id), l]));
      return {
        ...m,
        layers: m.layers.map((l) => {
          const known = layers.get(l.id);
          if (!known) return l;
          const before = known.id;
          const features = new Map(known.dataset.features.map((f) => [ids.feature(i, before, f.id), f]));
          const dataset = into(known.dataset, {
            ...l.dataset,
            features: l.dataset.features.map((f) => {
              const same = features.get(f.id);
              return same ? into(same, f) : f;
            }),
          });
          return into(known, { ...l, dataset });
        }),
      };
    }),
  };
}

/// Il contenuto di `source` dentro l'oggetto `target`.
function into<T extends object>(target: T, source: T): T {
  for (const k of Object.keys(target)) if (!(k in source)) delete (target as Record<string, unknown>)[k];
  return Object.assign(target, source);
}
