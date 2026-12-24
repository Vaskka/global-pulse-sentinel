#!/usr/bin/env node
/**
 * Global Pulse Sentinel — Official AGY Headless Worker & Cold Backup Sync CLI
 *
 * Dual-mode headless automation runner:
 *   1) Default (curation mode):
 *      - Fetches GET  ${SERVICE_URL}/api/worker/pending-batches
 *      - Runs `agy -p ... --model gemini-helium-low --effort low --output-format json --json-schema scripts/curation-schema.json --print-timeout 5m`
 *      - Posts POST ${SERVICE_URL}/api/worker/submit-results
 *      - On quota/rate-limit failure, posts POST ${SERVICE_URL}/api/worker/report-status ({ status: 'quota_exhausted', message })
 *
 *   2) Backup mode (--backup):
 *      - Fetches GET  ${SERVICE_URL}/api/worker/cold-backup/pending-dates
 *      - Downloads GET ${SERVICE_URL}/api/worker/cold-backup/export?date=YYYY-MM-DD
 *      - Verifies local SHA-256 checksums for every lossless file
 *      - Uploads to Google Drive via `gdrive` CLI under GlobalPulse-Archive/YYYY/MM/
 *      - Posts POST ${SERVICE_URL}/api/worker/cold-backup/ack
 *
 * Usage:
 *   SERVICE_URL="https://..." WORKER_SECRET="..." node scripts/agy-headless-worker.mjs
 *   SERVICE_URL="https://..." WORKER_SECRET="..." node scripts/agy-headless-worker.mjs --backup
 *   SERVICE_URL="https://..." WORKER_SECRET="..." node scripts/agy-headless-worker.mjs --all
 */

import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_SCHEMA_PATH = path.resolve(__dirname, 'curation-schema.json');

const QUOTA_ERROR_RE =
  /quota|rate[\s_-]*limit|too many requests|429|resource_exhausted|exhausted|credits|capacity|limit reached|usage limit/i;

function printHelp() {
  console.log(`Global Pulse Sentinel — AGY Headless Worker

Usage:
  node scripts/agy-headless-worker.mjs [options]

Options:
  --curate    Run pending-cluster curation via agy headless CLI (default)
  --backup    Sync pending daily cold archives to Google Drive via gdrive CLI
  --all       Run curation first, then cold backup sync
  --dry-run   Fetch and execute locally without submitting results or uploading
  -h, --help  Show this help message

Required Environment Variables:
  SERVICE_URL    Base URL of Global Pulse Sentinel (e.g. https://your-service.run.app)
  WORKER_SECRET  Bearer secret for /api/worker/* endpoints

Optional Environment Variables:
  AGY_MODEL             Model name (default: gemini-helium-low)
  AGY_EFFORT            Reasoning effort (default: low)
  AGY_TIMEOUT           AGY print timeout (default: 5m)
  AGY_BIN               Path to agy executable (default: agy)
  GDRIVE_BIN            Path to gdrive executable (default: gdrive)
  DRIVE_ARCHIVE_ROOT    Root Drive folder name (default: GlobalPulse-Archive)
  DRIVE_ROOT_FOLDER_ID  Optional pre-existing Drive root folder ID
`);
}

function getConfig() {
  const serviceUrl = (process.env.SERVICE_URL || '').trim().replace(/\/+$/, '');
  const workerSecret = (process.env.WORKER_SECRET || '').trim();
  if (!serviceUrl) {
    throw new Error('Missing required environment variable: SERVICE_URL');
  }
  if (!workerSecret) {
    throw new Error('Missing required environment variable: WORKER_SECRET');
  }
  return {
    serviceUrl,
    workerSecret,
    model: (process.env.AGY_MODEL || 'gemini-helium-low').trim(),
    effort: (process.env.AGY_EFFORT || 'low').trim(),
    timeout: (process.env.AGY_TIMEOUT || '5m').trim(),
    agyBin: (process.env.AGY_BIN || 'agy').trim(),
    gdriveBin: (process.env.GDRIVE_BIN || 'gdrive').trim(),
    driveArchiveRoot: (process.env.DRIVE_ARCHIVE_ROOT || 'GlobalPulse-Archive').trim(),
    driveRootFolderId: (process.env.DRIVE_ROOT_FOLDER_ID || '').trim(),
    schemaPath: DEFAULT_SCHEMA_PATH,
  };
}

async function workerFetch(cfg, endpointPath, { method = 'GET', body } = {}) {
  const url = `${cfg.serviceUrl}${endpointPath}`;
  const headers = {
    Authorization: `Bearer ${cfg.workerSecret}`,
    Accept: 'application/json',
  };
  const init = { method, headers };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const response = await fetch(url, init);
  const text = await response.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { raw: text };
  }
  if (!response.ok) {
    const detail = json?.error || json?.message || text.slice(0, 300);
    throw new Error(`HTTP ${response.status} on ${method} ${endpointPath}: ${detail}`);
  }
  return json;
}

function buildCurationPrompt(batch) {
  const clusters = Array.isArray(batch?.clusters) ? batch.clusters : [];
  const needsDigestOverview = Boolean(batch?.needsDigestOverview);
  const recentEvents = Array.isArray(batch?.recentEvents) ? batch.recentEvents : [];

  const compactClusters = clusters.map((c) => ({
    clusterId: c.clusterId || c.id,
    domain: c.domain,
    algoScore: c.algoScore,
    fastTrackBreaking: Boolean(c.fastTrackBreaking),
    boostSignals: c.boostSignals || [],
    sources: (c.sources || []).slice(0, 6).map((s) => ({
      sourceName: s.sourceName,
      title: s.title,
      snippet: String(s.snippet || '').slice(0, 220),
      publishedAt: s.publishedAt,
      authorityWeight: s.authorityWeight,
    })),
  }));

  const payload = {
    instructions: {
      role: '你是全球顶级智库的首席中文情报编辑，负责对多源全球快讯进行跨源核验、合并去重、重要度评分与中文精炼。',
      domains: ['tech_ai', 'geopolitics', 'macro_finance', 'science'],
      scoringRubric: {
        '9.0-10.0': '历史级/重大全球突破或危机（如重磅前沿基础模型发布、主要央行意外决议、重大地缘冲突升级或停火、Nature/Science 级科学里程碑）',
        '8.5-8.9': '重磅突发，需立即触发实时飞书预警（isBreaking = true）',
        '7.0-8.4': '高价值重点情报，必入早/晚报精选',
        '5.0-6.9': '常规行业动态',
        '1.0-4.9': '低影响或噪音，可合并或给低分',
      },
      rules: [
        '每个高价值 pending cluster 必须被归入某个输出事件的 clusterIds 数组（同一事件的多条 cluster 合并为一个事件）；明显低价值或重复噪音 cluster 的 clusterId 可放入 discardedClusterIds 显式丢弃，避免重复消费。',
        '100% 纯中文极致浓缩格式（适配飞书窄屏一屏速览）：titleZh 严格控制在 12-22 个汉字（除 OpenAI/Fed/NASA/CERN 等必要专有名词缩写外，禁止夹杂英文句子）。',
        'summaryZh 严格写成 1 句高度浓缩的中文（<= 45 字），一句讲透核心事实、关键主体/数字与影响，严禁长段或英文原句。',
        'isBreaking 仅在 importanceScore >= 8.5 时设为 true。',
        needsDigestOverview
          ? 'needsDigestOverview 为 true：请结合本次事件与 recentEvents，严格输出 3 条分点浓缩脉络作为 digestOverviewZh（每条以 "• " 开头、<= 32 字，换行分隔，一眼看懂全球大势）。'
          : 'needsDigestOverview 为 false：请将 digestOverviewZh 设为 null。',
        '严格遵守 JSON Schema 输出，不要包含 Schema 之外的字段。',
      ],
    },
    needsDigestOverview,
    pendingClusters: compactClusters,
    recentEvents: needsDigestOverview
      ? recentEvents.slice(0, 24).map((e) => ({
          domain: e.domain,
          titleZh: e.titleZh || e.algoTitle,
          importanceScore: e.importanceScore,
          isBreaking: Boolean(e.isBreaking),
        }))
      : [],
  };

  return `请严格按照 JSON Schema 处理以下全球情报聚类批次并输出结构化 JSON：\n${JSON.stringify(payload)}`;
}

function tryParseJsonString(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fenced) {
      try {
        return JSON.parse(fenced[1].trim());
      } catch {
        return null;
      }
    }
    const firstBrace = trimmed.indexOf('{');
    const lastBrace = trimmed.lastIndexOf('}');
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      try {
        return JSON.parse(trimmed.slice(firstBrace, lastBrace + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}

export function extractCurationPayload(stdout) {
  const outer = tryParseJsonString(stdout);
  if (!outer || typeof outer !== 'object') {
    throw new Error(`Unable to parse JSON from agy stdout: ${String(stdout || '').slice(0, 240)}`);
  }

  const candidates = [
    outer,
    outer.structured_output,
    outer.structuredOutput,
    outer.output,
    outer.data,
    typeof outer.result === 'string' ? tryParseJsonString(outer.result) : outer.result,
    typeof outer.response === 'string' ? tryParseJsonString(outer.response) : outer.response,
    typeof outer.text === 'string' ? tryParseJsonString(outer.text) : outer.text,
  ];

  for (const candidate of candidates) {
    if (candidate && typeof candidate === 'object' && Array.isArray(candidate.events)) {
      const discardedClusterIds = Array.isArray(candidate.discardedClusterIds)
        ? candidate.discardedClusterIds
            .filter((id) => typeof id === 'string' && id.trim().length > 0)
            .map((id) => id.trim())
        : [];
      return {
        events: candidate.events,
        digestOverviewZh:
          typeof candidate.digestOverviewZh === 'string' ? candidate.digestOverviewZh : null,
        discardedClusterIds,
      };
    }
  }

  throw new Error(
    `AGY JSON output did not contain an "events" array. Keys found: ${Object.keys(outer).join(', ')}`,
  );
}

async function reportWorkerStatus(cfg, { status, message, model, batchId = null }, dryRun) {
  if (dryRun) {
    console.log('[dry-run] Would report worker status:', { status, message, model, batchId });
    return;
  }
  try {
    await workerFetch(cfg, '/api/worker/report-status', {
      method: 'POST',
      body: { status, message, model, batchId },
    });
  } catch (err) {
    console.error('Failed to report worker status to server:', err.message);
  }
}

async function runCuration(cfg, { dryRun = false } = {}) {
  const endpoint = `/api/worker/pending-batches${dryRun ? '?dryRun=1' : ''}`;
  console.log(`[curate] Fetching pending batches from ${cfg.serviceUrl}${endpoint} ...`);
  const batch = await workerFetch(cfg, endpoint);
  const clusters = Array.isArray(batch?.clusters) ? batch.clusters : [];
  const needsDigestOverview = Boolean(batch?.needsDigestOverview);
  const batchId = batch?.batchId || null;
  const targetDigestSlot = batch?.targetDigestSlot || null;
  const targetPeriodKey = batch?.targetPeriodKey || null;

  if (batch?.shouldRunLlm === false || (clusters.length === 0 && !needsDigestOverview)) {
    console.log('[curate] shouldRunLlm=false (no pending clusters or digest overview). Exiting cleanly with 0 AGY calls.');
    return { skipped: true, clusters: 0, batchId };
  }

  console.log(
    `[curate] Claimed batchId=${batchId || 'none'} with ${clusters.length} pending cluster(s), needsDigestOverview=${needsDigestOverview}. Running ${cfg.agyBin}...`,
  );

  const prompt = buildCurationPrompt(batch);
  const args = [
    '-p',
    prompt,
    '--model',
    cfg.model,
    '--effort',
    cfg.effort,
    '--output-format',
    'json',
    '--json-schema',
    cfg.schemaPath,
    '--print-timeout',
    cfg.timeout,
  ];

  const proc = spawnSync(cfg.agyBin, args, {
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });

  if (proc.error) {
    const msg = `Failed to spawn ${cfg.agyBin}: ${proc.error.message}`;
    await reportWorkerStatus(cfg, { status: 'error', message: msg, model: cfg.model, batchId }, dryRun);
    throw new Error(msg);
  }

  const combinedErr = `${proc.stderr || ''}\n${proc.stdout || ''}`.trim();
  if (proc.status !== 0) {
    const isQuota = QUOTA_ERROR_RE.test(combinedErr);
    const status = isQuota ? 'quota_exhausted' : 'error';
    const message = (proc.stderr || proc.stdout || `agy exited with code ${proc.status}`).trim().slice(0, 600);
    console.error(`[curate] agy failed (exit=${proc.status}, status=${status}, batchId=${batchId}): ${message}`);
    await reportWorkerStatus(cfg, { status, message, model: cfg.model, batchId }, dryRun);
    throw new Error(`AGY headless run failed (${status}): ${message}`);
  }

  let parsed;
  try {
    parsed = extractCurationPayload(proc.stdout);
  } catch (err) {
    const isQuota = QUOTA_ERROR_RE.test(combinedErr);
    const status = isQuota ? 'quota_exhausted' : 'error';
    await reportWorkerStatus(
      cfg,
      { status, message: err.message.slice(0, 600), model: cfg.model, batchId },
      dryRun,
    );
    throw err;
  }

  const clusterIdsConsumed = clusters.map((c) => c.clusterId || c.id).filter(Boolean);
  const submission = {
    batchId,
    targetDigestSlot,
    targetPeriodKey,
    events: parsed.events,
    digestOverviewZh: parsed.digestOverviewZh,
    discardedClusterIds: parsed.discardedClusterIds || [],
    consumedClusterIds: clusterIdsConsumed,
    clusterIdsConsumed,
    model: cfg.model,
  };

  if (dryRun) {
    console.log('[dry-run] Parsed curation output:', JSON.stringify(submission, null, 2));
    return { skipped: false, dryRun: true, batchId, eventsCount: parsed.events.length };
  }

  console.log(`[curate] Submitting ${parsed.events.length} curated event(s) for batchId=${batchId || 'none'}...`);
  const res = await workerFetch(cfg, '/api/worker/submit-results', {
    method: 'POST',
    body: submission,
  });
  console.log('[curate] Submission accepted:', JSON.stringify(res));
  return res;
}

function runGdrive(cfg, args) {
  const proc = spawnSync(cfg.gdriveBin, args, {
    encoding: 'utf8',
    maxBuffer: 8 * 1024 * 1024,
  });
  if (proc.error) {
    throw new Error(`Failed to spawn ${cfg.gdriveBin}: ${proc.error.message}`);
  }
  if (proc.status !== 0) {
    const errText = (proc.stderr || proc.stdout || `exit code ${proc.status}`).trim();
    throw new Error(`gdrive ${args.join(' ')} failed: ${errText}`);
  }
  return (proc.stdout || '').trim();
}

function parseDriveItems(rawOutput) {
  const parsed = tryParseJsonString(rawOutput);
  if (Array.isArray(parsed)) return parsed;
  if (parsed && Array.isArray(parsed.files)) return parsed.files;
  if (parsed && Array.isArray(parsed.items)) return parsed.items;
  return [];
}

function parseDriveIdFromOutput(rawOutput) {
  const parsed = tryParseJsonString(rawOutput);
  if (parsed && typeof parsed === 'object') {
    if (typeof parsed.id === 'string' && parsed.id) return parsed.id;
    if (parsed.file && typeof parsed.file.id === 'string') return parsed.file.id;
  }
  const urlMatch = rawOutput.match(/\/(?:folders|d)\/([a-zA-Z0-9_-]{10,})/);
  if (urlMatch) return urlMatch[1];
  const idMatch = rawOutput.match(/\b(?:id|ID)[:=\s"]+([a-zA-Z0-9_-]{10,})/);
  if (idMatch) return idMatch[1];
  const token = rawOutput.trim().split(/\s+/).find((t) => /^[a-zA-Z0-9_-]{15,}$/.test(t));
  if (token) return token;
  throw new Error(`Could not extract Google Drive ID from output: ${rawOutput.slice(0, 200)}`);
}

function ensureDriveFolder(cfg, name, parentId = '') {
  const searchArgs = ['readonly', 'search', '--name-exact', name, '--type', 'folder', '--json'];
  if (parentId) {
    searchArgs.push('--parent-id', parentId);
  }
  const searchOut = runGdrive(cfg, searchArgs);
  const existing = parseDriveItems(searchOut).find(
    (item) =>
      item?.name === name &&
      (!item?.mimeType || item.mimeType === 'application/vnd.google-apps.folder'),
  );
  if (existing?.id) {
    return existing.id;
  }

  const mkdirArgs = ['mutate', 'mkdir', name];
  if (parentId) {
    mkdirArgs.push('--parent', parentId);
  }
  const mkdirOut = runGdrive(cfg, mkdirArgs);
  try {
    return parseDriveIdFromOutput(mkdirOut);
  } catch {
    const verifyOut = runGdrive(cfg, searchArgs);
    const created = parseDriveItems(verifyOut).find((item) => item?.name === name);
    if (created?.id) return created.id;
    throw new Error(`Created folder "${name}" but could not resolve its Drive ID.`);
  }
}

function uploadOrUpdateDriveFile(cfg, localFilePath, filename, mimeType, parentFolderId) {
  const searchOut = runGdrive(cfg, [
    'readonly',
    'search',
    '--parent-id',
    parentFolderId,
    '--name-exact',
    filename,
    '--json',
  ]);
  const existing = parseDriveItems(searchOut).find((item) => item?.name === filename);

  if (existing?.id) {
    const updateArgs = ['mutate', 'update', existing.id, localFilePath];
    if (mimeType) updateArgs.push('--mime-type', mimeType);
    runGdrive(cfg, updateArgs);
    return existing.id;
  }

  const uploadArgs = ['mutate', 'upload', localFilePath, '--parent', parentFolderId];
  if (mimeType) uploadArgs.push('--mime-type', mimeType);
  const uploadOut = runGdrive(cfg, uploadArgs);
  try {
    return parseDriveIdFromOutput(uploadOut);
  } catch {
    const verifyOut = runGdrive(cfg, [
      'readonly',
      'search',
      '--parent-id',
      parentFolderId,
      '--name-exact',
      filename,
      '--json',
    ]);
    const uploaded = parseDriveItems(verifyOut).find((item) => item?.name === filename);
    if (uploaded?.id) return uploaded.id;
    throw new Error(`Uploaded "${filename}" but could not resolve its Drive file ID.`);
  }
}

async function runColdBackup(cfg, { dryRun = false } = {}) {
  console.log(`[backup] Checking pending cold backup dates from ${cfg.serviceUrl}...`);
  const pendingRes = await workerFetch(cfg, '/api/worker/cold-backup/pending-dates');
  const dates = Array.isArray(pendingRes)
    ? pendingRes
    : Array.isArray(pendingRes?.pendingDates)
      ? pendingRes.pendingDates
      : Array.isArray(pendingRes?.dates)
        ? pendingRes.dates
        : [];

  if (dates.length === 0) {
    console.log('[backup] All past dates are already archived to Google Drive.');
    return { archivedDates: [] };
  }

  if (!dryRun) {
    const authOut = runGdrive(cfg, ['auth', 'status']);
    if (!/logged in/i.test(authOut)) {
      throw new Error(`gdrive CLI is not authenticated: ${authOut}`);
    }
  }

  const rootFolderId = dryRun
    ? 'DRY_RUN_ROOT'
    : cfg.driveRootFolderId || ensureDriveFolder(cfg, cfg.driveArchiveRoot);

  const archivedDates = [];

  for (const rawDate of dates) {
    const dateKey = typeof rawDate === 'string' ? rawDate : rawDate?.dateKey;
    if (!dateKey || !/^\d{4}-\d{2}-\d{2}$/.test(dateKey)) {
      console.warn(`[backup] Skipping invalid dateKey: ${JSON.stringify(rawDate)}`);
      continue;
    }

    const [year, month] = dateKey.split('-');
    console.log(`[backup] Exporting lossless archive bundle for ${dateKey}...`);
    const bundle = await workerFetch(
      cfg,
      `/api/worker/cold-backup/export?date=${encodeURIComponent(dateKey)}`,
    );
    const files = Array.isArray(bundle?.files) ? bundle.files : [];
    if (files.length === 0) {
      console.log(`[backup] No files returned for ${dateKey}; skipping.`);
      continue;
    }

    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), `gps-backup-${dateKey}-`));
    try {
      const verifiedFiles = [];
      for (const file of files) {
        const b64 = file.contentBase64 || file.base64 || file.data || '';
        const buf = Buffer.from(b64, 'base64');
        const actualSha = crypto.createHash('sha256').update(buf).digest('hex');
        if (file.sha256 && file.sha256 !== actualSha) {
          throw new Error(
            `SHA-256 mismatch for ${file.filename}: expected ${file.sha256}, got ${actualSha}`,
          );
        }
        const safeName = path.basename(file.filename);
        const localPath = path.join(tempDir, safeName);
        fs.writeFileSync(localPath, buf);
        verifiedFiles.push({
          filename: safeName,
          mimeType: file.mimeType || 'application/octet-stream',
          localPath,
          sha256: actualSha,
          sizeBytes: buf.length,
          recordCount: file.recordCount ?? 0,
        });
      }

      if (dryRun) {
        console.log(
          `[dry-run] Verified ${verifiedFiles.length} file(s) for ${dateKey} targeting ${cfg.driveArchiveRoot}/${year}/${month}/`,
        );
        archivedDates.push(dateKey);
        continue;
      }

      const yearFolderId = ensureDriveFolder(cfg, year, rootFolderId);
      const monthFolderId = ensureDriveFolder(cfg, month, yearFolderId);

      const uploadedFiles = [];
      for (const f of verifiedFiles) {
        console.log(
          `[backup] Uploading ${f.filename} (${f.sizeBytes} bytes) to ${cfg.driveArchiveRoot}/${year}/${month}/...`,
        );
        const driveFileId = uploadOrUpdateDriveFile(
          cfg,
          f.localPath,
          f.filename,
          f.mimeType,
          monthFolderId,
        );
        uploadedFiles.push({
          filename: f.filename,
          driveFileId,
          sha256: f.sha256,
          sizeBytes: f.sizeBytes,
          recordCount: f.recordCount,
        });
      }

      let monthFolderUrl = `https://drive.google.com/drive/folders/${monthFolderId}`;
      try {
        const urlOut = runGdrive(cfg, ['readonly', 'url', monthFolderId]);
        const matched = urlOut.match(/https:\/\/\S+/);
        if (matched) monthFolderUrl = matched[0];
      } catch {
        // Keep canonical Drive folder URL fallback.
      }

      const manifestFile = uploadedFiles.find((f) => f.filename.endsWith('_manifest.json'));
      const ackPayload = {
        dateKey,
        driveFolderId: monthFolderId,
        driveFolderUrl: monthFolderUrl,
        drivePath: `${cfg.driveArchiveRoot}/${year}/${month}`,
        files: uploadedFiles,
        manifestSha256: manifestFile?.sha256 || '',
        rawItemCount: bundle?.stats?.rawItemCount ?? bundle?.manifest?.stats?.rawItemCount ?? 0,
        curatedEventCount:
          bundle?.stats?.curatedEventCount ?? bundle?.manifest?.stats?.curatedEventCount ?? 0,
        digestCount: bundle?.stats?.digestCount ?? bundle?.manifest?.stats?.digestCount ?? 0,
        totalSizeBytes: uploadedFiles.reduce((acc, f) => acc + (f.sizeBytes || 0), 0),
        archivedBy: 'agy_cli',
      };

      await workerFetch(cfg, '/api/worker/cold-backup/ack', {
        method: 'POST',
        body: ackPayload,
      });
      console.log(`[backup] Successfully archived and acknowledged ${dateKey} -> ${monthFolderUrl}`);
      archivedDates.push(dateKey);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  }

  return { archivedDates };
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv.includes('--help') || argv.includes('-h')) {
    printHelp();
    return;
  }

  const dryRun = argv.includes('--dry-run');
  const doAll = argv.includes('--all');
  const doBackup = doAll || argv.includes('--backup');
  const doCurate = doAll || argv.includes('--curate') || !argv.includes('--backup');

  const cfg = getConfig();

  if (doCurate) {
    await runCuration(cfg, { dryRun });
  }
  if (doBackup) {
    await runColdBackup(cfg, { dryRun });
  }
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);

if (isDirectRun) {
  main().catch((err) => {
    console.error('[agy-headless-worker] Fatal error:', err.message);
    process.exit(1);
  });
}
