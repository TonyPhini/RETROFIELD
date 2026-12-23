//! Plugin Tauri nativo di RETROFIELD per iOS (Swift) e Android (Kotlin): archivio sicuro,
//! esportazione e condivisione file, screenshot, mail, feedback aptico, tasti volume e log crash.

use tauri::{
    plugin::{Builder, TauriPlugin},
    Manager, Runtime,
};

pub use models::*;

#[cfg(desktop)]
mod desktop;
#[cfg(mobile)]
mod mobile;

mod bytes;
mod commands;
mod error;
mod models;

pub use bytes::request_bytes;
pub use error::{Error, Result};

/// Cartella dei dati dell'app su Android (sotto c'è «Exports»): la dà Tauri all'avvio.
#[cfg(target_os = "android")]
pub(crate) static DATA_DIR: std::sync::OnceLock<std::path::PathBuf> = std::sync::OnceLock::new();

#[cfg(desktop)]
use desktop::Device;
#[cfg(mobile)]
use mobile::Device;

/// Extensions to [`tauri::App`], [`tauri::AppHandle`] and [`tauri::Window`] to access the device APIs.
pub trait DeviceExt<R: Runtime> {
    fn device(&self) -> &Device<R>;
}

impl<R: Runtime, T: Manager<R>> crate::DeviceExt<R> for T {
    fn device(&self) -> &Device<R> {
        self.state::<Device<R>>().inner()
    }
}

/// Initializes the plugin.
pub fn init<R: Runtime>() -> TauriPlugin<R> {
    Builder::new("device")
        .invoke_handler(tauri::generate_handler![
            commands::bytes_part,
            commands::save_export,
            commands::share,
            commands::screenshot,
            commands::mail,
            commands::haptic,
            commands::volume_keys,
            commands::accessory_watch,
            commands::secret_get,
            commands::secret_set,
            commands::secret_delete,
            commands::native_log,
            commands::local_network,
            commands::spp_list,
            commands::spp_connect,
            commands::spp_write,
            commands::spp_disconnect,
        ])
        .setup(|app, api| {
            #[cfg(target_os = "android")]
            if let Ok(dir) = app.path().app_data_dir() {
                let _ = DATA_DIR.set(dir);
            }
            commands::install_panic_log();
            #[cfg(mobile)]
            let device = mobile::init(app, api)?;
            #[cfg(desktop)]
            let device = desktop::init(app, api)?;
            app.manage(device);
            Ok(())
        })
        .build()
}
