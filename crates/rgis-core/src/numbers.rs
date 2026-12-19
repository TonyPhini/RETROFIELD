//! JavaScript non distingue `16.0` da `16`: un progetto passato dall'app torna con i
//! decimali interi scritti come interi. Prima di confrontarlo, i numeri che hanno lo
//! stesso valore della versione di riferimento ne riprendono la forma, così non
//! sembrano modifiche e il file riscritto resta identico per RustGIS.

use serde_json::Value;

use crate::model::Project;

/// Riallinea la forma dei numeri di `target` a quella di `reference`.
/// Gli oggetti si abbinano per chiave, le liste di oggetti con `id` per id,
/// le altre liste per posizione.
pub fn align_numbers(target: &mut Project, reference: &Project) {
    let (Ok(mut t), Ok(r)) = (
        serde_json::to_value(&*target),
        serde_json::to_value(reference),
    ) else {
        return;
    };
    align(&mut t, &r);
    if let Ok(aligned) = serde_json::from_value(t) {
        *target = aligned;
    }
}

fn align(target: &mut Value, reference: &Value) {
    match (target, reference) {
        (Value::Number(t), Value::Number(r)) => {
            if t != r && t.as_f64().is_some() && t.as_f64() == r.as_f64() {
                *t = r.clone();
            }
        }
        (Value::Object(t), Value::Object(r)) => {
            for (key, value) in t.iter_mut() {
                if let Some(rv) = r.get(key) {
                    align(value, rv);
                }
            }
        }
        (Value::Array(t), Value::Array(r)) => {
            let id = |v: &Value| v.get("id").and_then(Value::as_u64);
            if t.iter().chain(r.iter()).all(|v| id(v).is_some()) {
                for item in t.iter_mut() {
                    if let Some(rv) = r.iter().find(|rv| id(rv) == id(item)) {
                        align(item, rv);
                    }
                }
            } else {
                for (item, rv) in t.iter_mut().zip(r.iter()) {
                    align(item, rv);
                }
            }
        }
        _ => {}
    }
}
