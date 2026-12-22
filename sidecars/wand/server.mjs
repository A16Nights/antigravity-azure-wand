import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { WandStore } from "../../lib/wand-store.mjs";
import { LiveSenseBridge, fetchBridgeStatus, callBridgeReadPage } from "../../lib/live-sense-bridge.mjs";
import {
  readDesktopWindowText,
  readExplorerContext,
  readClipboardText,
  listActiveApps
} from "../../lib/live-sense-desktop.mjs";
import { checkGithubUpdate, applyPluginUpdate } from "../../lib/update-checker.mjs";
import {
  isLeftSidebarEnabled,
  setLeftSidebarEnabled,
  listOwnedPluginsNavState,
  registerSidecarRuntime,
  refreshAntigravityMcpServers,
  injectSidebarToggleWidget
} from "../../lib/sidebar-nav.mjs";
import { handleAzureThemeHttp } from "../../lib/azure-theme.mjs";
import { injectAzureUiKit } from "../../lib/azure-ui-kit.mjs";
import { handleAzureOnboardingHttp, injectAzureOnboarding } from "../../lib/azure-onboarding.mjs";
import { WAND_ONBOARDING_GUIDE } from "./onboarding-guide.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, "..", "..");
const HTML_PATH = path.join(__dirname, "index.html");
const SENSE_TAB_JS_PATH = path.join(__dirname, "sense-tab.js");
const PLUGIN_ID = "azure-wand";
const IS_STANDALONE = process.env.WAND_STANDALONE === "1";
import { getPointerServiceManager } from "../../lib/pointer-lane-service.mjs";
import { testPointerLaneConnection } from "../../lib/pointer-lane.mjs";
import { setPointerApiKey, clearPointerApiKey } from "../../lib/pointer-lane-secrets.mjs";

const store = new WandStore();
const { dataDir } = store;
const pointerServiceManager = getPointerServiceManager();
async function pointerStatus(cfg) {
  const pointerServiceStatus = await pointerServiceManager.status(cfg.pointerLane);
  return { pointerServiceStatus, pointerSecretStatus: store.pointerSecretStatus() };
}
store.ensureInitialized();
const senseBridge = new LiveSenseBridge(() => store.readConfig().liveSense);
senseBridge.reconfigure().catch(() => {});

async function getEffectiveSenseStatus() {
  const local = senseBridge.getStatus();
  if (local.listening) return local;
  const ls = store.readConfig().liveSense;
  if (!ls?.enabled || !ls?.browserBridgeEnabled) return local;
  const remote = await fetchBridgeStatus(ls);
  if (remote && remote.ok) {
    return { ...remote, sharedInstance: true, lastError: "" };
  }
  return local;
}

async function readPageEffective(params, ls) {
  if (senseBridge._listening) {
    return senseBridge.requestReadPage(params, ls);
  }
  return callBridgeReadPage(ls, params);
}

const PORT = parseInt(
  process.env.ANTIGRAVITY_SIDECAR_WEB_PORT || process.env.PORT || "18799",
  10
);
const TOKEN = (
  process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN ||
  process.env.ANTIGRAVITY_SIDECAR_AUTH_TOKEN ||
  process.env.ANTIGRAVITY_SIDECAR_WEB_TOKEN ||
  ""
).trim();

function sendJson(res, status, data) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(data));
}

function isAllowedLocalOrigin(req) {
  const origin = String(req.headers?.origin || "").trim();
  if (!origin) return true;
  if (origin.toLowerCase() === "null") return false;
  try {
    const u = new URL(origin);
    const h = u.hostname.toLowerCase();
    return h === "127.0.0.1" || h === "localhost" || h === "::1" || h === "[::1]";
  } catch {
    return false;
  }
}

function safeTokenEqual(a, b) {
  const ba = Buffer.from(String(a || ""), "utf8");
  const bb = Buffer.from(String(b || ""), "utf8");
  if (ba.length !== bb.length || ba.length === 0) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function readBody(req, maxBytes = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    req.on("data", (c) => {
      if (settled) return;
      const buf = Buffer.isBuffer(c) ? c : Buffer.from(String(c), "utf8");
      total += buf.length;
      if (total > maxBytes) {
        settled = true;
        req.destroy();
        const err = new Error("Body too large");
        err.statusCode = 413;
        reject(err);
        return;
      }
      chunks.push(buf);
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        const err = new Error("Invalid JSON");
        err.statusCode = 400;
        reject(err);
      }
    });
    req.on("error", (e) => {
      if (settled) return;
      settled = true;
      reject(e);
    });
  });
}

function checkAuth(req, url) {
  if (!isAllowedLocalOrigin(req)) return false;
  if (!TOKEN) return true;
  const hdr = req.headers["x-codeium-sidecar-token"] || req.headers["x-sidecar-token"];
  const q = url.searchParams.get("token");
  return safeTokenEqual(hdr, TOKEN) || safeTokenEqual(q, TOKEN);
}

let actualPort = PORT;
function getWebUrl() {
  return TOKEN
    ? `http://127.0.0.1:${actualPort}/?token=${encodeURIComponent(TOKEN)}`
    : `http://127.0.0.1:${actualPort}/`;
}

function buildState() {
  const pkg = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, "plugin.json"), "utf8"));
  const meta = store.getMeta();
  if (!meta.tools.some((tool) => tool.name === "run_script")) {
    meta.tools = [...meta.tools, {
      name: "run_script", group: "other", lite: true, label: "单次脚本多步执行（run_script）",
      desc: "一次调用中用脚本串联多步工具操作，支持条件分支与会话状态复用"
    }];
  }
  return {
    version: pkg.version || "1.0.0",
    config: store.readConfig(),
    meta,
    platform: process.platform,
    webUrl: getWebUrl()
  };
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", `http://127.0.0.1:${actualPort}`);
  const pathname = url.pathname;

  if (pathname === "/healthz") {
    sendJson(res, 200, { ok: true, service: "azure-wand-console" });
    return;
  }

  if (req.method === "GET" && (pathname === "/" || pathname === "/index.html")) {
    const html = fs.readFileSync(HTML_PATH, "utf8");
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    const withToggle = IS_STANDALONE ? html : injectSidebarToggleWidget(html, PLUGIN_ID);
    res.end(injectAzureOnboarding(injectAzureUiKit(withToggle, PLUGIN_ID), "azure-wand", WAND_ONBOARDING_GUIDE));
    return;
  }

  if (req.method === "GET" && ["/sense-tab.js", "/pointer-lane.js"].includes(pathname)) {
    const js = fs.readFileSync(pathname === "/sense-tab.js" ? SENSE_TAB_JS_PATH : path.join(__dirname, "pointer-lane.js"), "utf8");
    res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8", "Cache-Control": "no-store" });
    res.end(js);
    return;
  }

  if (pathname.startsWith("/api/")) {
    const origin = req.headers.origin;
    if (!checkAuth(req, url) || (origin && origin !== `http://${req.headers.host}`)) {
      sendJson(res, 401, { ok: false, error: "Unauthorized" });
      return;
    }
    try {
      if (req.method === "GET" && pathname === "/api/check-update") {
        const force = url.searchParams.get("force") === "1";
        const info = await checkGithubUpdate({ pluginRoot: PLUGIN_ROOT, repo: "A16Nights/antigravity-azure-wand", force, selfUpdateSupported: true });
        sendJson(res, 200, info);
        return;
      }
      if (req.method === "POST" && pathname === "/api/apply-update") {
        const body = await readBody(req).catch(() => ({}));
        const pluginRoot = PLUGIN_ROOT;
        const result = await applyPluginUpdate({
          pluginRoot,
          repo: "A16Nights/antigravity-azure-wand",
          force: Boolean(body?.force),
          allowDirtyGit: false,
          backupFiles: [store.configPath],
          backupBaseDir: path.join(path.dirname(store.configPath), "backups"),
        });
        const conflict = ["DIRTY_WORKTREE", "UPDATE_IN_PROGRESS"].includes(result.code);
        sendJson(res, result.ok ? 200 : conflict ? 409 : 500, result);
        return;
      }
      if (await handleAzureThemeHttp(req, res)) return;
    if (await handleAzureOnboardingHttp(req, res, "azure-wand", WAND_ONBOARDING_GUIDE.version)) return;

      if (req.method === "GET" && pathname === "/api/sidebar-nav") {
        sendJson(res, 200, {
          ok: true,
          pluginId: PLUGIN_ID,
          showInLeftSidebar: isLeftSidebarEnabled(PLUGIN_ID),
          plugins: listOwnedPluginsNavState()
        });
        return;
      }
      if (req.method === "POST" && pathname === "/api/sidebar-nav") {
        const body = await readBody(req);
        const targetId = String(body.pluginId || PLUGIN_ID).trim();
        const nextVal = Boolean(body.showInLeftSidebar);
        const saved = setLeftSidebarEnabled(targetId, nextVal);
        let refreshed = false;
        try { refreshed = Boolean(await refreshAntigravityMcpServers()); } catch {}
        sendJson(res, 200, {
          ok: true,
          pluginId: targetId,
          showInLeftSidebar: nextVal,
          refreshed,
          config: saved,
          plugins: listOwnedPluginsNavState()
        });
        return;
      }

      if (req.method === "GET" && pathname === "/api/state") {
        const state = buildState();
        sendJson(res, 200, { ok: true, ...state, ...await pointerStatus(state.config) });
        return;
      }
      if (req.method === "GET" && pathname === "/api/pointer/status") {
        sendJson(res, 200, { ok: true, ...await pointerStatus(store.readConfig()) });
        return;
      }
      if (req.method === "POST" && pathname.startsWith("/api/pointer/")) {
        const cfg = store.readConfig();
        switch (pathname) {
          case "/api/pointer/start":
          case "/api/pointer/stop": {
            const result = pathname.endsWith("/start")
              ? await pointerServiceManager.start(cfg.pointerLane)
              : await pointerServiceManager.stop();
            sendJson(res, 200, { ...result, ...await pointerStatus(store.readConfig()) });
            break;
          }
          case "/api/pointer/test":
            sendJson(res, 200, await testPointerLaneConnection({ config: cfg.pointerLane, dataDir }));
            break;
          case "/api/pointer/key": {
            const { apiKey } = await readBody(req);
            setPointerApiKey(dataDir, apiKey);
            sendJson(res, 200, store.pointerSecretStatus());
            break;
          }
          case "/api/pointer/key/clear":
            clearPointerApiKey(dataDir);
            sendJson(res, 200, store.pointerSecretStatus());
            break;
          default:
            sendJson(res, 404, { ok: false, error: "Not found" });
        }
        return;
      }
      if (req.method === "POST" && pathname === "/api/config") {
        const body = await readBody(req);
        const config = store.updateConfig(body);
        const reconf = await senseBridge.reconfigure();
        const effectiveStatus = await getEffectiveSenseStatus();
        const finalReconf = !reconf.ok && effectiveStatus.sharedInstance
          ? { ok: true, port: effectiveStatus.port, sharedInstance: true }
          : reconf;
        sendJson(res, 200, {
          ok: true,
          config,
          ...await pointerStatus(store.readConfig()),
          senseStatus: effectiveStatus,
          senseBridgeReconfigure: finalReconf
        });
        return;
      }
      if (req.method === "POST" && pathname === "/api/preset") {
        const body = await readBody(req);
        const config = store.applyPreset(String(body.presetId || ""));
        sendJson(res, 200, { ok: true, config });
        return;
      }
      if (req.method === "POST" && pathname === "/api/reset") {
        const config = store.resetConfig();
        const reconf = await senseBridge.reconfigure();
        const effectiveStatus = await getEffectiveSenseStatus();
        sendJson(res, 200, {
          ok: true,
          config,
          senseStatus: effectiveStatus,
          senseBridgeReconfigure: !reconf.ok && effectiveStatus.sharedInstance ? { ok: true, sharedInstance: true } : reconf
        });
        return;
      }
      if (req.method === "GET" && pathname === "/api/sense/status") {
        const effectiveStatus = await getEffectiveSenseStatus();
        sendJson(res, 200, {
          ...effectiveStatus,
          extensionDir: path.join(PLUGIN_ROOT, "browser-extension")
        });
        return;
      }
      if (req.method === "POST" && pathname === "/api/sense/rotate-token") {
        const config = store.rotateLiveSenseToken();
        sendJson(res, 200, { ok: true, config });
        return;
      }
      if (req.method === "POST" && pathname === "/api/sense/reset") {
        const config = store.resetLiveSenseConfig();
        await senseBridge.reconfigure();
        const effectiveStatus = await getEffectiveSenseStatus();
        sendJson(res, 200, { ok: true, config, senseStatus: effectiveStatus });
        return;
      }
      if (req.method === "POST" && pathname === "/api/sense/open-ext-dir") {
        const extDir = path.join(PLUGIN_ROOT, "browser-extension");
        if (process.platform === "win32") {
          spawn("explorer.exe", [extDir], { detached: true, stdio: "ignore", windowsHide: true }).unref();
        }
        sendJson(res, 200, { ok: true, extensionDir: extDir });
        return;
      }
      if (req.method === "POST" && pathname === "/api/sense/test") {
        const body = await readBody(req);
        const kind = String(body.kind || "page");
        const ls = store.readConfig().liveSense;
        if (!ls?.enabled) {
          sendJson(res, 200, {
            ok: true,
            kind,
            result: { ok: false, disabled: true, error: "原生直读总开关当前已关闭，请先开启后再试读" }
          });
          return;
        }
        let result;
        if (kind === "page") {
          result = await readPageEffective({ url: body.url, tabId: body.tabId }, ls);
        } else if (kind === "foreground") {
          result = await readDesktopWindowText({ foregroundOnly: true }, ls);
        } else if (kind === "window") {
          result = await readDesktopWindowText({ hwnd: body.hwnd, title: body.title, processName: body.processName }, ls);
        } else if (kind === "explorer") {
          result = await readExplorerContext(ls);
        } else if (kind === "clipboard") {
          result = await readClipboardText(ls);
        } else if (kind === "processes") {
          result = await listActiveApps(ls);
        } else if (kind === "context") {
          const [browserStatus, explorer, clipboard, foreground] = await Promise.all([
            ls.browserBridgeEnabled && ls.contextIncludeBrowser ? getEffectiveSenseStatus() : Promise.resolve({ skipped: true }),
            ls.explorerEnabled && ls.contextIncludeExplorer ? readExplorerContext(ls) : Promise.resolve({ skipped: true }),
            ls.clipboardEnabled && ls.contextIncludeClipboard ? readClipboardText(ls) : Promise.resolve({ skipped: true }),
            ls.desktopUiaEnabled && ls.contextIncludeForegroundText ? readDesktopWindowText({ foregroundOnly: true }, ls) : Promise.resolve({ skipped: true })
          ]);
          const browserActivePage = ls.browserBridgeEnabled && ls.contextIncludeBrowser && ls.contextIncludeBrowserBody && browserStatus.connected
            ? await readPageEffective({ maxChars: ls.contextBrowserBodyMaxChars }, ls)
            : { skipped: true };
          result = { ok: true, browserStatus, browserActivePage, explorer, clipboard, foreground };
        } else {
          result = { ok: false, error: `未知测试类型: ${kind}` };
        }
        sendJson(res, 200, { ok: true, kind, result });
        return;
      }
      if (req.method === "POST" && pathname === "/api/preview") {
        const body = await readBody(req);
        const kind = body.kind === "progress" ? "progress" : "indicator";
        const result = await store.triggerVisualPreview(kind);
        sendJson(res, 200, result);
        return;
      }
      if (req.method === "POST" && pathname === "/api/selftest") {
        const report = await store.runSelfTest();
        sendJson(res, 200, { ok: true, report });
        return;
      }
      if (req.method === "GET" && pathname === "/api/windows") {
        const result = await store.listDesktopWindows();
        sendJson(res, 200, result);
        return;
      }
      if (req.method === "GET" && pathname.startsWith("/api/cursor-preview/")) {
        const stateId = decodeURIComponent(pathname.slice("/api/cursor-preview/".length)).replace(/[^a-z0-9_-]/gi, "");
        const explicitPack = String(url.searchParams.get("pack") || "").trim();
        const filePath = store.resolveCursorPreviewPath(stateId, store.readConfig(), explicitPack);
        if (!filePath || !fs.existsSync(filePath)) {
          res.writeHead(404);
          res.end();
          return;
        }
        res.writeHead(200, {
          "Content-Type": "image/png",
          "Cache-Control": "no-store"
        });
        fs.createReadStream(filePath).pipe(res);
        return;
      }
      if (req.method === "POST" && pathname === "/api/cursor-packs/import-path") {
        const body = await readBody(req);
        const result = store.importExternalCursorPack({
          sourcePath: String(body.sourcePath || "").trim(),
          packName: String(body.packName || "").trim(),
          desc: String(body.desc || "").trim(),
          activate: body.activate !== false
        });
        sendJson(res, 200, result);
        return;
      }
      if (req.method === "POST" && pathname === "/api/cursor-packs/import-files") {
        const body = await readBody(req, 32 * 1024 * 1024);
        const result = store.importUploadedCursorFiles({
          files: Array.isArray(body.files) ? body.files : [],
          packName: String(body.packName || "").trim(),
          desc: String(body.desc || "").trim(),
          activate: body.activate !== false
        });
        sendJson(res, 200, result);
        return;
      }
      if (req.method === "POST" && pathname === "/api/cursor-packs/delete") {
        const body = await readBody(req);
        const result = store.deleteCursorPack(String(body.packId || ""));
        sendJson(res, 200, result);
        return;
      }
      if (req.method === "POST" && pathname === "/api/independent/test") {
        const body = await readBody(req);
        const result = await store.previewIndependentCursor({
          state: String(body.state || "pointer"),
          x: body.x,
          y: body.y
        });
        sendJson(res, 200, result);
        return;
      }
      if (req.method === "POST" && pathname === "/api/independent/hide") {
        const result = await store.hideIndependentCursor();
        sendJson(res, 200, result);
        return;
      }
      if (req.method === "GET" && pathname === "/api/independent/status") {
        const result = await store.getIndependentStatus();
        sendJson(res, 200, result);
        return;
      }

      sendJson(res, 404, { ok: false, error: "Not found" });
    } catch (err) {
      const status = Number(err?.statusCode) || 400;
      sendJson(res, status, { ok: false, error: err?.message || String(err) });
    }
    return;
  }

  sendJson(res, 404, { ok: false, error: "Not found" });
});

function startServer(port) {
  server.listen(port, "127.0.0.1", () => {
    const addr = server.address();
    actualPort = typeof addr === "object" && addr ? addr.port : port;
    if (!IS_STANDALONE) registerSidecarRuntime(PLUGIN_ID, { port: actualPort, url: getWebUrl() });
    console.log(`[azure-wand] console listening on http://127.0.0.1:${actualPort}`);
  });
}

server.on("error", (err) => {
  if (err?.code === "EADDRINUSE") {
    startServer(0);
    return;
  }
  console.error("[azure-wand] server error:", err);
  process.exit(1);
});

startServer(PORT);
