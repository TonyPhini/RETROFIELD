# RETROFIELD – architettura

RETROFIELD è l'app da campo per i progetti **RustGIS** (`.rgis`), semplice da usare,
con veste grafica 1-bit ad alto contrasto stile Khimaira leggibile sotto il sole.
RustGIS resta il programma desktop; RETROFIELD porta lo stesso
progetto sul telefono (iPhone e Android), lo fa modificare offline e lo risincronizza.

```
             ┌──────────────────────┐        ┌───────────────────────────┐
             │  RustGIS desktop     │        │  RETROFIELD (iOS, Android)│
             │  + plugin RETROFIELD │        │  mappa, moduli, foto, RTK │
             │  Pubblica / Sync     │        │  topografia e geologia    │
             └─────────┬────────────┘        └────────────┬──────────────┘
                       │        rgis-core (Rust, condiviso)│
                       │   formato .rgis · diff · merge    │
                       ▼                                   ▼
            ┌──────────────────────────────────────────────────────┐
            │ Sync, due backend con la stessa interfaccia          │
            │  1. retrofield-server (Rust): versioni, utenti, merge  │
            │  2. cartella cloud: WebDAV/Nextcloud, Google Drive   │
            └──────────────────────────────────────────────────────┘
```

## Componenti

| Cartella | Cosa fa | Stato |
|---|---|---|
| `crates/rgis-core` | Legge e scrive `.rgis` senza perdere nulla; differenze tra versioni; merge a tre vie | **fatto (v0)** |
| `crates/retrofield-cli` | `retrofield check / diff / merge` da terminale, per collaudare il core | **fatto (v0)** |
| `crates/retrofield-server` | Server di sync (axum, file su disco): progetti, versioni, merge, foto, utenti con token | **fatto (v0)** |
| `crates/retrofield-sync` | Sync con cartella cloud: cartella su disco, WebDAV/Nextcloud, Google Drive | **fatto (v0)**: collaudato su cartella, su un server WebDAV locale (wsgidav) e su Koofr; Google Drive scritto ma non ancora provato |
| `crates/retrofield-geodesy` | Sistemi di riferimento (tabella unica `data/crs.json`, condivisa con l'app), epoche ITRF→ETRF2000, geoide EGM2008 per l'Italia | **fatto**, verificato contro PROJ |
| `crates/retrofield-gnss` | Ricevitori GNSS: NMEA, NTRIP/RTCM, qualità, medie, regole di accettazione; simulatore `retrofield gnss-sim` | **fatto**; ricevitore vero non ancora provato |
| `crates/retrofield-export` | GeoPackage (scritto in Rust, rusqlite) | **fatto**, verificato con GDAL |
| `apps/retrofield` | Interfaccia dell'app (Vite + MapLibre, TypeScript, tema 1-bit stile Khimaira): gira nel browser e dentro Tauri | **fatta**, v0.3.4 |
| `apps/retrofield/src-tauri` | App Tauri 2 per iPhone e Android: WebDAV, Bluetooth (BLE), NTRIP, rete TCP verso il ricevitore, GeoPackage | **funziona** su iPhone 14 Pro Max e sull'emulatore Android |
| `plugins/tauri-plugin-device` | Codice nativo multipiattaforma (Swift + Kotlin): condivisione file, salvataggio export, screenshot, mail, aptica, tasti del volume, Keychain (iPhone) / Keystore (Android), log crash | **fatto** (vedi `ROADMAP.md`, «Riepilogo») |
| `hardware/esp32-bridge` | Ponte Bluetooth (BLE) per i ricevitori GNSS a Bluetooth classico, programma ESP32 | compilato, scheda non ancora comprata |
| `plugins/rustgis-retrofield` | Plugin per RustGIS: Pubblica, Scarica, Sincronizza | da fare (va verificata l'API plugin di RustGIS) |

## Sync: come funziona il merge

Il merge lo fa il server (`POST /api/projects/<nome>/sync`), così l'app non deve contenere il core. Il telefono tiene due copie del progetto: la **base** (l'ultima versione scaricata) e la
**locale** (quella che si modifica in campo). Al momento della sincronizzazione:

1. si scarica la versione corrente sul server o nella cartella (**remota**);
2. `rgis-core` calcola le modifiche locali (base → locale), elemento per elemento e campo per campo;
3. le riapplica sulla remota (`merge`), e la versione fusa diventa la nuova base, caricata sul server.

Regole, pensate per non perdere mai dati di campo:

- due rilevatori che aggiungono elementi con lo stesso `id`: l'elemento locale prende un `id` nuovo,
  e con lui tutti quelli misurati dopo, così l'ordine di misura (che è l'ordine delle linee
  automatiche) resta quello. Il numero di un elemento cancellato non si riusa mai: la cronologia
  tiene il più alto mai usato in ogni layer (`used_ids`), l'app guarda anche la copia di base;
- due rilevatori che aggiungono un **layer** con lo stesso `id`: se nome e geometria sono gli stessi
  è lo stesso layer, altrimenti quello locale prende un `id` nuovo;
- stesso elemento modificato da tutti e due, ma su **campi diversi**: si tengono entrambe le modifiche;
- stesso campo cambiato in due modi diversi: vince la versione remota, il valore locale finisce
  nell'elenco dei **conflitti** che l'app mostra per la revisione;
- elemento cancellato da una parte e modificato dall'altra: si **tiene** l'elemento modificato (conflitto segnalato);
- impostazioni del progetto (simbologia, etichette, layer nuovi) fuse chiave per chiave; i layer
  sono abbinati per `id`;
- modifiche fatte sul telefono **mentre la sincronizzazione è in corso** (un punto misurato
  durante l'invio delle foto): la risposta non si applica, perché le cancellerebbe. L'app tiene la
  ricevuta (sotto) e chiede di sincronizzare di nuovo; se intanto si è aperto un altro progetto, il
  risultato va al progetto giusto (`ui/sync.ts`).

**Ricevute.** Ogni invio ha un codice (`sync_id`) e resta salvato sul telefono, con la copia inviata,
finché non arriva la risposta. Nella cronologia, accanto alla versione che ne è nata, il server (o la
cartella) scrive la ricevuta: numeri nuovi dati a elementi e layer, e conflitti. Se la risposta si
perde, alla sincronizzazione dopo l'app chiede la ricevuta: se c'è, rinumera la sua copia
(`src/rebase.ts`) e manda solo il resto; senza, i punti già arrivati con un altro numero
comparirebbero due volte. Il risultato entra negli **stessi oggetti** che l'app ha in mano
(`adopt`): una scheda aperta mentre arriva la risposta salva sul progetto giusto.

**Linee automatiche.** `Linework` si ricava dai punti: dopo ogni sincronizzazione l'app la rifà da
tutti i punti, i conflitti su quel layer non si mostrano e, se le linee sono cambiate, resta una
modifica da inviare. Due rilevatori con lo stesso codice e numero di linea fanno due linee
(la chiave è codice + linea + campo `surveyor`).

JavaScript scrive `16.0` come `16`: prima di confrontare, il core riporta i numeri della copia locale alla forma della base (`numbers.rs`), così un passaggio dall'app non sembra una modifica e il file resta identico per RustGIS.

Gli attributi nel `.rgis` sono posizionali; il core li abbina sempre per **nome del campo**,
quindi il merge regge anche se in ufficio si aggiunge o si riordina un campo. Due campi aggiunti
da due persone restano tutti e due; un valore scritto in un campo che intanto è stato tolto finisce
fra i conflitti.

Con la **cartella cloud** non c'è un server che fa da arbitro: il merge lo fa il dispositivo
(stesso `rgis-core`) e un biglietto per dispositivo evita che due scrivano insieme.
Va bene per squadre piccole; per molti rilevatori insieme serve il server.

## Sync con cartella cloud

```text
<cartella>/<progetto>/project.json          cronologia (come il server: autore, ora, +~-)
<cartella>/<progetto>/versions/v0001.rgis   una copia per versione, mai modificata
<cartella>/<progetto>/files/foto/…          foto (nomi unici, caricate prima del sync)
<cartella>/<progetto>/<dispositivo>.lock   chi sta scrivendo, con l'ora
```

1. si caricano le foto nuove;
2. se non ci sono modifiche locali si scarica l'ultima versione, senza lucchetto;
3. altrimenti si prende il lucchetto, si rilegge `project.json`, si fonde, si scrive prima
   `vNNNN.rgis` e poi `project.json`, si lascia il lucchetto.

Chi legge segue solo `project.json`, quindi una versione scritta a metà (telefono spento)
non viene mai vista. Google Drive e molti WebDAV non sanno creare un file in modo atomico, quindi
il lucchetto non è un file solo: ogni dispositivo scrive un biglietto **suo**, aspetta 1,5 s e poi
guarda se ce ne sono altri. Di due che arrivano insieme almeno uno vede l'altro, per quanto lenta sia
la rete, e si ritira; riprova da solo fino a 5 volte prima di dirlo all'utente. Il biglietto si
rinnova ogni 30 s finché dura il caricamento; uno più vecchio di 2 minuti è di un dispositivo
interrotto e si toglie. Per i casi che restano (orologi sbagliati, un telefono creduto spento) una
versione non ne sovrascrive mai un'altra e `project.json` si scrive solo se è ancora quello letto
(`If-Match` sui WebDAV che danno un ETag, confronto subito prima negli altri), altrimenti si
rifonde. ⚠️ Le app fino alla 0.3.4 usano ancora `retrofield.lock`, non vedono i biglietti e, quando
riscrivono `project.json`, tolgono ricevute e numeri usati: telefoni e server vanno aggiornati tutti insieme.

Prima di caricare, il progetto locale viene controllato (`Project::validate`): se un layer
ha due elementi con lo stesso id la sincronizzazione si ferma, perché il confronto per id
ne vedrebbe uno solo e l'altro andrebbe perso. Vale anche per il server.

Cartelle supportate:
- **cartella su disco**: anche una cartella di Google Drive, iCloud Drive, Dropbox o
  Nextcloud tenuta in sync dal loro programma per desktop;
- **WebDAV** (Nextcloud, ownCloud): indirizzo `https://<server>/remote.php/dav/files/<utente>/<cartella>`,
  con una *password per applicazione*;
- **Google Drive** con le API: serve un access token OAuth, che nell'app arriverà
  dall'accesso con Google (va registrata l'app in Google Cloud).

Il sync con cartella cloud è in Rust perché i browser bloccano le chiamate WebDAV verso
Nextcloud (CORS): l'app web di oggi usa il server; l'app Tauri userà `retrofield-sync`
direttamente. Dal Mac si usa già la CLI, che è anche il modo di lavorare con RustGIS
desktop finché non c'è il plugin:

```bash
retrofield cloud publish <cartella> progetto.rgis <nome>
retrofield cloud clone <cartella> <nome> <cartella di lavoro>   # poi apri <nome>.rgis in RustGIS
retrofield cloud sync <cartella di lavoro>                      # carica foto e modifiche, scarica le altrui
retrofield cloud versions <cartella> <nome>
```

## App da campo (Tauri 2 + MapLibre)

- **Mappa offline**: MBTiles/PMTiles scaricati per area (riquadro o poligono), anche da
  basi proprie (IGM georeferenziata, ortofoto da drone). Le `offline_areas` del `.rgis` sono già
  previste dal formato di RustGIS.
- **Moduli**: generati dai campi del layer; menu a tendina dai domini di RustGIS, campi
  obbligatori, valori predefiniti (data, autore, coordinate), campi condizionali.
- **Foto**: allegate all'elemento, con posizione, quota e direzione della fotocamera.
- **Disegno**: punti, linee, poligoni; tracciamento GPS continuo; aggancio ai vertici.
- **GNSS**: GPS interno oppure ricevitore esterno via Bluetooth (NMEA, anche RTK con NTRIP
  dall'app). Android: Bluetooth classico e BLE. iPhone: solo BLE (limite di Apple sul
  Bluetooth classico senza certificazione MFi).

### File verso il codice nativo

Su Android Tauri non sa passare il corpo di una richiesta in byte: arrivava vuoto o come elenco di
numeri. L'interfaccia usa quindi `invokeBytes` (`src/invoke.ts`): sull'iPhone i byte vanno nel corpo
come prima, su Android a pezzi in Base64 (`bytes_part`), e in tutti e due i casi i comandi nativi li
leggono con `tauri_plugin_device::request_bytes`. `invoke` accetta solo oggetti: passare byte è un
errore di TypeScript. Vale per server di sync, cartella condivisa, foto, esportazioni, copia di
sicurezza e mappe offline.

### Codice dell'interfaccia (`apps/retrofield/src`)

- `main.ts` carica i moduli di `ui/` e apre l'ultimo progetto; i file in `src/` (rgis, topo,
  geodesy, gnss, export, pointsio, dxfin, geology…) sono la logica senza interfaccia, verificata
  dagli script in `scripts/check-*.ts`.
- `ui/` è divisa per funzione: `dom` (struttura della pagina, icone), `state` (stato condiviso),
  `sheet` (avvisi, pannelli, conferme tenendo premuto), `map`, `layers`, `form`, `receiver`
  (GNSS esterno), `gps`, `survey` (codici punto, linee, nome del prossimo punto), `pointstable`
  (tabella dei punti), `volume` (tasti del volume per misurare), `importpoints` (CSV/DXF di punti),
  `stake`, `localization`, `clino` (bussola-clinometro), `stereonet`,
  `draw`, `coords`, `toolbar`, `profile`, `offlinemaps`, `projects`, `structure`, `sync`,
  `report`, `debug` (pannello nascosto e progetto demo), `touch`.
- Logica senza interfaccia aggiunta a novembre 2026: `pointsio.ts` (lettura CSV di punti, PENZD e
  LandXML 1.2 in uscita, validato con lo schema ufficiale), `dxfin.ts` (punti e linee da DXF
  ASCII), `geology.ts` (giacitura dai sensori,
  proiezione equiareale, media di Fisher), `secrets.ts` (credenziali nel Keychain/Keystore tramite
  i comandi `secret_*` del plugin). Come si prova tutto: `docs/SVILUPPO.md`.
- Regole: lo stato condiviso sta in `ui/state.ts`; dagli altri moduli si legge direttamente e si
  cambia con `setState({ … })`. `ui/dom`, `ui/state`, `ui/map` e `ui/touch` non importano altri
  moduli di `ui/` (a parte `dom`), così vengono eseguiti per primi e la pagina e la mappa esistono
  già quando gli altri moduli collegano i pulsanti.

## Scansione LiDAR e 3D (rimandata)

La parte di scansione LiDAR / Object Capture / fotogrammetria è stata rimossa dalla versione
corrente di RETROFIELD per mantenere il codice snello e paritario tra iPhone e Android
(`plugins/tauri-plugin-device`). Le specifiche e gli sviluppi futuri restano tracciati in
`ROADMAP.md` («LiDAR e 3D», «Fotogrammetria»).

## Server di sync

```text
GET  /api/projects                        elenco
POST /api/projects/<nome>                 carica un .rgis (versione 1)
GET  /api/projects/<nome>                 ultima versione
GET  /api/projects/<nome>/versions        cronologia (autore, ora, +aggiunti ~modificati -cancellati)
GET  /api/projects/<nome>/versions/<n>    una versione
POST /api/projects/<nome>/sync            {base_version, project, sync_id, base?} → versione fusa + conflitti
GET  /api/projects/<nome>/sync/<id>       ricevuta di un invio (404 se non è arrivato)
PUT/GET /api/projects/<nome>/files/<percorso>   foto e allegati
```

Dati in `<dati>/projects/<nome>/`: una copia `vNNNN.rgis` per versione e `meta.json`.
Utenti: `RETROFIELD_USERS="antonio:token1,marco:token2"`; senza, il server è aperto (solo per prove).
Di default ascolta solo su 127.0.0.1; per i telefoni in rete locale `--host 0.0.0.0`, con gli utenti impostati.

Nota per il plugin desktop: i plugin WebAssembly di RustGIS non possono usare la rete, quindi
il plugin di sync sarà di tipo `"runtime": "process"` (programma locale, non in sandbox).

## Progetti nuovi dal telefono

Il progetto si può creare dall'app: modelli, layer, campi e liste di valori si gestiscono sul
telefono.

- **Nuovo progetto** (Progetti → Nuovo progetto): nome, modello e sistema di riferimento. Modelli
  in `apps/retrofield/src/newproject.ts` (novembre 2026): *Topographic survey*, *Point survey*,
  *Archaeological survey (GNA)* (vedi `BANCA_DATI.md`), *Archaeological survey (international)*,
  *Geological survey* (strutture, stazioni, campioni, contatti, unità), *Empty*; il profilo scelto
  mette in cima i suoi modelli. I layer «Design points» e «Design lines» non sono nei modelli: si
  creano al primo import di punti o linee.
  Il progetto parte dalla posizione GPS con lo sfondo satellitare di Esri (solo online: le sue condizioni d'uso non permettono di salvarlo nel telefono) e
  OpenStreetMap in alternativa.
- **Layer e campi** (Layer → Modifica layer e campi): layer di punti, linee o poligoni; campi
  testo, intero, decimale, sì/no, foto; liste di valori e intervalli. Un campo aggiunto riceve un
  valore vuoto negli elementi già rilevati. I campi non si cancellano dall'app, per non perdere dati.
- **Moduli**: le liste di valori diventano menu a tendina, gli intervalli si controllano al
  salvataggio; i campi `data` e `rilevatore` si compilano da soli negli elementi nuovi.
- **Banca dati**: i dati stanno dentro il `.rgis`, come fa RustGIS; il sync li fonde elemento per
  elemento. RustGIS sa leggere anche i GeoPackage: per
  layer molto grandi o per scambiare dati con QGIS si potranno usare più avanti.
- **Formato di riferimento: RustGIS 0.4.** Le parti fisse del progetto ricalcano un progetto
  creato da RustGIS 0.4 stesso; le liste di valori stanno in `layer.design.domains` (`Coded`,
  `Range`). Collaudo: `apps/retrofield/scripts/check-newproject.sh` crea i modelli e, con
  `RUSTGIS_CLI` impostata, li fa aprire e risalvare alla CLI di RustGIS controllando che non
  cambi niente (fatto con la CLI di RustGIS 0.5.0, novembre 2026).

Da sapere: due persone che aggiungono nello stesso momento un layer con **lo stesso nome** e la
stessa geometria ma campi diversi finiscono sullo stesso layer; i campi in più si aggiungono.

## App (versione 0.3.4)

- elenco progetti: sul dispositivo (IndexedDB, funziona offline) e sul server; apertura di un `.rgis` da file; esportazione `.rgis`;
- **profili** Survey, Archaeology, Geology: ordinano modelli e layer e cambiano la barra in basso;
- mappa con gli sfondi del progetto (o OpenStreetMap), simbologia `Single` e `Unique`, etichette, segnalibri, layer accendibili, mappe offline;
- tocco su un elemento → scheda; se sotto il dito ce ne sono più di uno, elenco tra cui scegliere;
- moduli dai campi: testo, intero, decimale, sì/no, liste di valori e intervalli, con controllo dei valori;
- campi foto: testo chiamato `foto`, `foto_…`, `foto2` (o `photo…`), con scatto dalla fotocamera o scelta dalla galleria;
- aggiunta di punti, linee, poligoni con il mirino, modifica della geometria, eliminazione;
- GPS con precisione, pulsante «To GPS» mentre si disegna; ricevitore GNSS esterno (BLE o rete),
  NTRIP, misura con regola di accettazione;
- rilievo topografico: codici e linee automatiche, tabella dei punti, nome del prossimo punto,
  codici a un tocco, tasti del volume per misurare, picchettamento di punti e linee, localizzazione;
- geologia: clinometro col telefono, simboli di giacitura, stereogramma;
- import di punti e linee (DXF, LandXML, Leica GSI, Shapefile, GeoJSON, il CSV dell'app, CSV/TXT): se il file
  dice in che sistema è, l'app non lo chiede; esportazioni CSV, Shapefile, GeoJSON, GeoPackage, DXF, LandXML, CSV PENZD
  e CSV con la qualità di ogni punto ([FORMATO_CSV.md](FORMATO_CSV.md));
- azioni distruttive (cancellare, sovrascrivere, togliere un progetto) confermate tenendo premuto;
- credenziali di sync e NTRIP nel Keychain (iPhone) o nel Keystore (Android);
- sincronizzazione con contatore delle modifiche; i conflitti restano salvati finché non si archiviano;
- segnalazione dei problemi (screenshot, registro, mail) e pannello di debug nascosto
  (`SVILUPPO.md`).

## Geodesia e sensori

Sistemi di riferimento, GNSS RTK, foto georeferenziate e LiDAR: impostazione per
l'accuratezza in [GEODESIA_SENSORI.md](GEODESIA_SENSORI.md).

## Fasi

1. `rgis-core` + CLI, server di sync e interfaccia provabile nel browser — *fatto*.
2. App sul telefono: mappa offline, disegno, moduli, foto, GPS interno — *fatto* (iPhone;
   Android sull'emulatore).
3. Sync con le due modalità — *fatto* (Google Drive da provare).
4. GNSS esterno / RTK via Bluetooth — *fatto nell'app*, da provare con un ricevitore vero.
5. LiDAR e 3D — *rimandato* (vedi `ROADMAP.md`).
6. Topografia e geologia (profili Survey e Geology) — *in corso*: vedi `ROADMAP.md`.
7. Plugin per RustGIS desktop — da fare.

## Requisiti di sviluppo

- Rust, Node: per fasi 1 e 3.
- Xcode completo (con simulatore iOS) e Android Studio/SDK + Java: dalla fase 2, circa 35–40 GB.
- LiDAR: si collauda solo su un iPhone/iPad Pro reale, non sul simulatore.
- Distribuzione: Apple Developer Program (99 $/anno) per installare l'app su iPhone di altri;
  Android senza costi (APK) o Google Play (25 $ una tantum).
