# 铜仁云聚仓配送计划看板（纯在线版）

整合配送计划、缺货预警、缺货清单、还原后缺货率、库存结构分析、供应商备货计划的一体化看板。
**仅保留在线部署版本**：前端为单页应用 `index.html`，后端为腾讯云 EdgeOne Pages 云函数 `cloud-functions/api/[[default]].js`；不保留本地服务版本，不启动 `server.js`。

## 架构

- **前端**：`index.html`（同源 `/api/*` 为唯一数据服务），浏览器端用 `vendor/xlsx.full.min.js` 解析上传的 Excel。
- **后端**：EdgeOne Pages Cloud Functions（Node.js 20），真实账号登录 + HMAC 无状态会话令牌，按仓库隔离数据。
- **持久存储**：以 EdgeOne Blob（腾讯云同区域、强一致）为唯一持久层，命名空间 `yjc_data_store`（上传暂存 `yjc_upload_staging`），无需 GitHub Token 或任何额外环境变量。
  - 每次上传写入 `data/store/<tongren|chongqing>/<module>/<YYYYMMDD_HHMMSS>.json` 索引与 `.p*.gz` 压缩分片并更新 `manifest.json`。
  - 原 GitHub 仓库中已上传的数据可在「数据上传与历史 → 迁移旧数据」中一键导入（管理员，`POST /api/migrate-from-github`，需临时配置 `GITHUB_TOKEN`）。
  - 每次上传自动保存带时间戳的不可变历史版本，同一模块最多保留最近 60 个版本，支持历史倒查与恢复；恢复同样是新增当前版本，原历史全部保留。
  - **代码更新/重新部署不会改动 `data/store/` 中的历史数据**；铜仁云聚仓与重庆云聚仓数据独立存放、互不干扰。
- **内置基础数据**：构建时把 `data/*.json` 按接口拆分为 `_seed.generated.js`、`_store.generated.js`、`_shortage.generated.js`、`_inventory.generated.js`、`_supplier.generated.js` 与 `_exports.generated.js`，云函数按请求动态 import 所需分片并启用 gzip 压缩，运行时不依赖本地文件系统。

## 13 个独立上传模块

上传一个模块即只更新该模块，不影响其他模块与历史数据。管理员账号 `yjccg` 可上传/恢复，只读账号 `yjc` 仅可查看。

| 频率 | 模块 |
| --- | --- |
| 每日（11 项） | ABC分析、部门汇总、贵阳可用库存、贵阳日期审核淘汰、门店商品汇总、门店-营业日汇总、批发订单明细、全区库存查询-商品库存、商品汇总、铜仁云聚仓订货数据日常核验、安得预警（F列货品69码，用于判定临期商品“安得是否预警”） |
| 每月（2 项） | 门店销售计划、督导片区划分对照表 |

目录定义见 `cloud-functions/api/_modules.generated.js`。

## 登录与权限

| 账号 | 密码 | 角色 | 权限 |
| --- | --- | --- | --- |
| `yjccg` | `52511314` | 管理员 | 查看全部看板、导出报表、13 模块独立上传更新、历史倒查与恢复、切换仓库 |
| `yjc` | `12346` | 只读用户 | 查看全部看板、查看历史版本记录、切换仓库（无上传、恢复与导出权限） |

账号配置优先读取 `auth.json`，否则回退 `scripts/auth.default.json`，构建时生成 `_auth.generated.js` 供云函数校验。`AUTH_SECRET` 可选，未设置时由账号哈希派生，保证多实例冷启动会话一致。

## 从 GitHub 仓库到腾讯云 EdgeOne Pages 部署 SOP

本看板为纯在线版：代码与内置基础数据托管在 GitHub，腾讯云 EdgeOne Pages 负责构建、托管前端与运行云函数；13 个源文件上传后的历史数据持久化在 EdgeOne Blob（命名空间 `yjc_data_store`，与云函数同区域），**不写入 GitHub 仓库**。按下列步骤从零完成发布。

### 第 0 步：准备条件

- 一个 GitHub 账号与仓库（本例默认 `z200665918/YJC`，可用 `GITHUB_REPO` 覆盖）。
- 一个腾讯云账号（已开通 EdgeOne Pages，需实名认证）。
- 本地 Node.js 18+（本目录自带 `node.exe`，无系统 Node 时可用 `./node.exe`）。
- **可选**：一个具备该 GitHub 仓库 **Contents 读写权限** 的 Personal Access Token（PAT）。仅当需要把旧版存在 GitHub 仓库 `data/store/` 的历史数据迁移进 Blob 时才需要；日常上传/读取完全不需要。
  1. GitHub → 右上角头像 → `Settings` → `Developer settings` → `Personal access tokens` → `Tokens (classic)`（或 Fine-grained tokens）。
  2. `Generate new token` → 勾选 `repo`（Classic）或为 Fine-grained token 授予该仓库 `Contents: Read and write`。
  3. 生成后**立即复制保存**（只显示一次），需要迁移时填到 EdgeOne 的 `GITHUB_TOKEN`。

### 第 1 步：把项目代码上传到 GitHub 仓库

在项目根目录执行（首次推送；如已有远端仓库可跳过 `git init`/`remote`）：

```bash
git init
git add .
git commit -m "init: online dashboard"
git branch -M main
git remote add origin https://github.com/z200665918/YJC.git
git push -u origin main
```

注意：
- `.gitignore` 已忽略 `auth.json`、`node_modules/`、`node.exe`、`*.xlsx`、`*.zip`，**不要**用 `git add -f` 把这些文件提交进仓库。
- 账号配置由 `scripts/auth.default.json` 提供（构建时生成 `_auth.generated.js`）；如需改账号，在本地运行 `node scripts/create-auth.js --user yjccg --pass 新密码 --role admin` 更新根目录 `auth.json`，再执行 `npm run build:edgeone` 使其生效；`auth.json` 不入库。
- 以后每次改完代码，执行 `git add . && git commit -m "说明" && git push` 即可触发 EdgeOne 自动重新部署；由于历史数据存于 EdgeOne Blob，**代码更新不会影响历史数据**。

### 第 2 步：在腾讯云 EdgeOne Pages 创建项目并绑定 GitHub

1. 登录腾讯云控制台 → 搜索「EdgeOne Pages」→ 进入「Pages 服务」→ 「新建项目」。
2. 来源选择 **Git 仓库** → 授权并绑定第 1 步的 GitHub 仓库（`z200665918/YJC`），分支选 `main`。
3. 框架预设选择「其他 / 自定义」，构建配置按 `edgeone.json` 填写（多数情况会自动读取）：
   - 安装命令：`npm install`
   - 构建命令：`npm run build:edgeone`
   - 输出目录：`./dist`
   - Node 版本：`20.18.0`
4. `cloud-functions/api/[[default]].js` 会被自动识别并映射为 `/api/*` 路由，云函数超时在 `edgeone.json` 中设为 `120` 秒。

### 第 3 步：配置 EdgeOne 环境变量（关键）

在项目「设置 → 环境变量 / Environment variables」中添加：

| 变量名 | 是否必填 | 说明 |
| --- | --- | --- |
| `GITHUB_TOKEN` | 可选 | 仅用于「迁移旧数据」从原 GitHub 仓库导入历史；日常上传/读取完全不依赖 GitHub |
| `GITHUB_REPO` | 可选 | 迁移源仓库，默认 `z200665918/YJC` |
| `GITHUB_BRANCH` | 可选 | 迁移源分支，默认 `main` |
| `AUTH_SECRET` | 可选 | 会话令牌签名密钥；不填时由账号哈希派生，多实例冷启动一致。建议设为一个固定随机串 |
| `LEMON_AGI_TOKEN` | 可选 | 乐檬 AGI 个人访问令牌（`pt_` 开头，乐檬零售后台 → 档案 → 用户中心 → 用户 → 用户令牌管理）。配置后看板「乐檬数据」页签可搜索 Ability、读取 OpenAPI 文档并在线调用；本地预览写入项目根目录 `.env.local`（已 gitignore），线上配在本表环境变量，切勿写入仓库或前端代码 |
| `LEMON_AGI_MCP_URL` | 可选 | 乐檬 AGI MCP 地址，默认 `https://cloud.nhsoft.cn/agi/mcp` |
| `INGEST_TOKEN` | 可选 | 通道 A 自动更新服务间令牌（`X-Ingest-Token`）；配置后 GitHub Actions / 脚本可用令牌触发，不再依赖管理员登录态。不配置时管理员登录后仍可在面板或通过账号登录触发 |
| `FEISHU_WEBHOOK` | 可选 | 飞书机器人 Webhook，自动更新失败时推送告警（成功/失败明细同时写入运行记录与页面「最近自动更新记录」） |

保存后触发一次重新部署（或等待 Git 推送自动部署）。

### 第 4 步：验证部署

1. 打开 EdgeOne 分配的域名，应出现登录页（微信内打开会显示「请在浏览器中打开」引导）。
2. 用 `yjccg / 52511314`（管理员）登录 → 选择仓库 → 应能进入看板。
3. 访问 `https://<你的域名>/api/health`，返回 `storage: "edgeone-blob", blobRead: "ok"` 表示 Blob 持久化已生效（首次请求会自动创建 `yjc_data_store` 命名空间）。
4. 点击右上角「数据上传与历史」→ 选择某模块上传一个 Excel → 确认提示“历史版本已自动保存”→ 页面自动同步看板数据；切到「历史版本倒查」可查看/预览/恢复。如需保留此前 GitHub 中的历史数据，先配置 `GITHUB_TOKEN` 并点击「迁移旧数据」。
5. 用 `yjc / 12346`（只读）登录，确认上传/恢复按钮不可用，仅可查看与导出。

### 部署方式说明

线上部署统一走 **EdgeOne Pages 自带的 GitHub 集成**：推送到 `main` 后约 1~2 分钟自动构建并发布，无需额外配置。

原 `.github/workflows/deploy-edgeone.yml`（用 `edgeone pages deploy` 做 CLI 直传部署）已移除：本项目为 Git 关联型项目，CLI 上传（Provider=Upload）创建的部署会被 EdgeOne 判定为 `Failed`（日志中 `CreatePagesDeployment` 成功但 `DeployStatus` 最终 Failed），与 EdgeOne 自带构建重复且无法成功。本地如需手动预览构建产物，可用 `npm run build:edgeone`。

### 常见问题

- **上传后看板未更新**：确认 `/api/health` 的 `blobRead: "ok"`；若使用了旧版代码，请重新部署本包。旧 GitHub 历史数据需点击「迁移旧数据」导入。
- **上传报 413 超过 32MB**：单模块解析后 JSON 上限 32MB，请精简表格列/行后重试。
- **微信内打开被拦截**：页面已内置微信 UA 引导，按提示点右上角「···」→「在浏览器中打开」。
- **登录失效 / 反复回到登录页**：检查 `AUTH_SECRET` 是否稳定、浏览器是否禁用了 Cookie；令牌同时支持 HttpOnly Cookie 与 `Authorization: Bearer`，会话有效期 12 小时。

## API

| 路径 | 说明 |
| --- | --- |
| `GET /api/health` | 健康检查（`storage: "edgeone-blob"`、`blobRead: "ok"`） |
| `GET /api/session` | 返回当前登录用户与 `authRequired` |
| `POST /api/login` / `POST /api/logout` | 登录签发会话令牌 / 退出 |
| `GET /api/diag` | 登录后逐模块回读当前快照，定位「上传成功但看板仍显示旧数据」 |
| `GET /api/modules` | 13 模块上传状态与历史数量（`warehouse`） |
| `GET /api/history` | 某模块历史版本列表（`warehouse`、`module`） |
| `GET /api/snapshot` | 读取某历史版本内容（`warehouse`、`module`、`ts`） |
| `POST /api/upload` | 管理员上传并更新单模块（自动保存历史） |
| `POST /api/blob/upload-url` | 大文件链路：获取 Blob 预签名 PUT 地址 |
| `POST /api/blob/commit` | 大文件链路：提交暂存对象，后台解析入库 |
| `POST /api/staging/chunk` / `POST /api/staging/commit` | 兼容旧版：原文件分片暂存（Blob 存储） |
| `GET /api/staging/status` | 查询上传任务进度（`uploadId`、`warehouse`、`module`） |
| `POST /api/restore` | 管理员恢复某历史版本（生成新当前版本） |
| `POST /api/migrate-from-github` | 管理员一次性迁移旧 GitHub `data/store/` 历史（需 `GITHUB_TOKEN`） |
| `GET /api/dashboard` | 配送计划数据 |
| `GET /api/store-analysis` | 门店经营分析 |
| `GET /api/shortage` | 缺货与预警数据 |
| `GET /api/inventory-analysis` | 库存结构分析 |
| `GET /api/supplier-stock` | 供应商备货计划 |
| `GET /api/delivery-margin` | 配送毛利率排名（轻量摘要） |
| `GET /api/hub-summary` | 大厅卡片摘要 |
| `GET /api/export-supplier-stock` | 按筛选供应商导出 ZIP（管理员） |
| `GET /api/export-warning/expiry` | 临期商品预警 Excel（管理员） |
| `GET /api/export-warning/slow` | 滞销商品预警 Excel（管理员） |
| `GET /api/agi/status` | 乐檬 AGI 是否已配置令牌（登录后） |
| `GET /api/agi/abilities` | 搜索乐檬 AGI Ability（`keyword`、`app_code`、`method`、`tag_path`、`page`、`size`，登录后） |
| `GET /api/agi/ability` | 读取指定 Ability 的 OpenAPI 文档（`ability_code`、`version`，登录后） |
| `POST /api/agi/call` | 调用 Ability（`{ability_code, method, query, body}`，仅 GET/POST；登录后） |
| `GET /api/ingest/modules` | 通道 A 各模块接入状态（ready / deferred / not-connected） |
| `POST /api/ingest/pull` | 触发乐檬 AGI 自动取数入库（`{warehouse, module, date, force, dryRun}`；`X-Ingest-Token` 或管理员登录态） |
| `GET /api/ingest/status` | 自动更新运行记录与各模块最近一次结果（`warehouse`、`limit`；登录后或 `X-Ingest-Token`） |
| `POST /api/ingest/dataset` | 直接推送结构化数据入库（`X-Ingest-Token`，供外部脚本调用） |
| `GET /api/live/reports` | 读取「实时经营看板」通道 C 报表（`warehouse`） |
| `POST /api/live/pull` | 触发通道 C 实时经营报表刷新（`{warehouse, date, days, sections, dryRun}`；鉴权同 `/api/ingest/pull`） |

> 参数错误返回 `400`，资源不存在返回 `404`，权限不足返回 `403`，云端异常返回 `500`。

## 乐檬 AGI 自动更新（通道 A）

服务端直连乐檬 AGI REST 网关（`https://cloud.nhsoft.cn/agi/api/<ability_code>`，令牌 `LEMON_AGI_TOKEN` 仅存 EdgeOne 环境变量，当前授权铜仁账套）取数 → 规范化 → 校验 → 幂等（内容未变跳过）→ 写快照并切 current → 回读校验失败自动回滚 → 写运行记录/飞书告警。

- **已接入 5 个日频模块**：`dept-summary`（部门汇总）、`store-business-daily`（门店-营业日汇总）、`store-goods`（门店商品汇总）、`goods-summary`（商品汇总，配送毛利 `transferprofit.find`，`unit_type=基本单位`）、`abc-analysis`（ABC分析，`abcanalysis.find`，20 店一批串行 + 流式解析 + 429 退避重试，实测 12 月全月 75s / 13.7 万行）。
- **其余 8 个模块**取数器已实现但暂缓自动同步（网关限流超时 / 无数据 / 口径待确认 / 无权限 / 凭证不在账套），逐项原因见 `cloud-functions/api/_ingest.registry.js` 与 `docs/lemeng-agi-report-mapping.json`；`order-check`、`guiyang-audit`、`ande-warning`、`store-sales-plan`、`supervisor-areas`、`guiyang-stock`、`wholesale-orders`、`region-stock` 继续人工上传。
- **每日定时**：`.github/workflows/daily-ingest.yml` 已启用 cron，每日北京时间 08:30 / 13:30 自动同步；也可在仓库 Actions 页面手动触发（支持 `module` / `force` / `dry_run`）。触发前需在 GitHub 仓库 Secrets 配置下列之一：
  - `INGEST_TOKEN`（推荐，需与 EdgeOne 环境变量 `INGEST_TOKEN` 一致）；
  - `DASHBOARD_USER` + `DASHBOARD_PASS`（管理员账号，站点未配置 `INGEST_TOKEN` 时走登录换取令牌，效果等同页面「从乐檬AGI同步」）。
  - 可选 `DASHBOARD_BASE_URL`（默认 `https://yjc.bot.cd`）。
- **页面**：「数据上传与历史 → 乐檬 AGI 自动更新」显示各模块接入状态、最近自动更新记录（成功/跳过/失败与耗时），管理员可点击「从乐檬AGI同步」立即触发并自动刷新看板。
- **校验防呆**：缺必填列 / 行数低于下限 / 日期非法 / 月内行数骤降超阈值 → 拒绝切版本并保留旧版；跨月新周期与月内累计增长只告警不拒绝（月累计数据行数在月初天然小于上月全月）。
- **本地试用**：`node scripts/test-ingest.mjs`（入库链路单测）、`node scripts/ingest-run.js`（对站点触发一次同步，需 `BASE_URL` + `INGEST_TOKEN` 或管理员账号）。重庆账套当前令牌未授权，自动同步会明确报错并提示人工上传。

## 实时经营看板（通道 C）

与通道 A 的 13 张上传源表快照完全隔离，`cloud-functions/api/_live-reports.js` 串行直调当前令牌已实测可用的乐檬 AGI 报表接口，结果写入独立 `data/store/<wh>/live-report.json`（约 140KB / 15~20s），前端「实时经营」标签页展示，管理员可点「立即拉取」刷新。

- **9 个板块**：门店营业与毛利、日销与会员经营、零售商品销售排行（含退货异常 TOP20）、单品配销与经营率、客单与会员消费、促销让利效果、要货-发货履约跟踪（含发货异常明细）、供应商商品销售、批发订单实时明细。
- **定时刷新**：随 `daily-ingest.yml` 每次全量运行后自动刷新；手动触发时将 `live_only` 设为 `true` 可只刷新通道 C（不改动通道 A 的任何模块版本）。
- **口径说明**：当日实时口径，要货「未全部发货」包含待发与在途；批发订单明细为新口径参考，不替代人工上传的源《批发订单明细》。
- 能力盘点与无法直接获取的 8 个源表清单见 `docs/realtime-capability-summary.md`、`docs/deferred-modules-checklist.md`。

## 数据维护

`看板数据.xlsx` / `缺货看板数据.xlsx` 为用户维护的权威数据源，构建与部署脚本不会修改或清空这两个工作簿。看板内置基础数据统一来自 `data/*.json`；日常数据更新通过页面「数据上传与历史」按 13 个模块独立上传完成，历史数据存于 EdgeOne Blob，代码更新不影响历史数据。

## GitHub Actions

- `.github/workflows/validate.yml`：校验数据、JSON↔JS 一致性、云函数语法与构建产物。
- `.github/workflows/daily-ingest.yml`：每日 08:30 / 13:30（北京时间）调用 `/api/ingest/pull` 自动同步乐檬 AGI 数据（可用 `INGEST_TOKEN` 或 `DASHBOARD_USER/PASS`）。
- 部署不需要 Actions：推送到 `main` 后由 EdgeOne Pages 的 GitHub 集成自动构建发布。

## 目录说明

- `index.html` — 前端单页应用
- `cloud-functions/api/[[default]].js` — EdgeOne Pages 在线唯一后端
- `cloud-functions/api/_lemon-agi.js` — 乐檬 AGI MCP 客户端（搜索 Ability / 读取 OpenAPI 文档 / 调用接口，令牌仅从环境变量读取）
- `cloud-functions/api/_modules.generated.js` — 13 个独立上传模块与仓库目录
- `cloud-functions/api/_auth.generated.js` — 登录校验配置
- `edgeone.json` — EdgeOne Pages 构建与云函数配置
- `scripts/build-edgeone.js` — 构建 `dist/` 与预生成导出文件
- `data/` — 内置看板数据（JSON 为权威数据源）
- `lib/exports.js` — 构建阶段共用的 Excel 导出逻辑
- `lib/zip.js` — 轻量 ZIP 打包器
- `.github/workflows/` — GitHub Actions 校验与部署流程

## 安全

- `auth.json` 含账号密码哈希，已加入 `.gitignore`；发布包不含明文凭据文件，改由 `scripts/auth.default.json` 生成 `_auth.generated.js`。
- 上传与恢复接口需管理员会话令牌，只读账号返回 403；所有写操作经由 Blob 原子提交（manifest 锁 + 回读校验），可追溯上传人、时间与版本号。
