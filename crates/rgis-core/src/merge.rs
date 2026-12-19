//! Merge a tre vie: riapplica le modifiche locali (`base` → `ours`) sulla versione
//! remota (`theirs`). Le regole sono pensate per non perdere dati di campo; sono
//! descritte in `docs/ARCHITETTURA.md`. In caso di conflitto sullo stesso valore
//! vince la versione remota e il valore locale finisce in `MergeOutcome::conflicts`.

use std::collections::{BTreeMap, BTreeSet};

use serde::Serialize;
use serde_json::{Map as JsonMap, Value};

use crate::diff::{diff, settings, Change, FeatureRecord};
use crate::model::{AttrValue, Project};
use crate::numbers::align_numbers;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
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

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Conflict {
    pub kind: ConflictKind,
    /// Dove, per esempio `maps[0].layers[id=12].features[id=6].anno`.
    pub path: String,
    pub ours: Value,
    pub theirs: Value,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Renumbered {
    pub map: usize,
    pub layer: u64,
    pub old_id: u64,
    pub new_id: u64,
}

#[derive(Debug, Clone)]
pub struct MergeOutcome {
    pub project: Project,
    pub conflicts: Vec<Conflict>,
    /// Elementi nuovi locali che avevano lo stesso id di un elemento nuovo remoto.
    pub renumbered: Vec<Renumbered>,
}

pub fn merge(base: &Project, ours: &Project, theirs: &Project) -> MergeOutcome {
    let (mut ours, mut theirs) = (ours.clone(), theirs.clone());
    align_numbers(&mut ours, base);
    align_numbers(&mut theirs, base);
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
                records: &mut records,
                order: &mut order,
                reserved: ours_ids,
                conflicts: &mut conflicts,
                renumbered: &mut renumbered,
                geometry_changed: false,
            };
            for change in changes {
                ctx.apply(change, ours);
            }
            let geometry_changed = ctx.geometry_changed;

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

    MergeOutcome {
        project,
        conflicts,
        renumbered,
    }
}

struct LayerMerge<'a> {
    map: usize,
    layer: u64,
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
            Change::Insert { feature, .. } => match self.records.get(&feature.id) {
                Some(existing) if existing == feature => {}
                Some(_) => {
                    let new_id = self
                        .records
                        .keys()
                        .chain(self.reserved.iter())
                        .max()
                        .copied()
                        .unwrap_or(0)
                        + 1;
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
                None => self.insert(feature.clone()),
            },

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
        (Value::Array(o), Value::Array(t)) if keyed_by_id(o) && keyed_by_id(t) => {
            merge_arrays_by_id(base.and_then(Value::as_array), o, t, path, conflicts)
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

fn keyed_by_id(items: &[Value]) -> bool {
    !items.is_empty()
        && items
            .iter()
            .all(|v| v.get("id").and_then(Value::as_u64).is_some())
}

fn id_of(v: &Value) -> u64 {
    v["id"].as_u64().expect("controllato da keyed_by_id")
}

/// Liste di oggetti con `id` (i layer): abbinati per id, l'ordine è quello remoto e
/// gli oggetti nuovi locali sono inseriti alla posizione che avevano in locale.
fn merge_arrays_by_id(
    base: Option<&Vec<Value>>,
    ours: &[Value],
    theirs: &[Value],
    path: &str,
    conflicts: &mut Vec<Conflict>,
) -> Value {
    let find = |list: &[Value], id: u64| list.iter().find(|v| id_of(v) == id).cloned();
    let base: Vec<Value> = base.cloned().unwrap_or_default();
    let mut out: Vec<Value> = Vec::new();
    for t in theirs {
        let id = id_of(t);
        let child = format!("{path}[id={id}]");
        if let Some(v) = merge_opt(
            find(&base, id).as_ref(),
            find(ours, id).as_ref(),
            Some(t),
            &child,
            conflicts,
        ) {
            out.push(v);
        }
    }
    for (pos, o) in ours.iter().enumerate() {
        let id = id_of(o);
        if theirs.iter().any(|t| id_of(t) == id) {
            continue;
        }
        let child = format!("{path}[id={id}]");
        if let Some(v) = merge_opt(find(&base, id).as_ref(), Some(o), None, &child, conflicts) {
            out.insert(pos.min(out.len()), v);
        }
    }
    Value::Array(out)
}
