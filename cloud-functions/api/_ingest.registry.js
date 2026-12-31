/* 通道 A（接口直接拉取）模块注册表 —— 配置驱动，改代码只需补这里的占位项。
 *
 * 设计约束：
 * 1. 每个模块一条配置；abilityCode / path 用占位符（以 "TODO" 开头），补齐即视为「已接入」。
 * 2. 未接入的模块不报错：/api/ingest/modules 返回 status="not-connected"，/api/ingest/dataset 返回 409 NOT_CONNECTED。
 * 3. 核验表（order-check）与安得预警（ande-warning）本轮不实现，分别标记为 channel="B" / status="deferred"。
 * 4. requiredColumns 支持「多选一」分组：每组命中任意一个列名即通过（例如 部门/大类/品类 三选一）。
 *    标 verified:true 的列名来自 _warehouse.js 实际解析代码；verified:false 为待联调确认的保守占位。
 */

const TODO = "TODO_ABILITY_CODE";

/* 通道 A：12 个模块里除 ande-warning（本轮暂缓）之外可自动更新的 11 个 */
export const INGEST_MODULES = [
  {
    key: "abc-analysis", name: "ABC分析", channel: "A", freq: "daily",
    /* 已用真实接入实现（lemeng-sync.js）确认：AGI 网关 https://cloud.nhsoft.cn/agi/api，
       能力路径 /nhsoft.report.ai.abcanalysis.find，Bearer pt_ 令牌；返回 result.rows 为对象数组
       （字段含 branch_num / branch_name / item_code / sale_money 等）。 */
    abilityCode: "nhsoft.report.ai.abcanalysis.find",
    path: "/nhsoft.report.ai.abcanalysis.find",
    transport: "rest", dedicated: "/api/lemeng-sync",
    sheetName: "ABC分析",
    requiredColumns: [["branch_num", "branch_name"], ["item_code"]],
    verified: true, minRows: 1000, dateField: "dataDate",
    warnDelta: 0.4, rejectDelta: 0.75
  },
  {
    key: "dept-summary", name: "部门汇总", channel: "A", freq: "daily",
    abilityCode: `${TODO}_dept_summary`, path: "/api/agi/dept-summary",
    sheetName: "部门汇总",
    requiredColumns: [["部门", "大类", "品类"], ["配送金额合计", "配送金额", "实际额", "销售金额"]],
    verified: true, minRows: 5, dateField: "dataDate",
    warnDelta: 0.3, rejectDelta: 0.6
  },
  {
    key: "guiyang-stock", name: "贵阳可用库存", channel: "A", freq: "daily",
    abilityCode: `${TODO}_guiyang_stock`, path: "/api/agi/guiyang-stock",
    sheetName: "贵阳可用库存",
    requiredColumns: [["商品代码", "商品编码"], ["库存数量"]],
    verified: false, minRows: 10, dateField: "dataDate",
    warnDelta: 0.3, rejectDelta: 0.6
  },
  {
    key: "guiyang-audit", name: "贵阳日期审核淘汰", channel: "A", freq: "daily",
    abilityCode: `${TODO}_guiyang_audit`, path: "/api/agi/guiyang-audit",
    sheetName: "日期审核淘汰",
    requiredColumns: [["商品代码", "商品编码"]],
    verified: false, minRows: 1, dateField: "dataDate",
    warnDelta: 0.5, rejectDelta: 0.8
  },
  {
    key: "store-goods", name: "门店商品汇总", channel: "A", freq: "daily",
    abilityCode: `${TODO}_store_goods`, path: "/api/agi/store-goods",
    sheetName: "门店商品汇总",
    requiredColumns: [["调往门店名称", "门店名称"], ["商品代码"], ["配送数量"], ["配送金额"]],
    verified: true, minRows: 100, dateField: "dataDate",
    warnDelta: 0.3, rejectDelta: 0.6
  },
  {
    key: "store-business-daily", name: "门店-营业日汇总", channel: "A", freq: "daily",
    abilityCode: `${TODO}_store_business_daily`, path: "/api/agi/store-business-daily",
    sheetName: "营业日汇总",
    requiredColumns: [["门店名称", "调往门店名称"], ["日期", "营业日期"], ["实际额(元)", "实际金额", "销售额"]],
    verified: true, minRows: 100, dateField: "dataDate",
    warnDelta: 0.3, rejectDelta: 0.6
  },
  {
    key: "wholesale-orders", name: "批发订单明细", channel: "A", freq: "daily",
    abilityCode: `${TODO}_wholesale_orders`, path: "/api/agi/wholesale-orders",
    sheetName: "批发订单明细",
    requiredColumns: [["商品编码", "商品代码"]],
    verified: false, minRows: 10, dateField: "dataDate",
    warnDelta: 0.4, rejectDelta: 0.75
  },
  {
    key: "region-stock", name: "全区库存查询-商品库存", channel: "A", freq: "daily",
    abilityCode: `${TODO}_region_stock`, path: "/api/agi/region-stock",
    sheetName: "商品库存",
    requiredColumns: [["门店名称"], ["商品代码"], ["库存数量"], ["商品类别"]],
    verified: true, minRows: 1000, dateField: "dataDate",
    warnDelta: 0.25, rejectDelta: 0.5
  },
  {
    key: "goods-summary", name: "商品汇总", channel: "A", freq: "daily",
    abilityCode: `${TODO}_goods_summary`, path: "/api/agi/goods-summary",
    sheetName: "商品汇总",
    requiredColumns: [["商品编码"], ["商品名称"], ["大类"], ["供应商"]],
    verified: true, minRows: 1000, dateField: "dataDate",
    warnDelta: 0.25, rejectDelta: 0.5
  },
  {
    key: "store-sales-plan", name: "门店销售计划", channel: "A", freq: "monthly",
    abilityCode: `${TODO}_store_sales_plan`, path: "/api/agi/store-sales-plan",
    sheetName: "门店销售计划",
    requiredColumns: [["门店名称"], ["计划额(元)", "计划金额"]],
    verified: false, minRows: 5, dateField: "month",
    warnDelta: 0.5, rejectDelta: 0.85
  },
  {
    key: "supervisor-areas", name: "督导片区划分对照表", channel: "A", freq: "monthly",
    abilityCode: `${TODO}_supervisor_areas`, path: "/api/agi/supervisor-areas",
    sheetName: "督导片区",
    requiredColumns: [["门店名称"], ["督导"]],
    verified: false, minRows: 5, dateField: "month",
    warnDelta: 0.5, rejectDelta: 0.85
  },
  /* ---- 本轮不实现，仅登记状态，避免前端把它们当成「接入中」---- */
  {
    key: "ande-warning", name: "安得预警", channel: "A", freq: "daily", deferred: true,
    deferredReason: "用户要求放到最后；解析口径涉及 F 列货品 69 码匹配临期商品，需先确认字段",
    abilityCode: TODO, path: "",
    sheetName: "安得预警", requiredColumns: [], verified: false, minRows: 1,
    dateField: "dataDate", warnDelta: 0.5, rejectDelta: 0.8
  },
  {
    key: "order-check", name: "铜仁云聚仓订货数据日常核验", channel: "B", freq: "daily", deferred: true,
    deferredReason: "核验表需二次加工生成，走通道 B（解析入库），本轮保持人工上传",
    abilityCode: TODO, path: "",
    sheetName: "1、自动订货表-底表",
    requiredColumns: [["商品编码"], ["贵铜配ABC"], ["是否新品"]],
    verified: true, minRows: 3000, dateField: "dataDate",
    warnDelta: 0.3, rejectDelta: 0.6
  }
];

const BY_KEY = new Map(INGEST_MODULES.map(m => [m.key, m]));

export function isPlaceholder(v) {
  return !v || /^TODO/i.test(String(v).trim());
}

/* 单个模块的接入状态：ready / not-connected / deferred / unknown */
export function ingestStatusOf(key) {
  const cfg = BY_KEY.get(key);
  if (!cfg) return { key, status: "unknown", reason: "未在通道 A 注册表中登记" };
  const base = { key: cfg.key, name: cfg.name, channel: cfg.channel, freq: cfg.freq,
    abilityCode: cfg.abilityCode, sheetName: cfg.sheetName, minRows: cfg.minRows,
    requiredColumns: cfg.requiredColumns, verified: !!cfg.verified };
  if (cfg.deferred) return { ...base, status: "deferred", reason: cfg.deferredReason || "本轮暂缓" };
  if (isPlaceholder(cfg.abilityCode) || isPlaceholder(cfg.path))
    return { ...base, status: "not-connected", reason: "缺少 ability_code / 接口路径，补全注册表即可启用" };
  return { ...base, status: "ready", reason: "" };
}

export function listIngestStatus() {
  return INGEST_MODULES.map(m => ingestStatusOf(m.key));
}

export function getIngestConfig(key) {
  return BY_KEY.get(key) || null;
}

/* 已接入（ready）的模块，供 /api/ingest/pull 与 Actions 脚本使用 */
export function readyModules() {
  return INGEST_MODULES.filter(m => ingestStatusOf(m.key).status === "ready");
}
