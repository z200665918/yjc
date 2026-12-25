const analysis = require("../lib/shortage-analysis");
const data = analysis.update((p, msg) => console.log(`${p}% ${msg}`));
console.log(`Updated: 铜仁 ${data.summary.tongrenTotal} / A类 ${data.summary.tongrenA}；贵阳 ${data.summary.guiyangTotal} / A类 ${data.summary.guiyangA}`);
try {
  require("./build-inventory-analysis");
} catch (e) {
  console.warn(`库存结构分析更新失败：${e.message}`);
}
