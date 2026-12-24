import { initializeApp, getApps } from 'firebase/app';
import { getAuth, signOut } from 'firebase/auth';
import { getFirestore } from 'firebase/firestore';
import { clearAccessToken, configureGoogleClientId } from '../services/googleAuth.js';

export const OWNER_EMAIL_DEFAULT = 'vaskka.dev@gmail.com';

export const OperationType = Object.freeze({
  CREATE: 'create',
  UPDATE: 'update',
  DELETE: 'delete',
  LIST: 'list',
  GET: 'get',
  WRITE: 'write',
});

let cachedClient = null;
let initPromise = null;

function extractFirebaseConfig(payload) {
  if (!payload || typeof payload !== 'object') {
    throw new Error('未能获取到有效的身份验证与实时同步配置。');
  }
  const raw = payload.config && typeof payload.config === 'object' ? payload.config : payload;
  const cfg = {
    apiKey: raw.apiKey || '',
    authDomain: raw.authDomain || '',
    projectId: raw.projectId || '',
    storageBucket: raw.storageBucket || '',
    messagingSenderId: raw.messagingSenderId || '',
    appId: raw.appId || '',
    firestoreDatabaseId: raw.firestoreDatabaseId || payload.firestoreDatabaseId || '',
  };
  if (!cfg.apiKey || !cfg.projectId || !cfg.appId) {
    throw new Error('服务端尚未就绪必要的公开认证配置，请联系管理员完成部署配置。');
  }
  const ownerEmail = (payload.ownerEmail || raw.ownerEmail || OWNER_EMAIL_DEFAULT).trim();
  const googleClientId = (payload.googleClientId || raw.googleClientId || '').trim();
  return { cfg, ownerEmail, googleClientId };
}

export async function initFirebaseClient() {
  if (cachedClient) return cachedClient;
  if (initPromise) return initPromise;

  initPromise = (async () => {
    const res = await fetch('/api/firebase-config', {
      method: 'GET',
      headers: { Accept: 'application/json' },
      cache: 'no-store',
    });

    if (!res.ok) {
      let detail = '';
      try {
        const body = await res.json();
        detail = body?.error || body?.message || '';
      } catch {
        detail = await res.text().catch(() => '');
      }
      throw new Error(detail || `无法加载系统配置（HTTP ${res.status}）`);
    }

    const payload = await res.json();
    const { cfg, ownerEmail, googleClientId } = extractFirebaseConfig(payload);

    if (googleClientId) {
      configureGoogleClientId(googleClientId);
    }

    const existingApps = getApps();
    const app = existingApps.length > 0 ? existingApps[0] : initializeApp(cfg);
    const auth = getAuth(app);
    const db = cfg.firestoreDatabaseId
      ? getFirestore(app, cfg.firestoreDatabaseId)
      : getFirestore(app);

    cachedClient = {
      app,
      auth,
      db,
      config: cfg,
      ownerEmail,
      googleClientId,
    };
    return cachedClient;
  })();

  try {
    return await initPromise;
  } catch (err) {
    initPromise = null;
    throw err;
  }
}

export function getAuthInstance() {
  return cachedClient?.auth || null;
}

export function getDbInstance() {
  return cachedClient?.db || null;
}

export function getFirebaseMeta() {
  return {
    ownerEmail: cachedClient?.ownerEmail || OWNER_EMAIL_DEFAULT,
    googleClientId: cachedClient?.googleClientId || '',
    config: cachedClient?.config || null,
  };
}

export function isVerifiedOwner(user, ownerEmail = OWNER_EMAIL_DEFAULT) {
  if (!user || !user.email || user.emailVerified !== true) return false;
  return user.email.trim().toLowerCase() === ownerEmail.trim().toLowerCase();
}

export async function signOutOwner() {
  clearAccessToken();
  const auth = getAuthInstance();
  if (auth) {
    await signOut(auth);
  }
}

/**
 * Structured Firestore error reporter matching FirestoreErrorInfo contract.
 * Logs structured JSON diagnostics and throws a structured Error.
 */
export function handleFirestoreError(error, operationType, path) {
  const u = cachedClient?.auth?.currentUser || null;
  const errInfo = {
    error: error instanceof Error ? error.message : String(error),
    operationType,
    path: path || null,
    authInfo: {
      userId: u?.uid ?? null,
      email: u?.email ?? null,
      emailVerified: u?.emailVerified ?? null,
      isAnonymous: u?.isAnonymous ?? null,
      tenantId: u?.tenantId ?? null,
      providerInfo:
        u?.providerData?.map((p) => ({
          providerId: p.providerId ?? null,
          email: p.email ?? null,
        })) || [],
    },
  };
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}
