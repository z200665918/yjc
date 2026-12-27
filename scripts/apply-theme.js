/* 将 scripts/_theme-v4.css 注入 index.html 的主样式块末尾（替换上一次注入的主题） */
import fs from "node:fs";
const html0 = fs.readFileSync("index.html", "utf8");
const theme = fs.readFileSync("scripts/_theme-v4.css", "utf8");
const MARK = "/* ==== THEME V4 统一视觉系统 ==== */";
let html = html0;
const start = html.indexOf(MARK);
const end = html.indexOf("\n</style>\n</head>");
if (start < 0 || end < 0 || end < start) { console.error("未找到主题注入位置"); process.exit(1); }
html = html.slice(0, start) + MARK + "\n" + theme + html.slice(end);
fs.writeFileSync("index.html", html);
console.log("主题已更新，index.html 长度", html.length);
