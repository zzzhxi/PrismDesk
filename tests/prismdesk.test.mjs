import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createApp } from '../server.mjs';
import { findChromiumBinary, getChromiumCandidates } from '../lib/muse-engine.mjs';

const testRootParent = resolve('test-results');
await mkdir(testRootParent, { recursive: true });

// Minimal valid 1x1 PNG
const PNG_BYTES = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex'
);

async function setupApp(t, { accessPassword = '', driver } = {}) {
  const storageRoot = await mkdtemp(join(testRootParent, 'prismdesk-'));
  const sessionFetch = async url => {
    if (String(url).endsWith('/api/session')) {
      return Response.json({ status: 'assigned', vm_id: 'vm-test', vm_state: 'RUNNING' });
    }
    return Response.json({ ok: true });
  };
  const app = await createApp({
    storageRoot,
    accessPassword,
    mode: 'test',
    autoMaintenance: false,
    museChatDriver: driver,
    museSessionFetch: sessionFetch
  });
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  const addr = app.server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  t.after(async () => {
    await app.close();
    assert.ok(storageRoot.startsWith(testRootParent + sep));
    await rm(storageRoot, { recursive: true, force: true });
  });

  return { app, baseUrl, storageRoot };
}

test('PrismDesk default local mode enables workspace, imports accounts, chats, and exports to custom directory', async t => {
  const customExportDir = await mkdtemp(join(testRootParent, 'prismdesk-export-'));
  t.after(async () => rm(customExportDir, { recursive: true, force: true }));

  const mockDriver = {
    async runTurn({ prompt, onProgress }) {
      const tmpDir = await mkdtemp(join(testRootParent, 'prismdesk-dl-'));
      const imgPath = join(tmpDir, 'output.png');
      await writeFile(imgPath, PNG_BYTES);
      onProgress?.({ stage: 'waiting', text: '正在生成测试图像…' });
      return {
        threadUrl: 'https://muse.ai/thread/11111111-2222-3333-4444-555555555555',
        museBubbleCount: 1,
        text: `已收到提示：${prompt}`,
        downloadDir: tmpDir,
        media: [
          {
            tempPath: imgPath,
            mime: 'image/png',
            name: 'test-render.png',
            width: 1024,
            height: 1024
          }
        ]
      };
    }
  };

  const { baseUrl, storageRoot } = await setupApp(t, { driver: mockDriver });

  // 1. Health & session & static assets
  const health = await fetch(`${baseUrl}/api/health`).then(r => r.json());
  assert.equal(health.ok, true);
  assert.equal(health.app, 'PrismDesk');

  const sess = await fetch(`${baseUrl}/api/auth/session`).then(r => r.json());
  assert.equal(sess.authEnabled, false);
  assert.equal(sess.authenticated, true);
  assert.equal(sess.user.role, 'admin');

  const html = await fetch(`${baseUrl}/`).then(r => r.text());
  assert.match(html, /PrismDesk/);

  const sys = await fetch(`${baseUrl}/api/system/info`).then(r => r.json());
  assert.equal(sys.appName, 'PrismDesk');
  assert.equal(sys.storageRoot, storageRoot);

  // 2. Default config enabled=true
  const status0 = await fetch(`${baseUrl}/api/muse-chat/status`).then(r => r.json());
  assert.equal(status0.enabled, true);

  // 3. Import account cookie
  const impRes = await fetch(`${baseUrl}/api/admin/muse-chat/accounts`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ label: '测试主号', cookieText: 'hatch_sess=test_session_value; hatch_vml=vml_value' })
  });
  assert.equal(impRes.status, 201);

  // 4. Create thread and send message
  const threadRes = await fetch(`${baseUrl}/api/muse-chat/threads`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: '独立桌面测试' })
  });
  assert.equal(threadRes.status, 201);
  const { thread } = await threadRes.json();

  const sendRes = await fetch(`${baseUrl}/api/muse-chat/threads/${thread.id}/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: '画一座玻璃棱镜' })
  });
  assert.equal(sendRes.status, 202);

  let completedThread = null;
  for (let i = 0; i < 40; i++) {
    const cur = await fetch(`${baseUrl}/api/muse-chat/threads/${thread.id}`).then(r => r.json());
    if (cur.thread.status === 'idle' && cur.thread.messages.some(m => m.stage === 'completed')) {
      completedThread = cur.thread;
      break;
    }
    await delay(25);
  }
  assert.ok(completedThread, '对话应完成并返回媒体');
  const assistantMsg = completedThread.messages.find(m => m.role === 'assistant');
  assert.equal(assistantMsg.attachments.length, 1);
  const att = assistantMsg.attachments[0];

  // 5. Media Range serving
  const rangeRes = await fetch(`${baseUrl}${att.url}`, { headers: { Range: 'bytes=0-7' } });
  assert.equal(rangeRes.status, 206);
  const rangeBuf = Buffer.from(await rangeRes.arrayBuffer());
  assert.deepEqual(rangeBuf, PNG_BYTES.subarray(0, 8));

  // 6. Export to default directory & verify idempotency
  const exp1 = await fetch(`${baseUrl}/api/muse-chat/threads/${thread.id}/export`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ messageId: assistantMsg.id, attachmentId: att.id })
  }).then(r => r.json());
  assert.equal(exp1.export.dir, join(storageRoot, 'exports'));
  assert.deepEqual(await readFile(exp1.export.path), PNG_BYTES);

  const exp1Again = await fetch(`${baseUrl}/api/muse-chat/threads/${thread.id}/export`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ messageId: assistantMsg.id, attachmentId: att.id })
  }).then(r => r.json());
  assert.equal(exp1Again.export.path, exp1.export.path);

  // 7. Update exportDir and scheduler concurrency
  const cfgPut = await fetch(`${baseUrl}/api/admin/muse-chat/config`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ exportDir: customExportDir, turnTimeoutSec: 300 })
  }).then(r => r.json());
  assert.equal(cfgPut.config.resolvedExportDir, customExportDir);

  const schPut = await fetch(`${baseUrl}/api/admin/muse-chat/scheduler`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ total: 2, perUser: 2 })
  }).then(r => r.json());
  assert.deepEqual(schPut.scheduler, { total: 2, perUser: 2 });

  const exp2 = await fetch(`${baseUrl}/api/muse-chat/threads/${thread.id}/export`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ messageId: assistantMsg.id, attachmentId: att.id })
  }).then(r => r.json());
  assert.equal(exp2.export.dir, customExportDir);
  assert.deepEqual(await readFile(exp2.export.path), PNG_BYTES);

  // 8. Runs and media pagination
  const runs = await fetch(`${baseUrl}/api/admin/muse-chat/runs?page=1&pageSize=6`).then(r => r.json());
  assert.equal(runs.items.length, 1);
  const mediaList = await fetch(`${baseUrl}/api/admin/muse-chat/media?page=1&pageSize=6`).then(r => r.json());
  assert.equal(mediaList.items.length, 1);
});

test('PrismDesk access password mode protects endpoints with HttpOnly cookie and same-origin check', async t => {
  const { baseUrl } = await setupApp(t, { accessPassword: 'secret-pass-2026' });

  const unauthSess = await fetch(`${baseUrl}/api/auth/session`).then(r => r.json());
  assert.equal(unauthSess.authEnabled, true);
  assert.equal(unauthSess.authenticated, false);

  const unauthStatus = await fetch(`${baseUrl}/api/muse-chat/status`);
  assert.equal(unauthStatus.status, 401);

  const badLogin = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: 'wrong' })
  });
  assert.equal(badLogin.status, 401);

  const crossOrigin = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'cross-site' },
    body: JSON.stringify({ password: 'secret-pass-2026' })
  });
  assert.equal(crossOrigin.status, 403);

  const goodLogin = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: 'secret-pass-2026' })
  });
  assert.equal(goodLogin.status, 200);
  const setCookie = goodLogin.headers.get('set-cookie');
  assert.match(setCookie, /prismdesk_session=/);
  assert.match(setCookie, /HttpOnly/i);
  const cookiePair = setCookie.split(';')[0];

  const authedStatus = await fetch(`${baseUrl}/api/muse-chat/status`, {
    headers: { Cookie: cookiePair }
  });
  assert.equal(authedStatus.status, 200);

  const logoutRes = await fetch(`${baseUrl}/api/auth/logout`, {
    method: 'POST',
    headers: { Cookie: cookiePair }
  });
  assert.equal(logoutRes.status, 200);

  const afterLogout = await fetch(`${baseUrl}/api/muse-chat/status`, {
    headers: { Cookie: cookiePair }
  });
  assert.equal(afterLogout.status, 401);
});

test('findChromiumBinary honors PRISMDESK_CHROMIUM environment variable', () => {
  const prev = process.env.PRISMDESK_CHROMIUM;
  process.env.PRISMDESK_CHROMIUM = '/custom/bin/chromium-prism';
  try {
    assert.equal(findChromiumBinary(), '/custom/bin/chromium-prism');
  } finally {
    if (prev === undefined) delete process.env.PRISMDESK_CHROMIUM;
    else process.env.PRISMDESK_CHROMIUM = prev;
  }
});

test('getChromiumCandidates prioritizes Chrome ahead of Edge and Chromium', () => {
  const candidates = getChromiumCandidates();
  const chromeIdx = candidates.findIndex(p => /chrome(?:\.exe)?$/i.test(p));
  const fallbackIdx = candidates.findIndex(p => /(?:msedge\.exe|chromium(?:-browser)?|microsoft-edge)$/i.test(p));
  assert.ok(chromeIdx >= 0, 'should include Chrome candidate');
  assert.ok(fallbackIdx > chromeIdx, 'Chrome candidate should precede Edge/Chromium fallback');
});
