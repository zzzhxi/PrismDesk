import { mkdir, readFile, writeFile, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { HttpError } from './http-utils.mjs';

const assert = (valid, message, status = 400) => { if (!valid) throw new HttpError(status, message); };
const integer = (value, min, max) => Number.isInteger(value) && value >= min && value <= max;

export function createScheduler(storageRoot) {
  const path = join(storageRoot, 'generation-scheduler.json');
  const running = new Set();
  const users = new Map();
  let config = { total: 1, perUser: 1 };
  let queue = Promise.resolve();

  const ready = (async () => {
    await mkdir(storageRoot, { recursive: true, mode: 0o700 });
    try {
      const saved = JSON.parse(await readFile(path, 'utf8'));
      if (integer(saved.total, 1, 4)) config.total = saved.total;
      if (integer(saved.perUser, 1, 4)) config.perUser = saved.perUser;
    } catch (error) {
      if (error.code !== 'ENOENT') throw new Error('无法读取生成调度配置。');
    }
  })();

  function acquire(kind, userId, taskId) {
    assert(running.size < config.total, '当前并发任务已满，请等待当前任务完成。', 429);
    assert((users.get(userId) || 0) < config.perUser, '当前并发任务已满，请等待完成。', 429);
    const slot = kind + ':' + taskId;
    assert(!running.has(slot), '生成任务已开始。', 409);
    running.add(slot);
    users.set(userId, (users.get(userId) || 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      running.delete(slot);
      const count = (users.get(userId) || 1) - 1;
      if (count) users.set(userId, count); else users.delete(userId);
    };
  }

  return {
    ready,
    settings() { return { ...config }; },
    acquire,
    async save(input, actorId, verifyAdmin) {
      await ready;
      if (verifyAdmin) await verifyAdmin(actorId);
      assert(input && integer(input.total, 1, 4) && integer(input.perUser, 1, 4), '并发配置不正确（允许范围 1–4）。');
      const saveOp = async () => {
        await mkdir(storageRoot, { recursive: true, mode: 0o700 });
        const next = { total: input.total, perUser: input.perUser };
        const temp = path + '.' + randomUUID() + '.tmp';
        try {
          await writeFile(temp, JSON.stringify(next, null, 2), { flag: 'wx', mode: 0o600 });
          await rename(temp, path);
        } finally {
          await unlink(temp).catch(error => { if (error.code !== 'ENOENT') throw error; });
        }
        config = next;
        return { ...config };
      };
      const result = queue.then(saveOp);
      queue = result.catch(() => {});
      return result;
    }
  };
}
