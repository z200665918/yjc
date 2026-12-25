/*
 * 门店经营分析 · 门店维度明细与违规自采清单（12-23 权威来源）
 * 判定规则沿用 lib/store-analysis.js：配送数量 > 50 且 库存数量 < 0
 * 数据源：
 *   门店销售信息 - 1223ABC分析.xlsx (sheet: data, 表头行3)
 *   门店库存信息 - 1223全区库存查询-商品库存.xlsx (sheet: 工作表0, 表头行3, 需流式解析)
 *   门店配送信息 - 1223门店商品汇总.xlsx (sheet: 工作表0, 表头行3)
 * 自采金额取门店商品汇总的“配送金额”列；自采金额占比 = 违规自采金额 / 该门店该部门(类别)销售总额(ABC分析)
 * 同时汇总门店级配送量/库存量/销售量/销售额与商品代码集合，供 TOP20、四象限与违规自采清单共用，
 * 保证门店经营分析各项数据来源一致。
 */
const XLSX = require("xlsx");
const fs = require("fs");
const path = require("path");
const zlib = require("zlib");

const ROOT = path.join(__dirname, "..");
const DIR = process.env.SRC_DIR || "C:/Users/Administrator/OneDrive/文档/2026铜仁/铜仁采购2026/铜仁采购/采购到货情况跟进/12月/12-23/看板数据/";
const TAG = process.env.SRC_TAG || "1223";
const SALES_FILE = process.env.SALES_FILE || (DIR + TAG + "ABC分析.xlsx");
const INV_FILE = process.env.INV_FILE || (DIR + TAG + "全区库存查询-商品库存.xlsx");
const DELIV_FILE = process.env.DELIV_FILE || (DIR + TAG + "门店商品汇总.xlsx");
const OUT_JSON = path.join(ROOT, "data", "store-analysis.json");
const OUT_JS = path.join(ROOT, "data", "store-analysis.js");

const HEADER_ROW = 2;              // 0-based: 第3行是表头
const DELIVERY_MIN = 50;           // 配送数量阈值（>50）
const PERIOD = process.env.PERIOD || "2026-12-01 ~ 2026-12-23";
const num = v => { const n = Number(String(v ?? "").replace(/,/g, "").trim()); return Number.isFinite(n) ? n : 0; };
const txt = v => String(v ?? "").trim();
const r2 = n => Math.round(n * 100) / 100;
const normCode = v => txt(v).replace(/\.0+$/, "");
const isStore = name => {
  const s = txt(name);
  return !!s && !s.includes("配送中心") && !["门店名称", "调往门店名称", "配送门店名称"].includes(s);
};
/* 门店名称统一：去掉 "1141-" 这类前缀中的门店编码差异，仅保留 "-" 后的名称用于匹配；同时保留编码 */
function storeParts(name) {
  const s = txt(name);
  const m = s.match(/^(\d+)-(.*)$/);
  return { code: m ? m[1] : "", name: m ? m[2] : s, raw: s };
}
function storeKey(name, code) {
  const p = storeParts(name);
  const c = txt(code) || p.code;
  return c ? "C:" + c : "N:" + p.name;
}

/* ---------- 流式解析超大库存 xlsx（解压后 >500MB，SheetJS 无法整体加载） ---------- */
function findZipEntry(b, name) {
  let eocd = -1;
  for (let i = b.length - 22; i >= Math.max(0, b.length - 65557); i--) {
    if (b.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error("库存文件不是有效 xlsx（未找到 EOCD）");
  const cnt = b.readUInt16LE(eocd + 10), off = b.readUInt32LE(eocd + 16);
  let p = off;
  for (let k = 0; k < cnt; k++) {
    if (b.readUInt32LE(p) !== 0x02014b50) break;
    const method = b.readUInt16LE(p + 10), comp = b.readUInt32LE(p + 20);
    const nl = b.readUInt16LE(p + 28), el = b.readUInt16LE(p + 30), cl = b.readUInt16LE(p + 32), lho = b.readUInt32LE(p + 42);
    const nm = b.slice(p + 46, p + 46 + nl).toString("latin1");
    if (nm === name) return { method, comp, lho };
    p += 46 + nl + el + cl;
  }
  return null;
}
function parseRowCells(rowXml) {
  const out = {};
  const re = /<c r="([A-Z]+)\d+"[^>]*?(?:t="([^"]+)")?[^>]*>(.*?)<\/c>/g;
  let m;
  while ((m = re.exec(rowXml))) {
    const col = m[1], body = m[3];
    const iv = body.match(/<is>.*?<t[^>]*>(.*?)<\/t>/s);
    const nv = body.match(/<v>(.*?)<\/v>/s);
    let v = "";
    if (iv) v = iv[1].replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">");
    else if (nv) v = nv[1];
    out[col] = v;
  }
  return out;
}
function streamInventory(file, onRow) {
  return new Promise((resolve, reject) => {
    const b = fs.readFileSync(file);
    const e = findZipEntry(b, "xl/worksheets/sheet1.xml");
    if (!e) return reject(new Error("库存文件缺少 sheet1.xml"));
    const nl = b.readUInt16LE(e.lho + 26), el = b.readUInt16LE(e.lho + 28);
    const comp = b.slice(e.lho + 30 + nl + el, e.lho + 30 + nl + el + e.comp);
    const inf = zlib.createInflateRaw();
    let buf = "", rowNo = 0;
    inf.on("data", chunk => {
      buf += chunk.toString("utf8");
      let idx;
      while ((idx = buf.indexOf("<row ", 0)) >= 0) {
        const end = buf.indexOf("</row>", idx);
        if (end < 0) break;
        const rowXml = buf.slice(idx, end + 6);
        buf = buf.slice(end + 6);
        rowNo++;
        if (rowNo <= HEADER_ROW) continue; // 跳过标题2行+表头
        onRow(parseRowCells(rowXml));
      }
      if (buf.length > 4e6) buf = buf.slice(-20000);
    });
    inf.on("end", resolve);
    inf.on("error", reject);
    inf.write(comp); inf.end();
  });
}

function addStoreSlot(map, key, name, code) {
  if (!map.has(key)) map.set(key, {
    name, code: txt(code), salesQty: 0, salesAmt: 0,
    deliveryQty: 0, inventoryQty: 0, skuCodes: new Set()
  });
  const b = map.get(key);
  if (!b.code && code) b.code = txt(code);
  return b;
}

async function collect() {
  console.log("读取门店库存（流式，文件较大）...");
  /* 库存：门店名(C) 门店编号(B) 商品代码(I) 商品名称(J) 商品类别(M) 库存数量(P)，仅负数记录保留违规判定 */
  const invMap = new Map(); // key -> {name,code,qty,dept,prodName}
  const storeMap = new Map();
  await streamInventory(INV_FILE, c => {
    const qty = num(c.P);
    const storedName = c.C || "";
    const code = normCode(c.I);
    if (!isStore(storedName) || !code) return;
    const k = storeKey(storedName, c.B);
    const b = addStoreSlot(storeMap, k, storedName, c.B);
    b.inventoryQty += qty;
    b.skuCodes.add(code);
    if (qty >= 0) return;
    const prev = invMap.get(k + "|" + code);
    const qtyAbs = Math.abs(qty);
    if (!prev || qtyAbs > prev._abs) invMap.set(k + "|" + code, { storeName: storedName, storeCode: c.B || "", code, prodName: c.J || "", dept: c.M || "", qty: r2(qty), _abs: qtyAbs });
  });
  console.log("  负库存 SKU-门店记录:", invMap.size);

  console.log("读取门店配送...");
  const delivWb = XLSX.readFile(DELIV_FILE, { cellDates: false });
  const delivRows = XLSX.utils.sheet_to_json(delivWb.Sheets["工作表0"], { header: 1, raw: false, defval: "", blankrows: false });
  const delivMap = new Map(); // key -> {qty,amt,storeName,prodName}
  for (let i = HEADER_ROW + 1; i < delivRows.length; i++) {
    const r = delivRows[i];
    const code = normCode(r[10]);
    const storedName = txt(r[6]);
    if (!code || !isStore(storedName)) continue;
    const k = storeKey(storedName, r[5]);
    const qty = num(r[23]); // 配送数量
    const amt = num(r[26]); // 配送金额（作为违规自采金额）
    const b = addStoreSlot(storeMap, k, storedName, r[5]);
    b.deliveryQty += qty;
    b.skuCodes.add(code);
    if (qty <= DELIVERY_MIN) continue;
    const dk = k + "|" + code;
    const prev = delivMap.get(dk);
    if (!prev || qty > prev.qty) delivMap.set(dk, { storeName: storedName, prodName: txt(r[11]), qty: r2(qty), amt: r2(amt) });
  }
  console.log("  配送>50 SKU-门店记录:", delivMap.size);

  console.log("读取门店销售(ABC分析)...");
  const salesWb = XLSX.readFile(SALES_FILE, { cellDates: false });
  const salesRows = XLSX.utils.sheet_to_json(salesWb.Sheets["data"], { header: 1, raw: false, defval: "", blankrows: false });
  const salesMap = new Map(); // key -> {salesQty,salesAmt,dept,prodName}
  const catSalesMap = new Map(); // 该门店该部门销售总额：storeKey|dept -> amt
  for (let i = HEADER_ROW + 1; i < salesRows.length; i++) {
    const r = salesRows[i];
    const code = normCode(r[14]);
    const storedName = txt(r[3]);
    if (!code || !isStore(storedName)) continue;
    const sk = storeKey(storedName, r[2]);
    const amt = num(r[4]), qty = num(r[11]);
    const dept = txt(r[19]);
    const b = addStoreSlot(storeMap, sk, storedName, r[2]);
    b.salesQty += qty; b.salesAmt += amt;
    b.skuCodes.add(code);
    /* 自采金额占比分母：该门店该部门（类别）全部商品销售金额合计 */
    const ck = sk + "|" + dept;
    catSalesMap.set(ck, (catSalesMap.get(ck) || 0) + amt);
    const k = sk + "|" + code;
    const prev = salesMap.get(k);
    if (!prev) salesMap.set(k, { prodName: txt(r[16]), dept, salesQty: r2(qty), salesAmt: r2(amt) });
    else { prev.salesQty = r2(prev.salesQty + qty); prev.salesAmt = r2(prev.salesAmt + amt); }
  }
  console.log("  销售 SKU-门店记录:", salesMap.size, " 门店-部门汇总:", catSalesMap.size);

  /* 判定：配送 > 50 且 库存 < 0。以库存负数为基准交集配送 */
  const regionOf = new Map();
  try {
    const seed = JSON.parse(fs.readFileSync(path.join(ROOT, "data", "seed.json"), "utf8"));
    (seed.storeRegions || []).forEach(x => regionOf.set(x.name, x.region || "未分配"));
  } catch (_) {}
  const viol = [];
  for (const [key, inv] of invMap) {
    const d = delivMap.get(key);
    if (!d) continue;
    const s = salesMap.get(key);
    const p = storeParts(inv.storeName);
    const selfAmt = d.amt || 0;
    const salesAmt = s ? s.salesAmt : 0;
    const dept = (s && s.dept) || inv.dept || "未分类";
    /* 占比分母：该门店该部门（类别）销售总额；无匹配或为0时显示“—” */
    const catKey = storeKey(inv.storeName, inv.storeCode) + "|" + dept;
    const catSalesAmt = catSalesMap.get(catKey) || 0;
    viol.push({
      store: inv.storeName,
      region: regionOf.get(inv.storeName) || regionOf.get(p.name) || "未分配",
      code: inv.code,
      name: inv.prodName || d.prodName || (s && s.prodName) || inv.code,
      dept: dept,
      salesQty: s ? s.salesQty : 0,
      salesAmt: salesAmt,
      deliveryQty: d.qty,
      inventoryQty: inv.qty,
      selfAmt: r2(selfAmt),
      selfAmtRatio: r2(catSalesAmt) > 0 ? Math.round(selfAmt / catSalesAmt * 1000) / 10 : null
    });
  }
  viol.sort((a, b) => (b.deliveryQty - a.deliveryQty) || (Math.abs(b.inventoryQty) - Math.abs(a.inventoryQty)));
  console.log("违规自采命中:", viol.length, "条，涉及门店:", new Set(viol.map(r => r.store)).size);

  const stores = [...storeMap.values()].map(b => ({
    name: b.name,
    code: b.code,
    region: regionOf.get(b.name) || regionOf.get(storeParts(b.name).name) || "未分配",
    salesQty: r2(b.salesQty),
    salesAmt: r2(b.salesAmt),
    deliveryQty: r2(b.deliveryQty),
    inventoryQty: r2(b.inventoryQty),
    skuCodes: b.skuCodes
  })).sort((a, b) => a.name.localeCompare(b.name, "zh-CN"));

  return {
    period: PERIOD,
    stores,
    violations: viol,
    violationBasis: `违规自采判定沿用原规则：配送数量>50 且 门店库存数量<0。门店销售取《${path.basename(SALES_FILE)}》，门店库存取《${path.basename(INV_FILE)}》，门店配送取《${path.basename(DELIV_FILE)}》，按门店编码+商品代码匹配。自采金额=该商品配送金额（《${path.basename(DELIV_FILE)}》配送金额列）；自采金额占比=违规自采金额÷该门店该部门(类别)销售总额（《${path.basename(SALES_FILE)}》中该门店该部门全部商品销售金额合计），该部门销售总额为0时显示“—”。`
  };
}

async function main() {
  const data = await collect();
  /* 写回 store-analysis.json / js（供独立调用；完整门店经营分析由 lib/store-analysis.js 统一生成） */
  const out = JSON.parse(fs.readFileSync(OUT_JSON, "utf8"));
  out.violations = data.violations;
  out.summary = out.summary || {};
  out.summary.violationCount = data.violations.length;
  out.summary.violationStoreCount = new Set(data.violations.map(r => r.store)).size;
  out.violationBasis = data.violationBasis;
  out.updatedAt = new Date(Date.now() + 8 * 3600 * 1000).toISOString().replace("T", " ").slice(0, 16);
  fs.writeFileSync(OUT_JSON, JSON.stringify(out, null, 2) + "\n", "utf8");
  fs.writeFileSync(OUT_JS, `window.STORE_ANALYSIS = ${JSON.stringify(out)};\n`, "utf8");
  console.log("已写回 data/store-analysis.json 与 store-analysis.js");
}
module.exports = { collect, main };
if (require.main === module) {
  main().catch(e => { console.error("违规自采更新失败:", e.stack || e.message); process.exit(1); });
}
