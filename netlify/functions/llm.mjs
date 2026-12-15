// 对读 Duodu — AI proxy. The API key stays on Netlify's server.
// Required fallback: DEEPSEEK_API_KEY. Optional: DEEPSEEK_BASE_URL, DEEPSEEK_MODEL.
// Claude: ANTHROPIC_API_KEY, ANTHROPIC_MODEL, ANTHROPIC_BASE_URL, ANTHROPIC_FORMAT.
// Non-Anthropic base URLs default to the OpenAI chat format; set ANTHROPIC_FORMAT=anthropic to override.
// If Claude fails and DEEPSEEK_API_KEY is configured, word lookup automatically falls back to DeepSeek.
const env = k => (globalThis.Netlify?.env?.get?.(k)) ?? process.env[k];
const json = (obj, status = 200) => new Response(JSON.stringify(obj), {
  status,
  headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }
});
const CLAUDE_MODEL = () => env("ANTHROPIC_MODEL") || "claude-haiku-5-5";
const DEEPSEEK_MODEL = () => env("DEEPSEEK_MODEL") || "deepseek-chat";
const tokenLimit = value => Math.min(+value || 1000, 8000);
const cleanBase = value => (value || "").trim().replace(/\/+$/, "");
const openAIContent = data => {
  const content = data?.choices?.[0]?.message?.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map(part => part?.text || "").join("");
  return "";
};
async function upstreamError(response) {
  const raw = await response.text().catch(() => "");
  let detail = raw;
  try {
    const data = JSON.parse(raw);
    detail = data?.error?.message || data?.message || raw;
  } catch {}
  return { raw, detail: String(detail || "").replace(/\s+/g, " ").trim().slice(0, 240) };
}
function claudeErrorMessage(response, raw, detail) {
  if (response.status === 401) return "Claude 密钥无效，请检查 Netlify 里的 ANTHROPIC_API_KEY";
  if (response.status === 402 || /quota|credit|balance/i.test(raw)) return "Claude 账户余额不足，请充值";
  if (response.status === 404) return `Claude 接口返回 404：${detail || "请检查接口地址、接口格式和模型名称"}`;
  if (response.status === 429) return "Claude 请求太频繁，稍等一会再试";
  return `Claude 接口返回错误 ${response.status}：${detail || "无详细信息"}`;
}
function deepSeekErrorMessage(response, raw, detail) {
  if (response.status === 401) return "DeepSeek 密钥无效，请检查 DEEPSEEK_API_KEY";
  if (response.status === 402 || /quota|credit|balance/i.test(raw)) return "DeepSeek 账户余额不足，请充值";
  if (response.status === 404) return `DeepSeek 接口返回 404：${detail || "请检查接口地址和模型名称"}`;
  if (response.status === 429) return "DeepSeek 请求太频繁，稍等一会再试";
  return `DeepSeek 接口返回错误 ${response.status}：${detail || "无详细信息"}`;
}

async function callDeepSeek(messages, maxTokens, temperature) {
  const key = env("DEEPSEEK_API_KEY");
  if (!key) return json({ error: "Netlify 里还没有设置 DEEPSEEK_API_KEY" }, 500);
  const base = cleanBase(env("DEEPSEEK_BASE_URL") || "https://api.deepseek.com");
  const url = /\/chat\/completions$/.test(base) ? base : base + "/chat/completions";
  let response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
      body: JSON.stringify({
        model: DEEPSEEK_MODEL(), messages, max_tokens: tokenLimit(maxTokens),
        temperature: +temperature, stream: false
      })
    });
  } catch {
    return json({ error: "服务器连不上 DeepSeek 接口，请检查 DEEPSEEK_BASE_URL" }, 502);
  }
  if (!response.ok) {
    const { raw, detail } = await upstreamError(response);
    return json({ error: deepSeekErrorMessage(response, raw, detail) }, 502);
  }
  const data = await response.json();
  const content = openAIContent(data);
  if (!content) return json({ error: "DeepSeek 接口没有返回可用内容" }, 502);
  return json({ provider: "deepseek", content });
}

async function callClaudeOpenAI(messages, maxTokens, key, base) {
  if (!base) return json({ error: "用 OpenAI 格式时，必须在 Netlify 设置 ANTHROPIC_BASE_URL" }, 500);
  const url = /\/chat\/completions$/.test(base) ? base : base + "/chat/completions";
  let response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
      body: JSON.stringify({
        model: CLAUDE_MODEL(), messages, max_tokens: tokenLimit(maxTokens), stream: false
      })
    });
  } catch {
    return json({ error: "服务器连不上 Claude 中转接口，请检查 ANTHROPIC_BASE_URL" }, 502);
  }
  if (!response.ok) {
    const { raw, detail } = await upstreamError(response);
    return json({ error: claudeErrorMessage(response, raw, detail) }, 502);
  }
  const data = await response.json();
  const content = openAIContent(data);
  if (!content) return json({ error: "Claude 中转接口没有返回可用内容" }, 502);
  return json({ provider: "claude", content });
}

async function callClaudeNative(messages, maxTokens, key, base) {
  const system = messages.filter(m => m.role === "system").map(m => m.content).join("\n\n");
  const chat = messages.filter(m => m.role !== "system").map(m => ({
    role: m.role === "assistant" ? "assistant" : "user", content: String(m.content)
  }));
  if (!chat.length) return json({ error: "内容格式不对" }, 400);
  const root = cleanBase(base || "https://api.anthropic.com");
  const url = /\/messages$/.test(root) ? root : /\/v1$/.test(root) ? root + "/messages" : root + "/v1/messages";
  let response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json", "x-api-key": key, "anthropic-version": "2023-06-01",
        ...(base ? { authorization: `Bearer ${key}` } : {})
      },
      body: JSON.stringify({
        model: CLAUDE_MODEL(), max_tokens: tokenLimit(maxTokens),
        ...(system ? { system } : {}), messages: chat
      })
    });
  } catch {
    return json({ error: "服务器连不上 Claude 接口，请检查 ANTHROPIC_BASE_URL" }, 502);
  }
  if (!response.ok) {
    const { raw, detail } = await upstreamError(response);
    return json({ error: claudeErrorMessage(response, raw, detail) }, 502);
  }
  const data = await response.json();
  const content = (data?.content || []).filter(part => part.type === "text").map(part => part.text).join("");
  if (!content) return json({ error: "Claude 接口没有返回可用内容" }, 502);
  return json({ provider: "claude", content });
}

export default async req => {
  if (req.method !== "POST") return json({ error: "只接受 POST 请求" }, 405);
  if ((req.headers.get("x-sync-code") || "").length < 12) return json({ error: "请求被拒绝" }, 401);
  let body;
  try { body = await req.json(); } catch { return json({ error: "请求格式不对" }, 400); }
  const { messages, max_tokens = 1000, temperature = 1, provider = "" } = body || {};
  if (!Array.isArray(messages) || !messages.length || JSON.stringify(messages).length > 120000) {
    return json({ error: "内容太长或格式不对" }, 400);
  }

  const claudeKey = env("ANTHROPIC_API_KEY");
  if (provider === "claude" && claudeKey) {
    const base = cleanBase(env("ANTHROPIC_BASE_URL"));
    const format = (env("ANTHROPIC_FORMAT") || "").trim().toLowerCase();
    const official = !base || /^https?:\/\/api\.anthropic\.com(?::\d+)?(?:\/|$)/i.test(base);
    const useOpenAI = format === "openai" || (!format && base && !official);
    const result = useOpenAI
      ? await callClaudeOpenAI(messages, max_tokens, claudeKey, base)
      : await callClaudeNative(messages, max_tokens, claudeKey, base);
    if (result.ok || !env("DEEPSEEK_API_KEY")) return result;
    return callDeepSeek(messages, max_tokens, temperature);
  }
  return callDeepSeek(messages, max_tokens, temperature);
};

export const config = { path: "/api/llm" };
