import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { describe, expect, it } from 'vitest';
import {
  buildDailyColdBackupBundle,
  formatDigestsMarkdown,
  filterSafeToPurge,
} from '../src/server/backup/coldArchiveService.js';
import { DEFAULT_APP_SETTINGS } from '../src/server/sources/defaultSources.js';

describe('coldArchiveService', () => {
  it('builds a complete daily cold backup bundle with 100% lossless gzipped raw JSONL (including filtered-out items), curated events, digests JSON/MD, and valid SHA-256 manifest', () => {
    const dateKey = '2026-12-23';
    const rawBatches = [
      {
        id: 'batch-1',
        dateKey,
        createdAt: '2026-12-23T02:00:00Z',
        coldArchived: false,
        items: [
          {
            rawId: 'raw-pass-1',
            title: 'OpenAI releases frontier model',
            url: 'https://openai.com/blog/frontier',
            filterPassed: true,
            filterReason: null,
            dateKey,
          },
          {
            rawId: 'raw-filtered-noise-1',
            title: 'Celebrity red carpet gossip rumor',
            url: 'https://tabloid.example.com/gossip',
            filterPassed: false,
            filterReason: 'blacklist:celebrity_gossip',
            dateKey,
          },
        ],
      },
      {
        id: 'batch-2',
        dateKey,
        createdAt: '2026-12-23T08:00:00Z',
        coldArchived: false,
        items: [
          {
            rawId: 'raw-filtered-noise-2',
            title: 'Free Pepe meme coin airdrop 100x',
            url: 'https://spam.example.com/pepe',
            filterPassed: false,
            filterReason: 'blacklist:crypto_spam',
            dateKey,
          },
        ],
      },
    ];

    const events = [
      {
        id: 'evt-1',
        dateKey,
        domain: 'tech_ai',
        titleZh: 'OpenAI 发布新一代前沿推理模型',
        summaryZh: '模型在数学与科研推理任务取得显著突破。',
        importanceScore: 9.0,
        curatedBy: 'agy',
        sources: [{ sourceName: 'OpenAI Blog', url: 'https://openai.com/blog/frontier' }],
      },
    ];

    const digests = [
      {
        periodKey: `${dateKey}-morning`,
        dateKey,
        slot: 'morning',
        overviewZh: '今日核心聚焦前沿大模型发布。',
        overnightBreaking: [],
        sections: {
          tech_ai: events,
          geopolitics: [],
          macro_finance: [],
          science: [],
        },
      },
    ];

    const md = formatDigestsMarkdown(dateKey, digests);
    expect(md).toContain(dateKey);
    expect(md).toContain('OpenAI 发布新一代前沿推理模型');

    const bundle = buildDailyColdBackupBundle({ dateKey, rawBatches, events, digests });
    expect(bundle.dateKey).toBe(dateKey);
    expect(Array.isArray(bundle.files)).toBe(true);

    const byName = new Map(bundle.files.map((f) => [f.filename, f]));
    const rawFile = byName.get(`${dateKey}_raw_items.jsonl.gz`);
    const eventsFile = byName.get(`${dateKey}_curated_events.jsonl.gz`);
    const digestsJsonFile = byName.get(`${dateKey}_digests.json`);
    const digestsMdFile = byName.get(`${dateKey}_digests.md`);
    const manifestFile = byName.get(`${dateKey}_manifest.json`);

    expect(rawFile).toBeDefined();
    expect(eventsFile).toBeDefined();
    expect(digestsJsonFile).toBeDefined();
    expect(digestsMdFile).toBeDefined();
    expect(manifestFile).toBeDefined();

    // Verify 100% lossless gzip decompression of raw_items including filtered-out items
    const rawDecompressed = zlib.gunzipSync(rawFile.buffer).toString('utf8').trim();
    const rawLines = rawDecompressed.split('\n').map((line) => JSON.parse(line));
    expect(rawLines).toHaveLength(3);
    expect(rawLines.map((r) => r.rawId)).toEqual([
      'raw-pass-1',
      'raw-filtered-noise-1',
      'raw-filtered-noise-2',
    ]);
    const filteredEntries = rawLines.filter((r) => r.filterPassed === false);
    expect(filteredEntries).toHaveLength(2);
    expect(filteredEntries[0].filterReason).toBe('blacklist:celebrity_gossip');
    expect(filteredEntries[1].filterReason).toBe('blacklist:crypto_spam');

    // Verify curated events decompression
    const eventsDecompressed = zlib.gunzipSync(eventsFile.buffer).toString('utf8').trim();
    const eventLines = eventsDecompressed.split('\n').map((line) => JSON.parse(line));
    expect(eventLines).toHaveLength(1);
    expect(eventLines[0].id).toBe('evt-1');

    // Verify digests JSON and Markdown files
    const parsedDigests = JSON.parse(digestsJsonFile.buffer.toString('utf8'));
    expect(Array.isArray(parsedDigests) ? parsedDigests : parsedDigests.digests).toBeTruthy();
    expect(digestsMdFile.buffer.toString('utf8')).toContain('OpenAI 发布新一代前沿推理模型');

    // Verify SHA-256 hashes of every file AND consistency with manifest
    const manifest = JSON.parse(manifestFile.buffer.toString('utf8'));
    for (const file of bundle.files) {
      const actualSha = crypto.createHash('sha256').update(file.buffer).digest('hex');
      expect(file.sha256).toBe(actualSha);
      expect(file.sizeBytes).toBe(file.buffer.length);
    }

    const manifestStr = JSON.stringify(manifest);
    expect(manifestStr).toContain(rawFile.sha256);
    expect(manifestStr).toContain(eventsFile.sha256);
    expect(manifestStr).toContain(digestsJsonFile.sha256);
    expect(manifestStr).toContain(digestsMdFile.sha256);
  });

  it('enforces filterSafeToPurge cold-archive safety lock and protects high-score, breaking, starred, and unarchived records', () => {
    const now = new Date('2026-12-24T03:30:00+08:00');
    const daysAgoIso = (d) => new Date(now.getTime() - d * 86_400_000).toISOString();

    const rawBatches = [
      { id: 'raw-expired-unarchived', createdAt: daysAgoIso(10), coldArchived: false },
      { id: 'raw-expired-missing-flag', createdAt: daysAgoIso(12) },
      { id: 'raw-expired-archived', createdAt: daysAgoIso(10), coldArchived: true },
      { id: 'raw-recent-archived', createdAt: daysAgoIso(3), coldArchived: true },
    ];

    const events = [
      {
        id: 'evt-low-expired-unarchived',
        createdAt: daysAgoIso(20),
        importanceScore: 5.5,
        isBreaking: false,
        starred: false,
        coldArchived: false,
      },
      {
        id: 'evt-low-expired-archived',
        createdAt: daysAgoIso(20),
        importanceScore: 5.5,
        isBreaking: false,
        starred: false,
        coldArchived: true,
      },
      {
        id: 'evt-low-recent-archived',
        createdAt: daysAgoIso(5),
        importanceScore: 4.8,
        isBreaking: false,
        starred: false,
        coldArchived: true,
      },
      {
        id: 'evt-high-score-archived',
        createdAt: daysAgoIso(45),
        importanceScore: 7.5,
        isBreaking: false,
        starred: false,
        coldArchived: true,
      },
      {
        id: 'evt-exact-threshold-archived',
        createdAt: daysAgoIso(45),
        importanceScore: 7.0,
        isBreaking: false,
        starred: false,
        coldArchived: true,
      },
      {
        id: 'evt-breaking-archived',
        createdAt: daysAgoIso(45),
        importanceScore: 6.2,
        isBreaking: true,
        starred: false,
        coldArchived: true,
      },
      {
        id: 'evt-starred-archived',
        createdAt: daysAgoIso(45),
        importanceScore: 3.5,
        isBreaking: false,
        starred: true,
        coldArchived: true,
      },
    ];

    const plan = filterSafeToPurge({
      rawBatches,
      events,
      now,
      settings: {
        ...DEFAULT_APP_SETTINGS,
        rawRetentionDays: 7,
        lowScoreRetentionDays: 14,
        highScoreThreshold: 7.0,
      },
    });

    const rawIds = plan.rawBatchIds || [];
    const eventIds = plan.eventIds || [];

    // ONLY expired & confirmed coldArchived raw batches may be purged
    expect(rawIds).toEqual(['raw-expired-archived']);
    // ONLY expired, low-score (<7.0), non-breaking, unstarred, confirmed coldArchived events may be purged
    expect(eventIds).toEqual(['evt-low-expired-archived']);

    // Safety lock MUST report skipped unarchived expired records (2 raw batches + 1 low-score event = 3)
    expect(plan.skippedUnarchivedCount).toBe(3);
    expect(plan.skippedUnarchivedRawBatchCount).toBe(2);
    expect(plan.skippedUnarchivedEventCount).toBe(1);
  });
});

describe('createFirestoreStore read-unit optimizations (#103)', () => {
  it('verifies write-through TTL caches, backup_dates_index zero-scan lifecycle, db.getAll point-gets, .select() metadata projections, and pushed-down indexed queries', async () => {
    const { createFirestoreStore } = await import('../src/server/storage/firestoreStore.js');

    const docsByCol = new Map();
    const queryLog = [];
    const docGetLog = [];
    const getAllLog = [];

    function colMap(name) {
      if (!docsByCol.has(name)) docsByCol.set(name, new Map());
      return docsByCol.get(name);
    }

    function makeDocRef(colName, id) {
      return {
        _col: colName,
        id,
        async get() {
          docGetLog.push(`${colName}/${id}`);
          const data = colMap(colName).get(id);
          return { id, exists: data !== undefined, data: () => (data ? structuredClone(data) : undefined) };
        },
        async set(data, opts) {
          const map = colMap(colName);
          if (opts?.merge && map.has(id)) {
            map.set(id, { ...map.get(id), ...structuredClone(data) });
          } else {
            map.set(id, structuredClone(data));
          }
        },
        async delete() {
          colMap(colName).delete(id);
        },
      };
    }

    function makeQuery(colName, state = { wheres: [], orderBy: null, limit: null, select: null }) {
      return {
        where(field, op, value) {
          return makeQuery(colName, { ...state, wheres: [...state.wheres, { field, op, value }] });
        },
        orderBy(field, dir = 'asc') {
          return makeQuery(colName, { ...state, orderBy: { field, dir } });
        },
        limit(n) {
          return makeQuery(colName, { ...state, limit: n });
        },
        select(...fields) {
          return makeQuery(colName, { ...state, select: fields });
        },
        async get() {
          queryLog.push({ colName, ...state });
          let rows = Array.from(colMap(colName).entries()).map(([id, data]) => ({
            id,
            data: structuredClone(data),
          }));
          for (const w of state.wheres) {
            rows = rows.filter(({ data }) => {
              const v = data[w.field];
              if (w.op === '==') return v === w.value;
              if (w.op === '>=') return String(v || '') >= String(w.value);
              if (w.op === 'in') return Array.isArray(w.value) && w.value.includes(v);
              return true;
            });
          }
          if (state.orderBy) {
            const { field, dir } = state.orderBy;
            rows.sort((a, b) => {
              const cmp = String(a.data[field] || '').localeCompare(String(b.data[field] || ''));
              return dir === 'desc' ? -cmp : cmp;
            });
          }
          if (state.limit) rows = rows.slice(0, state.limit);
          const docs = rows.map(({ id, data }) => {
            let projected = data;
            if (state.select) {
              projected = {};
              for (const f of state.select) {
                if (data[f] !== undefined) projected[f] = data[f];
              }
            }
            return { id, data: () => structuredClone(projected) };
          });
          return { empty: docs.length === 0, docs };
        },
      };
    }

    const mockDb = {
      collection(colName) {
        const q = makeQuery(colName);
        return { ...q, doc: (id) => makeDocRef(colName, id) };
      },
      batch() {
        const ops = [];
        return {
          set: (ref, data, opts) => ops.push(() => ref.set(data, opts)),
          delete: (ref) => ops.push(() => ref.delete()),
          async commit() {
            for (const op of ops) await op();
          },
        };
      },
      async getAll(...refs) {
        getAllLog.push(refs.map((r) => `${r._col}/${r.id}`));
        return Promise.all(refs.map((r) => r.get()));
      },
    };

    const store = createFirestoreStore({ db: mockDb, auth: { verifyIdToken: async () => ({}) } });
    await store.ensureSeeded();

    // 1. Write-through TTL cache hits: repeated reads for sources, settings, secrets, filterRules, dedupIndex incur 0 extra Firestore reads
    const initialReads = docGetLog.length + queryLog.length;
    await store.getSources();
    await store.getSettings();
    await store.getSecrets();
    await store.getFilterRules();
    await store.saveDedupIndex({ urls: { 'https://a.com': 1 }, titleHashes: {} });
    const readsAfterWarm = docGetLog.length + queryLog.length;

    await store.getSources();
    await store.getSettings();
    await store.getSecrets();
    await store.getFilterRules();
    const dedup = await store.getDedupIndex();
    expect(dedup.urls['https://a.com']).toBe(1);
    expect(docGetLog.length + queryLog.length).toBe(readsAfterWarm);
    expect(readsAfterWarm).toBeGreaterThanOrEqual(initialReads);

    // clearCaches() forces fresh read
    store.clearCaches();
    await store.getSettings();
    expect(docGetLog.length + queryLog.length).toBeGreaterThan(readsAfterWarm);

    // 2. backup_dates_index zero-scan tracking + auto-clear on archived record
    await store.saveRawBatch({
      id: 'rb-1',
      dateKey: '2026-12-23',
      coldArchived: false,
      createdAt: '2026-12-23T08:00:00Z',
      items: [{ rawId: 'r1', title: 'Big raw payload blob' }],
    });
    const queryCountBeforePending = queryLog.length;
    const pending1 = await store.getPendingBackupDates('2026-12-25');
    expect(pending1).toEqual(['2026-12-23']);
    // 0 collection scans on raw_batches/events/digests!
    expect(queryLog.length).toBe(queryCountBeforePending);

    await store.saveColdBackupRecord({ dateKey: '2026-12-23', status: 'archived' });
    const pending2 = await store.getPendingBackupDates('2026-12-25');
    expect(pending2).toEqual([]);

    // 3. metadataOnly .select() projections drop heavy items[] blobs
    const metaBatches = await store.getAllRawBatches({ metadataOnly: true });
    expect(metaBatches).toHaveLength(1);
    expect(metaBatches[0].itemCount).toBe(1);
    expect(metaBatches[0].items).toBeUndefined();
    const lastMetaQ = queryLog[queryLog.length - 1];
    expect(Array.isArray(lastMetaQ.select)).toBe(true);
    expect(lastMetaQ.select).not.toContain('items');

    // 4. getPendingClustersByIds uses db.getAll point-gets
    await store.savePendingClusters([
      { id: 'clu-fs-1', status: 'pending', domain: 'tech_ai', createdAt: '2026-12-25T01:00:00Z' },
    ]);
    getAllLog.length = 0;
    const byIds = await store.getPendingClustersByIds(['clu-fs-1', 'clu-missing']);
    expect(byIds.map((c) => c.id)).toEqual(['clu-fs-1']);
    expect(getAllLog).toEqual([['pending_clusters/clu-fs-1', 'pending_clusters/clu-missing']]);

    // 5. listEvents pushes down createdAt >= since + tight limit, and getUnpushedBreakingEvents uses composite (breakingPushed, isBreaking)
    queryLog.length = 0;
    await store.listEvents({ since: '2026-12-24T00:00:00Z', limit: 20 });
    expect(queryLog[0].wheres).toEqual([{ field: 'createdAt', op: '>=', value: '2026-12-24T00:00:00Z' }]);
    expect(queryLog[0].limit).toBe(100);

    queryLog.length = 0;
    await store.getUnpushedBreakingEvents(8.5);
    expect(queryLog[0].wheres).toEqual([
      { field: 'breakingPushed', op: '==', value: false },
      { field: 'isBreaking', op: '==', value: true },
    ]);
    expect(queryLog[0].limit).toBe(50);
  });
});
