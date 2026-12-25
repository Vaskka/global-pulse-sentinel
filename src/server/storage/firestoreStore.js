import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getApp, getApps, initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore } from 'firebase-admin/firestore';
import {
  DEFAULT_APP_SETTINGS,
  DEFAULT_FILTER_RULES,
  DEFAULT_SOURCES,
} from '../sources/defaultSources.js';
import { getZonedParts } from '../utils/time.js';

export const COLLECTIONS = {
  RAW_BATCHES: 'raw_batches',
  PENDING_CLUSTERS: 'pending_clusters',
  EVENTS: 'events',
  DIGESTS: 'digests',
  COLD_BACKUPS: 'cold_backups',
  SOURCES: 'sources',
  FILTER_RULES: 'filter_rules',
  APP_SETTINGS: 'app_settings',
  RUN_LOGS: 'run_logs',
  SYSTEM_STATE: 'system_state',
  SERVER_SECRETS: 'server_secrets',
};

function clone(value) {
  if (value === undefined) return undefined;
  return structuredClone(value);
}

function stripUndefined(value) {
  if (Array.isArray(value)) {
    return value.map((item) => stripUndefined(item)).filter((item) => item !== undefined);
  }
  if (value && typeof value === 'object' && !(value instanceof Date)) {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (v !== undefined) {
        out[k] = stripUndefined(v);
      }
    }
    return out;
  }
  return value;
}

function chunkArray(items, size = 400) {
  const chunks = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

function toMs(value) {
  if (!value) return 0;
  if (typeof value === 'number') return value;
  if (value instanceof Date) return value.getTime();
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? 0 : parsed;
}

const RAW_BATCH_CHUNK_SIZE = 80;

function buildRawBatchDocs(batch = {}) {
  const nowIso = new Date().toISOString();
  const baseId =
    batch.id || batch.batchId || `raw_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
  const items = Array.isArray(batch.items) ? batch.items : [];
  const createdAt = batch.createdAt || nowIso;
  const dateKey = batch.dateKey || getZonedParts(new Date(createdAt)).dateKey;
  const coldArchived = Boolean(batch.coldArchived ?? false);

  if (items.length <= RAW_BATCH_CHUNK_SIZE) {
    const passedCount =
      batch.passedCount ?? items.filter((it) => it?.filterPassed !== false).length;
    const filteredCount = batch.filteredCount ?? items.length - passedCount;
    return [
      stripUndefined({
        ...batch,
        id: baseId,
        batchId: baseId,
        dateKey,
        items,
        itemCount: batch.itemCount ?? items.length,
        passedCount,
        filteredCount,
        coldArchived,
        createdAt,
      }),
    ];
  }

  const chunks = chunkArray(items, RAW_BATCH_CHUNK_SIZE);
  return chunks.map((chunkItems, idx) => {
    const partId = `${baseId}_p${idx + 1}`;
    const passedCount = chunkItems.filter((it) => it?.filterPassed !== false).length;
    const filteredCount = chunkItems.length - passedCount;
    return stripUndefined({
      ...batch,
      id: partId,
      batchId: partId,
      parentBatchId: baseId,
      partIndex: idx + 1,
      partCount: chunks.length,
      dateKey,
      items: chunkItems,
      itemCount: chunkItems.length,
      passedCount,
      filteredCount,
      coldArchived,
      createdAt,
    });
  });
}

function sortRawBatches(batches) {
  return [...batches].sort((a, b) => {
    const timeDiff = toMs(a.createdAt) - toMs(b.createdAt);
    if (timeDiff !== 0) return timeDiff;
    const partDiff = Number(a.partIndex || 0) - Number(b.partIndex || 0);
    if (partDiff !== 0) return partDiff;
    return String(a.id || '').localeCompare(String(b.id || ''));
  });
}

const CONSUMED_CLUSTER_STATUSES = ['curated', 'discarded_by_agy', 'fallback_promoted'];
const CONSUMED_CLUSTER_STATUS_SET = new Set(CONSUMED_CLUSTER_STATUSES);

const RAW_BATCH_METADATA_FIELDS = [
  'batchId',
  'dateKey',
  'itemCount',
  'passedCount',
  'filteredCount',
  'coldArchived',
  'archivedAt',
  'createdAt',
  'partIndex',
  'partCount',
  'parentBatchId',
];

const EVENT_METADATA_FIELDS = [
  'dateKey',
  'createdAt',
  'publishedAt',
  'updatedAt',
  'coldArchived',
  'archivedAt',
  'starred',
  'isBreaking',
  'importanceScore',
  'algoScore',
];

function projectRawBatchMetadata(doc) {
  const out = { id: doc.id };
  for (const field of RAW_BATCH_METADATA_FIELDS) {
    if (doc[field] !== undefined) out[field] = doc[field];
  }
  if (out.itemCount === undefined && Array.isArray(doc.items)) {
    out.itemCount = doc.items.length;
  }
  return out;
}

function projectEventMetadata(doc) {
  const out = { id: doc.id };
  for (const field of EVENT_METADATA_FIELDS) {
    if (doc[field] !== undefined) out[field] = doc[field];
  }
  return out;
}

function createDefaultAgyHealth() {
  return {
    id: 'agy_worker_health',
    status: 'healthy',
    lastTickAt: null,
    lastHeartbeatAt: null,
    lastSuccessAt: null,
    lastErrorAt: null,
    lastErrorMessage: null,
    resetHint: null,
    model: null,
    alertSentForWindow: false,
    alertSentAt: null,
    pendingOverview: null,
    activeBatches: [],
    completedBatchIds: [],
    lastPurgeDateKey: null,
    updatedAt: null,
  };
}

function createDefaultDedupIndex() {
  return {
    id: 'dedup_index',
    urls: {},
    titleHashes: {},
    updatedAt: null,
  };
}

function createInitialSettings(overrides = {}) {
  const nowIso = new Date().toISOString();
  return {
    id: 'default',
    ...DEFAULT_APP_SETTINGS,
    driveFolderId:
      process.env.DEFAULT_DRIVE_FOLDER_ID || DEFAULT_APP_SETTINGS.driveFolderId || '',
    driveFolderUrl:
      process.env.DEFAULT_DRIVE_FOLDER_URL || DEFAULT_APP_SETTINGS.driveFolderUrl || '',
    ...overrides,
    updatedAt: nowIso,
  };
}

const VALID_FEISHU_RECEIVE_ID_TYPES = new Set([
  'chat_id',
  'open_id',
  'user_id',
  'union_id',
  'email',
]);

function normalizeSecretsRecord(raw = {}) {
  const feishuAppId = String(raw.feishuAppId ?? '').trim();
  const feishuAppSecret = String(raw.feishuAppSecret ?? '').trim();
  const feishuReceiveId = String(raw.feishuReceiveId ?? '').trim();
  const feishuReceiveIdType = VALID_FEISHU_RECEIVE_ID_TYPES.has(raw.feishuReceiveIdType)
    ? raw.feishuReceiveIdType
    : 'chat_id';
  const feishuDomain = raw.feishuDomain === 'lark' ? 'lark' : 'feishu';
  const feishuWebhookUrl = String(raw.feishuWebhookUrl ?? '').trim();
  const feishuSigningSecret = String(raw.feishuSigningSecret ?? raw.feishuSecret ?? '').trim();
  const explicitMode =
    raw.feishuMode === 'sdk' || raw.feishuMode === 'webhook' ? raw.feishuMode : null;
  const feishuMode = explicitMode || (!feishuAppId && feishuWebhookUrl ? 'webhook' : 'sdk');

  return stripUndefined({
    ...raw,
    id: 'default',
    feishuMode,
    feishuDomain,
    feishuAppId,
    feishuAppSecret,
    feishuReceiveIdType,
    feishuReceiveId,
    feishuWebhookUrl,
    feishuSecret: feishuSigningSecret,
    feishuSigningSecret,
    googleClientId: String(raw.googleClientId ?? '').trim(),
  });
}

export function buildFeishuDeliveryConfig(secrets = {}) {
  const normalized = normalizeSecretsRecord(secrets || {});
  return {
    mode: normalized.feishuMode,
    domain: normalized.feishuDomain,
    appId: normalized.feishuAppId,
    appSecret: normalized.feishuAppSecret,
    receiveId: normalized.feishuReceiveId,
    receiveIdType: normalized.feishuReceiveIdType,
    webhookUrl: normalized.feishuWebhookUrl,
    secret: normalized.feishuSigningSecret || normalized.feishuSecret || '',
  };
}

function createInitialSecrets(overrides = {}) {
  const nowIso = new Date().toISOString();
  const feishuSecret =
    overrides.feishuSecret ??
    overrides.feishuSigningSecret ??
    process.env.FEISHU_SECRET ??
    process.env.FEISHU_SIGNING_SECRET ??
    '';
  const feishuWebhookUrl = overrides.feishuWebhookUrl ?? process.env.FEISHU_WEBHOOK_URL ?? '';
  const feishuAppId = overrides.feishuAppId ?? process.env.FEISHU_APP_ID ?? '';
  const feishuAppSecret = overrides.feishuAppSecret ?? process.env.FEISHU_APP_SECRET ?? '';
  const feishuReceiveId = overrides.feishuReceiveId ?? process.env.FEISHU_RECEIVE_ID ?? '';
  const feishuReceiveIdType =
    overrides.feishuReceiveIdType ?? process.env.FEISHU_RECEIVE_ID_TYPE ?? 'chat_id';
  const feishuDomain = overrides.feishuDomain ?? process.env.FEISHU_DOMAIN ?? 'feishu';
  const envMode = process.env.FEISHU_MODE;
  const explicitMode =
    overrides.feishuMode === 'sdk' || overrides.feishuMode === 'webhook'
      ? overrides.feishuMode
      : envMode === 'sdk' || envMode === 'webhook'
        ? envMode
        : null;
  const feishuMode = explicitMode || (!feishuAppId && feishuWebhookUrl ? 'webhook' : 'sdk');

  return normalizeSecretsRecord({
    id: 'default',
    cronSecret: overrides.cronSecret || crypto.randomBytes(24).toString('hex'),
    workerSecret: overrides.workerSecret || crypto.randomBytes(24).toString('hex'),
    feishuMode,
    feishuDomain,
    feishuAppId,
    feishuAppSecret,
    feishuReceiveIdType,
    feishuReceiveId,
    feishuWebhookUrl,
    feishuSecret,
    feishuSigningSecret: feishuSecret,
    googleClientId:
      overrides.googleClientId ??
      process.env.GOOGLE_CLIENT_ID ??
      process.env.VITE_GOOGLE_CLIENT_ID ??
      '',
    updatedAt: nowIso,
  });
}

function normalizeSecretsPatch(existing, patch = {}) {
  const next = { ...existing, ...patch, id: 'default', updatedAt: new Date().toISOString() };
  if (patch.feishuSecret !== undefined && patch.feishuSigningSecret === undefined) {
    next.feishuSigningSecret = patch.feishuSecret;
  } else if (patch.feishuSigningSecret !== undefined && patch.feishuSecret === undefined) {
    next.feishuSecret = patch.feishuSigningSecret;
  }
  if (patch.feishuMode === undefined) {
    if (patch.feishuAppId) {
      next.feishuMode = 'sdk';
    } else if (patch.feishuWebhookUrl && !next.feishuAppId) {
      next.feishuMode = 'webhook';
    }
  }
  return normalizeSecretsRecord(next);
}

function mergeSourcesList(existingSources = [], incomingSources = []) {
  const seen = new Map();
  for (const s of [...existingSources, ...incomingSources]) {
    if (!s || typeof s !== 'object') continue;
    const key = s.canonicalUrl || s.url || `${s.sourceId || ''}:${s.title || ''}`;
    if (!key) continue;
    if (!seen.has(key)) {
      seen.set(key, s);
    }
  }
  return Array.from(seen.values());
}

function normalizeEventForUpsert(incoming, existing, nowIso, timeZone = 'Asia/Shanghai') {
  const id = incoming.id || existing?.id || `evt_${crypto.randomBytes(8).toString('hex')}`;
  const createdAt = existing?.createdAt || incoming.createdAt || nowIso;
  const publishedAt = incoming.publishedAt || existing?.publishedAt || createdAt;
  const dateKey =
    incoming.dateKey ||
    existing?.dateKey ||
    getZonedParts(new Date(publishedAt || createdAt), timeZone).dateKey;

  const importanceScore = Number(
    incoming.importanceScore ?? existing?.importanceScore ?? incoming.algoScore ?? 5
  );
  const algoScore = Number(incoming.algoScore ?? existing?.algoScore ?? importanceScore);

  const sources = mergeSourcesList(existing?.sources || [], incoming.sources || []);
  const clusterIds = Array.from(
    new Set([...(existing?.clusterIds || []), ...(incoming.clusterIds || [])].filter(Boolean))
  );
  const tags = Array.from(
    new Set([...(incoming.tags || existing?.tags || [])].filter(Boolean))
  );

  const breakingPushed =
    incoming.breakingPushed !== undefined
      ? Boolean(incoming.breakingPushed)
      : Boolean(existing?.breakingPushed ?? false);

  const deferredToMorning =
    incoming.deferredToMorning !== undefined
      ? Boolean(incoming.deferredToMorning)
      : Boolean(existing?.deferredToMorning ?? false);

  const coldArchived =
    incoming.coldArchived !== undefined
      ? Boolean(incoming.coldArchived)
      : Boolean(existing?.coldArchived ?? false);

  const starred =
    incoming.starred !== undefined
      ? Boolean(incoming.starred)
      : Boolean(existing?.starred ?? false);

  const isBreaking =
    incoming.isBreaking !== undefined
      ? Boolean(incoming.isBreaking)
      : Boolean(existing?.isBreaking ?? importanceScore >= 8.5);

  return stripUndefined({
    ...(existing || {}),
    ...incoming,
    id,
    domain: incoming.domain || existing?.domain || 'tech_ai',
    titleZh: incoming.titleZh || existing?.titleZh || incoming.algoTitle || existing?.algoTitle || '',
    algoTitle: incoming.algoTitle || existing?.algoTitle || incoming.titleZh || '',
    summaryZh:
      incoming.summaryZh || existing?.summaryZh || incoming.algoSummary || existing?.algoSummary || '',
    algoSummary: incoming.algoSummary || existing?.algoSummary || incoming.summaryZh || '',
    importanceScore: Number.isFinite(importanceScore) ? Number(importanceScore.toFixed(2)) : 5,
    algoScore: Number.isFinite(algoScore) ? Number(algoScore.toFixed(2)) : 5,
    curatedBy: incoming.curatedBy || existing?.curatedBy || 'algo_fallback',
    isBreaking,
    breakingPushed,
    deferredToMorning,
    starred,
    coldArchived,
    sources,
    sourceCount: sources.length,
    clusterIds,
    tags,
    dateKey,
    publishedAt,
    createdAt,
    updatedAt: nowIso,
  });
}

function sortPendingClusters(clusters) {
  return [...clusters].sort((a, b) => {
    const fastDiff = Number(Boolean(b.fastTrackBreaking)) - Number(Boolean(a.fastTrackBreaking));
    if (fastDiff !== 0) return fastDiff;
    const scoreDiff = Number(b.algoScore ?? 0) - Number(a.algoScore ?? 0);
    if (scoreDiff !== 0) return scoreDiff;
    return toMs(a.createdAt) - toMs(b.createdAt);
  });
}

function resolveStoreEventDateKey(ev, timeZone = 'Asia/Shanghai') {
  const rawDateKey =
    typeof ev?.dateKey === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(ev.dateKey.trim())
      ? ev.dateKey.trim()
      : '';
  const pubMs = toMs(ev?.publishedAt);
  const pubKey = pubMs > 0 ? getZonedParts(new Date(pubMs), timeZone).dateKey : '';
  if (pubKey && (!rawDateKey || pubKey === rawDateKey || ev?.publishedAt !== ev?.createdAt)) {
    return pubKey;
  }
  if (rawDateKey) return rawDateKey;
  const createdMs = toMs(ev?.createdAt);
  if (createdMs > 0) {
    return getZonedParts(new Date(createdMs), timeZone).dateKey;
  }
  return '0000-00-00';
}

function compareDigestsChronologicallyDesc(a, b, timeZone = 'Asia/Shanghai') {
  const resolveDate = (d) => {
    if (typeof d?.dateKey === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d.dateKey.trim())) {
      return d.dateKey.trim();
    }
    const m = String(d?.periodKey || d?.id || '')
      .trim()
      .match(/^(\d{4}-\d{2}-\d{2})/);
    if (m?.[1]) return m[1];
    const ms = toMs(d?.createdAt);
    return ms > 0 ? getZonedParts(new Date(ms), timeZone).dateKey : '0000-00-00';
  };
  const resolveSlotRank = (d) => {
    const slot = String(d?.slot || '').trim().toLowerCase();
    if (slot === 'evening') return 2;
    if (slot === 'morning') return 1;
    const m = String(d?.periodKey || d?.id || '')
      .trim()
      .match(/-(morning|evening)$/i);
    if (m?.[1]?.toLowerCase() === 'evening') return 2;
    if (m?.[1]?.toLowerCase() === 'morning') return 1;
    return 0;
  };

  const dateA = resolveDate(a);
  const dateB = resolveDate(b);
  if (dateA !== dateB) return dateB.localeCompare(dateA);

  const slotDiff = resolveSlotRank(b) - resolveSlotRank(a);
  if (slotDiff !== 0) return slotDiff;

  return toMs(b?.createdAt) - toMs(a?.createdAt);
}

function filterAndSortEvents(events, filters = {}) {
  let list = [...events];

  if (filters.domain && filters.domain !== 'all') {
    list = list.filter((e) => e.domain === filters.domain);
  }
  if (filters.minScore !== undefined && filters.minScore !== null && filters.minScore !== '') {
    const minScore = Number(filters.minScore);
    if (Number.isFinite(minScore)) {
      list = list.filter((e) => Number(e.importanceScore ?? e.algoScore ?? 0) >= minScore);
    }
  }
  if (filters.breakingOnly === true || filters.breakingOnly === 'true' || filters.isBreaking === true || filters.isBreaking === 'true') {
    const threshold = Number(filters.breakingThreshold ?? 8.5);
    list = list.filter(
      (e) => Boolean(e.isBreaking) || Number(e.importanceScore ?? e.algoScore ?? 0) >= threshold
    );
  }
  if (filters.starredOnly === true || filters.starredOnly === 'true' || filters.starred === true || filters.starred === 'true') {
    list = list.filter((e) => Boolean(e.starred));
  }
  if (filters.curatedBy && filters.curatedBy !== 'all') {
    list = list.filter((e) => e.curatedBy === filters.curatedBy);
  }
  if (filters.dateKey) {
    list = list.filter((e) => e.dateKey === filters.dateKey);
  }
  if (filters.since) {
    const sinceMs = toMs(filters.since);
    if (sinceMs > 0) {
      list = list.filter((e) => {
        const eventMs = Math.max(toMs(e.createdAt), toMs(e.publishedAt));
        return eventMs >= sinceMs;
      });
    }
  }
  if (filters.until) {
    const untilMs = toMs(filters.until);
    if (untilMs > 0) {
      list = list.filter((e) => {
        const eventMs = Math.min(
          toMs(e.publishedAt) || Number.MAX_SAFE_INTEGER,
          toMs(e.createdAt) || Number.MAX_SAFE_INTEGER
        );
        return eventMs <= untilMs;
      });
    }
  }
  const query = String(filters.q ?? filters.search ?? '').trim().toLowerCase();
  if (query) {
    list = list.filter((e) => {
      const haystack = [
        e.titleZh,
        e.algoTitle,
        e.summaryZh,
        e.algoSummary,
        ...(Array.isArray(e.tags) ? e.tags : []),
        ...(Array.isArray(e.sources)
          ? e.sources.flatMap((s) => [s?.title, s?.sourceName, s?.url])
          : []),
      ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      return haystack.includes(query);
    });
  }

  if (filters.sort === 'score') {
    list.sort((a, b) => {
      const scoreDiff =
        Number(b.importanceScore ?? b.algoScore ?? 0) -
        Number(a.importanceScore ?? a.algoScore ?? 0);
      if (scoreDiff !== 0) return scoreDiff;
      return toMs(b.createdAt) - toMs(a.createdAt);
    });
  } else if (filters.sort === 'timeline' || filters.sort === 'time' || filters.sort === 'publishedAt') {
    list.sort((a, b) => {
      const timeA = toMs(a.publishedAt) || toMs(a.createdAt);
      const timeB = toMs(b.publishedAt) || toMs(b.createdAt);
      if (timeB !== timeA) return timeB - timeA;
      return (
        Number(b.importanceScore ?? b.algoScore ?? 0) -
        Number(a.importanceScore ?? a.algoScore ?? 0)
      );
    });
  } else if (filters.sort === 'createdAt') {
    list.sort((a, b) => {
      const timeDiff = toMs(b.createdAt) - toMs(a.createdAt);
      if (timeDiff !== 0) return timeDiff;
      return (
        Number(b.importanceScore ?? b.algoScore ?? 0) -
        Number(a.importanceScore ?? a.algoScore ?? 0)
      );
    });
  } else {
    // Default editorial order: Date (Asia/Shanghai YYYY-MM-DD) desc -> Score desc -> Timestamp desc
    list.sort((a, b) => {
      const dateA = resolveStoreEventDateKey(a);
      const dateB = resolveStoreEventDateKey(b);
      if (dateA !== dateB) return dateB.localeCompare(dateA);

      const scoreDiff =
        Number(b.importanceScore ?? b.algoScore ?? 0) -
        Number(a.importanceScore ?? a.algoScore ?? 0);
      if (scoreDiff !== 0) return scoreDiff;

      const timeA = toMs(a.publishedAt) || toMs(a.createdAt);
      const timeB = toMs(b.publishedAt) || toMs(b.createdAt);
      if (timeB !== timeA) return timeB - timeA;

      return String(a.id || '').localeCompare(String(b.id || ''));
    });
  }

  const offset = Math.max(0, Number(filters.offset || 0));
  if (filters.limit === 0 || filters.limit === null) {
    return list.slice(offset);
  }
  const limit = Math.min(1000, Math.max(1, Number(filters.limit || 100)));
  return list.slice(offset, offset + limit);
}

function normalizeSourceHealthUpdates(updates) {
  if (!updates) return [];
  if (Array.isArray(updates)) {
    return updates
      .map((u) => {
        if (!u || typeof u !== 'object') return null;
        const id = u.id || u.sourceId;
        if (!id) return null;
        return { ...u, id };
      })
      .filter(Boolean);
  }
  if (typeof updates === 'object') {
    return Object.entries(updates).map(([id, patch]) => ({ ...(patch || {}), id }));
  }
  return [];
}

export function readFirebaseAppletConfig(
  configPath = path.resolve(process.cwd(), 'firebase-applet-config.json')
) {
  try {
    if (!fs.existsSync(configPath)) return null;
    const raw = fs.readFileSync(configPath, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    return parsed;
  } catch {
    return null;
  }
}

export function initFirebaseAdmin({ configPath } = {}) {
  const config = readFirebaseAppletConfig(configPath);
  const projectId =
    config?.projectId ||
    process.env.GOOGLE_CLOUD_PROJECT ||
    process.env.GCLOUD_PROJECT ||
    undefined;
  const databaseId =
    config?.firestoreDatabaseId || process.env.FIRESTORE_DATABASE_ID || '(default)';

  const adminApp = getApps().length
    ? getApp()
    : initializeApp(projectId ? { projectId } : undefined);

  const db =
    databaseId && databaseId !== '(default)'
      ? getFirestore(adminApp, databaseId)
      : getFirestore(adminApp);

  try {
    db.settings({ ignoreUndefinedProperties: true });
  } catch {
    // Firestore settings can only be invoked once per instance.
  }

  const auth = getAuth(adminApp);
  return { adminApp, db, auth, projectId: projectId || null, databaseId, config };
}

export function createMemoryStore(options = {}) {
  const collections = {
    [COLLECTIONS.RAW_BATCHES]: new Map(),
    [COLLECTIONS.PENDING_CLUSTERS]: new Map(),
    [COLLECTIONS.EVENTS]: new Map(),
    [COLLECTIONS.DIGESTS]: new Map(),
    [COLLECTIONS.COLD_BACKUPS]: new Map(),
    [COLLECTIONS.SOURCES]: new Map(),
    [COLLECTIONS.FILTER_RULES]: new Map(),
    [COLLECTIONS.APP_SETTINGS]: new Map(),
    [COLLECTIONS.RUN_LOGS]: new Map(),
    [COLLECTIONS.SYSTEM_STATE]: new Map(),
    [COLLECTIONS.SERVER_SECRETS]: new Map(),
  };

  let seeded = false;

  async function ensureSeeded() {
    if (seeded) return;
    seeded = true;
    const nowIso = new Date().toISOString();

    if (collections[COLLECTIONS.SOURCES].size === 0) {
      const initialSources = options.initialSources ?? DEFAULT_SOURCES;
      for (const src of initialSources) {
        collections[COLLECTIONS.SOURCES].set(src.id, clone({
          consecutiveFailures: 0,
          backoffUntil: null,
          lastFetchedAt: null,
          etag: null,
          lastModified: null,
          lastError: null,
          ...src,
        }));
      }
    }

    if (!collections[COLLECTIONS.FILTER_RULES].has('default')) {
      collections[COLLECTIONS.FILTER_RULES].set(
        'default',
        clone({
          id: 'default',
          ...DEFAULT_FILTER_RULES,
          ...(options.initialFilterRules || {}),
          updatedAt: nowIso,
        })
      );
    }

    if (!collections[COLLECTIONS.APP_SETTINGS].has('default')) {
      collections[COLLECTIONS.APP_SETTINGS].set(
        'default',
        clone(createInitialSettings(options.initialSettings || {}))
      );
    }

    if (!collections[COLLECTIONS.SERVER_SECRETS].has('default')) {
      collections[COLLECTIONS.SERVER_SECRETS].set(
        'default',
        clone(createInitialSecrets(options.initialSecrets || {}))
      );
    }

    if (!collections[COLLECTIONS.SYSTEM_STATE].has('agy_worker_health')) {
      collections[COLLECTIONS.SYSTEM_STATE].set(
        'agy_worker_health',
        clone({ ...createDefaultAgyHealth(), updatedAt: nowIso })
      );
    }
  }

  return {
    kind: 'memory',
    ensureSeeded,

    async acquireLock(lockId, ttlMs = 240000, now = new Date()) {
      const nowMs = toMs(now) || Date.now();
      const existing = collections[COLLECTIONS.SYSTEM_STATE].get(lockId);
      if (existing && (existing.expiresAtMs || toMs(existing.expiresAt)) > nowMs) {
        return { acquired: false, token: null, holderExpiresAt: existing.expiresAt };
      }
      const token = crypto.randomUUID();
      const expiresAtMs = nowMs + ttlMs;
      const doc = {
        id: lockId,
        token,
        acquiredAt: new Date(nowMs).toISOString(),
        expiresAt: new Date(expiresAtMs).toISOString(),
        expiresAtMs,
      };
      collections[COLLECTIONS.SYSTEM_STATE].set(lockId, doc);
      return { acquired: true, token, expiresAt: doc.expiresAt };
    },

    async releaseLock(lockId, token) {
      if (!token) return false;
      const existing = collections[COLLECTIONS.SYSTEM_STATE].get(lockId);
      if (!existing || existing.token !== token) return false;
      collections[COLLECTIONS.SYSTEM_STATE].delete(lockId);
      return true;
    },

    async getDedupIndex() {
      const doc = collections[COLLECTIONS.SYSTEM_STATE].get('dedup_index');
      return clone(doc || createDefaultDedupIndex());
    },

    async saveDedupIndex(index) {
      const doc = {
        id: 'dedup_index',
        urls: index?.urls || {},
        titleHashes: index?.titleHashes || {},
        updatedAt: new Date().toISOString(),
      };
      collections[COLLECTIONS.SYSTEM_STATE].set('dedup_index', clone(doc));
      return clone(doc);
    },

    async getSources() {
      await ensureSeeded();
      return Array.from(collections[COLLECTIONS.SOURCES].values()).map(clone);
    },

    async upsertSource(source) {
      await ensureSeeded();
      const nowIso = new Date().toISOString();
      const id =
        source.id ||
        `src_${String(source.name || 'custom')
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '_')
          .slice(0, 24)}_${crypto.randomBytes(3).toString('hex')}`;
      const existing = collections[COLLECTIONS.SOURCES].get(id) || {};
      const merged = stripUndefined({
        consecutiveFailures: 0,
        backoffUntil: null,
        lastFetchedAt: null,
        etag: null,
        lastModified: null,
        lastError: null,
        enabled: true,
        intervalMinutes: 15,
        authorityWeight: 0.75,
        language: 'en',
        type: 'rss',
        ...existing,
        ...source,
        id,
        updatedAt: nowIso,
      });
      collections[COLLECTIONS.SOURCES].set(id, clone(merged));
      return clone(merged);
    },

    async updateSourcesHealth(updates) {
      await ensureSeeded();
      const normalized = normalizeSourceHealthUpdates(updates);
      const nowIso = new Date().toISOString();
      for (const patch of normalized) {
        const existing = collections[COLLECTIONS.SOURCES].get(patch.id);
        if (!existing) continue;
        const { sourceId: _ignored, ...rest } = patch;
        collections[COLLECTIONS.SOURCES].set(
          patch.id,
          clone(stripUndefined({ ...existing, ...rest, id: patch.id, updatedAt: nowIso }))
        );
      }
      return normalized.length;
    },

    async deleteSource(id) {
      await ensureSeeded();
      const deleted = collections[COLLECTIONS.SOURCES].delete(id);
      return { deleted, id };
    },

    async getFilterRules() {
      await ensureSeeded();
      return clone(
        collections[COLLECTIONS.FILTER_RULES].get('default') || {
          id: 'default',
          ...DEFAULT_FILTER_RULES,
        }
      );
    },

    async saveFilterRules(rules) {
      await ensureSeeded();
      const existing = collections[COLLECTIONS.FILTER_RULES].get('default') || {
        id: 'default',
        ...DEFAULT_FILTER_RULES,
      };
      const merged = stripUndefined({
        ...existing,
        ...rules,
        id: 'default',
        updatedAt: new Date().toISOString(),
      });
      collections[COLLECTIONS.FILTER_RULES].set('default', clone(merged));
      return clone(merged);
    },

    async getSettings() {
      await ensureSeeded();
      return clone(
        collections[COLLECTIONS.APP_SETTINGS].get('default') || {
          id: 'default',
          ...DEFAULT_APP_SETTINGS,
        }
      );
    },

    async saveSettings(patch) {
      await ensureSeeded();
      const existing = collections[COLLECTIONS.APP_SETTINGS].get('default') || {
        id: 'default',
        ...DEFAULT_APP_SETTINGS,
      };
      const merged = stripUndefined({
        ...existing,
        ...patch,
        id: 'default',
        updatedAt: new Date().toISOString(),
      });
      collections[COLLECTIONS.APP_SETTINGS].set('default', clone(merged));
      return clone(merged);
    },

    async getSecrets() {
      await ensureSeeded();
      return clone(
        normalizeSecretsRecord(
          collections[COLLECTIONS.SERVER_SECRETS].get('default') || createInitialSecrets()
        )
      );
    },

    async saveSecrets(patch) {
      await ensureSeeded();
      const existing =
        collections[COLLECTIONS.SERVER_SECRETS].get('default') || createInitialSecrets();
      const merged = normalizeSecretsPatch(existing, patch);
      collections[COLLECTIONS.SERVER_SECRETS].set('default', clone(merged));
      return clone(merged);
    },

    async getAgyHealth() {
      await ensureSeeded();
      return clone(
        collections[COLLECTIONS.SYSTEM_STATE].get('agy_worker_health') || createDefaultAgyHealth()
      );
    },

    async saveAgyHealth(state) {
      await ensureSeeded();
      const existing =
        collections[COLLECTIONS.SYSTEM_STATE].get('agy_worker_health') || createDefaultAgyHealth();
      const merged = stripUndefined({
        ...existing,
        ...state,
        id: 'agy_worker_health',
        updatedAt: new Date().toISOString(),
      });
      collections[COLLECTIONS.SYSTEM_STATE].set('agy_worker_health', clone(merged));
      return clone(merged);
    },

    async saveRawBatch(batch) {
      const docs = buildRawBatchDocs(batch);
      for (const doc of docs) {
        collections[COLLECTIONS.RAW_BATCHES].set(doc.id, clone(doc));
      }
      if (docs.length === 1) {
        return clone(docs[0]);
      }
      return clone({
        ...docs[0],
        partIds: docs.map((d) => d.id),
        partsCount: docs.length,
      });
    },

    async getRawBatchesByDate(dateKey, { metadataOnly = false } = {}) {
      const list = sortRawBatches(
        Array.from(collections[COLLECTIONS.RAW_BATCHES].values()).filter(
          (b) => b.dateKey === dateKey
        )
      );
      return list.map((b) => clone(metadataOnly ? projectRawBatchMetadata(b) : b));
    },

    async getAllRawBatches({ metadataOnly = false } = {}) {
      const list = sortRawBatches(Array.from(collections[COLLECTIONS.RAW_BATCHES].values()));
      return list.map((b) => clone(metadataOnly ? projectRawBatchMetadata(b) : b));
    },

    async markRawBatchesArchived(ids, meta = {}) {
      const nowIso = meta.archivedAt || new Date().toISOString();
      let count = 0;
      for (const id of ids || []) {
        const existing = collections[COLLECTIONS.RAW_BATCHES].get(id);
        if (!existing) continue;
        collections[COLLECTIONS.RAW_BATCHES].set(id, {
          ...existing,
          coldArchived: true,
          archivedAt: nowIso,
        });
        count += 1;
      }
      return count;
    },

    async deleteRawBatches(ids) {
      let count = 0;
      for (const id of ids || []) {
        if (collections[COLLECTIONS.RAW_BATCHES].delete(id)) count += 1;
      }
      return count;
    },

    async savePendingClusters(clusters) {
      const nowIso = new Date().toISOString();
      const saved = [];
      for (const cluster of clusters || []) {
        const id = cluster.id || cluster.clusterId || `clu_${crypto.randomBytes(6).toString('hex')}`;
        const doc = stripUndefined({
          ...cluster,
          id,
          clusterId: id,
          status: cluster.status || 'pending',
          createdAt: cluster.createdAt || nowIso,
          updatedAt: nowIso,
        });
        collections[COLLECTIONS.PENDING_CLUSTERS].set(id, clone(doc));
        saved.push(clone(doc));
      }
      return saved;
    },

    async getPendingClusters({ status = 'pending', limit = 100 } = {}) {
      let list = Array.from(collections[COLLECTIONS.PENDING_CLUSTERS].values());
      if (Array.isArray(status)) {
        const allowed = new Set(status);
        list = list.filter((c) => allowed.has(c.status));
      } else if (status && status !== 'all') {
        list = list.filter((c) => c.status === status);
      }
      list = sortPendingClusters(list);
      if (limit && limit > 0) {
        list = list.slice(0, limit);
      }
      return list.map(clone);
    },

    async getPendingClustersByIds(ids) {
      const uniqueIds = Array.from(new Set((ids || []).filter(Boolean)));
      const found = [];
      for (const id of uniqueIds) {
        const doc = collections[COLLECTIONS.PENDING_CLUSTERS].get(id);
        if (doc) found.push(clone(doc));
      }
      return found;
    },

    async getConsumedPendingClustersOlderThan(cutoffIso, limit = 400) {
      const cutoffMs = toMs(cutoffIso);
      const max = Math.max(1, Number(limit || 400));
      const ids = [];
      for (const doc of collections[COLLECTIONS.PENDING_CLUSTERS].values()) {
        if (!CONSUMED_CLUSTER_STATUS_SET.has(doc.status)) continue;
        const tsMs = toMs(doc.updatedAt || doc.createdAt);
        if (tsMs > 0 && tsMs < cutoffMs) {
          ids.push(doc.id);
          if (ids.length >= max) break;
        }
      }
      return ids;
    },

    async updatePendingClusters(ids, patch) {
      const nowIso = new Date().toISOString();
      let count = 0;
      for (const id of ids || []) {
        const existing = collections[COLLECTIONS.PENDING_CLUSTERS].get(id);
        if (!existing) continue;
        collections[COLLECTIONS.PENDING_CLUSTERS].set(
          id,
          clone(stripUndefined({ ...existing, ...patch, id, updatedAt: nowIso }))
        );
        count += 1;
      }
      return count;
    },

    async deletePendingClusters(ids) {
      let count = 0;
      for (const id of ids || []) {
        if (collections[COLLECTIONS.PENDING_CLUSTERS].delete(id)) count += 1;
      }
      return count;
    },

    async upsertEvents(events) {
      const settings = await this.getSettings();
      const nowIso = new Date().toISOString();
      const saved = [];
      for (const incoming of events || []) {
        const existing = incoming.id ? collections[COLLECTIONS.EVENTS].get(incoming.id) : null;
        const normalized = normalizeEventForUpsert(
          incoming,
          existing,
          nowIso,
          settings.timeZone || 'Asia/Shanghai'
        );
        collections[COLLECTIONS.EVENTS].set(normalized.id, clone(normalized));
        saved.push(clone(normalized));
      }
      return saved;
    },

    async listEvents(filters = {}) {
      const all = Array.from(collections[COLLECTIONS.EVENTS].values());
      return filterAndSortEvents(all, filters).map(clone);
    },

    async getAllEvents({ metadataOnly = false } = {}) {
      return Array.from(collections[COLLECTIONS.EVENTS].values()).map((e) =>
        clone(metadataOnly ? projectEventMetadata(e) : e)
      );
    },

    async getEvent(id) {
      const doc = collections[COLLECTIONS.EVENTS].get(id);
      return doc ? clone(doc) : null;
    },

    async updateEvent(id, patch) {
      const existing = collections[COLLECTIONS.EVENTS].get(id);
      if (!existing) return null;
      const merged = stripUndefined({
        ...existing,
        ...patch,
        id,
        updatedAt: new Date().toISOString(),
      });
      collections[COLLECTIONS.EVENTS].set(id, clone(merged));
      return clone(merged);
    },

    async getEventsByDate(dateKey) {
      return Array.from(collections[COLLECTIONS.EVENTS].values())
        .filter((e) => e.dateKey === dateKey)
        .sort((a, b) => Number(b.importanceScore ?? 0) - Number(a.importanceScore ?? 0))
        .map(clone);
    },

    async getUnpushedBreakingEvents(minScore = 8.5) {
      const threshold = Number(minScore ?? 8.5);
      return Array.from(collections[COLLECTIONS.EVENTS].values())
        .filter(
          (e) =>
            !e.breakingPushed &&
            !e.deferredToMorning &&
            (Boolean(e.isBreaking) || Number(e.importanceScore ?? e.algoScore ?? 0) >= threshold)
        )
        .sort((a, b) => {
          const scoreDiff = Number(b.importanceScore ?? 0) - Number(a.importanceScore ?? 0);
          if (scoreDiff !== 0) return scoreDiff;
          return toMs(b.createdAt) - toMs(a.createdAt);
        })
        .map(clone);
    },

    async getOvernightDeferredEvents() {
      return Array.from(collections[COLLECTIONS.EVENTS].values())
        .filter((e) => Boolean(e.deferredToMorning))
        .sort((a, b) => {
          const scoreDiff = Number(b.importanceScore ?? 0) - Number(a.importanceScore ?? 0);
          if (scoreDiff !== 0) return scoreDiff;
          return toMs(b.createdAt) - toMs(a.createdAt);
        })
        .map(clone);
    },

    async markEventsArchived(ids, meta = {}) {
      const nowIso = meta.archivedAt || new Date().toISOString();
      let count = 0;
      for (const id of ids || []) {
        const existing = collections[COLLECTIONS.EVENTS].get(id);
        if (!existing) continue;
        collections[COLLECTIONS.EVENTS].set(id, {
          ...existing,
          coldArchived: true,
          archivedAt: nowIso,
        });
        count += 1;
      }
      return count;
    },

    async deleteEvents(ids) {
      let count = 0;
      for (const id of ids || []) {
        if (collections[COLLECTIONS.EVENTS].delete(id)) count += 1;
      }
      return count;
    },

    async saveDigest(digest) {
      const nowIso = new Date().toISOString();
      const id = digest.id || digest.periodKey || `digest_${Date.now()}`;
      const doc = stripUndefined({
        ...digest,
        id,
        periodKey: digest.periodKey || id,
        coldArchived: Boolean(digest.coldArchived ?? false),
        createdAt: digest.createdAt || nowIso,
        updatedAt: nowIso,
      });
      collections[COLLECTIONS.DIGESTS].set(id, clone(doc));
      return clone(doc);
    },

    async getDigestByPeriodKey(periodKey) {
      if (!periodKey) return null;
      const direct = collections[COLLECTIONS.DIGESTS].get(periodKey);
      if (direct) return clone(direct);
      for (const doc of collections[COLLECTIONS.DIGESTS].values()) {
        if (doc.periodKey === periodKey) return clone(doc);
      }
      return null;
    },

    async listDigests(limit = 30) {
      return Array.from(collections[COLLECTIONS.DIGESTS].values())
        .sort((a, b) => compareDigestsChronologicallyDesc(a, b))
        .slice(0, Math.max(1, Number(limit || 30)))
        .map(clone);
    },

    async getDigestsByDate(dateKey) {
      return Array.from(collections[COLLECTIONS.DIGESTS].values())
        .filter((d) => d.dateKey === dateKey)
        .sort((a, b) => toMs(a.createdAt) - toMs(b.createdAt))
        .map(clone);
    },

    async markDigestsArchived(ids, meta = {}) {
      const nowIso = meta.archivedAt || new Date().toISOString();
      let count = 0;
      for (const id of ids || []) {
        const existing = collections[COLLECTIONS.DIGESTS].get(id);
        if (!existing) continue;
        collections[COLLECTIONS.DIGESTS].set(id, {
          ...existing,
          coldArchived: true,
          archivedAt: nowIso,
        });
        count += 1;
      }
      return count;
    },

    async saveColdBackupRecord(record) {
      const nowIso = new Date().toISOString();
      const dateKey = record.dateKey || record.id;
      const doc = stripUndefined({
        ...record,
        id: dateKey,
        dateKey,
        updatedAt: nowIso,
        createdAt: record.createdAt || nowIso,
      });
      collections[COLLECTIONS.COLD_BACKUPS].set(dateKey, clone(doc));
      return clone(doc);
    },

    async listColdBackups(limit = 60) {
      return Array.from(collections[COLLECTIONS.COLD_BACKUPS].values())
        .sort((a, b) => String(b.dateKey || '').localeCompare(String(a.dateKey || '')))
        .slice(0, Math.max(1, Number(limit || 60)))
        .map(clone);
    },

    async getPendingBackupDates(todayDateKey) {
      const pending = new Set();
      const checkCol = (map) => {
        for (const doc of map.values()) {
          if (doc.dateKey && doc.dateKey < todayDateKey && doc.coldArchived !== true) {
            pending.add(doc.dateKey);
          }
        }
      };
      checkCol(collections[COLLECTIONS.RAW_BATCHES]);
      checkCol(collections[COLLECTIONS.EVENTS]);
      checkCol(collections[COLLECTIONS.DIGESTS]);
      return Array.from(pending).sort();
    },

    async clearPendingBackupDate(_dateKey) {
      return true;
    },

    clearCaches() {},

    async addRunLog(entry) {
      const nowIso = new Date().toISOString();
      const id = entry.id || `log_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
      const doc = stripUndefined({
        ...entry,
        id,
        createdAt: entry.createdAt || nowIso,
      });
      collections[COLLECTIONS.RUN_LOGS].set(id, clone(doc));
      if (collections[COLLECTIONS.RUN_LOGS].size > 500) {
        const sorted = Array.from(collections[COLLECTIONS.RUN_LOGS].values()).sort(
          (a, b) => toMs(b.createdAt) - toMs(a.createdAt)
        );
        collections[COLLECTIONS.RUN_LOGS].clear();
        for (const item of sorted.slice(0, 500)) {
          collections[COLLECTIONS.RUN_LOGS].set(item.id, item);
        }
      }
      return clone(doc);
    },

    async listRunLogs(limit = 50) {
      return Array.from(collections[COLLECTIONS.RUN_LOGS].values())
        .sort((a, b) => toMs(b.createdAt) - toMs(a.createdAt))
        .slice(0, Math.max(1, Number(limit || 50)))
        .map(clone);
    },
  };
}

export function createFirestoreStore(options = {}) {
  const { db, auth, projectId, databaseId, config } =
    options.db && options.auth
      ? {
          db: options.db,
          auth: options.auth,
          projectId: options.projectId || null,
          databaseId: options.databaseId || '(default)',
          config: options.config || null,
        }
      : initFirebaseAdmin({ configPath: options.configPath });

  const CACHE_TTL_MS = {
    sources: 5 * 60 * 1000,
    settings: 60 * 1000,
    secrets: 60 * 1000,
    filterRules: 5 * 60 * 1000,
    dedupIndex: 5 * 60 * 1000,
    backupDatesIndex: 5 * 60 * 1000,
  };

  const cacheStore = {
    sources: null,
    settings: null,
    secrets: null,
    filterRules: null,
    dedupIndex: null,
    backupDatesIndex: null,
  };

  function readCache(key) {
    const entry = cacheStore[key];
    if (!entry || Date.now() >= entry.expiresAt) return undefined;
    return clone(entry.value);
  }

  function writeCache(key, value) {
    cacheStore[key] = {
      value: clone(value),
      expiresAt: Date.now() + CACHE_TTL_MS[key],
    };
    return clone(value);
  }

  function clearCaches() {
    for (const key of Object.keys(cacheStore)) {
      cacheStore[key] = null;
    }
  }

  let seedPromise = null;

  async function ensureSeeded() {
    if (!seedPromise) {
      seedPromise = (async () => {
        const nowIso = new Date().toISOString();

        const [sourcesSnap, rulesSnap, settingsSnap, secretsSnap, agySnap] = await Promise.all([
          db.collection(COLLECTIONS.SOURCES).limit(1).get(),
          db.collection(COLLECTIONS.FILTER_RULES).doc('default').get(),
          db.collection(COLLECTIONS.APP_SETTINGS).doc('default').get(),
          db.collection(COLLECTIONS.SERVER_SECRETS).doc('default').get(),
          db.collection(COLLECTIONS.SYSTEM_STATE).doc('agy_worker_health').get(),
        ]);

        if (sourcesSnap.empty) {
          const seededSources = [];
          for (const chunk of chunkArray(DEFAULT_SOURCES, 400)) {
            const batch = db.batch();
            for (const src of chunk) {
              const ref = db.collection(COLLECTIONS.SOURCES).doc(src.id);
              const doc = stripUndefined({
                consecutiveFailures: 0,
                backoffUntil: null,
                lastFetchedAt: null,
                etag: null,
                lastModified: null,
                lastError: null,
                ...src,
                updatedAt: nowIso,
              });
              batch.set(ref, doc);
              seededSources.push(doc);
            }
            await batch.commit();
          }
          writeCache('sources', seededSources);
        }

        const writes = [];
        if (!rulesSnap.exists) {
          const initialRules = stripUndefined({
            id: 'default',
            ...DEFAULT_FILTER_RULES,
            updatedAt: nowIso,
          });
          writes.push(db.collection(COLLECTIONS.FILTER_RULES).doc('default').set(initialRules));
          writeCache('filterRules', initialRules);
        } else {
          writeCache('filterRules', {
            id: 'default',
            ...DEFAULT_FILTER_RULES,
            ...rulesSnap.data(),
          });
        }
        if (!settingsSnap.exists) {
          const initialSettings = stripUndefined(createInitialSettings());
          writes.push(db.collection(COLLECTIONS.APP_SETTINGS).doc('default').set(initialSettings));
          writeCache('settings', initialSettings);
        } else {
          writeCache('settings', {
            ...createInitialSettings(),
            ...settingsSnap.data(),
            id: 'default',
          });
        }
        if (!secretsSnap.exists) {
          const initialSecrets = stripUndefined(createInitialSecrets());
          writes.push(db.collection(COLLECTIONS.SERVER_SECRETS).doc('default').set(initialSecrets));
          writeCache('secrets', initialSecrets);
        } else {
          writeCache('secrets', normalizeSecretsRecord({ id: 'default', ...secretsSnap.data() }));
        }
        if (!agySnap.exists) {
          writes.push(
            db
              .collection(COLLECTIONS.SYSTEM_STATE)
              .doc('agy_worker_health')
              .set(stripUndefined({ ...createDefaultAgyHealth(), updatedAt: nowIso }))
          );
        }
        if (writes.length > 0) {
          await Promise.all(writes);
        }
      })().catch((err) => {
        seedPromise = null;
        throw err;
      });
    }
    return seedPromise;
  }

  async function ensureBackupDatesIndex() {
    const cached = readCache('backupDatesIndex');
    if (cached !== undefined) return cached;

    const ref = db.collection(COLLECTIONS.SYSTEM_STATE).doc('backup_dates_index');
    const snap = await ref.get();
    if (snap.exists) {
      const data = snap.data() || {};
      return writeCache('backupDatesIndex', {
        id: 'backup_dates_index',
        unarchivedDates:
          data.unarchivedDates && typeof data.unarchivedDates === 'object'
            ? data.unarchivedDates
            : {},
        updatedAt: data.updatedAt || null,
      });
    }

    // One-time bootstrap using lightweight .select('dateKey') projections
    const [rawSnap, eventSnap, digestSnap] = await Promise.all([
      db.collection(COLLECTIONS.RAW_BATCHES).where('coldArchived', '==', false).select('dateKey').get(),
      db.collection(COLLECTIONS.EVENTS).where('coldArchived', '==', false).select('dateKey').get(),
      db.collection(COLLECTIONS.DIGESTS).where('coldArchived', '==', false).select('dateKey').get(),
    ]);

    const unarchivedDates = {};
    for (const s of [rawSnap, eventSnap, digestSnap]) {
      for (const d of s.docs) {
        const dk = d.data()?.dateKey;
        if (typeof dk === 'string' && dk) {
          unarchivedDates[dk] = true;
        }
      }
    }

    const indexDoc = {
      id: 'backup_dates_index',
      unarchivedDates,
      updatedAt: new Date().toISOString(),
    };
    await ref.set(indexDoc);
    return writeCache('backupDatesIndex', indexDoc);
  }

  async function recordPendingBackupDates(dateKeys) {
    const uniqueDates = Array.from(
      new Set((dateKeys || []).filter((dk) => typeof dk === 'string' && dk))
    );
    if (uniqueDates.length === 0) return;

    const index = await ensureBackupDatesIndex();
    const current = index.unarchivedDates || {};
    const missing = uniqueDates.filter((dk) => !current[dk]);
    if (missing.length === 0) return;

    const nextDates = { ...current };
    for (const dk of missing) {
      nextDates[dk] = true;
    }
    const nextDoc = {
      id: 'backup_dates_index',
      unarchivedDates: nextDates,
      updatedAt: new Date().toISOString(),
    };
    await db.collection(COLLECTIONS.SYSTEM_STATE).doc('backup_dates_index').set(nextDoc);
    writeCache('backupDatesIndex', nextDoc);
  }

  async function clearPendingBackupDate(dateKey) {
    if (!dateKey || typeof dateKey !== 'string') return false;
    const index = await ensureBackupDatesIndex();
    const current = index.unarchivedDates || {};
    if (!current[dateKey]) return false;

    const nextDates = { ...current };
    delete nextDates[dateKey];
    const nextDoc = {
      id: 'backup_dates_index',
      unarchivedDates: nextDates,
      updatedAt: new Date().toISOString(),
    };
    await db.collection(COLLECTIONS.SYSTEM_STATE).doc('backup_dates_index').set(nextDoc);
    writeCache('backupDatesIndex', nextDoc);
    return true;
  }

  return {
    kind: 'firestore',
    db,
    auth,
    projectId,
    databaseId,
    config,
    ensureSeeded,
    clearCaches,
    clearPendingBackupDate,

    async verifyIdToken(idToken) {
      return auth.verifyIdToken(idToken);
    },

    async acquireLock(lockId, ttlMs = 240000, now = new Date()) {
      const ref = db.collection(COLLECTIONS.SYSTEM_STATE).doc(lockId);
      const nowMs = toMs(now) || Date.now();
      return db.runTransaction(async (tx) => {
        const snap = await tx.get(ref);
        if (snap.exists) {
          const data = snap.data();
          const expMs = data?.expiresAtMs || toMs(data?.expiresAt);
          if (expMs > nowMs) {
            return { acquired: false, token: null, holderExpiresAt: data?.expiresAt || null };
          }
        }
        const token = crypto.randomUUID();
        const expiresAtMs = nowMs + ttlMs;
        const expiresAt = new Date(expiresAtMs).toISOString();
        tx.set(ref, {
          id: lockId,
          token,
          acquiredAt: new Date(nowMs).toISOString(),
          expiresAt,
          expiresAtMs,
        });
        return { acquired: true, token, expiresAt };
      });
    },

    async releaseLock(lockId, token) {
      if (!token) return false;
      const ref = db.collection(COLLECTIONS.SYSTEM_STATE).doc(lockId);
      return db.runTransaction(async (tx) => {
        const snap = await tx.get(ref);
        if (!snap.exists || snap.data()?.token !== token) return false;
        tx.delete(ref);
        return true;
      });
    },

    async getDedupIndex() {
      const cached = readCache('dedupIndex');
      if (cached !== undefined) return cached;

      const snap = await db.collection(COLLECTIONS.SYSTEM_STATE).doc('dedup_index').get();
      if (!snap.exists) {
        return writeCache('dedupIndex', createDefaultDedupIndex());
      }
      const data = snap.data();
      return writeCache('dedupIndex', {
        id: 'dedup_index',
        urls: data?.urls || {},
        titleHashes: data?.titleHashes || {},
        updatedAt: data?.updatedAt || null,
      });
    },

    async saveDedupIndex(index) {
      const doc = {
        id: 'dedup_index',
        urls: index?.urls || {},
        titleHashes: index?.titleHashes || {},
        updatedAt: new Date().toISOString(),
      };
      await db.collection(COLLECTIONS.SYSTEM_STATE).doc('dedup_index').set(doc);
      return writeCache('dedupIndex', doc);
    },

    async getSources() {
      await ensureSeeded();
      const cached = readCache('sources');
      if (cached !== undefined) return cached;

      const snap = await db.collection(COLLECTIONS.SOURCES).get();
      const list = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
      return writeCache('sources', list);
    },

    async upsertSource(source) {
      await ensureSeeded();
      const nowIso = new Date().toISOString();
      const id =
        source.id ||
        `src_${String(source.name || 'custom')
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '_')
          .slice(0, 24)}_${crypto.randomBytes(3).toString('hex')}`;
      const ref = db.collection(COLLECTIONS.SOURCES).doc(id);
      const cachedList = readCache('sources');
      let existing = cachedList ? cachedList.find((s) => s.id === id) || null : null;
      if (!existing && !cachedList) {
        const snap = await ref.get();
        existing = snap.exists ? snap.data() : {};
      }
      const merged = stripUndefined({
        consecutiveFailures: 0,
        backoffUntil: null,
        lastFetchedAt: null,
        etag: null,
        lastModified: null,
        lastError: null,
        enabled: true,
        intervalMinutes: 15,
        authorityWeight: 0.75,
        language: 'en',
        type: 'rss',
        ...(existing || {}),
        ...source,
        id,
        updatedAt: nowIso,
      });
      await ref.set(merged, { merge: true });

      if (cachedList) {
        const idx = cachedList.findIndex((s) => s.id === id);
        if (idx >= 0) cachedList[idx] = merged;
        else cachedList.push(merged);
        writeCache('sources', cachedList);
      } else {
        cacheStore.sources = null;
      }
      return merged;
    },

    async updateSourcesHealth(updates) {
      await ensureSeeded();
      const normalized = normalizeSourceHealthUpdates(updates);
      if (normalized.length === 0) return 0;
      const nowIso = new Date().toISOString();
      const patchById = new Map();
      for (const chunk of chunkArray(normalized, 400)) {
        const batch = db.batch();
        for (const patch of chunk) {
          const { sourceId: _ignored, ...rest } = patch;
          const payload = stripUndefined({ ...rest, id: patch.id, updatedAt: nowIso });
          const ref = db.collection(COLLECTIONS.SOURCES).doc(patch.id);
          batch.set(ref, payload, { merge: true });
          patchById.set(patch.id, payload);
        }
        await batch.commit();
      }

      const cachedList = readCache('sources');
      if (cachedList) {
        const updatedList = cachedList.map((src) => {
          const patch = patchById.get(src.id);
          return patch ? stripUndefined({ ...src, ...patch, id: src.id }) : src;
        });
        writeCache('sources', updatedList);
      }
      return normalized.length;
    },

    async deleteSource(id) {
      await ensureSeeded();
      const ref = db.collection(COLLECTIONS.SOURCES).doc(id);
      const snap = await ref.get();
      if (!snap.exists) return { deleted: false, id };
      await ref.delete();

      const cachedList = readCache('sources');
      if (cachedList) {
        writeCache(
          'sources',
          cachedList.filter((s) => s.id !== id)
        );
      }
      return { deleted: true, id };
    },

    async getFilterRules() {
      await ensureSeeded();
      const cached = readCache('filterRules');
      if (cached !== undefined) return cached;

      const snap = await db.collection(COLLECTIONS.FILTER_RULES).doc('default').get();
      const doc = snap.exists
        ? { id: 'default', ...DEFAULT_FILTER_RULES, ...snap.data() }
        : { id: 'default', ...DEFAULT_FILTER_RULES };
      return writeCache('filterRules', doc);
    },

    async saveFilterRules(rules) {
      await ensureSeeded();
      const ref = db.collection(COLLECTIONS.FILTER_RULES).doc('default');
      const existing = await this.getFilterRules();
      const merged = stripUndefined({
        ...existing,
        ...rules,
        id: 'default',
        updatedAt: new Date().toISOString(),
      });
      await ref.set(merged);
      return writeCache('filterRules', merged);
    },

    async getSettings() {
      await ensureSeeded();
      const cached = readCache('settings');
      if (cached !== undefined) return cached;

      const snap = await db.collection(COLLECTIONS.APP_SETTINGS).doc('default').get();
      const doc = snap.exists
        ? { ...createInitialSettings(), ...snap.data(), id: 'default' }
        : createInitialSettings();
      return writeCache('settings', doc);
    },

    async saveSettings(patch) {
      await ensureSeeded();
      const ref = db.collection(COLLECTIONS.APP_SETTINGS).doc('default');
      const existing = await this.getSettings();
      const merged = stripUndefined({
        ...existing,
        ...patch,
        id: 'default',
        updatedAt: new Date().toISOString(),
      });
      await ref.set(merged);
      return writeCache('settings', merged);
    },

    async getSecrets() {
      await ensureSeeded();
      const cached = readCache('secrets');
      if (cached !== undefined) return cached;

      const snap = await db.collection(COLLECTIONS.SERVER_SECRETS).doc('default').get();
      if (!snap.exists) {
        const initial = createInitialSecrets();
        await db.collection(COLLECTIONS.SERVER_SECRETS).doc('default').set(initial);
        return writeCache('secrets', initial);
      }
      return writeCache('secrets', normalizeSecretsRecord({ id: 'default', ...snap.data() }));
    },

    async saveSecrets(patch) {
      await ensureSeeded();
      const ref = db.collection(COLLECTIONS.SERVER_SECRETS).doc('default');
      const existing = await this.getSecrets();
      const merged = normalizeSecretsPatch(existing, patch);
      await ref.set(merged);
      return writeCache('secrets', merged);
    },

    async getAgyHealth() {
      await ensureSeeded();
      const snap = await db.collection(COLLECTIONS.SYSTEM_STATE).doc('agy_worker_health').get();
      if (!snap.exists) return createDefaultAgyHealth();
      return { ...createDefaultAgyHealth(), ...snap.data(), id: 'agy_worker_health' };
    },

    async saveAgyHealth(state) {
      await ensureSeeded();
      const ref = db.collection(COLLECTIONS.SYSTEM_STATE).doc('agy_worker_health');
      const existing = await this.getAgyHealth();
      const merged = stripUndefined({
        ...existing,
        ...state,
        id: 'agy_worker_health',
        updatedAt: new Date().toISOString(),
      });
      await ref.set(merged);
      return merged;
    },

    async saveRawBatch(batch) {
      const docs = buildRawBatchDocs(batch);
      if (docs.length === 1) {
        await db.collection(COLLECTIONS.RAW_BATCHES).doc(docs[0].id).set(docs[0]);
      } else {
        for (const chunk of chunkArray(docs, 400)) {
          const writeBatch = db.batch();
          for (const doc of chunk) {
            writeBatch.set(db.collection(COLLECTIONS.RAW_BATCHES).doc(doc.id), doc);
          }
          await writeBatch.commit();
        }
      }

      const unarchivedDates = docs
        .filter((d) => d.coldArchived !== true && d.dateKey)
        .map((d) => d.dateKey);
      if (unarchivedDates.length > 0) {
        await recordPendingBackupDates(unarchivedDates);
      }

      if (docs.length === 1) {
        return docs[0];
      }
      return {
        ...docs[0],
        partIds: docs.map((d) => d.id),
        partsCount: docs.length,
      };
    },

    async getRawBatchesByDate(dateKey, { metadataOnly = false } = {}) {
      let q = db.collection(COLLECTIONS.RAW_BATCHES).where('dateKey', '==', dateKey);
      if (metadataOnly) {
        q = q.select(...RAW_BATCH_METADATA_FIELDS);
      }
      const snap = await q.get();
      return sortRawBatches(snap.docs.map((d) => ({ id: d.id, ...d.data() })));
    },

    async getAllRawBatches({ metadataOnly = false } = {}) {
      let q = db.collection(COLLECTIONS.RAW_BATCHES);
      if (metadataOnly) {
        q = q.select(...RAW_BATCH_METADATA_FIELDS);
      }
      const snap = await q.get();
      return sortRawBatches(snap.docs.map((d) => ({ id: d.id, ...d.data() })));
    },

    async markRawBatchesArchived(ids, meta = {}) {
      if (!ids || ids.length === 0) return 0;
      const nowIso = meta.archivedAt || new Date().toISOString();
      for (const chunk of chunkArray(ids, 400)) {
        const batch = db.batch();
        for (const id of chunk) {
          batch.set(
            db.collection(COLLECTIONS.RAW_BATCHES).doc(id),
            { coldArchived: true, archivedAt: nowIso },
            { merge: true }
          );
        }
        await batch.commit();
      }
      return ids.length;
    },

    async deleteRawBatches(ids) {
      if (!ids || ids.length === 0) return 0;
      for (const chunk of chunkArray(ids, 400)) {
        const batch = db.batch();
        for (const id of chunk) {
          batch.delete(db.collection(COLLECTIONS.RAW_BATCHES).doc(id));
        }
        await batch.commit();
      }
      return ids.length;
    },

    async savePendingClusters(clusters) {
      if (!clusters || clusters.length === 0) return [];
      const nowIso = new Date().toISOString();
      const saved = [];
      for (const chunk of chunkArray(clusters, 400)) {
        const batch = db.batch();
        for (const cluster of chunk) {
          const id =
            cluster.id || cluster.clusterId || `clu_${crypto.randomBytes(6).toString('hex')}`;
          const doc = stripUndefined({
            ...cluster,
            id,
            clusterId: id,
            status: cluster.status || 'pending',
            createdAt: cluster.createdAt || nowIso,
            updatedAt: nowIso,
          });
          batch.set(db.collection(COLLECTIONS.PENDING_CLUSTERS).doc(id), doc);
          saved.push(doc);
        }
        await batch.commit();
      }
      return saved;
    },

    async getPendingClusters({ status = 'pending', limit = 100 } = {}) {
      let snap;
      if (Array.isArray(status) && status.length > 0) {
        snap = await db
          .collection(COLLECTIONS.PENDING_CLUSTERS)
          .where('status', 'in', status.slice(0, 10))
          .get();
      } else if (status && status !== 'all') {
        snap = await db
          .collection(COLLECTIONS.PENDING_CLUSTERS)
          .where('status', '==', status)
          .get();
      } else {
        snap = await db.collection(COLLECTIONS.PENDING_CLUSTERS).get();
      }
      const list = sortPendingClusters(snap.docs.map((d) => ({ id: d.id, ...d.data() })));
      return limit && limit > 0 ? list.slice(0, limit) : list;
    },

    async getPendingClustersByIds(ids) {
      const uniqueIds = Array.from(new Set((ids || []).filter(Boolean)));
      if (uniqueIds.length === 0) return [];
      const found = [];
      for (const chunk of chunkArray(uniqueIds, 100)) {
        const refs = chunk.map((id) => db.collection(COLLECTIONS.PENDING_CLUSTERS).doc(id));
        const snaps = await db.getAll(...refs);
        for (const snap of snaps) {
          if (snap.exists) {
            found.push({ id: snap.id, ...snap.data() });
          }
        }
      }
      return found;
    },

    async getConsumedPendingClustersOlderThan(cutoffIso, limit = 400) {
      const cutoffMs = toMs(cutoffIso);
      const max = Math.max(1, Number(limit || 400));
      const snap = await db
        .collection(COLLECTIONS.PENDING_CLUSTERS)
        .where('status', 'in', CONSUMED_CLUSTER_STATUSES)
        .select('status', 'updatedAt', 'createdAt')
        .get();
      const ids = [];
      for (const d of snap.docs) {
        const data = d.data() || {};
        const tsMs = toMs(data.updatedAt || data.createdAt);
        if (tsMs > 0 && tsMs < cutoffMs) {
          ids.push(d.id);
          if (ids.length >= max) break;
        }
      }
      return ids;
    },

    async updatePendingClusters(ids, patch) {
      if (!ids || ids.length === 0) return 0;
      const nowIso = new Date().toISOString();
      for (const chunk of chunkArray(ids, 400)) {
        const batch = db.batch();
        for (const id of chunk) {
          batch.set(
            db.collection(COLLECTIONS.PENDING_CLUSTERS).doc(id),
            stripUndefined({ ...patch, id, updatedAt: nowIso }),
            { merge: true }
          );
        }
        await batch.commit();
      }
      return ids.length;
    },

    async deletePendingClusters(ids) {
      if (!ids || ids.length === 0) return 0;
      for (const chunk of chunkArray(ids, 400)) {
        const batch = db.batch();
        for (const id of chunk) {
          batch.delete(db.collection(COLLECTIONS.PENDING_CLUSTERS).doc(id));
        }
        await batch.commit();
      }
      return ids.length;
    },

    async upsertEvents(events) {
      if (!events || events.length === 0) return [];
      const settings = await this.getSettings();
      const nowIso = new Date().toISOString();
      const saved = [];

      const existingMap = new Map();
      const existingIds = events.map((e) => e.id).filter(Boolean);
      for (const chunk of chunkArray(existingIds, 100)) {
        const refs = chunk.map((id) => db.collection(COLLECTIONS.EVENTS).doc(id));
        const snaps = await db.getAll(...refs);
        for (const snap of snaps) {
          if (snap.exists) {
            existingMap.set(snap.id, { id: snap.id, ...snap.data() });
          }
        }
      }

      for (const chunk of chunkArray(events, 400)) {
        const batch = db.batch();
        for (const incoming of chunk) {
          const existing = incoming.id ? existingMap.get(incoming.id) : null;
          const normalized = normalizeEventForUpsert(
            incoming,
            existing,
            nowIso,
            settings.timeZone || 'Asia/Shanghai'
          );
          batch.set(db.collection(COLLECTIONS.EVENTS).doc(normalized.id), normalized);
          saved.push(normalized);
        }
        await batch.commit();
      }

      const unarchivedDates = saved
        .filter((e) => e.coldArchived !== true && e.dateKey)
        .map((e) => e.dateKey);
      if (unarchivedDates.length > 0) {
        await recordPendingBackupDates(unarchivedDates);
      }

      return saved;
    },

    async listEvents(filters = {}) {
      let snap;
      if (filters.dateKey) {
        snap = await db
          .collection(COLLECTIONS.EVENTS)
          .where('dateKey', '==', filters.dateKey)
          .get();
      } else {
        const requested = Number(filters.limit || 100);
        const fetchLimit =
          filters.limit === 0 || filters.limit === null
            ? 1000
            : Math.min(500, Math.max(requested, 100));
        let q = db.collection(COLLECTIONS.EVENTS);
        if (filters.since) {
          q = q.where('createdAt', '>=', String(filters.since));
        }
        snap = await q.orderBy('createdAt', 'desc').limit(fetchLimit).get();
      }
      const docs = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
      return filterAndSortEvents(docs, filters);
    },

    async getAllEvents({ metadataOnly = false } = {}) {
      let q = db.collection(COLLECTIONS.EVENTS);
      if (metadataOnly) {
        q = q.select(...EVENT_METADATA_FIELDS);
      }
      const snap = await q.get();
      return snap.docs.map((d) => ({ id: d.id, ...d.data() }));
    },

    async getEvent(id) {
      const snap = await db.collection(COLLECTIONS.EVENTS).doc(id).get();
      if (!snap.exists) return null;
      return { id: snap.id, ...snap.data() };
    },

    async updateEvent(id, patch) {
      const ref = db.collection(COLLECTIONS.EVENTS).doc(id);
      const snap = await ref.get();
      if (!snap.exists) return null;
      const merged = stripUndefined({
        ...snap.data(),
        ...patch,
        id,
        updatedAt: new Date().toISOString(),
      });
      await ref.set(merged);
      return merged;
    },

    async getEventsByDate(dateKey) {
      const snap = await db.collection(COLLECTIONS.EVENTS).where('dateKey', '==', dateKey).get();
      return snap.docs
        .map((d) => ({ id: d.id, ...d.data() }))
        .sort((a, b) => Number(b.importanceScore ?? 0) - Number(a.importanceScore ?? 0));
    },

    async getUnpushedBreakingEvents(minScore = 8.5) {
      const threshold = Number(minScore ?? 8.5);
      const snap = await db
        .collection(COLLECTIONS.EVENTS)
        .where('breakingPushed', '==', false)
        .where('isBreaking', '==', true)
        .limit(50)
        .get();
      return snap.docs
        .map((d) => ({ id: d.id, ...d.data() }))
        .filter(
          (e) =>
            !e.deferredToMorning &&
            (Boolean(e.isBreaking) || Number(e.importanceScore ?? e.algoScore ?? 0) >= threshold)
        )
        .sort((a, b) => {
          const scoreDiff = Number(b.importanceScore ?? 0) - Number(a.importanceScore ?? 0);
          if (scoreDiff !== 0) return scoreDiff;
          return toMs(b.createdAt) - toMs(a.createdAt);
        });
    },

    async getOvernightDeferredEvents() {
      const snap = await db
        .collection(COLLECTIONS.EVENTS)
        .where('deferredToMorning', '==', true)
        .get();
      return snap.docs
        .map((d) => ({ id: d.id, ...d.data() }))
        .sort((a, b) => {
          const scoreDiff = Number(b.importanceScore ?? 0) - Number(a.importanceScore ?? 0);
          if (scoreDiff !== 0) return scoreDiff;
          return toMs(b.createdAt) - toMs(a.createdAt);
        });
    },

    async markEventsArchived(ids, meta = {}) {
      if (!ids || ids.length === 0) return 0;
      const nowIso = meta.archivedAt || new Date().toISOString();
      for (const chunk of chunkArray(ids, 400)) {
        const batch = db.batch();
        for (const id of chunk) {
          batch.set(
            db.collection(COLLECTIONS.EVENTS).doc(id),
            { coldArchived: true, archivedAt: nowIso },
            { merge: true }
          );
        }
        await batch.commit();
      }
      return ids.length;
    },

    async deleteEvents(ids) {
      if (!ids || ids.length === 0) return 0;
      for (const chunk of chunkArray(ids, 400)) {
        const batch = db.batch();
        for (const id of chunk) {
          batch.delete(db.collection(COLLECTIONS.EVENTS).doc(id));
        }
        await batch.commit();
      }
      return ids.length;
    },

    async saveDigest(digest) {
      const nowIso = new Date().toISOString();
      const id = digest.id || digest.periodKey || `digest_${Date.now()}`;
      const doc = stripUndefined({
        ...digest,
        id,
        periodKey: digest.periodKey || id,
        coldArchived: Boolean(digest.coldArchived ?? false),
        createdAt: digest.createdAt || nowIso,
        updatedAt: nowIso,
      });
      await db.collection(COLLECTIONS.DIGESTS).doc(id).set(doc);
      if (doc.coldArchived !== true && doc.dateKey) {
        await recordPendingBackupDates([doc.dateKey]);
      }
      return doc;
    },

    async getDigestByPeriodKey(periodKey) {
      if (!periodKey) return null;
      const snap = await db.collection(COLLECTIONS.DIGESTS).doc(periodKey).get();
      if (snap.exists) return { id: snap.id, ...snap.data() };
      const q = await db
        .collection(COLLECTIONS.DIGESTS)
        .where('periodKey', '==', periodKey)
        .limit(1)
        .get();
      if (q.empty) return null;
      return { id: q.docs[0].id, ...q.docs[0].data() };
    },

    async listDigests(limit = 30) {
      const snap = await db
        .collection(COLLECTIONS.DIGESTS)
        .orderBy('createdAt', 'desc')
        .limit(Math.max(1, Number(limit || 30)))
        .get();
      return snap.docs
        .map((d) => ({ id: d.id, ...d.data() }))
        .sort((a, b) => compareDigestsChronologicallyDesc(a, b));
    },

    async getDigestsByDate(dateKey) {
      const snap = await db.collection(COLLECTIONS.DIGESTS).where('dateKey', '==', dateKey).get();
      return snap.docs
        .map((d) => ({ id: d.id, ...d.data() }))
        .sort((a, b) => toMs(a.createdAt) - toMs(b.createdAt));
    },

    async markDigestsArchived(ids, meta = {}) {
      if (!ids || ids.length === 0) return 0;
      const nowIso = meta.archivedAt || new Date().toISOString();
      for (const chunk of chunkArray(ids, 400)) {
        const batch = db.batch();
        for (const id of chunk) {
          batch.set(
            db.collection(COLLECTIONS.DIGESTS).doc(id),
            { coldArchived: true, archivedAt: nowIso },
            { merge: true }
          );
        }
        await batch.commit();
      }
      return ids.length;
    },

    async saveColdBackupRecord(record) {
      const nowIso = new Date().toISOString();
      const dateKey = record.dateKey || record.id;
      const doc = stripUndefined({
        ...record,
        id: dateKey,
        dateKey,
        updatedAt: nowIso,
        createdAt: record.createdAt || nowIso,
      });
      await db.collection(COLLECTIONS.COLD_BACKUPS).doc(dateKey).set(doc, { merge: true });
      if (doc.status === 'archived' && dateKey) {
        await clearPendingBackupDate(dateKey);
      }
      return doc;
    },

    async listColdBackups(limit = 60) {
      const snap = await db
        .collection(COLLECTIONS.COLD_BACKUPS)
        .orderBy('dateKey', 'desc')
        .limit(Math.max(1, Number(limit || 60)))
        .get();
      return snap.docs.map((d) => ({ id: d.id, ...d.data() }));
    },

    async getPendingBackupDates(todayDateKey) {
      const index = await ensureBackupDatesIndex();
      return Object.keys(index.unarchivedDates || {})
        .filter((dk) => dk && dk < todayDateKey)
        .sort();
    },

    async addRunLog(entry) {
      const nowIso = new Date().toISOString();
      const id = entry.id || `log_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
      const doc = stripUndefined({
        ...entry,
        id,
        createdAt: entry.createdAt || nowIso,
      });
      await db.collection(COLLECTIONS.RUN_LOGS).doc(id).set(doc);
      return doc;
    },

    async listRunLogs(limit = 50) {
      const snap = await db
        .collection(COLLECTIONS.RUN_LOGS)
        .orderBy('createdAt', 'desc')
        .limit(Math.max(1, Number(limit || 50)))
        .get();
      return snap.docs.map((d) => ({ id: d.id, ...d.data() }));
    },
  };
}
