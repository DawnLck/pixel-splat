// 零依赖的无头 Chrome 驱动：直接走 DevTools 协议（WebSocket，Node ≥ 22 自带）。
// 不需要 npm install，也不依赖 playwright / puppeteer——换一台只有 Node 和 Chrome 的机器也能跑。
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const CANDIDATES = {
  darwin: [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
  ],
  linux: ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/snap/bin/chromium'],
  win32: [
    path.join(process.env['PROGRAMFILES'] || 'C:/Program Files', 'Google/Chrome/Application/chrome.exe'),
    path.join(process.env['PROGRAMFILES(X86)'] || 'C:/Program Files (x86)', 'Google/Chrome/Application/chrome.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'Google/Chrome/Application/chrome.exe'),
  ],
};

// 各平台能拿到硬件 WebGL2 的启动参数。macOS 用 Metal；Linux 没显卡时退回 SwiftShader 软件渲染（慢，但能出图）
const GPU_ARGS = {
  darwin: ['--use-angle=metal', '--enable-gpu', '--ignore-gpu-blocklist', '--enable-webgl'],
  linux: ['--ignore-gpu-blocklist', '--enable-webgl', '--enable-unsafe-swiftshader'],
  win32: ['--ignore-gpu-blocklist', '--enable-webgl'],
};

export function findChrome(explicit) {
  for (const p of [explicit, process.env.CHROME_PATH, ...(CANDIDATES[process.platform] || [])].filter(Boolean)) {
    if (existsSync(p)) return p;
  }
  throw new Error('找不到 Chrome / Chromium：用 --chrome <可执行文件路径> 或环境变量 CHROME_PATH 指定');
}

export async function launch({ chrome, width = 1280, height = 720, extraArgs = [] } = {}) {
  const bin = findChrome(chrome);
  const dir = mkdtempSync(path.join(os.tmpdir(), 'splatkit-chrome-'));
  const args = [
    '--headless=new', '--remote-debugging-port=0', `--user-data-dir=${dir}`, `--window-size=${width},${height}`,
    '--no-first-run', '--no-default-browser-check', '--hide-scrollbars', '--mute-audio', '--force-color-profile=srgb',
    '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows',
    ...(GPU_ARGS[process.platform] || []), ...extraArgs, 'about:blank',
  ];
  // detached：Chrome 自己一个进程组，退出时整组一起杀（否则渲染进程 / GPU 进程会留下来变成孤儿）
  const proc = spawn(bin, args, { stdio: ['ignore', 'ignore', 'pipe'], detached: true });
  const wsUrl = await new Promise((resolve, reject) => {
    let buf = '';
    const timer = setTimeout(() => reject(new Error('Chrome 启动超时（20 秒）')), 20000);
    proc.stderr.on('data', (d) => {
      buf += d.toString();
      const m = buf.match(/DevTools listening on (ws:\/\/\S+)/);
      if (m) { clearTimeout(timer); resolve(m[1]); }
    });
    proc.on('exit', (code) => { clearTimeout(timer); reject(new Error(`Chrome 提前退出（${code}）：${buf.slice(-400)}`)); });
  });
  const close = async () => {
    try { process.kill(-proc.pid, 'SIGKILL'); } catch { try { proc.kill('SIGKILL'); } catch {} }
    await new Promise((r) => { if (proc.exitCode !== null || proc.signalCode) r(); else { proc.once('exit', r); setTimeout(r, 2000); } });
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  };
  return { proc, wsUrl, close };
}

// 一条 WebSocket 上可以挂多个会话（每个标签页一个 sessionId）
class Connection {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    this.listeners = new Map();     // sessionId → Set(fn)
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString());
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(`${msg.error.message}${msg.error.data ? ' — ' + msg.error.data : ''}`));
        else resolve(msg.result);
      } else if (msg.method) {
        for (const fn of this.listeners.get(msg.sessionId) || []) fn(msg.method, msg.params);
      }
    });
  }
  send(method, params = {}, sessionId) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }
}

class Page {
  constructor(conn, sessionId) { this.conn = conn; this.sessionId = sessionId; }
  send(method, params) { return this.conn.send(method, params, this.sessionId); }
  on(fn) {
    if (!this.conn.listeners.has(this.sessionId)) this.conn.listeners.set(this.sessionId, new Set());
    this.conn.listeners.get(this.sessionId).add(fn);
  }
  // 在页面里执行表达式；Promise 会被等；返回可序列化的值
  async evaluate(expression, { awaitPromise = true } = {}) {
    const r = await this.send('Runtime.evaluate', { expression, awaitPromise, returnByValue: true, userGesture: true });
    if (r.exceptionDetails) {
      const d = r.exceptionDetails;
      throw new Error('页面里出错：' + (d.exception?.description || d.text));
    }
    return r.result.value;
  }
  async goto(url) {
    const loaded = new Promise((resolve) => this.on((m) => { if (m === 'Page.loadEventFired') resolve(); }));
    const r = await this.send('Page.navigate', { url });
    if (r.errorText) throw new Error(`打不开 ${url}：${r.errorText}`);
    await Promise.race([loaded, new Promise((_, rej) => setTimeout(() => rej(new Error('页面加载超时（60 秒）')), 60000))]);
  }
  // abort：可选的 () => boolean（或 Promise<boolean>）。返回 true 就立刻抛错，不再等到超时。
  // 用来在页面已经报错（例如 ES 模块 import 失败）时马上退出，而不是干等到超时。
  async waitFor(expression, timeout = 240000, interval = 250, abort = null) {
    const t0 = Date.now();
    for (;;) {
      if (await this.evaluate(expression)) return true;
      if (abort && await abort()) throw new Error(`页面报错，放弃等待：${expression}`);
      if (Date.now() - t0 > timeout) throw new Error(`等待超时：${expression}`);
      await new Promise((r) => setTimeout(r, interval));
    }
  }
}

// 打开一个页面。返回 { page, errors, logs, close }：
//   errors  页面抛出的异常 + console.error（抓帧 / 自检时它们必须为空）
//   logs    console.log / warn 的文本（排查用）
export async function openPage({ url, width = 1280, height = 720, dpr = 1, chrome, extraArgs = [], timeout = 240000 }) {
  const { wsUrl, close } = await launch({ chrome, width, height, extraArgs });
  const ws = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => { ws.addEventListener('open', resolve); ws.addEventListener('error', () => reject(new Error('连不上 Chrome 的调试端口'))); });
  const conn = new Connection(ws);
  const { targetId } = await conn.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await conn.send('Target.attachToTarget', { targetId, flatten: true });
  const page = new Page(conn, sessionId);
  const errors = [], logs = [];
  page.on((method, p) => {
    if (method === 'Runtime.exceptionThrown') {
      const d = p.exceptionDetails;
      errors.push(d.exception?.description || d.text);
    } else if (method === 'Runtime.consoleAPICalled') {
      const text = p.args.map((a) => a.value ?? a.description ?? '').join(' ');
      if (p.type === 'error') errors.push(text); else logs.push(`[${p.type}] ${text}`);
    } else if (method === 'Log.entryAdded') {
      const e = p.entry;
      if (e.level === 'error') errors.push(`${e.text}${e.url ? ' @ ' + e.url : ''}`); else logs.push(`[${e.level}] ${e.text}`);
    }
  });
  await page.send('Page.enable');
  await page.send('Runtime.enable');
  await page.send('Log.enable');
  await page.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: dpr, mobile: false });
  const shutdown = async () => { try { ws.close(); } catch {} await close(); };
  try {
    await page.goto(url);
  } catch (e) { await shutdown(); throw e; }
  return { page, errors, logs, close: shutdown, timeout };
}

// 抓帧脚本共用的小工具
export const arg = (argv, k, d) => { const i = argv.indexOf('--' + k); return i >= 0 ? argv[i + 1] : d; };
export const flag = (argv, k) => argv.includes('--' + k);
export const parseSize = (s, d = [1280, 720]) => { const m = /^(\d+)x(\d+)$/i.exec(String(s || '')); return m ? [+m[1], +m[2]] : d; };

// 打开一个带 ?capture 的场景页面并等到它就绪
export async function openScene({ root, page = 'index.html', size = [1280, 720], query = '', chrome, timeout = 240000 }) {
  const { startServer } = await import('../serve.mjs');
  const srv = await startServer(root, 0);
  const url = `${srv.url}/${page}?capture&size=${size[0]}x${size[1]}${query ? '&' + query : ''}`;
  const { page: p, errors, logs, close } = await openPage({ url, width: size[0], height: size[1], chrome, timeout });
  try {
    // 页面一旦报错（比如 scene.js 有语法错、import 失败），ready 永远不会变 true：
    // 留 1.5 秒宽限确认它没在报错后又自己就绪，然后立刻退出，而不是干等到 timeout。
    let firstErrorAt = 0;
    const abort = () => {
      if (!errors.length) return false;
      if (!firstErrorAt) firstErrorAt = Date.now();
      return Date.now() - firstErrorAt > 1500;
    };
    await p.waitFor('window.__splat && window.__splat.ready === true', timeout, 250, abort);
  } catch (e) {
    await close(); await srv.close();
    throw new Error(`${e.message}\n页面报错：${errors.join(' | ') || '（无）'}\n${logs.slice(-8).join('\n')}`);
  }
  return { page: p, errors, logs, url, close: async () => { await close(); await srv.close(); } };
}
