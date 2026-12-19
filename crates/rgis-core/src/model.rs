//! Modello del file `.rgis` (formato 1, RustGIS 0.2).
//!
//! Struttura: `Project.maps[].layers[].dataset.{fields, features}`. Gli attributi di un
//! elemento sono posizionali: `attrs[i]` è il valore del campo `fields[i]`. Le geometrie
//! sono in gradi (lon/lat) e restano JSON grezzo (`Point`, `Line`, `Polygon`, ...).

use serde::{Deserialize, Serialize};
use serde_json::{Map as JsonMap, Value};

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Project {
    pub format: u32,
    pub name: String,
    pub maps: Vec<Map>,
    #[serde(flatten)]
    pub extra: JsonMap<String, Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Map {
    pub name: String,
    pub layers: Vec<Layer>,
    #[serde(flatten)]
    pub extra: JsonMap<String, Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Layer {
    pub id: u64,
    pub name: String,
    pub dataset: Dataset,
    #[serde(flatten)]
    pub extra: JsonMap<String, Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Dataset {
    pub name: String,
    pub geometry_type: String,
    pub fields: Vec<Field>,
    pub features: Vec<Feature>,
    #[serde(flatten)]
    pub extra: JsonMap<String, Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Field {
    pub name: String,
    /// `"Text"`, `"Integer"`, `"Double"`, `"Boolean"` : lasciato grezzo per non rifiutare tipi nuovi.
    pub ty: Value,
    #[serde(flatten)]
    pub extra: JsonMap<String, Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Feature {
    pub id: u64,
    pub geometry: Value,
    pub attrs: Vec<AttrValue>,
    #[serde(flatten)]
    pub extra: JsonMap<String, Value>,
}

/// Valore di un attributo. I tipi noti sono tipizzati; un tipo che RustGIS
/// aggiungerà in futuro viene conservato in `Raw`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum AttrValue {
    Known(KnownValue),
    Raw(Value),
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub enum KnownValue {
    Null,
    Text(String),
    Int(i64),
    Float(f64),
    Bool(bool),
}

impl AttrValue {
    pub const NULL: AttrValue = AttrValue::Known(KnownValue::Null);

    pub fn text(s: impl Into<String>) -> Self {
        AttrValue::Known(KnownValue::Text(s.into()))
    }

    pub fn int(i: i64) -> Self {
        AttrValue::Known(KnownValue::Int(i))
    }

    pub fn float(f: f64) -> Self {
        AttrValue::Known(KnownValue::Float(f))
    }

    pub fn is_null(&self) -> bool {
        matches!(self, AttrValue::Known(KnownValue::Null))
    }
}

impl std::fmt::Display for AttrValue {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            AttrValue::Known(KnownValue::Null) => write!(f, "∅"),
            AttrValue::Known(KnownValue::Text(s)) => write!(f, "{s:?}"),
            AttrValue::Known(KnownValue::Int(i)) => write!(f, "{i}"),
            AttrValue::Known(KnownValue::Float(x)) => write!(f, "{x}"),
            AttrValue::Known(KnownValue::Bool(b)) => write!(f, "{}", if *b { "sì" } else { "no" }),
            AttrValue::Raw(v) => write!(f, "{v}"),
        }
    }
}

impl Project {
    pub fn layer(&self, map: usize, layer_id: u64) -> Option<&Layer> {
        self.maps.get(map)?.layers.iter().find(|l| l.id == layer_id)
    }

    pub fn layer_mut(&mut self, map: usize, layer_id: u64) -> Option<&mut Layer> {
        self.maps
            .get_mut(map)?
            .layers
            .iter_mut()
            .find(|l| l.id == layer_id)
    }
}

impl Layer {
    /// Contatore che RustGIS usa per accorgersi che le geometrie sono cambiate.
    pub fn geometry_rev(&self) -> u64 {
        self.extra
            .get("geometry_rev")
            .and_then(Value::as_u64)
            .unwrap_or(0)
    }
}

impl Dataset {
    pub fn field_index(&self, name: &str) -> Option<usize> {
        self.fields.iter().position(|f| f.name == name)
    }

    pub fn feature(&self, id: u64) -> Option<&Feature> {
        self.features.iter().find(|f| f.id == id)
    }

    pub fn next_feature_id(&self) -> u64 {
        self.features.iter().map(|f| f.id).max().unwrap_or(0) + 1
    }
}
