const DEFAULT_EXT_CFG = {
  enabled: true,
  bridgePort: 18876,
  bridgeToken: ""
};

let extCfg = { ...DEFAULT_EXT_CFG };
let remoteSkipIncognito = true;
let connected = false;
let lastError = "";
let lastSyncAt = 0;
let lastTabCount = 0;
let pollingActive = false;
let pollAbortController = null;
let syncTimer = null;

async function loadExtCfg() {
  try {
    const saved = await chrome.storage.local.get(["enabled", "bridgePort", "bridgeToken"]);
    extCfg = {
      enabled: saved.enabled !== false,
      bridgePort: Number(saved.bridgePort) || DEFAULT_EXT_CFG.bridgePort,
      bridgeToken: String(saved.bridgeToken || "")
    };
  } catch {
    extCfg = { ...DEFAULT_EXT_CFG };
  }
  return extCfg;
}

function getBaseUrl() {
  return `http://127.0.0.1:${extCfg.bridgePort || 18876}`;
}

function buildHeaders() {
  const h = { "Content-Type": "application/json" };
  if (extCfg.bridgeToken) h["X-Wand-Bridge-Token"] = extCfg.bridgeToken;
  return h;
}

function setBadge(text, color) {
  try {
    chrome.action.setBadgeText({ text: text || "" });
    if (color) chrome.action.setBadgeBackgroundColor({ color });
  } catch {}
}

function flashReadBadge() {
  setBadge("READ", "#38bdf8");
  setTimeout(() => {
    setBadge(connected ? "ON" : "", connected ? "#10b981" : "#64748b");
  }, 1400);
}

function detectBrowserName() {
  const ua = navigator.userAgent || "";
  if (ua.includes("Edg/")) return "Microsoft Edge";
  if (ua.includes("Brave")) return "Brave";
  if (ua.includes("Chrome/")) return "Google Chrome";
  return "Chromium";
}

function abortCurrentPoll() {
  if (pollAbortController) {
    try { pollAbortController.abort(); } catch {}
    pollAbortController = null;
  }
}

async function sendHeartbeat() {
  if (!extCfg.enabled) {
    connected = false;
    setBadge("OFF", "#64748b");
    return false;
  }
  try {
    const allTabs = await chrome.tabs.query({});
    const tabs = remoteSkipIncognito ? allTabs.filter((t) => !t.incognito) : allTabs;
    const manifest = chrome.runtime.getManifest();
    const payload = {
      browser: {
        name: detectBrowserName(),
        extensionVersion: manifest.version || "1.0.0",
        userAgent: navigator.userAgent || ""
      },
      tabs: tabs.map((t) => ({
        id: t.id,
        windowId: t.windowId,
        title: t.title || "",
        url: t.url || "",
        active: Boolean(t.active),
        pinned: Boolean(t.pinned),
        audible: Boolean(t.audible),
        incognito: Boolean(t.incognito)
      }))
    };
    const res = await fetch(`${getBaseUrl()}/bridge/heartbeat`, {
      method: "POST",
      headers: buildHeaders(),
      body: JSON.stringify(payload)
    });
    if (!res.ok) {
      connected = false;
      lastError = `HTTP ${res.status}`;
      setBadge("ERR", "#ef4444");
      return false;
    }
    const json = await res.json().catch(() => ({}));
    if (json?.settings && typeof json.settings.skipIncognito === "boolean") {
      remoteSkipIncognito = json.settings.skipIncognito;
    }
    connected = true;
    lastError = "";
    lastSyncAt = Date.now();
    lastTabCount = tabs.length;
    setBadge("ON", "#10b981");
    return true;
  } catch (err) {
    connected = false;
    lastError = err?.message || "连接苍蓝魔杖桥接服务失败";
    setBadge("", "#64748b");
    return false;
  }
}

function scheduleHeartbeat(delayMs = 250) {
  if (syncTimer) clearTimeout(syncTimer);
  syncTimer = setTimeout(() => {
    syncTimer = null;
    sendHeartbeat();
  }, delayMs);
}

// Executed inside the target web page context
function extractPageInContext(options = {}) {
  const mode = options.mode || "smart";
  const maxChars = Number(options.maxChars) || 16000;
  const cleanText = (s) =>
    String(s || "")
      .replace(/\r\n/g, "\n")
      .replace(/[ \t]+\n/g, "\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();

  const SKIP_TAGS = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "SVG", "CANVAS", "IFRAME", "NAV", "FOOTER", "ASIDE", "TEMPLATE"]);
  const BLOCK_TAGS = new Set(["P", "DIV", "SECTION", "ARTICLE", "MAIN", "LI", "TR", "H1", "H2", "H3", "H4", "H5", "H6", "PRE", "BLOCKQUOTE", "BR", "HR"]);

  const isHiddenOrJunk = (el) => {
    if (!el || el.nodeType !== 1) return false;
    if (SKIP_TAGS.has(el.tagName)) return true;
    if (el.getAttribute("aria-hidden") === "true") return true;
    if (el.classList && (el.classList.contains("advertisement") || el.classList.contains("ad"))) return true;
    try {
      const st = window.getComputedStyle(el);
      if (st && (st.display === "none" || st.visibility === "hidden")) return true;
    } catch {}
    return false;
  };

  const pickMainRoot = () => {
    const selectors = [
      "article",
      "main",
      "[role='main']",
      ".markdown-body",
      ".article-content",
      ".post-content",
      "#content",
      ".content"
    ];
    let best = null;
    let bestLen = 0;
    for (const sel of selectors) {
      for (const el of document.querySelectorAll(sel)) {
        const len = (el.innerText || "").trim().length;
        if (len > bestLen && len > 180) {
          best = el;
          bestLen = len;
        }
      }
    }
    return best || document.body || document.documentElement;
  };

  // Walk live DOM (preserving layout visibility & block newlines without detached cloneNode degradation)
  const extractSmartText = () => {
    const root = pickMainRoot();
    if (!root) return "";
    const parts = [];
    let totalLen = 0;
    const limit = maxChars + 1000;
    const walk = (node) => {
      if (!node || totalLen >= limit) return;
      if (node.nodeType === 3) {
        const txt = (node.nodeValue || "").replace(/\s+/g, " ");
        if (txt.trim()) {
          parts.push(txt);
          totalLen += txt.length;
        }
        return;
      }
      if (node.nodeType !== 1) return;
      if (isHiddenOrJunk(node)) return;
      if (node.tagName === "PRE") {
        const preTxt = String(node.innerText || "").trim();
        if (preTxt) {
          if (parts.length > 0 && parts[parts.length - 1] !== "\n") {
            parts.push("\n");
            totalLen += 1;
          }
          const slice = preTxt.slice(0, Math.max(0, limit - totalLen));
          parts.push(slice);
          totalLen += slice.length;
          parts.push("\n");
          totalLen += 1;
        }
        return;
      }
      const isBlock = BLOCK_TAGS.has(node.tagName);
      if (isBlock && parts.length > 0 && parts[parts.length - 1] !== "\n") {
        parts.push("\n");
        totalLen += 1;
      }
      for (let c = node.firstChild; c && totalLen < limit; c = c.nextSibling) {
        walk(c);
      }
      if (isBlock && parts.length > 0 && parts[parts.length - 1] !== "\n") {
        parts.push("\n");
        totalLen += 1;
      }
    };
    walk(root);
    return cleanText(parts.join(""));
  };

  const extractStructured = () => {
    const root = pickMainRoot();
    if (!root) return "";
    const blocks = [];
    const seen = new Set();
    let totalLen = 0;
    const limit = maxChars + 1000;
    const nodes = root.querySelectorAll("h1,h2,h3,h4,h5,h6,p,pre,blockquote,li");
    for (const el of nodes) {
      if (totalLen >= limit) break;
      if (el.closest("nav,footer,aside,script,style,noscript")) continue;
      if (isHiddenOrJunk(el)) continue;
      const tag = el.tagName.toLowerCase();
      const txt = cleanText(el.innerText || "");
      if (!txt || seen.has(txt)) continue;
      seen.add(txt);
      let line = txt;
      if (/^h[1-6]$/.test(tag)) {
        line = `${"#".repeat(Number(tag[1]))} ${txt}`;
      } else if (tag === "pre") {
        line = "```\n" + txt + "\n```";
      } else if (tag === "blockquote") {
        line = "> " + txt.replace(/\n/g, "\n> ");
      } else if (tag === "li") {
        line = `- ${txt}`;
      }
      blocks.push(line);
      totalLen += line.length + 2;
    }
    const joined = blocks.join("\n\n");
    return joined.length > 120 ? joined : extractSmartText();
  };

  let content = "";
  if (mode === "full_text") {
    content = cleanText(document.body?.innerText || "");
  } else if (mode === "structured") {
    content = extractStructured();
  } else {
    content = extractSmartText();
  }

  const charLength = content.length;
  let truncated = false;
  if (content.length > maxChars) {
    content = content.slice(0, maxChars);
    truncated = true;
  }

  let selection = "";
  if (options.includeSelection !== false) {
    try {
      selection = cleanText(window.getSelection()?.toString() || "").slice(0, 4000);
    } catch {}
  }

  const meta = {};
  if (options.includeMeta !== false) {
    const getMeta = (sel) => document.querySelector(sel)?.getAttribute("content") || "";
    const desc = getMeta("meta[name='description']") || getMeta("meta[property='og:description']");
    const author = getMeta("meta[name='author']") || getMeta("meta[property='article:author']");
    const pub = getMeta("meta[property='article:published_time']") || getMeta("meta[name='pubdate']");
    if (desc) meta.description = desc.slice(0, 400);
    if (author) meta.author = author.slice(0, 120);
    if (pub) meta.publishedAt = pub.slice(0, 80);
  }

  const links = [];
  if (options.includeLinks !== false) {
    const maxLinks = Number(options.maxLinks) || 40;
    const seenHref = new Set();
    for (const a of document.querySelectorAll("a[href]")) {
      if (links.length >= maxLinks) break;
      const href = a.href || "";
      if (!href.startsWith("http://") && !href.startsWith("https://")) continue;
      if (seenHref.has(href)) continue;
      const text = cleanText(a.innerText || a.getAttribute("title") || "").slice(0, 100);
      if (!text) continue;
      seenHref.add(href);
      links.push({ text, href });
    }
  }

  const tables = [];
  if (options.includeTables !== false) {
    for (const tbl of Array.from(document.querySelectorAll("table")).slice(0, 6)) {
      const rows = [];
      let headerColCount = 0;
      for (const tr of Array.from(tbl.querySelectorAll("tr")).slice(0, 25)) {
        const cells = Array.from(tr.querySelectorAll("th,td"))
          .slice(0, 12)
          .map((c) => cleanText(c.innerText || "").replace(/\|/g, "\\|").replace(/\n+/g, " "));
        if (cells.some(Boolean)) {
          if (rows.length === 0) headerColCount = cells.length;
          rows.push(`| ${cells.join(" | ")} |`);
        }
      }
      if (rows.length >= 2 && headerColCount > 0) {
        rows.splice(1, 0, `| ${Array(headerColCount).fill("---").join(" | ")} |`);
        tables.push(rows.join("\n"));
      }
    }
  }

  const formDrafts = [];
  if (options.includeFormDrafts) {
    const sel = "textarea, input:not([type]), input[type='text'], input[type='search'], input[type='email'], input[type='url'], [contenteditable='true']";
    for (const el of Array.from(document.querySelectorAll(sel)).slice(0, 15)) {
      const type = (el.getAttribute("type") || "").toLowerCase();
      if (type === "password" || type === "hidden") continue;
      const val = cleanText(el.value !== undefined ? el.value : el.innerText || "").slice(0, 800);
      if (!val) continue;
      formDrafts.push({
        tag: el.tagName.toLowerCase(),
        name: el.getAttribute("name") || el.getAttribute("aria-label") || el.getAttribute("placeholder") || "",
        value: val
      });
    }
  }

  const snapshot = {};
  if (options.includeInteractive === true) {
    const limit = Math.min(400, Math.max(10, Math.trunc(options.maxInteractive) || 150));
    const snapshotId = crypto.getRandomValues(new Uint32Array(4)).join("-");
    const map = new Map();
    const interactiveElements = [];
    const selector = 'a,button,input,textarea,select,[role=button],[role=link],[role=textbox],[role=checkbox],[role=radio],[role=tab],[role=menuitem],[contenteditable="true"]';
    for (const el of document.querySelectorAll(selector)) {
      if (el.matches('input[type=password],input[type=hidden],:disabled') || el.closest('[inert],[aria-hidden=true]')) continue;
      if (el.checkVisibility && !el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) continue;
      const { x, y, width, height } = el.getBoundingClientRect();
      const style = window.getComputedStyle(el);
      if (!width || !height || style.visibility !== 'visible' || style.opacity === '0') continue;
      const ref = `#${map.size + 1}`;
      map.set(ref, el);
      const attr = (key) => cleanText(el.getAttribute(key)).slice(0, 120);
      const labelOnly = el.matches('input,textarea,select') || el.isContentEditable;
      interactiveElements.push({
        ref, tag: el.localName, role: attr('role'),
        text: cleanText((!labelOnly && el.innerText) || attr('aria-label') || attr('title')).slice(0, 160),
        name: attr('name') || attr('aria-label'), type: attr('type'), placeholder: attr('placeholder'),
        rect: { x, y, width, height }
      });
      if (map.size >= limit) break;
    }
    window.__azureWandSenseRefs = { snapshotId, url: location.href, createdAt: Date.now(), map };
    Object.assign(snapshot, { snapshotId, interactiveElements });
  }

  return {
    ...snapshot,
    title: document.title || "",
    url: location.href,
    selection,
    content,
    charLength,
    truncated,
    meta,
    links,
    tables,
    formDrafts
  };
}

async function waitForTabLoaded(tabId, timeoutMs = 8000) {
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      resolve();
    };
    const onUpdated = (id, info) => {
      if (id === tabId && info.status === "complete") finish();
    };
    const timer = setTimeout(finish, timeoutMs);
    chrome.tabs.onUpdated.addListener(onUpdated);
  });
}

// Injected into the same isolated world as extractPageInContext.
async function actInContext(opts) {
  const { action, ref, selector, snapshotId, value, key, expectedUrl, deadline } = opts;
  const fail = (error) => ({ ok: false, error });
  const snapshot = window.__azureWandSenseRefs;
  if (snapshotId !== undefined && snapshotId !== snapshot?.snapshotId) return fail('STALE_SNAPSHOT');
  if (location.href !== expectedUrl || ((ref || snapshotId) && snapshot?.url !== location.href)) return fail('STALE_SNAPSHOT');
  if (Date.now() >= deadline) return fail('ACTION_TIMEOUT');

  let el;
  try {
    if (action === 'wait_selector') {
      if (!document.querySelector(selector)) {
        const found = await new Promise((resolve) => {
          const finish = (ok) => {
            observer.disconnect();
            clearTimeout(timer);
            resolve(ok);
          };
          const observer = new MutationObserver(() => {
            if (document.querySelector(selector)) finish(true);
          });
          const timer = setTimeout(() => finish(false), Math.max(0, deadline - Date.now()));
          observer.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
        });
        if (!found) return fail('ACTION_TIMEOUT');
      }
    } else if (ref || selector) {
      el = ref ? snapshot?.map.get(ref) : document.querySelector(selector);
      if (!el?.isConnected || el.ownerDocument !== document) return fail(ref ? 'STALE_SNAPSHOT' : 'ELEMENT_NOT_FOUND');
    }
  } catch {
    return fail('INVALID_SELECTOR');
  }

  if (action === 'scroll') {
    (el || window).scrollBy(opts.deltaX ?? 0, opts.deltaY ?? (opts.deltaX === undefined ? 600 : 0));
  } else if (action !== 'wait_selector') {
    if (!el) return fail('ELEMENT_NOT_FOUND');
    if (action === 'fill' && el.matches('input[type=password],input[type=file]')) return fail('SENSITIVE_ELEMENT');
    if (el.matches(':disabled')) return fail('ELEMENT_DISABLED');
    if (action === 'click') {
      el.click();
    } else if (action === 'press') {
      el.focus();
      for (const type of ['keydown', 'keyup']) {
        el.dispatchEvent(new KeyboardEvent(type, { key, bubbles: true, cancelable: true, composed: true }));
      }
    } else if (action === 'fill' || action === 'select') {
      let proto;
      if (action === 'select') {
        if (!(el instanceof HTMLSelectElement)) return fail('INVALID_ELEMENT');
        if (!Array.from(el.options).some((o) => o.value === value && !o.matches(':disabled'))) return fail('OPTION_NOT_FOUND');
        proto = HTMLSelectElement.prototype;
      } else if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
        if (el.readOnly || el.matches('input:is([type=hidden],[type=checkbox],[type=radio],[type=button],[type=submit],[type=reset],[type=image])')) return fail('INVALID_ELEMENT');
        proto = el instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
      } else if (el.isContentEditable) {
        el.textContent = value;
      } else return fail('INVALID_ELEMENT');
      if (proto) Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, value);
      el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    } else return fail('INVALID_ACTION');
  }
  const safe = (text) => action === 'fill' && value ? text.replaceAll(value, '[REDACTED]') : text;
  return { ok: true, action, ref: ref || null, performed: true, url: safe(location.href),
    title: safe(document.title), urlChanged: location.href !== expectedUrl };
}

const tabQueues = new Map();
function handleCommand(cmd) {
  if (cmd.type !== 'act_tab' && cmd.type !== 'read_tab') return executeCommand(cmd);
  const previous = tabQueues.get(cmd.tabId) || Promise.resolve();
  const current = previous.then(() => executeCommand(cmd)).finally(() => {
    if (tabQueues.get(cmd.tabId) === current) tabQueues.delete(cmd.tabId);
  });
  tabQueues.set(cmd.tabId, current);
  return current;
}

async function executeCommand(cmd) {
  const requestId = cmd.requestId;
  const options = cmd.options || {};
  let tempTabId = null;
  try {
    let targetTabId = cmd.tabId;

    if (cmd.type === "open_and_read" && cmd.url) {
      const created = await chrome.tabs.create({ url: cmd.url, active: false });
      tempTabId = created.id;
      targetTabId = created.id;
      await waitForTabLoaded(created.id, 10000);
      const waitMs = Math.max(500, Math.min(12000, Number(options.silentOpenWaitMs) || 2200));
      await new Promise((r) => setTimeout(r, waitMs));
    }

    const acting = cmd.type === 'act_tab';
    if (acting) {
      const tab = await chrome.tabs.get(targetTabId);
      if (!extCfg.enabled || (options.skipIncognito && tab.incognito) || tab.url !== options.expectedUrl) {
        throw new Error('STALE_SNAPSHOT');
      }
    }
    const injected = await chrome.scripting.executeScript({
      target: { tabId: targetTabId },
      func: acting ? actInContext : extractPageInContext,
      args: [options]
    });
    const result = injected?.[0]?.result;
    if (!result || typeof result !== "object") {
      throw new Error("页面脚本未返回有效结果（页面可能正在跳转或为受限内部页）");
    }
    if (acting && result.ok !== true) {
      await fetch(`${getBaseUrl()}/bridge/result`, {
        method: 'POST', headers: buildHeaders(),
        body: JSON.stringify({ requestId, ok: false, error: result.error || 'ACTION_FAILED' })
      });
      return;
    }
    // A link may have started a navigation after the injected script returned.
    if (acting && options.action === 'click') {
      const tab = await chrome.tabs.get(targetTabId).catch(() => null);
      const nextUrl = tab?.pendingUrl || tab?.url;
      if (nextUrl && nextUrl !== options.expectedUrl) {
        result.urlChanged = true;
        result.url = nextUrl;
        result.title = tab.pendingUrl ? '' : tab.title || '';
      }
    }
    if (!acting && options.flashBadge !== false) flashReadBadge();
    await fetch(`${getBaseUrl()}/bridge/result`, {
      method: "POST",
      headers: buildHeaders(),
      body: JSON.stringify({ requestId, ok: true, data: { ...result, tabId: targetTabId } })
    });
  } catch (err) {
    await fetch(`${getBaseUrl()}/bridge/result`, {
      method: "POST",
      headers: buildHeaders(),
      body: JSON.stringify({ requestId, ok: false, error: cmd.type === 'act_tab'
        ? (err?.message === 'STALE_SNAPSHOT' ? 'STALE_SNAPSHOT' : 'ACTION_FAILED')
        : err?.message || String(err) })
    }).catch(() => {});
  } finally {
    if (tempTabId !== null) {
      try { await chrome.tabs.remove(tempTabId); } catch {}
    }
  }
}

async function pollLoop() {
  if (pollingActive) return;
  pollingActive = true;
  while (pollingActive) {
    if (!extCfg.enabled) {
      await new Promise((r) => setTimeout(r, 2000));
      continue;
    }
    const ctrl = new AbortController();
    pollAbortController = ctrl;
    try {
      const res = await fetch(`${getBaseUrl()}/bridge/poll`, {
        method: "GET",
        headers: buildHeaders(),
        signal: ctrl.signal
      });
      if (!res.ok) {
        connected = false;
        lastError = `HTTP ${res.status}`;
        await new Promise((r) => setTimeout(r, 2500));
        continue;
      }
      connected = true;
      lastError = "";
      const json = await res.json();
      if (json?.command) {
        handleCommand(json.command);
      }
    } catch (err) {
      if (err?.name === "AbortError") {
        // Reconnect immediately on config change
        continue;
      }
      connected = false;
      lastError = err?.message || "等待苍蓝魔杖启动...";
      await new Promise((r) => setTimeout(r, 2500));
    } finally {
      if (pollAbortController === ctrl) pollAbortController = null;
    }
  }
}

async function bootstrap() {
  await loadExtCfg();
  try {
    chrome.alarms.create("azure-wand-heartbeat", { periodInMinutes: 0.5 });
  } catch {}
  await sendHeartbeat();
  pollLoop();
}

chrome.runtime.onInstalled.addListener(() => bootstrap());
chrome.runtime.onStartup.addListener(() => bootstrap());
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm?.name === "azure-wand-heartbeat") {
    sendHeartbeat();
    if (!pollingActive) pollLoop();
  }
});

chrome.tabs.onActivated.addListener(() => scheduleHeartbeat(180));
chrome.tabs.onCreated.addListener(() => scheduleHeartbeat(300));
chrome.tabs.onRemoved.addListener(() => scheduleHeartbeat(250));
chrome.tabs.onUpdated.addListener((_id, info) => {
  if (info.status === "complete" || info.title || info.url) scheduleHeartbeat(300);
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  (async () => {
    if (msg?.type === "get_state") {
      await loadExtCfg();
      sendResponse({
        ok: true,
        config: extCfg,
        connected,
        lastError,
        lastSyncAt,
        lastTabCount
      });
      return;
    }
    if (msg?.type === "save_config") {
      const next = {
        enabled: msg.config?.enabled !== false,
        bridgePort: Math.max(1024, Math.min(65535, Number(msg.config?.bridgePort) || 18876)),
        bridgeToken: String(msg.config?.bridgeToken || "").trim()
      };
      await chrome.storage.local.set(next);
      extCfg = next;
      abortCurrentPoll();
      const ok = await sendHeartbeat();
      if (!pollingActive) pollLoop();
      sendResponse({ ok, config: extCfg, connected, lastError, lastTabCount });
      return;
    }
    if (msg?.type === "reconnect") {
      await loadExtCfg();
      abortCurrentPoll();
      const ok = await sendHeartbeat();
      if (!pollingActive) pollLoop();
      sendResponse({ ok, connected, lastError, lastTabCount });
      return;
    }
    sendResponse({ ok: false, error: "Unknown message" });
  })();
  return true;
});

bootstrap();
