# 引擎 API 速查（api.md）

所有文件都在 `assets/lib/`，用 import map 里的前缀 `splatkit/` 引入：

```html
<script type="importmap">{ "imports": { "three": "./lib/three/three.module.js", "splatkit/": "./lib/" } }</script>
```

## splatkit-core.js — 泼溅集合与渲染器

```js
import { SplatSet, SplatRenderer, buildOccluders, moveOccluderLight, relightSets, TEX_W, NGROUP } from 'splatkit/splatkit-core.js';
```

### SplatSet

一个集合就是一组泼溅 + 它们的生成期数据。**先全部 `put` 完，再 `bake`，最后交给 `SplatRenderer`**。

| 成员 | 含义 |
|---|---|
| `new SplatSet(capacity)` | 初始容量（给个大概上界就行）；`put` / `append` 装不下会自动扩容，**最多扩到初始容量的 3 倍**（`maxCapacity`），再装不下就丢 |
| `count` / `capacity` / `rows` | 实际数量 / 当前容量 / 纹理行数（每行 1024 个） |
| `dropped` | 扩到头之后被丢掉的泼溅数。丢掉是悄悄的，所以记数 + `console.warn` 一次；`check.mjs` 把它算成一条**不过** |
| `group` | 当前分组编号（0–15），渲染器按组平移（`uGroupOff`），改一个 uniform 就能挪整组 |
| `baked` | `bake()` 之后为 true，`put()` 之后变回 false（外壳据此决定要不要烘） |
| `pos` `nrm` `alb` `emi` `rad` `amp` `phs` `grp` `gls` `wat` | 生成期数组（`Float32Array` / `Uint8Array`），动画直接改 `pos`；`gls` 是每个泼溅的高光强度，`wat` 是水面标志（0/1）。`rad` 写成负数 = 隐藏这个泼溅（着色器直接丢掉） |
| `gloss` | 这个集合的默认高光强度（0..1）。`put` 时不给 `gloss` 就用它——造型库 `heightfield / tube / box / ellipsoid` 不用改就能整片带高光 |
| `water` | 这个集合的默认水面标志（`true` = 整个集合都是水面）。`put` 时不给 `water` 就用它；一整片水面用自己的集合最省事。只对不透明集合有意义 |
| `additive` | 这个集合是不是发光集合（外壳 / 渲染器会设）。决定纹理 `C.w` 存的是动画幅度（发光）还是 gloss（不透明） |
| `shadows` | 投影设置（外壳从 `scene.light.shadows` 传进来）；场景自己 `bake` 时用第 6 个参数传 |
| `castOnly` | `true` = 这个集合**只当遮挡体**：照常挡住别人（投影、遮蔽），自己不吃投影和遮蔽。大面积平墙、平地不想要影子边缘的格子阶梯时用它（见 `look.md` 的「光照」） |
| `noCast` | `true` = 这个集合**不进遮挡图**：既不挡别人，自己也不吃投影和遮蔽。遮挡图只在建场景时算一次，会动的角色（`update` 里改 `pos` 的猫、人）用它，否则原地会留下一个不动的影子。和 `castOnly` 正好相反，两个都写等于都不挡光 |
| `dirty` / `dirtyC` | 位置法线 / 颜色改过，等渲染器 `upload()` |
| `snap` | 外壳读：像素吸附。发光集合默认不吸附；集合上写了就用集合的，没写才看场景级的 `glowSnap`（火苗主体要硬边像素就写 `snap: true`，光晕写 `false`） |
| `jitter` | 外壳读：共面泼溅之间的随机深度（默认 0.03；余烬压在柴上这类贴着体表的叠层写 0.004） |
| `flicker` | 外壳读：`{ on, hz }`，引擎内置发光闪烁的开关和台阶频率；没写就看场景级的 `glowFlicker` / `glowFlickerHz` |

| 方法 | 作用 |
|---|---|
| `put(p, n, albedo, radius, o?)` | 加一个泼溅。`p` 中心、`n` 法线、`albedo` 反照率（之后被光照乘）、`radius` 半径；`o = { emissive: [r,g,b], amp, phase, gloss, water }`（自发光不受光、直接加；`amp > 0.25` 火花，否则光晕；`phase` 0..1；`gloss` 0..1 高光强度，只对不透明泼溅有意义，不给就用集合的 `gloss`；`water: true` 把这个泼溅标成水面，不给就用集合的 `water`） |
| `bake(lights, ambient, wrap = 0.4, sky = null, keep = false, o = null)` | 烘焙光照并写进四张纹理。`lights = [{ p, color, radius, shadow? }]`；`sky` 只照朝上的面；`keep = true` 留网格和每个泼溅的受光量（每百万泼溅约 21 MB），之后可 `relight` / `syncColor`。`o = { additive, shadows, occluders }`：`shadows = { res, soft, ao }` 开投影 / 遮蔽，`occluders` 是 `buildOccluders()` 的结果（跨集合投影用）。**`lights` 为空时不建空间网格**——远景（云、月亮、星星）用 `bake([], [1,1,1])`，颜色 = 反照率 + 自发光 |
| `relight(i, p, color?)` | 把第 `i` 盏灯挪到 `p`、换成 `color`（不给就用灯对象上的 `L.color`），半径用 `L.radius`；其余灯不动。要求 `bake(..., keep = true)`，没留中间量返回 `false`。做法：把「旧位置 ∪ 新位置」半径内的泼溅重置成「环境光 + 天光」，再按烘焙顺序把每盏灯重扫一遍——结果和整场景重烘逐位相同，和之前 relight 过几次无关。位置变了才重建这盏灯的阴影图；灯位、颜色、半径都没变时什么都不做。场景原地改 `L.p` / `L.color` / `L.radius` 不会自动生效，改完要调一次 |
| `syncColor(i0 = 0, i1 = count)` | 把 `[i0, i1)` 这段泼溅的颜色按「受光量 × 反照率 + 自发光」重新写回纹理 C、D（CPU 端改过 `alb` / `emi` 之后调；光晕亮度、余烬明灭）。要求 `keep = true`，否则返回 `false` |
| `sync(i0 = 0, i1 = count)` | 把 CPU 端的 `pos / nrm / rad / phs` 写回纹理数组（动画每帧调）；`rad` 写负数 = 隐藏这个泼溅 |
| `take(start)` / `append(block)` | 快照一段 / 把快照接到末尾（分块生成、缓存用） |
| `grow(n, hardMax = Infinity)` | 扩到至少 `n` 个（按 1.25 倍涨，不超过 `hardMax`） |
| `trim()` | 把容量收到实际数量（生成完就调，少占内存；动画集合少传空行） |
| `textures()` | 生成四张 `THREE.DataTexture`（渲染器内部用） |

### 模块级函数

| 函数 | 作用 |
|---|---|
| `buildOccluders(sets, lights, { res, soft, ao })` | 按一组集合建共用的遮挡图（投影 + 遮蔽），结果传给 `bake(..., { occluders })`；外壳会自动给所有不透明集合建一份 |
| `moveOccluderLight(occ, L, p)` | 灯挪了位置：重建这盏灯在 `occ` 里的阴影图 |
| `relightSets(sets, i, p, color?)` | 一盏灯同时重烘到好几个集合上：先在所有集合上把受影响的泼溅重置好，共用的阴影图每份只重建一次，再各自重扫。返回真正重烘了的集合数（灯位、颜色、半径都没变的集合和没烘过的集合不算） |

### SplatRenderer

| 成员 | 含义 |
|---|---|
| `new SplatRenderer(set, additive = false, groupOff = null, billboard = false, snap = false)` | 一个集合一个渲染器；`additive` = 发光通道；`groupOff` 是 16 个 `Vector3` 的数组（几个渲染器共用同一个就能整组平移）；`billboard` = 圆盘永远正对相机；`snap` = 像素吸附（不透明集合默认开，发光集合默认关） |
| `scene` / `mesh` / `material` / `geometry` / `tex` | three.js 对象；`scene` 可以直接丢给 `renderer.render(scene, camera)` |
| `uniforms` | 见下表 |
| `snapOn` / `glowHz` | 这个渲染器开没开像素吸附（外壳统一开关时用）/ 发光闪烁的时钟量化成多少 Hz 的台阶 |
| `refresh()` | 集合在渲染器建好后又长大了（`append` / `grow`）时重建索引与纹理 |
| `upload()` | `set.dirty` / `dirtyC` 时把纹理重新上传 |
| `setStride(s)` / `setTime(t)` | 抽稀（每隔 `s` 个画一个，倒影那一遍省性能用）/ 时间（发光闪烁的时钟 `uGlowT` 跟着 `glowHz` 量化） |
| `setGlow({ on = true, hz = 0 })` | 发光集合的内置闪烁：`on: false` = 关掉闪烁和漂移（场景自己在 CPU 上驱动亮度时用）；`hz > 0` = 把闪烁时钟量化成台阶（30 帧/秒的成片里 10 Hz 就是「一拍三」） |
| `setSnap(on, lowW, lowH)` | 开关像素吸附；`lowW/lowH` 是低分辨率渲染目标的像素尺寸（不传就沿用上次的） |
| `setSpecular(lights, env, shininess)` | 高光：参与高光的灯（最多 8 盏）、反射方向的环境色、锐度。泼溅自己的 gloss 在 `put` 时给；外壳每帧把相机位置写进 `uEye` |
| `setWater(o)` | 水面：`o = { y, reflect, gain, band, crest, spec, ripple: [幅度, 尺度, 速度], distort: [横, 纵] }`（都可以不写）。标了 water 的泼溅在片元里逐像素取倒影纹理、叠波纹和灯的碎高光；倒影纹理由外壳先画一遍镜像的场景得到 |
| `setMirror(on, y = 0, grow = 1, cull = 0.02)` | 倒影遍：`on` 时把集合关于高度 `y` 的水平面镜像后画（水面自己、`y + cull` 以下的东西不画），半径放大 `grow` 倍（配合 `setStride(2)` 抽稀时用 1.45 左右）。画这一遍时 `tRefl` 必须置空，画完再绑回去（外壳在做） |
| `dispose()` | 释放 GPU 资源 |

| uniform | 默认 | 含义 |
|---|---|---|
| `uPix` | 外壳设置 | 视深为 1 处一个低分辨率像素的世界尺寸 |
| `uMaxPx` | 7（发光 48） | 单个泼溅最多占几个低分辨率像素 |
| `uMinPx` | 0.9 | 压扁后的短轴至少几个像素 |
| `uCover` | 1.13 | 半径相对网格间距的放大 |
| `uJitter` | 0.03 | 共面泼溅之间的随机深度；贴着体表的叠层调小到 0.004 |
| `uBillboard` | 0 | 1 = 正对相机 |
| `uSnap` / `uLowSize` | 0 / (1,1) | 像素吸附开关 / 低分辨率像素尺寸。开着时每个泼溅画成 `kMaj × kMin` 的像素块（见 `look.md`） |
| `uTime` | 0 | 动画时间（发光呼吸 / 火花闪烁） |
| `uGlowT` | 0 | 发光闪烁用的时钟：默认等于 `uTime`；`setGlow({ hz })` 之后是量化成台阶的值（不量化的话，每颗泼溅一个 `sin`，量化到色板后成片像素乱跳） |
| `uGlowOn` | 1 | 0 = 关掉内置闪烁和漂移（场景自己按物理驱动亮度时用） |
| `uStride` / `uCount` | 1 / count | 抽稀（每隔几个画一个）/ 总数 |
| `uSpecN` `uSpecPos[8]` `uSpecCol[8]` | 0 | 参与高光的灯：数量 / 位置 + 半径 / 颜色 |
| `uEye` `uEnv` `uShin` | (0,0,0) / 0 / 48 | 相机世界坐标（高光按它算）/ 反射方向的环境色 / 高光锐度 |
| `uGroupOff[16]` | 全零 | 每组一个平移向量 |
| `tRefl` | null | 倒影纹理（水面按屏幕坐标取样）；倒影遍里必须置空 |
| `uMirror` `uWaterY` `uCullY` `uGrow` | 1 / 0 / −1e9 / 1 | 倒影遍开关 / 水面高度 / 倒影遍丢掉多高以下的东西 / 半径倍率 |
| `uWaterOn` | 0 | 1 = 逐像素水面着色开 |
| `uWaterRip` | (0.045, 1, 1) | 波纹：坡度幅度 / 空间尺度 / 速度 |
| `uWaterDist` | (0.012, 0.045) | 波纹把倒影推开多远（屏幕 uv）：横向 / 纵向 |
| `uWaterLook` | (0.42, 0.85, 0.55, 0.06) | 基础反射率 / 倒影亮度 / 波面明暗带强度 / 波峰亮线强度 |
| `uWaterSpec` | 0.35 | 灯在水面上的碎高光强度 |

## splatkit-resolve.js — 量化与抖动

```js
import { Resolve, DITHER_DEFAULTS, DITHER_BAND, DITHER_MAX } from 'splatkit/splatkit-resolve.js';
const resolve = new Resolve(makePalette(hexList));
```

| 成员 | 作用 |
|---|---|
| `medianPasses` | 条件中值滤波跑几遍（默认 1；0 = 关掉） |
| `setMedian(n)` | 改遍数（0–3）。针孔连成片时 2 能再吃掉一些，代价是 1 像素的细节会被侵蚀——先用 `?median=2` 对比再决定 |
| `resize(lowW, lowH)` | 换尺寸时重建量化目标 |
| `setSource(tex)` | 泼溅颜色通道的纹理 |
| `setDither({ strength, gap, edge, far })` | 四个抖动量（默认 `{ 0, 0.125, 0.035, 0.07 }`，上限 `DITHER_MAX`） |
| `setGain(g)` | 量化前的曝光：整幅太暗 / 太亮时调它，别去改场景里的灯 |
| `render(renderer)` | 中值 → 量化 → 最近邻放大到屏幕 |
| `dispose()` | 释放 |

## splatkit-sky.js — 天空渐变

```js
import { Sky } from 'splatkit/splatkit-sky.js';
const sky = new Sky({ zenith: 0x04060e, horizon: 0x255685, ground: 0x0f1b38, horizonY: 0, sharp: 0.8, groundSharp: 9, dither: 0.03 });
sky.setCamera(camera); sky.render(renderer, colorRT);   // setCamera(camera, true) = 按镜像后的方向取色（倒影那一遍用）
```

场景里不用自己建，写 `scene.sky = { … }` 外壳就会画（先画、不写深度，之后的泼溅照常盖住它）。

| 字段 | 默认 | 含义 |
|---|---|---|
| `zenith` / `horizon` / `ground` | 0x04060e / 0x1c3d6c / 同 `horizon` | 天顶 / 地平线 / 地平线以下的颜色（hex） |
| `horizonY` | 0 | 地平线抬多高（视线仰角的正弦） |
| `sharp` | 0.6 | 天顶方向的过渡曲线（越小越快到天顶色） |
| `groundSharp` | 6 | 地平线以下多快变成地面色 |
| `dither` | 0.02 | 仰角上的 8×8 Bayer 抖动幅度：0 = 硬边色带，越大过渡带越宽 |
| `glows` | — | 最多 4 团光晕：`[{ dir: [x,y,z], color: [r,g,b], radius, dither }]`（月亮、太阳周围被照亮的那圈天空）。倒影那一遍里它们会跟着天空一起上下颠倒 |

## splatkit-shape.js — 造型与采样

```js
import { ellipsoid, box, disc, heightfield, tube, sheet, loft, edgeLine, grid, borderGrid, densityGrid, spacingRadius, COVER, norm, add3, sub3, scale3, cross3, lerp3 } from 'splatkit/splatkit-shape.js';
```

**通用参数**（`ellipsoid / box / disc / heightfield / tube` 都吃）：`rnd`（必填，`mulberry32` 的返回值）、`n` 或 `density`（每世界单位² 多少个）、`color`（`[r,g,b]` 或 `(p, n, u, v) => [r,g,b]`）、`emissive`（同形）、`amp` / `phase`、`radius`（直接给半径，不按间距算；`tube` 里叫 `splatRadius`）、`border`、`cover`、`mask(p, u, v)`（返回 false 的点不生成）。

**`density` 可以是函数** `(p, n) => 每世界单位² 多少个`：按位置分配密度（典型写法 `(p, n) => view.density(p, perPx, n)`）。这时：

- 走 `densityGrid`（分块抖动网格），每个点的半径按它自己的密度算（`cover × √(1/d)`）；
- `o.border` **不生效**（要干净的边就另加 `edgeLine`）；
- 给了 `o.n` 就忽略密度函数；
- `o.blocks` 指定分几块（默认按面积自动，每块约 3×3 世界单位，最多 32×32）。

**返回值**：`{ n: 实际数量, radius: 平均半径, area }`（`tube` 另有 `length`）——用来记「各部分用了多少泼溅」。

| 函数 | 形状 | 特有参数 |
|---|---|---|
| `ellipsoid(set, o)` | 椭球 / 球 / 穹顶 | `c` 中心，`r` 半径（数字或 `[rx,ry,rz]`），`thetaMax` 极角上限，`shape(l, u, v)` 半径倍数（揉成不规则石头 / 灌木 / 云；给了之后法线用有限差分重算） |
| `box(set, o)` | 盒子 | `c`，`size [sx,sy,sz]`，`faces`（`'xXyYzZ'`，小写 = 负方向，默认六面） |
| `disc(set, o)` | 圆盘 / 圆环 | `c`，`r` 外半径，`inner` 内半径，`normal`（默认朝上） |
| `heightfield(set, o)` | 高度场（地面 / 地形） | `x0,x1,z0,z1`，`h(x, z) → y` |
| `tube(set, o)` | 管 / 柱 / 锥 / 茎 | `path(s) → [x,y,z]`（s ∈ [0,1]），`radius`（数字或 `s => r`），`splatRadius`（泼溅自己的半径，别和 `radius` 搞混）；颜色回调是 `(p, n, s, th, u, v)` |
| `sheet(n, aspect, rnd, surf, nrm, fn, border)` | 薄片（鳍、帆、叶片、屋顶、窗、门） | `surf(u,v) → p`，`nrm` 常量或 `(u,v) => n`；`fn(p, n, u, v, edge)` 里自己 `put`（数量 `n` 与半径 `spacingRadius(area, n)` 自己算） |
| `loft(n, aspect, rnd, surf, center, fn, border)` | 放样面 | `surf(s, th) → p`，`center(s)` 用来把法线定向朝外；`fn(p, n, s, th, u, v, edge)` |
| `edgeLine(n, rnd, pts, fn)` | 沿折线排点（把轮廓钉成干净的线） | `pts = [[x,y,z], …]`，`fn(p, f)` |
| `sampleGeometry(set, geometry, o)` | 现成 `THREE.BufferGeometry` → 泼溅 | `matrix`，`densityFn(face)` 密度倍率；不给 `color` 就用顶点色。**不吃密度函数**（只有 `density` / `n` / `densityFn`） |
| `spacingRadius(area, n)` | 间距半径 = `1.15 × √(area/n)` | — |
| `grid` / `borderGrid` | 参数域 `[0,1]²` 上取点 | `grid(n, aspect, rnd, fn)`；`borderGrid` 边界点钉在边上 |
| `densityGrid(area, aspect, dOf, rnd, surf, fn, blocks)` | 变密度抖动网格 | `surf(u, v) → [p, n]` 或假值，`dOf(p, n)` 密度，`fn(p, n, u, v)` |

## splatkit-color.js / splatkit-palette.js — 颜色与调色板

`splatkit-color.js` 不依赖 three，Node 脚本也能 import。

| 函数 | 作用 |
|---|---|
| `hex(0xrrggbb)` / `toHex([r,g,b])` / `toCss` | 换算（0..1 的数组 ↔ hex） |
| `mix3(a, b, t)` / `scale3(c, k)` / `lerp3` | 混色 / 缩放 |
| `ramp(stops, t)` | 分段线性色带，`stops = [[t, color], …]` |
| `pigments({ 名字: hex })` | 命名颜料 → `{ 名字: [r,g,b] }` |
| `luma(c)` / `dist3(a, b)` | 亮度 / 色差 |
| `pairGaps(hexList, max = 0.4)` | 所有色对的色差（升序去重） |
| `gapHoles(hexList, max, top)` | 色差之间最宽的缺口 |
| `suggestGap(hexList)` | 建议的抖动门槛（最宽缺口的中间值） |
| `makePalette(hexList)`（在 `-palette.js`） | → `{ arr: Vector3[], n, hex }`，按亮度从暗到亮排（`arr[0]` 最暗、`arr[n-1]` 最亮） |

## splatkit-noise.js

`mulberry32(seed)`（带 `.state()`，可以存下来接着抽）、`seedOf(str, i)`、`clamp`、`lerp`、`smoothstep`、`ease`、`vnoise(x, y, s)`（二维 value noise，0..1）、`fbm(x, y, oct, s)`、`ridged(x, y, oct, s)`。全是纯函数，同一个种子 / 坐标永远给同一个数。

## splatkit-camera.js

`orbitOf(base)`、`setOrbit(base, yaw, pitch, dist)`、`OrbitRig(base)`（`update(dt)` / `snap()` / `toManual()` / `toAuto()`）、`applyPose(cam, pose, base)`、`clampPose(p)`。`base = { pos, target, fov, swing }`。自动摇摆：左右 ±0.24 弧度、俯仰微动、距离缓慢呼吸，幅度乘 `swing`。

## splatkit-harness.js — 固定外壳

```js
import { startHarness } from 'splatkit/splatkit-harness.js';
startHarness(scene);   // scene = scene.js 的默认导出
```

外壳负责：渲染器与尺寸、像素倍率、渲染循环、界面与键盘、抓帧钩子、上下文丢失恢复、帧率保护，以及**把机位 / 像素尺寸算好交给场景**。

### 场景字段

| 字段 | 含义 |
|---|---|
| `palette` | 成片调色板（hex 数组），必填 |
| `camera` | `{ pos, target, fov, swing, margin }`。`swing` = 自动摇摆幅度（0 = 机位不动）；`margin = [mx, my]` = 画面外密度余量（默认 `[1.65, 1.25]`，见 `look.md` 的「性能」） |
| `static` | `false` = 声明「画面里有随时间变的东西」，外壳就不做按需渲染的静止判定。默认按「没有水面、没有发光集合、没有 `update`」自动判定为静止 |
| `background` | 兜底背景色（默认取调色板最暗一档；开了 `sky` 之后只看得到地平线以下的一小条） |
| `sky` | 天空渐变 `{ zenith, horizon, ground, horizonY, sharp, groundSharp, dither }` |
| `dither` | `{ strength, gap, edge, far }` |
| `near` / `far` | 相机裁剪面（默认 0.3 / 400；放了 300 米外的云和月亮要写 `far: 900`） |
| `snap` | `false` = 关掉像素吸附（默认开） |
| `glowFlicker` | `false` = 关掉所有发光集合的内置闪烁（默认开；集合自己写 `flicker.on` 单独定） |
| `glowFlickerHz` | 内置闪烁的台阶频率（默认 0 = 不量化；集合自己写 `flicker.hz` 单独定） |
| `build({ detail, capture, THREE, view })` | 生成场景，返回 `{ solid, glow, light, water, update, stats, keepLightGrid, glowSnap, glowBillboard }` |

### build 的返回值

| 字段 | 含义 |
|---|---|
| `solid` / `glow` | 不透明集合 / 发光集合的数组（空集合会被外壳过滤掉） |
| `light` | `{ lights: [{ p, color, radius, shadow? }], ambient, wrap, sky, specular, shadows }`，外壳用它给所有还没烘过的集合烘焙光照。`specular = { env, shininess, lights? }` 高光；`shadows = { res, soft, ao }` 投影 + 遮蔽（外壳会按所有不透明集合建一份共用的遮挡图） |
| `update(t, dt)` | 每帧调用；改过 CPU 端位置后要调 `set.sync()`，外壳负责上传 |
| `stats()` | 场景自己的诊断，合并进 `__splat.stats()`（示例返回 `parts`：各部分用了多少泼溅） |
| `keepLightGrid` | `true` = 烘焙时留网格和每个泼溅的受光量（每百万泼溅约 21 MB），之后可以 `relight` / `relightSets` / `syncColor` |
| `glowSnap` | `true` = 发光集合也做像素吸附（默认不吸附，光晕要靠大而淡的圆盘叠出来）；集合自己写 `snap` 单独定 |
| `glowBillboard` | `false` = 发光集合不正对相机（默认正对） |
| `water` | 水面：`{ y: 水面高度, reflect, gain, band, crest, spec, ripple, distort, mirror: { stride, grow, filter } }`（都可以不写）。场景里有标了 `water` 的不透明泼溅时才生效；外壳据此多画一遍倒影通道（默认全画、最近邻取样）。`?water=0` 关掉做对比 |

### build 的入参

| 入参 | 含义 |
|---|---|
| `detail` | 密度倍率（`?detail=`，0.05–8）；场景自己决定怎么用（示例里乘在密度函数上） |
| `capture` | 是否抓帧模式 |
| `THREE` | three 命名空间（要建几何体时用，不用自己 import） |
| `view` | 视口信息（见下表） |

| `view` 成员 | 含义 |
|---|---|
| `pos` / `target` / `fov` | 机位（和 `camera` 一样） |
| `lowW` / `lowH` / `scale` | 内部分辨率与像素倍率 |
| `pix` | 视深为 1 处一个低分辨率像素的世界尺寸 |
| `density(p, perPx = 1.5, n = null, off = view.offScreen, cap = Infinity)` | 要让屏幕上每个像素落 `perPx` 个泼溅，这个点需要多少密度（每世界单位²）。`n` 是法线（斜面按 `|n·v|` 折算）；`off` 是画面外的倍数；`cap` 是密度上限。公式见 `look.md` |
| `perPx(p, density, n = null)` | 反过来：按这个密度铺，这里每像素会落几个 |
| `inView(p, mx, my)` | 当前机位（含自动摇摆的余量）看不看得见这个点；默认余量来自 `camera.margin`（`[1.65, 1.25]`） |
| `offScreen` / `backFace` | 画面外 / 背对镜头的面铺多少倍（0.25 / 0.35） |

### 网址参数

`?capture` · `?size=WxH` · `?aspect=9:16` · `?scale=1|2|3|4|6` · `?view=refl`（只看倒影纹理）· `?water=0`（关掉水面）· `?strength= &gap= &edge= &far=` · `?gain=` · `?detail=0.05..8` · `?t=秒` · `?hud=0` · `?snap=0`（关掉像素吸附做对比）· `?idle=0`（关掉按需渲染做对比）· `?median=0..3`（中值滤波遍数，默认 1）。

**键盘**（实时模式）：拖动环绕 · 滚轮推近 · 双击回正 · 空格暂停 · `G` 像素倍率 · `R` 回正 · `H` 隐藏界面。

### 抓帧钩子 `window.__splat`

| 成员 | 作用 |
|---|---|
| `ready` | 场景生成完毕（脚本等这个） |
| `step(t)` | 把时间设到 `t` 秒并立刻画一帧（固定时钟，逐位可复现） |
| `render()` / `hold(on)` | 立刻画一帧 / 冻结场景动画（只让相机动） |
| `freeze()` | 冻结机位（把当前机位变成手动机位），之后 `step(t)` 只推进场景动画——`check.mjs --motion` 量「相邻两帧多少像素在变」时用，免得相机摇摆把整屏都算成变化 |
| `pose(yaw, pitch, dist)` / `auto()` | 手动机位 / 回到自动摇摆 |
| `setScale(n)` `setDither(k, v)` `setGain(g)` | 运行时改参数 |
| `dataURL()` | 画布的 PNG（`toDataURL`） |
| `waterInSight()` / `waterTruth()` | 诊断：当前机位下水面在不在视野里（包围盒 + 放宽 6% 的视锥）/ 逐个水面泼溅投影到屏幕上数一数有几个落在画面里。`waterTruth() > 0` 时 `waterInSight()` 必须为 true |
| `stats()` | 见下表 |
| `scene` | 场景 `build()` 的返回值（调试用） |

| `stats()` 字段 | 含义 |
|---|---|
| `splats` / `solid` / `glow` | 泼溅总数 / 各不透明集合数量 / 各发光集合数量 |
| `dropped` | 因为集合容量不够被丢掉的泼溅数（应为 0） |
| `snap` | 像素吸附是否开着 |
| `frames` / `idle` | 实时模式下真正画出去的帧数 / 上一帧有没有因为「画面没变」被跳过 |
| `reflSkip` | 倒影那一遍被跳过的次数（水面不在视野里就跳过） |
| `median` | 中值滤波遍数 |
| `water` | 水面（倒影通道 + 逐像素水面）是否开着 |
| `perPx` | `{ p10, median, p90 }`：画面内每个像素落几个泼溅（1–2 最好） |
| `block` | `{ p10, median, p90 }`：吸附后像素块的长边（1 = 一个泼溅正好一个像素） |
| `scale` `lowW` `lowH` `devW` `devH` `view` | 当前渲染状态（`view` = `beauty` 成片 / `refl` 倒影纹理） |
| `palette` / `paletteHex` | 调色板大小 / hex 列表 |
| `buildMs` / `fps` | 生成耗时 / 实时帧率 |
| 场景自己的 `stats()` | 场景 `build()` 返回值里的 `stats()` 函数给什么就合并进来（示例返回 `parts`：各部分用了多少泼溅） |
