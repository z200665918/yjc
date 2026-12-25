/*
 * 供应商备货计划数据生成
 * 来源：铜仁云聚仓订货数据日常核验-1217_releast.xlsm / “1、自动订货表-底表”
 * 列：B商品编码 C商品条码 D商品名称 E规格型号 G采购单位 H采购系数 S大类 AH月度配送量 AJ批发端月配送量 AL当前库存 BZ供应商
 * 月均配送量 = AH ÷ H；批发端月配送量 = AJ ÷ H
 * 月计划需求量 = 月均配送量 + 批发端月配送量，不再除以采购系数、不扣减库存
 * 数量字段一律向上取整为整数；采购系数 H 保留原值；无周需求量列
 * 月计划需求量 ≤ 0 的商品默认删除，不纳入备货计划
 */
const fs = require("fs");
const path = require("path");
const XLSX = require("xlsx");

const ROOT = path.join(__dirname, "..");
const ORDER_FILE = process.env.ORDER_FILE || "C:/Users/Administrator/OneDrive/文档/2026铜仁/铜仁采购2026/铜仁采购/采购到货情况跟进/12月/12-23/看板数据/铜仁云聚仓订货数据日常核验-1223_releast.xlsm";
const SHEET = "1、自动订货表-底表";
const OUT_JSON = path.join(ROOT, "data", "supplier-stock-plan.json");

function text(v) { return v === undefined || v === null ? "" : String(v).trim(); }
function num(v) {
  const n = Number(String(v ?? "").replace(/,/g, "").trim());
  return Number.isFinite(n) ? n : 0;
}
function r2(n) { return Math.round(n * 100) / 100; }
function ceil(n) { return Number.isFinite(n) ? Math.ceil(n) : 0; }
function asOfOf(file) {
  const base = path.basename(file);
  let m = base.match(/(\d{4})(\d{2})(\d{2})_releast/);   // 121709_releast 形式
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = base.match(/(\d{4})_releast/);                     // 1217_releast 形式（月日）
  if (m) { const s = m[1]; return `2026-${s.slice(0, 2)}-${s.slice(2, 4)}`; }
  return "";
}

const wb = XLSX.readFile(ORDER_FILE, { cellDates: false });
if (!wb.Sheets[SHEET]) throw new Error(`核验表缺少 Sheet：${SHEET}`);
const rows = XLSX.utils.sheet_to_json(wb.Sheets[SHEET], { header: 1, raw: true, defval: "", blankrows: false });

/* 表头在第 2 行（索引1），数据从索引 2 开始；按列名校验以防列错位 */
const header = rows[1].map(text);
const mustHave = { code: "商品编码", barcode: "商品条码", name: "商品名称", spec: "规格型号", unit: "采购单位", factor: "采购系数", category: "大类", monthAvg: "月度配送量", aj: "批发端月配送量", stock: "当前库存", supplier: "供应商" };
for (const [k, label] of Object.entries(mustHave)) {
  if (!header.includes(label)) throw new Error(`底表关键列缺失：${label}（检查 ${k}）`);
}
const C = Object.fromEntries(Object.entries(mustHave).map(([k, label]) => [k, header.indexOf(label)]));

const items = [];
let removedNonPositive = 0;
for (let i = 2; i < rows.length; i++) {
  const r = rows[i];
  const code = text(r[C.code]);
  if (!code) continue;
  const factor = num(r[C.factor]);
  const monthAvg = num(r[C.monthAvg]); // AH 月度配送量
  const aj = num(r[C.aj]);             // AJ 批发端月配送量
  const supplier = text(r[C.supplier]) || "未匹配供应商";
  /* 两列均换算为采购规格：月均配送量=AH÷采购系数；批发端月配送量=AJ÷采购系数 */
  const monthlyAvgPerFactor = factor > 0 ? monthAvg / factor : 0;
  const ajPerFactor = factor > 0 ? aj / factor : 0;
  const ai = ceil(monthlyAvgPerFactor); // 看板月均配送量
  const aiWholesale = ceil(ajPerFactor); // 看板批发端月配送量
  /* 月计划需求量=月均配送量+批发端月配送量，不再除以采购系数、不扣减库存 */
  const plan = ai + aiWholesale;
  const monthlyPlan = ceil(plan);
  /* 月计划需求量 ≤ 0 的商品默认删除 */
  if (monthlyPlan <= 0) { removedNonPositive++; continue; }
  items.push({
    code,
    barcode: text(r[C.barcode]),
    name: text(r[C.name]) || code,
    spec: text(r[C.spec]),
    unit: text(r[C.unit]),
    factor,
    category: text(r[C.category]) || "未分类",
    supplier,
    ai,                  // 兼容旧键名：月均配送量(已÷采购系数)
    aj: aiWholesale,     // 批发端月配送量(已÷采购系数)
    monthlyPlan
  });
}

const suppliers = [...new Set(items.map(x => x.supplier))].sort((a, b) => a.localeCompare(b, "zh-CN"));
const out = {
  asOf: asOfOf(ORDER_FILE),
  sourceFile: path.basename(ORDER_FILE),
  updatedAt: new Date().toISOString(),
  basis: "来源《铜仁云聚仓订货数据日常核验》“1、自动订货表-底表”：月均配送量=月度配送量AH列÷采购系数H列；批发端月配送量=批发端月配送量AJ列÷采购系数H列；月计划需求量=月均配送量+批发端月配送量（不再除以采购系数、不扣减库存）。数量字段一律向上取整为整数，采购系数保留原值；月计划需求量≤0 的商品默认删除。按供应商关键词筛选，导出按供应商拆分为备货需求表，其中贵阳仓按大类拆分为多个 sheet。",
  columns: { code: "B", barcode: "C", name: "D", spec: "E", unit: "G", factor: "H", category: "S", monthAvg: "AH", aj: "AJ", stock: "AL", supplier: "BZ" },
  suppliers,
  rows: items.sort((a, b) => a.supplier.localeCompare(b.supplier, "zh-CN") || b.monthlyPlan - a.monthlyPlan || a.code.localeCompare(b.code))
};

fs.mkdirSync(path.dirname(OUT_JSON), { recursive: true });
fs.writeFileSync(OUT_JSON, JSON.stringify(out));
console.log(`供应商备货计划已生成：${out.asOf} · ${items.length} 行 · ${suppliers.length} 个供应商（已删除月计划需求量≤0 的 ${removedNonPositive} 行）`);
console.log(`月计划需求量示例：${items[0] ? items[0].name + " 月均=" + items[0].ai + " 批发端=" + items[0].aj + " → 月计划=" + items[0].monthlyPlan : "--"}`);
