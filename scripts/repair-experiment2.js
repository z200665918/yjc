/* 实验2：尝试从错位 base64 分片中还原 gzip 字节流
   上传时按 C=1677722 字符（≡2 mod 4）切片并各自独立 base64 解码，
   导致每个分片边界丢失 4 bit（末字符低 4 位）。其余字符可精确还原。 */
import fs from "node:fs";
import zlib from "node:zlib";

const base = process.argv[2] || "data/store/tongren/order-check/20261226_164026";
const idx = JSON.parse(fs.readFileSync(base + ".json", "utf8"));
const n = idx._snapshotGzipParts;
const parts = [];
for (let i = 0; i < n; i++) parts.push(fs.readFileSync(`${base}.p${i}.gz`));

const alpha = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const A = alpha.split("").map(c => c.charCodeAt(0));

/* 每片重编码 → 还原原始字符（值），并标出边界未知的 4 bit */
const charStream = [];     // 每元素为 {v: 6bit值, unk: bool}
parts.forEach((p, i) => {
  const b64 = p.toString("base64").replace(/=+$/, "");
  for (let k = 0; k < b64.length; k++) {
    const last = k === b64.length - 1;
    /* 末字符：解码时只有高 4 位可信（低 4 位是填充丢的） */
    const v = A[b64.charCodeAt(k)];
    charStream.push({ v, unk: last && i < n - 1 });
  }
});
const unkPos = charStream.map((c, i) => c.unk ? i : -1).filter(i => i >= 0);
console.log("chars:", charStream.length, "unknown-4bit positions:", unkPos.join(","));

/* 字符流 → 字节（6bit 组装） */
function charsToBytes(stream, patch) {
  const vals = stream.map((c, i) => (c.unk && patch && patch.has(i)) ? patch.get(i) : c.v);
  const out = Buffer.alloc(Math.floor(vals.length / 4) * 3);
  for (let i = 0; i < out.length; i++) {
    const q = (i / 3 | 0) * 4;
    const g = vals.slice(q, q + 4);
    out[i] = (g[0] << 2) | (g[1] >> 4);
    if (i % 3 !== 2) out[i + 1] = ((g[1] & 15) << 4) | (g[2] >> 2);
    if (i % 3 !== 0) out[i + 2] = ((g[2] & 3) << 6) | g[3];
  }
  return out;
}

const base0 = charsToBytes(charStream, null);
try { zlib.gunzipSync(base0); console.log("直接解压成功（无需补丁）"); }
catch (e) { console.log("直接解压失败:", e.message); }

/* 逐边界枚举 4 bit，用增量 inflate 剪枝 */
function tryRepair() {
  const unkVals = unkPos.map(() => 0);
  const results = [];
  function inflateOk(bytes) {
    try { zlib.gunzipSync(bytes); return true; } catch (_) { return false; }
  }
  /* 简化：对每个边界独立尝试 16 种，观察错误是否变化（错误信息随错位不同而不同） */
  for (let b = 0; b < unkPos.length; b++) {
    const set = new Set();
    for (let t = 0; t < 16; t++) {
      const patch = new Map();
      for (let k = 0; k <= b; k++) patch.set(unkPos[k], (unkVals[k] & 12) | t);
      const bytes = charsToBytes(charStream, patch);
      let err = "";
      try { zlib.gunzipSync(bytes); err = "OK"; }
      catch (e) { err = e.message; }
      set.add(err);
    }
    console.log(`boundary ${b} (pos ${unkPos[b]}): distinct errors = ${[...set].join(" | ")}`);
    if (set.size === 1) { console.log("→ 该边界不影响错误类型，可能已定位"); break; }
  }
}
tryRepair();
