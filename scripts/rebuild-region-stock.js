/* 用云端同款流式解析，把「dimension 写成 A1」的巨表导出的 xlsx 还原成可入库的快照，
   并写入 data/store/<仓库>/<模块>/<ts>.p0.gz（单分片 gzip）+ 索引 json。
   用法：node --experimental-default-type=module scripts/rebuild-region-stock.js */
import fs from "node:fs";
import path from "node:path";
import { buildWorkbookSnapshotGzip } from "../cloud-functions/api/_xlsx-stream.js";

const ROOT = path.join(import.meta.dirname, "..");
const WH = "tongren";
const KEY = "region-stock";
const TS = process.argv[2] || "20261226_141147";
const SRC = process.argv[3] || "C:/Users/Administrator/OneDrive/文档/2026铜仁/铜仁采购2026/铜仁采购/采购到货情况跟进/12月/12-26/数据看板/1226全区库存查询-商品库存.xlsx";
const FILENAME = path.basename(SRC);

const dir = path.join(ROOT, "data", "store", WH, KEY);
const idxPath = path.join(dir, `${TS}.json`);
const idx = JSON.parse(fs.readFileSync(idxPath, "utf8"));
const filename = idx.filename || FILENAME;

const buf = fs.readFileSync(SRC);
console.log(`源文件：${filename}（${(buf.length / 1048576).toFixed(1)} MB）`);
const t0 = Date.now();
const r = await buildWorkbookSnapshotGzip(buf, { warehouse: WH, module: KEY, filename });
console.log(`流式解析完成：${((Date.now() - t0) / 1000).toFixed(1)}s · ${r.rowCount} 行 · gzip ${(r.gz.length / 1048576).toFixed(1)} MB`);

fs.writeFileSync(path.join(dir, `${TS}.p0.gz`), r.gz);
fs.writeFileSync(idxPath, JSON.stringify({
  ...idx, filename, sheetNames: r.sheetNames, rowCount: r.rowCount,
  _blobGzip: true, _snapshotGzipParts: 1
}), "utf8");
/* 清理可能存在的老分片 */
for (const f of fs.readdirSync(dir)) {
  if (/^.*\.p[1-9]\d*\.gz$/.test(f)) fs.unlinkSync(path.join(dir, f));
}
/* 同步 manifest 的行数，避免云端显示 0 行 */
const mfPath = path.join(ROOT, "data", "store", WH, "manifest.json");
const mf = JSON.parse(fs.readFileSync(mfPath, "utf8"));
const st = mf.modules && mf.modules[KEY];
if (st) {
  if (st.current && st.current.ts === TS) st.current.rowCount = r.rowCount;
  for (const h of st.history || []) if (h && h.ts === TS) h.rowCount = r.rowCount;
  fs.writeFileSync(mfPath, JSON.stringify(mf, null, 2) + "\n", "utf8");
  console.log(`manifest 已同步 rowCount=${r.rowCount}`);
}
console.log(`已写入 ${dir}`);
