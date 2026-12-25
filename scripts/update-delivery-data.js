const XLSX = require("xlsx");
const fs = require("node:fs");
const path = require("node:path");
const store = require("../lib/excel-store");

const ROOT = path.join(__dirname, "..");
const EXCEL = path.join(ROOT, "看板数据.xlsx");
const BASE = "C:/Users/Administrator/OneDrive/文档/2026铜仁/铜仁采购2026/铜仁采购/采购到货情况跟进/12月/12-23/看板数据/";
const DEPT_FILE = BASE + "1223部门汇总.xlsx";
const STORE_DAY_FILE = BASE + "1223门店-营业日汇总.xlsx";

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

/* 区域数据：按门店日数据回写区域计划/实际，保留现有区域名称、顺序与门店清单不变。
   门店计划为周期值、每日重复，按门店取最新一次；实际按日累加；元换算为万元。 */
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
const now = new Date(), p = n => String(n).padStart(2, "0");
const stamp = `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())} ${p(now.getHours())}:${p(now.getMinutes())}`;
const stampRow = infoRows.find(r => text(r[0]) === "updatedAt");
if (stampRow) stampRow[1] = stamp;
else infoRows.splice(1, 0, ["updatedAt", stamp, "数据更新时间；看板保存时自动写入，也可以手工修改"]);
putSheet("使用说明", infoRows, infoOld);

const tmp = `${EXCEL}.${process.pid}.tmp.xlsx`;
XLSX.writeFile(wb, tmp, { bookType: "xlsx", compression: true });
fs.copyFileSync(tmp, EXCEL);
fs.unlinkSync(tmp);

store.syncSeed(store.readData());
console.log(`已更新 看板数据.xlsx：每日数据 ${dailyUpdated} 行更新 / ${dailyAdded} 行新增；门店日数据 ${storeUpdated} 行更新 / ${storeAdded} 行新增；区域数据 ${regionUpdated} 个区域重算；品类日数据 ${catUpdated} 行更新；更新时间 ${stamp}`);
console.log("已同步 data/seed.json 与 data/seed.js；门店清单及经营分析 Sheet 未改动。");
