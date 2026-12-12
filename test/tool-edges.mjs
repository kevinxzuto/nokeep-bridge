// Edge cases for the tool emulation layer.
//
// Part A exercises the parser deterministically (no network).
// Part B spawns the bridge and hits the live upstream, so it costs quota and can
// be stochastic. Failures in B are reported, not thrown.

import { spawn } from "node:child_process";
import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseToolCalls, buildToolPrompt, flattenMessages } from "../src/toolshim.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const PORT = 8798;
const BASE = `http://127.0.0.1:${PORT}`;
const KEY = "edge-key";

let failures = 0;
let passes = 0;

async function check(name, fn) {
  try {
    await fn();
    passes += 1;
    console.log(`PASS ${name}`);
  } catch (error) {
    failures += 1;
    console.log(`FAIL ${name}: ${error.message}`);
  }
}

// ---------------------------------------------------------------- part A
console.log("\n# parser");

await check("single JSON block", () => {
  const { content, calls } = parseToolCalls(
    '<tool_call>{"name":"a","arguments":{"x":1}}</tool_call>'
  );
  assert.equal(content, "");
  assert.deepEqual(calls, [{ name: "a", arguments: '{"x":1}' }]);
});

await check("Qwen XML form", () => {
  const { calls } = parseToolCalls(
    "<tool_call>\n<function=write_file>\n<parameter=path>\na.txt\n</parameter>\n<parameter=size>\n3\n</parameter>\n</function>\n</tool_call>"
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0].name, "write_file");
  assert.deepEqual(JSON.parse(calls[0].arguments), { path: "a.txt", size: 3 });
});

await check("unclosed block salvaged", () => {
  const { calls } = parseToolCalls('<tool_call>{"name":"a","arguments":{"x":1}}');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].name, "a");
});

await check("unparsable block fails closed", () => {
  const { content, calls } = parseToolCalls("<tool_call>not json at all");
  assert.equal(calls.length, 0);
  assert.match(content, /invalid tool call/);
  assert.doesNotMatch(content, /<tool_call>/);
});

await check("extra closing brace does not execute or leak", () => {
  const { content, calls } = parseToolCalls('<tool_call>{"name":"edit","arguments":{"path":"a"}}}</tool_call>');
  assert.equal(calls.length, 0);
  assert.match(content, /invalid tool call/);
  assert.doesNotMatch(content, /<tool_call>/);
});

await check("prose around two calls", () => {
  const { content, calls } = parseToolCalls(
    'One.\n<tool_call>{"name":"a","arguments":{}}</tool_call>\n<tool_call>{"name":"b","arguments":{}}</tool_call>\nDone.'
  );
  assert.equal(content, "One.\n\nDone.");
  assert.deepEqual(calls.map((c) => c.name), ["a", "b"]);
});

await check("arguments passed as a JSON string", () => {
  const { calls } = parseToolCalls(
    '<tool_call>{"name":"run","arguments":"{\\"cmd\\":\\"ls\\"}"}</tool_call>'
  );
  assert.deepEqual(JSON.parse(calls[0].arguments), { cmd: "ls" });
});

await check("nested objects and arrays survive", () => {
  const payload = { name: "save", arguments: { rows: [{ a: 1, b: [1, 2] }], meta: { ok: true } } };
  const { calls } = parseToolCalls(`<tool_call>${JSON.stringify(payload)}</tool_call>`);
  assert.deepEqual(JSON.parse(calls[0].arguments), payload.arguments);
});

await check("closing tag inside an argument string", () => {
  const payload = { name: "write", arguments: { text: "</tool_call> and more" } };
  const { content, calls } = parseToolCalls(`<tool_call>${JSON.stringify(payload)}</tool_call>`);
  assert.equal(calls.length, 1);
  assert.equal(JSON.parse(calls[0].arguments).text, "</tool_call> and more");
  assert.equal(content, "");
});

await check("unicode and emoji arguments", () => {
  const payload = { name: "say", arguments: { text: "héllo 🍍 日本語" } };
  const { calls } = parseToolCalls(`<tool_call>${JSON.stringify(payload)}</tool_call>`);
  assert.equal(JSON.parse(calls[0].arguments).text, "héllo 🍍 日本語");
});

await check("TOOL_CALL: line form", () => {
  const { content, calls } = parseToolCalls('TOOL_CALL: {"name":"a","arguments":{"x":2}}\nAfter.');
  assert.equal(calls.length, 1);
  assert.equal(content, "After.");
});

await check("newlines in arguments", () => {
  const payload = { name: "write", arguments: { content: "line1\nline2\n" } };
  const { calls } = parseToolCalls(`<tool_call>${JSON.stringify(payload)}</tool_call>`);
  assert.equal(JSON.parse(calls[0].arguments).content, "line1\nline2\n");
});

await check("no tool call at all", () => {
  const { content, calls } = parseToolCalls("Just an answer.");
  assert.equal(calls.length, 0);
  assert.equal(content, "Just an answer.");
});

await check("prompt marks optional arguments", () => {
  const prompt = buildToolPrompt(
    [
      {
        type: "function",
        function: {
          name: "f",
          parameters: {
            type: "object",
            properties: { a: { type: "string" }, b: { type: "number" } },
            required: ["a"],
          },
        },
      },
    ],
    "auto"
  );
  assert.match(prompt, /a: string/);
  assert.match(prompt, /b\?: number/);
  assert.match(prompt, /Never say you have no tools/);
});

await check("tool_choice required adds a demand", () => {
  const tools = [{ type: "function", function: { name: "f", parameters: { type: "object", properties: {} } } }];
  assert.match(buildToolPrompt(tools, "required"), /must emit at least one tool call/);
  assert.doesNotMatch(buildToolPrompt(tools, "auto"), /must emit at least one/);
});

await check("flatten folds system and tool roles", () => {
  const out = flattenMessages([
    { role: "system", content: "S" },
    { role: "user", content: "u1" },
    { role: "assistant", content: "", tool_calls: [{ function: { name: "f", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "1", content: "result" },
    { role: "user", content: "u2" },
  ]);
  assert.equal(out[0].role, "user");
  assert.match(out[0].content, /^S\n\nu1$/);
  assert.match(out[1].content, /<tool_call>/);
  assert.match(out[2].content, /TOOL_RESULT: result\n\nu2/);
});

await check("flatten keeps image parts out of the text", () => {
  const out = flattenMessages([
    { role: "user", content: [{ type: "text", text: "look" }, { type: "image_url", image_url: { url: "x" } }] },
  ]);
  assert.equal(out[0].content, "look");
});

await check("flatten handles only-assistant transcript", () => {
  const out = flattenMessages([{ role: "system", content: "S" }, { role: "assistant", content: "a" }]);
  assert.equal(out[0].role, "user");
  assert.equal(out[0].content, "S");
});

// ---------------------------------------------------------------- part B
console.log("\n# live bridge");

const child = spawn(process.execPath, [join(ROOT, "src/server.mjs")], {
  env: {
    ...process.env,
    PORT: String(PORT),
    HOST: "127.0.0.1",
    BRIDGE_KEY: KEY,
    ALLOW_ANONYMOUS: "1",
    DEBUG: "0",
    TOOL_RETRY: "1",
  },
  stdio: ["ignore", "pipe", "pipe"],
});

const output = [];
child.stdout.on("data", (chunk) => output.push(chunk.toString()));
child.stderr.on("data", (chunk) => output.push(chunk.toString()));

async function waitForHealth() {
  for (let attempt = 0; attempt < 80; attempt += 1) {
    try {
      const response = await fetch(`${BASE}/healthz`, {
        headers: { authorization: `Bearer ${KEY}` },
      });
      if (response.ok) return;
    } catch {
      // Not listening yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`server did not start:\n${output.join("")}`);
}

const headers = { authorization: `Bearer ${KEY}`, "content-type": "application/json" };

const writeTool = {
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
};

async function complete(body) {
  const response = await fetch(`${BASE}/v1/chat/completions`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(180000),
  });
  const text = await response.text();
  if (!(response.headers.get("content-type") || "").includes("event-stream")) {
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      // Leave null so the assertion shows the raw body.
    }
    return { response, json, text, streamed: false };
  }
  const events = text
    .split("\n")
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).trim())
    .filter((line) => line && line !== "[DONE]")
    .map((line) => JSON.parse(line));
  return { response, events, text, streamed: true };
}

function messageOf(result) {
  if (result.streamed) {
    const calls = [];
    let content = "";
    let finish = null;
    for (const event of result.events) {
      const choice = event.choices?.[0];
      if (!choice) continue;
      if (choice.finish_reason) finish = choice.finish_reason;
      if (choice.delta?.content) content += choice.delta.content;
      for (const call of choice.delta?.tool_calls || []) calls.push(call);
    }
    return { content, calls, finish };
  }
  const choice = result.json.choices[0];
  return {
    content: choice.message.content || "",
    calls: choice.message.tool_calls || [],
    finish: choice.finish_reason,
  };
}

function argsOf(call) {
  const raw = call.function?.arguments;
  assert.ok(typeof raw === "string", "arguments must be a JSON string");
  return JSON.parse(raw);
}

try {
  await waitForHealth();

  await check("tool_choice: required forces a call", async () => {
    const result = await complete({
      model: "auto",
      stream: false,
      tools: [writeTool],
      tool_choice: "required",
      messages: [{ role: "user", content: "Say the word apple." }],
    });
    const message = messageOf(result);
    assert.equal(message.finish, "tool_calls", `finish was ${message.finish}`);
    assert.ok(message.calls.length >= 1);
  });

  await check("tool_choice pins one function", async () => {
    const result = await complete({
      model: "auto",
      stream: false,
      tools: [
        writeTool,
        { type: "function", function: { name: "read_file", parameters: { type: "object", properties: { path: { type: "string" } } } } },
      ],
      tool_choice: { type: "function", function: { name: "read_file" } },
      messages: [{ role: "user", content: "Read notes.txt" }],
    });
    const message = messageOf(result);
    assert.equal(message.calls[0]?.function?.name, "read_file");
  });

  await check("zero-argument tool", async () => {
    const result = await complete({
      model: "auto",
      stream: false,
      tools: [
        {
          type: "function",
          function: { name: "list_jobs", description: "List background jobs", parameters: { type: "object", properties: {} } },
        },
      ],
      messages: [{ role: "user", content: "Are there any background jobs running? Use list_jobs." }],
    });
    const message = messageOf(result);
    assert.equal(message.calls[0]?.function?.name, "list_jobs");
    assert.deepEqual(argsOf(message.calls[0]), {});
  });

  await check("complex arguments stay valid JSON", async () => {
    const tool = {
      type: "function",
      function: {
        name: "save_report",
        description: "Save a structured report",
        parameters: {
          type: "object",
          properties: {
            title: { type: "string" },
            sections: { type: "array", items: { type: "object", properties: { heading: { type: "string" }, text: { type: "string" } } } },
            tags: { type: "array", items: { type: "string" } },
          },
          required: ["title", "sections"],
        },
      },
    };
    const result = await complete({
      model: "auto",
      stream: false,
      tools: [tool],
      messages: [
        {
          role: "user",
          content:
            "Call save_report with title 'Q4', three sections (Intro, Risk, Plan) each with one short sentence, tags ['finance','risk'].",
        },
      ],
    });
    const message = messageOf(result);
    const args = argsOf(message.calls[0]);
    assert.equal(message.calls[0].function.name, "save_report");
    assert.ok(Array.isArray(args.sections) && args.sections.length >= 2, "sections missing");
    assert.ok(Array.isArray(args.tags), "tags missing");
  });

  await check("picks the right tool from 60", async () => {
    const many = Array.from({ length: 59 }, (_, index) => ({
      type: "function",
      function: { name: `tool_${index}`, description: `Unrelated helper ${index}`, parameters: { type: "object", properties: { x: { type: "string" } } } },
    }));
    many.push({
      type: "function",
      function: {
        name: "send_email",
        description: "Send an email message",
        parameters: { type: "object", properties: { to: { type: "string" }, subject: { type: "string" } }, required: ["to", "subject"] },
      },
    });
    const result = await complete({
      model: "auto",
      stream: false,
      tools: many,
      messages: [{ role: "user", content: "Email a@b.com with subject 'hi'. Use send_email." }],
    });
    const message = messageOf(result);
    assert.equal(message.calls[0]?.function?.name, "send_email", `picked ${message.calls[0]?.function?.name}`);
  });

  await check("hallucinated tool name does not break the reply", async () => {
    const result = await complete({
      model: "auto",
      stream: false,
      tools: [writeTool],
      messages: [{ role: "user", content: "Use the deploy_to_production tool to ship version 2." }],
    });
    const message = messageOf(result);
    const names = message.calls.map((call) => call.function.name);
    assert.ok(!names.includes("write_file"), "must not invent a call to an unrelated tool");
    assert.ok(message.content.length > 0 || names.length > 0, "empty answer");
  });

  await check("tool result without a name still works", async () => {
    const first = await complete({
      model: "auto",
      stream: false,
      tools: [writeTool, { type: "function", function: { name: "read_file", parameters: { type: "object", properties: { path: { type: "string" } } } } }],
      messages: [{ role: "user", content: "Read config.json and tell me the port." }],
    });
    const call = messageOf(first).calls[0];
    assert.ok(call, "no call");
    const second = await complete({
      model: "auto",
      stream: false,
      tools: [writeTool],
      messages: [
        { role: "user", content: "Read config.json and tell me the port." },
        { role: "assistant", content: null, tool_calls: [call] },
        { role: "tool", tool_call_id: call.id, content: '{"port":9090}' },
      ],
    });
    const message = messageOf(second);
    assert.match(String(message.content), /9090/, `got: ${message.content.slice(0, 120)}`);
  });

  await check("three-turn tool loop keeps context", async () => {
    const tools = [
      { type: "function", function: { name: "read_file", parameters: { type: "object", properties: { path: { type: "string" } } } } },
      { type: "function", function: { name: "write_file", parameters: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } } } } },
    ];
    const messages = [{ role: "user", content: "Read a.txt, then copy its content into b.txt. Two steps." }];
    let step = 0;
    let lastContent = "";
    while (step < 3) {
      const result = await complete({ model: "auto", stream: false, tools, messages });
      const message = messageOf(result);
      if (!message.calls.length) {
        lastContent = String(message.content);
        break;
      }
      const call = message.calls[0];
      messages.push({ role: "assistant", content: null, tool_calls: message.calls });
      messages.push({
        role: "tool",
        tool_call_id: call.id,
        name: call.function.name,
        content: call.function.name === "read_file" ? '{"content":"hello"}' : '{"ok":true}',
      });
      step += 1;
    }
    assert.equal(step, 2, `expected two tool rounds, got ${step}`);
    assert.match(lastContent, /b\.txt/i, `final answer: ${lastContent.slice(0, 120)}`);
  });

  await check("stream and non-stream agree", async () => {
    const body = {
      model: "auto",
      tools: [writeTool],
      messages: [{ role: "user", content: "Create out.txt with content: same" }],
    };
    const plain = messageOf(await complete({ ...body, stream: false }));
    const streamed = messageOf(await complete({ ...body, stream: true }));
    assert.equal(plain.finish, "tool_calls");
    assert.equal(streamed.finish, "tool_calls");
    assert.equal(plain.calls[0].function.name, streamed.calls[0].function.name);
    assert.deepEqual(argsOf(plain.calls[0]), argsOf(streamed.calls[0]));
  });

  await check("ten repeats stay at 100% tool-call rate", async () => {
    let withCalls = 0;
    let refusals = 0;
    for (let index = 0; index < 10; index += 1) {
      const result = await complete({
        model: "auto",
        stream: false,
        tools: [writeTool],
        messages: [{ role: "user", content: `Create file${index}.txt containing ${index}` }],
      });
      const message = messageOf(result);
      if (message.calls.length) withCalls += 1;
      if (/akses web|web access|no tools/i.test(String(message.content))) refusals += 1;
    }
    assert.equal(withCalls, 10, `${withCalls}/10 calls, ${refusals} refusals`);
  });

  await check("large tool result is consumed", async () => {
    const big = `${"x".repeat(12000)}\nlast line: PORT=9090\n`;
    const result = await complete({
      model: "auto",
      stream: false,
      tools: [writeTool, { type: "function", function: { name: "read_file", parameters: { type: "object", properties: { path: { type: "string" } } } } }],
      messages: [
        { role: "user", content: "Read big.txt and tell me which port the last line mentions." },
        { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "read_file", arguments: '{"path":"big.txt"}' } }] },
        { role: "tool", tool_call_id: "c1", name: "read_file", content: big },
      ],
    });
    const message = messageOf(result);
    assert.match(String(message.content), /9090/, `got: ${message.content.slice(0, 120)}`);
    assert.doesNotMatch(String(message.content), /<tool_call>|TOOL_RESULT/, "protocol leaked into content");
  });
} finally {
  child.kill("SIGTERM");
}

console.log(`\n${passes} passed, ${failures} failed`);
process.exit(failures ? 1 : 0);
