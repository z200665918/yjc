/**
 * 乐檬 AGI 定时取数 → 分批 + 重试 + 合并 → 写入看板（通道 A）
 * ------------------------------------------------------------------
 * 来源：用户提供的 yjc-lemeng-sync 包内的实现，已按本仓库的通道 A 入库接口改造：
 *   - 取数仍走乐檬 AGI REST：https://cloud.nhsoft.cn/agi/api + Bearer pt_ 令牌
 *   - 写入改为 POST /api/ingest/dataset（X-Ingest-Token），走「规范化→校验→幂等→切版本」链路，
 *     不再依赖 /api/upload 的管理员登录态（原来用 x-cron-secret 旁路，风险更高且绕过校验）
 *
 * 触发方式：
 *   - 手动：POST /api/lemeng-sync?cron_secret=xxx（或 GET，便于浏览器直接触发）
 *   - 定时：edgeone.json schedules → 同一路径（每日 08:00 Asia/Shanghai）
 *
 * 环境变量：
 *   LEMENG_TOKEN        pt_ 开头的用户个人令牌（必填，仅服务端；本地 .env.local 里同名变量为 LEMON_AGI_TOKEN，两者都认）
 *   INGEST_TOKEN        通道 A 入库令牌（必填，与 /api/ingest/dataset 一致）
 *   CRON_SECRET         触发鉴权串（必填；定时触发可用 ALLOW_CRON_NO_SECRET=1 免密）
 *   LEMENG_AGI_BASE     默认 https://cloud.nhsoft.cn/agi/api
 *   SYNC_WAREHOUSE      默认 tongren
 *   SYNC_MODULE         默认 abc-analysis
 *   SYNC_EXCLUDE_BRANCH 默认 666
 *   SYNC_BATCH_SIZE     默认 12（超时就调小）
 *   SYNC_BATCH_GAP_MS   默认 1200
 *   SYNC_TIMEOUT_MS     默认 60000
 *   SYNC_RETRY          默认 3
 *   SYNC_DAYS           不填=本月1号~今天；填数字=最近 N 天（接口上限 31 天）
 */

const AGI_BASE = process.env.LEMENG_AGI_BASE || "https://cloud.nhsoft.cn/agi/api";
const ABC_PATH = "/nhsoft.report.ai.abcanalysis.find";
/* 门店档案能力：实测唯一可用的是 nhsoft.ama.ai.branch.find（基础资料-线下门店查询）
   入参是 page_number / page_size（page_size 上限 100），不是 page / page_size */
const BRANCH_ABILITY = process.env.LEMENG_BRANCH_ABILITY || "nhsoft.ama.ai.branch.find";
const BRANCH_PAGE_SIZE = 100;

const sleep = ms => new Promise(r => setTimeout(r, ms));

function bearer() {
  /* 兼容两种变量名：线上环境用 LEMENG_TOKEN，本地 .env.local 里是 LEMON_AGI_TOKEN */
  const t = (process.env.LEMENG_TOKEN || process.env.LEMON_AGI_TOKEN || "").trim();
  if (!t) throw new Error("未配置 LEMENG_TOKEN / LEMON_AGI_TOKEN（pt_ 令牌），请在环境变量中设置");
  return t;
}
function intEnv(name, def) {
  const v = parseInt(process.env[name] || "", 10);
  return Number.isFinite(v) && v > 0 ? v : def;
}
function shanghaiToday() {
  const f = new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit" });
  const p = {};
  f.formatToParts(new Date()).forEach(x => { if (x.type !== "literal") p[x.type] = x.value; });
  return { y: +p.year, m: +p.month, d: +p.day };
}
function dateWindow() {
  const { y, m, d } = shanghaiToday();
  const pad = n => String(n).padStart(2, "0");
  const days = intEnv("SYNC_DAYS", 0);
  if (days > 0) {
    const end = new Date(Date.UTC(y, m - 1, d));
    const start = new Date(end.getTime() - (days - 1) * 86400000);
    return {
      bizday_start: `${start.getUTCFullYear()}-${pad(start.getUTCMonth() + 1)}-${pad(start.getUTCDate())}`,
      bizday_end: `${end.getUTCFullYear()}-${pad(end.getUTCMonth() + 1)}-${pad(end.getUTCDate())}`
    };
  }
  return { bizday_start: `${y}-${pad(m)}-01`, bizday_end: `${y}-${pad(m)}-${pad(d)}` };
}
async function callAgitype(ability, body, timeoutMs) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const path = ability.startsWith("/") ? ability : "/" + ability;
  try {
    const r = await fetch(`${AGI_BASE}${path}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${bearer()}`,
        "User-Agent": "yjc-dashboard-sync"
      },
      body: JSON.stringify(body),
      signal: ctrl.signal
    });
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text); } catch (_) {}
    return { ok: r.ok, status: r.status, json, text };
  } finally { clearTimeout(timer); }
}
async function withRetry(label, fn, retries) {
  let lastErr;
  for (let i = 0; i <= retries; i++) {
    try {
      const r = await fn();
      if (r && r.ok === false && r.status && r.status >= 500) throw new Error(`HTTP ${r.status}`);
      return r;
    } catch (e) {
      lastErr = e;
      if (i < retries) {
        const wait = Math.min(8000, 1000 * Math.pow(2, i)) + Math.floor(Math.random() * 300);
        console.warn(`[lemeng-sync] ${label} 第 ${i + 1} 次失败：${e.message}，${wait}ms 后重试`);
        await sleep(wait);
      }
    }
  }
  throw new Error(`${label} 重试 ${retries} 次仍失败：${lastErr && lastErr.message}`);
}
async function listBranches() {
  const hardcoded = (process.env.SYNC_BRANCH_LIST || "").split(/[,\s]+/).map(Number).filter(n => n > 0);
  if (hardcoded.length) return hardcoded;
  try {
    const nums = [];
    for (let page = 1; page <= 20; page++) {
      const r = await withRetry("拉门店清单",
        () => callAgitype(BRANCH_ABILITY, { page_number: page, page_size: BRANCH_PAGE_SIZE }, 30000), 2);
      if (!r.json) throw new Error(`门店档案返回非 JSON（HTTP ${r.status}）`);
      if (r.json.code && r.json.code !== 0) throw new Error(`门店档案业务错误 code=${r.json.code}：${r.json.msg || ""}`);
      /* 实测该能力把数组直接放在 result 上（不是 result.rows），三种形态都兼容 */
      const res = r.json.result;
      const rows = Array.isArray(res) ? res : ((res && (res.rows || res.list)) || r.json.rows || []);
      for (const x of rows) {
        const n = Number(x.branch_num || x.branchNum || x.num || x.id);
        if (n > 0) nums.push(n);
      }
      if (rows.length < BRANCH_PAGE_SIZE) break;
    }
    if (nums.length) {
      const uniq = Array.from(new Set(nums));
      console.log(`[lemeng-sync] 门店档案接口返回 ${uniq.length} 家`);
      return uniq;
    }
  } catch (e) {
    console.warn(`[lemeng-sync] 门店档案接口不可用（${e.message}），改用兜底白名单`);
  }
  console.warn("[lemeng-sync] 使用兜底门店白名单");
  return [35,42,49,63,70,77,82,94,97,98,107,109,124,122,118,117,115,128,127,135,137,142,143,156,157,158,160,166,170,171,177,178,180,181,183,187,188,192,197,203,213,207,218,221,236,242,245,246,259,272,274,276,275,278,285,301,303,304,311,314,316,317,320,326,335,340,341,346,347,348,363,376,666,378,382,387,386,391,398,401,409,420,423,425,441];
}
function excludeSet() {
  return new Set((process.env.SYNC_EXCLUDE_BRANCH || "666").split(/[,\s]+/).map(Number).filter(n => n > 0));
}
function chunk(arr, size) {
  const out = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}
async function fetchAbcBatch(branchNums, win, cfg) {
  const body = {
    bizday_start: win.bizday_start,
    bizday_end: win.bizday_end,
    summary_types: ["item"],
    count_types: cfg.countTypes || ["sale"],
    branch_nums: branchNums,
    group_by_branch: true,
    group_by_category: false,
    category_depth: -1,
    unit_type: cfg.unitType || "基本单位",
    sum_rate_a: cfg.sumRateA != null ? cfg.sumRateA : 70,
    sum_rate_b: cfg.sumRateB != null ? cfg.sumRateB : 90,
    item_state_type: false,
    query_components: false
  };
  const r = await withRetry(`ABC批次(${branchNums.length}店)`, () => callAgitype(ABC_PATH, body, cfg.timeoutMs), cfg.retry);
  if (!r.json) throw new Error(`ABC批次返回非 JSON（HTTP ${r.status}）：${(r.text || "").slice(0, 200)}`);
  if (r.json.code && r.json.code !== 0) throw new Error(`ABC批次业务错误 code=${r.json.code}：${r.json.msg || ""}`);
  return (r.json.result && r.json.result.rows) || [];
}
function mergeRows(allRows) {
  const rows = [];
  const byBranch = new Map();
  for (const batch of allRows) {
    for (const row of batch) {
      rows.push(row);
      const key = row.branch_num != null ? String(row.branch_num) : (row.branch_name || "未知");
      if (!byBranch.has(key)) byBranch.set(key, { branch_num: row.branch_num, branch_name: row.branch_name || "", count: 0 });
      byBranch.get(key).count++;
    }
  }
  return { rows, branchSummary: Array.from(byBranch.values()) };
}

/* 写入看板：通道 A 入库接口（规范化→校验→幂等→切版本），不再走 /api/upload 的管理员旁路 */
async function writeToDashboard(baseUrl, warehouse, module, rows, meta) {
  const token = (process.env.INGEST_TOKEN || "").trim();
  if (!token) throw new Error("未配置 INGEST_TOKEN，无法写入通道 A 入库接口");
  const payload = {
    warehouse, module,
    dataDate: meta.window.bizday_end,
    filename: meta.filename,
    source: "lemeng-agi",
    sheets: { "ABC分析": rows }
  };
  const r = await fetch(`${baseUrl}/api/ingest/dataset`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Ingest-Token": token },
    body: JSON.stringify(payload)
  });
  const text = await r.text();
  let j = null;
  try { j = JSON.parse(text); } catch (_) {}
  if (!r.ok || (j && j.ok === false)) throw new Error(`写入看板失败 HTTP ${r.status}：${text.slice(0, 300)}`);
  return j;
}

export async function onRequestPost(context) {
  const { request } = context;
  const url = new URL(request.url);
  /* 路由容灾：functions 路由配置异常时，平台可能把全部 /api/* 都落到本文件，
     实测表现为 /api/session、/api/login、/api/health 全都返回 {"ok":false,"error":"forbidden"}，
     整站无法登录。非本路由的请求转交主入口处理，避免单个调度配置把整站接口打挂。 */
  if (!/^\/api\/lemeng-sync\/?$/.test(url.pathname)) {
    try {
      const main = await import("./[[default]].js");
      return await main.default(context);
    } catch (e) {
      return new Response(JSON.stringify({
        ok: false, error: "route_fallback_failed", path: url.pathname, detail: String(e && e.message)
      }), { status: 500, headers: { "Content-Type": "application/json" } });
    }
  }
  const cronSecret = process.env.CRON_SECRET || "";
  const got = request.headers.get("x-cron-secret") || url.searchParams.get("cron_secret") || "";
  const ua = request.headers.get("user-agent") || "";
  const isCronTrigger = request.headers.get("x-edgeone-cron") === "1" || /EdgeOne|TC_Cron|TencentPages/i.test(ua);
  const authed = (cronSecret && got === cronSecret) || (isCronTrigger && process.env.ALLOW_CRON_NO_SECRET === "1");
  if (!authed) {
    return new Response(JSON.stringify({ ok: false, error: "forbidden" }), { status: 403, headers: { "Content-Type": "application/json" } });
  }
  const cfg = {
    batchSize: intEnv("SYNC_BATCH_SIZE", 12),
    gapMs: intEnv("SYNC_BATCH_GAP_MS", 1200),
    timeoutMs: intEnv("SYNC_TIMEOUT_MS", 60000),
    retry: intEnv("SYNC_RETRY", 3),
    countTypes: (process.env.SYNC_COUNT_TYPES || "sale").split(",").map(s => s.trim()).filter(Boolean),
    unitType: process.env.SYNC_UNIT_TYPE || "基本单位",
    sumRateA: intEnv("SYNC_SUM_RATE_A", 70),
    sumRateB: intEnv("SYNC_SUM_RATE_B", 90),
    dryRun: url.searchParams.get("dry_run") === "1" || process.env.SYNC_DRY_RUN === "1"
  };
  const warehouse = process.env.SYNC_WAREHOUSE || "tongren";
  const module = process.env.SYNC_MODULE || "abc-analysis";
  const win = dateWindow();
  const started = Date.now();
  const log = [];
  try {
    let branches = await listBranches();
    const ex = excludeSet();
    const before = branches.length;
    branches = branches.filter(n => !ex.has(n));
    log.push(`门店清单 ${before} → 去排除后 ${branches.length} 家（排除 ${Array.from(ex).join(",") || "无"}）`);

    const batches = chunk(branches, cfg.batchSize);
    const allRows = [];
    const batchReport = [];
    for (let i = 0; i < batches.length; i++) {
      const rows = await fetchAbcBatch(batches[i], win, cfg);
      allRows.push(rows);
      batchReport.push({ batch: i + 1, stores: batches[i].length, rows: rows.length });
      log.push(`批次 ${i + 1}/${batches.length}：${batches[i].length} 店 → ${rows.length} 行`);
      if (i < batches.length - 1 && cfg.gapMs) await sleep(cfg.gapMs);
    }
    const { rows, branchSummary } = mergeRows(allRows);
    log.push(`合并完成：共 ${rows.length} 行，覆盖 ${branchSummary.length} 家门店`);

    if (cfg.dryRun) {
      return new Response(JSON.stringify({
        ok: true, dryRun: true, window: win, warehouse, module,
        branchCount: branches.length, totalRows: rows.length,
        batchReport, sample: rows.slice(0, 3), log, elapsedMs: Date.now() - started
      }, null, 2), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    const baseUrl = `${url.protocol}//${url.host}`;
    const write = await writeToDashboard(baseUrl, warehouse, module, rows, {
      window: win, branchCount: branchSummary.length,
      filename: `乐檬ABC_${win.bizday_start}_${win.bizday_end}.json`
    });
    return new Response(JSON.stringify({
      ok: true, warehouse, module, window: win,
      branchCount: branches.length, totalRows: rows.length,
      batchReport, write, log, elapsedMs: Date.now() - started
    }, null, 2), { status: 200, headers: { "Content-Type": "application/json" } });
  } catch (e) {
    return new Response(JSON.stringify({
      ok: false, error: e.message, window: win, log, elapsedMs: Date.now() - started
    }, null, 2), { status: 500, headers: { "Content-Type": "application/json" } });
  }
}

export async function onRequestGet(context) {
  return onRequestPost(context);
}
