/* 用已知完好的快照模拟「base64 非 4 对齐切片」损坏，验证 repair-snapshot.js 的还原算法。
   步骤：完好的 gzip 字节 → base64 → 按 C=1677722 字符切片 → 每片独立 base64 解码
        （等价于旧版上传服务端的处理）→ 用还原算法拼回 → 与原始 gzip 逐字节比对。
   用法：node --experimental-default-type=module scripts/verify-repair.js [完好的快照json] */
import fs from "node:fs";
import zlib from "node:zlib";

const src = process.argv[2] || "data/store/tongren/goods-summary/20261226_141242.json";
const C = 1677722;

/* 1. 造一份可复现的 gzip（模拟上传快照内容）；源文件太小时补足随机数据以产生多个分片 */
const raw0 = fs.readFileSync(src);
let gz = zlib.gzipSync(raw0, { level: 6 });
if (gz.length < 6 * 1024 * 1024) {
  const need = 6 * 1024 * 1024 - gz.length + 1024;
  const rnd = Buffer.alloc(need);
  let seed = 20261227 >>> 0;
  for (let i = 0; i < need; i++) {
    seed ^= seed << 13; seed >>>= 0; seed ^= seed >>> 17; seed ^= seed << 5; seed >>>= 0;
    rnd[i] = (seed >>> 24) & 0xFF;
  }
  gz = zlib.gzipSync(Buffer.concat([raw0, rnd]), { level: 6 });
}

/* 2. base64 → 按 C 切片 → 每片独立解码（复现损坏） */
const b64 = gz.toString("base64");
const parts = [];
for (let i = 0; i * C < b64.length; i++) {
  const slice = b64.slice(i * C, (i + 1) * C);
  parts.push(Buffer.from(slice, "base64"));   /* 非 4 对齐切片 → 末字符低 4 位丢失 */
}
console.log(`原始 gzip ${gz.length} 字节 · base64 ${b64.length} 字符 · 切成 ${parts.length} 片`);
parts.forEach((p, i) => console.log(`  片 ${i}：${p.length} 字节`));

/* 3. 还原算法（与 repair-snapshot.js 一致） */
const out = [];
const unknown = [];
for (let i = 0; i < parts.length; i++) {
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
console.log(`还原后 ${raw.length} 字节（原 ${gz.length}）· 未知半字节：${unknown.map(u => `${u.pos}(${u.mask === 0xF0 ? "高" : "低"})`).join(", ")}`);

/* 4. 逐字节比对：定位所有差异位置 */
let diffs = [];
for (let i = 0; i < Math.max(raw.length, gz.length); i++) {
  if (raw[i] !== gz[i]) { diffs.push(i); if (diffs.length > 40) break; }
}
console.log(`差异字节数（>40 则截断）：${diffs.length}`);
console.log(`  前若干差异位置：${diffs.slice(0, 12).join(", ")}`);
console.log(`  差异是否都落在未知半字节处：${diffs.every(p => unknown.some(u => u.pos === p))}`);

/* 5. 用「未知半字节穷举」验证可完全还原 */
let fixed = Buffer.from(raw);
for (const u of unknown) {
  const orig = gz[u.pos];
  let found = -1;
  for (let v = 0; v < 16; v++) {
    const cand = Buffer.from(fixed);
    cand[u.pos] = (cand[u.pos] & ~u.mask) | (u.mask === 0xF0 ? (v << 4) : v);
    if (cand[u.pos] === orig) { found = v; fixed = cand; break; }
  }
  console.log(`  位置 ${u.pos} 期望值 0x${orig.toString(16)} → 穷举命中 0x${found.toString(16)}`);
}
console.log(`穷举后与原始 gzip 完全一致：${Buffer.compare(fixed, gz) === 0}`);
