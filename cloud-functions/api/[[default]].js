/* EdgeOne Pages Cloud Functions：在线版唯一后端（/api/*）。
   架构：仅在线版本；数据以 GitHub 仓库为持久存储（上传/历史/倒查均落到仓库 data/store/），
   看板基础数据由构建时写入 _*.generated.js；不导入 server.js、不使用本地文件系统。
   注意：本文件是云函数唯一手写源文件，共享逻辑全部内联于此，避免部署打包器无法解析相对路径。 */
import zlib from "node:zlib";
import crypto from "node:crypto";
import { seedData } from "./_seed.generated.js";
import { authConfig } from "./_auth.generated.js";
import { MODULES, WAREHOUSES } from "./_modules.generated.js";
import { createWarehouseData } from "./_warehouse.js";
import { agiConfigured, agiSearch, agiDocument, agiInvoke } from "./_lemon-agi.js";
import { runIngest, todayInShanghai } from "./_ingest.js";
import { listIngestStatus, ingestStatusOf, readyModules, getIngestConfig } from "./_ingest.registry.js";

/* ---------- 共享工具（CORS、gzip 压缩、鉴权） ---------- */
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
  "Access-Control-Expose-Headers": "Content-Disposition"
};
const JSON_HEADERS = {
  "Content-Type": "application/json; charset=utf-8",
  "Cache-Control": "no-store",
  "Vary": "Accept-Encoding",
  ...CORS
};
const COOKIE = "dashboard_session";
const SESSION_MAX_AGE = 43200; /* 12 小时 */
const USERS = (authConfig && authConfig.users) || [];
const AUTH_ENABLED = !!(authConfig && authConfig.enabled && USERS.length);
/* 签名密钥：优先环境变量 AUTH_SECRET，否则由账号哈希派生（保证多实例冷启动一致） */
const AUTH_SECRET = process.env.AUTH_SECRET || crypto.createHash("sha256")
  .update("yjc-dashboard|" + USERS.map(u => `${u.username}:${u.passwordHash}`).join("|")).digest("hex");

function stamp() {
  const d = new Date(Date.now() + 8 * 3600 * 1000);
  const p = n => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
}
function fileStamp() {
  const d = new Date(Date.now() + 8 * 3600 * 1000);
  const p = n => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}_${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}`;
}
function acceptGzip(request) {
  const ae = String((request && request.headers && request.headers.get("accept-encoding")) || "");
  return /(^|,)\s*gzip\s*(,|$)/i.test(ae);
}
function respond(buffer, status, extraHeaders, request) {
  const headers = { ...extraHeaders, "Cache-Control": "no-store", ...CORS };
  if (buffer.length > 2048 && acceptGzip(request)) {
    const gz = zlib.gzipSync(buffer, { level: 6 });
    return new Response(new Uint8Array(gz), {
      status,
      headers: { ...headers, "Content-Encoding": "gzip", "Content-Length": String(gz.length) }
    });
  }
  return new Response(new Uint8Array(buffer), {
    status,
    headers: { ...headers, "Content-Length": String(buffer.length) }
  });
}
function json(body, status = 200, request, extraHeaders) {
  return respond(Buffer.from(JSON.stringify(body), "utf8"), status, { ...JSON_HEADERS, ...(extraHeaders || {}) }, request);
}
function binary(buffer, contentType, filename, request) {
  const b = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  const ext = contentType.includes("zip") ? ".zip" : ".xlsx";
  return new Response(new Uint8Array(b), {
    status: 200,
    headers: {
      ...CORS,
      "Cache-Control": "no-store",
      "Content-Type": contentType,
      "Vary": "Accept-Encoding",
      "Content-Disposition": `attachment; filename="download${ext}"; filename*=UTF-8''${encodeURIComponent(filename)}`,
      "Content-Length": String(b.length)
    }
  });
}
/* 业务错误带状态码：参数/资源不存在属于客户端错误，不应统一回 500 */
function httpError(message, status = 400) {
  const e = new Error(message);
  e.status = status;
  return e;
}

/* ---------- 登录与无状态会话（HMAC 签名令牌 + HttpOnly Cookie） ---------- */
function hashPassword(salt, password) {
  return crypto.createHash("sha256").update(String(salt || "") + String(password || "")).digest("hex");
}
function publicUser(u) {
  return { username: u.username, role: u.role || "viewer", displayName: u.displayName || u.username };
}
function verifyUser(username, password) {
  /* 账号不区分大小写、密码忽略首尾空白（手机输入法/复制粘贴常带空格或自动大写） */
  const name = String(username || "").trim().toLowerCase();
  const pass = String(password || "").trim();
  const user = USERS.find(u => String(u.username || "").toLowerCase() === name && hashPassword(u.salt, pass) === u.passwordHash);
  return user ? publicUser(user) : null;
}
function signToken(user) {
  const payload = Buffer.from(JSON.stringify({
    username: user.username, role: user.role, displayName: user.displayName,
    exp: Date.now() + SESSION_MAX_AGE * 1000
  })).toString("base64url");
  const sig = crypto.createHmac("sha256", AUTH_SECRET).update(payload).digest("base64url");
  return `${payload}.${sig}`;
}
function verifyToken(token) {
  if (!token) return null;
  const parts = String(token).split(".");
  if (parts.length !== 2) return null;
  const sig = crypto.createHmac("sha256", AUTH_SECRET).update(parts[0]).digest("base64url");
  const a = Buffer.from(sig), b = Buffer.from(parts[1]);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8"));
    if (!payload.username || !payload.exp || payload.exp < Date.now()) return null;
    return { username: payload.username, role: payload.role || "viewer", displayName: payload.displayName || payload.username };
  } catch (_) { return null; }
}
function tokenFrom(request) {
  const cookie = String((request && request.headers && request.headers.get("cookie")) || "");
  const m = cookie.match(/(?:^|;\s*)dashboard_session=([^;]+)/);
  if (m) return m[1];
  const auth = String((request && request.headers && request.headers.get("authorization")) || "");
  const bm = auth.match(/^Bearer\s+(.+)$/i);
  return bm ? bm[1] : "";
}
function currentUser(request) {
  if (!AUTH_ENABLED) return { username: "online", role: "admin", displayName: "在线用户" };
  return verifyToken(tokenFrom(request));
}
function requireUser(request) {
  return currentUser(request);
}
function requireAdmin(request) {
  const user = currentUser(request);
  return user && user.role === "admin" ? user : null;
}
function sessionCookie(token, request, maxAge = SESSION_MAX_AGE) {
  const proto = String((request && request.headers && request.headers.get("x-forwarded-proto")) || "https");
  const secure = proto === "https" ? "; Secure" : "";
  return `${COOKIE}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}${secure}`;
}

/* ---------- EdgeOne Blob 持久化存储（腾讯云同区域，强一致；消除跨境 GitHub API 依赖） ----------
   所有 manifest / 快照 / 暂存状态均保存在命名空间 yjc_data_store，上传直传保存在 yjc_upload_staging。
   保留 gh* 函数签名作为存储门面，现有 13 模块与上传/恢复/历史链路无需改动即可平滑切换。 */
const GH_TOKEN = process.env.GITHUB_TOKEN || "";
const GH_REPO = process.env.GITHUB_REPO || "z200665918/YJC";
const GH_BRANCH = process.env.GITHUB_BRANCH || "main";
const GH_API = process.env.GITHUB_API_BASE || "https://api.github.com/repos";
/* 通道 A 自动更新：入库令牌与可选告警（未配置时允许管理员登录态触发，不影响看板本身） */
const INGEST_TOKEN = process.env.INGEST_TOKEN || "";
const FEISHU_WEBHOOK = process.env.FEISHU_WEBHOOK || "";
const DATA_STORE_NAME = "yjc_data_store";
const STAGING_STORE_NAME = "yjc_upload_staging";
let DATA_STORE = null;
async function getDataStore() {
  if (DATA_STORE) return DATA_STORE;
  const m = await import("@edgeone/pages-blob");
  DATA_STORE = m.getStore({ name: DATA_STORE_NAME, consistency: "strong" });
  return DATA_STORE;
}
async function blobReadRaw(store, key, consistency = "strong") {
  /* @edgeone/pages-blob 的 get() 默认 type="text"：二进制 gzip 会被 UTF-8 解码成 U+FFFD 而永久损坏，
     导致「incorrect header check」/「压缩快照解压失败」。所有读取统一按 arrayBuffer 取原始字节。 */
  const obj = await store.get(key, { consistency, type: "arrayBuffer" });
  return blobPayloadToBuffer(obj);
}
/* 兼容各版本 @edgeone/pages-blob 的 get() 返回形态 */
async function blobPayloadToBuffer(obj) {
  if (!obj) return null;
  if (Buffer.isBuffer(obj)) return obj;
  if (typeof obj === "string") return Buffer.from(obj, "utf8");
  if (obj instanceof ArrayBuffer) return Buffer.from(obj);
  if (ArrayBuffer.isView(obj)) return Buffer.from(obj.buffer, obj.byteOffset, obj.byteLength);
  if (typeof obj.arrayBuffer === "function") return Buffer.from(await obj.arrayBuffer());
  if (obj.body) {
    const r = obj instanceof Response ? obj : new Response(obj.body);
    return Buffer.from(await r.arrayBuffer());
  }
  if (obj.data) return blobPayloadToBuffer(obj.data);
  return null;
}
const STORE_PREFIX = "data/store";
const MAX_UPLOAD_BYTES = 32 * 1024 * 1024; /* 直传单模块解析后 JSON 上限 32MB */
const MAX_CHUNKED_BYTES = 120 * 1024 * 1024; /* 分片上传解压后 JSON 上限 120MB（大 ABC 分析等） */
const CHUNK_MAX_BYTES = 3 * 1024 * 1024; /* 单个上传分片 base64 上限 3MB，远低于网关请求体限制 */
const SNAPSHOT_PART_BYTES = 4 * 1024 * 1024; /* 超过 4MB 的快照按 UTF-8 边界拆分为多个小 blob */
/* 轻量 manifest 读缓存：减少打开上传面板时的 GitHub 往返；写入时立即失效 */
const MANIFEST_TTL_MS = 8000;
const manifestCache = new Map();
const TREE_TTL_MS = 10000;
const treeCache = new Map();

function ghHeaders() {
  return {
    "Authorization": `Bearer ${GH_TOKEN}`,
    "Accept": "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "Content-Type": "application/json",
    "User-Agent": "yjc-dashboard-online"
  };
}
const sleep = ms => new Promise(res => setTimeout(res, ms));
/* 兼容旧版分片路径：以 Blob 命名空间模拟最小 Git Blob 接口 */
async function ghFetch(path, options = {}) {
  const store = await getDataStore();
  const method = (options.method || "GET").toUpperCase();
  if (path === "git/blobs" && method === "POST") {
    const body = JSON.parse(options.body || "{}");
    const buf = Buffer.from(String(body.content || "").replace(/\s+/g, ""), "base64");
    const sha = crypto.createHash("sha1").update(buf).digest("hex");
    await store.set(`blobs/${sha}.bin`, buf);
    return { sha };
  }
  if (path.startsWith("git/blobs/")) {
    const sha = path.slice("git/blobs/".length);
    const buf = await blobReadRaw(store, `blobs/${sha}.bin`);
    return buf ? { content: buf.toString("base64") } : null;
  }
  throw new Error(`不支持的存储操作：${method} ${path}`);
}
function parseJsonSafe(text, label) {
  try { return JSON.parse(text); }
  catch (e) { throw new Error(`${label}内容不完整，请重试（${e.message}）`); }
}
/* 大快照拆片后，<ts>.json 仅保存索引：
   - {"_snapshotGzipParts":N}：直存压缩分片 <ts>.p0.gz…（上传时零回读，提交最快）
   - {"_snapshotParts":N}：兼容早期明文分片 <ts>.p0.json… */
async function expandSnapshotParts(path, obj) {
  if (!obj) return obj;
  const isGzip = !!obj._snapshotGzipParts || !!obj._blobGzip;
  const count = isGzip ? obj._snapshotGzipParts : obj._snapshotParts;
  if (!Number.isInteger(count) || count < 1) return obj;
  const base = path.replace(/\.json$/, "");
  const store = await getDataStore();
  const parts = new Array(count);
  await Promise.all(Array.from({ length: Math.min(3, count) }, async (_, worker) => {
    for (let i = worker; i < count; i += Math.min(3, count)) {
      const key = isGzip ? `${base}.p${i}.gz` : `${base}.p${i}.json`;
      const buf = await blobReadRaw(store, key);
      if (!buf) throw new Error(`快照分片缺失：${key}`);
      parts[i] = buf;
    }
  }));
  const raw = Buffer.concat(parts);
  if (isGzip) {
    let text, lastErr;
    /* 兼容三代快照格式：① 当前单条 gzip 按字节切片；② 早期 base64 文本切片；③ 早期每片独立 gzip */
    const attempts = [
      () => zlib.gunzipSync(raw).toString("utf8"),
      () => zlib.gunzipSync(Buffer.from(parts.map(p => p.toString("utf8").replace(/\s+/g, "")).join(""), "base64")).toString("utf8"),
      () => parts.map(p => zlib.gunzipSync(p, { finishFlush: zlib.constants.Z_SYNC_FLUSH }).toString("utf8")).join("")
    ];
    for (const attempt of attempts) {
      try { text = attempt(); lastErr = null; break; }
      catch (e) { lastErr = e; }
    }
    if (lastErr) throw new Error(`压缩快照解压失败（${path}，${String(lastErr.message || "").slice(0, 80)}），请重新上传该模块`);
    return parseJsonSafe(text, "压缩快照");
  }
  return parseJsonSafe(raw.toString("utf8"), "快照");
}
async function ghGetRawJson(path) {
  const store = await getDataStore();
  const buf = await blobReadRaw(store, path);
  if (!buf) return null;
  return parseJsonSafe(buf.toString("utf8"), "文件");
}
async function ghGetFile(path) {
  return expandSnapshotParts(path, await ghGetRawJson(path));
}
/* 一次原子提交：创建若干 blob → 基于当前 HEAD tree 生成新 tree → commit → 更新分支引用 */
async function ghCommit(files, message) {
  const store = await getDataStore();
  await Promise.all(files.map(async f => {
    if (f.delete) return store.delete(f.path);
    if (f.sha) {
      const buf = await blobReadRaw(store, `blobs/${f.sha}.bin`);
      if (!buf) throw new Error(`快照分片缺失：${f.sha}`);
      return store.set(f.path, buf);
    }
    return store.set(f.path, Buffer.isBuffer(f.content) ? f.content : String(f.content || ""));
  }));
  manifestCache.clear();
  treeCache.clear();
  return crypto.createHash("sha1").update(`${message}|${Date.now()}`).digest("hex");
}
/* 按 UTF-8 字符边界切片，避免中文字符被截断 */
function utf8Slice(buf, start, end) {
  while (end < buf.length && (buf[end] & 0xC0) === 0x80) end--;
  return buf.subarray(start, end).toString("utf8");
}
/* 提交统一由 commitManifest 负责写 manifest，此函数只产出快照分片，避免重复写 manifest 被拒绝 */
function buildSnapshotFiles(wh, key, ts, snapshot) {
  const raw = JSON.stringify(snapshot);
  const buf = Buffer.from(raw, "utf8");
  const base = snapshotPath(wh, key, ts).replace(/\.json$/, "");
  const files = [];
  if (buf.length <= SNAPSHOT_PART_BYTES) {
    files.unshift({ path: `${base}.json`, content: raw });
    return files;
  }
  let start = 0, idx = 0;
  while (start < buf.length) {
    let end = Math.min(buf.length, start + SNAPSHOT_PART_BYTES);
    const part = utf8Slice(buf, start, end);
    files.push({ path: `${base}.p${idx}.json`, content: part });
    start += Buffer.byteLength(part, "utf8");
    idx++;
  }
  files.push({ path: `${base}.json`, content: JSON.stringify({ _snapshotParts: idx, ts, warehouse: wh, module: key, bytes: buf.length }) });
  return files;
}
/* 直存压缩分片：复用已上传的 blob SHA，提交时零回读、零重组，避免大文件最后一次提交超时 */
function buildDirectGzipFiles(wh, key, ts, shas, indexMeta) {
  const base = snapshotPath(wh, key, ts).replace(/\.json$/, "");
  const files = [
    { path: `${base}.json`, content: JSON.stringify({ ...indexMeta, _snapshotGzipParts: shas.length }) }
  ];
  for (let i = 0; i < shas.length; i++) files.push({ path: `${base}.p${i}.gz`, sha: shas[i] });
  return files;
}
const VALID_WH = new Set(Object.keys(WAREHOUSES));
const MODULE_BY_KEY = new Map(MODULES.map(m => [m.key, m]));
function manifestPath(wh) { return `${STORE_PREFIX}/${wh}/manifest.json`; }
function snapshotPath(wh, key, ts) { return `${STORE_PREFIX}/${wh}/${key}/${ts}.json`; }
function blankManifest(wh) {
  return { warehouse: wh, name: WAREHOUSES[wh], createdAt: stamp(), updatedAt: "", modules: {} };
}
function normalizeWarehouse(v) {
  const wh = String(v || "tongren").trim();
  if (!VALID_WH.has(wh)) throw httpError("无效的仓库标识", 400);
  return wh;
}
function normalizeModule(v) {
  const key = String(v || "").trim();
  if (!MODULE_BY_KEY.has(key)) throw httpError("未知的数据模块", 400);
  return key;
}
const MANIFEST_REV_TTL_MS = 1500;
const MANIFEST_LOCK_MS = 55000;
const MANIFEST_LOCK_RETRY = 20;
const manifestRev = new Map();
function manifestRevPath(wh) { return `${STORE_PREFIX}/${wh}/_rev.json`; }
function manifestLockPath(wh) { return `${STORE_PREFIX}/${wh}/_lock.json`; }
async function readRev(wh, force) {
  const now = Date.now();
  const cur = manifestRev.get(wh);
  if (!force && cur && now - cur.at < MANIFEST_REV_TTL_MS) return cur.rev;
  let rev = cur ? cur.rev : null;
  try {
    const store = await getDataStore();
    const buf = await blobReadRaw(store, manifestRevPath(wh), "strong");
    if (buf) { try { rev = JSON.parse(buf.toString("utf8")).rev || 0; } catch (_) {} } else rev = 0;
  } catch (_) {}
  manifestRev.set(wh, { at: now, rev });
  return rev;
}
async function loadManifest(wh) {
  const cached = manifestCache.get(wh);
  const rev = await readRev(wh, false);
  if (cached && (rev === null || cached.rev === rev) && Date.now() - cached.at < MANIFEST_TTL_MS) return cached.data;
  const m = await ghGetFile(manifestPath(wh));
  const result = m && m.modules ? m : blankManifest(wh);
  manifestCache.set(wh, { at: Date.now(), data: result, rev });
  return result;
}
function invalidateManifest(wh) { manifestCache.delete(wh); manifestRev.delete(wh); }
async function sleepMs(ms) { return new Promise(r => setTimeout(r, ms)); }
async function acquireManifestLock(wh) {
  const store = await getDataStore();
  const lockKey = manifestLockPath(wh);
  const token = `${process.pid}_${Date.now()}_${crypto.randomBytes(6).toString("hex")}`;
  for (let i = 0; i < MANIFEST_LOCK_RETRY; i++) {
    let owner = null, createdAt = 0;
    const cur = await blobReadRaw(store, lockKey, "strong");
    if (cur) { try { const j = JSON.parse(cur.toString("utf8")); owner = j.owner; createdAt = j.createdAt || 0; } catch (_) {} }
    if (owner && owner !== token && Date.now() - createdAt < MANIFEST_LOCK_MS) { await sleepMs(200 + Math.min(1500, i * 150)); continue; }
    try { await store.set(lockKey, JSON.stringify({ owner: token, createdAt: Date.now() })); } catch (_) { await sleepMs(200); continue; }
    const chk = await blobReadRaw(store, lockKey, "strong");
    let ok = false;
    if (chk) { try { ok = JSON.parse(chk.toString("utf8")).owner === token; } catch (_) {} }
    if (ok) return token;
    await sleepMs(200 + Math.min(1500, i * 150));
  }
  throw new Error("数据正被其他上传任务更新，请稍后重试");
}
async function releaseManifestLock(wh, token) {
  try {
    const store = await getDataStore();
    const cur = await blobReadRaw(store, manifestLockPath(wh), "strong");
    if (cur) { const j = JSON.parse(cur.toString("utf8")); if (j.owner === token) await store.delete(manifestLockPath(wh)); }
  } catch (_) {}
}
async function commitManifest(wh, mutate) {
  const store = await getDataStore();
  const lock = await acquireManifestLock(wh);
  try {
    manifestCache.delete(wh);
    const base = await ghGetFile(manifestPath(wh));
    const mf = base && base.modules ? base : blankManifest(wh);
    const rev = ((await readRev(wh, true)) || 0) + 1;
    const ctx = await mutate(mf);
    mf.updatedAt = stamp();
    const payload = JSON.stringify(mf, null, 2) + "\n";
    for (const f of ctx.files || []) {
      if (f.path === manifestPath(wh)) throw new Error("提交内容中不得直接包含 manifest");
      /* buildDirectGzipFiles 复用已上传的 blob SHA；commitManifest 需先回读并落盘到快照路径 */
      if (f.copyFrom || f.sha) {
        const srcKey = f.copyFrom || `blobs/${f.sha}.bin`;
        const b = await blobReadRaw(store, srcKey, "strong");
        if (!b) throw new Error("快照分片缺失：" + srcKey);
        f.content = b; delete f.copyFrom; delete f.sha;
      }
    }
    await Promise.all((ctx.files || []).map(f => f.delete ? store.delete(f.path) : store.set(f.path, f.content)));
    await store.set(manifestPath(wh), payload);
    const back = await blobReadRaw(store, manifestPath(wh), "strong");
    if (!back || back.toString("utf8") !== payload) throw new Error("manifest 写入后回读校验失败，请重试");
    await store.set(manifestRevPath(wh), JSON.stringify({ rev, at: stamp() }));
    manifestCache.set(wh, { at: Date.now(), data: mf, rev });
    manifestRev.set(wh, { at: Date.now(), rev });
    return { manifest: mf, rev, result: ctx.result };
  } finally {
    await releaseManifestLock(wh, lock);
  }
}
async function verifyCurrent(wh, key, ts, timeoutMs) {
  const deadline = Date.now() + (timeoutMs || 0);
  while (true) {
    try {
      const store = await getDataStore();
      const buf = await blobReadRaw(store, manifestPath(wh), "strong");
      if (buf) { const mf = JSON.parse(buf.toString("utf8")); if (mf.modules && mf.modules[key] && mf.modules[key].current && mf.modules[key].current.ts === ts) return true; }
    } catch (_) {}
    if (Date.now() >= deadline) return false;
    await sleepMs(300);
  }
}
/* 快照落盘后回读校验：必须能解压出含 sheets 的 JSON，否则视为坏数据。
   这是「上传提示成功但看板仍显示旧数据」的最后一道闸门——写坏的数据绝不能成为当前版本。 */
async function verifySnapshotReadable(wh, key, ts, expectRowCount, opts = {}) {
  let snap;
  try { snap = await ghGetFile(snapshotPath(wh, key, ts)); }
  catch (e) { return { ok: false, error: `快照回读失败：${String(e.message || e).slice(0, 120)}` }; }
  if (!snap || !snap.sheets || typeof snap.sheets !== "object")
    return { ok: false, error: "快照回读后缺少工作表数据" };
  const names = Object.keys(snap.sheets);
  if (!names.length) return { ok: false, error: "快照回读后工作表为空" };
  const rows = names.reduce((s, n) => s + (Array.isArray(snap.sheets[n]) ? snap.sheets[n].length : 0), 0);
  if (!rows) return { ok: false, error: "快照回读后没有任何数据行" };
  const expect = Number(expectRowCount) || 0;
  /* 快照自声明的行数必须与入库记录一致，否则说明落盘内容与元数据不是同一份数据 */
  const declared = Number(snap.rowCount) || 0;
  if (expect && declared && declared !== expect)
    return { ok: false, error: `快照声明行数(${declared})与上传行数(${expect})不一致` };
  /* 服务端自行解析的快照（行数由云端计算）可进一步核对实际行数；浏览器声明的快照不做此严格比对 */
  if (opts.strictRows && expect && rows !== expect)
    return { ok: false, error: `快照回读行数(${rows})与上传行数(${expect})不一致` };
  return { ok: true, rowCount: expect || declared || rows, rows, sheetNames: names };
}
/* 回滚当前版本：把 manifest 的 current 恢复为上一版本，并清理本次写入的快照分片 */
async function rollbackSnapshot(wh, key, ts, prevCurrent, prevHistory) {
  try {
    await commitManifest(wh, (mf) => {
      const state = mf.modules[key] || { current: null, history: [] };
      state.current = prevCurrent || null;
      state.history = Array.isArray(prevHistory) ? prevHistory : (state.history || []).filter(h => !h || h.ts !== ts);
      mf.modules[key] = state;
      return { files: [] };
    });
  } catch (_) {}
  try {
    const store = await getDataStore();
    const base = snapshotPath(wh, key, ts).replace(/\.json$/, "");
    const list = await store.list();
    for (const b of (list && list.blobs) || []) {
      const k = b && b.key;
      if (!k) continue;
      if (k === `${base}.json` || k.startsWith(`${base}.p`)) await store.delete(k).catch(() => {});
    }
  } catch (_) {}
}

/* 按仓库读取 data/store/<warehouse>/ 下的上传模块并合成看板数据；
   该仓库未上传所需模块时回退内置基础数据，保证页面始终可访问。 */
const warehouseData = createWarehouseData({ ghGetFile, zipFiles });
/* 大厅摘要进程内缓存（30 秒）：避免每次首屏都重算两个大派生数据集；
   上传/恢复时立即失效，保证卡片数据不滞后。 */
const HUB_SUMMARY_CACHE = new Map();
const hubSummaryPath = wh => `data/store/${wh}/hub-summary.json`;
/* 摘要缓存签名：只随「核验表 / 商品汇总」版本变化，上传新文件后自动失配重算 */
function hubSummarySignature(mf) {
  const m = (mf && mf.modules) || {};
  const ts = k => (m[k] && m[k].current && m[k].current.ts) || "";
  const pair = [ts("order-check"), ts("goods-summary")];
  return pair.some(Boolean) ? pair.join("|") : "";
}
/* 派生数据集落盘缓存：每次请求都要解压+解析几十 MB 快照（order-check / region-stock / abc-analysis）再重算，
   既慢（每个接口 5~12s）又容易在冷启动时内存超限返回 502，前端只能退回 12-26 的旧内置快照。
   按「所依赖模块的当前版本号」做签名，签名一致直接读回上次算好的派生结果；任一模块上传后签名变化自动重算。 */
function datasetCachePath(wh, kind) { return `data/store/${wh}/cache/${kind}.json`; }
/* 派生算法或时间口径变更时递增版本号，让旧缓存自动失效 */
const DATASET_CACHE_VERSION = "v3";
function datasetSignature(mf, keys) {
  const m = (mf && mf.modules) || {};
  const ts = k => (m[k] && m[k].current && m[k].current.ts) || "-";
  return DATASET_CACHE_VERSION + "|" + keys.map(k => `${k}:${ts(k)}`).join("|");
}
async function warehouseDataset(wh, kind, base, opts = {}) {
  const keys = kind === "store-analysis"
    ? [...new Set([...warehouseData.MODULE_OF["store-analysis"], ...warehouseData.MODULE_OF["dashboard"], ...warehouseData.MODULE_OF["inventory-analysis"]])]
    : (warehouseData.MODULE_OF[kind] || []);
  let mf;
  try { mf = await loadManifest(wh); }
  catch (_) { mf = blankManifest(wh); }
  const hasAny = keys.some(k => mf.modules && mf.modules[k] && mf.modules[k].current && mf.modules[k].current.ts);
  const sig = hasAny ? datasetSignature(mf, keys) : "";
  /* 命中缓存：不再读取/解析任何快照，直接返回上次成功合成的结果 */
  if (sig && !opts.fresh) {
    try {
      const buf = await blobReadRaw(await getDataStore(), datasetCachePath(wh, kind));
      if (buf) {
        const c = JSON.parse(buf.toString("utf8"));
        if (c && c.sig === sig && c.data && c.meta) return { data: c.data, meta: { ...c.meta, cached: true } };
      }
    } catch (_) {}
  }
  let bundle;
  try { bundle = await warehouseData.loadBundle(wh, keys, mf); }
  catch (e) { return { data: base, meta: { warehouse: wh, source: "builtin", error: e.message } }; }
  const meta = { ...warehouseData.info(bundle, kind), derived: false };
  if (!bundle.hasUploads) return { data: base, meta };
  let derived = null;
  try {
    if (kind === "dashboard") derived = warehouseData.buildDashboard(bundle, base);
    else if (kind === "supplier-stock") derived = warehouseData.buildSupplierStock(bundle, base);
    else if (kind === "inventory-analysis") derived = warehouseData.buildInventory(bundle, base);
    else if (kind === "shortage") derived = warehouseData.buildShortage(bundle, base);
    else if (kind === "product-lifecycle") derived = warehouseData.buildProductLifecycle(bundle);
    else if (kind === "store-analysis") {
      const { inventoryData } = await import("./_inventory.generated.js");
      const dash = warehouseData.buildDashboard(bundle, seedData) || seedData;
      const inv = warehouseData.buildInventory(bundle, inventoryData) || inventoryData;
      derived = warehouseData.buildStoreAnalysis(bundle, base, dash, inv);
    }
  } catch (e) {
    console.error("warehouse dataset derive failed:", wh, kind, e);
    meta.error = [meta.error, `在线数据合成失败（${String(e.message || e).slice(0, 160)}）`].filter(Boolean).join("；");
  }
  meta.derived = !!derived;
  if (!derived && bundle.hasUploads) {
    const missing = keys.filter(k => !bundle.modules[k]);
    meta.error = [meta.error, `上传模块尚未合成看板（缺少或无法读取：${missing.join("、") || "无"}${bundle.warnings && bundle.warnings.length ? "；" + bundle.warnings.join("；") : ""}）`].filter(Boolean).join("；");
  }
  /* 合成失败时也不能让页面显示过期时间戳：至少标注当前实际使用的基础文件与时间 */
  if (derived) {
    meta.updatedAt = derived.updatedAt || meta.updatedAt;
    meta.dataDate = derived.asOf || derived.date || meta.dataDate;
  }
  /* 写回落盘缓存（失败不影响本次响应）：下次任意实例直接命中，不再重走大快照解析 */
  if (derived && sig) {
    try {
      await (await getDataStore()).set(datasetCachePath(wh, kind), JSON.stringify({ sig, at: stamp(), data: derived, meta }));
    } catch (_) {}
  }
  return { data: derived || base, meta };
}
function warehouseOf(request) {
  const url = new URL((request && request.url) || "https://edgeone.local", "https://edgeone.local");
  return normalizeWarehouse(url.searchParams.get("warehouse"));
}

/* ---------- 轻量 ZIP 打包器（内联于此，避免跨目录 import 在部署打包时无法解析） ---------- */
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}
function zipFiles(files) {
  const chunks = [], central = [];
  const now = new Date();
  const dosTime = ((now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1)) & 0xFFFF;
  const dosDate = (((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate()) & 0xFFFF;
  let offset = 0;
  for (const f of files) {
    const nameBuf = Buffer.from(f.name, "utf8");
    const flag = 0x0800, method = 8;
    const comp = zlib.deflateRawSync(f.data, { level: 6 });
    const crc = crc32(f.data);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4); lh.writeUInt16LE(flag, 6); lh.writeUInt16LE(method, 8);
    lh.writeUInt16LE(dosTime, 10); lh.writeUInt16LE(dosDate, 12);
    lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(comp.length, 18); lh.writeUInt32LE(f.data.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26); lh.writeUInt16LE(0, 28);
    chunks.push(lh, nameBuf, comp);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(flag, 8); ch.writeUInt16LE(method, 10);
    ch.writeUInt16LE(dosTime, 12); ch.writeUInt16LE(dosDate, 14);
    ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(comp.length, 20); ch.writeUInt32LE(f.data.length, 24);
    ch.writeUInt16LE(nameBuf.length, 28); ch.writeUInt16LE(0, 30); ch.writeUInt16LE(0, 32);
    ch.writeUInt16LE(0, 34); ch.writeUInt16LE(0, 36); ch.writeUInt32LE(0, 38);
    ch.writeUInt32LE(offset, 42);
    central.push(ch, nameBuf);
    offset += lh.length + nameBuf.length + comp.length;
  }
  const centralBuf = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4); eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(files.length, 8); eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12); eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...chunks, centralBuf, eocd]);
}

function requireData(value, name) {
  if (!value) throw new Error(`云端缺少内置数据：${name}`);
  return value;
}
function querySuppliers(url) {
  return url.searchParams.getAll("suppliers")
    .flatMap(s => s.split(","))
    .map(s => s.trim())
    .filter(Boolean);
}

/* ---------- 原有只读数据接口 ---------- */
async function handleShortage(request) {
  const { shortageData, shortageReasons } = await import("./_shortage.generated.js");
  const wh = warehouseOf(request);
  const fresh = new URL((request && request.url) || "https://edgeone.local", "https://edgeone.local").searchParams.get("fresh") === "1";
  const { data, meta } = await warehouseDataset(wh, "shortage", requireData(shortageData, "shortage.json"), { fresh });
  const result = JSON.parse(JSON.stringify(data));
  const d = result.currentDate || result.date || "";
  if (Array.isArray(result.shortageList)) {
    result.shortageList = result.shortageList.map(r => ({
      ...r,
      reason: (shortageReasons || {})[`${d}|${r.code}`] || r.reason || ""
    }));
  }
  return json({ ok: true, data: result, ...meta }, 200, request);
}
async function handleSupplierExport(url, request) {
  if (!requireAdmin(request)) return json({ ok:false, error:"只读账号无数据导出权限，请使用管理员账号 yjccg" }, 403, request);
  const { exportManifest, exportFiles, supplierStockData } = await import("./_exports.generated.js").then(async m => ({
    ...m, ...(await import("./_supplier.generated.js"))
  }));
  const manifest = requireData(exportManifest, "supplier-export-manifest.json");
  const wanted = querySuppliers(url);
  const wh = normalizeWarehouse(url.searchParams.get("warehouse"));
  const wn = WAREHOUSES[wh] || WAREHOUSES.tongren;
  /* 当前仓库上传了核验表时，直接按该仓库供货数据生成导出文件 */
  let mf; try { mf = await loadManifest(wh); } catch (_) { mf = blankManifest(wh); }
  const bundle = await warehouseData.loadBundle(wh, ["order-check"], mf);
  let files = [], asOf = manifest.asOf || "当日", basis = manifest.basis || "", count = 0;
  if (bundle.hasUploads) {
    const sup = warehouseData.buildSupplierStock(bundle, supplierStockData) || supplierStockData;
    const gen = warehouseData.warehouseSupplierExport(bundle, sup, wanted);
    files = gen.files; asOf = gen.asOf || asOf; basis = gen.basis || basis; count = gen.count;
  } else {
    const entries = Object.entries(manifest.files || {});
    const selected = wanted.length ? entries.filter(([supplier]) => wanted.includes(supplier)) : entries;
    files = selected.map(([supplier, fileName]) => {
      const b64 = exportFiles[fileName];
      if (!b64) throw new Error(`云端缺少导出文件：${fileName}（${supplier}）`);
      return { name: fileName, data: Buffer.from(b64, "base64") };
    });
    count = selected.length;
  }
  const readme = [
    `供应商2027年1月${wn}备货需求表 - 导出说明`,
    "",
    `数据日期：${asOf}`,
    `供应商数量：${count}`,
    "",
    "口径说明：" + basis,
    "文件命名：每个供应商对应一个独立的 Excel 文件，文件名含供应商名称。",
    "月计划需求量≤0 的商品已默认删除，不纳入备货需求表。"
  ].join("\n");
  files.push({ name: "导出说明.txt", data: Buffer.from(readme, "utf8") });
  const buffer = zipFiles(files);
  const name = `供应商2027年1月${wn}备货需求表_${count}家_${asOf}.zip`;
  return binary(buffer, "application/zip", name, request);
}
async function handleWarningExport(type, request) {
  if (!requireAdmin(request)) return json({ ok:false, error:"只读账号无数据导出权限，请使用管理员账号 yjccg" }, 403, request);
  const { exportFiles } = await import("./_exports.generated.js");
  const url = urlOf(request);
  const wh = normalizeWarehouse(url.searchParams.get("warehouse"));
  let mf; try { mf = await loadManifest(wh); } catch (_) { mf = blankManifest(wh); }
  const bundle = await warehouseData.loadBundle(wh, ["order-check", "ande-warning"], mf);
  if (bundle.hasUploads) {
    const { shortageData } = await import("./_shortage.generated.js");
    const sh = warehouseData.buildShortage(bundle, shortageData);
    if (sh) {
      const data = warehouseData.warehouseWarningExport(sh, type);
      const filename = `${type === "expiry" ? "临期商品预警" : "滞销商品预警"}_${sh.currentDate || sh.date || "当日"}.xlsx`;
      return binary(data, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", filename, request);
    }
  }
  const b64 = exportFiles[`${type}.xlsx`];
  if (!b64) throw new Error(`云端缺少导出文件：${type}.xlsx`);
  const filename = `${type === "expiry" ? "临期商品预警" : "滞销商品预警"}_${(seedData || {}).date || (seedData || {}).asOf || "当日"}.xlsx`;
  return binary(Buffer.from(b64, "base64"), "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", filename, request);
}
function urlOf(request) {
  return new URL((request && request.url) || "https://edgeone.local", "https://edgeone.local");
}

/* ---------- 在线版：13 模块独立上传 / 历史自动保存 / 数据倒查 ---------- */
async function handleModules(url, request) {
  const wh = normalizeWarehouse(url.searchParams.get("warehouse"));
  let manifest, warning = "";
  try {
    manifest = await loadManifest(wh);
  } catch (e) {
    /* 存储未配置或短暂不可用时仍返回模块目录，避免面板整体加载失败 */
    manifest = blankManifest(wh);
    warning = e.message || "云端存储暂不可用";
  }
  const list = MODULES.map(m => {
    const state = manifest.modules[m.key] || { current: null, history: [] };
    const history = Array.isArray(state.history) ? state.history : [];
    return {
      ...m,
      name: wh === "tongren" ? m.name : String(m.name).replace(/铜仁云聚仓/g, WAREHOUSES[wh]),
      uploaded: !!state.current,
      current: state.current || null,
      historyCount: history.length
    };
  });
  return json({ ok: true, warehouse: wh, warehouseName: WAREHOUSES[wh], updatedAt: manifest.updatedAt,
    source: list.some(m => m.uploaded) ? "uploaded" : "builtin",
    warning, storage: "edgeone-blob", modules: list }, 200, request);
}
async function handleHistory(url, request) {
  const wh = normalizeWarehouse(url.searchParams.get("warehouse"));
  const key = normalizeModule(url.searchParams.get("module"));
  let manifest, warning = "";
  try {
    manifest = await loadManifest(wh);
  } catch (e) {
    manifest = blankManifest(wh);
    warning = e.message || "云端存储暂不可用";
  }
  const state = manifest.modules[key] || { current: null, history: [] };
  return json({
    ok: true, warehouse: wh, module: key,
    moduleName: MODULE_BY_KEY.get(key).name,
    current: state.current || null, warning,
    history: Array.isArray(state.history) ? state.history.slice().reverse() : []
  }, 200, request);
}
async function handleSnapshot(url, request) {
  const wh = normalizeWarehouse(url.searchParams.get("warehouse"));
  const key = normalizeModule(url.searchParams.get("module"));
  const ts = String(url.searchParams.get("ts") || "").trim();
  if (!/^\d{8}_\d{6}(_\d+)?$/.test(ts)) throw httpError("无效的历史版本标识", 400);
  const snapshot = await ghGetFile(snapshotPath(wh, key, ts));
  if (!snapshot) throw httpError("未找到该历史版本", 404);
  return json({ ok: true, warehouse: wh, module: key, ts, snapshot }, 200, request);
}
async function handleUploadChunk(request) {
  const user = requireAdmin(request);
  if (!user) return json({ ok: false, error: "当前账号没有上传权限，请使用管理员账号" }, 403, request);
  let body;
  try { body = await request.json(); } catch (_) { return json({ ok: false, error: "分片请求体格式错误" }, 400, request); }
  const content = String(body.content || "").replace(/\s+/g, "");
  if (!content || !/^[A-Za-z0-9+/=]+$/.test(content)) {
    return json({ ok: false, error: "无效的分片内容" }, 400, request);
  }
  /* 未 4 对齐的 base64 分片单独解码会产生错位字节，拒绝入库并提示刷新页面，避免静默写坏快照 */
  if (content.length % 4 !== 0) {
    return json({ ok: false, error: "上传分片编码未对齐，请刷新页面后重新上传" }, 400, request);
  }
  if (Buffer.byteLength(content, "ascii") > CHUNK_MAX_BYTES) {
    return json({ ok: false, error: "分片超过 3MB 上限" }, 413, request);
  }
  const blob = await ghFetch("git/blobs", { method: "POST", body: JSON.stringify({ content, encoding: "base64" }) });
  if (!blob || !blob.sha) throw new Error("分片保存失败，请重试");
  return json({ ok: true, sha: blob.sha }, 200, request);
}
async function handleUpload(request) {
  const user = requireAdmin(request);
  if (!user) return json({ ok: false, error: "当前账号没有上传权限，请使用管理员账号" }, 403, request);
  let body;
  try { body = await request.json(); } catch (_) { return json({ ok: false, error: "请求体格式错误" }, 400, request); }
  const wh = normalizeWarehouse(body.warehouse);
  const key = normalizeModule(body.module);
  HUB_SUMMARY_CACHE.delete(wh);
  let sheets = body.sheets;
  const chunkShas = Array.isArray(body.chunks)
    ? body.chunks.filter(x => typeof x === "string" && /^[0-9a-f]{40}$/.test(x))
    : null;
  if (chunkShas && (!chunkShas.length || chunkShas.length !== body.chunks.length || chunkShas.length > 80)) {
    return json({ ok: false, error: "无效的分片列表，请重新上传" }, 400, request);
  }
  /* 新版大文件直存路径：分片 blob 直接挂到最终快照树，无需回读解压重组 */
  const directParts = !!(chunkShas && body.gzipParts);
  if (directParts) {
    if (Number(body.rawBytes || 0) > MAX_CHUNKED_BYTES) {
      return json({ ok: false, error: "模块数据超过 120MB 上限，请精简后上传" }, 413, request);
    }
  } else if (chunkShas) {
    /* 兼容旧版分片：回读并解压分片还原 sheets */
    const b64Parts = new Array(chunkShas.length);
    const queue = chunkShas.map((sha, i) => ({ sha, i }));
    await Promise.all(Array.from({ length: Math.min(3, queue.length) }, async () => {
      while (queue.length) {
        const { sha, i } = queue.shift();
        const blob = await ghFetch(`git/blobs/${sha}`);
        if (!blob || !blob.content) throw new Error("历史分片读取失败，请重新上传");
        b64Parts[i] = blob.content.replace(/\s+/g, "");
      }
    }));
    let raw = Buffer.concat(b64Parts.map(s => Buffer.from(String(s || "").replace(/\s+/g, ""), "base64")));
    if (body.gzip) raw = zlib.gunzipSync(raw);
    if (raw.length > MAX_CHUNKED_BYTES) {
      return json({ ok: false, error: "模块数据超过 120MB 上限，请精简后上传" }, 413, request);
    }
    try {
      const parsed = JSON.parse(raw.toString("utf8"));
      sheets = parsed.sheets || parsed;
    } catch (_) { return json({ ok: false, error: "分片数据解压后格式错误，请重新上传" }, 400, request); }
  }
  if (!directParts) {
    if (!sheets || typeof sheets !== "object" || Array.isArray(sheets)) {
      return json({ ok: false, error: "缺少解析后的工作表数据" }, 400, request);
    }
    const payloadStr = JSON.stringify({ sheets });
    if (!chunkShas && Buffer.byteLength(payloadStr, "utf8") > MAX_UPLOAD_BYTES) {
      return json({ ok: false, error: "模块数据超过 32MB 上限，请精简后上传" }, 413, request);
    }
  }
  /* 重构为 commitManifest 时遗漏了 filename/meta 声明，导致小文件直传必然抛「meta is not defined」 */
  const filename = String(body.filename || `${MODULE_BY_KEY.get(key).name}.xlsx`).slice(0, 160);
  const sheetsObj = sheets || {};
  const meta = {
    filename,
    uploadedAt: stamp(),
    uploadedBy: user.username,
    commitSha: "",
    sheetNames: directParts
      ? (Array.isArray(body.sheetNames) ? body.sheetNames.slice(0, 80) : [])
      : Object.keys(sheetsObj),
    rowCount: directParts
      ? (Number(body.rowCount) || 0)
      : Object.values(sheetsObj).reduce((s, rows) => s + (Array.isArray(rows) ? rows.length : 0), 0)
  };
  if (directParts) meta.gzipParts = chunkShas.length;
  let prevCurrent = null, prevHistory = null;
  const { result } = await commitManifest(wh, (mf) => {
    const state = mf.modules[key] || { current: null, history: [] };
    const history = Array.isArray(state.history) ? state.history : [];
    prevCurrent = state.current || null;
    prevHistory = history.slice();
    let ts = fileStamp();
    if (history.some(h => h.ts === ts)) ts = `${ts}_${history.length + 1}`;
    const meta2 = { ...meta, ts, commitSha: "" };
    const nextHistory = history.concat([meta2]).slice(-60);
    mf.modules[key] = { current: meta2, history: nextHistory };
    const files = directParts
      ? buildDirectGzipFiles(wh, key, ts, chunkShas, { ts, warehouse: wh, module: key, filename, sheetNames: meta.sheetNames, rowCount: meta.rowCount }, mf)
      : buildSnapshotFiles(wh, key, ts, { ...meta2, warehouse: wh, module: key, moduleName: MODULE_BY_KEY.get(key).name, sheets }, mf);
    return { files, result: { ts, meta2 } };
  });
  const { ts, meta2 } = result;
  const verified = await verifyCurrent(wh, key, ts, 3000);
  if (!verified) {
    await rollbackSnapshot(wh, key, ts, prevCurrent, prevHistory);
    throw new Error(`数据写入后当前版本切换未生效，已回滚到上一版本，请重试`);
  }
  /* 快照内容回读校验：写坏的数据绝不能留在当前版本，否则看板会静默退回内置旧数据 */
  const readback = await verifySnapshotReadable(wh, key, ts, meta.rowCount, { strictRows: !directParts });
  if (!readback.ok) {
    await rollbackSnapshot(wh, key, ts, prevCurrent, prevHistory);
    throw new Error(`快照回读校验失败（${readback.error}），已回滚到上一版本，请重新上传`);
  }
  return json({
    ok: true, verified: true, warehouse: wh, module: key, moduleName: MODULE_BY_KEY.get(key).name,
    ts, filename, rowCount: readback.rowCount, commitSha: meta2.commitSha, uploadedAt: meta2.uploadedAt,
    message: `已更新【${WAREHOUSES[wh]}】的【${MODULE_BY_KEY.get(key).name}】模块，共 ${readback.rowCount} 行，历史版本已自动保存`
  }, 200, request);
}

async function handleRestore(request) {
  const user = requireAdmin(request);
  if (!user) return json({ ok: false, error: "当前账号没有恢复权限" }, 403, request);
  let body;
  try { body = await request.json(); } catch (_) { return json({ ok: false, error: "请求体格式错误" }, 400, request); }
  const wh = normalizeWarehouse(body.warehouse);
  const key = normalizeModule(body.module);
  HUB_SUMMARY_CACHE.delete(wh);
  const ts = String(body.ts || "").trim();
  if (!/^\d{8}_\d{6}(_\d+)?$/.test(ts)) throw httpError("无效的历史版本标识", 400);
  const oldPath = snapshotPath(wh, key, ts);
  const idx = await ghGetRawJson(oldPath);
  if (!idx) throw httpError("未找到该历史版本", 404);
  const snap0 = await ghGetFile(oldPath);
  if (!snap0 || !snap0.sheets) throw httpError("该历史版本内容缺失（快照分片可能已清理），无法恢复", 409);
  const { result } = await commitManifest(wh, (mf) => {
    const state = mf.modules[key] || { current: null, history: [] };
    const history = Array.isArray(state.history) ? state.history : [];
    let newTs = fileStamp();
    if (history.some(h => h.ts === newTs)) newTs = `${newTs}_${history.length + 1}`;
    const meta = {
      ts: newTs, filename: `恢复自 ${ts}_${idx.filename || ""}`,
      uploadedAt: stamp(), uploadedBy: user.username, commitSha: "",
      restoredFrom: ts, sheetNames: idx.sheetNames || [],
      rowCount: idx.rowCount || 0
    };
    const files = buildSnapshotFiles(wh, key, newTs, { ...meta, warehouse: wh, module: key, moduleName: MODULE_BY_KEY.get(key).name, sheets: snap0.sheets }, mf);
    mf.modules[key] = { current: meta, history: history.concat([meta]).slice(-60) };
    return { files, result: { newTs, meta } };
  });
  const { newTs, meta } = result;
  const verified = await verifyCurrent(wh, key, newTs, 3000);
  return json({
    ok: true, verified, warehouse: wh, module: key, ts: newTs, restoredFrom: ts, commitSha: meta.commitSha,
    message: `已将【${WAREHOUSES[wh]}】的【${MODULE_BY_KEY.get(key).name}】恢复到 ${ts} 版本，原历史记录保留`
  }, 200, request);
}



/* ---------- 原文件暂存区：浏览器不解析 Excel，仅直传原文件分片；云端后台解析并更新 ---------- */
const STAGING_PREFIX = "data/staging";
const STAGE_MAX_BYTES = 120 * 1024 * 1024;
const STAGE_CHUNK_MAX = 2 * 1024 * 1024; /* 1MB 原文件 → 约 1.4MB base64，远低于 EdgeOne 6MB 请求体上限 */
let XLSX_LIB = null;
async function loadServerXlsx() {
  if (XLSX_LIB) return XLSX_LIB;
  const m = await import("./_xlsx.generated.js");
  XLSX_LIB = m.default || m;
  return XLSX_LIB;
}
/* 检验表等 Excel 文件带打开密码：社区版 SheetJS 不支持 OOXML 解密，
   服务端用 office-crypto 解密 OLE2 加密工作簿后再解析。 */
const XLSX_PASSWORD = "52511314";
async function decryptXlsxBuffer(buf) {
  const isEncrypted = buf && buf.length >= 8 && buf[0] === 0xD0 && buf[1] === 0xCF
    && buf[2] === 0x11 && buf[3] === 0xE0 && buf[4] === 0xA1 && buf[5] === 0xB1;
  if (!isEncrypted) return buf;
  const { decryptWorkbookBuffer } = await import("./_office-crypto.generated.js");
  return decryptWorkbookBuffer(buf, XLSX_PASSWORD);
}
function stagingBase(wh, key, uploadId) { return `${STAGING_PREFIX}/${wh}/${key}/${uploadId}`; }
function stagingMetaPath(wh, key, uploadId) { return `${stagingBase(wh, key, uploadId)}.meta.json`; }
function stagingPartPath(wh, key, uploadId, i) { return `${stagingBase(wh, key, uploadId)}.p${i}.bin`; }
function base64Chunks(b64, size) {
  const out = [];
  for (let i = 0; i < b64.length; i += size) out.push(b64.slice(i, i + size));
  return out;
}
async function createBlobFromBase64(content) {
  const blob = await ghFetch("git/blobs", { method: "POST", body: JSON.stringify({ content, encoding: "base64" }) });
  if (!blob || !blob.sha) throw new Error("GitHub 分片保存失败");
  return blob.sha;
}
async function parallelMap(items, limit, worker) {
  const out = new Array(items.length);
  const queue = items.map((item, i) => ({ item, i }));
  await Promise.all(Array.from({ length: Math.min(limit, queue.length) }, async () => {
    while (queue.length) { const { item, i } = queue.shift(); out[i] = await worker(item); }
  }));
  return out;
}
function parseStagingParams(url, request, strict = true) {
  const q = url.searchParams;
  const uploadId = String(q.get("uploadId") || (request && request.body && request.body.uploadId) || "").trim();
  const wh = normalizeWarehouse(q.get("warehouse"));
  const key = normalizeModule(q.get("module"));
  if (!/^\d{8}_\d+_[a-z0-9]{4,16}$/.test(uploadId)) throw httpError("无效的上传任务标识", 400);
  return { uploadId, wh, key };
}
async function saveStagingMeta(meta, extraFiles = []) {
  const { uploadId } = meta, wh = meta.warehouse, key = meta.module;
  await ghCommit([
    ...extraFiles,
    { path: stagingMetaPath(wh, key, uploadId), content: JSON.stringify(meta, null, 2) + "\n" }
  ], `[dashboard] 暂存区状态 ${MODULE_BY_KEY.get(key).name} ${uploadId} ${meta.status}`);
}
async function parseWorkbookSheets(buf) {
  const XLSX = XLSX_LIB;
  const sheets = {};
  try {
    const wb = XLSX.read(buf, { type: "buffer", cellDates: false, raw: true, password: XLSX_PASSWORD });
    for (const name of wb.SheetNames || []) {
      const ws = wb.Sheets[name];
      if (!ws) continue;
      const rows = XLSX.utils.sheet_to_json(ws, { header: 1, raw: true, blankrows: false });
      const compact = [];
      for (const r of rows) {
        if (!Array.isArray(r)) continue;
        let end = r.length;
        while (end > 0 && (r[end - 1] === "" || r[end - 1] === null || r[end - 1] === undefined)) end--;
        if (end > 0) compact.push(end === r.length ? r : r.slice(0, end));
      }
      sheets[name] = compact;
    }
  } catch (e) { /* SheetJS 读取失败时交由流式解析兜底 */ }
  const total = Object.keys(sheets).reduce((s, n) => s + (Array.isArray(sheets[n]) ? sheets[n].length : 0), 0);
  if (!total) {
    /* 部分 ERP 导出的 xlsx 工作表 dimension 写成 A1，SheetJS 会判为空表；
       且这类文件 sheetN.xml 可达数百 MB，整表读成字符串会超限。
       此时改用流式解析（内存占用与表体积无关）。 */
    try {
      const { parseWorkbookSheetsStreaming } = await import("./_xlsx-stream.js");
      const streamed = await parseWorkbookSheetsStreaming(buf);
      if (streamed && Object.keys(streamed).length) {
        for (const k of Object.keys(streamed)) sheets[k] = streamed[k];
      }
    } catch (e) { /* 流式解析也失败时保持空表，由上层给出可读错误 */ }
  }
  return sheets;
}
async function workbookToSheets(buf) {
  await loadServerXlsx();
  return await parseWorkbookSheets(await decryptXlsxBuffer(buf));
}
/* 后台处理拆为两步，避免单次云函数超过 EdgeOne 120 秒上限：
   第一步：读暂存原文件 → 云端解析 Excel → 压缩为快照分片并保存 SHA
   第二步（下次轮询）：仅做一次轻量原子提交，写入正式存储并清理暂存区 */
async function processStaging(meta) {
  const { uploadId, parts } = meta, wh = meta.warehouse, key = meta.module;
  try {
    if (meta.stage === "sheets_ready") {
      const snapShas = meta.snapShas || [];
      if (!snapShas.length) throw new Error("快照分片缺失，请重新上传");
      const { result } = await commitManifest(wh, (mf) => {
        invalidateManifest(wh);
        let ts = fileStamp();
        const state = mf.modules[key] || { current: null, history: [] };
        const history = Array.isArray(state.history) ? state.history : [];
        if (history.some(h => h.ts === ts)) ts = `${ts}_${history.length + 1}`;
        const snapshotMeta = {
          ts, filename: meta.filename, uploadedAt: stamp(), uploadedBy: meta.uploadedBy,
          commitSha: "", sheetNames: meta.sheetNames || [], rowCount: meta.rowCount || 0, gzipParts: snapShas.length
        };
        mf.modules[key] = { current: snapshotMeta, history: history.concat([snapshotMeta]).slice(-60) };
        const files = buildDirectGzipFiles(wh, key, ts, snapShas,
          { ts, warehouse: wh, module: key, filename: meta.filename, sheetNames: snapshotMeta.sheetNames, rowCount: snapshotMeta.rowCount }, mf);
        for (let i = 0; i < parts; i++) files.push({ path: stagingPartPath(wh, key, uploadId, i), delete: true });
        return { files, result: { ts, snapshotMeta } };
      });
      const ts = result.ts;
      const verified = await verifyCurrent(wh, key, ts, 4000);
      if (!verified) throw new Error("数据已写入但当前版本切换未生效，请稍后刷新确认，勿重复上传");
      meta.status = "done";
      delete meta.stage;
      delete meta.snapShas;
      meta.ts = ts;
      meta.processedAt = stamp();
      meta.message = `已更新【${WAREHOUSES[wh]}】的【${MODULE_BY_KEY.get(key).name}】模块，历史版本已自动保存`;
    } else {
      meta.status = "processing";
      meta.stage = "parsing";
      meta.updatedAt = stamp();
      await saveStagingMeta(meta);
      await loadServerXlsx();
      /* 1) 直接按暂存区路径读取原文件二进制分片并还原 Excel Buffer。
         旧实现先 ghTreeMap() 拿到的已是 Blob key（data/staging/...），再用它拼
         git/blobs/<key> 去 blobs/ 目录找，必然「分片读取失败」；这里改为按 key 直读。 */
      const store = await getDataStore();
      const partPaths = Array.from({ length: parts }, (_, i) => stagingPartPath(wh, key, uploadId, i));
      /* 各分片是被切开的同一个文件，按序拼接后仍是一份完整 ZIP */
      const bufs = await parallelMap(partPaths, 3, async (p) => {
        const buf = await blobReadRaw(store, p);
        if (!buf || !buf.length) throw new Error("暂存区原文件分片缺失，请重新上传");
        return buf;
      });
      const fileBuf = Buffer.concat(bufs);
      /* 2) 云端解析 Excel（浏览器完全不参与解析，避免假死）。
         注意 workbookToSheets 是异步函数，漏写 await 会把 Promise 当表对象，
         导致 sheetNames=[]、rowCount=0，并把空快照当成当前版本提交。 */
      const sheets = await workbookToSheets(fileBuf);
      const sheetNames = Object.keys(sheets);
      const rowCount = sheetNames.reduce((s, n) => s + (Array.isArray(sheets[n]) ? sheets[n].length : 0), 0);
      if (!rowCount) throw new Error("Excel 解析后未得到有效数据行，请确认文件内容完整");
      /* 3) 压缩为直存分片并暂存 blob SHA，供下一步轻量提交 */
      const raw = Buffer.from(JSON.stringify({
        sheets, sheetNames, rowCount, filename: meta.filename, warehouse: wh, module: key
      }), "utf8");
      const gzB64 = zlib.gzipSync(raw, { level: 6 }).toString("base64");
      /* 分片长度须为 4 的倍数，否则各片单独 base64 解码会跨边界错位损坏快照 */
      meta.snapShas = await parallelMap(base64Chunks(gzB64, Math.round(1.6 * 1024 * 1024 / 4) * 4), 3, createBlobFromBase64);
      meta.sheetNames = sheetNames;
      meta.rowCount = rowCount;
      meta.stage = "sheets_ready";
      meta.status = "processing";
    }
    delete meta.error;
  } catch (e) {
    meta.status = "error";
    meta.error = e.message || "后台解析失败";
  }
  meta.updatedAt = stamp();
  await saveStagingMeta(meta);
  return meta;
}
async function handleStagingChunk(request) {
  const user = requireAdmin(request);
  if (!user) return json({ ok: false, error: "当前账号没有上传权限，请使用管理员账号" }, 403, request);
  let body;
  try { body = await request.json(); } catch (_) { return json({ ok: false, error: "暂存分片格式错误" }, 400, request); }
  const content = String(body.content || "").replace(/\s+/g, "");
  if (!content || !/^[A-Za-z0-9+/=]+$/.test(content)) return json({ ok: false, error: "无效的分片内容" }, 400, request);
  if (content.length % 4 !== 0) return json({ ok: false, error: "分片编码未对齐，请刷新页面后重新上传" }, 400, request);
  if (Buffer.byteLength(content, "ascii") > STAGE_CHUNK_MAX) return json({ ok: false, error: "暂存分片超过 2MB 上限" }, 413, request);
  return json({ ok: true, sha: await createBlobFromBase64(content) }, 200, request);
}
async function handleStagingCommit(request) {
  const user = requireAdmin(request);
  if (!user) return json({ ok: false, error: "当前账号没有上传权限，请使用管理员账号" }, 403, request);
  let body;
  try { body = await request.json(); } catch (_) { return json({ ok: false, error: "请求体格式错误" }, 400, request); }
  const uploadId = String(body.uploadId || "").trim();
  if (!/^\d{8}_\d+_[a-z0-9]{4,16}$/.test(uploadId)) return json({ ok: false, error: "无效的上传任务标识" }, 400, request);
  const wh = normalizeWarehouse(body.warehouse), key = normalizeModule(body.module);
  HUB_SUMMARY_CACHE.delete(wh);
  const shas = Array.isArray(body.shas) ? body.shas.filter(x => typeof x === "string" && /^[0-9a-f]{40}$/.test(x)) : [];
  if (!shas.length || shas.length > 60 || shas.length !== body.shas.length) return json({ ok: false, error: "无效的原文件分片列表" }, 400, request);
  const size = Number(body.size) || 0;
  if (size > STAGE_MAX_BYTES) return json({ ok: false, error: "原文件超过 120MB 上限" }, 413, request);
  const meta = {
    uploadId, warehouse: wh, module: key,
    filename: String(body.filename || `${MODULE_BY_KEY.get(key).name}.xlsx`).slice(0, 160),
    size, parts: shas.length, status: "queued",
    createdAt: stamp(), updatedAt: stamp(), uploadedBy: user.username
  };
  const files = shas.map((sha, i) => ({ path: stagingPartPath(wh, key, uploadId, i), sha }));
  files.push({ path: stagingMetaPath(wh, key, uploadId), content: JSON.stringify(meta, null, 2) + "\n" });
  await ghCommit(files, `[dashboard] 暂存原文件 ${WAREHOUSES[wh]} ${MODULE_BY_KEY.get(key).name} ${uploadId}`);
  return json({ ok: true, uploadId, status: "queued", parts: shas.length, message: "原文件已上传至云端暂存区，等待后台更新" }, 200, request);
}
/* ---------- EdgeOne Blob 直传暂存区：浏览器一次性 PUT 压缩数据，无分片、不过云函数请求体 ---------- */
let BLOB_STORE = null;
async function getBlobStore() {
  if (BLOB_STORE) return BLOB_STORE;
  try {
    const m = await import("@edgeone/pages-blob");
    BLOB_STORE = m.getStore({ name: STAGING_STORE_NAME, consistency: "strong" });
    return BLOB_STORE;
  } catch (e) { throw new Error("云端 Blob 暂存区不可用：" + (e.message || e)); }
}
async function handleBlobUploadUrl(request) {
  const user = requireAdmin(request);
  if (!user) return json({ ok: false, error: "当前账号没有上传权限，请使用管理员账号" }, 403, request);
  let body;
  try { body = await request.json(); } catch (_) { return json({ ok: false, error: "请求体格式错误" }, 400, request); }
  const uploadId = String(body.uploadId || "").trim();
  if (!/^\d{8}_\d+_[a-z0-9]{4,16}$/.test(uploadId)) return json({ ok: false, error: "无效的上传任务标识" }, 400, request);
  const wh = normalizeWarehouse(body.warehouse), key = normalizeModule(body.module);
  const idx = Math.max(0, Math.min(8, Number(body.index) || 0));
  const store = await getBlobStore();
  const objectKey = `staging/${wh}/${key}/${uploadId}.gz${idx ? "." + idx : ""}`;
  const { url, key: signedKey, expiresAt } = await store.createUploadUrl(objectKey, {
    expireSeconds: 1800, contentType: "application/octet-stream"
  });
  return json({ ok: true, url, key: signedKey || objectKey, expiresAt }, 200, request);
}
async function handleBlobCommit(request) {
  const user = requireAdmin(request);
  if (!user) return json({ ok: false, error: "当前账号没有上传权限，请使用管理员账号" }, 403, request);
  let body;
  try { body = await request.json(); } catch (_) { return json({ ok: false, error: "请求体格式错误" }, 400, request); }
  const uploadId = String(body.uploadId || "").trim();
  if (!/^\d{8}_\d+_[a-z0-9]{4,16}$/.test(uploadId)) return json({ ok: false, error: "无效的上传任务标识" }, 400, request);
  const wh = normalizeWarehouse(body.warehouse), key = normalizeModule(body.module);
  const blobKeys = Array.isArray(body.blobKeys) ? body.blobKeys.filter(x => typeof x === "string" && x.startsWith("staging/")) : [];
  if (!blobKeys.length || blobKeys.length > 9) return json({ ok: false, error: "缺少有效的暂存文件标识" }, 400, request);
  const meta = {
    uploadId, warehouse: wh, module: key,
    filename: String(body.filename || `${MODULE_BY_KEY.get(key).name}.xlsx`).slice(0, 160),
    size: Number(body.size) || 0, parts: 0, blobKeys,
    /* 浏览器在无 CompressionStream 的环境（微信内置浏览器/旧 WebView）会退化为明文直传。
       必须把压缩方式随任务持久化，后台解析时才能选对解码路径，否则明文被当 gzip 解必然失败。 */
    encoding: ["plain", "raw-xlsx"].includes(String(body.encoding || "")) ? String(body.encoding) : "gzip",
    sheetNames: Array.isArray(body.sheetNames) ? body.sheetNames.slice(0, 80) : [],
    rowCount: Number(body.rowCount) || 0, status: "queued",
    createdAt: stamp(), updatedAt: stamp(), uploadedBy: user.username
  };
  await saveStagingMeta(meta);
  return json({ ok: true, uploadId, status: "queued", message: "文件已上传至云端暂存区，后台更新中" }, 200, request);
}
/* 大文件链路（blob commit 后台解析）收尾：与小文件链路统一走 commitManifest（锁 + 回读校验 + 版本号），
   避免「读改写 manifest」在多实例下并发覆盖，导致提示成功但当前版本未切换 */
async function processBlobStaging(meta) {
  const { uploadId } = meta, wh = meta.warehouse, key = meta.module;
  const blobKeys = meta.blobKeys || [meta.blobKey];
  let store = null; /* 提到函数作用域：try 与 catch 都需要用它清理暂存对象 */
  try {
    meta.status = "processing";
    meta.stage = "blob_commit";
    meta.updatedAt = stamp();
    await saveStagingMeta(meta);
    store = await getBlobStore();
    const gzParts = [];
    for (const k of blobKeys) {
      const buf = await blobReadRaw(store, k, "strong");
      if (!buf || !buf.length) throw new Error("暂存文件不存在或已过期，请重新上传");
      gzParts.push(buf);
    }
    /* 按二进制边界切片后直接写入 EdgeOne Blob（同区域、强一致，无跨境 API） */
    const raw = Buffer.concat(gzParts);
    let snapshotJson;
    let snapshotRaw = raw;
    /* 加密 Excel 直传：浏览器无法解密 OLE2 文件，上传原始字节，由云端用密码解密并解析工作表 */
    if (meta.encoding === "raw-xlsx") {
      await loadServerXlsx();
      const decrypted = await decryptXlsxBuffer(raw);
      /* 「dimension 写成 A1」的巨表：SheetJS 整表读成字符串会直接 OOM，必须走流式解析 */
      let streamed = null;
      try {
        const { workbookNeedsStreaming, buildWorkbookSnapshotGzip } = await import("./_xlsx-stream.js");
        if (workbookNeedsStreaming(decrypted)) {
          streamed = await buildWorkbookSnapshotGzip(decrypted, { warehouse: wh, module: key, filename: meta.filename });
        }
      } catch (e) {
        streamed = null;
      }
      if (streamed) {
        snapshotRaw = streamed.gz;
        meta.sheetNames = streamed.sheetNames;
        meta.rowCount = streamed.rowCount;
        meta.decrypted = true;
        meta.streamed = true;
        if (!meta.rowCount) throw new Error("云端流式解析后未得到有效数据行，请确认文件内容完整");
      } else {
        const sheets = await parseWorkbookSheets(decrypted);
        const sheetNames = Object.keys(sheets);
        const rowCount = sheetNames.reduce((s, n) => s + (Array.isArray(sheets[n]) ? sheets[n].length : 0), 0);
        if (!rowCount) throw new Error("Excel 解析后未得到有效工作表，请确认文件与密码");
        snapshotJson = { warehouse: wh, module: key, filename: meta.filename, sheets, sheetNames, rowCount };
        snapshotRaw = zlib.gzipSync(Buffer.from(JSON.stringify(snapshotJson), "utf8"));
        meta.sheetNames = sheetNames;
        meta.rowCount = rowCount;
        meta.decrypted = true;
      }
    } else {
    /* 落盘前校验：解码后必须是可解析的 JSON，且行数与浏览器解析结果一致，避免坏数据被当成当前版本。
       落盘统一写 gzip 字节（与 .p*.gz / _blobGzip 索引一致），明文直传场景需先重新压缩。 */
    try {
      const decodeText = (text, recompress) => {
        snapshotJson = JSON.parse(text);
        snapshotRaw = recompress ? zlib.gzipSync(Buffer.from(text, "utf8")) : raw;
      };
      if (meta.encoding === "plain") {
        decodeText(raw.toString("utf8"), true);
      } else {
        try {
          decodeText(zlib.gunzipSync(raw).toString("utf8"), false);
        } catch (gzErr) {
          /* 兼容旧版前端/缓存页面：未声明 encoding 却直传明文 JSON 时按明文兜底；
             若兜底仍非合法 JSON，则抛出原始 gzip 错误，避免掩盖真实损坏原因 */
          try { decodeText(raw.toString("utf8"), true); }
          catch (_) { throw gzErr; }
        }
      }
      /* 落盘前行数校验：与浏览器解析结果不一致就拒绝切换，避免坏数据成为当前版本 */
      const probeRows = Number(snapshotJson && snapshotJson.rowCount) || 0;
      if (meta.rowCount && probeRows !== Number(meta.rowCount)) {
        throw new Error(`解压后行数(${probeRows})与上传解析结果(${meta.rowCount})不一致，请重新上传`);
      }
    } catch (e) {
      if (String(e.message || "").indexOf("行数") >= 0) throw e;
      /* 区分「坏数据」与「解码方式不匹配」，避免笼统文案掩盖真实原因（历史上正是这句盖住了明文直传 bug） */
      const detail = (e && e.message) ? String(e.message) : "未知原因";
      throw new Error(`暂存文件解码失败（${meta.encoding === "plain" ? "明文" : "gzip"}）：${detail.slice(0, 120)}`);
    }
    }
    const partSize = 18 * 1024 * 1024; /* Blob 单对象上限 25MB，18MB 留足余量 */
    let prevCurrent = null, prevHistory = null;
    const { result } = await commitManifest(wh, (mf) => {
      invalidateManifest(wh);
      let ts = fileStamp();
      const state = mf.modules[key] || { current: null, history: [] };
      const history = Array.isArray(state.history) ? state.history : [];
      prevCurrent = state.current || null;
      prevHistory = history.slice();
      if (history.some(h => h.ts === ts)) ts = `${ts}_${history.length + 1}`;
      const base = snapshotPath(wh, key, ts).replace(/\.json$/, "");
      const partFiles = [];
      for (let i = 0; i < Math.ceil(snapshotRaw.length / partSize); i++) {
        partFiles.push({ path: `${base}.p${i}.gz`, content: snapshotRaw.subarray(i * partSize, Math.min(snapshotRaw.length, (i + 1) * partSize)) });
      }
      const partCount = partFiles.length || 1;
      if (!partFiles.length) partFiles.push({ path: `${base}.p0.gz`, content: Buffer.alloc(0) });
      const snapshotMeta = {
        ts, filename: meta.filename, uploadedAt: stamp(), uploadedBy: meta.uploadedBy,
        commitSha: "", sheetNames: meta.sheetNames || [], rowCount: meta.rowCount || 0, gzipParts: partCount
      };
      mf.modules[key] = { current: snapshotMeta, history: history.concat([snapshotMeta]).slice(-60) };
      return {
        files: [
          ...partFiles,
          { path: snapshotPath(wh, key, ts), content: JSON.stringify({
            _blobGzip: true, _snapshotGzipParts: partCount,
            ts, warehouse: wh, module: key, filename: meta.filename,
            sheetNames: snapshotMeta.sheetNames, rowCount: snapshotMeta.rowCount
          }) }
        ],
        result: { ts, gzipParts: partCount }
      };
    });
    const ts = result.ts;
    /* 回读校验：确认 manifest 当前版本已切到本次 ts，否则不算成功 */
    const verified = await verifyCurrent(wh, key, ts, 4000);
    if (!verified) {
      await rollbackSnapshot(wh, key, ts, prevCurrent, prevHistory);
      throw new Error("数据写入后当前版本切换未生效，已回滚到上一版本，请重新上传");
    }
    /* 快照内容回读校验：分片字节错位等写入损坏必须在此拦截，否则看板会静默退回内置旧数据 */
    const readback = await verifySnapshotReadable(wh, key, ts, meta.rowCount, { strictRows: meta.encoding === "raw-xlsx" });
    if (!readback.ok) {
      await rollbackSnapshot(wh, key, ts, prevCurrent, prevHistory);
      throw new Error(`快照回读校验失败（${readback.error}），已回滚到上一版本，请重新上传该模块`);
    }
    meta.status = "done";
    delete meta.stage; delete meta.blobKeys; delete meta.blobKey;
    meta.ts = ts;
    meta.rowCount = readback.rowCount;
    meta.processedAt = stamp();
    meta.message = `已更新【${WAREHOUSES[wh]}】的【${MODULE_BY_KEY.get(key).name}】模块，共 ${readback.rowCount} 行，历史版本已自动保存`;
    try { await Promise.all(blobKeys.filter(Boolean).map(k => store.delete(k).catch(() => {}))); } catch (_) {}
    delete meta.error;
  } catch (e) {
    meta.status = "error";
    meta.error = (e && e.message) ? e.message : "后台更新失败";
    /* store 可能在 getBlobStore() 阶段就抛错而未初始化，需判空后再清理暂存对象 */
    if (store) {
      const keys = blobKeys.filter(Boolean);
      if (keys.length) {
        try { await Promise.all(keys.map(k => store.delete(k).catch(() => {}))); } catch (_) {}
      }
    }
  }
  meta.updatedAt = stamp();
  await saveStagingMeta(meta);
  return meta;
}
async function handleStagingStatus(url, request) {
  const user = requireUser(request);
  if (!user) return json({ ok: false, error: "请先登录" }, 401, request);
  const { uploadId, wh, key } = parseStagingParams(url, request);
  let meta = await ghGetRawJson(stagingMetaPath(wh, key, uploadId));
  if (!meta) return json({ ok: false, error: "未找到该上传任务" }, 404, request);
  if (meta.blobKey || meta.blobKeys) {
    if (meta.status === "queued" || (meta.status === "processing" && meta.stage)) meta = await processBlobStaging(meta);
  } else if (meta.status === "queued" || (meta.status === "processing" && meta.stage)) {
    meta = await processStaging(meta);
  }
  return json({ ok: true, ...meta }, 200, request);
}

/* ================= 通道 A：乐檬 AGI 接口直取入库（ingest） =================
   鉴权：INGEST_TOKEN（X-Ingest-Token 或 Authorization: Bearer）；未配置 INGEST_TOKEN 时允许管理员登录态触发。
   链路：取数（_lemeng-sync.js）→ 规范化 → 校验 → 幂等 → 写快照 → 切 current → 回读校验 → 运行记录 → 可选飞书告警。 */
const INGEST_RUNS_PATH = wh => `${STORE_PREFIX}/${wh}/ingest-runs.json`;
function ingestTokenOf(request) {
  const h = request.headers.get("x-ingest-token");
  if (h) return String(h).trim();
  const m = /^Bearer\s+(.+)$/i.exec(request.headers.get("authorization") || "");
  return m ? m[1].trim() : "";
}
function safeEqual(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
function requireIngestAuth(request) {
  const tok = ingestTokenOf(request);
  if (INGEST_TOKEN) {
    if (tok && safeEqual(tok, INGEST_TOKEN)) return null;
    if (!tok && requireAdmin(request)) return null;
    if (!tok) return json({ ok: false, code: "UNAUTHORIZED", error: "缺少 X-Ingest-Token 或管理员登录态" }, 401, request);
    return json({ ok: false, code: "FORBIDDEN", error: "INGEST_TOKEN 不匹配" }, 403, request);
  }
  if (requireAdmin(request)) return null;
  return json({ ok: false, code: "NOT_CONFIGURED", error: "服务端未配置 INGEST_TOKEN，自动更新接口仅允许管理员登录后触发" }, 503, request);
}
async function notifyFeishu(text) {
  if (!FEISHU_WEBHOOK) return;                       // 未配置则静默降级：只写运行记录
  try {
    await fetch(FEISHU_WEBHOOK, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ msg_type: "text", content: { text } })
    });
  } catch (_) {}
}
async function readIngestRuns(wh) {
  try {
    const store = await getDataStore();
    const buf = await blobReadRaw(store, INGEST_RUNS_PATH(wh), "strong");
    if (!buf) return [];
    const j = JSON.parse(buf.toString("utf8"));
    return Array.isArray(j.runs) ? j.runs : [];
  } catch (_) { return []; }
}
async function appendIngestRun(wh, rec) {
  const runs = await readIngestRuns(wh);
  const store = await getDataStore();
  await store.set(INGEST_RUNS_PATH(wh), JSON.stringify({ warehouse: wh, updatedAt: stamp(), runs: [rec, ...runs].slice(0, 90) }));
}
/* 写快照 + 切 current + 回读校验；任一步失败回滚到上一版本 */
async function commitIngestSnapshot(wh, key, ts, snapshot, meta) {
  const before = await loadManifest(wh);
  const state0 = (before.modules && before.modules[key]) || { current: null, history: [] };
  const prevCurrent = state0.current || null;
  const prevHistory = Array.isArray(state0.history) ? state0.history.slice() : [];
  /* 版本 ts 采用与上传一致的 YYYYMMDD_HHmmss（_warehouse.js 按 ts 前 8 位判定当日版本）；同秒重复时追加序号 */
  const used = new Set([prevCurrent && prevCurrent.ts].concat(prevHistory.map(h => h && h.ts)).filter(Boolean));
  let finalTs = ts;
  for (let n = 2; used.has(finalTs); n++) finalTs = `${ts}_${n}`;
  snapshot.ts = finalTs;
  await commitManifest(wh, (mf) => {
    const state = mf.modules[key] || { current: null, history: [] };
    const history = Array.isArray(state.history) ? state.history : [];
    const snapshotMeta = {
      ts: finalTs, filename: meta.filename, uploadedAt: stamp(), uploadedBy: meta.uploadedBy || "ingest",
      commitSha: "", sheetNames: snapshot.sheetNames, rowCount: meta.rowCount, gzipParts: 0,
      dataDate: meta.dataDate, contentHash: meta.contentHash, source: "ingest"
    };
    mf.modules[key] = { current: snapshotMeta, history: history.concat([snapshotMeta]).slice(-60) };
    return { files: buildSnapshotFiles(wh, key, finalTs, snapshot), result: { ts: finalTs } };
  });
  const verified = await verifyCurrent(wh, key, finalTs, 4000);
  if (!verified) {
    await rollbackSnapshot(wh, key, finalTs, prevCurrent, prevHistory);
    throw new Error("写入后当前版本切换未生效，已回滚到上一版本");
  }
  /* 严格行数校验按「sheet 实际数组长度」（前置行 + 表头 + 数据）比对，snapshot.rowCount 亦为该值 */
  const sheetRows = Object.values(snapshot.sheets || {}).reduce((s, a) => s + (Array.isArray(a) ? a.length : 0), 0);
  const readback = await verifySnapshotReadable(wh, key, finalTs, sheetRows, { strictRows: true });
  if (!readback.ok) {
    await rollbackSnapshot(wh, key, finalTs, prevCurrent, prevHistory);
    throw new Error(`快照回读校验失败（${readback.error}），已回滚到上一版本`);
  }
  invalidateManifest(wh);
  try { HUB_SUMMARY_CACHE.delete(wh); } catch (_) {}
  return { ts: finalTs, rowCount: meta.rowCount };
}
function ingestDeps() {
  return {
    getManifest: wh => loadManifest(wh),
    commit: commitIngestSnapshot,
    appendRun: appendIngestRun,
    stamp, now: () => Date.now(),
    nextTs: () => fileStamp(),
    notify: notifyFeishu
  };
}
async function handleIngestDataset(request) {
  const denied = requireIngestAuth(request); if (denied) return denied;
  let body = null;
  try { body = await request.json(); } catch (_) {
    return json({ ok: false, code: "BAD_JSON", error: "请求体不是合法 JSON" }, 400, request);
  }
  let wh;
  try { wh = normalizeWarehouse(body && body.warehouse); } catch (e) {
    return json({ ok: false, code: "BAD_WAREHOUSE", error: e.message }, 400, request);
  }
  const res = await runIngest({ payload: body, warehouse: wh, deps: ingestDeps() });
  return json(res, res.ok ? 200 : (res.status || 500), request);
}
async function handleIngestStatus(url, request) {
  /* 运行记录只读：登录用户（含只读账号）或 INGEST_TOKEN 均可查看；写操作仍由 /api/ingest/pull 单独鉴权 */
  const tok = ingestTokenOf(request);
  const viaToken = !!(tok && INGEST_TOKEN && safeEqual(tok, INGEST_TOKEN));
  if (!viaToken && !requireUser(request))
    return json({ ok: false, code: "UNAUTHORIZED", error: "请先登录" }, 401, request);
  let wh;
  try { wh = normalizeWarehouse(url.searchParams.get("warehouse")); } catch (e) {
    return json({ ok: false, error: e.message }, 400, request);
  }
  const limit = Math.min(90, Math.max(1, Number(url.searchParams.get("limit")) || 20));
  const all = await readIngestRuns(wh);
  const runs = all.slice(0, limit);
  /* 各模块最近一次运行记录（新在前）：便于面板/定时任务判断今天是否已同步、上次失败原因 */
  const lastByModule = {};
  for (const r of all) {
    if (!r || !r.module || lastByModule[r.module]) continue;
    lastByModule[r.module] = { at: r.at, result: r.result, rows: r.rows, dataDate: r.dataDate,
      code: r.code || "", error: r.error || "", ts: r.ts || "", durationMs: r.durationMs };
  }
  let lastSuccessAt = "";
  for (const r of all) if (r && r.result === "updated") { lastSuccessAt = r.at || ""; break; }
  return json({ ok: true, warehouse: wh, modules: listIngestStatus(), count: all.length,
    lastRunAt: all[0] ? all[0].at : "", lastSuccessAt, runs, lastByModule }, 200, request);
}
async function handleIngestModules(request) {
  const modules = listIngestStatus();
  const summary = {
    total: modules.length,
    ready: modules.filter(m => m.status === "ready").length,
    notConnected: modules.filter(m => m.status === "not-connected").length,
    deferred: modules.filter(m => m.status === "deferred").length
  };
  return json({ ok: true, summary, modules }, 200, request);
}

/* 通道 C：实时经营报表（独立于 13 张源表快照，避免污染现有看板派生） */
const LIVE_REPORT_PATH = wh => `${STORE_PREFIX}/${wh}/live-report.json`;
async function handleLiveReports(url, request) {
  let wh;
  try { wh = normalizeWarehouse(url.searchParams.get("warehouse")); } catch (e) {
    return json({ ok: false, code: "BAD_WAREHOUSE", error: e.message }, 400, request);
  }
  const data = await ghGetRawJson(LIVE_REPORT_PATH(wh)).catch(() => null);
  return json({ ok: true, warehouse: wh, data: data || null }, 200, request);
}
async function handleLivePull(request) {
  const denied = requireIngestAuth(request); if (denied) return denied;
  let body = {};
  try { body = (await request.json()) || {}; } catch (_) {}
  let wh;
  try { wh = normalizeWarehouse(body.warehouse); } catch (e) {
    return json({ ok: false, code: "BAD_WAREHOUSE", error: e.message }, 400, request);
  }
  if (!agiConfigured())
    return json({ ok: false, code: "NOT_CONFIGURED", error: "服务端未配置 LEMON_AGI_TOKEN" }, 503, request);
  const { fetchLiveBundle, listLiveSections } = await import("./_live-reports.js");
  const t0 = Date.now();
  try {
    const bundle = await fetchLiveBundle({ warehouse: wh, date: body.date || "", days: body.days || 1, sections: body.sections || [] });
    if (!body.dryRun) {
      const store = await getDataStore();
      await store.set(LIVE_REPORT_PATH(wh), JSON.stringify(bundle));
    }
    return json({ ok: true, dryRun: !!body.dryRun, warehouse: wh, durationMs: Date.now() - t0,
      okAll: bundle.ok, dataDate: bundle.dataDate, errors: bundle.errors, kpi: bundle.kpi,
      sections: Object.fromEntries(Object.entries(bundle.sections).map(([k, s]) => [k, { rows: s.rows.length, total: s.total, ms: s.ms, error: s.error || "" }])) }, 200, request);
  } catch (e) {
    return json({ ok: false, code: "LIVE_PULL_FAILED", error: String((e && e.message) || e).slice(0, 400),
      durationMs: Date.now() - t0, availableSections: listLiveSections().map(s => s.key) }, 502, request);
  }
}
/* 拉取入口：对已接入模块调用乐檬 AGI REST 网关取数并走通道 A 入库。
   一次只跑一个模块（传 module）可避免云函数 120 秒超时；不传则串行跑全部已接入模块。 */
async function handleIngestPull(request) {
  const denied = requireIngestAuth(request); if (denied) return denied;
  let body = {};
  try { body = (await request.json()) || {}; } catch (_) {}
  let wh;
  try { wh = normalizeWarehouse(body.warehouse); } catch (e) {
    return json({ ok: false, code: "BAD_WAREHOUSE", error: e.message }, 400, request);
  }
  if (!agiConfigured())
    return json({ ok: false, code: "NOT_CONFIGURED", error: "服务端未配置 LEMON_AGI_TOKEN" }, 503, request);
  const date = body.date || "";
  const targetKey = body.module ? String(body.module).trim() : "";
  const force = !!body.force && !!targetKey;
  const options = body.options && typeof body.options === "object" && !Array.isArray(body.options) ? body.options : {};
  const targets = targetKey ? [getIngestConfig(targetKey)].filter(Boolean) : readyModules();
  if (!targets.length)
    return json({ ok: true, allOk: true, date, results: [], message: targetKey ? `未登记的模块：${targetKey}` : "通道 A 暂无已接入模块" }, 200, request);
  const { fetchModuleDataset, supportsModule } = await import("./_lemeng-sync.js");
  const results = [];
  for (const cfg of targets) {
    const st = ingestStatusOf(cfg.key);
    const allowed = st.status === "ready" || (force && st.status === "deferred" && supportsModule(cfg.key));
    if (!allowed) { results.push({ module: cfg.key, name: cfg.name, status: st.status, reason: st.reason }); continue; }
    const t0 = Date.now();
    let dataDate = date || todayInShanghai();
    try {
      const ds = await fetchModuleDataset(cfg.key, { warehouse: wh, date, options });
      dataDate = ds.dataDate || dataDate;
      const r = await runIngest({
        payload: { warehouse: wh, module: cfg.key, dataDate, source: "lemeng-agi", force,
          dryRun: !!body.dryRun,
          filename: ds.filename, header: ds.header, rows: ds.rows, preamble: ds.preamble },
        warehouse: wh, deps: ingestDeps()
      });
      results.push({ module: cfg.key, name: cfg.name, status: r.ok ? r.result : "failed", ...r });
    } catch (e) {
      const code = String((e && (e.code || e.name)) || "PULL_FAILED");
      const msg = String((e && e.message) || e);
      const durationMs = Date.now() - t0;
      await appendIngestRun(wh, { channel: "A", module: cfg.key, warehouse: wh, at: stamp(), dataDate,
        result: "failed", error: msg, code, durationMs }).catch(() => {});
      await notifyFeishu(`[云聚仓看板] 自动更新失败 · ${cfg.name}（${cfg.key}）· ${msg}`).catch(() => {});
      results.push({ module: cfg.key, name: cfg.name, status: "failed", code, error: msg, durationMs });
    }
  }
  const allOk = results.every(r => r.status !== "failed");
  return json({ ok: true, allOk, warehouse: wh, date, results }, 200, request);
}

/* 一次性迁移：将已上传在 GitHub 仓库中的历史数据导入 EdgeOne Blob（保留原历史版本） */
async function handleMigrateFromGithub(request) {
  const user = requireAdmin(request);
  if (!user) return json({ ok: false, error: "仅管理员可执行数据迁移" }, 403, request);
  if (!GH_TOKEN) return json({ ok: false, error: "未配置 GITHUB_TOKEN，无法读取原 GitHub 数据；可直接上传新文件使用 Blob 存储" }, 400, request);
  const gh = async (p) => {
    const r = await fetch(`${GH_API}/${GH_REPO}/${p}`, {
      headers: { Authorization: `Bearer ${GH_TOKEN}`, Accept: "application/vnd.github+json", "User-Agent": "yjc-dashboard-online" }
    });
    if (r.status === 404) return null;
    if (!r.ok) throw new Error(`GitHub ${r.status}: ${(await r.text()).slice(0, 120)}`);
    return r.json();
  };
  const tree = await gh(`git/trees/${encodeURIComponent(GH_BRANCH)}?recursive=1`);
  const pathToSha = new Map();
  for (const item of (tree && tree.tree) || []) if (item.type === "blob" && item.path) pathToSha.set(item.path, item.sha);
  const readBuf = async (p) => {
    const sha = pathToSha.get(p);
    if (!sha) return null;
    const b = await gh(`git/blobs/${sha}`);
    return b && b.content ? Buffer.from(b.content.replace(/\s+/g, ""), "base64") : null;
  };
  const readText = async (p) => {
    const buf = await readBuf(p);
    return buf ? buf.toString("utf8") : null;
  };
  const store = await getDataStore();
  const summary = { warehouses: 0, modules: 0, snapshots: 0, parts: 0, errors: [] };
  for (const wh of Object.keys(WAREHOUSES)) {
    const mText = await readText(`${STORE_PREFIX}/${wh}/manifest.json`);
    if (!mText) continue;
    let mf;
    try { mf = JSON.parse(mText); } catch (_) { summary.errors.push(`${wh}: manifest 解析失败`); continue; }
    await store.set(manifestPath(wh), mText);
    summary.warehouses++;
    for (const [key, state] of Object.entries(mf.modules || {})) {
      const versions = [];
      if (state?.current?.ts) versions.push(state.current.ts);
      for (const h of (Array.isArray(state.history) ? state.history : []).slice(-10)) {
        if (h && h.ts && !versions.includes(h.ts)) versions.push(h.ts);
      }
      for (const ts of versions) {
        const p = snapshotPath(wh, key, ts);
        const idxText = await readText(p);
        if (!idxText) continue;
        try {
          const idx = JSON.parse(idxText);
          if (idx._snapshotGzipParts || idx._snapshotParts) {
            const isGzip = !!idx._snapshotGzipParts;
            const base = p.replace(/\.json$/, "");
            const count = isGzip ? idx._snapshotGzipParts : idx._snapshotParts;
            const parts = [];
            for (let i = 0; i < count; i++) {
              const k = isGzip ? `${base}.p${i}.gz` : `${base}.p${i}.json`;
              const buf = await readBuf(k);
              if (buf === null) throw new Error(`缺少分片 ${k}`);
              parts.push(buf);
            }
            const raw = Buffer.concat(parts);
            const newBase = p.replace(/\.json$/, "");
            for (let i = 0; i < Math.ceil(raw.length / (18 * 1024 * 1024)); i++) {
              await store.set(`${newBase}.p${i}.gz`, raw.subarray(i * 18 * 1024 * 1024, (i + 1) * 18 * 1024 * 1024));
              summary.parts++;
            }
            await store.set(p, JSON.stringify({ ...idx, _blobGzip: !!isGzip, _snapshotGzipParts: isGzip ? Math.ceil(raw.length / (18 * 1024 * 1024)) : undefined }));
          } else {
            await store.set(p, idxText);
          }
          summary.snapshots++;
        } catch (e) { summary.errors.push(`${wh}/${key}/${ts}: ${e.message}`); }
      }
      summary.modules++;
    }
  }
  manifestCache.clear();
  return json({ ok: true, ...summary, message: `迁移完成：${summary.warehouses} 个仓库 / ${summary.modules} 个模块 / ${summary.snapshots} 个历史版本` }, 200, request);
}

export default async function onRequest(context) {
  const { request } = context || {};
  const url = new URL(request.url, "https://edgeone.local");
  const pathname = url.pathname;
  const method = String(request.method || "GET").toUpperCase();

  if (method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });

  /* 上传/恢复成功后前端带 fresh=1 重拉：本次请求跳过 manifest 短缓存（8s）与大厅摘要缓存，
     避免「刚提示更新成功、接口仍返回上传前的派生数据」这种缓存滞后。只影响本次请求，不做全局失效。 */
  if (url.searchParams.get("fresh") === "1") {
    try {
      const whFresh = normalizeWarehouse(url.searchParams.get("warehouse"));
      manifestCache.delete(whFresh);
      manifestRev.delete(whFresh);
      HUB_SUMMARY_CACHE.delete(whFresh);
    } catch (_) {}
  }

  try {
    if (pathname === "/api/health") {
      let blobRead = "error", manifestInfo = "";
      try {
        const wh = normalizeWarehouse(url.searchParams.get("warehouse"));
        const mf = await loadManifest(wh);
        blobRead = "ok";
        manifestInfo = `${Object.keys(mf.modules || {}).length} 个模块已上传`;
      } catch (e) {
        manifestInfo = e.message || "Blob 读取失败";
      }
      return json({
        ok: true, time: stamp(), source: "EdgeOne 在线版（EdgeOne Blob 强一致存储）",
        runtime: "edgeone-node", dataDate: (seedData || {}).updatedAt || "",
        storage: "edgeone-blob", blobRead, manifestInfo,
        blobStore: DATA_STORE_NAME, stagingStore: STAGING_STORE_NAME
      }, 200, request);
    }
    if (pathname === "/api/session") {
      const user = currentUser(request);
      /* accountCount 只给账号数量（不含账号名/哈希），用于远程判断线上产物里的账号集是否被覆盖成单账号 */
      return json({ ok: true, authRequired: AUTH_ENABLED, accountCount: USERS.length, user }, 200, request);
    }
    /* 数据快照健康检查：逐模块回读当前版本，精确定位「上传成功但看板仍显示内置数据」的原因 */
    if (pathname === "/api/diag") {
      if (!requireUser(request)) return json({ ok: false, error: "请先登录" }, 401, request);
      const wh = normalizeWarehouse(url.searchParams.get("warehouse"));
      let mf; try { mf = await loadManifest(wh); } catch (e) { mf = blankManifest(wh); }
      const mods = {};
      for (const [key, state] of Object.entries(mf.modules || {})) {
        const ts = state && state.current && state.current.ts;
        let snap = null, error = "";
        if (ts) {
          try {
            snap = await ghGetFile(snapshotPath(wh, key, ts));
            if (!snap || !snap.sheets) error = "快照缺少 sheets";
          } catch (e) { error = e.message || "快照读取失败"; }
        }
        mods[key] = {
          ts, filename: state.current && state.current.filename,
          history: (state.history || []).length,
          sheets: snap && snap.sheets ? Object.keys(snap.sheets) : [],
          rowCount: snap && snap.rowCount,
          selection: (mf.selection && mf.selection[key]) || null,
          ok: !!ts && !error && !!(snap && snap.sheets), error
        };
      }
      return json({ ok: true, warehouse: wh, manifestUpdatedAt: mf.updatedAt, modules: mods }, 200, request);
    }
    if (pathname === "/api/login" && method === "POST") {
      let body;
      try { body = await request.json(); } catch (_) { body = {}; }
      const user = verifyUser(String(body.username || "").trim(), String(body.password || ""));
      if (!user) return json({ ok: false, error: "账号或密码不正确" }, 401, request);
      const token = signToken(user);
      return json({ ok: true, user, token }, 200, request, { "Set-Cookie": sessionCookie(token, request) });
    }
    if (pathname === "/api/logout" && method === "POST") {
      return json({ ok: true }, 200, request, { "Set-Cookie": sessionCookie("", request, 0) });
    }
    if (pathname === "/api/migrate-from-github" && method === "POST") return await handleMigrateFromGithub(request);
    if (pathname === "/api/modules" && method === "GET") return await handleModules(url, request);
    if (pathname === "/api/history" && method === "GET") return await handleHistory(url, request);
    if (pathname === "/api/snapshot" && method === "GET") return await handleSnapshot(url, request);
    if (pathname === "/api/blob/upload-url" && method === "POST") return await handleBlobUploadUrl(request);
    if (pathname === "/api/blob/commit" && method === "POST") return await handleBlobCommit(request);
    if (pathname === "/api/staging/chunk" && method === "POST") return await handleStagingChunk(request);
    if (pathname === "/api/staging/commit" && method === "POST") return await handleStagingCommit(request);
    if (pathname === "/api/staging/status" && method === "GET") return await handleStagingStatus(url, request);
    if (pathname === "/api/upload/chunk" && method === "POST") return await handleUploadChunk(request);
    if (pathname === "/api/upload" && method === "POST") return await handleUpload(request);
    if (pathname === "/api/restore" && method === "POST") return await handleRestore(request);
    if (pathname === "/api/ingest/dataset" && method === "POST") return await handleIngestDataset(request);
    if (pathname === "/api/ingest/pull" && method === "POST") return await handleIngestPull(request);
    if (pathname === "/api/ingest/status" && method === "GET") return await handleIngestStatus(url, request);
    if (pathname === "/api/ingest/modules" && method === "GET") return await handleIngestModules(request);
    if (pathname === "/api/live/reports" && method === "GET") return await handleLiveReports(url, request);
    if (pathname === "/api/live/pull" && method === "POST") return await handleLivePull(request);

    if (pathname === "/api/delivery-margin") {
      const { marginData } = await import("./_margin.generated.js");
      return json({ ok: true, data: marginData }, 200, request);
    }
    if (pathname === "/api/hub-summary") {
      const wh = normalizeWarehouse(url.searchParams.get("warehouse"));
      /* 大厅摘要要算库存派生数据，需反序列化 40MB+ 的核验表快照，冷启动偶发 502。
         计算成功后把几百字节的摘要写回 data/store/<wh>/hub-summary.json，
         用「核验表 / 商品汇总 当前版本号」做签名，签名一致就直接返回，不再解析大快照。 */
      let mf;
      try { mf = await loadManifest(wh); } catch (_) { mf = blankManifest(wh); }
      const sig = hubSummarySignature(mf);
      const cached = HUB_SUMMARY_CACHE.get(wh);
      if (cached && cached.sig && cached.sig === sig) return json({ ok: true, data: cached.data }, 200, request);
      if (sig) {
        const saved = await ghGetRawJson(hubSummaryPath(wh)).catch(() => null);
        if (saved && saved.sig === sig && saved.data) {
          HUB_SUMMARY_CACHE.set(wh, { sig, data: saved.data });
          return json({ ok: true, data: saved.data }, 200, request);
        }
      }
      const [{ inventoryData }, { supplierStockData }] = await Promise.all([
        import("./_inventory.generated.js"),
        import("./_supplier.generated.js")
      ]);
      const keys = [...new Set([
        ...(warehouseData.MODULE_OF["inventory-analysis"] || []),
        ...(warehouseData.MODULE_OF["supplier-stock"] || [])
      ])];
      let bundle = null;
      try { bundle = await warehouseData.loadBundle(wh, keys, mf); } catch (_) { bundle = null; }
      let invData = inventoryData, supRowCount = null;
      let invMeta = {}, supMeta = {};
      if (bundle) {
        invMeta = warehouseData.info(bundle, "inventory-analysis");
        supMeta = warehouseData.info(bundle, "supplier-stock");
        if (bundle.hasUploads) {
          try { invData = warehouseData.buildInventory(bundle, inventoryData) || inventoryData; }
          catch (e) { invMeta.error = String(e.message || e).slice(0, 160); }
          /* 只统计条目数，不再构造整张备货明细（大厅卡片只需要行数） */
          try { supRowCount = warehouseData.countSupplierPlanRows(bundle); }
          catch (_) { supRowCount = null; }
        }
      }
      if (supRowCount === null) supRowCount = Array.isArray(supplierStockData && supplierStockData.rows) ? supplierStockData.rows.length : null;
      const data = {
        inventorySummary: invData && invData.summary ? invData.summary : null,
        inventoryUpdatedAt: invData && invData.updatedAt ? invData.updatedAt : null,
        inventorySourceFiles: Array.isArray(invMeta.sourceFiles) ? invMeta.sourceFiles : [],
        inventoryDataDate: invMeta.dataDate || "",
        supplierRowCount: supRowCount,
        supplierUpdatedAt: (bundle && bundle.sources && bundle.sources["order-check"] && bundle.sources["order-check"].uploadedAt)
          || (supplierStockData && supplierStockData.updatedAt) || null,
        supplierSourceFiles: Array.isArray(supMeta.sourceFiles) ? supMeta.sourceFiles : [],
        supplierDataDate: supMeta.dataDate || ""
      };
      HUB_SUMMARY_CACHE.set(wh, { sig, data });
      /* 写回小体积摘要（失败不影响本次响应）：下次任意实例都直接命中，不再解析大快照 */
      if (sig) {
        try {
          await ghCommit([{ path: hubSummaryPath(wh), content: JSON.stringify({ sig, data }) + "\n" }],
            `[dashboard] 大厅摘要缓存 ${WAREHOUSES[wh] || wh}`);
        } catch (_) {}
      }
      return json({ ok: true, data }, 200, request);
    }
    if (pathname === "/api/dashboard") {
      const wh = normalizeWarehouse(url.searchParams.get("warehouse"));
      const { data, meta } = await warehouseDataset(wh, "dashboard", requireData(seedData, "seed.json"), { fresh: url.searchParams.get("fresh") === "1" });
      return json({ ok: true, data, ...meta }, 200, request);
    }
    if (pathname === "/api/store-analysis") {
      const wh = normalizeWarehouse(url.searchParams.get("warehouse"));
      const { storeAnalysisData } = await import("./_store.generated.js");
      const { data, meta } = await warehouseDataset(wh, "store-analysis", requireData(storeAnalysisData, "store-analysis.json"), { fresh: url.searchParams.get("fresh") === "1" });
      return json({ ok: true, data, ...meta }, 200, request);
    }
    if (pathname === "/api/shortage") return await handleShortage(request);
    if (pathname === "/api/inventory-analysis") {
      const wh = normalizeWarehouse(url.searchParams.get("warehouse"));
      const { inventoryData } = await import("./_inventory.generated.js");
      const { data, meta } = await warehouseDataset(wh, "inventory-analysis", requireData(inventoryData, "inventory-analysis.json"), { fresh: url.searchParams.get("fresh") === "1" });
      return json({ ok: true, data, ...meta }, 200, request);
    }
    if (pathname === "/api/supplier-stock") {
      const wh = normalizeWarehouse(url.searchParams.get("warehouse"));
      const { supplierStockData } = await import("./_supplier.generated.js");
      const { data, meta } = await warehouseDataset(wh, "supplier-stock", requireData(supplierStockData, "supplier-stock-plan.json"), { fresh: url.searchParams.get("fresh") === "1" });
      return json({ ok: true, data, ...meta }, 200, request);
    }
    if (pathname === "/api/product-lifecycle") {
      const wh = normalizeWarehouse(url.searchParams.get("warehouse"));
      const { data, meta } = await warehouseDataset(wh, "product-lifecycle", null, { fresh: url.searchParams.get("fresh") === "1" });
      return json({ ok: true, data, ...meta }, 200, request);
    }
    /* 乐檬 AGI（Ability 查询）：令牌仅保存在服务端环境变量 LEMON_AGI_TOKEN，经 MCP 转发 */
    if (pathname === "/api/agi/status" && method === "GET") {
      if (!requireUser(request)) return json({ ok: false, error: "请先登录" }, 401, request);
      return json({ ok: true, configured: agiConfigured() }, 200, request);
    }
    if (pathname === "/api/agi/abilities" && method === "GET") {
      if (!requireUser(request)) return json({ ok: false, error: "请先登录" }, 401, request);
      const data = await agiSearch({
        keyword: url.searchParams.get("keyword") || "",
        app_code: url.searchParams.get("app_code") || "",
        method: url.searchParams.get("method") || "",
        tag_path: url.searchParams.get("tag_path") || "",
        page: url.searchParams.get("page") || 1,
        size: url.searchParams.get("size") || 10
      });
      return json({ ok: true, data }, 200, request);
    }
    if (pathname === "/api/agi/ability" && method === "GET") {
      if (!requireUser(request)) return json({ ok: false, error: "请先登录" }, 401, request);
      const data = await agiDocument(url.searchParams.get("ability_code") || "", url.searchParams.get("version") || "");
      return json({ ok: true, data }, 200, request);
    }
    if (pathname === "/api/agi/call" && method === "POST") {
      if (!requireUser(request)) return json({ ok: false, error: "请先登录" }, 401, request);
      let body;
      try { body = await request.json(); } catch (_) { body = {}; }
      const data = await agiInvoke({
        ability_code: body.ability_code,
        method: body.method,
        query: body.query,
        body: body.body
      });
      return json({ ok: true, data }, 200, request);
    }
    if (pathname === "/api/export-supplier-stock") return await handleSupplierExport(url, request);

    const warningMatch = pathname.match(/^\/api\/export-warning\/(expiry|slow)$/);
    if (warningMatch) return await handleWarningExport(warningMatch[1], request);

    return json({ ok: false, error: "Not Found" }, 404, request);
  } catch (e) {
    console.error("API error:", pathname, e);
    return json({ ok: false, error: e.message || "云端接口异常" }, e.status || 500, request);
  }
}
