# tauri-plugin-device

Plugin nativo iOS (Swift) e Android (Kotlin) di RETROFIELD:

- **Archivio sicuro** (`secret_get`, `secret_set`, `secret_delete`): Keychain su iPhone, Keystore AES-GCM su Android.
- **Esportazione e condivisione** (`save_export`, `share`): cartella `Exports` in File (iOS) o dati app + `FileProvider` (Android).
- **File dalla pagina** (`bytes_part`, `request_bytes`): su Android Tauri non può leggere il corpo di una richiesta, quindi i file arrivano a pezzi in Base64. Un comando che riceve un file usa `request_bytes` in Rust e `invokeBytes` in TypeScript, mai i byte direttamente.
- **Segnalazioni** (`screenshot`, `mail`, `native_log`): cattura finestra, mail con allegati e registro di crash Rust/Swift/Kotlin.
- **Rete locale** (`local_network`): su Android 17 chiede il permesso per parlare con il ricevitore Wi-Fi e con il server in ufficio; altrove risponde sempre di sì.
- **Campo** (`haptic`, `volume_keys`): feedback aptico e tasti fisici del volume per misurare in modalità Survey.
- **Ricevitori certificati Apple** (`accessory_watch`, evento `accessory-position`, solo iOS): le posizioni che iOS prende da un accessorio GNSS, con quota ellissoidica e precisione verticale.
