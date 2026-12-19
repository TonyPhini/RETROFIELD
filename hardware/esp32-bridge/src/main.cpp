// Ponte GNSS di RETROFIELD: dal ricevitore (Bluetooth classico o cavo seriale) all'iPhone (BLE).
//
// Ricevitore → ESP32: righe NMEA (Bluetooth classico SPP, come un palmare, oppure UART2 con un
//   convertitore RS-232 o direttamente da un modulo u-blox a 3,3 V).
// ESP32 → telefono: le stesse righe sulla caratteristica TX del servizio UART di Nordic (NUS),
//   più righe di stato che iniziano con «#».
// Telefono → ESP32: correzioni RTCM (byte grezzi) sulla caratteristica RX, girate al ricevitore;
//   comandi di testo sulla caratteristica CMD (o dal monitor seriale USB):
//     #SCAN               cerca i dispositivi Bluetooth classici vicini (#DEVICE,nome,indirizzo)
//     #NAME <nome|MAC>    il ricevitore a cui collegarsi (es. «Zenith20_1234» o 00:11:22:33:44:55)
//     #PIN <pin>          PIN del ricevitore (spesso 0000 o 1234)
//     #SOURCE bt|uart     da dove leggere
//     #BAUD <velocità>    velocità del cavo seriale (UART2: RX 16, TX 17)
//     #STATUS             stato del ponte
// Le impostazioni restano salvate nella memoria della scheda.

#include <Arduino.h>
#include <BLE2902.h>
#include <BLEDevice.h>
#include <BLEServer.h>
#include <BLEUtils.h>
#include <BluetoothSerial.h>
#include <Preferences.h>

#if !defined(CONFIG_BT_CLASSIC_ENABLED)
#error "Serve un ESP32 con Bluetooth classico (non S2, S3, C3)"
#endif

static const char *BRIDGE_NAME = "RETROFIELD GNSS";
// Nordic UART Service: lo stesso usato da molti ponti GNSS, così anche altre app lo capiscono.
static const char *SERVICE_UUID = "6e400001-b5a3-f393-e0a9-e50e24dcca9e";
static const char *RX_UUID = "6e400002-b5a3-f393-e0a9-e50e24dcca9e";  // telefono → ricevitore (RTCM)
static const char *TX_UUID = "6e400003-b5a3-f393-e0a9-e50e24dcca9e";  // ricevitore → telefono (NMEA)
static const char *CMD_UUID = "6e400004-b5a3-f393-e0a9-e50e24dcca9e"; // comandi di testo

static const int UART_RX = 16;
static const int UART_TX = 17;
static const size_t CHUNK = 180; // sta in una notifica anche con l'MTU di iOS (185)

BluetoothSerial SerialBT;
Preferences prefs;
BLECharacteristic *txChar = nullptr;
volatile bool phoneConnected = false;

String source = "bt";
String receiverName = "";
String receiverPin = "0000";
uint32_t uartBaud = 115200;

String line;
String pendingCommand;
unsigned long lastConnectTry = 0;
unsigned long lastStatus = 0;
unsigned long linesSinceStatus = 0;

Stream &receiver() {
  if (source == "uart") return Serial2;
  return SerialBT;
}

bool receiverConnected() { return source == "uart" ? true : SerialBT.connected(); }

// Al telefono (se collegato) e al monitor USB, a pezzi che stanno in una notifica BLE.
void sendToPhone(const String &text) {
  Serial.print(text);
  if (!phoneConnected || txChar == nullptr) return;
  for (size_t i = 0; i < text.length(); i += CHUNK) {
    String part = text.substring(i, min(text.length(), i + CHUNK));
    txChar->setValue((uint8_t *)part.c_str(), part.length());
    txChar->notify();
    delay(2);
  }
}

void status() {
  sendToPhone("#STATUS," + source + "," + (receiverConnected() ? "1" : "0") + "," + receiverName + "," +
              String(linesSinceStatus) + "\r\n");
  linesSinceStatus = 0;
}

bool isAddress(const String &s) { return s.length() == 17 && s.charAt(2) == ':'; }

void connectReceiver() {
  if (source != "bt" || receiverName.isEmpty() || SerialBT.connected()) return;
  if (millis() - lastConnectTry < 10000 && lastConnectTry != 0) return;
  lastConnectTry = millis();
  sendToPhone("#CONNECTING," + receiverName + "\r\n");
  SerialBT.setPin(receiverPin.c_str());
  bool ok = isAddress(receiverName) ? SerialBT.connect(BTAddress(receiverName.c_str())) : SerialBT.connect(receiverName);
  sendToPhone(ok ? "#CONNECTED," + receiverName + "\r\n" : "#NOT_FOUND," + receiverName + "\r\n");
}

void scan() {
  sendToPhone("#SCANNING\r\n");
  BTScanResults *results = SerialBT.discover(8000);
  if (results == nullptr) {
    sendToPhone("#SCAN_FAILED\r\n");
    return;
  }
  for (int i = 0; i < results->getCount(); i++) {
    BTAdvertisedDevice *d = results->getDevice(i);
    sendToPhone("#DEVICE," + String(d->getName().c_str()) + "," + String(d->getAddress().toString().c_str()) + "\r\n");
  }
  sendToPhone("#SCAN_DONE\r\n");
}

void applySource() {
  Serial2.end();
  if (source == "uart") Serial2.begin(uartBaud, SERIAL_8N1, UART_RX, UART_TX);
}

void command(String cmd) {
  cmd.trim();
  String arg = cmd.indexOf(' ') > 0 ? cmd.substring(cmd.indexOf(' ') + 1) : "";
  arg.trim();
  if (cmd.startsWith("#SCAN")) {
    scan();
  } else if (cmd.startsWith("#NAME ")) {
    receiverName = arg;
    prefs.putString("name", receiverName);
    SerialBT.disconnect();
    lastConnectTry = 0;
  } else if (cmd.startsWith("#PIN ")) {
    receiverPin = arg;
    prefs.putString("pin", receiverPin);
  } else if (cmd.startsWith("#SOURCE ")) {
    source = arg == "uart" ? "uart" : "bt";
    prefs.putString("source", source);
    applySource();
  } else if (cmd.startsWith("#BAUD ")) {
    uartBaud = arg.toInt() > 0 ? arg.toInt() : 115200;
    prefs.putUInt("baud", uartBaud);
    applySource();
  } else if (cmd.startsWith("#STATUS")) {
    // risponde sotto
  } else {
    sendToPhone("#UNKNOWN," + cmd + "\r\n");
    return;
  }
  status();
}

class ServerCallbacks : public BLEServerCallbacks {
  void onConnect(BLEServer *) override { phoneConnected = true; }
  void onDisconnect(BLEServer *server) override {
    phoneConnected = false;
    server->startAdvertising();
  }
};

// Correzioni RTCM dal telefono: byte grezzi, girati al ricevitore così come arrivano.
class RxCallbacks : public BLECharacteristicCallbacks {
  void onWrite(BLECharacteristic *c) override {
    std::string v = c->getValue();
    if (!v.empty() && receiverConnected()) receiver().write((const uint8_t *)v.data(), v.size());
  }
};

// I comandi si eseguono nel loop (la ricerca Bluetooth dura secondi).
class CmdCallbacks : public BLECharacteristicCallbacks {
  void onWrite(BLECharacteristic *c) override { pendingCommand = String(c->getValue().c_str()); }
};

void setup() {
  Serial.begin(115200);
  prefs.begin("bridge", false);
  source = prefs.getString("source", "bt");
  receiverName = prefs.getString("name", "");
  receiverPin = prefs.getString("pin", "0000");
  uartBaud = prefs.getUInt("baud", 115200);

  SerialBT.begin("RETROFIELD-Bridge", true); // master: è il ponte a collegarsi al ricevitore
  applySource();

  BLEDevice::init(BRIDGE_NAME);
  BLEDevice::setMTU(247);
  BLEServer *server = BLEDevice::createServer();
  server->setCallbacks(new ServerCallbacks());
  BLEService *service = server->createService(SERVICE_UUID);
  txChar = service->createCharacteristic(TX_UUID, BLECharacteristic::PROPERTY_NOTIFY);
  txChar->addDescriptor(new BLE2902());
  BLECharacteristic *rx = service->createCharacteristic(
      RX_UUID, BLECharacteristic::PROPERTY_WRITE | BLECharacteristic::PROPERTY_WRITE_NR);
  rx->setCallbacks(new RxCallbacks());
  BLECharacteristic *cmd = service->createCharacteristic(CMD_UUID, BLECharacteristic::PROPERTY_WRITE);
  cmd->setCallbacks(new CmdCallbacks());
  service->start();
  BLEAdvertising *adv = BLEDevice::getAdvertising();
  adv->addServiceUUID(SERVICE_UUID);
  adv->setScanResponse(true);
  BLEDevice::startAdvertising();

  Serial.println("#READY RETROFIELD GNSS bridge");
  if (receiverName.isEmpty() && source == "bt") Serial.println("#HINT send #SCAN, then #NAME <name> and #PIN <pin>");
}

void loop() {
  connectReceiver();

  Stream &rx = receiver();
  while (rx.available()) {
    char c = (char)rx.read();
    if (c == '\r') continue;
    line += c;
    if (c == '\n' || line.length() > 200) {
      if (line.startsWith("$")) {
        line.trim();
        sendToPhone(line + "\r\n");
        linesSinceStatus++;
      }
      line = "";
    }
  }

  // Comandi anche dal monitor seriale USB, per la prima configurazione dal computer.
  static String usb;
  while (Serial.available()) {
    char c = (char)Serial.read();
    if (c == '\n' || c == '\r') {
      if (usb.length()) command(usb);
      usb = "";
    } else {
      usb += c;
    }
  }
  if (pendingCommand.length()) {
    String cmd = pendingCommand;
    pendingCommand = "";
    command(cmd);
  }

  if (millis() - lastStatus > 5000) {
    lastStatus = millis();
    status();
  }
  delay(5);
}
