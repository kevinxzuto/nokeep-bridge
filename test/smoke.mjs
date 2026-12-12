import { spawn } from "node:child_process";
import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const PORT = 8799;
const BASE = `http://127.0.0.1:${PORT}`;
const KEY = "smoke-key";

const child = spawn(process.execPath, [join(ROOT, "src/server.mjs")], {
  env: {
    ...process.env,
    PORT: String(PORT),
    HOST: "127.0.0.1",
    BRIDGE_KEY: KEY,
    ALLOW_ANONYMOUS: "1",
    DEBUG: "0",
  },
  stdio: ["ignore", "pipe", "pipe"],
});

const output = [];
child.stdout.on("data", (chunk) => output.push(chunk.toString()));
child.stderr.on("data", (chunk) => output.push(chunk.toString()));

async function waitForHealth() {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    try {
      const response = await fetch(`${BASE}/healthz`, {
        headers: { authorization: `Bearer ${KEY}` },
      });
      if (response.ok) return;
    } catch {
      // Server not listening yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`server did not start:\n${output.join("")}`);
}

const headers = { authorization: `Bearer ${KEY}`, "content-type": "application/json" };

let failures = 0;

async function test(name, fn) {
  try {
    await fn();
    console.log(`PASS ${name}`);
  } catch (error) {
    failures += 1;
    console.log(`FAIL ${name}: ${error.message}`);
  }
}

try {
  await waitForHealth();

  await test("healthz reports mode", async () => {
    const response = await fetch(`${BASE}/healthz`, { headers });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.ok, true);
    assert.ok(["session", "anonymous", "locked"].includes(body.mode));
  });

  await test("auth rejects wrong key", async () => {
    const response = await fetch(`${BASE}/v1/models`, {
      headers: { authorization: "Bearer wrong" },
    });
    assert.equal(response.status, 401);
    const body = await response.json();
    assert.equal(body.error.code, "invalid_api_key");
  });

  await test("models list", async () => {
    const response = await fetch(`${BASE}/v1/models`, { headers });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.object, "list");
    assert.ok(body.data.some((model) => model.id === "auto"));
  });

  await test("unknown model 404", async () => {
    const response = await fetch(`${BASE}/v1/models/definitely-not-a-model`, { headers });
    assert.equal(response.status, 404);
  });

  await test("chat non-stream", async () => {
    const response = await fetch(`${BASE}/v1/chat/completions`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: "auto",
        messages: [{ role: "user", content: "Reply with exactly: bridge ok" }],
        stream: false,
      }),
      signal: AbortSignal.timeout(120000),
    });
    const text = await response.text();
    assert.equal(response.status, 200, text.slice(0, 400));
    const body = JSON.parse(text);
    assert.equal(body.object, "chat.completion");
    assert.equal(body.choices[0].message.role, "assistant");
    assert.ok(body.choices[0].message.content.length > 0);
  });

  await test("chat stream", async () => {
    const response = await fetch(`${BASE}/v1/chat/completions`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: "auto",
        messages: [{ role: "user", content: "Say hello" }],
        stream: true,
      }),
      signal: AbortSignal.timeout(120000),
    });
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type") || "", /text\/event-stream/);
    const text = await response.text();
    assert.ok(text.includes('"chat.completion.chunk"'), "no chunk object");
    assert.ok(text.trimEnd().endsWith("[DONE]"), "stream does not end with [DONE]");
    const chunks = text
      .split("\n")
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim())
      .filter((line) => line && line !== "[DONE]")
      .map((line) => JSON.parse(line));
    assert.ok(chunks.every((chunk) => chunk.model === "auto"), "model not rewritten");
  });

  await test("legacy completions", async () => {
    const response = await fetch(`${BASE}/v1/completions`, {
      method: "POST",
      headers,
      body: JSON.stringify({ model: "auto", prompt: "Say hi", stream: false }),
      signal: AbortSignal.timeout(120000),
    });
    const text = await response.text();
    assert.equal(response.status, 200, text.slice(0, 400));
    const body = JSON.parse(text);
    assert.ok(body.choices[0].message.content.length > 0);
  });

  await test("embeddings return 501", async () => {
    const response = await fetch(`${BASE}/v1/embeddings`, {
      method: "POST",
      headers,
      body: JSON.stringify({ input: "x", model: "auto" }),
    });
    assert.equal(response.status, 501);
    const body = await response.json();
    assert.equal(body.error.code, "not_implemented");
  });

  await test("invalid json 400", async () => {
    const response = await fetch(`${BASE}/v1/chat/completions`, {
      method: "POST",
      headers,
      body: "{not json",
    });
    assert.equal(response.status, 400);
    const body = await response.json();
    assert.equal(body.error.code, "invalid_json");
  });

  const tools = [
    {
      type: "function",
      function: {
        name: "write_file",
        description: "Write text to a file",
        parameters: {
          type: "object",
          properties: { path: { type: "string" }, content: { type: "string" } },
          required: ["path", "content"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "read_file",
        description: "Read a file from disk",
        parameters: {
          type: "object",
          properties: { path: { type: "string" } },
          required: ["path"],
        },
      },
    },
  ];

  await test("tools are emulated into tool_calls", async () => {
    const response = await fetch(`${BASE}/v1/chat/completions`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: "auto",
        stream: false,
        tools,
        messages: [{ role: "user", content: "Create notes.txt containing: hello agent" }],
      }),
      signal: AbortSignal.timeout(120000),
    });
    const text = await response.text();
    assert.equal(response.status, 200, text.slice(0, 400));
    assert.equal(response.headers.get("x-bridge-tools"), "emulated");
    const body = JSON.parse(text);
    const choice = body.choices[0];
    assert.equal(choice.finish_reason, "tool_calls");
    const call = choice.message.tool_calls?.[0];
    assert.ok(call, "no tool_calls in the response");
    assert.equal(call.type, "function");
    assert.equal(call.function.name, "write_file");
    const args = JSON.parse(call.function.arguments);
    assert.equal(args.path, "notes.txt");
    assert.match(String(args.content), /hello agent/);
  });

  await test("tool results feed back into the next turn", async () => {
    const first = await fetch(`${BASE}/v1/chat/completions`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: "auto",
        stream: false,
        tools,
        messages: [{ role: "user", content: "Read config.json and tell me the port number only." }],
      }),
      signal: AbortSignal.timeout(120000),
    });
    const call = (await first.json()).choices[0].message.tool_calls?.[0];
    assert.ok(call, "first turn produced no tool call");
    assert.equal(call.function.name, "read_file");

    const second = await fetch(`${BASE}/v1/chat/completions`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: "auto",
        stream: false,
        tools,
        messages: [
          { role: "user", content: "Read config.json and tell me the port number only." },
          { role: "assistant", content: null, tool_calls: [call] },
          {
            role: "tool",
            tool_call_id: call.id,
            name: call.function.name,
            content: '{"ok":true,"content":"{\\"port\\":8787}"}',
          },
        ],
      }),
      signal: AbortSignal.timeout(120000),
    });
    const text = await second.json();
    const message = text.choices[0].message;
    const answer = String(message.content || "");
    assert.equal(message.tool_calls, undefined, "should answer, not call again");
    assert.match(answer, /8787/, `answer did not use the tool result: ${answer.slice(0, 200)}`);
  });

  await test("tool_choice none skips emulation", async () => {
    const response = await fetch(`${BASE}/v1/chat/completions`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: "auto",
        stream: false,
        tools,
        tool_choice: "none",
        messages: [{ role: "user", content: "Say the word: apple" }],
      }),
      signal: AbortSignal.timeout(120000),
    });
    const body = await response.json();
    assert.equal(response.headers.get("x-bridge-tools"), null);
    assert.equal(body.choices[0].message.tool_calls, undefined);
  });
} finally {
  child.kill("SIGTERM");
}

console.log(failures ? `\n${failures} test(s) failed` : "\nall tests passed");
process.exit(failures ? 1 : 0);
