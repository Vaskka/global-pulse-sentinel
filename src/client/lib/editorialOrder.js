/**
 * Editorial sorting, Beijing (UTC+8) calendar grouping, and chronological timeline helpers
 * shared across LiveFeed (实时情报流) and DigestArchive (早晚智库简报).
 */

export const DEFAULT_EDITORIAL_TIME_ZONE = 'Asia/Shanghai';
export const DIGEST_DOMAIN_ORDER = ['tech_ai', 'geopolitics', 'macro_finance', 'science'];

const DATE_KEY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const PERIOD_DATE_PREFIX_RE = /^(\d{4}-\d{2}-\d{2})(?:-(morning|evening))?$/i;
const WEEKDAY_LABELS_ZH = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

/**
 * Safely parse a Date, epoch number, or ISO timestamp string into epoch milliseconds.
 * Returns 0 when empty or invalid.
 * @param {unknown} value
 * @returns {number}
 */
export function toEpochMs(value) {
  if (value === null || value === undefined || value === '') return 0;
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : 0;
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : 0;
  }
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * Extract Beijing (or specified IANA timezone) calendar & clock components.
 * @param {Date|string|number} value
 * @param {string} [timeZone='Asia/Shanghai']
 * @returns {{ dateKey: string, monthDay: string, hhmm: string, year: number, month: number, day: number } | null}
 */
export function getBeijingParts(value, timeZone = DEFAULT_EDITORIAL_TIME_ZONE) {
  const ms = toEpochMs(value);
  if (!ms) return null;

  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: timeZone || DEFAULT_EDITORIAL_TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });

  const parts = {};
  for (const part of formatter.formatToParts(new Date(ms))) {
    if (part.type !== 'literal') {
      parts[part.type] = part.value;
    }
  }

  const year = Number(parts.year);
  const month = Number(parts.month);
  const day = Number(parts.day);
  if (!Number.isFinite(year) || !Number.isFinite(month) || !Number.isFinite(day)) {
    return null;
  }
  const rawHour = Number(parts.hour || 0);
  const hour = rawHour === 24 ? 0 : rawHour;
  const minute = Number(parts.minute || 0);

  const yyyy = String(year).padStart(4, '0');
  const mm = String(month).padStart(2, '0');
  const dd = String(day).padStart(2, '0');
  const hh = String(hour).padStart(2, '0');
  const min = String(minute).padStart(2, '0');

  return {
    year,
    month,
    day,
    dateKey: `${yyyy}-${mm}-${dd}`,
    monthDay: `${mm}/${dd}`,
    hhmm: `${hh}:${min}`,
  };
}

/**
 * Convert a timestamp into a `YYYY-MM-DD` date key in the target timezone.
 * @param {Date|string|number} value
 * @param {string} [timeZone='Asia/Shanghai']
 * @returns {string}
 */
export function toBeijingDateKey(value, timeZone = DEFAULT_EDITORIAL_TIME_ZONE) {
  return getBeijingParts(value, timeZone)?.dateKey || '';
}

/**
 * Format a `YYYY-MM-DD` dateKey into Chinese weekday & optional relative day label (`今日` / `昨日`).
 * @param {string} dateKey
 * @param {string} [todayDateKey]
 * @returns {{ dateKey: string, weekdayZh: string, monthDayZh: string, relativeLabel: string }}
 */
export function describeDateKey(dateKey, todayDateKey = '') {
  const match = String(dateKey || '').trim().match(DATE_KEY_RE);
  if (!match) {
    return {
      dateKey: String(dateKey || '未知日期'),
      weekdayZh: '',
      monthDayZh: String(dateKey || '未知日期'),
      relativeLabel: '',
    };
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const utcDayDate = new Date(Date.UTC(year, month - 1, day));
  const weekdayZh = WEEKDAY_LABELS_ZH[utcDayDate.getUTCDay()] || '';
  const monthDayZh = `${month}月${day}日`;

  let relativeLabel = '';
  const todayMatch = String(todayDateKey || '').trim().match(DATE_KEY_RE);
  if (todayMatch) {
    const todayUtcMs = Date.UTC(
      Number(todayMatch[1]),
      Number(todayMatch[2]) - 1,
      Number(todayMatch[3])
    );
    const diffDays = Math.round((todayUtcMs - utcDayDate.getTime()) / (24 * 60 * 60 * 1000));
    if (diffDays === 0) relativeLabel = '今日';
    else if (diffDays === 1) relativeLabel = '昨日';
    else if (diffDays === 2) relativeLabel = '前日';
  }

  return {
    dateKey: `${match[1]}-${match[2]}-${match[3]}`,
    weekdayZh,
    monthDayZh,
    relativeLabel,
  };
}

/**
 * Extract numeric importance score from an event (0..10).
 * @param {object} ev
 * @returns {number}
 */
export function getEventScore(ev) {
  const raw = Number(ev?.importanceScore ?? ev?.algoScore ?? 0);
  return Number.isFinite(raw) ? raw : 0;
}

/**
 * Resolve the primary display/chronological timestamp ISO string for an event.
 * Prefers `publishedAt`, then latest valid `sources[].publishedAt`, then `createdAt`.
 * @param {object} ev
 * @param {string} [fallbackIso='']
 * @returns {string}
 */
export function resolveEventPrimaryIso(ev, fallbackIso = '') {
  if (ev?.publishedAt && toEpochMs(ev.publishedAt) > 0) {
    return String(ev.publishedAt);
  }
  if (Array.isArray(ev?.sources)) {
    let bestIso = '';
    let bestMs = 0;
    for (const src of ev.sources) {
      const ms = toEpochMs(src?.publishedAt);
      if (ms > bestMs) {
        bestMs = ms;
        bestIso = String(src.publishedAt);
      }
    }
    if (bestIso) return bestIso;
  }
  if (ev?.createdAt && toEpochMs(ev.createdAt) > 0) {
    return String(ev.createdAt);
  }
  return fallbackIso ? String(fallbackIso) : '';
}

/**
 * Resolve epoch milliseconds for an event's occurrence time.
 * @param {object} ev
 * @param {string} [fallbackIso='']
 * @returns {number}
 */
export function resolveEventTimestampMs(ev, fallbackIso = '') {
  const primaryIso = resolveEventPrimaryIso(ev, fallbackIso);
  const ms = toEpochMs(primaryIso);
  if (ms > 0) return ms;
  if (typeof ev?.dateKey === 'string' && DATE_KEY_RE.test(ev.dateKey.trim())) {
    return toEpochMs(`${ev.dateKey.trim()}T00:00:00+08:00`);
  }
  return 0;
}

/**
 * Resolve the Beijing calendar `YYYY-MM-DD` dateKey for an event so that its date group
 * always matches the `publishedAt || createdAt` timestamp displayed on the card,
 * while respecting explicit backdated `dateKey` fixtures.
 * @param {object} ev
 * @param {string} [timeZone='Asia/Shanghai']
 * @returns {string}
 */
export function resolveEventDateKey(ev, timeZone = DEFAULT_EDITORIAL_TIME_ZONE) {
  const rawDateKey =
    typeof ev?.dateKey === 'string' && DATE_KEY_RE.test(ev.dateKey.trim())
      ? ev.dateKey.trim()
      : '';
  const pubKey = ev?.publishedAt ? toBeijingDateKey(ev.publishedAt, timeZone) : '';
  const createdKey = ev?.createdAt ? toBeijingDateKey(ev.createdAt, timeZone) : '';

  if (pubKey) {
    if (!rawDateKey || pubKey === rawDateKey || ev.publishedAt !== ev.createdAt) {
      return pubKey;
    }
  }
  if (rawDateKey) return rawDateKey;
  if (createdKey) return createdKey;

  const sourceIso = resolveEventPrimaryIso(ev);
  const sourceKey = sourceIso ? toBeijingDateKey(sourceIso, timeZone) : '';
  return sourceKey || '0000-00-00';
}

/**
 * Comparator for LiveFeed:
 *   1. Calendar Date (`YYYY-MM-DD`, Beijing time) descending — newest day first
 *   2. Importance Score descending — highest-priority event of that day at #1
 *   3. Breaking flag descending
 *   4. Event timestamp (`publishedAt || createdAt`) descending
 *   5. Deterministic `id` tie-breaker
 */
export function compareEventsByDateThenScore(
  a,
  b,
  { breakingThreshold = 8.5, timeZone = DEFAULT_EDITORIAL_TIME_ZONE } = {}
) {
  const dateA = resolveEventDateKey(a, timeZone);
  const dateB = resolveEventDateKey(b, timeZone);
  if (dateA !== dateB) {
    return dateB.localeCompare(dateA);
  }

  const scoreA = getEventScore(a);
  const scoreB = getEventScore(b);
  if (scoreB !== scoreA) {
    return scoreB - scoreA;
  }

  const breakingA = Number(Boolean(a?.isBreaking || scoreA >= breakingThreshold));
  const breakingB = Number(Boolean(b?.isBreaking || scoreB >= breakingThreshold));
  if (breakingB !== breakingA) {
    return breakingB - breakingA;
  }

  const timeDiff = resolveEventTimestampMs(b) - resolveEventTimestampMs(a);
  if (timeDiff !== 0) {
    return timeDiff;
  }

  return String(a?.id || '').localeCompare(String(b?.id || ''));
}

/**
 * Return a new array of events sorted by Date descending, then Score descending.
 * @param {Array<object>} events
 * @param {{ breakingThreshold?: number, timeZone?: string }} [options]
 * @returns {Array<object>}
 */
export function sortEventsByDateAndScore(events = [], options = {}) {
  if (!Array.isArray(events) || events.length === 0) return [];
  return [...events].sort((a, b) => compareEventsByDateThenScore(a, b, options));
}

/**
 * Comparator for LiveFeed "纯时间线模式" (pure reverse-chronological order):
 *   1. Occurrence timestamp (`publishedAt` -> `sources[].publishedAt` -> `createdAt`) descending
 *   2. Importance Score descending (only on identical millisecond timestamp)
 *   3. Breaking flag descending
 *   4. Deterministic `id` tie-breaker
 */
export function compareEventsByTimeDesc(a, b, { breakingThreshold = 8.5 } = {}) {
  const timeDiff = resolveEventTimestampMs(b) - resolveEventTimestampMs(a);
  if (timeDiff !== 0) {
    return timeDiff;
  }

  const scoreA = getEventScore(a);
  const scoreB = getEventScore(b);
  if (scoreB !== scoreA) {
    return scoreB - scoreA;
  }

  const breakingA = Number(Boolean(a?.isBreaking || scoreA >= breakingThreshold));
  const breakingB = Number(Boolean(b?.isBreaking || scoreB >= breakingThreshold));
  if (breakingB !== breakingA) {
    return breakingB - breakingA;
  }

  return String(a?.id || '').localeCompare(String(b?.id || ''));
}

/**
 * Return a new array of events sorted strictly by timestamp descending (pure timeline order).
 * @param {Array<object>} events
 * @param {{ breakingThreshold?: number }} [options]
 * @returns {Array<object>}
 */
export function sortEventsByTimeDesc(events = [], options = {}) {
  if (!Array.isArray(events) || events.length === 0) return [];
  return [...events].sort((a, b) => compareEventsByTimeDesc(a, b, options));
}

/**
 * Build an enriched reverse-chronological timeline array for LiveFeed "纯时间线模式",
 * attaching pre-parsed Beijing clock (`HH:mm`), `MM/DD`, and `YYYY-MM-DD` date milestone fields.
 * @param {Array<object>} events
 * @param {{ breakingThreshold?: number, timeZone?: string }} [options]
 * @returns {Array<object>}
 */
export function buildLiveFeedTimeline(
  events = [],
  {
    breakingThreshold = 8.5,
    timeZone = DEFAULT_EDITORIAL_TIME_ZONE,
  } = {}
) {
  const sorted = sortEventsByTimeDesc(events, { breakingThreshold });
  if (sorted.length === 0) return [];

  return sorted.map((ev) => {
    const displayIso = resolveEventPrimaryIso(ev);
    const parts = displayIso ? getBeijingParts(displayIso, timeZone) : null;
    return {
      ...ev,
      timelineIso: displayIso,
      timelineMs: resolveEventTimestampMs(ev),
      timelineDateKey: parts?.dateKey || resolveEventDateKey(ev, timeZone),
      timelineMonthDay: parts?.monthDay || '',
      timelineHHMM: parts?.hhmm || '',
    };
  });
}

/**
 * Sort events by Date descending, then Score descending, and partition into daily sections
 * so the #1 highest-priority event of each day is immediately visible at the top of its day group.
 * @param {Array<object>} events
 * @param {{ breakingThreshold?: number, timeZone?: string, now?: Date|string|number }} [options]
 */
export function groupEventsByDate(
  events = [],
  {
    breakingThreshold = 8.5,
    timeZone = DEFAULT_EDITORIAL_TIME_ZONE,
    now = new Date(),
  } = {}
) {
  const sorted = sortEventsByDateAndScore(events, { breakingThreshold, timeZone });
  if (sorted.length === 0) return [];

  const todayDateKey = toBeijingDateKey(now, timeZone);
  const groups = [];
  let currentGroup = null;

  for (const ev of sorted) {
    const dateKey = resolveEventDateKey(ev, timeZone);
    const score = getEventScore(ev);
    const isBreaking = Boolean(ev?.isBreaking || score >= breakingThreshold);

    if (!currentGroup || currentGroup.dateKey !== dateKey) {
      const meta = describeDateKey(dateKey, todayDateKey);
      currentGroup = {
        ...meta,
        topScore: score,
        breakingCount: isBreaking ? 1 : 0,
        events: [ev],
      };
      groups.push(currentGroup);
    } else {
      currentGroup.events.push(ev);
      if (score > currentGroup.topScore) {
        currentGroup.topScore = score;
      }
      if (isBreaking) {
        currentGroup.breakingCount += 1;
      }
    }
  }

  return groups;
}

/**
 * Resolve `YYYY-MM-DD` dateKey for a digest briefing.
 * @param {object} digest
 * @param {string} [timeZone='Asia/Shanghai']
 * @returns {string}
 */
export function resolveDigestDateKey(digest, timeZone = DEFAULT_EDITORIAL_TIME_ZONE) {
  if (typeof digest?.dateKey === 'string' && DATE_KEY_RE.test(digest.dateKey.trim())) {
    return digest.dateKey.trim();
  }
  if (typeof digest?.periodKey === 'string') {
    const match = digest.periodKey.trim().match(PERIOD_DATE_PREFIX_RE);
    if (match?.[1]) return match[1];
  }
  if (digest?.createdAt) {
    const derived = toBeijingDateKey(digest.createdAt, timeZone);
    if (derived) return derived;
  }
  return '0000-00-00';
}

/**
 * Resolve chronological slot rank within a single date:
 *   morning (08:00) -> 1
 *   evening (20:00) -> 2
 * @param {object} digest
 * @returns {number}
 */
export function resolveDigestSlotRank(digest) {
  const explicitSlot = String(digest?.slot || '').trim().toLowerCase();
  if (explicitSlot === 'evening') return 2;
  if (explicitSlot === 'morning') return 1;

  const periodMatch = String(digest?.periodKey || digest?.id || '')
    .trim()
    .match(PERIOD_DATE_PREFIX_RE);
  const inferred = periodMatch?.[2]?.toLowerCase();
  if (inferred === 'evening') return 2;
  if (inferred === 'morning') return 1;
  return 0;
}

/**
 * Sort digest editions along a strict chronological timeline (`dateKey` + `morning/evening` slot + `createdAt`).
 * @param {Array<object>} digests
 * @param {{ direction?: 'desc'|'asc', timeZone?: string }} [options]
 * @returns {Array<object>}
 */
export function sortDigestsChronologically(
  digests = [],
  { direction = 'desc', timeZone = DEFAULT_EDITORIAL_TIME_ZONE } = {}
) {
  if (!Array.isArray(digests) || digests.length === 0) return [];
  const factor = direction === 'asc' ? 1 : -1;

  return [...digests].sort((a, b) => {
    const dateA = resolveDigestDateKey(a, timeZone);
    const dateB = resolveDigestDateKey(b, timeZone);
    if (dateA !== dateB) {
      return factor * dateA.localeCompare(dateB);
    }

    const slotA = resolveDigestSlotRank(a);
    const slotB = resolveDigestSlotRank(b);
    if (slotA !== slotB) {
      return factor * (slotA - slotB);
    }

    const timeA = toEpochMs(a?.createdAt);
    const timeB = toEpochMs(b?.createdAt);
    if (timeA !== timeB) {
      return factor * (timeA - timeB);
    }

    return String(a?.id || a?.periodKey || '').localeCompare(String(b?.id || b?.periodKey || ''));
  });
}

/**
 * Group chronologically sorted digest editions by calendar date for the left edition timeline rail.
 * @param {Array<object>} digests
 * @param {{ direction?: 'desc'|'asc', timeZone?: string, now?: Date|string|number }} [options]
 */
export function groupDigestsByDate(
  digests = [],
  {
    direction = 'desc',
    timeZone = DEFAULT_EDITORIAL_TIME_ZONE,
    now = new Date(),
  } = {}
) {
  const sorted = sortDigestsChronologically(digests, { direction, timeZone });
  if (sorted.length === 0) return [];

  const todayDateKey = toBeijingDateKey(now, timeZone);
  const groups = [];
  let current = null;

  for (const digest of sorted) {
    const dateKey = resolveDigestDateKey(digest, timeZone);
    if (!current || current.dateKey !== dateKey) {
      const meta = describeDateKey(dateKey, todayDateKey);
      current = {
        ...meta,
        digests: [digest],
      };
      groups.push(current);
    } else {
      current.digests.push(digest);
    }
  }

  return groups;
}

/**
 * Extract domain events array from a digest document (`domains` or `sections`).
 * @param {object} digest
 * @param {string} domainKey
 * @returns {Array<object>}
 */
export function extractDigestDomainEvents(digest, domainKey) {
  const map =
    digest?.domains && typeof digest.domains === 'object'
      ? digest.domains
      : digest?.sections && typeof digest.sections === 'object'
        ? digest.sections
        : null;
  if (!map) return [];
  const raw = map[domainKey];
  if (Array.isArray(raw)) return raw;
  if (raw && Array.isArray(raw.events)) return raw.events;
  if (raw && Array.isArray(raw.items)) return raw.items;
  return [];
}

/**
 * Build a unified, deduplicated chronological event timeline for a single morning/evening digest,
 * merging all 4 domain sections and `overnightBreaking` items, ordered by timestamp (`desc` newest-first by default).
 * @param {object} digest
 * @param {{
 *   direction?: 'desc'|'asc',
 *   breakingThreshold?: number,
 *   timeZone?: string
 * }} [options]
 */
export function buildDigestEventTimeline(
  digest,
  {
    direction = 'desc',
    breakingThreshold = 8.5,
    timeZone = DEFAULT_EDITORIAL_TIME_ZONE,
  } = {}
) {
  if (!digest || typeof digest !== 'object') return [];

  const mergedByKey = new Map();
  const fallbackIso = digest.createdAt || '';
  const fallbackDateKey = resolveDigestDateKey(digest, timeZone);

  const makeDedupKey = (ev, fallbackDomain, idx) => {
    if (ev?.id) return `id:${ev.id}`;
    const title = String(ev?.titleZh || ev?.algoTitle || '').trim();
    if (title) return `title:${title}`;
    return `idx:${fallbackDomain}:${idx}`;
  };

  for (const domainKey of DIGEST_DOMAIN_ORDER) {
    const items = extractDigestDomainEvents(digest, domainKey);
    items.forEach((ev, idx) => {
      if (!ev || typeof ev !== 'object') return;
      const key = makeDedupKey(ev, domainKey, idx);
      if (!mergedByKey.has(key)) {
        mergedByKey.set(key, {
          ...ev,
          domain: ev.domain || domainKey,
          isOvernightBreaking: false,
        });
      }
    });
  }

  if (Array.isArray(digest.overnightBreaking)) {
    digest.overnightBreaking.forEach((ev, idx) => {
      if (!ev || typeof ev !== 'object') return;
      const key = makeDedupKey(ev, 'overnight', idx);
      const existing = mergedByKey.get(key);
      if (existing) {
        mergedByKey.set(key, {
          ...ev,
          ...existing,
          domain: existing.domain || ev.domain || 'geopolitics',
          publishedAt: existing.publishedAt || ev.publishedAt,
          createdAt: existing.createdAt || ev.createdAt,
          sources:
            Array.isArray(existing.sources) && existing.sources.length > 0
              ? existing.sources
              : Array.isArray(ev.sources)
                ? ev.sources
                : [],
          isOvernightBreaking: true,
        });
      } else {
        mergedByKey.set(key, {
          ...ev,
          domain: ev.domain || 'geopolitics',
          isOvernightBreaking: true,
        });
      }
    });
  }

  const enriched = Array.from(mergedByKey.values()).map((ev) => {
    const displayIso = resolveEventPrimaryIso(ev, fallbackIso);
    const timeMs = resolveEventTimestampMs(ev, fallbackIso);
    const parts = displayIso ? getBeijingParts(displayIso, timeZone) : null;
    const score = getEventScore(ev);
    const isBreaking = Boolean(
      ev.isBreaking || ev.isOvernightBreaking || score >= breakingThreshold
    );

    return {
      ...ev,
      score,
      isBreaking,
      timelineIso: displayIso,
      timelineMs: timeMs,
      timelineDateKey: parts?.dateKey || resolveEventDateKey(ev, timeZone) || fallbackDateKey,
      timelineMonthDay: parts?.monthDay || '',
      timelineHHMM: parts?.hhmm || '',
    };
  });

  const factor = direction === 'asc' ? 1 : -1;
  enriched.sort((a, b) => {
    if (a.timelineMs !== b.timelineMs) {
      return factor * (a.timelineMs - b.timelineMs);
    }
    if (b.score !== a.score) {
      return b.score - a.score;
    }
    return String(a.id || a.titleZh || '').localeCompare(String(b.id || b.titleZh || ''));
  });

  return enriched;
}
