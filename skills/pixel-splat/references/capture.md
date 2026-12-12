# 出片与自检（capture.md）

脚本都在 `scripts/`，只需要 Node ≥ 22 和 Chrome / Chromium，不需要 `npm install`。
Chrome 找不到时用 `--chrome <可执行文件路径>` 或环境变量 `CHROME_PATH`。

## 实时预览

```bash
node $S/scripts/serve.mjs --root my-scene --port 8080 --open
```

ES 模块必须走 http，不能直接双击 `index.html`。页面上的操作：拖动环绕、滚轮推近、双击回正、空格暂停、`G` 像素倍率、`R` 回正、`H` 隐藏界面。
网址参数见 `api.md`（`?scale=` `?view=refl` `?aspect=9:16` `?detail=` `?snap=0` …）。

## 抓帧

```bash
# 单帧
node $S/scripts/capture.mjs --project my-scene --size 1920x1080 --t 0 --out exports/shot.png

# 多个时间点（shot_t0.png / shot_t2.5.png …）
node $S/scripts/capture.mjs --project my-scene --size 1920x1080 --t 0,2.5,5 --out exports/shot

# 换参数对照（一次加载，多组参数）
node $S/scripts/capture.mjs --project my-scene --size 1280x720 --t 0 --query "scale=3&snap=0" --out exports/nosnap.png
```

- 页面在 `?capture` 下不跑实时循环、不装界面，只按脚本给的 `t` 出帧；同一份代码每次抓出来的图**逐位相同**（场景由种子决定，相机摇摆也由 `t` 决定）。
- `--t` 给几个时刻就出几帧；不给就是 `t = 0`。
- 帧是用 `canvas.toDataURL()` 直接从画布读出来的，不经过浏览器合成器——尺寸精确到像素，也没有界面残影。
- `--query` 会原样拼进网址，可以带任何外壳参数（`snap=0`、`detail=0.5`、`view=refl`…）。

## 画幅

输出尺寸要**是像素倍率的整数倍**，否则边缘的像素块不齐（`check.mjs` 会报「不过」）。

| 用途 | `--size` | 倍率 | 内部分辨率 |
|---|---|---|---|
| 横版成片 | 1920x1080 | 2 | 960×540 |
| 竖版 Reel / 短视频 | 1080x1920 | 2 | 540×960 |
| 方形 | 1080x1080 | 2 | 540×540 |
| 4K 母版 | 3840x2160 | 4（自动档会挑 4） | 960×540 |

`fov` 是垂直视角：同一个机位，横版横向宽、竖版横向窄。竖版要单独调机位（拉远或加大 `fov`），别指望一个机位通吃。

**泼溅数随输出像素数线性增长**（密度是按「每像素落几个」算的）：示例灯塔 1280×720 是 65 万，1920×1080 是 137 万，1080×1920 是 253 万。抓帧出图没问题；实时跑到 130 万实例以上会掉帧，用 `?detail=0.5` 降密度。

## 自检

```bash
node $S/scripts/check.mjs --project my-scene --size 1280x720 --t 0 --png exports/check.png
node $S/scripts/check.mjs --project my-scene --size 1280x720 --png exports/check.png --ref my-scene/design/ref.jpg   # 对照参考图
node $S/scripts/check.mjs --project my-scene --size 1280x720 --motion 30:8     # 会动的场景：几帧换一次形
node $S/scripts/check.mjs --project my-scene --size 1280x720 --json      # 机器可读
```

硬指标（任何一条不过，退出码非 0）：

| 指标 | 含义 | 怎么修 |
|---|---|---|
| 页面报错 = 0 | 页面里抛出的异常 / `console.error` | 看报错文本，多半是场景代码的笔误 |
| 被丢掉的泼溅 = 0 | 集合扩到 3 倍容量还装不下，丢掉的泼溅数 | 加大 `new SplatSet(容量)`，或调低密度 |
| 调色板外颜色 = 0 | 成片每个像素都必须落在调色板上 | 正常量化不会产生表外颜色；出现了说明着色器 / 纹理出问题 |
| 像素块整齐 | 同一个 `倍率×倍率` 的块里所有像素同色 | 输出尺寸改成倍率的整数倍 |
| 画面不是空的 | 至少 4 种颜色 | 场景没画出来 / 相机看向空处 |
| 参考图读得出来 | 给了 `--ref` 时，参考图必须能读到 | 路径写错 / 格式不是 PNG / JPG / WebP |

软指标（只提示）：

| 指标 | 阈值 | 含义 |
|---|---|---|
| 吸附后像素块 p90 | ≥ 4 | 那里泼溅不够密，被放大成 4 像素以上的块，画面变粗。调高 `dens(perPx)`（示例默认 p90 = 3） |
| 每像素泼溅 中位 | > 4 | 密度偏高：同一个像素上落了好几个只留最近的那个，多出来的白烧性能 |
| 最常用色占比 | > 75% | 大片空白 |
| 亮度范围 p05→p95 | < 0.12 | 画面发灰 |
| 没用上的调色板颜色 | > 40% | 档位白设 |
| 相邻帧变化（`--motion fps:frames`） | 每一帧都变且平均 > 15% | 画面在沸腾：把时间量化成台阶（场景自己的动画在 `update` 里量化，引擎内置的闪烁用 `glowFlickerHz`）。全不变 = 场景里没有会动的东西 |

`--motion 30:8`：冻结机位后按 30 fps 出 8 帧，报相邻两帧之间变化的像素占比——「8 帧里 2 次换形」是像素画该有的节奏（10 Hz 的台阶实测 2 次，不量化 7 次）。

报告还会打「各部分」用了多少泼溅（场景 `stats()` 返回的 `parts`），先砍最费的那块。

### 对照参考图（`--ref`）

`--ref <参考图>`（PNG / JPG / WebP）把成片和参考图比一比，输出四个软指标：

| 指标 | 怎么算 | 提示阈值 |
|---|---|---|
| 调色板覆盖 | 参考图每个像素到调色板最近色的色差（0..1，RGB 立方体对角线归一）；给出「落在 0.08 以内的占比」和平均色差 | < 60% → 调色板表达不了参考图的一部分颜色，补档位或重新抽色板 |
| 主色分布重合度 | 两张图各自按调色板统计颜色占比，`1 − ½·Σ|差|` | < 0.4 → 先改配色和光照 |
| 亮度 p05 / p50 / p95 | 两张图各自的亮度分位 | 差得多 → 曝光或主光方向不对 |
| 分块构图差 | 16×9（竖版 9×16）网格里每格平均色的差；报平均值和最差的一格 | > 0.15 → 先对机位；画幅差超过 6% 则跳过并提示 |

参考图是写实图、成片是量化过的像素画，这些数字**不会归零**：实测成片对自己是 0.975，一张完全无关的图是 0.055。看的是和上一版比有没有更接近，不是「到 1」。

**自检通过不等于好看。** 一定要打开 `--png` 那张图看：构图、配色、光影、破洞、锯齿，只有眼睛能判断。想知道「像素吸附到底带来了什么」，跑一张 `--query "snap=0"` 对比。

## 从参考图抽调色板

```bash
node $S/scripts/palette-from-image.mjs ref1.png ref2.jpg --k 28 --out my-scene/palette
```

产出 `palette.png`（色板条）、`palette.json`（每色 hex + 占比 + 各图主色）、`palette.js`（`export const PALETTE`、`export const SUGGESTED_GAP`，直接 import 进 `scene.js`）。
图片用无头 Chrome 解码（PNG / JPG / WebP 都行）。算法是 k-means++（redmean 距离），先把每张图缩到长边 480 再取色——细节噪声少，主色更稳。

## 新建工程

```bash
node $S/scripts/new-project.mjs my-scene [--force]
```

把 `assets/lib`（引擎库 + 离线 three r187）和模板页面拷进目标目录，并把 import map 改成本地路径。之后只改 `my-scene/scene.js`。
`lib/` 一般不用动；要升级引擎就重新跑一次 `new-project.mjs --force`（会覆盖 `scene.js`，先备份）。

## 排错

| 现象 | 原因 |
|---|---|
| `找不到 Chrome / Chromium` | `--chrome <路径>` 或 `CHROME_PATH` |
| 页面一直不 ready | 场景 `build()` 抛错了；`check.mjs` / `capture.mjs` 会把页面报错打出来 |
| Linux 上很慢 | 没有显卡，走 SwiftShader 软件渲染；能出图，但会慢 |
| 抓出来的图带界面 | 页面没走 `?capture`（脚本会自动加），或者场景自己往 `document.body` 上加了元素 |
| 自己写的调试脚本打不开页面 | 用 `new URL(..., import.meta.url).pathname` 拼路径时中文会被百分号编码；改用 `path.resolve()` |
