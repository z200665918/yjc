/* 通道 A 触发脚本：按模块逐个调用已部署的看板服务端拉取/入库接口。
 * 用法（GitHub Actions 或本地）：
 *   BASE_URL=https://yjc.bot.cd INGEST_TOKEN=xxx WAREHOUSE=tongren [DATE=2026-12-31] [MODULE=dept-summary] node scripts/ingest-run.js
 * 鉴权二选一：
 *   1) INGEST_TOKEN（推荐）：需与站点的 EdgeOne 环境变量 INGEST_TOKEN 一致，请求头 X-Ingest-Token；
 *   2) INGEST_USER / INGEST_PASS（管理员账号，如 yjccg）：调用 POST /api/login 换取会话令牌后走 Authorization: Bearer；
 *      站点未配置 INGEST_TOKEN 时，第 2 种方式可直接触发自动更新（与页面「从乐檬AGI同步」同一权限）。
 * 说明：
 *   1) 本脚本不直接连乐檬，乐檬令牌只存在于服务端（EdgeOne 环境变量 LEMON_AGI_TOKEN）；
 *      本脚本只持有入库令牌 / 管理员账号（仅能调用 /api/ingest/*）。
 *   2) 逐个模块单独请求，避免把大模块（门店商品汇总约 5.5 万行）与其他模块挤在同一次云函数调用里超时。
 *   3) 每个模块失败自动重试 1 次（退避 5s）；单个模块失败不影响其它模块，最终只要有失败即退出码 1。
 *   4) 若存在 GITHUB_STEP_SUMMARY 环境变量，会追加一份 Markdown 运行摘要。
 */
const BASE_URL = String(process.env.BASE_URL || process.env.DASHBOARD_BASE_URL || "https://yjc.bot.cd").replace(/\/+$/, "");
const TOKEN = String(process.env.INGEST_TOKEN || "").trim();
const USER = String(process.env.INGEST_USER || process.env.DASHBOARD_USER || "").trim();
const PASS = String(process.env.INGEST_PASS || process.env.DASHBOARD_PASS || "");
const WAREHOUSE = process.env.WAREHOUSE || "tongren";
const DATE = String(process.env.DATE || "").trim();
const MODULE = String(process.env.MODULE || "").trim();
const FORCE = /^(1|true|yes)$/i.test(String(process.env.FORCE || "").trim());
const DRY_RUN = /^(1|true|yes)$/i.test(String(process.env.DRY_RUN || "").trim());
const LIVE_ONLY = /^(1|true|yes)$/i.test(String(process.env.LIVE_ONLY || "").trim());
const LIVE = String(process.env.LIVE || "1").trim() !== "0";
const RETRIES = Math.max(0, Math.min(3, Number(process.env.RETRIES != null ? process.env.RETRIES : 1)));

const sleep = ms => new Promise(r => setTimeout(r, ms));

if (!TOKEN && !(USER && PASS)) {
  console.error("缺少鉴权配置：请设置 INGEST_TOKEN，或设置管理员账号 INGEST_USER / INGEST_PASS");
  process.exit(2);
}

const headers = { "Content-Type": "application/json" };

async function call(path, init = {}, timeoutMs = 180000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(BASE_URL + path, { ...init, headers: { ...headers, ...(init.headers || {}) }, signal: ctrl.signal });
    const text = await res.text();
    let body;
    try { body = JSON.parse(text); } catch (_) { body = { raw: text.slice(0, 400) }; }
    return { status: res.status, body };
  } catch (e) {
    return { status: 0, body: { error: e && e.name === "AbortError" ? `请求超时（${Math.round(timeoutMs / 1000)}s）` : String((e && e.message) || e) } };
  } finally {
    clearTimeout(timer);
  }
}

async function authenticate() {
  if (TOKEN) {
    headers["X-Ingest-Token"] = TOKEN;
    return "X-Ingest-Token";
  }
  const r = await call("/api/login", {
    method: "POST",
    body: JSON.stringify({ username: USER, password: PASS })
  }, 30000);
  if (r.status !== 200 || !r.body || !r.body.token) {
    console.error("管理员登录失败：", r.status, JSON.stringify(r.body).slice(0, 300));
    process.exit(1);
  }
  headers["Authorization"] = `Bearer ${r.body.token}`;
  return `管理员登录（${USER}）`;
}

function retryable(r) {
  if (!r) return true;
  if (r.status === 0 || r.status === 429 || r.status >= 500) return true;
  return false;
}

async function pullModule(key) {
  const payload = { warehouse: WAREHOUSE, module: key };
  if (DATE) payload.date = DATE;
  if (FORCE) payload.force = true;
  if (DRY_RUN) payload.dryRun = true;
  const t0 = Date.now();
  let last = null;
  for (let attempt = 0; attempt <= RETRIES; attempt++) {
    const run = await call("/api/ingest/pull", { method: "POST", body: JSON.stringify(payload) }, 200000);
    const r = ((run.body && run.body.results) || [])[0] || {};
    last = {
      module: key,
      http: run.status,
      status: r.status || (run.status === 200 ? "unknown" : "failed"),
      rows: r.rowCount,
      dataDate: r.dataDate,
      ts: r.ts,
      code: r.code,
      error: r.error || r.reason || (run.status === 200 ? "" : (run.body && (run.body.error || run.body.raw)) || ""),
      warnings: r.warnings || [],
      ms: Date.now() - t0
    };
    if (last.status !== "failed" || !retryable(run) || attempt === RETRIES) break;
    console.log(`  ${key} 第 ${attempt + 1} 次失败（${last.error || last.http}），${5 * (attempt + 1)}s 后重试…`);
    await sleep(5000 * (attempt + 1));
  }
  return last;
}

/* 通道 C：实时经营报表刷新（独立于 13 张源表快照） */
async function pullLive() {
  const payload = { warehouse: WAREHOUSE };
  if (DATE) payload.date = DATE;
  if (DRY_RUN) payload.dryRun = true;
  const t0 = Date.now();
  let last = null;
  for (let attempt = 0; attempt <= RETRIES; attempt++) {
    const run = await call("/api/live/pull", { method: "POST", body: JSON.stringify(payload) }, 200000);
    const b = (run.body && typeof run.body === "object") ? run.body : {};
    last = {
      module: "live-reports",
      http: run.status,
      status: run.status === 200 && b.ok !== false ? "updated" : "failed",
      rows: b.sections ? Object.values(b.sections).reduce((a, s) => a + (Number(s.rows) || 0), 0) : undefined,
      dataDate: b.dataDate,
      code: b.code,
      error: b.error || (Array.isArray(b.errors) && b.errors.length ? b.errors.map(e => `${e.key}:${e.error}`).join("；") : ""),
      ms: Date.now() - t0
    };
    if (last.status !== "failed" || !retryable(run) || attempt === RETRIES) break;
    console.log(`  live-reports 第 ${attempt + 1} 次失败（${last.error || last.http}），${5 * (attempt + 1)}s 后重试…`);
    await sleep(5000 * (attempt + 1));
  }
  return last;
}

async function writeSummary(rows, authMode) {
  const out = process.env.GITHUB_STEP_SUMMARY;
  if (!out) return;
  const lines = [];
  lines.push("## 乐檬 AGI 自动更新运行摘要", "");
  lines.push(`- 站点：${BASE_URL}`);
  lines.push(`- 仓库：${WAREHOUSE} · 数据日期：${DATE || "今天"} · 鉴权：${authMode}`);
  lines.push(`- 时间：${new Date().toISOString()}`, "");
  lines.push("| 模块 | 状态 | 数据日期 | 行数 | 版本 | 耗时 | 说明 |", "| --- | --- | --- | --- | --- | --- | --- |");
  for (const r of rows) {
    const label = r.status === "updated" ? "已更新" : (r.status === "skipped" ? "跳过(内容未变)" : (r.status === "failed" ? "失败" : r.status));
    const note = r.error ? String(r.error).replace(/\|/g, "/").replace(/\n/g, " ").slice(0, 160) : (r.warnings && r.warnings.length ? r.warnings.join("；").slice(0, 160) : "");
    lines.push(`| ${r.module} | ${label}${r.code ? " (" + r.code + ")" : ""} | ${r.dataDate || "-"} | ${r.rows != null ? r.rows : "-"} | ${r.ts || "-"} | ${r.ms}ms | ${note} |`);
  }
  const fs = require("fs");
  try { fs.appendFileSync(out, lines.join("\n") + "\n"); } catch (_) {}
}

(async () => {
  const authMode = await authenticate();
  console.log(`站点 ${BASE_URL} · 仓库 ${WAREHOUSE} · 鉴权 ${authMode}`);

  if (LIVE_ONLY) {
    const r = await pullLive();
    await writeSummary([r], authMode);
    console.log(JSON.stringify(r));
    if (r.status === "failed") { console.error(`实时经营报表刷新失败：${r.code || ""} ${r.error || ""}`); process.exit(1); }
    process.exit(0);
  }

  const st = await call("/api/ingest/modules", {}, 30000);
  if (st.status !== 200 || !st.body || !st.body.ok) {
    console.error("查询模块状态失败：", st.status, JSON.stringify(st.body).slice(0, 400));
    process.exit(1);
  }
  console.log("接入状态：", JSON.stringify(st.body.summary));
  const allMods = st.body.modules || [];
  const ready = allMods.filter(m => m.status === "ready");
  console.log("已接入模块：", ready.length ? ready.map(m => m.key).join(", ") : "(无)");
  if (!ready.length && !MODULE) process.exit(0);

  let targets = ready.map(m => m.key);
  if (MODULE) {
    const m = allMods.find(x => x.key === MODULE);
    if (!m) {
      console.error(`未知模块 ${MODULE}；可选：${allMods.map(x => x.key).join(", ")}`);
      process.exit(2);
    }
    if (m.status !== "ready" && !FORCE) {
      console.error(`模块 ${MODULE} 当前状态为 ${m.status}（${m.reason || "未接入"}）；如确需试取请加 FORCE=1`);
      process.exit(2);
    }
    targets = [MODULE];
  }
  /* 轻量模块先跑，门店商品汇总（约 5.5 万行）放最后 */
  targets.sort((a, b) => (a === "store-goods" ? 1 : 0) - (b === "store-goods" ? 1 : 0));

  const results = [];
  for (const key of targets) {
    const line = await pullModule(key);
    results.push(line);
    console.log(JSON.stringify(line));
  }
  if (!MODULE && LIVE) {
    const line = await pullLive();
    results.push(line);
    console.log(JSON.stringify(line));
  }
  await writeSummary(results, authMode);

  const bad = results.filter(r => r.status === "failed");
  const skipped = results.filter(r => r.status === "skipped").length;
  const updated = results.filter(r => r.status === "updated").length;
  console.log(`汇总：更新 ${updated} 个，跳过 ${skipped} 个，失败 ${bad.length} 个`);
  if (bad.length) {
    console.error(`有 ${bad.length} 个模块失败：` + bad.map(b => `${b.module}:${b.code || ""}${b.error || ""}`).join(" | "));
    process.exit(1);
  }
  process.exit(0);
})().catch(e => { console.error("运行异常：", e); process.exit(1); });
