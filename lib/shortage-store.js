const fs = require("fs");
const path = require("path");
const XLSX = require("xlsx");
const registry = require("./sheet-registry");

const ROOT = path.join(__dirname, "..");
const DATA_DIR = path.join(ROOT, "data");
const EXCEL_FILE = path.join(ROOT, "缺货看板数据.xlsx");
const JSON_FILE = path.join(DATA_DIR, "shortage.json");
const JS_FILE = path.join(DATA_DIR, "shortage.js");
const REASON_FILE = path.join(DATA_DIR, "shortage-reasons.json");
/* 缺货模板导入必需表（其余表按编号目录校验） */
const REQUIRED_SHEETS = ["数据日期", "铜仁缺货率统计", "铜仁缺货明细", "分类映射", "商品档案分类", "贵阳N列分类", "供应商映射", "贵阳当前库存"];

function ensureDirs() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

function stamp() {
  const d = new Date();
  const p = n => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function writeUpload(buf) {
  ensureDirs();
  const tmp = path.join(DATA_DIR, `缺货看板数据.import.${Date.now()}.tmp.xlsx`);
  fs.writeFileSync(tmp, buf);
  fs.copyFileSync(tmp, EXCEL_FILE);
  fs.unlinkSync(tmp);
}

function backup() {
  return fs.existsSync(EXCEL_FILE) ? fs.readFileSync(EXCEL_FILE) : null;
}

function restore(buf) {
  if (buf) fs.writeFileSync(EXCEL_FILE, buf);
}

/* 校验缺货模板：必需表完整、编号与目录一致、无漏号/错位/重复 */
function validateUpload(buf) {
  let wb;
  try { wb = XLSX.read(buf, { type: "buffer", cellDates: false }); }
  catch (e) { throw new Error(`无法解析缺货模板：${e.message}`); }
  const missing = registry.missingSheets(wb, registry.SHORTAGE_SHEETS, REQUIRED_SHEETS);
  if (missing.length) {
    const cat = new Map(registry.SHORTAGE_SHEETS.map(s => [s.name, s]));
    throw new Error(`缺货模板缺少必需表格：${missing.map(n => {
      const s = cat.get(n);
      return s ? registry.numberedName(s.no, s.name) : n;
    }).join("、")}。请下载最新编号模板后填写。`);
  }
  /* 带编号模板：校验编号连续性、与目录一一对应，避免错位或漏号 */
  const names = registry.sheetNamesOf(wb);
  const numbered = names.filter(n => registry.sheetNumber(n) !== null);
  if (numbered.length) {
    const catByName = new Map(registry.SHORTAGE_SHEETS.map(s => [s.name, s]));
    const seen = new Map();
    for (const actual of numbered) {
      const no = registry.sheetNumber(actual);
      const canonical = registry.canonicalName(actual);
      const entry = catByName.get(canonical);
      if (!entry) throw new Error(`缺货模板存在未登记编号表：${actual}`);
      if (entry.no !== no) throw new Error(`缺货模板表格编号错位：${actual} 应为 ${registry.numberedName(entry.no, canonical)}`);
      if (seen.has(no)) throw new Error(`缺货模板表格编号重复：${no}（${seen.get(no)} / ${canonical}）`);
      seen.set(no, canonical);
    }
    for (let no = 1; no <= numbered.length; no++) {
      if (!seen.has(no)) throw new Error(`缺货模板缺少编号 ${String(no).padStart(2, "0")} 的表格，已拒绝导入以免错位。`);
    }
  }
  return wb;
}

function saveData(data) {
  ensureDirs();
  data.updatedAt = stamp();
  fs.writeFileSync(JSON_FILE, JSON.stringify(data, null, 2), "utf8");
  fs.writeFileSync(JS_FILE, `window.SHORTAGE_DATA = ${JSON.stringify(data)};\n`, "utf8");
  return data;
}

function readData() {
  if (!fs.existsSync(JSON_FILE)) return null;
  return JSON.parse(fs.readFileSync(JSON_FILE, "utf8"));
}

function readReasons() {
  if (!fs.existsSync(REASON_FILE)) return {};
  try { return JSON.parse(fs.readFileSync(REASON_FILE, "utf8")) || {}; } catch { return {}; }
}

function saveReason(date, code, reason) {
  ensureDirs();
  const all = readReasons();
  all[`${date}|${code}`] = String(reason || "").trim();
  fs.writeFileSync(REASON_FILE, JSON.stringify(all, null, 2) + "\n", "utf8");
  return all;
}

module.exports = { ROOT, DATA_DIR, EXCEL_FILE, JSON_FILE, JS_FILE, REASON_FILE, REQUIRED_SHEETS, ensureDirs, stamp, writeUpload, backup, restore, validateUpload, saveData, readData, readReasons, saveReason };
