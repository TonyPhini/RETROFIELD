# Collaborare a RETROFIELD

Grazie! Qui c'è come lavoriamo. Per capire come funziona il progetto leggi prima
[docs/ARCHITETTURA.md](docs/ARCHITETTURA.md); per installare e provare tutto il
[README](README.it.md).

## Come proporre una modifica

1. Parti da `main` aggiornato e crea un ramo con un nome che dica cosa fai:
   ```bash
   git switch main && git pull
   git switch -c mappe-offline
   ```
2. Fai le modifiche, poi controlla che tutto sia a posto:
   ```bash
   cargo fmt
   cargo clippy --all-targets
   cargo test --workspace
   cd apps/retrofield && npm run check && npm run build
   ```
   `npm run check` controlla i tipi e lancia gli script di verifica (topografia, geodesia,
   geologia, import/export dei punti e dei DXF, scansioni, DXF/GeoPackage). Gli stessi controlli
   girano su GitHub a ogni push e pull request (`.github/workflows/ci.yml`). Come provare
   l'app sul telefono e usare l'ispettore: [docs/SVILUPPO.md](docs/SVILUPPO.md).
   `clippy` non deve segnalare niente e i test devono passare tutti. Se tocchi i progetti nuovi
   (`apps/retrofield/src/newproject.ts`) lancia anche `apps/retrofield/scripts/check-newproject.sh`,
   possibilmente con `RUSTGIS_CLI` che punta alla CLI di RustGIS. Se tocchi i sistemi di
   riferimento (`crates/retrofield-geodesy/data/crs.json`) lancia anche `node apps/retrofield/scripts/check-geodesy.ts`:
   app e libreria Rust devono dare gli stessi valori EPSG.
3. Fai il commit con un messaggio che spieghi **cosa** cambia e **perché**, poi apri una pull
   request su GitHub verso `main`. Un'altra persona la guarda prima di unirla.

Per lavori grandi (una funzione nuova, un cambio al formato o al protocollo di sync) apri prima
una *issue* e mettiamoci d'accordo: evita di lavorare in due sulla stessa cosa.

## Regole del progetto

- **Lingua**: commenti, messaggi all'utente, documentazione e commit in italiano. I nomi nel
  codice (funzioni, variabili, tipi) in inglese, come d'uso in Rust e TypeScript.
- **Mai perdere dati di campo.** È la regola più importante: ogni modifica al merge o al sync
  deve avere un test che mostri che i dati di tutti i rilevatori arrivano a destinazione. Le
  regole del merge sono descritte in `docs/ARCHITETTURA.md`.
- **I `.rgis` restano compatibili con RustGIS.** Un progetto letto e riscritto da RETROFIELD
  deve restare identico (`cargo run -p retrofield-cli -- check progetto.rgis`).
- **Niente dati reali nel repository.** Per le prove usa progetti inventati (il progetto demo
  del pannello di debug, o file finti scritti nei test): i progetti di ricerca e i file dei
  controller (DXF, CSV dei rilievi veri) restano fuori (la cartella `retrofield-data/` è già
  esclusa da git).
- **Le azioni che cancellano o sovrascrivono dati** si confermano tenendo premuto
  (`askConfirm(…, true)` o `choose` con `danger` in `apps/retrofield/src/ui/sheet.ts`), mai con un
  tocco solo.
- **Interfaccia**: le schermate stanno in `apps/retrofield/src/ui/`, la logica senza interfaccia
  in `apps/retrofield/src/*.ts` con uno script di verifica in `scripts/check-*.ts`. Lo stato
  condiviso si cambia solo con `setState` (`ui/state.ts`). Regole in `docs/ARCHITETTURA.md`.
- **Niente segreti**: password, token, il proprio codice team Apple. Le credenziali passano da
  variabili d'ambiente o dalle impostazioni dell'app.
- Messaggi d'errore pensati per chi è in campo: dicono cosa è successo e cosa fare.

## Da dove cominciare

L'elenco aggiornato è in [docs/ROADMAP.md](docs/ROADMAP.md), sezione *Riepilogo*. Alcuni
lavori adatti a chi arriva (novembre 2026):

- **Provare l'app su un telefono Android vero** e segnalare cosa non va (pannello «Report a
  problem»).
- **Caratteri delle etichette senza rete**: oggi arrivano da `demotiles.maplibre.org`; vanno
  messi dentro l'app.
- **Google Drive**: il codice c'è (`crates/retrofield-sync/src/gdrive.rs`) ma va provato con un
  accesso Google vero.
- **Formati**: Shapefile in uscita, GSI (Leica) e JobXML (Trimble) in ingresso, archi e spline
  nei DXF.
- **Plugin per RustGIS desktop**: va studiata l'API dei plugin di RustGIS (di tipo `process`,
  perché deve usare la rete).

## Provare la sincronizzazione

- Test automatici: `cargo test -p retrofield-sync` e `cargo test -p rgis-core`.
- Server: `cargo run -p retrofield-server -- --data retrofield-data --web apps/retrofield/dist`,
  poi l'app nel browser su http://127.0.0.1:8787.
- Cartella cloud: i comandi `cargo run -p retrofield-cli -- cloud …` del README. Per WebDAV
  senza un Nextcloud vero va bene un server di prova locale, per esempio
  [wsgidav](https://github.com/mar10/wsgidav).

## Se usi Claude Code

Il file `CLAUDE.md` chiede di orientarsi prima con il grafo del codice generato da graphify
(`graphify-out/`). Quella cartella non è nel repository: generala in locale con `/graphify`,
oppure ignora la regola.
