// /diagrams: 出力（DOCX・EPUB・HTML・Typst）に入れる図を PNG にして、サーバーに送り返す
import { loadScript, loadWavedrom, wavedromUri, svgUri, loadImage } from './wavedrom.js';

const { job, sources } = window.__MDP_DIAGRAMS__;
// 印刷しても粗く見えないように 2 倍で描く。Safari が描ける大きさ（約 1600 万画素）を超える図は、倍率を下げる
const SCALE = 2;
const MAX_PIXELS = 16_000_000;
// PlantUML サーバーの応答を待つ時間。サーバー側の時間切れ（10 秒以上）より短くして、ほかの図の結果は返せるようにする
const FETCH_TIMEOUT = 8000;

// ソースの誤り。別の方法で描き直しても直らない
class InvalidSource extends Error {}
// 図の中の画像が外にある。SVG を画像として読むと外の画像は読まれず、そこが空白になる
class ExternalImage extends Error {}
const checkSource = async f => { try { return await f(); } catch (e) { throw new InvalidSource(e?.message); } };

async function toPng(uri) {
  const img = await loadImage(uri);
  const w = img.naturalWidth, h = img.naturalHeight;
  const scale = Math.min(SCALE, Math.sqrt(MAX_PIXELS / (w * h)));
  const canvas = document.createElement('canvas');
  canvas.width = Math.floor(w * scale);
  canvas.height = Math.floor(h * scale);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
  const [head, png] = canvas.toDataURL('image/png').split(',');
  if (head !== 'data:image/png;base64' || !png) throw new Error('Cannot make a PNG');
  return { png, width: Math.round(w) };
}

// ── Mermaid ───────────────────────────────────────────────────
let mermaidLoaded = null;
let mermaidCount = 0;

async function mermaidPng(source) {
  mermaidLoaded ??= loadScript('/lib/mermaid.min.js');
  await mermaidLoaded;
  const { mermaid } = window;
  // 紙に合わせて、プレビューのテーマに関係なく明るい色で描く（このページの中だけの設定）
  const config = { startOnLoad: false, theme: 'default', securityLevel: 'strict', suppressErrorRendering: true };
  mermaid.initialize(config);
  await checkSource(() => mermaid.parse(source));
  const render = async () => toPng(mermaidUri((await mermaid.render('mmd-' + ++mermaidCount, source)).svg));
  try {
    return await render();
  } catch (e) {
    if (e instanceof ExternalImage) throw e;
    // 画像を読めないと、Mermaid は描くのをやめる
    if (/\bimg:\s*["']?(?!data:)[^"'\s]/.test(source)) throw new ExternalImage();
    // 文字に HTML（foreignObject）を使う図を PNG にできないブラウザがある。文字も SVG だけで描き直す
    //   （はじめからこうしないのは、マインドマップの文字がずれ、図の中の数式が出ないため）
    mermaid.initialize({
      ...config, htmlLabels: false, flowchart: { htmlLabels: false },
      // 図の中の %%{init}%% で戻させない（前の 6 つは Mermaid の既定）
      secure: ['secure', 'securityLevel', 'startOnLoad', 'maxTextSize', 'suppressErrorRendering', 'maxEdges', 'htmlLabels'],
    });
    return render();
  }
}

// Mermaid の SVG は幅が 100% で、中に <br> のような XML でない書き方もあるので、画像にできる形に直す
function mermaidUri(svg) {
  const el = new DOMParser().parseFromString(svg, 'text/html').querySelector('svg');
  for (const img of el.querySelectorAll('image, img')) {
    const url = img.getAttribute('href') ?? img.getAttribute('xlink:href') ?? img.getAttribute('src') ?? '';
    if (url && !/^data:/i.test(url)) throw new ExternalImage();
  }
  const { width, height } = el.viewBox.baseVal;
  el.setAttribute('width', width);
  el.setAttribute('height', height);
  el.style.maxWidth = '';
  return svgUri(new XMLSerializer().serializeToString(el));
}

// ── PlantUML ──────────────────────────────────────────────────
// 設定された PlantUML サーバーから SVG を読む。ほかのサイトに読ませないサーバーでは失敗する
async function fetchSvg(url) {
  const res = await fetch(url, {
    credentials: 'omit', referrerPolicy: 'no-referrer', signal: AbortSignal.timeout(FETCH_TIMEOUT),
  });
  // 文法の誤りは 400 で、エラーの内容を描いた図が返る
  if (res.status === 400) throw new InvalidSource('PlantUML syntax error');
  const svg = await res.text();
  if (!res.ok || !svg.includes('<svg')) throw new Error('Not an SVG');
  return svg;
}

const DRAW = {
  mermaid: mermaidPng,
  wavedrom: async source => {
    await loadWavedrom();
    return toPng(await checkSource(() => wavedromUri(source)));
  },
  // サーバーがローカルの plantuml で描いた SVG
  svg: async source => toPng(svgUri(source)),
  svg_url: async (_, fetched) => toPng(svgUri(await fetched)),
};

// 結果: { png, width } | { invalid: true }（ソースの誤り）| { external: true }（外の画像を使う図）| {}（描けなかった。サーバーは別の方法を試す）
async function draw({ kind, source }, fetched) {
  try {
    return await DRAW[kind](source, fetched);
  } catch (e) {
    if (e instanceof InvalidSource) return { invalid: true };
    return e instanceof ExternalImage ? { external: true } : {};
  }
}

// 通信は並行に、描画は 1 つずつ行う
const fetches = sources.map(({ kind, source }) => {
  if (kind !== 'svg_url') return null;
  const fetched = fetchSvg(source);
  fetched.catch(() => {});  // 失敗は draw で受け取る
  return fetched;
});
const results = [];
for (const [i, item] of sources.entries()) results.push(await draw(item, fetches[i]));
await fetch('/diagrams?job=' + encodeURIComponent(job), { method: 'POST', body: JSON.stringify(results) });
