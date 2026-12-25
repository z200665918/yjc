const analysis = require("../lib/store-analysis");
const violation = require("./update-violation");

(async () => {
  const collected = await violation.collect();
  analysis.update((p, msg) => console.log(`${p}% ${msg}`), collected);
})().catch(e => { console.error("门店经营分析更新失败:", e.stack || e.message); process.exit(1); });
