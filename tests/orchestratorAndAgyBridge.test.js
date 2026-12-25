import http from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMemoryStore } from '../src/server/storage/firestoreStore.js';
import { createAgyBridge } from '../src/server/worker/agyBridge.js';
import { createOrchestrator, getAgySilenceMs } from '../src/server/jobs/orchestrator.js';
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

  describe('AGY 30-min automation idempotency & cross-tick semantic deduplication', () => {
    it('1) enforces atomic batch claim / lease lock, prevents concurrent double-spend, reclaims after lease TTL, and keeps ?dryRun=1 non-claiming', async () => {
      const h = await startHarness();
      activeHarnesses.push(h);

      const t0 = new Date('2026-12-24T10:00:00+08:00');
      await h.store.savePendingClusters([
        {
          id: 'clu-lease-1',
          clusterId: 'clu-lease-1',
          status: 'pending',
          domain: 'tech_ai',
          algoTitle: 'DeepMind unveils reasoning breakthrough',
          algoSummary: 'Major milestone in reasoning.',
          algoScore: 8.2,
          fastTrackBreaking: false,
          sources: [{ sourceName: 'DeepMind', title: 'Reasoning', url: 'https://deepmind.google/1' }],
          createdAt: t0.toISOString(),
          dateKey: '2026-12-24',
        },
        {
          id: 'clu-lease-2',
          clusterId: 'clu-lease-2',
          status: 'pending',
          domain: 'science',
          algoTitle: 'CERN reports novel particle signal',
          algoSummary: 'New LHC anomaly reported.',
          algoScore: 7.7,
          fastTrackBreaking: false,
          sources: [{ sourceName: 'CERN', title: 'LHC anomaly', url: 'https://cern.ch/1' }],
          createdAt: t0.toISOString(),
          dateKey: '2026-12-24',
        },
      ]);

      // dryRun=1 via HTTP route MUST NOT claim or lease clusters
      const dryRes = await fetch(
        `${h.baseUrl}/api/worker/pending-batches?dryRun=1&now=${encodeURIComponent(t0.toISOString())}`,
        { headers: { Authorization: 'Bearer test-worker-token-beta' } }
      );
      expect(dryRes.status).toBe(200);
      const dryBody = await dryRes.json();
      expect(dryBody.dryRun).toBe(true);
      expect(dryBody.batchId).toBeNull();
      expect(dryBody.clusters).toHaveLength(2);
      expect(await h.store.getPendingClusters({ status: 'pending' })).toHaveLength(2);
      expect(await h.store.getPendingClusters({ status: 'leased' })).toHaveLength(0);

      // Worker A claims batch at t0
      const workerA = await h.agyBridge.getPendingBatches({ now: t0, leaseMinutes: 12 });
      expect(workerA.batchId).toMatch(/^batch_/);
      expect(workerA.leaseExpiresAt).toBeTruthy();
      expect(workerA.shouldRunLlm).toBe(true);
      expect(workerA.clusters).toHaveLength(2);

      // Concurrent Worker B calls 10 seconds later -> gets 0 clusters and shouldRunLlm: false (zero double-spend!)
      const t10s = new Date(t0.getTime() + 10_000);
      const workerB = await h.agyBridge.getPendingBatches({ now: t10s, leaseMinutes: 12 });
      expect(workerB.clusters).toHaveLength(0);
      expect(workerB.shouldRunLlm).toBe(false);
      expect(workerB.batchId).toBeNull();

      // After 12m lease TTL expires without submission (t0 + 13m), Worker C reclaims automatically
      const t13m = new Date(t0.getTime() + 13 * 60_000);
      const workerC = await h.agyBridge.getPendingBatches({ now: t13m, leaseMinutes: 12 });
      expect(workerC.batchId).toMatch(/^batch_/);
      expect(workerC.batchId).not.toBe(workerA.batchId);
      expect(workerC.shouldRunLlm).toBe(true);
      expect(workerC.clusters).toHaveLength(2);
    });

    it('2 & 3) merges cross-tick multi-outlet coverage into existing pending cluster AND absorbs 24h follow-up into curated event with 0 AGY quota', async () => {
      let currentBatchItems = [];
      const h = await startHarness({
        fetchDueSourcesImpl: async () => ({
          items: currentBatchItems,
          sourceUpdates: [],
          stats: { due: 1, fetched: 1, failed: 0 },
        }),
      });
      activeHarnesses.push(h);

      const t1 = new Date('2026-12-24T10:00:00+08:00');
      const t2 = new Date('2026-12-24T10:05:00+08:00');
      const t3 = new Date('2026-12-24T11:05:00+08:00');

      // Tick 1: Reuters Fed 50bps cut -> 1 pending cluster
      currentBatchItems = [
        {
          rawId: 'fed-tick1-reuters',
          sourceId: 'reuters_world',
          sourceName: 'Reuters',
          domain: 'macro_finance',
          title: 'Federal Reserve cuts interest rates by 50bps in emergency policy decision',
          url: 'https://reuters.com/markets/fed-50bps-cut-2026',
          snippet: 'The Federal Reserve slashed rates by 50 basis points in an unscheduled decision.',
          publishedAt: t1.toISOString(),
          authorityWeight: 0.96,
        },
      ];
      const tick1Res = await h.orchestrator.runTick({ now: t1, forceFetch: true, trigger: 'cron' });
      expect(tick1Res.stats.newlyQueuedCount).toBe(1);
      expect(tick1Res.stats.mergedIntoPendingCount).toBe(0);
      expect(await h.store.getPendingClusters({ status: 'pending' })).toHaveLength(1);

      // Tick 2 (5 min later): BBC covers same Fed 50bps cut -> merged into the SAME pending cluster
      currentBatchItems = [
        {
          rawId: 'fed-tick2-bbc',
          sourceId: 'bbc_world',
          sourceName: 'BBC World',
          domain: 'macro_finance',
          title: 'Federal Reserve 50 basis points interest rate cut rattles global bond markets',
          url: 'https://bbc.co.uk/news/business-fed-50-basis-points-cut',
          snippet: 'Global yields plunged after the Federal Reserve delivered an emergency 50bps rate cut.',
          publishedAt: t2.toISOString(),
          authorityWeight: 0.92,
        },
      ];
      const tick2Res = await h.orchestrator.runTick({ now: t2, forceFetch: true, trigger: 'cron' });
      expect(tick2Res.stats.mergedIntoPendingCount).toBe(1);
      expect(tick2Res.stats.newlyQueuedCount).toBe(0);

      const pendingAfterTick2 = await h.store.getPendingClusters({ status: 'pending' });
      expect(pendingAfterTick2).toHaveLength(1);
      expect(pendingAfterTick2[0].sources).toHaveLength(2);

      // AGY claims and curates the merged Fed cluster into `events`
      const claimed = await h.agyBridge.getPendingBatches({ now: new Date('2026-12-24T10:15:00+08:00') });
      expect(claimed.clusters).toHaveLength(1);
      const submitRes = await h.agyBridge.submitResults(
        {
          batchId: claimed.batchId,
          events: [
            {
              clusterIds: [claimed.clusters[0].id],
              domain: 'macro_finance',
              titleZh: '美联储紧急降息 50 个基点震撼全球债市',
              summaryZh: '美联储宣布紧急下调基准利率 50 个基点以缓释流动性紧张。',
              importanceScore: 9.2,
              tags: ['美联储', '降息'],
              isBreaking: true,
            },
          ],
        },
        { now: new Date('2026-12-24T10:16:00+08:00') }
      );
      expect(submitRes.curatedCount).toBe(1);
      const curatedEventId = submitRes.events[0].id;

      // Tick 3 (1 hour later): Guardian follow-up on same Fed 50bps cut -> absorbed into curated event (0 AGY quota!)
      currentBatchItems = [
        {
          rawId: 'fed-tick3-guardian',
          sourceId: 'guardian_world',
          sourceName: 'The Guardian',
          domain: 'macro_finance',
          title: 'Markets surge worldwide after Federal Reserve emergency 50bps interest rate cut',
          url: 'https://theguardian.com/business/2026/dec/24/fed-emergency-50bps-rate-cut',
          snippet: 'Equities rallied following the Federal Reserve 50 basis points interest rate cut.',
          publishedAt: t3.toISOString(),
          authorityWeight: 0.9,
        },
      ];
      const tick3Res = await h.orchestrator.runTick({ now: t3, forceFetch: true, trigger: 'cron' });
      expect(tick3Res.stats.absorbedIntoCuratedCount).toBe(1);
      expect(tick3Res.stats.newlyQueuedCount).toBe(0);
      expect(await h.store.getPendingClusters({ status: ['pending', 'leased'] })).toHaveLength(0);

      const updatedEvent = await h.store.getEvent(curatedEventId);
      expect(updatedEvent.sources).toHaveLength(3);
      expect(updatedEvent.sources.some((s) => s.sourceName === 'The Guardian')).toBe(true);
    });

    it('4) prevents duplicate needsDigestOverview synthesis within the same digest window', async () => {
      const h = await startHarness();
      activeHarnesses.push(h);

      await h.store.upsertEvents([
        {
          id: 'evt-morning-seed',
          domain: 'tech_ai',
          titleZh: '前沿模型发布测试事件',
          summaryZh: '用于早报全球核心脉络综述。',
          importanceScore: 8.1,
          curatedBy: 'agy',
          createdAt: '2026-12-24T07:00:00+08:00',
          publishedAt: '2026-12-24T07:00:00+08:00',
          dateKey: '2026-12-24',
        },
      ]);

      // At 07:30 UTC+8 (30m before 08:00 morning digest): needsDigestOverview === true
      const t0730 = new Date('2026-12-24T07:30:00+08:00');
      const batch1 = await h.agyBridge.getPendingBatches({ now: t0730 });
      expect(batch1.needsDigestOverview).toBe(true);
      expect(batch1.targetPeriodKey).toBe('2026-12-24-morning');
      expect(batch1.targetDigestSlot).toBe('morning');
      expect(batch1.shouldRunLlm).toBe(true);
      expect(batch1.recentEvents.length).toBeGreaterThanOrEqual(1);

      // Submit digestOverviewZh for 2026-12-24-morning
      await h.agyBridge.submitResults(
        {
          batchId: batch1.batchId,
          targetDigestSlot: batch1.targetDigestSlot,
          targetPeriodKey: batch1.targetPeriodKey,
          events: [],
          digestOverviewZh: '今日早报全球核心脉络：前沿推理模型迭代与宏观政策转向成为焦点。',
        },
        { now: new Date('2026-12-24T07:31:00+08:00') }
      );

      // At 07:50 UTC+8 (still before 08:00 digest): needsDigestOverview MUST be false & recentEvents empty!
      const t0750 = new Date('2026-12-24T07:50:00+08:00');
      const batch2 = await h.agyBridge.getPendingBatches({ now: t0750 });
      expect(batch2.needsDigestOverview).toBe(false);
      expect(batch2.recentEvents).toEqual([]);
      expect(batch2.shouldRunLlm).toBe(false);
    });

    it('5) marks omitted clusters discarded_by_agy (no infinite retry loop), enforces batchId replay idempotency, and releases lease on reportStatus(batchId)', async () => {
      const h = await startHarness();
      activeHarnesses.push(h);

      const t0 = new Date('2026-12-24T14:00:00+08:00');
      await h.store.savePendingClusters([
        {
          id: 'clu-keep-1',
          clusterId: 'clu-keep-1',
          status: 'pending',
          domain: 'tech_ai',
          algoTitle: 'Important AI launch 1',
          algoSummary: 'Summary 1',
          algoScore: 8.7,
          fastTrackBreaking: true,
          sources: [{ sourceName: 'OpenAI', url: 'https://openai.com/k1' }],
          createdAt: t0.toISOString(),
          dateKey: '2026-12-24',
        },
        {
          id: 'clu-keep-2',
          clusterId: 'clu-keep-2',
          status: 'pending',
          domain: 'science',
          algoTitle: 'Important Science paper 2',
          algoSummary: 'Summary 2',
          algoScore: 7.9,
          fastTrackBreaking: false,
          sources: [{ sourceName: 'Nature', url: 'https://nature.com/k2' }],
          createdAt: t0.toISOString(),
          dateKey: '2026-12-24',
        },
        {
          id: 'clu-drop-3',
          clusterId: 'clu-drop-3',
          status: 'pending',
          domain: 'geopolitics',
          algoTitle: 'Low value routine diplomatic press note',
          algoSummary: 'Minor routine statement.',
          algoScore: 5.2,
          fastTrackBreaking: false,
          sources: [{ sourceName: 'Wire', url: 'https://wire.example.com/d3' }],
          createdAt: t0.toISOString(),
          dateKey: '2026-12-24',
        },
      ]);

      // Claim 3 clusters in batchId
      const claimed = await h.agyBridge.getPendingBatches({ now: t0 });
      expect(claimed.clusters).toHaveLength(3);
      expect(claimed.batchId).toMatch(/^batch_/);

      // Submit ONLY 2 events (omitting clu-drop-3) via HTTP POST /api/worker/submit-results
      const submitPayload = {
        batchId: claimed.batchId,
        events: [
          {
            clusterIds: ['clu-keep-1'],
            domain: 'tech_ai',
            titleZh: '重要 AI 发布一',
            summaryZh: '核心事实一。',
            importanceScore: 8.8,
            tags: ['AI'],
            isBreaking: true,
          },
          {
            clusterIds: ['clu-keep-2'],
            domain: 'science',
            titleZh: '重要科学突破二',
            summaryZh: '核心事实二。',
            importanceScore: 7.9,
            tags: ['科学'],
            isBreaking: false,
          },
        ],
        digestOverviewZh: null,
      };

      const firstRes = await fetch(`${h.baseUrl}/api/worker/submit-results`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer test-worker-token-beta',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(submitPayload),
      });
      expect(firstRes.status).toBe(200);
      const firstBody = await firstRes.json();
      expect(firstBody.idempotentReplay).toBe(false);
      expect(firstBody.curatedCount).toBe(2);
      expect(firstBody.discardedClusterCount).toBe(1);

      // Verify omitted cluster is marked discarded_by_agy and NEVER re-appears in pending batches
      const discarded = await h.store.getPendingClusters({ status: 'discarded_by_agy' });
      expect(discarded.map((c) => c.id)).toEqual(['clu-drop-3']);
      const nextBatch = await h.agyBridge.getPendingBatches({ now: new Date(t0.getTime() + 60_000) });
      expect(nextBatch.clusters).toHaveLength(0);
      expect(nextBatch.shouldRunLlm).toBe(false);

      const cardsCountBeforeReplay = h.sentCards.length;
      const eventsCountBeforeReplay = (await h.store.getAllEvents()).length;

      // Replaying the EXACT same submit-results with same batchId -> idempotentReplay: true, 0 writes/alerts!
      const replayRes = await fetch(`${h.baseUrl}/api/worker/submit-results`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer test-worker-token-beta',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(submitPayload),
      });
      expect(replayRes.status).toBe(200);
      const replayBody = await replayRes.json();
      expect(replayBody.ok).toBe(true);
      expect(replayBody.idempotentReplay).toBe(true);
      expect(replayBody.curatedCount).toBe(0);
      expect(h.sentCards.length).toBe(cardsCountBeforeReplay);
      expect((await h.store.getAllEvents()).length).toBe(eventsCountBeforeReplay);

      // Early lease release via POST /api/worker/report-status with batchId on transient error
      const tErr = new Date('2026-12-24T15:00:00+08:00');
      await h.store.savePendingClusters([
        {
          id: 'clu-err-release-1',
          clusterId: 'clu-err-release-1',
          status: 'pending',
          domain: 'science',
          algoTitle: 'Transient error lease release check',
          algoSummary: 'Non-breaking cluster to verify immediate release on worker error.',
          algoScore: 7.2,
          fastTrackBreaking: false,
          sources: [{ sourceName: 'Nature', url: 'https://nature.com/err1' }],
          createdAt: tErr.toISOString(),
          dateKey: '2026-12-24',
        },
      ]);

      const errClaim = await h.agyBridge.getPendingBatches({ now: tErr });
      expect(errClaim.clusters).toHaveLength(1);
      expect(await h.store.getPendingClusters({ status: 'leased' })).toHaveLength(1);

      const reportRes = await fetch(`${h.baseUrl}/api/worker/report-status`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer test-worker-token-beta',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          status: 'error',
          message: 'Transient AGY CLI parse error',
          batchId: errClaim.batchId,
        }),
      });
      expect(reportRes.status).toBe(200);
      const reportBody = await reportRes.json();
      expect(reportBody.releasedClusterCount).toBe(1);

      // Lease was immediately released back to pending so another worker can pick it up without waiting 12m!
      expect(await h.store.getPendingClusters({ status: 'leased' })).toHaveLength(0);
      const pendingReclaimed = await h.store.getPendingClusters({ status: 'pending' });
      expect(pendingReclaimed.map((c) => c.id)).toEqual(['clu-err-release-1']);
    });
  });

  describe('Feishu 100% Chinese Gate, >= 9.0 Emergency Fallback & Single-Screen Condensed Digest', () => {
    it('blocks English algo_fallback at 8.7 from Feishu breaking/digest, allows >= 9.0 emergency fallback, and allows AGY Chinese at 8.6', async () => {
      const h = await startHarness();
      activeHarnesses.push(h);

      const now = new Date('2026-12-24T11:00:00+08:00');
      await h.store.upsertEvents([
        {
          id: 'evt-en-87',
          domain: 'tech_ai',
          titleZh: 'English Fallback Headline Below Nine Point Zero',
          summaryZh: 'Raw English snippet that must NOT flood Feishu.',
          importanceScore: 8.7,
          curatedBy: 'algo_fallback',
          isBreaking: true,
          breakingPushed: false,
          sources: [{ sourceName: 'TechCrunch', url: 'https://techcrunch.com/en-87' }],
          createdAt: now.toISOString(),
          publishedAt: now.toISOString(),
          dateKey: '2026-12-24',
        },
        {
          id: 'evt-en-92',
          domain: 'geopolitics',
          titleZh: 'Emergency Global Crisis Score Above Nine Point Two',
          summaryZh: 'Critical emergency development exceeding 9.0 threshold.',
          importanceScore: 9.2,
          curatedBy: 'algo_fallback',
          isBreaking: true,
          breakingPushed: false,
          sources: [{ sourceName: 'Reuters', url: 'https://reuters.com/en-92' }],
          createdAt: now.toISOString(),
          publishedAt: now.toISOString(),
          dateKey: '2026-12-24',
        },
        {
          id: 'evt-zh-86',
          domain: 'macro_finance',
          titleZh: '日本央行宣布意外加息并缩表',
          summaryZh: '日本央行将基准利率上调 25 个基点，日元汇率和日债收益率急升。',
          importanceScore: 8.6,
          curatedBy: 'agy',
          isBreaking: true,
          breakingPushed: false,
          sources: [{ sourceName: 'BOJ', url: 'https://boj.or.jp/zh-86' }],
          createdAt: now.toISOString(),
          publishedAt: now.toISOString(),
          dateKey: '2026-12-24',
        },
      ]);

      await h.orchestrator.runTick({ now, trigger: 'cron' });

      const redCards = h.sentCards.filter((c) => c.card?.header?.template === 'red');
      expect(redCards).toHaveLength(2);

      const allRedJson = JSON.stringify(redCards.map((c) => c.card));
      // 8.7 English fallback MUST be blocked from Feishu
      expect(allRedJson).not.toContain('English Fallback Headline Below Nine Point Zero');
      const blockedEv = await h.store.getEvent('evt-en-87');
      expect(blockedEv.breakingPushed).toBe(false);

      // 9.2 English emergency fallback MUST trigger compact emergency breaking card
      expect(allRedJson).toContain('Emergency Global Crisis Score Above Nine');
      expect(allRedJson).toContain('⚡ 特大突发（≥9.0）');
      expect((await h.store.getEvent('evt-en-92')).breakingPushed).toBe(true);

      // 8.6 AGY Chinese event MUST push normally
      expect(allRedJson).toContain('日本央行宣布意外加息并缩表');
      expect((await h.store.getEvent('evt-zh-86')).breakingPushed).toBe(true);
    });

    it('caps single-screen digest to AGY Chinese-only events, Top 2 per domain & max 8 total, and shows totalAvailable CTA count', async () => {
      const h = await startHarness();
      activeHarnesses.push(h);

      const digestTime = new Date('2026-12-24T20:06:00+08:00');
      const recentIso = new Date('2026-12-24T15:00:00+08:00').toISOString();
      const domains = ['tech_ai', 'geopolitics', 'macro_finance', 'science'];

      const seedEvents = [];
      // 4 domains x 4 AGY Chinese events = 16 AGY Chinese events
      for (const dom of domains) {
        for (let i = 1; i <= 4; i += 1) {
          seedEvents.push({
            id: `evt-agy-${dom}-${i}`,
            domain: dom,
            titleZh: `${dom} 精选事件第${i}条重要动态`,
            summaryZh: `高度浓缩的一句话中文摘要，说明第 ${i} 条核心影响。`,
            importanceScore: 8.4 - i * 0.2,
            curatedBy: 'agy',
            isBreaking: false,
            breakingPushed: true,
            sources: [{ sourceName: 'Reuters', url: `https://reuters.com/${dom}/${i}` }],
            createdAt: recentIso,
            publishedAt: recentIso,
            dateKey: '2026-12-24',
          });
        }
      }
      // Plus 3 high-score English algo_fallback events that MUST be excluded from Feishu digest
      for (let j = 1; j <= 3; j += 1) {
        seedEvents.push({
          id: `evt-en-fallback-${j}`,
          domain: 'tech_ai',
          titleZh: `Untranslated English Fallback Article ${j}`,
          summaryZh: 'Raw English snippet excluded from Feishu digest.',
          importanceScore: 9.5,
          curatedBy: 'algo_fallback',
          isBreaking: false,
          breakingPushed: true,
          sources: [{ sourceName: 'Wired', url: `https://wired.com/en-${j}` }],
          createdAt: recentIso,
          publishedAt: recentIso,
          dateKey: '2026-12-24',
        });
      }

      await h.store.upsertEvents(seedEvents);

      await h.orchestrator.runTick({ now: digestTime, trigger: 'cron' });

      const savedDigest = await h.store.getDigestByPeriodKey('2026-12-24-evening');
      expect(savedDigest).toBeTruthy();
      expect(savedDigest.totalEvents).toBe(8);
      expect(savedDigest.stats.totalAvailableEvents).toBe(19);

      for (const dom of domains) {
        expect(savedDigest.sections[dom]).toHaveLength(2);
        // Only the Top 2 highest-scoring AGY Chinese events per domain
        expect(savedDigest.sections[dom].map((e) => e.id)).toEqual([
          `evt-agy-${dom}-1`,
          `evt-agy-${dom}-2`,
        ]);
      }

      const blueCards = h.sentCards.filter((c) => c.card?.header?.template === 'blue');
      expect(blueCards).toHaveLength(1);
      const cardJson = JSON.stringify(blueCards[0].card);
      expect(cardJson).not.toContain('Untranslated English Fallback Article');
      expect(cardJson).toContain('查看全部 19 条完整情报 →');
    });

    it('sends concise Chinese waiting status card when 0 AGY Chinese events exist and defaults manual pushDigestNow promotePending=false', async () => {
      const h = await startHarness();
      activeHarnesses.push(h);

      const now = new Date('2026-12-24T16:00:00+08:00');
      // Seed pending raw English cluster AND an untranslated algo_fallback event (0 AGY Chinese events)
      await h.store.savePendingClusters([
        {
          id: 'clu-raw-en-pending-1',
          clusterId: 'clu-raw-en-pending-1',
          status: 'pending',
          domain: 'tech_ai',
          algoTitle: 'Raw English Pending Cluster Never Dumped Manually',
          algoSummary: 'Unprocessed English cluster waiting for AGY.',
          algoScore: 8.4,
          fastTrackBreaking: false,
          sources: [{ sourceName: 'The Verge', url: 'https://theverge.com/pending-1' }],
          createdAt: now.toISOString(),
          dateKey: '2026-12-24',
        },
      ]);
      await h.store.upsertEvents([
        {
          id: 'evt-only-en-fallback',
          domain: 'science',
          titleZh: 'Raw English Science Article In Console Only',
          summaryZh: 'English fallback item kept in web console.',
          importanceScore: 8.3,
          curatedBy: 'algo_fallback',
          isBreaking: false,
          breakingPushed: false,
          sources: [{ sourceName: 'Nature', url: 'https://nature.com/en-only' }],
          createdAt: now.toISOString(),
          publishedAt: now.toISOString(),
          dateKey: '2026-12-24',
        },
      ]);

      // Trigger manual digest via HTTP POST /api/admin/push-digest-now with empty body {}
      const res = await fetch(`${h.baseUrl}/api/admin/push-digest-now`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer any-owner-token',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ now: now.toISOString() }),
      });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.ok).toBe(true);
      expect(body.digest.totalEvents).toBe(0);

      // Pending cluster MUST still be 'pending' (NOT promoted by manual digest default!)
      const pendingAfter = await h.store.getPendingClusters({ status: 'pending' });
      expect(pendingAfter.map((c) => c.id)).toEqual(['clu-raw-en-pending-1']);

      // Feishu card MUST be a clean Chinese waiting notice with ZERO raw English titles
      expect(h.sentCards).toHaveLength(1);
      const cardJson = JSON.stringify(h.sentCards[0].card);
      expect(cardJson).not.toContain('Raw English Pending Cluster');
      expect(cardJson).not.toContain('Raw English Science Article');
      expect(cardJson).toContain('为避免未翻译英文原稿刷屏');
      expect(cardJson).toContain('等待 AGY 中文精炼');
    });
  });

  describe('Dual-redundancy instant digest dispatch & 120-minute window idempotency (#91)', () => {
    it('dispatches morning digest immediately on 08:02 AGY submit-results using fresh overview, and blocks duplicate sends on 08:30 cron & 09:02 AGY submit', async () => {
      const t0801 = new Date('2026-12-25T00:01:00Z'); // 08:01 UTC+8
      const t0802 = new Date('2026-12-25T00:02:00Z'); // 08:02 UTC+8
      const t0830 = new Date('2026-12-25T00:30:00Z'); // 08:30 UTC+8
      const t0902 = new Date('2026-12-25T01:02:00Z'); // 09:02 UTC+8

      let fetchCalls = 0;
      const h = await startHarness({
        fetchDueSourcesImpl: async (_sources, { now }) => {
          fetchCalls += 1;
          if (fetchCalls === 1) {
            return {
              items: [
                {
                  rawId: 'xmas-fed-1',
                  sourceId: 'reuters_world',
                  sourceName: 'Reuters',
                  domain: 'macro_finance',
                  title: 'Major central banks maintain stable year-end dollar liquidity operations',
                  url: 'https://reuters.com/markets/central-banks-liquidity-2026-12-25',
                  snippet: 'Central banks across Asia and Europe report smooth year-end funding markets.',
                  publishedAt: now.toISOString(),
                  authorityWeight: 0.95,
                },
              ],
              sourceUpdates: [],
              stats: { due: 1, fetched: 1, failed: 0 },
            };
          }
          return { items: [], sourceUpdates: [], stats: { due: 0, fetched: 0, failed: 0 } };
        },
      });
      activeHarnesses.push(h);

      // 1. At 08:01 UTC+8 (stale lastTickAt), AGY polls GET /api/worker/pending-batches:
      //    catch-up runs with skipDigest: true (NO premature digest before AGY curates!), returns cluster + needsDigestOverview: true
      const batchRes = await fetch(
        `${h.baseUrl}/api/worker/pending-batches?now=${encodeURIComponent(t0801.toISOString())}`,
        { headers: { Authorization: 'Bearer test-worker-token-beta' } }
      );
      expect(batchRes.status).toBe(200);
      const batchBody = await batchRes.json();
      expect(batchBody.catchupTriggered).toBe(true);
      expect(batchBody.digestDispatched).toBe(false);
      expect(batchBody.shouldRunLlm).toBe(true);
      expect(batchBody.needsDigestOverview).toBe(true);
      expect(batchBody.targetPeriodKey).toBe('2026-12-25-morning');
      expect(batchBody.clusters).toHaveLength(1);
      // Zero indigo morning digests sent yet!
      expect(h.sentCards.filter((c) => c.card?.header?.template === 'indigo')).toHaveLength(0);

      // 2. At 08:02 UTC+8, AGY posts Chinese curated event + digestOverviewZh -> morning digest fires IMMEDIATELY!
      const freshOverview =
        '• 全球主要央行年末美元流动性保持平稳\n• 欧亚资金市场跨年利率未现剧烈波动\n• 市场关注新年首月政策指引';
      const submitRes = await fetch(`${h.baseUrl}/api/worker/submit-results`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer test-worker-token-beta',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          now: t0802.toISOString(),
          batchId: batchBody.batchId,
          targetDigestSlot: batchBody.targetDigestSlot,
          targetPeriodKey: batchBody.targetPeriodKey,
          events: [
            {
              clusterIds: [batchBody.clusters[0].id],
              domain: 'macro_finance',
              titleZh: '主要央行年末美元流动性操作平稳',
              summaryZh: '欧亚主要央行表示年末跨境资金面充裕，融资利率维持在政策目标区间内。',
              importanceScore: 8.1,
              tags: ['央行', '流动性'],
              isBreaking: false,
            },
          ],
          digestOverviewZh: freshOverview,
        }),
      });
      expect(submitRes.status).toBe(200);
      const submitBody = await submitRes.json();
      expect(submitBody.digestDispatched).toBe(true);
      expect(submitBody.digestPeriodKey).toBe('2026-12-25-morning');

      const indigoCardsAfterSubmit = h.sentCards.filter(
        (c) => c.card?.header?.template === 'indigo'
      );
      expect(indigoCardsAfterSubmit).toHaveLength(1);
      const sentDigestJson = JSON.stringify(indigoCardsAfterSubmit[0].card);
      expect(sentDigestJson).toContain('全球主要央行年末美元流动性保持平稳');
      expect(sentDigestJson).toContain('主要央行年末美元流动性操作平稳');

      // 3. Subsequent 08:30 cron tick MUST NOT send a second morning digest
      const cron0830 = await h.orchestrator.runTick({ now: t0830, trigger: 'cron' });
      expect(cron0830.stats.digestDispatched).toBe(false);
      expect(h.sentCards.filter((c) => c.card?.header?.template === 'indigo')).toHaveLength(1);

      // 4. Subsequent 09:02 AGY submit (still inside 120-min window) MUST NOT send a second morning digest
      const submit0902Res = await fetch(`${h.baseUrl}/api/worker/submit-results`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer test-worker-token-beta',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          now: t0902.toISOString(),
          events: [
            {
              domain: 'science',
              titleZh: '量子纠错实验刷新相干时间纪录',
              summaryZh: '研究团队在超导量子比特阵列上实现逻辑错误率显著下降。',
              importanceScore: 7.9,
              tags: ['量子计算'],
              isBreaking: false,
            },
          ],
          digestOverviewZh: null,
        }),
      });
      expect(submit0902Res.status).toBe(200);
      const submit0902Body = await submit0902Res.json();
      expect(submit0902Body.digestDispatched).toBe(false);
      expect(h.sentCards.filter((c) => c.card?.header?.template === 'indigo')).toHaveLength(1);
    });

    it('still dispatches due morning digest on 08:02 pending-batches when 0 new clusters arrive (shouldRunLlm: false) and supports 120-min window recovery at 09:30', async () => {
      // Part A: 08:02 pending-batches with 0 new clusters & pre-existing pendingOverview -> dispatches immediately
      const h1 = await startHarness();
      activeHarnesses.push(h1);

      const t0800 = new Date('2026-12-25T00:00:00Z'); // 08:00 UTC+8
      const t0802 = new Date('2026-12-25T00:02:00Z'); // 08:02 UTC+8

      await h1.store.upsertEvents([
        {
          id: 'evt-pre-curated-1',
          domain: 'tech_ai',
          titleZh: '新一代开源多模态模型正式发布',
          summaryZh: '该开源模型在代码与视觉推理评测中达到领先水平。',
          importanceScore: 8.2,
          curatedBy: 'agy',
          isBreaking: false,
          breakingPushed: true,
          sources: [{ sourceName: 'Hugging Face', url: 'https://huggingface.co/blog/release' }],
          createdAt: new Date('2026-12-24T23:00:00Z').toISOString(),
          publishedAt: new Date('2026-12-24T23:00:00Z').toISOString(),
          dateKey: '2026-12-25',
        },
      ]);
      // Mark lastTickAt fresh and pendingOverview already generated at 07:45 so shouldRunLlm === false
      await h1.store.saveAgyHealth({
        lastTickAt: t0800.toISOString(),
        pendingOverview: {
          overviewZh: '• 开源多模态模型推理性能跃升\n• 全球算力生态持续演进',
          slot: 'morning',
          periodKey: '2026-12-25-morning',
          generatedAt: new Date('2026-12-24T23:45:00Z').toISOString(),
        },
      });

      const res0802 = await fetch(
        `${h1.baseUrl}/api/worker/pending-batches?now=${encodeURIComponent(t0802.toISOString())}`,
        { headers: { Authorization: 'Bearer test-worker-token-beta' } }
      );
      expect(res0802.status).toBe(200);
      const body0802 = await res0802.json();
      expect(body0802.shouldRunLlm).toBe(false);
      expect(body0802.digestDispatched).toBe(true);
      expect(body0802.digestPeriodKey).toBe('2026-12-25-morning');
      expect(h1.sentCards.filter((c) => c.card?.header?.template === 'indigo')).toHaveLength(1);

      // Part B: Missed 08:00 slot recovered cleanly at 09:30 UTC+8 (90m late, inside 120m window)
      const h2 = await startHarness();
      activeHarnesses.push(h2);
      const t0930 = new Date('2026-12-25T01:30:00Z'); // 09:30 UTC+8
      await h2.store.upsertEvents([
        {
          id: 'evt-late-window-1',
          domain: 'science',
          titleZh: '核聚变等离子体约束时间再破纪录',
          summaryZh: '国际联合实验装置实现更长稳态运行。',
          importanceScore: 8.3,
          curatedBy: 'agy',
          isBreaking: false,
          breakingPushed: true,
          sources: [{ sourceName: 'Nature', url: 'https://nature.com/fusion-2026' }],
          createdAt: new Date('2026-12-25T00:30:00Z').toISOString(),
          publishedAt: new Date('2026-12-25T00:30:00Z').toISOString(),
          dateKey: '2026-12-25',
        },
      ]);

      const lateRes = await h2.orchestrator.dispatchDueDigestIfReady({
        now: t0930,
        forceIgnoreWait: true,
      });
      expect(lateRes.dispatched).toBe(true);
      expect(lateRes.periodKey).toBe('2026-12-25-morning');
      expect(h2.sentCards.filter((c) => c.card?.header?.template === 'indigo')).toHaveLength(1);

      // Calling again at 09:45 returns already_sent with 0 extra pushes
      const dupRes = await h2.orchestrator.dispatchDueDigestIfReady({
        now: new Date('2026-12-25T01:45:00Z'),
        forceIgnoreWait: true,
      });
      expect(dupRes.dispatched).toBe(false);
      expect(dupRes.reason).toBe('already_sent');
      expect(h2.sentCards.filter((c) => c.card?.header?.template === 'indigo')).toHaveLength(1);
    });
  });

  describe('AGY Watchdog silence gating & silent 6h stale low-score tail cleanup (#97)', () => {
    it('computes getAgySilenceMs using latest of lastHeartbeatAt / lastSuccessAt and returns Infinity when never checked in', () => {
      const nowMs = Date.parse('2026-12-25T09:39:00+08:00');
      expect(getAgySilenceMs({}, nowMs)).toBe(Infinity);
      expect(getAgySilenceMs({ lastHeartbeatAt: null, lastSuccessAt: null }, nowMs)).toBe(Infinity);

      // 35 minutes since lastSuccessAt (09:04), 36 minutes since lastHeartbeatAt (09:03) -> 35m
      const silenceMs = getAgySilenceMs(
        {
          lastHeartbeatAt: '2026-12-25T09:03:00+08:00',
          lastSuccessAt: '2026-12-25T09:04:00+08:00',
        },
        nowMs
      );
      expect(silenceMs).toBe(35 * 60_000);

      // Future timestamp (clock skew) clamps cleanly to 0
      expect(
        getAgySilenceMs({ lastHeartbeatAt: '2026-12-25T09:45:00+08:00' }, nowMs)
      ).toBe(0);
    });

    it('suppresses false-positive watchdog alerts when AGY checked in 35m ago despite >95m leftover clusters, and silently archives >=6h <7.0 low-score tail only', async () => {
      const h = await startHarness();
      activeHarnesses.push(h);

      await h.store.saveSettings({ agyHeartbeatTimeoutMinutes: 95 });
      await h.store.saveAgyHealth({
        status: 'healthy',
        lastHeartbeatAt: '2026-12-25T09:03:00+08:00',
        lastSuccessAt: '2026-12-25T09:04:00+08:00',
      });

      await h.store.savePendingClusters([
        {
          id: 'clu-leftover-2h39m-low',
          clusterId: 'clu-leftover-2h39m-low',
          status: 'pending',
          domain: 'tech_ai',
          algoTitle: 'Routine low-score cluster waiting 2h39m',
          algoSummary: 'Low-score leftover from 07:00 (< 6h old).',
          algoScore: 6.2,
          fastTrackBreaking: false,
          sources: [{ sourceName: 'TechCrunch', url: 'https://techcrunch.com/l1' }],
          createdAt: '2026-12-25T07:00:00+08:00',
          dateKey: '2026-12-25',
        },
        {
          id: 'clu-stale-tail-6h39m-low',
          clusterId: 'clu-stale-tail-6h39m-low',
          status: 'pending',
          domain: 'geopolitics',
          algoTitle: 'Very old low-score overnight cluster (>6h)',
          algoSummary: 'Low-score tail from 03:00 (>= 6h old) eligible for silent cleanup.',
          algoScore: 5.8,
          fastTrackBreaking: false,
          sources: [{ sourceName: 'BBC', url: 'https://bbc.co.uk/stale-tail' }],
          createdAt: '2026-12-25T03:00:00+08:00',
          dateKey: '2026-12-25',
        },
        {
          id: 'clu-old-high-score-7h',
          clusterId: 'clu-old-high-score-7h',
          status: 'pending',
          domain: 'science',
          algoTitle: 'Old high-score science cluster (>=7.0, must NOT be tail-swept)',
          algoSummary: 'High score >= 7.0 stays pending for AGY.',
          algoScore: 7.5,
          fastTrackBreaking: false,
          sources: [{ sourceName: 'Nature', url: 'https://nature.com/high-old' }],
          createdAt: '2026-12-25T02:00:00+08:00',
          dateKey: '2026-12-25',
        },
      ]);

      // Run cron tick at 09:39 UTC+8 (only 35m after AGY's 09:04 success, well under 95m threshold!)
      const res = await h.orchestrator.runTick({
        now: new Date('2026-12-25T09:39:00+08:00'),
        trigger: 'cron',
      });

      expect(res.stats.watchdogTriggered).toBe(false);
      expect(res.stats.watchdogAlertSent).toBe(false);
      expect(res.stats.staleTailArchivedCount).toBe(1);

      // ZERO orange Feishu alerts & AGY stays healthy
      expect(h.sentCards.filter((c) => c.card?.header?.template === 'orange')).toHaveLength(0);
      expect((await h.store.getAgyHealth()).status).toBe('healthy');

      // Only the >=6h <7.0 cluster was silently archived with fallbackReason 'stale_low_score_tail'
      const remainingPending = await h.store.getPendingClusters({ status: 'pending' });
      expect(remainingPending.map((c) => c.id).sort()).toEqual([
        'clu-leftover-2h39m-low',
        'clu-old-high-score-7h',
      ]);
      const archivedEvents = await h.store.listEvents({ limit: 10 });
      const tailEvent = archivedEvents.find((e) => e.fallbackReason === 'stale_low_score_tail');
      expect(tailEvent).toBeDefined();
      expect(tailEvent.curatedBy).toBe('algo_fallback');
    });

    it('preserves fresh pending clusters for healthy active AGY during 08:06 digest dispatch without false offline alerts', async () => {
      const h = await startHarness();
      activeHarnesses.push(h);

      await h.store.saveSettings({ agyHeartbeatTimeoutMinutes: 95 });
      await h.store.saveAgyHealth({
        status: 'healthy',
        lastHeartbeatAt: '2026-12-25T08:01:00+08:00',
        lastSuccessAt: '2026-12-25T08:01:30+08:00',
      });

      await h.store.upsertEvents([
        {
          id: 'evt-morning-zh-ready',
          domain: 'macro_finance',
          titleZh: '央行年末流动性投放维持充裕',
          summaryZh: '隔夜资金利率平稳运行。',
          importanceScore: 8.1,
          curatedBy: 'agy',
          isBreaking: false,
          breakingPushed: true,
          sources: [{ sourceName: 'Reuters', url: 'https://reuters.com/m1' }],
          createdAt: '2026-12-25T07:50:00+08:00',
          publishedAt: '2026-12-25T07:50:00+08:00',
          dateKey: '2026-12-25',
        },
      ]);

      await h.store.savePendingClusters([
        {
          id: 'clu-fresh-0802',
          clusterId: 'clu-fresh-0802',
          status: 'pending',
          domain: 'tech_ai',
          algoTitle: 'Fresh cluster ingested at 08:02 for next AGY run',
          algoSummary: 'Must NOT be stolen by algo_fallback while AGY is healthy & active.',
          algoScore: 7.4,
          fastTrackBreaking: false,
          sources: [{ sourceName: 'OpenAI', url: 'https://openai.com/fresh-0802' }],
          createdAt: '2026-12-25T08:02:00+08:00',
          dateKey: '2026-12-25',
        },
      ]);

      const res = await h.orchestrator.runTick({
        now: new Date('2026-12-25T08:06:00+08:00'),
        trigger: 'cron',
      });

      expect(res.stats.digestDispatched).toBe(true);
      expect(res.stats.watchdogTriggered).toBe(false);
      expect(h.sentCards.filter((c) => c.card?.header?.template === 'indigo')).toHaveLength(1);
      expect(h.sentCards.filter((c) => c.card?.header?.template === 'orange')).toHaveLength(0);
      expect((await h.store.getAgyHealth()).status).toBe('healthy');

      // Fresh pending cluster remains untouched for AGY!
      const stillPending = await h.store.getPendingClusters({ status: 'pending' });
      expect(stillPending.map((c) => c.id)).toEqual(['clu-fresh-0802']);
    });

    it('still triggers orange watchdog alert once and promotes pending clusters when AGY is genuinely silent >= heartbeatTimeoutMinutes', async () => {
      const h = await startHarness();
      activeHarnesses.push(h);

      await h.store.saveSettings({ agyHeartbeatTimeoutMinutes: 95 });
      await h.store.saveAgyHealth({
        status: 'healthy',
        lastHeartbeatAt: '2026-12-25T09:00:00+08:00',
        lastSuccessAt: '2026-12-25T09:00:00+08:00',
      });

      await h.store.savePendingClusters([
        {
          id: 'clu-true-silence-1',
          clusterId: 'clu-true-silence-1',
          status: 'pending',
          domain: 'geopolitics',
          algoTitle: 'Major summit communique awaiting analysis',
          algoSummary: 'Pending for 95+ min while AGY is genuinely silent.',
          algoScore: 8.1,
          fastTrackBreaking: false,
          sources: [{ sourceName: 'Reuters', url: 'https://reuters.com/summit' }],
          createdAt: '2026-12-25T09:02:00+08:00',
          dateKey: '2026-12-25',
        },
      ]);

      // 100 minutes after last AGY heartbeat (>= 95m) AND 98 minutes after cluster creation
      const res = await h.orchestrator.runTick({
        now: new Date('2026-12-25T10:40:00+08:00'),
        trigger: 'cron',
      });

      expect(res.stats.watchdogTriggered).toBe(true);
      expect(res.stats.watchdogAlertSent).toBe(true);
      const orangeCards = h.sentCards.filter((c) => c.card?.header?.template === 'orange');
      expect(orangeCards).toHaveLength(1);
      expect(JSON.stringify(orangeCards[0].card)).toContain('AGY 分析端已静默超过 95 分钟');
      expect((await h.store.getAgyHealth()).status).toBe('offline');
      expect(await h.store.getPendingClusters({ status: 'pending' })).toHaveLength(0);
    });
  });

  describe('Firestore read-unit optimizations: point-gets, 0-read idle reclaim, metadataOnly & 24h consumed cluster cleanup (#103)', () => {
    it('uses getPendingClustersByIds (never status: all scan) in submitResults and skips pending_clusters queries during idle reclaimExpiredLeases', async () => {
      const h = await startHarness();
      activeHarnesses.push(h);

      const getClustersSpy = vi.spyOn(h.store, 'getPendingClusters');
      const getByIdsSpy = vi.spyOn(h.store, 'getPendingClustersByIds');

      // Idle reclaimExpiredLeases with no activeBatches must perform 0 pending_clusters queries
      const idleReclaim = await h.agyBridge.reclaimExpiredLeases(new Date('2026-12-25T10:00:00+08:00'));
      expect(idleReclaim.reclaimedCount).toBe(0);
      expect(getClustersSpy).not.toHaveBeenCalled();
      expect(getByIdsSpy).not.toHaveBeenCalled();

      // Seed 1 pending cluster, claim it, and submit results
      const t0 = new Date('2026-12-25T10:05:00+08:00');
      await h.store.savePendingClusters([
        {
          id: 'clu-pointget-1',
          clusterId: 'clu-pointget-1',
          status: 'pending',
          domain: 'tech_ai',
          algoTitle: 'Point-get optimization test cluster',
          algoSummary: 'Verifies getPendingClustersByIds replaces full scan.',
          algoScore: 8.0,
          fastTrackBreaking: false,
          sources: [{ sourceName: 'OpenAI', url: 'https://openai.com/pg-1' }],
          createdAt: t0.toISOString(),
          dateKey: '2026-12-25',
        },
      ]);

      const claimed = await h.agyBridge.getPendingBatches({ now: t0 });
      getClustersSpy.mockClear();
      getByIdsSpy.mockClear();

      // Reclaim while batch lease is unexpired -> still 0 pending_clusters queries!
      const unexpiredReclaim = await h.agyBridge.reclaimExpiredLeases(
        new Date(t0.getTime() + 60_000)
      );
      expect(unexpiredReclaim.reclaimedCount).toBe(0);
      expect(getClustersSpy).not.toHaveBeenCalled();
      expect(getByIdsSpy).not.toHaveBeenCalled();

      // submitResults uses getPendingClustersByIds and NEVER calls getPendingClusters({ status: 'all' })
      await h.agyBridge.submitResults(
        {
          batchId: claimed.batchId,
          events: [
            {
              clusterIds: ['clu-pointget-1'],
              domain: 'tech_ai',
              titleZh: '点查优化验证事件标题',
              summaryZh: '验证回传精炼结果仅通过主键点查关联聚类。',
              importanceScore: 8.0,
              tags: ['优化'],
              isBreaking: false,
            },
          ],
        },
        { now: new Date(t0.getTime() + 120_000) }
      );

      expect(getByIdsSpy).toHaveBeenCalledWith(['clu-pointget-1']);
      expect(
        getClustersSpy.mock.calls.some(([arg]) => arg && arg.status === 'all')
      ).toBe(false);
    });

    it('uses metadataOnly projections in digest & Step 7 purge and cleans up consumed pending_clusters older than 24h', async () => {
      const h = await startHarness();
      activeHarnesses.push(h);

      const purgeTime = new Date('2026-12-25T04:10:00+08:00'); // Inside widened 03:00-05:59 purge window
      const old30hIso = new Date(purgeTime.getTime() - 30 * 3600_000).toISOString();
      const recent6hIso = new Date(purgeTime.getTime() - 6 * 3600_000).toISOString();

      await h.store.savePendingClusters([
        {
          id: 'clu-old-curated',
          status: 'curated',
          domain: 'tech_ai',
          createdAt: old30hIso,
          updatedAt: old30hIso,
          dateKey: '2026-12-23',
        },
        {
          id: 'clu-old-discarded',
          status: 'discarded_by_agy',
          domain: 'geopolitics',
          createdAt: old30hIso,
          updatedAt: old30hIso,
          dateKey: '2026-12-23',
        },
        {
          id: 'clu-old-fallback',
          status: 'fallback_promoted',
          domain: 'science',
          createdAt: old30hIso,
          updatedAt: old30hIso,
          dateKey: '2026-12-23',
        },
        {
          id: 'clu-recent-curated',
          status: 'curated',
          domain: 'tech_ai',
          createdAt: recent6hIso,
          updatedAt: recent6hIso,
          dateKey: '2026-12-24',
        },
        {
          id: 'clu-active-pending',
          status: 'pending',
          domain: 'macro_finance',
          createdAt: old30hIso,
          updatedAt: old30hIso,
          dateKey: '2026-12-23',
        },
      ]);
      // Explicitly backdate updatedAt on memory store entries (savePendingClusters sets updatedAt=now)
      const allNow = await h.store.getPendingClusters({ status: 'all', limit: 50 });
      expect(allNow).toHaveLength(5);

      // Spy on metadataOnly calls during Step 7 purge and digest
      const getAllRawSpy = vi.spyOn(h.store, 'getAllRawBatches');
      const getAllEventsSpy = vi.spyOn(h.store, 'getAllEvents');
      const getRawByDateSpy = vi.spyOn(h.store, 'getRawBatchesByDate');
      const getConsumedSpy = vi.spyOn(h.store, 'getConsumedPendingClustersOlderThan');

      // Override getConsumedPendingClustersOlderThan timestamps cleanly by directly testing the store helper with a future cutoff,
      // AND verify orchestrator invokes it during Step 7 at 04:10 UTC+8!
      const futureCutoffIds = await h.store.getConsumedPendingClustersOlderThan(
        new Date(Date.now() + 60_000).toISOString(),
        400
      );
      expect(futureCutoffIds.sort()).toEqual([
        'clu-old-curated',
        'clu-old-discarded',
        'clu-old-fallback',
        'clu-recent-curated',
      ]);
      // Active pending cluster must NEVER be returned for consumed cleanup
      expect(futureCutoffIds).not.toContain('clu-active-pending');

      // Now return the 3 >24h consumed IDs via spy during Step 7 runTick (since savePendingClusters stamps updatedAt = Date.now())
      getConsumedSpy.mockClear();
      getConsumedSpy.mockResolvedValueOnce([
        'clu-old-curated',
        'clu-old-discarded',
        'clu-old-fallback',
      ]);

      const tickRes = await h.orchestrator.runTick({ now: purgeTime, trigger: 'cron' });
      expect(getAllRawSpy).toHaveBeenCalledWith({ metadataOnly: true });
      expect(getAllEventsSpy).toHaveBeenCalledWith({ metadataOnly: true });
      expect(getConsumedSpy).toHaveBeenCalledTimes(1);
      expect(tickRes.stats.purgedConsumedClusters).toBe(3);

      const afterClusters = await h.store.getPendingClusters({ status: 'all', limit: 50 });
      expect(afterClusters.map((c) => c.id).sort()).toEqual([
        'clu-active-pending',
        'clu-recent-curated',
      ]);

      // Verify digest uses metadataOnly: true for getRawBatchesByDate
      await h.orchestrator.pushDigestNow({ now: new Date('2026-12-25T08:10:00+08:00') });
      expect(getRawByDateSpy).toHaveBeenCalledWith('2026-12-25', { metadataOnly: true });
    });
  });
});
