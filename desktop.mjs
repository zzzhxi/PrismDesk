import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createApp } from './server.mjs';
import { detectChromiumInfo, getChromiumCandidates } from './lib/muse-engine.mjs';

const root = resolve(import.meta.dirname);
const storageRoot = resolve(process.env.PRISMDESK_STORAGE_ROOT || join(root, 'data'));
const lockPath = join(storageRoot, 'desktop-instance.json');
const rawPort = Number(process.env.PRISMDESK_DESKTOP_PORT || 0);
const preferredPort = Number.isInteger(rawPort) && rawPort >= 0 && rawPort <= 65535 ? rawPort : 0;

function findDesktopBrowser() {
  const envPath = (process.env.PRISMDESK_DESKTOP_BROWSER || '').trim();
  if (envPath && existsSync(envPath)) return envPath;

  for (const candidate of getChromiumCandidates()) {
    if (existsSync(candidate)) return candidate;
  }
  const detected = detectChromiumInfo();
  return detected.found ? detected.binary : null;
}

async function checkExistingInstance() {
  try {
    const raw = await readFile(lockPath, 'utf8');
    const info = JSON.parse(raw);
    if (!info?.port || !info?.url) return null;
    const resp = await fetch(`http://127.0.0.1:${info.port}/api/health`, { signal: AbortSignal.timeout(1200) });
    if (!resp.ok) return null;
    const data = await resp.json().catch(() => null);
    if (data?.ok && data?.app === 'PrismDesk') return info;
  } catch {
    return null;
  }
  return null;
}

function launchAppWindow(browserBin, url, profileDir) {
  if (browserBin) {
    const args = [
      `--app=${url}`,
      `--user-data-dir=${profileDir}`,
      '--window-size=1280,840',
      '--no-first-run',
      '--no-default-browser-check'
    ];
    if (process.platform === 'linux' && typeof process.getuid === 'function' && process.getuid() === 0) {
      args.push('--no-sandbox');
    }
    const child = spawn(browserBin, args, { stdio: 'ignore', detached: false });
    return { child, kind: 'app' };
  }

  // Fallback to default system browser when no Chromium-based binary is discovered.
  if (process.platform === 'win32') {
    const child = spawn('cmd.exe', ['/c', 'start', '', url], { stdio: 'ignore', windowsHide: true });
    return { child, kind: 'fallback' };
  }
  if (process.platform === 'darwin') {
    const child = spawn('open', [url], { stdio: 'ignore' });
    return { child, kind: 'fallback' };
  }
  const child = spawn('xdg-open', [url], { stdio: 'ignore' });
  return { child, kind: 'fallback' };
}

await mkdir(storageRoot, { recursive: true, mode: 0o700 });
const browserBin = findDesktopBrowser();
const profileDir = join(storageRoot, 'desktop-profile');

const existing = await checkExistingInstance();
if (existing) {
  console.log(`检测到运行中的 PrismDesk 实例：${existing.url}`);
  const { child } = launchAppWindow(browserBin, existing.url, profileDir);
  child.unref?.();
  setTimeout(() => process.exit(0), 600);
} else {
  const app = await createApp({
    storageRoot,
    accessPassword: process.env.PRISMDESK_ACCESS_PASSWORD || '',
    ownerId: process.env.PRISMDESK_OWNER_ID?.trim() || undefined,
    mode: 'desktop'
  });

  await new Promise((resolveListen, rejectListen) => {
    app.server.once('error', rejectListen);
    app.server.listen(preferredPort, '127.0.0.1', resolveListen);
  });

  const addr = app.server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : preferredPort;
  const appUrl = `http://127.0.0.1:${actualPort}/`;

  await writeFile(lockPath, JSON.stringify({
    pid: process.pid,
    port: actualPort,
    url: appUrl,
    startedAt: Date.now()
  }, null, 2), { mode: 0o600 }).catch(() => {});

  console.log(`PrismDesk 桌面模式已启动：${appUrl}`);
  console.log(`数据目录：${app.storageRoot}`);

  let shuttingDown = false;
  async function shutdown() {
    if (shuttingDown) return;
    shuttingDown = true;
    await unlink(lockPath).catch(() => {});
    await app.close();
    process.exit(0);
  }

  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);

  const startedAt = Date.now();
  const { child, kind } = launchAppWindow(browserBin, appUrl, profileDir);
  child.on('error', err => {
    console.warn('未能自动拉起桌面窗口，请手动在浏览器访问：', appUrl, err.message);
  });
  child.on('exit', () => {
    if (kind === 'app' && Date.now() - startedAt > 1800) {
      void shutdown();
    } else if (kind === 'app') {
      console.log(`浏览器窗口进程已移交后台，服务继续运行于 ${appUrl}（按 Ctrl+C 停止）。`);
    }
  });
}
