const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");

const packages = {
  main: {
    file: path.join(__dirname, "铜仁云聚仓配送计划看板.zip"),
    name: "铜仁云聚仓配送计划看板.zip",
    ascii: "dashboard-project.zip"
  },
  shortage: {
    file: path.join(__dirname, "铜仁云聚仓配送计划看板.zip"),
    name: "铜仁云聚仓配送计划看板.zip",
    ascii: "dashboard-project.zip"
  }
};

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  if (url.pathname.startsWith("/favicon")) {
    res.writeHead(204);
    return res.end();
  }
  const key = /^\/shortage/.test(url.pathname) ? "shortage" : "main";
  const item = packages[key];
  if (!fs.existsSync(item.file)) {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    return res.end("Package not found");
  }
  res.writeHead(200, {
    "Content-Type": "application/zip",
    "Content-Disposition": `attachment; filename="${item.ascii}"; filename*=UTF-8''${encodeURIComponent(item.name)}`,
    "Content-Length": fs.statSync(item.file).size,
    "Cache-Control": "no-store"
  });
  fs.createReadStream(item.file).pipe(res);
});
const PORT = Number(process.env.PORT) || 3004;
server.listen(PORT, () => {
  console.log(`Project download server: http://localhost:${PORT}/`);
  console.log(`Shortage dashboard: http://localhost:${PORT}/shortage`);
});
