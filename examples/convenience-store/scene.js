// 示例场景：雨后夜晚的便利店。
//
// —— 照着参考图列的清单（出图提示词在 design/ref.prompt.txt；参考图本身没有随仓库发布）——
// 右 2/3：便利店门面，左端远、右端近（相机站在门面右前方，斜着看过去）
//   招牌   凸出墙面的灯箱，一块块白底面板：上绿 / 中白 / 下红三道条纹
//   檐口   招牌下的深色金属梁（卷帘盒）→ 每跨半拉下的卷帘（横条）
//   玻璃   窗 + 一扇玻璃门，窗下是瓷砖墙裙；立柱把每跨分开
//   店内   亮着暖白灯：货架上五颜六色的商品、矮柜台上的彩色盒子、左边一根绿柱、右边一台深色机器
//   楼上   暗青灰的混凝土墙（招牌的光只照亮贴边一小条；整面走解析自发光，不吃阴影图/AO 的格子噪声）→ 二层一排略暗的窗
// 左 1/3：退后的暗色高墙
//   左上角一盏弯臂路灯（冷白光 + 光晕）· 墙脚两台亮着展示窗的自动贩卖机
//   路缘一排金属栏杆，栏杆上靠着一辆带车筐的自行车
// 前景：窄人行道 + 路缘石 + 湿沥青，几洼积水映着门面和招牌，右下角一个雨水篦子
//
// 世界坐标：门面在 z = 0 这张平面上，x 向右（店占 x ∈ [0.45, 12.45]）；人行道 y = 0.12，路面 y = 0，水面 y = -0.014。
import { SplatSet } from 'splatkit/splatkit-core.js';
import { ellipsoid, box, heightfield, tube, sheet, densityGrid, spacingRadius, norm, cross3, COVER } from 'splatkit/splatkit-shape.js';
import { mulberry32, fbm, vnoise, smoothstep, clamp, lerp } from 'splatkit/splatkit-noise.js';
import { pigments, mix3, scale3 } from 'splatkit/splatkit-palette.js';
import { PALETTE, SUGGESTED_GAP } from './palette.js';
import { CAT } from './cat-frames.js';
import { CAT25 } from './cat-sprite25.js';
import { CATM } from './cat-model.js';
import { CATM as CATM2 } from './cat-model2.js';

// 调色板是从参考图抽的 28 色（palette.js）。颜料从这里取名，量化后才会落在参考图的色上。
const PIG = pigments({
  ink: 0x03081d, night: 0x071428, navy: 0x0d2233, teal0: 0x073244, slate: 0x232e37, teal1: 0x1d414e,
  steel0: 0x373c40, steel1: 0x3e4d52, umber: 0x574942, ash: 0x585c5a, clay: 0x775c4a,
  red: 0xe34b45, stone: 0x707068, tan0: 0x947657, greige: 0x8a8577, salmon: 0xe27765,
  tan1: 0xaf8d65, green: 0x01c638, sand: 0xa79d8a, greenHi: 0x08d34e, wheat: 0xc8a577,
  mint: 0x72ca70, cream: 0xd7bd93, mintHi: 0xa5d6a3, bone: 0xd2d4c3, butter: 0xe9d7ad,
  paper: 0xf2e7ca, white: 0xf4f2e6,
});

const CAM = [8.67, 1.47, 7.71];             // 机位（update 里算猫眼睛的朝向要用）
// 黑猫用哪一版：默认是 2.5D 精灵图版（cat-sprite25.js：用户生成的黑猫剪影图挤出厚度）；?cat=model2 是模型版（cat-model2.js，
// J-Toastie 的猫 + 合成步态，腿偏长）；?cat=old 是之前的方块猫（cat-model.js，Quaternius）；?cat=sprite-old 是之前那张平面精灵图版；
// ?cat=0 关掉（回归对比用——和没有猫的旧基线逐像素比）
const CAT_Q = typeof location === 'undefined' ? '' : location.search;
const CAT_MODE = /(?:^|[?&])cat=sprite-old(?:&|$)/.test(CAT_Q) ? 'sprite-old' : /(?:^|[?&])cat=sprite(?:&|$)/.test(CAT_Q) ? 'sprite' : /(?:^|[?&])cat=model2(?:&|$)/.test(CAT_Q) ? 'model2' : /(?:^|[?&])cat=old(?:&|$)/.test(CAT_Q) ? 'old' : /(?:^|[?&])cat=0(?:&|$)/.test(CAT_Q) ? 'off' : 'sprite';

export default {
  name: '雨后便利店',
  palette: PALETTE,
  background: 0x03081d,
  // 机位对着参考图摆：站在门面右前方 7.7 米处，视线与门面成 57°，略仰；固定机位（swing = 0）
  camera: { pos: CAM, target: [3.31, 2.45, -0.67], fov: 45, swing: 0 },
  sky: { zenith: 0x03081d, horizon: 0x071428, ground: 0x03081d, dither: 0.03 },
  dither: { strength: 0, gap: SUGGESTED_GAP, edge: 0.035, far: 0.07 },

  build({ detail, view }) {
    const rnd = mulberry32(20261210);          // 一个种子决定整幅场景
    const S = new SplatSet(1200000);           // 建筑、墙、道具（受光）
    const G = new SplatSet(500000);            // 地面：人行道、路缘、沥青（带高光 = 湿）
    const W = new SplatSet(200000);            // 水洼（水面）
    const M = new SplatSet(60000);             // 金属件：灯杆、栏杆、自行车（带高光）
    const GL = new SplatSet(4096);             // 发光：路灯光晕、招牌柔光

    // 各部分用了多少泼溅：自检报告里会打出来
    const parts = {};
    let lastCount = 0;
    const mark = (name) => { const n = S.count + G.count + W.count + M.count; parts[name] = n - lastCount; lastCount = n; };

    // —— 贯穿全场的工具 ——
    const dens = (perPx, cap = 9000, off = view.offScreen) => (p, n) => view.density(p, perPx, n, off, cap) * detail;
    const tinted = (c, p, k = 0.08, f = 26) => { const g = (vnoise(p[0] * f + p[1] * 17, p[2] * f - p[1] * 13, 7) - 0.5) * k; return [clamp(c[0] + g), clamp(c[1] + g), clamp(c[2] + g)]; };
    const fr = (x) => x - Math.floor(x);
    const hash = (a, b = 0) => fr(Math.sin(a * 127.1 + b * 311.7) * 43758.5453);
    // 小平板（窗、门、招牌面板）：整块按中心点的密度铺，边框钉在边界上，轮廓干净。color / emissive 按 (p, u, v) 给
    const plate = (set, c, right, up, w, h, o = {}) => {
      const nr = norm(cross3(right, up)), area = w * h;
      const n = Math.max(6, Math.round(area * Math.min(o.cap ?? 9000, view.density(c, o.perPx ?? 2, nr)) * detail));
      const rad = spacingRadius(area, n) * ((o.cover ?? 1.15) / 1.15);   // cover：半径倍率，亮面上把孔洞压掉
      sheet(n, w / h, rnd,
        (u, v) => [0, 1, 2].map((i) => c[i] + right[i] * (u - 0.5) * w + up[i] * (v - 0.5) * h), nr,
        (p, nn, u, v) => {
          const em = typeof o.emissive === 'function' ? o.emissive(p, u, v) : o.emissive;
          set.put(p, nn, typeof o.color === 'function' ? o.color(p, u, v) : o.color || [0, 0, 0], rad, em ? { emissive: em } : undefined);
        }, true);
    };
    // 大平面（墙、地面、招牌底）：密度按位置给（近处密、远处疏），所以整面墙从这头到那头都是「一个像素一个颜色」
    // cover：半径倍率。1.15 时覆盖率 π×1.15²≈4.15，约 1.6% 的像素是孔洞（露出后面或背景，就是画面上的麻点）；
    // 这里默认 1.6（≈8，孔洞率降到万分之三）。大平面的边都压在别的面上，多出来的半个格距不会露出来
    const slab = (set, c, right, up, w, h, o) => {
      const nr = norm(cross3(right, up)), area = w * h;
      densityGrid(area, w / h, o.density, rnd,
        (u, v) => [[0, 1, 2].map((i) => c[i] + right[i] * (u - 0.5) * w + up[i] * (v - 0.5) * h), nr],
        (p, nn, u, v) => {
          if (o.mask && !o.mask(p, u, v)) return;
          const em = typeof o.emissive === 'function' ? o.emissive(p, u, v) : o.emissive;
          set.put(p, nn, typeof o.color === 'function' ? o.color(p, u, v) : o.color || [0, 0, 0], (o.cover ?? 1.6) * Math.sqrt(1 / Math.max(1e-6, o.density(p, nn))), em ? { emissive: em } : undefined);
        });
    };

    // —— 尺寸 ——
    const SW = 0.12, CURB = 1.3, WALL_Z = -0.5;               // 人行道高度、路缘位置、左侧高墙的位置
    const OX = 0.45;                                          // 店整体往右挪一点：参考图里招牌左端比店的左角更靠右
    const X0 = OX, X1 = OX + 12;                              // 店面左右端
    const Y_TILE = 0.85, Y_SHUT = 2.72, Y_FASC = 3.07, Y_SIGN = 3.87, Y_WIN2 = 5.1, Y_WIN2T = 7.1, Y_TOP = 8.8;
    const BAYS = [[0.5, 3.85], [3.97, 5.21], [5.33, 7.8], [7.92, 10.6], [10.72, 12]].map(([a, b]) => [a + OX, b + OX]);   // 每跨的开洞（第二个是门）
    const POSTS = [[0, 0.5], [3.85, 3.97], [5.21, 5.33], [7.8, 7.92], [10.6, 10.72]].map(([a, b]) => [a + OX, b + OX]);   // 开洞之间的立柱
    const SHUT_Y = [2.0, 2.2, 2.25, 2.25, 2.25];              // 每跨的卷帘拉到什么高度
    // 路灯：灯杆立在路缘，顶部弯臂顺着街道方向探出去（先定下来——招牌上面那面墙要用它解析地算照度）
    const PX = -0.74, PZ = 1.12, PY = 5.3;
    const polePath = (s) => {
      if (s < 0.72) return [PX, SW + (s / 0.72) * (PY - SW), PZ];
      const a = ((s - 0.72) / 0.28) * 1.5;                                                      // 弯臂：转 86°，探出 3 米
      return [PX - 3.0 * (1 - Math.cos(a)), PY + 2.3 * Math.sin(a), PZ];
    };
    const armEnd = polePath(1);
    const lampC = [armEnd[0] - 0.35, armEnd[1] - 0.02, armEnd[2]];
    // 两盏照得到外墙的灯 + 环境光（写在前面：墙面解析光照和下面的 light 配置共用同一份）
    const LAMP = { p: [lampC[0], lampC[1] - 0.15, lampC[2]], color: [0.62, 0.78, 0.85], radius: 16 };   // 路灯：冷白
    const FILL = { p: [26, 30, 42], color: [0.09, 0.13, 0.2], radius: 160, shadow: false };              // 夜色补光：冷、远、不投影
    const AMBIENT = [0.1, 0.13, 0.19];
    // 朝 +z 的外墙（墙裙、招牌上方的墙、二层窗带、顶墙）不参与烘焙光照：反照率给 0，颜色用 wallEm 直接算成自发光。
    // 原因：阴影图和 AO 的格子是 12 厘米（墙上约 6 个像素），烘焙出来的受光量一块一块地抖，量化后就是一片深浅不一的麻点。
    // 解析算出来的照度是平滑的。×1.4：只靠环境光 + 补光 + 路灯会落在 #232e37 上，比参考图暗一档；乘上去之后远处是 #1d414e、靠路灯近的地方是 #3e4d52
    const wallLit = (p, L) => {                          // 一盏灯在一个朝 +z 的墙面点上的照度：和 splatkit-core 的烘焙公式一致（包裹光照 + 平方衰减）
      const dx = L.p[0] - p[0], dy = L.p[1] - p[1], dz = L.p[2] - p[2], d2 = dx * dx + dy * dy + dz * dz, R2 = L.radius * L.radius;
      if (d2 >= R2) return [0, 0, 0];
      const lam = Math.max(0, (dz / (Math.sqrt(d2) + 1e-4) + 0.4) / 1.4), f = 1 - d2 / R2, w = lam * f * f;
      return [L.color[0] * w, L.color[1] * w, L.color[2] * w];
    };
    const wallEm = (p, c, k = 1.4) => { const a = wallLit(p, LAMP), b = wallLit(p, FILL); return [0, 1, 2].map((i) => c[i] * k * (AMBIENT[i] + a[i] + b[i])); };

    // —— 便利店门面 ——
    const TILE = 0.18;                                        // 瓷砖 18 厘米见方（参考图里墙裙的格子约 9–10 像素宽），砖缝占两成 ≈ 2 像素
    const tile = (c, p) => {                                  // 砖缝压暗；每块同色——深浅再差一点，调色板就把它量化成花斑
      const tx = fr(p[0] / TILE), ty = fr((p[1] - SW) / TILE);
      return tx < 0.2 || ty < 0.2 ? mix3(c, [0.16, 0.2, 0.23], 0.5) : c;         // 缝太细（<1.5 像素）的话泼溅铺不出连续的线，只会是一串断点
    };
    const concrete = (p) => {                                 // 混凝土：整面一个颜色 + 模板缝
      // 雨痕和斑驳去掉了：路灯在墙上拉出的明暗渐变正好跨在调色板两档青灰（#3e4d52 / #1d414e）之间，
      // 噪声再小也会把两档的分界线咬成一条 4–6 像素的锯齿。干净的分界线反而像灯光的衰减
      let c = [0.4, 0.58, 0.6];
      if (fr((p[1] - Y_SIGN) / 1.0) < 0.03 || fr((p[0] - X0) / 2.6) < 0.03) c = mix3(c, [0.18, 0.26, 0.3], 0.45);
      return c;
    };
    // 瓷砖墙裙（门那一跨没有）
    slab(S, [(X0 + X1) / 2, (SW + Y_TILE) / 2, 0], [1, 0, 0], [0, 1, 0], X1 - X0, Y_TILE - SW, {
      density: dens(2.0), color: () => [0, 0, 0], emissive: (p) => wallEm(p, tile([0.54, 0.6, 0.62], p)), mask: (p) => p[0] < BAYS[1][0] - 0.05 || p[0] > BAYS[1][1] + 0.05,
    });
    slab(S, [(X0 + X1) / 2, Y_TILE + 0.02, 0.03], [1, 0, 0], [0, 1, 0], X1 - X0, 0.05, { density: dens(1.8), color: [0.52, 0.55, 0.56] });   // 窗台压顶
    // 门面后面的深色挡板：卷帘、立柱、墙裙都是平板（cover 1.15，针孔在所难免），针孔里透出来的如果是亮着的店内，就是一片米白色麻点。
    // 挡板贴在门面的开洞之外，针孔里看到的就是它。放在 z = -0.03：比立柱 / 卷帘 / 墙裙靠后，比店内靠前
    const inBay = (x, y) => BAYS.some(([a, b], i) => x > a && x < b && y > (i === 1 ? SW + 0.2 : Y_TILE) && y < SHUT_Y[i]);
    slab(S, [(X0 + X1) / 2, (SW + Y_SHUT) / 2, -0.03], [1, 0, 0], [0, 1, 0], X1 - X0, Y_SHUT - SW, { density: dens(1.0), color: [0.05, 0.07, 0.09], mask: (p) => !inBay(p[0], p[1]) });
    // 立柱（门两侧的立柱落到地面）
    POSTS.forEach(([a, b], i) => {
      const y0 = i === 1 || i === 2 ? SW : Y_TILE;
      plate(S, [(a + b) / 2, (y0 + Y_SHUT) / 2, 0.02], [1, 0, 0], [0, 1, 0], b - a, Y_SHUT - y0, { color: [0.17, 0.2, 0.23], emissive: [0.022, 0.027, 0.032] });
    });
    // 卷帘（横条）+ 底梁
    BAYS.forEach(([a, b], i) => {
      const y0 = SHUT_Y[i];
      plate(S, [(a + b) / 2, (y0 + Y_SHUT) / 2, 0.03], [1, 0, 0], [0, 1, 0], b - a, Y_SHUT - y0, {
        color: (p) => (fr((p[1] - y0) / 0.11) < 0.3 ? [0.15, 0.18, 0.21] : [0.3, 0.35, 0.38]), emissive: [0.03, 0.036, 0.042],
      });
      plate(S, [(a + b) / 2, y0 - 0.03, 0.05], [1, 0, 0], [0, 1, 0], b - a, 0.07, { color: [0.09, 0.11, 0.13], emissive: [0.01, 0.012, 0.015] });
    });
    // 檐口（卷帘盒）
    slab(S, [(X0 + X1) / 2, (Y_SHUT + Y_FASC) / 2, 0.01], [1, 0, 0], [0, 1, 0], X1 - X0, Y_FASC - Y_SHUT, {
      density: dens(1.8), color: (p) => (p[1] > Y_FASC - 0.05 ? [0.24, 0.28, 0.31] : [0.14, 0.17, 0.2]), emissive: [0.014, 0.018, 0.022],
    });
    // 玻璃门：门底框 + 把手
    plate(S, [(BAYS[1][0] + BAYS[1][1]) / 2, SW + 0.1, 0.02], [1, 0, 0], [0, 1, 0], BAYS[1][1] - BAYS[1][0], 0.2, { color: [0.34, 0.36, 0.37], emissive: [0.05, 0.055, 0.06] });
    plate(S, [BAYS[1][0] + 0.16, 1.25, 0.06], [1, 0, 0], [0, 1, 0], 0.04, 0.5, { color: [0.1, 0.11, 0.12] });

    // 招牌：凸出墙面的灯箱，一块块面板（自发光）
    const SX0 = X0 - 0.12, SZ = 0.5, PANEL = 2.2;
    slab(S, [(SX0 + X1) / 2, (Y_FASC + Y_SIGN) / 2, SZ - 0.04], [1, 0, 0], [0, 1, 0], X1 - SX0, Y_SIGN - Y_FASC, { density: dens(1.0), color: [0.1, 0.12, 0.14] });   // 灯箱本体（面板缝里露出来）
    slab(S, [(SX0 + X1) / 2, Y_FASC, SZ / 2], [1, 0, 0], [0, 0, 1], X1 - SX0, SZ, { density: dens(1.6), color: [0.2, 0.23, 0.26], emissive: [0.05, 0.06, 0.07] });           // 灯箱底面
    for (let k = 0; k * PANEL < X1 - SX0; k++) {
      const panelEm = (p, u, v) => {
        const side = u < 0.035 || u > 0.965;                                             // 面板四周的白边
        const c = !side && v > 0.66 && v < 0.9 ? PIG.greenHi : !side && v > 0.06 && v < 0.25 ? PIG.red : PIG.white;
        return scale3(c, 0.9 + 0.1 * Math.sin(Math.PI * u));                            // 灯箱中间亮、两头暗一点
      };
      const pc = [SX0 + (k + 0.5) * PANEL, (Y_FASC + Y_SIGN) / 2, SZ];
      plate(S, pc, [1, 0, 0], [0, 1, 0], PANEL - 0.03, Y_SIGN - Y_FASC, { perPx: 2.2, color: () => [0, 0, 0], emissive: panelEm });
      plate(S, [pc[0], pc[1], SZ - 0.012], [1, 0, 0], [0, 1, 0], PANEL - 0.05, Y_SIGN - Y_FASC - 0.02, { perPx: 1.3, color: () => [0, 0, 0], emissive: panelEm });   // 同色衬底：面板的针孔里露出来的还是面板的颜色
    }
    const spill = (p) => { const c = concrete(p), k = 0.16 * Math.exp(-(p[1] - Y_SIGN) * 1.4); return [c[0] * k, c[1] * k * 0.96, c[2] * k * 0.88]; };   // 招牌贴边的一点溢光（偏暖），往上很快就没了
    // 招牌上面的混凝土墙（wallEm：解析自发光，见尺寸区后面的说明）
    slab(S, [(X0 + X1) / 2, (Y_SIGN + Y_WIN2) / 2, 0], [1, 0, 0], [0, 1, 0], X1 - X0, Y_WIN2 - Y_SIGN, {
      density: dens(1.7), cover: 1.6, color: () => [0, 0, 0],
      emissive: (p) => { const w = wallEm(p, concrete(p)), e = spill(p); return [0, 1, 2].map((i) => w[i] + e[i]); },
    });
    // 二层暗窗 + 窗间墙
    // （退到墙后 1 厘米：和下面那面墙交界处由墙的直边说了算，不会两种颜色互相咬）
    // 二层暗窗 + 顶墙：同样走解析自发光（它们在画面最上沿，烘焙光照的格子噪声一样明显）
    const win2 = (p) => {
      const f = fr((p[0] - X0) / 2.2), vy = (p[1] - Y_WIN2) / (Y_WIN2T - Y_WIN2);
      const frame = f < 0.07 || f > 0.93 || vy < 0.04 || vy > 0.96 || Math.abs(f - 0.5) < 0.015;
      // 参考图里这排窗只是比墙略暗的青色，不是黑窗：玻璃暗一档、窗框亮一档
      return frame ? [0.42, 0.56, 0.58] : mix3([0.22, 0.42, 0.47], [0.28, 0.48, 0.52], vnoise(p[0] * 1.3, p[1] * 0.5, 41));
    };
    slab(S, [(X0 + X1) / 2, (Y_WIN2 + Y_WIN2T) / 2, -0.01], [1, 0, 0], [0, 1, 0], X1 - X0, Y_WIN2T - Y_WIN2, { density: dens(1.5), color: () => [0, 0, 0], emissive: (p) => wallEm(p, win2(p)) });
    slab(S, [(X0 + X1) / 2, (Y_WIN2T + Y_TOP) / 2, 0], [1, 0, 0], [0, 1, 0], X1 - X0, Y_TOP - Y_WIN2T, { density: dens(1.2), cover: 1.6, color: () => [0, 0, 0], emissive: (p) => wallEm(p, concrete(p)) });
    // 店的左侧山墙（从人行道斜着能看到一条）
    slab(S, [X0, (SW + Y_TOP) / 2, WALL_Z / 2], [0, 0, 1], [0, 1, 0], -WALL_Z, Y_TOP - SW, {
      density: dens(1.6), cover: 1.6,
      color: (p) => (p[1] < Y_TILE ? tile([0.42, 0.48, 0.5], [p[2], p[1], 0]) : p[1] < Y_FASC ? [0.16, 0.19, 0.22] : concrete(p)),
    });
    mark('门面');

    // —— 店内 ——  全部自发光（亮着灯，不受外面的光影响）；从窗外斜着看进去，视线每深 1 米往左扫 0.64 米
    const IX0 = OX - 4, IZ = -4.6, FY = 0.15, CY = 2.75;
    // 商品颜色：大部分是暖白 / 米色，少数鲜艳的（红、绿）做点缀——参考图里的店内整体是亮暖白
    const GOODS = [PIG.white, PIG.paper, PIG.butter, PIG.cream, PIG.wheat, PIG.bone, PIG.white, PIG.butter, PIG.paper, PIG.mintHi, PIG.tan1, PIG.white, PIG.paper, PIG.butter, PIG.cream, PIG.salmon, PIG.red, PIG.greenHi, PIG.mint];
    const goods = (u, v, w, rows, seed, o = {}) => {             // 一排排货架：层板 + 高矮不一的商品
      const r = Math.floor(v * rows), fv = v * rows - r;
      const pw = (o.pw ?? 0.09) * (0.75 + 0.6 * hash(r, seed)), k = Math.floor((u * w) / pw), fu = (u * w) / pw - k;
      const top = 0.66 + 0.34 * hash(k * 3.1, r + seed);
      if (fv < 0.12) return o.shelf ?? [0.8, 0.75, 0.64];
      if (fv > 0.12 + 0.82 * top || fu < 0.06) return o.back ?? [0.97, 0.94, 0.84];
      return scale3(GOODS[Math.floor(hash(r * 7.31 + seed, k * 1.37) * GOODS.length)], 0.86 + 0.14 * hash(k * 9.1, seed));
    };
    slab(S, [(IX0 + X1) / 2, FY, IZ / 2], [1, 0, 0], [0, 0, -1], X1 - IX0, -IZ, {                    // 地面
      density: dens(1.8), color: () => [0, 0, 0],
      emissive: (p) => (fr(p[0] / 0.6) < 0.05 || fr(p[2] / 0.6) < 0.05 ? [0.78, 0.72, 0.58] : [0.9, 0.84, 0.7]),
    });
    slab(S, [(IX0 + X1) / 2, CY, IZ / 2], [1, 0, 0], [0, 0, 1], X1 - IX0, -IZ, {                     // 天花板 + 灯带
      density: dens(1.5), color: () => [0, 0, 0], emissive: (p) => (fr(p[0] / 1.5) < 0.12 ? [1, 0.98, 0.92] : [0.9, 0.87, 0.78]),
    });
    slab(S, [(IX0 + X1) / 2, (FY + CY) / 2, IZ], [1, 0, 0], [0, 1, 0], X1 - IX0, CY - FY, {          // 后墙：靠墙货架 + 墙上的饰带
      density: dens(2.0), color: () => [0, 0, 0],
      emissive: (p, u) => {
        const y = p[1] - FY;
        if (y > 2.3 && y < 2.45) return [0.3, 0.42, 0.36];
        return y > 0.2 && y < 2.25 ? goods(u, (y - 0.2) / 2.05, X1 - IX0, 7, 3.3) : [0.95, 0.9, 0.78];
      },
    });
    const gondola = (xa, xb, z, top, seed) => slab(S, [(xa + xb) / 2, (FY + top) / 2, z], [1, 0, 0], [0, 1, 0], xb - xa, top - FY, {   // 货架
      density: dens(2.2), color: () => [0, 0, 0], emissive: (p, u, v) => (p[1] > top - 0.06 ? [0.62, 0.58, 0.5] : goods(u, v, xb - xa, 6, seed)),
    });
    gondola(OX + 2.5, OX + 4.7, -1.5, 1.78, 11.1);
    gondola(OX + 5.4, OX + 9.8, -1.5, 1.78, 12.7);
    gondola(OX - 3.6, OX + 9.8, -3.0, 1.95, 21.9);
    box(S, {                                                                                    // 矮柜台
      c: [OX + 7.1, (FY + 0.95) / 2, -0.65], size: [4.2, 0.95 - FY, 0.6], faces: 'xXYzZ', density: dens(1.7), rnd, color: () => [0, 0, 0],
      emissive: (p, n) => (n[1] > 0.5 ? [0.92, 0.88, 0.78] : p[1] < FY + 0.12 ? [0.5, 0.47, 0.4] : [0.84, 0.78, 0.64]),
    });
    plate(S, [OX + 7.1, 1.09, -0.37], [1, 0, 0], [0, 1, 0], 4.1, 0.28, {                               // 柜台上的彩色盒子
      perPx: 2.2, color: () => [0, 0, 0], emissive: (p, u, v) => goods(u, v, 4.1, 1, 31.7, { pw: 0.2, shelf: [0.8, 0.75, 0.62], back: [0.86, 0.8, 0.66] }),
    });
    box(S, { c: [OX + 7.5, 1.1, -0.62], size: [0.42, 0.3, 0.34], faces: 'xXYzZ', density: dens(1.6), rnd, color: () => [0, 0, 0], emissive: [0.3, 0.29, 0.28] });   // 柜台上的深色收银机
    box(S, { c: [OX + 0.75, (FY + CY) / 2, -1.7], size: [0.42, CY - FY, 0.42], faces: 'xXZ', density: dens(1.6), rnd, color: () => [0, 0, 0], emissive: (p) => tinted([0.4, 0.78, 0.4], p, 0.06) });   // 绿柱
    plate(S, [OX + 5.5, 0.78, -0.3], [1, 0, 0], [0, 1, 0], 0.5, 0.7, {                                 // 窗边的小立牌
      color: () => [0, 0, 0], emissive: (p, u, v) => (Math.abs(u - 0.5) > 0.42 || v > 0.9 || v < 0.08 ? [0.55, 0.5, 0.42] : [0.97, 0.95, 0.9]),
    });
    mark('店内');

    // —— 左侧高墙 ——  退后半米，12 米高，大块混凝土板
    const LW0 = -17;
    const darkWall = (p) => {
      const seam = fr((p[1] - SW) / 1.7) < 0.02 || fr(p[0] / 2.6) < 0.012;
      let c = [0.15, 0.19, 0.24];                                                                 // 整面一个颜色：斑驳再少也会被调色板量化成一块块硬边色斑
      if (p[1] < SW + 0.35) c = mix3(c, [0.2, 0.23, 0.26], 0.5);                                 // 墙脚一道浅色踢脚
      if (seam) c = mix3(c, [0.04, 0.05, 0.07], 0.6);
      return c;
    };
    slab(S, [(LW0 + X0) / 2, (SW + 12) / 2, WALL_Z], [1, 0, 0], [0, 1, 0], X0 - LW0, 12 - SW, { density: dens(1.5), color: () => [0, 0, 0], emissive: (p) => wallEm(p, darkWall(p), 0.9) });   // 同样朝 +z，走解析自发光；增益 0.9：参考图里这面墙远端接近纯黑
    tube(S, { path: (s) => [-9.5, SW + s * 11.5, WALL_Z + 0.09], radius: 0.06, density: dens(1.6), rnd, color: (p) => tinted([0.17, 0.2, 0.23], p, 0.05) });   // 落水管
    mark('高墙');

    // —— 地面 ——  人行道（板缝）+ 路缘石 + 湿沥青（起伏的地方积水成洼）
    G.gloss = 0.45;
    // 水洼：中心 x, z；半径 rx, rz
    //   最后一个是路缘下面那一洼（门前那段，从路缘贴着到 z ≈ 2.6）：猫走在人行道上（z ≈ 0.75）时，
    //   它在路面水面里的镜像正好落在这条带子里（脚 → z ≈ 1.3，头 → z ≈ 2.6），整只猫都映得出来。
    //   人行道上的积水只能映出贴着地面的那一截（人行道只有 1.3 米深，再往上的镜像落到路缘外面去了）。
    const PUD_OLD = [[4.9, 3.2, 3.0, 1.5], [1.5, 3.3, 1.3, 0.6], [9.9, 2.6, 1.0, 0.5], [7.4, 4.6, 1.5, 0.7]];
    const PUD = [...PUD_OLD, [5.9, 1.97, 1.0, 0.76]];
    const dipOf = (list) => (x, z) => {
      let m = 0;
      for (const [cx, cz, rx, rz] of list) {
        const e = Math.hypot((x - cx) / rx, (z - cz) / rz) + (fbm(x * 1.1 + 5.3, z * 1.1 - 2.1, 3, 17) - 0.5) * 0.5;
        m = Math.max(m, 1 - smoothstep(0.55, 1.0, e));
      }
      return 0.045 * m;
    };
    const roadOf = (dip) => (x, z) => 0.01 * (fbm(x * 2.6, z * 2.6, 3, 9) - 0.5) * 2 - dip(x, z) + 0.003 * (vnoise(x * 38, z * 38, 4) - 0.5) * 2;
    const road = roadOf(dipOf(PUD));            // 真正铺出来的高度（含路缘下那一洼）
    const roadOld = roadOf(dipOf(PUD_OLD));      // 只用来算路面的泼溅密度，见下面
    const WATER_Y = -0.014;
    slab(G, [(LW0 + 12) / 2, SW, (WALL_Z + CURB) / 2], [1, 0, 0], [0, 0, -1], 12 - LW0, CURB - WALL_Z, {
      density: dens(1.7), mask: (p) => p[0] < X0 || p[2] > 0,
      color: (p) => {
        const j = fr(p[0] / 1.2) < 0.025 || fr((p[2] - CURB) / 0.65) < 0.04;
        let c = mix3([0.35, 0.36, 0.36], [0.28, 0.29, 0.3], smoothstep(0.4, 0.75, fbm(p[0] * 1.7 + 2.2, p[2] * 1.7 - 5.1, 3, 61)) * 0.7);
        if (p[2] > CURB - 0.17) c = [0.38, 0.39, 0.38];                                             // 路缘石
        if (j) c = mix3(c, [0.2, 0.21, 0.22], 0.6);
        return c;
      },
    });
    slab(G, [(LW0 + 12) / 2, SW / 2, CURB], [1, 0, 0], [0, 1, 0], 12 - LW0, SW, { density: dens(1.6), color: [0.5, 0.5, 0.49] });
    // 路面。密度按 roadOld 算、落点 / 法线 / 颜色按 road 算：
    //   密度跟着法线走，而法线是高度场算的——新加的那一洼会把这一圈的密度（进而每块的泼溅数、进而后面所有随机数）整体挪位，
    //   整幅画面的随机细节都会变。所以采样和密度仍用「不含新水洼」的路面，只在最后落点时把高度换成含新水洼的。
    {
      const w = 12 - LW0, d = 8.5 - CURB, e = 1e-3 * Math.max(w, d), density = dens(1.5, 9000, 0.1);
      const nOf = (h, x, z) => norm([h(x - e, z) - h(x + e, z), 2 * e, h(x, z - e) - h(x, z + e)]);
      const color = (p) => {
        const wet = 1 - smoothstep(WATER_Y, WATER_Y + 0.035, road(p[0], p[2]));                  // 挨着水洼的地面更湿更暗
        const agg = (vnoise(p[0] * 13, p[2] * 13, 71) - 0.5) * 0.08;
        const c = mix3([0.33, 0.34, 0.36], [0.22, 0.23, 0.25], smoothstep(0.35, 0.7, fbm(p[0] * 0.9 + 7.7, p[2] * 0.9, 3, 73)));
        return mix3([c[0] + agg, c[1] + agg, c[2] + agg], [0.09, 0.1, 0.12], wet * 0.6);
      };
      densityGrid(w * d, w / d, density, rnd,
        (u, v) => { const x = LW0 + u * w, z = CURB + v * d; return [[x, roadOld(x, z), z], nOf(roadOld, x, z)]; },
        (p, nr) => {
          const x = p[0], z = p[2], q = [x, road(x, z), z];
          G.put(q, nOf(road, x, z), color(q), COVER * Math.sqrt(1 / Math.max(1e-6, density(p, nr))));
        });
    }
    // 水洼：一张水平面，只铺在路面低于水面的地方（边缘由深度测试自然咬出来）
    W.water = true;
    heightfield(W, {
      x0: LW0, x1: 12, z0: CURB, z1: 8.5, density: dens(1.6, 9000, 0.1), rnd, h: () => WATER_Y,
      mask: (p) => road(p[0], p[2]) < WATER_Y - 0.002, color: () => [0.11, 0.13, 0.16],
    });
    // 雨水篦子
    box(S, { c: [9.1, 0.012, 1.62], size: [0.9, 0.03, 0.45], faces: 'xXyYZ', density: dens(2), rnd, color: (p) => (p[1] > 0.02 && fr((p[0] - 8.65) / 0.085) < 0.5 ? [0.02, 0.025, 0.03] : [0.2, 0.21, 0.22]) });
    mark('地面与水洼');

    // —— 自动贩卖机 ——  两台，亮着展示窗
    const vend = (cx, seed) => {
      const w = 1.05, h = 2.1, d = 0.8, zf = WALL_Z + d;
      box(S, { c: [cx, SW + h / 2, WALL_Z + d / 2], size: [w, h, d], faces: 'xXyYZ', density: dens(1.7), rnd, color: (p) => tinted(p[1] < SW + 0.12 ? [0.3, 0.32, 0.35] : [0.8, 0.81, 0.8], p, 0.04), emissive: (p) => (p[1] < SW + 0.12 ? null : [0.09, 0.09, 0.09]) });
      plate(S, [cx - 0.08, SW + 1.38, zf + 0.012], [1, 0, 0], [0, 1, 0], w - 0.28, 1.2, {
        perPx: 2.2, color: () => [0, 0, 0],
        emissive: (p, u, v) => {
          const r = Math.floor(v * 4), fv = v * 4 - r, k = Math.floor(u * 7), fu = u * 7 - k;
          if (fv < 0.12) return [0.62, 0.68, 0.7];
          if (fu < 0.1 || fu > 0.9 || fv > 0.86) return [0.9, 0.95, 0.97];
          return scale3(GOODS[Math.floor(hash(r * 3.7 + seed, k) * GOODS.length)], 0.9);
        },
      });
      plate(S, [cx + 0.22, SW + 0.36, zf + 0.012], [1, 0, 0], [0, 1, 0], 0.4, 0.4, { color: [0.1, 0.11, 0.13] });   // 投币 / 选货面板
      plate(S, [cx - 0.17, SW + 0.26, zf + 0.012], [1, 0, 0], [0, 1, 0], 0.48, 0.22, { color: [0.06, 0.07, 0.08] });  // 取货口
    };
    vend(-3.0, 1.7);
    vend(-0.94, 4.9);

    // —— 路灯 ——  灯杆立在路缘，顶部弯臂顺着街道方向探出去
    M.gloss = 0.35;
    tube(M, { path: polePath, radius: (s) => lerp(0.1, 0.055, s), density: dens(2), rnd, color: (p) => tinted([0.3, 0.32, 0.34], p, 0.04) });
    box(S, { c: lampC, size: [0.75, 0.1, 0.32], density: dens(2), rnd, color: [0.2, 0.22, 0.24], emissive: (p, n) => (n[1] < -0.5 ? [0.95, 0.98, 1] : null) });   // 灯头：朝下的面发光

    // —— 栏杆 ——  沿路缘一排
    const RX0 = 0, RX1 = 3.4, RZ = 1.1, RH = 0.8;
    for (const [y, r] of [[SW + RH, 0.024], [SW + RH * 0.52, 0.016]]) tube(M, { path: (s) => [lerp(RX0, RX1, s), y, RZ], radius: r, density: dens(2), rnd, color: [0.22, 0.23, 0.25] });
    for (let i = 0; i <= 10; i++) {
      const x = lerp(RX0, RX1, i / 10);
      tube(M, { path: (s) => [x, SW + s * RH, RZ], radius: i === 0 || i === 10 ? 0.03 : 0.011, density: dens(2), rnd, color: [0.22, 0.23, 0.25] });
    }

    // —— 自行车 ——  靠在栏杆上（越高的点越靠近栏杆）
    const BX0 = 1.95, BX1 = 2.94, WR = 0.32, BZ = 0.55;
    const lean = (p) => [p[0], p[1], p[2] + (p[1] - SW) * 0.3];
    const btube = (a, b, r, c) => tube(M, { path: (s) => lean([lerp(a[0], b[0], s), lerp(a[1], b[1], s), BZ]), radius: r, density: dens(2), rnd, color: c });
    const hubR = [BX0, SW + WR], hubF = [BX1, SW + WR], bb = [2.38, SW + 0.3], seat = [2.27, SW + 0.86], headT = [2.81, SW + 0.9], headB = [2.84, SW + 0.74];
    const FRAME = [0.1, 0.3, 0.18];
    for (const hx of [hubR, hubF]) {
      tube(M, { path: (s) => { const a = s * 6.2831853; return lean([hx[0] + Math.cos(a) * WR, hx[1] + Math.sin(a) * WR, BZ]); }, radius: 0.02, density: dens(2.2), rnd, color: [0.045, 0.05, 0.055] });   // 轮胎
      for (let k = 0; k < 6; k++) { const a = (k / 6) * 3.14159265; btube(hx, [hx[0] + Math.cos(a) * WR, hx[1] + Math.sin(a) * WR], 0.006, [0.3, 0.31, 0.32]); }   // 辐条
    }
    btube(bb, seat, 0.018, FRAME); btube([2.29, SW + 0.82], headT, 0.017, FRAME); btube(bb, headB, 0.02, FRAME);
    btube(bb, hubR, 0.013, FRAME); btube([2.28, SW + 0.8], hubR, 0.012, FRAME); btube(headB, hubF, 0.014, FRAME); btube(headB, headT, 0.022, FRAME);
    btube(seat, [2.24, SW + 1.0], 0.012, [0.2, 0.2, 0.2]);
    ellipsoid(M, { c: lean([2.21, SW + 1.02, BZ]), r: [0.13, 0.035, 0.07], density: dens(2), rnd, color: [0.05, 0.05, 0.055] });                 // 车座
    btube(headT, [2.78, SW + 1.04], 0.012, [0.2, 0.2, 0.2]);
    tube(M, { path: (s) => lean([2.78, SW + 1.04, BZ + (s - 0.5) * 0.5]), radius: 0.012, density: dens(2), rnd, color: [0.2, 0.2, 0.2] });         // 车把
    box(S, { c: lean([3.05, SW + 0.93, BZ]), size: [0.3, 0.22, 0.36], density: dens(1.8), rnd, color: (p) => tinted([0.55, 0.48, 0.38], p, 0.08, 40) });   // 车筐
    mark('贩卖机与街道家具');

    // —— 发光 ——  路灯光晕、招牌柔光（加法混合，不写深度）
    for (let i = 0; i < 46; i++) {
      const a = rnd() * 6.2831853, r = rnd() * 0.8;
      GL.put([lampC[0] + Math.cos(a) * r, lampC[1] - 0.1 + Math.sin(a) * r * 0.7, lampC[2] + (rnd() - 0.5) * 0.5], [0, 1, 0], [0, 0, 0], 0.4 + rnd() * 0.9, { emissive: scale3([0.8, 0.95, 1], 0.014), amp: 0.1, phase: rnd() });
    }
    for (let i = 0; i < 70; i++) {
      GL.put([lerp(SX0, X1, rnd()), lerp(Y_FASC, Y_SIGN, rnd()), SZ + 0.15], [0, 1, 0], [0, 0, 0], 0.5 + rnd() * 0.7, { emissive: scale3(PIG.white, 0.01), amp: 0.1, phase: rnd() });
    }
    for (let i = 0; i < 90; i++) {                             // 窗里漏出来的柔光
      const b = BAYS[Math.floor(rnd() * 4)];
      GL.put([lerp(b[0], b[1], rnd()), lerp(Y_TILE, SHUT_Y[0], rnd()), 0.25], [0, 1, 0], [0, 0, 0], 0.6 + rnd() * 0.9, { emissive: scale3(PIG.paper, 0.012), amp: 0.1, phase: rnd() });
    }

    S.trim(); G.trim(); W.trim(); M.trim();        // 把多分配的容量还给内存
    mark('光晕');

    // —— 黑猫 ——
    // 三版实现，?cat= 切换（见文件开头）：2.5D 精灵图版（默认）、模型版（?cat=model2，真 3D）和之前的平面精灵图版（?cat=sprite-old）。
    // 共同点：
    //   · 全部自发光、反照率 0：烘焙光照是按位置算的，猫走了就错了；黑猫在夜里本来也是一个剪影
    //   · noCast：不进遮挡图。遮挡图只在建场景时算一次，猫进了图就会在起点留下一个不动的影子
    //   · 路线：从画面右缘外走到左缘外；过自行车那一段（x 0.6–3.6）挪到自行车和栏杆之间
    //   · 脚的影子是一小片贴地的深色椭圆（同样是自发光，跟着猫走）
    // update 里按走过的距离换帧、改 pos / nrm / 半径，再 sync()。
    const CAT_X0 = 10.4, CAT_X1 = -9.9;              // 画面右缘外 → 左缘外
    const CAT_T0 = CAT_X0 - 5.4;                     // t = 0 时正走到门口
    const squeeze = (x) => smoothstep(4.6, 3.6, x) - smoothstep(0.6, -0.4, x);   // 1 = 正在自行车和栏杆之间
    const PARK = [0, -999, 0];                       // 这一帧用不到的泼溅：挪到地底深处
    const C2F = norm([view.target[0] - view.pos[0], view.target[1] - view.pos[1], view.target[2] - view.pos[2]]);   // 镜头朝向
    const depthOf = (p) => (p[0] - view.pos[0]) * C2F[0] + (p[1] - view.pos[1]) * C2F[1] + (p[2] - view.pos[2]) * C2F[2];

    // 模型版（真 3D）：tools/glb-to-frames.mjs 把一只带骨骼的猫采成 16 帧 × 约 5200 个泼溅（每一帧都是同一批点——同一个三角形 + 同一组重心坐标——
    // 所以帧间可以插值，腿是连续摆的），外加两只眼睛每帧的位置。
    //   · D = CATM2（?cat=model2）：models/jtoastie-cat-2024.glb，作者 J-Toastie，Poly Pizza https://poly.pizza/m/8GJbfM8R1A ，许可 CC-BY 3.0。
    //     模型没有动画，走路是脚本用它的骨骼合成的步态（--gait walk）。署名按用户要求只写在这个文件和 cat-model2.js 的注释里，页面不显示。
    //   · D = CATM（?cat=old）：models/quaternius-cat-2023.glb，作者 Quaternius，https://poly.pizza/m/qKICY6xla2 ，许可 CC0。
    const catModel = (D) => {
      const K = D.frames, M = D.splats, BLOB_N = 80;
      const b64 = (s, T) => { const bin = atob(s), u8 = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i); return new T(u8.buffer); };
      const CMP = b64(D.pos, Float32Array), CMN = b64(D.nrm, Int8Array), CME = b64(D.eyePos, Float32Array), CMEN = b64(D.eyeNrm, Int8Array);
      const C = new SplatSet(M + 2 + BLOB_N);
      C.noCast = true;
      // 颜色按法线分两档：朝上的面给一条略亮的边（走到暗墙那一段，剪影还能和背景分开），其余是墨色
      for (let n = 0; n < M; n++) {
        const ny = CMN[n * 3 + 1] / 127;
        C.put(PARK, [CMN[n * 3] / 127, ny, CMN[n * 3 + 2] / 127], [0, 0, 0], 0.012, { emissive: ny > 0.6 ? PIG.teal0 : PIG.ink });
      }
      // 眼睛：每只一颗半径 1.6 像素的泼溅（着色器按半径取整，画成 2×2 像素的块）。
      // 只画一个像素的话，中值滤波会把它当孤立噪点吃掉；2×2 的四个像素互为邻居，留得住。半径按猫到镜头的视深现算
      for (let e = 0; e < 2; e++) C.put(PARK, [0, 0, 1], [0, 0, 0], 0.02, { emissive: scale3(PIG.greenHi, 0.85) });
      const blob = [];
      for (let n = 0; n < BLOB_N; n++) {             // 脚下的影子：沿猫身 0.5 米 × 垂直猫身 0.24 米的椭圆，向日葵排布
        const a = n * 2.39996323, r = Math.sqrt((n + 0.5) / BLOB_N);
        blob.push([-0.06 + Math.cos(a) * r * 0.25, Math.sin(a) * r * 0.12]);
        C.put(PARK, [0, 1, 0], [0, 0, 0], 0.03, { emissive: PIG.night });
      }
      C.trim();
      const CYCLE = 0.8, SPEED = D.stride / CYCLE;          // 一个步态周期 0.8 秒；速度 = 步幅 ÷ 周期，脚不打滑
      const update = (t) => {
        const span = CAT_X0 - CAT_X1, d = (((t * SPEED + CAT_T0) % span) + span) % span, x = CAT_X0 - d, z = 0.75 + 0.15 * squeeze(x);
        const ph = (d / D.stride) * K, f0 = Math.floor(ph) % K, f1 = (f0 + 1) % K, w = ph - Math.floor(ph), pos = C.pos, nrm = C.nrm;
        for (let n = 0; n < M; n++) {
          const a = (f0 * M + n) * 3, b = (f1 * M + n) * 3, k = n * 3;
          pos[k] = x + CMP[a] + (CMP[b] - CMP[a]) * w; pos[k + 1] = SW + CMP[a + 1] + (CMP[b + 1] - CMP[a + 1]) * w; pos[k + 2] = z + CMP[a + 2] + (CMP[b + 2] - CMP[a + 2]) * w;
        }
        // 半径跟着视距走：采样间距折合几个像素，泼溅就画成几像素的块（着色器：kMaj = floor(1.2·r/px + 0.5)），不露底
        const px = view.pix * depthOf([x, SW + 0.3, z]), blk = Math.max(1, Math.ceil(D.spacing / px - 0.05));
        C.rad.fill((px * (blk - 0.3)) / 1.2 / 1.13, 0, M);
        for (let e = 0; e < 2; e++) {
          const k = (M + e) * 3, a = (e * K + f0) * 3, b = (e * K + f1) * 3, q = [0, 1, 2].map((i) => CME[a + i] + (CME[b + i] - CME[a + i]) * w), nn = [CMEN[a] / 127, CMEN[a + 1] / 127, CMEN[a + 2] / 127];
          // 朝外挪 4 厘米：共面泼溅之间有 0–3 厘米的随机深度（着色器里的 uJitter），不挪的话眼睛会和落在同一像素上的毛抢深度
          pos[k] = x + q[0] + nn[0] * 0.04; pos[k + 1] = SW + q[1] + nn[1] * 0.04; pos[k + 2] = z + q[2] + nn[2] * 0.04;
          nrm[k] = nn[0]; nrm[k + 1] = nn[1]; nrm[k + 2] = nn[2];
          C.rad[M + e] = (1.6 * view.pix * depthOf([pos[k], pos[k + 1], pos[k + 2]])) / 1.13;
        }
        for (let n = 0; n < BLOB_N; n++) { const k = (M + 2 + n) * 3; pos[k] = x + blob[n][0]; pos[k + 1] = SW + 0.015; pos[k + 2] = z + blob[n][1]; }
        C.sync();
      };
      return { set: C, update };
    };

    // 平面精灵图版（?cat=sprite-old）：design/cat-walk-sheet-cut.png（八帧）经 tools/sprite-to-frames.mjs 栅格化成 cat-frames.js：一格一个泼溅。
    //   · 猫身是一张平面（不是永远朝向镜头的公告板）：平时相对门面偏 30°，从默认机位看过去几乎是正侧面；
    //     过自行车那一段收到 12°——平面在 z 向只占 ±0.19 米，才钻得过去
    //   · 背上一条略亮的边（每列最上面两格）
    const catSprite = () => {
      const C = new SplatSet(1024);
      C.noCast = true;
      const CAT_CELL = 0.68 / CAT.span;                // 一格 1.48 厘米：鼻尖到尾尖 0.68 米
      const CAT_SPEED = 0.55, CAT_STRIDE = 0.62;       // 每秒 0.55 米；一个完整步态走 0.62 米（八帧）
      const rims = CAT.frames.map((f) => {             // 背上的亮边：每一列最上面两格（再上面一格是空的）
        const has = new Set(f.cells.map((c) => c[0] + ',' + c[1]));
        const out = [];
        for (const [i, j] of f.cells) if (!has.has(i + ',' + (j - 1))) { out.push([i, j]); if (has.has(i + ',' + (j + 1))) out.push([i, j + 1]); }
        return out;
      });
      const CAT_BODY = Math.max(...CAT.frames.map((f) => f.cells.length)), CAT_RIM = Math.max(...rims.map((r) => r.length));
      const CAT_EYE = CAT_BODY, CAT_RIM0 = CAT_BODY + 1, CAT_BLOB = CAT_RIM0 + CAT_RIM, BLOB_N = 48;
      for (let n = 0; n < CAT_BODY; n++) C.put(PARK, [0, 0, 1], [0, 0, 0], CAT_CELL * 1.15, { emissive: PIG.ink });
      C.put(PARK, [0, 0, 1], [0, 0, 0], 0.02, { emissive: scale3(PIG.greenHi, 0.85) });
      for (let n = 0; n < CAT_RIM; n++) C.put(PARK, [0, 0, 1], [0, 0, 0], CAT_CELL * 1.15, { emissive: PIG.teal0 });
      const blob = [];
      for (let n = 0; n < BLOB_N; n++) {               // 脚下的影子：沿猫身 0.42 米 × 垂直猫身 0.17 米的椭圆，向日葵排布
        const a = n * 2.39996323, r = Math.sqrt((n + 0.5) / BLOB_N);
        blob.push([-0.07 + Math.cos(a) * r * 0.21, Math.sin(a) * r * 0.085]);
        C.put(PARK, [0, 1, 0], [0, 0, 0], 0.03, { emissive: PIG.night });
      }
      C.trim();
      const update = (t) => {
        const span = CAT_X0 - CAT_X1, d = (((t * CAT_SPEED + CAT_T0) % span) + span) % span;
        const x = CAT_X0 - d, fi = Math.floor(d / (CAT_STRIDE / 8)) % CAT.frames.length, cells = CAT.frames[fi].cells, rim = rims[fi];
        const s = squeeze(x), z = 0.75 + 0.15 * s, tilt = ((30 - 18 * s) * Math.PI) / 180;
        const cr = [Math.cos(tilt), 0, -Math.sin(tilt)], cn = [Math.sin(tilt), 0, Math.cos(tilt)];   // 猫身平面的「向右」和法线（朝向机位）
        const pos = C.pos, nrm = C.nrm;
        // 眼睛和亮边朝机位挪 3.4 厘米：共面泼溅之间有 0–3 厘米的随机深度（着色器里的 uJitter），
        // 不挪的话它们会和落在同一像素上的毛抢深度。沿着视线挪，画面上不偏
        const toward = (k, p) => {
          const dx = CAM[0] - p[0], dy = CAM[1] - p[1], dz = CAM[2] - p[2], L = Math.hypot(dx, dy, dz);
          pos[k] = p[0] + (dx / L) * 0.034; pos[k + 1] = p[1] + (dy / L) * 0.034; pos[k + 2] = p[2] + (dz / L) * 0.034;
          nrm[k] = cn[0]; nrm[k + 1] = cn[1]; nrm[k + 2] = cn[2];
        };
        for (let n = 0; n < CAT_BODY; n++) {
          const k = n * 3;
          if (n >= cells.length) { pos[k + 1] = -999; continue; }
          const u = (cells[n][0] - CAT.cols / 2 + 0.5) * CAT_CELL, v = (CAT.rows - 0.5 - cells[n][1]) * CAT_CELL;
          pos[k] = x + cr[0] * u; pos[k + 1] = SW + v; pos[k + 2] = z + cr[2] * u;
          nrm[k] = cn[0]; nrm[k + 1] = cn[1]; nrm[k + 2] = cn[2];
        }
        for (let n = 0; n < CAT_RIM; n++) {
          if (n >= rim.length) { pos[(CAT_RIM0 + n) * 3 + 1] = -999; continue; }
          const u = (rim[n][0] - CAT.cols / 2 + 0.5) * CAT_CELL, v = (CAT.rows - 0.5 - rim[n][1]) * CAT_CELL;
          toward((CAT_RIM0 + n) * 3, [x + cr[0] * u, SW + v, z + cr[2] * u]);
        }
        const e = CAT.frames[fi].eyes[0], ke = CAT_EYE * 3;
        if (e) {
          const u = (e[0] - CAT.cols / 2) * CAT_CELL, v = (CAT.rows - e[1]) * CAT_CELL;
          const p = [x + cr[0] * u, SW + v, z + cr[2] * u];
          toward(ke, p);
          C.rad[CAT_EYE] = (1.6 * view.pix * depthOf(p)) / 1.13;      // 着色器里半径先乘 1.13，再按 1.2·r/px 取整成像素块
        } else pos[ke + 1] = -999;
        for (let n = 0; n < BLOB_N; n++) {
          const k = (CAT_BLOB + n) * 3, u = blob[n][0], v = blob[n][1];
          pos[k] = x + cr[0] * u + cn[0] * v; pos[k + 1] = SW + 0.015; pos[k + 2] = z + cr[2] * u + cn[2] * v;
        }
        C.sync();
      };
      return { set: C, update };
    };
    // 2.5D 精灵图版（?cat=sprite）：design/cat-walk-sheet2.png（用户生成的黑猫剪影，八帧）经 tools/sprite-to-25d.mjs 挤出厚度成 cat-sprite25.js。
    //   · 每一格沿厚度方向铺了若干层泼溅：躯干最厚约 ±7 厘米，远侧腿和远侧耳朵整体在后 4.5 厘米（参考图里它们本来就是灰的）——
    //     转到斜前方 / 斜后方看到的是一只带体积的猫，不是一张纸；转到正前 / 正后是压扁的侧影
    //   · 帧序 3 → 2 → 1（一个完整步态的三个相位），每帧时长按相位差分配（0.37 / 0.13 / 0.5），一个循环走 0.38 米
    //   · 眼睛在两侧各一颗；近侧那颗在头的表面外一点，被另一侧的毛挡住的那颗看不见
    const catSprite25 = () => {
      const FR = CAT25.frames, NF = FR.length, CELL = CAT25.cell;
      const DUR = CAT25.dur || FR.map(() => 1 / NF);
      const off = []; let total = 0;
      for (const f of FR) { off.push(total); total += f.n; }
      const EYE0 = total, BLOB0 = EYE0 + 2, BLOB_N = 48;
      const C = new SplatSet(total + 2 + BLOB_N);
      C.noCast = true;
      // 三档颜色：墨色（身体、近侧腿）· 背上一条略亮的边 · 远侧腿略亮一档（参考图里远侧腿就是灰的）
      for (const f of FR) for (let q = 0; q < f.n; q++) {
        const k = f.s[q * 4 + 3];
        C.put(PARK, [0, 0, 1], [0, 0, 0], CELL * 1.15, { emissive: k === 2 ? PIG.navy : k === 1 ? PIG.teal0 : PIG.ink });
      }
      for (let e = 0; e < 2; e++) C.put(PARK, [0, 0, 1], [0, 0, 0], 0.02, { emissive: scale3(PIG.greenHi, 0.85) });
      const blob = [];
      for (let n = 0; n < BLOB_N; n++) {             // 脚下的影子：沿猫身 0.46 米 × 垂直猫身 0.22 米的椭圆，向日葵排布
        const a = n * 2.39996323, r = Math.sqrt((n + 0.5) / BLOB_N);
        blob.push([-0.06 + Math.cos(a) * r * 0.23, Math.sin(a) * r * 0.11]);
        C.put(PARK, [0, 1, 0], [0, 0, 0], 0.03, { emissive: PIG.night });
      }
      C.trim();
      const STRIDE = 0.38, SPEED = STRIDE / 0.8;      // 一个步态 0.8 秒走 0.38 米（约 25 格，和支撑腿在画面里后扫的格数对得上），每秒 0.475 米
      const update = (t) => {
        const span = CAT_X0 - CAT_X1, d = (((t * SPEED + CAT_T0) % span) + span) % span, x = CAT_X0 - d;
        let cyc = (d / STRIDE) % 1, fi = 0;           // 这一圈走到哪一帧：按每帧的时长占比切
        while (fi < NF - 1 && cyc >= DUR[fi]) { cyc -= DUR[fi]; fi++; }
        const s = squeeze(x), z = 0.75 + 0.15 * s, tilt = ((30 - 18 * s) * Math.PI) / 180;
        const cr = [Math.cos(tilt), 0, -Math.sin(tilt)], cn = [Math.sin(tilt), 0, Math.cos(tilt)];   // 猫身的「向右」和「朝镜头」（和旧平面版同一套朝向）
        const pos = C.pos, nrm = C.nrm;
        for (let f = 0; f < NF; f++) {                // 三帧的泼溅都在集合里，只摆当前这一帧，其余挪到地底
          const F = FR[f], base = off[f];
          for (let q = 0; q < F.n; q++) {
            const k = (base + q) * 3;
            if (f !== fi) { pos[k + 1] = -999; continue; }
            const u = F.s[q * 4] * CELL, v = F.s[q * 4 + 1] * CELL, w = F.s[q * 4 + 2] * CELL;
            pos[k] = x + cr[0] * u + cn[0] * w; pos[k + 1] = SW + v; pos[k + 2] = z + cr[2] * u + cn[2] * w;
            nrm[k] = cn[0]; nrm[k + 1] = cn[1]; nrm[k + 2] = cn[2];
          }
        }
        const e = FR[fi].eye;
        for (let q = 0; q < 2; q++) {
          const k = (EYE0 + q) * 3;
          if (!e) { pos[k + 1] = -999; continue; }
          const u = e[0] * CELL, v = e[1] * CELL, w = e[2] * CELL * (q ? -1 : 1);   // q = 0 近侧，1 远侧
          const p = [x + cr[0] * u + cn[0] * w, SW + v, z + cr[2] * u + cn[2] * w];
          // 朝镜头挪：共面泼溅之间有 0–3 厘米的随机深度（着色器里的 uJitter），不挪的话眼睛会和落在同一像素上的毛抢深度。
          // 斜着看时还要多挪：毛的像素块是以它自己的投影为中心的，斜着看时旁边那几块毛比眼睛所在的面更靠近镜头
          // （最多近 1.5 个像素 × tan 夹角），不多挪就被它们盖住。沿着视线挪，画面上的位置不变。
          // view.eye 是这一帧的相机位置（外壳每帧更新）：拖拽转视角时，眼睛跟着镜头走，不再停在默认机位的方向上
          const E = view.eye || view.pos, dx = E[0] - p[0], dy = E[1] - p[1], dz = E[2] - p[2], L = Math.hypot(dx, dy, dz);
          const c = ((dx * cn[0] + dz * cn[2]) / L) * (q ? -1 : 1);           // 视线和这一侧法线的夹角余弦（> 0 = 这一侧朝着镜头）
          const tanT = c > 0.05 ? Math.sqrt(1 - c * c) / c : 20;
          const off = Math.min(0.12, 0.034 + 1.5 * view.pix * L * tanT);
          pos[k] = p[0] + (dx / L) * off; pos[k + 1] = p[1] + (dy / L) * off; pos[k + 2] = p[2] + (dz / L) * off;
          // 眼睛正对镜头（法线 = 朝相机的方向）：跟着猫身平面走的话，斜着看时像素块会被压成 2×1，中值滤波把它当孤立噪点吃掉
          nrm[k] = dx / L; nrm[k + 1] = dy / L; nrm[k + 2] = dz / L;
          C.rad[EYE0 + q] = (1.6 * view.pix * L) / 1.13;      // 半径按到镜头的距离算（默认机位下和原来的视深只差 3%，像素块大小不变）；着色器里半径先乘 1.13，再按 1.2·r/px 取整成像素块
        }
        for (let n = 0; n < BLOB_N; n++) {
          const k = (BLOB0 + n) * 3, u = blob[n][0], v = blob[n][1];
          pos[k] = x + cr[0] * u + cn[0] * v; pos[k + 1] = SW + 0.015; pos[k + 2] = z + cr[2] * u + cn[2] * v;
        }
        C.sync();
      };
      return { set: C, update };
    };
    const cat = CAT_MODE === 'old' ? catModel(CATM) : CAT_MODE === 'model2' ? catModel(CATM2) : CAT_MODE === 'sprite' ? catSprite25() : CAT_MODE === 'sprite-old' ? catSprite() : null;
    if (cat) cat.update(0);

    // —— 光 ——  烘焙进每个泼溅的颜色里
    return {
      solid: cat ? [S, G, W, M, cat.set] : [S, G, W, M],
      glow: [GL],
      update: cat ? cat.update : undefined,
      // 水洼：静水、小波纹；倒影那一遍全画（默认），倒影里的门面才干净
      // distort：波纹把倒影推开多远（屏幕 uv，横 / 纵）。原来是 [0.01, 0.035]——纵向典型 ±18 像素，
      //   比猫的倒影（约 24 像素高）还大，倒影被撕成几块。调小到 [0.004, 0.01] 后小东西的倒影才成形；
      //   波面的明暗带和灯的碎高光跟着 ripple 走，不受影响。
      water: { y: WATER_Y, reflect: 0.5, gain: 0.9, band: 0.5, crest: 0.04, spec: 0.4, ripple: [0.015, 1.5, 0.5], distort: [0.004, 0.01] },
      light: {
        lights: [
          // 店内的灯：放在玻璃里面，光只能从窗洞里漏出来（投影会把窗台、立柱、卷帘的影子投到人行道上）
          // 店内灯只负责漏到人行道上的那点暖光：太亮了人行道就成了一片米色（参考图里是暗青灰），所以压到 0.4 倍，只在门口留一盏强的
          ...[1.4, 3.0, 4.6, 6.0, 7.6, 9.4].map((x) => ({ p: [x + OX, 2.05, -0.5], color: x === 4.6 ? [0.46, 0.39, 0.28] : [0.22, 0.185, 0.135], radius: 10 })),
          LAMP,
          { p: [-3.0, 1.2, WALL_Z + 1.05], color: [0.42, 0.52, 0.58], radius: 3.2 },                          // 贩卖机
          { p: [-0.94, 1.2, WALL_Z + 1.05], color: [0.42, 0.52, 0.58], radius: 3.2 },
          FILL,
        ],
        ambient: AMBIENT, wrap: 0.4, sky: [0.03, 0.05, 0.08],
        specular: { env: [0.1, 0.14, 0.2], shininess: 5 },                                                   // 湿地面：低锐度 = 一大片泛光
        shadows: { res: 0.12, soft: true, ao: 0.3 },
      },
      stats: () => ({ parts }),
    };
  },
};
