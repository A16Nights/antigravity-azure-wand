import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { saveWorkflow, loadWorkflow, listWorkflows } from "../lib/workflow-cache.mjs";

test("Wave3: wand workflow-cache persists, loads, and lists deterministic macros", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wand-wf-"));
  try {
    saveWorkflow("daily-check", [{ action: "click", x: 100, y: 200 }], { description: "日常巡检", dir: tmp });
    const loaded = loadWorkflow("daily-check", { dir: tmp });
    assert.equal(loaded.steps.length, 1);
    const list = listWorkflows({ dir: tmp });
    assert.equal(list.length, 1);
    assert.equal(list[0].name, "daily-check");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
