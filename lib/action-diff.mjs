import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

const sampleLimit = 4096;
function check(buffer) {
  if (!Buffer.isBuffer(buffer)) throw new TypeError('Expected an image Buffer');
  return buffer;
}

export function computeImageFingerprint(buffer) {
  const { length } = check(buffer);
  const count = Math.min(length, sampleLimit);
  let hash = 2166136261;
  for (let i = 0; i < count; i++) {
    hash = Math.imul(hash ^ buffer[Math.floor(i * length / count)], 16777619);
  }
  return { sample: (hash >>> 0).toString(16).padStart(8, '0'),
    sha256: createHash('sha256').update(buffer).digest('hex'), length };
}

// Encoded byte difference, not a percentage of changed pixels. Count a missing
// suffix in full; use native equality to catch edits between samples.
export function compareImageBuffers(beforeBuf, afterBuf) {
  const start = performance.now();
  const a = check(beforeBuf).length, b = check(afterBuf).length;
  const common = Math.min(a, b), count = Math.min(common, sampleLimit);
  const byteDelta = Math.abs(b - a);
  let differences = 0;
  for (let i = 0; i < count; i++) {
    const offset = Math.floor(i * common / count);
    if (beforeBuf[offset] !== afterBuf[offset]) differences++;
  }
  const changed = !!(differences || byteDelta) || !beforeBuf.equals(afterBuf);
  const estimate = byteDelta + (count ? differences * common / count : 0);
  return { changed, changeRatio: changed ? Math.max(1, estimate) / Math.max(a, b) : 0,
    byteDelta, elapsedMs: performance.now() - start };
}

export async function captureWindowDiff(captureFn, actionFn, { delayMs = 0 } = {}) {
  const start = performance.now();
  const capture = async () => {
    const buffer = check(await captureFn());
    if (!buffer.length) throw Error('Empty screenshot');
    return buffer;
  };
  let before, error;
  try { before = await capture(); } catch (e) { error = String(e?.message ?? e); }
  // Never catch or retry an action as a consequence of capture failure.
  const actionResult = await actionFn();
  if (before) {
    try {
      if (delayMs > 0) await sleep(delayMs);
      const { changed, changeRatio } = compareImageBuffers(before, await capture());
      return { actionResult, changeReceipt: { changed, changeRatio, elapsedMs: Math.round(performance.now() - start) } };
    } catch (e) { error = String(e?.message ?? e); }
  }
  return { actionResult, changeReceipt: { error, elapsedMs: Math.round(performance.now() - start) } };
}
