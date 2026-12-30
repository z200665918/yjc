/* 乐檬 AGI（Ability 查询）：通过官方 MCP（Streamable HTTP）搜索能力、读取 OpenAPI 文档并调用接口。
   仅云端云函数与本地预览服务使用；个人访问令牌只从环境变量 LEMON_AGI_TOKEN 读取，绝不下发到浏览器。 */

const DEFAULT_MCP_URL = "https://cloud.nhsoft.cn/agi/mcp";
const PROTOCOL_VERSION = "2025-03-26";
const REQUEST_TIMEOUT_MS = 60000;

export class AgiError extends Error {
  constructor(message, status = 502) {
    super(message);
    this.name = "AgiError";
    this.status = status;
  }
}

export function agiConfigured() {
  return !!String(process.env.LEMON_AGI_TOKEN || "").trim();
}

function agiToken() {
  const token = String(process.env.LEMON_AGI_TOKEN || "").trim();
  if (!token) {
    throw new AgiError("未配置乐檬 AGI 个人访问令牌（请在 EdgeOne 环境变量或本地 .env.local 中设置 LEMON_AGI_TOKEN）", 503);
  }
  return token;
}

function agiMcpUrl() {
  return String(process.env.LEMON_AGI_MCP_URL || DEFAULT_MCP_URL).trim();
}

function mcpHeaders(token, sessionId) {
  const headers = {
    "Content-Type": "application/json",
    "Accept": "application/json, text/event-stream",
    "Authorization": `Bearer ${token}`
  };
  if (sessionId) headers["Mcp-Session-Id"] = sessionId;
  return headers;
}

/* Streamable HTTP 的响应可能是 application/json，也可能是 text/event-stream（SSE） */
function parseMessages(text, contentType) {
  const raw = String(text || "").trim();
  if (!raw) return [];
  const looksSse = /text\/event-stream/i.test(contentType || "") || /^(data|event|id|retry):/m.test(raw.slice(0, 400));
  if (looksSse) {
    const out = [];
    for (const line of raw.split(/\r?\n/)) {
      const m = line.match(/^data:\s*(.*)$/);
      if (!m) continue;
      const payload = m[1].trim();
      if (!payload || payload === "[DONE]") continue;
      try {
        const msg = JSON.parse(payload);
        if (msg && typeof msg === "object") out.push(msg);
      } catch (_) {}
    }
    return out;
  }
  try {
    const msg = JSON.parse(raw);
    return Array.isArray(msg) ? msg : [msg];
  } catch (_) {
    return [];
  }
}

async function mcpPost(token, sessionId, payload) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  let res;
  try {
    res = await fetch(agiMcpUrl(), {
      method: "POST",
      headers: mcpHeaders(token, sessionId),
      body: JSON.stringify(payload),
      signal: controller.signal
    });
  } catch (e) {
    if (e && e.name === "AbortError") {
      throw new AgiError(`乐檬 AGI 响应超时（超过 ${REQUEST_TIMEOUT_MS / 1000} 秒），请稍后重试`);
    }
    throw new AgiError("无法连接乐檬 AGI 服务：" + (e && e.message ? e.message : String(e)));
  } finally {
    clearTimeout(timer);
  }
  const nextSession = res.headers.get("mcp-session-id") || sessionId || "";
  const raw = await res.text();
  /* 上游 401/403 表示令牌失效，不直接透传为 401（避免前端误判为看板登录失效） */
  if (res.status === 401 || res.status === 403) {
    throw new AgiError(`乐檬 AGI 令牌无效、已过期或权限不足（HTTP ${res.status}），请更新 LEMON_AGI_TOKEN 后重试`);
  }
  if (!res.ok) {
    let detail = "";
    const messages = parseMessages(raw, res.headers.get("content-type"));
    const errMsg = messages.find(m => m && m.error);
    if (errMsg) detail = errMsg.error.message || JSON.stringify(errMsg.error);
    else if (raw) detail = raw.slice(0, 300);
    if (res.status === 404 && !detail) detail = `请确认 MCP 地址为完整路径 ${DEFAULT_MCP_URL}`;
    throw new AgiError(`乐檬 AGI 请求失败（HTTP ${res.status}）${detail ? "：" + detail : ""}`);
  }
  return { sessionId: nextSession, messages: parseMessages(raw, res.headers.get("content-type")) };
}

let rpcSeq = 0;
function pickReply(messages, id) {
  if (!Array.isArray(messages) || !messages.length) return null;
  return messages.find(m => m && (m.id === id || String(m.id) === String(id))) || null;
}

async function openSession(token) {
  const id = ++rpcSeq;
  const init = await mcpPost(token, "", {
    jsonrpc: "2.0",
    id,
    method: "initialize",
    params: {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: "yjc-dashboard", version: "1.0.0" }
    }
  });
  const reply = pickReply(init.messages, id);
  if (!reply) throw new AgiError("乐檬 AGI 初始化失败：服务未返回有效响应");
  if (reply.error) throw new AgiError("乐檬 AGI 初始化失败：" + (reply.error.message || JSON.stringify(reply.error)));
  const sessionId = init.sessionId;
  /* 规范要求：initialize 之后发送 initialized 通知（无响应体） */
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const nres = await fetch(agiMcpUrl(), {
        method: "POST",
        headers: mcpHeaders(token, sessionId),
        body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
        signal: controller.signal
      });
      try { await nres.text(); } catch (_) {}
    } finally {
      clearTimeout(timer);
    }
  } catch (_) {}
  return sessionId;
}

async function sessionRpc(token, sessionId, method, params) {
  const id = ++rpcSeq;
  const res = await mcpPost(token, sessionId, { jsonrpc: "2.0", id, method, params: params || {} });
  const reply = pickReply(res.messages, id);
  if (!reply) throw new AgiError(`乐檬 AGI ${method} 未返回有效响应`);
  if (reply.error) throw new AgiError(`乐檬 AGI ${method} 失败：${reply.error.message || JSON.stringify(reply.error)}`);
  return reply.result;
}

function parseLooseJson(text) {
  const raw = String(text || "").trim();
  if (!raw) return undefined;
  try { return JSON.parse(raw); } catch (_) {}
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) {
    try { return JSON.parse(fenced[1]); } catch (_) {}
  }
  const start = raw.search(/[[{]/);
  if (start >= 0) {
    const end = Math.max(raw.lastIndexOf("}"), raw.lastIndexOf("]"));
    if (end > start) {
      try { return JSON.parse(raw.slice(start, end + 1)); } catch (_) {}
    }
  }
  return undefined;
}

function toolValue(result, toolName) {
  const content = result && Array.isArray(result.content) ? result.content : [];
  const text = content
    .filter(c => c && (c.type === "text" || typeof c.text === "string"))
    .map(c => c.text)
    .join("\n")
    .trim();
  let value = null;
  if (result && result.structuredContent && typeof result.structuredContent === "object") {
    value = result.structuredContent;
  }
  if (value === null) {
    const parsed = parseLooseJson(text);
    value = parsed !== undefined ? parsed : text;
  }
  if (result && result.isError) {
    const detail = typeof value === "string"
      ? value
      : (value && (value.message || value.msg || value.error)) || text;
    throw new AgiError(`乐檬 AGI ${toolName} 调用失败：${String(detail || "未知错误").slice(0, 400)}`);
  }
  return value;
}

async function callTool(token, name, args) {
  const sessionId = await openSession(token);
  const result = await sessionRpc(token, sessionId, "tools/call", { name, arguments: args });
  return toolValue(result, name);
}

/* 搜索已发布的 Ability（keyword/app_code/method/tag_path/page/size） */
export async function agiSearch(options = {}) {
  const token = agiToken();
  const args = {};
  const keyword = String(options.keyword || "").trim();
  if (keyword) args.keyword = keyword.slice(0, 100);
  const appCode = String(options.app_code || "").trim();
  if (appCode) args.app_code = appCode.slice(0, 40);
  const method = String(options.method || "").trim().toUpperCase();
  if (method === "GET" || method === "POST") args.method = method;
  const tagPath = String(options.tag_path || "").trim();
  if (tagPath) args.tag_path = tagPath.slice(0, 200);
  args.page = Math.max(1, parseInt(options.page, 10) || 1);
  args.size = Math.min(20, Math.max(1, parseInt(options.size, 10) || 10));
  return await callTool(token, "search_agi_abilities", args);
}

/* 读取指定 Ability 的完整 OpenAPI 文档 */
export async function agiDocument(abilityCode, version) {
  const token = agiToken();
  const code = String(abilityCode || "").trim();
  if (!code) throw new AgiError("缺少 ability_code 参数", 400);
  const args = { ability_code: code.slice(0, 200) };
  const ver = String(version || "").trim();
  if (ver) args.version = ver.slice(0, 50);
  return await callTool(token, "get_agi_ability_document", args);
}

function sanitizeFlatObject(input) {
  const out = {};
  if (!input || typeof input !== "object" || Array.isArray(input)) return out;
  for (const [k, v] of Object.entries(input)) {
    const key = String(k || "").trim();
    if (!key) continue;
    if (v === undefined || v === null) continue;
    if (typeof v === "string") {
      if (!v.trim()) continue;
      out[key.slice(0, 100)] = v.trim();
    } else if (typeof v === "number" || typeof v === "boolean") {
      out[key.slice(0, 100)] = v;
    } else {
      out[key.slice(0, 100)] = JSON.stringify(v);
    }
  }
  return out;
}

/* 以工具真实的 inputSchema 为准做参数名映射（默认按文档约定 ability_code/method/query/body） */
function adaptCallArgs(schema, canonical) {
  const props = schema && schema.properties && typeof schema.properties === "object" ? schema.properties : null;
  if (!props) return canonical;
  const keys = Object.keys(props);
  if (!keys.length) return canonical;
  const pick = (...patterns) => keys.find(k => patterns.some(p => p.test(k)));
  const mapping = {
    ability_code: pick(/^ability_?code$/i, /ability/i),
    method: pick(/^method$/i, /http/i),
    query: pick(/^query$/i, /query/i, /param/i),
    body: pick(/^body$/i, /body/i, /payload/i, /^data$/i),
    version: pick(/^version$/i)
  };
  const out = {};
  for (const [key, value] of Object.entries(canonical)) {
    if (value === undefined) continue;
    const target = mapping[key] || (keys.includes(key) ? key : "");
    if (!target) continue;
    const prop = props[target];
    /* 个别实现会把 query/body 声明为 string（JSON 字符串） */
    if (prop && prop.type === "string" && value && typeof value === "object") out[target] = JSON.stringify(value);
    else out[target] = value;
  }
  return Object.keys(out).length ? out : canonical;
}

/* 调用指定 Ability：GET 参数放 query，POST 数据放 body */
export async function agiInvoke(options = {}) {
  const token = agiToken();
  const abilityCode = String(options.ability_code || "").trim();
  if (!abilityCode) throw new AgiError("缺少 ability_code 参数", 400);
  const method = String(options.method || "GET").trim().toUpperCase();
  if (method !== "GET" && method !== "POST") throw new AgiError("仅支持 GET 或 POST 调用 Ability", 400);
  const query = sanitizeFlatObject(options.query);
  const canonical = { ability_code: abilityCode.slice(0, 200), method };
  if (Object.keys(query).length) canonical.query = query;
  const body = options.body;
  if (body !== undefined && body !== null && !(typeof body === "string" && !body.trim())) canonical.body = body;

  const sessionId = await openSession(token);
  let schema = null;
  try {
    const list = await sessionRpc(token, sessionId, "tools/list", {});
    const tool = list && Array.isArray(list.tools) ? list.tools.find(t => t && t.name === "call_agi_ability") : null;
    schema = tool && tool.inputSchema ? tool.inputSchema : null;
  } catch (_) { schema = null; }
  const args = adaptCallArgs(schema, canonical);
  const result = await sessionRpc(token, sessionId, "tools/call", { name: "call_agi_ability", arguments: args });
  return toolValue(result, "call_agi_ability");
}
