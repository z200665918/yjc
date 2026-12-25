/* XLSX 工作表级热替换：仅替换指定 Sheet 的 XML，其余 Sheet（含数十万行大表）
   直接复制原始压缩字节，不解析、不重新压缩。用于导入轻量模板时保留权威工作簿中的
   大仓库存 / 销售明细 / 配送明细 / 门店库存等大表，避免整本 50MB 读写与内存峰值。
   依赖仅 node:zlib + xlsx，无第三方 ZIP 库。 */
const fs = require("node:fs");
const zlib = require("node:zlib");
const XLSX = require("xlsx");

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}

function readZip(buf) {
  const entries = new Map();
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error("无效的 XLSX 文件：缺少 ZIP 目录尾");
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error("无效的 XLSX 文件：ZIP 目录损坏");
    const method = buf.readUInt16LE(p + 10);
    const crc = buf.readUInt32LE(p + 16);
    const size = buf.readUInt32LE(p + 20);
    const usize = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localOff = buf.readUInt32LE(p + 42);
    const name = buf.toString("utf8", p + 46, p + 46 + nameLen);
    const lNameLen = buf.readUInt16LE(localOff + 26);
    const lExtraLen = buf.readUInt16LE(localOff + 28);
    const start = localOff + 30 + lNameLen + lExtraLen;
    entries.set(name, { raw: buf.subarray(start, start + size), method, crc, size, usize });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

function inflate(entry) {
  if (!entry) return Buffer.alloc(0);
  return entry.method === 8 ? zlib.inflateRawSync(entry.raw) : Buffer.from(entry.raw);
}

function xmlAttr(tag, attr) {
  const m = String(tag).match(new RegExp(`\\b${attr}="([^"]*)"`));
  return m ? m[1].replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">") : "";
}

function sheetPathMap(entries) {
  const wbXml = inflate(entries.get("xl/workbook.xml")).toString("utf8");
  const relsXml = inflate(entries.get("xl/_rels/workbook.xml.rels")).toString("utf8");
  const rels = new Map();
  for (const m of relsXml.matchAll(/<Relationship\b[^>]*\/>/g)) {
    const tag = m[0];
    if (!/relationships\/worksheet"/.test(tag)) continue;
    rels.set(xmlAttr(tag, "Id"), xmlAttr(tag, "Target"));
  }
  const map = new Map();
  for (const m of wbXml.matchAll(/<sheet\b[^>]*\/>/g)) {
    const tag = m[0];
    const name = xmlAttr(tag, "name");
    const target = rels.get(xmlAttr(tag, "r:id"));
    if (!name || !target) continue;
    const clean = target.replace(/^\//, "").replace(/^xl\//, "");
    map.set(name, clean.startsWith("xl/") ? clean : "xl/" + clean);
  }
  return map;
}

function writeZip(entries) {
  const chunks = [], central = [];
  const now = new Date();
  const dt = ((now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1)) & 0xFFFF;
  const dd = (((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate()) & 0xFFFF;
  let offset = 0;
  for (const [name, entry] of entries) {
    const nameBuf = Buffer.from(name, "utf8");
    const flag = 0x0800;
    const { raw, method, crc, size, usize } = entry;
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4); lh.writeUInt16LE(flag, 6); lh.writeUInt16LE(method, 8);
    lh.writeUInt16LE(dt, 10); lh.writeUInt16LE(dd, 12);
    lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(size, 18); lh.writeUInt32LE(usize, 22);
    lh.writeUInt16LE(nameBuf.length, 26); lh.writeUInt16LE(0, 28);
    chunks.push(lh, nameBuf, raw);

    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(flag, 8); ch.writeUInt16LE(method, 10);
    ch.writeUInt16LE(dt, 12); ch.writeUInt16LE(dd, 14);
    ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(size, 20); ch.writeUInt32LE(usize, 24);
    ch.writeUInt16LE(nameBuf.length, 28); ch.writeUInt16LE(0, 30); ch.writeUInt16LE(0, 32);
    ch.writeUInt16LE(0, 34); ch.writeUInt16LE(0, 36); ch.writeUInt32LE(0, 38);
    ch.writeUInt32LE(offset, 42);
    central.push(ch, nameBuf);
    offset += lh.length + nameBuf.length + size;
  }
  const centralBuf = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4); eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.size, 8); eocd.writeUInt16LE(entries.size, 10);
  eocd.writeUInt32LE(centralBuf.length, 12); eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...chunks, centralBuf, eocd]);
}

function patchWorkbook(targetFile, patchWb, sheetNames) {
  const entries = readZip(fs.readFileSync(targetFile));
  const targetMap = sheetPathMap(entries);
  const patchEntries = readZip(XLSX.write(patchWb, { bookType: "xlsx", type: "buffer" }));
  const patchMap = sheetPathMap(patchEntries);
  for (const name of sheetNames) {
    const targetPath = targetMap.get(name);
    const patchPath = patchMap.get(name);
    if (!targetPath || !patchPath) throw new Error(`热替换失败：找不到 Sheet「${name}」`);
    entries.set(targetPath, patchEntries.get(patchPath));
  }
  return writeZip(entries);
}

module.exports = { readZip, inflate, sheetPathMap, writeZip, patchWorkbook, crc32 };
