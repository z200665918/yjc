/* 乐檬 AGI 自动取数（通道 A）—— 服务端直连 AGI REST 网关，把看板模块需要的报表数据转成统一快照格式。
 * 令牌只从环境变量 LEMON_AGI_TOKEN（兼容 LEMENG_TOKEN）读取，绝不下发浏览器。
 * 仅支持铜仁账套（当前令牌授权范围），重庆账套调用会明确报错而不是写入错误数据。
 *
 * 映射清单：docs/lemeng-agi-report-mapping.json（逐表 ability_code / JSON 路径 / 请求参数 / 字段对应）。
 * 所有取数器统一返回 { header, data, filename }，由 fetchModuleDataset 包装成通道 A 入库载荷。
 */

import { AGI_GATEWAY, getIngestConfig } from "./_ingest.registry.js";

export class SyncError extends Error {
  constructor(message, status = 502) {
    super(message);
    this.name = "SyncError";
    this.status = status;
  }
}

const PAGE_SIZE = 100;
const ABC_BATCH_SIZE = 20; /* 接口对 1~2 家门店的批次会返回空行；按 20 店分批便于 options.batchIndex 分段取数 */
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
const num = v => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
const str = v => (v === null || v === undefined ? "" : String(v).trim());

function shanghaiToday(nowMs = Date.now()) {
  return new Date(nowMs + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

function addDays(dateStr, days) {
  const t = Date.UTC(Number(dateStr.slice(0, 4)), Number(dateStr.slice(5, 7)) - 1, Number(dateStr.slice(8, 10)));
  return new Date(t + days * 86400000).toISOString().slice(0, 10);
}

/* 取数窗口：默认本月 1 日 ~ 指定日期（或今天），最多 31 天。
   options 支持 days（最近 N 天）或 start/end 显式日期，便于按自定义规则分批取数。 */
export function monthWindow(dateStr, options = {}) {
  const opts = options || {};
  const isDay = s => /^\d{4}-\d{2}-\d{2}$/.test(String(s || ""));
  const isMonth = s => /^\d{4}-\d{2}$/.test(String(s || ""));
  let start, end;
  if (isMonth(dateStr)) {
    const [y, m] = String(dateStr).split("-").map(Number);
    start = `${dateStr}-01`;
    end = new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
  } else {
    end = isDay(dateStr) ? String(dateStr) : shanghaiToday();
    start = end.slice(0, 8) + "01";
  }
  if (opts.start && opts.end && isDay(opts.start) && isDay(opts.end)) {
    start = opts.start;
    end = opts.end;
  } else if (Number(opts.days) >= 1 && Number(opts.days) <= 31 && isDay(end)) {
    start = addDays(end, -(Math.floor(Number(opts.days)) - 1));
  }
  const days = Math.round((Date.parse(end) - Date.parse(start)) / 86400000);
  if (!(days >= 0 && days <= 30)) throw new SyncError(`日期窗口超过 31 天：${start} ~ ${end}`, 400);
  return { start, end };
}

export async function agiPost(abilityCode, body, { timeoutMs = 60000, retries = 2 } = {}) {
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

export function rowsOf(data, code) {
  const res = data && data.result;
  if (Array.isArray(res)) return res;
  if (res && Array.isArray(res.rows)) return res.rows;
  if (res && Array.isArray(res.content)) return res.content;
  if (Array.isArray(data && data.rows)) return data.rows;
  throw new SyncError(`乐檬 AGI ${code} 返回结构无法识别（缺少 result.rows/result.content/数组）`);
}

/* 有限并发映射：乐檬网关对 >2 的并发会返回 429，统一限制为 2 */
async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let idx = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (idx < items.length) {
      const i = idx++;
      out[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return out;
}

function range(from, to) {
  const out = [];
  for (let i = from; i <= to; i++) out.push(i);
  return out;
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
async function agiStreamRowsOnce(abilityCode, body, onRow, { timeoutMs = 110000 } = {}) {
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

/* 流式取数的重试封装：网关对 PAT 有并发上限（HTTP 429「PAT并发请求超限」），
   大响应也可能偶发断连；重试前由 onAttemptStart 清空本批已解析行，避免重复入库。 */
async function agiStreamRows(abilityCode, body, onRow, { timeoutMs = 110000, retries = 2, onAttemptStart } = {}) {
  let lastErr = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (onAttemptStart) onAttemptStart();
    try {
      return await agiStreamRowsOnce(abilityCode, body, onRow, { timeoutMs });
    } catch (e) {
      lastErr = e;
      const fatal = e instanceof SyncError && (e.status === 400 || e.status === 401 || e.status === 403 || e.status === 502);
      if (fatal || attempt >= retries) throw e;
      const msg = String((e && e.message) || e);
      const delay = /429|并发/.test(msg) ? 1600 * (attempt + 1) : 800 * (attempt + 1);
      await sleep(delay);
    }
  }
  throw lastErr;
}

function chunk(list, size) {
  const out = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

export async function branchContext() {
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

/* 库存/档案泛用分页抓取：按页并发 2，遇到不足页长或 matched_count 到达即停 */
async function pagedFetch(abilityCode, baseBody, { pageSize = 100, maxPages = 80, timeoutMs = 25000 } = {}) {
  const first = await agiPost(abilityCode, { ...baseBody, page_number: 1, page_size: pageSize }, { timeoutMs, retries: 1 });
  const firstRows = rowsOf(first, abilityCode);
  const matched = Number(first.result && first.result.matched_count) || 0;
  const total = Math.min(maxPages, matched > 0 ? Math.ceil(matched / pageSize) : maxPages);
  const out = firstRows.slice();
  for (let from = 2; from <= total; from += 2) {
    const pages = range(from, Math.min(total, from + 1));
    const res = await mapLimit(pages, 2, pg =>
      agiPost(abilityCode, { ...baseBody, page_number: pg, page_size: pageSize }, { timeoutMs, retries: 1 })
        .then(d => rowsOf(d, abilityCode)));
    let short = false;
    for (const rows of res) {
      out.push(...rows);
      if (rows.length < pageSize) short = true;
    }
    if (short || (matched > 0 && out.length >= matched)) break;
  }
  return out;
}

async function fetchAbc(ctx, win, opts = {}) {
  const header = ["门店编号", "门店名称", "商品代码", "商品名称", "销售数量", "销售金额", "商品部门"];
  const data = [];
  let batches = chunk(ctx.stores.map(s => s.num), Number(opts.batchSize) > 2 ? Math.min(100, Number(opts.batchSize)) : ABC_BATCH_SIZE);
  if (batches.length > 1 && batches[batches.length - 1].length < 3) {
    const tail = batches.pop();
    batches[batches.length - 1] = batches[batches.length - 1].concat(tail);
  }
  if (opts.batchIndex !== undefined && opts.batchIndex !== null && opts.batchIndex !== "") {
    const idx = Number(opts.batchIndex);
    if (!Number.isInteger(idx) || idx < 0 || idx >= batches.length)
      throw new SyncError(`options.batchIndex 超出范围（0~${batches.length - 1}）`, 400);
    batches = [batches[idx]];
  }
  /* 全量 13.6 万行、原始响应约 120MB：按 20 店串行分批 + 流式逐行解析。
     线上 PAT 并发上限最低为 1（并发 2 实测 HTTP 429「PAT并发请求超限」），
     串行 5 批实测约 75s，仍在云函数 120s 上限内；每批带 429/断连退避重试，
     重试时清空本批缓冲，避免半截数据重复写入。 */
  await mapLimit(batches, 1, async (batch) => {
    const batchRows = [];
    await agiStreamRows("nhsoft.report.ai.abcanalysis.find", {
      bizday_start: win.start, bizday_end: win.end,
      summary_types: ["item"], count_types: ["sale"],
      branch_nums: batch, group_by_branch: true, group_by_category: false,
      category_depth: -1, unit_type: "基本单位", sum_rate_a: 70, sum_rate_b: 90,
      item_state_type: false, query_components: false
    }, (r) => {
      if (!r || !r.item_code) return;
      batchRows.push([
        r.branch_num, r.branch_name || "", r.item_code, r.item_name || "",
        num(r.sale_num), num(r.sale_money), r.item_department || "未分类"
      ]);
    }, { timeoutMs: 110000, retries: 2, onAttemptStart: () => { batchRows.length = 0; } });
    for (const row of batchRows) data.push(row);
    await sleep(200);
  });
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
    const dept = str(r && r.department);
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
  }, { timeoutMs: 90000, onAttemptStart: () => { data.length = 0; } });
  return { header, data, filename: `乐檬门店商品汇总_${win.end}.json` };
}

/* 商品汇总（配送毛利按商品）：nhsoft.report.ai.transferprofit.find（query_type=summary, summary_types=['item']）。
   实测与源《商品汇总》完全同源：transfer_profit_rate=毛利率、transfer_profit=毛利、
   transfer_qty=配送数量/基本数量、transfer_money=配送金额、sale_money=零售金额、sale_profit=零售毛利；
   行数 4518 vs 源表 4428（同量级），毛利率 18.56% / 零售毛利率 30.47% 逐项一致。 */
async function fetchGoodsSummary(ctx, win, opts = {}) {
  const code = "nhsoft.report.ai.transferprofit.find";
  const header = ["商品代码", "商品条码", "商品名称", "顶级类别名称", "商品类别", "品牌",
    "基本数量", "配送金额", "配送门店名称", "毛利", "毛利率", "配送成本", "零售金额", "零售毛利"];
  const rows = await pagedFetch(code, {
    query_type: "summary", summary_types: ["item"],
    date_start: win.start, date_end: win.end, date_type: "audit_date",
    /* 源《商品汇总》的「基本数量/配送数量」按基本单位统计；接口默认 unit_type=配送单位（箱/件），
       会导致与源表数量相差数倍（实测 314,839 vs 1,615,418），显式指定基本单位后逐项一致 */
    unit_type: "基本单位",
    branch_nums: opts.branchNums || ctx.stores.map(s => s.num),
    center_branch_nums: ctx.centerNums
  }, { pageSize: 100, maxPages: Math.min(120, Math.max(1, Number(opts.maxPages) || 80)), timeoutMs: 25000 });
  const data = [];
  for (const r of rows) {
    if (!r || !r.item_code) continue;
    data.push([
      r.item_code, "", r.item_name || "", r.department || "", r.category_name || "", r.item_brand || "",
      num(r.transfer_qty), num(r.transfer_money), r.center_branch_name || "", num(r.transfer_profit),
      num(r.transfer_profit_rate), num(r.transfer_cost), num(r.sale_money), num(r.sale_profit)
    ]);
  }
  return { header, data, filename: `乐檬商品汇总_${win.end}.json` };
}

/* 批发订单明细：nhsoft.whs.ai.wholesaleorder.find，date_start/end 为 yyyy-MM-dd HH:mm:ss，
   date_type 传中文「审核时间」，单次日期区间不得超过 7 天；明细在 result[].wholesale_order_details[] */
async function fetchWholesaleOrders(ctx, win, opts = {}) {
  const code = "nhsoft.whs.ai.wholesaleorder.find";
  const header = ["单据号", "商品代码", "商品名称", "规格", "单位", "数量"];
  const limit = Math.min(200, Math.max(20, Number(opts.limit) || 200));
  const segments = [];
  for (let s = win.start; s <= win.end; s = addDays(s, 7)) {
    segments.push({ start: s, end: addDays(s, 6) > win.end ? win.end : addDays(s, 6) });
  }
  const data = [];
  for (const seg of segments) {
    let offset = 0;
    while (offset < (Number(opts.maxOffset) || 20000)) {
      const req = {
        date_start: `${seg.start} 00:00:00`, date_end: `${seg.end} 23:59:59`,
        date_type: opts.dateType || "审核时间", branch_nums: ctx.centerNums,
        paging: true, offset, limit, with_details: true
      };
      /* 源《批发订单明细》仅覆盖部分客户/仓库；可通过 options 精确限定口径后再启用 */
      if (Array.isArray(opts.clientFids) && opts.clientFids.length) req.client_fids = opts.clientFids;
      if (Array.isArray(opts.storehouseNums) && opts.storehouseNums.length) req.storehouse_nums = opts.storehouseNums;
      if (Array.isArray(opts.stateCodes) && opts.stateCodes.length) req.state_codes = opts.stateCodes;
      const raw = await agiPost(code, req, { timeoutMs: 30000, retries: 1 });
      const orders = rowsOf(raw, code);
      for (const o of orders) {
        const details = Array.isArray(o && o.wholesale_order_details) ? o.wholesale_order_details : [];
        for (const d of details) {
          if (!d || !d.order_detail_item_code) continue;
          data.push([d.wholesale_order_fid || o.wholesale_order_fid || "", d.order_detail_item_code,
            d.order_detail_item_name || "", d.order_detail_item_spec || "", d.order_detail_item_unit || "",
            num(d.order_detail_qty)]);
        }
      }
      if (orders.length < limit) break;
      offset += limit;
    }
  }
  return { header, data, filename: `乐檬批发订单明细_${win.end}.json` };
}

/* 全区库存：nhsoft.ama.ai.inventory.find，200 条/页；全量 30+ 万行需分批，默认最多 maxPages 页供按需试取 */
async function fetchRegionStock(ctx, win, opts = {}) {
  const code = "nhsoft.ama.ai.inventory.find";
  const header = ["门店编号", "门店名称", "商品代码", "商品名称", "商品类别", "库存数量", "含税库存金额"];
  const maxPages = Math.min(200, Math.max(1, Number(opts.maxPages) || 100));
  const base = { exclude_zero_inventory: true };
  if (Array.isArray(opts.branchNums) && opts.branchNums.length) base.branch_nums = opts.branchNums;
  const rows = await pagedFetch(code, base, { pageSize: 200, maxPages, timeoutMs: 25000 });
  const data = [];
  for (const r of rows) {
    if (!r || !r.item_code) continue;
    data.push([r.branch_num, r.branch_name || "", r.item_code, r.item_name || "", "",
      num(r.inventory_amount), num(r.inventory_money)]);
  }
  return { header, data, filename: `乐檬全区库存_${win.end}.json` };
}

/* 贵阳可用库存：storehouse.find 定位「贵阳楚聚直送仓」→ base.ai.item.find 取商品内部编号
   → inventory.valid.find 按 200 个 item_nums 分批取可用库存。 */
async function fetchGuiyangStock(ctx, win, opts = {}) {
  const houses = rowsOf(await agiPost("nhsoft.ama.ai.storehouse.find", { page_number: 1, page_size: 200 }, { timeoutMs: 20000 }),
    "nhsoft.ama.ai.storehouse.find");
  const house = houses.find(h => /贵阳/.test(str(h.storehouse_name) + str(h.branch_name)))
    || (Number(opts.storehouseNum) ? houses.find(h => Number(h.storehouse_num) === Number(opts.storehouseNum)) : null);
  if (!house) throw new SyncError("未找到贵阳仓（storehouse.find），无法取贵阳可用库存");
  const itemPages = Math.min(80, Math.max(1, Number(opts.maxItemPages) || 50));
  const catalog = await pagedFetch("nhsoft.base.ai.item.find", {}, { pageSize: 200, maxPages: itemPages, timeoutMs: 25000 });
  const meta = new Map();
  for (const it of catalog) {
    if (!it || !it.item_num) continue;
    meta.set(Number(it.item_num), {
      code: str(it.item_code), name: str(it.item_name), barcode: str(it.bar_code),
      dept: str(it.item_department && it.item_department.item_department_name)
    });
  }
  const itemNums = [...meta.keys()];
  const header = ["商品代码", "商品名称", "商品条码", "可用库存", "库存数量", "锁定库存", "商品部门"];
  const data = [];
  for (const batch of chunk(itemNums, 200)) {
    const valid = rowsOf(await agiPost("nhsoft.ama.ai.inventory.valid.find", {
      branch_num: Number(house.branch_num), storehouse_num: Number(house.storehouse_num), item_nums: batch
    }, { timeoutMs: 25000, retries: 1 }), "nhsoft.ama.ai.inventory.valid.find");
    for (const r of valid) {
      const m = meta.get(Number(r.item_num));
      if (!m || !m.code) continue;
      data.push([m.code, m.name, m.barcode, num(r.inventory_valid_amount), num(r.inventory_amount),
        num(r.inventory_lock_amount), m.dept]);
    }
  }
  return { header, data, filename: `乐檬贵阳可用库存_${win.end}.json` };
}

/* 贵阳日期审核淘汰（替代口径）：断货分析 show_type:'only' + find_weed_out:true
   category_codes 由进销存汇总首页取得；按授权门店逐个查询并去重商品代码。 */
async function fetchGuiyangAudit(ctx, win, opts = {}) {
  const code = "nhsoft.report.ai.inventorylost.find";
  const catRaw = await agiPost("nhsoft.report.ai.inventorychange.find", {
    summary_type: "item", date_start: win.start, date_end: win.end,
    date_type: "audit_date", branch_nums: ctx.centerNums, page_number: 1, page_size: 100
  }, { timeoutMs: 25000 });
  const categories = [...new Set(rowsOf(catRaw, "nhsoft.report.ai.inventorychange.find")
    .map(r => r && r.item_category_code).filter(Boolean))].slice(0, 200);
  if (!categories.length) throw new SyncError("无法获取商品类别代码，断货分析淘汰筛选无法执行");
  const branchNums = Array.isArray(opts.branchNums) && opts.branchNums.length
    ? opts.branchNums : ctx.stores.map(s => s.num);
  const header = ["商品代码", "商品名称", "商品条码", "门店名称", "断货天数"];
  const seen = new Set(), data = [];
  for (let i = 0; i < branchNums.length; i += 2) {
    const part = branchNums.slice(i, i + 2);
    const results = await mapLimit(part, 2, async branchNum => {
      const out = [];
      for (let pg = 1; pg <= (Number(opts.maxPages) || 10); pg++) {
        const raw = await agiPost(code, {
          branch_num: branchNum, date_start: win.start, date_end: win.end,
          category_codes: categories, stock_num: 0, unit_type: "basic",
          show_type: "only", find_weed_out: true, page_number: pg, page_size: 100
        }, { timeoutMs: 25000, retries: 1 });
        const rows = rowsOf(raw, code);
        for (const r of rows) out.push({ branch_num: branchNum, ...r });
        if (rows.length < 100) break;
      }
      return out;
    });
    for (const rows of results) for (const r of rows) {
      const c = str(r.item_code);
      if (!c || seen.has(c)) continue;
      seen.add(c);
      data.push([c, r.item_name || "", r.item_bar_code || "", r.branch_name || "", num(r.lost_day)]);
    }
  }
  return { header, data, filename: `乐檬日期审核淘汰_${win.end}.json` };
}

/* 门店销售计划（月频）：nhsoft.report.ai.branchtransfergoal.find，date_type:'month' */
async function fetchStoreSalesPlan(ctx, win, opts = {}) {
  const code = "nhsoft.report.ai.branchtransfergoal.find";
  const monthStart = win.start.slice(0, 8) + "01";
  const [y, m] = monthStart.split("-").map(Number);
  const monthEnd = new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
  const rows = rowsOf(await agiPost(code, {
    date_type: "month", date_start: monthStart, date_end: monthEnd,
    branch_nums: ctx.stores.map(s => s.num)
  }, { timeoutMs: 30000 }), code);
  const header = ["门店编号", "门店名称", "片区", "计划额(元)", "配送额目标", "销售额目标"];
  const data = [];
  for (const r of rows) {
    if (!r || !r.branch_name) continue;
    data.push([r.branch_num, r.branch_name, r.branch_region_name || "",
      num(r.branch_transfer_sale_value) || num(r.branch_transfer_value),
      num(r.branch_transfer_value), num(r.branch_transfer_sale_value)]);
  }
  return { header, data, filename: `乐檬门店销售计划_${monthStart.slice(0, 7)}.json` };
}

/* 督导片区：nhsoft.user.ai.branch.group.find（当前令牌 403，开通权限后按门店分组生成片区列） */
async function fetchSupervisorAreas(ctx, win, opts = {}) {
  const code = "nhsoft.user.ai.branch.group.find";
  const groups = await pagedFetch(code, {}, { pageSize: 100, maxPages: 10, timeoutMs: 20000 });
  const header = ["门店编号", "门店名称", "片区", "督导"];
  const byNum = new Map(ctx.stores.map(s => [s.num, s.name]));
  const data = [];
  for (const g of groups) {
    const label = str(g.group_name || g.name);
    for (const num0 of (Array.isArray(g.branch_nums) ? g.branch_nums : [])) {
      const name = byNum.get(Number(num0));
      if (name && label) data.push([num0, name, label, ""]);
    }
  }
  return { header, data, filename: `乐檬督导片区_${win.end.slice(0, 7)}.json` };
}

/* 安得预警（临期口径替代）：nhsoft.ama.ai.itemexpiration.pos.find 取「临期/预警」标签条码集合 */
async function fetchAndeWarning(ctx, win, opts = {}) {
  const code = "nhsoft.ama.ai.itemexpiration.pos.find";
  const labels = Array.isArray(opts.labels) && opts.labels.length ? opts.labels : ["临期", "预警"];
  const rows = await pagedFetch(code, { item_expiration_labels: labels }, {
    pageSize: 200, maxPages: Math.min(60, Math.max(1, Number(opts.maxPages) || 30)), timeoutMs: 30000
  });
  const header = ["货品69码"];
  const seen = new Set(), data = [];
  for (const r of rows) {
    const bc = str(r && r.item_barcode);
    if (!bc || seen.has(bc)) continue;
    seen.add(bc);
    data.push([bc]);
  }
  return { header, data, filename: `乐檬安得预警_临期口径_${win.end}.json` };
}

const FETCHERS = {
  "abc-analysis": fetchAbc,
  "dept-summary": fetchDept,
  "store-business-daily": fetchStoreBusinessDaily,
  "store-goods": fetchStoreGoods,
  "goods-summary": fetchGoodsSummary,
  "wholesale-orders": fetchWholesaleOrders,
  "region-stock": fetchRegionStock,
  "guiyang-stock": fetchGuiyangStock,
  "guiyang-audit": fetchGuiyangAudit,
  "store-sales-plan": fetchStoreSalesPlan,
  "supervisor-areas": fetchSupervisorAreas,
  "ande-warning": fetchAndeWarning
};

export function supportsModule(key) {
  return Object.prototype.hasOwnProperty.call(FETCHERS, key);
}

/* 拉取单个模块并转成通道 A 可入库的形态（header + data 二维数组） */
export async function fetchModuleDataset(moduleKey, { warehouse = "tongren", date = "", options = {} } = {}) {
  const fetcher = FETCHERS[moduleKey];
  if (!fetcher) throw new SyncError(`模块 ${moduleKey} 暂未接入 AGI 自动取数（仍可人工上传）`, 400);
  if (String(warehouse) !== "tongren") {
    throw new SyncError("当前 LEMON_AGI_TOKEN 授权的是铜仁账套，重庆账套暂不支持自动同步，请人工上传", 400);
  }
  const win = monthWindow(date, options);
  const ctx = await branchContext();
  const ds = await fetcher(ctx, win, options || {});
  if (!ds.data.length) throw new SyncError(`接口 ${moduleKey} 返回 0 行数据，已放弃入库`);
  const cfg = getIngestConfig(moduleKey);
  const dataDate = cfg && cfg.dateField === "month" ? win.end.slice(0, 7) : win.end;
  return {
    module: moduleKey,
    dataDate,
    filename: ds.filename,
    sheetName: null,
    header: ds.header,
    rows: ds.data,
    window: win,
    /* 快照前置行（表头固定在 cfg.headerRow，与人工上传的源表结构一致），由 _ingest.js 按 headerRow 写入 */
    preamble: [
      ["来源：乐檬 AGI 自动同步（接口直取，未经人工修改）"],
      [`统计窗口：${win.start} ~ ${win.end} · 最近更新：${shanghaiToday()}`]
    ]
  };
}
