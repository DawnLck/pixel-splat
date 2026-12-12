// 精灵图 → 泼溅帧。
// 读一张透明背景的精灵图（4×2 八帧），把每一帧的猫栅格化成「一格一个泼溅」的掩码，输出成一个 JS 模块给 scene.js 用。
//
//   node tools/sprite-to-frames.mjs design/cat-walk-sheet-cut.png cat-frames.js [--cells 46] [--cols 4 --rows 2]
//
// 做法：
//   1. 按 8×8 像素一块把原图降成「不透明度 / 眼睛」两张分数图（眼睛 = 不透明且绿色明显更亮）；
//   2. 按 cols×rows 的面板切帧，每帧取自己的包围盒、脚底（包围盒下沿）和重心（水平对齐用）；
//   3. 所有帧用同一个缩放（按各帧宽度的中位数 → --cells 格），每帧水平按重心对齐、竖直按脚底对齐，
//      再对目标格做面积平均，覆盖率 ≥ 0.5 才算一个泼溅；
//   4. 眼睛不栅格化（太小会被平均掉），改成输出每帧眼睛的加权重心（最多两个），由场景在那个位置单独放一颗。
// 帧里的坐标：i 向右、j 向下，脚底在最后一行；朝向由眼睛相对重心的左右位置判定（面朝左 = 头在左）。
import fs from 'node:fs';
import { decodePNG, encodePNG } from '../../../skills/pixel-splat/scripts/lib/png.mjs';

const argv = process.argv.slice(2);
const [src, out] = argv;
const opt = (k, d) => { const i = argv.indexOf('--' + k); return i >= 0 ? +argv[i + 1] : d; };
const CELLS = opt('cells', 46), COLS = opt('cols', 4), ROWS = opt('rows', 2), DS = 8;
if (!src || !out) { console.error('用法：node tools/sprite-to-frames.mjs <透明 PNG> <输出 js> [--cells 46] [--cols 4 --rows 2]'); process.exit(1); }

const img = decodePNG(fs.readFileSync(src));
const { width: W, height: H, channels: CH, data } = img;
if (CH !== 4) { console.error('需要带透明通道的 PNG（RGBA）'); process.exit(1); }
const mw = Math.floor(W / DS), mh = Math.floor(H / DS);          // 降采样后的格数
const opaque = new Float32Array(mw * mh), eye = new Float32Array(mw * mh);
let eyePx = 0, brightPx = 0;
for (let by = 0; by < mh; by++) for (let bx = 0; bx < mw; bx++) {
  let o = 0, e = 0, b = 0;
  for (let y = by * DS; y < (by + 1) * DS; y++) for (let x = bx * DS; x < (bx + 1) * DS; x++) {
    const i = (y * W + x) * CH;
    if (data[i + 3] < 128) continue;
    o++;
    const r = data[i], g = data[i + 1], bl = data[i + 2];
    if (g > 90 && g > 1.2 * r && g > 1.2 * bl) e++;
    if (Math.max(r, g, bl) > 110) b++;
  }
  opaque[by * mw + bx] = o / (DS * DS);
  eye[by * mw + bx] = e / (DS * DS);
  eyePx += e; brightPx += b;
}
console.log(`原图 ${W}×${H}，降采样 ${mw}×${mh}（${DS}px 一格）；绿色眼睛像素 ${eyePx}，亮像素 ${brightPx}`);

// —— 切帧 ——
const pw = Math.floor(mw / COLS), ph = Math.floor(mh / ROWS);
const frames = [];
for (let r = 0; r < ROWS; r++) for (let c = 0; c < COLS; c++) {
  let x0 = 1e9, x1 = -1, y0 = 1e9, y1 = -1, sum = 0, sx = 0, ex = 0, ey = 0, es = 0;
  for (let y = r * ph; y < (r + 1) * ph; y++) for (let x = c * pw; x < (c + 1) * pw; x++) {
    const o = opaque[y * mw + x];
    if (o < 0.5) continue;
    if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
    sum += o; sx += o * (x + 0.5);
    const e = eye[y * mw + x];
    if (e > 0) { ex += e * (x + 0.5); ey += e * (y + 0.5); es += e; }
  }
  if (sum <= 0) { frames.push(null); continue; }
  frames.push({ x0, x1, y0, y1, px0: c * pw, px1: (c + 1) * pw - 1, cx: sx / sum, bottom: y1 + 1, area: sum, eye: es > 0 ? { x: ex / es, y: ey / es, w: es } : null });
}
const ok = frames.filter(Boolean);
console.log(`面板 ${COLS}×${ROWS}（每格 ${pw}×${ph}）：有内容的帧 ${ok.length} / ${frames.length}`);
if (ok.length !== frames.length) { console.error('有空面板——面板布局和提示词不一致，先看每格的不透明面积：', frames.map((f) => (f ? Math.round(f.area) : 0)).join(' ')); process.exit(2); }

// 眼睛像素太少就退回「亮像素」当眼睛
if (eyePx < 30) {
  console.warn(`绿色眼睛像素太少（${eyePx}），退回用亮像素当眼睛`);
  for (let by = 0; by < mh; by++) for (let bx = 0; bx < mw; bx++) {
    let b = 0;
    for (let y = by * DS; y < (by + 1) * DS; y++) for (let x = bx * DS; x < (bx + 1) * DS; x++) {
      const i = (y * W + x) * CH;
      if (data[i + 3] >= 128 && Math.max(data[i], data[i + 1], data[i + 2]) > 110) b++;
    }
    eye[by * mw + bx] = b / (DS * DS);
  }
  for (const f of frames) {
    let ex = 0, ey = 0, es = 0;
    for (let y = f.y0; y <= f.y1; y++) for (let x = f.x0; x <= f.x1; x++) { const e = eye[y * mw + x]; if (e > 0) { ex += e * (x + 0.5); ey += e * (y + 0.5); es += e; } }
    f.eye = es > 0 ? { x: ex / es, y: ey / es, w: es } : null;
  }
}

// —— 统一缩放、栅格化 ——
const widths = frames.map((f) => f.x1 - f.x0 + 1).sort((a, b) => a - b);
const medW = widths[widths.length >> 1];
const k = CELLS / medW;                                           // 目标格 / 降采样格
const top = Math.max(...frames.map((f) => f.bottom - f.y0));      // 最高的帧（降采样格）
const GW = Math.ceil(medW * k) + 8, GH = Math.ceil(top * k) + 4;  // 目标网格：左右各留 4 格，头顶留 2 格
const cellAt = (x, y, f) => (x < f.px0 || x > f.px1 || y < 0 || y >= mh ? 0 : opaque[y * mw + x]);   // 不越出本帧面板
const outFrames = [];
for (const f of frames) {
  const cells = [];
  for (let j = 0; j < GH; j++) for (let i = 0; i < GW; i++) {
    // 目标格 → 降采样坐标：水平以这一帧自己的重心为中心（各帧面板位置不同，不能跨帧平均），竖直以脚底为基线
    const xa = f.cx + (i - GW / 2) / k, xb = f.cx + (i + 1 - GW / 2) / k;
    const ya = f.bottom - (GH - j) / k, yb = f.bottom - (GH - 1 - j) / k;
    let s = 0, n = 0;
    for (let y = Math.floor(ya); y < Math.ceil(yb); y++) for (let x = Math.floor(xa); x < Math.ceil(xb); x++) {
      const w = (Math.min(x + 1, xb) - Math.max(x, xa)) * (Math.min(y + 1, yb) - Math.max(y, ya));
      if (w <= 0) continue;
      s += w * cellAt(x, y, f); n += w;
    }
    if (n > 0 && s / n >= 0.5) cells.push([i, j]);
  }
  outFrames.push({ cells, eyes: [] });
}

// 眼睛：这一帧里绿色像素的加权重心；横向散得开就按中位数分成两簇。
// 目标格坐标：i = GW/2 + (x - f.cx)·k，j = GH - (bottom - y)·k
for (let n = 0; n < frames.length; n++) {
  const f = frames[n];
  if (!f.eye) continue;
  const pts = [];
  for (let y = f.y0; y <= f.y1; y++) for (let x = f.x0; x <= f.x1; x++) { const e = eye[y * mw + x]; if (e > 0) pts.push([x + 0.5, y + 0.5, e]); }
  const total = pts.reduce((a, p) => a + p[2], 0);
  const meanX = pts.reduce((a, p) => a + p[0] * p[2], 0) / total;
  const varX = pts.reduce((a, p) => a + p[2] * (p[0] - meanX) ** 2, 0) / total;
  const groups = Math.sqrt(varX) * k > 1.5 ? [pts.filter((p) => p[0] <= meanX), pts.filter((p) => p[0] > meanX)] : [pts];
  const eyes = [];
  for (const g of groups) {
    const w = g.reduce((a, p) => a + p[2], 0);
    if (w <= 0) continue;
    const gx = g.reduce((a, p) => a + p[0] * p[2], 0) / w, gy = g.reduce((a, p) => a + p[1] * p[2], 0) / w;
    eyes.push([+(GW / 2 + (gx - f.cx) * k).toFixed(2), +(GH - (f.bottom - gy) * k).toFixed(2)]);
  }
  outFrames[n].eyes = eyes;
}

// 朝向：眼睛在重心的哪一侧
const head = frames.map((f) => (f.eye ? Math.sign(f.eye.x - f.cx) : 0));
const facing = head.reduce((a, b) => a + b, 0);
console.log(`缩放：中位宽 ${medW} 格 → ${CELLS} 格（k = ${k.toFixed(3)}），目标网格 ${GW}×${GH}`);
frames.forEach((f, n) => {
  const o = outFrames[n];
  console.log(`  帧 ${n}：包围盒 ${f.x1 - f.x0 + 1}×${f.y1 - f.y0 + 1}  面积 ${Math.round(f.area)}  重心 x ${f.cx.toFixed(1)}  泼溅 ${o.cells.length}  眼睛 ${o.eyes.length ? o.eyes.map((e) => `(${e[0]}, ${e[1]})`).join(' ') : '无'}  头在${f.eye ? (f.eye.x < f.cx ? '左' : '右') : '?'}`);
});
console.log(`朝向：${facing < 0 ? '面朝左' : facing > 0 ? '面朝右（场景里把 u 取反）' : '看不出来'}`);

const js = `// 由 tools/sprite-to-frames.mjs 生成，别手改。来源：design/cat-walk-sheet-cut.png
// 一格 = 一个泼溅；i 向右、j 向下，脚底在最后一行（j = ${GH - 1}），水平以每帧自己的重心（i = cols / 2）为中心。
export const CAT = {
  cols: ${GW}, rows: ${GH},
  span: ${CELLS},   // 缩放基准：猫身（鼻尖到尾尖）中位宽度占的格数
  facing: ${facing < 0 ? "'left'" : facing > 0 ? "'right'" : "'unknown'"},
  frames: [
${outFrames.map((f) => `    { cells: [${f.cells.map((c) => `[${c[0]},${c[1]}]`).join(',')}], eyes: [${f.eyes.map((e) => `[${e[0]},${e[1]}]`).join(',')}] },`).join('\n')}
  ],
};
`;
fs.writeFileSync(out, js);
console.log(`写出 ${out}（${outFrames.length} 帧，每帧最多 ${Math.max(...outFrames.map((f) => f.cells.length))} 个泼溅）`);

// —— 预览图：八帧横排、每格放大 S 倍，核对轮廓、脚步和眼睛位置（脚底那一行下面画一条灰线）——
const S = opt('scale', 6), PW = (GW + 2) * S, PH = (GH + 3) * S, N = outFrames.length;
const rgb = new Uint8Array(PW * N * PH * 3);
outFrames.forEach((fr, n) => {
  const has = new Set(fr.cells.map((c) => c[0] + ',' + c[1]));
  const eyeAt = new Set(fr.eyes.map((e) => Math.round(e[0]) + ',' + Math.round(e[1])));
  for (let y = 0; y < PH; y++) for (let x = 0; x < PW; x++) {
    const i = Math.floor(x / S) - 1, j = Math.floor(y / S) - 1;
    const o = (y * PW * N + n * PW + x) * 3;
    let c = [196, 202, 212];
    if (j === GH) c = [150, 156, 168];                                    // 地面线（脚底在 j = GH-1）
    if (i === -1 || i === GW || j === -1 || j > GH) c = [232, 236, 242];  // 帧间隔
    if (has.has(i + ',' + j)) c = [18, 22, 38];
    if (eyeAt.has(i + ',' + j)) c = [40, 205, 90];
    rgb[o] = c[0]; rgb[o + 1] = c[1]; rgb[o + 2] = c[2];
  }
});
const preview = out.replace(/\.js$/, '.preview.png');
fs.writeFileSync(preview, encodePNG(PW * N, PH, rgb));
console.log(`预览 ${preview}（${PW * N}×${PH}，每格放大 ${S} 倍）`);
