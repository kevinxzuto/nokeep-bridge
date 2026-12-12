import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { DATA_DIR } from "./config.mjs";

const STATE_PATH = `${DATA_DIR}/state.json`;
const ID_RE = /^[a-z0-9]{16,48}$/i;

function newId() {
  return randomBytes(16).toString("hex");
}

function readState() {
  try {
    const raw = JSON.parse(readFileSync(STATE_PATH, "utf8"));
    return raw && typeof raw === "object" ? raw : {};
  } catch {
    return {};
  }
}

function writeState(state) {
  try {
    mkdirSync(DATA_DIR, { recursive: true });
    writeFileSync(STATE_PATH, JSON.stringify(state, null, 2) + "\n");
  } catch {
    // A read-only checkout still works; the pool just stops being durable.
  }
}

// The anonymous tier is keyed by the x-nokeep-visitor header, so a fresh id is a
// fresh identity with a fresh quota. This keeps a pool of them and walks it.
const state = readState();

const pool = Array.isArray(state.pool)
  ? state.pool
      .filter((entry) => entry && typeof entry.id === "string" && ID_RE.test(entry.id))
      .map((entry) => ({
        id: entry.id.toLowerCase(),
        used: Number(entry.used) || 0,
        exhausted: Boolean(entry.exhausted),
        lastUsed: Number(entry.lastUsed) || 0,
      }))
  : [];

let index = Number.isInteger(state.index) && state.index >= 0 ? state.index : 0;
if (index >= pool.length) index = 0;

if (!pool.length) {
  const legacy =
    typeof state.visitor === "string" && ID_RE.test(state.visitor)
      ? state.visitor.toLowerCase()
      : newId();
  pool.push({ id: legacy, used: 0, exhausted: false, lastUsed: 0 });
  index = 0;
}

const log = [];

function persist() {
  writeState({ visitor: pool[index].id, index, pool });
}

function entry() {
  return pool[index];
}

export const identities = {
  get current() {
    return entry().id;
  },

  get index() {
    return index;
  },

  get size() {
    return pool.length;
  },

  get exhausted() {
    return pool.every((item) => item.exhausted);
  },

  snapshot() {
    return {
      current: entry().id,
      index,
      size: pool.length,
      exhausted: identities.exhausted,
      pool: pool.map((item, position) => ({
        id: item.id,
        active: position === index,
        used: item.used,
        exhausted: item.exhausted,
        lastUsed: item.lastUsed || null,
      })),
      rotations: log.slice(-20),
    };
  },

  // Called after a request so the pool knows which identity burned its quota.
  markUsed(remaining) {
    const item = entry();
    item.used += 1;
    item.lastUsed = Date.now();
    if (remaining !== null && remaining !== undefined && Number(remaining) <= 0) {
      item.exhausted = true;
    }
    persist();
  },

  markExhausted() {
    entry().exhausted = true;
    persist();
  },

  // Moves to the next identity that still has quota. Returns the new id, or null
  // when every identity in the pool is spent.
  rotate(reason = "manual") {
    for (let step = 1; step <= pool.length; step += 1) {
      const next = (index + step) % pool.length;
      if (pool[next].exhausted) continue;
      const from = entry().id;
      index = next;
      entry().lastUsed = Date.now();
      log.push({ at: Date.now(), from, to: entry().id, reason });
      persist();
      return entry().id;
    }
    return null;
  },

  // Adds a fresh identity. Used when the whole pool is spent.
  grow(reason = "manual") {
    const id = newId();
    pool.push({ id, used: 0, exhausted: false, lastUsed: Date.now() });
    index = pool.length - 1;
    log.push({ at: Date.now(), from: null, to: id, reason });
    persist();
    return id;
  },

  reset() {
    for (const item of pool) {
      item.exhausted = false;
      item.used = 0;
    }
    persist();
  },
};

persist();
