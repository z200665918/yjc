const store = require("./excel-store");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");
const INVENTORY_JSON = path.join(ROOT, "data", "inventory-analysis.json");
const OUT_JSON = path.join(ROOT, "data", "store-analysis.json");
const OUT_JS = path.join(ROOT, "data", "store-analysis.js");
const FALLBACK_PERIOD = "2026-12-01 ~ 2026-12-23";

function num(v) {
  const s = String(v == null ? "" : v).replace(/[,%\s]/g, "");
  if (!s || s === "-" || s === "—") return 0;
  const n = Number(s);
  return Number.isFinite(n) ? n : 0;
}
function round2(n) { return Math.round(n * 100) / 100; }
function stamp() {
  const d = new Date(Date.now() + 8 * 3600 * 1000);
  const p = n => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
}
function shortName(name) {
  const s = String(name || "").trim();
  const m = s.match(/^\d+-(.*)$/);
  return m ? m[1] : s;
}
function median(values) {
  const a = values.slice().sort((x, y) => x - y);
  if (!a.length) return 0;
  const m = Math.floor(a.length / 2);
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
}

/* 门店经营分析各项数据来源（12-23 权威口径）：
   - 大仓库存 SKU / 含税库存金额 / 负库存 SKU / 0 库存 SKU / 大仓库存品类结构：直接取库存结构分析的 warehouse 块
     （同源核验表《基础数据-当日库存表-日更新》，按商品代码合并，含税库存金额，与「库存结构分析」完全一致）
   - 门店配送额：取《看板数据.xlsx》门店日数据实际额（用户维护的唯一权威数据源）
   - 门店配送数量 / 门店库存数量 / 门店销售与违规自采：取 12-23 门店商品汇总 / 全区库存查询 / ABC分析
     （由 scripts/update-violation.js 的 collect() 提供；无实时采集时复用已落盘结果）
*/
function update(onProgress = () => {}, collected = null) {
  if (!fs.existsSync(INVENTORY_JSON)) throw new Error("未找到库存结构分析数据：" + INVENTORY_JSON);
  const invAnalysis = JSON.parse(fs.readFileSync(INVENTORY_JSON, "utf8"));
  const wh = invAnalysis.warehouse;
  if (!wh || !Array.isArray(wh.categories)) {
    throw new Error("库存结构分析缺少 warehouse 大仓库存块，请先运行 scripts/build-inventory-analysis.js");
  }
  onProgress(15, "已读取库存结构分析的大仓库存权威数据");

  const dash = store.readData();
  const regionOf = new Map((dash.storeRegions || []).map(r => [r.name, r.region || "未分配"]));
  const regionByShort = new Map((dash.storeRegions || []).map(r => [shortName(r.name), r.region || "未分配"]));
  const deliveryAmtMap = new Map(), deliveryAmtByShort = new Map();
  let deliveryAmtStart = "", deliveryAmtEnd = "";
  (dash.stores || []).forEach(r => {
    const name = String(r.name || "").trim();
    if (!name || name.includes("配送中心")) return;
    const amt = num(r.act);
    deliveryAmtMap.set(name, (deliveryAmtMap.get(name) || 0) + amt);
    deliveryAmtByShort.set(shortName(name), (deliveryAmtByShort.get(shortName(name)) || 0) + amt);
    if (amt > 0) {
      const d = String(r.date || "");
      if (!deliveryAmtStart || d < deliveryAmtStart) deliveryAmtStart = d;
      if (!deliveryAmtEnd || d > deliveryAmtEnd) deliveryAmtEnd = d;
    }
  });
  const amtOf = name => deliveryAmtMap.has(name) ? deliveryAmtMap.get(name) : (deliveryAmtByShort.get(shortName(name)) || 0);
  const regOf = name => regionOf.get(name) || regionByShort.get(shortName(name)) || "未分配";

  let stores = [], violations = [], quadrants = [], codesByStore = new Map();
  let period = FALLBACK_PERIOD, violationBasis = "";
  if (collected && Array.isArray(collected.stores) && collected.stores.length) {
    onProgress(40, `已读取 ${period} 门店配送/库存/销售明细`);
    period = collected.period || FALLBACK_PERIOD;
    violationBasis = collected.violationBasis || "";
    violations = collected.violations || [];
    codesByStore = new Map(collected.stores.map(b => [b.name, b.skuCodes || new Set()]));
    stores = collected.stores.map(b => ({
      name: b.name,
      region: regOf(b.name),
      code: b.code,
      salesQty: round2(b.salesQty),
      salesAmt: round2(b.salesAmt),
      deliveryQty: round2(b.deliveryQty),
      deliveryAmt: round2(amtOf(b.name)),
      inventoryQty: round2(b.inventoryQty)
    }));
  } else {
    onProgress(40, "已读取已落盘的门店维度明细");
    const prev = JSON.parse(fs.readFileSync(OUT_JSON, "utf8"));
    period = prev.period || FALLBACK_PERIOD;
    violationBasis = prev.violationBasis || "";
    violations = prev.violations || [];
    quadrants = prev.quadrants || [];
    stores = (prev.stores || []).map(s => ({ ...s, deliveryAmt: round2(amtOf(s.name)) }));
  }

  const mDelivery = median(stores.map(s => s.deliveryQty));
  const mInv = median(stores.map(s => s.inventoryQty));
  stores.forEach(s => {
    const hiDelivery = s.deliveryQty >= mDelivery, hiInv = s.inventoryQty >= mInv;
    s.sellThrough = s.deliveryQty + Math.max(0, s.inventoryQty) > 0
      ? round2(s.deliveryQty / (s.deliveryQty + Math.max(0, s.inventoryQty))) : 0;
    s.quadrant = hiDelivery ? (hiInv ? "高配送高库存" : "高配送低库存") : (hiInv ? "低配送高库存" : "低配送低库存");
  });
  if (collected && Array.isArray(collected.stores) && collected.stores.length) {
    quadrants = ["高配送高库存", "高配送低库存", "低配送高库存", "低配送低库存"]
      .map(name => {
        const group = stores.filter(s => s.quadrant === name);
        const codes = new Set();
        group.forEach(s => (codesByStore.get(s.name) || new Set()).forEach(c => codes.add(c)));
        return { name, count: codes.size, barcodeCount: codes.size, storeCount: group.length };
      });
  }

  onProgress(70, "正在汇总门店经营分析指标");
  const deliveryAmountPeriod = deliveryAmtStart && deliveryAmtEnd ? `${deliveryAmtStart} ~ ${deliveryAmtEnd}` : "";
  const top = stores.slice().sort((a, b) => b.deliveryAmt - a.deliveryAmt).slice(0, 20);
  const out = {
    updatedAt: stamp(),
    period,
    deliveryAmountPeriod,
    deliveryBasis: `大仓库存 SKU / 含税库存金额 / 负库存与 0 库存 SKU / 大仓库存品类结构直接取库存结构分析（核验表《基础数据-当日库存表-日更新》含税库存金额）；门店配送额取《看板数据.xlsx》门店日数据实际额；配送量、门店库存量与门店销售取 ${period} 门店商品汇总 / 全区库存查询 / ABC分析明细。`,
    quadrantBasis: "四象限按门店配送数量与库存数量中位数划分；条码数按象限内门店的商品代码去重统计。",
    violationBasis,
    summary: {
      warehouseSku: wh.sku,
      warehouseAmount: wh.amount,
      warehouseNegativeSku: wh.negativeSku,
      warehouseZeroStock: wh.zeroSku,
      storeCount: stores.length,
      topDeliveryQty: round2(top.reduce((a, s) => a + s.deliveryQty, 0)),
      topDeliveryAmt: round2(top.reduce((a, s) => a + s.deliveryAmt, 0) / 10000),
      violationCount: violations.length,
      violationStoreCount: new Set(violations.map(r => r.store)).size,
      categoryCount: wh.categories.length
    },
    warehouseCategories: wh.categories.map(c => ({
      name: c.name, sku: c.sku, amount: c.amount, negative: c.negative, zero: c.zero
    })),
    quadrants,
    top,
    violations,
    stores
  };

  onProgress(88, "指标计算完成，正在写入分析结果");
  fs.writeFileSync(OUT_JSON, JSON.stringify(out, null, 2) + "\n", "utf8");
  fs.writeFileSync(OUT_JS, `window.STORE_ANALYSIS = ${JSON.stringify(out)};\n`, "utf8");
  onProgress(96, "分析结果已写入");
  console.log("分析数据已按权威来源生成（大仓库存与库存结构分析一致）。");
  console.log("大仓库存:", out.summary.warehouseSku, "SKU /", out.summary.warehouseAmount, "万元；门店数:", out.summary.storeCount, "违规自采商品:", out.summary.violationCount, "涉及门店:", out.summary.violationStoreCount);
  return out;
}

module.exports = { update };
