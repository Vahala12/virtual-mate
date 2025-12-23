#![cfg_attr(
    all(not(debug_assertions), target_os = "windows"),
    windows_subsystem = "windows"
)]

use reqwest;
use serde::{Deserialize, Serialize};

#[derive(Serialize)]
struct ChatRequest {
    message: String,
}

#[derive(Deserialize)]
struct ChatResponse {
    reply: String,
}

#[tauri::command]
async fn hoi_waifu(message: String) -> Result<String, String> {
    let client = reqwest::Client::new();

    let req_body = ChatRequest { message };

    let resp = client
        .post("http://localhost:3001/chat")
        .json(&req_body)
        .send()
        .await;

    match resp {
        Ok(r) if r.status().is_success() => {
            let chat_resp: ChatResponse = r.json().await.unwrap_or(ChatResponse {
                reply: "Em đang suy nghĩ chút nha anh... ⏳".to_string(),
            });
            Ok(chat_resp.reply)
        }
        _ => Ok("Em đang hơi mệt... anh ôm em cái nha 🥺❤️".to_string()),
    }
}

fn main() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![hoi_waifu])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}