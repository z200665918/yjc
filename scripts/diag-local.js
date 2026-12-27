/* 本地复现：以 data/store/tongren 真实快照走 loadBundle → 各 builder，检查各板块输出与时间戳 */
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { createWarehouseData } from "../cloud-functions/api/_warehouse.js";

const ROOT = path.join(process.cwd(), "data", "store");
function readLocal(p) {
  const file = path.join(ROOT, p.replace(/^data\/store\//, ""));
  if (!fs.existsSync(file)) return null;
  const buf = fs.readFileSync(file);
  let obj = JSON.parse(buf.toString("utf8"));
  const count = obj._snapshotGzipParts || obj._snapshotParts;
  if (Number.isInteger(count) && count >= 1) {
    const base = file.replace(/\.json$/, "");
    const parts = [];
    for (let i = 0; i < count; i++) {
      const isGz = !!obj._snapshotGzipParts;
      const f = `${base}.p${i}.${isGz ? "gz" : "json"}`;
      if (!fs.existsSync(f)) throw new Error("分片缺失 " + f);
      parts.push(fs.readFileSync(f));
    }
    const raw = Buffer.concat(parts);
    let text, err;
    const attempts = [
      () => zlib.gunzipSync(raw).toString("utf8"),
      () => zlib.gunzipSync(Buffer.from(parts.map(p => p.toString("utf8").replace(/\s+/g, "")).join(""), "base64")).toString("utf8"),
      () => parts.map(p => zlib.gunzipSync(p, { finishFlush: zlib.constants.Z_SYNC_FLUSH }).toString("utf8")).join("")
    ];
    for (const a of attempts) { try { text = a(); err = null; break; } catch (e) { err = e; } }
    if (err) throw new Error("解压失败 " + err.message);
    obj = JSON.parse(text);
  }
  return obj;
}
async function ghGetFile(p) { return readLocal(p); }
function zipFiles() { return Buffer.alloc(0); }
const wd = createWarehouseData({ ghGetFile, zipFiles });

const seed = JSON.parse(fs.readFileSync(path.join(process.cwd(), "data", "seed.json"), "utf8"));
const shortageBase = JSON.parse(fs.readFileSync(path.join(process.cwd(), "data", "shortage.json"), "utf8"));
const invBase = JSON.parse(fs.readFileSync(path.join(process.cwd(), "data", "inventory-analysis.json"), "utf8"));
const storeBase = JSON.parse(fs.readFileSync(path.join(process.cwd(), "data", "store-analysis.json"), "utf8"));

const wh = "tongren";
const kinds = ["dashboard", "shortage", "inventory-analysis", "supplier-stock", "store-analysis"];
for (const kind of kinds) {
  const keys = kind === "store-analysis"
    ? [...new Set([...wd.MODULE_OF["store-analysis"], ...wd.MODULE_OF["dashboard"], ...wd.MODULE_OF["inventory-analysis"]])]
    : wd.MODULE_OF[kind];
  const mf = await ghGetFile(`data/store/${wh}/manifest.json`);
  const bundle = await wd.loadBundle(wh, keys, mf);
  console.log("\n=== " + kind + " ===");
  console.log("hasUploads:", bundle.hasUploads, "modules:", Object.keys(bundle.modules).join(","));
  console.log("warnings:", (bundle.warnings || []).join(" | ") || "(无)");
  console.log("selection:", JSON.stringify(bundle.selection));
  const base = kind === "dashboard" ? seed : kind === "shortage" ? shortageBase : kind === "inventory-analysis" ? invBase : kind === "store-analysis" ? storeBase : {};
  let derived = null;
  try {
    if (kind === "dashboard") derived = wd.buildDashboard(bundle, base);
    else if (kind === "supplier-stock") derived = wd.buildSupplierStock(bundle, base);
    else if (kind === "inventory-analysis") derived = wd.buildInventory(bundle, base);
    else if (kind === "shortage") derived = wd.buildShortage(bundle, base);
    else if (kind === "store-analysis") derived = wd.buildStoreAnalysis(bundle, base, wd.buildDashboard(bundle, seed) || seed, invBase);
  } catch (e) { console.log("构建异常:", e.message); }
  if (!derived) { console.log(">>> derived = null（回退内置数据）"); continue; }
  console.log("derived.updatedAt:", derived.updatedAt, "| asOf:", derived.asOf, "| date:", derived.date);
  if (kind === "shortage") {
    console.log("summary.tongrenTotal:", derived.summary?.tongrenTotal, "guiyangTotal:", derived.summary?.guiyangTotal,
      "minDelivery:", derived.minDelivery?.total, "expiry:", derived.expiry?.total, "shortageList:", derived.shortageList?.length);
    console.log("days keys:", Object.keys(derived.days || {}));
  }
  if (kind === "dashboard") {
    console.log("keys:", Object.keys(derived).join(","));
    console.log("daily?", Array.isArray(derived.daily) ? derived.daily.length : typeof derived.daily,
      "| stores?", Array.isArray(derived.stores) ? derived.stores.length : typeof derived.stores);
  }
  if (kind === "inventory-analysis") {
    console.log("asOf:", derived.asOf, "skus:", derived.skus?.length, "totalInv:", derived.totalInvAmount ?? derived.summary?.totalInvAmount);
  }
  if (kind === "store-analysis") {
    console.log("asOf:", derived.asOf, "updatedAt:", derived.updatedAt, "regions:", derived.regions?.length);
  }
}
