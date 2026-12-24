import crypto from 'node:crypto';
import {
  buildBreakingCard,
  buildQuotaAlertCard,
  isFeishuConfigured,
  sendFeishuCard,
} from '../push/feishuNotifier.js';
import { DOMAINS } from '../sources/defaultSources.js';
import { buildFeishuDeliveryConfig } from '../storage/firestoreStore.js';
import {
  getActiveDigestSlot,
  getZonedParts,
  isWithinQuietHours,
} from '../utils/time.js';

const VALID_DOMAINS = new Set(Object.keys(DOMAINS));

function parseHHMMToMinutes(hhmm, fallbackMinutes) {
  if (typeof hhmm !== 'string' || !hhmm.includes(':')) return fallbackMinutes;
  const [hStr, mStr] = hhmm.split(':');
  const h = Number(hStr);
  const m = Number(mStr);
  if (!Number.isFinite(h) || !Number.isFinite(m)) return fallbackMinutes;
  return ((h * 60 + m) % 1440 + 1440) % 1440;
}

function isApproachingMinutes(nowMin, targetMin, leadMinutes = 35) {
  const diff = (targetMin - nowMin + 1440) % 1440;
  return diff >= 0 && diff <= leadMinutes;
}

function deterministicEventId(clusterIds) {
  if (!Array.isArray(clusterIds) || clusterIds.length === 0) {
    return `evt_${crypto.randomBytes(8).toString('hex')}`;
  }
  const uniqueSorted = Array.from(new Set(clusterIds.filter(Boolean))).sort();
  if (uniqueSorted.length === 1) {
    return `evt_${uniqueSorted[0]}`;
  }
  const digest = crypto.createHash('sha256').update(uniqueSorted.join('|')).digest('hex').slice(0, 16);
  return `evt_${digest}`;
}

function clampScore(value, fallback = 5) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Number(Math.max(1, Math.min(10, num)).toFixed(2));
}

function mergeSources(lists) {
  const seen = new Map();
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const s of list) {
      if (!s || typeof s !== 'object') continue;
      const key = s.canonicalUrl || s.url || `${s.sourceId || ''}:${s.title || ''}`;
      if (!key || seen.has(key)) continue;
      seen.set(key, s);
    }
  }
  return Array.from(seen.values());
}

export function createAgyBridge({
  store,
  notifier = {},
  getConsoleUrl = () => '',
} = {}) {
  if (!store) {
    throw new Error('createAgyBridge requires a store instance');
  }

  const sendCardImpl = notifier.sendFeishuCard || sendFeishuCard;
  const buildBreakingCardImpl = notifier.buildBreakingCard || buildBreakingCard;
  const buildQuotaAlertCardImpl = notifier.buildQuotaAlertCard || buildQuotaAlertCard;

  async function sendCardIfConfigured(card) {
    const secrets = await store.getSecrets();
    if (!isFeishuConfigured(secrets)) {
      return { sent: false, skipped: true, reason: 'feishu_not_configured' };
    }
    const deliveryConfig = buildFeishuDeliveryConfig(secrets);
    const response = await sendCardImpl({
      ...deliveryConfig,
      ...(notifier.clientImpl ? { clientImpl: notifier.clientImpl } : {}),
      card,
    });
    if (response && typeof response === 'object' && response.ok === false) {
      return {
        sent: false,
        skipped: false,
        error: response.error || 'Feishu delivery failed',
        response,
      };
    }
    return { sent: true, response };
  }

  async function detectDigestOverviewTarget(now, settings) {
    const timeZone = settings.timeZone || 'Asia/Shanghai';
    const morningTime = settings.morningTime || '08:00';
    const eveningTime = settings.eveningTime || '20:00';

    const active = getActiveDigestSlot(now, {
      timeZone,
      morningTime,
      eveningTime,
      windowMinutes: 45,
    });

    let candidate = null;
    if (active) {
      candidate = active;
    } else {
      const zoned = getZonedParts(now, timeZone);
      const morningMin = parseHHMMToMinutes(morningTime, 480);
      const eveningMin = parseHHMMToMinutes(eveningTime, 1200);
      if (isApproachingMinutes(zoned.minutesOfDay, morningMin, 35)) {
        candidate = {
          slot: 'morning',
          dateKey: zoned.dateKey,
          periodKey: `${zoned.dateKey}-morning`,
        };
      } else if (isApproachingMinutes(zoned.minutesOfDay, eveningMin, 35)) {
        candidate = {
          slot: 'evening',
          dateKey: zoned.dateKey,
          periodKey: `${zoned.dateKey}-evening`,
        };
      }
    }

    if (!candidate) return null;
    const existing = await store.getDigestByPeriodKey(candidate.periodKey);
    if (existing) return null;
    return candidate;
  }

  async function dispatchBreakingCandidates(events, { now = new Date(), settings, maxPerCall = 5 } = {}) {
    const activeSettings = settings || (await store.getSettings());
    const nowIso = now.toISOString();
    const breakingThreshold = Number(activeSettings.breakingThreshold ?? 8.5);
    const quiet = isWithinQuietHours(now, {
      timeZone: activeSettings.timeZone || 'Asia/Shanghai',
      start: activeSettings.quietStart || '23:30',
      end: activeSettings.quietEnd || '07:30',
    });

    const candidates = (events || []).filter(
      (ev) =>
        ev &&
        !ev.breakingPushed &&
        !ev.deferredToMorning &&
        (Boolean(ev.isBreaking) || Number(ev.importanceScore ?? ev.algoScore ?? 0) >= breakingThreshold)
    );

    let pushedCount = 0;
    let deferredCount = 0;
    const errors = [];

    for (const ev of candidates.slice(0, maxPerCall)) {
      if (quiet) {
        await store.updateEvent(ev.id, {
          deferredToMorning: true,
          deferredAt: nowIso,
        });
        deferredCount += 1;
        continue;
      }

      try {
        const card = buildBreakingCardImpl(ev, { consoleUrl: getConsoleUrl() });
        const result = await sendCardIfConfigured(card);
        if (result.sent) {
          await store.updateEvent(ev.id, {
            breakingPushed: true,
            breakingPushedAt: nowIso,
          });
          pushedCount += 1;
        }
      } catch (err) {
        errors.push({ eventId: ev.id, error: err?.message || String(err) });
      }
    }

    return { pushedCount, deferredCount, quiet, errors };
  }

  async function getPendingBatches({ now = new Date(), maxClusters = 30 } = {}) {
    const nowDate = now instanceof Date ? now : new Date(now);
    const nowIso = nowDate.toISOString();
    const settings = await store.getSettings();
    const timeZone = settings.timeZone || 'Asia/Shanghai';
    const zoned = getZonedParts(nowDate, timeZone);

    await store.saveAgyHealth({ lastHeartbeatAt: nowIso });

    const limit = Math.min(100, Math.max(1, Number(maxClusters || 30)));
    const clusters = await store.getPendingClusters({ status: 'pending', limit });

    const overviewTarget = await detectDigestOverviewTarget(nowDate, settings);
    const needsDigestOverview = Boolean(overviewTarget);

    let recentCuratedEvents = [];
    if (needsDigestOverview) {
      const sinceIso = new Date(nowDate.getTime() - 14 * 60 * 60 * 1000).toISOString();
      const recent = await store.listEvents({
        since: sinceIso,
        limit: 40,
        sort: 'score',
      });
      recentCuratedEvents = recent.map((e) => ({
        id: e.id,
        domain: e.domain,
        titleZh: e.titleZh || e.algoTitle,
        summaryZh: String(e.summaryZh || e.algoSummary || '').slice(0, 260),
        importanceScore: e.importanceScore,
        isBreaking: Boolean(e.isBreaking),
        curatedBy: e.curatedBy,
      }));
    }

    const compactClusters = clusters.map((c) => ({
      id: c.id || c.clusterId,
      clusterId: c.clusterId || c.id,
      domain: c.domain,
      algoScore: c.algoScore,
      algoTitle: c.algoTitle,
      algoSummary: c.algoSummary,
      fastTrackBreaking: Boolean(c.fastTrackBreaking),
      boostSignals: Array.isArray(c.boostSignals) ? c.boostSignals : [],
      tags: Array.isArray(c.tags) ? c.tags : [],
      publishedAt: c.publishedAt || c.createdAt,
      createdAt: c.createdAt,
      sourceCount: Array.isArray(c.sources) ? c.sources.length : 0,
      sources: (c.sources || []).slice(0, 6).map((s) => ({
        sourceId: s.sourceId,
        sourceName: s.sourceName,
        title: s.title,
        url: s.canonicalUrl || s.url,
        snippet: String(s.snippet || '').slice(0, 220),
        publishedAt: s.publishedAt,
        authorityWeight: s.authorityWeight,
      })),
    }));

    return {
      generatedAt: nowIso,
      timeZone,
      dateKey: zoned.dateKey,
      pendingCount: compactClusters.length,
      clusters: compactClusters,
      needsDigestOverview,
      targetDigestSlot: overviewTarget?.slot || null,
      targetPeriodKey: overviewTarget?.periodKey || null,
      recentEvents: recentCuratedEvents,
      recentCuratedEvents,
      breakingThreshold: Number(settings.breakingThreshold ?? 8.5),
      domains: DOMAINS,
      instructions:
        '请将 pending clusters 合并去重并精炼为高质量中文智库情报条目（titleZh、summaryZh、importanceScore 1-10、tags、isBreaking）；若 needsDigestOverview 为 true，请同时生成 digestOverviewZh（120-240字全球核心脉络综述）。',
    };
  }

  async function promotePendingToAlgoFallback({
    clusters,
    now = new Date(),
    reason = 'algo_fallback',
  } = {}) {
    const nowDate = now instanceof Date ? now : new Date(now);
    const nowIso = nowDate.toISOString();
    const targetClusters =
      Array.isArray(clusters) ? clusters : await store.getPendingClusters({ status: 'pending', limit: 100 });

    if (targetClusters.length === 0) {
      return { promotedCount: 0, events: [] };
    }

    const settings = await store.getSettings();
    const timeZone = settings.timeZone || 'Asia/Shanghai';
    const breakingThreshold = Number(settings.breakingThreshold ?? 8.5);
    const defaultDateKey = getZonedParts(nowDate, timeZone).dateKey;

    const fallbackEvents = targetClusters.map((cluster) => {
      const score = clampScore(cluster.algoScore, 5);
      const sources = Array.isArray(cluster.sources) ? cluster.sources : [];
      const firstSource = sources[0] || {};
      const publishedAt =
        cluster.publishedAt || firstSource.publishedAt || cluster.createdAt || nowIso;

      return {
        id: deterministicEventId([cluster.id]),
        clusterIds: [cluster.id],
        domain: VALID_DOMAINS.has(cluster.domain) ? cluster.domain : 'tech_ai',
        titleZh: cluster.algoTitle || firstSource.title || '全球重点情报',
        algoTitle: cluster.algoTitle || firstSource.title || '全球重点情报',
        summaryZh: cluster.algoSummary || firstSource.snippet || '',
        algoSummary: cluster.algoSummary || firstSource.snippet || '',
        importanceScore: score,
        algoScore: score,
        curatedBy: 'algo_fallback',
        fallbackReason: reason,
        isBreaking: Boolean(cluster.fastTrackBreaking) || score >= breakingThreshold,
        sources,
        tags: Array.isArray(cluster.tags) ? cluster.tags : [],
        publishedAt,
        dateKey: cluster.dateKey || defaultDateKey,
      };
    });

    const upserted = await store.upsertEvents(fallbackEvents);
    await store.updatePendingClusters(
      targetClusters.map((c) => c.id),
      {
        status: 'fallback_promoted',
        fallbackReason: reason,
        promotedAt: nowIso,
      }
    );

    return {
      promotedCount: upserted.length,
      events: upserted,
    };
  }

  async function submitResults(payload = {}, { now = new Date() } = {}) {
    if (!payload || typeof payload !== 'object') {
      throw new Error('Invalid submission payload');
    }

    const nowDate = now instanceof Date ? now : new Date(now);
    const nowIso = nowDate.toISOString();
    const settings = await store.getSettings();
    const prevHealth = await store.getAgyHealth();
    const timeZone = settings.timeZone || 'Asia/Shanghai';
    const breakingThreshold = Number(settings.breakingThreshold ?? 8.5);
    const defaultDateKey = getZonedParts(nowDate, timeZone).dateKey;

    const rawEvents = Array.isArray(payload.events) ? payload.events : [];
    const allKnownClusters = await store.getPendingClusters({ status: 'all', limit: 500 });
    const clusterById = new Map(allKnownClusters.map((c) => [c.id, c]));

    const consumedClusterIds = new Set([
      ...(Array.isArray(payload.consumedClusterIds) ? payload.consumedClusterIds.filter(Boolean) : []),
      ...(Array.isArray(payload.clusterIdsConsumed) ? payload.clusterIdsConsumed.filter(Boolean) : []),
    ]);

    const normalizedEvents = [];
    for (const item of rawEvents) {
      if (!item || typeof item !== 'object') continue;

      const clusterIds = Array.from(
        new Set(
          [
            ...(Array.isArray(item.clusterIds) ? item.clusterIds : []),
            ...(item.clusterId ? [item.clusterId] : []),
          ].filter(Boolean)
        )
      );
      for (const cid of clusterIds) consumedClusterIds.add(cid);

      const matchedClusters = clusterIds.map((cid) => clusterById.get(cid)).filter(Boolean);
      const firstCluster = matchedClusters[0];

      const mergedSources = mergeSources([
        ...matchedClusters.map((c) => c.sources || []),
        Array.isArray(item.sources) ? item.sources : [],
      ]);

      const maxAlgoScore = matchedClusters.reduce(
        (acc, c) => Math.max(acc, Number(c.algoScore ?? 0)),
        0
      );

      const importanceScore = clampScore(item.importanceScore, maxAlgoScore || 6);
      const domain = VALID_DOMAINS.has(item.domain)
        ? item.domain
        : VALID_DOMAINS.has(firstCluster?.domain)
          ? firstCluster.domain
          : 'tech_ai';

      const titleZh = String(
        item.titleZh || item.title || firstCluster?.algoTitle || mergedSources[0]?.title || ''
      ).trim();
      const summaryZh = String(
        item.summaryZh || item.summary || firstCluster?.algoSummary || mergedSources[0]?.snippet || ''
      ).trim();

      if (!titleZh) continue;

      const tags = Array.isArray(item.tags)
        ? item.tags.map((t) => String(t).trim()).filter(Boolean).slice(0, 8)
        : Array.isArray(firstCluster?.tags)
          ? firstCluster.tags.slice(0, 8)
          : [];

      const publishedAt =
        item.publishedAt ||
        firstCluster?.publishedAt ||
        mergedSources[0]?.publishedAt ||
        firstCluster?.createdAt ||
        nowIso;

      normalizedEvents.push({
        id: item.id || deterministicEventId(clusterIds),
        clusterIds,
        domain,
        titleZh,
        algoTitle: firstCluster?.algoTitle || titleZh,
        summaryZh,
        algoSummary: firstCluster?.algoSummary || summaryZh,
        importanceScore,
        algoScore: maxAlgoScore || importanceScore,
        curatedBy: 'agy',
        isBreaking: Boolean(item.isBreaking) || importanceScore >= breakingThreshold,
        sources: mergedSources,
        tags,
        publishedAt,
        dateKey: item.dateKey || firstCluster?.dateKey || defaultDateKey,
      });
    }

    const upserted = normalizedEvents.length > 0 ? await store.upsertEvents(normalizedEvents) : [];

    const consumedList = Array.from(consumedClusterIds);
    if (consumedList.length > 0) {
      await store.updatePendingClusters(consumedList, {
        status: 'curated',
        curatedAt: nowIso,
      });
    }

    const overviewText = String(payload.digestOverviewZh || payload.overviewZh || '').trim();
    const overviewPatch = overviewText
      ? {
          pendingOverview: {
            overviewZh: overviewText,
            slot: payload.targetDigestSlot || null,
            periodKey: payload.targetPeriodKey || null,
            generatedAt: nowIso,
          },
        }
      : {};

    const wasDegraded =
      Boolean(prevHealth.alertSentForWindow) ||
      prevHealth.status === 'quota_exhausted' ||
      prevHealth.status === 'offline' ||
      prevHealth.status === 'error';

    const nextHealth = await store.saveAgyHealth({
      status: 'healthy',
      lastHeartbeatAt: nowIso,
      lastSuccessAt: nowIso,
      lastErrorMessage: null,
      resetHint: null,
      model: payload.model || prevHealth.model || null,
      alertSentForWindow: false,
      alertSentAt: null,
      ...overviewPatch,
    });

    let recoveryAlertSent = false;
    if (wasDegraded) {
      try {
        const card = buildQuotaAlertCardImpl(
          {
            status: 'healthy',
            previousStatus: prevHealth.status,
            recoveredAt: nowIso,
            curatedCount: upserted.length,
            message: 'AGY 订阅分析端已恢复正常，已自动切回深度语义精炼与跨源综合模式。',
          },
          { consoleUrl: getConsoleUrl() }
        );
        const res = await sendCardIfConfigured(card);
        recoveryAlertSent = Boolean(res.sent);
      } catch {
        recoveryAlertSent = false;
      }
    }

    const breakingDispatch = await dispatchBreakingCandidates(upserted, {
      now: nowDate,
      settings,
    });

    return {
      ok: true,
      curatedCount: upserted.length,
      events: upserted,
      consumedClusterCount: consumedList.length,
      hasDigestOverview: Boolean(overviewText),
      recoveryAlertSent,
      breakingPushedCount: breakingDispatch.pushedCount,
      deferredBreakingCount: breakingDispatch.deferredCount,
      health: nextHealth,
    };
  }

  async function reportStatus(
    { status = 'error', message = '', resetHint = '', model = null } = {},
    { now = new Date() } = {}
  ) {
    const nowDate = now instanceof Date ? now : new Date(now);
    const nowIso = nowDate.toISOString();
    const prevHealth = await store.getAgyHealth();
    const settings = await store.getSettings();

    if (status === 'healthy') {
      const wasDegraded =
        Boolean(prevHealth.alertSentForWindow) ||
        prevHealth.status === 'quota_exhausted' ||
        prevHealth.status === 'offline' ||
        prevHealth.status === 'error';

      const nextHealth = await store.saveAgyHealth({
        status: 'healthy',
        lastHeartbeatAt: nowIso,
        lastErrorMessage: null,
        resetHint: null,
        model: model || prevHealth.model || null,
        alertSentForWindow: false,
        alertSentAt: null,
      });

      let recoveryAlertSent = false;
      if (wasDegraded) {
        try {
          const card = buildQuotaAlertCardImpl(
            {
              status: 'healthy',
              previousStatus: prevHealth.status,
              recoveredAt: nowIso,
              message: message || 'AGY 订阅分析端心跳已恢复正常。',
            },
            { consoleUrl: getConsoleUrl() }
          );
          const res = await sendCardIfConfigured(card);
          recoveryAlertSent = Boolean(res.sent);
        } catch {
          recoveryAlertSent = false;
        }
      }

      return {
        ok: true,
        status: 'healthy',
        alertSent: false,
        recoveryAlertSent,
        promotedCount: 0,
        health: nextHealth,
      };
    }

    const normalizedStatus =
      status === 'quota_exhausted' || status === 'offline' ? status : 'error';
    const pendingClusters = await store.getPendingClusters({ status: 'pending', limit: 100 });

    let alertSent = false;
    if (!prevHealth.alertSentForWindow) {
      try {
        const card = buildQuotaAlertCardImpl(
          {
            status: normalizedStatus,
            message:
              message ||
              (normalizedStatus === 'quota_exhausted'
                ? 'AGY 订阅额度已触顶或限流，已自动切换为纯算法双语兜底模式，待额度恢复后将自动接管。'
                : 'AGY 分析端上报异常，已启用算法兜底确保突发与定时简报不中断。'),
            resetHint: resetHint || '',
            model: model || prevHealth.model || '',
            pendingClustersCount: pendingClusters.length,
            pendingCount: pendingClusters.length,
            detectedAt: nowIso,
          },
          { consoleUrl: getConsoleUrl() }
        );
        const res = await sendCardIfConfigured(card);
        alertSent = Boolean(res.sent);
      } catch {
        alertSent = false;
      }
    }

    const nextHealth = await store.saveAgyHealth({
      status: normalizedStatus,
      lastHeartbeatAt: nowIso,
      lastErrorAt: nowIso,
      lastErrorMessage: message || normalizedStatus,
      resetHint: resetHint || prevHealth.resetHint || null,
      model: model || prevHealth.model || null,
      alertSentForWindow: Boolean(prevHealth.alertSentForWindow || alertSent),
      alertSentAt: alertSent ? nowIso : prevHealth.alertSentAt || null,
    });

    const clustersToPromote =
      normalizedStatus === 'quota_exhausted' || normalizedStatus === 'offline'
        ? pendingClusters
        : pendingClusters.filter(
            (c) => Boolean(c.fastTrackBreaking) || Number(c.algoScore ?? 0) >= 7.5
          );

    const promoted = await promotePendingToAlgoFallback({
      clusters: clustersToPromote,
      now: nowDate,
      reason: normalizedStatus,
    });

    const breakingDispatch = await dispatchBreakingCandidates(promoted.events, {
      now: nowDate,
      settings,
    });

    return {
      ok: true,
      status: normalizedStatus,
      alertSent,
      promotedCount: promoted.promotedCount,
      breakingPushedCount: breakingDispatch.pushedCount,
      deferredBreakingCount: breakingDispatch.deferredCount,
      health: nextHealth,
    };
  }

  return {
    getPendingBatches,
    submitResults,
    reportStatus,
    promotePendingToAlgoFallback,
    dispatchBreakingCandidates,
  };
}
