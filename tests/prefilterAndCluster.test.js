import { describe, expect, it } from 'vitest';
import {
  canonicalizeUrl,
  titleFingerprint,
  evaluateItemFilters,
  processRawItems,
  reconcileClustersAgainstHistory,
} from '../src/server/ingestion/prefilterAndCluster.js';
import {
  DEFAULT_FILTER_RULES,
  DEFAULT_SOURCES,
  DOMAINS,
} from '../src/server/sources/defaultSources.js';
import {
  getZonedParts,
  isWithinQuietHours,
  getActiveDigestSlot,
  getPreviousDateKeys,
} from '../src/server/utils/time.js';

describe('time utilities (Asia/Shanghai)', () => {
  it('computes zoned parts accurately in Asia/Shanghai', () => {
    const parts = getZonedParts(new Date('2026-12-24T00:05:30Z'), 'Asia/Shanghai');
    expect(parts.dateKey).toBe('2026-12-24');
    expect(parts.hhmm).toBe('08:05');
    expect(parts.hour).toBe(8);
    expect(parts.minute).toBe(5);
  });

  it('handles quiet hours across midnight wrap-around (23:30-07:30)', () => {
    const cfg = { timeZone: 'Asia/Shanghai', start: '23:30', end: '07:30' };
    expect(isWithinQuietHours(new Date('2026-12-24T23:45:00+08:00'), cfg)).toBe(true);
    expect(isWithinQuietHours(new Date('2026-12-24T02:00:00+08:00'), cfg)).toBe(true);
    expect(isWithinQuietHours(new Date('2026-12-24T07:29:00+08:00'), cfg)).toBe(true);
    expect(isWithinQuietHours(new Date('2026-12-24T07:35:00+08:00'), cfg)).toBe(false);
    expect(isWithinQuietHours(new Date('2026-12-24T14:00:00+08:00'), cfg)).toBe(false);
    expect(isWithinQuietHours(new Date('2026-12-24T23:25:00+08:00'), cfg)).toBe(false);
  });

  it('detects active morning and evening digest slots', () => {
    const morning = getActiveDigestSlot(new Date('2026-12-24T08:05:00+08:00'));
    expect(morning).toMatchObject({
      slot: 'morning',
      periodKey: '2026-12-24-morning',
      dateKey: '2026-12-24',
    });

    const evening = getActiveDigestSlot(new Date('2026-12-24T20:15:00+08:00'));
    expect(evening).toMatchObject({
      slot: 'evening',
      periodKey: '2026-12-24-evening',
      dateKey: '2026-12-24',
    });

    const none = getActiveDigestSlot(new Date('2026-12-24T13:00:00+08:00'));
    expect(none).toBeNull();
  });

  it('generates previous date keys in reverse or ordered sequence', () => {
    const keys = getPreviousDateKeys(new Date('2026-12-24T12:00:00+08:00'), 3, 'Asia/Shanghai');
    expect(keys).toHaveLength(3);
    expect(keys).toContain('2026-12-23');
    expect(keys).toContain('2026-12-22');
    expect(keys).toContain('2026-12-21');
  });
});

describe('defaultSources catalog integrity', () => {
  it('provides 56+ enabled default sources spanning all 4 domains', () => {
    expect(Object.keys(DOMAINS).sort()).toEqual([
      'geopolitics',
      'macro_finance',
      'science',
      'tech_ai',
    ]);
    expect(DEFAULT_SOURCES.length).toBeGreaterThanOrEqual(56);

    const byDomain = new Map();
    for (const s of DEFAULT_SOURCES) {
      expect(s.id).toBeTruthy();
      expect(s.name).toBeTruthy();
      expect(s.url).toMatch(/^https?:\/\//);
      expect(DOMAINS[s.domain]).toBeDefined();
      byDomain.set(s.domain, (byDomain.get(s.domain) || 0) + 1);
    }
    expect(byDomain.get('tech_ai')).toBeGreaterThanOrEqual(12);
    expect(byDomain.get('geopolitics')).toBeGreaterThanOrEqual(12);
    expect(byDomain.get('macro_finance')).toBeGreaterThanOrEqual(10);
    expect(byDomain.get('science')).toBeGreaterThanOrEqual(10);
  });
});

describe('prefilterAndCluster', () => {
  it('canonicalizes URLs by lowercasing host and stripping tracking params, fragments, and trailing slashes', () => {
    const raw =
      'HTTPS://Example.COM/news/fed-rate-cut/?utm_source=twitter&utm_medium=social&utm_campaign=breaking&fbclid=abc123&gclid=xyz&mc_cid=1&mc_eid=2&ref=home&ref_src=tw&oc=5&cmpid=9&id=42#top';
    const canonical = canonicalizeUrl(raw);
    expect(canonical).toBe('https://example.com/news/fed-rate-cut?id=42');

    const rootSlash = canonicalizeUrl('https://News.BBC.co.uk/world/article-123/#section-2');
    expect(rootSlash).toBe('https://news.bbc.co.uk/world/article-123');
  });

  it('produces stable 16-hex-char title fingerprints across casing and punctuation', () => {
    const fp1 = titleFingerprint('Federal Reserve Cuts Interest Rates by 50 bps!');
    const fp2 = titleFingerprint('  federal reserve cuts interest rates by 50 bps  ');
    expect(fp1).toMatch(/^[0-9a-f]{16}$/);
    expect(fp1).toBe(fp2);
  });

  it('rejects duplicate URLs and titles via rolling dedupIndex and prunes expired hashes', () => {
    const now = new Date('2026-12-24T10:00:00+08:00');
    const existingUrl = canonicalizeUrl('https://reuters.com/world/already-seen?utm_source=rss');
    const existingTitle = 'ECB holds benchmark interest rate steady amid inflation easing';
    const existingFp = titleFingerprint(existingTitle);
    const oldTs = new Date('2026-12-01T00:00:00Z').getTime();

    const dedupIndex = {
      urls: {
        [existingUrl]: now.getTime() - 3600_000,
        'https://old.example.com/expired-article': oldTs,
      },
      titleHashes: {
        [existingFp]: now.getTime() - 3600_000,
        'deadbeefcafebabe': oldTs,
      },
    };

    const items = [
      {
        rawId: 'dup-url',
        sourceId: 'reuters_world',
        sourceName: 'Reuters',
        domain: 'macro_finance',
        title: 'Completely different headline for same URL',
        url: 'https://reuters.com/world/already-seen?fbclid=9999',
        snippet: 'Same article reached with another tracking query string.',
        publishedAt: now.toISOString(),
        authorityWeight: 0.95,
      },
      {
        rawId: 'dup-title',
        sourceId: 'cnbc_markets',
        sourceName: 'CNBC',
        domain: 'macro_finance',
        title: 'ECB Holds Benchmark Interest Rate Steady Amid Inflation Easing!',
        url: 'https://cnbc.com/2026/12/24/ecb-rate-steady',
        snippet: 'Duplicate title from syndicated wire.',
        publishedAt: now.toISOString(),
        authorityWeight: 0.9,
      },
      {
        rawId: 'brand-new',
        sourceId: 'nature_news',
        sourceName: 'Nature News',
        domain: 'science',
        title: 'CERN announces major quantum entanglement breakthrough in high-energy collisions',
        url: 'https://nature.com/articles/cern-quantum-2026',
        snippet: 'Researchers at CERN report unprecedented quantum breakthrough in LHC experiments.',
        publishedAt: now.toISOString(),
        authorityWeight: 1.0,
      },
    ];

    const result = processRawItems({
      items,
      dedupIndex,
      rules: DEFAULT_FILTER_RULES,
      now,
    });

    expect(result.newUniqueRawItems).toHaveLength(1);
    expect(result.newUniqueRawItems[0].rawId).toBe('brand-new');
    expect(result.passedItems).toHaveLength(1);
    // Expired 23-day-old entries should be pruned from updatedDedupIndex
    expect(result.updatedDedupIndex.urls['https://old.example.com/expired-article']).toBeUndefined();
    expect(result.updatedDedupIndex.titleHashes['deadbeefcafebabe']).toBeUndefined();
    // Newly seen article is now tracked
    expect(result.updatedDedupIndex.urls['https://nature.com/articles/cern-quantum-2026']).toBeDefined();
  });

  it('enforces 100% lossless raw split: preserves blacklisted noise in newUniqueRawItems while excluding from passedItems and clusters', () => {
    const now = new Date('2026-12-24T10:30:00+08:00');
    const items = [
      {
        rawId: 'noise-celebrity',
        sourceId: 'gossip_src',
        sourceName: 'Tabloid Wire',
        domain: 'geopolitics',
        title: 'Celebrity gossip: Kardashian red carpet romance rumors shock Hollywood paparazzi',
        url: 'https://tabloid.example.com/kardashian-gossip',
        snippet: 'Hollywood star spotted on red carpet with rumored boyfriend.',
        publishedAt: now.toISOString(),
        authorityWeight: 0.5,
      },
      {
        rawId: 'noise-crypto-meme',
        sourceId: 'crypto_spam',
        sourceName: 'CoinSpam',
        domain: 'macro_finance',
        title: 'Pepe meme coin airdrop: claim free tokens before 100x crypto price prediction',
        url: 'https://coinspam.example.com/pepe-airdrop',
        snippet: 'Join this meme coin presale and free airdrop giveaway now.',
        publishedAt: now.toISOString(),
        authorityWeight: 0.5,
      },
      {
        rawId: 'noise-shopping',
        sourceId: 'deals_blog',
        sourceName: 'DealHunter',
        domain: 'tech_ai',
        title: 'Best Amazon Prime Day deals and promo code coupons save 50% off headphones',
        url: 'https://deals.example.com/amazon-coupon-promo',
        snippet: 'Shop these affiliate discount coupon deals before they expire.',
        publishedAt: now.toISOString(),
        authorityWeight: 0.5,
      },
      {
        rawId: 'noise-incremental-paper',
        sourceId: 'arxiv_ai',
        sourceName: 'ArXiv',
        domain: 'science',
        title: 'A minor incremental ablation study on toy dataset with marginal hyperparameter tuning',
        url: 'https://arxiv.org/abs/2612.99999',
        snippet: 'Incremental minor improvement on a small benchmark via slight hyperparameter tweaks.',
        publishedAt: now.toISOString(),
        authorityWeight: 0.7,
      },
      {
        rawId: 'signal-valid',
        sourceId: 'openai_blog',
        sourceName: 'OpenAI Blog',
        domain: 'tech_ai',
        title: 'OpenAI releases frontier reasoning LLM with breakthrough scientific discovery capabilities',
        url: 'https://openai.com/blog/frontier-reasoning-2026',
        snippet: 'OpenAI unveils next-generation frontier model achieving record results across math and physics.',
        publishedAt: now.toISOString(),
        authorityWeight: 1.0,
      },
    ];

    const result = processRawItems({
      items,
      dedupIndex: {},
      rules: DEFAULT_FILTER_RULES,
      now,
    });

    // 100% lossless: ALL 5 unique items MUST be preserved in newUniqueRawItems
    expect(result.newUniqueRawItems).toHaveLength(5);

    const filteredOut = result.newUniqueRawItems.filter((item) => item.filterPassed === false);
    expect(filteredOut.length).toBeGreaterThanOrEqual(4);
    for (const noise of filteredOut) {
      expect(noise.filterPassed).toBe(false);
      expect(typeof noise.filterReason).toBe('string');
      expect(noise.filterReason.length).toBeGreaterThan(0);
      expect(noise.dateKey).toBe('2026-12-24');
    }

    // Only the clean signal item passes through to passedItems & clusters
    expect(result.passedItems).toHaveLength(1);
    expect(result.passedItems[0].rawId).toBe('signal-valid');
    expect(result.passedItems[0].filterPassed).toBe(true);

    expect(result.clusters).toHaveLength(1);
    const allClusterRawIds = result.clusters.flatMap((c) =>
      (c.sources || []).map((s) => s.rawId || s.url)
    );
    expect(JSON.stringify(allClusterRawIds)).not.toContain('noise-celebrity');
    expect(JSON.stringify(allClusterRawIds)).not.toContain('noise-crypto-meme');
    expect(JSON.stringify(allClusterRawIds)).not.toContain('noise-shopping');
  });

  it('boosts frontier breakthroughs and merges 3-outlet coverage into 1 compact cluster with <= 220 char snippets', () => {
    const now = new Date('2026-12-24T11:00:00+08:00');
    const longBody =
      'The Federal Reserve delivered an emergency 50 basis point interest rate cut today after sharp global bond market volatility and unexpected inflation deceleration across major economies. Chair Jerome Powell noted the central bank stands ready to adjust monetary policy decisively as global markets react rapidly. '.repeat(
        4
      );

    // Check individual frontier boost detection
    const fedEval = evaluateItemFilters(
      {
        title: 'Federal Reserve cuts interest rates by 50 basis points in emergency decision',
        snippet: 'Central bank slashes benchmark policy rate amid global market shock.',
        domain: 'macro_finance',
      },
      DEFAULT_FILTER_RULES
    );
    expect(fedEval.passed).toBe(true);
    expect(fedEval.boostDelta).toBeGreaterThan(0);
    expect(fedEval.boostSignals.length).toBeGreaterThan(0);

    const llmEval = evaluateItemFilters(
      {
        title: 'Google DeepMind unveils frontier Gemini model achieving breakthrough AGI reasoning benchmark',
        snippet: 'New frontier LLM sets state-of-the-art across coding, math, and multimodal reasoning.',
        domain: 'tech_ai',
      },
      DEFAULT_FILTER_RULES
    );
    expect(llmEval.passed).toBe(true);
    expect(llmEval.boostDelta).toBeGreaterThan(0);

    const scienceEval = evaluateItemFilters(
      {
        title: 'Nature: Nuclear fusion reactor achieves sustained net energy gain breakthrough',
        snippet: 'Peer-reviewed Nature paper confirms landmark room-temperature quantum physics milestone.',
        domain: 'science',
      },
      DEFAULT_FILTER_RULES
    );
    expect(scienceEval.passed).toBe(true);
    expect(scienceEval.boostDelta).toBeGreaterThan(0);

    // Multi-source clustering test: 3 major outlets covering the exact same Fed emergency rate decision
    const multiOutletItems = [
      {
        rawId: 'fed-1',
        sourceId: 'reuters_world',
        sourceName: 'Reuters',
        domain: 'macro_finance',
        title: 'Federal Reserve cuts interest rates by 50 basis points in emergency decision',
        url: 'https://reuters.com/markets/fed-emergency-rate-cut-50bps',
        snippet: longBody,
        publishedAt: now.toISOString(),
        authorityWeight: 0.98,
      },
      {
        rawId: 'fed-2',
        sourceId: 'cnbc_economy',
        sourceName: 'CNBC',
        domain: 'macro_finance',
        title: 'Federal Reserve emergency decision cuts interest rates 50 basis points amid volatility',
        url: 'https://cnbc.com/2026/12/24/federal-reserve-cuts-interest-rates-50-bps',
        snippet: longBody,
        publishedAt: now.toISOString(),
        authorityWeight: 0.92,
      },
      {
        rawId: 'fed-3',
        sourceId: 'wsj_markets',
        sourceName: 'Wall Street Journal',
        domain: 'macro_finance',
        title: 'Fed cuts interest rates by 50 basis points in emergency rate decision',
        url: 'https://wsj.com/economy/central-banking/fed-emergency-50bps-rate-cut',
        snippet: longBody,
        publishedAt: now.toISOString(),
        authorityWeight: 0.96,
      },
      {
        rawId: 'science-1',
        sourceId: 'nature_news',
        sourceName: 'Nature News',
        domain: 'science',
        title: 'Nature reports landmark nuclear fusion sustained net energy gain physics breakthrough',
        url: 'https://nature.com/articles/fusion-net-energy-2026',
        snippet: 'Physicists demonstrate sustained ignition net energy gain in tokamak fusion plasma. '.repeat(5),
        publishedAt: now.toISOString(),
        authorityWeight: 1.0,
      },
    ];

    const res = processRawItems({
      items: multiOutletItems,
      dedupIndex: {},
      rules: DEFAULT_FILTER_RULES,
      now,
    });

    // The 3 Fed items merge into 1 cluster, plus 1 separate Science cluster => 2 clusters total
    expect(res.clusters).toHaveLength(2);

    const fedCluster = res.clusters.find((c) => c.domain === 'macro_finance');
    expect(fedCluster).toBeDefined();
    expect(fedCluster.sources).toHaveLength(3);
    expect(fedCluster.algoScore).toBeGreaterThanOrEqual(8.5);
    expect(fedCluster.fastTrackBreaking).toBe(true);
    expect(fedCluster.algoTitle).toBeTruthy();
    expect(fedCluster.algoSummary).toBeTruthy();

    // Context compression: every source snippet inside cluster MUST be <= 220 chars
    for (const cluster of res.clusters) {
      for (const src of cluster.sources) {
        if (src.snippet) {
          expect(src.snippet.length).toBeLessThanOrEqual(220);
        }
      }
    }
  });
});

describe('fetcher multi-format parsing, conditional 304, and exponential backoff', () => {
  it('parses RSS 2.0, Atom, GDELT JSON, and strips HTML cleanly; applies exponential backoff at 4 failures', async () => {
    const { parseFeedContent, fetchDueSources } = await import('../src/server/ingestion/fetcher.js');
    const now = new Date('2026-12-24T12:00:00Z');

    const rssXml = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0"><channel><title>Nature</title>
        <item>
          <title>Quantum &amp; Fusion &lt;b&gt;Breakthrough&lt;/b&gt;</title>
          <link>https://nature.com/articles/q1?utm_source=rss</link>
          <description><![CDATA[<p>Scientists achieved <strong>net gain</strong>.</p>]]></description>
          <pubDate>Thu, 24 Dec 2026 10:00:00 GMT</pubDate>
        </item>
      </channel></rss>`;
    const rssItems = parseFeedContent(rssXml, { id: 'nature', name: 'Nature', domain: 'science', type: 'rss' }, now);
    expect(rssItems).toHaveLength(1);
    expect(rssItems[0].canonicalUrl).toBe('https://nature.com/articles/q1');
    expect(rssItems[0].snippet).not.toMatch(/<[^>]+>/);
    expect(rssItems[0].snippet).toContain('Scientists achieved net gain');

    const gdeltJson = JSON.stringify({
      articles: [
        {
          title: 'Global Central Banks Coordinate Liquidity Facility',
          url: 'https://reuters.com/gdelt-cb-1',
          seendate: '20261224T113000Z',
          domain: 'reuters.com',
          sourcecountry: 'US',
          language: 'English',
        },
      ],
    });
    const gdeltItems = parseFeedContent(
      gdeltJson,
      { id: 'gdelt', name: 'GDELT', domain: 'geopolitics', type: 'gdelt' },
      now
    );
    expect(gdeltItems).toHaveLength(1);
    expect(gdeltItems[0].publishedAt).toBe('2026-12-24T11:30:00.000Z');

    const sources = [
      {
        id: 'src-304',
        name: 'Cached Feed',
        domain: 'tech_ai',
        type: 'rss',
        url: 'https://cached.example.com/rss',
        intervalMinutes: 15,
        enabled: true,
        etag: '"abc123"',
        consecutiveFailures: 2,
      },
      {
        id: 'src-fail',
        name: 'Failing Feed',
        domain: 'macro_finance',
        type: 'rss',
        url: 'https://down.example.com/rss',
        intervalMinutes: 15,
        enabled: true,
        consecutiveFailures: 3,
      },
    ];

    const fetchMock = async (url, init) => {
      if (url.includes('cached.example.com')) {
        expect(init.headers['If-None-Match']).toBe('"abc123"');
        return { ok: false, status: 304, headers: new Headers(), text: async () => '' };
      }
      return { ok: false, status: 503, headers: new Headers(), text: async () => 'Service Unavailable' };
    };

    const res = await fetchDueSources(sources, { now, fetchImpl: fetchMock });
    const upd304 = res.sourceUpdates.find((u) => (u.id || u.sourceId) === 'src-304');
    const updFail = res.sourceUpdates.find((u) => (u.id || u.sourceId) === 'src-fail');
    expect(upd304.consecutiveFailures).toBe(0);
    expect(updFail.consecutiveFailures).toBe(4);
    expect(updFail.backoffUntil).toBeTruthy();
    expect(Date.parse(updFail.backoffUntil)).toBeGreaterThan(now.getTime());
  });
});

describe('reconcileClustersAgainstHistory (cross-tick dedup & 24h curated absorption)', () => {
  it('merges cross-tick follow-up outlet coverage into existing pending cluster and absorbs follow-up into 24h curated events with zero AGY quota', () => {
    const t1 = new Date('2026-12-24T10:00:00+08:00');
    const t2 = new Date('2026-12-24T10:05:00+08:00');

    // Tick 1: Reuters Fed 50bps cut -> 1 pending cluster
    const tick1 = processRawItems({
      items: [
        {
          rawId: 'fed-reuters-1',
          sourceId: 'reuters_world',
          sourceName: 'Reuters',
          domain: 'macro_finance',
          title: 'Federal Reserve cuts interest rates by 50bps in surprise emergency decision',
          url: 'https://reuters.com/markets/fed-cuts-50bps-2026',
          snippet: 'Federal Reserve announces surprise 50 basis points rate cut amid liquidity tightening.',
          publishedAt: t1.toISOString(),
          authorityWeight: 0.96,
        },
      ],
      dedupIndex: {},
      rules: DEFAULT_FILTER_RULES,
      now: t1,
    });
    expect(tick1.clusters).toHaveLength(1);

    // Tick 2 (5 min later): BBC covers same Fed 50bps cut + brand new CERN physics story
    const tick2 = processRawItems({
      items: [
        {
          rawId: 'fed-bbc-2',
          sourceId: 'bbc_world',
          sourceName: 'BBC World',
          domain: 'macro_finance',
          title: 'Federal Reserve 50 basis points interest rate cut shocks global bond markets',
          url: 'https://bbc.co.uk/news/world-fed-50-basis-points-cut',
          snippet: 'The Federal Reserve delivered a surprise 50bps interest rate cut today.',
          publishedAt: t2.toISOString(),
          authorityWeight: 0.92,
        },
        {
          rawId: 'cern-new-1',
          sourceId: 'nature_news',
          sourceName: 'Nature',
          domain: 'science',
          title: 'CERN announces novel dark matter detector milestone at Large Hadron Collider',
          url: 'https://nature.com/articles/cern-dark-matter-2026',
          snippet: 'CERN collaboration reports major sensitivity leap in dark matter search.',
          publishedAt: t2.toISOString(),
          authorityWeight: 0.98,
        },
      ],
      dedupIndex: tick1.updatedDedupIndex,
      rules: DEFAULT_FILTER_RULES,
      now: t2,
    });

    const reconciledPending = reconcileClustersAgainstHistory({
      clusters: tick2.clusters,
      existingPendingClusters: tick1.clusters,
      recentCuratedEvents: [],
      now: t2,
    });

    expect(reconciledPending.stats.mergedIntoPendingCount).toBe(1);
    expect(reconciledPending.stats.newlyQueuedCount).toBe(1);
    expect(reconciledPending.pendingClusterMerges).toHaveLength(1);
    expect(reconciledPending.pendingClusterMerges[0].clusterId).toBe(tick1.clusters[0].clusterId);
    expect(reconciledPending.pendingClusterMerges[0].mergedSources).toHaveLength(2);
    expect(reconciledPending.pendingClusterMerges[0].algoScore).toBeGreaterThanOrEqual(
      tick1.clusters[0].algoScore
    );
    expect(reconciledPending.newPendingClusters).toHaveLength(1);
    expect(reconciledPending.newPendingClusters[0].domain).toBe('science');

    // Stage 1: Curated event absorption (Chinese titleZh + English sources[]) absorbs Guardian follow-up
    const t3 = new Date('2026-12-24T11:05:00+08:00');
    const curatedFedEvent = {
      id: 'evt-fed-curated-1',
      domain: 'macro_finance',
      titleZh: '美联储意外宣布紧急降息 50 个基点震撼全球债市',
      algoTitle: tick1.clusters[0].algoTitle,
      importanceScore: 9.0,
      sources: reconciledPending.pendingClusterMerges[0].mergedSources,
    };

    const tick3 = processRawItems({
      items: [
        {
          rawId: 'fed-guardian-3',
          sourceId: 'guardian_world',
          sourceName: 'The Guardian',
          domain: 'macro_finance',
          title: 'Global markets rally after Federal Reserve surprise 50bps interest rate cut',
          url: 'https://theguardian.com/business/2026/dec/24/fed-50bps-interest-rate-cut',
          snippet: 'Bond yields plunge after Federal Reserve cuts benchmark rate by 50 basis points.',
          publishedAt: t3.toISOString(),
          authorityWeight: 0.9,
        },
      ],
      dedupIndex: tick2.updatedDedupIndex,
      rules: DEFAULT_FILTER_RULES,
      now: t3,
    });

    const reconciledCurated = reconcileClustersAgainstHistory({
      clusters: tick3.clusters,
      existingPendingClusters: [],
      recentCuratedEvents: [curatedFedEvent],
      now: t3,
    });

    expect(reconciledCurated.stats.absorbedIntoCuratedCount).toBe(1);
    expect(reconciledCurated.stats.newlyQueuedCount).toBe(0);
    expect(reconciledCurated.newPendingClusters).toHaveLength(0);
    expect(reconciledCurated.eventSourceAttachments).toHaveLength(1);
    expect(reconciledCurated.eventSourceAttachments[0].eventId).toBe('evt-fed-curated-1');
    expect(reconciledCurated.eventSourceAttachments[0].addedSources).toHaveLength(1);
    expect(reconciledCurated.eventSourceAttachments[0].addedSources[0].sourceName).toBe(
      'The Guardian'
    );
  });
});
