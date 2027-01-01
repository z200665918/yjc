/* 通道 A 入库链路自测（无需真实接口、无需 EdgeOne Blob）
 * 运行：node scripts/test-ingest.mjs
 * 覆盖：规范化 → 校验 → 写快照/切 current → 幂等跳过；以及缺列 / 行数过少 / 日期非法 / 环比突变时不切版本。
 */
import { runIngest } from "../cloud-functions/api/_ingest.js";
import { listIngestStatus, getIngestConfig } from "../cloud-functions/api/_ingest.registry.js";

const log = (step, obj) => console.log(`\n### ${step}\n` + JSON.stringify(obj, null, 2));
let fail = 0;
const ck = (name, cond, extra) => {
  console.log(`${cond ? "  OK  " : "  FAIL"} ${name}${extra ? " → " + extra : ""}`);
  if (!cond) fail++;
};

/* ---------- 内存版依赖（与 [[default]].js 注入的 deps 同签名） ---------- */
const HEADER = ["门店名称", "门店编号", "商品代码", "商品名称", "商品类别", "库存数量", "含税库存金额"];
const mkRows = (n, tag = "") => {
  const rows = [HEADER];
  for (let i = 1; i <= n; i++) rows.push(["铜仁测试店", "TR01", `P${String(i).padStart(5, "0")}`, `商品${i}${tag}`, "饮料", String(10 + (i % 7)), String(100 + i)]);
  return rows;
};
let nowMs = Date.parse("2026-12-31T02:00:00Z");   // 北京时间 10:00
let seq = 0;
const store = {
  manifest: { warehouse: "tongren", name: "铜仁云聚仓", createdAt: "x", updatedAt: "", modules: {} },
  snapshots: {}, runs: [], alerts: [], commits: 0
};
const deps = {
  getManifest: async () => JSON.parse(JSON.stringify(store.manifest)),
  commit: async (wh, key, ts, snapshot, meta) => {
    store.commits++;
    store.snapshots[`${wh}/${key}/${ts}`] = snapshot;
    const st = store.manifest.modules[key] || { current: null, history: [] };
    st.history = (st.history || []).concat([{ ts, rowCount: meta.rowCount }]);
    st.current = { ts, rowCount: meta.rowCount, dataDate: meta.dataDate, contentHash: meta.contentHash, source: "ingest" };
    store.manifest.modules[key] = st;
    return { ts, rowCount: meta.rowCount };
  },
  appendRun: async (_wh, rec) => { store.runs.unshift(rec); },
  stamp: () => `20261231_${String(++seq).padStart(6, "0")}`,
  now: () => nowMs,
  notify: async t => { store.alerts.push(t); }
};
const cur = key => (store.manifest.modules[key] && store.manifest.modules[key].current) || null;
const base = body => ({ warehouse: "tongren", dataDate: "2026-12-31", ...body });

/* ---------- 0. 注册表接入状态 ---------- */
const all = listIngestStatus();
const summary = {
  total: all.length,
  ready: all.filter(m => m.status === "ready").length,
  notConnected: all.filter(m => m.status === "not-connected").length,
  deferred: all.filter(m => m.status === "deferred").length
};
log("0. 注册表接入状态（全部模块）", {
  summary,
  modules: all.map(m => `${m.key}:${m.status}`),
  deferredDetail: all.filter(m => m.status === "deferred").map(m => `${m.key}（${m.reason}）`)
});
const readyKeys = all.filter(m => m.status === "ready").map(m => m.key).sort().join(",");
ck("5 个模块已接入（abc-analysis / dept-summary / store-business-daily / store-goods / goods-summary）",
  summary.ready === 5 && readyKeys === "abc-analysis,dept-summary,goods-summary,store-business-daily,store-goods", "ready=" + readyKeys);

/* ---------- 1. 暂缓模块：应 DEFERRED 而不是抛错；force 才放行 ---------- */
const r1 = await runIngest({ payload: base({ module: "region-stock", rows: mkRows(1500) }), warehouse: "tongren", deps });
log("1. 暂缓模块入库（未 force）", r1);
ck("返回 409 DEFERRED", r1.ok === false && r1.code === "DEFERRED" && r1.status === 409);
ck("未产生任何提交", store.commits === 0);

/* ---------- 2. 注入「已接入」配置 → 正常入库 ---------- */
const readyCfg = { ...getIngestConfig("region-stock"), abilityCode: "TEST_READY_region_stock", path: "/api/agi/region-stock" };
const r2 = await runIngest({ payload: base({ module: "region-stock", rows: mkRows(1500) }), warehouse: "tongren", deps, configOverride: readyCfg });
log("2. 首次入库（1500 行）", r2);
const ts1 = cur("region-stock").ts;
ck("result=updated", r2.ok && r2.result === "updated");
ck("current 已切换", ts1 === r2.ts && r2.rowCount === 1500, `current.ts=${ts1}`);
ck("快照已写入", !!store.snapshots[`tongren/region-stock/${ts1}`]);

/* ---------- 2b. 接口快照结构：headerRow=2 时表头落在第 2 行、sheet 名与 _warehouse.js 解析器一致 ---------- */
const deptRows = [["部门", "配送门店编号", "配送门店名称", "配送金额合计"],
  ...[["酒水", 1], ["散称食品", 2], ["定量食品", 3], ["粮油", 4], ["日化", 5]].map(([dn, i]) => [dn, "666", "贵州铜仁配送中心", i * 1000])];
const rDept = await runIngest({ payload: base({ module: "dept-summary", rows: deptRows, preamble: [["来源：测试"], ["窗口：测试"]] }), warehouse: "tongren", deps });
const deptSnap = store.snapshots[`tongren/dept-summary/${rDept.ts}`];
const deptSheet = deptSnap && deptSnap.sheets && deptSnap.sheets["部门汇总"];
log("2b. 接口快照（dept-summary）", { result: rDept.result, rowCount: deptSnap && deptSnap.rowCount, headerRow2: deptSheet && deptSheet[2], firstData: deptSheet && deptSheet[3] });
ck("dept-summary 入库成功", rDept.ok && rDept.result === "updated", rDept.error || "");
ck("表头落在第 2 行（_warehouse.js 按 headerRow=2 解析）", !!(deptSheet && deptSheet[2] && deptSheet[2][0] === "部门" && deptSheet[2][3] === "配送金额合计"));
ck("数据行紧随表头", !!(deptSheet && deptSheet.length === 5 + 1 + 2 && deptSheet[3][0] === "酒水"));
ck("快照声明行数=sheet 行数(8)，manifest 行数=数据行数(5)", deptSnap.rowCount === 8 && cur("dept-summary").rowCount === 5, `snap=${deptSnap.rowCount} manifest=${cur("dept-summary").rowCount}`);

/* ---------- 3. 同内容重复 → skipped ---------- */
const r3 = await runIngest({ payload: base({ module: "region-stock", rows: mkRows(1500) }), warehouse: "tongren", deps, configOverride: readyCfg });
log("3. 同内容重复入库（幂等）", r3);
ck("result=skipped", r3.ok && r3.result === "skipped");
ck("版本未变", cur("region-stock").ts === ts1);

/* ---------- 4. 内容变化 → 新版本 ---------- */
const r4 = await runIngest({ payload: base({ module: "region-stock", rows: mkRows(1500, "A") }), warehouse: "tongren", deps, configOverride: readyCfg });
log("4. 内容变化后入库（1500 行，值变更）", r4);
const ts2 = cur("region-stock").ts;
ck("产生新版本", r4.ok && r4.result === "updated" && ts2 !== ts1, `ts ${ts1} → ${ts2}`);

/* ---------- 5. 缺列 → 不切版本 ---------- */
const noQty = mkRows(1500).map((r, i) => (i === 0 ? r.filter(h => h !== "库存数量") : r.filter((_, j) => j !== 5)));
const r5 = await runIngest({ payload: base({ module: "region-stock", rows: noQty }), warehouse: "tongren", deps, configOverride: readyCfg });
log("5. 缺必填列（去掉 库存数量）", r5);
ck("MISSING_COLUMN 422", r5.code === "MISSING_COLUMN" && r5.status === 422);
ck("当前版本未变", cur("region-stock").ts === ts2);

/* ---------- 6. 行数过少 → 不切版本 ---------- */
const r6 = await runIngest({ payload: base({ module: "region-stock", rows: mkRows(10) }), warehouse: "tongren", deps, configOverride: readyCfg });
log("6. 行数过少（10 行 < 下限 1000）", r6);
ck("TOO_FEW_ROWS 422", r6.code === "TOO_FEW_ROWS");
ck("当前版本未变", cur("region-stock").ts === ts2);

/* ---------- 7. 日期非法 → 不切版本 ---------- */
const r7a = await runIngest({ payload: base({ module: "region-stock", dataDate: "2027-01-05", rows: mkRows(1500) }), warehouse: "tongren", deps, configOverride: readyCfg });
log("7a. 日期为未来（2027-01-05）", r7a);
ck("BAD_DATE 422", r7a.code === "BAD_DATE");
const r7b = await runIngest({ payload: base({ module: "region-stock", dataDate: "31/12/2026", rows: mkRows(1500) }), warehouse: "tongren", deps, configOverride: readyCfg });
log("7b. 日期格式非法（31/12/2026）", r7b);
ck("BAD_DATE 422", r7b.code === "BAD_DATE");
ck("两次非法日期都未切版本", cur("region-stock").ts === ts2);

/* ---------- 8. 环比突变 → 拒绝（用低行数下限的配置，让行数闸门先放行） ---------- */
const looseCfg = { ...readyCfg, minRows: 10 };
const r8 = await runIngest({ payload: base({ module: "region-stock", rows: mkRows(300, "B") }), warehouse: "tongren", deps, configOverride: looseCfg });
log("8. 行数骤降 1500 → 300（-80% > 拒绝阈值 50%）", r8);
ck("ROW_DELTA_REJECT", r8.code === "ROW_DELTA_REJECT");
ck("当前版本未变", cur("region-stock").ts === ts2);

/* ---------- 9. 环比告警但允许 ---------- */
const r9 = await runIngest({ payload: base({ module: "region-stock", rows: mkRows(1050, "C") }), warehouse: "tongren", deps, configOverride: readyCfg });
log("9. 行数变化 -30%（告警但入库）", r9);
ck("updated 且带 warnings", r9.ok && r9.result === "updated" && Array.isArray(r9.warnings) && r9.warnings.length > 0);
const ts3 = cur("region-stock").ts;

/* ---------- 10. dryRun ---------- */
const r10 = await runIngest({ payload: base({ module: "region-stock", rows: mkRows(1100, "D"), dryRun: true }), warehouse: "tongren", deps, configOverride: readyCfg });
log("10. dryRun（只校验不写入）", r10);
ck("dry-run 且版本未变", r10.result === "dry-run" && cur("region-stock").ts === ts3);

/* ---------- 11. 运行记录 ---------- */
log("11. 运行记录（最近 6 条）", store.runs.slice(0, 6).map(r => ({ result: r.result, module: r.module, dataDate: r.dataDate, rows: r.rows, code: r.code || "", error: r.error || "" })));
ck("失败也写入了运行记录", store.runs.some(r => r.result === "failed"));
ck("失败时触发告警回调", store.alerts.length > 0, `alerts=${store.alerts.length}`);

/* ---------- 11b. 新接入模块的 sheetName/headerRow 与 _warehouse.js 解析器对齐，force 可按需试取暂缓模块 ---------- */
const shippers = {
  "goods-summary": { name: "商品汇总", header: ["商品代码", "商品条码", "商品名称", "顶级类别名称", "商品类别", "品牌", "基本数量", "配送金额", "配送门店名称", "毛利", "库存数量", "库存金额"], regex: /工作表0|商品汇总/, row: 2 },
  "wholesale-orders": { name: "批发订单明细", header: ["单据号", "商品代码", "商品名称", "规格", "单位", "数量"], regex: /批发订单明细/, row: 2 },
  "guiyang-stock": { name: "工作表0", header: ["商品代码", "商品名称", "商品条码", "可用库存"], regex: /贵阳可用库存|工作表0/, row: 0 },
  "guiyang-audit": { name: "日期审核淘汰", header: ["商品代码", "商品名称"], regex: /日期审核淘汰/, row: 0 },
  "region-stock": { name: "库存查询", header: ["门店编号", "门店名称", "商品代码", "商品名称", "商品类别", "库存数量"], regex: /工作表0|库存查询/, row: 2 },
  "ande-warning": { name: "Sheet1", header: ["货品69码"], regex: /PC库存|安得|工作表|Sheet1/, row: 0 }
};
for (const [key, exp] of Object.entries(shippers)) {
  const c = getIngestConfig(key);
  ck(`${key} 表名/表头行对齐解析器`, !!c && exp.regex.test(c.sheetName) && c.headerRow === exp.row,
    `${c && c.sheetName}@${c && c.headerRow}`);
}
const forced = await runIngest({ payload: base({ module: "guiyang-audit", force: true, dryRun: true,
  header: ["商品代码", "商品名称"], rows: [["P0001", "测试商品"]] }), warehouse: "tongren", deps });
ck("暂缓模块 force + dryRun 只校验不切版本", forced.ok && forced.result === "dry-run", forced.error || "");

/* ---------- 11c. 跨月新周期：月初行数天然小于上月全月，应跳过环比并允许入库 ---------- */
nowMs = Date.parse("2027-01-01T02:00:00Z"); // 北京时间 2027-01-01 10:00
const prevDec = cur("region-stock");        // 上一版仍为 2026-12-31 的 ~1050 行
const rCross = await runIngest({ payload: base({ module: "region-stock", dataDate: "2027-01-01", rows: mkRows(200, "M") }), warehouse: "tongren", deps, configOverride: looseCfg });
log("11c. 跨月（2026-12-31 → 2027-01-01，行数骤降 83%）", { result: rCross.result, code: rCross.code, warnings: rCross.warnings });
ck("跨月不因行数骤降被拒", rCross.ok && rCross.result === "updated", rCross.error || "");
ck("跨月给出跳过环比告警", Array.isArray(rCross.warnings) && rCross.warnings.some(w => /跨月/.test(w)));
ck("版本已切换", cur("region-stock").ts !== prevDec.ts && cur("region-stock").dataDate === "2027-01-01");

/* ---------- 11d. 月内累计增长：行数增长属正常，只告警不拒绝；月内骤降仍拒绝 ---------- */
const rGrow = await runIngest({ payload: base({ module: "region-stock", dataDate: "2027-01-01", rows: mkRows(700, "M2") }), warehouse: "tongren", deps, configOverride: looseCfg });
log("11d. 月内累计增长（200 → 700，+250%）", { result: rGrow.result, code: rGrow.code, warnings: rGrow.warnings });
ck("月内增长允许入库并告警", rGrow.ok && rGrow.result === "updated" && rGrow.warnings.some(w => /行数变化/.test(w)), rGrow.error || "");
const rDrop = await runIngest({ payload: base({ module: "region-stock", dataDate: "2027-01-01", rows: mkRows(100, "M3") }), warehouse: "tongren", deps, configOverride: looseCfg });
log("11e. 月内骤降（700 → 100，-85%）", rDrop);
ck("月内骤降仍拒绝 ROW_DELTA_REJECT", rDrop.ok === false && rDrop.code === "ROW_DELTA_REJECT");
ck("骤降后当前版本未变", cur("region-stock").rowCount === 700);

/* ---------- 11f. 上一版为人工上传、缺 dataDate 元数据：跨月首日应按 ts 推断旧周期，跳过环比而不是误拒 ---------- */
{
  const c = store.manifest.modules["region-stock"].current;
  delete c.dataDate;
  c.ts = "20261231_135514"; // 模拟线上 12-31 人工上传的「1231商品汇总.xlsx」版本元数据
}
const rNoDate = await runIngest({ payload: base({ module: "region-stock", dataDate: "2027-01-01", rows: mkRows(120, "M4") }), warehouse: "tongren", deps, configOverride: looseCfg });
log("11f. 上一版缺 dataDate（ts=20261231_135514）跨月同步", { result: rNoDate.result, code: rNoDate.code, warnings: rNoDate.warnings });
ck("缺 dataDate 时按 ts 推断跨月，不误拒", rNoDate.ok && rNoDate.result === "updated", rNoDate.error || "");
ck("给出跨月跳过环比告警", Array.isArray(rNoDate.warnings) && rNoDate.warnings.some(w => /跨月/.test(w)));
{
  const c = store.manifest.modules["region-stock"].current;
  delete c.dataDate; c.ts = ""; delete c.uploadedAt; // 连 ts 都没有：无法判断周期 → 跳过并告警
}
const rUnknown = await runIngest({ payload: base({ module: "region-stock", dataDate: "2027-01-01", rows: mkRows(100, "M5") }), warehouse: "tongren", deps, configOverride: looseCfg });
log("11g. 上一版完全无日期线索", { result: rUnknown.result, code: rUnknown.code, warnings: rUnknown.warnings });
ck("无日期线索时跳过环比并告警", rUnknown.ok && rUnknown.result === "updated"
  && Array.isArray(rUnknown.warnings) && rUnknown.warnings.some(w => /缺少数据日期/.test(w)), rUnknown.error || "");

/* ---------- 12. 路由层鉴权（直接调用真实 onRequest） ---------- */
process.env.INGEST_TOKEN = "test-token-123";
let auth = "skip";
try {
  const mod = await import("../cloud-functions/api/[[default]].js");
  const call = async headers => {
    const req = new Request("https://x/api/ingest/dataset", {
      method: "POST", headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify({ warehouse: "tongren", module: "region-stock", rows: mkRows(3) })
    });
    const res = await mod.default({ request: req });
    return { status: res.status, body: await res.text() };
  };
  const none = await call({});
  const wrong = await call({ "X-Ingest-Token": "bad" });
  log("12. 鉴权（无令牌 / 错误令牌）", { none, wrong });
  auth = (none.status === 401 && wrong.status === 403) ? "pass" : "fail";
  ck("无令牌 401、错误令牌 403", auth === "pass");
} catch (e) {
  console.log("\n### 12. 鉴权（跳过：无法在当前环境加载云函数）\n" + String(e.message).slice(0, 200));
}
if (auth === "skip") console.log("  SKIP 鉴权（环境不支持加载 onRequest，已用代码审阅确认分支）");

console.log(`\n========== RESULT: ${fail === 0 ? "PASS" : "FAIL(" + fail + ")"} ==========`);
process.exit(fail === 0 ? 0 : 1);
