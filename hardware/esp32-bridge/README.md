# Ponte GNSS ESP32

Collega a RETROFIELD sull'iPhone un ricevitore GNSS che l'iPhone non vede da solo (Bluetooth
classico, come il **GeoMax Zenith 20**) o un modulo collegato via cavo (il ricevitore u-blox
artigianale, un ricevitore con porta seriale).

```
Ricevitore ──Bluetooth classico o cavo seriale──▶ ESP32 ──BLE──▶ iPhone (RETROFIELD)
           ◀──────────────── correzioni RTCM (dal client NTRIP del telefono) ──────────
```

> Stato (ottobre 2026): programma scritto e **compilato** (PlatformIO 6.2, espressif32 6.9.0:
> 37% della memoria programma, 12% della RAM), **non ancora provato** su una scheda.
> Lato app: collegamento BLE, lettura NMEA, regole e misura fatti e provati con un ricevitore
> simulato; l'app per iPhone compila con il Bluetooth.

## Cosa serve

- Una scheda **ESP32 originale** con Bluetooth classico, per esempio *ESP32-DevKitC* (modulo
  WROOM-32). **Non** vanno bene ESP32-S2, S3, C3, C6: non hanno il Bluetooth classico.
- Un cavo USB (dati, non solo ricarica) e una powerbank per il campo.
- Solo per il collegamento via cavo: un convertitore RS-232 ↔ 3,3 V (modulo MAX3232) e il cavo
  seriale del ricevitore. Con il Bluetooth non serve saldare niente.

## Caricare il programma (dal Mac)

Serve [PlatformIO](https://platformio.org) (`python3 -m pip install platformio`; la prima volta
scarica gli strumenti per ESP32, qualche centinaio di MB).

```bash
cd hardware/esp32-bridge
pio run -t upload
pio device monitor
```

Nel monitor compare `#READY RETROFIELD GNSS bridge`.

## Configurare il ricevitore

Dall'app: *Layers → GNSS receiver → Find the Bluetooth bridge*, poi *Bridge setup → Search
receivers*: accendi lo Zenith, toccalo nell'elenco con il suo PIN. Il ponte se lo ricorda.

Oppure dal monitor seriale, scrivendo i comandi:

```
#SCAN                 elenca i dispositivi Bluetooth vicini (#DEVICE,nome,indirizzo)
#PIN 0000             il PIN del ricevitore (sul manuale; spesso 0000 o 1234)
#NAME 00:11:22:33:44:55   l'indirizzo (o il nome) del ricevitore
#SOURCE uart          per il cavo seriale (UART2: RX GPIO16, TX GPIO17)
#BAUD 115200          velocità del cavo
#STATUS               stato: sorgente, ricevitore collegato, righe al secondo
```

## Nel ricevitore

- Uscita **NMEA** sulla porta Bluetooth (o seriale): GGA e **GST** (senza la GST l'app non conosce
  la precisione e la regola «detail» rifiuta le epoche), GSA, RMC; 1 Hz basta.
- Correzioni RTK: o dal modem del ricevitore (SIM e NTRIP impostati sul ricevitore), o dal
  telefono attraverso il ponte (client NTRIP in RETROFIELD: da fare).

## Protocollo BLE

Nordic UART Service (`6e400001-b5a3-f393-e0a9-e50e24dcca9e`):
- TX `…0003` (notifica): righe NMEA e righe di stato che iniziano con `#`;
- RX `…0002` (scrittura): correzioni RTCM, girate al ricevitore così come sono;
- CMD `…0004` (scrittura): i comandi qui sopra.

## Da verificare sulla prima scheda

- Che lo Zenith 20 accetti il collegamento seriale dal ponte e con quale PIN.
- Bluetooth classico e BLE insieme sull'ESP32: previsto dal chip, da provare la stabilità per
  una giornata intera.
- Consumo: con una powerbank da 5000 mAh dovrebbe durare ben più di una giornata.
