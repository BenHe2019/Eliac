// 端到端检查：用本机 Chrome（独立的临时用户目录）加载扩展，配一个假的 AI 接口，走一遍主要流程。
// 运行：node test/chrome.mjs   （Chrome 不在默认位置时设环境变量 CHROME_PATH）
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const chromePath = [
  process.env.CHROME_PATH,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome',
].find((p) => p && existsSync(p));
if (!chromePath) throw new Error('找不到 Chrome，请设置 CHROME_PATH');

// ---- 假的 AI 接口：同时支持 OpenAI 兼容协议和 Anthropic 协议 ----
const calls = [];
let forced = null;
const api = createServer(async (req, res) => {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*, Authorization', 'Access-Control-Allow-Private-Network': 'true' };
  if (req.method === 'OPTIONS') return res.writeHead(204, cors).end();
  const send = (status, body) => res.writeHead(status, { ...cors, 'Content-Type': 'application/json' }).end(JSON.stringify(body));
  const body = raw ? JSON.parse(raw) : null;
  calls.push({ url: req.url, headers: req.headers, body });
  if (forced) return send(forced, { error: { message: 'forced error' } });
  if (req.url.includes('/models')) return send(200, { data: [{ id: 'mock-b' }, { id: 'models/mock-a' }] });
  const text = body.messages.at(-1).content;
  let reply = '<think>想一想</think>先看第 1 页（p.1）。';
  if (text.includes('"terms"')) reply = '{"terms":[{"term":"basis","zh":"基","note":"线性无关且张成空间","pages":[1]}]}';
  else if (text.includes('"items"')) reply = '```json\n{"items":[{"level":1,"title":"Vectors","page_no":1},{"level":2,"title":"Linear maps","page_no":1}]}\n```';
  if (req.url.endsWith('/messages')) return send(200, { content: [{ type: 'thinking', thinking: 'x' }, { type: 'text', text: reply }], stop_reason: 'end_turn' });
  return send(200, { choices: [{ message: { content: reply }, finish_reason: 'stop' }] });
});
await new Promise((r) => api.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${api.address().port}/v1`;

// ---- 启动 Chrome，通过调试管道加载扩展 ----
const profile = mkdtempSync(join(tmpdir(), 'eliac-chrome-'));
const chrome = spawn(
  chromePath,
  ['--headless=new', '--remote-debugging-pipe', '--enable-unsafe-extension-debugging', '--no-first-run', '--no-default-browser-check', '--window-size=1400,950', `--user-data-dir=${profile}`, 'about:blank'],
  { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] },
);
let seq = 0;
let buffer = '';
const waiting = new Map();
const problems = [];
chrome.stdio[4].setEncoding('utf8');
chrome.stdio[4].on('data', (data) => {
  buffer += data;
  const parts = buffer.split('\0');
  buffer = parts.pop();
  for (const part of parts) {
    const msg = JSON.parse(part);
    if (msg.id) {
      const { ok, no } = waiting.get(msg.id);
      waiting.delete(msg.id);
      if (msg.error) no(new Error(msg.error.message));
      else ok(msg.result);
    } else if (msg.method === 'Runtime.exceptionThrown') {
      problems.push(msg.params.exceptionDetails.exception?.description ?? msg.params.exceptionDetails.text);
    } else if (msg.method === 'Log.entryAdded' && msg.params.entry.level === 'error') {
      problems.push(`${msg.params.entry.text} ${msg.params.entry.url ?? ''}`);
    }
  }
});
const cdp = (method, params = {}, sessionId) =>
  new Promise((ok, no) => {
    const id = ++seq;
    waiting.set(id, { ok, no });
    chrome.stdio[3].write(`${JSON.stringify({ id, method, params, sessionId })}\0`);
  });

let failed = 0;
const check = (name, pass, detail = '') => {
  if (!pass) failed += 1;
  console.log(`${pass ? 'PASS' : 'FAIL'} ${name}${pass ? '' : ` → ${JSON.stringify(detail)}`}`);
};
const timer = setTimeout(() => {
  console.error('超过 3 分钟没有跑完');
  chrome.kill();
  process.exit(1);
}, 180000);

try {
  const { id: extensionId } = await cdp('Extensions.loadUnpacked', { path: root });
  const { targetId } = await cdp('Target.createTarget', { url: `chrome-extension://${extensionId}/app/index.html` });
  const { sessionId } = await cdp('Target.attachToTarget', { targetId, flatten: true });
  for (const domain of ['Runtime', 'Log', 'Page']) await cdp(`${domain}.enable`, {}, sessionId);

  const run = async (expression) => {
    const out = await cdp('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true }, sessionId);
    if (out.exceptionDetails) throw new Error(out.exceptionDetails.exception?.description ?? out.exceptionDetails.text);
    return out.result.value;
  };
  const until = async (expression, ms = 25000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (await run(expression).catch(() => false)) return true;
      await new Promise((r) => setTimeout(r, 200));
    }
    return false;
  };
  const shot = async (name) => {
    if (!process.env.SHOT_DIR) return;
    const { data } = await cdp('Page.captureScreenshot', { format: 'png' }, sessionId);
    writeFileSync(join(process.env.SHOT_DIR, `${name}.png`), Buffer.from(data, 'base64'));
  };
  const setFields = (fields) =>
    run(`for (const [id, v] of Object.entries(${JSON.stringify(fields)})) { const el = document.getElementById(id); el.value = v; el.dispatchEvent(new Event('input', { bubbles: true })); }`);
  const apiCall = (path, method = 'GET', body = null) =>
    run(`import('./backend/local.mjs').then((m) => m.apiJson(${JSON.stringify(path)}, ${JSON.stringify(body ? { method, body: JSON.stringify(body) } : { method })})).catch((e) => ({ error: e.message }))`);

  // ---- 书架、示例科目、导图、原版 PDF ----
  check('书架显示示例科目', await until(`/\\d+ 个素材/.test(document.querySelector('#shelf-grid')?.textContent)`), await run('document.body.innerText.slice(0, 300)'));
  check('第三方库都能加载', await run('Boolean(window.marked && window.katex && window.renderMathInElement && window.d3 && window.markmap?.Markmap && window.markmap?.Transformer)'));
  check('没填 API 时有提示', (await run(`document.querySelector('#ai-settings-btn').textContent`)).includes('未填写'));
  await shot('1-shelf');
  const demo = (await apiCall('/subjects')).subjects.find((s) => s.is_demo);
  const detail = await apiCall(`/subjects/${demo.id}`);
  check('示例科目有素材、导图和考点', detail.materials.length === 19 && detail.mindmap_nodes.length > 10 && detail.exam_items.length > 0, Object.keys(detail));
  check('示例科目只读', /demo_read_only|forbidden/.test((await apiCall(`/subjects/${demo.id}`, 'DELETE')).error ?? ''));
  const demoPdf = detail.materials.find((m) => m.kind === 'learn');
  await run(`location.hash = '#/read/${demoPdf.id}/${demoPdf.page_from}'`);
  check('示例课件显示 PDF 原页', await until(`!document.querySelector('#pdf-canvas').hidden && document.querySelector('#pdf-canvas').width > 500`));
  check('示例关键词不用 AI', (await until(`document.querySelector('#glossary-list').children.length > 0`)) && calls.length === 0, calls.length);
  await run(`document.querySelector('#view-toggle').click()`);
  check('导图能画出来', await until(`document.querySelectorAll('#mindmap-svg g.markmap-node').length > 5`));
  await shot('2-mindmap');
  await run(`document.querySelector('#view-toggle').click()`);
  await run(`import('./vendor/html2canvas/html2canvas.min.js')`);
  check('文字页截图库可用', await run(`html2canvas(document.querySelector('#ask-panel')).then((c) => c.width > 0)`));

  // ---- AI 设置 ----
  // 没填 API 就提问：要打开设置，问题还在输入框里。
  await setFields({ 'ask-input': '什么是基？' });
  await run(`document.querySelector('#ask-form').requestSubmit()`);
  check('没填 API 时提问会打开设置', await until(`document.querySelector('#ai-dialog').open`));
  check('没问成的问题还在', (await run(`document.querySelector('#ask-input').value`)) === '什么是基？');
  await shot('3-settings');
  // 无法自动点 Chrome 的授权弹窗，这里只替换弹窗这一步，并记录申请了什么。
  await run(`window.asked = []; chrome.permissions.request = async (p) => { window.asked.push(...p.origins); return true; }; 0`);
  const status = () => run(`document.querySelector('#ai-status').textContent`);
  await setFields({ 'ai-preset': 'custom', 'ai-base': 'http://example.com/v1', 'ai-key': 'test-key', 'ai-model': 'mock-a' });
  await run(`document.querySelector('#ai-save').click()`);
  check('拒绝非本机的 http 地址', (await status()).includes('https://') && (await run('window.asked.length')) === 0, await status());
  await setFields({ 'ai-base': `${base}/chat/completions` });
  await run(`document.querySelector('#ai-fetch-models').click()`);
  check('能获取模型列表', await until(`document.querySelectorAll('#ai-model-list option').length === 2`), await status());
  await run(`document.querySelector('#ai-test').click()`);
  check('测试连接成功', await until(`document.querySelector('#ai-status').classList.contains('ok')`), await status());
  forced = 401;
  await run(`document.querySelector('#ai-test').click()`);
  check('密钥错误有明确提示', await until(`document.querySelector('#ai-status').textContent.includes('API Key 不对')`), await status());
  forced = null;
  await run(`document.querySelector('#ai-save').click()`);
  check('能保存设置', await until(`!document.querySelector('#ai-dialog').open`), await status());
  check('只申请这一个域名的权限', (await run('[...new Set(window.asked)].join()')) === 'http://127.0.0.1/*', await run('window.asked'));
  check('换服务器会清空密钥', await run(`(async () => {
    document.querySelector('#ai-settings-btn').click();
    while (!document.querySelector('#ai-dialog').open) await new Promise((r) => setTimeout(r, 50));
    const el = document.querySelector('#ai-base');
    el.dispatchEvent(new Event('focus'));
    el.value = 'https://other.example/v1';
    el.dispatchEvent(new Event('change', { bubbles: true }));
    const cleared = document.querySelector('#ai-key').value === '';
    document.querySelector('#ai-cancel').click();
    return cleared;
  })()`));

  // ---- 提问 ----
  await run(`document.querySelector('#ask-form').requestSubmit()`);
  check('提问能得到回答，思考过程被去掉', await until(`document.querySelector('#ask-log').textContent.includes('先看第 1 页') && !document.querySelector('#ask-log').textContent.includes('想一想')`));
  const last = calls.at(-1);
  check('用的是填写的地址、密钥和模型', last.url === '/v1/chat/completions' && last.headers.authorization === 'Bearer test-key' && last.body.model === 'mock-a', last);
  await shot('4-ask');

  // ---- 新建科目、导入真实 PDF、整理导图 ----
  await run(`location.hash = '#/'`);
  await run(`document.querySelector('#shelf-import-open').click()`);
  await until(`document.querySelector('#import-dialog').open`);
  await run(`(async () => {
    const blob = await (await fetch('./demo/linear-independence.pdf')).blob();
    const dt = new DataTransfer();
    dt.items.add(new File([blob], 'my-course.pdf', { type: 'application/pdf' }));
    const input = document.querySelector('#material-input');
    input.files = dt.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
    const pick = document.querySelector('#subject-select-input');
    pick.value = '__new__';
    pick.dispatchEvent(new Event('change', { bubbles: true }));
    document.querySelector('#subject-new-name').value = '测试科目';
  })()`);
  await until(`document.querySelector('#import-file-info').textContent.includes('共')`);
  await run(`document.querySelector('#import-form').requestSubmit()`);
  let mine = null;
  let imported = null;
  for (let i = 0; i < 100; i++) {
    mine = (await apiCall('/subjects')).subjects?.find((s) => s.name === '测试科目');
    imported = mine && (await apiCall(`/subjects/${mine.id}`));
    if (imported?.materials?.length && imported.materials.every((m) => ['done', 'failed'].includes(m.status))) break;
    await new Promise((r) => setTimeout(r, 300));
  }
  check('导入 PDF 并生成导图', imported?.materials?.[0]?.status === 'done' && imported.mindmap_nodes.length === 2, imported);

  // 刷新后数据和设置都还在，原 PDF 也能打开。
  const material = imported.materials[0];
  await cdp('Page.navigate', { url: `chrome-extension://${extensionId}/app/index.html#/` }, sessionId);
  await cdp('Page.reload', {}, sessionId);
  check('刷新后科目还在', await until(`document.querySelector('#shelf-grid').textContent.includes('测试科目')`));
  check('刷新后设置还在', (await run(`document.querySelector('#ai-settings-btn').textContent`)) === 'AI 设置');
  await run(`location.hash = '#/read/${material.id}/1'`);
  check('导入的 PDF 显示原页', await until(`!document.querySelector('#pdf-canvas').hidden && document.querySelector('#read-title').textContent.includes('my-course')`));

  // ---- 考点跟着素材移动、整理笔记 ----
  const other = await apiCall('/subjects', 'POST', { name: '另一科' });
  const exam = await apiCall('/materials', 'POST', { subject_id: mine.id, kind: 'exam', source: 'text', file_name: 'exam', page_from: 1, page_to: 1, page_count: 1 });
  await run(`import('./backend/db.mjs').then(({ db }) => db.from('exam_items').insert({ subject_id: '${mine.id}', exam_material_id: '${exam.id}', topic: 't', level: 'must', evidence: 'e', page_no: 1, matched_node_id: null }).select('id')).then(() => 0)`);
  await apiCall(`/materials/${exam.id}`, 'PATCH', { subject_id: other.id });
  check('移动考试素材时考点一起移动', (await apiCall(`/subjects/${other.id}`)).exam_items?.length === 1);
  const note = await apiCall(`/subjects/${mine.id}/compose-notes`, 'POST', { fragments: [{ type: 'note', text: '基的定义', page_no: 1, material_name: 'x' }] });
  check('能整理笔记', Boolean(note.markdown), note);

  // ---- Anthropic 协议、错误处理 ----
  await run(`import('./backend/settings.mjs').then((m) => m.saveSettings({ preset: 'custom', protocol: 'anthropic', baseUrl: '${base}', apiKey: 'claude-key', model: 'mock-c' }))`);
  const ask = () => apiCall(`/materials/${material.id}/ask`, 'POST', { subject_id: mine.id, page_no: 1, page_text: '', question: '测试' });
  const viaClaude = await ask();
  const claudeCall = calls.at(-1);
  check('Anthropic 协议可用', viaClaude.answer?.includes('先看') && claudeCall.url === '/v1/messages' && claudeCall.headers['x-api-key'] === 'claude-key' && claudeCall.body.max_tokens > 0, viaClaude);
  for (const [code, name] of [[402, 'llm_no_balance'], [404, 'llm_not_found'], [429, 'rate_limited'], [500, 'llm_unavailable']]) {
    forced = code;
    const out = await ask();
    check(`接口返回 ${code} → ${name}`, out.error?.includes(name), out);
  }
  forced = null;

  check('删除科目', (await apiCall(`/subjects/${mine.id}`, 'DELETE')).error === undefined && !(await apiCall('/subjects')).subjects.some((s) => s.id === mine.id));

  const { targetInfos } = await cdp('Target.getTargets');
  check('后台脚本正常', targetInfos.some((t) => t.type === 'service_worker' && t.url.includes(extensionId)), targetInfos.map((t) => t.type));
  // 点工具栏图标：已经开着时切过去，不重复开。
  const worker = targetInfos.find((t) => t.type === 'service_worker' && t.url.includes(extensionId));
  const { sessionId: workerSession } = await cdp('Target.attachToTarget', { targetId: worker.targetId, flatten: true });
  const clickIcon = () => cdp('Runtime.evaluate', { expression: 'chrome.action.onClicked.dispatch({})' }, workerSession);
  const appTabs = async () => (await cdp('Target.getTargets')).targetInfos.filter((t) => t.type === 'page' && t.url.includes(extensionId)).length;
  await clickIcon();
  await new Promise((r) => setTimeout(r, 1500));
  check('点图标不重复开标签页', (await appTabs()) === 1, await appTabs());
  // 故意制造的接口错误不算页面问题。
  const real = problems.filter((p) => !p.includes(base));
  check('控制台没有报错（含内容安全策略）', real.length === 0, real);
  await cdp('Target.closeTarget', { targetId });
  await clickIcon();
  await new Promise((r) => setTimeout(r, 1500));
  check('点图标能打开 Eliac', (await appTabs()) === 1, await appTabs());
} catch (error) {
  failed += 1;
  console.error(error, problems);
} finally {
  clearTimeout(timer);
  const exited = new Promise((r) => chrome.once('exit', r));
  await Promise.race([cdp('Browser.close').catch(() => {}), new Promise((r) => setTimeout(r, 3000))]);
  await Promise.race([exited, new Promise((r) => setTimeout(r, 5000))]);
  chrome.kill();
  api.close();
  try {
    rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  } catch {
    console.warn(`临时目录没能删掉：${profile}`);
  }
}
console.log(failed ? `\n${failed} 项没通过` : '\n全部通过');
process.exit(failed ? 1 : 0);
