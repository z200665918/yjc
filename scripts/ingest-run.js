/* 通道 A 触发脚本：按模块逐个调用已部署的看板服务端拉取/入库接口。
 * 用法（GitHub Actions 或本地）：
 *   BASE_URL=https://yjc.bot.cd INGEST_TOKEN=xxx WAREHOUSE=tongren [DATE=2026-12-31] [MODULE=dept-summary] node scripts/ingest-run.js
 * 说明：
 *   1) 本脚本不直接连乐檬，乐檬令牌只存在于服务端（EdgeOne 环境变量 LEMON_AGI_TOKEN）；
 *      本脚本只持有 INGEST_TOKEN（仅能调用 /api/ingest/*）。
 *   2) 逐个模块单独请求，避免把大模块（门店商品汇总约 5.5 万行）与其他模块挤在同一次云函数调用里超时。
 *   3) 服务端需配置环境变量 INGEST_TOKEN；未配置时只能在网页「数据上传与历史」用管理员账号点击「从乐檬AGI同步」。
 */
const BASE_URL = String(process.env.BASE_URL || process.env.DASHBOARD_BASE_URL || "").replace(/\/+$/, "");
const TOKEN = String(process.env.INGEST_TOKEN || "");
const WAREHOUSE = process.env.WAREHOUSE || "tongren";
const DATE = process.env.DATE || "";
const MODULE = process.env.MODULE || "";

if (!BASE_URL || !TOKEN) {
  console.error("缺少 BASE_URL 或 INGEST_TOKEN 环境变量");
  process.exit(2);
}

const headers = { "Content-Type": "application/json", "X-Ingest-Token": TOKEN };

async function call(path, init) {
  const res = await fetch(BASE_URL + path, init);
  const text = await res.text();
  let body;
  try { body = JSON.parse(text); } catch (_) { body = { raw: text.slice(0, 400) }; }
  return { status: res.status, body };
}

(async () => {
  const st = await call(`/api/ingest/modules`, { headers });
  if (st.status !== 200) {
    console.error("查询模块状态失败：", st.status, JSON.stringify(st.body));
    process.exit(1);
  }
  console.log("接入状态：", JSON.stringify(st.body.summary));
  const ready = (st.body.modules || []).filter(m => m.status === "ready");
  console.log("已接入模块：", ready.length ? ready.map(m => m.key).join(", ") : "(无)");
  if (!ready.length) process.exit(0);

  let targets = ready.map(m => m.key);
  if (MODULE) {
    if (!targets.includes(MODULE)) {
      console.error(`模块 ${MODULE} 未接入 AGI 自动取数；可选：${targets.join(", ")}`);
      process.exit(2);
    }
    targets = [MODULE];
  }
  /* 轻量模块先跑，门店商品汇总（约 5.5 万行）放最后 */
  targets.sort((a, b) => (a === "store-goods" ? 1 : 0) - (b === "store-goods" ? 1 : 0));

  const results = [];
  for (const key of targets) {
    const payload = { warehouse: WAREHOUSE, module: key };
    if (DATE) payload.date = DATE;
    const t0 = Date.now();
    const run = await call(`/api/ingest/pull`, { method: "POST", headers, body: JSON.stringify(payload) });
    const r = ((run.body && run.body.results) || [])[0] || {};
    const line = {
      module: key,
      http: run.status,
      status: r.status || (run.status === 200 ? "unknown" : "failed"),
      rows: r.rowCount,
      dataDate: r.dataDate,
      ts: r.ts,
      code: r.code,
      error: r.error || (run.status === 200 ? "" : (run.body && (run.body.error || run.body.raw)) || ""),
      ms: Date.now() - t0
    };
    results.push(line);
    console.log(JSON.stringify(line));
  }

  const bad = results.filter(r => r.status === "failed");
  if (bad.length) {
    console.error(`有 ${bad.length} 个模块失败：` + bad.map(b => `${b.module}:${b.code || ""}${b.error || ""}`).join(" | "));
    process.exit(1);
  }
  process.exit(0);
})().catch(e => { console.error("运行异常：", e); process.exit(1); });
