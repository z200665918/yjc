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
  /* 注意：ready 的 4 个模块都是「本月 1 日~当日」累计口径，月初（尤其节假日，如 2027-01-01 实测
     部门汇总 6 行 / 营业日 5 行 / 门店商品 175 行 / 商品汇总 175 行）行数天然很少，
     因此 minRows 只能作为「至少 1 行」的底线；空数据由取数器直接报错，行数骤降由同月环比闸门拦截。 */
  {
    key: "abc-analysis", name: "ABC分析", channel: "A", freq: "daily",
    abilityCode: "nhsoft.report.ai.abcanalysis.find", sheetName: "ABC分析",
    requiredColumns: [["门店编号", "门店名称"], ["商品代码"], ["商品名称"], ["销售金额"]],
    verified: false, minRows: 1000, dateField: "dataDate",
    warnDelta: 0.3, rejectDelta: 0.6, headerRow: 2,
    deferred: true,
    deferredReason: "取数器 fetchAbc 已实现（支持 options.batchIndex 分批），但全量 84 店约 13.6 万行 / 120MB，线上云函数 120 秒内无法完成，暂保留人工上传",
    note: "nhsoft.report.ai.abcanalysis.find；建议按 options.batchIndex 分批暂存后启用"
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
    deferredReason: "取数器 fetchRegionStock 已实现（options.maxPages 控页数），但全区逐店库存超过 4 万行/1700+ 页，单次云函数无法取全，暂保留人工上传",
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
    deferredReason: "取数器 fetchWholesaleOrders 已实现（7 天分段 + options.clientFids/storehouseNums/stateCodes 过滤），但源表是「批发直配单据明细」（WB 批发订单/贵阳仓调货），AGI 批发销售单接口返回口径不一致（全公司约 9000 行/月、比源表大 18 倍，且源单号在当前授权账套查不到）；需你确认客户/仓库/状态过滤口径后再启用",
    note: "按 7 天一段切开审核时间窗口（接口限制 ≤7 天），展开 wholesale_order_details[]"
  },
  {
    key: "guiyang-stock", name: "贵阳可用库存", channel: "A", freq: "daily",
    abilityCode: "nhsoft.ama.ai.inventory.valid.find", sheetName: "工作表0", headerRow: 0,
    requiredColumns: [["商品代码"], ["可用库存"]],
    verified: false, minRows: 10, dateField: "dataDate",
    warnDelta: 0.3, rejectDelta: 0.6,
    deferred: true,
    deferredReason: "取数器 fetchGuiyangStock 已实现（storehouse.find 定位 196910418 贵阳楚聚直送仓 + inventory.valid.find），但 2027-01-01 复核该仓全部商品可用库存仍为 0（inventory.find 按 storehouse_nums 也返回 0 行），贸然自动同步会把缺货预警全部写为 0，暂保留人工上传",
    note: "缺配送系数 / 供应商 / 总部畅销商品 ABC，解析时回退 order-check 底表"
  },
  {
    key: "guiyang-audit", name: "贵阳日期审核淘汰", channel: "A", freq: "daily",
    abilityCode: "nhsoft.report.ai.inventorylost.find", sheetName: "日期审核淘汰", headerRow: 0,
    requiredColumns: [["商品代码"]],
    verified: false, minRows: 1, dateField: "dataDate",
    warnDelta: 0.5, rejectDelta: 0.8,
    deferred: true,
    deferredReason: "取数器 fetchGuiyangAudit 已实现（show_type:'only' + find_weed_out:true 口径替代），但当前账套按该条件实测 0 行，不能替代人工《日期审核淘汰》，需你确认替代口径",
    note: "AGI 563 个能力中无「日期审核淘汰」同名清单"
  },
  {
    key: "store-sales-plan", name: "门店销售计划", channel: "A", freq: "monthly",
    abilityCode: "nhsoft.report.ai.branchtransfergoal.find", sheetName: "门店销售计划", headerRow: 0,
    requiredColumns: [["门店名称"], ["计划额(元)", "计划金额"]],
    verified: false, minRows: 5, dateField: "month",
    warnDelta: 0.5, rejectDelta: 0.85,
    deferred: true,
    deferredReason: "取数器 fetchStoreSalesPlan 已实现，但当前账套 2026-12 各门店 branch_transfer_value / branch_transfer_sale_value 实测均为 0，需确认销售计划实际维护入口后再启用",
    note: "对应 Web「门店考核→目标设置→门店配销目标」"
  },
  {
    key: "supervisor-areas", name: "督导片区划分对照表", channel: "A", freq: "monthly",
    abilityCode: "nhsoft.user.ai.branch.group.find", sheetName: "督导片区", headerRow: 0,
    requiredColumns: [["门店名称"], ["督导"]],
    verified: false, minRows: 5, dateField: "month",
    warnDelta: 0.5, rejectDelta: 0.85,
    deferred: true,
    deferredReason: "AGI 检索「督导」「片区」均为 0；门店分组/标签/区域/员工档案接口当前令牌均 HTTP 403；需开权限并定义督导对应关系后才可启用",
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
    deferredReason: "取数器 fetchAndeWarning 已实现（保质期临期/预警标签的条码集合作替代），但 AGI 无「安得是否预警」标记，用临期口径会把预警项全标『是』，需你确认替代规则后再启用",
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
