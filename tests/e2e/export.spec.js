// @ts-check
// DOCX・EPUB・HTML・Typst の出力に WaveDrom の図が入ることを確かめる。
// 変換ツールは、受け取った入力と引数を記録するだけの代役を使う（本物があれば、それでも確かめる）
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { test, expect, chromium } = require("@playwright/test");
const { startPreview } = require("./harness");

test.skip(process.platform === "win32", "the stand-in tools are shell scripts");

const F = "```";
const SIGNAL = '{ signal: [{ name: "クロック", wave: "p...." }] }';
const REG = '{ reg: [{ bits: 8, name: "opcode" }] }';
const ASSIGN = '{ assign: [["out", ["&", "a", "b"]]] }';
const block = (source, indent = "") => [`${F}wavedrom`, source, F].map((l) => indent + l).join("\n");
const NO_BROWSER = "/nonexistent/browser";

/** @type {Awaited<ReturnType<typeof startPreview>> | undefined} */
let pv;
let tools = "";
test.beforeEach(() => { tools = fs.mkdtempSync(path.join(os.tmpdir(), "mdp-tools-")); });
test.afterEach(async () => {
  await pv?.stop();
  pv = undefined;
  fs.rmSync(tools, { recursive: true, force: true });
});

// 入力の Markdown・Typst のソース・画像・引数を tools に残し、出力ファイルを作る
function standIn(name) {
  const file = path.join(tools, name);
  const parse = name === "pandoc"
    ? 'in="$1"; out="$3"'
    : 'for a; do in="$out"; out="$a"; done';
  fs.writeFileSync(file, `#!/bin/sh\n${parse}\ndir=$(dirname "$in")\ncp "$dir"/input.* "$dir"/*.png "${tools}/" 2>/dev/null\nprintf '%s\\n' "$@" > "${tools}/args"\necho done > "$out"\n`);
  fs.chmodSync(file, 0o755);
  return file;
}
// 引数を記録してブラウザを起動する。exec しないので、スクリプトを止めてもブラウザ本体は止まらない
function browserWrapper() {
  const wrapper = path.join(tools, "browser");
  fs.writeFileSync(wrapper, `#!/bin/sh\nprintf '%s\\n' "$@" > "${tools}/browser-args"\n"${process.env.MDP_TEST_BROWSER || chromium.executablePath()}" "$@"\n`);
  fs.chmodSync(wrapper, 0o755);
  return wrapper;
}
const recorded = (name) => fs.readFileSync(path.join(tools, name), "utf8");

async function start(doc, exportOptions = {}, options = {}) {
  pv = await startPreview({
    ...options,
    export: { pandoc_path: standIn("pandoc"), typst_path: standIn("typst"), pdf_engine: "typst", browser_path: NO_BROWSER, ...exportOptions },
  });
  fs.writeFileSync(path.join(pv.dir, "wave.md"), doc);
  return pv;
}
async function openDoc(p) {
  p.send(`:edit ${path.join(p.dir, "wave.md")}<CR>`);
  await expect.poll(() => p.expr("luaeval(\"require('md_preview')._sent_tick() == vim.api.nvim_buf_get_changedtick(0)\") .. expand('%:t')")).toBe("v:truewave.md");
}
async function exportAs(p, format) {
  const out = path.join(p.dir, `out.${format}`);
  p.send(`:MdPreviewExport ${format} ${out}<CR>`);
  await expect.poll(() => p.expr("execute('messages')"), { timeout: 40_000 }).toContain(`Saved: ${out}`);
  return out;
}
// 図を描くページは preview のタブとは別なので、最初にプレビューを開いておく
async function withTab(page, doc, exportOptions = {}, options = {}) {
  const p = await start(doc, exportOptions, options);
  await page.goto(p.url);
  await expect(page.locator("#content h1")).toBeVisible();
  await openDoc(p);
  return p;
}
function pngSize(file) {
  const png = fs.readFileSync(file);
  expect(png.subarray(1, 4).toString()).toBe("PNG");
  return { width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
}

test("leaves documents without diagrams as they are", async ({ page }) => {
  const doc = `# T\n\n${F}js\nmermaid();\n${F}\n\n![x](x.png)\n`;
  const p = await withTab(page, doc);
  const jobs = [];
  page.on("request", (r) => { if (r.url().includes("/diagrams")) jobs.push(r.url()); });
  const docx = await exportAs(p, "docx");
  // 送る内容は Neovim のバッファと同じ（最後の改行は付かない）
  expect(recorded("input.md").trimEnd()).toBe(doc.trimEnd());
  const args = recorded("args").trim().split("\n");
  expect(args.slice(1)).toEqual(["-o", expect.stringMatching(/output\.docx$/), "--from=markdown+gfm_auto_identifiers", expect.stringMatching(/^--resource-path=/)]);
  expect(fs.existsSync(docx)).toBe(true);
  await exportAs(p, "pdf");
  expect(recorded("input.typ")).not.toContain("nvim-md-preview-diagram-");
  expect(jobs).toEqual([]);
});

test("draws diagrams in the open preview for every format", async ({ page }) => {
  const doc = `# T\n\n${block(SIGNAL)}\n\n- item\n\n${block(REG, "  ")}\n\n> quote\n${block(ASSIGN, "> ")}\n\nend\n`;
  const p = await withTab(page, doc);

  await exportAs(p, "docx");
  const md = recorded("input.md");
  expect(md).not.toContain(F);
  expect(md).toMatch(/^!\[WaveDrom diagram\]\(<\/.*nvim-md-preview-diagram-1\.png>\)<!-- -->$/m);
  expect(md).toMatch(/^ {2}!\[WaveDrom diagram\]\(<\/.*-2\.png>\)/m);
  expect(md).toMatch(/^> !\[WaveDrom diagram\]\(<\/.*-3\.png>\)/m);
  for (const i of [1, 2, 3]) expect(pngSize(path.join(tools, `nvim-md-preview-diagram-${i}.png`)).width).toBeGreaterThan(100);

  await exportAs(p, "epub");
  expect(recorded("input.md")).toMatch(/-1\.png>\)\{width=\d+px\}/);

  await exportAs(p, "html");
  expect(recorded("input.md").match(/\(<data:image\/png;base64,[A-Za-z0-9+/=]+>\)\{width=\d+px\}/g)).toHaveLength(3);

  await exportAs(p, "pdf");
  expect(recorded("input.md")).toMatch(/\(<\/.+\/nvim-md-preview-diagram-1\.png>\)/);

  // バッファもプレビューも変わらず、図を描く iframe は残らない
  expect(p.expr("join(getline(1, '$'), \"\\n\")")).toBe(doc.trimEnd());
  await expect(page.locator("iframe")).toHaveCount(0, { timeout: 20_000 });
});

test("exports broken diagrams as code and says so once", async ({ page }) => {
  const p = await withTab(page, `# T\n\n${block("{ signal: [")}\n\n${block(SIGNAL)}\n\n${block("(() => { window.pwned = 1; return { signal: [] }; })()")}\n`);
  await exportAs(p, "docx");
  const md = recorded("input.md");
  expect(md).toContain(block("{ signal: ["));
  expect(md).toContain("window.pwned");
  expect(md.match(/!\[WaveDrom diagram\]/g)).toHaveLength(1);
  const messages = p.expr("execute('messages')");
  expect(messages.match(/WaveDrom diagrams? w/g)).toHaveLength(1);
  expect(messages).toContain("2 WaveDrom diagrams were exported as code");
});

test("draws a diagram once when several tabs are open", async ({ page, context }) => {
  const p = await withTab(page, `# T\n\n${block(SIGNAL)}\n`);
  const second = await context.newPage();
  await second.goto(p.url);
  await expect(second.locator("#content .wavedrom-block img")).toBeVisible();
  await exportAs(p, "docx");
  expect(recorded("input.md").match(/!\[WaveDrom diagram\]/g)).toHaveLength(1);
});

test("uses another tab when the first one cannot draw", async ({ page, context }) => {
  // 最初のタブ（とその iframe）は PNG を作れない。2 つ目のタブの返事は後から届く
  await page.addInitScript(() => { HTMLCanvasElement.prototype.toDataURL = () => { throw new Error("no canvas"); }; });
  const p = await withTab(page, `# T\n\n${block(SIGNAL)}\n`);
  const second = await context.newPage();
  await second.route("**/diagrams.js", async (route) => { await new Promise((r) => setTimeout(r, 1500)); await route.continue(); });
  await second.goto(p.url);
  await expect(second.locator("#content .wavedrom-block img")).toBeVisible();
  await exportAs(p, "docx");
  expect(recorded("input.md")).toContain("nvim-md-preview-diagram-1.png");
  expect(p.expr("execute('messages')")).not.toContain("exported as code");
});

test("uses a headless browser when no preview is open", async () => {
  const p = await start(`# T\n\n${block(SIGNAL)}\n`, { browser_path: process.env.MDP_TEST_BROWSER || chromium.executablePath() });
  await openDoc(p);
  await exportAs(p, "docx");
  expect(recorded("input.md")).toContain("nvim-md-preview-diagram-1.png");
  expect(pngSize(path.join(tools, "nvim-md-preview-diagram-1.png")).width).toBeGreaterThan(100);
});

test("stops a browser started by a wrapper script", async () => {
  const wrapper = browserWrapper();
  const p = await start(`# T\n\n${block(SIGNAL)}\n`, { browser_path: wrapper });
  await openDoc(p);
  await exportAs(p, "docx");
  expect(recorded("input.md")).toContain("nvim-md-preview-diagram-1.png");
  const work = path.dirname(recorded("browser-args").match(/--user-data-dir=(.+)/)[1]);
  expect(path.basename(work)).toMatch(/^nvim-md-preview-\d+-\d+$/);
  const running = () => {
    try { return execFileSync("pgrep", ["-f", path.basename(work)], { encoding: "utf8" }).trim(); } catch { return ""; }
  };
  await expect.poll(running).toBe("");
  expect(fs.existsSync(work)).toBe(false);
});

test("cleans up what an interrupted export left behind", async () => {
  const left = (age) => {
    const dir = path.join(os.tmpdir(), `nvim-md-preview-1-${Date.now()}${Math.floor(Math.random() * 1e6)}`);
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, "input.md"), "x");
    const time = Date.now() / 1000 - age;
    fs.utimesSync(dir, time, time);
    return dir;
  };
  const old = left(25 * 3600), recent = left(3600);
  try {
    const p = await start("# T\n");
    await openDoc(p);
    await exportAs(p, "docx");
    await expect.poll(() => fs.existsSync(old)).toBe(false);
    expect(fs.existsSync(recent)).toBe(true);
  } finally {
    for (const dir of [old, recent]) fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("uses only the headless browser in LAN mode", async ({ page }) => {
  const p = await start(`# T\n\n${block(SIGNAL)}\n`,
    { browser_path: process.env.MDP_TEST_BROWSER || chromium.executablePath() }, { host: "0.0.0.0" });
  const jobs = [];
  page.on("request", (r) => { if (r.url().includes("/diagrams")) jobs.push(r.url()); });
  const query = p.expr("luaeval(\"require('md_preview')._url()\")").split("?")[1];
  await page.goto(`${p.url}?${query}`);
  await expect(page.locator("#content h1")).toBeVisible();
  await openDoc(p);
  await exportAs(p, "docx");
  expect(recorded("input.md")).toContain("nvim-md-preview-diagram-1.png");
  expect(jobs).toEqual([]);
});

test("exports the code when nothing can draw diagrams", async () => {
  const doc = `# T\n\n${block(SIGNAL)}\n`;
  const p = await start(doc);
  await openDoc(p);
  await exportAs(p, "docx");
  expect(recorded("input.md").trimEnd()).toBe(doc.trimEnd());
  expect(p.expr("execute('messages')")).toContain("1 WaveDrom diagram was exported as code");
});

// 待ち受けるアドレスを指定すると、127.0.0.1 ではつながらない
const addresses = Object.values(os.networkInterfaces()).flat();
const HOSTS = {
  "a LAN address": addresses.find((a) => a.family === "IPv4" && !a.internal)?.address,
  "localhost": "localhost",
  "IPv6 loopback": addresses.find((a) => a.address === "::1")?.address,
  "all IPv6 addresses": addresses.some((a) => a.address === "::1") ? "::" : undefined,
};
for (const [name, host] of Object.entries(HOSTS)) {
  test(`opens, prints and draws diagrams when listening on ${name}`, async ({ page }) => {
    test.skip(!host, "this machine has no such address");
    const p = await start(`# T\n\n${block(SIGNAL)}\n`,
      { browser_path: browserWrapper(), pdf_engine: "browser" }, { host });
    await openDoc(p);
    const pdf = fs.readFileSync(await exportAs(p, "pdf"));
    expect(pdf.subarray(0, 5).toString()).toBe("%PDF-");
    // 画面なしのブラウザは、プロキシを通らない 127.0.0.1 につなぐ
    expect(recorded("browser-args")).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/print/m);
    // プレビューを開く前なので、画面なしのブラウザが描く
    await exportAs(p, "docx");
    expect(recorded("input.md")).toContain("nvim-md-preview-diagram-1.png");
    // 起動した後に設定が変わっても、待ち受けているアドレスのまま
    p.send(":lua require('md_preview').config.host = '192.0.2.1'<CR>");
    await expect.poll(() => p.expr("luaeval(\"require('md_preview').config.host\")")).toBe("192.0.2.1");
    expect(recorded("browser-args")).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/diagrams/m);
    await page.goto(p.expr("luaeval(\"require('md_preview')._url()\")"));
    await expect(page.locator("#content .wavedrom-block img")).toBeVisible();
    const messages = p.expr("execute('messages')");
    if (name === "a LAN address") expect(messages.match(/Open from your LAN:\s+(\S+)/)[1]).toContain(`http://${host}:`);
  });
}

const CLASHES = [
  ["0.0.0.0", "0.0.0.0", "127.0.0.1"],
  ["0.0.0.0", "0.0.0.0", HOSTS["a LAN address"]],
  ["::", HOSTS["all IPv6 addresses"], "::1"],
  ["::", HOSTS["all IPv6 addresses"], "0.0.0.0"],
];
for (const [name, host, at] of CLASHES) {
  const where = at === HOSTS["a LAN address"] ? "the LAN address" : at;
  test(`does not send the LAN token to another server on the same port (${name}, ${where})`, async ({ page }) => {
    test.skip(!host || !at, "this machine has no such address");
    const seen = [];
    const listen = (port, ip) => new Promise((resolve, reject) => {
      const s = http.createServer((req, res) => { seen.push(req.url); res.end("another server"); });
      s.once("error", reject);
      s.listen(port, ip, () => resolve(s));
    });
    // プレビューより先に動いているサーバー
    const before = await listen(0, at);
    /** @type {import("node:http").Server | undefined} */
    let after;
    try {
      const { port } = before.address();
      const p = await start("", {}, { host, port });
      const url = () => p.expr("luaeval(\"require('md_preview')._url()\")");
      expect(url()).toContain("token=");
      expect(new URL(url()).port).not.toBe(String(port));
      // 後から同じポートで待ち受けようとしても取れない
      const loopback = host === "::" ? "::1" : "127.0.0.1";
      const error = await listen(Number(new URL(url()).port), loopback).then((s) => { after = s; }, (e) => e);
      expect(["EADDRINUSE", "EACCES"]).toContain(error?.code);
      // Neovim が表示した LAN の URL も、プレビューにつながる
      await expect.poll(() => p.expr("execute('messages')")).toContain("Preview started");
      for (const lan of p.expr("execute('messages')").match(/http:\/\/\S+\?token=\S+/g) || []) {
        expect(await (await fetch(lan)).text()).not.toContain("another server");
      }
      await page.goto(url());
      await expect(page.locator("#content h1")).toHaveText(/Handbook/);
      expect(seen.filter((u) => u.includes("token="))).toEqual([]);
    } finally {
      before.close();
      after?.close();
    }
  });
}

test("opens its own server when the other localhost address is in use", async ({ page }) => {
  test.skip(!HOSTS["IPv6 loopback"], "this machine has no IPv6 loopback");
  const other = http.createServer((_, res) => res.end("another server"));
  await new Promise((resolve) => other.listen(0, "::1", () => resolve(undefined)));
  try {
    const { port } = /** @type {import("node:net").AddressInfo} */ (other.address());
    const p = await start("# T\n", { browser_path: browserWrapper(), pdf_engine: "browser" }, { host: "localhost", port });
    const url = () => p.expr("luaeval(\"require('md_preview')._url() or ''\")");
    await expect.poll(url).toContain(`http://127.0.0.1:${port}/`);
    await page.goto(url());
    await openDoc(p);
    await expect(page.locator("#content h1")).toHaveText("T");
    await exportAs(p, "pdf");
  } finally {
    await new Promise((resolve) => { other.closeAllConnections(); other.close(resolve); });
  }
});

// ── Mermaid と PlantUML ───────────────────────────────────────
const code = (lang, source, indent = "") => [F + lang, ...source.split("\n"), F].map((l) => indent + l).join("\n");
const FLOW = 'flowchart LR\n  A["開始"] --> B["終了"]';
const alts = () => [...recorded("input.md").matchAll(/!\[(\w+) diagram\]/g)].map((m) => m[1]);
const messages = (p) => p.expr("execute('messages')");

// 受け取ったソースを文字にして描く plantuml の代役。broken があれば、本物と同じく図を返して失敗で終わる
function plantumlStub() {
  const file = path.join(tools, "plantuml");
  fs.writeFileSync(file, [
    "#!/bin/sh",
    `echo run >> "${tools}/plantuml-runs"`,
    "src=$(tr '\\n' ' ')",
    'case "$src" in *nodot*) printf "<svg xmlns=\\"http://www.w3.org/2000/svg\\"><text>Dot Executable: null</text><text>No dot executable found</text><text>Cannot find Graphviz. You should try</text></svg>"; exit 0;; esac',
    `printf '<svg xmlns="http://www.w3.org/2000/svg" width="300" height="40"><text x="10" y="25">%s</text></svg>' "$src"`,
    'case "$src" in *broken*) exit 200;; esac',
    "",
  ].join("\n"), { mode: 0o755 });
  return file;
}

test("draws Mermaid and PlantUML in the open preview for every format", async ({ page }) => {
  const doc = `# T\n\n${code("mermaid", FLOW)}\n\n- item\n\n${code("plantuml", "Bob - Alice", "  ")}\n\n> quote\n${code("puml", "A - B", "> ")}\n\n${block(SIGNAL)}\n`;
  const p = await withTab(page, doc, {}, { plantuml_path: plantumlStub() });
  await page.evaluate(() => { if (document.documentElement.dataset.theme !== "dark") document.getElementById("themeBtn").click(); });
  const svg = page.locator("#content .mermaid-svg-wrap svg");
  await expect(svg).toBeVisible();
  const before = await svg.evaluate((el) => el.outerHTML);
  for (const format of ["docx", "epub", "html", "pdf"]) {
    await exportAs(p, format);
    expect(alts()).toEqual(["Mermaid", "PlantUML", "PlantUML", "WaveDrom"]);
    expect(recorded("input.md")).not.toContain(F);
  }
  expect(recorded("input.md")).toMatch(/^ {2}!\[PlantUML/m);
  expect(recorded("input.md")).toMatch(/^> !\[PlantUML/m);
  expect(pngSize(path.join(tools, "nvim-md-preview-diagram-1.png")).width).toBeGreaterThan(200);
  expect(pngSize(path.join(tools, "nvim-md-preview-diagram-2.png"))).toEqual({ width: 600, height: 80 });
  // 出力は明るい色で描き、暗いテーマのプレビューは変えない
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  expect(await svg.evaluate((el) => el.outerHTML)).toBe(before);
  const png = fs.readFileSync(path.join(tools, "nvim-md-preview-diagram-1.png")).toString("base64");
  const darkest = await page.evaluate(async (data) => {
    const img = new Image();
    img.src = "data:image/png;base64," + data;
    await img.decode();
    const canvas = document.createElement("canvas");
    canvas.width = img.width; canvas.height = img.height;
    const ctx = canvas.getContext("2d");
    ctx.drawImage(img, 0, 0);
    // 左の箱の中の、文字にかからない所
    return [...ctx.getImageData(40, img.height / 2, 1, 1).data];
  }, png);
  expect(Math.min(...darkest)).toBeGreaterThan(200);
  expect(messages(p)).not.toContain("exported as code");
});

test("exports broken Mermaid and PlantUML as code", async ({ page }) => {
  const doc = `# T\n\n${code("mermaid", "flowchart LR\n  A --> --> [")}\n\n${code("mermaid", FLOW)}\n\n${code("plantuml", "broken")}\n\n${code("plantuml", "A - B")}\n`;
  const p = await withTab(page, doc, {}, { plantuml_path: plantumlStub() });
  await exportAs(p, "docx");
  expect(alts()).toEqual(["Mermaid", "PlantUML"]);
  expect(recorded("input.md")).toContain("A --> --> [");
  expect(recorded("input.md")).toContain(code("plantuml", "broken"));
  expect(messages(p).match(/exported as code/g)).toHaveLength(1);
  expect(messages(p)).toContain("2 diagrams were exported as code. Check the source");
});

test("tells when Graphviz is missing, and tries again on the next export", async ({ page }) => {
  const p = await withTab(page, `# T\n\n${code("puml", "nodot")}\n`, {}, { plantuml_path: plantumlStub() });
  await exportAs(p, "docx");
  expect(alts()).toEqual([]);
  expect(messages(p)).toContain("1 PlantUML diagram was exported as code. PlantUML needs Graphviz");
  const runs = () => fs.readFileSync(path.join(tools, "plantuml-runs"), "utf8").match(/run/g).length;
  const before = runs();
  await exportAs(p, "epub");
  expect(runs()).toBe(before + 1);
});

test("exports Mermaid with external images as code", async ({ page }) => {
  const gif = "data:image/gif;base64,R0lGODlhAQABAAAAACwAAAAAAQABAAA=";
  const node = (img) => `flowchart LR\n  A@{ img: "${img}", label: "x", w: 60, h: 60 } --> B`;
  await page.route("https://example.invalid/ok.gif", (route) => route.fulfill({ contentType: "image/gif", body: Buffer.from(gif.split(",")[1], "base64") }));
  const p = await withTab(page, ["# T", code("mermaid", node("https://example.invalid/ok.gif")), code("mermaid", node("https://example.invalid/missing.gif")),
    code("mermaid", "flowchart LR\n  A[\"<img src='https://example.invalid/ok.gif' width='40' />\"] --> B"), code("mermaid", node(gif)), ""].join("\n\n"));
  await exportAs(p, "docx");
  expect(alts()).toEqual(["Mermaid"]);
  expect(recorded("input.md").match(/example\.invalid/g)).toHaveLength(3);
  expect(messages(p)).toContain("3 Mermaid diagrams were exported as code. Diagrams that load images");
});

test("draws Mermaid without HTML labels where the browser cannot make a PNG of them", async ({ page }) => {
  await page.addInitScript(() => {
    const draw = CanvasRenderingContext2D.prototype.drawImage;
    CanvasRenderingContext2D.prototype.drawImage = function (img, ...rest) {
      if (decodeURIComponent(img.src).includes("<foreignObject")) throw new DOMException("tainted", "SecurityError");
      return draw.call(this, img, ...rest);
    };
  });
  const forced = '%%{init: {"htmlLabels": true, "flowchart": {"htmlLabels": true}}}%%\n' + FLOW;
  const p = await withTab(page, `# T\n\n${code("mermaid", FLOW)}\n\n${code("mermaid", forced)}\n`);
  await exportAs(p, "docx");
  expect(alts()).toEqual(["Mermaid", "Mermaid"]);
});

test("draws Mermaid and PlantUML with a headless browser", async () => {
  const p = await start(`# T\n\n${code("mermaid", FLOW)}\n\n${code("puml", "A - B")}\n`,
    { browser_path: process.env.MDP_TEST_BROWSER || chromium.executablePath() }, { plantuml_path: plantumlStub() });
  await openDoc(p);
  await exportAs(p, "docx");
  expect(alts()).toEqual(["Mermaid", "PlantUML"]);
});

test("does not run plantuml when nothing can draw diagrams", async () => {
  const p = await start(`# T\n\n${code("puml", "A - B")}\n`, {}, { plantuml_path: plantumlStub() });
  await openDoc(p);
  await exportAs(p, "docx");
  expect(recorded("input.md")).toContain(code("puml", "A - B"));
  expect(fs.existsSync(path.join(tools, "plantuml-runs"))).toBe(false);
  expect(messages(p)).toContain("1 PlantUML diagram was exported as code");
});

test("reads diagrams from the PlantUML server when it allows that", async ({ page }) => {
  const state = { cors: true, status: 200 };
  const urls = [];
  const server = http.createServer((req, res) => {
    urls.push(req.url);
    res.writeHead(state.status, { "content-type": "image/svg+xml", ...(state.cors ? { "access-control-allow-origin": "*" } : {}) });
    res.end('<svg xmlns="http://www.w3.org/2000/svg" width="200" height="50"><rect width="200" height="50"/></svg>');
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(undefined)));
  try {
    const { port } = /** @type {import("node:net").AddressInfo} */ (server.address());
    const p = await withTab(page, `# T\n\n${code("puml", "A - B")}\n`, {},
      { plantuml_path: plantumlStub(), plantuml_server: `http://127.0.0.1:${port}/plantuml` });
    await exportAs(p, "docx");
    expect(alts()).toEqual(["PlantUML"]);
    expect(pngSize(path.join(tools, "nvim-md-preview-diagram-1.png"))).toEqual({ width: 400, height: 100 });
    // 文法の誤りは 400 で返る
    state.status = 400;
    await exportAs(p, "epub");
    expect(alts()).toEqual([]);
    expect(messages(p)).toContain("Check the source");
    // ほかのサイトに読ませないサーバー
    Object.assign(state, { status: 200, cors: false });
    await exportAs(p, "html");
    expect(alts()).toEqual([]);
    expect(messages(p)).toContain(":checkhealth md_preview");
    expect(urls.every((u) => /^\/plantuml\/svg\/[\w-]+$/.test(u))).toBe(true);
    expect(fs.existsSync(path.join(tools, "plantuml-runs"))).toBe(false);
  } finally {
    await new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); });
  }
});

// ── 本物の pandoc / Typst ─────────────────────────────────────
const which = (name) => {
  try { return execFileSync("sh", ["-c", `command -v ${name}`], { encoding: "utf8" }).trim(); } catch { return ""; }
};
const PANDOC = process.env.MDP_TEST_PANDOC || which("pandoc");
const TYPST = process.env.MDP_TEST_TYPST || which("typst");
const REAL = `# T\n\n${block(SIGNAL)}\n\n- item\n\n${block(REG, "  ")}\n\n> quote\n${block(ASSIGN, "> ")}\n\nend\n`;

test("puts the diagrams into real DOCX, EPUB and HTML files", async ({ page }) => {
  test.skip(!PANDOC, "pandoc is not installed");
  const p = await withTab(page, REAL, { pandoc_path: PANDOC });
  const list = (file) => execFileSync("unzip", ["-l", file], { encoding: "utf8" });
  expect(list(await exportAs(p, "docx")).match(/word\/media\/.*\.png/g)).toHaveLength(3);
  expect(list(await exportAs(p, "epub")).match(/media\/.*\.png/g)).toHaveLength(3);
  const html = fs.readFileSync(await exportAs(p, "html"), "utf8");
  await page.goto("about:blank");
  await page.setContent(html);
  const imgs = page.locator('img[alt="WaveDrom diagram"]');
  await expect(imgs).toHaveCount(3);
  for (const img of await imgs.all()) expect(await img.evaluate((el) => el.naturalWidth)).toBeGreaterThan(100);
  await expect(page.locator("li img")).toHaveCount(1);
  await expect(page.locator("blockquote img")).toHaveCount(1);
  await expect(page.locator("figcaption")).toHaveCount(0);
});

test("puts the diagrams into a real Typst PDF", async ({ page }) => {
  test.skip(!TYPST, "Typst is not installed");
  const template = path.join(tools, "report.typ");
  fs.writeFileSync(template, "#let template(doc) = { set page(paper: \"a5\"); doc }\n");
  // 図と同じ形の名前の画像も、文書の隣から読む
  const p = await withTab(page, `${REAL}\n![logo](nvim-md-preview-diagram-1.png)\n`, { typst_path: TYPST, template });
  fs.writeFileSync(path.join(p.dir, "nvim-md-preview-diagram-1.png"), Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGP4z8AARAwQCgAf7gP9i18U1AAAAABJRU5ErkJggg==", "base64"));
  const pdf = fs.readFileSync(await exportAs(p, "pdf"), "latin1");
  expect((pdf.match(/\/Subtype\s*\/Image/g) || []).length).toBeGreaterThanOrEqual(4);
});
