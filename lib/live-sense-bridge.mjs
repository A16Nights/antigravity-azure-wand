import http from "node:http";
import crypto from "node:crypto";
import {
  LIVE_SENSE_DEFAULTS,
  isUrlAllowed,
  redactSensitiveText
} from "./live-sense-config.mjs";

function safeTokenEqual(a, b) {
  const ba = Buffer.from(String(a || ""), "utf8");
  const bb = Buffer.from(String(b || ""), "utf8");
  if (ba.length !== bb.length || ba.length === 0) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function isAllowedBridgeOrigin(origin) {
  const o = String(origin || "").trim();
  if (!o || o === "null") return true;
  if (o.startsWith("chrome-extension://") || o.startsWith("extension://") || o.startsWith("moz-extension://")) {
    return true;
  }
  try {
    const u = new URL(o);
    const h = u.hostname.toLowerCase();
    return h === "127.0.0.1" || h === "localhost" || h === "::1" || h === "[::1]";
  } catch {
    return false;
  }
}

function readJsonBody(req, maxBytes = 8 * 1024 * 1024) {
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
        reject(new Error("Payload too large"));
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
        reject(new Error("Invalid JSON"));
      }
    });
    req.on("error", (e) => {
      if (settled) return;
      settled = true;
      reject(e);
    });
  });
}

function normalizeUrlForMatch(u) {
  try {
    const parsed = new URL(String(u || "").trim());
    parsed.hash = "";
    const p = parsed.pathname.replace(/\/+$/, "") || "/";
    return `${parsed.origin}${p}${parsed.search}`.toLowerCase();
  } catch {
    return String(u || "").trim().toLowerCase().replace(/\/+$/, "");
  }
}

export function matchTabByUrl(tabs = [], targetUrl = "") {
  const cleanTarget = String(targetUrl || "").trim();
  if (!cleanTarget) return null;
  const normTarget = normalizeUrlForMatch(cleanTarget);
  // 1. Exact URL match
  const exact = tabs.find((t) => String(t.url || "").trim() === cleanTarget);
  if (exact) return exact;
  // 2. Normalized URL match (ignore hash & trailing slash)
  const norm = tabs.find((t) => normalizeUrlForMatch(t.url) === normTarget);
  if (norm) return norm;
  // 3. Substring / prefix match
  const partial = tabs.find((t) => {
    const nu = normalizeUrlForMatch(t.url);
    return nu && (nu.startsWith(normTarget) || normTarget.startsWith(nu));
  });
  return partial || null;
}

export class LiveSenseBridge {
  constructor(getLiveSenseConfig) {
    this._getCfg = typeof getLiveSenseConfig === "function"
      ? getLiveSenseConfig
      : () => ({ ...LIVE_SENSE_DEFAULTS });
    this._server = null;
    this._port = 0;
    this._listening = false;
    this._lastError = "";

    this._lastSeenAt = 0;
    this._browserInfo = { name: "", extensionVersion: "", userAgent: "" };
    this._tabs = [];

    this._pendingCommands = [];
    this._pollWaiters = [];
    this._inflight = new Map();
  }

  getCfg() {
    try {
      return this._getCfg() || LIVE_SENSE_DEFAULTS;
    } catch {
      return LIVE_SENSE_DEFAULTS;
    }
  }

  isExtensionConnected() {
    return this._pollWaiters.length > 0 || (this._lastSeenAt > 0 && Date.now() - this._lastSeenAt < 45000);
  }

  getStatus() {
    const cfg = this.getCfg();
    const visibleTabs = (this._tabs || []).filter((t) => !(cfg.skipIncognito && t.incognito));
    return {
      ok: true,
      listening: this._listening,
      port: this._port || cfg.bridgePort,
      lastError: this._lastError,
      connected: this.isExtensionConnected(),
      lastSeenAt: this._lastSeenAt,
      browser: this._browserInfo,
      tabCount: visibleTabs.length,
      tabs: visibleTabs.map((t) => ({
        id: t.id,
        windowId: t.windowId,
        title: t.title || "",
        url: t.url || "",
        active: Boolean(t.active),
        pinned: Boolean(t.pinned),
        audible: Boolean(t.audible),
        incognito: Boolean(t.incognito),
        allowed: isUrlAllowed(t.url, cfg).allowed
      }))
    };
  }

  _checkAuth(req, url) {
    const cfg = this.getCfg();
    if (!cfg.bridgeAuthRequired) return true;
    const hdr = req.headers["x-wand-bridge-token"];
    const q = url.searchParams.get("token");
    return safeTokenEqual(hdr, cfg.bridgeToken) || safeTokenEqual(q, cfg.bridgeToken);
  }

  _flushCommandToWaiter() {
    while (this._pendingCommands.length > 0 && this._pollWaiters.length > 0) {
      const cmd = this._pendingCommands.shift();
      const waiter = this._pollWaiters.shift();
      waiter(cmd);
    }
  }

  _enqueueCommand(command, timeoutMs = 15000) {
    const requestId = `req_${Date.now()}_${crypto.randomBytes(5).toString("hex")}`;
    const payload = { ...command, requestId };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._inflight.delete(requestId);
        this._pendingCommands = this._pendingCommands.filter((c) => c.requestId !== requestId);
        reject(new Error("浏览器扩展响应超时，请确认 Edge 扩展已启用并处于连接状态"));
      }, timeoutMs);
      this._inflight.set(requestId, { resolve, reject, timer });
      this._pendingCommands.push(payload);
      this._flushCommandToWaiter();
    });
  }

  async requestReadPage(params = {}, overrideCfg = null) {
    const cfg = overrideCfg || this.getCfg();
    if (!cfg.enabled || !cfg.browserBridgeEnabled) {
      return { ok: false, disabled: true, error: "浏览器直读桥已在苍蓝魔杖设置中关闭" };
    }
    if (!this.isExtensionConnected()) {
      return {
        ok: false,
        disconnected: true,
        error: `浏览器扩展尚未连接到本机桥接服务 (127.0.0.1:${this._port || cfg.bridgePort})，请在 Edge 中加载苍蓝魔杖浏览器扩展`
      };
    }

    const visibleTabs = (this._tabs || []).filter((t) => !(cfg.skipIncognito && t.incognito));
    const reqUrl = String(params.url || "").trim();
    const reqTabId = Number.isFinite(Number(params.tabId)) ? Math.trunc(Number(params.tabId)) : null;

    let targetTab = null;
    let silentOpenUrl = "";

    if (reqTabId !== null) {
      targetTab = visibleTabs.find((t) => t.id === reqTabId) || null;
      if (!targetTab) {
        return { ok: false, error: `未找到 tabId=${reqTabId} 的标签页` };
      }
    } else if (reqUrl) {
      targetTab = matchTabByUrl(visibleTabs, reqUrl);
      if (!targetTab) {
        const allowSilent = cfg.allowSilentOpenTab || cfg.urlStrategy === "silent_open_if_missing";
        if (allowSilent) {
          const check = isUrlAllowed(reqUrl, cfg);
          if (!check.allowed) {
            return { ok: false, blocked: true, error: check.reason };
          }
          silentOpenUrl = reqUrl;
        } else {
          return {
            ok: false,
            notOpenInBrowser: true,
            url: reqUrl,
            tabCount: visibleTabs.length,
            error: `当前浏览器未打开该链接 (${reqUrl})`,
            hint: "可在苍蓝魔杖「原生直读」面板开启「允许后台静默打开未开启 URL」，或先在浏览器打开该网页"
          };
        }
      }
    } else {
      targetTab = visibleTabs.find((t) => t.active) || visibleTabs[0] || null;
      if (!targetTab) {
        return { ok: false, error: "浏览器当前没有可读取的活动标签页" };
      }
    }

    const effectiveUrl = silentOpenUrl || targetTab?.url || "";
    const perm = isUrlAllowed(effectiveUrl, cfg);
    if (!perm.allowed) {
      return {
        ok: false,
        blocked: true,
        url: effectiveUrl,
        title: targetTab?.title || "",
        error: perm.reason
      };
    }

    const extractOpts = {
      mode: ["smart", "full_text", "structured"].includes(params.extractMode)
        ? params.extractMode
        : cfg.extractMode,
      maxChars: Number.isFinite(Number(params.maxChars))
        ? Math.max(500, Math.min(80000, Math.trunc(Number(params.maxChars))))
        : cfg.pageMaxChars,
      includeSelection: params.includeSelection !== undefined ? Boolean(params.includeSelection) : cfg.includeSelection,
      includeLinks: params.includeLinks !== undefined ? Boolean(params.includeLinks) : cfg.includeLinks,
      maxLinks: cfg.maxLinks,
      includeTables: cfg.includeTables,
      includeFormDrafts: cfg.includeFormDrafts,
      includeMeta: cfg.includeMeta,
      flashBadge: cfg.flashBadgeOnRead,
      silentOpenWaitMs: cfg.silentOpenWaitMs
    };

    try {
      const rawRes = await this._enqueueCommand(
        silentOpenUrl
          ? { type: "open_and_read", url: silentOpenUrl, options: extractOpts }
          : { type: "read_tab", tabId: targetTab.id, options: extractOpts },
        silentOpenUrl ? cfg.silentOpenWaitMs + 15000 : 12000
      );
      if (!rawRes?.ok) {
        return { ok: false, error: rawRes?.error || "扩展读取页面失败" };
      }
      const d = rawRes.data || {};
      const redact = (s) => redactSensitiveText(String(s || ""), cfg.redactSecrets);
      return {
        ok: true,
        source: silentOpenUrl ? "browser_silent_tab" : "browser_live_tab",
        tabId: d.tabId ?? targetTab?.id ?? null,
        title: redact(d.title || targetTab?.title || ""),
        url: d.url || effectiveUrl,
        extractMode: extractOpts.mode,
        selection: redact(d.selection || ""),
        content: redact(d.content || ""),
        truncated: Boolean(d.truncated),
        charLength: Number(d.charLength) || String(d.content || "").length,
        meta: d.meta || {},
        links: Array.isArray(d.links) ? d.links : [],
        tables: Array.isArray(d.tables) ? d.tables.map(redact) : [],
        formDrafts: Array.isArray(d.formDrafts)
          ? d.formDrafts.map((f) => ({ ...f, value: redact(f.value) }))
          : []
      };
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    }
  }

  _sendJson(res, status, data, origin = "*") {
    res.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      "Access-Control-Allow-Origin": origin || "*",
      "Access-Control-Allow-Headers": "Content-Type, X-Wand-Bridge-Token",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS"
    });
    res.end(JSON.stringify(data));
  }

  async _handleRequest(req, res) {
    const origin = String(req.headers?.origin || "");
    if (!isAllowedBridgeOrigin(origin)) {
      this._sendJson(res, 403, { ok: false, error: "Forbidden origin" });
      return;
    }
    const allowOrigin = origin || "*";
    if (req.method === "OPTIONS") {
      res.writeHead(204, {
        "Access-Control-Allow-Origin": allowOrigin,
        "Access-Control-Allow-Headers": "Content-Type, X-Wand-Bridge-Token",
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS"
      });
      res.end();
      return;
    }

    const url = new URL(req.url || "/", `http://127.0.0.1:${this._port || 18876}`);
    const pathname = url.pathname;

    if (pathname === "/healthz") {
      this._sendJson(res, 200, { ok: true, service: "azure-wand-live-sense-bridge", port: this._port }, allowOrigin);
      return;
    }

    if (!this._checkAuth(req, url)) {
      this._sendJson(res, 401, { ok: false, error: "Unauthorized bridge token" }, allowOrigin);
      return;
    }

    try {
      // Extension -> Bridge: heartbeat & tab snapshot
      if (req.method === "POST" && pathname === "/bridge/heartbeat") {
        const body = await readJsonBody(req);
        this._lastSeenAt = Date.now();
        if (body.browser && typeof body.browser === "object") {
          this._browserInfo = {
            name: String(body.browser.name || ""),
            extensionVersion: String(body.browser.extensionVersion || ""),
            userAgent: String(body.browser.userAgent || "").slice(0, 200)
          };
        }
        if (Array.isArray(body.tabs)) {
          this._tabs = body.tabs.slice(0, 200).map((t) => ({
            id: Number(t.id),
            windowId: Number(t.windowId),
            title: String(t.title || "").slice(0, 240),
            url: String(t.url || "").slice(0, 2000),
            active: Boolean(t.active),
            pinned: Boolean(t.pinned),
            audible: Boolean(t.audible),
            incognito: Boolean(t.incognito)
          }));
        }
        const cfg = this.getCfg();
        this._sendJson(res, 200, {
          ok: true,
          ts: this._lastSeenAt,
          settings: {
            flashBadgeOnRead: cfg.flashBadgeOnRead,
            skipIncognito: cfg.skipIncognito
          }
        }, allowOrigin);
        return;
      }

      // Extension -> Bridge: long-poll for next command
      if (req.method === "GET" && pathname === "/bridge/poll") {
        this._lastSeenAt = Date.now();
        if (this._pendingCommands.length > 0) {
          const cmd = this._pendingCommands.shift();
          this._sendJson(res, 200, { ok: true, command: cmd }, allowOrigin);
          return;
        }
        let settled = false;
        const finish = (cmd) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          this._pollWaiters = this._pollWaiters.filter((w) => w !== finish);
          this._sendJson(res, 200, { ok: true, command: cmd || null }, allowOrigin);
        };
        const timer = setTimeout(() => finish(null), 22000);
        req.on("close", () => {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            this._pollWaiters = this._pollWaiters.filter((w) => w !== finish);
          }
        });
        this._pollWaiters.push(finish);
        return;
      }

      // Extension -> Bridge: command execution result
      if (req.method === "POST" && pathname === "/bridge/result") {
        const body = await readJsonBody(req);
        this._lastSeenAt = Date.now();
        const reqId = String(body.requestId || "");
        const slot = this._inflight.get(reqId);
        if (slot) {
          clearTimeout(slot.timer);
          this._inflight.delete(reqId);
          slot.resolve(body);
        }
        this._sendJson(res, 200, { ok: true }, allowOrigin);
        return;
      }

      // Local MCP / Sidecar -> Bridge: status & read
      if (req.method === "GET" && pathname === "/local/status") {
        this._sendJson(res, 200, this.getStatus(), allowOrigin);
        return;
      }
      if (req.method === "POST" && pathname === "/local/read-page") {
        const body = await readJsonBody(req);
        const result = await this.requestReadPage(body);
        this._sendJson(res, 200, result, allowOrigin);
        return;
      }

      this._sendJson(res, 404, { ok: false, error: "Not found" }, allowOrigin);
    } catch (err) {
      this._sendJson(res, 400, { ok: false, error: err?.message || String(err) }, allowOrigin);
    }
  }

  async start(portOverride) {
    const cfg = this.getCfg();
    const targetPort = Number(portOverride || cfg.bridgePort || LIVE_SENSE_DEFAULTS.bridgePort);
    if (this._listening && this._port === targetPort) return { ok: true, port: this._port };
    await this.stop();
    return new Promise((resolve) => {
      const srv = http.createServer((req, res) => {
        this._handleRequest(req, res);
      });
      srv.on("error", (err) => {
        this._listening = false;
        this._lastError = err?.code === "EADDRINUSE"
          ? `端口 ${targetPort} 已被占用（可能已有另一个苍蓝魔杖实例在监听）`
          : err?.message || String(err);
        resolve({ ok: false, port: targetPort, error: this._lastError });
      });
      srv.listen(targetPort, "127.0.0.1", () => {
        const addr = srv.address();
        this._server = srv;
        this._port = typeof addr === "object" && addr ? addr.port : targetPort;
        this._listening = true;
        this._lastError = "";
        resolve({ ok: true, port: this._port });
      });
    });
  }

  async stop() {
    for (const waiter of this._pollWaiters) {
      try { waiter(null); } catch {}
    }
    this._pollWaiters = [];
    for (const [, slot] of this._inflight) {
      clearTimeout(slot.timer);
      try { slot.reject(new Error("桥接服务已重启")); } catch {}
    }
    this._inflight.clear();
    if (!this._server) {
      this._listening = false;
      return;
    }
    const srv = this._server;
    this._server = null;
    this._listening = false;
    await new Promise((resolve) => {
      try { srv.close(() => resolve()); } catch { resolve(); }
    });
  }

  async reconfigure() {
    const cfg = this.getCfg();
    if (!cfg.enabled || !cfg.browserBridgeEnabled) {
      await this.stop();
      return { ok: true, listening: false };
    }
    if (!this._listening || this._port !== cfg.bridgePort) {
      return this.start(cfg.bridgePort);
    }
    return { ok: true, port: this._port, listening: true };
  }
}

async function localHttpJson(urlStr, { method = "GET", body, token, timeoutMs = 15000 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const headers = { "Content-Type": "application/json" };
    if (token) headers["X-Wand-Bridge-Token"] = token;
    const res = await fetch(urlStr, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: controller.signal
    });
    const text = await res.text();
    try {
      return JSON.parse(text);
    } catch {
      return { ok: false, error: `无效响应 (${res.status}): ${text.slice(0, 160)}` };
    }
  } catch (err) {
    return {
      ok: false,
      bridgeOffline: true,
      error: err?.name === "AbortError" ? "请求桥接服务超时" : (err?.message || String(err))
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchBridgeStatus(liveSenseCfg = LIVE_SENSE_DEFAULTS) {
  const port = Number(liveSenseCfg.bridgePort) || LIVE_SENSE_DEFAULTS.bridgePort;
  return localHttpJson(`http://127.0.0.1:${port}/local/status`, {
    method: "GET",
    token: liveSenseCfg.bridgeAuthRequired ? liveSenseCfg.bridgeToken : "",
    timeoutMs: 4000
  });
}

export async function callBridgeReadPage(liveSenseCfg = LIVE_SENSE_DEFAULTS, params = {}) {
  const port = Number(liveSenseCfg.bridgePort) || LIVE_SENSE_DEFAULTS.bridgePort;
  return localHttpJson(`http://127.0.0.1:${port}/local/read-page`, {
    method: "POST",
    body: params,
    token: liveSenseCfg.bridgeAuthRequired ? liveSenseCfg.bridgeToken : "",
    timeoutMs: 25000
  });
}
