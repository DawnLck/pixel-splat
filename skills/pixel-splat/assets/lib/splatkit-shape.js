// 造型工具：把「参数曲面 / 基本体 / 现成网格」采样成泼溅，写进 SplatSet。
//
// 三条规矩贯穿整个文件（它们决定画面干不干净，详见 references/look.md）：
//   1. 数量按面积 × 密度算，半径 = 网格间距 × COVER（1.15）。半径太小会露针孔，太大会糊掉细节。
//   2. 取点用「抖动网格」而不是纯随机：纯随机会结块，块与块之间就漏出针孔。
//   3. 要轮廓干净的面（薄片、盒子、圆盘）用 borderGrid：四条边上的点正好落在边界上，
//      普通抖动网格的边界点会随机进出半个格距，轮廓就成了一格一格的锯齿。
import * as THREE from 'three';

export const COVER = 1.15;
export const spacingRadius = (area, n) => COVER * Math.sqrt(area / Math.max(1, n));

export const norm = (v) => { const l = Math.hypot(v[0], v[1], v[2]) || 1; return [v[0] / l, v[1] / l, v[2] / l]; };
export const add3 = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
export const sub3 = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
export const scale3 = (c, k) => [c[0] * k, c[1] * k, c[2] * k];
export const cross3 = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
export const lerp3 = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];

// 在参数域 [0,1]² 上按抖动网格取 n 个点；aspect = 两个方向的世界尺度之比，让网格在曲面上接近正方
export function grid(n, aspect, rnd, fn) {
  const nu = Math.max(1, Math.round(Math.sqrt(n * aspect)));
  const nv = Math.max(1, Math.round(n / nu));
  for (let j = 0; j < nv; j++) for (let i = 0; i < nu; i++) fn((i + rnd()) / nu, (j + rnd()) / nv);
}

// 带边框的抖动网格：四条边上的点**正好**落在边界上，只有内部的点才抖。
// 薄片（鳍、帆）、盒子面、圆盘靠它拿到干净的轮廓——边界那一排圆盘的并集就是轮廓线，偏差只有 0.1 个半径。
// fn(u, v, edge)：edge = 这个点是否在边框上
export function borderGrid(n, aspect, rnd, fn) {
  const nu = Math.max(2, Math.round(Math.sqrt(n * aspect)));
  const nv = Math.max(2, Math.round(n / nu));
  for (let j = 0; j < nv; j++) for (let i = 0; i < nu; i++) {
    const eu = i === 0 ? 0 : i === nu - 1 ? 1 : (i + rnd()) / nu;
    const ev = j === 0 ? 0 : j === nv - 1 ? 1 : (j + rnd()) / nv;
    fn(eu, ev, i === 0 || i === nu - 1 || j === 0 || j === nv - 1);
  }
}

// 变密度抖动网格：密度是位置的函数时用它（典型用法：近处密、远处疏，见 references/look.md 的「按视距分配密度」）。
// 做法：把参数域切成若干块，每块按**自己这块的最大密度**铺一张抖动网格，再按 d(p)/dMax 的概率留下点。
//   · 块内仍然是抖动网格 → 留下的点依旧均匀，不会结块、不会漏针孔；
//   · 块按各自的最大密度铺 → 总数≈实际需要的数量（整张按最大密度铺再抽稀的话，疏的地方白铺几十倍）。
// surf(u, v) → [p, n] 或假值；dOf(p, n) → 每世界单位² 多少个；fn(p, n, u, v)
export function densityGrid(area, aspect, dOf, rnd, surf, fn, blocks = 0) {
  const B = blocks > 0 ? blocks : Math.max(2, Math.min(32, Math.ceil(Math.sqrt(area / 9))));   // 每块约 3×3 世界单位
  for (let j = 0; j < B; j++) for (let i = 0; i < B; i++) {
    let dMax = 0;
    for (let b = 0; b <= 4; b++) for (let a = 0; a <= 4; a++) {
      const s = surf((i + a / 4) / B, (j + b / 4) / B);
      if (!s) continue;
      const d = dOf(s[0], s[1]);
      if (d > dMax) dMax = d;
    }
    if (!(dMax > 0)) continue;
    const n = Math.max(1, Math.round((area / (B * B)) * dMax));
    grid(n, aspect, rnd, (u, v) => {
      const uu = (i + u) / B, vv = (j + v) / B;
      const s = surf(uu, vv);
      if (!s) return;
      if (rnd() >= dOf(s[0], s[1]) / dMax) return;
      fn(s[0], s[1], uu, vv);
    });
  }
}

// 放样面：surf(s, th) 给出曲面上的一点（s ∈ [0,1] 沿脊线，th ∈ [0, 2π) 绕脊线），
// center(s) 给出该处脊线上的中心点（用来把法线定向到朝外）。法线用有限差分算，不要求解析式。
// fn(p, n, s, th, u, v, edge)；u、v 是网格的原始参数（[0,1]），给条纹之类的部件用。
export function loft(n, aspect, rnd, surf, center, fn, border = false) {
  (border ? borderGrid : grid)(n, aspect, rnd, (u, v, edge) => {
    const s = u, th = v * 6.2831853, e = 2e-3;
    const p = surf(s, th);
    const ds = sub3(surf(Math.min(1, s + e), th), surf(Math.max(0, s - e), th));
    const dt = sub3(surf(s, th + e), surf(s, th - e));
    let nr = norm(cross3(dt, ds));
    const out = sub3(p, center(s));
    if (nr[0] * out[0] + nr[1] * out[1] + nr[2] * out[2] < 0) nr = [-nr[0], -nr[1], -nr[2]];
    fn(p, nr, s, th, u, v, edge);
  });
}

// 薄片（鳍、帆、叶片、屋顶）：surf(u, v) 给出片上一点，片厚为 0，双面都画。
// nrm：片的法线，可以是常量 [x,y,z]，也可以是 (u, v) => [x,y,z]（斜屋顶、弯曲的叶子要按位置给）。
// fn(p, n, u, v, edge)
export function sheet(n, aspect, rnd, surf, nrm, fn, border = false) {
  const nOf = typeof nrm === 'function' ? nrm : () => nrm;
  (border ? borderGrid : grid)(n, aspect, rnd, (u, v, edge) => fn(surf(u, v), nOf(u, v), u, v, edge));
}

// 沿折线密集排点（把轮廓钉成一条干净的线）：pts = [[x,y,z], ...]，n 个点按弧长均匀分布（带一点抖动）。
// fn(p, f)：f ∈ [0,1] 是点在整条折线上的序号比例（给动画当辅助参数用）
export function edgeLine(n, rnd, pts, fn) {
  const seg = [];
  let total = 0;
  for (let i = 1; i < pts.length; i++) {
    const d = Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1], pts[i][2] - pts[i - 1][2]);
    seg.push(d); total += d;
  }
  for (let k = 0; k < n; k++) {
    let t = ((k + rnd() * 0.4) / n) * total, i = 0;
    while (i < seg.length - 1 && t > seg[i]) { t -= seg[i]; i++; }
    const f = seg[i] > 0 ? Math.min(1, t / seg[i]) : 0;
    fn(lerp3(pts[i], pts[i + 1], f), (k + 0.5) / n);
  }
}

// ———————————————————————————— 通用采样 ————————————————————————————
// 把一个参数曲面采样进集合。
//   o.n 或 o.density（每世界单位² 多少个泼溅）· o.rnd · o.color（[r,g,b] 或 (p, n, u, v) => [r,g,b]）
//   o.emissive（同上，可选）· o.amp / o.phase（发光泼溅的闪烁参数）· o.radius（直接给半径，不按间距算）
//   o.border（边界点钉在边上）· o.cover（半径倍率，默认 COVER）· o.mask(p, u, v) → false 的点不生成
//   o.density 也可以是函数 (p, n) => 每世界单位² 多少个：按位置分配密度（近处密、远处疏）。
//     这时走 densityGrid（分块抖动网格），半径按每个点自己的密度算；o.border 不生效（要干净的边就另加 edgeLine）。
//   o.blocks：密度函数时分几块（默认按面积自动）
function scatter(set, o, area, aspect, surf) {
  const colorOf = (p, nr, u, v) => (typeof o.color === 'function' ? o.color(p, nr, u, v) : o.color);
  const emOf = (p, nr, u, v) => (typeof o.emissive === 'function' ? o.emissive(p, nr, u, v) : o.emissive);
  let count = 0, radSum = 0;
  const put = (p, nr, u, v, rad) => {
    const em = emOf(p, nr, u, v);
    set.put(p, nr, colorOf(p, nr, u, v), rad, em ? { emissive: em, amp: o.amp, phase: o.phase } : undefined);
    count++; radSum += rad;
  };
  if (typeof o.density === 'function' && o.n == null) {
    const cover = o.cover ?? COVER;
    densityGrid(area, aspect, o.density, o.rnd, surf, (p, nr, u, v) => {
      if (o.mask && !o.mask(p, u, v)) return;
      put(p, nr, u, v, o.radius ?? cover * Math.sqrt(1 / Math.max(1e-6, o.density(p, nr))));
    }, o.blocks);
  } else {
    const n = Math.max(1, Math.round(o.n ?? area * (o.density ?? 1)));
    const rad = o.radius ?? spacingRadius(area, n) * ((o.cover ?? COVER) / COVER);
    (o.border ? borderGrid : grid)(n, aspect, o.rnd, (u, v) => {
      const s = surf(u, v);
      if (!s || (o.mask && !o.mask(s[0], u, v))) return;
      put(s[0], s[1], u, v, rad);
    });
  }
  return { n: count, radius: count ? radSum / count : 0, area };
}

// ———————————————————————————— 基本体 ————————————————————————————
// 椭球 / 球：o.c 中心，o.r 半径（数字或 [rx, ry, rz]），o.thetaMax 极角上限（弧度，π/2 = 上半球 / 穹顶）
// o.shape(l, u, v) → 半径倍数：把椭球揉成不规则的石头 / 灌木 / 云（l 是单位球上的方向）。
//   给了 shape 之后法线用有限差分重算，所以凹凸能吃到光。
export function ellipsoid(set, o) {
  const c = o.c || [0, 0, 0];
  const r = typeof o.r === 'number' ? [o.r, o.r, o.r] : o.r;
  const thMax = o.thetaMax ?? Math.PI;
  const p = 1.6075;
  const full = 4 * Math.PI * Math.pow((Math.pow(r[0] * r[1], p) + Math.pow(r[0] * r[2], p) + Math.pow(r[1] * r[2], p)) / 3, 1 / p);
  const area = full * (1 - Math.cos(thMax)) / 2;
  const eq = (r[0] + r[2]) / 2;
  const local = (u, v) => {
    const ph = u * 6.2831853, th = Math.acos(1 - v * (1 - Math.cos(thMax)));
    const st = Math.sin(th);
    return [st * Math.cos(ph), Math.cos(th), st * Math.sin(ph)];
  };
  const pos = (u, v) => {
    const l = local(u, v), k = o.shape ? o.shape(l, u, v) : 1;
    return [c[0] + l[0] * r[0] * k, c[1] + l[1] * r[1] * k, c[2] + l[2] * r[2] * k];
  };
  return scatter(set, o, area, (4 * eq) / (r[1] + eq), (u, v) => {
    const l = local(u, v);
    if (!o.shape) return [pos(u, v), norm([l[0] / r[0], l[1] / r[1], l[2] / r[2]])];
    const e = 2e-3;
    const du = sub3(pos(u + e, v), pos(u - e, v)), dv = sub3(pos(u, Math.min(1, v + e)), pos(u, Math.max(0, v - e)));
    let nr = norm(cross3(dv, du));
    if (nr[0] * l[0] + nr[1] * l[1] + nr[2] * l[2] < 0) nr = [-nr[0], -nr[1], -nr[2]];   // 定向到朝外
    return [pos(u, v), nr];
  });
}

// 盒子：o.c 中心，o.size [sx, sy, sz]，o.faces 哪几个面（'xXyYzZ'，小写 = 负方向，默认六个面都画）
export function box(set, o) {
  const c = o.c || [0, 0, 0], s = o.size, faces = o.faces || 'xXyYzZ';
  const out = { n: 0, radius: 0 };
  for (const f of faces) {
    const a = 'xyz'.indexOf(f.toLowerCase()), sign = f === f.toLowerCase() ? -1 : 1;
    const b = (a + 1) % 3, d = (a + 2) % 3;
    const area = s[b] * s[d];
    const nr = [0, 0, 0]; nr[a] = sign;
    const r = scatter(set, { ...o, border: o.border ?? true }, area, s[b] / s[d], (u, v) => {
      const p = [0, 0, 0];
      p[a] = c[a] + (sign * s[a]) / 2; p[b] = c[b] + (u - 0.5) * s[b]; p[d] = c[d] + (v - 0.5) * s[d];
      return [p, nr];
    });
    out.n += r.n; out.radius = r.radius;
  }
  return out;
}

// 圆盘 / 圆环：o.c 中心，o.r 外半径，o.inner 内半径（默认 0），o.normal 法线（默认朝上 [0,1,0]）
export function disc(set, o) {
  const c = o.c || [0, 0, 0], R = o.r, r0 = o.inner ?? 0;
  const n = norm(o.normal || [0, 1, 0]);
  const t = norm(Math.abs(n[1]) > 0.9 ? cross3(n, [1, 0, 0]) : cross3(n, [0, 1, 0]));
  const b = cross3(n, t);
  const area = Math.PI * (R * R - r0 * r0);
  return scatter(set, { ...o, border: o.border ?? true }, area, 1, (u, v) => {
    const ph = u * 6.2831853, rho = Math.sqrt(r0 * r0 + v * (R * R - r0 * r0));
    const x = rho * Math.cos(ph), y = rho * Math.sin(ph);
    return [[c[0] + t[0] * x + b[0] * y, c[1] + t[1] * x + b[1] * y, c[2] + t[2] * x + b[2] * y], n];
  });
}

// 高度场（地面 / 地形）：o.x0,x1,z0,z1 范围，o.h(x, z) → y
export function heightfield(set, o) {
  const w = o.x1 - o.x0, d = o.z1 - o.z0, e = 1e-3 * Math.max(w, d);
  const h = o.h || (() => 0);
  return scatter(set, o, w * d, w / d, (u, v) => {
    const x = o.x0 + u * w, z = o.z0 + v * d;
    const y = h(x, z);
    const nx = h(x - e, z) - h(x + e, z), nz = h(x, z - e) - h(x, z + e);
    return [[x, y, z], norm([nx, 2 * e, nz])];
  });
}

// 管 / 柱 / 锥：o.path(s) → 脊线上的点（s ∈ [0,1]），o.radius(s) → 该处半径（数字或函数）
// 茎、塔身、树枝、栏杆都是它。端口要封口的话另加一个 disc。
// o.density 可以是函数 (p, n) => 每世界单位² 多少个（按视距分配密度时用）。
export function tube(set, o) {
  const path = o.path, rad = typeof o.radius === 'function' ? o.radius : () => o.radius;
  const M = 24;
  let len = 0, rsum = 0;
  let prev = path(0);
  for (let i = 1; i <= M; i++) { const q = path(i / M); len += Math.hypot(q[0] - prev[0], q[1] - prev[1], q[2] - prev[2]); rsum += rad(i / M); prev = q; }
  const rbar = rsum / M;
  // 脊线的标架：切线 + 一个参考方向，绕着脊线转一圈不会扭
  const frame = (s) => {
    const a = path(Math.max(0, s - 1e-3)), b = path(Math.min(1, s + 1e-3));
    const t = norm(sub3(b, a));
    const ref = Math.abs(t[1]) > 0.95 ? [1, 0, 0] : [0, 1, 0];
    const u = norm(cross3(t, ref)), v = cross3(t, u);
    return [t, u, v];
  };
  const surf = (s, th) => {
    const c = path(s), [t, u, v] = frame(s), r = rad(s), cs = Math.cos(th) * r, sn = Math.sin(th) * r;
    return [c[0] + u[0] * cs + v[0] * sn, c[1] + u[1] * cs + v[1] * sn, c[2] + u[2] * cs + v[2] * sn];
  };
  // 法线用有限差分算，再定向到朝外（脊线是弯的、半径是变的都不要求解析式）
  const nrmAt = (s, th) => {
    const e = 2e-3;
    const ds = sub3(surf(Math.min(1, s + e), th), surf(Math.max(0, s - e), th));
    const dt = sub3(surf(s, th + e), surf(s, th - e));
    const nr = norm(cross3(dt, ds));
    const out = sub3(surf(s, th), path(s));
    return nr[0] * out[0] + nr[1] * out[1] + nr[2] * out[2] < 0 ? [-nr[0], -nr[1], -nr[2]] : nr;
  };
  const area = 6.2831853 * rbar * len, aspect = len / (6.2831853 * rbar);
  const colorOf = (p, nr, s, th, u, v) => (typeof o.color === 'function' ? o.color(p, nr, s, th, u, v) : o.color);
  const emOf = (p, nr, s, th, u, v) => (typeof o.emissive === 'function' ? o.emissive(p, nr, s, th, u, v) : o.emissive);
  let count = 0, radSum = 0;
  const put = (p, nr, s, th, u, v, r) => {
    const em = emOf(p, nr, s, th, u, v);
    set.put(p, nr, colorOf(p, nr, s, th, u, v), r, em ? { emissive: em, amp: o.amp, phase: o.phase } : undefined);
    count++; radSum += r;
  };
  if (typeof o.density === 'function' && o.n == null) {
    const cover = o.cover ?? COVER;
    densityGrid(area, aspect, o.density, o.rnd, (u, v) => { const s = u, th = v * 6.2831853; return [surf(s, th), nrmAt(s, th)]; },
      (p, nr, u, v) => put(p, nr, u, v * 6.2831853, u, v, o.splatRadius ?? cover * Math.sqrt(1 / Math.max(1e-6, o.density(p, nr)))), o.blocks);
  } else {
    const n = Math.max(8, Math.round(o.n ?? area * (o.density ?? 1)));
    const r = o.splatRadius ?? spacingRadius(area, n);   // 泼溅自己的半径（o.radius 是管子的半径，别搞混）
    (o.border ? borderGrid : grid)(n, aspect, o.rnd, (u, v) => {
      const s = u, th = v * 6.2831853;
      put(surf(s, th), nrmAt(s, th), s, th, u, v, r);
    });
  }
  return { n: count, radius: count ? radSum / count : 0, area, length: len };
}

// ———————————————————————————— 现成网格 → 泼溅 ————————————————————————————
// 把一个 THREE.BufferGeometry 按面积均匀采样成泼溅（三角形内用 R2 低差异序列，铺得比纯随机均匀得多）。
//   o.n 或 o.density · o.rnd · o.matrix（THREE.Matrix4，可选：先变换再采样）
//   o.color：[r,g,b]，或 (p, n, face) => [r,g,b]；不给就用几何体自带的顶点色（color 属性），再不给就是白
//   o.densityFn(face) → 该三角形的密度倍率（薄片、鳍这类要密一点才不漏）
export function sampleGeometry(set, geometry, o) {
  const g = geometry.index ? geometry.toNonIndexed() : geometry;
  const P = g.getAttribute('position'), N = g.getAttribute('normal'), C = g.getAttribute('color');
  const nt = P.count / 3;
  const m = o.matrix || null;
  const v = new THREE.Vector3(), nm = new THREE.Matrix3();
  if (m) nm.getNormalMatrix(m);
  const pos = new Float32Array(nt * 9), nrm = new Float32Array(nt * 9), col = C ? new Float32Array(nt * 9) : null;
  for (let i = 0; i < nt * 3; i++) {
    v.fromBufferAttribute(P, i); if (m) v.applyMatrix4(m);
    pos[i * 3] = v.x; pos[i * 3 + 1] = v.y; pos[i * 3 + 2] = v.z;
    if (N) { v.fromBufferAttribute(N, i); if (m) v.applyMatrix3(nm).normalize(); nrm[i * 3] = v.x; nrm[i * 3 + 1] = v.y; nrm[i * 3 + 2] = v.z; }
    if (col) { col[i * 3] = C.getX(i); col[i * 3 + 1] = C.getY(i); col[i * 3 + 2] = C.getZ(i); }
  }
  const area = new Float32Array(nt);
  const dens = o.densityFn || (() => 1);
  let total = 0;
  for (let t = 0; t < nt; t++) {
    const a = t * 9;
    const ux = pos[a + 3] - pos[a], uy = pos[a + 4] - pos[a + 1], uz = pos[a + 5] - pos[a + 2];
    const vx = pos[a + 6] - pos[a], vy = pos[a + 7] - pos[a + 1], vz = pos[a + 8] - pos[a + 2];
    area[t] = 0.5 * Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx) * dens(t);
    total += area[t];
  }
  const n = Math.max(1, Math.round(o.n ?? total * (o.density ?? 1)));
  const rnd = o.rnd;
  let count = 0;
  const radOf = (t) => spacingRadius(total / Math.max(1e-9, area[t]), n);   // 这一块按自己的密度算半径
  for (let t = 0; t < nt; t++) {
    const want = (n * area[t]) / total, c = Math.floor(want) + (rnd() < want - Math.floor(want) ? 1 : 0);
    if (!c) continue;
    const a = t * 9, r = o.radius ?? radOf(t);
    const o1 = rnd(), o2 = rnd();
    for (let k = 0; k < c; k++) {
      let u = (o1 + k * 0.7548776662466927) % 1, w = (o2 + k * 0.5698402909980532) % 1;
      if (u + w > 1) { u = 1 - u; w = 1 - w; }
      const q = 1 - u - w;
      const p = [q * pos[a] + u * pos[a + 3] + w * pos[a + 6], q * pos[a + 1] + u * pos[a + 4] + w * pos[a + 7], q * pos[a + 2] + u * pos[a + 5] + w * pos[a + 8]];
      let nr = [q * nrm[a] + u * nrm[a + 3] + w * nrm[a + 6], q * nrm[a + 1] + u * nrm[a + 4] + w * nrm[a + 7], q * nrm[a + 2] + u * nrm[a + 5] + w * nrm[a + 8]];
      nr = norm(nr);
      if (!N) nr = norm(cross3([pos[a + 3] - pos[a], pos[a + 4] - pos[a + 1], pos[a + 5] - pos[a + 2]], [pos[a + 6] - pos[a], pos[a + 7] - pos[a + 1], pos[a + 8] - pos[a + 2]]));
      const c3 = typeof o.color === 'function' ? o.color(p, nr, t)
        : o.color ? o.color
        : col ? [q * col[a] + u * col[a + 3] + w * col[a + 6], q * col[a + 1] + u * col[a + 4] + w * col[a + 7], q * col[a + 2] + u * col[a + 5] + w * col[a + 8]]
        : [1, 1, 1];
      const em = typeof o.emissive === 'function' ? o.emissive(p, nr, t) : o.emissive;
      set.put(p, nr, c3, r, em ? { emissive: em, amp: o.amp, phase: o.phase } : undefined);
      count++;
    }
  }
  return { n: count, area: total };
}
