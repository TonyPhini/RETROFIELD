# Geodesia e sensori: GNSS, LiDAR, foto georeferenziate

Come RETROFIELD gestisce sistemi di riferimento, GNSS RTK, sensori LiDAR (Livox) e foto
georeferenziate, con l'obiettivo di un'accuratezza **verificabile**: centimetrica per il rilievo
di dettaglio, decimetrica per il posizionamento di reperti e foto (per esempio i frammenti
ceramici in ricognizione).

> Stato (ottobre 2026): fatti i sistemi di riferimento (§2); il resto è ancora progetto. I punti segnati *da verificare* sono ipotesi
> da controllare sul materiale vero prima di costruirci sopra.

## 1. Principio: ogni misura dice in che sistema è e quanto è buona

- **Coordinate salvate in gradi** (come fa RustGIS), nel **datum in cui sono state misurate**,
  dichiarato. In Italia le reti RTK danno **RDN2008 = ETRF2000 all'epoca 2008.0**: si salva
  così, non lo si spaccia per WGS84. Oggi WGS84 (ITRF corrente) ed ETRF2000 differiscono di
  circa 1 m in pianta (0,8 a est, 0,6 a nord, e quasi 3 cm in più ogni anno): irrilevante sull'ortofoto, decisivo nel rilievo.
- **Quote ellissoidiche sempre salvate**; quella ortometrica si calcola con un geoide dichiarato
  (ITALGEO2005 dell'IGM, a pagamento, caricato da chi l'ha; oppure EGM2008, gratuito, meno
  preciso).
- **Geoidi caricabili (19/11/2026)**: griglie in GTX (il formato di PROJ) o ISG 1.0/2.0 (quello
  dell'International Service for the Geoid, gradi decimali o gradi-primi-secondi, nodi sui bordi o
  al centro delle celle), da Layer → CRS → «Load a geoid grid». Stanno sul dispositivo, non nel
  progetto; valgono dove coprono il punto (il più recente per primo), altrove EGM2008 sull'Italia.
  Stessa lettura in Rust (`src/geoid.rs`) e nell'app (`src/geoid.ts`), verificata sugli stessi
  file contro PROJ (`tests/geoid_grid.rs`, `tools/make_geoid_fixtures.py`). Formato GeoTIFF dei
  geoidi di PROJ: non ancora.
- **La qualità sono campi del layer**, perché RustGIS conserva i campi e scarta le chiavi che non
  conosce (verificato con RustGIS 0.4). Campi GNSS proposti, compilati da soli:

  | campo | contenuto |
  |---|---|
  | `gnss_sol` | soluzione: fix, float, dgps, single; `phone` = GPS del telefono; `external` = ricevitore esterno visto attraverso il telefono (§3), fix o float non noto; `offset` = ricavato da distanza e azimut (o due distanze), senza σ |
  | `gnss_sh`, `gnss_sv` | σ orizzontale e verticale in metri (da NMEA GST) |
  | `gnss_sat`, `gnss_pdop` | satelliti usati, PDOP |
  | `gnss_ep` | epoche mediate nello stazionamento |
  | `gnss_spr` | dispersione delle epoche intorno alla media, m |
  | `gnss_age` | età delle correzioni, la peggiore fra le epoche usate, s |
  | `gnss_ant` | altezza e modello dell'antenna |
  | `gnss_corr` | sorgente delle correzioni (mountpoint NTRIP o base) |
  | `h_ell` | quota ellissoidica del punto a terra, m |
  | `time_utc` | ora UTC dell'ultima epoca |
  | `base` | stazione di riferimento, come la dichiara il ricevitore |
  | `cov_ee` … `cov_uu` | covarianza est, nord, alto in m²: solo da un file ([FORMATO_CSV.md](FORMATO_CSV.md)) |
  | `gnss_datum`, `gnss_geoide` | datum ed epoca (es. `ETRF2000@2008.0`) e modello di geoide: ancora da fare |

## 2. Sistema di riferimento del progetto

- Il sistema del progetto è quello di RustGIS: `map.projection = {"Custom": "EPSG:…"}`
  (verificato: RustGIS 0.4 lo salva e lo conserva). Si sceglie alla creazione del progetto.
- Elenco curato: RDN2008 / UTM 32N–33N (**7791/7792**; proposto in automatico dalla longitudine),
  ETRS89 e WGS84 / UTM 32N–33N,
  ED50 / UTM 32N–33N, WGS84: sono proposti per primi e hanno la precedenza.
- **Catalogo mondiale (19/11/2026)**: `data/epsg.json`, circa 3.600 sistemi EPSG proiettati in
  metri, generato da `tools/make_epsg_catalog.py` dal dataset EPSG di PROJ 9.8. Per ogni datum ci
  sono le trasformazioni di Helmert ufficiali verso WGS84 con la loro area e accuratezza (le
  «varianti», come per ED50 in Italia): vale quella con l'area più piccola che contiene il punto,
  altrimenti quella con l'area più grande. Ogni sistema è verificato al centro della sua area
  contro PROJ con la stessa definizione, entro 1 mm, in Rust (`tests/epsg_world.rs`) e nell'app
  (`scripts/check-geodesy.ts`); i sistemi che proj4js o proj4rs non calcolano come PROJ restano
  fuori (elenco con il motivo in `tools/epsg_excluded.json`: WGS 72, GSK-2011, le proiezioni
  urbane della Colombia e pochi altri). Restano fuori anche i datum storici senza una
  trasformazione di Helmert verso WGS84 (solo griglie). Nell'app: Layer → CRS → «Other systems»,
  ricerca per codice o per nome, prima i sistemi definiti nel punto. L'avviso sotto le coordinate
  dice l'accuratezza EPSG del cambio di datum e se il punto è fuori dall'area del sistema.
- L'inverso (da Est/Nord a gradi) è affinato con il metodo di Newton sull'andata: andata e
  ritorno coincidono sempre (prima alcune proiezioni tornavano con 1–2 mm di scarto).
- Monte Mario / Gauss-Boaga (3003/3004): ~~tolto dall'app (ottobre 2026, per scelta)~~ dal 19/11
  torna disponibile dal catalogo mondiale, con l'avviso sull'accuratezza del cambio di datum
  (parametri EPSG per area, metri); per il centimetro servono i grigliati IGM.
- **Codici EPSG (cambiati il 12/11/2026):** fino alla 0.3.4 RETROFIELD usava 6707/6708, che nel
  registro EPSG sono le varianti **Nord-Est** di RDN2008 / UTM («(N-E)»). I numeri erano giusti, ma
  i programmi che rispettano l'ordine degli assi EPSG (`cs2cs`, GML/WFS, alcuni GIS) potevano
  scambiare Est e Nord. Ora si usano 7791/7792 (Est-Nord). I progetti vecchi si aprono come prima:
  `legacy_codes` in `crs.json` legge 6707/6708 come 7791/7792 (`canonical_code` in Rust,
  `canonicalCrs` nell'app), e le esportazioni escono con il codice nuovo. Verificato in modo
  incrociato con terrio e PROJ.
- L'app mostra mirino e GPS in Est/Nord, inserisce punti da coordinate, compila campi Est/Nord,
  esporta CSV nel sistema del progetto.
- **Fatto** (`crates/retrofield-geodesy`, `apps/retrofield/src/geodesy.ts`): tabella unica in
  `crates/retrofield-geodesy/data/crs.json`, usata dalla libreria Rust (proj4rs) e dall'app
  (proj4js). Collaudo su 20 punti in tutta Italia contro PROJ 9.8 con le trasformazioni EPSG
  ufficiali: scarto massimo 0,065 mm, in Rust e nell'app (`node scripts/check-geodesy.ts`).
- Precisione delle trasformazioni di datum, quella **dichiarata da EPSG** e mostrata in app:
  RDN2008 ed ETRS89 trattati come WGS84 (come fa EPSG; differenza reale oggi ~1 m);
  ED50 **10 m** sul continente, **35 m** in Sicilia, **44 m** in Sardegna. Il centimetro richiede i
  grigliati IGM (ConveRgo), a pagamento.
- Attenzione: PROJ, se non gli si indica l'area, sceglie la trasformazione dal *rettangolo*
  dell'area d'uso e nel Nord-Ovest usa i parametri ED50 della Francia. RETROFIELD segue invece le
  aree ufficiali italiane (con un poligono per la Sicilia, che esclude la Calabria).
- In app: sistema scelto alla creazione del progetto (automatico RDN2008 / UTM del fuso) o da
  Layer → Sistema; coordinate del mirino durante il disegno; «Vai a coordinate» (Est/Nord scritti a
  mano, anche nel formato 270.953,32); coordinate del punto nella scheda.

## 3. Ricevitori GNSS

Tutto passa da **NMEA in ingresso + correzioni RTCM in uscita**, così qualsiasi ricevitore va bene.

- **GeoMax Zenith 20** (di Tony). Bluetooth di classe II, usato con palmari Windows e
  Android; nessun supporto iOS trovato (ottobre 2026, brochure GeoMax e guide MicroSurvey). Quasi
  certamente Bluetooth "classico" (SPP), *da confermare sul manuale*. Su **Android** si collega; su
  **iPhone** no (iOS ammette solo BLE o accessori certificati MFi): serve un ponte (ESP32 BLE, lo
  stesso del ricevitore artigianale), un adattatore commerciale o un telefono Android. Ha un
  connettore per antenna GSM: *da verificare* se il nostro ha modem e SIM per fare NTRIP da solo.
  **File in uscita** (fatto verificato su un file vero, 3 novembre 2026): il controller (X-PAD)
  esporta DXF AutoCAD 2018 con un blocco per punto e attributi (nome, quota, codice, descrizione,
  stazione); i campi non compilati restano con l'etichetta del modello («Point code»). Il DXF non
  dice il sistema di riferimento: i file di Tony sono in **UTM fuso 33N** (confermato da Tony).
  RETROFIELD li importa (Layer → Import points).
- **Leica del laboratorio** (modello da verificare): si può usare se esce NMEA su Bluetooth; anche
  qui va controllato se è BLE o classico.
- **Ricevitore artigianale u-blox** (progetto hardware aperto, repository a sé, vedi §6).

Quale ricevitore per quale strada (dicembre 2026; niente di questo è ancora provato con RETROFIELD
su un ricevitore vero):

| Strada | Telefoni | Ricevitori | Da sapere |
|---|---|---|---|
| Rete Wi-Fi (TCP) | iPhone e Android | Emlid Reach RS2, RS2+, RS3 | in Emlid Flow: *Position Streaming*, *TCP server*, formato NMEA, porta di serie 9001; le correzioni le prende il ricevitore, non il client NTRIP dell'app |
| BLE, Nordic UART | iPhone e Android | ponte ESP32, SparkFun RTK; altri da controllare modello per modello | le correzioni passano dall'app |
| Posizione di iOS (accessori MFi) | iPhone | Bad Elf, Emlid Reach RX con marchio MFi (ultime quattro cifre del numero di serie oltre 2414) | iOS non dice se è fix o float; le correzioni passano dal programma del ricevitore; vedi sotto |
| Bluetooth classico (SPP) | Android | chi manda NMEA da solo; Leica GS e GeoMax Zenith solo se l'uscita NMEA è accesa col loro programma, e non è garantito | le correzioni passano dall'app |

Fonti: documentazione di Emlid (porta 9001, Reach RX MFi) e libreria BLE usata da SparkFun, lette il
23 dicembre 2026; il resto è esperienza riferita da chi ha provato i ricevitori con un'altra app.

**Ricevitori visti attraverso il telefono** (accessori MFi su iPhone, posizione fittizia su Android;
`src/external.ts`, corretto il 23 dicembre 2026: prima il punto passava per GPS del telefono, senza
togliere la palina e con 1,4 cm scritti come 0). Provato solo con posizioni simulate:
- l'app li riconosce perché iOS dice che la posizione viene da un accessorio, oppure perché dichiara
  meno di 1 m, che un telefono da solo non raggiunge;
- chiede una volta, a ogni collegamento, se le quote sono dell'antenna (e la sua altezza) o già del
  terreno. **Senza risposta non misura.** L'altezza non resta per gli altri ricevitori;
- il punto è salvato con `gnss_sol` = `external`, σ al millimetro, altezza dell'antenna e ora;
- con la regola *Frammenti* conta la σ (≤ 10 cm); con *Rilievo di dettaglio* è rifiutato, perché
  serve il fix e il telefono non lo dice. Il PDOP non c'è e non si controlla;
- se il ricevitore si stacca, il GPS del telefono non lo sostituisce da solo;
- anche un'auto con CarPlay può essere un accessorio: si risponde che non è un ricevitore da rilievo.

*Da verificare su un ricevitore vero*: se la precisione che dà iOS è quella del ricevitore, e a che
geoide si riferisce la quota sul mare. La quota ellissoidica si usa solo se torna con EGM2008 entro 3 m.

Il Reach RX MFi può dare anche l'NMEA completo, con lo stato fix, attraverso *External Accessory* di
Apple (protocollo `com.emlid.nmea`): serve codice nativo e, per pubblicare l'app, l'autorizzazione di Emlid.

Collegamenti (novembre 2026, scritti ma non ancora provati su hardware vero):
- **BLE** con il Nordic UART Service: il ponte ESP32 o un ricevitore che espone lo stesso servizio
  (*da verificare* modello per modello quali ricevitori u-blox low cost lo fanno);
- **TCP in rete** (Wi-Fi): NMEA in arrivo e RTCM in partenza sulla stessa porta. È il collegamento
  di controller da campo (es. Raspberry Pi), di ricevitori con server TCP, di ser2net o `str2str` (RTKLIB).
  Se la linea cade o tace per 8 s l'app si ricollega da sola, ogni 2 s, e intanto non misura. BLE e
  Bluetooth SPP non lo fanno ancora: si ricollegano a mano. Da Android 17 serve il permesso «rete
  locale» (`ACCESS_LOCAL_NETWORK`), che l'app chiede al primo collegamento a un indirizzo locale;
  Per provare senza hardware: `retrofield gnss-sim` (porta 10110) simula un ricevitore che passa da
  singola a float a fix quando riceve le correzioni.

Funzioni in app:
- **client NTRIP** sul telefono (NTRIP 1.0 e 2.0, `crates/retrofield-gnss/src/ntrip.rs` +
  `src-tauri/src/ntrip.rs`): tabella dei mountpoint ordinata per distanza, GGA mandata al caster
  ogni 10 s (reti VRS), riconnessione automatica (dopo 3, 5, 10, 20, 40, 60 s; anche se il caster è
  occupato o la base si spegne per un po'; mai con utente o password sbagliati; una linea muta è
  considerata caduta dopo 3 volte l'intervallo fra i messaggi, da 8 a 30 s), conteggio dei messaggi RTCM e distanza dalla
  stazione (dal 1005/1006). Correzioni passate al ricevitore collegato. Da terminale:
  `retrofield ntrip <host> <porta> [mountpoint utente password] [--to host:porta]`;
- **epoche NMEA**: le frasi con la stessa ora si uniscono in qualsiasi ordine arrivino e la posizione
  si usa appena è completa, senza un'epoca di ritardo. Una GST più rara della GGA, o con un'ora un
  po' diversa, vale per 5 s e solo finché la soluzione resta la stessa (la σ di un fix non passa a un
  float). Se il ricevitore manda GPGGA e GNGGA conta solo la GNGGA;
- **regole di accettazione per layer**, per esempio:
  - *Rilievo di dettaglio*: solo `fix`, σH ≤ 2 cm, σV ≤ 3 cm, PDOP ≤ 4, correzioni di 10 s al
    massimo, media di almeno 5 epoche raccolte entro 2 cm (3 in quota), altrimenti si riparte;
  - *Frammenti ceramici*: `fix` o `float`, σH ≤ 10 cm, PDOP ≤ 6, correzioni di 30 s al massimo,
    una sola epoca (punto in un tocco);
  - la stessa regola vale per ogni tasto che usa la posizione del ricevitore: «Measure», «To GPS» +
    «Here» o «Vertex», «Offset» (per la stazione) e «Store» nel picchettamento. Se il ricevitore
    non manda l'età delle correzioni il campo resta vuoto; se non manda il PDOP vale l'HDOP;
  - **una sorgente sola**: finché si lavora col ricevitore esterno il GPS del telefono non lo
    sostituisce, nemmeno se il ricevitore tace o il collegamento cade. Prima va scollegato a mano;
- **localizzazione**: ogni posizione confrontata coi punti del progetto (salvataggio, picchettamento,
  punto sulla mappa) passa da `localizeMeasured`. Con i punti noti quasi in fila (più stretti di un
  quinto della lunghezza) la quota si corregge solo lungo la fila, e l'app lo dice;
- **controllo giornaliero**: ripetizione di punti noti, scarto registrato nel progetto;
- **antenna**: altezza palina + offset del centro di fase (fatto: le quote del ricevitore sono
  portate a terra, campo `gnss_ant`; il profilo per modello di antenna è ancora da fare).
  L'offset parte da 0: va scritto a mano nelle impostazioni del ricevitore. Per GeoMax Zenith10/20
  un lavoro di X-PAD riporta L1 78,1 mm e L2 82,1 mm sopra l'ARP (dicembre 2026); se il ricevitore
  dà la quota del centro di fase, lasciarlo a 0 sposta le quote di circa 8 cm. Da verificare su un
  punto noto prima di usarlo.

## 4. Ricognizione e frammenti: il "punto in un tocco"

Flusso pensato per la ricognizione di superficie: ricevitore sulla palina, telefono sulla palina
o in mano.
1. si appoggia la palina sul frammento, un tocco: punto salvato se rispetta le regole del layer
   (decimetro), con campi automatici (data, rilevatore, qualità GNSS, numero progressivo);
2. foto del frammento e del sacchetto, scheda breve (classe da lista, n° sacchetto);
3. tutto offline, sincronizzato a fine giornata.

## 5. Foto georeferenziate RTK per la fotogrammetria

Obiettivo: foto che Metashape, Pix4D, RealityCapture e OpenDroneMap usano come riferimento della
camera, con la loro accuratezza.

- **Cosa si scrive nella foto**: EXIF GPS (lat, lon, quota, ora) + XMP con l'accuratezza della
  posizione (come fanno i droni), più il **datum dichiarato**.
- **File di riferimento accanto**, perché ogni programma legge cose diverse: CSV per Metashape
  (`etichetta, lon, lat, h, σx, σy, σz`) e `geo.txt` per OpenDroneMap.
- **Due livelli di precisione**:
  - *foto del telefono*: posizione RTK al momento dello scatto, a palina ferma. Errori in gioco:
    distanza antenna–camera (palina verticale con livella, offset noto), sincronia degli orologi
    (il telefono è sincronizzato via rete: decine di ms, trascurabili da fermi). Livello decimetro.
  - *camera dedicata*: il contatto del flash (slitta) collegato all'**ingresso eventi** del ricevitore
    u-blox (timemark): l'istante dello scatto è registrato sul tempo GNSS con precisione al
    microsecondo; la posizione si interpola sulla traiettoria RTK o, meglio, PPK (RTKLIB). Livello
    centimetro, anche in movimento.
- **Quote**: dichiarare se ellissoidiche o ortometriche (EXIF le intende sul livello del mare: lo
  scriviamo esplicitamente nel file di riferimento).

## 6. Ricevitore GNSS artigianale u-blox (repository hardware aperto)

Progetto a sé (per esempio `retrofield-gnss-hw`), collegato a RETROFIELD solo tramite il protocollo
NMEA/RTCM, così l'app resta compatibile con qualsiasi ricevitore.

- **Modulo**: u-blox ZED-F9P (doppia frequenza L1/L2, RTK centimetrico, molto documentato). *Da
  valutare* il più recente a tre frequenze (L1/L2/L5) per costo e disponibilità.
- **Antenna**: multibanda geodetica o di buona qualità; il centro di fase va calibrato o preso da
  un modello noto.
- **Collegamento**: ESP32 come ponte **BLE** verso l'iPhone (NMEA in uscita, RTCM in ingresso;
  le correzioni sono pochi kB/s) e Bluetooth classico per Android.
- **Uscite di tempo**: **PPS** (per sincronizzare un Livox o una camera) e **ingresso eventi**
  (timemark degli scatti, §5).
- **Registrazione grezza** (UBX RAWX/SFRBX) su scheda: post-elaborazione PPK con RTKLIB, utile per la
  ricerca e quando la rete RTK non c'è.
- **Repository**: schemi e circuito (KiCad), firmware dell'ESP32, profilo dell'antenna, procedure di
  collaudo (confronto con il Zenith 20 e i Leica su punti noti).

## 7. LiDAR Livox e SLAM

Il Livox comunica via Ethernet (UDP) e chiede 12 V, la SLAM chiede calcolo: non sta nel telefono.
Impostazione:
- **scatola sensore**: Livox (con il suo IMU), ricevitore GNSS con PPS, piccolo computer (ROS 2);
- **tutto sul tempo GNSS** (PPS + GPRMC al Livox): senza, la georeferenziazione GNSS non regge;
- **profilo sensore con versioni**: bracci di leva antenna–IMU–LiDAR, boresight, calibrazioni;
- **in campo**: RETROFIELD avvia e ferma, mostra stato (SLAM, RTK, batteria) e traiettoria;
  **elaborazione dopo, sul computer** (scelta più probabile per ora);
- **georeferenziazione**: SLAM aiutata dal GNSS all'aperto, oppure punti di appoggio (GCP) con
  trasformazione rigida ai minimi quadrati (Helmert a 6/7 parametri), oppure entrambi;
- **accuratezza onesta**: checkpoint indipendenti non usati nel calcolo; resoconto con RMSE X/Y/Z
  sui checkpoint (accuratezza) e residui GCP, rumore, confronto tra passate (precisione).

Le nuvole stanno fuori dal `.rgis` (LAZ/COPC in `files/`, sync solo in Wi-Fi); nel progetto un
layer **Scansioni** con impronta e metadati (sensore, datum ed epoca, metodo, RMSE, file). Stessa
struttura per le scansioni LiDAR dell'iPhone. *Da verificare* se RustGIS apre direttamente LAS/COPC.

## 8. Librerie da scrivere

| crate | cosa |
|---|---|
| `retrofield-geodesy` | **fatto**: sistemi di riferimento, epoche ITRF↔ETRF2000 (formule EUREF), geoide EGM2008. L'Helmert ai minimi quadrati con residui è nell'app (`apps/retrofield/src/topo.ts`, localizzazione), non ancora nella libreria Rust |
| `retrofield-gnss` | **fatto** (ottobre–novembre 2026): NMEA (GGA, GST, GSA, RMC), epoche, regole di qualità, medie, NTRIP/RTCM, simulatore, comandi `retrofield gnss`, `gnss-sim`, `ntrip` |
| `retrofield-photo` | EXIF/XMP con posizione e accuratezza, file di riferimento per Metashape e ODM |
| `retrofield-scan` | traiettorie, LAS/LAZ, georeferenziazione e resoconto di accuratezza |

Ognuna con test su valori noti (punti con coordinate certificate, esempi delle specifiche).

## 9. Ordine di lavoro proposto

1. ~~`retrofield-geodesy` + sistema di riferimento del progetto in app~~ fatto, con
   l'esportazione CSV;
2. GNSS via NMEA/NTRIP con campi di qualità e regole per layer: libreria, ponte BLE
   (`hardware/esp32-bridge`), client NTRIP sul telefono e uso nell'app fatti (provati con un
   ricevitore simulato); mancano la prova su scheda con lo Zenith 20 e con un caster vero;
3. foto georeferenziate e file per la fotogrammetria;
4. ricevitore artigianale u-blox (repository a parte, in parallelo quando c'è l'hardware);
5. LiDAR Livox e SLAM, quando sarà scelto il sensore.

Domande aperte: modello dei Leica del laboratorio e loro Bluetooth; Bluetooth del Zenith 20 (classico o BLE);
quale Livox; soglie di accettazione definitive per i vostri rilievi.

## 10. Bussola e inclinometro del telefono (geologia)

Il clinometro dell'app (scheda delle misure strutturali → «Measure dip with the phone»,
novembre 2026) usa i sensori di orientamento del telefono (W3C `DeviceOrientationEvent`): su
Android l'evento «assoluto» riferito al nord, su iPhone l'angolo relativo allineato al nord con
`webkitCompassHeading`. Il telefono si appoggia sul piano (dorso o schermo); l'app fa la media
delle ultime letture e dice quando è stabile.

Limiti da tenere presenti (*ipotesi da verificare sul campo*, non ancora misurati):
- il nord è **magnetico**: la declinazione si scrive a mano (in Italia circa +3°/+5° verso est,
  da controllare per la zona e l'anno); calcolarla col modello WMM è da fare;
- vicino a metallo (martello, palina, auto, rocce magnetiche) la bussola sbaglia; prima di
  misurare conviene calibrarla (movimento a otto);
- su iPhone, con il telefono molto inclinato, `webkitCompassHeading` può essere poco affidabile:
  se le prove lo confermano si passa alla lettura nativa (CoreMotion, nord vero);
- la precisione attesa è quella di una bussola da geologo economica, non di uno strumento
  di riferimento: per lavori pubblicati va confrontata con una bussola Brunton o Freiberg.

La stessa bussola serve a «Offset» e alla direzione scritta nelle foto (`ui/compass.ts`):

- Android dà due eventi: solo quello «absolute» è riferito al nord, l'altro parte da una direzione
  qualsiasi e non si usa. L'iPhone chiede un permesso, dentro un tocco;
- la direzione è quella della fotocamera sul retro; col telefono piatto, quella del lato alto;
- in **Offset** la lettura è magnetica e le coordinate seguono il nord della carta: l'app aggiunge la
  declinazione impostata (la stessa del clinometro; **di partenza è 0**, in Italia va messa) e toglie la
  convergenza dei meridiani. Restano i circa 5° della bussola: 44 cm a 5 m. Per misurare si usa un
  azimut letto con uno strumento, o due distanze da punti noti;
- nelle **foto** si scrive la direzione magnetica, dichiarata come tale (`GPSImgDirectionRef = M`).
  Fotocamera, focale, fuso orario e orientamento sono quelli del file originale. Una foto presa dalla
  galleria tiene la sua data e la sua direzione, non quelle del momento in cui la si allega.
