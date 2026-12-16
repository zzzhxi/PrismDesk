import { createServer } from 'node:http';
import { createReadStream } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { brotliCompress, constants as zlibConstants, createBrotliCompress, createGzip, gzip } from 'node:zlib';
import { promisify } from 'node:util';
import { createAccessAuth, SESSION_COOKIE } from './lib/access-auth.mjs';
import { HttpError, limits } from './lib/http-utils.mjs';
import { createMuseChat } from './lib/muse-chat.mjs';
import { serveMuseChat } from './lib/muse-chat-routes.mjs';
import { detectChromiumInfo } from './lib/muse-engine.mjs';
import { createScheduler } from './lib/scheduler.mjs';

const root = resolve(import.meta.dirname);
const publicDir = join(root, 'public');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm'
};

const PUBLIC_FILES = new Set([
  '/index.html',
  '/styles.css',
  '/muse-chat.css',
  '/app.js',
  '/muse-chat-ui.js',
  '/favicon.svg'
]);

const COMPRESSIBLE_TYPE = /^(?:text\/|application\/(?:javascript|json)|image\/svg\+xml)/;
const brotliAsync = promisify(brotliCompress);
const gzipAsync = promisify(gzip);
const staticCache = new Map();

function acceptedEncoding(req) {
  const header = String(req?.headers?.['accept-encoding'] || '');
  if (!header) return null;
  const weights = new Map();
  for (const part of header.split(',')) {
    const [name, ...params] = part.trim().split(';');
    const key = name.trim().toLowerCase();
    if (!key) continue;
    let quality = 1;
    for (const param of params) {
      const [k, v] = param.split('=').map(item => item.trim().toLowerCase());
      if (k === 'q') quality = Number(v) || 0;
    }
    weights.set(key, quality);
  }
  const br = weights.get('br') ?? 0;
  const gz = weights.get('gzip') ?? 0;
  if (br > 0 && br >= gz) return 'br';
  if (gz > 0) return 'gzip';
  return null;
}

function compressorFor(encoding) {
  return encoding === 'br'
    ? createBrotliCompress({ params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 4 } })
    : createGzip({ level: 5 });
}

async function cachedPublicPayload(file, size, mtimeMs, encoding) {
  let entry = staticCache.get(file);
  if (!entry || entry.size !== size || entry.mtimeMs !== mtimeMs) {
    const raw = await readFile(file);
    entry = { size, mtimeMs, raw, br: null, gzip: null };
    staticCache.set(file, entry);
  }
  if (!encoding) return entry.raw;
  if (encoding === 'br') {
    if (!entry.br) entry.br = await brotliAsync(entry.raw, { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 5 } });
    return entry.br;
  }
  if (!entry.gzip) entry.gzip = await gzipAsync(entry.raw, { level: 6 });
  return entry.gzip;
}

function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    Vary: 'Accept-Encoding'
  };
  const encoding = payload.length >= 1024 ? acceptedEncoding(res.req) : null;
  if (encoding) {
    headers['Content-Encoding'] = encoding;
    res.writeHead(status, headers);
    const compressor = compressorFor(encoding);
    compressor.on('error', () => res.destroy());
    res.on('close', () => compressor.destroy());
    compressor.end(payload);
    compressor.pipe(res);
    return;
  }
  res.writeHead(status, { ...headers, 'Content-Length': Buffer.byteLength(payload) });
  res.end(payload);
}

async function readBody(req, max) {
  if (Number(req.headers['content-length']) > max) throw new HttpError(413, '上传内容过大。');
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > max) throw new HttpError(413, '上传内容过大。');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function readJson(req, max = 4096) {
  const bytes = await readBody(req, max);
  try {
    const parsed = JSON.parse(bytes.toString());
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
    return parsed;
  } catch {
    throw new HttpError(400, '请求格式不正确。');
  }
}

function cookieValue(req, name) {
  const header = req.headers.cookie;
  if (!header) return null;
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index < 0) continue;
    if (part.slice(0, index).trim() === name) return part.slice(index + 1).trim();
  }
  return null;
}

async function serveFile(req, res, file, size, mtimeMs, { cacheInMemory = false, mime: explicitMime, openStream } = {}) {
  const mime = explicitMime || MIME_TYPES[extname(file)] || 'application/octet-stream';
  const headers = {
    'Content-Type': mime,
    'Accept-Ranges': 'bytes',
    'Cache-Control': res.getHeader('Cache-Control') || 'no-cache',
    'X-Content-Type-Options': 'nosniff'
  };
  const compressible = COMPRESSIBLE_TYPE.test(mime);
  if (compressible) headers.Vary = 'Accept-Encoding';
  if (mtimeMs !== undefined && !String(headers['Cache-Control']).includes('no-store')) {
    headers.ETag = `"${size.toString(16)}-${mtimeMs.toString(16)}"`;
    headers['Last-Modified'] = new Date(mtimeMs).toUTCString();
    const matches = req.headers['if-none-match']
      ?.split(',')
      .map(value => value.trim())
      .some(value => value === '*' || value.replace(/^W\//, '') === headers.ETag);
    const since = !req.headers['if-none-match'] &&
      req.headers['if-modified-since'] &&
      Date.parse(req.headers['if-modified-since']) >= Math.floor(mtimeMs / 1000) * 1000;
    if (matches || since) {
      res.writeHead(304, headers);
      res.end();
      return;
    }
    if (req.headers['if-range'] && req.headers['if-range'] !== headers.ETag &&
      !(Date.parse(req.headers['if-range']) >= Math.floor(mtimeMs / 1000) * 1000)) {
      req.headers.range = undefined;
    }
  }
  let start = 0;
  let end = size - 1;
  let status = 200;
  if (req.headers.range) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range);
    if (!match || (!match[1] && !match[2])) {
      res.writeHead(416, { 'Content-Range': `bytes */${size}` });
      res.end();
      return;
    }
    if (!match[1]) start = Math.max(0, size - Number(match[2]));
    else {
      start = Number(match[1]);
      if (match[2]) end = Math.min(end, Number(match[2]));
    }
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start >= size || end < start) {
      res.writeHead(416, { 'Content-Range': `bytes */${size}` });
      res.end();
      return;
    }
    status = 206;
    headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
  }
  const encoding = status === 200 && compressible && size >= 1024 ? acceptedEncoding(req) : null;
  if (cacheInMemory && status === 200 && mtimeMs !== undefined) {
    const payload = await cachedPublicPayload(file, size, mtimeMs, encoding);
    if (encoding) headers['Content-Encoding'] = encoding;
    headers['Content-Length'] = payload.length;
    res.writeHead(status, headers);
    res.end(req.method === 'HEAD' ? undefined : payload);
    return;
  }
  if (encoding) {
    headers['Content-Encoding'] = encoding;
    res.writeHead(status, headers);
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    const stream = openStream ? openStream({}) : createReadStream(file);
    const compressor = compressorFor(encoding);
    stream.on('error', () => res.destroy());
    compressor.on('error', () => res.destroy());
    res.on('close', () => {
      stream.destroy();
      compressor.destroy();
    });
    stream.pipe(compressor).pipe(res);
    return;
  }
  headers['Content-Length'] = Math.max(0, end - start + 1);
  res.writeHead(status, headers);
  if (req.method === 'HEAD' || !size) {
    res.end();
    return;
  }
  const stream = openStream ? openStream({ start, end }) : createReadStream(file, { start, end });
  stream.on('error', () => res.destroy());
  res.on('close', () => stream.destroy());
  stream.pipe(res);
}

export function isLoopbackAddress(host) {
  const clean = String(host || '').trim().toLowerCase();
  return clean === '127.0.0.1' || clean === 'localhost' || clean === '::1' || clean === '[::1]';
}

export async function createApp({
  storageRoot = resolve(root, 'data'),
  publicOrigin,
  accessPassword = '',
  ownerId,
  mode = 'server',
  museChatDriver,
  museSessionFetch,
  autoMaintenance = true
} = {}) {
  let publicSite;
  if (publicOrigin !== undefined && URL.canParse(publicOrigin)) publicSite = new URL(publicOrigin);
  if (publicOrigin !== undefined && (!publicSite || publicSite.protocol !== 'https:' ||
    (publicOrigin !== publicSite.origin && publicOrigin !== publicSite.origin + '/'))) {
    throw new Error('PRISMDESK_PUBLIC_ORIGIN 必须是完整的 HTTPS 来源，不含路径、查询或片段。');
  }

  function sameOrigin(req) {
    const origin = req.headers.origin;
    if (req.headers['sec-fetch-site'] === 'cross-site' || (origin !== undefined &&
      (publicSite ? origin !== publicSite.origin : !URL.canParse(origin) || new URL(origin).host !== req.headers.host))) {
      throw new HttpError(403, '请从本应用界面发起请求。');
    }
  }

  const sessionCookie = (token, maxAgeSeconds) =>
    `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}${publicSite ? '; Secure' : ''}`;

  const auth = createAccessAuth({ accessPassword, ownerId });
  const scheduler = createScheduler(storageRoot);
  const museChat = createMuseChat(storageRoot, {
    scheduler,
    isActiveUser: auth.isActiveUser,
    driver: museChatDriver,
    sessionFetch: museSessionFetch
  });

  await Promise.all([scheduler.ready, museChat.ready]);

  let activeUploads = 0;
  let uploadBytes = 0;

  async function withUploadSlot(reservedBytes, fn) {
    if (activeUploads >= 4 || uploadBytes + reservedBytes > limits.total * 2) {
      throw new HttpError(503, '当前上传并发较高，请稍后重试。');
    }
    activeUploads++;
    uploadBytes += reservedBytes;
    try {
      return await fn();
    } finally {
      activeUploads--;
      uploadBytes -= reservedBytes;
    }
  }

  const sessionUser = async req => auth.sessionUser(cookieValue(req, SESSION_COOKIE));

  async function requireUser(req) {
    const user = await sessionUser(req);
    if (!user) throw new HttpError(401, '请先输入访问密码登录。');
    return user;
  }

  async function requireAdmin(req) {
    return requireUser(req);
  }

  function clientKey(req) {
    const forwarded = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    return forwarded || req.socket?.remoteAddress || 'local';
  }

  const server = createServer(async (req, res) => {
    res.req = req;
    try {
      const reqUrl = new URL(req.url, 'http://localhost');
      const path = reqUrl.pathname;

      if (req.method === 'GET' && path === '/api/health') {
        sendJson(res, 200, { ok: true, app: 'PrismDesk', mode });
        return;
      }

      if (path === '/api/auth/session' && req.method === 'GET') {
        const user = await sessionUser(req);
        sendJson(res, 200, {
          authEnabled: auth.enabled,
          authenticated: Boolean(user),
          user
        });
        return;
      }

      if (path === '/api/auth/login' && req.method === 'POST') {
        sameOrigin(req);
        const input = await readJson(req, 4096);
        const result = await auth.login(input.password, clientKey(req));
        if (result.token) {
          res.setHeader('Set-Cookie', sessionCookie(result.token, result.maxAgeSeconds));
        }
        sendJson(res, 200, {
          authEnabled: auth.enabled,
          authenticated: true,
          user: result.user
        });
        return;
      }

      if (path === '/api/auth/logout' && req.method === 'POST') {
        sameOrigin(req);
        const token = cookieValue(req, SESSION_COOKIE);
        auth.logout(token);
        res.setHeader('Set-Cookie', sessionCookie('', 0));
        sendJson(res, 200, { ok: true });
        return;
      }

      if (path === '/api/system/info' && req.method === 'GET') {
        await requireUser(req);
        const cfg = museChat.getConfig();
        const browser = detectChromiumInfo();
        sendJson(res, 200, {
          appName: 'PrismDesk',
          mode,
          storageRoot: resolve(storageRoot),
          exportDir: cfg.resolvedExportDir,
          chromiumPath: browser.binary,
          chromiumFound: browser.found,
          authEnabled: auth.enabled
        });
        return;
      }

      if (path.startsWith('/api/muse-chat') || path.startsWith('/api/admin/muse-chat')) {
        await serveMuseChat(req, res, {
          path,
          museChat,
          scheduler,
          auth,
          requireUser,
          requireAdmin,
          sameOrigin,
          readJson,
          sendJson,
          serveFile,
          withUploadSlot
        });
        return;
      }

      if (path.startsWith('/api/')) {
        throw new HttpError(404, '接口不存在。');
      }

      if (req.method !== 'GET' && req.method !== 'HEAD') {
        throw new HttpError(405, '请求方法不支持。');
      }

      const rel = path === '/' ? '/index.html' : path;
      if (!PUBLIC_FILES.has(rel)) {
        throw new HttpError(404, '页面或资源不存在。');
      }
      const target = join(publicDir, rel.slice(1));
      const info = await stat(target).catch(() => null);
      if (!info || !info.isFile()) {
        throw new HttpError(404, '页面或资源不存在。');
      }
      res.setHeader('Cache-Control', 'no-cache');
      await serveFile(req, res, target, info.size, info.mtimeMs, { cacheInMemory: true });
    } catch (error) {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      if (error instanceof HttpError) {
        const body = { error: error.message };
        if (error.code) body.code = error.code;
        sendJson(res, error.status, body);
        return;
      }
      console.error('PrismDesk 请求处理异常:', error);
      sendJson(res, 500, { error: '服务内部错误，请稍后重试。' });
    }
  });

  if (autoMaintenance) {
    museChat.start();
  }

  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    await new Promise(done => {
      server.closeAllConnections?.();
      server.close(() => done());
    });
    await museChat.close();
  }

  return { server, auth, scheduler, museChat, storageRoot: resolve(storageRoot), close };
}

const isEntrypoint = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isEntrypoint) {
  const host = (process.env.PRISMDESK_HOST || process.env.HOST || '127.0.0.1').trim();
  const rawPort = Number(process.env.PRISMDESK_PORT || process.env.PORT || 5178);
  const port = Number.isInteger(rawPort) && rawPort >= 0 && rawPort <= 65535 ? rawPort : 5178;
  const storageRoot = resolve(process.env.PRISMDESK_STORAGE_ROOT || join(root, 'data'));
  const publicOrigin = process.env.PRISMDESK_PUBLIC_ORIGIN?.trim() || undefined;
  const accessPassword = process.env.PRISMDESK_ACCESS_PASSWORD || '';
  const ownerId = process.env.PRISMDESK_OWNER_ID?.trim() || undefined;
  const mode = process.env.PRISMDESK_MODE?.trim() || 'server';

  if (!isLoopbackAddress(host) && !accessPassword.trim()) {
    console.warn('[PrismDesk] 警告：当前监听非本机地址且未设置 PRISMDESK_ACCESS_PASSWORD，建议配置访问密码或使用反向代理认证。');
  }

  const app = await createApp({
    storageRoot,
    publicOrigin,
    accessPassword,
    ownerId,
    mode
  });

  app.server.listen(port, host, () => {
    const addr = app.server.address();
    const actualPort = typeof addr === 'object' && addr ? addr.port : port;
    const displayHost = host === '0.0.0.0' ? '127.0.0.1' : host;
    console.log(`PrismDesk 服务已启动：http://${displayHost}:${actualPort}`);
    console.log(`数据目录：${app.storageRoot}`);
    console.log(`访问模式：${app.auth.enabled ? '密码保护' : '本地免登录'}`);
  });

  const shutdown = async () => {
    await app.close();
    process.exit(0);
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}
