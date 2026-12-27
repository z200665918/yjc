/* 超大工作表流式解析：处理「SheetJS 读不出数据」的大体积 xlsx。
   ── 背景 ────────────────────────────────────────────────────
   部分 ERP 导出的 xlsx（如「全区库存查询-商品库存」）虽然写有真实数据，
   但工作表的 <dimension ref="A1"/> 是错的（应为 A1:xx），SheetJS 以 dimension
   为准直接判定「空表」；同时该表的 sheetN.xml 展开后可达数百 MB，
   整表读成字符串会触发 JS 单字符串上限（≈512MB）而整体失败。
   ── 方案 ────────────────────────────────────────────────────
   直接读 zip 中央目录 → 逐块 inflate 工作表 XML → 用正则流式提取 <row>/<c>，
   支持 inlineStr / 共享字符串 / 数字 / 布尔，内存占用与表体积无关。
   仅在 SheetJS 解析结果为 0 行时启用。 */
import zlib from "node:zlib";

/* ── 最小 zip 读取：中央目录 → 条目定位 ── */
function zipEntries(buf) {
  let end = buf.length - 22;
  while (end > 0 && buf.readUInt32LE(end) !== 0x06054b50) end--;
  if (end <= 0) return [];
  const count = buf.readUInt16LE(end + 10);
  let p = buf.readUInt32LE(end + 16);
  const out = [];
  for (let i = 0; i < count; i++) {
    if (p + 46 > buf.length) break;
    const method = buf.readUInt16LE(p + 10);
    const csize = buf.readUInt32LE(p + 20);
    const usize = buf.readUInt32LE(p + 24);
    const nLen = buf.readUInt16LE(p + 28);
    const eLen = buf.readUInt16LE(p + 30);
    const cLen = buf.readUInt16LE(p + 32);
    const lho = buf.readUInt32LE(p + 42);
    const name = buf.toString("utf8", p + 46, p + 46 + nLen);
    out.push({ name, method, csize, usize, lho });
    p += 46 + nLen + eLen + cLen;
  }
  return out;
}
/* 只解压工作表开头若干字节（避免整表膨胀） */
function inflateHead(buf, entry, max = 8192) {
  try {
    const lnLen = buf.readUInt16LE(entry.lho + 26);
    const leLen = buf.readUInt16LE(entry.lho + 28);
    const start = entry.lho + 30 + lnLen + leLen;
    const raw = buf.subarray(start, start + Math.min(entry.csize, max * 6));
    const out = zlib.inflateRawSync(raw, { finishFlush: zlib.constants.Z_SYNC_FLUSH });
    return out.toString("utf8").slice(0, max);
  } catch (_) { return ""; }
}
function zipEntryStream(buf, entry) {
  const lnLen = buf.readUInt16LE(entry.lho + 26);
  const leLen = buf.readUInt16LE(entry.lho + 28);
  const start = entry.lho + 30 + lnLen + leLen;
  const raw = buf.subarray(start, start + entry.csize);
  if (entry.method !== 8) return null;
  return zlib.createInflateRaw();
}
function unzipEntry(buf, entry) {
  const lnLen = buf.readUInt16LE(entry.lho + 26);
  const leLen = buf.readUInt16LE(entry.lho + 28);
  const start = entry.lho + 30 + lnLen + leLen;
  const raw = buf.subarray(start, start + entry.csize);
  return entry.method === 8 ? zlib.inflateRawSync(raw) : Buffer.from(raw);
}
function decodeXmlText(s) {
  return s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'").replace(/&#(\d+);/g, (_, d) => String.fromCharCode(Number(d)))
    .replace(/&amp;/g, "&");
}
function colIndex(ref) {
  const m = /^([A-Z]+)/.exec(ref || "");
  if (!m) return -1;
  let n = 0;
  for (const ch of m[1]) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

/* ── 共享字符串表（可选） ── */
function readSharedStrings(buf, entries) {
  const e = entries.find(x => x.name === "xl/sharedStrings.xml");
  if (!e) return [];
  const xml = unzipEntry(buf, e).toString("utf8");
  const out = [];
  const re = /<si>([\s\S]*?)<\/si>/g;
  let m;
  while ((m = re.exec(xml))) {
    const texts = [];
    const tre = /<t[^>]*>([\s\S]*?)<\/t>/g;
    let tm;
    while ((tm = tre.exec(m[1]))) texts.push(decodeXmlText(tm[1]));
    out.push(texts.join(""));
  }
  return out;
}

/* ── 工作簿结构：工作表名与 rId → sheetN.xml ── */
function readWorkbookMap(buf, entries) {
  const wb = entries.find(x => x.name === "xl/workbook.xml");
  const rels = entries.find(x => x.name === "xl/_rels/workbook.xml.rels");
  if (!wb || !rels) return [];
  const relXml = unzipEntry(buf, rels).toString("utf8");
  const relMap = new Map();
  const relRe = /<Relationship[^>]*Id="([^"]+)"[^>]*Target="([^"]+)"/g;
  let rm;
  while ((rm = relRe.exec(relXml))) relMap.set(rm[1], rm[2]);
  const wbXml = unzipEntry(buf, wb).toString("utf8");
  const out = [];
  const shRe = /<sheet[^>]*name="([^"]*)"[^>]*r:id="([^"]*)"[^>]*\/?>/g;
  let sm;
  while ((sm = shRe.exec(wbXml))) {
    const target = relMap.get(sm[2]) || "";
    const file = target.startsWith("/") ? target.slice(1) : (target.startsWith("xl/") ? target : "xl/" + target);
    out.push({ name: decodeXmlText(sm[1]), file });
  }
  return out;
}

/* ── 流式解析单个工作表 XML；传入 onRow 时逐行回调（不驻留整表） ── */
function parseSheetXmlStream(buf, entry, shared, onRow) {
  const inf = zipEntryStream(buf, entry);
  if (!inf) throw new Error("工作表压缩方式不支持");
  const lnLen = buf.readUInt16LE(entry.lho + 26);
  const leLen = buf.readUInt16LE(entry.lho + 28);
  const start = entry.lho + 30 + lnLen + leLen;
  const raw = buf.subarray(start, start + entry.csize);

  const rows = [];
  let carry = "";
  const cellRe = /<c([^>]*)(?:\/>|>([\s\S]*?)<\/c>)/g;
  const rowRe = /<row([^>]*)>([\s\S]*?)<\/row>/g;
  let rowBuf = null;
  let pending = Promise.resolve();

  const flushRow = () => {
    if (!rowBuf) return;
    const cells = [];
    let m;
    cellRe.lastIndex = 0;
    while ((m = cellRe.exec(rowBuf))) {
      const attrs = m[1] || "";
      const body = m[2] || "";
      const refM = /r="([A-Z]+\d+)"/.exec(attrs);
      const idx = refM ? colIndex(refM[1]) : cells.length;
      const tM = /t="([^"]+)"/.exec(attrs);
      const type = tM ? tM[1] : "n";
      let val = "";
      if (type === "inlineStr") {
        const tm = /<t[^>]*>([\s\S]*?)<\/t>/.exec(body);
        val = tm ? decodeXmlText(tm[1]) : "";
      } else if (type === "s") {
        const vm = /<v>([\s\S]*?)<\/v>/.exec(body);
        const si = vm ? Number(vm[1]) : -1;
        val = si >= 0 && si < shared.length ? shared[si] : "";
      } else if (type === "str" || type === "e") {
        const vm = /<v>([\s\S]*?)<\/v>/.exec(body);
        val = vm ? decodeXmlText(vm[1]) : "";
      } else if (type === "b") {
        const vm = /<v>([\s\S]*?)<\/v>/.exec(body);
        val = vm && vm[1] === "1" ? "TRUE" : "FALSE";
      } else {
        const vm = /<v>([\s\S]*?)<\/v>/.exec(body);
        val = vm ? vm[1] : "";
        if (val !== "" && val !== undefined && !Number.isNaN(Number(val))) val = Number(val);
      }
      while (cells.length < idx) cells.push("");
      cells[idx] = val;
    }
    let end = cells.length;
    while (end > 0 && (cells[end - 1] === "" || cells[end - 1] === null || cells[end - 1] === undefined)) end--;
    const row = end > 0 ? (end === cells.length ? cells : cells.slice(0, end)) : null;
    rowBuf = null;
    if (!row) return;
    if (onRow) {
      const w = onRow(row);
      if (w && typeof w.then === "function") pending = pending.then(() => w);
    } else rows.push(row);
  };

  inf.on("data", chunk => {
    const s = carry + chunk.toString("utf8");
    carry = "";
    let from = 0;
    let m;
    rowRe.lastIndex = 0;
    while ((m = rowRe.exec(s))) {
      flushRow();
      rowBuf = m[2] || "";
      from = m.index + m[0].length;
    }
    carry = s.slice(from);
    if (carry.length > 8 * 1024 * 1024) carry = carry.slice(-4 * 1024 * 1024);
  });
  return new Promise((resolve, reject) => {
    inf.on("error", reject);
    inf.on("end", () => {
      if (rowBuf) flushRow();
      pending.then(() => resolve(rows), reject);
    });
    inf.end(raw);
  });
}

/* ── 对外入口：返回 { 工作表名: 二维数组 } ── */
export async function parseWorkbookSheetsStreaming(buf) {
  const entries = zipEntries(buf);
  if (!entries.length) return null;
  const shared = readSharedStrings(buf, entries);
  const sheets = readWorkbookMap(buf, entries);
  const out = {};
  for (const s of sheets) {
    const entry = entries.find(x => x.name === s.file);
    if (!entry) continue;
    const rows = await parseSheetXmlStream(buf, entry, shared);
    if (rows.length) out[s.name] = rows;
  }
  return out;
}

/* 判断工作簿是否属于「dimension 错误 + 巨表」场景：任一工作表的 dimension 只有一个单元格 */
export function looksLikeBrokenDimension(buf) {
  try {
    const entries = zipEntries(buf);
    const sheets = readWorkbookMap(buf, entries);
    for (const s of sheets) {
      const entry = entries.find(x => x.name === s.file);
      if (!entry) continue;
      const head = inflateHead(buf, entry);
      const dm = /<dimension[^>]*ref="([^"]*)"/.exec(head);
      if (dm && dm[1] && dm[1].indexOf(":") < 0) return true;
    }
    return false;
  } catch (_) { return false; }
}

/* 工作簿是否「必须走流式解析」：
   任一工作表解压后超过阈值（SheetJS 会整表读成字符串，数百 MB 时进程直接 OOM），
   或 dimension 被写成单格（SheetJS 判定为空表）。 */
export function workbookNeedsStreaming(buf, sizeLimit = 32 * 1024 * 1024) {
  try {
    const entries = zipEntries(buf);
    const sheets = readWorkbookMap(buf, entries);
    for (const s of sheets) {
      const entry = entries.find(x => x.name === s.file);
      if (!entry) continue;
      if ((entry.usize || 0) > sizeLimit) return true;
      const head = inflateHead(buf, entry);
      const dm = /<dimension[^>]*ref="([^"]*)"/.exec(head);
      if (dm && dm[1] && dm[1].indexOf(":") < 0) return true;
    }
    return false;
  } catch (_) { return false; }
}

/* ── 流式生成快照 gzip：边解析边写 JSON，避免整表驻留内存 ── */
export async function buildWorkbookSnapshotGzip(buf, meta) {
  const entries = zipEntries(buf);
  if (!entries.length) throw new Error("工作簿结构无法识别");
  const shared = readSharedStrings(buf, entries);
  const sheets = readWorkbookMap(buf, entries);
  const gz = zlib.createGzip({ level: 6 });
  const chunks = [];
  gz.on("data", c => chunks.push(c));
  const finished = new Promise((resolve, reject) => {
    gz.on("end", resolve);
    gz.on("error", reject);
  });
  /* XML 解析比压缩慢得多，直接写入即可，gzip 内部缓冲不会膨胀 */
  const write = s => { gz.write(s); };

  write(`{"warehouse":${JSON.stringify(meta.warehouse || "")},"module":${JSON.stringify(meta.module || "")},"filename":${JSON.stringify(meta.filename || "")},"sheets":{`);
  const sheetNames = [];
  let rowCount = 0, first = true;
  for (const s of sheets) {
    const entry = entries.find(x => x.name === s.file);
    if (!entry) continue;
    let sheetRows = 0, text = "";
    write(`${first ? "" : ","}${JSON.stringify(s.name)}:[`);
    first = false;
    await parseSheetXmlStream(buf, entry, shared, (row) => {
      sheetRows++;
      text += (sheetRows === 1 ? "" : ",") + JSON.stringify(row);
      if (text.length > 262144) { write(text); text = ""; }
    });
    if (text) write(text);
    write("]");
    if (sheetRows) { sheetNames.push(s.name); rowCount += sheetRows; }
  }
  write(`},"sheetNames":${JSON.stringify(sheetNames)},"rowCount":${rowCount}}`);
  gz.end();
  await finished;
  return { gz: Buffer.concat(chunks), sheetNames, rowCount };
}
