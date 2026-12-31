/* 通道 A 触发脚本：调用部署好的看板服务端拉取/入库接口。
 * 用法（GitHub Actions 或本地）：
 *   BASE_URL=https://<你的域名> INGEST_TOKEN=xxx WAREHOUSE=tongren [DATE=2026-12-31] [MODULE=region-stock] node scripts/ingest-run.js
 * 说明：不直接连乐檬，令牌只存在于服务端；本脚本只持有 INGEST_TOKEN（仅能调用 /api/ingest/*）。
 */
const BASE_URL = String(process.env.BASE_URL || "").replace(/\/+$/, "");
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
  const ready = (st.body.modules || []).filter(m => m.status === "ready").map(m => m.key);
  console.log("已接入模块：", ready.length ? ready.join(", ") : "(无，请先在 _ingest.registry.js 补齐 ability_code)");

  const payload = { warehouse: WAREHOUSE };
  if (DATE) payload.date = DATE;
  if (MODULE) payload.module = MODULE;

  const run = await call(`/api/ingest/pull`, { method: "POST", headers, body: JSON.stringify(payload) });
  console.log("拉取结果：", run.status, JSON.stringify(run.body, null, 2));

  const results = (run.body && run.body.results) || [];
  const bad = results.filter(r => r.status === "failed");
  if (run.status !== 200 || bad.length) {
    console.error(`有 ${bad.length} 个模块失败：` + bad.map(b => `${b.module}:${b.code || ""}${b.error || ""}`).join(" | "));
    process.exit(1);
  }
  process.exit(0);
})().catch(e => { console.error("运行异常：", e); process.exit(1); });
