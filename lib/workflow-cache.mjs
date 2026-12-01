// 苍蓝魔杖 · 确定性操作宏录制与缓存库（Wave 3 · 借鉴 Stagehand Action Cache）
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

export function defaultWorkflowsDir() {
  if (process.env.AZURE_WAND_WORKFLOWS_DIR) {
    return path.resolve(process.env.AZURE_WAND_WORKFLOWS_DIR);
  }
  return path.join(os.homedir(), ".gemini", "azure-wand", "workflows");
}

function sanitizeWorkflowName(name) {
  const clean = String(name || "").trim().replace(/[^a-zA-Z0-9_\-\u4e00-\u9fa5]/g, "_").slice(0, 64);
  if (!clean) throw new Error("无效的工作流名称");
  return clean;
}

export function saveWorkflow(name, steps = [], { description = "", dir = defaultWorkflowsDir() } = {}) {
  const safe = sanitizeWorkflowName(name);
  if (!Array.isArray(steps) || steps.length === 0) {
    throw new Error("工作流步骤不能为空");
  }
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, `${safe}.json`);
  const record = {
    version: 1,
    name: safe,
    description: String(description || "").slice(0, 300),
    updatedAt: new Date().toISOString(),
    steps
  };
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(record, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, filePath);
  return record;
}

export function loadWorkflow(name, { dir = defaultWorkflowsDir() } = {}) {
  const safe = sanitizeWorkflowName(name);
  const filePath = path.join(dir, `${safe}.json`);
  if (!fs.existsSync(filePath)) return null;
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

export function listWorkflows({ dir = defaultWorkflowsDir() } = {}) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .sort()
    .map((f) => {
      try {
        const rec = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"));
        return { name: rec.name || f.slice(0, -5), description: rec.description || "", stepCount: Array.isArray(rec.steps) ? rec.steps.length : 0, updatedAt: rec.updatedAt || "" };
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}
