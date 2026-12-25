import { filterSafeToPurge } from '../backup/coldArchiveService.js';
import { fetchDueSources } from '../ingestion/fetcher.js';
import {
  processRawItems,
  reconcileClustersAgainstHistory,
} from '../ingestion/prefilterAndCluster.js';
import {
  buildDigestCards,
  buildQuotaAlertCard,
  hasChineseText,
  isFeishuConfigured,
  sendFeishuCard,
} from '../push/feishuNotifier.js';
import { DOMAINS } from '../sources/defaultSources.js';
import { buildFeishuDeliveryConfig } from '../storage/firestoreStore.js';
import {
  getActiveDigestSlot,
  getZonedParts,
  isWithinQuietHours,
  parseHHMM,
} from '../utils/time.js';
import {
  EMERGENCY_FALLBACK_THRESHOLD,
  createAgyBridge,
} from '../worker/agyBridge.js';

const DOMAIN_ORDER = ['tech_ai', 'geopolitics', 'macro_finance', 'science'];
const LOCK_ID = 'scheduler_lock';
const LOCK_TTL_MS = 4 * 60 * 1000;
const PURGE_CAP_PER_TICK = 200;
export const DIGEST_WINDOW_MINUTES = 120;
const DIGEST_LOCK_ID = 'digest_dispatch_lock';
const DIGEST_LOCK_TTL_MS = 90 * 1000;

function toMs(value) {
  if (!value) return 0;
  if (typeof value === 'number') return value;
  if (value instanceof Date) return value.getTime();
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? 0 : parsed;
}

export function getAgySilenceMs(agyHealth, nowMs = Date.now()) {
  const lastActivityMs = Math.max(
    toMs(agyHealth?.lastHeartbeatAt),
    toMs(agyHealth?.lastSuccessAt)
  );
  return lastActivityMs > 0 ? Math.max(0, nowMs - lastActivityMs) : Infinity;
}

function isAgyChineseEvent(ev) {
  return Boolean(ev && ev.curatedBy === 'agy' && hasChineseText(ev.titleZh || ''));
}

function mergeEventSources(existingSources = [], addedSources = []) {
  const seen = new Map();
  for (const s of [...existingSources, ...addedSources]) {
    if (!s || typeof s !== 'object') continue;
    const key = s.canonicalUrl || s.url || `${s.sourceId || ''}:${s.title || ''}`;
    if (!key || seen.has(key)) continue;
    seen.set(key, s);
  }
  return Array.from(seen.values());
}

function buildAlgoExecutiveOverview({ slot, grouped, overnightBreaking = [], totalEvents = 0 }) {
  const slotLabel = slot === 'morning' ? '早报' : '晚报';
  const bullets = [];

  if (overnightBreaking.length > 0) {
    bullets.push(`• 夜间静默时段收录 ${overnightBreaking.length} 条重磅突发，已置顶汇总`);
  }

  for (const domainId of DOMAIN_ORDER) {
    if (bullets.length >= 3) break;
    const items = grouped[domainId] || [];
    if (items.length === 0) continue;
    const top = items[0];
    const meta = DOMAINS[domainId];
    const rawTitle = String(top.titleZh || '').trim();
    if (rawTitle) {
      const shortTitle = rawTitle.length > 22 ? `${rawTitle.slice(0, 21)}…` : rawTitle;
      bullets.push(`• ${meta.label}：${shortTitle}`);
    }
  }

  if (bullets.length === 0) {
    return `• 本期${slotLabel}监测窗口态势平稳，共精选 ${totalEvents} 条中文动态`;
  }

  return bullets.slice(0, 3).join('\n');
}

export function assembleDomainSections(events, { maxPerDomain = 2, maxTotal = 8 } = {}) {
  const grouped = {
    tech_ai: [],
    geopolitics: [],
    macro_finance: [],
    science: [],
  };

  const byDomain = {
    tech_ai: [],
    geopolitics: [],
    macro_finance: [],
    science: [],
  };

  // Strict Chinese-only gate: NEVER put un-translated English algo_fallback items in Feishu digests
  for (const ev of events || []) {
    if (!isAgyChineseEvent(ev)) continue;
    const dom = byDomain[ev.domain] ? ev.domain : 'tech_ai';
    byDomain[dom].push(ev);
  }

  const sortByImpact = (a, b) => {
    const scoreDiff =
      Number(b.importanceScore ?? b.algoScore ?? 0) -
      Number(a.importanceScore ?? a.algoScore ?? 0);
    if (scoreDiff !== 0) return scoreDiff;
    return toMs(b.createdAt) - toMs(a.createdAt);
  };

  const perDomainLimit = Math.max(1, Number(maxPerDomain) || 2);
  const totalLimit = Math.max(1, Number(maxTotal) || 8);

  const candidates = [];
  for (const domainId of DOMAIN_ORDER) {
    byDomain[domainId].sort(sortByImpact);
    const domainTop = byDomain[domainId].slice(0, perDomainLimit);
    domainTop.forEach((ev, rank) => {
      candidates.push({ domainId, rank, ev });
    });
  }

  // Round-robin rank 0 first for balanced multi-domain coverage, then highest score up to maxTotal
  candidates.sort((a, b) => {
    if (a.rank !== b.rank) return a.rank - b.rank;
    return sortByImpact(a.ev, b.ev);
  });

  let pickedTotal = 0;
  for (const { domainId, ev } of candidates) {
    if (pickedTotal >= totalLimit) break;
    if (grouped[domainId].length >= perDomainLimit) continue;
    grouped[domainId].push(ev);
    pickedTotal += 1;
  }

  return grouped;
}

function computeOldestLagDays(pendingDates, todayDateKey) {
  if (!Array.isArray(pendingDates) || pendingDates.length === 0) return 0;
  const oldest = pendingDates[0];
  const oldestMs = Date.parse(`${oldest}T00:00:00Z`);
  const todayMs = Date.parse(`${todayDateKey}T00:00:00Z`);
  if (!Number.isFinite(oldestMs) || !Number.isFinite(todayMs)) return pendingDates.length;
  return Math.max(pendingDates.length, Math.floor((todayMs - oldestMs) / (24 * 60 * 60 * 1000)));
}

export function createOrchestrator({
  store,
  fetchDueSourcesImpl = fetchDueSources,
  notifier = {},
  agyBridge,
  getConsoleUrl = () => '',
} = {}) {
  if (!store) {
    throw new Error('createOrchestrator requires a store instance');
  }

  const bridge = agyBridge || createAgyBridge({ store, notifier, getConsoleUrl });
  const sendCardImpl = notifier.sendFeishuCard || sendFeishuCard;
  const buildDigestCardsImpl = notifier.buildDigestCards || buildDigestCards;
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

  async function assembleAndSendDigest({
    slot,
    dateKey,
    periodKey,
    now,
    settings,
    sources,
    agyHealth,
  }) {
    const nowDate = now instanceof Date ? now : new Date(now);
    const nowMs = nowDate.getTime();
    const nowIso = nowDate.toISOString();
    const sinceIso = new Date(nowMs - 14 * 60 * 60 * 1000).toISOString();
    const emergencyFallbackThreshold = Number(
      settings?.emergencyFallbackThreshold ?? EMERGENCY_FALLBACK_THRESHOLD
    );

    const [recentEvents, overnightBreakingRaw, rawBatchesToday, pendingBackupDates, activePending] =
      await Promise.all([
        store.listEvents({ since: sinceIso, limit: 300, sort: 'score' }),
        slot === 'morning' ? store.getOvernightDeferredEvents() : Promise.resolve([]),
        store.getRawBatchesByDate(dateKey, { metadataOnly: true }),
        store.getPendingBackupDates(dateKey),
        store.getPendingClusters({ status: ['pending', 'leased'], limit: 200 }),
      ]);

    const pendingCount = activePending.length;

    // Morning overnight breaking: AGY Chinese events + >= 9.0 emergency fallback events (Top 3 for narrow screen)
    const eligibleOvernight =
      slot === 'morning'
        ? overnightBreakingRaw
            .filter(
              (ev) =>
                isAgyChineseEvent(ev) ||
                Number(ev.importanceScore ?? ev.algoScore ?? 0) >= emergencyFallbackThreshold
            )
            .sort(
              (a, b) =>
                Number(b.importanceScore ?? b.algoScore ?? 0) -
                Number(a.importanceScore ?? a.algoScore ?? 0)
            )
        : [];
    const overnightBreaking = eligibleOvernight.slice(0, 3);

    const grouped = assembleDomainSections(recentEvents, { maxPerDomain: 2, maxTotal: 8 });
    const includedEvents = DOMAIN_ORDER.flatMap((d) => grouped[d]);
    const totalEvents = includedEvents.length;

    const totalIngested = rawBatchesToday.reduce(
      (sum, batch) => sum + Number(batch.itemCount ?? batch.items?.length ?? 0),
      0
    );

    // Determine whether AGY provided a fresh pendingOverview (<= 90 min old)
    let overviewZh = '';
    let usedAgyOverview = false;
    const pendingOverview = agyHealth?.pendingOverview;
    if (
      totalEvents > 0 &&
      pendingOverview &&
      typeof pendingOverview.overviewZh === 'string' &&
      pendingOverview.overviewZh.trim()
    ) {
      const overviewAgeMs = nowMs - toMs(pendingOverview.generatedAt);
      const slotMatches =
        (!pendingOverview.periodKey || pendingOverview.periodKey === periodKey) &&
        (!pendingOverview.slot || pendingOverview.slot === slot);
      if (slotMatches && overviewAgeMs >= 0 && overviewAgeMs <= 90 * 60 * 1000) {
        overviewZh = pendingOverview.overviewZh.trim();
        usedAgyOverview = true;
      }
    }

    if (!overviewZh) {
      if (totalEvents === 0 && overnightBreaking.length === 0) {
        overviewZh = `本期监测窗口共采集 ${totalIngested} 条全球原始动态（网页端共收录 ${recentEvents.length} 条，待 AGY 精炼队列 ${pendingCount} 组）。为避免未翻译英文原稿刷屏，飞书端仅展示中文精炼简报，点击下方按钮可直接在控制台查看完整动态。`;
      } else {
        overviewZh = buildAlgoExecutiveOverview({
          slot,
          grouped,
          overnightBreaking,
          totalEvents,
        });
      }
    }

    const agyCount = includedEvents.filter((e) => e.curatedBy === 'agy').length;
    const fallbackCount = includedEvents.filter((e) => e.curatedBy !== 'agy').length;
    const isDegradedAgy = agyHealth?.status && agyHealth.status !== 'healthy';
    const effectiveCuratedBy =
      isDegradedAgy || (totalEvents === 0 && recentEvents.length > 0) || (fallbackCount > 0 && agyCount === 0)
        ? 'algo_fallback'
        : 'agy';
    const curatedMode =
      agyCount > 0 && fallbackCount > 0
        ? 'hybrid'
        : effectiveCuratedBy === 'agy'
          ? 'agy'
          : 'algo_fallback';

    let degradedSourcesCount = 0;
    let backedOffSourcesCount = 0;
    for (const s of sources || []) {
      if (s.enabled === false) continue;
      const inBackoff = Boolean(s.backoffUntil && toMs(s.backoffUntil) > nowMs);
      if (inBackoff) {
        backedOffSourcesCount += 1;
      } else if (Number(s.consecutiveFailures || 0) >= 2) {
        degradedSourcesCount += 1;
      }
    }

    const coldBackupLagDays = computeOldestLagDays(pendingBackupDates, dateKey);
    const healthInfo = {
      agyStatus: agyHealth?.status || 'healthy',
      agyFallbackActive: Boolean(isDegradedAgy || fallbackCount > 0 || (totalEvents === 0 && pendingCount > 0)),
      degradedSourcesCount,
      backedOffSourcesCount,
      coldBackupLagDays,
      coldBackupWarning:
        coldBackupLagDays > 7
          ? `已有 ${coldBackupLagDays} 天原始数据尚未归档至 Google Drive，请尽快同步`
          : null,
    };

    const digestDraft = {
      id: periodKey,
      periodKey,
      dateKey,
      slot,
      overviewZh,
      overnightBreaking,
      domains: grouped,
      sections: grouped,
      totalEvents,
      totalAvailableEvents: recentEvents.length,
      totalIngested,
      curatedBy: effectiveCuratedBy,
      curatedMode,
      feishuPushed: false,
      pushedAt: null,
      cardsCount: 0,
      coldArchived: false,
      stats: {
        totalIngested,
        rawItemCount: totalIngested,
        totalEvents,
        totalAvailableEvents: recentEvents.length,
        pendingClustersCount: pendingCount,
        overnightBreakingCount: overnightBreaking.length,
        agyEventsCount: agyCount,
        fallbackEventsCount: fallbackCount,
      },
      health: healthInfo,
      healthSummary: healthInfo,
      createdAt: nowIso,
    };

    const cards = buildDigestCardsImpl(digestDraft, {
      consoleUrl: getConsoleUrl(),
      maxBytes: 24000,
    });

    let allCardsSent = cards.length > 0;
    let anyCardSent = false;
    const sendErrors = [];

    for (const card of cards) {
      try {
        const res = await sendCardIfConfigured(card);
        if (res.sent) {
          anyCardSent = true;
        } else {
          allCardsSent = false;
          if (res.error) sendErrors.push(res.error);
        }
      } catch (err) {
        allCardsSent = false;
        sendErrors.push(err?.message || String(err));
      }
    }

    const digestToSave = {
      ...digestDraft,
      cardsCount: cards.length,
      feishuPushed: anyCardSent && allCardsSent,
      pushedAt: anyCardSent ? nowIso : null,
    };

    const savedDigest = await store.saveDigest(digestToSave);

    // Mark consumed overnight deferred breaking events after morning digest assembly
    if (slot === 'morning' && eligibleOvernight.length > 0) {
      for (const ev of eligibleOvernight) {
        await store.updateEvent(ev.id, {
          deferredToMorning: false,
          breakingPushed: true,
          deferredConsumedAt: nowIso,
          includedInDigest: periodKey,
        });
      }
    }

    if (usedAgyOverview) {
      await store.saveAgyHealth({ pendingOverview: null });
    }

    return {
      digest: savedDigest,
      cardsCount: cards.length,
      feishuPushed: savedDigest.feishuPushed,
      overnightConsumed: eligibleOvernight.length,
      errors: sendErrors,
    };
  }

  async function pushDigestNow({
    now = new Date(),
    slot,
    promotePending = false,
    trigger = 'manual_digest',
  } = {}) {
    const nowDate = now instanceof Date ? now : new Date(now);
    const settings = await store.getSettings();
    const sources = await store.getSources();
    const timeZone = settings.timeZone || 'Asia/Shanghai';
    const zoned = getZonedParts(nowDate, timeZone);

    if (promotePending) {
      const pending = await store.getPendingClusters({ status: 'pending', limit: 100 });
      if (pending.length > 0) {
        await bridge.promotePendingToAlgoFallback({
          clusters: pending,
          now: nowDate,
          reason: 'manual_digest_promotion',
        });
      }
    }

    const resolvedSlot = slot === 'morning' || slot === 'evening' ? slot : zoned.hour < 14 ? 'morning' : 'evening';
    const periodKey = `${zoned.dateKey}-${resolvedSlot}`;
    const agyHealth = await store.getAgyHealth();

    const result = await assembleAndSendDigest({
      slot: resolvedSlot,
      dateKey: zoned.dateKey,
      periodKey,
      now: nowDate,
      settings,
      sources,
      agyHealth,
    });

    await store.addRunLog({
      type: trigger,
      status: result.errors.length > 0 ? 'warning' : 'ok',
      message: `已生成${resolvedSlot === 'morning' ? '早报' : '晚报'}（${periodKey}），精选中文 ${result.digest.totalEvents} 条（窗口总计 ${result.digest.totalAvailableEvents ?? result.digest.totalEvents} 条），推送卡片 ${result.cardsCount} 张`,
      details: {
        periodKey,
        totalEvents: result.digest.totalEvents,
        totalAvailableEvents: result.digest.totalAvailableEvents ?? result.digest.totalEvents,
        cardsCount: result.cardsCount,
        feishuPushed: result.feishuPushed,
        errors: result.errors,
      },
      createdAt: nowDate.toISOString(),
    });

    return result;
  }

  async function repushDigest(digestId) {
    const digest = await store.getDigestByPeriodKey(digestId);
    if (!digest) {
      return null;
    }

    const cards = buildDigestCardsImpl(digest, {
      consoleUrl: getConsoleUrl(),
      maxBytes: 24000,
    });

    let sentCount = 0;
    const errors = [];
    for (const card of cards) {
      try {
        const res = await sendCardIfConfigured(card);
        if (res.sent) {
          sentCount += 1;
        } else {
          errors.push(res.error || res.reason || 'Feishu push skipped');
        }
      } catch (err) {
        errors.push(err?.message || String(err));
      }
    }

    const nowIso = new Date().toISOString();
    if (sentCount > 0) {
      await store.saveDigest({
        ...digest,
        feishuPushed: errors.length === 0,
        pushedAt: nowIso,
      });
    }

    return {
      digest,
      cardsCount: cards.length,
      sentCount,
      feishuPushed: sentCount > 0 && errors.length === 0,
      errors,
    };
  }

  async function dispatchDueDigestIfReady({ now = new Date(), forceIgnoreWait = false } = {}) {
    const nowDate = now instanceof Date ? now : new Date(now);
    const nowIso = nowDate.toISOString();

    await store.ensureSeeded();
    const settings = await store.getSettings();
    const timeZone = settings.timeZone || 'Asia/Shanghai';
    const morningTime = settings.morningTime || '08:00';
    const eveningTime = settings.eveningTime || '20:00';

    const activeSlot = getActiveDigestSlot(nowDate, {
      timeZone,
      morningTime,
      eveningTime,
      windowMinutes: DIGEST_WINDOW_MINUTES,
    });

    if (!activeSlot) {
      return { dispatched: false, reason: 'outside_window', periodKey: null };
    }

    const existingFast = await store.getDigestByPeriodKey(activeSlot.periodKey);
    if (existingFast) {
      return {
        dispatched: false,
        reason: 'already_sent',
        periodKey: activeSlot.periodKey,
      };
    }

    const lock = await store.acquireLock(DIGEST_LOCK_ID, DIGEST_LOCK_TTL_MS, nowDate);
    if (!lock.acquired) {
      return {
        dispatched: false,
        reason: 'lock_held',
        periodKey: activeSlot.periodKey,
      };
    }

    try {
      const existingLocked = await store.getDigestByPeriodKey(activeSlot.periodKey);
      if (existingLocked) {
        return {
          dispatched: false,
          reason: 'already_sent',
          periodKey: activeSlot.periodKey,
        };
      }

      if (typeof bridge.reclaimExpiredLeases === 'function') {
        await bridge.reclaimExpiredLeases(nowDate);
      }

      const [agyHealth, remainingPending] = await Promise.all([
        store.getAgyHealth(),
        store.getPendingClusters({ status: 'pending', limit: 100 }),
      ]);

      const zoned = getZonedParts(nowDate, timeZone);
      const slotStartMin = parseHHMM(
        activeSlot.slot === 'morning' ? morningTime : eveningTime,
        activeSlot.slot === 'morning' ? 480 : 1200
      );
      const minutesSinceSlotStart = (zoned.minutesOfDay - slotStartMin + 1440) % 1440;

      const shouldWaitForAgy =
        !forceIgnoreWait &&
        remainingPending.length > 0 &&
        minutesSinceSlotStart < 5 &&
        agyHealth.status === 'healthy';

      if (shouldWaitForAgy) {
        return {
          dispatched: false,
          reason: 'waiting_for_agy',
          periodKey: activeSlot.periodKey,
        };
      }

      const heartbeatTimeoutMs =
        Number(settings.agyHeartbeatTimeoutMinutes ?? 75) * 60 * 1000;
      const agyHeartbeatStale =
        getAgySilenceMs(agyHealth, nowDate.getTime()) >= heartbeatTimeoutMs;

      let fallbackPromotedCount = 0;
      if (
        !forceIgnoreWait &&
        remainingPending.length > 0 &&
        (agyHealth.status !== 'healthy' || agyHeartbeatStale)
      ) {
        const promoted = await bridge.promotePendingToAlgoFallback({
          clusters: remainingPending,
          now: nowDate,
          reason: 'digest_fallback_deadline',
        });
        fallbackPromotedCount = promoted.promotedCount || 0;
      }

      const sources = await store.getSources();
      const digestRes = await assembleAndSendDigest({
        slot: activeSlot.slot,
        dateKey: activeSlot.dateKey,
        periodKey: activeSlot.periodKey,
        now: nowDate,
        settings,
        sources,
        agyHealth,
      });

      await store.addRunLog({
        type: 'digest_auto',
        status: digestRes.errors.length > 0 ? 'warning' : 'ok',
        message: `自动触发${activeSlot.slot === 'morning' ? '早报' : '晚报'}（${activeSlot.periodKey}），精选中文 ${digestRes.digest.totalEvents} 条（窗口总计 ${digestRes.digest.totalAvailableEvents ?? digestRes.digest.totalEvents} 条），推送卡片 ${digestRes.cardsCount} 张`,
        details: {
          periodKey: activeSlot.periodKey,
          slot: activeSlot.slot,
          forceIgnoreWait: Boolean(forceIgnoreWait),
          totalEvents: digestRes.digest.totalEvents,
          totalAvailableEvents:
            digestRes.digest.totalAvailableEvents ?? digestRes.digest.totalEvents,
          cardsCount: digestRes.cardsCount,
          feishuPushed: digestRes.feishuPushed,
          overnightConsumed: digestRes.overnightConsumed,
          fallbackPromotedCount,
          errors: digestRes.errors,
        },
        createdAt: nowIso,
      });

      return {
        dispatched: true,
        reason: 'dispatched',
        periodKey: activeSlot.periodKey,
        slot: activeSlot.slot,
        digest: digestRes.digest,
        cardsCount: digestRes.cardsCount,
        feishuPushed: digestRes.feishuPushed,
        overnightConsumed: digestRes.overnightConsumed,
        fallbackPromotedCount,
        errors: digestRes.errors,
      };
    } finally {
      await store.releaseLock(DIGEST_LOCK_ID, lock.token);
    }
  }

  async function runTick({
    now = new Date(),
    forceFetch = false,
    trigger = 'cron',
    skipDigest = false,
    skipWatchdog = false,
  } = {}) {
    const startedMs = Date.now();
    const nowDate = now instanceof Date ? now : new Date(now);
    const nowMs = nowDate.getTime();
    const nowIso = nowDate.toISOString();

    const lock = await store.acquireLock(LOCK_ID, LOCK_TTL_MS, nowDate);
    if (!lock.acquired) {
      return {
        ok: true,
        skipped: true,
        reason: 'lock_held',
        holderExpiresAt: lock.holderExpiresAt || null,
      };
    }

    const errors = [];
    const summary = {
      trigger,
      fetchedItems: 0,
      uniqueRawItems: 0,
      clustersCreated: 0,
      absorbedIntoCuratedCount: 0,
      mergedIntoPendingCount: 0,
      newlyQueuedCount: 0,
      reclaimedExpiredLeasesCount: 0,
      watchdogTriggered: false,
      watchdogAlertSent: false,
      fallbackPromotedCount: 0,
      staleTailArchivedCount: 0,
      breakingPushedCount: 0,
      breakingDeferredCount: 0,
      digestDispatched: false,
      digestPeriodKey: null,
      purgedRawBatches: 0,
      purgedEvents: 0,
      purgedConsumedClusters: 0,
      skippedUnarchivedCount: 0,
    };

    try {
      await store.ensureSeeded();
      const [settings, sources, rules, dedupIndex] = await Promise.all([
        store.getSettings(),
        store.getSources(),
        store.getFilterRules(),
        store.getDedupIndex(),
      ]);

      const timeZone = settings.timeZone || 'Asia/Shanghai';
      const zoned = getZonedParts(nowDate, timeZone);
      const breakingThreshold = Number(settings.breakingThreshold ?? 8.5);
      const quiet = isWithinQuietHours(nowDate, {
        timeZone,
        start: settings.quietStart || '23:30',
        end: settings.quietEnd || '07:30',
      });

      // Reclaim any crashed worker's expired batch leases back to 'pending'
      // (unexpired active leases remain protected from watchdog & double-claims)
      if (typeof bridge.reclaimExpiredLeases === 'function') {
        const reclaimed = await bridge.reclaimExpiredLeases(nowDate);
        summary.reclaimedExpiredLeasesCount = reclaimed?.reclaimedCount || 0;
      }

      // Step 2: Fetch due sources & update source health/ETags
      let fetchResult = { items: [], sourceUpdates: [], stats: {} };
      try {
        fetchResult =
          (await fetchDueSourcesImpl(sources, {
            now: nowDate,
            force: Boolean(forceFetch),
          })) || { items: [], sourceUpdates: [], stats: {} };
      } catch (err) {
        errors.push(`fetchDueSources failed: ${err?.message || String(err)}`);
      }

      const rawFetchedItems = Array.isArray(fetchResult.items) ? fetchResult.items : [];
      summary.fetchedItems = rawFetchedItems.length;

      if (
        fetchResult.sourceUpdates &&
        ((Array.isArray(fetchResult.sourceUpdates) && fetchResult.sourceUpdates.length > 0) ||
          (!Array.isArray(fetchResult.sourceUpdates) &&
            Object.keys(fetchResult.sourceUpdates).length > 0))
      ) {
        await store.updateSourcesHealth(fetchResult.sourceUpdates);
      }

      // Step 3: Local prefilter, lossless raw archive staging, clustering, and cross-tick history reconciliation
      const processed = processRawItems({
        items: rawFetchedItems,
        dedupIndex,
        rules,
        now: nowDate,
        timeZone,
      });

      const newUniqueRawItems = processed.newUniqueRawItems || [];
      const newClusters = processed.clusters || [];
      summary.uniqueRawItems = newUniqueRawItems.length;

      if (newUniqueRawItems.length > 0) {
        const itemsByDate = new Map();
        for (const item of newUniqueRawItems) {
          const dk = item.dateKey || zoned.dateKey;
          if (!itemsByDate.has(dk)) itemsByDate.set(dk, []);
          itemsByDate.get(dk).push(item);
        }

        for (const [dk, dateItems] of itemsByDate.entries()) {
          const passedCount = dateItems.filter((it) => it.filterPassed !== false).length;
          const filteredCount = dateItems.length - passedCount;
          await store.saveRawBatch({
            dateKey: dk,
            items: dateItems,
            itemCount: dateItems.length,
            passedCount,
            filteredCount,
            coldArchived: false,
            createdAt: nowIso,
          });
        }
      }

      if (newClusters.length > 0) {
        const since24hIso = new Date(nowMs - 24 * 60 * 60 * 1000).toISOString();
        const [existingPendingClusters, recentCuratedEvents] = await Promise.all([
          store.getPendingClusters({ status: ['pending', 'leased'], limit: 200 }),
          store.listEvents({ since: since24hIso, limit: 250 }),
        ]);

        const reconciled = reconcileClustersAgainstHistory({
          clusters: newClusters,
          existingPendingClusters,
          recentCuratedEvents,
          now: nowDate,
        });

        // Stage 1: Silently attach follow-up media links to already-curated 24h events (0 AGY quota)
        for (const att of reconciled.eventSourceAttachments || []) {
          const existingEvent = await store.getEvent(att.eventId);
          if (!existingEvent) continue;
          const mergedSources = mergeEventSources(existingEvent.sources || [], att.addedSources || []);
          const mergedClusterIds = Array.from(
            new Set([...(existingEvent.clusterIds || []), att.clusterId].filter(Boolean))
          );
          await store.updateEvent(att.eventId, {
            sources: mergedSources,
            sourceCount: mergedSources.length,
            clusterIds: mergedClusterIds,
          });
        }

        // Stage 2: Merge cross-tick follow-up coverage into existing pending/leased clusters in-place
        for (const merge of reconciled.pendingClusterMerges || []) {
          await store.updatePendingClusters([merge.clusterId], {
            sources: merge.mergedSources,
            sourceCount: merge.sourceCount,
            boostSignals: merge.boostSignals,
            rawItemIds: merge.rawItemIds,
            algoScore: merge.algoScore,
            algoTitle: merge.algoTitle,
            algoSummary: merge.algoSummary,
            fastTrackBreaking: merge.fastTrackBreaking,
            publishedAt: merge.publishedAt,
          });
        }

        // Stage 3: Queue ONLY genuinely brand-new stories
        const toQueue = reconciled.newPendingClusters || [];
        if (toQueue.length > 0) {
          await store.savePendingClusters(
            toQueue.map((c) => ({
              ...c,
              id: c.id || c.clusterId,
              clusterId: c.clusterId || c.id,
              dateKey: c.dateKey || zoned.dateKey,
              createdAt: c.createdAt || nowIso,
            }))
          );
        }

        summary.absorbedIntoCuratedCount =
          reconciled.stats?.absorbedIntoCuratedCount ??
          (reconciled.eventSourceAttachments?.length || 0);
        summary.mergedIntoPendingCount =
          reconciled.stats?.mergedIntoPendingCount ??
          (reconciled.pendingClusterMerges?.length || 0);
        summary.newlyQueuedCount = reconciled.stats?.newlyQueuedCount ?? toQueue.length;
        summary.clustersCreated = summary.newlyQueuedCount;
      }

      if (processed.updatedDedupIndex) {
        await store.saveDedupIndex(processed.updatedDedupIndex);
      }

      // Step 4: AGY Watchdog & Quota-Exhausted Alerting (skipped during quiet hours & live worker_catchup)
      let agyHealth = await store.getAgyHealth();
      const activeSlot = getActiveDigestSlot(nowDate, {
        timeZone,
        morningTime: settings.morningTime || '08:00',
        eveningTime: settings.eveningTime || '20:00',
        windowMinutes: DIGEST_WINDOW_MINUTES,
      });
      const existingSlotDigest = activeSlot
        ? await store.getDigestByPeriodKey(activeSlot.periodKey)
        : null;
      const slotStartMin = activeSlot
        ? parseHHMM(
            activeSlot.slot === 'morning'
              ? settings.morningTime || '08:00'
              : settings.eveningTime || '20:00',
            activeSlot.slot === 'morning' ? 480 : 1200
          )
        : null;
      const minutesSinceSlotStart =
        activeSlot && slotStartMin !== null ? (zoned.minutesOfDay - slotStartMin + 1440) % 1440 : -1;

      const shouldSkipWatchdog = Boolean(skipWatchdog || trigger === 'worker_catchup');
      if (!quiet && !shouldSkipWatchdog) {
        const pendingClusters = await store.getPendingClusters({ status: 'pending', limit: 300 });
        if (pendingClusters.length > 0) {
          const breakingDelayMs =
            Number(settings.breakingFallbackDelayMinutes ?? 20) * 60 * 1000;
          const heartbeatTimeoutMs =
            Number(settings.agyHeartbeatTimeoutMinutes ?? 75) * 60 * 1000;
          const agySilentMs = getAgySilenceMs(agyHealth, nowMs);
          const agyHeartbeatStale = agySilentMs >= heartbeatTimeoutMs;
          const agyBreakingStale = agySilentMs >= breakingDelayMs;
          const alreadyQuotaExhausted = agyHealth.status === 'quota_exhausted';

          const agedBreaking = agyBreakingStale
            ? pendingClusters.filter(
                (c) =>
                  (Boolean(c.fastTrackBreaking) ||
                    Number(c.algoScore ?? 0) >= breakingThreshold) &&
                  nowMs - toMs(c.createdAt) >= breakingDelayMs
              )
            : [];
          const agedNormal = agyHeartbeatStale
            ? pendingClusters.filter((c) => nowMs - toMs(c.createdAt) >= heartbeatTimeoutMs)
            : [];
          const pastDigestDeadline = Boolean(
            activeSlot &&
              !existingSlotDigest &&
              minutesSinceSlotStart >= 5 &&
              (agyHeartbeatStale || alreadyQuotaExhausted)
          );

          if (
            agedBreaking.length > 0 ||
            agedNormal.length > 0 ||
            pastDigestDeadline ||
            alreadyQuotaExhausted
          ) {
            summary.watchdogTriggered = true;
            const reason = alreadyQuotaExhausted
              ? 'quota_exhausted'
              : agedNormal.length > 0
                ? 'agy_heartbeat_timeout'
                : pastDigestDeadline
                  ? 'digest_fallback_deadline'
                  : 'breaking_fallback_timeout';

            const shouldAlert =
              !agyHealth.alertSentForWindow &&
              (agedBreaking.length > 0 || agedNormal.length > 0 || pastDigestDeadline);

            if (shouldAlert) {
              const alertStatus =
                agyHealth.status === 'quota_exhausted' ? 'quota_exhausted' : 'offline';
              const alertMessage =
                reason === 'agy_heartbeat_timeout'
                  ? `AGY 分析端已静默超过 ${settings.agyHeartbeatTimeoutMinutes ?? 75} 分钟且仍有 ${pendingClusters.length} 个待研判集群等待处理（AGY 订阅额度可能已触顶或分析端离线），系统已自动切换纯算法双语兜底。`
                  : reason === 'digest_fallback_deadline'
                    ? `临近定时简报兜底截止时间仍有 ${pendingClusters.length} 个待研判集群未回传，已自动启用纯算法兜底保障准点发报。`
                    : `高分突发集群已等待超过 ${settings.breakingFallbackDelayMinutes ?? 20} 分钟，已触发快速算法兜底以保障突发即时送达。`;

              try {
                const alertCard = buildQuotaAlertCardImpl(
                  {
                    status: alertStatus,
                    message: alertMessage,
                    pendingClustersCount: pendingClusters.length,
                    model: agyHealth.model || '',
                    resetHint: agyHealth.resetHint || '',
                  },
                  { consoleUrl: getConsoleUrl() }
                );
                const alertRes = await sendCardIfConfigured(alertCard);
                summary.watchdogAlertSent = Boolean(alertRes.sent);
                agyHealth = await store.saveAgyHealth({
                  status: alertStatus,
                  lastErrorAt: nowIso,
                  lastErrorMessage: alertMessage,
                  alertSentForWindow: Boolean(agyHealth.alertSentForWindow || alertRes.sent),
                  alertSentAt: alertRes.sent ? nowIso : agyHealth.alertSentAt || null,
                });
              } catch (err) {
                errors.push(`Watchdog alert failed: ${err?.message || String(err)}`);
              }
            }

            const clustersToPromote =
              agedNormal.length > 0 || pastDigestDeadline || alreadyQuotaExhausted
                ? pendingClusters
                : agedBreaking;

            const promoted = await bridge.promotePendingToAlgoFallback({
              clusters: clustersToPromote,
              now: nowDate,
              reason,
            });
            summary.fallbackPromotedCount += promoted.promotedCount;
          }

          // Silent stale low-score tail cleanup (no Feishu alert, no status change)
          if (!summary.watchdogTriggered) {
            const staleTailCutoffMs = 6 * 60 * 60 * 1000;
            const staleLowScoreTail = pendingClusters.filter(
              (c) =>
                !c.fastTrackBreaking &&
                Number(c.algoScore ?? 0) < 7.0 &&
                nowMs - toMs(c.createdAt) >= staleTailCutoffMs
            );
            if (staleLowScoreTail.length > 0) {
              const archived = await bridge.promotePendingToAlgoFallback({
                clusters: staleLowScoreTail,
                now: nowDate,
                reason: 'stale_low_score_tail',
              });
              summary.staleTailArchivedCount = archived.promotedCount || 0;
            }
          }
        }
      }

      // Step 5: Breaking News Dispatch (or defer to morning during quiet hours)
      const unpushedBreaking = await store.getUnpushedBreakingEvents(breakingThreshold);
      if (unpushedBreaking.length > 0) {
        const breakingRes = await bridge.dispatchBreakingCandidates(unpushedBreaking, {
          now: nowDate,
          settings,
          maxPerCall: 5,
        });
        summary.breakingPushedCount = breakingRes.pushedCount;
        summary.breakingDeferredCount = breakingRes.deferredCount;
        if (breakingRes.errors?.length) {
          for (const e of breakingRes.errors) {
            errors.push(`Breaking push failed (${e.eventId}): ${e.error}`);
          }
        }
      }

      // Step 6: Morning / Evening Digest Dispatch (08:00-10:00 / 20:00-22:00 UTC+8, single atomic path)
      if (!skipDigest) {
        const digestAuto = await dispatchDueDigestIfReady({
          now: nowDate,
          forceIgnoreWait: false,
        });
        if (digestAuto.fallbackPromotedCount) {
          summary.fallbackPromotedCount += digestAuto.fallbackPromotedCount;
        }
        if (digestAuto.dispatched) {
          summary.digestDispatched = true;
          summary.digestPeriodKey = digestAuto.periodKey;
          for (const errMsg of digestAuto.errors || []) {
            errors.push(`Digest push warning: ${errMsg}`);
          }
        }
      }

      // Step 7: Daily Off-Peak Safe Cold-Backup-Gated Retention Purge (03:00-05:59 UTC+8, once per dateKey)
      const shouldRunPurge =
        agyHealth.lastPurgeDateKey !== zoned.dateKey &&
        ((zoned.hour >= 3 && zoned.hour <= 5) || trigger === 'purge');

      if (shouldRunPurge) {
        const cutoff24hIso = new Date(nowMs - 24 * 60 * 60 * 1000).toISOString();
        const [allRawBatches, allEvents, oldConsumedClusterIds] = await Promise.all([
          store.getAllRawBatches({ metadataOnly: true }),
          store.getAllEvents({ metadataOnly: true }),
          typeof store.getConsumedPendingClustersOlderThan === 'function'
            ? store.getConsumedPendingClustersOlderThan(cutoff24hIso, 400)
            : Promise.resolve([]),
        ]);
        const purgePlan = filterSafeToPurge({
          rawBatches: allRawBatches,
          events: allEvents,
          now: nowDate,
          settings,
        });

        const rawIdsToDelete = (purgePlan.rawBatchIds || []).slice(0, PURGE_CAP_PER_TICK);
        const eventIdsToDelete = (purgePlan.eventIds || []).slice(0, PURGE_CAP_PER_TICK);

        if (rawIdsToDelete.length > 0) {
          summary.purgedRawBatches = await store.deleteRawBatches(rawIdsToDelete);
        }
        if (eventIdsToDelete.length > 0) {
          summary.purgedEvents = await store.deleteEvents(eventIdsToDelete);
        }
        if (oldConsumedClusterIds.length > 0) {
          summary.purgedConsumedClusters = await store.deletePendingClusters(oldConsumedClusterIds);
        }
        summary.skippedUnarchivedCount = purgePlan.skippedUnarchivedCount || 0;

        const hasMorePendingPurge =
          (purgePlan.rawBatchIds?.length || 0) > PURGE_CAP_PER_TICK ||
          (purgePlan.eventIds?.length || 0) > PURGE_CAP_PER_TICK ||
          oldConsumedClusterIds.length >= 400;

        if (!hasMorePendingPurge) {
          await store.saveAgyHealth({ lastPurgeDateKey: zoned.dateKey });
        }
      }

      // Record tick completion timestamp for worker stale-tick catch-up detection
      await store.saveAgyHealth({ lastTickAt: nowIso });

      // Step 8: Append summary to run_logs
      const durationMs = Date.now() - startedMs;
      const dedupNote =
        summary.absorbedIntoCuratedCount > 0 || summary.mergedIntoPendingCount > 0
          ? ` / 吸收至已精炼 ${summary.absorbedIntoCuratedCount} / 跨轮合并 ${summary.mergedIntoPendingCount}`
          : '';
      const logType =
        trigger === 'manual'
          ? 'manual_tick'
          : trigger === 'worker_catchup'
            ? 'worker_catchup'
            : 'cron_tick';
      await store.addRunLog({
        type: logType,
        status: errors.length > 0 ? 'warning' : 'ok',
        message: `采集 ${summary.fetchedItems} 条（新增无损 ${summary.uniqueRawItems} 条 / 新入队 ${summary.clustersCreated} 组${dedupNote}），突发直推 ${summary.breakingPushedCount}，延后 ${summary.breakingDeferredCount}${summary.digestDispatched ? `，已发简报 ${summary.digestPeriodKey}` : ''}`,
        details: {
          ...summary,
          dateKey: zoned.dateKey,
          quietHours: quiet,
          durationMs,
          errors,
        },
        createdAt: nowIso,
      });

      return {
        ok: true,
        skipped: false,
        dateKey: zoned.dateKey,
        quietHours: quiet,
        durationMs,
        stats: summary,
        errors,
      };
    } catch (err) {
      const durationMs = Date.now() - startedMs;
      const errMsg = err?.message || String(err);
      try {
        await store.addRunLog({
          type:
            trigger === 'manual'
              ? 'manual_tick'
              : trigger === 'worker_catchup'
                ? 'worker_catchup'
                : 'cron_tick',
          status: 'error',
          message: `调度执行异常：${errMsg}`,
          details: { ...summary, durationMs, errors: [...errors, errMsg] },
          createdAt: nowIso,
        });
      } catch {
        // Ignore secondary logging failures
      }
      throw err;
    } finally {
      await store.releaseLock(LOCK_ID, lock.token);
    }
  }

  return {
    runTick,
    dispatchDueDigestIfReady,
    pushDigestNow,
    repushDigest,
    agyBridge: bridge,
  };
}
