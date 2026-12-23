# Cosa manca

Riepilogo al **4 novembre 2026, versione 0.3.1**: le correzioni del controllo generale del 4/11
sopra la 0.3.0 (provata nel browser e sull'emulatore Android; sull'iPhone 14 Pro Max ancora da
provare). Sotto, le sezioni per argomento con il dettaglio di cosa è fatto.

## Riepilogo

**1. Fatto ma mai provato dove serve** (prima di aggiungere altro):
- sull'iPhone: tasti del volume per misurare, clinometro (bussola dell'iPhone con il telefono
  inclinato), password nel Keychain, import DXF (non ancora nella build installata);
- sul campo: GPS all'aperto dopo il blocco dello schermo, quota del GPS dell'iPhone
  (ellissoidica o sul livello del mare?), NTRIP con un caster vero, Zenith 20 attraverso il ponte
  ESP32 (scheda da comprare), profilo Survey in un rilievo vero, picchettamento, localizzazione;
- LiDAR: nuvola colorata, zip, splat, modalità Oggetto; pacchetto per COLMAP e Metashape sul
  Legion; esportazioni GeoPackage e DXF fatte dal telefono;
- Android su un telefono vero (finora solo emulatore) e APK firmato per i colleghi;
- sincronizzazione con Google Drive.

I controlli automatici su GitHub girano a ogni push (primo giro superato il 3/11/2026); dal
4/11 anche la build Android, quando cambia il suo codice. Lo Swift dell'iPhone si compila solo
sul Mac: dopo una modifica lì va fatta una build iPhone (vedi docs/SVILUPPO.md).

**2. Topografia** (riferimento GeoMax X-PAD):
- curve nei codici; picchettamento da coordinate scritte e da progressiva/offset;
- osservazioni grezze per punto, punti di controllo ripetuti, rapporto di qualità;
- formati: Shapefile; DXF con quote nelle linee, archi e spline; GSI (Leica) e JobXML
  (Trimble); import di LandXML;
- RINEX per il PPK, profili delle antenne (offset del centro di fase);
- stazione totale (Leica GeoCOM), angoli in gon;
- Italia: catasto (Cassini-Soldner, Pregeo), grigliati IGM, ITALGEO;
- COGO, modello del terreno, curve di livello, sezioni, volumi.

**3. Geologia**: declinazione magnetica calcolata (WMM) invece che scritta a mano; lineazioni;
curve di densità; simboli per tipo di struttura; lettura nativa dei sensori se la bussola
dell'iPhone non basta.

**4. Archeologia**: profilo per gli archeologi stranieri (inglese, passo concordato dopo
topografi e geologi); scheda madre con le figlie (UT → reperti e sacchetti); esportazione verso
il template GNA.

**5. Moduli e lavoro di squadra**: campi condizionali, più foto per elemento, modifica
dei vertici e aggancio, misure di distanze e aree, ricerca e filtri, WMS/WFS, stampa in PDF,
QR per i sacchetti; squadre e permessi, cronologia delle versioni sul web, sync selettiva.

**6. Tracce (stile Wikiloc)**: tutta la sezione «Trekking» è da fare.

**7. LiDAR e fotogrammetria**: atlas della texture meno frammentato; modalità «Foto» senza
LiDAR; linea di ricerca in Rust sull'affinamento delle pose.

**8. Piattaforma**:
- plugin per RustGIS desktop;
- Bluetooth classico (SPP) su Android per i ricevitori come lo Zenith 20;
- distribuzione: TestFlight o App Store (⚠️ Apple può rifiutare le app che cambiano la funzione
  dei tasti del volume: per l'App Store vanno tolti o limitati), Google Play o APK.

**9. Questioni aperte (non tecniche)**:
- licenza: MIT per codice e documentazione dal 19/12/2026 (prima Apache-2.0 e CC BY 4.0);
  repository pubblico dal 19/12/2026, citazione in `CITATION.cff`;
- sezione «GeoCAT» più sotto scritta solo dal titolo del forum: serve il testo dell'annuncio;
- immagini Esri solo online dal 19/12/2026 (non si salvano né si scaricano); per l'uso offline
  mappe proprie in PMTiles/MBTiles.

---

# Dettaglio per argomento

Funzioni previste (da ottobre 2026). Le priorità di partenza erano
quelle della ricognizione archeologica; l'ordine dentro ogni gruppo è indicativo.

## Progetto e squadra
- squadra e permessi per progetto (chi legge, chi modifica), inviti;
- cronologia delle versioni con le differenze, ritorno a una versione precedente;
- pagina web del server: progetti, versioni, foto, scaricamento del .rgis;
- sincronizzazione selettiva (solo alcuni layer o senza foto).

## Rilievo e moduli
- ~~mappe offline~~ fatto (ottobre 2026): tile viste salvate, «scarica l'area» fino a 4000 tile,
  ingrandimento delle tile salvate senza rete. Manca: file PMTiles/MBTiles propri, ortofoto regionali.
  ⚠️ OSM vieta lo scaricamento massivo (solo cache delle tile viste); Esri solo online dal
  19/12/2026 (né cache né scaricamento, per le sue condizioni d'uso);
- moduli: campi visibili a condizione, vincoli, valori predefiniti calcolati, numerazione
  automatica (reperti, sacchetti), più foto per elemento, schizzo sulla foto;
- relazioni tra layer: UT → reperti, UR → transetti (scheda madre con le figlie);
- modifica dei vertici, aggancio (snapping), misura di distanze e aree;
- ricerca e filtri sugli elementi, etichette e stili (*in parte*: ricerca e ordinamento nella
  tabella dei punti del rilievo, novembre 2026);
- ~~picchettamento~~ fatto (novembre 2026), vedi «Topografia»;
- ~~GNSS esterno (NMEA/NTRIP) con media delle posizioni~~ fatto nell'app (novembre 2026), da
  provare con un ricevitore vero (vedi `GEODESIA_SENSORI.md`);
- servizi WMS/WFS (Geoportale nazionale, regioni);
- stampa o PDF di una tavola; QR o codici a barre (etichette dei sacchetti).

## Da Wikiloc / Garmin (tracce e navigazione)
- registrazione della traccia anche con lo schermo spento (posizione in background su iOS:
  serve un comando nativo);
- tracce come layer di linee del progetto, con ora, velocità e quota (geoide EGM2008);
- importazione ed esportazione GPX/KML, da e verso i dispositivi Garmin;
- waypoint, navigazione verso un punto, profilo altimetrico, statistiche (distanza, dislivello);
- per la ricognizione: la traccia di ogni ricognitore diventa da sola il suo **transetto**,
  con i frammenti contati lungo il percorso.

## Sistemi di riferimento e quote (già avviati)
- ~~campi Est/Nord/quota compilati da soli; esportazione CSV nel sistema del progetto~~ fatto
  (campi easting/northing/elevation, anche est/nord/quota; un CSV unico per tutti i layer);
- quote dal GPS del telefono: ellissoidica e ortometrica (EGM2008). *Da verificare*: l'iPhone
  sembra dare già la quota sul livello del mare;
- ~~qualsiasi codice EPSG~~ fatto il 19/11/2026: catalogo mondiale di circa 3.600 sistemi,
  verificati contro PROJ (`GEODESIA_SENSORI.md` §2); ~~geoidi caricabili~~ fatto: GTX e ISG.
  Mancano: geoidi in GeoTIFF (quelli del CDN di PROJ), trasformazioni a griglia (NTv2, grigliati
  IGM), sistemi in piedi (State Plane USA), moto della placca per i datum non europei;
- i file importati (DXF, CSV) non dicono in che sistema sono: lo sceglie chi importa. I DXF
  esportati dal GeoMax Zenith 20 di Tony sono in UTM fuso 33N (confermato da Tony, 3 novembre
  2026).

## Da valutare
- ~~LiDAR dell'iPhone~~: ora ha una sezione sua («LiDAR e 3D», più sotto). Livox/SLAM,
  ricevitore u-blox: vedi `GEODESIA_SENSORI.md`.

## LiDAR e 3D (aggiornato al 3 novembre 2026)

*Fatto (novembre 2026, da provare sul campo):*
- scanner come Scaniverse / 3D Scanner App: pulsante di registrazione, tempo, triangoli e foto,
  avvisi (lento, luce, tracciamento), mesh visibile o no;
- qualità Footprint / Draft con texture / Medium / High / Custom;
- OBJ + MTL + JPEG con texture, in coordinate locali o georeferenziato (offset in un .txt), in uno
  zip con la cartella (AirDrop non rinomina più i file);
- orientamento sulla mappa (rotazione, spostamento, quota, punti misurati) usato da tutte le
  esportazioni;
- nuvola colorata dalla profondità LiDAR: LAS georeferenziata con EPSG, LAS locale, PLY;
- dataset per Gaussian splat e NeRF (nerfstudio: foto, profondità, `transforms.json`).

- modalità Oggetto *scritta (3 novembre 2026, da provare)*: selettore Area / Oggetto nello
  scanner, cattura guidata di Apple (Object Capture, iOS 17), modello calcolato sul telefono e
  convertito in OBJ + MTL + JPEG con le stesse esportazioni dell'Area; orientamento libero;
- GLB e USDZ con texture, nuvola in E57 (GLB verificato col validatore Khronos, USDZ aperto da
  Apple ModelIO).

Manca:
- atlas della texture meno frammentato;
- prima prova su una scansione vera di nuvola colorata, zip e splat.

## Fotogrammetria (dal 3 novembre 2026)

*Fatto (da provare con Metashape Pro e COLMAP sul PC):*
- **foto ad alta risoluzione durante la registrazione LiDAR** (12 MP, EXIF con focale e
  posizione), una ogni 1/5 della distanza dalla superficie o 12° di rotazione, finché c'è spazio
  sul telefono;
- **pacchetto per COLMAP e Metashape** (zip per AirDrop, o cartella da copiare col cavo senza
  spazio in più): foto con le pose di ARKit nel sistema del progetto, punti misurati vicini come
  GCP, `run.bat` / `run.sh` per COLMAP (triangolazione con pose note, bundle adjustment, nuvola
  densa, mesh), script per Metashape Pro (riferimenti, allineamento, marker, depth map, nuvola,
  mesh, texture, report).

*Fatto nella 0.3.4 (10 novembre 2026; verificato solo con i test su dati sintetici, mai sul
telefono né in COLMAP/Metashape):*
- **foto extra nello stesso sistema della scansione**: pulsante dello scatto durante la
  registrazione (12 MP; con il video 4K il fotogramma 4K), e «Add extra photos» nel foglio di
  esportazione di una scansione già fatta: la camera si riapre, ARKit ritrova la scansione dalla
  mappa salvata con lei (`worldmap.arkit`) e mostra con palline gialle dove erano state scattate
  le foto di prima; ogni scatto entra in `frames.json` con la posa. Funziona solo sul telefono
  che ha fatto la scansione e solo per le scansioni fatte dalla 0.3.4;
- pacchetto con **più camere** (foto della texture + foto extra da 12 MP: una sottocartella e
  una camera per dimensione), **coppie da confrontare scelte dalle pose** oltre le 300 foto
  (`pairs.txt`, al posto dell'accoppiamento in sequenza, che con le foto extra non vale), e
  **riallineamento sulle posizioni del telefono** dopo la compensazione (`model_aligner` con
  `positions.txt`: la compensazione di COLMAP tiene ferme solo le prime due camere, quindi scala
  e posizione dipendevano da una base di 20 cm);
- corretto: qualità, numero di foto e modalità Oggetto si perdevano tra lo scanner e l'app (la
  scheda restava senza qualità, l'Oggetto veniva rielaborato senza texture).

Manca:
- prova sul telefono delle foto extra: quanto è affidabile il ritrovamento della scansione con
  luce diversa o dopo giorni, e quanto si scostano le pose delle foto extra da quelle di prima;
- foto extra senza posa (ARKit non ritrova la scansione, oppure foto di un'altra camera o di un
  drone): da registrare in COLMAP con `image_registrator` e in Metashape senza riferimento;
- i GCP nella compensazione di COLMAP (oggi solo in Metashape);
- prova completa con Metashape Pro e COLMAP (Legion, scheda NVIDIA) e ritocchi agli script;
- modalità «Foto» senza LiDAR, con guida alla sovrapposizione e posizione GNSS/RTK in ogni foto.

**Linea di ricerca in Rust** (possibile capitolo di tesi): affinamento delle pose ai minimi
quadrati con le pose ARKit come vincolo (meno deriva, texture meglio allineate), poi
densificazione stereo guidata dalla profondità LiDAR. Va scritta dagli articoli scientifici: il
vecchio Python Photogrammetry Toolbox (Arc-Team, ArcheOS) è GPL ed è solo un'interfaccia a
Bundler e PMVS, quindi non va tradotto (il codice nuovo resta MIT).

## Sensori esterni e compatibilità

- collegamento GNSS «NMEA in ingresso, RTCM in uscita» su più canali (BLE, rete TCP verso un
  controller esterno): *fatto in parte* (ricevitore in rete, NTRIP, novembre 2026; caster vero non ancora provato);
- georeferenziazione comune (Helmert sui punti d'appoggio) tra LiDAR dell'iPhone e scansioni esterne;
- compatibilità .rgis con RustGIS 0.5.0: verificata sui progetti nuovi con il CLI 0.5.0
  (novembre 2026), da verificare sui progetti già esistenti.

## Topografia completa (avviata il 30 ottobre 2026, aggiornata al 3 novembre)

Per passare dalla ricognizione al rilievo topografico (come Leica Captivate, Trimble Access,
FieldGenius), in ordine di priorità:

1. **Codici e linee automatiche** («field-to-finish»): codice per ogni punto, catalogo dei codici,
   linee costruite dai punti codificati (inizio, continua, chiudi, curva).
   *Fatto (novembre 2026, da provare sul campo):* modello «Topographic survey» (o i layer aggiunti a
   un progetto esistente), codice e numero di linea per punto, comandi B/C/E, libreria «Point codes»,
   layer «Linework» ricostruito a ogni punto, punto salvato senza scheda. Mancano le curve.
2. **Osservazioni grezze**: per ogni punto epoche, altezza dell'antenna, ricevitore, correzioni,
   ora; punti di controllo e misure ripetute; rapporto di qualità (residui, RMSE, metadati).
3. **Picchettamento** di punti e linee con distanza, direzione e tolleranza.
   *Fatto (novembre 2026, da provare sul campo):* freccia, distanza, Nord/Est, sterro/riporto,
   progressiva e scostamento dalla linea, registro «Stakeout» con gli scarti. Mancano picchettamento
   da coordinate scritte e da progressiva/offset.
4. **Localizzazione**: Helmert ai minimi quadrati su punti noti con i residui (serve anche ai punti
   d'appoggio delle scansioni LiDAR).
   *Fatto (novembre 2026, verificato su dati sintetici):* orientamento delle scansioni LiDAR in
   app (rotazione, spostamento, quota, oppure rototraslazione ai minimi quadrati su punti
   misurati, con scarti), usato dall'esportazione LAS; localizzazione del rilievo (Helmert a
   4 parametri + spostamento o piano per la quota) sul layer «Control points», con gli scarti per
   punto, applicata ai punti misurati dopo. I punti noti si possono importare da CSV o DXF.
5. **Formati**: DXF con layer, GeoPackage, Shapefile, LandXML, CSV PENZ; punti di progetto in
   ingresso.
   *Fatto (novembre 2026):* DXF, GeoPackage, LandXML 1.2 (punti e linee, validato con lo schema
   ufficiale), CSV PENZD; import di CSV/TXT di punti (con o senza intestazione, separatori e
   virgola decimale riconosciuti) come «Design points» da picchettare o come «Control points»
   per la localizzazione. Import di DXF ASCII (R12–2018): punti come blocchi con attributi
   (provato su un file del GeoMax Zenith 20/X-PAD: le etichette del modello come «Point code» si
   scartano), entità POINT col nome dal testo vicino, LINE/LWPOLYLINE/POLYLINE nel layer
   «Design lines» da picchettare; la mappa va sui dati importati. Mancano lo Shapefile, il DXF
   binario, le quote delle linee nella geometria e archi/spline.
6. **GNSS completo**: client NTRIP (*fatto*, novembre 2026), RINEX per PPK e statico, offset del centro di fase,
   compensazione dell'inclinazione.
7. **Stazione totale** (Leica GeoCOM, anche attraverso il ponte ESP32): stazione libera,
   orientamento, poligonali; angoli in gon.
8. **Italia**: catasto (Cassini-Soldner, Pregeo), grigliati IGM, ITALGEO, Genova 1942. Coordinate
   catastali e Pregeo sono nell'app ma **nascosti** (`CATASTO_READY` in `src/catasto.ts`): 28 origini
   su 31 non sono quelle del Catasto e manca il passaggio all'ellissoide di Bessel.
9. **Calcoli**: COGO, modello del terreno, curve di livello, sezioni, volumi.

**Profilo Survey** (interfaccia per i topografi, riferimento GeoMax X-PAD):
- passo 1 (*fatto*, 3 novembre 2026): profili Survey/Archaeology/Geology nell'elenco dei
  progetti, pannello di stato GNSS sempre in vista (E/N/H, soluzione, σ, satelliti, PDOP, età
  delle correzioni), barra Layer · Measure · Points · GPS;
- passo 2 (*fatto*, 3 novembre 2026, provato nel browser e sull'emulatore Android, non ancora sul
  campo): tabella dei punti a tutto schermo con ricerca e ordinamento; in misura nome del
  prossimo punto modificabile e barra dei codici a un tocco (ultimi usati, libreria, B/C/E); nomi
  doppi con scelta «tieni entrambi» o «sovrascrivi»; azioni distruttive confermate tenendo
  premuto; tasti del volume per misurare (Android provato, iPhone da provare).

## Trekking (stile Wikiloc), insieme alla topografia

Riprende e allarga la sezione «Da Wikiloc / Garmin»:

- **Registrazione della traccia** anche a schermo spento (posizione in background su iOS, comando
  nativo), con pausa e ripresa.
- **Statistiche**: distanza, tempo in movimento e totale, velocità, dislivello positivo e negativo
  (quote dal geoide EGM2008, filtrate dal rumore del GPS), quota minima e massima.
- **Profilo altimetrico** della traccia e del percorso da seguire.
- **Seguire un percorso**: traccia importata sulla mappa, distanza e direzione verso il percorso,
  avviso quando ci si allontana, tempo stimato all'arrivo.
- **Waypoint** con foto e note lungo la traccia (gli stessi elementi del progetto).
- **GPX, KML/KMZ, FIT** in ingresso e in uscita, per Garmin, Wikiloc, Strava, Komoot.
- **Mappe offline per l'escursionismo**: sentieri e curve di livello (OpenTopoMap o file PMTiles
  propri); attenzione alle condizioni d'uso delle tile, come per OSM.
- **Archivio delle uscite**: elenco delle tracce con le statistiche, condivisione.
- Per la ricognizione la stessa traccia diventa il **transetto** del ricognitore.

## Funzioni di altri software di rilievo (da verificare)

Da un annuncio sul forum topgeometri per GeoCAT 6.05 (non letto per intero: l'elenco è da
completare con la fonte primaria). Funzioni citate nel titolo:

- **Quote** (calcolo e trasformazione delle altezze): da collegare al geoide EGM2008 e agli
  ITALGEO (vedi punto 8 della topografia).
- **SLM**: non è chiaro cosa intenda; da chiarire con la fonte prima di pianificarlo.
- **Coordinate RDN**: già in parte fatte (RDN2008 UTM e sistemi di riferimento in
  `crates/retrofield-geodesy`); mancano i grigliati IGM per il centimetro (vedi punto 8).
- **Import di punti già rilevati** (file di punti da stazione o da GNSS): *fatto* per CSV/TXT
  (novembre 2026, vedi punto 5); mancano i formati proprietari (GSI di Leica, JobXML…).
- **Altro**: da completare.

## Geologia (profilo Geology)

*Fatto (3 novembre 2026, provato nel browser con sensori simulati, non ancora sul telefono):*
bussola-clinometro nella scheda delle misure strutturali (telefono appoggiato sul piano,
media delle letture, «steady», blocco della lettura, declinazione magnetica da impostare);
simbolo di giacitura sulla mappa (direzione, trattino verso l'immersione, inclinazione);
stereogramma equiareale (emisfero inferiore) con ciclografiche, poli, filtro per tipo di
struttura, piano medio di Fisher con k e α95, esportazione in SVG.

Da fare: declinazione calcolata dal modello WMM invece che scritta a mano; lineazioni (direzione
e immersione delle linee) sul clinometro e sullo stereogramma; curve di densità (Kamb); simboli
diversi per tipo di struttura; verifica della bussola dell'iPhone con il telefono molto inclinato
(se serve, lettura nativa con CoreMotion).
