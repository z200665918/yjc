/* 通道 A（乐檬 AGI 接口直取）模块注册表 —— 配置驱动，接入一个模块只改这里 + _lemeng-sync.js 的取数器。
 *
 * 状态：
 *   ready         已实测可用：ability 接口返回的数据经转换后可直接驱动看板派生
 *   deferred      取数器已就绪但暂不自动同步（超云函数 120s / 口径待确认 / 当前账套无数据 / 无权限）
 *   not-connected 尚无可用的 ability_code，继续人工上传
 *
 * 转换后的快照表头统一使用中文列名（与 _warehouse.js 解析器 col() 的标签一致）；
 * headerRow 指定表头在快照 sheet 里的行下标（0 基）：_warehouse.js 用
 * sheetWithHeader(snap, headerRow, [/关键字/]) 定位表头，sheetName 必须命中对应正则；
 * headerRow=2 时由 _ingest.js 在写入前补两行前置说明。
 */

export const AGI_GATEWAY = "https://cloud.nhsoft.cn/agi/api";

export const INGEST_MODULES = [
  /* 注意：ready 的 5 个模块都是「本月 1 日~当日」累计口径，月初（尤其节假日，如 2027-01-01 实测
     部门汇总 6 行 / 营业日 5 行 / 门店商品 175 行 / 商品汇总 175 行 / ABC分析 29,159 行）行数天然很少，
     因此 minRows 只能作为「至少 1 行」的底线；空数据由取数器直接报错，行数骤降由同月环比闸门拦截。 */
  {
    key: "abc-analysis", name: "ABC分析", channel: "A", freq: "daily",
    abilityCode: "nhsoft.report.ai.abcanalysis.find", sheetName: "ABC分析",
    requiredColumns: [["门店编号", "门店名称"], ["商品代码"], ["商品名称"], ["销售金额"]],
    verified: true, minRows: 1, dateField: "dataDate",
    warnDelta: 0.3, rejectDelta: 0.6, headerRow: 2,
    note: "nhsoft.report.ai.abcanalysis.find；20 店一批串行 + 流式逐行解析 + 429 退避重试：实测 2026-12 全月 75.2s / 136,639 行 / 78 店，2027-01-01 单日 35.8s / 29,473 行 / 75 店"
  },
  {
    key: "dept-summary", name: "部门汇总", channel: "A", freq: "daily",
    abilityCode: "nhsoft.report.ai.categorydistribution.find",
    sheetName: "部门汇总", headerRow: 2,
    requiredColumns: [["部门"], ["配送金额合计"]],
    verified: true, minRows: 1, dateField: "dataDate",
    warnDelta: 0.3, rejectDelta: 0.6
  },
  {
    key: "store-business-daily", name: "门店-营业日汇总", channel: "A", freq: "daily",
    abilityCode: "nhsoft.report.ai.itemtransfer.find",
    sheetName: "营业日汇总", headerRow: 2,
    requiredColumns: [["营业日"], ["调往门店名称", "门店名称"], ["配送金额合计"]],
    verified: true, minRows: 1, dateField: "dataDate",
    warnDelta: 0.35, rejectDelta: 0.7
  },
  {
    key: "store-goods", name: "门店商品汇总", channel: "A", freq: "daily",
    abilityCode: "nhsoft.report.ai.itemtransfer.find",
    sheetName: "门店商品汇总", headerRow: 2,
    requiredColumns: [["调往门店名称", "门店名称"], ["商品代码"], ["配送数量"], ["配送金额"]],
    verified: true, minRows: 1, dateField: "dataDate",
    warnDelta: 0.3, rejectDelta: 0.6
  },
  {
    key: "region-stock", name: "全区库存查询-商品库存", channel: "A", freq: "daily",
    abilityCode: "nhsoft.ama.ai.inventory.find", sheetName: "库存查询", headerRow: 2,
    requiredColumns: [["门店名称"], ["商品代码"], ["库存数量"], ["商品类别"]],
    verified: false, minRows: 1000, dateField: "dataDate",
    warnDelta: 0.25, rejectDelta: 0.5,
    deferred: true,
    deferredReason: "2027-01-01 复核：nhsoft.ama.ai.inventory.find 按店分页每页 200 条，全量约 1000+ 页；网关限流严重（并发 3~5 持续 429，实测仅 1.1~1.7 页/秒），单次 120 秒只能取 150~200 页，无法取全；商品类别还需 base.ai.item.find 补齐，继续人工上传",
    note: "nhsoft.ama.ai.inventory.find；商品类别来自 base.ai.item.find / item_category 关联；仅适合按需 force 小批量试取"
  },
  {
    key: "goods-summary", name: "商品汇总", channel: "A", freq: "daily",
    abilityCode: "nhsoft.report.ai.transferprofit.find",
    sheetName: "商品汇总", headerRow: 2,
    requiredColumns: [["商品代码"], ["商品名称"], ["商品类别"], ["基本数量"], ["配送金额"], ["毛利"]],
    verified: true, minRows: 1, dateField: "dataDate",
    warnDelta: 0.25, rejectDelta: 0.5,
    note: "配送毛利 query_type=summary + summary_types=['item']，与源《商品汇总》毛利率/配送金额逐项一致（4518 行 vs 源表 4428）；商品条码需另补"
  },
  {
    key: "wholesale-orders", name: "批发订单明细", channel: "A", freq: "daily",
    abilityCode: "nhsoft.whs.ai.wholesaleorder.find",
    sheetName: "批发订单明细", headerRow: 2,
    requiredColumns: [["商品代码"]],
    verified: false, minRows: 10, dateField: "dataDate",
    warnDelta: 0.4, rejectDelta: 0.75,
    deferred: true,
    deferredReason: "2027-01-01 复核：源表《批发订单明细》来自「批发直配单据明细」WB19691992612310001（客户 铜仁-贵阳仓调货专用/仓库 云聚仓贵阳仓，190 行）；该单在 wholesalebook.find（fid+7 天窗口+全部状态）与 wholesaleorder.find 均查无；12-25~31 的 28 张批发订单/37 张批发销售单与源表商品交集均 ≤19/190，铜仁-贵阳仓调货专用客户也不在批发客户列表中。该单疑为导出后已删除或外部系统生成，无法自动同步",
    note: "按 7 天一段切开审核时间窗口（接口限制 ≤7 天），展开 wholesale_order_details[]"
  },
  {
    key: "guiyang-stock", name: "贵阳可用库存", channel: "A", freq: "daily",
    abilityCode: "nhsoft.ama.ai.inventory.valid.find", sheetName: "工作表0", headerRow: 0,
    requiredColumns: [["商品代码"], ["可用库存"]],
    verified: false, minRows: 10, dateField: "dataDate",
    warnDelta: 0.3, rejectDelta: 0.6,
    deferred: true,
    deferredReason: "2027-01-01 复核：源《贵阳可用库存》实为「批发直配单据明细」WB19691992612310001 的可用库存列（4,745 SKU/1,396,319 件）；贵阳楚聚直送仓 196910418 在 inventory.find/valid.find/saleinventory.find 下库存全为 0；云聚仓贵阳仓属 branch 99，当前铜仁令牌无门店权限（base.ai.client.find 提示 99 不在管理门店范围），无法自动同步",
    note: "缺配送系数 / 供应商 / 总部畅销商品 ABC，解析时回退 order-check 底表"
  },
  {
    key: "guiyang-audit", name: "贵阳日期审核淘汰", channel: "A", freq: "daily",
    abilityCode: "nhsoft.report.ai.inventorylost.find", sheetName: "日期审核淘汰", headerRow: 0,
    requiredColumns: [["商品代码"]],
    verified: false, minRows: 1, dateField: "dataDate",
    warnDelta: 0.5, rejectDelta: 0.8,
    deferred: true,
    deferredReason: "2027-01-01 复核：线上当前版本误传为《贵阳可用库存》同款文件；AGI 无「日期审核淘汰」清单，inventorylost.find(find_weed_out) 实测 0 行，branchitemmatrix.find 仅能取 666 门店静态淘汰商品、无日期/贵阳口径，需明确数据源或替代规则",
    note: "AGI 563 个能力中无「日期审核淘汰」同名清单"
  },
  {
    key: "store-sales-plan", name: "门店销售计划", channel: "A", freq: "monthly",
    abilityCode: "nhsoft.report.ai.branchtransfergoal.find", sheetName: "门店销售计划", headerRow: 0,
    requiredColumns: [["门店名称"], ["计划额(元)", "计划金额"]],
    verified: false, minRows: 5, dateField: "month",
    warnDelta: 0.5, rejectDelta: 0.85,
    deferred: true,
    deferredReason: "2027-01-01 复核：branchtransfergoal.find 2026-11/12 与 2027-01 共 85 店（月/季/年）目标值全为 0；branchindicator.find 的 target_value 也全为 0；categorysalestarget.find 返回 403。目标值未在乐檬维护或当前令牌无权限，需确认录入入口/开放权限",
    note: "对应 Web「门店考核→目标设置→门店配销目标」"
  },
  {
    key: "supervisor-areas", name: "督导片区划分对照表", channel: "A", freq: "monthly",
    abilityCode: "nhsoft.user.ai.branch.group.find", sheetName: "督导片区", headerRow: 0,
    requiredColumns: [["门店名称"], ["督导"]],
    verified: false, minRows: 5, dateField: "month",
    warnDelta: 0.5, rejectDelta: 0.85,
    deferred: true,
    deferredReason: "2027-01-01 复核：user.ai.branch.group/label/region/employee.find 与 base.ai.item.apply.find 均 HTTP 403；ama.branch.find 返回 85 店但 tags 全为空，无「督导」字段可读。可在乐檬给门店维护标签/分组并开放查询权限后重试，否则继续人工维护",
    note: "user.ai.branch.group.find / label.find / region.find / employee.find 均 403"
  },
  {
    key: "order-check", name: "铜仁云聚仓订货数据日常核验", channel: "B", freq: "daily", deferred: true,
    deferredReason: "核验表需二次加工生成，走通道 B（解析入库），保持人工上传",
    abilityCode: "TODO_ORDER_CHECK", sheetName: "1、自动订货表-底表",
    requiredColumns: [["商品编码"], ["贵铜配ABC"], ["是否新品"]],
    verified: true, minRows: 3000, dateField: "dataDate",
    warnDelta: 0.3, rejectDelta: 0.6
  },
  {
    key: "ande-warning", name: "安得预警", channel: "A", freq: "daily",
    abilityCode: "nhsoft.ama.ai.itemexpiration.pos.find", sheetName: "Sheet1", headerRow: 0,
    requiredColumns: [["货品69码", "商品条码", "条码"]],
    verified: false, minRows: 1, dateField: "dataDate",
    warnDelta: 0.5, rejectDelta: 0.8,
    deferred: true,
    deferredReason: "2027-01-01 复核：itemexpiration.pos.find 标签「预警」实测 800 行已去重出 153 个条码（内置安得预警仅 36 个），口径明显更宽；base.ai.item.tag.find 无「安得/预警」标签；AGI 无安得 WMS 预警标记，继续人工上传",
    note: "解析器仅取 F 列「货品69码」用于判定临期商品是否安得预警"
  }
];

const BY_KEY = new Map(INGEST_MODULES.map(m => [m.key, m]));

export function isPlaceholder(v) {
  return !v || /^TODO/i.test(String(v).trim());
}

export function ingestStatusOf(key) {
  const cfg = BY_KEY.get(key);
  if (!cfg) return { key, status: "unknown", reason: "未在通道 A 注册表中登记" };
  const base = { key: cfg.key, name: cfg.name, channel: cfg.channel, freq: cfg.freq,
    abilityCode: cfg.abilityCode, sheetName: cfg.sheetName, minRows: cfg.minRows,
    requiredColumns: cfg.requiredColumns, verified: !!cfg.verified };
  if (cfg.deferred) return { ...base, status: "deferred", reason: cfg.deferredReason || "本轮暂缓" };
  if (isPlaceholder(cfg.abilityCode))
    return { ...base, status: "not-connected", reason: cfg.note || "缺少 ability_code / 接口路径，补全注册表即可启用" };
  return { ...base, status: "ready", reason: cfg.note || "" };
}

export function listIngestStatus() {
  return INGEST_MODULES.map(m => ingestStatusOf(m.key));
}

export function getIngestConfig(key) {
  return BY_KEY.get(key) || null;
}

export function readyModules() {
  return INGEST_MODULES.filter(m => ingestStatusOf(m.key).status === "ready");
}
