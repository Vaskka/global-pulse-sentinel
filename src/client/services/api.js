import { getAuthInstance } from '../lib/firebase.js';

async function getOwnerIdToken() {
  const auth = getAuthInstance();
  const user = auth?.currentUser;
  if (!user) {
    throw new Error('当前未登录或身份会话已失效，请重新使用 Google 账号登录。');
  }
  return user.getIdToken();
}

export async function apiRequest(path, options = {}) {
  const { method = 'GET', body, headers: extraHeaders = {}, rawResponse = false } = options;
  const idToken = await getOwnerIdToken();

  const headers = new Headers(extraHeaders);
  headers.set('Authorization', `Bearer ${idToken}`);
  if (body !== undefined && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  const res = await fetch(path, {
    method,
    headers,
    body: body !== undefined ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined,
  });

  if (!res.ok) {
    let message = '';
    try {
      const payload = await res.json();
      message = payload?.error || payload?.message || '';
    } catch {
      message = await res.text().catch(() => '');
    }
    if (res.status === 401) {
      throw new Error(message || '身份认证已过期，请刷新页面并重新登录。');
    }
    if (res.status === 403) {
      throw new Error(message || '当前账号无权执行此操作，请确认已使用授权所有者账号登录。');
    }
    throw new Error(message || `请求失败（HTTP ${res.status}）`);
  }

  if (rawResponse) {
    return res;
  }

  if (res.status === 204) {
    return null;
  }

  const contentType = res.headers.get('content-type') || '';
  if (contentType.includes('application/json')) {
    return res.json();
  }
  return res.text();
}

export const api = {
  getOverview: () => apiRequest('/api/admin/overview'),

  listEvents: (params = {}) => {
    const qs = new URLSearchParams();
    Object.entries(params).forEach(([k, v]) => {
      if (v !== undefined && v !== null && v !== '') {
        qs.set(k, String(v));
      }
    });
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return apiRequest(`/api/admin/events${suffix}`);
  },

  patchEvent: (id, patch) =>
    apiRequest(`/api/admin/events/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: patch,
    }),

  listDigests: (limit = 30) => apiRequest(`/api/admin/digests?limit=${encodeURIComponent(limit)}`),

  repushDigest: (id) =>
    apiRequest(`/api/admin/digests/${encodeURIComponent(id)}/repush`, {
      method: 'POST',
    }),

  listSources: () => apiRequest('/api/admin/sources'),

  createSource: (source) =>
    apiRequest('/api/admin/sources', {
      method: 'POST',
      body: source,
    }),

  patchSource: (id, patch) =>
    apiRequest(`/api/admin/sources/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: patch,
    }),

  deleteSource: (id) =>
    apiRequest(`/api/admin/sources/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),

  getRules: () => apiRequest('/api/admin/rules'),

  saveRules: (rules) =>
    apiRequest('/api/admin/rules', {
      method: 'PUT',
      body: rules,
    }),

  getSettings: () => apiRequest('/api/admin/settings'),

  saveSettings: (settings) =>
    apiRequest('/api/admin/settings', {
      method: 'PUT',
      body: settings,
    }),

  getSecrets: () => apiRequest('/api/admin/secrets'),

  saveSecrets: (payload) =>
    apiRequest('/api/admin/secrets', {
      method: 'PUT',
      body: payload,
    }),

  rotateTokens: (payload = {}) =>
    apiRequest('/api/admin/secrets/rotate-tokens', {
      method: 'POST',
      body: payload,
    }),

  listLogs: (limit = 60) => apiRequest(`/api/admin/logs?limit=${encodeURIComponent(limit)}`),

  listBackups: (limit = 60) => apiRequest(`/api/admin/backups?limit=${encodeURIComponent(limit)}`),

  exportBackupDate: (dateKey) =>
    apiRequest(`/api/admin/backups/export?date=${encodeURIComponent(dateKey)}`),

  ackBackup: (payload) =>
    apiRequest('/api/admin/backups/ack', {
      method: 'POST',
      body: payload,
    }),

  testFeishu: (payload = {}) =>
    apiRequest('/api/admin/test-feishu', {
      method: 'POST',
      body: payload,
    }),

  listFeishuChats: (draftCreds = {}) =>
    apiRequest('/api/admin/feishu/chats', {
      method: 'POST',
      body: draftCreds,
    }),

  runNow: (payload = { forceFetch: true }) =>
    apiRequest('/api/admin/run-now', {
      method: 'POST',
      body: payload,
    }),

  pushDigestNow: (payload = {}) =>
    apiRequest('/api/admin/push-digest-now', {
      method: 'POST',
      body: payload,
    }),

  downloadFullExport: async (format = 'json') => {
    const res = await apiRequest(`/api/admin/export?format=${encodeURIComponent(format)}`, {
      rawResponse: true,
    });
    const blob = await res.blob();
    const ext = format === 'markdown' || format === 'md' ? 'md' : 'json';
    const today = new Date().toISOString().slice(0, 10);
    const filename = `global-pulse-export-${today}.${ext}`;
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    return filename;
  },
};
