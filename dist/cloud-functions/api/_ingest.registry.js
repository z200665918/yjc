/* 通道 A（乐檬 AGI 接口直取）模块注册表 —— 配置驱动，接入一个模块只改这里 + _lemeng-sync.js 的取数器。
 *
 * 状态：
 *   ready         已实测可用：ability 接口返回的数据经转换后可直接驱动看板派生
 *   not-connected 暂未找到与源表口径一致的接口，继续人工上传
 *   deferred      暂缓（核验表需二次加工 / 解析口径待确认）
 *
 * 转换后的快照表头统一使用中文列名（与 _warehouse.js 解析器 col() 的标签一致）；
 * headerRow 指定表头在快照 sheet 里的行下标（0 基）：_warehouse.js 用
 * sheetWithHeader(snap, 2, [/工作表0|营业日/]) 取表头，因此接口快照需 headerRow:2，
 * 由 _ingest.js 在写入前补两行前置说明，sheet 名沿用各模块原有候选（部门汇总 / 营业日汇总 / 门店商品汇总 / ABC分析）。
 */

export const AGI_GATEWAY = "https://cloud.nhsoft.cn/agi/api";

export const INGEST_MODULES = [
  {
    key: "abc-analysis", name: "ABC分析", channel: "A", freq: "daily",
    /* 接口 nhsoft.report.ai.abcanalysis.find 实测：84 家门店全量 13.6 万行、原始响应约 120MB（34 字段/行）。
       本地实测约 55 秒；线上云函数实测 110 秒仍未下载完（已超 120 秒上限）→ 暂不纳入自动同步，保留人工上传。
       取数器已写好（_lemeng-sync.js fetchAbc，流式逐行解析），待平台时长/带宽允许或改为分批暂存后把 abilityCode 填回即可启用。 */
    abilityCode: "TODO_ABC_HEAVY", sheetName: "ABC分析",
    requiredColumns: [["门店编号", "门店名称"], ["商品代码"], ["商品名称"], ["销售金额"]],
    verified: false, minRows: 1000, dateField: "dataDate",
    warnDelta: 0.3, rejectDelta: 0.6, headerRow: 2,
    note: "接口单次返回约 120MB（13.6 万行 × 34 字段），线上云函数 120 秒内无法完成取数入库（实测 110 秒超时），暂保留人工上传"
  },
  {
    key: "dept-summary", name: "部门汇总", channel: "A", freq: "daily",
    abilityCode: "nhsoft.report.ai.categorydistribution.find",
    sheetName: "部门汇总",
    requiredColumns: [["部门"], ["配送金额合计"]],
    verified: true, minRows: 5, dateField: "dataDate",
    warnDelta: 0.3, rejectDelta: 0.6, headerRow: 2
  },
  {
    key: "store-business-daily", name: "门店-营业日汇总", channel: "A", freq: "daily",
    abilityCode: "nhsoft.report.ai.itemtransfer.find",
    sheetName: "营业日汇总",
    requiredColumns: [["营业日"], ["调往门店名称", "门店名称"], ["配送金额合计"]],
    verified: true, minRows: 100, dateField: "dataDate",
    warnDelta: 0.35, rejectDelta: 0.7, headerRow: 2
  },
  {
    key: "store-goods", name: "门店商品汇总", channel: "A", freq: "daily",
    abilityCode: "nhsoft.report.ai.itemtransfer.find",
    sheetName: "门店商品汇总",
    requiredColumns: [["调往门店名称", "门店名称"], ["商品代码"], ["配送数量"], ["配送金额"]],
    verified: true, minRows: 1000, dateField: "dataDate",
    warnDelta: 0.3, rejectDelta: 0.6, headerRow: 2
  },
  {
    key: "region-stock", name: "全区库存查询-商品库存", channel: "A", freq: "daily",
    abilityCode: "TODO_REGION_STOCK", sheetName: "商品库存",
    requiredColumns: [["门店名称"], ["商品代码"], ["库存数量"], ["商品类别"]],
    verified: false, minRows: 1000, dateField: "dataDate",
    warnDelta: 0.25, rejectDelta: 0.5,
    note: "库存接口按门店分页（单店约 4000 行、85 店约 34 万行），单次云函数 120 秒内跑完有风险，暂保留人工上传"
  },
  {
    key: "goods-summary", name: "商品汇总", channel: "A", freq: "daily",
    abilityCode: "TODO_GOODS_SUMMARY", sheetName: "商品汇总",
    requiredColumns: [["商品编码", "商品代码"], ["商品名称"], ["大类"], ["供应商"]],
    verified: false, minRows: 1000, dateField: "dataDate",
    warnDelta: 0.25, rejectDelta: 0.5,
    note: "进销存汇总需跨多个接口拼装，暂保留人工上传"
  },
  {
    key: "wholesale-orders", name: "批发订单明细", channel: "A", freq: "daily",
    abilityCode: "TODO_WHOLESALE_ORDERS", sheetName: "批发订单明细",
    requiredColumns: [["商品编码", "商品代码"]],
    verified: false, minRows: 10, dateField: "dataDate",
    warnDelta: 0.4, rejectDelta: 0.75,
    note: "批发订单明细接口口径待核对，暂保留人工上传"
  },
  {
    key: "guiyang-stock", name: "贵阳可用库存", channel: "A", freq: "daily",
    abilityCode: "TODO_GUIYANG_STOCK", sheetName: "贵阳可用库存",
    requiredColumns: [["商品代码", "商品编码"], ["库存数量"]],
    verified: false, minRows: 10, dateField: "dataDate",
    warnDelta: 0.3, rejectDelta: 0.6,
    note: "贵阳仓专用库存口径待确认，暂保留人工上传"
  },
  {
    key: "guiyang-audit", name: "贵阳日期审核淘汰", channel: "A", freq: "daily",
    abilityCode: "TODO_GUIYANG_AUDIT", sheetName: "日期审核淘汰",
    requiredColumns: [["商品代码", "商品编码"]],
    verified: false, minRows: 1, dateField: "dataDate",
    warnDelta: 0.5, rejectDelta: 0.8,
    note: "日期审核淘汰清单口径待确认，暂保留人工上传"
  },
  {
    key: "store-sales-plan", name: "门店销售计划", channel: "A", freq: "monthly",
    abilityCode: "TODO_STORE_SALES_PLAN", sheetName: "门店销售计划",
    requiredColumns: [["门店名称"], ["计划额(元)", "计划金额"]],
    verified: false, minRows: 5, dateField: "month",
    warnDelta: 0.5, rejectDelta: 0.85,
    note: "月度计划来源待确认，暂保留人工上传"
  },
  {
    key: "supervisor-areas", name: "督导片区划分对照表", channel: "A", freq: "monthly",
    abilityCode: "TODO_SUPERVISOR_AREAS", sheetName: "督导片区",
    requiredColumns: [["门店名称"], ["督导"]],
    verified: false, minRows: 5, dateField: "month",
    warnDelta: 0.5, rejectDelta: 0.85,
    note: "片区/督导对应关系接口暂无，暂保留人工上传"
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
    key: "ande-warning", name: "安得预警", channel: "A", freq: "daily", deferred: true,
    deferredReason: "解析口径涉及 F 列货品 69 码匹配临期商品，需先确认字段",
    abilityCode: "TODO_ANDE_WARNING", sheetName: "安得预警",
    requiredColumns: [], verified: false, minRows: 1, dateField: "dataDate",
    warnDelta: 0.5, rejectDelta: 0.8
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
