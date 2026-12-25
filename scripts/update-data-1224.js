/* 一次性脚本：用 12-24 看板数据目录下的源文件更新 看板数据.xlsx 并同步 data/seed.*
   用法：node scripts/update-data-1224.js （使用项目内 xlsx 或 TR_YJC_Dashboard 的 xlsx）
   不修改门店清单 Sheet；仅更新每日数据/门店日数据/区域数据/品类日数据/使用说明。 */
const fs = require("node:fs");
const path = require("node:path");
let XLSX;
try { XLSX = require("xlsx"); } catch (_) {
  XLSX = require("C:/Users/Administrator/AppData/Local/TR_YJC_Dashboard/node_modules/xlsx");
}

const ROOT = path.join(__dirname, "..");
const EXCEL = path.join(ROOT, "看板数据.xlsx");
const BASE = "C:/Users/Administrator/OneDrive/文档/2026铜仁/铜仁采购2026/铜仁采购/采购到货情况跟进/12月/12-24/看板数据/";
const DEPT_FILE = BASE + "1224部门汇总.xlsx";
const STORE_DAY_FILE = BASE + "1224门店-营业日汇总.xlsx";

const num = v => {
  const n = Number(String(v ?? "").replace(/,/g, "").trim());
  return Number.isFinite(n) ? n : 0;
};
const text = v => String(v ?? "").trim();
const round = (n, d = 2) => Number(n.toFixed(d));
const mdDate = v => {
  const s = text(v);
  const m = s.match(/^(\d{4})(\d{2})(\d{2})$/);
  return m ? `${m[1]}-${m[2]}-${m[3]}` : s;
};

if (!fs.existsSync(EXCEL)) {
  console.error("缺少 看板数据.xlsx，请先从历史版本复制到项目根目录"); process.exit(1);
}
const wb = XLSX.readFile(EXCEL, { cellDates: false });
const rowsOf = name => XLSX.utils.sheet_to_json(wb.Sheets[name], { header: 1, raw: true, defval: "" });
const putSheet = (name, rows, old) => {
  const ws = XLSX.utils.aoa_to_sheet(rows);
  if (old["!cols"]) ws["!cols"] = old["!cols"];
  if (old["!autofilter"]) ws["!autofilter"] = old["!autofilter"];
  wb.Sheets[name] = ws;
};

const deptRows = XLSX.utils.sheet_to_json(XLSX.readFile(DEPT_FILE, { cellDates: false }).Sheets["工作表0"], { header: 1, raw: false, defval: "" });
const deptAmount = new Map();
deptRows.slice(3).forEach(r => {
  const dept = text(r[4]);
  if (dept && dept !== "整体") deptAmount.set(dept, round(num(r[13]) / 10000, 6));
});

const dayRows = XLSX.utils.sheet_to_json(XLSX.readFile(STORE_DAY_FILE, { cellDates: false }).Sheets["工作表0"], { header: 1, raw: false, defval: "" });
const dailySales = new Map();
const storeDaySales = new Map();
dayRows.slice(3).forEach(r => {
  const date = mdDate(r[4]);
  const store = text(r[7]);
  const amount = num(r[15]);
  if (/^\d{4}-\d{2}-\d{2}$/.test(date)) dailySales.set(date, (dailySales.get(date) || 0) + amount);
  if (date && store) {
    const key = `${date}|${store}`;
    storeDaySales.set(key, (storeDaySales.get(key) || 0) + amount);
  }
});

const dailyOld = wb.Sheets["每日数据"];
const dailyRows = rowsOf("每日数据");
const dailyPlan = new Map();
dailyRows.slice(1).forEach(r => dailyPlan.set(text(r[0]), num(r[1])));
let dailyUpdated = 0, dailyAdded = 0;
const dailySeen = new Set();
dailyRows.slice(1).forEach(r => {
  const date = text(r[0]);
  if (!dailySales.has(date)) return;
  r[2] = Math.round(dailySales.get(date) / 10000 * 10) / 10 || 0;
  dailySeen.add(date);
  dailyUpdated++;
});
[...dailySales.keys()].sort().forEach(date => {
  if (dailySeen.has(date)) return;
  dailyRows.push([date, dailyPlan.get(date) || 14.6, Math.round(dailySales.get(date) / 10000 * 10) / 10 || 0]);
  dailyAdded++;
});
putSheet("每日数据", dailyRows, dailyOld);

const listRows = rowsOf("门店清单");
const storeOrder = new Map(), regionMap = new Map();
listRows.slice(1).forEach((r, i) => {
  const name = text(r[0]);
  if (!name) return;
  storeOrder.set(name, i);
  regionMap.set(name, text(r[1]));
});

const storeOld = wb.Sheets["门店日数据"];
const storeRows = rowsOf("门店日数据").slice(1);
const latestPlan = new Map(), knownRegion = new Map();
storeRows.forEach(r => {
  const name = text(r[1]), date = text(r[0]);
  if (!name) return;
  const prev = latestPlan.get(name);
  if (!prev || date >= prev.date) latestPlan.set(name, { date, plan: num(r[3]) });
  if (text(r[2])) knownRegion.set(name, text(r[2]));
});
const storeSeen = new Set();
let storeUpdated = 0, storeAdded = 0;
storeRows.forEach(r => {
  const key = `${text(r[0])}|${text(r[1])}`;
  if (!storeDaySales.has(key)) return;
  r[4] = round(storeDaySales.get(key), 2);
  storeSeen.add(key);
  storeUpdated++;
});
[...storeDaySales.keys()].forEach(key => {
  if (storeSeen.has(key)) return;
  const [date, name] = key.split("|");
  storeRows.push([date, name, regionMap.get(name) || knownRegion.get(name) || "", latestPlan.get(name)?.plan || 0, round(storeDaySales.get(key), 2)]);
  storeAdded++;
});
const sortStore = (a, b) => {
  const d = text(a[0]).localeCompare(text(b[0]));
  if (d) return d;
  const oa = storeOrder.has(text(a[1])) ? storeOrder.get(text(a[1])) : Number.MAX_SAFE_INTEGER;
  const ob = storeOrder.has(text(b[1])) ? storeOrder.get(text(b[1])) : Number.MAX_SAFE_INTEGER;
  return oa - ob || text(a[1]).localeCompare(text(b[1]), "zh-CN");
};
storeRows.sort(sortStore);
putSheet("门店日数据", [["日期", "门店", "区域", "计划额(元)", "实际额(元)"], ...storeRows], storeOld);

/* 区域数据：按门店日数据回写区域计划/实际，保留现有区域名称、顺序与门店清单不变。 */
const regionOld = wb.Sheets["区域数据"];
const regionRows = rowsOf("区域数据");
const regionNames = regionRows.slice(1).map(r => text(r[0])).filter(Boolean);
const regionPlan = new Map(), regionAct = new Map();
for (const r of storeRows) {
  const name = text(r[1]);
  if (!name) continue;
  const region = text(r[2]) || regionMap.get(name) || knownRegion.get(name) || "未分配";
  if (!regionNames.includes(region)) regionNames.push(region);
  regionAct.set(region, (regionAct.get(region) || 0) + num(r[4]));
}
for (const [name, v] of latestPlan) {
  const region = knownRegion.get(name) || regionMap.get(name) || "未分配";
  regionPlan.set(region, (regionPlan.get(region) || 0) + num(v.plan) / 10000);
}
const regionOut = [["区域", "计划额(万)", "实际额(万)"]];
regionNames.forEach(name => regionOut.push([name, round(regionPlan.get(name) || 0, 2), round((regionAct.get(name) || 0) / 10000, 2)]));
putSheet("区域数据", regionOut, regionOld);
const regionUpdated = regionNames.length;

const catOld = wb.Sheets["品类日数据"];
const catRows = rowsOf("品类日数据");
let catUpdated = 0;
catRows.slice(1).forEach(r => {
  const dept = text(r[1]);
  if (!deptAmount.has(dept)) return;
  r[3] = deptAmount.get(dept);
  catUpdated++;
});
putSheet("品类日数据", catRows, catOld);

const infoOld = wb.Sheets["使用说明"];
const infoRows = rowsOf("使用说明");
const now = new Date(Date.now() + 8 * 3600 * 1000), p = n => String(n).padStart(2, "0");
const stamp = `${now.getUTCFullYear()}-${p(now.getUTCMonth() + 1)}-${p(now.getUTCDate())} ${p(now.getUTCHours())}:${p(now.getUTCMinutes())}`;
const stampRow = infoRows.find(r => text(r[0]) === "updatedAt");
if (stampRow) stampRow[1] = stamp;
else infoRows.splice(1, 0, ["updatedAt", stamp, "数据更新时间；看板保存时自动写入，也可以手工修改"]);
putSheet("使用说明", infoRows, infoOld);

const tmp = `${EXCEL}.${process.pid}.tmp.xlsx`;
XLSX.writeFile(wb, tmp, { bookType: "xlsx", compression: true });
fs.copyFileSync(tmp, EXCEL);
fs.unlinkSync(tmp);

/* 同步 data/seed.json 与 data/seed.js（内联实现，避免依赖 lib/excel-store.js 的缓存） */
function cleanNumber(v) {
  const n = Number(String(v).trim());
  return Number.isFinite(n) ? Math.round(n * 10) / 10 : null;
}
function sheetRows(wb, sheetName) {
  const ws = wb.Sheets[sheetName];
  if (!ws) return [];
  return XLSX.utils.sheet_to_json(ws, { header: 1, raw: false, defval: "" });
}
function headerIndex(header, keyword) {
  return header.findIndex(h => String(h || "").includes(keyword));
}
function readDetail(wb, sheetName) {
  const rows = sheetRows(wb, sheetName);
  if (!rows.length) return [];
  const header = rows[0].map(h => String(h || "").trim());
  const iDate = headerIndex(header, "日期");
  const iName = headerIndex(header, "门店") >= 0 ? headerIndex(header, "门店") : headerIndex(header, "品类");
  const iRegion = headerIndex(header, "区域");
  const iPlan = headerIndex(header, "计划额");
  const iAct = headerIndex(header, "实际额");
  if (iDate < 0 || iName < 0 || iPlan < 0 || iAct < 0) return [];
  return rows.slice(1).map(row => {
    const date = String(row[iDate] || "").trim();
    const name = String(row[iName] || "").trim();
    const plan = cleanNumber(row[iPlan]);
    const act = cleanNumber(row[iAct]);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !name || plan === null || act === null) return null;
    const o = { date, name, plan, act };
    if (iRegion >= 0) o.region = String(row[iRegion] || "").trim();
    return o;
  }).filter(Boolean);
}

const wb2 = XLSX.readFile(EXCEL, { cellDates: false, sheets: ["每日数据", "区域数据", "门店清单", "门店日数据", "品类日数据", "使用说明"] });
const daily = {};
sheetRows(wb2, "每日数据").slice(1).forEach(row => {
  const d = String(row[0] || "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return;
  const pv = cleanNumber(row[1]), av = cleanNumber(row[2]);
  if (pv !== null && av !== null) daily[d] = [pv, av];
});
const regions = [];
sheetRows(wb2, "区域数据").slice(1).forEach(row => {
  const name = String(row[0] || "").trim();
  const pv = cleanNumber(row[1]), av = cleanNumber(row[2]);
  if (name && pv !== null && av !== null) regions.push({ name, plan: pv, act: av });
});
let storeRegions = sheetRows(wb2, "门店清单").slice(1)
  .map(r => ({ name: String(r[0] || "").trim(), region: String(r[1] || "").trim() }))
  .filter(x => x.name);
const stores = readDetail(wb2, "门店日数据");
const categories = readDetail(wb2, "品类日数据");
const regionByName = new Map(storeRegions.map(r => [r.name, r.region]));
stores.forEach(s => {
  if (!s.region && regionByName.has(s.name)) s.region = regionByName.get(s.name);
  if (s.region && regionByName.has(s.name) && !regionByName.get(s.name)) regionByName.set(s.name, s.region);
});
if (!storeRegions.length) {
  const seen = new Set();
  storeRegions = stores.filter(s => s.name && !seen.has(s.name) && seen.add(s.name))
    .map(s => ({ name: s.name, region: s.region || "" }));
} else {
  storeRegions.forEach(r => { if (!r.region) r.region = regionByName.get(r.name) || ""; });
}
const infoRows2 = sheetRows(wb2, "使用说明");
const hit = infoRows2.find(r => String(r[0]).trim() === "updatedAt");
const updatedAt = (hit && hit[1]) ? String(hit[1]).trim() : stamp;
const seed = { updatedAt, regions, daily, stores, categories, storeRegions };
const SEED_FILE = path.join(ROOT, "data", "seed.json");
const SEED_JS_FILE = path.join(ROOT, "data", "seed.js");
fs.writeFileSync(SEED_FILE, JSON.stringify(seed, null, 2) + "\n", "utf8");
fs.writeFileSync(SEED_JS_FILE, `window.SEED_DATA = ${JSON.stringify(seed)};\n`, "utf8");

console.log(`已更新 看板数据.xlsx：每日数据 ${dailyUpdated} 行更新 / ${dailyAdded} 行新增；门店日数据 ${storeUpdated} 行更新 / ${storeAdded} 行新增；区域数据 ${regionUpdated} 个区域重算；品类日数据 ${catUpdated} 行更新；更新时间 ${stamp}`);
console.log("已同步 data/seed.json 与 data/seed.js；门店清单及经营分析 Sheet 未改动。");
