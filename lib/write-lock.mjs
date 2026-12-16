import { rename } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';

// Windows 上读句柄可能短暂阻止替换。只重试原子重命名，调用方保持写锁和版本校验。
export async function renameWithRetry(temp, target) {
  for (let attempt = 0; ; attempt++) {
    try { return await rename(temp, target); }
    catch (error) {
      if (!['EPERM', 'EBUSY'].includes(error.code) || attempt === 9) throw error;
      await delay(10 * (attempt + 1));
    }
  }
}
