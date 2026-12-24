// Minimal least-privilege scope for lossless archive uploads into app-created Drive folders
export const SCOPES = ['https://www.googleapis.com/auth/drive.file'];

const DEFAULT_EXPIRY_S = 3599;
const EXPIRY_BUFFER_S = 300; // 5-minute safety buffer before token expiration
const AUTH_TIMEOUT_MS = 60_000; // 60-second popup timeout

let configuredClientId = '';
let initializedClientId = '';
let tokenClient = null;
let inFlightRequest = null;
let authInitialized = false;

// Strictly in-memory token cache ONLY — NEVER localStorage, sessionStorage, or IndexedDB.
let cachedAccessToken = null;
let tokenExpiryTime = null;
let pendingResolve = null;
let pendingReject = null;

export function configureGoogleClientId(clientId) {
  const trimmed = (clientId || '').trim();
  if (trimmed && trimmed !== configuredClientId) {
    configuredClientId = trimmed;
    if (initializedClientId && initializedClientId !== trimmed) {
      authInitialized = false;
      tokenClient = null;
      initializedClientId = '';
    }
  }
}

export function resolveGoogleClientId(explicitClientId = '') {
  const fromArg = (explicitClientId || '').trim();
  if (fromArg) return fromArg;
  if (configuredClientId) return configuredClientId;
  const fromVite = (import.meta.env?.VITE_GOOGLE_CLIENT_ID || '').trim();
  if (fromVite && !fromVite.startsWith('YOUR_CLIENT_ID')) return fromVite;
  return '';
}

export function setAccessToken(token, expiresInSeconds = DEFAULT_EXPIRY_S) {
  if (!token) return;
  cachedAccessToken = token;
  const ttl = Math.max(60, Number(expiresInSeconds) || DEFAULT_EXPIRY_S);
  tokenExpiryTime = Date.now() + Math.max(30, ttl - EXPIRY_BUFFER_S) * 1000;
}

export function initGoogleAuth(clientId = '') {
  const effectiveClientId = resolveGoogleClientId(clientId);
  if (typeof window === 'undefined' || !window.google?.accounts?.oauth2) {
    return false;
  }
  if (!effectiveClientId) {
    return false;
  }
  if (authInitialized && tokenClient && initializedClientId === effectiveClientId) {
    return true;
  }

  tokenClient = window.google.accounts.oauth2.initTokenClient({
    client_id: effectiveClientId,
    scope: SCOPES.join(' '),
    callback: (res) => {
      const resolve = pendingResolve;
      const reject = pendingReject;
      pendingResolve = null;
      pendingReject = null;
      if (res.error) {
        reject?.(new Error(res.error_description || res.error));
        return;
      }
      if (!res.access_token) {
        reject?.(new Error('Google 授权未返回访问令牌，请重试。'));
        return;
      }
      if (!resolve) return;
      setAccessToken(res.access_token, res.expires_in || DEFAULT_EXPIRY_S);
      resolve(res.access_token);
    },
    error_callback: (err) => {
      const reject = pendingReject;
      pendingResolve = null;
      pendingReject = null;
      const code = err?.type || 'popup_closed_or_blocked';
      if (code === 'popup_closed') {
        reject?.(new Error('Google Drive 授权弹窗已被关闭，未完成授权。'));
        return;
      }
      if (code === 'popup_failed_to_open') {
        reject?.(new Error('浏览器拦截了 Google Drive 授权弹窗，请允许弹窗后重试。'));
        return;
      }
      reject?.(new Error(err?.message || code));
    },
  });

  authInitialized = true;
  initializedClientId = effectiveClientId;
  return true;
}

export function hasValidAccessToken() {
  return Boolean(cachedAccessToken && tokenExpiryTime && Date.now() < tokenExpiryTime);
}

export function getTokenRemainingMinutes() {
  if (!hasValidAccessToken() || !tokenExpiryTime) return 0;
  return Math.max(1, Math.ceil((tokenExpiryTime - Date.now()) / 60_000));
}

export function clearAccessToken() {
  cachedAccessToken = null;
  tokenExpiryTime = null;
  const reject = pendingReject;
  pendingResolve = null;
  pendingReject = null;
  inFlightRequest = null;
  reject?.(new Error('Google Drive 授权会话已清除。'));
}

export function revokeAccessToken() {
  const token = cachedAccessToken;
  clearAccessToken();
  if (token && typeof window !== 'undefined' && window.google?.accounts?.oauth2) {
    try {
      window.google.accounts.oauth2.revoke(token, () => {});
    } catch {
      // Ignore revoke network errors after local in-memory wipe
    }
  }
}

export async function getAccessToken(options = { interactive: true }) {
  const { interactive = true, prompt, clientId = '' } = options || {};

  if (hasValidAccessToken() && cachedAccessToken) {
    return cachedAccessToken;
  }

  if (!interactive) {
    throw new Error('Not authenticated');
  }

  const effectiveClientId = resolveGoogleClientId(clientId);
  if (!effectiveClientId) {
    throw new Error(
      '尚未配置 Google Drive 客户端 ID（VITE_GOOGLE_CLIENT_ID），请在部署环境中配置后再授权。'
    );
  }

  if (!authInitialized || initializedClientId !== effectiveClientId) {
    initGoogleAuth(effectiveClientId);
  }

  if (!tokenClient) {
    throw new Error(
      'Google 授权组件尚未加载完成，请稍候刷新页面或在独立浏览器标签页中打开后重试。'
    );
  }

  if (inFlightRequest) {
    return inFlightRequest;
  }

  const client = tokenClient;
  inFlightRequest = new Promise((resolve, reject) => {
    const timeoutId = window.setTimeout(() => {
      if (!pendingReject) return;
      pendingResolve = null;
      pendingReject = null;
      inFlightRequest = null;
      reject(new Error('timeout: Google Drive 授权弹窗等待超时（60 秒），请重试。'));
    }, AUTH_TIMEOUT_MS);

    pendingResolve = (token) => {
      window.clearTimeout(timeoutId);
      inFlightRequest = null;
      resolve(token);
    };

    pendingReject = (err) => {
      window.clearTimeout(timeoutId);
      inFlightRequest = null;
      reject(err);
    };

    try {
      client.requestAccessToken(prompt !== undefined ? { prompt } : {});
    } catch (err) {
      window.clearTimeout(timeoutId);
      pendingResolve = null;
      pendingReject = null;
      inFlightRequest = null;
      reject(err instanceof Error ? err : new Error(String(err)));
    }
  });

  return inFlightRequest;
}

export async function fetchWorkspaceApi(url, init = {}, options = { interactive: true }) {
  const token = await getAccessToken({ interactive: options?.interactive ?? true });
  const headers = new Headers(init.headers || {});
  headers.set('Authorization', `Bearer ${token}`);
  if (init.body && !headers.has('Content-Type') && !(init.body instanceof Blob)) {
    headers.set('Content-Type', 'application/json');
  }

  const res = await fetch(url, { ...init, headers });
  if (res.status === 401) {
    clearAccessToken();
    throw new Error('401 Unauthorized: Google Drive 授权已过期，请点击按钮重新授权。');
  }

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Google Drive 接口返回异常（${res.status}）：${errText || res.statusText}`);
  }

  if (res.status === 204) return undefined;
  return res.json();
}
