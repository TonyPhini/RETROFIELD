// Funzioni native Android di RETROFIELD: archivio sicuro nel Keystore AES-GCM,
// condivisione dei file esportati via FileProvider, screenshot, mail, aptica,
// tasti del volume per misurare e registro errori Kotlin.

package io.github.tonyphini.device

import android.app.Activity
import android.content.ClipData
import android.content.Intent
import android.graphics.Bitmap
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.view.HapticFeedbackConstants
import android.view.PixelCopy
import android.webkit.MimeTypeMap
import androidx.core.content.FileProvider
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.Permission
import app.tauri.annotation.PermissionCallback
import app.tauri.annotation.TauriPlugin
import app.tauri.PermissionState
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import java.io.File
import java.io.FileOutputStream

@InvokeArg
class ShareArgs {
    var paths: Array<String> = arrayOf()
}

@InvokeArg
class HapticArgs {
    var kind: String = "light"
}

@InvokeArg
class ScreenshotArgs {
    var path: String = ""
}

@InvokeArg
class MailArgs {
    var to: Array<String> = arrayOf()
    var subject: String = ""
    var body: String = ""
    var paths: Array<String> = arrayOf()
}

@InvokeArg
class VolumeKeysArgs {
    var enabled: Boolean = false
}

@InvokeArg
class SecretArgs {
    var key: String = ""
    var value: String? = null
}

@InvokeArg
class SppConnectArgs {
    var address: String = ""
}

@InvokeArg
class SppWriteArgs {
    var dataB64: String = ""
}

/// Credenziali cifrate con una chiave AES del Keystore di Android (non esce dal telefono);
/// nelle preferenze dell'app resta solo il testo cifrato.
object Secrets {
    private const val ALIAS = "retrofield-secrets"
    private const val PREFS = "retrofield_secrets"

    private fun key(): javax.crypto.SecretKey {
        val ks = java.security.KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        (ks.getEntry(ALIAS, null) as? java.security.KeyStore.SecretKeyEntry)?.let { return it.secretKey }
        val gen = javax.crypto.KeyGenerator.getInstance(android.security.keystore.KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
        gen.init(
            android.security.keystore.KeyGenParameterSpec.Builder(
                ALIAS,
                android.security.keystore.KeyProperties.PURPOSE_ENCRYPT or android.security.keystore.KeyProperties.PURPOSE_DECRYPT,
            )
                .setBlockModes(android.security.keystore.KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(android.security.keystore.KeyProperties.ENCRYPTION_PADDING_NONE)
                .build(),
        )
        return gen.generateKey()
    }

    private fun prefs(ctx: android.content.Context) = ctx.getSharedPreferences(PREFS, android.content.Context.MODE_PRIVATE)

    fun get(ctx: android.content.Context, name: String): String? {
        val stored = prefs(ctx).getString(name, null) ?: return null
        return try {
            val raw = android.util.Base64.decode(stored, android.util.Base64.NO_WRAP)
            val cipher = javax.crypto.Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(javax.crypto.Cipher.DECRYPT_MODE, key(), javax.crypto.spec.GCMParameterSpec(128, raw, 0, 12))
            String(cipher.doFinal(raw, 12, raw.size - 12), Charsets.UTF_8)
        } catch (e: Exception) {
            null
        }
    }

    fun set(ctx: android.content.Context, name: String, value: String) {
        val cipher = javax.crypto.Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(javax.crypto.Cipher.ENCRYPT_MODE, key())
        val out = cipher.iv + cipher.doFinal(value.toByteArray(Charsets.UTF_8))
        prefs(ctx).edit().putString(name, android.util.Base64.encodeToString(out, android.util.Base64.NO_WRAP)).apply()
    }

    fun delete(ctx: android.content.Context, name: String) {
        prefs(ctx).edit().remove(name).apply()
    }
}

@TauriPlugin(
    permissions = [Permission(strings = ["android.permission.ACCESS_LOCAL_NETWORK"], alias = "localNetwork")],
)
class DevicePlugin(private val activity: Activity) : Plugin(activity) {

    @Volatile private var volumeEnabled = false
    private var callbackWrapped = false

    @Command
    fun volumeKeys(invoke: Invoke) {
        val args = invoke.parseArgs(VolumeKeysArgs::class.java)
        activity.runOnUiThread {
            volumeEnabled = args.enabled
            if (args.enabled && !callbackWrapped) {
                val window = activity.window
                val orig = window.callback
                window.callback = object : android.view.Window.Callback by orig {
                    override fun dispatchKeyEvent(event: android.view.KeyEvent): Boolean {
                        val code = event.keyCode
                        if (volumeEnabled && (code == android.view.KeyEvent.KEYCODE_VOLUME_UP || code == android.view.KeyEvent.KEYCODE_VOLUME_DOWN)) {
                            if (event.action == android.view.KeyEvent.ACTION_DOWN && event.repeatCount == 0) {
                                val ret = JSObject()
                                ret.put("direction", if (code == android.view.KeyEvent.KEYCODE_VOLUME_UP) "up" else "down")
                                trigger("volume", ret)
                            }
                            return true
                        }
                        return orig.dispatchKeyEvent(event)
                    }
                }
                callbackWrapped = true
            }
            invoke.resolve()
        }
    }

    @Command
    fun secretGet(invoke: Invoke) {
        val args = invoke.parseArgs(SecretArgs::class.java)
        val ret = JSObject()
        Secrets.get(activity, args.key)?.let { ret.put("value", it) }
        invoke.resolve(ret)
    }

    @Command
    fun secretSet(invoke: Invoke) {
        val args = invoke.parseArgs(SecretArgs::class.java)
        try {
            Secrets.set(activity, args.key, args.value ?: "")
            invoke.resolve()
        } catch (e: Exception) {
            invoke.reject(e.message ?: "Keystore error")
        }
    }

    @Command
    fun secretDelete(invoke: Invoke) {
        val args = invoke.parseArgs(SecretArgs::class.java)
        Secrets.delete(activity, args.key)
        invoke.resolve()
    }

    private val nativeLogFile get() = File(activity.filesDir, "kotlin-native.log")

    override fun load(webView: android.webkit.WebView) {
        val previous = Thread.getDefaultUncaughtExceptionHandler()
        val file = nativeLogFile
        Thread.setDefaultUncaughtExceptionHandler { thread, e ->
            try {
                val stack = e.stackTrace.take(12).joinToString("\n") { "  at $it" }
                file.appendText("[${java.util.Date()}] Uncaught ${e.javaClass.name} in thread ${thread.name}: ${e.message}\n$stack\n")
            } catch (_: Throwable) {
            }
            previous?.uncaughtException(thread, e)
        }
    }

    @Command
    fun nativeLog(invoke: Invoke) {
        val ret = JSObject()
        val file = nativeLogFile
        if (file.exists()) {
            val text = file.readText()
            file.delete()
            if (text.isNotBlank()) ret.put("text", text)
        }
        invoke.resolve(ret)
    }

    @Command
    fun haptic(invoke: Invoke) {
        val args = invoke.parseArgs(HapticArgs::class.java)
        activity.runOnUiThread {
            val effect = when (args.kind) {
                "success" -> if (Build.VERSION.SDK_INT >= 30) HapticFeedbackConstants.CONFIRM else HapticFeedbackConstants.LONG_PRESS
                "warning" -> if (Build.VERSION.SDK_INT >= 30) HapticFeedbackConstants.REJECT else HapticFeedbackConstants.LONG_PRESS
                else -> HapticFeedbackConstants.VIRTUAL_KEY
            }
            activity.window.decorView.performHapticFeedback(effect)
            invoke.resolve()
        }
    }

    private fun shareUris(paths: Array<String>): ArrayList<Uri> {
        val dir = File(activity.cacheDir, "shared")
        dir.mkdirs()
        val uris = ArrayList<Uri>()
        for (p in paths) {
            val src = File(p)
            if (!src.isFile) continue
            val copy = File(dir, src.name)
            src.copyTo(copy, overwrite = true)
            uris.add(FileProvider.getUriForFile(activity, "${activity.packageName}.device.fileprovider", copy))
        }
        return uris
    }

    private fun mimeOf(uris: List<Uri>): String {
        val types = uris.map { u ->
            val ext = MimeTypeMap.getFileExtensionFromUrl(u.toString()).lowercase()
            MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext) ?: "application/octet-stream"
        }.distinct()
        return if (types.size == 1) types[0] else "*/*"
    }

    private fun sendIntent(uris: ArrayList<Uri>): Intent {
        val intent = if (uris.size == 1) {
            Intent(Intent.ACTION_SEND).putExtra(Intent.EXTRA_STREAM, uris[0])
        } else {
            Intent(Intent.ACTION_SEND_MULTIPLE).putParcelableArrayListExtra(Intent.EXTRA_STREAM, uris)
        }
        intent.type = mimeOf(uris)
        if (uris.isNotEmpty()) {
            val clip = ClipData.newRawUri("", uris[0])
            for (u in uris.drop(1)) clip.addItem(ClipData.Item(u))
            intent.clipData = clip
        }
        intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        return intent
    }

    @Command
    fun share(invoke: Invoke) {
        val args = invoke.parseArgs(ShareArgs::class.java)
        try {
            val uris = shareUris(args.paths)
            if (uris.isEmpty()) {
                invoke.reject("Nothing to share")
                return
            }
            activity.startActivity(Intent.createChooser(sendIntent(uris), null))
            val ret = JSObject()
            ret.put("completed", true)
            invoke.resolve(ret)
        } catch (e: Exception) {
            invoke.reject(e.message ?: "Cannot share the file")
        }
    }

    @Command
    fun screenshot(invoke: Invoke) {
        val args = invoke.parseArgs(ScreenshotArgs::class.java)
        activity.runOnUiThread {
            val view = activity.window.decorView
            if (view.width == 0 || view.height == 0) {
                invoke.reject("No window to capture")
                return@runOnUiThread
            }
            val bitmap = Bitmap.createBitmap(view.width, view.height, Bitmap.Config.ARGB_8888)
            val save = {
                try {
                    FileOutputStream(File(args.path)).use { bitmap.compress(Bitmap.CompressFormat.PNG, 100, it) }
                    val ret = JSObject()
                    ret.put("path", args.path)
                    invoke.resolve(ret)
                } catch (e: Exception) {
                    invoke.reject(e.message ?: "Cannot save the screenshot")
                }
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                PixelCopy.request(activity.window, bitmap, { result ->
                    if (result == PixelCopy.SUCCESS) save() else invoke.reject("Screenshot failed ($result)")
                }, Handler(Looper.getMainLooper()))
            } else {
                view.draw(android.graphics.Canvas(bitmap))
                save()
            }
        }
    }

    @Command
    fun mail(invoke: Invoke) {
        val args = invoke.parseArgs(MailArgs::class.java)
        try {
            val uris = shareUris(args.paths)
            val intent = sendIntent(uris)
            intent.putExtra(Intent.EXTRA_EMAIL, args.to)
            intent.putExtra(Intent.EXTRA_SUBJECT, args.subject)
            intent.putExtra(Intent.EXTRA_TEXT, args.body)
            activity.startActivity(Intent.createChooser(intent, "Send the report"))
            val ret = JSObject()
            ret.put("result", "opened")
            invoke.resolve(ret)
        } catch (e: Exception) {
            invoke.reject(e.message ?: "Cannot open the mail app")
        }
    }

    // --- Bluetooth classico (SPP / RFCOMM) per ricevitori GNSS (es. GeoMax Zenith 20) ---

    private val sppUuid: java.util.UUID = java.util.UUID.fromString("00001101-0000-1000-8000-00805F9B34FB")
    @Volatile private var sppSocket: android.bluetooth.BluetoothSocket? = null
    @Volatile private var sppReader: Thread? = null

    private fun bluetoothAdapter(): android.bluetooth.BluetoothAdapter? {
        val mgr = activity.getSystemService(android.content.Context.BLUETOOTH_SERVICE) as? android.bluetooth.BluetoothManager
        return mgr?.adapter
    }

    private fun hasBtPermission(): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) return true
        return androidx.core.content.ContextCompat.checkSelfPermission(
            activity,
            android.Manifest.permission.BLUETOOTH_CONNECT,
        ) == android.content.pm.PackageManager.PERMISSION_GRANTED
    }

    @Command
    @android.annotation.SuppressLint("MissingPermission")
    fun sppList(invoke: Invoke) {
        if (!hasBtPermission()) {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                androidx.core.app.ActivityCompat.requestPermissions(
                    activity,
                    arrayOf(android.Manifest.permission.BLUETOOTH_CONNECT, android.Manifest.permission.BLUETOOTH_SCAN),
                    9042,
                )
            }
            invoke.reject("Bluetooth permission required: allow Nearby devices and try again")
            return
        }
        val adapter = bluetoothAdapter()
        if (adapter == null || !adapter.isEnabled) {
            invoke.reject("Bluetooth is off or not available")
            return
        }
        val arr = app.tauri.plugin.JSArray()
        for (dev in adapter.bondedDevices.orEmpty()) {
            val item = JSObject()
            item.put("name", dev.name ?: dev.address)
            item.put("address", dev.address)
            arr.put(item)
        }
        val ret = JSObject()
        ret.put("devices", arr)
        invoke.resolve(ret)
    }

    /// Android 17 (API 37) blocca i collegamenti alla rete locale finché non si dà il permesso:
    /// senza, il ricevitore Wi-Fi e il server in ufficio sembrano spenti.
    @Command
    fun localNetwork(invoke: Invoke) {
        if (localNetworkAllowed()) return answerLocalNetwork(invoke)
        requestPermissionForAlias("localNetwork", invoke, "localNetworkAnswer")
    }

    @PermissionCallback
    fun localNetworkAnswer(invoke: Invoke) = answerLocalNetwork(invoke)

    private fun localNetworkAllowed(): Boolean =
        Build.VERSION.SDK_INT < 37 || getPermissionState("localNetwork") == PermissionState.GRANTED

    private fun answerLocalNetwork(invoke: Invoke) {
        val ret = JSObject()
        ret.put("allowed", localNetworkAllowed())
        invoke.resolve(ret)
    }

    private fun closeSpp() {
        val sock = sppSocket
        sppSocket = null
        try {
            sock?.close()
        } catch (_: Exception) {
        }
        sppReader?.interrupt()
        sppReader = null
    }

    @Command
    @android.annotation.SuppressLint("MissingPermission")
    fun sppConnect(invoke: Invoke) {
        if (!hasBtPermission()) {
            invoke.reject("Bluetooth permission required")
            return
        }
        val args = invoke.parseArgs(SppConnectArgs::class.java)
        val adapter = bluetoothAdapter()
        if (adapter == null || !adapter.isEnabled) {
            invoke.reject("Bluetooth is off")
            return
        }
        closeSpp()
        Thread {
            try {
                val device = adapter.getRemoteDevice(args.address)
                val sock = device.createRfcommSocketToServiceRecord(sppUuid)
                try {
                    adapter.cancelDiscovery()
                } catch (_: Exception) {
                }
                sock.connect()
                sppSocket = sock
                val reader = java.io.BufferedReader(java.io.InputStreamReader(sock.inputStream, Charsets.US_ASCII))
                sppReader = Thread {
                    try {
                        while (!Thread.currentThread().isInterrupted && sppSocket === sock) {
                            val line = reader.readLine() ?: break
                            if (line.isNotBlank()) {
                                val ev = JSObject()
                                ev.put("line", line.trim())
                                trigger("spp-nmea", ev)
                            }
                        }
                    } catch (_: Exception) {
                    } finally {
                        if (sppSocket === sock) {
                            closeSpp()
                            val ev = JSObject()
                            ev.put("status", "disconnected")
                            trigger("spp-nmea", ev)
                        }
                    }
                }.apply { isDaemon = true; start() }
                invoke.resolve()
            } catch (e: Exception) {
                closeSpp()
                invoke.reject(e.message ?: "Cannot connect to SPP device")
            }
        }.start()
    }

    @Command
    fun sppWrite(invoke: Invoke) {
        val args = invoke.parseArgs(SppWriteArgs::class.java)
        val sock = sppSocket
        if (sock == null || !sock.isConnected) {
            invoke.reject("Not connected to SPP device")
            return
        }
        try {
            val bytes = android.util.Base64.decode(args.dataB64, android.util.Base64.DEFAULT)
            sock.outputStream.write(bytes)
            sock.outputStream.flush()
            invoke.resolve()
        } catch (e: Exception) {
            invoke.reject(e.message ?: "SPP write failed")
        }
    }

    @Command
    fun sppDisconnect(invoke: Invoke) {
        closeSpp()
        invoke.resolve()
    }
}
