import http from 'node:http';
import zlib from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createMemoryStore } from '../src/server/storage/firestoreStore.js';
import { createAgyBridge } from '../src/server/worker/agyBridge.js';
import { createOrchestrator } from '../src/server/jobs/orchestrator.js';
import { createApp } from '../server.js';

describe('server HTTP routes, auth boundaries, secret masking, and cold backup round-trip', () => {
  let store;
  let server;
  let baseUrl;
  const OWNER_EMAIL = 'vaskka.dev@gmail.com';
  const CRON_SECRET = 'super-secret-cron-token-9999';
  const WORKER_SECRET = 'super-secret-worker-token-8888';
  const FEISHU_WEBHOOK = 'https://open.feishu.cn/open-apis/bot/v2/hook/secret-hook-id-abcdef123456';
  const FEISHU_SIGNING_SECRET = 'very-sensitive-feishu-signing-secret-xyz';

  beforeAll(async () => {
    store = createMemoryStore();
    if (typeof store.ensureInitialized === 'function') {
      await store.ensureInitialized();
    }
    await store.saveSecrets({
      cronSecret: CRON_SECRET,
      workerSecret: WORKER_SECRET,
      feishuWebhookUrl: FEISHU_WEBHOOK,
      feishuSecret: FEISHU_SIGNING_SECRET,
    });

    const notifier = Object.assign(
      vi.fn(async () => ({ ok: true, code: 0 })),
      { sendFeishuCard: vi.fn(async () => ({ ok: true, code: 0 })) }
    );
    const agyBridge = createAgyBridge({
      store,
      notifier,
      getConsoleUrl: () => 'https://sentinel.example.cloud.run',
    });
    const orchestrator = createOrchestrator({
      store,
      fetchDueSourcesImpl: async () => ({
        items: [],
        sourceUpdates: [],
        stats: { due: 0, fetched: 0, failed: 0 },
      }),
      notifier,
      agyBridge,
      getConsoleUrl: () => 'https://sentinel.example.cloud.run',
    });

    const verifyIdTokenImpl = async (token) => {
      if (token === 'valid-owner-token') {
        return { uid: 'uid-owner', email: OWNER_EMAIL, email_verified: true };
      }
      if (token === 'unverified-owner-token') {
        return { uid: 'uid-owner-unv', email: OWNER_EMAIL, email_verified: false };
      }
      if (token === 'valid-other-user-token') {
        return { uid: 'uid-intruder', email: 'intruder@gmail.com', email_verified: true };
      }
      throw new Error('Invalid Firebase ID token');
    };

    const app = createApp({
      store,
      orchestrator,
      agyBridge,
      verifyIdTokenImpl,
      ownerEmail: OWNER_EMAIL,
    });

    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    baseUrl = `http://127.0.0.1:${port}`;
  });

  afterAll(async () => {
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('exposes GET /api/health without authentication', async () => {
    const res = await fetch(`${baseUrl}/api/health`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok === true || body.status === 'ok' || body.status === 'healthy').toBe(true);
  });

  it('protects /api/cron/tick and /api/worker/* with timing-safe Bearer authentication', async () => {
    // Missing header -> 401
    expect((await fetch(`${baseUrl}/api/cron/tick`, { method: 'POST' })).status).toBe(401);
    expect((await fetch(`${baseUrl}/api/worker/pending-batches`)).status).toBe(401);

    // Wrong token (different length & same length) -> 401
    expect(
      (
        await fetch(`${baseUrl}/api/cron/tick`, {
          method: 'POST',
          headers: { Authorization: 'Bearer wrong' },
        })
      ).status
    ).toBe(401);
    expect(
      (
        await fetch(`${baseUrl}/api/cron/tick`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${'x'.repeat(CRON_SECRET.length)}` },
        })
      ).status
    ).toBe(401);
    expect(
      (
        await fetch(`${baseUrl}/api/worker/pending-batches`, {
          headers: { Authorization: `Bearer ${CRON_SECRET}` }, // wrong scope token
        })
      ).status
    ).toBe(401);

    // Valid tokens -> 200
    const cronOk = await fetch(`${baseUrl}/api/cron/tick`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${CRON_SECRET}` },
    });
    expect(cronOk.status).toBe(200);

    const workerOk = await fetch(`${baseUrl}/api/worker/pending-batches`, {
      headers: { Authorization: `Bearer ${WORKER_SECRET}` },
    });
    expect(workerOk.status).toBe(200);
  });

  it('enforces strict owner-only auth on /api/admin/* (401 unauth, 403 non-owner or unverified, 200 verified owner)', async () => {
    // Unauthenticated -> 401
    expect((await fetch(`${baseUrl}/api/admin/overview`)).status).toBe(401);

    // Invalid JWT -> 401
    expect(
      (
        await fetch(`${baseUrl}/api/admin/overview`, {
          headers: { Authorization: 'Bearer totally-bad-jwt' },
        })
      ).status
    ).toBe(401);

    // Authenticated non-owner -> 403
    expect(
      (
        await fetch(`${baseUrl}/api/admin/overview`, {
          headers: { Authorization: 'Bearer valid-other-user-token' },
        })
      ).status
    ).toBe(403);

    // Authenticated owner with email_verified: false -> 403
    expect(
      (
        await fetch(`${baseUrl}/api/admin/overview`, {
          headers: { Authorization: 'Bearer unverified-owner-token' },
        })
      ).status
    ).toBe(403);

    // Verified owner (vaskka.dev@gmail.com) -> 200
    const ownerRes = await fetch(`${baseUrl}/api/admin/overview`, {
      headers: { Authorization: 'Bearer valid-owner-token' },
    });
    expect(ownerRes.status).toBe(200);
    const data = await ownerRes.json();
    expect(data).toBeTruthy();
  });

  it('masks secrets in GET /api/admin/secrets and never leaks plaintext webhook URL or signing secret', async () => {
    const res = await fetch(`${baseUrl}/api/admin/secrets`, {
      headers: { Authorization: 'Bearer valid-owner-token' },
    });
    expect(res.status).toBe(200);
    const rawText = await res.text();
    const body = JSON.parse(rawText);

    // Plaintext webhook hook ID and signing secret MUST NOT be leaked
    expect(rawText).not.toContain('secret-hook-id-abcdef123456');
    expect(rawText).not.toContain(FEISHU_SIGNING_SECRET);
    expect(rawText).not.toContain(CRON_SECRET);
    expect(rawText).not.toContain(WORKER_SECRET);

    // Should still communicate configured status / masked preview
    expect(body).toBeTruthy();
  });

  it('completes cold backup pending-dates -> export -> ack round-trip and marks records coldArchived = true', async () => {
    const backupDate = '2026-12-22';

    await store.saveRawBatch({
      id: 'raw-batch-2026-12-22',
      dateKey: backupDate,
      createdAt: '2026-12-22T06:00:00Z',
      coldArchived: false,
      items: [
        {
          rawId: 'r-1',
          title: 'Lossless raw kept item',
          url: 'https://nature.com/articles/kept-1',
          filterPassed: true,
          filterReason: null,
          dateKey: backupDate,
        },
        {
          rawId: 'r-2',
          title: 'Lossless raw filtered noise',
          url: 'https://tabloid.example.com/noise-1',
          filterPassed: false,
          filterReason: 'blacklist:gossip',
          dateKey: backupDate,
        },
      ],
    });

    await store.upsertEvents([
      {
        id: 'evt-backup-1',
        dateKey: backupDate,
        createdAt: '2026-12-22T07:00:00Z',
        domain: 'science',
        titleZh: '冷备测试事件：基础科学重大突破',
        summaryZh: '验证冷备导出与确认回执闭环。',
        importanceScore: 8.2,
        curatedBy: 'agy',
        coldArchived: false,
        sources: [{ sourceName: 'Nature', url: 'https://nature.com/articles/kept-1' }],
      },
    ]);

    // 1. Check pending dates via worker API
    const pendingDatesRes = await fetch(`${baseUrl}/api/worker/cold-backup/pending-dates`, {
      headers: { Authorization: `Bearer ${WORKER_SECRET}` },
    });
    expect(pendingDatesRes.status).toBe(200);
    const pendingDatesBody = await pendingDatesRes.json();
    const datesList = pendingDatesBody.dates || pendingDatesBody.pendingDates || [];
    expect(datesList).toContain(backupDate);

    // 2. Export bundle via worker API
    const exportRes = await fetch(
      `${baseUrl}/api/worker/cold-backup/export?date=${encodeURIComponent(backupDate)}`,
      {
        headers: { Authorization: `Bearer ${WORKER_SECRET}` },
      }
    );
    expect(exportRes.status).toBe(200);
    const exportBody = await exportRes.json();
    expect(exportBody.dateKey || exportBody.date).toBe(backupDate);
    expect(Array.isArray(exportBody.files)).toBe(true);

    const rawExportFile = exportBody.files.find((f) => f.filename === `${backupDate}_raw_items.jsonl.gz`);
    expect(rawExportFile).toBeDefined();
    expect(rawExportFile.contentBase64 || rawExportFile.base64).toBeTruthy();

    const gzBuf = Buffer.from(rawExportFile.contentBase64 || rawExportFile.base64, 'base64');
    const decompressedLines = zlib
      .gunzipSync(gzBuf)
      .toString('utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    expect(decompressedLines).toHaveLength(2);
    expect(decompressedLines.some((r) => r.rawId === 'r-2' && r.filterPassed === false)).toBe(true);

    // 3. Acknowledge upload via POST /api/worker/cold-backup/ack
    const ackRes = await fetch(`${baseUrl}/api/worker/cold-backup/ack`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${WORKER_SECRET}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        dateKey: backupDate,
        date: backupDate,
        driveFolderId: 'drive-folder-2026-12',
        driveFolderUrl: 'https://drive.google.com/drive/folders/drive-folder-2026-12',
        files: exportBody.files.map((f) => ({
          filename: f.filename,
          driveFileId: `drive-id-${f.filename}`,
          sha256: f.sha256,
          sizeBytes: f.sizeBytes,
        })),
        manifestSha256: exportBody.manifestSha256 || exportBody.files.find((f) => f.filename.endsWith('_manifest.json'))?.sha256,
      }),
    });
    expect(ackRes.status).toBe(200);

    // 4. Verify raw batches & events are now marked coldArchived === true and backup ledger recorded
    const batchesAfter = await store.getRawBatchesByDate(backupDate);
    expect(batchesAfter.every((b) => b.coldArchived === true)).toBe(true);

    const eventsAfter = await store.getEventsByDate(backupDate);
    expect(eventsAfter.every((e) => e.coldArchived === true)).toBe(true);

    const backups = await store.listColdBackups(10);
    expect(backups.some((b) => (b.dateKey || b.id) === backupDate)).toBe(true);

    // 5. Verify date no longer appears in pending-dates
    const pendingAfterRes = await fetch(`${baseUrl}/api/worker/cold-backup/pending-dates`, {
      headers: { Authorization: `Bearer ${WORKER_SECRET}` },
    });
    const pendingAfterBody = await pendingAfterRes.json();
    const datesAfter = pendingAfterBody.dates || pendingAfterBody.pendingDates || [];
    expect(datesAfter).not.toContain(backupDate);
  });

  it('supports owner admin CRUD for sources/rules/settings, one-time token rotation, and markdown/json export', async () => {
    const authHeaders = {
      Authorization: 'Bearer valid-owner-token',
      'Content-Type': 'application/json',
    };

    // Create custom Google News keyword source
    const createRes = await fetch(`${baseUrl}/api/admin/sources`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        name: 'Quantum Computing Tracker',
        domain: 'science',
        type: 'google_news',
        keyword: 'quantum error correction breakthrough',
      }),
    });
    expect(createRes.status).toBe(201);
    const created = await createRes.json();
    expect(created.source.url).toContain('news.google.com/rss/search');

    // Toggle source off & delete it
    const patchRes = await fetch(`${baseUrl}/api/admin/sources/${encodeURIComponent(created.source.id)}`, {
      method: 'PATCH',
      headers: authHeaders,
      body: JSON.stringify({ enabled: false }),
    });
    expect(patchRes.status).toBe(200);
    expect((await patchRes.json()).source.enabled).toBe(false);

    const delRes = await fetch(`${baseUrl}/api/admin/sources/${encodeURIComponent(created.source.id)}`, {
      method: 'DELETE',
      headers: authHeaders,
    });
    expect(delRes.status).toBe(200);

    // Update rules and settings
    const rulesRes = await fetch(`${baseUrl}/api/admin/rules`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({
        customKeywords: ['room-temperature superconductor'],
        customBlacklist: ['sponsored post'],
      }),
    });
    expect(rulesRes.status).toBe(200);
    expect((await rulesRes.json()).rules.customKeywords).toContain('room-temperature superconductor');

    const settingsRes = await fetch(`${baseUrl}/api/admin/settings`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({ breakingThreshold: 8.8, morningTime: '08:00', eveningTime: '20:00' }),
    });
    expect(settingsRes.status).toBe(200);
    expect((await settingsRes.json()).settings.breakingThreshold).toBe(8.8);

    // Export markdown & json
    const mdRes = await fetch(`${baseUrl}/api/admin/export?format=md`, {
      headers: { Authorization: 'Bearer valid-owner-token' },
    });
    expect(mdRes.status).toBe(200);
    expect(await mdRes.text()).toContain('冷备测试事件');

    // Rotate cron token once and verify new token works while GET /api/admin/secrets stays masked
    const rotateRes = await fetch(`${baseUrl}/api/admin/secrets/rotate-tokens`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ target: 'cron' }),
    });
    expect(rotateRes.status).toBe(200);
    const rotated = await rotateRes.json();
    expect(typeof rotated.cronSecret).toBe('string');
    expect(rotated.cronSecret.length).toBeGreaterThanOrEqual(32);
    expect(rotated.workerSecret).toBeNull();

    // New cron token works immediately
    const cronRes = await fetch(`${baseUrl}/api/cron/tick`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${rotated.cronSecret}` },
    });
    expect(cronRes.status).toBe(200);

    // GET /api/admin/secrets must NOT leak the rotated secret
    const secretsText = await (
      await fetch(`${baseUrl}/api/admin/secrets`, {
        headers: { Authorization: 'Bearer valid-owner-token' },
      })
    ).text();
    expect(secretsText).not.toContain(rotated.cronSecret);
  });

  describe('Official Feishu SDK admin endpoints (secrets masking, chat discovery, test card)', () => {
    let sdkStore;
    let sdkServer;
    let sdkBaseUrl;
    let createMessageMock;
    let listChatsMock;
    const APP_SECRET = 'lark-ultra-sensitive-app-secret-777888';

    beforeAll(async () => {
      sdkStore = createMemoryStore();
      await sdkStore.ensureSeeded();

      createMessageMock = vi.fn().mockResolvedValue({
        code: 0,
        msg: 'ok',
        data: { message_id: 'om_sdk_test_888' },
      });
      listChatsMock = vi.fn().mockResolvedValue({
        code: 0,
        msg: 'ok',
        data: {
          items: [
            {
              chat_id: 'oc_group_alpha',
              name: '全球热点哨兵群',
              description: '官方 SDK 自动发现群聊',
              avatar: '',
              chat_mode: 'group',
            },
          ],
          has_more: false,
        },
      });

      const app = createApp({
        store: sdkStore,
        notifier: {
          clientImpl: {
            im: {
              v1: {
                message: { create: createMessageMock },
                chat: { list: listChatsMock },
              },
            },
          },
        },
        verifyIdTokenImpl: async (token) => {
          if (token === 'owner-ok') {
            return { uid: 'uid-owner', email: OWNER_EMAIL, email_verified: true };
          }
          if (token === 'other-user') {
            return { uid: 'uid-other', email: 'other@gmail.com', email_verified: true };
          }
          throw new Error('Bad token');
        },
        ownerEmail: OWNER_EMAIL,
      });

      sdkServer = http.createServer(app);
      await new Promise((resolve) => sdkServer.listen(0, '127.0.0.1', resolve));
      sdkBaseUrl = `http://127.0.0.1:${sdkServer.address().port}`;
    });

    afterAll(async () => {
      if (sdkServer) {
        await new Promise((resolve) => sdkServer.close(resolve));
      }
    });

    it('persists SDK credentials via PUT /api/admin/secrets, masks feishuAppSecret in GET, preserves secret on blank update, and reflects feishuConfigured in overview', async () => {
      const ownerHeaders = {
        Authorization: 'Bearer owner-ok',
        'Content-Type': 'application/json',
      };

      // Save full SDK configuration
      const putRes = await fetch(`${sdkBaseUrl}/api/admin/secrets`, {
        method: 'PUT',
        headers: ownerHeaders,
        body: JSON.stringify({
          feishuMode: 'sdk',
          feishuDomain: 'feishu',
          feishuAppId: 'cli_a9f0001234',
          feishuAppSecret: APP_SECRET,
          feishuReceiveId: 'oc_group_alpha',
        }),
      });
      expect(putRes.status).toBe(200);
      const putText = await putRes.text();
      expect(putText).not.toContain(APP_SECRET);

      const putBody = JSON.parse(putText);
      expect(putBody.feishuMode).toBe('sdk');
      expect(putBody.feishuDomain).toBe('feishu');
      expect(putBody.feishuAppId).toBe('cli_a9f0001234');
      expect(putBody.feishuAppSecretConfigured).toBe(true);
      expect(putBody.feishuAppSecretMasked).toContain('****');
      expect(putBody.feishuReceiveId).toBe('oc_group_alpha');
      expect(putBody.feishuReceiveIdType).toBe('chat_id');
      expect(putBody.feishuConfigured).toBe(true);

      // Update receiveId with blank feishuAppSecret -> stored secret MUST be preserved
      const updateRes = await fetch(`${sdkBaseUrl}/api/admin/secrets`, {
        method: 'PUT',
        headers: ownerHeaders,
        body: JSON.stringify({
          feishuMode: 'sdk',
          feishuAppId: 'cli_a9f0001234',
          feishuAppSecret: '',
          feishuReceiveId: 'ou_direct_owner_01',
        }),
      });
      expect(updateRes.status).toBe(200);
      const storedAfter = await sdkStore.getSecrets();
      expect(storedAfter.feishuAppSecret).toBe(APP_SECRET);
      expect(storedAfter.feishuReceiveId).toBe('ou_direct_owner_01');
      expect(storedAfter.feishuReceiveIdType).toBe('open_id');

      // GET /api/admin/secrets must NEVER leak plaintext feishuAppSecret
      const getText = await (
        await fetch(`${sdkBaseUrl}/api/admin/secrets`, {
          headers: { Authorization: 'Bearer owner-ok' },
        })
      ).text();
      expect(getText).not.toContain(APP_SECRET);
      const getBody = JSON.parse(getText);
      expect(getBody.feishuConfigured).toBe(true);
      expect(getBody.feishuAppSecretConfigured).toBe(true);

      // GET /api/admin/overview reflects SDK configuration accurately
      const ovRes = await fetch(`${sdkBaseUrl}/api/admin/overview`, {
        headers: { Authorization: 'Bearer owner-ok' },
      });
      expect(ovRes.status).toBe(200);
      const ovBody = await ovRes.json();
      expect(ovBody.feishuConfigured).toBe(true);
      expect(ovBody.feishuMode).toBe('sdk');
    });

    it('protects POST /api/admin/feishu/chats with owner auth and returns bot group list', async () => {
      expect(
        (await fetch(`${sdkBaseUrl}/api/admin/feishu/chats`, { method: 'POST' })).status
      ).toBe(401);
      expect(
        (
          await fetch(`${sdkBaseUrl}/api/admin/feishu/chats`, {
            method: 'POST',
            headers: { Authorization: 'Bearer other-user', 'Content-Type': 'application/json' },
            body: JSON.stringify({}),
          })
        ).status
      ).toBe(403);

      const res = await fetch(`${sdkBaseUrl}/api/admin/feishu/chats`, {
        method: 'POST',
        headers: { Authorization: 'Bearer owner-ok', 'Content-Type': 'application/json' },
        body: JSON.stringify({ domain: 'feishu' }),
      });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.ok).toBe(true);
      expect(body.chats).toHaveLength(1);
      expect(body.chats[0]).toMatchObject({
        chatId: 'oc_group_alpha',
        name: '全球热点哨兵群',
      });
      expect(listChatsMock).toHaveBeenCalledTimes(1);
    });

    it('sends test card via POST /api/admin/test-feishu in SDK mode (stored credentials and draft email DM override)', async () => {
      createMessageMock.mockClear();
      const res = await fetch(`${sdkBaseUrl}/api/admin/test-feishu`, {
        method: 'POST',
        headers: { Authorization: 'Bearer owner-ok', 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'sdk' }),
      });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.ok).toBe(true);
      expect(body.mode).toBe('sdk');
      expect(body.messageId).toBe('om_sdk_test_888');
      expect(createMessageMock).toHaveBeenCalledTimes(1);
      expect(createMessageMock.mock.calls[0][0].params).toEqual({ receive_id_type: 'open_id' });
      expect(createMessageMock.mock.calls[0][0].data.receive_id).toBe('ou_direct_owner_01');
      expect(createMessageMock.mock.calls[0][0].data.msg_type).toBe('interactive');

      // Draft override targeting email direct message
      const dmRes = await fetch(`${sdkBaseUrl}/api/admin/test-feishu`, {
        method: 'POST',
        headers: { Authorization: 'Bearer owner-ok', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mode: 'sdk',
          receiveId: 'vaskka.dev@gmail.com',
        }),
      });
      expect(dmRes.status).toBe(200);
      expect(createMessageMock).toHaveBeenCalledTimes(2);
      expect(createMessageMock.mock.calls[1][0].params).toEqual({ receive_id_type: 'email' });
      expect(createMessageMock.mock.calls[1][0].data.receive_id).toBe('vaskka.dev@gmail.com');
    });
  });

  describe('Dual-redundancy stale-cron catch-up on GET /api/worker/pending-batches', () => {
    let catchupStore;
    let catchupServer;
    let catchupBaseUrl;
    let fetchSpy;
    const CATCHUP_WORKER_TOKEN = 'catchup-worker-secret-token-777';

    beforeAll(async () => {
      catchupStore = createMemoryStore();
      await catchupStore.ensureSeeded();
      await catchupStore.saveSecrets({
        workerSecret: CATCHUP_WORKER_TOKEN,
        feishuMode: 'webhook',
        feishuWebhookUrl: 'https://open.feishu.cn/open-apis/bot/v2/hook/mock-catchup',
      });

      fetchSpy = vi.fn(async (_sources, { now }) => ({
        items: [
          {
            rawId: `catchup-item-${now.getTime()}`,
            sourceId: 'openai_blog',
            sourceName: 'OpenAI Blog',
            domain: 'tech_ai',
            title: 'OpenAI unveils next-generation frontier reasoning model architecture',
            url: `https://openai.com/news/catchup-${now.getTime()}`,
            snippet: 'Major frontier AI architecture release caught by worker catch-up.',
            publishedAt: now.toISOString(),
            authorityWeight: 0.98,
          },
        ],
        sourceUpdates: [],
        stats: { due: 1, fetched: 1, failed: 0 },
      }));

      const notifier = { sendFeishuCard: vi.fn(async () => ({ ok: true, code: 0 })) };
      const agyBridge = createAgyBridge({ store: catchupStore, notifier });
      const orchestrator = createOrchestrator({
        store: catchupStore,
        fetchDueSourcesImpl: fetchSpy,
        notifier,
        agyBridge,
      });

      const app = createApp({
        store: catchupStore,
        orchestrator,
        agyBridge,
        verifyIdTokenImpl: async () => ({ uid: 'u1', email: OWNER_EMAIL, email_verified: true }),
        ownerEmail: OWNER_EMAIL,
      });

      catchupServer = http.createServer(app);
      await new Promise((resolve) => catchupServer.listen(0, '127.0.0.1', resolve));
      catchupBaseUrl = `http://127.0.0.1:${catchupServer.address().port}`;
    });

    afterAll(async () => {
      if (catchupServer) {
        await new Promise((resolve) => catchupServer.close(resolve));
      }
    });

    it('skips catch-up on ?dryRun=1, triggers worker_catchup when lastTickAt is unset or >15m stale, and skips when lastTickAt is fresh (<15m)', async () => {
      const t0 = new Date('2026-12-25T10:00:00+08:00');

      // 1. ?dryRun=1 must NOT trigger catch-up ingestion
      const dryRes = await fetch(
        `${catchupBaseUrl}/api/worker/pending-batches?dryRun=1&now=${encodeURIComponent(t0.toISOString())}`,
        { headers: { Authorization: `Bearer ${CATCHUP_WORKER_TOKEN}` } }
      );
      expect(dryRes.status).toBe(200);
      const dryBody = await dryRes.json();
      expect(dryBody.catchupTriggered).toBe(false);
      expect(fetchSpy).toHaveBeenCalledTimes(0);

      // 2. Normal call with unset lastTickAt triggers worker_catchup BEFORE claiming clusters
      const firstRes = await fetch(
        `${catchupBaseUrl}/api/worker/pending-batches?now=${encodeURIComponent(t0.toISOString())}`,
        { headers: { Authorization: `Bearer ${CATCHUP_WORKER_TOKEN}` } }
      );
      expect(firstRes.status).toBe(200);
      const firstBody = await firstRes.json();
      expect(firstBody.catchupTriggered).toBe(true);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(firstBody.clusters).toHaveLength(1);
      expect(firstBody.shouldRunLlm).toBe(true);

      const healthAfterCatchup = await catchupStore.getAgyHealth();
      expect(healthAfterCatchup.lastTickAt).toBe(t0.toISOString());

      // 3. Call 5 minutes later (fresh lastTickAt < 15m) must NOT re-run catch-up ingestion
      const t5m = new Date(t0.getTime() + 5 * 60_000);
      const freshRes = await fetch(
        `${catchupBaseUrl}/api/worker/pending-batches?now=${encodeURIComponent(t5m.toISOString())}`,
        { headers: { Authorization: `Bearer ${CATCHUP_WORKER_TOKEN}` } }
      );
      expect(freshRes.status).toBe(200);
      const freshBody = await freshRes.json();
      expect(freshBody.catchupTriggered).toBe(false);
      expect(fetchSpy).toHaveBeenCalledTimes(1);

      // 4. Call 20 minutes later (stale lastTickAt >= 15m) triggers worker_catchup again
      const t20m = new Date(t0.getTime() + 20 * 60_000);
      const staleRes = await fetch(
        `${catchupBaseUrl}/api/worker/pending-batches?now=${encodeURIComponent(t20m.toISOString())}`,
        { headers: { Authorization: `Bearer ${CATCHUP_WORKER_TOKEN}` } }
      );
      expect(staleRes.status).toBe(200);
      const staleBody = await staleRes.json();
      expect(staleBody.catchupTriggered).toBe(true);
      expect(fetchSpy).toHaveBeenCalledTimes(2);
    });
  });

  describe('Firestore quota optimizations: 503 QUOTA_EXHAUSTED handler & /api/firebase-config googleClientId cache (#103)', () => {
    it('returns HTTP 503 QUOTA_EXHAUSTED JSON when Firestore throws code=8 or RESOURCE_EXHAUSTED error', async () => {
      const quotaStore = createMemoryStore();
      await quotaStore.ensureSeeded();
      let mode = 'code8';
      quotaStore.listEvents = async () => {
        if (mode === 'code8') {
          const err = new Error('8 RESOURCE_EXHAUSTED: Quota exceeded.');
          err.code = 8;
          throw err;
        }
        throw new Error('upstream RESOURCE_EXHAUSTED daily read limit');
      };

      const app = createApp({
        store: quotaStore,
        verifyIdTokenImpl: async () => ({ uid: 'u1', email: OWNER_EMAIL, email_verified: true }),
        ownerEmail: OWNER_EMAIL,
      });
      const srv = http.createServer(app);
      await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
      const url = `http://127.0.0.1:${srv.address().port}`;

      try {
        const res1 = await fetch(`${url}/api/admin/events`, {
          headers: { Authorization: 'Bearer owner-ok' },
        });
        expect(res1.status).toBe(503);
        const body1 = await res1.json();
        expect(body1).toEqual({
          ok: false,
          code: 'QUOTA_EXHAUSTED',
          error: '数据库每日免费读取额度已用尽，将于太平洋时间 00:00（北京时间 16:00）自动重置。',
        });

        mode = 'message_only';
        const res2 = await fetch(`${url}/api/admin/events`, {
          headers: { Authorization: 'Bearer owner-ok' },
        });
        expect(res2.status).toBe(503);
        expect((await res2.json()).code).toBe('QUOTA_EXHAUSTED');
      } finally {
        await new Promise((resolve) => srv.close(resolve));
      }
    });

    it('caches googleClientId in GET /api/firebase-config and invalidates on PUT /api/admin/settings and /api/admin/secrets', async () => {
      const cfgStore = createMemoryStore();
      await cfgStore.ensureSeeded();
      await cfgStore.saveSettings({ googleClientId: 'client-id-v1.apps.googleusercontent.com' });

      const getSettingsSpy = vi.spyOn(cfgStore, 'getSettings');
      const getSecretsSpy = vi.spyOn(cfgStore, 'getSecrets');

      const app = createApp({
        store: cfgStore,
        firebaseConfig: {
          apiKey: 'AIzaTestKey',
          authDomain: 'demo.firebaseapp.com',
          projectId: 'demo-proj',
          appId: '1:123:web:abc',
          firestoreDatabaseId: 'global-pulse-db',
        },
        verifyIdTokenImpl: async () => ({ uid: 'u1', email: OWNER_EMAIL, email_verified: true }),
        ownerEmail: OWNER_EMAIL,
      });
      const srv = http.createServer(app);
      await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
      const url = `http://127.0.0.1:${srv.address().port}`;

      try {
        // First hit populates cache
        const r1 = await fetch(`${url}/api/firebase-config`);
        expect(r1.status).toBe(200);
        expect((await r1.json()).googleClientId).toBe('client-id-v1.apps.googleusercontent.com');
        const settingsReadsAfter1 = getSettingsSpy.mock.calls.length;
        const secretsReadsAfter1 = getSecretsSpy.mock.calls.length;

        // Second & third hits serve from 5m TTL cache with ZERO store reads
        const r2 = await fetch(`${url}/api/firebase-config`);
        expect((await r2.json()).googleClientId).toBe('client-id-v1.apps.googleusercontent.com');
        const r3 = await fetch(`${url}/api/firebase-config`);
        expect((await r3.json()).googleClientId).toBe('client-id-v1.apps.googleusercontent.com');
        expect(getSettingsSpy.mock.calls.length).toBe(settingsReadsAfter1);
        expect(getSecretsSpy.mock.calls.length).toBe(secretsReadsAfter1);

        // Updating via PUT /api/admin/settings immediately invalidates cache
        const putSet = await fetch(`${url}/api/admin/settings`, {
          method: 'PUT',
          headers: { Authorization: 'Bearer owner-ok', 'Content-Type': 'application/json' },
          body: JSON.stringify({ googleClientId: 'client-id-v2.apps.googleusercontent.com' }),
        });
        expect(putSet.status).toBe(200);
        const r4 = await fetch(`${url}/api/firebase-config`);
        expect((await r4.json()).googleClientId).toBe('client-id-v2.apps.googleusercontent.com');

        // Updating via PUT /api/admin/secrets immediately invalidates cache
        const putSec = await fetch(`${url}/api/admin/secrets`, {
          method: 'PUT',
          headers: { Authorization: 'Bearer owner-ok', 'Content-Type': 'application/json' },
          body: JSON.stringify({ googleClientId: 'client-id-v3.apps.googleusercontent.com' }),
        });
        expect(putSec.status).toBe(200);
        // Clear settings googleClientId so secrets fallback is exercised or verify invalidation
        await cfgStore.saveSettings({ googleClientId: '' });
        await fetch(`${url}/api/admin/secrets`, {
          method: 'PUT',
          headers: { Authorization: 'Bearer owner-ok', 'Content-Type': 'application/json' },
          body: JSON.stringify({ googleClientId: 'client-id-v3.apps.googleusercontent.com' }),
        });
        const r5 = await fetch(`${url}/api/firebase-config`);
        expect((await r5.json()).googleClientId).toBe('client-id-v3.apps.googleusercontent.com');
      } finally {
        await new Promise((resolve) => srv.close(resolve));
      }
    });
  });
});
