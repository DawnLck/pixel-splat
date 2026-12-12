// 精灵图 → 2.5D 泼溅帧：把侧影挤出厚度，转视角时不会变成一张纸。
//
//   node tools/sprite-to-25d.mjs <精灵图> <输出 js> [--cells 46] [--cols 4 --rows 2] [--order 3,2,1] [--phase 0.25,0.62,0.75]
//        [--length 0.68] [--thick 0.85] [--dcap 0.085] [--far 0.045] [--white] [--scale 6]
//
//   --white   白底 JPG / PNG 当透明背景（面板边线会先清掉 4 像素）
//   --order   帧序（从 1 起，空格或逗号分隔）；不给就按图上的顺序
//   --phase   每帧的步态相位（0–1，和 --order 一一对应），每帧时长按相位差分配；不给就每帧等长
//
// 做法：
//   1. 逐像素分类：透明 / 身体（近侧腿、躯干、头、尾巴）/ 远侧腿（比身体略亮的灰）/ 眼睛（绿）；
//   2. 每个面板（cols×rows）取包围盒、脚底、重心，所有帧共用一个缩放（各帧宽度中位数 → --cells 格）；
//   3. 厚度：每个像素到轮廓的最近距离 d → 半厚 z = --thick × min(d, --dcap)。
//      躯干最厚处约 7 厘米，腿和尾巴因为窄自然变细；远侧腿整体往后挪 --far 米（参考图里它本来就是灰的）；
//   4. 每一格沿厚度方向铺 ceil(2z / 格宽) + 1 层泼溅——从任何角度看都是实心的；
//   5. 眼睛不栅格化（太小会被平均掉）：输出每帧眼睛的位置和它所在处的半厚，场景在两侧各放一颗。
// 帧里的坐标：u 向右、v 向上、w 朝向镜头（单位都是格），脚底在 v = 0.5，水平以每帧自己的重心（u = 0）为中心。
import fs from 'node:fs';
import { decodePNG, encodePNG } from '../../../skills/pixel-splat/scripts/lib/png.mjs';

const argv = process.argv.slice(2);
const [src, out] = argv;
const opt = (k, d) => { const i = argv.indexOf('--' + k); return i >= 0 ? argv[i + 1] : d; };
const flag = (k) => argv.includes('--' + k);
const CELLS = opt('cells', 46), COLS = opt('cols', 4), ROWS = opt('rows', 2);
const LENGTH = opt('length', 0.68);                 // 鼻尖到尾尖多少米
const THICK = opt('thick', 0.85), DCAP = opt('dcap', 0.085), FAR = opt('far', 0.045);
const WHITE = flag('white'), MARGIN = 4;
const ORDER = opt('order', '') ? opt('order', '').split(/[\s,]+/).filter(Boolean).map(Number) : null;
// 每帧在步态里的相位（0–1，和 --order 一一对应）：每帧时长按「到下一帧的相位差」分配。
// 这样支撑腿在画面里后扫的格数和它该走的相位差成正比，脚底不打滑；不给就每帧等长。
const PHASE = opt('phase', '') ? opt('phase', '').split(/[\s,]+/).filter(Boolean).map(Number) : null;
if (!src || !out) { console.error('用法：node tools/sprite-to-25d.mjs <精灵图> <输出 js> [--cells 46] [--cols 4 --rows 2] [--order 3,2,1] [--phase 0.25,0.62,0.75] [--length 0.68] [--thick 0.85] [--dcap 0.085] [--far 0.045] [--white]'); process.exit(1); }

const img = decodePNG(fs.readFileSync(src));
const { width: W, height: H, channels: CH, data } = img;
const pw = Math.floor(W / COLS), ph = Math.floor(H / ROWS);

// —— 1. 分类 ——
const cls = new Uint8Array(W * H);                  // 0 空 · 1 身体 · 2 远侧腿 · 3 眼睛
let nBody = 0, nFar = 0, nEye = 0;
for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
  const i = (y * W + x) * CH;
  if ((CH === 4 ? data[i + 3] : 255) < 128) continue;
  const r = data[i], g = data[i + 1], b = data[i + 2];
  if (WHITE && Math.min(r, g, b) > 235) continue;
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
  if (g > 90 && g > 1.2 * r && g > 1.2 * b) { cls[y * W + x] = 3; nEye++; }
  else if (mx - mn <= 12 && mx >= 13 && mx <= 90) { cls[y * W + x] = 2; nFar++; }   // 远侧腿：比墨色亮一档的灰（参考图里约 20–25）
  else { cls[y * W + x] = 1; nBody++; }
}
for (let r = 0; r < ROWS; r++) for (let c = 0; c < COLS; c++)        // 面板边线
  for (let y = 0; y < ph; y++) for (let x = 0; x < pw; x++)
    if (x < MARGIN || x >= pw - MARGIN || y < MARGIN || y >= ph - MARGIN) cls[(r * ph + y) * W + c * pw + x] = 0;
// 抗锯齿的灰边（黑身体挨着白底）只有 1 像素宽，会被误判成远侧腿：3×3 邻域的平均亮度落在「远侧腿的灰」里才算
for (let y = 1; y < H - 1; y++) for (let x = 1; x < W - 1; x++) {
  if (cls[y * W + x] !== 2) continue;
  let s = 0;
  for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) { const i = ((y + dy) * W + x + dx) * CH; s += Math.max(data[i], data[i + 1], data[i + 2]); }
  if (s / 9 < 15 || s / 9 > 60) cls[y * W + x] = 1;
}
console.log(`原图 ${W}×${H}（${CH} 通道${WHITE ? '，白底当透明' : ''}）：身体像素 ${nBody}，远侧腿像素 ${nFar}，眼睛像素 ${nEye}`);

// —— 2. 每个面板的包围盒、脚底、重心、眼睛；到轮廓的距离 ——
function chamfer(mask, w, h) {                      // 每个真像素到最近的假像素的距离（两遍 3-4 倒角，误差百分之几，够用）
  const d = new Float64Array(w * h);                // 必须 64 位：32 位存不下 1e9 + 1，距离传不出去
  for (let i = 0; i < w * h; i++) d[i] = mask[i] ? 1e9 : 0;
  const relax = (t, s, add) => { const v = d[s] + add; if (v < d[t]) d[t] = v; };   // t = 当前像素，s = 邻居
  for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) {
    const t = j * w + i;
    if (i > 0) relax(t, t - 1, 1);
    if (j > 0) { relax(t, t - w, 1); if (i > 0) relax(t, t - w - 1, 1.4142); if (i < w - 1) relax(t, t - w + 1, 1.4142); }
  }
  for (let j = h - 1; j >= 0; j--) for (let i = w - 1; i >= 0; i--) {
    const t = j * w + i;
    if (i < w - 1) relax(t, t + 1, 1);
    if (j < h - 1) { relax(t, t + w, 1); if (i < w - 1) relax(t, t + w + 1, 1.4142); if (i > 0) relax(t, t + w - 1, 1.4142); }
  }
  return d;
}
const frames = [];
for (let r = 0; r < ROWS; r++) for (let c = 0; c < COLS; c++) {
  const px0 = c * pw, py0 = r * ph, mask = new Uint8Array(pw * ph);
  let x0 = 1e9, x1 = -1, y0 = 1e9, y1 = -1, sum = 0, sx = 0, ex = 0, ey = 0, es = 0;
  for (let y = 0; y < ph; y++) for (let x = 0; x < pw; x++) {
    const k = cls[(py0 + y) * W + px0 + x];
    if (!k) continue;
    mask[y * pw + x] = 1;
    if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
    sum++; sx += x + 0.5;
    if (k === 3) { ex += x + 0.5; ey += y + 0.5; es++; }
  }
  if (!sum) { frames.push(null); continue; }
  const dist = chamfer(mask, pw, ph);
  let ed = 0;                                       // 眼睛处的平均距离
  for (let y = 0; y < ph; y++) for (let x = 0; x < pw; x++) if (cls[(py0 + y) * W + px0 + x] === 3) ed += dist[y * pw + x];
  // 对齐用躯干：头、背和尾巴上半截在各帧里是一样的，腿怎么摆都不影响它（用整体重心的话，腿一迈身体就跟着晃）
  const yBody = y0 + 0.45 * (y1 - y0);
  let bs = 0, bn = 0;
  for (let y = 0; y < yBody; y++) for (let x = 0; x < pw; x++) if (cls[(py0 + y) * W + px0 + x]) { bs += x + 0.5; bn++; }
  // 全部换成全图坐标（后面按格取像素时直接用），面板原点另存在 px0 / py0
  frames.push({ n: r * COLS + c, px0, py0, x0: px0 + x0, x1: px0 + x1, y0: py0 + y0, y1: py0 + y1, bottom: py0 + y1 + 1, area: sum, cx: px0 + bs / bn, cxAll: px0 + sx / sum, dist, eye: es ? { x: px0 + ex / es, y: py0 + ey / es, d: ed / es, w: es } : null });
}
if (frames.some((f) => !f)) { console.error('有空面板——面板布局和图不一致：', frames.map((f) => (f ? f.area : 0)).join(' ')); process.exit(2); }
if (nEye < 30) console.warn(`绿色眼睛像素太少（${nEye}），眼睛可能没画出来`);

// —— 3. 统一缩放、栅格化、挤出 ——
const widths = frames.map((f) => f.x1 - f.x0 + 1).sort((a, b) => a - b);
const medW = widths[widths.length >> 1];
const k = CELLS / medW, mpp = LENGTH / medW, cellM = LENGTH / CELLS;     // 格 / 像素、米 / 像素、米 / 格
const top = Math.max(...frames.map((f) => f.bottom - f.y0));
const GW = Math.ceil(medW * k) + 8, GH = Math.ceil(top * k) + 4;
console.log(`缩放：中位宽 ${medW} 像素 → ${CELLS} 格（1 格 = ${(cellM * 100).toFixed(2)} 厘米），目标网格 ${GW}×${GH}；半厚系数 ${THICK}，上限 ${DCAP} 米，远侧腿后挪 ${FAR} 米`);

const outFrames = frames.map((f) => {
  const cells = [];
  for (let j = 0; j < GH; j++) for (let i = 0; i < GW; i++) {
    const xa = f.cx + (i - GW / 2) / k, xb = xa + 1 / k, ya = f.bottom - (GH - j) / k, yb = ya + 1 / k;
    let n = 0, wb = 0, wf = 0, ds = 0, df = 0;
    for (let y = Math.floor(ya); y < Math.ceil(yb); y++) for (let x = Math.floor(xa); x < Math.ceil(xb); x++) {
      const w = (Math.min(x + 1, xb) - Math.max(x, xa)) * (Math.min(y + 1, yb) - Math.max(y, ya));
      if (w <= 0) continue;
      n += w;
      if (x < f.px0 || x >= f.px0 + pw || y < f.py0 || y >= f.py0 + ph) continue;      // 面板外算空
      const c = cls[y * W + x];
      if (!c) continue;
      const dd = f.dist[(y - f.py0) * pw + (x - f.px0)];
      if (c === 2) { wf += w; df += w * dd; } else { wb += w; ds += w * dd; }
    }
    if (n <= 0 || (wb + wf) / n < 0.5) continue;
    const far = wf / (wb + wf) >= 0.4;
    const zHalf = THICK * Math.min((far ? df / wf : ds / wb) * mpp, DCAP);
    cells.push({ i, j, far, zHalf, layers: Math.max(1, Math.ceil((2 * zHalf) / cellM - 0.25)) + 1 });
  }
  const has = new Set(cells.map((c) => c.i + ',' + c.j));
  const splats = [];
  let zMax = 0, nFarCells = 0, maxLayers = 0;
  for (const c of cells) {
    const rim = !c.far && c.j < GH * 0.5 && (!has.has(c.i + ',' + (c.j - 1)) || !has.has(c.i + ',' + (c.j - 2)));   // 每列最上面两格，只给躯干以上（背、头顶、尾巴上半截），腿和爪子不画
    const zc = c.far ? -FAR : 0, u = c.i - GW / 2 + 0.5, v = GH - 0.5 - c.j;
    if (c.far) nFarCells++;
    if (c.layers > maxLayers) maxLayers = c.layers;
    if (c.zHalf > zMax) zMax = c.zHalf;
    for (let l = 0; l < c.layers; l++) {
      const w = zc + (c.layers > 1 ? c.zHalf * ((2 * l) / (c.layers - 1) - 1) : 0);
      splats.push(+u.toFixed(2), +v.toFixed(2), +(w / cellM).toFixed(3), c.far ? 2 : rim ? 1 : 0);
    }
  }
  const eye = f.eye ? [+((f.eye.x - f.cx) * k).toFixed(2), +((f.bottom - f.eye.y) * k - 0.5).toFixed(2), +((THICK * Math.min(f.eye.d * mpp, DCAP)) / cellM).toFixed(3)] : null;   // 和泼溅同一套坐标：u 以重心为中心，v 向上、以脚底为 0
  // 脚掌（只用来核对腿的相位和定步幅）：从最下面一行往上找连着的格，上一行的 run 如果和下一行已有的 run 挨着就算同一只脚
  const paws = [];
  for (const j of [GH - 1, GH - 2, GH - 3]) {
    for (let i = 0; i < GW; i++) {
      if (!has.has(i + ',' + j)) continue;
      let e = i, far = 0, cnt = 0;
      while (has.has(e + ',' + j)) { const c = cells.find((q) => q.i === e && q.j === j); if (c.far) far++; cnt++; e++; }
      const mid = (i + e - 1) / 2 - GW / 2 + 0.5;
      if (!paws.some((p) => Math.abs(p.i - mid) < 2.5 && p.j === j + 1)) paws.push({ i: mid, j, far: far * 2 >= cnt, w: cnt });
      i = e;
    }
  }
  paws.sort((p, q) => p.i - q.i);
  return { n: f.n + 1, cells: cells.length, farCells: nFarCells, splats, eye, paws, zMax, maxLayers };
});

outFrames.forEach((o) => {
  console.log(`  帧 ${o.n}：格 ${o.cells}（远侧腿 ${o.farCells} 格），泼溅 ${o.splats.length / 4}（最厚 ${o.maxLayers} 层，半厚 ${(o.zMax * 100).toFixed(1)} 厘米）  眼睛 ${o.eye ? `(${o.eye.join(', ')})` : '无'}  脚掌 ${o.paws.map((p) => `${p.far ? '远' : '近'}${p.i.toFixed(1)}${p.j < GH - 1 ? '↑' : ''}`).join(' ') || '—'}  躯干中心 ${(frames[o.n - 1].cx - frames[o.n - 1].cxAll).toFixed(1)} 像素`);
});

// —— 4. 帧序 ——
let ordered = outFrames;
if (ORDER) {
  if (ORDER.some((n) => !Number.isInteger(n) || n < 1 || n > outFrames.length) || new Set(ORDER).size !== ORDER.length) { console.error(`--order 只能是不重复的 1–${outFrames.length}：${ORDER.join(',')}`); process.exit(2); }
  ordered = ORDER.map((n) => outFrames[n - 1]);
  console.log(`帧序：${ORDER.join(' → ')}（循环播放）`);
}
const head = frames.map((f) => (f.eye ? Math.sign(f.eye.x - f.cx) : 0)).reduce((a, b) => a + b, 0);
console.log(`朝向：${head < 0 ? '面朝左' : head > 0 ? '面朝右（场景里把 u 取反）' : '看不出来'}`);
let dur = null;
if (PHASE) {
  if (PHASE.length !== ordered.length) { console.error(`--phase 要和 --order 一样长（${PHASE.length} 个相位，${ordered.length} 帧）`); process.exit(2); }
  dur = PHASE.map((p, i) => { const d = ((PHASE[(i + 1) % PHASE.length] - p) % 1 + 1) % 1; if (!(d > 0)) { console.error('--phase 里相邻两帧的相位不能相同'); process.exit(2); } return d; });
  const sum = dur.reduce((a, b) => a + b, 0);
  dur = dur.map((d) => +(d / sum).toFixed(4));
  console.log(`每帧时长（按相位差，归一化）：${dur.join(' / ')}`);
}

const js = `// 由 tools/sprite-to-25d.mjs 生成，别手改。来源：${src}
${ORDER ? `// 帧序：${ORDER.join(' → ')}（原图第几帧），循环播放\n` : ''}${dur ? `// dur：每帧时长占比（按步态相位 ${PHASE.join(' → ')} 的相位差），一个循环加起来是 1\n` : ''}// 一格 = ${(cellM * 100).toFixed(2)} 厘米；每个泼溅 [u, v, w, 类别]：u 向右、v 向上、w 朝向镜头（格），脚底在 v = 0.5，水平以每帧的躯干中心为中心。
// 类别：0 身体 · 1 背上的亮边 · 2 远侧腿（已往后挪 ${FAR} 米）。eye = [u, v, 半厚]：场景在 ±w 两侧各放一颗眼睛。
export const CAT25 = {
  cols: ${GW}, rows: ${GH},
  span: ${CELLS},   // 缩放基准：猫身（鼻尖到尾尖）中位宽度占的格数
  cell: ${+cellM.toFixed(5)},   // 一格多少米
  facing: ${head < 0 ? "'left'" : head > 0 ? "'right'" : "'unknown'"},
${dur ? `  dur: [${dur.join(', ')}],\n` : ''}
  frames: [
${ordered.map((f) => `    { n: ${f.splats.length / 4}, eye: ${f.eye ? `[${f.eye.join(', ')}]` : 'null'}, s: [${f.splats.join(',')}] },`).join('\n')}
  ],
};
`;
fs.writeFileSync(out, js);
console.log(`写出 ${out}（${ordered.length} 帧，每帧最多 ${Math.max(...ordered.map((f) => f.splats.length / 4))} 个泼溅）`);

// —— 5. 预览：三行分别是绕竖轴转 0° / 50° / 70° 看到的同一批泼溅（远的先画），核对轮廓、厚度和腿的前后层 ——
const S = opt('scale', 6), YAWS = [0, 50, 70], N = ordered.length, PW = (GW + 6) * S, PH = (GH + 3) * S, HT = PH * YAWS.length;
const rgb = new Uint8Array(PW * N * HT * 3);
YAWS.forEach((deg, row) => {
  const a = (deg * Math.PI) / 180, ca = Math.cos(a), sa = Math.sin(a);
  ordered.forEach((fr, n) => {
    const pts = [];
    for (let q = 0; q < fr.splats.length; q += 4) { const u = fr.splats[q], v = fr.splats[q + 1], w = fr.splats[q + 2]; pts.push([u * ca + w * sa, v, w * ca - u * sa, fr.splats[q + 3]]); }
    if (fr.eye) for (const sgn of [1, -1]) { const w = fr.eye[2] * sgn + 0.3 * sgn; pts.push([fr.eye[0] * ca + w * sa, fr.eye[1], w * ca - fr.eye[0] * sa, 3]); }   // 眼睛比表面再往外 0.3 格，模拟场景里「朝镜头挪一点」
    pts.sort((p, q) => p[2] - q[2]);
    for (let y = 0; y < PH; y++) for (let x = 0; x < PW; x++) {          // 底色：帧间隔、地面线
      const o = ((row * PH + y) * PW * N + n * PW + x) * 3;
      const gx = x / S - 3 - GW / 2, c = gx < -GW / 2 - 2.5 || gx > GW / 2 + 3.5 ? [232, 236, 242] : y === (GH + 1) * S ? [150, 156, 168] : [196, 202, 212];
      rgb[o] = c[0]; rgb[o + 1] = c[1]; rgb[o + 2] = c[2];
    }
    for (const p of pts) {                                                // 远的先画，近的盖上去
      const ox = p[0] + GW / 2 + 3;
      const x0 = Math.max(0, Math.floor((ox - 0.62) * S)), x1 = Math.min(PW - 1, Math.ceil((ox + 0.62) * S) - 1);
      const y0 = Math.max(0, Math.floor((GH + 1 - p[1] - 0.62) * S)), y1 = Math.min(PH - 1, Math.ceil((GH + 1 - p[1] + 0.62) * S) - 1);
      const oy = row * PH;
      const c = p[3] === 3 ? [40, 205, 90] : p[3] === 2 ? [58, 66, 84] : p[3] === 1 ? [30, 92, 104] : [18, 22, 38];
      for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) { const o = ((oy + y) * PW * N + n * PW + x) * 3; rgb[o] = c[0]; rgb[o + 1] = c[1]; rgb[o + 2] = c[2]; }
    }
  });
});
const preview = out.replace(/\.js$/, '.preview.png');
fs.writeFileSync(preview, encodePNG(PW * N, HT, rgb));
console.log(`预览 ${preview}（${PW * N}×${HT}，每格放大 ${S} 倍；行 = 转角 ${YAWS.join('° / ')}°）`);
