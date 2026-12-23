use serde::de::DeserializeOwned;
use tauri::{plugin::PluginApi, AppHandle, Runtime};

use crate::models::*;

pub fn init<R: Runtime, C: DeserializeOwned>(
    app: &AppHandle<R>,
    _api: PluginApi<R, C>,
) -> crate::Result<Device<R>> {
    Ok(Device(app.clone()))
}

/// Sul computer le funzioni mobile native non sono disponibili (l'app usa i fallback web).
pub struct Device<R: Runtime>(#[allow(dead_code)] AppHandle<R>);

impl<R: Runtime> Device<R> {
    pub fn share(&self, _request: ShareRequest) -> crate::Result<Shared> {
        Err(crate::Error::Unsupported)
    }

    pub fn screenshot(&self, _request: ScreenshotRequest) -> crate::Result<Saved> {
        Err(crate::Error::Unsupported)
    }

    pub fn haptic(&self, _request: HapticRequest) -> crate::Result<()> {
        Ok(())
    }

    pub fn mail(&self, _request: MailRequest) -> crate::Result<Mailed> {
        Ok(Mailed {
            result: "unavailable".into(),
        })
    }

    pub fn volume_keys(&self, _request: VolumeKeysRequest) -> crate::Result<()> {
        Ok(())
    }

    pub fn accessory_watch(&self) -> crate::Result<()> {
        Ok(())
    }

    pub fn secret_get(&self, _request: SecretRequest) -> crate::Result<Secret> {
        Err(crate::Error::Unsupported)
    }

    pub fn secret_set(&self, _request: SecretRequest) -> crate::Result<()> {
        Err(crate::Error::Unsupported)
    }

    pub fn secret_delete(&self, _request: SecretRequest) -> crate::Result<()> {
        Err(crate::Error::Unsupported)
    }

    pub fn native_log(&self) -> crate::Result<NativeLog> {
        Ok(NativeLog::default())
    }

    pub fn local_network(&self) -> crate::Result<Allowed> {
        Ok(Allowed { allowed: true })
    }

    pub fn spp_list(&self) -> crate::Result<SppDeviceList> {
        Err(crate::Error::Unsupported)
    }

    pub fn spp_connect(&self, _request: SppConnectRequest) -> crate::Result<()> {
        Err(crate::Error::Unsupported)
    }

    pub fn spp_write(&self, _request: SppWriteRequest) -> crate::Result<()> {
        Err(crate::Error::Unsupported)
    }

    pub fn spp_disconnect(&self) -> crate::Result<()> {
        Err(crate::Error::Unsupported)
    }
}
