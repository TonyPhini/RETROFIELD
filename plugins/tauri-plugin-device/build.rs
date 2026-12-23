const COMMANDS: &[&str] = &[
    "bytes_part",
    "save_export",
    "share",
    "screenshot",
    "mail",
    "haptic",
    "volume_keys",
    "accessory_watch",
    "secret_get",
    "secret_set",
    "secret_delete",
    "native_log",
    "local_network",
    "spp_list",
    "spp_connect",
    "spp_write",
    "spp_disconnect",
    "register_listener",
    "remove_listener",
];

fn main() {
    tauri_plugin::Builder::new(COMMANDS)
        .ios_path("ios")
        .android_path("android")
        .build();
}
