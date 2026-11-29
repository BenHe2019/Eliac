import { extractPages, stripBoilerplate } from './import.js';
import { extractPptxPages } from './pptx.js';
import { findFilesByName, keepFiles, loadFile, saveFile } from './filestore.js';
import { apiJson } from './backend/local.mjs';
import { bindAiSettings, openAiSettings, refreshAiStatus } from './ai-settings.js';
import { addFragment, deleteFragment, listFragments } from './fragments.js';
import {
  KB_KINDS,
  addKb,
  kbHas,
  kbMarkdown,
  listKb,
  migrateStarredAnswers,
  qaSourceKey,
  removeKb,
  removeKbBySource,
  termSourceKey,
  updateKb,
} from './knowledge.js';

const KIND_LABEL = { learn: '学习素材', exam: '考试素材', paper: '文献' };
const STATUS_LABEL = {
  extracting: '待整理',
  outlining: '整理中',
  merging: '合并中',
  carding: '生成卡片中',
  done: '已完成',
  failed: '处理失败',
};

const state = {
  pdfjs: null,
  subjects: [],
  subjectId: null,
  detail: null,
  nodes: [],
  pending: null,
  pageView: { kind: 'none' },
  view: 'page',
  activeNodeId: null,
  expanded: new Set(),
  collapsed: new Set(),
  recentNodeIds: new Set(),
  materialDocs: new Map(),
  materialText: new Map(),
  mindmap: null,
  examTab: 'outline',
  onlyExam: false,
  paper: null,
  paperRequestId: 0,
  read: null,
  readSeq: 0,
  routeSeq: 0,
  detailSeq: 0,
  importSubjectDefault: null,
  askBusy: false,
};

const $ = (sel) => document.querySelector(sel);

// 先把 $...$ / $$...$$ 公式摘出来再交给 marked，避免 \\、_、* 被当成 Markdown 语法吃掉，再用 KaTeX 渲染。
function renderMarkdown(el, text) {
  const math = [];
  const guarded = String(text ?? '').replace(/\$\$[\s\S]+?\$\$|\$(?!\s)[^\n$]+?\$/g, (m) => `@@MATH${math.push(m) - 1}@@`);
  // 先在惰性的 <template> 里解析并清洗，再放进页面。
  const tpl = document.createElement('template');
  tpl.innerHTML = marked.parse(guarded).replace(/@@MATH(\d+)@@/g, (_, i) => escapeHtml(math[Number(i)]));
  sanitizeRendered(tpl.content);
  el.replaceChildren(tpl.content);
  try {
    renderMathInElement(el, {
      delimiters: [
        { left: '$$', right: '$$', display: true },
        { left: '$', right: '$', display: false },
      ],
      throwOnError: false,
    });
  } catch {
    // 公式库没加载时保留原文
  }
}

async function renderPage() {
  if (state.pageView.kind === 'material') await renderMaterialPage();
}

async function renderPdfPage() {
  const { pdfDoc: doc, pageNo } = state.pageView;
  const page = await doc.getPage(pageNo);
  const canvas = $('#pdf-canvas');
  const ratio = Math.min(window.devicePixelRatio || 1, 2);
  const base = page.getViewport({ scale: 1.6 });
  const viewport = page.getViewport({ scale: 1.6 * ratio });
  canvas.width = viewport.width;
  canvas.height = viewport.height;
  canvas.style.width = `${base.width}px`;
  canvas.style.height = 'auto';
  await page.render({ canvasContext: canvas.getContext('2d'), viewport }).promise;
  // 任务包 18：记下这一页的 pdf.js 对象和基准视口，证据高亮按它换算坐标。
  state.pageView.lastRender = { page, base, pageNo };
}

// 跳页：优先用 IndexedDB 里的原 PDF 渲染；换设备 / PPTX 时退回文字视图（SPEC 5.1）。
function pageTextKey(materialId, pageNo) {
  return `${materialId}:${pageNo}`;
}

async function ensurePageText(materialId, pageNo) {
  const key = pageTextKey(materialId, pageNo);
  if (state.materialText.has(key)) return state.materialText.get(key);
  try {
    const data = await apiJson(`/materials/${materialId}/pages/${pageNo}`);
    state.materialText.set(key, data.text);
  } catch {
    state.materialText.set(key, null);
  }
  return state.materialText.get(key);
}

async function renderMaterialPage() {
  const view = state.pageView;
  if (!view.material) return;
  $('#page-label').textContent = `第 ${view.pageNo} / ${view.total} 页`;
  const textEl = $('#page-text');
  if (view.pdfDoc) {
    try {
      await renderPdfPage();
      textEl.hidden = true;
      $('#pdf-canvas').hidden = false;
      return;
    } catch (err) {
      // 原文件损坏或渲染失败：退回文字视图，并在下面给出重新载入入口。
      view.pdfDoc = null;
    }
  }
  $('#pdf-canvas').hidden = true;
  textEl.hidden = false;
  const key = pageTextKey(view.material.id, view.pageNo);
  if (!state.materialText.has(key)) textEl.textContent = '正在读取这一页…';
  const text = await ensurePageText(view.material.id, view.pageNo);
  if (state.pageView !== view || view.pageNo !== Number(key.split(':').pop())) return;
  textEl.textContent = text ?? '（这一页没有文字记录）';
  if (view.material.source === 'pdf') {
    const hint = document.createElement('div');
    hint.className = 'page-original';
    const label = document.createElement('span');
    const loadingDemo = demoOriginalLoads.has(view.material.id);
    label.textContent = loadingDemo ? '正在载入原 PDF，先显示文字…' : '没有找到能打开的原 PDF，先显示文字。';
    const pick = document.createElement('button');
    pick.type = 'button';
    pick.className = 'ghost small';
    pick.textContent = '选择原 PDF（可多选）';
    pick.title = '可以一次选中这个科目的所有 PDF，会自动对应到各份素材；文件只存在这个浏览器里，不上传';
    pick.addEventListener('click', () => attachOriginal(view.material, view.pageNo));
    hint.append(label);
    if (!loadingDemo) hint.append(pick);
    textEl.append(hint);
  } else if (view.material.source === 'pptx') {
    const hint = document.createElement('div');
    hint.className = 'fig-hint';
    hint.textContent = 'PPTX 素材只保存文字视图。';
    textEl.append(hint);
  }
}

// 「2. Light.pdf · 第 61–109 页」→「2. Light.pdf」：超长课件拆成几份素材，用的是同一个原文件。
function originalFileName(fileName) {
  return String(fileName ?? '').replace(/\s*·\s*第\s*\d+\s*[–-]\s*\d+\s*页\s*$/, '').trim();
}

async function openPdf(file) {
  const pdfjs = await loadPdfJs();
  return pdfjs.getDocument({ ...PDF_OPTIONS, data: await file.arrayBuffer() }).promise;
}

// 同名文件可能是另一份课件：抽最多 3 页，入库文字的每一行大多能在 PDF 同一页里找到才算同一份。
async function pdfMatchesMaterial(doc, material) {
  const { page_from: from, page_to: to } = material;
  if (doc.numPages < to) return false;
  const squash = (text) => String(text ?? '').normalize('NFKC').replace(/[\s\u0000-\u001f]+/g, '');
  const candidates = [...new Set([from, Math.floor((from + to) / 2), to, from + 1, to - 1, from + 2, to - 2])];
  let checked = 0;
  for (const pageNo of candidates) {
    if (pageNo < from || pageNo > to) continue;
    const saved = await ensurePageText(material.id, pageNo);
    const lines = String(saved ?? '').split('\n').map(squash).filter((line) => line.length >= 4);
    if (lines.join('').length < 20) continue;
    const content = await (await doc.getPage(pageNo)).getTextContent();
    const pageText = squash(content.items.map((item) => item.str ?? '').join(''));
    const found = lines.filter((line) => pageText.includes(line)).length;
    if (found / lines.length < 0.8) return false;
    checked += 1;
    if (checked === 3) break;
  }
  return checked >= Math.min(2, to - from + 1);
}

// 论文直接给网址；课件和考题在扩展自带的 demo/ 里。
const demoPdfUrl = (file) => (file.startsWith('https://') ? file : new URL(`./demo/${file}`, import.meta.url).href);

// 示例 PDF 从扩展自带文件或 arXiv 读取，不长期存进浏览器；先显示文字，载入后再换成原样。失败时退回本机查找。
const demoOriginalLoads = new Set();
async function loadDemoOriginal(material) {
  if (demoOriginalLoads.has(material.id)) return;
  demoOriginalLoads.add(material.id);
  let doc = null;
  try {
    const pdfjs = await loadPdfJs();
    doc = await pdfjs.getDocument({ ...PDF_OPTIONS, url: demoPdfUrl(DEMO_SOURCES[material.id].file) }).promise;
    if (doc.numPages < material.page_to) throw new Error('页数不够');
  } catch (err) {
    console.warn('示例 PDF 载入失败，退回文字视图', err);
    await doc?.destroy().catch(() => {});
    doc = null;
  } finally {
    demoOriginalLoads.delete(material.id);
  }
  const view = state.pageView;
  const current = view.kind === 'material' && view.material?.id === material.id && !view.pdfDoc;
  if (doc) {
    state.materialDocs.set(material.id, doc);
    if (current) {
      view.pdfDoc = doc;
      view.total = doc.numPages;
    }
  } else {
    recoverOriginal(material);
  }
  if (!current) return;
  await renderPage();
  // PDF 载入前点过的证据高亮在文字上，换成原页后要重新标一次。
  if (doc && state.pageView === view && isPaperRead() && state.paperRead?.shown && !state.paperRead.pending) {
    state.paperRead.pending = state.paperRead.shown;
    await applyPendingEvidence();
  }
}

// 当前素材 id 下没有原文件时，在本机按文件名找回旧文件。先显示文字，找到再换成原样，不挡翻页。
const recoveringOriginals = new Set();
async function recoverOriginal(material) {
  if (recoveringOriginals.has(material.id)) return;
  recoveringOriginals.add(material.id);
  try {
    for (const file of await findFilesByName(originalFileName(material.file_name))) {
      let doc = null;
      try {
        doc = await openPdf(file);
        if (!(await pdfMatchesMaterial(doc, material))) {
          await doc.destroy();
          continue;
        }
      } catch (err) {
        console.warn('旧的原文件打不开，跳过', err);
        await doc?.destroy().catch(() => {});
        continue;
      }
      // 核对期间用户可能已经手动选了文件，不覆盖。
      if (state.materialDocs.has(material.id)) {
        await doc.destroy();
        return;
      }
      state.materialDocs.set(material.id, doc);
      await saveFile(material.id, file).catch((err) => console.warn('原文件没能存到新素材下', err));
      keepFiles();
      const view = state.pageView;
      if (view.kind === 'material' && view.material?.id === material.id && !view.pdfDoc) {
        view.pdfDoc = doc;
        view.total = doc.numPages;
        await renderPage();
      }
      return;
    }
  } catch (err) {
    console.warn('查找旧的原文件失败', err);
  } finally {
    recoveringOriginals.delete(material.id);
  }
}

// 手动补原文件：可以一次多选，按文件名 + 内容自动对应到本科目的各份素材。
// 只选一个文件时，当前素材以用户的选择为准（文件可能改过名），只检查页数。
async function attachOriginal(material, pageNo) {
  const input = $('#pdf-reattach');
  input.value = '';
  input.onchange = async () => {
    const files = [...(input.files ?? [])];
    if (!files.length) return;
    showToast('正在核对并载入原文件…');
    let materials = [material];
    try {
      const detail = await apiJson(`/subjects/${material.subject_id}`);
      materials = [material, ...(detail.materials ?? []).filter((m) => m.source === 'pdf' && m.id !== material.id)];
    } catch {
      // 读不到科目时至少处理当前这份。
    }
    const attached = new Set();
    const problems = [];
    for (const file of files) {
      const chosen = (m) => files.length === 1 && m.id === material.id;
      const targets = materials.filter((m) => !attached.has(m.id) && (chosen(m) || originalFileName(m.file_name) === file.name));
      if (!targets.length) {
        problems.push(`《${file.name}》没有对应的素材`);
        continue;
      }
      let doc = null;
      let keepDoc = false;
      try {
        doc = await openPdf(file);
        for (const target of targets) {
          if (doc.numPages < target.page_to) {
            problems.push(`《${file.name}》只有 ${doc.numPages} 页，素材要到第 ${target.page_to} 页`);
            continue;
          }
          if (!chosen(target) && !(await pdfMatchesMaterial(doc, target))) {
            problems.push(`《${file.name}》和素材「${target.file_name}」内容对不上`);
            continue;
          }
          await saveFile(target.id, file);
          attached.add(target.id);
          // 其余素材的旧文档作废，下次打开时从本机重新读。
          state.materialDocs.delete(target.id);
          if (target.id === material.id) {
            state.materialDocs.set(target.id, doc);
            keepDoc = true;
          }
        }
      } catch (err) {
        problems.push(`《${file.name}》载入失败：${err.message}`);
      }
      if (!keepDoc) await doc?.destroy().catch(() => {});
    }
    const kept = attached.size ? await keepFiles() : false;
    const view = state.pageView;
    if (view.kind === 'material' && attached.has(view.material?.id)) {
      await showMaterialPage(view.material, view.pageNo ?? pageNo);
    }
    const done = attached.size
      ? `已载入 ${attached.size} 份素材的原文件，在这个浏览器里打开会显示原样。${kept ? '' : '浏览器没有批准长期保存，请保留好原 PDF。'}`
      : '没有载入原文件。';
    showToast(problems.length ? `${done}${problems[0]}${problems.length > 1 ? `，另有 ${problems.length - 1} 个问题` : ''}。` : done);
  };
  input.click();
}

async function showMaterialPage(material, pageNo) {
  let pdfDoc = state.materialDocs.get(material.id) ?? null;
  const onServer = Boolean(DEMO_SOURCES[material.id]);
  if (!pdfDoc && material.source === 'pdf' && !onServer) {
    try {
      const file = await loadFile(material.id);
      if (file) {
        const pdfjs = await loadPdfJs();
        pdfDoc = await pdfjs.getDocument({ ...PDF_OPTIONS, data: await file.arrayBuffer() }).promise;
        state.materialDocs.set(material.id, pdfDoc);
      }
    } catch (err) {
      console.warn('原文件读取失败，退回文字视图', err);
      pdfDoc = null;
    }
  }
  const total = pdfDoc ? pdfDoc.numPages : material.page_to;
  state.pageView = {
    kind: 'material',
    material,
    pageNo: Math.min(Math.max(1, pageNo), total),
    total,
    pdfDoc,
  };
  setView('page');
  if (!pdfDoc && material.source === 'pdf') {
    if (onServer) loadDemoOriginal(material);
    else recoverOriginal(material);
  }
  await renderPage();
}

// 中文等字体需要字符映射表和标准字体，都随扩展打包；扩展不允许 eval。
const PDF_OPTIONS = {
  cMapUrl: new URL('./vendor/pdfjs/cmaps/', import.meta.url).href,
  cMapPacked: true,
  standardFontDataUrl: new URL('./vendor/pdfjs/standard_fonts/', import.meta.url).href,
  isEvalSupported: false,
};

async function loadPdfJs() {
  if (state.pdfjs) return state.pdfjs;
  const pdfjs = await import('./vendor/pdfjs/pdf.min.mjs');
  pdfjs.GlobalWorkerOptions.workerSrc = new URL('./vendor/pdfjs/pdf.worker.min.mjs', import.meta.url).href;
  state.pdfjs = pdfjs;
  return pdfjs;
}

// 公开示例的课件和考题 PDF 随扩展打包；论文较大（8.3 MB），由浏览器直接从 arXiv 读取（arXiv 允许跨站读取）。来源与许可同时写在 demo/NOTICE.txt。
const HEFFERON = {
  author: 'Jim Hefferon《Linear Algebra》',
  url: 'https://hefferon.net/linearalgebra/teaching.html',
  license: 'CC BY-SA 3.0 US',
  licenseUrl: 'https://creativecommons.org/licenses/by-sa/3.0/us/',
  changes: '除《3.3 Computing Linear Maps》外，PDF 内容未改动，只改了文件名；抽取的文字、导图、考点、关键词和问答由 Eliac 整理，并按相同许可提供',
};
const HEFFERON_PHOTO_REMOVED =
  '《3.3 Computing Linear Maps》改了文件名，并删除了第 30 页一张来源不明的照片，文字和公式未改动；抽取的文字、导图、考点、关键词和问答由 Eliac 整理，并按相同许可提供';
const DEMO_SOURCES = {
  'de410000-0000-4000-8000-000000000001': { file: 'solving-linear-systems.pdf', ...HEFFERON },
  'de410000-0000-4000-8000-000000000002': { file: 'linear-geometry.pdf', ...HEFFERON },
  'de410000-0000-4000-8000-000000000003': { file: 'reduced-echelon-form.pdf', ...HEFFERON },
  'de410000-0000-4000-8000-000000000004': { file: 'vector-spaces.pdf', ...HEFFERON },
  'de410000-0000-4000-8000-000000000005': { file: 'linear-independence.pdf', ...HEFFERON },
  'de410000-0000-4000-8000-000000000006': { file: 'basis-and-dimension.pdf', ...HEFFERON },
  'de410000-0000-4000-8000-000000000007': { file: 'isomorphisms.pdf', ...HEFFERON },
  'de410000-0000-4000-8000-000000000008': { file: 'homomorphisms.pdf', ...HEFFERON },
  'de410000-0000-4000-8000-000000000009': { file: 'computing-linear-maps.pdf', ...HEFFERON, changes: HEFFERON_PHOTO_REMOVED },
  'de410000-0000-4000-8000-000000000010': { file: 'matrix-operations.pdf', ...HEFFERON },
  'de410000-0000-4000-8000-000000000011': { file: 'change-of-basis.pdf', ...HEFFERON },
  'de410000-0000-4000-8000-000000000012': { file: 'projection.pdf', ...HEFFERON },
  'de410000-0000-4000-8000-000000000013': { file: 'determinants.pdf', ...HEFFERON },
  'de410000-0000-4000-8000-000000000014': { file: 'geometry-of-determinants.pdf', ...HEFFERON },
  'de410000-0000-4000-8000-000000000015': { file: 'laplace-expansion.pdf', ...HEFFERON },
  'de410000-0000-4000-8000-000000000016': { file: 'complex-vector-spaces.pdf', ...HEFFERON },
  'de410000-0000-4000-8000-000000000017': { file: 'similarity.pdf', ...HEFFERON },
  'de410000-0000-4000-8000-000000000101': { file: 'final-exam-2021.pdf', ...HEFFERON },
  'de410000-0000-4000-8000-000000000102': {
    file: 'https://arxiv.org/pdf/2611.26111v1',
    author: 'S. Martin 等《Physics-Informed Deep Learning for Shear Wave Speed Estimation in MR Elastography》',
    url: 'https://arxiv.org/abs/2611.26111v1',
    license: 'CC BY 4.0',
    licenseUrl: 'https://creativecommons.org/licenses/by/4.0/',
    changes: 'PDF 直接从 arXiv 读取，没有改动；抽取的文字、速读卡片、中文导读和术语由 Eliac 整理',
  },
};

function renderCredit(el, materialIds) {
  el.textContent = '';
  const sources = [...new Map(materialIds.map((id) => DEMO_SOURCES[id]).filter(Boolean).map((s) => [`${s.url} ${s.changes}`, s])).values()];
  el.hidden = !sources.length;
  if (!sources.length) return;
  const link = (text, href) => {
    const a = document.createElement('a');
    a.href = href;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    a.textContent = text;
    return a;
  };
  for (const s of sources) {
    const line = document.createElement('div');
    line.append('来源：', link(s.author, s.url), ' · 许可：', link(s.license, s.licenseUrl), ` · ${s.changes}。`);
    el.append(line);
  }
  const note = document.createElement('div');
  note.append('原作者没有参与 Eliac，也不代表认可本项目。', link('完整说明', './demo/NOTICE.txt'));
  el.append(note);
}

// ---- 科目与素材列表（任务包 4） ----

async function loadSubjects() {
  try {
    const { subjects } = await apiJson('/subjects');
    state.subjects = subjects;
    state.subjectsError = null;
    return true;
  } catch (err) {
    state.subjects = [];
    state.subjectsError = err;
    return false;
  }
}

function ownSubjects() {
  return state.subjects.filter((s) => !s.is_demo);
}

function fillSubjectPickers() {
  const dialog = $('#subject-select-input');
  if (!dialog) return;
  const preferred =
    state.importSubjectDefault && state.subjects.some((s) => s.id === state.importSubjectDefault && !s.is_demo)
      ? state.importSubjectDefault
      : '';
  dialog.textContent = '';

  const placeholder = document.createElement('option');
  placeholder.value = '';
  placeholder.textContent = ownSubjects().length ? '请选择科目' : '还没有科目，请新建';
  placeholder.disabled = true;
  dialog.append(placeholder);

  for (const s of ownSubjects()) {
    const opt = document.createElement('option');
    opt.value = s.id;
    opt.textContent = s.name;
    dialog.append(opt);
  }
  const newOption = document.createElement('option');
  newOption.value = '__new__';
  newOption.textContent = '+ 新建科目';
  dialog.append(newOption);

  if (preferred) dialog.value = preferred;
  else if (!ownSubjects().length) dialog.value = '__new__';
  else dialog.value = '';
  toggleNewSubjectInput();
}

function defaultSubjectName(fileName) {
  return String(fileName ?? '')
    .replace(/\.[^.]+$/, '')
    .trim()
    .slice(0, 100);
}

function toggleNewSubjectInput() {
  const isNew = $('#subject-select-input').value === '__new__';
  const nameInput = $('#subject-new-name');
  nameInput.hidden = !isNew;
  if (isNew && !nameInput.value.trim() && state.pending?.[0]?.file?.name) {
    nameInput.value = defaultSubjectName(state.pending[0].file.name);
  }
}

function materialCount(detail) {
  return detail?.materials?.length ?? 0;
}

function lastReadOf(subjectId) {
  try {
    const value = JSON.parse(localStorage.getItem(`eliac.lastRead.${subjectId}`) ?? 'null');
    return value && value.materialId && value.pageNo ? value : null;
  } catch {
    return null;
  }
}

function saveLastRead(subjectId, material, pageNo) {
  if (!subjectId || !material) return;
  localStorage.setItem(
    `eliac.lastRead.${subjectId}`,
    JSON.stringify({ materialId: material.id, fileName: material.file_name, pageNo: Number(pageNo) }),
  );
}

function renderShelfCard(subject, count) {
  const card = document.createElement('div');
  card.className = 'shelf-card';
  card.dataset.id = subject.id;
  const main = document.createElement('a');
  main.className = 'card-main';
  main.href = `#/subject/${subject.id}`;
  const name = document.createElement('div');
  name.className = 'card-name';
  name.textContent = subject.name;
  const countLine = document.createElement('div');
  countLine.className = 'card-count';
  countLine.textContent = count === null ? '正在统计素材…' : `${count} 个素材`;
  const last = document.createElement('div');
  last.className = 'card-last';
  const record = lastReadOf(subject.id);
  if (record) {
    last.append('上次读到：');
    const strong = document.createElement('strong');
    strong.textContent = `${record.fileName} 第 ${record.pageNo} 页`;
    last.append(strong);
  } else {
    last.textContent = '还没开始读';
  }
  const cta = document.createElement('div');
  cta.className = 'card-cta';
  cta.textContent = '进入科目 →';
  main.append(name, countLine, last, cta);
  // 笔记跟着资料放在卡片里，不单独做页面；素材数量读到后再填。
  const notes = document.createElement('div');
  notes.className = 'card-notes';
  notes.hidden = true;
  card.append(main, notes);
  const actions = document.createElement('div');
  actions.className = 'card-actions';
  if (!subject.is_demo) {
    const rename = document.createElement('button');
    rename.type = 'button';
    rename.className = 'ghost small card-action';
    rename.textContent = '改名';
    rename.addEventListener('click', () => startShelfRename(subject, card));
    actions.append(rename);
  }
  const remove = document.createElement('button');
  remove.type = 'button';
  remove.className = 'ghost small card-action card-action-danger';
  remove.textContent = '删除';
  remove.addEventListener('click', () => openDeleteSubjectDialog(subject));
  actions.append(remove);
  card.append(actions);
  return card;
}

// 书架卡片下半部分：一个科目只有一份综合笔记，而且只在用户自己标过重点、收集过碎片时才出现。
// 只是打开过文件不算笔记。
async function fillCardNotes(card, detail) {
  const box = card.querySelector('.card-notes');
  if (!box) return;
  const summary = await subjectNotesSummary(detail);
  box.textContent = '';
  box.hidden = !summary;
  if (!summary) return;
  const title = document.createElement('div');
  title.className = 'card-notes-title';
  title.textContent = '笔记';
  box.append(title, notesButton(detail, summary));
}

function notesButton(detail, summary) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'notes-link';
  const name = document.createElement('span');
  name.className = 'notes-link-name';
  name.textContent = `📝 ${detail.subject.name} · 笔记`;
  const meta = document.createElement('span');
  meta.className = 'notes-link-meta';
  meta.textContent = summary.text;
  button.append(name, meta);
  button.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    openNotes(detail);
  });
  return button;
}

function startShelfRename(subject, card) {
  const nameEl = card.querySelector('.card-name');
  if (!nameEl || card.querySelector('.subject-name-input')) return;
  const input = document.createElement('input');
  input.className = 'subject-name-input';
  input.value = subject.name;
  input.maxLength = 100;
  nameEl.replaceWith(input);
  input.focus();
  input.select();
  // 改名输入框在卡片链接里，点它不能跳进科目页。
  input.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
  });
  let done = false;
  const finish = async (save) => {
    if (done) return;
    done = true;
    const value = input.value.trim();
    input.replaceWith(nameEl);
    if (!save || !value || value === subject.name) return;
    try {
      await renameSubject(subject.id, value);
      nameEl.textContent = value;
      showToast('科目名已更新。');
    } catch (err) {
      showToast(`改名失败：${aiErrorText(err)}`);
    }
  };
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      finish(true);
    } else if (event.key === 'Escape') {
      finish(false);
    }
  });
  input.addEventListener('blur', () => finish(true));
}

async function renameSubject(id, name) {
  await apiJson(`/subjects/${id}`, { method: 'PATCH', body: JSON.stringify({ name }) });
  const listed = state.subjects.find((s) => s.id === id);
  if (listed) listed.name = name;
  if (state.detail?.subject?.id === id) state.detail.subject.name = name;
}

async function renderShelf() {
  const grid = $('#shelf-grid');
  grid.textContent = '';
  grid.append(hintLine('正在打开书架…'));
  const reachable = await loadSubjects();
  grid.textContent = '';
  if (!state.subjects.some((s) => s.is_demo)) {
    try {
      await apiJson('/seed/subject-demo', { method: 'POST' });
      await loadSubjects();
    } catch {
      // 后端不可达时仍然显示自己的科目。
    }
  }
  if (!state.subjects.length) {
    if (reachable) grid.append(hintLine('书架是空的，点右上角「新建科目」开始。'));
    else showLoadError(grid, state.subjectsError ?? new Error('database_error'), '书架', () => renderShelf());
    return;
  }
  const own = state.subjects.filter((s) => !s.is_demo);
  const hidden = hiddenDemoIds();
  const demo = state.subjects.filter((s) => s.is_demo && !hidden.has(s.id));
  const ordered = [...own, ...demo];
  if (!ordered.length) {
    grid.append(hintLine('书架是空的，点右上角「新建科目」开始。'));
    return;
  }
  const cards = new Map();
  for (const subject of ordered) {
    const card = renderShelfCard(subject, null);
    cards.set(subject.id, card);
    grid.append(card);
  }
  await Promise.all(
    ordered.map(async (subject) => {
      const card = cards.get(subject.id);
      try {
        const detail = await apiJson(`/subjects/${subject.id}`);
        card.querySelector('.card-count').textContent = `${materialCount(detail)} 个素材`;
        fillCardNotes(card, detail);
      } catch {
        card.querySelector('.card-count').textContent = '素材数量暂时读不到';
      }
    }),
  );
}

function renderMaterialRow(material, isDemo, subjects) {
  const row = document.createElement('div');
  row.className = 'material-row';
  row.dataset.id = material.id;
  const name = document.createElement('div');
  name.className = 'material-name';
  name.textContent = material.file_name;
  const meta = document.createElement('div');
  meta.className = 'material-meta';
  meta.textContent = `${material.page_count} 页${material.status && material.status !== 'done' ? ` · ${STATUS_LABEL[material.status] ?? material.status}` : ''}`;
  row.append(name, meta);
  row.addEventListener('click', () => {
    location.hash = `#/read/${material.id}/${material.page_from ?? 1}`;
  });
  const pipelineLabel = { learn: '整理导图', exam: '提取考试范围' }[material.kind];
  if (!isDemo && pipelineLabel && material.status !== 'done' && !busyMaterials.has(material.id)) {
    const retry = document.createElement('button');
    retry.type = 'button';
    retry.className = 'small material-retry';
    retry.textContent = pipelineLabel;
    retry.title = '导入时 AI 没整理完，点这里补上';
    retry.addEventListener('click', (event) => {
      event.stopPropagation();
      retryMaterialPipeline(material, retry);
    });
    row.append(retry);
  }

  if (!isDemo && subjects.length) {
    const move = document.createElement('select');
    move.className = 'material-move';
    move.setAttribute('aria-label', `把 ${material.file_name} 移到其他科目`);
    const placeholder = document.createElement('option');
    placeholder.value = '';
    placeholder.textContent = '移到其他科目';
    move.append(placeholder);
    for (const target of subjects) {
      if (target.id === material.subject_id) continue;
      const opt = document.createElement('option');
      opt.value = target.id;
      opt.textContent = target.name;
      move.append(opt);
    }
    if (move.options.length > 1) {
      move.addEventListener('click', (event) => event.stopPropagation());
      move.addEventListener('change', (event) => {
        event.stopPropagation();
        if (move.value) moveMaterial(material, move.value);
      });
      row.append(move);
    }
  }
  return row;
}

function renderMaterialGroups(detail) {
  const box = $('#material-groups');
  box.textContent = '';
  $('#subject-material-count').textContent = `${materialCount(detail)} 个`;
  const materials = detail?.materials ?? [];
  if (!materials.length) {
    box.append(hintLine('这个科目还没有素材。点右上角「导入素材」。'));
    return;
  }
  const isDemo = Boolean(detail?.subject?.is_demo);
  const targets = ownSubjects();
  for (const [kind, label] of Object.entries(KIND_LABEL)) {
    const group = materials.filter((m) => m.kind === kind);
    if (!group.length) continue;
    const section = document.createElement('div');
    section.className = 'material-group';
    const title = document.createElement('div');
    title.className = 'material-group-title';
    title.textContent = `${label}（${group.length}）`;
    section.append(title);
    for (const m of group) section.append(renderMaterialRow(m, isDemo, targets));
    box.append(section);
  }
}

async function moveMaterial(material, targetSubjectId) {
  try {
    await apiJson(`/materials/${material.id}`, {
      method: 'PATCH',
      body: JSON.stringify({ subject_id: targetSubjectId }),
    });
    showToast(`已把《${material.file_name}》移到另一个科目。`);
    const detail = await loadSubjectDetail(state.subjectId, { silent: true });
    if (detail && parseRoute().name === 'subject') renderSubjectPage(detail);
  } catch (err) {
    showToast(`移动失败：${aiErrorText(err)}`);
    if (state.detail) renderSubjectPage(state.detail);
  }
}

async function loadSubjectDetail(subjectId, { silent = false } = {}) {
  try {
    return await apiJson(`/subjects/${subjectId}`);
  } catch (err) {
    if (!silent) showToast(`科目加载失败：${err.message}`);
    return null;
  }
}

async function loadSubjectMaterials(subjectId) {
  if (!subjectId) {
    state.detail = null;
    state.nodes = [];
    return null;
  }
  const detail = await loadSubjectDetail(subjectId);
  if (!detail) return null;
  applyDetail(detail);
  if (parseRoute().name === 'subject' && parseRoute().id === subjectId) {
    state.subjectId = subjectId;
    renderSubjectPage(detail);
  }
  return detail;
}

// ---- 任务包 12：hash 路由 / 书架 / 科目页 / 阅读页 ----

let toastTimer = 0;
function showToast(text) {
  const box = $('#toast');
  if (!box) return;
  box.textContent = String(text ?? '');
  box.hidden = !box.textContent;
  clearTimeout(toastTimer);
  if (box.textContent) toastTimer = setTimeout(() => (box.hidden = true), 5200);
}

function parseRoute() {
  const raw = (location.hash || '#/').replace(/^#/, '');
  const read = raw.match(/^\/read\/([0-9a-f-]{36})\/(\d+)$/i);
  if (read) return { name: 'read', materialId: read[1], page: Number(read[2]) };
  const subject = raw.match(/^\/subject\/([0-9a-f-]{36})$/i);
  if (subject) return { name: 'subject', id: subject[1] };
  if (raw === '/kb') return { name: 'kb' };
  return { name: 'shelf' };
}

function showView(name) {
  $('#kb-link')?.classList.toggle('on', name === 'kb');
  for (const view of ['shelf', 'subject', 'read', 'kb']) {
    $(`#view-${view}`).hidden = view !== name;
  }
  document.body.dataset.view = name;
  if (name !== 'read') {
    closeAskSheet();
    resetShot();
    state.paperRead = null; // 下次打开文献重新取总结（卡片可能刚整理完）
  }
  hideExamPopover();
}

function renderSubjectPage(detail) {
  const subject = detail?.subject;
  if (!subject) return;
  applyDetail(detail);
  state.subjectId = subject.id;
  localStorage.setItem('eliac.subjectId', subject.id);

  $('#subject-title').textContent = subject.name;
  $('#subject-rename').hidden = Boolean(subject.is_demo);
  $('#subject-delete').hidden = false;
  $('#import-open').hidden = Boolean(subject.is_demo);
  $('#subject-readonly-note').hidden = !subject.is_demo;
  renderCredit($('#subject-credit'), subject.is_demo ? (state.detail?.materials ?? []).map((m) => m.id) : []);
  renderMaterialGroups(state.detail);
  refreshSubjectNotesButton(state.detail);

  // 章默认收起来，像抽屉一样点开；否则一进科目页就被几十行节/知识点刷屏。
  state.expanded = new Set();
  state.collapsed = new Set(
    state.nodes.filter((n) => Number(n.level) === 1 || !n.parent_id).map((n) => n.id),
  );
  state.onlyExam = false;
  $('#only-exam').checked = false;
  state.examTab = 'outline';
  setExamTab('outline');
}

// 科目页右上角的「📝 笔记」：有用户标过的重点或收集时才显示。
async function refreshSubjectNotesButton(detail) {
  const button = $('#subject-notes');
  if (!button) return;
  const summary = await subjectNotesSummary(detail);
  if (state.detail !== detail) return;
  button.hidden = !summary;
  button.title = summary ? summary.text : '';
}

async function startSubjectRename() {
  const title = $('#subject-title');
  if (!title || title.tagName === 'INPUT' || !state.detail?.subject || state.detail.subject.is_demo) return;
  const original = state.detail.subject.name;
  const input = document.createElement('input');
  input.className = 'subject-name-input';
  input.value = original;
  input.maxLength = 100;
  title.replaceWith(input);
  input.focus();
  input.select();
  let done = false;
  const finish = async (save) => {
    if (done) return;
    done = true;
    const value = input.value.trim();
    input.replaceWith(title);
    title.textContent = original;
    if (!save || !value || value === original) return;
    try {
      await renameSubject(state.detail.subject.id, value);
      title.textContent = value;
      showToast('科目名已更新。');
    } catch (err) {
      showToast(`改名失败：${aiErrorText(err)}`);
    }
  };
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      finish(true);
    } else if (event.key === 'Escape') {
      finish(false);
    }
  });
  input.addEventListener('blur', () => finish(true));
}

// 示例科目是内置的，不真删：只从这个浏览器的书架上拿掉。
function hiddenDemoIds() {
  const list = readStore('eliac.hiddenDemo', []);
  return new Set(Array.isArray(list) ? list : []);
}

function openDeleteSubjectDialog(subject = state.detail?.subject) {
  if (!subject?.id) return;
  state.pendingDelete = subject;
  $('#delete-subject-note').textContent = subject.is_demo
    ? `把「${subject.name}」从你的书架上删掉？只影响这个浏览器，你自己的科目不受影响。`
    : `删除「${subject.name}」后，它的素材、学习导图、考试范围和文献卡片都会一起删除，不能恢复。`;
  const dialog = $('#delete-subject-dialog');
  if (!dialog.open) dialog.showModal();
}

async function submitDeleteSubject(event) {
  event.preventDefault();
  const subject = state.pendingDelete ?? state.detail?.subject;
  if (!subject) return;
  if (subject.is_demo) {
    writeStore('eliac.hiddenDemo', [...hiddenDemoIds(), subject.id]);
    $('#delete-subject-dialog').close();
    state.pendingDelete = null;
    showToast(`已把「${subject.name}」从书架上删掉。`);
    if (location.hash.startsWith('#/subject/')) location.hash = '#/';
    else await renderShelf();
    return;
  }
  const button = $('#delete-subject-confirm');
  if (button.disabled) return;
  button.disabled = true;
  try {
    await apiJson(`/subjects/${subject.id}`, { method: 'DELETE' });
    $('#delete-subject-dialog').close();
    state.pendingDelete = null;
    state.subjects = state.subjects.filter((s) => s.id !== subject.id);
    if (localStorage.getItem('eliac.subjectId') === subject.id) localStorage.removeItem('eliac.subjectId');
    localStorage.removeItem(`eliac.lastRead.${subject.id}`);
    state.detail = null;
    state.nodes = [];
    state.subjectId = null;
    showToast(`已删除科目「${subject.name}」。`);
    if (location.hash.startsWith(`#/subject/${subject.id}`)) {
      location.hash = '#/';
    } else {
      await renderShelf();
    }
  } catch (err) {
    showToast(`删除失败：${aiErrorText(err)}`);
  } finally {
    button.disabled = false;
  }
}

async function openSubjectRoute(subjectId, seq) {
  showView('subject');
  $('#subject-title').textContent = '正在加载科目…';
  $('#material-groups').textContent = '';
  // 每次进科目页都刷新列表：新建科目后书架缓存是旧的，导入对话框要靠这份列表默认选中当前科目。
  await loadSubjects();
  let detail = null;
  try {
    detail = await apiJson(`/subjects/${subjectId}`);
  } catch (err) {
    if (seq !== state.routeSeq) return;
    // 科目已删除（404）才回书架；连不上后端就留在原地给出重试。
    if (/^HTTP 404/.test(String(err?.message))) {
      showToast('这个科目已经不存在了。');
      location.hash = '#/';
      return;
    }
    $('#subject-title').textContent = '科目没有加载出来';
    showLoadError($('#material-groups'), err, '这个科目', () => handleRoute());
    return;
  }
  if (seq !== state.routeSeq) return;
  if (!detail) {
    location.hash = '#/';
    return;
  }
  renderSubjectPage(detail);
}

async function openReadRoute(materialId, pageNo, seq) {
  showView('read');
  $('#read-title').textContent = '正在读取素材…';
  $('#page-text').textContent = '正在读取这一页…';
  $('#pdf-canvas').hidden = true;
  let data;
  try {
    data = await apiJson(`/materials/${materialId}`);
  } catch (err) {
    if (seq !== state.routeSeq) return;
    // 不再直接跳回书架：看到的是一句说明 + 重试按钮，而不是莫名其妙回到首页。
    showLoadError($('#page-text'), err, '这份素材', () => handleRoute());
    $('#read-title').textContent = '素材没有加载出来';
    return;
  }
  if (seq !== state.routeSeq) return;
  const material = data.material;
  const subject = data.subject ?? { id: material.subject_id, name: '科目', is_demo: false };
  state.read = { material, subject, pageNo };
  state.subjectId = material.subject_id;
  $('#read-title').textContent = material.file_name;
  renderCredit($('#read-credit'), [material.id]);
  $('#read-back').textContent = `← ${subject.name}`;
  $('#read-back').href = `#/subject/${subject.id}`;
  const detail = await loadSubjectDetail(subject.id, { silent: true });
  if (seq !== state.routeSeq) return;
  if (detail) applyDetail(detail);
  const paperReady = setupPaperReader(material, seq);
  await displayReadPage(material, pageNo, seq);
  if (seq !== state.routeSeq) return;
  await paperReady;
  if (seq !== state.routeSeq) return;
  renderPaperIndex();
  await applyPendingEvidence();
  await refreshAiStatus();
  if (seq !== state.routeSeq) return;
  renderAskHistory();
  updateAskForPage();
  renderFragments();
}

async function displayReadPage(material, pageNo, seq = state.routeSeq) {
  resetShot();
  clearEvidence();
  await showMaterialPage(material, pageNo);
  if (seq !== state.routeSeq || !state.read) return;
  const view = state.pageView;
  state.read.pageNo = view.pageNo;
  state.read.total = view.total;
  saveLastRead(material.subject_id, material, view.pageNo);
  recordVisit(material, state.read.subject, view.pageNo);
  const canonical = `#/read/${material.id}/${view.pageNo}`;
  if (location.hash !== canonical) history.replaceState(null, '', canonical);
  updateStarButton();
  updateAskForPage();
  renderAskHistory();
  renderGlossary(material, view.pageNo);
  if (isPaperRead()) {
    renderPaperIndex();
    await applyPendingEvidence();
  }
}

async function goReadPage(target) {
  if (!state.read) return;
  const total = state.pageView?.total ?? state.read.material.page_to ?? 1;
  const page = Math.min(Math.max(1, Number(target) || 1), total);
  if (page === state.read.pageNo) return;
  history.replaceState(null, '', `#/read/${state.read.material.id}/${page}`);
  await displayReadPage(state.read.material, page, state.routeSeq);
}

async function handleRoute() {
  const seq = ++state.routeSeq;
  const route = parseRoute();
  if ($('#notes-dialog')?.open) $('#notes-dialog').close();
  if ($('#compose-dialog')?.open) $('#compose-dialog').close();
  renderGuide();
  if (route.name === 'subject') {
    await openSubjectRoute(route.id, seq);
  } else if (route.name === 'read') {
    await openReadRoute(route.materialId, route.page, seq);
  } else if (route.name === 'kb') {
    showView('kb');
    renderKb();
  } else {
    showView('shelf');
    try {
      await renderShelf();
    } catch (err) {
      console.error(err);
      showToast(`书架加载失败：${err.message}`);
    }
  }
  if (seq !== state.routeSeq) return;
  renderGuide();
  runGuideAction();
}

// ---- 任务包 15：框选截图 + 碎片收集箱 ----
// 只做矩形框选：选区坐标按 #page-view 内容坐标记，PDF 页直接从 canvas 裁，文字页用 html2canvas 渲染后再裁。
// 翻页、切导图、离开阅读页、窗口宽度或缩放变化时，选区和高亮全部清掉，避免坐标漂移。

const HTML2CANVAS_URL = './vendor/html2canvas/html2canvas.min.js';
const SHOT_MIN = 12;
const SHOT_MAX_WIDTH = 1600;
let html2canvasPromise = null;

state.shot = { on: false, drag: null, pending: null, busy: false, width: window.innerWidth, scale: 1 };

function loadHtml2canvas() {
  if (window.html2canvas) return Promise.resolve(window.html2canvas);
  html2canvasPromise ??= new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = HTML2CANVAS_URL;
    script.onload = () => (window.html2canvas ? resolve(window.html2canvas) : reject(new Error('截图库没有加载成功')));
    script.onerror = () => {
      html2canvasPromise = null;
      script.remove();
      reject(new Error('截图库加载失败，刷新后再试'));
    };
    document.head.append(script);
  });
  return html2canvasPromise;
}

function viewportScale() {
  return window.visualViewport?.scale ?? 1;
}

function shotLayer() {
  return $('#page-view .shot-layer');
}

function resetShot() {
  const view = $('#page-view');
  view?.querySelectorAll('.shot-layer, .shot-mark').forEach((el) => el.remove());
  view?.classList.remove('shooting');
  state.shot.on = false;
  state.shot.drag = null;
  state.shot.pending = null;
  const btn = $('#shot-btn');
  if (btn) {
    btn.classList.remove('on');
    btn.setAttribute('aria-pressed', 'false');
  }
  if ($('#shot-dialog')?.open) $('#shot-dialog').close();
  state.shot.width = window.innerWidth;
  state.shot.scale = viewportScale();
  state.shot.viewWidth = pageViewWidth();
}

function startShot() {
  if (!state.read || state.view === 'mindmap') return;
  resetShot();
  const view = $('#page-view');
  const layer = document.createElement('div');
  layer.className = 'shot-layer';
  const rect = document.createElement('div');
  rect.className = 'shot-rect';
  rect.hidden = true;
  layer.append(rect);
  view.append(layer);
  view.classList.add('shooting');
  state.shot.on = true;
  const btn = $('#shot-btn');
  btn.classList.add('on');
  // 不改按钮文字：顶栏刚好排满时宽度差 2px 就会换行，整页内容跟着跳。
  btn.setAttribute('aria-pressed', 'true');
  showToast('在课件上拖出一个矩形，松开就截图；再点「框选截图」或按 Esc 取消。');

  const point = (event) => {
    const box = view.getBoundingClientRect();
    return {
      x: Math.min(Math.max(event.clientX - box.left, 0), box.width),
      y: Math.min(Math.max(event.clientY - box.top, 0), box.height),
    };
  };
  const draw = (a, b) => {
    rect.hidden = false;
    rect.style.left = `${Math.min(a.x, b.x)}px`;
    rect.style.top = `${Math.min(a.y, b.y)}px`;
    rect.style.width = `${Math.abs(a.x - b.x)}px`;
    rect.style.height = `${Math.abs(a.y - b.y)}px`;
  };
  layer.addEventListener('pointerdown', (event) => {
    if (state.shot.busy) return;
    event.preventDefault();
    layer.setPointerCapture?.(event.pointerId);
    state.shot.drag = point(event);
    draw(state.shot.drag, state.shot.drag);
  });
  layer.addEventListener('pointermove', (event) => {
    if (!state.shot.drag) return;
    event.preventDefault();
    draw(state.shot.drag, point(event));
  });
  const finish = (event) => {
    if (!state.shot.drag) return;
    const a = state.shot.drag;
    const b = point(event);
    state.shot.drag = null;
    const sel = { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.abs(a.x - b.x), h: Math.abs(a.y - b.y) };
    if (sel.w < SHOT_MIN || sel.h < SHOT_MIN) {
      rect.hidden = true;
      if (event.type === 'pointerup') showToast('框太小了，再拖大一点。');
      return;
    }
    captureSelection(sel);
  };
  layer.addEventListener('pointerup', finish);
  layer.addEventListener('pointercancel', () => {
    state.shot.drag = null;
    rect.hidden = true;
  });
}

function cropCanvas(source, x, y, w, h) {
  const sx = Math.max(0, Math.round(x));
  const sy = Math.max(0, Math.round(y));
  const sw = Math.max(1, Math.min(Math.round(w), source.width - sx));
  const sh = Math.max(1, Math.min(Math.round(h), source.height - sy));
  const k = sw > SHOT_MAX_WIDTH ? SHOT_MAX_WIDTH / sw : 1;
  const out = document.createElement('canvas');
  out.width = Math.round(sw * k);
  out.height = Math.round(sh * k);
  const ctx = out.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, out.width, out.height);
  ctx.drawImage(source, sx, sy, sw, sh, 0, 0, out.width, out.height);
  // 小图用 PNG 保证文字清晰，大图转 JPEG 控制体积。
  return out.width * out.height > 600000 ? out.toDataURL('image/jpeg', 0.88) : out.toDataURL('image/png');
}

async function captureSelection(sel) {
  if (!state.read) return;
  const view = $('#page-view');
  const canvas = $('#pdf-canvas');
  const box = view.getBoundingClientRect();
  state.shot.busy = true;
  view.classList.add('shot-busy');
  try {
    let image;
    if (!canvas.hidden && canvas.width) {
      const c = canvas.getBoundingClientRect();
      const left = c.left - box.left;
      const top = c.top - box.top;
      const x0 = Math.max(sel.x, left);
      const y0 = Math.max(sel.y, top);
      const x1 = Math.min(sel.x + sel.w, left + c.width);
      const y1 = Math.min(sel.y + sel.h, top + c.height);
      if (x1 - x0 < SHOT_MIN || y1 - y0 < SHOT_MIN) throw new Error('框要画在课件页面上');
      const k = canvas.width / c.width;
      image = cropCanvas(canvas, (x0 - left) * k, (y0 - top) * k, (x1 - x0) * k, (y1 - y0) * k);
    } else {
      if (!window.html2canvas) showToast('第一次截图要先加载截图工具，稍等一两秒…');
      const html2canvas = await loadHtml2canvas();
      const scale = Math.min(window.devicePixelRatio || 1, 2);
      const shot = await html2canvas(view, {
        backgroundColor: '#ffffff',
        scale,
        logging: false,
        useCORS: true,
        ignoreElements: (el) => el.classList?.contains('shot-layer') || el.classList?.contains('shot-mark'),
      });
      image = cropCanvas(shot, sel.x * scale, sel.y * scale, sel.w * scale, sel.h * scale);
    }
    if (!state.shot.on) return; // 截图期间翻页或取消了
    const { material, subject, pageNo } = state.read;
    state.shot.pending = { sel, image, subjectId: subject.id, materialId: material.id, materialName: material.file_name, pageNo };
    $('#shot-img').src = image;
    $('#shot-source').textContent = `《${material.file_name}》第 ${pageNo} 页`;
    $('#shot-note').value = '';
    $('#shot-dialog').showModal();
  } catch (err) {
    showToast(`截图失败：${err.message}`);
    const rect = shotLayer()?.querySelector('.shot-rect');
    if (rect) rect.hidden = true;
  } finally {
    state.shot.busy = false;
    view.classList.remove('shot-busy');
  }
}

async function sendShot(event) {
  event?.preventDefault();
  const pending = state.shot.pending;
  if (!pending) return;
  const note = $('#shot-note').value.trim();
  try {
    await addFragment({
      type: 'shot',
      subjectId: pending.subjectId,
      materialId: pending.materialId,
      materialName: pending.materialName,
      pageNo: pending.pageNo,
      image: pending.image,
      note,
    });
  } catch (err) {
    showToast(`没能存进收集箱：${err.message ?? err}`);
    return;
  }
  const { sel } = pending;
  resetShot();
  // 轻量高亮：原页上留一个淡黄框标出截过的地方，翻页或缩放即清掉。
  const mark = document.createElement('div');
  mark.className = 'shot-mark';
  mark.style.left = `${sel.x}px`;
  mark.style.top = `${sel.y}px`;
  mark.style.width = `${sel.w}px`;
  mark.style.height = `${sel.h}px`;
  if (note) mark.title = note;
  $('#page-view').append(mark);
  const count = await renderFragments();
  showToast(`已送入碎片收集箱（共 ${count} 条）。`);
  guideDone('shot');
}

function retryShot() {
  $('#shot-dialog').close();
  startShot();
}

async function renderFragments() {
  const list = $('#frag-list');
  if (!list || !state.read) return 0;
  const subjectId = state.read.subject.id;
  let items = [];
  try {
    items = await listFragments(subjectId);
  } catch {
    $('#frag-empty').textContent = '这个浏览器不允许本地存储，收集箱暂时用不了。';
  }
  if (state.read?.subject.id !== subjectId) return items.length;
  list.textContent = '';
  $('#frag-count').textContent = String(items.length);
  $('#frag-empty').hidden = items.length > 0;
  const composeBtn = $('#frag-compose');
  if (composeBtn && composeBtn.textContent !== '整理中…') composeBtn.disabled = items.length === 0;
  for (const item of items) {
    const li = document.createElement('li');
    li.className = `frag-item ${item.type}`;
    li.dataset.id = item.id;
    if (item.image) {
      const img = document.createElement('img');
      img.src = item.image;
      img.alt = `第 ${item.pageNo} 页截图`;
      img.loading = 'lazy';
      li.append(img);
    }
    const body = document.createElement('div');
    body.className = 'frag-body';
    const src = document.createElement('button');
    src.type = 'button';
    src.className = 'frag-src page-cite';
    src.dataset.material = item.materialId;
    src.dataset.page = item.pageNo;
    src.textContent = `p.${item.pageNo}`;
    src.title = `跳到《${item.materialName}》第 ${item.pageNo} 页`;
    const kind = document.createElement('span');
    kind.className = 'frag-kind';
    kind.textContent = FRAG_LABEL[item.type] ?? '';
    const meta = document.createElement('div');
    meta.className = 'frag-meta';
    meta.append(kind, src);
    body.append(meta);
    if (item.type === 'answer' && item.question) {
      const q = document.createElement('span');
      q.className = 'frag-q';
      q.textContent = `问：${item.question}`;
      body.append(q);
    }
    const text = item.note || item.text;
    if (text) {
      const span = document.createElement('span');
      span.className = 'frag-text';
      span.textContent = text;
      body.append(span);
    }
    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'frag-del';
    del.textContent = '×';
    del.setAttribute('aria-label', '从收集箱删除');
    li.append(body, del);
    list.append(li);
  }
  return items.length;
}

async function onFragClick(event) {
  const del = event.target.closest('.frag-del');
  if (del) {
    const id = del.closest('.frag-item')?.dataset.id;
    if (!id) return;
    try {
      await deleteFragment(id);
    } catch (err) {
      showToast(`删除失败：${err.message ?? err}`);
    }
    renderFragments();
    return;
  }
  const src = event.target.closest('.frag-src');
  if (!src || !state.read) return;
  closeAskSheet();
  if (src.dataset.material === state.read.material.id) goReadPage(Number(src.dataset.page));
  else location.hash = `#/read/${src.dataset.material}/${src.dataset.page}`;
}

// ---- 任务包 16：收集箱收 AI 回答 / 随手记，一键整理成 Markdown 笔记 ----

const FRAG_LABEL = { shot: '截图', answer: 'AI 回答', note: '随手记' };
const COMPOSE_LIMIT = 40;

async function collectAnswer(button) {
  if (!state.read) return;
  const msg = button.closest('.ask-msg');
  const { material, subject } = state.read;
  try {
    await addFragment({
      type: 'answer',
      subjectId: subject.id,
      materialId: material.id,
      materialName: material.file_name,
      pageNo: Number(msg?.dataset.page) || state.read.pageNo,
      question: msg?.dataset.question ?? '',
      text: msg?.dataset.answer ?? '',
    });
  } catch (err) {
    showToast(`没能存进收集箱：${err.message ?? err}`);
    return;
  }
  button.textContent = '✓ 已收集';
  button.disabled = true;
  const count = await renderFragments();
  showToast(`AI 回答已送入碎片收集箱（共 ${count} 条）。`);
}

async function submitFragNote(event) {
  event.preventDefault();
  if (!state.read) return;
  const input = $('#frag-note-input');
  const text = input.value.trim();
  if (!text) return;
  const { material, subject, pageNo } = state.read;
  try {
    await addFragment({ type: 'note', subjectId: subject.id, materialId: material.id, materialName: material.file_name, pageNo, text });
  } catch (err) {
    showToast(`没能存进收集箱：${err.message ?? err}`);
    return;
  }
  input.value = '';
  renderFragments();
}

// 检查 AI 是不是直接搬了收集的内容：去掉公式和标点，把笔记切成小段，大部分小段都能在原文里找到就算照抄。
const COPY_CHUNK = 20;
function looksPasted(markdown, items) {
  const bare = (text) => String(text ?? '').replace(/\$\$[\s\S]+?\$\$|\$[^\n$]+?\$/g, '').replace(/[^\p{L}\p{N}]+/gu, '').toLowerCase();
  const source = items.map((x) => bare(x.text)).join('|');
  const note = bare(markdown);
  let total = 0;
  let copied = 0;
  for (let i = 0; i + COPY_CHUNK <= note.length; i += COPY_CHUNK) {
    total += 1;
    if (source.includes(note.slice(i, i + COPY_CHUNK))) copied += 1;
  }
  return total >= 5 && copied / total > 0.5;
}

// 模型漏掉的截图补到文末，保证每张截图都在笔记里。
function ensureAllShots(markdown, items) {
  const missing = [];
  items.forEach((item, index) => {
    if (item.type === 'shot' && !markdown.includes(`(#frag-${index + 1})`)) missing.push(index + 1);
  });
  if (!missing.length) return markdown;
  const extra = missing.map((n) => `![截图 ${n}](#frag-${n})${items[n - 1].note ? `\n\n批注：${items[n - 1].note}（p.${items[n - 1].pageNo}）` : ''}`);
  return `${markdown.trim()}\n\n## 截图附录\n\n${extra.join('\n\n')}\n`;
}

function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);
}

function sanitizeRendered(root) {
  root.querySelectorAll('script,style,iframe,object,embed,link,meta,form,input,button').forEach((el) => el.remove());
  for (const el of root.querySelectorAll('*')) {
    for (const attr of [...el.attributes]) {
      const value = attr.value.trim().toLowerCase();
      const isUrl = attr.name === 'href' || attr.name === 'src' || attr.name === 'xlink:href';
      if (attr.name.startsWith('on') || (isUrl && (value.startsWith('javascript:') || (value.startsWith('data:') && !(el.tagName === 'IMG' && value.startsWith('data:image/')))))) {
        el.removeAttribute(attr.name);
      }
    }
  }
  root.querySelectorAll('a[href]').forEach((a) => {
    if (!a.getAttribute('href').startsWith('#')) {
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
    }
  });
}

// 内置 Markdown 阅读器：先把公式摘出来再交给 marked，避免 \\、_、* 被当成 Markdown 语法吃掉，最后用 KaTeX 渲染。
function renderMdReader(el, markdown, items, props = null) {
  const math = [];
  const guarded = obHighlights(markdown.replace(/\$\$[\s\S]+?\$\$|\$(?!\s)[^\n$]+?\$/g, (m) => `@@MATH${math.push(m) - 1}@@`));
  // 先在 <template> 里解析（惰性文档，图片不会加载、事件不会触发），清洗完再放进页面。
  const tpl = document.createElement('template');
  tpl.innerHTML = marked.parse(guarded).replace(/@@MATH(\d+)@@/g, (_, i) => escapeHtml(math[Number(i)]));
  sanitizeRendered(tpl.content);
  obsidianize(tpl.content);
  if (props) tpl.content.prepend(obPropsBlock(props));
  // 只保留收集箱里的截图：外链图片可能用来追踪，也可能是模型编的地址。
  tpl.content.querySelectorAll('img').forEach((img) => {
    const match = (img.getAttribute('src') ?? '').match(/^#frag-(\d+)$/);
    const item = match ? items[Number(match[1]) - 1] : null;
    if (item?.image) {
      img.src = item.image;
      img.classList.add('md-shot');
      img.alt = img.alt || `第 ${item.pageNo} 页截图`;
    } else img.remove();
  });
  el.replaceChildren(tpl.content);
  try {
    renderMathInElement(el, {
      delimiters: [
        { left: '$$', right: '$$', display: true },
        { left: '$', right: '$', display: false },
      ],
      throwOnError: false,
    });
  } catch {
    // 公式库没加载时保留原文
  }
  buildOutline(el);
}

// ---- Obsidian 风格阅读视图：callout（> [!type] 标题）、==高亮==、属性块、左侧大纲 ----
// 语法和 Obsidian 一致，所以导出 / 发送到 Obsidian 后在那边看到的是同一个样子。
const CALLOUT_META = {
  note: ['✎', '笔记'],
  info: ['ℹ', '信息'],
  tip: ['💡', '提示'],
  abstract: ['☰', '摘要'],
  question: ['?', '问题'],
  warning: ['⚠', '注意'],
  important: ['!', '重点'],
  success: ['✓', '完成'],
  example: ['◆', '例子'],
  quote: ['❝', '引用'],
  danger: ['⚡', '易错'],
  todo: ['☐', '待办'],
};
const CALLOUT_ALIAS = {
  hint: 'tip', cite: 'quote', summary: 'abstract', tldr: 'abstract', faq: 'question', help: 'question',
  caution: 'warning', attention: 'warning', check: 'success', done: 'success', error: 'danger', bug: 'danger', failure: 'danger',
};

function obHighlights(text) {
  return text.replace(/==(?=\S)([^=\n]+?)==/g, '<mark>$1</mark>');
}

function obsidianize(root) {
  root.querySelectorAll('blockquote').forEach((bq) => {
    const first = bq.firstElementChild;
    if (!first || first.tagName !== 'P') return;
    const m = first.innerHTML.match(/^\s*\[!([a-zA-Z]+)\]([+-]?)[ \t]*([^\n<]*)(?:<br>\s*|\n)?/);
    if (!m) return;
    const raw = m[1].toLowerCase();
    const type = CALLOUT_ALIAS[raw] ?? (CALLOUT_META[raw] ? raw : 'note');
    const [icon, defaultTitle] = CALLOUT_META[type];
    const fold = m[2];
    const box = document.createElement(fold ? 'details' : 'div');
    if (fold === '+') box.open = true;
    box.className = `callout callout-${type}`;
    const title = document.createElement(fold ? 'summary' : 'div');
    title.className = 'callout-title';
    const iconEl = document.createElement('span');
    iconEl.className = 'callout-icon';
    iconEl.setAttribute('aria-hidden', 'true');
    iconEl.textContent = icon;
    const label = document.createElement('span');
    // m[3] 取自 innerHTML 且不含 '<'，只可能是文字和实体，原样放回是安全的。
    if (m[3].trim()) label.innerHTML = m[3].trim();
    else label.textContent = defaultTitle;
    title.append(iconEl, label);
    first.innerHTML = first.innerHTML.slice(m[0].length);
    if (!first.innerHTML.trim()) first.remove();
    box.append(title);
    if (bq.childNodes.length) {
      const content = document.createElement('div');
      content.className = 'callout-content';
      content.append(...bq.childNodes);
      box.append(content);
    }
    bq.replaceWith(box);
  });
}

function obPropsBlock(props) {
  const box = document.createElement('div');
  box.className = 'ob-props';
  const head = document.createElement('div');
  head.className = 'ob-props-head';
  head.textContent = '属性';
  box.append(head);
  for (const [key, value] of Object.entries(props)) {
    if (value == null || value === '' || (Array.isArray(value) && !value.length)) continue;
    const row = document.createElement('div');
    row.className = 'ob-prop';
    const k = document.createElement('span');
    k.className = 'ob-prop-key';
    k.textContent = key;
    const v = document.createElement('span');
    v.className = 'ob-prop-val';
    if (Array.isArray(value)) {
      for (const tag of value) {
        const pill = document.createElement('span');
        pill.className = 'ob-tag';
        pill.textContent = `#${tag}`;
        v.append(pill);
      }
    } else v.textContent = String(value);
    row.append(k, v);
    box.append(row);
  }
  return box;
}

// 简单的 frontmatter 解析：只认 key: value 和 key: [a, b]，够读 Eliac 自己写的那几行。
function parseFrontmatter(markdown) {
  const m = markdown.match(/^---\n([\s\S]*?)\n---\n/);
  if (!m) return { props: {}, body: markdown };
  const props = {};
  for (const line of m[1].split('\n')) {
    const kv = line.match(/^([\w-]+):\s*(.*)$/);
    if (!kv) continue;
    let value = kv[2].trim();
    if (/^\[.*\]$/.test(value)) value = value.slice(1, -1).split(',').map((s) => s.trim().replace(/^"|"$/g, '')).filter(Boolean);
    else if (/^".*"$/.test(value)) {
      try {
        value = JSON.parse(value);
      } catch {
        value = value.slice(1, -1);
      }
    }
    props[kv[1]] = value;
  }
  return { props, body: markdown.slice(m[0].length) };
}

// 左侧大纲：只在弹窗里有 .ob-outline 时生成；滚动时高亮当前小节。
function buildOutline(article) {
  const nav = article.closest('.ob-layout')?.querySelector('.ob-outline');
  if (!nav) return;
  const headings = [...article.querySelectorAll('h1, h2, h3')].filter((h) => !h.closest('.callout'));
  nav.replaceChildren();
  if (headings.length < 2) {
    nav.hidden = true;
    article._obOutline = null;
    return;
  }
  nav.hidden = false;
  const head = document.createElement('div');
  head.className = 'ob-outline-head';
  head.textContent = '大纲';
  nav.append(head);
  const links = headings.map((h) => {
    const item = document.createElement('button');
    item.type = 'button';
    item.className = `ob-outline-item lv-${h.tagName.slice(1)}`;
    item.textContent = h.textContent.trim();
    item.title = item.textContent;
    // 只滚正文，不用 scrollIntoView（它会连弹窗本身一起滚，把顶部按钮滚没）。
    item.addEventListener('click', () => {
      const top = h.getBoundingClientRect().top - article.getBoundingClientRect().top + article.scrollTop - 8;
      article.scrollTo({ top, behavior: 'smooth' });
    });
    nav.append(item);
    return item;
  });
  article._obOutline = { headings, links };
  const sync = () => {
    const outline = article._obOutline;
    if (!outline) return;
    const top = article.getBoundingClientRect().top + 24;
    let active = 0;
    outline.headings.forEach((h, i) => {
      if (h.getBoundingClientRect().top <= top) active = i;
    });
    outline.links.forEach((link, i) => link.classList.toggle('active', i === active));
  };
  if (!article.dataset.obOutlineBound) {
    article.dataset.obOutlineBound = '1';
    article.addEventListener('scroll', sync, { passive: true });
  }
  sync();
}

function composedMarkdownForExport() {
  if (state.compose.exportText) return state.compose.exportText;
  const { markdown, items } = state.compose;
  return markdown.replace(/\]\(#frag-(\d+)\)/g, (all, n) => {
    const item = items[Number(n) - 1];
    return item?.image ? `](${item.image})` : all;
  });
}

async function composeNotes() {
  if (!state.read) return;
  const subject = state.read.subject;
  let items;
  try {
    items = await listFragments(subject.id);
  } catch {
    showToast('这个浏览器不允许本地存储，收集箱暂时用不了。');
    return;
  }
  if (!items.length) return;
  const extraNote = items.length > COMPOSE_LIMIT ? `碎片超过 ${COMPOSE_LIMIT} 条，这次只整理了最早的 ${COMPOSE_LIMIT} 条。` : '';
  await composeAndShow(subject, items.slice(0, COMPOSE_LIMIT), $('#frag-compose'), extraNote);
}

// 笔记弹窗的「✨ AI 整理」：收集箱（整个科目）+ ⭐ 重点页原文一起交给同一个整理接口。
// 重点页按「随手记」送（内容是课件原文摘录，不带批注，免得模型把标记原样抄进笔记），后端不用为它改。
const STAR_COMPOSE_CHARS = 700;

async function composeFromNotes() {
  const detail = state.notes?.detail;
  if (!detail) return;
  const subject = detail.subject;
  let frags = [];
  try {
    frags = await listFragments(subject.id);
  } catch {
    frags = [];
  }
  const stars = [];
  for (const material of detail.materials ?? []) {
    const pages = [...starredPages(material.id)].sort((a, b) => a - b);
    const texts = await Promise.all(pages.map((p) => ensurePageText(material.id, p).catch(() => '')));
    pages.forEach((pageNo, i) => {
      const text = String(texts[i] ?? '').trim();
      stars.push({
        type: 'note',
        materialId: material.id,
        materialName: material.file_name,
        pageNo,
        text: text.length > STAR_COMPOSE_CHARS ? `${text.slice(0, STAR_COMPOSE_CHARS)}…` : text || '（这一页没有可读的文字）',
      });
    });
  }
  const all = [...frags, ...stars];
  if (!all.length) {
    showToast('还没有可整理的内容：先在阅读页标 ⭐ 重点页，或往收集箱里放截图、回答、随手记。');
    return;
  }
  const extraNote = all.length > COMPOSE_LIMIT ? `内容超过 ${COMPOSE_LIMIT} 条，这次只整理了前 ${COMPOSE_LIMIT} 条（收集箱优先）。` : '';
  $('#notes-dialog').close();
  await composeAndShow(subject, all.slice(0, COMPOSE_LIMIT), $('#notes-ai'), extraNote);
}

async function requestComposed(subject, items) {
  const data = await apiJson(`/subjects/${subject.id}/compose-notes`, {
    method: 'POST',
    body: JSON.stringify({
      fragments: items.map((item) => ({
        type: item.type,
        material_name: item.materialName,
        page_no: item.pageNo,
        question: item.question ?? '',
        text: item.type === 'shot' ? '' : item.text ?? '',
        note: item.note ?? '',
      })),
    }),
  });
  if (!data.markdown) throw new Error('llm_bad_answer');
  if (looksPasted(data.markdown, items)) throw new Error('compose_copied');
  return data.markdown;
}

// 笔记一定是 AI 归纳的：失败或照抄时只问要不要重试，不拿收集的原文顶替。
async function composeAndShow(subject, items, btn, extraNote = '') {
  const idleLabel = btn.textContent;
  let markdown = null;
  while (!markdown) {
    let problem;
    btn.disabled = true;
    btn.textContent = '整理中…';
    showToast('AI 正在归纳笔记，内容多时可能要等一两分钟…');
    const stopTick = tickWaiting(4000, (s) => showToast(`AI 正在归纳笔记… 已等 ${s} 秒`));
    try {
      markdown = await requestComposed(subject, items);
    } catch (err) {
      problem = aiErrorText(err);
    } finally {
      stopTick();
      btn.textContent = idleLabel;
      btn.disabled = false;
      showToast(''); // 收起进度提示
    }
    if (!markdown && !window.confirm(`这次没有整理出笔记：${problem}。\n\n收集的内容都还在。要重试吗？（会再用一次 AI；也可以先取消，换个模型再整理）`)) return;
  }
  markdown = ensureAllShots(markdown, items);
  state.compose = { markdown, items, subject };
  $('#compose-title').textContent = `${subject.name} · 整理好的笔记`;
  $('#compose-hint').textContent = ['AI 按知识点重新归纳的笔记；（p.N）是出处，自测题点开能看答案。', extraNote].filter(Boolean).join(' ');
  renderMdReader($('#compose-body'), markdown, items, {
    科目: subject.name,
    来源: 'Eliac · AI 整理',
    素材: `${new Set(items.map((i) => i.materialName)).size} 份 · ${items.length} 条内容`,
    更新: localTime(new Date().toISOString()),
  });
  closeAskSheet();
  $('#compose-dialog').showModal();
  $('#compose-body').scrollTop = 0;
  guideDone('note');
}

async function copyComposed() {
  if (!state.compose) return;
  try {
    await navigator.clipboard.writeText(state.compose.exportText ?? state.compose.markdown);
    showToast(state.compose.exportText ? '已复制 Markdown。' : '已复制 Markdown（截图是占位符；要带图请用「导出 .md」）。');
  } catch {
    showToast('浏览器不让复制，用「导出 .md」吧。');
  }
}

function downloadComposed() {
  if (!state.compose) return;
  const blob = new Blob([composedMarkdownForExport()], { type: 'text/markdown;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = `${state.compose.subject.name.replace(/[\\/:*?"<>|]/g, '_')}_${state.compose.suffix ?? '碎片笔记'}.md`;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function pageViewWidth() {
  return Math.round($('#page-view')?.getBoundingClientRect().width ?? 0);
}

function onShotViewportChange() {
  const width = pageViewWidth();
  const changed =
    window.innerWidth !== state.shot.width ||
    viewportScale() !== state.shot.scale ||
    (width > 0 && state.shot.viewWidth > 0 && width !== state.shot.viewWidth);
  state.shot.viewWidth = width || state.shot.viewWidth;
  if (!changed) return; // 手机地址栏收起只改高度，不算缩放
  const active = state.shot.on || $('#page-view')?.querySelector('.shot-mark');
  resetShot();
  // PDF 证据框是按当前画布尺寸算的坐标，尺寸一变就对不上了，直接清掉（文字页的 <mark> 跟着文字走，不受影响）。
  document.querySelectorAll('#page-view .evidence-layer').forEach((el) => el.remove());
  if (active) showToast('页面尺寸变了，框选已重置。');
}

// ---- 任务包 18：文献模式双栏联动（左目录 + 中原文高亮 + 右带编号引用的 AI 总结） ----
// 每条总结的证据原句由服务端核对过一定在所标那一页（verifiedQuote）。前端只在那一页里找、只在那一页上画，
// 所以不会出现「点了引用却高亮到别的页」的跨页错位；找不到原句时只定位到页并说明。

// 与服务端 looseText 同一规则：只比字母和数字，忽略大小写、空白、标点和换行连字符。
function looseMap(text) {
  let loose = '';
  const at = [];
  const source = String(text ?? '');
  for (let i = 0; i < source.length; i++) {
    const norm = source[i].normalize('NFKC').toLowerCase();
    for (const ch of norm) {
      if (/[\p{L}\p{N}]/u.test(ch)) {
        loose += ch;
        at.push(i);
      }
    }
  }
  return { loose, at };
}

function looseOnly(text) {
  return looseMap(text).loose;
}

function paperCites(card) {
  const cites = [];
  for (const field of Object.keys(PAPER_FIELD_LABEL)) {
    for (const entry of Array.isArray(card?.[field]) ? card[field] : []) {
      cites.push({ n: cites.length + 1, field, text: entry.text, page_no: entry.page_no, quote: entry.quote ?? '' });
    }
  }
  return cites;
}

function isPaperRead() {
  return state.read?.material.kind === 'paper';
}

async function setupPaperReader(material, seq) {
  const paper = material.kind === 'paper';
  document.body.dataset.readKind = paper ? 'paper' : 'material';
  $('#paper-index').hidden = !paper;
  $('#side-tabs').hidden = !paper;
  $('#ask-fab').textContent = paper ? 'AI 总结' : '问这一页';
  if (!paper) {
    state.paperRead = null;
    $('#paper-summary').hidden = true;
    setSideTab('ask');
    return;
  }
  if (state.paperRead?.material.id !== material.id) {
    state.paperRead = { material, data: null, cites: [], active: null, pending: null, error: null };
    $('#paper-index').open = window.innerWidth > 900;
  }
  setSideTab(state.paperRead.tab ?? 'summary');
  renderPaperSummary();
  if (state.paperRead.data) return;
  try {
    const data = await apiJson(`/materials/${material.id}/paper`);
    if (seq !== state.routeSeq || state.paperRead?.material.id !== material.id) return;
    state.paperRead.data = data;
    state.paperRead.cites = paperCites(data.card);
  } catch (err) {
    if (state.paperRead?.material.id === material.id) state.paperRead.error = aiErrorText(err);
  }
  renderPaperIndex();
  renderPaperSummary();
}

function setSideTab(tab) {
  const paper = isPaperRead();
  const summary = paper && tab === 'summary';
  if (state.paperRead) state.paperRead.tab = tab;
  $('#side-tab-summary').classList.toggle('active', summary);
  $('#side-tab-ask').classList.toggle('active', !summary);
  $('#side-tab-summary').setAttribute('aria-selected', String(summary));
  $('#side-tab-ask').setAttribute('aria-selected', String(!summary));
  $('#paper-summary').hidden = !summary;
  $('#ask-panel').classList.toggle('summary-on', summary);
}

function renderPaperIndex() {
  const list = $('#paper-index-list');
  list.textContent = '';
  const outline = state.paperRead?.data?.outline ?? [];
  if (!outline.length) {
    const li = document.createElement('li');
    li.className = 'hint';
    li.textContent = state.paperRead?.error ? `目录没加载出来：${state.paperRead.error}` : '这篇文献还没有结构目录。';
    list.append(li);
    return;
  }
  const current = state.read?.pageNo ?? 1;
  // 当前节＝页码不超过当前页的最后一个节点。
  const active = [...outline].filter((n) => n.page_no && n.page_no <= current).pop();
  for (const node of outline) {
    const li = document.createElement('li');
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `paper-index-item level-${node.level}${active?.id === node.id ? ' active' : ''}`;
    const title = document.createElement('span');
    title.textContent = node.title;
    const page = document.createElement('span');
    page.className = 'paper-index-page';
    page.textContent = node.page_no ? `p.${node.page_no}` : '';
    btn.append(title, page);
    btn.addEventListener('click', () => {
      if (node.page_no) goReadPage(node.page_no);
    });
    li.append(btn);
    list.append(li);
  }
  list.querySelector('.active')?.scrollIntoView({ block: 'nearest' });
}

function renderPaperSummary() {
  const box = $('#paper-summary');
  box.textContent = '';
  const paperRead = state.paperRead;
  if (!paperRead) return;
  const data = paperRead.data;
  if (!data) {
    box.append(hintLine(paperRead.error ? `总结没加载出来：${paperRead.error}` : '正在读取 AI 总结…'));
    return;
  }
  const head = document.createElement('div');
  head.className = 'ps-head';
  const title = document.createElement('div');
  title.className = 'ps-title';
  title.textContent = data.title || paperRead.material.file_name;
  const meta = document.createElement('div');
  meta.className = 'ps-meta';
  meta.textContent = [data.authors, data.year].filter(Boolean).join(' · ');
  head.append(title, meta);
  box.append(head);
  if (!paperRead.cites.length) {
    box.append(hintLine('这篇文献的速读卡片还没生成。'));
    return;
  }
  const tip = document.createElement('p');
  tip.className = 'hint ps-tip';
  tip.textContent = '点 [编号] 或要点，左侧原文跳到对应页并高亮证据原句。';
  box.append(tip);
  for (const [field, label] of Object.entries(PAPER_FIELD_LABEL)) {
    const cites = paperRead.cites.filter((c) => c.field === field);
    if (!cites.length) continue;
    const group = document.createElement('div');
    group.className = 'ps-group';
    const h = document.createElement('h3');
    h.textContent = label;
    group.append(h);
    for (const cite of cites) {
      const item = document.createElement('div');
      item.className = `ps-item${paperRead.active === cite.n ? ' active' : ''}`;
      item.dataset.cite = String(cite.n);
      item.tabIndex = 0;
      item.setAttribute('role', 'button');
      const text = document.createElement('span');
      text.textContent = cite.text;
      const mark = document.createElement('span');
      mark.className = 'cite-mark';
      mark.textContent = `[${cite.n}]`;
      mark.title = cite.quote ? `第 ${cite.page_no} 页 · 有原文证据` : `第 ${cite.page_no} 页`;
      item.append(text, ' ', mark);
      group.append(item);
    }
    box.append(group);
  }
  const refs = document.createElement('div');
  refs.className = 'ps-group ps-refs';
  const h = document.createElement('h3');
  h.textContent = '引用与证据';
  refs.append(h);
  const ol = document.createElement('ol');
  for (const cite of paperRead.cites) {
    const li = document.createElement('li');
    li.className = `ps-ref${paperRead.active === cite.n ? ' active' : ''}`;
    li.dataset.cite = String(cite.n);
    const page = document.createElement('button');
    page.type = 'button';
    page.className = 'ps-ref-page';
    page.textContent = `[${cite.n}] p.${cite.page_no}`;
    const quote = document.createElement('span');
    quote.className = 'ps-quote';
    quote.textContent = cite.quote ? `“${cite.quote}”` : '（没有核对到原句，只定位到页）';
    li.append(page, ' ', quote);
    ol.append(li);
  }
  refs.append(ol);
  box.append(refs);
}

async function goCite(n) {
  const paperRead = state.paperRead;
  const cite = paperRead?.cites.find((c) => c.n === n);
  if (!cite || !state.read) return;
  paperRead.active = n;
  paperRead.pending = n;
  renderPaperSummary();
  closeAskSheet();
  if (state.read.pageNo !== cite.page_no) await goReadPage(cite.page_no);
  else await applyPendingEvidence();
}

function clearEvidence() {
  document.querySelectorAll('#page-view .evidence-layer').forEach((el) => el.remove());
  document.querySelectorAll('#page-text mark.evidence').forEach((mark) => mark.replaceWith(...mark.childNodes));
  $('#page-text')?.normalize();
}

// 只在当前页上找当前页的证据句：页码对不上就什么都不画。
async function applyPendingEvidence() {
  const paperRead = state.paperRead;
  if (!paperRead?.pending || !isPaperRead()) return;
  const cite = paperRead.cites.find((c) => c.n === paperRead.pending);
  paperRead.pending = null;
  if (!cite || state.pageView?.pageNo !== cite.page_no) return;
  paperRead.shown = cite.n;
  clearEvidence();
  let found = false;
  if (cite.quote) {
    found = state.pageView.pdfDoc && !$('#pdf-canvas').hidden ? await highlightPdfQuote(cite.quote) : highlightTextQuote(cite.quote);
  }
  if (!found) {
    const stage = $('#page-view');
    stage.classList.remove('evidence-flash');
    void stage.offsetWidth;
    stage.classList.add('evidence-flash');
    showToast(cite.quote ? `已跳到第 ${cite.page_no} 页（这一页的原文里没找到证据句，没有高亮）。` : `已跳到第 ${cite.page_no} 页（这条只定位到页）。`);
  }
}

function highlightTextQuote(quote) {
  const el = $('#page-text');
  const node = [...el.childNodes].find((n) => n.nodeType === Node.TEXT_NODE && n.textContent.trim());
  if (!node) return false;
  const { loose, at } = looseMap(node.textContent);
  const target = looseOnly(quote);
  const index = target ? loose.indexOf(target) : -1;
  if (index < 0) return false;
  const start = at[index];
  const end = at[index + target.length - 1] + 1;
  const range = document.createRange();
  range.setStart(node, start);
  range.setEnd(node, end);
  const mark = document.createElement('mark');
  mark.className = 'evidence';
  range.surroundContents(mark);
  mark.scrollIntoView({ block: 'center', behavior: 'smooth' });
  return true;
}

// PDF 页：用 pdf.js 的文字层坐标，在 canvas 上盖半透明框。命中的文字块整块框出（不拆到单个字符）。
async function highlightPdfQuote(quote) {
  const view = state.pageView;
  const render = view?.lastRender;
  if (!render || render.pageNo !== view.pageNo) return false;
  const content = await render.page.getTextContent();
  const items = content.items.filter((item) => typeof item.str === 'string');
  let loose = '';
  const owner = [];
  items.forEach((item, i) => {
    const part = looseOnly(item.str);
    loose += part;
    for (let k = 0; k < part.length; k++) owner.push(i);
  });
  const target = looseOnly(quote);
  const index = target ? loose.indexOf(target) : -1;
  if (index < 0) return false;
  const hit = new Set(owner.slice(index, index + target.length));
  const canvas = $('#pdf-canvas');
  const box = $('#page-view').getBoundingClientRect();
  const c = canvas.getBoundingClientRect();
  const k = c.width / render.base.width;
  const layer = document.createElement('div');
  layer.className = 'evidence-layer';
  layer.style.left = `${c.left - box.left}px`;
  layer.style.top = `${c.top - box.top}px`;
  layer.style.width = `${c.width}px`;
  layer.style.height = `${c.height}px`;
  let first = null;
  for (const i of hit) {
    const item = items[i];
    const tx = state.pdfjs.Util.transform(render.base.transform, item.transform);
    const height = Math.hypot(tx[2], tx[3]);
    const rect = document.createElement('div');
    rect.className = 'evidence-rect';
    rect.style.left = `${tx[4] * k}px`;
    rect.style.top = `${(tx[5] - height) * k}px`;
    rect.style.width = `${Math.max(4, item.width * render.base.scale * k)}px`;
    rect.style.height = `${height * k * 1.15}px`;
    layer.append(rect);
    first ??= rect;
  }
  $('#page-view').append(layer);
  first?.scrollIntoView({ block: 'center', behavior: 'smooth' });
  return true;
}

function onPaperSummaryClick(event) {
  const target = event.target.closest('[data-cite]');
  if (target) goCite(Number(target.dataset.cite));
}

// ---- 任务包 19：示例科目四步引导（导图 → 截图入箱 → 生成笔记 → 真题重点） ----
// 第一次用不用自己找文件：每一步点一下就带到对应位置，做完自动打勾（勾选只存本机）。

const DEMO_IDS = {
  subject: 'de400000-0000-4000-8000-000000000001',
  learn: 'de410000-0000-4000-8000-000000000001',
};
// 示例引导跳到《Solving Linear Systems》第 5 页：完整的高斯消元例题。
const DEMO_PAGE = 5;
const GUIDE_STEPS = [
  { id: 'map', label: '看导图', hint: '点导图里任意节点，课件跳到对应页' },
  { id: 'shot', label: '截图入箱', hint: '在课件上拖一个框，送进右侧碎片收集箱' },
  { id: 'note', label: '生成笔记', hint: '在碎片收集箱点「整理成笔记」' },
  { id: 'exam', label: '真题重点', hint: '点「分析考题重点」，再打开「考前重点档案」' },
];

function guideState() {
  try {
    const value = JSON.parse(localStorage.getItem('eliac.guide') ?? '{}');
    return value && typeof value === 'object' ? value : {};
  } catch {
    return {};
  }
}

function saveGuideState(value) {
  try {
    localStorage.setItem('eliac.guide', JSON.stringify(value));
  } catch {
    // 存储不可用：本次会话里仍然显示，只是不记勾选
  }
}

function inDemoContext() {
  const route = parseRoute();
  if (route.name === 'subject') return route.id === DEMO_IDS.subject;
  if (route.name === 'read') return route.materialId === DEMO_IDS.learn || Boolean(state.read?.subject?.is_demo);
  return state.subjects.some((s) => s.is_demo) && !hiddenDemoIds().has(DEMO_IDS.subject);
}

function guideDone(id) {
  if (!inDemoContext()) return;
  const value = guideState();
  if (value.done?.[id]) return;
  value.done = { ...(value.done ?? {}), [id]: true };
  saveGuideState(value);
  renderGuide();
}

function renderGuide() {
  const nav = $('#demo-guide');
  const value = guideState();
  // 引导条占地方，已关掉：不再显示，书架上的「示例引导」也不再出现。
  const show = false && inDemoContext() && !value.hidden;
  nav.hidden = !show;
  $('#guide-reopen').hidden = true;
  if (!show) return;
  const list = $('#demo-guide-steps');
  list.textContent = '';
  const done = value.done ?? {};
  const next = GUIDE_STEPS.find((step) => !done[step.id]);
  GUIDE_STEPS.forEach((step, index) => {
    const li = document.createElement('li');
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `dg-step${done[step.id] ? ' done' : ''}${next?.id === step.id ? ' next' : ''}`;
    btn.dataset.step = step.id;
    btn.title = step.hint;
    btn.textContent = `${done[step.id] ? '✓' : '①②③④⑤'[index]} ${step.label}`;
    li.append(btn);
    list.append(li);
  });
  if (!next) {
    const li = document.createElement('li');
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'dg-step dg-finish';
    btn.dataset.step = 'import';
    btn.textContent = '全部走完 · 导入自己的课件试试';
    li.append(btn);
    list.append(li);
  }
}

function startGuideStep(id) {
  const route = parseRoute();
  const target = {
    map: `#/read/${DEMO_IDS.learn}/1`,
    shot: `#/read/${DEMO_IDS.learn}/${DEMO_PAGE}`,
    note: route.name === 'read' && route.materialId === DEMO_IDS.learn ? null : `#/read/${DEMO_IDS.learn}/${DEMO_PAGE}`,
    exam: `#/subject/${DEMO_IDS.subject}`,
  }[id];
  if (id === 'import') {
    openImportDialog();
    return;
  }
  state.guideAction = id;
  if (target && location.hash !== target) location.hash = target;
  else runGuideAction();
}

// 路由渲染完以后执行引导动作：打开导图 / 进入框选 / 指向收集箱 / 切到真题重点 / 打开 AI 总结。
function runGuideAction() {
  const id = state.guideAction;
  state.guideAction = null;
  if (!id) return;
  const step = GUIDE_STEPS.find((s) => s.id === id);
  const mobile = window.innerWidth <= 900;
  if (id === 'map' && state.read) {
    setView('mindmap');
  } else if (id === 'shot' && state.read) {
    if (state.view === 'mindmap') setView('page');
    startShot();
    return;
  } else if (id === 'note' && state.read) {
    if (mobile) openAskSheet();
    const box = $('#frag-box');
    box.scrollIntoView({ block: 'nearest' });
    box.classList.remove('dg-flash');
    void box.offsetWidth;
    box.classList.add('dg-flash');
    const count = Number($('#frag-count').textContent) || 0;
    showToast(count ? '点碎片收集箱右上角的「整理成笔记」。' : '收集箱还是空的：先做第 ② 步截一张图，或点 AI 回答右下角的「＋收集」。');
    return;
  } else if (id === 'exam' && state.detail) {
    setExamTab('questions');
    $('#exam-questions').scrollIntoView({ block: 'nearest' });
  }
  if (step) showToast(`第 ${GUIDE_STEPS.indexOf(step) + 1} 步：${step.hint}。`);
}

function onGuideClick(event) {
  const btn = event.target.closest('.dg-step');
  if (btn) startGuideStep(btn.dataset.step);
}

function hideGuide() {
  saveGuideState({ ...guideState(), hidden: true });
  renderGuide();
}

function reopenGuide() {
  saveGuideState({ ...guideState(), hidden: false });
  renderGuide();
}

// ---- 阅读页问答（任务包 12） ----

// 预置问答按素材分开：只在对应的课件里显示，页码也以那份课件为准。
const ASK_EXAMPLES = {
  'de410000-0000-4000-8000-000000000001': [
    {
      page: 8,
      question: '高斯消元时，可以对方程做哪些操作？',
      answer: '可以做三种操作（p.8）：交换两个方程；把一个方程两边同乘一个非零数；把一个方程加上另一个方程的若干倍。它们都不会改变方程组的解。',
    },
    {
      page: 9,
      question: '怎么看出方程组没有解，还是有无穷多解？',
      answer: '消元后如果出现矛盾，例如 0 = −1，就没有解（p.9）。如果没有矛盾，但还有自由变量，就有无穷多解（p.10、p.13）。只看到 0 = 0 还不能下结论。',
    },
  ],
  'de410000-0000-4000-8000-000000000017': [
    {
      page: 17,
      question: '特征向量到底是什么？',
      answer: '特征向量是非零向量：经过变换后，它仍是原向量的倍数，这个倍数就是特征值（p.17）。倍数为负时方向相反，倍数为 0 时会变成零向量。',
    },
    {
      page: 30,
      question: '怎么快速判断矩阵能对角化？',
      answer: 'n 阶矩阵如果有 n 个不同的特征值，就一定能对角化（p.30）。如果特征值有重复，还要检查能不能找到足够多的线性无关的特征向量。',
    },
  ],
  'de410000-0000-4000-8000-000000000006': [
    { page: 3, question: '一组向量要满足什么条件才是基？', answer: '要同时满足两点（p.3）：线性无关，并且能张成整个空间。空间里的每个向量都能用这组基表示，而且表示方法只有一种（p.6）。' },
  ],
  'de410000-0000-4000-8000-000000000010': [
    { page: 22, question: '为什么矩阵相乘不能随便交换顺序？', answer: '矩阵乘法对应依次进行两个映射（p.16）。顺序不同，结果通常也不同，所以一般 AB ≠ BA（p.22）。' },
  ],
  'de410000-0000-4000-8000-000000000013': [
    { page: 7, question: '行列式为 0 说明什么？', answer: '说明矩阵是奇异的，也就是不可逆。矩阵非奇异，当且仅当它的行列式不为 0（p.7）。' },
  ],
};

function qaHistoryOf(materialId) {
  try {
    const list = JSON.parse(localStorage.getItem(`eliac.qa.${materialId}`) ?? '[]');
    // 示例科目以前不调用模型，存过占位回答：不再显示，也不当成上文发给模型。
    return Array.isArray(list)
      ? list.filter((x) => x?.question && x?.answer && !String(x.answer).startsWith('示例科目只演示问答形式，不调用模型'))
      : [];
  } catch {
    return [];
  }
}

function saveQaExchange(materialId, exchange) {
  const list = qaHistoryOf(materialId);
  list.push(exchange);
  localStorage.setItem(`eliac.qa.${materialId}`, JSON.stringify(list.slice(-80)));
}

function linkPageCitations(root) {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      if (!node.nodeValue?.includes('p.')) return NodeFilter.FILTER_REJECT;
      const parent = node.parentElement;
      if (parent?.closest('a, code, pre, button')) return NodeFilter.FILTER_REJECT;
      return NodeFilter.FILTER_ACCEPT;
    },
  });
  const targets = [];
  for (let node = walker.nextNode(); node; node = walker.nextNode()) targets.push(node);
  for (const node of targets) {
    const text = node.nodeValue;
    const frag = document.createDocumentFragment();
    let last = 0;
    const re = /\bp\.(\d+)\b/g;
    let match;
    while ((match = re.exec(text))) {
      if (match.index > last) frag.append(text.slice(last, match.index));
      const cite = document.createElement('a');
      cite.href = '#';
      cite.className = 'page-cite';
      cite.dataset.page = match[1];
      cite.textContent = match[0];
      frag.append(cite);
      last = match.index + match[0].length;
    }
    if (!last) continue;
    if (last < text.length) frag.append(text.slice(last));
    node.replaceWith(frag);
  }
}

function askMessage(role, text, page, { example = false, pending = false, starIndex = null, starred = false, question = null } = {}) {
  const el = document.createElement('div');
  el.className = `ask-msg ${role}${pending ? ' pending' : ''}${example ? ' examples' : ''}${starred ? ' starred' : ''}`;
  const tag = document.createElement('span');
  tag.className = 'ask-tag';
  tag.textContent = `p.${page}`;
  if (role === 'a' && !pending) {
    renderMarkdown(el, text);
    el.prepend(tag);
    linkPageCitations(el);
  } else {
    el.append(tag, document.createTextNode(text));
  }
  // 每条回答右上角一个星：点亮＝收进学习信息库（跨科目的长期收藏）。
  if (role === 'a' && starIndex !== null) {
    const star = document.createElement('button');
    star.type = 'button';
    star.className = 'qa-star';
    star.dataset.index = String(starIndex);
    setKbStar(star, starred);
    el.append(star);
  }
  // 任务包 16：回答可以一键送进碎片收集箱。
  if (role === 'a' && !pending && question !== null) {
    el.dataset.page = String(page);
    el.dataset.question = question;
    el.dataset.answer = text;
    const collect = document.createElement('button');
    collect.type = 'button';
    collect.className = 'qa-collect';
    collect.textContent = '＋收集';
    collect.title = '把这条回答送进碎片收集箱';
    el.append(collect);
  }
  return el;
}

function renderAskHistory() {
  const log = $('#ask-log');
  if (!log) return;
  log.textContent = '';
  if (!state.read) return;
  const examples = state.read.subject?.is_demo ? (ASK_EXAMPLES[state.read.material.id] ?? []) : [];
  const demo = examples.length > 0;
  if (demo) {
    const note = document.createElement('div');
    note.className = 'ask-msg examples';
    note.textContent = '下面是提前写好的示例问答；你自己提的问题由 AI 回答：';
    log.append(note);
    for (const item of examples) {
      log.append(askMessage('q', item.question, item.page, { example: true }));
      log.append(askMessage('a', item.answer, item.page, { example: true, question: item.question }));
    }
  }
  const history = qaHistoryOf(state.read.material.id);
  const materialId = state.read.material.id;
  history.forEach((item, index) => {
    log.append(askMessage('q', item.question, item.page));
    const starred = kbHas(qaSourceKey(materialId, item.page, item.question));
    log.append(askMessage('a', item.answer, item.page, { starIndex: index, starred, question: item.question }));
  });
  log.scrollTop = demo && !history.length ? 0 : log.scrollHeight;
}

function updateAskForPage() {
  if (!state.read) return;
  const page = state.read.pageNo;
  const input = $('#ask-input');
  input.placeholder = `关于第 ${page} 页，卡在哪里？`;
}

function openAskSheet() {
  $('#ask-panel').classList.add('open');
  $('#ask-backdrop').hidden = false;
  $('#ask-input').focus();
}

function closeAskSheet() {
  const panel = $('#ask-panel');
  if (panel) panel.classList.remove('open');
  const backdrop = $('#ask-backdrop');
  if (backdrop) backdrop.hidden = true;
}

// 等待时每隔一会儿告诉用户已经等了多久；返回停止函数。
function tickWaiting(everyMs, show) {
  const started = Date.now();
  const timer = setInterval(() => show(Math.round((Date.now() - started) / 1000)), everyMs);
  return () => clearInterval(timer);
}

async function submitAsk(question) {
  if (!state.read || state.askBusy || !question) return;
  const { material } = state.read;
  const page = state.read.pageNo;
  const log = $('#ask-log');
  const pending = askMessage('a', '正在思考…', page, { pending: true });
  log.append(askMessage('q', question, page));
  log.append(pending);
  log.scrollTop = log.scrollHeight;
  state.askBusy = true;
  $('#ask-btn').disabled = true;

  let answer = '';
  const stopTick = tickWaiting(1000, (s) => {
    pending.lastChild.textContent = `正在思考… 已等 ${s} 秒`;
  });
  try {
    const pageText = (await ensurePageText(material.id, page)) ?? '';
    const data = await apiJson(`/materials/${material.id}/ask`, {
      method: 'POST',
      body: JSON.stringify({
        subject_id: material.subject_id,
        material_id: material.id,
        page_no: page,
        page_text: pageText,
        question,
        history: qaHistoryOf(material.id)
          .slice(-4)
          .map((item) => ({ question: item.question, answer: item.answer, page: item.page })),
      }),
    });
    // 任务包 25：通用知识的解释不强行补「见 p.N」，页码只由模型在真引用课件时给。
    answer = data.answer;
  } catch (err) {
    pending.remove();
    // 没问成的问题放回输入框，改好设置后不用重打。
    if (!$('#ask-input').value) $('#ask-input').value = question;
    renderAskHistory();
    showToast(`提问失败：${aiErrorText(err)}`);
    if (/llm_not_configured/.test(String(err?.message))) openAiSettings();
    state.askBusy = false;
    $('#ask-btn').disabled = false;
    return;
  } finally {
    stopTick();
  }

  pending.remove();
  saveQaExchange(material.id, { page, question, answer, at: new Date().toISOString() });
  renderAskHistory();
  state.askBusy = false;
  $('#ask-btn').disabled = false;
}

// ---- 任务包 13：重点星标 / 关键词整理 / 学习笔记 ----
// 都存在本机 localStorage，读写失败时静默降级。

function readStore(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw === null ? fallback : JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function writeStore(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

function localDay(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function localTime(iso) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const pad = (n) => String(n).padStart(2, '0');
  return `${localDay(date)} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

// 重点页：eliac.stars.{materialId} = [页码…]
function starredPages(materialId) {
  const list = readStore(`eliac.stars.${materialId}`, []);
  return new Set(Array.isArray(list) ? list.map(Number).filter(Number.isInteger) : []);
}

function toggleStarPage() {
  if (!state.read) return;
  const { material, pageNo } = state.read;
  const stars = starredPages(material.id);
  if (stars.has(pageNo)) stars.delete(pageNo);
  else stars.add(pageNo);
  writeStore(`eliac.stars.${material.id}`, [...stars].sort((a, b) => a - b));
  recordVisit(material, state.read.subject, pageNo);
  updateStarButton();
  showToast(stars.has(pageNo) ? `第 ${pageNo} 页已标成重点，会记进笔记。` : `第 ${pageNo} 页取消重点。`);
}

function updateStarButton() {
  const button = $('#star-page');
  if (!button || !state.read) return;
  const on = starredPages(state.read.material.id).has(state.read.pageNo);
  button.textContent = on ? '★ 重点页' : '☆ 标重点';
  button.classList.toggle('on', on);
  button.setAttribute('aria-pressed', String(on));
  button.title = on ? '取消这一页的重点标记' : '标成重点页，会记进笔记';
}

// ☆ 统一表示「收进学习信息库」：回答和关键词都用它。
function setKbStar(button, on) {
  button.classList.toggle('on', on);
  button.textContent = on ? '★' : '☆';
  button.title = on ? '已在学习信息库，点一下移出' : '收进学习信息库（跨科目长期收藏）';
  button.setAttribute('aria-pressed', String(on));
  button.setAttribute('aria-label', button.title);
  button.closest('.ask-msg')?.classList.toggle('starred', on);
}

function readSource(pageNo) {
  const { material, subject } = state.read;
  return { subjectId: subject.id, subjectName: subject.name, materialId: material.id, materialName: material.file_name, pageNo };
}

function toggleKb(button, sourceKey, makeEntry) {
  try {
    if (kbHas(sourceKey)) {
      removeKbBySource(sourceKey);
      setKbStar(button, false);
      showToast('已从学习信息库移出。');
    } else {
      addKb({ ...makeEntry(), sourceKey });
      setKbStar(button, true);
      showToast('已收进学习信息库，顶栏「📚 学习信息库」里随时查。');
    }
  } catch (err) {
    showToast(`没能存进学习信息库：${err.message ?? err}`);
  }
}

function toggleQaStar(button) {
  if (!state.read) return;
  const materialId = state.read.material.id;
  const item = qaHistoryOf(materialId)[Number(button.dataset.index)];
  if (!item) return;
  toggleKb(button, qaSourceKey(materialId, item.page, item.question), () => ({
    kind: 'qa',
    title: item.question,
    body: item.answer,
    source: readSource(item.page),
  }));
}

// ---- 学习信息库页面（#/kb） ----
state.kb = { kind: 'all', subject: 'all', query: '', editing: null };

function kbFiltered() {
  const { kind, subject, query } = state.kb;
  const q = query.trim().toLowerCase();
  return listKb().filter((x) => {
    if (kind !== 'all' && x.kind !== kind) return false;
    if (subject !== 'all' && (x.source?.subjectName || '') !== subject) return false;
    if (!q) return true;
    return [x.title, x.zh, x.body, x.source?.subjectName, x.source?.materialName].some((v) => String(v ?? '').toLowerCase().includes(q));
  });
}

function renderKbFilters(all) {
  const kinds = $('#kb-kinds');
  kinds.textContent = '';
  for (const [kind, label] of [['all', '全部'], ...Object.entries(KB_KINDS)]) {
    const count = kind === 'all' ? all.length : all.filter((x) => x.kind === kind).length;
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = `kb-chip${state.kb.kind === kind ? ' on' : ''}`;
    chip.dataset.kind = kind;
    chip.textContent = `${label} ${count}`;
    chip.setAttribute('aria-pressed', String(state.kb.kind === kind));
    kinds.append(chip);
  }
  const select = $('#kb-subject');
  const subjects = [...new Set(all.map((x) => x.source?.subjectName).filter(Boolean))].sort();
  if (state.kb.subject !== 'all' && !subjects.includes(state.kb.subject)) state.kb.subject = 'all';
  select.textContent = '';
  for (const name of ['all', ...subjects]) {
    const opt = document.createElement('option');
    opt.value = name;
    opt.textContent = name === 'all' ? '所有科目' : name;
    select.append(opt);
  }
  select.value = state.kb.subject;
  select.hidden = subjects.length < 2;
}

function renderKb() {
  const all = listKb();
  renderKbFilters(all);
  const items = kbFiltered();
  const list = $('#kb-list');
  list.textContent = '';
  const empty = $('#kb-empty');
  empty.hidden = items.length > 0;
  empty.textContent = all.length
    ? '没有符合筛选的条目。'
    : '还没有收藏。阅读时在 AI 回答或关键词上点 ☆，或者点右上角「＋ 添加」手动记一条公式 / 定义。';
  for (const x of items) {
    const card = document.createElement('article');
    card.className = `kb-card kind-${x.kind}`;
    card.dataset.id = x.id;
    const head = document.createElement('div');
    head.className = 'kb-card-head';
    const badge = document.createElement('span');
    badge.className = 'kb-badge';
    badge.textContent = KB_KINDS[x.kind] ?? x.kind;
    const title = document.createElement('h3');
    title.className = 'kb-title';
    title.textContent = x.title;
    head.append(badge, title);
    if (x.zh && x.zh !== x.title) {
      const zh = document.createElement('span');
      zh.className = 'kb-zh';
      zh.textContent = x.zh;
      head.append(zh);
    }
    const body = document.createElement('div');
    body.className = 'kb-body';
    // 内容可能是自己手打的：用阅读器的渲染（先在 <template> 里解析、清洗，再放进页面）。
    if (x.body) renderMdReader(body, x.body, []);
    const foot = document.createElement('div');
    foot.className = 'kb-foot';
    if (x.source?.materialId && x.source.pageNo) {
      const src = document.createElement('a');
      src.className = 'kb-src';
      src.href = `#/read/${x.source.materialId}/${x.source.pageNo}`;
      src.textContent = [x.source.subjectName, x.source.materialName && `《${x.source.materialName}》`, `p.${x.source.pageNo}`].filter(Boolean).join(' · ');
      src.title = '回到出处';
      foot.append(src);
    } else {
      const own = document.createElement('span');
      own.className = 'kb-src';
      own.textContent = '自己添加';
      foot.append(own);
    }
    const spacer = document.createElement('span');
    spacer.className = 'spacer';
    const edit = document.createElement('button');
    edit.type = 'button';
    edit.className = 'ghost small kb-edit';
    edit.textContent = '编辑';
    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'ghost small kb-del';
    del.textContent = '删除';
    foot.append(spacer, edit, del);
    card.append(head, body, foot);
    list.append(card);
  }
}

function openKbForm(entry = null) {
  state.kb.editing = entry?.id ?? null;
  const kind = $('#kb-form-kind');
  if (!kind.options.length) {
    for (const [value, label] of Object.entries(KB_KINDS)) kind.append(new Option(label, value));
  }
  kind.value = entry?.kind ?? 'formula';
  $('#kb-form-title').value = entry?.title ?? '';
  $('#kb-form-zh').value = entry?.zh ?? '';
  $('#kb-form-body').value = entry?.body ?? '';
  $('#kb-form-save').textContent = entry ? '保存修改' : '保存';
  const form = $('#kb-form');
  form.hidden = false;
  form.scrollIntoView({ block: 'nearest' });
  $('#kb-form-title').focus();
}

function closeKbForm() {
  state.kb.editing = null;
  $('#kb-form').hidden = true;
  $('#kb-form').reset();
}

function saveKbForm(event) {
  event.preventDefault();
  const data = {
    kind: $('#kb-form-kind').value,
    title: $('#kb-form-title').value,
    zh: $('#kb-form-zh').value,
    body: $('#kb-form-body').value,
  };
  try {
    if (state.kb.editing) updateKb(state.kb.editing, data);
    else addKb(data);
  } catch (err) {
    showToast(`没能保存：${err.message ?? err}`);
    return;
  }
  closeKbForm();
  renderKb();
}

function onKbListClick(event) {
  const card = event.target.closest('.kb-card');
  if (!card) return;
  const entry = listKb().find((x) => x.id === card.dataset.id);
  if (!entry) return;
  if (event.target.closest('.kb-edit')) {
    openKbForm(entry);
  } else if (event.target.closest('.kb-del')) {
    if (!confirm(`从学习信息库删除「${entry.title}」？删除后不能恢复。`)) return;
    removeKb(entry.id);
    renderKb();
  }
}

function downloadKb() {
  const blob = new Blob([kbMarkdown(listKb())], { type: 'text/markdown;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = '学习信息库.md';
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function bindKb() {
  $('#kb-add').addEventListener('click', () => openKbForm());
  $('#kb-form').addEventListener('submit', saveKbForm);
  $('#kb-form-cancel').addEventListener('click', closeKbForm);
  $('#kb-export').addEventListener('click', downloadKb);
  $('#kb-list').addEventListener('click', onKbListClick);
  $('#kb-search').addEventListener('input', (event) => {
    state.kb.query = event.target.value;
    renderKb();
  });
  $('#kb-subject').addEventListener('change', (event) => {
    state.kb.subject = event.target.value;
    renderKb();
  });
  $('#kb-kinds').addEventListener('click', (event) => {
    const chip = event.target.closest('.kb-chip');
    if (!chip) return;
    state.kb.kind = chip.dataset.kind;
    renderKb();
  });
}

// 学习记录：eliac.study.{materialId} ={fileName, subjectName, first, last, days:{YYYY-MM-DD:[页码…]}}
function recordVisit(material, subject, pageNo) {
  if (!material?.id) return;
  const key = `eliac.study.${material.id}`;
  const now = new Date().toISOString();
  const record = readStore(key, null) ?? { first: now, days: {} };
  record.fileName = material.file_name;
  record.subjectName = subject?.name ?? record.subjectName ?? '';
  record.last = now;
  const day = localDay();
  const pages = new Set(record.days?.[day] ?? []);
  pages.add(Number(pageNo));
  record.days = { ...(record.days ?? {}), [day]: [...pages].sort((a, b) => a - b) };
  writeStore(key, record);
}

// 笔记只算用户主动留下的东西：标重点的页、送进收集箱的碎片（回答上的 ☆ 进的是学习信息库，不进笔记）。
async function subjectNotesSummary(detail) {
  if (!detail?.subject) return null;
  let pages = 0;
  for (const material of detail.materials ?? []) {
    pages += starredPages(material.id).size;
  }
  let frags = 0;
  try {
    frags = (await listFragments(detail.subject.id)).length;
  } catch {
    // 本地存储不可用时只按重点算
  }
  if (!pages && !frags) return null;
  const parts = [];
  if (pages) parts.push(`${pages} 个重点页`);
  if (frags) parts.push(`${frags} 条收集`);
  return { pages, frags, text: parts.join(' · ') };
}

// 关键词整理：按 6 页一批向后端要，结果在本机再缓存一份（eliac.glossary.{materialId} = {"from-to": terms}）。
const GLOSSARY_BATCH = 6;
const glossaryInflight = new Map();

function glossaryBatchOf(material, pageNo) {
  const start = Number(material.page_from ?? 1);
  const end = Number(material.page_to ?? pageNo);
  const from = start + Math.floor((pageNo - start) / GLOSSARY_BATCH) * GLOSSARY_BATCH;
  return { from, to: Math.min(from + GLOSSARY_BATCH - 1, end) };
}

function glossaryStore(materialId) {
  const value = readStore(`eliac.glossary.${materialId}`, {});
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function allGlossaryTerms(materialId) {
  const merged = new Map();
  for (const terms of Object.values(glossaryStore(materialId))) {
    for (const t of Array.isArray(terms) ? terms : []) {
      const key = String(t.term).toLowerCase();
      const prev = merged.get(key);
      if (prev) prev.pages = [...new Set([...prev.pages, ...t.pages])].sort((a, b) => a - b);
      else merged.set(key, { ...t, pages: [...t.pages] });
    }
  }
  return [...merged.values()].sort((a, b) => a.pages[0] - b.pages[0]);
}

async function fetchGlossaryBatch(material, batch) {
  const id = `${batch.from}-${batch.to}`;
  const cached = glossaryStore(material.id)[id];
  if (Array.isArray(cached)) return cached;
  const flight = `${material.id}:${id}`;
  if (!glossaryInflight.has(flight)) {
    const task = apiJson(`/materials/${material.id}/glossary`, {
      method: 'POST',
      body: JSON.stringify(batch),
    })
      .then((data) => {
        const terms = Array.isArray(data.terms) ? data.terms : [];
        // 后端只整理出一部分（有一组 AI 超时）时先显示已有的，不存本机，下次打开会补齐。
        if (data.partial) {
          terms.missing = Array.isArray(data.missing) ? data.missing : [];
          return terms;
        }
        writeStore(`eliac.glossary.${material.id}`, { ...glossaryStore(material.id), [id]: terms });
        return terms;
      })
      .finally(() => glossaryInflight.delete(flight));
    glossaryInflight.set(flight, task);
  }
  return glossaryInflight.get(flight);
}

async function renderGlossary(material, pageNo) {
  const list = $('#glossary-list');
  const status = $('#glossary-status');
  if (!list || !status) return;
  const isCurrent = () => state.read?.material?.id === material.id && state.read.pageNo === pageNo;
  const batch = glossaryBatchOf(material, pageNo);
  const ready = Array.isArray(glossaryStore(material.id)[`${batch.from}-${batch.to}`]);
  if (!ready) {
    list.textContent = '';
    status.textContent = `正在整理第 ${batch.from}–${batch.to} 页的关键词…`;
  }
  let terms;
  try {
    terms = await fetchGlossaryBatch(material, batch);
  } catch (err) {
    if (!isCurrent()) return;
    list.textContent = '';
    status.textContent = '';
    const line = document.createElement('p');
    line.className = 'hint';
    line.textContent = /rate_limited|HTTP 429/.test(String(err?.message))
      ? '请求太频繁或额度用完了，关键词下次打开这一页时再整理。'
      : `关键词没整理出来：${aiErrorText(err)}`;
    const retry = document.createElement('button');
    retry.type = 'button';
    retry.className = 'ghost small';
    retry.textContent = '重试';
    retry.addEventListener('click', () => renderGlossary(material, pageNo));
    line.append(' ', retry);
    list.append(line);
    return;
  }
  if (!isCurrent()) return;
  const onPage = terms.filter((t) => t.pages.includes(pageNo));
  status.textContent = `本页 ${onPage.length} 个 · 本素材已整理 ${allGlossaryTerms(material.id).length} 个`;
  list.textContent = '';
  const missing = Array.isArray(terms.missing) ? terms.missing : [];
  if (missing.length) {
    const pageMissing = missing.some((r) => pageNo >= r.from && pageNo <= r.to);
    const line = document.createElement('p');
    line.className = 'hint';
    line.textContent = pageMissing
      ? 'AI 整理这一页时超时了，关键词还没出来。'
      : `第 ${missing.map((r) => (r.from === r.to ? r.from : `${r.from}–${r.to}`)).join('、')} 页 AI 超时，还没整理。`;
    const retry = document.createElement('button');
    retry.type = 'button';
    retry.className = 'ghost small';
    retry.textContent = '重试';
    retry.addEventListener('click', () => renderGlossary(material, pageNo));
    line.append(' ', retry);
    list.append(line);
    if (pageMissing) return;
  }
  if (!onPage.length) {
    list.append(hintLine('这一页没有需要提前懂的词。'));
    return;
  }
  for (const t of onPage) {
    const item = document.createElement('div');
    item.className = 'glossary-item';
    const head = document.createElement('div');
    head.className = 'glossary-term';
    const term = document.createElement('strong');
    term.textContent = t.term;
    head.append(term);
    if (t.zh && t.zh !== t.term) {
      const zh = document.createElement('span');
      zh.className = 'glossary-zh';
      zh.textContent = t.zh;
      head.append(zh);
    }
    const note = document.createElement('div');
    note.className = 'glossary-note';
    note.textContent = t.note;
    const actions = document.createElement('div');
    actions.className = 'glossary-actions';
    const star = document.createElement('button');
    star.type = 'button';
    star.className = 'qa-star glossary-star';
    setKbStar(star, kbHas(termSourceKey(t.term)));
    star.addEventListener('click', () =>
      toggleKb(star, termSourceKey(t.term), () => ({ kind: 'term', title: t.term, zh: t.zh, body: t.note, source: readSource(pageNo) })),
    );
    const collect = document.createElement('button');
    collect.type = 'button';
    collect.className = 'qa-collect glossary-collect';
    collect.textContent = '＋收集';
    collect.title = '把这个词送进碎片收集箱，整理笔记时会用上';
    collect.addEventListener('click', () => collectTerm(collect, t, pageNo));
    actions.append(collect, star);
    item.append(head, note, actions);
    list.append(item);
  }
}

async function collectTerm(button, t, pageNo) {
  if (!state.read) return;
  const { material, subject } = state.read;
  const zh = t.zh && t.zh !== t.term ? `（${t.zh}）` : '';
  try {
    await addFragment({
      type: 'note',
      subjectId: subject.id,
      materialId: material.id,
      materialName: material.file_name,
      pageNo,
      text: `${t.term}${zh}：${t.note}`,
    });
  } catch (err) {
    showToast(`没能存进收集箱：${err.message ?? err}`);
    return;
  }
  button.textContent = '✓ 已收集';
  button.disabled = true;
  const count = await renderFragments();
  showToast(`「${t.term}」已送入碎片收集箱（共 ${count} 条）。`);
}

// 笔记：把本机记录拼成一份 Markdown（兼容 Obsidian 的 frontmatter），打开时现拼，永远是最新的。
function mdEscape(text) {
  return String(text ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

function quoteBlock(text) {
  return String(text ?? '')
    .trim()
    .split(/\r?\n/)
    .map((line) => `> ${line}  `)
    .join('\n');
}

// 一个科目一份综合笔记：按素材分节，只放用户标过的重点页和收集箱里的内容。
async function buildNotesMarkdown(detail) {
  const subjectName = detail.subject.name;
  const lines = [];
  let starCount = 0;
  let fragCount = 0;
  let frags = [];
  try {
    frags = await listFragments(detail.subject.id);
  } catch {
    frags = [];
  }
  const sections = new Map();
  // 截图按出现顺序编号，正文里写成 ![…](#frag-N)，阅读器和导出时再换成图片本身（和「AI 整理」同一套）。
  const shotItems = [];
  for (const material of detail.materials ?? []) {
    const stars = [...starredPages(material.id)].sort((a, b) => a - b);
    const own = frags.filter((f) => f.materialId === material.id);
    if (!stars.length && !own.length) continue;
    starCount += stars.length;
    fragCount += own.length;
    const heading = `《${material.file_name}》`;
    sections.set(heading, material.id);
    lines.push(`## ${heading}`, '');
    if (stars.length) {
      const terms = allGlossaryTerms(material.id);
      const texts = await Promise.all(stars.map((p) => ensurePageText(material.id, p)));
      stars.forEach((page, i) => {
        lines.push(`### ⭐ p.${page}`, '');
        const pageTerms = terms.filter((t) => t.pages.includes(page));
        if (pageTerms.length) {
          lines.push('> [!abstract] 本页关键词');
          for (const t of pageTerms) lines.push(`> - **${t.term}**${t.zh && t.zh !== t.term ? `（${t.zh}）` : ''}：${t.note}`);
          lines.push('');
        }
        const text = String(texts[i] ?? '').trim();
        // 课件原文默认折起来（Obsidian 的 [!quote]- 语法），笔记先看要点。
        if (text) lines.push('> [!quote]- 课件原文', quoteBlock(text.length > 600 ? `${text.slice(0, 600)}…` : text), '');
      });
    }
    const ownSorted = [...own].sort((a, b) => (a.pageNo ?? 0) - (b.pageNo ?? 0));
    const shots = ownSorted.filter((f) => f.type === 'shot' && f.image);
    const answers = ownSorted.filter((f) => f.type === 'answer');
    const notes = ownSorted.filter((f) => f.type === 'note');
    if (answers.length || notes.length || shots.length) {
      lines.push('### 收集的内容', '');
      for (const f of notes) lines.push(`- ${String(f.text ?? '').trim().replace(/\r?\n+/g, ' ')}（p.${f.pageNo}）`);
      if (notes.length) lines.push('');
      for (const f of answers) {
        const q = String(f.question || '回答').trim().replace(/\r?\n+/g, ' ');
        lines.push(`> [!question] ${q}（p.${f.pageNo}）`);
        for (const line of String(f.text ?? '').trim().split(/\r?\n/)) lines.push(`> ${line}`);
        lines.push('');
      }
      for (const f of shots) {
        shotItems.push(f);
        lines.push(`![第 ${f.pageNo} 页截图](#frag-${shotItems.length})`, '');
        if (f.note) lines.push(`批注：${String(f.note).trim().replace(/\r?\n+/g, ' ')}（p.${f.pageNo}）`, '');
      }
    }
  }
  const header = [
    '---',
    `subject: ${JSON.stringify(subjectName)}`,
    `updated: ${localTime(new Date().toISOString())}`,
    'source: Eliac',
    `stars: ${starCount}`,
    `collected: ${fragCount}`,
    'tags: [Eliac, 学习笔记]',
    '---',
    '',
    `# ${subjectName} · 笔记`,
    '',
  ];
  return { markdown: `${[...header, ...lines].join('\n')}\n`, sections, shots: shotItems, empty: !lines.length };
}

async function openNotes(detail) {
  const dialog = $('#notes-dialog');
  const body = $('#notes-body');
  $('#notes-title').textContent = `${detail.subject.name} · 笔记`;
  body.textContent = '正在整理笔记…';
  if (!dialog.open) dialog.showModal();
  const { markdown, sections, shots, empty } = await buildNotesMarkdown(detail);
  state.notes = { subject: detail.subject, detail, markdown, sections, shots };
  // frontmatter 显示成 Obsidian 式「属性」块；与弹窗重复的一级标题不显示。复制和下载时原样保留。
  const { props, body: rest } = parseFrontmatter(markdown);
  const text = empty
    ? '> [!info] 还没有内容\n> 在阅读页点「☆ 标重点」标出重点页，或者往右侧碎片收集箱里放截图、AI 回答、随手记，这里就会自动汇总。'
    : rest.replace(/^\s*# .*\n/, '');
  // 用内置 Markdown 阅读器渲染（callout、公式、截图、左侧大纲），和「AI 整理」的笔记同一个样子。
  renderMdReader(body, text, shots, {
    科目: props.subject,
    重点页: Number(props.stars) ? `${props.stars} 页` : '',
    收集: Number(props.collected) ? `${props.collected} 条` : '',
    更新: props.updated,
    标签: props.tags,
  });
  linkPageCitations(body);
  buildOutline(body);
  body.scrollTop = 0;
}

// 导出时把 #frag-N 换成截图本身（data URL），离开 Eliac 也能看到图。
function notesMarkdownForExport() {
  const { markdown, shots = [] } = state.notes;
  return markdown.replace(/\]\(#frag-(\d+)\)/g, (all, n) => {
    const item = shots[Number(n) - 1];
    return item?.image ? `](${item.image})` : all;
  });
}

function downloadNotes() {
  if (!state.notes) return;
  const blob = new Blob([notesMarkdownForExport()], { type: 'text/markdown;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = `${state.notes.subject.name.replace(/[\\/:*?"<>|]/g, '_')}_笔记.md`;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function copyNotes() {
  if (!state.notes) return;
  try {
    await navigator.clipboard.writeText(notesMarkdownForExport());
    showToast('笔记已复制（Markdown）。');
  } catch {
    showToast('浏览器不让复制，用「下载 .md」吧。');
  }
}

// ---- 发送到 Obsidian：走 obsidian://new URI，正文先放剪贴板（&clipboard），避免长笔记塞进 URL 被截断。----
const OBSIDIAN_KEY = 'eliac.obsidian';
// 剪贴板不可用时退回 &content=，只在编码后不太长时用（Windows 协议调用对超长 URL 不可靠）。
const OBSIDIAN_URL_MAX = 8000;

function loadObsidianConfig() {
  try {
    const value = JSON.parse(localStorage.getItem(OBSIDIAN_KEY) ?? 'null');
    return value?.vault ? { vault: String(value.vault), folder: String(value.folder ?? '') } : null;
  } catch {
    return null;
  }
}

function saveObsidianConfig(config) {
  try {
    localStorage.setItem(OBSIDIAN_KEY, JSON.stringify(config));
  } catch {
    // 存不下就只在这次用。
  }
}

let pendingObsidianSend = null;

function openObsidianSettings(thenSend = null) {
  const config = loadObsidianConfig();
  $('#obsidian-vault').value = config?.vault ?? '';
  $('#obsidian-folder').value = config ? config.folder : 'Eliac';
  $('#obsidian-save').textContent = thenSend ? '保存并发送' : '保存';
  pendingObsidianSend = thenSend;
  $('#obsidian-dialog').showModal();
  $('#obsidian-vault').focus();
}

function obsidianFilePath(folder, name) {
  const safeName = String(name).replace(/[\\/:*?"<>|#^[\]]/g, '_').trim() || 'Eliac 笔记';
  const safeFolder = String(folder ?? '')
    .split(/[\\/]+/)
    .map((part) => part.replace(/[:*?"<>|#^[\]]/g, '_').trim())
    .filter((part) => part && part !== '.' && part !== '..')
    .join('/');
  return safeFolder ? `${safeFolder}/${safeName}` : safeName;
}

async function sendToObsidian(getMarkdown, fileName) {
  const config = loadObsidianConfig();
  if (!config) {
    openObsidianSettings(() => sendToObsidian(getMarkdown, fileName));
    return;
  }
  const markdown = getMarkdown();
  const params = [
    `vault=${encodeURIComponent(config.vault)}`,
    `file=${encodeURIComponent(obsidianFilePath(config.folder, fileName))}`,
    'overwrite=true',
  ];
  let viaClipboard = false;
  try {
    await navigator.clipboard.writeText(markdown);
    viaClipboard = true;
    params.push('clipboard=true');
  } catch {
    const encoded = encodeURIComponent(markdown);
    if (encoded.length > OBSIDIAN_URL_MAX) {
      showToast('浏览器不让用剪贴板，笔记又太长放不进链接；请用「下载 .md」再拖进 Obsidian。');
      return;
    }
    params.push(`content=${encoded}`);
  }
  const link = document.createElement('a');
  link.href = `obsidian://new?${params.join('&')}`;
  link.rel = 'noopener';
  document.body.append(link);
  link.click();
  link.remove();
  showToast(
    `已发给 Obsidian：${config.vault} / ${obsidianFilePath(config.folder, fileName)}.md` +
      `${viaClipboard ? '（正文也在剪贴板里）' : ''}。没反应？检查是否装了 Obsidian、仓库名是否一致（点 ⚙ 改）。`,
  );
}

function sendNotesToObsidian() {
  if (!state.notes) return;
  sendToObsidian(notesMarkdownForExport, `${state.notes.subject.name}_笔记`);
}

function sendComposedToObsidian() {
  if (!state.compose) return;
  sendToObsidian(composedMarkdownForExport, `${state.compose.subject.name}_${state.compose.suffix ?? '碎片笔记'}`);
}

// ---- 读文献（任务包 8）：结构导图 / 速读卡片 / 本节导读 / 术语 / 关联 ----

const PAPER_FIELD_LABEL = {
  question: '研究问题',
  method: '方法',
  data: '数据与实验设置',
  findings: '主要结论',
  limitations: '局限',
  use: '可以怎么用',
};

async function showPaper(material) {
  state.paper = {
    material,
    data: null,
    tab: 'card',
    activeNodeId: null,
    sortTerms: false,
    notePending: null,
    noteError: null,
    lastPage: 1,
    error: null,
  };
  document.body.classList.add('paper-mode');
  $('#paper-nav').hidden = false;
  $('#paper-nav-title').textContent = material.file_name;
  $('#ai-home').hidden = true;
  $('#paper-panel').hidden = false;
  $('#paper-panel-meta').textContent = '';
  await loadPaperData(material);
  await showMaterialPage(material, 1);
}

async function loadPaperData(material) {
  const paper = state.paper;
  if (!paper || paper.material.id !== material.id) return;
  const requestId = ++state.paperRequestId;
  try {
    const data = await apiJson(`/materials/${material.id}/paper`);
    if (!state.paper || state.paper !== paper || requestId !== state.paperRequestId) return;
    paper.data = data;
    paper.error = null;
  } catch (err) {
    if (!state.paper || state.paper !== paper || requestId !== state.paperRequestId) return;
    paper.error = err.message;
  }
  renderPaperOutline();
  renderPaperPanel();
}

function paperOutlineNodes() {
  return state.paper?.data?.outline ?? [];
}

function currentPaperSection() {
  const paper = state.paper;
  const nodes = paperOutlineNodes();
  if (!paper || !nodes.length) return null;
  const page =
    state.pageView.kind === 'material' && state.pageView.material.id === paper.material.id
      ? state.pageView.pageNo
      : paper.lastPage ?? 1;
  let current = nodes[0];
  for (const node of nodes) {
    if (node.page_no && Number(node.page_no) <= page) current = node;
  }
  return current;
}

function renderPaperOutline() {
  if (!state.paper) return;
  const box = $('#paper-outline');
  box.textContent = '';
  const data = state.paper.data;
  const nodes = paperOutlineNodes();
  if (!data) {
    box.append(hintLine(state.paper.error ? `文献信息加载失败：${state.paper.error}` : '正在读取文献信息…'));
    return;
  }
  if (!nodes.length) {
    box.append(hintLine('结构导图还没生成：点素材下方的「继续整理文献」。'));
    return;
  }
  const byParent = nodesByParent(nodes);
  const build = (parent) => {
    const ul = document.createElement('ul');
    for (const node of byParent.get(parent) ?? []) {
      const li = document.createElement('li');
      const row = document.createElement('div');
      row.className = `paper-node level-${node.level}`;
      if (state.paper.activeNodeId === node.id) row.classList.add('active');
      const title = document.createElement('span');
      title.className = 'paper-node-title';
      title.textContent = node.title;
      const page = document.createElement('span');
      page.className = 'paper-node-page';
      page.textContent = node.page_no ? `p.${node.page_no}` : '';
      row.append(title, page);
      row.addEventListener('click', () => jumpPaperTo(node));
      li.append(row);
      const children = byParent.get(node.id) ?? [];
      if (children.length) li.append(build(node.id));
      ul.append(li);
    }
    return ul;
  };
  box.append(build(null));
}

function jumpPaperTo(node) {
  if (!state.paper) return;
  state.paper.activeNodeId = node.id;
  state.paper.lastPage = node.page_no || state.paper.lastPage;
  renderPaperOutline();
  showMaterialPage(state.paper.material, node.page_no || 1);
}

function updatePaperActiveSection(pageNo) {
  const paper = state.paper;
  if (!paper) return;
  if (state.pageView.kind === 'material' && state.pageView.material.id === paper.material.id) {
    paper.lastPage = pageNo;
  }
  const section = currentPaperSection();
  const nextId = section?.id ?? null;
  if (paper.activeNodeId === nextId) return;
  paper.activeNodeId = nextId;
  renderPaperOutline();
  if (paper.tab === 'section' && !paper.notePending) renderPaperPanel();
}

function paperPageButton(pageNo) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'paper-page-link';
  btn.textContent = `p.${pageNo}`;
  btn.title = `跳到第 ${pageNo} 页`;
  btn.addEventListener('click', () => {
    if (state.paper) showMaterialPage(state.paper.material, pageNo);
  });
  return btn;
}

function setPaperTab(tab) {
  if (!state.paper) return;
  const data = state.paper.data;
  if (tab === 'related' && data && !data.has_learning_nodes) tab = 'card';
  state.paper.tab = tab;
  renderPaperPanel();
}

function renderPaperPanel() {
  const paper = state.paper;
  if (!paper) return;
  const data = paper.data;
  const meta = $('#paper-panel-meta');
  meta.textContent = '';
  const title = document.createElement('div');
  title.textContent = data?.title ?? paper.material.file_name;
  meta.append(title);
  const sub = [data?.authors, data?.year].filter(Boolean).join(' · ');
  if (sub) {
    const line = document.createElement('span');
    line.className = 'paper-panel-sub';
    line.textContent = sub;
    meta.append(line);
  }

  const relatedTab = document.querySelector('[data-paper-tab="related"]');
  relatedTab.hidden = Boolean(data) && !data.has_learning_nodes;
  let tab = paper.tab;
  if (tab === 'related' && relatedTab.hidden) {
    tab = 'card';
    paper.tab = tab;
  }
  document.querySelectorAll('[data-paper-tab]').forEach((el) => {
    const active = el.dataset.paperTab === tab;
    el.classList.toggle('active', active);
    el.setAttribute('aria-selected', String(active));
  });

  const body = $('#paper-tab-body');
  body.textContent = '';
  if (!data) {
    body.append(hintLine(paper.error ? `文献信息加载失败：${paper.error}` : '正在读取文献信息…'));
    return;
  }
  if (tab === 'card') renderPaperCard(body, data);
  else if (tab === 'section') renderPaperSection(body, data);
  else if (tab === 'terms') renderPaperTerms(body, data);
  else renderPaperRelated(body, data);
}

function renderPaperCard(body, data) {
  const card = data.card ?? {};
  if (!Object.keys(card).length) {
    body.append(hintLine('速读卡片还没生成。'));
    if (paperCanRetry()) body.append(paperRetryButton());
    return;
  }
  for (const [field, label] of Object.entries(PAPER_FIELD_LABEL)) {
    const entries = Array.isArray(card[field]) ? card[field] : [];
    if (!entries.length) continue;
    const group = document.createElement('div');
    group.className = 'paper-card-group';
    const heading = document.createElement('h3');
    heading.textContent = label;
    group.append(heading);
    for (const entry of entries) {
      const row = document.createElement('div');
      row.className = 'paper-card-item';
      const text = document.createElement('span');
      text.textContent = entry.text;
      row.append(text, ' ', paperPageButton(entry.page_no));
      group.append(row);
    }
    body.append(group);
  }
}

function renderPaperSection(body, data) {
  const section = currentPaperSection();
  if (!section) {
    body.append(hintLine('结构导图还没生成，暂时无法定位到节。'));
    return;
  }
  const head = document.createElement('div');
  head.className = 'paper-section-head';
  head.textContent = section.title;
  body.append(head);
  const note = data.section_notes?.[section.id];
  if (note) {
    const text = document.createElement('p');
    text.className = 'paper-section-note';
    text.textContent = note;
    body.append(text);
    body.append(hintLine('这一节的导读已缓存，再次打开不会再调用模型。'));
    return;
  }
  if (state.paper.notePending === section.id) {
    body.append(hintLine('正在生成这一节的中文导读…'));
    return;
  }
  body.append(hintLine('这一节还没有导读。'));
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.textContent = '生成本节导读';
  btn.addEventListener('click', () => generatePaperSection(section));
  body.append(btn);
  if (state.paper.noteError) body.append(hintLine(`生成失败：${state.paper.noteError}`));
}

async function generatePaperSection(section) {
  const paper = state.paper;
  if (!paper || paper.notePending) return;
  paper.notePending = section.id;
  paper.noteError = null;
  renderPaperPanel();
  try {
    const result = await apiJson(`/materials/${paper.material.id}/paper-section`, {
      method: 'POST',
      body: JSON.stringify({ node_id: section.id }),
    });
    if (state.paper !== paper) return;
    paper.data.section_notes = paper.data.section_notes ?? {};
    paper.data.section_notes[section.id] = result.note;
  } catch (err) {
    if (state.paper !== paper) return;
    paper.noteError = aiErrorText(err);
  } finally {
    if (state.paper === paper) {
      paper.notePending = null;
      renderPaperPanel();
    }
  }
}

function renderPaperTerms(body, data) {
  const terms = Array.isArray(data.terms) ? [...data.terms] : [];
  if (!terms.length) {
    body.append(hintLine('术语表还没生成。'));
    if (paperCanRetry()) body.append(paperRetryButton());
    return;
  }
  if (state.paper.sortTerms) terms.sort((a, b) => String(a.en).localeCompare(String(b.en), 'en'));
  const head = document.createElement('div');
  head.className = 'paper-terms-head';
  head.append(hintLine(`共 ${terms.length} 个术语`));
  const sort = document.createElement('button');
  sort.type = 'button';
  sort.className = 'ghost small';
  sort.textContent = state.paper.sortTerms ? '按原文顺序' : '按字母排序';
  sort.addEventListener('click', () => {
    if (!state.paper) return;
    state.paper.sortTerms = !state.paper.sortTerms;
    renderPaperPanel();
  });
  head.append(sort);
  body.append(head);
  for (const term of terms) {
    const row = document.createElement('div');
    row.className = 'paper-term-row';
    const line = document.createElement('div');
    const en = document.createElement('span');
    en.className = 'term-en';
    en.textContent = term.en;
    const zh = document.createElement('span');
    zh.className = 'term-zh';
    zh.textContent = term.zh;
    line.append(en, zh, ' ', paperPageButton(term.page_no));
    row.append(line);
    if (term.note) {
      const note = document.createElement('div');
      note.className = 'term-note';
      note.textContent = term.note;
      row.append(note);
    }
    body.append(row);
  }
}

function renderPaperRelated(body, data) {
  const related = Array.isArray(data.related) ? data.related : [];
  if (!data.has_learning_nodes) {
    body.append(hintLine('这个科目还没有学习导图，暂时无法比较。'));
    return;
  }
  if (!related.length) {
    body.append(hintLine('还没有匹配到学过的内容。'));
    if (paperCanRetry()) body.append(paperRetryButton());
    return;
  }
  for (const match of related) {
    const row = document.createElement('div');
    row.className = 'paper-related-row';
    const line = document.createElement('div');
    line.append('这篇文献用到了你学过的 ');
    const name = document.createElement('span');
    name.className = 'paper-related-node';
    name.textContent = `「${match.node_title}」`;
    line.append(name);
    if (match.page_no) {
      const page = document.createElement('span');
      page.className = 'paper-related-node-page';
      page.textContent = `（课件第 ${match.page_no} 页）`;
      line.append(page);
    }
    const concept = document.createElement('div');
    concept.className = 'paper-related-concept';
    concept.textContent = `论文里的概念：${match.concept}`;
    row.append(line, concept);
    row.addEventListener('click', async () => {
      const node = state.nodes.find((n) => n.id === match.node);
      if (!node) return;
      const material = state.detail?.materials.find(
        (m) => m.id === (node.material_id ?? node.created_by_material_id),
      );
      if (material && node.page_no) {
        await exitPaper();
        await showMaterialPage(material, node.page_no);
      }
    });
    body.append(row);
  }
}

function paperCanRetry() {
  return Boolean(state.paper && !state.detail?.subject?.is_demo && state.paper.material.status !== 'done');
}

function paperRetryButton() {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'ghost small';
  btn.textContent = '继续整理这份文献';
  btn.addEventListener('click', () => retryPaper(state.paper.material));
  return btn;
}

async function exitPaper() {
  if (!state.paper) return;
  state.paper = null;
  state.paperRequestId++;
  document.body.classList.remove('paper-mode');
  $('#paper-nav').hidden = true;
  $('#paper-panel').hidden = true;
  $('#paper-panel-meta').textContent = '';
  $('#ai-home').hidden = false;
  if (state.detail) renderMaterialGroups(state.detail);
  const learn = state.detail?.materials.find((m) => m.kind === 'learn');
  if (learn) {
    await showMaterialPage(learn, learn.page_from);
  }
}

// ---- 学习导图（任务包 5）：大纲树 / markmap / 跳页 ----

function nodesByParent(nodes) {
  const idSet = new Set(nodes.map((n) => n.id));
  const map = new Map();
  for (const node of nodes) {
    const parent = node.parent_id && idSet.has(node.parent_id) ? node.parent_id : null;
    if (!map.has(parent)) map.set(parent, []);
    map.get(parent).push(node);
  }
  // 章（根节点）按左栏素材顺序排，和素材列表对得上；同一素材内再按生成顺序。
  const rank = new Map((state.detail?.materials ?? []).map((m, i) => [m.id, i]));
  const materialRank = (n) => rank.get(n.created_by_material_id) ?? rank.size;
  for (const [parent, list] of map) {
    list.sort(
      (a, b) =>
        (parent === null
          ? materialRank(a) - materialRank(b)
          : Number(a.page_no ?? Infinity) - Number(b.page_no ?? Infinity)) ||
        Number(a.order_no ?? 0) - Number(b.order_no ?? 0) ||
        String(a.created_at ?? '').localeCompare(String(b.created_at ?? '')),
    );
  }
  return map;
}

// 同一父节点下、标题归一化后相同的节点只保留最早一条。
// 模型分批输出时「第 1 章」/「第一章」/全角数字会被当成不同标题，合并时建出重复的章。
const CN_DIGIT = { 零: 0, 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
function cnNumberText(text) {
  if (/^\d+$/.test(text)) return String(Number(text));
  let total = 0;
  let digit = 0;
  for (const ch of text) {
    if (ch === '十') {
      total += (digit || 1) * 10;
      digit = 0;
    } else if (ch === '百') {
      total += (digit || 1) * 100;
      digit = 0;
    } else if (ch in CN_DIGIT) {
      digit = CN_DIGIT[ch];
    }
  }
  return String(total + digit);
}

function topicKey(title) {
  return String(title ?? '')
    .normalize('NFKC')
    .replace(/[\u200b-\u200f\u2060\ufeff]/g, '')
    .toLowerCase()
    .replace(/^第\s*([0-9一二三四五六七八九十百]+)\s*([章节讲部])/, (all, num, unit) => `第${cnNumberText(num)}${unit}`)
    .replace(/^(chapter|lecture|unit|section)\s*\d+\s*/i, '')
    .replace(/^\s*\d+(?:[.．]\d+)*\s*/, '')
    .replace(/[\s\u3000]+/g, '');
}

function canonicalNodes(nodes) {
  const list = Array.isArray(nodes) ? nodes : [];
  const ordered = list
    .map((node, index) => ({ node, index }))
    .sort(
      (a, b) =>
        Number(a.node.level ?? 0) - Number(b.node.level ?? 0) ||
        Number(a.node.order_no ?? 0) - Number(b.node.order_no ?? 0) ||
        a.index - b.index,
    );
  const idMap = new Map();
  const seen = new Map();
  const kept = [];
  for (const { node } of ordered) {
    const parent = node.parent_id ? idMap.get(node.parent_id) ?? node.parent_id : null;
    // 只在同一份素材内去重：不同课件里同名的「Content of the lecture」是各自的节点。
    const key = `${parent ?? 'root'}|${node.created_by_material_id ?? ''}|${topicKey(node.title)}`;
    const hit = seen.get(key);
    if (hit) {
      idMap.set(node.id, hit);
      continue;
    }
    seen.set(key, node.id);
    kept.push(parent === node.parent_id ? node : { ...node, parent_id: parent });
  }
  return { nodes: kept, idMap };
}

function applyDetail(detail) {
  if (!detail) return null;
  const { nodes, idMap } = canonicalNodes(detail.mindmap_nodes);
  const examItems = (detail.exam_items ?? []).map((item) => {
    const mapped = item.matched_node_id ? idMap.get(item.matched_node_id) ?? item.matched_node_id : item.matched_node_id;
    return mapped === item.matched_node_id ? item : { ...item, matched_node_id: mapped };
  });
  state.detail = { ...detail, mindmap_nodes: nodes, exam_items: examItems };
  state.nodes = nodes;
  return state.detail;
}

// ---- 任务包 7：考试范围标记 / 只看考点 / 证据卡片 ----

const EXAM_LEVEL_RANK = { must: 3, likely: 2, key: 1 };
const EXAM_LEVEL_LABEL = { must: '必考', likely: '可能考', key: '重点' };
const EXAM_DOT = { must: '●', likely: '●', key: '●' };
const EXAM_EMOJI = { must: '🔴', likely: '🟠', key: '🔵' };

function examItems() {
  return state.detail?.exam_items ?? [];
}

function nodeMap() {
  return new Map(state.nodes.map((node) => [node.id, node]));
}

function examLevelByNode() {
  const map = new Map();
  for (const item of examItems()) {
    if (!item.matched_node_id) continue;
    const current = map.get(item.matched_node_id);
    if (!current || EXAM_LEVEL_RANK[item.level] > EXAM_LEVEL_RANK[current]) {
      map.set(item.matched_node_id, item.level);
    }
  }
  return map;
}

// 父节点统计的是整棵子树的考点数量（同一考点只算一次）。
function examCountByNode() {
  const nodes = nodeMap();
  const counts = new Map();
  for (const item of examItems()) {
    if (!item.matched_node_id) continue;
    let node = nodes.get(item.matched_node_id);
    const seen = new Set();
    while (node) {
      if (!seen.has(node.id)) {
        counts.set(node.id, (counts.get(node.id) ?? 0) + 1);
        seen.add(node.id);
      }
      node = node.parent_id ? nodes.get(node.parent_id) : null;
    }
  }
  return counts;
}

function examItemsForNode(nodeId) {
  return examItems().filter((item) => item.matched_node_id === nodeId);
}

function examMaterialOf(item) {
  return state.detail?.materials.find((m) => m.id === item.exam_material_id) ?? null;
}

function hideExamPopover() {
  $('#exam-popover').hidden = true;
}

function showExamPopover(node, anchor) {
  const pop = $('#exam-popover');
  const items = examItemsForNode(node.id);
  pop.textContent = '';
  const title = document.createElement('div');
  title.className = 'exam-pop-title';
  title.textContent = node.title;
  pop.append(title);
  for (const item of items) {
    const row = document.createElement('div');
    row.className = 'exam-pop-row';
    const level = document.createElement('span');
    level.className = `exam-pop-level ${item.level}`;
    level.textContent = EXAM_LEVEL_LABEL[item.level] ?? item.level;
    const topic = document.createElement('span');
    topic.textContent = item.topic;
    const evidence = document.createElement('div');
    evidence.className = 'exam-evidence';
    evidence.textContent = `“${item.evidence}”`;
    const source = document.createElement('button');
    source.type = 'button';
    source.className = 'exam-source-btn';
    const material = examMaterialOf(item);
    source.textContent = material ? `出自《${material.file_name}》第 ${item.page_no} 页` : `第 ${item.page_no} 页`;
    source.addEventListener('click', () => {
      hideExamPopover();
      if (material) location.hash = `#/read/${material.id}/${item.page_no}`;
    });
    row.append(level, topic, evidence, source);
    pop.append(row);
  }
  pop.hidden = false;
  const rect = anchor.getBoundingClientRect();
  const width = pop.offsetWidth;
  const left = Math.min(rect.left, window.innerWidth - width - 12);
  const top = Math.min(rect.bottom + 4, window.innerHeight - pop.offsetHeight - 12);
  pop.style.left = `${Math.max(12, left)}px`;
  pop.style.top = `${Math.max(12, top)}px`;
}

function setExamTab(tab) {
  state.examTab = tab;
  // 默认显示导图；标题旁的两个按钮打开考试范围 / 真题重点，再用「返回导图」回来。
  $('#back-to-outline').hidden = tab === 'outline';
  // 没有考试素材时不显示「考试范围」，避免点开一片空白。
  $('#open-exam-scope').hidden = !(state.detail?.materials ?? []).some((m) => m.kind === 'exam');
  $('#open-exam-scope').setAttribute('aria-pressed', String(tab === 'exam'));
  $('#open-exam-questions').setAttribute('aria-pressed', String(tab === 'questions'));
  $('#outline-tree').hidden = tab !== 'outline';
  $('#exam-scope').hidden = tab !== 'exam';
  $('#exam-questions').hidden = tab !== 'questions';
  $('#only-exam-wrap').hidden = tab !== 'outline';
  if (tab === 'exam') renderExamScope();
  else if (tab === 'questions') renderQuestionsTab();
  else renderOutlineTree();
}

function renderExamScope() {
  const box = $('#exam-scope');
  box.textContent = '';
  if (!state.detail) {
    box.append(hintLine('先选择或新建一个科目。'));
    return;
  }
  const items = examItems();
  if (!items.length) {
    box.append(hintLine('导入考试素材后，这里会按章节列出考试范围。'));
    return;
  }
  const nodes = nodeMap();
  const groups = new Map();
  const missing = [];
  for (const item of items) {
    const node = item.matched_node_id ? nodes.get(item.matched_node_id) : null;
    if (!node) {
      missing.push(item);
      continue;
    }
    let root = node;
    while (root.parent_id && nodes.has(root.parent_id)) root = nodes.get(root.parent_id);
    if (!groups.has(root.id)) groups.set(root.id, { root, items: [] });
    groups.get(root.id).items.push(item);
  }
  const ordered = [...groups.values()].sort(
    (a, b) => Number(a.root.order_no ?? 0) - Number(b.root.order_no ?? 0),
  );
  for (const group of ordered) {
    const section = document.createElement('div');
    section.className = 'exam-group';
    const heading = document.createElement('div');
    heading.className = 'exam-group-title';
    heading.textContent = group.root.title;
    section.append(heading);
    for (const item of group.items) section.append(examTopicRow(item, nodes.get(item.matched_node_id)));
    box.append(section);
  }
  const section = document.createElement('div');
  section.className = 'exam-group';
  const heading = document.createElement('div');
  heading.className = 'exam-group-title';
  heading.textContent = '学习资料里没找到';
  section.append(heading);
  if (!missing.length) section.append(hintLine('没有未匹配的考点。'));
  else for (const item of missing) section.append(examTopicRow(item, null));
  box.append(section);
}

// ---- 任务包 17：真题反推考点 + 考前重点档案 ----
// 题目和分析结果按科目存在本机 localStorage；分析走后端，失败时退回本地关键词匹配，保证一定有结果。

// 和 backend/demo-questions.mjs 的 DEMO_EXAM_QUESTIONS 一字不差：后端据此直接返回写定结果。
const DEMO_EXAM_QUESTIONS = [
  '用高斯消元法解方程组：x + y + z = 6，x + 2y + z = 8，2x + y + z = 9。',
  '判断方程组 x + y = 2，2x + 2y = 5 有没有解，并说明理由。',
  '写出方程组 x + y + z = 3，y − z = 1 的全部解，并用向量表示。',
  '求矩阵 A = [[2, 1], [1, 2]] 的特征值和对应的特征向量。',
  '判断矩阵 B = [[5, 1], [0, 2]] 能否对角化，并说明理由。',
  '求矩阵 C = [[1, 2], [3, 4]] 的行列式。',
  '把 f(x) = x 在 [−π, π] 上展开成傅里叶级数。',
];
const EQ_MAX = 20;

function eqStoreKey(subjectId) {
  return `eliac.examq.${subjectId}`;
}

function loadEqState(subjectId) {
  try {
    const value = JSON.parse(localStorage.getItem(eqStoreKey(subjectId)) ?? 'null');
    return value && typeof value === 'object' ? value : null;
  } catch {
    return null;
  }
}

function saveEqState(subjectId, value) {
  try {
    localStorage.setItem(eqStoreKey(subjectId), JSON.stringify(value));
  } catch {
    // 存储不可用：本次会话仍可用，只是刷新后不保留
  }
}

function parseQuestions(text) {
  return String(text ?? '')
    .split(/\n+/)
    .map((line) => line.trim())
    .filter(Boolean);
}

function updateEqCount() {
  const n = parseQuestions($('#eq-input').value).length;
  $('#eq-count').textContent = n ? `${n} 题${n > EQ_MAX ? `（一次最多分析 ${EQ_MAX} 题）` : ''}` : '';
}

function renderQuestionsTab() {
  const subject = state.detail?.subject;
  if (!subject) return;
  const saved = loadEqState(subject.id);
  const input = $('#eq-input');
  if (input.dataset.subject !== subject.id) {
    input.dataset.subject = subject.id;
    input.value = saved?.text ?? (subject.is_demo ? DEMO_EXAM_QUESTIONS.join('\n') : '');
    $('#eq-status').textContent = saved?.hint ?? (subject.is_demo ? '示例科目预置了 6 道自编模拟题（去标识化），直接点「分析考题重点」。' : '');
  }
  updateEqCount();
  state.eq = saved?.result ? saved : null;
  renderEqResult();
}

function learnMaterials() {
  return (state.detail?.materials ?? []).filter((m) => m.kind === 'learn');
}

function materialById(id) {
  return state.detail?.materials.find((m) => m.id === id) ?? null;
}

// 本地兜底：题目和课件页按「汉字二元组 + 英文 / 数字词」做重合度打分，取最高的页，再挂到这一页所在的导图节点。
function textGrams(text) {
  const grams = new Set();
  const clean = String(text ?? '').normalize('NFKC').toLowerCase();
  const han = clean.replace(/[^一-鿿]+/g, ' ').split(' ').filter(Boolean);
  for (const run of han) for (let i = 0; i < run.length - 1; i++) grams.add(run.slice(i, i + 2));
  for (const word of clean.match(/[a-z]{3,}|\d+/g) ?? []) grams.add(word);
  return grams;
}

const EQ_STOP = new Set(['求出', '说明', '证明', '判断', '设为', '已知', '矩阵', '利用', '并说', '对应', '是否', '能否', '一般']);

async function localAnalyze(questions) {
  const pages = [];
  for (const material of learnMaterials()) {
    const nos = [];
    for (let n = material.page_from ?? 1; n <= (material.page_to ?? 0); n++) nos.push(n);
    for (let i = 0; i < nos.length; i += 6) {
      const batch = await Promise.all(nos.slice(i, i + 6).map((n) => ensurePageText(material.id, n)));
      batch.forEach((text, j) => {
        if (text) pages.push({ material, page_no: nos[i + j], grams: textGrams(text) });
      });
    }
  }
  const nodes = state.nodes.filter((n) => n.page_no);
  return questions.map((text, index) => {
    const q = [...textGrams(text)].filter((g) => !EQ_STOP.has(g));
    let best = null;
    for (const page of pages) {
      let score = 0;
      for (const g of q) if (page.grams.has(g)) score += g.length > 2 ? 2 : 1;
      if (!best || score > best.score) best = { ...page, score };
    }
    if (!best || best.score < 3) {
      return { q: index + 1, text, point: '（本地匹配没找到）', node_id: null, pages: [], why: '学习素材里没找到明显相同的词' };
    }
    const node = nodes
      .filter((n) => (n.material_id ?? n.created_by_material_id) === best.material.id && n.page_no <= best.page_no)
      .sort((a, b) => b.page_no - a.page_no || Number(b.level) - Number(a.level))[0] ?? null;
    return {
      q: index + 1,
      text,
      point: node ? node.title.replace(/^[\d.]+\s*/, '') : `《${best.material.file_name}》第 ${best.page_no} 页`,
      node_id: node?.id ?? null,
      pages: [{ material_id: best.material.id, page_no: best.page_no }],
      why: `关键词重合 ${best.score} 处（本地匹配，未经 AI）`,
    };
  });
}

async function analyzeQuestions() {
  const subject = state.detail?.subject;
  if (!subject) return;
  const text = $('#eq-input').value;
  const questions = parseQuestions(text);
  if (!questions.length) {
    $('#eq-status').textContent = '先把题目贴进上面的框里，一行一题。';
    return;
  }
  if (!learnMaterials().length) {
    $('#eq-status').textContent = '这个科目还没有学习素材，先导入课件，才能定位出处。';
    return;
  }
  const list = questions.slice(0, EQ_MAX);
  const btn = $('#eq-analyze');
  btn.disabled = true;
  btn.textContent = '分析中…';
  $('#eq-status').textContent = 'AI 正在逐题对照导图和课件，通常 20–40 秒…';
  let result = null;
  let hint;
  try {
    const data = await apiJson(`/subjects/${subject.id}/exam-questions/analyze`, {
      method: 'POST',
      body: JSON.stringify({ questions: list }),
    });
    result = data.questions;
    hint = data.demo ? '示例题的分析是提前写好的，不调用 AI；点出处可以跳到课件原页核对。' : 'AI 已逐题定位到导图和课件页，点出处可以跳过去核对。';
  } catch (err) {
    hint = `AI 分析暂时用不了（${aiErrorText(err)}），先用本地关键词匹配给出结果，准确度较低。`;
  }
  try {
    if (!result) result = await localAnalyze(list);
  } catch (err) {
    hint = `分析失败：${err.message ?? err}`;
  } finally {
    btn.disabled = false;
    btn.textContent = '分析考题重点';
  }
  if (questions.length > EQ_MAX) hint += ` 只分析了前 ${EQ_MAX} 题。`;
  $('#eq-status').textContent = hint;
  if (!result) return;
  state.eq = { text, result, hint, at: new Date().toISOString() };
  saveEqState(subject.id, state.eq);
  renderEqResult();
  guideDone('exam');
}

// 重点复习清单：按导图节点归并，命中题数多的排前面；考试范围里也标了必考 / 可能考的再加权。
function eqChecklist(result) {
  const nodes = nodeMap();
  const levels = examLevelByNode();
  const groups = new Map();
  const missing = [];
  for (const row of result) {
    const node = row.node_id ? nodes.get(row.node_id) : null;
    if (!node) {
      missing.push(row);
      continue;
    }
    if (!groups.has(node.id)) groups.set(node.id, { node, rows: [], pages: new Map(), level: levels.get(node.id) ?? null });
    const group = groups.get(node.id);
    group.rows.push(row);
    for (const p of row.pages ?? []) group.pages.set(`${p.material_id}:${p.page_no}`, p);
  }
  const rank = (g) => g.rows.length * 10 + (EXAM_LEVEL_RANK[g.level] ?? 0) * 4;
  const list = [...groups.values()].sort((a, b) => rank(b) - rank(a) || Number(a.node.order_no ?? 0) - Number(b.node.order_no ?? 0));
  for (const g of list) {
    g.priority = g.rows.length >= 2 || g.level === 'must' ? 'high' : g.level ? 'mid' : 'normal';
    // 标签说清楚为什么排在前面：考了 2 次以上才叫「高频」，只考 1 次但考纲写了必考就写「考纲必考」。
    g.label = g.rows.length >= 2 ? '高频' : g.level === 'must' ? '考纲必考' : g.level ? '考纲提到' : '考过';
    g.pages = [...g.pages.values()].sort((a, b) => a.page_no - b.page_no);
  }
  return { list, missing };
}

function sourceButton(page) {
  const material = materialById(page.material_id);
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'eq-src';
  btn.textContent = `p.${page.page_no}`;
  btn.title = material ? `跳到《${material.file_name}》第 ${page.page_no} 页` : `第 ${page.page_no} 页`;
  btn.addEventListener('click', () => {
    location.hash = `#/read/${page.material_id}/${page.page_no}`;
  });
  return btn;
}

function nodeButton(node) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'eq-node';
  btn.textContent = node.title;
  btn.title = '跳到导图节点对应的课件页';
  btn.addEventListener('click', () => jumpToNode(node));
  return btn;
}

function renderEqResult() {
  const box = $('#eq-result');
  box.textContent = '';
  $('#eq-archive').disabled = !state.eq?.result?.length;
  if (!state.eq?.result?.length) return;
  const nodes = nodeMap();
  const { list, missing } = eqChecklist(state.eq.result);

  const check = document.createElement('section');
  check.className = 'eq-section';
  const h1 = document.createElement('h3');
  h1.textContent = `重点复习清单（${list.length} 个考点）`;
  check.append(h1);
  if (!list.length) check.append(hintLine('没有题目对上导图节点。'));
  const ol = document.createElement('ol');
  ol.className = 'eq-checklist';
  for (const g of list) {
    const li = document.createElement('li');
    li.className = `eq-check ${g.priority}`;
    const tag = document.createElement('span');
    tag.className = `eq-pri ${g.priority}`;
    tag.textContent = g.label;
    const hits = document.createElement('span');
    hits.className = 'eq-hits';
    hits.textContent = `${g.rows.length} 题 · ${g.rows.map((r) => `Q${r.q}`).join(' ')}`;
    li.append(tag, nodeButton(g.node), hits);
    if (g.level) {
      const lv = document.createElement('span');
      lv.className = `exam-pop-level ${g.level}`;
      lv.textContent = EXAM_LEVEL_LABEL[g.level];
      li.append(lv);
    }
    const srcs = document.createElement('span');
    srcs.className = 'eq-srcs';
    g.pages.forEach((p) => srcs.append(sourceButton(p)));
    li.append(srcs);
    ol.append(li);
  }
  check.append(ol);
  if (missing.length) {
    const miss = document.createElement('p');
    miss.className = 'eq-missing';
    miss.textContent = `学习资料里没找到：${missing.map((r) => `Q${r.q}`).join('、')}（需要另找资料复习）`;
    check.append(miss);
  }
  box.append(check);

  const per = document.createElement('section');
  per.className = 'eq-section';
  const h2 = document.createElement('h3');
  h2.textContent = '逐题考点';
  per.append(h2);
  for (const row of state.eq.result) {
    const card = document.createElement('div');
    card.className = `eq-card${row.node_id ? '' : ' none'}`;
    const q = document.createElement('div');
    q.className = 'eq-q';
    q.textContent = `Q${row.q}　${row.text}`;
    const point = document.createElement('div');
    point.className = 'eq-point';
    const label = document.createElement('span');
    label.className = 'eq-label-chip';
    label.textContent = '核心考点';
    point.append(label, document.createTextNode(` ${row.point}`));
    const where = document.createElement('div');
    where.className = 'eq-where';
    const node = row.node_id ? nodes.get(row.node_id) : null;
    if (node || row.pages?.length) {
      where.append('出处：');
      if (node) where.append(nodeButton(node));
      for (const p of row.pages ?? []) {
        const material = materialById(p.material_id);
        const btn = sourceButton(p);
        btn.textContent = material ? `《${material.file_name}》p.${p.page_no}` : `p.${p.page_no}`;
        where.append(btn);
      }
    } else where.append('学习资料里没找到');
    card.append(q, point, where);
    if (row.why) {
      const why = document.createElement('div');
      why.className = 'eq-why';
      why.textContent = row.why;
      card.append(why);
    }
    per.append(card);
  }
  box.append(per);
}

// absolute=true 用于导出 / 复制：链接写成完整网址，离开 Eliac 打开 .md 也能点回原页。
function archiveMarkdown({ absolute = false } = {}) {
  const subject = state.detail.subject;
  const nodes = nodeMap();
  const { list, missing } = eqChecklist(state.eq.result);
  const base = absolute ? `${location.origin}${location.pathname}` : '';
  const oneMaterial = learnMaterials().length <= 1;
  // 同一素材的页码合在一起写：《讲义》p.4、p.6；科目只有一份学习素材时连书名也省掉。
  const link = (pages) => {
    const groups = new Map();
    for (const p of pages) {
      if (!groups.has(p.material_id)) groups.set(p.material_id, []);
      groups.get(p.material_id).push(p);
    }
    return [...groups.entries()]
      .map(([id, list]) => {
        const material = materialById(id);
        const name = !oneMaterial && material ? `《${material.file_name}》` : '';
        return name + list.map((p) => `[p.${p.page_no}](${base}#/read/${id}/${p.page_no})`).join('、');
      })
      .join('；');
  };
  const date = new Date(state.eq.at ?? Date.now()).toLocaleDateString('zh-CN');
  const lines = [`# ${subject.name} · 考前重点档案`, '', `> ${date} 由 Eliac 根据 ${state.eq.result.length} 道题目生成。点页码可以跳回课件原页。`, ''];
  lines.push('## 一、重点复习清单', '');
  list.forEach((g, i) => {
    const level = g.level ? ` · 考试范围标为「${EXAM_LEVEL_LABEL[g.level]}」` : '';
    lines.push(`${i + 1}. **${g.node.title}**（${g.label} · ${g.rows.length} 题：${g.rows.map((r) => `Q${r.q}`).join('、')}${level}）${g.pages.length ? ` — ${link(g.pages)}` : ''}`);
  });
  if (!list.length) lines.push('（没有题目对上导图节点）');
  lines.push('', '## 二、逐题考点', '');
  for (const row of state.eq.result) {
    const node = row.node_id ? nodes.get(row.node_id) : null;
    lines.push(`### Q${row.q}`, '', `> ${row.text}`, '', `- **核心考点**：${row.point}`);
    lines.push(`- **出处**：${node ? `${node.title}` : '学习资料里没找到'}${row.pages?.length ? ` — ${link(row.pages)}` : ''}`);
    if (row.why) lines.push(`- **说明**：${row.why}`);
    lines.push('');
  }
  lines.push('## 三、学习资料里没找到', '');
  if (missing.length) missing.forEach((r) => lines.push(`- Q${r.q}：${r.text}`));
  else lines.push('- 全部题目都在学习资料里找到了出处。');
  const scope = examItems();
  if (scope.length) {
    lines.push('', '## 四、考试范围里的标注（对照用）', '');
    for (const item of scope) {
      const node = item.matched_node_id ? nodes.get(item.matched_node_id) : null;
      lines.push(`- ${EXAM_EMOJI[item.level] ?? ''} ${EXAM_LEVEL_LABEL[item.level] ?? item.level}：${item.topic}${node ? `（${node.title}）` : '（学习资料里没找到）'}`);
    }
  }
  lines.push('', '## 五、考前自测', '');
  list.slice(0, 6).forEach((g) => lines.push(`- [ ] 不看书，讲清楚「${g.node.title.replace(/^[\d.]+\s*/, '')}」，并做一遍 ${g.rows.map((r) => `Q${r.q}`).join('、')}`));
  return lines.join('\n');
}

function openArchive() {
  if (!state.eq?.result?.length || !state.detail) return;
  const subject = state.detail.subject;
  const markdown = archiveMarkdown();
  state.compose = { markdown, items: [], subject, suffix: '考前重点档案', exportText: archiveMarkdown({ absolute: true }) };
  $('#compose-title').textContent = `${subject.name} · 考前重点档案`;
  $('#compose-hint').textContent = '按真题命中次数和考试范围标注排好；点页码跳回课件，「导出 .md」可以打印或放进笔记软件。';
  renderMdReader($('#compose-body'), markdown, []);
  $('#compose-dialog').showModal();
  $('#compose-body').scrollTop = 0;
}

function showLoadError(box, err, what, retry) {
  box.textContent = '';
  const wrap = document.createElement('div');
  wrap.className = 'load-error';
  const msg = document.createElement('p');
  const raw = String(err?.message ?? err);
  msg.textContent = /HTTP 40[34]/.test(raw)
    ? `${what}不存在，或者不能访问。`
    : `${what}暂时没有加载出来（${aiErrorText(err)}）。点「重试」再读一次。`;
  const again = document.createElement('button');
  again.type = 'button';
  again.textContent = '重试';
  again.addEventListener('click', retry);
  const home = document.createElement('a');
  home.href = '#/';
  home.className = 'ghost-link';
  home.textContent = '回书架';
  wrap.append(msg, again);
  if (parseRoute().name !== 'shelf') wrap.append(' ', home);
  box.append(wrap);
}

function hintLine(text) {
  const p = document.createElement('p');
  p.className = 'hint';
  p.textContent = text;
  return p;
}

function examTopicRow(item, node) {
  const row = document.createElement('div');
  row.className = 'exam-topic';
  const badge = document.createElement('span');
  badge.className = `exam-badge ${item.level}`;
  badge.textContent = EXAM_DOT[item.level] ?? '●';
  badge.title = EXAM_LEVEL_LABEL[item.level] ?? item.level;
  const name = document.createElement('span');
  name.className = 'exam-topic-name';
  name.textContent = item.topic;
  const source = document.createElement('span');
  source.className = 'exam-source';
  source.textContent = `第 ${item.page_no} 页`;
  row.append(badge, name, source);
  row.addEventListener('click', () => {
    if (node) jumpToNode(node);
    else {
      const material = examMaterialOf(item);
      if (material) location.hash = `#/read/${material.id}/${item.page_no}`;
    }
  });
  return row;
}

function renderOutlineTree() {
  const box = $('#outline-tree');
  box.textContent = '';
  if (!state.detail) {
    box.append(hintLine('先选择或新建一个科目。'));
    return;
  }
  if (!state.nodes.length) {
    box.append(hintLine('还没有学习导图：导入学习素材后会自动生成。'));
    return;
  }
  const byParent = nodesByParent(state.nodes);
  const levels = examLevelByNode();
  const counts = examCountByNode();
  const visible = new Set();
  if (state.onlyExam) {
    const nodes = nodeMap();
    for (const id of levels.keys()) {
      let node = nodes.get(id);
      while (node) {
        visible.add(node.id);
        node = node.parent_id ? nodes.get(node.parent_id) : null;
      }
    }
  }
  if (state.onlyExam && !visible.size) {
    box.append(hintLine('当前科目还没有匹配到导图的考点。'));
    return;
  }
  let chapterIndex = 0;
  const countDescendants = (id) =>
    (byParent.get(id) ?? []).reduce((sum, child) => sum + 1 + countDescendants(child.id), 0);
  const build = (parent, depth) => {
    const ul = document.createElement('ul');
    for (const node of byParent.get(parent) ?? []) {
      if (state.onlyExam && !visible.has(node.id)) continue;
      const li = document.createElement('li');
      const hasChildren = (byParent.get(node.id) ?? []).length > 0;
      const expanded = state.onlyExam
        ? true
        : node.level === 1 ? !state.collapsed.has(node.id) : state.expanded.has(node.id);

      const row = document.createElement('div');
      row.className = `outline-node level-${node.level}`;
      row.dataset.id = node.id;
      if (state.activeNodeId === node.id) row.classList.add('active');
      if (state.recentNodeIds.has(node.id)) row.classList.add('recent');

      li.className = depth === 0 ? 'outline-chapter' : '';
      if (hasChildren && expanded) li.classList.add('open');

      const caret = document.createElement('button');
      caret.type = 'button';
      caret.className = hasChildren ? 'caret' : 'caret leaf';
      caret.textContent = hasChildren ? '›' : '';
      caret.setAttribute('aria-label', expanded ? '收起' : '展开');
      if (hasChildren) {
        caret.addEventListener('click', (event) => {
          event.stopPropagation();
          if (node.level === 1) {
            if (state.collapsed.has(node.id)) state.collapsed.delete(node.id);
            else state.collapsed.add(node.id);
          } else if (state.expanded.has(node.id)) state.expanded.delete(node.id);
          else state.expanded.add(node.id);
          renderOutlineTree();
        });
      } else {
        caret.disabled = true;
      }

      const title = document.createElement('span');
      title.className = 'node-title';
      title.textContent = node.title;
      const page = document.createElement('span');
      page.className = 'node-page';
      page.textContent = node.page_no ? `p.${node.page_no}` : '';

      if (depth === 0) {
        // 章：编号做成主题色圆标，标题去掉重复的「2. 」；收起时显示下面有多少条。
        const numMatch = String(node.title).match(
          /^\s*(?:第\s*([0-9一二三四五六七八九十百]+)\s*[章讲部][\s:：.、]*|(\d+)[.．、:：\s]\s*)(.+)$/,
        );
        const no = document.createElement('span');
        no.className = 'chapter-no';
        no.textContent = numMatch ? (numMatch[2] ?? cnNumberText(numMatch[1])) : String(chapterIndex + 1);
        if (numMatch) title.textContent = numMatch[3];
        chapterIndex += 1;
        row.append(caret, no, title);
        if (hasChildren && !expanded) {
          const total = document.createElement('span');
          total.className = 'chapter-total';
          total.textContent = `${countDescendants(node.id)} 项`;
          row.append(total);
        }
      } else {
        row.append(caret, title);
      }
      const level = levels.get(node.id);
      if (level) {
        const badge = document.createElement('button');
        badge.type = 'button';
        badge.className = `exam-badge ${level}`;
        badge.textContent = EXAM_DOT[level] ?? '●';
        badge.title = `${EXAM_LEVEL_LABEL[level] ?? level} · 点开看证据`;
        badge.setAttribute('aria-label', `考点：${EXAM_LEVEL_LABEL[level] ?? level}`);
        badge.addEventListener('click', (event) => {
          event.stopPropagation();
          showExamPopover(node, badge);
        });
        row.append(badge);
      }
      const count = counts.get(node.id);
      if (count) {
        const tag = document.createElement('span');
        tag.className = 'exam-count';
        tag.textContent = `含 ${count} 个考点`;
        row.append(tag);
      }
      row.append(page);
      row.addEventListener('click', () => jumpToNode(node));
      li.append(row);
      if (hasChildren && expanded) li.append(build(node.id, depth + 1));
      ul.append(li);
    }
    return ul;
  };
  box.append(build(null, 0));
}

function escapeMindmapText(text) {
  return String(text ?? '')
    .replace(/[\[\]]/g, ' ')
    .replace(/[()]/g, ' ')
    .replace(/[#*_`]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function mindmapMarkdown() {
  const byParent = nodesByParent(state.nodes);
  const levels = examLevelByNode();
  const counts = examCountByNode();
  const lines = [`# ${escapeMindmapText(state.detail?.subject?.name ?? '学习导图')}`];
  const walk = (parent, depth) => {
    for (const node of byParent.get(parent) ?? []) {
      const page = node.page_no ? ` （p.${node.page_no}）` : '';
      const level = levels.get(node.id);
      const marker = level ? `${EXAM_EMOJI[level]} ` : '';
      const count = counts.get(node.id) ?? 0;
      const hasChildren = (byParent.get(node.id)?.length ?? 0) > 0;
      const countText = hasChildren && count ? `（含 ${count} 个考点）` : '';
      lines.push(`${'  '.repeat(depth)}- [${marker}${escapeMindmapText(node.title)}](#node-${node.id})${page}${countText}`);
      walk(node.id, depth + 1);
    }
  };
  walk(null, 0);
  return lines.join('\n');
}

function renderMindmap() {
  const hint = $('#mindmap-hint');
  const svg = $('#mindmap-svg');
  if (!window.markmap?.Markmap || !window.markmap?.Transformer) {
    hint.hidden = false;
    hint.textContent = '导图库没有加载成功，大纲视图仍可使用。';
    return;
  }
  if (!state.nodes.length) {
    hint.hidden = false;
    hint.textContent = '还没有导图节点：先导入学习素材，或在素材右侧点「整理导图」。';
    return;
  }
  hint.hidden = true;
  if (state.mindmap) {
    state.mindmap.destroy();
    state.mindmap = null;
  }
  svg.innerHTML = '';
  try {
    const transformer = new window.markmap.Transformer();
    const { root } = transformer.transform(mindmapMarkdown());
    // 窄屏上导图是按宽度缩放的：节点越宽字越小。把节点文字折成窄列，整棵树变高变窄，字号才看得清。
    const narrow = window.innerWidth < 600;
    state.mindmap = window.markmap.Markmap.create(svg, { duration: 200, maxWidth: narrow ? 110 : 240 }, root);
    state.mindmap.fit?.();
  } catch (err) {
    hint.hidden = false;
    hint.textContent = `导图渲染失败：${err.message}`;
  }
}

function setView(view) {
  state.view = view;
  const mindmap = view === 'mindmap';
  $('#view-toggle').textContent = mindmap ? '回到本页' : '导图视图';
  $('#page-view').hidden = mindmap;
  $('#mindmap-stage').hidden = !mindmap;
  const glossary = $('#page-glossary');
  if (glossary) glossary.hidden = mindmap;
  document.querySelector('.read-main')?.classList.toggle('mindmap-on', mindmap);
  resetShot();
  const shotBtn = $('#shot-btn');
  if (shotBtn) shotBtn.disabled = mindmap;
  if (mindmap) renderMindmap();
}

async function jumpToNode(node) {
  guideDone('map');
  state.activeNodeId = node.id;
  renderOutlineTree();
  const material = state.detail?.materials.find(
    (m) => m.id === (node.material_id ?? node.created_by_material_id),
  );
  if (!material || !node.page_no) {
    showToast(`「${node.title}」没有可跳转的页码。`);
    return;
  }
  location.hash = `#/read/${material.id}/${node.page_no}`;
}

function flashNodes(ids) {
  if (!ids?.length) return;
  for (const id of ids) state.recentNodeIds.add(id);
  renderOutlineTree();
  setTimeout(() => {
    for (const id of ids) state.recentNodeIds.delete(id);
    renderOutlineTree();
  }, 3200);
}

async function requestOutline(material, from, to) {
  let lastError = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      return await apiJson(`/materials/${material.id}/outline`, {
        method: 'POST',
        body: JSON.stringify({ from, to }),
      });
    } catch (err) {
      lastError = err;
      if (!/llm_timeout|HTTP 504|HTTP 503/.test(err.message)) break;
    }
  }
  throw lastError;
}

// 上游变慢时 6 页一批会超时；自动二分到 2 页，正常时仍按 6 页走。
async function outlineRange(material, from, to) {
  try {
    return await requestOutline(material, from, to);
  } catch (err) {
    const transient = /llm_timeout|HTTP 504|HTTP 503/.test(err.message);
    if (!transient || to - from + 1 <= 2) throw err;
    const mid = Math.floor((from + to) / 2);
    const left = await outlineRange(material, from, mid);
    const right = await outlineRange(material, mid + 1, to);
    return { items: [...(left.items ?? []), ...(right.items ?? [])] };
  }
}

async function runOutlinePipeline(material, from, to, onProgress) {
  const batches = [];
  for (let start = from; start <= to; start += 6) {
    batches.push({ from: start, to: Math.min(start + 5, to) });
  }
  const seen = new Set();
  const items = [];
  for (let i = 0; i < batches.length; i++) {
    onProgress(`正在整理目录 ${i + 1} / ${batches.length} 批`);
    const result = await outlineRange(material, batches[i].from, batches[i].to);
    for (const item of result?.items ?? []) {
      const key = `${item.level}|${item.title}|${item.page_no}`;
      if (seen.has(key)) continue;
      seen.add(key);
      items.push(item);
    }
  }
  if (!items.length) throw new Error('目录整理没有返回条目');
  // 合并是确定性的：按 30 条一批提交，后一批能看到前一批新建的节点。
  const chunks = [];
  for (let i = 0; i < items.length; i += 30) chunks.push(items.slice(i, i + 30));
  const merged = { created: [], attached: [] };
  for (let i = 0; i < chunks.length; i++) {
    onProgress(`正在合并进导图 ${i + 1} / ${chunks.length}`);
    const result = await apiJson(`/materials/${material.id}/merge`, {
      method: 'POST',
      body: JSON.stringify({ items: chunks[i] }),
    });
    merged.created.push(...(result.created ?? []));
    merged.attached.push(...(result.attached ?? []));
  }
  return { batches: batches.length, merged, items: items.length };
}

async function requestExamBatch(material, from, to) {
  let lastError = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      return await apiJson(`/materials/${material.id}/exam-extract`, {
        method: 'POST',
        body: JSON.stringify({ from, to }),
      });
    } catch (err) {
      lastError = err;
      if (!/llm_timeout|HTTP 504|HTTP 503/.test(err.message)) break;
    }
  }
  throw lastError;
}

async function examRange(material, from, to) {
  try {
    return await requestExamBatch(material, from, to);
  } catch (err) {
    const transient = /llm_timeout|HTTP 504|HTTP 503/.test(err.message);
    if (!transient || to - from + 1 <= 2) throw err;
    const mid = Math.floor((from + to) / 2);
    const left = await examRange(material, from, mid);
    const right = await examRange(material, mid + 1, to);
    return { items: [...(left.items ?? []), ...(right.items ?? [])] };
  }
}

async function runExamPipeline(material, from, to, onProgress) {
  const batches = [];
  for (let start = from; start <= to; start += 6) {
    batches.push({ from: start, to: Math.min(start + 5, to) });
  }
  const seen = new Set();
  const items = [];
  for (let i = 0; i < batches.length; i++) {
    onProgress(`正在提取考试范围 ${i + 1} / ${batches.length} 批`);
    const result = await examRange(material, batches[i].from, batches[i].to);
    for (const item of result?.items ?? []) {
      const key = `${item.level}|${item.topic}|${item.page_no}`;
      if (seen.has(key)) continue;
      seen.add(key);
      items.push(item);
    }
  }
  if (!items.length) throw new Error('没有从这份素材里提取到考试范围');
  onProgress('正在匹配到学习导图…');
  const matched = await apiJson(`/materials/${material.id}/exam-match`, {
    method: 'POST',
    body: JSON.stringify({ items }),
  });
  return { items: matched.items ?? [], matched: matched.matched ?? 0, unmatched: matched.unmatched ?? 0 };
}

// 任务包 21：导入时 AI 没跑完（次数用完、超时等）的学习 / 考试素材，在科目页补整理。
async function retryMaterialPipeline(material, button) {
  if (busyMaterials.has(material.id)) return;
  busyMaterials.add(material.id);
  const isExam = material.kind === 'exam';
  const label = button.textContent;
  button.disabled = true;
  const from = material.page_from ?? 1;
  const to = material.page_to ?? from + (material.page_count ?? 1) - 1;
  const progress = (text) => { button.textContent = text; };
  let created = [];
  try {
    if (isExam) {
      const result = await runExamPipeline(material, from, to, progress);
      showToast(`《${material.file_name}》提取到 ${result.items.length} 个考点，匹配导图 ${result.matched} 个。`);
    } else {
      const result = await runOutlinePipeline(material, from, to, progress);
      created = result.merged.created;
      showToast(`《${material.file_name}》导图已更新：新增 ${created.length} 个节点，合并 ${result.merged.attached.length} 个。`);
    }
  } catch (err) {
    showToast(`《${material.file_name}》没能${isExam ? '提取考试范围' : '整理导图'}：${aiErrorText(err)}`);
    button.textContent = label;
    button.disabled = false;
    return;
  } finally {
    busyMaterials.delete(material.id);
  }
  await loadSubjectMaterials(material.subject_id);
  flashNodes(created);
}

async function requestPaperOutline(material, from, to, reset) {
  let lastError = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      return await apiJson(`/materials/${material.id}/paper-outline`, {
        method: 'POST',
        body: JSON.stringify({ from, to, reset }),
      });
    } catch (err) {
      lastError = err;
      if (!/llm_timeout|HTTP 504|HTTP 503/.test(err.message)) break;
    }
  }
  throw lastError;
}

async function paperOutlineRange(material, from, to, reset) {
  try {
    return await requestPaperOutline(material, from, to, reset);
  } catch (err) {
    const transient = /llm_timeout|HTTP 504|HTTP 503/.test(err.message);
    if (!transient || to - from + 1 <= 2) throw err;
    const mid = Math.floor((from + to) / 2);
    const left = await paperOutlineRange(material, from, mid, reset);
    const right = await paperOutlineRange(material, mid + 1, to, false);
    return {
      items: [...(left.items ?? []), ...(right.items ?? [])],
      created: [...(left.created ?? []), ...(right.created ?? [])],
    };
  }
}

async function requestPaperStep(material, step, body = {}) {
  let lastError = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      return await apiJson(`/materials/${material.id}/${step}`, {
        method: 'POST',
        body: JSON.stringify(body),
      });
    } catch (err) {
      lastError = err;
      if (!/llm_timeout|HTTP 504|HTTP 503/.test(err.message)) break;
    }
  }
  throw lastError;
}

// 文献导入后自动走：结构导图（6 页一批）→ 速读卡片 → 关联匹配；中文导读按需生成。
async function runPaperPipeline(material, from, to, onProgress) {
  const batches = [];
  for (let start = from; start <= to; start += 6) {
    batches.push({ from: start, to: Math.min(start + 5, to) });
  }
  let outlineCount = 0;
  for (let i = 0; i < batches.length; i++) {
    onProgress(`正在整理论文结构 ${i + 1} / ${batches.length} 批`);
    const result = await paperOutlineRange(material, batches[i].from, batches[i].to, i === 0);
    outlineCount += result.created?.length ?? 0;
  }
  if (!outlineCount) throw new Error('结构导图没有返回条目');

  onProgress('正在生成速读卡片 1 / 3…');
  const card = await requestPaperStep(material, 'paper-card', { step: 'card1' });
  onProgress('正在生成速读卡片 2 / 3…');
  await requestPaperStep(material, 'paper-card', { step: 'card2' });
  onProgress('正在生成速读卡片 3 / 3…');
  await requestPaperStep(material, 'paper-card', { step: 'card3' });
  onProgress('正在整理术语表…');
  await requestPaperStep(material, 'paper-card', { step: 'terms1' });
  const terms = await requestPaperStep(material, 'paper-card', { step: 'terms2' });
  onProgress('正在找它和你学过的内容的联系…');
  const related = await requestPaperStep(material, 'paper-related');
  return { outlineCount, card, terms: terms.terms ?? [], related: related.matched ?? 0 };
}

async function retryPaper(material) {
  const status = addMessage('ai', `正在整理文献《${material.file_name}》…`, true);
  try {
    const result = await runPaperPipeline(material, material.page_from, material.page_to, (text) => {
      status.textContent = text;
    });
    status.classList.remove('pending');
    status.textContent = `《${material.file_name}》整理完成：结构 ${result.outlineCount} 节，术语 ${result.terms.length} 个，关联学过的内容 ${result.related} 处。`;
    await loadSubjectMaterials(material.subject_id);
    if (state.paper?.material.id === material.id) {
      const fresh = state.detail?.materials.find((m) => m.id === material.id) ?? material;
      await showPaper(fresh);
    }
  } catch (err) {
    status.classList.remove('pending');
    status.textContent = `整理文献失败：${aiErrorText(err)}。已生成的部分会保留，可再点「继续整理文献」。`;
    if (state.paper?.material.id === material.id) await loadPaperData(material);
  }
}

// ---- 导入对话框（任务包 4） ----

// 后端每个素材最多 60 页；整份导入超长时拆成多份素材，用户不用再选页码范围。
const IMPORT_CHUNK_PAGES = 60;
function splitPageRanges(total) {
  const ranges = [];
  for (let from = 1; from <= total; from += IMPORT_CHUNK_PAGES) {
    ranges.push({ from, to: Math.min(from + IMPORT_CHUNK_PAGES - 1, total) });
  }
  return ranges;
}

function setFileInfo(text, isError = false) {
  const el = $('#import-file-info');
  el.textContent = text;
  el.classList.toggle('error', isError);
}

function setProgress(text) {
  $('#import-progress').textContent = text;
}

function importError(message) {
  const el = $('#import-error');
  el.hidden = false;
  el.textContent = message;
}

function clearImportError() {
  const el = $('#import-error');
  el.hidden = true;
  el.textContent = '';
}

function updateRangeDefaults(list) {
  const hint = $('#range-hint');
  if (!list?.length) {
    hint.textContent = '先选择文件。';
    return;
  }
  const total = list.reduce((sum, p) => sum + p.total, 0);
  const parts = list.reduce((sum, p) => sum + splitPageRanges(p.total).length, 0);
  const head = list.length > 1 ? `${list.length} 个文件共 ${total} 页` : `共 ${total} 页`;
  hint.textContent =
    parts === list.length
      ? `${head}，整份导入${list.length > 1 ? `，每个文件一份素材` : ''}。`
      : `${head}，整份导入，自动分成 ${parts} 份素材（每份最多 ${IMPORT_CHUNK_PAGES} 页）。`;
}

async function readPendingFile(file) {
  if (/\.ppt$/i.test(file.name)) throw new Error('老 .ppt 不支持，请另存为 PDF 或 PPTX');
  if (/\.pdf$/i.test(file.name)) {
    const pdfjs = await loadPdfJs();
    const doc = await pdfjs.getDocument({ ...PDF_OPTIONS, data: await file.arrayBuffer() }).promise;
    return { file, source: 'pdf', pdfjs, doc, total: doc.numPages };
  }
  if (/\.pptx$/i.test(file.name)) {
    const pages = await extractPptxPages(file);
    return { file, source: 'pptx', pages, total: pages.length };
  }
  throw new Error('只支持 PDF 或 PPTX');
}

// 支持一次选多个文件：逐个读取，读不了的列出来并跳过，其余照常导入。
let pendingToken = 0;
async function preparePendingFiles(files) {
  const token = ++pendingToken;
  state.pending = null;
  clearImportError();
  setProgress('');
  updateRangeDefaults(null);

  const ready = [];
  const failed = [];
  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    setFileInfo(files.length > 1 ? `正在读取 ${i + 1}/${files.length}：${file.name}…` : `${file.name}：正在读取…`);
    try {
      ready.push(await readPendingFile(file));
    } catch (err) {
      failed.push(`${file.name}：${err.message}`);
    }
    if (token !== pendingToken) return; // 用户中途重新选了文件
  }

  state.pending = ready.length ? ready : null;
  const lines = ready.map((p) => `${p.file.name} · 共 ${p.total} 页`);
  if (failed.length) lines.push(`已跳过：${failed.join('；')}`);
  setFileInfo(lines.join('\n'), !ready.length);
  if (!ready.length) $('#material-input').value = '';
  updateRangeDefaults(ready);
  if (ready.length && $('#subject-select-input').value === '__new__' && !$('#subject-new-name').value.trim()) {
    $('#subject-new-name').value = defaultSubjectName(ready[0].file.name);
  }
}

async function openImportDialog(subjectId = null) {
  if (!$('#import-dialog').open) resetImportForm();
  clearImportError();
  setProgress('');
  await loadSubjects();
  const wanted = subjectId ?? state.subjectId ?? null;
  let usable = wanted && state.subjects.some((s) => s.id === wanted && !s.is_demo) ? wanted : null;
  // 刚建好的科目可能还没出现在列表里：用当前科目页的信息补一条，别让用户再选一次。
  if (!usable && wanted && state.detail?.subject?.id === wanted && !state.detail.subject.is_demo) {
    state.subjects.push({ id: wanted, name: state.detail.subject.name, is_demo: false });
    usable = wanted;
  }
  state.importSubjectDefault = usable;
  fillSubjectPickers();
  const dialog = $('#import-dialog');
  if (!dialog.open) dialog.showModal();
}

function resetImportForm() {
  pendingToken++;
  state.pending = null;
  $('#import-form').reset();
  $('#material-input').value = '';
  $('#subject-new-name').hidden = true;
  $('#paste-field').hidden = true;
  $('#range-hint').textContent = '';
  setFileInfo('未选择文件。只想粘贴文字时，选「考试素材」并填写下面的文本框。');
  clearImportError();
  setProgress('');
}

// ---- 任务包 20：后台导入队列 ----
// 导入一项接一项地跑（同一科目的导图合并不能并发），进度放在右下角的任务条里，完成后弹提示 + 系统通知。
let importQueue = Promise.resolve();
let activeImports = 0;
// 正在导入或正在补整理的素材：科目页上不给它们显示「整理导图 / 提取考试范围」按键。
const busyMaterials = new Set();

function enqueueImport(task, run) {
  activeImports++;
  const next = importQueue.then(async () => {
    task.setProgress('开始导入…');
    await run();
  });
  importQueue = next.catch(() => {}).finally(() => { activeImports--; });
}

function createImportTask(subjectId, title) {
  const tray = $('#bg-tasks');
  const item = document.createElement('div');
  item.className = 'bg-task';
  const head = document.createElement('div');
  head.className = 'bg-task-title';
  head.textContent = `导入《${title}》`;
  const status = document.createElement('div');
  status.className = 'bg-task-status';
  status.textContent = activeImports ? '排队中，等前面的导入完成…' : '准备中…';
  const actions = document.createElement('div');
  actions.className = 'bg-task-actions';
  item.append(head, status, actions);
  tray.append(item);
  tray.hidden = false;

  const remove = () => {
    item.remove();
    tray.hidden = !tray.children.length;
  };
  const button = (label, onClick, cls = 'ghost') => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = cls;
    b.textContent = label;
    b.addEventListener('click', onClick);
    actions.append(b);
    return b;
  };

  return {
    setProgress(text) {
      status.textContent = text;
    },
    waitRetry(message) {
      return new Promise((resolve) => {
        status.textContent = message;
        item.classList.add('error');
        const b = button('重试这一批', () => {
          b.remove();
          item.classList.remove('error');
          resolve(true);
        });
      });
    },
    finish(message, kind) {
      item.classList.add(kind);
      head.textContent = `${kind === 'error' ? '导入出错' : kind === 'warn' ? '导入完成（有问题）' : '导入完成'}：${title}`;
      status.textContent = message;
      actions.textContent = '';
      if (!(parseRoute().name === 'subject' && parseRoute().id === subjectId)) {
        button('去看看', () => {
          location.hash = `#/subject/${subjectId}`;
          remove();
        }, '');
      }
      button('关闭', remove);
      notifyImport(head.textContent, message, subjectId);
    },
  };
}

function requestImportNotifyPermission() {
  if ('Notification' in window && Notification.permission === 'default') {
    Notification.requestPermission().catch(() => {});
  }
}

function notifyImport(title, body, subjectId) {
  showToast(body);
  if (!('Notification' in window) || Notification.permission !== 'granted' || !document.hidden) return;
  try {
    const n = new Notification(`Eliac · ${title}`, { body, tag: `eliac-import-${subjectId}` });
    n.onclick = () => {
      window.focus();
      location.hash = `#/subject/${subjectId}`;
      n.close();
    };
  } catch {
    // 某些浏览器只允许 Service Worker 发通知：页面内提示已经够用。
  }
}

window.addEventListener('beforeunload', (event) => {
  if (!activeImports) return;
  event.preventDefault();
  event.returnValue = '';
});

// 后台导入结束后刷新用户正在看的页面，不强行跳转。
async function refreshAfterImport(subjectId) {
  await loadSubjects();
  const route = parseRoute();
  if (route.name === 'subject' && route.id === subjectId) await loadSubjectMaterials(subjectId);
  else if (route.name === 'shelf') await renderShelf();
}

async function resolveImportSubject() {
  const value = $('#subject-select-input').value;
  if (value === '__new__') {
    const name = $('#subject-new-name').value.trim();
    if (!name) throw new Error('新科目名称不能为空。');
    const created = await apiJson('/subjects', { method: 'POST', body: JSON.stringify({ name }) });
    state.subjects.push({ id: created.id, name, is_demo: false });
    return created.id;
  }
  if (!value) throw new Error('先选择一个科目。');
  return value;
}

const MIN_PAGE_TEXT = 20;

// 抽查首页、中间、末页等最多 5 页，任意一页有足够文字就算有文字层。
async function pendingHasText(pending) {
  if (pending.source === 'pptx') return pending.pages.some((p) => String(p.text ?? '').trim().length >= MIN_PAGE_TEXT);
  const total = pending.total;
  const picks = [...new Set([1, 2, Math.ceil(total / 2), total - 1, total].filter((n) => n >= 1 && n <= total))];
  for (const n of picks) {
    const raw = await extractPages(pending.doc, pending.pdfjs.OPS, n, n);
    const text = raw[0]?.lines?.map((l) => l.text).join(' ') ?? '';
    if (text.trim().length >= MIN_PAGE_TEXT) return true;
  }
  return false;
}
const NO_TEXT_MESSAGE =
  '这份文件抽不出文字，可能是扫描件或纯图片的 PDF。Eliac 需要文字层：请换成可以选中文字的 PDF（或先用扫描软件做 OCR），也可以选「考试素材」直接粘贴文字。';

async function submitImport(event) {
  event.preventDefault();
  clearImportError();
  const submit = $('#import-start');
  if (submit.disabled) return;

  const kind = document.querySelector('input[name="kind"]:checked').value;
  const paste = $('#paste-text').value.trim();
  const useText = kind === 'exam' && paste.length > 0;
  if (!useText && !state.pending) {
    importError('先选择一个 PDF 或 PPTX 文件，或粘贴一段考试文字。');
    return;
  }

  // 每个文件一项任务；粘贴文字只算一项。
  const jobs = useText
    ? [{ pending: null, total: 1, ranges: [{ from: 1, to: 1 }], source: 'text', baseName: '粘贴文字' }]
    : state.pending.map((pending) => ({
        pending,
        total: pending.total,
        ranges: splitPageRanges(pending.total),
        source: pending.source,
        baseName: pending.file.name,
      }));
  const multiFile = jobs.length > 1;
  const allNames = jobs.map((j) => `《${j.baseName}》`).join('、');

  submit.disabled = true;
  try {
    // 新建科目之前先抽查几页有没有文字：扫描件在这里就拦下，不会留下一个空科目。
    if (!useText) {
      const noText = [];
      for (let j = 0; j < jobs.length; j++) {
        setProgress(multiFile ? `正在检查文件里有没有文字（${j + 1}/${jobs.length}）…` : '正在检查文件里有没有文字…');
        if (!(await pendingHasText(jobs[j].pending))) noText.push(jobs[j].baseName);
      }
      if (noText.length === jobs.length) throw new Error(NO_TEXT_MESSAGE);
      if (noText.length) {
        throw new Error(
          `${noText.map((n) => `《${n}》`).join('、')}抽不出文字，可能是扫描件或纯图片的 PDF。请把它从选择里去掉（或先做 OCR）后再导入。`,
        );
      }
    }
    const subjectId = await resolveImportSubject();
    // 任务包 20：文字检查、建科目做完就关掉对话框；上传和 AI 整理放进后台队列，完成后发通知。
    const task = createImportTask(subjectId, multiFile ? `${jobs.length} 个文件` : jobs[0].baseName);
    state.importSubjectDefault = null;
    $('#import-dialog').close();
    resetImportForm();
    requestImportNotifyPermission();
    showToast('已转到后台导入，左下角能看进度；你可以继续做别的，导入完会通知你。');
    enqueueImport(task, () => runImportJobs({ task, subjectId, jobs, kind, paste, useText, multiFile, allNames }));
  } catch (err) {
    if (String(err?.message) === NO_TEXT_MESSAGE) setProgress('');
    importError(String(err?.message) === NO_TEXT_MESSAGE ? NO_TEXT_MESSAGE : `导入失败：${aiErrorText(err)}`);
  } finally {
    submit.disabled = false;
  }
}

async function runImportJobs({ task, subjectId, jobs, kind, paste, useText, multiFile, allNames }) {
  const importedIds = [];
  try {
    const merged = { created: [], attached: [] };
    const examItems = [];
    const paperTotal = { outlineCount: 0, terms: 0, related: 0 };
    let examMatched = 0;
    let pagesDone = 0;
    let blankPages = 0;
    // 任务包 21：问题按「哪一步 + 原因」归并，同一原因只说一次；AI 次数用完后这一批不再调 AI。
    const warnings = [];
    let aiExhausted = false;
    // 换下一个文件也不会好的错误：记下原因，后面的文件只存文字。
    let stopError = null;
    const skipReason = () => aiErrorText(stopError);
    const fail = (name, stage, err) => {
      if (/rate_limited|llm_(not_configured|auth_failed|no_balance|not_found|unreachable)/.test(String(err?.message ?? err))) {
        aiExhausted = true;
        stopError = err;
      }
      warnings.push({ name, stage, reason: aiErrorText(err) });
    };

    nextFile: for (let jobIndex = 0; jobIndex < jobs.length; jobIndex++) {
    const { pending, ranges, source, baseName } = jobs[jobIndex];
    const filePrefix = multiFile ? `文件 ${jobIndex + 1}/${jobs.length}《${baseName}》 · ` : '';
    for (let part = 0; part < ranges.length; part++) {
      const { from, to } = ranges[part];
      const multi = ranges.length > 1;
      const fileName = multi ? `${baseName} · 第 ${from}–${to} 页` : baseName;
      const step = (text) => task.setProgress(filePrefix + (multi ? `第 ${part + 1}/${ranges.length} 份 · ${text}` : text));

      // 任务包 19：先抽文字再建素材记录。扫描版 / 纯图片 PDF 抽不出字，提前拦下，不留下一份空素材。
      step('正在抽取文字…');
      let pages;
      if (useText) {
        pages = [{ page_no: 1, text: paste }];
      } else if (source === 'pdf') {
        const raw = await extractPages(pending.doc, pending.pdfjs.OPS, from, to);
        stripBoilerplate(raw);
        pages = raw.map(({ page_no, text }) => ({ page_no, text }));
      } else {
        pages = pending.pages.filter((p) => p.page_no >= from && p.page_no <= to);
      }
      if (!pages.length) throw new Error('这一份素材没有可导入的页。');
      // 粘贴的文字再短也是用户有意输入的，不按「抽不出字」处理。
      const textPages = useText ? pages.length : pages.filter((p) => String(p.text ?? '').trim().length >= MIN_PAGE_TEXT).length;
      if (!textPages) throw new Error(NO_TEXT_MESSAGE);
      blankPages += pages.length - textPages;

      step('正在创建素材记录…');
      const created = await apiJson('/materials', {
        method: 'POST',
        body: JSON.stringify({
          subject_id: subjectId,
          kind,
          source,
          file_name: fileName,
          page_from: from,
          page_to: to,
          page_count: to - from + 1,
        }),
      });
      const materialId = created.id;
      busyMaterials.add(materialId);
      importedIds.push(materialId);

      const chunks = [];
      for (let i = 0; i < pages.length; i += 4) chunks.push(pages.slice(i, i + 4));
      let sent = 0;
      for (const chunk of chunks) {
        const body = JSON.stringify({ pages: chunk.map(({ page_no, text }) => ({ page_no, text })) });
        for (;;) {
          try {
            await apiJson(`/materials/${materialId}/pages`, { method: 'POST', body });
            break;
          } catch (err) {
            await task.waitRetry(`第 ${sent + 1}–${sent + chunk.length} / ${pages.length} 页上传失败：${err.message}`);
          }
        }
        sent += chunk.length;
        step(`已上传 ${sent} / ${pages.length} 页`);
      }
      pagesDone += pages.length;

      if (!useText) {
        try {
          await saveFile(materialId, pending.file);
          keepFiles();
        } catch (err) {
          addMessage('ai', `原文件没能存进浏览器（${err.message}）；换设备后这份素材只能看文字视图。`);
        }
      }

      // 学习素材：导入完成后立刻逐批提取大纲，再合并进科目的学习导图（任务包 5）。
      if (kind !== 'learn' && kind !== 'exam' && kind !== 'paper') continue;
      if (aiExhausted) {
        warnings.push({ name: baseName, stage: kind, reason: skipReason() });
        continue;
      }
      if (kind === 'learn') {
        try {
          const result = await runOutlinePipeline(
            { id: materialId, file_name: fileName, page_from: from, page_to: to },
            from,
            to,
            step,
          );
          merged.created.push(...result.merged.created);
          merged.attached.push(...result.merged.attached);
        } catch (err) {
          fail(baseName, 'learn', err);
          if (!aiExhausted) continue nextFile;
        }
      }

      // 考试素材：逐批提取考试范围，再一次性匹配到学习导图（任务包 7）。
      if (kind === 'exam') {
        try {
          const result = await runExamPipeline(
            { id: materialId, file_name: fileName, page_from: from, page_to: to },
            from,
            to,
            step,
          );
          examItems.push(...result.items);
          examMatched += result.matched;
        } catch (err) {
          fail(baseName, 'exam', err);
          if (!aiExhausted) continue nextFile;
        }
      }

      // 文献：导入完成后整理论文结构、速读卡片和关联内容（任务包 8）。
      if (kind === 'paper') {
        try {
          const result = await runPaperPipeline(
            { id: materialId, file_name: fileName, page_from: from, page_to: to },
            from,
            to,
            step,
          );
          paperTotal.outlineCount += result.outlineCount;
          paperTotal.terms += result.card.terms?.length ?? 0;
          paperTotal.related += result.related;
        } catch (err) {
          fail(baseName, 'paper', err);
          if (!aiExhausted) continue nextFile;
        }
      }
    }
    }
    await refreshAfterImport(subjectId);
    if (parseRoute().name === 'subject' && parseRoute().id === subjectId) {
      if (kind === 'exam' && examItems.length) setExamTab('exam');
      flashNodes(merged.created);
      if (kind === 'paper') renderMaterialGroups(state.detail);
    }

    const range = useText ? '' : multiFile ? `（${jobs.length} 个文件）` : `（第 1–${jobs[0].total} 页）`;
    const names = multiFile ? allNames : `《${jobs[0].baseName}》`;
    let summary = `已导入${names}${range}，${pagesDone} 页文字入库。`;
    if (kind === 'learn') {
      summary = `已导入${names}${range}：学习导图新增 ${merged.created.length} 个节点，合并 ${merged.attached.length} 个。点导图节点即可跳到对应页。`;
    } else if (kind === 'exam') {
      const counts = { must: 0, likely: 0, key: 0 };
      for (const item of examItems) counts[item.level] = (counts[item.level] ?? 0) + 1;
      summary = `已导入考试素材${names}${range}：${examItems.length} 个考点（必考 ${counts.must} · 可能考 ${counts.likely} · 重点 ${counts.key}），匹配导图 ${examMatched} 个。`;
    } else if (kind === 'paper') {
      summary = `已导入文献${names}${range}：结构 ${paperTotal.outlineCount} 节，术语 ${paperTotal.terms} 个，关联学过的内容 ${paperTotal.related} 处。`;
    }
    if (blankPages) summary += ` 其中 ${blankPages} 页几乎没有文字（可能是图片或扫描页），这些页只能看原样，导图和问答用不上它们。`;
    if (warnings.length) summary += ` ${summarizeImportWarnings(warnings)}`;
    task.finish(summary, warnings.length ? 'warn' : 'done');
  } catch (err) {
    await refreshAfterImport(subjectId).catch(() => {});
    task.finish(String(err?.message) === NO_TEXT_MESSAGE ? NO_TEXT_MESSAGE : `导入失败：${aiErrorText(err)}`, 'error');
  } finally {
    for (const id of importedIds) busyMaterials.delete(id);
    if (parseRoute().name === 'subject' && parseRoute().id === subjectId && state.detail) renderMaterialGroups(state.detail);
  }
}

const IMPORT_STAGE_LABEL = { learn: '整理导图', exam: '提取考试范围', paper: '整理文献' };
const IMPORT_STAGE_FIX = {
  learn: '在科目页素材上点「整理导图」补上',
  exam: '在科目页素材上点「提取考试范围」补上',
  paper: '打开文献点「继续整理文献」补上',
};

// 同一步骤、同一原因的文件归成一条：「3 个文件没能整理导图（今天的 AI 次数用完了）：《a》《b》《c》。」
function summarizeImportWarnings(warnings) {
  const groups = new Map();
  for (const w of warnings) {
    const key = `${w.stage}|${w.reason}`;
    if (!groups.has(key)) groups.set(key, { ...w, names: [] });
    const names = groups.get(key).names;
    if (!names.includes(w.name)) names.push(w.name);
  }
  const lines = [];
  const fixes = new Set();
  for (const g of groups.values()) {
    const shown = g.names.slice(0, 3).map((n) => `《${n}》`).join('');
    const more = g.names.length > 3 ? `等 ${g.names.length} 个文件` : '';
    const who = g.names.length > 1 ? `${shown}${more}` : shown;
    lines.push(`${who}文字已入库，但没能${IMPORT_STAGE_LABEL[g.stage] ?? '整理'}（${g.reason}）。`);
    fixes.add(IMPORT_STAGE_FIX[g.stage]);
  }
  const fix = [...fixes].filter(Boolean).join('；');
  return `${lines.join(' ')}${fix ? `之后${fix}。` : ''}`;
}

// 固定错误码 → 用户能看懂的话。
function aiErrorText(err) {
  const message = String(err?.message ?? err);
  if (message.includes('llm_not_configured')) return '还没有填 AI 接口，请点右上角「AI 设置」填写';
  if (message.includes('llm_auth_failed')) return 'API Key 不对，或没有权限用这个模型';
  if (message.includes('llm_no_balance')) return 'API 账户余额不足';
  if (message.includes('llm_not_found')) return '接口地址或模型名不对，请检查「AI 设置」';
  if (message.includes('llm_unreachable')) return '连不上 AI 接口：检查网络、接口地址和访问权限（在「AI 设置」里重新保存一次）';
  if (message.includes('llm_input_too_large')) return '内容太长，超过了这个模型的上限';
  if (message.includes('llm_truncated')) return 'AI 的回答太长被截断了，换个输出上限更高的模型再试';
  if (message.includes('llm_bad_response')) return '接口返回的不是有效内容，请检查接口地址和协议';
  if (message.includes('llm_rejected')) return `接口拒绝了请求（${message.split(' · ').slice(2).join(' · ') || '没有说明原因'}）`;
  if (message.includes('storage_full')) return '浏览器的存储空间满了';
  if (message.includes('rate_limited')) return '请求太频繁或额度用完了，稍后再试';
  if (message.includes('compose_copied')) return 'AI 写的内容和收集的原文太像，没有真正归纳';
  if (message.includes('llm_bad_answer')) return 'AI 没有写出内容';
  if (message.includes('llm_unavailable')) return 'AI 服务暂时不可用';
  if (message.includes('llm_timeout')) return 'AI 响应超时了，稍后重试';
  if (message.includes('llm_bad_json')) return 'AI 返回的内容读不懂，已自动重试一次';
  if (message.includes('llm_bad_card')) return '速读卡片缺少必填栏或页码，点「继续整理文献」重试';
  if (message.includes('llm_bad_terms')) return '术语表没生成出来，点「继续整理文献」重试';
  if (message.includes('llm_bad_section')) return '导读生成失败，再点一次试试';
  if (message.includes('card_required')) return '先等速读卡片生成完';
  return message;
}

function addMessage(role, text, pending = false) {
  const el = document.createElement('div');
  el.className = `msg ${role}${pending ? ' pending' : ''}`;
  if (role === 'ai' && !pending) renderMarkdown(el, text);
  else el.textContent = text;
  const log = $('#chat-log');
  if (log) {
    log.append(el);
    el.scrollIntoView({ block: 'nearest' });
  } else {
    showToast(String(text ?? '').replace(/[*_`#>|]/g, ''));
  }
  return el;
}

async function init() {
  bindAiSettings({ showToast, aiErrorText });

  $('#new-subject-btn').addEventListener('click', () => {
    const dialog = $('#new-subject-dialog');
    $('#new-subject-name').value = '';
    dialog.showModal();
    $('#new-subject-name').focus();
  });
  $('#new-subject-cancel').addEventListener('click', () => $('#new-subject-dialog').close());
  $('#new-subject-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const name = $('#new-subject-name').value.trim();
    if (!name) return;
    try {
      const created = await apiJson('/subjects', { method: 'POST', body: JSON.stringify({ name }) });
      state.subjects.push({ id: created.id, name, is_demo: false });
      $('#new-subject-dialog').close();
      state.importSubjectDefault = null;
      location.hash = `#/subject/${created.id}`;
    } catch (err) {
      showToast(`新建科目失败：${aiErrorText(err)}`);
    }
  });

  $('#shelf-import-open').addEventListener('click', () => openImportDialog(null));
  $('#import-open').addEventListener('click', () => openImportDialog(state.detail?.subject?.id ?? state.subjectId));
  $('#material-input').addEventListener('change', (event) => {
    const files = [...event.target.files];
    if (files.length) preparePendingFiles(files);
  });
  $('#subject-select-input').addEventListener('change', toggleNewSubjectInput);
  $('#import-form').addEventListener('submit', submitImport);
  $('#import-cancel').addEventListener('click', () => $('#import-dialog').close());
  document.querySelectorAll('input[name="kind"]').forEach((radio) => {
    radio.addEventListener('change', () => {
      $('#paste-field').hidden = document.querySelector('input[name="kind"]:checked').value !== 'exam';
    });
  });

  $('#subject-rename').addEventListener('click', startSubjectRename);
  $('#subject-delete').addEventListener('click', () => openDeleteSubjectDialog());
  $('#delete-subject-form').addEventListener('submit', submitDeleteSubject);
  $('#delete-subject-cancel').addEventListener('click', () => $('#delete-subject-dialog').close());
  $('#delete-subject-dialog').addEventListener('close', () => { state.pendingDelete = null; });
  $('#view-toggle').addEventListener('click', () => {
    setView(state.view === 'mindmap' ? 'page' : 'mindmap');
  });
  $('#back-to-outline').addEventListener('click', () => setExamTab('outline'));
  $('#open-exam-scope').addEventListener('click', () => setExamTab('exam'));
  $('#open-exam-questions').addEventListener('click', () => setExamTab('questions'));
  $('#eq-input').addEventListener('input', updateEqCount);
  $('#eq-analyze').addEventListener('click', analyzeQuestions);
  $('#eq-archive').addEventListener('click', openArchive);
  $('#only-exam').addEventListener('change', (event) => {
    state.onlyExam = event.target.checked;
    if (state.examTab === 'outline') renderOutlineTree();
  });

  $('#prev-page').addEventListener('click', () => goReadPage((state.read?.pageNo ?? 1) - 1));
  $('#next-page').addEventListener('click', () => goReadPage((state.read?.pageNo ?? 1) + 1));
  $('#explain-btn').addEventListener('click', () => {
    if (!state.read) return;
    showToast('本页详解还在接入；这一页的问题可以先点右边「问这一页」。');
  });

  $('#ask-fab').addEventListener('click', openAskSheet);
  $('#demo-guide-steps').addEventListener('click', onGuideClick);
  $('#demo-guide-close').addEventListener('click', hideGuide);
  $('#guide-reopen').addEventListener('click', reopenGuide);
  $('#side-tab-summary').addEventListener('click', () => setSideTab('summary'));
  $('#side-tab-ask').addEventListener('click', () => setSideTab('ask'));
  $('#paper-summary').addEventListener('click', onPaperSummaryClick);
  $('#paper-summary').addEventListener('keydown', (event) => {
    if ((event.key === 'Enter' || event.key === ' ') && event.target.closest?.('[data-cite]')) {
      event.preventDefault();
      onPaperSummaryClick(event);
    }
  });
  $('#ask-close').addEventListener('click', closeAskSheet);
  $('#ask-backdrop').addEventListener('click', closeAskSheet);
  $('#ask-form').addEventListener('submit', (event) => {
    event.preventDefault();
    const input = $('#ask-input');
    const question = input.value.trim();
    if (!question || state.askBusy) return;
    input.value = '';
    submitAsk(question);
  });
  $('#star-page').addEventListener('click', toggleStarPage);
  $('#shot-btn').addEventListener('click', () => (state.shot.on ? resetShot() : startShot()));
  $('#shot-form').addEventListener('submit', sendShot);
  $('#shot-retry').addEventListener('click', retryShot);
  $('#shot-cancel').addEventListener('click', resetShot);
  $('#shot-dialog').addEventListener('cancel', () => setTimeout(resetShot));
  $('#frag-list').addEventListener('click', onFragClick);
  $('#frag-note-form').addEventListener('submit', submitFragNote);
  $('#frag-compose').addEventListener('click', composeNotes);
  $('#compose-close').addEventListener('click', () => $('#compose-dialog').close());
  $('#compose-copy').addEventListener('click', copyComposed);
  $('#compose-download').addEventListener('click', downloadComposed);
  window.addEventListener('resize', onShotViewportChange);
  window.visualViewport?.addEventListener('resize', onShotViewportChange);
  // 课件区本身变宽变窄（窗口缩放、浏览器缩放、侧栏变化）也算缩放：选区坐标已经对不上了。
  if (window.ResizeObserver) new ResizeObserver(onShotViewportChange).observe($('#page-view'));
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && state.shot.on && !$('#shot-dialog').open) resetShot();
  });
  $('#notes-close').addEventListener('click', () => $('#notes-dialog').close());
  $('#notes-download').addEventListener('click', downloadNotes);
  $('#notes-copy').addEventListener('click', copyNotes);
  $('#notes-obsidian').addEventListener('click', sendNotesToObsidian);
  $('#notes-ai').addEventListener('click', composeFromNotes);
  $('#compose-obsidian').addEventListener('click', sendComposedToObsidian);
  $('#notes-obsidian-set').addEventListener('click', () => openObsidianSettings());
  $('#compose-obsidian-set').addEventListener('click', () => openObsidianSettings());
  $('#obsidian-cancel').addEventListener('click', () => {
    pendingObsidianSend = null;
    $('#obsidian-dialog').close();
  });
  $('#obsidian-form').addEventListener('submit', (event) => {
    event.preventDefault();
    const vault = $('#obsidian-vault').value.trim();
    if (!vault) return;
    saveObsidianConfig({ vault, folder: $('#obsidian-folder').value.trim() });
    $('#obsidian-dialog').close();
    const next = pendingObsidianSend;
    pendingObsidianSend = null;
    if (next) next();
    else showToast(`Obsidian 仓库已设为「${vault}」。`);
  });
  $('#subject-notes')?.addEventListener('click', () => state.detail && openNotes(state.detail));
  $('#notes-body').addEventListener('click', (event) => {
    const cite = event.target.closest('.page-cite');
    if (!cite || !state.notes) return;
    event.preventDefault();
    // 综合笔记里页码属于它所在那一节（## 《文件名》）的素材。
    let block = cite;
    while (block.parentElement && block.parentElement !== event.currentTarget) block = block.parentElement;
    let materialId = null;
    for (let el = block; el && !materialId; el = el.previousElementSibling) {
      if (el.tagName === 'H2') materialId = state.notes.sections.get(el.textContent.trim()) ?? null;
    }
    if (!materialId) return;
    $('#notes-dialog').close();
    location.hash = `#/read/${materialId}/${cite.dataset.page}`;
  });
  $('#ask-log').addEventListener('click', (event) => {
    const collect = event.target.closest('.qa-collect');
    if (collect) {
      collectAnswer(collect);
      return;
    }
    const star = event.target.closest('.qa-star');
    if (star) {
      toggleQaStar(star);
      return;
    }
    const cite = event.target.closest('.page-cite');
    if (!cite) return;
    event.preventDefault();
    goReadPage(Number(cite.dataset.page));
  });
  $('#mindmap-svg').addEventListener('click', (event) => {
    const link = event.target.closest?.('a');
    if (!link) return;
    const match = (link.getAttribute('href') ?? '').match(/^#node-([0-9a-f-]{36})$/i);
    if (!match) return;
    event.preventDefault();
    const node = state.nodes.find((n) => n.id === match[1]);
    if (node) jumpToNode(node);
  });

  document.addEventListener('click', (event) => {
    if (!$('#exam-popover').hidden && !event.target.closest('#exam-popover') && !event.target.closest('.exam-badge')) {
      hideExamPopover();
    }
  });
  window.addEventListener('scroll', hideExamPopover, true);
  window.addEventListener('hashchange', () => {
    handleRoute();
  });

  bindKb();
  try {
    const moved = migrateStarredAnswers();
    if (moved) showToast(`以前标 ☆ 的 ${moved} 个问题已搬进「📚 学习信息库」。`);
  } catch {
    // 本地存储不可用时跳过迁移
  }

  if (!location.hash) history.replaceState(null, '', '#/');
  await handleRoute();
}

init();
