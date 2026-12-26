// /diagrams: 出力（DOCX・EPUB・HTML・Typst）に入れる図を PNG にして、サーバーに送り返す
import { loadWavedrom, wavedromUri, loadImage } from './wavedrom.js';

const { job, sources } = window.__MDP_DIAGRAMS__;
// 印刷しても粗く見えないように 2 倍で描く。Safari が描ける大きさ（約 1600 万画素）を超える図は、倍率を下げる
const SCALE = 2;
const MAX_PIXELS = 16_000_000;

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
  return head === 'data:image/png;base64' && png ? { png, width: Math.round(w) } : {};
}

// 結果: { png, width } | { invalid: true }（ソースの誤り）| {}（描けなかった。サーバーは別の方法を試す）
async function draw(source) {
  try {
    await loadWavedrom();
    let uri;
    try { uri = wavedromUri(source); } catch (_) { return { invalid: true }; }
    return await toPng(uri);
  } catch (_) {
    return {};
  }
}

const results = [];
for (const source of sources) results.push(await draw(source));
await fetch('/diagrams?job=' + encodeURIComponent(job), { method: 'POST', body: JSON.stringify(results) });
