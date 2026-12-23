use serde::de::DeserializeOwned;
use tauri::{
    plugin::{PluginApi, PluginHandle},
    AppHandle, Runtime,
};

use crate::models::*;

#[cfg(target_os = "ios")]
tauri::ios_plugin_binding!(init_plugin_device);

pub fn init<R: Runtime, C: DeserializeOwned>(
    _app: &AppHandle<R>,
    api: PluginApi<R, C>,
) -> crate::Result<Device<R>> {
    #[cfg(target_os = "ios")]
    let handle = api.register_ios_plugin(init_plugin_device)?;
    #[cfg(target_os = "android")]
    let handle = api.register_android_plugin("io.github.tonyphini.device", "DevicePlugin")?;
    Ok(Device(handle))
}

pub struct Device<R: Runtime>(PluginHandle<R>);

impl<R: Runtime> Device<R> {
    pub fn share(&self, request: ShareRequest) -> crate::Result<Shared> {
        self.0
            .run_mobile_plugin("share", request)
            .map_err(Into::into)
    }

    pub fn screenshot(&self, request: ScreenshotRequest) -> crate::Result<Saved> {
        self.0
            .run_mobile_plugin("screenshot", request)
            .map_err(Into::into)
    }

    pub fn haptic(&self, request: HapticRequest) -> crate::Result<()> {
        self.0
            .run_mobile_plugin("haptic", request)
            .map_err(Into::into)
    }

    pub fn mail(&self, request: MailRequest) -> crate::Result<Mailed> {
        self.0
            .run_mobile_plugin("mail", request)
            .map_err(Into::into)
    }

    pub fn volume_keys(&self, request: VolumeKeysRequest) -> crate::Result<()> {
        self.0
            .run_mobile_plugin("volumeKeys", request)
            .map_err(Into::into)
    }

    pub fn accessory_watch(&self) -> crate::Result<()> {
        #[cfg(target_os = "ios")]
        return self
            .0
            .run_mobile_plugin("accessoryWatch", ())
            .map_err(Into::into);
        #[cfg(not(target_os = "ios"))]
        Ok(())
    }

    pub fn secret_get(&self, request: SecretRequest) -> crate::Result<Secret> {
        self.0
            .run_mobile_plugin("secretGet", request)
            .map_err(Into::into)
    }

    pub fn secret_set(&self, request: SecretRequest) -> crate::Result<()> {
        self.0
            .run_mobile_plugin("secretSet", request)
            .map_err(Into::into)
    }

    pub fn secret_delete(&self, request: SecretRequest) -> crate::Result<()> {
        self.0
            .run_mobile_plugin("secretDelete", request)
            .map_err(Into::into)
    }

    /// Legge e svuota il registro degli errori gravi del codice Swift o Kotlin.
    pub fn native_log(&self) -> crate::Result<NativeLog> {
        self.0
            .run_mobile_plugin("nativeLog", ())
            .map_err(Into::into)
    }

    pub fn local_network(&self) -> crate::Result<Allowed> {
        #[cfg(target_os = "android")]
        return self
            .0
            .run_mobile_plugin("localNetwork", ())
            .map_err(Into::into);
        #[cfg(not(target_os = "android"))]
        Ok(Allowed { allowed: true })
    }

    pub fn spp_list(&self) -> crate::Result<SppDeviceList> {
        #[cfg(target_os = "android")]
        return self.0.run_mobile_plugin("sppList", ()).map_err(Into::into);
        #[cfg(not(target_os = "android"))]
        Err(crate::Error::Unsupported)
    }

    pub fn spp_connect(&self, request: SppConnectRequest) -> crate::Result<()> {
        #[cfg(target_os = "android")]
        return self
            .0
            .run_mobile_plugin("sppConnect", request)
            .map_err(Into::into);
        #[cfg(not(target_os = "android"))]
        {
            let _ = request;
            Err(crate::Error::Unsupported)
        }
    }

    pub fn spp_write(&self, request: SppWriteRequest) -> crate::Result<()> {
        #[cfg(target_os = "android")]
        return self
            .0
            .run_mobile_plugin("sppWrite", request)
            .map_err(Into::into);
        #[cfg(not(target_os = "android"))]
        {
            let _ = request;
            Err(crate::Error::Unsupported)
        }
    }

    pub fn spp_disconnect(&self) -> crate::Result<()> {
        #[cfg(target_os = "android")]
        return self
            .0
            .run_mobile_plugin("sppDisconnect", ())
            .map_err(Into::into);
        #[cfg(not(target_os = "android"))]
        Err(crate::Error::Unsupported)
    }
}
