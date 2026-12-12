import { createServer } from "node:http";
import { config, readToken } from "./config.mjs";
import { chatRequest, fetchAccount, upstreamState } from "./upstream.mjs";
import { identities } from "./identities.mjs";
import { Collector, StreamTransformer, errorBody, toUpstream } from "./openai.mjs";
import { listModels, toModelObject } from "./models.mjs";

const MAX_BODY_BYTES = 32 * 1024 * 1024;

class Semaphore {
  constructor(limit) {
    this.limit = limit;
    this.active = 0;
    this.queue = [];
  }

  async acquire() {
    if (this.active < this.limit) {
      this.active += 1;
      return;
    }
    await new Promise((resolve) => this.queue.push(resolve));
    this.active += 1;
  }

  release() {
    this.active = Math.max(0, this.active - 1);
    const next = this.queue.shift();
    if (next) next();
  }
}

const semaphore = new Semaphore(config.maxConcurrency);

const accountState = { checked: false, ok: null, error: null, plan: null, tier: null };
let warnedFreeRoute = false;

// The emulated model sometimes claims the network or its tools are unavailable
// instead of calling one. Upstream's own persona encourages that, so a short
// correction gets one retry.
const REFUSAL_RE =
  /(akses web|akses internet|web access|internet access|no internet|tanpa akses|can'?t (access|reach|fetch|browse|open)|cannot (access|reach|fetch|browse|open)|unable to (access|reach|fetch|browse)|no web|not connected to the internet|tidak (bisa|dapat) (meng)?akses|nggak bisa (akses|buka)|tidak punya (akses|alat)|no tools available|don'?t have (a |any )?tools|doesn'?t have (a |any )?tools)/i;

const CORRECTION =
  "\n\nIf an appropriate function is listed and has not yet been tried, use it to check " +
  "rather than assuming a capability is unavailable. Report any actual errors accurately. " +
  "For a tool call, output a complete valid JSON object with balanced braces and escaped strings.";

function looksLikeRefusal(text) {
  if (!text) return false;
  return REFUSAL_RE.test(String(text).slice(0, 500));
}

function withCorrection(upstream) {
  const messages = upstream.messages.map((message) => ({ ...message }));
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index].role === "user") {
      messages[index].content = `${messages[index].content}${CORRECTION}`;
      return { ...upstream, messages };
    }
  }
  messages.push({ role: "user", content: CORRECTION.trim() });
  return { ...upstream, messages };
}

// Anonymous quota is per identity. When one is spent, move to the next and
// retry the same request once. Returns the new id, or null when the pool is out.
function rotateIdentity(reason) {
  if (!config.anonRotate) return null;
  const id = identities.rotate(reason);
  if (id) {
    console.log(`[nokeep-bridge] rotated anonymous identity -> ${id} (${reason})`);
    return id;
  }
  if (identities.size < config.anonPoolMax) {
    const fresh = identities.grow(reason);
    console.log(`[nokeep-bridge] pool spent, minted new identity -> ${fresh} (${reason})`);
    return fresh;
  }
  return null;
}

async function refreshAccount() {
  const token = readToken();
  if (!token) {
    accountState.checked = false;
    accountState.ok = null;
    accountState.error = "no token";
    return accountState;
  }
  try {
    const result = await fetchAccount(token);
    accountState.checked = true;
    if (result.status === 404 && result.payload?.error === "unknown_token") {
      accountState.ok = false;
      accountState.error = "unknown_token";
      return accountState;
    }
    accountState.ok = result.ok;
    accountState.error = result.ok ? null : `http ${result.status}`;
    accountState.plan = result.payload?.plan ?? result.payload?.tier ?? null;
    accountState.tier = result.payload?.tier ?? null;
  } catch (error) {
    accountState.checked = true;
    accountState.ok = false;
    accountState.error = error?.message || "lookup failed";
  }
  return accountState;
}


function log(...args) {
  if (config.debug) console.log("[nokeep-bridge]", ...args);
}

function currentMode() {
  if (readToken()) return "session";
  return config.allowAnonymous ? "anonymous" : "locked";
}

function sendJson(response, status, payload, extraHeaders = {}) {
  if (response.writableEnded || response.destroyed) return;
  const body = JSON.stringify(payload);
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
    ...extraHeaders,
  });
  response.end(body);
}

function sendError(response, status, code, message, type = "invalid_request_error") {
  sendJson(response, status, errorBody(code, message, type), { "x-bridge-mode": currentMode() });
}

async function readBody(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new Error("body too large");
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  const text = Buffer.concat(chunks).toString("utf8");
  return JSON.parse(text);
}

function authorized(request) {
  if (!config.bridgeKey) return true;
  const header = request.headers.authorization || "";
  const apiKey = request.headers["x-api-key"] || "";
  const bearer = header.startsWith("Bearer ") ? header.slice(7) : "";
  return bearer === config.bridgeKey || apiKey === config.bridgeKey;
}

async function isUnknownToken(response) {
  if (response.status === 401) return true;
  if (response.status !== 400 && response.status !== 403 && response.status !== 404) return false;
  try {
    const payload = await response.clone().json();
    return payload?.error === "unknown_token";
  } catch {
    return false;
  }
}

async function mapUpstreamError(response, responseObject) {
  let payload = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }

  const upstreamError = payload?.error;
  const message =
    (typeof payload?.message === "string" && payload.message) ||
    (typeof upstreamError === "string" && upstreamError) ||
    `Upstream returned ${response.status}`;

  let status = 502;
  let code = "upstream_error";

  if (response.status === 400) {
    status = 400;
    code = upstreamError === "context_too_large" ? "context_too_large" : "invalid_request";
  } else if (response.status === 402) {
    status = 402;
    code = "nokeep_quota_exhausted";
  } else if (response.status === 403) {
    status = 403;
    code = upstreamError === "limited" ? "upstream_rejected" : "upstream_forbidden";
  } else if (response.status === 413) {
    status = 413;
    code = "context_too_large";
  } else if (response.status === 429) {
    status = 429;
    code = "rate_limited";
  } else if (response.status >= 500) {
    status = 502;
    code = "upstream_unavailable";
  }

  const headers = { "x-bridge-mode": currentMode() };
  if (response.status === 429) headers["retry-after"] = "5";
  sendJson(responseObject, status, errorBody(code, message), headers);
}

function writeEvent(response, event) {
  if (response.writableEnded || response.destroyed) return;
  if (event.type === "chunk") {
    response.write(`data: ${JSON.stringify(event.value)}\n\n`);
  } else if (event.type === "done") {
    response.write("data: [DONE]\n\n");
  }
}

async function handleChat(request, response, body) {
  const { upstream, requestedModel, stream, toolMode } = toUpstream(body);

  const token = readToken();
  let mode = token ? "session" : config.allowAnonymous ? "anonymous" : null;

  if (!mode) {
    sendError(
      response,
      401,
      "nokeep_token_missing",
          "No nokeep session token configured. Set NOKEEP_TOKEN or data/token.txt.",
      "authentication_error"
    );
    return;
  }

  const controller = new AbortController();
  request.on("close", () => {
    if (!response.writableEnded) controller.abort();
  });

  await semaphore.acquire();
  try {
    let result = await chatRequest(upstream, {
      token,
      signal: controller.signal,
      stream,
    });

    if (token && (await isUnknownToken(result.response))) {
      await result.response.body?.cancel().catch(() => {});
      if (!config.allowAnonymous) {
        sendError(
          response,
          401,
          "nokeep_token_invalid",
          "nokeep rejected the session token. Copy a fresh one from localStorage key innervale:token.",
          "authentication_error"
        );
        return;
      }
      mode = "anonymous (expired)";
      console.warn("[nokeep-bridge] WARN session token rejected, falling back to anonymous tier");
      result = await chatRequest(upstream, { token: "", signal: controller.signal, stream });
    }

    // Anonymous quota is per identity. A 402 (quota) or 429 means this visitor id
    // is spent, so mark it, move to the next one and replay the request. Keeps
    // going until an identity succeeds or the pool hits ANON_POOL_MAX.
    if (!token && config.anonRotate && !result.response.ok) {
      const status = result.response.status;
      const worthRotating =
        (status === 402 && config.anonRotateOn402) || (status === 429 && config.anonRotateOn429);
      if (worthRotating) {
        await result.response.body?.cancel().catch(() => {});
        identities.markExhausted();
        for (let attempt = 0; attempt < config.anonPoolMax; attempt += 1) {
          const rotated = rotateIdentity(`http ${status}`);
          if (!rotated) break;
          result = await chatRequest(upstream, { token: "", signal: controller.signal, stream });
          if (result.response.ok) break;
          await result.response.body?.cancel().catch(() => {});
          identities.markExhausted();
        }
      }
    }

    if (!result.response.ok) {
      await mapUpstreamError(result.response, response);
      return;
    }

    if (!token) identities.markUsed(upstreamState.remaining);

    if (!warnedFreeRoute && mode === "session" && upstreamState.lastRouteWhy === "free") {
      warnedFreeRoute = true;
      console.warn(
        "[nokeep-bridge] WARN token present but upstream routed this request to the free tier; the token may be expired"
      );
    }

    const headers = {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store",
      connection: "keep-alive",
      "x-accel-buffering": "no",
      "x-bridge-mode": mode,
    };
    if (toolMode) headers["x-bridge-tools"] = "emulated";
    if (upstreamState.remaining !== null) headers["x-nokeep-remaining"] = String(upstreamState.remaining);
    if (upstreamState.credits !== null) headers["x-nokeep-credits"] = String(upstreamState.credits);

    if (!stream) {
      for (let attempt = 0; ; attempt += 1) {
        const collector = new Collector(requestedModel);
        const transformer = new StreamTransformer(requestedModel, { toolMode });
        const decoder = new TextDecoder();
        for await (const chunk of result.response.body) {
          for (const event of transformer.push(decoder.decode(chunk, { stream: true }))) {
            collector.add(event);
          }
        }
        for (const event of transformer.end()) collector.add(event);

        const payload = collector.result();
        const message = payload.choices[0].message;
        const hasCalls = Boolean(message.tool_calls && message.tool_calls.length);
        const gate = toolMode && attempt < config.toolRetry && !hasCalls && (transformer.invalidToolCall || looksLikeRefusal(message.content));

        if (!gate) {
          sendJson(response, 200, payload, {
            "x-bridge-mode": mode,
            ...(toolMode ? { "x-bridge-tools": "emulated" } : {}),
            ...(attempt > 0 ? { "x-bridge-retry": String(attempt) } : {}),
            ...(upstreamState.remaining !== null
              ? { "x-nokeep-remaining": String(upstreamState.remaining) }
              : {}),
          });
          return;
        }

        log("tool-mode refusal without a call, retrying with a correction");
        result = await chatRequest(withCorrection(upstream), {
          token: mode === "session" ? token : "",
          signal: controller.signal,
          stream,
        });
        if (!result.response.ok) {
          await mapUpstreamError(result.response, response);
          return;
        }
      }
    }

    // Buffer tool-enabled responses until parsing finishes: otherwise a malformed
    // call discovered at the end cannot be retried without duplicating prose.
    if (toolMode) {
      for (let attempt = 0; ; attempt += 1) {
        const transformer = new StreamTransformer(requestedModel, { toolMode });
        const decoder = new TextDecoder();
        const events = [];
        for await (const chunk of result.response.body) {
          events.push(...transformer.push(decoder.decode(chunk, { stream: true })));
        }
        events.push(...transformer.push(decoder.decode()), ...transformer.end());
        if (transformer.invalidToolCall && attempt < config.toolRetry) {
          result = await chatRequest(withCorrection(upstream), { token: mode === "session" ? token : "", signal: controller.signal, stream });
          if (!result.response.ok) {
            await mapUpstreamError(result.response, response);
            return;
          }
          continue;
        }
        response.writeHead(200, { ...headers, ...(attempt ? { "x-bridge-retry": String(attempt) } : {}) });
        for (const event of events) writeEvent(response, event);
        response.end();
        return;
      }
    }

    response.writeHead(200, headers);
    const transformer = new StreamTransformer(requestedModel, { toolMode });
    const decoder = new TextDecoder();
    for await (const chunk of result.response.body) {
      if (response.destroyed) break;
      for (const event of transformer.push(decoder.decode(chunk, { stream: true }))) {
        writeEvent(response, event);
      }
    }
    for (const event of transformer.end()) writeEvent(response, event);
    response.end();
    return;
  } catch (error) {
    if (error?.name === "AbortError") {
      response.destroy();
      return;
    }
    log("chat failed", error);
    if (!response.headersSent) {
      sendError(response, 502, "upstream_error", error?.message || "Upstream request failed", "upstream_error");
    } else {
      response.destroy();
    }
  } finally {
    semaphore.release();
  }
}

async function handleCompletion(request, response, body) {
  if (typeof body?.prompt === "string") {
    body.messages = [{ role: "user", content: body.prompt }];
  } else if (Array.isArray(body?.prompt)) {
    body.messages = [{ role: "user", content: body.prompt.join("\n") }];
  }
  if (!Array.isArray(body?.messages)) {
    sendError(response, 400, "invalid_request", "prompt or messages is required");
    return;
  }
  await handleChat(request, response, body);
}

async function handleUsage(request, response) {
  const token = readToken();
  if (!token) {
    sendError(
      response,
      401,
      "nokeep_token_missing",
      "No nokeep session token configured.",
      "authentication_error"
    );
    return;
  }
  try {
    const result = await fetchAccount(token);
    accountState.checked = true;
    accountState.ok = result.ok;
    accountState.error = result.ok ? null : result.payload?.error || `http ${result.status}`;
    if (result.status === 404 && result.payload?.error === "unknown_token") {
      sendError(
        response,
        401,
        "nokeep_token_invalid",
        "nokeep rejected the session token.",
        "authentication_error"
      );
      return;
    }
    sendJson(response, result.ok ? 200 : 502, result.payload ?? errorBody("upstream_error", "No account data"));
  } catch (error) {
    sendError(response, 502, "upstream_error", error?.message || "Account lookup failed", "upstream_error");
  }
}

const server = createServer(async (request, response) => {
  const url = new URL(request.url || "/", `http://${request.headers.host || "localhost"}`);
  const path = url.pathname.replace(/\/+$/, "") || "/";

  response.setHeader("access-control-allow-origin", "*");
  response.setHeader("access-control-allow-headers", "authorization, content-type, x-api-key");
  response.setHeader("access-control-allow-methods", "GET, POST, OPTIONS");

  if (request.method === "OPTIONS") {
    response.writeHead(204);
    response.end();
    return;
  }

  if (!authorized(request)) {
    sendError(response, 401, "invalid_api_key", "Invalid bridge API key", "authentication_error");
    return;
  }

  try {
    if (request.method === "GET" && (path === "/" || path === "/healthz")) {
      sendJson(response, 200, {
        ok: true,
        mode: currentMode(),
        upstream: config.origin,
        model: config.defaultModel,
        remaining: upstreamState.remaining,
        credits: upstreamState.credits,
        route: upstreamState.lastRoute,
        routeEngine: upstreamState.lastRouteEngine,
        routeWhy: upstreamState.lastRouteWhy,
        identity: identities.snapshot(),
        account: {
          checked: accountState.checked,
          ok: accountState.ok,
          error: accountState.error,
          plan: accountState.plan,
          tier: accountState.tier,
        },
        capabilities: {
          toolCalling: config.toolMode !== "off",
          modelSelection: false,
          webSearch: true,
          streaming: true,
          systemPromptFolded: config.foldSystem,
        },
      });
      return;
    }

    if (request.method === "GET" && path === "/v1/models") {
      const ids = await listModels();
      sendJson(response, 200, { object: "list", data: ids.map(toModelObject) });
      return;
    }

    if (request.method === "GET" && path.startsWith("/v1/models/")) {
      const id = decodeURIComponent(path.slice("/v1/models/".length));
      const ids = await listModels();
      if (!ids.includes(id)) {
        sendError(response, 404, "model_not_found", `Model ${id} is not available`);
        return;
      }
      sendJson(response, 200, toModelObject(id));
      return;
    }

    if (request.method === "POST" && path === "/v1/chat/completions") {
      const body = await readBody(request);
      await handleChat(request, response, body);
      return;
    }

    if (request.method === "POST" && path === "/v1/completions") {
      const body = await readBody(request);
      await handleCompletion(request, response, body);
      return;
    }

    if (request.method === "GET" && path === "/v1/usage") {
      await handleUsage(request, response);
      return;
    }

    if (path === "/v1/identities" || path === "/v1/identities/") {
      if (request.method === "GET") {
        sendJson(response, 200, {
          ...identities.snapshot(),
          rotate: config.anonRotate,
          poolMax: config.anonPoolMax,
          rotateOn402: config.anonRotateOn402,
          rotateOn429: config.anonRotateOn429,
        });
        return;
      }
      if (request.method === "POST") {
        const body = await readBody(request);
        const action = String(body?.action || "rotate");
        if (action === "rotate") {
          const id = rotateIdentity("api");
          sendJson(response, id ? 200 : 503, {
            ok: Boolean(id),
            identity: id,
            reason: id ? "rotated" : "pool exhausted",
            ...identities.snapshot(),
          });
          return;
        }
        if (action === "grow") {
          const id = identities.grow("api");
          sendJson(response, 200, { ok: true, identity: id, ...identities.snapshot() });
          return;
        }
        if (action === "reset") {
          identities.reset();
          sendJson(response, 200, { ok: true, ...identities.snapshot() });
          return;
        }
        sendError(response, 400, "invalid_request", "action must be rotate, grow or reset");
        return;
      }
      sendError(response, 405, "method_not_allowed", "Use GET or POST", "invalid_request_error");
      return;
    }

    if (path.startsWith("/v1/")) {
      sendError(
        response,
        501,
        "not_implemented",
        `${path} is not supported by nokeep. Chat completions only.`,
        "invalid_request_error"
      );
      return;
    }

    sendError(response, 404, "not_found", "Route not found", "invalid_request_error");
  } catch (error) {
    if (error instanceof SyntaxError) {
      sendError(response, 400, "invalid_json", "Request body is not valid JSON");
      return;
    }
    if (error?.message === "body too large") {
      sendError(response, 413, "request_too_large", "Request body exceeds 32 MB");
      return;
    }
    log("unhandled", error);
    sendError(response, 500, "internal_error", error?.message || "Internal error", "server_error");
  }
});

server.listen(config.port, config.host, () => {
  console.log(
    `[nokeep-bridge] listening on http://${config.host}:${config.port} (mode: ${currentMode()})`
  );
  if (currentMode() === "anonymous") {
    console.warn(
      "[nokeep-bridge] WARN no session token: running on the anonymous tier (tool calls are emulated)"
    );
  } else if (currentMode() === "session") {
    refreshAccount().then(() => {
      if (accountState.ok === false) {
        console.warn(
          `[nokeep-bridge] WARN session token check failed: ${accountState.error}. Requests will likely be routed to the free tier.`
        );
      } else if (accountState.ok === true) {
        console.log(
          `[nokeep-bridge] session token accepted (plan: ${accountState.plan ?? "unknown"}, tier: ${accountState.tier ?? "unknown"})`
        );
      }
    });
  }
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    server.close(() => process.exit(0));
  });
}
