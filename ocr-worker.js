// Reads the text on a cover with PP-OCRv5 (a 21 MB text reader) running on the device.
import * as ort from './vendor/ort/ort.wasm.min.mjs';
import { PaddleOcrService, parseRecognitionDictionary } from './vendor/paddleocr.mjs';

ort.env.wasm.wasmPaths = new URL('./vendor/ort/', import.meta.url).href;
ort.env.wasm.numThreads = 1; // more needs cross-origin isolation, which GitHub Pages cannot set

const MODELS = { det: './models/det.onnx', rec: './models/rec.onnx' };
const TOTAL_BYTES = 21353505;
// Looser than the reader's defaults, which are tuned for documents: cover lettering is often
// faint, stylised or on a busy background. Doubtful lines are weeded out later by confidence.
const READ_OPTIONS = { detection: { textPixelThreshold: 0.2, boxScoreThreshold: 0.4, unclipRatio: 1.8 } };

// Downloads a file while reporting how much of the whole set has arrived.
async function download(url, progress) {
  const res = await fetch(new URL(url, import.meta.url));
  if (!res.ok) throw new Error(`Could not download ${url}`);
  if (!res.body) return res.arrayBuffer();
  const chunks = [];
  const reader = res.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    progress(value.length);
  }
  return new Blob(chunks).arrayBuffer();
}

let ready;
function load() {
  let loaded = 0;
  const progress = (bytes) => {
    loaded += bytes;
    postMessage({ type: 'progress', fraction: Math.min(1, loaded / TOTAL_BYTES) });
  };
  ready ||= (async () => {
    const [det, rec, dict] = await Promise.all([
      download(MODELS.det, progress),
      download(MODELS.rec, progress),
      fetch(new URL('./models/dict.txt', import.meta.url)).then((r) => r.text()),
    ]);
    return PaddleOcrService.createInstance({
      ort,
      modelPreset: 'PP-OCRv5_mobile',
      detection: { modelBuffer: det },
      recognition: { modelBuffer: rec, charactersDictionary: parseRecognitionDictionary(dict) },
    });
  })().catch((err) => { ready = null; throw err; });
  return ready;
}

onmessage = async ({ data }) => {
  try {
    const ocr = await load();
    if (data.type === 'warm') return;
    postMessage({ type: 'reading' });
    const found = await ocr.recognize({ width: data.width, height: data.height, data: new Uint8Array(data.pixels) }, READ_OPTIONS);
    // The short side of a line's box is its letter height: how prominent the text is.
    const lines = found.map((r) => ({
      text: r.text,
      height: Math.min(r.box.width, r.box.height),
      confidence: r.confidence,
    }));
    postMessage({ type: 'done', id: data.id, lines });
  } catch (err) {
    postMessage({ type: 'error', id: data.id, message: String(err?.message || err) });
  }
};
