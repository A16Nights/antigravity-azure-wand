import fs from "node:fs";
import path from "node:path";

export const UI_PREFS_FILE = "dsh-ui-prefs.json";
export const DEFAULT_UI_PREFS = Object.freeze({
  showInSidebar: true,
  showInRightSidebar: true
});

function sanitizePrefs(raw) {
  const src = raw && typeof raw === "object" ? raw : {};
  return {
    showInSidebar: typeof src.showInSidebar === "boolean" ? src.showInSidebar : DEFAULT_UI_PREFS.showInSidebar,
    showInRightSidebar:
      typeof src.showInRightSidebar === "boolean" ? src.showInRightSidebar : DEFAULT_UI_PREFS.showInRightSidebar
  };
}

function atomicWrite(filePath, data) {
  const tmp = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), "utf8");
  fs.renameSync(tmp, filePath);
}

export function createUiPrefsStore(dataDir) {
  const filePath = path.join(dataDir, UI_PREFS_FILE);
  let cached = null;

  function read() {
    if (cached) return { ...cached };
    let loaded = null;
    try {
      if (fs.existsSync(filePath)) {
        loaded = sanitizePrefs(JSON.parse(fs.readFileSync(filePath, "utf8")));
      }
    } catch {
      loaded = null;
    }
    cached = loaded || { ...DEFAULT_UI_PREFS };
    return { ...cached };
  }

  function write(next) {
    cached = sanitizePrefs({ ...read(), ...(next && typeof next === "object" ? next : {}) });
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      atomicWrite(filePath, cached);
    } catch {}
    return { ...cached };
  }

  return { filePath, read, write };
}

function sendJson(res, status, data) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(data));
}

function readBody(req, maxBytes = 64 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (c) => {
      const buf = Buffer.isBuffer(c) ? c : Buffer.from(String(c), "utf8");
      total += buf.length;
      if (total > maxBytes) {
        req.destroy();
        reject(new Error("Body too large"));
        return;
      }
      chunks.push(buf);
    });
    req.on("end", () => {
      try {
        const raw = Buffer.concat(chunks).toString("utf8").trim();
        resolve(raw ? JSON.parse(raw) : {});
      } catch (e) {
        reject(e);
      }
    });
    req.on("error", reject);
  });
}

export async function handleUiStateRequest(runtime, prefs, req, res, maybeUrl) {
  const url = maybeUrl instanceof URL
    ? maybeUrl
    : new URL(typeof req?.url === "string" && req.url ? req.url : "/", "http://localhost");
  const method = String(req.method || "GET").toUpperCase();

  if (method === "GET") {
    let ensureError = "";
    if (url.searchParams.get("ensure") === "1") {
      try {
        await runtime?.ensureConsole?.();
      } catch (e) {
        ensureError = e?.message || String(e);
      }
    }
    const state = runtime?.getState?.() || {};
    const current = prefs.read();
    return sendJson(res, 200, {
      ok: true,
      showInSidebar: current.showInSidebar,
      showInRightSidebar: current.showInRightSidebar,
      running: Boolean(state.running),
      url: state.url || "",
      port: state.port || 0,
      dataDir: state.dataDir || "",
      ...(ensureError ? { error: ensureError } : {})
    });
  }

  if (method === "POST") {
    let body;
    try {
      body = await readBody(req);
    } catch {
      return sendJson(res, 400, { ok: false, error: "Invalid JSON body" });
    }
    const fields = {};
    for (const key of ["showInSidebar", "showInRightSidebar"]) {
      if (key in body) {
        if (typeof body[key] !== "boolean") {
          return sendJson(res, 400, { ok: false, error: `Field "${key}" must be a boolean` });
        }
        fields[key] = body[key];
      }
    }
    const saved = Object.keys(fields).length ? prefs.write(fields) : prefs.read();
    return sendJson(res, 200, { ok: true, ...saved });
  }

  return sendJson(res, 405, { ok: false, error: "Method not allowed" });
}
