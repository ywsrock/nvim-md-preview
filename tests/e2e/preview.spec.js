// @ts-check
// プレビューの動作をブラウザで確かめる。各テストは headless の Neovim でプレビューを起動し、
// Neovim を操作しながら画面を確認する
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { test, expect } = require("@playwright/test");
const { startPreview } = require("./harness");

/** @type {Awaited<ReturnType<typeof startPreview>>} */
let pv;

test.afterEach(async () => {
  await pv?.stop();
  pv = undefined;
});

test("renders Markdown, Mermaid, math, callouts and code", async ({ page }) => {
  pv = await startPreview();
  await page.goto(pv.url);
  const content = page.locator("#content");
  await expect(content.locator("h1")).toHaveText(/Handbook/);
  await expect(content.locator(".mermaid-svg-wrap svg")).toBeVisible();
  await expect(content.locator(".katex").first()).toBeVisible();
  await expect(content.locator("table td").first()).toHaveText("alpha");
  await expect(content.locator("code.hljs.language-rust")).toBeVisible();
  // Tip の callout は GitHub の緑（ライト #1a7f37 / ダーク #3fb950）
  const tip = content.locator(".markdown-alert-tip");
  await expect(tip).toBeVisible();
  const color = await tip.evaluate((el) => getComputedStyle(el).borderLeftColor);
  expect(["rgb(26, 127, 55)", "rgb(63, 185, 80)"]).toContain(color);
});

test("updates while typing in Neovim", async ({ page }) => {
  pv = await startPreview();
  await page.goto(pv.url);
  await expect(page.locator("#content h1")).toBeVisible();
  pv.send("3GA Typed from Neovim.<Esc>");
  await expect(page.locator("#content")).toContainText("Typed from Neovim.");
});

test("scrolls with the cursor and jumps to the clicked line", async ({ page }) => {
  pv = await startPreview({ git_diff: false });
  await page.goto(pv.url);
  await expect(page.locator("#content h1")).toBeVisible();

  pv.send("G");
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(500);

  // プレビューの段落をクリックすると、Neovim のカーソルがその行へ移る
  pv.send("gg");
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBeLessThan(50);
  const target = page.locator("#content p", { hasText: "Body of section 3 with" });
  await target.scrollIntoViewIfNeeded();
  await target.click();
  const expected = pv.expr('search("Body of section 3 with", "nw")');
  await expect.poll(() => pv.expr('line(".")')).toBe(expected);
});

test("keeps the toolbar visible on long documents", async ({ page }) => {
  pv = await startPreview();
  await page.goto(pv.url);
  await expect(page.locator("#content h1")).toBeVisible();
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  const top = await page.locator("header").evaluate((el) => el.getBoundingClientRect().top);
  expect(top).toBe(0);
});

test("styles content in presentation mode", async ({ page }) => {
  pv = await startPreview();
  await page.goto(pv.url);
  await expect(page.locator("#content .markdown-alert-tip")).toBeVisible();
  await page.locator("#slidesBtn").click();
  const slideTip = page.locator("#slideBody .markdown-alert-tip");
  await expect(slideTip).toBeVisible();
  const inContent = await page.locator("#content .markdown-alert-tip")
    .evaluate((el) => getComputedStyle(el).borderLeftColor);
  // 起動直後の再描画でスライドが作り直されることがあるので、値が出そろうまで待つ
  await expect.poll(() => slideTip.evaluate((el) => getComputedStyle(el).borderLeftColor)).toBe(inContent);
});

test("searches the page", async ({ page }) => {
  pv = await startPreview();
  await page.goto(pv.url);
  await expect(page.locator("#content h1")).toBeVisible();
  await expect(page.locator("#searchBar")).toBeHidden();
  await page.locator("#searchBtn").click();
  await page.locator("#searchInput").fill("section 12");
  await expect(page.locator("mark.search-hit").first()).toBeVisible();
  await expect(page.locator("#searchCount")).toHaveText(/^1 \/ \d+$/);
});

test("shows Git changes against HEAD", async ({ page }) => {
  pv = await startPreview();
  await page.goto(pv.url);
  await expect(page.locator("#content h1")).toBeVisible();
  pv.send(":3s/the \\*\\*service\\*\\*/the **whole service**/<CR>");
  await expect(page.locator("ins.diff-w")).toContainText("whole");
  await expect(page.locator("#diffSummary")).toHaveText(/1 change vs HEAD/);
  pv.send(":MdPreviewDiff off<CR>");
  await expect(page.locator("#diffNav")).toBeHidden();
  await expect(page.locator("ins.diff-w")).toHaveCount(0);
});

test("limits the Export menu to export.formats", async ({ page }) => {
  pv = await startPreview({ export: { formats: ["pdf", "html"] } });
  await page.goto(pv.url);
  await expect(page.locator("#content h1")).toBeVisible();
  await page.locator("#exportBtn").click();
  const visible = page.locator("#exportMenu [data-format]:visible");
  await expect(visible).toHaveCount(2);
  await expect(visible.nth(0)).toHaveAttribute("data-format", "pdf");
  await expect(visible.nth(1)).toHaveAttribute("data-format", "html");
});

test("downloads the Markdown export", async ({ page }) => {
  pv = await startPreview();
  await page.goto(pv.url);
  await expect(page.locator("#content h1")).toBeVisible();
  await page.locator("#exportBtn").click();
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    page.locator('#exportMenu [data-format="markdown"]').click(),
  ]);
  expect(download.suggestedFilename()).toBe("doc.md");
});

test("rejects other sites and paths outside the document folder", async ({ request }) => {
  pv = await startPreview();
  const crossOrigin = await request.get(pv.url + "export?format=markdown", {
    headers: { Origin: "http://evil.example" },
  });
  expect(crossOrigin.status()).toBe(403);
  const absolute = await request.get(pv.url + "assets?p=/etc/hosts");
  expect(absolute.status()).toBe(403);
  const rebinding = await request.get(pv.url, { headers: { Host: "evil.example" } });
  expect(rebinding.status()).toBe(403);
});

test("exports a PDF that looks like the preview", async () => {
  // MDP_TEST_BROWSER で印刷に使うブラウザを指定できる（例: Playwright の chrome-headless-shell）
  const browser = process.env.MDP_TEST_BROWSER;
  pv = await startPreview(browser ? { export: { browser_path: browser } } : {});
  test.skip(pv.expr('luaeval("require(\'md_preview\')._pdf_engine()")') !== "browser",
    "no Chrome, Edge, Brave or Chromium on this machine");

  const out = path.join(pv.dir, "out.pdf");
  pv.send(`:MdPreviewExport pdf ${out}<CR>`);
  await expect.poll(() => (fs.existsSync(out) ? fs.statSync(out).size : 0), { timeout: 90_000 }).toBeGreaterThan(10_000);
  const pdf = fs.readFileSync(out);
  expect(pdf.subarray(0, 5).toString()).toBe("%PDF-");
  // 数式が KaTeX で描画されていれば、KaTeX のフォントが埋め込まれる（Typst の出力では元のテキストのまま）
  expect(pdf.includes("KaTeX")).toBe(true);
});

test("highlights Verilog and SystemVerilog", async ({ page }) => {
  const code = "always_ff @(posedge clk or negedge rst_n)\nbegin\n    edge_gap <= 10'd0;\nend\n";
  pv = await startPreview({}, "hdl.md");
  fs.writeFileSync(path.join(pv.dir, "hdl.md"),
    ["systemverilog", "verilog", "sv", ""].map((l) => "```" + l + "\n" + code + "```\n").join("\n"));
  pv.send(":edit!<CR>");
  await page.goto(pv.url);
  const blocks = page.locator("#content pre code");
  await expect(blocks).toHaveCount(4);
  for (let i = 0; i < 3; i++) {
    await expect(blocks.nth(i).locator(".hljs-keyword").first()).toHaveText("always_ff");
    await expect(blocks.nth(i).locator(".hljs-number")).toHaveText("10'd0");
  }
  // 言語名のないコードは Verilog と判定しない
  await expect(blocks.nth(3)).not.toHaveClass(/verilog/);

  // .sv ファイル（Neovim の filetype は systemverilog）
  fs.writeFileSync(path.join(pv.dir, "gap.sv"), code);
  pv.send(`:edit ${path.join(pv.dir, "gap.sv")}<CR>`);
  await expect(page.locator("#content .code-view .hljs-keyword").first()).toHaveText("always_ff");
});

test("shows other files as highlighted code with line numbers", async ({ page }) => {
  pv = await startPreview({}, "app.lua");
  await page.goto(pv.url);
  const view = page.locator("#content .code-view");
  await expect(view).toBeVisible();
  await expect(view.locator(".cv-line")).toHaveCount(Number(pv.expr('line("$")')));
  await expect(view.locator(".hljs-keyword").first()).toBeVisible();
  // 複数行にまたがるコメントは、どの行でもコメントの色になる
  await expect(view.locator(".cv-line").nth(3).locator(".hljs-comment")).toHaveText("that spans lines ]]");
  // Markdown 専用の機能は隠れる
  for (const id of ["#tocBtn", "#slidesBtn", "#printBtn", "#exportBtn"]) await expect(page.locator(id)).toBeHidden();
  // クリックした行へ Neovim のカーソルが移る
  await view.locator(".cv-line").nth(6).click();
  await expect.poll(() => pv.expr('line(".")')).toBe("7");
});

test("marks changed lines of code against HEAD", async ({ page }) => {
  pv = await startPreview({}, "app.lua");
  await page.goto(pv.url);
  await expect(page.locator("#content .code-view")).toBeVisible();
  pv.send(':%s/"hello, "/"hi, "/<CR>');
  await expect(page.locator(".cv-line.diff-mod")).toHaveCount(1);
  await expect(page.locator(".diff-ghost summary")).toContainText('return "hello, " .. name');
  await expect(page.locator("#diffSummary")).toHaveText(/1 change vs HEAD/);
});

test("does not follow buffers that cannot be previewed", async ({ page }) => {
  pv = await startPreview({ filetypes: ["markdown"] });
  await page.goto(pv.url);
  await expect(page.locator("#content h1")).toBeVisible();
  // filetypes に無い種類のファイルと、ヘルプの画面では切り替わらない
  pv.send(":e app.lua<CR>");
  pv.send(":help<CR>");
  await page.waitForTimeout(800);
  await expect(page.locator("#title")).toHaveText("doc.md");
  await expect(page.locator("#content .code-view")).toHaveCount(0);
});

// 文書の末尾に PlantUML のコードブロックを足す
const addPlantuml = (pv) =>
  pv.send(`:call append(line('$'), ['\`\`\`plantuml', 'Bob -> Alice : hello', '\`\`\`'])<CR>`);

test("renders PlantUML with the local command", async ({ page }) => {
  test.skip(process.platform === "win32", "uses a shell script in place of plantuml");
  // 本物の plantuml の代わりに、受け取ったソースを文字にした SVG を返すスクリプトを使う
  const bin = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "mdp-puml-"));
  const stub = path.join(bin, "plantuml");
  fs.writeFileSync(stub, [
    "#!/bin/sh",
    `printf '<svg xmlns="http://www.w3.org/2000/svg" width="300" height="40"><text x="10" y="25">'`,
    "tr '\\n' ' '",
    "printf '</text></svg>'",
    "",
  ].join("\n"), { mode: 0o755 });
  try {
    pv = await startPreview({ plantuml_path: stub });
    await page.goto(pv.url);
    await expect(page.locator("#content h1")).toBeVisible();
    addPlantuml(pv);
    const img = page.locator("#content .plantuml-block img");
    await expect(img).toBeVisible();
    expect(await img.evaluate((el) => el.naturalWidth)).toBe(300);
    // @startuml / @enduml を補ってから plantuml に渡している
    const src = decodeURIComponent(await img.getAttribute("src") ?? "");
    expect(src).toContain("@startuml Bob -> Alice : hello @enduml");
  } finally {
    fs.rmSync(bin, { recursive: true, force: true });
  }
});

test("uses the PlantUML server only when it is set", async ({ page }) => {
  pv = await startPreview({ plantuml_path: "/nonexistent/plantuml", plantuml_server: "http://127.0.0.1:9/plantuml/" });
  await page.goto(pv.url);
  await expect(page.locator("#content h1")).toBeVisible();
  addPlantuml(pv);
  const img = page.locator("#content .plantuml-block img");
  await expect(img).toHaveAttribute("src", /^http:\/\/127\.0\.0\.1:9\/plantuml\/svg\/[0-9A-Za-z_-]+$/);
});

test("shows PlantUML source and a hint without plantuml", async ({ page }) => {
  pv = await startPreview({ plantuml_path: "/nonexistent/plantuml" });
  await page.goto(pv.url);
  await expect(page.locator("#content h1")).toBeVisible();
  addPlantuml(pv);
  const block = page.locator("#content .plantuml-block");
  await expect(block.locator(".plantuml-source")).toHaveText(/Bob -> Alice : hello/);
  await expect(block.locator(".plantuml-error")).toContainText("plantuml_server");
  await expect(block.locator("img")).toHaveCount(0);
});

test("renders PlantUML with plantuml from PATH", async ({ page }) => {
  // plantuml -version の終了コードは版によって 0 でないことがあるので、起動できるかだけを見る
  const found = !require("node:child_process").spawnSync("plantuml", ["-version"], { stdio: "ignore" }).error;
  test.skip(!found, "plantuml is not installed");
  pv = await startPreview();
  await page.goto(pv.url);
  await expect(page.locator("#content h1")).toBeVisible();
  addPlantuml(pv);
  const img = page.locator("#content .plantuml-block img");
  await expect(img).toBeVisible({ timeout: 30_000 });
  expect(await img.evaluate((el) => el.naturalWidth)).toBeGreaterThan(50);
  expect(decodeURIComponent(await img.getAttribute("src") ?? "")).toContain("Alice");
});

// 文書の末尾に WaveDrom のコードブロックを足す（lines は Vim の '...' に入れるので ' を含めない）
const addWavedrom = (pv, ...lines) =>
  pv.send(`:call append(line('$'), ['', '\`\`\`wavedrom', ${lines.map((l) => `'${l}'`).join(", ")}, '\`\`\`'])<CR>`);
const WAVE = '{ signal: [{ name: "clk", wave: "p...." }, { name: "data", wave: "x.34x", data: ["A", "B"] }] }';

test("renders WaveDrom and loads it only when it is used", async ({ page }) => {
  const libs = [];
  page.on("request", (r) => { if (/\/lib\/(wavedrom|json5)/.test(r.url())) libs.push(new URL(r.url()).pathname); });
  pv = await startPreview();
  await page.goto(pv.url);
  await expect(page.locator("#content .mermaid-svg-wrap svg")).toBeVisible();
  const labelFont = () => page.locator("#content .mermaid-svg-wrap svg").evaluate((el) =>
    [el, ...el.querySelectorAll("text,span,p")].map((n) => getComputedStyle(n).font).join("|"));
  const before = await labelFont();
  expect(libs).toEqual([]);

  addWavedrom(pv, WAVE);
  addWavedrom(pv, '{ reg: [{ bits: 7, name: "opcode" }, { bits: 5, name: "rd" }] }');
  addWavedrom(pv, '{ assign: [["out", ["&", "a", "b"]]] }');
  const imgs = page.locator("#content .wavedrom-block img");
  await expect(imgs).toHaveCount(3);
  for (const img of await imgs.all()) expect(await img.evaluate((el) => el.naturalWidth)).toBeGreaterThan(50);
  expect(libs.sort()).toEqual(["/lib/json5.min.js", "/lib/wavedrom.min.js"]);
  // WaveDrom の CSS はページや他の図に影響しない
  expect(await labelFont()).toBe(before);

  // 印刷用のページ（PDF）にも図が入る
  await page.goto(pv.url + "print");
  await expect(page.locator("#content .wavedrom-block img")).toHaveCount(3);
});

test("shows WaveDrom source on errors and never runs it as JavaScript", async ({ page }) => {
  pv = await startPreview();
  await page.goto(pv.url);
  await expect(page.locator("#content h1")).toBeVisible();
  addWavedrom(pv, "{ signal: [");
  addWavedrom(pv, "{ name: 1 }");
  addWavedrom(pv, "(() => { window.pwned = 1; return { signal: [] }; })()");
  addWavedrom(pv, WAVE);
  // 壊れた図があっても、ほかの図は描かれる
  await expect(page.locator("#content .wavedrom-block img")).toHaveCount(1);
  const errors = page.locator("#content .wavedrom-errored");
  await expect(errors).toHaveCount(3);
  await expect(errors.nth(0).locator(".wavedrom-source")).toHaveText(/\{ signal: \[/);
  await expect(errors.nth(0).locator(".wavedrom-error")).toContainText("JSON5");
  await expect(errors.nth(1).locator(".wavedrom-error")).toContainText("signal");
  expect(await page.evaluate(() => "pwned" in window)).toBe(false);
});

test("scrolls wide WaveDrom diagrams and fits them in slides", async ({ page }) => {
  pv = await startPreview();
  await page.goto(pv.url);
  await expect(page.locator("#content h1")).toBeVisible();
  addWavedrom(pv, `{ signal: [{ name: "clk", wave: "p${".".repeat(60)}" }] }`);
  const block = page.locator("#content .wavedrom-block");
  await expect(block.locator("img")).toBeVisible();
  const size = await block.evaluate((el) => {
    const img = el.querySelector("img");
    const wrap = el.querySelector(".wavedrom-wrap");
    return { box: wrap.clientWidth, scroll: wrap.scrollWidth, shown: img.clientWidth, natural: img.naturalWidth };
  });
  expect(size.shown).toBe(size.natural);
  expect(size.scroll).toBeGreaterThan(size.box);
  // 追加した図は Git 差分の色が付くが、台紙は白いまま
  await expect(block).toHaveClass(/diff-add/);
  await expect(block.locator(".wavedrom-wrap")).toHaveCSS("background-color", "rgb(255, 255, 255)");

  await page.locator("#slidesBtn").click();
  await page.keyboard.press("End");
  const slide = page.locator("#slideBody .wavedrom-wrap");
  await expect(slide.locator("img")).toBeVisible();
  expect(await slide.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
});

test("opens WaveDrom diagrams full screen with zoom and SVG export", async ({ page }) => {
  pv = await startPreview();
  await page.goto(pv.url);
  await expect(page.locator("#content h1")).toBeVisible();
  addWavedrom(pv, WAVE);
  const block = page.locator("#content .wavedrom-block");
  await block.locator("img").hover();
  await block.getByTitle("Full screen").click();
  const img = page.locator("#overlay.active #overlay-panzoom-inner img");
  await expect(img).toBeVisible();
  const width = async () => (await img.boundingBox())?.width ?? 0;
  const fit = await width();
  expect(fit).toBeGreaterThan(await img.evaluate((el) => el.naturalWidth));
  await page.locator("#ovZoomIn").click();
  expect(await width()).toBeGreaterThan(fit * 1.1);
  const [download] = await Promise.all([page.waitForEvent("download"), page.locator("#ovExport").click()]);
  expect(fs.readFileSync(await download.path(), "utf8")).toMatch(/^<svg[\s\S]*clk/);
  await page.keyboard.press("Escape");
  await expect(page.locator("#overlay")).toBeHidden();
});

test("keeps inline code with a diagram language as code", async ({ page }) => {
  pv = await startPreview();
  await page.goto(pv.url);
  await expect(page.locator("#content h1")).toBeVisible();
  const inline = ["wavedrom", "mermaid", "plantuml"].map((l) => `<lt>code class="language-${l}">${l}-x<lt>/code>`).join(" ");
  pv.send(`:call append(line('$'), ['', 'Inline ${inline}', '', 'After inline'])<CR>`);
  await expect(page.locator("#content")).toContainText("After inline");
  await expect(page.locator("#content p code.language-wavedrom")).toHaveText("wavedrom-x");
});

test("draws WaveDrom on the next update when its library could not be loaded", async ({ page }) => {
  pv = await startPreview();
  await page.route("**/lib/wavedrom.min.js", (r) => r.abort());
  await page.goto(pv.url);
  await expect(page.locator("#content h1")).toBeVisible();
  addWavedrom(pv, WAVE);
  await expect(page.locator("#content .wavedrom-error")).toContainText("Cannot load");
  await page.unroute("**/lib/wavedrom.min.js");
  pv.send(":call append(line('$'), ['', 'Later text'])<CR>");
  await expect(page.locator("#content .wavedrom-block img")).toBeVisible();
  await expect(page.locator("#content .wavedrom-errored")).toHaveCount(0);
});

test("shows a diagram added while slides are open", async ({ page }) => {
  pv = await startPreview();
  await page.goto(pv.url);
  await expect(page.locator("#content h1")).toBeVisible();
  await page.locator("#slidesBtn").click();
  await page.keyboard.press("End");
  addWavedrom(pv, WAVE);
  await expect(page.locator("#slideBody .wavedrom-block img")).toBeVisible();
});

const F = "```";
// text をコミット済みの文書として開く
const openCommitted = (pv, text) => {
  const file = path.join(pv.dir, "wave.md");
  fs.writeFileSync(file, text);
  const git = (...args) => execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", ...args], { cwd: pv.dir });
  git("add", "wave.md");
  git("commit", "-qm", "wave");
  pv.send(`:edit ${file}<CR>`);
};

test("does not mark an unchanged diagram next to a changed paragraph", async ({ page }) => {
  pv = await startPreview();
  await page.goto(pv.url);
  await expect(page.locator("#content h1")).toBeVisible();
  openCommitted(pv, `# Wave\n\nThe first text\n${F}wavedrom\n${WAVE}\n${F}\n${F}mermaid\nflowchart LR\n  A --> B\n${F}\n`);
  await expect(page.locator("#content h1")).toHaveText(/Wave/);
  await expect(page.locator("#content .wavedrom-block img")).toBeVisible();
  await expect(page.locator("#content .mermaid-svg-wrap svg")).toBeVisible();
  pv.send(":3s/first/second/<CR>");
  await expect(page.locator("#content ins.diff-w")).toContainText("second");
  await expect(page.locator("#diffSummary")).toHaveText(/1 change vs HEAD/);
  await expect(page.locator("#content .diff-ghost")).toHaveCount(0);
});

test("marks a diagram when only its language changes", async ({ page }) => {
  pv = await startPreview();
  await page.goto(pv.url);
  await expect(page.locator("#content h1")).toBeVisible();
  openCommitted(pv, `# Wave\n\n${F}mermaid\nflowchart LR\n  A --> B\n${F}\n`);
  await expect(page.locator("#content h1")).toHaveText(/Wave/);
  await expect(page.locator("#content .mermaid-svg-wrap svg")).toBeVisible();
  pv.send(":3s/mermaid/plantuml/<CR>");
  await expect(page.locator("#content .plantuml-block")).toBeVisible();
  await expect(page.locator("#diffSummary")).toHaveText(/1 change vs HEAD/);
  await expect(page.locator("#content .diff-ghost-mod")).toHaveCount(1);
});

test("opens its own server and refuses a URL meant for another preview", async ({ page }) => {
  pv = await startPreview();
  // ブラウザを開く代わりに URL を記録する
  pv.send(":lua require('md_preview')._open_browser = function(u) vim.g.mdp_url = u end<CR>");
  pv.send(`:lua require('md_preview').config.auto_open = true; require('md_preview')._on_ready(${new URL(pv.url).port})<CR>`);
  await expect.poll(() => pv.expr("get(g:, 'mdp_url', '')")).toMatch(/\/\?instance=[0-9a-f]+$/);
  const own = pv.expr("g:mdp_url");
  await page.goto(own);
  await expect(page.locator("#content h1")).toHaveText(/Handbook/);

  const other = own.replace(/instance=[0-9a-f]+/, "instance=0000");
  const res = await page.goto(other);
  expect(res?.status()).toBe(409);
  await expect(page.locator("h1")).toHaveText("Another preview is using this port");
});

test("opens the browser again when the preview is started again", async ({ page }) => {
  pv = await startPreview();
  await page.goto(pv.url);
  await expect(page.locator("#content h1")).toBeVisible();
  // ブラウザのタブを閉じたあと、サーバーは動いたまま :MdPreview をもう一度実行する
  await page.goto("about:blank");
  pv.send(":lua require('md_preview')._open_browser = function(u) vim.g.mdp_url = u end<CR>");
  pv.send(":lua require('md_preview').config.auto_open = true<CR>");
  pv.send(":MdPreview<CR>");
  await expect.poll(() => pv.expr("get(g:, 'mdp_url', '')")).toMatch(/\/\?instance=[0-9a-f]+$/);
  await page.goto(pv.expr("g:mdp_url"));
  await expect(page.locator("#content h1")).toHaveText(/Handbook/);
});

test("keeps running while front matter is being typed", async ({ page }) => {
  pv = await startPreview();
  await page.goto(pv.url);
  await expect(page.locator("#content h1")).toBeVisible();
  // 文書の先頭に "---" を 2 行だけ打った状態（以前はここでサーバーが落ちていた）
  pv.send(":%d<CR>i---<CR>---<Esc>");
  await page.waitForTimeout(500);
  pv.send("o<CR># After front matter<Esc>");
  // 消した見出しは差分表示（削除）として残るので、本文の見出しだけを見る
  await expect(page.locator("#content > h1")).toHaveText("After front matter");
});

test("shows images whose names have non-ASCII characters or spaces", async ({ page }) => {
  pv = await startPreview();
  // 1x1 の PNG
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");
  fs.writeFileSync(path.join(pv.dir, "画像.png"), png);
  fs.writeFileSync(path.join(pv.dir, "my image.png"), png);
  await page.goto(pv.url);
  await expect(page.locator("#content h1")).toBeVisible();
  // --remote-send では "<" をキー表記と区別するため <lt> と書く
  pv.send(":call append(0, ['![a](画像.png)', '', '![b](<lt>my image.png>)', ''])<CR>");
  for (const alt of ["a", "b"]) {
    const img = page.locator(`#content img[alt="${alt}"]`);
    await expect(img).toBeVisible();
    await expect.poll(() => img.evaluate((el) => el.naturalWidth)).toBe(1);
  }
});

test("does not export Markdown onto the file being edited", async () => {
  pv = await startPreview();
  const doc = path.join(pv.dir, "doc.md");
  const before = fs.readFileSync(doc, "utf8");
  pv.send("ggA Unsaved<Esc>");
  pv.send(":MdPreviewExport markdown<CR>");
  const out = path.join(pv.dir, "doc.export.md");
  await expect.poll(() => fs.existsSync(out)).toBe(true);
  expect(fs.readFileSync(out, "utf8")).toContain("# Handbook Unsaved");
  // 明示的に元のファイルを指定しても書き込まない
  pv.send(`:MdPreviewExport markdown ${doc}<CR>`);
  await new Promise((r) => setTimeout(r, 800));
  expect(fs.readFileSync(doc, "utf8")).toBe(before);
});

test("keeps working when stopped and started again quickly", async ({ page }) => {
  pv = await startPreview();
  await page.goto(pv.url);
  await expect(page.locator("#content h1")).toBeVisible();
  pv.send(":lua require('md_preview')._open_browser = function(u) vim.g.mdp_url = u end<CR>");
  pv.send(":lua require('md_preview').config.auto_open = true<CR>");
  pv.send(":MdPreviewStop<CR>:MdPreview<CR>");
  await expect.poll(() => pv.expr("get(g:, 'mdp_url', '')"), { timeout: 10_000 }).toMatch(/instance=/);
  await page.goto(pv.expr("g:mdp_url"));
  await expect(page.locator("#content h1")).toBeVisible();
  // 古いジョブの終了で新しいプレビューの状態が消えていなければ、編集が届く
  await page.waitForTimeout(500);
  pv.send("3GA Still connected.<Esc>");
  await expect(page.locator("#content")).toContainText("Still connected.");
  expect(pv.expr("execute('messages')")).not.toContain("The binary exited");
});

test("keeps showing the document opened right after starting", async ({ page }) => {
  pv = await startPreview();
  fs.writeFileSync(path.join(pv.dir, "next.md"), "# Next document\n");
  const state = () => pv.expr("luaeval(\"vim.g.sent or ''\")");
  // 起動してすぐ別の文書へ移る。起動の 0.5 秒後の送り直しが済むまで待つ
  pv.send(`:lua local m = require('md_preview'); m.stop(); m.start(); vim.cmd('edit ${path.join(pv.dir, "next.md")}'); vim.defer_fn(function() vim.g.sent = m._sent_tick() == vim.api.nvim_buf_get_changedtick(0) and 'current' or 'old' end, 800)<CR>`);
  await expect.poll(state).toBe("current");
  const url = () => pv.expr("luaeval(\"require('md_preview')._url() or ''\")");
  await expect.poll(url).toContain("instance=");
  await page.goto(url());
  await expect(page.locator("#content h1")).toHaveText(/Next document/);
});

test("shows the preview URL with :MdPreviewInfo and writes the log file", async ({ page }) => {
  const os = require("node:os");
  const logDir = fs.mkdtempSync(path.join(os.tmpdir(), "mdp-log-"));
  const log = path.join(logDir, "mdp.log");
  try {
    pv = await startPreview({ log_file: log });
    await expect.poll(() => pv.expr("luaeval('require(\"md_preview\").info().url or \"\"')")).toMatch(/instance=/);
    const url = pv.expr("luaeval('require(\"md_preview\").info().url')");
    await page.goto(url);
    await expect(page.locator("#content h1")).toHaveText(/Handbook/);

    const shown = pv.expr("execute('MdPreviewInfo')");
    expect(shown).toContain(url);
    expect(shown).toContain("doc.md (markdown)");
    pv.send(":MdPreviewInfo copy<CR>");
    await expect.poll(() => pv.expr("getreg('\"')")).toBe(url);

    const text = fs.readFileSync(log, "utf8");
    expect(text).toMatch(/started: .*nvim-md-preview/);
    expect(text).toMatch(/binary: READY:\d+/);
    expect(text).toContain("doc.md");
    // 文書の内容は書かない
    expect(text).not.toContain("Handbook");
  } finally {
    fs.rmSync(logDir, { recursive: true, force: true });
  }
});

// 文書の先頭にタスクリストを足す（1〜6 行目）
const addTasks = (pv) => pv.send(":call append(0, ['- [ ] alpha', '  - [x] nested', '1. [ ] ordered', '> - [ ] quoted', '', ''])<CR>");
// pv.expr は前後の空白を削るので、string() で引用符付きにしてから外す（行頭の字下げを残すため）
const line = (pv, n) => pv.expr(`string(getline(${n}))`).slice(1, -1);

test("toggles task list items from the preview", async ({ page }) => {
  pv = await startPreview();
  await page.goto(pv.url);
  await expect(page.locator("#content h1")).toBeVisible();
  addTasks(pv);
  const box = (text) => page.locator("#content li", { hasText: text }).last().locator("> input");
  await expect(box("alpha")).toBeEnabled();

  await box("alpha").click();
  await expect.poll(() => line(pv, 1)).toBe("- [x] alpha");
  await expect(box("alpha")).toBeChecked();

  await box("nested").click();
  await expect.poll(() => line(pv, 2)).toBe("  - [ ] nested");
  await box("ordered").click();
  await expect.poll(() => line(pv, 3)).toBe("1. [x] ordered");
  // チェックボックスのクリックで Neovim のカーソルは動かない（行への移動は文字のクリックだけ）
  pv.send("G");
  const cursor = pv.expr('line(".")');
  // カーソル移動によるスクロールが終わってからクリックする（途中でスクロールすると別の場所に当たる）
  await expect(page.locator("#content .cursor-block")).toHaveText(/The final paragraph/);
  await box("quoted").click();
  await expect.poll(() => line(pv, 4)).toBe("> - [x] quoted");
  expect(pv.expr('line(".")')).toBe(cursor);
  // 1 回の undo で戻せる
  pv.send("u");
  await expect.poll(() => line(pv, 4)).toBe("> - [ ] quoted");
});

test("toggles a task right after saving", async ({ page }) => {
  pv = await startPreview();
  await page.goto(pv.url);
  await expect(page.locator("#content h1")).toBeVisible();
  addTasks(pv);
  const box = page.locator("#content li", { hasText: "alpha" }).first().locator("> input");
  await expect(box).toBeEnabled();
  // :w で changedtick は増えるが、内容は表示と同じなので切り替えられる
  pv.send(":w<CR>");
  await page.waitForTimeout(300);
  await box.click();
  await expect.poll(() => line(pv, 1)).toBe("- [x] alpha");
});

test("does not toggle from an out-of-date preview or in LAN mode", async ({ page }) => {
  pv = await startPreview();
  await page.goto(pv.url);
  await expect(page.locator("#content h1")).toBeVisible();
  addTasks(pv);
  await expect(page.locator("#content li > input").first()).toBeEnabled();
  const call = (tick) => pv.send(`:lua require('md_preview')._toggle_task(1, true, vim.api.nvim_get_current_buf(), ${tick})<CR>`);
  // 古い版
  call("vim.api.nvim_buf_get_changedtick(0) - 1");
  await page.waitForTimeout(300);
  expect(line(pv, 1)).toBe("- [ ] alpha");
  expect(pv.expr("execute('messages')")).toContain("The preview is out of date");
  // 送る前の変更がある（表示より新しい内容）
  pv.send(":lua vim.api.nvim_buf_set_lines(0, 0, 1, false, {'- [ ] alpha changed'}); require('md_preview')._toggle_task(1, true, vim.api.nvim_get_current_buf(), require('md_preview')._sent_tick())<CR>");
  await page.waitForTimeout(300);
  expect(line(pv, 1)).toBe("- [ ] alpha changed");
  // タスクでない行（5 行目は空行）は書き換えない
  pv.send("u");
  await page.waitForTimeout(300);
  pv.send(":lua require('md_preview')._toggle_task(5, true, vim.api.nvim_get_current_buf(), require('md_preview')._sent_tick())<CR>");
  await page.waitForTimeout(300);
  expect(line(pv, 5)).toBe("");
  expect(pv.expr("execute('messages')")).toContain("No task on line 5");
  // LAN モードでは何もしない
  pv.send(":lua require('md_preview').config.host = '0.0.0.0'<CR>");
  call("require('md_preview')._sent_tick()");
  await page.waitForTimeout(300);
  expect(line(pv, 1)).toBe("- [ ] alpha");
});

test("task_toggle = false keeps checkboxes read-only", async ({ page }) => {
  pv = await startPreview({ task_toggle: false });
  await page.goto(pv.url);
  await expect(page.locator("#content h1")).toBeVisible();
  addTasks(pv);
  await expect(page.locator("#content li > input").first()).toBeDisabled();
});

test("highlights the block under the Neovim cursor", async ({ page }) => {
  pv = await startPreview();
  await page.goto(pv.url);
  await expect(page.locator("#content h1")).toBeVisible();
  const block = page.locator("#content .cursor-block");
  pv.send("8G"); // ## Diagram
  await expect(block).toHaveCount(1);
  await expect(block).toHaveText(/Diagram/);
  expect(await block.evaluate((el) => el.tagName)).toBe("H2");
  pv.send("3G"); // Intro paragraph
  await expect(block).toHaveText(/Intro paragraph/);
  // リスト項目は項目ごと（入れ子は内側）
  pv.send(":call append(4, ['- outer', '  - inner', ''])<CR>");
  pv.send("6G");
  await expect(block).toHaveText("inner");
  expect(await block.evaluate((el) => el.tagName)).toBe("LI");
});

test("highlights the cursor line in code files", async ({ page }) => {
  pv = await startPreview({}, "app.lua");
  await page.goto(pv.url);
  await expect(page.locator("#content .code-view")).toBeVisible();
  pv.send("6G");
  await expect(page.locator(".cv-line.cursor-block")).toHaveCount(1);
  await expect(page.locator(".cv-line.cursor-block .cv-ln")).toHaveText("6");
});

test("cursor_highlight = false shows no highlight", async ({ page }) => {
  pv = await startPreview({ cursor_highlight: false });
  await page.goto(pv.url);
  await expect(page.locator("#content h1")).toBeVisible();
  pv.send("8G");
  await page.waitForTimeout(600);
  await expect(page.locator(".cursor-block")).toHaveCount(0);
});

test("highlights without scrolling when scroll_sync is off", async ({ page }) => {
  pv = await startPreview({ scroll_sync: false });
  await page.goto(pv.url);
  await expect(page.locator("#content h1")).toBeVisible();
  pv.send("G");
  await expect(page.locator("#content .cursor-block")).toHaveText(/The final paragraph/);
  expect(await page.evaluate(() => window.scrollY)).toBe(0);
});

test("exports slides as a PDF with one slide per page", async ({ page }) => {
  const browser = process.env.MDP_TEST_BROWSER;
  pv = await startPreview(browser ? { export: { browser_path: browser } } : {});
  test.skip(pv.expr('luaeval("require(\'md_preview\')._find_browser() or \'\'")') === "",
    "no Chrome, Edge, Brave or Chromium on this machine");
  // スライドの枚数（発表モードと同じ分け方）
  await page.goto(pv.url.replace(/\/$/, "") + "/print?slides=1");
  const count = await page.locator(".print-slide").count();
  expect(count).toBeGreaterThan(40);

  // 既定の出力先 <name>.slides.pdf、16:9（13.333in x 7.5in = 960 x 540 pt）
  const out = path.join(pv.dir, "doc.slides.pdf");
  pv.send(":MdPreviewExport slides<CR>");
  await expect.poll(() => (fs.existsSync(out) ? fs.statSync(out).size : 0), { timeout: 90_000 }).toBeGreaterThan(10_000);
  await new Promise((r) => setTimeout(r, 300));
  const pdf = fs.readFileSync(out).toString("latin1");
  expect(pdf.startsWith("%PDF-")).toBe(true);
  expect((pdf.match(/\/Type\s*\/Page[^s]/g) || []).length).toBe(count);
  expect(pdf).toMatch(/\/MediaBox\s*\[\s*0 0 96\d(\.\d+)? 540\s*\]/);

  // 4:3（10in x 7.5in = 720 x 540 pt）
  const out43 = path.join(pv.dir, "four-three.pdf");
  pv.send(`:lua require('md_preview').config.export.slide_size = '4:3'<CR>:MdPreviewStop<CR>:MdPreview<CR>`);
  await page.waitForTimeout(800);
  pv.send(`:MdPreviewExport slides ${out43}<CR>`);
  await expect.poll(() => (fs.existsSync(out43) ? fs.statSync(out43).size : 0), { timeout: 90_000 }).toBeGreaterThan(10_000);
  await new Promise((r) => setTimeout(r, 300));
  expect(fs.readFileSync(out43).toString("latin1")).toMatch(/\/MediaBox\s*\[\s*0 0 720 540\s*\]/);
});

test("shows Slides in the Export menu by default", async ({ page }) => {
  pv = await startPreview();
  await page.goto(pv.url);
  await expect(page.locator("#content h1")).toBeVisible();
  await page.locator("#exportBtn").click();
  await expect(page.locator('#exportMenu [data-format="slides"]')).toBeVisible();
});
