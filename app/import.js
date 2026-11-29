// 课件导入的浏览器侧（SPEC.md 5.1 第 1、5 步）：抽每页文字、判断有无图。
// 服务端与模型调用不在这里，本模块只产出可以直接 POST 给 /api/import/{job}/batch 的批次。

const BATCH_SIZE = 12;
const SCREENSHOT_SCALE = 110 / 72; // 约 110 dpi（SPEC.md 5.1）
const BAND = 0.12; // 页面上下各 12% 以内才算页眉/页脚候选（SPEC.md 第 12 节：只看频率会误删「Today's Agenda」这类正文标题）
const BOILER_RATIO = 0.3;

// 只做廉价的部分：抽文字 + 数图片。绝不批量渲染截图（SPEC.md 第 12 节实测单页 108 秒）。
// 只抽用户选定的页码范围（任务包 4），page_no 仍是原文档的绝对页码。
export async function extractPages(doc, OPS, from = 1, to = doc.numPages) {
  const start = Math.max(1, Math.floor(from));
  const end = Math.min(doc.numPages, Math.floor(to));
  const pages = [];
  for (let n = start; n <= end; n++) {
    const page = await doc.getPage(n);
    const content = await page.getTextContent();
    const ops = await page.getOperatorList();
    const imageCount = ops.fnArray.filter(
      (fn) =>
        fn === OPS.paintImageXObject ||
        fn === OPS.paintJpegXObject ||
        fn === OPS.paintInlineImageXObject,
    ).length;
    const viewport = page.getViewport({ scale: 1 });
    pages.push({
      page_no: n,
      height: viewport.height,
      lines: groupLines(content.items),
      image_count: imageCount,
    });
  }
  return pages;
}

// 每页上下边缘重复出现的行才是页眉/页脚。按「去掉数字和空白后的形状」归一化，
// 否则「…(ITS)」和「…(ITS) 21.10.2021」会被当成两种不同行。
export function stripBoilerplate(pages) {
  const shapeCount = new Map();
  for (const p of pages) {
    const edge = new Set();
    for (const line of p.lines) {
      if (line.y <= p.height * BAND || line.y >= p.height * (1 - BAND)) {
        const shape = normalize(line.text);
        if (shape) edge.add(shape);
      }
    }
    for (const shape of edge) shapeCount.set(shape, (shapeCount.get(shape) ?? 0) + 1);
  }
  const threshold = Math.max(2, Math.ceil(pages.length * BOILER_RATIO));
  const boiler = new Set([...shapeCount].filter(([, n]) => n >= threshold).map(([shape]) => shape));

  for (const p of pages) {
    p.text = p.lines.filter((l) => !boiler.has(normalize(l.text))).map((l) => l.text).join('\n').trim();
    p.has_figure = p.image_count > 0 || p.text.length < 40;
    delete p.lines;
  }
  return [...boiler];
}

export function batches(pages) {
  const out = [];
  for (let i = 0; i < pages.length; i += BATCH_SIZE) {
    out.push(pages.slice(i, i + BATCH_SIZE).map(toBatchItem));
  }
  return out;
}

function toBatchItem(p) {
  return {
    page_no: p.page_no,
    text: p.text,
    has_figure: p.has_figure,
    image_count: p.image_count,
    image_key: p.image_key ?? null,
  };
}

// 按需渲染单页截图，只在用户点「看图讲解」时调用，界面必须显示进度。
export async function renderPageImage(doc, OPS, pageNo) {
  const page = await doc.getPage(pageNo);
  const viewport = page.getViewport({ scale: SCREENSHOT_SCALE });
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(viewport.width);
  canvas.height = Math.round(viewport.height);
  await page.render({ canvasContext: canvas.getContext('2d'), viewport }).promise;
  return { png: canvas.toDataURL('image/png'), width: canvas.width, height: canvas.height };
}

// 按 Y 坐标把文字项拼成行；PDF 的文字项是一小段一小段给的，不拼行就没法判断页眉。
function groupLines(items) {
  const lines = [];
  let current = null;
  for (const it of items) {
    const y = it.transform[5];
    if (!current || Math.abs(y - current.y) > 4) {
      current = { y, parts: [it.str] };
      lines.push(current);
    } else {
      current.parts.push(it.str);
    }
  }
  return lines
    .map((l) => ({ y: l.y, text: l.parts.join(' ').replace(/\s+/g, ' ').trim() }))
    .filter((l) => l.text.length > 0);
}

function normalize(text) {
  return text.toLowerCase().replace(/[\d\s.,:;()–\-—/'’"“”]+/g, '');
}
