import { parentPort, workerData } from 'node:worker_threads';
// The bundled PDF.js uses built-ins added after Node 20. Keep the shims in this thread.
import 'core-js/actual/array-buffer/index.js';
import 'core-js/actual/iterator/index.js';
import 'core-js/actual/map/index.js';
import 'core-js/actual/promise/index.js';
import 'core-js/actual/set/index.js';
import 'core-js/actual/typed-array/index.js';
import { getDocumentProxy, extractText } from 'unpdf';

const maxChars = 200000;
const { bytes, maxPages } = workerData;
let document;

try {
  document = await getDocumentProxy(bytes, {
    verbosity: 0,
    isEvalSupported: false,
    useSystemFonts: false,
    useWorkerFetch: false,
    useWasm: false,
    disableFontFace: true,
  });
  const pages = [];
  const requestedPages = Math.min(document.numPages, maxPages);
  let remaining = maxChars;
  for (let pageNumber = 1; pageNumber <= requestedPages && remaining > 0; pageNumber++) {
    const { text: [pageText = ''] } = await extractText(document, { pages: [pageNumber] });
    const text = pageText.trim();
    let end = Math.min(remaining, text.length);
    if (/[\uD800-\uDBFF]/u.test(text[end - 1] ?? '') && /[\uDC00-\uDFFF]/u.test(text[end] ?? '')) end--;
    pages.push({ pageNumber, markdown: text.slice(0, end), truncated: end < text.length });
    remaining -= end;
    if (end < text.length) break;
  }
  const result = {
    totalPages: document.numPages,
    pages,
    truncated: pages.length < requestedPages || pages.at(-1)?.truncated === true,
  };
  await document.loadingTask.destroy();
  document = undefined;
  parentPort.postMessage(result);
} catch (error) {
  await document?.loadingTask.destroy().catch(() => {});
  const locked = error.name === 'PasswordException';
  parentPort.postMessage({
    error: locked ? 'PDF requires a password' : 'Could not extract text from the PDF',
    code: locked ? 'AUTH' : 'INVALID_RESPONSE',
  });
}
