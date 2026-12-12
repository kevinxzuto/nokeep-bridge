// Tool calling and instruction handling for the nokeep bridge.
//
// The upstream app drops OpenAI `tools` arrays, ignores `tool_choice`, and
// discards any `system` message. It does pass user text through and the routed
// model follows an in-band protocol reliably, so this module turns a real OpenAI
// tool request into a protocol description plus a parser that reads the answer
// back into proper `tool_calls`.

const MARKER = /<tool_call|<function=|tool_call\s*:/i;
// How many trailing characters to hold back while streaming. A longer value is
// safer for split markers, a shorter one costs less latency on plain answers.
const HOLD_BACK = 24;

function textOf(content) {
  if (typeof content === "string") return content;
  if (content === null || content === undefined) return "";
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (!part || typeof part !== "object") return "";
        if (typeof part.text === "string") return part.text;
        if (part.type === "input_text" && typeof part.content === "string") return part.content;
        return "";
      })
      .filter(Boolean)
      .join("\n");
  }
  return String(content);
}

function typeOf(schema) {
  if (!schema || typeof schema !== "object") return "any";
  if (Array.isArray(schema.enum)) return schema.enum.map((value) => JSON.stringify(value)).join(" | ");
  if (Array.isArray(schema.anyOf)) return schema.anyOf.map(typeOf).join(" | ");
  if (schema.type === "array") {
    const inner = typeOf(schema.items);
    return `array of ${inner}`;
  }
  if (schema.type === "object" && schema.properties) return "object";
  return schema.type || "any";
}

function signature(fn) {
  const parameters = fn?.parameters || fn?.input_schema || {};
  const properties = parameters.properties || {};
  const required = new Set(Array.isArray(parameters.required) ? parameters.required : []);
  const args = Object.entries(properties).map(([name, schema]) => {
    const optional = required.has(name) ? "" : "?";
    const description = schema?.description ? ` (${schema.description})` : "";
    return `${name}${optional}: ${typeOf(schema)}${description}`;
  });
  return `${fn?.name || "unknown"}(${args.join(", ")})`;
}

function toolLines(tools) {
  return tools
    .map((tool) => {
      const fn = tool?.function || tool;
      const description = fn?.description ? `: ${fn.description}` : "";
      return `- \`${signature(fn)}\`${description}`;
    })
    .join("\n");
}

// The instruction block appended to the last user turn. Upstream discards system
// messages, so this has to travel as user text to reach the model at all.
export function buildToolPrompt(tools, toolChoice) {
  const required =
    toolChoice === "required" || toolChoice?.type === "function"
      ? "\n- You must emit at least one tool call right now."
      : "";
  return [
    "[TOOL EXECUTOR]",
    "You can call functions. They run on the user's machine, not inside you. You emit a call, the executor runs it, and you receive a TOOL_RESULT message with the output.",
    "",
    "Available functions:",
    toolLines(tools),
    "",
    "To call a function, reply with only this block, one block per call:",
    '<tool_call>{"name":"func_name","arguments":{"arg":"value"}}</tool_call>',
    "",
    "Rules:",
    "- `arguments` is a JSON object, never a JSON string and never a bare value.",
    "- Put nothing else around a call: no prose, no markdown fence, no explanation.",
    "- Several calls in one reply are allowed, one block each.",
    "- If no function is needed, answer normally in plain text.",
    "- Never invent a TOOL_RESULT and never claim you ran a function yourself.",
    "- Never say you have no tools when an appropriate function is listed above.",
    "- Use only listed functions; their results may include errors or access restrictions.",
    "- If a task needs external data, use an appropriate available function rather than guessing." + required,
  ].join("\n");
}

function argumentsOf(value) {
  if (value === null || value === undefined) return "{}";
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return "{}";
    try {
      JSON.parse(trimmed);
      return trimmed;
    } catch {
      return JSON.stringify({ value: trimmed });
    }
  }
  if (typeof value === "object") {
    try {
      return JSON.stringify(value);
    } catch {
      return "{}";
    }
  }
  return JSON.stringify({ value });
}

function normalizeCall(raw) {
  if (!raw || typeof raw !== "object") return null;
  const fn = raw.function && typeof raw.function === "object" ? raw.function : raw;
  const name = fn.name || raw.tool || raw.tool_name;
  if (typeof name !== "string" || !name.trim()) return null;
  return {
    name: name.trim(),
    arguments: argumentsOf(fn.arguments ?? fn.parameters ?? raw.arguments ?? raw.input),
  };
}

// Parses the Qwen-style XML form:
//   <function=name><parameter=key>value</parameter></function>
function parseXmlCall(body) {
  const fnMatch = body.match(/<function=([^>\s]+)>/i);
  if (!fnMatch) return null;
  const args = {};
  const paramRe = /<parameter=([^>\s]+)>\s*([\s\S]*?)\s*<\/parameter>/gi;
  for (const match of body.matchAll(paramRe)) {
    const key = match[1].trim();
    const value = match[2].trim();
    try {
      args[key] = JSON.parse(value);
    } catch {
      args[key] = value;
    }
  }
  return { name: fnMatch[1].trim(), arguments: JSON.stringify(args) };
}

function parseBlockBody(body) {
  const trimmed = body.trim();
  if (!trimmed) return null;

  if (trimmed.startsWith("<function=")) return parseXmlCall(trimmed);

  try {
    return normalizeCall(JSON.parse(trimmed));
  } catch {
    // Not plain JSON; fall through to the embedded-object attempt.
  }

  const start = trimmed.indexOf("{");
  const end = trimmed.lastIndexOf("}");
  if (start >= 0 && end > start) {
    try {
      return normalizeCall(JSON.parse(trimmed.slice(start, end + 1)));
    } catch {
      // Not JSON either.
    }
  }

  return parseXmlCall(trimmed);
}

// Splits model output into prose and tool calls. Anything inside a recognised
// block is removed from the prose so the client never sees protocol noise.
// A `</tool_call>` inside an argument string must not end the block early, so the
// scanner tries every closing tag until the body parses as a call.
export function parseToolCalls(text) {
  if (typeof text !== "string" || !text) return { content: "", calls: [] };

  const OPEN = "<tool_call>";
  const CLOSE = "</tool_call>";
  const calls = [];
  let cleaned = text;

  for (let guard = 0; guard < 32; guard += 1) {
    const start = cleaned.search(/<tool_call>/i);
    if (start < 0) break;

    const bodyStart = start + OPEN.length;
    const rest = cleaned.slice(bodyStart);
    const closes = [...rest.matchAll(/<\/tool_call>/gi)].map((match) => match.index);

    let consumed = -1;
    for (const close of closes) {
      const call = parseBlockBody(rest.slice(0, close));
      if (call) {
        calls.push(call);
        consumed = close + CLOSE.length;
        break;
      }
    }

    if (consumed < 0 && closes.length === 0) {
      // Block never closed: the model hit the token limit mid-call.
      const call = parseBlockBody(rest);
      if (call) {
        calls.push(call);
        cleaned = cleaned.slice(0, start);
        break;
      }
    }

    if (consumed < 0) {
      // Never turn an invalid or incomplete call into an executable action.
      return { content: "The model produced an invalid tool call; no tool was executed. Please retry.", calls: [], invalid: true };
    }

    cleaned = cleaned.slice(0, start) + cleaned.slice(bodyStart + consumed);
  }

  const lineRe = /(?:^|\n)[ \t]*tool_call:[ \t]*(\{[\s\S]*?\})[ \t]*(?=\n|$)/gi;
  cleaned = cleaned.replace(lineRe, (_, body) => {
    const call = parseBlockBody(body);
    if (call) {
      calls.push(call);
      return "";
    }
    return _;
  });

  return { content: cleaned.replace(/\n{3,}/g, "\n\n").trim(), calls };
}

// Upstream drops system roles and rejects tool roles, so everything is folded
// into the user/assistant pair it does understand. System instructions are
// prepended to the first user turn; tool results become plain user text.
export function flattenMessages(messages) {
  const system = [];
  const out = [];

  const push = (message) => {
    const previous = out[out.length - 1];
    if (previous && previous.role === message.role && message.role === "user") {
      previous.content = `${previous.content}\n\n${message.content}`.trim();
      return;
    }
    out.push(message);
  };

  for (const message of messages) {
    const role = message?.role || "user";
    const content = textOf(message?.content);

    if (role === "system" || role === "developer") {
      if (content.trim()) system.push(content.trim());
      continue;
    }

    if (role === "tool" || role === "function") {
      const label = message?.name ? ` (${message.name})` : "";
      push({ role: "user", content: `TOOL_RESULT${label}: ${content || "(empty)"}` });
      continue;
    }

    if (role === "assistant") {
      let merged = content;
      if (Array.isArray(message.tool_calls) && message.tool_calls.length) {
        const blocks = message.tool_calls
          .map((call) => {
            const fn = call?.function || call;
            const name = fn?.name || "unknown";
            const args = argumentsOf(fn?.arguments);
            return `<tool_call>{"name":${JSON.stringify(name)},"arguments":${args}}</tool_call>`;
          })
          .join("\n");
        merged = merged ? `${merged}\n${blocks}` : blocks;
      }
      out.push({ role: "assistant", content: merged });
      continue;
    }

    push({ role: "user", content });
  }

  if (system.length) {
    const head = system.join("\n\n");
    const firstUser = out.findIndex((message) => message.role === "user");
    if (firstUser >= 0) {
      out[firstUser] = {
        role: "user",
        content: `${head}\n\n${out[firstUser].content}`.trim(),
      };
    } else {
      out.unshift({ role: "user", content: head });
    }
  }

  return out;
}

// Appends the protocol block to the turn the model will answer. Prefers the last
// user turn; falls back to a new user message when the request ends on assistant
// prefill.
export function withToolPrompt(messages, tools, toolChoice) {
  const prompt = buildToolPrompt(tools, toolChoice);
  const out = messages.map((message) => ({ ...message }));
  for (let index = out.length - 1; index >= 0; index -= 1) {
    if (out[index].role === "user") {
      out[index].content = `${out[index].content}\n\n${prompt}`.trim();
      return out;
    }
  }
  out.push({ role: "user", content: prompt });
  return out;
}

// Streaming guard: emits prose as it arrives, but stops the moment a tool block
// starts so the protocol text never reaches the client as content.
export class HoldBack {
  constructor() {
    this.held = "";
    this.blocked = false;
  }

  push(text) {
    if (this.blocked) {
      this.held += text;
      return [];
    }
    this.held += text;

    const marker = this.held.search(MARKER);
    if (marker >= 0) {
      const safe = this.held.slice(0, marker);
      this.held = this.held.slice(marker);
      this.blocked = true;
      return safe ? [safe] : [];
    }

    if (this.held.length <= HOLD_BACK) return [];
    const cut = this.held.length - HOLD_BACK;
    const safe = this.held.slice(0, cut);
    this.held = this.held.slice(cut);
    return safe ? [safe] : [];
  }

  finish() {
    const text = this.held;
    this.held = "";
    return parseToolCalls(text);
  }
}
