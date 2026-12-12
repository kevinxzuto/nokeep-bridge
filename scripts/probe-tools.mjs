import { config, readToken } from "../src/config.mjs";
import { chatRequest } from "../src/upstream.mjs";

// Proves two things the plan assumed: the model name is honoured with a session
// token, and tools are forwarded. Run it after filling NOOKEEP_TOKEN.
const token = readToken();
const model = process.argv[2] || config.defaultModel;

const tools = [
  {
    type: "function",
    function: {
      name: "get_weather",
      description: "Return the current weather for a city.",
      parameters: {
        type: "object",
        properties: { city: { type: "string" } },
        required: ["city"],
      },
    },
  },
];

const body = {
  model,
  messages: [{ role: "user", content: "Use the get_weather tool for Jakarta. Do not answer in prose, call the tool." }],
  tools,
};

console.log(`mode: ${token ? "session" : "anonymous"}`);
console.log(`requested model: ${model}`);

const { response } = await chatRequest(body, { token, stream: true });

console.log(`status: ${response.status}`);
for (const header of ["x-nokeep-route", "x-nokeep-route-engine", "x-nokeep-route-why", "x-innervale-credits", "x-nokeep-free-remaining"]) {
  console.log(`${header}: ${response.headers.get(header)}`);
}

if (!response.ok) {
  console.log(await response.text());
  process.exit(1);
}

const text = await response.text();
const events = [];
for (const line of text.split("\n")) {
  if (!line.startsWith("data:")) continue;
  const payload = line.slice(5).trim();
  if (!payload || payload === "[DONE]") continue;
  try {
    events.push(JSON.parse(payload));
  } catch {
    // Ignore malformed keepalive lines.
  }
}

const models = [...new Set(events.map((event) => event.model).filter(Boolean))];
const toolCalls = events.flatMap((event) => event.choices?.[0]?.delta?.tool_calls || []);
const content = events.map((event) => event.choices?.[0]?.delta?.content || "").join("");
const usage = events.find((event) => event.usage)?.usage;

console.log(`models seen upstream: ${models.join(", ") || "(none)"}`);
console.log(`tool_calls: ${toolCalls.length}`);
if (toolCalls.length) console.log(JSON.stringify(toolCalls, null, 2));
console.log(`usage: ${JSON.stringify(usage)}`);
console.log(`content: ${content.slice(0, 300)}`);

if (!toolCalls.length) {
  console.log("\nNo tool_calls. Either the token is missing/expired, the model ignores tools,");
  console.log("or the free route is active. Check x-nokeep-route-why above.");
}
