// 模型通道：直接调用用户在「AI 设置」里填的接口和模型。
// 支持两种协议：OpenAI 兼容（/chat/completions）和 Anthropic（/messages）。
import { loadSettings } from './settings.mjs';

const SYSTEM_PROMPT = [
  '你是 Eliac 的学习助手，处理大学课程课件和论文的文字内容。',
  '只根据用户给出的材料回答，不编造材料里没有的章节、页码或结论。',
  '用户要求 JSON 时只输出 JSON 本体：不要解释，不要 Markdown 代码块。',
  '材料是中文就用中文，是英文就用英文。',
].join('\n');
const TIMEOUT_MS = 4 * 60 * 1000;
// Anthropic 协议必须写输出上限；OpenAI 兼容接口各家参数名不同，不传，用各家默认值。
const ANTHROPIC_MAX_TOKENS = 8192;

export class LlmError extends Error {
  constructor(code, status, detail = '') {
    super(code);
    this.code = code;
    this.status = status;
    this.detail = detail;
  }
}

// 只从模型回复里取 JSON：去掉代码块围栏，再截第一个 { 到最后一个 }。
export function parseJsonReply(text) {
  if (typeof text !== 'string') return null;
  let body = text.trim();
  const fenced = body.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) body = fenced[1].trim();
  const start = body.indexOf('{');
  const end = body.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    const value = JSON.parse(body.slice(start, end + 1));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

export function plainReply(text, field) {
  let body = String(text ?? '').trim();
  const fenced = body.match(/^```(?:markdown|md|json|text)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/i);
  if (fenced) body = fenced[1].trim();
  if (!new RegExp(`^\\{\\s*"${field}"`).test(body)) return body;
  const value = parseJsonReply(body)?.[field];
  return typeof value === 'string' ? value.trim() : '';
}

function headersFor({ protocol, apiKey }) {
  const headers = { 'Content-Type': 'application/json' };
  if (protocol === 'anthropic') {
    headers['anthropic-version'] = '2023-06-01';
    headers['anthropic-dangerous-direct-browser-access'] = 'true';
    if (apiKey) headers['x-api-key'] = apiKey;
  } else if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }
  return headers;
}

function codeForStatus(status) {
  if (status === 401 || status === 403) return 'llm_auth_failed';
  if (status === 402) return 'llm_no_balance';
  if (status === 404) return 'llm_not_found';
  if (status === 413) return 'llm_input_too_large';
  if (status === 429) return 'rate_limited';
  if (status === 408 || status === 504) return 'llm_timeout';
  if (status >= 500) return 'llm_unavailable';
  return 'llm_rejected';
}

async function request(settings, path, body) {
  let res;
  let raw;
  try {
    res = await fetch(settings.baseUrl + path, {
      method: body ? 'POST' : 'GET',
      headers: headersFor(settings),
      body: body ? JSON.stringify(body) : undefined,
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      cache: 'no-store',
      redirect: 'error', // 不跟随跳转，免得密钥被带到别的地址
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    raw = await res.text();
  } catch (error) {
    if (error?.name === 'TimeoutError') throw new LlmError('llm_timeout', 504);
    throw new LlmError('llm_unreachable', 502);
  }
  let data = null;
  try {
    data = JSON.parse(raw);
  } catch {
    // 不是 JSON，下面按状态码处理
  }
  if (!res.ok) {
    const message = data?.error?.message ?? data?.message ?? (typeof data?.error === 'string' ? data.error : '');
    throw new LlmError(codeForStatus(res.status), res.status, String(message).slice(0, 300));
  }
  if (!data || typeof data !== 'object') throw new LlmError('llm_bad_response', 502);
  return data;
}

// 部分推理模型会把思考过程写进正文，去掉再用。
const stripThinking = (text) => text.replace(/^\s*<think(?:ing)?>[\s\S]*?<\/think(?:ing)?>/i, '').trim();

const textOf = (content) => {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter((block) => block?.type === 'text' && typeof block.text === 'string').map((block) => block.text).join('\n');
};

export async function complete(settings, text) {
  let reply;
  let cut;
  if (settings.protocol === 'anthropic') {
    const data = await request(settings, '/messages', {
      model: settings.model,
      max_tokens: ANTHROPIC_MAX_TOKENS,
      system: SYSTEM_PROMPT,
      messages: [{ role: 'user', content: text }],
    });
    reply = textOf(data.content);
    cut = data.stop_reason === 'max_tokens';
  } else {
    const data = await request(settings, '/chat/completions', {
      model: settings.model,
      messages: [
        { role: 'system', content: SYSTEM_PROMPT },
        { role: 'user', content: text },
      ],
      stream: false,
    });
    const choice = data.choices?.[0];
    reply = textOf(choice?.message?.content);
    cut = choice?.finish_reason === 'length';
  }
  reply = stripThinking(reply);
  // 被截断的回复不完整，不能当成正常结果保存。
  if (cut) throw new LlmError('llm_truncated', 502);
  if (!reply) throw new LlmError('llm_bad_answer', 502);
  return reply;
}

export async function fetchModels(settings) {
  const data = await request(settings, settings.protocol === 'anthropic' ? '/models?limit=1000' : '/models');
  const list = Array.isArray(data.data) ? data.data : [];
  // Gemini 的列表带 models/ 前缀，调用时两种写法都行，去掉更好认。
  const ids = list.map((m) => m?.id).filter((id) => typeof id === 'string' && id).map((id) => id.replace(/^models\//, ''));
  return [...new Set(ids)].sort((a, b) => a.localeCompare(b));
}

export function createLlm() {
  async function current() {
    const settings = await loadSettings();
    if (!settings?.baseUrl || !settings.model) throw new LlmError('llm_not_configured', 400);
    return settings;
  }

  // 发一段文字，要求模型只返回 JSON；解析失败自动重试 1 次。
  async function callJson({ prompt, input }) {
    const settings = await current();
    const started = performance.now();
    const text = `${prompt.trim()}\n\n${input}`;
    let json = parseJsonReply(await complete(settings, text));
    json ??= parseJsonReply(
      await complete(settings, `${text}\n\n上一次输出不是合法 JSON。这次只输出 JSON 本体，不要解释，不要代码块。`),
    );
    if (!json) throw new LlmError('llm_bad_json', 502);
    return { json, latencyMs: Math.round(performance.now() - started), model: settings.model };
  }

  // 写长文字用，不要求 JSON：公式里的反斜杠很容易让 JSON 解析失败。
  async function writeText({ prompt, input }) {
    return complete(await current(), `${prompt.trim()}\n\n${input}`);
  }

  return { callJson, writeText };
}
