/* 通道 C：实时经营报表（与 13 张人工上传源表快照隔离）
 * 直接复用当前令牌已实测可用的乐檬 AGI 报表接口，取数 → 字段收敛 → 聚合 → 独立 live-report.json。
 * 只读网关，绝不写入现有 manifest / 快照；单板块失败不影响其它板块。
 */

import { agiPost, rowsOf, branchContext } from "./_lemeng-sync.js";

const num = v => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
const r2 = n => Math.round(num(n) * 100) / 100;
const r1 = n => Math.round(num(n) * 10) / 10;
const pct = (a, b) => b > 0 ? r1(a / b * 100) : 0;
/* 乐檬各报表接口的比率字段口径不统一：itemprofitanalysis/businesssalesstatistics/
   itemdistribution 返回小数（0.2033 = 20.33%），suppliersaleanalysis 返回百分数（28.21）。
   |v|<=1.5 视为小数并 ×100，否则视为已是百分数（毛利率正常范围 ±150%）。 */
const ratePct = v => { const n = num(v); return Math.abs(n) <= 1.5 ? r1(n * 100) : r1(n); };
const sum = (rows, f) => rows.reduce((a, r) => a + num(f(r)), 0);
const str = v => (v === null || v === undefined ? "" : String(v).trim());

function shanghaiToday(nowMs = Date.now()) {
  return new Date(nowMs + 8 * 3600 * 1000).toISOString().slice(0, 10);
}
function addDays(dateStr, days) {
  const t = Date.UTC(Number(dateStr.slice(0, 4)), Number(dateStr.slice(5, 7)) - 1, Number(dateStr.slice(8, 10)));
  return new Date(t + days * 86400000).toISOString().slice(0, 10);
}
export function liveWindow(dateStr, days = 1) {
  const end = /^\d{4}-\d{2}-\d{2}$/.test(String(dateStr || "")) ? String(dateStr) : shanghaiToday();
  const d = Math.min(31, Math.max(1, Math.round(Number(days) || 1)));
  return { start: addDays(end, -(d - 1)), end, days: d };
}

const topN = (rows, field, n) => rows.slice().sort((a, b) => num(b[field]) - num(a[field])).slice(0, n);

/* 统一列定义：[中文表头, 字段键, 格式 money|pct|num|int|text] */
export const LIVE_SECTIONS = [
  {
    key: "storeProfit", title: "门店营业与毛利", icon: "营业",
    desc: "营业销售统计 + 毛利分析，按门店合并（营业额/成本/毛利/毛利率）",
    abilities: ["nhsoft.report.ai.businesssalesstatistics.find", "nhsoft.report.ai.itemprofitanalysis.find"],
    columns: [
      ["门店", "branch_name", "text"], ["营业额", "sale_money", "money"],
      ["成本", "sale_cost", "money"], ["毛利", "profit_money", "money"],
      ["毛利率", "profit_rate", "pct"], ["销量", "sale_num", "num"], ["客单量", "sale_count", "int"]
    ],
    async build(ctx, win) {
      /* PAT 并发上限为 1，两个接口必须串行 */
      const base = { bizday_start: win.start, bizday_end: win.end, branch_nums: ctx.storeNums };
      const salesRaw = await agiPost("nhsoft.report.ai.businesssalesstatistics.find", { ...base, summary_types: ["branch"] }, { timeoutMs: 30000 });
      const profitRaw = await agiPost("nhsoft.report.ai.itemprofitanalysis.find", { ...base, summary_types: ["branch"] }, { timeoutMs: 30000 });
      const sMap = new Map(rowsOf(salesRaw, "businesssalesstatistics").map(r => [Number(r.branch_num), r]));
      const rows = rowsOf(profitRaw, "itemprofitanalysis").map(r => {
        const s = sMap.get(Number(r.branch_num)) || {};
        return {
          branch_num: Number(r.branch_num), branch_name: str(r.branch_name || s.branch_name),
          sale_money: r2(num(r.sale_money) || num(s.sale_money)),
          sale_cost: r2(num(r.sale_cost) || num(s.cost_money)),
          profit_money: r2(num(r.profit_money) || num(s.item_sale_profit)),
          profit_rate: ratePct(num(r.profit_rate) || num(s.item_sale_profit_rate)),
          sale_num: r2(r.sale_num), sale_count: Math.round(num(r.sale_count))
        };
      });
      return {
        rows: topN(rows, "sale_money", 100),
        total: rows.length,
        summary: {
          "门店数": rows.length, "营业额": r2(sum(rows, r => r.sale_money)),
          "毛利": r2(sum(rows, r => r.profit_money)),
          "毛利率": pct(sum(rows, r => r.profit_money), sum(rows, r => r.sale_money)),
          "销量": r2(sum(rows, r => r.sale_num))
        }
      };
    }
  },
  {
    key: "dailySales", title: "日销与会员经营", icon: "会员",
    desc: "日销售分析：营业额、会员贡献、客单数与营业毛利",
    abilities: ["nhsoft.report.ai.dailysales.find"],
    columns: [
      ["门店", "branch_name", "text"], ["营业额", "branch_turnover_no_coupon", "money"],
      ["会员营业额", "member_turnover_no_coupon", "money"], ["会员占比", "member_share", "pct"],
      ["客单数", "branch_customer_count", "int"], ["会员客单", "member_customer_count", "int"],
      ["营业毛利", "branch_operating_profit_no_coupon", "money"]
    ],
    async build(ctx, win) {
      const raw = await agiPost("nhsoft.report.ai.dailysales.find", {
        bizday_start: win.start, bizday_end: win.end, branch_nums: ctx.storeNums,
        summary_types: ["branch"],
        count_types: ["turnover_no_coupon", "customer_count", "operating_profit_no_coupon"]
      }, { timeoutMs: 40000 });
      const rows = rowsOf(raw, "dailysales").map(r => ({
        branch_name: str(r.branch_name),
        branch_turnover_no_coupon: r2(r.branch_turnover_no_coupon),
        member_turnover_no_coupon: r2(r.member_turnover_no_coupon),
        member_share: pct(r.member_turnover_no_coupon, r.branch_turnover_no_coupon),
        branch_customer_count: Math.round(num(r.branch_customer_count)),
        member_customer_count: Math.round(num(r.member_customer_count)),
        branch_operating_profit_no_coupon: r2(r.branch_operating_profit_no_coupon)
      }));
      const turnover = sum(rows, r => r.branch_turnover_no_coupon);
      const member = sum(rows, r => r.member_turnover_no_coupon);
      return {
        rows: topN(rows, "branch_turnover_no_coupon", 100),
        total: rows.length,
        summary: {
          "门店数": rows.length, "营业额": r2(turnover), "会员营业额": r2(member),
          "会员占比": pct(member, turnover), "客单数": Math.round(sum(rows, r => r.branch_customer_count))
        }
      };
    }
  },
  {
    key: "itemSales", title: "零售商品销售排行", icon: "商品",
    desc: "商品销售分析：全量 SKU 销量/销售额/退货/折扣，展示畅销 TOP50 与退货异常 TOP20",
    abilities: ["nhsoft.report.ai.itemsales.find"],
    columns: [
      ["商品代码", "item_code", "text"], ["商品名称", "item_name", "text"],
      ["规格", "spec", "text"], ["销量", "sale_num", "num"],
      ["销售额", "sale_money", "money"], ["单价", "item_price", "money"],
      ["退货额", "return_money", "money"], ["折扣", "discount_money", "money"]
    ],
    async build(ctx, win) {
      const raw = await agiPost("nhsoft.report.ai.itemsales.find", {
        bizday_start: win.start, bizday_end: win.end, branch_nums: ctx.storeNums,
        summary_types: ["item"]
      }, { timeoutMs: 40000 });
      const rows = rowsOf(raw, "itemsales").map(r => ({
        item_num: Number(r.item_num), item_code: str(r.item_code), item_name: str(r.item_name),
        spec: str(r.spec), sale_num: r2(r.sale_num), sale_money: r2(r.sale_money),
        item_price: r2(r.item_price), return_money: r2(r.return_money), discount_money: r2(r.discount_money),
        sale_count: Math.round(num(r.sale_count))
      }));
      return {
        rows: topN(rows, "sale_money", 50),
        returnRows: topN(rows, "return_money", 20).filter(r => r.return_money > 0),
        total: rows.length,
        summary: {
          "动销SKU": rows.length, "零售额": r2(sum(rows, r => r.sale_money)),
          "销量": r2(sum(rows, r => r.sale_num)),
          "退货额": r2(sum(rows, r => r.return_money)),
          "折扣额": r2(sum(rows, r => r.discount_money))
        },
        /* 供供应商销售分析板块取主商品编号 */
       TopItemNums: topN(rows, "sale_money", 40).map(r => r.item_num).filter(Boolean)
      };
    }
  },
  {
    key: "distribution", title: "单品配销与经营率", icon: "配销",
    desc: "单品配销分析：门店配货量/金额、销售额、销售毛利与经营率",
    abilities: ["nhsoft.report.ai.itemdistribution.find"],
    columns: [
      ["门店", "branch_name", "text"], ["配货量", "transfer_qty", "num"],
      ["配货额", "transfer_money", "money"], ["销售额", "sale_money", "money"],
      ["销售毛利", "sale_profit", "money"], ["毛利率", "sale_profit_rate", "pct"],
      ["经营率", "business_rate", "pct"]
    ],
    async build(ctx, win) {
      const raw = await agiPost("nhsoft.report.ai.itemdistribution.find", {
        date_start: win.start, date_end: win.end, branch_nums: ctx.storeNums, summary_types: ["branch"]
      }, { timeoutMs: 30000 });
      const rows = rowsOf(raw, "itemdistribution").map(r => ({
        branch_name: str(r.branch_name), transfer_qty: r2(r.transfer_qty),
        transfer_money: r2(r.transfer_money), sale_money: r2(r.sale_money),
        sale_profit: r2(r.sale_profit), sale_profit_rate: ratePct(r.sale_profit_rate),
        business_rate: ratePct(r.business_rate)
      }));
      return {
        rows: topN(rows, "transfer_money", 100),
        total: rows.length,
        summary: {
          "门店数": rows.length, "配货额": r2(sum(rows, r => r.transfer_money)),
          "销售额": r2(sum(rows, r => r.sale_money)),
          "销售毛利": r2(sum(rows, r => r.sale_profit)),
          "经营率": pct(sum(rows, r => r.sale_money), sum(rows, r => r.transfer_money))
        }
      };
    }
  },
  {
    key: "customer", title: "客单与会员消费", icon: "客单",
    desc: "客单分析：收款额、客单数、客单价与会员消费",
    abilities: ["nhsoft.report.ai.customeranalysissummary.find"],
    columns: [
      ["门店", "branch_name", "text"], ["收款额", "receive_money", "money"],
      ["客单数", "customer_nums", "int"], ["客单价", "customer_ave_price_no_coupon", "money"],
      ["会员消费", "customer_vip_money", "money"], ["会员数", "customer_vip_nums", "int"]
    ],
    async build(ctx, win) {
      const raw = await agiPost("nhsoft.report.ai.customeranalysissummary.find", {
        bizday_start: win.start, bizday_end: win.end, branch_nums: ctx.storeNums, summary_types: ["branch"]
      }, { timeoutMs: 30000 });
      const rows = rowsOf(raw, "customeranalysissummary").map(r => ({
        branch_name: str(r.branch_name), receive_money: r2(r.receive_money),
        customer_nums: Math.round(num(r.customer_nums)),
        customer_ave_price_no_coupon: r2(r.customer_ave_price_no_coupon),
        customer_vip_money: r2(r.customer_vip_money),
        customer_vip_nums: Math.round(num(r.customer_vip_nums))
      }));
      const receive = sum(rows, r => r.receive_money), cnt = sum(rows, r => r.customer_nums);
      return {
        rows: topN(rows, "receive_money", 100),
        total: rows.length,
        summary: {
          "门店数": rows.length, "收款额": r2(receive), "客单数": Math.round(cnt),
          "客单价": r2(cnt > 0 ? receive / cnt : 0),
          "会员消费": r2(sum(rows, r => r.customer_vip_money))
        }
      };
    }
  },
  {
    key: "promotion", title: "促销让利效果", icon: "促销",
    desc: "促销让利分析：促销销售额、折扣金额、让利率与均价",
    abilities: ["nhsoft.report.ai.promotionprofitanalysis.find"],
    columns: [
      ["门店", "branch_name", "text"], ["促销销售额", "sale_money", "money"],
      ["销量", "sale_num", "num"], ["原价", "regular_price", "money"],
      ["均价", "avg_price", "money"], ["折扣额", "discount_money", "money"],
      ["促销折扣", "promotion_discount_money", "money"]
    ],
    async build(ctx, win) {
      const raw = await agiPost("nhsoft.report.ai.promotionprofitanalysis.find", {
        bizday_start: win.start, bizday_end: win.end, branch_nums: ctx.storeNums, summary_types: ["branch"]
      }, { timeoutMs: 30000 });
      const rows = rowsOf(raw, "promotionprofitanalysis").map(r => ({
        branch_name: str(r.branch_name), sale_money: r2(r.sale_money), sale_num: r2(r.sale_num),
        regular_price: r2(r.regular_price), avg_price: r2(r.avg_price),
        discount_money: r2(r.discount_money), promotion_discount_money: r2(r.promotion_discount_money)
      }));
      return {
        rows: topN(rows, "promotion_discount_money", 100),
        total: rows.length,
        summary: {
          "门店数": rows.length, "促销销售额": r2(sum(rows, r => r.sale_money)),
          "促销折扣": r2(sum(rows, r => r.promotion_discount_money)),
          "总折扣": r2(sum(rows, r => r.discount_money))
        }
      };
    }
  },
  {
    key: "fulfillment", title: "要货-发货履约跟踪", icon: "履约",
    desc: "配送跟踪：按门店统计要货明细与全部发货占比，列出发货异常明细",
    abilities: ["nhsoft.report.ai.arrivalrate.find"],
    columns: [
      ["门店", "branch_name", "text"], ["要货明细", "lines", "int"],
      ["全部发货", "full", "int"], ["异常明细", "abnormal", "int"], ["发货完成率", "fullRate", "pct"]
    ],
    extraColumns: [
      ["门店", "branch_name", "text"], ["要货单号", "request_order_fid", "text"],
      ["审核时间", "request_order_audit_time", "text"], ["商品代码", "item_code", "text"],
      ["商品名称", "item_name", "text"], ["发货状态", "request_order_transfer_state", "text"]
    ],
    async build(ctx, win) {
      const raw = await agiPost("nhsoft.report.ai.arrivalrate.find", {
        date_start: win.start, date_end: win.end, branch_nums: ctx.storeNums
      }, { timeoutMs: 35000 });
      const flat = rowsOf(raw, "arrivalrate");
      const byBranch = new Map();
      const abnormal = [];
      for (const r of flat) {
        const name = str(r.branch_name), full = str(r.request_order_transfer_state) === "全部发货";
        const st = byBranch.get(name) || { branch_name: name, lines: 0, full: 0, abnormal: 0 };
        st.lines++; if (full) st.full++; else st.abnormal++;
        byBranch.set(name, st);
        if (!full) abnormal.push({
          branch_name: name, request_order_fid: str(r.request_order_fid),
          request_order_audit_time: str(r.request_order_audit_time),
          item_code: str(r.item_code), item_name: str(r.item_name),
          request_order_transfer_state: str(r.request_order_transfer_state)
        });
      }
      const rows = [...byBranch.values()].map(s => ({ ...s, fullRate: pct(s.full, s.lines) }))
        .sort((a, b) => b.abnormal - a.abnormal || b.lines - a.lines);
      return {
        rows, exceptionRows: abnormal.slice(0, 120), total: flat.length,
        summary: {
          "要货明细": flat.length, "全部发货": sum(rows, r => r.full),
          "异常明细": sum(rows, r => r.abnormal),
          "发货完成率": pct(sum(rows, r => r.full), flat.length),
          "涉及门店": rows.length
        }
      };
    }
  },
  {
    key: "supplierSales", title: "供应商商品销售", icon: "供应商",
    desc: "供应商销售分析（接口限制 ≤20 店 + ≤500 商品，取重点门店与畅销商品）",
    abilities: ["nhsoft.report.ai.suppliersaleanalysis.find"],
    columns: [
      ["供应商", "supplier_name", "text"], ["商品", "item_name", "text"],
      ["销量", "sale_qty", "num"], ["销售额", "sale_money", "money"],
      ["毛利", "sale_profit", "money"], ["毛利率", "sale_profit_rate", "pct"]
    ],
    async build(ctx, win, shared) {
      const itemNums = (shared.TopItemNums || []).slice(0, 60);
      if (!itemNums.length) throw new Error("无可用主商品编号，跳过供应商销售分析");
      const itemNameMap = new Map((shared.itemNameMap || []));
      const raw = await agiPost("nhsoft.report.ai.suppliersaleanalysis.find", {
        date_start: win.start, date_end: win.end,
        branch_nums: ctx.storeNums.slice(0, 20), item_nums: itemNums
      }, { timeoutMs: 30000 });
      const rows = rowsOf(raw, "suppliersaleanalysis").map(r => ({
        supplier_name: str(r.supplier_name), item_name: itemNameMap.get(Number(r.item_num)) || `#${r.item_num}`,
        sale_qty: r2(r.sale_qty), sale_money: r2(r.sale_money),
        sale_profit: r2(r.sale_profit), sale_profit_rate: ratePct(r.sale_profit_rate)
      }));
      return {
        rows: topN(rows, "sale_money", 60), total: rows.length,
        summary: { "记录数": rows.length, "销售额": r2(sum(rows, r => r.sale_money)), "毛利": r2(sum(rows, r => r.sale_profit)) }
      };
    }
  },
  {
    key: "wholesale", title: "批发订单实时明细", icon: "批发",
    desc: "当日批发销售单与商品明细（新口径，仅供实时参考，不替代源《批发订单明细》）",
    abilities: ["nhsoft.whs.ai.wholesaleorder.find"],
    columns: [
      ["单据号", "fid", "text"], ["商品代码", "item_code", "text"],
      ["商品名称", "item_name", "text"], ["数量", "qty", "num"]
    ],
    async build(ctx, win) {
      const raw = await agiPost("nhsoft.whs.ai.wholesaleorder.find", {
        date_start: `${win.start} 00:00:00`, date_end: `${win.end} 23:59:59`,
        date_type: "审核时间", branch_nums: ctx.centerNums,
        paging: true, offset: 0, limit: 200, with_details: true
      }, { timeoutMs: 30000, retries: 1 });
      const orders = rowsOf(raw, "wholesaleorder");
      const rows = [];
      for (const o of orders) {
        for (const d of (Array.isArray(o && o.wholesale_order_details) ? o.wholesale_order_details : [])) {
          if (!d || !d.order_detail_item_code) continue;
          rows.push({
            fid: str(d.wholesale_order_fid || o.wholesale_order_fid),
            item_code: str(d.order_detail_item_code), item_name: str(d.order_detail_item_name || ""),
            qty: r2(d.order_detail_qty)
          });
        }
      }
      return {
        rows: rows.slice(0, 100), total: rows.length,
        summary: { "批发单数": orders.length, "明细行数": rows.length, "数量合计": r2(sum(rows, r => r.qty)) }
      };
    }
  }
];

const SECTION_BY_KEY = new Map(LIVE_SECTIONS.map(s => [s.key, s]));

/* 串行拉取全部（或指定）板块，单板块异常隔离；输出前端可直接渲染的精简 bundle */
export async function fetchLiveBundle({ warehouse = "tongren", date = "", days = 1, sections = [] } = {}) {
  if (String(warehouse) !== "tongren") throw new Error("当前令牌仅授权铜仁账套，实时经营报表暂不支持其它仓库");
  const win = liveWindow(date, days);
  const ctx = await branchContext();
  ctx.storeNums = ctx.stores.map(s => Number(s.num));
  const wanted = Array.isArray(sections) && sections.length
    ? sections.map(k => SECTION_BY_KEY.get(String(k))).filter(Boolean)
    : LIVE_SECTIONS;
  if (!wanted.length) throw new Error("未选择有效的实时报表板块");

  const t0 = Date.now();
  const out = { warehouse, dataDate: win.end, window: win, sections: {}, kpi: {}, errors: [], generatedBy: "live-report" };
  const shared = {};

  for (const def of wanted) {
    const st = Date.now();
    try {
      const res = await def.build(ctx, win, shared);
      if (def.key === "itemSales") {
        shared.TopItemNums = res.TopItemNums;
        shared.itemNameMap = (res.rows || []).map(r => [Number(r.item_num), r.item_name]);
        delete res.TopItemNums;
      }
      out.sections[def.key] = {
        key: def.key, title: def.title, icon: def.icon, desc: def.desc,
        abilities: def.abilities, columns: def.columns,
        extraColumns: def.extraColumns || null,
        rows: res.rows || [], extraRows: res.returnRows || res.exceptionRows || [],
        extraTitle: def.key === "itemSales" ? "退货金额 TOP20" : (def.key === "fulfillment" ? "发货异常明细 TOP120" : ""),
        total: res.total || (res.rows || []).length,
        summary: res.summary || {}, ms: Date.now() - st
      };
      if (def.key === "storeProfit") {
        out.kpi = {
          saleMoney: out.sections.storeProfit.summary["营业额"] || 0,
          profitMoney: out.sections.storeProfit.summary["毛利"] || 0,
          profitRate: out.sections.storeProfit.summary["毛利率"] || 0,
          storeCount: out.sections.storeProfit.summary["门店数"] || 0
        };
      }
      if (def.key === "fulfillment") out.kpi.fullRate = out.sections.fulfillment.summary["发货完成率"] || 0;
      if (def.key === "itemSales") out.kpi.skuCount = out.sections.itemSales.summary["动销SKU"] || 0;
      if (def.key === "customer") out.kpi.customerCount = out.sections.customer.summary["客单数"] || 0;
    } catch (e) {
      const msg = String((e && e.message) || e).slice(0, 300);
      out.errors.push({ key: def.key, title: def.title, error: msg });
      out.sections[def.key] = {
        key: def.key, title: def.title, icon: def.icon, desc: def.desc,
        abilities: def.abilities, columns: def.columns, rows: [], summary: {},
        total: 0, error: msg, ms: Date.now() - st
      };
    }
  }
  out.updatedAt = new Date(Date.now() + 8 * 3600 * 1000).toISOString().replace("T", " ").slice(0, 19);
  out.durationMs = Date.now() - t0;
  out.ok = out.errors.length === 0;
  return out;
}

export function listLiveSections() {
  return LIVE_SECTIONS.map(s => ({ key: s.key, title: s.title, desc: s.desc, abilities: s.abilities }));
}
