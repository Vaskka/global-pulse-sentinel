import crypto from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  computeFeishuSignature,
  inferReceiveIdType,
  isFeishuConfigured,
  createFeishuClient,
  listFeishuChats,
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
    expect(httpErrRes.mode).toBe('webhook');
  });

  describe('Official Feishu Open Platform SDK (@larksuiteoapi/node-sdk)', () => {
    it('infers receive_id_type accurately from prefixes/email and honors explicit valid overrides', () => {
      expect(inferReceiveIdType('oc_1234567890')).toBe('chat_id');
      expect(inferReceiveIdType('ou_abcdef1234')).toBe('open_id');
      expect(inferReceiveIdType('on_xyz9876543')).toBe('union_id');
      expect(inferReceiveIdType('vaskka.dev@gmail.com')).toBe('email');
      expect(inferReceiveIdType('unknown_raw_id')).toBe('chat_id');

      // Explicit valid type wins over prefix
      expect(inferReceiveIdType('emp_001', 'user_id')).toBe('user_id');
      expect(inferReceiveIdType('oc_123', 'open_id')).toBe('open_id');
      // Invalid explicit type falls back to auto-inference
      expect(inferReceiveIdType('ou_999', 'invalid_type')).toBe('open_id');
    });

    it('detects Feishu configuration completeness for both SDK and legacy Webhook modes', () => {
      expect(isFeishuConfigured({})).toBe(false);
      expect(
        isFeishuConfigured({
          feishuMode: 'sdk',
          feishuAppId: 'cli_test',
          feishuAppSecret: 'sec_test',
        })
      ).toBe(false); // missing receiveId
      expect(
        isFeishuConfigured({
          feishuMode: 'sdk',
          feishuAppId: 'cli_test',
          feishuAppSecret: 'sec_test',
          feishuReceiveId: 'oc_group_1',
        })
      ).toBe(true);
      expect(
        isFeishuConfigured({
          feishuMode: 'webhook',
          feishuWebhookUrl: 'https://open.feishu.cn/open-apis/bot/v2/hook/abc',
        })
      ).toBe(true);
      // Unset mode falls back cleanly to legacy webhook
      expect(
        isFeishuConfigured({
          feishuWebhookUrl: 'https://open.feishu.cn/open-apis/bot/v2/hook/abc',
        })
      ).toBe(true);
    });

    it('caches lark.Client instances per (domain, appId, appSecret) tuple', () => {
      const c1 = createFeishuClient({
        appId: 'cli_cache_test',
        appSecret: 'secret_cache_1',
        domain: 'feishu',
      });
      const c2 = createFeishuClient({
        appId: 'cli_cache_test',
        appSecret: 'secret_cache_1',
        domain: 'feishu',
      });
      const cLark = createFeishuClient({
        appId: 'cli_cache_test',
        appSecret: 'secret_cache_1',
        domain: 'lark',
      });
      expect(c1).toBe(c2);
      expect(c1).not.toBe(cLark);
      expect(typeof c1.im.v1.message.create).toBe('function');
      expect(typeof c1.im.v1.chat.list).toBe('function');
    });

    it('sends interactive cards via official SDK im.v1.message.create with serialized JSON content and receive_id_type', async () => {
      const card = buildTestCard({ consoleUrl: 'https://sentinel.cloud.run', mode: 'sdk' });
      const createMock = vi.fn().mockResolvedValue({
        code: 0,
        msg: 'ok',
        data: { message_id: 'om_test_msg_001', chat_id: 'oc_group_alpha' },
      });
      const mockClient = {
        im: { v1: { message: { create: createMock } } },
      };

      const res = await sendFeishuCard({
        mode: 'sdk',
        appId: 'cli_app_1',
        appSecret: 'sec_app_1',
        receiveId: 'oc_group_alpha',
        uuid: 'req-idemp-123',
        card,
        clientImpl: mockClient,
      });

      expect(res.ok).toBe(true);
      expect(res.mode).toBe('sdk');
      expect(res.code).toBe(0);
      expect(res.messageId).toBe('om_test_msg_001');
      expect(createMock).toHaveBeenCalledTimes(1);
      expect(createMock).toHaveBeenCalledWith({
        params: { receive_id_type: 'chat_id' },
        data: {
          receive_id: 'oc_group_alpha',
          msg_type: 'interactive',
          content: JSON.stringify(card),
          uuid: 'req-idemp-123',
        },
      });

      // Also verifies direct email DM inference via im.message.create fallback
      const createLegacyPathMock = vi.fn().mockResolvedValue({
        code: 0,
        msg: 'ok',
        data: { message_id: 'om_dm_email_002' },
      });
      const dmRes = await sendFeishuCard({
        mode: 'sdk',
        receiveId: 'vaskka.dev@gmail.com',
        card,
        clientImpl: { im: { message: { create: createLegacyPathMock } } },
      });
      expect(dmRes.ok).toBe(true);
      expect(dmRes.messageId).toBe('om_dm_email_002');
      expect(createLegacyPathMock).toHaveBeenCalledWith({
        params: { receive_id_type: 'email' },
        data: {
          receive_id: 'vaskka.dev@gmail.com',
          msg_type: 'interactive',
          content: JSON.stringify(card),
        },
      });
    });

    it('returns clear Chinese troubleshooting diagnostics for Feishu OpenAPI error codes (both resolved and axios-rejected)', async () => {
      const card = buildTestCard({ mode: 'sdk' });

      // 99991672: missing im:message:send_as_bot permission (resolved response)
      const permRes = await sendFeishuCard({
        mode: 'sdk',
        receiveId: 'oc_group_1',
        card,
        clientImpl: {
          im: {
            v1: {
              message: {
                create: vi.fn().mockResolvedValue({ code: 99991672, msg: 'Access denied' }),
              },
            },
          },
        },
      });
      expect(permRes.ok).toBe(false);
      expect(permRes.code).toBe(99991672);
      expect(permRes.error).toContain('im:message:send_as_bot');

      // 230002: bot not in group (axios-rejected error object)
      const axiosErr = Object.assign(new Error('Request failed with status code 400'), {
        response: { status: 400, data: { code: 230002, msg: 'Bot/User can NOT be out of the chat' } },
      });
      const notInChatRes = await sendFeishuCard({
        mode: 'sdk',
        receiveId: 'oc_group_missing',
        card,
        clientImpl: {
          im: { v1: { message: { create: vi.fn().mockRejectedValue(axiosErr) } } },
        },
      });
      expect(notInChatRes.ok).toBe(false);
      expect(notInChatRes.code).toBe(230002);
      expect(notInChatRes.error).toContain('机器人未在目标群内');

      // 230001: invalid receive_id
      const badIdRes = await sendFeishuCard({
        mode: 'sdk',
        receiveId: 'bad_id',
        card,
        clientImpl: {
          im: {
            v1: {
              message: {
                create: vi.fn().mockResolvedValue({ code: 230001, msg: 'invalid receive_id' }),
              },
            },
          },
        },
      });
      expect(badIdRes.ok).toBe(false);
      expect(badIdRes.code).toBe(230001);
      expect(badIdRes.error).toContain('接收目标 ID 无效');

      // 99991663: invalid App ID/Secret (SDK array rejection format)
      const badCredRes = await sendFeishuCard({
        mode: 'sdk',
        receiveId: 'oc_1',
        card,
        clientImpl: {
          im: {
            v1: {
              message: {
                create: vi
                  .fn()
                  .mockRejectedValue([
                    new Error('400'),
                    { code: 99991663, msg: 'invalid app_secret' },
                  ]),
              },
            },
          },
        },
      });
      expect(badCredRes.ok).toBe(false);
      expect(badCredRes.code).toBe(99991663);
      expect(badCredRes.error).toContain('应用凭证无效');
    });

    it('lists bot chats via im.v1.chat.list and reports im:chat:readonly guidance on 99991672', async () => {
      const listMock = vi.fn().mockResolvedValue({
        code: 0,
        msg: 'ok',
        data: {
          items: [
            {
              chat_id: 'oc_intel_hq',
              name: '全球情报推送群',
              description: '7x24 突发与早晚报',
              avatar: 'https://img.feishu.cn/a.png',
              chat_mode: 'group',
            },
          ],
          has_more: false,
        },
      });

      const res = await listFeishuChats({
        pageSize: 30,
        clientImpl: { im: { v1: { chat: { list: listMock } } } },
      });
      expect(res.ok).toBe(true);
      expect(res.chats).toEqual([
        {
          chatId: 'oc_intel_hq',
          name: '全球情报推送群',
          description: '7x24 突发与早晚报',
          avatar: 'https://img.feishu.cn/a.png',
          chatMode: 'group',
        },
      ]);
      expect(listMock).toHaveBeenCalledWith({ params: { page_size: 30 } });

      // Missing im:chat:readonly scope
      const permErr = await listFeishuChats({
        clientImpl: {
          im: {
            v1: {
              chat: {
                list: vi.fn().mockResolvedValue({ code: 99991672, msg: 'no scope' }),
              },
            },
          },
        },
      });
      expect(permErr.ok).toBe(false);
      expect(permErr.code).toBe(99991672);
      expect(permErr.error).toContain('im:chat:readonly');
    });
  });
});
