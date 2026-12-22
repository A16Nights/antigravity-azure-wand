import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";

function secretPath(dataDir) {
  const dir = dataDir || process.env.AZURE_WAND_DATA_DIR || path.join(os.homedir(), ".gemini", "azure-wand");
  return path.join(dir, "pointer-secrets.json");
}

function resolveKey(dataDir) {
  const env = process.env.AZURE_WAND_POINTER_API_KEY?.trim();
  if (env) return { key: env, source: "env" };
  try {
    const value = JSON.parse(fs.readFileSync(secretPath(dataDir), "utf8"))?.apiKey;
    if (typeof value === "string" && value.trim()) return { key: value.trim(), source: "file" };
  } catch (error) {
    if (error.code !== "ENOENT") throw new Error("无法读取 Pointer Lane 密钥文件");
  }
  return { key: "", source: "none" };
}

export function getPointerApiKey(dataDir) {
  return resolveKey(dataDir).key;
}

export function setPointerApiKey(dataDir, key) {
  if (typeof key !== "string") throw new TypeError("API Key 必须为字符串");
  if (!key.trim()) return clearPointerApiKey(dataDir);
  const file = secretPath(dataDir);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify({ apiKey: key.trim() }), { flag: "wx", mode: 0o600 });
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
  return getPointerSecretStatus(dataDir);
}

export function clearPointerApiKey(dataDir) {
  fs.rmSync(secretPath(dataDir), { force: true });
  return getPointerSecretStatus(dataDir);
}

export function getPointerSecretStatus(dataDir) {
  const { key, source } = resolveKey(dataDir);
  const masked = key.length > 8 ? `${key.slice(0, 4)}****${key.slice(-4)}` : key ? "****" : "";
  return { hasKey: Boolean(key), masked, source };
}

export function scrubSecret(text, secret) {
  const message = String(text ?? "");
  return secret ? message.replaceAll(secret, "[REDACTED]") : message;
}
