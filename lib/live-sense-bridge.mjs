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

export function isAllowedBridgeOrigin(origin) {
  const o = String(origin || "").trim();
  // Empty origin = non-browser local process (Node.js / MCP / curl). Explicitly reject "null" (sandboxed iframe)!
  if (!o) return true;
  if (o.toLowerCase() === "null") return false;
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
        const err = new Error("Payload too large");
        err.statusCode = 413;
        req.resume();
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

function parseComparableUrl(u) {
  try {
    const parsed = new URL(String(u || "").trim());
    parsed.hash = "";
    const pathname = parsed.pathname.replace(/\/+$/, "") || "/";
    return {
      ok: true,
      origin: parsed.origin.toLowerCase(),
      pathname,
      originPath: `${parsed.origin.toLowerCase()}${pathname}`,
      normalized: `${parsed.origin.toLowerCase()}${pathname}${parsed.search}`
    };
  } catch {
    const s = String(u || "").trim().toLowerCase().replace(/\/+$/, "");
    return { ok: false, origin: "", pathname: "", originPath: s, normalized: s };
  }
}

export function matchTabByUrlWithMeta(tabs = [], targetUrl = "") {
  const cleanTarget = String(targetUrl || "").trim();
  if (!cleanTarget) return { tab: null, matchType: "none" };
  const target = parseComparableUrl(cleanTarget);

  // 1. Exact URL match
  const exact = tabs.find((t) => String(t.url || "").trim() === cleanTarget);
  if (exact) return { tab: exact, matchType: "exact" };

  // 2. Normalized URL match (ignore hash & trailing slash)
  const norm = tabs.find((t) => parseComparableUrl(t.url).normalized === target.normalized);
  if (norm) return { tab: norm, matchType: "normalized" };

  // 3. Same origin + exact pathname (differs only by query params); never match site homepage "/" to subpath!
  if (target.ok && target.pathname !== "/") {
    const samePath = tabs.find((t) => {
      const p = parseComparableUrl(t.url);
      return p.ok && p.originPath === target.originPath;
    });
    if (samePath) return { tab: samePath, matchType: "same_path" };
  }

  return { tab: null, matchType: "none" };
}

export function matchTabByUrl(tabs = [], targetUrl = "") {
  return matchTabByUrlWithMeta(tabs, targetUrl).tab;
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
    const redact = (s) => redactSensitiveText(String(s || ""), cfg.redactSecrets);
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
        title: redact(t.title || ""),
        url: redact(t.url || ""),
        active: Boolean(t.active),
        pinned: Boolean(t.pinned),
        audible: Boolean(t.audible),
        incognito: Boolean(t.incognito),
        allowed: isUrlAllowed(t.url, cfg).allowed
      }))
    };
  }

  _checkToken(req, url, required = true) {
    const cfg = this.getCfg();
    if (!required && !cfg.bridgeAuthRequired) return true;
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
        reject(new Error("浏览器扩展响应超时，请确认浏览器扩展已启用并处于连接状态"));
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
        error: `浏览器扩展尚未连接到本机桥接服务 (127.0.0.1:${this._port || cfg.bridgePort})，请在浏览器中加载苍蓝魔杖扩展`
      };
    }

    const visibleTabs = (this._tabs || []).filter((t) => !(cfg.skipIncognito && t.incognito));
    const reqUrl = String(params.url || "").trim();
    const reqTabId = Number.isFinite(Number(params.tabId)) ? Math.trunc(Number(params.tabId)) : null;

    let targetTab = null;
    let matchType = "active";
    let silentOpenUrl = "";

    if (reqTabId !== null) {
      targetTab = visibleTabs.find((t) => t.id === reqTabId) || null;
      matchType = "tab_id";
      if (!targetTab) {
        return { ok: false, error: `未找到 tabId=${reqTabId} 的标签页` };
      }
    } else if (reqUrl) {
      const matched = matchTabByUrlWithMeta(visibleTabs, reqUrl);
      targetTab = matched.tab;
      matchType = matched.matchType;
      if (!targetTab) {
        if (cfg.urlStrategy === "silent_open_if_missing") {
          const check = isUrlAllowed(reqUrl, cfg);
          if (!check.allowed) {
            return { ok: false, blocked: true, error: check.reason };
          }
          silentOpenUrl = reqUrl;
          matchType = "silent_open";
        } else {
          return {
            ok: false,
            notOpenInBrowser: true,
            urlStrategy: cfg.urlStrategy,
            url: redactSensitiveText(reqUrl, cfg.redactSecrets),
            tabCount: visibleTabs.length,
            error: `当前浏览器未打开该链接 (${redactSensitiveText(reqUrl, cfg.redactSecrets)})`,
            hint: cfg.urlStrategy === "tab_only"
              ? "当前策略为「仅读已开标签页 (tab_only)」，请先在浏览器打开该页面"
              : "可在苍蓝魔杖「原生直读」面板切换为「未开时用登录态后台静默打开并关闭」，或改用常规检索"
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
        url: redactSensitiveText(effectiveUrl, cfg.redactSecrets),
        title: redactSensitiveText(targetTab?.title || "", cfg.redactSecrets),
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
      includeInteractive: (params.includeInteractive ?? cfg.includeInteractive) === true,
      maxInteractive: Math.max(10, Math.min(400, Math.trunc(params.maxInteractive ?? cfg.maxInteractive) || 150)),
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
      // Post-navigation / redirect secondary domain check!
      const landedUrl = String(d.url || effectiveUrl);
      const landedPerm = isUrlAllowed(landedUrl, cfg);
      if (!landedPerm.allowed) {
        return {
          ok: false,
          blocked: true,
          url: redactSensitiveText(landedUrl, cfg.redactSecrets),
          error: `落地页面重定向后${landedPerm.reason}`
        };
      }

      const redact = (s) => redactSensitiveText(String(s || ""), cfg.redactSecrets);
      const rawMeta = d.meta && typeof d.meta === "object" ? d.meta : {};
      const safeMeta = {};
      for (const [k, v] of Object.entries(rawMeta)) {
        safeMeta[k] = redact(v);
      }

      return {
        ok: true,
        source: silentOpenUrl ? "browser_silent_tab" : "browser_live_tab",
        matchType,
        tabId: d.tabId ?? targetTab?.id ?? null,
        title: redact(d.title || targetTab?.title || ""),
        url: redact(landedUrl),
        extractMode: extractOpts.mode,
        selection: redact(d.selection || ""),
        content: redact(d.content || ""),
        truncated: Boolean(d.truncated),
        charLength: Number(d.charLength) || String(d.content || "").length,
        meta: safeMeta,
        ...(extractOpts.includeInteractive && Array.isArray(d.interactiveElements) ? {
          snapshotId: d.snapshotId,
          interactiveElements: d.interactiveElements.slice(0, extractOpts.maxInteractive).map((el) => ({
            ref: el.ref, tag: el.tag, role: redact(el.role), text: redact(el.text),
            name: redact(el.name), type: redact(el.type), placeholder: redact(el.placeholder), rect: el.rect
          }))
        } : {}),
        links: Array.isArray(d.links)
          ? d.links.map((l) => ({
              text: redact(l?.text || ""),
              href: redact(l?.href || "")
            }))
          : [],
        tables: Array.isArray(d.tables) ? d.tables.map(redact) : [],
        formDrafts: Array.isArray(d.formDrafts)
          ? d.formDrafts.map((f) => ({
              tag: String(f?.tag || ""),
              name: redact(f?.name || ""),
              value: redact(f?.value || "")
            }))
          : []
      };
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    }
  }

  async requestAct(params = {}) {
    const cfg = this.getCfg();
    if (!cfg.enabled || !cfg.browserBridgeEnabled || cfg.browserActEnabled !== true) {
      return { ok: false, disabled: true, error: "浏览器 DOM 直操未开启" };
    }
    const { tabId, action, snapshotId, ref, selector, value, key, deltaX, deltaY } = params || {};
    const targeted = ["click", "fill", "select", "press"].includes(action);
    const invalid = { ok: false, error: "INVALID_ARGUMENT" };
    if (!Number.isSafeInteger(tabId) || tabId < 0 || (!targeted && !["scroll", "wait_selector"].includes(action))) return invalid;
    if (ref !== undefined && (typeof ref !== "string" || !/^#[1-9]\d*$/.test(ref))) return invalid;
    if (selector !== undefined && (typeof selector !== "string" || !selector.trim())) return invalid;
    if ((ref && selector) || (targeted && !ref && !selector) || (action === "wait_selector" && !selector)) return invalid;
    if (snapshotId !== undefined && (typeof snapshotId !== "string" || !snapshotId)) return invalid;
    if (["fill", "select"].includes(action) && typeof value !== "string") return invalid;
    if (action === "press" && (typeof key !== "string" || !key)) return invalid;
    if ([deltaX, deltaY].some((n) => n !== undefined && !Number.isFinite(n))) return invalid;
    if (!this.isExtensionConnected()) return { ok: false, disconnected: true, error: "浏览器扩展尚未连接" };
    const tab = this._tabs.find((t) => t.id === tabId && !(cfg.skipIncognito && t.incognito));
    if (!tab) return { ok: false, error: "TAB_NOT_FOUND" };
    const allowed = (url) => isUrlAllowed(url, cfg).allowed && (!cfg.actDomainAllowlist?.length ||
      isUrlAllowed(url, { domainFilterMode: "whitelist", domainRules: cfg.actDomainAllowlist }).allowed);
    if (!allowed(tab.url)) return { ok: false, blocked: true, error: "目标页面被隐私规则或操作白名单拦截" };

    const timeoutMs = Math.min(20000, Math.max(1000, Math.trunc(params.timeoutMs ?? cfg.actTimeoutMs) || 6000));
    const options = { action, ref, selector, snapshotId, timeoutMs, deadline: Date.now() + timeoutMs,
      expectedUrl: tab.url, skipIncognito: cfg.skipIncognito };
    if (action === "fill" || action === "select") options.value = value;
    if (action === "press") options.key = key;
    if (action === "scroll") Object.assign(options, { deltaX, deltaY });
    try {
      const res = await this._enqueueCommand({ type: "act_tab", tabId, options }, timeoutMs + 2000);
      const data = res?.data;
      if (!res?.ok || !data?.performed) {
        const code = res?.error || data?.error;
        const error = typeof code === "string" && /^[A-Z_]{1,64}$/.test(code) ? code : "ACTION_FAILED";
        return { ok: false, error, code: error };
      }
      const safe = (text) => {
        const s = String(text || "");
        return redactSensitiveText(action === "fill" && value ? s.replaceAll(value, "[REDACTED]") : s, cfg.redactSecrets);
      };
      const visible = allowed(data.url);
      return { ok: true, tabId, action, ref: ref || null, performed: true,
        url: visible ? safe(data.url) : "", title: visible ? safe(data.title) : "", urlChanged: Boolean(data.urlChanged) };
    } catch (err) {
      const error = Date.now() >= options.deadline ? "ACTION_TIMEOUT" : "ACTION_FAILED";
      return { ok: false, error, code: error };
    }
  }

  _buildCorsHeaders(origin) {
    const h = {
      "Content-Type": "application/json; charset=utf-8",
      "Vary": "Origin"
    };
    if (origin && isAllowedBridgeOrigin(origin)) {
      h["Access-Control-Allow-Origin"] = origin;
      h["Access-Control-Allow-Headers"] = "Content-Type, X-Wand-Bridge-Token";
      h["Access-Control-Allow-Methods"] = "GET, POST, OPTIONS";
    }
    return h;
  }

  _sendJson(res, status, data, origin = "") {
    if (res.writableEnded) return;
    res.writeHead(status, this._buildCorsHeaders(origin));
    res.end(JSON.stringify(data));
  }

  async _handleRequest(req, res) {
    const origin = String(req.headers?.origin || "").trim();
    if (!isAllowedBridgeOrigin(origin)) {
      this._sendJson(res, 403, { ok: false, error: "Forbidden origin" });
      return;
    }

    const url = new URL(req.url || "/", `http://127.0.0.1:${this._port || 18876}`);
    const pathname = url.pathname;

    // /local/* is strictly for non-browser local MCP/Node processes (reject any browser Origin header)
    if (pathname.startsWith("/local/")) {
      if (origin) {
        this._sendJson(res, 403, { ok: false, error: "Forbidden browser origin on local endpoint" });
        return;
      }
      if (!this._checkToken(req, url, true)) {
        this._sendJson(res, 401, { ok: false, error: "Unauthorized local bridge token" });
        return;
      }
    }

    if (req.method === "OPTIONS") {
      res.writeHead(204, this._buildCorsHeaders(origin));
      res.end();
      return;
    }

    if (pathname === "/healthz") {
      this._sendJson(res, 200, { ok: true, service: "azure-wand-live-sense-bridge", port: this._port }, origin);
      return;
    }

    if (pathname.startsWith("/bridge/") && !this._checkToken(req, url, false)) {
      this._sendJson(res, 401, { ok: false, error: "Unauthorized bridge token" }, origin);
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
        const cfg = this.getCfg();
        if (Array.isArray(body.tabs)) {
          this._tabs = body.tabs
            .filter((t) => !(cfg.skipIncognito && t?.incognito))
            .slice(0, 200)
            .map((t) => ({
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
        this._sendJson(res, 200, {
          ok: true,
          ts: this._lastSeenAt,
          settings: {
            flashBadgeOnRead: cfg.flashBadgeOnRead,
            skipIncognito: cfg.skipIncognito
          }
        }, origin);
        return;
      }

      // Extension -> Bridge: long-poll for next command
      if (req.method === "GET" && pathname === "/bridge/poll") {
        this._lastSeenAt = Date.now();
        if (this._pendingCommands.length > 0) {
          const cmd = this._pendingCommands.shift();
          this._sendJson(res, 200, { ok: true, command: cmd }, origin);
          return;
        }
        let settled = false;
        const finish = (cmd) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          this._pollWaiters = this._pollWaiters.filter((w) => w !== finish);
          this._sendJson(res, 200, { ok: true, command: cmd || null }, origin);
        };
        const timer = setTimeout(() => finish(null), 22000);
        req.on("close", () => {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            this._pollWaiters = this._pollWaiters.filter((w) => w !== finish);
          }
        });
        while (this._pollWaiters.length >= 2) {
          const stale = this._pollWaiters.shift();
          try { stale(null); } catch {}
        }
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
        this._sendJson(res, 200, { ok: true }, origin);
        return;
      }

      // Local MCP / Sidecar -> Bridge: status & read
      if (req.method === "GET" && pathname === "/local/status") {
        this._sendJson(res, 200, this.getStatus());
        return;
      }
      if (req.method === "POST" && pathname === "/local/act") {
        this._sendJson(res, 200, await this.requestAct(await readJsonBody(req)));
        return;
      }
      if (req.method === "POST" && pathname === "/local/read-page") {
        const body = await readJsonBody(req);
        const result = await this.requestReadPage(body);
        this._sendJson(res, 200, result);
        return;
      }

      this._sendJson(res, 404, { ok: false, error: "Not found" }, origin);
    } catch (err) {
      const status = Number(err?.statusCode) || 400;
      this._sendJson(res, status, { ok: false, error: err?.message || String(err) }, origin);
    }
  }

  async start(portOverride) {
    const cfg = this.getCfg();
    const targetPort = Number(portOverride ?? cfg.bridgePort ?? LIVE_SENSE_DEFAULTS.bridgePort);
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
    this._pendingCommands.length = 0;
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
    token: liveSenseCfg.bridgeToken || "",
    timeoutMs: 4000
  });
}

export async function callBridgeAct(liveSenseCfg = LIVE_SENSE_DEFAULTS, params = {}) {
  const port = Number(liveSenseCfg.bridgePort) || LIVE_SENSE_DEFAULTS.bridgePort;
  return localHttpJson(`http://127.0.0.1:${port}/local/act`, {
    method: "POST", body: params, token: liveSenseCfg.bridgeToken, timeoutMs: 25000
  });
}

export async function callBridgeReadPage(liveSenseCfg = LIVE_SENSE_DEFAULTS, params = {}) {
  const port = Number(liveSenseCfg.bridgePort) || LIVE_SENSE_DEFAULTS.bridgePort;
  const silentWait = Number(liveSenseCfg.silentOpenWaitMs) || LIVE_SENSE_DEFAULTS.silentOpenWaitMs;
  const timeoutMs = Math.max(25000, silentWait + 18000);
  return localHttpJson(`http://127.0.0.1:${port}/local/read-page`, {
    method: "POST",
    body: params,
    token: liveSenseCfg.bridgeToken || "",
    timeoutMs
  });
}
