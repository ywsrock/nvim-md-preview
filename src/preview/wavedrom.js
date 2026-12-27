// WaveDrom の図を SVG にする。プレビュー（app.js）と、出力用に図を描くページ（diagrams.js）で使う

// ライブラリは最初に使うときだけ読み込む（図のない文書の表示を重くしない）
let libs = null;
export function loadScript(src) {
  return new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = src;
    s.onload = resolve;
    s.onerror = () => { s.remove(); reject(new Error('Cannot load ' + src)); };
    document.head.appendChild(s);
  });
}
export function loadWavedrom() {
  libs ??= Promise.all([loadScript('/lib/json5.min.js'), loadScript('/lib/wavedrom.min.js')])
    .catch(e => { libs = null; throw e; });  // 失敗したら次の描画で読み直す
  return libs;
}

// WaveJSON → SVG の data URI（先に loadWavedrom() を待つこと）。
// WaveDrom の eva() / evaSource() はソースを JavaScript として実行するので使わず、JSON5 として読む
export function wavedromUri(source) {
  const data = window.JSON5.parse(source);
  if (![data?.signal, data?.assign, data?.reg].some(Array.isArray)) {
    throw new Error('WaveDrom needs a "signal", "assign" or "reg" array');
  }
  const { renderAny, waveSkin, onml } = window.wavedrom;
  return svgUri(onml.stringify(renderAny(0, data, waveSkin)));
}

export function svgUri(svg) {
  return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
}

// 画像として読み込む。SVG の中の CSS（text{...} など）と id がページや他の図に影響しない
export function loadImage(uri) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('Cannot draw this diagram'));
    img.src = uri;
  });
}
