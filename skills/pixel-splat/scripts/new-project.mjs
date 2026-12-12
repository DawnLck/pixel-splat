// 新建一个场景工程：把引擎库（lib/，含离线 three）和模板页面拷进目标目录，import map 改成本地路径。
//   node new-project.mjs <目标目录> [--force]
// 之后只需要改 <目标目录>/scene.js；看效果用 serve.mjs，出图用 capture.mjs，自检用 check.mjs。
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ASSETS = path.resolve(HERE, '../assets');
const argv = process.argv.slice(2);
const target = argv.find((a) => !a.startsWith('--'));
if (!target) { console.error('用法：node new-project.mjs <目标目录> [--force]'); process.exit(2); }
const dir = path.resolve(target);
const force = argv.includes('--force');
if (existsSync(path.join(dir, 'scene.js')) && !force) { console.error(`${dir} 里已经有 scene.js 了；要覆盖就加 --force`); process.exit(2); }

mkdirSync(dir, { recursive: true });
cpSync(path.join(ASSETS, 'lib'), path.join(dir, 'lib'), { recursive: true });
for (const f of ['index.html', 'scene.js']) {
  let s = readFileSync(path.join(ASSETS, 'templates', 'scene', f), 'utf8');
  s = s.replace(/"\.\.\/\.\.\/lib\//g, '"./lib/');           // import map 指向拷过来的本地 lib
  s = s.replace(/node <skill>\/scripts\/serve\.mjs --root <这个目录>/, 'node <skill>/scripts/serve.mjs --root .');
  writeFileSync(path.join(dir, f), s);
}
console.log(`工程已建好：${dir}`);
console.log(`  index.html   页面外壳（import map + 启动）`);
console.log(`  scene.js     场景本身——只改这个文件`);
console.log(`  lib/         引擎库 + three r187（离线可跑，一般不用动）`);
console.log(`下一步：node <skill>/scripts/serve.mjs --root ${dir} --open      看实时效果`);
console.log(`        node <skill>/scripts/check.mjs --project ${dir}          自检`);
console.log(`        node <skill>/scripts/capture.mjs --project ${dir} --size 1920x1080 --t 0 --out exports/shot.png`);
