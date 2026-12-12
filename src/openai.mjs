import { randomUUID } from "node:crypto";
import { config } from "./config.mjs";
import { flattenMessages, withToolPrompt, HoldBack } from "./toolshim.mjs";

function nowSeconds() {
  return Math.floor(Date.now() / 1000);
}

function newId() {
  return `chatcmpl-${randomUUID().replace(/-/g, "").slice(0, 24)}`;
}

function stripProviderPrefix(model) {
  const value = String(model || "").trim();
  if (!value) return config.defaultModel;
  // OmniRoute may pass "nokeep/auto" or the raw provider node id in front.
  const last = value.split("/").pop();
  return last || config.defaultModel;
}

function normalizeMessage(message) {
  if (!message || typeof message !== "object") return null;
  const out = { role: message.role || "user" };
  if (typeof message.content === "string") {
    out.content = message.content;
  } else if (Array.isArray(message.content)) {
    out.content = message.content;
  } else if (message.content === null || message.content === undefined) {
    out.content = "";
  } else {
    out.content = String(message.content);
  }
  if (typeof message.name === "string" && message.name) out.name = message.name;
  if (Array.isArray(message.tool_calls) && message.tool_calls.length) {
    out.tool_calls = message.tool_calls;
  }
  if (typeof message.tool_call_id === "string" && message.tool_call_id) {
    out.tool_call_id = message.tool_call_id;
  }
  return out;
}

// Translate an OpenAI chat request into the body nokeep's /api/chat expects.
//
// Two upstream quirks shape the body: `tools` arrays are discarded, and `system`
// messages never reach the model. Tools therefore become an in-band protocol
// (see toolshim.mjs) and every system message is folded into the first user turn.
export function toUpstream(body) {
  const requestedModel = stripProviderPrefix(body?.model);
  const messages = Array.isArray(body?.messages)
    ? body.messages.map(normalizeMessage).filter(Boolean)
    : [];

  const tools = Array.isArray(body?.tools)
    ? body.tools.filter((tool) => tool && (tool.type === "function" || tool.function || tool.name))
    : [];
  const toolMode = config.toolMode !== "off" && tools.length > 0 && body?.tool_choice !== "none";

  let prepared = messages;
  if (toolMode) {
    prepared = withToolPrompt(flattenMessages(messages), tools, body?.tool_choice);
  } else if (config.foldSystem) {
    prepared = flattenMessages(messages);
  }

  const upstream = { model: requestedModel, messages: prepared };

  if (body?.thinking !== undefined) upstream.thinking = body.thinking;
  if (body?.webSearch !== undefined) upstream.webSearch = Boolean(body.webSearch);
  else if (config.webSearch) upstream.webSearch = true;

  return {
    upstream,
    requestedModel,
    stream: body?.stream !== false,
    toolMode,
  };
}

function cleanDelta(delta) {
  if (!delta || typeof delta !== "object") return {};
  const out = {};
  if (delta.role) out.role = delta.role;
  if (typeof delta.content === "string" && delta.content !== "") out.content = delta.content;
  if (typeof delta.reasoning_content === "string" && delta.reasoning_content && config.reasoning === "keep") {
    out.reasoning_content = delta.reasoning_content;
  }
  if (typeof delta.reasoning === "string" && delta.reasoning && config.reasoning === "keep") {
    out.reasoning_content = delta.reasoning;
  }
  if (Array.isArray(delta.tool_calls) && delta.tool_calls.length) out.tool_calls = delta.tool_calls;
  if (delta.function_call) out.function_call = delta.function_call;
  return out;
}

function cleanUsage(usage) {
  if (!usage || typeof usage !== "object") return null;
  const out = {
    prompt_tokens: Number(usage.prompt_tokens) || 0,
    completion_tokens: Number(usage.completion_tokens) || 0,
    total_tokens: Number(usage.total_tokens) || 0,
  };
  if (usage.completion_tokens_details) out.completion_tokens_details = usage.completion_tokens_details;
  return out;
}

// Turns the upstream SSE byte stream into OpenAI chunks: drops nokeep's private
// fields, rewrites the model name, and folds the usage-only chunk into the chunk
// that carries finish_reason so stricter clients never see an empty choices array.
export class StreamTransformer {
  constructor(model, options = {}) {
    this.model = model;
    this.toolMode = Boolean(options.toolMode);
    this.buffer = "";
    this.id = null;
    this.created = null;
    this.usage = null;
    this.pendingFinish = null;
    this.done = false;
    this.started = false;
    this.upstreamFinish = null;
    this.hold = this.toolMode ? new HoldBack() : null;
  }

  handleLine(line) {
    if (!line.startsWith("data:")) return [];
    const payload = line.slice(5).trim();
    if (!payload) return [];
    if (payload === "[DONE]") {
      this.done = true;
      return this.flush();
    }

    let event;
    try {
      event = JSON.parse(payload);
    } catch {
      return [];
    }

    if (event.id && !this.id) this.id = event.id;
    if (event.created && !this.created) this.created = event.created;
    if (event.usage) this.usage = cleanUsage(event.usage) || this.usage;

    const hasChoices = Array.isArray(event.choices) && event.choices.length > 0;
    if (!hasChoices) return [];

    const choice = event.choices[0] || {};
    const finish = choice.finish_reason ?? null;

    if (this.toolMode) return this.handleToolDelta(choice.delta || {}, finish);

    const chunk = this.makeChunk(choice.delta, finish);

    if (finish !== null) {
      this.pendingFinish = chunk;
      return [];
    }
    return [{ type: "chunk", value: chunk }];
  }

  // Emits one chunk, putting the assistant role on the very first delta only.
  emit(delta, finish = null) {
    const clean = cleanDelta(delta);
    const first = !this.started && (clean.role || clean.content || clean.tool_calls || clean.reasoning_content);
    if (first) this.started = true;
    return {
      type: "chunk",
      value: this.makeChunk(first ? { role: "assistant", ...clean } : clean, finish),
    };
  }

  // Prose streams through, but tool protocol blocks are held back and converted
  // into real tool_calls deltas once the answer is complete.
  handleToolDelta(delta, finish) {
    const out = [];
    if (typeof delta.content === "string" && delta.content) {
      for (const text of this.hold.push(delta.content)) out.push(this.emit({ content: text }));
    }
    if (typeof delta.reasoning_content === "string" && delta.reasoning_content && config.reasoning === "keep") {
      out.push(this.emit({ reasoning_content: delta.reasoning_content }));
    }
    if (finish !== null) this.upstreamFinish = finish;
    return out;
  }

  makeChunk(delta, finish) {
    return {
      id: this.id || (this.id = newId()),
      object: "chat.completion.chunk",
      created: this.created || (this.created = nowSeconds()),
      model: this.model,
      choices: [{ index: 0, delta: cleanDelta(delta), finish_reason: finish }],
    };
  }

  flush() {
    if (this.toolMode) return this.flushTools();
    const out = [];
    if (this.pendingFinish) {
      if (this.usage) this.pendingFinish.usage = this.usage;
      out.push({ type: "chunk", value: this.pendingFinish });
      this.pendingFinish = null;
    } else if (this.usage) {
      out.push({
        type: "chunk",
        value: {
          id: this.id || (this.id = newId()),
          object: "chat.completion.chunk",
          created: this.created || (this.created = nowSeconds()),
          model: this.model,
          choices: [],
          usage: this.usage,
        },
      });
    }
    out.push({ type: "done" });
    return out;
  }

  flushTools() {
    const { content, calls, invalid } = this.hold.finish();
    this.invalidToolCall = Boolean(invalid);
    const out = [];
    if (!this.started) out.push(this.emit({}));
    if (content) out.push(this.emit({ content }));
    for (let index = 0; index < calls.length; index += 1) {
      out.push(
        this.emit({
          tool_calls: [
            {
              index,
              id: `call_${randomUUID().replace(/-/g, "").slice(0, 24)}`,
              type: "function",
              function: { name: calls[index].name, arguments: calls[index].arguments },
            },
          ],
        })
      );
    }
    const final = this.makeChunk({}, calls.length ? "tool_calls" : "stop");
    if (this.usage) final.usage = this.usage;
    out.push({ type: "chunk", value: final });
    out.push({ type: "done" });
    return out;
  }

  push(text) {
    this.buffer += text;
    const out = [];
    for (;;) {
      const index = this.buffer.indexOf("\n");
      if (index < 0) break;
      const line = this.buffer.slice(0, index).replace(/\r$/, "");
      this.buffer = this.buffer.slice(index + 1);
      out.push(...this.handleLine(line));
    }
    return out;
  }

  end() {
    const out = [];
    if (this.buffer) {
      out.push(...this.handleLine(this.buffer.replace(/\r$/, "")));
      this.buffer = "";
    }
    if (!this.done) out.push(...this.flush());
    return out;
  }
}

// Accumulates cleaned chunks into a single non-streaming chat.completion.
export class Collector {
  constructor(model) {
    this.model = model;
    this.id = null;
    this.created = null;
    this.content = "";
    this.reasoning = "";
    this.finishReason = null;
    this.usage = null;
    this.toolCalls = new Map();
  }

  add(event) {
    if (event.type !== "chunk") return;
    const chunk = event.value;
    this.id = chunk.id || this.id;
    this.created = chunk.created || this.created;
    if (chunk.usage) this.usage = chunk.usage;
    const choice = chunk.choices?.[0];
    if (!choice) return;
    if (choice.finish_reason !== null) this.finishReason = choice.finish_reason;
    if (choice.delta.content) this.content += choice.delta.content;
    if (choice.delta.reasoning_content) this.reasoning += choice.delta.reasoning_content;
    for (const call of choice.delta.tool_calls || []) {
      const index = Number.isInteger(call.index) ? call.index : this.toolCalls.size;
      const current = this.toolCalls.get(index) || {
        id: "",
        type: "function",
        function: { name: "", arguments: "" },
      };
      if (call.id) current.id = call.id;
      if (call.function?.name) current.function.name += call.function.name;
      if (call.function?.arguments) current.function.arguments += call.function.arguments;
      this.toolCalls.set(index, current);
    }
  }

  result() {
    const message = { role: "assistant", content: this.content };
    if (this.reasoning) message.reasoning_content = this.reasoning;
    if (this.toolCalls.size) {
      message.tool_calls = [...this.toolCalls.entries()]
        .sort(([a], [b]) => a - b)
        .map(([, call], index) => ({ ...call, id: call.id || `call-${index}` }));
      if (!message.content) message.content = null;
    }
    const out = {
      id: this.id || newId(),
      object: "chat.completion",
      created: this.created || nowSeconds(),
      model: this.model,
      choices: [
        {
          index: 0,
          message,
          finish_reason: this.finishReason || (this.toolCalls.size ? "tool_calls" : "stop"),
        },
      ],
    };
    if (this.usage) out.usage = this.usage;
    return out;
  }
}

export function errorBody(code, message, type = "upstream_error") {
  return { error: { message, type, code } };
}
