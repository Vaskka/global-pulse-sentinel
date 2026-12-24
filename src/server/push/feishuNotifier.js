/**
 * Feishu (Lark) Open Platform official SDK (@larksuiteoapi/node-sdk) + legacy Webhook v2
 * interactive card builder, HMAC-SHA256 signer, 24KB auto-splitter, chat discovery, and sender.
 */

import crypto from 'node:crypto';
import * as lark from '@larksuiteoapi/node-sdk';
import { DOMAINS } from '../sources/defaultSources.js';
import { getZonedParts } from '../utils/time.js';

const DOMAIN_ORDER = ['tech_ai', 'geopolitics', 'macro_finance', 'science'];
const VALID_RECEIVE_ID_TYPES = new Set([
  'chat_id',
  'open_id',
  'user_id',
  'union_id',
  'email',
]);
const MAX_CACHED_CLIENTS = 20;

/** @type {Map<string, lark.Client>} */
const feishuClientCache = new Map();

/**
 * Resolve receive_id_type for Feishu OpenAPI messaging.
 * Honors explicit valid type; otherwise auto-detects from ID prefix / email format.
 * @param {string} receiveId
 * @param {string} [explicitType]
 * @returns {'chat_id'|'open_id'|'user_id'|'union_id'|'email'}
 */
export function inferReceiveIdType(receiveId, explicitType) {
  const explicit =
    typeof explicitType === 'string' ? explicitType.trim().toLowerCase() : '';
  if (VALID_RECEIVE_ID_TYPES.has(explicit)) {
    return /** @type {'chat_id'|'open_id'|'user_id'|'union_id'|'email'} */ (explicit);
  }

  const id = String(receiveId || '').trim();
  if (id.startsWith('oc_')) return 'chat_id';
  if (id.startsWith('ou_')) return 'open_id';
  if (id.startsWith('on_')) return 'union_id';
  if (id.includes('@')) return 'email';
  return 'chat_id';
}

function normalizeFeishuDeliveryFields(input = {}) {
  if (!input || typeof input !== 'object') {
    return {
      mode: '',
      domain: 'feishu',
      appId: '',
      appSecret: '',
      receiveId: '',
      receiveIdType: 'chat_id',
      webhookUrl: '',
      secret: '',
    };
  }

  const rawMode = String(input.mode ?? input.feishuMode ?? '').trim().toLowerCase();
  const mode = rawMode === 'webhook' || rawMode === 'sdk' ? rawMode : '';
  const rawDomain = String(input.domain ?? input.feishuDomain ?? 'feishu')
    .trim()
    .toLowerCase();
  const domain = rawDomain === 'lark' ? 'lark' : 'feishu';
  const appId = String(input.appId ?? input.feishuAppId ?? '').trim();
  const appSecret = String(input.appSecret ?? input.feishuAppSecret ?? '').trim();
  const receiveId = String(input.receiveId ?? input.feishuReceiveId ?? '').trim();
  const receiveIdType = inferReceiveIdType(
    receiveId,
    input.receiveIdType ?? input.feishuReceiveIdType
  );
  const webhookUrl = String(input.webhookUrl ?? input.feishuWebhookUrl ?? '').trim();
  const secret = String(input.secret ?? input.feishuSigningSecret ?? '').trim();

  return {
    mode,
    domain,
    appId,
    appSecret,
    receiveId,
    receiveIdType,
    webhookUrl,
    secret,
  };
}

/**
 * Determine whether Feishu delivery credentials are completely configured
 * (accepts either flat delivery config or `server_secrets` shape).
 * @param {object} configOrSecrets
 * @returns {boolean}
 */
export function isFeishuConfigured(configOrSecrets) {
  if (!configOrSecrets || typeof configOrSecrets !== 'object') return false;
  const cfg = normalizeFeishuDeliveryFields(configOrSecrets);
  const hasSdk = Boolean(cfg.appId && cfg.appSecret && cfg.receiveId);
  const hasWebhook = Boolean(cfg.webhookUrl);

  if (cfg.mode === 'webhook') return hasWebhook;
  if (cfg.mode === 'sdk') return hasSdk;
  // Unset mode: SDK takes precedence, gracefully falling back to legacy webhook
  return hasSdk || hasWebhook;
}

/**
 * Create (or retrieve cached) official Feishu Open Platform SDK client so
 * `tenant_access_token` is automatically cached & refreshed across invocations.
 * @param {{ appId: string, appSecret: string, domain?: 'feishu'|'lark' }} params
 * @returns {lark.Client}
 */
export function createFeishuClient({ appId, appSecret, domain = 'feishu' } = {}) {
  const cleanAppId = String(appId || '').trim();
  const cleanAppSecret = String(appSecret || '').trim();
  if (!cleanAppId || !cleanAppSecret) {
    throw new Error('缺少飞书 App ID 或 App Secret，无法初始化官方 SDK 客户端');
  }

  const normalizedDomain =
    String(domain || 'feishu').trim().toLowerCase() === 'lark' ? 'lark' : 'feishu';
  const cacheKey = crypto
    .createHash('sha256')
    .update(`${normalizedDomain}|${cleanAppId}|${cleanAppSecret}`)
    .digest('hex');

  const cached = feishuClientCache.get(cacheKey);
  if (cached) {
    return cached;
  }

  const client = new lark.Client({
    appId: cleanAppId,
    appSecret: cleanAppSecret,
    appType: lark.AppType.SelfBuild,
    domain: normalizedDomain === 'lark' ? lark.Domain.Lark : lark.Domain.Feishu,
    loggerLevel: lark.LoggerLevel.warn,
  });

  if (feishuClientCache.size >= MAX_CACHED_CLIENTS) {
    const oldestKey = feishuClientCache.keys().next().value;
    if (oldestKey !== undefined) {
      feishuClientCache.delete(oldestKey);
    }
  }
  feishuClientCache.set(cacheKey, client);
  return client;
}

function extractOpenApiErrorPayload(errOrRes) {
  if (!errOrRes) {
    return { code: null, msg: '', status: 0, data: null };
  }

  // Some @larksuiteoapi/node-sdk error handlers reject with [axiosErr, responseData]
  if (Array.isArray(errOrRes)) {
    const first = errOrRes[0];
    const second = errOrRes[1];
    const respData = second || first?.response?.data || null;
    const rawCode = respData?.code ?? first?.code;
    const code = rawCode !== undefined && rawCode !== null && !Number.isNaN(Number(rawCode))
      ? Number(rawCode)
      : null;
    return {
      code,
      msg: String(respData?.msg || first?.message || ''),
      status: Number(first?.response?.status || 0),
      data: respData,
    };
  }

  if (errOrRes instanceof Error || errOrRes?.response) {
    const respData = errOrRes?.response?.data || null;
    const rawCode = respData?.code ?? (typeof errOrRes?.code === 'number' ? errOrRes.code : null);
    const code = rawCode !== undefined && rawCode !== null && !Number.isNaN(Number(rawCode))
      ? Number(rawCode)
      : null;
    return {
      code,
      msg: String(respData?.msg || errOrRes?.message || ''),
      status: Number(errOrRes?.response?.status || 0),
      data: respData,
    };
  }

  const rawCode = errOrRes.code;
  const code = rawCode !== undefined && rawCode !== null && !Number.isNaN(Number(rawCode))
    ? Number(rawCode)
    : null;
  return {
    code,
    msg: String(errOrRes.msg || ''),
    status: 200,
    data: errOrRes.data ?? errOrRes,
  };
}

function formatFeishuOpenApiError(code, msg, context = 'send') {
  const cleanMsg = String(msg || '').trim();
  const numCode = code !== null && code !== undefined ? Number(code) : null;

  switch (numCode) {
    case 99991672:
      return context === 'chats'
        ? `权限不足（code 99991672）：请在飞书开放平台「权限管理」开通 im:chat:readonly（获取群组信息）权限并发布应用新版本。${cleanMsg ? `原始信息：${cleanMsg}` : ''}`
        : `权限不足（code 99991672）：请在飞书开放平台「权限管理」开通 im:message:send_as_bot（以应用的身份发消息）权限并发布应用新版本。${cleanMsg ? `原始信息：${cleanMsg}` : ''}`;
    case 10003:
    case 10014:
    case 99991663:
    case 99991664:
      return `应用凭证无效（code ${numCode}）：请检查 App ID、App Secret 是否填写正确，并确认所选平台（飞书中国版 / Lark 国际版）匹配。${cleanMsg ? `原始信息：${cleanMsg}` : ''}`;
    case 230002:
      return `机器人未在目标群内（code 230002）：请先将自建应用机器人添加到该飞书群聊，或点击「一键获取机器人所在群聊」重新选择目标群。${cleanMsg ? `原始信息：${cleanMsg}` : ''}`;
    case 230001:
      return `接收目标 ID 无效（code 230001）：请确认接收目标 ID（chat_id / open_id / email / user_id / union_id）与所选类型匹配。${cleanMsg ? `原始信息：${cleanMsg}` : ''}`;
    case 230006:
      return `应用未启用机器人能力（code 230006）：请在飞书开放平台应用「添加应用能力」中开启「机器人」并重新发布版本。${cleanMsg ? `原始信息：${cleanMsg}` : ''}`;
    case 230013:
      return `机器人无权向该用户发送私聊消息（code 230013）：请确认目标用户在应用的「可用范围」内并已发布最新版本。${cleanMsg ? `原始信息：${cleanMsg}` : ''}`;
    case 230025:
      return `交互卡片内容超过飞书大小限制（code 230025）：请缩短卡片内容长度。${cleanMsg ? `原始信息：${cleanMsg}` : ''}`;
    case 99991400:
    case 99991401:
      return `飞书开放平台触发接口限流（code ${numCode}）：请稍后重试。${cleanMsg ? `原始信息：${cleanMsg}` : ''}`;
    default:
      if (numCode !== null) {
        return `飞书开放平台调用失败（code ${numCode}）：${cleanMsg || '请检查应用凭证、权限配置与接收目标'}`;
      }
      return cleanMsg || '飞书开放平台请求失败，请检查网络连通性与应用凭证';
  }
}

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

/**
 * Check whether text contains at least one Chinese (CJK Unified Ideograph) character.
 * @param {string} text
 * @returns {boolean}
 */
export function hasChineseText(text) {
  return /[\u4e00-\u9fff]/.test(String(text || ''));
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

function truncateMultiline(text, maxLen) {
  const clean = String(text || '')
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .filter(Boolean)
    .join('\n');
  if (clean.length <= maxLen) return clean;
  if (maxLen <= 1) return clean.slice(0, maxLen);
  return `${clean.slice(0, maxLen - 1).trimEnd()}…`;
}

function formatCompactInlineLinks(sources = []) {
  if (!Array.isArray(sources) || sources.length === 0) return '';
  const valid = [];
  const seen = new Set();
  for (const s of sources) {
    if (!s || !s.url || seen.has(s.url)) continue;
    seen.add(s.url);
    valid.push(s);
  }
  if (valid.length === 0) return '';
  if (valid.length === 1) {
    return `[原文](${valid[0].url})`;
  }
  const secondLabel = valid.length > 2 ? `+${valid.length - 1}源` : '来源2';
  return `[原文](${valid[0].url}) [${secondLabel}](${valid[1].url})`;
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
 * Build a compact, half-screen red interactive breaking-news alert card for high-impact events.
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
  const isFallback = event.curatedBy === 'algo_fallback';
  const titleText = event.titleZh || event.algoTitle || event.leadTitle || '全球重磅突发事件';
  const summaryText =
    event.summaryZh || event.algoSummary || event.leadSnippet || '详情请查看原始信源报道。';
  const sources = Array.isArray(event.sources)
    ? event.sources
    : event.leadUrl
      ? [{ sourceName: event.sourceName || '原始信源', url: event.leadUrl }]
      : [];

  const shortTags = Array.isArray(event.tags)
    ? event.tags
        .map((t) => truncateChars(String(t || '').replace(/^#/, ''), 12))
        .filter(Boolean)
        .slice(0, 3)
    : [];
  const tagsSuffix = shortTags.length > 0 ? ` ｜ ${shortTags.map((t) => `#${t}`).join(' ')}` : '';

  const compactTitle = truncateChars(escapeMd(titleText), 44);
  const compactSummary = truncateChars(summaryText, isFallback ? 120 : 90);
  const metaLine = `${domainMeta.emoji} ${domainMeta.label} ｜ 评分 **${scoreLabel}**/10${tagsSuffix}`;

  const elements = [
    {
      tag: 'markdown',
      content: `**${compactTitle}**\n${metaLine}\n\n${compactSummary}`,
    },
  ];

  if (isFallback) {
    elements.push({
      tag: 'note',
      elements: [
        {
          tag: 'plain_text',
          content: '⚡ 特大突发（≥9.0）暂由算法抢先速报，待 AGY 精炼后将同步中文详情至控制台。',
        },
      ],
    });
  }

  const actions = [];
  const primarySource = sources.find((s) => s && s.url);
  if (primarySource?.url) {
    actions.push({
      tag: 'button',
      text: { tag: 'plain_text', content: '查看原文' },
      type: 'primary',
      url: primarySource.url,
    });
  }
  if (consoleUrl) {
    actions.push({
      tag: 'button',
      text: { tag: 'plain_text', content: '打开控制台' },
      type: actions.length === 0 ? 'primary' : 'default',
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
        content: `全球情报哨兵 · ${tsParts.hhmm} (UTC+8) · ${sources.length || 1} 源佐证`,
      },
    ],
  });

  return makeCardEnvelope(
    'red',
    `🚨 重磅突发 · ${domainMeta.emoji} ${domainMeta.label} (${scoreLabel})`,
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
 * Build ultra-condensed single-screen morning/evening digest interactive cards,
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
  const stats = digest.stats || {};
  const health = digest.health || {};
  const totalIngested = stats.totalIngested ?? stats.rawItemCount ?? digest.totalIngested ?? 0;

  const overnight = Array.isArray(digest.overnightBreaking)
    ? digest.overnightBreaking
    : [];
  const totalEvents = DOMAIN_ORDER.reduce(
    (sum, domainId) => sum + (sections[domainId]?.length || 0),
    0
  );
  const totalAvailable =
    Number(stats.totalAvailableEvents ?? stats.totalEvents ?? totalEvents ?? 0) || 0;

  const atomicElements = [];

  // 1. Top concise executive overview ("核心脉络")
  const hasAnyRenderedItems = totalEvents > 0 || overnight.length > 0;
  const overview = hasAnyRenderedItems
    ? truncateMultiline(
        digest.overviewZh || '本期精选全球科技与 AI、地缘政治、宏观金融及基础科学核心动态。',
        180
      )
    : truncateMultiline(
        digest.overviewZh ||
          `本期监测窗口共采集 ${totalIngested} 条全球原始动态，暂未生成中文精炼条目。为避免未翻译英文原稿刷屏，飞书端仅展示中文精选简报，点击下方按钮可在控制台查看完整动态。`,
        220
      );

  atomicElements.push({
    tag: 'markdown',
    content: `**🧭 核心脉络**\n${overview}`,
  });

  // 2. Compact Overnight Breaking Review (up to 3 items)
  if (overnight.length > 0) {
    atomicElements.push({ tag: 'hr' });
    atomicElements.push({
      tag: 'markdown',
      content: `**🌙 夜间重磅回顾（${overnight.length} 条）**`,
      _keepWithNext: true,
    });
    for (const evt of overnight.slice(0, 3)) {
      const score = Number(evt.importanceScore ?? evt.algoScore ?? 8.5).toFixed(1);
      const title = truncateChars(
        escapeMd(evt.titleZh || evt.algoTitle || evt.leadTitle || ''),
        30
      );
      const summary = truncateChars(
        evt.summaryZh || evt.algoSummary || evt.leadSnippet || '',
        52
      );
      const inlineLinks = formatCompactInlineLinks(evt.sources);
      atomicElements.push({
        tag: 'markdown',
        content: `• **[${score}]** ${title}\n${summary}${inlineLinks ? `　${inlineLinks}` : ''}`,
      });
    }
  }

  // 3. Four Domain Sections (ultra-compact 2-line items with inline links, zero silent drops)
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

    for (const evt of items) {
      const score = Number(evt.importanceScore ?? evt.algoScore ?? 7.0).toFixed(1);
      const title = truncateChars(
        escapeMd(evt.titleZh || evt.algoTitle || evt.leadTitle || ''),
        30
      );
      const summary = truncateChars(
        evt.summaryZh || evt.algoSummary || evt.leadSnippet || '',
        56
      );
      const compactLinks = formatCompactInlineLinks(evt.sources);

      atomicElements.push({
        tag: 'markdown',
        content: `• **[${score}]** ${title}\n${summary}${compactLinks ? `　${compactLinks}` : ''}`,
      });
    }
  }

  // 4. Compact Footer Health Note & Single Primary Console Button
  const curatedMode =
    !hasAnyRenderedItems
      ? '等待 AGY 中文精炼'
      : health.agyStatus && health.agyStatus !== 'healthy'
        ? '算法兜底'
        : digest.curatedBy === 'algo_fallback'
          ? '算法兜底'
          : 'AGY 中文精选';

  const footerParts = [
    totalEvents > 0
      ? `📊 采集 ${totalIngested} 条 · 精选 ${totalEvents} 条`
      : `📊 采集 ${totalIngested} 条`,
    curatedMode,
  ];

  const degradedCount = Number(health.degradedSourcesCount || 0);
  const backedOffCount = Number(health.backedOffSourcesCount || 0);
  if (degradedCount > 0 || backedOffCount > 0) {
    footerParts.push(`⚠️ 信源 ${backedOffCount} 熔断/${degradedCount} 异常`);
  }

  const backupLagDays = Number(health.coldBackupLagDays || 0);
  if (backupLagDays > 7 || health.coldBackupWarning) {
    footerParts.push(
      `💾 冷备提醒：${health.coldBackupWarning || `${backupLagDays} 天未归档`}`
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
    const buttonLabel =
      totalAvailable > 0
        ? `查看全部 ${totalAvailable} 条完整情报 →`
        : '打开情报控制台';
    atomicElements.push({
      tag: 'action',
      actions: [
        {
          tag: 'button',
          text: { tag: 'plain_text', content: buttonLabel },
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
        content: `**🧭 核心脉络**\n${truncateMultiline(overview, 180)}`,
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
 * Build a rich connectivity verification card confirming Feishu delivery works.
 * @param {{ consoleUrl?: string, mode?: 'sdk'|'webhook'|string }} [options]
 * @returns {object}
 */
export function buildTestCard({ consoleUrl = '', mode = '' } = {}) {
  const ts = getZonedParts(new Date());
  const channelLabel =
    mode === 'webhook'
      ? '飞书自定义机器人 Webhook 通道'
      : mode === 'sdk'
        ? '飞书开放平台官方应用机器人（SDK）通道'
        : '飞书机器人消息通道';

  const elements = [
    {
      tag: 'markdown',
      content: [
        `🎉 ${channelLabel}与交互卡片渲染校验通过！`,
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
 * Discover Feishu groups the self-built bot has joined via official SDK `im.v1.chat.list`.
 *
 * @param {{
 *   appId?: string,
 *   appSecret?: string,
 *   domain?: 'feishu'|'lark',
 *   pageSize?: number,
 *   clientImpl?: object
 * }} [options]
 * @returns {Promise<{
 *   ok: boolean,
 *   chats: Array<{ chatId: string, name: string, description: string, avatar: string, chatMode: string }>,
 *   code: number|null,
 *   msg: string,
 *   error: string|null
 * }>}
 */
export async function listFeishuChats({
  appId = '',
  appSecret = '',
  domain = 'feishu',
  pageSize = 50,
  clientImpl,
} = {}) {
  let client = clientImpl;
  if (!client) {
    const cleanAppId = String(appId || '').trim();
    const cleanAppSecret = String(appSecret || '').trim();
    if (!cleanAppId || !cleanAppSecret) {
      return {
        ok: false,
        chats: [],
        code: null,
        msg: '',
        error: '缺少飞书 App ID 或 App Secret，请先填写并保存应用凭证。',
      };
    }
    try {
      client = createFeishuClient({
        appId: cleanAppId,
        appSecret: cleanAppSecret,
        domain,
      });
    } catch (err) {
      return {
        ok: false,
        chats: [],
        code: null,
        msg: '',
        error: String(err?.message || err || '初始化飞书 SDK 客户端失败'),
      };
    }
  }

  const listChatsFn =
    typeof client?.im?.v1?.chat?.list === 'function'
      ? (req) => client.im.v1.chat.list(req)
      : typeof client?.im?.chat?.list === 'function'
        ? (req) => client.im.chat.list(req)
        : null;

  if (!listChatsFn) {
    return {
      ok: false,
      chats: [],
      code: null,
      msg: '',
      error: '飞书 SDK 客户端缺少 im.v1.chat.list / im.chat.list 方法',
    };
  }

  const size = Math.min(100, Math.max(1, Number(pageSize) || 50));

  try {
    const res = await listChatsFn({
      params: { page_size: size },
    });

    const parsed = extractOpenApiErrorPayload(res);
    if (parsed.code !== 0) {
      return {
        ok: false,
        chats: [],
        code: parsed.code,
        msg: parsed.msg,
        error: formatFeishuOpenApiError(parsed.code, parsed.msg, 'chats'),
      };
    }

    const rawItems = Array.isArray(res?.data?.items) ? res.data.items : [];
    const chats = rawItems
      .filter((item) => item && typeof item === 'object')
      .map((item) => ({
        chatId: String(item.chat_id || item.chatId || ''),
        name: String(item.name || '未命名群聊'),
        description: String(item.description || ''),
        avatar: String(item.avatar || ''),
        chatMode: String(item.chat_mode || item.chatMode || 'group'),
      }))
      .filter((c) => Boolean(c.chatId));

    return {
      ok: true,
      chats,
      code: 0,
      msg: parsed.msg || 'ok',
      error: null,
    };
  } catch (err) {
    const parsed = extractOpenApiErrorPayload(err);
    return {
      ok: false,
      chats: [],
      code: parsed.code,
      msg: parsed.msg,
      error: formatFeishuOpenApiError(parsed.code, parsed.msg, 'chats'),
    };
  }
}

async function sendViaFeishuSdk({
  appId,
  appSecret,
  domain,
  receiveId,
  receiveIdType,
  uuid,
  card,
  clientImpl,
}) {
  const cleanReceiveId = String(receiveId || '').trim();
  if (!cleanReceiveId) {
    return {
      ok: false,
      mode: 'sdk',
      messageId: null,
      status: 0,
      code: null,
      msg: '',
      error: '缺少飞书接收目标 ID（receiveId），请选择机器人所在群聊或填写 open_id / email。',
      data: null,
    };
  }

  let client = clientImpl;
  if (!client) {
    const cleanAppId = String(appId || '').trim();
    const cleanAppSecret = String(appSecret || '').trim();
    if (!cleanAppId || !cleanAppSecret) {
      return {
        ok: false,
        mode: 'sdk',
        messageId: null,
        status: 0,
        code: null,
        msg: '',
        error: '缺少飞书 App ID 或 App Secret，请先在设置向导中配置自建应用凭证。',
        data: null,
      };
    }
    try {
      client = createFeishuClient({
        appId: cleanAppId,
        appSecret: cleanAppSecret,
        domain,
      });
    } catch (err) {
      return {
        ok: false,
        mode: 'sdk',
        messageId: null,
        status: 0,
        code: null,
        msg: '',
        error: String(err?.message || err || '初始化飞书 SDK 客户端失败'),
        data: null,
      };
    }
  }

  const createMessageFn =
    typeof client?.im?.v1?.message?.create === 'function'
      ? (req) => client.im.v1.message.create(req)
      : typeof client?.im?.message?.create === 'function'
        ? (req) => client.im.message.create(req)
        : null;

  if (!createMessageFn) {
    return {
      ok: false,
      mode: 'sdk',
      messageId: null,
      status: 0,
      code: null,
      msg: '',
      error: '飞书 SDK 客户端缺少 im.v1.message.create / im.message.create 方法',
      data: null,
    };
  }

  const resolvedType = inferReceiveIdType(cleanReceiveId, receiveIdType);
  const payloadData = {
    receive_id: cleanReceiveId,
    msg_type: 'interactive',
    content: typeof card === 'string' ? card : JSON.stringify(card),
  };
  if (uuid && String(uuid).trim()) {
    payloadData.uuid = String(uuid).trim().slice(0, 50);
  }

  try {
    const res = await createMessageFn({
      params: { receive_id_type: resolvedType },
      data: payloadData,
    });

    const parsed = extractOpenApiErrorPayload(res);
    if (parsed.code !== 0) {
      return {
        ok: false,
        mode: 'sdk',
        messageId: null,
        status: parsed.status || 200,
        code: parsed.code,
        msg: parsed.msg,
        error: formatFeishuOpenApiError(parsed.code, parsed.msg, 'send'),
        data: parsed.data,
      };
    }

    return {
      ok: true,
      mode: 'sdk',
      messageId: res?.data?.message_id || null,
      status: 200,
      code: 0,
      msg: parsed.msg || 'ok',
      error: null,
      data: res?.data ?? res,
    };
  } catch (err) {
    const parsed = extractOpenApiErrorPayload(err);
    return {
      ok: false,
      mode: 'sdk',
      messageId: null,
      status: parsed.status || 0,
      code: parsed.code,
      msg: parsed.msg,
      error: formatFeishuOpenApiError(parsed.code, parsed.msg, 'send'),
      data: parsed.data,
    };
  }
}

async function sendViaFeishuWebhook({
  webhookUrl,
  secret = '',
  card,
  fetchImpl = globalThis.fetch,
  timeoutMs = 10000,
}) {
  const targetUrl = String(webhookUrl || '').trim();
  if (!targetUrl) {
    return {
      ok: false,
      mode: 'webhook',
      messageId: null,
      status: 0,
      code: null,
      msg: '',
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
  const timer = setTimeout(
    () => controller.abort(),
    Math.max(1000, Number(timeoutMs) || 10000)
  );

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
    const msg = String(data?.msg || data?.StatusMessage || '');

    if (!response.ok) {
      return {
        ok: false,
        mode: 'webhook',
        messageId: null,
        status: response.status,
        code,
        msg,
        error: msg || `Feishu webhook HTTP ${response.status}`,
        data,
      };
    }

    if (code !== 0) {
      return {
        ok: false,
        mode: 'webhook',
        messageId: null,
        status: response.status,
        code,
        msg,
        error: msg || `Feishu webhook rejected payload (code=${String(code)})`,
        data,
      };
    }

    return {
      ok: true,
      mode: 'webhook',
      messageId: null,
      status: response.status,
      code: 0,
      msg: msg || 'success',
      error: null,
      data,
    };
  } catch (err) {
    const isAbort = err && err.name === 'AbortError';
    return {
      ok: false,
      mode: 'webhook',
      messageId: null,
      status: 0,
      code: null,
      msg: '',
      error: isAbort
        ? `Feishu request timeout after ${timeoutMs}ms`
        : String(err?.message || err || 'Unknown Feishu delivery error'),
      data: null,
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Send an interactive card via Official Feishu Open Platform SDK (primary)
 * or legacy Custom Bot Webhook v2 (optional secondary mode).
 *
 * @param {object} options
 * @returns {Promise<{
 *   ok: boolean,
 *   mode: 'sdk'|'webhook',
 *   messageId: string|null,
 *   status: number,
 *   code: number|null,
 *   msg: string,
 *   error: string|null,
 *   data: object|null
 * }>}
 */
export async function sendFeishuCard(options = {}) {
  const cfg = normalizeFeishuDeliveryFields(options);
  const { card, uuid, clientImpl, fetchImpl = globalThis.fetch, timeoutMs = 10000 } = options;

  const useWebhook =
    cfg.mode === 'webhook' ||
    (cfg.mode !== 'sdk' &&
      !clientImpl &&
      !(cfg.appId && cfg.appSecret && cfg.receiveId) &&
      Boolean(cfg.webhookUrl));

  if (useWebhook) {
    return sendViaFeishuWebhook({
      webhookUrl: cfg.webhookUrl,
      secret: cfg.secret,
      card,
      fetchImpl,
      timeoutMs,
    });
  }

  return sendViaFeishuSdk({
    appId: cfg.appId,
    appSecret: cfg.appSecret,
    domain: cfg.domain,
    receiveId: cfg.receiveId,
    receiveIdType: options.receiveIdType ?? options.feishuReceiveIdType,
    uuid,
    card,
    clientImpl,
  });
}
