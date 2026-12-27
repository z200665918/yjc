/**
 * 淡雅黄主题换肤：把页面里的绿色色值替换为同亮度、同饱和度等级的黄色/米黄色。
 * 仅替换“绿→黄”映射，不碰红/蓝/紫等其他语义色，保证达标、预警颜色含义不变。
 * 用法：node scripts/yellow-theme.js <index.html路径>
 */
const fs = require('fs');

const HEX = {
  // 深绿 → 深古铜金（标题/浅色底上的文字与渐变深端）
  '#1F6F5C': '#8A6212',
  '#143B32': '#5E3F08',
  '#244E41': '#6E4C0C',
  '#1C5A4B': '#754F0D',
  '#2F5C4C': '#7A5618',
  '#2E5A4B': '#785310',
  '#244A3D': '#6B4A0C',
  '#1D3B33': '#634308',
  '#1C3B31': '#604109',
  '#152B25': '#4A3206',
  '#1E2C26': '#4F3708',
  '#18362E': '#543809',
  // 主色绿 → 雅致琥珀金
  '#2F7A57': '#9C7415',
  '#2E8B74': '#A87C16',
  '#4F9D69': '#B48A1E',
  '#22A06B': '#BE901C',
  '#2FA35C': '#BC8E1C',
  '#2E8B6B': '#A87C16',
  // 灰绿文字 → 暖灰褐
  '#5B7158': '#7C6A45',
  '#83947B': '#8F7F5C',
  '#6E846F': '#82703F',
  '#5D6C63': '#7A6A4E',
  '#7D907A': '#8A7A55',
  '#7C917C': '#8A7A55',
  '#52705F': '#7A6535',
  '#6AA87A': '#C6A23C',
  '#8FA89E': '#A8945E',
  // 绿背景 / 表头 / 底色 → 米黄
  '#F3F7E8': '#FAF6E6',
  '#E9F1D8': '#F4EDD5',
  '#EDF3DF': '#F6EFD9',
  '#E3EDD2': '#F1E8CD',
  '#E9F1D8)': '#F4EDD5)',
  '#F7F5EE': '#FAF5E6', // 原中性底也略偏暖
};

const RGB = {
  '106,168,122': '188,156,70',
  '79,157,105': '184,150,60',
  '31,111,92': '163,116,20',
  '20,45,38': '74,54,10',
  '16,40,34': '74,54,10',
  '28,59,49': '92,66,10',
  '47,84,66': '110,84,20',
  '47,64,48': '92,78,36',
  '232,240,216': '240,232,200',
  '104,138,82': '170,142,70',
  '159,184,92': '205,176,90',
};

const file = process.argv[2] || 'index.html';
let s = fs.readFileSync(file, 'utf8');
let nHex = 0, nRgb = 0;

for (const [from, to] of Object.entries(HEX)) {
  const re = new RegExp(from.replace(/[#()]/g, c => '\\' + c), 'gi');
  s = s.replace(re, m => { nHex++; return to; });
}
for (const [from, to] of Object.entries(RGB)) {
  const re = new RegExp('rgba?\\(\\s*' + from + '(?![\\d.])', 'gi');
  s = s.replace(re, m => { nRgb++; return m.replace(from, to); });
}

fs.writeFileSync(file, s);
console.log(`[yellow-theme] ${file}: 颜色替换完成 HEX ${nHex} 处，RGB ${nRgb} 处`);
