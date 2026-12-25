import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { onAuthStateChanged } from 'firebase/auth';
import { collection, limit, onSnapshot, orderBy, query } from 'firebase/firestore';
import {
  Activity,
  AlertCircle,
  BookOpen,
  CheckCircle2,
  LogOut,
  Newspaper,
  Rss,
  Settings2,
  X,
} from 'lucide-react';
import {
  OWNER_EMAIL_DEFAULT,
  OperationType,
  handleFirestoreError,
  initFirebaseClient,
  isVerifiedOwner,
  signOutOwner,
} from './lib/firebase.js';
import { api } from './services/api.js';
import { clearAccessToken, configureGoogleClientId } from './services/googleAuth.js';
import LoginGate from './components/LoginGate.jsx';
import SetupWizard from './components/SetupWizard.jsx';
import LiveFeed from './components/LiveFeed.jsx';
import DigestArchive from './components/DigestArchive.jsx';
import SourcesRules from './components/SourcesRules.jsx';
import AgyOpsBackup from './components/AgyOpsBackup.jsx';

const NAV_TABS = [
  { id: 'feed', label: '实时情报流', icon: Newspaper },
  { id: 'digests', label: '早晚智库简报', icon: BookOpen },
  { id: 'sources', label: '信源与筛选规则', icon: Rss },
  { id: 'ops', label: 'AGY 运维与冷存', icon: Activity },
];

function extractArray(payload, keys = []) {
  if (Array.isArray(payload)) return payload;
  if (!payload || typeof payload !== 'object') return [];
  for (const k of keys) {
    if (Array.isArray(payload[k])) return payload[k];
  }
  return [];
}

function getBeijingClockString() {
  return new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(new Date());
}

export default function App() {
  // Auth & initialization state
  const [clientBundle, setClientBundle] = useState(null);
  const [initError, setInitError] = useState('');
  const [authReady, setAuthReady] = useState(false);
  const [user, setUser] = useState(null);

  // Navigation & SetupWizard visibility
  const [activeTab, setActiveTab] = useState('feed');
  const [feedSortMode, setFeedSortMode] = useState('date_score');
  const [setupOpen, setSetupOpen] = useState(false);
  const userToggledSetupRef = useRef(false);

  // Live & REST domain state (empty until verified owner signs in)
  const [overview, setOverview] = useState(null);
  const [events, setEvents] = useState([]);
  const [digests, setDigests] = useState([]);
  const [sources, setSources] = useState([]);
  const [rules, setRules] = useState(null);
  const [settings, setSettings] = useState(null);
  const [secrets, setSecrets] = useState(null);
  const [backups, setBackups] = useState([]);
  const [pendingBackupDates, setPendingBackupDates] = useState([]);
  const [logs, setLogs] = useState([]);

  // Sync & operation states
  const [loadingData, setLoadingData] = useState(false);
  const [liveEventsReady, setLiveEventsReady] = useState(false);
  const liveEventsReadyRef = useRef(false);
  const [globalError, setGlobalError] = useState('');
  const [feedError, setFeedError] = useState('');
  const [digestsError, setDigestsError] = useState('');
  const [sourcesError, setSourcesError] = useState('');
  const [runningCollect, setRunningCollect] = useState(false);
  const [runningDigest, setRunningDigest] = useState(false);
  const [toast, setToast] = useState(null);
  const [beijingTime, setBeijingTime] = useState(() => getBeijingClockString());

  const toastTimerRef = useRef(null);

  const notify = useCallback((message, tone = 'info') => {
    setToast({ message, tone });
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setToast(null), 4500);
  }, []);

  // Live UTC+8 masthead clock
  useEffect(() => {
    const id = window.setInterval(() => {
      setBeijingTime(getBeijingClockString());
    }, 30_000);
    return () => window.clearInterval(id);
  }, []);

  // Boot client SDK from GET /api/firebase-config
  const bootClient = useCallback(async () => {
    setInitError('');
    setAuthReady(false);
    try {
      const bundle = await initFirebaseClient();
      setClientBundle(bundle);
    } catch (err) {
      setInitError(err?.message || '无法加载系统公开配置，请确认服务已正常启动。');
      setAuthReady(true);
    }
  }, []);

  useEffect(() => {
    bootClient();
  }, [bootClient]);

  const ownerEmail = clientBundle?.ownerEmail || OWNER_EMAIL_DEFAULT;
  const verifiedOwner = useMemo(() => isVerifiedOwner(user, ownerEmail), [user, ownerEmail]);

  const clearPrivateState = useCallback(() => {
    setOverview(null);
    setEvents([]);
    setDigests([]);
    setSources([]);
    setRules(null);
    setSettings(null);
    setSecrets(null);
    setBackups([]);
    setPendingBackupDates([]);
    setLogs([]);
    liveEventsReadyRef.current = false;
    setLiveEventsReady(false);
    setGlobalError('');
    setFeedError('');
    setDigestsError('');
    setSourcesError('');
    userToggledSetupRef.current = false;
  }, []);

  const refreshSecrets = useCallback(async () => {
    const data = await api.getSecrets();
    const resolved = data?.secrets || data || null;
    setSecrets(resolved);
    if (resolved?.googleClientId) {
      configureGoogleClientId(resolved.googleClientId);
    }
    const sdkConfigured = Boolean(
      resolved?.feishuAppId && resolved?.feishuAppSecretConfigured && resolved?.feishuReceiveId
    );
    const webhookConfigured = Boolean(
      resolved?.feishuWebhookConfigured ??
        resolved?.hasFeishuWebhook ??
        resolved?.configured?.feishuWebhook ??
        resolved?.feishuWebhookMasked ??
        resolved?.feishuWebhookUrlMasked ??
        resolved?.masked?.feishuWebhookUrl
    );
    const configured = Boolean(
      resolved?.feishuConfigured !== undefined
        ? resolved.feishuConfigured
        : sdkConfigured || webhookConfigured
    );
    if (!userToggledSetupRef.current) {
      setSetupOpen(!configured);
    }
    return resolved;
  }, []);

  const refreshBackups = useCallback(async () => {
    const data = await api.listBackups(60);
    setBackups(extractArray(data, ['backups', 'records', 'items']));
    setPendingBackupDates(
      Array.isArray(data?.pendingDates)
        ? data.pendingDates
        : Array.isArray(data?.pendingBackupDates)
          ? data.pendingBackupDates
          : Array.isArray(data?.dates)
            ? data.dates
            : []
    );
  }, []);

  const loadWorkspaceData = useCallback(async () => {
    setLoadingData(true);
    setGlobalError('');
    setFeedError('');
    setDigestsError('');
    setSourcesError('');

    const results = await Promise.allSettled([
      api.getOverview(),
      api.listEvents({ limit: 200 }),
      api.listDigests(30),
      api.listSources(),
      api.getRules(),
      api.getSettings(),
      refreshSecrets(),
      refreshBackups(),
      api.listLogs(60),
    ]);

    const [
      overviewRes,
      eventsRes,
      digestsRes,
      sourcesRes,
      rulesRes,
      settingsRes,
      secretsRes,
      backupsRes,
      logsRes,
    ] = results;

    if (overviewRes.status === 'fulfilled') {
      setOverview(overviewRes.value);
    }
    if (eventsRes.status === 'fulfilled') {
      const list = extractArray(eventsRes.value, ['events', 'items']);
      setEvents((prev) => (prev.length > 0 && liveEventsReadyRef.current ? prev : list));
    } else {
      setFeedError(eventsRes.reason?.message || '无法加载情报列表');
    }

    if (digestsRes.status === 'fulfilled') {
      setDigests(extractArray(digestsRes.value, ['digests', 'items']));
    } else {
      setDigestsError(digestsRes.reason?.message || '无法加载早晚简报档案');
    }

    if (sourcesRes.status === 'fulfilled') {
      setSources(extractArray(sourcesRes.value, ['sources', 'items']));
    } else {
      setSourcesError(sourcesRes.reason?.message || '无法加载信源列表');
    }

    if (rulesRes.status === 'fulfilled') {
      setRules(rulesRes.value?.rules || rulesRes.value || null);
    }

    if (settingsRes.status === 'fulfilled') {
      setSettings(settingsRes.value?.settings || settingsRes.value || null);
    }

    if (logsRes.status === 'fulfilled') {
      const list = extractArray(logsRes.value, ['logs', 'entries', 'items']);
      setLogs((prev) => (prev.length > 0 ? prev : list));
    }

    const failedCount = results.filter((r) => r.status === 'rejected').length;
    if (failedCount === results.length) {
      const firstErr = results[0]?.reason?.message || '无法连接到后端情报服务，请稍后重试。';
      setGlobalError(firstErr);
    } else if (secretsRes.status === 'rejected' || backupsRes.status === 'rejected') {
      const errMsg =
        secretsRes.status === 'rejected'
          ? secretsRes.reason?.message
          : backupsRes.reason?.message;
      if (errMsg) setGlobalError(errMsg);
    }

    setLoadingData(false);
  }, [refreshBackups, refreshSecrets]);

  // Strict auth gate + scoped realtime listeners inside onAuthStateChanged
  useEffect(() => {
    if (!clientBundle?.auth) return undefined;

    let unsubEvents = null;
    let unsubLogs = null;

    const cleanupRealtime = () => {
      if (unsubEvents) {
        unsubEvents();
        unsubEvents = null;
      }
      if (unsubLogs) {
        unsubLogs();
        unsubLogs = null;
      }
      liveEventsReadyRef.current = false;
      setLiveEventsReady(false);
    };

    const unsubAuth = onAuthStateChanged(clientBundle.auth, (nextUser) => {
      cleanupRealtime();
      setUser(nextUser || null);
      setAuthReady(true);

      if (!nextUser || !isVerifiedOwner(nextUser, clientBundle.ownerEmail)) {
        // Strictly wipe in-memory Google Drive token & private UI state on sign-out or non-owner
        clearAccessToken();
        clearPrivateState();
        return;
      }

      // Authenticated verified owner: attach scoped realtime snapshots
      try {
        const eventsQuery = query(
          collection(clientBundle.db, 'events'),
          orderBy('createdAt', 'desc'),
          limit(200)
        );
        unsubEvents = onSnapshot(
          eventsQuery,
          (snapshot) => {
            const rows = snapshot.docs.map((d) => ({ id: d.id, ...d.data() }));
            setEvents(rows);
            liveEventsReadyRef.current = true;
            setLiveEventsReady(true);
          },
          (err) => {
            liveEventsReadyRef.current = false;
            setLiveEventsReady(false);
            try {
              handleFirestoreError(err, OperationType.LIST, 'events');
            } catch {
              setFeedError('实时情报流连接受限，已自动回退至接口拉取模式。');
            }
          }
        );

        const logsQuery = query(
          collection(clientBundle.db, 'run_logs'),
          orderBy('createdAt', 'desc'),
          limit(60)
        );
        unsubLogs = onSnapshot(
          logsQuery,
          (snapshot) => {
            const rows = snapshot.docs.map((d) => ({ id: d.id, ...d.data() }));
            setLogs(rows);
          },
          (err) => {
            try {
              handleFirestoreError(err, OperationType.LIST, 'run_logs');
            } catch {
              // Keep REST logs fallback without alarming banner
            }
          }
        );
      } catch (err) {
        setFeedError(err?.message || '初始化实时情报订阅通道时发生异常。');
      }

      loadWorkspaceData();
    });

    return () => {
      cleanupRealtime();
      unsubAuth();
    };
  }, [clientBundle, clearPrivateState, loadWorkspaceData]);

  async function handleSignOut() {
    clearAccessToken();
    clearPrivateState();
    await signOutOwner();
  }

  async function handleToggleStar(ev) {
    const nextStarred = !ev.starred;
    setEvents((prev) =>
      prev.map((item) => (item.id === ev.id ? { ...item, starred: nextStarred } : item))
    );
    try {
      await api.patchEvent(ev.id, { starred: nextStarred });
      notify(nextStarred ? '已收藏，该事件将永久保留' : '已取消收藏', 'info');
    } catch (err) {
      setEvents((prev) =>
        prev.map((item) => (item.id === ev.id ? { ...item, starred: ev.starred } : item))
      );
      setFeedError(err?.message || '更新收藏状态失败');
    }
  }

  async function handleRunNow() {
    setRunningCollect(true);
    setFeedError('');
    try {
      const res = await api.runNow({ forceFetch: true });
      notify(
        res?.message || '全网信源采集与去重聚类已执行完成',
        'success'
      );
      await loadWorkspaceData();
    } catch (err) {
      setFeedError(err?.message || '手动触发全网采集失败');
    } finally {
      setRunningCollect(false);
    }
  }

  async function handlePushDigestNow() {
    setRunningDigest(true);
    setFeedError('');
    setDigestsError('');
    try {
      const res = await api.pushDigestNow({});
      notify(res?.message || '最新智库简报已汇编并推送至飞书', 'success');
      await loadWorkspaceData();
    } catch (err) {
      const msg = err?.message || '立即生成简报失败';
      setFeedError(msg);
      setDigestsError(msg);
    } finally {
      setRunningDigest(false);
    }
  }

  async function handleRepushDigest(digestId) {
    await api.repushDigest(digestId);
    notify('简报已重新推送至飞书', 'success');
    const data = await api.listDigests(30);
    setDigests(extractArray(data, ['digests', 'items']));
  }

  async function handleToggleSource(sourceId, enabled) {
    await api.patchSource(sourceId, { enabled });
    setSources((prev) =>
      prev.map((s) => (s.id === sourceId ? { ...s, enabled } : s))
    );
    notify(enabled ? '已启用该信源监控' : '已暂停该信源抓取', 'info');
  }

  async function handleCreateSource(sourcePayload) {
    await api.createSource(sourcePayload);
    const data = await api.listSources();
    setSources(extractArray(data, ['sources', 'items']));
    notify(`已新增监控信源「${sourcePayload.name}」`, 'success');
  }

  async function handleDeleteSource(sourceId) {
    await api.deleteSource(sourceId);
    setSources((prev) => prev.filter((s) => s.id !== sourceId));
    notify('自定义信源已删除', 'info');
  }

  async function handleSaveRules(nextRules) {
    const res = await api.saveRules(nextRules);
    setRules(res?.rules || nextRules);
    notify('关键词与降噪规则已更新', 'success');
  }

  async function handleSaveSettings(nextSettings) {
    const res = await api.saveSettings(nextSettings);
    setSettings(res?.settings || nextSettings);
    const ov = await api.getOverview().catch(() => null);
    if (ov) setOverview(ov);
  }

  async function handleSecretsUpdated() {
    await refreshSecrets();
    const ov = await api.getOverview().catch(() => null);
    if (ov) setOverview(ov);
  }

  // Strictly gate the entire workstation behind verified owner sign-in
  if (!authReady || initError || !verifiedOwner) {
    return (
      <LoginGate
        auth={clientBundle?.auth || null}
        user={user}
        ownerEmail={ownerEmail}
        initializing={!authReady && !initError}
        initError={initError}
        onSignOut={handleSignOut}
        onRetryInit={bootClient}
      />
    );
  }

  const agyStatus = String(
    overview?.agyHealth?.status || overview?.agyWorkerHealth?.status || 'healthy'
  ).toLowerCase();
  const agyHeaderTone =
    agyStatus === 'quota_exhausted'
      ? { dot: 'bg-amber-600', text: 'AGY 额度告警' }
      : agyStatus === 'offline' || agyStatus === 'degraded' || agyStatus === 'error'
        ? { dot: 'bg-rose-600', text: '算法兜底接管' }
        : { dot: 'bg-emerald-600', text: 'AGY 精炼正常' };

  const feishuConfigured = Boolean(
    secrets?.feishuConfigured ??
      overview?.feishuConfigured ??
      (secrets?.feishuAppId && secrets?.feishuAppSecretConfigured && secrets?.feishuReceiveId) ??
      secrets?.feishuWebhookConfigured
  );
  const feishuMode = secrets?.feishuMode || overview?.feishuMode || 'sdk';
  const feishuHeaderLabel = !feishuConfigured
    ? '飞书待配置'
    : feishuMode === 'webhook'
      ? '飞书 Webhook'
      : '飞书官方 SDK';

  const breakingThreshold = Number(settings?.breakingThreshold ?? 8.5);
  const pendingBackupCount = pendingBackupDates.length;

  return (
    <div className="min-h-screen bg-[#F7F5F0] text-[#0F172A] flex flex-col">
      {/* Editorial Top Masthead */}
      <header className="sticky top-0 z-30 border-b border-[#E4E0D8] bg-[#FFFEFC]/95 backdrop-blur-xs">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8">
          <div className="py-3.5 flex flex-wrap items-center justify-between gap-4">
            {/* Brand Title */}
            <div className="flex items-baseline gap-3">
              <h1 className="font-editorial text-xl sm:text-2xl font-semibold text-[#0F172A] tracking-tight">
                全球情报哨兵
              </h1>
              <span className="hidden md:inline text-[11px] font-mono-tabular uppercase tracking-[0.18em] text-[#64748B]">
                Global Pulse Sentinel
              </span>
            </div>

            {/* Live Status Telemetry & Owner Actions */}
            <div className="flex flex-wrap items-center gap-2.5 sm:gap-3 text-xs">
              <div className="hidden sm:inline-flex items-center gap-1.5 rounded-full border border-[#E4E0D8] bg-[#F7F5F0] px-3 py-1 text-[11px] font-medium text-[#334155]">
                <span className={`h-2 w-2 rounded-full ${agyHeaderTone.dot}`} aria-hidden="true" />
                <span>{agyHeaderTone.text}</span>
              </div>

              <button
                type="button"
                onClick={() => {
                  userToggledSetupRef.current = true;
                  setSetupOpen((v) => !v);
                }}
                className="inline-flex items-center gap-1.5 rounded-md border border-[#D4CFC4] bg-white px-2.5 py-1.5 text-xs font-medium text-[#334155] hover:bg-[#F7F5F0] transition cursor-pointer"
              >
                <span
                  className={`h-2 w-2 rounded-full ${
                    feishuConfigured ? 'bg-emerald-600' : 'bg-amber-600'
                  }`}
                  aria-hidden="true"
                />
                <Settings2 className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{feishuHeaderLabel} / AGY 接入</span>
              </button>

              <span className="hidden lg:inline font-mono-tabular text-[11px] text-[#64748B]">
                北京时间 {beijingTime}
              </span>

              <span
                title={`已验证所有者：${user?.email}`}
                className="hidden md:inline font-mono-tabular text-[11px] text-[#475569] px-2 py-1 rounded bg-[#F0EDE6] border border-[#E4E0D8]"
              >
                {user?.email}
              </span>

              <button
                id="btn-header-signout"
                type="button"
                onClick={handleSignOut}
                className="inline-flex items-center gap-1 rounded-md border border-[#D4CFC4] bg-white px-2.5 py-1.5 text-xs font-medium text-[#334155] hover:text-rose-800 hover:border-rose-300 transition cursor-pointer"
              >
                <LogOut className="h-3.5 w-3.5" aria-hidden="true" />
                <span>退出</span>
              </button>
            </div>
          </div>

          {/* Primary Navigation Tabs */}
          <nav
            aria-label="主工作台视图导航"
            className="-mb-px flex items-center gap-1 overflow-x-auto"
          >
            {NAV_TABS.map((tab) => {
              const Icon = tab.icon;
              const active = activeTab === tab.id;
              return (
                <button
                  key={tab.id}
                  id={`nav-tab-${tab.id}`}
                  type="button"
                  onClick={() => setActiveTab(tab.id)}
                  className={`inline-flex items-center gap-2 whitespace-nowrap border-b-2 px-4 py-2.5 text-xs sm:text-sm font-medium transition cursor-pointer ${
                    active
                      ? 'border-[#0F172A] text-[#0F172A]'
                      : 'border-transparent text-[#64748B] hover:text-[#0F172A] hover:border-[#CBD5E1]'
                  }`}
                >
                  <Icon className="h-4 w-4" aria-hidden="true" />
                  <span>{tab.label}</span>
                  {tab.id === 'ops' && pendingBackupCount > 0 && (
                    <span className="rounded-full bg-amber-100 border border-amber-300 px-1.5 py-0.2 font-mono-tabular text-[10px] font-semibold text-amber-900">
                      {pendingBackupCount} 待冷存
                    </span>
                  )}
                </button>
              );
            })}
          </nav>
        </div>
      </header>

      {/* Main Content Container */}
      <main className="flex-1 w-full max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-6">
        {/* Global Error Banner */}
        {globalError && (
          <div
            role="alert"
            className="mb-5 rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-xs text-rose-900 flex items-center justify-between gap-3"
          >
            <div className="flex items-start gap-2.5">
              <AlertCircle className="h-4 w-4 mt-0.5 shrink-0 text-rose-700" aria-hidden="true" />
              <span>{globalError}</span>
            </div>
            <button
              type="button"
              onClick={loadWorkspaceData}
              className="shrink-0 rounded border border-rose-300 bg-white px-2.5 py-1 text-xs font-medium text-rose-900 hover:bg-rose-50 cursor-pointer"
            >
              重新加载
            </button>
          </div>
        )}

        {/* Collapsible Setup & Automation Banner */}
        <SetupWizard
          secrets={secrets}
          driveFolderId={settings?.driveFolderId || ''}
          isOpen={setupOpen}
          onToggleOpen={() => {
            userToggledSetupRef.current = true;
            setSetupOpen((v) => !v);
          }}
          onSecretsUpdated={handleSecretsUpdated}
          onNotify={notify}
        />

        {/* Active View */}
        {activeTab === 'feed' && (
          <LiveFeed
            events={events}
            loading={loadingData}
            error={feedError}
            breakingThreshold={breakingThreshold}
            liveSyncActive={liveEventsReady}
            runningCollect={runningCollect}
            runningDigest={runningDigest}
            sortMode={feedSortMode}
            onSortModeChange={setFeedSortMode}
            onToggleStar={handleToggleStar}
            onRunNow={handleRunNow}
            onPushDigestNow={handlePushDigestNow}
            onRefresh={loadWorkspaceData}
          />
        )}

        {activeTab === 'digests' && (
          <DigestArchive
            digests={digests}
            loading={loadingData}
            error={digestsError}
            breakingThreshold={breakingThreshold}
            onRepushDigest={handleRepushDigest}
            onGenerateNow={handlePushDigestNow}
            generatingDigest={runningDigest}
          />
        )}

        {activeTab === 'sources' && (
          <SourcesRules
            sources={sources}
            rules={rules}
            loading={loadingData}
            error={sourcesError}
            onToggleSource={handleToggleSource}
            onCreateSource={handleCreateSource}
            onDeleteSource={handleDeleteSource}
            onSaveRules={handleSaveRules}
          />
        )}

        {activeTab === 'ops' && (
          <AgyOpsBackup
            overview={overview}
            settings={settings}
            secrets={secrets}
            backups={backups}
            pendingBackupDates={pendingBackupDates}
            logs={logs}
            onSaveSettings={handleSaveSettings}
            onRefreshBackups={refreshBackups}
            onOpenFeishuSetup={() => {
              userToggledSetupRef.current = true;
              setSetupOpen(true);
              window.scrollTo({ top: 0, behavior: 'smooth' });
            }}
            onNotify={notify}
          />
        )}
      </main>

      {/* Editorial Footer (Zero tech-stack callouts) */}
      <footer className="mt-10 border-t border-[#E4E0D8] bg-[#F4F1EA]/60">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-4 flex flex-wrap items-center justify-between gap-2 text-[11px] text-[#64748B]">
          <span>全球情报哨兵 · 科技与 AI / 地缘突发 / 宏观财经 / 基础科学前沿监测工作台</span>
          <span>飞书早晚智库简报 · AGY 订阅分析联动 · Google Drive 100% 无损冷存归档</span>
        </div>
      </footer>

      {/* Toast Notification */}
      {toast && (
        <div
          role="status"
          aria-live="polite"
          className="fixed bottom-5 right-5 z-50 max-w-sm rounded-xl border border-[#D4CFC4] bg-[#0F172A] px-4 py-3 text-xs text-white shadow-lg flex items-center gap-2.5 animate-editorial-in"
        >
          <CheckCircle2
            className={`h-4 w-4 shrink-0 ${
              toast.tone === 'success' ? 'text-emerald-400' : 'text-slate-300'
            }`}
            aria-hidden="true"
          />
          <span className="leading-snug">{toast.message}</span>
          <button
            type="button"
            aria-label="关闭通知"
            onClick={() => setToast(null)}
            className="ml-1 text-slate-400 hover:text-white cursor-pointer"
          >
            <X className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </div>
      )}
    </div>
  );
}
