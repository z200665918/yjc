const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

const username = arg("user", "yjccg").trim();
const password = arg("pass", "52511314");
const salt = arg("salt", `${username}-2026`);
const role = arg("role", "admin") === "viewer" ? "viewer" : "admin";
const displayName = arg("name", username);
const file = process.env.AUTH_FILE || path.join(__dirname, "..", "auth.json");

let cfg = { enabled: true, users: [] };
if (fs.existsSync(file)) cfg = JSON.parse(fs.readFileSync(file, "utf8"));
cfg.enabled = true;
cfg.users = Array.isArray(cfg.users) ? cfg.users.filter(u => u.username !== username) : [];
cfg.users.push({
  username,
  displayName,
  role,
  salt,
  passwordHash: crypto.createHash("sha256").update(salt + password).digest("hex")
});

fs.mkdirSync(path.dirname(file), { recursive: true });
fs.writeFileSync(file, JSON.stringify(cfg, null, 2) + "\n");
console.log(`Updated account ${username} in ${file}`);
