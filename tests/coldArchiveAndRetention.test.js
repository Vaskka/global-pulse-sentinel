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
