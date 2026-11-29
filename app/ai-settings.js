// 「AI 设置」对话框：填接口地址、密钥和模型，测试通过与否都可以保存。
import { complete, fetchModels } from './backend/llm.mjs';
import {
  PRESETS,
  cleanSettings,
  clearSettings,
  loadSettings,
  normalizeBaseUrl,
  requestAccess,
  saveSettings,
} from './backend/settings.mjs';

const $ = (sel) => document.querySelector(sel);
let ui = null;
let runSeq = 0; // 表单一改或对话框一关，正在进行的测试结果就作废

function setStatus(text, kind = '') {
  const el = $('#ai-status');
  el.textContent = text;
  el.className = `hint ai-status ${kind}`;
}

const readForm = () => ({
  preset: $('#ai-preset').value,
  protocol: $('#ai-protocol').value,
  baseUrl: $('#ai-base').value,
  apiKey: $('#ai-key').value,
  model: $('#ai-model').value,
});

function fillForm(settings) {
  $('#ai-preset').value = settings.preset;
  $('#ai-protocol').value = settings.protocol;
  $('#ai-base').value = settings.baseUrl;
  $('#ai-key').value = settings.apiKey;
  $('#ai-model').value = settings.model;
  $('#ai-model-list').textContent = '';
}

const blank = () => ({ preset: PRESETS[0].id, protocol: PRESETS[0].protocol, baseUrl: PRESETS[0].baseUrl, apiKey: '', model: '' });

const originOf = (value) => {
  try {
    return new URL(normalizeBaseUrl(value)).origin;
  } catch {
    return null;
  }
};

// 阅读页提问框旁边显示当前模型。
export async function refreshAiStatus() {
  const settings = await loadSettings();
  $('#ask-model').textContent = settings ? `模型：${settings.model}` : '还没填 API，点这里设置';
  $('#ai-settings-btn').textContent = settings ? 'AI 设置' : 'AI 设置（未填写）';
}

export async function openAiSettings() {
  const dialog = $('#ai-dialog');
  if (dialog.open) return;
  fillForm((await loadSettings()) ?? blank());
  setStatus('');
  if (!dialog.open) dialog.showModal();
}

// 三个按钮的共同步骤：检查表单 → 申请访问该域名 → 执行。
async function run(button, { needModel, busy }, action) {
  let settings;
  try {
    settings = cleanSettings(readForm());
    if (needModel && !settings.model) throw new Error('请填写模型名');
  } catch (err) {
    setStatus(err.message, 'error');
    return;
  }
  const seq = ++runSeq;
  // 必须在第一个 await 之前申请，否则 Chrome 不认这次点击。
  const access = requestAccess(settings.baseUrl);
  button.disabled = true;
  setStatus(busy);
  try {
    if (!(await access)) throw new Error('Chrome 没有允许访问这个接口地址，请再点一次并选「允许」');
    const result = await action(settings);
    if (seq === runSeq) result?.();
  } catch (err) {
    if (seq !== runSeq) return;
    const detail = err?.detail ? `（接口返回：${err.detail}）` : '';
    setStatus(err?.code?.startsWith?.('llm_') || err?.code === 'rate_limited' ? ui.aiErrorText(err) + detail : err.message, 'error');
  } finally {
    button.disabled = false;
  }
}

export function bindAiSettings(helpers) {
  ui = helpers;
  for (const preset of PRESETS) $('#ai-preset').append(new Option(preset.name, preset.id));

  $('#ai-settings-btn').addEventListener('click', openAiSettings);
  $('#ask-model').addEventListener('click', openAiSettings);
  $('#ai-cancel').addEventListener('click', () => $('#ai-dialog').close());
  $('#ai-dialog').addEventListener('close', () => {
    runSeq += 1;
    $('#ai-key').value = '';
  });
  $('#ai-form').addEventListener('input', () => {
    runSeq += 1;
    setStatus('');
  });

  let lastOrigin = null;
  $('#ai-base').addEventListener('focus', () => {
    lastOrigin = originOf($('#ai-base').value);
  });
  // 换了服务器就清空密钥，免得把一家的密钥发给另一家。
  $('#ai-base').addEventListener('change', () => {
    if (lastOrigin && originOf($('#ai-base').value) !== lastOrigin) $('#ai-key').value = '';
    lastOrigin = originOf($('#ai-base').value);
    $('#ai-model-list').textContent = '';
  });
  $('#ai-preset').addEventListener('change', () => {
    const preset = PRESETS.find((p) => p.id === $('#ai-preset').value);
    fillForm({ preset: preset.id, protocol: preset.protocol, baseUrl: preset.baseUrl, apiKey: '', model: '' });
  });

  $('#ai-fetch-models').addEventListener('click', (event) =>
    run(event.currentTarget, { needModel: false, busy: '正在获取模型列表…' }, async (settings) => {
      const models = await fetchModels(settings);
      return () => {
        $('#ai-model-list').replaceChildren(...models.map((id) => new Option(id, id)));
        if (models.length) setStatus(`找到 ${models.length} 个模型，点模型输入框选择（先清空输入框才会显示全部）。`, 'ok');
        else setStatus('这个接口没有返回模型列表，请直接填写模型名。', 'error');
      };
    }),
  );

  $('#ai-test').addEventListener('click', (event) =>
    run(event.currentTarget, { needModel: true, busy: '正在测试，会调用一次模型…' }, async (settings) => {
      await complete(settings, '请只回复两个字：你好');
      return () => setStatus('连接正常，模型能回答。记得点「保存」。', 'ok');
    }),
  );

  $('#ai-form').addEventListener('submit', (event) => {
    event.preventDefault();
    run($('#ai-save'), { needModel: true, busy: '正在保存…' }, async (settings) => {
      await saveSettings(settings);
      await refreshAiStatus();
      return () => {
        $('#ai-dialog').close();
        ui.showToast(`已保存，之后都用模型 ${settings.model}。`);
      };
    });
  });

  $('#ai-clear').addEventListener('click', async () => {
    runSeq += 1;
    await clearSettings();
    fillForm(blank());
    await refreshAiStatus();
    setStatus('已清除这台电脑上的接口地址、密钥和模型。', 'ok');
  });

  refreshAiStatus();
}
