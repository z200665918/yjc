/* 用 12-26 看板数据目录下的源文件更新 看板数据.xlsx 每日/门店日/品类日表、
   data/seed.json|js 与 data/shortage.json|js。
   - 绝不修改 门店清单 与 区域数据 Sheet（均为用户维护的权威数据，区域进度直接取自 区域数据）；
   - 本次未提供 12-26 安得预警文件，沿用既有安得预警条码（保留 asOf 与来源）；
   - 缺货清单仅保留北京时间当日数据。 */
const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const XLSX = require("xlsx");

const ROOT = path.join(__dirname, "..");
const EXCEL = path.join(ROOT, "看板数据.xlsx");
const BASE = "C:/Users/Administrator/OneDrive/文档/2026铜仁/铜仁采购2026/铜仁采购/采购到货情况跟进/12月/12-26/数据看板/";
const DAY_FILE = BASE + "1226门店-营业日汇总.xlsx";
const DEPT_FILE = BASE + "1226部门汇总.xlsx";
const GY_FILE = BASE + "1226贵阳可用库存.xlsx";
const ORDER_FILE = BASE + "铜仁云聚仓订货数据日常核验-1226_releast.xlsm";
const GY_AUDIT_FILE = BASE + "1226贵阳日期审核淘汰.xlsx";
const WHOLESALE_FILE = BASE + "1226批发订单明细.xlsx";
const GOODS_FILE = BASE + "1226商品汇总.xlsx";
const SHORTAGE_TPL = path.join(ROOT, "缺货看板数据.xlsx");
const DATA_DATE = "2026-12-26"; /* 统计口径固定为 12-26，避免跨日运行误标日期 */

const text = v => (v === undefined || v === null ? "" : String(v).trim());
const num = v => {
  const n = Number(String(v ?? "").replace(/,/g, "").trim());
  return Number.isFinite(n) ? n : 0;
};
const round = (n, d = 2) => Number(n.toFixed(d));
const mdDate = v => {
  const s = text(v);
  const m = s.match(/^(\d{4})(\d{2})(\d{2})$/);
  return m ? `${m[1]}-${m[2]}-${m[3]}` : s;
};
const beijingStamp = () => {
  const d = new Date(Date.now() + 8 * 3600 * 1000), p = n => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
};
const beijingYmd = () => DATA_DATE;
/* 更新时间取源文件最新落盘时间（北京时间），与数据口径一致且可重复执行 */
const beijingDataStamp = () => {
  const files = [DAY_FILE, DEPT_FILE, GY_FILE, ORDER_FILE, GY_AUDIT_FILE, WHOLESALE_FILE, GOODS_FILE, BASE + "1226ABC分析.xlsx", BASE + "1226门店商品汇总.xlsx", BASE + "1226全区库存查询-商品库存.xlsx"];
  const latest = Math.max(...files.filter(fs.existsSync).map(f => fs.statSync(f).mtimeMs));
  const d = new Date(latest + 8 * 3600 * 1000), p = n => String(n).padStart(2, "0");
  return `${DATA_DATE} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
};
const sheetRows = (wb, name) => XLSX.utils.sheet_to_json(wb.Sheets[name], { header: 1, raw: false, defval: "", blankrows: false });
const putSheet = (wb, name, rows) => {
  const old = wb.Sheets[name];
  const ws = XLSX.utils.aoa_to_sheet(rows);
  if (old && old["!cols"]) ws["!cols"] = old["!cols"];
  if (old && old["!autofilter"]) ws["!autofilter"] = old["!autofilter"];
  wb.Sheets[name] = ws;
};
const readCompact = (file, sheets) => {
  const wb = XLSX.readFile(file, { cellDates: false, ...(sheets ? { sheets } : {}) });
  const out = {};
  for (const name of wb.SheetNames) {
    out[name] = XLSX.utils.sheet_to_json(wb.Sheets[name], { header: 1, raw: false, defval: "", blankrows: false });
  }
  return out;
};

async function main() {
  if (!fs.existsSync(EXCEL)) throw new Error("缺少 看板数据.xlsx");
  const stamp = beijingDataStamp();
  if (process.env.SKIP_EXCEL === "1") {
    console.log("[1-2/4] 跳过 Excel 与 seed 更新（已由上次运行完成）");
    return updateShortage(stamp);
  }
  console.log("[1/4] 读取 12-26 源文件与 看板数据.xlsx ...");
  const dayRows = sheetRows(XLSX.readFile(DAY_FILE, { cellDates: false }), "工作表0");
  const deptRows = sheetRows(XLSX.readFile(DEPT_FILE, { cellDates: false }), "工作表0");
  const wb = XLSX.readFile(EXCEL, { cellDates: false });

  /* 每日门店销售额（元） */
  const dailySales = new Map(), storeDaySales = new Map();
  dayRows.slice(3).forEach(r => {
    const date = mdDate(r[4]);
    const store = text(r[7]);
    const amount = num(r[15]);
    if (/^\d{4}-\d{2}-\d{2}$/.test(date)) dailySales.set(date, (dailySales.get(date) || 0) + amount);
    if (date && store) storeDaySales.set(`${date}|${store}`, (storeDaySales.get(`${date}|${store}`) || 0) + amount);
  });
  /* 部门销售额（万元，月度累计） */
  const deptAmount = new Map();
  deptRows.slice(3).forEach(r => {
    const dept = text(r[4]);
    if (dept && dept !== "整体") deptAmount.set(dept, round(num(r[13]) / 10000, 6));
  });

  /* 门店清单：只读，用于门店排序与区域关联 */
  const listRows = sheetRows(wb, "门店清单");
  const storeOrder = new Map(), regionMap = new Map();
  listRows.slice(1).forEach((r, i) => {
    const name = text(r[0]);
    if (!name) return;
    storeOrder.set(name, i);
    regionMap.set(name, text(r[1]));
  });

  /* 每日数据 */
  const dailyRows = sheetRows(wb, "每日数据");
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
  putSheet(wb, "每日数据", dailyRows);

  /* 门店日数据 */
  const storeRows = sheetRows(wb, "门店日数据").slice(1);
  const latestPlan = new Map(), knownRegion = new Map();
  storeRows.forEach(r => {
    const name = text(r[1]), date = text(r[0]);
    if (!name) return;
    const prev = latestPlan.get(name);
    if (!prev || date >= prev.date) latestPlan.set(name, { date, plan: num(r[3]) });
    if (text(r[2])) knownRegion.set(name, text(r[2]));
  });
  let storeUpdated = 0, storeAdded = 0;
  const storeSeen = new Set();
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
  putSheet(wb, "门店日数据", [["日期", "门店", "区域", "计划额(元)", "实际额(元)"], ...storeRows]);

  /* 区域数据：用户维护的权威表，完整保留，绝不按门店日数据自动汇总覆盖 */

  /* 品类日数据 */
  const catRows = sheetRows(wb, "品类日数据");
  let catUpdated = 0;
  catRows.slice(1).forEach(r => {
    const dept = text(r[1]);
    if (!deptAmount.has(dept)) return;
    r[3] = deptAmount.get(dept);
    catUpdated++;
  });
  putSheet(wb, "品类日数据", catRows);

  /* 使用说明 updatedAt */
  const infoRows = sheetRows(wb, "使用说明");
  const stampRow = infoRows.find(r => text(r[0]) === "updatedAt");
  if (stampRow) stampRow[1] = stamp;
  else infoRows.splice(1, 0, ["updatedAt", stamp, "数据更新时间；看板保存时自动写入，也可以手工修改"]);
  putSheet(wb, "使用说明", infoRows);

  const tmp = `${EXCEL}.${process.pid}.tmp.xlsx`;
  XLSX.writeFile(wb, tmp, { bookType: "xlsx", compression: true });
  fs.copyFileSync(tmp, EXCEL);
  fs.unlinkSync(tmp);
  console.log(`看板数据.xlsx 已更新（门店清单与区域数据保持不变）：每日 ${dailyUpdated}更/${dailyAdded}增；门店日 ${storeUpdated}更/${storeAdded}增；品类 ${catUpdated} 行；${stamp}`);

  /* 同步 data/seed.json 与 data/seed.js（直接读取更新后的 Excel，保证与权威工作簿一致） */
  const store = require("../lib/excel-store");
  const seed = store.readData();
  fs.writeFileSync(path.join(ROOT, "data", "seed.json"), JSON.stringify(seed, null, 2) + "\n", "utf8");
  fs.writeFileSync(path.join(ROOT, "data", "seed.js"), `window.SEED_DATA = ${JSON.stringify(seed)};\n`, "utf8");
  console.log(`[2/4] 已同步 data/seed.json|js：区域 ${seed.regions.length} 个 · 门店日 ${seed.stores.length} 行 · 门店清单 ${seed.storeRegions.length} 个`);

  await updateShortage(stamp);
}

async function updateShortage(stamp) {
  const prevShortage = JSON.parse(fs.readFileSync(path.join(ROOT, "data", "shortage.json"), "utf8"));
  const andeBarcodes = prevShortage.andeWarningBarcodes || [];
  console.log(`[3/4] 沿用既有安得预警条码（${prevShortage.andeWarningAsOf || "12-25"}）：${andeBarcodes.length} 个`);

  /* 合成 12-26 缺货数据：复用线上云函数 buildShortage，保证与上传模块合成口径一致 */
  const orderSheets = readCompact(ORDER_FILE, [
    "1、自动订货表-底表", "商品档案表",
    "滞销促销情况-根据促销更新", "基础数据-日均配送量-日更新"
  ]);
  const gyRaw = readCompact(GY_FILE)["工作表0"] || [];
  const gySheets = { "工作表0": gyRaw.slice(2) }; /* 源文件表头在第3行，裁掉前两行使表头位于第1行 */
  const tplWb = XLSX.readFile(SHORTAGE_TPL, { cellDates: false,
    sheets: ["临期商品预警", "滞销商品预警", "促销进度跟进"] });
  const warningSheets = {
    "临期商品预警": sheetRows(tplWb, "临期商品预警"),
    "滞销商品预警": sheetRows(tplWb, "滞销商品预警"),
    "促销进度跟进": sheetRows(tplWb, "促销进度跟进")
  };
  const bundle = {
    warehouse: "tongren",
    hasUploads: true,
    updatedAt: stamp,
    modules: {
      "order-check": { sheets: { ...orderSheets, ...warningSheets } },
      "guiyang-stock": { sheets: gySheets },
      "guiyang-audit": { sheets: readCompact(GY_AUDIT_FILE) },
      "wholesale-orders": { sheets: readCompact(WHOLESALE_FILE) },
      "goods-summary": { sheets: readCompact(GOODS_FILE) }
    }
  };
  const warehouseSrc = fs.readFileSync(path.join(ROOT, "cloud-functions", "api", "_warehouse.js"), "utf8");
  const { createWarehouseData } = await import("data:text/javascript;base64," + Buffer.from(warehouseSrc).toString("base64"));
  const whData = createWarehouseData({ ghGetFile: async () => null, zipFiles: () => Buffer.alloc(0) });
  const sh = whData.buildShortage(bundle, prevShortage);
  if (!sh) throw new Error("buildShortage 未能生成 12-26 缺货数据");

  /* 补充缺货清单的贵阳库存与在途库存 */
  const orderRows = orderSheets["1、自动订货表-底表"] || [];
  const header = (orderRows[1] || []).map(text);
  const iCode = header.findIndex(h => text(h) === "商品编码");
  const iStock = header.findIndex(h => text(h) === "当前库存");
  const iAw = header.findIndex(h => text(h) === "理论大仓库存数量");
  const byCode = new Map();
  orderRows.slice(2).forEach(r => {
    const c = text(r[iCode]).replace(/\.0+$/, "");
    if (c) byCode.set(c, r);
  });
  const gyByCode = new Map();
  gySheets["工作表0"].slice(1).forEach(r => {
    const c = text(r[1]).replace(/\.0+$/, "");
    if (c) gyByCode.set(c, num(r[10]));
  });
  sh.shortageList = (sh.shortageList || []).map(r => {
    const src = byCode.get(r.code);
    return {
      ...r,
      transit: src ? Math.max(0, num(src[iAw]) - num(src[iStock])) : 0,
      gyStock: gyByCode.get(r.code) || 0
    };
  });

  const todayYmd = beijingYmd();
  const todayMd = `${Number(todayYmd.slice(5, 7))}-${Number(todayYmd.slice(8, 10))}`;
  const dayData = {
    date: todayMd,
    importedAt: stamp,
    threshold: 1,
    summary: sh.summary,
    tongren: sh.tongren,
    guiyang: sh.guiyang,
    minDelivery: sh.minDelivery,
    expiry: sh.expiry,
    slow: sh.slow,
    promotion: sh.promotion,
    awShortage: sh.awShortage,
    shortageList: sh.shortageList,
    notes: sh.notes
  };
  const shortage = {
    ...sh,
    date: todayMd,
    currentDate: todayMd,
    importedAt: stamp,
    updatedAt: stamp,
    statDate: todayYmd,
    andeWarningAsOf: prevShortage.andeWarningAsOf || "2026-12-25",
    andeWarningSource: `${prevShortage.andeWarningSource || "12.25预警.xlsx"}（12-26 未提供安得预警文件，沿用）`,
    andeWarningBarcodes: andeBarcodes,
    days: { ...(prevShortage.days || {}), [todayMd]: dayData }
  };
  fs.writeFileSync(path.join(ROOT, "data", "shortage.json"), JSON.stringify(shortage, null, 2) + "\n", "utf8");
  fs.writeFileSync(path.join(ROOT, "data", "shortage.js"), `window.SHORTAGE_DATA = ${JSON.stringify(shortage)};\n`, "utf8");
  const yes = (shortage.expiry?.list || []).filter(x => x.andeWarning === "是").length;
  console.log(`[4/4] 缺货数据已更新：${todayMd} · 主仓缺货 ${sh.summary.tongrenTotal}（A ${sh.summary.tongrenA}） · 贵阳 ${sh.summary.guiyangTotal} · 缺货清单 ${sh.shortageList.length} 行 · 临期 ${shortage.expiry.total} 行（安得预警是 ${yes} / 否 ${shortage.expiry.total - yes}）`);
}

main().catch(e => { console.error(e.stack || e.message); process.exit(1); });
