/* 乐檬 AGI 自动取数（通道 A）—— 服务端直连 AGI REST 网关，把看板模块需要的报表数据转成统一快照格式。
 * 令牌只从环境变量 LEMON_AGI_TOKEN（兼容 LEMENG_TOKEN）读取，绝不下发浏览器。
 * 仅支持铜仁账套（当前令牌授权范围），重庆账套调用会明确报错而不是写入错误数据。
 */

import { AGI_GATEWAY } from "./_ingest.registry.js";

export class SyncError extends Error {
  constructor(message, status = 502) {
    super(message);
    this.name = "SyncError";
    this.status = status;
  }
}

const PAGE_SIZE = 100;
const ABC_BATCH_SIZE = 100; /* 接口 branch_nums 上限 100：84 家门店一次取完（分多批会更慢） */
let branchCache = null; // { at, centers, stores }

function agiToken() {
  const t = String(process.env.LEMON_AGI_TOKEN || process.env.LEMENG_TOKEN || "").trim();
  if (!t) throw new SyncError("服务端未配置 LEMON_AGI_TOKEN，无法调用乐檬 AGI", 503);
  return t;
}

function agiBase() {
  return String(process.env.LEMENG_AGI_BASE || AGI_GATEWAY).replace(/\/+$/, "");
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

function shanghaiToday(nowMs = Date.now()) {
  return new Date(nowMs + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

/* 取数窗口：默认本月 1 日 ~ 指定日期（或今天），最多 31 天 */
export function monthWindow(dateStr) {
  const end = /^\d{4}-\d{2}-\d{2}$/.test(String(dateStr || "")) ? dateStr : shanghaiToday();
  const start = end.slice(0, 8) + "01";
  const days = Math.round((Date.parse(end) - Date.parse(start)) / 86400000);
  if (!(days >= 0 && days <= 30)) throw new SyncError(`日期窗口超过 31 天：${start} ~ ${end}`, 400);
  return { start, end };
}

async function agiPost(abilityCode, body, { timeoutMs = 60000, retries = 2 } = {}) {
  const token = agiToken();
  let lastErr = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(`${agiBase()}/${abilityCode}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": `Bearer ${token}`,
          "User-Agent": "yjc-dashboard-sync"
        },
        body: JSON.stringify(body),
        signal: ctrl.signal
      });
      const text = await res.text();
      let data = null;
      try { data = JSON.parse(text); } catch (_) {}
      if (res.status === 401 || res.status === 403) {
        throw new SyncError(`乐檬 AGI 令牌无效或权限不足（HTTP ${res.status}）`, 502);
      }
      if (!res.ok) throw new SyncError(`乐檬 AGI 请求失败 HTTP ${res.status}：${(text || "").slice(0, 200)}`);
      if (!data || typeof data !== "object") throw new SyncError("乐檬 AGI 返回不是合法 JSON");
      if (data.code !== undefined && Number(data.code) !== 0) {
        throw new SyncError(`乐檬 AGI ${abilityCode} 业务错误 code=${data.code}：${data.msg || ""}`);
      }
      return data;
    } catch (e) {
      lastErr = e instanceof SyncError ? e : new SyncError(
        e && e.name === "AbortError" ? `乐檬 AGI 响应超时（${timeoutMs / 1000} 秒）` : `无法连接乐檬 AGI：${(e && e.message) || e}`
      );
      if (attempt < retries) await sleep(600 * Math.pow(2, attempt));
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastErr;
}

function rowsOf(data, code) {
  const res = data && data.result;
  if (Array.isArray(res)) return res;
  if (res && Array.isArray(res.rows)) return res.rows;
  if (Array.isArray(data && data.rows)) return data.rows;
  throw new SyncError(`乐檬 AGI ${code} 返回结构无法识别（缺少 result.rows/数组）`);
}

/* 扫描一个 JSON 对象字面量的结束位置（支持字符串与转义）；不完整返回 -1 */
function scanObjectEnd(s, start) {
  let depth = 0, inStr = false, esc = false;
  for (let i = start; i < s.length; i++) {
    const c = s[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === "\\") esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') { inStr = true; continue; }
    if (c === "{") depth++;
    else if (c === "}") { depth--; if (depth === 0) return i + 1; }
  }
  return -1;
}

/* 流式读取接口结果行：ABC 分析全量约 13.6 万行 / 120MB+，整包 JSON.parse 会占用数百 MB 内存；
   这里边下载边逐行解析 rows 数组里的对象并回调 onRow，仅保留需要的字段。
   结构：{"code":0,"msg":"...","result":{"rows":[...]}} 或 {"code":0,"result":[...]}；业务错误仍按 code != 0 抛出。 */
async function agiStreamRows(abilityCode, body, onRow, { timeoutMs = 110000 } = {}) {
  const token = agiToken();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  let res;
  try {
    res = await fetch(`${agiBase()}/${abilityCode}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${token}`,
        "User-Agent": "yjc-dashboard-sync"
      },
      body: JSON.stringify(body),
      signal: ctrl.signal
    });
  } catch (e) {
    clearTimeout(timer);
    throw new SyncError(e && e.name === "AbortError"
      ? `乐檬 AGI 响应超时（${timeoutMs / 1000} 秒）`
      : `无法连接乐檬 AGI：${(e && e.message) || e}`);
  }
  try {
    if (res.status === 401 || res.status === 403)
      throw new SyncError(`乐檬 AGI 令牌无效或权限不足（HTTP ${res.status}）`, 502);
    if (!res.ok) {
      const t = await res.text().catch(() => "");
      throw new SyncError(`乐檬 AGI 请求失败 HTTP ${res.status}：${(t || "").slice(0, 200)}`);
    }
    if (!res.body || typeof res.body.getReader !== "function") {
      /* 运行时无流式响应体时退化为整包解析 */
      const data = JSON.parse(await res.text());
      if (data && data.code !== undefined && Number(data.code) !== 0)
        throw new SyncError(`乐檬 AGI ${abilityCode} 业务错误 code=${data.code}：${data.msg || ""}`);
      const rows = rowsOf(data, abilityCode);
      for (const r of rows) onRow(r);
      return { rows: rows.length };
    }
    const reader = res.body.getReader();
    const dec = new TextDecoder("utf-8");
    let buf = "";
    let head = "";
    let phase = 0;        // 0=找 rows 数组起点 1=逐个读对象 2=数组结束
    let count = 0;
    const consume = () => {
      if (buf.length < 65536) head = (head + buf).slice(0, 4096);
      if (phase === 0) {
        const m = /"rows"\s*:\s*\[/.exec(buf) || /"result"\s*:\s*\[/.exec(buf);
        if (!m) return;
        buf = buf.slice(m.index + m[0].length);
        phase = 1;
      }
      let i = 0;
      while (phase === 1) {
        while (i < buf.length && (buf[i] === " " || buf[i] === "\n" || buf[i] === "\r" || buf[i] === "\t" || buf[i] === ",")) i++;
        if (i >= buf.length) break;
        if (buf[i] === "]") { phase = 2; i++; break; }
        if (buf[i] !== "{") {
          const j = buf.indexOf(",", i);
          if (j < 0) break;
          i = j + 1;
          continue;
        }
        const end = scanObjectEnd(buf, i);
        if (end < 0) break;
        const slice = buf.slice(i, end);
        i = end;
        let obj = null;
        try { obj = JSON.parse(slice); } catch (_) { obj = null; }
        if (obj && typeof obj === "object") { onRow(obj); count++; }
      }
      buf = buf.slice(i);
    };
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      consume();
      /* 只保留解析窗口所需的文本，避免 buf 无限增长 */
      if (buf.length > 8 * 1024 * 1024) buf = buf.slice(-1024 * 1024);
    }
    buf += dec.decode();
    consume();
    const codeMatch = /"code"\s*:\s*(-?\d+)/.exec(head);
    const code = codeMatch ? Number(codeMatch[1]) : 0;
    if (code !== 0) {
      const msgMatch = /"msg"\s*:\s*"([^"]*)"/.exec(head);
      throw new SyncError(`乐檬 AGI ${abilityCode} 业务错误 code=${code}：${msgMatch ? msgMatch[1] : ""}`);
    }
    if (phase !== 2)
      throw new SyncError(`乐檬 AGI ${abilityCode} 返回数据不完整（已解析 ${count} 行），请稍后重试`);
    try { await reader.cancel(); } catch (_) {}
    return { rows: count };
  } catch (e) {
    if (e instanceof SyncError) throw e;
    throw new SyncError(e && e.name === "AbortError"
      ? `乐檬 AGI 响应超时（${timeoutMs / 1000} 秒）`
      : `读取乐檬 AGI 响应失败：${(e && e.message) || e}`);
  } finally {
    clearTimeout(timer);
  }
}

function chunk(list, size) {
  const out = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

async function branchContext() {
  const now = Date.now();
  if (branchCache && now - branchCache.at < 5 * 60 * 1000) return branchCache;
  const all = [];
  for (let page = 1; page <= 5; page++) {
    const data = await agiPost("nhsoft.ama.ai.branch.find", { page_number: page, page_size: PAGE_SIZE }, { timeoutMs: 30000 });
    const rows = rowsOf(data, "nhsoft.ama.ai.branch.find");
    all.push(...rows);
    if (rows.length < PAGE_SIZE) break;
  }
  const enabled = all.filter(b => b && b.enable !== false && Number(b.branch_num) > 0);
  const centers = enabled.filter(b => /配送中心|配送仓/.test(String(b.branch_name || "")) || Number(b.branch_num) === 666);
  const centerNums = centers.length ? centers.map(b => Number(b.branch_num)) : [666];
  const stores = enabled.filter(b => !centerNums.includes(Number(b.branch_num)));
  if (!stores.length) throw new SyncError("乐檬门店档案为空，无法自动同步");
  branchCache = {
    at: now,
    centers: centers.length ? centers : [{ branch_num: 666, branch_name: "配送中心" }],
    centerNums,
    stores: stores.map(b => ({ num: Number(b.branch_num), name: String(b.branch_name || "") }))
  };
  return branchCache;
}

const num = v => { const n = Number(v); return Number.isFinite(n) ? n : 0; };

async function fetchAbc(ctx, win) {
  const header = ["门店编号", "门店名称", "商品代码", "商品名称", "销售数量", "销售金额", "商品部门"];
  const data = [];
  /* 接口对 1~2 家门店的批次会返回空行，尾批不足 3 家时并入上一批 */
  const batches = chunk(ctx.stores.map(s => s.num), ABC_BATCH_SIZE);
  if (batches.length > 1 && batches[batches.length - 1].length < 3) {
    const tail = batches.pop();
    batches[batches.length - 1] = batches[batches.length - 1].concat(tail);
  }
  for (let i = 0; i < batches.length; i++) {
    /* 全量 13.6 万行、原始响应 120MB+：流式逐行解析，避免整包 JSON.parse 撑爆云函数内存 */
    await agiStreamRows("nhsoft.report.ai.abcanalysis.find", {
      bizday_start: win.start, bizday_end: win.end,
      summary_types: ["item"], count_types: ["sale"],
      branch_nums: batches[i], group_by_branch: true, group_by_category: false,
      category_depth: -1, unit_type: "基本单位", sum_rate_a: 70, sum_rate_b: 90,
      item_state_type: false, query_components: false
    }, (r) => {
      if (!r || !r.item_code) return;
      data.push([
        r.branch_num, r.branch_name || "", r.item_code, r.item_name || "",
        num(r.sale_num), num(r.sale_money), r.item_department || "未分类"
      ]);
    }, { timeoutMs: 110000 });
    if (i < batches.length - 1) await sleep(250);
  }
  return { header, data, filename: `乐檬ABC_${win.end}.json` };
}

async function fetchDept(ctx, win) {
  const header = ["部门", "配送门店编号", "配送门店名称", "配送金额合计"];
  const raw = await agiPost("nhsoft.report.ai.categorydistribution.find", {
    date_start: win.start, date_end: win.end,
    summary_types: ["department"], branch_nums: ctx.centerNums.slice(0, 1)
  }, { timeoutMs: 45000 });
  const data = [];
  for (const r of rowsOf(raw, "nhsoft.report.ai.categorydistribution.find")) {
    const dept = String((r && r.department) || "").trim();
    if (!dept) continue;
    /* 配送中心（666）的 transfer_money 是出库负数；源表《部门汇总》以配送额为正，
       自采/物料等回流为负，因此这里取相反数即可还原源表口径。 */
    const amount = Math.round((-num(r.transfer_money)) * 100) / 100;
    data.push([dept, ctx.centerNums[0], (ctx.centers[0] && ctx.centers[0].branch_name) || "", amount]);
  }
  return { header, data, filename: `乐檬部门汇总_${win.end}.json` };
}

async function fetchStoreBusinessDaily(ctx, win) {
  const header = ["营业日", "调往门店编号", "调往门店名称", "配送金额合计"];
  const raw = await agiPost("nhsoft.report.ai.itemtransfer.find", {
    audit_date_start: win.start, audit_date_end: win.end,
    summary_types: ["branch", "audit_date"],
    center_branch_nums: ctx.centerNums,
    branch_nums: ctx.stores.map(s => s.num)
  }, { timeoutMs: 60000 });
  const data = [];
  for (const r of rowsOf(raw, "nhsoft.report.ai.itemtransfer.find")) {
    if (!r || !r.audit_date || !r.branch_name) continue;
    data.push([String(r.audit_date).slice(0, 10), r.branch_num, r.branch_name, num(r.transfer_money)]);
  }
  return { header, data, filename: `乐檬门店营业日_${win.end}.json` };
}

async function fetchStoreGoods(ctx, win) {
  const header = ["调往门店编号", "调往门店名称", "商品代码", "商品名称", "配送数量", "配送金额"];
  const data = [];
  await agiStreamRows("nhsoft.report.ai.itemtransfer.find", {
    audit_date_start: win.start, audit_date_end: win.end,
    summary_types: ["branch", "item"],
    center_branch_nums: ctx.centerNums,
    branch_nums: ctx.stores.map(s => s.num)
  }, (r) => {
    if (!r || !r.branch_name || !r.item_code) return;
    data.push([r.branch_num, r.branch_name, r.item_code, r.item_name || "", num(r.transfer_num), num(r.transfer_money)]);
  }, { timeoutMs: 90000 });
  return { header, data, filename: `乐檬门店商品汇总_${win.end}.json` };
}

const FETCHERS = {
  "abc-analysis": fetchAbc,
  "dept-summary": fetchDept,
  "store-business-daily": fetchStoreBusinessDaily,
  "store-goods": fetchStoreGoods
};

export function supportsModule(key) {
  return Object.prototype.hasOwnProperty.call(FETCHERS, key);
}

/* 拉取单个模块并转成通道 A 可入库的形态（header + data 二维数组） */
export async function fetchModuleDataset(moduleKey, { warehouse = "tongren", date = "" } = {}) {
  const fetcher = FETCHERS[moduleKey];
  if (!fetcher) throw new SyncError(`模块 ${moduleKey} 暂未接入 AGI 自动取数（仍可人工上传）`, 400);
  if (String(warehouse) !== "tongren") {
    throw new SyncError("当前 LEMON_AGI_TOKEN 授权的是铜仁账套，重庆账套暂不支持自动同步，请人工上传", 400);
  }
  const win = monthWindow(date);
  const ctx = await branchContext();
  const ds = await fetcher(ctx, win);
  if (!ds.data.length) throw new SyncError(`接口 ${moduleKey} 返回 0 行数据，已放弃入库`);
  return {
    module: moduleKey,
    dataDate: win.end,
    filename: ds.filename,
    sheetName: null,
    header: ds.header,
    rows: ds.data,
    window: win,
    /* 快照前置行（表头固定在第 2 行，与人工上传的源表结构一致），由 _ingest.js 按 headerRow 写入 */
    preamble: [
      ["来源：乐檬 AGI 自动同步（接口直取，未经人工修改）"],
      [`统计窗口：${win.start} ~ ${win.end} · 最近更新：${shanghaiToday()}`]
    ]
  };
}
