import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createApp } from '../server.mjs';
import { createMuseAccounts } from '../lib/muse-accounts.mjs';
import {
  extractMuseReplyMedia,
  filterNewAttachments,
  findChromiumBinary,
  getChromiumCandidates,
  referenceFileName,
  validateAttachment,
  waitForMuseReply
} from '../lib/muse-engine.mjs';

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
  assert.deepEqual(status0.pool, { healthy: 0, enabled: 0 });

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

test('account acquire releases busy lock when stats persistence fails', async t => {
  const root = await mkdtemp(join(testRootParent, 'prismdesk-claim-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = createMuseAccounts(root);
  await store.importAccounts({ mode: 'single', label: 'A', cookieText: 'hatch_sess=fixture' });
  const account = await store.acquire();
  store.release(account.id);

  const accountsPath = join(root, 'muse', 'accounts.json');
  for (const accountId of [account.id, null]) {
    await rename(accountsPath, accountsPath + '.saved');
    await mkdir(accountsPath);
    await assert.rejects(store.acquire({ accountId }));
    await rename(accountsPath, accountsPath + '.' + (accountId || 'auto'));
    await rename(accountsPath + '.saved', accountsPath);
    assert.equal((await store.getPublic(account.id)).busy, false);
    assert.equal((await store.acquire({ accountId })).id, account.id);
    store.release(account.id);
  }
});

test('PrismDesk accepts arbitrary reference files as download-only attachments and supports assistant file replies, missing count, and videoCount', async t => {
  let receivedRefs = null;
  let turnIndex = 0;

  const mockDriver = {
    async runTurn({ attachments }) {
      turnIndex++;
      if (turnIndex === 1) {
        receivedRefs = await Promise.all(attachments.map(async a => [a.name, await readFile(a.path)]));
        const tmpDir = await mkdtemp(join(testRootParent, 'prismdesk-file-reply-'));
        const docPath = join(tmpDir, 'report.bin');
        await writeFile(docPath, Buffer.from('# Muse 报告\n'));
        const expiredRes = await extractMuseReplyMedia(
          { async js() { return false; } },
          [{ previewVideo: true, previewIndex: 0, src: 'blob:expired' }],
          tmpDir
        );
        return {
          threadUrl: 'https://muse.ai/thread/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
          museBubbleCount: 1,
          text: '已生成文档附件',
          downloadDir: tmpDir,
          missing: expiredRes.missing,
          media: [
            {
              tempPath: docPath,
              type: 'document',
              mime: 'application/octet-stream',
              name: '分镜脚本.md'
            }
          ]
        };
      }
      const tmpDir = await mkdtemp(join(testRootParent, 'prismdesk-vid-reply-'));
      const vidPath = join(tmpDir, 'clip.mp4');
      await writeFile(vidPath, Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0, 0, 0, 0]));
      return {
        threadUrl: 'https://muse.ai/thread/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
        museBubbleCount: 2,
        text: '一段 14 秒视频',
        downloadDir: tmpDir,
        missing: 0,
        media: [
          {
            tempPath: vidPath,
            mime: 'video/mp4',
            name: 'clip.mp4',
            duration: 14
          }
        ]
      };
    }
  };

  const { app, baseUrl } = await setupApp(t, { driver: mockDriver });
  await app.museChat.accounts.importAccounts({ mode: 'batch', batchText: '主号 | hatch_sess=fixture-a' });

  const threadRes = await fetch(`${baseUrl}/api/muse-chat/threads`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: '文件与视频测试' })
  });
  const { thread } = await threadRes.json();

  const files = [
    ['分镜.md', 'text/markdown', '# 场景'],
    ['notes.zip', 'application/zip', 'PK\x03\x04archive'],
    ['diagram.svg', 'image/svg+xml', '<svg></svg>'],
    ['source.html', 'text/html', '<html>sample</html>'],
    ['no-extension', '', 'plain text']
  ];
  const fd = new FormData();
  fd.append('metadata', JSON.stringify({ text: '' }));
  for (const [name, type, data] of files) fd.append('files', new File([data], name, { type }));

  const send1 = await fetch(`${baseUrl}/api/muse-chat/threads/${thread.id}/messages`, { method: 'POST', body: fd });
  assert.equal(send1.status, 202);
  const send1Body = await send1.json();

  let state1 = null;
  for (let i = 0; i < 40; i++) {
    const cur = await fetch(`${baseUrl}/api/muse-chat/threads/${thread.id}`).then(r => r.json());
    if (cur.thread.status === 'idle') { state1 = cur; break; }
    await delay(25);
  }
  assert.ok(state1);
  assert.deepEqual(receivedRefs, files.map(([name, , data]) => [name, Buffer.from(data)]));

  // User uploaded opaque files served download-only and excluded from admin media library
  assert.equal(app.museChat.listGeneratedMedia('', 1).total, 0);
  for (const [i, att] of send1Body.userMessage.attachments.entries()) {
    assert.equal(att.type, 'document');
    const r = await fetch(`${baseUrl}${att.url}`);
    assert.equal(await r.text(), files[i][2]);
    assert.equal(r.headers.get('content-type'), 'application/octet-stream');
    assert.match(r.headers.get('content-disposition'), /^attachment;/);
    assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
  }

  // Assistant document attachment does not consume quota & preserves missing attachment notice
  const reply1 = state1.thread.messages.at(-1);
  assert.equal(reply1.stage, 'completed');
  assert.match(reply1.error, /有 1 个 Muse 附件未能读取/);
  assert.equal(reply1.attachments.length, 1);
  assert.equal(reply1.attachments[0].type, 'document');
  assert.equal(reply1.attachments[0].name, '分镜脚本.md');
  assert.equal(reply1.usage.images, 0);
  assert.equal(reply1.usage.videos, 0);
  const docResp = await fetch(`${baseUrl}${reply1.attachments[0].url}`);
  assert.equal(await docResp.text(), '# Muse 报告\n');
  assert.equal(docResp.headers.get('content-type'), 'application/octet-stream');
  assert.match(docResp.headers.get('content-disposition'), /^attachment;/);

  // Turn 2: video billing separates videoCount (1 clip) from videos (2 x 10s quota units)
  const send2 = await fetch(`${baseUrl}/api/muse-chat/threads/${thread.id}/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: '生成一段 14 秒视频' })
  });
  assert.equal(send2.status, 202);
  for (let i = 0; i < 40; i++) {
    const cur = await fetch(`${baseUrl}/api/muse-chat/threads/${thread.id}`).then(r => r.json());
    if (cur.thread.status === 'idle') break;
    await delay(25);
  }
  const runs = await fetch(`${baseUrl}/api/admin/muse-chat/runs?status=completed`).then(r => r.json());
  const videoRun = runs.items.find(item => item.videos === 2);
  assert.ok(videoRun, 'should record 14s video as 2 quota units');
  assert.equal(videoRun.videoCount, 1);
});

test('validateAttachment rejects spoofed image extensions and engine helpers handle fileCard, previewVideo, and Windows filenames', async t => {
  const dir = await mkdtemp(join(testRootParent, 'prismdesk-engine-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const forged = join(dir, 'bad.png');
  await writeFile(forged, '<html><script>alert(1)</script></html>');
  await assert.rejects(validateAttachment(forged, 'image/png', 'bad.png'), err => err.status === 415);
  await assert.rejects(validateAttachment(forged, 'application/octet-stream', 'bad.png'), err => err.status === 415);

  const markdown = join(dir, 'notes.md');
  await writeFile(markdown, '# notes');
  const validated = await validateAttachment(markdown, 'text/markdown', 'notes.md');
  assert.equal(validated.kind, 'document');
  assert.equal(validated.mime, 'application/octet-stream');
  assert.equal(validated.ext, '.bin');

  assert.equal(referenceFileName('C:\\tmp\\con.txt'), '_con.txt');
  assert.equal(referenceFileName('path/to/分镜:1?.md'), '分镜_1_.md');

  const filtered = filterNewAttachments([
    { tid: 'hatch-chat-attachment-presentation-file', fileCard: 'hatch-chat-file-card-61' },
    { tid: 'hatch-chat-attachment-presentation-video', previewVideo: true, src: 'poster-new' },
    { tid: 'hatch-chat-attachment-presentation-video', previewVideo: true, src: 'poster-old' }
  ], new Set(['poster-old']));
  assert.equal(filtered.length, 2);

  let pending = true;
  const page = {
    async js(source) {
      if (source.startsWith('(function(baseAgentCount,')) {
        return JSON.stringify({ totalBubbles: 1, text: pending ? 'rendering' : 'Render complete.', hasStop: false });
      }
      if (source.startsWith('(function(baseUserCount)')) {
        return JSON.stringify(pending ? [{ tid: 'hatch-chat-attachment-presentation-video', src: 'blob:placeholder' }] : []);
      }
      return '';
    }
  };
  await assert.rejects(
    waitForMuseReply(page, { baseUserCount: 0, baseAgentCount: 0, baselineSrcs: new Set(), timeoutMs: 300 }),
    err => /超时/.test(err.message)
  );
  pending = false;
  const done = await waitForMuseReply(page, { baseUserCount: 0, baseAgentCount: 0, baselineSrcs: new Set(), timeoutMs: 4000 });
  assert.equal(done.lastText, 'Render complete.');
});

test('waitForMuseReply enforces auth invalidation, tool approval safety, incomplete stability and abort signal', { timeout: 25_000 }, async () => {
  const { waitForMuseReply, MuseAuthError, MuseGenerationError, MuseCancelledError } = await import('../lib/muse-engine.mjs');

  const makePage = stateGetter => {
    const calls = { approved: 0, stopped: false };
    return {
      calls,
      async js(expr) {
        const s = String(expr);
        if (s.includes('function(baseAgentCount,')) {
          return JSON.stringify(stateGetter(calls));
        }
        if (s.includes('function(baseUserCount)')) {
          return '[]';
        }
        if (s.includes('__findStopButton')) {
          calls.stopped = true;
          return null;
        }
        if (s.includes('extraDangerKeywords')) {
          calls.approved++;
          return 'approved';
        }
        return null;
      }
    };
  };

  // 1. authInvalid -> MuseAuthError
  await assert.rejects(() => waitForMuseReply(
    makePage(() => ({ path: '/thread/x', href: 'https://muse.ai/thread/x', totalBubbles: 0, text: '', tail: '', hasStop: false, authInvalid: true })),
    { threadUrl: 'https://muse.ai/thread/x', baselineSrcs: new Set(), baseUserCount: 0, baseAgentCount: 0, timeoutMs: 5000 }
  ), MuseAuthError);

  // 2. Dangerous tool approval blocked even when autoApproveSafeTools=true
  await assert.rejects(() => waitForMuseReply(
    makePage(() => ({
      path: '/thread/x', href: 'https://muse.ai/thread/x', totalBubbles: 1, text: 'Wait', tail: 'Wait', hasStop: true,
      pendingApproval: { detected: true, dangerous: true, label: 'Delete workspace' }
    })),
    { threadUrl: 'https://muse.ai/thread/x', baselineSrcs: new Set(), baseUserCount: 0, baseAgentCount: 0, timeoutMs: 5000, autoApproveSafeTools: true }
  ), MuseGenerationError);

  // 3. Safe tool auto-approved -> settles with final text
  const safePage = makePage(c => {
    const needApproval = c.approved === 0;
    return {
      path: '/thread/x', href: 'https://muse.ai/thread/x', totalBubbles: 1,
      text: needApproval ? '' : 'Clean answer.', tail: 'Clean answer.',
      hasStop: needApproval, lastDomMutAgeMs: 5000,
      pendingApproval: needApproval ? { detected: true, dangerous: false, label: 'Run search' } : { detected: false }
    };
  });
  const safeRes = await waitForMuseReply(safePage, {
    threadUrl: 'https://muse.ai/thread/x', baselineSrcs: new Set(), baseUserCount: 0, baseAgentCount: 0,
    timeoutMs: 8000, autoApproveSafeTools: true
  });
  assert.equal(safePage.calls.approved, 1);
  assert.equal(safeRes.lastText, 'Clean answer.');

  // 4. Incomplete transient phrase ('Searching') waits beyond 10 ticks before settling at 18 ticks
  let ticksTransient = 0;
  const transRes = await waitForMuseReply(
    makePage(() => {
      ticksTransient++;
      return {
        path: '/thread/x', href: 'https://muse.ai/thread/x', totalBubbles: 1,
        text: 'Searching', tail: 'Searching', hasStop: false, lastDomMutAgeMs: 5000
      };
    }),
    { threadUrl: 'https://muse.ai/thread/x', baselineSrcs: new Set(), baseUserCount: 0, baseAgentCount: 0, timeoutMs: 12_000 }
  );
  assert.ok(ticksTransient >= 18, `expected >= 18 ticks, got ${ticksTransient}`);
  assert.equal(transRes.lastText, 'Searching');

  // 5. AbortSignal stops and throws MuseCancelledError
  const ctrl = new AbortController();
  ctrl.abort();
  const abortPage = makePage(() => ({ path: '/thread/x', href: 'https://muse.ai/thread/x', totalBubbles: 0, text: '', tail: '', hasStop: false }));
  await assert.rejects(() => waitForMuseReply(abortPage, {
    threadUrl: 'https://muse.ai/thread/x', baselineSrcs: new Set(), baseUserCount: 0, baseAgentCount: 0,
    timeoutMs: 5000, signal: ctrl.signal
  }), MuseCancelledError);
  assert.equal(abortPage.calls.stopped, true);
});
