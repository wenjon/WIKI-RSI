/**
 * 统一 LLM 适配器（v0.8.0）
 * 支持商业 OpenAI 兼容接口（OpenAI / DeepSeek / 通义千问 / 智谱 / vLLM）与本地 Ollama，
 * 内置调用预算熔断、超时控制、严格 JSON 提取与可注入 fetchImpl（便于离线测试）。
 */

function stripCodeFence(text) {
  return String(text ?? '')
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, '')
    .trim();
}

export function resolveLlmConfig({ env = process.env, provider = null, model = null, baseUrl = null, apiKey = null } = {}) {
  const rawProvider = String(provider ?? env.WIKI_LLM_PROVIDER ?? '').trim().toLowerCase();
  const hasOllama = Boolean(env.OLLAMA_BASE_URL || rawProvider === 'ollama');
  const resolvedProvider = rawProvider || (env.OPENAI_API_KEY ? 'openai' : (hasOllama ? 'ollama' : 'openai'));

  if (resolvedProvider === 'ollama') {
    const resolvedBaseUrl = String(baseUrl ?? env.OLLAMA_BASE_URL ?? 'http://127.0.0.1:11434').replace(/\/+$/, '');
    const resolvedModel = String(model ?? env.WIKI_LLM_MODEL ?? env.OLLAMA_MODEL ?? 'qwen2.5:14b').trim();
    return {
      provider: 'ollama',
      baseUrl: resolvedBaseUrl,
      model: resolvedModel,
      apiKey: null,
      configured: Boolean(resolvedBaseUrl && resolvedModel),
      unavailableReason: null,
    };
  }

  const resolvedApiKey = String(apiKey ?? env.OPENAI_API_KEY ?? env.WIKI_LLM_API_KEY ?? '').trim();
  const resolvedBaseUrl = String(baseUrl ?? env.OPENAI_BASE_URL ?? env.WIKI_LLM_BASE_URL ?? 'https://api.openai.com/v1').replace(/\/+$/, '');
  const resolvedModel = String(model ?? env.WIKI_LLM_MODEL ?? 'gpt-4o-mini').trim();
  const isLocalOpenAiCompat = /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/i.test(resolvedBaseUrl);
  const configured = Boolean(resolvedApiKey || isLocalOpenAiCompat);

  return {
    provider: resolvedProvider || 'openai',
    baseUrl: resolvedBaseUrl,
    model: resolvedModel,
    apiKey: resolvedApiKey || (isLocalOpenAiCompat ? 'local-no-key' : ''),
    configured,
    unavailableReason: configured
      ? null
      : 'LLM 未配置：请设置 OPENAI_API_KEY（商业接口）或 WIKI_LLM_PROVIDER=ollama（本地模型）',
  };
}

export function createLlmClient(options = {}) {
  const {
    env = process.env,
    fetchImpl = globalThis.fetch,
    timeoutMs = 45_000,
    maxCalls = 50,
    provider = null,
    model = null,
    baseUrl = null,
    apiKey = null,
  } = options;

  const cfg = resolveLlmConfig({ env, provider, model, baseUrl, apiKey });
  const available = cfg.configured && typeof fetchImpl === 'function';
  let calls = 0;

  function ensureAvailable() {
    if (!available) {
      throw new Error(cfg.unavailableReason ?? 'LLM 客户端不可用：缺少 fetch 实现或认证配置');
    }
    if (calls >= maxCalls) {
      const err = new Error(`LLM 调用已达预算上限（${maxCalls} 次）`);
      err.code = 'LLM_BUDGET_EXCEEDED';
      throw err;
    }
  }

  async function chat({ messages, temperature = 0, json = false } = {}) {
    ensureAvailable();
    if (!Array.isArray(messages) || messages.length === 0) {
      throw new Error('chat() 需要非空的 messages 数组');
    }
    calls += 1;

    if (cfg.provider === 'ollama') {
      const body = {
        model: cfg.model,
        messages,
        stream: false,
        options: { temperature },
      };
      if (json) body.format = 'json';
      const res = await fetchImpl(`${cfg.baseUrl}/api/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res || !res.ok) {
        throw new Error(`Ollama 请求失败: HTTP ${res?.status ?? 'unknown'}`);
      }
      const data = await res.json();
      const content = data?.message?.content;
      if (typeof content !== 'string' || !content.trim()) {
        throw new Error('Ollama 返回为空或格式错误');
      }
      return {
        content: content.trim(),
        provider: cfg.provider,
        model: cfg.model,
        usage: {
          prompt_tokens: data?.prompt_eval_count ?? null,
          completion_tokens: data?.eval_count ?? null,
        },
      };
    }

    const body = {
      model: cfg.model,
      temperature,
      messages,
    };
    if (json) body.response_format = { type: 'json_object' };

    const headers = { 'content-type': 'application/json' };
    if (cfg.apiKey) headers.authorization = `Bearer ${cfg.apiKey}`;

    const res = await fetchImpl(`${cfg.baseUrl}/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res || !res.ok) {
      throw new Error(`LLM 请求失败: HTTP ${res?.status ?? 'unknown'}`);
    }
    const data = await res.json();
    const content = data?.choices?.[0]?.message?.content;
    if (typeof content !== 'string' || !content.trim()) {
      throw new Error('LLM 返回为空或格式错误');
    }
    return {
      content: content.trim(),
      provider: cfg.provider,
      model: cfg.model,
      usage: data?.usage ?? null,
    };
  }

  async function chatJson({ system, user, temperature = 0 } = {}) {
    const messages = [];
    if (system) messages.push({ role: 'system', content: system });
    messages.push({ role: 'user', content: user });
    const res = await chat({ messages, temperature, json: true });
    const cleaned = stripCodeFence(res.content);
    try {
      const parsed = JSON.parse(cleaned);
      return { data: parsed, raw: res.content, provider: res.provider, model: res.model, usage: res.usage };
    } catch {
      throw new Error(`LLM 返回不是合法 JSON: ${cleaned.slice(0, 160)}`);
    }
  }

  return {
    provider: cfg.provider,
    model: cfg.model,
    baseUrl: cfg.baseUrl,
    available,
    unavailableReason: available ? null : (cfg.unavailableReason ?? '缺少 fetch 实现'),
    getCalls: () => calls,
    getBudget: () => ({ used: calls, max: maxCalls, remaining: Math.max(0, maxCalls - calls) }),
    chat,
    chatJson,
  };
}
