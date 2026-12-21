// Talks to whichever model the user connected.
//
// Two wire formats cover almost everything:
//   - "openai":    POST {baseUrl}/chat/completions  (OpenAI, Gemini, OpenRouter, Groq, Mistral,
//                  Ollama, LM Studio, vLLM, and most self-hosted or in-house gateways)
//   - "anthropic": POST {baseUrl}/v1/messages
//
// The rest of the extension only sees one neutral message shape:
//   { role: 'user',      text, images?: [dataUrl] }
//   { role: 'assistant', text, toolCalls: [{ id, name, args }], raw? }
//   { role: 'tool',      toolCallId, name, text, image?: dataUrl, isError? }

export const PRESETS = [
  { id: 'openai', label: 'OpenAI', type: 'openai', baseUrl: 'https://api.openai.com/v1', vision: true, keyHint: 'sk-…' },
  { id: 'gemini', label: 'Google Gemini', type: 'openai', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', vision: true, keyHint: 'AI Studio API key' },
  { id: 'anthropic', label: 'Anthropic', type: 'anthropic', baseUrl: 'https://api.anthropic.com', model: 'claude-opus-5-5', vision: true, keyHint: 'sk-ant-…' },
  { id: 'openrouter', label: 'OpenRouter', type: 'openai', baseUrl: 'https://openrouter.ai/api/v1', vision: false, keyHint: 'sk-or-…' },
  { id: 'groq', label: 'Groq', type: 'openai', baseUrl: 'https://api.groq.com/openai/v1', vision: false },
  { id: 'mistral', label: 'Mistral', type: 'openai', baseUrl: 'https://api.mistral.ai/v1', vision: false },
  { id: 'deepseek', label: 'DeepSeek', type: 'openai', baseUrl: 'https://api.deepseek.com/v1', vision: false },
  { id: 'xai', label: 'xAI', type: 'openai', baseUrl: 'https://api.x.ai/v1', vision: false },
  { id: 'ollama', label: 'Ollama (local)', type: 'openai', baseUrl: 'http://localhost:11434/v1', vision: false, noKey: true, toolMode: 'text' },
  { id: 'lmstudio', label: 'LM Studio (local)', type: 'openai', baseUrl: 'http://localhost:1234/v1', vision: false, noKey: true, toolMode: 'text' },
  { id: 'custom', label: 'Custom / my own app (OpenAI-compatible)', type: 'openai', baseUrl: '', vision: false, noKey: true },
];

export class ProviderError extends Error {
  constructor(message, status) {
    super(message);
    this.name = 'ProviderError';
    this.status = status;
  }
}

const trimUrl = (u) => String(u || '').trim().replace(/\/+$/, '');
const callId = () => 'call_' + Math.random().toString(36).slice(2, 12);

/** Extra headers: either a JSON object or "Name: value" lines. */
export function parseHeaders(text) {
  const raw = String(text || '').trim();
  if (!raw) return {};
  if (raw.startsWith('{')) {
    const parsed = JSON.parse(raw);
    return Object.fromEntries(Object.entries(parsed).map(([k, v]) => [k, String(v)]));
  }
  const out = {};
  for (const line of raw.split('\n')) {
    const at = line.indexOf(':');
    if (at > 0) out[line.slice(0, at).trim()] = line.slice(at + 1).trim();
  }
  return out;
}

function extraHeaders(conn) {
  try {
    return parseHeaders(conn.headers);
  } catch (_) {
    throw new ProviderError('The extra headers for this connection are not valid JSON. Fix them in Settings.');
  }
}

/** Server-sent events: calls onData(json, eventName) for each `data:` payload. */
async function readSSE(res, onData) {
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const handle = (block) => {
    let event = '';
    const data = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
    }
    const payload = data.join('\n');
    if (!payload || payload === '[DONE]') return;
    let json;
    try {
      json = JSON.parse(payload);
    } catch (_) {
      return; // keep-alive comments and the like
    }
    onData(json, event || json.type || '');
  };
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    for (let at = buffer.search(/\r?\n\r?\n/); at !== -1; at = buffer.search(/\r?\n\r?\n/)) {
      handle(buffer.slice(0, at));
      buffer = buffer.slice(at).replace(/^\r?\n\r?\n/, '');
    }
  }
  if (buffer.trim()) handle(buffer);
}

async function http(url, { method = 'POST', headers, body, signal, stream }) {
  let res;
  try {
    res = await fetch(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal });
  } catch (error) {
    if (error && error.name === 'AbortError') throw error;
    let where = url;
    try {
      where = new URL(url).origin;
    } catch (_) {
      /* keep the raw string */
    }
    throw new ProviderError(`Couldn't reach ${where}. Check the base URL, and for a local model check that its server is running.`);
  }
  if (res.ok && stream && res.body && res.headers && /text\/event-stream/i.test(res.headers.get('content-type') || '')) return { sse: res };
  const text = await res.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch (_) {
    data = null;
  }
  if (!res.ok) {
    const err = data && (data.error ?? data.message ?? data.detail);
    const detail = typeof err === 'string' ? err : err && err.message ? err.message : err ? JSON.stringify(err) : text.slice(0, 300);
    const hint =
      res.status === 401
        ? 'The API key was rejected'
        : res.status === 403
          ? 'The server refused the request (403: the key lacks access, or the server does not accept requests from this extension)'
          : res.status === 404
          ? 'Not found (check the base URL and model name)'
          : res.status === 429
            ? 'Rate limited or out of quota'
            : `Request failed (${res.status})`;
    throw new ProviderError(`${hint}: ${String(detail).slice(0, 400)}`, res.status);
  }
  if (data === null) throw new ProviderError('The server replied with something that is not JSON: ' + text.slice(0, 200));
  return data;
}

function parseDataUrl(dataUrl) {
  const m = /^data:([^;,]+);base64,(.*)$/s.exec(dataUrl || '');
  return m ? { mediaType: m[1], data: m[2] } : null;
}

const stripThinking = (text) => String(text || '').replace(/<think>[\s\S]*?<\/think>/gi, '').trim();

/** What to show while a reply streams in: no reasoning tags, and nothing from a tool call onward. */
export function visibleText(text) {
  let out = String(text || '').replace(/<think>[\s\S]*?(<\/think>|$)/gi, '');
  const cut = out.search(/<tool_call|<\|tool_call|<functioncall|<function=|<\|python_tag\|>|(^|\n)\s*\{\s*"name"\s*:/i);
  if (cut !== -1) out = out.slice(0, cut);
  return out.trim();
}

function parseArgs(value) {
  if (value && typeof value === 'object') return value;
  if (!value) return {};
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch (_) {
    return { __invalid: String(value).slice(0, 200) };
  }
}

// --------------------------------------------------------------------------- OpenAI-compatible

export function toOpenAI(system, messages, conn) {
  const out = system ? [{ role: 'system', content: system }] : [];
  let images = [];
  const flushImages = () => {
    if (!images.length) return;
    out.push({ role: 'user', content: [{ type: 'text', text: 'Screenshot returned by the screenshot tool:' }, ...images.map((url) => ({ type: 'image_url', image_url: { url } }))] });
    images = [];
  };
  for (const m of messages) {
    if (m.role !== 'tool') flushImages(); // tool results must directly follow the assistant turn
    if (m.role === 'user') {
      const pics = conn.vision ? m.images || [] : [];
      out.push({ role: 'user', content: pics.length ? [{ type: 'text', text: m.text }, ...pics.map((url) => ({ type: 'image_url', image_url: { url } }))] : m.text });
    } else if (m.role === 'assistant') {
      if (m.raw && m.raw.connId === conn.id && m.raw.type === 'openai') {
        out.push(m.raw.message); // replay exactly what this model said, including any provider-specific fields
        continue;
      }
      const msg = { role: 'assistant', content: m.text || null };
      if (m.toolCalls && m.toolCalls.length) msg.tool_calls = m.toolCalls.map((tc) => ({ id: tc.id, type: 'function', function: { name: tc.name, arguments: JSON.stringify(tc.args || {}) } }));
      if (msg.content === null && !msg.tool_calls) continue;
      out.push(msg);
    } else if (m.role === 'tool') {
      out.push({ role: 'tool', tool_call_id: m.toolCallId, content: m.text || '' });
      if (m.image && conn.vision) images.push(m.image);
    }
  }
  flushImages();
  return out;
}

export function fromOpenAI(data, conn) {
  const choice = data && data.choices && data.choices[0];
  if (!choice || !choice.message) throw new ProviderError('The model returned an empty response.');
  const msg = choice.message;
  const content = Array.isArray(msg.content) ? msg.content.map((p) => (typeof p === 'string' ? p : p.text || '')).join('') : msg.content || '';
  const calls = Array.isArray(msg.tool_calls) ? msg.tool_calls.filter((tc) => tc && tc.function && tc.function.name) : [];
  for (const tc of calls) if (!tc.id) tc.id = callId();
  return {
    role: 'assistant',
    text: stripThinking(content),
    toolCalls: calls.map((tc) => ({ id: tc.id, name: tc.function.name, args: parseArgs(tc.function.arguments) })),
    raw: { connId: conn.id, type: 'openai', message: { ...msg, role: 'assistant' } },
    stop: choice.finish_reason || null,
  };
}

/** Rebuilds a complete chat-completions response from its streamed chunks. */
export function openAIStreamCollector(onText) {
  const message = { role: 'assistant', content: '' };
  const calls = [];
  let finish = null;
  return {
    add(chunk) {
      if (chunk.error) throw new ProviderError('The model stopped with an error: ' + (chunk.error.message || JSON.stringify(chunk.error)));
      const choice = chunk.choices && chunk.choices[0];
      if (!choice) return;
      const d = choice.delta || choice.message || {};
      if (typeof d.content === 'string' && d.content) {
        message.content += d.content;
        if (onText) onText(message.content);
      }
      for (const key of ['reasoning_content', 'reasoning']) if (typeof d[key] === 'string' && d[key]) message[key] = (message[key] || '') + d[key];
      for (const tc of d.tool_calls || []) {
        const i = Number.isInteger(tc.index) ? tc.index : calls.length;
        const slot = calls[i] || (calls[i] = { id: '', type: 'function', function: { name: '', arguments: '' } });
        if (tc.id) slot.id = tc.id;
        if (tc.function && tc.function.name && !slot.function.name) slot.function.name = tc.function.name;
        if (tc.function && tc.function.arguments !== undefined) slot.function.arguments += typeof tc.function.arguments === 'string' ? tc.function.arguments : JSON.stringify(tc.function.arguments);
      }
      if (choice.finish_reason) finish = choice.finish_reason;
    },
    result() {
      const done = { ...message, content: message.content || null };
      const list = calls.filter(Boolean);
      if (list.length) done.tool_calls = list;
      return { choices: [{ finish_reason: finish, message: done }] };
    },
  };
}

async function openaiChat(conn, system, messages, tools, signal, onText, maxTokens) {
  const headers = { 'content-type': 'application/json', ...extraHeaders(conn) };
  if (conn.apiKey) headers.authorization = 'Bearer ' + conn.apiKey;
  const stream = !!onText && conn.stream !== false;
  const body = { model: conn.model, messages: toOpenAI(system, messages, conn), stream };
  if (maxTokens) body.max_tokens = maxTokens;
  if (tools.length) body.tools = tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } }));
  const data = await http(trimUrl(conn.baseUrl) + '/chat/completions', { headers, body, signal, stream });
  if (!data.sse) return fromOpenAI(data, conn);
  const collector = openAIStreamCollector(onText);
  await readSSE(data.sse, (chunk) => collector.add(chunk));
  return fromOpenAI(collector.result(), conn);
}

// --------------------------------------------------------------------------- Anthropic

const anthropicBase = (conn) => trimUrl(conn.baseUrl || 'https://api.anthropic.com').replace(/\/v1$/, '');

function anthropicHeaders(conn) {
  return {
    'content-type': 'application/json',
    'x-api-key': conn.apiKey || '',
    'anthropic-version': '2023-06-01',
    'anthropic-dangerous-direct-browser-access': 'true', // the request comes straight from the browser, with the user's own key
    ...extraHeaders(conn),
  };
}

function imageBlock(dataUrl) {
  const parsed = parseDataUrl(dataUrl);
  return parsed ? { type: 'image', source: { type: 'base64', media_type: parsed.mediaType, data: parsed.data } } : null;
}

export function toAnthropic(messages, conn) {
  const out = [];
  let results = null; // every tool result for one assistant turn goes in a single user message
  const flush = () => {
    if (results) out.push({ role: 'user', content: results });
    results = null;
  };
  for (const m of messages) {
    if (m.role !== 'tool') flush();
    if (m.role === 'user') {
      const content = [{ type: 'text', text: m.text }];
      if (conn.vision) for (const url of m.images || []) content.push(imageBlock(url));
      out.push({ role: 'user', content: content.filter(Boolean) });
    } else if (m.role === 'assistant') {
      if (m.raw && m.raw.connId === conn.id && m.raw.type === 'anthropic') {
        out.push({ role: 'assistant', content: m.raw.content }); // unchanged, so the model's own reasoning blocks stay valid
        continue;
      }
      const content = [];
      if (m.text) content.push({ type: 'text', text: m.text });
      for (const tc of m.toolCalls || []) content.push({ type: 'tool_use', id: tc.id, name: tc.name, input: tc.args || {} });
      if (content.length) out.push({ role: 'assistant', content });
    } else if (m.role === 'tool') {
      const content = [{ type: 'text', text: m.text || '(no output)' }];
      const pic = conn.vision && m.image ? imageBlock(m.image) : null;
      if (pic) content.push(pic);
      const block = { type: 'tool_result', tool_use_id: m.toolCallId, content };
      if (m.isError) block.is_error = true;
      (results = results || []).push(block);
    }
  }
  flush();
  return out;
}

export function fromAnthropic(data, conn) {
  const blocks = Array.isArray(data && data.content) ? data.content : [];
  let text = blocks.filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim();
  if (data.stop_reason === 'refusal') {
    const why = data.stop_details && data.stop_details.explanation ? ' ' + data.stop_details.explanation : '';
    text = (text ? text + '\n\n' : '') + 'The model declined this request.' + why;
  } else if (data.stop_reason === 'max_tokens') {
    text = (text ? text + '\n\n' : '') + '(The reply was cut off at the output limit.)';
  }
  return {
    role: 'assistant',
    text,
    toolCalls: data.stop_reason === 'refusal' ? [] : blocks.filter((b) => b.type === 'tool_use').map((b) => ({ id: b.id, name: b.name, args: b.input || {} })),
    raw: data.stop_reason === 'refusal' ? null : { connId: conn.id, type: 'anthropic', content: blocks },
    stop: data.stop_reason || null,
  };
}

/** Rebuilds a complete Messages API response from its streamed events, keeping every block intact for replay. */
export function anthropicStreamCollector(onText) {
  const out = { content: [], stop_reason: null, stop_details: null };
  const json = [];
  const shownText = () => out.content.filter((b) => b && b.type === 'text').map((b) => b.text).join('\n');
  return {
    add(event) {
      switch (event.type) {
        case 'message_start':
          Object.assign(out, { id: event.message.id, model: event.message.model });
          break;
        case 'content_block_start': {
          const block = { ...event.content_block };
          if (block.type === 'tool_use') {
            block.input = {};
            json[event.index] = '';
          }
          out.content[event.index] = block;
          break;
        }
        case 'content_block_delta': {
          const block = out.content[event.index];
          const d = event.delta || {};
          if (!block) break;
          if (d.type === 'text_delta') {
            block.text = (block.text || '') + d.text;
            if (onText) onText(shownText());
          } else if (d.type === 'input_json_delta') json[event.index] += d.partial_json || '';
          else if (d.type === 'thinking_delta') block.thinking = (block.thinking || '') + d.thinking;
          else if (d.type === 'signature_delta') block.signature = (block.signature || '') + d.signature;
          break;
        }
        case 'content_block_stop': {
          const block = out.content[event.index];
          if (block && block.type === 'tool_use') {
            const raw = json[event.index];
            try {
              block.input = raw ? JSON.parse(raw) : {};
            } catch (_) {
              block.input = { __invalid: raw.slice(0, 200) };
            }
          }
          break;
        }
        case 'message_delta':
          if (event.delta && event.delta.stop_reason) out.stop_reason = event.delta.stop_reason;
          if (event.delta && event.delta.stop_details) out.stop_details = event.delta.stop_details;
          break;
        case 'error':
          throw new ProviderError('The model stopped with an error: ' + ((event.error && event.error.message) || 'unknown error'));
        default:
          break;
      }
    },
    result() {
      return { ...out, content: out.content.filter(Boolean) };
    },
  };
}

async function anthropicChat(conn, system, messages, tools, signal, onText, maxTokens) {
  // No sampling or thinking parameters: current models reject several of them, and the defaults are right here.
  const stream = !!onText && conn.stream !== false;
  const body = { model: conn.model, max_tokens: maxTokens || (stream ? 32000 : 16000), messages: toAnthropic(messages, conn) };
  if (system) body.system = system;
  if (tools.length) body.tools = tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters }));
  if (stream) body.stream = true;
  // The system prompt, tools and earlier turns repeat on every step, so cache them (Anthropic's own API only;
  // gateways that speak this format may not accept the field).
  if (/^https:\/\/api\.anthropic\.com$/i.test(anthropicBase(conn))) body.cache_control = { type: 'ephemeral' };
  const data = await http(anthropicBase(conn) + '/v1/messages', { headers: anthropicHeaders(conn), body, signal, stream });
  if (!data.sse) return fromAnthropic(data, conn);
  const collector = anthropicStreamCollector(onText);
  await readSSE(data.sse, (event) => collector.add(event));
  return fromAnthropic(collector.result(), conn);
}

// --------------------------------------------------------------------------- text protocol
// For models or apps with no function-calling support: tools are described in the prompt and
// the model asks for one by writing <tool_call>{"name": ..., "arguments": {...}}</tool_call>.

export function textToolInstructions(tools) {
  const list = tools
    .map((t) => {
      const props = Object.entries((t.parameters && t.parameters.properties) || {});
      const required = new Set((t.parameters && t.parameters.required) || []);
      const params = props.map(([name, p]) => `    - ${name} (${p.type}${required.has(name) ? ', required' : ''})${p.enum ? ' one of ' + p.enum.join(', ') : ''}${p.description ? ': ' + p.description : ''}`).join('\n');
      return `- ${t.name}: ${t.description}${params ? '\n' + params : ''}`;
    })
    .join('\n');
  return [
    '# Tools',
    'You can use the tools below. To use one, end your message with a block in this form:',
    '<tool_call>{"name": "tool_name", "arguments": {"param": "value"}}</tool_call>',
    'You may write several blocks in a row when you already know every ref they need; they run in order. You will receive the results in the next message inside <tool_result> tags. When you are finished, reply normally with no tool_call block.',
    '',
    list,
  ].join('\n');
}

function jsonAt(text, start) {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
    } else if (ch === '"') inString = true;
    else if (ch === '{') depth++;
    else if (ch === '}' && --depth === 0) {
      try {
        return { value: JSON.parse(text.slice(start, i + 1)), end: i + 1 };
      } catch (_) {
        return null;
      }
    }
  }
  return null;
}

const looseObject = (s) => {
  try {
    const v = JSON.parse(s);
    return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
  } catch (_) {
    const found = jsonAt(s, 0);
    return found && typeof found.value === 'object' ? found.value : null;
  }
};

/** Parse a tool call's JSON, repairing the commonest small-model slip: a list written as a string with its quotes unescaped. */
export function parseLooseJSON(raw) {
  const text = String(raw || '').trim();
  return looseObject(text) || looseObject(text.replace(/:\s*"(\[)/g, ':$1').replace(/(\])"(\s*[,}])/g, '$1$2'));
}

/** Every tool call block in a reply, in order, for models that batch several steps. */
export function parseTextToolCalls(text, toolNames) {
  const source = stripThinking(text);
  const known = new Set(toolNames || []);
  const named = [...known].filter((n) => /^[a-z_][a-z0-9_]*$/i.test(n)).join('|');
  const tag = new RegExp(`<tool_call>|<\\|tool_call\\|?>|<functioncall>${named ? `|<(?:${named})>(?=\\s*\\{)` : ''}`, 'gi');
  const calls = [];
  let first = -1;
  for (const m of source.matchAll(tag)) {
    const brace = source.indexOf('{', m.index);
    if (brace === -1) continue;
    const close = source.slice(brace).search(/<\/?(tool_call|functioncall)>|<\|tool_call|<\/[a-z_][a-z0-9_]*>/i);
    const raw = close === -1 ? source.slice(brace) : source.slice(brace, brace + close);
    const own = /^<(tool_call|functioncall)>$/i.test(m[0]) ? null : /^<([a-z_][a-z0-9_]*)>$/i.exec(m[0]); // <click>{…}: the tag names the tool
    let value = parseLooseJSON(raw);
    if (value && own && !value.name) value = { name: own[1], arguments: value };
    const call = value && parseTextToolCall(`<tool_call>${JSON.stringify(value)}</tool_call>`, [...known]).call;
    if (call) calls.push(call);
    else {
      // Unreadable, but clearly meant as a call: answer it with an error so the model can resend, instead of ending the task.
      const name = (own && own[1]) || (/"name"\s*:\s*"([\w-]+)"/.exec(raw) || [])[1];
      if (!name || (known.size && !known.has(name))) continue;
      calls.push({ name, args: { __invalid: raw.slice(0, 200) } });
    }
    if (first === -1) first = m.index;
  }
  if (calls.length) return { text: source.slice(0, first).trim(), calls };
  const single = parseTextToolCall(text, toolNames); // fences, <function=…>, bare JSON lists
  return { text: single.text, calls: single.call ? [single.call] : [] };
}

export function parseTextToolCall(text, toolNames) {
  const source = stripThinking(text);
  const known = new Set(toolNames || []);
  const asCall = (obj) => {
    if (!obj || typeof obj !== 'object') return null;
    const name = obj.name || obj.tool || obj.tool_name || (obj.function && obj.function.name);
    let args = obj.arguments ?? obj.args ?? obj.parameters ?? obj.input ?? (obj.function && obj.function.arguments) ?? {};
    if (typeof args === 'string') args = parseArgs(args);
    return typeof name === 'string' && (!known.size || known.has(name)) ? { name, args: args || {} } : null;
  };

  // <tool_call>{…}</tool_call> and the variants other model families use.
  const tagMatch = /<tool_call>|<\|tool_call\|?>|<functioncall>/i.exec(source);
  if (tagMatch) {
    const tag = tagMatch.index;
    const brace = source.indexOf('{', tag);
    const found = brace === -1 ? null : jsonAt(source, brace);
    const call = found && asCall(found.value);
    if (call) return { text: source.slice(0, tag).trim(), call };
  }
  // The tool's own name as the tag: <click>{"ref": 12}</click>, or <click>{"name": "click", "arguments": {…}}</click>.
  for (const m of source.matchAll(/<([a-z_][a-z0-9_]*)>\s*\{/gi)) {
    if (!known.has(m[1])) continue;
    const found = jsonAt(source, m.index + m[0].length - 1);
    if (!found) continue;
    const call = asCall(found.value) || asCall({ name: m[1], arguments: found.value });
    if (call && call.name === m[1]) return { text: source.slice(0, m.index).trim(), call };
  }
  // Qwen-coder style: <function=click><parameter=ref>12</parameter></function>
  const fn = /<function=([\w.-]+)>([\s\S]*?)(?:<\/function>|$)/i.exec(source);
  if (fn && (!known.size || known.has(fn[1]))) {
    const args = {};
    for (const p of fn[2].matchAll(/<parameter=([\w.-]+)>\s*([\s\S]*?)\s*<\/parameter>/gi)) {
      const raw = p[2];
      args[p[1]] = /^-?\d+(\.\d+)?$/.test(raw) ? Number(raw) : raw === 'true' ? true : raw === 'false' ? false : raw;
    }
    return { text: source.slice(0, fn.index).replace(/<tool_call>\s*$/i, '').trim(), call: { name: fn[1], args } };
  }
  // A reply that is nothing but a JSON array of calls: take the first.
  if (/^\s*\[\s*\{/.test(source)) {
    try {
      const list = JSON.parse(source.trim());
      const call = Array.isArray(list) && asCall(list[0]);
      if (call) return { text: '', call };
    } catch (_) {
      /* not JSON after all */
    }
  }
  // Some models put the call in a code fence instead of the tag.
  const fence = /```(?:json|tool_call|tool)?\s*(\{[\s\S]*?\})\s*```/g;
  let m;
  while ((m = fence.exec(source))) {
    const found = jsonAt(m[1], 0);
    const call = found && asCall(found.value);
    if (call && known.has(call.name)) return { text: source.slice(0, m.index).trim(), call };
  }
  return { text: source, call: null };
}

/**
 * Local models sometimes write a tool call into their reply as plain JSON instead of using
 * function calling. If a reply ends with one well-formed call to a real tool, treat it as that call.
 */
export function recoverLeakedCall(text, toolNames) {
  const tagged = parseTextToolCall(text, toolNames);
  if (tagged.call) return tagged;
  const source = tagged.text.replace(/```\s*$/, '').trimEnd();
  let start = -1;
  for (const m of source.matchAll(/(^|\n)[ \t]*(?:<\|python_tag\|>)?(\{)/g)) start = m.index + m[0].lastIndexOf('{');
  if (start === -1) return { text: source, call: null };
  const found = jsonAt(source, start);
  if (!found || source.slice(found.end).trim()) return { text: tagged.text, call: null };
  const obj = found.value;
  const bare = start === 0 && (toolNames || []).includes(obj.name); // the whole reply is just {"name": "read_page"}
  const args = obj.arguments ?? obj.parameters ?? (bare ? {} : undefined);
  // An invented tool name is still passed on as a call: the agent answers it with the list of real tools, so the model can correct itself.
  if (typeof obj.name !== 'string' || !/^[a-z_][a-z0-9_]*$/i.test(obj.name) || !args || typeof args !== 'object' || Array.isArray(args)) return { text: tagged.text, call: null };
  return { text: source.slice(0, start).replace(/```(?:json)?\s*$/, '').replace(/<\|python_tag\|>\s*$/, '').trim(), call: { name: obj.name, args } };
}

export function toTextProtocol(messages) {
  const out = [];
  const pushUser = (text, images) => {
    const last = out[out.length - 1];
    if (last && last.role === 'user') {
      last.text += '\n\n' + text;
      if (images && images.length) last.images = [...(last.images || []), ...images];
    } else out.push({ role: 'user', text, images: images && images.length ? [...images] : undefined });
  };
  for (const m of messages) {
    if (m.role === 'user') pushUser(m.text, m.images);
    else if (m.role === 'assistant') {
      const calls = (m.toolCalls || []).map((call) => `<tool_call>${JSON.stringify({ name: call.name, arguments: call.args || {} })}</tool_call>`);
      const text = [m.text, ...calls].filter(Boolean).join('\n');
      if (text) out.push({ role: 'assistant', text, toolCalls: [] });
    } else if (m.role === 'tool') pushUser(`<tool_result name="${m.name}">\n${m.text || ''}\n</tool_result>`, m.image ? [m.image] : []);
  }
  return out;
}

// --------------------------------------------------------------------------- public API

/** One model turn. Returns a neutral assistant message. */
export async function chat(conn, { system = '', messages, tools = [], signal, onText, maxTokens } = {}) {
  if (!conn) throw new ProviderError('No model is connected. Open Settings and add one.');
  if (!conn.model) throw new ProviderError(`The connection "${conn.name}" has no model name. Set one in Settings.`);
  const textMode = conn.toolMode === 'text' && tools.length > 0;
  const sys = textMode ? [system, textToolInstructions(tools)].filter(Boolean).join('\n\n') : system;
  const msgs = textMode ? toTextProtocol(messages) : messages;
  const native = textMode ? [] : tools;
  const show = onText ? (text) => onText(visibleText(text)) : undefined;
  const reply = conn.type === 'anthropic' ? await anthropicChat(conn, sys, msgs, native, signal, show, maxTokens) : await openaiChat(conn, sys, msgs, native, signal, show, maxTokens);
  if (textMode) {
    const parsed = parseTextToolCalls(reply.text, tools.map((t) => t.name));
    reply.text = parsed.text;
    reply.toolCalls = parsed.calls.map((call) => ({ id: callId(), name: call.name, args: call.args }));
    reply.raw = null;
  } else if (tools.length && !reply.toolCalls.length && reply.text) {
    const leaked = recoverLeakedCall(reply.text, tools.map((t) => t.name));
    if (leaked.call) {
      reply.text = leaked.text;
      reply.toolCalls = [{ id: callId(), name: leaked.call.name, args: leaked.call.args }];
      reply.raw = null; // rebuilt as a proper tool call when it is sent back
    }
  }
  return reply;
}

/** Model ids the endpoint offers, for the model picker. */
export async function listModels(conn) {
  if (conn.type === 'anthropic') {
    const data = await http(anthropicBase(conn) + '/v1/models?limit=100', { method: 'GET', headers: anthropicHeaders(conn) });
    return (data.data || []).map((m) => m.id).filter(Boolean);
  }
  const headers = { ...extraHeaders(conn) };
  if (conn.apiKey) headers.authorization = 'Bearer ' + conn.apiKey;
  const data = await http(trimUrl(conn.baseUrl) + '/models', { method: 'GET', headers });
  const list = Array.isArray(data) ? data : data.data || data.models || [];
  return list.map((m) => (typeof m === 'string' ? m : m.id || m.name)).filter(Boolean).map((id) => String(id).replace(/^models\//, '')).sort();
}

/**
 * The context window a local server actually loaded the model with (Ollama: /api/ps, then the num_ctx
 * in /api/show; LM Studio: /api/v0/models; llama.cpp: /props). Null when it can't be found out.
 */
export async function localContextWindow(conn) {
  let origin;
  try {
    origin = new URL(conn.baseUrl).origin;
  } catch (_) {
    return null;
  }
  const get = (path, body) => http(origin + path, { method: body ? 'POST' : 'GET', headers: { 'content-type': 'application/json' }, body }).catch(() => null);
  const ps = await get('/api/ps');
  const loaded = ps && Array.isArray(ps.models) && ps.models.find((m) => m.name === conn.model || m.model === conn.model);
  if (loaded && loaded.context_length) return Number(loaded.context_length);
  const show = await get('/api/show', { model: conn.model });
  const num = show && typeof show.parameters === 'string' && /num_ctx\s+(\d+)/.exec(show.parameters);
  if (num) return Number(num[1]);
  if (show) return 4096; // Ollama's own default when nothing sets num_ctx
  const lm = await get('/api/v0/models');
  const lmModel = lm && Array.isArray(lm.data) && lm.data.find((m) => m.id === conn.model);
  if (lmModel && (lmModel.loaded_context_length || lmModel.max_context_length)) return Number(lmModel.loaded_context_length || lmModel.max_context_length);
  const props = await get('/props');
  const n = props && ((props.default_generation_settings && props.default_generation_settings.n_ctx) || props.n_ctx);
  return n ? Number(n) : null;
}

/** Checks that the model answers, and whether it can call tools (needed to drive the browser). */
export async function testConnection(conn) {
  const reply = await chat(conn, { messages: [{ role: 'user', text: 'Reply with the single word: ready' }] });
  const result = { reply: reply.text.slice(0, 120), tools: 'ok', detail: '', context: null };
  if (/^http:\/\/(localhost|127\.|10\.|192\.168\.|\[::1\])/i.test(conn.baseUrl || '')) result.context = await localContextWindow(conn).catch(() => null);
  const probe = [{ name: 'report_status', description: 'Report a status word.', parameters: { type: 'object', properties: { status: { type: 'string' } }, required: ['status'] } }];
  try {
    const called = await chat(conn, {
      system: 'You are being tested. When asked to use a tool, use it.',
      messages: [{ role: 'user', text: 'Call the report_status tool with status "ok". Do not answer in plain text.' }],
      tools: probe,
    });
    if (!called.toolCalls.length) {
      result.tools = 'none';
      result.detail = 'The model answered in text instead of calling the tool.';
    }
  } catch (error) {
    result.tools = 'error';
    result.detail = String(error.message || error);
  }
  return result;
}
