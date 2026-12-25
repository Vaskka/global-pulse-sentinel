# 全球情报哨兵 · Global Pulse Sentinel

面向个人的 7×24 全网高价值全球情报监测、AGY 订阅精炼与零中断算法兜底、飞书加密推送与 Google Drive 100% 无损冷存系统。

## 系统核心能力

- **56+ 高信噪比权威信源**：覆盖「科技与 AI 前沿」「全球突发与地缘」「宏观经济与金融」「学术与基础科学突破」四大领域，支持 ETag/304 增量拉取与失败指数退避熔断。
- **本地预过滤与 90% 压缩聚类**：黑名单噪音与高价值信号打分全部在服务端完成；**100% 原始唯一条目（含被过滤噪音）无损入库待冷存**，同时将通过过滤的多源报道聚类压缩后交由 AGY 精炼。
- **双通道 AGY 订阅分析 + 纯中文门禁与特大突发兜底**：支持 Antigravity Web `/automation` 与本地/云端 `agy` CLI 无头模式；若 AGY 订阅额度触顶或心跳超时，自动发送飞书橙色告警并无缝切换至控制台算法兜底，恢复后发送绿色恢复卡片。为杜绝未翻译英文原稿刷屏，**飞书端默认仅推送 AGY 精炼后的纯中文情报，仅当评分 `>= 9.0` 的特大突发事件才允许算法抢先兜底速报**。
- **飞书官方应用 SDK 一屏极简推送与夜间静默**：默认采用飞书开放平台官方 Node.js SDK（`@larksuiteoapi/node-sdk`，自动缓存与刷新 `tenant_access_token`），支持一键拉取机器人所在群聊列表或通过 `email` / `open_id` 直接机器人私聊推送，并保留旧版 Webhook v2 HMAC-SHA256 兼容模式；早晚报采用**一屏极简精选版（每领域 Top 1–2，全网 6–8 条高浓缩纯中文精选 + 底部直达完整控制台）**，内置 24KB 超长分卡、UTC+8 `23:30–07:30` 静默免打扰与早报「🌙 夜间重磅回顾」。
- **100% 无损冷存门禁**：所有过期原始批次与低分事件在**收到 Google Drive 冷存确认与 SHA-256 校验前绝不清理**；高分（`>= 7.0`）、突发及已收藏情报永久保留。

---

## 1. 飞书开放平台官方机器人配置（推荐默认）

系统默认通过官方 SDK（`@larksuiteoapi/node-sdk`）向飞书群聊或个人私聊发送交互式简报卡片，无需使用已受限的自定义群 Webhook（控制台仍保留旧版 Webhook 切换项以兼容历史配置）：

1. **创建自建应用**：前往 [飞书开放平台](https://open.feishu.cn/app)（或 Lark Open Platform），创建企业自建应用，在「添加应用能力」中开启 **机器人** 能力，获取 `App ID`（`cli_...`）与 `App Secret`。
2. **开通权限并发布版本**：在「权限管理」中申请并开通以下应用身份权限，然后创建版本并发布上线：
   - `im:message:send_as_bot`（必填：以应用机器人身份发送交互式情报卡片）
   - `im:chat:readonly`（推荐：在控制台点击「一键获取机器人所在群聊」自动列出群名称与 `chat_id`）
3. **选择推送目标**：
   - **群聊推送（`chat_id`）**：将应用机器人拉入目标飞书群，在控制台输入 `App ID` 与 `App Secret` 后点击「一键获取机器人所在群聊」即可选中目标群（`oc_...`）。
   - **个人私聊直推（`email` / `open_id`）**：无需建群，直接选择接收类型为 `email`（填飞书账号邮箱）或 `open_id`（`ou_...`），机器人可直接私聊送达突发快讯与早晚报。
4. **验证送达**：在控制台保存配置后点击「发送测试卡片」，服务端仅返回掩码后的凭证状态，绝不向浏览器回传明文 `App Secret`。

---

## 2. GitHub Actions 心跳配置（双冗余调度与 Secrets）

工作流文件位于 [`.github/workflows/cron-heartbeat.yml`](.github/workflows/cron-heartbeat.yml)，并与每小时运行的 AGY 自动化任务构成**双层冗余调度**：
- **GitHub Actions 温和心跳 + 早晚报加固**：采用 `*/15 * * * *`（每 15 分钟一次，避免免费版高频 `*/5` 调度限流）与 `5 0,12 * * *`（东八区 `08:05` / `20:05` 早晚报专项加固槽位）自动触发 `POST /api/cron/tick`。
- **AGY 端自动补采 + 精炼即发**：即便 GitHub Actions 发生延迟，每小时 AGY 任务调用 `/api/worker/pending-batches` 时若距上次采集超过 15 分钟会自动执行补采（`worker_catchup`）；处于早晚报 120 分钟捕获窗口内时，AGY 提交精炼结果（`/api/worker/submit-results`）后立即以分布式原子锁触发简报推送，彻底杜绝漏发或重复推送。
- **防 60 天自动禁用保活**：每月 1 日 `00:00 UTC` 自动执行 `monthly-keepalive`，调用 GitHub REST API 刷新工作流启用状态。

在 GitHub 仓库 **Settings → Secrets and variables → Actions** 中添加以下两个 Repository Secrets（可从 Web 控制台顶部引导栏直接复制）：

| Secret 名称 | 说明 |
| --- | --- |
| `CRON_ENDPOINT_URL` | 服务心跳完整地址，例如 `https://<your-service-url>/api/cron/tick` |
| `CRON_SECRET` | 与控制台内 `Cron Secret` 一致的 Bearer 密钥 |

> **安全红线**：本仓库的 `.gitignore` 已强制排除 `.env*`、`.firebaserc` 与 `firebase-applet-config.json`。切勿将任何项目 ID、飞书 `App Secret` / Webhook、密钥或凭证提交至公开 GitHub 仓库。

---

## 3. Antigravity Web `/automation` 零服务器配置

在 Antigravity Web 中建议按职责拆分为两个独立的单次执行自动化任务，由 Automations 界面控制调度周期（Prompt 正文不包含固定频率前缀，且绝不在 Prompt 中暴露明文密钥）。

### 前置 1 步：配置全局 Network Secret（放行域名 + 安全注入密钥）

在 Antigravity 中进入 **Settings → Environments → Network secrets → `+ Add secret`**（选择 **Global** 全局生效），添加以下配置，同时确认 **Settings → Permissions → Remote** 为 **`Turbo`**：

| 字段 | 填写内容 |
| --- | --- |
| **Allowed hosts** | `<SERVICE_HOST>`（你的服务域名，不含 `https://`） |
| **Env var** | `GPS_WORKER_SECRET` |
| **Secret value** | `<WORKER_SECRET>`（在 Web 控制台引导栏获取或轮换，切勿以明文写入 Prompt） |

> **占位符说明**：Prompt 中仅 `<SERVICE_URL>` 为静态服务地址（在 Web 控制台复制时已自动填充）；认证头固定引用环境变量 `-H "Authorization: Bearer $GPS_WORKER_SECRET"`（由代理安全注入，无明文泄露风险）；其余如 `batchId`、`targetDigestSlot`、`targetPeriodKey`、`dateKey` 等均为 **AGY 运行时从接口响应自动读取的动态字段**，无需手动修改。
>
> **心跳阈值建议**：采用 `Hourly`（每小时一次）调度时，建议在 Web 控制台「运维与冷备」中将 `agyHeartbeatTimeoutMinutes` 调至 **`95` 分钟**，避免两次运行间隔误触发超时告警；如需 30 分钟粒度，可创建两个错峰半小时的 `Hourly` 任务（服务端具备跨周期语义合并、24h 已精炼事件零额度吸收与 12 分钟原子批次租约锁，不会重复消耗额度）。

### 3.1 任务 A：每小时情报精炼

- **Automations 调度**：`Hourly`
- **推荐模型**：`Flash` / `Flash Lite`

```text
请执行一次全球情报哨兵的语料精炼任务（单次执行完毕即结束）：
1. 使用 curl 调用 GET <SERVICE_URL>/api/worker/pending-batches，请求头携带 -H "Authorization: Bearer $GPS_WORKER_SECRET"。
2. 若响应中 shouldRunLlm === false（或 clusters 为空且 needsDigestOverview 为 false），请立即结束本次任务，不要做任何额外分析，实现零额度消耗。
3. 若 shouldRunLlm === true，请记录第 1 步返回的 batchId、targetDigestSlot 与 targetPeriodKey，以顶级智库中文情报编辑的标准对 clusters 进行跨源合并去重与 100% 纯中文极致浓缩（适配飞书窄屏一屏速览），构造如下 JSON：
   {
     "batchId": "第1步返回的batchId",
     "targetDigestSlot": "第1步返回的targetDigestSlot，无则为null",
     "targetPeriodKey": "第1步返回的targetPeriodKey，无则为null",
     "events": [
       {
         "clusterIds": ["对应的clusterId数组"],
         "domain": "tech_ai | geopolitics | macro_finance | science",
         "titleZh": "严格12-22个汉字的极简纯中文标题（除必要专有名词缩写外禁止英文句子）",
         "summaryZh": "严格1句高度浓缩中文（<=45字），一句讲透核心事实与影响",
         "importanceScore": 1.0-10.0,
         "tags": ["标签1", "标签2"],
         "isBreaking": true/false
       }
     ],
     "discardedClusterIds": ["可选：明显低价值或噪音的clusterId数组"],
     "digestOverviewZh": "当 needsDigestOverview=true 时严格输出3条分点脉络（每条以 '• ' 开头、<=32字，换行分隔），否则为 null"
   }
   规则：
   - 严格纯中文极致浓缩：titleZh 限 12-22 个汉字（除 OpenAI/Fed/NASA 等必要专有名词缩写外禁止夹杂英文句子）；summaryZh 严格 1 句 <= 45 字（不写长段）；digestOverviewZh 严格 3 条以 '• ' 开头的短脉络（每条 <= 32 字）。
   - 仅当 importanceScore >= 8.5 且属于全球重磅突发时 isBreaking 为 true；必须原样回传第 1 步返回的 batchId、targetDigestSlot 与 targetPeriodKey，确保幂等提交与全批次消费不重复回流。
4. 使用 curl 将上述完整 JSON POST 至 <SERVICE_URL>/api/worker/submit-results（请求头携带 -H "Authorization: Bearer $GPS_WORKER_SECRET" 与 -H "Content-Type: application/json"）。
5. 若执行过程中遇到订阅额度耗尽、限流或异常错误，请立即使用 curl POST <SERVICE_URL>/api/worker/report-status（请求头携带 -H "Authorization: Bearer $GPS_WORKER_SECRET" 与 -H "Content-Type: application/json"），Body 为 {"status":"quota_exhausted","message":"本次遇到的具体错误原因","batchId":"第1步返回的batchId"}，以便服务端立即释放批次租约、推送飞书告警并无缝切换算法兜底。
```

### 3.2 任务 B：每日 Google Drive 无损冷存备份

- **Automations 调度**：`Daily`（东八区 `01:30`）
- **推荐模型**：`Flash Lite`

```text
请执行一次全球情报哨兵的 Google Drive 100% 无损冷存备份任务（单次执行完毕即结束）：
1. 使用 curl 调用 GET <SERVICE_URL>/api/worker/cold-backup/pending-dates，请求头携带 -H "Authorization: Bearer $GPS_WORKER_SECRET"。
2. 若返回的待备份日期列表为空，请立即结束本次任务。
3. 对列表中的每一个待备份日期 dateKey（YYYY-MM-DD）：
   a. 使用 curl 调用 GET <SERVICE_URL>/api/worker/cold-backup/export?date=该日期dateKey（请求头携带 -H "Authorization: Bearer $GPS_WORKER_SECRET"），获取该日全部无损文件（base64 内容）、sha256 与统计信息。
   b. 将全部文件解码至临时目录并逐一校验本地 SHA-256 与服务端一致。
   c. 使用 gdrive CLI 自动查找或创建根目录 GlobalPulse-Archive 及 YYYY/MM 子目录，将全部校验通过的文件上传（若同名文件已存在则原地更新）。
   d. 获取目标月份目录 ID 与链接后，使用 curl POST <SERVICE_URL>/api/worker/cold-backup/ack（请求头携带 -H "Authorization: Bearer $GPS_WORKER_SECRET" 与 -H "Content-Type: application/json"），回写 dateKey、driveFolderId、driveFolderUrl、drivePath、files（含 driveFileId 与 sha256）、manifestSha256、stats 与 archivedBy: "agy_cli"，最后清理本地临时文件。
```

---

## 4. `agy` CLI 无头模式（Headless Worker）

仓库内置官方双模式脚本 [`scripts/agy-headless-worker.mjs`](scripts/agy-headless-worker.mjs) 与严格结构化 Schema [`scripts/curation-schema.json`](scripts/curation-schema.json)。

### 4.1 情报精炼模式（默认）

```bash
export SERVICE_URL="https://<your-service-url>"
export WORKER_SECRET="<your-worker-secret>"

# 默认调用 agy -p ... --model gemini-helium-low --effort low --output-format json --json-schema scripts/curation-schema.json --print-timeout 5m
node scripts/agy-headless-worker.mjs
```

### 4.2 Google Drive 无损冷存同步模式（`--backup`）

```bash
# 拉取待冷存日期 -> 校验 SHA-256 -> 通过 gdrive CLI 上传至 GlobalPulse-Archive/YYYY/MM/ -> 回写 ack
node scripts/agy-headless-worker.mjs --backup

# 同时执行精炼与冷存同步
node scripts/agy-headless-worker.mjs --all

# 本地演练（不提交结果、不上传 Drive）
node scripts/agy-headless-worker.mjs --all --dry-run
```

### 4.3 推荐 Cron 调度示例（UTC+8）

```cron
# 每 45 分钟运行一次 AGY 精炼（静默时段外）
*/45 7-23 * * * SERVICE_URL="https://<your-service-url>" WORKER_SECRET="<secret>" /usr/bin/env node /path/to/global-pulse-sentinel/scripts/agy-headless-worker.mjs >> /tmp/gps-curate.log 2>&1

# 每日 02:30 自动将前一日 100% 无损数据同步至 Google Drive 冷存
30 2 * * * SERVICE_URL="https://<your-service-url>" WORKER_SECRET="<secret>" /usr/bin/env node /path/to/global-pulse-sentinel/scripts/agy-headless-worker.mjs --backup >> /tmp/gps-backup.log 2>&1
```

可选环境变量：`AGY_MODEL`（默认 `gemini-helium-low`）、`AGY_EFFORT`（默认 `low`）、`AGY_TIMEOUT`（默认 `5m`）、`DRIVE_ARCHIVE_ROOT`（默认 `GlobalPulse-Archive`）、`DRIVE_ROOT_FOLDER_ID`。

---

## 5. Google Drive 无损冷存目录结构

支持两种冷存通道：**Web 控制台一键同步（Google Identity Services OAuth，`drive.file` 最小权限）** 或 **`agy-headless-worker.mjs --backup`（`gdrive` CLI）**。

归档目录结构：

```text
GlobalPulse-Archive/
└── YYYY/
    └── MM/
        ├── YYYY-MM-DD_raw_items.jsonl.gz      # 100% 无损原始抓取条目（含黑名单过滤噪音）
        ├── YYYY-MM-DD_curated_events.jsonl.gz # 当日全部精炼/兜底事件
        ├── YYYY-MM-DD_digests.json            # 早/晚报结构化 JSON
        ├── YYYY-MM-DD_digests.md              # 早/晚报中文 Markdown 归档
        └── YYYY-MM-DD_manifest.json           # 文件清单元数据与全部 SHA-256 校验值
```

---

## 6. 本地开发与验证

```bash
bun install
bun run lint:rules   # 校验 firestore.rules 语法与安全规则
bun run test         # 运行全套 Vitest 单元测试与集成测试
bun run build        # 构建前端生产静态包至 dist/
bun run start        # 启动 Express 服务端（默认 http://localhost:8080）
```
