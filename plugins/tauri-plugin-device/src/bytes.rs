//! I byte mandati dalla pagina a un comando: file esportati, foto, progetti, mappe offline.
//! Su Android Tauri non può leggere il corpo di una richiesta: lì i byte arrivano prima, a pezzi
//! in Base64 (`bytes_part`), e il comando porta solo il loro nome nell'intestazione `x-bytes`.
//! Altrove arrivano così come sono. Chi scrive un comando usa sempre [`request_bytes`].

use std::{
    collections::HashMap,
    sync::{LazyLock, Mutex, MutexGuard, PoisonError},
    time::{Duration, Instant},
};

use base64::{engine::general_purpose::STANDARD, Engine};
use tauri::ipc::{InvokeBody, Request};

use crate::{Error, Result};

/// Un invio lasciato a metà (app sospesa, errore nella pagina) non resta in memoria per sempre.
const ABANDONED: Duration = Duration::from_secs(600);

type Parts = HashMap<String, (Instant, Vec<u8>)>;
static PARTS: LazyLock<Mutex<Parts>> = LazyLock::new(Mutex::default);

fn parts() -> MutexGuard<'static, Parts> {
    PARTS.lock().unwrap_or_else(PoisonError::into_inner)
}

fn bad(what: &str) -> Error {
    Error::BadRequest(what.into())
}

/// Aggiunge un pezzo. `offset` è quanti byte sono già stati mandati: un pezzo perso o ripetuto
/// si scopre qui, non in un file rovinato.
pub(crate) fn add(id: String, offset: usize, data_b64: &str) -> Result<()> {
    let part = STANDARD
        .decode(data_b64)
        .map_err(|_| bad("a part of the file is not valid Base64"))?;
    let mut all = parts();
    all.retain(|_, (last, _)| last.elapsed() < ABANDONED);
    let (last, bytes) = all.entry(id).or_insert_with(|| (Instant::now(), vec![]));
    if bytes.len() != offset {
        return Err(bad("a part of the file is missing: try again"));
    }
    bytes.extend(part);
    *last = Instant::now();
    Ok(())
}

/// I byte mandati con un comando, comunque siano arrivati.
pub fn request_bytes(request: &Request<'_>) -> Result<Vec<u8>> {
    let id = request
        .headers()
        .get("x-bytes")
        .and_then(|v| v.to_str().ok());
    read(id, request.body())
}

fn read(id: Option<&str>, body: &InvokeBody) -> Result<Vec<u8>> {
    if let Some(id) = id {
        let sent = parts().remove(id);
        return sent
            .map(|(_, bytes)| bytes)
            .ok_or_else(|| bad("the file did not arrive: try again"));
    }
    match body {
        InvokeBody::Raw(bytes) => Ok(bytes.clone()),
        // Tauri ripiega sul JSON (un elenco di numeri) anche se il suo protocollo è bloccato.
        InvokeBody::Json(list) => {
            serde_json::from_value(list.clone()).map_err(|_| bad("the file must be sent as bytes"))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn json(text: &str) -> InvokeBody {
        InvokeBody::Json(text.parse().unwrap())
    }

    #[test]
    fn parts_become_the_file_once() {
        add("a".into(), 0, &STANDARD.encode([1, 2, 255])).unwrap();
        add("b".into(), 0, &STANDARD.encode([9])).unwrap();
        add("a".into(), 3, &STANDARD.encode([0, 7])).unwrap();
        assert_eq!(read(Some("a"), &json("{}")).unwrap(), [1, 2, 255, 0, 7]);
        assert_eq!(read(Some("b"), &json("{}")).unwrap(), [9]);
        assert!(read(Some("a"), &json("{}")).is_err(), "already taken");
    }

    #[test]
    fn lost_or_repeated_parts_are_refused() {
        add("c".into(), 0, &STANDARD.encode([1, 2])).unwrap();
        assert!(add("c".into(), 0, &STANDARD.encode([1, 2])).is_err());
        assert!(add("c".into(), 5, &STANDARD.encode([3])).is_err());
        assert!(add("d".into(), 0, "not base64!").is_err());
    }

    #[test]
    fn bytes_without_parts() {
        assert_eq!(read(None, &InvokeBody::Raw(vec![1, 2])).unwrap(), [1, 2]);
        assert_eq!(read(None, &json("[1,255]")).unwrap(), [1, 255]);
        assert_eq!(read(None, &json("[]")).unwrap(), [0u8; 0]);
        assert!(read(None, &json("{}")).is_err());
    }
}
