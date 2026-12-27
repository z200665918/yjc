/* 修复因「base64 分片未按 4 字符对齐」而损坏的历史快照分片。
   ── 损坏成因 ────────────────────────────────────────────────
   旧版上传用 size = Math.round(1.6*1024*1024) = 1677722 字符切分 base64 文本
   （1677722 ≢ 0 mod 4），服务端对每片独立 base64 解码：
     · 偶数片起点字符下标 ≡ 0 (mod 4) → 解出的字节与原字节流对齐；
     · 奇数片起点字符下标 ≡ 2 (mod 4) → 整片按半字节错位（高低位互换）。
   每片首尾各丢失 1 个半字节 → 每个奇数片对应 2 处共 8 bit 未知。
   ── 还原方式 ────────────────────────────────────────────────
   偶数片字节直接使用；奇数片按 D[j] 与 D[j+1] 交叉拼回原字节；
   奇数片首字节的高 4 位、片尾字节的低 4 位未知，各 16 种取值，
   用「deflate 解压推进量」反馈逐个穷举（已由 scripts/verify-repair.js 验证可逐字节还原）。
   用法：node --experimental-default-type=module scripts/repair-snapshot.js <快照前缀> [--write]
          例：node scripts/repair-snapshot.js data/store/tongren/order-check/20261226_164026 */
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

const target = process.argv[2];
const WRITE = process.argv.includes("--write");
if (!target) { console.error("用法：node scripts/repair-snapshot.js <快照前缀> [--write]"); process.exit(1); }

const idx = JSON.parse(fs.readFileSync(`${target}.json`, "utf8"));
const n = idx._snapshotGzipParts || idx._snapshotParts;
if (!n) { console.error("该快照不是分片格式"); process.exit(1); }
const parts = [];
for (let i = 0; i < n; i++) {
  const f = `${target}.p${i}.gz`;
  if (!fs.existsSync(f)) { console.error(`分片缺失：${f}`); process.exit(1); }
  parts.push(fs.readFileSync(f));
}

/* ── 1. 还原字节流（奇偶片分别处理），记录未知半字节 ── */
const out = [];
const unknown = [];
for (let i = 0; i < n; i++) {
  const p = parts[i];
  if (i % 2 === 0) { out.push(p); continue; }
  const L = p.length;
  const x = out.reduce((s, b) => s + b.length, 0);
  const head = Buffer.alloc(L + 1);
  head[0] = p[0] >> 4;                                  /* 高 4 位丢失 */
  for (let j = 1; j < L; j++) head[j] = ((p[j - 1] & 0x0F) << 4) | (p[j] >> 4);
  head[L] = (p[L - 1] & 0x0F) << 4;                     /* 低 4 位丢失 */
  unknown.push({ pos: x, mask: 0xF0 });
  unknown.push({ pos: x + L, mask: 0x0F });
  out.push(head);
}
let raw = Buffer.concat(out);

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) { let c = i; for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1); t[i] = c >>> 0; }
  return t;
})();
function crc32(buf) { let c = 0xFFFFFFFF; for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; }

/* ── 2. 逐个穷举未知半字节：以「解压后 JSON 的解析报错位置」作为评分 ── */
function score(buf) {
  let dec;
  try { dec = zlib.inflateRawSync(buf.subarray(10, buf.length - 8)); }
  catch (e) { return { pos: -1, error: e.message }; }
  const s = dec.toString("utf8");
  try { JSON.parse(s); return { pos: s.length, ok: true }; }
  catch (e) { const m = /position (\d+)/.exec(e.message || ""); return { pos: m ? Number(m[1]) : -1, ok: false }; }
}

function applyNibble(buf, u, v) {
  const c = Buffer.from(buf);
  c[u.pos] = u.mask === 0xF0 ? ((c[u.pos] & 0x0F) | (v << 4)) : ((c[u.pos] & 0xF0) | v);
  return c;
}

for (let pass = 0; pass < 3; pass++) {
  let changed = false;
  for (const u of unknown) {
    let best = { v: (raw[u.pos] & u.mask) === 0xF0 ? (raw[u.pos] >> 4) : (raw[u.pos] & 0x0F), pos: -1 };
    for (let v = 0; v < 16; v++) {
      const s = score(applyNibble(raw, u, v));
      if (s.pos > best.pos) best = { v, pos: s.pos };
      if (s.ok) break;
    }
    const cur = u.mask === 0xF0 ? (raw[u.pos] >> 4) : (raw[u.pos] & 0x0F);
    if (best.v !== cur) { raw = applyNibble(raw, u, best.v); changed = true; }
    console.log(`  [第 ${pass + 1} 轮] 半字节 @${u.pos}(${u.mask === 0xF0 ? "高" : "低"}) → 0x${best.v.toString(16)}（JSON 解析推进到 ${best.pos} 字节）`);
  }
  const s = score(raw);
  if (s.ok) { console.log("  JSON 已完整可解析"); break; }
  if (!changed) break;
}

/* ── 3. 按 deflate 实际长度重建 gzip 尾部（CRC32 + ISIZE）── */
function consumedOf(buf) {
  return new Promise(resolve => {
    const inf = zlib.createInflateRaw();
    let produced = 0, done = false;
    inf.on("data", d => { produced += d.length; });
    inf.on("error", e => { if (!done) { done = true; resolve({ consumed: inf.bytesWritten, produced, error: e.message }); } });
    inf.on("end", () => { if (!done) { done = true; resolve({ consumed: inf.bytesWritten, produced, error: "" }); } });
    try { inf.write(buf); inf.end(); } catch (e) { if (!done) { done = true; resolve({ consumed: 0, produced, error: String(e.message || e) }); } }
  });
}
const bodyAll = raw.subarray(10);
const used = await consumedOf(bodyAll);
const body = bodyAll.subarray(0, used.consumed);
let dec;
try { dec = zlib.inflateRawSync(body); }
catch (e) { console.error("修复失败：解压报错", e.message); process.exit(1); }
const tail = Buffer.alloc(8);
tail.writeUInt32LE(crc32(dec), 0);
tail.writeUInt32LE(dec.length >>> 0, 4);
const fixed = Buffer.concat([raw.subarray(0, 10), body, tail]);

let gz;
try { gz = zlib.gunzipSync(fixed); }
catch (e) { console.error("修复失败：", e.message); process.exit(1); }
let obj;
try { obj = JSON.parse(gz.toString("utf8")); }
catch (e) { console.error("解压成功但 JSON 解析失败：", e.message); process.exit(1); }

const sheets = Object.keys(obj.sheets || {});
const rows = sheets.reduce((s, k) => s + (Array.isArray(obj.sheets[k]) ? obj.sheets[k].length : 0), 0);
console.log(`修复成功：${path.basename(target)}`);
console.log(`  还原 ${fixed.length} 字节 · 解压后 ${gz.length} 字节 · 工作表 ${sheets.length} 个 · 数据行 ${rows}`);
console.log(`  工作表：${sheets.slice(0, 12).join("、")}${sheets.length > 12 ? " …" : ""}`);
console.log(`  模块：${obj.module || ""} · 文件：${obj.filename || ""}`);

if (WRITE) {
  const gzOut = zlib.gzipSync(gz, { level: 6 });
  fs.writeFileSync(`${target}.json`, JSON.stringify({ ...idx, _snapshotGzipParts: 1, _blobGzip: true }), "utf8");
  fs.writeFileSync(`${target}.p0.gz`, gzOut);
  for (let i = 1; i < n; i++) { const f = `${target}.p${i}.gz`; if (fs.existsSync(f)) fs.unlinkSync(f); }
  console.log(`  已写回单分片 gzip：${target}.p0.gz（${gzOut.length} 字节）`);
}
