/**
 * Multi-format feed ingestion engine (RSS 2.0, Atom, RDF, Google News RSS,
 * Hacker News API, GDELT 2.0 JSON, ArXiv Atom XML) with conditional HTTP caching,
 * bounded concurrency pool, and exponential failure backoff.
 */

import crypto from 'node:crypto';
import { XMLParser } from 'fast-xml-parser';
import { canonicalizeUrl } from './prefilterAndCluster.js';

const USER_AGENT =
  'GlobalPulseSentinel/1.0 (+https://github.com/global-pulse-sentinel; Automated News Aggregator)';

const HN_TOP_LIMIT = 25;
const HN_MIN_SCORE = 100;
const MAX_ITEMS_PER_FEED = 40;
const DEFAULT_MAX_AGE_HOURS = 72;

const xmlParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  textNodeName: '#text',
  cdataPropName: '__cdata',
  trimValues: true,
  parseTagValue: false,
  parseAttributeValue: false,
  processEntities: true,
  htmlEntities: true,
});

/**
 * Decode common HTML entities and strip all HTML/XML tags cleanly.
 * @param {string} input
 * @returns {string}
 */
export function stripHtml(input) {
  if (input === null || input === undefined) return '';
  let text = String(input);

  // Remove script/style contents completely
  text = text.replace(/<script[\s\S]*?<\/script>/gi, ' ');
  text = text.replace(/<style[\s\S]*?<\/style>/gi, ' ');
  // Strip tags
  text = text.replace(/<[^>]+>/g, ' ');

  // Decode named and numeric HTML entities
  const entityMap = {
    '&amp;': '&',
    '&lt;': '<',
    '&gt;': '>',
    '&quot;': '"',
    '&#39;': "'",
    '&apos;': "'",
    '&nbsp;': ' ',
    '&mdash;': '—',
    '&ndash;': '–',
    '&hellip;': '…',
    '&rsquo;': '’',
    '&lsquo;': '‘',
    '&rdquo;': '”',
    '&ldquo;': '“',
  };

  text = text.replace(
    /&(amp|lt|gt|quot|#39|apos|nbsp|mdash|ndash|hellip|rsquo|lsquo|rdquo|ldquo);/gi,
    (match) => entityMap[match.toLowerCase()] ?? match
  );

  text = text.replace(/&#(\d+);/g, (_, dec) => {
    const code = Number(dec);
    return Number.isFinite(code) && code > 0 && code <= 0x10ffff
      ? String.fromCodePoint(code)
      : '';
  });

  text = text.replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
    const code = Number.parseInt(hex, 16);
    return Number.isFinite(code) && code > 0 && code <= 0x10ffff
      ? String.fromCodePoint(code)
      : '';
  });

  return text.replace(/\s+/g, ' ').trim();
}

function toArray(value) {
  if (value === undefined || value === null) return [];
  return Array.isArray(value) ? value : [value];
}

function extractXmlText(value) {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string' || typeof value === 'number') {
    return String(value);
  }
  if (Array.isArray(value)) {
    return extractXmlText(value[0]);
  }
  if (typeof value === 'object') {
    if (typeof value.__cdata === 'string') return value.__cdata;
    if (typeof value['#text'] === 'string' || typeof value['#text'] === 'number') {
      return String(value['#text']);
    }
    if (typeof value.div === 'string') return value.div;
  }
  return '';
}

function extractAtomLink(linkField) {
  if (!linkField) return '';
  if (typeof linkField === 'string') return linkField.trim();

  const links = toArray(linkField);
  // Prefer rel="alternate" or links without rel
  const preferred =
    links.find(
      (l) =>
        l &&
        typeof l === 'object' &&
        l['@_href'] &&
        (!l['@_rel'] || l['@_rel'] === 'alternate')
    ) ||
    links.find((l) => l && typeof l === 'object' && l['@_href']) ||
    links.find((l) => typeof l === 'string');

  if (!preferred) return '';
  if (typeof preferred === 'string') return preferred.trim();
  return String(preferred['@_href'] || '').trim();
}

/**
 * Parse timestamps including standard RFC 2822 / ISO 8601, epoch seconds,
 * and GDELT compact format (`YYYYMMDDTHHMMSSZ`).
 * @param {unknown} rawDate
 * @param {string} fallbackIso
 * @returns {string}
 */
function parsePublishedAt(rawDate, fallbackIso) {
  if (rawDate === undefined || rawDate === null || rawDate === '') {
    return fallbackIso;
  }

  if (typeof rawDate === 'number' && Number.isFinite(rawDate)) {
    // Distinguish Unix seconds vs milliseconds
    const ms = rawDate < 1e12 ? rawDate * 1000 : rawDate;
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? fallbackIso : d.toISOString();
  }

  const str = String(rawDate).trim();
  if (!str) return fallbackIso;

  // Handle GDELT compact timestamp: 20261224T031500Z
  const compactMatch = str.match(
    /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z?$/i
  );
  if (compactMatch) {
    const [, y, m, d, hh, mm, ss] = compactMatch;
    const iso = `${y}-${m}-${d}T${hh}:${mm}:${ss}Z`;
    const parsed = new Date(iso);
    return Number.isNaN(parsed.getTime()) ? fallbackIso : parsed.toISOString();
  }

  const parsed = new Date(str);
  return Number.isNaN(parsed.getTime()) ? fallbackIso : parsed.toISOString();
}

function makeRawId(sourceId, canonicalUrl, url, title) {
  const seed = `${sourceId || 'src'}|${canonicalUrl || url || ''}|${title || ''}`;
  return crypto.createHash('sha256').update(seed).digest('hex').slice(0, 24);
}

function buildNormalizedItem(raw, source, fetchedAtIso) {
  const title = stripHtml(raw.title || '');
  const url = String(raw.url || '').trim();
  if (!title || !url) return null;

  const canonicalUrl = canonicalizeUrl(url);
  const snippet = stripHtml(raw.snippet || '');
  const publishedAt = parsePublishedAt(raw.publishedAt, fetchedAtIso);
  const sourceId = source?.id || 'unknown';

  return {
    rawId: makeRawId(sourceId, canonicalUrl, url, title),
    sourceId,
    sourceName: source?.name || sourceId,
    domain: source?.domain || 'tech_ai',
    language: source?.language || 'en',
    title,
    url,
    canonicalUrl,
    snippet,
    publishedAt,
    fetchedAt: fetchedAtIso,
    authorityWeight: Number(source?.authorityWeight ?? 0.8),
    extra: raw.extra || {},
  };
}

function capAndSortFeedItems(items, maxItems = MAX_ITEMS_PER_FEED) {
  if (!Array.isArray(items) || items.length === 0) return [];
  const indexed = items.map((item, idx) => {
    const parsedMs = item?.publishedAt ? Date.parse(item.publishedAt) : Number.NaN;
    return {
      item,
      idx,
      pubMs: Number.isFinite(parsedMs) ? parsedMs : -Infinity,
    };
  });
  indexed.sort((a, b) => {
    if (b.pubMs !== a.pubMs) return b.pubMs - a.pubMs;
    return a.idx - b.idx;
  });
  const limit = Number(maxItems);
  const sliced = Number.isFinite(limit) && limit > 0 ? indexed.slice(0, limit) : indexed;
  return sliced.map((entry) => entry.item);
}

function filterItemsByMaxAge(items, nowDate, maxAgeHours = DEFAULT_MAX_AGE_HOURS) {
  if (!Array.isArray(items) || items.length === 0) return [];
  const hours = Number(maxAgeHours);
  if (!Number.isFinite(hours) || hours <= 0) return items;

  const nowMs =
    nowDate instanceof Date && !Number.isNaN(nowDate.getTime())
      ? nowDate.getTime()
      : Date.now();
  const cutoffMs = nowMs - hours * 3600_000;

  return items.filter((item) => {
    if (!item || !item.publishedAt) return true;
    const pubMs = Date.parse(item.publishedAt);
    if (!Number.isFinite(pubMs)) return true;
    return pubMs >= cutoffMs;
  });
}

/**
 * Parse RSS 2.0, Atom, RDF, Google News RSS, Hacker News JSON, GDELT 2.0 JSON,
 * or ArXiv Atom XML into normalized raw intelligence items (newest 40 per feed).
 *
 * @param {string|object|Array} content
 * @param {object} source
 * @param {Date|string|number} [now=new Date()]
 * @param {{ maxItems?: number }} [options]
 * @returns {Array<object>}
 */
export function parseFeedContent(
  content,
  source = {},
  now = new Date(),
  { maxItems = MAX_ITEMS_PER_FEED } = {}
) {
  const nowDate = now instanceof Date ? now : new Date(now);
  const fetchedAtIso = Number.isNaN(nowDate.getTime())
    ? new Date().toISOString()
    : nowDate.toISOString();

  if (content === undefined || content === null || content === '') {
    return [];
  }

  const type = String(source?.type || 'rss').toLowerCase();

  // 1. Hacker News JSON
  if (type === 'hackernews') {
    let data = content;
    if (typeof content === 'string') {
      try {
        data = JSON.parse(content);
      } catch {
        return [];
      }
    }
    const stories = Array.isArray(data) ? data : toArray(data?.items || data?.stories);
    const items = [];
    for (const story of stories) {
      if (!story || typeof story !== 'object') continue;
      if (story.deleted || story.dead) continue;
      if (story.type && story.type !== 'story') continue;
      const url =
        story.url ||
        (story.id ? `https://news.ycombinator.com/item?id=${story.id}` : '');
      const textSnippet = story.text
        ? stripHtml(story.text)
        : `Hacker News score: ${story.score ?? 0}, comments: ${story.descendants ?? 0}`;
      const normalized = buildNormalizedItem(
        {
          title: story.title,
          url,
          snippet: textSnippet,
          publishedAt: story.time,
          extra: {
            hnId: story.id ?? null,
            score: Number(story.score ?? 0),
            comments: Number(story.descendants ?? 0),
            by: story.by || null,
          },
        },
        source,
        fetchedAtIso
      );
      if (normalized) items.push(normalized);
    }
    return capAndSortFeedItems(items, maxItems);
  }

  // 2. GDELT 2.0 Doc API JSON
  if (type === 'gdelt') {
    let data = content;
    if (typeof content === 'string') {
      try {
        data = JSON.parse(content);
      } catch {
        return [];
      }
    }
    const articles = Array.isArray(data)
      ? data
      : toArray(data?.articles);
    const items = [];
    for (const art of articles) {
      if (!art || typeof art !== 'object') continue;
      const metaParts = [art.domain, art.sourcecountry, art.language]
        .filter(Boolean)
        .join(' · ');
      const snippet = art.snippet || art.description || (metaParts ? `GDELT Global Monitor (${metaParts})` : '');
      const normalized = buildNormalizedItem(
        {
          title: art.title,
          url: art.url,
          snippet,
          publishedAt: art.seendate || art.publishedAt,
          extra: {
            gdeltDomain: art.domain || null,
            sourceCountry: art.sourcecountry || null,
            tone: art.tone ?? null,
          },
        },
        source,
        fetchedAtIso
      );
      if (normalized) items.push(normalized);
    }
    return capAndSortFeedItems(items, maxItems);
  }

  // 3. XML feeds: ArXiv Atom, RSS 2.0, Atom, RDF (RSS 1.0), Google News RSS
  const xmlString = typeof content === 'string' ? content : String(content);
  let parsed;
  try {
    parsed = xmlParser.parse(xmlString);
  } catch {
    return [];
  }

  if (!parsed || typeof parsed !== 'object') {
    return [];
  }

  // 3a. Atom & ArXiv Atom (<feed><entry>)
  if (parsed.feed && parsed.feed.entry !== undefined) {
    const entries = toArray(parsed.feed.entry);
    const items = [];
    for (const entry of entries) {
      if (!entry || typeof entry !== 'object') continue;
      const title = extractXmlText(entry.title);
      const linkUrl =
        extractAtomLink(entry.link) ||
        extractXmlText(entry.id);
      const snippet =
        extractXmlText(entry.summary) ||
        extractXmlText(entry.content) ||
        extractXmlText(entry.subtitle);
      const pubDate =
        extractXmlText(entry.published) ||
        extractXmlText(entry.updated) ||
        extractXmlText(entry['dc:date']);

      const extra = {};
      if (type === 'arxiv') {
        const authors = toArray(entry.author)
          .map((a) => extractXmlText(a?.name || a))
          .filter(Boolean);
        const categories = toArray(entry.category)
          .map((c) => (typeof c === 'object' ? c['@_term'] : String(c)))
          .filter(Boolean);
        extra.arxivId = extractXmlText(entry.id);
        extra.authors = authors.slice(0, 6);
        extra.categories = categories;
      }

      const normalized = buildNormalizedItem(
        { title, url: linkUrl, snippet, publishedAt: pubDate, extra },
        source,
        fetchedAtIso
      );
      if (normalized) items.push(normalized);
    }
    return capAndSortFeedItems(items, maxItems);
  }

  // 3b. RSS 2.0 (<rss><channel><item>) or RDF (<rdf:RDF><item>)
  const rssItems = parsed.rss?.channel?.item
    ? toArray(parsed.rss.channel.item)
    : parsed['rdf:RDF']?.item
      ? toArray(parsed['rdf:RDF'].item)
      : parsed.channel?.item
        ? toArray(parsed.channel.item)
        : [];

  const items = [];
  for (const entry of rssItems) {
    if (!entry || typeof entry !== 'object') continue;
    const title = extractXmlText(entry.title);

    let url = extractXmlText(entry.link) || extractAtomLink(entry.link);
    if (!url) {
      const guid = extractXmlText(entry.guid);
      if (/^https?:\/\//i.test(guid)) {
        url = guid;
      }
    }
    if (!url && entry['@_rdf:about']) {
      url = String(entry['@_rdf:about']).trim();
    }

    const snippet =
      extractXmlText(entry.description) ||
      extractXmlText(entry['content:encoded']) ||
      extractXmlText(entry.summary) ||
      extractXmlText(entry['media:description']);

    const pubDate =
      extractXmlText(entry.pubDate) ||
      extractXmlText(entry['dc:date']) ||
      extractXmlText(entry.published) ||
      extractXmlText(entry.updated) ||
      extractXmlText(entry.date);

    const extra = {};
    if (entry.source) {
      const publisher = extractXmlText(entry.source);
      if (publisher) extra.publisher = publisher;
    }

    const normalized = buildNormalizedItem(
      { title, url, snippet, publishedAt: pubDate, extra },
      source,
      fetchedAtIso
    );
    if (normalized) items.push(normalized);
  }

  return capAndSortFeedItems(items, maxItems);
}

function getHeader(headers, name) {
  if (!headers) return null;
  if (typeof headers.get === 'function') {
    return headers.get(name) || null;
  }
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) return v || null;
  }
  return null;
}

async function readBodyText(response) {
  if (typeof response.text === 'function') {
    return response.text();
  }
  if (typeof response.json === 'function') {
    return JSON.stringify(await response.json());
  }
  return '';
}

async function readBodyJson(response) {
  if (typeof response.text === 'function') {
    const raw = await response.text();
    return JSON.parse(raw);
  }
  if (typeof response.json === 'function') {
    return response.json();
  }
  throw new Error('Response body is unreadable');
}

/**
 * Fetch a single source with conditional headers (ETag / If-Modified-Since),
 * AbortController timeout, HTTP 304 support, Hacker News two-step fetching,
 * and ancient-archive max-age filtering.
 *
 * @param {object} source
 * @param {{
 *   fetchImpl?: typeof fetch,
 *   timeoutMs?: number,
 *   now?: Date,
 *   maxAgeHours?: number
 * }} [options]
 */
export async function fetchSource(
  source,
  {
    fetchImpl = globalThis.fetch,
    timeoutMs = 10000,
    now = new Date(),
    maxAgeHours = DEFAULT_MAX_AGE_HOURS,
  } = {}
) {
  if (!source || !source.url) {
    return {
      ok: false,
      notModified: false,
      status: 0,
      items: [],
      etag: source?.etag || null,
      lastModified: source?.lastModified || null,
      error: 'Missing source URL',
    };
  }

  const nowDate = now instanceof Date ? now : new Date(now);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(500, Number(timeoutMs) || 10000));

  const headers = {
    'User-Agent': USER_AGENT,
    Accept:
      'application/rss+xml, application/atom+xml, application/xml, application/json, text/xml, */*',
  };
  if (source.etag) headers['If-None-Match'] = source.etag;
  if (source.lastModified) headers['If-Modified-Since'] = source.lastModified;

  try {
    const response = await fetchImpl(source.url, {
      method: 'GET',
      headers,
      signal: controller.signal,
    });

    const respEtag = getHeader(response.headers, 'etag') || source.etag || null;
    const respLastModified =
      getHeader(response.headers, 'last-modified') || source.lastModified || null;

    if (response.status === 304) {
      return {
        ok: true,
        notModified: true,
        status: 304,
        items: [],
        etag: respEtag,
        lastModified: respLastModified,
        error: null,
      };
    }

    if (!response.ok) {
      return {
        ok: false,
        notModified: false,
        status: response.status,
        items: [],
        etag: source.etag || null,
        lastModified: source.lastModified || null,
        error: `HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ''}`,
      };
    }

    // Two-step Hacker News topstories fetch (capped at top 25 stories with score >= 100)
    if (String(source.type || '').toLowerCase() === 'hackernews') {
      let storyIds;
      try {
        storyIds = await readBodyJson(response);
      } catch {
        return {
          ok: false,
          notModified: false,
          status: response.status,
          items: [],
          etag: source.etag || null,
          lastModified: source.lastModified || null,
          error: 'Invalid JSON from Hacker News topstories',
        };
      }

      if (!Array.isArray(storyIds)) {
        const parsedItems = filterItemsByMaxAge(
          parseFeedContent(storyIds, source, nowDate),
          nowDate,
          maxAgeHours
        );
        return {
          ok: true,
          notModified: false,
          status: response.status,
          items: parsedItems,
          etag: respEtag,
          lastModified: respLastModified,
          error: null,
        };
      }

      // If array already contains story objects (e.g. simplified fixture), parse directly
      if (storyIds.length > 0 && typeof storyIds[0] === 'object') {
        const filtered = storyIds
          .filter((s) => Number(s?.score ?? 0) >= HN_MIN_SCORE)
          .slice(0, HN_TOP_LIMIT);
        const parsedItems = filterItemsByMaxAge(
          parseFeedContent(filtered, source, nowDate),
          nowDate,
          maxAgeHours
        );
        return {
          ok: true,
          notModified: false,
          status: response.status,
          items: parsedItems,
          etag: respEtag,
          lastModified: respLastModified,
          error: null,
        };
      }

      const itemBaseUrl = source.url.replace(/\/topstories\.json(?:\?.*)?$/i, '/item');
      const topIds = storyIds.slice(0, HN_TOP_LIMIT);

      const settled = await Promise.allSettled(
        topIds.map(async (id) => {
          const itemRes = await fetchImpl(`${itemBaseUrl}/${id}.json`, {
            method: 'GET',
            headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
            signal: controller.signal,
          });
          if (!itemRes.ok) return null;
          return readBodyJson(itemRes);
        })
      );

      const stories = [];
      for (const entry of settled) {
        if (entry.status !== 'fulfilled' || !entry.value) continue;
        const story = entry.value;
        if (story.deleted || story.dead) continue;
        if (story.type && story.type !== 'story') continue;
        if (Number(story.score ?? 0) < HN_MIN_SCORE) continue;
        stories.push(story);
        if (stories.length >= HN_TOP_LIMIT) break;
      }

      const parsedItems = filterItemsByMaxAge(
        parseFeedContent(stories, source, nowDate),
        nowDate,
        maxAgeHours
      );

      return {
        ok: true,
        notModified: false,
        status: response.status,
        items: parsedItems,
        etag: respEtag,
        lastModified: respLastModified,
        error: null,
      };
    }

    const bodyText = await readBodyText(response);
    const items = filterItemsByMaxAge(
      parseFeedContent(bodyText, source, nowDate),
      nowDate,
      maxAgeHours
    );

    return {
      ok: true,
      notModified: false,
      status: response.status,
      items,
      etag: respEtag,
      lastModified: respLastModified,
      error: null,
    };
  } catch (err) {
    const isAbort = err && err.name === 'AbortError';
    return {
      ok: false,
      notModified: false,
      status: 0,
      items: [],
      etag: source.etag || null,
      lastModified: source.lastModified || null,
      error: isAbort
        ? `Request timeout after ${timeoutMs}ms`
        : String(err?.message || err || 'Unknown fetch error'),
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Compute exponential backoff minutes when consecutiveFailures >= 4:
 * 4 -> 15m, 5 -> 60m, 6+ -> 240m.
 * @param {number} consecutiveFailures
 * @returns {number}
 */
function computeBackoffMinutes(consecutiveFailures) {
  if (consecutiveFailures < 4) return 0;
  if (consecutiveFailures === 4) return 15;
  if (consecutiveFailures === 5) return 60;
  return 240;
}

/**
 * Fetch all enabled due sources using a bounded concurrency pool and compute
 * updated source health metrics (ETag, Last-Modified, failure count, backoffUntil).
 *
 * @param {Array<object>} sources
 * @param {{
 *   now?: Date|string|number,
 *   concurrency?: number,
 *   fetchImpl?: typeof fetch,
 *   timeoutMs?: number,
 *   force?: boolean,
 *   maxAgeHours?: number
 * }} [options]
 * @returns {Promise<{ items: Array<object>, sourceUpdates: Array<object>, stats: object }>}
 */
export async function fetchDueSources(
  sources = [],
  {
    now = new Date(),
    concurrency = 8,
    fetchImpl = globalThis.fetch,
    timeoutMs = 10000,
    force = false,
    maxAgeHours = DEFAULT_MAX_AGE_HOURS,
  } = {}
) {
  const startedMs = Date.now();
  const nowDate = now instanceof Date ? now : new Date(now);
  const nowMs = Number.isNaN(nowDate.getTime()) ? Date.now() : nowDate.getTime();
  const nowIso = new Date(nowMs).toISOString();

  let enabledSources = 0;
  let skippedNotDue = 0;
  let skippedBackoff = 0;
  const dueList = [];

  for (const source of sources) {
    if (!source || source.enabled === false) continue;
    enabledSources += 1;

    if (!force) {
      if (source.backoffUntil) {
        const backoffMs = new Date(source.backoffUntil).getTime();
        if (Number.isFinite(backoffMs) && backoffMs > nowMs) {
          skippedBackoff += 1;
          continue;
        }
      }

      if (source.lastFetchedAt) {
        const lastMs = new Date(source.lastFetchedAt).getTime();
        const intervalMs = Math.max(1, Number(source.intervalMinutes || 15)) * 60 * 1000;
        if (Number.isFinite(lastMs) && lastMs + intervalMs > nowMs) {
          skippedNotDue += 1;
          continue;
        }
      }
    }

    dueList.push(source);
  }

  const items = [];
  const sourceUpdates = [];
  let succeededCount = 0;
  let notModifiedCount = 0;
  let failedCount = 0;

  const poolSize = Math.max(1, Math.min(Number(concurrency) || 8, dueList.length || 1));
  let cursor = 0;

  async function worker() {
    while (cursor < dueList.length) {
      const idx = cursor;
      cursor += 1;
      const source = dueList[idx];

      const res = await fetchSource(source, {
        fetchImpl,
        timeoutMs,
        now: nowDate,
        maxAgeHours,
      });

      if (res.ok) {
        succeededCount += 1;
        if (res.notModified) notModifiedCount += 1;
        if (res.items.length > 0) {
          items.push(...res.items);
        }

        sourceUpdates.push({
          id: source.id,
          lastFetchedAt: nowIso,
          lastSuccessAt: nowIso,
          etag: res.etag,
          lastModified: res.lastModified,
          consecutiveFailures: 0,
          backoffUntil: null,
          lastError: null,
          lastStatus: res.status,
          status: 'healthy',
          lastItemCount: res.items.length,
        });
      } else {
        failedCount += 1;
        const nextFailures = Number(source.consecutiveFailures || 0) + 1;
        const backoffMin = computeBackoffMinutes(nextFailures);
        const backoffUntil =
          backoffMin > 0
            ? new Date(nowMs + backoffMin * 60 * 1000).toISOString()
            : null;

        sourceUpdates.push({
          id: source.id,
          lastFetchedAt: nowIso,
          lastSuccessAt: source.lastSuccessAt || null,
          etag: source.etag || null,
          lastModified: source.lastModified || null,
          consecutiveFailures: nextFailures,
          backoffUntil,
          lastError: res.error,
          lastStatus: res.status,
          status: nextFailures >= 4 ? 'backoff' : 'degraded',
          lastItemCount: 0,
        });
      }
    }
  }

  await Promise.all(Array.from({ length: poolSize }, () => worker()));

  return {
    items,
    sourceUpdates,
    stats: {
      totalSources: sources.length,
      enabledSources,
      dueSources: dueList.length,
      fetchedCount: dueList.length,
      succeededCount,
      notModifiedCount,
      failedCount,
      skippedNotDue,
      skippedBackoff,
      itemsFetched: items.length,
      durationMs: Date.now() - startedMs,
    },
  };
}
