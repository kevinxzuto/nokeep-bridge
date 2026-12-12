import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { StreamTransformer } from "../src/openai.mjs";

const bad = '<tool_call>{"name":"edit","arguments":{"path":"a"}}}</tool_call>';
const good = '<tool_call>{"name":"edit","arguments":{"path":"a"}}</tool_call>';
let count = 0;
let alwaysBad = false;
const mock = createServer((req, res) => {
  if (req.url !== "/api/chat") { res.writeHead(404); res.end("{}"); return; }
  count++;
  const text = alwaysBad || count % 2 ? bad : good;
  res.writeHead(200, { "content-type": "text/event-stream" });
  for (const part of [text.slice(0, 8), text.slice(8)]) {
    res.write(`data: ${JSON.stringify({choices:[{delta:{content:part},finish_reason:null}]})}\n\n`);
  }
  res.end('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
});
mock.listen(0, "127.0.0.1");
await once(mock, "listening");
const upstreamPort = mock.address().port;
const probe = createServer();
probe.listen(0, "127.0.0.1");
await once(probe, "listening");
const port = probe.address().port;
await new Promise(resolve => probe.close(resolve));
const child = spawn(process.execPath, ["src/server.mjs"], { env: { ...process.env, PORT: String(port), HOST: "127.0.0.1", BRIDGE_KEY: "test", NOKEEP_ORIGIN: `http://127.0.0.1:${upstreamPort}`, NOKEEP_TOKEN: "", ALLOW_ANONYMOUS: "1", TOOL_RETRY: "1" }, stdio: "ignore" });
const base = `http://127.0.0.1:${port}`;
try {
  let ready = false;
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(`${base}/healthz`, { headers: { authorization: "Bearer test" } })).ok) { ready = true; break; } } catch {}
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.ok(ready, "bridge did not start");
  for (const stream of [false, true]) {
    count = 0;
    const response = await fetch(`${base}/v1/chat/completions`, { method: "POST", headers: { authorization: "Bearer test", "content-type": "application/json" }, body: JSON.stringify({ model: "auto", stream, messages: [{role:"user",content:"edit"}], tools: [{type:"function",function:{name:"edit",parameters:{type:"object"}}}] }) });
    assert.equal(response.status, 200);
    assert.equal(count, 2);
    assert.equal(response.headers.get("x-bridge-retry"), "1");
    const text = await response.text();
    assert.match(text, /tool_calls/);
    assert.doesNotMatch(text, /invalid tool call|<tool_call>/);
    console.log(`PASS malformed then valid: ${stream ? "stream" : "non-stream"}`);
  }
  alwaysBad = true;
  count = 0;
  const response = await fetch(`${base}/v1/chat/completions`, { method: "POST", headers: { authorization: "Bearer test", "content-type": "application/json" }, body: JSON.stringify({model:"auto",stream:true,messages:[{role:"user",content:"edit"}],tools:[{type:"function",function:{name:"edit",parameters:{type:"object"}}}]}) });
  const text = await response.text();
  assert.equal(count, 2);
  assert.match(text, /invalid tool call/);
  assert.doesNotMatch(text, /"tool_calls"|<tool_call>/);
  console.log("PASS repeated malformed call fails closed");
  const transformer = new StreamTransformer("auto", { toolMode: true });
  const events = transformer.push(`data: ${JSON.stringify({choices:[{delta:{content:bad},finish_reason:null}]})}\n\ndata: [DONE]\n\n`);
  assert.equal(transformer.invalidToolCall, true);
  assert.ok(events.some(e => e.value?.choices?.[0]?.delta?.content?.includes("invalid tool call")));
  console.log("PASS transformer exposes malformed status");
} finally {
  child.kill("SIGTERM");
  mock.close();
}
