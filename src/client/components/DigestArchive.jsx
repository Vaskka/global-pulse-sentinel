import { useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  ArrowDownWideNarrow,
  ArrowUpNarrowWide,
  BookOpen,
  CheckCircle2,
  Clock,
  ExternalLink,
  Layers,
  Moon,
  Send,
  Sparkles,
  Sun,
} from 'lucide-react';
import { DOMAIN_META } from './LiveFeed.jsx';
import {
  DIGEST_DOMAIN_ORDER,
  buildDigestEventTimeline,
  describeDateKey,
  extractDigestDomainEvents,
  getBeijingParts,
  groupDigestsByDate,
  resolveEventPrimaryIso,
  sortDigestsChronologically,
  toBeijingDateKey,
} from '../lib/editorialOrder.js';

function formatBeijingDateTime(isoString) {
  if (!isoString) return '—';
  const date = new Date(isoString);
  if (Number.isNaN(date.getTime())) return String(isoString);
  return new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(date);
}

function formatBeijingShortTime(isoString) {
  const parts = getBeijingParts(isoString);
  if (!parts) return '';
  return `${parts.monthDay} ${parts.hhmm}`;
}

function resolveEditionClock(digest) {
  const parts = getBeijingParts(digest?.createdAt);
  if (parts?.hhmm) return parts.hhmm;
  return digest?.slot === 'morning' ? '08:00' : '20:00';
}

export default function DigestArchive({
  digests = [],
  loading,
  error,
  breakingThreshold = 8.5,
  onRepushDigest,
  onGenerateNow,
  generatingDigest = false,
}) {
  const [selectedId, setSelectedId] = useState('');
  const [viewMode, setViewMode] = useState('timeline'); // 'timeline' | 'domains'
  const [timelineOrder, setTimelineOrder] = useState('desc'); // 'desc' (最新在前) | 'asc' (从早到晚)
  const [repushingId, setRepushingId] = useState('');
  const [feedback, setFeedback] = useState({ type: '', message: '' });

  // Strict chronological edition sort: dateKey desc -> evening (20:00) before morning (08:00) -> createdAt desc
  const sortedDigests = useMemo(() => {
    return sortDigestsChronologically(digests, { direction: 'desc' });
  }, [digests]);

  const groupedEditionDays = useMemo(() => {
    return groupDigestsByDate(digests, { direction: 'desc' });
  }, [digests]);

  useEffect(() => {
    if (sortedDigests.length === 0) {
      setSelectedId('');
      return;
    }
    const stillExists = sortedDigests.some((d) => (d.id || d.periodKey) === selectedId);
    if (!selectedId || !stillExists) {
      setSelectedId(sortedDigests[0].id || sortedDigests[0].periodKey);
    }
  }, [sortedDigests, selectedId]);

  const activeDigest = useMemo(() => {
    return (
      sortedDigests.find((d) => (d.id || d.periodKey) === selectedId) || sortedDigests[0] || null
    );
  }, [sortedDigests, selectedId]);

  const timelineEvents = useMemo(() => {
    return buildDigestEventTimeline(activeDigest, {
      direction: timelineOrder,
      breakingThreshold,
    });
  }, [activeDigest, timelineOrder, breakingThreshold]);

  const todayBeijingKey = useMemo(() => toBeijingDateKey(new Date()), []);

  async function handleRepush(digest) {
    const id = digest.id || digest.periodKey;
    if (!id || repushingId) return;
    setFeedback({ type: '', message: '' });
    setRepushingId(id);
    try {
      await onRepushDigest?.(id);
      setFeedback({
        type: 'success',
        message: `简报「${digest.periodKey || id}」已重新推送至飞书。`,
      });
    } catch (err) {
      setFeedback({
        type: 'error',
        message: err?.message || '重推飞书简报失败，请检查飞书应用或推送配置。',
      });
    } finally {
      setRepushingId('');
    }
  }

  return (
    <div className="space-y-5 animate-editorial-in">
      {error && (
        <div
          role="alert"
          className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-xs text-rose-900 flex items-start gap-2.5"
        >
          <AlertCircle className="h-4 w-4 mt-0.5 shrink-0 text-rose-700" aria-hidden="true" />
          <span>{error}</span>
        </div>
      )}

      {feedback.message && (
        <div
          role={feedback.type === 'error' ? 'alert' : 'status'}
          className={`rounded-xl border px-4 py-3 text-xs flex items-start gap-2.5 ${
            feedback.type === 'error'
              ? 'border-rose-200 bg-rose-50 text-rose-900'
              : 'border-emerald-200 bg-emerald-50 text-emerald-900'
          }`}
        >
          {feedback.type === 'error' ? (
            <AlertCircle className="h-4 w-4 mt-0.5 shrink-0 text-rose-700" aria-hidden="true" />
          ) : (
            <CheckCircle2 className="h-4 w-4 mt-0.5 shrink-0 text-emerald-700" aria-hidden="true" />
          )}
          <span>{feedback.message}</span>
        </div>
      )}

      {loading && sortedDigests.length === 0 ? (
        <div className="editorial-sheet rounded-xl py-16 text-center space-y-2">
          <div className="inline-block h-5 w-5 animate-spin rounded-full border-2 border-[#CBD5E1] border-t-[#0F172A]" />
          <p className="text-xs text-[#64748B]">正在加载早晚智库简报时间轴…</p>
        </div>
      ) : sortedDigests.length === 0 ? (
        <div className="editorial-sheet rounded-xl py-16 px-6 text-center space-y-4">
          <BookOpen className="h-8 w-8 mx-auto text-[#94A3B8]" aria-hidden="true" />
          <div className="space-y-1.5">
            <h2 className="text-sm font-semibold text-[#0F172A]">尚未生成早晚智库简报</h2>
            <p className="text-xs text-[#64748B] max-w-md mx-auto leading-relaxed">
              系统每日北京时间 08:00 与 20:00 自动汇总四领域高价值事件并推送至飞书，您也可以立即手动生成一期简报。
            </p>
          </div>
          {onGenerateNow && (
            <button
              id="btn-generate-first-digest"
              type="button"
              disabled={generatingDigest}
              onClick={onGenerateNow}
              className="inline-flex items-center gap-1.5 rounded-lg bg-[#0F172A] px-4 py-2 text-xs font-medium text-white hover:bg-[#1E293B] disabled:opacity-55 transition cursor-pointer"
            >
              <Send className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{generatingDigest ? '正在汇编简报…' : '立即生成当前期简报'}</span>
            </button>
          )}
        </div>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
          {/* Left Rail: Chronological Edition Timeline */}
          <aside
            aria-label="历史简报时间轴"
            className="lg:col-span-4 editorial-sheet rounded-xl overflow-hidden"
          >
            <div className="px-4 py-3 border-b border-[#EAE6DF] bg-[#F4F1EA]/70 flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Clock className="h-3.5 w-3.5 text-[#475569]" aria-hidden="true" />
                <h2 className="text-xs font-semibold text-[#0F172A] tracking-wide">
                  早晚报时间轴（{sortedDigests.length} 期）
                </h2>
              </div>
              {onGenerateNow && (
                <button
                  id="btn-rail-generate-digest"
                  type="button"
                  disabled={generatingDigest}
                  onClick={onGenerateNow}
                  className="text-[11px] font-medium text-[#334155] hover:text-[#0F172A] underline underline-offset-2 disabled:opacity-50 cursor-pointer"
                >
                  {generatingDigest ? '生成中…' : '+ 立即汇编'}
                </button>
              )}
            </div>

            <div className="max-h-[720px] overflow-y-auto px-4 py-4 space-y-5">
              {groupedEditionDays.map((dayGroup) => (
                <div key={dayGroup.dateKey} className="space-y-2.5">
                  {/* Date Anchor on Timeline */}
                  <div className="flex items-center gap-2">
                    {dayGroup.relativeLabel && (
                      <span
                        className={`rounded px-1.5 py-0.5 text-[10.5px] font-semibold ${
                          dayGroup.relativeLabel === '今日'
                            ? 'bg-[#0F172A] text-[#FFFEFC]'
                            : 'bg-[#E4E0D8] text-[#1E293B]'
                        }`}
                      >
                        {dayGroup.relativeLabel}
                      </span>
                    )}
                    <span className="font-mono-tabular text-xs font-semibold text-[#0F172A]">
                      {dayGroup.dateKey}
                    </span>
                    {dayGroup.weekdayZh && (
                      <span className="text-[11px] text-[#64748B]">{dayGroup.weekdayZh}</span>
                    )}
                  </div>

                  {/* Vertical Edition Spine */}
                  <ol className="relative ml-2 pl-4 border-l border-[#D4CFC4] space-y-2.5">
                    {dayGroup.digests.map((digest) => {
                      const key = digest.id || digest.periodKey;
                      const isSelected = (activeDigest?.id || activeDigest?.periodKey) === key;
                      const isMorning = digest.slot === 'morning';
                      const clockStr = resolveEditionClock(digest);
                      const overnightCount = Array.isArray(digest.overnightBreaking)
                        ? digest.overnightBreaking.length
                        : 0;
                      const totalCount =
                        digest.totalEvents ??
                        DIGEST_DOMAIN_ORDER.reduce(
                          (sum, d) => sum + extractDigestDomainEvents(digest, d).length,
                          0
                        );

                      return (
                        <li key={key} className="relative">
                          <span
                            aria-hidden="true"
                            className={`absolute -left-[21px] top-3.5 h-2.5 w-2.5 rounded-full transition ${
                              isSelected
                                ? 'bg-[#0F172A] ring-4 ring-[#E4E0D8]'
                                : isMorning
                                  ? 'border-[1.5px] border-amber-700 bg-[#FFFEFC]'
                                  : 'border-[1.5px] border-indigo-900 bg-[#FFFEFC]'
                            }`}
                          />

                          <button
                            id={`btn-digest-edition-${key}`}
                            type="button"
                            onClick={() => {
                              setSelectedId(key);
                              setFeedback({ type: '', message: '' });
                            }}
                            className={`w-full text-left rounded-lg border px-3.5 py-3 transition cursor-pointer ${
                              isSelected
                                ? 'border-[#0F172A] bg-[#F4F1EA] shadow-xs'
                                : 'border-[#EAE6DF] bg-[#FFFEFC] hover:bg-[#FAF8F4] hover:border-[#D4CFC4]'
                            }`}
                          >
                            <div className="flex items-center justify-between gap-2">
                              <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-[#0F172A]">
                                {isMorning ? (
                                  <Sun className="h-3.5 w-3.5 text-amber-700" aria-hidden="true" />
                                ) : (
                                  <Moon className="h-3.5 w-3.5 text-indigo-800" aria-hidden="true" />
                                )}
                                <span>{isMorning ? '全球情报晨报' : '全球情报晚报'}</span>
                              </span>
                              <span className="font-mono-tabular text-[11px] font-medium text-[#475569]">
                                {clockStr} UTC+8
                              </span>
                            </div>

                            <p className="mt-1.5 text-xs text-[#475569] line-clamp-2 leading-relaxed">
                              {digest.overviewZh || '跨领域重点情报汇编'}
                            </p>

                            <div className="mt-2 flex flex-wrap items-center gap-2 text-[10.5px] text-[#64748B]">
                              <span className="font-mono-tabular">{totalCount} 条入选</span>
                              {overnightCount > 0 && (
                                <span className="text-rose-800 font-medium">
                                  🌙 夜间重磅 {overnightCount}
                                </span>
                              )}
                              {digest.feishuPushed && (
                                <span className="text-emerald-800 ml-auto">已推送飞书</span>
                              )}
                            </div>
                          </button>
                        </li>
                      );
                    })}
                  </ol>
                </div>
              ))}
            </div>
          </aside>

          {/* Main Broadsheet Reader */}
          {activeDigest && (
            <article className="lg:col-span-8 editorial-sheet rounded-xl p-6 sm:p-8 space-y-6">
              <header className="pb-6 border-b border-[#E4E0D8] flex flex-wrap items-start justify-between gap-4">
                <div className="space-y-1.5">
                  <div className="flex flex-wrap items-center gap-2 text-[11px] font-mono-tabular text-[#64748B]">
                    <span>EDITION · {activeDigest.periodKey || activeDigest.id}</span>
                    <span>·</span>
                    <span>汇编于 {formatBeijingDateTime(activeDigest.createdAt)} UTC+8</span>
                  </div>
                  <h2 className="font-editorial text-2xl sm:text-[26px] font-semibold text-[#0F172A]">
                    {activeDigest.slot === 'morning' ? '全球情报智库晨报' : '全球情报智库晚报'}
                  </h2>
                  <div className="flex flex-wrap items-center gap-2 pt-1 text-xs">
                    <span className="inline-flex items-center gap-1 rounded-md border border-[#E4E0D8] bg-[#F7F5F0] px-2 py-0.5 text-[11px] font-medium text-[#334155]">
                      <Sparkles className="h-3 w-3" aria-hidden="true" />
                      <span>
                        {activeDigest.curatedMode === 'algo_fallback'
                          ? '算法双语兜底汇编'
                          : 'AGY 深度智库汇编'}
                      </span>
                    </span>
                    {activeDigest.feishuPushed && (
                      <span className="inline-flex items-center rounded-md border border-emerald-200 bg-emerald-50 px-2 py-0.5 text-[11px] font-medium text-emerald-800">
                        已送达飞书
                        {activeDigest.pushedAt ? ` · ${formatBeijingDateTime(activeDigest.pushedAt)}` : ''}
                      </span>
                    )}
                  </div>
                </div>

                <button
                  id="btn-repush-digest"
                  type="button"
                  disabled={repushingId === (activeDigest.id || activeDigest.periodKey)}
                  onClick={() => handleRepush(activeDigest)}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-[#0F172A] px-4 py-2 text-xs font-medium text-white hover:bg-[#1E293B] disabled:opacity-55 transition cursor-pointer shrink-0"
                >
                  <Send className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>
                    {repushingId === (activeDigest.id || activeDigest.periodKey)
                      ? '正在推送…'
                      : '重推至飞书'}
                  </span>
                </button>
              </header>

              {/* Executive Overview: 全球核心脉络 */}
              <section
                aria-label="全球核心脉络"
                className="rounded-lg bg-[#F7F5F0] border border-[#E4E0D8] p-5"
              >
                <h3 className="text-xs font-semibold uppercase tracking-[0.14em] text-[#475569] mb-2">
                  全球核心脉络
                </h3>
                <p className="font-editorial text-[15px] leading-7 text-[#0F172A] whitespace-pre-line">
                  {activeDigest.overviewZh || '本期简报已完成多领域重点情报筛选与归类。'}
                </p>
              </section>

              {/* View Mode Switcher: 事件时间线 (Default) vs 四领域分组 */}
              <div className="flex flex-wrap items-center justify-between gap-3 pb-3 border-b border-[#EAE6DF]">
                <div
                  role="group"
                  aria-label="简报内容视图模式"
                  className="inline-flex rounded-lg border border-[#D4CFC4] bg-[#F4F1EA] p-0.5 text-xs"
                >
                  <button
                    id="btn-digest-view-timeline"
                    type="button"
                    onClick={() => setViewMode('timeline')}
                    className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 font-medium transition cursor-pointer ${
                      viewMode === 'timeline'
                        ? 'bg-white text-[#0F172A] shadow-xs'
                        : 'text-[#64748B] hover:text-[#0F172A]'
                    }`}
                  >
                    <Clock className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>事件时间线</span>
                    <span className="font-mono-tabular text-[11px] opacity-80">
                      {timelineEvents.length}
                    </span>
                  </button>

                  <button
                    id="btn-digest-view-domains"
                    type="button"
                    onClick={() => setViewMode('domains')}
                    className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 font-medium transition cursor-pointer ${
                      viewMode === 'domains'
                        ? 'bg-white text-[#0F172A] shadow-xs'
                        : 'text-[#64748B] hover:text-[#0F172A]'
                    }`}
                  >
                    <Layers className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>四领域分组</span>
                  </button>
                </div>

                {viewMode === 'timeline' && timelineEvents.length > 1 && (
                  <button
                    id="btn-digest-timeline-order"
                    type="button"
                    onClick={() =>
                      setTimelineOrder((prev) => (prev === 'desc' ? 'asc' : 'desc'))
                    }
                    className="inline-flex items-center gap-1.5 rounded-md border border-[#D4CFC4] bg-white px-2.5 py-1.5 text-xs font-medium text-[#334155] hover:bg-[#F7F5F0] transition cursor-pointer"
                  >
                    {timelineOrder === 'desc' ? (
                      <>
                        <ArrowDownWideNarrow className="h-3.5 w-3.5 text-[#475569]" aria-hidden="true" />
                        <span>时间倒序 · 最新在前</span>
                      </>
                    ) : (
                      <>
                        <ArrowUpNarrowWide className="h-3.5 w-3.5 text-[#475569]" aria-hidden="true" />
                        <span>时间正序 · 从早到晚</span>
                      </>
                    )}
                  </button>
                )}
              </div>

              {/* View A (Default): Chronological Single-Digest Event Timeline */}
              {viewMode === 'timeline' ? (
                <section aria-label="本期简报事件时间线" className="pt-1">
                  {timelineEvents.length === 0 ? (
                    <p className="text-xs text-[#94A3B8] py-6 text-center">
                      本周期监测窗口内暂无达到入选阈值的重点情报事件。
                    </p>
                  ) : (
                    <ol className="space-y-0">
                      {timelineEvents.map((ev, idx) => {
                        const domainMeta = DOMAIN_META[ev.domain] || DOMAIN_META.tech_ai;
                        const prevDateKey = idx > 0 ? timelineEvents[idx - 1].timelineDateKey : '';
                        const showDateMarker =
                          Boolean(ev.timelineDateKey) && ev.timelineDateKey !== prevDateKey;
                        const dateDesc = showDateMarker
                          ? describeDateKey(ev.timelineDateKey, todayBeijingKey)
                          : null;
                        const isLast = idx === timelineEvents.length - 1;

                        return (
                          <li key={ev.id || `${ev.domain}-${idx}`}>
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
                              <div className="hidden sm:flex sm:w-24 shrink-0 flex-col items-end pr-4 pt-0.5">
                                <span className="font-mono-tabular text-sm font-semibold text-[#0F172A] leading-tight">
                                  {ev.timelineHHMM || '—'}
                                </span>
                                <span className="font-mono-tabular text-[10.5px] text-[#64748B]">
                                  {ev.timelineMonthDay ? `${ev.timelineMonthDay} UTC+8` : 'UTC+8'}
                                </span>
                              </div>

                              {/* Vertical Spine + Node + Event Body */}
                              <div
                                className={`relative flex-1 pl-5 sm:pl-6 ${
                                  isLast ? 'pb-1' : 'pb-6'
                                } border-l border-[#D4CFC4]`}
                              >
                                <span
                                  aria-hidden="true"
                                  className={`absolute -left-[5.5px] top-1.5 h-2.5 w-2.5 rounded-full ${
                                    ev.isOvernightBreaking || ev.isBreaking
                                      ? 'bg-rose-700 ring-4 ring-rose-100'
                                      : idx === 0
                                        ? 'bg-[#0F172A] ring-4 ring-[#EAE6DF]'
                                        : 'border-[1.5px] border-[#0F172A] bg-[#FFFEFC] ring-4 ring-[#FFFEFC]'
                                  }`}
                                />

                                <div className="space-y-1.5">
                                  <div className="flex flex-wrap items-center gap-2 text-[11px]">
                                    <span className="sm:hidden font-mono-tabular font-semibold text-[#0F172A]">
                                      {ev.timelineMonthDay && ev.timelineHHMM
                                        ? `${ev.timelineMonthDay} ${ev.timelineHHMM} UTC+8`
                                        : 'UTC+8'}
                                    </span>

                                    <span
                                      className={`inline-flex items-center rounded-md border px-2 py-0.5 font-medium ${domainMeta.badgeClass}`}
                                    >
                                      {domainMeta.label}
                                    </span>

                                    {ev.isOvernightBreaking ? (
                                      <span className="inline-flex items-center rounded-md border border-rose-200 bg-rose-50 px-2 py-0.5 font-medium text-rose-800">
                                        🌙 夜间重磅
                                      </span>
                                    ) : ev.isBreaking ? (
                                      <span className="inline-flex items-center rounded-md border border-rose-200 bg-rose-50 px-2 py-0.5 font-medium text-rose-800">
                                        重磅突发
                                      </span>
                                    ) : null}

                                    <span
                                      title="综合重要度评分"
                                      className={`ml-auto shrink-0 font-mono-tabular text-xs font-semibold rounded border px-2 py-0.5 ${
                                        ev.isBreaking
                                          ? 'text-rose-800 bg-rose-50 border-rose-200'
                                          : 'text-[#334155] bg-[#F4F1EA] border-[#E4E0D8]'
                                      }`}
                                    >
                                      {ev.score.toFixed(1)}
                                    </span>
                                  </div>

                                  <h4 className="font-editorial text-[15.5px] sm:text-base font-semibold text-[#0F172A] leading-snug">
                                    {ev.titleZh || ev.algoTitle || '未命名情报事件'}
                                  </h4>

                                  {(ev.summaryZh || ev.algoSummary) && (
                                    <p className="text-xs sm:text-[13.5px] text-[#334155] leading-relaxed">
                                      {ev.summaryZh || ev.algoSummary}
                                    </p>
                                  )}

                                  {Array.isArray(ev.sources) && ev.sources.length > 0 && (
                                    <div className="flex flex-wrap items-center gap-2.5 pt-0.5">
                                      {ev.sources.slice(0, 5).map((src, sIdx) =>
                                        src.url ? (
                                          <a
                                            key={sIdx}
                                            href={src.url}
                                            target="_blank"
                                            rel="noopener noreferrer"
                                            className="inline-flex items-center gap-1 text-[11px] font-medium text-[#475569] hover:text-[#0F172A] underline underline-offset-2"
                                          >
                                            <span>{src.sourceName || src.name || '原始出处'}</span>
                                            <ExternalLink className="h-3 w-3" aria-hidden="true" />
                                          </a>
                                        ) : null
                                      )}
                                    </div>
                                  )}
                                </div>
                              </div>
                            </div>
                          </li>
                        );
                      })}
                    </ol>
                  )}
                </section>
              ) : (
                /* View B: Classic 4-Domain Grouped Sections + Overnight Breaking Box */
                <div className="space-y-6">
                  {Array.isArray(activeDigest.overnightBreaking) &&
                    activeDigest.overnightBreaking.length > 0 && (
                      <section
                        aria-label="夜间重磅回顾"
                        className="rounded-lg border border-rose-200/80 bg-rose-50/55 p-5 space-y-3.5"
                      >
                        <div className="flex items-center justify-between">
                          <h3 className="text-sm font-semibold text-rose-950">
                            🌙 夜间重磅回顾（静默时段延后汇总）
                          </h3>
                          <span className="font-mono-tabular text-xs font-semibold text-rose-800">
                            {activeDigest.overnightBreaking.length} 条
                          </span>
                        </div>

                        <ul className="divide-y divide-rose-200/60">
                          {activeDigest.overnightBreaking.map((ev, idx) => {
                            const shortTime = formatBeijingShortTime(
                              resolveEventPrimaryIso(ev, activeDigest.createdAt)
                            );
                            return (
                              <li key={ev.id || idx} className="py-3 first:pt-0 last:pb-0 space-y-1.5">
                                <div className="flex items-start justify-between gap-3">
                                  <h4 className="font-editorial text-sm sm:text-[15px] font-semibold text-[#0F172A] leading-snug">
                                    {ev.titleZh || ev.algoTitle}
                                  </h4>
                                  <div className="shrink-0 flex items-center gap-2">
                                    {shortTime && (
                                      <span className="font-mono-tabular text-[11px] text-rose-900/75">
                                        {shortTime}
                                      </span>
                                    )}
                                    <span className="font-mono-tabular text-xs font-semibold text-rose-800 bg-white border border-rose-200 rounded px-2 py-0.5">
                                      {Number(ev.importanceScore ?? ev.algoScore ?? 0).toFixed(1)}
                                    </span>
                                  </div>
                                </div>
                                {(ev.summaryZh || ev.algoSummary) && (
                                  <p className="text-xs text-[#334155] leading-relaxed">
                                    {ev.summaryZh || ev.algoSummary}
                                  </p>
                                )}
                                {Array.isArray(ev.sources) && ev.sources.length > 0 && (
                                  <div className="flex flex-wrap gap-2 pt-0.5">
                                    {ev.sources.slice(0, 4).map((src, sIdx) =>
                                      src.url ? (
                                        <a
                                          key={sIdx}
                                          href={src.url}
                                          target="_blank"
                                          rel="noopener noreferrer"
                                          className="inline-flex items-center gap-1 text-[11px] font-medium text-rose-900 hover:underline"
                                        >
                                          <span>{src.sourceName || src.name || '原文'}</span>
                                          <ExternalLink className="h-3 w-3" aria-hidden="true" />
                                        </a>
                                      ) : null
                                    )}
                                  </div>
                                )}
                              </li>
                            );
                          })}
                        </ul>
                      </section>
                    )}

                  {DIGEST_DOMAIN_ORDER.map((domainKey) => {
                    const meta = DOMAIN_META[domainKey];
                    const items = extractDigestDomainEvents(activeDigest, domainKey);

                    return (
                      <section key={domainKey} className="space-y-3">
                        <div className="flex items-center justify-between pb-2 border-b border-[#EAE6DF]">
                          <div className="flex items-center gap-2">
                            <span
                              className={`inline-flex items-center rounded-md border px-2.5 py-0.5 text-xs font-semibold ${meta.badgeClass}`}
                            >
                              {meta.fullLabel}
                            </span>
                          </div>
                          <span className="font-mono-tabular text-xs text-[#64748B]">
                            {items.length} 条重点
                          </span>
                        </div>

                        {items.length === 0 ? (
                          <p className="text-xs text-[#94A3B8] py-1">
                            本周期该领域暂无达到入选阈值的新增重点事件。
                          </p>
                        ) : (
                          <ol className="divide-y divide-[#F0EDE6]">
                            {items.map((ev, idx) => {
                              const shortTime = formatBeijingShortTime(
                                resolveEventPrimaryIso(ev, activeDigest.createdAt)
                              );
                              return (
                                <li
                                  key={ev.id || idx}
                                  className="py-3.5 first:pt-1 last:pb-0 space-y-1.5"
                                >
                                  <div className="flex items-start justify-between gap-3">
                                    <h4 className="font-editorial text-[15px] font-semibold text-[#0F172A] leading-snug">
                                      <span className="font-mono-tabular text-xs text-[#94A3B8] mr-2">
                                        {String(idx + 1).padStart(2, '0')}
                                      </span>
                                      {ev.titleZh || ev.algoTitle}
                                    </h4>
                                    <div className="shrink-0 flex items-center gap-2">
                                      {shortTime && (
                                        <span className="font-mono-tabular text-[11px] text-[#64748B]">
                                          {shortTime}
                                        </span>
                                      )}
                                      <span className="font-mono-tabular text-xs font-semibold text-[#334155] bg-[#F4F1EA] border border-[#E4E0D8] rounded px-2 py-0.5">
                                        {Number(ev.importanceScore ?? ev.algoScore ?? 0).toFixed(1)}
                                      </span>
                                    </div>
                                  </div>

                                  {(ev.summaryZh || ev.algoSummary) && (
                                    <p className="text-xs sm:text-[13px] text-[#334155] leading-relaxed pl-6">
                                      {ev.summaryZh || ev.algoSummary}
                                    </p>
                                  )}

                                  {Array.isArray(ev.sources) && ev.sources.length > 0 && (
                                    <div className="flex flex-wrap items-center gap-2.5 pl-6 pt-1">
                                      {ev.sources.slice(0, 5).map((src, sIdx) =>
                                        src.url ? (
                                          <a
                                            key={sIdx}
                                            href={src.url}
                                            target="_blank"
                                            rel="noopener noreferrer"
                                            className="inline-flex items-center gap-1 text-[11px] font-medium text-[#475569] hover:text-[#0F172A] underline underline-offset-2"
                                          >
                                            <span>{src.sourceName || src.name || '原始出处'}</span>
                                            <ExternalLink className="h-3 w-3" aria-hidden="true" />
                                          </a>
                                        ) : null
                                      )}
                                    </div>
                                  )}
                                </li>
                              );
                            })}
                          </ol>
                        )}
                      </section>
                    );
                  })}
                </div>
              )}

              {activeDigest.healthSummary && (
                <footer className="pt-4 border-t border-[#EAE6DF] text-[11px] text-[#64748B] flex flex-wrap gap-x-5 gap-y-1">
                  {activeDigest.healthSummary.totalIngested !== undefined && (
                    <span>
                      本周期原始采集：
                      <strong className="font-mono-tabular text-[#334155]">
                        {activeDigest.healthSummary.totalIngested}
                      </strong>{' '}
                      条
                    </span>
                  )}
                  {activeDigest.healthSummary.degradedSources !== undefined && (
                    <span>
                      异常/熔断信源：
                      <strong className="font-mono-tabular text-[#334155]">
                        {activeDigest.healthSummary.degradedSources}
                      </strong>{' '}
                      个
                    </span>
                  )}
                  {activeDigest.healthSummary.note && <span>{activeDigest.healthSummary.note}</span>}
                </footer>
              )}
            </article>
          )}
        </div>
      )}
    </div>
  );
}
