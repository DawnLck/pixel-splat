// 带骨骼动画的 GLB → 泼溅帧。
// 读一个 glTF 二进制模型（.glb），把它的一个动画片段按时间切成若干帧，每帧在网格表面采样成「一格一个泼溅」的点集，
// 输出成一个 JS 模块给 scene.js 用。点集在每一帧里是同一批点（同一个三角形 + 同一组重心坐标），所以帧与帧之间可以插值。
//
//   node tools/glb-to-frames.mjs <模型.glb> <输出 js> [--clip Walk] [--frames 16] [--splats 5200] [--length 0.68] [--slim 0.85] [--tail-tilt 35]
//
// 骨架的名字各模型不同，用 --root / --head / --tail / --tail-joint / --feet 指定（不写就按 Quaternius 那套名字找）：
//   --root 身体中心的关节（默认 All）  --head 头最前面的关节（默认 Head_end，其次 Head）  --tail 尾巴最末的关节（默认 Tail_end，其次 Tail）
//   --tail-joint 尾巴根部的关节（默认 Tail）  --feet 脚尖关节的正则（默认 Leg\.[LR]_end$）  --tail-chain 尾巴关节连同它下面的关节都算尾巴
// 模型没有走路动画时用 --gait walk 合成一套步态（见下面「合成步态」），周期 --gait-period（默认 0.8 秒）。
// --eye-lateral：眼睛长在脸正面的模型，把眼睛挪到头的侧面（否则从侧面看会被脸颊挡住）；范围 --eye-radius（默认 3 厘米），往后挪 --eye-back。
// --credit "…"：把署名（作者 / 来源 / 许可）写进生成文件的头部注释。
//
// 做法：
//   1. 解析 GLB：节点层级、蒙皮（关节 + 逆绑定矩阵）、动画通道（平移 / 旋转 / 缩放）；
//   2. 对片段里的 K 个时刻，各算一遍关节的世界矩阵，把每个顶点蒙皮到世界空间（位置 + 法线）；
//   3. 统一朝向和尺寸：头朝 −x（场景里猫往左走）、y 向上、脚底贴 y = 0、身体中线在 z = 0、x 以 All 关节为原点；--slim 把 z 向压扁一点；
//      --tail-tilt 把模型里竖直的尾巴整体往后压若干度（每个顶点按自己受尾巴影响的权重转一部分角度）；
//   4. 按面积加权在三角形上取 N 个点（三角形内用 R2 低差异序列），每个点记下三角形和重心坐标；
//   5. 每个点从色卡贴图取颜色（按 UV），输出位置（K 帧）、法线（各帧平均）、颜色；
//   6. 找眼睛：头上除毛色外最暗的那个颜色，按 z 分成左右两团，各取朝外那几面的重心，输出每帧的位置和法线。
// 顺便估出「一个步态周期走多远」：这类低面数骨架的腿是绕髋关节摆的摆锤，脚向后扫的那半个周期就是支撑相，
// 身体速度取「脚向后扫的平均速度」。场景里用它把速度和步幅对上，脚不打滑。
// 合成步态（--gait walk）时步幅是摆出来的，直接按「支撑相里脚踝向后扫的距离 ÷ 支撑相占比」算。
// 预览图（<输出>.preview.png）：几行视角 × 几帧，选项 --views / --preview-splats / --preview-frames / --preview-cell；TRACK=1 打印各颜色的三角形。
//
// 本项目里用它做过两只猫：
//   cat-model.js  模型 models/quaternius-cat-2023.glb，作者 Quaternius，取自 Poly Pizza 页面 https://poly.pizza/m/qKICY6xla2
//                 （发布于 2023-11-15，页面许可字段为 Public Domain (CC0) / CC0 1.0）。用模型自带的 Walk 片段。
//   cat-model2.js 模型 models/jtoastie-cat-2024.glb，作者 J-Toastie，取自 Poly Pizza 页面 https://poly.pizza/m/8GJbfM8R1A
//                 （发布于 2024-06-29，页面许可字段为 CC-BY 3.0）。模型没有动画，走路用 --gait walk 合成：
//                 node tools/glb-to-frames.mjs models/jtoastie-cat-2024.glb cat-model2.js --gait walk --gait-period 0.8 --gait-drop 0.10
//                      --frames 16 --splats 5200 --length 0.68 --feet 'Foot_end$' --tail-chain --tail-tilt 30 --eye-lateral --eye-back 0.055
//                      --credit "模型：models/jtoastie-cat-2024.glb，作者 J-Toastie，取自 Poly Pizza https://poly.pizza/m/8GJbfM8R1A ，许可 CC-BY 3.0"
// 换别的模型时，许可要逐个看模型页面上的许可字段，不要按作者推断。
import fs from 'node:fs';
import { decodePNG, encodePNG } from '../../../skills/pixel-splat/scripts/lib/png.mjs';

const argv = process.argv.slice(2);
const [src, out] = argv;
const opt = (k, d) => { const i = argv.indexOf('--' + k); return i >= 0 ? argv[i + 1] : d; };
const flag = (k) => argv.includes('--' + k);
const CLIP = opt('clip', 'Walk'), K = +opt('frames', 16), N = +opt('splats', 2600), LEN = +opt('length', 0.68);
if (!src || !out) { console.error('用法：node tools/glb-to-frames.mjs <模型.glb> <输出 js> [--clip Walk] [--frames 16] [--splats 5200] [--length 0.68] [--slim 0.85] [--tail-tilt 35]'); process.exit(1); }

// —— GLB ——
const buf = fs.readFileSync(src);
if (buf.toString('ascii', 0, 4) !== 'glTF') { console.error('不是 GLB 文件'); process.exit(1); }
const jl = buf.readUInt32LE(12);
const json = JSON.parse(buf.toString('utf8', 20, 20 + jl));
const binStart = 20 + jl + 8;
const SIZE = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 }, NC = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT4: 16 };
function accessor(i) {
  const a = json.accessors[i], bv = json.bufferViews[a.bufferView], size = SIZE[a.componentType], n = NC[a.type];
  const stride = bv.byteStride || size * n, dv = new DataView(buf.buffer, buf.byteOffset + binStart + (bv.byteOffset || 0) + (a.byteOffset || 0));
  const data = new Float64Array(a.count * n);
  for (let k = 0; k < a.count; k++) for (let c = 0; c < n; c++) {
    const o = k * stride + c * size;
    let v = a.componentType === 5126 ? dv.getFloat32(o, true) : a.componentType === 5123 ? dv.getUint16(o, true) : a.componentType === 5125 ? dv.getUint32(o, true)
      : a.componentType === 5121 ? dv.getUint8(o) : a.componentType === 5122 ? dv.getInt16(o, true) : dv.getInt8(o);
    if (a.normalized) v /= a.componentType === 5123 ? 65535 : a.componentType === 5121 ? 255 : 32767;
    data[k * n + c] = v;
  }
  return { data, n, count: a.count };
}

// —— 4×4 矩阵（列主序，和 glTF 一样）——
const mul = (a, b) => { const o = new Float64Array(16); for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) { let s = 0; for (let k = 0; k < 4; k++) s += a[k * 4 + r] * b[c * 4 + k]; o[c * 4 + r] = s; } return o; };
function trs(t, q, s) {
  const [x, y, z, w] = q, m = new Float64Array(16);
  m[0] = (1 - 2 * (y * y + z * z)) * s[0]; m[1] = 2 * (x * y + z * w) * s[0]; m[2] = 2 * (x * z - y * w) * s[0];
  m[4] = 2 * (x * y - z * w) * s[1]; m[5] = (1 - 2 * (x * x + z * z)) * s[1]; m[6] = 2 * (y * z + x * w) * s[1];
  m[8] = 2 * (x * z + y * w) * s[2]; m[9] = 2 * (y * z - x * w) * s[2]; m[10] = (1 - 2 * (x * x + y * y)) * s[2];
  m[12] = t[0]; m[13] = t[1]; m[14] = t[2]; m[15] = 1;
  return m;
}
const xf = (m, p) => [m[0] * p[0] + m[4] * p[1] + m[8] * p[2] + m[12], m[1] * p[0] + m[5] * p[1] + m[9] * p[2] + m[13], m[2] * p[0] + m[6] * p[1] + m[10] * p[2] + m[14]];
const xd = (m, p) => [m[0] * p[0] + m[4] * p[1] + m[8] * p[2], m[1] * p[0] + m[5] * p[1] + m[9] * p[2], m[2] * p[0] + m[6] * p[1] + m[10] * p[2]];
const nlerp = (a, b, t) => { const d = a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3], s = d < 0 ? -1 : 1; const o = [0, 1, 2, 3].map((i) => a[i] + (s * b[i] - a[i]) * t), l = Math.hypot(...o); return o.map((v) => v / l); };

// —— 节点 ——
const nodes = json.nodes, parent = nodes.map(() => -1);
nodes.forEach((n, i) => (n.children || []).forEach((c) => { parent[c] = i; }));
const byName = (name) => nodes.findIndex((n) => n.name === name);
const nameOr = (key, ...names) => { for (const n of [opt(key, ''), ...names]) { const i = byName(n); if (i >= 0) return i; } return -1; };
const chainOf = (i) => { const out = [], walk = (n) => { out.push(n); (nodes[n].children || []).forEach(walk); }; if (i >= 0) walk(i); return out; };
// 决定朝向和原点的几个关节
const jAll = nameOr('root', 'All', 'Root'), jHead = nameOr('head', 'Head_end', 'Head'), jTail = nameOr('tail', 'Tail_end', 'Tail', 'Tail05_end', 'Tail05'), jTailNode = nameOr('tail-joint', 'Tail', 'Tail01');
if (jAll < 0 || jHead < 0 || jTail < 0) { console.error('找不到决定朝向的关节（身体中心 / 头 / 尾巴），用 --root / --head / --tail 指定'); process.exit(3); }
const GAIT = opt('gait', ''), PERIOD = +opt('gait-period', 0.8);
const clip = (json.animations || []).find((a) => a.name === CLIP || a.name.endsWith('|' + CLIP) || a.name.endsWith(':' + CLIP));
if (!clip && !GAIT) { console.error(`没有名为 ${CLIP} 的动画片段，也没有 --gait。现有片段：${(json.animations || []).map((a) => a.name).join(', ') || '无'}`); process.exit(2); }
const chans = clip ? clip.channels.map((c) => { const s = clip.samplers[c.sampler]; return { node: c.target.node, path: c.target.path, interp: s.interpolation || 'LINEAR', in: accessor(s.input).data, out: accessor(s.output) }; }) : [];
const duration = clip ? Math.max(...chans.map((c) => c.in[c.in.length - 1])) : PERIOD;
console.log(clip ? `模型 ${src}：节点 ${nodes.length}，片段「${clip.name}」时长 ${duration.toFixed(3)} 秒，${chans.length} 条通道` : `模型 ${src}：节点 ${nodes.length}，没有动画片段，用合成步态「${GAIT}」，周期 ${duration.toFixed(3)} 秒`);

// 合成步态（--gait walk）：模型自带动画里没有走路时，用骨骼自己摆一套。
// 四条腿按「后左 → 前左 → 后右 → 前右」各错开 1/4 周期；支撑相（脚在地上）里脚相对身体匀速向后扫，摆动相里抬脚向前收。
// 腿是「上腿 + 下腿」两段，用解析 IK 对到脚踝的目标位置；踝关节反向补偿，让爪子始终保持水平。
// 身体轻微起伏，头每步点一下，尾巴一节一节滞后地左右摆。角度都绕世界坐标里的横轴转，所以和骨骼的静止朝向无关。
const deltas = new Map();          // 关节序号 → (t) => 附加变换：绕自己的关节转 { axis, angle }，或者上下移 { dy }
let gaitStride = null, gaitSweep = null;   // 合成步态时「一个周期走多远」「支撑相里脚踝向后扫多远」（模型原始单位，缩放之后再乘）
const IDENT = new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
const wrap = (a) => { while (a > Math.PI) a -= 2 * Math.PI; while (a < -Math.PI) a += 2 * Math.PI; return a; };
function poseAt(t, useGait = true) {
  const local = nodes.map((n) => ({ t: (n.translation || [0, 0, 0]).slice(), q: (n.rotation || [0, 0, 0, 1]).slice(), s: (n.scale || [1, 1, 1]).slice(), m: n.matrix ? Float64Array.from(n.matrix) : null }));
  for (const c of chans) {
    const T = c.in, n = T.length, step = c.interp === 'CUBICSPLINE' ? 3 : 1;
    let i = 0;
    while (i < n - 2 && T[i + 1] <= t) i++;
    const span = T[i + 1] - T[i], f = c.interp === 'STEP' ? 0 : span > 0 ? Math.min(1, Math.max(0, (t - T[i]) / span)) : 0;
    const a = c.out.n, oa = (i * step + (step === 3 ? 1 : 0)) * a, ob = ((i + 1) * step + (step === 3 ? 1 : 0)) * a;
    const va = Array.from(c.out.data.subarray(oa, oa + a)), vb = Array.from(c.out.data.subarray(ob, ob + a));
    const L = c.path === 'rotation' ? nlerp(va, vb, f) : va.map((v, k) => v + (vb[k] - v) * f);
    local[c.node][c.path === 'translation' ? 't' : c.path === 'rotation' ? 'q' : 's'] = L;
  }
  const world = new Array(nodes.length);
  const W = (i) => {
    if (world[i]) return world[i];
    const base = mul(parent[i] >= 0 ? W(parent[i]) : IDENT, local[i].m || trs(local[i].t, local[i].q, local[i].s));
    const d = useGait && deltas.has(i) ? deltas.get(i)(t) : null;
    if (!d) return (world[i] = base);
    const o = Float64Array.from(base);
    if (d.dy) o[13] += d.dy;
    if (d.angle) {      // 绕自己的关节（= base 的平移部分）转：只转 3×3 部分
      const [x, y, z] = d.axis, c = Math.cos(d.angle), s = Math.sin(d.angle), k = 1 - c;
      const R = [k * x * x + c, k * x * y - s * z, k * x * z + s * y, k * x * y + s * z, k * y * y + c, k * y * z - s * x, k * x * z - s * y, k * y * z + s * x, k * z * z + c];
      for (let col = 0; col < 3; col++) {
        const v0 = base[col * 4], v1 = base[col * 4 + 1], v2 = base[col * 4 + 2];
        o[col * 4] = R[0] * v0 + R[1] * v1 + R[2] * v2; o[col * 4 + 1] = R[3] * v0 + R[4] * v1 + R[5] * v2; o[col * 4 + 2] = R[6] * v0 + R[7] * v1 + R[8] * v2;
      }
    }
    return (world[i] = o);
  };
  return { world: nodes.map((_, i) => W(i)) };
}
if (GAIT) {
  if (GAIT !== 'walk') { console.error('--gait 目前只支持 walk'); process.exit(3); }
  const rest = poseAt(0, false).world, org = (i) => [rest[i][12], rest[i][13], rest[i][14]];
  const Hp = org(jHead), Tp = org(jTail);
  let gx = Hp[0] - Tp[0], gz = Hp[2] - Tp[2]; { const l = Math.hypot(gx, gz) || 1; gx /= l; gz /= l; }
  const axis = [-gz, 0, gx];        // 绕它转 = 在前后平面里转，正角度 = 往前摆
  const num = (k, d) => +opt(k, d), DEG = Math.PI / 180;
  const DUTY = num('gait-duty', 0.62), SWEEP = num('gait-sweep', 0.72), DROP = num('gait-drop', 0.07), LIFT = num('gait-lift', 0.1), BOB = num('gait-bob', 0.015);
  const SWAY = num('gait-sway', 5), NOD = num('gait-nod', 1.5), DROOP = num('gait-droop', 12), SLOPE = 0.8;
  const spec = opt('gait-legs', '0,UpperLeftLeg,LowerLeftLeg,LeftAnkle;0.25,UpperLeftSecondLeg,LowerLeftSecondLeg,LeftSecondAnkle;0.5,UpperRightLeg,LowerRightLeg,RightAnkle;0.75,UpperRightSecondLeg,LowerRightSecondLeg,RightSecondAnkle');
  const legs = spec.split(';').map((s) => {
    const [ph, up, lo, an] = s.split(','), L = { ph: +ph, up: byName(up), lo: byName(lo), an: byName(an) };
    if (!(L.up >= 0 && L.lo >= 0 && L.an >= 0)) { console.error(`--gait-legs 里的关节名找不到：${s}`); process.exit(3); }
    return L;
  });
  let Lref = 0;                      // 参考腿长：髋到脚踝的高度
  for (const L of legs) Lref = Math.max(Lref, org(L.up)[1] - org(L.an)[1]);
  for (const L of legs) {
    const h = org(L.up), k = org(L.lo), a = org(L.an);
    const s = (p) => (p[0] - h[0]) * gx + (p[2] - h[2]) * gz, hh = (p) => p[1] - h[1];
    L.L1 = Math.hypot(s(k), hh(k)); L.L2 = Math.hypot(s(a) - s(k), hh(a) - hh(k));
    L.a1 = Math.atan2(hh(k), s(k)); L.a2 = Math.atan2(hh(a) - hh(k), s(a) - s(k));
    L.sa = s(a); L.ha = hh(a);
    L.bend = Math.sign(wrap(L.a1 - Math.atan2(L.ha, L.sa))) || 1;      // 膝盖朝哪边弯：跟着静止姿态
  }
  const bodyY = (t) => (-DROP + BOB * Math.cos((4 * Math.PI * t) / PERIOD)) * Lref;
  const solveU = (L, u, t) => {
    const X = SWEEP * Lref;
    let sT, lift = 0, sw = 0;
    if (u < DUTY) sT = X * (0.5 - u / DUTY);      // 支撑相：从前面匀速扫到后面
    else {                                         // 摆动相：从后面回到前面，两端的速度和支撑相接上（Hermite）
      sw = (u - DUTY) / (1 - DUTY);
      const m = ((-2 * (1 - DUTY)) / DUTY) * SLOPE, s2 = sw * sw, s3 = s2 * sw;
      sT = X * 0.5 * ((2 * s3 - 3 * s2 + 1) - (s3 - 2 * s2 + sw) * m + (2 * s3 - 3 * s2) + (s3 - s2) * m);
      lift = LIFT * Lref * Math.sin(Math.PI * sw);
    }
    const hT = L.ha - bodyY(t) + lift;
    let d = Math.hypot(sT, hT);
    const dmax = (L.L1 + L.L2) * 0.999, dmin = Math.abs(L.L1 - L.L2) * 1.001 + 1e-6;
    if (d > dmax) { sT *= dmax / d; d = dmax; } else if (d < dmin) d = dmin;      // 够不着：沿髋→目标的方向收一点
    const beta = Math.atan2(hT, sT), gam = Math.acos(Math.min(1, Math.max(-1, (L.L1 * L.L1 + d * d - L.L2 * L.L2) / (2 * L.L1 * d))));
    const p1 = beta + L.bend * gam, ks = L.L1 * Math.cos(p1), kh = L.L1 * Math.sin(p1), p2 = Math.atan2(hT - kh, sT - ks);
    return { d1: wrap(p1 - L.a1), d2: wrap(p2 - L.a2), sw, s: sT };
  };
  const solve = (L, t) => solveU(L, (((t / PERIOD + L.ph) % 1) + 1) % 1, t);
  // 一个周期走多远：支撑相里脚踝实际向后扫的距离（够不着被收短的部分也算实际值）÷ 支撑相占比
  for (const L of legs) L.sweep = solveU(L, 0, 0).s - solveU(L, DUTY - 1e-9, 0).s;
  gaitSweep = legs.reduce((a, L) => a + L.sweep, 0) / legs.length;
  gaitStride = gaitSweep / DUTY;
  deltas.set(jAll, (t) => ({ dy: bodyY(t) }));
  for (const L of legs) {
    deltas.set(L.up, (t) => ({ axis, angle: solve(L, t).d1 }));
    deltas.set(L.lo, (t) => { const r = solve(L, t); return { axis, angle: r.d2 - r.d1 }; });
    deltas.set(L.an, (t) => { const r = solve(L, t); return { axis, angle: -r.d2 - DROOP * DEG * Math.sin(Math.PI * r.sw) }; });
  }
  const jNod = byName('Head');
  if (jNod >= 0) deltas.set(jNod, (t) => ({ axis, angle: NOD * DEG * Math.sin((4 * Math.PI * t) / PERIOD + 0.6) }));
  const tail = chainOf(jTailNode);
  tail.forEach((j, k) => deltas.set(j, (t) => ({ axis: [0, 1, 0], angle: SWAY * DEG * Math.sin((2 * Math.PI * t) / PERIOD - k * 0.7) * (0.5 + (0.5 * k) / Math.max(1, tail.length - 1)) })));
  console.log(`合成步态 walk：${legs.length} 条腿，支撑相占 ${DUTY}，参考腿长 ${Lref.toFixed(3)}；` + legs.map((L) => `相位 ${L.ph}：上腿 ${L.L1.toFixed(3)} 下腿 ${L.L2.toFixed(3)}`).join('；'));
}

// —— 蒙皮 ——
const skin = json.skins[0], joints = skin.joints, ibm = accessor(skin.inverseBindMatrices);
const prims = json.meshes.flatMap((m) => m.primitives.map((p) => ({ name: m.name, mat: json.materials[p.material], pos: accessor(p.attributes.POSITION), nrm: accessor(p.attributes.NORMAL), uv: accessor(p.attributes.TEXCOORD_0), col: p.attributes.COLOR_0 !== undefined ? accessor(p.attributes.COLOR_0) : null, jn: accessor(p.attributes.JOINTS_0), wt: accessor(p.attributes.WEIGHTS_0), idx: accessor(p.indices) })));
const nv = prims.reduce((a, p) => a + p.pos.count, 0);
// —— 尾巴 ——
// 模型原样的尾巴是竖直的（像根天线）。--tail-tilt 把它整体往后压若干度：尾巴根部的关节（Tail）不动，
// 每个顶点按自己受尾巴影响的权重转一部分角度（和蒙皮一个道理，根部是弯过去的）。
// --tail-chain：尾巴不止一根关节时，把根部关节连同它下面的关节都算作尾巴（压尾巴、量体长时都算上）。
const TAIL_TILT = +opt('tail-tilt', 0), TAIL_OUT = TAIL_TILT > 0 || flag('tail-chain');
const tailNodes = new Set(chainOf(jTailNode).filter((n) => flag('tail-chain') || n === jTailNode));
const tailJ = new Set(joints.map((j, k) => (tailNodes.has(j) ? k : -1)).filter((k) => k >= 0));   // 蒙皮关节里尾巴那几根的序号
const tailW = new Float64Array(nv);
{
  let v0 = 0;
  for (const p of prims) {
    for (let v = 0; v < p.pos.count; v++) { let w = 0; for (let k = 0; k < 4; k++) if (tailJ.has(p.jn.data[v * 4 + k])) w += p.wt.data[v * 4 + k]; tailW[v0 + v] = w; }
    v0 += p.pos.count;
  }
}
function skinAt(t) {
  const { world } = poseAt(t), jm = joints.map((j, k) => mul(world[j], ibm.data.subarray(k * 16, k * 16 + 16)));
  const P = new Float64Array(nv * 3), Nn = new Float64Array(nv * 3);
  let v0 = 0;
  for (const p of prims) {
    for (let v = 0; v < p.pos.count; v++) {
      const a = [p.pos.data[v * 3], p.pos.data[v * 3 + 1], p.pos.data[v * 3 + 2]], n = [p.nrm.data[v * 3], p.nrm.data[v * 3 + 1], p.nrm.data[v * 3 + 2]];
      const o = [0, 0, 0], on = [0, 0, 0];
      for (let k = 0; k < 4; k++) {
        const w = p.wt.data[v * 4 + k];
        if (!w) continue;
        const m = jm[p.jn.data[v * 4 + k]], q = xf(m, a), d = xd(m, n);
        for (let c = 0; c < 3; c++) { o[c] += q[c] * w; on[c] += d[c] * w; }
      }
      const l = Math.hypot(...on) || 1, g = (v0 + v) * 3;
      P[g] = o[0]; P[g + 1] = o[1]; P[g + 2] = o[2]; Nn[g] = on[0] / l; Nn[g + 1] = on[1] / l; Nn[g + 2] = on[2] / l;
    }
    v0 += p.pos.count;
  }
  return { P, N: Nn, world };
}
const frames = [];
for (let f = 0; f < K; f++) frames.push(skinAt((f / K) * duration));

// —— 朝向与尺寸 ——
// 头和尾巴的关节决定朝向：身体中心是 --root 那个关节，头在它前面、尾巴在它后面
const jp = (f, j) => xf(frames[f].world[j], [0, 0, 0]);
let fx = 0, fz = 0;
for (let f = 0; f < K; f++) { const h = jp(f, jHead), t = jp(f, jTail); fx += h[0] - t[0]; fz += h[2] - t[2]; }
{ const l = Math.hypot(fx, fz) || 1; fx /= l; fz /= l; }
// 脚尖关节：默认名字以 _end 结尾的四个（Quaternius 的 Leg.L_end 之类），别的模型用 --feet 给正则。
// 脚尖不一定在蒙皮关节里（有的模型它只是个末梢节点），所以在全部节点里找。
const feet = nodes.map((_, i) => i).filter((i) => new RegExp(opt('feet', 'Leg\\.[LR]_end$')).test(nodes[i].name));
// 模型坐标 → 场景坐标：前 → −x，左 → +z（左手边朝镜头），y 不变
const toWorld = (p, o, s) => [-(fx * (p[0] - o[0]) + fz * (p[2] - o[2])) * s, (p[1] - o[1]) * s, (fz * (p[0] - o[0]) - fx * (p[2] - o[2])) * s];
const all0 = jp(0, jAll);
// 尾巴往后压：绕尾巴根部、绕 z 轴转（场景里 +x 是身后，顺时针转）。这里都在未缩放的坐标里做，角度和缩放无关
const tailBase = frames.map((_, f) => toWorld(jp(f, jTailNode), all0, 1));
const tiltTail = (f, v, p) => {
  const w = tailW[v];
  if (!TAIL_TILT || !w) return p;
  const th = (-TAIL_TILT * w * Math.PI) / 180, c = Math.cos(th), s = Math.sin(th), b = tailBase[f], dx = p[0] - b[0], dy = p[1] - b[1];
  return [b[0] + c * dx - s * dy, b[1] + s * dx + c * dy, p[2]];
};
let fmin = 1e9, fmax = -1e9, ymin = 1e9, ymax = -1e9, zmin = 1e9, zmax = -1e9;
for (let f = 0; f < K; f++) for (let v = 0; v < nv; v++) {
  const p = tiltTail(f, v, toWorld(frames[f].P.subarray(v * 3, v * 3 + 3), all0, 1));
  // 量体长（定缩放）时不算尾巴（压过之后尾巴尖会伸到屁股后面；--tail-chain 时尾巴原样也不算），免得身子被挤小
  if (!(TAIL_OUT && tailW[v] > 0.5)) { fmin = Math.min(fmin, p[0]); fmax = Math.max(fmax, p[0]); }
  ymin = Math.min(ymin, p[1]); ymax = Math.max(ymax, p[1]); zmin = Math.min(zmin, p[2]); zmax = Math.max(zmax, p[2]);
}
const S = LEN / (fmax - fmin), ground = ymin;
const SLIM = +opt('slim', 1), ZMID = ((zmin + zmax) / 2) * S, Y0 = ground * S;
// 落到场景约定：脚底 y = 0，身体中线 z = 0（x 以 All 关节为原点）；--slim 把 z 向压扁一点（模型偏胖）
const place = (p) => [p[0], p[1] - Y0, (p[2] - ZMID) * SLIM];
const placeN = (n) => { const x = n[0], y = n[1], z = n[2] / SLIM, l = Math.hypot(x, y, z) || 1; return [x / l, y / l, z / l]; };
console.log(`模型尺寸（原始单位）：长 ${(fmax - fmin).toFixed(3)}  高 ${(ymax - ymin).toFixed(3)}  宽 ${(zmax - zmin).toFixed(3)}  → 缩放 ${S.toFixed(3)}，脚底 y = ${ground.toFixed(3)}`);
console.log(`朝向（模型 xz 平面里的前进方向）：(${fx.toFixed(3)}, ${fz.toFixed(3)})`);

// —— 步幅 ——
let speed = 0, stride = 0;
// 这类低面数骨架的腿是「绕髋关节摆的摆锤」：脚在半个周期里相对身体向后扫（支撑相），另半个周期向前收（摆动相）。
// 身体速度取「脚向后扫的平均速度」：支撑相里脚相对身体向后的距离 ÷ 这段时长；一个周期走过的距离 = 速度 × 周期。
// 合成步态时：步幅是摆出来的，直接用「支撑相里脚踝实际向后扫的距离 ÷ 支撑相占比」（见上面），不用这个估算。
if (gaitStride !== null) { stride = gaitStride * S; speed = stride / duration; console.log(`  合成步态：支撑相里脚踝向后扫 ${(gaitSweep * S).toFixed(3)} 米，一个周期 ${stride.toFixed(3)} 米 → ${speed.toFixed(3)} m/s`); }
else {
  const footTrack = feet.map((j) => { const tr = []; for (let f = 0; f < K; f++) { const p = toWorld(jp(f, j), all0, S); tr.push([p[0], p[1] - ground * S]); } return tr; });
  const sweeps = footTrack.map((tr) => {
    let back = 0, time = 0;
    for (let f = 0; f < K; f++) { const a = tr[f], b = tr[(f + 1) % K], dx = b[0] - a[0]; if (dx > 0) { back += dx; time += 1; } }
    return { back, time, speed: back / ((time / K) * duration) };
  });
  sweeps.forEach((s, i) => console.log(`  ${nodes[feet[i]].name}：向后扫 ${s.back.toFixed(3)} 米 / ${((s.time / K) * duration).toFixed(2)} 秒  → ${s.speed.toFixed(3)} m/s`));
  speed = sweeps.reduce((a, s) => a + s.speed, 0) / sweeps.length; stride = speed * duration;
}

// —— 表面采样 ——
const tris = [];
let vo = 0;
for (const p of prims) {
  for (let t = 0; t < p.idx.count; t += 3) tris.push([vo + p.idx.data[t], vo + p.idx.data[t + 1], vo + p.idx.data[t + 2], vo]);
  vo += p.pos.count;
}
const wpos = (f, v) => { const p = tiltTail(f, v, toWorld(frames[f].P.subarray(v * 3, v * 3 + 3), all0, 1)); return [p[0] * S, p[1] * S, p[2] * S]; };
const area = tris.map(([a, b, c]) => { const A = place(wpos(0, a)), B = place(wpos(0, b)), C = place(wpos(0, c)), u = [B[0] - A[0], B[1] - A[1], B[2] - A[2]], v = [C[0] - A[0], C[1] - A[1], C[2] - A[2]]; return 0.5 * Math.hypot(u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]); });
const total = area.reduce((a, b) => a + b, 0);
// 颜色：有色卡贴图就按 UV 取色（最近邻）；没有贴图的模型按图元的材质底色取
let atlas = null;
if (json.images && json.images.length && json.images[0].mimeType === 'image/png') { const bv = json.bufferViews[json.images[0].bufferView]; atlas = decodePNG(buf.subarray(binStart + (bv.byteOffset || 0), binStart + (bv.byteOffset || 0) + bv.byteLength)); }
const matColor = prims.map((p) => (p.mat?.pbrMetallicRoughness?.baseColorFactor || [1, 1, 1, 1]).slice(0, 3));
const primOf = (v) => { let vo = 0; for (let i = 0; i < prims.length; i++) { if (v - vo < prims[i].pos.count) return i; vo += prims[i].pos.count; } return 0; };
const uvOf = (t, v) => { let vo = 0; for (const p of prims) { if (v - vo < p.pos.count) return [p.uv.data[(v - vo) * 2], p.uv.data[(v - vo) * 2 + 1]]; vo += p.pos.count; } return [0, 0]; };
const colorAt = (uv, v) => {
  if (!atlas) return matColor[primOf(v)];
  const x = Math.min(atlas.width - 1, Math.max(0, Math.floor(uv[0] * atlas.width))), y = Math.min(atlas.height - 1, Math.max(0, Math.floor(uv[1] * atlas.height))), o = (y * atlas.width + x) * atlas.channels;
  return [atlas.data[o] / 255, atlas.data[o + 1] / 255, atlas.data[o + 2] / 255];
};

const spacing = Math.sqrt(total / N);
const rndOf = (seed0) => { let seed = seed0; return () => { seed |= 0; seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; };
// 按面积加权取 count 个点（三角形内用 R2 低差异序列）；每个三角形「取整 + 随机补一个」，总数只会贴着 count 上下浮动几个
function makeSamples(count, seed0) {
  const rnd = rndOf(seed0), samples = [];
  for (let t = 0; t < tris.length; t++) {
    const want = (count * area[t]) / total, c = Math.floor(want) + (rnd() < want - Math.floor(want) ? 1 : 0);
    const o1 = rnd(), o2 = rnd();
    for (let k = 0; k < c; k++) {
      let u = (o1 + k * 0.7548776662466927) % 1, w = (o2 + k * 0.5698402909980532) % 1;
      if (u + w > 1) { u = 1 - u; w = 1 - w; }
      samples.push([t, 1 - u - w, u, w]);
    }
  }
  return samples;
}
// 每个采样点在 K 帧里的位置、各帧平均的法线（转到场景坐标并归一化）、色卡颜色
function bake(samples) {
  const m = samples.length, pos = new Float32Array(K * m * 3), nrm = new Float32Array(m * 3), rgb = new Float32Array(m * 3);
  samples.forEach(([t, q, u, w], n) => {
    const [a, b, c] = tris[t];
    for (let f = 0; f < K; f++) {
      const A = place(wpos(f, a)), B = place(wpos(f, b)), C = place(wpos(f, c)), o = (f * m + n) * 3;
      for (let k = 0; k < 3; k++) { pos[o + k] = q * A[k] + u * B[k] + w * C[k]; nrm[n * 3 + k] += q * frames[f].N[a * 3 + k] + u * frames[f].N[b * 3 + k] + w * frames[f].N[c * 3 + k]; }
    }
    const uvA = uvOf(t, a), uvB = uvOf(t, b), uvC = uvOf(t, c);
    rgb.set(colorAt([q * uvA[0] + u * uvB[0] + w * uvC[0], q * uvA[1] + u * uvB[1] + w * uvC[1]], a), n * 3);
    const x = nrm[n * 3], y = nrm[n * 3 + 1], z = nrm[n * 3 + 2], tw = q * tailW[a] + u * tailW[b] + w * tailW[c];
    let nn = [-(fx * x + fz * z), y, fz * x - fx * z];
    if (TAIL_TILT && tw) { const th = (-TAIL_TILT * tw * Math.PI) / 180, c = Math.cos(th), s = Math.sin(th); nn = [c * nn[0] - s * nn[1], s * nn[0] + c * nn[1], nn[2]]; }   // 尾巴上的毛：法线跟着转
    nrm.set(placeN(nn), n * 3);
  });
  return { m, pos, nrm, rgb };
}
const samples = makeSamples(N, 20261211), { m: M, pos, nrm, rgb } = bake(samples);
// 颜色只取贴图或材质底色（模型自带的顶点色在 Quaternius 那只里全是白的，不作数）
const key = (r, g, b) => [r, g, b].map((v) => Math.round(v * 255)).join(',');
const hist = new Map();
for (let n = 0; n < M; n++) { const k = key(rgb[n * 3], rgb[n * 3 + 1], rgb[n * 3 + 2]); hist.set(k, (hist.get(k) || 0) + 1); }
console.log(`三角形 ${tris.length} 个，总面积 ${total.toFixed(4)} m²；采样 ${M} 个，间距 ${(spacing * 100).toFixed(2)} 厘米`);
console.log('颜色分布：' + [...hist.entries()].sort((a, b) => b[1] - a[1]).map(([k, n]) => `rgb(${k})×${n}`).join('  '));
if (process.env.TRACK) for (const [k] of hist) {
  const lo = [1e9, 1e9, 1e9], hi = [-1e9, -1e9, -1e9];
  for (let n = 0; n < M; n++) if (key(rgb[n * 3], rgb[n * 3 + 1], rgb[n * 3 + 2]) === k) for (let c = 0; c < 3; c++) { const v = pos[n * 3 + c]; lo[c] = Math.min(lo[c], v); hi[c] = Math.max(hi[c], v); }
  console.log(`  rgb(${k})：x ${lo[0].toFixed(3)}..${hi[0].toFixed(3)}  y ${lo[1].toFixed(3)}..${hi[1].toFixed(3)}  z ${lo[2].toFixed(3)}..${hi[2].toFixed(3)}`);
}
// 每个三角形的颜色（色卡里 UV 重心处的颜色）、重心（各帧）、法线（第 0 帧顶点法线的平均）
const triColor = (t) => { const [a, b, c] = tris[t], uvA = uvOf(t, a), uvB = uvOf(t, b), uvC = uvOf(t, c); return colorAt([(uvA[0] + uvB[0] + uvC[0]) / 3, (uvA[1] + uvB[1] + uvC[1]) / 3], a); };
const triCentroid = (f, t) => { const [a, b, c] = tris[t], A = place(wpos(f, a)), B = place(wpos(f, b)), C = place(wpos(f, c)); return [0, 1, 2].map((k) => (A[k] + B[k] + C[k]) / 3); };
const triNormal = (t) => { const [a, b, c] = tris[t], m = [0, 1, 2].map((i) => (frames[0].N[a * 3 + i] + frames[0].N[b * 3 + i] + frames[0].N[c * 3 + i]) / 3); return placeN([-(fx * m[0] + fz * m[2]), m[1], fz * m[0] - fx * m[2]]); };
const mainKey = [...hist.entries()].sort((a, b) => b[1] - a[1])[0][0];
if (process.env.TRACK) for (const [k] of hist) if (k !== mainKey) {
  console.log(`  —— rgb(${k}) 的三角形（第 0 帧：重心 x,y,z / 面积 cm² / 法线）——`);
  tris.forEach((_, t) => { const col = triColor(t); if (key(col[0], col[1], col[2]) === k) console.log(`    (${triCentroid(0, t).map((v) => v.toFixed(3)).join(', ')})  ${(area[t] * 1e4).toFixed(1)} cm²  n=(${triNormal(t).map((v) => v.toFixed(2)).join(', ')})`); });
}

// —— 眼睛 ——
// 眼睛是头两侧各一颗深色的小凸起：色卡里除毛色外最暗的那个颜色，而且只出现在头上。找出这些三角形，按 z 分成左右两团，
// 每团取「朝外的那几面」的重心当眼睛的位置（每帧各算一次）和朝外的法线，场景里在那个位置点一颗绿色的泼溅。
const headX = fmin * S + 0.35 * LEN, lum = (c) => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
const cand = new Map();
tris.forEach((_, t) => { const col = triColor(t), k = key(col[0], col[1], col[2]); if (k !== mainKey && wpos(0, tris[t][0])[0] <= headX) cand.set(k, { col, area: (cand.get(k)?.area || 0) + area[t] }); });
const eyeKey = [...cand.entries()].sort((a, b) => lum(a[1].col) - lum(b[1].col))[0]?.[0];
const eyes = [];
if (eyeKey) {
  const eyeTris = [];
  tris.forEach((_, t) => { const col = triColor(t); if (key(col[0], col[1], col[2]) === eyeKey && wpos(0, tris[t][0])[0] <= headX) eyeTris.push(t); });
  // 左右两团：两只眼分居头的中线两侧，中线取所有眼睛三角形重心的平均，按 z 一分为二
  // （不按共顶点分连通块：这只模型的眼睛是很多互不相连的小三角形拼的，按顶点分会碎成几十团）
  const all = eyeTris.map((t) => ({ t, c: triCentroid(0, t) }));
  const areaAll = all.reduce((a, e) => a + area[e.t], 0), zc = all.reduce((a, e) => a + e.c[2] * area[e.t], 0) / areaAll;
  const comps = [all.filter((e) => e.c[2] >= zc), all.filter((e) => e.c[2] < zc)].filter((g) => g.length).map((g) => ({ ts: g.map((e) => e.t), area: g.reduce((a, e) => a + area[e.t], 0), c: [0, 0, 0] }));
  for (const g of comps) for (const t of g.ts) { const c = triCentroid(0, t); for (let k = 0; k < 3; k++) g.c[k] += (area[t] * c[k]) / g.area; }
  const mid = comps.length === 2 ? [0, 1, 2].map((k) => (comps[0].c[k] + comps[1].c[k]) / 2) : comps[0].c;
  for (const g of comps) {
    let ox = comps.length === 2 ? g.c[0] - mid[0] : 0, oz = comps.length === 2 ? g.c[2] - mid[2] : g.c[2] >= 0 ? 1 : -1;
    const l = Math.hypot(ox, oz) || 1; ox /= l; oz /= l;
    const patch = g.ts.filter((t) => { const n = triNormal(t); return n[0] * ox + n[2] * oz > 0.5; }), pa = patch.reduce((a, t) => a + area[t], 0);
    if (!patch.length) continue;
    const nrm = [0, 0, 0], pos = [];
    for (const t of patch) { const n = triNormal(t); for (let k = 0; k < 3; k++) nrm[k] += (area[t] * n[k]) / pa; }
    for (let f = 0; f < K; f++) { const p = [0, 0, 0]; for (const t of patch) { const c = triCentroid(f, t); for (let k = 0; k < 3; k++) p[k] += (area[t] * c[k]) / pa; } pos.push(...p); }
    eyes.push({ side: oz >= 0 ? 1 : -1, pos, nrm });
  }
  eyes.sort((a, b) => b.side - a.side);       // [左眼（+z，朝默认机位）, 右眼]
  console.log(`眼睛：色卡 rgb(${eyeKey})，${eyeTris.length} 个三角形分成 ${comps.length} 团 → ` + eyes.map((e) => `${e.side > 0 ? '左' : '右'}眼 (${e.pos.slice(0, 3).map((v) => v.toFixed(3)).join(', ')}) 法线 (${e.nrm.map((v) => v.toFixed(2)).join(', ')})`).join('；'));
} else console.log('没有找到眼睛（头上没有深色三角形）');
// --eye-lateral：把眼睛挪到头的侧面。眼睛长在脸正面的模型，从侧面看会被脸颊挡住；
// 这里按眼睛的 x、y 找头表面在这一侧最靠外的 z，把眼睛放到那里，法线改成正侧面朝外（场景里再沿法线往外挪 4 厘米）。
if (flag('eye-lateral')) for (const e of eyes) {
  const R = +opt('eye-radius', 0.03), BACK = +opt('eye-back', 0), o = e.pos.slice(0, 3);
  if (BACK) { for (let f = 0; f < K; f++) e.pos[f * 3] += BACK; o[0] += BACK; }      // 往后挪一点：不然从斜后方看，眼睛会探出脸的轮廓
  let zmax = -1e9;
  for (let v = 0; v < nv; v++) { const p = place(wpos(0, v)); if (Math.hypot(p[0] - o[0], p[1] - o[1]) <= R) zmax = Math.max(zmax, e.side * p[2]); }
  if (zmax > -1e8) { for (let f = 0; f < K; f++) e.pos[f * 3 + 2] = e.side * zmax; e.nrm = [0, 0, e.side]; console.log(`  眼睛挪到侧面：x ${(o[0] - BACK).toFixed(3)} → ${o[0].toFixed(3)}，z ${o[2].toFixed(3)} → ${(e.side * zmax).toFixed(3)}（头表面在眼睛周围 ${R * 100} 厘米内最靠外的 z）`); }
  else console.log(`  眼睛周围 ${R * 100} 厘米内没有头的顶点，没挪`);
}
const E = eyes.length, eyePos = new Float32Array(K * E * 3), eyeN8 = new Int8Array(K * E * 3);
eyes.forEach((e, i) => { eyePos.set(e.pos, i * K * 3); for (let f = 0; f < K; f++) for (let k = 0; k < 3; k++) eyeN8[(i * K + f) * 3 + k] = Math.round(e.nrm[k] * 127); });

// —— 输出 ——
const b64 = (arr) => Buffer.from(arr.buffer, arr.byteOffset, arr.byteLength).toString('base64');
const n8 = new Int8Array(M * 3), c8 = new Uint8Array(M * 3);
for (let i = 0; i < M * 3; i++) { n8[i] = Math.round(nrm[i] * 127); c8[i] = Math.round(rgb[i] * 255); }
const CREDIT = opt('credit', '');      // 写进生成文件头部注释里的署名（作者 / 来源 / 许可）
const js = `// 由 tools/glb-to-frames.mjs 生成，别手改。来源：${src.split('/').pop()}（${clip ? '片段 ' + clip.name : '合成步态 ' + GAIT}）
${CREDIT ? '// ' + CREDIT + '\n' : ''}// ${K} 帧 × ${M} 个泼溅；坐标已是场景约定：头朝 −x、y 向上、脚底 y = 0、身体中线 z = 0（米）。
// pos[f * splats * 3 + n * 3 + k]：第 f 帧第 n 个泼溅的坐标；nrm：各帧平均的法线（×127）；rgb：模型色卡里的颜色（0–255）
// eyePos[e * frames * 3 + f * 3 + k]：第 e 只眼（0 = 左眼 +z，1 = 右眼 −z）第 f 帧的位置；eyeNrm：朝外的法线（×127）
export const CATM = {
  frames: ${K}, splats: ${M}, duration: ${duration}, stride: ${stride.toFixed(4)}, speed: ${speed.toFixed(4)}, eyes: ${E},
  length: ${LEN}, height: ${((ymax - ymin) * S).toFixed(4)}, width: ${((zmax - zmin) * S * SLIM).toFixed(4)}, spacing: ${spacing.toFixed(5)},
  pos: '${b64(pos)}',
  nrm: '${b64(n8)}',
  rgb: '${b64(c8)}',
  eyePos: '${b64(eyePos)}',
  eyeNrm: '${b64(eyeN8)}',
};
`;
fs.writeFileSync(out, js);
console.log(`写出 ${out}（${(js.length / 1024).toFixed(0)} KB）  周期 ${duration.toFixed(3)} 秒，步幅 ${stride.toFixed(3)} 米 → 不打滑的速度 ${speed.toFixed(2)} m/s`);

// —— 预览：几行视角 × 几帧，栅格化成点阵图（颜色用模型色卡），只画朝镜头的一面 ——
//   --views "偏航,俯仰;…"（度；0,0 = 正侧面，90,0 = 正前面，0,90 = 俯视）  --preview-splats 预览用的采样数  --preview-frames 每行几帧  --preview-cell 一格多少米
{
  const P = +opt('preview-splats', N * 6), cell = +opt('preview-cell', 0.005), Sx = 3, F = Math.min(K, +opt('preview-frames', 4)), step = Math.max(1, Math.round(K / F));
  const views = opt('views', '0,0;45,12;90,0;0,90').split(';').map((s) => s.split(',').map((v) => (+v * Math.PI) / 180));
  const pv = bake(makeSamples(P, 7));
  const basis = views.map(([yaw, pitch]) => {
    const d = [-Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), Math.cos(yaw) * Math.cos(pitch)];      // 模型 → 镜头
    const r = [Math.cos(yaw), 0, Math.sin(yaw)];                                                        // 画面向右
    const up = [Math.sin(yaw) * Math.sin(pitch), Math.cos(pitch), -Math.cos(yaw) * Math.sin(pitch)];   // 画面向上
    return { d, r, up, dot: (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2] };
  });
  let lo = [1e9, 1e9], hi = [-1e9, -1e9];
  for (const b of basis) for (let f = 0; f < K; f++) for (let n = 0; n < pv.m; n++) {
    const o = (f * pv.m + n) * 3, p = [pv.pos[o], pv.pos[o + 1], pv.pos[o + 2]], sx = b.dot(p, b.r), sy = b.dot(p, b.up);
    lo[0] = Math.min(lo[0], sx); hi[0] = Math.max(hi[0], sx); lo[1] = Math.min(lo[1], sy); hi[1] = Math.max(hi[1], sy);
  }
  const cols = Math.ceil((hi[0] - lo[0]) / cell) + 6, rows = Math.ceil((hi[1] - lo[1]) / cell) + 6, W = cols * Sx * F, H = rows * Sx * views.length;
  const img = new Uint8Array(W * H * 3);
  for (let i = 0; i < W * H; i++) { img[i * 3] = 205; img[i * 3 + 1] = 210; img[i * 3 + 2] = 220; }
  views.forEach(([yaw, pitch], vi) => {
    const b = basis[vi], pts = [];
    for (let fi = 0; fi < F; fi++) {
      const f = (fi * step) % K;
      for (let n = 0; n < pv.m; n++) {
        const nv = [pv.nrm[n * 3], pv.nrm[n * 3 + 1], pv.nrm[n * 3 + 2]];
        if (b.dot(nv, b.d) < 0.2) continue;
        const o = (f * pv.m + n) * 3, p = [pv.pos[o], pv.pos[o + 1], pv.pos[o + 2]];
        pts.push([b.dot(p, b.d), Math.round((b.dot(p, b.r) - lo[0]) / cell) + 3, Math.round((hi[1] - b.dot(p, b.up)) / cell) + 3, n, fi]);
      }
    }
    pts.sort((a, c) => a[0] - c[0]);
    for (const [, cx, cy, n, fi] of pts) for (let y = 0; y < Sx; y++) for (let x = 0; x < Sx; x++) {
      const X = (fi * cols + cx) * Sx + x, Y = (vi * rows + cy) * Sx + y, p = (Y * W + X) * 3;
      if (X < 0 || X >= W || Y < 0 || Y >= H) continue;
      img[p] = Math.round(pv.rgb[n * 3] * 255); img[p + 1] = Math.round(pv.rgb[n * 3 + 1] * 255); img[p + 2] = Math.round(pv.rgb[n * 3 + 2] * 255);
    }
    // 眼睛的位置：画成绿色小方块，方便核对是不是落在眼窝上
    for (let fi = 0; fi < F; fi++) for (let e = 0; e < E; e++) {
      const f = (fi * step) % K, o = (e * K + f) * 3, p = [eyePos[o], eyePos[o + 1], eyePos[o + 2]];
      if (b.dot([eyeN8[o] / 127, eyeN8[o + 1] / 127, eyeN8[o + 2] / 127], b.d) < 0.2) continue;
      const cx = Math.round((b.dot(p, b.r) - lo[0]) / cell) + 3, cy = Math.round((hi[1] - b.dot(p, b.up)) / cell) + 3;
      for (let y = -Sx; y < Sx * 2; y++) for (let x = -Sx; x < Sx * 2; x++) { const X = (fi * cols + cx) * Sx + x, Y = (vi * rows + cy) * Sx + y, q = (Y * W + X) * 3; if (X < 0 || X >= W || Y < 0 || Y >= H) continue; img[q] = 8; img[q + 1] = 211; img[q + 2] = 78; }
    }
    if (Math.abs(pitch) < 0.8) { const gy = Math.round((hi[1] - 0) / cell) + 3; for (let x = 0; x < W; x++) { const p = ((vi * rows + gy) * Sx * W + x) * 3; img[p] = 150; img[p + 1] = 155; img[p + 2] = 168; } }
  });
  const preview = out.replace(/\.js$/, '.preview.png');
  fs.writeFileSync(preview, encodePNG(W, H, img));
  console.log(`预览 ${preview}（${W}×${H}）：${views.length} 行视角 × ${F} 帧，每帧 ${cols}×${rows} 格`);
}
