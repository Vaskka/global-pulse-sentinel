import http from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMemoryStore } from '../src/server/storage/firestoreStore.js';
import { createAgyBridge } from '../src/server/worker/agyBridge.js';
import { createOrchestrator } from '../src/server/jobs/orchestrator.js';
import { createApp } from '../server.js';

async function startHarness({ fetchDueSourcesImpl } = {}) {
  const store = createMemoryStore();
  if (typeof store.ensureInitialized === 'function') {
    await store.ensureInitialized();
  }
  await store.saveSecrets({
    feishuWebhookUrl: 'https://open.feishu.cn/open-apis/bot/v2/hook/mock-hook',
    feishuSecret: 'mock-feishu-secret',
    cronSecret: 'test-cron-token-alpha',
    workerSecret: 'test-worker-token-beta',
  });

  const sentCards = [];
  const sendFeishuCard = vi.fn(async ({ webhookUrl, secret, card }) => {
    sentCards.push({ webhookUrl, secret, card, sentAt: Date.now() });
    return { ok: true, code: 0 };
  });

  const notifier = Object.assign(sendFeishuCard, { sendFeishuCard });
  const getConsoleUrl = () => 'https://sentinel.example.cloud.run';

  const agyBridge = createAgyBridge({ store, notifier, getConsoleUrl });
  const orchestrator = createOrchestrator({
    store,
    fetchDueSourcesImpl:
      fetchDueSourcesImpl ||
      (async () => ({ items: [], sourceUpdates: [], stats: { due: 0, fetched: 0, failed: 0 } })),
    notifier,
    agyBridge,
    getConsoleUrl,
  });

  const app = createApp({
    store,
    orchestrator,
    agyBridge,
    verifyIdTokenImpl: async () => ({
      email: 'vaskka.dev@gmail.com',
      email_verified: true,
      uid: 'owner-uid',
    }),
    ownerEmail: 'vaskka.dev@gmail.com',
  });

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  return {
    store,
    sentCards,
    sendFeishuCard,
    agyBridge,
    orchestrator,
    baseUrl,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

describe('orchestrator & AGY bridge end-to-end 7x24 lifecycle', () => {
  const activeHarnesses = [];

  afterEach(async () => {
    while (activeHarnesses.length > 0) {
      const h = activeHarnesses.pop();
      await h.close();
    }
  });

  it('runs normal AGY flow during UTC+8 active hours (10:00): ingests 100% lossless raw, queues pending clusters, accepts AGY curation, and pushes red breaking card', async () => {
    const activeTime = new Date('2026-12-24T10:00:00+08:00');
    const fetchDueSourcesImpl = vi.fn(async () => ({
      items: [
        {
          rawId: 'raw-llm-1',
          sourceId: 'openai_blog',
          sourceName: 'OpenAI Blog',
          domain: 'tech_ai',
          title: 'OpenAI announces frontier AGI reasoning model with major math breakthrough',
          url: 'https://openai.com/blog/frontier-agi-2026',
          snippet: 'OpenAI unveiled a frontier reasoning model achieving unprecedented scientific discovery scores.',
          publishedAt: activeTime.toISOString(),
          authorityWeight: 1.0,
        },
        {
          rawId: 'raw-llm-2',
          sourceId: 'techcrunch',
          sourceName: 'TechCrunch',
          domain: 'tech_ai',
          title: 'OpenAI frontier AGI reasoning model breakthrough reshapes AI industry',
          url: 'https://techcrunch.com/2026/12/24/openai-frontier-agi-reasoning',
          snippet: 'Industry analysts say OpenAI new frontier model marks a leap in autonomous science.',
          publishedAt: activeTime.toISOString(),
          authorityWeight: 0.85,
        },
        {
          rawId: 'raw-noise-1',
          sourceId: 'gossip_wire',
          sourceName: 'Tabloid',
          domain: 'geopolitics',
          title: 'Celebrity Kardashian red carpet gossip rumors shock fans',
          url: 'https://tabloid.example.com/gossip-1',
          snippet: 'Paparazzi spotted celebrities at red carpet party.',
          publishedAt: activeTime.toISOString(),
          authorityWeight: 0.5,
        },
      ],
      sourceUpdates: [],
      stats: { due: 3, fetched: 3, failed: 0 },
    }));

    const h = await startHarness({ fetchDueSourcesImpl });
    activeHarnesses.push(h);

    await h.orchestrator.runTick({ now: activeTime, forceFetch: true, trigger: 'test' });

    // 1. Verify 100% lossless raw storage (all 3 items including blacklisted noise)
    const rawBatches = await h.store.getAllRawBatches();
    const allRawItems = rawBatches.flatMap((b) => b.items || []);
    expect(allRawItems).toHaveLength(3);
    expect(allRawItems.some((i) => i.rawId === 'raw-noise-1' && i.filterPassed === false)).toBe(true);

    // 2. Worker polls GET /api/worker/pending-batches
    const pendingRes = await fetch(`${h.baseUrl}/api/worker/pending-batches`, {
      headers: { Authorization: 'Bearer test-worker-token-beta' },
    });
    expect(pendingRes.status).toBe(200);
    const pendingPayload = await pendingRes.json();
    const clusters = pendingPayload.clusters || pendingPayload.batches || [];
    expect(clusters.length).toBeGreaterThanOrEqual(1);

    const clusterId = clusters[0].id || clusters[0].clusterId;
    expect(clusterId).toBeTruthy();

    // 3. Worker submits curated AGY result via POST /api/worker/submit-results
    const submitRes = await fetch(`${h.baseUrl}/api/worker/submit-results`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-worker-token-beta',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        events: [
          {
            clusterIds: [clusterId],
            domain: 'tech_ai',
            titleZh: 'OpenAI 发布新一代前沿推理模型，科学发现基准实现重大跃升',
            summaryZh: 'OpenAI 正式推出下一代前沿推理模型，在数学定理证明与前沿科研评测中大幅刷新纪录。',
            importanceScore: 9.2,
            tags: ['OpenAI', '前沿模型', '推理突破'],
            isBreaking: true,
          },
        ],
        digestOverviewZh: null,
      }),
    });
    expect(submitRes.status).toBe(200);

    // 4. Verify curated event stored with curatedBy: 'agy'
    const events = await h.store.listEvents({ limit: 20 });
    const curated = events.find((e) => e.titleZh.includes('OpenAI'));
    expect(curated).toBeDefined();
    expect(curated.curatedBy).toBe('agy');
    expect(curated.importanceScore).toBeGreaterThanOrEqual(9.0);

    // 5. Verify red breaking alert card was pushed during active hours (10:00 UTC+8)
    const breakingPush = h.sentCards.find((c) => c.card?.header?.template === 'red');
    expect(breakingPush).toBeDefined();
    expect(JSON.stringify(breakingPush.card)).toContain('OpenAI 发布新一代前沿推理模型');
  });

  it('respects quiet hours (02:00 UTC+8), suppresses night breaking & watchdog alerts, defers to 08:05 morning digest (idempotent at 08:10) with 🌙 夜间重磅回顾', async () => {
    const nightTime = new Date('2026-12-24T02:00:00+08:00');
    const h = await startHarness();
    activeHarnesses.push(h);

    // Seed an aged pending cluster from 00:00 UTC+8 (2 hours old at 02:00 -> would trigger 75m watchdog if not quiet hours)
    await h.store.savePendingClusters([
      {
        id: 'cluster-night-aged',
        status: 'pending',
        domain: 'science',
        algoTitle: 'CERN reports novel high-energy quantum anomaly',
        algoSummary: 'Initial physics report from CERN awaiting analysis.',
        algoScore: 7.4,
        fastTrackBreaking: false,
        sources: [{ sourceName: 'CERN', title: 'CERN quantum anomaly', url: 'https://cern.ch/news/1' }],
        createdAt: new Date('2026-12-24T00:00:00+08:00').toISOString(),
        dateKey: '2026-12-24',
      },
      {
        id: 'cluster-night-breaking',
        status: 'pending',
        domain: 'macro_finance',
        algoTitle: 'Federal Reserve emergency rate cut 50 bps',
        algoSummary: 'Fed unexpectedly slashes interest rate overnight.',
        algoScore: 9.3,
        fastTrackBreaking: true,
        sources: [{ sourceName: 'Reuters', title: 'Fed cuts 50bps', url: 'https://reuters.com/fed-night' }],
        createdAt: nightTime.toISOString(),
        dateKey: '2026-12-24',
      },
    ]);

    // Submit breaking curated event at 02:00 UTC+8 via agyBridge directly with deterministic clock
    await h.agyBridge.submitResults(
      {
        events: [
          {
            clusterIds: ['cluster-night-breaking'],
            domain: 'macro_finance',
            titleZh: '美联储深夜紧急宣布降息 50 个基点',
            summaryZh: '美联储在紧急货币政策会议后大幅下调联邦基金利率，全球债市与汇率剧烈震荡。',
            importanceScore: 9.4,
            tags: ['美联储', '紧急降息'],
            isBreaking: true,
          },
        ],
      },
      { now: nightTime }
    );

    // Run orchestrator tick at 02:15 UTC+8 (still deep inside 23:30-07:30 quiet hours)
    await h.orchestrator.runTick({
      now: new Date('2026-12-24T02:15:00+08:00'),
      trigger: 'cron',
    });

    // ZERO Feishu cards should have been pushed at night (neither breaking red nor watchdog orange!)
    expect(h.sentCards).toHaveLength(0);

    // Breaking event must be marked deferredToMorning = true
    const eventsAfterNight = await h.store.listEvents({ limit: 20 });
    const fedEvent = eventsAfterNight.find((e) => e.titleZh.includes('美联储深夜紧急宣布降息'));
    expect(fedEvent).toBeDefined();
    expect(fedEvent.deferredToMorning).toBe(true);
    expect(Boolean(fedEvent.breakingPushed)).toBe(false);

    // Advance to 08:05 UTC+8 -> morning digest fires ONCE and includes overnight breaking in 🌙 夜间重磅回顾
    await h.orchestrator.runTick({
      now: new Date('2026-12-24T08:05:00+08:00'),
      trigger: 'cron',
    });

    const digestCardsFirstRun = h.sentCards.filter((c) => c.card?.header?.template === 'indigo');
    expect(digestCardsFirstRun.length).toBeGreaterThanOrEqual(1);
    const digestPayloadStr = JSON.stringify(digestCardsFirstRun.map((c) => c.card));
    expect(digestPayloadStr).toContain('🌙 夜间重磅回顾');
    expect(digestPayloadStr).toContain('美联储深夜紧急宣布降息 50 个基点');

    const storedDigest = await h.store.getDigestByPeriodKey('2026-12-24-morning');
    expect(storedDigest).toBeTruthy();

    const cardsCountAfterFirstDigest = h.sentCards.length;

    // Second tick at 08:10 UTC+8 MUST be idempotent (no duplicate morning digest pushed!)
    await h.orchestrator.runTick({
      now: new Date('2026-12-24T08:10:00+08:00'),
      trigger: 'cron',
    });

    const digestCardsSecondRun = h.sentCards.filter((c) => c.card?.header?.template === 'indigo');
    expect(digestCardsSecondRun.length).toBe(digestCardsFirstRun.length);
    expect(h.sentCards.length).toBe(cardsCountAfterFirstDigest);
  });

  it('handles AGY quota exhaustion (explicit report-status + watchdog timeout): sends deduplicated orange alert ONCE, promotes to algo_fallback, keeps pushes alive, and sends green recovery card on healthy submit', async () => {
    const h = await startHarness();
    activeHarnesses.push(h);

    const t0 = new Date('2026-12-24T11:00:00+08:00');
    await h.store.savePendingClusters([
      {
        id: 'cluster-quota-1',
        status: 'pending',
        domain: 'science',
        algoTitle: 'Nature: Room-temperature superconductor replication confirmed',
        algoSummary: 'Independent laboratories confirm zero-resistance transition at ambient pressure.',
        algoScore: 9.1,
        fastTrackBreaking: true,
        sources: [
          { sourceName: 'Nature', title: 'Superconductor replicated', url: 'https://nature.com/sc-2026' },
        ],
        createdAt: new Date(t0.getTime() - 25 * 60_000).toISOString(),
        dateKey: '2026-12-24',
      },
    ]);

    // 1. Worker reports quota_exhausted via HTTP endpoint
    const rep1 = await fetch(`${h.baseUrl}/api/worker/report-status`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-worker-token-beta',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        status: 'quota_exhausted',
        message: 'AGY subscription quota reached limit',
        resetHint: 'Next UTC day',
      }),
    });
    expect(rep1.status).toBe(200);

    // Orange quota alert card should be sent ONCE
    let orangeCards = h.sentCards.filter((c) => c.card?.header?.template === 'orange');
    expect(orangeCards).toHaveLength(1);

    // Pending cluster must be promoted seamlessly to events with curatedBy: 'algo_fallback'
    const fallbackEvents = await h.store.listEvents({ limit: 20 });
    const promoted = fallbackEvents.find((e) =>
      (e.titleZh || e.algoTitle || '').includes('Superconductor') ||
      (e.titleZh || e.algoTitle || '').includes('superconductor')
    );
    expect(promoted).toBeDefined();
    expect(promoted.curatedBy).toBe('algo_fallback');

    // 2. Second quota_exhausted report in same outage window MUST be deduplicated (still 1 orange card)
    const rep2 = await fetch(`${h.baseUrl}/api/worker/report-status`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-worker-token-beta',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        status: 'quota_exhausted',
        message: 'Still quota exhausted',
      }),
    });
    expect(rep2.status).toBe(200);
    orangeCards = h.sentCards.filter((c) => c.card?.header?.template === 'orange');
    expect(orangeCards).toHaveLength(1);

    // 3. Active-hours watchdog tick continues breaking/digest delivery even while degraded
    await h.orchestrator.runTick({ now: new Date('2026-12-24T11:05:00+08:00'), trigger: 'cron' });
    const redCards = h.sentCards.filter((c) => c.card?.header?.template === 'red');
    expect(redCards.length).toBeGreaterThanOrEqual(1);
    // Still only 1 orange alert card (no duplicate spam from watchdog!)
    expect(h.sentCards.filter((c) => c.card?.header?.template === 'orange')).toHaveLength(1);

    // 4. Recovery: submit a healthy AGY batch -> resets health to healthy & sends green recovery card
    await h.store.savePendingClusters([
      {
        id: 'cluster-recovery-1',
        status: 'pending',
        domain: 'tech_ai',
        algoTitle: 'DeepMind launches open weights scientific model',
        algoSummary: 'New open weights model released for chemistry and biology.',
        algoScore: 7.9,
        fastTrackBreaking: false,
        sources: [{ sourceName: 'DeepMind', title: 'Open weights', url: 'https://deepmind.google/open' }],
        createdAt: new Date('2026-12-24T14:00:00+08:00').toISOString(),
        dateKey: '2026-12-24',
      },
    ]);

    const recoverRes = await fetch(`${h.baseUrl}/api/worker/submit-results`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-worker-token-beta',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        events: [
          {
            clusterIds: ['cluster-recovery-1'],
            domain: 'tech_ai',
            titleZh: 'DeepMind 开源新一代科学计算大模型权重',
            summaryZh: '该开源模型显著提升蛋白质折叠与材料模拟精度。',
            importanceScore: 8.1,
            tags: ['DeepMind', '开源模型'],
            isBreaking: false,
          },
        ],
      }),
    });
    expect(recoverRes.status).toBe(200);

    const health = await h.store.getAgyHealth();
    expect(health.status).toBe('healthy');

    const greenCards = h.sentCards.filter((c) => c.card?.header?.template === 'green');
    expect(greenCards).toHaveLength(1);
  });

  it('triggers active-hours watchdog timeout when AGY goes silent beyond heartbeat threshold, alerts once, and promotes pending clusters via algo_fallback', async () => {
    const h = await startHarness();
    activeHarnesses.push(h);

    const agedCreatedAt = new Date('2026-12-24T09:00:00+08:00').toISOString();
    await h.store.savePendingClusters([
      {
        id: 'cluster-watchdog-timeout-1',
        status: 'pending',
        domain: 'geopolitics',
        algoTitle: 'EU announces sweeping semiconductor export framework',
        algoSummary: 'European Commission unveils coordinated strategic technology export rules.',
        algoScore: 8.0,
        fastTrackBreaking: false,
        sources: [{ sourceName: 'Reuters', title: 'EU export framework', url: 'https://reuters.com/eu-tech' }],
        createdAt: agedCreatedAt,
        dateKey: '2026-12-24',
      },
    ]);

    // 90 minutes later (10:30 UTC+8 > 75m heartbeat timeout) during active hours
    await h.orchestrator.runTick({ now: new Date('2026-12-24T10:30:00+08:00'), trigger: 'cron' });

    const orangeCards = h.sentCards.filter((c) => c.card?.header?.template === 'orange');
    expect(orangeCards).toHaveLength(1);

    const events = await h.store.listEvents({ limit: 10 });
    expect(events.some((e) => e.curatedBy === 'algo_fallback')).toBe(true);

    // Subsequent tick 5 minutes later should NOT re-send duplicate orange alert
    await h.orchestrator.runTick({ now: new Date('2026-12-24T10:35:00+08:00'), trigger: 'cron' });
    expect(h.sentCards.filter((c) => c.card?.header?.template === 'orange')).toHaveLength(1);
  });

  it('runs off-peak (03:15 UTC+8) retention purge strictly honoring coldArchived safety lock and protecting high-score/starred records', async () => {
    const h = await startHarness();
    activeHarnesses.push(h);

    const purgeTime = new Date('2026-12-24T03:15:00+08:00');
    const oldDateIso = new Date(purgeTime.getTime() - 20 * 86_400_000).toISOString();

    await h.store.saveRawBatch({
      id: 'raw-old-unarchived',
      dateKey: '2026-12-04',
      createdAt: oldDateIso,
      coldArchived: false,
      items: [{ rawId: 'r-u', title: 'Unarchived raw' }],
    });
    await h.store.saveRawBatch({
      id: 'raw-old-archived',
      dateKey: '2026-12-04',
      createdAt: oldDateIso,
      coldArchived: true,
      items: [{ rawId: 'r-a', title: 'Archived raw' }],
    });

    await h.store.upsertEvents([
      {
        id: 'evt-low-unarchived',
        dateKey: '2026-12-04',
        createdAt: oldDateIso,
        domain: 'tech_ai',
        titleZh: '未冷备低分事件',
        importanceScore: 5.0,
        isBreaking: false,
        starred: false,
        coldArchived: false,
      },
      {
        id: 'evt-low-archived',
        dateKey: '2026-12-04',
        createdAt: oldDateIso,
        domain: 'tech_ai',
        titleZh: '已冷备低分事件',
        importanceScore: 5.0,
        isBreaking: false,
        starred: false,
        coldArchived: true,
      },
      {
        id: 'evt-high-archived',
        dateKey: '2026-12-04',
        createdAt: oldDateIso,
        domain: 'science',
        titleZh: '永久保留高分事件',
        importanceScore: 8.2,
        isBreaking: false,
        starred: false,
        coldArchived: true,
      },
      {
        id: 'evt-starred-archived',
        dateKey: '2026-12-04',
        createdAt: oldDateIso,
        domain: 'geopolitics',
        titleZh: '永久保留收藏事件',
        importanceScore: 4.5,
        isBreaking: false,
        starred: true,
        coldArchived: true,
      },
    ]);

    const res = await h.orchestrator.runTick({ now: purgeTime, trigger: 'cron' });
    expect(res.stats.purgedRawBatches).toBe(1);
    expect(res.stats.purgedEvents).toBe(1);
    expect(res.stats.skippedUnarchivedCount).toBe(2);

    const remainingRaw = await h.store.getAllRawBatches();
    expect(remainingRaw.map((r) => r.id)).toEqual(['raw-old-unarchived']);

    const remainingEvents = await h.store.getAllEvents();
    const remainingIds = remainingEvents.map((e) => e.id).sort();
    expect(remainingIds).toEqual([
      'evt-high-archived',
      'evt-low-unarchived',
      'evt-starred-archived',
    ]);
  });

  it('delivers breaking, morning digest, quota-exhausted alert, and recovery cards end-to-end via Official Feishu SDK mode', async () => {
    const store = createMemoryStore();
    await store.ensureSeeded();
    await store.saveSecrets({
      feishuMode: 'sdk',
      feishuDomain: 'feishu',
      feishuAppId: 'cli_sdk_e2e_001',
      feishuAppSecret: 'sdk_secret_e2e_xyz',
      feishuReceiveIdType: 'chat_id',
      feishuReceiveId: 'oc_intel_room_99',
      feishuWebhookUrl: '', // Ensure legacy webhook is empty so SDK path is strictly exercised
    });

    const sdkCalls = [];
    const createMessageMock = vi.fn(async (req) => {
      sdkCalls.push({
        receiveIdType: req?.params?.receive_id_type,
        receiveId: req?.data?.receive_id,
        msgType: req?.data?.msg_type,
        card: JSON.parse(req?.data?.content || '{}'),
      });
      return {
        code: 0,
        msg: 'ok',
        data: { message_id: `om_sdk_${sdkCalls.length}` },
      };
    });

    const notifier = {
      clientImpl: {
        im: { v1: { message: { create: createMessageMock } } },
      },
    };
    const getConsoleUrl = () => 'https://sentinel.example.run.app';
    const agyBridge = createAgyBridge({ store, notifier, getConsoleUrl });
    const orchestrator = createOrchestrator({
      store,
      fetchDueSourcesImpl: async () => ({
        items: [],
        sourceUpdates: [],
        stats: { due: 0, fetched: 0, failed: 0 },
      }),
      notifier,
      agyBridge,
      getConsoleUrl,
    });

    // 1. Active-hours breaking push via SDK
    await agyBridge.submitResults(
      {
        events: [
          {
            domain: 'tech_ai',
            titleZh: '官方 SDK 实测：新一代通用推理模型正式发布',
            summaryZh: '检验通过飞书自建应用 SDK 推送红色突发交互卡片。',
            importanceScore: 9.1,
            isBreaking: true,
            sources: [{ sourceName: 'OpenAI', url: 'https://openai.com/news/test' }],
          },
        ],
      },
      { now: new Date('2026-12-24T10:30:00+08:00') }
    );

    expect(sdkCalls).toHaveLength(1);
    expect(sdkCalls[0].receiveIdType).toBe('chat_id');
    expect(sdkCalls[0].receiveId).toBe('oc_intel_room_99');
    expect(sdkCalls[0].msgType).toBe('interactive');
    expect(sdkCalls[0].card.header.template).toBe('red');

    // 2. Quota exhausted orange alert + healthy recovery green card via SDK
    await agyBridge.reportStatus(
      { status: 'quota_exhausted', message: 'AGY daily quota reached' },
      { now: new Date('2026-12-24T11:00:00+08:00') }
    );
    expect(sdkCalls.some((c) => c.card.header.template === 'orange')).toBe(true);

    await agyBridge.submitResults(
      {
        events: [
          {
            domain: 'science',
            titleZh: '官方 SDK 恢复测试：量子纠错新进展',
            summaryZh: '验证 AGY 恢复后通过官方 SDK 发送绿色恢复卡片。',
            importanceScore: 7.8,
            isBreaking: false,
            sources: [{ sourceName: 'Nature', url: 'https://nature.com/test' }],
          },
        ],
      },
      { now: new Date('2026-12-24T12:00:00+08:00') }
    );
    expect(sdkCalls.some((c) => c.card.header.template === 'green')).toBe(true);

    // 3. Evening digest card via SDK
    await orchestrator.runTick({
      now: new Date('2026-12-24T20:06:00+08:00'),
      trigger: 'cron',
    });
    const blueDigestCall = sdkCalls.find((c) => c.card.header.template === 'blue');
    expect(blueDigestCall).toBeDefined();
    expect(blueDigestCall.receiveIdType).toBe('chat_id');
    expect(blueDigestCall.receiveId).toBe('oc_intel_room_99');
    expect(JSON.stringify(blueDigestCall.card)).toContain('官方 SDK 实测');
  });
});
