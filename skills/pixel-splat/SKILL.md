---
name: pixel-splat
description: Build 3D scenes and stills in a hand-pixelled "pixel splat" look — hundreds of thousands to millions of hard-edged splats rendered with three.js + WebGL2, snapped to the pixel grid and quantized to a fixed palette with ordered dither — for any subject: glowing caves, seas, dioramas, hero shots, title cards. Materials and palette come from a photoreal reference image when one is available (extracted with palette-from-image.mjs and compared back with check.mjs --ref); density is allocated per screen pixel from the camera, so the result reads as pixel art with real texture rather than a rough untextured blockout. Use this skill whenever the user asks for a pixel-art / pixelated / low-res / retro 3D scene, a "pixel splat" or "泼溅 / 泼溅渲染" scene, a palette-quantized or dithered 3D render, a 3D scene in the colours of a reference image, or a still of any of these. It bundles a small engine (assets/lib), a runnable template scene, and zero-dependency capture / check / palette scripts (Node + Chrome, no npm install).
---

# 像素泼溅（pixel-splat）

把一个三维场景采样成几十万到几百万个「硬边小方块」，不排序、靠深度测试堆出体积，吸附到像素网格后再量化到一张固定调色板上、最近邻放大——出来的就是有体积、有光影、有纹理的像素画。场景全部由代码生成（一个种子决定全部），可以出单帧，也可以当网页实时跑。

引擎自带：泼溅集合与渲染器、烘焙光照（可开投影 / 遮蔽 / 高光；留了中间量就能逐帧改一盏灯的位置和颜色）、按视距分配密度、像素吸附、调色板量化与抖动、天空渐变、环绕相机、水面与倒影、固定外壳。角色骨骼、自己的后处理这些是场景自己的事。

> **English summary.** A reusable engine + workflow for building 3D scenes that look like hand-pixelled pixel art. Sample surfaces into splats at a density chosen per screen pixel from the camera, bake point lights, render them as pixel-snapped blocks with depth test, quantize to the fixed palette with ordered dither and nearest-neighbour upscale. Everything is generated in code from a seed, so stills are bit-reproducible. Start with `scripts/new-project.mjs`, edit `scene.js`, verify with `scripts/check.mjs`, export with `scripts/capture.mjs`. Requires Node ≥ 22 and Chrome/Chromium; no npm install.

## 什么时候用

- 用户要「像素风 / 像素画 / 低分辨率 / 复古」的三维场景、动图、片头、竖版图
- 用户给了一张参考图，想要「这个配色 / 这种颗粒感」的三维场景
- 用户提到「泼溅 / splat / 高斯泼溅」+ 像素化
- 用户要一个能在浏览器里实时跑的像素风三维场景

不适用：纯二维像素画（用 Canvas 2D 更直接）、要真实感照片级渲染、要软阴影和全局光照（投影是可选的硬边投影，遮蔽是近似的）。

## 先有一张参考图

纹理感来自「知道实物上有什么」——材质、纹理尺度、明暗关系和配色都要从参考图来，凭想象写出来的只有大色块。

- 用户给了参考图或照片：直接用它。
- 没有：用你环境里的文生图工具出一张**高保真、写实**的参考图，画幅 = 成片画幅（16:9 / 9:16 / 1:1），提示词里逐个面写清材质和纹理，**不要写「像素风」**——像素化是引擎的事。
- 都没有（环境里没有生图工具）：告诉用户，然后手写一条从暗到亮的色阶继续做，不要悄悄跳过。

有了参考图就抽调色板（`palette-from-image.mjs`），出图后用 `check.mjs --ref` 和它对照。

## 四条命令起步

```bash
S=<这个技能目录>                      # 下面的 $S 都指它
node $S/scripts/new-project.mjs my-scene          # 建工程：index.html + scene.js + lib/（含离线 three）
node $S/scripts/serve.mjs --root my-scene --open  # 实时看（ES 模块必须走 http，不能双击打开）
node $S/scripts/check.mjs --project my-scene --size 1280x720 --png exports/check.png --ref my-scene/design/ref.jpg   # 出图 + 硬指标自检 + 对照参考图
node $S/scripts/capture.mjs --project my-scene --size 1920x1080 --t 0 --out exports/shot.png
```

先让示例场景跑通、看到图，再改 `scene.js`。**每次改完都跑 `check.mjs` 并真的看那张 PNG**——像素风的问题（破洞、量化跑色、像素块不齐、局部变粗、和参考图对不上）肉眼一眼能看出来，但只有在图上才看得见。

## 场景契约

`scene.js` 默认导出三样东西，别的都在外壳里：

```js
export default {
  palette: [0x04060e, 0x0f1b38, /* … */],            // 成片调色板（hex），用 palette-from-image.mjs 从参考图抽
  camera: { pos: [13, 6.4, 17], target: [0.4, 4.3, 0], fov: 36, swing: 1 },   // swing：自动慢摇摆，0 = 固定机位
  sky: { zenith: 0x04060e, horizon: 0x255685, ground: 0x0f1b38, dither: 0.03 },   // 天空渐变（没有它背景是一整块纯色）
  dither: { strength: 0, gap: 0.177, edge: 0.035, far: 0.07 },                 // 可选
  build({ detail, view }) {
    const S = new SplatSet(1200000);                 // 不透明：面（装不下自动扩容到 3 倍）
    const G = new SplatSet(4096);                    // 发光：加法混合的光晕 / 火花
    // 密度按视距分配：让屏幕上每个像素落 perPx 个泼溅
    const dens = (perPx, cap = 9000) => (p, n) => view.density(p, perPx, n, view.offScreen, cap) * detail;
    heightfield(S, { x0: -11, x1: 11, z0: -11, z1: 11, density: dens(2.2), rnd, h: (x, z) => …, color: … });
    return {
      solid: [S], glow: [G],
      light: { lights: [{ p: [0, 8, 0], color: [1.1, 0.85, 0.55], radius: 16 }], ambient: [0.16, 0.19, 0.26], wrap: 0.45, sky: [0.08, 0.1, 0.15] },
      update(t, dt) { /* 改过 CPU 端位置后调 set.sync() */ },
      stats: () => ({ parts }),                      // 可选：自检报告里会打「各部分用了多少泼溅」
    };
  },
};
```

可选的三样：投影 `light.shadows`、高光 `light.specular`、水面 `water: { y }`（水面泼溅用 `W.water = true` 或 `put(..., { water: true })` 标）。

`build` 的入参：`detail`（密度倍率）、`capture`、`THREE`、`view`（机位与像素尺寸；`view.density` / `view.perPx` / `view.inView` 见下）。完整例子看 `assets/templates/scene/scene.js`（礁石灯塔），每个字段的说明在文件开头的注释里。

## 画面为什么长这样（六条硬规矩）

1. **密度按屏幕像素分配，不按平方米写死。** `density` 写成函数 `(p, n) => view.density(p, perPx, n, off, cap)`：近处密、远处疏、斜面按 `|n·v|` 折算，画面外和背对镜头的面自动减到 0.25 / 0.35 倍。`perPx` 取 1–2 最好；数量随**输出像素数**线性增长（示例 720p 65 万 / 1080p 137 万 / 竖版 253 万）。
2. **像素吸附默认开着。** 每个泼溅吸附到像素中心、画成 `k×k` 的像素块：密度够时 1×1，轮廓的阶梯是直的；斜面成「宽 2–3 × 高 1」的横条；再稀就两个方向一起涨（宁可粗一点也不露底）。`check.mjs` 的「吸附后像素块 p90 ≥ 4」就是局部变粗的信号。
3. **三个尺度都要有，纹理从参考图来。** 大轮廓（岛、塔、海）定构图，中等部件（栏杆、窗、门、烟囱、栈桥）给结构，像素级细节（砖缝、瓦垄、草丛、浪花、颗粒）让每个面在像素尺度上都有信息——图案和尺度对着参考图定。只有大形体的场景就是白模。
4. **颜料从调色板里取，受光要够。** 量化会把每个像素挪到最近的表项上：调色板里没有的色相会被带跑（缺中性灰 → 白墙发橄榄色；缺深灰 → 暗灰掉到绿 / 紫档）；饱和色（红、橙）只有在受光足够强的地方才落得到表里的饱和色上，暗处会掉进褐色档。画面发灰、发褐，先看光照和调色板有没有对应的档位，而不是去改量化。
5. **像素倍率必须是整数倍。** 内部渲染分辨率 = 输出 ÷ 倍率（1/2/3/4/6），整数倍时每个像素块一样大；输出尺寸也要是倍率的整数倍，否则边缘的块会不齐。
6. **发光是「一团光」不是「一个面」。** 发光集合走加法混合、不写深度、默认正对相机、**默认不吸附**；`amp > 0.25` 当火花（闪烁 + 漂移），否则当光晕（缓慢呼吸）。光晕要「很多个又大又淡」的圆盘叠出来，少而浓会变成一块硬边色斑。

细节和数字在 `references/look.md`。

## 工作循环

1. **定调色板**：从参考图抽——`node $S/scripts/palette-from-image.mjs my-scene/design/ref.jpg --k 28 --out my-scene/palette`，把生成的 `palette.js` import 进 `scene.js`（它会顺手算好 `dither.gap`）。只有拿不到参考图时才手写一条从暗到亮的色阶（并给白、灰留档位）。
2. **摆大件**：先只放 3–5 个主要形体（地面 + 主体 + 一两个配角）+ 天空，对着参考图摆机位（主体位置、占比、地平线高度），跑 `check.mjs` 看构图。相机不对就先改 `camera`——`fov` 是垂直视角，竖版（9:16）横向会变窄，要拉远机位或加大 `fov`。
3. **加光**：一盏主光（暖）+ 环境光 + 天光；远而大的低强度点光源可以当方向光用。光的方向和色温对着参考图定。**投影是可选的**（`light.shadows`：每盏灯一张深度图 + 遮蔽），**高光也是可选的**（泼溅的 `gloss` + `light.specular`，按相机实时算）；湿面、金属、玻璃对着参考图给 gloss。**有水面 / 水洼的场景**：水面泼溅标 `water`，返回值里写 `water: { y }`（倒影 + 逐像素波纹，见 `scene.md` 第 7 节）。
4. **加中等部件与材质纹理**：这是从「白模」变成「像素画」的一步。栏杆、窗、门、烟囱、栅栏；砖缝、瓦垄、板缝、颗粒——纹理图案和尺度对着参考图放大同一区域比；比像素大不了多少的东西（草、花、星星、飞鸟）直接 `put` 几个小泼溅。
5. **加动画与发光**：小件、发光、粒子；会动的东西放进单独的 `SplatSet`，在 `update(t)` 里改位置后 `sync()`（每帧整张纹理重传，所以只对小集合这么做）；动画时间量化成台阶（`Math.floor(t * 10 + 1e-6) / 10`），不然量化到色板之后是一整片像素在乱跳。要让一盏灯「呼吸」就写 `keepLightGrid: true`，在 `update` 里用 `relightSets` / `syncColor`。
6. **自检 + 对照参考图 + 改**：`check.mjs` 报「不过」的项目必须清零（页面报错 / 被丢掉的泼溅 / 调色板外颜色 / 像素块不齐 / 画面空）；「提示」的项目按情况处理（像素块 p90 ≥ 4、中位每像素 > 4、大片空白、发灰、档位白设，`--ref` 的四个对照指标，以及 `--motion 30:8` 报的「每帧都在变」）。再把成片和参考图缩到同一尺寸并排看。
7. **出片**：`capture.mjs` 出单帧（`--t` 给多个时刻就出多帧）。

## 目录

```
skills/pixel-splat/
├── SKILL.md
├── references/      按需读：look（画风与数字）· api（引擎 API）· scene（写场景的方法）
│                    · capture（出片与自检）· pitfalls（踩过的坑）
├── assets/
│   ├── lib/         引擎库，原样 import：splatkit-core（泼溅集合 + 渲染器 + 光照烘焙 + 像素吸附）
│   │                · splatkit-resolve（量化 + 抖动）· splatkit-shape（造型与采样，含变密度网格）
│   │                · splatkit-sky（天空渐变）· splatkit-color / -palette（颜色与调色板）
│   │                · splatkit-noise · splatkit-camera · splatkit-harness（固定外壳）
│   │                · three/（r187，离线）
│   └── templates/scene/   可直接跑的示例工程（index.html + scene.js）
└── scripts/         new-project · serve · capture · check · palette-from-image（lib/ 下是零依赖的 Chrome 驱动与 PNG 编解码）
```

## 参考文档怎么用

| 你要做的事 | 读哪个 |
|---|---|
| 想知道像素吸附、按视距分配密度、覆盖率、抖动、色板为什么这么设 | `references/look.md` |
| 查某个函数 / 参数 / uniform / 场景字段的确切含义 | `references/api.md` |
| 从零写一个场景：造型、密度、三档尺度、光、水面与倒影、远景、动画、配色 | `references/scene.md` |
| 出单帧 / 换画幅 / 自检指标 / 从参考图抽色板 | `references/capture.md` |
| 图上像白模、局部变粗、破洞、黑点、跑色、锯齿、发灰、闪烁、缺一块 | `references/pitfalls.md` |

## 环境

- Node.js ≥ 22（用到了内置 WebSocket；不需要 `npm install`）
- Chrome / Chromium（`--chrome <路径>` 或环境变量 `CHROME_PATH` 指定；Linux 无显卡时走 SwiftShader 软件渲染，能出图但慢）
- 浏览器要支持 WebGL2；实时预览需要独立显卡或 Apple Silicon
