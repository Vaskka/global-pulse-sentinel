/**
 * Pure local pre-filtering, deduplication, TF-IDF/entity clustering,
 * ~90% context compression, and deterministic bilingual fallback scoring engine.
 */

import crypto from 'node:crypto';
import { DEFAULT_FILTER_RULES, DOMAINS } from '../sources/defaultSources.js';
import { getZonedParts } from '../utils/time.js';

const DEDUP_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_DEDUP_ENTRIES_PER_MAP = 4000; // ~8000 total hashes across urls + titleHashes
const MAX_SNIPPET_LENGTH = 220;

const TRACKING_PARAMS = new Set([
  'fbclid',
  'gclid',
  'dclid',
  'msclkid',
  'mc_cid',
  'mc_eid',
  'ref',
  'ref_src',
  'oc',
  'cmpid',
]);

const STOPWORDS = new Set([
  'a', 'an', 'the', 'in', 'on', 'at', 'to', 'for', 'of', 'with', 'by', 'from',
  'as', 'is', 'are', 'was', 'were', 'be', 'been', 'being', 'and', 'or', 'but',
  'that', 'this', 'these', 'those', 'it', 'its', 'into', 'over', 'under', 'after',
  'before', 'amid', 'about', 'against', 'between', 'during', 'through', 'will',
  'would', 'could', 'should', 'may', 'might', 'can', 'has', 'have', 'had', 'do',
  'does', 'did', 'not', 'no', 'new', 'news', 'says', 'say', 'said', 'report',
  'reports', 'reported', 'update', 'updates', 'live', 'breaking', 'more', 'most',
  'just', 'now', 'today', 'here', 'what', 'why', 'how', 'who', 'when', 'where',
]);

const CLUSTER_SYNONYMS = new Map([
  ['federal', 'fed'],
  ['basis', 'bps'],
  ['points', 'bps'],
  ['slashes', 'cut'],
  ['slashed', 'cut'],
  ['cuts', 'cut'],
  ['cutting', 'cut'],
  ['hikes', 'hike'],
  ['hiked', 'hike'],
  ['raises', 'hike'],
  ['raised', 'hike'],
  ['launches', 'launch'],
  ['launched', 'launch'],
  ['unveils', 'launch'],
  ['unveiled', 'launch'],
  ['releases', 'launch'],
  ['released', 'launch'],
  ['announces', 'announce'],
  ['announced', 'announce'],
]);

/**
 * Truncate text cleanly so its length is strictly <= maxLen characters.
 * @param {string} text
 * @param {number} maxLen
 * @returns {string}
 */
function truncateText(text, maxLen = MAX_SNIPPET_LENGTH) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLen) return clean;
  if (maxLen <= 1) return clean.slice(0, maxLen);
  return `${clean.slice(0, maxLen - 1).trimEnd()}…`;
}

/**
 * Canonicalize an article URL: lowercase host, strip tracking params,
 * sort remaining query parameters, remove fragment and trailing slash.
 * @param {string} rawUrl
 * @returns {string}
 */
export function canonicalizeUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return '';
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return trimmed.replace(/#.*$/, '').replace(/\/+$/, '');
  }

  parsed.hostname = parsed.hostname.toLowerCase();
  parsed.hash = '';

  const keptParams = [];
  for (const [key, value] of parsed.searchParams.entries()) {
    const lowerKey = key.toLowerCase();
    if (lowerKey.startsWith('utm_') || TRACKING_PARAMS.has(lowerKey)) {
      continue;
    }
    keptParams.push([key, value]);
  }
  keptParams.sort(([aKey, aVal], [bKey, bVal]) => {
    if (aKey !== bKey) return aKey.localeCompare(bKey);
    return aVal.localeCompare(bVal);
  });

  const cleanParams = new URLSearchParams();
  for (const [k, v] of keptParams) {
    cleanParams.append(k, v);
  }

  const cleanPath = parsed.pathname.replace(/\/+$/, '');
  const queryString = cleanParams.toString();
  const hostPart = `${parsed.protocol}//${parsed.host}`;

  return `${hostPart}${cleanPath}${queryString ? `?${queryString}` : ''}`;
}

/**
 * Normalize punctuation, case, and English stopwords from a title and return
 * a deterministic 16-char SHA-256 hex fingerprint.
 * @param {string} title
 * @returns {string}
 */
export function titleFingerprint(title) {
  const raw = String(title || '').normalize('NFKC').toLowerCase();
  const stripped = raw
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  const tokens = stripped
    .split(' ')
    .filter((tok) => tok && !STOPWORDS.has(tok));

  const normalized = tokens.length > 0 ? tokens.join(' ') : stripped;
  return crypto.createHash('sha256').update(normalized).digest('hex').slice(0, 16);
}

/**
 * Compile a filter rule entry (object with `.pattern`, RegExp, or plain string)
 * into a RegExp matcher.
 * @param {string|RegExp|{ pattern?: string, flags?: string, id?: string, label?: string, delta?: number }} entry
 * @param {{ regexByDefault?: boolean }} [options]
 * @returns {{ regex: RegExp, id: string, label: string, delta: number } | null}
 */
function compilePatternEntry(entry, { regexByDefault = true } = {}) {
  if (!entry) return null;

  if (entry instanceof RegExp) {
    return {
      regex: entry,
      id: entry.source.slice(0, 40),
      label: entry.source.slice(0, 40),
      delta: 1.2,
    };
  }

  if (typeof entry === 'string') {
    const trimmed = entry.trim();
    if (!trimmed) return null;
    try {
      // Allow explicit /pattern/flags syntax for custom keywords/blacklist too
      const slashMatch = trimmed.match(/^\/(.+)\/([gimsuy]*)$/);
      if (slashMatch) {
        return {
          regex: new RegExp(slashMatch[1], slashMatch[2] || 'i'),
          id: trimmed,
          label: trimmed,
          delta: 1.2,
        };
      }
      if (regexByDefault) {
        return {
          regex: new RegExp(trimmed, 'i'),
          id: trimmed,
          label: trimmed,
          delta: 1.2,
        };
      }
      const escaped = trimmed.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return {
        regex: new RegExp(escaped, 'i'),
        id: trimmed,
        label: trimmed,
        delta: 1.2,
      };
    } catch {
      const escaped = trimmed.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return {
        regex: new RegExp(escaped, 'i'),
        id: trimmed,
        label: trimmed,
        delta: 1.2,
      };
    }
  }

  if (typeof entry === 'object' && entry.pattern) {
    try {
      return {
        regex: new RegExp(entry.pattern, entry.flags || 'i'),
        id: entry.id || entry.label || String(entry.pattern).slice(0, 40),
        label: entry.label || entry.id || String(entry.pattern).slice(0, 40),
        delta: Number.isFinite(Number(entry.delta)) ? Number(entry.delta) : 1.2,
      };
    } catch {
      return null;
    }
  }

  return null;
}

/**
 * Evaluate blacklist and priority-boost filter rules against a raw item.
 * - `customBlacklist` always rejects (cannot be overridden).
 * - `customKeywords` boosts priority and can override borderline default `blacklistPatterns`.
 * @param {{ title?: string, snippet?: string }} item
 * @param {typeof DEFAULT_FILTER_RULES} [rules=DEFAULT_FILTER_RULES]
 * @returns {{ passed: boolean, reason: string|null, boostSignals: string[], boostDelta: number }}
 */
export function evaluateItemFilters(item, rules = DEFAULT_FILTER_RULES) {
  const effectiveRules = rules || DEFAULT_FILTER_RULES;
  const text = `${item?.title || ''} ${item?.snippet || ''}`.trim();

  // 1. Explicit customBlacklist always wins
  const customBlacklist = Array.isArray(effectiveRules.customBlacklist)
    ? effectiveRules.customBlacklist
    : [];
  for (const entry of customBlacklist) {
    const compiled = compilePatternEntry(entry, { regexByDefault: false });
    if (compiled && compiled.regex.test(text)) {
      return {
        passed: false,
        reason: `custom_blacklist:${compiled.label}`,
        boostSignals: [],
        boostDelta: 0,
      };
    }
  }

  // 2. Check customKeywords first (can override borderline default blacklist)
  const customKeywords = Array.isArray(effectiveRules.customKeywords)
    ? effectiveRules.customKeywords
    : [];
  const boostSignals = [];
  let boostDelta = 0;
  let hasCustomKeywordMatch = false;

  for (const entry of customKeywords) {
    const compiled = compilePatternEntry(entry, { regexByDefault: false });
    if (compiled && compiled.regex.test(text)) {
      hasCustomKeywordMatch = true;
      boostSignals.push(`custom:${compiled.label}`);
      boostDelta += 1.2;
    }
  }

  // 3. Check default blacklistPatterns (overridable by explicit customKeywords)
  const blacklistPatterns = Array.isArray(effectiveRules.blacklistPatterns)
    ? effectiveRules.blacklistPatterns
    : [];
  for (const entry of blacklistPatterns) {
    const compiled = compilePatternEntry(entry, { regexByDefault: true });
    if (compiled && compiled.regex.test(text)) {
      if (!hasCustomKeywordMatch) {
        return {
          passed: false,
          reason: `blacklist:${compiled.id}`,
          boostSignals: [],
          boostDelta: 0,
        };
      }
      break;
    }
  }

  // 4. Check boostPatterns
  const boostPatterns = Array.isArray(effectiveRules.boostPatterns)
    ? effectiveRules.boostPatterns
    : [];
  for (const entry of boostPatterns) {
    const compiled = compilePatternEntry(entry, { regexByDefault: true });
    if (compiled && compiled.regex.test(text)) {
      boostSignals.push(compiled.id);
      boostDelta += compiled.delta;
    }
  }

  const cappedDelta = Math.round(Math.min(2.6, boostDelta) * 100) / 100;

  return {
    passed: true,
    reason: null,
    boostSignals: [...new Set(boostSignals)],
    boostDelta: cappedDelta,
  };
}

/**
 * Light stemmer / normalizer for clustering tokens.
 * @param {string} token
 * @returns {string}
 */
function normalizeClusterToken(token) {
  let t = token.toLowerCase();
  if (CLUSTER_SYNONYMS.has(t)) {
    t = CLUSTER_SYNONYMS.get(t);
  }
  if (/^[a-z]+$/.test(t) && t.length >= 5) {
    if (t.endsWith('ing') && t.length >= 6) {
      t = t.slice(0, -3);
    } else if (t.endsWith('ied') && t.length >= 5) {
      t = `${t.slice(0, -3)}y`;
    } else if (t.endsWith('ed') && t.length >= 5) {
      t = t.slice(0, -2);
    } else if (t.endsWith('es') && t.length >= 5) {
      t = t.slice(0, -2);
    } else if (t.endsWith('s') && !t.endsWith('ss') && t.length >= 4) {
      t = t.slice(0, -1);
    }
  }
  if (CLUSTER_SYNONYMS.has(t)) {
    t = CLUSTER_SYNONYMS.get(t);
  }
  return t;
}

/**
 * Extract clustering tokens and salient entities from an item's title & short snippet.
 * @param {{ title?: string, snippet?: string }} item
 * @returns {{ tokens: Set<string>, entities: Set<string>, tf: Map<string, number> }}
 */
function extractFeatures(item) {
  const title = String(item?.title || '');
  const snippetLead = truncateText(item?.snippet || '', 160);
  const normalizedTitleForEntities = title.replace(
    /(\d+(?:\.\d+)?)\s*(bps|basis\s+points?)/gi,
    '$1bps'
  );
  const combined = `${title} ${title} ${snippetLead}`; // Weight title 2x

  const entities = new Set();
  // Capture uppercase acronyms, capitalized proper nouns, and model/rate tokens (GPT-5, 50bps, M4)
  const entityRegex = /\b(?:[A-Z]{2,}[0-9-]*|[A-Z][a-z]{2,}(?:-[A-Z0-9][a-z0-9]*)?|\d+(?:\.\d+)?(?:bps|%|nm|GW|T|B))\b/g;
  const titleEntities = normalizedTitleForEntities.match(entityRegex) || [];
  for (const ent of titleEntities) {
    const norm = normalizeClusterToken(ent.replace(/-/g, ''));
    if (norm.length >= 2 && !STOPWORDS.has(norm)) {
      entities.add(norm);
    }
  }

  const tf = new Map();
  const tokens = new Set();

  // Split alphanumeric words (merging hyphenated model identifiers like GPT-5 -> gpt5)
  const cleaned = combined
    .normalize('NFKC')
    .replace(/([a-zA-Z])-(\d+)/g, '$1$2')
    .replace(/(\d+(?:\.\d+)?)\s*(bps|basis\s+points?)/gi, '$1bps $1 bps')
    .toLowerCase();

  const latinWords = cleaned.match(/[a-z0-9]{2,}/g) || [];
  for (const w of latinWords) {
    if (STOPWORDS.has(w)) continue;
    const norm = normalizeClusterToken(w);
    if (!norm || STOPWORDS.has(norm) || norm.length < 2) continue;
    tokens.add(norm);
    tf.set(norm, (tf.get(norm) || 0) + 1);
  }

  // Extract CJK bigrams for Chinese / Japanese headlines
  const cjkRuns = cleaned.match(/[\u4e00-\u9fff\u3040-\u30ff]+/g) || [];
  for (const run of cjkRuns) {
    if (run.length === 1) {
      tokens.add(run);
      tf.set(run, (tf.get(run) || 0) + 1);
    } else {
      for (let i = 0; i < run.length - 1; i += 1) {
        const bg = run.slice(i, i + 2);
        tokens.add(bg);
        tf.set(bg, (tf.get(bg) || 0) + 1);
      }
    }
  }

  return { tokens, entities, tf };
}

/**
 * Compute combined TF-IDF cosine + token Jaccard + entity overlap similarity.
 */
function computeFeatureSimilarity(featA, featB, idfMap) {
  if (featA.tokens.size === 0 || featB.tokens.size === 0) return 0;

  let intersectionCount = 0;
  let dot = 0;
  for (const tok of featA.tokens) {
    if (featB.tokens.has(tok)) {
      intersectionCount += 1;
      const idf = idfMap.get(tok) || 1;
      const wA = (featA.tf.get(tok) || 1) * idf;
      const wB = (featB.tf.get(tok) || 1) * idf;
      dot += wA * wB;
    }
  }

  if (intersectionCount === 0) return 0;

  let normA = 0;
  for (const [tok, count] of featA.tf.entries()) {
    const w = count * (idfMap.get(tok) || 1);
    normA += w * w;
  }
  let normB = 0;
  for (const [tok, count] of featB.tf.entries()) {
    const w = count * (idfMap.get(tok) || 1);
    normB += w * w;
  }

  const cosine = normA > 0 && normB > 0 ? dot / (Math.sqrt(normA) * Math.sqrt(normB)) : 0;
  const unionCount = featA.tokens.size + featB.tokens.size - intersectionCount;
  const jaccard = unionCount > 0 ? intersectionCount / unionCount : 0;

  let sharedEntities = 0;
  for (const ent of featA.entities) {
    if (featB.entities.has(ent)) sharedEntities += 1;
  }
  const entityBonus = sharedEntities >= 3 ? 0.16 : sharedEntities === 2 ? 0.1 : 0;

  return 0.6 * cosine + 0.4 * jaccard + entityBonus;
}

/**
 * Prune expired (> 7d) and over-capacity entries from a dedup timestamp map.
 * @param {Record<string, number|string>} rawMap
 * @param {number} nowMs
 * @returns {Record<string, number>}
 */
function pruneDedupMap(rawMap, nowMs) {
  const result = {};
  if (!rawMap || typeof rawMap !== 'object' || Array.isArray(rawMap)) {
    return result;
  }

  const entries = [];
  for (const [key, value] of Object.entries(rawMap)) {
    const ts = typeof value === 'number' ? value : new Date(value).getTime();
    if (!Number.isFinite(ts)) continue;
    if (nowMs - ts <= DEDUP_TTL_MS) {
      entries.push([key, ts]);
    }
  }

  if (entries.length > MAX_DEDUP_ENTRIES_PER_MAP) {
    entries.sort((a, b) => b[1] - a[1]);
    entries.length = MAX_DEDUP_ENTRIES_PER_MAP;
  }

  for (const [k, ts] of entries) {
    result[k] = ts;
  }
  return result;
}

/**
 * Cap a mutated dedup map after inserting new entries.
 * @param {Record<string, number>} map
 * @returns {Record<string, number>}
 */
function capDedupMap(map) {
  const keys = Object.keys(map);
  if (keys.length <= MAX_DEDUP_ENTRIES_PER_MAP) return map;

  const sorted = keys
    .map((k) => [k, map[k]])
    .sort((a, b) => b[1] - a[1])
    .slice(0, MAX_DEDUP_ENTRIES_PER_MAP);

  const next = {};
  for (const [k, ts] of sorted) {
    next[k] = ts;
  }
  return next;
}

/**
 * Compute deterministic algorithmic importance score (1.0 - 10.0) for a cluster.
 */
function computeAlgoScore({ maxAuthority, distinctSourceCount, boostDelta, latestPublishedMs, nowMs }) {
  const clampedAuth = Math.min(1.0, Math.max(0.5, Number(maxAuthority) || 0.75));
  const base = 3.6 + clampedAuth * 2.4; // 0.6 -> 5.04, 0.85 -> 5.64, 1.0 -> 6.0

  // Multi-source corroboration burst bonus
  const burstBonus =
    distinctSourceCount > 1
      ? Math.min(2.6, Math.log2(distinctSourceCount) * 1.15)
      : 0;

  // Recency modifier
  const ageHours = Math.max(0, (nowMs - latestPublishedMs) / (60 * 60 * 1000));
  let recencyDelta = 0;
  if (ageHours <= 2) recencyDelta = 0.4;
  else if (ageHours <= 6) recencyDelta = 0.2;
  else if (ageHours > 48) recencyDelta = -0.8;
  else if (ageHours > 24) recencyDelta = -0.4;

  const rawScore = base + burstBonus + Number(boostDelta || 0) + recencyDelta;
  const clamped = Math.min(10.0, Math.max(1.0, rawScore));
  return Math.round(clamped * 10) / 10;
}

/**
 * Generate a clean bilingual fallback title & summary when AGY curation has not run yet
 * or when operating in pure-algorithm fallback mode.
 */
function buildBilingualAlgoText({ domain, leadTitle, leadSnippet, sources, boostSignals }) {
  const domainMeta = DOMAINS[domain] || { label: '全球要闻', emoji: '🌐' };
  const hasChinese = /[\u4e00-\u9fff]/.test(leadTitle || '');

  const algoTitle = hasChinese
    ? truncateText(leadTitle, 140)
    : `[${domainMeta.label}] ${truncateText(leadTitle, 130)}`;

  const sourceNames = [...new Set(sources.map((s) => s.sourceName).filter(Boolean))]
    .slice(0, 4)
    .join('、');
  const snippetPart = leadSnippet ? truncateText(leadSnippet, 180) : '';
  const signalHint =
    boostSignals.length > 0
      ? `（触发信号：${boostSignals.slice(0, 3).join(' / ')}）`
      : '';

  const parts = [
    `【算法速览 · ${sources.length} 家信源】来源：${sourceNames || '综合信源'}。`,
    snippetPart,
    signalHint,
  ].filter(Boolean);

  const algoSummary = truncateText(parts.join(' '), 280);
  return { algoTitle, algoSummary };
}

/**
 * Full local pre-filter, lossless dedup split, TF-IDF/entity clustering,
 * context compression, and algorithmic scoring pipeline.
 *
 * @param {{
 *   items?: Array<object>,
 *   dedupIndex?: { urls?: Record<string, number>, titleHashes?: Record<string, number> },
 *   rules?: typeof DEFAULT_FILTER_RULES,
 *   now?: Date|string|number,
 *   timeZone?: string
 * }} params
 */
export function processRawItems({
  items = [],
  dedupIndex = {},
  rules = DEFAULT_FILTER_RULES,
  now = new Date(),
  timeZone = 'Asia/Shanghai',
} = {}) {
  const nowDate = now instanceof Date ? now : new Date(now);
  const nowMs = Number.isNaN(nowDate.getTime()) ? Date.now() : nowDate.getTime();
  const nowIso = new Date(nowMs).toISOString();
  const { dateKey: todayDateKey } = getZonedParts(nowDate, timeZone);

  const urlsMap = pruneDedupMap(dedupIndex?.urls, nowMs);
  const titleHashesMap = pruneDedupMap(dedupIndex?.titleHashes, nowMs);

  const newUniqueRawItems = [];
  const passedItems = [];
  let duplicatesSkipped = 0;

  for (const item of items) {
    if (!item || !item.title) continue;

    const canonicalUrl = item.canonicalUrl || canonicalizeUrl(item.url || '');
    const titleHash = titleFingerprint(item.title);

    const isDupUrl = canonicalUrl && Object.prototype.hasOwnProperty.call(urlsMap, canonicalUrl);
    const isDupTitle = titleHash && Object.prototype.hasOwnProperty.call(titleHashesMap, titleHash);

    if (isDupUrl || isDupTitle) {
      duplicatesSkipped += 1;
      continue;
    }

    if (canonicalUrl) urlsMap[canonicalUrl] = nowMs;
    if (titleHash) titleHashesMap[titleHash] = nowMs;

    const itemDateKey = item.publishedAt
      ? getZonedParts(item.publishedAt, timeZone).dateKey
      : todayDateKey;

    const filterResult = evaluateItemFilters(item, rules);

    const annotatedItem = {
      ...item,
      canonicalUrl,
      titleHash,
      dateKey: itemDateKey,
      filterPassed: filterResult.passed,
      filterReason: filterResult.reason,
      boostSignals: filterResult.boostSignals,
      boostDelta: filterResult.boostDelta,
      ingestedAt: nowIso,
    };

    // 100% lossless retention: BOTH passed and filtered-out items are preserved here!
    newUniqueRawItems.push(annotatedItem);

    if (filterResult.passed) {
      passedItems.push(annotatedItem);
    }
  }

  // Sort passed items by authority descending so lead articles anchor each cluster
  const sortedPassed = [...passedItems].sort((a, b) => {
    const authDiff = Number(b.authorityWeight || 0.75) - Number(a.authorityWeight || 0.75);
    if (authDiff !== 0) return authDiff;
    return new Date(b.publishedAt || 0).getTime() - new Date(a.publishedAt || 0).getTime();
  });

  // Build TF-IDF table across passedItems
  const featureList = sortedPassed.map((it) => extractFeatures(it));
  const docFreq = new Map();
  for (const feat of featureList) {
    for (const tok of feat.tokens) {
      docFreq.set(tok, (docFreq.get(tok) || 0) + 1);
    }
  }
  const numDocs = Math.max(1, sortedPassed.length);
  const idfMap = new Map();
  for (const [tok, df] of docFreq.entries()) {
    idfMap.set(tok, Math.log(1 + numDocs / (1 + df)) + 1);
  }

  // Greedy clustering by TF-IDF + Jaccard + entity overlap
  const rawGroups = [];
  for (let i = 0; i < sortedPassed.length; i += 1) {
    const item = sortedPassed[i];
    const feat = featureList[i];

    let bestGroup = null;
    let bestSim = 0;

    for (const group of rawGroups) {
      const sameDomain = group.domain === item.domain;
      const threshold = sameDomain ? 0.28 : 0.42;

      // Compare against lead and up to first 3 members for stable chaining
      let groupMaxSim = 0;
      const checkCount = Math.min(group.features.length, 3);
      for (let j = 0; j < checkCount; j += 1) {
        const sim = computeFeatureSimilarity(feat, group.features[j], idfMap);
        if (sim > groupMaxSim) groupMaxSim = sim;
      }

      if (groupMaxSim >= threshold && groupMaxSim > bestSim) {
        bestSim = groupMaxSim;
        bestGroup = group;
      }
    }

    if (bestGroup) {
      bestGroup.members.push(item);
      bestGroup.features.push(feat);
    } else {
      rawGroups.push({
        domain: item.domain || 'tech_ai',
        members: [item],
        features: [feat],
      });
    }
  }

  // Build compact clusters with <= 220 char snippets and deterministic algo scoring
  const clusters = rawGroups.map((group) => {
    const members = [...group.members].sort((a, b) => {
      const authDiff = Number(b.authorityWeight || 0.75) - Number(a.authorityWeight || 0.75);
      if (authDiff !== 0) return authDiff;
      return new Date(b.publishedAt || 0).getTime() - new Date(a.publishedAt || 0).getTime();
    });

    const lead = members[0];

    // Pick majority-authority domain
    const domainWeights = new Map();
    for (const m of members) {
      const dom = m.domain || 'tech_ai';
      domainWeights.set(dom, (domainWeights.get(dom) || 0) + Number(m.authorityWeight || 0.75));
    }
    let dominantDomain = lead.domain || 'tech_ai';
    let bestDomWeight = -1;
    for (const [dom, w] of domainWeights.entries()) {
      if (w > bestDomWeight) {
        bestDomWeight = w;
        dominantDomain = dom;
      }
    }

    // Deduplicate compact sources by sourceId / canonicalUrl
    const seenSourceKeys = new Set();
    const compactSources = [];
    for (const m of members) {
      const sKey = m.sourceId || m.canonicalUrl || m.url;
      if (seenSourceKeys.has(sKey)) continue;
      seenSourceKeys.add(sKey);
      compactSources.push({
        sourceId: m.sourceId || 'unknown',
        sourceName: m.sourceName || m.sourceId || 'Unknown Source',
        url: m.url || '',
        canonicalUrl: m.canonicalUrl || '',
        title: truncateText(m.title || '', 180),
        snippet: truncateText(m.snippet || '', MAX_SNIPPET_LENGTH),
        publishedAt: m.publishedAt || nowIso,
        authorityWeight: Number(m.authorityWeight || 0.75),
      });
    }

    const distinctSourceIds = new Set(compactSources.map((s) => s.sourceId));
    const maxAuthority = Math.max(
      ...members.map((m) => Number(m.authorityWeight || 0.75))
    );

    const allBoostSignals = [...new Set(members.flatMap((m) => m.boostSignals || []))];
    const maxBoostDelta = Math.max(0, ...members.map((m) => Number(m.boostDelta || 0)));
    const multiSignalBonus = allBoostSignals.length >= 2 ? 0.3 : 0;
    const effectiveBoostDelta = Math.min(2.6, maxBoostDelta + multiSignalBonus);

    const publishedTimes = members
      .map((m) => new Date(m.publishedAt || nowIso).getTime())
      .filter((t) => Number.isFinite(t));
    const latestPublishedMs =
      publishedTimes.length > 0 ? Math.max(...publishedTimes) : nowMs;
    const latestPublishedIso = new Date(latestPublishedMs).toISOString();

    const algoScore = computeAlgoScore({
      maxAuthority,
      distinctSourceCount: distinctSourceIds.size,
      boostDelta: effectiveBoostDelta,
      latestPublishedMs,
      nowMs,
    });

    const leadSnippet = truncateText(lead.snippet || '', MAX_SNIPPET_LENGTH);
    const { algoTitle, algoSummary } = buildBilingualAlgoText({
      domain: dominantDomain,
      leadTitle: lead.title || '',
      leadSnippet,
      sources: compactSources,
      boostSignals: allBoostSignals,
    });

    const idSeed = `${lead.dateKey || todayDateKey}|${dominantDomain}|${members
      .map((m) => m.rawId || m.canonicalUrl || m.titleHash)
      .sort()
      .join(',')}`;
    const clusterId = `clu_${crypto.createHash('sha256').update(idSeed).digest('hex').slice(0, 16)}`;

    return {
      clusterId,
      domain: dominantDomain,
      dateKey: lead.dateKey || todayDateKey,
      status: 'pending',
      leadTitle: lead.title || '',
      leadUrl: lead.url || '',
      leadSnippet,
      publishedAt: latestPublishedIso,
      createdAt: nowIso,
      sourceCount: compactSources.length,
      sources: compactSources,
      boostSignals: allBoostSignals,
      algoScore,
      algoTitle,
      algoSummary,
      fastTrackBreaking: algoScore >= 8.5,
      rawItemIds: members.map((m) => m.rawId).filter(Boolean),
    };
  });

  clusters.sort((a, b) => {
    if (a.fastTrackBreaking !== b.fastTrackBreaking) {
      return a.fastTrackBreaking ? -1 : 1;
    }
    if (b.algoScore !== a.algoScore) {
      return b.algoScore - a.algoScore;
    }
    return new Date(b.publishedAt).getTime() - new Date(a.publishedAt).getTime();
  });

  const updatedDedupIndex = {
    urls: capDedupMap(urlsMap),
    titleHashes: capDedupMap(titleHashesMap),
    updatedAt: nowIso,
  };

  return {
    newUniqueRawItems,
    passedItems,
    clusters,
    updatedDedupIndex,
    stats: {
      received: items.length,
      duplicatesSkipped,
      uniqueNew: newUniqueRawItems.length,
      filterPassed: passedItems.length,
      filterRejected: newUniqueRawItems.length - passedItems.length,
      clustersCreated: clusters.length,
      fastTrackBreakingCount: clusters.filter((c) => c.fastTrackBreaking).length,
    },
  };
}

const MAX_MERGED_SOURCES = 10;
const CURATED_ABSORB_THRESHOLD_SAME_DOMAIN = 0.36;
const CURATED_ABSORB_THRESHOLD_CROSS_DOMAIN = 0.5;
const PENDING_MERGE_THRESHOLD_SAME_DOMAIN = 0.3;
const PENDING_MERGE_THRESHOLD_CROSS_DOMAIN = 0.44;
const ESCALATION_SCORE_DELTA = 1.5;

const DEFAULT_BOOST_DELTA_MAP = new Map(
  (DEFAULT_FILTER_RULES.boostPatterns || []).map((p) => [
    p.id,
    Number.isFinite(Number(p.delta)) ? Number(p.delta) : 1.4,
  ])
);

function normalizeCompactSource(src, fallbackIso) {
  if (!src || typeof src !== 'object') return null;
  const url = String(src.url || '').trim();
  const canonicalUrl = src.canonicalUrl
    ? canonicalizeUrl(src.canonicalUrl)
    : canonicalizeUrl(url);
  if (!url && !canonicalUrl && !src.title) return null;

  return {
    sourceId: src.sourceId || 'unknown',
    sourceName: src.sourceName || src.sourceId || 'Unknown Source',
    url: url || canonicalUrl,
    canonicalUrl,
    title: truncateText(src.title || '', 180),
    snippet: truncateText(src.snippet || '', MAX_SNIPPET_LENGTH),
    publishedAt: src.publishedAt || fallbackIso,
    authorityWeight: Number(src.authorityWeight ?? 0.75),
  };
}

function getSourceIdentityKey(src) {
  const canonical = src?.canonicalUrl || canonicalizeUrl(src?.url || '');
  if (src?.sourceId && src.sourceId !== 'unknown') {
    return `id:${src.sourceId}`;
  }
  if (canonical) {
    return `url:${canonical}`;
  }
  return `name:${String(src?.sourceName || '').toLowerCase()}|${titleFingerprint(src?.title || '')}`;
}

function collectRecordKeysAndViews(record) {
  const urlSet = new Set();
  const titleFpSet = new Set();
  const views = [];

  const addUrl = (u) => {
    const c = canonicalizeUrl(u || '');
    if (c) urlSet.add(c);
  };
  const addTitleFp = (t) => {
    const clean = String(t || '').trim();
    if (!clean) return;
    // Strip leading "[Domain Label] " prefix from algoTitle for consistent fingerprinting
    const stripped = clean.replace(/^\[[^\]]{1,24}\]\s*/, '');
    if (stripped) titleFpSet.add(titleFingerprint(stripped));
  };

  addUrl(record?.leadUrl);
  addUrl(record?.url);

  const primaryTitle = String(
    record?.leadTitle || record?.titleZh || record?.algoTitle || record?.title || ''
  ).trim();
  const primarySnippet = String(
    record?.leadSnippet || record?.summaryZh || record?.algoSummary || record?.snippet || ''
  ).trim();

  if (record?.leadTitle) addTitleFp(record.leadTitle);
  if (record?.titleZh) addTitleFp(record.titleZh);
  if (record?.algoTitle) addTitleFp(record.algoTitle);
  if (record?.title) addTitleFp(record.title);

  if (primaryTitle || primarySnippet) {
    views.push(extractFeatures({ title: primaryTitle, snippet: primarySnippet }));
  }

  // Also add cleaned algoTitle view if distinct from primaryTitle (e.g. curated event has Chinese titleZh + English algoTitle)
  if (record?.algoTitle && record.algoTitle !== primaryTitle) {
    const cleanAlgo = String(record.algoTitle).replace(/^\[[^\]]{1,24}\]\s*/, '');
    views.push(extractFeatures({ title: cleanAlgo, snippet: record?.leadSnippet || '' }));
  }

  const sources = Array.isArray(record?.sources) ? record.sources : [];
  const sourceTitleList = [];
  const sourceSnippetList = [];

  for (let i = 0; i < sources.length; i += 1) {
    const src = sources[i];
    if (!src || typeof src !== 'object') continue;
    addUrl(src.canonicalUrl || src.url);
    if (src.title) {
      addTitleFp(src.title);
      sourceTitleList.push(String(src.title));
    }
    if (src.snippet) {
      sourceSnippetList.push(String(src.snippet));
    }
    // Keep per-source views for top 4 sources so English sources on Chinese-curated events match cleanly
    if (i < 4 && (src.title || src.snippet)) {
      views.push(extractFeatures({ title: src.title || '', snippet: src.snippet || '' }));
    }
  }

  if (sourceTitleList.length > 1) {
    views.push(
      extractFeatures({
        title: sourceTitleList.slice(0, 3).join(' '),
        snippet: sourceSnippetList.slice(0, 2).join(' '),
      })
    );
  }

  const nonEmptyViews = views.filter((v) => v.tokens.size > 0);
  return { urlSet, titleFpSet, views: nonEmptyViews };
}

function hasSetOverlap(setA, setB) {
  if (!setA || !setB || setA.size === 0 || setB.size === 0) return false;
  const [smaller, larger] = setA.size <= setB.size ? [setA, setB] : [setB, setA];
  for (const val of smaller) {
    if (larger.has(val)) return true;
  }
  return false;
}

function computeMaxViewSimilarity(viewsA, viewsB, idfMap) {
  if (!viewsA.length || !viewsB.length) return 0;
  let maxSim = 0;
  for (const featA of viewsA) {
    for (const featB of viewsB) {
      const sim = computeFeatureSimilarity(featA, featB, idfMap);
      if (sim > maxSim) maxSim = sim;
    }
  }
  return maxSim;
}

function estimateBoostDeltaFromSignals(boostSignals = []) {
  if (!Array.isArray(boostSignals) || boostSignals.length === 0) return 0;
  let maxDelta = 0;
  for (const sig of boostSignals) {
    if (typeof sig !== 'string') continue;
    if (sig.startsWith('custom:')) {
      maxDelta = Math.max(maxDelta, 1.2);
    } else if (DEFAULT_BOOST_DELTA_MAP.has(sig)) {
      maxDelta = Math.max(maxDelta, DEFAULT_BOOST_DELTA_MAP.get(sig));
    } else {
      maxDelta = Math.max(maxDelta, 1.4);
    }
  }
  const multiBonus = boostSignals.length >= 2 ? 0.3 : 0;
  return Math.min(2.6, maxDelta + multiBonus);
}

/**
 * Reconcile newly formed single-tick clusters against:
 *   Stage 1: Recent 24h curated events (silently attach new sources at ZERO AGY quota
 *            unless score escalated by >= +1.5).
 *   Stage 2: Active pending / leased clusters across ticks (merge multi-outlet coverage
 *            into the same cluster, preferring `pending` over `leased`).
 *   Stage 3: Remaining genuinely brand-new stories queued as `newPendingClusters`.
 *
 * @param {{
 *   clusters?: Array<object>,
 *   existingPendingClusters?: Array<object>,
 *   recentCuratedEvents?: Array<object>,
 *   now?: Date|string|number
 * }} params
 */
export function reconcileClustersAgainstHistory({
  clusters = [],
  existingPendingClusters = [],
  recentCuratedEvents = [],
  now = new Date(),
} = {}) {
  const nowDate = now instanceof Date ? now : new Date(now);
  const nowMs = Number.isNaN(nowDate.getTime()) ? Date.now() : nowDate.getTime();
  const nowIso = new Date(nowMs).toISOString();

  const validClusters = (Array.isArray(clusters) ? clusters : []).filter(
    (c) => c && typeof c === 'object'
  );
  const validCurated = (Array.isArray(recentCuratedEvents) ? recentCuratedEvents : []).filter(
    (e) => e && typeof e === 'object' && (e.id || e.eventId)
  );
  const validPending = (Array.isArray(existingPendingClusters)
    ? existingPendingClusters
    : []
  ).filter((p) => {
    if (!p || typeof p !== 'object' || !(p.clusterId || p.id)) return false;
    const st = p.status || 'pending';
    return st === 'pending' || st === 'leased';
  });

  if (validClusters.length === 0) {
    return {
      newPendingClusters: [],
      pendingClusterMerges: [],
      eventSourceAttachments: [],
      stats: {
        inputClusters: 0,
        absorbedIntoCuratedCount: 0,
        mergedIntoPendingCount: 0,
        newlyQueuedCount: 0,
      },
    };
  }

  // Extract multi-view features & exact match keys for all records
  const clusterMeta = validClusters.map((cluster) => ({
    cluster,
    ...collectRecordKeysAndViews(cluster),
  }));

  const curatedEntries = validCurated.map((event) => {
    const eventId = event.id || event.eventId;
    const existingSources = (Array.isArray(event.sources) ? event.sources : [])
      .map((s) => normalizeCompactSource(s, event.publishedAt || nowIso))
      .filter(Boolean);
    const knownSourceKeys = new Set(existingSources.map(getSourceIdentityKey));
    const knownUrlSet = new Set(
      existingSources.map((s) => s.canonicalUrl || canonicalizeUrl(s.url || '')).filter(Boolean)
    );
    return {
      eventId,
      event,
      knownSourceKeys,
      knownUrlSet,
      ...collectRecordKeysAndViews(event),
    };
  });

  const pendingEntries = validPending.map((existing) => {
    const clusterId = existing.clusterId || existing.id;
    const status = existing.status || 'pending';
    const workingSources = (Array.isArray(existing.sources) ? existing.sources : [])
      .map((s) => normalizeCompactSource(s, existing.publishedAt || nowIso))
      .filter(Boolean);
    return {
      clusterId,
      status,
      existing,
      workingSources,
      workingBoostSignals: [
        ...new Set(Array.isArray(existing.boostSignals) ? existing.boostSignals : []),
      ],
      workingRawItemIds: [
        ...new Set(Array.isArray(existing.rawItemIds) ? existing.rawItemIds : []),
      ],
      workingPublishedAt: existing.publishedAt || nowIso,
      workingAlgoScore: Number(existing.algoScore || 0),
      addedSourcesTotal: 0,
      mergedFromClusterIds: [],
      dirty: false,
      ...collectRecordKeysAndViews(existing),
    };
  });

  // Build shared IDF table across all feature views
  const allViews = [];
  for (const m of clusterMeta) allViews.push(...m.views);
  for (const e of curatedEntries) allViews.push(...e.views);
  for (const p of pendingEntries) allViews.push(...p.views);

  const docFreq = new Map();
  for (const feat of allViews) {
    for (const tok of feat.tokens) {
      docFreq.set(tok, (docFreq.get(tok) || 0) + 1);
    }
  }
  const totalViews = Math.max(1, allViews.length);
  const idfMap = new Map();
  for (const [tok, df] of docFreq.entries()) {
    idfMap.set(tok, Math.log(1 + totalViews / (1 + df)) + 1);
  }

  const eventSourceAttachments = [];
  const newPendingClusters = [];
  let absorbedIntoCuratedCount = 0;
  let mergedIntoPendingCount = 0;

  for (const itemMeta of clusterMeta) {
    const { cluster, urlSet, titleFpSet, views } = itemMeta;
    const incomingScore = Number(cluster.algoScore || 0);
    const incomingSources = (Array.isArray(cluster.sources) ? cluster.sources : [])
      .map((s) => normalizeCompactSource(s, cluster.publishedAt || nowIso))
      .filter(Boolean);

    // -----------------------------------------------------------------------
    // Stage 1: 24h Curated Event Absorption (ZERO AGY quota)
    // -----------------------------------------------------------------------
    let bestCurated = null;
    let bestCuratedSim = -1;

    for (const entry of curatedEntries) {
      const existingScore = Number(
        entry.event.importanceScore ?? entry.event.algoScore ?? 0
      );
      if (incomingScore >= existingScore + ESCALATION_SCORE_DELTA) {
        continue; // Major escalation should not be silently absorbed
      }

      const exactOverlap =
        hasSetOverlap(urlSet, entry.urlSet) || hasSetOverlap(titleFpSet, entry.titleFpSet);
      const sameDomain =
        Boolean(cluster.domain) && cluster.domain === entry.event.domain;
      const threshold = sameDomain
        ? CURATED_ABSORB_THRESHOLD_SAME_DOMAIN
        : CURATED_ABSORB_THRESHOLD_CROSS_DOMAIN;

      const sim = exactOverlap
        ? 1.0
        : computeMaxViewSimilarity(views, entry.views, idfMap);

      if ((exactOverlap || sim >= threshold) && sim > bestCuratedSim) {
        bestCuratedSim = sim;
        bestCurated = entry;
      }
    }

    if (bestCurated) {
      const addedSources = [];
      for (const src of incomingSources) {
        const sKey = getSourceIdentityKey(src);
        const sUrl = src.canonicalUrl || canonicalizeUrl(src.url || '');
        if (bestCurated.knownSourceKeys.has(sKey) || (sUrl && bestCurated.knownUrlSet.has(sUrl))) {
          continue;
        }
        bestCurated.knownSourceKeys.add(sKey);
        if (sUrl) {
          bestCurated.knownUrlSet.add(sUrl);
          bestCurated.urlSet.add(sUrl);
        }
        if (src.title) {
          bestCurated.titleFpSet.add(titleFingerprint(src.title));
        }
        addedSources.push(src);
      }

      absorbedIntoCuratedCount += 1;
      eventSourceAttachments.push({
        eventId: bestCurated.eventId,
        addedSources,
        clusterId: cluster.clusterId || cluster.id || null,
      });
      continue;
    }

    // -----------------------------------------------------------------------
    // Stage 2: Cross-Tick Pending Cluster Merge (prefer `pending` over `leased`)
    // -----------------------------------------------------------------------
    const findBestPendingMatch = (targetStatus) => {
      let best = null;
      let bestSim = -1;
      for (const entry of pendingEntries) {
        if (entry.status !== targetStatus) continue;
        const exactOverlap =
          hasSetOverlap(urlSet, entry.urlSet) || hasSetOverlap(titleFpSet, entry.titleFpSet);
        const sameDomain =
          Boolean(cluster.domain) && cluster.domain === entry.existing.domain;
        const threshold = sameDomain
          ? PENDING_MERGE_THRESHOLD_SAME_DOMAIN
          : PENDING_MERGE_THRESHOLD_CROSS_DOMAIN;

        const sim = exactOverlap
          ? 1.0
          : computeMaxViewSimilarity(views, entry.views, idfMap);

        if ((exactOverlap || sim >= threshold) && sim > bestSim) {
          bestSim = sim;
          best = entry;
        }
      }
      return best;
    };

    const matchedPending =
      findBestPendingMatch('pending') || findBestPendingMatch('leased');

    if (matchedPending) {
      const existingSourceKeys = new Set(
        matchedPending.workingSources.map(getSourceIdentityKey)
      );
      const existingSourceUrls = new Set(
        matchedPending.workingSources
          .map((s) => s.canonicalUrl || canonicalizeUrl(s.url || ''))
          .filter(Boolean)
      );

      let addedCount = 0;
      for (const src of incomingSources) {
        const sKey = getSourceIdentityKey(src);
        const sUrl = src.canonicalUrl || canonicalizeUrl(src.url || '');
        if (existingSourceKeys.has(sKey) || (sUrl && existingSourceUrls.has(sUrl))) {
          continue;
        }
        existingSourceKeys.add(sKey);
        if (sUrl) {
          existingSourceUrls.add(sUrl);
          matchedPending.urlSet.add(sUrl);
        }
        if (src.title) {
          matchedPending.titleFpSet.add(titleFingerprint(src.title));
        }
        matchedPending.workingSources.push(src);
        addedCount += 1;
      }

      // Sort merged sources by authority descending, then publishedAt descending, cap at 10
      matchedPending.workingSources.sort((a, b) => {
        const authDiff = Number(b.authorityWeight || 0.75) - Number(a.authorityWeight || 0.75);
        if (authDiff !== 0) return authDiff;
        return new Date(b.publishedAt || 0).getTime() - new Date(a.publishedAt || 0).getTime();
      });
      if (matchedPending.workingSources.length > MAX_MERGED_SOURCES) {
        matchedPending.workingSources.length = MAX_MERGED_SOURCES;
      }

      for (const sig of Array.isArray(cluster.boostSignals) ? cluster.boostSignals : []) {
        if (sig && !matchedPending.workingBoostSignals.includes(sig)) {
          matchedPending.workingBoostSignals.push(sig);
        }
      }
      for (const rid of Array.isArray(cluster.rawItemIds) ? cluster.rawItemIds : []) {
        if (rid && !matchedPending.workingRawItemIds.includes(rid)) {
          matchedPending.workingRawItemIds.push(rid);
        }
      }

      const existingPubMs = new Date(matchedPending.workingPublishedAt || 0).getTime();
      const incomingPubMs = new Date(cluster.publishedAt || 0).getTime();
      const latestPublishedMs = Math.max(
        Number.isFinite(existingPubMs) ? existingPubMs : 0,
        Number.isFinite(incomingPubMs) ? incomingPubMs : 0
      );
      matchedPending.workingPublishedAt =
        latestPublishedMs > 0 ? new Date(latestPublishedMs).toISOString() : nowIso;

      // Also track incoming views for chained multi-cluster ticks
      for (const v of views) {
        if (matchedPending.views.length < 8) {
          matchedPending.views.push(v);
        }
      }

      matchedPending.workingAlgoScore = Math.max(
        matchedPending.workingAlgoScore,
        incomingScore
      );
      matchedPending.addedSourcesTotal += addedCount;
      if (cluster.clusterId || cluster.id) {
        matchedPending.mergedFromClusterIds.push(cluster.clusterId || cluster.id);
      }
      matchedPending.dirty = true;
      mergedIntoPendingCount += 1;
      continue;
    }

    // -----------------------------------------------------------------------
    // Stage 3: Genuinely brand-new story -> queue as new pending cluster
    // -----------------------------------------------------------------------
    newPendingClusters.push(cluster);
  }

  // Finalize pendingClusterMerges with recomputed algoScore & bilingual fallback text
  const pendingClusterMerges = [];
  for (const entry of pendingEntries) {
    if (!entry.dirty) continue;

    const mergedSources = entry.workingSources;
    const distinctSourceIds = new Set(mergedSources.map(getSourceIdentityKey));
    const maxAuthority =
      mergedSources.length > 0
        ? Math.max(...mergedSources.map((s) => Number(s.authorityWeight || 0.75)))
        : 0.75;
    const boostDelta = estimateBoostDeltaFromSignals(entry.workingBoostSignals);
    const latestPublishedMs = new Date(entry.workingPublishedAt || nowIso).getTime();

    const recomputedScore = computeAlgoScore({
      maxAuthority,
      distinctSourceCount: Math.max(1, distinctSourceIds.size),
      boostDelta,
      latestPublishedMs: Number.isFinite(latestPublishedMs) ? latestPublishedMs : nowMs,
      nowMs,
    });
    const algoScore = Math.round(Math.max(recomputedScore, entry.workingAlgoScore) * 10) / 10;

    const leadSource = mergedSources[0];
    const domain = entry.existing.domain || 'tech_ai';
    const leadTitle = entry.existing.leadTitle || leadSource?.title || '';
    const leadSnippet = truncateText(
      entry.existing.leadSnippet || leadSource?.snippet || '',
      MAX_SNIPPET_LENGTH
    );
    const { algoTitle, algoSummary } = buildBilingualAlgoText({
      domain,
      leadTitle,
      leadSnippet,
      sources: mergedSources,
      boostSignals: entry.workingBoostSignals,
    });

    pendingClusterMerges.push({
      clusterId: entry.clusterId,
      targetStatus: entry.status,
      mergedSources,
      addedSourcesCount: entry.addedSourcesTotal,
      boostSignals: entry.workingBoostSignals,
      rawItemIds: entry.workingRawItemIds,
      algoScore,
      algoTitle,
      algoSummary,
      fastTrackBreaking: algoScore >= 8.5,
      publishedAt: entry.workingPublishedAt,
      sourceCount: mergedSources.length,
      mergedFromClusterIds: entry.mergedFromClusterIds,
    });
  }

  return {
    newPendingClusters,
    pendingClusterMerges,
    eventSourceAttachments,
    stats: {
      inputClusters: validClusters.length,
      absorbedIntoCuratedCount,
      mergedIntoPendingCount,
      newlyQueuedCount: newPendingClusters.length,
    },
  };
}
