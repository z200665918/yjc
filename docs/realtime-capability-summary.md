# 基于现有令牌的「实时拉取看板」能力总结

核验时间：2027-01-01 22:15 · 令牌范围：铜仁账套 `19691`（84 家可见门店 + 配送中心 666） · 日期窗口：`2027-01-01`
方法：只读调用 AGI REST 网关，对照 `cloud-functions/api/_warehouse.js` 的 `MODULE_OF` 依赖表与 563 个 Ability 目录实测。

## 一、结论

1. **现有 13 张人工上传源表中，5 张已可每日自动实时拉取**（abc-analysis、dept-summary、store-business-daily、store-goods、goods-summary），由 GitHub Actions 08:30/13:30 触发；其余 8 张受权限/限流/口径/二次加工阻塞，继续人工上传。
2. **现有看板已有一部分指标可实时**：配送计划的核心达成、区域排名、周期明细、配送毛利率排名，以及门店销售/ABC 维度已进入自动更新；缺货预警、供应商备货、新品/淘汰仍高度依赖人工核验表。
3. **除 13 张源表外，当前令牌还能直接实时拉取 10 个高价值营业/配送/履约报表接口**，单接口 0.7~7.7 秒返回，可支撑一批**新增看板**，且完全不需要新权限、不影响现有快照。

## 二、现有看板实时化程度（按 MODULE_OF 依赖）

| 看板标签页 | 依赖模块 | 现状 | 可实时部分 / 仍需人工部分 |
|---|---|---|---|
| **配送计划**（`/api/dashboard`） | store-business-daily ✅、dept-summary ✅、supervisor-areas ❌ | **核心已实时** | 时间进度与达成仪表、区域进度达成排名、周期明细、配送毛利率排名（goods-summary ✅）均可实时；违规自采清单需 `order-check` ❌，督导片区需 `supervisor-areas` ❌ |
| 门店分析 / 违规子板块（`store-analysis`） | abc-analysis ✅、store-goods ✅、store-business-daily ✅、region-stock ❌、supervisor-areas ❌ | **主体已实时** | 门店销售、配送、ABC 分类、商品配送明细已实时；门店库存（region-stock）与督导维度仍人工 |
| **库存结构分析**（`/api/inventory-analysis`） | goods-summary ✅、order-check ❌ | **部分实时** | 商品毛利/配送金额/品类结构已实时；ABC 交叉、新品/淘汰标记取核验表，仍人工 |
| **缺货预警 / 缺货清单 / 还原后缺货率**（`/api/shortage`） | goods-summary ✅、order-check ❌、guiyang-stock ❌、guiyang-audit ❌、wholesale-orders ❌、ande-warning ❌ | **仍依赖人工** | 仅商品主档/毛利维度实时；缺货率、安得预警、贵阳库存/淘汰、批发单据均人工上传 |
| **供应商备货计划**（`/api/supplier-stock`） | order-check ❌ | **无法实时** | 100% 依赖二次加工核验表 |
| **新品/淘汰**（`/api/product-lifecycle`） | order-check ❌ | **无法实时** | 取自核验表中的《新品明细表》《淘汰明细表》 |
| **大厅**（`/api/hub-summary`） | 库存分析 + 供应商备货 | **半实时** | 摘要按核验表/商品汇总版本签名缓存；核验表未实时则库存摘要与备货行数仍随人工上传更新 |
| **乐檬数据**（`/api/agi/*`） | 在线 Ability 查询/调用 | **已可用** | 登录用户可查 563 个能力文档并直接调用，是新增实时看板的现成通道 |

## 三、可新增的实时看板（现有令牌实测通过）

以下接口均于 2027-01-01 用 84 家可见门店串行实测 `code=0`、秒级返回。**不占用 13 张源表快照**，适合作为独立「实时经营看板」层。

| # | 建议新增看板 | ability_code | 实测规模/耗时 | 可展示指标 |
|---|---|---|---|---|
| 1 | **门店营业销售与毛利看板** | `nhsoft.report.ai.businesssalesstatistics.find` + `nhsoft.report.ai.itemprofitanalysis.find` | 75 行/1.9s + 75 行/1.6s | 门店营业额、销售成本、毛利额、毛利率、销量、客单量；可做实时毛利排行与门店异常预警 |
| 2 | **日销售与会员经营看板** | `nhsoft.report.ai.dailysales.find`（需 `count_types`） | 75 行/7.7s | 营业额、会员营业额与占比、客单数、营业毛利；按日趋势 + 会员贡献排行 |
| 3 | **零售商品销售排行 / 动销看板** | `nhsoft.report.ai.itemsales.find` | 4,772 行/4.4s | 商品销量/销售额/单价/退货/折扣；TOP 畅销、滞销、退货异常清单（现有看板缺少零售视角） |
| 4 | **单品配销与经营率看板** | `nhsoft.report.ai.itemdistribution.find` | 75 行/1.2s | 配货量/金额、销售额、销售毛利、毛利率、经营率；配送→销售转化分析 |
| 5 | **客单与会员消费看板** | `nhsoft.report.ai.customeranalysissummary.find` | 75 行/0.9s | 收款额、客单数、客单价（含/不含券）、会员消费额与会员数 |
| 6 | **促销让利效果看板** | `nhsoft.report.ai.promotionprofitanalysis.find` | 75 行/0.8s | 促销折扣、让利率、原价/均价、促销销售额 |
| 7 | **要货-发货履约跟踪看板**（可补强缺货预警） | `nhsoft.report.ai.arrivalrate.find` | 2,810 行/1.6s | 要货单号、审核时间、商品、发货状态；按门店算要货满足率/未发货明细，作为缺货的准实时替代视角 |
| 8 | **供应商商品销售分析**（限额参数） | `nhsoft.report.ai.suppliersaleanalysis.find` | 1 行/0.9s（≤20 店 + ≤500 商品） | 按供应商/商品销售额、成本、毛利、税率；可按重点供应商分组轮询 |
| 9 | **连带商品分析** | `nhsoft.report.ai.associatedgoods.find` | 10 行/1.5s（需指定主商品） | 主商品与连带商品组合、订单号；可做陈列/捆绑建议 |
| 10 | **批发订单实时看板**（新口径，非替代源表） | `nhsoft.whs.ai.wholesaleorder.find` | 112 行/1.3s | 当日批发单号、商品、数量；可供参考，不能替代源《批发订单明细》WB 单 |

**辅助档案/按需抽查接口**（也已实测可用）：`nhsoft.base.ai.item.find`（商品主档，50 页/10,000 SKU）、`nhsoft.ama.ai.storehouse.find`（仓库）、`nhsoft.ama.ai.branch.find`（门店）、`nhsoft.ama.ai.inventory.find`（全区库存，限定 ≤5 店约 7.4s/1,000 行，可抽查）、`nhsoft.ama.ai.itemexpiration.pos.find`（临期标签，5 页/181 条码/23.4s）、`nhsoft.report.ai.inventorylost.find`（单店断货，2 行/41.6s）。

## 四、明确拿不到的接口（不要纳入计划）

| 接口 | 实测结果 |
|---|---|
| `nhsoft.report.ai.salesbrief.find` | 403 无该接口访问权限 |
| `nhsoft.report.ai.inventoryturnover.find` | 403 接口不存在/未更新 |
| `nhsoft.report.ai.monthlypurchase.find` | 403 接口不存在/未更新 |
| `nhsoft.report.ai.wholesale.posclient.summary.find` / `.item.summary.find` / `.item.detail.find` | 403 无该接口访问权限 |
| `nhsoft.report.ai.categorysalestarget.find`、`nhsoft.user.ai.branch.*`、`nhsoft.base.ai.item.apply.find` | 403 无权限 |
| `nhsoft.wms.ai.*`（安得 WMS 预警标记） | 无权限/口径不符 |

## 五、低成本接入建议

- **新增「通道 C：实时经营报表」**，与现有 13 张源表快照隔离：取数器统一返回 `{key, dataDate, rows, updatedAt}`，写入独立 `live/*.json`（或 EdgeOne Blob），前端增加「实时经营」标签页，不改动 `_warehouse.js` 与已有看板派生，零回归风险。
- **调用策略**：PAT 并发上限为 1，必须串行 + 429 退避重试；上面 7 个主力接口合计约 **20 秒**，远低于云函数 120s 上限；可在 08:30/13:30 自动同步后顺带刷新，也支持前端按需点选调用 `/api/agi/call`。
- **若想补强现有看板而非新建**：优先把「要货-发货履约」挂到缺货预警页（缓解人工核验表压力），把「门店营业毛利/客单价」挂到配送计划页动态汇总。

## 六、复现脚本

- `scripts/.tmp/probe-new-boards.mjs` → `probe-new-boards.json`（首轮 15 个接口）
- 补测命令：见 `.workbuddy/memory/2027-01-01.md` 当晚记录与本文参数说明
