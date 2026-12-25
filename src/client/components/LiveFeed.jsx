import { useMemo, useState } from 'react';
import {
  AlertCircle,
  Archive,
  Award,
  CalendarDays,
  ChevronDown,
  ChevronUp,
  Clock,
  ExternalLink,
  Newspaper,
  RefreshCw,
  Search,
  Send,
  SlidersHorizontal,
  Sparkles,
  Star,
} from 'lucide-react';
import {
  buildLiveFeedTimeline,
  describeDateKey,
  getEventScore,
  groupEventsByDate,
  resolveEventPrimaryIso,
  toBeijingDateKey,
} from '../lib/editorialOrder.js';

export const DOMAIN_META = {
  tech_ai: {
    id: 'tech_ai',
    label: '科技与 AI',
    fullLabel: '科技与 AI 前沿',
    badgeClass: 'bg-indigo-50 text-indigo-800 border-indigo-200/80',
    activePillClass: 'bg-indigo-900 text-white border-indigo-900',
  },
  geopolitics: {
    id: 'geopolitics',
    label: '全球突发与地缘',
    fullLabel: '全球突发与地缘',
    badgeClass: 'bg-rose-50 text-rose-800 border-rose-200/80',
    activePillClass: 'bg-rose-900 text-white border-rose-900',
  },
  macro_finance: {
    id: 'macro_finance',
    label: '宏观财经',
    fullLabel: '宏观经济与金融',
    badgeClass: 'bg-amber-50 text-amber-800 border-amber-200/80',
    activePillClass: 'bg-amber-900 text-white border-amber-900',
  },
  science: {
    id: 'science',
    label: '基础科学突破',
    fullLabel: '学术与基础科学突破',
    badgeClass: 'bg-violet-50 text-violet-800 border-violet-200/80',
    activePillClass: 'bg-violet-900 text-white border-violet-900',
  },
};

function formatBeijingTime(isoString) {
  if (!isoString) return '时间未知';
  const date = new Date(isoString);
  if (Number.isNaN(date.getTime())) return String(isoString);
  return new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(date);
}

function getScoreStyle(score, threshold = 8.5) {
  const num = Number(score || 0);
  if (num >= threshold) {
    return 'text-rose-800 bg-rose-50 border-rose-200/80';
  }
  if (num >= 7.5) {
    return 'text-amber-900 bg-amber-50 border-amber-200/80';
  }
  return 'text-[#334155] bg-[#F4F1EA] border-[#E4E0D8]';
}

export default function LiveFeed({
  events = [],
  loading,
  error,
  breakingThreshold = 8.5,
  liveSyncActive = false,
  runningCollect = false,
  runningDigest = false,
  sortMode,
  defaultSortMode = 'date_score', // 'date_score' | 'timeline'
  onSortModeChange,
  onToggleStar,
  onRunNow,
  onPushDigestNow,
  onRefresh,
}) {
  const [internalSortMode, setInternalSortMode] = useState(
    defaultSortMode === 'timeline' ? 'timeline' : 'date_score'
  );
  const effectiveSortMode =
    sortMode === 'timeline' || sortMode === 'date_score' ? sortMode : internalSortMode;

  const [selectedDomain, setSelectedDomain] = useState('all');
  const [minScore, setMinScore] = useState(0);
  const [breakingOnly, setBreakingOnly] = useState(false);
  const [starredOnly, setStarredOnly] = useState(false);
  const [curationFilter, setCurationFilter] = useState('all'); // all | agy | algo_fallback
  const [searchQuery, setSearchQuery] = useState('');
  const [expandedIds, setExpandedIds] = useState(() => new Set());
  const [starringIds, setStarringIds] = useState(() => new Set());

  function handleChangeSortMode(nextMode) {
    if (nextMode !== 'date_score' && nextMode !== 'timeline') return;
    setInternalSortMode(nextMode);
    onSortModeChange?.(nextMode);
  }

  const domainCounts = useMemo(() => {
    const counts = { all: events.length, tech_ai: 0, geopolitics: 0, macro_finance: 0, science: 0 };
    for (const ev of events) {
      if (counts[ev.domain] !== undefined) {
        counts[ev.domain] += 1;
      }
    }
    return counts;
  }, [events]);

  const filteredEvents = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return events.filter((ev) => {
      if (selectedDomain !== 'all' && ev.domain !== selectedDomain) return false;
      const score = getEventScore(ev);
      if (score < minScore) return false;
      if (breakingOnly && !(ev.isBreaking || score >= breakingThreshold)) return false;
      if (starredOnly && !ev.starred) return false;
      if (curationFilter !== 'all') {
        const mode = ev.curatedBy === 'agy' ? 'agy' : 'algo_fallback';
        if (mode !== curationFilter) return false;
      }
      if (q) {
        const haystack = [
          ev.titleZh,
          ev.algoTitle,
          ev.summaryZh,
          ev.algoSummary,
          ...(Array.isArray(ev.tags) ? ev.tags : []),
          ...(Array.isArray(ev.sources)
            ? ev.sources.map((s) => `${s.sourceName || s.name || ''} ${s.title || ''}`)
            : []),
        ]
          .filter(Boolean)
          .join(' ')
          .toLowerCase();
        if (!haystack.includes(q)) return false;
      }
      return true;
    });
  }, [
    events,
    selectedDomain,
    minScore,
    breakingOnly,
    starredOnly,
    curationFilter,
    searchQuery,
    breakingThreshold,
  ]);

  // Mode 1: Beijing calendar date desc -> importance score desc -> timestamp desc
  const dailyGroups = useMemo(() => {
    return groupEventsByDate(filteredEvents, { breakingThreshold });
  }, [filteredEvents, breakingThreshold]);

  // Mode 2: Pure reverse-chronological timeline (strictly newest timestamp first)
  const timelineEvents = useMemo(() => {
    return buildLiveFeedTimeline(filteredEvents, { breakingThreshold });
  }, [filteredEvents, breakingThreshold]);

  const todayBeijingKey = useMemo(() => toBeijingDateKey(new Date()), []);

  function toggleExpanded(id) {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  async function handleStarClick(ev) {
    if (starringIds.has(ev.id)) return;
    setStarringIds((prev) => new Set(prev).add(ev.id));
    try {
      await onToggleStar?.(ev);
    } finally {
      setStarringIds((prev) => {
        const next = new Set(prev);
        next.delete(ev.id);
        return next;
      });
    }
  }

  function renderTagsAndSources(ev, sources, tags) {
    const expanded = expandedIds.has(ev.id);
    return (
      <>
        <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
          <div className="flex flex-wrap items-center gap-1.5">
            {tags.slice(0, 5).map((tag) => (
              <span
                key={tag}
                className="rounded bg-[#F4F1EA] px-2 py-0.5 text-[11px] text-[#475569]"
              >
                #{tag}
              </span>
            ))}
          </div>

          {sources.length > 0 && (
            <button
              type="button"
              onClick={() => toggleExpanded(ev.id)}
              aria-expanded={expanded}
              className="inline-flex items-center gap-1 text-xs font-medium text-[#334155] hover:text-[#0F172A] transition cursor-pointer"
            >
              <span>
                {expanded ? '收起原始信源' : `展开 ${sources.length} 条权威原始出处`}
              </span>
              {expanded ? (
                <ChevronUp className="h-3.5 w-3.5" aria-hidden="true" />
              ) : (
                <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
              )}
            </button>
          )}
        </div>

        {expanded && sources.length > 0 && (
          <div className="mt-3 rounded-lg border border-[#E4E0D8] bg-[#F7F5F0]/80 divide-y divide-[#E4E0D8]">
            {sources.map((src, idx) => (
              <div
                key={`${ev.id}-src-${idx}`}
                className="px-3.5 py-2.5 flex items-start justify-between gap-3"
              >
                <div className="min-w-0 space-y-0.5">
                  <div className="flex items-center gap-2 text-[11px] text-[#64748B]">
                    <span className="font-semibold text-[#1E293B]">
                      {src.sourceName || src.name || '原始信源'}
                    </span>
                    {src.publishedAt && (
                      <span className="font-mono-tabular">
                        {formatBeijingTime(src.publishedAt)}
                      </span>
                    )}
                  </div>
                  {src.title && (
                    <p className="text-xs font-medium text-[#0F172A] leading-snug">{src.title}</p>
                  )}
                  {src.snippet && (
                    <p className="text-[11.5px] text-[#475569] leading-relaxed line-clamp-2">
                      {src.snippet}
                    </p>
                  )}
                </div>

                {src.url && (
                  <a
                    href={src.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="shrink-0 inline-flex items-center gap-1 rounded border border-[#D4CFC4] bg-white px-2.5 py-1 text-[11px] font-medium text-[#0F172A] hover:bg-[#F4F1EA] transition"
                  >
                    <span>原文</span>
                    <ExternalLink className="h-3 w-3" aria-hidden="true" />
                  </a>
                )}
              </div>
            ))}
          </div>
        )}
      </>
    );
  }

  function renderStarButton(ev) {
    return (
      <button
        type="button"
        disabled={starringIds.has(ev.id)}
        onClick={() => handleStarClick(ev)}
        aria-label={ev.starred ? '取消收藏该情报' : '收藏该情报（永久保留）'}
        title={ev.starred ? '已收藏（永久保留，不参与自动清理）' : '点击收藏'}
        className={`shrink-0 rounded-lg border p-2 transition cursor-pointer ${
          ev.starred
            ? 'border-amber-300 bg-amber-50 text-amber-700'
            : 'border-[#E4E0D8] bg-white text-[#94A3B8] hover:text-[#0F172A] hover:border-[#CBD5E1]'
        }`}
      >
        <Star
          className={`h-4 w-4 ${ev.starred ? 'fill-amber-500 text-amber-600' : ''}`}
          aria-hidden="true"
        />
      </button>
    );
  }

  return (
    <div className="space-y-5 animate-editorial-in">
      {/* Control Toolbar */}
      <div className="editorial-sheet rounded-xl p-4 sm:p-5 space-y-4">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
          <div className="relative flex-1 max-w-xl">
            <Search
              className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-[#64748B]"
              aria-hidden="true"
            />
            <input
              id="input-feed-search"
              type="search"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="检索中文标题、摘要、标签或权威信源名称…"
              className="w-full rounded-lg border border-[#D4CFC4] bg-[#FFFEFC] pl-9 pr-3 py-2 text-sm text-[#0F172A] placeholder:text-[#94A3B8] focus:border-[#0F172A] focus:outline-none"
            />
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              id="btn-run-collect-now"
              type="button"
              disabled={runningCollect}
              onClick={onRunNow}
              className="inline-flex items-center gap-1.5 rounded-lg bg-[#0F172A] px-3.5 py-2 text-xs font-medium text-white hover:bg-[#1E293B] disabled:opacity-55 transition cursor-pointer"
            >
              <RefreshCw
                className={`h-3.5 w-3.5 ${runningCollect ? 'animate-spin' : ''}`}
                aria-hidden="true"
              />
              <span>{runningCollect ? '正在采集全网信源…' : '立即采集'}</span>
            </button>

            <button
              id="btn-push-digest-now"
              type="button"
              disabled={runningDigest}
              onClick={onPushDigestNow}
              className="inline-flex items-center gap-1.5 rounded-lg border border-[#D4CFC4] bg-white px-3.5 py-2 text-xs font-medium text-[#0F172A] hover:bg-[#F7F5F0] disabled:opacity-55 transition cursor-pointer"
            >
              <Send className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{runningDigest ? '正在生成简报…' : '立即生成简报'}</span>
            </button>
          </div>
        </div>

        {/* Domain Pills */}
        <div className="flex flex-wrap items-center gap-2 pt-1">
          <button
            type="button"
            onClick={() => setSelectedDomain('all')}
            className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-medium transition cursor-pointer ${
              selectedDomain === 'all'
                ? 'bg-[#0F172A] text-white border-[#0F172A]'
                : 'bg-white text-[#334155] border-[#D4CFC4] hover:bg-[#F7F5F0]'
            }`}
          >
            <span>全部领域</span>
            <span className="font-mono-tabular text-[11px] opacity-80">{domainCounts.all}</span>
          </button>

          {Object.values(DOMAIN_META).map((domain) => {
            const active = selectedDomain === domain.id;
            return (
              <button
                key={domain.id}
                type="button"
                onClick={() => setSelectedDomain(domain.id)}
                className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-medium transition cursor-pointer ${
                  active
                    ? domain.activePillClass
                    : 'bg-white text-[#334155] border-[#D4CFC4] hover:bg-[#F7F5F0]'
                }`}
              >
                <span>{domain.label}</span>
                <span className="font-mono-tabular text-[11px] opacity-80">
                  {domainCounts[domain.id] ?? 0}
                </span>
              </button>
            );
          })}
        </div>

        {/* Secondary Precision Filters */}
        <div className="flex flex-wrap items-center justify-between gap-4 pt-3 border-t border-[#EAE6DF]">
          <div className="flex flex-wrap items-center gap-4">
            <label className="inline-flex items-center gap-2.5 text-xs text-[#334155]">
              <SlidersHorizontal className="h-3.5 w-3.5 text-[#64748B]" aria-hidden="true" />
              <span>最低重要度</span>
              <input
                id="slider-min-score"
                type="range"
                min="0"
                max="9.5"
                step="0.5"
                value={minScore}
                onChange={(e) => setMinScore(Number(e.target.value))}
                className="editorial-range w-24 sm:w-28"
              />
              <span className="font-mono-tabular font-semibold text-[#0F172A] w-8">
                {minScore.toFixed(1)}
              </span>
            </label>

            <button
              type="button"
              onClick={() => setBreakingOnly((v) => !v)}
              aria-pressed={breakingOnly}
              className={`rounded-md border px-2.5 py-1 text-xs font-medium transition cursor-pointer ${
                breakingOnly
                  ? 'border-rose-300 bg-rose-50 text-rose-900'
                  : 'border-[#D4CFC4] bg-white text-[#475569] hover:bg-[#F7F5F0]'
              }`}
            >
              仅看突发 (≥{Number(breakingThreshold).toFixed(1)})
            </button>

            <button
              type="button"
              onClick={() => setStarredOnly((v) => !v)}
              aria-pressed={starredOnly}
              className={`inline-flex items-center gap-1 rounded-md border px-2.5 py-1 text-xs font-medium transition cursor-pointer ${
                starredOnly
                  ? 'border-amber-300 bg-amber-50 text-amber-900'
                  : 'border-[#D4CFC4] bg-white text-[#475569] hover:bg-[#F7F5F0]'
              }`}
            >
              <Star
                className={`h-3 w-3 ${starredOnly ? 'fill-amber-600 text-amber-600' : ''}`}
                aria-hidden="true"
              />
              <span>仅看收藏</span>
            </button>
          </div>

          <div className="flex items-center gap-3">
            <div
              role="group"
              aria-label="精炼模式筛选"
              className="inline-flex rounded-md border border-[#D4CFC4] bg-[#F4F1EA] p-0.5 text-xs"
            >
              {[
                { id: 'all', label: '全部引擎' },
                { id: 'agy', label: 'AGY 精炼' },
                { id: 'algo_fallback', label: '算法兜底' },
              ].map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => setCurationFilter(opt.id)}
                  className={`rounded px-2.5 py-1 font-medium transition cursor-pointer ${
                    curationFilter === opt.id
                      ? 'bg-white text-[#0F172A] shadow-xs'
                      : 'text-[#64748B] hover:text-[#0F172A]'
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>
        </div>
      </div>

      {error && (
        <div
          role="alert"
          className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-3.5 text-xs text-rose-900 flex items-center justify-between gap-3"
        >
          <div className="flex items-start gap-2.5">
            <AlertCircle className="h-4 w-4 mt-0.5 shrink-0 text-rose-700" aria-hidden="true" />
            <span>{error}</span>
          </div>
          {onRefresh && (
            <button
              type="button"
              onClick={onRefresh}
              className="shrink-0 rounded border border-rose-300 bg-white px-2.5 py-1 text-xs font-medium text-rose-900 hover:bg-rose-50 cursor-pointer"
            >
              重试
            </button>
          )}
        </div>
      )}

      {/* Stream Meta Header & Sort Mode Switcher */}
      <div className="flex flex-wrap items-center justify-between gap-3 px-1 text-xs text-[#64748B]">
        <div className="flex flex-wrap items-center gap-3">
          <span>
            当前展示 <strong className="font-mono-tabular text-[#0F172A]">{filteredEvents.length}</strong> 条情报
            {effectiveSortMode === 'date_score' && dailyGroups.length > 0 ? (
              <>
                {' '}· 共 <strong className="font-mono-tabular text-[#0F172A]">{dailyGroups.length}</strong> 个日期分组
              </>
            ) : null}
            {events.length !== filteredEvents.length ? `（总库 ${events.length} 条）` : ''}
          </span>

          <div
            role="group"
            aria-label="情报流排序与视图模式"
            className="inline-flex flex-wrap rounded-lg border border-[#D4CFC4] bg-[#F4F1EA] p-0.5 text-xs"
          >
            <button
              id="btn-feed-mode-date-score"
              type="button"
              aria-pressed={effectiveSortMode === 'date_score'}
              onClick={() => handleChangeSortMode('date_score')}
              className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 font-medium transition cursor-pointer ${
                effectiveSortMode === 'date_score'
                  ? 'bg-white text-[#0F172A] shadow-xs'
                  : 'text-[#64748B] hover:text-[#0F172A]'
              }`}
            >
              <CalendarDays className="h-3.5 w-3.5" aria-hidden="true" />
              <span>按日期排序 · 同日按分值优先</span>
            </button>

            <button
              id="btn-feed-mode-timeline"
              type="button"
              aria-pressed={effectiveSortMode === 'timeline'}
              onClick={() => handleChangeSortMode('timeline')}
              className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 font-medium transition cursor-pointer ${
                effectiveSortMode === 'timeline'
                  ? 'bg-white text-[#0F172A] shadow-xs'
                  : 'text-[#64748B] hover:text-[#0F172A]'
              }`}
            >
              <Clock className="h-3.5 w-3.5" aria-hidden="true" />
              <span>纯时间线模式</span>
            </button>
          </div>
        </div>

        <span className="inline-flex items-center gap-1.5">
          <span
            className={`h-2 w-2 rounded-full ${liveSyncActive ? 'bg-emerald-600' : 'bg-[#94A3B8]'}`}
            aria-hidden="true"
          />
          <span>{liveSyncActive ? '实时推送通道已连接' : '按需同步模式'}</span>
        </span>
      </div>

      {/* Stream Body */}
      {loading && events.length === 0 ? (
        <div className="editorial-sheet rounded-xl py-16 text-center space-y-2">
          <div className="inline-block h-5 w-5 animate-spin rounded-full border-2 border-[#CBD5E1] border-t-[#0F172A]" />
          <p className="text-xs text-[#64748B]">正在加载实时情报流…</p>
        </div>
      ) : filteredEvents.length === 0 ? (
        <div className="editorial-sheet rounded-xl py-16 px-6 text-center space-y-3">
          <Newspaper className="h-8 w-8 mx-auto text-[#94A3B8]" aria-hidden="true" />
          <h3 className="text-sm font-semibold text-[#0F172A]">
            {events.length === 0 ? '暂未入库高价值情报事件' : '当前筛选条件下暂无匹配情报'}
          </h3>
          <p className="text-xs text-[#64748B] max-w-md mx-auto leading-relaxed">
            {events.length === 0
              ? '点击上方「立即采集」即可触发 55+ 全球权威信源抓取与聚类，并等待 AGY 分析端精炼或自动生成简报。'
              : '尝试放宽最低重要度滑块、清除搜索词或切换回「全部领域」查看完整情报。'}
          </p>
        </div>
      ) : effectiveSortMode === 'timeline' ? (
        /* Mode 2: Pure Reverse-Chronological Timeline View (只按时间倒排) */
        <section
          id="feed-pure-timeline"
          aria-label="实时情报流纯时间线视图"
          className="editorial-sheet rounded-xl p-5 sm:p-6"
        >
          <ol className="space-y-0">
            {timelineEvents.map((ev, idx) => {
              const domain = DOMAIN_META[ev.domain] || DOMAIN_META.tech_ai;
              const score = getEventScore(ev);
              const isBreaking = Boolean(ev.isBreaking || score >= breakingThreshold);
              const sources = Array.isArray(ev.sources) ? ev.sources : [];
              const tags = Array.isArray(ev.tags) ? ev.tags : [];
              const isAgy = ev.curatedBy === 'agy';
              const prevDateKey = idx > 0 ? timelineEvents[idx - 1].timelineDateKey : '';
              const showDateMarker =
                Boolean(ev.timelineDateKey) && ev.timelineDateKey !== prevDateKey;
              const dateDesc = showDateMarker
                ? describeDateKey(ev.timelineDateKey, todayBeijingKey)
                : null;
              const isLast = idx === timelineEvents.length - 1;

              return (
                <li key={ev.id}>
                  {showDateMarker && dateDesc && (
                    <div className="flex items-center gap-2 pb-3 pt-1 first:pt-0">
                      <span className="hidden sm:inline-block sm:w-24 shrink-0 text-right pr-4 font-mono-tabular text-[11px] font-semibold text-[#475569]">
                        {dateDesc.relativeLabel || dateDesc.weekdayZh}
                      </span>
                      <div className="inline-flex items-center gap-2 rounded-md border border-[#E4E0D8] bg-[#F4F1EA] px-2.5 py-0.5 text-[11px] font-mono-tabular font-semibold text-[#334155]">
                        <span>{dateDesc.dateKey}</span>
                        {dateDesc.weekdayZh && <span>{dateDesc.weekdayZh}</span>}
                        {dateDesc.relativeLabel && (
                          <span className="sm:hidden text-[#0F172A]">
                            · {dateDesc.relativeLabel}
                          </span>
                        )}
                      </div>
                    </div>
                  )}

                  <div className="flex items-stretch">
                    {/* Desktop Left Timestamp Axis */}
                    <div className="hidden sm:flex sm:w-24 shrink-0 flex-col items-end pr-4 pt-1">
                      <span className="font-mono-tabular text-sm font-semibold text-[#0F172A] leading-tight">
                        {ev.timelineHHMM || '—'}
                      </span>
                      <span className="font-mono-tabular text-[10.5px] text-[#64748B]">
                        {ev.timelineMonthDay ? `${ev.timelineMonthDay} UTC+8` : 'UTC+8'}
                      </span>
                    </div>

                    {/* Vertical Timeline Spine + Node + Event Row */}
                    <div
                      className={`relative flex-1 min-w-0 pl-5 sm:pl-6 ${
                        isLast ? 'pb-1' : 'pb-6'
                      } border-l border-[#D4CFC4]`}
                    >
                      <span
                        aria-hidden="true"
                        className={`absolute -left-[5.5px] top-2 h-2.5 w-2.5 rounded-full ${
                          isBreaking
                            ? 'bg-rose-700 ring-4 ring-rose-100'
                            : idx === 0
                              ? 'bg-[#0F172A] ring-4 ring-[#EAE6DF]'
                              : 'border-[1.5px] border-[#0F172A] bg-[#FFFEFC] ring-4 ring-[#FFFEFC]'
                        }`}
                      />

                      <div className="flex items-start gap-3.5">
                        <div className="min-w-0 flex-1 space-y-2">
                          <div className="flex flex-wrap items-center gap-2 text-[11px]">
                            <span className="sm:hidden font-mono-tabular font-semibold text-[#0F172A]">
                              {ev.timelineMonthDay && ev.timelineHHMM
                                ? `${ev.timelineMonthDay} ${ev.timelineHHMM} UTC+8`
                                : `${formatBeijingTime(ev.timelineIso)} UTC+8`}
                            </span>

                            <span
                              title="综合重要度评分（满分 10.0）"
                              className={`inline-flex items-center rounded-md border px-2 py-0.5 font-mono-tabular text-xs font-semibold ${getScoreStyle(
                                score,
                                breakingThreshold
                              )}`}
                            >
                              {score.toFixed(1)}
                            </span>

                            {isBreaking && (
                              <span className="inline-flex items-center rounded-md border border-rose-200 bg-rose-50 px-2 py-0.5 font-semibold text-rose-800">
                                重磅突发
                              </span>
                            )}

                            <span
                              className={`inline-flex items-center rounded-md border px-2 py-0.5 font-medium ${domain.badgeClass}`}
                            >
                              {domain.label}
                            </span>

                            <span
                              className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 font-medium ${
                                isAgy
                                  ? 'bg-[#F0EDE6] text-[#1E293B] border-[#DDD8CE]'
                                  : 'bg-amber-50/70 text-amber-900 border-amber-200/70'
                              }`}
                            >
                              {isAgy && <Sparkles className="h-3 w-3" aria-hidden="true" />}
                              <span>{isAgy ? 'AGY 精炼' : '算法兜底'}</span>
                            </span>

                            {ev.breakingPushed && (
                              <span className="inline-flex items-center rounded-md bg-emerald-50 border border-emerald-200/70 px-2 py-0.5 font-medium text-emerald-800">
                                已飞书速报
                              </span>
                            )}

                            {ev.deferredToMorning && !ev.breakingPushed && (
                              <span className="inline-flex items-center rounded-md bg-slate-100 border border-slate-200 px-2 py-0.5 font-medium text-slate-700">
                                静默待晨报
                              </span>
                            )}

                            {ev.coldArchived && (
                              <span className="inline-flex items-center gap-1 text-[#64748B]">
                                <Archive className="h-3 w-3" aria-hidden="true" />
                                <span>已冷存</span>
                              </span>
                            )}
                          </div>

                          <h3 className="font-editorial text-base sm:text-[17px] font-semibold text-[#0F172A] leading-snug">
                            {ev.titleZh || ev.algoTitle || '未命名情报事件'}
                          </h3>

                          {(ev.summaryZh || ev.algoSummary) && (
                            <p className="text-xs sm:text-[13.5px] text-[#334155] leading-relaxed">
                              {ev.summaryZh || ev.algoSummary}
                            </p>
                          )}

                          {renderTagsAndSources(ev, sources, tags)}
                        </div>

                        {renderStarButton(ev)}
                      </div>
                    </div>
                  </div>
                </li>
              );
            })}
          </ol>
        </section>
      ) : (
        /* Mode 1 (Default): Grouped by Date & Ranked by Score */
        <div className="space-y-5">
          {dailyGroups.map((dayGroup) => (
            <section
              key={dayGroup.dateKey}
              id={`feed-day-${dayGroup.dateKey}`}
              aria-label={`${dayGroup.dateKey} 情报汇总`}
              className="editorial-sheet rounded-xl overflow-hidden"
            >
              {/* Daily Masthead Divider */}
              <div className="px-5 sm:px-6 py-3 bg-[#F4F1EA]/85 border-b border-[#E4E0D8] flex flex-wrap items-center justify-between gap-2.5">
                <div className="flex flex-wrap items-center gap-2">
                  <CalendarDays className="h-4 w-4 text-[#475569]" aria-hidden="true" />
                  {dayGroup.relativeLabel && (
                    <span
                      className={`inline-flex items-center rounded px-2 py-0.5 text-[11px] font-semibold tracking-wide ${
                        dayGroup.relativeLabel === '今日'
                          ? 'bg-[#0F172A] text-[#FFFEFC]'
                          : 'bg-[#E4E0D8] text-[#1E293B]'
                      }`}
                    >
                      {dayGroup.relativeLabel}
                    </span>
                  )}
                  <h2 className="font-mono-tabular text-sm font-semibold text-[#0F172A]">
                    {dayGroup.dateKey}
                  </h2>
                  {dayGroup.weekdayZh && (
                    <span className="text-xs font-medium text-[#64748B]">{dayGroup.weekdayZh}</span>
                  )}
                </div>

                <div className="flex flex-wrap items-center gap-2 text-[11px]">
                  <span className="inline-flex items-center gap-1 rounded border border-[#DDD8CE] bg-[#FFFEFC] px-2 py-0.5 font-mono-tabular font-medium text-[#334155]">
                    <span>最高分</span>
                    <strong className="text-[#0F172A]">{dayGroup.topScore.toFixed(1)}</strong>
                  </span>
                  {dayGroup.breakingCount > 0 && (
                    <span className="inline-flex items-center rounded border border-rose-200 bg-rose-50 px-2 py-0.5 font-mono-tabular font-medium text-rose-800">
                      重磅突发 {dayGroup.breakingCount}
                    </span>
                  )}
                  <span className="font-mono-tabular text-[#64748B]">
                    共 {dayGroup.events.length} 条
                  </span>
                </div>
              </div>

              <ul className="divide-y divide-[#EAE6DF]">
                {dayGroup.events.map((ev, rankIdx) => {
                  const domain = DOMAIN_META[ev.domain] || DOMAIN_META.tech_ai;
                  const score = getEventScore(ev);
                  const isBreaking = Boolean(ev.isBreaking || score >= breakingThreshold);
                  const isDayTop = rankIdx === 0;
                  const sources = Array.isArray(ev.sources) ? ev.sources : [];
                  const tags = Array.isArray(ev.tags) ? ev.tags : [];
                  const isAgy = ev.curatedBy === 'agy';
                  const displayIso = resolveEventPrimaryIso(ev);

                  return (
                    <li
                      key={ev.id}
                      className={`p-5 sm:px-6 transition-colors ${
                        isDayTop
                          ? 'bg-[#FAF6EE]/65 hover:bg-[#FAF6EE]'
                          : 'hover:bg-[#FAF8F4]/70'
                      }`}
                    >
                      <div className="flex items-start gap-4">
                        {/* Rank + Score Column */}
                        <div className="shrink-0 flex flex-col items-center gap-1 pt-0.5">
                          <span
                            className={`font-mono-tabular text-[10.5px] font-semibold tracking-tight ${
                              isDayTop ? 'text-[#0F172A]' : 'text-[#94A3B8]'
                            }`}
                          >
                            #{rankIdx + 1}
                          </span>
                          <div
                            title="综合重要度评分（满分 10.0）"
                            className={`w-12 py-1.5 rounded-lg border text-center font-mono-tabular text-sm font-semibold ${getScoreStyle(
                              score,
                              breakingThreshold
                            )}`}
                          >
                            {score.toFixed(1)}
                          </div>
                          {isBreaking && (
                            <span className="text-[10px] font-semibold tracking-wider text-rose-800 uppercase">
                              重磅突发
                            </span>
                          )}
                        </div>

                        {/* Content Column */}
                        <div className="min-w-0 flex-1 space-y-2">
                          <div className="flex flex-wrap items-center gap-2 text-[11px]">
                            {isDayTop && (
                              <span className="inline-flex items-center gap-1 rounded-md border border-[#0F172A] bg-[#0F172A] px-2 py-0.5 font-semibold text-[#FFFEFC]">
                                <Award className="h-3 w-3 text-amber-300" aria-hidden="true" />
                                <span>当日最高优</span>
                              </span>
                            )}

                            <span
                              className={`inline-flex items-center rounded-md border px-2 py-0.5 font-medium ${domain.badgeClass}`}
                            >
                              {domain.label}
                            </span>

                            <span
                              className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 font-medium ${
                                isAgy
                                  ? 'bg-[#F0EDE6] text-[#1E293B] border-[#DDD8CE]'
                                  : 'bg-amber-50/70 text-amber-900 border-amber-200/70'
                              }`}
                            >
                              {isAgy && <Sparkles className="h-3 w-3" aria-hidden="true" />}
                              <span>{isAgy ? 'AGY 精炼' : '算法兜底'}</span>
                            </span>

                            {ev.breakingPushed && (
                              <span className="inline-flex items-center rounded-md bg-emerald-50 border border-emerald-200/70 px-2 py-0.5 font-medium text-emerald-800">
                                已飞书速报
                              </span>
                            )}

                            {ev.deferredToMorning && !ev.breakingPushed && (
                              <span className="inline-flex items-center rounded-md bg-slate-100 border border-slate-200 px-2 py-0.5 font-medium text-slate-700">
                                静默待晨报
                              </span>
                            )}

                            {ev.coldArchived && (
                              <span className="inline-flex items-center gap-1 text-[#64748B]">
                                <Archive className="h-3 w-3" aria-hidden="true" />
                                <span>已冷存</span>
                              </span>
                            )}

                            <span className="font-mono-tabular text-[#64748B] ml-auto">
                              {formatBeijingTime(displayIso)} UTC+8
                            </span>
                          </div>

                          <h3 className="font-editorial text-base sm:text-[17px] font-semibold text-[#0F172A] leading-snug">
                            {ev.titleZh || ev.algoTitle || '未命名情报事件'}
                          </h3>

                          {(ev.summaryZh || ev.algoSummary) && (
                            <p className="text-xs sm:text-[13.5px] text-[#334155] leading-relaxed">
                              {ev.summaryZh || ev.algoSummary}
                            </p>
                          )}

                          {renderTagsAndSources(ev, sources, tags)}
                        </div>

                        {renderStarButton(ev)}
                      </div>
                    </li>
                  );
                })}
              </ul>
            </section>
          ))}
        </div>
      )}
    </div>
  );
}
