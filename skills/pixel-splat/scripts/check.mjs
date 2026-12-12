// 自检 + 量画面：无头 Chrome 出一帧，然后检查「像素画该有的硬指标」。
// 写完场景、或者改完参数后跑一次——它抓的是肉眼容易漏掉、但一眼就能看出毛病的东西。
//
//   node check.mjs --project <场景目录> [--size 1280x720] [--t 0] [--query "scale=3"] [--png exports/check.png] [--ref design/ref.jpg]
//                  [--motion 30:8] [--json]
//
// 硬指标（任何一条不过，退出码非 0）：
//   页面报错 = 0        页面里抛出的异常 / console.error
//   被丢掉的泼溅 = 0     集合扩到 3 倍容量还装不下时丢掉的泼溅（场景会缺一块）
//   调色板外颜色 = 0     成片的每个像素都必须落在调色板上（量化之后就是这样）
//   像素块整齐           同一个 scale×scale 的块里所有像素必须同色（否则「像素感」是假的）
//   画面不是空的         至少用到 4 种颜色，且不是整屏一个色
// 软指标（只提示）：每像素泼溅数（密度够不够 / 是不是白烧）、吸附后像素块的大小（哪里变粗了）、
//                    最常用色占比、亮度范围、没用到的调色板颜色；
//                    给了 --ref 时再加「和参考图的差距」（调色板覆盖 / 主色分布 / 亮度 / 分块构图）；
//                    给了 --motion 时再加「相邻两帧之间有多少像素在变」（画面是定格动画还是在沸腾）。
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { openScene, arg, flag, parseSize } from './lib/cdp.mjs';
import { decodePNG, dataUrlToBuffer } from './lib/png.mjs';

// 两张同尺寸的图里 RGB 不同的像素数
function diffCount(a, b) {
  const n = Math.min(a.data.length, b.data.length);
  let d = 0;
  for (let i = 0; i < n; i += a.channels) if (a.data[i] !== b.data[i] || a.data[i + 1] !== b.data[i + 1] || a.data[i + 2] !== b.data[i + 2]) d++;
  return d;
}

const argv = process.argv.slice(2);
if (flag(argv, 'help') || !argv.length) {
  console.log('用法：node check.mjs --project <场景目录> [--size 1280x720] [--t 0] [--query "scale=3"] [--png <文件>] [--ref <参考图>] [--motion 30:8] [--json]');
  process.exit(0);
}
const project = path.resolve(arg(argv, 'project', '.'));
const size = parseSize(arg(argv, 'size', '1280x720'));
const t = +arg(argv, 't', 0);
const query = arg(argv, 'query', '');
const png = arg(argv, 'png');
const refPath = arg(argv, 'ref', '');
const motionArg = arg(argv, 'motion', '');     // fps:frames
const MOTION = motionArg ? motionArg.split(':').map(Number) : null;
if (MOTION && (!Number.isFinite(MOTION[0]) || MOTION[0] <= 0 || !Number.isFinite(MOTION[1]) || MOTION[1] < 2 || MOTION[1] > 240)) { console.error('--motion 的格式是 fps:frames，例如 30:8（2–240 帧）'); process.exit(2); }

const scene = await openScene({ root: project, page: arg(argv, 'page', 'index.html'), size, query, chrome: arg(argv, 'chrome') });
const { page, errors } = scene;
let report;
try {
  const stats = await page.evaluate('window.__splat.stats()');
  const url = await page.evaluate(`(window.__splat.step(${t}), window.__splat.dataURL())`);
  const buf = dataUrlToBuffer(url);
  if (png) { mkdirSync(path.dirname(path.resolve(png)), { recursive: true }); writeFileSync(path.resolve(png), buf); }
  const img = decodePNG(buf);
  const { width, height, channels, data } = img;

  // —— 颜色统计 ——
  const hist = new Map();
  let lumaSum = 0;
  const lumas = new Float32Array(width * height);
  for (let i = 0, k = 0; i < data.length; i += channels, k++) {
    const key = (data[i] << 16) | (data[i + 1] << 8) | data[i + 2];
    hist.set(key, (hist.get(key) || 0) + 1);
    const l = (0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2]) / 255;
    lumas[k] = l; lumaSum += l;
  }
  const sorted = [...hist.entries()].sort((a, b) => b[1] - a[1]);
  const palette = new Set((stats.paletteHex || []).map((h) => h & 0xffffff));
  const offPalette = sorted.filter(([k]) => palette.size && !palette.has(k));
  const used = new Set(sorted.map(([k]) => k));
  const unused = [...palette].filter((k) => !used.has(k)).map((k) => '#' + k.toString(16).padStart(6, '0'));

  // —— 像素块是否整齐 ——
  const s = stats.scale;
  let blockBad = 0, blocks = 0;
  const aligned = width % s === 0 && height % s === 0;
  if (aligned) {
    for (let by = 0; by < height; by += s) for (let bx = 0; bx < width; bx += s) {
      const i0 = (by * width + bx) * channels;
      const key = (data[i0] << 16) | (data[i0 + 1] << 8) | data[i0 + 2];
      let ok = true;
      for (let y = 0; y < s && ok; y++) for (let x = 0; x < s; x++) {
        const i = ((by + y) * width + bx + x) * channels;
        if (((data[i] << 16) | (data[i + 1] << 8) | data[i + 2]) !== key) { ok = false; break; }
      }
      blocks++;
      if (!ok) blockBad++;
    }
  }

  // —— 亮度分布 ——
  const sl = Float32Array.from(lumas).sort();
  const q = (f) => +sl[Math.min(sl.length - 1, Math.floor(f * sl.length))].toFixed(3);

  // —— 对照参考图（可选）——
  // 参考图通常是写实图，成片是量化过的像素画，所以这些数字不会归零；看的是「和上一版比有没有更接近」。
  //   调色板覆盖  参考图里有多少像素落在调色板 0.08 色差以内（调色板表达不了参考图的颜色 → 补档位或重新抽色板）
  //   主色分布重合度  两张图各自按调色板统计颜色占比，1 − ½·Σ|差|（配色和光照像不像）
  //   分块构图差  16×9（或 9×16）网格里每格平均色的差（主体位置、地平线高度对不对）；画幅不同就跳过
  let ref = null, refError = null;
  if (refPath) {
    try {
      const file = path.resolve(refPath);
      const buf = readFileSync(file);
      const ext = path.extname(file).toLowerCase();
      const mime = ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : ext === '.webp' ? 'image/webp' : 'image/png';
      const shot = await page.evaluate(`(async () => {
        const img = new Image(); img.src = 'data:${mime};base64,${buf.toString('base64')}'; await img.decode();
        const LONG = 320, s = LONG / Math.max(img.naturalWidth, img.naturalHeight);
        const w = Math.max(2, Math.round(img.naturalWidth * s)), h = Math.max(2, Math.round(img.naturalHeight * s));
        const c = document.createElement('canvas'); c.width = w; c.height = h;
        const g = c.getContext('2d', { willReadFrequently: true }); g.drawImage(img, 0, 0, w, h);
        const d = g.getImageData(0, 0, w, h).data;
        let bin = ''; for (let i = 0; i < d.length; i += 0x8000) bin += String.fromCharCode.apply(null, d.subarray(i, i + 0x8000));
        return { w, h, ow: img.naturalWidth, oh: img.naturalHeight, b64: btoa(bin) };
      })()`);
      const rgba = Buffer.from(shot.b64, 'base64');
      const pal = (stats.paletteHex || []).map((h) => [(h >> 16) & 255, (h >> 8) & 255, h & 255]);
      const palKey = (c) => (c[0] << 16) | (c[1] << 8) | c[2];
      const total = width * height;
      const outHist = new Float64Array(pal.length);
      for (const [k, n] of hist) { const i = pal.findIndex((c) => palKey(c) === k); if (i >= 0) outHist[i] = n / total; }
      const refHist = new Float64Array(pal.length), refLum = [];
      let distSum = 0, near = 0, seen = 0;
      for (let i = 0, n = shot.w * shot.h; i < n; i++) {
        if (rgba[i * 4 + 3] < 128) continue;                     // 透明像素不算
        const r = rgba[i * 4], g = rgba[i * 4 + 1], b = rgba[i * 4 + 2];
        let best = 0, bd = Infinity;
        for (let c = 0; c < pal.length; c++) { const dr = r - pal[c][0], dg = g - pal[c][1], db = b - pal[c][2], d = dr * dr + dg * dg + db * db; if (d < bd) { bd = d; best = c; } }
        refHist[best]++; seen++;
        const dist = Math.sqrt(bd) / 441.673;                    // 0..1：RGB 立方体的对角线 = 255·√3
        distSum += dist; if (dist < 0.08) near++;
        refLum.push((0.2126 * r + 0.7152 * g + 0.0722 * b) / 255);
      }
      const aspectOut = width / height, aspectRef = shot.ow / shot.oh;
      let composition = null;
      if (pal.length && Math.abs(Math.log(aspectOut / aspectRef)) < 0.06) {
        const GX = aspectOut >= 1 ? 16 : 9, GY = aspectOut >= 1 ? 9 : 16, NC = GX * GY;
        const acc = () => ({ r: new Float64Array(NC), g: new Float64Array(NC), b: new Float64Array(NC), c: new Float64Array(NC) });
        const A = acc(), B = acc();
        for (let y = 0; y < shot.h; y++) for (let x = 0; x < shot.w; x++) {
          const i = (y * shot.w + x) * 4; if (rgba[i + 3] < 128) continue;
          const k = Math.min(GY - 1, Math.floor((y / shot.h) * GY)) * GX + Math.min(GX - 1, Math.floor((x / shot.w) * GX));
          A.r[k] += rgba[i]; A.g[k] += rgba[i + 1]; A.b[k] += rgba[i + 2]; A.c[k]++;
        }
        for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
          const i = (y * width + x) * channels;
          const k = Math.min(GY - 1, Math.floor((y / height) * GY)) * GX + Math.min(GX - 1, Math.floor((x / width) * GX));
          B.r[k] += data[i]; B.g[k] += data[i + 1]; B.b[k] += data[i + 2]; B.c[k]++;
        }
        let sum = 0, worst = 0, worstK = -1, used = 0;
        for (let k = 0; k < NC; k++) {
          if (!A.c[k] || !B.c[k]) continue;
          const d = (Math.abs(A.r[k] / A.c[k] - B.r[k] / B.c[k]) + Math.abs(A.g[k] / A.c[k] - B.g[k] / B.c[k]) + Math.abs(A.b[k] / A.c[k] - B.b[k] / B.c[k])) / 3 / 255;
          sum += d; used++; if (d > worst) { worst = d; worstK = k; }
        }
        composition = { grid: `${GX}x${GY}`, mean: +(sum / Math.max(1, used)).toFixed(3), worst: +worst.toFixed(3), worstCell: worstK < 0 ? null : [worstK % GX + 1, Math.floor(worstK / GX) + 1] };
      }
      const rl = Float32Array.from(refLum).sort();
      const rq = (f) => +rl[Math.min(rl.length - 1, Math.floor(f * rl.length))].toFixed(3);
      let l1 = 0;
      for (let i = 0; i < pal.length; i++) l1 += Math.abs(refHist[i] / Math.max(1, seen) - outHist[i]);
      ref = {
        file: path.basename(file), size: `${shot.ow}x${shot.oh}`,
        coverage: +(near / Math.max(1, seen)).toFixed(3), meanDist: +(distSum / Math.max(1, seen)).toFixed(3),
        overlap: +(1 - 0.5 * l1).toFixed(3),
        luma: { p05: rq(0.05), p50: rq(0.5), p95: rq(0.95) },
        composition,
      };
    } catch (e) { refError = e.message; }
  }

  // —— 运动（可选）：--motion fps:frames —— 冻结机位后连续出 frames 帧，量相邻两帧之间变化的像素占比
  // 像素画里的火、烟、水波应该「一拍一拍」地变：8 帧里换 2–3 次形是正常的，每一帧都换一大片就是沸腾。
  let motion = null;
  if (MOTION) {
    const [f, n] = MOTION;
    await page.evaluate('window.__splat.freeze()');
    const shares = [];
    let prev = null, total = 1;
    for (let i = 0; i < n; i++) {
      const im = decodePNG(dataUrlToBuffer(await page.evaluate(`(window.__splat.step(${t + i / f}), window.__splat.dataURL())`)));
      total = im.width * im.height;
      if (prev) shares.push(+(diffCount(prev, im) / total).toFixed(5));
      prev = im;
    }
    const changed = shares.filter((s) => s > 0).length;
    motion = { fps: f, frames: n, shares, changed, mean: +(shares.reduce((a, b) => a + b, 0) / shares.length).toFixed(5) };
  }

  const top = sorted.slice(0, 5).map(([k, n]) => ({ color: '#' + k.toString(16).padStart(6, '0'), share: +(n / (width * height)).toFixed(4) }));
  const fails = [];
  if (errors.length) fails.push(`页面报错 ${errors.length} 个`);
  if (stats.dropped) fails.push(`有 ${stats.dropped} 个泼溅因为集合容量不够被丢掉（场景缺东西）：加大 new SplatSet(容量)`);
  if (offPalette.length) fails.push(`调色板外颜色 ${offPalette.length} 种`);
  if (aligned && blockBad) fails.push(`不整齐的像素块 ${blockBad} / ${blocks}`);
  if (!aligned) fails.push(`输出尺寸 ${width}×${height} 不是像素倍率 ${s} 的整数倍（像素块边缘会不齐）`);
  if (sorted.length < 4) fails.push(`只用到 ${sorted.length} 种颜色，画面是空的`);
  if (refError) fails.push(`参考图读不出来（--ref ${refPath}）：${refError}`);
  const warns = [];
  const spp = stats.perPx || null, blk = stats.block || null;
  // 阈值 4：斜着看的面（地面、海面、屋面）本来就是「宽 2–3 × 高 1」的横条，那是设计如此、不是变粗；
  // 长边到 4 个像素以上才是真的稀了（示例灯塔默认 p90 = 3；?detail=0.5 降到 5，窗框、砖缝已经开始糊）。
  if (blk && blk.p90 !== null && blk.p90 >= 4) warns.push(`有些地方泼溅不够密，吸附后被放大成 ${blk.p90} 像素的块（p90），那里画面会变粗：调高 density 里的 perPx，或用 view.density 按视距分配`);
  if (spp && spp.median !== null && spp.median > 4) warns.push(`中位每像素 ${spp.median} 个泼溅，密度偏高：同一个像素上落了好几个只留最近的那个，多出来的白烧性能`);
  if (top[0].share > 0.75) warns.push(`最常用色占 ${(top[0].share * 100).toFixed(0)}%，画面大片空白`);
  if (q(0.95) - q(0.05) < 0.12) warns.push(`亮度范围太窄（p05 ${q(0.05)} → p95 ${q(0.95)}），画面发灰`);
  if (unused.length > palette.size * 0.4) warns.push(`调色板有 ${unused.length} 色没用上：${unused.slice(0, 8).join(' ')}${unused.length > 8 ? ' …' : ''}`);
  if (motion) {
    if (motion.changed === 0) warns.push('机位冻结后这些帧完全一样：场景里没有会动的东西，或者 update 没被调用');
    else if (motion.changed === motion.shares.length && motion.mean > 0.15) warns.push(`每一帧都有 ${(motion.mean * 100).toFixed(0)}% 的像素在变：画面在沸腾——把时间量化成台阶（引擎自带的闪烁用 glowFlickerHz，场景自己的动画在 update 里按拍取值）`);
  }
  if (ref) {
    if (ref.coverage < 0.6) warns.push(`参考图里只有 ${(ref.coverage * 100).toFixed(0)}% 的颜色落在调色板 0.08 色差内：调色板表达不了参考图的一部分颜色，补档位或重新抽色板`);
    if (ref.overlap < 0.4) warns.push(`主色分布和参考图的重合度只有 ${ref.overlap}：先对照参考图改配色和光照（参考图是写实图、渐变多，这个数字不会到 1）`);
    if (ref.composition && ref.composition.mean > 0.15) warns.push(`分块构图差 ${ref.composition.mean}：构图和参考图差得远，先对机位（主体位置、地平线高度）`);
    if (!ref.composition) warns.push(`参考图画幅（${ref.size}）和成片（${width}×${height}）不同：分块构图对比已跳过`);
  }

  report = {
    ok: fails.length === 0,
    size: `${width}x${height}`, scale: s, low: `${stats.lowW}x${stats.lowH}`,
    splats: stats.splats, solid: stats.solid, glow: stats.glow, dropped: stats.dropped || 0, parts: stats.parts || null, buildMs: stats.buildMs, palette: stats.palette,
    distinctColors: sorted.length, offPalette: offPalette.map(([k, n]) => ({ color: '#' + k.toString(16).padStart(6, '0'), pixels: n })),
    blockViolations: aligned ? blockBad : null, blocks: aligned ? blocks : null,
    top, luma: { mean: +(lumaSum / (width * height)).toFixed(3), p05: q(0.05), p50: q(0.5), p95: q(0.95) },
    snap: !!stats.snap, perPx: stats.perPx || null, block: stats.block || null,
    motion,
    ref,
    unusedPalette: unused, errors, warns, fails,
  };
} finally {
  await scene.close();
}

if (flag(argv, 'json')) console.log(JSON.stringify(report, null, 2));
else {
  console.log(`尺寸 ${report.size} · 像素 ×${report.scale}（内部 ${report.low}）· ${(report.splats / 1e6).toFixed(2)}M 泼溅（不透明 ${report.solid.join(' + ')} · 发光 ${report.glow.join(' + ')}）· 生成 ${report.buildMs} ms`);
  if (report.parts) console.log('各部分：' + Object.entries(report.parts).map(([k, v]) => `${k} ${(v / 1000).toFixed(0)}k`).join(' · '));
  console.log(`颜色 ${report.distinctColors} 种 / 调色板 ${report.palette} 色 · 像素块 ${report.blockViolations === null ? '跳过（尺寸不对齐）' : `${report.blocks - report.blockViolations}/${report.blocks} 整齐`}`);
  console.log(`亮度 平均 ${report.luma.mean}（p05 ${report.luma.p05} · p50 ${report.luma.p50} · p95 ${report.luma.p95}）`);
  if (report.ref) {
    const r = report.ref;
    console.log(`对照参考图 ${r.file}（${r.size}）`);
    console.log(`  调色板覆盖 ${(r.coverage * 100).toFixed(0)}%（0.08 色差内）· 平均色差 ${r.meanDist}`);
    console.log(`  主色分布重合度 ${r.overlap}（1 = 完全一致）`);
    console.log(`  亮度 p05 / p50 / p95：参考图 ${r.luma.p05} / ${r.luma.p50} / ${r.luma.p95} · 成片 ${report.luma.p05} / ${report.luma.p50} / ${report.luma.p95}`);
    if (r.composition) console.log(`  分块构图差 ${r.composition.mean}（${r.composition.grid} 网格；最差的一格：第 ${r.composition.worstCell[0]} 列第 ${r.composition.worstCell[1]} 行 ${r.composition.worst}）`);
  }
  if (report.perPx) console.log(`每像素泼溅 p10 ${report.perPx.p10} · 中位 ${report.perPx.median} · p90 ${report.perPx.p90}（1–2 最好）`);
  if (report.block) console.log(`吸附后像素块 p10 ${report.block.p10} · 中位 ${report.block.median} · p90 ${report.block.p90}（1 = 一个泼溅正好一个像素）`);
  if (report.motion) {
    const m = report.motion;
    console.log(`运动（${m.fps} fps × ${m.frames} 帧，机位冻结）：相邻帧变化 ${m.shares.map((s) => (s * 100).toFixed(1) + '%').join(' · ')} → ${m.frames} 帧里 ${m.changed} 次换形，平均 ${(m.mean * 100).toFixed(1)}%`);
  }
  console.log(`最常用：` + report.top.map((c) => `${c.color} ${(c.share * 100).toFixed(1)}%`).join('  '));
  for (const w of report.warns) console.log('提示：' + w);
  for (const f of report.fails) console.log('不过：' + f);
  if (report.errors.length) console.log('页面报错：\n  ' + report.errors.slice(0, 8).join('\n  '));
  console.log(report.ok ? '自检通过' : '自检未通过');
}
process.exit(report.ok ? 0 : 1);   // 不等残留的句柄：脚本跑完就该立刻退出
