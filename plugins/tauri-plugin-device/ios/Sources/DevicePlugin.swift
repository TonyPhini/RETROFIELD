// Funzioni native iOS di RETROFIELD: Keychain, foglio di condivisione, screenshot, Mail,
// feedback aptico, tasti del volume per misurare, posizioni dei ricevitori GNSS certificati Apple
// e registro errori gravi Swift.

import AVFoundation
import CoreLocation
import MediaPlayer
import MessageUI
import Security
import Tauri
import UIKit
import WebKit

private struct DeviceError: LocalizedError {
  let message: String
  init(_ message: String) { self.message = message }
  var errorDescription: String? { message }
}

class ShareArgs: Decodable {
  let paths: [String]
}

class HapticArgs: Decodable {
  let kind: String
}

class ScreenshotArgs: Decodable {
  let path: String
}

class MailArgs: Decodable {
  let to: [String]
  let subject: String
  let body: String
  let paths: [String]
}

class VolumeKeysArgs: Decodable {
  let enabled: Bool
}

class SecretArgs: Decodable {
  let key: String
  let value: String?
}

struct VolumeEvent: Encodable {
  let direction: String
}

/// Delegato del modulo di Mail: tenuto in vita finché il modulo è aperto.
class MailDelegate: NSObject, MFMailComposeViewControllerDelegate {
  static var current: MailDelegate?
  let done: (MFMailComposeResult) -> Void

  init(done: @escaping (MFMailComposeResult) -> Void) {
    self.done = done
  }

  func mailComposeController(
    _ controller: MFMailComposeViewController,
    didFinishWith result: MFMailComposeResult,
    error: Error?
  ) {
    controller.dismiss(animated: true)
    done(result)
    MailDelegate.current = nil
  }
}

/// Tasti del volume come pulsante di misura. iOS non dà i tasti alle app: si osserva il volume
/// di uscita e lo si rimette subito a metà (con un MPVolumeView fuori schermo, che nasconde
/// anche l'indicatore del volume). Allo stop si torna al volume di prima.
final class VolumeKeys: NSObject {
  static let shared = VolumeKeys()
  var onPress: ((String) -> Void)?
  private var observation: NSKeyValueObservation?
  private var volumeView: MPVolumeView?
  private var base: Float = 0.5
  private var original: Float?
  private var resetting = false

  private var slider: UISlider? { volumeView?.subviews.compactMap { $0 as? UISlider }.first }

  func start() {
    guard observation == nil else { return }
    let session = AVAudioSession.sharedInstance()
    try? session.setCategory(.ambient, options: [.mixWithOthers])
    try? session.setActive(true)
    let v = MPVolumeView(frame: CGRect(x: -1000, y: -1000, width: 10, height: 10))
    v.alpha = 0.01
    v.isUserInteractionEnabled = false
    keyWindow()?.addSubview(v)
    volumeView = v
    original = session.outputVolume
    base = min(max(session.outputVolume, 0.2), 0.8)
    if base != session.outputVolume {
      DispatchQueue.main.asyncAfter(deadline: .now() + 0.2) { self.setVolume(self.base) }
    }
    observation = session.observe(\.outputVolume, options: [.new]) { [weak self] _, change in
      guard let self = self, let value = change.newValue else { return }
      DispatchQueue.main.async {
        if self.resetting || abs(value - self.base) < 0.001 { return }
        self.onPress?(value > self.base ? "up" : "down")
        self.setVolume(self.base)
      }
    }
  }

  func stop() {
    guard observation != nil else { return }
    observation?.invalidate()
    observation = nil
    if let o = original { setVolume(o) }
    let view = volumeView
    volumeView = nil
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.4) {
      view?.removeFromSuperview()
      try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }
  }

  private func setVolume(_ v: Float) {
    guard let s = slider else { return }
    resetting = true
    s.value = v
    s.sendActions(for: .valueChanged)
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) { self.resetting = false }
  }
}

/// Una posizione data da un accessorio, con quello che la pagina web non vede.
struct AccessoryPosition: Encodable {
  let lat: Double
  let lon: Double
  let accuracy: Double
  let altitude: Double?
  let altitudeAccuracy: Double?
  let ellipsoidal: Double?
  /// Millisecondi dal 1970, come nella pagina web.
  let timestamp: Double
}

/// Ricevitori GNSS certificati Apple (MFi: Bad Elf, Emlid Reach RX). iOS li mette al posto del GPS
/// interno e nella pagina web non si distinguono; qui si mandano solo le posizioni che iOS dice
/// arrivate da un accessorio. Quelle del telefono restano alla pagina.
final class AccessoryLocation: NSObject, CLLocationManagerDelegate {
  static let shared = AccessoryLocation()
  var onPosition: ((AccessoryPosition) -> Void)?
  private var manager: CLLocationManager?

  func start() {
    guard manager == nil else { return }
    let m = CLLocationManager()
    m.delegate = self
    m.desiredAccuracy = kCLLocationAccuracyBest
    m.distanceFilter = kCLDistanceFilterNone
    m.pausesLocationUpdatesAutomatically = false
    manager = m
    m.startUpdatingLocation()
  }

  /// Nel simulatore non ci sono accessori: avviando l'app con `SIMCTL_CHILD_RETROFIELD_ACCESSORY=1
  /// xcrun simctl launch …` valgono come tali le posizioni simulate.
  private static func fromAccessory(_ l: CLLocation) -> Bool {
    #if targetEnvironment(simulator)
      if ProcessInfo.processInfo.environment["RETROFIELD_ACCESSORY"] != nil { return true }
    #endif
    return l.sourceInformation?.isProducedByAccessory == true
  }

  func locationManager(_ manager: CLLocationManager, didUpdateLocations locations: [CLLocation]) {
    for l in locations where Self.fromAccessory(l) && l.horizontalAccuracy > 0 {
      let vertical = l.verticalAccuracy > 0
      onPosition?(
        AccessoryPosition(
          lat: l.coordinate.latitude,
          lon: l.coordinate.longitude,
          accuracy: l.horizontalAccuracy,
          altitude: vertical ? l.altitude : nil,
          altitudeAccuracy: vertical ? l.verticalAccuracy : nil,
          ellipsoidal: vertical ? l.ellipsoidalAltitude : nil,
          timestamp: (l.timestamp.timeIntervalSince1970 * 1000).rounded()
        )
      )
    }
  }

  /// Errori passeggeri (nessuna posizione): la pagina ha già i suoi avvisi.
  func locationManager(_ manager: CLLocationManager, didFailWithError error: Error) {}
}

func keyWindow() -> UIWindow? {
  UIApplication.shared.connectedScenes
    .compactMap { $0 as? UIWindowScene }
    .flatMap { $0.windows }
    .first { $0.isKeyWindow }
}

func topViewController() -> UIViewController? {
  var top = keyWindow()?.rootViewController
  while let presented = top?.presentedViewController { top = presented }
  return top
}

/// Credenziali nel Keychain: solo su questo iPhone, leggibili dopo il primo sblocco.
enum Keychain {
  static let service = "io.github.tonyphini.retrofield"

  private static func base(_ key: String) -> [String: Any] {
    [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: service,
      kSecAttrAccount as String: key,
    ]
  }

  static func get(_ key: String) -> String? {
    var q = base(key)
    q[kSecReturnData as String] = true
    q[kSecMatchLimit as String] = kSecMatchLimitOne
    var out: AnyObject?
    guard SecItemCopyMatching(q as CFDictionary, &out) == errSecSuccess, let data = out as? Data else { return nil }
    return String(data: data, encoding: .utf8)
  }

  static func set(_ key: String, _ value: String) -> OSStatus {
    SecItemDelete(base(key) as CFDictionary)
    var q = base(key)
    q[kSecValueData as String] = Data(value.utf8)
    q[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
    return SecItemAdd(q as CFDictionary, nil)
  }

  static func delete(_ key: String) {
    SecItemDelete(base(key) as CFDictionary)
  }
}

/// Registro degli errori gravi del codice Swift: un file in Library/Logs letto all'avvio successivo.
enum NativeLog {
  static var url: URL {
    let dir = FileManager.default.urls(for: .libraryDirectory, in: .userDomainMask)[0]
      .appendingPathComponent("Logs", isDirectory: true)
    try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    return dir.appendingPathComponent("swift-native.log")
  }

  static func append(_ text: String) {
    let line = "[\(ISO8601DateFormatter().string(from: Date()))] \(text)\n"
    guard let data = line.data(using: .utf8) else { return }
    if let h = try? FileHandle(forWritingTo: url) {
      h.seekToEndOfFile()
      h.write(data)
      try? h.close()
    } else {
      try? data.write(to: url)
    }
  }

  static func takeAll() -> String {
    let text = (try? String(contentsOf: url, encoding: .utf8)) ?? ""
    if let h = try? FileHandle(forWritingTo: url) {
      h.truncateFile(atOffset: 0)
      try? h.close()
    }
    return text
  }

  private static var installed = false

  static func install() {
    guard !installed else { return }
    installed = true
    nativeLogFD = open(url.path, O_WRONLY | O_CREAT | O_APPEND, 0o644)
    NSSetUncaughtExceptionHandler { e in
      NativeLog.append("Uncaught exception \(e.name.rawValue): \(e.reason ?? "")\n\(e.callStackSymbols.prefix(12).joined(separator: "\n"))")
    }
    for s in [SIGABRT, SIGSEGV, SIGBUS, SIGILL, SIGTRAP, SIGFPE] {
      signal(s) { sig in
        if nativeLogFD >= 0 {
          var buf: (UInt8, UInt8, UInt8, UInt8) = (0, 0, 0, 0)
          let n = Int(sig)
          withUnsafeMutableBytes(of: &buf) { b in
            b[0] = UInt8(48 + (n / 10) % 10)
            b[1] = UInt8(48 + n % 10)
            b[2] = 10
            _ = write(nativeLogFD, "Fatal signal in Swift code (crash), signal ", 43)
            _ = write(nativeLogFD, b.baseAddress, 3)
          }
        }
        signal(sig, SIG_DFL)
        raise(sig)
      }
    }
  }
}

nonisolated(unsafe) var nativeLogFD: Int32 = -1

class DevicePlugin: Plugin {
  @objc public override func load(webview: WKWebView) {
    NativeLog.install()
  }

  @objc public func nativeLog(_ invoke: Invoke) throws {
    let text = NativeLog.takeAll()
    invoke.resolve(["text": text.isEmpty ? nil : text])
  }

  @objc public func volumeKeys(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(VolumeKeysArgs.self)
    DispatchQueue.main.async {
      if args.enabled {
        VolumeKeys.shared.onPress = { [weak self] dir in try? self?.trigger("volume", data: VolumeEvent(direction: dir)) }
        VolumeKeys.shared.start()
      } else {
        VolumeKeys.shared.stop()
      }
      invoke.resolve()
    }
  }

  @objc public func accessoryWatch(_ invoke: Invoke) throws {
    DispatchQueue.main.async {
      AccessoryLocation.shared.onPosition = { [weak self] p in try? self?.trigger("accessory-position", data: p) }
      AccessoryLocation.shared.start()
      invoke.resolve()
    }
  }

  @objc public func secretGet(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(SecretArgs.self)
    invoke.resolve(["value": Keychain.get(args.key)])
  }

  @objc public func secretSet(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(SecretArgs.self)
    let status = Keychain.set(args.key, args.value ?? "")
    if status == errSecSuccess { invoke.resolve() } else { invoke.reject("Keychain error \(status)") }
  }

  @objc public func secretDelete(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(SecretArgs.self)
    Keychain.delete(args.key)
    invoke.resolve()
  }

  @objc public func share(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(ShareArgs.self)
    let urls = args.paths.map { URL(fileURLWithPath: $0) }
    DispatchQueue.main.async {
      guard let presenter = topViewController() else {
        invoke.reject("Cannot open the share sheet")
        return
      }
      let vc = UIActivityViewController(activityItems: urls, applicationActivities: nil)
      if let pop = vc.popoverPresentationController {
        pop.sourceView = presenter.view
        pop.sourceRect = CGRect(x: presenter.view.bounds.midX, y: presenter.view.bounds.maxY - 60, width: 1, height: 1)
      }
      vc.completionWithItemsHandler = { _, completed, _, error in
        if let error = error {
          invoke.reject(error.localizedDescription)
        } else {
          invoke.resolve(["completed": completed])
        }
      }
      presenter.present(vc, animated: true)
    }
  }

  @objc public func screenshot(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(ScreenshotArgs.self)
    DispatchQueue.main.async {
      guard let window = keyWindow() else {
        invoke.reject("No window to capture")
        return
      }
      let image = UIGraphicsImageRenderer(bounds: window.bounds).image { _ in
        window.drawHierarchy(in: window.bounds, afterScreenUpdates: true)
      }
      do {
        guard let data = image.pngData() else { throw DeviceError("Cannot encode the screenshot") }
        try data.write(to: URL(fileURLWithPath: args.path), options: .atomic)
        invoke.resolve(["path": args.path])
      } catch {
        invoke.reject(error.localizedDescription)
      }
    }
  }

  @objc public func mail(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(MailArgs.self)
    DispatchQueue.main.async {
      guard MFMailComposeViewController.canSendMail(), let presenter = topViewController() else {
        invoke.resolve(["result": "unavailable"])
        return
      }
      let vc = MFMailComposeViewController()
      vc.setToRecipients(args.to)
      vc.setSubject(args.subject)
      vc.setMessageBody(args.body, isHTML: false)
      for path in args.paths {
        let url = URL(fileURLWithPath: path)
        guard let data = try? Data(contentsOf: url) else { continue }
        let mime = url.pathExtension.lowercased() == "png" ? "image/png" : url.pathExtension.lowercased() == "jpg" ? "image/jpeg" : "text/plain"
        vc.addAttachmentData(data, mimeType: mime, fileName: url.lastPathComponent)
      }
      let delegate = MailDelegate { result in
        switch result {
        case .sent: invoke.resolve(["result": "sent"])
        case .saved: invoke.resolve(["result": "saved"])
        case .failed: invoke.reject("The mail could not be sent")
        default: invoke.resolve(["result": "cancelled"])
        }
      }
      vc.mailComposeDelegate = delegate
      MailDelegate.current = delegate
      presenter.present(vc, animated: true)
    }
  }

  @objc public func haptic(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(HapticArgs.self)
    DispatchQueue.main.async {
      switch args.kind {
      case "success": UINotificationFeedbackGenerator().notificationOccurred(.success)
      case "warning": UINotificationFeedbackGenerator().notificationOccurred(.warning)
      default: UIImpactFeedbackGenerator(style: .light).impactOccurred()
      }
      invoke.resolve()
    }
  }
}

@_cdecl("init_plugin_device")
public func initPlugin() -> Plugin {
  return DevicePlugin()
}
