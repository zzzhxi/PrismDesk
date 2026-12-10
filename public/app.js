import { createMuseChatUI } from './muse-chat-ui.js';

const appPath = new URL('./', import.meta.url).pathname;
const apiUrl = path => `${appPath}${String(path || '').replace(/^\//, '')}`;

const loginWrap = document.querySelector('#prism-login');
const loginForm = document.querySelector('[data-login-form]');
const loginStatus = document.querySelector('[data-login-status]');
const workspaceEl = document.querySelector('#prism-workspace');
const toastEl = document.querySelector('#toast');
const confirmDialog = document.querySelector('#confirm-dialog');

const state = {
  user: null,
  authEnabled: false,
  epoch: 0
};

let toastTimer = null;

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, ch => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  })[ch]);
}

function toast(message) {
  if (!toastEl) return;
  toastEl.textContent = String(message || '');
  toastEl.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.remove('show'), 3200);
}

function icon(name) {
  const paths = {
    x: 'm6 6 12 12M18 6 6 18',
    'message-square': 'M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z'
  };
  return `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${paths[name] || paths.x}"/></svg>`;
}

function confirmAction({ title, description = '', label = '确认' }) {
  if (!confirmDialog) return Promise.resolve(true);
  return new Promise(resolve => {
    let settled = false;
    const finish = result => {
      if (settled) return;
      settled = true;
      if (confirmDialog.open) confirmDialog.close();
      confirmDialog.replaceChildren();
      resolve(result);
    };
    confirmDialog.innerHTML = `<div class="mini-form confirm-dialog">
      <button type="button" class="icon-button close" data-confirm-cancel aria-label="关闭">${icon('x')}</button>
      <h2 id="confirm-title">${escapeHtml(title)}</h2>
      ${description ? `<p class="generation-help">${escapeHtml(description)}</p>` : ''}
      <div class="confirm-actions">
        <button type="button" class="button soft" data-confirm-cancel>取消</button>
        <button type="button" class="button dark" data-confirm-ok>${escapeHtml(label)}</button>
      </div>
    </div>`;
    confirmDialog.querySelectorAll('[data-confirm-cancel]').forEach(btn => {
      btn.addEventListener('click', () => finish(false));
    });
    confirmDialog.querySelector('[data-confirm-ok]').addEventListener('click', () => finish(true));
    confirmDialog.addEventListener('close', () => finish(false), { once: true });
    confirmDialog.showModal();
  });
}

// Declarative closedby="any" fallback and [data-close] handler for dialogs.
for (const dlg of document.querySelectorAll('dialog')) {
  dlg.addEventListener('click', event => {
    const closeBtn = event.target.closest('[data-close]');
    if (closeBtn && dlg.id === closeBtn.dataset.close) {
      dlg.close();
      return;
    }
    if (!('closedBy' in HTMLDialogElement.prototype) && event.target === dlg) {
      const rect = dlg.getBoundingClientRect();
      if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) {
        dlg.close();
      }
    }
  });
}

function currentThreadIdFromHash() {
  const hash = location.hash.slice(1);
  const match = /^(?:thread|muse-chat)\/(mchat-[0-9a-f-]{36})$/.exec(hash);
  return match ? match[1] : null;
}

const ui = createMuseChatUI({
  session: () => ({ user: state.user, authEnabled: state.authEnabled, epoch: state.epoch }),
  escape: escapeHtml,
  toast,
  confirmAction,
  icon,
  login: () => {
    loginWrap.hidden = false;
    workspaceEl.hidden = true;
    loginForm?.elements?.password?.focus();
  },
  logout: async () => {
    try {
      await fetch(apiUrl('api/auth/logout'), { method: 'POST' });
    } catch {
      // Ignore network errors during logout.
    }
    state.user = null;
    state.epoch++;
    ui.dispose();
    loginWrap.hidden = false;
    workspaceEl.hidden = true;
    if (loginStatus) loginStatus.textContent = '';
    loginForm?.reset();
    loginForm?.elements?.password?.focus();
  }
});

async function bootstrap() {
  try {
    const res = await fetch(apiUrl('api/auth/session'), { cache: 'no-store' });
    const data = await res.json();
    state.authEnabled = Boolean(data.authEnabled);
    state.user = data.authenticated ? data.user : null;
    state.epoch++;

    if (!state.user) {
      loginWrap.hidden = false;
      workspaceEl.hidden = true;
      loginForm?.elements?.password?.focus();
      return;
    }

    loginWrap.hidden = true;
    workspaceEl.hidden = false;
    await ui.mount(workspaceEl, { threadId: currentThreadIdFromHash() });
  } catch {
    workspaceEl.hidden = false;
    workspaceEl.innerHTML = '<div class="page-wrap"><div class="page-empty"><h3>无法连接本地服务</h3><p>请确认 PrismDesk 服务正在运行后刷新重试。</p></div></div>';
  }
}

loginForm?.addEventListener('submit', async event => {
  event.preventDefault();
  const submitBtn = loginForm.querySelector('[type="submit"]');
  const password = loginForm.elements.password.value;
  if (!password) return;
  submitBtn.disabled = true;
  if (loginStatus) loginStatus.textContent = '正在验证访问密码…';
  try {
    const res = await fetch(apiUrl('api/auth/login'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || '登录失败，请检查密码。');
    }
    state.authEnabled = Boolean(data.authEnabled);
    state.user = data.user;
    state.epoch++;
    loginForm.reset();
    if (loginStatus) loginStatus.textContent = '';
    loginWrap.hidden = true;
    workspaceEl.hidden = false;
    await ui.mount(workspaceEl, { threadId: currentThreadIdFromHash() });
  } catch (err) {
    if (loginStatus) loginStatus.textContent = err.message || '登录失败。';
  } finally {
    submitBtn.disabled = false;
  }
});

window.addEventListener('hashchange', () => {
  if (!state.user) return;
  const tid = currentThreadIdFromHash();
  if (tid) void ui.mount(workspaceEl, { threadId: tid });
});

void bootstrap();
