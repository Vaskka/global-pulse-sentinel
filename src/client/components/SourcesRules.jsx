import { useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  ExternalLink,
  Filter,
  Globe,
  Plus,
  Rss,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import { DOMAIN_META } from './LiveFeed.jsx';

const SOURCE_TYPE_LABELS = {
  rss: 'RSS / Atom',
  google_news: 'Google News',
  hackernews: 'Hacker News',
  gdelt: 'GDELT 实时',
  arxiv: 'ArXiv 论文',
};

const GNEWS_EDITIONS = [
  { id: 'en-US', label: '英文全球 (en-US / US)', hl: 'en-US', gl: 'US', ceid: 'US:en' },
  { id: 'zh-CN', label: '中文视野 (zh-CN / CN)', hl: 'zh-CN', gl: 'CN', ceid: 'CN:zh-Hans' },
  { id: 'en-GB', label: '英国/欧洲 (en-GB / GB)', hl: 'en-GB', gl: 'GB', ceid: 'GB:en' },
  { id: 'ja-JP', label: '日本/亚太 (ja / JP)', hl: 'ja', gl: 'JP', ceid: 'JP:ja' },
];

export function buildGoogleNewsRssUrlClient(query, editionId = 'en-US') {
  const ed = GNEWS_EDITIONS.find((e) => e.id === editionId) || GNEWS_EDITIONS[0];
  const cleaned = String(query || '').trim();
  if (!cleaned) return '';
  const params = new URLSearchParams({
    q: cleaned,
    hl: ed.hl,
    gl: ed.gl,
    ceid: ed.ceid,
  });
  return `https://news.google.com/rss/search?${params.toString()}`;
}

function getSourceHealth(source) {
  if (!source.enabled) {
    return {
      key: 'disabled',
      label: '已停用',
      pillClass: 'bg-slate-100 text-slate-600 border-slate-200',
    };
  }
  const backoffTs = source.backoffUntil ? new Date(source.backoffUntil).getTime() : 0;
  const inBackoff = backoffTs > Date.now() || Number(source.consecutiveFailures || 0) >= 4;
  if (inBackoff) {
    return {
      key: 'backoff',
      label: '退避熔断',
      pillClass: 'bg-amber-50 text-amber-900 border-amber-300/80',
    };
  }
  return {
    key: 'healthy',
    label: '正常',
    pillClass: 'bg-emerald-50 text-emerald-800 border-emerald-200/80',
  };
}

function formatShortTime(iso) {
  if (!iso) return '尚未抓取';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(d);
}

export default function SourcesRules({
  sources = [],
  rules,
  loading,
  error,
  onToggleSource,
  onCreateSource,
  onDeleteSource,
  onSaveRules,
}) {
  const [sectionTab, setSectionTab] = useState('sources'); // sources | rules
  const [domainFilter, setDomainFilter] = useState('all');
  const [healthFilter, setHealthFilter] = useState('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [togglingId, setTogglingId] = useState('');
  const [deletingId, setDeletingId] = useState('');
  const [pendingDeleteSource, setPendingDeleteSource] = useState(null);

  // Add Source Modal state
  const [showAddModal, setShowAddModal] = useState(false);
  const [addMode, setAddMode] = useState('rss'); // rss | google_news
  const [formName, setFormName] = useState('');
  const [formDomain, setFormDomain] = useState('tech_ai');
  const [formUrl, setFormUrl] = useState('');
  const [formKeyword, setFormKeyword] = useState('');
  const [formEdition, setFormEdition] = useState('en-US');
  const [formInterval, setFormInterval] = useState('30');
  const [formWeight, setFormWeight] = useState('0.8');
  const [formLanguage, setFormLanguage] = useState('en');
  const [submittingSource, setSubmittingSource] = useState(false);

  // Filter Rules Editor state
  const [customKeywords, setCustomKeywords] = useState([]);
  const [customBlacklist, setCustomBlacklist] = useState([]);
  const [keywordInput, setKeywordInput] = useState('');
  const [blacklistInput, setBlacklistInput] = useState('');
  const [showBuiltinRules, setShowBuiltinRules] = useState(false);
  const [savingRules, setSavingRules] = useState(false);

  const [feedback, setFeedback] = useState({ type: '', message: '' });

  useEffect(() => {
    setCustomKeywords(Array.isArray(rules?.customKeywords) ? rules.customKeywords : []);
    setCustomBlacklist(Array.isArray(rules?.customBlacklist) ? rules.customBlacklist : []);
  }, [rules]);

  const builtGoogleNewsUrl = useMemo(
    () => buildGoogleNewsRssUrlClient(formKeyword, formEdition),
    [formKeyword, formEdition]
  );

  const stats = useMemo(() => {
    let healthy = 0;
    let backoff = 0;
    let disabled = 0;
    for (const src of sources) {
      const h = getSourceHealth(src).key;
      if (h === 'healthy') healthy += 1;
      else if (h === 'backoff') backoff += 1;
      else disabled += 1;
    }
    return { total: sources.length, healthy, backoff, disabled };
  }, [sources]);

  const filteredSources = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return sources.filter((src) => {
      if (domainFilter !== 'all' && src.domain !== domainFilter) return false;
      const healthKey = getSourceHealth(src).key;
      if (healthFilter !== 'all' && healthKey !== healthFilter) return false;
      if (q) {
        const hay = `${src.name || ''} ${src.url || ''} ${src.id || ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [sources, domainFilter, healthFilter, searchQuery]);

  async function handleToggle(src) {
    setFeedback({ type: '', message: '' });
    setTogglingId(src.id);
    try {
      await onToggleSource?.(src.id, !src.enabled);
    } catch (err) {
      setFeedback({ type: 'error', message: err?.message || '切换信源状态失败' });
    } finally {
      setTogglingId('');
    }
  }

  async function handleConfirmDelete() {
    if (!pendingDeleteSource) return;
    setFeedback({ type: '', message: '' });
    setDeletingId(pendingDeleteSource.id);
    try {
      await onDeleteSource?.(pendingDeleteSource.id);
      setFeedback({
        type: 'success',
        message: `已移除自定义信源「${pendingDeleteSource.name}」。`,
      });
      setPendingDeleteSource(null);
    } catch (err) {
      setFeedback({ type: 'error', message: err?.message || '删除信源失败' });
    } finally {
      setDeletingId('');
    }
  }

  async function handleAddSourceSubmit(e) {
    e.preventDefault();
    setFeedback({ type: '', message: '' });

    const name = formName.trim();
    const targetUrl = addMode === 'google_news' ? builtGoogleNewsUrl : formUrl.trim();
    if (!name) {
      setFeedback({ type: 'error', message: '请填写信源名称。' });
      return;
    }
    if (!targetUrl || !/^https?:\/\//i.test(targetUrl)) {
      setFeedback({
        type: 'error',
        message:
          addMode === 'google_news'
            ? '请填写至少一个 Google News 追踪关键词。'
            : '请填写有效的 http(s) RSS / Atom 订阅地址。',
      });
      return;
    }

    setSubmittingSource(true);
    try {
      await onCreateSource?.({
        name,
        domain: formDomain,
        type: addMode === 'google_news' ? 'google_news' : 'rss',
        url: targetUrl,
        query: addMode === 'google_news' ? formKeyword.trim() : undefined,
        intervalMinutes: Math.max(5, Math.min(720, Number(formInterval) || 30)),
        authorityWeight: Math.max(0.5, Math.min(1.0, Number(formWeight) || 0.8)),
        language: addMode === 'google_news' ? (formEdition.startsWith('zh') ? 'zh' : 'en') : formLanguage,
        enabled: true,
        isCustom: true,
      });

      setShowAddModal(false);
      setFormName('');
      setFormUrl('');
      setFormKeyword('');
      setFeedback({ type: 'success', message: `已新增监控信源「${name}」。` });
    } catch (err) {
      setFeedback({ type: 'error', message: err?.message || '添加信源失败' });
    } finally {
      setSubmittingSource(false);
    }
  }

  function appendTokens(raw, current, setter) {
    const parts = raw
      .split(/[,，\n]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (parts.length === 0) return;
    const existing = new Set(current.map((s) => s.toLowerCase()));
    const next = [...current];
    for (const p of parts) {
      if (!existing.has(p.toLowerCase())) {
        next.push(p);
        existing.add(p.toLowerCase());
      }
    }
    setter(next);
  }

  async function handleSaveFilterRules() {
    setFeedback({ type: '', message: '' });
    setSavingRules(true);
    try {
      await onSaveRules?.({
        ...(rules || {}),
        customKeywords,
        customBlacklist,
      });
      setFeedback({
        type: 'success',
        message: '自定义加权关键词与噪音屏蔽规则已保存，将在下一次全网采集时立即生效。',
      });
    } catch (err) {
      setFeedback({ type: 'error', message: err?.message || '保存筛选规则失败' });
    } finally {
      setSavingRules(false);
    }
  }

  return (
    <div className="space-y-5 animate-editorial-in">
      {/* Sub-navigation */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div
          role="tablist"
          aria-label="信源与规则视图切换"
          className="inline-flex rounded-lg border border-[#D4CFC4] bg-[#F0EDE6] p-1 text-xs"
        >
          <button
            role="tab"
            type="button"
            aria-selected={sectionTab === 'sources'}
            onClick={() => setSectionTab('sources')}
            className={`inline-flex items-center gap-1.5 rounded-md px-3.5 py-1.5 font-medium transition cursor-pointer ${
              sectionTab === 'sources'
                ? 'bg-white text-[#0F172A] shadow-xs'
                : 'text-[#475569] hover:text-[#0F172A]'
            }`}
          >
            <Rss className="h-3.5 w-3.5" aria-hidden="true" />
            <span>全球信源矩阵（{stats.total}）</span>
          </button>
          <button
            role="tab"
            type="button"
            aria-selected={sectionTab === 'rules'}
            onClick={() => setSectionTab('rules')}
            className={`inline-flex items-center gap-1.5 rounded-md px-3.5 py-1.5 font-medium transition cursor-pointer ${
              sectionTab === 'rules'
                ? 'bg-white text-[#0F172A] shadow-xs'
                : 'text-[#475569] hover:text-[#0F172A]'
            }`}
          >
            <Filter className="h-3.5 w-3.5" aria-hidden="true" />
            <span>关键词加权与噪音屏蔽</span>
          </button>
        </div>

        {sectionTab === 'sources' && (
          <button
            id="btn-open-add-source"
            type="button"
            onClick={() => {
              setFeedback({ type: '', message: '' });
              setShowAddModal(true);
            }}
            className="inline-flex items-center gap-1.5 rounded-lg bg-[#0F172A] px-3.5 py-2 text-xs font-medium text-white hover:bg-[#1E293B] transition cursor-pointer"
          >
            <Plus className="h-3.5 w-3.5" aria-hidden="true" />
            <span>新增 RSS / 关键词追踪源</span>
          </button>
        )}
      </div>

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

      {sectionTab === 'sources' ? (
        <>
          {/* Health Strip */}
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            <div className="editorial-sheet rounded-xl px-4 py-3">
              <div className="text-[11px] text-[#64748B]">监控信源总数</div>
              <div className="mt-1 font-mono-tabular text-xl font-semibold text-[#0F172A]">
                {stats.total}
              </div>
            </div>
            <div className="editorial-sheet rounded-xl px-4 py-3">
              <div className="text-[11px] text-[#64748B]">健康采集中（正常）</div>
              <div className="mt-1 font-mono-tabular text-xl font-semibold text-emerald-800">
                {stats.healthy}
              </div>
            </div>
            <div className="editorial-sheet rounded-xl px-4 py-3">
              <div className="text-[11px] text-[#64748B]">退避熔断中</div>
              <div className="mt-1 font-mono-tabular text-xl font-semibold text-amber-800">
                {stats.backoff}
              </div>
            </div>
            <div className="editorial-sheet rounded-xl px-4 py-3">
              <div className="text-[11px] text-[#64748B]">已手动停用</div>
              <div className="mt-1 font-mono-tabular text-xl font-semibold text-[#64748B]">
                {stats.disabled}
              </div>
            </div>
          </div>

          {/* Filter Bar */}
          <div className="editorial-sheet rounded-xl p-4 flex flex-col md:flex-row md:items-center justify-between gap-3">
            <div className="relative flex-1 max-w-md">
              <Search
                className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-[#64748B]"
                aria-hidden="true"
              />
              <input
                type="search"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="筛选信源名称或订阅地址…"
                className="w-full rounded-lg border border-[#D4CFC4] bg-white pl-8 pr-3 py-1.5 text-xs text-[#0F172A] focus:border-[#0F172A] focus:outline-none"
              />
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <select
                aria-label="按领域筛选信源"
                value={domainFilter}
                onChange={(e) => setDomainFilter(e.target.value)}
                className="rounded-lg border border-[#D4CFC4] bg-white px-2.5 py-1.5 text-xs text-[#0F172A] focus:border-[#0F172A] focus:outline-none"
              >
                <option value="all">全部领域</option>
                {Object.values(DOMAIN_META).map((d) => (
                  <option key={d.id} value={d.id}>
                    {d.label}
                  </option>
                ))}
              </select>

              <select
                aria-label="按健康状态筛选信源"
                value={healthFilter}
                onChange={(e) => setHealthFilter(e.target.value)}
                className="rounded-lg border border-[#D4CFC4] bg-white px-2.5 py-1.5 text-xs text-[#0F172A] focus:border-[#0F172A] focus:outline-none"
              >
                <option value="all">全部健康状态</option>
                <option value="healthy">正常</option>
                <option value="backoff">退避熔断</option>
                <option value="disabled">已停用</option>
              </select>
            </div>
          </div>

          {/* Sources Table */}
          <div className="editorial-sheet rounded-xl overflow-hidden">
            {loading && sources.length === 0 ? (
              <div className="py-14 text-center text-xs text-[#64748B]">正在加载信源矩阵…</div>
            ) : filteredSources.length === 0 ? (
              <div className="py-14 text-center text-xs text-[#64748B]">
                暂无符合当前条件的监控信源。
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="border-b border-[#E4E0D8] bg-[#F4F1EA]/70 text-[11px] font-semibold text-[#475569]">
                      <th className="py-3 pl-5 pr-3">信源名称与地址</th>
                      <th className="py-3 px-3">所属领域</th>
                      <th className="py-3 px-3">类型 / 权重</th>
                      <th className="py-3 px-3">健康状态</th>
                      <th className="py-3 px-3">最近抓取</th>
                      <th className="py-3 pl-3 pr-5 text-right">启用 / 操作</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#EAE6DF] text-xs">
                    {filteredSources.map((src) => {
                      const domain = DOMAIN_META[src.domain] || DOMAIN_META.tech_ai;
                      const health = getSourceHealth(src);

                      return (
                        <tr key={src.id} className="hover:bg-[#FAF8F4]/75 transition-colors">
                          <td className="py-3.5 pl-5 pr-3 max-w-xs">
                            <div className="flex items-center gap-1.5 font-medium text-[#0F172A]">
                              <span className="truncate">{src.name}</span>
                              {src.isCustom && (
                                <span className="shrink-0 rounded bg-[#F0EDE6] px-1.5 py-0.5 text-[10px] text-[#475569]">
                                  自定义
                                </span>
                              )}
                            </div>
                            <a
                              href={src.url}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="mt-0.5 inline-flex items-center gap-1 text-[11px] text-[#64748B] hover:text-[#0F172A] max-w-full"
                            >
                              <span className="truncate max-w-[260px] font-mono-tabular">
                                {src.url}
                              </span>
                              <ExternalLink className="h-3 w-3 shrink-0" aria-hidden="true" />
                            </a>
                            {src.lastError && health.key === 'backoff' && (
                              <p className="mt-1 text-[10.5px] text-amber-900 truncate max-w-[280px]">
                                异常：{src.lastError}（连续失败 {src.consecutiveFailures} 次）
                              </p>
                            )}
                          </td>

                          <td className="py-3.5 px-3 whitespace-nowrap">
                            <span
                              className={`inline-flex items-center rounded-md border px-2 py-0.5 text-[11px] font-medium ${domain.badgeClass}`}
                            >
                              {domain.label}
                            </span>
                          </td>

                          <td className="py-3.5 px-3 whitespace-nowrap text-[#475569]">
                            <div>{SOURCE_TYPE_LABELS[src.type] || src.type}</div>
                            <div className="font-mono-tabular text-[11px] text-[#64748B]">
                              权重 {Number(src.authorityWeight ?? 0.8).toFixed(2)} · 每{' '}
                              {src.intervalMinutes || 30}m
                            </div>
                          </td>

                          <td className="py-3.5 px-3 whitespace-nowrap">
                            <span
                              className={`inline-flex items-center rounded-full border px-2.5 py-0.5 text-[11px] font-medium ${health.pillClass}`}
                            >
                              {health.label}
                            </span>
                          </td>

                          <td className="py-3.5 px-3 whitespace-nowrap font-mono-tabular text-[11px] text-[#64748B]">
                            {formatShortTime(src.lastFetchedAt)}
                          </td>

                          <td className="py-3.5 pl-3 pr-5 whitespace-nowrap text-right">
                            <div className="inline-flex items-center gap-3">
                              <button
                                type="button"
                                role="switch"
                                aria-checked={Boolean(src.enabled)}
                                aria-label={`切换 ${src.name} 启用状态`}
                                disabled={togglingId === src.id}
                                onClick={() => handleToggle(src)}
                                className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition cursor-pointer ${
                                  src.enabled ? 'bg-[#0F172A]' : 'bg-[#CBD5E1]'
                                } disabled:opacity-50`}
                              >
                                <span
                                  className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white transition ${
                                    src.enabled ? 'translate-x-4.5' : 'translate-x-1'
                                  }`}
                                />
                              </button>

                              {src.isCustom && (
                                <button
                                  type="button"
                                  disabled={deletingId === src.id}
                                  onClick={() => setPendingDeleteSource(src)}
                                  aria-label={`删除自定义信源 ${src.name}`}
                                  className="rounded p-1 text-[#94A3B8] hover:text-rose-700 hover:bg-rose-50 transition cursor-pointer"
                                >
                                  <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                                </button>
                              )}
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </>
      ) : (
        /* Filter Rules Visual Editor */
        <div className="editorial-sheet rounded-xl p-5 sm:p-6 space-y-6">
          <div className="flex flex-wrap items-start justify-between gap-3 pb-4 border-b border-[#EAE6DF]">
            <div>
              <h2 className="text-base font-semibold text-[#0F172A]">
                高优加权关键词与噪音黑名单规则
              </h2>
              <p className="mt-1 text-xs text-[#64748B] leading-relaxed">
                被屏蔽的噪音条目不会干扰实时流与飞书简报，但依然会 100% 无损保留在 Google Drive 每日原始冷存归档中。
              </p>
            </div>
            <button
              id="btn-save-rules"
              type="button"
              disabled={savingRules}
              onClick={handleSaveFilterRules}
              className="inline-flex items-center gap-1.5 rounded-lg bg-[#0F172A] px-4 py-2 text-xs font-medium text-white hover:bg-[#1E293B] disabled:opacity-55 transition cursor-pointer"
            >
              <span>{savingRules ? '正在保存…' : '保存筛选规则'}</span>
            </button>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
            {/* Boost Keywords */}
            <div className="space-y-3">
              <div>
                <h3 className="text-sm font-semibold text-[#0F172A]">
                  高优重点加权关键词（customKeywords）
                </h3>
                <p className="text-xs text-[#64748B] mt-0.5">
                  命中以下关键词的情报将自动获得评分加权，并优先进入 AGY 分析队列。
                </p>
              </div>

              <div className="flex gap-2">
                <input
                  id="input-custom-keyword"
                  type="text"
                  value={keywordInput}
                  onChange={(e) => setKeywordInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      appendTokens(keywordInput, customKeywords, setCustomKeywords);
                      setKeywordInput('');
                    }
                  }}
                  placeholder="例如：DeepMind, 固态电池, 室温超导（逗号或回车添加）"
                  className="flex-1 rounded-lg border border-[#D4CFC4] bg-white px-3 py-2 text-xs text-[#0F172A] focus:border-[#0F172A] focus:outline-none"
                />
                <button
                  type="button"
                  onClick={() => {
                    appendTokens(keywordInput, customKeywords, setCustomKeywords);
                    setKeywordInput('');
                  }}
                  className="rounded-lg border border-[#D4CFC4] bg-[#F7F5F0] px-3 py-2 text-xs font-medium text-[#0F172A] hover:bg-[#EFECE4] transition cursor-pointer"
                >
                  添加
                </button>
              </div>

              <div className="min-h-[96px] rounded-lg border border-[#E4E0D8] bg-[#FAF8F4] p-3 flex flex-wrap content-start gap-2">
                {customKeywords.length === 0 ? (
                  <span className="text-xs text-[#94A3B8]">
                    尚未添加自定义重点关键词（系统已内置前沿 AI、央行利率、地缘重大局势与顶级期刊突破加权规则）。
                  </span>
                ) : (
                  customKeywords.map((kw) => (
                    <span
                      key={kw}
                      className="inline-flex items-center gap-1.5 rounded-full border border-indigo-200 bg-indigo-50 px-2.5 py-1 text-xs font-medium text-indigo-900"
                    >
                      <span>{kw}</span>
                      <button
                        type="button"
                        aria-label={`移除加权关键词 ${kw}`}
                        onClick={() =>
                          setCustomKeywords((prev) => prev.filter((item) => item !== kw))
                        }
                        className="text-indigo-700 hover:text-indigo-950 cursor-pointer"
                      >
                        <X className="h-3 w-3" aria-hidden="true" />
                      </button>
                    </span>
                  ))
                )}
              </div>
            </div>

            {/* Blacklist Keywords */}
            <div className="space-y-3">
              <div>
                <h3 className="text-sm font-semibold text-[#0F172A]">
                  噪音屏蔽黑名单（customBlacklist）
                </h3>
                <p className="text-xs text-[#64748B] mt-0.5">
                  命中以下词汇的新闻将被挡在简报与实时流之外，仅静默写入原始冷存。
                </p>
              </div>

              <div className="flex gap-2">
                <input
                  id="input-custom-blacklist"
                  type="text"
                  value={blacklistInput}
                  onChange={(e) => setBlacklistInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      appendTokens(blacklistInput, customBlacklist, setCustomBlacklist);
                      setBlacklistInput('');
                    }
                  }}
                  placeholder="例如：折扣码, 明星绯闻, 空投活动（逗号或回车添加）"
                  className="flex-1 rounded-lg border border-[#D4CFC4] bg-white px-3 py-2 text-xs text-[#0F172A] focus:border-[#0F172A] focus:outline-none"
                />
                <button
                  type="button"
                  onClick={() => {
                    appendTokens(blacklistInput, customBlacklist, setCustomBlacklist);
                    setBlacklistInput('');
                  }}
                  className="rounded-lg border border-[#D4CFC4] bg-[#F7F5F0] px-3 py-2 text-xs font-medium text-[#0F172A] hover:bg-[#EFECE4] transition cursor-pointer"
                >
                  添加
                </button>
              </div>

              <div className="min-h-[96px] rounded-lg border border-[#E4E0D8] bg-[#FAF8F4] p-3 flex flex-wrap content-start gap-2">
                {customBlacklist.length === 0 ? (
                  <span className="text-xs text-[#94A3B8]">
                    尚未添加自定义屏蔽词（系统已内置娱乐八卦、币圈空气币/空投广告、导购优惠券与低影响常规新闻过滤）。
                  </span>
                ) : (
                  customBlacklist.map((kw) => (
                    <span
                      key={kw}
                      className="inline-flex items-center gap-1.5 rounded-full border border-rose-200 bg-rose-50 px-2.5 py-1 text-xs font-medium text-rose-900"
                    >
                      <span>{kw}</span>
                      <button
                        type="button"
                        aria-label={`移除黑名单关键词 ${kw}`}
                        onClick={() =>
                          setCustomBlacklist((prev) => prev.filter((item) => item !== kw))
                        }
                        className="text-rose-700 hover:text-rose-950 cursor-pointer"
                      >
                        <X className="h-3 w-3" aria-hidden="true" />
                      </button>
                    </span>
                  ))
                )}
              </div>
            </div>
          </div>

          {/* Built-in Reference */}
          <div className="pt-4 border-t border-[#EAE6DF]">
            <button
              type="button"
              onClick={() => setShowBuiltinRules((v) => !v)}
              className="text-xs font-medium text-[#475569] hover:text-[#0F172A] underline underline-offset-4 cursor-pointer"
            >
              {showBuiltinRules ? '隐藏内置默认规则明细' : '查看系统内置前沿加权与降噪规则'}
            </button>

            {showBuiltinRules && (
              <div className="mt-3 grid grid-cols-1 md:grid-cols-2 gap-4 text-[11px] text-[#475569]">
                <div className="rounded-lg bg-[#F7F5F0] border border-[#E4E0D8] p-3.5 space-y-1.5">
                  <div className="font-semibold text-[#0F172A]">
                    内置高信号加权模式（{rules?.boostPatterns?.length || 0} 条）
                  </div>
                  <div className="font-mono-tabular break-all leading-relaxed max-h-40 overflow-y-auto">
                    {(rules?.boostPatterns || []).map((p, i) => (
                      <div key={i}>• {typeof p === 'string' ? p : p.label || p.pattern}</div>
                    ))}
                  </div>
                </div>
                <div className="rounded-lg bg-[#F7F5F0] border border-[#E4E0D8] p-3.5 space-y-1.5">
                  <div className="font-semibold text-[#0F172A]">
                    内置噪音屏蔽模式（{rules?.blacklistPatterns?.length || 0} 条）
                  </div>
                  <div className="font-mono-tabular break-all leading-relaxed max-h-40 overflow-y-auto">
                    {(rules?.blacklistPatterns || []).map((p, i) => (
                      <div key={i}>• {typeof p === 'string' ? p : p.label || p.pattern}</div>
                    ))}
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Add Source Modal */}
      {showAddModal && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="add-source-modal-title"
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/45 p-4 backdrop-blur-[1px]"
        >
          <div className="editorial-sheet w-full max-w-lg rounded-xl overflow-hidden animate-editorial-in">
            <div className="px-5 py-4 border-b border-[#EAE6DF] flex items-center justify-between bg-[#F4F1EA]/70">
              <h3 id="add-source-modal-title" className="text-sm font-semibold text-[#0F172A]">
                新增全球情报监控信源
              </h3>
              <button
                type="button"
                aria-label="关闭弹窗"
                onClick={() => setShowAddModal(false)}
                className="rounded p-1 text-[#64748B] hover:text-[#0F172A] cursor-pointer"
              >
                <X className="h-4 w-4" aria-hidden="true" />
              </button>
            </div>

            <form onSubmit={handleAddSourceSubmit} className="p-5 space-y-4">
              <div className="grid grid-cols-2 gap-2 rounded-lg bg-[#F0EDE6] p-1 text-xs">
                <button
                  type="button"
                  onClick={() => setAddMode('rss')}
                  className={`inline-flex items-center justify-center gap-1.5 rounded-md py-1.5 font-medium transition cursor-pointer ${
                    addMode === 'rss' ? 'bg-white text-[#0F172A] shadow-xs' : 'text-[#475569]'
                  }`}
                >
                  <Rss className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>RSS / Atom 订阅源</span>
                </button>
                <button
                  type="button"
                  onClick={() => setAddMode('google_news')}
                  className={`inline-flex items-center justify-center gap-1.5 rounded-md py-1.5 font-medium transition cursor-pointer ${
                    addMode === 'google_news'
                      ? 'bg-white text-[#0F172A] shadow-xs'
                      : 'text-[#475569]'
                  }`}
                >
                  <Globe className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Google News 关键词追踪</span>
                </button>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium text-[#334155] mb-1">
                    信源显示名称
                  </label>
                  <input
                    type="text"
                    required
                    value={formName}
                    onChange={(e) => setFormName(e.target.value)}
                    placeholder={
                      addMode === 'google_news' ? '例如：可控核聚变前沿追踪' : '例如：DeepMind Research'
                    }
                    className="w-full rounded-md border border-[#D4CFC4] bg-white px-3 py-2 text-xs text-[#0F172A] focus:border-[#0F172A] focus:outline-none"
                  />
                </div>

                <div>
                  <label className="block text-xs font-medium text-[#334155] mb-1">归属领域</label>
                  <select
                    value={formDomain}
                    onChange={(e) => setFormDomain(e.target.value)}
                    className="w-full rounded-md border border-[#D4CFC4] bg-white px-3 py-2 text-xs text-[#0F172A] focus:border-[#0F172A] focus:outline-none"
                  >
                    {Object.values(DOMAIN_META).map((d) => (
                      <option key={d.id} value={d.id}>
                        {d.fullLabel}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              {addMode === 'rss' ? (
                <div>
                  <label className="block text-xs font-medium text-[#334155] mb-1">
                    RSS / Atom 订阅 URL
                  </label>
                  <input
                    type="url"
                    required
                    value={formUrl}
                    onChange={(e) => setFormUrl(e.target.value)}
                    placeholder="https://example.com/feed.xml"
                    className="w-full rounded-md border border-[#D4CFC4] bg-white px-3 py-2 text-xs text-[#0F172A] focus:border-[#0F172A] focus:outline-none"
                  />
                </div>
              ) : (
                <div className="space-y-3">
                  <div>
                    <label className="block text-xs font-medium text-[#334155] mb-1">
                      追踪检索词（支持引号精确短语与 OR / when:1d）
                    </label>
                    <input
                      type="text"
                      required
                      value={formKeyword}
                      onChange={(e) => setFormKeyword(e.target.value)}
                      placeholder='例如："nuclear fusion" OR "quantum error correction" when:2d'
                      className="w-full rounded-md border border-[#D4CFC4] bg-white px-3 py-2 text-xs text-[#0F172A] focus:border-[#0F172A] focus:outline-none"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-[#334155] mb-1">
                      新闻语区版本
                    </label>
                    <select
                      value={formEdition}
                      onChange={(e) => setFormEdition(e.target.value)}
                      className="w-full rounded-md border border-[#D4CFC4] bg-white px-3 py-2 text-xs text-[#0F172A] focus:border-[#0F172A] focus:outline-none"
                    >
                      {GNEWS_EDITIONS.map((ed) => (
                        <option key={ed.id} value={ed.id}>
                          {ed.label}
                        </option>
                      ))}
                    </select>
                  </div>
                  {builtGoogleNewsUrl && (
                    <div className="rounded-md bg-[#F7F5F0] border border-[#E4E0D8] p-2.5">
                      <div className="text-[10.5px] text-[#64748B] mb-0.5">
                        自动生成的 Google News RSS 地址预览：
                      </div>
                      <div className="font-mono-tabular text-[11px] text-[#1E293B] break-all">
                        {builtGoogleNewsUrl}
                      </div>
                    </div>
                  )}
                </div>
              )}

              <div className="grid grid-cols-3 gap-3">
                <div>
                  <label className="block text-xs font-medium text-[#334155] mb-1">
                    轮询间隔 (分钟)
                  </label>
                  <input
                    type="number"
                    min="5"
                    max="720"
                    value={formInterval}
                    onChange={(e) => setFormInterval(e.target.value)}
                    className="w-full rounded-md border border-[#D4CFC4] bg-white px-2.5 py-1.5 text-xs font-mono-tabular text-[#0F172A]"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-[#334155] mb-1">
                    权威权重 (0.5–1.0)
                  </label>
                  <input
                    type="number"
                    min="0.5"
                    max="1.0"
                    step="0.05"
                    value={formWeight}
                    onChange={(e) => setFormWeight(e.target.value)}
                    className="w-full rounded-md border border-[#D4CFC4] bg-white px-2.5 py-1.5 text-xs font-mono-tabular text-[#0F172A]"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-[#334155] mb-1">语言</label>
                  <select
                    value={formLanguage}
                    onChange={(e) => setFormLanguage(e.target.value)}
                    className="w-full rounded-md border border-[#D4CFC4] bg-white px-2.5 py-1.5 text-xs text-[#0F172A]"
                  >
                    <option value="en">英文 (en)</option>
                    <option value="zh">中文 (zh)</option>
                  </select>
                </div>
              </div>

              <div className="flex justify-end gap-2 pt-3 border-t border-[#EAE6DF]">
                <button
                  type="button"
                  onClick={() => setShowAddModal(false)}
                  className="rounded-lg border border-[#D4CFC4] bg-white px-4 py-2 text-xs font-medium text-[#334155] hover:bg-[#F7F5F0] cursor-pointer"
                >
                  取消
                </button>
                <button
                  type="submit"
                  disabled={submittingSource}
                  className="rounded-lg bg-[#0F172A] px-4 py-2 text-xs font-medium text-white hover:bg-[#1E293B] disabled:opacity-55 cursor-pointer"
                >
                  {submittingSource ? '添加中…' : '确认添加信源'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Delete Custom Source Confirmation Modal */}
      {pendingDeleteSource && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="delete-source-title"
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/45 p-4 backdrop-blur-[1px]"
        >
          <div className="editorial-sheet w-full max-w-md rounded-xl p-5 space-y-4">
            <h3 id="delete-source-title" className="text-sm font-semibold text-[#0F172A]">
              确认删除自定义信源
            </h3>
            <p className="text-xs text-[#475569] leading-relaxed">
              确定要永久移除自定义信源 <strong>「{pendingDeleteSource.name}」</strong> 吗？已采集入库的历史情报不会受到影响。
            </p>
            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setPendingDeleteSource(null)}
                className="rounded-lg border border-[#D4CFC4] bg-white px-3.5 py-1.5 text-xs font-medium text-[#334155] hover:bg-[#F7F5F0] cursor-pointer"
              >
                取消
              </button>
              <button
                type="button"
                disabled={deletingId === pendingDeleteSource.id}
                onClick={handleConfirmDelete}
                className="rounded-lg bg-rose-700 px-3.5 py-1.5 text-xs font-medium text-white hover:bg-rose-800 disabled:opacity-55 cursor-pointer"
              >
                {deletingId === pendingDeleteSource.id ? '删除中…' : '确认删除'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
