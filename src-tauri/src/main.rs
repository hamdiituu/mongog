#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    mongog_lib::shell::run(tauri::generate_context!());
}
