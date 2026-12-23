//! Core di RETROFIELD: il formato di progetto di RustGIS (`.rgis`), le differenze tra due
//! versioni e il merge a tre vie usato dalla sincronizzazione.
//!
//! Il modello tipizza solo quello che serve al lavoro di campo (layer, campi, elementi);
//! tutto il resto del file viene conservato così com'è nei campi `extra`, quindi un
//! progetto letto e riscritto da RETROFIELD resta identico per RustGIS.

pub mod diff;
pub mod merge;
pub mod model;
pub mod numbers;

pub use diff::{diff, Change, ChangeSet, FeatureRecord};
pub use merge::{merge, merge_with, Applied, Conflict, MergeOutcome, Receipt, UsedIds};
pub use model::{AttrValue, Dataset, Feature, Field, Layer, Map, Project};

use std::path::Path;

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("read/write error: {0}")]
    Io(#[from] std::io::Error),
    #[error("invalid .rgis project: {0}")]
    Json(#[from] serde_json::Error),
    #[error("unsupported .rgis format version: {0}")]
    UnsupportedFormat(u32),
    #[error(
        "layer “{layer}” has several features with id {id}: fix the project before syncing it"
    )]
    DuplicateId { layer: String, id: u64 },
}

pub type Result<T> = std::result::Result<T, Error>;

/// Versione del formato `.rgis` scritta da RustGIS 0.2.
pub const SUPPORTED_FORMAT: u32 = 1;

impl Project {
    pub fn from_json(text: &str) -> Result<Self> {
        let project: Project = serde_json::from_str(text)?;
        if project.format != SUPPORTED_FORMAT {
            return Err(Error::UnsupportedFormat(project.format));
        }
        Ok(project)
    }

    /// Controlla quello che serve al confronto e al merge: in ogni layer gli id degli
    /// elementi devono essere unici, altrimenti un elemento sparirebbe senza avviso.
    pub fn validate(&self) -> Result<()> {
        for layer in self.maps.iter().flat_map(|m| &m.layers) {
            let mut seen = std::collections::HashSet::new();
            for f in &layer.dataset.features {
                if !seen.insert(f.id) {
                    return Err(Error::DuplicateId {
                        layer: layer.name.clone(),
                        id: f.id,
                    });
                }
            }
        }
        Ok(())
    }

    pub fn to_json(&self) -> Result<String> {
        Ok(serde_json::to_string(self)?)
    }

    pub fn load(path: impl AsRef<Path>) -> Result<Self> {
        Self::from_json(&std::fs::read_to_string(path)?)
    }

    /// Scrive su un file temporaneo e poi lo rinomina, così un'interruzione
    /// (batteria scarica in campo) non lascia mai un progetto a metà.
    pub fn save(&self, path: impl AsRef<Path>) -> Result<()> {
        let path = path.as_ref();
        let tmp = path.with_extension("rgis.tmp");
        std::fs::write(&tmp, self.to_json()?)?;
        std::fs::rename(&tmp, path)?;
        Ok(())
    }
}
