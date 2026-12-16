import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rename, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createMuseAccounts, MuseAccountUnavailableError } from '../lib/muse-accounts.mjs';
import { parseMuseQuotaText } from '../lib/muse-engine.mjs';
import { HttpError } from '../lib/http-utils.mjs';

async function tempRoot(t, prefix) {
  const parent = resolve('test-results');
  await mkdir(parent, { recursive: true });
  const root = await mkdtemp(join(parent, prefix));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test('re-import ranks quota samples and exhaustion events separately across restarts', async t => {
  const now = 1_890_000_000;
  const sample = (pct, age, checkAge = age, eventAge) => ({
    cookies: { hatch_sess: 'quota-order' },
    checked_at: now - checkAge,
    quota: { weeklyUsedPct: pct, checkedAt: now - age, weeklyResetAt: now + 3600 },
    quota_exhausted_at: eventAge && now - eventAge
  });
  const cases = [
    [sample(100, 60), sample(15, 120), 100, true],
    [sample(100, 60), sample(15, 120, 5), 100, true],
    [sample(100, 60), sample(15, -3600, 5), 100, true],
    [sample(15, 60, 5), sample(100, 30), 100, true],
    [sample(100, 60), sample(15, 5), 15, false],
    [sample(15, 60, 5), sample(25, 120, 120, 30), 15, true],
    [sample(15, 60, 5, 30), sample(20, 40), 20, true],
    [sample(15, 60, 5, 30), sample(20, 10, 5, 45), 20, false],
    [sample(100, 60), sample(15, 60, 5), 100, true]
  ];
  for (const [first, incoming, pct, blocked] of cases) {
    await t.test(`${first.quota.weeklyUsedPct}% -> ${incoming.quota.weeklyUsedPct}% at ${incoming.quota.checkedAt}, account ${incoming.checked_at}`, async t => {
      const root = await tempRoot(t, 'muse-quota-order-');
      const openStore = () => createMuseAccounts(root, { now: () => now * 1000 });
      const store = openStore();
      const seed = await store.importAccounts({ mode: 'muse2api_json', accounts: [first] });
      const accountId = seed.accounts[0].id;
      await store.importAccounts({ mode: 'muse2api_json', accounts: [incoming] });
      const restored = openStore();
      const account = await restored.getPublic(accountId);
      assert.equal(account.quota.weeklyUsedPct, pct);
      assert.equal(account.quotaExhausted, blocked);
      for (const options of [{ accountId }, {}]) {
        if (blocked) {
          await assert.rejects(() => restored.acquire(options), err =>
            options.accountId ? err instanceof MuseAccountUnavailableError : err.code === 'muse_quota_exhausted');
        } else {
          const picked = await restored.acquire(options);
          assert.equal(picked.id, accountId);
          restored.release(picked.id);
        }
      }
    });
  }
});

test('import response excludes its temporary claim and preserves real leases', async t => {
  const store = createMuseAccounts(await tempRoot(t, 'muse-import-stats-'));
  const input = { mode: 'single', cookieText: 'hatch_sess=idle-session' };
  const idleId = (await store.importAccounts(input)).accounts[0].id;
  const idle = await store.importAccounts(input);
  assert.equal(idle.stats.busy, 0);
  assert.equal(idle.accounts[0].busy, false);
  const both = await store.importAccounts({ mode: 'single', cookieText: 'hatch_sess=leased-session' });
  const accountId = both.accounts.find(a => a.id !== idleId).id;
  await store.acquire({ accountId });
  try {
    const result = await store.importAccounts(input);
    assert.equal(result.stats.busy, 1);
    assert.equal(result.accounts.find(a => a.id === accountId).busy, true);
    assert.equal(result.accounts.find(a => a.id === idleId).busy, false);
    assert.equal((await store.list()).stats.busy, 1);
  } finally {
    store.release(accountId);
  }
});

test('an ordinary check cannot turn an undated quota into recovery after restart', async t => {
  const root = await tempRoot(t, 'muse-undated-');
  let now = 1_890_000_000;
  const openStore = () => createMuseAccounts(root, { now: () => now * 1000 });
  const store = openStore();
  const seed = await store.importAccounts({ mode: 'muse2api_json', accounts: [{
    cookies: { hatch_sess: 'undated' }, quota: { weeklyUsedPct: 15 }
  }] });
  const id = seed.accounts[0].id;
  await store.markQuotaExhausted(id);
  now += 20;
  await store.recordOutcome(id, { ok: true });
  const restored = openStore();
  await restored.importAccounts({ mode: 'single', cookieText: 'hatch_sess=undated' });
  assert.equal((await restored.getPublic(id)).quotaExhausted, true);
  await restored.importAccounts({ mode: 'muse2api_json', accounts: [{
    cookies: { hatch_sess: 'undated' }, checked_at: now - 5, quota: { weeklyUsedPct: 10 }
  }] });
  assert.equal((await restored.getPublic(id)).quotaExhausted, false);
  assert.equal((await restored.getPublic(id)).quota.checkedAt, now - 5);
});

test('an expired quota cannot hide an undated new cycle in either import order', async t => {
  const start = 1_890_000_000;
  const old = { weeklyUsedPct: 100, checkedAt: start - 86400, weeklyResetAt: start - 23 * 3600 };
  const next = { weeklyUsedPct: 100, weeklyResetAt: start + 3600 };
  for (const [name, samples, blocked] of [
    ['old only', [old], false],
    ['undated only', [next], true],
    ['undated first', [next, old], true],
    ['old first', [old, next], true],
    ['timestamped next cycle', [old, { ...next, checkedAt: start - 60 }], true]
  ]) {
    await t.test(name, async t => {
      const root = await tempRoot(t, 'muse-cycle-');
      let now = start;
      const openStore = () => createMuseAccounts(root, { now: () => now * 1000 });
      let store = openStore();
      const importSample = quota => store.importAccounts({ mode: 'muse2api_json', accounts: [
        { cookies: { hatch_sess: 'quota-cycle' }, quota }
      ] });
      for (const sample of samples) await importSample(sample);
      store = openStore();
      const [account] = (await store.list()).accounts;
      assert.equal(account.quota.weeklyResetAt, blocked ? next.weeklyResetAt : old.weeklyResetAt);
      for (const options of [{ accountId: account.id }, {}]) {
        if (blocked) {
          await assert.rejects(() => store.acquire(options), err =>
            options.accountId ? err instanceof MuseAccountUnavailableError : err.code === 'muse_quota_exhausted');
        } else {
          const picked = await store.acquire(options);
          assert.equal(picked.id, account.id);
          store.release(picked.id);
        }
      }
      if (!blocked) return;
      now += 90;
      await importSample(next);
      assert.equal((await store.getPublic(account.id)).quotaCooldownUntil, next.weeklyResetAt + 60);
      await importSample({ weeklyUsedPct: 12, checkedAt: now });
      assert.equal((await store.getPublic(account.id)).quotaExhausted, false);
      await importSample({ weeklyUsedPct: 100, weeklyResetAt: old.weeklyResetAt });
      store = openStore();
      const recovered = await store.getPublic(account.id);
      assert.equal(recovered.quota.weeklyUsedPct, 12);
      assert.equal(recovered.quota.checkedAt, now);
      assert.equal(recovered.quotaExhausted, false);
    });
  }
});

test('replaying an undated exhausted sample cannot restart an expired cooldown', async t => {
  const root = await tempRoot(t, 'muse-replay-');
  const start = 1_890_000_000;
  let now = start;
  const input = { mode: 'muse2api_json', accounts: [
    { cookies: { hatch_sess: 'quota-replay' }, quota: { weeklyUsedPct: 100 } }
  ] };
  for (const elapsed of [0, 3600, 13 * 3600, 48 * 3600]) {
    now = start + elapsed;
    const store = createMuseAccounts(root, { now: () => now * 1000 });
    const [account] = (await store.importAccounts(input)).accounts;
    assert.equal(account.quotaCooldownUntil, elapsed < 12 * 3600 ? start + 12 * 3600 : null);
  }
});

test('missing reset dates cannot prove an undated sample belongs to a dated expired cycle', async t => {
  const root = await tempRoot(t, 'muse-ambiguous-cycle-');
  let now = 1_890_000_000;
  const openStore = () => createMuseAccounts(root, { now: () => now * 1000 });
  const sample = checkedAt => ({ mode: 'muse2api_json', accounts: [
    { cookies: { hatch_sess: 'ambiguous-cycle' }, quota: { weeklyUsedPct: 100, checkedAt } }
  ] });
  const store = openStore();
  const [old] = (await store.importAccounts(sample(now - 86400))).accounts;
  assert.equal(old.quotaExhausted, false);
  await store.importAccounts(sample());
  const restored = openStore();
  await assert.rejects(() => restored.acquire(), err => err.code === 'muse_quota_exhausted');
  now += 13 * 3600;
  const [replayed] = (await restored.importAccounts(sample())).accounts;
  assert.equal(replayed.quotaExhausted, false);
});

test('old runtime exhaustion events cannot date or cancel a new quota sample', async t => {
  const start = 1_890_000_000;
  const current = { quota: { weeklyUsedPct: 100, checkedAt: start - 60, weeklyResetAt: start + 3600 } };
  const later = (days, checkedAt) => ({
    quota: { weeklyUsedPct: 100, weeklyResetAt: start + 7200, checkedAt },
    quota_exhausted_at: days && start - days * 86400
  });
  for (const [name, records] of [
    ['current only', [current]],
    ['no event', [current, later()]],
    ['13 days', [current, later(13)]],
    ['14 days', [current, later(14)]],
    ['30 days', [current, later(30)]],
    ['reverse order', [later(30), current]],
    ['explicit sample', [current, later(30, start - 5)]]
  ]) {
    await t.test(name, async t => {
      const root = await tempRoot(t, 'muse-event-age-');
      let now = start;
      const openStore = () => createMuseAccounts(root, { now: () => now * 1000 });
      let store = openStore();
      const add = (record, id = 'cycle') => store.importAccounts({ mode: 'muse2api_json', accounts: [
        { ...record, cookies: { hatch_sess: id } }
      ] });
      for (const record of records) await add(record);
      store = openStore();
      const [account] = (await store.list()).accounts;
      const deadline = start + (records.length === 1 ? 3600 : 7200) + 60;
      assert.equal(account.quotaCooldownUntil, deadline);
      await assert.rejects(() => store.acquire({ accountId: account.id }), MuseAccountUnavailableError);
      await assert.rejects(() => store.acquire(), err => err.code === 'muse_quota_exhausted');
      now += 90;
      for (const record of records) await add(record);
      store = openStore();
      const replay = await store.getPublic(account.id);
      assert.equal(replay.quotaCooldownUntil, deadline);
      assert.equal(replay.quota.checkedAt, account.quota.checkedAt);
      const event = records.find(record => record.quota_exhausted_at)?.quota_exhausted_at;
      assert.equal(replay.quotaExhaustedAt, event ?? null);
      if (event) assert.notEqual(replay.quota.checkedAt, event);

      for (const record of records) await add(record, 'recovered');
      now += 10;
      await add({ quota: { weeklyUsedPct: 12, checkedAt: now } }, 'recovered');
      store = openStore();
      const recovered = await store.acquire();
      assert.notEqual(recovered.id, account.id);
      store.release(recovered.id);
      now = deadline + 1;
      store = openStore();
      const picked = await store.acquire({ accountId: account.id });
      assert.equal(picked.id, account.id);
      store.release(picked.id);
    });
  }
});

test('restart repairs a legacy estimate derived from a stale exhaustion event only once', async t => {
  const { writeFile } = await import('node:fs/promises');
  const root = await tempRoot(t, 'muse-event-legacy-');
  const start = 1_890_000_000;
  let now = start;
  const openStore = () => createMuseAccounts(root, { now: () => now * 1000 });
  const file = join(root, 'muse', 'accounts.json');
  const event = start - 30 * 86400;
  const seed = openStore();
  await seed.importAccounts({ mode: 'single', cookieText: 'hatch_sess=legacy-estimate' });
  const data = JSON.parse(await readFile(file, 'utf8'));
  const record = data.accounts[0];
  record.quota_exhausted_at = event;
  record.quota = { weeklyUsedPct: 100, weeklyResetAt: start + 7200, checkedAt: event, checkedAtEstimated: true };
  await writeFile(file, JSON.stringify(data));
  for (const elapsed of [0, 90, 7261]) {
    now = start + elapsed;
    const account = await openStore().getPublic(record.id);
    assert.equal(account.quotaCooldownUntil, elapsed < 7260 ? start + 7260 : null);
    assert.equal(account.quotaExhaustedAt, event);
    assert.equal(account.quota.checkedAt, start);
  }
});

test('an estimated timestamp never hides an active measured cycle', async t => {
  const start = 1_890_000_000;
  const measured = { quota: { weeklyUsedPct: 100, checkedAt: start - 60, weeklyResetAt: start + 3600 } };
  for (const [name, offset, event, reverse, estimated] of [
    ['expired first with old event', -3600, true, false],
    ['stale reset before the trust window', -172800, false, false],
    ['saved estimate first', -3600, false, false, true],
    ['saved estimate last', -3600, false, true, true],
    ['expired first without event', -3600, false, false],
    ['expired last', -3600, true, true],
    ['shorter active estimate first', 600, false, false],
    ['shorter active estimate last', 600, false, true]
  ]) {
    await t.test(name, async t => {
      const root = await tempRoot(t, 'muse-estimate-order-');
      let now = start;
      const open = () => createMuseAccounts(root, { now: () => now * 1000 });
      const undated = {
        quota: { weeklyUsedPct: 100, weeklyResetAt: start + offset },
        quota_exhausted_at: event ? start - 30 * 86400 : null
      };
      if (estimated) Object.assign(undated.quota, { checkedAt: start, checkedAtEstimated: true });
      const records = reverse ? [measured, undated] : [undated, measured];
      const add = (store, record) => store.importAccounts({ mode: 'muse2api_json',
        accounts: [{ ...record, cookies: { hatch_sess: 'cycle' } }] });
      for (const elapsed of [0, 90, 700]) {
        now = start + elapsed;
        const store = open();
        await add(store, records[0]);
        now += 2;
        await add(store, records[1]);
        const restored = open();
        const [account] = (await restored.list()).accounts;
        assert.equal(account.quotaCooldownUntil, start + 3660);
        assert.equal(account.quota.checkedAt, start - 60);
        await assert.rejects(() => restored.acquire({ accountId: account.id }), MuseAccountUnavailableError);
        await assert.rejects(() => restored.acquire(), err => err.code === 'muse_quota_exhausted');
      }
      now = start + 3660;
      const restored = open();
      const picked = await restored.acquire();
      restored.release(picked.id);
    });
  }
});

test('replays after recovery or expiry do not reinstate an estimated cooldown', async t => {
  const start = 1_890_000_000;
  for (const reset of [undefined, start + 7200]) {
    await t.test(reset ? 'known reset' : 'no reset', async t => {
      const root = await tempRoot(t, 'muse-recovered-');
      let now = start;
      const open = () => createMuseAccounts(root, { now: () => now * 1000 });
      const add = quota => open().importAccounts({ mode: 'muse2api_json',
        accounts: [{ cookies: { hatch_sess: 'recover' }, quota }] });
      const estimated = { weeklyUsedPct: 100, weeklyResetAt: reset };
      const [first] = (await add(estimated)).accounts;
      assert.equal(first.quotaExhausted, true);
      now += 120;
      await add({ weeklyUsedPct: 10, checkedAt: now });
      now++;
      await add(estimated);
      const recovered = await open().getPublic(first.id);
      assert.equal(recovered.quotaExhausted, false);
      assert.equal(recovered.quota.weeklyUsedPct, 10);
      await add({ weeklyUsedPct: 100, weeklyResetAt: start + 86400 });
      assert.equal((await open().getPublic(first.id)).quotaCooldownUntil, start + 86460);
      now += 86400;
      await add({ weeklyUsedPct: 100, checkedAt: start - 86400 });
      await add(estimated);
      assert.equal((await open().getPublic(first.id)).quotaExhausted, false);
      await add({ weeklyUsedPct: 100, checkedAt: now });
      assert.equal((await open().getPublic(first.id)).quotaCooldownUntil, now + 12 * 3600);
    });
  }
});

test('stale reset and an already anchored undated replay are different evidence', async t => {
  const start = 1_890_000_000;
  for (const [first, blocked] of [
    [{ weeklyResetAt: start - 2 * 86400 }, true],
    [{ checkedAt: start - 48000, checkedAtEstimated: true }, false]
  ]) {
    const root = await tempRoot(t, 'muse-stale-estimate-');
    const open = () => createMuseAccounts(root, { now: () => start * 1000 });
    const add = quota => open().importAccounts({ mode: 'muse2api_json',
      accounts: [{ cookies: { hatch_sess: 'stale' }, quota: { weeklyUsedPct: 100, ...quota } }] });
    const [account] = (await add(first)).accounts;
    assert.equal(account.quotaExhausted, false);
    await add({});
    const restored = open();
    assert.equal((await restored.getPublic(account.id)).quotaExhausted, blocked);
    if (blocked) {
      await assert.rejects(() => restored.acquire(), err => err.code === 'muse_quota_exhausted');
    } else {
      const picked = await restored.acquire();
      restored.release(picked.id);
    }
  }
});

test('parseMuseQuotaText parses EN/ZH-CN/ZH-TW usage dialogs and exhaustion rules', () => {
  const en = parseMuseQuotaText(`Account\nUsage\nFree plan\nWeekly limit resets on Sep 30\n1% used\nAdditional tokens\nNever expires\n0% used (2B tokens left)\nLanguage\nEnglish`);
  assert.deepEqual(en, {
    found: true,
    plan: 'Free plan',
    weeklyUsedPct: 1,
    weeklyReset: 'Sep 30',
    extraUsedPct: 0,
    extraLeft: '2B tokens left',
    extraExpires: 'never',
    exhausted: false
  });

  const zhCn = parseMuseQuotaText(`用量\n免费计划\n每周额度将于 9月30日 重置\n已使用 100%\n语言`);
  assert.equal(zhCn.found, true);
  assert.equal(zhCn.plan, '免费计划');
  assert.equal(zhCn.weeklyUsedPct, 100);
  assert.equal(zhCn.weeklyReset, '9月30日');
  assert.equal(zhCn.exhausted, true);

  const zhTw = parseMuseQuotaText(`使用量\n免費方案\n每週限額將於 10月1日 重置\n100% 已使用\n額外代幣\n永不過期\n10% 已使用 (1000 left)\n語言`);
  assert.equal(zhTw.found, true);
  assert.equal(zhTw.weeklyUsedPct, 100);
  assert.equal(zhTw.extraUsedPct, 10);
  assert.equal(zhTw.extraLeft, '1000 left');
  assert.equal(zhTw.extraExpires, 'never');
  assert.equal(zhTw.exhausted, false);

  const planOnly = parseMuseQuotaText(`Usage\nFree plan\nLanguage`);
  assert.equal(planOnly.found, false);

  const liveZhCn = parseMuseQuotaText(
    `通用\n密码、安全、个人详情\n使用情况\n免费版\n周限额重置时间：12月10日\n已使用 4%\n额外的使用额度\n从不过期\n已使用 0%（剩余 10\u00a0亿个词元）\n升级\n语言`
  );
  assert.deepEqual(liveZhCn, {
    found: true,
    plan: '免费版',
    weeklyUsedPct: 4,
    weeklyReset: '12月10日',
    extraUsedPct: 0,
    extraLeft: '剩余 10 亿个词元',
    extraExpires: 'never',
    exhausted: false
  });
});

test('quota tracking skips exhausted accounts, enforces 503 when all exhausted, and recovers on cooldown or cookie reset', async t => {
  const root = await tempRoot(t, 'muse-quota-pool-');
  let clock = 1796000000_000;
  const store = createMuseAccounts(root, { now: () => clock });
  await store.ready;
  await store.importAccounts({
    mode: 'batch',
    batchText: 'Q1 | hatch_sess=sq1\nQ2 | hatch_sess=sq2'
  });

  const all = (await store.list()).accounts;
  const q1 = all.find(a => a.label === 'Q1');
  const q2 = all.find(a => a.label === 'Q2');

  // Active probe marks Q1 exhausted (100% weekly, no extra).
  await store.recordQuota(q1.id, { plan: 'Free plan', weeklyUsedPct: 100, weeklyReset: 'Sep 30' }, { ok: true, note: '周额度已用 100%' });
  assert.equal((await store.getPublic(q1.id)).quotaExhausted, true);
  assert.equal(store.stats().quotaExhausted, 1);

  // Unpinned acquire skips Q1 and picks Q2.
  const picked = await store.acquire();
  assert.equal(picked.id, q2.id);
  store.release(picked.id);

  // Pinned acquire on exhausted Q1 fails with account_unavailable.
  await assert.rejects(
    store.acquire({ accountId: q1.id }),
    err => err instanceof MuseAccountUnavailableError && err.code === 'account_unavailable'
  );

  // Runtime exhaustion on Q2 leaves no usable accounts -> 503 muse_quota_exhausted.
  await store.markQuotaExhausted(q2.id, { note: '官网额度不足' });
  assert.equal(await store.hasUsableAccount(), false);
  await assert.rejects(
    store.acquire(),
    err => err instanceof HttpError && err.status === 503 && err.code === 'muse_quota_exhausted'
  );

  // Advancing clock past 6h runtime cooldown re-enables Q2 while Q1 (12h probed cooldown) stays exhausted.
  clock += 6 * 3600 * 1000 + 5000;
  const afterRuntimeCooldown = await store.acquire();
  assert.equal(afterRuntimeCooldown.id, q2.id);
  store.release(afterRuntimeCooldown.id);

  // Replacing cookie on Q1 immediately clears probed exhaustion.
  await store.updateAccount(q1.id, { cookieText: 'hatch_sess=sq1_refreshed' });
  const q1AfterCookie = await store.getPublic(q1.id);
  assert.equal(q1AfterCookie.quotaExhausted, false);
  assert.equal(q1AfterCookie.quota, null);
});

test('账号统计写入失败后指定和自动选择都释放占用', async t => {
  const root = await tempRoot(t, 'muse-claim-');
  const store = createMuseAccounts(root);
  await store.importAccounts({ mode: 'single', label: 'A', cookieText: 'hatch_sess=fixture' });
  const account = await store.acquire();
  store.release(account.id);
  const path = join(root, 'muse', 'accounts.json');
  for (const accountId of [account.id, null]) {
    await rename(path, path + '.saved');
    await mkdir(path);
    await assert.rejects(store.acquire({ accountId }));
    await rename(path, path + '.' + (accountId || 'auto'));
    await rename(path + '.saved', path);
    assert.equal((await store.getPublic(account.id)).busy, false);
    assert.equal((await store.acquire({ accountId })).id, account.id);
    store.release(account.id);
  }
});

test('健康账号全忙时不降级选中已标记失效的空闲账号', async t => {
  const root = await tempRoot(t, 'muse-no-bad-fallback-');
  const store = createMuseAccounts(root);
  await store.importAccounts({ mode: 'batch', batchText: 'Healthy | hatch_sess=s1\nDead | hatch_sess=s2' });
  const list = (await store.list()).accounts;
  const healthy = list.find(a => a.label === 'Healthy');
  const dead = list.find(a => a.label === 'Dead');
  await store.recordOutcome(dead.id, { ok: false, note: '401' });

  const held = await store.acquire();
  assert.equal(held.id, healthy.id);
  await assert.rejects(
    store.acquire(),
    err => err instanceof HttpError && err.status === 503 && err.code === 'no_available_account'
  );
  store.release(held.id);
});


test('account acquire tiers, weeklyResetAt cooldown and gateway cooldown isolation', async t => {
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { createMuseAccounts, evaluateAccountQuota } = await import('../lib/muse-accounts.mjs');
  const root = await mkdtemp(join(tmpdir(), 'muse-acc-tier-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  assert.equal(evaluateAccountQuota({ quota: { unlimited: true } }).tier, 0);
  assert.equal(evaluateAccountQuota({ quota: { weeklyUsedPct: 30 } }).tier, 1);
  assert.equal(evaluateAccountQuota({ quota: { weeklyUsedPct: 100, extraUsedPct: 10, extraLeft: '$5' } }).tier, 2);
  assert.equal(evaluateAccountQuota({}).tier, 3);
  assert.equal(evaluateAccountQuota({ quota: { weeklyUsedPct: 90 } }).tier, 4);
  assert.equal(evaluateAccountQuota({ quota: { weeklyUsedPct: 100, exhausted: true } }).tier, 9);

  const accounts = createMuseAccounts(root, { fetchImpl: async () => new Response('', { status: 404 }) });
  await accounts.ready;
  await accounts.importAccounts({
    mode: 'batch',
    batchText: [
      'A_LOW | hatch_sess=s1',
      'A_UNKNOWN | hatch_sess=s2',
      'A_EXTRA | hatch_sess=s3',
      'A_HEALTHY | hatch_sess=s4',
      'A_UNLIMITED | hatch_sess=s5'
    ].join('\n')
  });
  const byLabel = new Map((await accounts.list()).accounts.map(a => [a.label, a.id]));
  const futureReset = Math.floor(Date.now() / 1000) + 86400;
  await accounts.recordQuota(byLabel.get('A_LOW'), { weeklyUsedPct: 90 }, { ok: true });
  await accounts.recordOutcome(byLabel.get('A_UNKNOWN'), { ok: true, note: 'no quota yet' });
  await accounts.recordQuota(byLabel.get('A_EXTRA'), { weeklyUsedPct: 100, extraUsedPct: 10, extraLeft: '$5' }, { ok: true });
  await accounts.recordQuota(byLabel.get('A_HEALTHY'), { weeklyUsedPct: 30 }, { ok: true });
  await accounts.recordQuota(byLabel.get('A_UNLIMITED'), { unlimited: true }, { ok: true });

  // Exact weeklyResetAt cooldown check on exhausted account
  await accounts.recordQuota(byLabel.get('A_LOW'), { weeklyUsedPct: 100, weeklyResetAt: futureReset }, { ok: true });
  const lowAcc = (await accounts.list()).accounts.find(a => a.id === byLabel.get('A_LOW'));
  assert.equal(lowAcc.quotaCooldownUntil, futureReset + 60);

  // First acquire prefers Tier 0 (A_UNLIMITED)
  const first = await accounts.acquire();
  assert.equal(first.label, 'A_UNLIMITED');
  await accounts.release(first.id);

  // Gateway cooldown temporarily skips A_UNLIMITED in favor of Tier 1 (A_HEALTHY)
  await accounts.markGatewayCooldown(first.id, 120);
  const second = await accounts.acquire();
  assert.equal(second.label, 'A_HEALTHY');
  await accounts.release(second.id);
});


test('P1-01 & P1-02: weeklyResetAt exact boundary recovery and multi-account vs single-account gateway cooldown', async t => {
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { createMuseAccounts } = await import('../lib/muse-accounts.mjs');
  const root = await mkdtemp(join(tmpdir(), 'muse-reset-clock-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  let fakeNowMs = 1_800_000_000_000; // fixed baseline epoch ms
  const accounts = createMuseAccounts(root, {
    fetchImpl: async () => new Response('', { status: 404 }),
    now: () => fakeNowMs
  });
  await accounts.ready;
  const imp = await accounts.importAccounts({ mode: 'single', label: 'ResetTest', cookieText: 'hatch_sess=reset-1' });
  const aid = imp.accounts[0].id;
  const t0 = Math.floor(fakeNowMs / 1000);
  const resetAt = t0 + 3600; // 1 hour later (< 6h runtime fallback)

  await accounts.recordQuota(aid, { weeklyUsedPct: 100, weeklyResetAt: resetAt }, { ok: true });
  let pub = await accounts.getPublic(aid);
  assert.equal(pub.quotaCooldownUntil, resetAt + 60);
  assert.equal(pub.quotaExhausted, true);
  await assert.rejects(() => accounts.acquire(), err => err?.code === 'muse_quota_exhausted');

  // Exactly at resetAt: still in 60s buffer
  fakeNowMs = resetAt * 1000;
  pub = await accounts.getPublic(aid);
  assert.equal(pub.quotaCooldownUntil, resetAt + 60);
  assert.equal(pub.quotaExhausted, true);

  // 1 second after 60s buffer: must recover without falling back to checkedAt + 12h
  fakeNowMs = (resetAt + 61) * 1000;
  pub = await accounts.getPublic(aid);
  assert.equal(pub.quotaCooldownUntil, null);
  assert.equal(pub.quotaExhausted, false);
  const acqAfterReset = await accounts.acquire();
  assert.equal(acqAfterReset.id, aid);
  await accounts.release(aid);

  // Single-account pool + bound thread remain usable during gateway cooldown (deprioritization policy)
  accounts.markGatewayCooldown(aid, 120);
  const singleAuto = await accounts.acquire();
  assert.equal(singleAuto.id, aid);
  await accounts.release(aid);
  const boundPick = await accounts.acquire({ accountId: aid });
  assert.equal(boundPick.id, aid);
  await accounts.release(aid);
});

test('review-5 P1-01, P1-03 & ms checked_at: re-importing exhausted session preserves cooldown, import-first write race & millisecond timestamps', async t => {
  const { readFile } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const mod = await import('../lib/muse-accounts.mjs');

  // 1. P1-01: Re-importing the same exhausted session (muse2api_json with/without checked_at, single & batch) must NOT wipe exhaustion
  const r5P1Root = await tempRoot(t, 'muse-r5-p101-');
  let nowMs = 1_890_000_000_000;
  const nowSec = Math.floor(nowMs / 1000);
  const mkStore = root => mod.createMuseAccounts(root, { fetchImpl: async () => new Response('', { status: 404 }), now: () => nowMs });
  let store = mkStore(r5P1Root);
  await store.ready;

  const payload = {
    mode: 'muse2api_json',
    accounts: [
      {
        label: 'ExhaustedNoChecked',
        created_at: nowSec - 30 * 86400,
        cookies: { hatch_sess: 'r5-ex-no-ts' },
        quota: { plan: 'Pro', weeklyUsedPct: 100, weeklyResetAt: nowSec + 3600 }
      },
      {
        label: 'ExhaustedWithChecked',
        created_at: nowSec - 30 * 86400,
        checked_at: nowSec - 60,
        cookies: { hatch_sess: 'r5-ex-with-ts' },
        quota: { plan: 'Pro', weeklyUsedPct: 100, weeklyResetAt: nowSec + 3600, checkedAt: nowSec - 60 }
      }
    ]
  };

  const firstImp = await store.importAccounts(payload);
  assert.equal(firstImp.added, 2);
  const idNoTs = firstImp.accounts.find(a => a.label === 'ExhaustedNoChecked').id;
  const idWithTs = firstImp.accounts.find(a => a.label === 'ExhaustedWithChecked').id;
  await assert.rejects(() => store.acquire({ accountId: idNoTs }), err => err?.name === 'MuseAccountUnavailableError');
  await assert.rejects(() => store.acquire({ accountId: idWithTs }), err => err?.name === 'MuseAccountUnavailableError');
  await assert.rejects(() => store.acquire(), err => err?.code === 'muse_quota_exhausted');

  // Re-import the EXACT same muse2api_json payload -> updated: 2, quota MUST remain exhausted
  const secondImp = await store.importAccounts(payload);
  assert.equal(secondImp.updated, 2);
  assert.equal((await store.getPublic(idNoTs)).quotaExhausted, true);
  assert.equal((await store.getPublic(idWithTs)).quotaExhausted, true);
  assert.ok((await store.getPublic(idNoTs)).quota?.exhausted);
  assert.ok((await store.getPublic(idWithTs)).quota?.exhausted);

  // Re-import same session via single & batch without quota fields -> still keeps active exhaustion
  await store.importAccounts({ mode: 'single', label: 'ExhaustedNoChecked', cookieText: 'hatch_sess=r5-ex-no-ts; extra_c=1' });
  await store.importAccounts({ mode: 'batch', batchText: 'ExhaustedWithChecked | hatch_sess=r5-ex-with-ts; extra_b=1' });
  assert.equal((await store.getPublic(idNoTs)).quotaExhausted, true);
  assert.equal((await store.getPublic(idWithTs)).quotaExhausted, true);

  // Restart and verify both bound and automatic dispatch remain blocked
  store = mkStore(r5P1Root);
  await store.ready;
  assert.equal((await store.getPublic(idNoTs)).quotaExhausted, true);
  assert.equal((await store.getPublic(idWithTs)).quotaExhausted, true);
  await assert.rejects(() => store.acquire({ accountId: idNoTs }), err => err?.name === 'MuseAccountUnavailableError');
  await assert.rejects(() => store.acquire({ accountId: idWithTs }), err => err?.name === 'MuseAccountUnavailableError');
  await assert.rejects(() => store.acquire(), err => err?.code === 'muse_quota_exhausted');

  // Re-import with a strictly newer trusted quota check showing recovered usage -> merges by timestamp and dispatches
  await store.importAccounts({
    mode: 'muse2api_json',
    accounts: [{
      label: 'ExhaustedWithChecked',
      checked_at: nowSec - 5,
      cookies: { hatch_sess: 'r5-ex-with-ts' },
      quota: { plan: 'Pro', weeklyUsedPct: 15, checkedAt: nowSec - 5 }
    }]
  });
  assert.equal((await store.getPublic(idWithTs)).quotaExhausted, false);
  const picked = await store.acquire();
  assert.equal(picked.id, idWithTs);
  store.release(picked.id);

  // Genuinely replacing hatch_sess via updateAccount clears old session exhaustion
  await store.updateAccount(idNoTs, { cookieText: 'hatch_sess=r5-brand-new-session' });
  assert.equal((await store.getPublic(idNoTs)).quotaExhausted, false);

  // 2. P1-03: Import starts FIRST (before disk write settles) vs concurrent lease & queued stale snapshot (rev 0)
  const r5P3Root = await tempRoot(t, 'muse-r5-p103-');
  let p3 = mkStore(r5P3Root);
  await p3.ready;
  const seed = await p3.importAccounts({ mode: 'single', label: 'RaceAcc', cookieText: 'hatch_sess=race-sess; old_only=1' });
  const raceId = seed.accounts[0].id;
  const snapBefore = await p3.getInternal(raceId);
  assert.equal(snapBefore.cookie_rev, 0);

  // Queue importAccounts AND immediately attempt withAccountLease + stale recordQuota(expectedCookieRev: 0) before import finishes writing
  const pImport = p3.importAccounts({ mode: 'single', label: 'RaceAcc', cookieText: 'hatch_sess=race-sess; imported_new=keep-me' });
  const pLeaseDuringImport = p3.withAccountLease(raceId, async () => 'unexpected').then(
    () => ({ status: 200 }),
    err => ({ status: err?.status, code: err?.code })
  );
  const pStaleWriteQueued = p3.recordQuota(raceId, { plan: 'Pro', weeklyUsedPct: 30 }, {
    ok: true,
    rotatedEntries: [{ name: 'hatch_sess', value: 'race-sess', domain: 'muse.ai', path: '/', hostOnly: true }],
    rotatedCookiesSnapshotKind: 'complete',
    expectedCookieRev: 0
  });

  const [impDone, leaseDuring] = await Promise.all([pImport, pLeaseDuringImport, pStaleWriteQueued]);
  assert.equal(impDone.updated, 1);
  assert.equal(leaseDuring.status, 409);
  assert.equal(leaseDuring.code, 'account_busy');

  const memAfter = await p3.getInternal(raceId);
  assert.equal(memAfter.cookie_rev, 1);
  assert.equal(memAfter.cookies.imported_new, 'keep-me');
  assert.equal(memAfter.quota?.weeklyUsedPct, 30);

  const diskJson = JSON.parse(await readFile(join(r5P3Root, 'muse', 'accounts.json'), 'utf8'));
  const diskAcc = diskJson.accounts.find(a => a.id === raceId);
  assert.equal(diskAcc.cookie_rev, 1);
  assert.equal(diskAcc.cookies.imported_new, 'keep-me');

  // Restart & verify new cookie survived on disk
  p3 = mkStore(r5P3Root);
  await p3.ready;
  const restarted = await p3.getInternal(raceId);
  assert.equal(restarted.cookie_rev, 1);
  assert.equal(restarted.cookies.imported_new, 'keep-me');

  // 3. Extra compatibility: millisecond checked_at / quota.checkedAt normalizes to seconds & recovers after 48h
  const msRoot = await tempRoot(t, 'muse-r5-msts-');
  let msClock = 1_895_000_000_000;
  let msAccs = mod.createMuseAccounts(msRoot, { fetchImpl: async () => new Response('', { status: 404 }), now: () => msClock });
  await msAccs.ready;
  const msImp = await msAccs.importAccounts({
    mode: 'muse2api_json',
    accounts: [{
      label: 'LegacyMsChecked',
      checked_at: msClock - 60_000,
      cookies: { hatch_sess: 'ms-checked-sess' },
      quota: { plan: 'Pro', weeklyUsedPct: 100, checkedAt: msClock - 60_000 }
    }]
  });
  const msId = msImp.accounts[0].id;
  const msPub0 = await msAccs.getPublic(msId);
  assert.equal(msPub0.checkedAt, Math.floor((msClock - 60_000) / 1000));
  assert.equal(msPub0.quotaExhausted, true);

  msClock += 48 * 3600 * 1000;
  msAccs = mod.createMuseAccounts(msRoot, { fetchImpl: async () => new Response('', { status: 404 }), now: () => msClock });
  await msAccs.ready;
  assert.equal((await msAccs.getPublic(msId)).quotaExhausted, false);
  const msLeased = await msAccs.acquire();
  assert.equal(msLeased.id, msId);
  msAccs.release(msId);
});
