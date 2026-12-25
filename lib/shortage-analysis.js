const fs = require("fs");
const XLSX = require("xlsx");
const store = require("./shortage-store");
const registry = require("./sheet-registry");

const CATEGORY_STARTS = [2, 10, 18, 26, 34, 42, 50];
const GY_THRESHOLD = 1;
const CATEGORY_ORDER = ["酒水", "粮油", "休食", "日化", "百货", "散称食品", "牛奶", "未分类"];

function txt(v) {
  return v === undefined || v === null ? "" : String(v).trim();
}
function num(v) {
  const n = Number(String(v ?? "").replace(/,/g, ""));
  return Number.isFinite(n) ? n : 0;
}
function normCode(v) {
  let s = txt(v).replace(/\s+/g, "");
  if (/^\d+\.0+$/.test(s)) s = s.replace(/\.0+$/, "");
  return s;
}
/* 通过编号目录解析 Sheet：兼容带编号（如 04_铜仁缺货率统计）与不带编号的旧模板 */
function rowsOf(wb, name) {
  return registry.rowsOf(wb, name);
}
function optionalRows(wb, name) {
  return registry.optionalRows(wb, name);
}
function expiryWarnings(rows) {
  return rows.filter(r => txt(r[5]) || txt(r[7])).map(r => ({
    andeWarning: txt(r[0]), seq: num(r[1]), type: txt(r[2]), category: txt(r[3]), subCategory: txt(r[4]),
    code: normCode(r[5]), barcode: txt(r[6]), name: txt(r[7]),
    unit: txt(r[8]), qty: num(r[9]), amount: num(r[10]),
    producedAt: txt(r[11]), expiredAt: txt(r[12]),
    shelfDays: num(r[13]), remainDays: num(r[14])
  }));
}
function slowWarnings(rows) {
  return rows.filter(r => txt(r[3]) || txt(r[5])).map(r => ({
    seq: num(r[0]), category: txt(r[1]), subCategory: txt(r[2]),
    code: normCode(r[3]), barcode: txt(r[4]), name: txt(r[5]),
    unit: txt(r[6]), qty: num(r[7]), amount: num(r[8]),
    lastInbound: txt(r[9]), inDays: num(r[10]), delivery30: num(r[11])
  }));
}
function promotionProgress(rows) {
  return rows.filter(r => txt(r[1]) || txt(r[2])).map(r => ({
    seq: num(r[0]), code: normCode(r[1]), barcode: txt(r[2]), name: txt(r[3]),
    spec: txt(r[4]), unit: txt(r[5]), stopped: txt(r[6]) === "是",
    limit: num(r[7]),
    delivered: txt(r[8]) === "" ? null : num(r[8]),
    remaining: txt(r[9]) === "" ? null : num(r[9]),
    progress: txt(r[10]) === "" ? null : num(r[10]),
    hasRecord: txt(r[11]) === "有"
  }));
}
function awShortageOf(rows) {
  const seen = new Set(), items = [];
  for (const r of rows) {
    const code = normCode(r[0]);
    if (!code || seen.has(code)) continue;
    seen.add(code);
    const stock = num(r[7]);
    const isShort = txt(r[8]) === "缺货" || stock <= 0;
    const abc = txt(r[5]).charAt(0).toUpperCase();
    items.push({
      code, barcode: txt(r[1]), name: txt(r[2]),
      category: txt(r[3]) || "未分类", subCategory: txt(r[4]) || "未分类",
      isA: abc === "A", abc, stock,
      supplier: txt(r[6]) || "未匹配供应商", isShort
    });
  }
  const catMap = new Map();
  for (const x of items) {
    const s = catMap.get(x.category) || { category: x.category, total: 0, shortage: 0, aShortage: 0 };
    s.total++;
    if (x.isShort) s.shortage++;
    if (x.isShort && x.isA) s.aShortage++;
    catMap.set(x.category, s);
  }
  const categories = [...catMap.values()].sort((a, b) => b.shortage - a.shortage || b.total - a.total || a.category.localeCompare(b.category, "zh-CN"));
  const aList = items.filter(x => x.isShort && x.isA)
    .map(x => ({ code: x.code, barcode: x.barcode, name: x.name, category: x.category, subCategory: x.subCategory, stock: x.stock, supplier: x.supplier }))
    .sort((a, b) => a.stock - b.stock || a.category.localeCompare(b.category, "zh-CN"));
  return {
    total: items.filter(x => x.isShort).length,
    aTotal: aList.length,
    aSkuTotal: items.filter(x => x.isA).length,
    categories,
    aList
  };
}
function arrivalOf(available, transit, gyStock) {
  /* 优先级：可用库存 > 在途库存 > 贵阳库存 */
  if (available > 0) return "不缺货";
  if (transit > 0) return "24小时内到货";
  if (gyStock === 0) return "贵阳缺货";
  return "其他缺货";
}
function shortageListOf(rows, date, reasons) {
  return rows.filter(r => txt(r[1])).map(r => {
    const code = normCode(r[1]);
    const available = num(r[7]), transit = num(r[8]), gyStock = num(r[9]);
    return {
      statDate: txt(r[0]), code, barcode: txt(r[2]), name: txt(r[3]),
      dept: txt(r[4]), category: txt(r[5]), spec: txt(r[6]),
      available, transit, gyStock, supplier: txt(r[10]),
      arrival: arrivalOf(available, transit, gyStock),
      reason: reasons[`${date}|${code}`] || ""
    };
  });
}
function pct(part, total) {
  return total > 0 ? Math.round(part / total * 1000) / 10 : 0;
}
function dateKey(md) {
  const [m, d] = String(md || "").split("-").map(Number);
  return (Number.isFinite(m) ? m : 0) * 100 + (Number.isFinite(d) ? d : 0);
}
function serialToMd(v) {
  const n = Math.round(Number(v));
  if (!Number.isFinite(n)) return "";
  const d = new Date(Date.UTC(1899, 11, 30) + n * 86400000);
  return `${d.getUTCMonth() + 1}-${d.getUTCDate()}`;
}
function serialOf(md) {
  const [m, d] = md.split("-").map(Number);
  const year = new Date().getUTCFullYear();
  return (Date.UTC(year, m - 1, d) - Date.UTC(1899, 11, 30)) / 86400000;
}
function normalizeCategory(v) {
  let s = txt(v);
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
function parseMd(v) {
  const s = txt(v);
  let m = s.match(/(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/);
  if (m) return `${Number(m[2])}-${Number(m[3])}`;
  m = s.match(/(?:^|[^\d])(\d{1,2})-(\d{1,2})(?:[^\d]|$)/);
  if (m) return `${Number(m[1])}-${Number(m[2])}`;
  return "";
}
function readDate(wb, summaryRows, gyRows) {
  const dateRows = rowsOf(wb, "数据日期");
  const fromSheet = parseMd(dateRows[1] && (dateRows[1][0] || dateRows[1][1]));
  if (fromSheet) return fromSheet;
  for (let i = summaryRows.length - 1; i >= 3; i--) {
    const label = txt(summaryRows[i][0]);
    if (/^\d{1,2}-\d{1,2}$/.test(label)) return label;
  }
  const fromGy = parseMd(gyRows[1] && gyRows[1][0]);
  if (fromGy) return fromGy;
  const now = new Date();
  return `${now.getMonth() + 1}-${now.getDate()}`;
}
function categoryStats(items, threshold) {
  const map = new Map();
  for (const x of items) {
    let s = map.get(x.category);
    if (!s) {
      s = { category: x.category, totalSku: 0, shortage: 0, aTotalSku: 0, aShortage: 0 };
      map.set(x.category, s);
    }
    s.totalSku++;
    const t = x.threshold ?? threshold;
    if (x.available < t) s.shortage++;
    if (x.isA) s.aTotalSku++;
    if (x.isA && x.available < t) s.aShortage++;
  }
  return [...map.values()]
    .map(s => ({
      category: s.category,
      totalSku: s.totalSku,
      shortage: s.shortage,
      shortageRate: s.totalSku ? s.shortage / s.totalSku : 0,
      aTotalSku: s.aTotalSku,
      aShortage: s.aShortage,
      aShortageRate: s.aTotalSku ? s.aShortage / s.aTotalSku : 0
    }))
    .sort((a, b) => {
      const ia = CATEGORY_ORDER.indexOf(a.category), ib = CATEGORY_ORDER.indexOf(b.category);
      if (ia !== -1 || ib !== -1) {
        return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib) || a.category.localeCompare(b.category);
      }
      return b.shortage - a.shortage || a.category.localeCompare(b.category);
    });
}

function update(onProgress = () => {}) {
  onProgress(5, "正在打开缺货看板数据模板");
  if (!fs.existsSync(store.EXCEL_FILE)) throw new Error("未找到 缺货看板数据.xlsx，请先运行 scripts/build-shortage-template.js");
  const wb = XLSX.readFile(store.EXCEL_FILE, { cellDates: false });

  onProgress(15, "正在读取铜仁缺货统计与贵阳库存");
  const summaryRows = rowsOf(wb, "铜仁缺货率统计");
  const detailRows = rowsOf(wb, "铜仁缺货明细");
  const gyRows = rowsOf(wb, "贵阳当前库存");
  const date = readDate(wb, summaryRows, gyRows);
  const expiryList = expiryWarnings(optionalRows(wb, "临期商品预警"));
  const slowList = slowWarnings(optionalRows(wb, "滞销商品预警"));
  const promotionList = promotionProgress(optionalRows(wb, "促销进度跟进"));
  const awShortage = awShortageOf(optionalRows(wb, "AW缺货清单"));
  const shortageList = shortageListOf(optionalRows(wb, "当日缺货清单"), date, store.readReasons());

  onProgress(30, "正在按统一商品档案匹配 A 类与品类");
  const classRows = rowsOf(wb, "分类映射");
  /* 第3列 ABC分类=铜仁底表 W列；第4列 贵阳ABC分类=商品档案 M列“总部畅销商品”。
     旧模板无第4列时回退到 W列，保证兼容。 */
  const hasGyAbcCol = (classRows[0] || []).length >= 4;
  const gyACodeSet = new Set();
  const codeMap = new Map();
  for (let i = 1; i < classRows.length; i++) {
    const r = classRows[i];
    const code = normCode(r[0]);
    if (!code) continue;
    const cls = txt(r[2]).charAt(0).toUpperCase();
    const gyCls = hasGyAbcCol ? txt(r[3]).charAt(0).toUpperCase() : cls;
    if (gyCls === "A") gyACodeSet.add(code);
    const meta = { category: normalizeCategory(r[1]), cls };
    const prev = codeMap.get(code);
    if (!prev || (prev.cls !== "A" && cls === "A")) codeMap.set(code, meta);
  }
  const isGyA = code => gyACodeSet.has(code);
  const archiveRows = rowsOf(wb, "商品档案分类");
  const archiveMap = new Map();
  for (let i = 1; i < archiveRows.length; i++) {
    const code = normCode(archiveRows[i][0]);
    if (code && !archiveMap.has(code)) archiveMap.set(code, normalizeCategory(archiveRows[i][1]));
  }
  /* 贵阳品类直接取当日核验表《商品档案表》N列商品部门，按商品代码匹配 */
  const nDeptMap = new Map();
  for (const r of optionalRows(wb, "贵阳N列分类")) {
    const code = normCode(r[0]);
    const dept = txt(r[1]);
    if (code && dept && !nDeptMap.has(code)) nDeptMap.set(code, dept);
  }
  const supplierRows = rowsOf(wb, "供应商映射");
  const supByBarcode = new Map(), supByCode = new Map(), supByName = new Map();
  for (let i = 1; i < supplierRows.length; i++) {
    const r = supplierRows[i];
    const bc = txt(r[0]), code = normCode(r[1]), goods = txt(r[2]), supplier = txt(r[3]);
    if (!supplier) continue;
    if (bc && !supByBarcode.has(bc)) supByBarcode.set(bc, supplier);
    if (code && !supByCode.has(code)) supByCode.set(code, supplier);
    if (goods && !supByName.has(goods)) supByName.set(goods, supplier);
  }
  const gySupplierByBarcode = new Map(), gySupplierByCode = new Map(), gySupplierByName = new Map();
  for (let i = 3; i < gyRows.length; i++) {
    const r = gyRows[i];
    const bc = txt(r[3]), code = normCode(r[1]), goods = txt(r[2]), supplier = txt(r[11]);
    if (!supplier) continue;
    if (bc && !gySupplierByBarcode.has(bc)) gySupplierByBarcode.set(bc, supplier);
    if (code && !gySupplierByCode.has(code)) gySupplierByCode.set(code, supplier);
    if (goods && !gySupplierByName.has(goods)) gySupplierByName.set(goods, supplier);
  }
  const supplierOf = (bc, code, goods) =>
    supByBarcode.get(bc) || supByCode.get(code) || supByName.get(goods) ||
    gySupplierByBarcode.get(bc) || gySupplierByCode.get(code) || gySupplierByName.get(goods) ||
    "未匹配供应商";
  const metaOf = code => codeMap.get(code) || null;
  const isA = code => {
    const meta = metaOf(code);
    return !!(meta && meta.cls === "A");
  };
  /* 缺货原因/到货时间特殊规则：命中日期审核淘汰 > 命中批发订单明细 > 原有库存到货优先级 */
  const dateAuditCodes = new Set(optionalRows(wb, "日期审核淘汰").map(r => normCode(r[0])).filter(Boolean));
  const batchOrderCodes = new Set(optionalRows(wb, "批发订单明细").map(r => normCode(r[0])).filter(Boolean));
  const reasonsMap = store.readReasons();
  shortageList.forEach(x => {
    const meta = metaOf(x.code);
    x.abc = meta && meta.cls ? meta.cls : "";
    x.isA = !!(meta && meta.cls === "A");
    const manualReason = reasonsMap[`${date}|${x.code}`] || "";
    if (dateAuditCodes.has(x.code)) {
      x.reason = manualReason || "日期超过允收期";
      x.arrival = "日期审核淘汰";
    } else if (batchOrderCodes.has(x.code)) {
      x.arrival = "36小时到货";
    }
  });

  onProgress(50, "正在读取铜仁品类缺货统计");
  let latestRow = null;
  for (let i = 3; i < summaryRows.length; i++) {
    if (txt(summaryRows[i][0]) === date) latestRow = summaryRows[i];
  }
  if (!latestRow) throw new Error(`铜仁缺货率统计中未找到日期行：${date}`);
  const categoryNames = (summaryRows[1] || []).map(txt);
  const tongrenCategories = CATEGORY_STARTS.map((start, i) => ({
    category: categoryNames[start - 1] || `类别${i + 1}`,
    totalSku: num(latestRow[start - 1]),
    shortage: num(latestRow[start + 2 - 1]),
    shortageRate: num(latestRow[start + 4 - 1]),
    aTotalSku: num(latestRow[start + 5 - 1]),
    aShortage: num(latestRow[start + 6 - 1]),
    aShortageRate: num(latestRow[start + 7 - 1])
  })).filter(x => x.category && x.category !== "整体");

  onProgress(65, "正在计算贵阳可用库存缺货");
  const gyMap = new Map();
  for (let i = 3; i < gyRows.length; i++) {
    const r = gyRows[i];
    const code = normCode(r[1]);
    if (!code || gyMap.has(code)) continue;
    const meta = metaOf(code);
    gyMap.set(code, {
      code,
      name: txt(r[2]),
      category: nDeptMap.get(code) || (meta && meta.category) || archiveMap.get(code) || "未分类",
      available: num(r[10]),
      threshold: num(r[15]) || GY_THRESHOLD,
      supplier: txt(r[11]),
      isA: isGyA(code)
    });
  }
  const guiyangItems = [...gyMap.values()];
  const guiyangCategories = categoryStats(guiyangItems, GY_THRESHOLD).filter(x => x.shortage > 0);

  onProgress(80, "正在整理铜仁 A 类缺货清单");
  const latestSerial = serialOf(date);
  const tongrenAList = [];
  const seen = new Set();
  for (let i = 1; i < detailRows.length; i++) {
    const r = detailRows[i];
    if (Math.abs(num(r[5]) - latestSerial) > 0.5) continue;
    const code = normCode(r[8]);
    if (!code || seen.has(code)) continue;
    const meta = metaOf(code);
    /* 全看板 A 类唯一来源：底表 W列“贵铜配ABC”（明细第30列 r[29]），未标记即非A，不再用分类映射兜底 */
    const abc = txt(r[29]).charAt(0).toUpperCase();
    if (abc !== "A") continue;
    const threshold = num(r[22]);
    const available = num(r[25]);
    const flag = txt(r[28]);
    if (flag !== "缺货" && !(threshold > 0 && available < threshold)) continue;
    seen.add(code);
    const ownCategory = normalizeCategory(r[15]);
    const barcode = txt(r[9]);
    const goodsName = txt(r[10]);
    const supplier = supplierOf(barcode, code, goodsName);
    tongrenAList.push({
      code,
      barcode,
      name: goodsName,
      category: ownCategory !== "未分类" ? ownCategory : (meta && meta.category || "未分类"),
      dept: txt(r[11]),
      threshold,
      available,
      unit: txt(r[23]),
      flag,
      supplier,
      supplierMatched: supplier !== "未匹配供应商"
    });
  }
  tongrenAList.sort((a, b) => a.available - b.available || a.category.localeCompare(b.category));

  const minDeliveryList = [];
  const minSeen = new Set();
  for (let i = 1; i < detailRows.length; i++) {
    const r = detailRows[i];
    if (Math.abs(num(r[5]) - latestSerial) > 0.5) continue;
    const stock = num(r[24]), minQty = num(r[20]);
    if (!(stock > 0 && stock < minQty)) continue;
    const code = normCode(r[8]);
    if (!code || minSeen.has(code)) continue;
    minSeen.add(code);
    const barcode = txt(r[9]), goodsName = txt(r[10]);
    const meta = metaOf(code);
    const rawCategory = txt(r[15]) || txt(r[11]);
    const ownCategory = rawCategory.startsWith("休食") ? "休食" : normalizeCategory(rawCategory);
    minDeliveryList.push({
      code,
      barcode,
      name: goodsName,
      category: ownCategory !== "未分类" ? ownCategory : (meta && meta.category) || "未分类",
      dept: txt(r[11]),
      subCategory: txt(r[13]),
      stock,
      minQty,
      gap: Math.round((minQty - stock) * 10000) / 10000,
      available: num(r[25]),
      unit: txt(r[23]),
      deliveryUnit: txt(r[21]),
      threshold: num(r[22]),
      isA: isA(code),
      supplier: supplierOf(barcode, code, goodsName)
    });
  }
  minDeliveryList.sort((a, b) => b.gap - a.gap || b.stock - a.stock || a.category.localeCompare(b.category, "zh-CN"));
  minDeliveryList.forEach((x, i) => { x.seq = i + 1; });

  const guiyangAList = guiyangItems.filter(x => x.isA && x.available < (x.threshold ?? GY_THRESHOLD))
    .map(x => ({ code: x.code, name: x.name, category: x.category, available: x.available, supplier: x.supplier }))
    .sort((a, b) => a.available - b.available || a.category.localeCompare(b.category));

  const tongrenTotal = tongrenCategories.reduce((a, x) => a + x.shortage, 0);
  const tongrenA = tongrenCategories.reduce((a, x) => a + x.aShortage, 0);
  const tongrenTotalSku = tongrenCategories.reduce((a, x) => a + (x.totalSku || 0), 0);
  const tongrenATotalSku = tongrenCategories.reduce((a, x) => a + (x.aTotalSku || 0), 0);
  const guiyangTotal = guiyangItems.filter(x => x.available < (x.threshold ?? GY_THRESHOLD)).length;
  const guiyangA = guiyangAList.length;
  const guiyangTotalSku = guiyangCategories.reduce((a, x) => a + (x.totalSku || 0), 0);
  const guiyangATotalSku = guiyangCategories.reduce((a, x) => a + (x.aTotalSku || 0), 0);
  const awTotalSku = awShortage.categories.reduce((a, x) => a + (x.total || 0), 0);
  const gyMatched = guiyangItems.filter(x => x.available < (x.threshold ?? GY_THRESHOLD) && codeMap.has(x.code)).length;
  const trSupplierMatched = tongrenAList.filter(x => x.supplierMatched).length;

  const dayData = {
    date,
    importedAt: store.stamp(),
    threshold: GY_THRESHOLD,
    summary: {
      tongrenTotal,
      tongrenA,
      tongrenARate: pct(tongrenA, tongrenTotal),
      tongrenTotalSku,
      tongrenOverallRate: pct(tongrenTotal, tongrenTotalSku),
      tongrenATotalSku,
      tongrenAOverallRate: pct(tongrenA, tongrenATotalSku),
      guiyangTotal,
      guiyangA,
      guiyangARate: pct(guiyangA, guiyangTotal),
      guiyangTotalSku,
      guiyangOverallRate: pct(guiyangTotal, guiyangTotalSku),
      guiyangATotalSku,
      guiyangAOverallRate: pct(guiyangA, guiyangATotalSku),
      matchRate: pct(gyMatched, guiyangTotal),
      supplierMatchRate: pct(trSupplierMatched, tongrenAList.length),
      expiryTotal: expiryList.length,
      expiryLong: expiryList.filter(x => x.type === "长保临期").length,
      expiryShort: expiryList.filter(x => x.type === "短保临期").length,
      slowTotal: slowList.length,
      promotionTotal: promotionList.length,
      promotionWithRecord: promotionList.filter(x => x.hasRecord).length,
      minDeliveryTotal: minDeliveryList.length,
      awTotal: awShortage.total,
      awA: awShortage.aTotal,
      awTotalSku,
      awOverallRate: pct(awShortage.total, awTotalSku),
      awASkuTotal: awShortage.aSkuTotal,
      awAOverallRate: pct(awShortage.aTotal, awShortage.aSkuTotal)
    },
    tongren: {
      categories: tongrenCategories,
      aList: tongrenAList
    },
    guiyang: {
      categories: guiyangCategories,
      aList: guiyangAList
    },
    minDelivery: {
      total: minDeliveryList.length,
      list: minDeliveryList
    },
    expiry: {
      total: expiryList.length,
      long: expiryList.filter(x => x.type === "长保临期").length,
      short: expiryList.filter(x => x.type === "短保临期").length,
      list: expiryList
    },
    slow: {
      total: slowList.length,
      list: slowList
    },
    promotion: {
      total: promotionList.length,
      withRecord: promotionList.filter(x => x.hasRecord).length,
      list: promotionList
    },
    awShortage,
    shortageList,
    notes: [
      "铜仁缺货口径（12-21起）：取核验表《1、自动订货表-底表》AL列“当前库存”<BY列“配送系数”判定缺货；商品部门取S列“大类”；A类取W列“贵铜配ABC”=A。",
      "达不到最小配送量清单（12-21起）：取底表AL列“当前库存”>0且<BY列“配送系数”的商品，按缺口(BY−AL)从大到小排序。",
      "促销进度跟进：清单固定取《滞销促销情况-根据促销更新》全部商品（表内商品均需促销处理）；判定规则不变：N列促销库存控制上限，按条码匹配《基础数据-日均配送量-日更新》AK列基本数量（源表90天数据÷3折月均）；有记录时计算已配送、剩余需促销与进展百分比。",
      "铜仁 A/B/C 取核验表《1、自动订货表-底表》W列“贵铜配ABC”，底表未收录/未标记视为非A，不再用商品档案或销售ABC兜底；贵阳 A 类以商品档案 M列“总部畅销商品”=A类商品 判定（分类映射第4列“贵阳ABC分类”）。",
      "贵阳缺货口径：取《贵阳当前库存》，可用库存 < 配送系数（按商品代码取核验表底表 BY 列，未匹配兜底 1），与铜仁口径一致。",
      "A 类判定：铜仁以当日核验表底表 W列“贵铜配ABC”=A 为准，底表未收录或未标记一律非A；贵阳以商品档案 M列“总部畅销商品”=A类商品 为准，两地互不覆盖；贵阳品类：按商品代码直接匹配当日核验表《商品档案表》N列“商品部门”，不归入“未分类”。",
      "供应商匹配：优先取当日核验表《1、自动订货表-底表》“供应商”列，底表未收录时用《贵阳当前库存》供应商兜底，未匹配显示“未匹配供应商”。",
      "临期预警：当日核验表 T列生产日期、U列过期日期；长保（>180天）剩余≤60天，短保（<180天且>0天）剩余≤45天。安得是否预警按《12.11库存预警.xlsx》Sheet1“货品69码”匹配“是否预警=是”，未匹配显示“否”。",
      "滞销预警：同一核验表 AM列最后入库时间，结合日均配送量表 AK列基本数量（源表90天数据÷3折月均）；入库满30天且月均配送数量为0判定滞销。",
      "还原后缺货率：以《1、自动订货表-底表》全部商品为清单，AW列“理论大仓库存数量”≤0才判定缺货；品类与A类按清单“大类 / 商品类别 / 核验表底表W列‘贵铜配ABC’”统计。"
    ]
  };

  onProgress(92, "正在写入看板数据文件");
  const previous = store.readData();
  const days = previous && previous.days && typeof previous.days === "object" ? { ...previous.days } : {};
  if (previous && previous.date && !days[previous.date]) {
    const { days: _days, updatedAt: _updatedAt, importedAt: _importedAt, ...oldDay } = previous;
    days[previous.date] = oldDay;
  }
  days[date] = dayData;
  const orderedDays = {};
  Object.keys(days).sort((a, b) => dateKey(b) - dateKey(a)).forEach(k => { orderedDays[k] = days[k]; });
  const data = { ...dayData, currentDate: date, days: orderedDays };
  store.saveData(data);
  data.updatedAt = store.readData().updatedAt;
  onProgress(100, "缺货数据更新完成");
  return data;
}

module.exports = { update, serialToMd };
