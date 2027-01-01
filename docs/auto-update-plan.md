# 乐檬 AGI 自动更新数据方案（草案 v0.1）

> 目标：用乐檬 AGI 提供的**接口**（而非人工导出文件）自动获取每日数据，按上传文件同一套「解析 → 校验 → 分片暂存 → commit → manifest 切换」链路入库，做到无人值守更新看板。
> 本文所有“已验证”结论均来自本仓库现有代码/真实文件；标 **待确认** 的部分必须由你提供或由接口实测后才能落地，**不作假设性实现**。
>
> 编写时基线：`main` @ `6a2d2da`（2026-12-30）。

---

## 0. 现状底座（已验证）

| 能力 | 位置 | 说明 |
|---|---|---|
| 模块清单（13 个） | `cloud-functions/api/_modules.generated.js` | abc-analysis、dept-summary、guiyang-stock、guiyang-audit、store-goods、store-business-daily、wholesale-orders、region-stock、goods-summary、order-check、ande-warning、store-sales-plan、supervisor-areas |
| 仓库 | 同上（`WAREHOUSES`） | `tongren`（铜仁云聚仓）、`chongqing`（重庆云聚仓） |
| 模块 → 派生看板 | `_warehouse.js` `MODULE_OF` | dashboard←store-business-daily+dept-summary+supervisor-areas；store-analysis←abc-analysis+region-stock+store-goods+supervisor-areas+store-business-daily；shortage←order-check+guiyang-stock+guiyang-audit+wholesale-orders+goods-summary+ande-warning；inventory-analysis←order-check+goods-summary；supplier-stock←order-check；product-lifecycle←order-check |
| 上传入库 | `cloud-functions/api/[[default]].js` | 小文件 `/api/upload`（multipart）；大文件分片直传（`fileStamp` 生成 `ts`）；`commitManifest` 写 manifest 并切 `current`；前端轮询 `/api/modules` 的 `current.ts` 确认切换成功 |
| 缓存穿透 | `[[default]].js` + 前端 `FORCE_FRESH` | 请求带 `fresh=1` 时跳过 manifest 8s 短缓存与 `HUB_SUMMARY_CACHE` |
| 乐檬 AGI 客户端 | `cloud-functions/api/_lemon-agi.js` | 已实现 MCP（Streamable HTTP）客户端：`agiSearch` / `agiDocument` / `agiInvoke`，令牌只从环境变量 `LEMON_AGI_TOKEN` 读取，默认 MCP 地址 `https://cloud.nhsoft.cn/agi/mcp`，超时 60s，支持 SSE 与 JSON 两种响应 |
| 前端一次性加载 | `index.html` | 首屏 3 路小数据 + 串行预取，`fresh=1` 全量刷新链路已就绪 |

**结论**：入库链路（分片、manifest、版本回溯、缓存失效）已经完整，自动更新**不需要重造入库**，只需要一个「定时任务 → 取文件 → 调上传」的搬运层 + 校验/告警。

---

## 1. 文件名 → 模块 / Sheet 映射表

### 1.1 已验证的 Sheet 依赖（解析器真实读取）

| 模块 key | 需要的 Sheet（真实正则/名称） | 表头行 | 依据 |
|---|---|---|---|
| `order-check` | `1、自动订货表-底表`（必需）；`商品档案表`；`基础数据-当日库存表-日更新`；`新品明细表`；`淘汰明细表`；`滞销促销情况-根据促销更新`；`基础数据-日均配送量-日更新` | 底表第 2 行（0 基 1）；档案表第 1 行 | `_warehouse.js` L382/424/557/1020/1117/1124/1127/203 |
| `store-business-daily` | `/工作表0|营业日|门店-营业日/` | 第 3 行（0 基 2） | L457 |
| `dept-summary` | `/工作表0|部门汇总/` | 第 3 行（0 基 2） | L489 |
| `supervisor-areas` | `/片区|督导/` | 第 1 行 | L449 |
| `region-stock` | `/工作表0|库存查询/` | 第 3 行（0 基 2） | L836 |
| `store-goods` | `/工作表0|门店商品汇总/` | 第 3 行（0 基 2） | L837 |
| `abc-analysis` | `/^data$|ABC分析/` | 第 3 行（0 基 2） | L838 |
| `guiyang-stock` | `/贵阳可用库存/`、`/工作表0/` | 第 1 行 | L1031 |
| `guiyang-audit` | `/日期审核淘汰/` | 第 1 行 | L1089 |
| `wholesale-orders` | `/批发订单明细/` | 第 3 行（0 基 2） | L1095 |
| `ande-warning` | `/PC库存|安得|工作表/`，取 F 列「货品69码」 | 第 1 行 | L184 |
| `goods-summary` | 商品汇总（进销存） | **待确认** | 仅被 inventory-analysis 使用，具体 Sheet 名未在代码中固定 |
| `store-sales-plan` | 门店月度销售计划 | **待确认** | 当前派生链路未见直接读取 |

> 解析器普遍采用「**按表头名找列 + 找不到再用固定列号兜底**」的方式（`col(header, 名称, 列号)`），因此列顺序变化不会炸；但 **Sheet 名匹配失败会直接返回 null（该看板退回内置快照）**，这是自动更新最需要防的失败点。

### 1.2 文件名匹配规则（建议实现）

真实文件样例（本机实测）：
- `铜仁云聚仓订货数据日常核验-1230_releast.xlsm`（44.5MB，order-check）
- `12.25预警.xlsx`（ande-warning）
- 目录形如 `…/采购到货情况跟进/12月/12-30/数据看板/`

建议用一个「命名规则表 + 结构兜底」两级匹配：

| 模块 | 文件名正则（建议） | 说明 |
|---|---|---|
| `order-check` | `/(?:铜仁|重庆)?云聚仓?订货数据日常核验[-_ ]?\d{2,4}(?:[-_]releast|[-_]release)?\.xls[xm]$/i` | 必须同时含「订货数据日常核验」；`-1230_releast` 为日期+发布标记 |
| `ande-warning` | `/^\d{1,2}[.\-]\d{1,2}\s*预警\.xlsx?$/i` 或含「安得」「预警」 | |
| `store-business-daily` | `/门店[-_]?营业日/` 或含「营业日汇总」 | 待你确认导出名 |
| `dept-summary` | `/部门汇总/` | |
| `supervisor-areas` | `/督导.*片区|片区.*对照/` | |
| `region-stock` | `/全区库存|库存查询/` | |
| `store-goods` | `/门店商品汇总/` | |
| `abc-analysis` | `/ABC分析|^data\.xlsx?$/i` | |
| `guiyang-stock` | `/贵阳.*(可用)?库存/` | |
| `guiyang-audit` | `/贵阳.*(日期)?审核.*淘汰/` | |
| `wholesale-orders` | `/批发订单明细/` | |
| `goods-summary` | `/商品汇总/` | 待确认 |
| `store-sales-plan` | `/门店.*销售计划/` | 待确认（月频） |

**日期提取**：优先取文件名里的 `MMDD`/`YYYYMMDD`，其次取父目录 `12-30` 形式；补当年年份；若日期 = 未来 或 早于今天 7 天 → 拒绝入库并告警。

**匹配不到时的策略（重要）**：
1. **文件名不匹配 → 用结构兜底**：解压读取 sheet 名 + 第 1~3 行表头，命中 1.1 表中该模块的关键 Sheet 与关键列（如 `商品编码/商品名称/贵铜配ABC`）即认定模块；
2. 仍然不唯一 → **不入库、不切版本**，写入 `ingest-runs` 记录并告警，附上前 10 个 sheet 名与表头，人工确认后补一条映射规则；
3. 绝不「猜一个最近的模块」——错模块会污染看板且难以发现。

---

## 2. 拉取流程

### 2.1 触发方式：推荐 GitHub Actions cron（备选 EdgeOne 定时云函数）

| 方案 | 优点 | 缺点 | 结论 |
|---|---|---|---|
| **GitHub Actions cron** | 仓库已在 GitHub；secrets 管理成熟；失败有邮件/状态页；可手动 `workflow_dispatch` 补跑；不占云函数内存 | 定时有 ±数分钟抖动；需能访问你的接口 | **推荐** |
| EdgeOne 定时云函数 | 与部署同域、可直接写 blob store | **本项目未见 EdgeOne 定时触发器配置**（`edgeone.json` 只有函数目录），是否支持需在控制台确认；超时/内存限制未知 | 备选，待确认 |

> 假设：EdgeOne Pages 控制台**可能不支持**原生 cron——这是**待你确认项**，不作为方案前提。

### 2.2 频率与时点
- 每日 **1 次**，建议 `08:30`（数据源出数后）与 `13:30`（补跑）；时区 `Asia/Shanghai`（GH cron 用 UTC：`30 0 * * *`、`30 5 * * *`）。
- 月频模块（`store-sales-plan`、`supervisor-areas`）：每月 1 日与 15 日各试一次，取不到就跳过（不算失败）。
- 每小时不轮询，避免限流与内存峰值。

### 2.3 幂等（同一天重复拉取不产生新版本）
现状：`ts` 是**上传时间戳**，同一天重复上传必然产生新版本。
建议新增（小改动，集中在 upload/manifest 层）：
1. 入库前算 `sha256(file)`，把 `contentHash` 写进 manifest 的 `modules[key].current`；
2. 若 `current.contentHash === 新文件 hash` 且 `current.dataDate === 目标日期` → **直接返回 `skipped`**，不写快照、不切版本；
3. 定时任务侧再做一层：`/api/modules` 里 `current.dataDate + contentHash` 与本地记录一致则跳过下载（省流量）。

### 2.4 断点 / 重试 / 并发
- 每个模块独立任务，失败重试 2 次（指数退避 30s/90s），仍失败 → 记 `failed` 并告警，**不影响其它模块**。
- **严格串行**（并发=1），单个大文件（order-check 40MB+）期间不并行其它模块——与前端 `prefetchAllDatasets` 的低并发策略一致，避免再次出现内存峰值 502。
- 断点：分片直传本身可续（沿用现有分片 ts + chunk 校验）；下载侧按 HTTP Range 续传（若接口支持，待确认）。
- 单次运行总预算建议 ≤ 8 分钟，超时则中断并告警。

---

## 3. 入库流程（复用现有链路）

```
定时任务
  └─ 1. 列表/下载（乐檬 AGI）→ 落到临时目录（或直接内存流）
  └─ 2. 识别模块（文件名 → 结构兜底）→ 校验（见 §4）
  └─ 3. 调站内接口 POST /api/upload（multipart: warehouse,key,file）
        · 小文件（< 8MB）：一次 multipart
        · 大文件：走现有分片直传（fileStamp ts + chunk + assemble）
  └─ 4. 服务端：解析 → 行数/关键列校验 → 分片暂存快照 → commitManifest → 切 current
  └─ 5. 前端失效：任务完成后调用 GET /api/modules?warehouse=..&fresh=1 触发一次穿透
        （或直接提示用户刷新；页面已有的 fresh=1 会在“上传成功”链路自动生效）
```

**需要新增的接口（建议，最小集）**：
| 接口 | 作用 | 鉴权 |
|---|---|---|
| `POST /api/ingest/run`（或直接复用 `/api/upload` + Header `X-Ingest-Token`） | 供定时任务上传文件；**不必新建上传逻辑**，给现有 upload 加一个服务间令牌校验即可 | `INGEST_TOKEN`（仅服务端） |
| `GET /api/ingest/status?warehouse=&days=7` | 返回最近运行记录（模块、日期、结果、耗时、行数、错误） | 管理员会话或 `INGEST_TOKEN` |

> 前端无需新增接口：`/api/modules`、`/api/dashboard`、`fresh=1` 已满足“刷新即最新”。

---

## 4. 数据校验与防呆

入库前（定时任务侧）与入库时（服务端侧）**双重校验**，任一失败即**不切版本**（旧版继续服务）：

| 校验 | 规则 | 失败动作 |
|---|---|---|
| 可解析性 | 能被现有 xlsx 解析器打开，sheet 数 ≥ 1 | 拒绝 + 告警 |
| 关键 Sheet | 命中 §1.1 中该模块必需 Sheet | 拒绝 + 告警（附 sheet 列表） |
| 关键列 | 必需列存在（如 order-check：`商品编码/商品名称/贵铜配ABC/是否新品/供应商`） | 拒绝 + 告警 |
| 行数下限 | 按模块基线（示例：order-check ≥ 3000、store-business-daily ≥ 500、region-stock ≥ 3000、ande-warning ≥ 1） | 拒绝 |
| 日期 | 文件日期 = 目标日期；不得为未来；不得早于今天 7 天 | 拒绝 |
| 环比阈值 | 与上一版 `rowCount` 比较：变化 > ±30% → **告警但仍入库**（可能是真实波动）；> ±60% → **拒绝** | 拒绝/告警 |
| 汇总勾稽（可选） | 配送金额合计、库存金额合计与上一版差异 > ±50% → 告警 | 告警 |

失败行为优先级：**宁可当天不更新，也不要把错数据推上看板**。所有拒绝都会在 `ingest-runs` 与 `/api/ingest/status` 留下证据（含前 5 行样本、sheet 名、错误码）。

---

## 5. 告警与可观测

| 通道 | 可行性 | 说明 |
|---|---|---|
| **飞书机器人 Webhook** | 推荐（最轻） | 只需 `FEISHU_WEBHOOK` 环境变量；失败/成功摘要卡片 |
| 企业微信群机器人 | 可选 | 同样 webhook 方式 |
| 邮件 | 可选 | GitHub Actions 自带失败邮件；或接 SMTP/Resend |
| 页面内提示 | 已有 | 「数据上传与历史」可展示最近运行记录 |

**建议实现**：
- 每次运行写 `data/store/<wh>/ingest-runs.json`（保留最近 90 条：`{ts, module, dataDate, result, rows, bytes, durationMs, error, contentHash}`）。
- `GET /api/ingest/status` 读出并渲染到「数据上传与历史 → 运行记录」页签。
- 告警内容模板：`[云聚仓看板] 自动更新失败 · 模块=order-check · 日期=1230 · 原因=关键列缺失(供应商) · 已保留旧版`。
- 成功也发一条（每日 1 条，避免刷屏）：`已更新 6 个模块 · 最大行数 4384 · 用时 3m12s`。

---

## 6. 安全

- **令牌只存服务端**：`LEMON_AGI_TOKEN`（已存在）、`INGEST_TOKEN`（新增）、`FEISHU_WEBHOOK`（新增）都放 EdgeOne 环境变量 / GitHub Secrets，**绝不下发前端**（现有 `_lemon-agi.js` 已是这个模式：只由云函数读取）。
- **最小权限**：AGI 令牌只申请“读取报表/文件下载”所需 Ability；`INGEST_TOKEN` 只允许调用上传与状态接口，不能读用户数据。
- **服务端代理**：前端永远不直连乐檬接口；所有调用经 `/api/*` 服务端转发，顺带做参数白名单与日志。
- **IP 白名单 / 出口固定**：GitHub Actions 出口 IP 不固定；若乐檬要求白名单，需改用固定出口（自建小机 / Cloudflare Worker）或让对方按令牌放行——**待确认**。
- 令牌轮换：建议 90 天轮换一次；401/403 时告警并保留旧版本继续服务。

---

## 7. 分阶段落地

| 阶段 | 内容 | 验收标准 |
|---|---|---|
| **P0（最快见效，1~2 天）** | 只做 `order-check`（覆盖 库存结构/备货/新品淘汰/缺货主数据）+ 手动触发接口 `POST /api/ingest/run?module=order-check&date=YYYYMMDD`（带 `INGEST_TOKEN`）+ 校验 + 飞书告警 | 手动触发一次：`/api/modules` 的 `current.ts` 变化且 `rowCount` 合理；看板 `fresh=1` 后数据变化；校验失败时版本不变且有告警 |
| **P1（3~5 天）** | GitHub Actions 每日 cron（串行 6 个日频模块）+ 幂等（contentHash）+ `ingest-runs` 记录 + `/api/ingest/status` | 连续 3 天无人值守成功；重复触发同一天同文件返回 `skipped`；单模块失败不影响其它模块 |
| **P2（1 周）** | 「数据上传与历史」增加运行记录页签 + 数据健康卡（各模块最近更新时间/行数/状态）；月频模块；环比阈值调优 | 页面可自查“今天有没有更新”；异常能在页面看到原因 |
| **P3（可选）** | 若接口能直接给结构化数据（非文件），再评估「免文件直入」——但这会绕开会话/表头约定，风险高，**建议仍走文件形态** | — |

---

## 8. 需要你提供的信息清单（缺一不可）

1. **接口形态**：是「按报表/Ability 返回文件流」还是「返回下载链接」还是「分页 JSON 列表」？
2. **Ability 编码 / 接口路径**：13 个模块分别对应哪个 ability_code 或 path（可先用 `/api/agi/search` 搜，但最终要你确认映射）。
3. **鉴权方式**：MCP 个人访问令牌（现有 `Authorization: Bearer`）是否足够？是否有应用级 AppKey/Secret？
4. **日期参数语义**：按 `dataDate` 还是 `bizDate`？返回的是“当天快照”还是“区间报表”？
5. **返回文件的命名与格式**：是否与人工导出完全一致（xlsm/xlsx、sheet 名一致）？是否可能返回 CSV/JSON？
6. **限流规则**：QPS/日调用上限；单个文件大小上限；单次请求超时。
7. **IP 白名单**：是否需要？若需要，我方出口如何备案。
8. **时区与出数时间**：每天几点后当天数据才完整（决定 cron 时点）。
9. **是否可获取历史日期**（补数能力）与历史保留天数。
10. **失败语义**：接口忙时返回什么（429/5xx/业务码），可否重试。

---

## 9. 假设与风险

| 项 | 说明 |
|---|---|
| 假设 1 | 乐檬 AGI 返回的文件与人工导出**结构一致**（sheet 名/表头一致）。若不一致，需要增加“列名映射层”，工作量 +2~3 天。 |
| 假设 2 | 接口可拉取到 **order-check 这类 40MB+ 的文件**；若只给分页 JSON，需要改成“服务端拼装 xlsx”，风险与工作量显著上升。 |
| 风险 1 | 定时任务与人工上传并发 → 用 `INGEST_TOKEN` + 模块级锁（manifest 写入前检查 `current.ts` 是否在 60s 内变化）。 |
| 风险 2 | 大文件解析内存峰值 → 已通过串行 + 分片直传规避；若同时触发前端全量刷新（`fresh=1`）可能叠加，建议自动更新完成后**延迟 30s** 再触发刷新。 |
| 风险 3 | Sheet 名调整导致解析 null 而静默退回内置快照 → 由 §4 关键 Sheet 校验拦截并告警，避免“看起来正常其实是旧数据”。 |
| 风险 4 | EdgeOne 是否支持 cron 未确认 → 默认走 GitHub Actions，EdgeOne 定时仅作增强。 |
| 风险 5 | 接口令牌过期 → 告警 + 保留旧版；建议 90 天轮换并做到期提醒。 |

---

## 10. 附录：建议的实现落点（不改现有语义）

- `cloud-functions/api/_ingest.js`（新）：模块识别（文件名正则 + 结构兜底）、校验、串行队列。
- `cloud-functions/api/[[default]].js`：新增 `/api/ingest/run`、`/api/ingest/status` 两个路由，内部复用现有 upload/commit 逻辑。
- `.github/workflows/daily-ingest.yml`（新）：cron + `workflow_dispatch`，调用部署域名上的 `/api/ingest/run`。
- 前端：仅在「数据上传与历史」增加“最近运行记录”展示（复用 `/api/ingest/status`）。


---

## 11. 实施结果（2026-12-31，通道 A 已上线）

以**服务端直连乐檬 AGI REST 网关**（`https://cloud.nhsoft.cn/agi/api/<ability_code>`，令牌 `LEMON_AGI_TOKEN`，仅授权铜仁账套）实现「取数 → 校验 → 写快照 → 切版本 → 回读校验 → 回滚保护」全链路，不需要文件形态、不需要人工上传。

| 模块 | 状态 | 接口 / 说明 | 线上实测 |
|---|---|---|---|
| `store-business-daily` | 已接入 | `nhsoft.report.ai.itemtransfer.find`（branch+audit_date，本月 1 日~当日） | 791 行，3 秒内 |
| `dept-summary` | 已接入 | `nhsoft.report.ai.categorydistribution.find`（department，中心 666，金额取反） | 8 行，3 秒内 |
| `store-goods` | 已接入 | `nhsoft.report.ai.itemtransfer.find`（branch+item） | 54,692 行，约 28 秒（云端） |
| `abc-analysis` | 仍人工上传 | `nhsoft.report.ai.abcanalysis.find` 单次返回约 120MB（13.6 万行 × 34 字段），本地 55 秒、**线上 110 秒仍未下载完**（超 120 秒函数上限）；取数器 `fetchAbc` 已保留，后续可改分批暂存后启用 | 实测超时 |
| 其余 9 个 | 仍人工上传 | 见 `_ingest.registry.js` 各模块 `note`（库存按店分页总量过大、口径待核对或暂缓） | — |

**关键实现点**

- `_ingest.registry.js`：模块注册表，`headerRow: 2` 让接口快照表头落在第 2 行，sheet 名沿用「部门汇总 / 营业日汇总 / 门店商品汇总」，与 `_warehouse.js` 的 `sheetWithHeader(snap, 2, …)` 完全对齐。
- `_lemeng-sync.js`：取数器；ABC 与门店商品汇总用流式逐行解析（不整包 `JSON.parse`），512MB 堆内可跑 ABC 全量。
- `_ingest.js`：规范化/必填列/行数下限/日期合法性/环比阈值/幂等；版本 ts 采用 `YYYYMMDD_HHmmss`（与人工上传一致，`loadBundle` 按 ts 前 8 位识别当日版本）。
- `[[default]].js`：`/api/ingest/{dataset,pull,status,modules}`；鉴权 `X-Ingest-Token`（`INGEST_TOKEN`）或管理员登录态；未配置 `INGEST_TOKEN` 时管理员可在面板触发。
- 前端「数据上传与历史」新增「乐檬 AGI 自动更新」状态条与「从乐檬AGI同步」按钮（管理员可用，逐模块请求，完成后自动刷新看板）。
- 触发：面板按钮 / `.github/workflows/daily-ingest.yml`（手动触发，cron 注释待启用）/ 本地 `node scripts/ingest-run.js`（需站点配置 `INGEST_TOKEN`）。
- 已验证：同步后 `/api/dashboard?warehouse=tongren&fresh=1` 的 `sourceFiles` 显示 `乐檬门店营业日_2026-12-31.json / 乐檬部门汇总_2026-12-31.json`，部门合计与营业日合计均为 681.29 万，口径一致。
- 警告：重庆账套（`chongqing`）当前令牌未授权，自动同步会明确报错并提示人工上传。

---

## 12. 实施结果（2027-01-01，按映射补全全部取数器）

以 `docs/lemeng-agi-report-mapping.json` 为准，从线上 AGI 563 个 Ability 中逐接口实测并补全取数器。

| 模块 | 状态 | 接口 / 说明 |
|---|---|---|
| `dept-summary` / `store-business-daily` / `store-goods` | 已接入 | 沿用 `categorydistribution.find` / `itemtransfer.find` |
| `goods-summary` | **新增已接入** | `nhsoft.report.ai.transferprofit.find`（`query_type=summary, summary_types=["item"]`），与源《商品汇总》毛利率/配送金额逐项一致；4,518 行，双并发分页 |
| `abc-analysis` / `region-stock` / `guiyang-stock` / `guiyang-audit` / `wholesale-orders` / `store-sales-plan` / `supervisor-areas` / `ande-warning` | 取数器已实现、暂缓自动同步 | 逐项原因见 `_ingest.registry.js` 的 `deferredReason` 与映射清单（超时 / 数据量为源表 18 倍 / 当前账套 0 行 / 403 无权限 / 缺安得标记） |
| `order-check` | 人工上传 | 通道 B 二次加工表，无单一等价 JSON |

**新增能力**

- `_lemeng-sync.js`：12 个取数器，统一 `{ header, data, filename }`；`pagedFetch` 双并发分页（网关 >2 并发返回 429）；`monthWindow` 支持 `options.days` / `options.start,end` 自定义窗口；`options.batchIndex / maxPages / clientFids / storehouseNums / stateCodes` 用于按需试取暂缓模块。
- `_ingest.registry.js`：13 个模块全部填入实际 `ability_code`，并校正 `sheetName` / `headerRow` 与 `_warehouse.js` 的 `sheetWithHeader` 正则完全一致（如 `region-stock` 用「库存查询」@2、`goods-summary` 用「商品汇总」@2、`wholesale-orders` 用「批发订单明细」@2）。
- `_ingest.js`：`force` 允许授权调用方按需试取已实现取数器的暂缓模块，仍受必填列 / 行数下限 / 日期 / 环比闸门保护。
- `[[default]].js`：`POST /api/ingest/pull` 支持 `{ module, date, force, dryRun, options }`。

---

## 13. 实施结果（2027-01-01 下午，自动更新闭环加固 + 待部署）

**看板当前状态（分析结论）**

- 线上 `yjc.bot.cd` 运行 `12591da`：通道 A `ready=3`（dept-summary / store-business-daily / store-goods），`goods-summary` 仍为 12-31 13:55 人工上传版本；本地 `8500115` 已补全 12 个取数器并让 `goods-summary` 进入 ready（`ready=4`），但 `github.com` 出网仍不通（代理 502 / 直连超时，`api.github.com` 正常），**本地领先 origin 1 个提交，未部署**。
- 线上 13 模块现状：9 个有当前版本（其中 3 个由 AGI 自动同步、6 个人工上传），4 个从未上传（ande-warning、store-sales-plan、supervisor-areas + 空）→ 见下表。
- 已排查的自动更新隐患（本次修复）：① 跨月/月内累计增长行数环比会误拒（store-business-daily 单日仅 13~44 行、月累计 791 行，minRows=100 导致每月 1~4 日必失败；**2027-01-01 实测接口仅返回 部门汇总 6 行 / 营业日 5 行 / 门店商品 175 行 / 商品汇总 175 行**，故 ready 模块 minRows 统一降到 1，空数据由取数器报错拦截，行数骤降由同月环比闸门拦截）；② goods-summary 未传 `unit_type` 默认按配送单位（箱）统计，与源表「基本数量」相差约 5 倍。

**本次改动**

| 文件 | 内容 |
|---|---|
| `cloud-functions/api/_ingest.js` | 环比校验改为「同自然月内只拦骤降（>rejectDelta 拒绝），增长/小降只告警」；跨月跳过行数环比并告警（`prevDataDate` 传入校验） |
| `cloud-functions/api/_ingest.registry.js` | 4 个 ready 模块 minRows 统一设为 1（月初/节假日实测仅 5~175 行，原 100/1000/200 会误拒）；更新 wholesale-orders / guiyang-stock 的 deferredReason 复核结论 |
| `cloud-functions/api/_lemeng-sync.js` | `fetchGoodsSummary` 增加 `unit_type: "基本单位"`（实测总数量 1,633,028 vs 源表 1,615,418，金额 685.13 万 vs 679.09 万，差异来自导出时点，口径一致） |
| `cloud-functions/api/[[default]].js` | `GET /api/ingest/status` 改为登录用户（含只读）或 INGEST_TOKEN 可读；返回 `lastRunAt / lastSuccessAt / lastByModule` |
| `index.html` | 数据面板「乐檬 AGI 自动更新」新增「最近自动更新记录」（时间/模块/结果/行数/耗时/失败原因）与最近成功时间；提示文案说明每日定时同步 |
| `.github/workflows/daily-ingest.yml` | **启用 cron**：每日 08:30 / 13:30（北京时间），保留 workflow_dispatch 并新增 `force` / `dry_run` 输入 |
| `scripts/ingest-run.js` | 支持 `INGEST_TOKEN` 或 `INGEST_USER/INGEST_PASS` 管理员登录取 Bearer；单模块失败重试 1 次（5s 退避）；默认站点 https://yjc.bot.cd；写入 GitHub Step Summary 运行表 |
| `scripts/test-ingest.mjs` | 新增跨月跳过节距、月内增长允许、月内骤降仍拒绝 3 组用例 |
| `docs/lemeng-agi-report-mapping.json` | 补 `unit_type` 与复核结论 |

**13 模块对照复核（2027-01-01）**

| 模块 | 状态 | 复核结论 |
|---|---|---|
| dept-summary / store-business-daily / store-goods | 自动同步 | 在线运行正常（最近 12-31 17:41~17:48 updated/skipped） |
| goods-summary | 自动同步（待部署 8500115+本次） | 本地实测 4,518 行 / 94.8s；`unit_type=基本单位` 后数量、金额、毛利与源表误差 <1.1%（导出时点差） |
| region-stock | 暂缓 | 全区库存 19.9 万行（源表）→ 接口 1700+ 页，120s 内不可取全 |
| wholesale-orders | 暂缓 | 源表实为「批发直配单据明细」WB19691992612310001（客户 铜仁-贵阳仓调货专用，1 单 191 行）；AGI 批发订单/批发销售单接口在 12-25~31 查无此单号，全公司口径 28 单远大于源表；继续人工上传 |
| guiyang-stock | 暂缓 | 贵阳楚聚直送仓 196910418 在 inventory.valid.find 与 inventory.find(storehouse_nums) 均为 0 库存；源表是「批发直配单据明细」的可用库存列 |
| guiyang-audit | 暂缓 | 线上该模块当前版本上传的是「贵阳可用库存」同款文件（误传），AGI 用断货分析替代口径实测 0 行 |
| store-sales-plan / supervisor-areas / ande-warning | 暂缓/未上传 | 线上从未上传；目标值全 0 / 接口 403 / 无安得标记 |
| order-check | 人工上传 | 通道 B 二次加工表 |

**验证**

- `node scripts/test-ingest.mjs`：全部 PASS（含新增跨月/月内增长/骤降用例）。
- `node --check` 云函数入口与 `scripts/ingest-run.js` 通过；`index.html` 内联脚本语法检查通过。
- `npm run build:edgeone` 通过，`index.html` 与 `dist/index.html` 一致。
- **遗留**：GitHub 出网恢复后需推送本地提交（8500115 + 本次），EdgeOne 自动部署后线上才生效；定时任务运行前需在 GitHub 仓库 Secrets 配置 `INGEST_TOKEN`（与 EdgeOne 一致）或 `DASHBOARD_USER` / `DASHBOARD_PASS`。

---

## 14. 剩余人工上传模块的接口复核与第 5 个自动模块接入（2027-01-01 晚）

**目标**：对 8 个仍人工上传/暂缓的模块，逐项从乐檬 AGI Ability 目录（约 200 个接口）与线上快照反查字段，找出可用的自动更新接口；能跑通的接入通道 A。

**方法**：读取 `GET /agi/api/...` 的 OpenAPI 文档（请求参数、响应字段）、线上 `/api/snapshot` 各模块表头与样例行、以及 `cloud-functions/api/_warehouse.js` 的消费逻辑；对候选接口用 2026-12 / 2027-01 日期窗口实测取数、比对商品代码交集与行数，并压测分页吞吐。

**结论：1 个可接入（已启用），7 个确认不可接入（另 order-check 为通道 B 人工）**

| 模块 | 尝试过的接口 | 复核结论 |
|---|---|---|
| **abc-analysis** | `nhsoft.report.ai.abcanalysis.find` | **接入成功**。原实现串行 5 批、120s 超时；初版 `mapLimit` 并发 2 在本地通过（42.6s），上线实测线上 PAT 并发上限更低，触发 **HTTP 429「PAT并发请求超限」** 及大响应偶发断连；改为 `mapLimit` 串行（limit=1）+ `agiStreamRows` 流式逐行解析 + 429/断连退避重试（重试前清空本批缓冲），实测 2026-12 全月 **75.2s / 136,639 行 / 78 店**、2027-01-01 单日 **35.8s / 29,473 行 / 75 店**，压进云函数 120s 上限。已把 `verified` 置 true、`minRows` 设为 1，ready 由 4 → 5 |
| region-stock | `nhsoft.ama.ai.inventory.find` | 按店分页每页 200 条，全量 1000+ 页；网关限流严重（并发 3~5 持续 429，实测仅 **1.1~1.7 页/秒**），120s 只能取 150~200 页；商品类别还需 `base.ai.item.find` 补齐。维持人工 |
| wholesale-orders | `whs.ai.wholesalebook.find` / `wholesaleorder.find` / `whs.ai.replenishmentorder.find` / `ama.ai.transfer.out.order.find` / `request.order.find` / `allocation.order.find` / `report.ai.wholesale.item.detail.find` | 源表《批发订单明细》来自「批发直配单据明细」**WB19691992612310001**（客户 铜仁-贵阳仓调货专用、仓库 云聚仓贵阳仓、190 行）。该单在 `wholesalebook.find`（fid + 7 天窗口 + 全部状态 + 8 种 date_type）与 `wholesaleorder.find` 均查无；12-25~31 的 28 张批发订单 / 37 张批发销售单与源表商品交集均 ≤19/190；「铜仁-贵阳仓调货专用」也不在 `whs.ai.client.find` 客户列表。疑为导出后已删除或外部系统生成，无法自动同步 |
| guiyang-stock | `ama.ai.inventory.find` / `inventory.valid.find` / `report.ai.saleinventory.find` / `mercury.ai.*` / `wms.ai.stdinventoryln.find` | 源《贵阳可用库存》实为上述 WB 单据的**可用库存列**（4,745 SKU / 1,396,319 件）；贵阳楚聚直送仓 `196910418` 在三种库存接口下全为 0；「云聚仓贵阳仓」属 branch 99，铜仁令牌无门店权限（`base.ai.client.find` 提示 99 不在管理门店范围）。维持人工 |
| guiyang-audit | `report.ai.inventorylost.find(find_weed_out)` / `ama.ai.branchitemmatrix.find` | 线上当前版本**误传为《贵阳可用库存》同款文件**；AGI 无「日期审核淘汰」清单，`inventorylost` 实测 0 行，`branchitemmatrix` 仅能取 666 门店静态淘汰商品、无日期/贵阳口径。需明确数据源 |
| store-sales-plan | `report.ai.branchtransfergoal.find` / `branchindicator.find` / `categorysalestarget.find` | `branchtransfergoal` 在 2026-11/12 与 2027-01 共 85 店（月/季/年）目标值**全为 0**；`branchindicator` 的 `target_value` 也全 0；`categorysalestarget` 返回 403。目标值未在乐檬维护或令牌无权限。这正是看板 1 月计划显示为 0 的原因 |
| supervisor-areas | `user.ai.branch.group/label/region/employee.find` / `base.ai.item.apply.find` / `ama.ai.branch.find` | 门店分组/标签/区域/员工接口**全部 403**；`ama.branch.find` 返回 85 店但 `tags` 全为空，无「督导」字段。需乐檬侧维护门店标签并开放查询权限 |
| ande-warning | `ama.ai.itemexpiration.pos.find` / `base.ai.item.tag.find` / 各 `itemexpiration.*` 报表 | 用临期「预警」标签实测 800 行、去重出 **153 个条码**，而内置安得预警仅 36 个，口径明显更宽；`base.ai.item.tag.find` 无「安得/预警」标签；AGI 无安得 WMS 预警标记。维持人工 |
| order-check | — | 通道 B 二次加工核验表，无等价 JSON 接口，保持人工上传 |

**本次改动**

| 文件 | 内容 |
|---|---|
| `cloud-functions/api/_lemeng-sync.js` | `fetchAbc` 由串行 `for` 循环改 `mapLimit(batches, 1)` + `agiStreamRows` 流式解析；`agiStreamRows` 增 `retries`/`onAttemptStart` 退避重试（429/断连/超时最多重试 2 次，401/403/400 不重试）；`fetchStoreGoods` 也接入重试清零；保留 `options.batchIndex` 单批调试 |
| `cloud-functions/api/_ingest.registry.js` | `abc-analysis` 由 `deferred` 改为 ready（`verified: true`、`minRows: 1`）；8 个 deferredReason 全部更新为 2027-01-01 实测结论 |
| `docs/lemeng-agi-report-mapping.json` | `abc-analysis` 状态改为「已接入自动同步」，补实测耗时/行数与并发说明；`enabledStatus` 更新为 ready=5；同步其余模块复核结论 |
| `README.md` | 「乐檬 AGI 自动更新」一节 4 → 5 个日频模块、9 → 8 个暂缓模块，列全继续人工上传的 8 个模块 |

**验证**：`test-ingest.mjs` 全 PASS；`node --check` 云函数入口与 registry 通过；`build:edgeone` 后 `dist/` 与源码一致。推送后需在线对 `abc-analysis` 做一次 dry-run / 实跑，确认云函数实际内存与耗时（本地 Node 22 与 EdgeOne Node 20 环境有差异）。

**遗留**：7 个模块的阻塞都在乐檬侧（数据未维护 / 权限 403 / 单据不在账套 / 网关限流），不是代码问题；若后续开放权限或改用导出文件落盘，可再逐个启用。
