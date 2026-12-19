# Sviluppo e prove di RETROFIELD

Come lavorare sull'app senza reinstallarla a ogni modifica, come vedere cosa succede dentro e
come provarla senza uscire in campo. I comandi vanno dati uno alla volta nel Terminale.

## Aggiornamento immediato sul telefono

Con il telefono collegato (o l'emulatore Android acceso), da `apps/retrofield`:

```
npm run dev:ios
```

```
source scripts/android-env.sh
npm run dev:android
```

L'app sul telefono carica l'interfaccia dal Mac (Vite): ogni modifica ai file in `src/` compare
subito, senza ricompilare. Mac e telefono devono essere sulla stessa rete Wi-Fi. Se si cambia
il codice Rust o nativo (Swift, Kotlin) l'app si ricompila da sola.

Nel browser del Mac basta `npm run dev` (l'app gira senza GPS né Bluetooth; il server
di sincronizzazione locale si avvia con `cargo run -p retrofield-server`).

## Ispettore (console, elementi, rete)

- **iPhone**: Safari sul Mac → menu Sviluppo → nome dell'iPhone → RETROFIELD. Sull'iPhone va
  attivato Impostazioni → Safari → Avanzate → Web Inspector.
- **Android**: Chrome sul Mac → `chrome://inspect` → RETROFIELD.

Le build di sviluppo (`dev:ios`, `dev:android`) sono sempre ispezionabili. Per una build
installata normalmente sul telefono bisogna aggiungere la funzione `inspector`:

```
npx tauri ios build --export-method debugging --features inspector
```

Da non usare per una versione da distribuire.

## Pannello di debug nascosto

Elenco dei progetti → **cinque tocchi** sulla riga «RETROFIELD 0.3.x» in fondo. Mostra:

- versione, dispositivo, profilo, progetto aperto, dove stanno le credenziali (Keychain/Keystore
  o archivio locale), sincronizzazione, GPS e ricevitore;
- il registro dell'app (ultimi 200 messaggi ed errori) e quello della **sessione precedente**, da
  copiare; «ENDED UNEXPECTEDLY» se la volta prima l'app si è chiusa mentre era in uso;
- quanti errori aspettano la segnalazione automatica (se attiva);
- **Create a demo project**: un progetto finto attorno al centro della mappa, sempre uguale, con
  punti del rilievo codificati (muro, edificio, quote; linee automatiche), tre punti d'appoggio
  misurati con uno scarto noto (0,35 m est, −0,20 m nord: la localizzazione deve trovarlo),
  quattro punti da picchettare e quattordici misure geologiche (stratificazione e fratture,
  per lo stereogramma).

Nel browser lo stesso pannello si apre con `?debug` in fondo all'indirizzo
(`http://localhost:5173/?debug`).

## Registro degli errori

- **Si salva sul telefono** mentre l'app gira (`src/bugreport.ts`): dopo una chiusura improvvisa,
  all'avvio successivo si legge come «sessione precedente». Se l'app si era chiusa mentre era in
  uso (non in secondo piano, dove iOS la chiude normalmente) il registro nuovo lo dice, con
  l'ultimo errore di quella sessione.
- **Codice nativo:** ogni comando nativo che fallisce (Rust, Swift, Kotlin: Bluetooth,
  NTRIP, file, Keychain/Keystore) entra nel registro come avviso, perché tutti i moduli chiamano i comandi da
  `src/invoke.ts`. Le chiusure improvvise del codice nativo le scrive il plugin in un file sul
  telefono: eccezioni e segnali in Swift (`Library/Logs/swift-native.log`), eccezioni non gestite
  in Kotlin (`kotlin-native.log` nei dati dell'app), panic di Rust (`rust-panic.log`). All'avvio
  dopo, il comando `native_log` li legge, li svuota e li mette nel registro.
- **Mappe:** le tile che non si scaricano (senza rete) diventano un solo avviso al minuto, così
  non spingono fuori dal registro gli errori veri.
- **Segnalazioni automatiche (facoltative):** Sync settings → «Send error reports with each
  sync», spento di default. Dopo una sincronizzazione riuscita, se ci sono errori nuovi (anche
  della sessione precedente), registro e dati del dispositivo vanno nella cartella del progetto
  sul server RETROFIELD o su WebDAV, in `files/reports/<data>-<nome>.txt`. Nessun servizio esterno,
  mai la posizione. Chi mantiene l'app li legge lì (sul server: `<dati>/projects/<nome>/files/reports/`).

## Controlli prima di un commit

Da `apps/retrofield`:

```
npm run check
```

(tipi TypeScript e script di verifica: topografia, geodesia, geologia, import/export dei punti e dei DXF,
esportazioni DXF e GeoPackage). Dalla cartella principale:

```
cargo test --workspace
```

```
bash apps/retrofield/scripts/check-newproject.sh
```

(i progetti nuovi letti e riscritti senza perdite; con `RUSTGIS_CLI` anche da RustGIS).

Poi il **giro completo dell'app nel browser**, da `apps/retrofield`:

```
npm run e2e
```

Avvia da solo Vite e il server di sincronizzazione (dati in una cartella temporanea), apre
l'app in Chrome senza finestra con un GPS finto e prova 20 passi: progetto demo, misura col GPS
e col ricevitore simulato, tabella dei punti, localizzazione, clinometro, stereogramma,
picchettamento, import DXF e CSV, esportazioni, struttura, sincronizzazione (anche con un
punto aggiunto mentre la sync è in corso), cambio di progetto durante la misura, etichette
senza rete. Dura circa due minuti; `npm run e2e -- sync` fa solo i passi che iniziano con
«sync». Serve Chrome (altrimenti `CHROME_PATH=…`).

## Copia di sicurezza automatica

Nell'app, un minuto dopo l'ultima modifica e quando l'app va in secondo piano, il progetto
aperto si copia in Exports come `RETROFIELD backup - <nome>.rgis` (iPhone: app File → Sul mio
iPhone → RETROFIELD → Exports). Se i dati dell'app si perdono, lo si riapre con «Open an .rgis
file…». Le foto non sono nella copia. Su Android la cartella Exports sta dentro l'app: la copia
protegge se si svuota la memoria della WebView, non se si disinstalla l'app. L'ora dell'ultima
copia si vede nel pannello di debug.

## Controlli automatici su GitHub

`.github/workflows/ci.yml` ripete gli stessi controlli (giro nel browser compreso) a ogni push su `main` e a ogni pull
request (Ubuntu: interfaccia, script di verifica, test Rust, progetti nuovi). L'esito si vede
nella scheda **Actions** del repository. Le app iPhone e Android non si compilano lì: servono
il Mac e il certificato di sviluppo.

Il repository è pubblico (dal 19/12/2026): le Actions sono gratuite. Un giro completo dura
circa 7 minuti (il primo, il 3/11/2026: 7 min 20 s).

**L'app Android** si compila in un secondo controllo (`.github/workflows/android.yml`), solo
quando cambia il suo codice: Kotlin del plugin e del progetto Android, Rust dell'app e del plugin
(circa 10–15 minuti a giro). **Lo Swift dell'iPhone** (`plugins/tauri-plugin-device/ios`) invece
si compila solo sul Mac, con la build dell'app. Dopo una modifica al codice nativo, prima del
commit:

```
source scripts/android-env.sh
npx tauri android build --apk --debug --target aarch64
```

(e per l'iPhone `npx tauri ios build --export-method debugging`). Il 4/11/2026 un errore di
sintassi nel Kotlin (due righe unite togliendo i messaggi di debug) era arrivato su GitHub con
tutti i controlli verdi.

## Prove sull'emulatore Android senza toccarlo

- posizione finta: `adb emu geo fix 12.4964 41.9028 30` (longitudine, latitudine, quota);
- tasti del volume: `adb shell input keyevent KEYCODE_VOLUME_DOWN`;
- se i tasti non arrivano all'app, controllare che non ci sia un avviso di sistema in primo
  piano: `adb shell dumpsys window | grep mCurrentFocus`;
- fuori dalla misura, su Android 16 il primo tocco di un tasto del volume apre solo il cursore,
  il secondo cambia il volume: è normale.

## File di prova

I file veri (DXF e CSV dei controller, progetti di ricerca) non vanno nel repository: le
verifiche usano file finti scritti dentro gli script (`scripts/check-pointsio.ts` costruisce un
DXF con blocchi e attributi come quelli del GeoMax Zenith 20, punti, linee e polilinee). Per
provare a mano con un file vero, tenerlo fuori dalla cartella del progetto (per esempio in
Download) e importarlo dall'app: Layer → Import points (DXF, CSV).
