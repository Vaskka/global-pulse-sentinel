import crypto from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  computeFeishuSignature,
  buildBreakingCard,
  buildDigestCards,
  buildQuotaAlertCard,
  buildTestCard,
  sendFeishuCard,
} from '../src/server/push/feishuNotifier.js';

describe('feishuNotifier', () => {
  it('computes exact Feishu webhook v2 HMAC-SHA256 signature (key = timestamp\\nsecret, empty message, base64)', () => {
    const timestamp = '1700000000';
    const secret = 'feishu-test-secret';
    const expected = crypto
      .createHmac('sha256', `${timestamp}\n${secret}`)
      .update('')
      .digest('base64');

    // Pin against precomputed reference vector so key/message swap bugs are caught immediately
    expect(expected).toBe('e3MJ8Q5llVxGJ8pVkGPBhexDAgjvYqpjPP1GkY9XceI=');
    expect(computeFeishuSignature(timestamp, secret)).toBe(expected);
    expect(computeFeishuSignature(1700000000, secret)).toBe(expected);
  });

  it('builds a red breaking alert card with title, score, sources, console URL, and fallback notice when applicable', () => {
    const event = {
      id: 'evt-breaking-1',
      domain: 'geopolitics',
      titleZh: '中东局势突发重大停火协议达成',
      summaryZh: '多方代表在日内瓦签署全面停火框架，国际原油期货应声大跌超过 5%。',
      importanceScore: 9.2,
      curatedBy: 'algo_fallback',
      sources: [
        { sourceName: 'Reuters', title: 'Ceasefire deal reached', url: 'https://reuters.com/deal' },
        { sourceName: 'BBC World', title: 'Major ceasefire announced', url: 'https://bbc.com/deal' },
      ],
    };

    const card = buildBreakingCard(event, { consoleUrl: 'https://sentinel.cloud.run' });
    expect(card.header.template).toBe('red');
    const serialized = JSON.stringify(card);
    expect(serialized).toContain('🚨');
    expect(serialized).toContain(event.titleZh);
    expect(serialized).toContain('9.2');
    expect(serialized).toContain('https://reuters.com/deal');
    expect(serialized).toContain('https://sentinel.cloud.run');
    // Fallback mode should include clear indicator
    expect(serialized).toMatch(/算法|兜底|fallback/i);
  });

  it('builds orange quota-exhausted alert card and green recovery card', () => {
    const alertCard = buildQuotaAlertCard(
      {
        status: 'quota_exhausted',
        message: 'AGY subscription daily quota exhausted',
        pendingClustersCount: 17,
        resetHint: '预计次日 UTC 00:00 恢复',
      },
      { consoleUrl: 'https://sentinel.cloud.run' }
    );
    expect(alertCard.header.template).toBe('orange');
    const alertJson = JSON.stringify(alertCard);
    expect(alertJson).toContain('AGY');
    expect(alertJson).toContain('17 个');
    expect(alertJson).toMatch(/算法|兜底/);

    const recoveryCard = buildQuotaAlertCard(
      {
        status: 'healthy',
        message: 'AGY worker resumed normal processing',
      },
      { consoleUrl: 'https://sentinel.cloud.run' }
    );
    expect(recoveryCard.header.template).toBe('green');
    const recoveryJson = JSON.stringify(recoveryCard);
    expect(recoveryJson).toContain('恢复');
  });

  it('builds indigo morning digest with 🌙 夜间重磅回顾 and blue evening digest', () => {
    const morningDigest = {
      periodKey: '2026-12-24-morning',
      slot: 'morning',
      dateKey: '2026-12-24',
      overviewZh: '今日全球关注美联储意外降息与核聚变持续净能量增益突破。',
      overnightBreaking: [
        {
          id: 'night-1',
          domain: 'macro_finance',
          titleZh: '美联储凌晨紧急宣布降息 50 个基点',
          summaryZh: '美联储称流动性压力与通胀快速降温促使提前宽松。',
          importanceScore: 9.4,
          sources: [{ sourceName: 'Reuters', url: 'https://reuters.com/fed-cut' }],
        },
      ],
      sections: {
        tech_ai: [
          {
            id: 'ai-1',
            domain: 'tech_ai',
            titleZh: 'DeepMind 发布新一代推理大模型',
            summaryZh: '在国际奥数和前沿物理基准取得显著跃升。',
            importanceScore: 8.6,
            sources: [{ sourceName: 'DeepMind', url: 'https://deepmind.google/blog/model' }],
          },
        ],
        geopolitics: [],
        macro_finance: [],
        science: [
          {
            id: 'sci-1',
            domain: 'science',
            titleZh: 'Nature 报道托卡马克核聚变实现持续净增益',
            summaryZh: '实验持续燃烧时间创下新高。',
            importanceScore: 8.8,
            sources: [{ sourceName: 'Nature', url: 'https://nature.com/fusion' }],
          },
        ],
      },
      stats: { totalIngested: 312 },
      health: {
        agyStatus: 'healthy',
        degradedSourcesCount: 2,
        backedOffSourcesCount: 1,
        coldBackupLagDays: 9,
      },
    };

    const morningCards = buildDigestCards(morningDigest, {
      consoleUrl: 'https://sentinel.cloud.run',
      maxBytes: 24000,
    });
    expect(Array.isArray(morningCards)).toBe(true);
    expect(morningCards.length).toBeGreaterThanOrEqual(1);
    expect(morningCards[0].header.template).toBe('indigo');
    const morningJson = JSON.stringify(morningCards);
    expect(morningJson).toContain('全球核心脉络');
    expect(morningJson).toContain('🌙 夜间重磅回顾');
    expect(morningJson).toContain('美联储凌晨紧急宣布降息 50 个基点');
    expect(morningJson).toContain('DeepMind 发布新一代推理大模型');
    expect(morningJson).toContain('312');
    expect(morningJson).toContain('冷备提醒');

    const eveningCards = buildDigestCards(
      { ...morningDigest, periodKey: '2026-12-24-evening', slot: 'evening', overnightBreaking: [] },
      { consoleUrl: 'https://sentinel.cloud.run', maxBytes: 24000 }
    );
    expect(eveningCards[0].header.template).toBe('blue');
  });

  it('auto-splits oversized 20-event digest into multiple valid JSON cards each <= 24000 bytes without losing any event', () => {
    const domains = ['tech_ai', 'geopolitics', 'macro_finance', 'science'];
    const sections = { tech_ai: [], geopolitics: [], macro_finance: [], science: [] };
    const allTitles = [];

    for (let i = 1; i <= 20; i += 1) {
      const domain = domains[(i - 1) % domains.length];
      const titleZh = `全球重磅事件编号-${String(i).padStart(2, '0')}：多国联合推进关键前沿突破与战略重构`;
      allTitles.push(titleZh);
      sections[domain].push({
        id: `evt-long-${i}`,
        domain,
        titleZh,
        summaryZh: `深度研判第 ${i} 条：${'该事件对全球供应链、资本市场定价、地缘战略平衡与前沿科研范式产生深远影响，各大权威机构均发布了跟踪简报与风险评估。'.repeat(
          6
        )}`,
        importanceScore: 8.0 + (i % 10) * 0.1,
        sources: [
          { sourceName: 'Reuters', url: `https://reuters.com/article/global-event-${i}-primary` },
          { sourceName: 'Financial Times', url: `https://ft.com/content/global-event-${i}-analysis` },
          { sourceName: 'Nature News', url: `https://nature.com/articles/global-event-${i}-study` },
        ],
      });
    }

    const oversizedDigest = {
      periodKey: '2026-12-24-evening',
      slot: 'evening',
      dateKey: '2026-12-24',
      overviewZh: '今日全球四大核心赛道均出现密集高影响事件，涵盖央行利率转向、前沿大模型发布与基础科学里程碑。'.repeat(3),
      overnightBreaking: [],
      sections,
      stats: { totalIngested: 845 },
      health: { agyStatus: 'healthy', degradedSourcesCount: 0, coldBackupLagDays: 0 },
    };

    const maxBytes = 24000;
    const cards = buildDigestCards(oversizedDigest, {
      consoleUrl: 'https://sentinel.cloud.run',
      maxBytes,
    });

    expect(cards.length).toBeGreaterThan(1);

    let combinedSerialized = '';
    for (let i = 0; i < cards.length; i += 1) {
      const card = cards[i];
      const json = JSON.stringify(card);
      expect(() => JSON.parse(json)).not.toThrow();
      const byteLen = Buffer.byteLength(json, 'utf8');
      expect(byteLen).toBeLessThanOrEqual(maxBytes);
      expect(card.header.title.content).toContain(`(${i + 1}/${cards.length})`);
      combinedSerialized += json;
    }

    // Every single one of the 20 events MUST survive the split
    for (const title of allTitles) {
      expect(combinedSerialized).toContain(title);
    }
  });

  it('builds a valid test card and sends signed Feishu webhook requests (and flags non-zero codes / HTTP failures)', async () => {
    const testCard = buildTestCard({ consoleUrl: 'https://sentinel.cloud.run' });
    expect(testCard).toBeDefined();
    expect(testCard.header).toBeDefined();

    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ code: 0, msg: 'success' }),
      text: async () => JSON.stringify({ code: 0, msg: 'success' }),
    });

    const result = await sendFeishuCard({
      webhookUrl: 'https://open.feishu.cn/open-apis/bot/v2/hook/test-id',
      secret: 'my-feishu-secret',
      card: testCard,
      fetchImpl: fetchMock,
    });

    expect(result.ok).toBe(true);
    expect(result.code).toBe(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [calledUrl, init] = fetchMock.mock.calls[0];
    expect(calledUrl).toBe('https://open.feishu.cn/open-apis/bot/v2/hook/test-id');
    expect(init.method).toBe('POST');

    const body = JSON.parse(init.body);
    expect(body.msg_type).toBe('interactive');
    expect(body.card).toEqual(testCard);
    expect(body.timestamp).toBeTruthy();
    expect(body.sign).toBe(computeFeishuSignature(body.timestamp, 'my-feishu-secret'));

    // Non-zero Feishu business error code returns ok: false
    const failingFetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ code: 19021, msg: 'sign match fail' }),
      text: async () => JSON.stringify({ code: 19021, msg: 'sign match fail' }),
    });

    const failRes = await sendFeishuCard({
      webhookUrl: 'https://open.feishu.cn/open-apis/bot/v2/hook/test-id',
      secret: 'wrong-secret',
      card: testCard,
      fetchImpl: failingFetch,
    });
    expect(failRes.ok).toBe(false);
    expect(failRes.code).toBe(19021);
    expect(failRes.error).toMatch(/sign/i);

    // HTTP 500 error returns ok: false
    const httpErrFetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 500,
      text: async () => JSON.stringify({ msg: 'internal error' }),
    });
    const httpErrRes = await sendFeishuCard({
      webhookUrl: 'https://open.feishu.cn/open-apis/bot/v2/hook/test-id',
      card: testCard,
      fetchImpl: httpErrFetch,
    });
    expect(httpErrRes.ok).toBe(false);
    expect(httpErrRes.status).toBe(500);
  });
});
