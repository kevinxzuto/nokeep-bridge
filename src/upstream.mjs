import { pbkdf2 } from "node:crypto";
import { config } from "./config.mjs";
import { identities } from "./identities.mjs";

const USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36";

const RETRY_WAITS = [1000, 2000, 4000, 8000];

export const upstreamState = {
  remaining: null,
  credits: null,
  lastRoute: null,
  lastRouteEngine: null,
  lastRouteWhy: null,
  lastReceipt: null,
};

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException("Aborted", "AbortError"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    function onAbort() {
      clearTimeout(timer);
      reject(new DOMException("Aborted", "AbortError"));
    }
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function toBase64Url(text) {
  return Buffer.from(text, "utf8").toString("base64url");
}

// The app sends this header on retry after a 402 verification challenge.
// With a proof the payload is only { k }; without one it carries the
// browser fingerprint flags, which the bridge leaves neutral.
export function freeguardHeader(proof) {
  if (!proof) return toBase64Url(JSON.stringify({ d: null, p: 0, b: 0 }));
  return toBase64Url(JSON.stringify({ k: proof }));
}

function decodeHex(value) {
  return Buffer.from(String(value || ""), "hex");
}

// Solve the PBKDF2 proof-of-work: hash nonce || counter_be32 with salt until the
// derived key starts with keyPrefix. Same work the web client does.
export async function solveProof(challenge, timeoutMs = 60000) {
  const params = challenge?.parameters;
  if (!params || typeof params.nonce !== "string" || typeof params.salt !== "string") return null;

  const nonce = decodeHex(params.nonce);
  const salt = decodeHex(params.salt);
  const keyPrefix = String(params.keyPrefix || "");
  const iterations = Number(params.cost) || 100000;
  const keyLength = Number(params.keyLength) || 32;
  const algorithm = String(params.algorithm || "SHA-256").startsWith("PBKDF2/")
    ? String(params.algorithm).slice(7)
    : String(params.algorithm || "SHA-256");

  const buffer = Buffer.alloc(nonce.length + 4);
  nonce.copy(buffer, 0);
  const startedAt = Date.now();

  for (let counter = 0; ; counter += 1) {
    if (Date.now() - startedAt > timeoutMs) return null;
    buffer.writeUInt32BE(counter, nonce.length);
    const derived = await new Promise((resolve, reject) => {
      pbkdf2(buffer, salt, iterations, keyLength, algorithm, (err, key) => {
        if (err) reject(err);
        else resolve(key);
      });
    });
    const hex = derived.toString("hex");
    if (!keyPrefix || hex.startsWith(keyPrefix)) {
      return {
        challenge,
        solution: { counter, derivedKey: hex, time: Date.now() - startedAt },
      };
    }
  }
}

function baseHeaders({ token, stream, proof }) {
  const headers = {
    "content-type": "application/json",
    origin: config.origin,
    referer: `${config.origin}/chat`,
    "user-agent": USER_AGENT,
    "accept-language": "en-US,en;q=0.9",
    accept: stream ? "text/event-stream" : "application/json",
    "x-nokeep-visitor": identities.current,
  };
  if (token) headers["x-innervale-token"] = token;
  if (proof) headers["x-freeguard"] = freeguardHeader(proof);
  return headers;
}

function captureMeta(response) {
  const read = (name) => {
    const value = response.headers.get(name);
    return value === null ? null : value;
  };
  const remaining = read("x-nokeep-free-remaining");
  if (remaining !== null && Number.isFinite(Number(remaining))) {
    upstreamState.remaining = Number(remaining);
  }
  const credits = read("x-innervale-credits");
  if (credits !== null && Number.isFinite(Number(credits))) {
    upstreamState.credits = Number(credits);
  }
  const route = read("x-nokeep-route");
  if (route) upstreamState.lastRoute = route;
  const engine = read("x-nokeep-route-engine");
  if (engine) upstreamState.lastRouteEngine = engine;
  const why = read("x-nokeep-route-why");
  if (why) upstreamState.lastRouteWhy = why;
  const receipt = read("x-nokeep-chat-receipt");
  if (receipt) upstreamState.lastReceipt = receipt;
}

function looksLikeJson(response) {
  return (response.headers.get("content-type") || "").includes("application/json");
}

// POST /api/chat with retry and automatic proof-of-work on 402 verification.
export async function chatRequest(body, { token, signal, stream = true } = {}) {
  let proof = null;
  let attempt = 0;

  for (;;) {
    let response;
    try {
      response = await fetch(`${config.origin}/api/chat`, {
        method: "POST",
        headers: baseHeaders({ token, stream, proof }),
        body: JSON.stringify(body),
        signal,
      });
    } catch (error) {
      if (signal?.aborted || error?.name === "AbortError") throw error;
      if (attempt >= config.retry) throw error;
      await sleep(RETRY_WAITS[Math.min(attempt, RETRY_WAITS.length - 1)], signal);
      attempt += 1;
      continue;
    }

    captureMeta(response);

    if (response.status === 402) {
      let payload = null;
      try {
        payload = await response.clone().json();
      } catch {
        payload = null;
      }
      if (payload?.error === "verify" && payload.challenge && !proof) {
        proof = await solveProof(payload.challenge);
        if (proof) continue;
      }
      return { response, tokenUsed: Boolean(token), proofUsed: Boolean(proof) };
    }

    if (
      (response.status === 502 || response.status === 503) &&
      attempt < config.retry
    ) {
      // 503 check_unavailable arrives as JSON and is transient: the free-tier
      // browser check was busy. Retry it like a bare 502/503.
      await response.body?.cancel().catch(() => {});
      await sleep(RETRY_WAITS[Math.min(attempt, RETRY_WAITS.length - 1)], signal);
      attempt += 1;
      continue;
    }

    return { response, tokenUsed: Boolean(token), proofUsed: Boolean(proof) };
  }
}

export async function fetchAccount(token, signal) {
  const response = await fetch(`${config.origin}/api/billing/account`, {
    headers: baseHeaders({ token, stream: false }),
    signal,
  });
  let payload = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }
  return { status: response.status, ok: response.ok, payload };
}

export { baseHeaders };
