// PPTX 抽取（SPEC.md 5.1）：浏览器里解压后读每张幻灯片里的 <a:t> 文字。
// 幻灯片编号＝页码，按 N 的数值排序（slide10 不能排到 slide2 前面）。
const JSZIP_URL = './vendor/jszip/jszip.min.js';

let jszipPromise = null;

function loadJSZip() {
  if (window.JSZip) return Promise.resolve(window.JSZip);
  if (!jszipPromise) {
    jszipPromise = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = JSZIP_URL;
      script.onload = () => (window.JSZip ? resolve(window.JSZip) : reject(new Error('JSZip 未就绪')));
      script.onerror = () => reject(new Error('JSZip 加载失败'));
      document.head.append(script);
    });
  }
  return jszipPromise;
}

export async function extractPptxPages(file) {
  const JSZip = await loadJSZip();
  const zip = await JSZip.loadAsync(await file.arrayBuffer());
  const slides = Object.keys(zip.files)
    .map((name) => ({ name, num: /^ppt\/slides\/slide(\d+)\.xml$/.exec(name)?.[1] }))
    .filter((entry) => entry.num)
    .map((entry) => ({ name: entry.name, num: Number(entry.num) }))
    .sort((a, b) => a.num - b.num);

  const pages = [];
  for (const slide of slides) {
    const xml = await zip.file(slide.name).async('string');
    const texts = [...xml.matchAll(/<a:t>([\s\S]*?)<\/a:t>/g)].map((m) => decodeXml(m[1]));
    pages.push({ page_no: slide.num, text: texts.join('\n') });
  }
  return pages;
}

function decodeXml(text) {
  return text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number(dec)))
    .replace(/&amp;/g, '&');
}
