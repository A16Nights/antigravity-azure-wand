import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WandStore } from "../lib/wand-store.mjs";
import { normalizeSettings, repairStaleSettings } from "../engine/mcp/settings.mjs";
import { TakeoverControl, HUMAN_INPUT_PAUSED, STOPPED } from "../engine/mcp/takeover.mjs";
import { createScriptRunner } from "../engine/mcp/script-runner.mjs";

function settings(humanInputAutoYield = false, humanInputCooldownMs = 3000, humanInputMoveThresholdPx = 12) {
  return { humanInputAutoYield, humanInputCooldownMs, humanInputMoveThresholdPx };
}

function checkSettings(actual, expected = settings()) {
  for (const [key, value] of Object.entries(expected)) assert.equal(actual[key], value, key);
}

test("human yield: strict defaults, repair malformed settings and persist legal boundaries", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "wand-yield-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new WandStore(dir);
  checkSettings(store.ensureInitialized());
  checkSettings(normalizeSettings());
  for (const invalid of [settings("true", "3000", "12"), settings(1, 499, 81), settings(null, 30001, 3), settings({}, 500.5, 4.5)]) {
    for (const [key, value] of Object.entries(invalid)) {
      assert.throws(() => normalizeSettings({ [key]: value }), new RegExp(key));
    }
    const { value, repaired } = repairStaleSettings(invalid);
    assert.deepEqual(value, {});
    assert.equal(repaired.length, 3);
    checkSettings(normalizeSettings(value));
    writeFileSync(store.configPath, JSON.stringify({ ...invalid, indicatorIdleMs: 900 }));
    const read = store.readConfig();
    checkSettings(read);
    assert.equal(read.indicatorIdleMs, 900);
  }
  for (const valid of [settings(true, 500, 4), settings(false, 30000, 80), settings(true, 4500, 18)]) {
    assert.deepEqual(repairStaleSettings(valid).repaired, []);
    checkSettings(normalizeSettings(valid), valid);
    checkSettings(store.updateConfig(valid), valid);
    checkSettings(new WandStore(dir).readConfig(), valid);
  }
});

test("human_input is opt-in and blocks desktop input only through the cooldown", async (t) => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const stops = [];
  const control = new TakeoverControl({ configFile: null, stateFile: null, activityFile: null,
    onStop: error => stops.push(error.message) });
  control.disabledForTest = true;
  t.after(() => control.close());
  control.handleStopEvent("human_input");
  assert.equal(control.isHumanYieldActive(), false);
  assert.deepEqual(stops, []);
  control.config = normalizeSettings(settings(true, 1500));
  control.handleStopEvent("human_input");
  assert.equal(HUMAN_INPUT_PAUSED, "COMPUTER_USE_PAUSED_BY_HUMAN_INPUT: Auto-paused because physical human mouse/keyboard input was detected. Yield control to the user and do not force desktop input during the cooldown window.");
  assert.deepEqual(stops, [HUMAN_INPUT_PAUSED]);
  assert.equal(control.paused, false);
  now += 1499;
  assert.equal(control.isHumanYieldActive(), true);
  await assert.rejects(control.begin(), { message: HUMAN_INPUT_PAUSED });
  now++;
  assert.equal(control.isHumanYieldActive(), false);
  await control.begin();
  await control.end();
});

async function execute(runner, code, options = {}) {
  const response = await runner.run({ code, ...options });
  const [text, ...images] = response.content;
  assert.equal(text.type, "text");
  const body = JSON.parse(text.text);
  assert.equal(Boolean(response.isError), !body.ok);
  return { ...body, images };
}

test("run_script: top-level await, shortcuts, persistent session state, reset and isolated globals", async () => {
  const calls = [];
  const runner = createScriptRunner({ callAction(name, args) {
    calls.push([name, args]);
    return name === "list_windows" ? [{ id: 42 }] : { title: "Editor" };
  } });
  const first = await execute(runner, `
    const [target] = await wand.listWindows();
    wand.state.window = await wand.snapshot({ windowId: target.id });
    return [typeof process, typeof require];`);
  assert.equal(first.ok, true, first.error);
  assert.deepEqual(first.result, ["undefined", "undefined"]);
  assert.deepEqual(calls, [["list_windows", {}], ["snapshot", { windowId: 42 }]]);
  assert.equal(first.stepsExecuted, 2);
  const read = "return wand.state;";
  assert.deepEqual((await execute(runner, read)).result, { window: { title: "Editor" } });
  assert.deepEqual((await execute(runner, read, { reset: true })).result, {});
});

test("run_script: inspect collects text and forwards screenshot image blocks once", async () => {
  const image = { type: "image", mimeType: "image/png", data: "aW1hZ2U=" };
  const runner = createScriptRunner({ callAction: () => ({ content: [{ type: "text", text: '{"width":640}' }, image] }) });
  const output = await execute(runner, 'inspect("capture", await wand.screenshot());');
  assert.deepEqual(output.logs, ["capture", '{"width":640}']);
  assert.deepEqual(output.images, [image]);
});

test("run_script: tryCall permits recovery from ordinary errors", async () => {
  const runner = createScriptRunner({ callAction(name) {
    if (name === "find") throw Error("not found");
    return name;
  } });
  const output = await execute(runner, `
    const lookup = await wand.tryCall("find");
    if (!lookup.ok) return [lookup.error, await wand.snapshot()];`);
  assert.deepEqual(output.result, ["not found", "snapshot"]);
});

for (const [flag, message] of [["stoppedByUser", STOPPED], ["pausedByHuman", HUMAN_INPUT_PAUSED]]) {
  test(`run_script: tryCall cannot swallow ${flag}`, async () => {
    const calls = [];
    const runner = createScriptRunner({ callAction(name) {
      calls.push(name);
      if (flag === "stoppedByUser") throw Error(message);
      return { isError: true, content: [{ type: "text", text: message }] };
    } });
    const output = await execute(runner, 'try { await wand.tryCall("click"); } catch {} await wand.snapshot();');
    assert.equal(output.ok, false);
    assert.equal(output[flag], true);
    assert.equal(output.error, message);
    assert.deepEqual(calls, ["click"]);
  });
}

test("run_script: forbid recursion and tool management before dispatch", async () => {
  const calls = [];
  const runner = createScriptRunner({ callAction: name => calls.push(name) });
  for (const name of ["run_script", "tools", "windows_computer_use_run_script", "windows_computer_use_tools"]) {
    const output = await execute(runner, `await wand.tryCall("${name}");`);
    assert.match(output.error, /forbidden script action/i);
  }
  assert.deepEqual(calls, []);
});

test("run_script: maxSteps blocks the next dispatch and timeoutMs interrupts a stalled script", { timeout: 10000 }, async () => {
  const calls = [];
  const runner = createScriptRunner({ callAction: name => calls.push(name) });
  const limited = await execute(runner, "await wand.snapshot(); await wand.click();", { maxSteps: 1 });
  assert.match(limited.error, /SCRIPT_STEP_LIMIT/);
  assert.deepEqual(calls, ["snapshot"]);
  const timed = await execute(runner, "await new Promise(() => {}); await wand.click();", { timeoutMs: 1000 });
  assert.match(timed.error, /SCRIPT_TIMEOUT/);
  assert.deepEqual(calls, ["snapshot"]);
});
