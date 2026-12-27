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
use std::{collections::HashSet, net::{IpAddr, Ipv4Addr, Ipv6Addr}, sync::Arc, time::Duration};
use tokio::{net::{TcpListener, TcpStream}, sync::broadcast};
use crate::access::access_guard;
use crate::assets::*;
use crate::diagrams::{diagrams_page, diagrams_result, MAX_BODY};
use crate::export::export_handler;
use crate::page::*;
use crate::plantuml::plantuml_handler;
pub use crate::state::{Access, AppState, NvimNotify};
pub use crate::export::export_bytes;

/// lan: Neovim が URL として表示する LAN のアドレス
pub async fn start_server(host: &str, port: u16, lan: &[IpAddr], state: Arc<AppState>) -> Result<(), String> {
    // WSL では Windows 側で使用中のポートも避ける（ブラウザは Windows 側の localhost につなぐため）
    let skip = crate::wsl::windows_listening_ports().await;
    let (listener, mut locals) = find_listener(host, port, &skip, lan).await?;
    let bound_port = listener.local_addr().unwrap().port();
    let address = listener.local_addr().unwrap().ip();
    // 画面なしのブラウザ（PDF の印刷と図の描画）は、いつも 127.0.0.1 につなぐ。LAN のアドレスにつなぐと、
    //   システムのプロキシを通ってトークンが渡ったり、つながらなかったりする
    let is_local = |l: &TcpListener| l.local_addr().is_ok_and(|a| a.ip() == Ipv4Addr::LOCALHOST);
    if !is_local(&listener) && !locals.iter().any(is_local) {
        // 127.0.0.1 が使えない環境（IPv6 だけのコンテナなど）では、listener をそのまま使う
        if let Ok((l, _)) = find_listener("127.0.0.1", 0, &skip, &[]).await {
            locals.push(l);
        }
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
    axum::serve(listener, app).await.map_err(|e| e.to_string())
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
/// lan: Neovim が URL として表示する LAN のアドレス
async fn addresses_to_check(host: &str, lan: &[IpAddr]) -> Vec<IpAddr> {
    let resolved: Vec<IpAddr> = match tokio::net::lookup_host(format!("{}:0", host)).await {
        Ok(found) => found.map(|a| a.ip()).collect(),
        Err(_) => return Vec::new(),
    };
    if !resolved.iter().any(|ip| ip.is_unspecified()) {
        return Vec::new();
    }
    let mut check: Vec<IpAddr> = vec![Ipv4Addr::LOCALHOST.into()];
    if resolved.iter().any(|ip| ip.is_ipv6()) {
        // :: は IPv4 でも待ち受けることがある。macOS では、0.0.0.0 を使うサーバーがいても、
        //   127.0.0.1 や LAN のアドレスは空いているように見えるので、0.0.0.0 も確かめる
        check.push(Ipv4Addr::UNSPECIFIED.into());
        check.push(Ipv6Addr::LOCALHOST.into());
    }
    check.extend(lan);
    check
}

/// ポートがほかのプログラムに使われているために bind できなかったか（アドレスが無いなどの理由は数えない）
fn is_taken(e: &std::io::Error) -> bool {
    // Windows では、ほかのプログラムが専有しているポートは「権限がない」になる
    e.kind() == std::io::ErrorKind::AddrInUse || (cfg!(windows) && e.kind() == std::io::ErrorKind::PermissionDenied)
}

/// addresses のどれかで、port がもう使われているか
async fn in_use(addresses: &[IpAddr], port: u16) -> bool {
    for ip in addresses {
        if TcpListener::bind((*ip, port)).await.is_err_and(|e| is_taken(&e)) {
            return true;
        }
    }
    false
}

/// すべてのアドレスで待ち受けているときに、同じポートの 127.0.0.1（と ::1）でも待ち受ける
/// 後から起動したサーバーに、そのアドレスだけを取られないようにするため。
/// None: ほかのサーバーに取られている
async fn hold_loopback(listener: &TcpListener) -> Option<Vec<TcpListener>> {
    let mut held = Vec::new();
    let address = listener.local_addr().ok()?;
    if !address.ip().is_unspecified() {
        return Some(held);
    }
    let mut loopback: Vec<IpAddr> = vec![Ipv4Addr::LOCALHOST.into()];
    if address.is_ipv6() {
        loopback.push(Ipv6Addr::LOCALHOST.into());
    }
    for ip in loopback {
        match TcpListener::bind((ip, address.port())).await {
            Ok(l) => held.push(l),
            // Linux では、listener がこのアドレスも占めているので失敗する。取られることもない
            Err(e) if is_taken(&e) && !reaches(listener, ip).await => return None,
            Err(_) => {}
        }
    }
    Some(held)
}

/// この PC から ip につなぐと listener に届くか（ほかのサーバーに届かないか）。URL を知らせる前にだけ使う
async fn reaches(listener: &TcpListener, ip: IpAddr) -> bool {
    let check = async {
        let client = TcpStream::connect((ip, listener.local_addr().ok()?.port())).await.ok()?;
        let me = client.local_addr().ok()?;
        loop {
            let (_, peer) = listener.accept().await.ok()?;
            if peer.port() == me.port() && peer.ip().to_canonical() == me.ip().to_canonical() {
                return Some(());
            }
        }
    };
    matches!(tokio::time::timeout(Duration::from_millis(500), check).await, Ok(Some(())))
}

/// 指定ポートから順に空きポートを探す（skip にあるポートは使わない）
/// 戻り値: 待ち受けと、同じポートのループバックでの待ち受け（hold_loopback）
async fn find_listener(host: &str, start_port: u16, skip: &HashSet<u16>, lan: &[IpAddr]) -> Result<(TcpListener, Vec<TcpListener>), String> {
    let check = addresses_to_check(host, lan).await;
    let open = |port: u16| {
        let check = &check;
        async move {
            if skip.contains(&port) || in_use(check, port).await {
                return None;
            }
            let listener = TcpListener::bind(format!("{}:{}", host, port)).await.ok()?;
            let held = hold_loopback(&listener).await?;
            Some((listener, held))
        }
    };
    if start_port != 0 {
        for port in start_port..start_port.saturating_add(10) {
            if let Some(found) = open(port).await {
                return Ok(found);
            }
        }
    }
    // 0 を指定すると OS が空きポートを自動で割り当てる。その番号も、同じように確かめてから使う
    for _ in 0..20 {
        let any = TcpListener::bind(format!("{}:0", host)).await
            .map_err(|e| format!("Cannot listen on {}: {}", host, e))?;
        let port = any.local_addr().map_err(|e| e.to_string())?.port();
        drop(any); // Linux では自分の待ち受けとも重なるので、いったん閉じる
        if let Some(found) = open(port).await {
            return Ok(found);
        }
    }
    Err(format!("No free port was found on {}", host))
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

    /// 待ち受けたポート
    async fn port_of(host: &str, start: u16, skip: &HashSet<u16>) -> u16 {
        find_listener(host, start, skip, &[]).await.unwrap().0.local_addr().unwrap().port()
    }

    #[tokio::test]
    async fn find_listener_skips_ports_in_use_on_windows() {
        // 空いているポートを 1 つ調べ、それを「Windows 側で使用中」として渡す
        let free = TcpListener::bind("127.0.0.1:0").await.unwrap().local_addr().unwrap().port();
        assert_ne!(port_of("127.0.0.1", free, &HashSet::from([free])).await, free);
        assert_eq!(port_of("127.0.0.1", free, &HashSet::new()).await, free);
    }

    #[tokio::test]
    async fn reports_an_error_instead_of_using_an_unchecked_port() {
        let all: HashSet<u16> = (0..=u16::MAX).collect();
        assert!(find_listener("127.0.0.1", 9876, &all, &[]).await.is_err());
        assert!(find_listener("0.0.0.0", 0, &all, &[]).await.is_err());
        assert!(find_listener("192.0.2.1", 9876, &HashSet::new(), &[]).await.is_err());
    }

    /// すべてのアドレスを表す host のうち、この PC で使えるもの
    async fn all_hosts() -> Vec<&'static str> {
        let mut hosts = vec!["0.0.0.0"];
        if TcpListener::bind(":::0").await.is_ok() {
            hosts.push("::");
        }
        hosts
    }

    #[tokio::test]
    async fn all_addresses_avoid_ports_of_servers_on_one_address() {
        for host in all_hosts().await {
            for ip in addresses_to_check(host, &[]).await {
                let Ok(other) = TcpListener::bind((ip, 0)).await else { continue; };
                let taken = other.local_addr().unwrap().port();
                assert_ne!(port_of(host, taken, &HashSet::new()).await, taken, "{} {}", host, ip);
            }
        }
    }

    #[tokio::test]
    async fn checks_every_lan_address_only_when_listening_on_all() {
        let lan: Vec<IpAddr> = vec!["192.168.1.5".parse().unwrap(), "10.0.0.5".parse().unwrap()];
        assert!(addresses_to_check("127.0.0.1", &lan).await.is_empty());
        assert!(addresses_to_check("localhost", &lan).await.is_empty());
        let check = addresses_to_check("0.0.0.0", &lan).await;
        assert!(check.contains(&Ipv4Addr::LOCALHOST.into()) && lan.iter().all(|ip| check.contains(ip)));
        // この PC に無いアドレスがあっても起動できる
        assert!(find_listener("0.0.0.0", 0, &HashSet::new(), &["192.0.2.1".parse().unwrap()]).await.is_ok());
    }

    #[tokio::test]
    async fn later_servers_cannot_take_the_loopback_port() {
        for host in all_hosts().await {
            let (l, _held) = find_listener(host, 0, &HashSet::new(), &[]).await.unwrap();
            let port = l.local_addr().unwrap().port();
            assert!(TcpListener::bind((Ipv4Addr::LOCALHOST, port)).await.is_err(), "{}", host);
        }
        // 待ち受けているアドレスを 1 つに決めているときは、何もしない
        assert!(find_listener("127.0.0.1", 0, &HashSet::new(), &[]).await.unwrap().1.is_empty());
    }

    #[tokio::test]
    async fn notices_when_another_server_gets_the_connections() {
        let any = TcpListener::bind("0.0.0.0:0").await.unwrap();
        assert!(reaches(&any, Ipv4Addr::LOCALHOST.into()).await);
        // 確かめた後、確保する前に 127.0.0.1 を取られた場合（Linux では取れない）
        let port = any.local_addr().unwrap().port();
        if let Ok(_other) = TcpListener::bind((Ipv4Addr::LOCALHOST, port)).await {
            assert!(!reaches(&any, Ipv4Addr::LOCALHOST.into()).await);
            assert!(hold_loopback(&any).await.is_none());
        }
    }
}
