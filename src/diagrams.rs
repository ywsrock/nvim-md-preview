//! pandoc / Typst の出力に WaveDrom の図を画像で入れる（/diagrams）
//!   1. 文書から ```wavedrom のブロックを探す
//!   2. 開いているプレビューのタブか、画面なしの Chromium 系ブラウザに /diagrams を開かせ、図を PNG にして送り返してもらう
//!   3. 変換ツールに渡す Markdown の、描けた図のブロックだけを画像に差し替える
//!
//! 描けなかった図はコードのまま残し、出力は続ける

use axum::{
    body::Bytes,
    extract::{Query, State},
    http::StatusCode,
    response::{Html, IntoResponse, Response},
};
use base64::{engine::general_purpose::STANDARD, Engine};
use pulldown_cmark::{CodeBlockKind, Event, Parser, Tag, TagEnd};
use serde::Deserialize;
use std::{collections::HashMap, ops::Range, path::Path, sync::{Arc, Mutex}, time::Duration};
use tokio::sync::oneshot;
use crate::markdown;
use crate::state::AppState;

/// 1 つの方法（タブ / ブラウザ）で描くのを待つ時間の上限
const TIMEOUT: Duration = Duration::from_secs(if cfg!(test) { 1 } else { 10 });
/// 送り返される PNG の合計の上限（axum の既定の 2 MB では大きな図が入らない）
pub(crate) const MAX_BODY: usize = 64 * 1024 * 1024;

/// 描けた図
#[derive(Clone, Debug, PartialEq)]
struct Image {
    png: Vec<u8>,
    /// 表示する幅（CSS の px）。PNG はこれより高い解像度で描かれている
    width: u32,
}

/// 1 つの図の結果
#[derive(Clone, Debug, PartialEq)]
enum Drawn {
    Image(Image),
    /// ソースの誤り。別の方法で描き直しても直らない
    Invalid,
    /// 描く側の都合で失敗した。別の方法なら描けるかもしれない
    Failed,
}

struct Job {
    sources: Vec<String>,
    /// これまでに届いた結果
    drawn: Vec<Drawn>,
    /// まだ返事をしていないページの数
    waiting: usize,
    done: oneshot::Sender<Vec<Drawn>>,
}

/// 描画待ちの図。ID を知っているページだけがソースを受け取り、結果を返せる
/// すべて描けるか、頼んだページがすべて返事をした時点で終わり、それ以降の結果は受け付けない
#[derive(Clone, Default)]
pub struct DiagramJobs(Arc<Mutex<HashMap<String, Job>>>);

/// 待つのをやめたら（時間切れを含む）ジョブを消し、遅れて届いた結果を受け付けない
struct Ticket {
    id: String,
    jobs: DiagramJobs,
}

impl Ticket {
    /// 結果を待つ。時間切れなら、それまでに届いた分を返す
    async fn wait(&self, rx: &mut oneshot::Receiver<Vec<Drawn>>) -> Option<Vec<Drawn>> {
        if let Ok(result) = tokio::time::timeout(TIMEOUT, &mut *rx).await {
            return result.ok();
        }
        // 時間切れと同時に終わったジョブの結果は、rx に届いている
        let job = self.jobs.lock().remove(&self.id);
        job.map(|j| j.drawn).or_else(|| rx.try_recv().ok())
    }
}

impl Drop for Ticket {
    fn drop(&mut self) {
        self.jobs.lock().remove(&self.id);
    }
}

impl DiagramJobs {
    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<String, Job>> {
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// pages: 描くように頼むページの数
    fn add(&self, sources: Vec<String>, pages: usize) -> Option<(Ticket, oneshot::Receiver<Vec<Drawn>>)> {
        // ほかのページから推測できないように、OS の乱数で作る
        let mut bytes = [0u8; 16];
        getrandom::getrandom(&mut bytes).ok()?;
        let id: String = bytes.iter().map(|b| format!("{:02x}", b)).collect();
        let (done, rx) = oneshot::channel();
        let drawn = vec![Drawn::Failed; sources.len()];
        self.lock().insert(id.clone(), Job { sources, drawn, waiting: pages, done });
        Some((Ticket { id, jobs: self.clone() }, rx))
    }
}

// ── /diagrams ─────────────────────────────────────────────────

#[derive(Deserialize)]
pub(crate) struct JobParams {
    job: String,
}

/// GET /diagrams?job=ID — 図を描いて送り返すページ
pub(crate) async fn diagrams_page(Query(params): Query<JobParams>, State(state): State<Arc<AppState>>) -> Response {
    let Some(sources) = state.diagram_jobs.lock().get(&params.job).map(|j| j.sources.clone()) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    // "<" を残さないので、ソースの中の "</script>" や "<!--" でスクリプトが壊れない
    let data = serde_json::json!({ "job": params.job, "sources": sources }).to_string().replace('<', "\\u003c");
    Html(format!(
        "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"><title>Diagrams</title></head><body>\
         <script>window.__MDP_DIAGRAMS__ = {};</script><script type=\"module\" src=\"/diagrams.js\"></script></body></html>",
        data
    )).into_response()
}

/// ページが送ってくる 1 つの図の結果: {"png": base64, "width": px} | {"invalid": true} | {}
#[derive(Deserialize)]
struct Posted {
    png: Option<String>,
    #[serde(default)]
    width: u32,
    #[serde(default)]
    invalid: bool,
}

impl From<Posted> for Drawn {
    fn from(p: Posted) -> Self {
        if p.invalid {
            return Drawn::Invalid;
        }
        p.png
            .and_then(|b64| STANDARD.decode(b64).ok())
            .and_then(|png| with_resolution(&png, p.width))
            .map_or(Drawn::Failed, |png| Drawn::Image(Image { png, width: p.width }))
    }
}

/// POST /diagrams?job=ID — 描いた図を受け取る。描けなかった図があれば、ほかのページの結果も待つ
pub(crate) async fn diagrams_result(
    Query(params): Query<JobParams>,
    State(state): State<Arc<AppState>>,
    body: Bytes,
) -> StatusCode {
    let Ok(posted) = serde_json::from_slice::<Vec<Posted>>(&body) else { return StatusCode::BAD_REQUEST; };
    let job = {
        let mut jobs = state.diagram_jobs.lock();
        let Some(job) = jobs.get_mut(&params.job) else { return StatusCode::NOT_FOUND; };
        if job.sources.len() != posted.len() {
            return StatusCode::BAD_REQUEST;
        }
        for (old, new) in job.drawn.iter_mut().zip(posted) {
            if *old == Drawn::Failed { *old = Drawn::from(new); }
        }
        job.waiting = job.waiting.saturating_sub(1);
        if job.waiting > 0 && job.drawn.contains(&Drawn::Failed) {
            return StatusCode::NO_CONTENT;
        }
        jobs.remove(&params.job)
    };
    if let Some(job) = job {
        let _ = job.done.send(job.drawn);
    }
    StatusCode::NO_CONTENT
}

/// PNG に解像度（pHYs）を書き込む。pandoc と Typst はこれを見て、画像を width px の大きさで置く
/// PNG でなければ None
fn with_resolution(png: &[u8], width: u32) -> Option<Vec<u8>> {
    const SIGNATURE: &[u8] = b"\x89PNG\r\n\x1a\n";
    let mut rest = png.strip_prefix(SIGNATURE)?;
    if width == 0 { return None; }
    let mut out = SIGNATURE.to_vec();
    while rest.len() >= 12 {
        let len = u32::from_be_bytes(rest[..4].try_into().ok()?) as usize;
        let chunk = rest.get(..len.checked_add(12)?)?;
        rest = &rest[chunk.len()..];
        match &chunk[4..8] {
            b"pHYs" => {}
            b"IHDR" => {
                out.extend_from_slice(chunk);
                let pixels = u32::from_be_bytes(chunk.get(8..12)?.try_into().ok()?);
                // 1 CSS px = 1/96 インチ
                let per_metre = (f64::from(pixels) / f64::from(width) * 96.0 / 0.0254).round() as u32;
                let mut phys = b"pHYs".to_vec();
                phys.extend_from_slice(&per_metre.to_be_bytes());
                phys.extend_from_slice(&per_metre.to_be_bytes());
                phys.push(1);
                out.extend_from_slice(&9u32.to_be_bytes());
                out.extend_from_slice(&phys);
                out.extend_from_slice(&crc32(&phys).to_be_bytes());
            }
            _ => out.extend_from_slice(chunk),
        }
    }
    Some(out)
}

fn crc32(data: &[u8]) -> u32 {
    !data.iter().fold(!0u32, |crc, b| {
        (0..8).fold(crc ^ u32::from(*b), |c, _| if c & 1 == 1 { (c >> 1) ^ 0xEDB8_8320 } else { c >> 1 })
    })
}

// ── 描画 ──────────────────────────────────────────────────────

/// 図を描く。開いているタブ → 画面なしのブラウザ の順に試す
async fn draw(state: &AppState, work: &Path, sources: &[String]) -> Vec<Drawn> {
    let mut results = vec![Drawn::Failed; sources.len()];

    // LAN モードでは、ほかの端末のタブにも届いてしまうので、タブには頼まない
    let tabs = state.tx.receiver_count();
    if !state.access.lan && tabs > 0 {
        if let Some((ticket, mut rx)) = state.diagram_jobs.add(sources.to_vec(), tabs) {
            let _ = state.tx.send(serde_json::json!({ "type": "diagrams", "job": ticket.id }).to_string());
            if let Some(drawn) = ticket.wait(&mut rx).await {
                results = drawn;
            }
        }
    }

    let failed: Vec<usize> = (0..results.len()).filter(|&i| results[i] == Drawn::Failed).collect();
    let browser = state.browser_path.read().await.clone();
    if let (false, Some(browser)) = (failed.is_empty(), browser) {
        let rest: Vec<String> = failed.iter().map(|&i| sources[i].clone()).collect();
        if let Some(drawn) = draw_with_browser(state, &browser, work, rest).await {
            for (i, d) in failed.into_iter().zip(drawn) {
                results[i] = d;
            }
        }
    }
    results
}

/// Chromium 系ブラウザを画面なしで起動して描く。結果が届いたら閉じる
async fn draw_with_browser(state: &AppState, browser: &Path, work: &Path, sources: Vec<String>) -> Option<Vec<Drawn>> {
    let port = state.port.load(std::sync::atomic::Ordering::Relaxed);
    let (ticket, mut rx) = state.diagram_jobs.add(sources, 1)?;
    let mut url = format!("{}/diagrams?job={}", state.access.origin(port), ticket.id);
    if let Some(token) = &state.access.token {
        url.push_str(&format!("&token={}", token));
    }
    // Linux では、ユーザー名前空間が使えない環境でサンドボックスの起動に失敗し、すぐ終了することがある（PDF の印刷と同じ）
    let attempts: &[bool] = if cfg!(target_os = "linux") { &[false, true] } else { &[false] };
    for &no_sandbox in attempts {
        let mut cmd = crate::export::headless_browser(browser, work);
        if no_sandbox {
            cmd.arg("--no-sandbox");
        }
        let mut child = cmd.arg(&url)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn().ok()?;
        let result = tokio::select! {
            drawn = ticket.wait(&mut rx) => Some(drawn),
            // 結果を返す前に終了した
            _ = child.wait() => None,
        };
        stop_browser(&mut child, work).await;
        if let Some(result) = result {
            return result;
        }
    }
    None
}

/// ブラウザを止める。browser_path が起動用のスクリプトだと、child を止めるだけではブラウザ本体が残る
/// （プロセスグループを分けると、Neovim が終了するときにサーバーと一緒に止まらなくなるので、分けない）
async fn stop_browser(child: &mut tokio::process::Child, work: &Path) {
    let mut cmd = if cfg!(windows) {
        let mut cmd = tokio::process::Command::new("taskkill");
        cmd.args(["/T", "/F", "/PID"]).arg(child.id().unwrap_or(0).to_string());
        cmd
    } else {
        // 作業ディレクトリの名前は出力ごとに違い、ブラウザの引数（--user-data-dir）に入っている
        let mut cmd = tokio::process::Command::new("pkill");
        cmd.args(["-KILL", "-f"]).arg(work.file_name().unwrap_or(work.as_os_str()));
        cmd
    };
    // 終了済みの child の ID は使わない（別のプロセスの番号になっているかもしれない）
    if !cfg!(windows) || child.id().is_some() {
        let _ = cmd.stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status().await;
    }
    let _ = child.kill().await;
}

// ── Markdown の差し替え ───────────────────────────────────────

/// 変換ツールごとの画像の書き方
#[derive(Clone, PartialEq)]
pub(crate) enum Target {
    /// DOCX: 画像のファイルを絶対パスで参照する
    PandocFile,
    /// EPUB: 絶対パスと、表示する幅（ビューアーは PNG の解像度を見ない）
    PandocFileWithWidth,
    /// HTML: 出力の後に作業ディレクトリは消えるので、画像を文書の中に入れる
    PandocInline,
    /// Typst: 作業ディレクトリの場所（Typst の root からの絶対パス。最後の / は付けない）
    Typst(String),
}

/// 図を描いて work に置き、図のブロックを画像に差し替えた Markdown を返す
/// 図が無いか、1 つも描けなければ None（元の Markdown をそのまま使う）
pub(crate) async fn embed(state: &AppState, work: &Path, content: &str, target: Target) -> Option<String> {
    let blocks = find_blocks(content);
    if blocks.is_empty() {
        return None;
    }
    let sources: Vec<String> = blocks.iter().map(|b| b.source.clone()).collect();
    let drawn = draw(state, work, &sources).await;

    let mut images = Vec::new();
    for (i, (block, drawn)) in blocks.iter().zip(&drawn).enumerate() {
        let Drawn::Image(image) = drawn else { continue; };
        let name = format!("nvim-md-preview-diagram-{}.png", i + 1);
        let file = work.join(&name);
        if target != Target::PandocInline && tokio::fs::write(&file, &image.png).await.is_err() {
            continue;
        }
        images.push((block.range.clone(), image_markdown(image, &name, &file, &target)));
    }

    let missing = blocks.len() - images.len();
    if missing > 0 {
        let invalid = drawn.iter().filter(|d| **d == Drawn::Invalid).count();
        state.notify_nvim("nvim_notify", vec![
            rmpv::Value::from(missing_message(missing, invalid)),
            rmpv::Value::from(3), // vim.log.levels.WARN
            rmpv::Value::Map(vec![]),
        ]);
    }
    if images.is_empty() { None } else { Some(replace_blocks(content, &images)) }
}

fn missing_message(missing: usize, invalid: usize) -> String {
    let what = if missing == 1 { "1 WaveDrom diagram was".to_string() } else { format!("{} WaveDrom diagrams were", missing) };
    let hint = if invalid == missing {
        "Check the source; the preview shows the error."
    } else {
        "Open the preview, or install Chrome, Edge, Brave or Chromium to draw diagrams."
    };
    format!("[md-preview] {} exported as code. {}", what, hint)
}

fn image_markdown(image: &Image, name: &str, file: &Path, target: &Target) -> String {
    // Windows の \ は Markdown のエスケープになるので / にする
    // pandoc は %20 などを URL として読み替えるので、% もエスケープする
    let path = || file.to_string_lossy().replace('\\', "/").replace('%', "%25");
    let width = format!("{{width={}px}}", image.width);
    let (url, attrs) = match target {
        Target::PandocFile => (path(), ""),
        Target::PandocFileWithWidth => (path(), width.as_str()),
        Target::PandocInline => (format!("data:image/png;base64,{}", STANDARD.encode(&image.png)), width.as_str()),
        Target::Typst(dir) => (format!("{}/{}", dir, name), ""),
    };
    // pandoc は段落に画像だけがあると、代替テキストを図のキャプションとして表示する。空のコメントを続けて防ぐ
    format!("![WaveDrom diagram](<{}>){}<!-- -->", url, attrs)
}

/// 文書の中の ```wavedrom ブロック
#[derive(Debug, PartialEq)]
struct Block {
    range: Range<usize>,
    source: String,
}

/// プレビューと同じ読み方で ```wavedrom ブロックを探す
fn find_blocks(content: &str) -> Vec<Block> {
    // front matter の中は探さない。本文は改行をそろえて返されるので、行数で元の文書での位置を求める
    let (_, body) = markdown::extract_front_matter(content);
    let skip = content.matches('\n').count() - body.matches('\n').count();
    let start = match skip {
        0 => 0,
        n => content.match_indices('\n').nth(n - 1).map_or(0, |(i, _)| i + 1),
    };

    let mut blocks = Vec::new();
    let mut current: Option<Block> = None;
    for (event, range) in Parser::new_ext(&content[start..], markdown::parser_options()).into_offset_iter() {
        match event {
            // 言語名は最初の空白（タブを含む）まで（プレビューの HTML の class と同じ）
            Event::Start(Tag::CodeBlock(CodeBlockKind::Fenced(info))) if info.split_ascii_whitespace().next() == Some("wavedrom") => {
                current = Some(Block { range: start + range.start..start + range.end, source: String::new() });
            }
            Event::Text(text) => if let Some(block) = &mut current { block.source.push_str(&text); },
            Event::End(TagEnd::CodeBlock) => blocks.extend(current.take()),
            _ => {}
        }
    }
    blocks
}

/// 指定した範囲を画像に差し替える。画像が独立した段落になるよう、前後に文があれば空行を入れる
fn replace_blocks(content: &str, images: &[(Range<usize>, String)]) -> String {
    let newline = if content.contains("\r\n") { "\r\n" } else { "\n" };
    // 図と同じ深さの引用の > と、字下げだけの行は、空行とみなす。それより深い > は、新しい引用の始まり
    let is_blank = |line: &str, prefix: &str| {
        let depth = prefix.matches('>').count();
        line.chars().filter(|c| !c.is_whitespace()).all(|c| c == '>') && line.matches('>').count() <= depth
    };
    let mut out = String::with_capacity(content.len());
    let mut pos = 0;
    // 直前の図の後ろに空行を入れた行（続けて図が来たときに、空行を 2 つ入れない）
    let mut separated = None;
    for (range, image) in images {
        let line_start = content[..range.start].rfind('\n').map_or(0, |i| i + 1);
        let prefix = &content[line_start..range.start];
        let block = content[range.clone()].trim_end_matches(['\n', '\r']);
        let end = range.start + block.len();

        out.push_str(&content[pos..range.start]);
        let before = content[..line_start].lines().next_back().unwrap_or("");
        // リストの記号（"- " など）と同じ行で始まるブロックは、もう段落の先頭にある
        if is_blank(prefix, prefix) && !is_blank(before, prefix) && separated != Some(line_start) {
            out.push_str(newline);
            out.push_str(prefix);
        }
        out.push_str(image);
        let after = content[end..].lines().nth(1).unwrap_or("");
        if !is_blank(after, prefix) {
            out.push_str(newline);
            // 引用の中なら > を残し、リストの記号は字下げに置き換える
            let blank: String = prefix.chars().map(|c| if c.is_whitespace() || c == '>' { c } else { ' ' }).collect();
            out.push_str(blank.trim_end());
            separated = content[end..].find('\n').map(|i| end + i + 1);
        }
        pos = end;
    }
    out.push_str(&content[pos..]);
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::state::Access;
    use tokio::sync::{broadcast, mpsc};

    fn state(lan: bool) -> (Arc<AppState>, mpsc::UnboundedReceiver<crate::state::NvimNotify>) {
        let (tx, _) = broadcast::channel(16);
        let (nvim_tx, nvim_rx) = mpsc::unbounded_channel();
        let access = Access { host: "127.0.0.1".into(), lan, token: lan.then(|| "t".to_string()), instance: None };
        (Arc::new(AppState::new(tx, nvim_tx, access)), nvim_rx)
    }

    /// 幅 pixels の PNG（画像データは入れない。解像度の書き込みにはヘッダーだけあればよい）
    fn png(pixels: u32) -> Vec<u8> {
        let mut out = b"\x89PNG\r\n\x1a\n".to_vec();
        let mut ihdr = b"IHDR".to_vec();
        ihdr.extend_from_slice(&pixels.to_be_bytes());
        ihdr.extend_from_slice(&[0, 0, 0, 1, 8, 2, 0, 0, 0]);
        for chunk in [ihdr, b"IEND".to_vec()] {
            out.extend_from_slice(&(chunk.len() as u32 - 4).to_be_bytes());
            out.extend_from_slice(&chunk);
            out.extend_from_slice(&crc32(&chunk).to_be_bytes());
        }
        out
    }

    /// 見つけたブロックを、番号付きの印に差し替えた結果
    fn replaced(md: &str) -> String {
        let images: Vec<_> = find_blocks(md).into_iter().enumerate()
            .map(|(i, b)| (b.range, format!("IMG{}", i + 1))).collect();
        replace_blocks(md, &images)
    }

    #[test]
    fn finds_only_wavedrom_blocks() {
        let md = "---\nx: |\n  ```wavedrom\n  no\n  ```\n---\n# 日本語\n\n```wavedrom\n{ a: 'あ' }\n```\n\n\
                  ```mermaid\nA\n```\n\n````md\n```wavedrom\nno\n```\n````\n\n`wavedrom`\n\n~~~wavedrom title\nb\n~~~\n";
        let sources: Vec<_> = find_blocks(md).into_iter().map(|b| b.source).collect();
        assert_eq!(sources, ["{ a: 'あ' }\n", "b\n"]);
    }

    #[test]
    fn language_name_ends_at_a_space_or_tab() {
        assert_eq!(find_blocks("```wavedrom\tcaption\nx\n```\n").len(), 1);
        assert_eq!(find_blocks("```wavedrom-x\nx\n```\n").len(), 0);
    }

    #[test]
    fn replaces_blocks_and_keeps_the_rest() {
        assert_eq!(replaced("# 見出し\n\n```wavedrom\nx\n```\n\nend\n"), "# 見出し\n\nIMG1\n\nend\n");
        assert_eq!(replaced("```wavedrom\nx\n```\n\n```wavedrom\ny\n```"), "IMG1\n\nIMG2");
        // 前後に空行がない
        assert_eq!(replaced("a\n```wavedrom\nx\n```\nb\n"), "a\n\nIMG1\n\nb\n");
        assert_eq!(replaced("```wavedrom\nx\n```\n```wavedrom\ny\n```\n"), "IMG1\n\nIMG2\n");
        // 閉じていないブロック
        assert_eq!(replaced("a\n\n```wavedrom\nx\n"), "a\n\nIMG1\n");
    }

    #[test]
    fn keeps_list_and_quote_prefixes() {
        assert_eq!(replaced("- a\n\n  ```wavedrom\n  x\n  ```\n\n  b\n- c\n"), "- a\n\n  IMG1\n\n  b\n- c\n");
        assert_eq!(replaced("- a\n  ```wavedrom\n  x\n  ```\n  b\n"), "- a\n  \n  IMG1\n\n  b\n");
        assert_eq!(replaced("- ```wavedrom\n  x\n  ```\n  b\n"), "- IMG1\n\n  b\n");
        assert_eq!(replaced("> a\n> ```wavedrom\n> x\n> ```\n> b\n"), "> a\n> \n> IMG1\n>\n> b\n");
        assert_eq!(replaced("> - a\n>\n>   ```wavedrom\n>   x\n>   ```\n"), "> - a\n>\n>   IMG1\n");
    }

    #[test]
    fn separates_a_quote_that_starts_with_an_empty_line() {
        assert_eq!(replaced("```wavedrom\nx\n```\n>\n> q\n"), "IMG1\n\n>\n> q\n");
        assert_eq!(replaced("> ```wavedrom\n> x\n> ```\n> >\n> > q\n"), "> IMG1\n>\n> >\n> > q\n");
        assert_eq!(replaced("> ```wavedrom\n> x\n> ```\n>\n> q\n"), "> IMG1\n>\n> q\n");
    }

    #[test]
    fn escapes_percent_signs_only_for_pandoc() {
        let image = Image { png: Vec::new(), width: 1 };
        let file = Path::new("/a%20b/d.png");
        assert!(image_markdown(&image, "d.png", file, &Target::PandocFile).contains("(</a%2520b/d.png>)"));
        assert!(image_markdown(&image, "d.png", file, &Target::Typst("/a%20b".into())).contains("(</a%20b/d.png>)"));
    }

    #[test]
    fn handles_crlf() {
        let md = "---\r\nt: 1\r\n---\r\na\r\n```wavedrom\r\nx\r\n```\r\nb\r\n";
        assert_eq!(find_blocks(md)[0].source.replace('\r', ""), "x\n");
        assert_eq!(replaced(md), "---\r\nt: 1\r\n---\r\na\r\n\r\nIMG1\r\n\r\nb\r\n");
    }

    #[test]
    fn writes_the_resolution_into_png() {
        assert_eq!(crc32(b"IEND"), 0xAE42_6082);
        let out = with_resolution(&png(400), 200).unwrap();
        let at = out.windows(4).position(|w| w == b"pHYs").unwrap();
        // 2 倍の解像度 = 192 dpi = 7559 px/m
        assert_eq!(out[at + 4..at + 8], 7559u32.to_be_bytes());
        // 書き直しても 1 つだけ
        let again = with_resolution(&out, 200).unwrap();
        assert_eq!(again, out);
        assert!(with_resolution(b"GIF89a", 200).is_none());
        assert!(with_resolution(&png(400)[..20], 200).is_none());
        assert!(with_resolution(&png(400), 0).is_none());
    }

    #[tokio::test]
    async fn accepts_a_result_only_once_and_only_for_known_jobs() {
        let (state, _rx) = state(false);
        let post = |job: &str, body: &str| {
            diagrams_result(Query(JobParams { job: job.into() }), State(state.clone()), Bytes::from(body.to_string()))
        };
        assert_eq!(post("unknown", "[{}]").await, StatusCode::NOT_FOUND);
        let (ticket, rx) = state.diagram_jobs.add(vec!["</script>".into()], 1).unwrap();
        assert_eq!(ticket.id.len(), 32);
        assert_eq!(post(&ticket.id, "[]").await, StatusCode::BAD_REQUEST);
        assert_eq!(post(&ticket.id, "[{\"invalid\":true}]").await, StatusCode::NO_CONTENT);
        assert_eq!(post(&ticket.id, "[{}]").await, StatusCode::NOT_FOUND);
        assert_eq!(rx.await.unwrap(), [Drawn::Invalid]);

        // 待つのをやめたジョブには、ソースも渡さず、結果も受け取らない
        let (ticket, _rx) = state.diagram_jobs.add(vec!["x".into()], 1).unwrap();
        let id = ticket.id.clone();
        drop(ticket);
        assert_eq!(post(&id, "[{}]").await, StatusCode::NOT_FOUND);
        let page = diagrams_page(Query(JobParams { job: id }), State(state.clone())).await;
        assert_eq!(page.status(), StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn waits_for_other_tabs_when_one_cannot_draw() {
        let (state, _rx) = state(false);
        let post = |job: &str, body: serde_json::Value| {
            diagrams_result(Query(JobParams { job: job.into() }), State(state.clone()), Bytes::from(body.to_string()))
        };
        let ok = |pixels| serde_json::json!({ "png": STANDARD.encode(png(pixels)), "width": 200 });
        let none = serde_json::json!({});
        let sources = || vec!["a".to_string(), "b".to_string()];

        // 描けなかった図だけを、次のタブの結果で補う。すべて揃ったら、残りのタブは待たない
        let (ticket, rx) = state.diagram_jobs.add(sources(), 3).unwrap();
        assert_eq!(post(&ticket.id, serde_json::json!([ok(400), none])).await, StatusCode::NO_CONTENT);
        assert_eq!(post(&ticket.id, serde_json::json!([ok(800), ok(800)])).await, StatusCode::NO_CONTENT);
        assert_eq!(post(&ticket.id, serde_json::json!([ok(400), ok(400)])).await, StatusCode::NOT_FOUND);
        let drawn = rx.await.unwrap();
        let image = |pixels| Drawn::Image(Image { png: with_resolution(&png(pixels), 200).unwrap(), width: 200 });
        assert_eq!(drawn, [image(400), image(800)]);

        // どのタブも描けなければ、全員の返事で終わる（時間切れを待たない）
        let (ticket, rx) = state.diagram_jobs.add(sources(), 2).unwrap();
        for _ in 0..2 {
            assert_eq!(post(&ticket.id, serde_json::json!([none, none])).await, StatusCode::NO_CONTENT);
        }
        assert_eq!(post(&ticket.id, serde_json::json!([ok(400), ok(400)])).await, StatusCode::NOT_FOUND);
        assert_eq!(rx.await.unwrap(), [Drawn::Failed, Drawn::Failed]);
    }

    #[tokio::test]
    async fn keeps_what_arrived_before_the_timeout() {
        let (state, _rx) = state(false);
        let (ticket, mut rx) = state.diagram_jobs.add(vec!["a".into(), "b".into()], 2).unwrap();
        let params = Query(JobParams { job: ticket.id.clone() });
        diagrams_result(params, State(state.clone()), Bytes::from(r#"[{"invalid":true},{}]"#)).await;
        assert_eq!(ticket.wait(&mut rx).await.unwrap(), [Drawn::Invalid, Drawn::Failed]);
        assert!(state.diagram_jobs.lock().is_empty());
    }

    #[tokio::test]
    async fn embeds_what_a_tab_drew_and_reports_the_rest() {
        let (state, mut nvim) = state(false);
        let mut tab = state.tx.subscribe();
        let work = std::env::temp_dir().join(format!("mdp-diagrams-test-{}", std::process::id()));
        std::fs::create_dir_all(&work).unwrap();
        let answer = {
            let state = state.clone();
            tokio::spawn(async move {
                let msg: serde_json::Value = serde_json::from_str(&tab.recv().await.unwrap()).unwrap();
                let body = serde_json::json!([{ "png": STANDARD.encode(png(400)), "width": 200 }, { "invalid": true }]);
                let job = msg["job"].as_str().unwrap().to_string();
                diagrams_result(Query(JobParams { job }), State(state), Bytes::from(body.to_string())).await
            })
        };
        let md = "```wavedrom\na\n```\n\n```wavedrom\nbroken\n```\n";
        let out = embed(&state, &work, md, Target::Typst("/tmp/w".into())).await.unwrap();
        assert_eq!(answer.await.unwrap(), StatusCode::NO_CONTENT);
        assert_eq!(out, "![WaveDrom diagram](</tmp/w/nvim-md-preview-diagram-1.png>)<!-- -->\n\n```wavedrom\nbroken\n```\n");
        assert!(work.join("nvim-md-preview-diagram-1.png").exists());
        let (method, params) = nvim.try_recv().unwrap();
        assert_eq!(method, "nvim_notify");
        assert!(params[0].as_str().unwrap().contains("1 WaveDrom diagram was exported as code"));
        assert!(nvim.try_recv().is_err());
        std::fs::remove_dir_all(&work).unwrap();
    }

    #[tokio::test]
    async fn does_not_ask_tabs_in_lan_mode_or_without_diagrams() {
        let work = std::env::temp_dir();
        let (lan, _rx) = state(true);
        let mut tab = lan.tx.subscribe();
        assert_eq!(embed(&lan, &work, "```wavedrom\na\n```\n", Target::Typst(String::new())).await, None);
        assert!(tab.try_recv().is_err());

        let (local, mut nvim) = state(false);
        let mut tab = local.tx.subscribe();
        assert_eq!(embed(&local, &work, "```mermaid\na\n```\n", Target::PandocFile).await, None);
        assert!(tab.try_recv().is_err() && nvim.try_recv().is_err());
    }
}
