// 颜色数学（不依赖 three，Node 脚本也能直接 import）：hex 换算、混色、色带、调色板的色差空档。
// 调色板是像素泼溅画风的骨架：成片的每个像素最终都会被量化到这张表上，
// 所以场景里的颜料（反照率 / 自发光）也尽量从表里取——取表外的颜色等于让量化器替你做决定，色相会飘。

// 0xrrggbb → [r, g, b]（0..1）
export const hex = (h) => [((h >> 16) & 255) / 255, ((h >> 8) & 255) / 255, (h & 255) / 255];
const c01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
export const toHex = (c) => (Math.round(c01(c[0]) * 255) << 16) | (Math.round(c01(c[1]) * 255) << 8) | Math.round(c01(c[2]) * 255);
export const toCss = (c) => '#' + toHex(c).toString(16).padStart(6, '0');

export const mix3 = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
export const scale3 = (c, k) => [c[0] * k, c[1] * k, c[2] * k];
export const luma = (c) => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
export const dist3 = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

// 分段线性色带：stops = [[t, color], ...]，t 递增。给「随高度 / 随参数换色」用。
export function ramp(stops, t) {
  if (t <= stops[0][0]) return stops[0][1];
  for (let i = 1; i < stops.length; i++) {
    if (t <= stops[i][0]) {
      const [t0, c0] = stops[i - 1], [t1, c1] = stops[i];
      return mix3(c0, c1, (t - t0) / (t1 - t0));
    }
  }
  return stops[stops.length - 1][1];
}

// 命名颜料：names = { 名字: 0xrrggbb } → { 名字: [r,g,b] }。场景里写 PIG.stone 比写数组好读
export function pigments(names) {
  const out = {};
  for (const k of Object.keys(names)) out[k] = hex(names[k]);
  return out;
}

// 调色板里所有色对的色差（升序、去重，保留 3 位）。
export function pairGaps(hexList, max = 0.4) {
  const cols = hexList.map(hex);
  const ds = [];
  for (let i = 0; i < cols.length; i++) for (let j = i + 1; j < cols.length; j++) {
    const d = dist3(cols[i], cols[j]);
    if (d <= max) ds.push(Math.round(d * 1000) / 1000);
  }
  return [...new Set(ds)].sort((a, b) => a - b);
}

// 相邻色差之间最宽的若干个缺口 [{ lo, hi, width }]，按宽度降序。
// 抖动「门槛」（dither.gap）要落在某个缺口里：门槛以下的色对太接近，抖出来是规则点阵而不是渐变；
// 门槛附近又不能正好压着一对色，否则那对色会突然开始抖。取缺口的中间值最稳。
export function gapHoles(hexList, max = 0.4, top = 5) {
  const ds = pairGaps(hexList, max);
  const holes = [];
  for (let i = 1; i < ds.length; i++) if (ds[i] - ds[i - 1] > 0.004) holes.push({ lo: ds[i - 1], hi: ds[i], width: +(ds[i] - ds[i - 1]).toFixed(3) });
  return holes.sort((a, b) => b.width - a.width).slice(0, top);
}

// 建议的门槛：最宽的那个缺口（只在 0.03–0.25 之间挑，太大等于不抖、太小等于全抖）
export function suggestGap(hexList) {
  const holes = gapHoles(hexList, 0.4, 12).filter((h) => h.lo >= 0.03 && h.hi <= 0.25);
  if (!holes.length) return { gap: 0.125, hole: null };
  const h = holes[0];
  return { gap: +((h.lo + h.hi) / 2).toFixed(3), hole: h };
}
