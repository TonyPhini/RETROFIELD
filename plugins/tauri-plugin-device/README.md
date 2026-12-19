# tauri-plugin-device

Plugin nativo iOS (Swift) e Android (Kotlin) di RETROFIELD:

- **Archivio sicuro** (`secret_get`, `secret_set`, `secret_delete`): Keychain su iPhone, Keystore AES-GCM su Android.
- **Esportazione e condivisione** (`save_export`, `share`): cartella `Exports` in File (iOS) o dati app + `FileProvider` (Android).
- **Segnalazioni** (`screenshot`, `mail`, `native_log`): cattura finestra, mail con allegati e registro di crash Rust/Swift/Kotlin.
- **Campo** (`haptic`, `volume_keys`): feedback aptico e tasti fisici del volume per misurare in modalità Survey.
