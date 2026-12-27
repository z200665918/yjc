/* 实验：还原 12-26 损坏快照（base64 分片错位）
   原理：上传时把 gzip 的 base64 文本按 C 字符切片、各自独立 base64 解码，
        非 4 对齐切片导致后续分片位错位。重新编码各片可还原原始字符流，
        仅每片最后一个字符的低 4 位丢失（需暴力枚举）。 */
import fs from "node:fs";
import zlib from "node:zlib";

const base = process.argv[2] || "data/store/tongren/order-check/20261226_164026";
const idx = JSON.parse(fs.readFileSync(base + ".json", "utf8"));
const n = idx._snapshotGzipParts;
const parts = [];
for (let i = 0; i < n; i++) parts.push(fs.readFileSync(`${base}.p${i}.gz`));
console.log("parts:", parts.map(p => p.length).join(","));

/* 每片：3g+1 字节 → 原切片字符数 4g+2 */
const info = parts.map(p => ({ bytes: p.length, g: (p.length - 1) / 3, chars: 4 * ((p.length - 1) / 3) + 2 }));
console.log("per-part chars:", info.map(x => x.chars).join(","), "slice C:", info[0].chars);

/* 重新编码 → 还原原始 base64 字符流（每片末字符低 4 位丢失） */
const chars = [];
const lostCharIdx = [];   // 丢失低 4 位的字符在流中的下标
let offset = 0;
parts.forEach((p, i) => {
  const b64 = p.toString("base64").replace(/=+$/, "");
  for (let k = 0; k < b64.length; k++) {
    chars.push(b64.charCodeAt(k));
    if (k === b64.length - 1 && i < n - 1) lostCharIdx.push(offset + k);
  }
  offset += b64.length;
});
console.log("total chars:", chars.length, "lost positions:", lostCharIdx.join(","));

/* 组装 base64 → 字节；损失的低 4 位先补 0 */
const lostSet = new Set(lostCharIdx);
const alpha = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const vals = chars.map(c => alpha.indexOf(String.fromCharCode(c)));
const out = Buffer.alloc(Math.floor(vals.length / 4) * 3);
for (let i = 0; i < out.length; i++) {
  const q = i * 4 / 3 | 0;
  const g = vals.slice(q, q + 4);
  out[i] = (g[0] << 2) | (g[1] >> 4);
  if (i % 3 !== 2) out[i + 1] = ((g[1] & 15) << 4) | (g[2] >> 2);
  if (i % 3 !== 0) out[i + 2] = ((g[2] & 3) << 6) | g[3];
}
try {
  const d = zlib.gunzipSync(out);
  console.log("gunzip OK len", d.length, "rowCount", JSON.parse(d.toString("utf8")).rowCount);
} catch (e) {
  console.log("gunzip 失败（预期，需枚举丢失的 4 位）:", e.message);
}
console.log("lost count:", lostSet.size);
