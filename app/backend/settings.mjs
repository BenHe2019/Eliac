// AI 设置：只存在这台电脑的 chrome.storage.local，不走 Chrome 同步。
const KEY = 'aiSettings';

// 只预填接口地址和协议；模型名由用户自己填（或点「获取模型列表」挑选）。
export const PRESETS = [
  { id: 'deepseek', name: 'DeepSeek', protocol: 'openai', baseUrl: 'https://api.deepseek.com/v1' },
  { id: 'kimi', name: 'Kimi（月之暗面）', protocol: 'openai', baseUrl: 'https://api.moonshot.cn/v1' },
  { id: 'qwen', name: '通义千问（阿里云百炼）', protocol: 'openai', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1' },
  { id: 'zhipu', name: '智谱 GLM', protocol: 'openai', baseUrl: 'https://open.bigmodel.cn/api/paas/v4' },
  { id: 'openai', name: 'OpenAI', protocol: 'openai', baseUrl: 'https://api.openai.com/v1' },
  { id: 'anthropic', name: 'Anthropic Claude', protocol: 'anthropic', baseUrl: 'https://api.anthropic.com/v1' },
  { id: 'gemini', name: 'Google Gemini', protocol: 'openai', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai' },
  { id: 'openrouter', name: 'OpenRouter', protocol: 'openai', baseUrl: 'https://openrouter.ai/api/v1' },
  { id: 'ollama', name: 'Ollama（本机模型）', protocol: 'openai', baseUrl: 'http://localhost:11434/v1' },
  { id: 'custom', name: '自定义', protocol: 'openai', baseUrl: '' },
];

const isLocalHost = (host) => host === 'localhost' || host === '127.0.0.1';

// 只接受 https；http 只允许本机，免得密钥明文传出去。误贴了完整接口地址时去掉末尾那一段。
export function normalizeBaseUrl(value) {
  let url;
  try {
    url = new URL(String(value ?? '').trim());
  } catch {
    throw new Error('接口地址不完整，要以 https:// 开头');
  }
  if (url.username || url.password || url.search || url.hash) throw new Error('接口地址里不要带账号、? 或 #');
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLocalHost(url.hostname))) {
    throw new Error('接口地址必须用 https://（只有本机 localhost 可以用 http://）');
  }
  const path = url.pathname.replace(/\/+$/, '').replace(/\/(chat\/completions|messages|models)$/, '');
  return url.origin + path;
}

export function cleanSettings(raw) {
  const settings = {
    preset: PRESETS.some((p) => p.id === raw?.preset) ? raw.preset : 'custom',
    protocol: raw?.protocol === 'anthropic' ? 'anthropic' : 'openai',
    baseUrl: normalizeBaseUrl(raw?.baseUrl),
    apiKey: String(raw?.apiKey ?? '').trim(),
    model: String(raw?.model ?? '').trim(),
  };
  // 请求头只能放可见的 ASCII 字符，粘贴时混进来的中文或换行在这里就拦下。
  if (!/^[\x21-\x7e]*$/.test(settings.apiKey)) throw new Error('API Key 里有空格、换行或中文，请重新复制');
  if (!settings.apiKey && !isLocalHost(new URL(settings.baseUrl).hostname)) throw new Error('请填写 API Key');
  return settings;
}

export async function loadSettings() {
  return (await chrome.storage.local.get(KEY))[KEY] ?? null;
}

export async function saveSettings(settings) {
  await chrome.storage.local.set({ [KEY]: settings });
}

export async function clearSettings() {
  await chrome.storage.local.remove(KEY);
}

// 向 Chrome 申请访问这一个域名。必须直接由点击触发，前面不能有别的 await。
export function requestAccess(baseUrl) {
  const { protocol, hostname } = new URL(baseUrl);
  return chrome.permissions.request({ origins: [`${protocol}//${hostname}/*`] });
}
