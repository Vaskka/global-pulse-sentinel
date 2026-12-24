import { useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  BookOpen,
  CheckCircle2,
  ExternalLink,
  Moon,
  Send,
  Sparkles,
  Sun,
} from 'lucide-react';
import { DOMAIN_META } from './LiveFeed.jsx';

const DOMAIN_ORDER = ['tech_ai', 'geopolitics', 'macro_finance', 'science'];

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

function extractDomainEvents(digest, domainKey) {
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

export default function DigestArchive({
  digests = [],
  loading,
  error,
  onRepushDigest,
  onGenerateNow,
  generatingDigest = false,
}) {
  const [selectedId, setSelectedId] = useState('');
  const [repushingId, setRepushingId] = useState('');
  const [feedback, setFeedback] = useState({ type: '', message: '' });

  const sortedDigests = useMemo(() => {
    return [...digests].sort((a, b) => {
      const ta = new Date(a.createdAt || a.dateKey || 0).getTime();
      const tb = new Date(b.createdAt || b.dateKey || 0).getTime();
      return tb - ta;
    });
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

  async function handleRepush(digest) {
    const id = digest.id || digest.periodKey;
    if (!id || repushingId) return;
    setFeedback({ type: '', message: '' });
    setRepushingId(id);
    try {
      await onRepushDigest?.(id);
      setFeedback({
        type: 'success',
        message: `简报「${digest.periodKey || id}」已重新推送至飞书群聊。`,
      });
    } catch (err) {
      setFeedback({
        type: 'error',
        message: err?.message || '重推飞书简报失败，请检查飞书机器人配置。',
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
          <p className="text-xs text-[#64748B]">正在加载早晚智库简报档案…</p>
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
          {/* Chronological Edition Rail */}
          <aside
            aria-label="历史简报期数列表"
            className="lg:col-span-4 editorial-sheet rounded-xl overflow-hidden"
          >
            <div className="px-4 py-3 border-b border-[#EAE6DF] bg-[#F4F1EA]/70 flex items-center justify-between">
              <h2 className="text-xs font-semibold text-[#0F172A] tracking-wide uppercase">
                简报归档期数（{sortedDigests.length}）
              </h2>
              {onGenerateNow && (
                <button
                  type="button"
                  disabled={generatingDigest}
                  onClick={onGenerateNow}
                  className="text-[11px] font-medium text-[#334155] hover:text-[#0F172A] underline underline-offset-2 disabled:opacity-50 cursor-pointer"
                >
                  {generatingDigest ? '生成中…' : '+ 立即汇编'}
                </button>
              )}
            </div>

            <ul className="divide-y divide-[#EAE6DF] max-h-[680px] overflow-y-auto">
              {sortedDigests.map((digest) => {
                const key = digest.id || digest.periodKey;
                const isSelected = (activeDigest?.id || activeDigest?.periodKey) === key;
                const isMorning = digest.slot === 'morning';
                const overnightCount = Array.isArray(digest.overnightBreaking)
                  ? digest.overnightBreaking.length
                  : 0;

                return (
                  <li key={key}>
                    <button
                      type="button"
                      onClick={() => {
                        setSelectedId(key);
                        setFeedback({ type: '', message: '' });
                      }}
                      className={`w-full text-left px-4 py-3.5 transition cursor-pointer ${
                        isSelected
                          ? 'bg-[#F0EDE6] border-l-3 border-l-[#0F172A]'
                          : 'hover:bg-[#FAF8F4]'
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
                        <span className="font-mono-tabular text-[11px] text-[#64748B]">
                          {digest.dateKey}
                        </span>
                      </div>

                      <p className="mt-1.5 text-xs text-[#475569] line-clamp-2 leading-relaxed">
                        {digest.overviewZh || '跨领域重点情报汇编'}
                      </p>

                      <div className="mt-2 flex flex-wrap items-center gap-2 text-[10.5px] text-[#64748B]">
                        <span className="font-mono-tabular">
                          {digest.totalEvents ??
                            DOMAIN_ORDER.reduce(
                              (sum, d) => sum + extractDomainEvents(digest, d).length,
                              0
                            )}{' '}
                          条入选
                        </span>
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
            </ul>
          </aside>

          {/* Main Broadsheet Reader */}
          {activeDigest && (
            <article className="lg:col-span-8 editorial-sheet rounded-xl p-6 sm:p-8 space-y-7">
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
                        已送达飞书{activeDigest.pushedAt ? ` · ${formatBeijingDateTime(activeDigest.pushedAt)}` : ''}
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
              <section aria-label="全球核心脉络" className="rounded-lg bg-[#F7F5F0] border border-[#E4E0D8] p-5">
                <h3 className="text-xs font-semibold uppercase tracking-[0.14em] text-[#475569] mb-2">
                  全球核心脉络
                </h3>
                <p className="font-editorial text-[15px] leading-7 text-[#0F172A] whitespace-pre-line">
                  {activeDigest.overviewZh || '本期简报已完成多领域重点情报筛选与归类。'}
                </p>
              </section>

              {/* Overnight Breaking Review */}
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
                      {activeDigest.overnightBreaking.map((ev, idx) => (
                        <li key={ev.id || idx} className="py-3 first:pt-0 last:pb-0 space-y-1.5">
                          <div className="flex items-start justify-between gap-3">
                            <h4 className="font-editorial text-sm sm:text-[15px] font-semibold text-[#0F172A] leading-snug">
                              {ev.titleZh || ev.algoTitle}
                            </h4>
                            <span className="shrink-0 font-mono-tabular text-xs font-semibold text-rose-800 bg-white border border-rose-200 rounded px-2 py-0.5">
                              {Number(ev.importanceScore ?? ev.algoScore ?? 0).toFixed(1)}
                            </span>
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
                      ))}
                    </ul>
                  </section>
                )}

              {/* 4 Domain Sections */}
              <div className="space-y-6">
                {DOMAIN_ORDER.map((domainKey) => {
                  const meta = DOMAIN_META[domainKey];
                  const items = extractDomainEvents(activeDigest, domainKey);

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
                          {items.map((ev, idx) => (
                            <li key={ev.id || idx} className="py-3.5 first:pt-1 last:pb-0 space-y-1.5">
                              <div className="flex items-start justify-between gap-3">
                                <h4 className="font-editorial text-[15px] font-semibold text-[#0F172A] leading-snug">
                                  <span className="font-mono-tabular text-xs text-[#94A3B8] mr-2">
                                    {String(idx + 1).padStart(2, '0')}
                                  </span>
                                  {ev.titleZh || ev.algoTitle}
                                </h4>
                                <span className="shrink-0 font-mono-tabular text-xs font-semibold text-[#334155] bg-[#F4F1EA] border border-[#E4E0D8] rounded px-2 py-0.5">
                                  {Number(ev.importanceScore ?? ev.algoScore ?? 0).toFixed(1)}
                                </span>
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
                          ))}
                        </ol>
                      )}
                    </section>
                  );
                })}
              </div>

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
