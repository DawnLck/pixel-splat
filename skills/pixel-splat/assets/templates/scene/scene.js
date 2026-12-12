// 示例场景：礁石灯塔（黄昏）。照着这个文件改，就能做出自己的场景。
//
// 场景要交给外壳（splatkit-harness.js）的就三样东西：
//   palette  成片的调色板（hex）。画面每个像素都会被量化到这张表上，颜料也尽量从表里取。
//   camera   机位：pos 相机位置、target 注视点、fov 视野（度）、swing 自动摇摆幅度（0 = 不动）。
//   build    生成场景，返回 { solid, glow, light, update }：
//     solid   不透明泼溅集合（SplatSet）的数组：面，靠深度测试
//     glow    发光泼溅集合的数组：加法混合的光晕 / 火花，不写深度，默认正对相机
//     light   { lights: [{ p, color, radius }], ambient, wrap, sky }，外壳用它给所有集合烘焙光照
//     update(t, dt) 每帧调用；改过 CPU 端位置后要调 set.sync()，外壳负责上传
//   build 的入参：{ detail 密度倍率, capture 是否抓帧模式, THREE, view 视口信息 }
//     view.density(p, perPx, n) → 要让屏幕上每个像素落 perPx 个泼溅，这个点需要多少密度（每世界单位²）
//     view.perPx(p, density, n) → 反过来：按这个密度铺，这里每像素会落几个泼溅
//
// 这个例子想演示的三件事（也就是「不像白模」的三件事，详见 references/look.md）：
//   1. 密度按视距分配：density 一律写成 (p, n) => view.density(p, perPx, n)，
//      近处自然密、远处自然疏，屏幕上每个像素都落 1–2 个泼溅——画面是「一个像素一个颜色」，而不是大圆点。
//   2. 三个尺度的形体都要有：大轮廓（岛、塔、海）· 中等部件（栏杆、窗、门、烟囱、栈桥）· 像素级细节（砖缝、瓦垄、草丛、浪花）。
//   3. 颜色在像素尺度上有变化：每个颜色函数最后都过一遍 tinted()，让相邻像素差一点点，量化后就是手绘像素画那种细碎的明暗。
import { SplatSet } from 'splatkit/splatkit-core.js';
import { ellipsoid, box, disc, heightfield, tube, sheet, spacingRadius, norm, cross3, sub3 } from 'splatkit/splatkit-shape.js';
import { mulberry32, fbm, ridged, vnoise, smoothstep, clamp, lerp } from 'splatkit/splatkit-noise.js';
import { pigments, mix3, ramp, scale3 } from 'splatkit/splatkit-palette.js';

// ———————————————————————————— 调色板 ————————————————————————————
// 34 色：夜空与海（冷）、岩石（紫灰）、中性灰、灯火（暖）、红带、草。真正的顺序由 makePalette 按亮度重排——
// 只要求「最暗的一档当背景、最亮的一档当高光」。换成自己的画面时用 scripts/palette-from-image.mjs 从参考图抽。
// 中性灰那一档是补的：没有它，白墙 / 白塔身被暖光和冷光一夹，量化后会落到橄榄色和褐色上（色相被最近的表项带跑）。
const PALETTE = [
  0x04060e, 0x091022, 0x0f1b38, 0x152a52, 0x1c3d6c, 0x255685, 0x2f739b, 0x4591ad, 0x6bb0bd, 0x9fd0cf,   // 夜空 / 海
  0x1b1a2b, 0x2c2740, 0x43395a, 0x5f4d6c, 0x7f6477, 0x9d7f85,                                          // 岩石
  0x4a4a55, 0x7c7c85, 0xb4b2b0, 0xd9d6d0,                                                                // 中性灰
  0x3a2a26, 0x5c3d30, 0x855338, 0xb06f42, 0xd6944e, 0xefc06a, 0xfbe09a, 0xfff6dc,                      // 暖褐 → 灯光
  0xb5322c, 0xde4f3a,                                                                                  // 塔身红带
  0x1f2b22, 0x33452c, 0x506236, 0x748348,                                                              // 草
];
const PIG = pigments({
  night: 0x04060e, sea: 0x0f1b38, deep: 0x152a52, horizon: 0x1c3d6c, dusk: 0x255685, sky: 0x4591ad, mist: 0x9fd0cf,
  rock0: 0x1b1a2b, rock1: 0x2c2740, rock2: 0x43395a, rock3: 0x5f4d6c, rock4: 0x7f6477, rock5: 0x9d7f85,
  gray0: 0x4a4a55, gray1: 0x7c7c85, gray2: 0xb4b2b0, gray3: 0xd9d6d0,
  wood0: 0x3a2a26, wood1: 0x5c3d30, wood2: 0x855338, sand: 0xb06f42,
  lamp: 0xefc06a, lampHi: 0xfbe09a, white: 0xfff6dc,
  red: 0xb5322c, redHi: 0xde4f3a,
  grass0: 0x1f2b22, grass1: 0x33452c, grass2: 0x506236, grass3: 0x748348,
});

export default {
  name: '礁石灯塔',
  palette: PALETTE,
  background: 0x0f1b38,        // 兜底背景色（开了 sky 之后只看得到地平线以下的一小条）
  // 机位：站在岛外斜上方看灯塔。swing = 1 是默认的慢摇摆；想固定机位就写 0
  camera: { pos: [13, 6.4, 17], target: [0.4, 4.3, 0], fov: 36, swing: 1 },
  far: 900,                    // 远处的云、月亮、星星都在 300 开外
  // 天空：按视线仰角在几档颜色之间渐变，输出交给量化器抖成像素渐变。没有它，背景是一整块纯色。
  //   zenith 天顶 · horizon 地平线 · ground 地平线以下（= 远处的海色，海面铺到哪儿都接得上）· dither 过渡带的宽度
  sky: { zenith: 0x04060e, horizon: 0x255685, ground: 0x0f1b38, horizonY: 0, sharp: 0.8, groundSharp: 9, dither: 0.03 },
  // 抖动：strength 0 = 硬边像素画不抖（想看抖动用 ?strength=0.4 对比）。gap 取调色板色差空档的中间值，
  // 由 splatkit-color.js 的 suggestGap(PALETTE) 算出：0.169–0.185 之间没有别的色对
  dither: { strength: 0, gap: 0.177, edge: 0.035, far: 0.07 },

  build({ detail, view }) {
    const rnd = mulberry32(20251210);          // 一个种子决定整幅场景：同一份代码每次生成一模一样
    const S = new SplatSet(1200000);           // 不透明、受光：海、岛、岩石、塔、屋（装不下会自动扩容，最多 3 倍）
    const FAR = new SplatSet(60000);           // 不透明、不受光：云、远岛、月亮、星星、飞鸟
    const G = new SplatSet(4096);              // 发光：灯室光晕、月晕、闪烁的星
    const motes = new SplatSet(128);           // 会动的萤火（CPU 端改位置，每帧 sync）
    const beam = new SplatSet(64);             // 会转的灯塔光束（同上）
    const BEAM_N = 48;

    // 各部分用了多少泼溅：自检报告里会打出来，方便看哪一块最费（先砍最费的那块）
    const parts = {};
    let lastCount = 0;
    const mark = (name) => { const n = S.count + FAR.count; parts[name] = n - lastCount; lastCount = n; };

    // —— 两个贯穿全场的工具 ——
    // 密度：让屏幕上每个像素落 perPx 个泼溅。cap 是上限（贴到镜头跟前时别把内存吃光），
    //   off 是画面外的点铺多少倍（默认 view.offScreen = 0.25；海面这种平铺的大面给低一点，镜头底下的海省掉一大半）。
    //   斜着看的面（地面、海面）一个像素盖住的世界面积大、密度就该低；背对镜头的面 view.density 也会自动减到 view.backFace 倍。
    const dens = (perPx, cap = 9000, off = view.offScreen) => (p, n) => view.density(p, perPx, n, off, cap) * detail;
    // 像素级颗粒：波长约等于屏幕上 1–2 个像素的噪声，把颜色上下推一点点（量化后相邻像素会落到相邻的两档颜色上）
    const tinted = (c, p, k = 0.08, f = 26) => { const g = (vnoise(p[0] * f + p[1] * 17, p[2] * f - p[1] * 13, 7) - 0.5) * k; return [clamp(c[0] + g), clamp(c[1] + g), clamp(c[2] + g)]; };
    // 砖缝 / 板缝：每 h 高一道横缝，竖缝隔一块错开半块；缝里压暗一档。cx, cz 是这面墙的中轴
    const brick = (c, dark, p, h = 0.32, len = 0.55, cx = 0, cz = 0) => {
      const row = Math.floor(p[1] / h), fy = p[1] / h - row;
      const r = Math.hypot(p[0] - cx, p[2] - cz);
      const fx = (Math.atan2(p[2] - cz, p[0] - cx) * r) / len + (row % 2) * 0.5;
      return fy < 0.14 || fx - Math.floor(fx) < 0.07 ? mix3(c, dark, 0.55) : c;
    };
    // 一块朝任意方向的小平板（窗、门、牌子）：c 中心，right / up 两个单位向量，w × h；color / emissive 可以按 (p, u, v) 给
    const plate = (c, right, up, w, h, o = {}) => {
      const nr = norm(cross3(right, up)), area = w * h;
      const n = Math.max(6, Math.round(area * Math.min(o.cap ?? 9000, view.density(c, o.perPx ?? 2, nr)) * detail));
      const rad = spacingRadius(area, n);
      sheet(n, w / h, rnd,
        (u, v) => [0, 1, 2].map((i) => c[i] + right[i] * (u - 0.5) * w + up[i] * (v - 0.5) * h), nr,
        (p, nn, u, v) => {
          const em = typeof o.emissive === 'function' ? o.emissive(p, u, v) : o.emissive;
          S.put(p, nn, typeof o.color === 'function' ? o.color(p, u, v) : o.color || PIG.gray1, rad, em ? { emissive: em } : undefined);
        }, true);
    };
    // 带窗框和窗棂的窗：框和棂压暗，玻璃自发光
    const win = (c, right, up, w, h) => {
      const frame = (u, v) => Math.abs(u - 0.5) > 0.36 || Math.abs(v - 0.5) > 0.36 || Math.abs(u - 0.5) < 0.06;
      plate(c, right, up, w, h, { color: (p, u, v) => (frame(u, v) ? PIG.wood0 : PIG.wood1), emissive: (p, u, v) => (frame(u, v) ? null : scale3(PIG.lamp, 0.8)) });
    };
    // 相机坐标系 → 世界坐标：方位角 az（度，负 = 画面左边）、仰角 el（度，相对水平面）、距离 D
    const fwd3 = norm(sub3(view.target, view.pos)), right3 = norm(cross3(fwd3, [0, 1, 0])), up3 = cross3(right3, fwd3);
    const skyAt = (az, el, D) => {
      const a = (az * Math.PI) / 180, e = (el * Math.PI) / 180;
      const hx = fwd3[0] * Math.cos(a) + right3[0] * Math.sin(a), hz = fwd3[2] * Math.cos(a) + right3[2] * Math.sin(a), hl = Math.hypot(hx, hz) || 1;
      return [view.pos[0] + (hx / hl) * Math.cos(e) * D, view.pos[1] + Math.sin(e) * D, view.pos[2] + (hz / hl) * Math.cos(e) * D];
    };
    const segDist = (x, z, ax, az, bx, bz) => {
      const dx = bx - ax, dz = bz - az, t = clamp(((x - ax) * dx + (z - az) * dz) / (dx * dx + dz * dz));
      return Math.hypot(x - ax - dx * t, z - az - dz * t);
    };

    // —— 岛 ——  高度场 + 遮罩：edge(x, z) > 0 的地方才在岛上
    const R0 = 10, SEA = -1.45;
    const edge = (x, z) => 1 - Math.hypot(x, z) / R0 + (fbm(x * 0.35 + 7.1, z * 0.35 - 3.3, 3, 5) - 0.5) * 0.4;
    const groundH = (x, z) => {
      const e = edge(x, z);
      const plateau = 0.9 * smoothstep(0, 0.4, e);
      const bump = (fbm(x * 0.45, z * 0.45, 4, 11) - 0.5) * 0.7 * smoothstep(0.05, 0.5, e);
      return -1.4 + plateau + bump;
    };
    const HX = 3.6, HZ = 1.6;                                    // 小屋的位置
    const onPath = (x, z) => 1 - smoothstep(0.3, 0.55, segDist(x, z, 1.3, 0.5, HX + 1.5, HZ - 0.2));   // 塔脚 → 小屋门口的小路

    // —— 海 ——  不受光（颜色直接给）：浪尖是横向拉长的噪声，远处融进海平线的颜色，岸边一圈碎浪
    const fl = Math.hypot(fwd3[0], fwd3[2]) || 1, fx = fwd3[0] / fl, fz = fwd3[2] / fl;      // 相机朝向在地面上的投影
    const moon = skyAt(-21, 6.2, 300);
    const md = norm([moon[0] - view.pos[0], 0, moon[2] - view.pos[2]]);                    // 相机 → 月亮 的地面方向
    const seaColor = (x, z) => {
      const v = x * fx + z * fz, u = x * -fz + z * fx;                                      // v = 纵深，u = 横向：等 v 的线在屏幕上是水平的
      const w = fbm(u * 0.2 + 3.3, v * 1.4 + 1.7, 3, 91);
      const far = smoothstep(20, 42, Math.hypot(x, z));                                      // 离岛越远越融进海平线的颜色（铺到 45 米就收边）
      let c = mix3(PIG.sea, PIG.horizon, smoothstep(0.56, 0.68, w) * 0.85);                 // 浪尖
      const dx = x - view.pos[0], dz = z - view.pos[2];
      const side = Math.abs(dx * md[2] - dz * md[0]), along = dx * md[0] + dz * md[2];       // 到「月光带」的横向距离、沿带走了多远
      const glit = (1 - smoothstep(0.5, 2.4 + along * 0.05, side)) * smoothstep(0.5, 0.62, w) * smoothstep(12, 24, along);
      c = mix3(c, PIG.sky, glit * 0.8);                                                     // 月光在海面上的一条碎光带
      const e = edge(x, z);
      c = mix3(c, PIG.mist, smoothstep(-0.17, -0.03, e) * (1 - smoothstep(0.0, 0.04, e)) * smoothstep(0.3, 0.5, w + 0.2) * 0.9);   // 岸边浪花
      return mix3(c, PIG.sea, far * 0.9);
    };
    heightfield(S, {
      x0: -45, x1: 45, z0: -45, z1: 45, density: dens(1.1, 4000, 0.02), rnd,
      h: () => SEA,
      mask: (p) => { const r = Math.hypot(p[0], p[2]); return r < 45 && r > R0 - 2.2; },     // 岛底下那一圈不用铺
      color: () => [0, 0, 0],
      emissive: (p) => seaColor(p[0], p[2]),
    });
    mark('海');

    // —— 岛面 ——  草色斑驳 + 岸边 / 陡坡露出岩石 + 一条踩出来的小路
    heightfield(S, {
      x0: -11, x1: 11, z0: -11, z1: 11, density: dens(2.2), rnd,
      h: groundH,
      mask: (p) => edge(p[0], p[2]) > 0,
      color: (p, n) => {
        const e = edge(p[0], p[2]);
        const g = fbm(p[0] * 1.3 + 3.1, p[2] * 1.3 - 1.7, 3, 23);
        let grass = mix3(PIG.grass1, PIG.grass2, smoothstep(0.35, 0.7, g));                 // 草色斑驳
        grass = mix3(grass, PIG.grass3, smoothstep(0.68, 0.9, g) * 0.6);
        grass = mix3(grass, PIG.grass0, smoothstep(0.66, 0.84, vnoise(p[0] * 5, p[2] * 5, 29)) * 0.22);  // 夹一点深色的草根（别太多：连成一片就像地上破了个洞）
        const rock = ramp([[0, PIG.rock0], [0.45, PIG.rock2], [0.8, PIG.rock4]], ridged(p[0] * 0.9, p[2] * 0.9, 3, 31));
        const shore = 1 - smoothstep(0.05, 0.3, e);                                          // 靠岸是岩石
        const steep = 1 - smoothstep(0.75, 0.95, n[1]);                                      // 陡坡也是岩石
        const sand = mix3(PIG.sand, PIG.wood1, vnoise(p[0] * 6, p[2] * 6, 5) * 0.45);
        const c = mix3(grass, rock, Math.max(shore, steep));
        return tinted(mix3(c, sand, onPath(p[0], p[2]) * (1 - shore)), p, 0.1);
      },
    });
    mark('岛');

    // —— 礁石 ——  三个尺度：8 块大的 + 沿海岸随机撒的中、小石头（椭球 + shape 揉成不规则形；颜色用噪声打出折面）
    const rock = (c, r, i) => ellipsoid(S, {
      c, r, density: dens(1.5), rnd,
      shape: (l) => 0.78 + 0.5 * fbm(l[0] * 1.6 + l[1] * 1.1 + i * 3.1, l[2] * 1.6 - l[1] * 0.8, 3, 71),
      color: (p) => tinted(ramp([[0, PIG.rock0], [0.4, PIG.rock2], [0.75, PIG.rock4], [1, PIG.rock5]],
        ridged(p[0] * 0.8 + p[1] * 0.9, p[2] * 0.8 - p[1] * 0.6, 3, 41 + i)), p, 0.08),
    });
    [
      { c: [-4.6, 0.1, 2.2], r: [1.7, 1.1, 1.4] }, { c: [-6.2, -0.2, -1.5], r: [1.2, 1.5, 1.3] },
      { c: [5.6, -0.1, -3.4], r: [2.0, 1.2, 1.6] }, { c: [-2.2, 0.2, -6.0], r: [1.5, 1.0, 1.8] },
      { c: [2.4, 0.0, 6.4], r: [1.1, 0.7, 1.0] }, { c: [7.4, -0.4, 2.0], r: [1.3, 0.9, 1.2] },
      { c: [-8.2, -0.5, 4.6], r: [1.6, 0.8, 1.5] }, { c: [0.6, 0.3, -8.4], r: [1.2, 0.9, 1.1] },
    ].forEach((k, i) => rock(k.c, k.r, i));
    for (let i = 0; i < 54; i++) {
      const small = i >= 16, r = small ? 0.12 + rnd() * 0.16 : 0.34 + rnd() * 0.4;
      const a = rnd() * 6.2831853, rad = small ? 2.6 + rnd() * 8.4 : 4.6 + rnd() * 6.2;
      const x = Math.cos(a) * rad, z = Math.sin(a) * rad;
      if (Math.hypot(x, z) < 2.3 || Math.hypot(x - HX, z - HZ) < 2.7 || edge(x, z) < -0.2 || onPath(x, z) > 0.2) continue;
      rock([x, Math.max(groundH(x, z), SEA) + r * 0.25, z], [r * (0.9 + rnd() * 0.5), r * (0.6 + rnd() * 0.3), r * (0.9 + rnd() * 0.5)], 100 + i);
    }
    // 草丛与小花：比像素大不了多少的东西，靠它们把「面」打散
    for (let i = 0; i < 300; i++) {
      const a = rnd() * 6.2831853, rad = Math.sqrt(rnd()) * 8.8, x = Math.cos(a) * rad, z = Math.sin(a) * rad;
      if (edge(x, z) < 0.14 || onPath(x, z) > 0.1 || Math.hypot(x - HX, z - HZ) < 1.9) continue;
      const y = groundH(x, z), flower = rnd() < 0.2;
      for (let k = 0; k < (flower ? 3 : 6); k++) {
        const h = 0.12 + rnd() * 0.2;
        S.put([x + (rnd() - 0.5) * 0.24, y + h * (0.4 + rnd() * 0.6), z + (rnd() - 0.5) * 0.24], [0, 1, 0],
          flower && k === 0 ? (rnd() < 0.5 ? PIG.lampHi : PIG.redHi) : mix3(PIG.grass2, PIG.grass3, rnd()), 0.03);
      }
    }
    mark('礁石与草');

    // —— 灯塔 ——  基座 + 收窄的塔身（红白五段、砖缝、色带交界压暗）+ 门窗 + 平台栏杆 + 灯室 + 屋顶
    const baseY = groundH(0, 0) - 0.15, towerH = 7.4;
    const R = (s) => lerp(1.25, 0.78, s);                                  // 塔身半径随高度收窄
    const Y = (s) => baseY + 0.4 + s * (towerH - 0.4);
    const toCam = norm([view.pos[0], 0, view.pos[2]]), toHouse = norm([HX, 0, HZ]);
    const onWall = (s, dir, out = 0.02) => [dir[0] * (R(s) + out), Y(s), dir[2] * (R(s) + out)];
    tube(S, { path: (s) => [0, baseY - 0.3 + s * 0.75, 0], radius: (s) => lerp(1.62, 1.46, s), density: dens(1.5), rnd,
      color: (p) => tinted(brick(PIG.gray1, PIG.gray0, p, 0.26, 0.5), p, 0.08) });                                        // 基座：一圈石头
    tube(S, {
      path: (s) => [0, Y(s), 0], radius: R, density: dens(1.6), rnd,
      color: (p, n, s) => {
        const b5 = (s * 5) % 1, band = b5 < 0.5;
        const dirt = fbm(p[0] * 2.2 + p[1] * 0.6, p[2] * 2.2, 3, 51);
        let c = mix3(band ? PIG.red : PIG.white, band ? PIG.redHi : PIG.gray2, smoothstep(0.55, 0.85, dirt) * 0.45);
        if (b5 < 0.03 || Math.abs(b5 - 0.5) < 0.03) c = mix3(c, PIG.gray0, 0.5);                                           // 色带交界压一道暗线
        return tinted(brick(c, band ? PIG.wood1 : PIG.gray1, p), p, 0.07);
      },
    });
    [[0.24, 0.25], [0.5, -0.45], [0.76, 0.3]].forEach(([s, turn]) => {                                                    // 塔身三扇小窗
      const dir = norm([toCam[0] + toHouse[2] * turn, 0, toCam[2] - toHouse[0] * turn]);
      win(onWall(s, dir, 0.03), norm(cross3([0, 1, 0], dir)), [0, 1, 0], 0.4, 0.58);
    });
    const doorDir = norm([toCam[0] * 0.75 + toHouse[0] * 0.6, 0, toCam[2] * 0.75 + toHouse[2] * 0.6]);
    plate(onWall(0.075, doorDir, 0.03), norm(cross3([0, 1, 0], doorDir)), [0, 1, 0], 0.62, 1.05, {
      color: (p, u, v) => (Math.abs(u - 0.5) > 0.4 || v > 0.9 || v < 0.1 ? PIG.wood0 : PIG.wood2),
    });                                                                                                                 // 塔门
    for (let i = 0; i < 3; i++) box(S, { c: [doorDir[0] * (1.75 + i * 0.3), baseY + 0.39 - i * 0.14, doorDir[2] * (1.75 + i * 0.3)], size: [0.95, 0.14, 0.95], density: dens(1.5), rnd, color: (p) => tinted(PIG.gray1, p, 0.08) });   // 门口三级台阶
    const topY = baseY + towerH;
    disc(S, { c: [0, topY, 0], r: 1.4, inner: 0.55, density: dens(1.6), rnd, color: (p) => tinted(PIG.rock2, p, 0.08) });  // 平台
    disc(S, { c: [0, topY - 0.1, 0], r: 1.4, normal: [0, -1, 0], density: dens(1.4), rnd, color: PIG.rock0 });           // 平台底面（从下面看得见）
    tube(S, { path: (s) => [Math.cos(s * 6.2831853) * 1.4, topY - 0.1 + s * 0.1, Math.sin(s * 6.2831853) * 1.4], radius: 0.02, density: dens(2), rnd, color: PIG.rock1 });   // 平台边沿
    for (let i = 0; i < 16; i++) {                                                                                       // 栏杆柱
      const a = (i / 16) * 6.2831853;
      tube(S, { path: (s) => [Math.cos(a) * 1.32, topY + s * 0.5, Math.sin(a) * 1.32], radius: 0.028, density: dens(2), rnd, color: PIG.wood0 });
    }
    tube(S, { path: (s) => [Math.cos(s * 6.2831853) * 1.32, topY + 0.5, Math.sin(s * 6.2831853) * 1.32], radius: 0.035, density: dens(2), rnd, color: PIG.wood1 });   // 扶手
    const lanY = topY + 0.05;
    tube(S, { path: (s) => [0, lanY - 0.02 + s * 0.16, 0], radius: 0.74, density: dens(1.6), rnd, color: PIG.rock1 });    // 灯室底座
    tube(S, {
      path: (s) => [0, lanY + s * 1.2, 0], radius: 0.62, density: dens(1.6), rnd, color: PIG.wood0,
      emissive: (p, n, s, th) => scale3(PIG.lamp, Math.cos(th * 8) > 0.55 ? 0.95 : 0.3),                                  // 灯室：八扇亮窗，窗棂是暗一点的竖条
    });
    tube(S, { path: (s) => [0, lanY + 1.2 + s * 0.95, 0], radius: (s) => lerp(0.88, 0.05, s), density: dens(1.6), rnd,
      color: (p, n, s) => tinted(s % 0.2 < 0.06 ? PIG.wood1 : PIG.red, p, 0.08) });                                       // 屋顶：一圈圈瓦
    ellipsoid(S, { c: [0, lanY + 2.22, 0], r: 0.13, density: dens(2), rnd, color: PIG.lamp });                          // 顶上的小球
    tube(S, { path: (s) => [0, lanY + 2.3 + s * 0.5, 0], radius: 0.02, density: dens(2), rnd, color: PIG.wood0 });      // 避雷针
    const lantern = [0, lanY + 0.6, 0];
    mark('灯塔');

    // —— 小屋 ——  盒子（墙板缝）+ 两片斜屋顶（瓦垄）+ 屋脊 + 烟囱 + 炊烟 + 门窗 + 栅栏
    const hy = groundH(HX, HZ), hw = 2.6, hh = 1.9, hd = 2.2;
    box(S, {
      c: [HX, hy + 0.85, HZ], size: [hw, hh, hd], density: dens(1.6), rnd,
      color: (p) => {
        const c = mix3(PIG.gray3, PIG.gray1, smoothstep(0.0, 1.2, hy + 0.2 - p[1]) * 0.7);
        const plank = ((p[1] - hy) / 0.26) % 1 < 0.13;                                                                    // 墙板缝
        return tinted(plank ? mix3(c, PIG.gray1, 0.55) : c, p, 0.07);
      },
    });
    const roofW = 3.1, roofD = 2.9, roofH = 1.0, roofY = hy + 1.7, half = roofD / 2, slope = Math.hypot(half, roofH), roofArea = roofW * slope * 2;
    const roofN = Math.round(roofArea * Math.min(9000, view.density([HX, roofY + 0.5, HZ], 1.7)) * detail);                // 数量 = 面积 × 密度；半径由 spacingRadius 按间距算，别手写
    sheet(roofN, roofW / (slope * 2), rnd,
      (u, v) => [HX + (u - 0.5) * roofW, roofY + (1 - Math.abs(v - 0.5) * 2) * roofH, HZ + (v - 0.5) * roofD],
      (u, v) => { const s = v < 0.5 ? -1 : 1; return [0, half / slope, (s * roofH) / slope]; },                           // 两坡各自的法线
      (p, n) => {
        const row = ((p[1] - roofY) / 0.2) % 1 < 0.17;                                                                   // 瓦垄
        S.put(p, n, tinted(row ? PIG.wood1 : mix3(PIG.red, PIG.redHi, vnoise(p[0] * 3, p[2] * 3, 61) * 0.4), p, 0.08), spacingRadius(roofArea, roofN));
      }, true);
    tube(S, { path: (s) => [HX + (s - 0.5) * roofW, roofY + roofH + 0.02, HZ], radius: 0.06, density: dens(2), rnd, color: PIG.wood1 });   // 屋脊
    for (const sgn of [-1, 1]) {                                                                                        // 山墙：把两坡之间露出来的三角堵上
      const gx = HX + sgn * (hw / 2 + 0.01), gArea = hd * roofH * 0.6;
      const gN = Math.round(gArea * Math.min(9000, view.density([gx, roofY + 0.4, HZ], 1.6)) * detail);
      sheet(gN, hd / roofH, rnd,
        (u, v) => [gx, roofY + v * roofH * (1 - (Math.abs(2 * u - 1) * (hd / 2)) / half), HZ + (2 * u - 1) * (hd / 2)], [sgn, 0, 0],
        (p, n) => S.put(p, n, tinted(((p[1] - hy) / 0.26) % 1 < 0.13 ? PIG.gray1 : PIG.gray3, p, 0.07), spacingRadius(gArea, gN)), true);
    }
    const chx = HX - 0.8, chz = HZ - 0.5;
    box(S, { c: [chx, roofY + 0.75, chz], size: [0.42, 0.95, 0.42], density: dens(1.6), rnd, color: (p) => tinted(brick(PIG.gray3, PIG.gray1, p, 0.16, 0.3, chx, chz), p, 0.07) });   // 烟囱
    box(S, { c: [chx, roofY + 1.26, chz], size: [0.54, 0.08, 0.54], density: dens(1.6), rnd, color: PIG.gray0 });
    for (let i = 0; i < 5; i++) {                                                                                        // 炊烟：一串越来越大的团子
      const k = i / 4;
      ellipsoid(S, {
        c: [chx + k * 0.6, roofY + 1.45 + k * 1.7, chz - k * 0.4], r: [0.15 + k * 0.22, 0.13 + k * 0.15, 0.15 + k * 0.22], density: dens(1.4), rnd,
        shape: (l) => 0.8 + 0.5 * fbm(l[0] * 2 + i, l[2] * 2 + l[1], 2, 77), color: () => [0, 0, 0],
        emissive: (p, n) => scale3(mix3(PIG.gray1, PIG.gray2, k), 0.55 + 0.3 * k),     // 别太暗：调色板里没有「深灰」，暗灰会掉到绿色 / 紫色档上
      });
    }
    const fz2 = HZ + hd / 2 + 0.02, fx2 = HX + hw / 2 + 0.02;
    for (const dx of [-0.7, 0.5]) win([HX + dx, hy + 1.05, fz2], [1, 0, 0], [0, 1, 0], 0.56, 0.66);                        // 正面两扇窗
    win([fx2, hy + 1.05, HZ + 0.55], [0, 0, -1], [0, 1, 0], 0.5, 0.62);                                                  // 山墙上的小窗
    plate([fx2, hy + 0.55, HZ - 0.3], [0, 0, -1], [0, 1, 0], 0.62, 1.1, { color: (p, u, v) => (Math.abs(u - 0.5) > 0.4 || v > 0.9 || v < 0.1 ? PIG.wood0 : PIG.wood2) });   // 门
    box(S, { c: [HX + hw / 2 + 0.3, hy + 0.06, HZ - 0.3], size: [0.6, 0.12, 0.9], density: dens(1.5), rnd, color: (p) => tinted(PIG.gray1, p, 0.08) });   // 门口台阶
    tube(S, { path: (s) => [HX + hw / 2 + 0.45, hy + 0.1 + s * 0.6, HZ + 0.55], radius: 0.2, density: dens(1.6), rnd, color: (p) => tinted(brick(PIG.wood2, PIG.wood0, p, 0.16, 0.3, HX + hw / 2 + 0.45, HZ + 0.55), p, 0.08) });   // 门边的木桶
    const fence = (ax, az, bx, bz) => {
      const L = Math.hypot(bx - ax, bz - az), n = Math.max(2, Math.round(L / 0.6));
      for (let i = 0; i <= n; i++) {
        const x = lerp(ax, bx, i / n), z = lerp(az, bz, i / n), y = groundH(x, z);
        tube(S, { path: (s) => [x, y - 0.05 + s * 0.55, z], radius: 0.035, density: dens(2), rnd, color: PIG.wood1 });
      }
      for (const hgt of [0.2, 0.42]) tube(S, { path: (s) => { const x = lerp(ax, bx, s), z = lerp(az, bz, s); return [x, groundH(x, z) + hgt, z]; }, radius: 0.022, density: dens(2), rnd, color: PIG.wood2 });
    };
    fence(2.0, 3.1, 5.0, 3.7);                                                                                           // 小屋前面的栅栏
    fence(-1.7, 2.3, -3.6, 3.9);
    mark('小屋');

    // —— 栈桥与小船 ——  从岛岸伸向画面左侧的海面（放在镜头正下方会被画面下沿切掉）
    const pd = norm([-0.95, 0, 0.3]), pp = [pd[2], 0, -pd[0]], p0 = [pd[0] * 8.3, SEA + 0.55, pd[2] * 8.3], pL = 5.4, pW = 1.1;
    const pierArea = pL * pW, pierN = Math.round(pierArea * Math.min(9000, view.density([p0[0] + pd[0] * pL * 0.5, p0[1], p0[2] + pd[2] * pL * 0.5], 1.7)) * detail);
    sheet(pierN, pW / pL, rnd,
      (u, v) => [p0[0] + pd[0] * v * pL + pp[0] * (u - 0.5) * pW, p0[1], p0[2] + pd[2] * v * pL + pp[2] * (u - 0.5) * pW], [0, 1, 0],
      (p, n) => {
        const t = ((p[0] - p0[0]) * pd[0] + (p[2] - p0[2]) * pd[2]) / 0.3;
        S.put(p, n, tinted(t - Math.floor(t) < 0.14 ? PIG.wood0 : mix3(PIG.wood2, PIG.sand, vnoise(p[0] * 4, p[2] * 4, 67) * 0.4), p, 0.08), spacingRadius(pierArea, pierN));
      }, true);
    for (let i = 0; i <= 4; i++) for (const sgn of [-1, 1]) {                                                             // 桥桩
      const x = p0[0] + pd[0] * i * 1.3 + pp[0] * sgn * 0.5, z = p0[2] + pd[2] * i * 1.3 + pp[2] * sgn * 0.5;
      tube(S, { path: (s) => [x, SEA - 0.5 + s * 1.25, z], radius: 0.07, density: dens(2), rnd, color: (p) => tinted(PIG.wood1, p, 0.08) });
    }
    const bc = [p0[0] + pd[0] * (pL + 0.3) + pp[0] * 1.7, SEA + 0.1, p0[2] + pd[2] * (pL + 0.3) + pp[2] * 1.7];
    ellipsoid(S, {
      c: bc, r: [0.55, 0.3, 1.05], density: dens(1.6), rnd, shape: (l) => 0.85 + 0.3 * fbm(l[0] * 2, l[2] * 2 + l[1], 2, 83),
      color: (p, n) => tinted(n[1] > 0.55 ? PIG.wood0 : Math.abs(p[1] - bc[1]) < 0.05 ? PIG.wood2 : PIG.wood1, p, 0.08),      // 船舱压暗，船舷一道亮边
    });

    // —— 远景 ——  云、远岛、月亮、星星、飞鸟（都不受光，颜色直接给；靠深度测试被塔和岛挡住）
    // 单独放一个集合 FAR：这些点离得几百米远，混进 S 的话烘焙光照要按包围盒建网格，内存会爆。
    // FAR.bake([], [1, 1, 1]) = 没有灯、环境光为 1：颜色 = 反照率 + 自发光（远景全是自发光）。
    const cloud = (c, s, i) => ellipsoid(FAR, {
      c, r: [s * 1.9, s * 0.62, s * 1.1], density: dens(1.4), rnd,
      shape: (l) => 0.75 + 0.55 * fbm(l[0] * 1.7 + i * 2.3, l[2] * 1.7 + l[1] * 1.3, 3, 97), color: () => [0, 0, 0],
      emissive: (p, n) => mix3(PIG.dusk, PIG.deep, smoothstep(-0.4, 0.5, n[1])),                                          // 底亮顶暗：被海平线的余晖照着
    });
    [[-22, 5.5, 230, 7], [-15, 6.5, 235, 9], [-9, 5.2, 240, 6], [11, 7.5, 250, 8], [19, 6.2, 245, 10], [26, 7.8, 255, 7], [2, 10.5, 260, 6], [-28, 8.5, 250, 7]]
      .forEach(([az, el, D, s], i) => cloud(skyAt(az, el, D), s, i));
    [[-27, 260, 16], [15, 320, 22], [25, 240, 10]].forEach(([az, D, s], i) => {                                          // 远岛：海平线上的几道剪影
      const c = skyAt(az, 0, D); c[1] = SEA - s * 0.1;
      ellipsoid(FAR, {
        c, r: [s * 2.4, s * 0.42, s * 1.2], thetaMax: Math.PI / 2, density: dens(1.2), rnd,
        shape: (l) => 0.7 + 0.6 * fbm(l[0] * 2 + i * 5.1, l[2] * 2, 3, 101), color: () => [0, 0, 0], emissive: () => PIG.deep,
      });
    });
    const moonN = norm(sub3(view.pos, moon));
    disc(FAR, {                                                                                                         // 月亮：实心圆盘 + 环形山的明暗
      c: moon, r: 12, normal: moonN, density: dens(1.5), rnd, color: () => [0, 0, 0],
      emissive: (p) => mix3(PIG.white, PIG.lampHi, smoothstep(0.45, 0.7, fbm((p[0] - moon[0]) * 0.16, (p[1] - moon[1]) * 0.16, 3, 111)) * 0.8),
    });
    for (let i = 0; i < 240; i++) {                                                                                      // 星星：一个泼溅一个像素；越靠近海平线越暗
      const el = 1.5 + rnd() * 11, c = skyAt((rnd() * 2 - 1) * 33, el, 380);
      FAR.put(c, [0, 1, 0], [0, 0, 0], 0.35, { emissive: scale3(mix3(PIG.mist, PIG.white, rnd()), (0.35 + rnd() * 0.65) * (0.4 + 0.6 * smoothstep(1.5, 9, el))) });
    }
    for (let i = 0; i < 7; i++) {                                                                                        // 飞鸟：三个像素的「人」字
      const c = skyAt(-10 + rnd() * 24, 5 + rnd() * 5, 130 + rnd() * 40);
      for (const [dx, dy] of [[-0.75, 0.3], [0, 0], [0.75, 0.3]]) FAR.put([c[0] + right3[0] * dx, c[1] + dy, c[2] + right3[2] * dx], [0, 1, 0], [0, 0, 0], 0.28, { emissive: PIG.night });
    }
    FAR.bake([], [1, 1, 1]);
    S.trim(); FAR.trim();                      // 生成完了：把多分配的容量还给内存（渲染器在这之后才建，不受影响）
    mark('栈桥小船与远景');

    // —— 发光 ——  灯室光晕、月晕、闪烁的星（发光集合的颜色直接给，不受光照影响；不吸附，靠大而淡的圆盘叠出柔光）
    for (let i = 0; i < 60; i++) {                                           // 灯室光晕：很多个又大又淡的圆盘叠出柔光（数量多、每个淡，边缘才是渐变的）
      const a = rnd() * 6.2831853, r = 0.3 + rnd() * 0.9, y = (rnd() - 0.5) * 1.3;
      G.put([lantern[0] + Math.cos(a) * r, lantern[1] + y, lantern[2] + Math.sin(a) * r], [0, 1, 0], [0, 0, 0], 0.5 + rnd() * 1.1,
        { emissive: scale3(PIG.lamp, 0.02), amp: 0.1, phase: rnd() });
    }
    for (let i = 0; i < 14; i++) {                                           // 月晕
      const a = rnd() * 6.2831853, r = rnd() * 14;
      G.put([moon[0] + right3[0] * Math.cos(a) * r, moon[1] + Math.sin(a) * r, moon[2] + right3[2] * Math.cos(a) * r], [0, 1, 0], [0, 0, 0], 16 + rnd() * 20,
        { emissive: scale3(PIG.mist, 0.035), amp: 0.1, phase: rnd() });
    }
    for (let i = 0; i < 36; i++) {                                           // 闪烁的星：amp > 0.25 当火花处理（闪烁 + 轻微漂移）
      G.put(skyAt((rnd() * 2 - 1) * 32, 3 + rnd() * 9, 360), [0, 1, 0], [0, 0, 0], 0.7 + rnd() * 0.5,
        { emissive: scale3(PIG.white, 0.3 + rnd() * 0.4), amp: 0.3 + rnd() * 0.4, phase: rnd() });
    }

    // —— 光束 ——  沿一条射线排开的淡圆盘，整条射线每帧转一点角度（位置和半径在 CPU 端改，再 sync）
    for (let i = 0; i < BEAM_N; i++) {
      beam.put([0, -50, 0], [0, 1, 0], [0, 0, 0], 0.3, { emissive: scale3(PIG.lamp, 0.028 * Math.pow(1 - i / BEAM_N, 1.6) + 0.004), amp: 0.1, phase: rnd() });
    }

    // —— 萤火 ——  CPU 端每帧改位置（motes.sync()），外壳负责把纹理传上去
    const flies = [];
    for (let i = 0; i < 90; i++) {
      const a = rnd() * 6.2831853, r = 2 + rnd() * 7.5;
      flies.push({ x: Math.cos(a) * r, z: Math.sin(a) * r, y: groundH(Math.cos(a) * r, Math.sin(a) * r) + 0.5 + rnd() * 2.2, ph: rnd() * 6.2831853, sp: 0.4 + rnd() * 0.9 });
      motes.put([0, -50, 0], [0, 1, 0], [0, 0, 0], 0.11, { emissive: scale3(PIG.lampHi, 0.9), amp: 0.7, phase: rnd() });
    }
    function update(t) {
      for (let i = 0; i < flies.length; i++) {
        const f = flies[i], k = i * 3;
        motes.pos[k] = f.x + Math.sin(t * f.sp + f.ph) * 0.7;
        motes.pos[k + 1] = f.y + Math.sin(t * f.sp * 1.7 + f.ph * 2.0) * 0.35;
        motes.pos[k + 2] = f.z + Math.cos(t * f.sp * 0.8 + f.ph) * 0.7;
      }
      motes.sync();
      const a = t * 0.35 + 0.7, dx = Math.cos(a), dz = Math.sin(a);          // 光束：绕着灯室慢慢转
      for (let i = 0; i < BEAM_N; i++) {
        const d = 1.0 + i * 0.42, k = i * 3;
        beam.pos[k] = dx * d; beam.pos[k + 1] = lantern[1] - d * 0.03; beam.pos[k + 2] = dz * d;
        beam.rad[i] = 0.22 + i * 0.04;
      }
      beam.sync();
    }

    // —— 光 ——  烘焙进每个泼溅的颜色里（之后不再变；拖动灯光位置用 set.relight，这里没用）
    // 远而大的「月亮灯」= 一个柔和的方向光：半径很大、强度很低的点光源
    return {
      solid: [S, FAR],
      glow: [G, motes, beam],
      light: {
        lights: [
          { p: [lantern[0], lantern[1] + 0.4, lantern[2] + 0.9], color: [1.15, 0.88, 0.58], radius: 20 },         // 灯室：暖，照亮塔身和岛
          { p: [HX - 0.2, hy + 1.0, HZ + 2.0], color: [0.6, 0.38, 0.18], radius: 3.2 },                             // 窗光：只够照亮门口一小圈
          { p: [moon[0], moon[1], moon[2]], color: [0.34, 0.42, 0.55], radius: 520 },                                // 月光：冷、远、大（从月亮那个方向来，给塔和石头勾一道冷边）
          { p: [9, 9, 15], color: [0.72, 0.68, 0.66], radius: 30 },                                                // 主光：从机位这一侧补一点，塔身的红才落得到调色板的红上
        ],
        ambient: [0.24, 0.28, 0.36],
        wrap: 0.45,
        sky: [0.2, 0.25, 0.32],
      },
      update,
      stats: () => ({ parts, flies: flies.length }),
    };
  },
};
