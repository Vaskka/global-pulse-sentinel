# AGENT.md — Global Pulse Sentinel（全球情报哨兵）工程宪章与研发基线

本文档面向所有参与本仓库开发、排障、重构与部署的 AI Coding Agent（Antigravity、`agy` CLI 等）及人类开发者。**在修改任何代码、数据库查询、提示词或部署配置前，必须完整阅读并严格遵守本文档所列的架构约束与不可违背基线。**

---

## 1. 当前项目状态与运行拓扑

**全球情报哨兵（Global Pulse Sentinel）** 是一套面向个人的 7×24 多领域高信噪比全球情报采集、AGY 订阅端精炼 + 零中断算法兜底、飞书卡片推送与 Google Drive 100% 无损冷存工作台。

### 1.1 线上环境与基础设施现状
- **运行平台**：Google Cloud Run（Google Cloud **Starter Tier** 免绑卡沙盒项目 `poetic-map-04flp`，固定区域 `asia-east1`，单实例上限 `--max=1 --no-cpu-boost`，运行时基础镜像 `nodejs22`）。
- **线上域名（双域名并存有效）**：
  - 主访问短域名：`https://global-pulse-sentinel.cloud.run`（已加入 Firebase Auth Google 登录授权域名）
  - 默认服务域名：`https://global-pulse-sentinel-svbmffjica-de.a.run.app`（永久有效；现有 GitHub Actions `CRON_ENDPOINT_URL` 与 Antigravity 全局 Network Secret `$GPS_WORKER_SECRET` 的 `Allowed hosts` 依赖此域名，切勿删除或破坏兼容）
- **数据库与认证**：
  - Cloud Firestore Enterprise 命名数据库：`global-pulse-db`（受每日免费读写配额严格约束，太平洋时间 00:00 / 北京时间 16:00 重置）。
  - Firebase Authentication（Google Sign-In）：严格单所有者门禁（`OWNER_EMAIL`: `vaskka.dev@gmail.com`，前后端同时校验 `email_verified === true`）。
- **双层冗余调度与分析管道**：
  1. **GitHub Actions 定时心跳**（`.github/workflows/cron-heartbeat.yml`）：`*/15 * * * *` 温和采集心跳 + `5 0,12 * * *`（北京时间 `08:05` / `20:05`）早晚报加固槽位 + 每月 1 日自动启用保活（防 60 天仓库静默被 GitHub 禁用）。
  2. **AGY 订阅分析端**（Antigravity Web `/automation` 每小时精炼任务 + 每日冷存任务，或 `scripts/agy-headless-worker.mjs`）：消费待精炼聚类、回传纯中文高浓缩情报与早晚报总览脉络，并将历史无损数据包同步至 Google Drive `GlobalPulse-Archive/YYYY/MM/`。

### 1.2 核心代码模块职责映射
- `server.js`：Express 服务端入口、三套鉴权中间件（`verifyCronAuth` / `verifyWorkerAuth` / `verifyOwnerAuth`）、REST 路由、静态资源托管与 `503 QUOTA_EXHAUSTED` 统一降级拦截。
- `src/server/storage/firestoreStore.js`：Firestore 数据访问层（及单元测试对等的 `createMemoryStore`），内置写穿 TTL 缓存、`backup_dates_index`、字段投影与批量点查。
- `src/server/sources/defaultSources.js`：四大领域（`tech_ai` / `geopolitics` / `macro_finance` / `science`）56+ 权威信源、黑名单/加权规则与全局默认配置。
- `src/server/ingestion/fetcher.js` & `prefilterAndCluster.js`：多格式源抓取（ETag / Last-Modified 304 增量缓存 + 指数退避熔断）、100% 无损去重分流、本地黑名单降噪、TF-IDF/实体聚类与跨周期历史语义对齐。
- `src/server/jobs/orchestrator.js` & `src/server/worker/agyBridge.js`：定时 Tick 编排、AGY 12 分钟批次租约锁、幂等结果提交、看门狗静默检测、算法兜底晋升、早晚报 120 分钟捕获窗口与分布式发送锁、冷存后安全留存清理。
- `src/server/push/feishuNotifier.js`：飞书开放平台官方 SDK（`@larksuiteoapi/node-sdk`）群聊发现/私聊直推及旧版 Webhook v2 HMAC-SHA256 双模卡片构建（24KB 自动分卡）。
- `src/server/backup/coldArchiveService.js`：每日无损归档包打包（`.jsonl.gz` + JSON/Markdown + SHA-256 `manifest.json`）与安全清理判定（`filterSafeToPurge`）。
- `src/client/`：React 19 + Tailwind CSS v4 暖纸社论风工作台：
  - `lib/editorialOrder.js`：纯前端内存级东八区日历分组、日期+分值排序、纯时间线倒排、早晚报期数时间轴与单期事件时间线引擎。
  - `components/LiveFeed.jsx`：实时情报流（支持「按日期排序 · 同日按分值优先 + `当日最高优` 高亮」与「纯时间线模式」双模式零请求即时切换）。
  - `components/DigestArchive.jsx`：早晚智库简报（左侧历期早晚报纵向时间轴 + 右侧单期「事件时间线 / 四领域分组」切换）。
  - `components/SourcesRules.jsx`、`components/AgyOpsBackup.jsx`、`components/SetupWizard.jsx`、`components/LoginGate.jsx`。

---

## 2. 历次关键工程优化台账（严禁回退）

1. **Firestore 每日免费读写额度削减 >95%（`292ef54`）**
   - **写穿内存 TTL 缓存**：`sources`、`filterRules`、`dedupIndex`、`backupDatesIndex`（TTL 5 分钟）与 `settings`、`secrets`（TTL 60 秒）全部写穿缓存，消除每次 15 分钟心跳与管理端请求的重复配置读取。
   - **`system_state/backup_dates_index` 免扫描索引**：写入未冷存数据时增量登记 `dateKey`，完成冷存 `ack` 时自动清除；查询待冷存日期实现 **0 次集合扫描**（彻底取代早期对 `raw_batches` / `events` / `digests` 的全表扫描）。
   - **`.select(...)` 轻量元数据投影**：早晚报统计与凌晨留存清理（`metadataOnly: true`）仅投影必要元数据字段，绝不拉取 `raw_batches.items[]` 等大体积原始数组。
   - **`db.getAll(...)` 批量主键点查**：`getPendingClustersByIds` 在租约回收、结果提交与异常释放时按 ID 精确点查，取代 `pending_clusters` 全表拉取。
   - **下推索引过滤 + 紧 `limit` + 已消费聚类 24h 清理**：`listEvents` 下推 `createdAt >= since` 与上限 `limit`；`getUnpushedBreakingEvents` 使用 `breakingPushed == false` + `isBreaking == true` + `limit(50)`；凌晨清理窗口自动物理删除超过 24 小时的已消费聚类（`curated` / `discarded_by_agy` / `fallback_promoted`），防止集合无限膨胀。
   - **公开配置缓存与 `503 QUOTA_EXHAUSTED` 优雅降级**：`GET /api/firebase-config` 内置 5 分钟 `googleClientId` 缓存；当 Firestore 抛出 `code === 8` 或 `RESOURCE_EXHAUSTED` 时统一返回友好中文 `503` JSON，杜绝未捕获 `500` 崩溃风暴。

2. **AGY 订阅分析额度保护、批次租约与跨周期语义去重（`9824713`、`bb29e86`）**
   - **本地预过滤与 90% 压缩聚类**：黑名单噪音拦截与多源聚类全部在服务端确定性完成，仅高价值候选聚类进入 `pending_clusters`。
   - **三阶段历史语义对齐（`reconcileClustersAgainstHistory`）**：新聚类先对比近 24h 已精炼 `events`（同事件后续媒体报道静默合并进 `sources`，**0 AGY 额度消耗**，仅当评分跃升 `>= +1.5` 才重新入队），再对比活跃 `pending`/`leased` 聚类合并，最后才作为全新聚类入库。
   - **空队列零调用短路**：`GET /api/worker/pending-batches` 在无待处理任务且无需生成简报脉络时返回 `shouldRunLlm: false`，Worker 立即退出，**零模型 Token 消耗**。
   - **12 分钟原子批次租约与全批次幂等消费**：认领即标记 `leased` + `batchId`；重复提交同一 `batchId` 严格零写入零重推；同批次未被选入 `events[]` 的低价值聚类自动标记 `discarded_by_agy`，6 小时低分长尾静默归档，彻底杜绝低价值噪音反复回流消耗额度。
   - **真实静默看门狗（`getAgySilenceMs`）**：仅当存在积压任务且 Worker 真实心跳/成功回传静默超时才触发告警与算法兜底，消除夜间或空队列误报。

3. **双层冗余调度与早晚报 120 分钟捕获窗口（`3da89fd`）**
   - AGY Worker 调用 `/api/worker/pending-batches` 时若检测到距上次采集 `>= 15 分钟`，自动执行 `worker_catchup` 补采，抵消 GitHub Actions 免费调度延迟。
   - 早晚报捕获窗口扩展为 `120 分钟`（`08:00–10:00`、`20:00–22:00` UTC+8），AGY 回传精炼结果后立即通过分布式原子锁 `digest_dispatch_lock` 触发简报汇编推送，保证「精炼完即发、且绝不双发」。

4. **飞书官方 SDK、纯中文门禁与一屏极简卡片（`8e210fd`、`b66f882`）**
   - 默认采用飞书开放平台官方 `@larksuiteoapi/node-sdk`（支持群聊自动发现与个人私聊直推），保留旧版 Webhook 兼容。
   - **严格纯中文门禁**：飞书早晚报严禁混入未翻译的英文 `algo_fallback` 原稿；仅当评分 `>= 9.0` 的特大突发事件才允许算法紧急兜底速报。
   - 严格执行北京时间 `23:30–07:30` 夜间免打扰（静默期突发标记 `deferredToMorning: true`，汇总入次日 08:00 晨报「🌙 夜间重磅回顾」）。

5. **主页双模式排序与早晚报双层时间线（`5e915d2`、`a60ca5f`）**
   - **纯内存零额外读操作**：实时情报流支持「按日期排序 · 同日按分值优先」（置顶高亮 `当日最高优`）与「纯时间线模式」（严格按时间倒排）一键切换；早晚报提供左侧历期纵向时间轴（严格按 `dateKey` + `晚报/晨报` 倒序）与右侧单期「事件时间线 / 四领域分组」切换。所有排序、分组与视图切换均在已取回数据集的内存中完成，**0 新增数据库读写**。

6. **密钥代理注入与零明文泄露（`caf817d`）**
   - Antigravity 自动化提示词统一通过 `$GPS_WORKER_SECRET` Network Secret 注入认证头；`/api/admin/secrets` 等所有接口严格掩码脱敏，绝不向前端或日志输出明文密钥。

---

## 3. 绝对不可违背的工程基线（Redlines）

任何新功能开发、UI 调整或 Bug 修复，**严禁触碰以下六条红线**：

### 红线 1：Firestore 免费读写额度保护（最高优先级）
- **禁止无界扫描**：严禁在任何路由、定时任务或工具函数中编写不带索引过滤或紧 `.limit(N)` 的全集合 `.get()` 查询。
- **禁止破坏缓存与投影**：严禁删除或绕过 `firestoreStore.js` 中的写穿 TTL 缓存、`system_state/backup_dates_index`、`.select(...)` 元数据投影（`metadataOnly: true`）以及 `db.getAll(...)` 点查。
- **禁止隐式引入未建复合索引的查询**：Firestore 默认仅自动建立单字段索引。新增多维排序或二次过滤时，优先沿用现有已建索引范围查询（如 `orderBy('createdAt', 'desc').limit(N)`）并在内存纯函数（如 `editorialOrder.js` / `filterAndSortEvents`）中完成重排；若确需复合查询，必须先验证索引存在且不会导致 `FAILED_PRECONDITION`。
- **禁止前端交互触发高频重查**：前端排序切换、时间线正倒序切换、领域筛选、分值滑块、关键词检索必须在客户端内存中（`useMemo`）基于当前快照数组即时计算，**严禁每次切换 UI 状态都重新调用 Firestore 或 `/api/admin/*` 接口**。
- **禁止高频轮询**：严禁在前端或自动化脚本中加入短间隔轮询定时器去刷 `/api/admin/*` 或 Firestore。

### 红线 2：AGY 语料分析订阅额度保护
- **禁止绕过本地降噪与跨周期去重**：原始条目必须先经过本地黑名单过滤、TF-IDF 聚类与 24h 已精炼事件语义吸收，绝不能把原始未聚类的 RSS 列表直接喂给大模型。
- **禁止破坏 `shouldRunLlm: false` 短路门禁**：空队列或无需生成简报总览时必须保持零 LLM 调用直接退出。
- **禁止破坏批次租约与整批消费**：`batchId` 幂等防重放、12 分钟租约锁及未入选聚类自动转入 `discarded_by_agy` 的机制不可削弱，绝不允许低分聚类退回 `pending` 造成死循环烧额度。

### 红线 3：100% 无损冷存门禁（Data Loss Zero-Tolerance）
- **原始采集 100% 无损入库**：即便被黑名单判定为噪音（`filterPassed: false`）的唯一原始条目，也必须无损写入 `raw_batches` 等待 Google Drive 冷存。
- **未冷存绝不删除**：`filterSafeToPurge` 的铁律不可更改——任何 `raw_batches` 或低分 `events` 在 `coldArchived === true`（完成 Google Drive 上传并通过 SHA-256 校验回执 `ack`）之前，**绝对禁止物理删除**；重要度 `>= 7.0`、`isBreaking === true` 或 `starred === true`（用户收藏）的事件永久保留。

### 红线 4：飞书推送纯中文门禁与免打扰纪律
- **纯中文一屏极简**：飞书早晚报只允许收录 `curatedBy === 'agy'` 且含中文的精炼条目（标题 12–22 字、摘要 1 句 `<= 45` 字），严禁把英文 `algo_fallback` 条目混入早晚报刷屏（唯一例外：`>= 9.0` 特大突发紧急兜底速报）。
- **静默时段与防重锁**：北京时间 `23:30–07:30` 静默免打扰与 `digest_dispatch_lock` 分布式原子锁不可绕过。

### 红线 5：单所有者安全边界与凭证零泄露
- `firestore.rules` 中服务端私有集合（`raw_batches`、`pending_clusters`、`system_state`、`server_secrets`）必须保持 `allow read, write: if false;`；浏览器只读集合严格校验 `isVerifiedOwner()`（`vaskka.dev@gmail.com`）。
- `.gitignore` 必须持续排除 `.env*`、`.firebaserc`、`firebase-applet-config.json` 与所有私钥文件，严禁向 Git 仓库或提示词硬编码任何项目密钥、飞书 `App Secret`、Webhook、`CRON_SECRET` 或 `WORKER_SECRET`。

### 红线 6：Cloud Run `--no-build` 部署与前后端模块隔离红线
- **服务端严禁引用 `src/client/`**：`.gcloudignore` 在部署时会排除 `src/client/`（仅上传编译后的 `dist/`、`server.js`、`src/server/`、`firebase-applet-config.json` 与生产 `node_modules/`）。因此 **`server.js` 与 `src/server/**` 绝对禁止 `import` 任何位于 `src/client/**` 的模块**，否则线上容器启动会直接抛出 `ERR_MODULE_NOT_FOUND`。
- **Starter Tier 部署前置条件**：由于本仓库采用 `--no-build --base-image=nodejs22 --run-upload --max=1 --no-cpu-boost` 直接上传运行目录：
  1. 部署前必须执行 `bun run build` 生成最新 `dist/`；
  2. 部署前必须确认工作目录下存在有效的 `firebase-applet-config.json`（含 `"projectId": "poetic-map-04flp"` 与 `"firestoreDatabaseId": "global-pulse-db"`），否则线上 `/api/firebase-config` 会返回 `503` 导致无法登录；
  3. 部署前应使用 `npm install --omit=dev` 剔除开发期依赖（`vite`、`vitest`、`eslint` 等）以控制上传体积在 250 MiB 以内，并在部署后清理临时生成的 `package-lock.json`（仓库统一使用 `bun.lock`）。

---

## 4. 每次变更必跑的验证门禁（Verification Gates）

在提交代码或部署上线前，必须依次执行并全部通过：

```bash
# 1. 校验 Firestore 安全规则语法与静态检查
bun run lint:rules

# 2. 运行全套单元与集成测试（重点关注 #103 Firestore 读配额优化测试、AGY 幂等去重测试、冷存门禁测试）
bun run test

# 3. 验证前端生产静态包构建无报错
bun run build
```

> **配额回归自检准则**：若你修改了 `src/server/storage/firestoreStore.js`、`src/server/jobs/orchestrator.js`、`src/server/worker/agyBridge.js` 或 `src/client/App.jsx`，请逐项核对 `tests/coldArchiveAndRetention.test.js` 中的 `createFirestoreStore read-unit optimizations (#103)` 测试用例，确保单次 Tick 与单次页面加载的 Firestore 读取文档数没有任何隐性增长。
