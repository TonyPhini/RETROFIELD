# CSV di scambio dei punti misurati

Un file di punti con la qualità di ogni misura, per passare un rilievo da un programma all'altro
senza perdere precisione, soluzione, ora e base. RETROFIELD lo scrive da **Points CSV with quality**
(elenco dei progetti) e lo legge da **Import points**; le verifiche sono in
`apps/retrofield/scripts/check-pointquality.ts`.

Versione del 23 dicembre 2026. Serve anche allo scambio con openrustgnss, che legge i lavori X-PAD.

## Regole

- UTF-8, una riga di intestazione, una riga per punto, separatore virgola, punto decimale. In lettura
  vanno bene anche punto e virgola o tabulazione, con la virgola decimale.
- Le colonne si riconoscono dal nome, in qualsiasi ordine, maiuscole o minuscole. Servono solo
  `easting` e `northing`; una colonna sconosciuta si ignora.
- Un testo con virgole o virgolette va tra virgolette, con le virgolette interne raddoppiate (RFC 4180).
  Niente a capo dentro un campo: diventa uno spazio. Una riga che comincia con `#` o `//` è un
  commento: un punto chiamato `#1` va scritto `"#1"`, come fa RETROFIELD.
- BOM e fine riga (LF o CRLF) non contano; RETROFIELD scrive senza BOM, con CRLF. Le colonne che mancano
  in fondo a una riga valgono vuote.
- Un valore che non si conosce si lascia **vuoto**, mai 0.
- Le precisioni sono a **1 σ**. Un programma che le dà al 95 % deve prima ridurle.
- Tutte le quote sono **del punto a terra**, già tolte palina e centro di fase.
- `elevation` è una quota sul mare calcolata con un geoide. Uno scostamento verticale fisso, uguale su
  tutti i punti, non è un geoide: la colonna si lascia vuota e lo si dice a chi esporta.
- `epsg` è il sistema **dichiarato** dal lavoro. Un programma non lo cambia da solo, ma può lasciarlo
  scegliere: con le correzioni di una rete italiana le coordinate sono ETRF2000 (7791, 7792, 7793)
  anche se il lavoro dice WGS84. RETROFIELD tratta i due datum come uguali (fra 32633 e 7792 cambia
  0,1 mm): per un rilievo di rete è giusto, ma coordinate in WGS84 vero, per esempio da un PPP,
  oggi in Italia restano spostate di circa 1 m in pianta.

## Colonne

| Colonna | Unità | Significato |
|---|---|---|
| `name` | | Nome del punto |
| `easting`, `northing` | m | Coordinate nel sistema di `epsg` |
| `elevation` | m | Quota **sul livello del mare** (geoide). Se si ha solo l'ellissoidica, lasciarla vuota |
| `code` | | Codice, con numero di linea e comando: `MU1`, `MU1 B` |
| `description` | | Testo libero |
| `gnss_sol` | | `fix`, `float`, `dgps`, `single`, `other`; RETROFIELD scrive anche `phone`, `offset` ed `external` (ricevitore esterno visto attraverso il telefono: fix o float non noto) |
| `gnss_sh` | m | σ in pianta, √(σE² + σN²) |
| `gnss_sv` | m | σ in quota |
| `gnss_sat` | | Satelliti usati |
| `gnss_pdop` | | PDOP |
| `gnss_ep` | | Epoche mediate |
| `gnss_spr` | m | Dispersione in pianta delle epoche intorno alla media (scarto quadratico medio) |
| `gnss_age` | s | Età delle correzioni, la peggiore fra le epoche |
| `gnss_ant` | | Altezza dell'antenna, testo: `pole 2.000 m + APC 0.078 m` |
| `gnss_corr` | | Origine delle correzioni, testo libero: RETROFIELD scrive `caster/mountpoint` |
| `h_ell` | m | Quota ellissoidica, nel datum delle correzioni. La localizzazione non la cambia |
| `time_utc` | | Ora UTC dell'ultima epoca, ISO 8601 con la `Z`: `2026-12-23T14:03:05.2Z` |
| `base` | | Nome o numero della base |
| `cov_ee`, `cov_en`, `cov_eu`, `cov_nn`, `cov_nu`, `cov_uu` | m² | Covarianza, assi est, nord (geografico) e alto nel punto |
| `epsg` | | Codice EPSG metrico, lo stesso su tutte le righe |

L'ora è **UTC, non GPS**: oggi l'ora GPS è avanti di 18 s. Un programma che non sa quale delle due
ha letto lascia la colonna vuota.

## Cosa fa RETROFIELD quando legge

- Se c'è almeno una colonna di qualità propone **Survey points**: i punti entrano nel rilievo con la
  loro qualità, nel sistema del progetto. I campi che mancano al layer si aggiungono. Come rilevatore
  resta il nome del file, così le linee automatiche non si uniscono a quelle misurate da altri.
- Un punto già misurato non si sovrascrive: se il nome c'è già, si salta o si importa come `nome_2`.
- Il sistema si prende da `epsg`, senza chiederlo. Con sistemi diversi nello stesso file non importa, e
  vale anche se `epsg` manca solo in alcune righe. Se è vuoto in tutte, l'app chiede il sistema.
- Una riga che comincia con `#` o `//` ma ha est e nord al loro posto non si importa, e l'app lo dice.
- Una soluzione (`gnss_sol`) che non conosce resta com'è, in minuscolo. Le regole di qualità non si
  riapplicano.
- La stazione base si scrive solo nella colonna `base`: una riga a sé entrerebbe come punto misurato.
- Un valore impossibile (numero sbagliato, σ negativa, ora senza `Z`, covarianza non valida o di
  un'altra unità) **non si salva** e l'app dice quale. Il punto si importa lo stesso.
- Se `gnss_sh` o `gnss_sv` mancano ma c'è la covarianza, si ricavano da lì.
- Se `elevation` e `h_ell` sono uguali in tutti i punti, l'app avvisa che le quote sono ellissoidiche.
- Se i punti hanno solo la quota ellissoidica (`elevation` vuota, o uguale a `h_ell` in tutto il
  file), l'app chiede se calcolare quella sul mare: `h_ell` meno il geoide usato in quel posto (uno
  caricato, altrimenti EGM2008 sull'Italia), come per i punti misurati col ricevitore. `h_ell` resta
  salvata. Con «Keep the heights as in the file», o dove nessun geoide copre il punto, la quota resta
  com'è: se è vuota, superfici e volumi non usano il punto. Vale per Survey points e Design points,
  non per i punti d'appoggio, le cui quote note non si toccano.
- `gnss_sh` e `gnss_sv` restano quelle del file anche se la covarianza ne darebbe altre: nei lavori
  X-PAD il rapporto va da 0,4 a 4,2. La covarianza si scarta solo se la σ in pianta è diversa di oltre
  10 volte (di solito vuol dire che non è in m²).

## Limiti

- RETROFIELD legge messaggi NMEA, che non portano la covarianza: le colonne `cov_*` restano vuote per
  i punti misurati con l'app e si riempiono solo da un file.
- Le coordinate hanno tre decimali (1 mm).
- La quota calcolata dal geoide vale quanto il geoide e quanto `h_ell`: se il programma di partenza
  non ha tolto la palina, l'errore passa intero. Il nome del geoide si legge nella domanda e nel
  messaggio finale, ma non si salva nel punto.
- `h_ell`, `time_utc` e `base` si salvano solo nei progetti creati da questa versione in poi.
