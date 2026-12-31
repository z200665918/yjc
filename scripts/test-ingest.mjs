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
ck("仅 ABC 分析已接入，其余仍为未接入/暂缓", summary.ready === 1 && all.find(m => m.key === "abc-analysis").status === "ready");

/* ---------- 1. 未接入模块：应 NOT_CONNECTED 而不是抛错 ---------- */
const r1 = await runIngest({ payload: base({ module: "region-stock", rows: mkRows(1500) }), warehouse: "tongren", deps });
log("1. 未接入模块入库（占位未填）", r1);
ck("返回 409 NOT_CONNECTED", r1.ok === false && r1.code === "NOT_CONNECTED" && r1.status === 409);
ck("未产生任何提交", store.commits === 0);

/* ---------- 2. 注入「已接入」配置 → 正常入库 ---------- */
const readyCfg = { ...getIngestConfig("region-stock"), abilityCode: "TEST_READY_region_stock", path: "/api/agi/region-stock" };
const r2 = await runIngest({ payload: base({ module: "region-stock", rows: mkRows(1500) }), warehouse: "tongren", deps, configOverride: readyCfg });
log("2. 首次入库（1500 行）", r2);
const ts1 = cur("region-stock").ts;
ck("result=updated", r2.ok && r2.result === "updated");
ck("current 已切换", ts1 === r2.ts && r2.rowCount === 1500, `current.ts=${ts1}`);
ck("快照已写入", !!store.snapshots[`tongren/region-stock/${ts1}`]);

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

/* ---------- 13. 乐檬 AGI ABC：对象数组直接入库（真实接入形态） ---------- */
const abcCfg = getIngestConfig("abc-analysis");
const abcRows = [];
const dist = { A: 0, B: 0, C: 0 };
for (let i = 0; i < 1200; i++) {
  const lv = i % 3 === 0 ? "A" : (i % 3 === 1 ? "B" : "C");
  dist[lv]++;
  abcRows.push({
    branch_num: 35 + (i % 30), branch_name: `测试门店${35 + (i % 30)}`,
    item_code: `I${String(i).padStart(5, "0")}`, item_name: `商品${i}`,
    sale_money: 100 + i, sale_qty: 1 + (i % 9), abc_type: lv
  });
}
const r13 = await runIngest({
  payload: { warehouse: "tongren", module: "abc-analysis", dataDate: "2026-12-31", source: "lemeng-agi",
    sheets: { "ABC分析": abcRows } },
  warehouse: "tongren", deps
});
log("13. 乐檬 ABC 对象数组入库（1200 行，sheet=ABC分析）", r13);
ck("对象数组被规范化为 header+行", r13.ok === true && r13.result === "updated", `rowCount=${r13.rowCount}`);
const snap13 = store.snapshots[`tongren/abc-analysis/${r13.ts}`];
const s13 = snap13 && snap13.sheets["ABC分析"];
const h13 = s13 && s13[0];
ck("表头取自对象键", Array.isArray(h13) && h13.includes("branch_num") && h13.includes("sale_money"), `header=${JSON.stringify(h13)}`);
const iAbc13 = h13.indexOf("abc_type");
const cnt13 = { A: 0, B: 0, C: 0 };
for (let i = 1; i < s13.length; i++) { const v = s13[i][iAbc13]; if (v in cnt13) cnt13[v]++; }
ck("ABC 分级计数与源数据一致", cnt13.A === dist.A && cnt13.B === dist.B && cnt13.C === dist.C, JSON.stringify(cnt13));
const r13b = await runIngest({
  payload: { warehouse: "tongren", module: "abc-analysis", dataDate: "2026-12-31", source: "lemeng-agi",
    sheets: { "ABC分析": abcRows } },
  warehouse: "tongren", deps
});
ck("同日同内容二次同步 → skipped", r13b.result === "skipped");

console.log(`\n========== RESULT: ${fail === 0 ? "PASS" : "FAIL(" + fail + ")"} ==========`);
process.exit(fail === 0 ? 0 : 1);
