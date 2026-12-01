import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildSomIndex } from "../engine/mcp/som.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

test("Wave2 P1: buildSomIndex numbers actionable UIA nodes with center coords", () => {
  const tree = [
    {
      name: "Submit",
      controlType: "Button",
      rect: { x: 100, y: 200, w: 80, h: 30 },
      children: [
        { name: "Tiny", controlType: "Text", rect: { x: 10, y: 10, w: 2, h: 2 } },
        { name: "Search", controlType: "Edit", rect: { x: 300, y: 50, w: 200, h: 24 } }
      ]
    }
  ];
  const som = buildSomIndex(tree);
  assert.equal(som.count, 2);
  assert.equal(som.marks[0].id, 1);
  assert.equal(som.marks[0].cx, 140);
  assert.equal(som.marks[0].cy, 215);
  assert.ok(som.legend.includes('[2] Edit "Search" @ (400, 62)'));
});

test("Wave2 P1: mcp-independent exposes wait_for action", () => {
  const src = fs.readFileSync(path.join(ROOT, "mcp-independent.mjs"), "utf8");
  assert.ok(src.includes('"wait_for"'));
  assert.ok(src.includes("waitTitle"));
});
