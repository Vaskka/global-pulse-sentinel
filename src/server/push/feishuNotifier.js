/**
 * Feishu (Lark) Custom Bot Webhook v2 interactive card builder,
 * HMAC-SHA256 signer, 24KB auto-splitter, and HTTP sender.
 */

import crypto from 'node:crypto';
import { DOMAINS } from '../sources/defaultSources.js';
import { getZonedParts } from '../utils/time.js';

const DOMAIN_ORDER = ['tech_ai', 'geopolitics', 'macro_finance', 'science'];

/**
 * Official Feishu Webhook v2 HMAC-SHA256 signature.
 * Note: Feishu uses `${timestampSec}\n${secret}` as the HMAC key with an empty message.
 * @param {string|number} timestampSec
 * @param {string} secret
 * @returns {string}
 */
export function computeFeishuSignature(timestampSec, secret) {
  const stringToSign = `${timestampSec}\n${secret}`;
  return crypto.createHmac('sha256', stringToSign).update('').digest('base64');
}

function escapeMd(text) {
  return String(text || '')
    .replace(/\r\n/g, '\n')
    .replace(/[[\]]/g, (ch) => (ch === '[' ? '【' : '】'))
    .trim();
}

function truncateChars(text, maxLen) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLen) return clean;
  if (maxLen <= 1) return clean.slice(0, maxLen);
  return `${clean.slice(0, maxLen - 1).trimEnd()}…`;
}

function formatSourceLinksMarkdown(sources = [], maxLinks = 4) {
  if (!Array.isArray(sources) || sources.length === 0) return '';
  const links = [];
  const seen = new Set();
  for (const s of sources) {
    if (!s || !s.url || seen.has(s.url)) continue;
    seen.add(s.url);
    const label = escapeMd(s.sourceName || s.sourceId || '原文');
    links.push(`[${label}](${s.url})`);
    if (links.length >= maxLinks) break;
  }
  return links.join(' · ');
}

function makeCardEnvelope(template, titleText, elements) {
  return {
    config: {
      wide_screen_mode: true,
      enable_forward: true,
    },
    header: {
      template,
      title: {
        tag: 'plain_text',
        content: titleText,
      },
    },
    elements,
  };
}

function jsonByteLength(obj) {
  return Buffer.byteLength(JSON.stringify(obj), 'utf8');
}

function truncateElementToFit(element, template, titleText, maxBytes) {
  const cloned = JSON.parse(JSON.stringify(element));
  if (cloned.tag !== 'markdown' || typeof cloned.content !== 'string') {
    return cloned;
  }

  let content = cloned.content;
  while (
    content.length > 40 &&
    jsonByteLength(makeCardEnvelope(template, titleText, [{ ...cloned, content: `${content}…` }])) >
      maxBytes
  ) {
    content = content.slice(0, Math.floor(content.length * 0.8));
  }
  cloned.content = content.length < element.content.length ? `${content.trimEnd()}…` : content;
  return cloned;
}

/**
 * Build a red interactive breaking-news alert card for high-impact events.
 * @param {object} event
 * @param {{ consoleUrl?: string }} [options]
 * @returns {object}
 */
export function buildBreakingCard(event = {}, { consoleUrl = '' } = {}) {
  const domainMeta = DOMAINS[event.domain] || {
    id: event.domain || 'global',
    label: '全球要闻',
    emoji: '🌐',
    color: 'red',
  };

  const scoreNum = Number(event.importanceScore ?? event.algoScore ?? 8.5);
  const scoreLabel = Number.isFinite(scoreNum) ? scoreNum.toFixed(1) : '8.5';
  const titleText = event.titleZh || event.algoTitle || event.leadTitle || '全球重磅突发事件';
  const summaryText =
    event.summaryZh || event.algoSummary || event.leadSnippet || '详情请查看原始信源报道。';
  const sources = Array.isArray(event.sources)
    ? event.sources
    : event.leadUrl
      ? [{ sourceName: event.sourceName || '原始信源', url: event.leadUrl }]
      : [];

  const tagsLine =
    Array.isArray(event.tags) && event.tags.length > 0
      ? `\n🏷️ ${event.tags.slice(0, 5).map((t) => `#${t}`).join('  ')}`
      : '';

  const elements = [
    {
      tag: 'markdown',
      content: `**${escapeMd(titleText)}**\n\n**领域**：${domainMeta.emoji} ${domainMeta.label}　|　**重要性评分**：**${scoreLabel} / 10**${tagsLine}`,
    },
    {
      tag: 'markdown',
      content: summaryText,
    },
  ];

  if (event.curatedBy === 'algo_fallback') {
    elements.push({
      tag: 'note',
      elements: [
        {
          tag: 'plain_text',
          content:
            '⚡ 当前由本地纯算法双语引擎兜底直推（AGY 深度研判端暂未响应或额度触顶，恢复后将自动补齐深度脉络）。',
        },
      ],
    });
  }

  const mdLinks = formatSourceLinksMarkdown(sources, 5);
  if (mdLinks) {
    elements.push({ tag: 'hr' });
    elements.push({
      tag: 'markdown',
      content: `📰 **多信源原文 (${sources.length})**：${mdLinks}`,
    });
  }

  const actions = [];
  for (const src of sources.slice(0, 3)) {
    if (!src?.url) continue;
    actions.push({
      tag: 'button',
      text: {
        tag: 'plain_text',
        content: truncateChars(`查看 ${src.sourceName || '信源'}`, 24),
      },
      type: actions.length === 0 ? 'primary' : 'default',
      url: src.url,
    });
  }
  if (consoleUrl) {
    actions.push({
      tag: 'button',
      text: { tag: 'plain_text', content: '打开情报控制台' },
      type: 'default',
      url: consoleUrl,
    });
  }
  if (actions.length > 0) {
    elements.push({ tag: 'action', actions });
  }

  const tsParts = getZonedParts(event.publishedAt || event.createdAt || new Date());
  elements.push({
    tag: 'note',
    elements: [
      {
        tag: 'plain_text',
        content: `全球情报哨兵 · 突发快讯 · ${tsParts.dateKey} ${tsParts.hhmm} (UTC+8) · ${sources.length || 1} 家信源佐证`,
      },
    ],
  });

  return makeCardEnvelope(
    'red',
    `🚨 全球重磅突发 · ${domainMeta.emoji} ${domainMeta.label} (${scoreLabel})`,
    elements
  );
}

function resolveDigestSections(digest) {
  const grouped = {
    tech_ai: [],
    geopolitics: [],
    macro_finance: [],
    science: [],
  };

  const explicitSections = digest?.sections || digest?.domains;
  if (explicitSections && typeof explicitSections === 'object') {
    for (const domainId of DOMAIN_ORDER) {
      if (Array.isArray(explicitSections[domainId])) {
        grouped[domainId] = explicitSections[domainId];
      }
    }
    return grouped;
  }

  if (Array.isArray(digest?.events)) {
    for (const evt of digest.events) {
      const dom = grouped[evt?.domain] ? evt.domain : 'tech_ai';
      grouped[dom].push(evt);
    }
  }

  return grouped;
}

/**
 * Build think-tank style morning/evening digest interactive cards,
 * automatically splitting across multiple cards `(1/N)` if JSON exceeds `maxBytes`.
 *
 * @param {object} digest
 * @param {{ consoleUrl?: string, maxBytes?: number }} [options]
 * @returns {Array<object>}
 */
export function buildDigestCards(
  digest = {},
  { consoleUrl = '', maxBytes = 24000 } = {}
) {
  const isMorning =
    digest.slot === 'morning' ||
    String(digest.periodKey || '').toLowerCase().endsWith('morning');
  const template = isMorning ? 'indigo' : 'blue';
  const slotTitle = isMorning ? '☀️ 全球情报早报' : '🌆 全球情报晚报';
  const dateLabel = digest.dateKey || getZonedParts().dateKey;
  const baseHeaderTitle = `${slotTitle} · ${dateLabel}`;

  const sections = resolveDigestSections(digest);
  const atomicElements = [];

  // 1. Executive Overview ("全球核心脉络")
  const overview =
    digest.overviewZh ||
    '本期简报汇总全球科技与 AI、地缘政治、宏观金融及基础科学四大领域高价值动态。';
  atomicElements.push({
    tag: 'markdown',
    content: `**🧭 全球核心脉络**\n${overview}`,
  });

  // 2. Overnight Breaking Review (when present, typically on morning digest)
  const overnight = Array.isArray(digest.overnightBreaking)
    ? digest.overnightBreaking
    : [];
  if (overnight.length > 0) {
    atomicElements.push({ tag: 'hr' });
    atomicElements.push({
      tag: 'markdown',
      content: `**🌙 夜间重磅回顾（静默时段延后汇总 · ${overnight.length} 条）**`,
      _keepWithNext: true,
    });
    for (const evt of overnight) {
      const dom = DOMAINS[evt.domain] || { emoji: '🚨', label: '重磅' };
      const score = Number(evt.importanceScore ?? evt.algoScore ?? 8.5).toFixed(1);
      const title = escapeMd(evt.titleZh || evt.algoTitle || evt.leadTitle || '');
      const summary = evt.summaryZh || evt.algoSummary || evt.leadSnippet || '';
      const links = formatSourceLinksMarkdown(evt.sources, 3);
      atomicElements.push({
        tag: 'markdown',
        content: `• ${dom.emoji} **[${score}] ${title}**\n${summary}${links ? `\n📎 ${links}` : ''}`,
      });
    }
  }

  // 3. Four Domain Sections (all provided events rendered without silent loss)
  for (const domainId of DOMAIN_ORDER) {
    const domMeta = DOMAINS[domainId];
    const items = sections[domainId] || [];
    if (items.length === 0) continue;

    atomicElements.push({ tag: 'hr' });
    atomicElements.push({
      tag: 'markdown',
      content: `**${domMeta.emoji} ${domMeta.label}**`,
      _keepWithNext: true,
    });

    for (let i = 0; i < items.length; i += 1) {
      const evt = items[i];
      const score = Number(evt.importanceScore ?? evt.algoScore ?? 7.0).toFixed(1);
      const title = escapeMd(evt.titleZh || evt.algoTitle || evt.leadTitle || '');
      const summary = evt.summaryZh || evt.algoSummary || evt.leadSnippet || '';
      const links = formatSourceLinksMarkdown(evt.sources, 3);
      const modeTag = evt.curatedBy === 'algo_fallback' ? ' · 算法兜底' : '';

      atomicElements.push({
        tag: 'markdown',
        content: `${i + 1}. **[${score}${modeTag}] ${title}**\n${summary}${links ? `\n🔗 ${links}` : ''}`,
      });
    }
  }

  // 4. Footer Health Note & Optional Console Button
  const stats = digest.stats || {};
  const health = digest.health || {};
  const totalIngested = stats.totalIngested ?? stats.rawItemCount ?? digest.totalIngested ?? 0;
  const curatedMode =
    health.agyStatus && health.agyStatus !== 'healthy'
      ? '纯算法双语兜底模式'
      : digest.curatedBy === 'algo_fallback'
        ? '纯算法双语兜底模式'
        : 'AGY 深度研判模式';

  const footerParts = [
    `📊 本期采集 ${totalIngested} 条原始情报`,
    `模式：${curatedMode}`,
  ];

  const degradedCount = Number(health.degradedSourcesCount || 0);
  const backedOffCount = Number(health.backedOffSourcesCount || 0);
  if (degradedCount > 0 || backedOffCount > 0) {
    footerParts.push(
      `⚠️ 信源告警：${backedOffCount} 个熔断退避 / ${degradedCount} 个异常`
    );
  }

  const backupLagDays = Number(health.coldBackupLagDays || 0);
  if (backupLagDays > 7 || health.coldBackupWarning) {
    footerParts.push(
      `💾 冷备提醒：${health.coldBackupWarning || `已有 ${backupLagDays} 天未归档至 Google Drive`}`
    );
  }

  atomicElements.push({ tag: 'hr' });
  atomicElements.push({
    tag: 'note',
    elements: [
      {
        tag: 'plain_text',
        content: footerParts.join(' ｜ '),
      },
    ],
  });

  if (consoleUrl) {
    atomicElements.push({
      tag: 'action',
      actions: [
        {
          tag: 'button',
          text: { tag: 'plain_text', content: '打开全球情报哨兵控制台' },
          type: 'primary',
          url: consoleUrl,
        },
      ],
    });
  }

  // Strip internal helper keys before serializing
  const stripMeta = (el) => {
    const { _keepWithNext, ...clean } = el;
    return clean;
  };

  const budget = Math.max(1024, Number(maxBytes) || 24000);
  const cleanAll = atomicElements.map(stripMeta);

  // Fast path: fits inside a single card
  const singleCard = makeCardEnvelope(template, baseHeaderTitle, cleanAll);
  if (jsonByteLength(singleCard) <= budget) {
    return [singleCard];
  }

  // Multi-card packing respecting budget (including worst-case " (99/99)" suffix)
  const suffixReserveTitle = `${baseHeaderTitle} (99/99)`;
  const chunks = [];
  let current = [];

  const fits = (candidateElements) =>
    jsonByteLength(makeCardEnvelope(template, suffixReserveTitle, candidateElements)) <=
    budget;

  for (let i = 0; i < atomicElements.length; i += 1) {
    const rawEl = atomicElements[i];
    const cleanEl = stripMeta(rawEl);

    // Avoid starting a new card with a standalone divider
    if (current.length === 0 && cleanEl.tag === 'hr') {
      continue;
    }

    // If a header is marked _keepWithNext, check if header + next element fit together
    if (rawEl._keepWithNext && i + 1 < atomicElements.length && current.length > 0) {
      const nextClean = stripMeta(atomicElements[i + 1]);
      if (!fits([...current, cleanEl, nextClean])) {
        // Drop trailing hr from previous chunk before flushing
        while (current.length > 0 && current[current.length - 1].tag === 'hr') {
          current.pop();
        }
        if (current.length > 0) chunks.push(current);
        current = [];
      }
    }

    if (fits([...current, cleanEl])) {
      current.push(cleanEl);
    } else {
      while (current.length > 0 && current[current.length - 1].tag === 'hr') {
        current.pop();
      }
      if (current.length > 0) {
        chunks.push(current);
        current = [];
      }

      if (cleanEl.tag === 'hr') {
        continue;
      }

      if (fits([cleanEl])) {
        current.push(cleanEl);
      } else {
        current.push(truncateElementToFit(cleanEl, template, suffixReserveTitle, budget));
      }
    }
  }

  while (current.length > 0 && current[current.length - 1].tag === 'hr') {
    current.pop();
  }
  if (current.length > 0) {
    chunks.push(current);
  }

  if (chunks.length === 0) {
    chunks.push([
      {
        tag: 'markdown',
        content: `🧭 **全球核心脉络**\n${truncateChars(overview, 300)}`,
      },
    ]);
  }

  const total = chunks.length;
  return chunks.map((chunkElements, idx) =>
    makeCardEnvelope(
      template,
      total > 1 ? `${baseHeaderTitle} (${idx + 1}/${total})` : baseHeaderTitle,
      chunkElements
    )
  );
}

/**
 * Build an orange AGY quota-exhausted / offline alert card, or a green recovery card
 * when `alertInfo.status === 'healthy'`.
 * @param {{
 *   status?: string,
 *   message?: string,
 *   pendingClustersCount?: number,
 *   resetHint?: string,
 *   model?: string,
 *   recoveredAt?: string
 * }} alertInfo
 * @param {{ consoleUrl?: string }} [options]
 * @returns {object}
 */
export function buildQuotaAlertCard(alertInfo = {}, { consoleUrl = '' } = {}) {
  const isHealthy = alertInfo.status === 'healthy';
  const ts = getZonedParts(alertInfo.recoveredAt || new Date());

  if (isHealthy) {
    const details = [
      'AGY 订阅深度研判端已恢复在线并完成最新批次交付，系统已自动切回 **AGY 深度中文研判模式**。',
    ];
    if (alertInfo.model) details.push(`• **当前模型**：${alertInfo.model}`);
    if (alertInfo.message) details.push(`• **状态说明**：${alertInfo.message}`);

    const elements = [
      { tag: 'markdown', content: details.join('\n') },
    ];
    if (consoleUrl) {
      elements.push({
        tag: 'action',
        actions: [
          {
            tag: 'button',
            text: { tag: 'plain_text', content: '查看运行看板' },
            type: 'primary',
            url: consoleUrl,
          },
        ],
      });
    }
    elements.push({
      tag: 'note',
      elements: [
        {
          tag: 'plain_text',
          content: `全球情报哨兵 · 恢复通知 · ${ts.dateKey} ${ts.hhmm} (UTC+8)`,
        },
      ],
    });

    return makeCardEnvelope('green', '✅ AGY 订阅分析端已恢复正常', elements);
  }

  const pendingCount = Number(alertInfo.pendingClustersCount ?? 0);
  const statusLabel =
    alertInfo.status === 'quota_exhausted'
      ? 'AGY 订阅额度触顶 / 限流'
      : alertInfo.status === 'offline'
        ? 'AGY 分析端心跳超时离线'
        : alertInfo.status || 'AGY 分析端异常';

  const lines = [
    `**告警状态**：${statusLabel}`,
    `**待研判积压簇**：${pendingCount} 个`,
    alertInfo.message ? `**诊断信息**：${alertInfo.message}` : null,
    alertInfo.model ? `**关联模型**：${alertInfo.model}` : null,
    alertInfo.resetHint ? `**预计恢复**：${alertInfo.resetHint}` : null,
    '',
    '🛡️ **自动兜底已启用**：系统已无缝切换至**本地纯算法双语兜底模式**，高分突发事件与早晚报将继续准点推送，100% 原始数据保持无损采集与冷备。待 AGY 额度刷新或分析端恢复后将自动切回深度研判。',
  ].filter((line) => line !== null);

  const elements = [{ tag: 'markdown', content: lines.join('\n') }];
  if (consoleUrl) {
    elements.push({
      tag: 'action',
      actions: [
        {
          tag: 'button',
          text: { tag: 'plain_text', content: '前往运维与配额面板' },
          type: 'primary',
          url: consoleUrl,
        },
      ],
    });
  }
  elements.push({
    tag: 'note',
    elements: [
      {
        tag: 'plain_text',
        content: `全球情报哨兵 · 自动看门狗告警 · ${ts.dateKey} ${ts.hhmm} (UTC+8)`,
      },
    ],
  });

  return makeCardEnvelope('orange', '⚠️ AGY 订阅额度触顶 / 分析端离线告警', elements);
}

/**
 * Build a rich connectivity verification card confirming Webhook & HMAC signing work.
 * @param {{ consoleUrl?: string }} [options]
 * @returns {object}
 */
export function buildTestCard({ consoleUrl = '' } = {}) {
  const ts = getZonedParts(new Date());
  const elements = [
    {
      tag: 'markdown',
      content: [
        '🎉 飞书自定义机器人 Webhook 通道与交互卡片渲染校验通过！',
        '',
        `• **检测时间**：${ts.dateKey} ${ts.hhmm} (Asia/Shanghai)`,
        '• **已启用能力**：高分重磅突发直推（>= 8.5 分）、08:00 / 20:00 智库早晚报、23:30–07:30 夜间静默延后、AGY 额度告警与自动算法兜底',
      ].join('\n'),
    },
  ];

  if (consoleUrl) {
    elements.push({
      tag: 'action',
      actions: [
        {
          tag: 'button',
          text: { tag: 'plain_text', content: '打开全球情报哨兵控制台' },
          type: 'primary',
          url: consoleUrl,
        },
      ],
    });
  }

  elements.push({
    tag: 'note',
    elements: [
      {
        tag: 'plain_text',
        content: '全球情报哨兵 · 连通性测试消息',
      },
    ],
  });

  return makeCardEnvelope('turquoise', '✅ 全球情报哨兵 · 飞书推送连通性测试成功', elements);
}

/**
 * Send an interactive card payload to a Feishu Webhook URL with optional v2 signing.
 * Checks both HTTP status and Feishu JSON `code === 0` (or legacy `StatusCode === 0`).
 *
 * @param {{
 *   webhookUrl: string,
 *   secret?: string,
 *   card: object,
 *   fetchImpl?: typeof fetch,
 *   timeoutMs?: number
 * }} params
 * @returns {Promise<{ ok: boolean, status: number, code: number|null, error: string|null, data: object|null }>}
 */
export async function sendFeishuCard({
  webhookUrl,
  secret = '',
  card,
  fetchImpl = globalThis.fetch,
  timeoutMs = 10000,
} = {}) {
  const targetUrl = String(webhookUrl || '').trim();
  if (!targetUrl) {
    return {
      ok: false,
      status: 0,
      code: null,
      error: 'Missing Feishu webhookUrl',
      data: null,
    };
  }

  const body = {
    msg_type: 'interactive',
    card,
  };

  const trimmedSecret = String(secret || '').trim();
  if (trimmedSecret) {
    const timestamp = String(Math.floor(Date.now() / 1000));
    body.timestamp = timestamp;
    body.sign = computeFeishuSignature(timestamp, trimmedSecret);
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(1000, Number(timeoutMs) || 10000));

  try {
    const response = await fetchImpl(targetUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });

    let data = null;
    try {
      if (typeof response.text === 'function') {
        const rawText = await response.text();
        data = rawText ? JSON.parse(rawText) : null;
      } else if (typeof response.json === 'function') {
        data = await response.json();
      }
    } catch {
      data = null;
    }

    const code =
      data && data.code !== undefined
        ? Number(data.code)
        : data && data.StatusCode !== undefined
          ? Number(data.StatusCode)
          : null;

    if (!response.ok) {
      return {
        ok: false,
        status: response.status,
        code,
        error:
          data?.msg ||
          data?.StatusMessage ||
          `Feishu webhook HTTP ${response.status}`,
        data,
      };
    }

    if (code !== 0) {
      return {
        ok: false,
        status: response.status,
        code,
        error:
          data?.msg ||
          data?.StatusMessage ||
          `Feishu webhook rejected payload (code=${String(code)})`,
        data,
      };
    }

    return {
      ok: true,
      status: response.status,
      code: 0,
      error: null,
      data,
    };
  } catch (err) {
    const isAbort = err && err.name === 'AbortError';
    return {
      ok: false,
      status: 0,
      code: null,
      error: isAbort
        ? `Feishu request timeout after ${timeoutMs}ms`
        : String(err?.message || err || 'Unknown Feishu delivery error'),
      data: null,
    };
  } finally {
    clearTimeout(timer);
  }
}
