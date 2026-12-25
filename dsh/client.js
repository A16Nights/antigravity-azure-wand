/**
 * dsh-azure-wand — browser half (DSH web client plugin).
 *
 * 独立苍蓝魔杖可视化控制台页面 + 左侧边栏入口 + 右侧边栏「苍蓝魔杖」标签页 + 插件配置页。
 * 采用与 DSH 真实前端协议完全一致的 window.__ModuleLoader__ + React + ctx.slots 手写 bundle，零构建步骤。
 */
window.__ModuleLoader__.load({
  id: "dsh-azure-wand",
  factory: (require) => {
    const module = { exports: {} };
    const exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
    const React = require("react");
    const h = React.createElement;
    const { useState, useEffect, useCallback } = React;

    const NS = "dsh-azure-wand";
    const PANEL_KEY = "azure-wand-console";
    const API = "/api/azure-wand/ui-state";
    const DEFAULT_URL = "http://127.0.0.1:39782/";

    const inject = ["slots"];

    const CSS = `
.__azw_root{display:flex;flex-direction:column;width:100%;height:100%;min-height:0;background:#070d1d;color:#dfe8ff}
.__azw_bar{display:flex;align-items:center;gap:8px;padding:6px 12px;border-bottom:1px solid rgba(56,189,248,.22);background:rgba(10,18,38,.92);font-size:13px}
.__azw_title{display:flex;align-items:center;gap:6px;font-weight:600;color:#bae6fd}
.__azw_spacer{flex:1}
.__azw_btn{padding:3px 10px;border-radius:6px;border:1px solid rgba(56,189,248,.28);background:rgba(18,38,76,.55);color:#bae6fd;font-size:12px;cursor:pointer;transition:transform .15s ease,box-shadow .15s ease,background .15s ease}
.__azw_btn:hover{transform:translateY(-1px);box-shadow:0 0 10px rgba(56,189,248,.4);background:rgba(28,58,112,.68)}
.__azw_toggle{display:inline-flex;align-items:center;gap:6px;font-size:12px;color:#bae6fd;cursor:pointer;user-select:none;transition:color .15s ease}
.__azw_toggle:hover{color:#fff}
.__azw_frame{flex:1;width:100%;border:0;min-height:0;background:#070d1d}
.__azw_status{padding:24px;font-size:13px;color:#8fa8cc}
.__azw_card{padding:16px 20px;border:1px solid rgba(56,189,248,.22);border-radius:12px;background:rgba(14,24,48,.65);margin-bottom:12px;max-width:640px}
.__azw_card h3{margin:0 0 10px;font-size:15px;color:#bae6fd}
.__azw_row{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:8px 0;font-size:13px}
.__azw_muted{font-size:12px;color:#8fa8cc;word-break:break-all}
.__azw_config{padding:20px;max-width:720px}
.__azw_switch{position:relative;width:38px;height:20px;border-radius:10px;border:1px solid rgba(56,189,248,.32);background:rgba(30,45,82,.65);cursor:pointer;transition:background .15s ease,box-shadow .15s ease}
.__azw_switch::after{content:"";position:absolute;top:2px;left:2px;width:14px;height:14px;border-radius:50%;background:#8fa8cc;transition:left .15s ease,background .15s ease}
.__azw_switch.on{background:rgba(56,189,248,.65);box-shadow:0 0 8px rgba(56,189,248,.45)}
.__azw_switch.on::after{left:20px;background:#fff}
.__azw_err{font-size:12px;color:#ff9a9a}
`;

    function Icon({ size = 16 }) {
      return h("svg", {
        width: size, height: size, viewBox: "0 0 24 24", fill: "none",
        stroke: "currentColor", strokeWidth: 1.6, strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": true,
      },
        h("path", { d: "M15 4V2m0 14v-2M8 9h2m10 0h2m-4.2-3.8 1.4-1.4m-8.4 8.4L3 21l2.8-2.8" }),
        h("path", { d: "M15 9l-9 9" }),
        h("circle", { cx: 15, cy: 9, r: 2 }));
    }

    async function fetchState(ensure = false) {
      const res = await fetch(`${API}${ensure ? "?ensure=1" : ""}`, { cache: "no-store" });
      const data = await res.json().catch(() => null);
      if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
      return data || {};
    }

    async function postState(patch) {
      const res = await fetch(API, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(patch),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
      return data || {};
    }

    function WandConsolePage({ getPrefs, subscribePrefs, onToggleSidebar }) {
      const [prefs, setPrefs] = useState(getPrefs);
      const [state, setState] = useState(null);
      const [error, setError] = useState(null);
      const [loading, setLoading] = useState(true);
      const [reloadKey, setReloadKey] = useState(0);

      useEffect(() => subscribePrefs(setPrefs), [subscribePrefs]);

      useEffect(() => {
        let alive = true;
        setLoading(true);
        setError(null);
        fetchState(true)
          .then((s) => { if (alive) setState(s); })
          .catch((e) => { if (alive) setError(e.message); })
          .finally(() => { if (alive) setLoading(false); });
        return () => { alive = false; };
      }, [reloadKey]);

      const url = state?.url || (error ? DEFAULT_URL : null);
      return h("div", { className: "__azw_root" },
        h("div", { className: "__azw_bar" },
          h("span", { className: "__azw_title" }, h(Icon, { size: 15 }), " 苍蓝魔杖控制台"),
          state?.running && h("span", { className: "__azw_muted" }, `● 端口 ${state.port}`),
          h("span", { className: "__azw_spacer" }),
          prefs && h("label", { className: "__azw_toggle", onClick: onToggleSidebar },
            h("span", { className: `__azw_switch${prefs.showInSidebar ? " on" : ""}` }),
            "左侧栏显示"),
          h("button", { type: "button", className: "__azw_btn", onClick: () => setReloadKey((k) => k + 1) }, "刷新"),
          url && h("button", {
            type: "button", className: "__azw_btn",
            onClick: () => window.open(url, "_blank", "noopener"),
          }, "新窗口打开"),
        ),
        loading && h("div", { className: "__azw_status" }, "正在拉起独立苍蓝魔杖控制台…"),
        error && !loading && h("div", { className: "__azw_status" },
          h("div", { className: "__azw_err" }, `启动失败：${error}`),
          h("button", { type: "button", className: "__azw_btn", onClick: () => setReloadKey((k) => k + 1) }, "重试"),
        ),
        url && h("iframe", { key: reloadKey, className: "__azw_frame", src: url, title: "苍蓝魔杖控制台", allow: "clipboard-write" }),
      );
    }

    function SidebarEntry(props) {
      return h(Icon, { size: (props && props.size) || 18 });
    }

    function RightSidebarTitle() {
      return h("span", { style: { display: "inline-flex", alignItems: "center", gap: "6px" } }, h(Icon, { size: 15 }), "苍蓝魔杖");
    }

    function ConfigPage({ getPrefs, subscribePrefs, onChange, getDataDir }) {
      const [prefs, setPrefs] = useState(getPrefs);
      const [dataDir, setDataDir] = useState(getDataDir);
      const [openErr, setOpenErr] = useState(null);
      useEffect(() => subscribePrefs((p, dir) => { setPrefs(p); if (dir) setDataDir(dir); }), [subscribePrefs]);
      const toggle = (field) => { onChange({ [field]: !prefs[field] }); };
      const openConsole = useCallback(() => {
        setOpenErr(null);
        fetchState(true)
          .then((s) => { if (s.url) window.open(s.url, "_blank", "noopener"); else throw new Error(s.error || "无可用地址"); })
          .catch((e) => setOpenErr(e.message));
      }, []);

      const Row = ({ title, desc, field }) =>
        h("div", { className: "__azw_row" },
          h("div", null, h("div", null, title), h("div", { className: "__azw_muted" }, desc)),
          h("span", {
            className: `__azw_switch${prefs[field] ? " on" : ""}`, role: "switch", "aria-checked": prefs[field],
            onClick: () => toggle(field),
          }));

      return h("div", { className: "__azw_config" },
        h("div", { className: "__azw_card" },
          h("h3", null, "苍蓝魔杖 · 入口设置"),
          h(Row, { title: "在左侧边栏显示苍蓝魔杖", desc: "关闭后立即从左侧边栏移除，无需重启 DSH", field: "showInSidebar" }),
          h(Row, { title: "在右侧边栏显示苍蓝魔杖", desc: "在右侧工具栏注册「苍蓝魔杖」标签页，关闭后立即移除", field: "showInRightSidebar" })),
        h("div", { className: "__azw_card" },
          h("h3", null, "苍蓝魔杖独立控制台"),
          h("div", { className: "__azw_row" },
            h("span", { className: "__azw_muted" }, "实时调教 15 状态动态 AI 光标、玻璃思考浮窗、零截图直读开关与急停热键"),
            h("button", { type: "button", className: "__azw_btn", onClick: openConsole }, "新窗口打开控制台")),
          openErr && h("div", { className: "__azw_err" }, `启动失败：${openErr}`),
          h("div", { className: "__azw_muted", style: { marginTop: 8 } }, `配置目录：${dataDir || "（未获取）"}`)),
      );
    }

    function apply(ctx) {
      injectStyle();
      const prefsRef = { current: { showInSidebar: true, showInRightSidebar: true } };
      const dataDirRef = { current: null };
      const listeners = new Set();
      const getPrefs = () => ({ ...prefsRef.current });
      const getDataDir = () => dataDirRef.current;
      const subscribePrefs = (fn) => { listeners.add(fn); return () => listeners.delete(fn); };
      const notifyPrefs = () => {
        const snap = getPrefs();
        for (const fn of listeners) { try { fn(snap, dataDirRef.current); } catch {} }
      };
      let rightTabsSvc = null;

      const applyPrefs = (next) => {
        prefsRef.current = { ...prefsRef.current, ...next };
        notifyPrefs();
        syncSidebar();
        syncRightSidebar();
        postState(next).catch(() => {});
      };

      let sidebarDisposer = null;
      const syncSidebar = () => {
        if (prefsRef.current.showInSidebar && !sidebarDisposer) {
          sidebarDisposer = ctx.slots.inject("sidebar.panellist", () =>
            ctx.slots.register({ name: "sidebar.panellist", id: PANEL_KEY, order: 37, label: () => "苍蓝魔杖" }, SidebarEntry));
        } else if (!prefsRef.current.showInSidebar && sidebarDisposer) {
          try { sidebarDisposer(); } catch {}
          sidebarDisposer = null;
        }
      };

      const renderConsole = () =>
        h(WandConsolePage, { getPrefs, subscribePrefs, onToggleSidebar: () => applyPrefs({ showInSidebar: !prefsRef.current.showInSidebar }) });

      let rightTabDisposer = null;
      let rightPaneDisposer = null;
      let rightTitleDisposer = null;
      const disposeRight = () => {
        for (const fn of [rightTabDisposer, rightPaneDisposer, rightTitleDisposer]) {
          try { fn?.(); } catch {}
        }
        rightTabDisposer = rightPaneDisposer = rightTitleDisposer = null;
      };
      const syncRightSidebar = () => {
        if (prefsRef.current.showInRightSidebar) {
          if (!rightPaneDisposer) {
            rightPaneDisposer = ctx.slots.inject("sidebar.right.pane.tab", () =>
              ctx.slots.register({ name: "sidebar.right.pane.tab", key: PANEL_KEY }, renderConsole));
          }
          if (!rightTitleDisposer) {
            rightTitleDisposer = ctx.slots.inject("sidebar.right.pane.tab.title", () =>
              ctx.slots.register({ name: "sidebar.right.pane.tab.title", key: PANEL_KEY }, RightSidebarTitle));
          }
          if (!rightTabDisposer && rightTabsSvc && typeof rightTabsSvc.register === "function") {
            try {
              const d = rightTabsSvc.register({
                id: PANEL_KEY,
                kind: "azure-wand",
                priority: "extension",
                title: () => "苍蓝魔杖",
                guide: [{
                  id: PANEL_KEY,
                  order: 46,
                  title: () => "苍蓝魔杖",
                  description: () => "Windows 桌面与网页操控、零截图直读感知与 15 状态动态 AI 光标控制台",
                  icon: SidebarEntry,
                }],
              });
              rightTabDisposer = typeof d === "function" ? d : () => {};
            } catch {}
          }
        } else {
          disposeRight();
        }
      };

      if (typeof ctx.inject === "function") {
        try {
          ctx.inject(["sidebarRightTabs"], (subCtx) => {
            rightTabsSvc = typeof subCtx?.get === "function" ? subCtx.get("sidebarRightTabs") : subCtx?.sidebarRightTabs;
            syncRightSidebar();
            if (typeof subCtx?.effect === "function") subCtx.effect(() => () => { rightTabsSvc = null; disposeRight(); });
          });
        } catch {}
      }

      ctx.slots.inject("main", () =>
        ctx.slots.register({ name: "main", key: PANEL_KEY }, renderConsole));

      ctx.slots.inject("plugins.bundle.config", () =>
        ctx.slots.register({ name: "plugins.bundle.config", key: NS }, () =>
          h(ConfigPage, { getPrefs, subscribePrefs, onChange: applyPrefs, getDataDir })));

      syncSidebar();
      syncRightSidebar();

      fetchState(false)
        .then((s) => {
          prefsRef.current = {
            showInSidebar: s.showInSidebar !== false,
            showInRightSidebar: s.showInRightSidebar !== false,
          };
          dataDirRef.current = s.dataDir || null;
          notifyPrefs();
          syncSidebar();
          syncRightSidebar();
        })
        .catch(() => {});

      return () => {
        try { sidebarDisposer?.(); } catch {}
        disposeRight();
      };
    }

    function injectStyle() {
      if (typeof document === "undefined" || document.getElementById("__azw_style")) return;
      const el = document.createElement("style");
      el.id = "__azw_style";
      el.textContent = CSS;
      document.head.appendChild(el);
    }

    exports.apply = apply;
    exports.inject = inject;
    exports.name = NS;
    return module.exports;
  },
});
