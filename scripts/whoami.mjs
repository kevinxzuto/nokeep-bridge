import { config, readToken } from "../src/config.mjs";
import { fetchAccount } from "../src/upstream.mjs";

const token = readToken();

if (!token) {
  console.log("No token configured.");
  console.log("Open https://nokeep.ai/chat, DevTools -> Application -> Local Storage,");
  console.log("copy the value of key `innervale:token` into .env as NOOKEEP_TOKEN.");
  process.exit(1);
}

console.log(`Token length: ${token.length}`);
console.log(`Upstream: ${config.origin}`);

const result = await fetchAccount(token);

if (result.status === 404 && result.payload?.error === "unknown_token") {
  console.log("Token rejected: unknown_token. Copy a fresh one.");
  process.exit(1);
}

if (!result.ok) {
  console.log(`Account lookup failed: HTTP ${result.status}`);
  console.log(JSON.stringify(result.payload, null, 2));
  process.exit(1);
}

console.log("Account:");
console.log(JSON.stringify(result.payload, null, 2));
