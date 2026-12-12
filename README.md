# pixel-splat

把一个三维场景采样成几十万到几百万个「硬边小方块」，不排序、靠深度测试堆出体积，吸附到像素网格后再量化到一张固定调色板上、最近邻放大——出来的就是有体积、有光影、有纹理的像素画。

场景全部由代码生成（一个种子决定全部），所以同一个 `t` 每次渲染出来的图逐位相同。

> A small engine + workflow for building 3D scenes that look like hand-pixelled pixel art. Surfaces are sampled into hard-edged splats at a density chosen per screen pixel from the camera, lit by baked point lights, snapped to the pixel grid, then quantized to a fixed palette with ordered dither and upscaled with nearest-neighbour. Everything is generated in code from a seed, so stills are bit-reproducible. Node ≥ 22 + Chrome, no `npm install`.

![便利店示例成片](docs/shot-convenience-store.png)

## 快速开始

需要 Node.js ≥ 22 和 Chrome / Chromium（用 `--chrome <路径>` 或环境变量 `CHROME_PATH` 指定），浏览器要支持 WebGL2。不需要 `npm install`。

```bash
git clone https://github.com/DawnLck/pixel-splat.git
cd pixel-splat

# 实时看示例场景（ES 模块必须走 http，不能直接双击 index.html）
node skills/pixel-splat/scripts/serve.mjs --root examples/convenience-store --open

# 自检 + 出一张图（1280×720 约 121 万泼溅，生成 1 秒左右）
node skills/pixel-splat/scripts/check.mjs --project examples/convenience-store --size 1280x720 --png exports/check.png

# 出成片
node skills/pixel-splat/scripts/capture.mjs --project examples/convenience-store --size 1920x1080 --t 0 --out exports/shot.png

# 从模板建一个新场景
node skills/pixel-splat/scripts/new-project.mjs my-scene
```

## 原理

一张图从 `scene.js` 到屏幕上的像素块，中间走七步：

![管线](docs/pipeline.png)

其中三步决定了「像不像像素画」；场景里有水面时，还会多画一遍。

**像素吸附。** 每个泼溅挪到最近的像素中心、画成 `k×k` 的方块，轮廓的阶梯才是直的。下图是模板灯塔同一处放大 12 倍，左边关掉吸附（`?snap=0`），泼溅是圆盘、轮廓是弧线。

![像素吸附前后](docs/snap.png)

**密度兜底。** 密度不够时，吸附会把每个泼溅放大成更大的块把底盖住——宁可那一块粗一点也不露底。下图是便利店货架放大 6 倍，密度减半（`?detail=0.5`）之后窗框、砖缝开始糊，`check.mjs` 报的「吸附后像素块 p90」从 3 涨到 4。

![密度兜底](docs/density.png)

**调色板量化。** 每个像素只允许落在调色板里（下面是便利店示例的 28 色）；两个候选色之间用 8×8 Bayer 矩阵抖动，默认 `dither.strength = 0` 不抖，右边是 `?strength=0.4`。

![调色板量化与抖动](docs/quantize.png)

**水面与倒影。** 有水面时多画一遍：场景关于水面镜像存成一张纹理，水面泼溅按屏幕坐标去取它。下图是同一处路面：关掉水面（`?water=0`）、成片、以及倒影纹理本身（`?view=refl`）。

![水面与倒影](docs/water.png)

## 目录

```
skills/pixel-splat/          技能包本体
├── SKILL.md                 从这里读起：什么时候用、场景契约、六条硬规矩、工作循环
├── references/              look（画风与数字）· api（引擎 API）· scene（写场景的方法）
│                            · capture（出片与自检）· pitfalls（踩过的坑）
├── assets/lib/              引擎库（splatkit-*.js）+ 离线 three r187
├── assets/templates/scene/  可直接跑的模板工程（index.html + scene.js）
└── scripts/                 new-project · serve · capture · check · palette-from-image
                             （lib/ 下是零依赖的 Chrome 驱动与 PNG 编解码）

examples/convenience-store/  示例场景：雨后夜晚的便利店
docs/                        本文件用到的原理配图与截图
```

每个工程自带一份 `lib/`（引擎 + three），所以拷走一个工程目录就能独立跑。

模板工程 `assets/templates/scene/`（礁石灯塔）跑出来的成片：

![模板场景成片](docs/shot-lighthouse.png)

## 示例：便利店

`examples/convenience-store/` 是一个 1.21M 泼溅（1280×720）的夜景：门面、店内货架、路面水洼与倒影、路灯、贩卖机、一只走过的黑猫。它把引擎里能用的东西都用了一遍——按视距分配密度、烘焙光照 + 投影 + 遮蔽、高光、天空渐变、水面与倒影、调色板量化、会走动的角色。

实时预览（`serve.mjs`）带一个很轻的界面：左上角是帧率、泼溅数和像素倍率，底部是操作提示——`G` 换像素倍率、空格暂停、`R` 回正、`H` 隐藏界面，鼠标拖动 / 滚轮改机位。

![实时预览界面](docs/shot-preview-ui.png)

黑猫有四个版本，用网址参数切换（`?cat=…`，加在 `serve.mjs` 打开的地址后面，或 `check.mjs --query "cat=sprite"`）。默认是 2.5D 精灵图版——四个版本里它的腿最短、比例最像猫；模型版（`?cat=model2`）是真 3D 的，但那只模型的腿偏长。

| 参数 | 版本 |
|---|---|
| （不给） / `?cat=sprite` | 2.5D 精灵图版（剪影图挤出厚度） |
| `?cat=model2` | 3D 模型版（`models/jtoastie-cat-2024.glb` + 合成步态） |
| `?cat=old` | 3D 模型版（`models/quaternius-cat-2023.glb` 自带的 Walk 片段） |
| `?cat=sprite-old` | 平面精灵图版 |
| `?cat=0` | 关掉猫（回归对比用） |

两个精灵图版本的源图没有随仓库发布，生成脚本在 `examples/convenience-store/tools/`；`design/` 里留的是出图提示词。

## 怎么参与

欢迎提 issue 和 PR。这个仓库的规矩只有几条：

- **改场景**（`scene.js`）：改完跑 `check.mjs`，「不过」的项目必须清零（页面报错 / 被丢掉的泼溅 / 调色板外颜色 / 像素块不齐 / 画面空），并且真的打开 `--png` 那张图看。
- **改引擎**（`assets/lib/`）：示例场景就是回归用例。除非是有意改画风，否则改造前后的成片应该逐像素相同——`check.mjs --png` 出图，用任意 PNG 逐像素比对工具对一下。改完记得把 `assets/lib/` 同步到 `examples/convenience-store/lib/`。
- **加功能**：先看 `references/api.md` 里现有的接口能不能做到；确实要动引擎的，说明为什么要放在引擎里而不是场景里。

引擎目前只出单帧 PNG（`--t` 可以给多个时刻各出一帧），没有序列帧 / 视频导出，也没有循环对齐、图层隔离、描边这些开发期的功能；调试视图只留了一个 `?view=refl`（看倒影纹理）。

## 许可

本仓库的代码与文档以 [MIT 许可 + 附加归属条款](LICENSE) 发布：MIT 的全部权利都保留，另加一条署名要求——再分发、改编，或用这个技能做出来的东西公开发表时，请注明来源是 [DawnLck/pixel-splat](https://github.com/DawnLck/pixel-splat)。只要求「来源」被提到，你自己做出来的东西可以任意选许可。

### 第三方内容

| 内容 | 作者 | 许可 | 位置 |
|---|---|---|---|
| three.js r187 | three.js authors | MIT（许可文件随包） | `skills/pixel-splat/assets/lib/three/`、`examples/convenience-store/lib/three/` |
| 猫模型 `jtoastie-cat-2024.glb` | J-Toastie，<https://poly.pizza/m/8GJbfM8R1A> | CC-BY 3.0 | `examples/convenience-store/models/`（`?cat=model2` 用） |
| 猫模型 `quaternius-cat-2023.glb` | Quaternius，<https://poly.pizza/m/qKICY6xla2> | CC0 | `examples/convenience-store/models/`（`?cat=old` 用） |

便利店场景里的其它内容（店面、街道、道具、两只精灵图版的猫）都是代码生成的原创内容。
