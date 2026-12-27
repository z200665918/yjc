/* 打包整个项目为「铜仁云聚仓配送计划看板.zip」，供 http://localhost:3004/ 下载。
   包含：源码、data/、dist/、lib/、exports/、scripts/、.github/ 与入口文件；
   排除：node_modules/、.git/、scripts/.tmp/（临时诊断副本）与本压缩包自身。
   用法：node scripts/package-zip.js */
const fs = require("node:fs");
const path = require("node:path");
const { zipFiles } = require("../lib/zip.js");

const ROOT = path.join(__dirname, "..");
const OUT = path.join(ROOT, "铜仁云聚仓配送计划看板.zip");
const SKIP_DIRS = new Set(["node_modules", ".git", ".tmp", ".vscode", ".idea"]);
const SKIP_FILES = new Set([path.basename(OUT)]);

function walk(dir, rel = "") {
  const out = [];
  for (const name of fs.readdirSync(dir)) {
    if (SKIP_FILES.has(name)) continue;
    const abs = path.join(dir, name);
    const relPath = rel ? rel + "\\" + name : name;
    const st = fs.statSync(abs);
    if (st.isDirectory()) {
      if (SKIP_DIRS.has(name)) continue;
      out.push(...walk(abs, relPath));
    } else if (st.isFile()) {
      out.push({ name: relPath, abs, size: st.size });
    }
  }
  return out;
}

const files = walk(ROOT).sort((a, b) => a.name.localeCompare(b.name, "zh-CN"));
const payload = files.map(f => ({ name: f.name, data: fs.readFileSync(f.abs) }));
const buf = zipFiles(payload);
fs.writeFileSync(OUT, buf);
console.log(`打包完成：${path.basename(OUT)} · ${files.length} 个文件 · ${(buf.length / 1048576).toFixed(1)} MB`);
