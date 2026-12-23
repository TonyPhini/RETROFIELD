use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Default, Deserialize, Serialize)]
pub struct ShareRequest {
    pub paths: Vec<String>,
}

/// Permesso per la rete locale (Android 17): concesso, o non serve su questo telefono.
#[derive(Debug, Clone, Default, Deserialize, Serialize)]
pub struct Allowed {
    pub allowed: bool,
}

#[derive(Debug, Clone, Default, Deserialize, Serialize)]
pub struct Shared {
    /// Il file è stato davvero mandato o salvato (false se il foglio è stato chiuso).
    pub completed: bool,
}

/// Screenshot dell'app (segnalazione dei problemi): PNG salvato in Exports.
#[derive(Debug, Clone, Default, Deserialize, Serialize)]
pub struct ScreenshotRequest {
    pub path: String,
}

#[derive(Debug, Clone, Default, Deserialize, Serialize)]
pub struct Saved {
    pub path: String,
}

/// E-mail già compilata (destinatari, oggetto, testo, allegati da Exports): la manda l'utente.
#[derive(Debug, Clone, Default, Deserialize, Serialize)]
pub struct MailRequest {
    pub to: Vec<String>,
    pub subject: String,
    pub body: String,
    pub paths: Vec<String>,
}

#[derive(Debug, Clone, Default, Deserialize, Serialize)]
pub struct Mailed {
    /// «sent», «saved» (bozza), «cancelled», «opened» (Android), o «unavailable».
    pub result: String,
}

/// Vibrazione al tocco: «light» (pulsante), «success» (punto salvato), «warning» (errore).
#[derive(Debug, Clone, Default, Deserialize, Serialize)]
pub struct HapticRequest {
    pub kind: String,
}

/// Tasti del volume per misurare: attivi solo durante la misura dei punti del rilievo.
#[derive(Debug, Clone, Default, Deserialize, Serialize)]
pub struct VolumeKeysRequest {
    pub enabled: bool,
}

/// Credenziali (password del server, NTRIP) nel Keychain di iOS o nel Keystore di Android.
#[derive(Debug, Clone, Default, Deserialize, Serialize)]
pub struct SecretRequest {
    pub key: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub value: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize, Serialize)]
pub struct Secret {
    pub value: Option<String>,
}

/// Quello che il codice nativo (Swift o Kotlin) ha scritto nel suo registro degli errori gravi
/// dall'ultima lettura; vuoto se non è successo nulla.
#[derive(Debug, Clone, Default, Deserialize, Serialize)]
pub struct NativeLog {
    #[serde(default)]
    pub text: Option<String>,
}

/// Dispositivo Bluetooth classico (SPP) accoppiato su Android (es. GeoMax Zenith 20).
#[derive(Debug, Clone, Default, Deserialize, Serialize)]
pub struct SppDevice {
    pub name: String,
    pub address: String,
}

#[derive(Debug, Clone, Default, Deserialize, Serialize)]
pub struct SppDeviceList {
    #[serde(default)]
    pub devices: Vec<SppDevice>,
}

#[derive(Debug, Clone, Default, Deserialize, Serialize)]
pub struct SppConnectRequest {
    pub address: String,
}

#[derive(Debug, Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SppWriteRequest {
    /// Byte da inviare al ricevitore (es. correzioni RTCM), codificati in Base64.
    pub data_b64: String,
}
