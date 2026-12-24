import { useEffect, useMemo, useState } from 'react';
import {
  Activity,
  AlertCircle,
  CheckCircle2,
  Clock,
  CloudUpload,
  Download,
  ExternalLink,
  FileDown,
  HardDrive,
  ShieldAlert,
  ShieldCheck,
  X,
} from 'lucide-react';
import { api } from '../services/api.js';
import {
  getAccessToken,
  getTokenRemainingMinutes,
  hasValidAccessToken,
  resolveGoogleClientId,
  revokeAccessToken,
} from '../services/googleAuth.js';
import {
  downloadLocalBackupFiles,
  parseArchivePathParts,
  syncBundleToGoogleDrive,
} from '../services/googleDriveSync.js';

function formatBeijingDateTime(iso) {
  if (!iso) return '暂无记录';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).format(d);
}

function formatKb(bytes) {
  const num = Number(bytes || 0);
  if (num <= 0) return '0.0 KB';
  return `${(num / 1024).toFixed(1)} KB`;
}

function getAgyHealthBadge(health) {
  const status = String(health?.status || 'healthy').toLowerCase();
  if (status === 'quota_exhausted') {
    return {
      label: '额度触顶告警',
      pillClass: 'bg-amber-50 text-amber-900 border-amber-300',
      dotClass: 'bg-amber-600',
      description: 'AGY 订阅额度已触顶，系统已向飞书发出告警并自动切换至算法双语兜底接管。',
    };
  }
  if (status === 'offline' || status === 'degraded' || status === 'error' || status === 'fallback') {
    return {
      label: '算法兜底接管中',
      pillClass: 'bg-rose-50 text-rose-900 border-rose-300',
      dotClass: 'bg-rose-600',
      description: '未在设定超时窗口内收到 AGY 精炼回传，紧急突发与早晚简报正由本地算法兜底保障准点推送。',
    };
  }
  return {
    label: '健康',
    pillClass: 'bg-emerald-50 text-emerald-900 border-emerald-200',
    dotClass: 'bg-emerald-600',
    description: 'AGY 订阅分析端心跳正常，持续提供高质量中文智库摘要与跨领域脉络综述。',
  };
}

export default function AgyOpsBackup({
  overview,
  settings,
  secrets,
  backups = [],
  pendingBackupDates = [],
  logs = [],
  onSaveSettings,
  onRefreshBackups,
  onOpenFeishuSetup,
  onNotify,
}) {
  const [form, setForm] = useState({
    timeZone: 'Asia/Shanghai',
    morningTime: '08:00',
    eveningTime: '20:00',
    breakingThreshold: '8.5',
    quietStart: '23:30',
    quietEnd: '07:30',
    agyHeartbeatTimeoutMinutes: '75',
    breakingFallbackDelayMinutes: '20',
    rawRetentionDays: '7',
    lowScoreRetentionDays: '14',
    highScoreThreshold: '7.0',
  });

  const [savingSettings, setSavingSettings] = useState(false);
  const [driveAuthed, setDriveAuthed] = useState(() => hasValidAccessToken());
  const [driveAuthBusy, setDriveAuthBusy] = useState(false);
  const [driveError, setDriveError] = useState('');

  // Confirmation Modal State before ANY Google Drive write
  const [preparingDate, setPreparingDate] = useState('');
  const [confirmSyncState, setConfirmSyncState] = useState(null);
  // { dateKey, folderPath, exportBundle, fileCount, totalBytes }
  const [uploadingDrive, setUploadingDrive] = useState(false);
  const [uploadProgress, setUploadProgress] = useState(null);

  const [downloadingDate, setDownloadingDate] = useState('');
  const [exportingFormat, setExportingFormat] = useState('');
  const [logFilter, setLogFilter] = useState('all');
  const [expandedLogId, setExpandedLogId] = useState('');
  const [feedback, setFeedback] = useState({ type: '', message: '' });

  useEffect(() => {
    if (!settings) return;
    setForm({
      timeZone: settings.timeZone || 'Asia/Shanghai',
      morningTime: settings.morningTime || '08:00',
      eveningTime: settings.eveningTime || '20:00',
      breakingThreshold: String(settings.breakingThreshold ?? 8.5),
      quietStart: settings.quietStart || '23:30',
      quietEnd: settings.quietEnd || '07:30',
      agyHeartbeatTimeoutMinutes: String(settings.agyHeartbeatTimeoutMinutes ?? 75),
      breakingFallbackDelayMinutes: String(settings.breakingFallbackDelayMinutes ?? 20),
      rawRetentionDays: String(settings.rawRetentionDays ?? 7),
      lowScoreRetentionDays: String(settings.lowScoreRetentionDays ?? 14),
      highScoreThreshold: String(settings.highScoreThreshold ?? 7.0),
    });
  }, [settings]);

  // Periodically keep driveAuthed badge synced with in-memory token expiry
  useEffect(() => {
    const id = window.setInterval(() => {
      setDriveAuthed(hasValidAccessToken());
    }, 15_000);
    return () => window.clearInterval(id);
  }, []);

  const agyHealth = overview?.agyHealth || overview?.agyWorkerHealth || {};
  const agyBadge = getAgyHealthBadge(agyHealth);
  const pendingClusterCount = Number(
    overview?.pendingClustersCount ??
      overview?.pendingClusters ??
      agyHealth?.pendingClusterCount ??
      0
  );

  // Merge cold_backups ledger with any unarchived pending dates
  const ledgerRows = useMemo(() => {
    const map = new Map();
    for (const row of backups) {
      if (!row?.dateKey) continue;
      map.set(row.dateKey, row);
    }
    for (const dateKey of pendingBackupDates) {
      if (!dateKey || map.has(dateKey)) continue;
      map.set(dateKey, {
        dateKey,
        status: 'pending',
        rawItemCount: null,
        curatedEventCount: null,
        totalSizeBytes: null,
        manifestSha256: '',
      });
    }
    return [...map.values()].sort((a, b) => String(b.dateKey).localeCompare(String(a.dateKey)));
  }, [backups, pendingBackupDates]);

  const filteredLogs = useMemo(() => {
    if (logFilter === 'all') return logs;
    return logs.filter((l) => l.status === logFilter);
  }, [logs, logFilter]);

  const googleClientConfigured = Boolean(resolveGoogleClientId());

  function parseNumericField(raw, { label, min, max, integer = false }) {
    const trimmed = String(raw ?? '').trim();
    if (!trimmed) {
      return { error: `请填写「${label}」（有效范围 ${min}–${max}）。` };
    }
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed) || parsed < min || parsed > max) {
      return { error: `「${label}」需为 ${min}–${max} 之间的有效数值。` };
    }
    if (integer && !Number.isInteger(parsed)) {
      return { error: `「${label}」需为 ${min}–${max} 之间的整数。` };
    }
    return { value: parsed };
  }

  async function handleSaveSettingsSubmit(e) {
    e.preventDefault();
    setFeedback({ type: '', message: '' });

    const checks = {
      agyHeartbeatTimeoutMinutes: parseNumericField(form.agyHeartbeatTimeoutMinutes, {
        label: '心跳超时告警 (分钟)',
        min: 15,
        max: 360,
        integer: true,
      }),
      breakingFallbackDelayMinutes: parseNumericField(form.breakingFallbackDelayMinutes, {
        label: '突发兜底接管延迟 (分钟)',
        min: 5,
        max: 120,
        integer: true,
      }),
      breakingThreshold: parseNumericField(form.breakingThreshold, {
        label: '突发即时推送阈值',
        min: 6.0,
        max: 10.0,
      }),
      rawRetentionDays: parseNumericField(form.rawRetentionDays, {
        label: '原始批次热存天数',
        min: 1,
        max: 90,
        integer: true,
      }),
      lowScoreRetentionDays: parseNumericField(form.lowScoreRetentionDays, {
        label: '低分事件热存天数',
        min: 3,
        max: 180,
        integer: true,
      }),
      highScoreThreshold: parseNumericField(form.highScoreThreshold, {
        label: '高分永久保留分数线',
        min: 5.0,
        max: 9.5,
      }),
    };

    const firstInvalid = Object.values(checks).find((item) => item.error);
    if (firstInvalid) {
      setFeedback({ type: 'error', message: firstInvalid.error });
      return;
    }

    setSavingSettings(true);
    try {
      await onSaveSettings?.({
        timeZone: form.timeZone,
        morningTime: form.morningTime,
        eveningTime: form.eveningTime,
        breakingThreshold: checks.breakingThreshold.value,
        quietStart: form.quietStart,
        quietEnd: form.quietEnd,
        agyHeartbeatTimeoutMinutes: checks.agyHeartbeatTimeoutMinutes.value,
        breakingFallbackDelayMinutes: checks.breakingFallbackDelayMinutes.value,
        rawRetentionDays: checks.rawRetentionDays.value,
        lowScoreRetentionDays: checks.lowScoreRetentionDays.value,
        highScoreThreshold: checks.highScoreThreshold.value,
      });
      setFeedback({ type: 'success', message: '推送调度、静默窗口、超时阈值与冷存留存策略已保存。' });
      onNotify?.('运维与调度设置已保存', 'success');
    } catch (err) {
      setFeedback({ type: 'error', message: err?.message || '保存系统设置失败' });
    } finally {
      setSavingSettings(false);
    }
  }

  async function handleAuthorizeDrive() {
    setDriveError('');
    setDriveAuthBusy(true);
    try {
      await getAccessToken({ interactive: true, prompt: driveAuthed ? '' : 'consent' });
      setDriveAuthed(hasValidAccessToken());
      onNotify?.('已完成 Google Drive 授权（会话令牌仅驻留内存）', 'success');
    } catch (err) {
      setDriveAuthed(hasValidAccessToken());
      setDriveError(err?.message || 'Google Drive 授权未完成，请重试。');
    } finally {
      setDriveAuthBusy(false);
    }
  }

  function handleRevokeDrive() {
    revokeAccessToken();
    setDriveAuthed(false);
    onNotify?.('已清除并撤销本次 Google Drive 内存授权会话', 'info');
  }

  async function handlePrepareDriveSync(dateKey) {
    setDriveError('');
    setFeedback({ type: '', message: '' });
    setPreparingDate(dateKey);
    try {
      const exportBundle = await api.exportBackupDate(dateKey);
      const files = Array.isArray(exportBundle?.files) ? exportBundle.files : [];
      if (files.length === 0) {
        throw new Error(`日期 ${dateKey} 暂无可归档的原始采集或情报数据。`);
      }
      const { folderPath } = parseArchivePathParts(dateKey);
      const totalBytes = files.reduce((acc, f) => acc + Number(f.sizeBytes || 0), 0);

      // Show explicit accessible Confirmation Modal BEFORE calling any Google Drive write API!
      setConfirmSyncState({
        dateKey,
        folderPath,
        exportBundle,
        fileCount: files.length,
        totalBytes,
      });
    } catch (err) {
      setDriveError(err?.message || `读取 ${dateKey} 冷存归档包失败`);
    } finally {
      setPreparingDate('');
    }
  }

  async function handleConfirmDriveUpload() {
    if (!confirmSyncState || uploadingDrive) return;
    setDriveError('');
    setUploadingDrive(true);
    setUploadProgress({ current: 0, total: confirmSyncState.fileCount, filename: '校验 Google Drive 授权…' });

    try {
      const result = await syncBundleToGoogleDrive({
        dateKey: confirmSyncState.dateKey,
        exportBundle: confirmSyncState.exportBundle,
        rootFolderIdHint: settings?.driveFolderId || '',
        onProgress: (p) => setUploadProgress(p),
      });

      setDriveAuthed(hasValidAccessToken());
      setConfirmSyncState(null);
      setUploadProgress(null);
      setFeedback({
        type: 'success',
        message: `日期 ${result.dateKey} 共 ${result.files.length} 个无损归档文件已上传至 Google Drive（${result.folderPath}）并完成 SHA-256 账本确认。`,
      });
      onNotify?.(`${result.dateKey} 已完成 Google Drive 100% 无损冷存`, 'success');
      await onRefreshBackups?.();
    } catch (err) {
      setDriveAuthed(hasValidAccessToken());
      setDriveError(err?.message || '上传至 Google Drive 失败，请确认授权状态后重试。');
    } finally {
      setUploadingDrive(false);
      setUploadProgress(null);
    }
  }

  async function handleDownloadLocal(dateKey) {
    setDriveError('');
    setDownloadingDate(dateKey);
    try {
      const exportBundle = await api.exportBackupDate(dateKey);
      const count = downloadLocalBackupFiles(exportBundle);
      setFeedback({
        type: 'success',
        message: `已开始下载 ${dateKey} 的 ${count} 个本地压缩归档及校验清单文件。`,
      });
    } catch (err) {
      setDriveError(err?.message || `下载 ${dateKey} 本地压缩清单失败`);
    } finally {
      setDownloadingDate('');
    }
  }

  async function handleFullExport(format) {
    setDriveError('');
    setExportingFormat(format);
    try {
      const filename = await api.downloadFullExport(format);
      onNotify?.(`已导出 ${filename}`, 'success');
    } catch (err) {
      setDriveError(err?.message || '导出全量数据失败');
    } finally {
      setExportingFormat('');
    }
  }

  return (
    <div className="space-y-6 animate-editorial-in">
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

      {/* Row 1: AGY Worker Status + Schedule/Quiet-Hours Settings */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        {/* AGY Worker Status Card */}
        <section
          aria-label="AGY 订阅端分析引擎状态"
          className="lg:col-span-5 editorial-sheet rounded-xl p-5 sm:p-6 flex flex-col justify-between space-y-5"
        >
          <div className="space-y-4">
            <div className="flex items-start justify-between gap-3">
              <div>
                <div className="flex items-center gap-2 text-xs font-medium text-[#64748B]">
                  <Activity className="h-4 w-4 text-[#0F172A]" aria-hidden="true" />
                  <span>AGY 订阅端分析引擎</span>
                </div>
                <h2 className="mt-1 font-editorial text-lg font-semibold text-[#0F172A]">
                  智能精炼运行监控
                </h2>
              </div>

              <span
                className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-semibold shrink-0 ${agyBadge.pillClass}`}
              >
                <span className={`h-2 w-2 rounded-full ${agyBadge.dotClass}`} aria-hidden="true" />
                <span>{agyBadge.label}</span>
              </span>
            </div>

            <p className="text-xs text-[#475569] leading-relaxed">{agyBadge.description}</p>

            <dl className="grid grid-cols-2 gap-3 pt-1">
              <div className="rounded-lg bg-[#F7F5F0] border border-[#E4E0D8] p-3">
                <dt className="text-[11px] text-[#64748B]">最近成功心跳</dt>
                <dd className="mt-1 font-mono-tabular text-xs font-medium text-[#0F172A]">
                  {formatBeijingDateTime(agyHealth.lastSuccessAt || agyHealth.lastHeartbeatAt)}
                </dd>
              </div>
              <div className="rounded-lg bg-[#F7F5F0] border border-[#E4E0D8] p-3">
                <dt className="text-[11px] text-[#64748B]">待精炼聚类队列</dt>
                <dd className="mt-1 font-mono-tabular text-base font-semibold text-[#0F172A]">
                  {pendingClusterCount} <span className="text-xs font-normal text-[#64748B]">组</span>
                </dd>
              </div>
            </dl>

            {(agyHealth.lastMessage || agyHealth.resetHint) && (
              <div className="rounded-lg border border-amber-200 bg-amber-50/80 px-3.5 py-2.5 text-xs text-amber-950 space-y-1">
                {agyHealth.lastMessage && <p>最新回报：{agyHealth.lastMessage}</p>}
                {agyHealth.resetHint && (
                  <p className="text-[11px] text-amber-800">预计恢复提示：{agyHealth.resetHint}</p>
                )}
              </div>
            )}
          </div>

          <div className="pt-4 border-t border-[#EAE6DF] space-y-3">
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label
                  htmlFor="input-heartbeat-timeout"
                  className="block text-[11px] font-medium text-[#475569] mb-1"
                >
                  心跳超时告警 (分钟)
                </label>
                <input
                  id="input-heartbeat-timeout"
                  type="number"
                  min="15"
                  max="360"
                  value={form.agyHeartbeatTimeoutMinutes}
                  onChange={(e) =>
                    setForm((f) => ({ ...f, agyHeartbeatTimeoutMinutes: e.target.value }))
                  }
                  className="w-full rounded-md border border-[#D4CFC4] bg-white px-2.5 py-1.5 text-xs font-mono-tabular text-[#0F172A]"
                />
              </div>
              <div>
                <label
                  htmlFor="input-breaking-fallback"
                  className="block text-[11px] font-medium text-[#475569] mb-1"
                >
                  突发兜底接管延迟 (分钟)
                </label>
                <input
                  id="input-breaking-fallback"
                  type="number"
                  min="5"
                  max="120"
                  value={form.breakingFallbackDelayMinutes}
                  onChange={(e) =>
                    setForm((f) => ({ ...f, breakingFallbackDelayMinutes: e.target.value }))
                  }
                  className="w-full rounded-md border border-[#D4CFC4] bg-white px-2.5 py-1.5 text-xs font-mono-tabular text-[#0F172A]"
                />
              </div>
            </div>
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] text-[#64748B]">
                静默时段（{form.quietStart}–{form.quietEnd}）内自动暂停超时催促告警
              </span>
              <button
                type="button"
                disabled={savingSettings}
                onClick={handleSaveSettingsSubmit}
                className="shrink-0 rounded-md border border-[#D4CFC4] bg-white px-2.5 py-1 text-[11px] font-medium text-[#0F172A] hover:bg-[#F7F5F0] disabled:opacity-55 cursor-pointer"
              >
                {savingSettings ? '保存中…' : '保存阈值'}
              </button>
            </div>
          </div>
        </section>

        {/* Push Schedule & Quiet Hours & Retention Editor */}
        <form
          onSubmit={handleSaveSettingsSubmit}
          aria-label="推送时刻与留存策略设置"
          className="lg:col-span-7 editorial-sheet rounded-xl p-5 sm:p-6 space-y-5"
        >
          <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-[#EAE6DF]">
            <div className="flex items-center gap-2">
              <Clock className="h-4 w-4 text-[#0F172A]" aria-hidden="true" />
              <h2 className="text-sm font-semibold text-[#0F172A]">
                飞书推送时刻、夜间静默与热库留存策略
              </h2>
            </div>

            <button
              id="btn-save-settings"
              type="submit"
              disabled={savingSettings}
              className="rounded-lg bg-[#0F172A] px-4 py-1.5 text-xs font-medium text-white hover:bg-[#1E293B] disabled:opacity-55 transition cursor-pointer"
            >
              {savingSettings ? '正在保存…' : '保存全部策略'}
            </button>
          </div>

          <div className="rounded-lg border border-[#E4E0D8] bg-[#F7F5F0] px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs">
            <div className="flex items-center gap-2 min-w-0">
              <span
                className={`h-2 w-2 rounded-full shrink-0 ${
                  secrets?.feishuConfigured ?? overview?.feishuConfigured
                    ? 'bg-emerald-600'
                    : 'bg-amber-600'
                }`}
                aria-hidden="true"
              />
              <span className="text-[#334155] truncate">
                当前飞书通道：
                <strong className="text-[#0F172A] ml-1">
                  {!(secrets?.feishuConfigured ?? overview?.feishuConfigured)
                    ? '尚未绑定（推荐官方应用 SDK）'
                    : (secrets?.feishuMode || overview?.feishuMode || 'sdk') === 'webhook'
                      ? '群自定义 Webhook（旧版兼容）'
                      : `飞书开放平台应用 SDK（${
                          secrets?.feishuDomain === 'lark' ? 'Lark 国际版' : '飞书中国版'
                        }${secrets?.feishuReceiveIdType ? ` · ${secrets.feishuReceiveIdType}` : ''}）`}
                </strong>
              </span>
            </div>
            {onOpenFeishuSetup && (
              <button
                type="button"
                onClick={onOpenFeishuSetup}
                className="shrink-0 text-[11px] font-medium text-[#0F172A] underline underline-offset-4 hover:text-indigo-800 cursor-pointer"
              >
                编辑飞书通道配置
              </button>
            )}
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            <div>
              <label className="block text-xs font-medium text-[#334155] mb-1">基准时区</label>
              <select
                value={form.timeZone}
                onChange={(e) => setForm((f) => ({ ...f, timeZone: e.target.value }))}
                className="w-full rounded-md border border-[#D4CFC4] bg-white px-2.5 py-1.5 text-xs text-[#0F172A]"
              >
                <option value="Asia/Shanghai">Asia/Shanghai (北京时间 UTC+8)</option>
                <option value="Asia/Tokyo">Asia/Tokyo (UTC+9)</option>
                <option value="America/New_York">America/New_York</option>
                <option value="UTC">UTC</option>
              </select>
            </div>
            <div>
              <label className="block text-xs font-medium text-[#334155] mb-1">晨报推送时间</label>
              <input
                type="time"
                value={form.morningTime}
                onChange={(e) => setForm((f) => ({ ...f, morningTime: e.target.value }))}
                className="w-full rounded-md border border-[#D4CFC4] bg-white px-2.5 py-1.5 text-xs font-mono-tabular text-[#0F172A]"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-[#334155] mb-1">晚报推送时间</label>
              <input
                type="time"
                value={form.eveningTime}
                onChange={(e) => setForm((f) => ({ ...f, eveningTime: e.target.value }))}
                className="w-full rounded-md border border-[#D4CFC4] bg-white px-2.5 py-1.5 text-xs font-mono-tabular text-[#0F172A]"
              />
            </div>

            <div>
              <label className="block text-xs font-medium text-[#334155] mb-1">
                突发即时推送阈值 (1–10)
              </label>
              <input
                type="number"
                min="6.0"
                max="10.0"
                step="0.1"
                value={form.breakingThreshold}
                onChange={(e) =>
                  setForm((f) => ({ ...f, breakingThreshold: e.target.value }))
                }
                className="w-full rounded-md border border-[#D4CFC4] bg-white px-2.5 py-1.5 text-xs font-mono-tabular text-[#0F172A]"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-[#334155] mb-1">
                夜间静默开始时间
              </label>
              <input
                type="time"
                value={form.quietStart}
                onChange={(e) => setForm((f) => ({ ...f, quietStart: e.target.value }))}
                className="w-full rounded-md border border-[#D4CFC4] bg-white px-2.5 py-1.5 text-xs font-mono-tabular text-[#0F172A]"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-[#334155] mb-1">
                夜间静默结束时间
              </label>
              <input
                type="time"
                value={form.quietEnd}
                onChange={(e) => setForm((f) => ({ ...f, quietEnd: e.target.value }))}
                className="w-full rounded-md border border-[#D4CFC4] bg-white px-2.5 py-1.5 text-xs font-mono-tabular text-[#0F172A]"
              />
            </div>
          </div>

          <div className="pt-4 border-t border-[#EAE6DF] space-y-3">
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
              <div>
                <label className="block text-xs font-medium text-[#334155] mb-1">
                  原始批次热存天数
                </label>
                <input
                  type="number"
                  min="1"
                  max="90"
                  value={form.rawRetentionDays}
                  onChange={(e) =>
                    setForm((f) => ({ ...f, rawRetentionDays: e.target.value }))
                  }
                  className="w-full rounded-md border border-[#D4CFC4] bg-white px-2.5 py-1.5 text-xs font-mono-tabular text-[#0F172A]"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-[#334155] mb-1">
                  低分事件热存天数
                </label>
                <input
                  type="number"
                  min="3"
                  max="180"
                  value={form.lowScoreRetentionDays}
                  onChange={(e) =>
                    setForm((f) => ({ ...f, lowScoreRetentionDays: e.target.value }))
                  }
                  className="w-full rounded-md border border-[#D4CFC4] bg-white px-2.5 py-1.5 text-xs font-mono-tabular text-[#0F172A]"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-[#334155] mb-1">
                  高分永久保留分数线
                </label>
                <input
                  type="number"
                  min="5.0"
                  max="9.5"
                  step="0.5"
                  value={form.highScoreThreshold}
                  onChange={(e) =>
                    setForm((f) => ({ ...f, highScoreThreshold: e.target.value }))
                  }
                  className="w-full rounded-md border border-[#D4CFC4] bg-white px-2.5 py-1.5 text-xs font-mono-tabular text-[#0F172A]"
                />
              </div>
            </div>

            <p className="text-[11px] text-[#475569] flex items-center gap-1.5">
              <ShieldCheck className="h-3.5 w-3.5 text-emerald-700 shrink-0" aria-hidden="true" />
              <span>
                安全锁已强制生效：任何未完成 Google Drive 冷存确认（含 SHA-256 校验）的历史记录绝不会被自动清理；高分、突发与收藏事件永久留存。
              </span>
            </p>
          </div>
        </form>
      </div>

      {/* Row 2: Google Drive 100% Lossless Cold Archive Ledger */}
      <section
        aria-label="Google Drive 100% 无损冷存账本"
        className="editorial-sheet rounded-xl overflow-hidden"
      >
        <div className="p-5 sm:px-6 border-b border-[#EAE6DF] flex flex-col lg:flex-row lg:items-center justify-between gap-4 bg-[#F4F1EA]/65">
          <div className="space-y-1">
            <div className="flex items-center gap-2">
              <HardDrive className="h-4 w-4 text-[#0F172A]" aria-hidden="true" />
              <h2 className="font-editorial text-lg font-semibold text-[#0F172A]">
                Google Drive 100% 无损冷存账本
              </h2>
            </div>
            <p className="text-xs text-[#475569] leading-relaxed">
              每日归档包含 100% 原始抓取条目（含过滤噪音）、精炼事件、早晚简报 JSON/Markdown 与 SHA-256 校验清单，归档目录：
              <code className="font-mono-tabular text-[#0F172A] ml-1">
                GlobalPulse-Archive/YYYY/MM/
              </code>
              {settings?.driveFolderUrl && (
                <a
                  href={settings.driveFolderUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="ml-2 inline-flex items-center gap-0.5 text-indigo-800 hover:underline font-medium"
                >
                  <span>打开云盘目录</span>
                  <ExternalLink className="h-3 w-3" aria-hidden="true" />
                </a>
              )}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            {/* Official GSI Material Button for Drive Authorization */}
            <button
              id="btn-authorize-google-drive"
              type="button"
              disabled={driveAuthBusy}
              onClick={handleAuthorizeDrive}
              className="gsi-material-button"
            >
              <svg
                version="1.1"
                xmlns="http://www.w3.org/2000/svg"
                viewBox="0 0 48 48"
                className="h-4 w-4 shrink-0"
                aria-hidden="true"
              >
                <path
                  fill="#EA4335"
                  d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"
                />
                <path
                  fill="#4285F4"
                  d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"
                />
                <path
                  fill="#FBBC05"
                  d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"
                />
                <path
                  fill="#34A853"
                  d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l7.98 6.19C6.51 42.62 14.62 48 24 48z"
                />
              </svg>
              <span>
                {driveAuthBusy
                  ? '正在授权…'
                  : driveAuthed
                    ? `Google Drive 已授权（约 ${getTokenRemainingMinutes()} 分钟）`
                    : 'Authorize Google Drive'}
              </span>
            </button>

            {driveAuthed && (
              <button
                type="button"
                onClick={handleRevokeDrive}
                className="rounded-md border border-[#D4CFC4] bg-white px-3 py-2 text-xs font-medium text-[#475569] hover:text-[#0F172A] hover:bg-[#F7F5F0] cursor-pointer"
              >
                撤销授权
              </button>
            )}

            <button
              type="button"
              disabled={exportingFormat === 'json'}
              onClick={() => handleFullExport('json')}
              className="inline-flex items-center gap-1.5 rounded-md border border-[#D4CFC4] bg-white px-3 py-2 text-xs font-medium text-[#0F172A] hover:bg-[#F7F5F0] disabled:opacity-55 cursor-pointer"
            >
              <FileDown className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{exportingFormat === 'json' ? '导出中…' : '全量 JSON'}</span>
            </button>

            <button
              type="button"
              disabled={exportingFormat === 'markdown'}
              onClick={() => handleFullExport('markdown')}
              className="inline-flex items-center gap-1.5 rounded-md border border-[#D4CFC4] bg-white px-3 py-2 text-xs font-medium text-[#0F172A] hover:bg-[#F7F5F0] disabled:opacity-55 cursor-pointer"
            >
              <FileDown className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{exportingFormat === 'markdown' ? '导出中…' : '全量 Markdown'}</span>
            </button>
          </div>
        </div>

        {!googleClientConfigured && (
          <div
            role="alert"
            className="mx-5 mt-4 rounded-lg border border-amber-200 bg-amber-50/90 px-4 py-2.5 text-xs text-amber-950 flex items-start gap-2"
          >
            <ShieldAlert className="h-4 w-4 mt-0.5 shrink-0 text-amber-700" aria-hidden="true" />
            <span>
              浏览器端直传 Google Drive 需在部署构建时提供公开 OAuth 客户端 ID（VITE_GOOGLE_CLIENT_ID）。您仍可随时使用下方「下载本地压缩清单」或通过无头脚本 <code>--backup</code> 归档。
            </span>
          </div>
        )}

        {driveError && (
          <div
            role="alert"
            className="mx-5 mt-4 rounded-lg border border-rose-200 bg-rose-50 px-4 py-3 text-xs text-rose-900 flex items-start gap-2.5"
          >
            <AlertCircle className="h-4 w-4 mt-0.5 shrink-0 text-rose-700" aria-hidden="true" />
            <span>{driveError}</span>
          </div>
        )}

        <div className="overflow-x-auto">
          {ledgerRows.length === 0 ? (
            <div className="py-12 px-6 text-center text-xs text-[#64748B]">
              暂无可归档的历史日期记录。完成首次全网采集后，每日原始与精炼归档条目将自动出现在此账本中。
            </div>
          ) : (
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-[#E4E0D8] bg-[#FAF8F4] text-[11px] font-semibold text-[#475569]">
                  <th className="py-3 pl-6 pr-3">归档日期</th>
                  <th className="py-3 px-3">原始抓取 (100%)</th>
                  <th className="py-3 px-3">精炼事件</th>
                  <th className="py-3 px-3">压缩包总计</th>
                  <th className="py-3 px-3">SHA-256 前缀</th>
                  <th className="py-3 px-3">冷存状态</th>
                  <th className="py-3 pl-3 pr-6 text-right">归档操作</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#EAE6DF] text-xs">
                {ledgerRows.map((row) => {
                  const isArchived = row.status === 'archived';
                  const isFailed = row.status === 'failed';
                  const shaPrefix = row.manifestSha256
                    ? String(row.manifestSha256).slice(0, 12)
                    : '—';

                  return (
                    <tr key={row.dateKey} className="hover:bg-[#FAF8F4]/70 transition-colors">
                      <td className="py-3.5 pl-6 pr-3 font-mono-tabular font-semibold text-[#0F172A]">
                        <div>{row.dateKey}</div>
                        {row.driveFolderUrl && (
                          <a
                            href={row.driveFolderUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="inline-flex items-center gap-0.5 text-[10.5px] font-normal text-indigo-800 hover:underline mt-0.5"
                          >
                            <span>查看 Drive 文件夹</span>
                            <ExternalLink className="h-2.5 w-2.5" aria-hidden="true" />
                          </a>
                        )}
                      </td>

                      <td className="py-3.5 px-3 font-mono-tabular text-[#334155]">
                        {row.rawItemCount != null ? `${row.rawItemCount} 条` : '待打包计算'}
                      </td>

                      <td className="py-3.5 px-3 font-mono-tabular text-[#334155]">
                        {row.curatedEventCount != null ? `${row.curatedEventCount} 条` : '—'}
                      </td>

                      <td className="py-3.5 px-3 font-mono-tabular text-[#334155]">
                        {row.totalSizeBytes != null ? formatKb(row.totalSizeBytes) : '—'}
                      </td>

                      <td className="py-3.5 px-3 font-mono-tabular text-[11px] text-[#64748B]">
                        {shaPrefix}
                      </td>

                      <td className="py-3.5 px-3 whitespace-nowrap">
                        <span
                          className={`inline-flex items-center rounded-full border px-2.5 py-0.5 text-[11px] font-medium ${
                            isArchived
                              ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
                              : isFailed
                                ? 'bg-rose-50 text-rose-800 border-rose-200'
                                : 'bg-amber-50 text-amber-900 border-amber-200'
                          }`}
                        >
                          {isArchived ? '已冷存验证' : isFailed ? '归档异常' : '待冷存'}
                        </span>
                      </td>

                      <td className="py-3.5 pl-3 pr-6 text-right whitespace-nowrap">
                        <div className="inline-flex items-center gap-2">
                          <button
                            type="button"
                            disabled={preparingDate === row.dateKey}
                            onClick={() => handlePrepareDriveSync(row.dateKey)}
                            className="inline-flex items-center gap-1.5 rounded-md bg-[#0F172A] px-3 py-1.5 text-[11px] font-medium text-white hover:bg-[#1E293B] disabled:opacity-55 transition cursor-pointer"
                          >
                            <CloudUpload className="h-3.5 w-3.5" aria-hidden="true" />
                            <span>
                              {preparingDate === row.dateKey
                                ? '打包中…'
                                : isArchived
                                  ? '重新同步至 Google Drive'
                                  : '一键同步至 Google Drive'}
                            </span>
                          </button>

                          <button
                            type="button"
                            disabled={downloadingDate === row.dateKey}
                            onClick={() => handleDownloadLocal(row.dateKey)}
                            className="inline-flex items-center gap-1 rounded-md border border-[#D4CFC4] bg-white px-2.5 py-1.5 text-[11px] font-medium text-[#334155] hover:bg-[#F7F5F0] disabled:opacity-55 transition cursor-pointer"
                          >
                            <Download className="h-3.5 w-3.5" aria-hidden="true" />
                            <span>
                              {downloadingDate === row.dateKey ? '准备中…' : '下载本地压缩清单'}
                            </span>
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>
      </section>

      {/* Row 3: Recent Run Logs Viewer */}
      <section aria-label="近期运行日志" className="editorial-sheet rounded-xl overflow-hidden">
        <div className="px-5 py-3.5 border-b border-[#EAE6DF] bg-[#F4F1EA]/65 flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-semibold text-[#0F172A]">
            近期采集、推送与冷存运行日志（{filteredLogs.length}）
          </h2>

          <div className="inline-flex rounded-md border border-[#D4CFC4] bg-white p-0.5 text-[11px]">
            {[
              { id: 'all', label: '全部' },
              { id: 'ok', label: '正常' },
              { id: 'warning', label: '告警' },
              { id: 'error', label: '异常' },
            ].map((opt) => (
              <button
                key={opt.id}
                type="button"
                onClick={() => setLogFilter(opt.id)}
                className={`rounded px-2.5 py-0.5 font-medium transition cursor-pointer ${
                  logFilter === opt.id
                    ? 'bg-[#0F172A] text-white'
                    : 'text-[#64748B] hover:text-[#0F172A]'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>

        {filteredLogs.length === 0 ? (
          <div className="py-10 text-center text-xs text-[#64748B]">暂无符合筛选条件的运行日志。</div>
        ) : (
          <ul className="divide-y divide-[#EAE6DF] max-h-[380px] overflow-y-auto">
            {filteredLogs.map((entry) => {
              const expanded = expandedLogId === entry.id;
              const statusClass =
                entry.status === 'error'
                  ? 'bg-rose-50 text-rose-800 border-rose-200'
                  : entry.status === 'warning'
                    ? 'bg-amber-50 text-amber-900 border-amber-200'
                    : 'bg-emerald-50 text-emerald-800 border-emerald-200';
              const statusLabel =
                entry.status === 'error' ? '异常' : entry.status === 'warning' ? '告警' : '正常';

              return (
                <li key={entry.id} className="px-5 py-3 text-xs hover:bg-[#FAF8F4]/70">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2.5 min-w-0">
                      <span
                        className={`inline-flex shrink-0 rounded-full border px-2 py-0.5 text-[10.5px] font-medium ${statusClass}`}
                      >
                        {statusLabel}
                      </span>
                      <span className="font-mono-tabular text-[11px] font-medium text-[#475569] shrink-0">
                        {entry.type || 'system'}
                      </span>
                      <span className="text-[#0F172A] truncate">{entry.message}</span>
                    </div>

                    <div className="flex items-center gap-3 shrink-0">
                      <span className="font-mono-tabular text-[11px] text-[#64748B]">
                        {formatBeijingDateTime(entry.createdAt)}
                      </span>
                      {entry.details && Object.keys(entry.details).length > 0 && (
                        <button
                          type="button"
                          onClick={() => setExpandedLogId(expanded ? '' : entry.id)}
                          className="text-[11px] text-[#475569] hover:text-[#0F172A] underline cursor-pointer"
                        >
                          {expanded ? '收起' : '详情'}
                        </button>
                      )}
                    </div>
                  </div>

                  {expanded && entry.details && (
                    <pre className="mt-2.5 rounded-md bg-[#F7F5F0] border border-[#E4E0D8] p-3 font-mono-tabular text-[11px] text-[#334155] overflow-x-auto">
                      {JSON.stringify(entry.details, null, 2)}
                    </pre>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </section>

      {/* Mandatory Accessible Confirmation Modal BEFORE writing files to Google Drive */}
      {confirmSyncState && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="drive-confirm-modal-title"
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4 backdrop-blur-[1px]"
        >
          <div className="editorial-sheet w-full max-w-lg rounded-xl overflow-hidden animate-editorial-in">
            <div className="px-5 py-4 border-b border-[#EAE6DF] bg-[#F4F1EA]/80 flex items-center justify-between">
              <div className="flex items-center gap-2">
                <CloudUpload className="h-4 w-4 text-[#0F172A]" aria-hidden="true" />
                <h3
                  id="drive-confirm-modal-title"
                  className="text-sm font-semibold text-[#0F172A]"
                >
                  上传无损冷存压缩包至 Google Drive
                </h3>
              </div>
              <button
                type="button"
                disabled={uploadingDrive}
                aria-label="关闭确认弹窗"
                onClick={() => setConfirmSyncState(null)}
                className="rounded p-1 text-[#64748B] hover:text-[#0F172A] disabled:opacity-40 cursor-pointer"
              >
                <X className="h-4 w-4" aria-hidden="true" />
              </button>
            </div>

            <div className="p-5 space-y-4 text-xs text-[#334155]">
              <dl className="rounded-lg bg-[#F7F5F0] border border-[#E4E0D8] p-3.5 space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <dt className="text-[#64748B]">执行操作</dt>
                  <dd className="font-semibold text-[#0F172A]">上传无损冷存压缩包至 Google Drive</dd>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <dt className="text-[#64748B]">目标文件夹</dt>
                  <dd className="font-mono-tabular font-semibold text-[#0F172A]">
                    {confirmSyncState.folderPath}
                  </dd>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <dt className="text-[#64748B]">待上传文件数量</dt>
                  <dd className="font-mono-tabular font-semibold text-[#0F172A]">
                    {confirmSyncState.fileCount} 个文件（共 {formatKb(confirmSyncState.totalBytes)}）
                  </dd>
                </div>
              </dl>

              <div className="space-y-1.5">
                <div className="text-[11px] font-medium text-[#64748B]">归档文件明细：</div>
                <ul className="rounded-lg border border-[#E4E0D8] divide-y divide-[#EAE6DF] max-h-44 overflow-y-auto bg-white">
                  {(confirmSyncState.exportBundle?.files || []).map((f) => (
                    <li
                      key={f.filename}
                      className="px-3 py-2 flex items-center justify-between gap-2"
                    >
                      <span className="font-mono-tabular text-[11px] text-[#0F172A] truncate">
                        {f.filename}
                      </span>
                      <span className="font-mono-tabular text-[10.5px] text-[#64748B] shrink-0">
                        {formatKb(f.sizeBytes)}
                      </span>
                    </li>
                  ))}
                </ul>
              </div>

              {uploadProgress && (
                <div className="rounded-lg border border-indigo-200 bg-indigo-50/70 px-3.5 py-2.5 text-indigo-950 space-y-1">
                  <div className="flex items-center justify-between text-[11px] font-medium">
                    <span>正在上传：{uploadProgress.filename}</span>
                    <span className="font-mono-tabular">
                      {uploadProgress.current} / {uploadProgress.total}
                    </span>
                  </div>
                  <div className="h-1.5 w-full rounded-full bg-indigo-200/80 overflow-hidden">
                    <div
                      className="h-full bg-indigo-800 transition-all"
                      style={{
                        width: `${Math.round(
                          ((uploadProgress.current || 0) / Math.max(1, uploadProgress.total || 1)) *
                            100
                        )}%`,
                      }}
                    />
                  </div>
                </div>
              )}

              <div className="flex justify-end gap-2.5 pt-3 border-t border-[#EAE6DF]">
                <button
                  id="btn-cancel-drive-upload"
                  type="button"
                  disabled={uploadingDrive}
                  onClick={() => setConfirmSyncState(null)}
                  className="rounded-lg border border-[#D4CFC4] bg-white px-4 py-2 text-xs font-medium text-[#334155] hover:bg-[#F7F5F0] disabled:opacity-50 cursor-pointer"
                >
                  取消
                </button>
                <button
                  id="btn-confirm-drive-upload"
                  type="button"
                  disabled={uploadingDrive}
                  onClick={handleConfirmDriveUpload}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-[#0F172A] px-4 py-2 text-xs font-medium text-white hover:bg-[#1E293B] disabled:opacity-55 cursor-pointer"
                >
                  <CloudUpload className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>{uploadingDrive ? '正在上传至 Google Drive…' : '确认上传至 Google Drive'}</span>
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
