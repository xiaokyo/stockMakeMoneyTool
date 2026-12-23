import http from 'node:http';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(ROOT, 'public');
const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '127.0.0.1';

// public/vendor/echarts.min.js 同时供浏览器版和 Tauri 桌面端使用
const PUBLIC_FILES = new Set([
  '/index.html',
  '/style.css',
  '/app.js',
  '/alerts.js',
  '/index-ticker.js',
  '/calc.js',
  '/preferences.js',
  '/favicon.svg',
  '/vendor/echarts.min.js',
]);
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
};
// 静态文件 gzip：>1KB 的文本类资源才压缩，结果按路径缓存（源文件长度变化时重压）
// 静态文件 ETag：基于文件长度 + 修改时间的弱校验值，命中 If-None-Match 时返回 304 省流量
// 静态文件内存缓存：stat 后 mtime/size 未变化时直接复用上次读到的 Buffer，避免每个请求都读盘
const GZIP_TYPES = new Set(['.html', '.css', '.js', '.svg']);
const GZIP_MIN_SIZE = 1024;
const gzipCache = new Map();

/** 生成弱 ETag：文件大小 + 修改时间毫秒，内容更新时必然变化。 */
function computeETag(stat) {
  return `W/"${stat.size.toString(16)}-${stat.mtimeMs.toString(16)}"`;
}

const staticCache = new Map();

/** 读取静态文件：mtime 与 size 都没变时复用内存里的 Buffer，避免重复读盘。 */
async function loadStaticFile(pathname, filePath) {
  const fileStat = await stat(filePath);
  const cached = staticCache.get(pathname);
  if (cached && cached.mtimeMs === fileStat.mtimeMs && cached.size === fileStat.size) {
    return { file: cached.buffer, fileStat };
  }
  const file = await readFile(filePath);
  staticCache.set(pathname, { buffer: file, mtimeMs: fileStat.mtimeMs, size: fileStat.size });
  return { file, fileStat };
}

function gzipIfAccepted(pathname, file, acceptEncoding) {
  if (!acceptEncoding || !/\bgzip\b/i.test(acceptEncoding)) return null;
  if (!GZIP_TYPES.has(path.extname(pathname)) || file.length < GZIP_MIN_SIZE) return null;
  let entry = gzipCache.get(pathname);
  if (!entry || entry.sourceLength !== file.length) {
    entry = { body: gzipSync(file, { level: 6 }), sourceLength: file.length };
    gzipCache.set(pathname, entry);
  }
  return entry.body;
}
const API_PATHS = new Set(['/api/intraday', '/api/dates', '/api/kline', '/api/indices']);

const CORE_BIN = resolveMarketCore();
const core = { child: null, port: null, starting: null, lastFailure: 0 };

function resolveMarketCore() {
  const envBin = process.env.MARKET_CORE_BIN;
  if (envBin && existsSync(envBin)) return path.resolve(envBin);
  const exe = process.platform === 'win32' ? 'market-core.exe' : 'market-core';
  const candidates = [
    path.join(ROOT, 'src-tauri', 'target', 'release', exe),
    path.join(ROOT, 'src-tauri', 'target', 'debug', exe),
  ];
  return candidates.find((candidate) => existsSync(candidate)) || candidates[0];
}

/** 启动 Rust 行情内核 sidecar；所有行情逻辑只保留 Rust 一份实现。 */
function startMarketCore() {
  if (!existsSync(CORE_BIN)) {
    return Promise.reject(new Error('行情内核未构建，请运行 npm run build:market-core'));
  }
  return new Promise((resolve, reject) => {
    const child = spawn(CORE_BIN, ['--port', '0'], { stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true });
    core.child = child;
    let settled = false;
    let output = '';
    const fail = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (core.child === child) {
        core.child = null;
        core.port = null;
      }
      reject(error);
    };
    const timer = setTimeout(() => fail(new Error('行情内核启动超时')), 15000);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      output += chunk;
      const lines = output.split(/\r?\n/);
      output = lines.pop() ?? '';
      for (const line of lines) {
        const match = /^PORT=(\d+)$/.exec(line.trim());
        if (!match || settled) continue;
        settled = true;
        clearTimeout(timer);
        core.port = Number(match[1]);
        resolve(core.port);
      }
    });
    child.once('error', (error) => fail(error));
    child.once('exit', (code) => {
      if (!settled) fail(new Error(`行情内核启动失败（退出码 ${code ?? 'unknown'}）`));
      else if (core.child === child) {
        core.child = null;
        core.port = null;
      }
    });
  });
}

function ensureMarketCore() {
  if (core.port) return Promise.resolve(core.port);
  // 启动失败后 3 秒内快速拒绝，避免上游请求风暴下反复 spawn 崩溃的 sidecar
  if (core.lastFailure && Date.now() - core.lastFailure < 3000) {
    return Promise.reject(new Error('行情内核刚启动失败，稍后自动重试'));
  }
  if (!core.starting) {
    core.starting = startMarketCore()
      .then((port) => {
        core.lastFailure = 0;
        return port;
      })
      .catch((error) => {
        core.lastFailure = Date.now();
        throw error;
      })
      .finally(() => {
        core.starting = null;
      });
  }
  return core.starting;
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function sendText(res, status, text) {
  res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end(text);
}

async function fetchUpstream(port, url) {
  const upstream = await fetch(`http://127.0.0.1:${port}${url}`, { signal: AbortSignal.timeout(120000) });
  const body = Buffer.from(await upstream.arrayBuffer());
  return { upstream, body };
}

async function proxyApi(req, res) {
  let port;
  try {
    port = await ensureMarketCore();
  } catch (error) {
    return sendJson(res, 503, { error: error.message || '行情内核不可用，请稍后重试' });
  }
  // 转发失败先重试一次（期间杀掉内核触发重启，多半是 sidecar 挂了）；仍失败才返回 503
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const { upstream, body } = await fetchUpstream(port, req.url);
      res.writeHead(upstream.status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'Content-Length': body.length,
      });
      return res.end(body);
    } catch (error) {
      if (core.port === port) {
        if (core.child) core.child.kill();
        core.child = null;
        core.port = null;
      }
      console.error(`行情内核请求失败（第 ${attempt} 次）：${error.message}`);
      if (attempt < 2) {
        try {
          port = await ensureMarketCore();
          continue;
        } catch (restartError) {
          console.error(`行情内核重启失败：${restartError.message}`);
          break;
        }
      }
    }
  }
  sendJson(res, 503, { error: '行情服务暂不可用，请稍后重试' });
}

async function handleRequest(req, res) {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname === '/health' || url.pathname === '/api/health') {
    return sendJson(res, 200, {
      status: 'ok',
      marketCore: core.port ? 'ready' : 'stopped',
      uptimeSeconds: Math.round(process.uptime()),
      version: process.env.npm_package_version || null,
    });
  }
  if (API_PATHS.has(url.pathname)) {
    if (req.method !== 'GET') return sendJson(res, 405, { error: '仅支持 GET 请求' });
    return proxyApi(req, res);
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') return sendText(res, 405, 'Method Not Allowed');
  let pathname;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch {
    return sendText(res, 400, 'Bad Request');
  }
  if (pathname === '/') pathname = '/index.html';

  let filePath = null;
  if (PUBLIC_FILES.has(pathname)) filePath = path.join(PUBLIC_DIR, pathname.slice(1));
  if (!filePath) return sendText(res, 404, 'Not Found');

  try {
    const { file, fileStat } = await loadStaticFile(pathname, filePath);
    const etag = computeETag(fileStat);
    // If-None-Match 命中时返回 304，浏览器直接用缓存副本
    if (req.headers['if-none-match'] && req.headers['if-none-match'].split(',').map((s) => s.trim()).includes(etag)) {
      res.writeHead(304, { ETag: etag, 'Cache-Control': pathname.startsWith('/vendor/') ? 'public, max-age=86400' : 'no-cache' });
      return res.end();
    }
    const gzipped = gzipIfAccepted(pathname, file, req.headers['accept-encoding']);
    const body = gzipped ?? file;
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(filePath)] || 'application/octet-stream',
      'Content-Length': body.length,
      ETag: etag,
      'Cache-Control': pathname.startsWith('/vendor/') ? 'public, max-age=86400' : 'no-cache',
      ...(gzipped ? { 'Content-Encoding': 'gzip', Vary: 'Accept-Encoding' } : {}),
    });
    res.end(req.method === 'HEAD' ? undefined : body);
  } catch {
    sendText(res, 404, 'Not Found');
  }
}

function stopMarketCore() {
  if (core.child) core.child.kill();
  core.child = null;
  core.port = null;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const server = http.createServer((req, res) => {
    handleRequest(req, res).catch((error) => {
      console.error(error);
      if (!res.headersSent) sendJson(res, 500, { error: '服务器内部错误' });
      else res.end();
    });
  });
  server.on('error', (error) => {
    if (error.code === 'EADDRINUSE') console.error(`端口 ${PORT} 已被占用，可用 PORT=3001 npm start 更换端口`);
    else console.error(error.message);
    process.exit(1);
  });
  server.listen(PORT, HOST, () => {
    console.log(`做T助手已启动：http://${HOST}:${PORT}`);
    ensureMarketCore().catch((error) => console.error(`行情内核启动失败：${error.message}`));
  });
  process.on('exit', stopMarketCore);
  process.on('SIGINT', () => process.exit(0));
  process.on('SIGTERM', () => process.exit(0));
}
