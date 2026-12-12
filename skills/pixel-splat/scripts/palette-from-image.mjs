// 从参考图抽调色板：把几张参考图缩到同一尺寸后合并，做 k-means++（redmean 距离）取 K 色。
//   node palette-from-image.mjs <图1> [图2 …] [--k 28] [--out <目录>/palette] [--size 480] [--chrome <路径>]
// 产出：<out>.png（色板条）、<out>.json（每色 hex + 占比 + 各图主色）、<out>.js（可以直接 import 进 scene.js）。
// 图片用无头 Chrome 解码（PNG / JPG / WebP 都行，不需要 ffmpeg）。
//
// 色板决定成片长什么样：量化会把每个像素挪到最近的表项上。参考图里没有的颜色不要自己编，
// 否则大面积的色相会被量化器改掉。
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { openPage, arg, flag } from './lib/cdp.mjs';
import { encodePNG } from './lib/png.mjs';
import { suggestGap } from '../assets/lib/splatkit-color.js';

const argv = process.argv.slice(2);
const opt = (k, d) => { const i = argv.indexOf('--' + k); return i >= 0 ? argv[i + 1] : d; };
const REFS = argv.filter((a, i) => !a.startsWith('--') && !(i > 0 && argv[i - 1].startsWith('--')));
if (!REFS.length || flag(argv, 'help')) {
  console.log('用法：node palette-from-image.mjs <图1> [图2 …] [--k 28] [--out <目录>/palette] [--size 480] [--chrome <路径>]');
  process.exit(REFS.length ? 0 : 2);
}
const K = +opt('k', 28);
const OUT = path.resolve(opt('out', 'palette'));
const LONG = +opt('size', 480);     // 每张图缩到长边 480 再取色：细节噪声少，主色更稳

// ———————————————————————————— 读图（在页面里解码） ————————————————————————————
const items = REFS.map((f) => {
  const buf = readFileSync(f);
  const ext = path.extname(f).toLowerCase();
  const mime = ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : ext === '.webp' ? 'image/webp' : 'image/png';
  return { name: path.basename(f), url: `data:${mime};base64,${buf.toString('base64')}` };
});
const { page, errors, close } = await openPage({ url: 'about:blank', width: 640, height: 480, chrome: opt('chrome') });
let shots;
try {
  shots = await page.evaluate(`(async () => {
    const items = ${JSON.stringify(items)}, LONG = ${LONG}, out = [];
    for (const it of items) {
      const img = new Image();
      img.src = it.url;
      await img.decode();
      const s = LONG / Math.max(img.naturalWidth, img.naturalHeight);
      const w = Math.max(2, Math.round(img.naturalWidth * s)), h = Math.max(2, Math.round(img.naturalHeight * s));
      const c = document.createElement('canvas'); c.width = w; c.height = h;
      const g = c.getContext('2d', { willReadFrequently: true });
      g.drawImage(img, 0, 0, w, h);
      const d = g.getImageData(0, 0, w, h).data;
      let bin = '';
      for (let i = 0; i < d.length; i += 0x8000) bin += String.fromCharCode.apply(null, d.subarray(i, i + 0x8000));
      out.push({ name: it.name, w, h, b64: btoa(bin) });
    }
    return out;
  })()`);
} finally { await close(); }
if (errors.length) { console.error('读图出错：' + errors.join(' | ')); process.exit(1); }

// ———————————————————————————— 合并像素 ————————————————————————————
const imgs = shots.map((s) => {
  const rgba = Buffer.from(s.b64, 'base64');
  const n = s.w * s.h, px = [];
  for (let i = 0; i < n; i++) { const a = rgba[i * 4 + 3]; if (a >= 128) px.push(rgba[i * 4], rgba[i * 4 + 1], rgba[i * 4 + 2]); }
  return { name: s.name, w: s.w, h: s.h, px: Uint8Array.from(px), n: px.length / 3 };
});
const total = imgs.reduce((a, im) => a + im.n, 0);
if (!total) { console.error('参考图全是透明的？'); process.exit(1); }
const all = new Float32Array(total * 3);
{ let o = 0; for (const im of imgs) { all.set(im.px, o); o += im.px.length; } }   // 扁平数组：装成「数组的数组」V8 算不动

// ———————————————————————————— k-means++（redmean 距离） ————————————————————————————
function mulberry32(a) { return () => { a |= 0; a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
function kmeans(P, n, k, seed = 7, iters = 60) {
  const rnd = mulberry32(seed);
  const cent = new Float32Array(k * 3), dc = new Float32Array(n);
  let have = 0;
  const pick = (i) => { cent[have * 3] = P[i * 3]; cent[have * 3 + 1] = P[i * 3 + 1]; cent[have * 3 + 2] = P[i * 3 + 2]; have++; };
  pick((rnd() * n) | 0);
  while (have < k) {                                   // 下一个中心按「离现有中心多远」加权抽
    let tot = 0;
    const c0 = have;
    for (let i = 0; i < n; i++) {
      const r = P[i * 3], g = P[i * 3 + 1], b = P[i * 3 + 2];
      let m = Infinity;
      for (let c = 0; c < c0; c++) {
        const rm = (r + cent[c * 3]) / 2, dr = r - cent[c * 3], dg = g - cent[c * 3 + 1], db = b - cent[c * 3 + 2];
        const d = (2 + rm / 256) * dr * dr + 4 * dg * dg + (2 + (255 - rm) / 256) * db * db;
        if (d < m) m = d;
      }
      dc[i] = m; tot += m;
    }
    if (!(tot > 0)) { pick((rnd() * n) | 0); continue; }
    let x = rnd() * tot, chosen = n - 1;
    for (let i = 0; i < n; i++) { x -= dc[i]; if (x <= 0) { chosen = i; break; } }
    pick(chosen);
  }
  const assign = new Int32Array(n), sum = new Float64Array(k * 4);
  for (let it = 0; it < iters; it++) {
    for (let i = 0; i < n; i++) {
      const r = P[i * 3], g = P[i * 3 + 1], b = P[i * 3 + 2];
      let best = 0, bd = Infinity;
      for (let c = 0; c < k; c++) {
        const rm = (r + cent[c * 3]) / 2, dr = r - cent[c * 3], dg = g - cent[c * 3 + 1], db = b - cent[c * 3 + 2];
        const d = (2 + rm / 256) * dr * dr + 4 * dg * dg + (2 + (255 - rm) / 256) * db * db;
        if (d < bd) { bd = d; best = c; }
      }
      assign[i] = best;
    }
    sum.fill(0);
    for (let i = 0; i < n; i++) { const c = assign[i] * 4; sum[c] += P[i * 3]; sum[c + 1] += P[i * 3 + 1]; sum[c + 2] += P[i * 3 + 2]; sum[c + 3]++; }
    for (let c = 0; c < k; c++) if (sum[c * 4 + 3]) { cent[c * 3] = sum[c * 4] / sum[c * 4 + 3]; cent[c * 3 + 1] = sum[c * 4 + 1] / sum[c * 4 + 3]; cent[c * 3 + 2] = sum[c * 4 + 2] / sum[c * 4 + 3]; }
  }
  const count = new Array(k).fill(0);
  for (let i = 0; i < n; i++) count[assign[i]]++;
  return { cent, count };
}
const lum = (r, g, b) => 0.2126 * r + 0.7152 * g + 0.0722 * b;
const hex = (r, g, b) => '#' + [r, g, b].map((v) => Math.round(v).toString(16).padStart(2, '0')).join('');

const t0 = Date.now();
const { cent, count } = kmeans(all, total, K);
const order = Array.from({ length: K }, (_, i) => i).sort((a, b) => lum(cent[a * 3], cent[a * 3 + 1], cent[a * 3 + 2]) - lum(cent[b * 3], cent[b * 3 + 1], cent[b * 3 + 2]));
const pal = order.map((i) => ({
  hex: hex(cent[i * 3], cent[i * 3 + 1], cent[i * 3 + 2]),
  rgb: [Math.round(cent[i * 3]), Math.round(cent[i * 3 + 1]), Math.round(cent[i * 3 + 2])],
  share: +(count[i] / total).toFixed(4),
}));
const perImage = imgs.map((im) => {
  const r = kmeans(im.px, im.n, Math.min(6, im.n), 11, 30);
  return { file: im.name, size: `${im.w}×${im.h}`, dominant: Array.from({ length: r.count.length }, (_, i) => ({ hex: hex(r.cent[i * 3], r.cent[i * 3 + 1], r.cent[i * 3 + 2]), share: +(r.count[i] / im.n).toFixed(3) })).sort((a, b) => b.share - a.share) };
});

const hexNums = pal.map((p) => parseInt(p.hex.slice(1), 16));
const sug = suggestGap(hexNums);

mkdirSync(path.dirname(OUT), { recursive: true });
const SW = 32, SH = 32, strip = new Uint8Array(K * SW * SH * 3);
for (let i = 0; i < K; i++) for (let y = 0; y < SH; y++) for (let x = 0; x < SW; x++) { const o = (y * K * SW + i * SW + x) * 3; strip[o] = pal[i].rgb[0]; strip[o + 1] = pal[i].rgb[1]; strip[o + 2] = pal[i].rgb[2]; }
writeFileSync(`${OUT}.png`, encodePNG(K * SW, SH, strip));
writeFileSync(`${OUT}.json`, JSON.stringify({ k: K, suggestedGap: sug.gap, refs: perImage, palette: pal }, null, 2));
writeFileSync(`${OUT}.js`, `// 由 scripts/palette-from-image.mjs 生成，别手改。来源：${imgs.map((i) => i.name).join('、')}
// 按亮度从暗到亮排；注释里是它在参考图里占的像素比例。
export const PALETTE = [
${pal.map((p) => `\t0x${p.hex.slice(1)},`.padEnd(12) + `// ${p.hex} ${(p.share * 100).toFixed(1)}%`).join('\n')}
];
// 抖动门槛建议：${sug.gap}${sug.hole ? `（色差空档 ${sug.hole.lo}–${sug.hole.hi}）` : ''}
export const SUGGESTED_GAP = ${sug.gap};
`);

console.log(`色板 ${K} 色 → ${path.relative(process.cwd(), OUT)}.png / .json / .js（${total} 像素，${((Date.now() - t0) / 1000).toFixed(1)} 秒）`);
for (const im of perImage) console.log(`  ${im.file}  ${im.size}\n    ` + im.dominant.map((d) => `${d.hex} ${(d.share * 100).toFixed(1)}%`).join('  '));
console.log('色板（暗 → 亮）：\n  ' + pal.map((p) => `${p.hex}(${(p.share * 100).toFixed(1)}%)`).join(' '));
console.log(`建议 dither.gap = ${sug.gap}${sug.hole ? `（调色板里 ${sug.hole.lo}–${sug.hole.hi} 之间没有别的色对）` : '（没找到合适的空档，用默认 0.125）'}`);
