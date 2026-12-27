#!/usr/bin/env node
/**
 * yellow-clean.js —— 把 index.html 里残留的冷色 / 绿色 / 深色块统一换成“淡雅黄”体系
 * 用法：node scripts/yellow-clean.js [index.html]   （默认原地修改）
 * 幂等：可重复执行，已替换过的值不会被二次处理。
 */
const fs = require('fs');
const file = process.argv[2] || 'index.html';
let s = fs.readFileSync(file, 'utf8');

/* ---------- 1. 精确色值映射（大写/小写都匹配） ---------- */
const map = {
  // 深绿文字 / 深绿底 → 暖褐
  '2f4030': '43341C', '1c4034': '43341C', '14342a': '3B2D18',
  // 亮绿（霓虹绿）→ 琥珀金
  '2ee6a6': 'D9A62B', '8fbf4a': 'A98F3F', '9db85c': 'A98F3F',
  // 旧的淡绿玻璃 / 淡绿底 → 米黄
  'f7fae9': 'FDF9EC', 'f0f6e0': 'FBF4DE', 'f4f8ee': 'FCF8EF',
  'e4f1e8': 'F1E8CF', 'e8f6ee': 'F3EBD6', 'eaf4f0': 'F2EBDA',
  'f2f7f3': 'FAF7F0', 'f3f7f5': 'FAF7F0', 'f4f6f2': 'FAF7F0',
  'f1f4ef': 'FAF6EC', 'f6f7f3': 'FAF7F0', 'dee3e6': 'E6DFCB',
  'f1f3ee': 'FAF6EC', 'd2e8da': 'E7DDBE', 'd5e8d8': 'E7DDBE',
  // 大面积深色“重点卡片”→ 淡雅金（浅底 + 金边 + 深金字）
  '111b38': 'FBF4DE', '0a1024': 'F7EED3', '080e20': 'F7EED3',
  '101a36': 'FBF4DE', '0c1230': 'F7EED3',
  // 冷紫 / 冷蓝点缀 → 暖金 / 暖褐
  '9b6ef3': 'C79A3C', '5b7cf6': 'B48A1E', '4d7cfe': 'B48A1E',
  '5070c0': 'A98528', '3a4d80': '6E5A30', '1a2450': 'FBF4DE',
  '7a8699': '8A7A55', '465056': '5C4E33', '6f787e': '7A6B4A',
  '8c988f': '94825C', 'eceff1': 'F1EADC', 'e3e8eb': 'EFE7D6',
  'dde4e8': 'E8DFC9', 'cdd6da': 'E2D8BE', 'cdd5d9': 'E2D8BE',
  'e9edf0': 'EFE8D6', 'e0e6ea': 'E8DFC9',
};
const reHex = /#([0-9a-fA-F]{6})\b/g;
s = s.replace(reHex, (m, h) => {
  const k = h.toLowerCase();
  return map[k] ? '#' + map[k] : m;
});
// 3 位短写
s = s.replace(/#\b([0-9a-fA-F])\1([0-9a-fA-F])\2([0-9a-fA-F])\3\b/g, (m, r, g, b) => {
  const k = (r + r + g + g + b + b).toLowerCase();
  return map[k] ? '#' + map[k] : m;
});

/* ---------- 2. rgb()/rgba() 整体映射（数值不区分大小写） ---------- */
const rgbMap = [
  [/rgba?\(\s*8\s*,\s*14\s*,\s*32\s*(,[^)]*)?\)/g, 'rgba(243,236,214$1)'],
  [/rgba?\(\s*3\s*,\s*7\s*,\s*18\s*(,[^)]*)?\)/g, 'rgba(240,231,205$1)'],
  [/rgba?\(\s*17\s*,\s*27\s*,\s*56\s*(,[^)]*)?\)/g, 'rgba(251,244,222$1)'],
  [/rgba?\(\s*10\s*,\s*16\s*,\s*36\s*(,[^)]*)?\)/g, 'rgba(247,238,211$1)'],
  [/rgba?\(\s*46\s*,\s*230\s*,\s*166\s*(,[^)]*)?\)/g, 'rgba(217,166,43$1)'],
  [/rgba?\(\s*80\s*,\s*220\s*,\s*255\s*(,[^)]*)?\)/g, 'rgba(180,138,30$1)'],
  [/rgba?\(\s*77\s*,\s*124\s*,\s*254\s*(,[^)]*)?\)/g, 'rgba(180,138,30$1)'],
  [/rgba?\(\s*143\s*,\s*181\s*,\s*94\s*(,[^)]*)?\)/g, 'rgba(169,143,63$1)'],
  [/rgba?\(\s*160\s*,\s*107\s*,\s*255\s*(,[^)]*)?\)/g, 'rgba(199,154,60$1)'],
  [/rgba?\(\s*94\s*,\s*124\s*,\s*190\s*(,[^)]*)?\)/g, 'rgba(169,143,63$1)'],
  [/rgba?\(\s*140\s*,\s*170\s*,\s*230\s*(,[^)]*)?\)/g, 'rgba(169,143,63$1)'],
  [/rgba?\(\s*120\s*,\s*145\s*,\s*130\s*(,[^)]*)?\)/g, 'rgba(138,122,85$1)'],
  [/rgba?\(\s*88\s*,\s*120\s*,\s*100\s*(,[^)]*)?\)/g, 'rgba(138,122,85$1)'],
  [/rgba?\(\s*79\s*,\s*105\s*,\s*62\s*(,[^)]*)?\)/g, 'rgba(138,122,85$1)'],
  [/rgba?\(\s*28\s*,\s*64\s*,\s*52\s*(,[^)]*)?\)/g, 'rgba(120,98,58$1)'],
  [/rgba?\(\s*47\s*,\s*122\s*,\s*87\s*(,[^)]*)?\)/g, 'rgba(160,122,40$1)'],
  [/rgba?\(\s*210\s*,\s*224\s*,\s*216\s*(,[^)]*)?\)/g, 'rgba(224,214,185$1)'],
  [/rgba?\(\s*222\s*,\s*235\s*,\s*198\s*(,[^)]*)?\)/g, 'rgba(233,222,193$1)'],
  [/rgba?\(\s*236\s*,\s*244\s*,\s*218\s*(,[^)]*)?\)/g, 'rgba(243,236,214$1)'],
  [/rgba?\(\s*240\s*,\s*246\s*,\s*224\s*(,[^)]*)?\)/g, 'rgba(246,239,219$1)'],
  [/rgba?\(\s*247\s*,\s*250\s*,\s*233\s*(,[^)]*)?\)/g, 'rgba(253,249,236$1)'],
];
rgbMap.forEach(([re, to]) => { s = s.replace(re, to); });

/* ---------- 3. JS 里的背景渐变：深色大厅 → 淡雅金（浅底深字） ---------- */
s = s.replace(/linear-gradient\(145deg,\s*#6E4C0C,\s*#543809\)/g,
  'linear-gradient(150deg,#FBF1D6,#F3E4BE)');

fs.writeFileSync(file, s);
console.log('yellow-clean done:', file);
