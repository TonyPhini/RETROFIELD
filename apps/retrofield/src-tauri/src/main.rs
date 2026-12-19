// Su Windows niente finestra di console accanto all'app.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    retrofield_app::run()
}
