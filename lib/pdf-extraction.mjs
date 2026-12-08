import { Worker } from 'node:worker_threads';
import { VendorError, abortedError, throwIfAborted } from './util.mjs';

let running = 0;

export async function readLocalPdf(bytes, maxPages, signal) {
  throwIfAborted(signal);
  if (running >= 2) throw new VendorError('Two local PDF reads are already running', { code: 'PDF_BUSY' });
  running++;
  let worker;
  let cancel;
  try {
    worker = new Worker(new URL('./pdf-extraction-thread.mjs', import.meta.url), {
      workerData: { bytes, maxPages },
      transferList: [bytes.buffer],
      execArgv: [],
      stdout: true,
      stderr: true,
      resourceLimits: { maxOldGenerationSizeMb: 128, maxYoungGenerationSizeMb: 16, stackSizeMb: 4 },
    });
    // A dependency's diagnostics must never enter the MCP stdio stream.
    worker.stdout.resume();
    worker.stderr.resume();
    return await new Promise((resolve, reject) => {
      cancel = () => reject(abortedError(signal));
      signal?.addEventListener('abort', cancel, { once: true });
      worker.once('message', result => {
        if (result.error) reject(new VendorError(result.error, { code: result.code }));
        else resolve(result);
      });
      worker.once('error', error =>
        reject(new VendorError('Local PDF parser failed', { code: 'INVALID_RESPONSE', cause: error })));
      worker.once('exit', () =>
        reject(new VendorError('Local PDF parser exited before returning text', { code: 'INVALID_RESPONSE' })));
      if (signal?.aborted) cancel();
    });
  } finally {
    if (cancel) signal?.removeEventListener('abort', cancel);
    try {
      await worker?.terminate();
    } finally {
      running--;
    }
  }
}
