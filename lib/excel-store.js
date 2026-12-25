const XLSX = require("xlsx");
const fs = require("node:fs");
const path = require("node:path");
const registry = require("./sheet-registry");
const xlsxPatch = require("./xlsx-patch");

const EXCEL_FILE = path.join(__dirname, "..", "看板数据.xlsx");
const SEED_FILE = path.join(__dirname, "..", "data", "seed.json");
const SEED_JS_FILE = path.join(__dirname, "..", "data", "seed.js");
const STORE_LIST_SHEET = "门店清单";
const ANALYSIS_SHEETS = ["大仓库存", "销售明细", "配送明细", "门店库存"];
/* 导入模板必须包含的核心表（编号见 lib/sheet-registry.js） */
const CORE_SHEETS = ["使用说明", "每日数据", "区域数据", "门店日数据", "门店清单", "品类日数据"];

function syncSeedJs(data) {
  fs.writeFileSync(SEED_JS_FILE, `window.SEED_DATA = ${JSON.stringify(data)};\n`, "utf8");
}

function syncSeed(data) {
  fs.writeFileSync(SEED_FILE, JSON.stringify(data, null, 2) + "\n", "utf8");
  syncSeedJs(data);
}

function fromSeed() {
  return JSON.parse(fs.readFileSync(SEED_FILE, "utf8"));
}

function cleanNumber(v) {
  const n = Number(String(v).trim());
  return Number.isFinite(n) ? Math.round(n * 10) / 10 : null;
}

function asOfDate() {
  const d = new Date(Date.now() - 864e5);
  const p = n => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function headerIndex(header, keyword) {
  return header.findIndex(h => String(h || "").includes(keyword));
}

function buildWorkbook(data) {
  const wb = XLSX.utils.book_new();
  const cutoff = asOfDate();

  const dailyRows = [["日期", "计划额(万)", "实际额(万)"]];
  Object.keys(data.daily || {}).sort().forEach(d => {
    dailyRows.push([d, data.daily[d][0], data.daily[d][1]]);
  });
  const wsDaily = XLSX.utils.aoa_to_sheet(dailyRows);
  wsDaily["!cols"] = [{ wch: 16 }, { wch: 14 }, { wch: 14 }];
  wsDaily["!autofilter"] = { ref: `A1:C${dailyRows.length}` };
  XLSX.utils.book_append_sheet(wb, wsDaily, "每日数据");

  const regionRows = [["区域", "计划额(万)", "实际额(万)"]];
  (data.regions || []).forEach(r => regionRows.push([r.name, r.plan, r.act]));
  const wsRegion = XLSX.utils.aoa_to_sheet(regionRows);
  wsRegion["!cols"] = [{ wch: 18 }, { wch: 14 }, { wch: 14 }];
  wsRegion["!autofilter"] = { ref: `A1:C${regionRows.length}` };
  XLSX.utils.book_append_sheet(wb, wsRegion, "区域数据");

  let storeRegions = Array.isArray(data.storeRegions) && data.storeRegions.length
    ? data.storeRegions.slice()
    : (() => {
        const seen = new Set();
        return (data.stores || [])
          .filter(s => s && s.name && !seen.has(s.name) && seen.add(s.name))
          .map(s => ({ name: s.name, region: s.region || "" }));
      })();
  const orderMap = new Map(storeRegions.map((r, i) => [r.name, i]));
  const regionMap = new Map(storeRegions.map(r => [r.name, r.region || ""]));

  const storeRows = [["日期", "门店", "区域", "计划额(元)", "实际额(元)"]];
  (data.stores || [])
    .filter(s => s && s.date && s.date <= cutoff && s.name)
    .slice()
    .sort((a, b) =>
      a.date.localeCompare(b.date) ||
      (orderMap.has(a.name) ? orderMap.get(a.name) : Number.MAX_SAFE_INTEGER) -
        (orderMap.has(b.name) ? orderMap.get(b.name) : Number.MAX_SAFE_INTEGER) ||
      a.name.localeCompare(b.name)
    )
    .forEach(s => storeRows.push([s.date, s.name, s.region || regionMap.get(s.name) || "", s.plan, s.act]));
  const wsStore = XLSX.utils.aoa_to_sheet(storeRows);
  wsStore["!cols"] = [{ wch: 16 }, { wch: 28 }, { wch: 16 }, { wch: 14 }, { wch: 14 }];
  wsStore["!autofilter"] = { ref: `A1:E${storeRows.length}` };
  XLSX.utils.book_append_sheet(wb, wsStore, "门店日数据");

  const listRows = [["门店", "区域", "序号"]];
  storeRegions.forEach((r, i) => listRows.push([r.name, r.region || "", i + 1]));
  const wsList = XLSX.utils.aoa_to_sheet(listRows);
  wsList["!cols"] = [{ wch: 28 }, { wch: 16 }, { wch: 8 }];
  wsList["!autofilter"] = { ref: `A1:C${listRows.length}` };
  XLSX.utils.book_append_sheet(wb, wsList, STORE_LIST_SHEET);

  const categoryRows = [["日期", "品类", "计划额(万)", "实际额(万)"]];
  (data.categories || []).slice()
    .sort((a, b) => a.date.localeCompare(b.date) || b.plan - a.plan)
    .forEach(c => categoryRows.push([c.date, c.name, c.plan, c.act]));
  const wsCategory = XLSX.utils.aoa_to_sheet(categoryRows);
  wsCategory["!cols"] = [{ wch: 16 }, { wch: 18 }, { wch: 14 }, { wch: 14 }];
  wsCategory["!autofilter"] = { ref: `A1:D${categoryRows.length}` };
  XLSX.utils.book_append_sheet(wb, wsCategory, "品类日数据");

  const infoRows = [
    ["字段", "值", "说明"],
    ["updatedAt", data.updatedAt || "", "数据更新时间；看板保存时自动写入，也可以手工修改"],
    ["数据源", "看板数据.xlsx", "本工作簿是看板唯一数据源，修改后刷新页面即可生效"],
    ["数据截止", "前一日 24:00", "所有数据均标注为截止到前一日 24 点的数据"],
    ["达成口径", "门店与品类均为累计达成", "达成率按累计实际 ÷ 累计计划计算"],
    ["每日数据", "日期 / 计划额(万) / 实际额(万)", "日期格式 YYYY-MM-DD，金额单位万元；未列出的日期按日均计划补齐、实际记 0"],
    ["区域数据", "区域 / 计划额(万) / 实际额(万)", "区域进度达成、区域排名及底部区域汇总均直接取用本表数据"],
    ["门店日数据", "日期 / 门店 / 区域 / 计划额(元) / 实际额(元)", "未到日期不显示；同一日期内门店顺序与门店清单一致"],
    ["门店清单", "门店 / 区域 / 序号", "维护门店与区域的关联关系；区域名称需与区域数据中的名称完全一致"],
    ["品类日数据", "日期 / 品类 / 计划额(万) / 实际额(万)", "用于品类累计计划及达成；同一日期同一品类只保留一行"],
    ["注意", "修改后保存并关闭 Excel", "若 Excel 正在打开，看板内编辑可能无法写回，请先关闭工作簿"]
  ];
  const wsInfo = XLSX.utils.aoa_to_sheet(infoRows);
  wsInfo["!cols"] = [{ wch: 16 }, { wch: 42 }, { wch: 64 }];
  XLSX.utils.book_append_sheet(wb, wsInfo, "使用说明");

  return wb;
}

function writeData(data) {
  const wb = buildWorkbook(data);
  if (fs.existsSync(EXCEL_FILE)) {
    try {
      const old = XLSX.readFile(EXCEL_FILE, { cellDates: false, sheets: ANALYSIS_SHEETS });
      ANALYSIS_SHEETS.forEach(name => { if (old.Sheets[name]) XLSX.utils.book_append_sheet(wb, old.Sheets[name], name); });
    } catch {}
  }
  const tmp = `${EXCEL_FILE}.${process.pid}.tmp.xlsx`;
  XLSX.writeFile(wb, tmp, { bookType: "xlsx" });
  fs.copyFileSync(tmp, EXCEL_FILE);
  fs.unlinkSync(tmp);
  syncSeed(data);
}

function ensureExcel() {
  if (!fs.existsSync(EXCEL_FILE)) writeData(fromSeed());
}

function sheetRows(wb, sheetName) {
  const ws = wb.Sheets[sheetName];
  if (!ws) return [];
  return XLSX.utils.sheet_to_json(ws, { header: 1, raw: false, defval: "" });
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

/* 读取缓存：看板数据.xlsx 解析较慢（~1s），按 mtime 缓存，Excel 未变时直接复用，
   任何写入（writeData 或导入时直接 copyFileSync 覆盖）都会改变 mtime 从而自动失效 */
let _readCache = null;
function readData() {
  ensureExcel();
  let mtimeMs = 0;
  try { mtimeMs = fs.statSync(EXCEL_FILE).mtimeMs; } catch (_) {}
  if (_readCache && _readCache.mtimeMs === mtimeMs) return _readCache.data;
  const wb = XLSX.readFile(EXCEL_FILE, {
    cellDates: false,
    sheets: ["每日数据", "区域数据", "门店清单", "门店日数据", "品类日数据", "使用说明"]
  });

  const daily = {};
  sheetRows(wb, "每日数据").slice(1).forEach(row => {
    const d = String(row[0] || "").trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return;
    const p = cleanNumber(row[1]);
    const a = cleanNumber(row[2]);
    if (p !== null && a !== null) daily[d] = [p, a];
  });

  const regions = [];
  sheetRows(wb, "区域数据").slice(1).forEach(row => {
    const name = String(row[0] || "").trim();
    const p = cleanNumber(row[1]);
    const a = cleanNumber(row[2]);
    if (name && p !== null && a !== null) regions.push({ name, plan: p, act: a });
  });

  let storeRegions = sheetRows(wb, STORE_LIST_SHEET).slice(1)
    .map(r => ({ name: String(r[0] || "").trim(), region: String(r[1] || "").trim() }))
    .filter(x => x.name);

  const stores = readDetail(wb, "门店日数据");
  const categories = readDetail(wb, "品类日数据");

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

  let updatedAt = fromSeed().updatedAt;
  const infoRows = sheetRows(wb, "使用说明");
  const hit = infoRows.find(r => String(r[0]).trim() === "updatedAt");
  if (hit && hit[1]) updatedAt = String(hit[1]).trim();

  const result = { updatedAt, regions, daily, stores, categories, storeRegions };
  _readCache = { mtimeMs, data: result };
  return result;
}

/* 生成「导入数据模板」轻量工作簿：带两位编号、预填当前核心数据，
   仅含核心 6 表；导入时热替换同名表，其余分析大表原样保留。 */
function buildTemplate(data) {
  const wb = XLSX.utils.book_new();
  const info = [
    ...registry.sheetIndexRows(registry.MAIN_SHEETS),
    [],
    ["更新说明", "本表为「导入数据模板」专用轻量模板，Sheet 已按两位编号管理；填写后从看板右上角「导入数据模板」上传，系统先校验编号再仅更新核心 6 表，保留大仓库存/销售明细/配送明细/门店库存等分析大表。"],
    ["updatedAt", data.updatedAt || "", "数据更新时间；导入后自动写入"],
    ["门店清单", "门店与区域关联由用户维护，导入时不允许清空，若为空将拒绝本次导入"]
  ];
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(info), registry.numberedName(1, "使用说明"));

  const dailyRows = [["日期", "计划额(万)", "实际额(万)"]];
  Object.keys(data.daily || {}).sort().forEach(d => dailyRows.push([d, data.daily[d][0], data.daily[d][1]]));
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(dailyRows), registry.numberedName(2, "每日数据"));

  const regionRows = [["区域", "计划额(万)", "实际额(万)"]];
  (data.regions || []).forEach(r => regionRows.push([r.name, r.plan, r.act]));
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(regionRows), registry.numberedName(3, "区域数据"));

  const storeRows = [["日期", "门店", "区域", "计划额(元)", "实际额(元)"]];
  (data.stores || []).slice().sort((a, b) => a.date.localeCompare(b.date) || a.name.localeCompare(b.name))
    .forEach(s => storeRows.push([s.date, s.name, s.region || "", s.plan, s.act]));
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(storeRows), registry.numberedName(4, "门店日数据"));

  const listRows = [["门店", "区域", "序号"]];
  (data.storeRegions || []).forEach((r, i) => listRows.push([r.name, r.region || "", i + 1]));
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(listRows), registry.numberedName(5, STORE_LIST_SHEET));

  const categoryRows = [["日期", "品类", "计划额(万)", "实际额(万)"]];
  (data.categories || []).forEach(c => categoryRows.push([c.date, c.name, c.plan, c.act]));
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(categoryRows), registry.numberedName(6, "品类日数据"));

  return XLSX.write(wb, { bookType: "xlsx", type: "buffer", compression: true });
}

function numberedLabel(name) {
  const s = registry.MAIN_SHEETS.find(x => x.name === name);
  return s ? registry.numberedName(s.no, s.name) : name;
}

/* 校验上传的模板：编号目录、必需表完整、门店清单非空、每日数据含有效日期行 */
function validateImport(buf) {
  let wb;
  try { wb = XLSX.read(buf, { type: "buffer", cellDates: false }); }
  catch (e) { throw new Error(`无法解析 Excel 模板：${e.message}`); }
  const missing = registry.missingSheets(wb, registry.MAIN_SHEETS, CORE_SHEETS);
  if (missing.length) {
    throw new Error(`导入模板缺少必需表格：${missing.map(numberedLabel).join("、")}。请先下载最新编号模板后填写。`);
  }
  const listRows = XLSX.utils.sheet_to_json(registry.findSheet(wb, STORE_LIST_SHEET), { header: 1, raw: false, defval: "", blankrows: false });
  if (listRows.length < 2) {
    throw new Error(`${numberedLabel(STORE_LIST_SHEET)} 为空；为避免清空门店与区域关联关系，已拒绝本次导入。`);
  }
  const dailyRows = XLSX.utils.sheet_to_json(registry.findSheet(wb, "每日数据"), { header: 1, raw: false, defval: "", blankrows: false });
  if (dailyRows.length < 2 || !dailyRows.slice(1).some(r => /^\d{4}-\d{2}-\d{2}$/.test(String(r[0] || "").trim()))) {
    throw new Error(`${numberedLabel("每日数据")} 缺少有效日期行（YYYY-MM-DD），已拒绝本次导入。`);
  }
  return wb;
}

/* 导入模板：校验通过后热替换核心 6 表，分析大表原封不动，并同步 data/seed.* */
function importUpload(buf) {
  ensureExcel();
  const wb = validateImport(buf);
  const patchWb = XLSX.utils.book_new();
  for (const name of CORE_SHEETS) {
    const rows = XLSX.utils.sheet_to_json(registry.findSheet(wb, name), { header: 1, raw: true, defval: "", blankrows: false });
    XLSX.utils.book_append_sheet(patchWb, XLSX.utils.aoa_to_sheet(rows), name);
  }
  const original = fs.readFileSync(EXCEL_FILE);
  const patched = xlsxPatch.patchWorkbook(EXCEL_FILE, patchWb, CORE_SHEETS);
  const tmp = `${EXCEL_FILE}.${process.pid}.tmp.xlsx`;
  fs.writeFileSync(tmp, patched);
  try {
    fs.copyFileSync(tmp, EXCEL_FILE);
    const data = readData();
    syncSeed(data);
    return { updatedAt: data.updatedAt, sheets: CORE_SHEETS };
  } catch (e) {
    fs.writeFileSync(EXCEL_FILE, original);
    throw e;
  } finally {
    if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
  }
}

module.exports = { EXCEL_FILE, CORE_SHEETS, fromSeed, readData, writeData, ensureExcel, syncSeedJs, syncSeed, buildTemplate, validateImport, importUpload };
