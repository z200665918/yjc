/* 本地预览服务器：静态托管 index.html + 用本地 data/store 快照合成 /api 数据
   用途：本地改造页面时可视化校验（审美与数据），不参与线上部署。
   运行：node --experimental-default-type=module scripts/preview-server.js  （默认端口 3100） */
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { createWarehouseData } from "../cloud-functions/api/_warehouse.js";
import { agiConfigured, agiSearch, agiDocument, agiInvoke } from "../cloud-functions/api/_lemon-agi.js";

const ROOT = process.cwd();
const PORT = Number(process.env.PORT || 3100);
const STORE_ROOT = path.join(ROOT, "data", "store");

/* 本地预览读取项目根目录 .env.local（如 LEMON_AGI_TOKEN=pt_xxx），仅用于本机联调，不进入构建产物 */
(function loadEnvLocal() {
  const file = path.join(ROOT, ".env.local");
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (!m) continue;
    let v = m[2];
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    if (process.env[m[1]] === undefined) process.env[m[1]] = v;
  }
})();

function readLocal(p) {
  const rel = String(p || "").replace(/^data\/store\//, "");
  const file = path.join(STORE_ROOT, rel);
  if (!fs.existsSync(file)) return null;
  let obj = JSON.parse(fs.readFileSync(file, "utf8"));
  const count = obj._snapshotGzipParts || obj._snapshotParts;
  if (Number.isInteger(count) && count >= 1) {
    const base = file.replace(/\.json$/, "");
    const isGz = !!obj._snapshotGzipParts;
    const parts = [];
    for (let i = 0; i < count; i++) {
      const f = `${base}.p${i}.${isGz ? "gz" : "json"}`;
      if (!fs.existsSync(f)) throw new Error("分片缺失 " + f);
      parts.push(fs.readFileSync(f));
    }
    const raw = Buffer.concat(parts);
    let text, err;
    const attempts = [
      () => zlib.gunzipSync(raw).toString("utf8"),
      () => zlib.gunzipSync(Buffer.from(parts.map(p => p.toString("utf8").replace(/\s+/g, "")).join(""), "base64")).toString("utf8"),
      () => parts.map(p => zlib.gunzipSync(p, { finishFlush: zlib.constants.Z_SYNC_FLUSH }).toString("utf8")).join("")
    ];
    for (const a of attempts) { try { text = a(); err = null; break; } catch (e) { err = e; } }
    if (err) throw new Error("解压失败 " + err.message);
    obj = JSON.parse(text);
  }
  return obj;
}
async function ghGetFile(p) { return readLocal(p); }
function zipFiles() { return Buffer.alloc(0); }

const wd = createWarehouseData({ ghGetFile, zipFiles });
const readJson = (p) => JSON.parse(fs.readFileSync(path.join(ROOT, p), "utf8"));
const seed = readJson("data/seed.json");
const shortageBase = readJson("data/shortage.json");
const invBase = readJson("data/inventory-analysis.json");
const storeBase = readJson("data/store-analysis.json");

async function dataset(wh, kind) {
  const base = kind === "dashboard" ? seed
    : kind === "shortage" ? shortageBase
      : kind === "inventory-analysis" ? invBase
        : kind === "store-analysis" ? storeBase : {};
  const keys = kind === "store-analysis"
    ? [...new Set([...wd.MODULE_OF["store-analysis"], ...wd.MODULE_OF["dashboard"], ...wd.MODULE_OF["inventory-analysis"]])]
    : (wd.MODULE_OF[kind] || []);
  let mf = null;
  try { mf = await ghGetFile(`data/store/${wh}/manifest.json`); } catch (_) { mf = null; }
  let bundle = null;
  try { bundle = await wd.loadBundle(wh, keys, mf); }
  catch (e) { return { data: base, meta: { warehouse: wh, source: "builtin", error: e.message } }; }
  const meta = { ...wd.info(bundle, kind), derived: false };
  if (!bundle.hasUploads) return { data: base, meta };
  let derived = null;
  try {
    if (kind === "dashboard") derived = wd.buildDashboard(bundle, base);
    else if (kind === "supplier-stock") derived = wd.buildSupplierStock(bundle, base);
    else if (kind === "inventory-analysis") derived = wd.buildInventory(bundle, base);
    else if (kind === "shortage") derived = wd.buildShortage(bundle, base);
    else if (kind === "product-lifecycle") derived = wd.buildProductLifecycle(bundle);
    else if (kind === "store-analysis") {
      const dash = wd.buildDashboard(bundle, seed) || seed;
      const inv = wd.buildInventory(bundle, invBase) || invBase;
      derived = wd.buildStoreAnalysis(bundle, base, dash, inv);
    }
  } catch (e) { meta.error = `在线数据合成失败（${String(e.message || e).slice(0, 160)}）`; }
  meta.derived = !!derived;
  if (!derived) meta.error = [meta.error, "上传模块尚未合成看板"].filter(Boolean).join("；");
  if (derived) {
    meta.updatedAt = derived.updatedAt || meta.updatedAt;
    meta.dataDate = derived.asOf || derived.date || meta.dataDate;
  }
  return { data: derived || base, meta };
}

const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".json": "application/json; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon" };

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  const p = url.pathname;
  try {
    if (p.startsWith("/api/")) {
      const kind = p.slice(5).replace(/\?.*$/, "");
      const wh = url.searchParams.get("warehouse") || "tongren";
      if (kind === "health") return json(res, { ok: true });
      if (kind === "session") return json(res, { ok: true, user: { username: "yjccg", role: "admin" } });
      if (kind === "agi/status") return json(res, { ok: true, configured: agiConfigured() });
      if (kind === "agi/abilities") {
        const data = await agiSearch({
          keyword: url.searchParams.get("keyword") || "",
          app_code: url.searchParams.get("app_code") || "",
          method: url.searchParams.get("method") || "",
          tag_path: url.searchParams.get("tag_path") || "",
          page: url.searchParams.get("page") || 1,
          size: url.searchParams.get("size") || 10
        });
        return json(res, { ok: true, data });
      }
      if (kind === "agi/ability") {
        const data = await agiDocument(url.searchParams.get("ability_code") || "", url.searchParams.get("version") || "");
        return json(res, { ok: true, data });
      }
      if (kind === "agi/call" && req.method === "POST") {
        let raw = "";
        for await (const chunk of req) raw += chunk;
        let body = {};
        try { body = JSON.parse(raw || "{}"); } catch (_) { body = {}; }
        const data = await agiInvoke({
          ability_code: body.ability_code,
          method: body.method,
          query: body.query,
          body: body.body
        });
        return json(res, { ok: true, data });
      }
      /* 通道 C：实时经营看板本地联调（写入 scripts/.tmp，不触碰线上） */
      if (kind === "live/reports") {
        const f = path.join(ROOT, "scripts/.tmp/live-bundle-test.json");
        return json(res, { ok: true, warehouse: wh, data: fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, "utf8")) : null });
      }
      if (kind === "live/pull" && req.method === "POST") {
        let raw = "";
        for await (const chunk of req) raw += chunk;
        let body = {};
        try { body = JSON.parse(raw || "{}"); } catch (_) {}
        const { fetchLiveBundle } = await import("../cloud-functions/api/_live-reports.js");
        const bundle = await fetchLiveBundle({ warehouse: body.warehouse || wh, date: body.date || "", days: body.days || 1 });
        fs.writeFileSync(path.join(ROOT, "scripts/.tmp/live-bundle-test.json"), JSON.stringify(bundle), "utf8");
        return json(res, { ok: true, durationMs: bundle.durationMs, dataDate: bundle.dataDate, errors: bundle.errors,
          sections: Object.fromEntries(Object.entries(bundle.sections).map(([k, s]) => [k, { rows: s.rows.length, total: s.total, ms: s.ms }])) });
      }
      if (kind === "delivery-margin") return json(res, { ok: true, data: readJson("data/delivery-margin.json") });
      if (kind === "hub-summary") {
        const [inv, sup] = await Promise.all([dataset(wh, "inventory-analysis"), dataset(wh, "supplier-stock")]);
        const id = inv.data || {}, sd = sup.data || {};
        const invFiles = (inv.meta && inv.meta.sourceFiles) || [];
        const supFiles = (sup.meta && sup.meta.sourceFiles) || [];
        return json(res, { ok: true, data: {
          inventorySummary: id.summary || null,
          inventoryUpdatedAt: id.updatedAt || null,
          inventorySourceFiles: invFiles,
          inventoryDataDate: (inv.meta && inv.meta.dataDate) || "",
          supplierRowCount: Array.isArray(sd.rows) ? sd.rows.length : null,
          supplierUpdatedAt: sd.updatedAt || null,
          supplierSourceFiles: supFiles,
          supplierDataDate: (sup.meta && sup.meta.dataDate) || ""
        } });
      }
      if (!["dashboard", "shortage", "inventory-analysis", "supplier-stock", "store-analysis", "product-lifecycle"].includes(kind))
        return json(res, { ok: false, error: "Not Found" }, 404);
      const { data, meta } = await dataset(wh, kind);
      return json(res, { ok: true, data, ...meta });
    }
    let rel = p === "/" ? "index.html" : p.replace(/^\/+/, "");
    const file = path.join(ROOT, rel);
    if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
      return res.end("404 " + rel);
    }
    const ext = path.extname(file).toLowerCase();
    res.writeHead(200, { "content-type": MIME[ext] || "application/octet-stream", "cache-control": "no-store" });
    res.end(fs.readFileSync(file));
  } catch (e) {
    res.writeHead((e && e.status) || 500, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ ok: false, error: String(e.message || e) }));
  }
});
function json(res, obj, code = 200) {
  res.writeHead(code, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(JSON.stringify(obj));
}
server.listen(PORT, () => console.log(`预览服务已启动：http://localhost:${PORT}/`));
