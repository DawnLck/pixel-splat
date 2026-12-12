// 抓帧：无头 Chrome 按固定时钟出 PNG（单帧，或多个时刻各一帧）。
//
//   node capture.mjs --project <场景目录> --size 1920x1080 --t 0 --out exports/shot.png
//   node capture.mjs --project <场景目录> --size 1080x1920 --t 0,2.5,5 --out exports/shot      # 多帧：shot_t0.png …
//
// 页面在 ?capture 下不跑实时循环，只按脚本给的 t 出帧，所以同一份代码每次抓出来的图逐位相同。
// 其它参数：--page index.html · --query "scale=3" · --chrome <可执行文件> · --quiet
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { openScene, arg, flag, parseSize } from './lib/cdp.mjs';
import { dataUrlToBuffer } from './lib/png.mjs';

const argv = process.argv.slice(2);
if (flag(argv, 'help') || !argv.length) {
  console.log(`用法：
  node capture.mjs --project <场景目录> [--page index.html] [--size 1920x1080]
                   [--t 0 | --t 0,2.5,5] [--out <文件或目录>] [--query "scale=3"] [--chrome <路径>] [--quiet]`);
  process.exit(0);
}
const project = path.resolve(arg(argv, 'project', '.'));
const page = arg(argv, 'page', 'index.html');
const size = parseSize(arg(argv, 'size', '1280x720'));
const out = path.resolve(arg(argv, 'out', path.join(project, 'exports', 'shot')));
const query = arg(argv, 'query', '');
const chrome = arg(argv, 'chrome');
const quiet = flag(argv, 'quiet');

const times = String(arg(argv, 't', '0')).split(',').map(Number);
if (!times.length || times.some((t) => !Number.isFinite(t))) { console.error('--t 是秒数，多个用逗号隔开：--t 0,2.5,5'); process.exit(2); }

const t0 = Date.now();
const scene = await openScene({ root: project, page, size, query, chrome });
const { page: p, errors } = scene;
try {
  const stats = await p.evaluate('window.__splat.stats()');
  if (!quiet) {
    console.log(`场景就绪：${(stats.splats / 1e6).toFixed(2)}M 泼溅 · 生成 ${stats.buildMs} ms · 像素 ×${stats.scale}（内部 ${stats.lowW}×${stats.lowH} → 输出 ${stats.devW}×${stats.devH}）· 调色板 ${stats.palette} 色`);
  }
  const files = [];
  mkdirSync(path.dirname(out), { recursive: true });
  for (let i = 0; i < times.length; i++) {
    const t = times[i];
    const url = await p.evaluate(`(window.__splat.step(${t}), window.__splat.dataURL())`);
    const buf = dataUrlToBuffer(url);
    const file = times.length > 1 ? `${out}_t${t}.png` : out.endsWith('.png') ? out : `${out}.png`;
    writeFileSync(file, buf);
    files.push(file);
    if (!quiet) console.log(`  t=${t}s → ${path.relative(process.cwd(), file)}（${(buf.length / 1024).toFixed(0)} KB）`);
  }
  if (errors.length) {
    console.error(`页面报了 ${errors.length} 个错：\n  ` + errors.slice(0, 10).join('\n  '));
    process.exitCode = 1;
  }
  if (!quiet) console.log(`完成：${files.length} 帧，用时 ${((Date.now() - t0) / 1000).toFixed(1)} 秒`);
} finally {
  await scene.close();
}
process.exit(process.exitCode || 0);   // 不等残留的句柄：脚本跑完就该立刻退出
