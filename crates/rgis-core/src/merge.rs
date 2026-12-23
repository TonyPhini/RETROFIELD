//! Merge a tre vie: riapplica le modifiche locali (`base` → `ours`) sulla versione
//! remota (`theirs`). Le regole sono pensate per non perdere dati di campo; sono
//! descritte in `docs/ARCHITETTURA.md`. In caso di conflitto sullo stesso valore
//! vince la versione remota e il valore locale finisce in `MergeOutcome::conflicts`.

use std::collections::{BTreeMap, BTreeSet};

use serde::{Deserialize, Serialize};
use serde_json::{Map as JsonMap, Value};

use crate::diff::{diff, settings, Change, FeatureRecord};
use crate::model::{AttrValue, Layer, Map, Project};
use crate::numbers::align_numbers;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ConflictKind {
    /// Lo stesso valore è stato cambiato in modo diverso nelle due versioni: tenuto il remoto.
    BothEdited,
    /// Modificato in locale, cancellato in remoto: tenuta la modifica locale.
    EditedLocallyDeletedRemotely,
    /// Cancellato in locale, modificato in remoto: tenuto il remoto.
    DeletedLocallyEditedRemotely,
    /// Modifiche locali a un layer che in remoto non esiste più: non applicate.
    LayerMissing,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Conflict {
    pub kind: ConflictKind,
    /// Dove, per esempio `maps[0].layers[id=12].features[id=6].anno`.
    pub path: String,
    pub ours: Value,
    pub theirs: Value,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Renumbered {
    pub map: usize,
    pub layer: u64,
    pub old_id: u64,
    pub new_id: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RenumberedLayer {
    pub map: usize,
    pub old_id: u64,
    pub new_id: u64,
}

/// Come è finito un invio. Resta nella cronologia, con la versione che ha creato: se la risposta
/// si perde per strada il telefono la richiede con lo stesso `id`. Rimandare tutto farebbe
/// comparire due volte i punti che avevano cambiato numero.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Receipt {
    pub id: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub renumbered: Vec<Renumbered>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub renumbered_layers: Vec<RenumberedLayer>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub conflicts: Vec<Conflict>,
}

/// La ricevuta di un invio già arrivato.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Applied {
    pub version: u32,
    #[serde(flatten)]
    pub receipt: Receipt,
}

#[derive(Debug, Clone)]
pub struct MergeOutcome {
    pub project: Project,
    pub conflicts: Vec<Conflict>,
    /// Elementi nuovi locali con un id già preso (`layer` è l'id del layer nel risultato).
    pub renumbered: Vec<Renumbered>,
    /// Layer nuovi locali con lo stesso id di un altro layer nuovo remoto.
    pub renumbered_layers: Vec<RenumberedLayer>,
}

/// L'id più alto mai usato in ogni layer, anche da elementi poi cancellati. Un numero riusato
/// farebbe scambiare un elemento nuovo per quello vecchio: chi non sa ancora della cancellazione
/// ci scriverebbe sopra. Sta nella cronologia delle versioni, non nel `.rgis`.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(transparent)]
pub struct UsedIds(BTreeMap<String, u64>);

impl UsedIds {
    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    pub fn note(&mut self, project: &Project) {
        for (map, m) in project.maps.iter().enumerate() {
            for layer in &m.layers {
                let max = layer.dataset.next_feature_id() - 1;
                let used = self.0.entry(format!("{map}/{}", layer.id)).or_default();
                *used = (*used).max(max);
            }
        }
    }

    fn of(&self, map: usize, layer: u64) -> u64 {
        self.0.get(&format!("{map}/{layer}")).copied().unwrap_or(0)
    }
}

impl MergeOutcome {
    pub fn receipt(&self, id: &str) -> Receipt {
        Receipt {
            id: id.to_string(),
            renumbered: self.renumbered.clone(),
            renumbered_layers: self.renumbered_layers.clone(),
            conflicts: self.conflicts.clone(),
        }
    }
}

pub fn merge(base: &Project, ours: &Project, theirs: &Project) -> MergeOutcome {
    merge_with(base, ours, theirs, &UsedIds::default())
}

/// Come [`merge`], sapendo quali id sono già stati usati nelle versioni precedenti.
pub fn merge_with(
    base: &Project,
    ours: &Project,
    theirs: &Project,
    used: &UsedIds,
) -> MergeOutcome {
    let (mut ours, mut theirs) = (ours.clone(), theirs.clone());
    align_numbers(&mut ours, base);
    align_numbers(&mut theirs, base);
    let renumbered_layers = separate_new_layers(base, &mut ours, &theirs);
    let (ours, theirs) = (&ours, &theirs);
    let mut conflicts = Vec::new();
    let mut renumbered = Vec::new();

    let merged_settings = merge_opt(
        Some(&settings(base)),
        Some(&settings(ours)),
        Some(&settings(theirs)),
        "",
        &mut conflicts,
    );
    let mut project: Project = merged_settings
        .and_then(|v| serde_json::from_value(v).ok())
        .unwrap_or_else(|| {
            // Le impostazioni fuse non formano un progetto valido: si riparte da quelle remote.
            let mut p = theirs.clone();
            p.maps
                .iter_mut()
                .for_each(|m| m.layers.iter_mut().for_each(|l| l.dataset.features.clear()));
            p
        });

    let local = diff(base, ours);
    let mut by_layer: BTreeMap<(usize, u64), Vec<&Change>> = BTreeMap::new();
    for change in &local.changes {
        let (map, layer, _) = change.location();
        by_layer.entry((map, layer)).or_default().push(change);
    }

    for map_idx in 0..project.maps.len() {
        let layer_ids: Vec<u64> = project.maps[map_idx].layers.iter().map(|l| l.id).collect();
        for layer_id in layer_ids {
            let start = theirs
                .layer(map_idx, layer_id)
                .or_else(|| base.layer(map_idx, layer_id));
            let mut order: Vec<u64> = Vec::new();
            let mut records: BTreeMap<u64, FeatureRecord> = BTreeMap::new();
            if let Some(layer) = start {
                for f in &layer.dataset.features {
                    order.push(f.id);
                    records.insert(f.id, FeatureRecord::from_feature(&layer.dataset, f));
                }
            }

            let changes = by_layer.remove(&(map_idx, layer_id)).unwrap_or_default();
            let ours_ids: BTreeSet<u64> = ours
                .layer(map_idx, layer_id)
                .map(|l| l.dataset.features.iter().map(|f| f.id).collect())
                .unwrap_or_default();
            let mut ctx = LayerMerge {
                map: map_idx,
                layer: layer_id,
                used: used.of(map_idx, layer_id),
                shifted: false,
                records: &mut records,
                order: &mut order,
                reserved: ours_ids,
                conflicts: &mut conflicts,
                renumbered: &mut renumbered,
                geometry_changed: false,
            };
            for change in &changes {
                ctx.apply(change, ours);
            }
            let geometry_changed = ctx.geometry_changed;
            let fields = &project
                .layer(map_idx, layer_id)
                .expect("layer appena elencato")
                .dataset;
            let kept = ours
                .layer(map_idx, layer_id)
                .map_or(&[][..], |l| &l.dataset.fields);
            for (id, name, value) in changes.iter().flat_map(|c| written(c)) {
                let path =
                    format!("maps[{map_idx}].layers[id={layer_id}].features[id={id}].{name}");
                let lost =
                    fields.field_index(name).is_none() && kept.iter().any(|f| f.name == name);
                if lost && !conflicts.iter().any(|c| c.path == path) {
                    conflicts.push(Conflict {
                        kind: ConflictKind::EditedLocallyDeletedRemotely,
                        path,
                        ours: serde_json::to_value(value).unwrap_or(Value::Null),
                        theirs: Value::Null,
                    });
                }
            }

            let sources: Vec<_> = [base, ours, theirs]
                .iter()
                .filter_map(|p| p.layer(map_idx, layer_id))
                .collect();
            let layer = project
                .layer_mut(map_idx, layer_id)
                .expect("layer appena elencato");
            layer.dataset.features = order
                .iter()
                .filter_map(|id| records.get(id))
                .map(|r| r.to_feature(&layer.dataset))
                .collect();
            if sources.iter().any(|l| l.extra.contains_key("geometry_rev")) {
                let rev = sources.iter().map(|l| l.geometry_rev()).max().unwrap_or(0)
                    + u64::from(geometry_changed);
                layer.extra.insert("geometry_rev".into(), rev.into());
            }
        }
    }

    // Modifiche locali rimaste senza layer di destinazione.
    for ((map, layer), changes) in by_layer {
        for change in changes {
            let (_, _, id) = change.location();
            conflicts.push(Conflict {
                kind: ConflictKind::LayerMissing,
                path: format!("maps[{map}].layers[id={layer}].features[id={id}]"),
                ours: serde_json::to_value(change).unwrap_or(Value::Null),
                theirs: Value::Null,
            });
        }
    }

    for (map, theirs) in project.maps.iter_mut().zip(&theirs.maps) {
        let next = |m: &Map| m.extra.get("next_layer_id").and_then(Value::as_u64);
        if let (Some(current), Some(remote)) = (next(map), next(theirs)) {
            let free = map.layers.iter().map(|l| l.id + 1).max().unwrap_or(1);
            let value = current.max(remote).max(free);
            if value != current {
                map.extra.insert("next_layer_id".into(), value.into());
            }
        }
    }

    MergeOutcome {
        project,
        conflicts,
        renumbered,
        renumbered_layers,
    }
}

/// Due persone senza rete aggiungono ognuna un layer: RustGIS e l'app danno a tutti e due il
/// primo id libero, lo stesso. Se sono layer diversi quello locale prende un altro id; se hanno
/// lo stesso nome e la stessa geometria (per esempio «Linework», che l'app aggiunge da sola)
/// restano uno solo.
fn separate_new_layers(
    base: &Project,
    ours: &mut Project,
    theirs: &Project,
) -> Vec<RenumberedLayer> {
    let mut out = Vec::new();
    for (map, m) in ours.maps.iter_mut().enumerate() {
        let remote = theirs.maps.get(map).map_or(&[][..], |t| &t.layers);
        let taken = m.layers.iter().chain(remote).map(|l| l.id).max();
        let mut next = taken.unwrap_or(0) + 1;
        for layer in &mut m.layers {
            let same = |t: &Layer| {
                t.name == layer.name && t.dataset.geometry_type == layer.dataset.geometry_type
            };
            let other = theirs.layer(map, layer.id);
            if base.layer(map, layer.id).is_some() || other.is_none_or(same) {
                continue;
            }
            out.push(RenumberedLayer {
                map,
                old_id: layer.id,
                new_id: next,
            });
            layer.id = next;
            next += 1;
        }
    }
    out
}

struct LayerMerge<'a> {
    map: usize,
    layer: u64,
    /// L'id più alto mai usato in questo layer.
    used: u64,
    /// Un elemento nuovo ha già cambiato id: lo cambiano anche i seguenti, così restano
    /// nell'ordine in cui sono stati misurati (le linee automatiche lo seguono).
    shifted: bool,
    records: &'a mut BTreeMap<u64, FeatureRecord>,
    order: &'a mut Vec<u64>,
    /// Id già usati dagli elementi locali: un id nuovo non deve coincidere con questi.
    reserved: BTreeSet<u64>,
    conflicts: &'a mut Vec<Conflict>,
    renumbered: &'a mut Vec<Renumbered>,
    geometry_changed: bool,
}

impl LayerMerge<'_> {
    fn path(&self, id: u64) -> String {
        format!(
            "maps[{}].layers[id={}].features[id={id}]",
            self.map, self.layer
        )
    }

    fn conflict(&mut self, kind: ConflictKind, path: String, ours: Value, theirs: Value) {
        self.conflicts.push(Conflict {
            kind,
            path,
            ours,
            theirs,
        });
    }

    fn insert(&mut self, record: FeatureRecord) {
        self.order.push(record.id);
        self.records.insert(record.id, record);
        self.geometry_changed = true;
    }

    fn apply(&mut self, change: &Change, ours: &Project) {
        match change {
            Change::Insert { feature, .. } => {
                let existing = self.records.get(&feature.id);
                if existing == Some(feature) {
                    return;
                }
                if existing.is_none() && !self.shifted && feature.id > self.used {
                    return self.insert(feature.clone());
                }
                let last = self.records.keys().chain(self.reserved.iter()).max();
                let new_id = last.copied().unwrap_or(0).max(self.used) + 1;
                self.shifted = true;
                self.reserved.insert(new_id);
                self.renumbered.push(Renumbered {
                    map: self.map,
                    layer: self.layer,
                    old_id: feature.id,
                    new_id,
                });
                self.insert(FeatureRecord {
                    id: new_id,
                    ..feature.clone()
                });
            }

            Change::Update {
                id,
                attrs,
                geometry,
                extra,
                ..
            } => {
                let path = self.path(*id);
                let Some(mut record) = self.records.get(id).cloned() else {
                    // Cancellato in remoto: si rimette la versione locale intera.
                    let local = ours.layer(self.map, self.layer).and_then(|l| {
                        l.dataset
                            .feature(*id)
                            .map(|f| FeatureRecord::from_feature(&l.dataset, f))
                    });
                    if let Some(local) = local {
                        self.conflict(
                            ConflictKind::EditedLocallyDeletedRemotely,
                            path,
                            serde_json::to_value(&local).unwrap_or(Value::Null),
                            Value::Null,
                        );
                        self.insert(local);
                    }
                    return;
                };

                for (name, (old, new)) in attrs {
                    let current = record.attrs.get(name).cloned().unwrap_or(AttrValue::NULL);
                    if current == *old {
                        record.attrs.insert(name.clone(), new.clone());
                    } else if current != *new {
                        self.conflict(
                            ConflictKind::BothEdited,
                            format!("{path}.{name}"),
                            serde_json::to_value(new).unwrap_or(Value::Null),
                            serde_json::to_value(&current).unwrap_or(Value::Null),
                        );
                    }
                }
                if let Some((old, new)) = geometry {
                    if record.geometry == *old {
                        record.geometry = new.clone();
                        self.geometry_changed = true;
                    } else if record.geometry != *new {
                        self.conflict(
                            ConflictKind::BothEdited,
                            format!("{path}.geometry"),
                            new.clone(),
                            record.geometry.clone(),
                        );
                    }
                }
                if let Some((old, new)) = extra {
                    if record.extra == *old {
                        record.extra = new.clone();
                    } else if record.extra != *new {
                        self.conflict(
                            ConflictKind::BothEdited,
                            format!("{path}.extra"),
                            Value::Object(new.clone()),
                            Value::Object(record.extra.clone()),
                        );
                    }
                }
                self.records.insert(*id, record);
            }

            Change::Delete { feature, .. } => match self.records.get(&feature.id) {
                Some(current) if current == feature => {
                    self.records.remove(&feature.id);
                    self.order.retain(|i| *i != feature.id);
                    self.geometry_changed = true;
                }
                Some(current) => {
                    let theirs = serde_json::to_value(current).unwrap_or(Value::Null);
                    self.conflict(
                        ConflictKind::DeletedLocallyEditedRemotely,
                        self.path(feature.id),
                        Value::Null,
                        theirs,
                    );
                }
                None => {}
            },
        }
    }
}

/// I valori che una modifica scrive negli attributi: elemento, campo, valore.
fn written(change: &Change) -> Vec<(u64, &str, &AttrValue)> {
    let values: Vec<(u64, &str, &AttrValue)> = match change {
        Change::Insert { feature, .. } => (feature.attrs.iter())
            .map(|(name, v)| (feature.id, &name[..], v))
            .collect(),
        Change::Update { id, attrs, .. } => (attrs.iter())
            .map(|(name, (_, new))| (*id, &name[..], new))
            .collect(),
        Change::Delete { .. } => Vec::new(),
    };
    values
        .into_iter()
        .filter(|(_, _, v)| **v != AttrValue::NULL)
        .collect()
}

/// Merge a tre vie di un valore JSON che può mancare (`None`) in una delle versioni.
fn merge_opt(
    base: Option<&Value>,
    ours: Option<&Value>,
    theirs: Option<&Value>,
    path: &str,
    conflicts: &mut Vec<Conflict>,
) -> Option<Value> {
    if ours == theirs {
        return ours.cloned();
    }
    if base == ours {
        return theirs.cloned();
    }
    if base == theirs {
        return ours.cloned();
    }
    match (ours, theirs) {
        (Some(o), Some(t)) => Some(merge_both_changed(base, o, t, path, conflicts)),
        _ => {
            conflicts.push(Conflict {
                kind: if ours.is_some() {
                    ConflictKind::EditedLocallyDeletedRemotely
                } else {
                    ConflictKind::DeletedLocallyEditedRemotely
                },
                path: path.to_string(),
                ours: ours.cloned().unwrap_or(Value::Null),
                theirs: theirs.cloned().unwrap_or(Value::Null),
            });
            theirs.cloned()
        }
    }
}

fn merge_both_changed(
    base: Option<&Value>,
    ours: &Value,
    theirs: &Value,
    path: &str,
    conflicts: &mut Vec<Conflict>,
) -> Value {
    match (ours, theirs) {
        (Value::Object(o), Value::Object(t)) => {
            let b = base.and_then(Value::as_object);
            let mut out = JsonMap::new();
            for key in t.keys().chain(o.keys().filter(|k| !t.contains_key(*k))) {
                let child = format!("{path}{}{key}", if path.is_empty() { "" } else { "." });
                if let Some(v) = merge_opt(
                    b.and_then(|b| b.get(key)),
                    o.get(key),
                    t.get(key),
                    &child,
                    conflicts,
                ) {
                    out.insert(key.clone(), v);
                }
            }
            Value::Object(out)
        }
        (Value::Array(o), Value::Array(t)) if keyed_by("id", o) && keyed_by("id", t) => {
            merge_arrays_by("id", base.and_then(Value::as_array), o, t, path, conflicts)
        }
        // I campi di un layer si abbinano per nome, come gli attributi: due campi aggiunti da due
        // persone restano tutti e due.
        (Value::Array(o), Value::Array(t))
            if path.ends_with(".dataset.fields") && keyed_by("name", o) && keyed_by("name", t) =>
        {
            merge_arrays_by(
                "name",
                base.and_then(Value::as_array),
                o,
                t,
                path,
                conflicts,
            )
        }
        // Le mappe non hanno id: si abbinano per posizione se il numero non è cambiato.
        (Value::Array(o), Value::Array(t))
            if path == "maps"
                && o.len() == t.len()
                && base.and_then(Value::as_array).map(Vec::len) == Some(o.len()) =>
        {
            let b = base.and_then(Value::as_array).expect("controllato sopra");
            Value::Array(
                (0..o.len())
                    .map(|i| {
                        merge_opt(
                            Some(&b[i]),
                            Some(&o[i]),
                            Some(&t[i]),
                            &format!("maps[{i}]"),
                            conflicts,
                        )
                        .unwrap_or(Value::Null)
                    })
                    .collect(),
            )
        }
        _ => {
            conflicts.push(Conflict {
                kind: ConflictKind::BothEdited,
                path: path.to_string(),
                ours: ours.clone(),
                theirs: theirs.clone(),
            });
            theirs.clone()
        }
    }
}

/// Ogni oggetto della lista ha la sua chiave, e nessuna si ripete.
fn keyed_by(key: &str, items: &[Value]) -> bool {
    let keys: BTreeSet<String> = items
        .iter()
        .filter_map(|v| v.get(key))
        .filter(|k| k.is_u64() || k.is_string())
        .map(Value::to_string)
        .collect();
    !items.is_empty() && keys.len() == items.len()
}

/// Liste di oggetti con una chiave (i layer con `id`, i campi con `name`): abbinati per chiave,
/// l'ordine è quello remoto e gli oggetti nuovi locali sono inseriti alla posizione che avevano
/// in locale.
fn merge_arrays_by(
    key: &str,
    base: Option<&Vec<Value>>,
    ours: &[Value],
    theirs: &[Value],
    path: &str,
    conflicts: &mut Vec<Conflict>,
) -> Value {
    let find = |list: &[Value], k: &Value| list.iter().find(|v| v[key] == *k).cloned();
    let child = |k: &Value| match k.as_str() {
        Some(name) => format!("{path}[{key}={name}]"),
        None => format!("{path}[{key}={k}]"),
    };
    let base: Vec<Value> = base.cloned().unwrap_or_default();
    let mut out: Vec<Value> = Vec::new();
    for t in theirs {
        let k = &t[key];
        if let Some(v) = merge_opt(
            find(&base, k).as_ref(),
            find(ours, k).as_ref(),
            Some(t),
            &child(k),
            conflicts,
        ) {
            out.push(v);
        }
    }
    for (pos, o) in ours.iter().enumerate() {
        let k = &o[key];
        if theirs.iter().any(|t| t[key] == *k) {
            continue;
        }
        let remote = find(&base, k);
        if let Some(v) = merge_opt(remote.as_ref(), Some(o), None, &child(k), conflicts) {
            out.insert(pos.min(out.len()), v);
        }
    }
    Value::Array(out)
}
