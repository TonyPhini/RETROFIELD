<p align="center">
  <img src="docs/img/banner.jpg" alt="RETROFIELD — 1-Bit Field GIS · RTK GNSS · Topography · Offline" width="100%">
</p>

<p align="center">
  <img src="docs/img/logo.png" width="72" alt="Logo pixel-art 1-bit RETROFIELD">
</p>

# RETROFIELD

[![CI](https://github.com/TonyPhini/RETROFIELD/actions/workflows/ci.yml/badge.svg)](https://github.com/TonyPhini/RETROFIELD/actions/workflows/ci.yml)
[![Android build](https://github.com/TonyPhini/RETROFIELD/actions/workflows/android.yml/badge.svg)](https://github.com/TonyPhini/RETROFIELD/actions/workflows/android.yml)
[![Release](https://img.shields.io/github/v/release/TonyPhini/RETROFIELD?label=APK%20Android&color=e3001b)](https://github.com/TonyPhini/RETROFIELD/releases/latest)
[![Licenza: MIT](https://img.shields.io/badge/licenza-MIT-black.svg)](LICENSE)

*[English](README.md) · Italiano · [Scarica APK Android (v0.3.4)](https://github.com/TonyPhini/RETROFIELD/releases/latest)*

**App da campo per i progetti [RustGIS](https://github.com/opengeos/RustGIS)**: si scarica
un progetto `.rgis` sul telefono, si rilevano punti, linee e poligoni anche senza rete, con
schede, foto e GPS, e poi si sincronizza con l'ufficio. Pensata per RustGIS e scritta in Rust.

> Stato: prototipo, versione 0.3.4 (novembre 2026). Il motore di sincronizzazione è collaudato;
> l'app gira nel browser, su iPhone (provata su iPhone 14 Pro Max, con sync su WebDAV) e su
> Android (per ora sull'emulatore). Tre profili di lavoro: **Survey** (topografi), **Archaeology**,
> **Geology**. Molte funzioni recenti sono fatte e controllate con test automatici ma non ancora
> usate sul campo: la tabella dice quali, e [docs/ROADMAP.md](docs/ROADMAP.md) riassume cosa
> manca. Architettura in [docs/ARCHITETTURA.md](docs/ARCHITETTURA.md); come provare e fare debug
> in [docs/SVILUPPO.md](docs/SVILUPPO.md); come collaborare in [CONTRIBUTING.md](CONTRIBUTING.md);
> GNSS, LiDAR e accuratezza in [docs/GEODESIA_SENSORI.md](docs/GEODESIA_SENSORI.md).

<p align="center">
  <img src="docs/img/survey-map.jpg" width="195" alt="Profilo Survey: interfaccia 1-bit ad alto contrasto, stato RTK, punti codificati e linee automatiche su satellite">
  <img src="docs/img/measure.jpg" width="195" alt="Misura: mirino 1-bit con snapping sui vertici, nome prossimo punto, codici a un tocco e misura col ricevitore">
  <img src="docs/img/points-table.jpg" width="195" alt="Tabella dei punti: nome, codice, Est, Nord, quota e qualità GNSS, con ricerca e ordinamento">
  <img src="docs/img/cogo.png" width="195" alt="COGO e Report di qualità GNSS: inverso, polare, intersezione, progressiva/offset e picchettamento da coordinate">
</p>

<p align="center">
  <img src="docs/img/stereonet.jpg" width="195" alt="Stereogramma 1-bit delle misure strutturali: ciclografiche, poli e media di Fisher">
  <img src="docs/img/new-project.png" width="195" alt="Elenco progetti 1-bit e profili Survey, Archaeology, Geology">
</p>

*Interfaccia 1-bit stile primo Macintosh ad alto contrasto leggibile sotto il sole (`#000000`, `#ffffff`, `#e3001b`, font pixel `Jersey 10` e `VT323`): stato RTK sempre in vista, snapping sui vertici, codici a un tocco, calcoli COGO e report qualità GNSS.*

## Cosa fa (e cosa farà)

| | Stato |
|---|---|
| Leggere e scrivere i `.rgis` senza perdere nulla, confrontare due versioni, fondere le modifiche di più rilevatori | ✅ fatto |
| Server di sincronizzazione con versioni, autori, foto, conflitti | ✅ fatto |
| Sincronizzazione con una cartella cloud: cartella su disco, WebDAV/Nextcloud | ✅ fatto (provata anche con Koofr) |
| Sincronizzazione con Google Drive tramite API | 🟡 scritto, non provato |
| Interfaccia: mappa, layer, schede, mirino per disegnare, GPS, foto, conflitti | ✅ nel browser |
| Creare un progetto dal telefono (modelli, layer, campi, liste di valori) compatibile con RustGIS 0.4/0.5 | ✅ verificato con il CLI di RustGIS 0.5 |
| App iPhone (Tauri) | ✅ versione autonoma provata su iPhone |
| Banca dati della ricognizione allineata al GNA (MOPR, RCG, MOSI), codici con l'anno, collegamenti dalla posizione | ✅ [docs/BANCA_DATI.md](docs/BANCA_DATI.md) |
| App Android | 🟡 funziona sull'emulatore (tasti del volume e Keystore provati); da provare su un telefono vero |
| Sfondo satellitare online (Esri, solo con la rete: non si salva per l'uso offline) nei progetti nuovi | ✅ |
| Sistemi di riferimento (RDN2008/ETRS89/WGS84 UTM, ED50): coordinate, vai a coordinate | ✅ verificati contro PROJ al decimo di mm |
| Catalogo mondiale: circa 3.600 sistemi EPSG proiettati in metri, cambi di datum ufficiali per area, ricerca per codice o nome | ✅ ogni sistema verificato contro PROJ 9.8 entro 1 mm, nell'app e in Rust |
| Geoidi caricati da file (GTX, ISG 1.0/2.0), usati dove coprono il punto | ✅ verificati contro PROJ; 🟡 da provare sul telefono |
| Mappe offline: tile viste e aree scaricate, ingrandimento senza rete; caratteri delle etichette dentro l'app (si vedono senza rete) | ✅ |
| Copia di sicurezza automatica del progetto aperto (`.rgis` nella cartella Exports, app File sull'iPhone) | 🟡 fatta, da provare sul telefono |
| Foto ridotte e inviate una alla volta; numerazione automatica; Est/Nord/quota; export CSV | ✅ |
| GNSS RTK: lettura NMEA, qualità della soluzione, medie, regole di accettazione (`retrofield-gnss`, comando `retrofield gnss`) | ✅ libreria |
| GNSS RTK nell'app: ponte BLE (programma ESP32 in `hardware/esp32-bridge`), misura con regola, campi qualità | 🟡 provato col ricevitore simulato, ponte non ancora provato su scheda |
| Client NTRIP sul telefono (correzioni al ricevitore), ricevitore in rete (TCP) | 🟡 provato in locale, non ancora con un caster vero |
| Rilievo topografico: codici dei punti con linee automatiche, picchettamento di punti e linee | 🟡 fatto, da provare sul campo |
| Profilo Survey: stato GNSS sempre in vista, tabella dei punti con ricerca, nome del prossimo punto, codici a un tocco, tasti del volume per misurare, conferma tenendo premuto | 🟡 provato nel browser e sull'emulatore Android; iPhone e campo da provare |
| Localizzazione: Helmert ai minimi quadrati (rotazione, scala, spostamento) + quota (spostamento o piano) sui punti d'appoggio, scarti per punto | 🟡 fatta, verificata su dati sintetici |
| Import di punti e linee: DXF (anche dal GeoMax Zenith 20 / X-PAD), CSV/TXT di stazione o GNSS, come punti da picchettare o punti d'appoggio | ✅ provato con un DXF vero dello Zenith 20; 🟡 sul telefono, da provare con un file del controller |
| Esportazioni per QGIS e CAD: GeoPackage (tutti i layer, punti 3D), DXF R12 (layer per codice, etichette di nome e quota, linee 3D), LandXML 1.2, CSV PENZD, CSV dei punti con la qualità di ogni misura ([formato](docs/FORMATO_CSV.md)) | ✅ file verificati con GDAL e con lo schema LandXML; 🟡 non ancora esportati dal telefono |
| Geologia: clinometro col telefono appoggiato sul piano, simboli di giacitura sulla mappa, stereogramma con media di Fisher | 🟡 provato con sensori simulati; da provare sul telefono |
| Credenziali (server, WebDAV, NTRIP) nel Keychain dell'iPhone / Keystore di Android | 🟡 provato su Android; iPhone da provare |
| Ambiente di sviluppo: aggiornamento immediato sul telefono, ispettore, pannello di debug con progetto demo | ✅ [docs/SVILUPPO.md](docs/SVILUPPO.md) |
| Controlli automatici a ogni push: test Rust (server compreso), tipi TypeScript, giro completo dell'app in 20 passi in Chrome senza finestra (`npm run e2e`), build Android quando cambia il suo codice | ✅ |
| Segnalazione dei problemi dall'app: screenshot, registro degli errori (resta dopo un riavvio, con la sessione precedente e le chiusure improvvise), errori del codice nativo Swift, Kotlin e Rust, dati del dispositivo, mail con allegati; segnalazioni automatiche facoltative con la sincronizzazione, nella cartella del progetto sul vostro server o WebDAV | 🟡 fatta; registro e segnalazioni provati nel browser e sull'emulatore Android |
| Registrazione tracce GPS (pausa/ripresa, dislivello EGM2008, profilo altimetrico 1-bit SVG), guida su percorso con avviso fuori traccia, import/export GPX 1.1 e KML 2.2 | ✅ fatto |
| Strumenti GIS da campo: righello rapido distanze/aree, snapping e modifica vertici, multi-foto + editor schizzo 1-bit, layer WMS (Catasto, Geoportale, personalizzati), ricerca globale | ✅ fatto |
| Topografia avanzata: COGO (inverso, polare, intersezione, progressiva/offset, picchettamento da coordinate), report qualità GNSS (RMSE su punti ripetuti), Shapefile `.zip`, import LandXML e Leica GSI | ✅ fatto |
| Bluetooth classico (SPP / RFCOMM) nativo su Android, per ricevitori che mandano NMEA da soli (GGA e GST) | 🟡 scritto, mai provato su un ricevitore vero; con Leica e GeoMax può servire prima accendere l'uscita NMEA col loro programma |
| Ricevitori che arrivano all'app attraverso la posizione del telefono (accessori certificati Apple come Bad Elf o Emlid Reach RX, posizione fittizia di Android): altezza dell'antenna chiesta, precisione dichiarata, punto salvato come `external` | 🟡 provato solo con posizioni simulate; il telefono non dice se la soluzione è fix o float |
| Mappe offline locali (PMTiles v3 e MBTiles SQLite nativo) + dashboard web 1-bit su `retrofield-server` (`/dashboard`) | ✅ fatto |
| Plugin per RustGIS desktop | ⏳ da fare |

## Come è fatto

```
crates/rgis-core           il formato .rgis: lettura/scrittura, differenze, merge a tre vie
crates/retrofield-sync     sincronizzazione su cartella cloud (disco, WebDAV, Google Drive)
crates/retrofield-server   server di sincronizzazione (HTTP)
crates/retrofield-geodesy  sistemi di riferimento (data/crs.json curato + data/epsg.json mondiale), geoidi
crates/retrofield-gnss     ricevitori GNSS: NMEA, NTRIP/RTCM, qualità, medie, regole
crates/retrofield-export   esportazione GeoPackage
crates/retrofield-cli      comando `retrofield` per provare tutto da terminale
apps/retrofield            interfaccia dell'app (TypeScript + MapLibre, Vite, tema 1-bit stile Khimaira):
                           src/ui/ per le schermate, src/*.ts per la logica verificata in scripts/
apps/retrofield/src-tauri  l'app nativa (Tauri 2): iPhone e Android
plugins/tauri-plugin-device codice nativo: Keychain/Keystore, condivisione file, screenshot, mail,
                           aptica, tasti volume e log crash (Swift + Kotlin)
hardware/esp32-bridge      ponte Bluetooth per i ricevitori GNSS (programma ESP32)
docs/ARCHITETTURA.md       come funziona il sync, le regole del merge, le fasi
docs/SVILUPPO.md           prove, debug, controlli
docs/ROADMAP.md            cosa manca
```

## Iniziare in 10 minuti (Mac, Linux o Windows)

Servono [Rust](https://rustup.rs) e [Node.js](https://nodejs.org) 24 o più recente (gli script
di verifica in TypeScript si lanciano direttamente con `node`).

```bash
git clone https://github.com/TonyPhini/RETROFIELD.git
cd RETROFIELD
cargo test
```

`cargo test` compila tutto e lancia i test: devono passare tutti. Poi l'app nel browser:

```bash
cd apps/retrofield
npm install
npm run build
cd ../..
cargo run -p retrofield-server -- --data retrofield-data --web apps/retrofield/dist
```

Apri http://127.0.0.1:8787. Per avere qualcosa da vedere, carica un progetto `.rgis`
(per esempio uno salvato da RustGIS) da un altro terminale:

```bash
curl -X POST --data-binary @mio-progetto.rgis http://127.0.0.1:8787/api/projects/prova
```

e nell'app scegli «prova» dall'elenco dei progetti. Per lavorare sull'interfaccia con la
ricarica automatica: `npm run dev` in `apps/retrofield` (con il server acceso sulla porta 8787).
Per un progetto finto già pieno di dati apri `http://localhost:5173/?debug` → *Create a demo
project*. Prove sul telefono, ispettore e controlli: [docs/SVILUPPO.md](docs/SVILUPPO.md).

### Provare la sincronizzazione da terminale

Due rilevatori sulla stessa cartella condivisa (qui una cartella sul disco; può essere una
cartella di Google Drive o iCloud sincronizzata dal computer):

```bash
cargo run -p retrofield-cli -- cloud publish ~/RETROFIELD-cloud mio-progetto.rgis prova
cargo run -p retrofield-cli -- cloud clone ~/RETROFIELD-cloud prova lavoro-marco
cargo run -p retrofield-cli -- cloud sync lavoro-marco
```

`clone` crea una cartella di lavoro con il `.rgis` da aprire e modificare in RustGIS; `sync`
carica le modifiche e scarica quelle degli altri. Per WebDAV/Nextcloud al posto della cartella
si scrive `webdav:https://<server>/remote.php/dav/files/<utente>/RETROFIELD`, con le variabili
`RETROFIELD_WEBDAV_USER` e `RETROFIELD_WEBDAV_PASSWORD` (per Nextcloud una password per
applicazione). Tutti i comandi: `cargo run -p retrofield-cli -- cloud`.

## L'app sull'iPhone

Solo da Mac. Serve un po' di spazio (Xcode ~12 GB + piattaforma iOS ~8 GB).

1. Installa **Xcode** dall'App Store, poi:
   ```bash
   sudo xcode-select -s /Applications/Xcode.app/Contents/Developer
   sudo xcodebuild -license accept
   brew install cocoapods xcodegen libimobiledevice
   rustup target add aarch64-apple-ios aarch64-apple-ios-sim x86_64-apple-ios
   xcodebuild -downloadPlatform iOS
   ```
2. In Xcode → Settings → Accounts aggiungi il tuo Apple ID (va bene gratuito), poi
   *Manage Certificates → + → Apple Development*.
3. Ognuno firma con il proprio team. Trova il tuo codice team (10 caratteri dopo `OU=`):
   ```bash
   security find-certificate -c "Apple Development" -p | openssl x509 -noout -subject
   ```
   mettilo in `apps/retrofield/src-tauri/tauri.conf.json` → `bundle.iOS.developmentTeam` e
   rigenera il progetto Xcode: `cd apps/retrofield && npx tauri ios init`.
   **Non committare il tuo codice team**: lascia nel repository quello che c'è.
4. iPhone collegato con il cavo, *Modalità sviluppatore* attiva (Impostazioni → Privacy e
   sicurezza), poi:
   ```bash
   cd apps/retrofield && npx tauri ios dev
   ```
   Al primo avvio sul telefono: Impostazioni → Generali → VPN e gestione dispositivi →
   autorizza il tuo Apple ID.

5. **Versione autonoma** (l'interfaccia è dentro l'app, il Mac non serve più in campo):
   ```bash
   cd apps/retrofield && npx tauri ios run --release
   ```
   Se alla fine esce `EXPORT FAILED` (un difetto di Tauri nell'esportazione), l'app è comunque
   compilata e firmata: installala con
   ```bash
   xcrun devicectl list devices
   xcrun devicectl device install app --device <ID del telefono> ~/Library/Developer/Xcode/DerivedData/retrofield-app-*/Build/Products/release-iphoneos/RETROFIELD.app
   ```
   La versione autonoma ha dati suoi, separati da quelli della versione di sviluppo: al primo
   avvio vanno rimessi nome, indirizzo del server o della cartella WebDAV, e riscaricati i progetti.

Con un Apple ID gratuito l'app scade dopo 7 giorni: basta rilanciare il comando.

## L'app su Android

Servono JDK 17 e gli strumenti Android (SDK, NDK); su Mac con Homebrew le variabili sono in
`apps/retrofield/scripts/android-env.sh`. Poi, da `apps/retrofield`:

```bash
source scripts/android-env.sh
npx tauri android build --apk --debug --target aarch64
```

L'APK è in `src-tauri/gen/android/app/build/outputs/apk/universal/debug/` e si installa con
`adb install -r`. Per lavorare con l'aggiornamento immediato: `npm run dev:android`
(vedi [docs/SVILUPPO.md](docs/SVILUPPO.md)).

## Licenza

Licenza MIT (vedi [LICENSE](LICENSE) e [NOTICE](NOTICE)), per il codice e per la documentazione:
si può usare, modificare e vendere, conservando l'avviso di copyright. Le font e il catalogo EPSG
mantengono le loro condizioni (vedi NOTICE).

## Come citarlo

Se RETROFIELD ti è utile in un lavoro, citalo. GitHub mostra il riferimento in
«Cite this repository» (dal file [CITATION.cff](CITATION.cff)):

> Fini, A. M. (2026). *RETROFIELD: 1-bit offline field GIS and RTK GNSS surveying app*
> (version 0.3.4) [Software]. https://github.com/TonyPhini/RETROFIELD
