-- tests/smoke.lua
-- ヘッドレス Neovim で動くスモークテスト。リポジトリルートから実行する:
--   nvim --headless -u NONE -c "luafile tests/smoke.lua" -c "qa!"
-- 失敗時は cquit 1 で終了コード 1 を返す（CI で検出するため）

vim.opt.rtp:prepend(".")

local failures = {}
local passed = 0

--- 条件を検証する。失敗してもテストは続行し、最後にまとめて報告する
local function check(cond, msg)
  if cond then
    passed = passed + 1
  else
    failures[#failures + 1] = msg
  end
end

--- モジュールのロード
local ok, md = pcall(require, "md_preview")
check(ok, "require('md_preview') に失敗: " .. tostring(md))
if not ok then
  io.stderr:write("FAIL: " .. failures[1] .. "\n")
  vim.cmd("cquit 1")
  return
end

--- setup() がデフォルト値と深いマージをすること
md.setup({ port = 1234 })
check(md.config.port == 1234, "config.port が 1234 ではない: " .. tostring(md.config.port))
check(type(md.config.export) == "table", "config.export がテーブルではない")
check(md.config.export.pdf_engine == "browser",
  "config.export.pdf_engine が 'browser' ではない: " .. tostring(md.config.export.pdf_engine))
check(md.config.export.docx_engine == "pandoc",
  "config.export.docx_engine が 'pandoc' ではない: " .. tostring(md.config.export.docx_engine))
check(md.config.auto_open == true, "config.auto_open のデフォルトが true ではない")
check(type(md.config.binary) == "string" and md.config.binary ~= "", "config.binary が空")
check(md._initialized == true, "setup() 後に _initialized が true ではない")

--- ユーザーコマンドの登録
vim.cmd("runtime plugin/md_preview.lua")
local commands = vim.api.nvim_get_commands({})
for _, name in ipairs({
  "MarkdownPreview", "MarkdownPreviewStop", "MarkdownPreviewToggle",
  "MdPreview", "MdPreviewStop", "MdPreviewInstall",
}) do
  check(commands[name] ~= nil, "コマンド :" .. name .. " が登録されていない")
end

--- ヘルスチェックプロバイダ
local hok, health = pcall(require, "md_preview.health")
check(hok, "require('md_preview.health') に失敗: " .. tostring(health))
check(hok and type(health.check) == "function", "md_preview.health.check が関数ではない")

--- 初期状態ではプレビューは動いていない
check(type(md._is_running) == "function", "_is_running が関数ではない")
check(md._is_running() == false, "_is_running() が初期状態で false ではない")

--- ジョブの出力が途中で分かれて届いても、行として組み立てる（"READY:" と番号が別々に届く場合）
do
  local lines, rest = md._join_lines("", { "READY:" })
  check(#lines == 0 and rest == "READY:", "行の途中が残っていない")
  lines, rest = md._join_lines(rest, { "9950", "" })
  check(#lines == 1 and lines[1] == "READY:9950" and rest == "", "分かれた行がつながらない: " .. vim.inspect(lines))
  lines, rest = md._join_lines("", { "a", "b", "c" })
  check(#lines == 2 and lines[2] == "b" and rest == "c", "複数行の組み立てが違う: " .. vim.inspect(lines))
end

--- browser_app: --app で開くコマンド。無効なら今までどおり、ブラウザが無ければ通常の開き方に戻る
do
  local url = "http://127.0.0.1:9876/?instance=x&token=y"
  local default_cmd = md._browser_cmd(url)
  check(not vim.tbl_contains(default_cmd, "--app=" .. url), "browser_app = false で --app が付いている")
  md.config.browser_app = true
  md.config.export.browser_path = vim.v.progpath  -- 実行できるファイルならブラウザの代わりになる
  local app = md._browser_cmd(url)
  -- Windows の Neovim 0.13 以降は v:progpath が / 区切り、expand() が \ 区切りなので、同じ変換を通して比べる
  check(app[1] == vim.fn.expand(vim.v.progpath) and app[2] == "--app=" .. url and #app == 2,
    "browser_app のコマンドが違う: " .. vim.inspect(app))
  md.config.export.browser_path = "/nonexistent/browser"
  check(vim.deep_equal(md._browser_cmd(url), default_cmd), "ブラウザが無いときに通常の開き方に戻らない")
  md.config.browser_app = false
  md.config.export.browser_path = ""
end

--- pandoc / Typst: 設定したパスや PATH にあればダウンロードしない（#44）
do
  local is_win = vim.fn.has("win32") == 1
  local data = vim.fn.tempname()
  vim.fn.mkdir(data, "p")
  local orig_stdpath = vim.fn.stdpath
  vim.fn.stdpath = function(what)  -- ダウンロード先を空の一時ディレクトリにする
    if what == "data" then return data end
    return orig_stdpath(what)
  end
  local bin = vim.fn.tempname()
  vim.fn.mkdir(bin, "p")
  local orig_path = vim.env.PATH
  local function on_path(name)
    local f = bin .. "/" .. name .. (is_win and ".bat" or "")
    vim.fn.writefile(is_win and { "@echo off" } or { "#!/bin/sh" }, f)
    if not is_win then vim.fn.setfperm(f, "rwxr-xr-x") end
  end
  local function find(items, label)
    for _, it in ipairs(items) do
      if it.label == label then return it end
    end
  end
  local ex = md.config.export
  ex.pdf_engine = "typst"

  -- PATH に無ければダウンロードする
  vim.env.PATH = bin
  check(md._find_engine("pandoc", "") == nil, "PATH に無い pandoc が見つかった")
  local items = md._install_items({})
  check(find(items, "pandoc") and find(items, "pandoc").status == nil, "PATH に無い pandoc をダウンロードしない")

  -- PATH にあればダウンロードしない。Typst のパッケージは入れる
  on_path("pandoc")
  on_path("typst")
  local path, source = md._find_engine("pandoc", "")
  check(source == "PATH" and path ~= "", "PATH 上の pandoc が見つからない: " .. tostring(source))
  items = md._install_items({})
  check(find(items, "pandoc").status == "skip" and find(items, "pandoc").found == path,
    "PATH に pandoc があるのにダウンロードする: " .. vim.inspect(find(items, "pandoc")))
  check(find(items, "typst").status == "skip", "PATH に typst があるのにダウンロードする")
  check(find(items, "pkgs") and find(items, "pkgs").status == nil, "Typst のパッケージを入れない")

  -- force（:MdPreviewInstall!）ならダウンロードする
  items = md._install_items({ force = true })
  check(find(items, "pandoc").status == nil, "force でも pandoc をダウンロードしない")

  -- 設定したパスが最優先。実行できればダウンロードしない
  local configured = bin .. "/pandoc" .. (is_win and ".bat" or "")
  ex.pandoc_path = configured
  path, source = md._find_engine("pandoc", ex.pandoc_path)
  check(source == "configured" and path == configured, "設定したパスが優先されない")
  check(find(md._install_items({}), "pandoc").status == "skip", "pandoc_path を設定してもダウンロードする")
  -- 設定したパスが実行できなければ、今までどおりダウンロードする
  ex.pandoc_path = "/nonexistent/pandoc"
  check(find(md._install_items({}), "pandoc").status == nil, "実行できない pandoc_path でダウンロードしない")
  ex.pandoc_path = ""

  -- ダウンロードしたものがあれば、PATH より優先し、今までどおり更新する
  local dl = data .. "/nvim-md-preview"
  vim.fn.mkdir(dl, "p")
  local auto = dl .. "/pandoc" .. (is_win and ".exe" or "")
  vim.fn.writefile({ "#!/bin/sh" }, auto)
  if not is_win then vim.fn.setfperm(auto, "rwxr-xr-x") end
  if vim.fn.executable(auto) == 1 then
    _, source = md._find_engine("pandoc", "")
    check(source == "downloaded", "ダウンロードしたものが優先されない: " .. tostring(source))
    check(find(md._install_items({}), "pandoc").status == nil, "ダウンロードしたものを更新しない")
    ex.pandoc_path = configured  -- 設定していても、ダウンロードしたものがあれば今までどおり更新する
    check(find(md._install_items({}), "pandoc").status == nil, "pandoc_path があるとダウンロードしたものを更新しない")
    ex.pandoc_path = ""
    check(find(md._install_items({ missing_only = true }), "pandoc").status == "done",
      "missing_only でダウンロード済みのものをスキップしない")
  end

  vim.env.PATH = orig_path
  vim.fn.stdpath = orig_stdpath
  ex.pdf_engine = "browser"
  vim.fn.delete(data, "rf")
  vim.fn.delete(bin, "rf")
end

--- 開く URL は待ち受けるアドレス（host）に合わせる
do
  local orig = md.config.host
  for host, want in pairs({
    ["127.0.0.1"] = "http://127.0.0.1:9876",
    ["0.0.0.0"] = "http://127.0.0.1:9876",
    ["192.168.1.5"] = "http://192.168.1.5:9876",
    ["localhost"] = "http://localhost:9876",
    ["::1"] = "http://[::1]:9876",
    ["::"] = "http://[::1]:9876",
    ["[::1]"] = "http://[::1]:9876",
  }) do
    md.config.host = host
    check(md._origin(9876) == want, host .. " の URL が違う: " .. md._origin(9876))
  end
  md.config.host = orig

  -- LAN のアドレスは、サーバーが受け付ける種類だけを並べる
  local uv = vim.uv or vim.loop
  local interfaces = uv.interface_addresses
  uv.interface_addresses = function()
    return {
      lo = { { ip = "127.0.0.1", family = "inet", internal = true }, { ip = "::1", family = "inet6", internal = true } },
      en0 = {
        { ip = "fe80::1", family = "inet6", internal = false },
        { ip = "2001:db8::5", family = "inet6", internal = false },
        { ip = "192.168.1.5", family = "inet", internal = false },
      },
    }
  end
  local function list(...) return table.concat(md._lan_addresses(...), " ") end
  check(list(true, false) == "192.168.1.5", "IPv4 だけの一覧が違う: " .. list(true, false))
  check(list(false, true) == "[2001:db8::5]", "IPv6 だけの一覧が違う: " .. list(false, true))
  check(list(true, true) == "192.168.1.5 [2001:db8::5]", "両方の一覧が違う: " .. list(true, true))
  uv.interface_addresses = interfaces
end

--- 結果
if #failures > 0 then
  for _, msg in ipairs(failures) do
    io.stderr:write("FAIL: " .. msg .. "\n")
  end
  io.stderr:write(string.format("%d passed, %d failed\n", passed, #failures))
  vim.cmd("cquit 1")
  return
end

print(string.format("PASS: %d checks (md_preview smoke test)", passed))
