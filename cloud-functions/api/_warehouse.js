/* 按仓库读取 13 个上传模块并合成看板数据。
   数据源：GitHub 仓库 data/store/<warehouse>/<module>/<ts>.json（不可变快照，可安全缓存）。
   每个接口只加载所需模块；模块缺失时返回 null，由调用方回退到内置基础数据。
   列定位优先按表头文字匹配，未知列才回退到源文件固定列位，避免列顺序微调导致错位。 */

const MODULE_OF = {
  dashboard: ["store-business-daily", "dept-summary", "supervisor-areas"],
  "store-analysis": ["abc-analysis", "region-stock", "store-goods", "supervisor-areas", "store-business-daily"],
  shortage: ["order-check", "guiyang-stock", "guiyang-audit", "wholesale-orders", "goods-summary", "ande-warning"],
  "inventory-analysis": ["order-check", "goods-summary"],
  "supplier-stock": ["order-check"],
  /* 当月新品 / 淘汰商品清单：同样取自核验表（《新品明细表》《淘汰明细表》），复用 order-check 快照不重复上传 */
  "product-lifecycle": ["order-check"]
};

const text = v => (v === undefined || v === null ? "" : String(v).trim());
const num = v => {
  const s = String(v === undefined || v === null ? "" : v).replace(/[,%\s]/g, "");
  if (!s || s === "-" || s === "—") return 0;
  const n = Number(s);
  return Number.isFinite(n) ? n : 0;
};
const r1 = n => Math.round((Number(n) || 0) * 10) / 10;
const r2 = n => Math.round((Number(n) || 0) * 100) / 100;
const ceil = n => (Number.isFinite(n) ? Math.ceil(n) : 0);
const pct = (a, b) => (b > 0 ? r1(a / b * 100) : 0);
const normCode = v => text(v).replace(/\.0+$/, "").replace(/\s+/g, "");
const median = values => {
  if (!values.length) return 0;
  const a = values.slice().sort((x, y) => x - y), m = Math.floor(a.length / 2);
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
};
function stamp() {
  const d = new Date(Date.now() + 8 * 3600 * 1000), p = n => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
}
/* 北京时间当日 YYYYMMDD，与上传版本号 ts 前缀一致 */
function todayYmd() {
  return new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10).replace(/-/g, "");
}
/* 从上传文件名中解析数据日期：支持 20261226 / 2026-12-26 / 1226 / 12.26 等常见写法。
   用于让各看板显示的时间戳与其实际使用的基础文件保持一致。 */
function dateFromFilename(filename, fallbackTs) {
  const s = String(filename || "");
  let m = s.match(/(20\d{2})[-_.\/]?(\d{1,2})[-_.\/]?(\d{1,2})/);
  if (m) return `${m[1]}-${String(m[2]).padStart(2, "0")}-${String(m[3]).padStart(2, "0")}`;
  /* 形如 1226 / 12.26 / 12-26 的短日期：月份需在 1-12、日期在 1-31 */
  const re = /(?<!\d)(\d{1,2})[-_.\/](\d{1,2})(?!\d)/g;
  let last = null;
  for (const mm of s.matchAll(re)) {
    const mo = Number(mm[1]), da = Number(mm[2]);
    if (mo >= 1 && mo <= 12 && da >= 1 && da <= 31) last = { mo, da };
  }
  if (!last) {
    const re2 = /(?<!\d)(\d{2})(\d{2})(?!\d)/g;
    for (const mm of s.matchAll(re2)) {
      const mo = Number(mm[1]), da = Number(mm[2]);
      if (mo >= 1 && mo <= 12 && da >= 1 && da <= 31) last = { mo, da };
    }
  }
  if (last) {
    const year = String(fallbackTs || "").slice(0, 4);
    const y = /^\d{4}$/.test(year) ? year : new Date(Date.now() + 8 * 3600 * 1000).getUTCFullYear();
    return `${y}-${String(last.mo).padStart(2, "0")}-${String(last.da).padStart(2, "0")}`;
  }
  return "";
}
/* 由版本号（YYYYMMDD_HHMMSS）取数据日期 */
function dateFromTs(ts) {
  const s = String(ts || "");
  return /^\d{8}/.test(s) ? `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}` : "";
}
function toYmd(v) {
  if (v === undefined || v === null || v === "") return "";
  if (typeof v === "number" && Number.isFinite(v)) {
    if (v > 20000000) {
      const s = String(Math.round(v));
      return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;
    }
    return new Date(Date.UTC(1899, 11, 30) + Math.round(v) * 86400000).toISOString().slice(0, 10);
  }
  const s = String(v).trim();
  let m = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/);
  if (m) return `${m[1]}-${m[2].padStart(2, "0")}-${m[3].padStart(2, "0")}`;
  m = s.match(/^(\d{4})(\d{2})(\d{2})$/);
  return m ? `${m[1]}-${m[2]}-${m[3]}` : "";
}
function dayDiff(a, b) {
  if (!a || !b) return null;
  const [ay, am, ad] = a.split("-").map(Number), [by, bm, bd] = b.split("-").map(Number);
  if (![ay, am, ad, by, bm, bd].every(Number.isFinite)) return null;
  return Math.round((Date.UTC(by, bm - 1, bd) - Date.UTC(ay, am - 1, ad)) / 86400000);
}
function normalizeCategory(v) {
  const s = text(v).split("|").pop().trim();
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
/* 未分类商品辅助判定：按核验表《1、自动订货表-底表》Z列“是否新品”细分
   未分类 + 老品 → 未动销品；未分类 + 新品 → 新品；无匹配仍为未分类 */
function refineCategory(category, yStatus) {
  const c = text(category);
  if (c && c !== "未分类") return c;
  const y = text(yStatus);
  if (y === "老品") return "未动销品";
  if (y === "新品") return "新品";
  return "未分类";
}
/* ABC / 商品状态判定（按 1230 核验表《1、自动订货表-底表》实测口径）：
   X列“贵铜配ABC”实际取值为两位组合码：AA/AB/AC/BA/BB/BC/CA/CB/CC/XX。
   - 首字母 A/B/C → 归入对应 ABC 等级（AA→A、CB→C…）；
   - 取值为 XX（无配送/库存 ABC 分级）时看 Z列“是否新品”：老品→滞销品、新品→新品；
   - 其余（空、- 等异常值）→ 未标（不再笼统算作滞销品）。 */
function classifyAbc(xVal, zStatus) {
  const x = text(xVal).trim().toUpperCase();
  const head = x.charAt(0);
  if (head === "A" || head === "B" || head === "C") return head;
  if (x === "XX" || x === "X") {
    const z = text(zStatus);
    if (z === "老品") return "滞销品";
    if (z === "新品") return "新品";
  }
  return "未标";
}
function buildYStatusMap(sh) {
  const map = { byCode: new Map(), byBar: new Map() };
  if (!sh) return map;
  const cCode = col(sh.header, "商品编码", 1), cBar = col(sh.header, "商品条码", 2);
  const cY = col(sh.header, ["是否新品", "商品动销情况"], 25);
  if (cY < 0) return map;
  for (const r of sh.data) {
    const y = text(r[cY]);
    if (!y) continue;
    const code = normCode(r[cCode]), bar = normCode(r[cBar]);
    if (code && !map.byCode.has(code)) map.byCode.set(code, y);
    if (bar && !map.byBar.has(bar)) map.byBar.set(bar, y);
  }
  return map;
}
const yStatusOf = (yMap, code, barcode) => yMap.byCode.get(normCode(code)) || yMap.byBar.get(normCode(barcode)) || "";
function col(header, labels, fallback = -1) {
  const list = (Array.isArray(labels) ? labels : [labels]).map(text).filter(Boolean);
  for (const label of list) {
    const exact = header.findIndex(h => text(h) === label);
    if (exact >= 0) return exact;
  }
  for (const label of list) {
    const like = header.findIndex(h => text(h).includes(label));
    if (like >= 0) return like;
  }
  return fallback;
}
function findSheet(snap, candidates) {
  if (!snap || !snap.sheets || typeof snap.sheets !== "object") return null;
  const names = Object.keys(snap.sheets);
  for (const cand of candidates) {
    if (typeof cand === "string") {
      const hit = names.find(n => n === cand) || names.find(n => n.includes(cand));
      if (hit) return snap.sheets[hit];
    } else {
      const hit = names.find(n => cand.test(n));
      if (hit) return snap.sheets[hit];
    }
  }
  return null;
}
function sheetWithHeader(snap, headerRow, candidates) {
  const rows = findSheet(snap, candidates);
  if (!Array.isArray(rows) || rows.length <= headerRow) return null;
  const header = (rows[headerRow] || []).map(text);
  return { header, rows, data: rows.slice(headerRow + 1) };
}
/* 安得预警：取上传文件（12.25预警.xlsx 同格式）F列“货品69码”条码集合，用于判定临期商品是否预警 */
function andeWarningBarcodes(snap) {
  let rows = findSheet(snap, [/PC库存/, /安得/, /工作表/]);
  if (!Array.isArray(rows)) {
    const first = snap && snap.sheets && Object.values(snap.sheets)[0];
    if (Array.isArray(first)) rows = first;
  }
  if (!Array.isArray(rows) || !rows.length) return null;
  const header = (rows[0] || []).map(text);
  const f = col(header, ["货品69码", "商品条码", "条码"], 5);
  const set = new Set();
  for (let i = 1; i < rows.length; i++) {
    const bc = normCode(rows[i] && rows[i][f]);
    if (bc) set.add(bc);
  }
  return set;
}
/* 促销进度跟进：清单固定取核验表《滞销促销情况-根据促销更新》全部商品（表内商品均需促销处理）。
   原判定规则不变：N列“促销库存控制上限”；按条码匹配《基础数据-日均配送量-日更新》AK列“基本数量”×1/3
   （90天折月均）为已配送出库数量；剩余=上限−已配送，进展=已配送/上限。 */
function buildPromotionFromSource(snap) {
  const rows = findSheet(snap, [/滞销促销情况-根据促销更新/, /滞销促销情况/]);
  if (!Array.isArray(rows) || !rows.length) return null;
  const hIdx = rows.findIndex(r => r && (text(r[0]) === "行号" || (text(r[2]) === "商品代码" && text(r[4]) === "商品名称")));
  if (hIdx < 0) return null;
  const h = (rows[hIdx] || []).map(text);
  const C = { stop: col(h, "是否中止", 1), code: col(h, "商品代码", 2), barcode: col(h, "商品条码", 3),
    name: col(h, "商品名称", 4), spec: col(h, "商品规格", 5), unit: col(h, "单位", 6),
    limit: col(h, ["促销库存控制上限", "备注"], 13) };
  const del = sheetWithHeader(snap, 0, ["基础数据-日均配送量-日更新", /日均配送量/]);
  const deliveryByBar = new Map();
  if (del) {
    const dB = col(del.header, "商品条码", 8), dQ = col(del.header, "基本数量", 36);
    for (const r of del.data) {
      const b = normCode(r[dB]);
      if (b) deliveryByBar.set(b, (deliveryByBar.get(b) || 0) + num(r[dQ]) / 3);
    }
  }
  const list = [];
  for (let i = hIdx + 1; i < rows.length; i++) {
    const r = rows[i]; if (!r) continue;
    const code = normCode(r[C.code]), barcode = text(r[C.barcode]), name = text(r[C.name]);
    if (!code && !barcode && !name) continue;
    const limit = r2(num(r[C.limit]));
    const bc = normCode(barcode);
    const hasRecord = deliveryByBar.has(bc);
    const delivered = hasRecord ? Math.round(deliveryByBar.get(bc) * 10000) / 10000 : null;
    const remaining = hasRecord ? Math.round((limit - delivered) * 10000) / 10000 : null;
    const progress = hasRecord ? (limit ? r1(delivered / limit * 100) : 0) : null;
    const stopFlag = text(r[C.stop]);
    list.push({ seq: i - hIdx, code, barcode, name: name || code, spec: text(r[C.spec]), unit: text(r[C.unit]),
      stopped: stopFlag === "是" || stopFlag === "中止", limit, delivered, remaining, progress, hasRecord });
  }
  return list.length ? list : null;
}
function isStoreName(name) {
  const s = text(name);
  return !!s && !s.includes("配送中心") && !["门店名称", "调往门店名称", "配送门店名称"].includes(s);
}
function storeParts(name) {
  const s = text(name), m = s.match(/^(\d+)-(.*)$/);
  return { code: m ? m[1] : "", name: m ? m[2] : s };
}
function storeKey(name, code) {
  const p = storeParts(name), c = text(code) || p.code;
  return c ? "C:" + c : "N:" + p.name;
}

/* ---------- 极简 XLSX 写出（用于按仓库导出备货表/预警表） ---------- */
function xmlEsc(s) {
  return String(s === undefined || s === null ? "" : s).replace(/[&<>"']/g, c => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;"
  }[c]));
}
function colName(i) {
  let s = "";
  for (let n = i + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + (n - 1) % 26) + s;
  return s;
}
function makeXlsx(rows, zipFiles) {
  const body = (rows || []).map((r, ri) =>
    `<row r="${ri + 1}">${(r || []).map((v, ci) => {
      const ref = `${colName(ci)}${ri + 1}`;
      if (typeof v === "number" && Number.isFinite(v)) return `<c r="${ref}"><v>${v}</v></c>`;
      return `<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${xmlEsc(v)}</t></is></c>`;
    }).join("")}</row>`).join("");
  const files = [
    { name: "[Content_Types].xml", data: Buffer.from('<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>') },
    { name: "_rels/.rels", data: Buffer.from('<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>') },
    { name: "xl/workbook.xml", data: Buffer.from('<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="数据" sheetId="1" r:id="rId1"/></sheets></workbook>') },
    { name: "xl/_rels/workbook.xml.rels", data: Buffer.from('<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>') },
    { name: "xl/worksheets/sheet1.xml", data: Buffer.from(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${body}</sheetData></worksheet>`) }
  ];
  return zipFiles(files);
}

export function createWarehouseData({ ghGetFile, zipFiles, storePrefix = "data/store", snapshotTtlMs = 15000 }) {
  const snapshotCache = new Map();

  async function loadBundle(wh, keys, manifestOverride) {
    const result = { warehouse: wh, manifest: null, modules: {}, updatedAt: "", hasUploads: false, error: "", today: todayYmd(), selection: {}, sources: {} };
    try {
      const manifest = manifestOverride || await ghGetFile(`${storePrefix}/${wh}/manifest.json`);
      if (manifest && manifest.modules) result.manifest = manifest;
    } catch (e) {
      result.error = e.message || "无法读取仓库目录";
      return result;
    }
    const list = keys || Object.keys(MODULE_OF).flatMap(k => MODULE_OF[k]);
    const today = result.today;
    /* 单个模块快照损坏或读取失败时，自动沿历史版本回溯，避免整块看板退回内置数据。
       按顺序逐个读取：多个几十 MB 快照同时解压/解析会叠加内存峰值触发云函数 OOM（线上偶发 502）。 */
    for (const key of [...new Set(list)]) {
      const state = result.manifest?.modules?.[key];
      const versions = [];
      if (state?.current?.ts) versions.push(state.current.ts);
      for (const h of (Array.isArray(state?.history) ? state.history : []).slice().reverse()) {
        if (h && h.ts && !versions.includes(h.ts)) versions.push(h.ts);
      }
      /* 源数据读取规则：当日有上传更新时优先读取当日最新版本（当日多版本取最新可读版本）；
         无当日更新或当日快照损坏时沿用历史旧版本，绝不退回内置快照。 */
      const todayVersions = versions.filter(ts => String(ts).slice(0, 8) === today);
      const candidates = [...new Set([...todayVersions, ...versions])];
      result.selection[key] = { today: todayVersions.length > 0, todayTs: todayVersions[0] || "", ts: candidates[0] || "", versions: candidates.length };
      let loaded = false;
      for (const ts of candidates) {
        const ck = `${wh}|${key}|${ts}`;
        let snap = snapshotCache.get(ck);
        if (!snap) {
          try {
            snap = await ghGetFile(`${storePrefix}/${wh}/${key}/${ts}.json`);
            /* 大快照常达数十 MB，内存缓存过大会触发云函数 OOM；仅短期缓存极少对象 */
            if (snap && snapshotCache.size < 2) {
              snapshotCache.set(ck, snap);
              setTimeout(() => snapshotCache.delete(ck), snapshotTtlMs).unref?.();
            }
          } catch (e) {
            if (!result.warnings) result.warnings = [];
            result.warnings.push(`${key}@${ts}: ${e.message || "快照读取失败"}`);
            continue;
          }
        }
        if (snap && snap.sheets) {
          result.modules[key] = snap;
          if (ts !== state?.current?.ts) {
            if (!result.fallbacks) result.fallbacks = {};
            result.fallbacks[key] = ts;
          }
          loaded = true;
          /* 记录该模块实际使用的文件与时间戳：看板显示的时间必须与其基础文件一致 */
          const meta = (state?.current?.ts === ts ? state.current : (state?.history || []).find(h => h && h.ts === ts)) || null;
          const filename = snap.filename || (meta && meta.filename) || "";
          result.sources[key] = {
            ts,
            filename,
            uploadedAt: (meta && meta.uploadedAt) || "",
            rowCount: (meta && meta.rowCount) || snap.rowCount || 0,
            sheetNames: (meta && meta.sheetNames) || snap.sheetNames || [],
            dataDate: dateFromFilename(filename, ts) || dateFromTs(ts),
            fallback: ts !== state?.current?.ts
          };
          break;
        }
      }
      if (!loaded && versions.length) {
        if (!result.warnings) result.warnings = [];
        result.warnings.push(`${key}: 历史快照均不可用`);
      }
    }
    result.hasUploads = Object.keys(result.modules).length > 0;
    /* 全局更新时间取「所选基础文件中最新的上传时间」，而非 manifest 的写入时间，
       否则任一模块上传都会让所有板块显示同一时间戳，与实际所用文件不符 */
    const stamps = Object.values(result.sources).map(s => s.uploadedAt || "").filter(Boolean).sort();
    result.updatedAt = stamps.length ? stamps[stamps.length - 1] : (result.manifest?.updatedAt || "");
    return result;
  }

  function info(bundle, kind) {
    const sources = bundle.sources || {};
    const used = Object.entries(sources).map(([key, s]) => ({ key, ...s }));
    /* 板块级数据日期：取所用基础文件里最新的一个 */
    const dates = used.map(s => s.dataDate || "").filter(Boolean).sort();
    return {
      warehouse: bundle.warehouse,
      source: bundle.hasUploads ? "uploaded" : "builtin",
      updatedAt: bundle.updatedAt,
      modules: Object.keys(bundle.modules),
      error: bundle.error || "",
      warning: (bundle.warnings || []).join("；"),
      fallbacks: bundle.fallbacks || {},
      today: bundle.today || "",
      selection: bundle.selection || {},
      sources: used,
      dataDate: dates.length ? dates[dates.length - 1] : "",
      /* 各板块实际使用的基础文件清单，前端据此显示与文件同步的时间戳 */
      sourceFiles: used.map(s => `${s.key}:${s.filename || s.ts}${s.dataDate ? `(${s.dataDate})` : ""}`)
    };
  }

  /* ---------- 供应商备货计划：源《1、自动订货表-底表》表头第2行 ---------- */
  function buildSupplierStock(bundle, base) {
    const sh = sheetWithHeader(bundle.modules["order-check"], 1, ["1、自动订货表-底表", /自动订货表-底表/]);
    if (!sh) return null;
    const src = (bundle.sources || {})["order-check"] || {};
    const C = {
      code: col(sh.header, "商品编码", 1), barcode: col(sh.header, "商品条码", 2),
      name: col(sh.header, "商品名称", 3), spec: col(sh.header, "规格型号", 4),
      unit: col(sh.header, "采购单位", 6), factor: col(sh.header, "采购系数", 7),
      category: col(sh.header, "大类", 18), monthAvg: col(sh.header, "月度配送量", 33),
      aj: col(sh.header, "批发端月配送量", 35), supplier: col(sh.header, "供应商", 77)
    };
    if (C.code < 0 || C.factor < 0 || C.monthAvg < 0 || C.aj < 0) return null;
    const items = [];
    for (const r of sh.data) {
      const code = text(r[C.code]);
      if (!code) continue;
      const factor = num(r[C.factor]);
      const ai = ceil(factor > 0 ? num(r[C.monthAvg]) / factor : 0);
      const aj = ceil(factor > 0 ? num(r[C.aj]) / factor : 0);
      const monthlyPlan = ai + aj;
      if (monthlyPlan <= 0) continue;
      items.push({
        code, barcode: text(r[C.barcode]), name: text(r[C.name]) || code,
        spec: text(r[C.spec]), unit: text(r[C.unit]), factor,
        category: text(r[C.category]) || "未分类", supplier: text(r[C.supplier]) || "未匹配供应商",
        ai, aj, monthlyPlan
      });
    }
    items.sort((a, b) => a.supplier.localeCompare(b.supplier, "zh-CN") || b.monthlyPlan - a.monthlyPlan || a.code.localeCompare(b.code));
    return {
      ...base,
      asOf: src.dataDate || dateFromTs(src.ts) || toYmd(new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10)),
      sourceFile: bundle.modules["order-check"].filename || src.filename || "",
      updatedAt: src.uploadedAt || bundle.updatedAt || stamp(),
      sourceTs: src.ts || "",
      suppliers: [...new Set(items.map(x => x.supplier))].sort((a, b) => a.localeCompare(b, "zh-CN")),
      rows: items
    };
  }

  /* 大厅摘要只需要备货条目数：按 buildSupplierStock 同一口径统计，
     不构造/排序整张明细，避免在快照解析后继续抬高内存峰值（线上偶发 502）。 */
  function countSupplierPlanRows(bundle) {
    const sh = sheetWithHeader(bundle.modules["order-check"], 1, ["1、自动订货表-底表", /自动订货表-底表/]);
    if (!sh) return null;
    const cCode = col(sh.header, "商品编码", 1), cFactor = col(sh.header, "采购系数", 7),
      cMonth = col(sh.header, "月度配送量", 33), cAj = col(sh.header, "批发端月配送量", 35);
    if (cCode < 0 || cFactor < 0 || cMonth < 0 || cAj < 0) return null;
    let n = 0;
    for (const r of sh.data) {
      if (!text(r[cCode])) continue;
      const factor = num(r[cFactor]);
      if (factor <= 0) continue;
      if (ceil(num(r[cMonth]) / factor) + ceil(num(r[cAj]) / factor) > 0) n++;
    }
    return n;
  }

  /* ---------- 配送计划：门店-营业日汇总 + 部门汇总 + 督导片区对照 ---------- */
  function buildDashboard(bundle, base) {
    const daySnap = bundle.modules["store-business-daily"];
    const deptSnap = bundle.modules["dept-summary"];
    if (!daySnap && !deptSnap) return null;
    const daily = { ...(base.daily || {}) };
    const stores = (base.stores || []).map(s => ({ ...s }));
    const storeMap = new Map(stores.map((s, i) => [`${s.date}|${s.name}`, i]));
    /* 门店周期计划基线：新版《门店-营业日汇总》只有实际配送金额、没有计划额列，
       源表缺计划列时必须沿用基础数据里每家门店的周期计划额。
       旧实现把固定列号 14（调入金额）当计划额，67 家门店计划被写成几十元，
       门店累计计划合计从 492 万掉到 41 万，达成率被算成 1600%+。 */
    const basePlanOf = new Map();
    for (const st of (base.stores || [])) {
      const n = text(st.name), p = num(st.plan);
      if (n && p > 0) basePlanOf.set(n, Math.max(basePlanOf.get(n) || 0, p));
    }
    const dayAct = new Map(), dayPlan = new Map(), catAct = new Map(), regionOf = new Map();

    const areaRows = findSheet(bundle.modules["supervisor-areas"], [/片区|督导/]) || [];
    for (const r of areaRows.slice(1)) {
      const store = text(r[1] || r[0]), region = text(r[2] || r[1]);
      if (store && region) regionOf.set(store, region);
    }
    (base.storeRegions || []).forEach(r => { if (r.name && r.region) regionOf.set(r.name, r.region); });

    if (daySnap) {
      const sh = sheetWithHeader(daySnap, 2, [/工作表0|营业日|门店-营业日/]);
      if (sh) {
        const C = {
          date: col(sh.header, ["营业日", "日期", "营业日期"], 4),
          store: col(sh.header, ["调往门店名称", "门店名称", "配送门店名称"], 7),
          /* 不用固定列号兜底：新版源表没有计划列，旧兜底 14 会命中"调入金额" */
          plan: col(sh.header, ["计划额(元)", "计划金额", "计划额"], -1),
          act: col(sh.header, ["配送金额合计", "实际额(元)", "实际金额", "销售额"], 15)
        };
        for (const r of sh.data) {
          const date = toYmd(r[C.date]), name = text(r[C.store]);
          if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !isStoreName(name)) continue;
          const act = num(r[C.act]);
          const rawPlan = C.plan >= 0 ? num(r[C.plan]) : 0;
          const plan = rawPlan > 0 ? rawPlan : (basePlanOf.get(name) || 0);
          dayAct.set(date, (dayAct.get(date) || 0) + act);
          if (rawPlan > 0) dayPlan.set(name, Math.max(dayPlan.get(name) || 0, rawPlan));
          const key = `${date}|${name}`;
          if (storeMap.has(key)) {
            const rec = stores[storeMap.get(key)];
            rec.act = r2(act);
            if (plan > 0) rec.plan = r2(plan);
            if (!rec.region && regionOf.get(name)) rec.region = regionOf.get(name);
          } else {
            storeMap.set(key, stores.length);
            stores.push({ date, name, region: regionOf.get(name) || "未分配", plan: r2(plan), act: r2(act) });
          }
        }
      }
    }
    for (const [date, sum] of dayAct) daily[date] = [r1(daily[date]?.[0] || 0), r1(sum / 10000)];

    if (deptSnap) {
      /* 部门汇总表头在第 3 行（0 基索引 2）：第 2 行是“开始/结束日期”说明，第 3 行才是列名。
         之前用 3 会把首行“酒水”当成表头吃掉，导致酒水实际额永远停留在基础数据旧值。 */
      const sh = sheetWithHeader(deptSnap, 2, [/工作表0|部门汇总/]);
      if (sh) {
        /* 实际额取“配送金额合计”：原用模糊“金额”会先命中“调出金额”，与实际配送额口径不一致 */
        const C = { dept: col(sh.header, ["部门", "大类", "品类"], 4),
          amount: col(sh.header, ["配送金额合计", "配送金额", "实际额", "销售金额"], 13) };
        for (const r of sh.data) {
          const dept = text(r[C.dept]);
          if (dept && dept !== "整体") catAct.set(dept, (catAct.get(dept) || 0) + num(r[C.amount]) / 10000);
        }
      }
    }
    const dates = [...new Set(stores.map(s => s.date))].sort();
    const latest = dates[dates.length - 1] || "";
    let categories = (base.categories || []).map(c => ({ ...c }));
    if (catAct.size) {
      const byName = new Map(categories.map((c, i) => [c.name, i]));
      for (const [name, amount] of catAct) {
        if (byName.has(name)) {
          const c = categories[byName.get(name)];
          c.act = r2(amount);
          if (latest) c.date = latest;
        } else {
          byName.set(name, categories.length);
          categories.push({ date: latest, name, plan: 0, act: r2(amount) });
        }
      }
      /* 不能再按 dataDate 过滤：部门汇总只给实际额，基础数据里的各品类带有周期计划，
         过滤会把所有有计划的历史品类丢掉，只剩源表新增的 1-2 个部门（曾导致品类累计只显示 2 个类别）。
         这里保留全部品类，计划沿用基础数据，实际按本次部门汇总更新。 */
      categories.sort((a, b) => (num(b.plan) || 0) - (num(a.plan) || 0) || (num(b.act) || 0) - (num(a.act) || 0));
    }
    const regionMap = new Map((base.regions || []).map(r => [r.name, { plan: num(r.plan), act: 0 }]));
    for (const s of stores) {
      const reg = s.region || regionOf.get(s.name) || "未分配";
      if (!regionMap.has(reg)) regionMap.set(reg, { plan: 0, act: 0 });
      regionMap.get(reg).act += (num(s.act) || 0) / 10000;
    }
    /* 只有源表确实带计划列时才按门店计划重算片区计划（覆盖基础值，不累加）；
       没有计划列时沿用基础片区计划，避免把 0/调入金额叠加上去。 */
    if (dayPlan.size) {
      const regPlan = new Map();
      for (const [name, plan] of dayPlan) {
        const reg = regionOf.get(name) || "未分配";
        regPlan.set(reg, (regPlan.get(reg) || 0) + plan / 10000);
      }
      for (const [reg, plan] of regPlan) {
        if (!regionMap.has(reg)) regionMap.set(reg, { plan: 0, act: 0 });
        regionMap.get(reg).plan = r2(plan);
      }
    }
    const regions = [...regionMap.entries()].map(([name, v]) => ({ name, plan: r2(v.plan), act: r2(v.act) }));
    /* 配送计划的时间戳必须与其实际使用的基础文件一致：
       门店-营业日汇总 / 部门汇总 / 督导片区对照分别记录来源，取其中最新的上传时间。 */
    const srcs = ["store-business-daily", "dept-summary", "supervisor-areas"]
      .map(k => (bundle.sources || {})[k]).filter(s => s && s.ts);
    const stamps = srcs.map(s => s.uploadedAt || "").filter(Boolean).sort();
    const srcDates = srcs.map(s => s.dataDate || "").filter(Boolean).sort();
    return {
      ...base,
      daily, stores, categories, regions,
      storeRegions: [...new Set(stores.map(s => `${s.name}|${s.region || "未分配"}`))]
        .map(x => { const [name, region] = x.split("|"); return { name, region }; }),
      updatedAt: stamps.length ? stamps[stamps.length - 1] : (bundle.updatedAt || stamp()),
      asOf: srcDates.length ? srcDates[srcDates.length - 1] : (base.updatedAt || ""),
      sourceTs: srcs.map(s => s.ts).join(","),
      sourceFiles: srcs.map(s => s.filename || s.ts)
    };
  }

  /* ---------- 库存结构分析：核验表当日库存表 + 商品汇总（配送/出库） ---------- */
  function buildInventory(bundle, base) {
    const invSnap = bundle.modules["order-check"], delSnap = bundle.modules["goods-summary"];
    if (!invSnap || !delSnap) return null;
    const invSrc = (bundle.sources || {})["order-check"] || {};
    const delSrc = (bundle.sources || {})["goods-summary"] || {};
    const invStamps = [invSrc.uploadedAt, delSrc.uploadedAt].filter(Boolean).sort();
    const shInv = sheetWithHeader(invSnap, 0, ["基础数据-当日库存表-日更新", /当日库存表/]);
    const shDel = sheetWithHeader(delSnap, 2, [/工作表0|商品汇总/]) || sheetWithHeader(delSnap, 0, [/工作表0|商品汇总/]);
    if (!shInv || !shDel) return null;
    const shAbc = sheetWithHeader(invSnap, 1, ["1、自动订货表-底表", /自动订货表-底表/]);
    const yMap = buildYStatusMap(shAbc);
    const abcMap = new Map();
    if (shAbc) {
      const cCode = col(shAbc.header, "商品编码", 1), cAbc = col(shAbc.header, "贵铜配ABC", 23);
      const cBar = col(shAbc.header, "商品条码", 2);
      if (cCode >= 0 && cAbc >= 0) for (const r of shAbc.data) {
        const code = normCode(r[cCode]);
        if (code && !abcMap.has(code)) {
          const y = yStatusOf(yMap, code, r[cBar]);
          abcMap.set(code, classifyAbc(r[cAbc], y));
        }
      }
    }
    const I = {
      code: col(shInv.header, "商品代码", 8), barcode: col(shInv.header, "商品条码", 10),
      name: col(shInv.header, "商品名称", 9), topCat: col(shInv.header, "顶级大类", 6),
      subCat: col(shInv.header, "商品类别", 12), brand: col(shInv.header, "品牌", 44),
      unit: col(shInv.header, "库存单位", 14), qty: col(shInv.header, "库存数量", 15),
      amount: col(shInv.header, "含税库存金额", 34), available: col(shInv.header, "可用库存", 22),
      occupied: col(shInv.header, "占用库存", 23), lastIn: col(shInv.header, "最近收货日期", 37),
      prod: col(shInv.header, "生产日期", 19), exp: col(shInv.header, "过期日期", 20),
      shelf: col(shInv.header, "有效天数", 40), store: col(shInv.header, "门店名称", 2)
    };
    const D = {
      code: col(shDel.header, "商品代码", 7), barcode: col(shDel.header, "商品条码", 8),
      name: col(shDel.header, "商品名称", 9), topCat: col(shDel.header, "顶级类别名称", 4),
      subCat: col(shDel.header, "商品类别", 6), brand: col(shDel.header, "品牌", 11),
      qty: col(shDel.header, "基本数量", 36), amount: col(shDel.header, "配送金额", 22),
      store: col(shDel.header, "配送门店名称", 3), gross: col(shDel.header, "毛利", 13)
    };
    if (I.code < 0 || I.amount < 0 || D.code < 0 || D.amount < 0) return null;
    const asOf = toYmd(new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10));
    const skus = new Map();
    function ensureSku(code) {
      let rec = skus.get(code);
      if (!rec) {
        rec = { code, barcode: "", name: "", category: "未分类", subCategory: "", brand: "", unit: "",
          invQty: 0, invAmount: 0, available: 0, occupied: 0, deliveryQty: 0, deliveryAmount: 0,
          lastIn: "", prod: "", exp: "", shelfDays: 0, ageDays: null, abcTag: abcMap.get(code) || "未标" };
        skus.set(code, rec);
      }
      return rec;
    }
    for (const r of shInv.data) {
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
      if (rec.category === "未分类") rec.category = normalizeCategory(r[I.topCat]);
      rec.invQty += num(r[I.qty]); rec.invAmount += num(r[I.amount]) / 10000;
      rec.available += num(r[I.available]); rec.occupied += num(r[I.occupied]);
    }
    for (const r of shDel.data) {
      const code = normCode(r[D.code]) || normCode(r[D.barcode]);
      if (!code) continue;
      const rec = ensureSku(code);
      if (!rec.barcode) rec.barcode = text(r[D.barcode]);
      if (!rec.name) rec.name = text(r[D.name]);
      if (!rec.subCategory) rec.subCategory = text(r[D.subCat]);
      if (!rec.brand) rec.brand = text(r[D.brand]);
      if (rec.category === "未分类") rec.category = normalizeCategory(r[D.topCat]);
      rec.deliveryQty += num(r[D.qty]); rec.deliveryAmount += num(r[D.amount]) / 10000;
    }
    const all = [...skus.values()];
    if (!all.length) return null;
    /* 未分类按底表 Y列细分：老品→未动销品，新品→新品 */
    for (const x of all) x.category = refineCategory(x.category, yStatusOf(yMap, x.code, x.barcode));
    let totalInv = 0, totalDel = 0, negSku = 0, zeroSku = 0, ageSum = 0, ageCnt = 0, healthyCnt = 0;
    for (const x of all) {
      x.ageDays = x.lastIn ? dayDiff(x.lastIn, asOf) : null;
      x.turnoverDays = x.deliveryAmount > 0 ? x.invAmount / x.deliveryAmount : null;
      x.health = x.invQty <= 0 ? "零/负库存" : x.deliveryAmount <= 0 ? "无出库积压"
        : x.turnoverDays < 0.3 ? "偏紧" : x.turnoverDays <= 1.5 ? "健康" : x.turnoverDays <= 3 ? "偏慢" : "积压";
      totalInv += x.invAmount; totalDel += x.deliveryAmount;
      if (x.invQty < 0) negSku++;
      if (x.invQty === 0) zeroSku++;
      if (x.ageDays !== null) { ageSum += x.ageDays; ageCnt++; }
      if (x.health === "健康") healthyCnt++;
    }
    const abcLevels = ["A", "B", "C", "滞销品", "新品", "未标"];
    const abcMeta = Object.fromEntries(abcLevels.map(l => [l, { sku: 0, amount: 0, deliveryAmount: 0 }]));
    for (const x of all) {
      const level = abcLevels.includes(x.abcTag) ? x.abcTag : "未标";
      abcMeta[level].sku++; abcMeta[level].amount += x.invAmount; abcMeta[level].deliveryAmount += x.deliveryAmount;
    }
    const abc = abcLevels.filter(l => abcMeta[l].sku > 0).map(level => {
      const m = abcMeta[level];
      return { level, sku: m.sku, amount: r2(m.amount), amountShare: pct(m.amount, totalInv),
        deliveryAmount: r2(m.deliveryAmount), deliveryShare: pct(m.deliveryAmount, totalDel) };
    });
    const buckets = [
      { label: "0-7天", min: 0, max: 7 }, { label: "8-15天", min: 8, max: 15 },
      { label: "16-30天", min: 16, max: 30 }, { label: "31-60天", min: 31, max: 60 },
      { label: "61-90天", min: 61, max: 90 }, { label: "90天以上", min: 91, max: Infinity }
    ];
    const agingRows = [...buckets.map(b => ({ ...b, sku: 0, amount: 0, deliveryAmount: 0 })),
      { label: "无收货日期", sku: 0, amount: 0, deliveryAmount: 0 }].map(b => {
      for (const x of all) {
        const hit = b.min !== undefined ? (x.ageDays !== null && x.ageDays >= b.min && x.ageDays <= b.max) : x.ageDays === null;
        if (hit) { b.sku++; b.amount += x.invAmount; b.deliveryAmount += x.deliveryAmount; }
      }
      return { label: b.label, sku: b.sku, amount: r2(b.amount), amountShare: pct(b.amount, totalInv), deliveryAmount: r2(b.deliveryAmount) };
    }).filter(x => x.sku > 0);
    const healthOrder = ["偏紧", "健康", "偏慢", "积压", "无出库积压", "零/负库存"];
    const health = healthOrder.map(label => {
      const items = all.filter(x => x.health === label)
        .map(x => ({ code: x.code, name: x.name, category: x.category, subCategory: x.subCategory,
          invAmount: r2(x.invAmount), deliveryAmount: r2(x.deliveryAmount),
          turnoverDays: x.turnoverDays === null ? null : r1(x.turnoverDays), ageDays: x.ageDays, abc: x.abcTag }))
        .sort((a, b) => b.invAmount - a.invAmount);
      const amount = items.reduce((s, x) => s + x.invAmount, 0);
      return { label, sku: items.length, amount: r2(amount), amountShare: pct(amount, totalInv),
        deliveryAmount: r2(items.reduce((s, x) => s + x.deliveryAmount, 0)), items };
    }).filter(x => x.sku > 0);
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
      return { name: c.name, sku: c.sku, negative: c.negative, zero: c.zero,
        invAmount: r2(c.invAmount), invShare: pct(c.invAmount, totalInv),
        deliveryAmount: r2(c.deliveryAmount), deliveryShare: pct(c.deliveryAmount, totalDel),
        turnoverDays: c.deliveryAmount > 0 ? r1(c.invAmount / c.deliveryAmount) : null,
        subcategories: allSubs.slice(0, 8), allSubcategories: allSubs };
    });
    const salesSkus = all.filter(x => x.deliveryAmount > 0 || x.deliveryQty > 0);
    const stockSkus = all.filter(x => x.invQty > 0 || x.invAmount > 0);
    const psSubs = new Map(), psCats = new Map();
    function psSlot(map, key, cat, sub, level) {
      if (!map.has(key)) map.set(key, { level, category: cat, subCategory: sub, salesSku: 0, stockSku: 0, salesAmount: 0, invAmount: 0 });
      return map.get(key);
    }
    for (const x of all) {
      const cat = x.category || "未分类", sub = x.subCategory || "未分类";
      const hasSales = x.deliveryAmount > 0 || x.deliveryQty > 0, hasStock = x.invQty > 0 || x.invAmount > 0;
      if (!hasSales && !hasStock && x.deliveryAmount === 0) continue;
      for (const o of [psSlot(psSubs, `${cat}\u0000${sub}`, cat, sub, "sub"), psSlot(psCats, cat, cat, "小计", "category")]) {
        if (hasSales) o.salesSku++;
        o.salesAmount += x.deliveryAmount;
        if (hasStock) { o.stockSku++; o.invAmount += x.invAmount; }
      }
    }
    const psRow = o => {
      const sSku = pct(o.salesSku, salesSkus.length), kSku = pct(o.stockSku, stockSkus.length);
      const sAmt = pct(o.salesAmount, totalDel), kAmt = pct(o.invAmount, totalInv);
      const gap = r1(sSku - kSku), amtGap = r1(sAmt - kAmt);
      const reason = `SKU占比差 ${gap > 0 ? "+" : ""}${gap.toFixed(1)}pp，金额占比差 ${amtGap > 0 ? "+" : ""}${amtGap.toFixed(1)}pp`;
      let judgement = "结构基本匹配", suggestion = "维持并观察", missing = "否";
      if (o.salesSku > 0 && o.stockSku === 0) { judgement = "库存缺项"; suggestion = "建议拓品/补货"; missing = "是"; }
      else if (o.stockSku > 0 && o.salesSku === 0) { judgement = "动销不足"; suggestion = "建议缩品/清理"; }
      else if (gap >= 3 || amtGap >= 5) { judgement = "销售强于库存"; suggestion = "建议拓品"; missing = gap >= 3 ? "是" : "否"; }
      else if (gap <= -3 || amtGap <= -5) { judgement = "库存强于销售"; suggestion = "建议缩品"; }
      return { level: o.level, category: o.category, subCategory: o.subCategory,
        salesSku: o.salesSku, stockSku: o.stockSku, salesSkuShare: sSku, stockSkuShare: kSku, skuShareGap: gap,
        salesAmount: r2(o.salesAmount), salesShare: sAmt, invAmount: r2(o.invAmount), invShare: kAmt,
        amountShareGap: amtGap, turnoverDays: o.salesAmount > 0 ? r1(o.invAmount / o.salesAmount) : null,
        judgement, suggestion, missing, reason };
    };
    const psCatRows = [...psCats.values()].map(psRow).sort((a, b) => b.salesAmount - a.salesAmount || b.invAmount - a.invAmount);
    const psSubRows = [...psSubs.values()].map(psRow).sort((a, b) => a.category.localeCompare(b.category, "zh-CN") || b.salesAmount - a.salesAmount);
    const productStructure = { basis: base.productStructure?.basis || "销售与库存结构对比", totals: {
      salesSku: salesSkus.length, stockSku: stockSkus.length, salesAmount: r2(totalDel), invAmount: r2(totalInv)
    }, rows: [] };
    for (const c of psCatRows) { productStructure.rows.push(c); productStructure.rows.push(...psSubRows.filter(x => x.category === c.category)); }

    const marginMap = new Map();
    function marginSlot(type, name) {
      const key = `${type}\u0000${name}`;
      if (!marginMap.has(key)) marginMap.set(key, { type, name, deliveryAmount: 0, grossProfit: 0, invAmount: 0 });
      return marginMap.get(key);
    }
    for (const r of shDel.data) {
      if (!normCode(r[D.code])) continue;
      const amount = num(r[D.amount]) / 10000, gross = num(r[D.gross]) / 10000, cat = normalizeCategory(r[D.topCat]);
      marginSlot("category", cat).deliveryAmount += amount;
      marginSlot("category", cat).grossProfit += gross;
      const store = text(r[D.store]);
      if (store && !store.includes("配送中心")) {
        marginSlot("store", store).deliveryAmount += amount;
        marginSlot("store", store).grossProfit += gross;
      }
    }
    for (const r of shInv.data) {
      if (!normCode(r[I.code])) continue;
      const amount = num(r[I.amount]) / 10000;
      if (amount <= 0) continue;
      const cat = normalizeCategory(r[I.topCat]), store = text(r[I.store]);
      marginSlot("category", cat).invAmount += amount;
      if (store && !store.includes("配送中心")) marginSlot("store", store).invAmount += amount;
    }
    const rankMarginRows = rows => {
      [...rows].sort((a, b) => b.deliveryAmount - a.deliveryAmount || a.name.localeCompare(b.name, "zh-CN"))
        .forEach((x, i) => { x.deliveryRank = i + 1; });
      [...rows].sort((a, b) => b.margin - a.margin || b.deliveryAmount - a.deliveryAmount || a.name.localeCompare(b.name, "zh-CN"))
        .forEach((x, i) => { x.marginRank = i + 1; });
      return rows.sort((a, b) => a.deliveryRank - b.deliveryRank);
    };
    const toMargin = x => ({ name: x.name, deliveryAmount: r2(x.deliveryAmount),
      margin: r2(x.grossProfit / x.deliveryAmount * 100), invAmount: r2(x.invAmount) });
    const deliveryMargin = {
      basis: base.deliveryMargin?.basis || "配送额与毛利取商品汇总配送数据，库存金额取当日库存表含税金额。",
      category: rankMarginRows([...marginMap.values()].filter(x => x.type === "category" && x.deliveryAmount > 0).map(toMargin)),
      store: rankMarginRows([...marginMap.values()].filter(x => x.type === "store" && x.deliveryAmount > 0).map(toMargin)),
      product: {}, subCategory: {}, subCategoryCategories: [], productCategories: []
    };
    const tInv = median(all.map(x => x.invAmount)), tDel = median(all.map(x => x.deliveryAmount));
    const qDefs = [
      { label: "高库存高出库", test: x => x.invAmount >= tInv && x.deliveryAmount >= tDel },
      { label: "高库存低出库", test: x => x.invAmount >= tInv && x.deliveryAmount < tDel },
      { label: "低库存高出库", test: x => x.invAmount < tInv && x.deliveryAmount >= tDel },
      { label: "低库存低出库", test: x => x.invAmount < tInv && x.deliveryAmount < tDel }
    ];
    const qrows = qDefs.map(q => {
      const items = all.filter(q.test);
      const amount = items.reduce((s, x) => s + x.invAmount, 0);
      return { label: q.label, sku: items.length, invAmount: r2(amount),
        deliveryAmount: r2(items.reduce((s, x) => s + x.deliveryAmount, 0)),
        invShare: pct(amount, totalInv),
        items: items.map(x => ({ code: x.code, name: x.name })) };
    });
    const points = all.slice().sort((a, b) => (b.invAmount + b.deliveryAmount) - (a.invAmount + a.deliveryAmount))
      .slice(0, 900).map(x => ({ x: r2(x.deliveryAmount), y: r2(x.invAmount), n: x.name }));
    const topInventory = all.slice().sort((a, b) => b.invAmount - a.invAmount).slice(0, 20)
      .map(x => ({ name: x.name, code: x.code, category: x.category, invAmount: r2(x.invAmount),
        deliveryAmount: r2(x.deliveryAmount), turnoverDays: x.turnoverDays === null ? null : r1(x.turnoverDays), health: x.health }));
    const topDelivery = all.slice().sort((a, b) => b.deliveryAmount - a.deliveryAmount).slice(0, 20)
      .map(x => ({ name: x.name, code: x.code, category: x.category, deliveryAmount: r2(x.deliveryAmount),
        invAmount: r2(x.invAmount), turnoverDays: x.turnoverDays === null ? null : r1(x.turnoverDays), health: x.health }));
    return {
      ...base,
      /* 库存分析的时间戳/数据日期跟随实际使用的核验表与商品汇总文件 */
      asOf: invSrc.dataDate || dateFromTs(invSrc.ts) || asOf,
      sourceFile: invSnap.filename || invSrc.filename || "",
      updatedAt: invStamps.length ? invStamps[invStamps.length - 1] : (bundle.updatedAt || stamp()),
      sourceTs: [invSrc.ts, delSrc.ts].filter(Boolean).join(","),
      sourceFiles: [invSrc, delSrc].filter(s => s && s.ts).map(s => s.filename || s.ts),
      summary: { skuCount: all.length, inventorySku: all.filter(x => x.invQty > 0).length,
        deliverySku: all.filter(x => x.deliveryQty > 0).length, matchedSku: all.filter(x => x.invQty > 0 && x.deliveryQty > 0).length,
        zeroOrNegativeSku: negSku + zeroSku, negativeSku: negSku, zeroSku,
        noDeliverySku: all.filter(x => x.deliveryQty <= 0).length,
        invAmount: r2(totalInv), deliveryAmount: r2(totalDel),
        turnoverDays: totalDel > 0 ? r1(totalInv / totalDel) : null,
        healthyRate: pct(healthyCnt, all.length), avgAgeDays: ageCnt ? r1(ageSum / ageCnt) : 0 },
      abc: { basis: base.abc?.basis || "底表 X列“贵铜配ABC”为 A/B/C 时照常；X列为 X 时按 Z列“是否新品”：老品→滞销品、新品→新品；其余标未标", rows: abc },
      aging: { basis: base.aging?.basis || "库龄＝分析日−最近收货日期", rows: agingRows },
      health: { basis: base.health?.basis || "", rows: health },
      categories, productStructure,
      quadrants: { basis: base.quadrants?.basis || "按含税库存金额与出库金额中位数分界",
        thresholdInv: r2(tInv), thresholdOut: r2(tDel), rows: qrows, points },
      deliveryMargin, topInventory, topDelivery,
      warehouse: { sku: categories.reduce((s, c) => s + c.sku, 0), amount: r2(totalInv),
        negativeSku: negSku, zeroSku,
        categories: categories.map(c => ({ name: c.name, sku: c.sku, amount: c.invAmount, negative: c.negative, zero: c.zero })) }
    };
  }

  /* ---------- 门店经营分析：ABC分析 + 全区库存查询 + 门店商品汇总 ---------- */
  function buildStoreAnalysis(bundle, base, dash, inv) {
    const shInv = sheetWithHeader(bundle.modules["region-stock"], 2, [/工作表0|库存查询/]);
    const shDel = sheetWithHeader(bundle.modules["store-goods"], 2, [/工作表0|门店商品汇总/]);
    const shSales = sheetWithHeader(bundle.modules["abc-analysis"], 2, [/^data$|ABC分析/]);
    if (!shInv || !shDel || !shSales) return null;
    const I = { store: col(shInv.header, ["门店名称"], 2), code: col(shInv.header, ["门店编号"], 1),
      prodCode: col(shInv.header, ["商品代码"], 8), prodName: col(shInv.header, ["商品名称"], 9),
      dept: col(shInv.header, ["商品类别"], 12), qty: col(shInv.header, ["库存数量"], 15) };
    /* 门店商品汇总需用「调往门店编号」与门店库存/销售对齐；
       此前 loose 匹配先命中了第 1 列“配送门店编号”(666)，导致违规自采门店键全部对不上、清单恒为空 */
    const D = { store: col(shDel.header, ["调往门店名称", "门店名称"], 6),
      code: col(shDel.header, ["调往门店编号", "调往门店编码", "门店编号"], 4),
      prodCode: col(shDel.header, ["商品代码"], 10), prodName: col(shDel.header, ["商品名称"], 11),
      qty: col(shDel.header, ["配送数量"], 23), amt: col(shDel.header, ["配送金额"], 26) };
    const S = { store: col(shSales.header, ["门店名称"], 3), code: col(shSales.header, ["门店编号"], 2),
      prodCode: col(shSales.header, ["商品代码"], 14), prodName: col(shSales.header, ["商品名称"], 16),
      dept: col(shSales.header, ["产品部门", "商品部门"], 19), qty: col(shSales.header, ["销售数量"], 11),
      amt: col(shSales.header, ["销售金额"], 4) };
    if ([I.prodCode, D.prodCode, S.prodCode].some(i => i < 0)) return null;
    const yMap = buildYStatusMap(sheetWithHeader(bundle.modules["order-check"], 1, ["1、自动订货表-底表", /自动订货表-底表/]));
    const regionOf = new Map(((dash || {}).storeRegions || []).map(r => [r.name, r.region || "未分配"]));
    const storeMap = new Map(), invMap = new Map(), delMap = new Map(), salesMap = new Map(), catSales = new Map();
    function slot(name, code) {
      const k = storeKey(name, code), p = storeParts(name);
      if (!storeMap.has(k)) storeMap.set(k, { name, code: text(code) || p.code, salesQty: 0, salesAmt: 0,
        deliveryQty: 0, inventoryQty: 0, skuCodes: new Set() });
      return storeMap.get(k);
    }
    for (const r of shInv.data) {
      const name = text(r[I.store]), pCode = normCode(r[I.prodCode]);
      if (!isStoreName(name) || !pCode) continue;
      const b = slot(name, r[I.code]), qty = num(r[I.qty]);
      b.inventoryQty += qty; b.skuCodes.add(pCode);
      if (qty < 0) {
        const k = storeKey(name, r[I.code]) + "|" + pCode;
        if (!invMap.has(k) || Math.abs(qty) > Math.abs(invMap.get(k).qty))
          invMap.set(k, { storeName: name, storeCode: text(r[I.code]), code: pCode,
            prodName: text(r[I.prodName]), dept: text(r[I.dept]), qty: r2(qty) });
      }
    }
    for (const r of shDel.data) {
      const name = text(r[D.store]), pCode = normCode(r[D.prodCode]);
      if (!isStoreName(name) || !pCode) continue;
      const b = slot(name, r[D.code]), qty = num(r[D.qty]);
      b.deliveryQty += qty; b.skuCodes.add(pCode);
      if (qty <= 50) continue;
      const k = storeKey(name, r[D.code]) + "|" + pCode;
      if (!delMap.has(k) || qty > delMap.get(k).qty)
        delMap.set(k, { prodName: text(r[D.prodName]), qty: r2(qty), amt: r2(num(r[D.amt])) });
    }
    for (const r of shSales.data) {
      const name = text(r[S.store]), pCode = normCode(r[S.prodCode]);
      if (!isStoreName(name) || !pCode) continue;
      const b = slot(name, r[S.code]), amt = num(r[S.amt]), dept = text(r[S.dept]);
      b.salesQty += num(r[S.qty]); b.salesAmt += amt; b.skuCodes.add(pCode);
      const sk = storeKey(name, r[S.code]);
      catSales.set(sk + "|" + dept, (catSales.get(sk + "|" + dept) || 0) + amt);
      const k = sk + "|" + pCode;
      if (!salesMap.has(k)) salesMap.set(k, { prodName: text(r[S.prodName]), dept, salesQty: r2(num(r[S.qty])), salesAmt: r2(amt) });
      else { salesMap.get(k).salesQty = r2(salesMap.get(k).salesQty + num(r[S.qty]));
        salesMap.get(k).salesAmt = r2(salesMap.get(k).salesAmt + amt); }
    }
    const deliveryAmtMap = new Map();
    ((dash || {}).stores || []).forEach(s => {
      const name = text(s.name);
      if (name && !name.includes("配送中心")) deliveryAmtMap.set(name, (deliveryAmtMap.get(name) || 0) + num(s.act));
    });
    const violations = [];
    for (const [k, iv] of invMap) {
      const d = delMap.get(k); if (!d) continue;
      const s = salesMap.get(k), dept = refineCategory((s && s.dept) || iv.dept || "未分类", yStatusOf(yMap, iv.code));
      const catKey = storeKey(iv.storeName, iv.storeCode) + "|" + dept, denom = catSales.get(catKey) || 0;
      const selfAmt = d.amt || 0, p = storeParts(iv.storeName);
      violations.push({ store: iv.storeName, region: regionOf.get(iv.storeName) || regionOf.get(p.name) || "未分配",
        code: iv.code, name: iv.prodName || d.prodName || (s && s.prodName) || iv.code, dept,
        salesQty: s ? s.salesQty : 0, salesAmt: s ? s.salesAmt : 0,
        deliveryQty: d.qty, inventoryQty: iv.qty, selfAmt: r2(selfAmt),
        selfAmtRatio: r2(denom) > 0 ? r1(selfAmt / denom * 100) : null });
    }
    violations.sort((a, b) => b.deliveryQty - a.deliveryQty || Math.abs(b.inventoryQty) - Math.abs(a.inventoryQty));
    const stores = [...storeMap.values()].map(b => {
      const p = storeParts(b.name);
      return { name: b.name, code: b.code, region: regionOf.get(b.name) || regionOf.get(p.name) || "未分配",
        salesQty: r2(b.salesQty), salesAmt: r2(b.salesAmt), deliveryQty: r2(b.deliveryQty),
        deliveryAmt: r2(deliveryAmtMap.get(b.name) || 0), inventoryQty: r2(b.inventoryQty), skuCodes: b.skuCodes };
    }).sort((a, b) => a.name.localeCompare(b.name, "zh-CN"));
    const mD = median(stores.map(s => s.deliveryQty)), mI = median(stores.map(s => s.inventoryQty));
    stores.forEach(s => {
      const hiD = s.deliveryQty >= mD, hiI = s.inventoryQty >= mI;
      s.sellThrough = s.deliveryQty + Math.max(0, s.inventoryQty) > 0
        ? r2(s.deliveryQty / (s.deliveryQty + Math.max(0, s.inventoryQty))) : 0;
      s.quadrant = hiD ? (hiI ? "高配送高库存" : "高配送低库存") : (hiI ? "低配送高库存" : "低配送低库存");
    });
    const quadrants = ["高配送高库存", "高配送低库存", "低配送高库存", "低配送低库存"].map(name => {
      const group = stores.filter(s => s.quadrant === name), codes = new Set();
      group.forEach(s => (storeMap.get(storeKey(s.name, s.code))?.skuCodes || new Set()).forEach(c => codes.add(c)));
      return { name, count: codes.size, barcodeCount: codes.size, storeCount: group.length };
    });
    const top = stores.slice().sort((a, b) => b.deliveryAmt - a.deliveryAmt).slice(0, 20);
    const wh = (inv || {}).warehouse || base.warehouseCategories || [];
    /* 门店分析的时间戳跟随其实际使用的三份基础文件 */
    const saSrcs = ["region-stock", "store-goods", "abc-analysis"]
      .map(k => (bundle.sources || {})[k]).filter(s => s && s.ts);
    const saStamps = saSrcs.map(s => s.uploadedAt || "").filter(Boolean).sort();
    const saDates = saSrcs.map(s => s.dataDate || "").filter(Boolean).sort();
    return {
      ...base,
      updatedAt: saStamps.length ? saStamps[saStamps.length - 1] : (bundle.updatedAt || stamp()),
      asOf: saDates.length ? saDates[saDates.length - 1] : (base.asOf || ""),
      sourceTs: saSrcs.map(s => s.ts).join(","),
      sourceFiles: saSrcs.map(s => s.filename || s.ts),
      deliveryAmountPeriod: base.deliveryAmountPeriod || "",
      summary: { warehouseSku: wh.sku || 0, warehouseAmount: wh.amount || 0,
        warehouseNegativeSku: wh.negativeSku || 0, warehouseZeroStock: wh.zeroSku || 0,
        storeCount: stores.length, topDeliveryQty: r2(top.reduce((s, x) => s + x.deliveryQty, 0)),
        topDeliveryAmt: r2(top.reduce((s, x) => s + x.deliveryAmt, 0) / 10000),
        violationCount: violations.length, violationStoreCount: new Set(violations.map(r => r.store)).size,
        categoryCount: (wh.categories || wh.length || 0) },
      warehouseCategories: wh.categories || wh.map(c => ({ name: c.name, sku: c.sku, amount: c.amount, negative: c.negative, zero: c.zero })),
      quadrants, top, violations, stores
    };
  }

  /* ---------- 缺货预警：底表 + 贵阳可用库存 + 日期审核淘汰 + 批发订单明细 ---------- */
  function buildShortage(bundle, base) {
    const shOrder = sheetWithHeader(bundle.modules["order-check"], 1, ["1、自动订货表-底表", /自动订货表-底表/]);
    if (!shOrder) return null;
    const C = {
      code: col(shOrder.header, "商品编码", 1), barcode: col(shOrder.header, "商品条码", 2),
      name: col(shOrder.header, "商品名称", 3), spec: col(shOrder.header, "规格型号", 4),
      dept: col(shOrder.header, "大类", 18), category: col(shOrder.header, "商品类别", 19),
      abc: col(shOrder.header, "贵铜配ABC", 22), stock: col(shOrder.header, "当前库存", 37),
      threshold: col(shOrder.header, "配送系数", 52), supplier: col(shOrder.header, "供应商", 77),
      aw: col(shOrder.header, "理论大仓库存数量", 48)
    };
    if (C.code < 0 || C.stock < 0 || C.threshold < 0) return null;
    const yMap = buildYStatusMap(shOrder);
    /* 缺货清单的「统计日期」必须等于其基础文件（核验表）的数据日期，
       不能写死为「今天」：上传 1226 的核验表时，行上必须显示 2026-12-26 */
    const shSrcMeta = (bundle.sources || {})["order-check"] || {};
    const rowStatDate = shSrcMeta.dataDate || dateFromTs(shSrcMeta.ts)
      || toYmd(new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10));
    const rows = [];
    for (const r of shOrder.data) {
      const code = normCode(r[C.code]);
      if (!code) continue;
      const stock = num(r[C.stock]), threshold = num(r[C.threshold]);
      rows.push({ statDate: rowStatDate,
        code, barcode: text(r[C.barcode]), name: text(r[C.name]), spec: text(r[C.spec]),
        dept: text(r[C.dept]), category: refineCategory(normalizeCategory(r[C.dept]), yStatusOf(yMap, code, r[C.barcode])),
        isA: text(r[C.abc]).charAt(0).toUpperCase() === "A",
        available: stock, threshold, supplier: text(r[C.supplier]) || "未匹配供应商",
        aw: C.aw >= 0 ? num(r[C.aw]) : null });
    }
    if (!rows.length) return null;
    const catMap = new Map();
    for (const r of rows) {
      const cat = r.category || "未分类";
      if (!catMap.has(cat)) catMap.set(cat, { category: cat, totalSku: 0, shortage: 0, shortageRate: 0, aTotalSku: 0, aShortage: 0, aShortageRate: 0 });
      const c = catMap.get(cat);
      c.totalSku++;
      if (r.isA) c.aTotalSku++;
      if (r.threshold > 0 && r.available < r.threshold) {
        c.shortage++;
        if (r.isA) c.aShortage++;
      }
    }
    const trCategories = [...catMap.values()].map(c => ({ ...c,
      shortageRate: pct(c.shortage, c.totalSku), aShortageRate: pct(c.aShortage, c.aTotalSku) }))
      .sort((a, b) => b.shortage - a.shortage || a.category.localeCompare(b.category, "zh-CN"));
    const trAList = rows.filter(r => r.isA && r.threshold > 0 && r.available < r.threshold)
      .map(r => ({ code: r.code, barcode: r.barcode, name: r.name, category: r.category, dept: r.dept,
        threshold: r.threshold, available: r.available, supplier: r.supplier }))
      .sort((a, b) => a.available - b.available || a.category.localeCompare(b.category));
    const minDeliveryList = rows.filter(r => r.available > 0 && r.available < r.threshold)
      .map(r => ({ code: r.code, barcode: r.barcode, name: r.name, category: r.category, dept: r.dept,
        stock: r.available, minQty: r.threshold, gap: r1(r.threshold - r.available),
        isA: r.isA, supplier: r.supplier }))
      .sort((a, b) => b.gap - a.gap || b.stock - a.stock).map((r, i) => ({ ...r, seq: i + 1 }));
    const shortageList = rows.filter(r => r.threshold > 0 && r.available < r.threshold)
      .map(r => ({ ...r, transit: 0, gyStock: 0, reason: "", arrival: "" }));

    /* 贵阳缺货品类权威来源：核验表《商品档案表》N列“商品部门”（按商品代码/条码匹配），
       兜底底表大类归一化；不可误取《贵阳可用库存》中的“基本单位”列 */
    const gyDept = { byCode: new Map(), byBar: new Map() };
    const shArchive = sheetWithHeader(bundle.modules["order-check"], 0, ["商品档案表", /商品档案表/]);
    if (shArchive) {
      const A = { code: col(shArchive.header, "商品代码", 2), barcode: col(shArchive.header, "商品条码", 1),
        dept: col(shArchive.header, "商品部门", 13) };
      if (A.dept >= 0) for (const r of shArchive.data) {
        const d = text(r[A.dept]); if (!d) continue;
        const c = normCode(r[A.code]), b = normCode(r[A.barcode]);
        if (c && !gyDept.byCode.has(c)) gyDept.byCode.set(c, d);
        if (b && !gyDept.byBar.has(b)) gyDept.byBar.set(b, d);
      }
    }
    const gySnap = sheetWithHeader(bundle.modules["guiyang-stock"], 0, [/贵阳可用库存/, /工作表0/]);
    const gyItems = [];
    if (gySnap) {
      const G = { code: col(gySnap.header, ["商品代码"], 1), name: col(gySnap.header, ["商品名称"], 2),
        barcode: col(gySnap.header, ["商品条码"], 3),
        available: col(gySnap.header, ["可用库存", "可用数量"], 10), threshold: col(gySnap.header, ["配送系数"], 15),
        supplier: col(gySnap.header, ["供应商"], 11), dept: col(gySnap.header, ["商品部门", "大类"], -1),
        abc: col(gySnap.header, ["总部畅销商品", "贵阳ABC分类", "ABC"], -1) };
      if (G.code >= 0 && G.available >= 0) {
        const byCode = new Map(rows.map(r => [r.code, r]));
        const seen = new Set();
        for (const r of gySnap.data) {
          const code = normCode(r[G.code]);
          if (!code || seen.has(code)) continue;
          seen.add(code);
          const meta = byCode.get(code);
          const barcode = G.barcode >= 0 ? text(r[G.barcode]) : "";
          const threshold = G.threshold >= 0 ? num(r[G.threshold]) : (meta?.threshold || 1);
          const rawDept = (G.dept >= 0 ? text(r[G.dept]) : "") || gyDept.byCode.get(code) || gyDept.byBar.get(normCode(barcode)) || "";
          let gyCat = rawDept ? normalizeCategory(rawDept) : "未分类";
          if (gyCat === "未分类" && meta?.category) gyCat = meta.category;
          gyItems.push({ code, name: text(r[G.name]) || meta?.name || code,
            category: refineCategory(gyCat, yStatusOf(yMap, code, barcode)),
            available: num(r[G.available]), threshold: threshold || 1,
            supplier: text(r[G.supplier]) || meta?.supplier || "未匹配供应商",
            isA: G.abc >= 0 ? text(r[G.abc]).charAt(0).toUpperCase() === "A" : !!meta?.isA });
        }
      }
    }
    const gyCatMap = new Map();
    for (const x of gyItems) {
      const cat = x.category || "未分类";
      if (!gyCatMap.has(cat)) gyCatMap.set(cat, { category: cat, totalSku: 0, shortage: 0, shortageRate: 0, aTotalSku: 0, aShortage: 0, aShortageRate: 0 });
      const c = gyCatMap.get(cat);
      c.totalSku++;
      if (x.isA) c.aTotalSku++;
      if (x.available < x.threshold) { c.shortage++; if (x.isA) c.aShortage++; }
    }
    const gyCategories = [...gyCatMap.values()].map(c => ({ ...c,
      shortageRate: pct(c.shortage, c.totalSku), aShortageRate: pct(c.aShortage, c.aTotalSku) }))
      .filter(c => c.shortage > 0).sort((a, b) => b.shortage - a.shortage);
    const gyAList = gyItems.filter(x => x.isA && x.available < x.threshold)
      .map(x => ({ code: x.code, name: x.name, category: x.category, available: x.available, supplier: x.supplier }))
      .sort((a, b) => a.available - b.available);

    const trTotal = trCategories.reduce((s, c) => s + c.shortage, 0);
    const trA = trCategories.reduce((s, c) => s + c.aShortage, 0);
    const trTotalSku = trCategories.reduce((s, c) => s + c.totalSku, 0);
    const trATotalSku = trCategories.reduce((s, c) => s + c.aTotalSku, 0);
    const gyTotal = gyItems.filter(x => x.available < x.threshold).length;
    const gyTotalSku = gyCatMap.size ? [...gyCatMap.values()].reduce((s, c) => s + c.totalSku, 0) : gyItems.length;
    const gyATotalSku = [...gyCatMap.values()].reduce((s, c) => s + c.aTotalSku, 0);

    /* 缺货清单的「在途库存 / 贵阳库存 / 缺货原因 / 到货时间」：
       原口径（lib/shortage-analysis.js）为 在途＝理论大仓库存−当前库存，贵阳库存取贵阳可用库存；
       到货时间优先级：日期审核淘汰 > 批发订单（36小时到货）> 在途（24小时内到货）> 贵阳缺货 > 其他。
       在线合成时这四列曾硬编码为空，导致两列长期空白。 */
    const auditCodes = new Set();
    const auditSh = sheetWithHeader(bundle.modules["guiyang-audit"], 0, [/日期审核淘汰/, /工作表|Sheet/]);
    if (auditSh) {
      const ci = col(auditSh.header, "商品代码", 1);
      if (ci >= 0) for (const r of auditSh.data) { const c = normCode(r[ci]); if (c) auditCodes.add(c); }
    }
    const batchCodes = new Set();
    const batchSh = sheetWithHeader(bundle.modules["wholesale-orders"], 2, [/批发订单明细/, /工作表/]);
    if (batchSh) {
      const ci = col(batchSh.header, "商品代码", 1);
      if (ci >= 0) for (const r of batchSh.data) { const c = normCode(r[ci]); if (c) batchCodes.add(c); }
    }
    const gyStockByCode = new Map();
    for (const x of gyItems) if (!gyStockByCode.has(x.code)) gyStockByCode.set(x.code, x.available);
    const rowByCode = new Map(rows.map(r => [r.code, r]));
    const arrivalOf = (available, transit, gyStock) => available > 0 ? "不缺货"
      : transit > 0 ? "24小时内到货" : gyStock === 0 ? "贵阳缺货" : "其他缺货";
    for (const r of shortageList) {
      const src = rowByCode.get(r.code);
      const awQty = src && src.aw !== null && src.aw !== undefined ? src.aw : 0;
      r.transit = Math.max(0, r1(awQty - r.available));
      r.gyStock = gyStockByCode.has(r.code) ? gyStockByCode.get(r.code) : 0;
      if (auditCodes.has(r.code)) { r.reason = "日期超过允收期"; r.arrival = "日期审核淘汰"; }
      else if (batchCodes.has(r.code)) { r.arrival = "36小时到货"; }
      else r.arrival = arrivalOf(r.available, r.transit, r.gyStock);
    }

    /* 临期 / 滞销 / 促销 / AW 清单：优先从核验表同名 Sheet 读取（列按表头匹配，兜底源表固定列位） */
    const warnRows = (cands, headerRow, mapper) => {
      const sh = sheetWithHeader(bundle.modules["order-check"], headerRow, cands);
      return sh ? sh.data.map((r, i) => mapper(r, sh.header, i)).filter(Boolean) : [];
    };
    /* 上传的核验表本身不含《临期商品预警》《滞销商品预警》Sheet（它们由源数据派生生成），
       因此这两个清单曾恒为空。这里按原模板脚本（build-shortage-template.js）的同一口径，
       从当日库存表 + 日均配送量实时计算，作为同名 Sheet 缺失时的兜底。 */
    const computeWarnings = () => {
      const invSh = sheetWithHeader(bundle.modules["order-check"], 0,
        ["基础数据-当日库存表-日更新", /当日库存表/]);
      if (!invSh) return null;
      const delSh = sheetWithHeader(bundle.modules["order-check"], 0,
        ["基础数据-日均配送量-日更新", /日均配送量/]);
      const IC = { code: col(invSh.header, "商品代码", 8), barcode: col(invSh.header, "商品条码", 10),
        name: col(invSh.header, "商品名称", 9), topCat: col(invSh.header, "顶级大类", 6),
        subCat: col(invSh.header, "商品类别", 12), unit: col(invSh.header, "库存单位", 14),
        qty: col(invSh.header, "库存数量", 15), amount: col(invSh.header, "含税库存金额", 34),
        prod: col(invSh.header, "生产日期", 19), exp: col(invSh.header, "过期日期", 20),
        lastIn: col(invSh.header, "最近收货日期", 37) };
      const delByCode = new Map(), delByBar = new Map();
      if (delSh) {
        const DC = { code: col(delSh.header, "商品代码", 7), barcode: col(delSh.header, "商品条码", 8),
          qty: col(delSh.header, "基本数量", 36) };
        for (const r of delSh.data) {
          const q = num(r[DC.qty]) / 3; /* 源表 90 天配送量折月均 */
          const c = normCode(r[DC.code]), b = normCode(r[DC.barcode]);
          if (c) delByCode.set(c, (delByCode.get(c) || 0) + q);
          if (b) delByBar.set(b, (delByBar.get(b) || 0) + q);
        }
      }
      const expiry = [], slow = [];
      for (const r of invSh.data) {
        const qty = num(r[IC.qty]);
        if (qty <= 0) continue;
        const code = normCode(r[IC.code]), barcode = text(r[IC.barcode]), name = text(r[IC.name]);
        if (!code && !barcode) continue;
        const category = normalizeCategory(r[IC.topCat]), subCategory = text(r[IC.subCat]);
        const unit = text(r[IC.unit]), amount = num(r[IC.amount]);
        const prod = toYmd(r[IC.prod]), exp = toYmd(r[IC.exp]);
        if (prod && exp) {
          const shelf = dayDiff(prod, exp), remain = dayDiff(rowStatDate, exp);
          let type = "";
          if (shelf > 180 && remain <= 60) type = "长保临期";
          else if (shelf > 0 && shelf < 180 && remain <= 45) type = "短保临期";
          if (type) expiry.push({ andeWarning: "", seq: 0, type, category, subCategory, code, barcode, name,
            unit, qty, amount, producedAt: prod, expiredAt: exp, shelfDays: shelf, remainDays: remain });
        }
        const lastIn = toYmd(r[IC.lastIn]);
        if (code && lastIn) {
          const inDays = dayDiff(lastIn, rowStatDate);
          const delivered = Math.round((delByCode.get(code) || delByBar.get(barcode) || 0) * 10000) / 10000;
          if (inDays >= 30 && delivered <= 0) slow.push({ seq: 0, category, subCategory, code, barcode, name,
            unit, qty, amount, lastInbound: lastIn, inDays, delivery30: delivered });
        }
      }
      expiry.sort((a, b) => a.remainDays - b.remainDays || b.amount - a.amount).forEach((r, i) => { r.seq = i + 1; });
      slow.sort((a, b) => b.inDays - a.inDays || b.amount - a.amount).forEach((r, i) => { r.seq = i + 1; });
      return { expiry, slow };
    };
    let expiryList = warnRows([/临期商品预警/], 0, (r, h) => {
      const C = { warn: col(h, "安得是否预警", 0), seq: col(h, "序号", 1), type: col(h, "类型", 2),
        category: col(h, "品类", 3), subCategory: col(h, "商品类别", 4), code: col(h, "商品代码", 5),
        barcode: col(h, "商品条码", 6), name: col(h, "商品名称", 7), unit: col(h, "单位", 8),
        qty: col(h, "数量", 9), amount: col(h, "金额", 10), producedAt: col(h, "生产日期", 11),
        expiredAt: col(h, "过期日期", 12), shelfDays: col(h, "保质期天数", 13), remainDays: col(h, "剩余天数", 14) };
      const name = text(r[C.name]); if (!name) return null;
      return { andeWarning: text(r[C.warn]), seq: r[C.seq], type: text(r[C.type]), category: text(r[C.category]),
        subCategory: text(r[C.subCategory]), code: text(r[C.code]), barcode: text(r[C.barcode]), name,
        unit: text(r[C.unit]), qty: num(r[C.qty]), amount: num(r[C.amount]),
        producedAt: text(r[C.producedAt]), expiredAt: text(r[C.expiredAt]),
        shelfDays: num(r[C.shelfDays]), remainDays: num(r[C.remainDays]) };
    });
    /* 安得是否预警仅由「安得预警」模块 F列货品69码决定：命中返回“是”，否则“否”；
       未上传该模块时回退内置 12.25预警.xlsx 条码集合。 */
    const uploadedAnde = bundle.modules["ande-warning"] ? andeWarningBarcodes(bundle.modules["ande-warning"]) : null;
    const andeSet = uploadedAnde || new Set((base && base.andeWarningBarcodes) || []);
    expiryList.forEach(r => {
      r.andeWarning = andeSet.has(normCode(r.barcode)) ? "是" : "否";
      r.category = refineCategory(r.category, yStatusOf(yMap, r.code, r.barcode));
    });
    let slowList = warnRows([/滞销商品预警/], 0, (r, h) => {
      const C = { seq: col(h, "序号", 0), category: col(h, "品类", 1), subCategory: col(h, "商品类别", 2),
        code: col(h, "商品代码", 3), barcode: col(h, "商品条码", 4), name: col(h, "商品名称", 5),
        unit: col(h, "单位", 6), qty: col(h, "数量", 7), amount: col(h, "金额", 8),
        lastInbound: col(h, "最后入库时间", 9), inDays: col(h, "入库天数", 10), delivery30: col(h, "月均配送数量", 11) };
      const name = text(r[C.name]); if (!name) return null;
      return { seq: r[C.seq], category: text(r[C.category]), subCategory: text(r[C.subCategory]),
        code: text(r[C.code]), barcode: text(r[C.barcode]), name, unit: text(r[C.unit]),
        qty: num(r[C.qty]), amount: num(r[C.amount]),         lastInbound: text(r[C.lastInbound]),
        inDays: num(r[C.inDays]), delivery30: num(r[C.delivery30]) };
    });
    /* 同名预警 Sheet 缺失时改用当日库存表实时计算补位 */
    if (!expiryList.length || !slowList.length) {
      const w = computeWarnings();
      if (w) {
        if (!expiryList.length) {
          expiryList = w.expiry;
          expiryList.forEach(r => {
            r.andeWarning = andeSet.has(normCode(r.barcode)) ? "是" : "否";
            r.category = refineCategory(r.category, yStatusOf(yMap, r.code, r.barcode));
          });
        }
        if (!slowList.length) slowList = w.slow;
      }
    }
    slowList.forEach(r => { r.category = refineCategory(r.category, yStatusOf(yMap, r.code, r.barcode)); });
    /* 促销进度跟进表对应《滞销促销情况-根据促销更新》全部商品（均为需促销处理商品），
       优先按源表与原判定规则实时合成；源表缺失时回退读取同名“促销进度跟进”Sheet */
    const promotionList = buildPromotionFromSource(bundle.modules["order-check"]) || warnRows([/促销进度跟进/], 0, (r, h) => {
      const C = { code: col(h, "商品代码", 1), barcode: col(h, "商品条码", 2),
        name: col(h, "商品名称", 3), spec: col(h, "商品规格", 4), unit: col(h, "单位", 5),
        stopped: col(h, "是否中止", 6), limit: col(h, "促销库存控制上限", 7), delivered: col(h, "已配送出库数量", 8),
        remaining: col(h, "剩余需促销数量", 9), progress: col(h, "促销进展", 10), hasRecord: col(h, "配送记录", 11) };
      const name = text(r[C.name]); if (!name) return null;
      const stopFlag = text(r[C.stopped]), recFlag = text(r[C.hasRecord]);
      return { code: text(r[C.code]), barcode: text(r[C.barcode]), name, spec: text(r[C.spec]), unit: text(r[C.unit]),
        limit: num(r[C.limit]), delivered: num(r[C.delivered]), remaining: num(r[C.remaining]),
        progress: num(r[C.progress]), hasRecord: recFlag === "有" || (!recFlag && num(r[C.progress]) > 0),
        stopped: stopFlag === "是" || stopFlag === "中止" };
    });
    const awList = rows.filter(r => r.aw !== null && r.aw <= 0 && r.isA)
      .map(r => ({ category: r.category, code: r.code, barcode: r.barcode, name: r.name, stock: r.aw, supplier: r.supplier }));
    const awCatMap = new Map();
    for (const r of rows) {
      const cat = r.category || "未分类";
      if (!awCatMap.has(cat)) awCatMap.set(cat, { category: cat, total: 0, shortage: 0, aShortage: 0 });
      const c = awCatMap.get(cat);
      c.total++;
      if (r.aw !== null && r.aw <= 0) { c.shortage++; if (r.isA) c.aShortage++; }
    }
    const awShortage = { total: rows.filter(r => r.aw !== null && r.aw <= 0).length,
      aTotal: awList.length, aSkuTotal: rows.filter(r => r.isA).length,
      categories: [...awCatMap.values()], aList: awList };
    /* 缺货预警的日期必须来自实际使用的核验表文件（文件名含 1226 → 12-26），
       不能写死为「今天」：上传昨日文件时看板仍应显示该文件的数据日期 */
    const shSrc = (bundle.sources || {})["order-check"] || {};
    const shStamps = ["order-check", "guiyang-stock", "guiyang-audit", "wholesale-orders", "goods-summary", "ande-warning"]
      .map(k => (bundle.sources || {})[k]).filter(s => s && s.ts);
    const shStampList = shStamps.map(s => s.uploadedAt || "").filter(Boolean).sort();
    const srcDate = shSrc.dataDate || dateFromTs(shSrc.ts);
    const md = srcDate ? srcDate.slice(5) : toYmd(new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10)).slice(5);
    const date = md.replace(/^0/, "").replace("-0", "-");
    const summary = {
      tongrenTotal: trTotal, tongrenA: trA, tongrenARate: pct(trA, trTotal),
      tongrenTotalSku: trTotalSku, tongrenOverallRate: pct(trTotal, trTotalSku),
      tongrenATotalSku: trATotalSku, tongrenAOverallRate: pct(trA, trATotalSku),
      guiyangTotal: gyTotal, guiyangA: gyAList.length, guiyangARate: pct(gyAList.length, gyTotal),
      guiyangTotalSku: gyTotalSku, guiyangOverallRate: pct(gyTotal, gyTotalSku),
      guiyangATotalSku: gyATotalSku, guiyangAOverallRate: pct(gyAList.length, gyATotalSku),
      matchRate: pct(shortageList.filter(r => gyItems.some(g => g.code === r.code)).length, shortageList.length),
      supplierMatchRate: pct(trAList.filter(r => r.supplier !== "未匹配供应商").length, trAList.length),
      expiryTotal: expiryList.length, expiryLong: expiryList.filter(x => x.type === "长保临期").length,
      expiryShort: expiryList.filter(x => x.type === "短保临期").length,
      slowTotal: slowList.length, promotionTotal: promotionList.length,
      promotionWithRecord: promotionList.filter(x => x.hasRecord).length,
      minDeliveryTotal: minDeliveryList.length,
      awTotal: awShortage.total, awA: awShortage.aTotal,
      awTotalSku: awCatMap.size ? [...awCatMap.values()].reduce((s, c) => s + c.total, 0) : rows.length,
      awOverallRate: pct(awShortage.total, rows.length),
      awASkuTotal: awShortage.aSkuTotal, awAOverallRate: pct(awShortage.aTotal, awShortage.aSkuTotal)
    };
    const dayData = {
      /* 导入时间必须取本次实际使用的源文件上传时间；此前用 stamp() 每次请求都变成“现在”，
         导致缺货页“最后导入”与数据日期对不上 */
      date, importedAt: shStampList.length ? shStampList[shStampList.length - 1] : (bundle.updatedAt || stamp()),
      threshold: 1, summary,
      tongren: { categories: trCategories, aList: trAList },
      guiyang: { categories: gyCategories, aList: gyAList },
      minDelivery: { total: minDeliveryList.length, list: minDeliveryList },
      expiry: { total: expiryList.length, long: summary.expiryLong, short: summary.expiryShort, list: expiryList },
      slow: { total: slowList.length, list: slowList },
      promotion: { total: promotionList.length, withRecord: summary.promotionWithRecord, list: promotionList },
      awShortage, shortageList,
      notes: ["按仓库上传模块实时合成：主仓缺货取底表“当前库存”<“配送系数”，贵阳缺货取《贵阳可用库存》可用数量<配送系数。"]
    };
    return {
      ...base, date, currentDate: date, importedAt: dayData.importedAt,
      updatedAt: shStampList.length ? shStampList[shStampList.length - 1] : (bundle.updatedAt || stamp()),
      sourceTs: shStamps.map(s => s.ts).join(","),
      sourceFiles: shStamps.map(s => s.filename || s.ts),
      statDate: srcDate || base.statDate || "",
      summary,
      tongren: dayData.tongren, guiyang: dayData.guiyang,
      minDelivery: dayData.minDelivery, expiry: dayData.expiry, slow: dayData.slow,
      promotion: dayData.promotion, awShortage, shortageList,
      /* 历史日期一并保留，上传新文件只覆盖对应日期，不清空历史 */
      days: { ...(base.days || {}), [date]: dayData }, notes: dayData.notes
    };
  }

  /* ---------- 按仓库导出：供应商备货表（每供应商独立 xlsx）与预警表 ---------- */
  function warehouseSupplierExport(bundle, supplierData, wanted) {
    const rows = (supplierData?.rows || []).filter(r => !wanted.length || wanted.includes(r.supplier));
    const bySupplier = new Map();
    for (const r of rows) {
      if (!bySupplier.has(r.supplier)) bySupplier.set(r.supplier, []);
      bySupplier.get(r.supplier).push(r);
    }
    const head = ["商品代码", "商品条码", "商品名称", "商品规格", "采购单位", "采购系数", "大类", "月均配送量", "批发端月配送量", "月计划需求量", "供应商"];
    const files = [];
    let i = 1;
    for (const [supplier, list] of bySupplier) {
      const safe = String(supplier).replace(/[\\/?*\[\]:]/g, "_").slice(0, 40) || "供应商";
      files.push({ name: `${String(i++).padStart(3, "0")}_${safe}_${supplierData.asOf || "当日"}_备货需求表.xlsx`,
        data: makeXlsx([head, ...list.map(r => [r.code, r.barcode, r.name, r.spec, r.unit, r.factor, r.category, r.ai, r.aj, r.monthlyPlan, r.supplier])], zipFiles) });
    }
    return { files, asOf: supplierData.asOf || "", basis: supplierData.basis || "", count: bySupplier.size };
  }
  function warehouseWarningExport(shortageData, type) {
    const list = type === "expiry" ? (shortageData?.expiry?.list || []) : (shortageData?.slow?.list || []);
    const head = type === "expiry"
      ? ["安得是否预警", "序号", "类型", "品类", "商品类别", "商品代码", "商品条码", "商品名称", "单位", "数量", "金额", "生产日期", "过期日期", "保质期天数", "剩余天数"]
      : ["序号", "品类", "商品类别", "商品代码", "商品条码", "商品名称", "单位", "数量", "金额", "最后入库时间", "入库天数", "月均配送数量（90天÷3）"];
    const rows = list.map(r => type === "expiry"
      ? [r.andeWarning, r.seq, r.type, r.category, r.subCategory, r.code, r.barcode, r.name, r.unit, r.qty, r.amount, r.producedAt, r.expiredAt, r.shelfDays, r.remainDays]
      : [r.seq, r.category, r.subCategory, r.code, r.barcode, r.name, r.unit, r.qty, r.amount, r.lastInbound, r.inDays, r.delivery30]);
    return makeXlsx([head, ...rows], zipFiles);
  }

  /* 当月新品 / 淘汰商品清单：数据源为核验表《新品明细表》《淘汰明细表》。
     列定位全部按表头文字匹配（两表条码/代码列位不同），未知列才回退到源文件列位；
     缺列时字段返回空串/0，不会整页报错。 */
  function buildProductLifecycle(bundle) {
    const snap = bundle && bundle.modules && bundle.modules["order-check"];
    if (!snap) return null;
    const src = (bundle.sources || {})["order-check"] || {};
    const asOf = dateFromFilename(snap.filename || src.filename, snap.ts || src.ts)
      || toYmd(src.dataDate) || "";
    const pickSheet = (cands) => {
      const rows = findSheet(snap, cands);
      if (!Array.isArray(rows) || !rows.length) return null;
      /* 表头不固定在第 0 行（当前为第 2 行，上方有标题行），按“商品代码/商品名称”探测 */
      let h = -1;
      for (let i = 0; i < Math.min(8, rows.length); i++) {
        const line = (rows[i] || []).map(text);
        if (line.includes("商品代码") || line.includes("商品名称")) { h = i; break; }
      }
      if (h < 0) return null;
      return { header: (rows[h] || []).map(text), data: rows.slice(h + 1) };
    };
    const newSh = pickSheet(["新品明细表", /新品明细/]);
    const elimSh = pickSheet(["淘汰明细表", /淘汰明细/]);
    const build = (sh, spec) => {
      if (!sh) return { list: [], fields: {}, missing: spec.map(s => s.key) };
      const C = {};
      const fields = {};
      for (const item of spec) {
        C[item.key] = col(sh.header, item.labels, item.fallback);
        fields[item.key] = C[item.key] >= 0 ? sh.header[C[item.key]] || item.labels[0] : "";
      }
      const list = [];
      for (const r of sh.data) {
        if (!r || !r.length) continue;
        const code = normCode(r[C.code]), name = text(r[C.name]);
        if (!code && !name) continue;
        const o = {
          seq: list.length + 1,
          topCat: text(r[C.topCat]), subCat: text(r[C.subCat]),
          code, barcode: text(r[C.barcode]), name, spec: text(r[C.spec]),
          unit: text(r[C.unit])
        };
        if (spec.some(s => s.key === "shelfLife")) o.shelfLife = num(r[C.shelfLife]);
        if (spec.some(s => s.key === "deliveryPrice")) o.deliveryPrice = r2(num(r[C.deliveryPrice]));
        if (spec.some(s => s.key === "retailPrice")) o.retailPrice = r2(num(r[C.retailPrice]));
        if (spec.some(s => s.key === "grossRate")) {
          const g = num(r[C.grossRate]);
          /* 源表为小数（0.232），统一换算成百分比；已是百分数（>1）则原样保留 */
          o.grossRate = r1(g > 0 && g <= 1 ? g * 100 : g);
        }
        if (spec.some(s => s.key === "qty")) o.qty = r2(num(r[C.qty]));
        if (spec.some(s => s.key === "amount")) o.amount = r2(num(r[C.amount]));
        if (spec.some(s => s.key === "delivery45")) o.delivery45 = r2(num(r[C.delivery45]));
        list.push(o);
      }
      const missing = spec.filter(s => C[s.key] < 0).map(s => s.key);
      return { list, fields, missing };
    };
    const NEW_SPEC = [
      { key: "topCat", labels: ["部门", "商品大类", "大类"], fallback: 1 },
      { key: "subCat", labels: ["品类", "商品类别", "中类"], fallback: 2 },
      { key: "barcode", labels: ["商品条码", "条码"], fallback: 4 },
      { key: "name", labels: ["商品名称"], fallback: 5 },
      { key: "spec", labels: ["箱规格", "商品规格", "规格"], fallback: 10 },
      { key: "shelfLife", labels: ["保质期", "保质期天数"], fallback: 12 },
      { key: "deliveryPrice", labels: ["配送价"], fallback: 6 },
      { key: "retailPrice", labels: ["零售价"], fallback: 7 },
      { key: "grossRate", labels: ["零售毛利率", "毛利率"], fallback: 14 },
      { key: "code", labels: ["商品代码"], fallback: 15 },
      { key: "qty", labels: ["当前库存数量", "当前库存量", "当前库存"], fallback: 16 },
      { key: "amount", labels: ["库存金额", "当前库存金额"], fallback: 17 },
      { key: "unit", labels: ["库存单位"], fallback: 18 }
    ];
    const ELIM_SPEC = [
      { key: "topCat", labels: ["部门", "商品大类", "大类"], fallback: 1 },
      { key: "subCat", labels: ["品类", "商品类别", "中类"], fallback: 2 },
      { key: "barcode", labels: ["商品条码", "条码"], fallback: 3 },
      { key: "code", labels: ["商品代码"], fallback: 4 },
      { key: "name", labels: ["商品名称"], fallback: 5 },
      { key: "spec", labels: ["箱规", "箱规格", "商品规格", "规格"], fallback: 9 },
      { key: "qty", labels: ["实时库存", "当前库存", "当前库存量"], fallback: 7 },
      { key: "amount", labels: ["库存金额"], fallback: 8 },
      { key: "unit", labels: ["库存单位"], fallback: 10 },
      { key: "delivery45", labels: ["前45天配送量", "前45天配送数量"], fallback: 11 }
    ];
    const np = build(newSh, NEW_SPEC);
    const el = build(elimSh, ELIM_SPEC);
    const catOf = rows => {
      const top = new Map();
      for (const r of rows) {
        if (!r.topCat) continue;
        if (!top.has(r.topCat)) top.set(r.topCat, new Set());
        if (r.subCat) top.get(r.topCat).add(r.subCat);
      }
      return [...top.entries()].map(([name, subs]) => ({ name, subs: [...subs].sort() }))
        .sort((a, b) => a.name.localeCompare(b.name, "zh"));
    };
    return {
      updatedAt: src.uploadedAt || bundle.updatedAt || stamp(), asOf,
      sourceFile: snap.filename || src.filename || "",
      newProducts: { rows: np.list, fields: np.fields, missing: np.missing, categories: catOf(np.list) },
      eliminated: { rows: el.list, fields: el.fields, missing: el.missing, categories: catOf(el.list) },
      warnings: [newSh ? "" : "核验表缺少《新品明细表》", elimSh ? "" : "核验表缺少《淘汰明细表》"].filter(Boolean)
    };
  }

  return {
    MODULE_OF, loadBundle, info, makeXlsx,
    buildSupplierStock, buildDashboard, buildInventory, buildStoreAnalysis, buildShortage, buildProductLifecycle,
    countSupplierPlanRows,
    warehouseSupplierExport, warehouseWarningExport
  };
}
