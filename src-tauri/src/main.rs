#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use serde_json::Value;
use stock_t_tool::market;

/// 前端通过 `window.__TAURI__.core.invoke('api_get', { url })` 获取行情数据。
#[tauri::command]
async fn api_get(url: String) -> Value {
    market::handle_api_get(&url).await
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![api_get])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
