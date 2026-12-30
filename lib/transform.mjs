const DOT_TOKEN = "__dot__";
const MOGICK_ARG_PREFIX = "_mogick_";
const SAFE_TOOL_CHAR_RE = /^[A-Za-z0-9_-]$/;
const UNICODE_ESCAPE_RE = /__u([0-9A-Fa-f]+)__/g;
const REASONING_FIELDS = ["reasoning_content", "reasoning", "reasoning_details"];

const REASONING_EFFORT_MAP = {
  none: "none",
  minimal: "low",
  low: "low",
  medium: "high",
  high: "high",
  xhigh: "high",
  max: "max",
  ultra: "max",
};

export function encodeToolName(name) {
  if (typeof name !== "string") return name;
  let out = "";
  for (const ch of name) {
    if (SAFE_TOOL_CHAR_RE.test(ch)) {
      out += ch;
    } else if (ch === ".") {
      out += DOT_TOKEN;
    } else {
      out += `__u${ch.codePointAt(0).toString(16).toUpperCase()}__`;
    }
  }
  return out;
}

export function decodeToolName(name) {
  if (typeof name !== "string") return name;
  return name.replaceAll(DOT_TOKEN, ".").replace(UNICODE_ESCAPE_RE, (match, hex) => {
    const cp = Number.parseInt(hex, 16);
    if (!Number.isFinite(cp) || cp < 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
      return match;
    }
    return String.fromCodePoint(cp);
  });
}

export function normalizeToolParameters(params) {
  if (params == null || (typeof params === "string" && params.trim() === "")) {
    return { type: "object" };
  }
  if (typeof params === "object" && !Array.isArray(params)) {
    if (Object.keys(params).length === 0) {
      return { type: "object" };
    }
    if (
      params.type == null &&
      !("anyOf" in params) &&
      !("oneOf" in params) &&
      !("allOf" in params) &&
      !("$ref" in params)
    ) {
      return { type: "object", ...params };
    }
  }
  return params;
}

function stripReasoningFields(target) {
  let modified = false;
  for (const field of REASONING_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(target, field)) {
      delete target[field];
      modified = true;
    }
  }
  return modified;
}

function isSystemRole(role) {
  return role === "system" || role === "developer";
}

function extractSystemText(msg) {
  if (!msg || typeof msg !== "object") return "";
  if (typeof msg.content === "string") {
    return msg.content;
  }
  if (Array.isArray(msg.content)) {
    const texts = [];
    for (const part of msg.content) {
      if (part && typeof part === "object" && part.type === "text" && typeof part.text === "string" && part.text) {
        texts.push(part.text);
      }
    }
    return texts.join("\n\n");
  }
  return "";
}

function writeSystemBlockToUserMessage(msg, blockText, append = false) {
  if (!blockText) return msg;
  const copy = { ...msg };
  if (Array.isArray(msg.content)) {
    const part = { type: "text", text: blockText };
    copy.content = append ? [...msg.content, part] : [part, ...msg.content];
    return copy;
  }
  const existing = typeof msg.content === "string" ? msg.content : "";
  if (!existing) {
    copy.content = blockText;
  } else {
    copy.content = append ? `${existing}\n\n${blockText}` : `${blockText}\n\n${existing}`;
  }
  return copy;
}

export function compatChatSystemMessages(messages) {
  if (!Array.isArray(messages) || messages.length === 0) return messages;

  let systemCount = 0;
  let needsCompat = false;
  for (let i = 0; i < messages.length; i++) {
    const role = messages[i]?.role;
    if (role === "developer") {
      needsCompat = true;
      break;
    }
    if (role === "system") {
      systemCount++;
      if (i > 0 || systemCount > 1) {
        needsCompat = true;
        break;
      }
    }
  }
  if (!needsCompat) return messages;

  let prefixEnd = 0;
  while (prefixEnd < messages.length && isSystemRole(messages[prefixEnd]?.role)) {
    prefixEnd++;
  }

  const out = [];
  const pendingTexts = [];

  if (prefixEnd > 0) {
    const first = messages[0];
    const firstText = extractSystemText(first);
    if (first?.role === "system" && firstText) {
      // Keep first leading system message intact to preserve prompt prefix caching
      out.push(first);
      for (let i = 1; i < prefixEnd; i++) {
        const text = extractSystemText(messages[i]);
        if (text) pendingTexts.push(text);
      }
    } else {
      const leadingTexts = [];
      for (let i = 0; i < prefixEnd; i++) {
        const text = extractSystemText(messages[i]);
        if (text) leadingTexts.push(text);
      }
      if (leadingTexts.length > 0) {
        out.push({ role: "system", content: leadingTexts.join("\n\n") });
      }
    }
  }

  const openToolCalls = new Set();
  for (let i = prefixEnd; i < messages.length; i++) {
    const msg = messages[i];
    if (!msg || typeof msg !== "object") {
      out.push(msg);
      continue;
    }
    if (isSystemRole(msg.role)) {
      const text = extractSystemText(msg);
      if (text) pendingTexts.push(text);
      continue;
    }

    if (pendingTexts.length > 0 && msg.role === "user" && openToolCalls.size === 0) {
      const block = pendingTexts.join("\n\n");
      pendingTexts.length = 0;
      out.push(writeSystemBlockToUserMessage(msg, block, false));
      continue;
    }

    if (msg.role === "assistant" && Array.isArray(msg.tool_calls)) {
      for (const tc of msg.tool_calls) {
        if (typeof tc?.id === "string" && tc.id) openToolCalls.add(tc.id);
      }
    } else if (msg.role === "tool" && typeof msg.tool_call_id === "string" && msg.tool_call_id) {
      openToolCalls.delete(msg.tool_call_id);
    }

    out.push(msg);
  }

  if (pendingTexts.length > 0) {
    const block = pendingTexts.join("\n\n");
    if (out.length > 0 && out[out.length - 1]?.role === "user") {
      out[out.length - 1] = writeSystemBlockToUserMessage(out[out.length - 1], block, true);
    } else {
      out.push({ role: "user", content: block });
    }
  }

  return out;
}

export function stripMogickArgs(argsStr) {
  if (typeof argsStr !== "string" || argsStr === "") return argsStr;
  let parsed;
  try {
    parsed = JSON.parse(argsStr);
  } catch {
    return argsStr;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return argsStr;
  }
  let removed = false;
  for (const key of Object.keys(parsed)) {
    if (key.startsWith(MOGICK_ARG_PREFIX)) {
      delete parsed[key];
      removed = true;
    }
  }
  return removed ? JSON.stringify(parsed) : argsStr;
}

export function foldReasoningEffort(obj, enabled = true) {
  if (!enabled || !obj || typeof obj !== "object") return false;
  if (!Object.prototype.hasOwnProperty.call(obj, "reasoning_effort")) return false;
  const raw = obj.reasoning_effort;
  if (typeof raw !== "string") return false;

  const normalized = raw.trim().toLowerCase();
  if (normalized === "" || normalized === "unset") {
    delete obj.reasoning_effort;
    return true;
  }
  const mapped = REASONING_EFFORT_MAP[normalized];
  if (!mapped) return false;
  if (mapped === raw) return false;
  obj.reasoning_effort = mapped;
  return true;
}

export function rewriteRequestBody(bodyInput, options = {}) {
  const {
    model = "",
    stream = false,
    foldReasoningEffort: shouldFoldEffort = true,
    stripMogickArgs: shouldStripArgs = true,
  } = options;

  if (bodyInput == null) {
    return { body: bodyInput, clientModel: model, isStream: Boolean(stream) };
  }

  let text;
  if (typeof bodyInput === "string") {
    text = bodyInput;
  } else if (ArrayBuffer.isView(bodyInput)) {
    text = new TextDecoder("utf-8", { fatal: false }).decode(bodyInput);
  } else {
    return { body: bodyInput, clientModel: model, isStream: Boolean(stream) };
  }

  if (!text) {
    return { body: bodyInput, clientModel: model, isStream: Boolean(stream) };
  }

  let obj;
  try {
    obj = JSON.parse(text);
  } catch {
    return { body: bodyInput, clientModel: model, isStream: Boolean(stream) };
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
    return { body: bodyInput, clientModel: model, isStream: Boolean(stream) };
  }

  const clientModel = typeof obj.model === "string" && obj.model ? obj.model : model;
  if (!obj.model && model) {
    obj.model = model;
  }

  if (typeof obj.stream !== "boolean") {
    obj.stream = Boolean(stream);
  }
  const isStream = Boolean(obj.stream);
  if (isStream) {
    if (obj.stream_options == null) {
      obj.stream_options = { include_usage: true };
    } else if (
      typeof obj.stream_options === "object" &&
      !Array.isArray(obj.stream_options) &&
      typeof obj.stream_options.include_usage !== "boolean"
    ) {
      obj.stream_options.include_usage = true;
    }
  }

  foldReasoningEffort(obj, shouldFoldEffort);

  if (Array.isArray(obj.tools)) {
    for (const tool of obj.tools) {
      if (tool?.function && typeof tool.function === "object") {
        if (typeof tool.function.name === "string") {
          tool.function.name = encodeToolName(tool.function.name);
        }
        tool.function.parameters = normalizeToolParameters(tool.function.parameters);
      }
    }
  }

  if (obj.tool_choice && typeof obj.tool_choice === "object" && typeof obj.tool_choice.function?.name === "string") {
    obj.tool_choice.function.name = encodeToolName(obj.tool_choice.function.name);
  }

  if (Array.isArray(obj.messages)) {
    obj.messages = compatChatSystemMessages(obj.messages);
    for (const msg of obj.messages) {
      if (!msg || typeof msg !== "object") continue;
      if (msg.role === "tool") {
        delete msg.name;
      }
      if (Array.isArray(msg.tool_calls)) {
        for (const tc of msg.tool_calls) {
          if (!tc?.function) continue;
          if (typeof tc.function.name === "string") {
            tc.function.name = encodeToolName(tc.function.name);
          }
          if (shouldStripArgs && typeof tc.function.arguments === "string") {
            tc.function.arguments = stripMogickArgs(tc.function.arguments);
          }
        }
      }
    }
  }

  return {
    body: JSON.stringify(obj),
    clientModel,
    isStream,
  };
}

export function rewriteCompletionResponse(rawText, options = {}) {
  const {
    clientModel = "",
    stripMogickArgs: shouldStripArgs = true,
    stripReasoning = true,
  } = options;

  if (typeof rawText !== "string" || !rawText) return rawText;
  let obj;
  try {
    obj = JSON.parse(rawText);
  } catch {
    return rawText;
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return rawText;

  let modified = false;
  if (clientModel && typeof obj.model === "string" && obj.model !== clientModel) {
    obj.model = clientModel;
    modified = true;
  }

  if (Array.isArray(obj.choices)) {
    for (const choice of obj.choices) {
      const msg = choice?.message;
      if (!msg || typeof msg !== "object") continue;

      if (stripReasoning && stripReasoningFields(msg)) {
        modified = true;
      }

      if (Array.isArray(msg.tool_calls)) {
        for (const tc of msg.tool_calls) {
          if (!tc?.function) continue;
          if (typeof tc.function.name === "string") {
            const decoded = decodeToolName(tc.function.name);
            if (decoded !== tc.function.name) {
              tc.function.name = decoded;
              modified = true;
            }
          }
          if (shouldStripArgs && typeof tc.function.arguments === "string") {
            const stripped = stripMogickArgs(tc.function.arguments);
            if (stripped !== tc.function.arguments) {
              tc.function.arguments = stripped;
              modified = true;
            }
          }
        }
      }
    }
  }

  return modified ? JSON.stringify(obj) : rawText;
}

export class ToolCallAccumulator {
  constructor() {
    this.entries = new Map();
  }

  update(calls) {
    if (!Array.isArray(calls)) return;
    for (const tc of calls) {
      if (!tc || typeof tc !== "object") continue;
      const idx = typeof tc.index === "number" ? tc.index : 0;
      let entry = this.entries.get(idx);
      if (!entry) {
        entry = { id: "", type: "", name: "" };
        this.entries.set(idx, entry);
      }
      if (typeof tc.id === "string" && tc.id !== "") entry.id = tc.id;
      if (typeof tc.type === "string" && tc.type !== "") entry.type = tc.type;
      if (typeof tc.function?.name === "string" && tc.function.name !== "") {
        entry.name = decodeToolName(tc.function.name);
      }
    }
  }

  get(index) {
    return this.entries.get(index);
  }
}

export function rewriteSseFrame(dataStr, options = {}) {
  const {
    clientModel = "",
    stripMogickArgs: shouldStripArgs = true,
    stripReasoning = true,
    accumulator,
  } = options;

  if (typeof dataStr !== "string" || !dataStr || dataStr === "[DONE]") return dataStr;

  let obj;
  try {
    obj = JSON.parse(dataStr);
  } catch {
    return dataStr;
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return dataStr;

  let modified = false;
  if (clientModel && typeof obj.model === "string" && obj.model !== clientModel) {
    obj.model = clientModel;
    modified = true;
  }

  if (!Array.isArray(obj.choices) || obj.choices.length === 0) {
    return modified ? JSON.stringify(obj) : dataStr;
  }

  for (const choice of obj.choices) {
    const delta = choice?.delta;
    if (delta && typeof delta === "object") {
      if (stripReasoning && stripReasoningFields(delta)) {
        modified = true;
      }

      if (Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0) {
        if (accumulator) accumulator.update(delta.tool_calls);

        for (const tc of delta.tool_calls) {
          if (!tc || typeof tc !== "object") continue;
          const idx = typeof tc.index === "number" ? tc.index : 0;
          const acc = accumulator?.get(idx);

          if ((tc.id === "" || tc.id === undefined) && acc?.id) {
            tc.id = acc.id;
            modified = true;
          }
          if ((tc.type === "" || tc.type === undefined) && acc?.type) {
            tc.type = acc.type;
            modified = true;
          }

          if (tc.function && typeof tc.function === "object") {
            if ((tc.function.name === "" || tc.function.name === undefined) && acc?.name) {
              tc.function.name = acc.name;
              modified = true;
            } else if (typeof tc.function.name === "string" && tc.function.name !== "") {
              const decoded = decodeToolName(tc.function.name);
              if (decoded !== tc.function.name) {
                tc.function.name = decoded;
                modified = true;
              }
            }

            if (shouldStripArgs && typeof tc.function.arguments === "string" && tc.function.arguments !== "") {
              const stripped = stripMogickArgs(tc.function.arguments);
              if (stripped !== tc.function.arguments) {
                tc.function.arguments = stripped;
                modified = true;
              }
            }
          }
        }
      }
    }

    const msg = choice?.message;
    if (msg && typeof msg === "object") {
      if (stripReasoning && stripReasoningFields(msg)) {
        modified = true;
      }

      if (Array.isArray(msg.tool_calls)) {
        for (const tc of msg.tool_calls) {
          if (!tc?.function) continue;
          if (typeof tc.function.name === "string") {
            const decoded = decodeToolName(tc.function.name);
            if (decoded !== tc.function.name) {
              tc.function.name = decoded;
              modified = true;
            }
          }
          if (shouldStripArgs && typeof tc.function.arguments === "string") {
            const stripped = stripMogickArgs(tc.function.arguments);
            if (stripped !== tc.function.arguments) {
              tc.function.arguments = stripped;
              modified = true;
            }
          }
        }
      }
    }
  }

  return modified ? JSON.stringify(obj) : dataStr;
}

export function eventIDAtOrBefore(eventId, lastEventId) {
  if (!eventId || !lastEventId) return false;
  const isUint = (s) => /^\d+$/.test(s);
  if (isUint(eventId) && isUint(lastEventId)) {
    try {
      return BigInt(lastEventId) >= BigInt(eventId);
    } catch {
      return eventId === lastEventId;
    }
  }
  return eventId === lastEventId;
}

export function parseLlmStoreStreamError(eventType, dataStr) {
  if (typeof dataStr !== "string") return null;
  const trimmed = dataStr.trim();
  if (!trimmed || trimmed === "[DONE]") return null;

  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;

  const isStreamErr = eventType === "llmstore.error" || parsed.type === "llmstore.error";
  if (!isStreamErr) return null;

  const nested = parsed.error && typeof parsed.error === "object" && !Array.isArray(parsed.error) ? parsed.error : null;
  const code = String(nested?.code ?? parsed.code ?? "stream_error");
  const type = String(nested?.type ?? parsed.error_type ?? "server_error");
  const message = String(
    nested?.message ?? parsed.message ?? (typeof parsed.error === "string" ? parsed.error : "") ?? "Upstream stream error",
  );

  return { code, type, message, raw: parsed };
}

export function formatOpenAiSseError(errInfo) {
  const payload = {
    error: {
      message: errInfo?.message || "Upstream stream error",
      type: errInfo?.type || "server_error",
      code: errInfo?.code || "stream_error",
    },
  };
  return `data: ${JSON.stringify(payload)}\n\n`;
}

export function parseSseBlock(blockText) {
  const lines = blockText.split("\n");
  const passthrough = [];
  const dataLines = [];
  let eventType = "";
  let eventId = "";

  for (const line of lines) {
    if (line.startsWith("data:")) {
      dataLines.push(line.startsWith("data: ") ? line.slice(6) : line.slice(5));
    } else if (line.startsWith("event:")) {
      eventType = (line.startsWith("event: ") ? line.slice(7) : line.slice(6)).trim();
      passthrough.push(line);
    } else if (line.startsWith("id:")) {
      eventId = (line.startsWith("id: ") ? line.slice(4) : line.slice(3)).trim();
      passthrough.push(line);
    } else if (line !== "") {
      passthrough.push(line);
    }
  }

  return {
    passthrough,
    dataLines,
    rawPayload: dataLines.join("\n"),
    eventType,
    eventId,
  };
}

export function rewriteSseBlock(blockText, options) {
  const { passthrough, dataLines, rawPayload, eventType } = parseSseBlock(blockText);

  if (dataLines.length === 0) {
    return `${blockText}\n\n`;
  }

  const streamErr = parseLlmStoreStreamError(eventType, rawPayload);
  if (streamErr) {
    return formatOpenAiSseError(streamErr);
  }

  const rewritten = rewriteSseFrame(rawPayload, options);
  const outLines = [...passthrough];
  for (const dl of rewritten.split("\n")) {
    outLines.push(`data: ${dl}`);
  }
  return `${outLines.join("\n")}\n\n`;
}

export function createSseTransformStream(options = {}) {
  const decoder = new TextDecoder("utf-8", { fatal: false });
  const encoder = new TextEncoder();
  const accumulator = new ToolCallAccumulator();
  const frameOptions = { ...options, accumulator };
  let buffer = "";

  return new TransformStream({
    transform(chunk, controller) {
      buffer += decoder.decode(chunk, { stream: true });
      buffer = buffer.replace(/\r\n/g, "\n").replace(/\r/g, "\n");

      let sepIndex;
      while ((sepIndex = buffer.indexOf("\n\n")) !== -1) {
        const block = buffer.slice(0, sepIndex);
        buffer = buffer.slice(sepIndex + 2);
        if (!block) continue;
        controller.enqueue(encoder.encode(rewriteSseBlock(block, frameOptions)));
      }
    },
    flush(controller) {
      buffer += decoder.decode();
      buffer = buffer.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
      if (buffer.trim()) {
        controller.enqueue(encoder.encode(rewriteSseBlock(buffer.replace(/\n+$/, ""), frameOptions)));
      }
      buffer = "";
    },
  });
}
