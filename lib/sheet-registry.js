/* 表格编号管理：统一维护两个工作簿的 Sheet 编号、规范名称与用途。
   编号格式：NN_规范名称（如 01_使用说明、04_铜仁缺货率统计）。
   读取时同时兼容带编号与不带编号的 Sheet 名，避免手工改名或漏表导致错位。 */
const XLSX = require("xlsx");

const NUM_PREFIX = /^\s*(\d{1,2})\s*[_\-\s、.]\s*/;

/* 看板数据工作簿（唯一权威数据源）Sheet 编号目录 */
const MAIN_SHEETS = [
  { no: 1,  name: "使用说明",   role: "字段说明、更新时间与编号索引",             daily: "否" },
  { no: 2,  name: "每日数据",   role: "日计划 / 实际额（万元）",                 daily: "是" },
  { no: 3,  name: "区域数据",   role: "区域计划 / 实际额（万元）",               daily: "是" },
  { no: 4,  name: "门店日数据", role: "门店日计划 / 实际（元，含区域）",          daily: "是" },
  { no: 5,  name: "门店清单",   role: "门店与区域关联（用户维护，不可清空）",     daily: "否" },
  { no: 6,  name: "品类日数据", role: "品类日计划 / 实际（万元）",               daily: "是" },
  { no: 7,  name: "大仓库存",   role: "经营分析：大仓库存明细",                   daily: "按期" },
  { no: 8,  name: "销售明细",   role: "经营分析：门店销售明细",                   daily: "按期" },
  { no: 9,  name: "配送明细",   role: "经营分析：门店配送明细",                   daily: "按期" },
  { no: 10, name: "门店库存",   role: "经营分析：门店库存明细",                   daily: "按期" }
];

/* 缺货看板数据模板 Sheet 编号目录 */
const SHORTAGE_SHEETS = [
  { no: 1,  name: "使用说明",       role: "模板结构与更新方法（本页）",           daily: "否" },
  { no: 2,  name: "大仓重点指标",   role: "当日缺货汇总指标",                     daily: "自动生成" },
  { no: 3,  name: "数据日期",       role: "看板归档日期",                         daily: "自动生成" },
  { no: 4,  name: "铜仁缺货率统计", role: "铜仁大类缺货统计",                     daily: "是" },
  { no: 5,  name: "铜仁缺货明细",   role: "铜仁缺货明细",                         daily: "是" },
  { no: 6,  name: "贵阳当前库存",   role: "贵阳库存与缺货",                       daily: "是" },
  { no: 7,  name: "分类映射",       role: "商品代码 → 品类 / ABC",                daily: "是" },
  { no: 8,  name: "商品档案分类",   role: "商品代码 → 商品部门",                  daily: "是" },
  { no: 9,  name: "贵阳N列分类",    role: "贵阳商品部门分类",                     daily: "是" },
  { no: 10, name: "供应商映射",     role: "条码 / 代码 / 名称 → 供应商",          daily: "是" },
  { no: 11, name: "临期商品预警",   role: "临期预警明细",                         daily: "是" },
  { no: 12, name: "滞销商品预警",   role: "滞销预警明细",                         daily: "是" },
  { no: 13, name: "促销进度跟进",   role: "促销跟进明细",                         daily: "是" },
  { no: 14, name: "AW缺货清单",     role: "还原后缺货率清单",                     daily: "是" },
  { no: 15, name: "当日缺货清单",   role: "缺货清单明细",                         daily: "是" },
  { no: 16, name: "日期审核淘汰",   role: "缺货原因匹配",                         daily: "是" },
  { no: 17, name: "批发订单明细",   role: "到货时间匹配",                         daily: "是" }
];

/* 统一导入模板 Sheet 编号目录：把「看板数据」核心表与「缺货看板数据」全部表整合到单一工作簿，
   统一从 01 连续编号，规范名保持唯一（使用说明只保留一份）。 */
const UNIFIED_SHEETS = [
  { no: 1,  name: "使用说明",       role: "统一模板结构与更新方法（本页）",       group: "说明", daily: "否" },
  { no: 2,  name: "每日数据",       role: "日计划 / 实际额（万元）",             group: "看板数据", daily: "是" },
  { no: 3,  name: "区域数据",       role: "区域计划 / 实际额（万元）",           group: "看板数据", daily: "是" },
  { no: 4,  name: "门店日数据",     role: "门店日计划 / 实际（元，含区域）",      group: "看板数据", daily: "是" },
  { no: 5,  name: "门店清单",       role: "门店与区域关联（用户维护，不可清空）", group: "看板数据", daily: "否" },
  { no: 6,  name: "品类日数据",     role: "品类日计划 / 实际（万元）",           group: "看板数据", daily: "是" },
  ...SHORTAGE_SHEETS.filter(s => s.name !== "使用说明").map((s, i) => ({
    no: 7 + i, name: s.name, role: s.role, group: "缺货看板数据", daily: s.daily
  }))
];

function numberedName(no, name) {
  return `${String(no).padStart(2, "0")}_${name}`;
}

function canonicalName(name) {
  return String(name || "").trim().replace(NUM_PREFIX, "").trim();
}

function sheetNumber(name) {
  const m = String(name || "").trim().match(NUM_PREFIX);
  return m ? Number(m[1]) : null;
}

function sheetNamesOf(wb) {
  return wb && wb.SheetNames ? wb.SheetNames : Object.keys((wb && wb.Sheets) || {});
}

/* 同时支持带编号与不带编号的 Sheet 名，返回实际工作表名 */
function resolveSheetName(wb, name) {
  const target = canonicalName(name);
  const names = sheetNamesOf(wb);
  if (wb && wb.Sheets && wb.Sheets[name]) return name;
  if (wb && wb.Sheets && wb.Sheets[target]) return target;
  return names.find(s => canonicalName(s) === target) || null;
}

function findSheet(wb, name) {
  const actual = resolveSheetName(wb, name);
  return actual ? wb.Sheets[actual] : null;
}

function rowsOf(wb, name) {
  const ws = findSheet(wb, name);
  if (!ws) throw new Error(`数据模板缺少 Sheet：${name}`);
  return XLSX.utils.sheet_to_json(ws, { header: 1, raw: true, defval: "", blankrows: false });
}

function optionalRows(wb, name) {
  return findSheet(wb, name) ? rowsOf(wb, name).slice(1) : [];
}

function missingSheets(wb, catalog, requiredNames) {
  const names = requiredNames || catalog.map(s => s.name);
  return names.filter(n => !findSheet(wb, n));
}

/* 生成「表格编号对照表」用于写入使用说明 */
function sheetIndexRows(catalog) {
  return [["编号", "Sheet 名称", "用途", "每日更新"]].concat(
    catalog.map(s => [numberedName(s.no, s.name), s.name, s.role, s.daily])
  );
}

/* 按目录顺序重命名工作簿 Sheet：
   mode="numbered" 生成带编号模板；mode="canonical" 还原为规范名称写入权威工作簿。 */
function renameSheets(wb, catalog, mode) {
  const byCanonical = new Map();
  for (const s of catalog) {
    const actual = resolveSheetName(wb, s.name);
    if (!actual) continue;
    const target = mode === "numbered" ? numberedName(s.no, s.name) : s.name;
    byCanonical.set(s.name, { from: actual, to: target, no: s.no });
  }
  for (const { from, to } of byCanonical.values()) {
    if (from === to) continue;
    wb.Sheets[to] = wb.Sheets[from];
    delete wb.Sheets[from];
  }
  const order = catalog.map(s => (byCanonical.get(s.name) || {}).to).filter(Boolean);
  const extras = Object.keys(wb.Sheets).filter(n => !order.includes(n));
  wb.SheetNames = order.concat(extras);
}

module.exports = {
  MAIN_SHEETS, SHORTAGE_SHEETS, UNIFIED_SHEETS,
  numberedName, canonicalName, sheetNumber, sheetNamesOf,
  resolveSheetName, findSheet, rowsOf, optionalRows,
  missingSheets, sheetIndexRows, renameSheets
};
