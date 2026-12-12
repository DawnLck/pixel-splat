// 确定性随机与噪声：整幅场景由种子决定，抓帧可复现。
// 所有函数都是纯函数，同一个种子 / 坐标永远给出同一个数——这是「改一个元素不扰动其它元素」和「抓帧逐位可复现」的前提。

export function mulberry32(seed) {
  let a = seed >>> 0;
  const f = function () {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  // 当前状态：存下来，之后用 mulberry32(状态) 就能接着抽同一条序列。
  // 场景里每个元素各存一份自己的状态，改一个元素不会带乱别的元素的纹理。
  f.state = () => a;
  return f;
}

// 把字符串散成一个 32 位种子：给「没有固定种子表的元素」用（元素名 + 序号 → 种子）
export function seedOf(str, i = 0) {
  let h = 2166136261;
  for (let k = 0; k < str.length; k++) h = Math.imul(h ^ str.charCodeAt(k), 16777619);
  return (h ^ Math.imul(i + 1, 0x9e3779b1)) >>> 0;
}

export const clamp = (v, a = 0, b = 1) => (v < a ? a : v > b ? b : v);
export const lerp = (a, b, t) => a + (b - a) * t;
export function smoothstep(e0, e1, x) {
  const t = clamp((x - e0) / (e1 - e0));
  return t * t * (3 - 2 * t);
}
export const ease = (t) => t * t * (3 - 2 * t);

function hash2(x, y, s) {
  let h = Math.imul(x, 374761393) ^ Math.imul(y, 668265963) ^ Math.imul(s, 1442695041);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

// 二维 value noise，0..1
export function vnoise(x, y, s = 0) {
  const ix = Math.floor(x), iy = Math.floor(y);
  const fx = x - ix, fy = y - iy;
  const ux = fx * fx * fx * (fx * (fx * 6 - 15) + 10);
  const uy = fy * fy * fy * (fy * (fy * 6 - 15) + 10);
  const a = hash2(ix, iy, s), b = hash2(ix + 1, iy, s);
  const c = hash2(ix, iy + 1, s), d = hash2(ix + 1, iy + 1, s);
  return a + (b - a) * ux + (c - a) * uy + (a - b - c + d) * ux * uy;
}

// 分形叠加：oct 个倍频，返回 0..1
export function fbm(x, y, oct = 4, s = 0) {
  let amp = 0.5, f = 1, sum = 0, norm = 0;
  for (let i = 0; i < oct; i++) {
    sum += amp * vnoise(x * f, y * f, s + i * 17);
    norm += amp; amp *= 0.5; f *= 2.03;
  }
  return sum / norm;
}

// 脊状噪声：折面、竖向条纹、岩壁的棱线
export function ridged(x, y, oct = 4, s = 0) {
  let amp = 0.5, f = 1, sum = 0, norm = 0;
  for (let i = 0; i < oct; i++) {
    const n = 1 - Math.abs(vnoise(x * f, y * f, s + i * 31) * 2 - 1);
    sum += amp * n * n;
    norm += amp; amp *= 0.5; f *= 2.07;
  }
  return sum / norm;
}
