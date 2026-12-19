# Banca dati della ricognizione

Il modello di progetto **Archaeological survey (GNA)** (`apps/retrofield/src/newproject.ts`), con i
vocabolari in `apps/retrofield/src/vocab.ts`. Interfaccia e nomi dei campi in inglese, **valori in
italiano**.

> Stato (ottobre 2026): fatto e provato nel browser; RustGIS 0.4 apre e risalva il modello senza
> perdite (layer, campi, liste di valori, layer nascosti). *Da verificare*: la corrispondenza campo
> per campo con il template GNA.

## Da dove vengono le scelte

Principi ripresi, senza copiare strutture né nomi:
- **pyArchInit**: tutto dipende dal sito; l'inventario dei materiali è una tabella a parte legata
  per numero; le foto in una tabella media; vocabolari controllati invece del testo libero.
- **Bradypus**: poche tabelle principali; i dati secondari come *appendici* di un record padre;
  la struttura configurabile (qui: i vocabolari in un solo file).
- **GNA** (Geoportale Nazionale per l'Archeologia, ICA): la catena MOPR (area del progetto) → RCG
  (campagna di ricognizione) → MOSI (siti), derivata dalle schede ICCD. Dal 2022 è la norma per
  la documentazione di archeologia preventiva: allinearsi ora evita di ricompilare i dati per una
  VIArch o una consegna alla Soprintendenza.

## Layer

| Layer | Geometria | Corrisponde a | Codice |
|---|---|---|---|
| Project area | poligono | MOPR | `2026-PR-001` |
| Survey units | poligono | RCG (unità di ricognizione) | `2026-UR-001` |
| Transects | linea | percorso del ricognitore | — |
| Sites | poligono | MOSI (unità topografica) | `2026-UT-001` |
| Bags | punto | raccolta / sacchetto | `2026-S-001` |
| Finds | punto | reperto diagnostico posizionato | `2026-R-001` |
| Lab inventory | punto (nascosto) | inventario dei materiali, compilato in laboratorio | `2026-INV-001` |
| Media | punto (nascosto) | foto, disegni, documenti legati a un record | `2026-M-001` |

**Inventario e media sono layer di punti, non tabelle senza geometria**: non è verificato che
RustGIS 0.4 apra le tabelle senza geometria, e così i dati restano mappabili. Si compilano da
elenco (Layers → Tables, o Add) senza mirino; la posizione è quella del sacchetto collegato.

## Collegamenti

Per codice, perché il formato `.rgis` non ha chiavi esterne:
- `survey_unit` → *Survey units*, `site` → *Sites*, `bag` → *Bags*;
- nella scheda si scelgono da elenco (i più recenti in alto);
- **dalla posizione**: un elemento che cade dentro una UR o una UT ne prende il codice da solo
  (anche quando si sposta la geometria);
- il sacchetto proposto è l'ultimo creato.

## Campi compilati dall'app

- `code`: anno, prefisso del layer, numero progressivo che riparte ogni anno;
- `date`, `surveyor`: data e nome di chi rileva;
- `easting`, `northing`: nel sistema del progetto; `elevation` dal GPS («To GPS»);
- `area_m2`: superficie del poligono (sistema del progetto se metrico);
- `year_from`, `year_to`: proposti dal periodo scelto (anni indicativi per l'Italia centrale
  tirrenica, in `vocab.ts`), correggibili.

## Vocabolari (`vocab.ts`)

Periodi con anni, uso del suolo, visibilità 0–5, luce, metodo di ricognizione, tipo di UT,
interpretazione, densità, affidabilità, metodo di raccolta, classi dei materiali, parte del
reperto, tipo di media. Si cambiano in un solo punto; i progetti già creati tengono le liste con
cui sono nati (sono salvate nel `.rgis`).

## Da fare

- Mappa dei campi verso il template GNA (geopackage) ed esportazione: verificare sul manuale ICA i
  nomi e i campi obbligatori di MOPR, RCG e MOSI.
- Scheda «madre» con le figlie: dalla UT vedere i suoi reperti e sacchetti.
- Archeologi stranieri: c'è il modello *Archaeological survey (international)* con valori in
  inglese (novembre 2026); manca l'adattamento del profilo Archaeology per loro (passo
  concordato dopo topografi e geologi).
