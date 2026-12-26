const fs = require("fs");
const path = require("path");
const XLSX = require("xlsx");

const ROOT = path.join(__dirname, "..");
const OUT_JSON = path.join(ROOT, "data", "inventory-analysis.json");
const OUT_JS = path.join(ROOT, "data", "inventory-analysis.js");
const SHEET_INV = "基础数据-当日库存表-日更新";
/* 配送出库数据统一取配送计划下的配送数据《商品汇总.xlsx》（与配送计划累计实际额一致，当月实际，不折月均） */
const ORDER_FILE = process.env.ORDER_FILE || latestOrderFile();
const GOODS_FILE = process.env.GOODS_FILE || "C:/Users/Administrator/OneDrive/文档/2026铜仁/铜仁采购2026/铜仁采购/采购到货情况跟进/12月/12-23/看板数据/1223商品汇总.xlsx";
const goodsName = path.basename(GOODS_FILE);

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
  if (!best) throw new Error("未找到每日核验表，可通过 ORDER_FILE 环境变量指定");
  return best;
}

function rowsOf(wb, sheet) {
  const ws = wb.Sheets[sheet];
  if (!ws) throw new Error(`核验表缺少 Sheet：${sheet}`);
  return XLSX.utils.sheet_to_json(ws, { header: 1, raw: true, defval: "", blankrows: false });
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
function normalizeCategory(v) {
  let s = text(v);
  const i = s.indexOf("|");
  if (i >= 0) s = s.slice(i + 1);
  if (!s || s === "-" || s === "未分类") return "未分类";
  if (s === "休食") return "休食";
  if (s === "门店耗材设备") return "百货";
  if (s.startsWith("酒水")) return "酒水";
  if (s.startsWith("粮油")) return "粮油";
  if (s.startsWith("日化")) return "日化";
  if (s.startsWith("百货")) return "百货";
  if (s.includes("牛奶")) return "牛奶";
  if (s.startsWith("散称")) return "散称食品";
  if (s.startsWith("食品") || s === "定量食品") return "休食";
  return "未分类";
}
/* 未分类辅助判定：按核验表底表 Y列“是否新品”，老品→未动销品、新品→新品 */
function refineCategory(category, yStatus) {
  const c = text(category);
  if (c && c !== "未分类") return c;
  const y = text(yStatus);
  if (y === "老品") return "未动销品";
  if (y === "新品") return "新品";
  return "未分类";
}
/* 库存结构分析 ABC：W列A/B/C正常统计；W列非ABC时按Y列判定，老品→滞销品、新品→新品 */
function classifyAbc(wVal, yStatus) {
  const w = text(wVal).charAt(0).toUpperCase();
  if (w === "A" || w === "B" || w === "C") return w;
  const y = text(yStatus);
  if (y === "老品") return "滞销品";
  if (y === "新品") return "新品";
  return "未标";
}
function col(header, label, fallback) {
  const i = header.findIndex(h => text(h) === label);
  return i >= 0 ? i : fallback;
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
  if (!a || !b) return null;
  const [ay, am, ad] = a.split("-").map(Number);
  const [by, bm, bd] = b.split("-").map(Number);
  if (![ay, am, ad, by, bm, bd].every(Number.isFinite)) return null;
  return Math.round((Date.UTC(by, bm - 1, bd) - Date.UTC(ay, am - 1, ad)) / 86400000);
}
function asOfOf(file) {
  const m = path.basename(file).match(/-(\d{4})_releast/i);
  if (!m) return new Date().toISOString().slice(0, 10);
  const md = m[1], year = new Date().getFullYear();
  return `${year}-${md.slice(0, 2)}-${md.slice(2)}`;
}
function r1(n) { return Math.round((Number(n) || 0) * 10) / 10; }
function r2(n) { return Math.round((Number(n) || 0) * 100) / 100; }
function pct(a, b) { return b > 0 ? r1(a / b * 100) : 0; }
function median(values) {
  if (!values.length) return 0;
  const s = values.slice().sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}
function roundRows(arr, keys) {
  return arr.map(x => {
    const o = { ...x };
    for (const k of keys) if (typeof o[k] === "number") o[k] = r2(o[k]);
    return o;
  });
}

/* ---------- 读取核验表（库存）与配送计划配送数据（出库） ----------
   库存金额与库存数量：核验表《基础数据-当日库存表-日更新》含税库存金额（全区库存唯一权威）；
   配送出库金额/数量/毛利：配送计划下的${goodsName}（工作表0，表头第3行，数据从第4行起），
   与配送计划累计实际额完全一致，按当月实际直接汇总，不再按90天÷3折月均。 */
const wb = XLSX.readFile(ORDER_FILE, { cellDates: false, sheets: [SHEET_INV] });
const invRaw = rowsOf(wb, SHEET_INV);
const invHeader = invRaw[0].map(text);
const wbGoods = XLSX.readFile(GOODS_FILE, { cellDates: false });
const goodsSheet = wbGoods.Sheets[wbGoods.SheetNames[0]];
const delAllRows = XLSX.utils.sheet_to_json(goodsSheet, { header: 1, raw: true, defval: "", blankrows: false });
const delRaw = delAllRows.slice(2); /* 第3行为表头，与 invRaw 同构：delRaw[0]=表头，delRaw.slice(1)=数据 */
const delHeader = delRaw[0].map(text);
const I = {
  code: col(invHeader, "商品代码", 8), barcode: col(invHeader, "商品条码", 10), name: col(invHeader, "商品名称", 9),
  topCat: col(invHeader, "顶级大类", 6), subCat: col(invHeader, "商品类别", 12), brand: col(invHeader, "品牌", 44),
  store: col(invHeader, "门店名称", 2),
  unit: col(invHeader, "库存单位", 14), qty: col(invHeader, "库存数量", 15), baseQty: col(invHeader, "基本数量", 18),
  amount: col(invHeader, "含税库存金额", 34), amountNet: col(invHeader, "库存金额", 36), available: col(invHeader, "可用库存", 22), occupied: col(invHeader, "占用库存", 23),
  lastIn: col(invHeader, "最近收货日期", 37), prod: col(invHeader, "生产日期", 19), exp: col(invHeader, "过期日期", 20),
  shelf: col(invHeader, "有效天数", 40)
};
const D = {
  code: col(delHeader, "商品代码", 7), barcode: col(delHeader, "商品条码", 8), name: col(delHeader, "商品名称", 9),
  topCat: col(delHeader, "顶级类别名称", 4), subCat: col(delHeader, "商品类别", 6), brand: col(delHeader, "品牌", 11),
  qty: col(delHeader, "基本数量", 36), amount: col(delHeader, "配送金额", 22),
  store: col(delHeader, "配送门店名称", 3), gross: col(delHeader, "毛利", 13)
};
for (const [label, idx] of [["含税库存金额", I.amount], ["最近收货日期", I.lastIn], ["商品代码", I.code]]) {
  if (idx < 0) throw new Error(`库存表关键列缺失：${label}`);
}
for (const [label, idx] of [["商品代码", D.code], ["配送金额", D.amount], ["基本数量", D.qty]]) {
  if (idx < 0) throw new Error(`配送计划配送表关键列缺失：${label}`);
}

/* 全看板 ABC 唯一来源：核验表《1、自动订货表-底表》W列“贵铜配ABC”，按商品代码匹配；底表未收录视为未标（非A） */
const ORDER_ABC_SHEET = "1、自动订货表-底表";
const wbOrderAbc = XLSX.readFile(ORDER_FILE, { cellDates: false, sheets: [ORDER_ABC_SHEET] });
const orderAbcRaw = rowsOf(wbOrderAbc, ORDER_ABC_SHEET);
const orderAbcHeader = orderAbcRaw[1].map(text);
const ORDER_CODE = orderAbcHeader.indexOf("商品编码");
const ORDER_ABC = orderAbcHeader.indexOf("贵铜配ABC");
if (ORDER_CODE < 0 || ORDER_ABC < 0) throw new Error("核验表底表关键列缺失：商品编码 / 贵铜配ABC（W列）");
const orderAbc = new Map();
const yStatusByCode = new Map(), yStatusByBar = new Map();
const ORDER_Y = orderAbcHeader.indexOf("是否新品") >= 0 ? orderAbcHeader.indexOf("是否新品") : 24;
const ORDER_BAR = col(orderAbcHeader, "商品条码", 2);
for (const r of orderAbcRaw.slice(2)) {
  const code = normCode(r[ORDER_CODE]);
  const y = text(r[ORDER_Y]);
  if (code && !orderAbc.has(code)) {
    const yStatus = y || yStatusByCode.get(code) || yStatusByBar.get(normCode(r[ORDER_BAR])) || "";
    orderAbc.set(code, classifyAbc(r[ORDER_ABC], yStatus));
  }
  if (y) {
    if (code && !yStatusByCode.has(code)) yStatusByCode.set(code, y);
    const bar = normCode(r[ORDER_BAR]);
    if (bar && !yStatusByBar.has(bar)) yStatusByBar.set(bar, y);
  }
}

const asOf = asOfOf(ORDER_FILE);
const skus = new Map();
function ensureSku(code) {
  let rec = skus.get(code);
  if (!rec) {
    rec = {
      code, barcode: "", name: "", category: "未分类", subCategory: "", brand: "", unit: "",
      invQty: 0, invAmount: 0, available: 0, occupied: 0, deliveryQty: 0, deliveryAmount: 0,
      lastIn: "", prod: "", exp: "", shelfDays: 0, remainDays: null, ageDays: null, abcTag: ""
    };
    skus.set(code, rec);
  }
  return rec;
}
for (const r of invRaw.slice(1)) {
  const code = normCode(r[I.code]) || normCode(r[I.barcode]);
  if (!code) continue;
  const rec = ensureSku(code);
  if (!rec.barcode) rec.barcode = text(r[I.barcode]);
  if (!rec.name) rec.name = text(r[I.name]);
  if (!rec.subCategory) rec.subCategory = text(r[I.subCat]);
  if (!rec.brand) rec.brand = text(r[I.brand]);
  if (!rec.unit) rec.unit = text(r[I.unit]);
  if (!rec.lastIn) rec.lastIn = toYmd(r[I.lastIn]);
  if (!rec.prod) rec.prod = toYmd(r[I.prod]);
  if (!rec.exp) rec.exp = toYmd(r[I.exp]);
  if (!rec.shelfDays) rec.shelfDays = num(r[I.shelf]);
  if (!rec.abcTag) rec.abcTag = orderAbc.get(code) || "未标";
  if (rec.category === "未分类") rec.category = normalizeCategory(r[I.topCat]);
  rec.invQty += num(r[I.qty]);
  rec.invAmount += num(r[I.amount]) / 10000;
  rec.available += num(r[I.available]);
  rec.occupied += num(r[I.occupied]);
}
for (const r of delRaw.slice(1)) {
  const code = normCode(r[D.code]) || normCode(r[D.barcode]);
  if (!code) continue;
  const rec = ensureSku(code);
  if (!rec.barcode) rec.barcode = text(r[D.barcode]);
  if (!rec.name) rec.name = text(r[D.name]);
  if (!rec.subCategory) rec.subCategory = text(r[D.subCat]);
  if (!rec.brand) rec.brand = text(r[D.brand]);
  if (rec.category === "未分类") rec.category = normalizeCategory(r[D.topCat]);
  rec.deliveryQty += num(r[D.qty]);
  rec.deliveryAmount += num(r[D.amount]) / 10000;
}
for (const rec of skus.values()) {
  rec.ageDays = rec.lastIn ? dayDiff(rec.lastIn, asOf) : null;
  rec.remainDays = rec.exp ? dayDiff(asOf, rec.exp) : null;
  rec.turnoverDays = rec.deliveryAmount > 0 ? rec.invAmount / rec.deliveryAmount : null;
  if (rec.invQty <= 0) rec.health = "零/负库存";
  else if (rec.deliveryAmount <= 0) rec.health = "无出库积压";
  else if (rec.turnoverDays < 0.3) rec.health = "偏紧";
  else if (rec.turnoverDays <= 1.5) rec.health = "健康";
  else if (rec.turnoverDays <= 3) rec.health = "偏慢";
  else rec.health = "积压";
}

const all = [...skus.values()];
/* 未分类按核验表 Y列细分：老品→未动销品、新品→新品 */
for (const x of all) {
  x.category = refineCategory(x.category, yStatusByCode.get(x.code) || yStatusByBar.get(x.barcode));
}
const totalInv = all.reduce((s, x) => s + x.invAmount, 0);
const totalDel = all.reduce((s, x) => s + x.deliveryAmount, 0);

/* ---------- ABC（以商品档案 M 列为准） ---------- */
const amountSorted = all.filter(x => x.invAmount > 0).sort((a, b) => b.invAmount - a.invAmount);
const abcLevels = ["A", "B", "C", "滞销品", "新品", "未标"];
const abcMeta = Object.fromEntries(abcLevels.map(level => [level, { sku: 0, amount: 0, deliveryAmount: 0 }]));
for (const x of all) {
  const level = abcLevels.includes(x.abcTag) ? x.abcTag : "未标";
  x.abcLevel = level;
  const m = abcMeta[level];
  m.sku++; m.amount += x.invAmount; m.deliveryAmount += x.deliveryAmount;
}
const abc = abcLevels.filter(level => abcMeta[level].sku > 0).map(level => {
  const m = abcMeta[level];
  return {
    level, sku: m.sku, amount: r2(m.amount), amountShare: pct(m.amount, totalInv),
    deliveryAmount: r2(m.deliveryAmount), deliveryShare: pct(m.deliveryAmount, totalDel)
  };
});

/* ---------- 库龄结构 ---------- */
const agingBuckets = [
  { label: "0-7天", min: 0, max: 7 }, { label: "8-15天", min: 8, max: 15 },
  { label: "16-30天", min: 16, max: 30 }, { label: "31-60天", min: 31, max: 60 },
  { label: "61-90天", min: 61, max: 90 }, { label: "90天以上", min: 91, max: Infinity }
];
const aging = agingBuckets.map(b => ({ ...b, sku: 0, amount: 0, deliveryAmount: 0, amountShare: 0 }));
const agingUnknown = { label: "无收货日期", sku: 0, amount: 0, deliveryAmount: 0, amountShare: 0 };
for (const x of all) {
  let row = agingUnknown;
  if (x.ageDays !== null) row = aging.find(b => x.ageDays >= b.min && x.ageDays <= b.max) || aging[aging.length - 1];
  row.sku++; row.amount += x.invAmount; row.deliveryAmount += x.deliveryAmount;
}
const agingRows = [...aging, agingUnknown].filter(x => x.sku > 0).map(x => ({
  label: x.label, sku: x.sku, amount: r2(x.amount), amountShare: pct(x.amount, totalInv), deliveryAmount: r2(x.deliveryAmount)
}));

/* ---------- 周转与健康度 ---------- */
const healthOrder = ["偏紧", "健康", "偏慢", "积压", "无出库积压", "零/负库存"];
const health = healthOrder.map(label => ({ label, sku: 0, amount: 0, deliveryAmount: 0, amountShare: 0, items: [] }));
for (const x of all) {
  const row = health.find(h => h.label === x.health) || health[health.length - 1];
  row.sku++; row.amount += x.invAmount; row.deliveryAmount += x.deliveryAmount;
  row.items.push({
    code: x.code, name: x.name, category: x.category, subCategory: x.subCategory,
    invAmount: r2(x.invAmount), deliveryAmount: r2(x.deliveryAmount),
    turnoverDays: x.turnoverDays === null ? null : r1(x.turnoverDays), ageDays: x.ageDays, abc: x.abcTag
  });
}
const healthRows = health.filter(x => x.sku > 0).map(x => ({
  label: x.label, sku: x.sku, amount: r2(x.amount), amountShare: pct(x.amount, totalInv), deliveryAmount: r2(x.deliveryAmount),
  items: x.items.sort((a, b) => b.invAmount - a.invAmount)
}));

/* ---------- 品类结构拆解 ---------- */
const catMap = new Map();
for (const x of all) {
  const cat = x.category || "未分类";
  if (!catMap.has(cat)) catMap.set(cat, { name: cat, sku: 0, negative: 0, zero: 0, invAmount: 0, deliveryAmount: 0, subs: new Map() });
  const c = catMap.get(cat);
  c.sku++; c.invAmount += x.invAmount; c.deliveryAmount += x.deliveryAmount;
  if (x.invQty < 0) c.negative++;
  if (x.invQty === 0) c.zero++;
  const sub = x.subCategory || "未分类";
  c.subs.set(sub, (c.subs.get(sub) || 0) + x.invAmount);
}
const categories = [...catMap.values()].sort((a, b) => b.invAmount - a.invAmount).map(c => {
  const allSubs = [...c.subs.entries()].sort((a, b) => b[1] - a[1])
    .map(([name, amount]) => ({ name, invAmount: r2(amount), invShare: pct(amount, c.invAmount) }));
  return {
    name: c.name, sku: c.sku, negative: c.negative, zero: c.zero,
    invAmount: r2(c.invAmount), invShare: pct(c.invAmount, totalInv),
    deliveryAmount: r2(c.deliveryAmount), deliveryShare: pct(c.deliveryAmount, totalDel),
    turnoverDays: c.deliveryAmount > 0 ? r1(c.invAmount / c.deliveryAmount) : null,
    subcategories: allSubs.slice(0, 8),
    allSubcategories: allSubs
  };
});

/* ---------- 产品结构分析（品类-子品类） ---------- */
const salesSkus = all.filter(x => x.deliveryAmount > 0 || x.deliveryQty > 0);
const stockSkus = all.filter(x => x.invQty > 0 || x.invAmount > 0);
const totalSalesSku = salesSkus.length, totalStockSku = stockSkus.length;
const psSubs = new Map(), psCats = new Map();
function psSlot(map, key, cat, sub, level) {
  if (!map.has(key)) map.set(key, {
    level, category: cat, subCategory: sub,
    salesSku: 0, stockSku: 0, salesAmount: 0, invAmount: 0
  });
  return map.get(key);
}
for (const x of all) {
  const cat = x.category || "未分类", sub = x.subCategory || "未分类";
  const hasSales = x.deliveryAmount > 0 || x.deliveryQty > 0;
  const hasStock = x.invQty > 0 || x.invAmount > 0;
  if (!hasSales && !hasStock && x.deliveryAmount === 0) continue;
  const key = `${cat}\u0000${sub}`;
  const rows = [
    psSlot(psSubs, key, cat, sub, "sub"),
    psSlot(psCats, cat, cat, "小计", "category")
  ];
  for (const o of rows) {
    if (hasSales) o.salesSku++;
    o.salesAmount += x.deliveryAmount; /* 含退货冲销负数，保证品类合计=全盘配送计划出库金额 */
    if (hasStock) { o.stockSku++; o.invAmount += x.invAmount; }
  }
}
function psJudge(o, salesSkuShare, stockSkuShare, salesShare, invShare) {
  const skuGap = r1(salesSkuShare - stockSkuShare), amtGap = r1(salesShare - invShare);
  const gapText = `SKU占比差 ${skuGap > 0 ? "+" : ""}${skuGap.toFixed(1)}pp，金额占比差 ${amtGap > 0 ? "+" : ""}${amtGap.toFixed(1)}pp`;
  if (o.salesSku > 0 && o.stockSku === 0) {
    return { judgement: "库存缺项", suggestion: "建议拓品/补货", missing: "是", reason: `有销售 ${o.salesSku} SKU 但无在库 SKU；${gapText}` };
  }
  if (o.stockSku > 0 && o.salesSku === 0) {
    return { judgement: "动销不足", suggestion: "建议缩品/清理", missing: "否", reason: `有库存 ${o.stockSku} SKU 但无销售 SKU；${gapText}` };
  }
  if (skuGap >= 3 || amtGap >= 5) {
    return { judgement: "销售强于库存", suggestion: "建议拓品", missing: skuGap >= 3 ? "是" : "否", reason: `销售结构高于库存结构；${gapText}` };
  }
  if (skuGap <= -3 || amtGap <= -5) {
    return { judgement: "库存强于销售", suggestion: "建议缩品", missing: "否", reason: `库存结构高于销售结构；${gapText}` };
  }
  return { judgement: "结构基本匹配", suggestion: "维持并观察", missing: "否", reason: `销售与库存占比差异在阈值内；${gapText}` };
}
function psRow(o) {
  const salesSkuShare = pct(o.salesSku, totalSalesSku), stockSkuShare = pct(o.stockSku, totalStockSku);
  const salesShare = pct(o.salesAmount, totalDel), invShare = pct(o.invAmount, totalInv);
  return {
    level: o.level, category: o.category, subCategory: o.subCategory,
    salesSku: o.salesSku, stockSku: o.stockSku,
    salesSkuShare, stockSkuShare, skuShareGap: r1(salesSkuShare - stockSkuShare),
    salesAmount: r2(o.salesAmount), salesShare,
    invAmount: r2(o.invAmount), invShare, amountShareGap: r1(salesShare - invShare),
    turnoverDays: o.salesAmount > 0 ? r1(o.invAmount / o.salesAmount) : null,
    ...psJudge(o, salesSkuShare, stockSkuShare, salesShare, invShare)
  };
}
const psCategoryRows = [...psCats.values()].map(psRow).sort((a, b) => b.salesAmount - a.salesAmount || b.invAmount - a.invAmount);
const psSubRows = [...psSubs.values()].map(psRow).sort((a, b) =>
  a.category.localeCompare(b.category, "zh-CN") || b.salesAmount - a.salesAmount || b.invAmount - a.invAmount);
const productStructure = {
  basis: "销售SKU=配送计划出库金额>0或数量>0；销售金额=配送计划出库净额（含退货冲销负数）；库存=库存数量>0或含税库存金额>0。SKU占比按各自合计计算，金额占比按全盘配送计划出库金额/含税库存金额计算。判断阈值：销售SKU占比高于库存≥3pp或金额占比高≥5pp→建议拓品；库存SKU占比高于销售≥3pp或金额占比高≥5pp→建议缩品；有销售无库存→库存缺项；有库存无销售→动销不足。",
  totals: { salesSku: totalSalesSku, stockSku: totalStockSku, salesAmount: r2(totalDel), invAmount: r2(totalInv) },
  rows: []
};
for (const c of psCategoryRows) {
  productStructure.rows.push(c);
  productStructure.rows.push(...psSubRows.filter(x => x.category === c.category));
}

/* ---------- 配送毛利率排名（品类 / 门店口径） ---------- */
const marginMap = new Map();
function marginSlot(type, name) {
  const key = `${type}\u0000${name}`;
  if (!marginMap.has(key)) marginMap.set(key, { type, name, deliveryAmount: 0, grossProfit: 0, invAmount: 0 });
  return marginMap.get(key);
}
for (const r of delRaw.slice(1)) {
  if (!normCode(r[D.code])) continue; /* 跳过“总合计”行 */
  const amount = num(r[D.amount]) / 10000;
  const gross = num(r[D.gross]) / 10000;
  const cat = normalizeCategory(r[D.topCat]);
  const store = text(r[D.store]);
  marginSlot("category", cat).deliveryAmount += amount;
  marginSlot("category", cat).grossProfit += gross;
  if (store && !store.includes("配送中心")) {
    marginSlot("store", store).deliveryAmount += amount;
    marginSlot("store", store).grossProfit += gross;
  }
}
for (const r of invRaw.slice(1)) {
  if (!normCode(r[I.code])) continue; /* 跳过空行 / 合计行 */
  const amount = num(r[I.amount]) / 10000;
  if (amount <= 0) continue;
  const cat = normalizeCategory(r[I.topCat]);
  const store = text(r[I.store]);
  marginSlot("category", cat).invAmount += amount;
  if (store && !store.includes("配送中心")) marginSlot("store", store).invAmount += amount;
}
function rankMarginRows(rows) {
  [...rows].sort((a, b) => b.deliveryAmount - a.deliveryAmount || a.name.localeCompare(b.name, "zh-CN"))
    .forEach((x, i) => { x.deliveryRank = i + 1; });
  [...rows].sort((a, b) => b.margin - a.margin || b.deliveryAmount - a.deliveryAmount || a.name.localeCompare(b.name, "zh-CN"))
    .forEach((x, i) => { x.marginRank = i + 1; });
  return rows.sort((a, b) => a.deliveryRank - b.deliveryRank);
}
const deliveryMargin = {
  basis: `全看板配送出库数据统一取配送计划下的配送数据${goodsName}（当月实际，与配送计划累计实际额一致，不折月均）；库存金额统一取库存结构分析（《基础数据-当日库存表-日更新》含税库存金额）。品类口径：配送额与毛利取配送计划配送数据，库存金额取库存结构分析含税金额，毛利率=毛利÷配送额。门店口径：配送额取《看板数据.xlsx》门店日数据实际额，毛利率按门店品类销售结构加权品类毛利率，库存金额按门店库存数量×全盘平均单件含税库存金额估算。二级商品口径：仅选品类口径未选二级品类时显示全品类口径数据；选择具体品类后按《商品汇总》该品类商品明细统计配送额、毛利率=毛利÷配送额、含税库存金额按商品代码匹配当日库存表。选具体品类后可切换“按商品/按二级分类”：二级分类按《商品汇总》“商品类别”列在该品类下聚合，口径同商品明细。`,
  category: rankMarginRows([...marginMap.values()].filter(x => x.type === "category" && x.deliveryAmount > 0).map(x => ({
    name: x.name, deliveryAmount: r2(x.deliveryAmount),
    margin: r2(x.grossProfit / x.deliveryAmount * 100), invAmount: r2(x.invAmount)
  }))),
  store: []
};
/* 门店口径：核验表配送/库存表均为配送中心，无法直接拆到门店，改用看板工作簿门店数据 */
const dashWb = XLSX.readFile(path.join(ROOT, "看板数据.xlsx"), { cellDates: false, sheets: ["门店日数据", "销售明细", "门店库存"] });
const dashRowsOf = name => dashWb.Sheets[name]
  ? XLSX.utils.sheet_to_json(dashWb.Sheets[name], { header: 1, raw: false, defval: "", blankrows: false }) : [];
const storeKey = v => text(v).replace(/^\d+[-—]\s*/, "").trim();
const storeDelivery = new Map(), storeSalesCat = new Map(), storeQty = new Map();
for (const r of dashRowsOf("门店日数据").slice(1)) {
  const name = text(r[1]), key = storeKey(name);
  if (!key) continue;
  const prev = storeDelivery.get(key) || { name, amount: 0 };
  prev.amount += num(r[4]) / 10000;
  storeDelivery.set(key, prev);
}
for (const r of dashRowsOf("销售明细").slice(1)) {
  const key = storeKey(r[1]), amt = num(r[2]);
  if (!key || amt <= 0) continue;
  const k = `${key}\u0000${normalizeCategory(text(r[6]))}`;
  storeSalesCat.set(k, (storeSalesCat.get(k) || 0) + amt);
}
for (const r of dashRowsOf("门店库存").slice(1)) {
  const key = storeKey(r[0]); if (!key) continue;
  storeQty.set(key, (storeQty.get(key) || 0) + num(r[5]));
}
let invAmountSum = 0, invQtySum = 0;
for (const r of invRaw.slice(1)) {
  const q = num(r[I.qty]);
  if (q > 0) { invAmountSum += num(r[I.amount]) / 10000; invQtySum += q; }
}
const avgUnitAmount = invQtySum > 0 ? invAmountSum / invQtySum : 0;
const catMargin = new Map(deliveryMargin.category.map(x => [x.name, x.margin]));
const storeAgg = new Map();
for (const [key, info] of storeDelivery) {
  const amount = info.amount, name = info.name;
  if (amount <= 0) continue;
  let weight = 0, weighted = 0;
  for (const [salesKey, sales] of storeSalesCat) {
    const parts = salesKey.split("\u0000");
    if (parts[0] !== key) continue;
    const m = catMargin.get(parts[1]);
    if (m === undefined) continue;
    weight += sales; weighted += sales * m;
  }
  storeAgg.set(key, {
    name, deliveryAmount: amount,
    margin: weight > 0 ? weighted / weight : 0,
    invAmount: (storeQty.get(key) || 0) * avgUnitAmount
  });
}
deliveryMargin.store = rankMarginRows([...storeAgg.values()].map(x => ({
  name: x.name, deliveryAmount: r2(x.deliveryAmount), margin: r2(x.margin), invAmount: r2(x.invAmount)
})));

/* 二级商品口径：按《商品汇总.xlsx》顶级类别名称分组，按商品明细统计配送额/毛利/含税库存金额；并在品类下按“商品类别”列聚合二级分类（复用已读取的配送计划数据） */
const goodsRaw = delAllRows;
const GH = {
  cat: col(goodsRaw[2].map(text), "顶级类别名称", 4), subcat: col(goodsRaw[2].map(text), "商品类别", 6),
  code: col(goodsRaw[2].map(text), "商品代码", 7),
  barcode: col(goodsRaw[2].map(text), "商品条码", 8), name: col(goodsRaw[2].map(text), "商品名称", 9),
  gross: col(goodsRaw[2].map(text), "毛利", 13), amount: col(goodsRaw[2].map(text), "配送金额", 22)
};
const invAmountByCode = new Map();
for (const r of invRaw.slice(1)) {
  const code = normCode(r[I.code]);
  if (!code) continue;
  invAmountByCode.set(code, (invAmountByCode.get(code) || 0) + num(r[I.amount]) / 10000);
}
const productByCat = new Map();
for (const r of goodsRaw.slice(3)) {
  const code = normCode(r[GH.code]);
  if (!code) continue;
  const amount = num(r[GH.amount]) / 10000;
  if (amount <= 0) continue;
  const cat = normalizeCategory(r[GH.cat]);
  const subcat = text(r[GH.subcat]) || "未分类";
  const key = `${cat}\u0000${code}`;
  let slot = productByCat.get(key);
  if (!slot) {
    slot = { cat, subcat, code, name: text(r[GH.name]) || code, barcode: text(r[GH.barcode]), deliveryAmount: 0, grossProfit: 0, invAmount: invAmountByCode.get(code) || 0 };
    productByCat.set(key, slot);
  }
  slot.deliveryAmount += amount;
  slot.grossProfit += num(r[GH.gross]) / 10000;
}
const productGrouped = {};
const subcatByCat = new Map(); // 顶级类别\u0000二级分类 -> 聚合
for (const slot of productByCat.values()) {
  if (!productGrouped[slot.cat]) productGrouped[slot.cat] = [];
  productGrouped[slot.cat].push({
    name: slot.name, code: slot.code, barcode: slot.barcode,
    deliveryAmount: r2(slot.deliveryAmount), margin: r2(slot.grossProfit / slot.deliveryAmount * 100), invAmount: r2(slot.invAmount)
  });
  const sk = `${slot.cat}\u0000${slot.subcat}`;
  let ss = subcatByCat.get(sk);
  if (!ss) { ss = { cat: slot.cat, name: slot.subcat, deliveryAmount: 0, grossProfit: 0, invAmount: 0, items: [] }; subcatByCat.set(sk, ss); }
  ss.deliveryAmount += slot.deliveryAmount;
  ss.grossProfit += slot.grossProfit;
  ss.invAmount += slot.invAmount;
  ss.items.push({
    name: slot.name, code: slot.code, barcode: slot.barcode,
    deliveryAmount: r2(slot.deliveryAmount), margin: r2(slot.grossProfit / slot.deliveryAmount * 100), invAmount: r2(slot.invAmount)
  });
}
for (const cat of Object.keys(productGrouped)) productGrouped[cat] = rankMarginRows(productGrouped[cat]);
deliveryMargin.product = productGrouped;
deliveryMargin.productCategories = Object.keys(productGrouped).sort((a, b) => a.localeCompare(b, "zh-CN"));
/* 二级分类口径：在顶级类别下按《商品汇总》“商品类别”列聚合，配送额/毛利/含税库存金额同商品明细口径 */
const subcatGrouped = {};
for (const ss of subcatByCat.values()) {
  if (!subcatGrouped[ss.cat]) subcatGrouped[ss.cat] = [];
  subcatGrouped[ss.cat].push({
    name: ss.name,
    deliveryAmount: r2(ss.deliveryAmount), margin: r2(ss.grossProfit / ss.deliveryAmount * 100), invAmount: r2(ss.invAmount),
    items: ss.items.sort((a, b) => b.deliveryAmount - a.deliveryAmount)
  });
}
for (const cat of Object.keys(subcatGrouped)) subcatGrouped[cat] = rankMarginRows(subcatGrouped[cat]);
deliveryMargin.subCategory = subcatGrouped;
deliveryMargin.subCategoryCategories = Object.keys(subcatGrouped).sort((a, b) => a.localeCompare(b, "zh-CN"));

/* ---------- 四象限矩阵 ---------- */
const both = all.filter(x => x.invAmount > 0 && x.deliveryAmount > 0);
const xMed = median(both.map(x => x.deliveryAmount));
const yMed = median(both.map(x => x.invAmount));
const QUADS = [
  { key: "core", label: "高库存·高出库", desc: "核心动销品，保障供应", hiInv: true, hiOut: true },
  { key: "overstock", label: "高库存·低出库", desc: "积压风险，优先促销", hiInv: true, hiOut: false },
  { key: "risk", label: "低库存·高出库", desc: "缺货风险，优先补货", hiInv: false, hiOut: true },
  { key: "tail", label: "低库存·低出库", desc: "长尾商品，结构优化", hiInv: false, hiOut: false }
];
const quadMeta = Object.fromEntries(QUADS.map(q => [q.key, { ...q, sku: 0, invAmount: 0, deliveryAmount: 0, items: [] }]));
for (const x of both) {
  const hiInv = x.invAmount >= yMed, hiOut = x.deliveryAmount >= xMed;
  const key = hiInv && hiOut ? "core" : hiInv ? "overstock" : hiOut ? "risk" : "tail";
  const q = quadMeta[key];
  q.sku++; q.invAmount += x.invAmount; q.deliveryAmount += x.deliveryAmount;
  q.items.push({ code: x.code, name: x.name, category: x.category, invAmount: r2(x.invAmount), deliveryAmount: r2(x.deliveryAmount), turnoverDays: r1(x.turnoverDays), abc: x.abcTag });
}
const quadrants = QUADS.map(q => {
  const m = quadMeta[q.key];
  return {
    key: q.key, label: q.label, desc: q.desc, thresholdInv: r2(yMed), thresholdOut: r2(xMed),
    sku: m.sku, invAmount: r2(m.invAmount), deliveryAmount: r2(m.deliveryAmount),
    invShare: pct(m.invAmount, totalInv), deliveryShare: pct(m.deliveryAmount, totalDel),
    items: m.items.sort((a, b) => (b.invAmount + b.deliveryAmount) - (a.invAmount + a.deliveryAmount)).slice(0, 12)
  };
});
const points = both.map(x => ({ c: x.code, n: x.name, g: x.category, x: r2(x.deliveryAmount), y: r2(x.invAmount), q: x.invAmount >= yMed ? (x.deliveryAmount >= xMed ? "core" : "overstock") : (x.deliveryAmount >= xMed ? "risk" : "tail") }));

/* ---------- 汇总输出 ---------- */
const topInventory = amountSorted.slice(0, 20).map(x => ({ code: x.code, name: x.name, category: x.category, invAmount: r2(x.invAmount), deliveryAmount: r2(x.deliveryAmount), turnoverDays: r1(x.turnoverDays), health: x.health }));
const topDelivery = all.filter(x => x.deliveryAmount > 0).sort((a, b) => b.deliveryAmount - a.deliveryAmount).slice(0, 20)
  .map(x => ({ code: x.code, name: x.name, category: x.category, invAmount: r2(x.invAmount), deliveryAmount: r2(x.deliveryAmount), turnoverDays: r1(x.turnoverDays), health: x.health }));

const healthyAmount = all.filter(x => x.health === "健康").reduce((s, x) => s + x.invAmount, 0);
const result = {
  asOf,
  sourceFile: path.basename(ORDER_FILE),
  amountBasis: `含税口径：全区库存金额统一以库存结构分析为准，取核验表《基础数据-当日库存表-日更新》“含税库存金额”列（源系统按各商品品类适用税率由不含税金额还原，税率主要为13%/9%/1%/免税）；配送出库金额/数量/毛利统一取配送计划下的${goodsName}（当月实际，与配送计划累计实际额一致）。所有库存金额/库存金额占比/周转天数中的库存金额均为含税金额。`,
  updatedAt: new Date().toLocaleString("zh-CN", { hour12: false }).replace(/\//g, "-"),
  summary: {
    skuCount: all.length,
    inventorySku: all.filter(x => x.invAmount > 0).length,
    deliverySku: all.filter(x => x.deliveryAmount > 0).length,
    matchedSku: both.length,
    zeroOrNegativeSku: all.filter(x => x.invQty <= 0).length,
    negativeSku: all.filter(x => x.invQty < 0).length,
    zeroSku: all.filter(x => x.invQty === 0).length,
    noDeliverySku: all.filter(x => x.deliveryAmount <= 0).length,
    invAmount: r2(totalInv),
    deliveryAmount: r2(totalDel),
    turnoverDays: totalDel > 0 ? r1(totalInv / totalDel) : null,
    healthyRate: pct(healthyAmount, totalInv),
    avgAgeDays: r1(all.filter(x => x.ageDays !== null).reduce((s, x) => s + x.ageDays, 0) / Math.max(1, all.filter(x => x.ageDays !== null).length))
  },
  abc: { basis: "按核验表《1、自动订货表-底表》W列“贵铜配ABC”判定 A/B/C；W列非ABC时按Y列“是否新品”判定：老品→滞销品、新品→新品；其余标记为未标（非A）", rows: abc },
  aging: { basis: "库龄=分析日−最近收货日期", rows: agingRows },
  health: { basis: "周转天数=含税库存金额÷配送计划出库金额（当月实际）；偏紧<0.3天、健康0.3~1.5天、偏慢1.5~3天、积压>3天；库存数量>0且无出库→无出库积压；库存数量≤0→零/负库存。库龄=分析日−核验表《基础数据-当日库存表-日更新》AL列最近收货日期", rows: healthRows },
  categories,
  /* 门店经营分析「大仓库存」唯一权威来源：与库存结构分析完全同源同口径 */
  warehouse: {
    basis: "与库存结构分析同源：取核验表《基础数据-当日库存表-日更新》按商品代码合并，含税库存金额取“含税库存金额”列（万元），品类按顶级大类归一化。",
    sku: all.length,
    negativeSku: all.filter(x => x.invQty < 0).length,
    zeroSku: all.filter(x => x.invQty === 0).length,
    amount: r2(totalInv),
    categories: categories.map(c => ({ name: c.name, sku: c.sku, amount: c.invAmount, negative: c.negative, zero: c.zero }))
  },
  productStructure,
  deliveryMargin,
  quadrants: {
    basis: "以匹配商品含税库存金额与配送金额的中位数为分界",
    thresholdInv: r2(yMed), thresholdOut: r2(xMed), points,
    rows: quadrants
  },
  topInventory: roundRows(topInventory, ["invAmount", "deliveryAmount", "turnoverDays"]),
  topDelivery: roundRows(topDelivery, ["invAmount", "deliveryAmount", "turnoverDays"]),
  notes: `库存与出库按商品代码合并；全区库存金额统一以库存结构分析为准，取《基础数据-当日库存表-日更新》“含税库存金额”列（含税口径，按品类适用税率由不含税还原）；全看板配送出库金额/数量/毛利统一拉取配送计划下的${goodsName}（当月实际，与配送计划累计实际额一致，不折月均）；产品结构分析按品类-子品类对比销售与库存SKU数、金额占比并给出拓品/缩品建议；配送毛利率排名按品类/门店/二级商品口径汇总配送额、毛利与含税库存金额；全看板商品 ABC 统一取自核验表《1、自动订货表-底表》W列“贵铜配ABC”，W列非ABC时按Y列“是否新品”判定：老品→滞销品、新品→新品，其余标记为未标（非A），不再使用商品档案兜底。仅读取用户工作簿，不修改源文件。`
};

fs.mkdirSync(path.dirname(OUT_JSON), { recursive: true });
fs.writeFileSync(OUT_JSON, JSON.stringify(result, null, 2), "utf8");
fs.writeFileSync(OUT_JS, `window.INVENTORY_DATA = ${JSON.stringify(result)};\n`, "utf8");
console.log(`库存结构分析已更新：${result.asOf} · SKU ${result.summary.skuCount} · 库存金额 ${result.summary.invAmount}万 · 出库金额 ${result.summary.deliveryAmount}万`);
