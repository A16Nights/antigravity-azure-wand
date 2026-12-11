const module = { exports: {} }; const exports = module.exports; Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });

const PLUGIN_NAME = "dsh-azure-wand";
const PLUGIN_VERSION = "1.6.0";
const LABEL = () => "苍蓝魔杖";
const DEFAULT_PREFS = { showInSidebar: true, showInRightSidebar: true };
const UI_STATE_ENDPOINT = "/api/azure-wand/ui-state";

let prefs = { ...DEFAULT_PREFS };
let lastState = { running: false, url: "", port: 0, dataDir: "" };
let consoleUrl = "";

function buildConsoleUrl(state) {
  if (state?.url) return state.url;
  if (state?.port) return `http://127.0.0.1:${state.port}/`;
  return "";
}

function postJson(url, body) {
  return fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body || {})
  }).then((r) => r.json());
}

function getJson(url) {
  return fetch(url).then((r) => r.json());
}

function openConsoleWindow() {
  const target = consoleUrl || lastState.url || (lastState.port ? `http://127.0.0.1:${lastState.port}/` : "");
  if (target) {
    try {
      window.open(target, "_blank");
      return;
    } catch {}
  }
  refreshState(true);
}

function refreshState(ensure) {
  const sep = UI_STATE_ENDPOINT.includes("?") ? "&" : "?";
  return getJson(`${UI_STATE_ENDPOINT}${ensure ? `${sep}ensure=1` : ""}`)
    .then((data) => {
      if (!data || data.ok !== true) return data;
      prefs = {
        showInSidebar: typeof data.showInSidebar === "boolean" ? data.showInSidebar : prefs.showInSidebar,
        showInRightSidebar:
          typeof data.showInRightSidebar === "boolean" ? data.showInRightSidebar : prefs.showInRightSidebar
      };
      lastState = {
        running: Boolean(data.running),
        url: String(data.url || ""),
        port: Number(data.port) || 0,
        dataDir: String(data.dataDir || "")
      };
      consoleUrl = buildConsoleUrl(lastState);
      return data;
    })
    .catch(() => null);
}

function updatePrefs(patch) {
  prefs = { ...prefs, ...patch };
  return postJson(UI_STATE_ENDPOINT, patch).catch(() => null);
}

function h(tag, attrs, children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (k === "class") el.className = v;
    else if (k === "style") el.setAttribute("style", v);
    else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (v !== undefined && v !== null) el.setAttribute(k, String(v));
  }
  for (const child of [].concat(children || [])) {
    if (child === null || child === undefined) continue;
    el.append(typeof child === "string" ? document.createTextNode(child) : child);
  }
  return el;
}

const BAR_STYLE = "display:flex;align-items:center;gap:8px;padding:8px 10px;border-bottom:1px solid rgba(148,163,184,.25);";
const FRAME_STYLE = "flex:1;width:100%;border:0;background:transparent;";

function renderConsolePage(el) {
  el.innerHTML = "";
  el.style.display = "flex";
  el.style.flexDirection = "column";
  el.style.height = "100%";
  const statusDot = h("span", { style: "width:8px;height:8px;border-radius:50%;background:#64748b;display:inline-block;" });
  const statusText = h("span", { style: "font-size:12px;color:#94a3b8;" }, "检查中…");
  const frame = h("iframe", { style: FRAME_STYLE, title: "Azure Wand Console" });
  const syncStatus = () => {
    const running = Boolean(lastState.running);
    statusDot.style.background = running ? "#38bdf8" : "#64748b";
    statusText.textContent = running ? `运行中 · 端口 ${lastState.port}` : "未运行";
    const url = buildConsoleUrl(lastState);
    if (url && frame.getAttribute("src") !== url) frame.setAttribute("src", url);
  };
  const bar = h(
    "div",
    { style: BAR_STYLE },
    [
      h("span", { style: "font-size:16px;", title: "Azure Wand" }, "🪄"),
      h("strong", { style: "font-size:13px;" }, "苍蓝魔杖控制台"),
      statusDot,
      statusText,
      h(
        "button",
        {
          style: "margin-left:auto;font-size:12px;padding:2px 8px;cursor:pointer;",
          onclick: () => refreshState(true).then(syncStatus)
        },
        "刷新"
      ),
      h("button", { style: "font-size:12px;padding:2px 8px;cursor:pointer;", onclick: openConsoleWindow }, "新窗口打开")
    ]
  );
  el.append(bar, frame);
  syncStatus();
  refreshState(true).then(syncStatus);
}

function renderToggleRow(labelText, key) {
  const input = h("input", { type: "checkbox" });
  input.checked = Boolean(prefs[key]);
  input.addEventListener("change", () => {
    updatePrefs({ [key]: input.checked });
  });
  return h("label", { style: "display:flex;align-items:center;gap:8px;padding:6px 0;font-size:13px;" }, [input, labelText]);
}

function renderPluginConfig(el) {
  el.innerHTML = "";
  const dirText = lastState.dataDir || "加载中…";
  const container = h("div", { style: "display:flex;flex-direction:column;gap:4px;padding:4px 0;max-width:520px;" }, [
    h("div", { style: "font-weight:600;font-size:14px;padding-bottom:4px;" }, "苍蓝魔杖"),
    renderToggleRow("在左侧边栏显示苍蓝魔杖", "showInSidebar"),
    renderToggleRow("在右侧边栏显示苍蓝魔杖", "showInRightSidebar"),
    h(
      "button",
      { style: "align-self:flex-start;font-size:12px;padding:4px 10px;margin-top:4px;cursor:pointer;", onclick: openConsoleWindow },
      "新窗口打开控制台"
    ),
    h("div", { style: "font-size:12px;color:#94a3b8;margin-top:4px;word-break:break-all;" }, [
      "当前配置目录：",
      h("code", null, dirText)
    ])
  ]);
  el.append(container);
  refreshState(false).then(() => {
    const code = container.querySelector("code");
    if (code && lastState.dataDir) code.textContent = lastState.dataDir;
  });
}

function safeSlot(ctx, slotName, definition) {
  try {
    if (!ctx || typeof ctx.slot !== "function") return false;
    ctx.slot(slotName, definition);
    return true;
  } catch {
    return false;
  }
}

function apply(ctx) {
  // 1) 独立控制台主页面
  safeSlot(ctx, "main", { key: "azure-wand-console", title: LABEL, component: renderConsolePage });
  // 2) 左侧边栏入口（默认配置 0 延迟可见）
  if (prefs.showInSidebar) {
    safeSlot(ctx, "sidebar.panellist", {
      id: "azure-wand-console",
      order: 37,
      label: LABEL,
      onClick: () => openConsoleWindow()
    });
  }
  // 3) 右侧边栏入口（默认配置 0 延迟可见）
  if (prefs.showInRightSidebar) {
    safeSlot(ctx, "sidebarRightTabs", { key: "azure-wand-console", title: LABEL, order: 37 });
    safeSlot(ctx, "sidebar.right.pane.tab", { key: "azure-wand-console", title: LABEL, render: renderConsolePage });
    safeSlot(ctx, "sidebar.right.pane.tab.title", { key: "azure-wand-console", title: LABEL });
  }
  // 4) 插件配置页
  safeSlot(ctx, "plugins.bundle.config", { key: PLUGIN_NAME, title: LABEL, render: renderPluginConfig });
  // 异步同步持久化偏好
  refreshState(false);
  return ctx;
}

function factory() {
  return { name: PLUGIN_NAME, version: PLUGIN_VERSION, apply };
}

module.exports = { name: PLUGIN_NAME, version: PLUGIN_VERSION, factory, apply, default: { name: PLUGIN_NAME, version: PLUGIN_VERSION, apply } };

if (typeof window !== "undefined" && window.__ModuleLoader__ && typeof window.__ModuleLoader__.load === "function") {
  window.__ModuleLoader__.load({ name: PLUGIN_NAME, version: PLUGIN_VERSION, factory, apply });
}
