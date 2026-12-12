import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const DATA_DIR = join(ROOT, "data");
const STATE_PATH = join(DATA_DIR, "state.json");
const TOKEN_PATH = join(DATA_DIR, "token.txt");

function loadDotEnv() {
  const envPath = join(ROOT, ".env");
  if (!existsSync(envPath)) return;
  let text = "";
  try {
    text = readFileSync(envPath, "utf8");
  } catch {
    return;
  }
  for (const line of text.split("\n")) {
    const match = line.match(/^\s*([A-Za-z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (!match) continue;
    const key = match[1];
    let value = match[2];
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) process.env[key] = value;
  }
}

loadDotEnv();

function str(name, fallback) {
  const value = process.env[name];
  return value === undefined || value === "" ? fallback : String(value);
}

function num(name, fallback) {
  const value = Number(process.env[name]);
  return Number.isFinite(value) ? value : fallback;
}

function bool(name, fallback) {
  const value = process.env[name];
  if (value === undefined || value === "") return fallback;
  return /^(1|true|yes|on)$/i.test(String(value));
}

function loadVisitor() {
  const configured = str("NOKEEP_VISITOR", "");
  if (configured && /^[a-z0-9]{16,48}$/i.test(configured)) return configured.toLowerCase();
  try {
    const state = JSON.parse(readFileSync(STATE_PATH, "utf8"));
    if (state && typeof state.visitor === "string" && /^[a-z0-9]{16,48}$/i.test(state.visitor)) {
      return state.visitor;
    }
  } catch {
    // No usable state file yet.
  }
  const visitor = randomBytes(16).toString("hex");
  try {
    mkdirSync(DATA_DIR, { recursive: true });
    writeFileSync(STATE_PATH, JSON.stringify({ visitor }, null, 2) + "\n");
  } catch {
    // A read-only checkout still works, the visitor just stops being stable.
  }
  return visitor;
}

let tokenCache = { value: "", mtimeMs: 0 };

// The env token wins. data/token.txt is re-read when its mtime changes so the
// bridge can pick up a new session without a restart.
export function readToken() {
  const fromEnv = str("NOKEEP_TOKEN", "");
  if (fromEnv) return fromEnv.trim();
  try {
    const stat = statSync(TOKEN_PATH);
    if (stat.mtimeMs !== tokenCache.mtimeMs) {
      tokenCache = { value: readFileSync(TOKEN_PATH, "utf8").trim(), mtimeMs: stat.mtimeMs };
    }
    return tokenCache.value;
  } catch {
    return tokenCache.value;
  }
}

export const config = {
  root: ROOT,
  port: num("PORT", 8787),
  host: str("HOST", "127.0.0.1"),
  bridgeKey: str("BRIDGE_KEY", ""),
  origin: str("NOKEEP_ORIGIN", "https://nokeep.ai").replace(/\/$/, ""),
  visitor: loadVisitor(),
  allowAnonymous: bool("ALLOW_ANONYMOUS", true),
  defaultModel: str("NOKEEP_DEFAULT_MODEL", "auto"),
  webSearch: bool("NOKEEP_WEB_SEARCH", false),
  reasoning: str("REASONING", "keep").toLowerCase() === "drop" ? "drop" : "keep",
  // Tools are emulated in-band because upstream drops the OpenAI schema.
  toolMode: str("TOOL_MODE", "on").toLowerCase() === "off" ? "off" : "on",
  // Upstream discards system messages, so fold them into the first user turn.
  foldSystem: bool("FOLD_SYSTEM", true),
  // Retries when the model claims it has no tools/web access instead of calling one.
  toolRetry: Math.max(0, num("TOOL_RETRY", 1)),
  maxConcurrency: Math.max(1, num("MAX_CONCURRENCY", 2)),
  retry: Math.max(0, num("RETRY", 3)),
  debug: bool("DEBUG", false),

  // Anonymous identity pool. The free tier is keyed by x-nokeep-visitor, so a
  // fresh id is a fresh quota. Rotating walks the pool; when it is all spent the
  // bridge can mint new ids up to ANON_POOL_MAX.
  anonRotate: bool("ANON_ROTATE", true),
  anonPoolMax: Math.max(1, num("ANON_POOL_MAX", 20)),
  anonRotateOn402: bool("ANON_ROTATE_ON_402", true),
  anonRotateOn429: bool("ANON_ROTATE_ON_429", false),
  anonCooldownMs: Math.max(0, num("ANON_COOLDOWN_MS", 0)),
};

export { ROOT, DATA_DIR, TOKEN_PATH };
