// 像素泼溅引擎核心：泼溅集合（SplatSet）+ 泼溅渲染器（SplatRenderer）。WebGL2 / three.js。
//
// 管线一句话：把场景采样成几十万到几百万个「圆盘」，不排序、深度测试 + 深度写入、硬边丢弃，
// 画面再量化到一张固定调色板上（见 splatkit-resolve.js）。硬边 + 没有半透明正是像素画要的样子；
// 省掉排序之后数量可以上到百万级，细腻度靠数量堆出来。
//
// 每个泼溅存 4 个纹素（32 字节）：
//   A (RGBA32F)  中心 xyz, 半径
//   B (RGBA8)    法线 xyz（0..255 → -1..1）, 动画相位
//   C (RGBA8)    受光后的颜色 rgb, 动画幅度
//   D (RGBA8)    自发光 rgb, 8 × 分组编号 + 128 × 水面标志
// 顶点着色器里按法线把圆盘压成椭圆：长轴 = 半径（垂直于法线的屏幕投影方向），
// 短轴 = 半径 × |n·v|（沿法线的屏幕投影方向），也就是圆盘贴在斜面上时的真实投影，斜面才不会漏点；
// 太扁会漏光栅化，所以有一个「至少几个像素」的保底（uMinPx）。
import * as THREE from 'three';

export const TEX_W = 1024;    // 泼溅纹理宽：第 i 个泼溅在 (i & 1023, i >> 10)
export const NGROUP = 16;     // 分组数：一个分组 = 一组可以整体平移的泼溅（uGroupOff，改一个 uniform，不重建场景）

const q8 = (v) => (v <= 0 ? 0 : v >= 1 ? 255 : (v * 255 + 0.5) | 0);

// —— 投影：每盏灯一张「从灯看过去」的深度图 ——
// 把集合里所有泼溅按「从灯看过去的角度」投到一张二维图上，每格只记最近的那个（深度）。
// 同一个格子里的泼溅，深度比最近的那个深出 bias 以上就算被挡住——塔的影子、屋檐的影子、石缝里的暗都是这么来的。
// 用的是点光源的投影（从灯出发的同一条射线上的点落在同一格），所以近处的局部灯也成立；每盏灯两遍遍历（先记最近、再判遮挡）。
// 为什么不用体素步进：体素把曲面量化成一层壳，贴着表面走的射线会一直在壳里，自遮挡出一屏噪点。
function shadowBasis(lp, cx, cy, cz) {
  let wx = cx - lp[0], wy = cy - lp[1], wz = cz - lp[2];
  const wl = Math.hypot(wx, wy, wz) || 1; wx /= wl; wy /= wl; wz /= wl;
  const ref = Math.abs(wy) > 0.95 ? [1, 0, 0] : [0, 1, 0];
  let ux = ref[1] * wz - ref[2] * wy, uy = ref[2] * wx - ref[0] * wz, uz = ref[0] * wy - ref[1] * wx;
  const ul = Math.hypot(ux, uy, uz) || 1; ux /= ul; uy /= ul; uz /= ul;
  return { wx, wy, wz, ux, uy, uz, vx: wy * uz - wz * uy, vy: wz * ux - wx * uz, vz: wx * uy - wy * ux, wl };
}
function buildShadowMap(pos, N, L, cx, cy, cz, extent, res) {
  const lp = [L.p[0], L.p[1], L.p[2]], B = shadowBasis(lp, cx, cy, cz);      // 位置存快照：场景之后原地改 L.p 不会让这张图跟着跑
  const D = Math.max(1, B.wl - extent), half = (extent * 1.05) / D;      // 切平面上的半宽（tan）
  let cell = res / Math.max(1, B.wl);                                     // 一格 = res 米（在场景中心处）
  let n = Math.ceil((2 * half) / cell);
  if (n > 1024) { cell *= n / 1024; n = 1024; }                           // 太大了就降分辨率
  if (n < 2) return null;
  const near = new Float32Array(n * n).fill(Infinity);
  for (let i = 0; i < N; i++) {
    const k = i * 3, rx = pos[k] - lp[0], ry = pos[k + 1] - lp[1], rz = pos[k + 2] - lp[2];
    const z = rx * B.wx + ry * B.wy + rz * B.wz;
    if (z < 0.05) continue;
    const gx = ((rx * B.ux + ry * B.uy + rz * B.uz) / z + half) / cell, gy = ((rx * B.vx + ry * B.vy + rz * B.vz) / z + half) / cell;
    if (gx < 0 || gy < 0 || gx >= n || gy >= n) continue;
    const c = (gy | 0) * n + (gx | 0);
    if (z < near[c]) near[c] = z;
  }
  return { ...B, lp, half, cell, n, near, bias: Math.max(0.06, res * 1.6) };
}
function shadowVis(sm, x, y, z, soft, bs = 1) {
  const rx = x - sm.lp[0], ry = y - sm.lp[1], rz = z - sm.lp[2];
  const d = rx * sm.wx + ry * sm.wy + rz * sm.wz;
  if (d < 0.05) return 1;
  const gx = ((rx * sm.ux + ry * sm.uy + rz * sm.uz) / d + sm.half) / sm.cell, gy = ((rx * sm.vx + ry * sm.vy + rz * sm.vz) / d + sm.half) / sm.cell;
  const ix = gx | 0, iy = gy | 0, n = sm.n;
  if (ix < 0 || iy < 0 || ix >= n || iy >= n) return 1;
  bs *= Math.max(0.5, d / sm.wl);                                          // 点光源的投影：离灯越远一格盖住的世界越大，容差跟着放大
  const lit = (jx, jy, bias) => (jx < 0 || jy < 0 || jx >= n || jy >= n || d - sm.near[jy * n + jx] <= bias ? 1 : 0);
  if (!soft) return lit(ix, iy, sm.bias * bs);
  // 阴影图的格子在平墙上会留下「撕纸边」一样的阶梯：一格 = res 米（0.12 米在 7 米外约 7 个像素），
  // 而这个十字 5 点核的取样点全在整数格上 —— 结果一格一个值，影子边缘是台阶。
  // 试过改成按小数位置加权的双线性取样：边缘确实变成斜坡，但四个取样点只能用同一个容差，
  // 影子的范围跟着变（变大或变小，取决于取哪个容差），还会多出块状暗斑，没调到位，没有进引擎。
  // 现在的办法：影子边缘要更细就把 res 调小；大面积平墙干脆别吃投影（集合写 castOnly = true）。
  const b2 = sm.bias * 2.2 * bs;                                         // 邻格用更宽的容差：半影
  return (lit(ix, iy, sm.bias) + lit(ix + 1, iy, b2) + lit(ix - 1, iy, b2) + lit(ix, iy + 1, b2) + lit(ix, iy - 1, b2)) / 5;
}

// —— 遮蔽：几个方向的环境光各做一次同样的遮挡测试 ——
// 天光不是从四面八方均匀来的，但可以近似成「正上方 + 四个斜上方」五盏不衰减的灯：被旁边的凸起挡住几盏，天光就暗几成。
function buildAOMaps(pos, N, cx, cy, cz, extent, res) {
  const dirs = [[0, 1, 0], [0.6, 0.8, 0], [-0.6, 0.8, 0], [0, 0.8, 0.6], [0, 0.8, -0.6]].map((d) => { const l = Math.hypot(d[0], d[1], d[2]); return [d[0] / l, d[1] / l, d[2] / l]; });
  const half = extent * 1.05;
  let cell = res, n = Math.ceil((2 * half) / cell);
  if (n > 1024) { cell *= n / 1024; n = 1024; }
  if (n < 2) return null;
  return dirs.map((d) => {
    const B = shadowBasis([cx - d[0], cy - d[1], cz - d[2]], cx, cy, cz), near = new Float32Array(n * n).fill(Infinity);
    for (let i = 0; i < N; i++) {
      const k = i * 3, rx = pos[k] - cx, ry = pos[k + 1] - cy, rz = pos[k + 2] - cz;
      const a = rx * B.ux + ry * B.uy + rz * B.uz, b = rx * B.vx + ry * B.vy + rz * B.vz, z = rx * d[0] + ry * d[1] + rz * d[2];
      const gx = (a + half) / cell, gy = (b + half) / cell;
      if (gx < 0 || gy < 0 || gx >= n || gy >= n) continue;
      const c = (gy | 0) * n + (gx | 0);
      if (z < near[c]) near[c] = z;
    }
    return { d, ux: B.ux, uy: B.uy, uz: B.uz, vx: B.vx, vy: B.vy, vz: B.vz, half, cell, n, near, bias: Math.max(0.06, res * 1.6) };
  });
}
// 遮蔽图是沿方向 d 的正交深度图，一格（cell 米）里存的是「这一格离得最近的那个泼溅」的深度。
// 平面会不会自己遮自己？同一格里平面自己的深度最多差 cell·√2·sinθ（θ = 法线与 d 的夹角），
// 而 bias = max(0.06, res·1.6) 恒大于 1.41·res ≥ cell·√2·sinθ —— 所以平墙、平地本来就不会自遮挡。
// （早前试过再加一个「按法线的斜率容差」，实测像素完全不变，是死代码，已撤掉。）
// 真正会在平墙上留下格子状痕迹的是别的东西：阴影图的格子阶梯（见 shadowVis 的 soft）和贴缝处的遮蔽边界。
function aoOpen(maps, x, y, z) {
  let open = 0;
  for (const m of maps) {
    const a = x * m.ux + y * m.uy + z * m.uz, b = x * m.vx + y * m.vy + z * m.vz, d = x * m.d[0] + y * m.d[1] + z * m.d[2];
    const gx = ((a + m.half) / m.cell) | 0, gy = ((b + m.half) / m.cell) | 0;
    if (gx < 0 || gy < 0 || gx >= m.n || gy >= m.n || d - m.near[gy * m.n + gx] <= m.bias) open++;
  }
  return open / maps.length;
}

// —— 共用遮挡图 ——
// 投影要能跨集合（塔在 S 里、地面在 G 里，塔的影子要落到地面上），所以遮挡图按「一组集合」一起建，所有集合共用同一份。
//   sets   参与遮挡的集合（一般是不透明集合；发光集合不挡光）
//   lights 灯（灯上写 shadow: false 的不投影）
//   o      { res: 格子大小（米，默认 0.12）, soft: 半影（默认 true）, ao: 0..1 遮蔽强度（默认 0） }
// 返回的对象交给 bake(..., { occluders })；只在一处建一次就行（外壳会替所有不透明集合建）。
export function buildOccluders(sets, lights, o = {}) {
  let N = 0;
  for (const s of sets) N += s.count;
  const pos = new Float32Array(N * 3);
  let w = 0;
  for (const s of sets) { pos.set(s.pos.subarray(0, s.count * 3), w); w += s.count * 3; }
  let x0 = 1e9, y0 = 1e9, z0 = 1e9, x1 = -1e9, y1 = -1e9, z1 = -1e9;
  for (let i = 0; i < N; i++) {
    const k = i * 3;
    if (pos[k] < x0) x0 = pos[k]; if (pos[k] > x1) x1 = pos[k];
    if (pos[k + 1] < y0) y0 = pos[k + 1]; if (pos[k + 1] > y1) y1 = pos[k + 1];
    if (pos[k + 2] < z0) z0 = pos[k + 2]; if (pos[k + 2] > z1) z1 = pos[k + 2];
  }
  const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2, cz = (z0 + z1) / 2, extent = Math.hypot(x1 - x0, y1 - y0, z1 - z0) / 2;
  const res = o.res || 0.12, ao = o.ao || 0;
  const sm = new Map();
  for (const L of lights) { if (L.shadow === false) continue; const m = buildShadowMap(pos, N, L, cx, cy, cz, extent, res); if (m) sm.set(L, m); }
  const aoMaps = ao > 0 ? buildAOMaps(pos, N, cx, cy, cz, extent, res) : null;
  return { sets, sm, aoMaps, res, ao, soft: o.soft !== false, cx, cy, cz, extent };
}
// 灯挪了位置：重建这盏灯的阴影图。共用这份遮挡图的集合在下一次 sweep / relight 时就会看到新的影子。
export function moveOccluderLight(occ, L, p) {
  let N = 0;
  for (const s of occ.sets) N += s.count;
  const pos = new Float32Array(N * 3);
  let w = 0;
  for (const s of occ.sets) { pos.set(s.pos.subarray(0, s.count * 3), w); w += s.count * 3; }
  const m = buildShadowMap(pos, N, { p }, occ.cx, occ.cy, occ.cz, occ.extent, occ.res);
  if (m) occ.sm.set(L, m); else occ.sm.delete(L);
}

// 一盏灯同时重烘到好几个集合上（外壳给每个集合各烘了一遍，但它们常常共用一份遮挡图）。
// 逐个调 set.relight 的话，共用的阴影图会被重建好几遍；这里先在所有集合上把受影响的泼溅重置好（见 SplatSet._plan），
// 阴影图每份只重建一次，再各自把灯重新扫一遍。灯按「每个集合自己的 bakeLights[i]」认——场景给不同集合烘了不同的灯也照样对。
// 返回真正重烘了的集合数（灯位、颜色、半径都没变的集合和没烘过的集合不算）。
export function relightSets(sets, i, p, color) {
  const live = sets.filter((s) => s && s.bakeLights && s.bakeLights[i] && s.grid);
  if (!live.length) return 0;
  const np = [p[0], p[1], p[2]];
  const todo = [];
  for (const s of live) { const t = s._plan(i, np, color); if (t) todo.push({ s, ...t }); }
  if (!todo.length) return 0;
  // 阴影图按「哪份遮挡图 × 哪盏灯」去重；位置变了的每份只重建一次
  const groups = new Map();
  for (const { s, L, moved } of todo) {
    if (!s.occ || !moved) continue;
    let g = groups.get(s.occ);
    if (!g) groups.set(s.occ, (g = new Set()));
    g.add(L);
  }
  for (const [occ, g] of groups) for (const L of g) moveOccluderLight(occ, L, np);
  for (const { s, np: p2, nc, nrad } of todo) s._commit(i, p2, nc, nrad);
  return todo.length;
}

export class SplatSet {
  constructor(capacity = 4096) {
    this.capacity = capacity;
    this.maxCapacity = Math.max(1, capacity) * 3;   // put() 装不下时自动扩容，最多扩到初始容量的 3 倍，再往上就丢
    this.count = 0;
    this.dropped = 0;                    // 扩到头之后被丢掉的泼溅数（check.mjs 会把它算成一条不过）
    this.group = 0;                      // 当前分组编号：put() 会记进 grp，整组平移用
    this.baked = false;                  // bake() 之后置 true；put() 之后又变回 false
    this.rows = Math.ceil(capacity / TEX_W);
    const n = this.rows * TEX_W;
    this.a = new Float32Array(n * 4);   // 纹理 A：x, y, z, 半径
    this.b = new Uint8Array(n * 4);     // 纹理 B：法线 xyz, 相位
    this.c = new Uint8Array(n * 4);     // 纹理 C：受光后的颜色 rgb, 动画幅度
    this.d = new Uint8Array(n * 4);     // 纹理 D：自发光 rgb, 8 × 分组 + 128 × 水面标志
    // 生成期的临时数组，烘焙光照时用
    this.pos = new Float32Array(capacity * 3);
    this.nrm = new Float32Array(capacity * 3);
    this.alb = new Float32Array(capacity * 3);
    this.emi = new Float32Array(capacity * 3);
    this.rad = new Float32Array(capacity);
    this.amp = new Float32Array(capacity);
    this.phs = new Float32Array(capacity);
    this.grp = new Uint8Array(capacity);
    this.gls = new Float32Array(capacity);   // 高光强度 0..1（只对不透明泼溅有意义；烘焙时写进纹理 C.w，见 bake()）
    this.wat = new Uint8Array(capacity);     // 水面标志：1 = 这个泼溅是水面（烘焙时写进纹理 D.a 的最高位，见 bake()）
    this.additive = false;                   // 这个集合是不是发光集合（外壳 / 渲染器会设；决定 C.w 存的是动画幅度还是 gloss）
    this.gloss = 0;                         // 这个集合的默认高光强度（put 时不给 gloss 就用它；造型库 heightfield / tube / box 不用改就能带高光）
    this.water = false;                     // 这个集合的默认水面标志（put 时不给 water 就用它；一整片水面用自己的集合、S.water = true 最省事）
    this.shadows = null;                     // 投影设置（外壳从 scene.light.shadows 传进来）
    this.castOnly = false;                   // true = 只当遮挡体：照常挡住别人（投影 / 遮蔽），自己不吃投影和遮蔽
    this.noCast = false;                     // true = 不参与遮挡图：既不挡别人，自己也不吃投影和遮蔽。遮挡图只在建场景时算一次，会动的角色用它（否则原地留下一个不动的影子）
    this.occ = null; this.shadowCfg = null;  // 烘焙时建的体素占用图（投影 / 遮蔽用）
    this.dirty = false;                  // 位置 / 法线改过（sync 之后），等渲染器 upload()
    this.dirtyC = false;                 // 颜色改过（relight 之后）
  }

  // p 中心，n 法线，albedo 反照率（之后会被光照乘），radius 半径
  // o: { emissive: [r,g,b] 自发光（不受光，直接加）, amp, phase, gloss, water }（后两个只对发光泼溅有意义：
  //    amp > 0.25 当火花（闪烁 + 漂移），否则当辉光晕（缓慢呼吸）；phase 0..1 是每颗各自的相位；gloss 0..1 是高光强度（湿面、金属、玻璃），只对不透明泼溅有意义；
  //    water: true 把这个泼溅标成水面：外壳会先画一遍镜像的倒影，再在片元里按屏幕坐标取样、叠波纹和灯的碎高光（见 SplatRenderer.setWater））
  put(p, n, albedo, radius, o) {
    const i = this.count;
    if (i >= this.capacity) {
      // 装不下先扩容（换更大的数组）；扩到 maxCapacity 还装不下才丢——丢掉是悄悄的，场景会莫名其妙缺一块，所以记数 + 提醒一次
      if (this.capacity < this.maxCapacity) this.grow(i + 1, this.maxCapacity);
      if (i >= this.capacity) {
        if (!this.dropped++) console.warn(`SplatSet 满了（容量 ${this.capacity}）：后面的泼溅被丢掉，场景会缺东西——加大 new SplatSet(容量)，或调低 ?detail=`);
        return;
      }
    }
    this.count++;
    this.baked = false;
    const k = i * 3;
    this.pos[k] = p[0]; this.pos[k + 1] = p[1]; this.pos[k + 2] = p[2];
    this.nrm[k] = n[0]; this.nrm[k + 1] = n[1]; this.nrm[k + 2] = n[2];
    this.alb[k] = albedo[0]; this.alb[k + 1] = albedo[1]; this.alb[k + 2] = albedo[2];
    if (o && o.emissive) { this.emi[k] = o.emissive[0]; this.emi[k + 1] = o.emissive[1]; this.emi[k + 2] = o.emissive[2]; }
    this.rad[i] = radius;
    this.amp[i] = (o && o.amp) || 0;
    this.phs[i] = (o && o.phase) || 0;
    this.gls[i] = o && o.gloss != null ? o.gloss : this.gloss || 0;   // 不单给就用集合的默认 gloss（S.gloss = 0.4 整片湿面）
    this.wat[i] = (o && o.water != null ? o.water : this.water) ? 1 : 0;
    this.grp[i] = this.group;
  }

  // 烘焙光照：把点光源的贡献累加进每个泼溅，再写进四张纹理。
  // lights = [{ p: [x,y,z], color: [r,g,b], radius }]，ambient = 环境光颜色，
  // wrap = 包裹光照（0 = 标准兰伯特，1 = 背光面也全亮；0.4 左右能保住暗部的形体），
  // sky = 从上方来的半球光（只照朝上的面）。用空间网格只在光源半径内找泼溅，避免「泼溅数 × 光源数」的暴力遍历。
  // keep = true 时留着网格和每个泼溅的受光量（每百万泼溅约 21 MB），之后可以 relight() / relightSets() 只动一盏灯，
  // 或者 syncColor() 逐帧改一小段的颜色。
  // o: { additive: 这个集合是不是发光集合（C.w 存动画幅度；不透明集合的 C.w 存 gloss）, shadows: 投影设置 }
  //    shadows = { res: 阴影图的格子大小（米，默认 0.12；越小影子越细、也越慢）, soft: 半影（默认 true：影子边缘取邻格平均）, ao: 0..1 遮蔽强度（石缝、墙根、物体底下变暗，默认 0）}
  //    投影默认只在这个集合内部算；要跨集合（塔的影子落到另一个集合的地面上）就把 buildOccluders([...], lights, shadows) 的结果从 o.occluders 传进来（外壳会替所有不透明集合建一份共用的）。
  //    灯上写 shadow: false 可以关掉某盏灯的投影。
  bake(lights, ambient, wrap = 0.4, sky = null, keep = false, o = null) {
    const N = this.count;
    const pos = this.pos, nrm = this.nrm, alb = this.alb, emi = this.emi, gls = this.gls;
    const add = o && o.additive != null ? !!o.additive : !!this.additive;
    const sh = (o && o.shadows !== undefined ? o.shadows : this.shadows) || null;
    // 遮挡图：外壳给了共用的（o.occluders）就用它，否则只拿自己这个集合建一份。noCast 的集合整份都不用：既不挡光，也不吃投影和遮蔽
    const occ = this.noCast ? null : (o && o.occluders) || (sh && N ? buildOccluders([this], lights, sh) : null);
    this.occ = occ;
    this.shadowCfg = occ ? { res: occ.res, soft: occ.soft, ao: occ.ao } : null;
    this.sm = occ ? occ.sm : null;
    this.aoArr = null;
    if (occ && occ.ao > 0 && occ.aoMaps && !this.castOnly) {
      this.aoArr = new Float32Array(N);
      for (let i = 0; i < N; i++) { const k = i * 3; this.aoArr[i] = 1 - occ.ao * (1 - aoOpen(occ.aoMaps, pos[k], pos[k + 1], pos[k + 2])); }
    }
    const aoArr = this.aoArr;
    const lit = new Float32Array(N * 3);
    for (let i = 0; i < N; i++) {
      const k = i * 3;
      const ao = aoArr ? aoArr[i] : 1;                                            // 遮蔽：被旁边的凸起挡住的那部分天光
      lit[k] = ambient[0] * ao; lit[k + 1] = ambient[1] * ao; lit[k + 2] = ambient[2] * ao;
      if (sky) { const up = nrm[k + 1] > 0 ? nrm[k + 1] : 0; lit[k] += sky[0] * up * ao; lit[k + 1] += sky[1] * up * ao; lit[k + 2] += sky[2] * up * ao; }
    }

    // 中间量挂在集合上：relight() 只动一盏灯时要用同一张网格和同一份受光量
    this.lit = lit; this.wrap = wrap; this.bakeLights = lights;
    this.ambient = ambient; this.sky = sky;                   // relight 要把受影响的泼溅重置成「环境光 + 天光」
    // 每盏灯当前烘在哪、什么颜色、多大（relight 会改）。存快照：场景之后原地改 L.p / L.color / L.radius，重扫时用的还是烘焙时的值——
    // 改了灯对象就调一次 relight(i, p, color) 让它生效
    this.lightPos = lights.map((L) => [L.p[0], L.p[1], L.p[2]]);
    this.lightCol = lights.map((L) => [L.color[0], L.color[1], L.color[2]]);
    this.lightRad = lights.map((L) => L.radius);
    this.mask = null; this.tok = 0; this._clip = null;       // relight 用的标记（第一次 relight 时才分配）
    if (lights.length) {
      const cs = 1.0;
      let x0 = 1e9, y0 = 1e9, z0 = 1e9, x1 = -1e9, y1 = -1e9, z1 = -1e9;
      for (let i = 0; i < N; i++) {
        const k = i * 3;
        if (pos[k] < x0) x0 = pos[k]; if (pos[k] > x1) x1 = pos[k];
        if (pos[k + 1] < y0) y0 = pos[k + 1]; if (pos[k + 1] > y1) y1 = pos[k + 1];
        if (pos[k + 2] < z0) z0 = pos[k + 2]; if (pos[k + 2] > z1) z1 = pos[k + 2];
      }
      if (!N) { x0 = y0 = z0 = 0; x1 = y1 = z1 = 1; }
      const gx = Math.max(1, Math.ceil((x1 - x0) / cs) + 1), gy = Math.max(1, Math.ceil((y1 - y0) / cs) + 1), gz = Math.max(1, Math.ceil((z1 - z0) / cs) + 1);
      const cells = gx * gy * gz;
      const cellOf = new Int32Array(N);
      const start = new Int32Array(cells + 1);
      for (let i = 0; i < N; i++) {
        const k = i * 3;
        const cx = Math.min(gx - 1, ((pos[k] - x0) / cs) | 0), cy = Math.min(gy - 1, ((pos[k + 1] - y0) / cs) | 0), cz = Math.min(gz - 1, ((pos[k + 2] - z0) / cs) | 0);
        const c = (cz * gy + cy) * gx + cx;
        cellOf[i] = c;
        start[c + 1]++;
      }
      for (let c = 0; c < cells; c++) start[c + 1] += start[c];
      const fill = start.slice(0, cells);
      const items = new Int32Array(N);
      for (let i = 0; i < N; i++) items[fill[cellOf[i]]++] = i;
      this.grid = { cs, x0, y0, z0, gx, gy, gz, start, items };
      for (const L of lights) this.sweep(L.p, L, 1, false);
    } else {
      // 没有灯就不建网格：远景那种「只发光、不受光」的集合（云、月亮、星星）直接 bake([], [1,1,1])，
      // 它们的包围盒动辄上千米，按 1 米一格建网格会把内存吃光。
      this.grid = null;
    }

    const a = this.a, b = this.b, c = this.c, d = this.d, rad = this.rad, amp = this.amp, phs = this.phs, grp = this.grp, wat = this.wat;
    for (let i = 0; i < N; i++) {
      const k = i * 3, t = i * 4;
      a[t] = pos[k]; a[t + 1] = pos[k + 1]; a[t + 2] = pos[k + 2]; a[t + 3] = rad[i];
      b[t] = q8(nrm[k] * 0.5 + 0.5); b[t + 1] = q8(nrm[k + 1] * 0.5 + 0.5); b[t + 2] = q8(nrm[k + 2] * 0.5 + 0.5); b[t + 3] = q8(phs[i]);
      c[t] = q8(lit[k] * alb[k] + emi[k]); c[t + 1] = q8(lit[k + 1] * alb[k + 1] + emi[k + 1]); c[t + 2] = q8(lit[k + 2] * alb[k + 2] + emi[k + 2]); c[t + 3] = q8(add ? amp[i] : gls[i]);   // C.w：发光集合存动画幅度，不透明集合存 gloss
      d[t] = q8(emi[k]); d[t + 1] = q8(emi[k + 1]); d[t + 2] = q8(emi[k + 2]); d[t + 3] = 8 * grp[i] + 128 * wat[i];   // 分组 0–15 与水面标志打包进一个字节
    }
    this.dirty = true; this.dirtyC = true;
    this.baked = true;
    if (!keep) { this.lit = null; this.grid = null; this.bakeLights = null; this.lightPos = null; this.lightCol = null; this.lightRad = null; this.ambient = null; this.sky = null; this.mask = null; this.occ = null; this.shadowCfg = null; this.sm = null; this.aoArr = null; }   // 不留增量重烘的中间量（每百万泼溅约 21 MB）
  }

  // 一盏灯扫一遍网格里的泼溅：sign = 1 加上它的贡献，-1 减掉。write = true 时顺手把受影响的泼溅颜色重新量化。
  sweep(p, L, sign, write = true, sm = this.sm ? this.sm.get(L) : null, col = L.color) {
    return this._sweep(p, L.radius, col, sign, write, sm, null, null, 0);
  }

  // 内部版：半径和颜色直接给（relight 用烘焙时的快照，不读灯对象）；
  // clip = [cx0, cx1, cy0, cy1, cz0, cz1] 只扫这些格子；mask + tok = 只动 mask[i] === tok 的泼溅（relight 第 1 步标记过的）。
  _sweep(p, R, col, sign, write, sm, clip, mask, tok) {
    const g = this.grid, cs = g.cs, x0 = g.x0, y0 = g.y0, z0 = g.z0, gx = g.gx, gy = g.gy, gz = g.gz, start = g.start, items = g.items;
    const pos = this.pos, nrm = this.nrm, alb = this.alb, emi = this.emi, lit = this.lit, c = this.c, wrap = this.wrap;
    const soft = this.shadowCfg ? this.shadowCfg.soft : false;
    const R2 = R * R;
    let cx0 = Math.max(0, ((p[0] - R - x0) / cs) | 0), cx1 = Math.min(gx - 1, ((p[0] + R - x0) / cs) | 0);
    let cy0 = Math.max(0, ((p[1] - R - y0) / cs) | 0), cy1 = Math.min(gy - 1, ((p[1] + R - y0) / cs) | 0);
    let cz0 = Math.max(0, ((p[2] - R - z0) / cs) | 0), cz1 = Math.min(gz - 1, ((p[2] + R - z0) / cs) | 0);
    if (clip) {
      if (cx0 < clip[0]) cx0 = clip[0]; if (cx1 > clip[1]) cx1 = clip[1];
      if (cy0 < clip[2]) cy0 = clip[2]; if (cy1 > clip[3]) cy1 = clip[3];
      if (cz0 < clip[4]) cz0 = clip[4]; if (cz1 > clip[5]) cz1 = clip[5];
    }
    for (let cz = cz0; cz <= cz1; cz++) for (let cy = cy0; cy <= cy1; cy++) {
      const row = (cz * gy + cy) * gx;
      for (let cx = cx0; cx <= cx1; cx++) {
        const cell = row + cx;
        for (let t = start[cell], e = start[cell + 1]; t < e; t++) {
          const i = items[t], k = i * 3;
          if (mask && mask[i] !== tok) continue;
          const dx = p[0] - pos[k], dy = p[1] - pos[k + 1], dz = p[2] - pos[k + 2];
          const d2 = dx * dx + dy * dy + dz * dz;
          if (d2 > R2) continue;
          const d = Math.sqrt(d2) + 1e-4;
          const ndl = (nrm[k] * dx + nrm[k + 1] * dy + nrm[k + 2] * dz) / d;
          const lam = ndl > -wrap ? (ndl + wrap) / (1 + wrap) : 0;      // 包裹光照：背光面也留一点
          const f = 1 - d2 / R2;
          // 投影：这盏灯的阴影图里，这个泼溅是不是被更近的东西挡住了
          // 沿法线抬出一点再比深度（法线偏移）：掠射角下相邻格子深度差会超过容差，不抬的话起伏的地面会把自己遮成条纹
          // 偏移量和容差都按「光贴着面走的程度」放大：掠射角下，一格阴影图在面上盖住很长一条，深度差会超过固定容差，
          // 不放大的话起伏的地面会把自己遮成一片放射状条纹。
          let vis = 1;
          if (sm && !this.castOnly) {
            const sl = Math.min(6, Math.sqrt(Math.max(0, 1 - ndl * ndl)) / Math.max(Math.abs(ndl), 0.08)), grow = 1 + 0.6 * sl;
            const nb = sm.bias * 0.75 * grow * Math.max(0.5, d / sm.wl);        // 同上：偏移量也按离灯的距离放大
            vis = shadowVis(sm, pos[k] + nrm[k] * nb, pos[k + 1] + nrm[k + 1] * nb, pos[k + 2] + nrm[k + 2] * nb, soft, grow);
          }
          const w = lam * f * f * sign * vis;                           // 平方衰减，光晕收得干净
          lit[k] += col[0] * w; lit[k + 1] += col[1] * w; lit[k + 2] += col[2] * w;
          if (write) { const q = i * 4; c[q] = q8(lit[k] * alb[k] + emi[k]); c[q + 1] = q8(lit[k + 1] * alb[k + 1] + emi[k + 1]); c[q + 2] = q8(lit[k + 2] * alb[k + 2] + emi[k + 2]); }
        }
      }
    }
  }

  // 只动一盏灯（lights 里第 i 盏）：把它挪到 p、换成 color（不给就用灯对象上的 L.color）、半径用灯对象上的 L.radius。
  // 改亮度 = 颜色乘个系数，位置不变。拖动光源、让一盏灯「呼吸」（火堆的闪烁）时用它，不用整场景重烘。要求 bake 时 keep = true。
  //
  // 做法不是「减掉旧贡献、加上新贡献」：单精度下 (lit + x) − x 留得住 1e-7 的残差，relight 几次之后结果就取决于历史了
  // （循环首尾对不上，也做不到和重烘一致）。这里把「这盏灯旧位置 ∪ 新位置」半径内的泼溅重置成「环境光 + 天光」，
  // 再按烘焙的顺序把每盏灯重新扫一遍（只动这些泼溅）——结果和「整场景按现在的灯位重新烘焙」逐位相同。
  // 开销 = 灯数 × 这两个半径范围内的泼溅数。几个集合共用一份遮挡图时用 relightSets（阴影图只重建一次）。
  // 不改灯对象本身，只记「这盏灯现在烘在哪、什么颜色、多大」。返回 false = 没有这盏灯，或者 bake 时没留中间量。
  relight(i, p, color) {
    const L = this.bakeLights && this.bakeLights[i];
    if (!L || !this.grid) return false;
    const t = this._plan(i, [p[0], p[1], p[2]], color);
    if (!t) return true;                                   // 位置、颜色、半径都没变：什么都不用做
    if (this.occ && t.moved) moveOccluderLight(this.occ, L, t.np);   // 位置变了才重建这盏灯的阴影图（所有参与遮挡的集合一起，两遍遍历）
    this._commit(i, t.np, t.nc, t.nrad);
    return true;
  }

  // 增量重烘第 1 步：算出这盏灯要变成什么样，把受影响的泼溅（旧位置 ∪ 新位置，半径各取当时的值）标记上，
  // 并把它们的受光量重置成「环境光 + 天光」（和 bake() 开头算的一模一样）、颜色重新量化。
  // 什么都没变就返回 null；否则返回 { L, np, nc, nrad, moved }，等阴影图重建好之后交给 _commit。
  _plan(i, np, color) {
    const L = this.bakeLights[i], op = this.lightPos[i];
    const oc = this.lightCol ? this.lightCol[i] : L.color;
    const nc = color ? [color[0], color[1], color[2]] : [L.color[0], L.color[1], L.color[2]];
    const orad = this.lightRad ? this.lightRad[i] : L.radius, nrad = L.radius;
    const moved = op[0] !== np[0] || op[1] !== np[1] || op[2] !== np[2] || orad !== nrad;
    const recolored = oc[0] !== nc[0] || oc[1] !== nc[1] || oc[2] !== nc[2];
    if (!moved && !recolored) return null;
    if (!this.mask || this.mask.length < this.count) { this.mask = new Uint8Array(this.count); this.tok = 0; }
    let tok = this.tok + 1;
    if (tok > 255) { this.mask.fill(0); tok = 1; }
    this.tok = tok;
    const box = [Infinity, -Infinity, Infinity, -Infinity, Infinity, -Infinity];
    this._mark(op, orad, tok, box);
    this._mark(np, nrad, tok, box);
    this._clip = box;                                      // 这些泼溅所在的格子范围：重扫时只扫这一块
    return { L, np, nc, nrad, moved };
  }

  // 把 p 周围半径 R 内的泼溅标记上（还没标记过的），受光量重置成「环境光 + 天光」，颜色重新量化；顺带把格子范围并进 box
  _mark(p, R, tok, box) {
    const g = this.grid, cs = g.cs, x0 = g.x0, y0 = g.y0, z0 = g.z0, gx = g.gx, gy = g.gy, gz = g.gz, start = g.start, items = g.items;
    const pos = this.pos, nrm = this.nrm, alb = this.alb, emi = this.emi, lit = this.lit, c = this.c, mask = this.mask;
    const amb = this.ambient, sky = this.sky, aoArr = this.aoArr;
    const R2 = R * R;
    const cx0 = Math.max(0, ((p[0] - R - x0) / cs) | 0), cx1 = Math.min(gx - 1, ((p[0] + R - x0) / cs) | 0);
    const cy0 = Math.max(0, ((p[1] - R - y0) / cs) | 0), cy1 = Math.min(gy - 1, ((p[1] + R - y0) / cs) | 0);
    const cz0 = Math.max(0, ((p[2] - R - z0) / cs) | 0), cz1 = Math.min(gz - 1, ((p[2] + R - z0) / cs) | 0);
    if (cx0 < box[0]) box[0] = cx0; if (cx1 > box[1]) box[1] = cx1;
    if (cy0 < box[2]) box[2] = cy0; if (cy1 > box[3]) box[3] = cy1;
    if (cz0 < box[4]) box[4] = cz0; if (cz1 > box[5]) box[5] = cz1;
    for (let cz = cz0; cz <= cz1; cz++) for (let cy = cy0; cy <= cy1; cy++) {
      const row = (cz * gy + cy) * gx;
      for (let cx = cx0; cx <= cx1; cx++) {
        const cell = row + cx;
        for (let t = start[cell], e = start[cell + 1]; t < e; t++) {
          const i = items[t], k = i * 3;
          const dx = p[0] - pos[k], dy = p[1] - pos[k + 1], dz = p[2] - pos[k + 2];
          if (dx * dx + dy * dy + dz * dz > R2 || mask[i] === tok) continue;
          mask[i] = tok;
          const ao = aoArr ? aoArr[i] : 1;                                // 和 bake() 开头一样：遮蔽只压环境光和天光
          lit[k] = amb[0] * ao; lit[k + 1] = amb[1] * ao; lit[k + 2] = amb[2] * ao;
          if (sky) { const up = nrm[k + 1] > 0 ? nrm[k + 1] : 0; lit[k] += sky[0] * up * ao; lit[k + 1] += sky[1] * up * ao; lit[k + 2] += sky[2] * up * ao; }
          const q = i * 4;
          c[q] = q8(lit[k] * alb[k] + emi[k]); c[q + 1] = q8(lit[k + 1] * alb[k + 1] + emi[k + 1]); c[q + 2] = q8(lit[k + 2] * alb[k + 2] + emi[k + 2]);
        }
      }
    }
  }

  // 增量重烘第 2 步：记下这盏灯的新状态，按烘焙的顺序把每盏灯重新扫一遍（只动第 1 步标记过的泼溅）
  _commit(i, np, nc, nrad) {
    this.lightPos[i] = np;
    if (this.lightCol) this.lightCol[i] = nc;
    if (this.lightRad) this.lightRad[i] = nrad;
    const lights = this.bakeLights, clip = this._clip, mask = this.mask, tok = this.tok;
    for (let j = 0; j < lights.length; j++) {
      const L = lights[j];
      this._sweep(this.lightPos[j], this.lightRad ? this.lightRad[j] : L.radius, this.lightCol ? this.lightCol[j] : L.color, 1, true, this.sm ? this.sm.get(L) : null, clip, mask, tok);
    }
    this.dirtyC = true;
  }

  // 动画用：把 [i0, i1) 这段泼溅的颜色重新写回纹理 C、D（反照率 / 自发光在 CPU 端改过之后）。
  // 要求 bake 时 keep = true（留着每个泼溅的受光量）；颜色 = 受光量 × 反照率 + 自发光，和 bake() 里算的一模一样。
  // 火星越飞越暗、余烬明灭这类「逐帧改颜色」在原地改，不用整集合重烘。
  syncColor(i0 = 0, i1 = this.count) {
    const { alb, emi, lit, c, d, amp, gls } = this;
    if (!lit) return false;
    const add = !!this.additive;
    for (let i = i0; i < i1; i++) {
      const k = i * 3, t = i * 4;
      for (let j = 0; j < 3; j++) { c[t + j] = q8(lit[k + j] * alb[k + j] + emi[k + j]); d[t + j] = q8(emi[k + j]); }
      c[t + 3] = q8(add ? amp[i] : gls[i]);                 // 和 bake() 一样过 8 位量化：不过的话 0..1 的值写进字节纹理会被截成 0（闪烁幅度 / 高光强度就丢了）
    }
    this.dirtyC = true;
    return true;
  }

  // 快照 [start, count) 这一段（生成期的全部数组），给「分块生成 / 缓存」用
  take(start) {
    const n = this.count - start, e = this.count, s = start * 3, t = e * 3;
    return {
      n,
      pos: this.pos.slice(s, t), nrm: this.nrm.slice(s, t), alb: this.alb.slice(s, t), emi: this.emi.slice(s, t),
      rad: this.rad.slice(start, e), amp: this.amp.slice(start, e), phs: this.phs.slice(start, e), grp: this.grp.slice(start, e), gls: this.gls.slice(start, e), wat: this.wat.slice(start, e),
    };
  }

  // 把一块快照接到当前末尾（容量不够就扩容）
  append(b) {
    if (!b || b.n === 0) return;
    if (this.count + b.n > this.capacity) this.grow(this.count + b.n);
    const s = this.count * 3, c = this.count;
    this.pos.set(b.pos, s); this.nrm.set(b.nrm, s); this.alb.set(b.alb, s); this.emi.set(b.emi, s);
    this.rad.set(b.rad, c); this.amp.set(b.amp, c); this.phs.set(b.phs, c); this.grp.set(b.grp, c); this.gls.set(b.gls, c); this.wat.set(b.wat, c);
    this.count += b.n;
    this.baked = false;
  }

  grow(n, hardMax = Infinity) {
    const cap = Math.min(hardMax, Math.max(n, Math.ceil(this.capacity * 1.25))), rows = Math.ceil(cap / TEX_W), m = rows * TEX_W;
    for (const [k, per] of [['a', 4], ['b', 4], ['c', 4], ['d', 4]]) { const next = new this[k].constructor(m * per); next.set(this[k]); this[k] = next; }
    for (const k of ['pos', 'nrm', 'alb', 'emi']) { const next = new this[k].constructor(cap * 3); next.set(this[k]); this[k] = next; }
    for (const k of ['rad', 'amp', 'phs', 'grp', 'gls', 'wat']) { const next = new this[k].constructor(cap); next.set(this[k]); this[k] = next; }
    this.capacity = cap; this.rows = rows;
  }

  // 动画用：把 [i0, i1) 这段泼溅的 CPU 端位置 / 法线 / 半径写回纹理 A、B。
  // 只在真正改了位置的帧里调用（之后渲染器 upload() 才会上传）。
  sync(i0 = 0, i1 = this.count) {
    const { pos, nrm, rad, phs, a, b } = this;
    for (let i = i0; i < i1; i++) {
      const k = i * 3, t = i * 4;
      a[t] = pos[k]; a[t + 1] = pos[k + 1]; a[t + 2] = pos[k + 2]; a[t + 3] = rad[i];
      // 法线 −1..1 → 0..255；相位 0..1 → 0..255（与 bake() 里的量化方式一致）
      for (let j = 0; j < 3; j++) {
        const v = nrm[k + j] * 127.5 + 127.5;
        b[t + j] = v <= 0 ? 0 : v >= 255 ? 255 : (v + 0.5) | 0;
      }
      const p = phs[i] * 255;
      b[t + 3] = p <= 0 ? 0 : p >= 255 ? 255 : (p + 0.5) | 0;
    }
    this.dirty = true;
  }

  // 生成完后把容量收到实际数量：动画集合每帧都要整张重传纹理，多出来的空行是白烧带宽。
  trim() {
    const n = this.count;
    if (n >= this.capacity) return;
    this.capacity = n;
    this.rows = Math.ceil(n / TEX_W);
    for (const k of ['a', 'b', 'c', 'd']) this[k] = this[k].slice(0, this.rows * TEX_W * 4);
    for (const k of ['pos', 'nrm', 'alb', 'emi']) this[k] = this[k].slice(0, n * 3);
    for (const k of ['rad', 'amp', 'phs', 'grp', 'gls', 'wat']) this[k] = this[k].slice(0, n);
  }

  textures() {
    const mk = (data, type) => {
      const t = new THREE.DataTexture(data, TEX_W, this.rows, THREE.RGBAFormat, type);
      t.minFilter = t.magFilter = THREE.NearestFilter;
      t.generateMipmaps = false;
      t.needsUpdate = true;
      return t;
    };
    return { tA: mk(this.a, THREE.FloatType), tB: mk(this.b, THREE.UnsignedByteType), tC: mk(this.c, THREE.UnsignedByteType), tD: mk(this.d, THREE.UnsignedByteType) };
  }
}

const VERT = /* glsl */ `
uniform sampler2D tA;
uniform sampler2D tB;
uniform sampler2D tC;
uniform sampler2D tD;
uniform float uPix;        // 视深为 1 处，一个低分辨率像素的世界尺寸
uniform float uMaxPx;      // 单个泼溅在屏幕上最多占几个低分辨率像素
uniform float uMinPx;      // 斜面压扁后的短轴至少几个像素（再扁就漏光栅化，会露针孔）
uniform float uCover;      // 半径相对「网格间距」放大多少倍（1.13 = 覆盖率的补丁，见 references/look.md）
uniform float uTime;
uniform float uGlowT;       // 发光闪烁用的时钟：外壳可以先把它量化成台阶（glowFlickerHz）；默认等于 uTime
uniform float uGlowOn;      // 0 = 关掉内置闪烁（场景自己按物理驱动亮度时用）
uniform float uAdditive;   // 1 = 发光通道
uniform int uStride;       // 抽稀：每隔 uStride 个画一个（倒影遍省性能用；1 = 全部）
uniform int uCount;        // 泼溅总数
uniform float uJitter;      // 共面泼溅之间的随机深度（避免 z 冲突闪烁）；贴着体表的叠层要调小
uniform float uBillboard;   // 1 = 永远正对相机（光晕、火花、星星这类「不是面」的东西）；0 = 按法线贴面
uniform float uSnap;        // 1 = 像素吸附：每个泼溅吸附到像素网格，画成一个 k×k 的像素块（密度够时 k = 1）
uniform vec2 uLowSize;      // 低分辨率渲染目标的像素尺寸（uSnap 用）
uniform int uSpecN;          // 参与高光的灯数（最多 8）
uniform vec4 uSpecPos[8];    // xyz 灯的位置，w 半径
uniform vec3 uSpecCol[8];    // 灯的颜色
uniform vec3 uEye;           // 相机世界坐标
uniform vec3 uEnv;           // 反射方向看到的环境色（一般是天空 / 地平线的颜色）
uniform float uShin;         // 高光锐度：越大高光越集中
uniform float uMirror;      // 1 = 正常 · -1 = 倒影遍：把集合关于水面（uWaterY）镜像后画一遍
uniform float uWaterY;      // 水面高度
uniform float uCullY;       // 倒影遍：整个泼溅都低于这个高度就不画（水面以下的东西不该出现在倒影里）；正常遍给一个很小的值
uniform float uCutTop;      // 倒影遍：镜像后的片元高于它就丢（= 水面高度 − 留的缝）：按片元裁切，水线才是干净的一条线
uniform float uGrow;        // 半径倍率：倒影遍抽稀（stride > 1）时放大一点补洞
uniform vec3 uGroupOff[NGROUP];   // 分组平移：每组一个向量，改这里场景本身一个泼溅都不用动
attribute float aIndex;
varying vec3 vColor;
varying vec2 vCorner;
varying float vWater;       // 1 = 这个泼溅是水面（片元里走逐像素水面）
varying vec3 vRay;          // 这个片元对应的视线（世界空间，未归一化）：片元里用它和水面求交，得到逐像素的世界坐标
varying float vCut;         // 1 = 倒影遍里要按片元裁掉水面以下的部分
varying vec4 vPlane;        // 泼溅所在的切平面（镜像后）：xyz 法线 · w = n·center

void main() {
  vWater = 0.0; vRay = vec3(0.0, 0.0, -1.0); vCut = 0.0; vPlane = vec4(0.0, 1.0, 0.0, 0.0);
  int idx = int(aIndex + 0.5) * uStride;
  if (idx >= uCount) {                                   // 抽稀后越界：退化掉，不画
    vColor = vec3(0.0); vCorner = vec2(0.0); gl_Position = vec4(0.0, 0.0, -2.0, 1.0); return;
  }
  ivec2 tc = ivec2(idx & 1023, idx >> 10);
  vec4 A = texelFetch(tA, tc, 0);
  if (A.w < 0.0) {                                       // 负半径 = 这个泼溅当前不画（场景动画里用它「收起」一个粒子）
    vColor = vec3(0.0); vCorner = vec2(0.0); gl_Position = vec4(0.0, 0.0, -2.0, 1.0); return;
  }
  vec4 B = texelFetch(tB, tc, 0);
  vec4 C = texelFetch(tC, tc, 0);
  vec4 D = texelFetch(tD, tc, 0);
  float la = D.a * 255.0;                                 // 分组 0–15 与水面标志打包在一个字节里
  int grp = int(mod(floor(la / 8.0), 16.0));
  float water = step(127.5, la);                          // D.a 的最高位：水面泼溅
  vWater = water;
  vec3 n = normalize(B.xyz * 2.0 - 1.0);
  float phase = B.w * 6.2831853;
  float amp = C.w;
  vec3 col = C.rgb;
  vec3 center = A.xyz + uGroupOff[grp];
  if (uMirror < 0.0) {
    // 倒影遍：水面自己不画；整个泼溅都在水面以下的也不画（再留出两个半径的余量，
    // 压着水线的那些交给片元里按像素裁——按泼溅中心一刀切的话，水线会跟着泼溅的网格成锯齿）。
    if (water > 0.5 || center.y + A.w * 2.0 < uCullY) { vColor = vec3(0.0); vCorner = vec2(0.0); gl_Position = vec4(0.0, 0.0, -2.0, 1.0); return; }
    center.y = 2.0 * uWaterY - center.y;
    n.y = -n.y;
    vCut = 1.0;
    vPlane = vec4(n, dot(n, center));
  }

  if (uAdditive < 0.5) {
    // 高光：按泼溅自己的 gloss（C.w）加镜面反射——湿石头、金属、玻璃、水面。
    // 在顶点着色器里按当前相机算，所以转动视角时高光会跟着走（烘焙进颜色的漫反射做不到这一点）。
    float gloss = C.w;
    if (gloss > 0.002 && water < 0.5) {                       // 水面的高光在片元里逐像素算（要跟着波纹走）
      vec3 V = normalize(uEye - center);
      vec3 nf = dot(n, V) < 0.0 ? -n : n;                // 从背面看到的壳：法线翻过来
      vec3 spec = vec3(0.0);
      for (int i = 0; i < 8; i++) {
        if (i >= uSpecN) break;
        vec3 Lv = uSpecPos[i].xyz - center;
        float dd = dot(Lv, Lv), R2 = uSpecPos[i].w * uSpecPos[i].w;
        if (dd < R2) {
          float f = 1.0 - dd / R2;
          float nh = max(dot(nf, normalize(normalize(Lv) + V)), 0.0);
          spec += uSpecCol[i] * (pow(nh, uShin) * f * f);
        }
      }
      float fr = pow(1.0 - max(dot(nf, V), 0.0), 5.0);    // 菲涅尔：掠射角时反射更强
      col += gloss * (spec + uEnv * (0.04 + 0.96 * fr));
    }
  }

  if (uAdditive > 0.5) {
    // 内置闪烁：uGlowOn = 0 时完全不闪也不漂（场景自己驱动亮度时用）。
    float w1 = 1.6 + amp * 5.0, w2 = 0.35, w3 = 0.27, w4 = 0.7;
    if (amp > 0.25) {                                   // 火花：闪烁 + 轻微漂移
      col *= mix(1.0, 0.45 + 0.55 * sin(uGlowT * w1 + phase), uGlowOn);
      center.y += uGlowOn * sin(uGlowT * w2 + phase * 3.0) * 0.12;
      center.x += uGlowOn * cos(uGlowT * w3 + phase * 5.0) * 0.10;
    } else {                                            // 辉光晕：缓慢呼吸
      col *= mix(1.0, 0.88 + 0.12 * sin(uGlowT * w4 + phase), uGlowOn);
    }
  }

  vec4 mv = viewMatrix * vec4(center, 1.0);
  vec3 nv = normalize(mat3(viewMatrix) * n);
  if (uBillboard > 0.5) nv = vec3(0.0, 0.0, 1.0);      // 光晕和火花是「一团光」不是「一个面」：压成椭圆会细得看不见
  vec2 dir = length(nv.xy) > 1e-3 ? normalize(nv.xy) : vec2(1.0, 0.0);
  vec2 perp = vec2(-dir.y, dir.x);
  float px = uPix * max(-mv.z, 0.05);                   // 该深度上一个低分辨率像素的世界尺寸
  float r = min(A.w * uCover * uGrow, px * uMaxPx);     // 贴脸的泼溅别糊成一片
  float minor = max(r * abs(nv.z), uMinPx * px);        // 斜面按 |n·v| 压扁，保底 uMinPx 像素
  vec2 off = perp * r * position.x + dir * minor * position.y;
  // 共面泼溅之间给一点随机深度，避免 z 冲突闪烁。水面不加：它是一个平面，随机深度会让「物体和水面相交的那条线」在两个面深度相近的地方随机摇摆，水线成一圈锯齿
  mv.z += fract(sin(float(idx) * 12.9898) * 43758.5453) * (water > 0.5 ? 0.0 : uJitter);
  vec4 clip = projectionMatrix * mv;
  if (uSnap > 0.5) {
    // 像素吸附：把中心挪到最近的像素中心，再画一个轴对齐的像素块（长宽都是整数个像素）。
    //   · 块的大小按泼溅在屏幕上的投影取整：长轴 = 半径 r（垂直于法线的投影方向），短轴 = r·|n·v|（顺着法线的投影方向）。
    //     密度够（屏幕上每像素 ≥ 1 个泼溅）时是 1×1：每个泼溅正好占一个像素，轮廓跟着像素网格走（阶梯是直的），没有圆弧；
    //     斜着看的面（地面、海面）上是「宽 k × 高 1」的横条，正好盖住一个像素在那块面上盖住的范围；
    //     再稀就两个方向一起涨——宁可那一块粗一点，也不露底。
    //   · 同一个像素上落了好几个泼溅时，深度测试留下最近的那个。
    if (clip.w <= 1e-4) { vColor = vec3(0.0); vCorner = vec2(0.0); gl_Position = vec4(0.0, 0.0, -2.0, 1.0); return; }
    float kMaj = max(1.0, floor(1.2 * r / px + 0.5));
    float kMin = max(1.0, floor(1.2 * r * abs(nv.z) / px + 0.5));
    // 短轴顺着法线的屏幕投影方向 dir：dir 偏横 → 横向用短轴、纵向用长轴，反之亦然
    vec2 blockHalf = 0.5 * (abs(dir.x) > abs(dir.y) ? vec2(kMin, kMaj) : vec2(kMaj, kMin));
    vec2 snapped = floor((clip.xy / clip.w * 0.5 + 0.5) * uLowSize) + 0.5;
    vec2 ndc = (snapped + position.xy * blockHalf) / uLowSize * 2.0 - 1.0;
    gl_Position = vec4(ndc * clip.w, clip.z, clip.w);
    vColor = col;
    vCorner = vec2(0.0);                                // 片元里不再按圆盘丢弃：整块像素都算这个泼溅的
    vRay = transpose(mat3(viewMatrix)) * vec3(ndc.x / projectionMatrix[0][0], ndc.y / projectionMatrix[1][1], -1.0);
    return;
  }
  clip.xy += off * vec2(projectionMatrix[0][0], projectionMatrix[1][1]);
  gl_Position = clip;
  vColor = col;
  vCorner = position.xy;
  vRay = transpose(mat3(viewMatrix)) * vec3(clip.x / clip.w / projectionMatrix[0][0], clip.y / clip.w / projectionMatrix[1][1], -1.0);
}
`;

const FRAG_SOLID = /* glsl */ `
uniform sampler2D tRefl;    // 倒影纹理：外壳先画一遍镜像的场景（同一台相机），水面按屏幕坐标去取样
uniform vec2 uLowSize;      // 低分辨率渲染目标的像素尺寸
uniform vec3 uEye;          // 相机世界坐标
uniform float uTime;
uniform float uWaterOn;     // 1 = 逐像素水面着色开
uniform float uCutTop;      // 倒影遍：镜像后的片元高于它就丢
uniform float uWaterY;
uniform vec3 uWaterRip;     // 波纹：x 坡度幅度 · y 空间尺度（越大波越密）· z 速度
uniform vec2 uWaterDist;    // 波纹把倒影推开多远（屏幕 uv）：x 横向 · y 纵向（纵向大一些，水面的倒影是竖着拉的）
uniform vec4 uWaterLook;    // x 基础反射率 · y 倒影亮度 · z 波面明暗带强度 · w 波峰亮线强度
uniform float uWaterSpec;   // 灯在水面上的碎高光强度
uniform int uSpecN;
uniform vec4 uSpecPos[8];
uniform vec3 uSpecCol[8];
varying vec3 vColor;
varying vec2 vCorner;
varying float vWater;
varying vec3 vRay;
varying float vCut;
varying vec4 vPlane;

// 波纹的坡度：四组方向、波长、速度都不同的正弦波叠起来，返回高度场的梯度（xz 两个分量）。
// 坡度而不是高度：法线 = normalize(-g.x, 1, -g.y)，倒影的偏移、菲涅尔、灯的碎高光全都由它决定。
// fine = 0 时只算两组最长的波：推倒影只用它们——短波会把倒影的轮廓咬成一圈毛刺，
// 留给明暗带和碎高光去用（那些地方细碎一点反而像水）。
vec2 rippleGrad(vec2 p, float t, float fine) {
  vec2 q = p * uWaterRip.y;
  float s = uWaterRip.z * t;
  vec2 g = vec2(0.0);
  g += vec2( 0.80,  0.60) * cos(dot(q, vec2( 0.80,  0.60)) * 1.00 + s * 1.00);
  g += vec2(-0.45,  0.89) * cos(dot(q, vec2(-0.45,  0.89)) * 1.73 + s * 1.31) * 0.70;
  if (fine > 0.5) {
    g += vec2( 0.28, -0.96) * cos(dot(q, vec2( 0.28, -0.96)) * 2.90 + s * 1.87) * 0.45;
    g += vec2(-0.92, -0.39) * cos(dot(q, vec2(-0.92, -0.39)) * 4.70 + s * 2.60) * 0.28;
  }
  return g * uWaterRip.x;
}

void main() {
  if (dot(vCorner, vCorner) > 1.0) discard;             // 硬边圆盘：没有半透明，像素块才干净
  if (vCut > 0.5) {
    // 倒影遍：按片元裁掉水面以下的部分。视线和泼溅所在的切平面求交得到这个像素的世界坐标，
    // 高于 uCutTop 的（也就是原来在水面以下的）丢掉——物体和水面相交的那条线在倒影里是一条干净的线。
    vec3 rd = normalize(vRay);
    float dn = dot(rd, vPlane.xyz);
    if (abs(dn) > 1e-5 && uEye.y + rd.y * ((vPlane.w - dot(uEye, vPlane.xyz)) / dn) > uCutTop) discard;
  }
  vec3 col = vColor;
  if (vWater > 0.5 && uWaterOn > 0.5) {
    // 逐像素水面：视线和水面求交拿到这个像素的世界坐标（不是泼溅中心——一个泼溅可能盖住好几个像素，
    // 用中心的话波纹会跟着泼溅的网格走，而不是跟着水面走）。
    vec3 rd = normalize(vRay);
    float tt = rd.y < -1e-4 ? (uWaterY - uEye.y) / rd.y : 1e4;
    vec3 wp = uEye + rd * min(tt, 1e4);
    vec2 g = rippleGrad(wp.xz, uTime, 1.0);
    vec3 n = normalize(vec3(-g.x, 1.0, -g.y));
    float cosT = max(dot(n, -rd), 0.0);
    float F = 0.02 + 0.98 * pow(1.0 - cosT, 5.0);          // 菲涅尔：贴着水面看过去几乎全是倒影，低头看才看得见水色
    float R = uWaterLook.x + (1.0 - uWaterLook.x) * F;
    // 坡度换到「屏幕横 / 纵」两个方向上：倒影是按屏幕坐标取样的，偏移得跟着相机转
    vec3 cr = vec3(viewMatrix[0][0], viewMatrix[1][0], viewMatrix[2][0]);
    vec3 cf = -vec3(viewMatrix[0][2], viewMatrix[1][2], viewMatrix[2][2]);
    float amp = max(uWaterRip.x, 1e-4);
    vec2 gs = vec2(dot(g, cr.xz), dot(g, cf.xz)) / amp;    // 归一化的坡度：典型 ±0.7，最大约 ±2.4
    vec2 gd = rippleGrad(wp.xz, uTime, 0.0) / amp;        // 推倒影用的坡度：只有两组长波，轮廓不会被咬碎
    vec2 go = vec2(dot(gd, cr.xz), dot(gd, cf.xz));
    vec2 suv = gl_FragCoord.xy / uLowSize;
    vec2 off = vec2(-go.x * uWaterDist.x, -go.y * uWaterDist.y);
    vec3 refl = texture(tRefl, clamp(suv + off, 0.002, 0.998)).rgb * uWaterLook.y;
    // 波面明暗：迎着镜头的波面亮、背过去的暗——水面的「纹理」主要是这一条
    float band = clamp(1.0 + uWaterLook.z * gs.y, 0.35, 2.0);
    col = mix(col * band, refl, R);
    // 灯的碎高光：按波纹法线算，所以是一粒一粒闪的
    vec3 spec = vec3(0.0);
    for (int i = 0; i < 8; i++) {
      if (i >= uSpecN) break;
      vec3 Lv = uSpecPos[i].xyz - wp;
      float dd = dot(Lv, Lv), R2 = uSpecPos[i].w * uSpecPos[i].w;
      if (dd < R2) {
        float f = 1.0 - dd / R2;
        vec3 H = normalize(normalize(Lv) - rd);
        spec += uSpecCol[i] * (pow(max(dot(n, H), 0.0), 320.0) * f * f);
      }
    }
    col += spec * uWaterSpec;
    col += uWaterLook.w * smoothstep(0.9, 1.5, gs.y);      // 波峰上一道细亮线
  }
  gl_FragColor = vec4(col, 1.0);
}
`;

const FRAG_ADD = /* glsl */ `
varying vec3 vColor;
varying vec2 vCorner;
void main() {
  float r2 = dot(vCorner, vCorner);
  if (r2 > 1.0) discard;
  float a = 1.0 - r2;
  gl_FragColor = vec4(vColor, a * a);                  // 加法混合：柔和的光晕，交给抖动去打成点
}
`;

export class SplatRenderer {
  // set: SplatSet；additive: true 时用加法混合（发光通道）；
  // groupOff: NGROUP 个向量的数组，几个渲染器共用同一个（整体平移某个分组）
  // billboard: true 时圆盘永远正对相机。发光集合默认要开（见 shader 里的 uBillboard）
  // snap: true 时像素吸附：每个泼溅吸附到像素网格，画成 k×k 的像素块（k = 1 当密度够，否则跟着涨，不露底）。不透明集合默认要开
  constructor(set, additive = false, groupOff = null, billboard = false, snap = false) {
    this.set = set;
    this.additive = additive;
    set.additive = !!additive;        // 之后 put / bake 才知道 C.w 该存动画幅度还是 gloss
    this.snapOn = !!snap;             // 这个渲染器要不要像素吸附（外壳在 applyView 里统一开关时用）
    this.glowHz = 0;                  // 发光闪烁的时钟量化成多少 Hz 的台阶（0 = 不量化，见 setGlow）
    this.tex = set.textures();
    const quad = new THREE.PlaneGeometry(2, 2);
    this.geometry = new THREE.InstancedBufferGeometry();
    this.geometry.index = quad.index;
    this.geometry.setAttribute('position', quad.getAttribute('position'));
    this._fillOrder();
    this.uniforms = {
      tA: { value: this.tex.tA }, tB: { value: this.tex.tB }, tC: { value: this.tex.tC }, tD: { value: this.tex.tD },
      uPix: { value: 0.01 }, uMaxPx: { value: additive ? 48 : 7 }, uMinPx: { value: 0.9 }, uCover: { value: 1.13 },
      uTime: { value: 0 }, uAdditive: { value: additive ? 1 : 0 },
      uGlowT: { value: 0 }, uGlowOn: { value: 1 },
      uStride: { value: 1 }, uCount: { value: set.count },
      uJitter: { value: 0.03 },
      uBillboard: { value: billboard ? 1 : 0 },
      uSnap: { value: snap ? 1 : 0 }, uLowSize: { value: new THREE.Vector2(1, 1) },
      uSpecN: { value: 0 }, uSpecPos: { value: Array.from({ length: 8 }, () => new THREE.Vector4()) }, uSpecCol: { value: Array.from({ length: 8 }, () => new THREE.Vector3()) },
      uEye: { value: new THREE.Vector3() }, uEnv: { value: new THREE.Vector3(0, 0, 0) }, uShin: { value: 48 },
      tRefl: { value: null }, uMirror: { value: 1 }, uWaterY: { value: 0 }, uCullY: { value: -1e9 }, uCutTop: { value: 1e9 }, uGrow: { value: 1 },
      uWaterOn: { value: 0 }, uWaterRip: { value: new THREE.Vector3(0.045, 1, 1) }, uWaterDist: { value: new THREE.Vector2(0.012, 0.045) },
      uWaterLook: { value: new THREE.Vector4(0.42, 0.85, 0.55, 0.06) }, uWaterSpec: { value: 0.35 },
      uGroupOff: { value: groupOff || Array.from({ length: NGROUP }, () => new THREE.Vector3()) },
    };
    this.material = new THREE.ShaderMaterial({
      uniforms: this.uniforms,
      defines: { NGROUP },
      vertexShader: VERT,
      fragmentShader: additive ? FRAG_ADD : FRAG_SOLID,
      depthTest: true,
      depthWrite: !additive,
      transparent: additive,
      blending: additive ? THREE.AdditiveBlending : THREE.NoBlending,
      side: THREE.DoubleSide,   // 椭圆的两个轴是按法线现算的，绕序不固定，双面都画
    });
    this.mesh = new THREE.Mesh(this.geometry, this.material);
    this.mesh.frustumCulled = false;
    this.scene = new THREE.Scene();
    this.scene.add(this.mesh);
  }

  _fillOrder() {
    const n = this.set.count;
    const order = new Float32Array(Math.max(1, n));
    for (let i = 0; i < n; i++) order[i] = i;
    this.order = new THREE.InstancedBufferAttribute(order, 1);
    this.geometry.setAttribute('aIndex', this.order);
    this.geometry.instanceCount = n;
    if (this.uniforms) this.uniforms.uCount.value = n;
  }

  // 集合在渲染器建好之后又长大了（append / grow）：重建索引属性和纹理
  refresh() {
    for (const t of Object.values(this.tex)) t.dispose();
    this.tex = this.set.textures();
    this.uniforms.tA.value = this.tex.tA; this.uniforms.tB.value = this.tex.tB;
    this.uniforms.tC.value = this.tex.tC; this.uniforms.tD.value = this.tex.tD;
    this._fillOrder();
  }

  // 动画：CPU 端改过位置后（set.sync），把纹理重新上传
  upload() {
    if (this.set.dirty) { this.tex.tA.needsUpdate = true; this.tex.tB.needsUpdate = true; this.set.dirty = false; }
    if (this.set.dirtyC) { this.tex.tC.needsUpdate = true; this.set.dirtyC = false; }   // 增量重烘只改了颜色这一张
  }

  // 抽稀：每隔 stride 个画一个（stride = 1 即全部）。倒影那一遍省性能时用
  setStride(stride) {
    const s = Math.max(1, stride | 0);
    this.uniforms.uStride.value = s;
    this.geometry.instanceCount = Math.ceil(this.set.count / s);
  }

  setTime(t) {
    this.uniforms.uTime.value = t;
    // 发光闪烁走单独的时钟：量化成台阶后，闪烁和漂移都是「一拍一拍」地变，而不是每帧都变（量化之后那会变成一片像素乱跳）
    this.uniforms.uGlowT.value = this.glowHz > 0 ? Math.floor(t * this.glowHz + 1e-6) / this.glowHz : t;
  }
  // 发光集合的内置闪烁（见 references/look.md 的「发光」）：
  //   on    false = 关掉内置闪烁和漂移（场景自己在 CPU 上驱动亮度时用）
  //   hz    > 0 = 把闪烁时钟量化成这个频率的台阶（30 帧/秒的成片里 10 Hz 就是「一拍三」）
  setGlow({ on = true, hz = 0 } = {}) {
    this.glowHz = hz > 0 ? hz : 0;
    this.uniforms.uGlowOn.value = on ? 1 : 0;
  }
  setSnap(on, lowW, lowH) { this.uniforms.uSnap.value = on ? 1 : 0; if (lowW) this.uniforms.uLowSize.value.set(lowW, lowH); }

  // 高光：lights 参与高光的灯（最多 8 盏，按顺序取；不传就是全部灯），env 反射方向的环境色（天空 / 地平线的颜色），
  // shininess 锐度（48 左右是湿石头，200 以上是抛光金属 / 静水）。每帧还要把相机位置写进 uEye（外壳在做）。
  // 泼溅自己的 gloss 在 put(p, n, albedo, radius, { gloss }) 里给：0 = 纯漫反射，1 = 全反射。
  setSpecular(lights = [], env = [0, 0, 0], shininess = 48) {
    const n = Math.min(8, lights.length);
    for (let i = 0; i < n; i++) {
      const L = lights[i];
      this.uniforms.uSpecPos.value[i].set(L.p[0], L.p[1], L.p[2], L.radius);
      this.uniforms.uSpecCol.value[i].set(L.color[0], L.color[1], L.color[2]);
    }
    this.uniforms.uSpecN.value = n;
    this.uniforms.uEnv.value.set(env[0], env[1], env[2]);
    this.uniforms.uShin.value = shininess;
  }

  // 水面：标了 water 的泼溅在片元里逐像素算——按屏幕坐标取倒影纹理、叠波纹和灯的碎高光。
  // 倒影纹理由外壳先画一遍镜像的场景得到（见 setMirror）；这里只是把参数发下去。
  //   y       水面高度（米）。水面必须是一个水平面：倒影是关于它镜像的
  //   reflect 基础反射率（0..1，默认 0.42）：低头看水面时的反射比例；掠射角会自动趋近 1
  //   gain    倒影亮度（默认 0.85）：倒影比实物暗一点才像水
  //   band    波面明暗带强度（默认 0.55）· crest 波峰亮线强度（默认 0.06）
  //   spec    灯在水面上的碎高光强度（默认 0.35）
  //   ripple  [坡度幅度, 空间尺度, 速度]（默认 [0.045, 1, 1]）：尺度越大波越密
  //   distort [横向, 纵向] 倒影被波纹推开多远（屏幕 uv，默认 [0.012, 0.045]）
  // 水面自己的底色来自烘焙（反照率 × 光照，带投影），所以水面的深浅、哪里被影子盖住都不用另外算。
  setWater(o = {}) {
    const u = this.uniforms, rip = o.ripple || [], dis = o.distort || [];
    u.uWaterY.value = o.y ?? 0;
    u.uWaterOn.value = 1;
    u.uWaterRip.value.set(rip[0] ?? 0.045, rip[1] ?? 1, rip[2] ?? 1);
    u.uWaterDist.value.set(dis[0] ?? 0.012, dis[1] ?? 0.045);
    u.uWaterLook.value.set(o.reflect ?? 0.42, o.gain ?? 0.85, o.band ?? 0.55, o.crest ?? 0.06);
    u.uWaterSpec.value = o.spec ?? 0.35;
  }

  // 倒影遍：on = true 时把集合关于水面（高度 y）镜像后画一遍，画进倒影纹理；主通道的水面泼溅再按屏幕坐标去取样。
  //   grow 镜像遍的半径倍率（默认 1 = 和主通道一样；配合 setStride(2) 抽稀时放大到 1.45 左右补洞，代价是倒影轮廓变毛）
  //   cull 镜像遍丢掉多高以下的东西（默认水面以上 0.02）：水面以下的东西不该出现在倒影里。
  //        整块都在水面以下的泼溅直接不画，压着水线的那些在片元里按像素裁（uCutTop）
  // 画倒影的那一遍必须把 tRefl 置空（否则会一边写一边读同一张纹理）；画完再绑回去。
  setMirror(on, y = 0, grow = 1, cull = 0.02) {
    const u = this.uniforms;
    u.uMirror.value = on ? -1 : 1;
    u.uWaterY.value = y;
    u.uGrow.value = on ? grow : 1;
    u.uCullY.value = on ? y + cull : -1e9;
    u.uCutTop.value = on ? y - cull : 1e9;
  }

  // 释放 GPU 资源
  dispose() {
    this.geometry.dispose();
    this.material.dispose();
    for (const t of Object.values(this.tex)) t.dispose();
  }
}
