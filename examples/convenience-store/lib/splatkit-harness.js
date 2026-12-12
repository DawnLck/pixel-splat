// 固定外壳：渲染器、尺寸 / 像素倍率、渲染循环、抓帧钩子、界面。
// 场景只管「长什么样」（scene.js），这里管「怎么跑」。换画风只改 scene.js，不用碰这个文件。
//
// 网址参数：
//   ?capture            不装界面、不跑实时循环，只按固定时钟出帧（抓帧脚本用）
//   ?size=1920x1080     固定画布尺寸（配合 capture 就是成片尺寸）
//   ?aspect=9:16        固定画幅，按窗口等比缩放、居中
//   ?scale=2            像素倍率（内部渲染分辨率 = 屏幕 ÷ 倍率）；1 2 3 4 6，不给 = 自动
//   ?view=refl          只看倒影纹理（镜像那一遍画出了什么；水面调不对时用它）
//   ?strength= &gap= &edge= &far=   抖动四个量     ?gain=  量化前的曝光
//   ?detail=0.3..6      泼溅密度倍率（场景自己决定怎么用）   ?t= 起始时间（秒）   ?hud=0  不装界面
//   ?snap=0             关掉像素吸附（每个泼溅画成圆盘而不是像素块；对比用）
//   ?water=0            关掉水面（倒影通道 + 逐像素水面着色；对比用）
//   ?idle=0             关掉按需渲染（画面没变就不重画；对比用）
//   ?median=0..3        中值滤波跑几遍（默认 1；针孔多的时候 2 试试）
import * as THREE from 'three';
import { SplatRenderer, buildOccluders } from './splatkit-core.js';
import { Resolve, DITHER_DEFAULTS, DITHER_MAX, DITHER_BAND } from './splatkit-resolve.js';
import { OrbitRig, applyPose, clampPose } from './splatkit-camera.js';
import { makePalette, hex } from './splatkit-palette.js';
import { norm, cross3 } from './splatkit-shape.js';
import { Sky } from './splatkit-sky.js';
import { clamp } from './splatkit-noise.js';

const SCALES = [1, 2, 3, 4, 6];     // 整数倍放大时每个像素块一样大，画面才干净；1 = 最细，屏幕上已经没有像素块了
const VIEW_NAMES = { beauty: '成片', refl: '倒影' };

const qs = new URLSearchParams(location.search);
const CAPTURE = qs.has('capture');
const SIZE = (qs.get('size') || '').split('x').map(Number);
const ASPECT = qs.get('aspect') ? qs.get('aspect').split(':').map(Number) : null;
const DETAIL = clamp(+qs.get('detail') || 1, 0.05, 8);

// —— 界面（没有底板、圆角、阴影，字靠一圈暗晕托出来；鼠标不动 2.4 秒自动隐去）——
const CSS = `
  html, body { margin: 0; height: 100%; overflow: hidden; background: #05060a; }
  canvas { display: block; position: absolute; touch-action: none; cursor: grab; image-rendering: pixelated; }
  canvas.drag { cursor: grabbing; }
  .pk-hud { position: fixed; z-index: 10; left: 22px; top: 18px; pointer-events: none; transition: opacity .5s ease; user-select: none;
            font: 400 13px/1.5 "Songti SC", "STSong", "Noto Serif CJK SC", Georgia, serif; letter-spacing: .12em; color: rgba(214,232,245,.66);
            text-shadow: 0 0 1px rgba(4,5,11,.95), 0 0 3px rgba(4,5,11,.9), 0 0 8px rgba(4,5,11,.7); }
  .pk-hud b { font-weight: 400; color: rgba(214,232,245,.95); }
  .pk-ctl { position: fixed; z-index: 10; left: 0; right: 0; bottom: 0; padding: 0 22px 20px; pointer-events: none; transition: opacity .5s ease;
            font: 500 11px/1.6 -apple-system, "SF Pro Text", "PingFang SC", system-ui, sans-serif; letter-spacing: .08em; color: rgba(214,232,245,.55);
            text-shadow: 0 0 1px rgba(4,5,11,.95), 0 1px 2px rgba(4,5,11,.8), 0 0 7px rgba(4,5,11,.6); }
  .pk-ctl span { pointer-events: auto; cursor: pointer; }
  .pk-ctl span:hover { color: rgba(214,232,245,.95); }
  body.pk-idle .pk-hud, body.pk-idle .pk-ctl { opacity: 0; }
  body.pk-idle canvas { cursor: none; }
  .pk-boot { position: fixed; z-index: 20; inset: 0; display: grid; place-items: center; background: #05060a; transition: opacity 1s ease; pointer-events: none;
             font: 14px/1 "Songti SC", "STSong", "Noto Serif CJK SC", Georgia, serif; letter-spacing: .5em; color: #7fb4e0; }
  .pk-boot.off { opacity: 0; }
`;

export async function startHarness(scene, opts = {}) {
  const $ = (id) => document.getElementById(id);
  let canvas = $('c');
  if (!canvas) { canvas = document.createElement('canvas'); canvas.id = 'c'; document.body.appendChild(canvas); }
  let boot = $('boot');
  if (!boot) { boot = document.createElement('div'); boot.className = 'pk-boot'; boot.textContent = '生成中'; document.body.appendChild(boot); }
  boot.className = 'pk-boot';
  const style = document.createElement('style');
  style.textContent = CSS;
  document.head.appendChild(style);

  THREE.ColorManagement.enabled = false;   // 全流程在 sRGB 数值空间里工作，调色板颜色直出

  let renderer;
  try {
    renderer = new THREE.WebGLRenderer({ canvas, antialias: false, alpha: false, powerPreference: 'high-performance', preserveDrawingBuffer: CAPTURE });
  } catch (e) {
    boot.textContent = '这台设备不支持 WebGL2';
    throw e;
  }
  renderer.setPixelRatio(1);
  renderer.autoClear = false;              // 几个集合共用一张深度图，只能手动清一次

  // ———————————————————————————— 机位与尺寸 ————————————————————————————
  // 场景生成之前就要量好：密度是按「屏幕上每个像素落几个泼溅」算的（见下面的 view）。
  const base = { pos: [0, 4, 12], target: [0, 1, 0], fov: 40, swing: 1, ...(scene.camera || {}) };
  let scaleIdx = qs.has('scale') && SCALES.includes(+qs.get('scale')) ? SCALES.indexOf(+qs.get('scale')) : -1;   // -1 = 自动
  let scale = 2;
  let devW = 2, devH = 2, cssW = 2, cssH = 2, lowW = 2, lowH = 2;
  function measure() {
    if (CAPTURE && SIZE[0]) { cssW = SIZE[0]; cssH = SIZE[1]; }
    else {
      const W = window.innerWidth, H = window.innerHeight;
      if (ASPECT) { const k = Math.min(W / ASPECT[0], H / ASPECT[1]); cssW = Math.max(2, Math.round(ASPECT[0] * k)); cssH = Math.max(2, Math.round(ASPECT[1] * k)); }
      else { cssW = W; cssH = H; }
    }
    const dpr = CAPTURE ? 1 : Math.min(window.devicePixelRatio || 1, 2);
    devW = Math.max(2, Math.round(cssW * dpr));
    devH = Math.max(2, Math.round(cssH * dpr));
    // 内部分辨率 = 屏幕尺寸 / 整数渲染倍率。自动档取「能把内部短边压到 640 以内」的最小倍率（只在 2–6 里挑，×1 太细）。
    const short = Math.min(devW, devH);
    const auto = SCALES.find((s) => s >= 2 && short / s <= 640) || SCALES[SCALES.length - 1];
    scale = scaleIdx >= 0 ? SCALES[scaleIdx] : auto;
    lowW = Math.max(32, Math.round(devW / scale));
    lowH = Math.max(32, Math.round(devH / scale));
  }
  measure();

  // 交给场景的「视口信息」：按屏幕像素分配密度全靠它。
  //   view.density(p, perPx, n, off, cap) → 要让屏幕上每个像素落 perPx 个泼溅，这个点需要多少密度（每世界单位²）
  //   view.perPx(p, density, n) → 反过来：按这个密度铺，这里每像素会落几个泼溅
  //   view.inView(p) → 当前机位（含自动摇摆的余量）看不看得见这个点
  // 一个像素在这个面上盖住的世界面积 = (像素尺寸 × 视深)² / |n·v|：斜着看的面（地面、海面）一个像素盖住的面积大，密度就该低。
  // 三处「省着用」的地方（都是按当前机位算的，拖动视角转过去看会粗一些，但不会空）：
  //   · 画面外的点只铺 off 倍（默认 view.offScreen = 0.25）：镜头底下那种地方按正常密度铺要几百万个泼溅，一个像素都占不到；
  //   · 背对镜头的面只铺 view.backFace 倍（默认 0.35）：塔、石头、房子有一半的面永远看不见；
  //   · cap 是密度上限：贴到镜头跟前时别把内存吃光。
  const fwd = (() => {
    const d = [base.target[0] - base.pos[0], base.target[1] - base.pos[1], base.target[2] - base.pos[2]];
    const l = Math.hypot(d[0], d[1], d[2]) || 1;
    return [d[0] / l, d[1] / l, d[2] / l];
  })();
  const right = norm(cross3(fwd, [0, 1, 0])), up = cross3(right, fwd);
  const pixAt1 = (2 * Math.tan((base.fov * Math.PI) / 360)) / lowH;   // 视深为 1 处，一个低分辨率像素的世界尺寸
  const tanY = Math.tan((base.fov * Math.PI) / 360), tanX = tanY * (devW / devH);
  const footprint = (p, n) => {
    const dx = p[0] - base.pos[0], dy = p[1] - base.pos[1], dz = p[2] - base.pos[2];
    // 视深：正常用沿视线的深度；镜头背后的点深度是负的，按「到镜头的距离 × 0.35」算——
    // 直接夹到 0.5 的话，背后整片区域都会被当成「贴在镜头跟前」而铺满上限密度（海面就是这么吃掉两百万泼溅的）
    const depth = Math.max(dx * fwd[0] + dy * fwd[1] + dz * fwd[2], 0.35 * Math.hypot(dx, dy, dz), 0.5);
    let c = 1;
    if (n) c = Math.max(0.2, Math.abs(n[0] * dx + n[1] * dy + n[2] * dz) / (Math.hypot(dx, dy, dz) || 1e-6));
    return ((pixAt1 * depth) ** 2) / c;
  };
  // 余量：自动摇摆左右 ±14°、俯仰 ±3°、距离呼吸 ±7%——按这个余量，画面外的点只铺 1/4 密度，转过去看才不会明显变粗。
  // 场景写 camera.margin = [mx, my] 可以改（默认 [1.65, 1.25]）。只有确定机位不会动（swing: 0，而且不打算手动环绕）
  // 才值得收紧到 [1, 1]：画面外的泼溅更少，但手动转过去看的那一圈会明显变粗。
  const MARGIN = Array.isArray(base.margin) && base.margin.length >= 2 ? [+base.margin[0] || 1.65, +base.margin[1] || 1.25] : [1.65, 1.25];
  const inView = (p, mx = MARGIN[0], my = MARGIN[1]) => {
    const dx = p[0] - base.pos[0], dy = p[1] - base.pos[1], dz = p[2] - base.pos[2];
    const z = dx * fwd[0] + dy * fwd[1] + dz * fwd[2];
    if (z < 0.3) return false;
    return Math.abs(dx * right[0] + dy * right[1] + dz * right[2]) < z * tanX * mx && Math.abs(dx * up[0] + dy * up[1] + dz * up[2]) < z * tanY * my;
  };
  const viewInfo = {
    pos: base.pos.slice(), target: base.target.slice(), fov: base.fov,
    // pos 是默认机位（建场景时用：密度、余量都按它算，拖拽转视角时不更新）。
    // eye 是「这一帧的相机位置」，每帧在 renderFrame 里就地更新：场景在 update 里要跟着相机走
    // （眼睛朝镜头挪、公告板朝向、按视距算半径）时读它。默认机位下两者相等。
    eye: base.pos.slice(),
    lowW, lowH, scale, pix: pixAt1,
    offScreen: 0.25, backFace: 0.35,
    inView,
    density: (p, perPx = 1.5, n = null, off = viewInfo.offScreen, cap = Infinity) => {
      const d = Math.min(cap, perPx / footprint(p, n));
      if (!inView(p)) return d * off;
      if (!n) return d;
      // 背对镜头：法线背向相机（n·(相机 - p) < 0）。轮廓附近（几乎垂直）不动，只把明确背过去的面减到 backFace 倍
      const dx = base.pos[0] - p[0], dy = base.pos[1] - p[1], dz = base.pos[2] - p[2];
      const facing = (n[0] * dx + n[1] * dy + n[2] * dz) / (Math.hypot(dx, dy, dz) || 1e-6);
      const t = Math.min(1, Math.max(0, -facing / 0.25));
      return d * (1 + (viewInfo.backFace - 1) * t * t * (3 - 2 * t));
    },
    perPx: (p, density, n = null) => density * footprint(p, n),
  };

  // ———————————————————————————— 世界 ————————————————————————————
  const t0 = performance.now();
  const world = await scene.build({ detail: DETAIL, capture: CAPTURE, THREE, view: viewInfo });
  const buildMs = Math.round(performance.now() - t0);
  const solidSets = (world.solid || []).filter((s) => s && s.count > 0);
  const glowSets = (world.glow || []).filter((s) => s && s.count > 0);
  const allSets = [...solidSets, ...glowSets];
  const light = world.light || {};
  for (const s of solidSets) s.additive = false;
  for (const s of glowSets) s.additive = true;
  // 投影 / 遮蔽：scene.light.shadows = { res: 格子大小（米）, soft: 半影, ao: 0..1 遮蔽强度 }。
  // 遮挡图按所有不透明集合一起建一份共用的——塔在 S 里、地面在 G 里，塔的影子才能落到地面上。
  // 集合写 noCast = true 就不进这份图：遮挡图只在建场景时算一次，会动的角色（猫、人）进了图就会在原地留下一个不动的影子。
  const occluders = light.shadows ? buildOccluders(solidSets.filter((s) => !s.noCast), light.lights || [], light.shadows) : null;
  for (const s of allSets) {
    if (s.baked) continue;                 // 场景自己烘过了（特殊光照）就不重复烘
    s.bake(light.lights || [], light.ambient || [0.2, 0.2, 0.2], light.wrap ?? 0.4, light.sky || null, !!world.keepLightGrid, { shadows: light.shadows, occluders });
  }
  const groupOff = Array.from({ length: 16 }, () => new THREE.Vector3());
  // 像素吸附：每个泼溅吸附到像素网格、画成 k×k 的像素块（密度够时 k = 1，轮廓跟着像素网格走；不够时 k 变大兜底，不露底）。
  // 默认开；?snap=0 或场景写 snap: false 关掉（对比用）。发光集合默认不吸附（光晕要靠大而淡的圆盘叠出来）；场景写 glowSnap: true 可以打开。
  const SNAP = qs.get('snap') !== '0' && scene.snap !== false;
  const SOLIDS = solidSets.map((s) => new SplatRenderer(s, false, groupOff, false, SNAP));
  // 发光集合默认正对相机：光晕和火花是「一团光」不是「一个面」，按法线压扁会细得看不见。
  // 场景里写 glowBillboard: false 可以关掉（比如贴着水面的一层反光）。
  // 吸附：发光集合默认不吸附（光晕要靠大而淡的圆盘叠出来）；场景写 glowSnap: true 全部吸附，集合自己写 snap: true / false 单独定
  // （火苗主体要硬边像素、光晕要柔，就是两个发光集合各写各的）。
  const GLOWS = glowSets.map((s) => new SplatRenderer(s, true, groupOff, world.glowBillboard !== false, qs.get('snap') !== '0' && (s.snap !== undefined ? !!s.snap : world.glowSnap === true)));
  // 共面泼溅之间的随机深度（uJitter，默认 0.03）：贴着体表的叠层（眼睛贴在鱼身上、余烬压在柴上）给集合写 s.jitter = 0.004，
  // 否则上一层会被下一层顶成麻点。
  for (const r of [...SOLIDS, ...GLOWS]) if (r.set.jitter !== undefined) r.uniforms.uJitter.value = +r.set.jitter;
  // 发光集合的内置闪烁（见 references/look.md 的「发光」）：场景级 glowFlicker（关掉）、glowFlickerHz（量化成台阶），
  // 集合级 s.flicker = { on, hz } 单独定。
  const flick = (s) => ({ on: s.flicker?.on ?? world.glowFlicker !== false, hz: s.flicker?.hz ?? (+world.glowFlickerHz || 0) });
  for (const r of GLOWS) r.setGlow(flick(r.set));
  // 高光：scene.light.specular = { env: [r,g,b] 反射方向的环境色, shininess: 锐度, lights: 只让这几盏灯出高光（不写就是全部灯，最多 8 盏）
  // 泼溅自己的 gloss 在 put(..., { gloss }) 里给；一个集合里一个 gloss 都没有就完全没有高光。
  {
    const sp = light.specular || {};
    const specLights = sp.lights || light.lights || [];
    for (const r of SOLIDS) r.setSpecular(specLights, sp.env || [0, 0, 0], sp.shininess ?? 48);
  }
  // 水面：world.water = { y: 水面高度, reflect, gain, band, crest, spec, ripple: [幅度, 尺度, 速度], distort: [横, 纵], mirror: { stride, grow } }
  // 场景里把泼溅标成水面（put(..., { water: true }) 或整个集合 S.water = true），这里就多画一遍镜像的倒影。
  // 没标水面泼溅、或者 ?water=0，就不画这一遍，行为和以前完全一样。
  const water = world.water && qs.get('water') !== '0' ? world.water : null;
  const WATER_Y = water ? water.y ?? 0 : 0;
  const MIRROR = { stride: 1, grow: 1, ...((water && water.mirror) || {}) };
  if (water) for (const r of SOLIDS) r.setWater(water);
  const splatCount = allSets.reduce((a, s) => a + s.count, 0);

  const palette = makePalette(scene.palette);
  const resolve = new Resolve(palette);
  const bg = scene.background != null ? hex(scene.background) : hex(palette.hex[0]);
  // 天空渐变（可选）：scene.sky = { zenith, horizon, ground, horizonY, sharp }。输出会被量化器抖成像素渐变。
  const sky = scene.sky ? new Sky(scene.sky) : null;
  const DITHER = { ...DITHER_DEFAULTS, ...(scene.dither || {}) };
  for (const k of Object.keys(DITHER)) {
    if (!qs.has(k)) continue;
    const v = +qs.get(k);
    if (Number.isFinite(v)) DITHER[k] = clamp(v, 0, DITHER_MAX[k]);
  }
  resolve.setDither(DITHER);
  resolve.setMedian(qs.has('median') ? clamp(Math.round(+qs.get('median') || 0), 0, 3) : 1);
  if (qs.has('gain')) resolve.setGain(+qs.get('gain') || 1);

  const camera = new THREE.PerspectiveCamera(base.fov, 1, scene.near ?? 0.3, scene.far ?? 400);
  const rig = new OrbitRig(base);

  // ———————————————————————————— 状态 ————————————————————————————
  const view = qs.get('view') === 'refl' ? 'refl' : 'beauty';   // beauty = 成片；refl = 只看倒影纹理
  let animT = +qs.get('t') || 0;
  let playing = true;
  let animHold = false;                    // 冻结场景动画（update 不再被调用），只让相机动
  let colorRT = null, reflRT = null;
  let dirty = true;                      // 状态变了（尺寸 / 抖动 / 曝光…）就得重画
  let drawnPose = null;                  // 上一次真正画出去的机位（按需渲染用）
  let idleNow = false;                   // 上一帧没重画（界面显示「静止」）

  function applyPix() {
    // 视深为 1 处，一个低分辨率像素的世界尺寸：泼溅据此保底 uMinPx 像素、封顶 uMaxPx
    const pix = (2 * Math.tan((base.fov * Math.PI) / 360)) / lowH;
    for (const r of [...SOLIDS, ...GLOWS]) r.uniforms.uPix.value = pix;
  }
  function applyView() {
    // 倒影纹理视图直接画到屏幕（不经过低分辨率），所以吸附和逐像素水面都要关掉
    for (const r of SOLIDS) r.setSnap(SNAP && view === 'beauty', lowW, lowH);
    // 发光集合同样要设：setSnap 顺带把低分辨率尺寸（uLowSize）发下去，不发的话吸附会把每个发光泼溅铺满整屏
    for (const r of GLOWS) r.setSnap(r.snapOn && view === 'beauty', lowW, lowH);
    for (const r of SOLIDS) r.uniforms.uWaterOn.value = water && view === 'beauty' ? 1 : 0;   // 逐像素水面只在成片里开
    dirty = true;
  }
  function layout() {
    measure();
    renderer.setSize(devW, devH, false);
    canvas.style.width = cssW + 'px';
    canvas.style.height = cssH + 'px';
    canvas.style.left = Math.round((window.innerWidth - cssW) / 2) + 'px';
    canvas.style.top = Math.round((window.innerHeight - cssH) / 2) + 'px';
    camera.aspect = devW / devH;
    if (colorRT) colorRT.dispose();
    colorRT = new THREE.WebGLRenderTarget(lowW, lowH, { minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter, generateMipmaps: false, depthBuffer: true });
    if (reflRT) reflRT.dispose();
    // 倒影纹理：和颜色目标一样大。默认最近邻取样——倒影的边缘要保持像素硬边（线性过滤会把边缘混成中间色，量化后成毛刺）；
    // 场景写 water.mirror.filter = 'linear' 可以换回线性（倒影更柔，但边缘会糊）
    const reflFilter = water && water.mirror && water.mirror.filter === 'linear' ? THREE.LinearFilter : THREE.NearestFilter;
    reflRT = water ? new THREE.WebGLRenderTarget(lowW, lowH, { minFilter: reflFilter, magFilter: reflFilter, generateMipmaps: false, depthBuffer: true }) : null;
    resolve.resize(lowW, lowH);
    resolve.setSource(colorRT.texture);
    applyPix();
    applyView();
    dirty = true;
  }

  // 倒影通道：把场景关于水面镜像后，用同一台相机画进倒影纹理。
  // 镜像后的点 P' 落在屏幕上的位置，正是「P 在水里的倒影」该出现的位置，所以主通道的水面泼溅按屏幕坐标原样取样就行。
  //   · 默认和主通道一样全画：抽稀（每 2 个取 1 个 + 半径放大）虽然省一半，但圆轮廓的倒影会出一圈毛刺；
  //     实时掉帧时场景可以写 water.mirror = { stride: 2, grow: 1.45 } 换回省一半；
  //   · 水面以下的东西、水面自己都不画（见 setMirror）；
  //   · 画这一遍时 tRefl 必须置空（否则一边写一边读同一张纹理），画完再绑回去；
  //   · 高光按镜像后的相机算，倒影里的湿石头才和实物对得上。
  // 水面不在视野里就不画倒影那一遍：镜像遍要把所有集合再画一遍，是水景里最贵的一遍。
  //   · 建场景时扫一遍水面泼溅（s.wat）算出世界包围盒（算上分组平移），之后每 20 帧刷新一次——
  //     场景自己的 update 可能挪动水面，刷新很便宜（20 万个泼溅不到 1 毫秒）;
  //   · 每帧用放宽 6% 的视锥测这个盒子：波纹会把取样点推到水面边缘之外一点，盒子也再按到相机的距离外扩 3%；
  //   · 算不出盒子（没有水面泼溅）就保守地照画。倒影纹理在跳过时保留旧内容——没有水面泼溅在取样它。
  const WATER_BOX_EVERY = 20;
  let waterBox = null, waterBoxAge = 1e9, reflSkip = 0, drawn = 0;
  const _pm = new THREE.Matrix4(), _fr = new THREE.Frustum();
  function refreshWaterBox() {
    let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;
    for (const s of solidSets) {
      const wat = s.wat, pos = s.pos, grp = s.grp;
      if (!wat) continue;
      for (let i = 0; i < s.count; i++) {
        if (!wat[i]) continue;
        const k = i * 3, g = grp ? groupOff[grp[i]] : null;
        const x = pos[k] + (g ? g.x : 0), y = pos[k + 1] + (g ? g.y : 0), z = pos[k + 2] + (g ? g.z : 0);
        if (x < x0) x0 = x; if (x > x1) x1 = x;
        if (y < y0) y0 = y; if (y > y1) y1 = y;
        if (z < z0) z0 = z; if (z > z1) z1 = z;
      }
    }
    waterBox = x0 <= x1 ? new THREE.Box3(new THREE.Vector3(x0, y0, z0), new THREE.Vector3(x1, y1, z1)) : null;
  }
  function waterInSight() {
    if (++waterBoxAge > WATER_BOX_EVERY) { refreshWaterBox(); waterBoxAge = 0; }
    if (!waterBox) return true;
    const e = _pm.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse).elements;
    const k = 1 / 1.06;                                   // 放宽 6%：第 0、1 行是裁剪坐标的 x、y
    for (const i of [0, 4, 8, 12]) e[i] *= k;
    for (const i of [1, 5, 9, 13]) e[i] *= k;
    _fr.setFromProjectionMatrix(_pm);
    const box = waterBox.clone();
    box.expandByScalar(0.05 + 0.03 * camera.position.distanceTo(box.getCenter(new THREE.Vector3())));
    return _fr.intersectsBox(box);
  }

  function reflectionPass(clear) {
    renderer.setRenderTarget(reflRT);
    renderer.setClearColor(clear, 1);
    renderer.clear(true, true, false);
    if (sky) { sky.setCamera(camera, true); sky.render(renderer, reflRT); }
    const eye = camera.position.clone();
    const all = [...SOLIDS, ...GLOWS];
    for (const r of all) { r.uniforms.tRefl.value = null; r.setMirror(true, WATER_Y, MIRROR.grow); r.setStride(MIRROR.stride); }
    for (const r of all) r.uniforms.uEye.value.set(eye.x, 2 * WATER_Y - eye.y, eye.z);
    for (const r of SOLIDS) renderer.render(r.scene, camera);
    for (const r of GLOWS) renderer.render(r.scene, camera);
    for (const r of all) { r.setMirror(false, WATER_Y); r.setStride(1); r.uniforms.uEye.value.copy(eye); r.uniforms.tRefl.value = reflRT.texture; }
    if (sky) sky.setCamera(camera);
  }

  // dt：场景动画走的时间（暂停时给 0）；camDt：相机缓动走的时间——暂停时也要给真的 dt，
  // 否则缓动系数 k = 1 - exp(-0) = 0，暂停后拖动视角相机不跟手。
  function renderFrame(dt = 0, camDt = 0) {
    rig.update(camDt);
    applyPose(camera, rig.pose, base);
    // 场景动画放在定机位之后跑：场景在 update 里读 view.eye 拿到的是这一帧的相机
    // （拖拽转视角时，眼睛朝镜头挪的方向、按视距算的半径才跟得上；以前 update 在前，读到的是上一帧的机位）
    viewInfo.eye[0] = camera.position.x; viewInfo.eye[1] = camera.position.y; viewInfo.eye[2] = camera.position.z;
    if (world.update && !animHold) world.update(animT, dt);
    for (const r of [...SOLIDS, ...GLOWS]) { r.setTime(animT); r.upload(); }
    for (const r of SOLIDS) r.uniforms.uEye.value.copy(camera.position);   // 高光按当前相机算
    const clear = new THREE.Color(bg[0], bg[1], bg[2]);
    if (view === 'refl') {
      // 倒影视图：只把镜像那一遍的结果放大到屏幕上（不经色板量化），看倒影纹理里到底有什么
      if (water) {
        reflectionPass(clear);
        resolve.uBlit.tQuant.value = reflRT.texture;
        renderer.setRenderTarget(null);
        renderer.render(resolve.sceneBlit, resolve.camera);
      } else {
        renderer.setRenderTarget(null);
        renderer.setClearColor(new THREE.Color(0.05, 0.06, 0.09), 1);
        renderer.clear(true, true, false);
      }
      return;
    }
    if (water) { if (waterInSight()) reflectionPass(clear); else reflSkip++; }
    renderer.setRenderTarget(colorRT);
    renderer.setClearColor(clear, 1);
    renderer.clear(true, true, false);
    if (sky) { sky.setCamera(camera); sky.render(renderer, colorRT); }
    for (const r of SOLIDS) renderer.render(r.scene, camera);
    for (const r of GLOWS) renderer.render(r.scene, camera);
    renderer.setRenderTarget(null);
    resolve.render(renderer);
  }

  // ———————————————————————————— 界面与输入 ————————————————————————————
  const hud = document.createElement('div');
  hud.className = 'pk-hud';
  const ctl = document.createElement('div');
  ctl.className = 'pk-ctl';
  const HUD = qs.get('hud') !== '0' && !CAPTURE;
  if (HUD) { document.body.appendChild(hud); document.body.appendChild(ctl); }
  let fps = 0, fpsAcc = 0, fpsN = 0, lowFps = 0;
  const txt = () => {
    const parts = [`<b>${fps ? fps.toFixed(0) : '—'}</b> fps`, `泼溅 <b>${(splatCount / 1e6).toFixed(2)}M</b>`, `像素 <b>×${scale}</b>（${lowW}×${lowH}）`];
    if (view !== 'beauty') parts.push(`视图 <b>${VIEW_NAMES[view]}</b>`);
    if (idleNow) parts.push('<b>静止</b>');
    hud.innerHTML = parts.join(' · ');
  };
  const ctlTxt = () => {
    ctl.innerHTML = `<span data-a="scale">像素 ×${scale}（G）</span> · <span data-a="play">${playing ? '暂停' : '继续'}（空格）</span> · `
      + `<span data-a="reset">回正（R）</span> · <span data-a="hide">隐藏界面（H）</span>`;
  };
  const act = {
    scale() { scaleIdx = scaleIdx < 0 ? 0 : (scaleIdx + 1) % SCALES.length; layout(); },
    play() { playing = !playing; rig.playing = playing; if (playing) rig.toAuto(); },
    reset() { rig.toAuto(); },
    hide() { document.body.classList.toggle('pk-idle'); },
  };
  if (HUD) {
    ctl.addEventListener('click', (e) => { const a = e.target.dataset && e.target.dataset.a; if (a && act[a]) { act[a](); txt(); ctlTxt(); } });
    let idle = 0;
    const wake = () => { document.body.classList.remove('pk-idle'); clearTimeout(idle); idle = setTimeout(() => document.body.classList.add('pk-idle'), 2400); };
    wake();
    window.addEventListener('pointermove', wake);
    let drag = null;
    canvas.addEventListener('pointerdown', (e) => { drag = { x: e.clientX, y: e.clientY }; rig.toManual(); canvas.classList.add('drag'); canvas.setPointerCapture(e.pointerId); });
    canvas.addEventListener('pointermove', (e) => {
      if (!drag) return;
      rig.manual.yaw -= (e.clientX - drag.x) * 0.005;
      rig.manual.pitch += (e.clientY - drag.y) * 0.004;
      clampPose(rig.manual);
      drag = { x: e.clientX, y: e.clientY };
    });
    const end = () => { drag = null; canvas.classList.remove('drag'); };
    canvas.addEventListener('pointerup', end);
    canvas.addEventListener('pointercancel', end);
    canvas.addEventListener('wheel', (e) => { e.preventDefault(); rig.toManual(); rig.manual.dist = clamp(rig.manual.dist * Math.exp(e.deltaY * 0.0012), 0.45, 1.6); }, { passive: false });
    canvas.addEventListener('dblclick', () => rig.toAuto());
    window.addEventListener('keydown', (e) => {
      const k = e.key.toLowerCase();
      if (k === 'g') act.scale();
      else if (k === 'r') act.reset();
      else if (k === 'h') act.hide();
      else if (k === ' ') { e.preventDefault(); act.play(); }
      else return;
      txt(); ctlTxt();
    });
    window.addEventListener('resize', () => { layout(); });
  }

  // 上下文丢失：先拦住（preventDefault 才会尝试恢复），再把启动遮罩亮出来；恢复成功就整页重载——
  // three.js 的纹理、几何体、材质全都要重建，重载比逐个恢复可靠得多。
  canvas.addEventListener('webglcontextlost', (e) => { e.preventDefault(); boot.textContent = '画面中断，正在恢复'; boot.classList.remove('off'); });
  canvas.addEventListener('webglcontextrestored', () => location.reload());

  layout();
  txt();
  ctlTxt();

  // ———————————————————————————— 循环 ————————————————————————————
  // 按需渲染：画面没变就不重画（暂停后、静止场景 + 机位不动时，GPU 完全空闲）。
  //   · 画面里随时间变的东西只有三类：发光集合的闪烁 / 呼吸、水面波纹、场景自己的 world.update。
  //     三样都没有（scene.static !== false）时，时间往前走画面也不变，可以不画。
  //   · 机位和上次画出去的差小于 1e-4（弧度 / 距离比）就算没动——缓动是渐近收敛的，没有吸附，
  //     不设容差的话永远判定为「在动」。比较的是「当前机位 vs 上次画出的机位」，所以慢漂移攒够了还是会重画。
  const IDLE = qs.get('idle') !== '0';
  const staticScene = !water && glowSets.length === 0 && !world.update && scene.static !== false;
  const POSE_EPS = 1e-4;
  let last = performance.now();
  function loop(now) {
    const dt = Math.min(0.1, (now - last) / 1000);
    last = now;
    if (playing) animT += dt;
    rig.update(dt);
    const p = rig.pose;
    const moved = !drawnPose || Math.abs(p.yaw - drawnPose.yaw) > POSE_EPS || Math.abs(p.pitch - drawnPose.pitch) > POSE_EPS || Math.abs(p.dist - drawnPose.dist) > POSE_EPS;
    const animated = playing && !staticScene;
    if (!IDLE || dirty || moved || animated) {
      renderFrame(playing ? dt : 0, 0);
      dirty = false; drawn++; drawnPose = { yaw: p.yaw, pitch: p.pitch, dist: p.dist };
      if (idleNow) { idleNow = false; txt(); }
      fpsAcc += dt; fpsN++;
      if (fpsAcc >= 0.5) {
        fps = fpsN / fpsAcc; fpsAcc = 0; fpsN = 0;
        // 帧率保护：自动档下连续两秒低于 22 fps 就降一档像素倍率（更粗的像素块换回流畅）
        lowFps = fps < 22 && scaleIdx < 0 && scale < 6 ? lowFps + 1 : 0;
        if (lowFps >= 4) { scaleIdx = Math.min(SCALES.length - 1, SCALES.indexOf(scale) + 1); lowFps = 0; layout(); }
        txt(); ctlTxt();
      }
    } else if (!idleNow) {
      idleNow = true; lowFps = 0; fpsAcc = 0; fpsN = 0; txt();
    }
    requestAnimationFrame(loop);
  }

  // —— 诊断：画面里的泼溅密度够不够（按「半径 = 间距 × 1.15」反推间距；场景手写半径时只是估计）——
  //   perPx  屏幕上每个像素落几个泼溅（斜面按 |n·v| 折算：一个像素在斜面上盖住的面积大）。1–2 最好；> 4 是白烧性能。
  //   block  吸附后像素块的长边（1 = 一个泼溅正好一个像素，最细；2、3 = 那一块被放大了，画面变粗）。
  // 只统计当前画面里的泼溅（画面外的只铺了 1/4 密度，不算）。
  function densityStats() {
    const f = new THREE.Vector3(), r = new THREE.Vector3(), u = new THREE.Vector3();
    camera.getWorldDirection(f);
    r.crossVectors(f, new THREE.Vector3(0, 1, 0)).normalize();
    u.crossVectors(r, f);
    const tanV = Math.tan((base.fov * Math.PI) / 360) * 1.05, tanH = tanV * (devW / devH);
    const pix = (2 * Math.tan((base.fov * Math.PI) / 360)) / lowH;
    const per = [], blk = [];
    for (const s of solidSets) {
      const step = Math.max(1, Math.floor(s.count / 4000));
      for (let i = 0; i < s.count; i += step) {
        const k = i * 3;
        const dx = s.pos[k] - camera.position.x, dy = s.pos[k + 1] - camera.position.y, dz = s.pos[k + 2] - camera.position.z;
        const z = dx * f.x + dy * f.y + dz * f.z;
        if (z < 0.3) continue;
        if (Math.abs(dx * r.x + dy * r.y + dz * r.z) > z * tanH || Math.abs(dx * u.x + dy * u.y + dz * u.z) > z * tanV) continue;
        const px = pix * z;                                                    // 该深度上一个低分辨率像素的世界尺寸
        const rad = Math.min(s.rad[i] * 1.13, px * 7);                         // 和着色器里一样：半径先按 uCover 放大、再封顶
        const c = Math.max(0.2, Math.abs(s.nrm[k] * dx + s.nrm[k + 1] * dy + s.nrm[k + 2] * dz) / (Math.hypot(dx, dy, dz) || 1e-6));
        per.push((px * px) / ((s.rad[i] / 1.15) ** 2) / c);
        blk.push(Math.max(1, Math.round((1.2 * rad) / px)));
      }
    }
    const q = (arr, f) => (arr.length ? +arr[Math.min(arr.length - 1, Math.floor(f * arr.length))].toFixed(2) : null);
    per.sort((a, b) => a - b); blk.sort((a, b) => a - b);
    return { perPx: { p10: q(per, 0.1), median: q(per, 0.5), p90: q(per, 0.9) }, block: { p10: q(blk, 0.1), median: q(blk, 0.5), p90: q(blk, 0.9) } };
  }

  // 抓帧 / 自检钩子：固定时钟出帧，脚本按 t 调 step()。
  window.__splat = {
    ready: false,
    scene: world,
    buildMs,
    step(t) { animT = t; rig.time = t; if (rig.mode === 'auto') { Object.assign(rig.target, rig.autoPose(t)); rig.snap(); } renderFrame(0); },
    render() { renderFrame(0); },
    // 冻结机位：把当前机位变成手动机位，之后 step(t) 只推进场景动画（量「相邻两帧有多少像素在变」时用，免得相机摇摆把整屏都算成变化）
    freeze() { rig.toManual(); Object.assign(rig.target, rig.manual); rig.snap(); dirty = true; },
    hold(on = true) { animHold = on; dirty = true; },
    // 机位是「目标 → 缓动 → 当前」三份：这里三份一起写，否则 snap() 吸附的是上一帧的旧目标，画出来的是上一个机位
    pose(yaw, pitch, dist) { rig.toManual(); rig.manual.yaw = yaw; rig.manual.pitch = pitch; rig.manual.dist = dist; Object.assign(rig.target, rig.manual); rig.snap(); renderFrame(0); },
    auto() { rig.toAuto(); },
    setScale(n) { scaleIdx = SCALES.includes(n) ? SCALES.indexOf(n) : -1; layout(); },
    setDither(k, v) { if (k in DITHER) { DITHER[k] = clamp(+v, 0, DITHER_MAX[k]); resolve.setDither(DITHER); dirty = true; } },
    setGain(g) { resolve.setGain(g); dirty = true; },
    dataURL() { return canvas.toDataURL('image/png'); },
    waterInSight() { return water ? waterInSight() : false; },     // 诊断：当前机位下水面在不在视野里
    // 诊断：逐个水面泼溅投影到屏幕上，数一数有多少落在画面里（不给余量）。
    // 用来核对 waterInSight() 不会「该画的时候不画」：真值 > 0 时它必须返回 true。
    waterTruth() {
      if (!water) return 0;
      const v = new THREE.Vector3();
      let n = 0;
      for (const s of solidSets) {
        if (!s.wat) continue;
        for (let i = 0; i < s.count; i++) {
          if (!s.wat[i]) continue;
          const k = i * 3, g = s.grp ? groupOff[s.grp[i]] : null;
          v.set(s.pos[k] + (g ? g.x : 0), s.pos[k + 1] + (g ? g.y : 0), s.pos[k + 2] + (g ? g.z : 0)).project(camera);
          if (v.z > -1 && v.z < 1 && Math.abs(v.x) < 1 && Math.abs(v.y) < 1) n++;
        }
      }
      return n;
    },
    stats() {
      return {
        splats: splatCount, solid: solidSets.map((s) => s.count), glow: glowSets.map((s) => s.count),
        dropped: allSets.reduce((a, s) => a + (s.dropped || 0), 0),
        scale, lowW, lowH, devW, devH, view, palette: palette.n, paletteHex: palette.hex, buildMs, fps,
        snap: SNAP, water: !!water, reflSkip, frames: drawn, idle: idleNow, median: resolve.medianPasses, ...densityStats(),
        ...(world.stats ? world.stats() : {}),
      };
    },
  };

  if (!CAPTURE) requestAnimationFrame(loop);
  else renderFrame(0);
  window.__splat.ready = true;
  boot.classList.add('off');
  return window.__splat;
}

export { DITHER_BAND };
