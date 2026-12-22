import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { captureWindowDiff, compareImageBuffers } from '../lib/action-diff.mjs';
import { sanitizeLiveSenseConfig } from '../lib/live-sense-config.mjs';
import { LiveSenseBridge } from '../lib/live-sense-bridge.mjs';
import { normalizePointerLaneConfig } from '../lib/pointer-lane-config.mjs';
import { setPointerApiKey, getPointerSecretStatus, clearPointerApiKey, scrubSecret } from '../lib/pointer-lane-secrets.mjs';
import { locateVisualTarget, parseCoordinateReply } from '../lib/pointer-lane.mjs';

test('Action-with-Diff compares content, not buffer identity', () => {
  const before = Buffer.from('abc');
  const same = compareImageBuffers(before, Buffer.from(before));
  assert.equal(same.changed, false);
  assert.equal(same.changeRatio, 0);
  const different = compareImageBuffers(before, Buffer.from('axc'));
  assert.equal(different.changed, true);
  assert.ok(different.changeRatio > 0);
});

for (const failAt of [1, 2]) {
  test(`capture failure #${failAt} preserves the single action result`, async t => {
    let captures = 0;
    const result = { ok: true };
    const action = t.mock.fn(async () => result);
    const { actionResult, changeReceipt } = await captureWindowDiff(async () => {
      if (++captures === failAt) throw Error('capture failed');
      return Buffer.from('frame');
    }, action);
    assert.equal(action.mock.callCount(), 1);
    assert.equal(actionResult, result);
    assert.equal(changeReceipt.error, 'capture failed');
    assert.equal(changeReceipt.changed, undefined);
  });
}

test('DOM actions require an explicit boolean opt-in', () => {
  assert.equal(sanitizeLiveSenseConfig().browserActEnabled, false);
  assert.equal(sanitizeLiveSenseConfig({ browserActEnabled: 'true' }).browserActEnabled, false);
  assert.equal(sanitizeLiveSenseConfig({ browserActEnabled: true }).browserActEnabled, true);
});

for (const reason of ['disabled', 'blocked']) {
  test(`requestAct: ${reason} never reaches the extension`, async t => {
    const cfg = sanitizeLiveSenseConfig({
      enabled: true, browserBridgeEnabled: true, browserActEnabled: reason !== 'disabled',
      domainFilterMode: 'blacklist', domainRules: ['private.test'], actDomainAllowlist: []
    });
    const bridge = new LiveSenseBridge(() => cfg);
    bridge._tabs = [{ id: 7, url: reason === 'blocked' ? 'https://private.test/' : 'https://public.test/' }];
    t.mock.method(bridge, 'isExtensionConnected', () => true);
    const enqueue = t.mock.method(bridge, '_enqueueCommand', async () => ({ ok: false }));
    const reply = await bridge.requestAct({ tabId: 7, action: 'click', selector: '#save' });
    assert.equal(enqueue.mock.callCount(), 0);
    assert.equal(reply.ok, false);
    assert.equal(reply[reason], true);
    assert.match(reply.error, reason === 'disabled' ? /未开启/ : /拦截/);
  });
}

test('Pointer Lane normalizes four modes and defaults to off', () => {
  for (const mode of ['off', 'local_dexter', 'external_api', 'auto']) {
    assert.equal(normalizePointerLaneConfig({ mode: ` ${mode.toUpperCase()} ` }).mode, mode);
  }
  assert.equal(normalizePointerLaneConfig({ mode: 'unknown' }).mode, 'off');
});

function isolatedSecrets(t) {
  const dir = mkdtempSync(join(tmpdir(), 'wand-pointer-'));
  const previous = process.env.AZURE_WAND_POINTER_API_KEY;
  delete process.env.AZURE_WAND_POINTER_API_KEY;
  t.after(() => {
    if (previous !== undefined) process.env.AZURE_WAND_POINTER_API_KEY = previous;
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

test('Pointer Lane masks stored keys, scrubs all occurrences and clears storage', t => {
  const dir = isolatedSecrets(t);
  const key = 'test-secret-1234';
  const masked = { hasKey: true, masked: 'test****1234', source: 'file' };
  assert.deepEqual(setPointerApiKey(dir, key), masked);
  assert.deepEqual(getPointerSecretStatus(dir), masked);
  assert.equal(scrubSecret(`${key} and ${key}`, key), '[REDACTED] and [REDACTED]');
  clearPointerApiKey(dir);
  assert.deepEqual(getPointerSecretStatus(dir), { hasKey: false, masked: '', source: 'none' });
});

test('Pointer Lane parses pixel JSON, converts thousandths and clamps to image bounds', () => {
  const point = (x, y) => ({ found: true, x, y, confidence: 1 });
  assert.deepEqual(parseCoordinateReply('{"x":250,"y":500}', 1600, 900, 'pixel'), point(250, 500));
  assert.deepEqual(parseCoordinateReply('{"x":250,"y":500}', 1600, 900, '1000'), point(400, 450));
  assert.deepEqual(parseCoordinateReply('{"x":-1,"y":999}', 1600, 900, 'pixel'), point(0, 899));
});

for (const mode of ['external_api', 'auto']) {
  test(`Pointer Lane ${mode}: external hit with expected backend order`, async t => {
    const local = 'http://local.test/locate';
    const baseUrl = 'https://vision.test/v1';
    const external = `${baseUrl}/chat/completions`;
    const calls = [];
    const hit = { found: true, x: 42, y: 25, confidence: 0.9 };
    const result = await locateVisualTarget({
      dataDir: isolatedSecrets(t), instruction: 'Save', imageBase64: 'YWJj', imageWidth: 100, imageHeight: 80,
      config: { mode, localDexter: { url: local }, externalApi: { baseUrl, model: 'mock' } },
      fetchImpl: async url => {
        calls.push(url);
        if (url === local) throw Error('local unavailable');
        return Response.json({ choices: [{ message: { content: JSON.stringify(hit) } }] });
      }
    });
    assert.deepEqual(calls, mode === 'auto' ? [local, external] : [external]);
    assert.deepEqual(result, { ok: true, backend: 'external_api', ...hit });
  });
}
