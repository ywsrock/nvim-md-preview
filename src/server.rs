//! HTTP / WebSocket サーバーの起動とルーティング、ブラウザとの WebSocket のやり取り

use axum::{
    extract::{
        ws::{Message, WebSocket, WebSocketUpgrade},
        DefaultBodyLimit, State,
    },
    response::IntoResponse,
    routing::{get, post},
    Router,
};
use std::{collections::HashSet, net::{IpAddr, Ipv4Addr, Ipv6Addr, UdpSocket}, sync::Arc};
use tokio::{net::TcpListener, sync::broadcast};
use crate::access::access_guard;
use crate::assets::*;
use crate::diagrams::{diagrams_page, diagrams_result, MAX_BODY};
use crate::export::export_handler;
use crate::page::*;
use crate::plantuml::plantuml_handler;
pub use crate::state::{Access, AppState, NvimNotify};
pub use crate::export::export_bytes;

pub async fn start_server(host: &str, port: u16, state: Arc<AppState>) {
    // WSL では Windows 側で使用中のポートも避ける（ブラウザは Windows 側の localhost につなぐため）
    let skip = crate::wsl::windows_listening_ports().await;
    let listener = find_listener(host, port, &skip).await;
    let bound_port = listener.local_addr().unwrap().port();
    let address = listener.local_addr().unwrap().ip();
    // 画面なしのブラウザ（PDF の印刷と図の描画）は、いつも 127.0.0.1 につなぐ。LAN のアドレスにつなぐと、
    //   システムのプロキシを通ってトークンが渡ったり、つながらなかったりする
    let mut locals = hold_loopback(address, bound_port).await;
    let is_local = |l: &TcpListener| l.local_addr().is_ok_and(|a| a.ip() == Ipv4Addr::LOCALHOST);
    if !is_local(&listener) && !locals.iter().any(is_local) && TcpListener::bind("127.0.0.1:0").await.is_ok() {
        // 127.0.0.1 が使えない環境（IPv6 だけのコンテナなど）では、listener をそのまま使う
        locals.push(find_listener("127.0.0.1", 0, &skip).await);
    }
    let local = locals.iter().find(|l| is_local(l)).unwrap_or(&listener);
    let _ = state.local_origin.set(local_origin(local.local_addr().unwrap()));

    let app = Router::new()
        .route("/", get(preview_page))
        .route("/ws", get(ws_handler))
        .route("/assets", get(assets_handler))
        .route("/export", get(export_handler))
        .route("/plantuml", post(plantuml_handler))
        .route("/app.css", get(|| async { static_text("text/css; charset=utf-8", APP_CSS) }))
        .route("/app.js", get(|| async { static_text("application/javascript; charset=utf-8", APP_JS) }))
        .route("/wavedrom.js", get(|| async { static_text("application/javascript; charset=utf-8", WAVEDROM_RENDER_JS) }))
        .route("/diagrams.js", get(|| async { static_text("application/javascript; charset=utf-8", DIAGRAMS_JS) }))
        .route("/diagrams", get(diagrams_page).post(diagrams_result).layer(DefaultBodyLimit::max(MAX_BODY)))
        .route("/settings", get(settings_handler))
        .route("/print", get(print_page))
        .route("/custom.css", get(custom_css_handler))
        .route("/lib/highlight.min.js",    get(|| async { js_response(HLJS_JS) }))
        .route("/lib/hljs-verilog.min.js", get(|| async { js_response(HLJS_VERILOG_JS) }))
        .route("/lib/hljs-dark.min.css",   get(|| async { css_response(HLJS_DARK_CSS) }))
        .route("/lib/hljs-light.min.css",  get(|| async { css_response(HLJS_LIGHT_CSS) }))
        .route("/lib/mermaid.min.js",      get(|| async { js_response(MERMAID_JS) }))
        .route("/lib/katex.min.js",        get(|| async { js_response(KATEX_JS) }))
        .route("/lib/katex.min.css",       get(|| async { css_response(KATEX_CSS) }))
        .route("/lib/auto-render.min.js",  get(|| async { js_response(AUTO_RENDER_JS) }))
        .route("/lib/wavedrom.min.js",     get(|| async { js_response(WAVEDROM_JS) }))
        .route("/lib/json5.min.js",        get(|| async { js_response(JSON5_JS) }))
        .route("/lib/fonts/:name",         get(katex_font_handler))
        .layer(axum::middleware::from_fn_with_state(Arc::clone(&state), access_guard))
        .with_state(state);

    // 1 回の書き込みで行全体を出す（eprintln! は書式の部分ごとに書き込むことがあり、
    //   Neovim 側で "READY:" と番号が別々に届くことがある）
    {
        use std::io::Write;
        // 実際に待ち受けているアドレス。localhost は 127.0.0.1 と ::1 のどちらにもなる。
        //   READY とは別の行にして、古い Lua 側でも READY を読めるようにする
        let ipv4 = address.is_unspecified() && (address.is_ipv4() || accepts_ipv4(&listener));
        let ready = format!("ADDRESS:{}{}\nREADY:{}\n", address, if ipv4 { " ipv4" } else { "" }, bound_port);
        let _ = std::io::stderr().write_all(ready.as_bytes());
    }
    for local in locals {
        let app = app.clone();
        tokio::spawn(async move { axum::serve(local, app).await });
    }
    axum::serve(listener, app).await.unwrap();
}

/// この PC から address につなぐ URL（末尾の / なし）
fn local_origin(mut address: std::net::SocketAddr) -> String {
    if address.ip().is_unspecified() {
        address.set_ip(if address.is_ipv4() { Ipv4Addr::LOCALHOST.into() } else { Ipv6Addr::LOCALHOST.into() });
    }
    format!("http://{}", address)
}

/// IPv6 のすべてのアドレス（::）で待ち受けているときに、IPv4 の接続も受け付けるか（OS と設定による）
fn accepts_ipv4(listener: &TcpListener) -> bool {
    socket2::SockRef::from(listener).only_v6().is_ok_and(|only| !only)
}

/// すべてのアドレス（0.0.0.0 / ::）で待ち受けるときに、そのポートがほかのサーバーに使われていないかを確かめるアドレス
/// macOS と Windows では、ほかのサーバーが 127.0.0.1 や LAN のアドレスで使っているポートでも、0.0.0.0 で待ち受けられる。
///   そのアドレスへの接続はほかのサーバーに届くので、URL を開くとトークンも渡ってしまう
async fn addresses_to_check(host: &str) -> Vec<IpAddr> {
    let resolved: Vec<IpAddr> = match tokio::net::lookup_host(format!("{}:0", host)).await {
        Ok(found) => found.map(|a| a.ip()).collect(),
        Err(_) => return Vec::new(),
    };
    if !resolved.iter().any(|ip| ip.is_unspecified()) {
        return Vec::new();
    }
    let mut check: Vec<IpAddr> = vec![Ipv4Addr::LOCALHOST.into()];
    // UDP の connect は何も送らず、外に出るときに使う自分のアドレスだけが決まる（相手は説明用のアドレス）
    let own = |bind: &str, to: &str| -> Option<IpAddr> {
        let socket = UdpSocket::bind(bind).ok()?;
        socket.connect(to).ok()?;
        Some(socket.local_addr().ok()?.ip())
    };
    check.extend(own("0.0.0.0:0", "192.0.2.1:9"));
    if resolved.iter().any(|ip| ip.is_ipv6()) {
        check.push(Ipv6Addr::LOCALHOST.into());
        check.extend(own("[::]:0", "[2001:db8::1]:9"));
    }
    check
}

/// addresses のどれかで、port がもう使われているか（アドレスが無いなど、ほかの理由で使えないものは数えない）
async fn in_use(addresses: &[IpAddr], port: u16) -> bool {
    for ip in addresses {
        if let Err(e) = TcpListener::bind((*ip, port)).await {
            // Windows では、ほかのプログラムが専有しているポートは「権限がない」になる
            if e.kind() == std::io::ErrorKind::AddrInUse || (cfg!(windows) && e.kind() == std::io::ErrorKind::PermissionDenied) {
                return true;
            }
        }
    }
    false
}

/// すべてのアドレスで待ち受けているときに、同じポートの 127.0.0.1（と ::1）でも待ち受ける
/// 後から起動したサーバーに、そのアドレスだけを取られないようにするため。
///   Linux では、もともと取られることがなく、ここでの待ち受けは失敗する
async fn hold_loopback(address: IpAddr, port: u16) -> Vec<TcpListener> {
    let mut held = Vec::new();
    if !address.is_unspecified() {
        return held;
    }
    held.extend(TcpListener::bind((Ipv4Addr::LOCALHOST, port)).await);
    if address.is_ipv6() {
        held.extend(TcpListener::bind((Ipv6Addr::LOCALHOST, port)).await);
    }
    held
}

/// 指定ポートから順に空きポートを探す（skip にあるポートは使わない）
async fn find_listener(host: &str, start_port: u16, skip: &HashSet<u16>) -> TcpListener {
    let check = addresses_to_check(host).await;
    if start_port != 0 {
        for port in start_port..start_port.saturating_add(10) {
            if skip.contains(&port) || in_use(&check, port).await {
                continue;
            }
            if let Ok(l) = TcpListener::bind(format!("{}:{}", host, port)).await {
                return l;
            }
        }
    }
    // 0 を指定すると OS が空きポートを自動で割り当てる
    let any = || async { TcpListener::bind(format!("{}:0", host)).await.expect("Failed to bind any port") };
    for _ in 0..5 {
        let l = any().await;
        let Ok(port) = l.local_addr().map(|a| a.port()) else { return l; };
        if skip.contains(&port) {
            continue;
        }
        if check.is_empty() {
            return l;
        }
        // Linux では自分の待ち受けとも重なるので、いったん閉じて確かめる
        drop(l);
        if !in_use(&check, port).await {
            if let Ok(l) = TcpListener::bind(format!("{}:{}", host, port)).await {
                return l;
            }
        }
    }
    any().await
}

/// WebSocket アップグレードハンドラ
async fn ws_handler(
    ws: WebSocketUpgrade,
    State(state): State<Arc<AppState>>,
) -> impl IntoResponse {
    ws.on_upgrade(|socket| handle_socket(socket, state))
}

async fn handle_socket(mut socket: WebSocket, state: Arc<AppState>) {
    // 先に購読してから最新の内容を送る（逆だと、その間に届いた更新を取りこぼす。
    //   重なって 2 回届いても、ブラウザは同じ内容を描き直すだけ）
    let mut rx = state.tx.subscribe();
    // ロックは中身をコピーしたらすぐ外す（送信の遅いブラウザが更新を止めないように）
    let latest = state.latest_html.read().await.clone();
    let diff = state.latest_diff.read().await.clone();
    for payload in [latest, diff].into_iter().flatten() {
        if socket.send(Message::Text(payload)).await.is_err() {
            return;
        }
    }
    loop {
        tokio::select! {
            // Neovim → ブラウザ（内容更新・スクロール）
            msg = rx.recv() => match msg {
                Ok(payload) => {
                    if socket.send(Message::Text(payload)).await.is_err() { break; }
                }
                Err(broadcast::error::RecvError::Lagged(_)) => continue,
                Err(broadcast::error::RecvError::Closed) => break,
            },
            // ブラウザ → Neovim（クリックで該当行へジャンプ）
            incoming = socket.recv() => match incoming {
                Some(Ok(Message::Text(text))) => handle_browser_message(&state, &text),
                Some(Ok(Message::Close(_))) | None | Some(Err(_)) => break,
                _ => {}
            },
        }
    }
}

/// ブラウザから届いた JSON メッセージを処理する
/// {"type":"goto","line":N} → Neovim のカーソルを N 行目へ
/// {"type":"open","path":"other.md"} → Neovim でファイルを開く（Wiki リンク・相対リンク）
fn handle_browser_message(state: &AppState, text: &str) {
    let Ok(data) = serde_json::from_str::<serde_json::Value>(text) else { return; };
    match data.get("type").and_then(|v| v.as_str()) {
        Some("goto") => {
            let Some(line) = data.get("line").and_then(|v| v.as_u64()) else { return; };
            state.notify_nvim(
                "nvim_exec_lua",
                vec![
                    rmpv::Value::from("require('md_preview')._goto_line(...)"),
                    rmpv::Value::Array(vec![rmpv::Value::from(line)]),
                ],
            );
        }
        // {"type":"toggle_task","line":N,"checked":bool,"buf":B,"tick":T} → チェックボックスを切り替える
        //   LAN モードでは受け付けない（他の端末からバッファを書き換えさせない）
        Some("toggle_task") if !state.access.lan => {
            let int = |k: &str| data.get(k).and_then(|v| v.as_i64());
            let (Some(line), Some(buf), Some(tick)) = (int("line"), int("buf"), int("tick")) else { return; };
            let checked = data.get("checked").and_then(|v| v.as_bool()).unwrap_or(false);
            state.notify_nvim(
                "nvim_exec_lua",
                vec![
                    rmpv::Value::from("require('md_preview')._toggle_task(...)"),
                    rmpv::Value::Array(vec![
                        rmpv::Value::from(line),
                        rmpv::Value::from(checked),
                        rmpv::Value::from(buf),
                        rmpv::Value::from(tick),
                    ]),
                ],
            );
        }
        Some("open") => {
            let Some(path) = data.get("path").and_then(|v| v.as_str()) else { return; };
            state.notify_nvim(
                "nvim_exec_lua",
                vec![
                    rmpv::Value::from("require('md_preview')._open_link(...)"),
                    rmpv::Value::Array(vec![rmpv::Value::from(path)]),
                ],
            );
        }
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn local_origin_is_reachable_from_this_machine() {
        let origin = |address: &str| local_origin(address.parse().unwrap());
        assert_eq!(origin("127.0.0.1:9876"), "http://127.0.0.1:9876");
        assert_eq!(origin("0.0.0.0:9876"), "http://127.0.0.1:9876");
        assert_eq!(origin("192.168.1.5:9876"), "http://192.168.1.5:9876");
        assert_eq!(origin("[::]:9876"), "http://[::1]:9876");
    }

    #[tokio::test]
    async fn find_listener_skips_ports_in_use_on_windows() {
        // 空いているポートを 1 つ調べ、それを「Windows 側で使用中」として渡す
        let free = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap().local_addr().unwrap().port();
        let skip = std::collections::HashSet::from([free]);
        let l = find_listener("127.0.0.1", free, &skip).await;
        assert_ne!(l.local_addr().unwrap().port(), free);

        let l = find_listener("127.0.0.1", free, &Default::default()).await;
        assert_eq!(l.local_addr().unwrap().port(), free);
    }

    /// この PC にあるアドレスで、ほかのサーバーの代わりに待ち受ける
    async fn other_servers(host: &str) -> Vec<TcpListener> {
        let mut servers = Vec::new();
        for ip in addresses_to_check(host).await {
            servers.extend(TcpListener::bind((ip, 0)).await);
        }
        assert!(!servers.is_empty());
        servers
    }

    #[tokio::test]
    async fn all_addresses_avoid_ports_of_servers_on_one_address() {
        for host in ["0.0.0.0", "::"] {
            if TcpListener::bind(format!("{}:0", host)).await.is_err() {
                continue; // IPv6 が無い環境
            }
            for other in other_servers(host).await {
                let taken = other.local_addr().unwrap();
                let l = find_listener(host, taken.port(), &Default::default()).await;
                assert_ne!(l.local_addr().unwrap().port(), taken.port(), "{} {}", host, taken);
            }
        }
    }

    #[tokio::test]
    async fn one_address_does_not_care_about_other_addresses() {
        assert!(addresses_to_check("127.0.0.1").await.is_empty());
        assert!(addresses_to_check("localhost").await.is_empty());
        assert!(addresses_to_check("0.0.0.0").await.contains(&Ipv4Addr::LOCALHOST.into()));
    }

    #[tokio::test]
    async fn later_servers_cannot_take_the_loopback_port() {
        let l = find_listener("0.0.0.0", 0, &Default::default()).await;
        let address = l.local_addr().unwrap();
        let _held = hold_loopback(address.ip(), address.port()).await;
        assert!(TcpListener::bind((Ipv4Addr::LOCALHOST, address.port())).await.is_err());
        // 待ち受けているアドレスを 1 つに決めているときは、何もしない
        assert!(hold_loopback(Ipv4Addr::LOCALHOST.into(), address.port()).await.is_empty());
    }
}
