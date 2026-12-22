//! Browser version market-data sidecar: exposes the same Rust core over
//! localhost HTTP so `server.js` only serves static files and proxies `/api/*`.

use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::Arc;
use stock_t_tool::market::handle_api_get;

fn write_json(stream: &mut TcpStream, status: u16, body: &str) {
    let reason = match status {
        200 => "OK",
        400 => "Bad Request",
        404 => "Not Found",
        405 => "Method Not Allowed",
        500 => "Internal Server Error",
        502 => "Bad Gateway",
        504 => "Gateway Timeout",
        _ => "Error",
    };
    let response = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json; charset=utf-8\r\nCache-Control: no-store\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    let _ = stream.write_all(response.as_bytes());
    let _ = stream.flush();
}

fn request_target(stream: &mut TcpStream) -> Option<String> {
    let mut request = Vec::new();
    let mut buf = [0u8; 1024];
    loop {
        let n = stream.read(&mut buf).ok()?;
        if n == 0 {
            break;
        }
        request.extend_from_slice(&buf[..n]);
        if request.windows(4).any(|w| w == b"\r\n\r\n") || request.len() > 16384 {
            break;
        }
    }
    let line = String::from_utf8_lossy(&request)
        .lines()
        .next()?
        .to_string();
    let mut parts = line.split_whitespace();
    if parts.next() != Some("GET") {
        return None;
    }
    let target = parts.next()?.to_string();
    if target.starts_with("/api/") {
        Some(target)
    } else {
        Some(String::new())
    }
}

fn main() {
    let mut port = 0u16;
    let mut args = std::env::args().skip(1);
    while let Some(arg) = args.next() {
        if arg == "--port" {
            port = args.next().and_then(|v| v.parse().ok()).unwrap_or(0);
        }
    }
    let listener = TcpListener::bind(("127.0.0.1", port)).expect("bind market core");
    let actual_port = listener.local_addr().expect("local addr").port();
    println!("PORT={actual_port}");
    let _ = std::io::stdout().flush();

    let runtime = Arc::new(
        tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()
            .expect("build tokio runtime"),
    );

    for stream in listener.incoming() {
        let Ok(mut stream) = stream else {
            continue;
        };
        let runtime = Arc::clone(&runtime);
        std::thread::spawn(move || {
            let Some(target) = request_target(&mut stream) else {
                write_json(&mut stream, 405, r#"{"error":"Method Not Allowed"}"#);
                return;
            };
            if target.is_empty() {
                write_json(&mut stream, 404, r#"{"error":"Not Found"}"#);
                return;
            }
            let result = runtime.block_on(handle_api_get(&target));
            let status = result
                .get("status")
                .and_then(|v| v.as_u64())
                .unwrap_or(502) as u16;
            let ok = result.get("ok").and_then(|v| v.as_bool()).unwrap_or(false);
            let body = if ok {
                result
                    .get("data")
                    .cloned()
                    .unwrap_or(serde_json::Value::Null)
                    .to_string()
            } else {
                serde_json::json!({
                    "error": result
                        .get("error")
                        .and_then(|v| v.as_str())
                        .unwrap_or("行情服务暂不可用，请稍后重试")
                })
                .to_string()
            };
            write_json(&mut stream, status, &body);
        });
    }
}
