/* 通道 A 入库核心逻辑（可单测，不直接依赖 EdgeOne Blob）。
 *
 * 职责：规范化 → 校验 → 幂等 → 交给 deps.commit 写快照并切 current → 写运行记录。
 * deps 由 [[default]].js 注入，测试脚本可替换为内存实现，从而在无真实接口/无 Blob 的情况下跑通整条链路。
 */
import { getIngestConfig, ingestStatusOf } from "./_ingest.registry.js";

export class IngestError extends Error {
  constructor(code, message, status = 422, detail = null) {
    super(message);
    this.code = code;
    this.status = status;
    this.detail = detail;
  }
}

/* 北京时间当天 YYYY-MM-DD */
export function todayInShanghai(nowMs = Date.now()) {
  const d = new Date(nowMs + 8 * 3600 * 1000);
  return d.toISOString().slice(0, 10);
}

/* 只接受 YYYY-MM-DD / YYYYMMDD / YYYY-MM（月频） */
export function normalizeDate(v) {
  const s = String(v == null ? "" : v).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  if (/^\d{8}$/.test(s)) return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;
  if (/^\d{4}-\d{2}$/.test(s)) return s;
  throw new IngestError("BAD_DATE", `数据日期格式不合法：${s || "(空)"}（应为 YYYY-MM-DD 或 YYYYMMDD）`, 422);
}

const cellText = v => {
  if (v === null || v === undefined) return "";
  if (typeof v === "number") return Number.isFinite(v) ? String(v) : "";
  if (typeof v === "boolean") return v ? "TRUE" : "FALSE";
  return String(v).trim();
};

/* 归一为二维数组：header + data rows（与现有快照/解析器的 rows 结构一致） */
export function normalizePayload(cfg, body) {
  const b = body || {};
  let sheetName = "", rows = null;

  if (b.sheets && typeof b.sheets === "object" && !Array.isArray(b.sheets)) {
    const names = Object.keys(b.sheets).filter(n => Array.isArray(b.sheets[n]));
    if (!names.length) throw new IngestError("BAD_PAYLOAD", "sheets 里没有任何数组型工作表", 400);
    const want = names.find(n => n === cfg.sheetName) || names.find(n => cfg.sheetName && n.includes(cfg.sheetName));
    if (want) { sheetName = want; rows = b.sheets[want]; }
    else if (names.length === 1) { sheetName = names[0]; rows = b.sheets[names[0]]; }
    else throw new IngestError("AMBIGUOUS_SHEET", `返回了多张表但都不叫「${cfg.sheetName}」：${names.join(" / ")}`, 422, { sheets: names });
  } else if (Array.isArray(b.rows)) {
    sheetName = b.sheetName || cfg.sheetName;
    rows = Array.isArray(b.header) ? [b.header].concat(b.rows) : b.rows;
  } else if (Array.isArray(b.data)) {
    /* 对象数组：用首行对象的键作为表头 */
    sheetName = b.sheetName || cfg.sheetName;
    const keys = Object.keys(b.data[0] || {});
    if (!keys.length) throw new IngestError("BAD_PAYLOAD", "data 为空对象数组，无法推断表头", 400);
    rows = [keys].concat(b.data.map(o => keys.map(k => (o ? o[k] : ""))));
  } else {
    throw new IngestError("BAD_PAYLOAD", "请求体需包含 sheets / rows(+header) / data 之一", 400);
  }

  if (!Array.isArray(rows) || !rows.length) throw new IngestError("BAD_PAYLOAD", "表数据为空", 400);
  /* 乐檬 AGI 的 ABC 等接口返回的是「对象数组」（键名即列名），统一转成 header + 行数组 */
  if (rows[0] && typeof rows[0] === "object" && !Array.isArray(rows[0])) {
    const keys = [];
    for (const o of rows) for (const k of Object.keys(o || {})) if (!keys.includes(k)) keys.push(k);
    if (!keys.length) throw new IngestError("BAD_PAYLOAD", "对象数组里没有任何字段", 400);
    rows = [keys].concat(rows.map(o => keys.map(k => (o ? o[k] : ""))));
  }
  if (!Array.isArray(rows[0])) throw new IngestError("BAD_PAYLOAD", "首行必须是表头数组（或改用 data 对象数组）", 400);

  const grid = rows
    .map(r => (Array.isArray(r) ? r.map(cellText) : []))
    .filter(r => r.length && r.some(c => c !== ""));
  if (grid.length < 2) throw new IngestError("BAD_PAYLOAD", "只有表头没有数据行", 422);

  const header = grid[0];
  const width = header.length;
  const data = grid.slice(1).map(r => {
    const out = r.slice(0, width);
    while (out.length < width) out.push("");
    return out;
  });
  return { sheetName, header, rows: grid, dataRows: data.length };
}

/* 校验：必填列（多选一）、行数下限、日期合法、环比阈值（与上一版比） */
/* 版本所属数据日期：优先 dataDate 元数据；人工上传的历史版本没有该字段，按 ts(YYYYMMDD_HHmmss) 或 uploadedAt 推断月份 */
export function inferVersionDate(cur) {
  if (!cur) return "";
  if (cur.dataDate) return String(cur.dataDate);
  const ts = String(cur.ts || "").match(/^(\d{4})(\d{2})(\d{2})/);
  if (ts) return `${ts[1]}-${ts[2]}-${ts[3]}`;
  const up = String(cur.uploadedAt || "").match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (up) return `${up[1]}-${up[2]}-${up[3]}`;
  return "";
}

export function validateDataset(cfg, norm, ctx) {
  const warnings = [];
  const { dataDate, prevRowCount, nowMs } = ctx || {};

  const missing = [];
  for (const group of cfg.requiredColumns || []) {
    const hit = group.some(name => norm.header.includes(name));
    if (!hit) missing.push(group.join(" / "));
  }
  if (missing.length)
    throw new IngestError("MISSING_COLUMN", `缺少必填列：${missing.join("；")}`, 422,
      { missing, header: norm.header.slice(0, 30) });

  if (norm.dataRows < cfg.minRows)
    throw new IngestError("TOO_FEW_ROWS", `数据行数 ${norm.dataRows} 低于下限 ${cfg.minRows}`, 422,
      { rowCount: norm.dataRows, minRows: cfg.minRows });

  const today = todayInShanghai(nowMs);
  const monthly = cfg.dateField === "month";
  if (monthly) {
    if (!/^\d{4}-\d{2}$/.test(dataDate))
      throw new IngestError("BAD_DATE", `月频模块的数据日期应为 YYYY-MM：${dataDate}`, 422);
    const [y, m] = dataDate.split("-").map(Number);
    const [ty, tm] = today.split("-").map(Number);
    if (y * 12 + m > ty * 12 + tm) throw new IngestError("BAD_DATE", `数据月份不能晚于本月：${dataDate}`, 422);
  } else {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dataDate))
      throw new IngestError("BAD_DATE", `数据日期应为 YYYY-MM-DD：${dataDate}`, 422);
    if (dataDate > today) throw new IngestError("BAD_DATE", `数据日期不能晚于今天：${dataDate} > ${today}`, 422);
    const ageDays = Math.round((Date.parse(today) - Date.parse(dataDate)) / 86400000);
    if (ageDays > 10) throw new IngestError("BAD_DATE", `数据日期过旧：${dataDate}（距今 ${ageDays} 天）`, 422);
  }

  /* 环比闸门只对「同一统计周期」生效（日频为本月累计，跨月后行数会回到月初水平，不能拿上月全月做基数）：
     - 同一自然月内：行数骤降超过 rejectDelta 判定为取数不完整 → 拒绝切版本；
       行数增长（月累计随日期递增）或小幅下降只告警，不拦截。
     - 跨月：跳过行数环比，仅告警提示新周期。
     - 上一版缺少数据日期（历史人工上传未带 dataDate）：无法判断周期，跳过环比并告警，
       避免月末人工版本在跨月首日被误判同月而拒绝自动同步。 */
  const prev = Number(prevRowCount) || 0;
  const curPeriod = String(dataDate || "").slice(0, 7);
  const prevDataDate = ctx.previous && ctx.previous.dataDate ? ctx.previous.dataDate : ctx.prevDataDate;
  const prevPeriod = String(prevDataDate || "").slice(0, 7);
  const newPeriod = !!prevPeriod && prevPeriod !== curPeriod;
  if (prev >= (cfg.minRows || 1)) {
    if (!prevPeriod) {
      warnings.push(`上一版缺少数据日期，无法判断统计周期，跳过行数环比（上一版 ${prev} 行 → 本次 ${norm.dataRows} 行）`);
    } else if (newPeriod) {
      warnings.push(`跨月新周期（上一版 ${prevDataDate} → 本版 ${dataDate}），跳过行数环比`);
    } else {
      const diff = norm.dataRows - prev;
      const ratio = Math.abs(diff) / prev;
      if (diff < 0 && ratio > (cfg.rejectDelta || 0.6))
        throw new IngestError("ROW_DELTA_REJECT",
          `数据行数骤降：上一版 ${prev} → 本次 ${norm.dataRows}（-${(ratio * 100).toFixed(1)}% > ${Math.round((cfg.rejectDelta || 0.6) * 100)}%），已拒绝切版本`,
          422, { prevRowCount: prev, rowCount: norm.dataRows, ratio });
      if (ratio > (cfg.warnDelta || 0.3))
        warnings.push(`行数变化 ${diff >= 0 ? "+" : "-"}${(ratio * 100).toFixed(1)}%：${prev} → ${norm.dataRows}${diff > 0 ? "（月累计增长，允许入库）" : ""}`);
    }
  }
  return { warnings, today };
}

/* sha256（Workers 与 Node 18+ 均有 globalThis.crypto.subtle）；不可用时退化为稳定字符串哈希 */
export async function contentHash(obj) {
  const text = JSON.stringify(obj);
  try {
    const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
    return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, "0")).join("");
  } catch (_) {
    let h1 = 0x811c9dc5, h2 = 0x01000193;
    for (let i = 0; i < text.length; i++) {
      const c = text.charCodeAt(i);
      h1 = (h1 ^ c) * 16777619 >>> 0;
      h2 = (h2 + c * (i + 7)) >>> 0;
    }
    return "fnv-" + h1.toString(16).padStart(8, "0") + h2.toString(16).padStart(8, "0") + "-" + text.length;
  }
}

/* 运行记录：保留最近 max 条（新在前） */
export function appendRun(runs, rec, max = 90) {
  const list = Array.isArray(runs) ? runs.slice() : [];
  list.unshift(rec);
  return list.slice(0, max);
}

/* 主流程：payload + deps → 结果对象（永不抛出，失败也写运行记录）
   configOverride 仅用于单测/演示：注入一份「已接入」的配置，跳过注册表的占位检查。 */
export async function runIngest({ payload, warehouse, deps, configOverride }) {
  const t0 = deps.now ? deps.now() : Date.now();
  const b = payload || {};
  const moduleKey = String(b.module || "").trim();
  const base = { channel: "A", module: moduleKey, warehouse, at: deps.stamp ? deps.stamp() : new Date(t0).toISOString() };
  let rec = { ...base, result: "failed", rows: 0, durationMs: 0, error: "" };

  try {
    const cfg = configOverride || getIngestConfig(moduleKey);
    if (!cfg) throw new IngestError("UNKNOWN_MODULE", `未登记的数据模块：${moduleKey}`, 404);
    if (!configOverride) {
      const st = ingestStatusOf(moduleKey);
      /* force 仅用于授权调用方按需试取已实现取数器的暂缓模块；仍受必填列/行数/日期/环比闸门保护 */
      if (st.status === "deferred" && !b.force) throw new IngestError("DEFERRED", `${cfg.name} 本轮不接入：${st.reason}`, 409);
      if (st.status !== "ready" && st.status !== "deferred") throw new IngestError("NOT_CONNECTED", `${cfg.name} 尚未接入：${st.reason}`, 409);
    }
    if (b.warehouse && b.warehouse !== warehouse) throw new IngestError("BAD_WAREHOUSE", "请求体与查询参数的仓库不一致", 400);

    const dataDate = normalizeDate(b.dataDate || b.date);
    const norm = normalizePayload(cfg, b);
    const hash = await contentHash({ module: moduleKey, sheet: norm.sheetName, dataDate, rows: norm.rows });

    const mf = await deps.getManifest(warehouse);
    const cur = (mf && mf.modules && mf.modules[moduleKey] && mf.modules[moduleKey].current) || null;
    const { warnings } = validateDataset(cfg, norm, {
      dataDate, prevRowCount: cur ? cur.rowCount : 0, prevDataDate: cur ? inferVersionDate(cur) : "", nowMs: t0
    });

    rec = { ...base, dataDate, rows: norm.dataRows, sheetName: norm.sheetName, contentHash: hash,
      result: "updated", durationMs: 0, error: "", warnings };

    if (cur && cur.contentHash === hash && cur.dataDate === dataDate && /^\d{8}_\d{6}(_\d+)?$/.test(String(cur.ts || ""))) {
      rec.result = "skipped";
      rec.durationMs = (deps.now ? deps.now() : Date.now()) - t0;
      await deps.appendRun(warehouse, rec).catch(() => {});
      return { ok: true, result: "skipped", module: moduleKey, dataDate, rowCount: norm.dataRows,
        contentHash: hash, ts: cur.ts, message: "内容与当前版本一致，已跳过（未产生新版本）" };
    }

    if (b.dryRun) {
      rec.result = "dry-run";
      rec.durationMs = (deps.now ? deps.now() : Date.now()) - t0;
      await deps.appendRun(warehouse, rec).catch(() => {});
      return { ok: true, result: "dry-run", module: moduleKey, dataDate, rowCount: norm.dataRows, contentHash: hash,
        message: "校验通过，未写入（dryRun）" };
    }

    /* 版本 ts 必须与人工上传一致（YYYYMMDD_HHmmss）：_warehouse.js 的 loadBundle 用 ts 前 8 位判定「当日版本」并优先选用，
       若用可读时间格式（2026-12-31 17:36）会被排除在当日版本之外，看板会回退到旧的人工上传版本 */
    const ts = deps.nextTs ? deps.nextTs() : (deps.stamp ? deps.stamp() : String(t0));
    /* 表头行号：_warehouse.js 按固定行号取表头（dept-summary / store-business-daily / store-goods / abc-analysis 均为第 2 行，
       0 基索引 2）。接口数据只有表头 + 数据，需按 cfg.headerRow 补前置说明行，快照结构才与人工上传的源表一致。 */
    const headerRow = Math.max(0, Math.min(8, Number(cfg.headerRow) || 0));
    const preamble = [];
    if (headerRow > 0) {
      const given = Array.isArray(b.preamble) ? b.preamble : [];
      for (let i = 0; i < headerRow; i++) {
        const r = given[i];
        preamble.push(Array.isArray(r) ? r.map(cellText) : (r === undefined || r === null ? [] : [cellText(r)]));
      }
    }
    const sheetRows = preamble.concat(norm.rows);
    const snapshot = {
      ts, warehouse, module: moduleKey, dataDate, contentHash,
      filename: b.filename || `ingest-${moduleKey}-${dataDate}.json`,
      uploadedAt: new Date(t0 + 8 * 3600 * 1000).toISOString().replace("T", " ").slice(0, 19),
      uploadedBy: "ingest",
      source: { channel: "A", abilityCode: cfg.abilityCode, via: b.source || "api" },
      /* 快照声明行数 = sheet 实际数组长度（前置行 + 表头 + 数据），用于回读严格比对；
         清单（manifest）里的 rowCount 仍是数据行数 norm.dataRows，供环比校验使用 */
      rowCount: sheetRows.length,
      sheetNames: [norm.sheetName],
      sheets: { [norm.sheetName]: sheetRows }
    };
    const committed = await deps.commit(warehouse, moduleKey, ts, snapshot, {
      rowCount: norm.dataRows, filename: snapshot.filename, dataDate, contentHash: hash, uploadedBy: "ingest"
    });
    rec.ts = committed && committed.ts || ts;
    rec.result = "updated";
    rec.durationMs = (deps.now ? deps.now() : Date.now()) - t0;
    await deps.appendRun(warehouse, rec).catch(() => {});
    return { ok: true, result: "updated", module: moduleKey, dataDate, rowCount: norm.dataRows,
      contentHash: hash, ts: rec.ts, warnings,
      message: `已更新 ${cfg.name}（${dataDate}，${norm.dataRows} 行），当前版本 ${rec.ts}` };
  } catch (e) {
    const err = e instanceof IngestError ? e : new IngestError("INTERNAL", String((e && e.message) || e), 500);
    rec.result = "failed";
    rec.error = err.message;
    rec.code = err.code;
    rec.durationMs = (deps.now ? deps.now() : Date.now()) - t0;
    try { await deps.appendRun(warehouse, rec); } catch (_) {}
    try { if (deps.notify) await deps.notify(`[云聚仓看板] 自动更新失败 · ${moduleKey || "(无模块)"} · ${err.message}`); } catch (_) {}
    return { ok: false, code: err.code, status: err.status, error: err.message, detail: err.detail,
      module: moduleKey, durationMs: rec.durationMs };
  }
}

/* 把 AGI 返回体解析成统一的 sheets 结构（供 /api/ingest/pull 复用；形状不确定时明确报错，不硬猜） */
export function extractSheets(cfg, raw) {
  if (!raw || typeof raw !== "object")
    throw new IngestError("UNSUPPORTED_SHAPE", "接口返回不是对象", 502);
  if (raw.sheets && typeof raw.sheets === "object" && !Array.isArray(raw.sheets))
    return { sheets: raw.sheets };
  if (Array.isArray(raw.rows) || Array.isArray(raw.data) || Array.isArray(raw.records))
    return { rows: raw.rows || raw.data || raw.records, header: raw.header };
  if (raw.content || raw.fileUrl || raw.url)
    throw new IngestError("UNSUPPORTED_SHAPE",
      "接口返回的是文件内容/下载链接；通道 A 需要结构化行数据，请让 AGI 侧直接返回 sheets/rows/data",
      502, { keys: Object.keys(raw) });
  throw new IngestError("UNSUPPORTED_SHAPE", `无法识别的返回结构：${Object.keys(raw).slice(0, 10).join(",")}`, 502);
}
