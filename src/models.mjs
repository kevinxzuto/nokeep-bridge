import { config } from "./config.mjs";
import { identities } from "./identities.mjs";

const CACHE_MS = 5 * 60 * 1000;

let cache = { at: 0, models: [] };

const BASE_ALIASES = ["auto"];

export async function listModels() {
  if (cache.models.length && Date.now() - cache.at < CACHE_MS) return cache.models;

  try {
    const response = await fetch(`${config.origin}/api/capabilities`, {
      headers: {
        origin: config.origin,
        referer: `${config.origin}/chat`,
        "user-agent":
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36",
        "x-nokeep-visitor": identities.current,
      },
    });
    if (!response.ok) throw new Error(`capabilities ${response.status}`);
    const data = await response.json();
    const ids = new Set(BASE_ALIASES);
    for (const id of data?.toolModels || []) {
      if (typeof id === "string" && id) ids.add(id);
    }
    cache = { at: Date.now(), models: [...ids] };
    return cache.models;
  } catch (error) {
    if (cache.models.length) return cache.models;
    return [...BASE_ALIASES];
  }
}

export function toModelObject(id) {
  return {
    id,
    object: "model",
    created: Math.floor(Date.now() / 1000),
    owned_by: "nokeep",
  };
}
