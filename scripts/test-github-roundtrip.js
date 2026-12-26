/* GitHub 仓库存储端到端通行性测试（本地模拟 GitHub REST API，不依赖真实凭据）。
   覆盖：/api/health → /api/upload（含 >1MB 大快照） → /api/modules → /api/history
   → /api/snapshot → /api/shortage 读回合成 → /api/restore 历史恢复。
   运行：先执行 scripts/build-edgeone.js，再执行 node scripts/test-github-roundtrip.js */
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const crypto = require("node:crypto");
const zlib = require("node:zlib");

const ROOT = path.join(__dirname, "..");
const CF_DIR = path.join(ROOT, "dist", "cloud-functions", "api");
const GH_REPO = "test/yjc";
const GH_BRANCH = "main";
const sha = s => crypto.createHash("sha1").update(String(s)).digest("hex");

function createMockGitHub() {
  const blobs = new Map();
  const trees = new Map();
  const commits = new Map();
  let head = "";
  const emptyTree = sha("empty-tree");
  trees.set(emptyTree, []);
  const rootCommit = sha("root-commit");
  commits.set(rootCommit, { sha: rootCommit, tree: { sha: emptyTree } });
  head = rootCommit;

  const currentTree = () => trees.get(commits.get(head).tree.sha) || [];
  return {
    handler(req, res) {
      const u = new URL(req.url, "http://127.0.0.1");
      const p = u.pathname.replace(/^\/repos\/[^/]+\/[^/]+\//, "");
      let body = "";
      req.on("data", c => body += c);
      req.on("end", () => {
        let j = {};
        try { j = body ? JSON.parse(body) : {}; } catch (_) {}
        const send = (status, obj) => {
          res.writeHead(status, { "Content-Type": "application/json" });
          res.end(JSON.stringify(obj));
        };
        if (req.method === "GET" && p === `git/ref/heads/${GH_BRANCH}`) {
          return send(200, { object: { sha: head } });
        }
        if (req.method === "GET" && p.startsWith("git/commits/")) {
          return send(200, commits.get(p.slice(12)) || null);
        }
        if (req.method === "GET" && p.startsWith("git/trees/")) {
          const ref = p.slice(10).split("?")[0];
          const tsha = commits.get(ref)?.tree.sha
            || (ref === GH_BRANCH ? commits.get(head).tree.sha : ref);
          const entries = trees.get(tsha);
          if (!entries) return send(404, { message: "tree not found" });
          return send(200, { sha: tsha, tree: entries.map(e => ({ ...e, type: "blob" })), truncated: false });
        }
        if (req.method === "POST" && p === "git/blobs") {
          /* 模拟真实 GitHub：每个 blob 独立按 base64 解码后存储，再以规范 base64 返回；
             可捕获跨 base64 字符边界切分导致的快照损坏 */
          const canonical = Buffer.from(String(j.content || "").replace(/\s+/g, ""), "base64").toString("base64");
          const id = sha(canonical);
          blobs.set(id, canonical);
          return send(201, { sha: id });
        }
        if (req.method === "POST" && p === "git/trees") {
          const base = trees.get(j.base_tree) || [];
          const map = new Map(base.map(e => [e.path, e]));
          for (const e of j.tree || []) map.set(e.path, e);
          const id = sha("tree:" + [...map.entries()].map(([k, v]) => k + v.sha).join("|"));
          trees.set(id, [...map.values()]);
          return send(201, { sha: id });
        }
        if (req.method === "POST" && p === "git/commits") {
          const id = sha("commit:" + j.tree + ":" + j.message + ":" + head);
          commits.set(id, { sha: id, tree: { sha: j.tree }, message: j.message });
          return send(201, { sha: id });
        }
        if (req.method === "PATCH" && p === `git/refs/heads/${GH_BRANCH}`) {
          if (!commits.has(j.sha)) return send(422, { message: "commit not found" });
          head = j.sha;
          return send(200, { object: { sha: head } });
        }
        if (req.method === "GET" && p.startsWith("contents/")) {
          const filePath = decodeURIComponent(p.slice(9).split("?")[0]);
          const entry = currentTree().find(e => e.path === filePath);
          if (!entry) return send(404, { message: "Not Found" });
          const content = blobs.get(entry.sha) || "";
          /* 模拟 GitHub Contents API 对 >1MB 文件不返回 content */
          if (Buffer.byteLength(content, "base64") > 1024 * 1024) {
            return send(200, { encoding: "none", content: "", size: Buffer.byteLength(content, "base64") });
          }
          return send(200, { encoding: "base64", content, size: Buffer.byteLength(content, "base64") });
        }
        if (req.method === "GET" && p.startsWith("git/blobs/")) {
          const content = blobs.get(p.slice(10));
          return content === undefined ? send(404, { message: "blob not found" }) : send(200, { encoding: "base64", content });
        }
        return send(404, { message: `unhandled ${req.method} ${p}` });
      });
    },
    stats() { return { commits: commits.size, blobs: blobs.size, files: currentTree().length }; }
  };
}

function makeTempEsmCopy() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "yjc-cf-test-"));
  fs.cpSync(CF_DIR, dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "package.json"), '{"type":"module"}\n', "utf8");
  /* 模拟 EdgeOne @edgeone/pages-blob SDK：预签名 URL 指向本地测试服务 */
  const mockDir = path.join(dir, "node_modules", "@edgeone", "pages-blob");
  fs.mkdirSync(mockDir, { recursive: true });
  fs.writeFileSync(path.join(mockDir, "package.json"), '{"name":"@edgeone/pages-blob","type":"module","main":"index.js"}\n', "utf8");
  fs.writeFileSync(path.join(mockDir, "index.js"), `
    const base = (process.env.GITHUB_API_BASE || "").replace(/\\/repos$/, "");
    export function getStore(nameOrOpts){
      const name = typeof nameOrOpts === "string" ? nameOrOpts : nameOrOpts.name;
      const u = k => base + "/blob/" + encodeURIComponent(name) + "/" + encodeURIComponent(k);
      return {
        async createUploadUrl(key){ return { url: u(key), key, expiresAt: Math.floor(Date.now()/1000) + 1800 }; },
        async get(key){ const r = await fetch(u(key)); return r.ok ? await r.arrayBuffer() : null; },
        async set(key, value){ const r = await fetch(u(key), { method: "PUT", body: value }); if(!r.ok) throw new Error("blob set failed " + r.status); },
        async delete(key){ await fetch(u(key), { method: "DELETE" }); },
        async list(){ const r = await fetch(base + "/blob-list/" + encodeURIComponent(name)); return r.ok ? await r.json() : { blobs: [] }; }
      };
    }
  `, "utf8");
  return dir;
}

function adminToken(secret) {
  const payload = Buffer.from(JSON.stringify({
    username: "yjccg", role: "admin", displayName: "管理员", exp: Date.now() + 3600000
  })).toString("base64url");
  const sig = crypto.createHmac("sha256", secret).update(payload).digest("base64url");
  return `${payload}.${sig}`;
}

async function main() {
  if (!fs.existsSync(path.join(CF_DIR, "[[default]].js"))) {
    throw new Error("请先运行 scripts/build-edgeone.js 生成 dist/cloud-functions/api");
  }
  const gh = createMockGitHub();
  const stores = new Map();
  const storeMap = name => { if (!stores.has(name)) stores.set(name, new Map()); return stores.get(name); };
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, "http://127.0.0.1");
    if (u.pathname.startsWith("/blob-list/")) {
      const name = decodeURIComponent(u.pathname.slice("/blob-list/".length));
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ blobs: [...storeMap(name).keys()].map(key => ({ key, etag: "mock" })) }));
    }
    if (u.pathname.startsWith("/blob/")) {
      const seg = u.pathname.slice(6).split("/");
      const name = decodeURIComponent(seg[0]);
      const key = seg.slice(1).map(decodeURIComponent).join("/");
      const m = storeMap(name);
      if (req.method === "PUT") {
        const chunks = [];
        req.on("data", c => chunks.push(c));
        req.on("end", () => { m.set(key, Buffer.concat(chunks)); res.writeHead(200); res.end("ok"); });
        return;
      }
      if (req.method === "GET") {
        const b = m.get(key);
        if (!b) { res.writeHead(404); return res.end("not found"); }
        res.writeHead(200, { "Content-Type": "application/octet-stream" });
        return res.end(b);
      }
      if (req.method === "DELETE") { m.delete(key); res.writeHead(204); return res.end(); }
    }
    return gh.handler(req, res);
  });
  server.keepAliveTimeout = 180000;
  server.headersTimeout = 200000;
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  const esmDir = makeTempEsmCopy();
  process.env.GITHUB_TOKEN = "mock-token";
  process.env.GITHUB_REPO = GH_REPO;
  process.env.GITHUB_BRANCH = GH_BRANCH;
  process.env.GITHUB_API_BASE = `http://127.0.0.1:${port}/repos`;
  process.env.AUTH_SECRET = "roundtrip-test-secret";

  const { default: onRequest } = await import("file://" + path.join(esmDir, "[[default]].js").replace(/\\/g, "/"));
  const token = adminToken(process.env.AUTH_SECRET);
  const call = async (pathname, method = "GET", body, auth = true) => {
    const headers = { "Accept-Encoding": "identity", ...(auth ? { Authorization: `Bearer ${token}` } : {}) };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const r = await onRequest({ request: new Request(`https://edgeone.local${pathname}`, {
      method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {})
    }) });
    const text = await r.text();
    let out;
    try { out = JSON.parse(text); } catch (_) { out = text; }
    if (!r.ok || out?.ok === false) throw new Error(`${method} ${pathname} 失败 ${r.status}: ${JSON.stringify(out).slice(0, 300)}`);
    return out;
  };
  const assert = (cond, msg) => { if (!cond) throw new Error("断言失败：" + msg); };

  try {
    const health = await call("/api/health", "GET", undefined, false);
    assert(health.storage === "edgeone-blob" && health.blobRead === "ok", "health 应识别 EdgeOne Blob 强一致存储");
    console.log("✓ /api/health → storage=edgeone-blob（强一致）");

    const margin = await call("/api/delivery-margin", "GET", undefined, false);
    assert(margin.data.category.length > 0 && margin.data.store.length > 0, "轻量毛利率摘要应可读取");
    console.log(`✓ /api/delivery-margin → 品类 ${margin.data.category.length} 行 / 门店 ${margin.data.store.length} 行`);

    const hub = await call("/api/hub-summary", "GET", undefined, false);
    assert(hub.data.inventorySummary && hub.data.supplierRowCount > 0, "卡牌大厅轻量摘要应可读取");
    console.log(`✓ /api/hub-summary → 健康占比 ${hub.data.inventorySummary.healthyRate}% / 备货 ${hub.data.supplierRowCount} 行`);

    /* 只读账号 yjc：禁止导出、上传与恢复 */
    const viewerPayload = Buffer.from(JSON.stringify({
      username: "yjc", role: "viewer", displayName: "查看用户", exp: Date.now() + 3600000
    })).toString("base64url");
    const viewerSig = crypto.createHmac("sha256", process.env.AUTH_SECRET).update(viewerPayload).digest("base64url");
    const viewerToken = `${viewerPayload}.${viewerSig}`;
    for (const p of ["/api/export-supplier-stock?warehouse=tongren", "/api/export-warning/expiry?warehouse=tongren"]) {
      const r = await onRequest({ request: new Request(`https://edgeone.local${p}`, {
        headers: { Authorization: `Bearer ${viewerToken}` }
      }) });
      const j = await r.json();
      assert(r.status === 403 && j.ok === false, `只读账号应禁止导出 ${p}`);
    }
    const vUp = await onRequest({ request: new Request("https://edgeone.local/api/upload", {
      method: "POST", headers: { Authorization: `Bearer ${viewerToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ warehouse: "tongren", module: "ande-warning", sheets: {} })
    }) });
    assert(vUp.status === 403, "只读账号应禁止上传");
    console.log("✓ 权限校验：yjc 只读账号导入/导出接口均返回 403");

    const before = await call("/api/modules?warehouse=tongren");
    assert(before.storage === "edgeone-blob" && before.modules.length === 13, "模块目录应返回 13 个模块");
    assert(before.modules.every(m => !m.uploaded), "初始应无上传快照");
    console.log("✓ /api/modules 初始读取正常（13 模块）");

    /* 上传一个 >1MB 的大快照，验证 Contents API >1MB 回退 Git Blob API 读回 */
    const bigPad = "X".repeat(1.3 * 1024 * 1024);
    const orderSheets = {
      "1、自动订货表-底表": [
        ["铜仁云聚仓订货数据日常核验"],
        ["商品编码", "商品条码", "商品名称", "规格型号", "单位", "采购单位", "采购系数", "大类", "商品类别", "贵铜配ABC", "当前库存", "配送系数", "供应商", "理论大仓库存数量"],
        ["020001", "6901234567890", "测试商品A", "1*1", "包", "包", 1, "休食", "休食", "A", 2, 5, "测试供应商", 1],
        ["020002", "6901234567891", "测试商品B", "1*1", "包", "包", 1, "粮油", "粮油", "A", 8, 5, "测试供应商", 8]
      ],
      "商品档案表": [
        ["商品条码", "商品代码", "商品名称", "商品部门", "总部畅销商品"],
        ["6901234567890", "020001", "测试商品A", "休食", "A类商品"]
      ],
      "滞销促销情况-根据促销更新": [
        ["行号", "是否中止", "商品代码", "商品条码", "商品名称", "商品规格", "单位", "配送特价", "基本单价特价", "起始数量", "活动数量", "档案配送价", "基本单位进价", "备注"],
        [1, "否", "020001", "6901234567890", "测试商品A", "1*1", "包", 1, 1, 0, 10, 1, 1, 100]
      ],
      "基础数据-日均配送量-日更新": [["商品条码", "商品代码", "基本数量"], ["6901234567890", "020001", 30], ["PAD", bigPad, 0]]
    };
    const up = await call("/api/upload", "POST", {
      warehouse: "tongren", module: "order-check", filename: "测试核验表.xlsx", sheets: orderSheets
    });
    assert(up.ok && up.commitSha && up.ts, "上传应返回提交 SHA 与版本 ts");
    console.log(`✓ /api/upload → 提交 ${up.commitSha.slice(0, 8)}，版本 ${up.ts}，行数 ${up.rowCount}`);

    const after = await call("/api/modules?warehouse=tongren");
    const oc = after.modules.find(m => m.key === "order-check");
    assert(oc.uploaded && oc.current.ts === up.ts && oc.historyCount === 1, "上传后模块状态应即时更新（缓存已失效）");
    console.log("✓ /api/modules 回读：uploaded=true，历史 1 版");

    const hist = await call("/api/history?warehouse=tongren&module=order-check");
    assert(hist.current.ts === up.ts && hist.history.length === 1, "/api/history 应返回当前版本与历史");
    console.log("✓ /api/history 回读正常");

    const snap = await call(`/api/snapshot?warehouse=tongren&module=order-check&ts=${encodeURIComponent(up.ts)}`);
    assert(snap.snapshot.sheets["基础数据-日均配送量-日更新"][2][1] === bigPad, ">1MB 大快照应通过 Git Blob API 完整读回");
    console.log("✓ /api/snapshot 回读：>1MB 大快照完整一致");

    const sh = await call("/api/shortage?warehouse=tongren");
    assert(sh.source === "uploaded" && sh.data.shortageList.length === 1, "/api/shortage 应基于上传快照实时合成 1 条缺货明细");
    console.log(`✓ /api/shortage 基于 GitHub 快照合成：source=${sh.source}，缺货清单 ${sh.data.shortageList.length} 行`);

    const restore = await call("/api/restore", "POST", { warehouse: "tongren", module: "order-check", ts: up.ts });
    assert(restore.commitSha && restore.ts !== up.ts, "/api/restore 应生成新版本提交");
    const snap2 = await call(`/api/snapshot?warehouse=tongren&module=order-check&ts=${encodeURIComponent(restore.ts)}`);
    assert(JSON.stringify(snap2.snapshot.sheets) === JSON.stringify(orderSheets), "恢复后的快照内容应完全一致");
    console.log(`✓ /api/restore → 新版本 ${restore.ts} 内容与源快照一致`);

    /* 兼容旧版分片（无 gzipParts）：服务端回读解压后落成单文件快照 */
    const legacyText = Buffer.from(JSON.stringify({ sheets: { "旧版分片": [["a"], [1]] } }), "utf8");
    const legacyB64 = zlib.gzipSync(legacyText).toString("base64");
    const legacyChunk = await call("/api/upload/chunk", "POST", { content: legacyB64 });
    const legacyUp = await call("/api/upload", "POST", {
      warehouse: "tongren", module: "ande-warning", filename: "旧版分片.xlsx",
      chunks: [legacyChunk.sha], gzip: true
    });
    const legacySnap = await call(`/api/snapshot?warehouse=tongren&module=ande-warning&ts=${encodeURIComponent(legacyUp.ts)}`);
    assert(legacySnap.snapshot.sheets["旧版分片"][1][0] === 1, "旧版分片路径应兼容");
    console.log("✓ 旧版分片上传兼容路径正常");

    /* 可选：大文件分片上传测试（真实 1226ABC分析.xlsx，验证 >32MB 不再卡死） */
    if (process.env.TEST_LARGE_FILE) {
      const XLSX = require("xlsx");
      const zlib = require("node:zlib");
      const file = process.env.TEST_LARGE_FILE;
      const t0 = Date.now();
      const wb = XLSX.read(fs.readFileSync(file), { type: "buffer", cellDates: false, raw: true });
      const sheets = {};
      for (const name of wb.SheetNames) {
        const rows = XLSX.utils.sheet_to_json(wb.Sheets[name], { header: 1, raw: true, blankrows: false });
        const compact = [];
        for (const r of rows) {
          if (!Array.isArray(r)) continue;
          let end = r.length;
          while (end > 0 && (r[end - 1] === "" || r[end - 1] === null || r[end - 1] === undefined)) end--;
          if (end > 0) compact.push(end === r.length ? r : r.slice(0, end));
        }
        sheets[name] = compact;
      }
      const raw = Buffer.from(JSON.stringify({ sheets }), "utf8");
      const gz = zlib.gzipSync(raw, { level: 6 });
      /* 必须按二进制切片后逐片独立 base64 编码，禁止跨 base64 字符边界切分 */
      const sliceSize = Math.round(1.2 * 1024 * 1024);
      const shas = [];
      for (let i = 0; i < gz.length; i += sliceSize) {
        const r = await call("/api/upload/chunk", "POST", { content: gz.subarray(i, Math.min(gz.length, i + sliceSize)).toString("base64") });
        shas.push(r.sha);
      }
      assert(shas.every(s => /^[0-9a-f]{40}$/.test(s)), "分片应返回有效 GitHub blob SHA");
      const mod = process.env.TEST_LARGE_MODULE || "abc-analysis";
      const sheetNames = Object.keys(sheets);
      const firstSheet = sheetNames[0];
      const rowCount = Object.values(sheets).reduce((s, r) => s + r.length, 0);
      const tCommit = Date.now();
      const bigUp = await call("/api/upload", "POST", {
        warehouse: "tongren", module: mod, filename: path.basename(file),
        chunks: shas, gzip: true, gzipParts: true, rawBytes: raw.length, sheetNames, rowCount
      });
      assert(bigUp.ok && bigUp.rowCount === rowCount, "大文件上传行数应一致");
      const bigSnap = await call(`/api/snapshot?warehouse=tongren&module=${mod}&ts=${encodeURIComponent(bigUp.ts)}`);
      const expected = sheets[firstSheet], actual = bigSnap.snapshot.sheets[firstSheet];
      assert(actual.length === expected.length, "直存压缩分片应完整读回全部行");
      assert(JSON.stringify(actual[expected.length - 1]) === JSON.stringify(expected[expected.length - 1]), "快照末行应完全一致（UTF-8 边界无损）");
      const bigRestore = await call("/api/restore", "POST", { warehouse: "tongren", module: mod, ts: bigUp.ts });
      const restored = await call(`/api/snapshot?warehouse=tongren&module=${mod}&ts=${encodeURIComponent(bigRestore.ts)}`);
      assert(restored.snapshot.sheets[firstSheet].length === expected.length, "大文件历史恢复后内容应完整");
      console.log(`✓ 大文件直存分片：${(raw.length / 1048576).toFixed(2)} MB 原始 / ${(gz.length / 1048576).toFixed(2)} MB gzip / ${shas.length} 片 → 提交 ${((Date.now() - tCommit) / 1000).toFixed(1)}s，总耗时 ${((Date.now() - t0) / 1000).toFixed(1)}s，读回与恢复一致`);
    }

    /* 可选：原文件暂存区 + 云端后台解析更新（浏览器零解析，真实 27MB ABC 文件） */
    if (process.env.TEST_STAGING_FILE) {
      const f = process.env.TEST_STAGING_FILE;
      const mod = process.env.TEST_STAGING_MODULE || "abc-analysis";
      const t0 = Date.now();
      const rawBuf = fs.readFileSync(f);
      const sliceSize = 1 * 1024 * 1024;
      const shas = [];
      for (let i = 0; i < rawBuf.length; i += sliceSize) {
        const r = await call("/api/staging/chunk", "POST", { content: rawBuf.subarray(i, i + sliceSize).toString("base64") });
        shas.push(r.sha);
      }
      const uploadId = `20261226_${Date.now()}_test${Math.floor(Math.random() * 10000)}`;
      const commit = await call("/api/staging/commit", "POST", {
        uploadId, warehouse: "tongren", module: mod,
        filename: path.basename(f), size: rawBuf.length, shas
      });
      assert(commit.status === "queued", "暂存区提交应返回 queued 状态");
      let st;
      for (let k = 0; k < 5; k++) {
        st = await call(`/api/staging/status?uploadId=${encodeURIComponent(uploadId)}&warehouse=tongren&module=${mod}`, "GET", undefined, true);
        if (st.status === "done" || st.status === "error") break;
      }
      assert(st.status === "done" && st.ts && st.rowCount > 0, "后台处理应完成并返回版本号与行数：" + JSON.stringify(st));
      const snap = await call(`/api/snapshot?warehouse=tongren&module=${mod}&ts=${encodeURIComponent(st.ts)}`);
      assert(snap.snapshot.sheets && Object.keys(snap.snapshot.sheets).length > 0, "后台解析快照应包含工作表");
      const mList = await call("/api/modules?warehouse=tongren");
      assert(mList.modules.find(m => m.key === mod).current.ts === st.ts, "模块状态应指向后台更新版本");
      console.log(`✓ 暂存区后台更新：${(rawBuf.length / 1048576).toFixed(1)} MB 原文件 / ${shas.length} 片 → ${st.rowCount} 行，total ${((Date.now() - t0) / 1000).toFixed(1)}s（含浏览器等价分片与云端 Excel 解析）`);
    }

    /* 可选：Web Worker 等价解析 + 预签名 URL 一次性直传 Blob 暂存区 → 云端单次提交 */
    if (process.env.TEST_BLOB_FILE) {
      const XLSX = require("xlsx");
      const f = process.env.TEST_BLOB_FILE;
      const mod = process.env.TEST_BLOB_MODULE || "abc-analysis";
      const t0 = Date.now();
      const wb = XLSX.read(fs.readFileSync(f), { type: "buffer", cellDates: false, raw: true });
      const sheets = {};
      for (const name of wb.SheetNames) {
        const rows = XLSX.utils.sheet_to_json(wb.Sheets[name], { header: 1, raw: true, blankrows: false });
        const compact = [];
        for (const r of rows) {
          if (!Array.isArray(r)) continue;
          let end = r.length;
          while (end > 0 && (r[end - 1] === "" || r[end - 1] === null || r[end - 1] === undefined)) end--;
          if (end > 0) compact.push(end === r.length ? r : r.slice(0, end));
        }
        sheets[name] = compact;
      }
      const sheetNames = Object.keys(sheets);
      const rowCount = sheetNames.reduce((s, n) => s + sheets[n].length, 0);
      const text = JSON.stringify({ warehouse: "tongren", module: mod, filename: path.basename(f), sheets, sheetNames, rowCount });
      const gz = zlib.gzipSync(Buffer.from(text, "utf8"), { level: 6 });
      const uploadId = `20261226_${Date.now()}_blob${Math.floor(Math.random() * 10000)}`;
      const blobMax = 20 * 1024 * 1024, blobKeys = [];
      for (let i = 0; i < Math.ceil(gz.length / blobMax); i++) {
        const slice = gz.subarray(i * blobMax, Math.min(gz.length, (i + 1) * blobMax));
        const u = await call("/api/blob/upload-url", "POST", { uploadId, warehouse: "tongren", module: mod, index: i });
        const put = await fetch(u.url, { method: "PUT", body: slice, headers: { "Content-Type": "application/octet-stream" } });
        assert(put.ok, "预签名 URL 直传应成功");
        blobKeys.push(u.key);
      }
      const cm = await call("/api/blob/commit", "POST", {
        uploadId, warehouse: "tongren", module: mod, filename: path.basename(f),
        size: fs.statSync(f).size, blobKeys, sheetNames, rowCount
      });
      assert(cm.status === "queued", "Blob 暂存提交应返回 queued");
      let st;
      for (let k = 0; k < 4; k++) {
        st = await call(`/api/staging/status?uploadId=${encodeURIComponent(uploadId)}&warehouse=tongren&module=${mod}`);
        if (st.status === "done" || st.status === "error") break;
      }
      assert(st.status === "done" && st.rowCount === rowCount, "Blob 直传后台更新应完成：" + JSON.stringify(st));
      const snap = await call(`/api/snapshot?warehouse=tongren&module=${mod}&ts=${encodeURIComponent(st.ts)}`);
      const first = sheetNames[0];
      assert(snap.snapshot.sheets[first].length === sheets[first].length, "Blob 直传快照行数应一致");
      assert(JSON.stringify(snap.snapshot.sheets[first][sheets[first].length - 1]) === JSON.stringify(sheets[first][sheets[first].length - 1]), "末行应完全一致");
      assert(storeMap("yjc_upload_staging").size === 0, "处理后应清理 Blob 暂存对象");
      console.log(`✓ Blob 直传：${(fs.statSync(f).size / 1048576).toFixed(1)} MB 原文件 → ${(text.length / 1048576).toFixed(1)} MB JSON → ${(gz.length / 1048576).toFixed(1)} MB gzip / ${blobKeys.length} 个直传对象 → ${rowCount} 行，${((Date.now() - t0) / 1000).toFixed(1)}s，blob 已清理`);
    }

    /* 单元校验：最新快照损坏时自动回溯最近可用的历史版本，而非整块退回内置数据 */
    const whSrc = fs.readFileSync(path.join(CF_DIR, "_warehouse.js"), "utf8");
    const { createWarehouseData } = await import("data:text/javascript;base64," + Buffer.from(whSrc).toString("base64"));
    const goodSnap = { sheets: { A: [[1]] }, ts: "20261225_120000" };
    const resilient = createWarehouseData({
      ghGetFile: async p => {
        if (p.endsWith("20261226_120000.json")) throw new Error("压缩快照分片解压失败，请重新上传该模块");
        return goodSnap;
      },
      zipFiles: async () => ({})
    });
    const testManifest = { modules: {
      "store-business-daily": { current: { ts: "20261226_120000" }, history: [{ ts: "20261226_120000" }, { ts: "20261225_120000" }] }
    } };
    const recovered = await resilient.loadBundle("tongren", ["store-business-daily"], testManifest);
    assert(recovered.hasUploads && recovered.modules["store-business-daily"].ts === "20261225_120000",
      "最新快照损坏时应回溯到历史可用版本");
    console.log("✓ 损坏快照自动回溯历史版本，避免整块看板退回内置数据");

    /* 迁移校验：在模拟 GitHub 中放入旧版 manifest + 快照，验证一键导入 EdgeOne Blob */
    const ghRoot = process.env.GITHUB_API_BASE + "/" + GH_REPO;
    const ghHeaders = { Authorization: "Bearer mock-token", "Content-Type": "application/json" };
    const putBlob = async text => {
      const r = await fetch(ghRoot + "/git/blobs", { method: "POST", headers: ghHeaders,
        body: JSON.stringify({ content: Buffer.from(text, "utf8").toString("base64"), encoding: "base64" }) });
      return (await r.json()).sha;
    };
    const manifestSha = await putBlob(JSON.stringify({
      modules: { "store-business-daily": { current: { ts: "20261220_100000" }, history: [{ ts: "20261220_100000" }] } },
      updatedAt: "2026-12-20 10:00"
    }));
    const snapSha = await putBlob(JSON.stringify({ ts: "20261220_100000", warehouse: "tongren", module: "store-business-daily", sheets: { A: [[1]] } }));
    const ref = await (await fetch(ghRoot + "/git/ref/heads/" + GH_BRANCH, { headers: ghHeaders })).json();
    const head = await (await fetch(ghRoot + "/git/commits/" + ref.object.sha, { headers: ghHeaders })).json();
    const tree = await (await fetch(ghRoot + "/git/trees", { method: "POST", headers: ghHeaders,
      body: JSON.stringify({ base_tree: head.tree.sha, tree: [
        { path: "data/store/tongren/manifest.json", mode: "100644", type: "blob", sha: manifestSha },
        { path: "data/store/tongren/store-business-daily/20261220_100000.json", mode: "100644", type: "blob", sha: snapSha }
      ] }) })).json();
    const commit = await (await fetch(ghRoot + "/git/commits", { method: "POST", headers: ghHeaders,
      body: JSON.stringify({ message: "seed legacy", tree: tree.sha, parents: [ref.object.sha] }) })).json();
    await fetch(ghRoot + "/git/refs/heads/" + GH_BRANCH, { method: "PATCH", headers: ghHeaders, body: JSON.stringify({ sha: commit.sha }) });
    const migrated = await call("/api/migrate-from-github", "POST", {});
    assert(migrated.ok && migrated.snapshots >= 1 && migrated.modules >= 1, "旧数据迁移应导入历史快照：" + JSON.stringify(migrated));
    const migratedMods = await call("/api/modules?warehouse=tongren");
    assert(migratedMods.modules.find(m => m.key === "store-business-daily").uploaded, "迁移后模块应显示为已上传");
    console.log(`✓ GitHub 旧数据迁移：${migrated.modules} 个模块 / ${migrated.snapshots} 个历史版本导入 Blob`);

    console.log("\nEdgeOne Blob 存储对象：", [...stores.entries()].map(([k,v])=>k+"="+v.size).join(", "));
    console.log("PASS：上传 → GitHub 提交 → 目录/历史/快照读取 → 看板合成 → 历史恢复 全链路通行");
  } finally {
    server.close();
    fs.rmSync(esmDir, { recursive: true, force: true });
  }
}

main().catch(e => { console.error("FAIL:", e.message); process.exitCode = 1; });
