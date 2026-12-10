import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { HttpError } from './http-utils.mjs';

export const SESSION_COOKIE = 'prismdesk_session';
export const DEFAULT_OWNER_ID = 'user-00000000-0000-4000-8000-000000000001';
const USER_ID_RE = /^user-[0-9a-f-]{36}$/;
const SESSION_TTL_SEC = 7 * 86400;
const FAIL_WINDOW_MS = 15 * 60 * 1000;
const MAX_FAILS = 10;

function digestPassword(secret) {
  return createHash('sha256').update(String(secret), 'utf8').digest();
}

export function createAccessAuth({ accessPassword = '', ownerId = DEFAULT_OWNER_ID, now = Date.now } = {}) {
  const secret = String(accessPassword || '').trim();
  const enabled = secret.length > 0;
  const resolvedOwnerId = USER_ID_RE.test(String(ownerId || '').trim())
    ? String(ownerId).trim()
    : DEFAULT_OWNER_ID;
  const owner = Object.freeze({
    id: resolvedOwnerId,
    nickname: '本地工作区',
    role: 'admin'
  });

  const expectedDigest = enabled ? digestPassword(secret) : null;
  const sessions = new Map();
  const failures = new Map();
  let lock = Promise.resolve();

  function pruneExpired(ts) {
    for (const [token, exp] of sessions) {
      if (exp <= ts) sessions.delete(token);
    }
    for (const [key, entry] of failures) {
      if (entry.resetAt <= ts) failures.delete(key);
    }
  }

  return {
    enabled,
    ownerId: resolvedOwnerId,
    sessionTtlSec: SESSION_TTL_SEC,
    async sessionUser(token) {
      if (!enabled) return owner;
      if (typeof token !== 'string' || !token) return null;
      const exp = sessions.get(token);
      if (!exp) return null;
      const ts = now();
      if (exp <= ts) {
        sessions.delete(token);
        return null;
      }
      return owner;
    },
    async login(password, clientKey = 'local') {
      if (!enabled) return { token: null, maxAgeSeconds: SESSION_TTL_SEC, user: owner };
      const ts = now();
      pruneExpired(ts);
      const key = String(clientKey || 'local');
      const fail = failures.get(key);
      if (fail && fail.resetAt > ts && fail.count >= MAX_FAILS) {
        throw new HttpError(429, '密码错误次数过多，请 15 分钟后再试。');
      }
      const candidate = typeof password === 'string' ? password : '';
      const valid = candidate.length > 0 && timingSafeEqual(digestPassword(candidate), expectedDigest);
      if (!valid) {
        const nextCount = fail && fail.resetAt > ts ? fail.count + 1 : 1;
        const resetAt = fail && fail.resetAt > ts ? fail.resetAt : ts + FAIL_WINDOW_MS;
        failures.set(key, { count: nextCount, resetAt });
        throw new HttpError(401, '访问密码不正确。');
      }
      failures.delete(key);
      const token = randomBytes(32).toString('base64url');
      sessions.set(token, ts + SESSION_TTL_SEC * 1000);
      return { token, maxAgeSeconds: SESSION_TTL_SEC, user: owner };
    },
    logout(token) {
      if (typeof token === 'string' && token) sessions.delete(token);
    },
    async assertActiveAdmin(userId) {
      if (userId !== owner.id) throw new HttpError(403, '需要工作区管理员权限。');
      return owner;
    },
    async isActiveUser(userId) {
      return userId === owner.id ? owner : null;
    },
    withAuthLock(fn) {
      const next = lock.then(fn, fn);
      lock = next.then(() => {}, () => {});
      return next;
    }
  };
}
