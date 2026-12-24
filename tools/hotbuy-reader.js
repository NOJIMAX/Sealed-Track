// 東京MTG HOTBUY 買取表の読み取り補助（ブラウザで https://tokyomtg.com/content.html?p=hotbuylist を開き、
// このファイルの中身をそのページの JavaScript として実行する）
// 使い方：
//   hbList()            … 買取表の画像ファイル名の一覧（変更チェック用）
//   await render(i)     … i枚目（0始まり）の価格ラベルだけを3列に並べて表示 → スクリーンショットで読む
//   await show(i, x0, y0, x1, y1) … i枚目の一部をそのまま表示（レイアウトが違う枚で使う）
window.__hb = window.__hb || [...document.querySelectorAll('img')].filter(i => /hotbuylist/.test(i.src)).map(i => i.src);
window.hbList = () => __hb.map(s => s.split('/').pop());
if (!document.getElementById('c')) { document.body.innerHTML = '<canvas id=c style="display:block"></canvas>'; document.body.style.margin = 0; document.body.style.background = '#fff'; }
window.bands = (arr, th, minLen) => { const out = []; let s = -1; for (let i = 0; i < arr.length; i++) { if (arr[i] > th) { if (s < 0) s = i; } else if (s >= 0) { if (i - s >= minLen) out.push([s, i]); s = -1; } } if (s >= 0 && arr.length - s >= minLen) out.push([s, arr.length]); return out; };
window.layout = async idx => {
  const im = new Image(); im.src = __hb[idx]; await im.decode();
  const W = im.naturalWidth, H = im.naturalHeight, c = new OffscreenCanvas(W, H), g = c.getContext('2d'); g.drawImage(im, 0, 0);
  const d = g.getImageData(0, 0, W, H).data;
  const Y = (x, y) => { const p = (y * W + x) * 4; return d[p] > 215 && d[p + 1] > 180 && d[p + 2] < 140 && d[p] - d[p + 2] > 110; };
  const rows = new Array(H).fill(0); for (let y = 0; y < H; y++) { let n = 0; for (let x = 0; x < W; x += 3) if (Y(x, y)) n++; rows[y] = n; }
  const res = [];
  for (const [a, b] of bands(rows, 40, 60)) { const cols = new Array(W).fill(0); for (let x = 0; x < W; x++) { let n = 0; for (let y = a; y < b; y += 3) if (Y(x, y)) n++; cols[x] = n; } res.push({ y: [a, b], x: bands(cols, (b - a) / 3 * 0.3, 100) }); }
  window.__img = im; return { W, H, rows: res };
};
window.render = async idx => {
  const L = await layout(idx), labels = [];
  for (const r of L.rows) for (const [a, b] of r.x) labels.push([a - 4, r.y[0] - 6, b - a + 8, r.y[1] - r.y[0] + 12]);
  const sixCol = L.rows.some(r => r.x.length >= 5) && L.rows.every(r => r.x.every(([a, b]) => b - a < 400));
  if (!sixCol) return { file: hbList()[idx], note: 'レイアウトが通常と違います。show(i, 0, 450, 2381, 3150) で全体を見てください', rows: L.rows.length };
  const cols = 3, cw = 310, ch = 180, c = document.getElementById('c'), Wd = innerWidth * devicePixelRatio, s = Wd / (cols * cw);
  c.width = Wd; c.height = Math.ceil(labels.length / cols) * ch * s; c.style.width = innerWidth + 'px'; c.style.height = (c.height / devicePixelRatio) + 'px';
  const g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height);
  labels.forEach((l, i) => { const x = (i % cols) * cw * s, y = Math.floor(i / cols) * ch * s; g.drawImage(__img, l[0], l[1], l[2], l[3], x, y, l[2] * s, l[3] * s); g.fillStyle = '#00f'; g.font = `${Math.round(22 * s)}px sans-serif`; g.fillText(String(i + 1), x + 2, y + 20 * s); });
  scrollTo(0, 0); return { file: hbList()[idx], n: labels.length };
};
window.show = async (idx, x0, y0, x1, y1) => {
  const im = new Image(); im.src = __hb[idx]; await im.decode();
  const c = document.getElementById('c'), W = innerWidth, s = W / (x1 - x0);
  c.width = W * devicePixelRatio; c.height = (y1 - y0) * s * devicePixelRatio; c.style.width = W + 'px'; c.style.height = ((y1 - y0) * s) + 'px';
  const g = c.getContext('2d'); g.imageSmoothingQuality = 'high'; g.drawImage(im, x0, y0, x1 - x0, y1 - y0, 0, 0, c.width, c.height); scrollTo(0, 0);
  return { file: hbList()[idx] };
};
hbList();
