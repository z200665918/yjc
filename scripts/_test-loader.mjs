/* 测试用 ESM 加载器：把云函数源码载入并导出内部函数，@edgeone/pages-blob 用内存 mock 替换 */
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const store = globalThis.__TEST_STORE__ || new Map();
globalThis.__TEST_STORE__ = store;

const CF = path.join(process.cwd(), "cloud-functions", "api");
const tmpDir = path.join(process.cwd(), "scripts", ".tmp");
fs.mkdirSync(tmpDir, { recursive: true });

const mockSrc = `
const S = globalThis.__TEST_STORE__;
const dec = new TextDecoder("utf-8");
const buf = v => Buffer.isBuffer(v) ? v : Buffer.from(typeof v === "string" ? v : JSON.stringify(v), "utf8");
export function getStore() {
  return {
    /* 复现 @edgeone/pages-blob 0.0.21：get() 默认 type="text"，二进制会经 UTF-8 解码而损坏 */
    async get(key, opts) {
      if (!S.has(key)) return null;
      const b = buf(S.get(key));
      if (opts && opts.type === "arrayBuffer") return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
      return dec.decode(b);
    },
    async set(key, val) { S.set(key, buf(val)); },
    async put(key, val) { S.set(key, buf(val)); },
    async delete(key) { S.delete(key); },
    async createUploadUrl(key) { return { url: "mock://" + key, key }; }
  };
}
export default { getStore };
`;
const mockPath = path.join(tmpDir, "blob-mock.mjs");
fs.writeFileSync(mockPath, mockSrc);

/* 云函数入口在 scripts/.tmp 下运行，需同步最新 _warehouse.js，避免测试命中旧副本 */
fs.copyFileSync(path.join(CF, "_warehouse.js"), path.join(tmpDir, "_warehouse.js"));

let src = fs.readFileSync(path.join(CF, "[[default]].js"), "utf8")
  .replace(/from\s+(["'])\.\/([A-Za-z0-9_.-]*_generated\.js)\1/g, (_, q, f) => { const m = path.join(tmpDir, f); if (!fs.existsSync(m)) fs.writeFileSync(m, "export default new Proxy(function(){}, { get: () => undefined, apply: () => undefined });\nexport const seedData = {};\n"); return `from ${JSON.stringify(pathToFileURL(m).href)}`; })
  .replace(/import\(\s*["']@edgeone\/pages-blob["']\s*\)/g, `import(${JSON.stringify(pathToFileURL(mockPath).href)})`);
// 动态 import 的 generated 文件：直接按真实路径重写
src = src.replace(/await import\(\s*(["'])\.\/([^"']*generated\.js)\1\s*\)/g, (_, q, f) => `await import(${JSON.stringify(pathToFileURL(path.join(CF, f)).href)})`);
src += `\nexport { processBlobStaging, commitManifest, verifyCurrent, loadManifest, getDataStore, invalidateManifest, processStaging, handleUpload, handleBlobCommit, handleUploadChunk, ghGetFile, onRequest, warehouseData };\n`;

const entryPath = path.join(tmpDir, "cf-entry.mjs");
fs.writeFileSync(path.join(tmpDir, "_seed.generated.mock.mjs"), "export default new Proxy(function(){}, { get: () => undefined, apply: () => undefined });\n");
fs.writeFileSync(entryPath, src);
const api = await import(pathToFileURL(entryPath).href + "?t=" + Date.now());
export { api };
