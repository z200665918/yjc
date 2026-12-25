const fs = require("fs");
const path = require("path");
const XLSX = require("xlsx");
const registry = require("../lib/sheet-registry");

const ROOT = path.join(__dirname, "..");
const OUT = path.join(ROOT, "缺货看板数据.xlsx");
const SOURCES = {
  short: "", // 12-21 起铜仁缺货改为从核验表底表 AL<BY 取数，不再依赖《类别商品缺货率统计》
  archive: "C:/Users/Administrator/OneDrive/文档/2026铜仁/铜仁采购2026/铜仁采购/商品档案数据/档案26-12-21.xlsx",
  dateAudit: "C:/Users/Administrator/OneDrive/文档/2026铜仁/铜仁采购2026/铜仁采购/采购到货情况跟进/12月/12-23/看板数据/1223贵阳日期审核淘汰.xlsx",
  batchOrder: "C:/Users/Administrator/OneDrive/文档/2026铜仁/铜仁采购2026/铜仁采购/采购到货情况跟进/12月/12-23/看板数据/1223批发订单明细.xlsx",
  guiyang: "C:/Users/Administrator/OneDrive/文档/2026铜仁/铜仁采购2026/铜仁采购/采购到货情况跟进/12月/12-23/看板数据/1223贵阳可用库存.xlsx",
  order: "C:/Users/Administrator/OneDrive/文档/2026铜仁/铜仁采购2026/铜仁采购/采购到货情况跟进/12月/12-23/看板数据/铜仁云聚仓订货数据日常核验-1223_releast.xlsm",
  goods: "C:/Users/Administrator/OneDrive/文档/2026铜仁/铜仁采购2026/铜仁采购/采购到货情况跟进/12月/12-23/看板数据/1223商品汇总.xlsx",
  ande: "C:/Users/Administrator/OneDrive/文档/2026铜仁/铜仁采购2026/铜仁采购/安德库存预警/12月/12.11库存预警.xlsx"
};
const ORDER_FILE = process.env.ORDER_FILE || SOURCES.order;

function rowsOf(wb, sheet) {
  const ws = wb.Sheets[sheet];
  if (!ws) throw new Error(`源文件缺少 Sheet：${sheet}`);
  return XLSX.utils.sheet_to_json(ws, { header: 1, raw: true, defval: "", blankrows: false });
}
const SHEET_NO = new Map(registry.SHORTAGE_SHEETS.map(s => [s.name, s.no]));
function addSheet(wb, name, rows) {
  const no = SHEET_NO.get(name);
  if (!no) throw new Error(`Sheet 未在编号目录中登记：${name}`);
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows), registry.numberedName(no, name));
}
function text(v) {
  return v === undefined || v === null ? "" : String(v).trim();
}
function num(v) {
  const n = Number(String(v ?? "").replace(/,/g, ""));
  return Number.isFinite(n) ? n : 0;
}
function normCode(v) {
  let s = text(v).replace(/\s+/g, "");
  if (/^\d+\.0+$/.test(s)) s = s.replace(/\.0+$/, "");
  return s;
}
function intText(n) {
  return Math.round(n).toLocaleString("zh-CN");
}
function normalizeCategory(v) {
  let s = text(v);
  const i = s.indexOf("|");
  if (i >= 0) s = s.slice(i + 1);
  if (!s || s === "-") return "未分类";
  if (s.startsWith("酒水")) return "酒水";
  if (s.startsWith("粮油")) return "粮油";
  if (s.startsWith("日化")) return "日化";
  if (s.startsWith("百货")) return "百货";
  if (s.includes("牛奶")) return "牛奶";
  if (s.startsWith("散称")) return "散称食品";
  if (s.startsWith("食品") || s === "定量食品") return "休食";
  return "未分类";
}
function serialOf(md) {
  const [m, d] = text(md).split("-").map(Number);
  const year = new Date().getUTCFullYear();
  return (Date.UTC(year, m - 1, d) - Date.UTC(1899, 11, 30)) / 86400000;
}
function serialToMd(v) {
  const n = Math.round(Number(v));
  if (!Number.isFinite(n)) return "";
  const d = new Date(Date.UTC(1899, 11, 30) + n * 86400000);
  return `${d.getUTCMonth() + 1}-${d.getUTCDate()}`;
}
function dateKey(md) {
  const [m, d] = text(md).split("-").map(Number);
  return (Number.isFinite(m) ? m : 0) * 100 + (Number.isFinite(d) ? d : 0);
}
function toYmd(v) {
  if (v === undefined || v === null || v === "") return "";
  if (typeof v === "number" && Number.isFinite(v)) {
    if (v > 20000000) {
      const s = String(Math.round(v));
      return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;
    }
    const d = new Date(Date.UTC(1899, 11, 30) + Math.round(v) * 86400000);
    return d.toISOString().slice(0, 10);
  }
  const s = String(v).trim();
  let m = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/);
  if (m) return `${m[1]}-${m[2].padStart(2, "0")}-${m[3].padStart(2, "0")}`;
  m = s.match(/^(\d{4})(\d{2})(\d{2})$/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  return "";
}
function dayDiff(a, b) {
  const [ay, am, ad] = a.split("-").map(Number);
  const [by, bm, bd] = b.split("-").map(Number);
  if (![ay, am, ad, by, bm, bd].every(Number.isFinite)) return 0;
  return Math.round((Date.UTC(by, bm - 1, bd) - Date.UTC(ay, am - 1, ad)) / 86400000);
}
function latestOrderFile() {
  const base = "C:/Users/Administrator/OneDrive/文档/2026铜仁/铜仁采购2026/铜仁采购/采购到货情况跟进/12月";
  let best = "", bestKey = 0;
  try {
    for (const dir of fs.readdirSync(base)) {
      if (!/^\d{2}-\d{2}$/.test(dir)) continue;
      for (const fullDir of [path.join(base, dir), path.join(base, dir, "看板数据"), path.join(base, dir, "数据看板"), path.join(base, dir, "看板数据更新")]) {
        if (!fs.existsSync(fullDir)) continue;
        for (const file of fs.readdirSync(fullDir)) {
          const m = file.match(/^铜仁云聚仓订货数据日常核验-(\d{4})_releast\.xlsm$/);
          if (!m) continue;
          const key = Number(m[1]);
          if (key > bestKey) { bestKey = key; best = path.join(fullDir, file); }
        }
      }
    }
  } catch (_) {}
  return best || SOURCES.order;
}
function latestDateOf(rows) {
  for (let i = rows.length - 1; i >= 3; i--) {
    const label = text(rows[i][0]);
    if (/^\d{1,2}-\d{1,2}$/.test(label)) return label;
  }
  return "";
}

const wbArchive = XLSX.readFile(SOURCES.archive, { cellDates: false, sheets: ["商品档案导出"] });
const wbGy = XLSX.readFile(SOURCES.guiyang, { cellDates: false, sheets: ["工作表0"] });

/* 日期审核淘汰表 / 批发订单明细：按商品代码匹配，用于缺货清单的缺货原因与到货时间 */
function collectCodesByHeader(wb, sheetName, codeLabel) {
  const sheet = wb.Sheets[sheetName];
  if (!sheet) return new Set();
  const rows = XLSX.utils.sheet_to_json(sheet, { header: 1, raw: true, defval: "", blankrows: false });
  const hIdx = rows.findIndex(r => r.map(text).includes(codeLabel));
  if (hIdx < 0) return new Set();
  const codeCol = rows[hIdx].map(text).indexOf(codeLabel);
  const set = new Set();
  for (let i = hIdx + 1; i < rows.length; i++) {
    const code = normCode(rows[i][codeCol]);
    if (code) set.add(code);
  }
  return set;
}
const dateAuditCodes = collectCodesByHeader(XLSX.readFile(SOURCES.dateAudit, { cellDates: false }), "Sheet1", "商品代码");
const batchOrderCodes = collectCodesByHeader(XLSX.readFile(SOURCES.batchOrder, { cellDates: false }), "工作表0", "商品代码");
const dateAuditSheet = [["商品代码"]].concat([...dateAuditCodes].map(c => [c]));
const batchOrderSheet = [["商品代码"]].concat([...batchOrderCodes].map(c => [c]));

const gyRows = rowsOf(wbGy, "工作表0");
const archiveAllRows = rowsOf(wbArchive, "商品档案导出");
/* 商品档案用于品类映射；贵阳 A 类按 M列“总部畅销商品”=A类商品 判定；铜仁 A 类仍以核验表底表 W列为准 */
const archiveHeaderIdx = archiveAllRows.findIndex(r => r.map(text).includes("商品代码"));
if (archiveHeaderIdx < 0) throw new Error("商品档案缺少表头：商品代码");
const archiveHeader = archiveAllRows[archiveHeaderIdx].map(text);
const ARCH = {
  code: archiveHeader.indexOf("商品代码"),
  topCat: archiveHeader.indexOf("顶级大类"),
  dept: archiveHeader.indexOf("商品部门"),
  gyAbc: archiveHeader.indexOf("总部畅销商品") // M列（索引12）
};
if (ARCH.gyAbc < 0) throw new Error("商品档案缺少表头：总部畅销商品（M列）");
const gyACodes = new Set();
const gyAbcByCode = new Map();
for (const r of archiveAllRows.slice(archiveHeaderIdx + 1)) {
  const code = normCode(r[ARCH.code]);
  const raw = text(r[ARCH.gyAbc]);
  if (!code) continue;
  const letter = raw.charAt(0).toUpperCase();
  if (!gyAbcByCode.has(code)) gyAbcByCode.set(code, /^[ABC]/.test(letter) ? letter : "");
  if (raw === "A类商品" || letter === "A") gyACodes.add(code);
}
const archiveData = archiveAllRows.slice(archiveHeaderIdx + 1);
const wbOrder = XLSX.readFile(ORDER_FILE, {
  cellDates: false,
  sheets: ["1、自动订货表-底表", "基础数据-当日库存表-日更新", "基础数据-日均配送量-日更新", "滞销促销情况-根据促销更新", "商品档案表"]
});
const orderData = rowsOf(wbOrder, "1、自动订货表-底表").slice(2);
const orderHeader = rowsOf(wbOrder, "1、自动订货表-底表")[1].map(text);
const exactOrderCol = label => orderHeader.findIndex(h => h === label);
const SUPPLIER_COL = exactOrderCol("供应商");
if (SUPPLIER_COL < 0) throw new Error("核验表关键列缺失：供应商");

/* ===== 12-21 起：铜仁缺货改从核验表底表《1、自动订货表-底表》取数 =====
   缺货判定：AL列(当前库存) < BY列(配送系数)；部门取 S列(大类)；铜仁A类取 W列(贵铜配ABC)=A
   最小配送量：AL > 0 且 AL < BY（在明细中 stock=r[24]=AL、minQty=r[20]=BY，下游条件天然等价） */
const COL = {
  code: 1, barcode: 2, name: 3, spec: 4,
  dept: exactOrderCol("大类"),
  subCat: exactOrderCol("商品类别"),
  abc: exactOrderCol("贵铜配ABC"),
  deliverUnit: exactOrderCol("配送单位"),
  stockUnit: exactOrderCol("库存单位"),
  al: exactOrderCol("当前库存"),
  av: exactOrderCol("理论大仓库存数量"),
  by: 76, // BY列配送系数（L列也叫“配送系数”，必须用固定索引 76）
  supplier: SUPPLIER_COL
};
if ([COL.dept, COL.subCat, COL.abc, COL.al, COL.av].some(i => i < 0)) throw new Error("底表关键列缺失：大类/商品类别/贵铜配ABC/当前库存/理论大仓库存数量");

/* 贵阳缺货对齐铜仁：按商品代码从底表 BY 列取配送系数，写入「贵阳当前库存」第16列；未匹配兜底 1 */
const byByCode = new Map();
for (const r of orderData) {
  const c = normCode(r[COL.code]);
  if (c && !byByCode.has(c)) byByCode.set(c, num(r[COL.by]));
}
gyRows[2].push("配送系数");
for (let i = 3; i < gyRows.length; i++) {
  const c = normCode(gyRows[i][1]);
  gyRows[i].push(c && byByCode.has(c) ? byByCode.get(c) : 1);
}

const orderDateM = path.basename(ORDER_FILE).match(/-(\d{4})_releast/);
const date = orderDateM ? `${Number(orderDateM[1].slice(0, 2))}-${Number(orderDateM[1].slice(2))}` : (() => { const d = new Date(); return `${d.getMonth() + 1}-${d.getDate()}`; })();
const isShort = r => num(r[COL.al]) < num(r[COL.by]);
const isAof = r => text(r[COL.abc]).charAt(0).toUpperCase() === "A";
const shortSeen = new Set();
const shortItems = [];
for (const r of orderData) {
  const code = normCode(r[COL.code]);
  if (!code || shortSeen.has(code) || !isShort(r)) continue;
  shortSeen.add(code);
  shortItems.push({
    code, barcode: text(r[COL.barcode]), name: text(r[COL.name]),
    dept: text(r[COL.dept]), subCat: text(r[COL.subCat]), abc: text(r[COL.abc]),
    spec: text(r[COL.spec]), deliverUnit: text(r[COL.deliverUnit]), stockUnit: text(r[COL.stockUnit]),
    al: num(r[COL.al]), by: num(r[COL.by]), av: num(r[COL.av]), supplier: text(r[COL.supplier])
  });
}
const CATEGORY_STARTS = [2, 10, 18, 26, 34, 42, 50];
const summaryNames = ["酒水", "粮油", "休食", "日化", "百货", "散称食品", "牛奶"];
/* S列大类 → 7大标准类映射：底表用“定量食品”，统计表口径为“休食” */
const catAlias = { "定量食品": "休食", "散装食品": "散称食品" };
const stdCat = s => catAlias[text(s)] || text(s) || "未分类";
const summaryRows = [["2026年缺货率报表(贵州铜仁配送中心仓库)"], [], []];
CATEGORY_STARTS.forEach((start, i) => {
  summaryRows[1][start - 1] = summaryNames[i];
  ["总SKU", "库存SKU", "缺货SKU", "库存金额(万)", "缺货率", "A类总SKU", "A类缺货SKU", "A类缺货率"].forEach((h, j) => { summaryRows[2][start - 1 + j] = h; });
});
const statLine = [date];
CATEGORY_STARTS.forEach((start, i) => {
  const cat = summaryNames[i];
  const all = orderData.filter(r => stdCat(r[COL.dept]) === cat);
  const shorts = all.filter(isShort);
  const totalSku = all.length, shortCount = shorts.length;
  const aAll = all.filter(isAof), aShort = shorts.filter(isAof).length;
  const amountWan = Math.round(all.reduce((s, r) => s + num(r[COL.al]), 0) / 10000 * 10) / 10;
  statLine[start - 1] = totalSku;
  statLine[start] = totalSku - shortCount;
  statLine[start + 1] = shortCount;
  statLine[start + 2] = amountWan;
  statLine[start + 3] = totalSku ? (shortCount / totalSku * 100).toFixed(1) + "%" : "0%";
  statLine[start + 4] = aAll.length;
  statLine[start + 5] = aShort;
  statLine[start + 6] = aAll.length ? (aShort / aAll.length * 100).toFixed(1) + "%" : "0%";
});
summaryRows.push(statLine);
const detailRows = [["序号", "配送中心编码", "配送中心名称", "仓库编码", "仓库名称", "统计日期", "取数时间", "商品编码", "商品代码", "商品条码", "商品名称", "商品部门", "商品类别代码", "商品类别名称", "商品顶级类别代码", "商品顶级类别名称", "商品规格", "停购标识", "休眠标识", "起订量", "配送换算率", "配送单位", "缺货阈值", "库存单位", "库存基本数量", "库存可用数量", "库存占用数量", "库存金额", "缺货标识", "贵铜配ABC"]];
const detailSerial = serialOf(date);
shortItems.forEach((x, i) => {
  const row = new Array(30).fill("");
  row[0] = i + 1; row[5] = detailSerial; row[6] = `${toYmd(detailSerial)} 00:05:36`;
  row[8] = x.code; row[9] = x.barcode; row[10] = x.name; row[11] = x.dept;
  row[13] = x.subCat; row[15] = x.dept; row[16] = x.spec;
  row[20] = x.by; row[21] = x.deliverUnit; row[22] = x.by; row[23] = x.stockUnit;
  row[24] = x.al; row[25] = x.al; row[26] = 0; row[27] = 0; row[28] = "缺货"; row[29] = x.abc;
  detailRows.push(row);
});

const invHeader = rowsOf(wbOrder, "基础数据-当日库存表-日更新")[0];
const invRows = rowsOf(wbOrder, "基础数据-当日库存表-日更新").slice(1);
const deliveryHeader = rowsOf(wbOrder, "基础数据-日均配送量-日更新")[0];
const deliveryRows = rowsOf(wbOrder, "基础数据-日均配送量-日更新").slice(1);
const exactCol = (header, label) => header.findIndex(v => text(v) === label);
const INV_AMOUNT = exactCol(invHeader, "库存金额");
const INV_LAST_IN = exactCol(invHeader, "最近收货日期");
const DELIVERY_QTY = exactCol(deliveryHeader, "基本数量");
if (INV_AMOUNT < 0 || INV_LAST_IN < 0 || DELIVERY_QTY < 0) throw new Error("核验表关键列缺失：库存金额 / 最近收货日期 / 基本数量");
const DELIVERY_MONTHLY_FACTOR = 1 / 3; // 源表取数90天，统一折算为月均（30天）
const wbAnde = XLSX.readFile(SOURCES.ande, { cellDates: false, sheets: ["Sheet1"] });
const andeRows = rowsOf(wbAnde, "Sheet1");
const andeHeader = andeRows[0].map(text);
const andeBarcodeCol = andeHeader.findIndex(h => h.includes("货品69码"));
const andeFlagCol = andeHeader.findIndex(h => h.includes("是否预警"));
if (andeBarcodeCol < 0 || andeFlagCol < 0) throw new Error("安得库存预警表关键列缺失：货品69码 / 是否预警");
const andeBarcodeSet = new Set(andeRows.slice(1)
  .filter(r => text(r[andeFlagCol]) === "是")
  .map(r => normCode(r[andeBarcodeCol]))
  .filter(Boolean));

const supplierRows = [["商品条码", "商品代码", "商品名称", "供应商"]];
const supByBarcode = new Map(), supByCode = new Map(), supByName = new Map();
for (const r of orderData) {
  const bc = text(r[2]), code = normCode(r[1]), goods = text(r[3]), supplier = text(r[SUPPLIER_COL]);
  if (!supplier) continue;
  supplierRows.push([bc, code, goods, supplier]);
  if (bc && !supByBarcode.has(bc)) supByBarcode.set(bc, supplier);
  if (code && !supByCode.has(code)) supByCode.set(code, supplier);
  if (goods && !supByName.has(goods)) supByName.set(goods, supplier);
}
const gySupplierByBarcode = new Map(), gySupplierByCode = new Map(), gySupplierByName = new Map();
for (let i = 3; i < gyRows.length; i++) {
  const r = gyRows[i];
  const bc = text(r[3]), code = normCode(r[1]), goods = text(r[2]), supplier = text(r[11]);
  if (!supplier) continue;
  if (bc && !gySupplierByBarcode.has(bc)) gySupplierByBarcode.set(bc, supplier);
  if (code && !gySupplierByCode.has(code)) gySupplierByCode.set(code, supplier);
  if (goods && !gySupplierByName.has(goods)) gySupplierByName.set(goods, supplier);
}
const caSupplierOf = (bc, code, goods) => supByBarcode.get(bc) || supByCode.get(code) || supByName.get(goods) || "";
const gySupplierOf = (bc, code, goods) => gySupplierByBarcode.get(bc) || gySupplierByCode.get(code) || gySupplierByName.get(goods) || "";
const supplierOf = (bc, code, goods) => caSupplierOf(bc, code, goods) || gySupplierOf(bc, code, goods) || "未匹配供应商";

/* 临期与滞销预警：基础数据来自当日核验表，日期口径与缺货看板当日一致 */
const asOfYmd = toYmd(`${new Date().getFullYear()}-${date}`);
const delivery30ByCode = new Map(), delivery30ByBarcode = new Map();
for (const r of deliveryRows) {
  const code = normCode(r[7]), barcode = text(r[8]), qty = num(r[DELIVERY_QTY]) * DELIVERY_MONTHLY_FACTOR;
  if (code) delivery30ByCode.set(code, (delivery30ByCode.get(code) || 0) + qty);
  if (barcode) delivery30ByBarcode.set(barcode, (delivery30ByBarcode.get(barcode) || 0) + qty);
}

/* 促销进度跟进：N列促销库存控制上限，AK列基本数量按90天÷3折月均作为已配送出库数量 */
const promoSourceRows = rowsOf(wbOrder, "滞销促销情况-根据促销更新");
const promoHeaderIdx = promoSourceRows.findIndex(r => text(r[0]) === "行号");
if (promoHeaderIdx < 0) throw new Error("核验表缺少《滞销促销情况-根据促销更新》表头");
const promoHeader = promoSourceRows[promoHeaderIdx].map(text);
const promoCodeCol = promoHeader.findIndex(h => h === "商品代码");
const promoBarcodeCol = promoHeader.findIndex(h => h === "商品条码");
const promoNameCol = promoHeader.findIndex(h => h === "商品名称");
const promoSpecCol = promoHeader.findIndex(h => h === "商品规格");
const promoUnitCol = promoHeader.findIndex(h => h === "单位");
const promoStopCol = promoHeader.findIndex(h => h === "是否中止");
const PROMO_LIMIT_COL = 13;
const promotionRows = [["序号", "商品代码", "商品条码", "商品名称", "商品规格", "单位", "是否中止", "促销库存控制上限", "已配送出库数量", "剩余需促销数量", "促销进展", "配送记录"]];
for (let i = promoHeaderIdx + 1; i < promoSourceRows.length; i++) {
  const r = promoSourceRows[i];
  const code = normCode(r[promoCodeCol]), barcode = text(r[promoBarcodeCol]);
  if (!code && !barcode) continue;
  const limit = num(r[PROMO_LIMIT_COL]);
  const hasRecord = delivery30ByBarcode.has(barcode);
  const delivered = hasRecord ? Math.round(delivery30ByBarcode.get(barcode) * 10000) / 10000 : "";
  const remaining = hasRecord ? Math.round((limit - delivered) * 10000) / 10000 : "";
  const progress = hasRecord ? (limit ? Math.round(delivered / limit * 1000) / 10 : 0) : "";
  promotionRows.push([
    promotionRows.length,
    code,
    barcode,
    text(r[promoNameCol]),
    text(r[promoSpecCol]),
    text(r[promoUnitCol]),
    text(r[promoStopCol]) || "否",
    limit,
    delivered,
    remaining,
    progress,
    hasRecord ? "有" : "无"
  ]);
}

const expiryRows = [["安得是否预警", "序号", "类型", "品类", "商品类别", "商品代码", "商品条码", "商品名称", "单位", "数量", "金额", "生产日期", "过期日期", "保质期天数", "剩余天数"]];
const slowRows = [["序号", "品类", "商品类别", "商品代码", "商品条码", "商品名称", "单位", "数量", "金额", "最后入库时间", "入库天数", "月均配送数量（90天÷3）"]];
for (const r of invRows) {
  const qty = num(r[15]);
  if (qty <= 0) continue;
  const code = normCode(r[8]), barcode = text(r[10]), name = text(r[9]);
  const category = normalizeCategory(r[6]), subCategory = text(r[12]);
  const unit = text(r[14]), amount = num(r[INV_AMOUNT]);

  const prod = toYmd(r[19]), exp = toYmd(r[20]);
  if (prod && exp) {
    const shelf = dayDiff(prod, exp), remain = dayDiff(asOfYmd, exp);
    let type = "";
    if (shelf > 180 && remain <= 60) type = "长保临期";
    else if (shelf > 0 && shelf < 180 && remain <= 45) type = "短保临期";
    if (type) expiryRows.push([type, category, subCategory, code, barcode, name, unit, qty, amount, prod, exp, shelf, remain]);
  }

  const lastIn = toYmd(r[INV_LAST_IN]);
  if (code && lastIn) {
    const inDays = dayDiff(lastIn, asOfYmd);
    const delivered = delivery30ByCode.get(code) || delivery30ByBarcode.get(barcode) || 0;
    if (inDays >= 30 && delivered <= 0) {
      slowRows.push([category, subCategory, code, barcode, name, unit, qty, amount, lastIn, inDays, delivered]);
    }
  }
}
const sortedExpiry = expiryRows.splice(1).sort((a, b) => a[12] - b[12] || b[8] - a[8])
  .map((r, i) => [andeBarcodeSet.has(normCode(r[4])) ? "是" : "否", i + 1, ...r]);
expiryRows.push(...sortedExpiry);
const sortedSlow = slowRows.splice(1).sort((a, b) => b[9] - a[9] || b[7] - a[7])
  .map((r, i) => [i + 1, ...r]);
slowRows.push(...sortedSlow);

/* AW 缺货核验：以核验表底表全部商品为清单，AW 列理论大仓库存数量 <= 0 判定缺货 */
const AW_STOCK_COL = exactOrderCol("理论大仓库存数量");
const AW_CATEGORY_COL = exactOrderCol("大类");
const AW_SUBCATEGORY_COL = exactOrderCol("商品类别");
const AW_ABC_COL = exactOrderCol("贵铜配ABC");
if (AW_STOCK_COL < 0 || AW_CATEGORY_COL < 0 || AW_SUBCATEGORY_COL < 0 || AW_ABC_COL < 0) {
  throw new Error("核验表关键列缺失：理论大仓库存数量 / 大类 / 商品类别 / 贵铜配ABC（W列）");
}
const awRows = [["商品代码", "商品条码", "商品名称", "品类", "商品类别", "ABC分类", "供应商", "理论大仓库存数量", "缺货标识"]];
for (const r of orderData) {
  const code = normCode(r[1]);
  if (!code) continue;
  const stock = num(r[AW_STOCK_COL]);
  awRows.push([code, text(r[2]), text(r[3]), text(r[AW_CATEGORY_COL]) || "未分类", text(r[AW_SUBCATEGORY_COL]) || "未分类", text(r[AW_ABC_COL]) || "", supplierOf(text(r[2]), code, text(r[3])), stock, stock <= 0 ? "缺货" : "不缺货"]);
}
const awShortageCount = awRows.slice(1).filter(r => r[8] === "缺货").length;
const longExpiryCount = expiryRows.slice(1).filter(r => r[2] === "长保临期").length;
const shortExpiryCount = expiryRows.slice(1).filter(r => r[2] === "短保临期").length;

/* 铜仁 ABC 唯一来源：核验表底表 W列“贵铜配ABC”；底表未收录/未标记商品一律非A，不再用商品档案 ABC 兜底 */
const abcByCode = new Map();
for (const r of orderData) {
  const code = normCode(r[COL.code]);
  const abc = text(r[COL.abc]);
  if (code && abc && !abcByCode.has(code)) abcByCode.set(code, abc);
}
/* 第4列为贵阳 ABC：仅取自商品档案 M列“总部畅销商品”；第3列为铜仁 ABC：仅取自核验表底表 W列 */
const classRows = [["商品代码", "品类", "ABC分类", "贵阳ABC分类"]];
const archiveRows = [["商品代码", "商品部门"]];
const aSet = new Set();
for (const r of archiveData) {
  const code = normCode(r[ARCH.code]);
  if (!code) continue;
  const topCat = ARCH.topCat >= 0 ? r[ARCH.topCat] : "";
  const dept = ARCH.dept >= 0 ? r[ARCH.dept] : "";
  const category = normalizeCategory(topCat) !== "未分类" ? normalizeCategory(topCat) : normalizeCategory(dept);
  const abc = abcByCode.get(code) || "";
  classRows.push([code, category, abc, gyAbcByCode.get(code) || ""]);
  archiveRows.push([code, category]);
  if (abc.charAt(0).toUpperCase() === "A") aSet.add(code);
}
/* 底表中存在但档案缺失的 A 类商品也纳入 classRows，避免 W 列 A 类漏标 */
const classCodes = new Set(classRows.slice(1).map(r => normCode(r[0])));
for (const [code, abc] of abcByCode) {
  if (classCodes.has(code) || abc.charAt(0).toUpperCase() !== "A") continue;
  classRows.push([code, "未分类", abc, gyAbcByCode.get(code) || ""]);
  archiveRows.push([code, "未分类"]);
  aSet.add(code);
}
/* 档案 M列 A 类但底表/品类表未收录的商品也纳入 classRows，避免贵阳 A 类漏标 */
for (const code of gyACodes) {
  if (classCodes.has(code)) continue;
  classRows.push([code, "未分类", abcByCode.get(code) || "", "A"]);
  archiveRows.push([code, "未分类"]);
  classCodes.add(code);
}

/* 贵阳品类：按商品代码从当日核验表《商品档案表》N列“商品部门”直接匹配，取代旧的档案归一化映射 */
const gyArchiveRows = rowsOf(wbOrder, "商品档案表");
const gyArchiveHeader = gyArchiveRows[0].map(text);
const gyCodeCol = gyArchiveHeader.indexOf("商品代码");
const gyDeptCol = gyArchiveHeader.indexOf("商品部门");
if (gyCodeCol < 0 || gyDeptCol < 0) throw new Error("核验表《商品档案表》缺少 C列商品代码 / N列商品部门");
const nDeptRows = [["商品代码", "商品部门"]];
const nDeptByCode = new Map();
for (const r of gyArchiveRows.slice(1)) {
  const code = normCode(r[gyCodeCol]);
  const dept = text(r[gyDeptCol]);
  if (!code || !dept || nDeptByCode.has(code)) continue;
  nDeptByCode.set(code, dept);
  nDeptRows.push([code, dept]);
}

const catCount = {};
for (const x of shortItems) catCount[stdCat(x.dept)] = (catCount[stdCat(x.dept)] || 0) + 1;
const summaryTotal = shortItems.length;
const summaryA = shortItems.filter(x => text(x.abc).charAt(0).toUpperCase() === "A").length;
const catTop = Object.entries(catCount).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([k, v]) => `${k}${intText(v)}`).join(" / ");

const latestSerial = serialOf(date);
const latestDetails = detailRows.slice(1).filter(r => Math.abs(num(r[5]) - latestSerial) <= 0.5 && text(r[8]));

/* 当日缺货清单：明细 F/I/J/K/L/N/Q 列 + 核验表 AL(当前库存)/AV(理论大仓库存) + 贵阳库存 K列，均按商品代码匹配 */
const STOCK_AL = exactOrderCol("当前库存");        // AL 列
const STOCK_AV = exactOrderCol("理论大仓库存数量"); // AV 列
if (STOCK_AL < 0 || STOCK_AV < 0) throw new Error("核验表底表缺少 AL列当前库存 / AV列理论大仓库存数量");
const availableByCode = new Map(), transitByCode = new Map(), gyStockByCode = new Map();
for (const r of orderData) {
  const code = normCode(r[1]);
  if (!code) continue;
  if (!availableByCode.has(code)) availableByCode.set(code, num(r[STOCK_AL]));
  if (!transitByCode.has(code)) transitByCode.set(code, num(r[STOCK_AV]) - num(r[STOCK_AL]));
}
for (let i = 3; i < gyRows.length; i++) {
  const code = normCode(gyRows[i][1]);
  if (code && !gyStockByCode.has(code)) gyStockByCode.set(code, num(gyRows[i][10]));
}
const shortageListRows = [["统计日期", "商品代码", "商品条码", "商品名称", "商品部门", "商品类别", "商品规格", "当前可用库存", "当前在途库存", "贵阳库存", "供应商"]];
for (const r of latestDetails) {
  const code = normCode(r[8]);
  if (!code) continue;
  const barcode = text(r[9]), goodsName = text(r[10]);
  shortageListRows.push([
    serialToMd(r[5]), code, barcode, goodsName, text(r[11]), text(r[13]), text(r[16]),
    availableByCode.has(code) ? availableByCode.get(code) : 0,
    transitByCode.has(code) ? transitByCode.get(code) : 0,
    gyStockByCode.has(code) ? gyStockByCode.get(code) : 0,
    supplierOf(barcode, code, goodsName)
  ]);
}

const detailCodes = new Set();
let zeroCount = 0, aDetailCount = 0;
for (const r of latestDetails) {
  const code = normCode(r[8]);
  if (!code || detailCodes.has(code)) continue;
  detailCodes.add(code);
  if (num(r[25]) <= 0) zeroCount++;
  if (aSet.has(code)) aDetailCount++;
}
const thresholdCount = {};
for (const r of latestDetails) {
  const t = text(r[22]) || "(空)";
  thresholdCount[t] = (thresholdCount[t] || 0) + 1;
}
const topThreshold = Object.entries(thresholdCount).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([k, v]) => `${k}:${intText(v)}`).join(" / ");
const top5 = latestDetails.slice().sort((a, b) => num(a[25]) - num(b[25])).slice(0, 5).map(r => text(r[10])).join("、");
let supplierMatched = 0;
for (const r of latestDetails) {
  const code = normCode(r[8]);
  if (!aSet.has(code)) continue;
  if (supplierOf(text(r[9]), code, text(r[10])) !== "未匹配供应商") supplierMatched++;
}
const supplierRate = aDetailCount ? (supplierMatched / aDetailCount * 100).toFixed(1) : "0.0";

/* 12-21 起缺货明细按底表当日快照生成（无历史多日明细），连续3日缺货指标不再适用，置 0 */
const continuous = [];

let gyShort = 0, gyA = 0;
const gySeen = new Set();
for (let i = 3; i < gyRows.length; i++) {
  const r = gyRows[i];
  const code = normCode(r[1]);
  if (!code || gySeen.has(code)) continue;
  gySeen.add(code);
  const by = byByCode.has(code) ? byByCode.get(code) : 1;
  if (num(r[10]) < by) {
    gyShort++;
    if (gyACodes.has(code)) gyA++;
  }
}

const metricRows = [
  ["指标", "当日值", "统计口径", "大仓关注建议"],
  ["铜仁缺货SKU数", intText(summaryTotal), "核验表《1、自动订货表-底表》AL列当前库存 < BY列配送系数的商品数", "每日刷新大类缺货，优先处理集中品类"],
  ["其中A类缺货", intText(summaryA), "缺货商品中 W列“贵铜配ABC”=A 的商品数", "A类设置更高安全库存，优先锁定货源"],
  ["缺货明细SKU数", intText(detailCodes.size), "底表 AL<BY 判定缺货的去重商品数", "用明细驱动补货清单，避免只看汇总率"],
  ["零库存SKU数", intText(zeroCount), "底表当前库存 AL ≤ 0 的缺货商品", "立即补货或调拨，复核停购/休眠品"],
  ["连续3日缺货SKU数", intText(continuous.length), "12-21 起缺货按底表当日快照生成，暂不统计多日连续缺货", "连续缺货需追供应商、在途与收货延迟"],
  ["A类明细匹配数", intText(aDetailCount), "缺货商品中 W列“贵铜配ABC”=A 的数量（A类统一以底表为准）", "A类统一以核验表底表 W列为准"],
  ["A类供应商匹配数", `${intText(supplierMatched)} / ${intText(aDetailCount)}（${supplierRate}%）`, `优先匹配${path.basename(ORDER_FILE)}《1、自动订货表-底表》“供应商”列，底表未收录时用贵阳库存供应商兜底`, "未匹配商品显示“未匹配供应商”，需补齐供应商档案"],
  ["大类缺货TOP3", catTop, "按缺货商品 S列“大类”分组排序", "按大类设置差异化安全库存与补货节奏"],
  ["主要缺货阈值", topThreshold, "缺货商品 BY列“配送系数”分布TOP3", "阈值不是固定1，需按起订量/配送换算率分层"],
  ["重点商品TOP5", top5, "缺货商品中当前库存 AL 最低的5个商品", "作为每日必看清单，先补零库存高需求品"],
  ["贵阳缺货SKU数", intText(gyShort), `《${path.basename(SOURCES.guiyang)}》可用库存 < 配送系数（按商品代码取核验表底表 BY 列，未匹配兜底 1）`, "贵阳与铜仁统一按可用库存/当前库存小于配送系数判定缺货"],
  ["贵阳A类缺货", intText(gyA), `贵阳缺货商品按 ${path.basename(SOURCES.archive)} M列“总部畅销商品”=A类商品 判定`, "贵阳A类以档案M列为准，铜仁仍以底表W列为准"],
  ["A类商品数", intText(aSet.size), "铜仁：以核验表底表 W列“贵铜配ABC”=A 为准，底表未收录/未标记一律非A", "铜仁A类唯一权威来源（贵阳A类按档案M列）"],
  ["临期商品预警SKU数", intText(expiryRows.length - 1), `长保（保质期>180天）剩余≤60天 ${intText(longExpiryCount)} / 短保（<180天）剩余≤45天 ${intText(shortExpiryCount)}`, "优先处理剩余天数最小、金额最高的库存"],
  ["滞销商品预警SKU数", intText(slowRows.length - 1), "最后入库满30天且月均配送数量为0（90天÷3）", "核查动销与库存占用，推动退货或调拨"],
  ["类别口径", `${path.basename(SOURCES.archive)} 顶级大类 + 铜仁 W列 / 贵阳 M列`, "铜仁 A 类以核验表底表 W列“贵铜配ABC”=A 为准；贵阳 A 类以商品档案 M列“总部畅销商品”=A类商品 为准", "两地 A 类判定口径各自独立，品类统一取档案顶级大类"]
];

const instructions = [
  ["铜仁云聚仓缺货看板 · 数据模板 + 使用说明（本文件即模板，也是唯一使用说明）"],
  [],
  ["一、更新日期"],
  [`1. 数据日期：${date}；看板按此日期归档当日快照。`],
  ["二、数据来源与判定口径（12-21 起铜仁缺货全部来自核验表底表）"],
  [`2. 主数据源：《${path.basename(ORDER_FILE)}》的《1、自动订货表-底表》（数据从第3行起）。`],
  ["3. 铜仁缺货判定：AL列“当前库存” < BY列“配送系数”即为缺货商品；商品部门取 S列“大类”；品类取 T列“商品类别”；规格取 E列“规格型号”。"],
  ["4. A 类判定：铜仁 A 类以核验表底表 W列“贵铜配ABC”=A 为准（底表未收录或未标记一律非A）；贵阳 A 类以商品档案 M列“总部畅销商品”=A类商品 为准，两地互不覆盖。"],
  ["5. 达不到最小配送量：AL列“当前库存” > 0 且 < BY列“配送系数”的商品，按缺口(BY−AL)从大到小排序。"],
  [`6. 贵阳当前库存：来自《${path.basename(SOURCES.guiyang)}》，B列商品代码、K列可用库存、L列供应商；P列配送系数按商品代码取核验表底表 BY 列（未匹配兜底 1），可用库存 < 配送系数判定缺货，与铜仁口径一致。`],
  [`7. 供应商映射：由核验表底表“供应商”列按商品条码/代码/名称匹配，底表未收录商品由《${path.basename(SOURCES.guiyang)}》供应商兜底。`],
  ["8. 还原后缺货率看板：以底表全部商品为清单，AV列“理论大仓库存数量”≤0才判定缺货；品类与 A 类按“大类 / 商品类别 / 贵铜配ABC”统计。"],
  [`9. 临期预警：核验表《基础数据-当日库存表-日更新》T列生产日期、U列过期日期；保质期>180天剩余≤60天，或<180天剩余≤45天。安得是否预警按《12.11库存预警.xlsx》Sheet1“货品69码”匹配“是否预警=是”。`],
  ["10. 滞销预警：同一核验表 AM列最后入库时间，结合《基础数据-日均配送量-日更新》AK列基本数量（源表90天数据÷3折月均）；入库满30天且月均配送数量为0判定滞销。"],
  ["11. 促销进度跟进：清单取核验表《滞销促销情况-根据促销更新》全部商品（表内商品均需促销处理）；N列“促销库存控制上限”，按条码匹配日均配送量表 AK列基本数量（90天÷3折月均）作为已配送数量；剩余=上限−已配送，进展=已配送/上限。"],
  ["12. 贵阳N列分类：由核验表《商品档案表》生成，A=商品代码（C列），B=商品部门（N列）；贵阳品类按商品代码直接取该表商品部门，贵阳 A 类按第4项档案 M列判定。"],
  [`13. 缺货原因/到货时间：按商品代码匹配《${path.basename(SOURCES.dateAudit)}》与《${path.basename(SOURCES.batchOrder)}》：命中日期审核淘汰→原因“日期超过允收期”、到货时间“日期审核淘汰”；否则命中批发订单明细→到货时间“36小时到货”；否则沿用库存到货优先级。管理员手工修改的原因仍优先。`],
  [],
  ["三、表格编号对照表（Sheet 名以两位编号开头，按编号定位，避免错位）"],
  ...registry.sheetIndexRows(registry.SHORTAGE_SHEETS),
  [],
  ["四、更新方法（每日操作）"],
  ["方式一（推荐）：用最新底表覆盖 OneDrive 当日日期目录对应源文件后，运行 npm run build-shortage-template 重新生成本模板，再在看板页面点“导入缺货模板”。"],
  ["方式二：直接在本文件按编号覆盖对应数据 Sheet（保持编号、Sheet 名与列结构不变）后，在看板页面点“导入缺货模板”，系统自动校验编号并重算刷新。"],
  ["注意事项：请勿修改 Sheet 编号、名称与列顺序；商品代码请保持文本格式，避免丢失前导 0；导入时会先校验整套表格编号，缺少任一必需表将拒绝写入并保留原文件；修改后需重新导入才会生效。"]
];

const wb = XLSX.utils.book_new();
addSheet(wb, "使用说明", instructions);
addSheet(wb, "大仓重点指标", metricRows);
addSheet(wb, "数据日期", [["日期"], [date]]);
addSheet(wb, "铜仁缺货率统计", summaryRows);
addSheet(wb, "铜仁缺货明细", detailRows);
addSheet(wb, "贵阳当前库存", gyRows);
addSheet(wb, "分类映射", classRows);
addSheet(wb, "商品档案分类", archiveRows);
addSheet(wb, "贵阳N列分类", nDeptRows);
addSheet(wb, "供应商映射", supplierRows);
addSheet(wb, "临期商品预警", expiryRows);
addSheet(wb, "滞销商品预警", slowRows);
addSheet(wb, "促销进度跟进", promotionRows);
addSheet(wb, "AW缺货清单", awRows);
addSheet(wb, "当日缺货清单", shortageListRows);
addSheet(wb, "日期审核淘汰", dateAuditSheet);
addSheet(wb, "批发订单明细", batchOrderSheet);
XLSX.writeFile(wb, OUT);
console.log(`Expiry warnings: ${intText(expiryRows.length - 1)} (long ${intText(longExpiryCount)} / short ${intText(shortExpiryCount)})`);
console.log(`Slow-moving warnings: ${intText(slowRows.length - 1)}`);
console.log(`AW shortage: ${intText(awShortageCount)} / ${intText(awRows.length - 1)}`);
console.log(`Created: ${OUT}`);
console.log(`Data date: ${date}`);
console.log(`Tongren shortage: ${intText(summaryTotal)} / A ${intText(summaryA)}`);
