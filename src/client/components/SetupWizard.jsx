import { useMemo, useState } from 'react';
import {
  AlertCircle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Copy,
  KeyRound,
  RefreshCw,
  Send,
  Terminal,
  Webhook,
} from 'lucide-react';
import { api } from '../services/api.js';

export default function SetupWizard({
  secrets,
  isOpen,
  onToggleOpen,
  onSecretsUpdated,
  onNotify,
}) {
  const feishuConfigured = Boolean(
    secrets?.feishuWebhookConfigured ??
      secrets?.hasFeishuWebhook ??
      secrets?.feishuConfigured ??
      secrets?.configured?.feishuWebhook ??
      secrets?.feishuWebhookUrlMasked ??
      secrets?.masked?.feishuWebhookUrl
  );

  const [webhookUrl, setWebhookUrl] = useState('');
  const [feishuSecret, setFeishuSecret] = useState('');
  const [savingFeishu, setSavingFeishu] = useState(false);
  const [testingFeishu, setTestingFeishu] = useState(false);
  const [rotatingTokens, setRotatingTokens] = useState(false);
  const [confirmRotateTarget, setConfirmRotateTarget] = useState(null);
  const [revealedTokens, setRevealedTokens] = useState(null);
  const [guideTab, setGuideTab] = useState('automation');
  const [copiedKey, setCopiedKey] = useState('');
  const [localError, setLocalError] = useState('');
  const [localSuccess, setLocalSuccess] = useState('');

  const originUrl = useMemo(() => {
    if (typeof window === 'undefined') return 'https://<你的服务域名>';
    return window.location.origin;
  }, []);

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
  const feishuMasked =
    secrets?.feishuWebhookUrlMasked ||
    secrets?.masked?.feishuWebhookUrl ||
    (feishuConfigured ? '已配置（已脱敏）' : '尚未配置');

  const automationPrompt = useMemo(() => {
    const tokenHint = revealedTokens?.workerSecret || '<你的 WORKER_SECRET>';
    return `每隔 30 分钟执行一次全球情报哨兵精炼任务：
1. 调用 GET ${originUrl}/api/worker/pending-batches（请求头 Authorization: Bearer ${tokenHint}）获取待分析的多源聚类事件与简报综述请求。
2. 若返回 clusters 为空且 needsDigestOverview 为 false，直接结束。
3. 严格按智库标准，将每组聚类提炼为中文精炼事件：
   - 合并同一事件的多源聚类 clusterIds
   - domain 归类为 tech_ai / geopolitics / macro_finance / science 之一
   - titleZh（精炼专业中文标题）、summaryZh（2-3 句核心事实与影响分析）、importanceScore（1.0-10.0）、tags、isBreaking（>=8.5 且具有重大即时冲击）
   - 若 needsDigestOverview 为 true，额外撰写 2-4 句《全球核心脉络》跨领域宏观综述 digestOverviewZh
4. 将结果 POST 至 ${originUrl}/api/worker/submit-results（同样携带 Bearer Token）。
5. 如遇到订阅额度耗尽或限流错误，立即 POST ${originUrl}/api/worker/report-status 发送 {"status":"quota_exhausted","message":"AGY 订阅额度触顶"}，触发飞书告警并切换至算法兜底模式。`;
  }, [originUrl, revealedTokens]);

  const cliCommand = useMemo(() => {
    const tokenHint = revealedTokens?.workerSecret || '<你的 WORKER_SECRET>';
    return `# 1. 执行一次 AGY 订阅端无头精炼（可加入系统定时任务或 crontab）
SERVICE_URL="${originUrl}" \\
WORKER_SECRET="${tokenHint}" \\
node scripts/agy-headless-worker.mjs

# 2. 执行每日 Google Drive 100% 无损冷存归档
SERVICE_URL="${originUrl}" \\
WORKER_SECRET="${tokenHint}" \\
node scripts/agy-headless-worker.mjs --backup`;
  }, [originUrl, revealedTokens]);

  async function handleCopy(key, text) {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey((curr) => (curr === key ? '' : curr)), 2200);
    } catch {
      setLocalError('无法自动写入剪贴板，请手动选中复制。');
    }
  }

  async function handleSaveFeishu(e) {
    e.preventDefault();
    setLocalError('');
    setLocalSuccess('');
    const trimmedUrl = webhookUrl.trim();
    const trimmedSecret = feishuSecret.trim();

    if (!trimmedUrl && !trimmedSecret) {
      setLocalError('请至少填写飞书自定义机器人 Webhook 地址或加签密钥。');
      return;
    }
    if (trimmedUrl && !/^https:\/\/open\.(feishu\.cn|larksuite\.com)\//i.test(trimmedUrl)) {
      setLocalError('飞书 Webhook 地址应以 https://open.feishu.cn/ 或 https://open.larksuite.com/ 开头。');
      return;
    }

    setSavingFeishu(true);
    try {
      const payload = {};
      if (trimmedUrl) payload.feishuWebhookUrl = trimmedUrl;
      if (trimmedSecret) payload.feishuSecret = trimmedSecret;
      await api.saveSecrets(payload);
      setWebhookUrl('');
      setFeishuSecret('');
      setLocalSuccess('飞书推送配置已安全加密保存，建议立即发送一张测试卡片验证连通性。');
      onNotify?.('飞书推送配置已保存', 'success');
      await onSecretsUpdated?.();
    } catch (err) {
      setLocalError(err.message || '保存飞书配置失败');
    } finally {
      setSavingFeishu(false);
    }
  }

  async function handleTestFeishu() {
    setLocalError('');
    setLocalSuccess('');
    setTestingFeishu(true);
    try {
      const payload = {};
      if (webhookUrl.trim()) payload.webhookUrl = webhookUrl.trim();
      if (feishuSecret.trim()) payload.secret = feishuSecret.trim();
      await api.testFeishu(payload);
      setLocalSuccess('测试交互卡片已成功送达飞书群聊，请查收确认！');
      onNotify?.('飞书测试卡片发送成功', 'success');
    } catch (err) {
      setLocalError(err.message || '发送飞书测试卡片失败，请检查 Webhook 地址与加签密钥。');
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
      setLocalError(err.message || '轮换密钥失败');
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
                ? '推送与 AGY 分析端接入配置'
                : '初始化向导：尚未绑定飞书机器人 Webhook'}
            </p>
            <p className="text-xs text-[#64748B] truncate">
              {feishuConfigured
                ? `飞书通道已就绪（${feishuMasked}）· 可随时测试卡片、复制 AGY 接入指令或轮换调度密钥`
                : '完成飞书 Webhook 绑定后，7×24 突发情报与早晚智库简报将自动送达飞书群聊'}
            </p>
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
              className="rounded-lg border border-rose-200 bg-rose-50 px-4 py-3 text-xs text-rose-900 flex items-start gap-2.5"
            >
              <AlertCircle className="h-4 w-4 mt-0.5 shrink-0 text-rose-700" aria-hidden="true" />
              <span>{localError}</span>
            </div>
          )}

          {localSuccess && (
            <div
              role="status"
              className="rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-3 text-xs text-emerald-900 flex items-start gap-2.5"
            >
              <CheckCircle2 className="h-4 w-4 mt-0.5 shrink-0 text-emerald-700" aria-hidden="true" />
              <span>{localSuccess}</span>
            </div>
          )}

          <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
            {/* Step 1: Feishu Webhook */}
            <form onSubmit={handleSaveFeishu} className="lg:col-span-5 space-y-4">
              <div className="flex items-center gap-2">
                <Webhook className="h-4 w-4 text-[#0F172A]" aria-hidden="true" />
                <h3 className="text-sm font-semibold text-[#0F172A]">
                  1. 飞书机器人 Webhook 与加签校验
                </h3>
              </div>

              <div className="space-y-3">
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
                      feishuConfigured
                        ? `当前已保存：${feishuMasked}（留空则保持不变）`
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
                    签名校验密钥（可选，推荐在飞书机器人安全设置中启用）
                  </label>
                  <input
                    id="input-feishu-secret"
                    type="password"
                    value={feishuSecret}
                    onChange={(e) => setFeishuSecret(e.target.value)}
                    placeholder={
                      secrets?.feishuSecretConfigured
                        ? '已配置加签密钥（留空保持不变）'
                        : '粘贴飞书机器人加签 Secret'
                    }
                    className="w-full rounded-md border border-[#D4CFC4] bg-white px-3 py-2 text-xs text-[#0F172A] placeholder:text-[#94A3B8] focus:border-[#0F172A] focus:outline-none"
                  />
                </div>

                <div className="flex flex-wrap items-center gap-2.5 pt-1">
                  <button
                    id="btn-save-feishu"
                    type="submit"
                    disabled={savingFeishu}
                    className="inline-flex items-center gap-1.5 rounded-md bg-[#0F172A] px-3.5 py-2 text-xs font-medium text-white hover:bg-[#1E293B] disabled:opacity-55 transition cursor-pointer"
                  >
                    <span>{savingFeishu ? '正在保存…' : '保存飞书配置'}</span>
                  </button>

                  <button
                    id="btn-test-feishu"
                    type="button"
                    disabled={testingFeishu}
                    onClick={handleTestFeishu}
                    className="inline-flex items-center gap-1.5 rounded-md border border-[#D4CFC4] bg-white px-3.5 py-2 text-xs font-medium text-[#0F172A] hover:bg-[#F7F5F0] disabled:opacity-55 transition cursor-pointer"
                  >
                    <Send className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>{testingFeishu ? '正在发送…' : '一键发送测试卡片'}</span>
                  </button>
                </div>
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
            </form>

            {/* Step 2: AGY Automation & CLI Guide */}
            <div className="lg:col-span-7 flex flex-col space-y-3 lg:border-l lg:border-[#EAE6DF] lg:pl-6">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <Terminal className="h-4 w-4 text-[#0F172A]" aria-hidden="true" />
                  <h3 className="text-sm font-semibold text-[#0F172A]">
                    2. 零额外交费：接入 AGY 订阅智能精炼端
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

              <p className="text-xs text-[#475569] leading-relaxed">
                {guideTab === 'automation'
                  ? '直接粘贴以下指令到 Antigravity 网页端 /automation 定时工作流中，即可使用您的订阅额度每 30 分钟自动拉取高价值聚类并回传中文智库分析。'
                  : '在任意安装了 agy CLI 的个人电脑或服务器上定时运行下方脚本，可全自动完成智能精炼与 Google Drive 每日无损冷存归档。'}
              </p>

              <div className="relative rounded-lg border border-[#E4E0D8] bg-[#F7F5F0] p-4 flex-1">
                <button
                  type="button"
                  onClick={() =>
                    handleCopy(
                      guideTab === 'automation' ? 'prompt' : 'cli',
                      guideTab === 'automation' ? automationPrompt : cliCommand
                    )
                  }
                  className="absolute right-3 top-3 inline-flex items-center gap-1 rounded-md border border-[#D4CFC4] bg-white px-2.5 py-1 text-[11px] font-medium text-[#0F172A] hover:bg-[#F4F1EA] transition cursor-pointer"
                >
                  {copiedKey === (guideTab === 'automation' ? 'prompt' : 'cli') ? (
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

                <pre className="pr-24 text-[11.5px] leading-relaxed text-[#1E293B] font-mono-tabular whitespace-pre-wrap break-words overflow-x-auto">
                  {guideTab === 'automation' ? automationPrompt : cliCommand}
                </pre>
              </div>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
