/* 回归测试：大文件（blob 暂存）链路 + 小文件直传链路 修复验证
   覆盖：① 当前版本真实切换 ② 坏数据不落盘 ③ 同模块并发不丢更新 ④ 多模块并发 ⑤ 锁释放
   运行：node scripts/test-staging-fix.js  */
import zlib from "node:zlib";
const store = new Map();
globalThis.__TEST_STORE__ = store;
const { api } = await import("./_test-loader.mjs?" + Date.now());

let pass = 0, fail = 0, only = process.argv[2] || "";
function assert(name, cond, extra) {
  cond = !!cond;
  if (only && name.indexOf(only) < 0) return;
  if (extra && !cond) console.log("    → " + extra);
  if (cond) { pass++; console.log("  ✓ " + name); }
  else { fail++; console.log("  ✗ " + name); }
}
function section(t) { console.log("\n" + t); }
function snapshot(rowCount, extra = {}) {
  return JSON.stringify(Object.assign({ sheets: { S1: [["a", "b"], [1, 2]] }, sheetNames: ["S1"], rowCount, filename: "t.xlsx" }, extra));
}
function gzip(json) { return zlib.gzipSync(Buffer.from(json, "utf8")); }
let seq = 0;
function baseMeta(over = {}) {
  seq++;
  return Object.assign({
    uploadId: `u${String(seq).padStart(3, "0")}_${Math.random().toString(36).slice(2, 8)}`,
    warehouse: "tongren", module: "abc-analysis",
    filename: "t.xlsx", size: 1234, rowCount: 2, status: "queued",
    uploadedBy: "yjccg", updatedAt: ""
  }, over);
}
async function putStaging(meta, json, encoding = "gzip") {
  /* encoding=plain 复现无 CompressionStream 环境（微信内置浏览器/旧 WebView）的明文直传 */
  const payload = encoding === "plain" ? Buffer.from(json, "utf8") : gzip(json);
  const k = `data/staging/${meta.warehouse}/${meta.module}/${meta.uploadId}.p0.bin`;
  store.set(k, payload);
  meta.blobKeys = [k];
  meta.encoding = encoding;
  return payload;
}
/* 模拟 handleStagingStatus 的推进入口：首次 queued → process；processing → 继续推进 */
function runJob(meta) {
  return api.processBlobStaging(meta);
}
function readManifest(wh = "tongren") {
  const p = `data/store/${wh}/manifest.json`;
  return store.has(p) ? JSON.parse(store.get(p).toString("utf8")) : null;
}
function state(wh, key) {
  const mf = readManifest(wh);
  return (mf && mf.modules && mf.modules[key]) || { current: null, history: [] };
}
function lockLeft(wh = "tongren") { return store.has(`data/store/${wh}/_lock.json`); }

/* 被测代码在拼接完成提示时会读 MODULE_BY_KEY.get(key).name，测试需提供同名模块映射桩 */
const MODULE_NAMES = {
  "abc-analysis": "ABC分析", "store-summary": "门店商品汇总",
  shortage: "缺货清单", "dept-summary": "部门汇总"
};
if (typeof api.setModuleMap === "function") {
  api.setModuleMap(new Map(Object.entries(MODULE_NAMES).map(([k, v]) => [k, { name: v }])));
}

console.log("大文件链路修复回归测试（内存 Blob 模拟）\n");

/* ---------- 用例 1：正常上传后当前版本真实切换 ---------- */
section("用例 1：正常上传");
store.clear();
const m1 = baseMeta();
await putStaging(m1, snapshot(2));
const r1 = await runJob(m1);
assert("状态为 done", r1.status === "done", r1.error);
assert("返回 ts", !!r1.ts);
assert("manifest 当前版本已切换到本次 ts", state("tongren", "abc-analysis").current.ts === r1.ts);
assert("历史版本已保存 1 条", state("tongren", "abc-analysis").history.length === 1);
assert("索引分片已写入", store.has(`data/store/tongren/abc-analysis/${r1.ts}.json`));
assert("数据分片已写入", store.has(`data/store/tongren/abc-analysis/${r1.ts}.p0.gz`));
assert("暂存区已清理", !store.has(`data/staging/tongren/abc-analysis/${m1.uploadId}.p0.bin`));
assert("任务标记 ts", r1.ts === m1.ts);
assert("锁已释放", !lockLeft());

/* ---------- 用例 2：坏数据不落盘、不切换 ---------- */
section("用例 2：行数不一致的坏数据");
store.clear();
const m0 = baseMeta();
await putStaging(m0, snapshot(2));
const r0 = await runJob(m0);
const goodTs = r0.ts;
const m2 = baseMeta();
await putStaging(m2, snapshot(999)); /* 文件实际 2 行，浏览器声称 999 行 */
const r2 = await runJob(m2);
assert("状态为 error", r2.status === "error");
assert("报错含行数校验", /行数/.test(r2.error || ""), r2.error);
assert("当前版本未切换", state("tongren", "abc-analysis").current.ts === goodTs);
assert("历史仍只有 1 条", state("tongren", "abc-analysis").history.length === 1);
assert("锁已释放", !lockLeft());

/* ---------- 用例 2b：无法解压的垃圾数据 ---------- */
section("用例 2b：损坏的 gzip");
store.clear();
const m2b = baseMeta();
store.set(`data/staging/tongren/abc-analysis/${m2b.uploadId}.p0.bin`, Buffer.from("not-a-gzip", "utf8"));
m2b.blobKeys = [`data/staging/tongren/abc-analysis/${m2b.uploadId}.p0.bin`];
const r2b = await runJob(m2b);
assert("状态为 error", r2b.status === "error");
assert("报错提示解码/解析失败", /解码|解压|解析/.test(r2b.error || ""), r2b.error);
assert("坏数据报错能带出具体原因", /incorrect header|gzip/i.test(r2b.error || ""), r2b.error);
assert("manifest 未生成", readManifest() === null);
assert("锁已释放", !lockLeft());

/* ---------- 用例 3：不同模块并发，互不覆盖 ---------- */
section("用例 3：不同模块并发");
store.clear();
const ma = baseMeta({ module: "abc-analysis" });
const mb = baseMeta({ module: "dept-summary" });
await putStaging(ma, snapshot(2));
await putStaging(mb, snapshot(2));
const [ra, rb] = await Promise.all([runJob(ma), runJob(mb)]);
assert("A 成功", ra.status === "done", ra.error);
assert("B 成功", rb.status === "done", rb.error);
assert("A 当前版本正确", state("tongren", "abc-analysis").current.ts === ra.ts);
assert("B 当前版本正确", state("tongren", "dept-summary").current.ts === rb.ts);
assert("锁已释放", !lockLeft());

/* ---------- 用例 4：同一模块并发，两次都不丢 ---------- */
section("用例 4：同一模块并发");
for (let round = 1; round <= 3; round++) {
  store.clear();
  const x = baseMeta({ module: "abc-analysis" });
  const y = baseMeta({ module: "abc-analysis" });
  await putStaging(x, snapshot(2, { tag: "x" }));
  await putStaging(y, snapshot(2, { tag: "y" }));
  const [rx, ry] = await Promise.all([runJob(x), runJob(y)]);
  const hist = state("tongren", "abc-analysis").history.map(h => h.ts);
  const okBoth = rx.status === "done" && ry.status === "done";
  const okHist = hist.includes(rx.ts) && hist.includes(ry.ts);
  const okCur = [rx.ts, ry.ts].includes(state("tongren", "abc-analysis").current.ts);
  assert(`第${round}轮 两次均成功`, okBoth, `x=${rx.status}:${rx.error} y=${ry.status}:${ry.error}`);
  assert(`第${round}轮 历史含两个版本`, okHist, hist.join(","));
  assert(`第${round}轮 当前版本指向其一`, okCur);
  assert(`第${round}轮 锁已释放`, !lockLeft());
}

/* ---------- 用例 5：多次串行上传，历史累积且当前版本始终最新 ---------- */
section("用例 5：串行上传 5 次");
store.clear();
let lastTs = null;
for (let i = 0; i < 5; i++) {
  const mm = baseMeta({ module: "abc-analysis" });
  await putStaging(mm, snapshot(2, { n: i }));
  const rr = await runJob(mm);
  if (rr.status !== "done") { assert(`第${i + 1}次成功`, false, rr.error); break; }
  lastTs = rr.ts;
}
assert("5 次全部完成后当前版本 = 最后一次", state("tongren", "abc-analysis").current.ts === lastTs);
assert("历史 5 条", state("tongren", "abc-analysis").history.length === 5);

/* ---------- 用例 6：小文件直传链路（commitManifest）并发 ---------- */
section("用例 6：小文件直传并发");
store.clear();
async function directUpload(wh, key, ts, tag) {
  const { result } = await api.commitManifest(wh, (mf) => {
    const st = mf.modules[key] || { current: null, history: [] };
    const meta = { ts, filename: "t.xlsx", uploadedBy: "yjccg", tag };
    mf.modules[key] = { current: meta, history: st.history.concat([meta]).slice(-60) };
    return { files: [{ path: `data/store/${wh}/${key}/${ts}.json`, content: JSON.stringify({ tag }) }], result: { ts } };
  });
  return result;
}
const [d1, d2, d3] = await Promise.all([
  directUpload("tongren", "abc-analysis", "20261227_100000", "d1"),
  directUpload("tongren", "abc-analysis", "20261227_100001", "d2"),
  directUpload("tongren", "abc-analysis", "20261227_100002", "d3")
]);
const dhist = state("tongren", "abc-analysis").history.map(h => h.ts);
assert("3 次直传都成功", [d1, d2, d3].every(x => x && x.ts));
assert("直传历史含 3 个版本", [d1.ts, d2.ts, d3.ts].every(t => dhist.includes(t)), dhist.join(","));
assert("直传当前版本指向其一", [d1.ts, d2.ts, d3.ts].includes(state("tongren", "abc-analysis").current.ts));
assert("锁已释放", !lockLeft());

/* ---------- 用例 7：大文件 + 小文件混合并发 ---------- */
section("用例 7：大文件与小文件混合并发");
store.clear();
const mixBig = baseMeta({ module: "abc-analysis" });
await putStaging(mixBig, snapshot(2, { tag: "big" }));
const [rMixBig, rMixSmall] = await Promise.all([
  runJob(mixBig),
  directUpload("tongren", "abc-analysis", "20261227_110000", "small")
]);
const mixHist = state("tongren", "abc-analysis").history.map(h => h.ts);
assert("大文件成功", rMixBig.status === "done", rMixBig.error);
assert("小文件成功", !!rMixSmall.ts);
assert("混合后历史含两版本", mixHist.includes(rMixBig.ts) && mixHist.includes(rMixSmall.ts), mixHist.join(","));
assert("锁已释放", !lockLeft());

/* ---------- 用例 8：后台提交阶段抛错时，错误信息必须可解释（回归 store/meta 作用域 bug）---------- */
section("用例 8：提交阶段异常的错误可解释性");
store.clear();
const badMeta = baseMeta({ module: "abc-analysis" });
/* 只写暂存 meta、不写任何 blob 分片 → 提交阶段必然失败 */
await putStaging(badMeta, []);
const rBad = await runJob(badMeta);
assert("失败任务状态为 error", rBad.status === "error", JSON.stringify(rBad.status));
assert("错误信息是字符串且非空", typeof rBad.error === "string" && rBad.error.length > 0, String(rBad.error));
assert("错误信息不含 is not defined", !/is not defined/.test(rBad.error), rBad.error);
assert("失败后未产生当前版本", !state("tongren", "abc-analysis").current, JSON.stringify(state("tongren", "abc-analysis").current));
assert("锁已释放", !lockLeft());

/* 提交成功后暂存对象应被清理（回归：成功分支 store 未定义导致清理被吞） */
store.clear();
const okMeta = baseMeta({ module: "abc-analysis", rowCount: 1 });
await putStaging(okMeta, snapshot(1, { tag: "cleanup" }));
const rOk = await runJob(okMeta);
assert("正常任务成功", rOk.status === "done", rOk.error);
assert("任务结果带 ts", !!rOk.ts);
assert("锁已释放", !lockLeft());


/* ---------- 用例 9：明文直传（浏览器无 CompressionStream 降级）----------
   回归本次生产 bug：「暂存文件解压/解析失败」。数据本身完好，只是未按 gzip 压缩。 */
section("用例 9：明文直传（encoding=plain）");
store.clear();
const m9 = baseMeta({ module: "abc-analysis", rowCount: 4 });
await putStaging(m9, snapshot(4), "plain");
let r9;
try { r9 = await runJob(m9); } catch (e) { r9 = { error: e.message }; }
assert("明文暂存上传成功（不被误判为解压失败）", r9 && r9.ts && !r9.error, r9.error || r9.ts);
assert("不得出现「解压/解析失败」", !/解压\/解析失败/.test(String(r9.error || "")), r9.error || "");
const ts9 = (r9.result && r9.result.ts) || r9.ts;
assert("明文：解码方式为 plain", r9.encoding === "plain", r9.encoding);
assert("明文：后台返回成功且带版本号", !!ts9 && !r9.error, r9.error || ts9);
assert("明文：行数正确入库", Number(r9.rowCount) === 4, r9.rowCount);
assert("明文：暂存已清理", (m9.blobKeys || []).every(k => !store.has(k)), m9.blobKeys);
assert("锁已释放", !lockLeft());

/* ---------- 用例 11：真坏数据仍必须失败，不能因兜底而放行 ---------- */
section("用例 11：真损坏数据仍被拒绝");
store.clear();
const m11 = baseMeta({ module: "abc-analysis" });
const brokenKey = `data/staging/${m11.warehouse}/${m11.module}/${m11.uploadId}.p0.bin`;
store.set(brokenKey, Buffer.from([0x1f, 0x8b, 0x08, 0x99, 0x00, 0x00, 0x00, 0x00])); /* gzip 头损坏 */
m11.blobKeys = [brokenKey]; m11.encoding = "gzip";
let r11;
try { r11 = await runJob(m11); } catch (e) { r11 = { error: e.message }; }
assert("损坏数据仍判失败", !!r11.error, r11.error);
assert("失败后未产生当前版本", state().current === null, state().current);
assert("锁已释放", !lockLeft());

/* ---------- 用例 12：小文件直传真实入口 /api/upload（回归 meta is not defined）---------- */
section("用例 12：小文件直传 /api/upload");
store.clear();
const smallReq = new Request("https://edgeone.local/api/upload", {
  method: "POST",
  body: JSON.stringify({
    warehouse: "tongren", module: "abc-analysis", filename: "small.xlsx",
    sheets: { S1: [["a", "b"], [1, 2]] }
  })
});
const smallResp = await api.handleUpload(smallReq);
const smallBody = await smallResp.json();
assert("小文件直传返回 ok", smallResp.status === 200 && smallBody.ok === true, JSON.stringify(smallBody));
assert("小文件直传返回 ts 与行数", !!smallBody.ts && smallBody.rowCount === 2, JSON.stringify(smallBody));
assert("小文件直传切换当前版本", state("tongren", "abc-analysis").current.ts === smallBody.ts);
const smallSnap = await api.ghGetFile(`data/store/tongren/abc-analysis/${smallBody.ts}.json`);
assert("小文件快照可回读", smallSnap && !!smallSnap.sheets && smallSnap.rowCount === 2);
assert("锁已释放", !lockLeft());

/* ---------- 用例 13：大文件端到端（Blob 二进制回读 → 快照 gzip 回读）----------
   回归 @edgeone/pages-blob get() 默认 type="text" 将 gzip 字节按 UTF-8 损坏导致 incorrect header check */
section("用例 13：大文件二进制回读与快照消费");
store.clear();
const m13 = baseMeta({ module: "abc-analysis", rowCount: 3 });
await putStaging(m13, snapshot(3, { tag: "binary" }), "gzip");
const r13 = await runJob(m13);
assert("gzip 暂存提交成功（无 incorrect header check）", r13.status === "done" && !!r13.ts, r13.error);
const snap13 = await api.ghGetFile(`data/store/tongren/abc-analysis/${r13.ts}.json`);
assert("大文件快照解压回读成功", snap13 && !!snap13.sheets && snap13.rowCount === 3, snap13 && snap13.error);
assert("回读内容与上传一致", snap13 && snap13.tag === "binary", snap13 && snap13.tag);
assert("锁已释放", !lockLeft());

/* ---------- 用例 14：明文暂存落盘后应为 gzip，快照可正常解压 ---------- */
section("用例 14：明文暂存落盘 gzip 归一化");
store.clear();
const m14 = baseMeta({ module: "abc-analysis", rowCount: 5 });
await putStaging(m14, snapshot(5, { tag: "plain" }), "plain");
const r14 = await runJob(m14);
assert("明文暂存提交成功", r14.status === "done" && !!r14.ts, r14.error);
const snap14 = await api.ghGetFile(`data/store/tongren/abc-analysis/${r14.ts}.json`);
assert("明文暂存落盘为 gzip 且可解压", snap14 && !!snap14.sheets && snap14.tag === "plain");
assert("锁已释放", !lockLeft());

/* ---------- 用例 15：旧版前端未声明 encoding 却上传明文（缓存页面兼容）---------- */
section("用例 15：未声明 encoding 的明文兜底");
store.clear();
const m15 = baseMeta({ module: "abc-analysis", rowCount: 6 });
const key15 = `data/staging/tongren/abc-analysis/${m15.uploadId}.p0.bin`;
store.set(key15, Buffer.from(snapshot(6, { tag: "legacy" }), "utf8"));
m15.blobKeys = [key15]; /* 故意不带 encoding，默认按 gzip 声明 */
const r15 = await runJob(m15);
assert("未声明 encoding 的明文仍能提交", r15.status === "done" && !!r15.ts, r15.error);
const snap15 = await api.ghGetFile(`data/store/tongren/abc-analysis/${r15.ts}.json`);
assert("兜底明文落盘后可正常解压", snap15 && !!snap15.sheets && snap15.tag === "legacy");
assert("锁已释放", !lockLeft());

/* ---------- 用例 16：base64 分片对齐（回归上传成功但快照损坏导致看板退回内置数据）---------- */
section("用例 16：base64 分片跨片对齐");
store.clear();
const bigRows = Array.from({ length: 400000 }, (_, i) => ["商品" + i, i, i * 2, "2026-12-27"]);
const bigText = JSON.stringify({ sheets: { S1: bigRows }, sheetNames: ["S1"], rowCount: bigRows.length });
const bigB64 = zlib.gzipSync(Buffer.from(bigText, "utf8")).toString("base64");
const chunkSize = Math.round(1.6 * 1024 * 1024 / 4) * 4; /* 必须为 4 的倍数 */
const shas16 = [];
for (let i = 0; i < bigB64.length; i += chunkSize) {
  const r = await api.handleUploadChunk(new Request("https://edgeone.local/api/upload/chunk", {
    method: "POST", body: JSON.stringify({ content: bigB64.slice(i, i + chunkSize) })
  }));
  const j = await r.json();
  assert(`分片 ${shas16.length} 创建成功`, r.status === 200 && !!j.sha, JSON.stringify(j));
  shas16.push(j.sha);
}
assert("分片数 > 1（覆盖跨片边界）", shas16.length > 1, shas16.length);
const up16Resp = await api.handleUpload(new Request("https://edgeone.local/api/upload", {
  method: "POST", body: JSON.stringify({
    warehouse: "tongren", module: "abc-analysis", filename: "big.xlsx",
    chunks: shas16, gzip: true, gzipParts: true, sheetNames: ["S1"], rowCount: bigRows.length
  })
}));
const up16 = await up16Resp.json();
assert("分片直传返回 ok", up16Resp.status === 200 && up16.ok === true, JSON.stringify(up16));
const snap16 = up16.ts ? await api.ghGetFile(`data/store/tongren/abc-analysis/${up16.ts}.json`) : null;
assert("分片快照解压回读成功", snap16 && snap16.sheets && snap16.sheets.S1.length === bigRows.length, snap16 && snap16.error);
assert("锁已释放", !lockLeft());

/* ---------- 用例 17：未 4 对齐的 base64 分片必须拒绝，避免静默写坏快照 ---------- */
section("用例 17：拒绝未对齐分片");
store.clear();
const badResp = await api.handleUploadChunk(new Request("https://edgeone.local/api/upload/chunk", {
  method: "POST", body: JSON.stringify({ content: bigB64.slice(0, 1677722) })
}));
const badJson = await badResp.json();
assert("未 4 对齐分片被拒绝", badResp.status === 400 && badJson.ok === false, JSON.stringify(badJson));
assert("错误提示刷新页面重试", /刷新页面/.test(badJson.error || ""), badJson.error);

/* ---------- 用例 18：源数据读取规则（当日最新优先，否则沿用旧数据）---------- */
section("用例 18：当日更新优先 / 无当日沿用旧数据");
store.clear();
const today = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10).replace(/-/g, "");
const oldTs = "20261201_100000", todayTs1 = `${today}_090000`, todayTs2 = `${today}_150000`;
const putSnap = (ts, tag) => store.set(`data/store/tongren/abc-analysis/${ts}.json`,
  Buffer.from(JSON.stringify({ sheets: { S1: [["tag"], [tag]] }, rowCount: 2, tag, ts }, "utf8")));
putSnap(oldTs, "old"); putSnap(todayTs1, "today1"); putSnap(todayTs2, "today2");
const mfToday = { warehouse: "tongren", modules: { "abc-analysis": {
  current: { ts: todayTs2 }, history: [{ ts: oldTs }, { ts: todayTs1 }, { ts: todayTs2 }]
} } };
const b18 = await api.warehouseData.loadBundle("tongren", ["abc-analysis"], mfToday);
assert("当日多版本取当日最新", b18.modules["abc-analysis"] && b18.modules["abc-analysis"].tag === "today2", b18.modules["abc-analysis"] && b18.modules["abc-analysis"].tag);
assert("selection 标记 today=true", b18.selection["abc-analysis"].today === true);
assert("selection.todayTs 为当日最新", b18.selection["abc-analysis"].todayTs === todayTs2);

const mfOld = { warehouse: "tongren", modules: { "abc-analysis": {
  current: { ts: oldTs }, history: [{ ts: oldTs }]
} } };
const b18b = await api.warehouseData.loadBundle("tongren", ["abc-analysis"], mfOld);
assert("无当日更新时沿用旧版本", b18b.modules["abc-analysis"] && b18b.modules["abc-analysis"].tag === "old", b18b.modules["abc-analysis"] && b18b.modules["abc-analysis"].tag);
assert("selection 标记 today=false", b18b.selection["abc-analysis"].today === false);

/* 用未缓存的模块键验证「当日最新快照损坏 → 回退当日上一版本」 */
const modC = "dept-summary";
const putSnapC = (ts, tag) => store.set(`data/store/tongren/${modC}/${ts}.json`,
  Buffer.from(JSON.stringify({ sheets: { S1: [["tag"], [tag]] }, rowCount: 2, tag, ts }, "utf8")));
putSnapC(oldTs, "old"); putSnapC(todayTs1, "today1"); /* todayTs2 故意缺失 */
const mfC = { warehouse: "tongren", modules: { [modC]: {
  current: { ts: todayTs2 }, history: [{ ts: oldTs }, { ts: todayTs1 }, { ts: todayTs2 }]
} } };
const b18c = await api.warehouseData.loadBundle("tongren", [modC], mfC);
assert("当日最新损坏时回退当日上一版本", b18c.modules[modC] && b18c.modules[modC].tag === "today1", b18c.modules[modC] && b18c.modules[modC].tag);
assert("回退版本仍属当日", b18c.selection[modC].today === true);

/* ---------- 用例 19：加密/原始 Excel 云端解密解析链路（encoding=raw-xlsx）---------- */
section("用例 19：原始 Excel 云端解析（含密码保护文件）");
store.clear();
const vm = await import("node:vm");
const fs = await import("node:fs");
const xlsxCtx = { console, Buffer, Uint8Array, ArrayBuffer, TextEncoder, TextDecoder, Date, Math, JSON, RegExp, Error, TypeError, Map, Set, WeakMap, Promise };
xlsxCtx.global = xlsxCtx; xlsxCtx.self = xlsxCtx;
vm.createContext(xlsxCtx);
vm.runInContext(fs.readFileSync("dist/vendor/xlsx.full.min.js", "utf8"), xlsxCtx);
const X = xlsxCtx.XLSX;
const wb19 = X.utils.book_new();
X.utils.book_append_sheet(wb19, X.utils.aoa_to_sheet([["标题"], ["商品编码", "商品名称", "当前库存"], ["1001", "测试商品", 88]]), "1、自动订货表-底表");
const plainXlsx = X.write(wb19, { bookType: "xlsx", type: "buffer" });
const encFile = fs.existsSync("C:/Users/ADMINI~1/AppData/Local/Temp/pcheck/oct/package/encrypted.xlsx")
  ? fs.readFileSync("C:/Users/ADMINI~1/AppData/Local/Temp/pcheck/oct/package/encrypted.xlsx") : null;
const uploadId19 = "20261227_190000_raw123";
const key19 = `staging/tongren/order-check/${uploadId19}.gz`;
store.set(key19, encFile || plainXlsx);
const meta19 = baseMeta({ uploadId: uploadId19, module: "order-check", rowCount: 0, encoding: "raw-xlsx", blobKeys: [key19] });
const r19 = await runJob(meta19);
assert("raw-xlsx 上传提交成功", r19.status === "done" && !!r19.ts, r19.error);
assert("云端解析出真实工作表", Array.isArray(r19.sheetNames) && r19.sheetNames.length > 0, JSON.stringify(r19.sheetNames));
assert("云端解析出真实行数", Number(r19.rowCount) > 0, r19.rowCount);
const snap19 = await api.ghGetFile(`data/store/tongren/order-check/${r19.ts}.json`);
assert("快照可回读且含 sheets", snap19 && !!snap19.sheets && !!snap19.sheets["1、自动订货表-底表"]);
assert("快照含解密后的商品数据", snap19 && JSON.stringify(snap19.sheets).includes("测试商品"), snap19 && snap19.rowCount);
assert("锁已释放", !lockLeft());

/* ---------- 用例 20：配送计划自动同步前一自然日数据 ---------- */
section("用例 20：上传文件含前一日数据时同步更新前一日");
const header20 = ["c0","c1","c2","c3","日期","c5","c6","门店名称","c8","c9","c10","c11","c12","c13","计划额(元)","实际额(元)"];
const row20 = (date, store, plan, act) => {
  const r = new Array(16).fill(""); r[4] = date; r[7] = store; r[14] = plan; r[15] = act; return r;
};
const bundle20 = { warehouse: "tongren", updatedAt: "2026-12-27 18:00", modules: {
  "store-business-daily": { sheets: { "工作表0": [
    ["门店-营业日汇总"], ["说明"], header20,
    row20("2026-12-26", "门店A", 100000, 80000),
    row20("2026-12-27", "门店A", 120000, 90000)
  ] } }
} };
const base20 = { daily: { "2026-12-26": [10, 1] }, stores: [], categories: [], regions: [], storeRegions: [] };
const dash20 = api.warehouseData.buildDashboard(bundle20, base20);
assert("前一日实际数据被同步更新", dash20 && dash20.daily["2026-12-26"] && dash20.daily["2026-12-26"][1] === 8, dash20 && JSON.stringify(dash20.daily));
assert("当日实际数据同步更新", dash20 && dash20.daily["2026-12-27"] && dash20.daily["2026-12-27"][1] === 9, dash20 && JSON.stringify(dash20.daily));
assert("门店两日明细均已写入", dash20 && dash20.stores.length === 2, dash20 && dash20.stores.length);

console.log(`\n结果：${pass} 通过，${fail} 失败`);
process.exit(fail ? 1 : 0);

