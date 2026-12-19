//! Differenze tra due versioni di un progetto, elemento per elemento.
//!
//! Gli elementi sono identificati da (indice mappa, id layer, id elemento) e gli
//! attributi sono confrontati per nome del campo, non per posizione.

use std::collections::BTreeMap;

use serde::Serialize;
use serde_json::{Map as JsonMap, Value};

use crate::model::{AttrValue, Dataset, Feature, Project};
use crate::numbers::align_numbers;

/// Un elemento con gli attributi indicizzati per nome del campo.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct FeatureRecord {
    pub id: u64,
    pub geometry: Value,
    pub attrs: BTreeMap<String, AttrValue>,
    pub extra: JsonMap<String, Value>,
}

impl FeatureRecord {
    pub fn from_feature(dataset: &Dataset, feature: &Feature) -> Self {
        let attrs = dataset
            .fields
            .iter()
            .zip(feature.attrs.iter())
            .map(|(field, value)| (field.name.clone(), value.clone()))
            .collect();
        FeatureRecord {
            id: feature.id,
            geometry: feature.geometry.clone(),
            attrs,
            extra: feature.extra.clone(),
        }
    }

    /// Riporta l'elemento nell'ordine dei campi di `dataset`; i campi che il
    /// record non ha diventano `Null`.
    pub fn to_feature(&self, dataset: &Dataset) -> Feature {
        Feature {
            id: self.id,
            geometry: self.geometry.clone(),
            attrs: dataset
                .fields
                .iter()
                .map(|f| self.attrs.get(&f.name).cloned().unwrap_or(AttrValue::NULL))
                .collect(),
            extra: self.extra.clone(),
        }
    }

    fn attr(&self, name: &str) -> AttrValue {
        self.attrs.get(name).cloned().unwrap_or(AttrValue::NULL)
    }
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "op", rename_all = "lowercase")]
pub enum Change {
    Insert {
        map: usize,
        layer: u64,
        feature: FeatureRecord,
    },
    Update {
        map: usize,
        layer: u64,
        id: u64,
        /// campo → (prima, dopo)
        attrs: BTreeMap<String, (AttrValue, AttrValue)>,
        geometry: Option<(Value, Value)>,
        extra: Option<(JsonMap<String, Value>, JsonMap<String, Value>)>,
    },
    Delete {
        map: usize,
        layer: u64,
        feature: FeatureRecord,
    },
}

impl Change {
    pub fn location(&self) -> (usize, u64, u64) {
        match self {
            Change::Insert {
                map,
                layer,
                feature,
            }
            | Change::Delete {
                map,
                layer,
                feature,
            } => (*map, *layer, feature.id),
            Change::Update { map, layer, id, .. } => (*map, *layer, *id),
        }
    }

    pub fn touches_geometry(&self) -> bool {
        !matches!(self, Change::Update { geometry: None, .. })
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct ChangeSet {
    pub changes: Vec<Change>,
    /// Vero se sono cambiate impostazioni del progetto (layer, simbologia, campi, ...)
    /// e non solo gli elementi.
    pub settings_changed: bool,
}

impl ChangeSet {
    pub fn is_empty(&self) -> bool {
        self.changes.is_empty() && !self.settings_changed
    }

    pub fn count(&self) -> (usize, usize, usize) {
        let mut n = (0, 0, 0);
        for c in &self.changes {
            match c {
                Change::Insert { .. } => n.0 += 1,
                Change::Update { .. } => n.1 += 1,
                Change::Delete { .. } => n.2 += 1,
            }
        }
        n
    }
}

/// Il progetto senza gli elementi: tutto ciò che non è dato di campo.
pub(crate) fn settings(project: &Project) -> Value {
    let mut skeleton = project.clone();
    for map in &mut skeleton.maps {
        for layer in &mut map.layers {
            layer.dataset.features.clear();
            layer.extra.remove("geometry_rev");
        }
    }
    serde_json::to_value(skeleton).expect("un Project si serializza sempre")
}

/// Le modifiche che portano `base` a `other`.
pub fn diff(base: &Project, other: &Project) -> ChangeSet {
    let mut other = other.clone();
    align_numbers(&mut other, base);
    let other = &other;
    let mut changes = Vec::new();
    for (map_idx, map) in other.maps.iter().enumerate() {
        for layer in &map.layers {
            let base_ds = base.layer(map_idx, layer.id).map(|l| &l.dataset);
            diff_dataset(map_idx, layer.id, base_ds, &layer.dataset, &mut changes);
        }
    }
    ChangeSet {
        changes,
        settings_changed: settings(base) != settings(other),
    }
}

fn diff_dataset(
    map: usize,
    layer: u64,
    base: Option<&Dataset>,
    other: &Dataset,
    out: &mut Vec<Change>,
) {
    let base_records: BTreeMap<u64, FeatureRecord> = base
        .map(|ds| {
            ds.features
                .iter()
                .map(|f| (f.id, FeatureRecord::from_feature(ds, f)))
                .collect()
        })
        .unwrap_or_default();
    let other_records: BTreeMap<u64, FeatureRecord> = other
        .features
        .iter()
        .map(|f| (f.id, FeatureRecord::from_feature(other, f)))
        .collect();

    for (id, new) in &other_records {
        match base_records.get(id) {
            None => out.push(Change::Insert {
                map,
                layer,
                feature: new.clone(),
            }),
            Some(old) if old != new => {
                let names: std::collections::BTreeSet<&String> =
                    old.attrs.keys().chain(new.attrs.keys()).collect();
                let attrs = names
                    .into_iter()
                    .filter_map(|name| {
                        let (a, b) = (old.attr(name), new.attr(name));
                        (a != b).then(|| (name.clone(), (a, b)))
                    })
                    .collect();
                out.push(Change::Update {
                    map,
                    layer,
                    id: *id,
                    attrs,
                    geometry: (old.geometry != new.geometry)
                        .then(|| (old.geometry.clone(), new.geometry.clone())),
                    extra: (old.extra != new.extra).then(|| (old.extra.clone(), new.extra.clone())),
                });
            }
            Some(_) => {}
        }
    }
    for (id, old) in &base_records {
        if !other_records.contains_key(id) {
            out.push(Change::Delete {
                map,
                layer,
                feature: old.clone(),
            });
        }
    }
}
