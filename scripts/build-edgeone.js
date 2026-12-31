/* 构建 EdgeOne Pages 部署产物。
   只读取 data/*.json，不修改 看板数据.xlsx / 缺货看板数据.xlsx。
   输出：
   - cloud-functions/api/_*.generated.js：按接口拆分的内置数据模块，避免单入口解析全部数据
   - dist/：可直接用 edgeone pages deploy 上传的静态产物 + cloud-functions */
const fs = require("node:fs");
const path = require("node:path");
const { warningWorkbook, supplierStockSheet } = require("../lib/exports");
const XLSX = require("xlsx");

const ROOT = path.join(__dirname, "..");
const DIST = path.join(ROOT, "dist");
const EXPORTS = path.join(ROOT, "exports");
const CF_API = path.join(ROOT, "cloud-functions", "api");
/* 部署包只保留静态 JSON 兜底文件；data/*.js 为本地构建校验用镜像，前端不加载，避免重复体积 */
const DATA_FILES = [
  "seed.json",
  "store-analysis.json",
  "shortage.json",
  "inventory-analysis.json",
  "delivery-margin.json",
  "supplier-stock-plan.json",
  "shortage-reasons.json"
];
/* 13 个独立上传模块与仓库目录：云函数静态导入 _modules.generated.js，构建时必须生成该文件 */
const WAREHOUSES = {
  tongren: "铜仁云聚仓",
  chongqing: "重庆云聚仓"
};
const MODULES = [
  { key: "abc-analysis", name: "ABC分析", freq: "每日", desc: "门店销售 ABC 分类明细" },
  { key: "dept-summary", name: "部门汇总", freq: "每日", desc: "门店销售按部门汇总" },
  { key: "guiyang-stock", name: "贵阳可用库存", freq: "每日", desc: "贵阳仓可用库存明细" },
  { key: "guiyang-audit", name: "贵阳日期审核淘汰", freq: "每日", desc: "贵阳仓日期审核与淘汰清单" },
  { key: "store-goods", name: "门店商品汇总", freq: "每日", desc: "门店商品配送与销售汇总" },
  { key: "store-business-daily", name: "门店-营业日汇总", freq: "每日", desc: "门店营业日维度汇总" },
  { key: "wholesale-orders", name: "批发订单明细", freq: "每日", desc: "批发订单到货明细" },
  { key: "region-stock", name: "全区库存查询-商品库存", freq: "每日", desc: "全区库存商品明细" },
  { key: "goods-summary", name: "商品汇总", freq: "每日", desc: "商品维度进销存汇总" },
  { key: "order-check", name: "铜仁云聚仓订货数据日常核验", freq: "每日", desc: "铜仁仓订货数据日常核验表" },
  { key: "ande-warning", name: "安得预警", freq: "每日", desc: "安得预警清单（F列货品69码匹配临期商品是否预警）" },
  { key: "store-sales-plan", name: "门店销售计划", freq: "每月", desc: "门店月度销售计划" },
  { key: "supervisor-areas", name: "督导片区划分对照表", freq: "每月", desc: "督导与片区门店对照关系" }
];

function readJson(rel) {
  const file = path.join(ROOT, rel);
  if (!fs.existsSync(file)) return null;
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

/* 账号配置：默认口径（scripts/auth.default.json）为基准，本地 auth.json 仅供新增账号，不覆盖默认账号 */
function loadAuthConfig() {
  const def = readJson("scripts/auth.default.json");
  const local = readJson("auth.json");
  const users = [];
  for (const u of (def && def.users) || []) if (u && u.username) users.push({ ...u });
  const added = [];
  for (const u of (local && local.users) || []) {
    if (!u || !u.username) continue;
    if (users.some(x => x.username === u.username)) continue;
    users.push({ ...u });
    added.push(u.username);
  }
  const enabled = users.length > 0 && !(def && def.enabled === false && !added.length);
  if (added.length) console.log(`[auth] auth.json 追加账号：${added.join("、")}（不覆盖默认账号）`);
  if (!users.length) console.warn("[auth] 警告：默认与本地账号配置都为空，构建产物将无任何可登录账号");
  return { enabled, users };
}

function copyFileIfExists(from, to) {
  if (!fs.existsSync(from)) return false;
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.copyFileSync(from, to);
  return true;
}

function copyDir(from, to) {
  if (!fs.existsSync(from)) return;
  fs.mkdirSync(to, { recursive: true });
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    const src = path.join(from, entry.name);
    const dst = path.join(to, entry.name);
    if (entry.isDirectory()) copyDir(src, dst);
    else fs.copyFileSync(src, dst);
  }
}

function jsConst(name, value) {
  return `/* 构建时自动生成，请勿手工修改 */\nexport const ${name} = ${JSON.stringify(value === undefined ? null : value)};\n`;
}

function safeFileName(supplier, index) {
  const base = String(supplier).replace(/[\\/?*\[\]:]/g, "_").slice(0, 40) || "供应商";
  return `${String(index).padStart(3, "0")}_${base}_2027年1月铜仁云聚仓备货需求表.xlsx`;
}

function main() {
  fs.mkdirSync(CF_API, { recursive: true });
  /* 云函数入口的静态依赖：13 个独立上传模块与仓库目录，必须随构建生成 */
  fs.writeFileSync(path.join(CF_API, "_modules.generated.js"), [
    "/* 构建时自动生成，请勿手工修改 */",
    `export const MODULES = ${JSON.stringify(MODULES, null, 2)};`,
    `export const WAREHOUSES = ${JSON.stringify(WAREHOUSES, null, 2)};`,
    ""
  ].join("\n"), "utf8");
  fs.rmSync(DIST, { recursive: true, force: true });
  fs.rmSync(EXPORTS, { recursive: true, force: true });
  fs.mkdirSync(DIST, { recursive: true });
  fs.mkdirSync(path.join(EXPORTS, "suppliers"), { recursive: true });

  /* 1) 按接口拆分内置数据模块：每个云函数只加载自己需要的数据，冷启动更快 */
  const seed = readJson("data/seed.json");
  const storeAnalysis = readJson("data/store-analysis.json");
  const shortage = readJson("data/shortage.json");
  const shortageReasons = readJson("data/shortage-reasons.json") || {};
  const inventory = readJson("data/inventory-analysis.json");
  const supplier = readJson("data/supplier-stock-plan.json");
  if (!seed || !storeAnalysis || !shortage || !inventory || !supplier) {
    throw new Error("缺少必需的 data/*.json 数据文件");
  }
  fs.writeFileSync(path.join(CF_API, "_seed.generated.js"), jsConst("seedData", seed), "utf8");
  fs.writeFileSync(path.join(CF_API, "_store.generated.js"), jsConst("storeAnalysisData", storeAnalysis), "utf8");
  fs.writeFileSync(path.join(CF_API, "_shortage.generated.js"), [
    jsConst("shortageData", shortage),
    `export const shortageReasons = ${JSON.stringify(shortageReasons)};\n`
  ].join("\n"), "utf8");
  fs.writeFileSync(path.join(CF_API, "_inventory.generated.js"), jsConst("inventoryData", inventory), "utf8");
  fs.writeFileSync(path.join(CF_API, "_supplier.generated.js"), jsConst("supplierStockData", supplier), "utf8");
  /* 配送毛利率排名默认视图（品类/门店）拆分为轻量数据，配送计划首屏无需加载 5MB 库存结构数据 */
  const dmFull = (inventory && inventory.deliveryMargin) || {};
  const marginLight = {
    basis: dmFull.basis || "", category: dmFull.category || [], store: dmFull.store || [],
    productCategories: dmFull.productCategories || [], subCategoryCategories: dmFull.subCategoryCategories || []
  };
  fs.writeFileSync(path.join(ROOT, "data", "delivery-margin.json"), JSON.stringify(marginLight, null, 2) + "\n", "utf8");
  fs.writeFileSync(path.join(ROOT, "data", "delivery-margin.js"), `window.DELIVERY_MARGIN_DATA = ${JSON.stringify(marginLight)};\n`, "utf8");
  fs.writeFileSync(path.join(CF_API, "_margin.generated.js"), jsConst("marginData", marginLight), "utf8");
  /* 在线版账号鉴权配置（供云函数校验登录与签发会话令牌）
     规则：以 scripts/auth.default.json（随仓库提交、线上口令口径）为基准，auth.json（本地凭据、.gitignore）
     只允许「新增账号」，不允许覆盖默认账号的盐与哈希——否则本地单账号 auth.json 一旦参与构建，
     就会把线上账号集裁成单账号、并把默认账号的口令替换成本地口令，导致全员登不进去。 */
  const auth = loadAuthConfig();
  fs.writeFileSync(path.join(CF_API, "_auth.generated.js"), jsConst("authConfig", auth), "utf8");
  console.log(`[auth] 线上账号集：${auth.users.map(u => `${u.username}(${u.role || "viewer"})`).join("、") || "无"}`);

  /* 2) 生成预导出文件与内置导出模块（仅导出云函数加载） */
  fs.writeFileSync(path.join(EXPORTS, "expiry.xlsx"), warningWorkbook(shortage, "expiry"));
  fs.writeFileSync(path.join(EXPORTS, "slow.xlsx"), warningWorkbook(shortage, "slow"));

  /* 安得预警上传模板：与 12.25预警.xlsx 的 PC库存 表头完全一致（F列=货品69码） */
  const andeTemplateRows = [[
    "货主","安得商品编码","客户商品编码","商品名称","商品分类","货品69码","库区","库位","库存状态","在库数量","库存单位","箱转换数量",
    "托转换数量","箱规","包装规格","内包装规格","可用数量","冻结数","入库日期","生产日期","失效日期","剩余保质期天数","保质期天数","备注"
  ]];
  const andeTplWb = XLSX.utils.book_new();
  const andeTplWs = XLSX.utils.aoa_to_sheet(andeTemplateRows);
  andeTplWs["!cols"] = andeTemplateRows[0].map(() => ({ wch: 15 }));
  XLSX.utils.book_append_sheet(andeTplWb, andeTplWs, "PC库存");
  fs.writeFileSync(path.join(EXPORTS, "安得预警_模板.xlsx"), XLSX.write(andeTplWb, { bookType: "xlsx", type: "buffer", compression: true }));

  const bySupplier = new Map();
  for (const row of supplier.rows || []) {
    const s = row.supplier || "未分配供应商";
    if (!bySupplier.has(s)) bySupplier.set(s, []);
    bySupplier.get(s).push(row);
  }
  const files = {};
  let index = 1;
  for (const [supplierName, rows] of bySupplier) {
    const fileName = safeFileName(supplierName, index++);
    fs.writeFileSync(path.join(EXPORTS, "suppliers", fileName), supplierStockSheet(supplierName, rows, supplier.asOf));
    files[supplierName] = fileName;
  }
  const manifest = {
    asOf: supplier.asOf || "",
    basis: supplier.basis || "",
    count: bySupplier.size,
    files
  };
  fs.writeFileSync(path.join(EXPORTS, "supplier-export-manifest.json"), JSON.stringify(manifest, null, 2) + "\n", "utf8");

  const exportFiles = {};
  const addExport = (key, file) => { exportFiles[key] = fs.readFileSync(file).toString("base64"); };
  addExport("expiry.xlsx", path.join(EXPORTS, "expiry.xlsx"));
  addExport("slow.xlsx", path.join(EXPORTS, "slow.xlsx"));
  for (const fileName of Object.values(files)) addExport(fileName, path.join(EXPORTS, "suppliers", fileName));
  fs.writeFileSync(path.join(CF_API, "_exports.generated.js"), [
    jsConst("exportManifest", manifest),
    `export const exportFiles = ${JSON.stringify(exportFiles)};\n`
  ].join("\n"), "utf8");

  /* 3) 复制静态产物（放在生成之后，确保内置模块被一起复制） */
  for (const name of DATA_FILES) {
    copyFileIfExists(path.join(ROOT, "data", name), path.join(DIST, "data", name));
  }
  /* 云端暂存区后台解析：将 SheetJS UMD 包装为 ESM，避免边缘函数运行时依赖解析失败 */
  const xlsxSource = path.join(path.dirname(require.resolve("xlsx")), "dist", "xlsx.full.min.js");
  fs.writeFileSync(path.join(CF_API, "_xlsx.generated.js"), [
    "/* 构建时自动生成，请勿手工修改 */",
    "const exports = {};",
    "const module = { exports };",
    fs.readFileSync(xlsxSource, "utf8"),
    "export default exports;\n"
  ].join("\n"), "utf8");
  /* 加密 Excel（ECMA-376 Agile/Standard、XLS RC4/XOR）解密：office-crypto 无运行时依赖，
     直接内联进云函数，Node 内建 crypto 统一改用 node:crypto 以便 EdgeOne 运行时解析 */
  const officeCryptoSource = path.join(path.dirname(require.resolve("office-crypto")), "index.js");
  const officeCryptoCode = fs.readFileSync(officeCryptoSource, "utf8")
    .replace(/from\s+["']crypto["']/g, 'from "node:crypto"')
    .replace(/__require\(["']crypto["']\)/g, '__require("node:crypto")');
  fs.writeFileSync(path.join(CF_API, "_office-crypto.generated.js"), [
    "/* 构建时自动生成，请勿手工修改 */",
    officeCryptoCode,
    "\n/* 解密 OLE2 加密工作簿；明文 OOXML 直接返回原字节 */",
    "export function decryptWorkbookBuffer(buf, password) {",
    "  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);",
    "  if (b.length < 8 || b[0] !== 0xD0 || b[1] !== 0xCF || b[2] !== 0x11 || b[3] !== 0xE0)",
    "    return b;",
    "  const file = OfficeFile(b);",
    "  file.loadKey({ password: password || '', verifyPassword: true });",
    "  return Buffer.from(file.decrypt({ verifyIntegrity: true }));",
    "}\n"
  ].join("\n"), "utf8");
  copyDir(path.join(ROOT, "cloud-functions"), path.join(DIST, "cloud-functions"));
  /* 云函数以 ESM 运行，根目录 lib/zip.js 为 CommonJS（server.js 使用）；
     在 dist 中输出等价的 ESM 版本，确保 import("../../lib/zip.js") 在云端可用。 */
  const zipSrc = fs.readFileSync(path.join(ROOT, "lib", "zip.js"), "utf8")
    .replace('const zlib = require("node:zlib");', 'import zlib from "node:zlib";')
    .replace("module.exports = { zipFiles };", "export { zipFiles };");
  fs.mkdirSync(path.join(DIST, "lib"), { recursive: true });
  fs.writeFileSync(path.join(DIST, "lib", "zip.js"), zipSrc, "utf8");
  copyFileIfExists(path.join(ROOT, "edgeone.json"), path.join(DIST, "edgeone.json"));
  copyFileIfExists(path.join(ROOT, "package.json"), path.join(DIST, "package.json"));
  copyFileIfExists(path.join(ROOT, "package-lock.json"), path.join(DIST, "package-lock.json"));
  fs.copyFileSync(path.join(ROOT, "index.html"), path.join(DIST, "index.html"));
  /* 根目录 *.txt 校验文件（微信/腾讯域名与站点归属验证）原样输出到站点根路径 */
  for (const name of fs.readdirSync(ROOT)) {
    if (!/\.txt$/i.test(name)) continue;
    const src = path.join(ROOT, name);
    if (!fs.statSync(src).isFile()) continue;
    fs.copyFileSync(src, path.join(DIST, name));
  }
  /* 导出文件已随 _exports.generated.js 内联到云函数，dist 无需再拷贝 95 个 xlsx 静态副本 */
  /* 浏览器端 Excel 解析组件（13 模块独立上传用） */
  const localXlsxBrowser = path.join(ROOT, "node_modules", "xlsx", "dist", "xlsx.full.min.js");
  let xlsxBrowser = localXlsxBrowser;
  if (!fs.existsSync(xlsxBrowser)) {
    try { xlsxBrowser = path.join(path.dirname(require.resolve("xlsx")), "dist", "xlsx.full.min.js"); } catch (_) {}
  }
  if (!copyFileIfExists(xlsxBrowser, path.join(DIST, "vendor", "xlsx.full.min.js"))) {
    throw new Error("缺少浏览器端 Excel 解析组件 xlsx.full.min.js，请执行 npm install");
  }
  /* GitHub 仓库存储初始目录（仅结构占位，真实历史由上传写入 data/store/） */
  fs.mkdirSync(path.join(DIST, "data", "store"), { recursive: true });

  console.log(`EdgeOne build complete: dist=${DIST}`);
  console.log(`Split modules: seed/store/shortage/inventory/supplier + exports + auth + modules`);
  console.log(`Supplier exports: ${bySupplier.size} suppliers, warning exports: 2`);
}

main();
