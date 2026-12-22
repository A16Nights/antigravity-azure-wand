#!/usr/bin/env node
import fs from "node:fs";
import readline from "node:readline";
import { WandStore } from "./lib/wand-store.mjs";
import { fetchBridgeStatus, callBridgeReadPage, callBridgeAct } from "./lib/live-sense-bridge.mjs";
import {
  readDesktopWindowText,
  readExplorerContext,
  readClipboardText,
  listActiveApps
} from "./lib/live-sense-desktop.mjs";

const PLUGIN_VERSION = (() => {
  try {
    return JSON.parse(fs.readFileSync(new URL("./plugin.json", import.meta.url), "utf8")).version || "1.5.0";
  } catch {
    return "1.5.0";
  }
})();

const store = new WandStore();
store.ensureInitialized();

const TOOLS = [
  {
    name: "live_sense_context",
    description:
      "苍蓝魔杖 · 一键感知用户当前正在做的事情（零截图原生直读）：按侧栏面板自定义开关，一次性汇总当前浏览器激活标签页标题/URL/正文摘要、文件资源管理器当前目录与选中文件、前台活跃桌面窗口的 UIA 真实文本、以及剪贴板内容。",
    inputSchema: {
      type: "object",
      properties: {
        includeBrowserBody: { type: "boolean", description: "可选：是否附带当前激活网页正文摘要（默认遵循面板设置）" },
        includeExplorer: { type: "boolean", description: "可选：是否附带资源管理器路径与选中项（默认遵循面板设置）" },
        includeClipboard: { type: "boolean", description: "可选：是否附带剪贴板文本（默认遵循面板设置）" },
        includeForegroundText: { type: "boolean", description: "可选：是否附带前台窗口 UIA 文本（默认遵循面板设置）" }
      }
    }
  },
  {
    name: "live_sense_browser_tabs",
    description:
      "苍蓝魔杖 · 列出用户本机 Edge/Chrome 浏览器当前打开的所有标签页（标题、URL、激活状态、tabId），毫秒级零截图返回。适合先确认用户正开着哪些网页。",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "可选：按标题或 URL 关键词过滤标签页" },
        activeOnly: { type: "boolean", description: "可选：仅返回当前激活标签页" }
      }
    }
  },
  {
    name: "live_sense_read_page",
    description:
      "苍蓝魔杖 · 原生直读用户本机浏览器页面真实数据（含登录态、动态渲染内容、划选文字、表格、链接与草稿，完全不靠截图）。当用户粘贴链接或询问正在看的网页时优先调用。",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", description: "可选：要读取的页面 URL（优先匹配浏览器已打开的标签页；留空则读取当前激活标签页）" },
        tabId: { type: "integer", description: "可选：精确指定某个浏览器标签页 ID" },
        extractMode: {
          type: "string",
          enum: ["smart", "full_text", "structured"],
          description: "可选：提取模式 smart(智能正文) / full_text(全量文本) / structured(结构化 Markdown)，默认遵循面板设置"
        },
        maxChars: { type: "integer", minimum: 500, maximum: 80000, description: "可选：单页最大返回字符数" },
        includeInteractive: { type: "boolean", default: false, description: "返回 snapshotId 和可交互元素引用" }
      }
    }
  },
  {
    name: "live_sense_act",
    description: "在指定标签页执行一次 DOM 操作。建议先用 live_sense_read_page(includeInteractive=true) 获取 ref 并附上 snapshotId。快照失效时重新读取。press 派发合成键盘事件。",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["tabId", "action"],
      properties: {
        tabId: { type: "integer", minimum: 0 },
        snapshotId: { type: "string", minLength: 1 },
        action: { type: "string", enum: ["click", "fill", "select", "press", "scroll", "wait_selector"] },
        ref: { type: "string", pattern: "^#[1-9][0-9]*$", description: "元素引用，如 #3" },
        selector: { type: "string", minLength: 1, description: "CSS 选择器，定位首个匹配元素" },
        value: { type: "string", description: "填入文本或选项的 value" },
        key: { type: "string", minLength: 1, description: "KeyboardEvent.key，如 Enter" },
        deltaX: { type: "number", description: "水平滚动像素" },
        deltaY: { type: "number", description: "垂直滚动像素" },
        timeoutMs: { type: "integer", minimum: 1000, maximum: 20000 }
      },
      allOf: [
        { if: { properties: { action: { enum: ["click", "fill", "select", "press"] } } },
          then: { oneOf: [{ required: ["ref"] }, { required: ["selector"] }] } },
        { if: { properties: { action: { enum: ["fill", "select"] } } }, then: { required: ["value"] } },
        { if: { properties: { action: { const: "press" } } }, then: { required: ["key"] } },
        { if: { properties: { action: { const: "wait_selector" } } }, then: { required: ["selector"] } }
      ]
    }
  },
  {
    name: "live_sense_read_app",
    description:
      "苍蓝魔杖 · 原生直读正在运行的 Windows 桌面程序数据（零截图）：支持读取前台活跃窗口 UIA 文本、按标题/进程名/句柄读取指定程序文本、读取文件资源管理器打开的路径与选中文件、读取剪贴板文本或列出活跃程序。",
    inputSchema: {
      type: "object",
      required: ["mode"],
      properties: {
        mode: {
          type: "string",
          enum: ["foreground", "window", "explorer", "clipboard", "processes"],
          description: "读取模式：foreground(前台窗口文本) / window(指定窗口文本) / explorer(资源管理器路径与选中文件) / clipboard(剪贴板文本) / processes(列出活跃桌面程序)"
        },
        title: { type: "string", description: "mode='window' 时按窗口标题模糊匹配" },
        processName: { type: "string", description: "mode='window' 时按进程名模糊匹配（如 Code、notepad、QQ）" },
        hwnd: { type: "integer", description: "mode='window' 时精确指定窗口句柄" }
      }
    }
  }
];

async function handleToolCall(name, args = {}) {
  const cfg = store.readConfig();
  const ls = cfg.liveSense;
  if (!ls?.enabled) {
    return { ok: false, disabled: true, error: "苍蓝魔杖「原生直读」总开关当前已关闭，请在侧栏面板开启后再试。" };
  }

  if (name === "live_sense_browser_tabs") {
    if (!ls.browserBridgeEnabled) {
      return { ok: false, disabled: true, error: "浏览器直读桥已在苍蓝魔杖设置中关闭。" };
    }
    const st = await fetchBridgeStatus(ls);
    if (!st.ok) return st;
    let tabs = Array.isArray(st.tabs) ? st.tabs : [];
    if (args.activeOnly) tabs = tabs.filter((t) => t.active);
    const q = String(args.query || "").trim().toLowerCase();
    if (q) {
      tabs = tabs.filter((t) => (t.title || "").toLowerCase().includes(q) || (t.url || "").toLowerCase().includes(q));
    }
    return {
      ok: true,
      connected: st.connected,
      browser: st.browser,
      totalTabs: st.tabCount,
      matchedCount: tabs.length,
      tabs
    };
  }

  if (name === "live_sense_read_page") {
    return callBridgeReadPage(ls, {
      url: args.url,
      tabId: args.tabId,
      extractMode: args.extractMode,
      maxChars: args.maxChars,
      includeInteractive: args.includeInteractive
    });
  }

  if (name === "live_sense_act") {
    if (!ls.browserBridgeEnabled || ls.browserActEnabled !== true) {
      return { ok: false, disabled: true, error: "浏览器 DOM 直操未开启" };
    }
    return callBridgeAct(ls, args);
  }

  if (name === "live_sense_read_app") {
    const mode = String(args.mode || "foreground");
    if (mode === "foreground") return readDesktopWindowText({ foregroundOnly: true }, ls);
    if (mode === "window") {
      return readDesktopWindowText(
        { hwnd: args.hwnd, title: args.title, processName: args.processName, foregroundOnly: false },
        ls
      );
    }
    if (mode === "explorer") return readExplorerContext(ls);
    if (mode === "clipboard") return readClipboardText(ls);
    if (mode === "processes") return listActiveApps(ls);
    return { ok: false, error: `不支持的读取模式: ${mode}` };
  }

  if (name === "live_sense_context") {
    const wantBrowser = ls.browserBridgeEnabled && ls.contextIncludeBrowser;
    const wantBrowserBody = ls.browserBridgeEnabled && (args.includeBrowserBody !== undefined ? Boolean(args.includeBrowserBody) : ls.contextIncludeBrowserBody);
    const wantExplorer = ls.explorerEnabled && (args.includeExplorer !== undefined ? Boolean(args.includeExplorer) : ls.contextIncludeExplorer);
    const wantClipboard = ls.clipboardEnabled && (args.includeClipboard !== undefined ? Boolean(args.includeClipboard) : ls.contextIncludeClipboard);
    const wantForeground = ls.desktopUiaEnabled && (args.includeForegroundText !== undefined ? Boolean(args.includeForegroundText) : ls.contextIncludeForegroundText);

    const tasks = {};
    if (wantBrowser) {
      tasks.browserStatus = fetchBridgeStatus(ls);
      if (wantBrowserBody) {
        tasks.browserActivePage = callBridgeReadPage(ls, { maxChars: ls.contextBrowserBodyMaxChars });
      }
    }
    if (wantExplorer) tasks.explorer = readExplorerContext(ls);
    if (wantClipboard) tasks.clipboard = readClipboardText(ls);
    if (wantForeground) tasks.foreground = readDesktopWindowText({ foregroundOnly: true }, ls);

    const keys = Object.keys(tasks);
    const results = await Promise.all(keys.map((k) => tasks[k].catch((e) => ({ ok: false, error: e?.message || String(e) }))));
    const out = { ok: true, timestamp: new Date().toISOString() };
    keys.forEach((k, idx) => {
      out[k] = results[idx];
    });
    return out;
  }

  return { ok: false, error: `未知工具: ${name}` };
}

function writeMsg(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req;
  try {
    req = JSON.parse(trimmed);
  } catch {
    return;
  }
  const { id, method, params } = req;
  if (method === "notifications/initialized" || id === undefined) return;

  try {
    if (method === "initialize") {
      writeMsg({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: params?.protocolVersion || "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: "azure-wand-sense", version: PLUGIN_VERSION }
        }
      });
      return;
    }
    if (method === "tools/list") {
      // Keep the legacy read-only tool list when the browser channel is offline by configuration.
      const ls = store.readConfig().liveSense;
      const tools = ls?.enabled && ls.browserBridgeEnabled ? TOOLS : TOOLS.filter((t) => t.name !== "live_sense_act");
      writeMsg({ jsonrpc: "2.0", id, result: { tools } });
      return;
    }
    if (method === "tools/call") {
      const result = await handleToolCall(params?.name, params?.arguments || {});
      writeMsg({
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
          isError: result?.ok === false
        }
      });
      return;
    }
    writeMsg({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } });
  } catch (err) {
    writeMsg({ jsonrpc: "2.0", id, error: { code: -32000, message: err?.message || String(err) } });
  }
});
