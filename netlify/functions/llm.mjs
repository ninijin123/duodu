// 对读 Duodu — AI proxy. The API key stays on Netlify's server.
// Required for automatic translation: DEEPSEEK_API_KEY. Optional: DEEPSEEK_BASE_URL, DEEPSEEK_MODEL.
// Claude word lookup: ANTHROPIC_API_KEY, ANTHROPIC_BASE_URL, ANTHROPIC_FORMAT; ANTHROPIC_MODEL is optional.
// Gemini remains available for provider="gemini": GEMINI_API_KEY, GOOGLE_GEMINI_BASE_URL, GEMINI_MODEL.
// Non-Anthropic base URLs default to the OpenAI chat format; set ANTHROPIC_FORMAT=anthropic to override.
// Claude lookup remembers the working model in the browser and avoids deliberate 404 retries.
const env = k => (globalThis.Netlify?.env?.get?.(k)) ?? process.env[k];
const json = (obj, status = 200) => new Response(JSON.stringify(obj), {
  status,
  headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }
});
const CLAUDE_MODEL = () => (env("ANTHROPIC_MODEL") || "").trim();
const DEEPSEEK_MODEL = () => env("DEEPSEEK_MODEL") || "deepseek-chat";
const GEMINI_MODEL = () => env("GEMINI_MODEL") || "gemini-2.0-flash";
const tokenLimit = value => Math.min(+value || 1000, 8000);
const cleanBase = value => (value || "").trim().replace(/\/+$/, "");
let relayModelCache = { base: "", at: 0, ids: [] };
async function relayModelIDs(base, key, refresh = false) {
  const now = Date.now();
  if (!refresh && relayModelCache.base === base && now - relayModelCache.at < 21600000) return relayModelCache.ids;
  const root = base.replace(/\/chat\/completions$/, "");
  const url = /\/models$/.test(root) ? root : root + "/models";
  let ids = [];
  try {
    const response = await fetch(url, {
      headers: { authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(8000)
    });
    if (response.ok) {
      const data = await response.json();
      const rows = Array.isArray(data) ? data : data?.data || data?.models || [];
      ids = rows.map(row => typeof row === "string" ? row : row?.id || row?.name || "").filter(Boolean);
    }
  } catch {}
  relayModelCache = { base, at: now, ids };
  return ids;
}
let nativeModelCache = { base: "", at: 0, ids: [] };
async function nativeModelIDs(root, key) {
  const now = Date.now();
  if (nativeModelCache.base === root && now - nativeModelCache.at < 21600000) return nativeModelCache.ids;
  const apiRoot = root.replace(/\/messages$/, "");
  const url = /\/v1$/.test(apiRoot) ? apiRoot + "/models" : apiRoot + "/v1/models";
  const official = /^https?:\/\/api\.anthropic\.com(?::\d+)?(?:\/|$)/i.test(root);
  let ids = [];
  try {
    const response = await fetch(url, {
      headers: {
        "x-api-key": key, "anthropic-version": "2023-06-01",
        ...(official ? {} : { authorization: `Bearer ${key}` })
      },
      signal: AbortSignal.timeout(8000)
    });
    if (response.ok) {
      const data = await response.json();
      const rows = Array.isArray(data) ? data : data?.data || data?.models || [];
      ids = rows.map(row => typeof row === "string" ? row : row?.id || row?.name || "").filter(Boolean);
    }
  } catch {}
  nativeModelCache = { base: root, at: now, ids };
  return ids;
}
function preferredClaude(ids, preferred) {
  const available = [...new Set(ids.filter(id => /claude/i.test(id)))];
  if (!available.length) return "";
  if (preferred && available.includes(preferred)) return preferred;
  const order = [
    "claude-haiku-5-5", "claude-haiku-4-5", "claude-3-5-haiku-latest",
    "claude-3-5-haiku-20241022", "claude-3-haiku-20240307"
  ];
  for (const name of order) {
    const hit = available.find(id => id === name || id.endsWith("/" + name));
    if (hit) return hit;
  }
  const haiku = available.filter(id => /haiku/i.test(id)).sort((a, b) => b.localeCompare(a));
  if (haiku.length) return haiku[0];
  const sonnet = available.filter(id => /sonnet/i.test(id)).sort((a, b) => b.localeCompare(a));
  return sonnet[0] || available[0];
}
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
function geminiErrorMessage(response, raw, detail) {
  if (response.status === 401 || response.status === 403) return "Gemini 密钥无效或没有权限，请检查 GEMINI_API_KEY 和 cctt 分组";
  if (response.status === 402 || /quota|credit|balance/i.test(raw)) return "Gemini 账户余额或额度不足，请检查 cctt 账户";
  if (response.status === 404) return `Gemini 接口返回 404：${detail || "请检查 GOOGLE_GEMINI_BASE_URL 和 GEMINI_MODEL"}`;
  if (response.status === 429) return "Gemini 请求太频繁或当前线路繁忙，稍等一会再试";
  return `Gemini 接口返回错误 ${response.status}：${detail || "无详细信息"}`;
}

async function callGemini(messages, maxTokens, temperature) {
  const key = env("GEMINI_API_KEY");
  if (!key) return json({ error: "Netlify 里还没有设置 GEMINI_API_KEY；Gemini 查词尚未配置完成" }, 500);
  const configuredBase = cleanBase(env("GOOGLE_GEMINI_BASE_URL") || env("GEMINI_BASE_URL"));
  const base = configuredBase || "https://generativelanguage.googleapis.com";
  const model = GEMINI_MODEL().trim().replace(/^models\//, "");
  const url = /:generateContent$/.test(base) ? base :
    /\/v1beta$/.test(base) ? `${base}/models/${encodeURIComponent(model)}:generateContent` :
    /\/v1$/.test(base) ? `${base}/models/${encodeURIComponent(model)}:generateContent` :
    `${base}/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const system = messages.filter(m => m.role === "system").map(m => m.content).join("\n\n");
  const contents = messages.filter(m => m.role !== "system").map(m => ({
    role: m.role === "assistant" ? "model" : "user",
    parts: [{ text: String(m.content) }]
  }));
  if (!contents.length) return json({ error: "内容格式不对" }, 400);
  const official = /^https?:\/\/generativelanguage\.googleapis\.com(?::\d+)?(?:\/|$)/i.test(base);
  let response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json", "x-goog-api-key": key,
        ...(official ? {} : { authorization: `Bearer ${key}` })
      },
      body: JSON.stringify({
        ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}),
        contents,
        generationConfig: { maxOutputTokens: tokenLimit(maxTokens), temperature: +temperature }
      })
    });
  } catch {
    return json({ error: "服务器连不上 Gemini 接口，请检查 GOOGLE_GEMINI_BASE_URL" }, 502);
  }
  if (!response.ok) {
    const { raw, detail } = await upstreamError(response);
    return json({ error: geminiErrorMessage(response, raw, detail) }, 502);
  }
  const data = await response.json();
  const contentData = data?.candidates?.[0]?.content;
  const content = typeof contentData === "string" ? contentData :
    (contentData?.parts || []).map(part => part?.text || "").join("");
  if (!content) {
    const reason = data?.promptFeedback?.blockReason || data?.candidates?.[0]?.finishReason || "";
    return json({ error: `Gemini 接口没有返回可用内容${reason ? `（${reason}）` : ""}` }, 502);
  }
  return json({ provider: "gemini", model, content });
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
  const configured = CLAUDE_MODEL();
  const ids = await relayModelIDs(base, key);
  let model = preferredClaude(ids, configured) || configured;
  const send = selected => fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
    body: JSON.stringify({
      model: selected, messages, max_tokens: tokenLimit(maxTokens), stream: false
    })
  });
  let response;
  try {
    response = await send(model);
    if (response.status === 404) {
      // The configured model may be absent or stale; refresh the relay list and retry one real Claude model.
      const fresh = await relayModelIDs(base, key, true);
      const alternative = preferredClaude(fresh, "");
      if (alternative && alternative !== model) {
        await response.text().catch(() => "");
        model = alternative;
        response = await send(model);
      }
    }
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
  return json({ provider: "claude", model, content });
}

async function callClaudeNative(messages, maxTokens, key, base, modelHint = "") {
  const system = messages.filter(m => m.role === "system").map(m => m.content).join("\n\n");
  const chat = messages.filter(m => m.role !== "system").map(m => ({
    role: m.role === "assistant" ? "assistant" : "user", content: String(m.content)
  }));
  if (!chat.length) return json({ error: "内容格式不对" }, 400);
  const root = cleanBase(base || "https://api.anthropic.com");
  const url = /\/messages$/.test(root) ? root : /\/v1$/.test(root) ? root + "/messages" : root + "/v1/messages";
  const hinted = String(modelHint || "").trim();
  let model = /^[a-z0-9_.:/-]{1,120}$/i.test(hinted) && /claude/i.test(hinted) ? hinted : CLAUDE_MODEL();
  if (!model) {
    // Discover only when neither Netlify nor the browser has a known working model.
    // The browser remembers the returned model, so later cold starts can call Claude directly.
    const ids = await nativeModelIDs(root, key);
    model = preferredClaude(ids, "");
    if (!model) return json({ error: "当前分组没有返回可用的 Claude 模型，请检查 cctt 分组" }, 502);
  }
  const send = selected => fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json", "x-api-key": key, "anthropic-version": "2023-06-01",
      ...(base ? { authorization: `Bearer ${key}` } : {})
    },
    body: JSON.stringify({
      model: selected, max_tokens: tokenLimit(maxTokens),
      ...(system ? { system } : {}), messages: chat
    })
  });
  let response;
  try {
    response = await send(model);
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
  return json({ provider: "claude", model, content });
}

export default async req => {
  if (req.method !== "POST") return json({ error: "只接受 POST 请求" }, 405);
  if ((req.headers.get("x-sync-code") || "").length < 12) return json({ error: "请求被拒绝" }, 401);
  let body;
  try { body = await req.json(); } catch { return json({ error: "请求格式不对" }, 400); }
  const { messages, max_tokens = 1000, temperature = 1, provider = "", model: modelHint = "" } = body || {};
  if (!Array.isArray(messages) || !messages.length || JSON.stringify(messages).length > 120000) {
    return json({ error: "内容太长或格式不对" }, 400);
  }

  const claudeKey = env("ANTHROPIC_API_KEY") || env("ANTHROPIC_AUTH_TOKEN");
  if (provider === "gemini") return callGemini(messages, max_tokens, temperature);
  if (provider === "claude") {
    if (!claudeKey) return json({ error: "Netlify 里还没有设置 ANTHROPIC_API_KEY；查词已设为仅使用 Claude" }, 500);
    const base = cleanBase(env("ANTHROPIC_BASE_URL"));
    const format = (env("ANTHROPIC_FORMAT") || "").trim().toLowerCase();
    const official = !base || /^https?:\/\/api\.anthropic\.com(?::\d+)?(?:\/|$)/i.test(base);
    const useOpenAI = format === "openai" || (!format && base && !official);
    return useOpenAI
      ? await callClaudeOpenAI(messages, max_tokens, claudeKey, base)
      : await callClaudeNative(messages, max_tokens, claudeKey, base, modelHint);
  }
  return callDeepSeek(messages, max_tokens, temperature);
};

export const config = { path: "/api/llm" };
