# 剩余人工上传模块：AGI 实跑核验与无法直接获取清单

核验时间：2027-01-01 22:00（北京时间） · 取数窗口：`2027-01-01`（单日） · 账套：铜仁 `19691`
方式：本地用 `LEMON_AGI_TOKEN` 只读调用 `cloud-functions/api/_lemeng-sync.js` 的 `fetchModuleDataset` 逐个实跑，**未写入线上快照**；线上仍为 `ready=5 / deferred=8`（`/api/ingest/modules` 实测确认）。

## 一、总览

| # | 模块 | 实跑结果 | 能否直接自动获取 | 阻塞类型 |
|---|---|---|---|---|
| 1 | `region-stock` 全区库存查询-商品库存 | 默认 100 页 75s 超时；小批量 5 页 / 1,000 行 / 7.4s | ❌ | 网关限流 + 全量过大 |
| 2 | `wholesale-orders` 批发订单明细 | 1.3s / 112 行（当日批发订单） | ❌ | 源单查无、口径不符 |
| 3 | `guiyang-stock` 贵阳可用库存 | 55.8s / 10,000 行，库存字段全 0 | ❌ | 仓/门店无权限、源数据不在 AGI |
| 4 | `guiyang-audit` 贵阳日期审核淘汰 | 41.6s / 2 行，无日期与贵阳口径 | ❌ | AGI 无对应清单 |
| 5 | `store-sales-plan` 门店销售计划 | 0.3s / 84 店，计划额与各项全 0 | ❌ | 目标未在乐檬维护 / 403 |
| 6 | `supervisor-areas` 督导片区划分对照表 | 0.8s / HTTP 403 | ❌ | 权限 403 |
| 7 | `ande-warning` 安得预警 | 默认 30 页 120s 超时；5 页 / 181 行 / 23.4s | ❌ | 限流超时 + 口径过宽 |
| 8 | `order-check` 铜仁云聚仓订货数据日常核验 | 无 AGI 取数器（通道 B） | ❌ | 二次加工表，无等价接口 |

> 结论：**8 个剩余模块均无法直接用当前 AGI 接口自动替代人工上传**。阻塞点在乐檬侧（权限、数据未维护、源单不存在、网关限流）或表本身为二次加工产物，不是看板代码问题。

## 二、逐项实测明细

### 1. region-stock（全区库存查询-商品库存）
- 接口：`nhsoft.ama.ai.inventory.find`（按店分页，200 条/页）
- 实跑：默认 `maxPages=100` 在 75s 内未完成；`maxPages=5` 返回 1,000 行耗时 7.4s，约 **0.67 页/秒**；并发 3~5 时持续 HTTP 429「PAT 并发请求超限」。
- 阻塞：全量 1,000+ 页需约 25 分钟，远超云函数 120s 上限；输出的「商品类别」列为空，还须 `base.ai.item.find` 关联补齐。

### 2. wholesale-orders（批发订单明细）
- 接口：`nhsoft.whs.ai.wholesaleorder.find`（审核时间 ≤7 天一段）
- 实跑：1.3s 返回 112 行，如 `WO196916662701010001`（劲牌中国劲酒等）。
- 阻塞：人工源表来自「批发直配单据明细」**WB19691992612310001**（客户「铜仁-贵阳仓调货专用」、仓库「云聚仓贵阳仓」、190 行）。该单号在 `wholesalebook.find`（含 7 天窗口、全部状态、8 种 date_type）与 `wholesaleorder.find` 均查无；该客户不在 `whs.ai.client.find` 列表；12-25~31 的 28 张批发订单 / 37 张批发销售单与源表商品交集 ≤19/190。疑为导出后已删除或外部系统生成。

### 3. guiyang-stock（贵阳可用库存）
- 接口：`nhsoft.ama.ai.storehouse.find` → `base.ai.item.find` → `ama.ai.inventory.valid.find`
- 实跑：55.8s / 10,000 行，可用库存、库存数量、锁定库存**全部为 0**。
- 阻塞：源表实为上述 WB 单据的可用库存列（4,745 SKU / 1,396,319 件）；贵阳楚聚直送仓 `196910418` 在 `inventory.find` / `inventory.valid.find` / `saleinventory.find` 下均 0；「云聚仓贵阳仓」属 branch `99`，当前铜仁令牌无该门店权限（`base.ai.client.find` 提示 99 不在管理门店范围）。

### 4. guiyang-audit（贵阳日期审核淘汰）
- 接口：`nhsoft.report.ai.inventorylost.find(find_weed_out)` + `branchitemmatrix.find`
- 实跑：41.6s / 仅 2 行，字段为断货天数，无日期/贵阳口径。
- 阻塞：线上当前版本误传为《贵阳可用库存》同款文件；AGI 563 个能力中无「日期审核淘汰」清单，`inventorylost.find` 0 行，`branchitemmatrix.find` 仅能给 666 门店静态淘汰商品、无日期与贵阳口径。需先明确业务数据源。

### 5. store-sales-plan（门店销售计划）
- 接口：`nhsoft.report.ai.branchtransfergoal.find`（`date_type=month`）
- 实跑：0.33s / 84 店，但「计划额(元)」「配送额目标」「销售额目标」**全为 0**。
- 阻塞：`branchtransfergoal.find` 2026-11/12 与 2027-01 共 85 店（月/季/年）目标全 0；`branchindicator.find` 的 `target_value` 也全 0；`categorysalestarget.find` 返回 403。这也解释了看板 1 月计划显示为 0。

### 6. supervisor-areas（督导片区划分对照表）
- 接口：`nhsoft.user.ai.branch.group.find`
- 实跑：0.76s 直接 `乐檬 AGI 令牌无效或权限不足（HTTP 403）`。
- 阻塞：`user.ai.branch.group/label/region/employee.find` 与 `base.ai.item.apply.find` 全部 403；`ama.branch.find` 返回 85 店但 `tags` 全空，无「督导」字段。

### 7. ande-warning（安得预警）
- 接口：`nhsoft.ama.ai.itemexpiration.pos.find`（临期/预警标签）
- 实跑：默认 30 页在 120s 超时；`maxPages=5` 返回 181 个条码耗时 23.4s，约 **0.21 页/秒**，30 页约 140s，超云函数 120s 上限。
- 阻塞：除限流外口径也不符——临期「预警」标签去重出 153 个条码，内置安得预警仅 36 个；`base.ai.item.tag.find` 无「安得/预警」标签；AGI 无安得 WMS 预警标记。

### 8. order-check（铜仁云聚仓订货数据日常核验）
- 通道 B：由「1、自动订货表-底表」叠加贵铜配 ABC、是否新品等二次加工生成，无单一等价 AGI JSON 接口，保持人工上传。

## 三、解锁条件（需乐檬侧或业务侧配合）

| 优先级 | 要解锁的模块 | 需要做什么 |
|---|---|---|
| P0 | `store-sales-plan`、`supervisor-areas` | 在乐檬维护门店配销目标与门店标签/督导分组，并对当前令牌开放 `branchtransfergoal` / `categorysalestarget` / `user.ai.branch.*` 查询权限 |
| P0 | `guiyang-stock` | 开放 branch `99`（云聚仓贵阳仓）或仓库 `196910418` 的库存查询权限，并确认实际库存所在仓库 |
| P1 | `wholesale-orders`、`guiyang-stock` | 确认 WB19691992612310001 单据来源（安得 WMS / 外部系统 / 已删除单据），提供可自动读取的导出或接口 |
| P1 | `guiyang-audit`、`ande-warning` | 明确「日期审核淘汰」清单与安得 WMS 预警的原始数据来源/导出方式（AGI 内无对应标记） |
| P2 | `region-stock` | 若必须自动：改为离线分批任务（每次 ≤2 分钟、跨次合并分页结果）并补 `base.ai.item.find` 商品类别；当前建议继续人工上传 |
| — | `order-check` | 维持通道 B 人工上传，除非把二次加工规则完整迁移为服务端计算 |

## 四、本次验证方式（可复现）

```bash
# 本地只读实跑全部 7 个暂缓取数器（写入 scripts/.tmp/deferred-probe.json）
node scripts/.tmp/run-deferred-probe.mjs

# 单独小批量验证限流速率
node --input-type=module -e '...fetchModuleDataset("region-stock",{options:{maxPages:5}})...'
```

线上模块状态只读核对：`GET https://yjc.bot.cd/api/ingest/modules` → `total:13, ready:5, deferred:8`，本次探测未改动线上任何快照或版本。
