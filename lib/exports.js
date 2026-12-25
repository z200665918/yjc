/* 看板 Excel 导出能力：本地服务与 EdgeOne 构建脚本共用。
   EdgeOne 云函数不依赖 xlsx 运行时，导出文件在构建阶段预生成。 */
const XLSX = require("xlsx");
let XlsxStyle;
try { XlsxStyle = require("xlsx-js-style"); } catch (_) { XlsxStyle = XLSX; }
const { zipFiles } = require("./zip");

function warningWorkbook(data, type) {
  const isExpiry = type === "expiry";
  const list = isExpiry ? (data.expiry?.list || []) : (data.slow?.list || []);
  const headers = isExpiry
    ? ["安得是否预警", "序号", "类型", "品类", "商品类别", "商品代码", "商品条码", "商品名称", "单位", "数量", "金额", "生产日期", "过期日期", "保质期天数", "剩余天数"]
    : ["序号", "品类", "商品类别", "商品代码", "商品条码", "商品名称", "单位", "数量", "金额", "最后入库时间", "入库天数", "月均配送数量（90天÷3）"];
  const detail = list.map(x => isExpiry
    ? [x.andeWarning, x.seq, x.type, x.category, x.subCategory, x.code, x.barcode, x.name, x.unit, x.qty, x.amount, x.producedAt, x.expiredAt, x.shelfDays, x.remainDays]
    : [x.seq, x.category, x.subCategory, x.code, x.barcode, x.name, x.unit, x.qty, x.amount, x.lastInbound, x.inDays, x.delivery30]);
  const sums = new Map();
  for (const x of list) {
    const key = x.category || "未分类";
    const s = sums.get(key) || { category: key, sku: 0, qty: 0, amount: 0, andeAmount: 0 };
    s.sku++; s.qty += Number(x.qty) || 0; s.amount += Number(x.amount) || 0;
    if (isExpiry && x.andeWarning === "否") s.andeAmount += Number(x.amount) || 0;
    sums.set(key, s);
  }
  const summaryHead = isExpiry
    ? ["品类", "SKU数", "数量合计", "金额合计", "安得预警否金额"]
    : ["品类", "SKU数", "数量合计", "金额合计"];
  const summaryRows = [summaryHead].concat(
    [...sums.values()].sort((a, b) => b.sku - a.sku || b.amount - a.amount)
      .map(s => isExpiry
        ? [s.category, s.sku, Math.round(s.qty * 100) / 100, Math.round(s.amount * 100) / 100, Math.round(s.andeAmount * 100) / 100]
        : [s.category, s.sku, Math.round(s.qty * 100) / 100, Math.round(s.amount * 100) / 100])
  );
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(summaryRows), "分类汇总");
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([headers, ...detail]), "明细");
  return XLSX.write(wb, { bookType: "xlsx", type: "buffer" });
}

const SUP_HEADERS = ["序号", "商品代码", "商品条码", "商品名称", "商品规格", "采购单位", "大类", "月均配送量", "批发端月配送量", "采购系数", "月计划需求量", "供应商"];
const SUP_STYLE = {
  title: { font: { name: "微软雅黑", sz: 16, bold: true, color: { rgb: "1F4E2C" } }, alignment: { horizontal: "center", vertical: "center" } },
  sub: { font: { name: "微软雅黑", sz: 10, color: { rgb: "5A6B5E" } }, alignment: { horizontal: "center", vertical: "center" } },
  head: { font: { name: "微软雅黑", sz: 11, bold: true, color: { rgb: "FFFFFF" } }, fill: { fgColor: { rgb: "4F9D69" } }, alignment: { horizontal: "center", vertical: "center", wrapText: true }, border: { top: { style: "thin", color: { rgb: "3A7D4F" } }, bottom: { style: "thin", color: { rgb: "3A7D4F" } }, left: { style: "thin", color: { rgb: "FFFFFF" } }, right: { style: "thin", color: { rgb: "FFFFFF" } } } },
  cell: { font: { name: "微软雅黑", sz: 10 }, alignment: { vertical: "center" }, border: { top: { style: "hair", color: { rgb: "D8E2D9" } }, bottom: { style: "hair", color: { rgb: "D8E2D9" } }, left: { style: "hair", color: { rgb: "D8E2D9" } }, right: { style: "hair", color: { rgb: "D8E2D9" } } } },
  num: { font: { name: "微软雅黑", sz: 10 }, alignment: { horizontal: "right", vertical: "center" }, numFmt: "#,##0", border: { top: { style: "hair", color: { rgb: "D8E2D9" } }, bottom: { style: "hair", color: { rgb: "D8E2D9" } }, left: { style: "hair", color: { rgb: "D8E2D9" } }, right: { style: "hair", color: { rgb: "D8E2D9" } } } },
  yellowNum: { font: { name: "微软雅黑", sz: 10, bold: true, color: { rgb: "8A6300" } }, fill: { fgColor: { rgb: "FFF4C2" } }, alignment: { horizontal: "right", vertical: "center" }, numFmt: "#,##0", border: { top: { style: "hair", color: { rgb: "D8E2D9" } }, bottom: { style: "hair", color: { rgb: "D8E2D9" } }, left: { style: "hair", color: { rgb: "D8E2D9" } }, right: { style: "hair", color: { rgb: "D8E2D9" } } } },
  totalLabel: { font: { name: "微软雅黑", sz: 10, bold: true, color: { rgb: "1F4E2C" } }, fill: { fgColor: { rgb: "E8F3E8" } }, alignment: { horizontal: "right", vertical: "center" } },
  totalNum: { font: { name: "微软雅黑", sz: 10, bold: true, color: { rgb: "8A6300" } }, fill: { fgColor: { rgb: "FFF4C2" } }, alignment: { horizontal: "right", vertical: "center" }, numFmt: "#,##0" }
};
const r2 = n => Math.round((Number(n) || 0) * 100) / 100;

/* 按内容自动匹配列宽：中文按 2 个字符宽度计，取表头与全部数据行最大值，并留少量边距 */
function displayWidth(v) {
  const s = String(v === undefined || v === null ? "" : v);
  let w = 0;
  for (const ch of s) w += ch.charCodeAt(0) <= 255 ? 1 : 2;
  return w;
}
function autoFitCols(headers, dataRows, minWidths, maxWidths) {
  const widths = headers.map((h, c) => {
    let w = displayWidth(h);
    for (const vals of dataRows) w = Math.max(w, displayWidth(vals[c]));
    return w + 3;
  });
  return widths.map((w, c) => ({
    wch: Math.min(maxWidths[c] || 60, Math.max(minWidths[c] || 6, w))
  }));
}

function appendStockSheet(wb, sheetName, title, sub, rows) {
  const ws = {};
  const colCount = SUP_HEADERS.length;

  ws[XlsxStyle.utils.encode_cell({ r: 0, c: 0 })] = { v: title, s: SUP_STYLE.title };
  ws[XlsxStyle.utils.encode_cell({ r: 1, c: 0 })] = { v: sub, s: SUP_STYLE.sub };
  SUP_HEADERS.forEach((h, c) => { ws[XlsxStyle.utils.encode_cell({ r: 2, c })] = { v: h, s: SUP_STYLE.head }; });

  let sumMonthly = 0;
  const dataRows = [];
  rows.forEach((r, i) => {
    const rr = i + 3;
    const vals = [
      i + 1, r.code, r.barcode, r.name, r.spec, r.unit, r.category,
      r2(r.ai), r2(r.aj), r2(r.factor), r2(r.monthlyPlan), r.supplier || ""
    ];
    dataRows.push(vals);
    sumMonthly += Number(r.monthlyPlan) || 0;
    vals.forEach((v, c) => {
      const isNum = c >= 7 && c <= 10;
      const style = c === 10 ? SUP_STYLE.yellowNum : (isNum ? SUP_STYLE.num : SUP_STYLE.cell);
      ws[XlsxStyle.utils.encode_cell({ r: rr, c })] = { v, s: style, t: typeof v === "number" ? "n" : "s" };
    });
  });

  const totalRow = rows.length + 3;
  for (let c = 0; c < colCount; c++) {
    const addr = XlsxStyle.utils.encode_cell({ r: totalRow, c });
    if (c === colCount - 3) ws[addr] = { v: "合计", s: SUP_STYLE.totalLabel, t: "s" };
    else if (c === colCount - 2) ws[addr] = { v: r2(sumMonthly), s: SUP_STYLE.totalNum, t: "n" };
    else ws[addr] = { v: "", s: SUP_STYLE.totalLabel, t: "s" };
  }

  ws["!ref"] = XlsxStyle.utils.encode_range({ s: { r: 0, c: 0 }, e: { r: totalRow, c: colCount - 1 } });
  ws["!merges"] = [
    { s: { r: 0, c: 0 }, e: { r: 0, c: colCount - 1 } },
    { s: { r: 1, c: 0 }, e: { r: 1, c: colCount - 1 } }
  ];
  ws["!cols"] = autoFitCols(
    SUP_HEADERS, dataRows,
    [6, 10, 16, 22, 12, 8, 10, 10, 14, 8, 12, 10],
    [8, 24, 26, 60, 34, 14, 20, 16, 22, 12, 18, 30]
  );
  ws["!rows"] = [{ hpt: 30 }, { hpt: 22 }, { hpt: 30 }];
  XlsxStyle.utils.book_append_sheet(wb, ws, sheetName);
}

function supplierStockSheet(supplier, rows, asOf) {
  const wb = XlsxStyle.utils.book_new();
  const baseTitle = `${supplier} · 2027年1月铜仁云聚仓备货需求表`;
  const sub = (label, count) => `数据日期：${asOf || "当日"}　|　${label ? label + "　|　" : ""}商品数：${count}　|　口径：月均配送量=月度配送量÷采购系数，批发端月配送量=批发端月配送量÷采购系数，月计划=月均配送量+批发端月配送量`;

  if (supplier === "贵阳仓") {
    const byCategory = new Map();
    for (const r of rows) {
      const cat = r.category || "未分类";
      if (!byCategory.has(cat)) byCategory.set(cat, []);
      byCategory.get(cat).push(r);
    }
    const used = new Set();
    for (const [cat, catRows] of byCategory) {
      const nameBase = String(cat).replace(/[\\/?*\[\]:]/g, "_").slice(0, 28) || "未分类";
      let name = nameBase, n = 2;
      while (used.has(name)) name = `${nameBase}_${n++}`.slice(0, 31);
      used.add(name);
      appendStockSheet(wb, name, `${supplier} · ${cat} · 2027年1月铜仁云聚仓备货需求表`, sub(`大类：${cat}`, catRows.length), catRows);
    }
    if (!byCategory.size) appendStockSheet(wb, "2027年1月铜仁云聚仓备货需求表", baseTitle, sub("", 0), rows);
  } else {
    appendStockSheet(wb, "2027年1月铜仁云聚仓备货需求表", baseTitle, sub("", rows.length), rows);
  }
  return XlsxStyle.write(wb, { bookType: "xlsx", type: "buffer" });
}

function supplierStockZip(data, suppliersFilter) {
  const wanted = Array.isArray(suppliersFilter) && suppliersFilter.length ? new Set(suppliersFilter) : null;
  const bySupplier = new Map();
  for (const r of (data.rows || [])) {
    if (wanted && !wanted.has(r.supplier)) continue;
    const supplier = r.supplier || "未分配供应商";
    if (!bySupplier.has(supplier)) bySupplier.set(supplier, []);
    bySupplier.get(supplier).push(r);
  }
  const files = [];
  const used = new Set();
  for (const [supplier, rows] of bySupplier) {
    let base = String(supplier).replace(/[\\/?*\[\]:]/g, "_").slice(0, 40) || "供应商";
    let fileName = `${base}_2027年1月铜仁云聚仓备货需求表.xlsx`;
    if (used.has(fileName)) { let n = 2; while (used.has(fileName)) fileName = `${base}_2027年1月铜仁云聚仓备货需求表_${n++}.xlsx`; }
    used.add(fileName);
    files.push({ name: fileName, data: supplierStockSheet(supplier, rows, data.asOf) });
  }
  if (!files.length) {
    files.push({ name: "无数据_2027年1月铜仁云聚仓备货需求表.xlsx", data: supplierStockSheet("无数据", [], data.asOf) });
  }
  const readme = [
    "供应商2027年1月铜仁云聚仓备货需求表 - 导出说明",
    "",
    `数据日期：${data.asOf || "当日"}`,
    `供应商数量：${bySupplier.size}`,
    `商品总行数：${(data.rows || []).filter(r => !wanted || wanted.has(r.supplier)).length}`,
    "",
    "口径说明：" + (data.basis || ""),
    "文件命名：每个供应商对应一个独立的 Excel 文件，文件名含供应商名称。",
    "贵阳仓的 Excel 按大类拆分为多个 sheet（每个大类一个 sheet）；其余供应商保持单 sheet。",
    "月计划需求量≤0 的商品已默认删除，不纳入备货需求表。"
  ].join("\n");
  files.push({ name: "导出说明.txt", data: Buffer.from(readme, "utf8") });
  return { buffer: zipFiles(files), count: bySupplier.size };
}

module.exports = { warningWorkbook, supplierStockSheet, supplierStockZip, SUP_HEADERS, SUP_STYLE };
