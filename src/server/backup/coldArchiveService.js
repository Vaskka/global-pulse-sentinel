/**
 * 100% lossless daily cold archive bundler (gzipped JSONL + Markdown + SHA-256 manifest)
 * and cold-backup-gated retention purge safety filter.
 */

import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { DEFAULT_APP_SETTINGS, DOMAINS } from '../sources/defaultSources.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const DOMAIN_ORDER = ['tech_ai', 'geopolitics', 'macro_finance', 'science'];

function sha256Hex(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function toJsonl(records) {
  if (!Array.isArray(records) || records.length === 0) return '';
  return `${records.map((r) => JSON.stringify(r)).join('\n')}\n`;
}

function resolveDigestDomainEvents(digest) {
  const grouped = {
    tech_ai: [],
    geopolitics: [],
    macro_finance: [],
    science: [],
  };
  const explicit = digest?.sections || digest?.domains;
  if (explicit && typeof explicit === 'object') {
    for (const domId of DOMAIN_ORDER) {
      if (Array.isArray(explicit[domId])) {
        grouped[domId] = explicit[domId];
      }
    }
    return grouped;
  }
  if (Array.isArray(digest?.events)) {
    for (const evt of digest.events) {
      const domId = grouped[evt?.domain] ? evt.domain : 'tech_ai';
      grouped[domId].push(evt);
    }
  }
  return grouped;
}

/**
 * Render a clean, human-readable Chinese Markdown archive of a day's digests.
 * @param {string} dateKey
 * @param {Array<object>} [digests=[]]
 * @returns {string}
 */
export function formatDigestsMarkdown(dateKey, digests = []) {
  const safeDate = String(dateKey || 'unknown-date');
  const sorted = [...(Array.isArray(digests) ? digests : [])].sort((a, b) => {
    const aOrder = a?.slot === 'morning' ? 0 : 1;
    const bOrder = b?.slot === 'morning' ? 0 : 1;
    if (aOrder !== bOrder) return aOrder - bOrder;
    return String(a?.createdAt || '').localeCompare(String(b?.createdAt || ''));
  });

  const lines = [
    `# 全球情报哨兵 · 每日简报归档 (${safeDate})`,
    '',
    `- 归档日期：${safeDate}`,
    `- 简报数量：${sorted.length} 期`,
    '',
  ];

  if (sorted.length === 0) {
    lines.push('> 当日暂无已推送的早晚报记录。', '');
    return lines.join('\n');
  }

  for (const digest of sorted) {
    const isMorning =
      digest?.slot === 'morning' ||
      String(digest?.periodKey || '').endsWith('morning');
    const slotHeading = isMorning ? '☀️ 全球情报早报' : '🌆 全球情报晚报';

    lines.push('---', '');
    lines.push(`## ${slotHeading}（${digest?.periodKey || safeDate}）`, '');

    if (digest?.overviewZh) {
      lines.push('### 🧭 全球核心脉络', '', digest.overviewZh, '');
    }

    const overnight = Array.isArray(digest?.overnightBreaking)
      ? digest.overnightBreaking
      : [];
    if (overnight.length > 0) {
      lines.push(`### 🌙 夜间重磅回顾（${overnight.length} 条）`, '');
      for (const evt of overnight) {
        const dom = DOMAINS[evt?.domain] || { emoji: '🚨', label: '突发' };
        const score = Number(evt?.importanceScore ?? evt?.algoScore ?? 8.5).toFixed(1);
        const title = evt?.titleZh || evt?.algoTitle || evt?.leadTitle || '未命名事件';
        const summary = evt?.summaryZh || evt?.algoSummary || evt?.leadSnippet || '';
        const sourceLinks = (Array.isArray(evt?.sources) ? evt.sources : [])
          .filter((s) => s?.url)
          .map((s) => `[${s.sourceName || s.sourceId || '原文'}](${s.url})`)
          .join(' · ');

        lines.push(`- **${dom.emoji} [${score}] ${title}**`);
        if (summary) lines.push(`  - ${summary}`);
        if (sourceLinks) lines.push(`  - 信源：${sourceLinks}`);
      }
      lines.push('');
    }

    const grouped = resolveDigestDomainEvents(digest);
    for (const domId of DOMAIN_ORDER) {
      const domMeta = DOMAINS[domId];
      const domainEvents = grouped[domId] || [];
      if (domainEvents.length === 0) continue;

      lines.push(`### ${domMeta.emoji} ${domMeta.label}`, '');
      for (let i = 0; i < domainEvents.length; i += 1) {
        const evt = domainEvents[i];
        const score = Number(evt?.importanceScore ?? evt?.algoScore ?? 7.0).toFixed(1);
        const title = evt?.titleZh || evt?.algoTitle || evt?.leadTitle || '未命名事件';
        const summary = evt?.summaryZh || evt?.algoSummary || evt?.leadSnippet || '';
        const sourceLinks = (Array.isArray(evt?.sources) ? evt.sources : [])
          .filter((s) => s?.url)
          .map((s) => `[${s.sourceName || s.sourceId || '原文'}](${s.url})`)
          .join(' · ');

        lines.push(`${i + 1}. **[${score}] ${title}**`);
        if (summary) lines.push(`   - ${summary}`);
        if (sourceLinks) lines.push(`   - 信源：${sourceLinks}`);
      }
      lines.push('');
    }
  }

  return lines.join('\n');
}

/**
 * Build a 100% lossless daily cold archive bundle ready for Google Drive upload
 * or local download, complete with gzipped JSONL archives and SHA-256 manifest.
 *
 * @param {{
 *   dateKey: string,
 *   rawBatches?: Array<object>,
 *   events?: Array<object>,
 *   digests?: Array<object>
 * }} params
 * @returns {{
 *   dateKey: string,
 *   files: Array<{
 *     filename: string,
 *     mimeType: string,
 *     buffer: Buffer,
 *     sha256: string,
 *     sizeBytes: number,
 *     recordCount: number
 *   }>,
 *   manifest: object,
 *   stats: object
 * }}
 */
export function buildDailyColdBackupBundle({
  dateKey,
  rawBatches = [],
  events = [],
  digests = [],
} = {}) {
  const safeDate = String(dateKey || '').trim();
  const safeBatches = Array.isArray(rawBatches) ? rawBatches : [];
  const safeEvents = Array.isArray(events) ? events : [];
  const safeDigests = Array.isArray(digests) ? digests : [];

  // Expand 100% of items from all rawBatches (including filterPassed === false noise items!)
  const allRawItems = [];
  for (const batch of safeBatches) {
    if (!batch) continue;
    if (Array.isArray(batch.items)) {
      for (const item of batch.items) {
        if (item) allRawItems.push(item);
      }
    } else if (typeof batch === 'object' && (batch.rawId || batch.title || batch.url)) {
      allRawItems.push(batch);
    }
  }

  let rawPassedCount = 0;
  let rawFilteredOutCount = 0;
  for (const item of allRawItems) {
    if (item.filterPassed === false) {
      rawFilteredOutCount += 1;
    } else {
      rawPassedCount += 1;
    }
  }

  const rawJsonlBuffer = zlib.gzipSync(Buffer.from(toJsonl(allRawItems), 'utf8'));
  const eventsJsonlBuffer = zlib.gzipSync(Buffer.from(toJsonl(safeEvents), 'utf8'));
  const digestsJsonBuffer = Buffer.from(JSON.stringify(safeDigests, null, 2), 'utf8');
  const digestsMdBuffer = Buffer.from(
    formatDigestsMarkdown(safeDate, safeDigests),
    'utf8'
  );

  const dataFiles = [
    {
      filename: `${safeDate}_raw_items.jsonl.gz`,
      mimeType: 'application/gzip',
      buffer: rawJsonlBuffer,
      sha256: sha256Hex(rawJsonlBuffer),
      sizeBytes: rawJsonlBuffer.length,
      recordCount: allRawItems.length,
    },
    {
      filename: `${safeDate}_curated_events.jsonl.gz`,
      mimeType: 'application/gzip',
      buffer: eventsJsonlBuffer,
      sha256: sha256Hex(eventsJsonlBuffer),
      sizeBytes: eventsJsonlBuffer.length,
      recordCount: safeEvents.length,
    },
    {
      filename: `${safeDate}_digests.json`,
      mimeType: 'application/json',
      buffer: digestsJsonBuffer,
      sha256: sha256Hex(digestsJsonBuffer),
      sizeBytes: digestsJsonBuffer.length,
      recordCount: safeDigests.length,
    },
    {
      filename: `${safeDate}_digests.md`,
      mimeType: 'text/markdown; charset=utf-8',
      buffer: digestsMdBuffer,
      sha256: sha256Hex(digestsMdBuffer),
      sizeBytes: digestsMdBuffer.length,
      recordCount: safeDigests.length,
    },
  ];

  const manifest = {
    schemaVersion: '1.0',
    dateKey: safeDate,
    generatedAt: new Date().toISOString(),
    lossless: true,
    counts: {
      rawBatches: safeBatches.length,
      rawItems: allRawItems.length,
      rawPassedItems: rawPassedCount,
      rawFilteredOutItems: rawFilteredOutCount,
      curatedEvents: safeEvents.length,
      digests: safeDigests.length,
    },
    files: dataFiles.map((f) => ({
      filename: f.filename,
      mimeType: f.mimeType,
      sha256: f.sha256,
      sizeBytes: f.sizeBytes,
      recordCount: f.recordCount,
    })),
  };

  const manifestBuffer = Buffer.from(JSON.stringify(manifest, null, 2), 'utf8');
  const manifestFile = {
    filename: `${safeDate}_manifest.json`,
    mimeType: 'application/json',
    buffer: manifestBuffer,
    sha256: sha256Hex(manifestBuffer),
    sizeBytes: manifestBuffer.length,
    recordCount: dataFiles.length,
  };

  const files = [...dataFiles, manifestFile];
  const totalSizeBytes = files.reduce((sum, f) => sum + f.sizeBytes, 0);

  return {
    dateKey: safeDate,
    files,
    manifest,
    stats: {
      dateKey: safeDate,
      rawBatchCount: safeBatches.length,
      rawItemCount: allRawItems.length,
      rawPassedCount,
      rawFilteredOutCount,
      eventCount: safeEvents.length,
      digestCount: safeDigests.length,
      fileCount: files.length,
      totalSizeBytes,
      manifestSha256: manifestFile.sha256,
    },
  };
}

/**
 * Extract a conservative timestamp (ms) for retention age checks.
 * Returns NaN if unparseable so the record is never mistakenly purged.
 */
function resolveRecordTimestampMs(record) {
  if (!record || typeof record !== 'object') return Number.NaN;

  const candidates = [
    record.createdAt,
    record.fetchedAt,
    record.ingestedAt,
    record.publishedAt,
    record.updatedAt,
  ];
  for (const cand of candidates) {
    if (cand === undefined || cand === null || cand === '') continue;
    const ms = typeof cand === 'number' ? cand : new Date(cand).getTime();
    if (Number.isFinite(ms)) return ms;
  }

  // Fallback to end of dateKey UTC (conservative so records are never purged early)
  if (typeof record.dateKey === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(record.dateKey)) {
    const ms = new Date(`${record.dateKey}T23:59:59.999Z`).getTime();
    if (Number.isFinite(ms)) return ms;
  }

  return Number.NaN;
}

/**
 * Cold-backup-gated retention purge filter.
 *
 * CRITICAL SAFETY INVARIANTS:
 * 1. NEVER purge any `raw_batch` unless `batch.coldArchived === true` AND older than `rawRetentionDays` (default 7).
 * 2. NEVER purge any `event` unless `event.coldArchived === true` AND `!event.starred`
 *    AND `!event.isBreaking` AND `Number(event.importanceScore || 0) < highScoreThreshold` (default 7.0)
 *    AND older than `lowScoreRetentionDays` (default 14).
 * 3. Expired records lacking `coldArchived === true` are NEVER deleted; instead they are counted
 *    in `skippedUnarchivedCount` so monitoring alerts the owner.
 *
 * @param {{
 *   rawBatches?: Array<object>,
 *   events?: Array<object>,
 *   now?: Date|string|number,
 *   settings?: typeof DEFAULT_APP_SETTINGS
 * }} params
 */
export function filterSafeToPurge({
  rawBatches = [],
  events = [],
  now = new Date(),
  settings = DEFAULT_APP_SETTINGS,
} = {}) {
  const nowDate = now instanceof Date ? now : new Date(now);
  const nowMs = Number.isNaN(nowDate.getTime()) ? Date.now() : nowDate.getTime();

  const effectiveSettings = settings || DEFAULT_APP_SETTINGS;
  const rawRetentionDays = Math.max(
    1,
    Number(effectiveSettings.rawRetentionDays ?? DEFAULT_APP_SETTINGS.rawRetentionDays ?? 7)
  );
  const lowScoreRetentionDays = Math.max(
    1,
    Number(
      effectiveSettings.lowScoreRetentionDays ??
        DEFAULT_APP_SETTINGS.lowScoreRetentionDays ??
        14
    )
  );
  const highScoreThreshold = Number(
    effectiveSettings.highScoreThreshold ?? DEFAULT_APP_SETTINGS.highScoreThreshold ?? 7.0
  );

  const rawCutoffMs = nowMs - rawRetentionDays * DAY_MS;
  const eventCutoffMs = nowMs - lowScoreRetentionDays * DAY_MS;

  const rawBatchesToPurge = [];
  const eventsToPurge = [];
  let skippedUnarchivedRawBatchCount = 0;
  let skippedUnarchivedEventCount = 0;

  for (const batch of Array.isArray(rawBatches) ? rawBatches : []) {
    const tsMs = resolveRecordTimestampMs(batch);
    if (!Number.isFinite(tsMs)) continue;
    if (tsMs >= rawCutoffMs) continue; // Not expired yet

    if (batch.coldArchived === true) {
      rawBatchesToPurge.push(batch);
    } else {
      skippedUnarchivedRawBatchCount += 1;
    }
  }

  for (const event of Array.isArray(events) ? events : []) {
    if (!event) continue;

    // Permanent protection for starred, breaking, and high-score events
    if (event.starred === true) continue;
    if (event.isBreaking === true) continue;
    if (Number(event.importanceScore || 0) >= highScoreThreshold) continue;

    const tsMs = resolveRecordTimestampMs(event);
    if (!Number.isFinite(tsMs)) continue;
    if (tsMs >= eventCutoffMs) continue; // Not expired yet

    if (event.coldArchived === true) {
      eventsToPurge.push(event);
    } else {
      skippedUnarchivedEventCount += 1;
    }
  }

  const skippedUnarchivedCount =
    skippedUnarchivedRawBatchCount + skippedUnarchivedEventCount;

  return {
    rawBatchesToPurge,
    eventsToPurge,
    rawBatchIds: rawBatchesToPurge
      .map((b) => b.id || b.batchId)
      .filter(Boolean),
    eventIds: eventsToPurge
      .map((e) => e.id || e.eventId)
      .filter(Boolean),
    skippedUnarchivedCount,
    skippedUnarchivedRawBatchCount,
    skippedUnarchivedEventCount,
  };
}
