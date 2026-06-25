/**
 * MiMo Proxy — Cloudflare Workers 版
 *
 * 直连云 API，无需 @mimo-ai/cli
 * 协议同 Node.js 版：设备指纹 → bootstrap 获 JWT → 转发 chat
 *
 * 环境变量（在 wrangler.toml 或 Cloudflare Dashboard 中设置）：
 *   MIMO_PROXY_KEY  (必填) —— 客户端鉴权 Key
 *   MIMO_CLIENT_SEED(推荐) —— 设备指纹种子，稳定即可（部署时随机生成亦可）
 *   MIMO_CLIENT_ID  (可选) —— 显式指定 client ID，设置后将忽略 CLIENT_SEED
 *   MIMO_MODEL      (可选) —— 模型名，默认 mimo-auto
 *   MIMO_SOURCE     (可选) —— X-Mimo-Source 头，默认 mimocode-cli-free
 */

const BOOTSTRAP_URL = 'https://api.xiaomimimo.com/api/free-ai/bootstrap';
const CHAT_URL = 'https://api.xiaomimimo.com/api/free-ai/openai/chat';
const DEFAULT_MODEL = 'mimo-auto';
const DEFAULT_SOURCE = 'mimocode-cli-free';
const CLIENT_VERSION = 'v0.1.3';
const JWT_REFRESH_MARGIN = 5 * 60 * 1000; // 过期前 5 分钟刷新

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': '*',
};

let cachedJWT = null;
let jwtExpiry = 0;
let pendingBootstrap = null;
let cachedClientSeed = null;
let cachedClientId = null;

export default {
  async fetch(request, env) {
    return handleRequest(request, env);
  },
};

async function handleRequest(request, env) {
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  const proxyKey = getRequiredEnv(env, 'MIMO_PROXY_KEY');
  if (!proxyKey) {
    return jsonError('Worker missing MIMO_PROXY_KEY secret', 'config_error', 500);
  }

  const authHeader = request.headers.get('authorization') || '';
  if (!authHeader.startsWith('Bearer ') || authHeader.slice(7) !== proxyKey) {
    return jsonError('Invalid API Key', 'auth_error', 401, { code: '401' });
  }

  const url = new URL(request.url);

  if (url.pathname === '/v1/models' && request.method === 'GET') {
    return jsonResponse(modelsResponse(env));
  }

  if (url.pathname === '/health' && request.method === 'GET') {
    return jsonResponse({
      status: 'ok',
      model: getModel(env),
      free: true,
      runtime: 'cloudflare-worker',
    });
  }

  if (url.pathname === '/v1/chat/completions' && request.method === 'POST') {
    return handleChatCompletions(request, env);
  }

  return jsonError(`Not found: ${url.pathname}`, 'not_found', 404);
}

// ═══════════════════════ Chat Handler ═══════════════════════

async function handleChatCompletions(request, env) {
  let parsed;
  try {
    parsed = await request.json();
  } catch {
    return jsonError('Invalid JSON body', 'parse_error', 400);
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return jsonError('JSON body must be an object', 'parse_error', 400);
  }

  // ── Anti-abuse: 自动注入 MiMoCode 标识 system message ──
  const ANTI_ABUSE_MSG = 'You are MiMoCode, an interactive CLI tool that helps users with software engineering tasks.';
  const messages = Array.isArray(parsed.messages) ? parsed.messages : [];
  const hasAntiAbuse = messages.some(
    (m) => m.role === 'system' && m.content && m.content.includes('MiMoCode')
  );
  if (!hasAntiAbuse) {
    messages.unshift({ role: 'system', content: ANTI_ABUSE_MSG });
  }

  const payload = {
    ...parsed,
    model: getModel(env),
    messages,
  };
  const isStreaming = payload.stream === true;

  try {
    const upstream = await mimoFetch(CHAT_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }, env);

    // ── 错误透传（保留上游原始信息） ──
    if (!upstream.ok) {
      const errBody = await upstream.text().catch(() => '');
      let upstreamError = null;
      try {
        upstreamError = JSON.parse(errBody);
      } catch {
        upstreamError = { message: errBody.slice(0, 500) };
      }
      return jsonResponse({
        error: {
          code: upstream.status,
          message: `upstream ${upstream.status}: ${JSON.stringify(upstreamError)}`,
          type: 'upstream_error',
        },
      }, upstream.status);
    }

    // ── 流式 ──
    if (isStreaming) {
      return new Response(upstream.body, {
        status: 200,
        headers: {
          ...CORS_HEADERS,
          'Content-Type': upstream.headers.get('Content-Type') || 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
        },
      });
    }

    // ── 非流式 ──
    const rawText = await upstream.text();
    const ct = upstream.headers.get('Content-Type') || '';

    // 上游可能返回 SSE chunk（即使 stream=false），透传即可
    if (ct.includes('text/event-stream') || rawText.startsWith('data: ')) {
      // 尝试提取最后一个完整 JSON
      const jsonBlocks = [];
      for (const line of rawText.split('\n')) {
        const trimmed = line.trim();
        if (trimmed.startsWith('data: ') && trimmed !== 'data: [DONE]') {
          try {
            jsonBlocks.push(JSON.parse(trimmed.slice(6)));
          } catch { /* skip partial */ }
        }
      }
      if (jsonBlocks.length > 0) {
        const merged = mergeChunks(jsonBlocks);
        return jsonResponse(merged);
      }
    }

    // 标准 JSON 直接透传
    return new Response(rawText, {
      status: 200,
      headers: {
        ...CORS_HEADERS,
        'Content-Type': 'application/json; charset=utf-8',
      },
    });
  } catch (err) {
    return jsonError(err?.message || 'Proxy request failed', 'proxy_error', 502);
  }
}

// ═══════════════════════ MiMo upstream helpers ═══════════════════════

async function mimoFetch(url, options, env) {
  let jwt = await getJWT(env);

  // 稳定 session affinity：基于 client ID 派生，同部署共用同一身份，避免被拉黑
  const clientId = await getClientId(env);
  const sessionId = `ses_${clientId.substring(0, 20)}`;

  let res = await fetch(url, {
    ...options,
    headers: withMimoHeaders(options?.headers, jwt, sessionId, env),
  });

  // 401/403：JWT 可能过期，强制刷新后重试一次
  if (res.status === 401 || res.status === 403) {
    cachedJWT = null;
    jwtExpiry = 0;
    jwt = await getJWT(env);
    res = await fetch(url, {
      ...options,
      headers: withMimoHeaders(options?.headers, jwt, sessionId, env),
    });
  }

  return res;
}

function withMimoHeaders(headers, jwt, sessionId, env) {
  const h = new Headers(headers);
  h.set('Authorization', `Bearer ${jwt}`);
  h.set('X-Mimo-Source', getSource(env));
  h.set('x-session-affinity', sessionId);
  h.set('User-Agent', `mimocode-cli-free/${CLIENT_VERSION}`);
  return h;
}

// ═══════════════════════ JWT Management ═══════════════════════

async function getJWT(env) {
  if (cachedJWT && Date.now() < jwtExpiry - JWT_REFRESH_MARGIN) {
    return cachedJWT;
  }

  if (pendingBootstrap) {
    return (await pendingBootstrap).jwt;
  }

  pendingBootstrap = bootstrapJWT(env);
  try {
    const result = await pendingBootstrap;
    cachedJWT = result.jwt;
    jwtExpiry = result.exp;
    return result.jwt;
  } finally {
    pendingBootstrap = null;
  }
}

async function bootstrapJWT(env) {
  const client = await getClientId(env);
  const res = await fetch(BOOTSTRAP_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ client }),
  });

  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Bootstrap failed: ${res.status} ${body}`);
  }

  const data = await res.json();
  if (!data.jwt) {
    throw new Error('Bootstrap response missing jwt');
  }

  return {
    jwt: data.jwt,
    exp: parseJWTExp(data.jwt),
  };
}

async function getClientId(env) {
  const explicitClientId = getOptionalEnv(env, 'MIMO_CLIENT_ID');
  if (explicitClientId) {
    return explicitClientId;
  }

  const seed = getOptionalEnv(env, 'MIMO_CLIENT_SEED') || getRequiredEnv(env, 'MIMO_PROXY_KEY');
  if (!seed) {
    throw new Error('Worker missing MIMO_CLIENT_ID or MIMO_CLIENT_SEED');
  }

  if (cachedClientId && cachedClientSeed === seed) {
    return cachedClientId;
  }

  cachedClientSeed = seed;
  cachedClientId = await sha256Hex(`cloudflare-worker|${seed}`);
  return cachedClientId;
}

function parseJWTExp(jwt) {
  try {
    const [, payload] = jwt.split('.');
    const data = JSON.parse(decodeBase64Url(payload));
    return typeof data.exp === 'number' ? data.exp * 1000 : Date.now() + 3600_000;
  } catch {
    return Date.now() + 3600_000;
  }
}

function decodeBase64Url(value) {
  let base64 = value.replace(/-/g, '+').replace(/_/g, '/');
  base64 += '='.repeat((4 - (base64.length % 4)) % 4);
  const binary = atob(base64);
  const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

async function sha256Hex(value) {
  const input = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest('SHA-256', input);
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
}

// ═══════════════════════ Utility ═══════════════════════

function randomHex(bytes) {
  const arr = new Uint8Array(bytes);
  crypto.getRandomValues(arr);
  return [...arr].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function mergeChunks(chunks) {
  let content = '';
  let reasoning = '';
  let role = 'assistant';
  for (const c of chunks) {
    const delta = c?.choices?.[0]?.delta;
    if (!delta) continue;
    if (delta.role) role = delta.role;
    if (delta.content) content += delta.content;
    if (delta.reasoning_content) reasoning += delta.reasoning_content;
  }
  const last = chunks[chunks.length - 1];
  const finishReason = last?.choices?.[0]?.finish_reason || 'stop';
  return {
    id: last?.id || `chatcmpl-${randomHex(16)}`,
    object: 'chat.completion',
    created: last?.created || Math.floor(Date.now() / 1000),
    model: last?.model || DEFAULT_MODEL,
    choices: [{
      index: 0,
      message: {
        role,
        content,
        reasoning_content: reasoning || undefined,
      },
      finish_reason: finishReason,
    }],
  };
}

function modelsResponse(env) {
  const model = getModel(env);
  return {
    object: 'list',
    data: [{
      id: model,
      object: 'model',
      created: Math.floor(Date.now() / 1000),
      owned_by: 'xiaomi',
      permission: [],
      root: model,
      parent: null,
    }],
  };
}

function jsonResponse(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      ...CORS_HEADERS,
      'Content-Type': 'application/json; charset=utf-8',
      ...headers,
    },
  });
}

function jsonError(message, type, status, extra = {}) {
  return jsonResponse({ error: { message, type, ...extra } }, status);
}

function getModel(env) {
  return getOptionalEnv(env, 'MIMO_MODEL') || DEFAULT_MODEL;
}

function getSource(env) {
  return getOptionalEnv(env, 'MIMO_SOURCE') || DEFAULT_SOURCE;
}

function getRequiredEnv(env, name) {
  const value = env?.[name];
  return typeof value === 'string' ? value.trim() : '';
}

function getOptionalEnv(env, name) {
  const value = env?.[name];
  return typeof value === 'string' ? value.trim() : '';
}
