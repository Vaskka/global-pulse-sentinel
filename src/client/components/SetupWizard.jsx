import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  Bot,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Copy,
  ExternalLink,
  KeyRound,
  MessageSquare,
  RefreshCw,
  Search,
  Send,
  Terminal,
  Webhook,
} from 'lucide-react';
import { api } from '../services/api.js';

const RECEIVE_ID_TYPES = [
  { id: 'chat_id', label: '群聊 ID (chat_id)', placeholder: 'oc_xxxxxxxxxxxxxxxx' },
  { id: 'open_id', label: '个人私聊 (open_id)', placeholder: 'ou_xxxxxxxxxxxxxxxx' },
  { id: 'email', label: '飞书邮箱 (email)', placeholder: 'name@company.com' },
  { id: 'user_id', label: '成员 ID (user_id)', placeholder: '企业内部 user_id' },
  { id: 'union_id', label: '联合 ID (union_id)', placeholder: 'on_xxxxxxxxxxxxxxxx' },
];

function inferReceiveTypeFromValue(val) {
  const trimmed = String(val || '').trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('oc_')) return 'chat_id';
  if (trimmed.startsWith('ou_')) return 'open_id';
  if (trimmed.startsWith('on_')) return 'union_id';
  if (trimmed.includes('@')) return 'email';
  return null;
}

function getReceiveTypeLabel(typeId) {
  return RECEIVE_ID_TYPES.find((t) => t.id === typeId)?.label || typeId || 'chat_id';
}

export default function SetupWizard({
  secrets,
  driveFolderId = '',
  isOpen,
  onToggleOpen,
  onSecretsUpdated,
  onNotify,
}) {
  const savedMode =
    secrets?.feishuMode ||
    (secrets?.feishuWebhookConfigured && !secrets?.feishuAppId ? 'webhook' : 'sdk');

  const feishuSdkConfigured = Boolean(
    secrets?.feishuAppId && secrets?.feishuAppSecretConfigured && secrets?.feishuReceiveId
  );
  const feishuWebhookConfigured = Boolean(
    secrets?.feishuWebhookConfigured ??
      secrets?.hasFeishuWebhook ??
      secrets?.feishuWebhookMasked ??
      secrets?.feishuWebhookUrlMasked
  );
  const feishuConfigured = Boolean(
    secrets?.feishuConfigured !== undefined
      ? secrets.feishuConfigured
      : savedMode === 'webhook'
        ? feishuWebhookConfigured
        : feishuSdkConfigured || feishuWebhookConfigured
  );

  // Delivery mode & SDK draft state
  const [feishuMode, setFeishuMode] = useState('sdk');
  const [feishuDomain, setFeishuDomain] = useState('feishu');
  const [feishuAppId, setFeishuAppId] = useState('');
  const [feishuAppSecret, setFeishuAppSecret] = useState('');
  const [feishuReceiveIdType, setFeishuReceiveIdType] = useState('chat_id');
  const [feishuReceiveId, setFeishuReceiveId] = useState('');

  // Bot group discovery state
  const [loadingChats, setLoadingChats] = useState(false);
  const [discoveredChats, setDiscoveredChats] = useState(null); // null = not queried yet, [] = empty
  const [chatsError, setChatsError] = useState('');

  // Legacy Webhook draft state
  const [webhookUrl, setWebhookUrl] = useState('');
  const [feishuSigningSecret, setFeishuSigningSecret] = useState('');

  // General form / action state
  const [savingFeishu, setSavingFeishu] = useState(false);
  const [testingFeishu, setTestingFeishu] = useState(false);
  const [rotatingTokens, setRotatingTokens] = useState(false);
  const [confirmRotateTarget, setConfirmRotateTarget] = useState(null);
  const [revealedTokens, setRevealedTokens] = useState(null);
  const [guideTab, setGuideTab] = useState('automation');
  const [copiedKey, setCopiedKey] = useState('');
  const [localError, setLocalError] = useState('');
  const [localSuccess, setLocalSuccess] = useState('');

  const hydratedFromSecretsRef = useRef(false);

  // Hydrate non-secret fields from server secrets once loaded (and whenever saved fields arrive)
  useEffect(() => {
    if (!secrets) return;
    const nextMode =
      secrets.feishuMode === 'webhook' || secrets.feishuMode === 'sdk'
        ? secrets.feishuMode
        : secrets.feishuWebhookConfigured && !secrets.feishuAppId
          ? 'webhook'
          : 'sdk';

    if (!hydratedFromSecretsRef.current) {
      setFeishuMode(nextMode);
      setFeishuDomain(secrets.feishuDomain === 'lark' ? 'lark' : 'feishu');
      setFeishuAppId(secrets.feishuAppId || '');
      setFeishuReceiveIdType(secrets.feishuReceiveIdType || 'chat_id');
      setFeishuReceiveId(secrets.feishuReceiveId || '');
      hydratedFromSecretsRef.current = true;
    } else {
      // Keep non-empty server defaults if user hasn't entered values
      if (!feishuAppId && secrets.feishuAppId) setFeishuAppId(secrets.feishuAppId);
      if (!feishuReceiveId && secrets.feishuReceiveId) setFeishuReceiveId(secrets.feishuReceiveId);
    }
  }, [secrets, feishuAppId, feishuReceiveId]);

  const originUrl = useMemo(() => {
    if (typeof window === 'undefined') return 'https://<你的服务域名>';
    return window.location.origin;
  }, []);

  const originHost = useMemo(() => {
    try {
      return new URL(originUrl).host || '<你的服务域名>';
    } catch {
      return '<你的服务域名>';
    }
  }, [originUrl]);

  const cronMasked =
    secrets?.cronSecretMasked ||
    secrets?.masked?.cronSecret ||
    (secrets?.cronSecretConfigured || secrets?.configured?.cronSecret ? '已配置（已脱敏）' : '未配置');
  const workerMasked =
    secrets?.workerSecretMasked ||
    secrets?.masked?.workerSecret ||
    (secrets?.workerSecretConfigured || secrets?.configured?.workerSecret
      ? '已配置（已脱敏）'
      : '未配置');
  const webhookMasked =
    secrets?.feishuWebhookMasked ||
    secrets?.feishuWebhookUrlMasked ||
    secrets?.masked?.feishuWebhookUrl ||
    (feishuWebhookConfigured ? '已配置（已脱敏）' : '尚未配置');
  const appSecretMasked =
    secrets?.feishuAppSecretMasked ||
    secrets?.masked?.feishuAppSecret ||
    (secrets?.feishuAppSecretConfigured ? '已加密保存（留空保持不变）' : '');

  const activeReceiveMeta =
    RECEIVE_ID_TYPES.find((t) => t.id === feishuReceiveIdType) || RECEIVE_ID_TYPES[0];

  const headerStatusSummary = useMemo(() => {
    if (!feishuConfigured) {
      return '推荐使用飞书开放平台官方应用（SDK）绑定，支持群聊与 1 对 1 私聊直达，7×24 突发与早晚简报自动推送';
    }
    if (savedMode === 'webhook') {
      return `旧版 Webhook 已就绪（${webhookMasked}）· 推荐随时切换至飞书官方应用 SDK 模式`;
    }
    const domainText = secrets?.feishuDomain === 'lark' ? 'Lark 国际版' : '飞书中国版';
    const targetPreview = secrets?.feishuReceiveId
      ? `${secrets.feishuReceiveIdType || 'chat_id'}: ${secrets.feishuReceiveId}`
      : '已设置目标';
    return `官方应用 SDK 已就绪（${domainText} · ${secrets?.feishuAppId || 'App'} → ${targetPreview}）· 可随时测试卡片或拉取群聊`;
  }, [feishuConfigured, savedMode, webhookMasked, secrets]);

  const curationPrompt = useMemo(() => {
    return `请执行一次全球情报哨兵的语料精炼任务（单次执行完毕即结束）：
1. 使用 curl 执行 GET 请求原子认领本批次待分析聚类：
   curl -fsS -H "Authorization: Bearer $GPS_WORKER_SECRET" "${originUrl}/api/worker/pending-batches"
   （返回含 batchId、shouldRunLlm、clusters、needsDigestOverview、targetDigestSlot、targetPeriodKey、recentEvents）
2. 若返回 shouldRunLlm === false，或 clusters 为空且 needsDigestOverview === false，请直接结束本次任务，不要进行任何模型分析，避免消耗订阅额度。
3. 严格按「100% 纯中文 + 飞书窄屏极致浓缩」标准，将本批次 clusters 整理为严格 JSON 结果，务必原样回传第1步返回的 batchId、targetDigestSlot、targetPeriodKey，并生成：
   - events：合并同一事件的多源聚类，每条包含 clusterIds、domain（tech_ai / geopolitics / macro_finance / science）、titleZh（严格 12–22 个汉字的极简纯中文标题，除 OpenAI / Fed / NASA 等必要专有名词外，禁止夹杂英文句子）、summaryZh（严格 1 句高度浓缩的中文，<= 45 字，一句话说清核心事实与关键影响，适配飞书窄屏一屏速览，禁止写长段）、importanceScore（1.0-10.0）、tags（最多 3 个简短中文标签）、isBreaking（>=8.5 且具有重大即时冲击）
   - discardedClusterIds：明确低价值或噪音聚类的 ID 列表（未入选 events 的同批次聚类也会自动标记丢弃，不会反复入队）
   - digestOverviewZh：仅当 needsDigestOverview === true 时，结合 recentEvents 严格输出 3 条分点浓缩脉络（每条以「• 」开头、严格 <= 32 字，换行分隔，一眼看懂全球大势），否则填 null
4. 使用 curl 将上述 JSON 以 POST 提交至 ${originUrl}/api/worker/submit-results（请求头 -H "Authorization: Bearer $GPS_WORKER_SECRET" -H "Content-Type: application/json"），确保严格幂等与整批消费不重复。
5. 如遇到订阅额度耗尽、限流或执行异常，立即使用 curl POST 至 ${originUrl}/api/worker/report-status（同样使用 -H "Authorization: Bearer $GPS_WORKER_SECRET" -H "Content-Type: application/json"），请求体发送 {"status":"quota_exhausted","batchId":"第1步返回的batchId","message":"AGY 订阅额度触顶"}，以便服务端立即释放该批次租约、发送飞书告警并切换至算法兜底模式。`;
  }, [originUrl]);

  const backupPrompt = useMemo(() => {
    const trimmedFolderId = String(driveFolderId || '').trim();
    const driveFolderHint = trimmedFolderId
      ? `（根目录 ID 为 ${trimmedFolderId}，若年份或月份子目录不存在则先创建）`
      : '（自动查找或创建根目录 GlobalPulse-Archive 及 YYYY/MM 子目录）';
    return `请执行一次全球情报哨兵的 Google Drive 100% 无损冷存备份任务（单次执行完毕即结束）：
1. 使用 curl 查询尚未完成冷存归档的历史日期列表：
   curl -fsS -H "Authorization: Bearer $GPS_WORKER_SECRET" "${originUrl}/api/worker/cold-backup/pending-dates"
   若返回日期列表为空，直接结束本次任务。
2. 逐个遍历第1步返回的待归档日期（记为当前日期 dateKey，格式 YYYY-MM-DD）：
   - 使用 curl 调用 GET "${originUrl}/api/worker/cold-backup/export?date=当前待归档日期"（携带 -H "Authorization: Bearer $GPS_WORKER_SECRET"）获取当日无损压缩归档包（含原始抓取 .jsonl.gz、精炼事件 .jsonl.gz、简报 JSON/MD 及 manifest 校验清单）
   - 在本地解码各文件 base64 内容并逐一校验 SHA-256 与返回摘要完全一致
   - 使用 gdrive CLI 将全部归档文件上传至 Google Drive 的 GlobalPulse-Archive/YYYY/MM/ 目录${driveFolderHint}
3. 每个日期的所有文件上传并校验成功后，使用 curl POST 至 ${originUrl}/api/worker/cold-backup/ack（携带 -H "Authorization: Bearer $GPS_WORKER_SECRET" -H "Content-Type: application/json"），回传该日期的 dateKey、driveFolderId、driveFolderUrl、files（每文件含 filename、driveFileId、sha256、sizeBytes、recordCount）及 manifestSha256，确认冷存落盘以解锁安全留存清理。`;
  }, [originUrl, driveFolderId]);

  const cliCommand = useMemo(() => {
    return `# 可先导出环境变量：export GPS_WORKER_SECRET="<你的 WORKER_SECRET>"
# 1. 执行一次 AGY 订阅端无头精炼（可加入系统定时任务或 crontab）
SERVICE_URL="${originUrl}" \\
WORKER_SECRET="$GPS_WORKER_SECRET" \\
node scripts/agy-headless-worker.mjs

# 2. 执行每日 Google Drive 100% 无损冷存归档
SERVICE_URL="${originUrl}" \\
WORKER_SECRET="$GPS_WORKER_SECRET" \\
node scripts/agy-headless-worker.mjs --backup`;
  }, [originUrl]);

  async function handleCopy(key, text) {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey((curr) => (curr === key ? '' : curr)), 2200);
    } catch {
      setLocalError('无法自动写入剪贴板，请手动选中复制。');
    }
  }

  function handleReceiveIdChange(nextVal) {
    setFeishuReceiveId(nextVal);
    const inferred = inferReceiveTypeFromValue(nextVal);
    if (inferred && inferred !== feishuReceiveIdType) {
      setFeishuReceiveIdType(inferred);
    }
  }

  async function handleDiscoverChats() {
    setChatsError('');
    setLocalError('');
    setLocalSuccess('');

    const trimmedAppId = feishuAppId.trim();
    const trimmedAppSecret = feishuAppSecret.trim();

    if (!trimmedAppId && !secrets?.feishuAppId) {
      setChatsError('请先填写飞书应用的 App ID（cli_...）。');
      return;
    }
    if (!trimmedAppSecret && !secrets?.feishuAppSecretConfigured) {
      setChatsError('首次拉取群聊前请填写 App Secret。');
      return;
    }

    setLoadingChats(true);
    try {
      const payload = { domain: feishuDomain };
      if (trimmedAppId) payload.appId = trimmedAppId;
      if (trimmedAppSecret) payload.appSecret = trimmedAppSecret;

      const res = await api.listFeishuChats(payload);
      if (res && res.ok === false) {
        setChatsError(
          res.error ||
            `拉取机器人群聊失败${res.code ? `（错误码 ${res.code}）` : ''}，请确认应用已开通 im:chat:readonly 权限并发布版本。`
        );
        setDiscoveredChats(null);
        return;
      }

      const chats = Array.isArray(res?.chats) ? res.chats : [];
      setDiscoveredChats(chats);
      if (chats.length > 0 && !feishuReceiveId.trim()) {
        setFeishuReceiveIdType('chat_id');
        setFeishuReceiveId(chats[0].chatId);
      }
    } catch (err) {
      setChatsError(
        err?.message || '拉取机器人群聊失败，请确认 App ID / App Secret 正确且已开通 im:chat:readonly 权限。'
      );
      setDiscoveredChats(null);
    } finally {
      setLoadingChats(false);
    }
  }

  async function handleSaveFeishu(e) {
    e.preventDefault();
    setLocalError('');
    setLocalSuccess('');

    if (feishuMode === 'sdk') {
      const trimmedAppId = feishuAppId.trim();
      const trimmedAppSecret = feishuAppSecret.trim();
      const trimmedReceiveId = feishuReceiveId.trim();

      if (!trimmedAppId) {
        setLocalError('请填写飞书开放平台应用的 App ID（通常以 cli_ 开头）。');
        return;
      }
      if (!trimmedAppSecret && !secrets?.feishuAppSecretConfigured) {
        setLocalError('请填写飞书应用的 App Secret。');
        return;
      }
      if (!trimmedReceiveId) {
        setLocalError('请选择机器人所在群聊，或手动填写接收目标 ID（chat_id / open_id / 飞书邮箱）。');
        return;
      }

      setSavingFeishu(true);
      try {
        const payload = {
          feishuMode: 'sdk',
          feishuDomain,
          feishuAppId: trimmedAppId,
          feishuReceiveIdType,
          feishuReceiveId: trimmedReceiveId,
        };
        if (trimmedAppSecret) {
          payload.feishuAppSecret = trimmedAppSecret;
        }
        await api.saveSecrets(payload);
        setFeishuAppSecret('');
        setLocalSuccess(
          '飞书官方应用 SDK 配置已安全加密保存，建议立即点击「发送测试卡片」验证消息可达性。'
        );
        onNotify?.('飞书官方应用 SDK 配置已保存', 'success');
        await onSecretsUpdated?.();
      } catch (err) {
        setLocalError(err?.message || '保存飞书应用配置失败');
      } finally {
        setSavingFeishu(false);
      }
      return;
    }

    // Legacy Webhook mode
    const trimmedUrl = webhookUrl.trim();
    const trimmedSecret = feishuSigningSecret.trim();

    if (!trimmedUrl && !trimmedSecret && !feishuWebhookConfigured) {
      setLocalError('请填写飞书自定义机器人 Webhook 地址。');
      return;
    }
    if (trimmedUrl && !/^https:\/\/open\.(feishu\.cn|larksuite\.com)\//i.test(trimmedUrl)) {
      setLocalError(
        '飞书 Webhook 地址应以 https://open.feishu.cn/ 或 https://open.larksuite.com/ 开头。'
      );
      return;
    }

    setSavingFeishu(true);
    try {
      const payload = { feishuMode: 'webhook' };
      if (trimmedUrl) payload.feishuWebhookUrl = trimmedUrl;
      if (trimmedSecret) {
        payload.feishuSigningSecret = trimmedSecret;
        payload.feishuSecret = trimmedSecret;
      }
      await api.saveSecrets(payload);
      setWebhookUrl('');
      setFeishuSigningSecret('');
      setLocalSuccess('飞书 Webhook 推送配置已保存，建议立即发送一张测试卡片验证连通性。');
      onNotify?.('飞书 Webhook 配置已保存', 'success');
      await onSecretsUpdated?.();
    } catch (err) {
      setLocalError(err?.message || '保存飞书 Webhook 配置失败');
    } finally {
      setSavingFeishu(false);
    }
  }

  async function handleTestFeishu() {
    setLocalError('');
    setLocalSuccess('');
    setTestingFeishu(true);

    try {
      let payload;
      if (feishuMode === 'sdk') {
        payload = {
          mode: 'sdk',
          feishuMode: 'sdk',
          domain: feishuDomain,
          feishuDomain,
          receiveIdType: feishuReceiveIdType,
          feishuReceiveIdType,
        };
        if (feishuAppId.trim()) {
          payload.appId = feishuAppId.trim();
          payload.feishuAppId = feishuAppId.trim();
        }
        if (feishuAppSecret.trim()) {
          payload.appSecret = feishuAppSecret.trim();
          payload.feishuAppSecret = feishuAppSecret.trim();
        }
        if (feishuReceiveId.trim()) {
          payload.receiveId = feishuReceiveId.trim();
          payload.feishuReceiveId = feishuReceiveId.trim();
        }
      } else {
        payload = { mode: 'webhook', feishuMode: 'webhook' };
        if (webhookUrl.trim()) {
          payload.webhookUrl = webhookUrl.trim();
          payload.feishuWebhookUrl = webhookUrl.trim();
        }
        if (feishuSigningSecret.trim()) {
          payload.secret = feishuSigningSecret.trim();
          payload.feishuSigningSecret = feishuSigningSecret.trim();
        }
      }

      const res = await api.testFeishu(payload);
      if (res && res.ok === false) {
        throw new Error(res.error || '发送飞书测试卡片失败');
      }

      const messageId = res?.messageId || res?.result?.messageId || '';
      const modeUsed = res?.mode || res?.result?.mode || feishuMode;
      const detailText = messageId
        ? `测试交互卡片已通过飞书官方应用 SDK 成功送达（消息 ID：${messageId}），请查收确认！`
        : modeUsed === 'sdk'
          ? '测试交互卡片已通过飞书官方应用 SDK 成功送达，请查收确认！'
          : '测试交互卡片已通过 Webhook 成功送达飞书群聊，请查收确认！';

      setLocalSuccess(detailText);
      onNotify?.('飞书测试卡片发送成功', 'success');
    } catch (err) {
      setLocalError(
        err?.message ||
          (feishuMode === 'sdk'
            ? '发送飞书测试卡片失败：请确认 App ID / App Secret 正确、应用已发布、已开通 im:message:send_as_bot 权限且机器人已加入目标群聊。'
            : '发送飞书测试卡片失败，请检查 Webhook 地址与加签密钥。')
      );
    } finally {
      setTestingFeishu(false);
    }
  }

  async function handleRotateTokens(target) {
    setLocalError('');
    setLocalSuccess('');
    setRotatingTokens(true);
    try {
      const body =
        target === 'both'
          ? { rotateCron: true, rotateWorker: true, target: 'both' }
          : target === 'cron'
            ? { rotateCron: true, rotateWorker: false, target: 'cron' }
            : { rotateCron: false, rotateWorker: true, target: 'worker' };
      const res = await api.rotateTokens(body);
      setRevealedTokens({
        cronSecret: res?.cronSecret || null,
        workerSecret: res?.workerSecret || null,
      });
      setConfirmRotateTarget(null);
      setLocalSuccess('新密钥已生成，仅此一次明文展示，请立即复制并更新至自动化调度配置中。');
      onNotify?.('调度密钥轮换完成', 'success');
      await onSecretsUpdated?.();
    } catch (err) {
      setLocalError(err?.message || '轮换密钥失败');
    } finally {
      setRotatingTokens(false);
    }
  }

  return (
    <section
      aria-label="部署与飞书自动化接入向导"
      className="editorial-sheet rounded-xl overflow-hidden mb-6"
    >
      <div className="flex flex-wrap items-center justify-between gap-3 px-5 py-3.5 bg-[#F4F1EA]/80 border-b border-[#E4E0D8]">
        <div className="flex items-center gap-3 min-w-0">
          <span
            className={`inline-flex h-2.5 w-2.5 shrink-0 rounded-full ${
              feishuConfigured ? 'bg-emerald-600' : 'bg-amber-600'
            }`}
            aria-hidden="true"
          />
          <div className="min-w-0">
            <p className="text-sm font-semibold text-[#0F172A] truncate">
              {feishuConfigured
                ? '飞书推送与 AGY 分析端接入配置'
                : '初始化向导：尚未绑定飞书推送应用'}
            </p>
            <p className="text-xs text-[#64748B] truncate">{headerStatusSummary}</p>
          </div>
        </div>

        <button
          id="btn-toggle-setup-wizard"
          type="button"
          onClick={onToggleOpen}
          className="inline-flex items-center gap-1.5 rounded-md border border-[#D4CFC4] bg-white px-3 py-1.5 text-xs font-medium text-[#0F172A] hover:bg-[#F7F5F0] transition cursor-pointer shrink-0"
        >
          <span>{isOpen ? '收起配置面板' : '展开接入向导'}</span>
          {isOpen ? (
            <ChevronUp className="h-3.5 w-3.5" aria-hidden="true" />
          ) : (
            <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
          )}
        </button>
      </div>

      {isOpen && (
        <div className="p-5 sm:p-6 space-y-6 animate-editorial-in">
          {localError && (
            <div
              role="alert"
              className="rounded-lg border border-rose-200 bg-rose-50 px-4 py-3 text-xs text-rose-900 flex items-start gap-2.5 leading-relaxed"
            >
              <AlertCircle className="h-4 w-4 mt-0.5 shrink-0 text-rose-700" aria-hidden="true" />
              <span>{localError}</span>
            </div>
          )}

          {localSuccess && (
            <div
              role="status"
              className="rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-3 text-xs text-emerald-900 flex items-start gap-2.5 leading-relaxed"
            >
              <CheckCircle2 className="h-4 w-4 mt-0.5 shrink-0 text-emerald-700" aria-hidden="true" />
              <span>{localSuccess}</span>
            </div>
          )}

          <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
            {/* Step 1: Feishu Push Delivery Configuration (Official SDK Primary + Legacy Webhook) */}
            <form onSubmit={handleSaveFeishu} className="lg:col-span-6 space-y-4">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  {feishuMode === 'sdk' ? (
                    <Bot className="h-4 w-4 text-[#0F172A]" aria-hidden="true" />
                  ) : (
                    <Webhook className="h-4 w-4 text-[#0F172A]" aria-hidden="true" />
                  )}
                  <h3 className="text-sm font-semibold text-[#0F172A]">
                    1. 飞书推送通道配置
                  </h3>
                </div>

                {feishuMode === 'sdk' && (
                  <a
                    href={
                      feishuDomain === 'lark'
                        ? 'https://open.larksuite.com/app'
                        : 'https://open.feishu.cn/app'
                    }
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 text-[11px] font-medium text-indigo-800 hover:text-indigo-950 underline underline-offset-2"
                  >
                    <span>打开飞书开放平台</span>
                    <ExternalLink className="h-3 w-3" aria-hidden="true" />
                  </a>
                )}
              </div>

              <p className="text-[11.5px] text-[#475569] leading-relaxed">
                飞书端默认仅推送 AGY 浓缩纯中文简报（每期精选 6–8 条一屏速览）及 ≥ 9.0 特大突发兜底速报，不刷屏英文原稿；全量多源动态与原始出处均完整保留在本控制台。
              </p>

              {/* Delivery Mode Toggle */}
              <div
                role="tablist"
                aria-label="飞书推送接入模式切换"
                className="grid grid-cols-1 sm:grid-cols-2 gap-1.5 rounded-lg border border-[#D4CFC4] bg-[#F0EDE6] p-1 text-xs"
              >
                <button
                  id="tab-feishu-mode-sdk"
                  role="tab"
                  type="button"
                  aria-selected={feishuMode === 'sdk'}
                  onClick={() => {
                    setFeishuMode('sdk');
                    setLocalError('');
                  }}
                  className={`rounded-md px-3 py-2 text-center font-medium transition cursor-pointer ${
                    feishuMode === 'sdk'
                      ? 'bg-white text-[#0F172A] shadow-xs'
                      : 'text-[#475569] hover:text-[#0F172A]'
                  }`}
                >
                  飞书开放平台应用（官方 SDK · 推荐）
                </button>
                <button
                  id="tab-feishu-mode-webhook"
                  role="tab"
                  type="button"
                  aria-selected={feishuMode === 'webhook'}
                  onClick={() => {
                    setFeishuMode('webhook');
                    setLocalError('');
                  }}
                  className={`rounded-md px-3 py-2 text-center font-medium transition cursor-pointer ${
                    feishuMode === 'webhook'
                      ? 'bg-white text-[#0F172A] shadow-xs'
                      : 'text-[#475569] hover:text-[#0F172A]'
                  }`}
                >
                  群自定义 Webhook（旧版兼容）
                </button>
              </div>

              {feishuMode === 'sdk' ? (
                <div className="space-y-3.5">
                  {/* Compact 3-Step Open Platform Guide */}
                  <div className="rounded-lg border border-[#E4E0D8] bg-[#F7F5F0] px-3.5 py-3 text-[11.5px] text-[#334155] space-y-1 leading-relaxed">
                    <div className="font-semibold text-[#0F172A]">
                      open.feishu.cn/app 快速配置 3 步指南
                    </div>
                    <p>
                      <span className="font-mono-tabular font-semibold text-[#0F172A]">①</span>{' '}
                      创建企业自建应用并开启「机器人」能力，在「凭证与基础信息」复制 App ID 与 App Secret；
                    </p>
                    <p>
                      <span className="font-mono-tabular font-semibold text-[#0F172A]">②</span>{' '}
                      在「权限管理」开通{' '}
                      <code className="font-mono-tabular bg-white px-1 py-0.5 rounded border border-[#E4E0D8] text-[#0F172A]">
                        im:message:send_as_bot
                      </code>
                      （发送消息）与{' '}
                      <code className="font-mono-tabular bg-white px-1 py-0.5 rounded border border-[#E4E0D8] text-[#0F172A]">
                        im:chat:readonly
                      </code>
                      （可选，一键拉取群列表）并发布版本；
                    </p>
                    <p>
                      <span className="font-mono-tabular font-semibold text-[#0F172A]">③</span>{' '}
                      将机器人拉入目标群聊后点击下方一键拉取，或直接填写飞书邮箱 / open_id 实现 1 对 1 私聊直达。
                    </p>
                  </div>

                  {/* Platform + App ID */}
                  <div className="grid grid-cols-1 sm:grid-cols-12 gap-3">
                    <div className="sm:col-span-5">
                      <label
                        htmlFor="select-feishu-domain"
                        className="block text-xs font-medium text-[#334155] mb-1"
                      >
                        服务区域版本
                      </label>
                      <select
                        id="select-feishu-domain"
                        value={feishuDomain}
                        onChange={(e) => setFeishuDomain(e.target.value)}
                        className="w-full rounded-md border border-[#D4CFC4] bg-white px-2.5 py-2 text-xs text-[#0F172A] focus:border-[#0F172A] focus:outline-none"
                      >
                        <option value="feishu">飞书中国版 (feishu)</option>
                        <option value="lark">Lark 国际版 (lark)</option>
                      </select>
                    </div>

                    <div className="sm:col-span-7">
                      <label
                        htmlFor="input-feishu-app-id"
                        className="block text-xs font-medium text-[#334155] mb-1"
                      >
                        应用 App ID
                      </label>
                      <input
                        id="input-feishu-app-id"
                        type="text"
                        value={feishuAppId}
                        onChange={(e) => setFeishuAppId(e.target.value)}
                        placeholder="cli_a1b2c3d4e5f6..."
                        className="w-full rounded-md border border-[#D4CFC4] bg-white px-3 py-2 text-xs font-mono-tabular text-[#0F172A] placeholder:text-[#94A3B8] focus:border-[#0F172A] focus:outline-none"
                      />
                    </div>
                  </div>

                  {/* App Secret */}
                  <div>
                    <div className="flex items-center justify-between mb-1">
                      <label
                        htmlFor="input-feishu-app-secret"
                        className="text-xs font-medium text-[#334155]"
                      >
                        应用 App Secret
                      </label>
                      {secrets?.feishuAppSecretConfigured && (
                        <span className="inline-flex items-center gap-1 rounded bg-emerald-50 border border-emerald-200 px-1.5 py-0.5 text-[10.5px] font-medium text-emerald-800">
                          <Check className="h-3 w-3" aria-hidden="true" />
                          <span>已保存（{appSecretMasked || '已脱敏'}）</span>
                        </span>
                      )}
                    </div>
                    <input
                      id="input-feishu-app-secret"
                      type="password"
                      value={feishuAppSecret}
                      onChange={(e) => setFeishuAppSecret(e.target.value)}
                      placeholder={
                        secrets?.feishuAppSecretConfigured
                          ? `已安全保存（${appSecretMasked}），留空则保持不变`
                          : '粘贴飞书应用的 App Secret'
                      }
                      className="w-full rounded-md border border-[#D4CFC4] bg-white px-3 py-2 text-xs text-[#0F172A] placeholder:text-[#94A3B8] focus:border-[#0F172A] focus:outline-none"
                    />
                  </div>

                  {/* 1-Click Bot Chat Discovery */}
                  <div className="rounded-lg border border-[#E4E0D8] bg-[#FAF8F4] p-3.5 space-y-2.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5 text-xs font-medium text-[#0F172A]">
                        <MessageSquare className="h-3.5 w-3.5 text-[#475569]" aria-hidden="true" />
                        <span>快速选择目标群聊</span>
                      </div>
                      <button
                        id="btn-discover-feishu-chats"
                        type="button"
                        disabled={loadingChats}
                        onClick={handleDiscoverChats}
                        className="inline-flex items-center gap-1.5 rounded-md border border-[#D4CFC4] bg-white px-3 py-1.5 text-xs font-medium text-[#0F172A] hover:bg-[#F0EDE6] disabled:opacity-55 transition cursor-pointer"
                      >
                        <Search
                          className={`h-3.5 w-3.5 ${loadingChats ? 'animate-pulse' : ''}`}
                          aria-hidden="true"
                        />
                        <span>{loadingChats ? '正在拉取群聊…' : '一键获取机器人所在群聊'}</span>
                      </button>
                    </div>

                    {chatsError && (
                      <div
                        role="alert"
                        className="rounded-md border border-rose-200 bg-rose-50 px-3 py-2 text-[11.5px] text-rose-900 leading-relaxed"
                      >
                        {chatsError}
                      </div>
                    )}

                    {Array.isArray(discoveredChats) && discoveredChats.length === 0 && !chatsError && (
                      <p className="text-[11.5px] text-[#475569] leading-relaxed">
                        该机器人暂未加入任何飞书群聊。请先在飞书群设置中添加此机器人，或直接在下方选择「飞书邮箱 (email)」/「个人私聊 (open_id)」进行 1 对 1 私聊接收。
                      </p>
                    )}

                    {Array.isArray(discoveredChats) && discoveredChats.length > 0 && (
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 max-h-44 overflow-y-auto pt-0.5">
                        {discoveredChats.map((chat) => {
                          const selected =
                            feishuReceiveIdType === 'chat_id' && feishuReceiveId === chat.chatId;
                          return (
                            <button
                              key={chat.chatId}
                              type="button"
                              onClick={() => {
                                setFeishuReceiveIdType('chat_id');
                                setFeishuReceiveId(chat.chatId);
                              }}
                              className={`text-left rounded-lg border px-3 py-2 transition cursor-pointer ${
                                selected
                                  ? 'border-[#0F172A] bg-white ring-1 ring-[#0F172A]'
                                  : 'border-[#E4E0D8] bg-white hover:border-[#94A3B8]'
                              }`}
                            >
                              <div className="flex items-center justify-between gap-1.5">
                                <span className="text-xs font-semibold text-[#0F172A] truncate">
                                  {chat.name || '未命名群聊'}
                                </span>
                                {selected && (
                                  <Check className="h-3.5 w-3.5 shrink-0 text-emerald-700" />
                                )}
                              </div>
                              <div className="mt-0.5 font-mono-tabular text-[10.5px] text-[#64748B] truncate">
                                {chat.chatId}
                              </div>
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </div>

                  {/* Manual Target Type & Receive ID */}
                  <div className="grid grid-cols-1 sm:grid-cols-12 gap-3">
                    <div className="sm:col-span-5">
                      <label
                        htmlFor="select-feishu-receive-type"
                        className="block text-xs font-medium text-[#334155] mb-1"
                      >
                        推送接收目标类型
                      </label>
                      <select
                        id="select-feishu-receive-type"
                        value={feishuReceiveIdType}
                        onChange={(e) => setFeishuReceiveIdType(e.target.value)}
                        className="w-full rounded-md border border-[#D4CFC4] bg-white px-2.5 py-2 text-xs text-[#0F172A] focus:border-[#0F172A] focus:outline-none"
                      >
                        {RECEIVE_ID_TYPES.map((t) => (
                          <option key={t.id} value={t.id}>
                            {t.label}
                          </option>
                        ))}
                      </select>
                    </div>

                    <div className="sm:col-span-7">
                      <label
                        htmlFor="input-feishu-receive-id"
                        className="block text-xs font-medium text-[#334155] mb-1"
                      >
                        接收目标 ID（{getReceiveTypeLabel(feishuReceiveIdType)}）
                      </label>
                      <input
                        id="input-feishu-receive-id"
                        type="text"
                        value={feishuReceiveId}
                        onChange={(e) => handleReceiveIdChange(e.target.value)}
                        placeholder={activeReceiveMeta.placeholder}
                        className="w-full rounded-md border border-[#D4CFC4] bg-white px-3 py-2 text-xs font-mono-tabular text-[#0F172A] placeholder:text-[#94A3B8] focus:border-[#0F172A] focus:outline-none"
                      />
                    </div>
                  </div>
                </div>
              ) : (
                /* Legacy Webhook Mode */
                <div className="space-y-3">
                  <div className="rounded-lg border border-amber-200/80 bg-amber-50/70 px-3.5 py-2.5 text-[11.5px] text-amber-950 leading-relaxed">
                    仅用于仍保留旧版自定义群 Webhook 的场景。如您的飞书群已无法添加自定义 Webhook，请切换回左侧「飞书开放平台应用（官方 SDK · 推荐）」。
                  </div>

                  <div>
                    <label
                      htmlFor="input-feishu-webhook"
                      className="block text-xs font-medium text-[#334155] mb-1"
                    >
                      飞书自定义机器人 Webhook URL
                    </label>
                    <input
                      id="input-feishu-webhook"
                      type="url"
                      value={webhookUrl}
                      onChange={(e) => setWebhookUrl(e.target.value)}
                      placeholder={
                        feishuWebhookConfigured
                          ? `当前已保存：${webhookMasked}（留空则保持不变）`
                          : 'https://open.feishu.cn/open-apis/bot/v2/hook/...'
                      }
                      className="w-full rounded-md border border-[#D4CFC4] bg-white px-3 py-2 text-xs text-[#0F172A] placeholder:text-[#94A3B8] focus:border-[#0F172A] focus:outline-none"
                    />
                  </div>

                  <div>
                    <label
                      htmlFor="input-feishu-secret"
                      className="block text-xs font-medium text-[#334155] mb-1"
                    >
                      签名校验密钥（可选）
                    </label>
                    <input
                      id="input-feishu-secret"
                      type="password"
                      value={feishuSigningSecret}
                      onChange={(e) => setFeishuSigningSecret(e.target.value)}
                      placeholder={
                        secrets?.feishuSigningSecretConfigured || secrets?.feishuSecretConfigured
                          ? '已配置加签密钥（留空保持不变）'
                          : '粘贴飞书机器人加签 Secret'
                      }
                      className="w-full rounded-md border border-[#D4CFC4] bg-white px-3 py-2 text-xs text-[#0F172A] placeholder:text-[#94A3B8] focus:border-[#0F172A] focus:outline-none"
                    />
                  </div>
                </div>
              )}

              <div className="flex flex-wrap items-center gap-2.5 pt-1">
                <button
                  id="btn-save-feishu"
                  type="submit"
                  disabled={savingFeishu}
                  className="inline-flex items-center gap-1.5 rounded-md bg-[#0F172A] px-4 py-2 text-xs font-medium text-white hover:bg-[#1E293B] disabled:opacity-55 transition cursor-pointer"
                >
                  <span>{savingFeishu ? '正在保存…' : '保存飞书配置'}</span>
                </button>

                <button
                  id="btn-test-feishu"
                  type="button"
                  disabled={testingFeishu}
                  onClick={handleTestFeishu}
                  className="inline-flex items-center gap-1.5 rounded-md border border-[#D4CFC4] bg-white px-4 py-2 text-xs font-medium text-[#0F172A] hover:bg-[#F7F5F0] disabled:opacity-55 transition cursor-pointer"
                >
                  <Send className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>{testingFeishu ? '正在发送…' : '发送测试卡片'}</span>
                </button>
              </div>
            </form>

            {/* Step 2 & Step 3: AGY Automation Guide + Cron/Worker Tokens */}
            <div className="lg:col-span-6 flex flex-col justify-between space-y-5 lg:border-l lg:border-[#EAE6DF] lg:pl-6">
              <div className="space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <Terminal className="h-4 w-4 text-[#0F172A]" aria-hidden="true" />
                    <h3 className="text-sm font-semibold text-[#0F172A]">
                      2. 接入 AGY 订阅智能精炼端
                    </h3>
                  </div>

                  <div className="inline-flex rounded-md border border-[#D4CFC4] bg-[#F4F1EA] p-0.5 text-xs">
                    <button
                      type="button"
                      onClick={() => setGuideTab('automation')}
                      className={`rounded px-2.5 py-1 font-medium transition cursor-pointer ${
                        guideTab === 'automation'
                          ? 'bg-white text-[#0F172A] shadow-xs'
                          : 'text-[#64748B] hover:text-[#0F172A]'
                      }`}
                    >
                      Web /automation 提示词
                    </button>
                    <button
                      type="button"
                      onClick={() => setGuideTab('cli')}
                      className={`rounded px-2.5 py-1 font-medium transition cursor-pointer ${
                        guideTab === 'cli'
                          ? 'bg-white text-[#0F172A] shadow-xs'
                          : 'text-[#64748B] hover:text-[#0F172A]'
                      }`}
                    >
                      agy CLI 无头命令
                    </button>
                  </div>
                </div>

                {guideTab === 'automation' ? (
                  <div className="space-y-3">
                    <p className="text-xs text-[#475569] leading-relaxed">
                      在 Antigravity 网页端 <code className="font-mono-tabular text-[#0F172A]">/automation</code> 中分别创建以下两条单次执行工作流（执行频率由 Automations 界面控制，提示词本身不含频率前缀与明文密钥；运行时动态字段如 batchId、待归档日期无需手动修改）。
                    </p>

                    {/* Prerequisite: Global Network Secret Setup Card */}
                    <div className="rounded-lg border border-indigo-200/80 bg-indigo-50/45 p-3.5 space-y-2.5">
                      <div className="space-y-0.5">
                        <div className="text-xs font-semibold text-[#0F172A]">
                          前置 1 步：在 Antigravity 添加全局 Network Secret（放行域名 + 安全注入密钥）
                        </div>
                        <p className="text-[11px] text-[#475569] leading-relaxed">
                          路径：<code className="font-mono-tabular text-[#0F172A]">Settings → Environments → Network secrets → + Add secret</code>（选 Global 全局；同时确认{' '}
                          <code className="font-mono-tabular text-[#0F172A]">Settings → Permissions → Remote</code> 为{' '}
                          <code className="font-mono-tabular text-[#0F172A]">Turbo</code>）
                        </p>
                      </div>

                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                        <div className="flex items-center justify-between gap-2 rounded-md border border-[#E4E0D8] bg-white px-2.5 py-1.5">
                          <div className="min-w-0">
                            <div className="text-[10px] font-medium text-[#64748B]">Allowed hosts</div>
                            <code className="block font-mono-tabular text-[11px] font-medium text-[#0F172A] truncate">
                              {originHost}
                            </code>
                          </div>
                          <button
                            id="btn-copy-allowed-host"
                            type="button"
                            onClick={() => handleCopy('allowed_host', originHost)}
                            className="shrink-0 inline-flex items-center gap-1 rounded border border-[#D4CFC4] bg-[#F7F5F0] px-2 py-1 text-[10.5px] font-medium text-[#0F172A] hover:bg-[#EFECE4] transition cursor-pointer"
                          >
                            {copiedKey === 'allowed_host' ? (
                              <>
                                <Check className="h-3 w-3 text-emerald-700" aria-hidden="true" />
                                <span>已复制</span>
                              </>
                            ) : (
                              <>
                                <Copy className="h-3 w-3" aria-hidden="true" />
                                <span>复制</span>
                              </>
                            )}
                          </button>
                        </div>

                        <div className="flex items-center justify-between gap-2 rounded-md border border-[#E4E0D8] bg-white px-2.5 py-1.5">
                          <div className="min-w-0">
                            <div className="text-[10px] font-medium text-[#64748B]">Env var</div>
                            <code className="block font-mono-tabular text-[11px] font-medium text-[#0F172A] truncate">
                              GPS_WORKER_SECRET
                            </code>
                          </div>
                          <button
                            id="btn-copy-env-var"
                            type="button"
                            onClick={() => handleCopy('env_var', 'GPS_WORKER_SECRET')}
                            className="shrink-0 inline-flex items-center gap-1 rounded border border-[#D4CFC4] bg-[#F7F5F0] px-2 py-1 text-[10.5px] font-medium text-[#0F172A] hover:bg-[#EFECE4] transition cursor-pointer"
                          >
                            {copiedKey === 'env_var' ? (
                              <>
                                <Check className="h-3 w-3 text-emerald-700" aria-hidden="true" />
                                <span>已复制</span>
                              </>
                            ) : (
                              <>
                                <Copy className="h-3 w-3" aria-hidden="true" />
                                <span>复制</span>
                              </>
                            )}
                          </button>
                        </div>
                      </div>

                      <p className="text-[11px] text-[#475569] leading-relaxed">
                        <strong className="text-[#0F172A]">Secret value</strong>：填入下方「3. 定时调度与 AGY 分析端通信密钥」轮换/生成的{' '}
                        <code className="font-mono-tabular text-[#0F172A]">WORKER_SECRET</code>（安全由运行环境自动注入，不在 Prompt 中明文暴露）。
                      </p>
                    </div>

                    {/* Task A: Hourly Intelligence Curation Prompt */}
                    <div className="rounded-lg border border-[#E4E0D8] bg-[#F7F5F0] overflow-hidden">
                      <div className="px-3.5 py-2.5 border-b border-[#E4E0D8] bg-[#F0EDE6]/80 flex flex-wrap items-center justify-between gap-2">
                        <div className="space-y-0.5 min-w-0">
                          <div className="text-xs font-semibold text-[#0F172A]">
                            任务 A：每小时情报精炼 Prompt
                          </div>
                          <div className="text-[11px] text-[#475569]">
                            Automations 调度选 <code className="font-mono-tabular text-[#0F172A]">Hourly</code> · 模型选{' '}
                            <code className="font-mono-tabular text-[#0F172A]">Flash</code> /{' '}
                            <code className="font-mono-tabular text-[#0F172A]">Flash Lite</code>
                          </div>
                        </div>
                        <button
                          id="btn-copy-prompt-curation"
                          type="button"
                          onClick={() => handleCopy('prompt_curation', curationPrompt)}
                          className="shrink-0 inline-flex items-center gap-1 rounded-md border border-[#D4CFC4] bg-white px-2.5 py-1 text-[11px] font-medium text-[#0F172A] hover:bg-[#F4F1EA] transition cursor-pointer"
                        >
                          {copiedKey === 'prompt_curation' ? (
                            <>
                              <Check className="h-3.5 w-3.5 text-emerald-700" aria-hidden="true" />
                              <span>已复制</span>
                            </>
                          ) : (
                            <>
                              <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                              <span>复制任务 A</span>
                            </>
                          )}
                        </button>
                      </div>
                      <div className="px-3.5 py-2 bg-amber-50/60 border-b border-[#E4E0D8] text-[11px] text-amber-950">
                        提示：采用每小时调度时，建议前往「AGY 运维与冷存」将 AGY 心跳超时告警阈值调至{' '}
                        <strong className="font-mono-tabular">95</strong> 分钟。
                      </div>
                      <pre className="p-3.5 text-[11.5px] leading-relaxed text-[#1E293B] font-mono-tabular whitespace-pre-wrap break-words overflow-x-auto max-h-44 overflow-y-auto">
                        {curationPrompt}
                      </pre>
                    </div>

                    {/* Task B: Daily Google Drive Lossless Cold Backup Prompt */}
                    <div className="rounded-lg border border-[#E4E0D8] bg-[#F7F5F0] overflow-hidden">
                      <div className="px-3.5 py-2.5 border-b border-[#E4E0D8] bg-[#F0EDE6]/80 flex flex-wrap items-center justify-between gap-2">
                        <div className="space-y-0.5 min-w-0">
                          <div className="text-xs font-semibold text-[#0F172A]">
                            任务 B：每日 Google Drive 无损冷存备份 Prompt
                          </div>
                          <div className="text-[11px] text-[#475569]">
                            Automations 调度选 <code className="font-mono-tabular text-[#0F172A]">Daily</code>（东八区{' '}
                            <code className="font-mono-tabular text-[#0F172A]">01:30</code>）· 模型选{' '}
                            <code className="font-mono-tabular text-[#0F172A]">Flash Lite</code>
                          </div>
                        </div>
                        <button
                          id="btn-copy-prompt-backup"
                          type="button"
                          onClick={() => handleCopy('prompt_backup', backupPrompt)}
                          className="shrink-0 inline-flex items-center gap-1 rounded-md border border-[#D4CFC4] bg-white px-2.5 py-1 text-[11px] font-medium text-[#0F172A] hover:bg-[#F4F1EA] transition cursor-pointer"
                        >
                          {copiedKey === 'prompt_backup' ? (
                            <>
                              <Check className="h-3.5 w-3.5 text-emerald-700" aria-hidden="true" />
                              <span>已复制</span>
                            </>
                          ) : (
                            <>
                              <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                              <span>复制任务 B</span>
                            </>
                          )}
                        </button>
                      </div>
                      <pre className="p-3.5 text-[11.5px] leading-relaxed text-[#1E293B] font-mono-tabular whitespace-pre-wrap break-words overflow-x-auto max-h-44 overflow-y-auto">
                        {backupPrompt}
                      </pre>
                    </div>
                  </div>
                ) : (
                  <div className="space-y-3">
                    <p className="text-xs text-[#475569] leading-relaxed">
                      在任意安装了 agy CLI 的电脑或服务器上运行下方命令，即可全自动完成智能精炼与 Google Drive 每日无损冷存归档。
                    </p>

                    <div className="relative rounded-lg border border-[#E4E0D8] bg-[#F7F5F0] p-4">
                      <button
                        type="button"
                        onClick={() => handleCopy('cli', cliCommand)}
                        className="absolute right-3 top-3 inline-flex items-center gap-1 rounded-md border border-[#D4CFC4] bg-white px-2.5 py-1 text-[11px] font-medium text-[#0F172A] hover:bg-[#F4F1EA] transition cursor-pointer"
                      >
                        {copiedKey === 'cli' ? (
                          <>
                            <Check className="h-3.5 w-3.5 text-emerald-700" aria-hidden="true" />
                            <span>已复制</span>
                          </>
                        ) : (
                          <>
                            <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                            <span>一键复制</span>
                          </>
                        )}
                      </button>

                      <pre className="pr-24 text-[11.5px] leading-relaxed text-[#1E293B] font-mono-tabular whitespace-pre-wrap break-words overflow-x-auto max-h-56 overflow-y-auto">
                        {cliCommand}
                      </pre>
                    </div>
                  </div>
                )}
              </div>

              {/* Step 3: Cron & Worker Tokens */}
              <div className="pt-4 border-t border-[#EAE6DF] space-y-3">
                <div className="flex items-center gap-2">
                  <KeyRound className="h-4 w-4 text-[#0F172A]" aria-hidden="true" />
                  <h3 className="text-sm font-semibold text-[#0F172A]">
                    3. 定时调度与 AGY 分析端通信密钥
                  </h3>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  <div className="rounded-lg bg-[#F7F5F0] border border-[#E4E0D8] p-3">
                    <div className="text-[11px] text-[#64748B]">定时调度密钥（CRON_SECRET）</div>
                    <div className="mt-1 font-mono-tabular text-xs font-medium text-[#0F172A] truncate">
                      {cronMasked}
                    </div>
                  </div>
                  <div className="rounded-lg bg-[#F7F5F0] border border-[#E4E0D8] p-3">
                    <div className="text-[11px] text-[#64748B]">AGY 分析端密钥（WORKER_SECRET）</div>
                    <div className="mt-1 font-mono-tabular text-xs font-medium text-[#0F172A] truncate">
                      {workerMasked}
                    </div>
                  </div>
                </div>

                {!confirmRotateTarget ? (
                  <div className="flex flex-wrap gap-2">
                    <button
                      type="button"
                      onClick={() => setConfirmRotateTarget('worker')}
                      className="inline-flex items-center gap-1.5 rounded-md border border-[#D4CFC4] bg-white px-3 py-1.5 text-xs font-medium text-[#334155] hover:bg-[#F7F5F0] transition cursor-pointer"
                    >
                      <RefreshCw className="h-3 w-3" aria-hidden="true" />
                      轮换 Worker Token
                    </button>
                    <button
                      type="button"
                      onClick={() => setConfirmRotateTarget('cron')}
                      className="inline-flex items-center gap-1.5 rounded-md border border-[#D4CFC4] bg-white px-3 py-1.5 text-xs font-medium text-[#334155] hover:bg-[#F7F5F0] transition cursor-pointer"
                    >
                      <RefreshCw className="h-3 w-3" aria-hidden="true" />
                      轮换 Cron Token
                    </button>
                  </div>
                ) : (
                  <div className="rounded-lg border border-amber-200 bg-amber-50/90 p-3 space-y-2">
                    <p className="text-xs text-amber-950">
                      确认轮换{' '}
                      <strong>
                        {confirmRotateTarget === 'cron' ? 'CRON_SECRET' : 'WORKER_SECRET'}
                      </strong>
                      ？旧密钥将立即失效，需同步更新外部定时任务或 AGY 自动化脚本。
                    </p>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        disabled={rotatingTokens}
                        onClick={() => handleRotateTokens(confirmRotateTarget)}
                        className="rounded-md bg-amber-900 px-3 py-1.5 text-xs font-medium text-white hover:bg-amber-800 disabled:opacity-55 cursor-pointer"
                      >
                        {rotatingTokens ? '轮换中…' : '确认立即轮换'}
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirmRotateTarget(null)}
                        className="rounded-md border border-amber-300 bg-white px-3 py-1.5 text-xs font-medium text-amber-950 hover:bg-amber-50 cursor-pointer"
                      >
                        取消
                      </button>
                    </div>
                  </div>
                )}

                {revealedTokens && (revealedTokens.cronSecret || revealedTokens.workerSecret) && (
                  <div className="rounded-lg border border-indigo-200 bg-indigo-50/70 p-3.5 space-y-2">
                    <p className="text-[11px] font-semibold text-indigo-950">
                      新密钥（请妥善保存，刷新页面后将不再展示明文）
                    </p>
                    {revealedTokens.cronSecret && (
                      <div className="flex items-center justify-between gap-2 rounded bg-white border border-indigo-200/80 px-2.5 py-1.5">
                        <code className="font-mono-tabular text-[11px] text-[#0F172A] truncate">
                          CRON_SECRET={revealedTokens.cronSecret}
                        </code>
                        <button
                          type="button"
                          onClick={() => handleCopy('cronSecret', revealedTokens.cronSecret)}
                          className="shrink-0 text-xs text-indigo-800 hover:text-indigo-950 inline-flex items-center gap-1 cursor-pointer"
                        >
                          {copiedKey === 'cronSecret' ? (
                            <Check className="h-3.5 w-3.5" />
                          ) : (
                            <Copy className="h-3.5 w-3.5" />
                          )}
                          <span>{copiedKey === 'cronSecret' ? '已复制' : '复制'}</span>
                        </button>
                      </div>
                    )}
                    {revealedTokens.workerSecret && (
                      <div className="flex items-center justify-between gap-2 rounded bg-white border border-indigo-200/80 px-2.5 py-1.5">
                        <code className="font-mono-tabular text-[11px] text-[#0F172A] truncate">
                          WORKER_SECRET={revealedTokens.workerSecret}
                        </code>
                        <button
                          type="button"
                          onClick={() => handleCopy('workerSecret', revealedTokens.workerSecret)}
                          className="shrink-0 text-xs text-indigo-800 hover:text-indigo-950 inline-flex items-center gap-1 cursor-pointer"
                        >
                          {copiedKey === 'workerSecret' ? (
                            <Check className="h-3.5 w-3.5" />
                          ) : (
                            <Copy className="h-3.5 w-3.5" />
                          )}
                          <span>{copiedKey === 'workerSecret' ? '已复制' : '复制'}</span>
                        </button>
                      </div>
                    )}
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
