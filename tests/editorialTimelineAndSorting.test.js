import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  buildDigestEventTimeline,
  buildLiveFeedTimeline,
  groupDigestsByDate,
  groupEventsByDate,
  sortDigestsChronologically,
  sortEventsByDateAndScore,
  sortEventsByTimeDesc,
} from '../src/client/lib/editorialOrder.js';
import LiveFeed from '../src/client/components/LiveFeed.jsx';
import DigestArchive from '../src/client/components/DigestArchive.jsx';
import { createMemoryStore } from '../src/server/storage/firestoreStore.js';

describe('Editorial ordering & dual-level timelines (LiveFeed & DigestArchive)', () => {
  it('sorts LiveFeed events by Beijing date descending first, then score descending within each day', () => {
    const unsortedEvents = [
      {
        id: 'evt-today-low-latest-ingest',
        domain: 'tech_ai',
        titleZh: '今日较晚入库但分值较低的常规动态',
        importanceScore: 5.8,
        publishedAt: '2026-12-25T06:30:00Z', // 14:30 UTC+8 (2026-12-25)
        createdAt: '2026-12-25T06:45:00Z',
        dateKey: '2026-12-25',
      },
      {
        id: 'evt-yesterday-ultra-high',
        domain: 'geopolitics',
        titleZh: '昨日最高分重磅事件',
        importanceScore: 9.7,
        isBreaking: true,
        publishedAt: '2026-12-24T13:00:00Z', // 21:00 UTC+8 (2026-12-24)
        createdAt: '2026-12-25T00:05:00Z', // ingested after midnight!
        dateKey: '2026-12-24',
      },
      {
        id: 'evt-today-top-priority',
        domain: 'macro_finance',
        titleZh: '今日头号最高优宏观重磅决策',
        importanceScore: 9.4,
        isBreaking: true,
        publishedAt: '2026-12-24T16:20:00Z', // 00:20 UTC+8 -> 2026-12-25 in Beijing!
        createdAt: '2026-12-24T16:25:00Z',
        dateKey: '2026-12-25',
      },
      {
        id: 'evt-today-mid',
        domain: 'science',
        titleZh: '今日中等高分科研突破',
        importanceScore: 8.3,
        publishedAt: '2026-12-25T03:00:00Z', // 11:00 UTC+8 (2026-12-25)
        createdAt: '2026-12-25T03:10:00Z',
        dateKey: '2026-12-25',
      },
      {
        id: 'evt-yesterday-second',
        domain: 'tech_ai',
        titleZh: '昨日次高分技术发布',
        importanceScore: 7.9,
        publishedAt: '2026-12-24T09:00:00Z', // 17:00 UTC+8 (2026-12-24)
        createdAt: '2026-12-24T09:10:00Z',
        dateKey: '2026-12-24',
      },
    ];

    const sorted = sortEventsByDateAndScore(unsortedEvents);
    expect(sorted.map((e) => e.id)).toEqual([
      'evt-today-top-priority',
      'evt-today-mid',
      'evt-today-low-latest-ingest',
      'evt-yesterday-ultra-high',
      'evt-yesterday-second',
    ]);

    const groups = groupEventsByDate(unsortedEvents, {
      now: '2026-12-25T07:00:00Z',
      breakingThreshold: 8.5,
    });
    expect(groups).toHaveLength(2);
    expect(groups[0].dateKey).toBe('2026-12-25');
    expect(groups[0].relativeLabel).toBe('今日');
    expect(groups[0].topScore).toBe(9.4);
    expect(groups[0].breakingCount).toBe(1);
    expect(groups[0].events[0].id).toBe('evt-today-top-priority');

    expect(groups[1].dateKey).toBe('2026-12-24');
    expect(groups[1].relativeLabel).toBe('昨日');
    expect(groups[1].topScore).toBe(9.7);
    expect(groups[1].events[0].id).toBe('evt-yesterday-ultra-high');
  });

  it('sorts digest editions along a strict date + slot (evening before morning) chronological timeline', () => {
    const digests = [
      {
        id: '2026-12-24-morning',
        periodKey: '2026-12-24-morning',
        dateKey: '2026-12-24',
        slot: 'morning',
        // Even if manually regenerated later, chronological edition order stays 12-24 morning
        createdAt: '2026-12-25T05:00:00Z',
      },
      {
        id: '2026-12-25-morning',
        periodKey: '2026-12-25-morning',
        dateKey: '2026-12-25',
        slot: 'morning',
        createdAt: '2026-12-25T00:05:00Z',
      },
      {
        id: '2026-12-24-evening',
        periodKey: '2026-12-24-evening',
        dateKey: '2026-12-24',
        slot: 'evening',
        createdAt: '2026-12-24T12:05:00Z',
      },
      {
        id: '2026-12-25-evening',
        periodKey: '2026-12-25-evening',
        dateKey: '2026-12-25',
        slot: 'evening',
        createdAt: '2026-12-25T12:05:00Z',
      },
    ];

    const sortedDesc = sortDigestsChronologically(digests, { direction: 'desc' });
    expect(sortedDesc.map((d) => d.id)).toEqual([
      '2026-12-25-evening',
      '2026-12-25-morning',
      '2026-12-24-evening',
      '2026-12-24-morning',
    ]);

    const grouped = groupDigestsByDate(digests, {
      direction: 'desc',
      now: '2026-12-25T13:00:00Z',
    });
    expect(grouped).toHaveLength(2);
    expect(grouped[0].dateKey).toBe('2026-12-25');
    expect(grouped[0].digests.map((d) => d.slot)).toEqual(['evening', 'morning']);
    expect(grouped[1].dateKey).toBe('2026-12-24');
    expect(grouped[1].digests.map((d) => d.slot)).toEqual(['evening', 'morning']);
  });

  it('builds a deduplicated single-digest event timeline ordered chronologically (newest-first and oldest-first)', () => {
    const sampleDigest = {
      id: '2026-12-25-morning',
      periodKey: '2026-12-25-morning',
      dateKey: '2026-12-25',
      slot: 'morning',
      createdAt: '2026-12-25T00:05:00Z', // 08:05 UTC+8
      overnightBreaking: [
        {
          id: 'evt-shared-overnight',
          domain: 'geopolitics',
          titleZh: '凌晨地缘突发事件（同时在领域与夜间回顾）',
          importanceScore: 9.1,
          publishedAt: '2026-12-24T19:30:00Z', // 03:30 UTC+8 (12-25)
        },
        {
          id: 'evt-emergency-only',
          domain: 'macro_finance',
          titleZh: '特大央行紧急干预（仅夜间重磅兜底收录）',
          importanceScore: 9.5,
          publishedAt: '2026-12-24T17:10:00Z', // 01:10 UTC+8 (12-25)
        },
      ],
      domains: {
        tech_ai: [
          {
            id: 'evt-morning-ai',
            domain: 'tech_ai',
            titleZh: '清晨大模型架构新突破',
            importanceScore: 8.6,
            publishedAt: '2026-12-24T23:40:00Z', // 07:40 UTC+8 (12-25)
          },
        ],
        geopolitics: [
          {
            id: 'evt-shared-overnight',
            domain: 'geopolitics',
            titleZh: '凌晨地缘突发事件（同时在领域与夜间回顾）',
            importanceScore: 9.1,
            publishedAt: '2026-12-24T19:30:00Z', // 03:30 UTC+8 (12-25)
          },
        ],
        macro_finance: [],
        science: [
          {
            id: 'evt-prev-night-sci',
            domain: 'science',
            titleZh: '昨夜超导材料实验进展',
            importanceScore: 8.2,
            publishedAt: '2026-12-24T14:20:00Z', // 22:20 UTC+8 (12-24)
          },
        ],
      },
    };

    const timelineDesc = buildDigestEventTimeline(sampleDigest, { direction: 'desc' });
    // 4 unique events (evt-shared-overnight deduplicated!)
    expect(timelineDesc).toHaveLength(4);
    expect(timelineDesc.map((e) => e.id)).toEqual([
      'evt-morning-ai', // 12/25 07:40
      'evt-shared-overnight', // 12/25 03:30
      'evt-emergency-only', // 12/25 01:10
      'evt-prev-night-sci', // 12/24 22:20
    ]);
    expect(timelineDesc[1].isOvernightBreaking).toBe(true);
    expect(timelineDesc[2].isOvernightBreaking).toBe(true);
    expect(timelineDesc[0].timelineHHMM).toBe('07:40');
    expect(timelineDesc[3].timelineDateKey).toBe('2026-12-24');

    const timelineAsc = buildDigestEventTimeline(sampleDigest, { direction: 'asc' });
    expect(timelineAsc.map((e) => e.id)).toEqual([
      'evt-prev-night-sci',
      'evt-emergency-only',
      'evt-shared-overnight',
      'evt-morning-ai',
    ]);
  });

  it('applies date-then-score default ordering in store.listEvents and chronological edition ordering in store.listDigests', async () => {
    const store = createMemoryStore();
    await store.upsertEvents([
      {
        id: 'e-25-low',
        dateKey: '2026-12-25',
        publishedAt: '2026-12-25T05:00:00Z',
        createdAt: '2026-12-25T05:05:00Z',
        domain: 'tech_ai',
        titleZh: '25日低分后入库',
        summaryZh: '摘要',
        importanceScore: 6.1,
        curatedBy: 'agy',
      },
      {
        id: 'e-24-max',
        dateKey: '2026-12-24',
        publishedAt: '2026-12-24T10:00:00Z',
        createdAt: '2026-12-25T05:10:00Z',
        domain: 'geopolitics',
        titleZh: '24日超高分补录',
        summaryZh: '摘要',
        importanceScore: 9.8,
        curatedBy: 'agy',
      },
      {
        id: 'e-25-high',
        dateKey: '2026-12-25',
        publishedAt: '2026-12-25T01:00:00Z',
        createdAt: '2026-12-25T01:05:00Z',
        domain: 'science',
        titleZh: '25日最高优事件',
        summaryZh: '摘要',
        importanceScore: 9.2,
        curatedBy: 'agy',
      },
    ]);

    const defaultEvents = await store.listEvents({ limit: 10 });
    expect(defaultEvents.map((e) => e.id)).toEqual(['e-25-high', 'e-25-low', 'e-24-max']);

    const scoreEvents = await store.listEvents({ limit: 10, sort: 'score' });
    expect(scoreEvents.map((e) => e.id)).toEqual(['e-24-max', 'e-25-high', 'e-25-low']);

    await store.saveDigest({
      id: '2026-12-25-morning',
      periodKey: '2026-12-25-morning',
      dateKey: '2026-12-25',
      slot: 'morning',
      overviewZh: '晨报',
      domains: {},
      createdAt: '2026-12-25T13:00:00Z',
    });
    await store.saveDigest({
      id: '2026-12-25-evening',
      periodKey: '2026-12-25-evening',
      dateKey: '2026-12-25',
      slot: 'evening',
      overviewZh: '晚报',
      domains: {},
      createdAt: '2026-12-25T12:05:00Z',
    });

    const digests = await store.listDigests(10);
    expect(digests.map((d) => d.id)).toEqual(['2026-12-25-evening', '2026-12-25-morning']);
  });

  it('renders LiveFeed and DigestArchive cleanly with daily top-priority badges and timeline UI', () => {
    const feedHtml = renderToStaticMarkup(
      createElement(LiveFeed, {
        events: [
          {
            id: 'ev-1',
            domain: 'tech_ai',
            titleZh: '当日头号焦点事件标题',
            summaryZh: '核心摘要内容',
            importanceScore: 9.3,
            curatedBy: 'agy',
            publishedAt: '2026-12-25T02:30:00Z',
            dateKey: '2026-12-25',
          },
          {
            id: 'ev-2',
            domain: 'science',
            titleZh: '同日第二顺位事件',
            summaryZh: '次级摘要',
            importanceScore: 7.8,
            curatedBy: 'agy',
            publishedAt: '2026-12-25T04:15:00Z',
            dateKey: '2026-12-25',
          },
        ],
        loading: false,
        error: '',
        breakingThreshold: 8.5,
      })
    );

    expect(feedHtml).toContain('当日最高优');
    expect(feedHtml).toContain('按日期排序 · 同日按分值优先');
    expect(feedHtml.indexOf('当日头号焦点事件标题')).toBeLessThan(
      feedHtml.indexOf('同日第二顺位事件')
    );

    const digestHtml = renderToStaticMarkup(
      createElement(DigestArchive, {
        digests: [
          {
            id: '2026-12-25-morning',
            periodKey: '2026-12-25-morning',
            dateKey: '2026-12-25',
            slot: 'morning',
            overviewZh: '• 全球重点脉络一',
            createdAt: '2026-12-25T00:05:00Z',
            domains: {
              tech_ai: [
                {
                  id: 'd-late',
                  domain: 'tech_ai',
                  titleZh: '较新的清晨事件',
                  summaryZh: '摘要A',
                  importanceScore: 8.4,
                  publishedAt: '2026-12-24T23:45:00Z',
                },
              ],
              geopolitics: [
                {
                  id: 'd-early',
                  domain: 'geopolitics',
                  titleZh: '较早的昨夜事件',
                  summaryZh: '摘要B',
                  importanceScore: 9.1,
                  publishedAt: '2026-12-24T15:10:00Z',
                },
              ],
              macro_finance: [],
              science: [],
            },
          },
        ],
        loading: false,
        error: '',
      })
    );

    expect(digestHtml).toContain('早晚报时间轴');
    expect(digestHtml).toContain('事件时间线');
    expect(digestHtml).toContain('时间倒序 · 最新在前');
    expect(digestHtml.indexOf('较新的清晨事件')).toBeLessThan(
      digestHtml.indexOf('较早的昨夜事件')
    );
  });

  it('supports switching LiveFeed into pure reverse-chronological timeline mode (纯时间线模式)', async () => {
    const sampleEvents = [
      {
        id: 'ev-earlier-high-score',
        domain: 'geopolitics',
        titleZh: '同日较早发生的高分重磅事件',
        summaryZh: '高分摘要',
        importanceScore: 9.5,
        isBreaking: true,
        curatedBy: 'agy',
        publishedAt: '2026-12-25T02:10:00Z', // 10:10 UTC+8
        dateKey: '2026-12-25',
      },
      {
        id: 'ev-later-low-score',
        domain: 'tech_ai',
        titleZh: '同日最新发生的常规技术动态',
        summaryZh: '常规摘要',
        importanceScore: 6.2,
        curatedBy: 'agy',
        publishedAt: '2026-12-25T06:45:00Z', // 14:45 UTC+8
        dateKey: '2026-12-25',
      },
      {
        id: 'ev-yesterday-night',
        domain: 'macro_finance',
        titleZh: '昨夜宏观利率决议',
        summaryZh: '昨夜摘要',
        importanceScore: 9.8,
        curatedBy: 'agy',
        publishedAt: '2026-12-24T15:30:00Z', // 23:30 UTC+8 (12-24)
        dateKey: '2026-12-24',
      },
    ];

    const timeSorted = sortEventsByTimeDesc(sampleEvents);
    expect(timeSorted.map((e) => e.id)).toEqual([
      'ev-later-low-score',
      'ev-earlier-high-score',
      'ev-yesterday-night',
    ]);

    const timeline = buildLiveFeedTimeline(sampleEvents);
    expect(timeline[0].timelineHHMM).toBe('14:45');
    expect(timeline[0].timelineDateKey).toBe('2026-12-25');
    expect(timeline[2].timelineDateKey).toBe('2026-12-24');

    // Backend sort=timeline query
    const store = createMemoryStore();
    await store.upsertEvents(sampleEvents);
    const apiTimeline = await store.listEvents({ limit: 10, sort: 'timeline' });
    expect(apiTimeline.map((e) => e.id)).toEqual([
      'ev-later-low-score',
      'ev-earlier-high-score',
      'ev-yesterday-night',
    ]);

    // Component SSR in timeline mode puts newest low-score event BEFORE older high-score event
    const timelineHtml = renderToStaticMarkup(
      createElement(LiveFeed, {
        events: sampleEvents,
        sortMode: 'timeline',
        loading: false,
        error: '',
        breakingThreshold: 8.5,
      })
    );

    expect(timelineHtml).toContain('纯时间线模式');
    expect(timelineHtml).toContain('id="feed-pure-timeline"');
    expect(timelineHtml.indexOf('同日最新发生的常规技术动态')).toBeLessThan(
      timelineHtml.indexOf('同日较早发生的高分重磅事件')
    );
    expect(timelineHtml.indexOf('同日较早发生的高分重磅事件')).toBeLessThan(
      timelineHtml.indexOf('昨夜宏观利率决议')
    );
  });
});

