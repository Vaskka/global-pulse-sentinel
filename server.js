import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import express from 'express';
import {
  buildDailyColdBackupBundle,
  formatDigestsMarkdown,
} from './src/server/backup/coldArchiveService.js';
import { createOrchestrator } from './src/server/jobs/orchestrator.js';
import {
  buildTestCard,
  inferReceiveIdType,
  isFeishuConfigured,
  listFeishuChats,
  sendFeishuCard,
} from './src/server/push/feishuNotifier.js';
import {
  DOMAINS,
  buildGoogleNewsRssUrl,
} from './src/server/sources/defaultSources.js';
import {
  buildFeishuDeliveryConfig,
  createFirestoreStore,
  readFirebaseAppletConfig,
} from './src/server/storage/firestoreStore.js';
import { getZonedParts } from './src/server/utils/time.js';
import { createAgyBridge } from './src/server/worker/agyBridge.js';

const DEFAULT_OWNER_EMAIL = process.env.OWNER_EMAIL || 'vaskka.dev@gmail.com';
const DATE_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;
const VALID_DOMAINS = new Set(Object.keys(DOMAINS));
const VALID_RECEIVE_ID_TYPES = new Set(['chat_id', 'open_id', 'user_id', 'union_id', 'email']);

export function timingSafeEqualStrings(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  if (!a || !b) return false;
  const hashA = crypto.createHash('sha256').update(a, 'utf8').digest();
  const hashB = crypto.createHash('sha256').update(b, 'utf8').digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

export function maskSecret(value) {
  if (typeof value !== 'string' || !value.trim()) return '';
  const trimmed = value.trim();
  if (trimmed.length <= 8) return '********';
  return `${trimmed.slice(0, 4)}****${trimmed.slice(-4)}`;
}

function maskWebhookUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return '';
  const trimmed = rawUrl.trim();
  try {
    const parsed = new URL(trimmed);
    const tail = trimmed.length >= 4 ? trimmed.slice(-4) : '****';
    return `${parsed.origin}/...****${tail}`;
  } catch {
    return maskSecret(trimmed);
  }
}

function extractBearerToken(req) {
  const header = req.headers?.authorization;
  if (typeof header !== 'string') return '';
  const match = header.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : '';
}

function buildMaskedSecretsResponse(secrets = {}) {
  const delivery = buildFeishuDeliveryConfig(secrets);
  const feishuSigningSecret = secrets.feishuSigningSecret || secrets.feishuSecret || '';
  const effectiveCron = secrets.cronSecret || process.env.CRON_SECRET || '';
  const effectiveWorker = secrets.workerSecret || process.env.WORKER_SECRET || '';
  const googleClientId =
    secrets.googleClientId ||
    process.env.GOOGLE_CLIENT_ID ||
    process.env.VITE_GOOGLE_CLIENT_ID ||
    '';

  const feishuWebhookConfigured = Boolean(delivery.webhookUrl);
  const feishuSigningSecretConfigured = Boolean(feishuSigningSecret);
  const feishuAppSecretConfigured = Boolean(delivery.appSecret);
  const feishuConfigured = isFeishuConfigured(secrets);
  const feishuWebhookMasked = maskWebhookUrl(delivery.webhookUrl);

  return {
    feishuMode: delivery.mode,
    feishuDomain: delivery.domain,
    feishuAppId: delivery.appId,
    feishuAppSecretConfigured,
    feishuAppSecretMasked: maskSecret(delivery.appSecret),
    feishuReceiveIdType: delivery.receiveIdType,
    feishuReceiveId: delivery.receiveId,
    feishuConfigured,
    feishuWebhookConfigured,
    feishuWebhookMasked,
    feishuWebhookUrlMasked: feishuWebhookMasked,
    feishuSigningSecretConfigured,
    feishuSecretConfigured: feishuSigningSecretConfigured,
    feishuSecretMasked: maskSecret(feishuSigningSecret),
    cronSecretConfigured: Boolean(effectiveCron),
    workerSecretConfigured: Boolean(effectiveWorker),
    cronSecretMasked: maskSecret(effectiveCron),
    workerSecretMasked: maskSecret(effectiveWorker),
    googleClientId,
    updatedAt: secrets.updatedAt || null,
  };
}

function sanitizePublicFirebaseConfig(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const cfg = {
    apiKey: raw.apiKey || '',
    authDomain: raw.authDomain || '',
    projectId: raw.projectId || '',
    storageBucket: raw.storageBucket || '',
    messagingSenderId: raw.messagingSenderId || '',
    appId: raw.appId || '',
    firestoreDatabaseId: raw.firestoreDatabaseId || process.env.FIRESTORE_DATABASE_ID || '',
  };
  if (!cfg.apiKey && !cfg.projectId && !cfg.appId) return null;
  return cfg;
}

function resolveRequestOrigin(req) {
  if (process.env.PUBLIC_CONSOLE_URL) {
    return process.env.PUBLIC_CONSOLE_URL.replace(/\/+$/, '');
  }
  const proto = String(req?.headers?.['x-forwarded-proto'] || req?.protocol || 'http')
    .split(',')[0]
    .trim();
  const host = String(req?.headers?.['x-forwarded-host'] || req?.headers?.host || '')
    .split(',')[0]
    .trim();
  return host ? `${proto}://${host}` : '';
}

function asyncRoute(handler) {
  return (req, res, next) => {
    Promise.resolve(handler(req, res, next)).catch(next);
  };
}

export function createApp({
  store,
  orchestrator,
  agyBridge,
  verifyIdTokenImpl,
  ownerEmail = DEFAULT_OWNER_EMAIL,
  firebaseConfig,
  firebaseConfigPath,
  distDir = path.resolve(process.cwd(), 'dist'),
  notifier = {},
  catchupStaleMs = Number(process.env.CATCHUP_STALE_MS || 15 * 60 * 1000),
} = {}) {
  if (!store) {
    throw new Error('createApp requires a store instance');
  }

  const effectiveCatchupStaleMs =
    Number.isFinite(Number(catchupStaleMs)) && Number(catchupStaleMs) >= 0
      ? Number(catchupStaleMs)
      : 15 * 60 * 1000;

  let latestConsoleUrl = process.env.PUBLIC_CONSOLE_URL || '';
  const getConsoleUrl = () => latestConsoleUrl;

  const bridge =
    agyBridge ||
    orchestrator?.agyBridge ||
    createAgyBridge({ store, notifier, getConsoleUrl });

  const effectiveOrchestrator =
    orchestrator ||
    createOrchestrator({ store, notifier, agyBridge: bridge, getConsoleUrl });

  const sendCardImpl = notifier.sendFeishuCard || sendFeishuCard;
  const buildTestCardImpl = notifier.buildTestCard || buildTestCard;
  const listFeishuChatsImpl = notifier.listFeishuChats || listFeishuChats;

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', true);
  app.use(express.json({ limit: '5mb' }));

  app.use((req, _res, next) => {
    if (!latestConsoleUrl) {
      const origin = resolveRequestOrigin(req);
      if (origin && !origin.includes('127.0.0.1') && !origin.includes('localhost')) {
        latestConsoleUrl = origin;
      }
    }
    next();
  });

  // --- Auth Middlewares ---

  const verifyCronAuth = asyncRoute(async (req, res, next) => {
    const token = extractBearerToken(req);
    if (!token) {
      return res.status(401).json({ error: 'Missing Authorization Bearer token' });
    }
    const secrets = await store.getSecrets();
    const candidates = [process.env.CRON_SECRET, secrets?.cronSecret].filter(
      (v) => typeof v === 'string' && v.trim().length > 0
    );
    const valid = candidates.some((cand) => timingSafeEqualStrings(token, cand.trim()));
    if (!valid) {
      return res.status(401).json({ error: 'Invalid cron bearer token' });
    }
    return next();
  });

  const verifyWorkerAuth = asyncRoute(async (req, res, next) => {
    const token = extractBearerToken(req);
    if (!token) {
      return res.status(401).json({ error: 'Missing Authorization Bearer token' });
    }
    const secrets = await store.getSecrets();
    const candidates = [process.env.WORKER_SECRET, secrets?.workerSecret].filter(
      (v) => typeof v === 'string' && v.trim().length > 0
    );
    const valid = candidates.some((cand) => timingSafeEqualStrings(token, cand.trim()));
    if (!valid) {
      return res.status(401).json({ error: 'Invalid worker bearer token' });
    }
    return next();
  });

  const verifyOwnerAuth = asyncRoute(async (req, res, next) => {
    const token = extractBearerToken(req);
    if (!token) {
      return res.status(401).json({ error: 'Missing Authorization Bearer token' });
    }
    const verifier =
      typeof verifyIdTokenImpl === 'function'
        ? verifyIdTokenImpl
        : typeof store.verifyIdToken === 'function'
          ? (t) => store.verifyIdToken(t)
          : null;

    if (!verifier) {
      return res.status(401).json({ error: 'Authentication verifier unavailable' });
    }

    let decoded;
    try {
      decoded = await verifier(token);
    } catch {
      return res.status(401).json({ error: 'Invalid or expired identity token' });
    }

    const email = typeof decoded?.email === 'string' ? decoded.email.trim().toLowerCase() : '';
    const verified = decoded?.email_verified === true;
    if (!verified || !email || email !== String(ownerEmail).trim().toLowerCase()) {
      return res.status(403).json({
        error: 'Forbidden: verified owner account required',
      });
    }

    req.owner = {
      uid: decoded.uid || '',
      email: decoded.email,
    };
    return next();
  });

  // --- Shared Cold Backup Export & Ack Helpers ---

  async function buildExportResponse(dateKey) {
    if (!dateKey || !DATE_KEY_RE.test(dateKey)) {
      const err = new Error('Invalid or missing date parameter (expected YYYY-MM-DD)');
      err.statusCode = 400;
      throw err;
    }

    const [rawBatches, events, digests] = await Promise.all([
      store.getRawBatchesByDate(dateKey),
      store.getEventsByDate(dateKey),
      store.getDigestsByDate(dateKey),
    ]);

    const bundle = buildDailyColdBackupBundle({
      dateKey,
      rawBatches,
      events,
      digests,
    });

    const files = bundle.files.map((f) => {
      const b64 = f.buffer.toString('base64');
      return {
        filename: f.filename,
        mimeType: f.mimeType,
        contentBase64: b64,
        base64: b64,
        sha256: f.sha256,
        sizeBytes: f.sizeBytes,
        recordCount: f.recordCount,
      };
    });

    return {
      ok: true,
      dateKey,
      files,
      manifest: bundle.manifest,
      stats: {
        ...bundle.stats,
        curatedEventCount: bundle.stats.eventCount,
      },
    };
  }

  async function handleBackupAck(body = {}, defaultArchivedBy = 'agy_cli') {
    const dateKey = String(body.dateKey || body.date || '').trim();
    if (!dateKey || !DATE_KEY_RE.test(dateKey)) {
      const err = new Error('Invalid or missing dateKey (expected YYYY-MM-DD)');
      err.statusCode = 400;
      throw err;
    }

    const nowIso = new Date().toISOString();
    const [rawBatches, events, digests] = await Promise.all([
      store.getRawBatchesByDate(dateKey),
      store.getEventsByDate(dateKey),
      store.getDigestsByDate(dateKey),
    ]);

    const [markedRawBatches, markedEvents, markedDigests] = await Promise.all([
      store.markRawBatchesArchived(
        rawBatches.map((b) => b.id),
        { archivedAt: nowIso }
      ),
      store.markEventsArchived(
        events.map((e) => e.id),
        { archivedAt: nowIso }
      ),
      store.markDigestsArchived(
        digests.map((d) => d.id),
        { archivedAt: nowIso }
      ),
    ]);

    const computedRawItemCount = rawBatches.reduce(
      (sum, b) => sum + Number(b.itemCount ?? b.items?.length ?? 0),
      0
    );

    const files = Array.isArray(body.files) ? body.files : [];
    const totalSizeBytes =
      Number(body.totalSizeBytes ?? body.stats?.totalSizeBytes) ||
      files.reduce((sum, f) => sum + Number(f?.sizeBytes || 0), 0);

    const record = await store.saveColdBackupRecord({
      dateKey,
      status: 'archived',
      driveFolderId: body.driveFolderId || '',
      driveFolderUrl: body.driveFolderUrl || '',
      drivePath: body.drivePath || body.folderPath || `GlobalPulse-Archive/${dateKey.slice(0, 4)}/${dateKey.slice(5, 7)}`,
      rawItemCount: Number(body.rawItemCount ?? body.stats?.rawItemCount ?? computedRawItemCount),
      curatedEventCount: Number(
        body.curatedEventCount ?? body.stats?.curatedEventCount ?? body.stats?.eventCount ?? events.length
      ),
      digestCount: Number(body.digestCount ?? body.stats?.digestCount ?? digests.length),
      totalSizeBytes,
      files,
      driveFileIds: body.driveFileIds || undefined,
      fileHashes: body.fileHashes || undefined,
      manifestSha256: body.manifestSha256 || '',
      archivedBy: body.archivedBy || body.archivedVia || defaultArchivedBy,
      archivedAt: nowIso,
    });

    if (body.rootFolderId) {
      const settings = await store.getSettings();
      if (!settings.driveFolderId) {
        await store.saveSettings({
          driveFolderId: body.rootFolderId,
          driveFolderUrl: body.rootFolderUrl || `https://drive.google.com/drive/folders/${body.rootFolderId}`,
        });
      }
    }

    await store.addRunLog({
      type: 'cold_backup_ack',
      status: 'ok',
      message: `已完成 ${dateKey} 无损冷存归档确认（原始 ${record.rawItemCount} 条 / 精炼 ${record.curatedEventCount} 条）`,
      details: {
        dateKey,
        archivedBy: record.archivedBy,
        manifestSha256: record.manifestSha256,
        markedRawBatches,
        markedEvents,
        markedDigests,
      },
      createdAt: nowIso,
    });

    return {
      ok: true,
      dateKey,
      record,
      marked: {
        rawBatches: markedRawBatches,
        events: markedEvents,
        digests: markedDigests,
      },
    };
  }

  // --- Public Endpoints ---

  app.get('/api/health', (_req, res) => {
    res.json({
      ok: true,
      status: 'ok',
      service: 'global-pulse-sentinel',
      storeKind: store.kind || 'unknown',
      timestamp: new Date().toISOString(),
    });
  });

  const GOOGLE_CLIENT_ID_CACHE_TTL_MS = 5 * 60 * 1000;
  let googleClientIdCache = null; // { value: string, expiresAt: number }

  function clearGoogleClientIdCache() {
    googleClientIdCache = null;
  }

  app.get(
    '/api/firebase-config',
    asyncRoute(async (_req, res) => {
      const rawCfg =
        firebaseConfig !== undefined
          ? firebaseConfig
          : readFirebaseAppletConfig(firebaseConfigPath);
      const publicCfg = sanitizePublicFirebaseConfig(rawCfg);
      if (!publicCfg) {
        return res.status(503).json({
          error: 'Public client configuration is not provisioned yet',
        });
      }

      let googleClientId =
        process.env.GOOGLE_CLIENT_ID || process.env.VITE_GOOGLE_CLIENT_ID || '';
      if (!googleClientId) {
        if (googleClientIdCache && Date.now() < googleClientIdCache.expiresAt) {
          googleClientId = googleClientIdCache.value;
        } else {
          let resolved = '';
          let readSucceeded = false;
          try {
            const settings = await store.getSettings();
            resolved = settings?.googleClientId || '';
            readSucceeded = true;
          } catch {
            // Non-fatal if store isn't reachable before auth
          }
          if (!resolved) {
            try {
              const secrets = await store.getSecrets();
              resolved = secrets?.googleClientId || '';
              readSucceeded = true;
            } catch {
              // Non-fatal if store isn't reachable before auth
            }
          }
          googleClientId = resolved;
          if (readSucceeded) {
            googleClientIdCache = {
              value: resolved,
              expiresAt: Date.now() + GOOGLE_CLIENT_ID_CACHE_TTL_MS,
            };
          }
        }
      }

      return res.json({
        ...publicCfg,
        ownerEmail,
        googleClientId,
      });
    })
  );

  // --- Cron Endpoint ---

  app.post(
    '/api/cron/tick',
    verifyCronAuth,
    asyncRoute(async (req, res) => {
      const now = req.body?.now ? new Date(req.body.now) : new Date();
      const forceFetch = Boolean(req.body?.forceFetch);
      const trigger = typeof req.body?.trigger === 'string' ? req.body.trigger : 'cron';
      const result = await effectiveOrchestrator.runTick({ now, forceFetch, trigger });
      res.json(result);
    })
  );

  // --- AGY Worker Endpoints ---

  app.get(
    '/api/worker/pending-batches',
    verifyWorkerAuth,
    asyncRoute(async (req, res) => {
      const now = req.query.now ? new Date(String(req.query.now)) : new Date();
      const maxClusters = Number(req.query.maxClusters || req.query.limit || 30);
      const dryRunParam = String(req.query.dryRun || '').trim().toLowerCase();
      const dryRun = dryRunParam === '1' || dryRunParam === 'true';
      const leaseMinutes =
        req.query.leaseMinutes !== undefined && req.query.leaseMinutes !== ''
          ? Number(req.query.leaseMinutes)
          : undefined;

      let catchupTriggered = false;
      if (!dryRun && effectiveOrchestrator && typeof effectiveOrchestrator.runTick === 'function') {
        try {
          const agyHealth = await store.getAgyHealth();
          const lastTickMs = Date.parse(agyHealth?.lastTickAt || '');
          const isStale =
            !Number.isFinite(lastTickMs) || now.getTime() - lastTickMs >= effectiveCatchupStaleMs;
          if (isStale) {
            const catchupRes = await effectiveOrchestrator.runTick({
              now,
              trigger: 'worker_catchup',
              skipDigest: true,
              skipWatchdog: true,
            });
            catchupTriggered = Boolean(catchupRes && !catchupRes.skipped);
          }
        } catch (err) {
          console.warn('[worker] Catch-up ingestion skipped due to error:', err?.message || err);
        }
      }

      const payload = await bridge.getPendingBatches({
        now,
        maxClusters,
        ...(Number.isFinite(leaseMinutes) ? { leaseMinutes } : {}),
        dryRun,
      });

      let digestDispatched = false;
      let digestPeriodKey = null;
      if (
        !dryRun &&
        !payload.shouldRunLlm &&
        effectiveOrchestrator &&
        typeof effectiveOrchestrator.dispatchDueDigestIfReady === 'function'
      ) {
        try {
          const digestRes = await effectiveOrchestrator.dispatchDueDigestIfReady({
            now,
            forceIgnoreWait: true,
          });
          if (digestRes?.dispatched) {
            digestDispatched = true;
            digestPeriodKey = digestRes.periodKey || null;
          }
        } catch (err) {
          console.warn('[worker] Due digest dispatch warning:', err?.message || err);
        }
      }

      res.json({
        ...payload,
        catchupTriggered,
        digestDispatched,
        digestPeriodKey,
      });
    })
  );

  app.post(
    '/api/worker/submit-results',
    verifyWorkerAuth,
    asyncRoute(async (req, res) => {
      const now = req.body?.now ? new Date(req.body.now) : new Date();
      const result = await bridge.submitResults(req.body || {}, { now });

      let digestDispatched = false;
      let digestPeriodKey = null;
      if (!result?.idempotentReplay) {
        await store.addRunLog({
          type: 'agy_submit',
          status: 'ok',
          message: `AGY 分析端回传 ${result.curatedCount} 条精炼情报（消耗 ${result.consumedClusterCount} 组聚类，丢弃低价值 ${result.discardedClusterCount || 0} 组，突发直推 ${result.breakingPushedCount}）`,
          details: {
            batchId: result.batchId || null,
            curatedCount: result.curatedCount,
            consumedClusterCount: result.consumedClusterCount,
            discardedClusterCount: result.discardedClusterCount || 0,
            hasDigestOverview: result.hasDigestOverview,
            breakingPushedCount: result.breakingPushedCount,
            deferredBreakingCount: result.deferredBreakingCount,
            recoveryAlertSent: result.recoveryAlertSent,
          },
          createdAt: now.toISOString(),
        });

        if (
          effectiveOrchestrator &&
          typeof effectiveOrchestrator.dispatchDueDigestIfReady === 'function'
        ) {
          try {
            const digestRes = await effectiveOrchestrator.dispatchDueDigestIfReady({
              now,
              forceIgnoreWait: true,
            });
            if (digestRes?.dispatched) {
              digestDispatched = true;
              digestPeriodKey = digestRes.periodKey || null;
            }
          } catch (err) {
            console.warn('[worker] Post-submit digest dispatch warning:', err?.message || err);
          }
        }
      }

      res.json({
        ...result,
        digestDispatched,
        digestPeriodKey,
      });
    })
  );

  app.post(
    '/api/worker/report-status',
    verifyWorkerAuth,
    asyncRoute(async (req, res) => {
      const now = req.body?.now ? new Date(req.body.now) : new Date();
      const { status, message, resetHint, model, batchId } = req.body || {};
      const result = await bridge.reportStatus(
        { status, message, resetHint, model, batchId },
        { now }
      );
      await store.addRunLog({
        type: 'agy_status',
        status: result.status === 'healthy' ? 'ok' : 'warning',
        message: `AGY 状态上报：${result.status}${message ? `（${String(message).slice(0, 120)}）` : ''}`,
        details: {
          batchId: batchId || null,
          agyStatus: result.status,
          alertSent: result.alertSent,
          releasedClusterCount: result.releasedClusterCount || 0,
          promotedCount: result.promotedCount,
          model: model || null,
        },
        createdAt: now.toISOString(),
      });
      res.json(result);
    })
  );

  app.get(
    '/api/worker/cold-backup/pending-dates',
    verifyWorkerAuth,
    asyncRoute(async (req, res) => {
      const now = req.query.now ? new Date(String(req.query.now)) : new Date();
      const settings = await store.getSettings();
      const todayDateKey = getZonedParts(now, settings.timeZone || 'Asia/Shanghai').dateKey;
      const pendingDates = await store.getPendingBackupDates(todayDateKey);
      res.json({
        ok: true,
        todayDateKey,
        pendingDates,
        dates: pendingDates,
        count: pendingDates.length,
      });
    })
  );

  app.get(
    '/api/worker/cold-backup/export',
    verifyWorkerAuth,
    asyncRoute(async (req, res) => {
      const dateKey = String(req.query.date || req.query.dateKey || '').trim();
      const payload = await buildExportResponse(dateKey);
      res.json(payload);
    })
  );

  app.post(
    '/api/worker/cold-backup/ack',
    verifyWorkerAuth,
    asyncRoute(async (req, res) => {
      const result = await handleBackupAck(req.body || {}, 'agy_cli');
      res.json(result);
    })
  );

  // --- Owner-Only Admin Endpoints ---

  app.use('/api/admin', verifyOwnerAuth);

  app.get(
    '/api/admin/overview',
    asyncRoute(async (_req, res) => {
      const [settings, secrets, agyHealth, sources, pendingClusters, digests, logs] =
        await Promise.all([
          store.getSettings(),
          store.getSecrets(),
          store.getAgyHealth(),
          store.getSources(),
          store.getPendingClusters({ status: 'pending', limit: 200 }),
          store.listDigests(10),
          store.listRunLogs(5),
        ]);

      const now = new Date();
      const nowMs = now.getTime();
      const timeZone = settings.timeZone || 'Asia/Shanghai';
      const todayDateKey = getZonedParts(now, timeZone).dateKey;

      const [todayEvents, pendingBackupDates] = await Promise.all([
        store.getEventsByDate(todayDateKey),
        store.getPendingBackupDates(todayDateKey),
      ]);

      const breakingThreshold = Number(settings.breakingThreshold ?? 8.5);
      const sourcesEnabled = sources.filter((s) => s.enabled !== false).length;
      const sourcesBackoff = sources.filter(
        (s) =>
          s.enabled !== false &&
          ((s.backoffUntil && Date.parse(s.backoffUntil) > nowMs) ||
            Number(s.consecutiveFailures || 0) >= 4)
      ).length;

      const secretsSummary = buildMaskedSecretsResponse(secrets);

      res.json({
        ok: true,
        dateKey: todayDateKey,
        timeZone,
        agyHealth,
        feishuConfigured: isFeishuConfigured(secrets),
        feishuMode: secretsSummary.feishuMode,
        pendingClustersCount: pendingClusters.length,
        pendingClusters: pendingClusters.length,
        pendingBackupDates,
        counts: {
          eventsToday: todayEvents.length,
          breakingToday: todayEvents.filter(
            (e) => Boolean(e.isBreaking) || Number(e.importanceScore ?? 0) >= breakingThreshold
          ).length,
          digestsRecent: digests.length,
          sourcesTotal: sources.length,
          sourcesEnabled,
          sourcesBackoff,
          pendingClustersCount: pendingClusters.length,
          pendingBackupDatesCount: pendingBackupDates.length,
        },
        settings,
        secretsSummary,
        latestRunLog: logs[0] || null,
      });
    })
  );

  app.get(
    '/api/admin/events',
    asyncRoute(async (req, res) => {
      const events = await store.listEvents({
        domain: req.query.domain,
        minScore: req.query.minScore,
        breakingOnly: req.query.breakingOnly ?? req.query.isBreaking,
        starredOnly: req.query.starredOnly ?? req.query.starred,
        curatedBy: req.query.curatedBy,
        dateKey: req.query.dateKey || req.query.date,
        since: req.query.since,
        until: req.query.until,
        q: req.query.q ?? req.query.search,
        sort: req.query.sort,
        limit: req.query.limit ? Number(req.query.limit) : 150,
        offset: req.query.offset ? Number(req.query.offset) : 0,
      });
      res.json({ ok: true, events, count: events.length });
    })
  );

  app.patch(
    '/api/admin/events/:id',
    asyncRoute(async (req, res) => {
      const { id } = req.params;
      const body = req.body || {};
      const patch = {};
      if (body.starred !== undefined) patch.starred = Boolean(body.starred);
      if (typeof body.titleZh === 'string' && body.titleZh.trim()) {
        patch.titleZh = body.titleZh.trim().slice(0, 300);
      }
      if (typeof body.summaryZh === 'string') {
        patch.summaryZh = body.summaryZh.trim().slice(0, 2000);
      }
      if (Array.isArray(body.tags)) {
        patch.tags = body.tags.map((t) => String(t).trim()).filter(Boolean).slice(0, 8);
      }
      if (typeof body.domain === 'string' && VALID_DOMAINS.has(body.domain)) {
        patch.domain = body.domain;
      }
      if (body.importanceScore !== undefined) {
        const score = Number(body.importanceScore);
        if (Number.isFinite(score)) {
          patch.importanceScore = Number(Math.max(1, Math.min(10, score)).toFixed(2));
        }
      }
      if (body.isBreaking !== undefined) patch.isBreaking = Boolean(body.isBreaking);

      const updated = await store.updateEvent(id, patch);
      if (!updated) {
        return res.status(404).json({ error: `Event not found: ${id}` });
      }
      return res.json({ ok: true, event: updated });
    })
  );

  app.get(
    '/api/admin/digests',
    asyncRoute(async (req, res) => {
      const limit = Math.min(100, Math.max(1, Number(req.query.limit || 30)));
      const digests = await store.listDigests(limit);
      res.json({ ok: true, digests, count: digests.length });
    })
  );

  app.post(
    '/api/admin/digests/:id/repush',
    asyncRoute(async (req, res) => {
      const { id } = req.params;
      const result = await effectiveOrchestrator.repushDigest(id);
      if (!result) {
        return res.status(404).json({ error: `Digest not found: ${id}` });
      }
      if (!result.feishuPushed) {
        return res.status(400).json({
          ok: false,
          error: result.errors?.[0] || '飞书推送未完成，请检查 Webhook 配置',
          ...result,
        });
      }
      return res.json({ ok: true, ...result });
    })
  );

  app.get(
    '/api/admin/sources',
    asyncRoute(async (_req, res) => {
      const sources = await store.getSources();
      res.json({ ok: true, sources, count: sources.length, domains: DOMAINS });
    })
  );

  app.post(
    '/api/admin/sources',
    asyncRoute(async (req, res) => {
      const body = req.body || {};
      const name = String(body.name || '').trim();
      const domain = String(body.domain || 'tech_ai').trim();
      const type = String(body.type || 'rss').trim();

      let url = String(body.url || '').trim();
      const keyword = String(body.keyword || body.query || '').trim();
      if (!url && (type === 'google_news' || keyword)) {
        url = buildGoogleNewsRssUrl(keyword, {
          hl: body.hl || 'en-US',
          gl: body.gl || 'US',
          ceid: body.ceid || 'US:en',
        });
      }

      if (!name) {
        return res.status(400).json({ error: '信源名称不能为空' });
      }
      if (!VALID_DOMAINS.has(domain)) {
        return res.status(400).json({ error: `不支持的领域分类：${domain}` });
      }
      if (!url || !/^https?:\/\//i.test(url)) {
        return res.status(400).json({ error: '请提供有效的 HTTP/HTTPS 信源地址或关键词' });
      }

      const source = await store.upsertSource({
        id: body.id || undefined,
        name: name.slice(0, 200),
        domain,
        type: ['rss', 'hackernews', 'gdelt', 'arxiv', 'google_news'].includes(type) ? type : 'rss',
        url,
        intervalMinutes: Math.max(5, Math.min(1440, Number(body.intervalMinutes || 30))),
        authorityWeight: Math.max(0.1, Math.min(1.0, Number(body.authorityWeight ?? 0.8))),
        language: String(body.language || 'en').slice(0, 32),
        enabled: body.enabled !== false,
        isCustom: true,
      });

      return res.status(201).json({ ok: true, source });
    })
  );

  app.patch(
    '/api/admin/sources/:id',
    asyncRoute(async (req, res) => {
      const { id } = req.params;
      const existingList = await store.getSources();
      const existing = existingList.find((s) => s.id === id);
      if (!existing) {
        return res.status(404).json({ error: `Source not found: ${id}` });
      }

      const body = req.body || {};
      const patch = { id };
      if (body.name !== undefined) patch.name = String(body.name).trim().slice(0, 200);
      if (body.domain !== undefined && VALID_DOMAINS.has(body.domain)) patch.domain = body.domain;
      if (body.url !== undefined && /^https?:\/\//i.test(String(body.url).trim())) {
        patch.url = String(body.url).trim();
      }
      if (body.enabled !== undefined) patch.enabled = Boolean(body.enabled);
      if (body.intervalMinutes !== undefined) {
        patch.intervalMinutes = Math.max(5, Math.min(1440, Number(body.intervalMinutes)));
      }
      if (body.authorityWeight !== undefined) {
        patch.authorityWeight = Math.max(0.1, Math.min(1.0, Number(body.authorityWeight)));
      }
      if (body.language !== undefined) patch.language = String(body.language).slice(0, 32);
      if (body.resetHealth === true) {
        patch.consecutiveFailures = 0;
        patch.backoffUntil = null;
        patch.lastError = null;
      }

      const source = await store.upsertSource(patch);
      return res.json({ ok: true, source });
    })
  );

  app.delete(
    '/api/admin/sources/:id',
    asyncRoute(async (req, res) => {
      const { id } = req.params;
      const result = await store.deleteSource(id);
      if (!result.deleted) {
        return res.status(404).json({ error: `Source not found: ${id}` });
      }
      return res.json({ ok: true, deleted: true, id });
    })
  );

  app.get(
    '/api/admin/rules',
    asyncRoute(async (_req, res) => {
      const rules = await store.getFilterRules();
      res.json({ ok: true, rules });
    })
  );

  app.put(
    '/api/admin/rules',
    asyncRoute(async (req, res) => {
      const body = req.body || {};
      const patch = {};
      if (Array.isArray(body.customKeywords)) {
        patch.customKeywords = body.customKeywords
          .map((s) => String(s).trim())
          .filter(Boolean)
          .slice(0, 200);
      }
      if (Array.isArray(body.customBlacklist)) {
        patch.customBlacklist = body.customBlacklist
          .map((s) => String(s).trim())
          .filter(Boolean)
          .slice(0, 200);
      }
      if (Array.isArray(body.blacklistPatterns)) {
        patch.blacklistPatterns = body.blacklistPatterns;
      }
      if (Array.isArray(body.boostPatterns)) {
        patch.boostPatterns = body.boostPatterns;
      }
      const rules = await store.saveFilterRules(patch);
      res.json({ ok: true, rules });
    })
  );

  app.get(
    '/api/admin/settings',
    asyncRoute(async (_req, res) => {
      const settings = await store.getSettings();
      res.json({ ok: true, settings });
    })
  );

  app.put(
    '/api/admin/settings',
    asyncRoute(async (req, res) => {
      const body = req.body || {};
      const patch = {};
      if (typeof body.timeZone === 'string' && body.timeZone.trim()) {
        patch.timeZone = body.timeZone.trim();
      }
      const hhmmRe = /^\d{2}:\d{2}$/;
      if (typeof body.morningTime === 'string' && hhmmRe.test(body.morningTime)) {
        patch.morningTime = body.morningTime;
      }
      if (typeof body.eveningTime === 'string' && hhmmRe.test(body.eveningTime)) {
        patch.eveningTime = body.eveningTime;
      }
      if (typeof body.quietStart === 'string' && hhmmRe.test(body.quietStart)) {
        patch.quietStart = body.quietStart;
      }
      if (typeof body.quietEnd === 'string' && hhmmRe.test(body.quietEnd)) {
        patch.quietEnd = body.quietEnd;
      }
      if (body.breakingThreshold !== undefined && Number.isFinite(Number(body.breakingThreshold))) {
        patch.breakingThreshold = Math.max(5, Math.min(10, Number(body.breakingThreshold)));
      }
      if (
        body.agyHeartbeatTimeoutMinutes !== undefined &&
        Number.isFinite(Number(body.agyHeartbeatTimeoutMinutes))
      ) {
        patch.agyHeartbeatTimeoutMinutes = Math.max(
          10,
          Math.min(720, Math.round(Number(body.agyHeartbeatTimeoutMinutes)))
        );
      }
      if (
        body.breakingFallbackDelayMinutes !== undefined &&
        Number.isFinite(Number(body.breakingFallbackDelayMinutes))
      ) {
        patch.breakingFallbackDelayMinutes = Math.max(
          5,
          Math.min(120, Math.round(Number(body.breakingFallbackDelayMinutes)))
        );
      }
      if (body.rawRetentionDays !== undefined && Number.isFinite(Number(body.rawRetentionDays))) {
        patch.rawRetentionDays = Math.max(1, Math.min(365, Math.round(Number(body.rawRetentionDays))));
      }
      if (
        body.lowScoreRetentionDays !== undefined &&
        Number.isFinite(Number(body.lowScoreRetentionDays))
      ) {
        patch.lowScoreRetentionDays = Math.max(
          1,
          Math.min(365, Math.round(Number(body.lowScoreRetentionDays)))
        );
      }
      if (
        body.highScoreThreshold !== undefined &&
        Number.isFinite(Number(body.highScoreThreshold))
      ) {
        patch.highScoreThreshold = Math.max(1, Math.min(10, Number(body.highScoreThreshold)));
      }
      if (typeof body.driveFolderId === 'string') patch.driveFolderId = body.driveFolderId.trim();
      if (typeof body.driveFolderUrl === 'string') patch.driveFolderUrl = body.driveFolderUrl.trim();
      if (typeof body.googleClientId === 'string') patch.googleClientId = body.googleClientId.trim();
      if (typeof body.agyMode === 'string' && body.agyMode.trim()) {
        patch.agyMode = body.agyMode.trim();
      }

      const settings = await store.saveSettings(patch);
      clearGoogleClientIdCache();
      res.json({ ok: true, settings });
    })
  );

  app.get(
    '/api/admin/secrets',
    asyncRoute(async (_req, res) => {
      const secrets = await store.getSecrets();
      const masked = buildMaskedSecretsResponse(secrets);
      res.json({
        ok: true,
        ...masked,
        secrets: masked,
      });
    })
  );

  app.put(
    '/api/admin/secrets',
    asyncRoute(async (req, res) => {
      const body = req.body || {};
      const patch = {};

      if (typeof body.feishuMode === 'string') {
        const mode = body.feishuMode.trim().toLowerCase();
        if (mode === 'sdk' || mode === 'webhook') {
          patch.feishuMode = mode;
        }
      }

      if (typeof body.feishuDomain === 'string') {
        const dom = body.feishuDomain.trim().toLowerCase();
        if (dom === 'feishu' || dom === 'lark') {
          patch.feishuDomain = dom;
        }
      }

      if (typeof body.feishuAppId === 'string' && body.feishuAppId.trim()) {
        patch.feishuAppId = body.feishuAppId.trim();
      } else if (body.clearFeishuAppId === true) {
        patch.feishuAppId = '';
      }

      if (typeof body.feishuAppSecret === 'string' && body.feishuAppSecret.trim()) {
        patch.feishuAppSecret = body.feishuAppSecret.trim();
      } else if (body.clearFeishuAppSecret === true) {
        patch.feishuAppSecret = '';
      }

      if (typeof body.feishuReceiveId === 'string' && body.feishuReceiveId.trim()) {
        patch.feishuReceiveId = body.feishuReceiveId.trim();
      } else if (body.clearFeishuReceiveId === true) {
        patch.feishuReceiveId = '';
      }

      if (typeof body.feishuReceiveIdType === 'string' && body.feishuReceiveIdType.trim()) {
        const candidateType = body.feishuReceiveIdType.trim().toLowerCase();
        if (VALID_RECEIVE_ID_TYPES.has(candidateType)) {
          patch.feishuReceiveIdType = candidateType;
        }
      } else if (patch.feishuReceiveId) {
        patch.feishuReceiveIdType = inferReceiveIdType(patch.feishuReceiveId);
      }

      if (typeof body.feishuWebhookUrl === 'string' && body.feishuWebhookUrl.trim()) {
        const url = body.feishuWebhookUrl.trim();
        if (!/^https?:\/\//i.test(url)) {
          return res.status(400).json({ error: '无效的飞书 Webhook URL' });
        }
        patch.feishuWebhookUrl = url;
      } else if (body.clearFeishuWebhook === true) {
        patch.feishuWebhookUrl = '';
      }

      const incomingFeishuSecret =
        body.feishuSigningSecret !== undefined ? body.feishuSigningSecret : body.feishuSecret;
      if (typeof incomingFeishuSecret === 'string' && incomingFeishuSecret.trim()) {
        patch.feishuSecret = incomingFeishuSecret.trim();
        patch.feishuSigningSecret = incomingFeishuSecret.trim();
      } else if (body.clearFeishuSecret === true || body.clearFeishuSigningSecret === true) {
        patch.feishuSecret = '';
        patch.feishuSigningSecret = '';
      }

      if (typeof body.googleClientId === 'string') {
        patch.googleClientId = body.googleClientId.trim();
      }

      const updated = await store.saveSecrets(patch);
      clearGoogleClientIdCache();
      const masked = buildMaskedSecretsResponse(updated);
      return res.json({
        ok: true,
        ...masked,
        secrets: masked,
      });
    })
  );

  app.post(
    '/api/admin/secrets/rotate-tokens',
    asyncRoute(async (req, res) => {
      const body = req.body || {};
      const target = String(body.target || '').toLowerCase();
      const rotateCron =
        body.rotateCron === true ||
        target === 'cron' ||
        target === 'both' ||
        (!target && body.rotateCron === undefined && body.rotateWorker === undefined);
      const rotateWorker =
        body.rotateWorker === true ||
        target === 'worker' ||
        target === 'both' ||
        (!target && body.rotateCron === undefined && body.rotateWorker === undefined);

      const patch = {};
      let newCronSecret = null;
      let newWorkerSecret = null;

      if (rotateCron) {
        newCronSecret = crypto.randomBytes(24).toString('hex');
        patch.cronSecret = newCronSecret;
      }
      if (rotateWorker) {
        newWorkerSecret = crypto.randomBytes(24).toString('hex');
        patch.workerSecret = newWorkerSecret;
      }

      const updated = await store.saveSecrets(patch);
      const masked = buildMaskedSecretsResponse(updated);

      res.json({
        ok: true,
        cronSecret: newCronSecret,
        workerSecret: newWorkerSecret,
        ...masked,
        secrets: masked,
      });
    })
  );

  app.get(
    '/api/admin/logs',
    asyncRoute(async (req, res) => {
      const limit = Math.min(200, Math.max(1, Number(req.query.limit || 60)));
      const logs = await store.listRunLogs(limit);
      res.json({ ok: true, logs, count: logs.length });
    })
  );

  app.get(
    '/api/admin/backups',
    asyncRoute(async (req, res) => {
      const limit = Math.min(180, Math.max(1, Number(req.query.limit || 60)));
      const settings = await store.getSettings();
      const todayDateKey = getZonedParts(new Date(), settings.timeZone || 'Asia/Shanghai').dateKey;
      const [backups, pendingDates] = await Promise.all([
        store.listColdBackups(limit),
        store.getPendingBackupDates(todayDateKey),
      ]);
      res.json({
        ok: true,
        todayDateKey,
        backups,
        pendingDates,
        pendingBackupDates: pendingDates,
      });
    })
  );

  app.get(
    '/api/admin/backups/export',
    asyncRoute(async (req, res) => {
      const dateKey = String(req.query.date || req.query.dateKey || '').trim();
      const payload = await buildExportResponse(dateKey);
      res.json(payload);
    })
  );

  app.post(
    '/api/admin/backups/ack',
    asyncRoute(async (req, res) => {
      const result = await handleBackupAck(req.body || {}, 'browser_gsi');
      res.json(result);
    })
  );

  app.post(
    '/api/admin/feishu/chats',
    asyncRoute(async (req, res) => {
      const body = req.body || {};
      const secrets = await store.getSecrets();
      const savedDelivery = buildFeishuDeliveryConfig(secrets);

      const appId = String(body.appId ?? body.feishuAppId ?? '').trim() || savedDelivery.appId;
      const appSecret =
        String(body.appSecret ?? body.feishuAppSecret ?? '').trim() || savedDelivery.appSecret;
      const rawDomain = String(body.domain ?? body.feishuDomain ?? savedDelivery.domain ?? 'feishu')
        .trim()
        .toLowerCase();
      const domain = rawDomain === 'lark' ? 'lark' : 'feishu';
      const pageSize = Math.min(100, Math.max(1, Number(body.pageSize || 50)));

      if (!notifier.clientImpl && (!appId || !appSecret)) {
        return res.status(400).json({
          ok: false,
          chats: [],
          code: null,
          error: '缺少飞书 App ID 或 App Secret，请先填写或保存自建应用凭证。',
        });
      }

      const result = await listFeishuChatsImpl({
        appId,
        appSecret,
        domain,
        pageSize,
        ...(notifier.clientImpl ? { clientImpl: notifier.clientImpl } : {}),
      });

      if (!result || result.ok === false) {
        return res.status(502).json({
          ok: false,
          chats: [],
          code: result?.code ?? null,
          msg: result?.msg || '',
          error: result?.error || '拉取机器人所在群聊列表失败',
        });
      }

      return res.json({
        ok: true,
        chats: Array.isArray(result.chats) ? result.chats : [],
        code: result.code ?? 0,
        msg: result.msg || 'ok',
        error: null,
      });
    })
  );

  app.post(
    '/api/admin/test-feishu',
    asyncRoute(async (req, res) => {
      const body = req.body || {};
      const secrets = await store.getSecrets();
      const savedDelivery = buildFeishuDeliveryConfig(secrets);

      const draftModeRaw = String(body.mode ?? body.feishuMode ?? '').trim().toLowerCase();
      const draftDomainRaw = String(body.domain ?? body.feishuDomain ?? '').trim().toLowerCase();
      const draftAppId = String(body.appId ?? body.feishuAppId ?? '').trim();
      const draftAppSecret = String(body.appSecret ?? body.feishuAppSecret ?? '').trim();
      const draftReceiveId = String(body.receiveId ?? body.feishuReceiveId ?? '').trim();
      const draftReceiveIdType = String(body.receiveIdType ?? body.feishuReceiveIdType ?? '')
        .trim()
        .toLowerCase();
      const draftWebhookUrl = String(body.webhookUrl ?? body.feishuWebhookUrl ?? '').trim();
      const draftSecret = String(
        body.secret ?? body.feishuSigningSecret ?? body.feishuSecret ?? ''
      ).trim();

      const mode =
        draftModeRaw === 'sdk' || draftModeRaw === 'webhook'
          ? draftModeRaw
          : draftWebhookUrl && !draftAppId
            ? 'webhook'
            : draftAppId
              ? 'sdk'
              : savedDelivery.mode;

      const receiveId = draftReceiveId || savedDelivery.receiveId;
      const receiveIdType = VALID_RECEIVE_ID_TYPES.has(draftReceiveIdType)
        ? draftReceiveIdType
        : draftReceiveId
          ? inferReceiveIdType(draftReceiveId)
          : savedDelivery.receiveIdType;

      const deliveryConfig = {
        mode,
        domain:
          draftDomainRaw === 'lark'
            ? 'lark'
            : draftDomainRaw === 'feishu'
              ? 'feishu'
              : savedDelivery.domain,
        appId: draftAppId || savedDelivery.appId,
        appSecret: draftAppSecret || savedDelivery.appSecret,
        receiveId,
        receiveIdType,
        webhookUrl: draftWebhookUrl || savedDelivery.webhookUrl,
        secret: draftSecret || savedDelivery.secret,
      };

      const configured =
        isFeishuConfigured(deliveryConfig) ||
        (mode === 'sdk' && Boolean(notifier.clientImpl && deliveryConfig.receiveId));

      if (!configured) {
        return res.status(400).json({
          ok: false,
          mode,
          messageId: null,
          error:
            mode === 'webhook'
              ? '尚未配置飞书 Webhook 地址，请先填写并保存后再测试。'
              : '飞书官方应用 SDK 配置不完整，请填写 App ID、App Secret 与接收目标 ID（群聊 chat_id / open_id / 邮箱）。',
        });
      }

      const card = buildTestCardImpl({
        consoleUrl: resolveRequestOrigin(req) || getConsoleUrl(),
        mode,
      });

      const result = await sendCardImpl({
        ...deliveryConfig,
        ...(notifier.clientImpl ? { clientImpl: notifier.clientImpl } : {}),
        card,
      });

      if (result && result.ok === false) {
        return res.status(502).json({
          ok: false,
          mode: result.mode || mode,
          messageId: null,
          code: result.code ?? null,
          error: result.error || '飞书测试卡片发送失败',
          result,
        });
      }

      return res.json({
        ok: true,
        mode: result?.mode || mode,
        messageId: result?.messageId || null,
        code: result?.code ?? 0,
        error: null,
        result,
      });
    })
  );

  app.post(
    '/api/admin/run-now',
    asyncRoute(async (req, res) => {
      const forceFetch = req.body?.forceFetch !== false;
      const result = await effectiveOrchestrator.runTick({
        now: req.body?.now ? new Date(req.body.now) : new Date(),
        forceFetch,
        trigger: 'manual',
      });
      res.json(result);
    })
  );

  app.post(
    '/api/admin/push-digest-now',
    asyncRoute(async (req, res) => {
      const result = await effectiveOrchestrator.pushDigestNow({
        now: req.body?.now ? new Date(req.body.now) : new Date(),
        slot: req.body?.slot,
        promotePending: req.body?.promotePending === true,
        trigger: 'manual_digest',
      });
      res.json({ ok: true, ...result });
    })
  );

  app.get(
    '/api/admin/export',
    asyncRoute(async (req, res) => {
      const format = String(req.query.format || 'json').toLowerCase();
      const [settings, rules, sources, events, digests, backups] = await Promise.all([
        store.getSettings(),
        store.getFilterRules(),
        store.getSources(),
        store.listEvents({ limit: 1000 }),
        store.listDigests(60),
        store.listColdBackups(90),
      ]);
      const dateKey = getZonedParts(new Date(), settings.timeZone || 'Asia/Shanghai').dateKey;

      if (format === 'markdown' || format === 'md') {
        const sections = [
          formatDigestsMarkdown(dateKey, digests),
          '',
          `# 近期精炼情报汇总（共 ${events.length} 条）`,
          '',
          ...events.map((ev, idx) => {
            const score = Number(ev.importanceScore ?? ev.algoScore ?? 5).toFixed(1);
            const links = (ev.sources || [])
              .filter((s) => s?.url)
              .map((s) => `[${s.sourceName || '原文'}](${s.url})`)
              .join(' · ');
            return `${idx + 1}. **[${score}] ${ev.titleZh || ev.algoTitle || ''}** (${ev.dateKey || ''})\n   - ${ev.summaryZh || ev.algoSummary || ''}${links ? `\n   - 信源：${links}` : ''}`;
          }),
        ];
        res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
        res.setHeader(
          'Content-Disposition',
          `attachment; filename="global-pulse-export-${dateKey}.md"`
        );
        return res.send(sections.join('\n'));
      }

      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="global-pulse-export-${dateKey}.json"`
      );
      return res.json({
        exportedAt: new Date().toISOString(),
        dateKey,
        settings,
        rules,
        sources,
        events,
        digests,
        coldBackups: backups,
      });
    })
  );

  // Unknown API routes return clean JSON 404
  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'API endpoint not found' });
  });

  // Static Vite build serving & SPA fallback
  if (distDir && fs.existsSync(distDir)) {
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      const indexPath = path.join(distDir, 'index.html');
      if (fs.existsSync(indexPath)) {
        return res.sendFile(indexPath);
      }
      return res.status(404).send('Not Found');
    });
  }

  // Express error handler
  app.use((err, _req, res, _next) => {
    if (err?.code === 8 || /RESOURCE_EXHAUSTED/i.test(String(err?.message || ''))) {
      console.error('[server] Firestore quota exhausted:', err?.message || err);
      return res.status(503).json({
        ok: false,
        code: 'QUOTA_EXHAUSTED',
        error: '数据库每日免费读取额度已用尽，将于太平洋时间 00:00（北京时间 16:00）自动重置。',
      });
    }
    const status = Number(err?.statusCode || err?.status || 500);
    const message =
      err?.type === 'entity.parse.failed'
        ? 'Invalid JSON request body'
        : err?.message || 'Internal Server Error';
    if (status >= 500) {
      console.error('[server] Error:', err);
    }
    return res.status(status).json({ error: message });
  });

  return app;
}

const isDirectExecution =
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isDirectExecution) {
  const store = createFirestoreStore();
  const app = createApp({ store });
  const host = process.env.K_SERVICE ? '0.0.0.0' : '127.0.0.1';
  const port = Number(process.env.PORT || 8080);

  app.listen(port, host, () => {
    console.log(`Global Pulse Sentinel listening on http://localhost:${port}`);
    store.ensureSeeded().catch((err) => {
      console.warn('[server] Deferred initial seeding warning:', err?.message || err);
    });
  });
}
