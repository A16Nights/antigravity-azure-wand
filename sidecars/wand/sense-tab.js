/* 苍蓝魔杖 · 原生实时感知 (Live Sense) 高客制化侧栏面板模块 */
(function () {
  let senseStatus = null;
  let pollTimer = null;
  let lastPreviewText = "点击上方任意试读按钮，即可实时查看原生直读返回的纯数据结果。";

  function escHtml(s) {
    return String(s ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function getLs() {
    if (!window.draft) return null;
    if (!window.draft.liveSense || typeof window.draft.liveSense !== "object") {
      window.draft.liveSense = {};
    }
    return window.draft.liveSense;
  }

  function syncLiveSenseOnly(nextLiveSense) {
    if (!nextLiveSense || typeof nextLiveSense !== "object") return;
    if (window.state?.config) {
      window.state.config.liveSense = structuredClone(nextLiveSense);
    }
    if (window.draft) {
      window.draft.liveSense = structuredClone(nextLiveSense);
    }
  }

  let senseWrites = Promise.resolve();
  let domainTimer;
  function saveLiveSensePatch(patch, toastMsg) {
    senseWrites = senseWrites.then(() => writeLiveSensePatch(patch, toastMsg));
    return senseWrites;
  }

  async function writeLiveSensePatch(patch, toastMsg = "原生直读设置已生效") {
    if (!getLs()) return;
    try {
      const res = await window.api("/api/config", {
        method: "POST",
        body: JSON.stringify({ liveSense: patch })
      });
      if (res?.config?.liveSense) {
        syncLiveSenseOnly(res.config.liveSense);
      }
      if (res?.senseStatus) senseStatus = res.senseStatus;
      if (document.activeElement?.id === "sense-act-domains" || domainTimer ||
          ["browserActEnabled", "includeInteractive", "actDomainAllowlist"].some(k => k in patch)) {
        renderSenseStatusOnly();
      } else renderSenseTab();
      if (res?.senseBridgeReconfigure && res.senseBridgeReconfigure.ok === false) {
        if (window.showToast) {
          window.showToast(`⚠ 桥接监听失败：${res.senseBridgeReconfigure.error || "端口不可用"}`);
        }
        return;
      }
      if (toastMsg && window.showToast) window.showToast(toastMsg);
    } catch (e) {
      if (window.showToast) window.showToast("保存失败：" + e.message);
    }
  }

  async function refreshSenseStatus(silent = false) {
    try {
      const res = await window.api("/api/sense/status");
      senseStatus = res;
      renderSenseStatusOnly();
      if (!silent && window.showToast) window.showToast("已刷新原生直读实时状态");
    } catch (e) {
      if (!silent && window.showToast) window.showToast("刷新状态失败：" + e.message);
    }
  }

  function renderSenseStatusOnly() {
    const badgeEl = document.getElementById("sense-conn-badge");
    const tabCountEl = document.getElementById("sense-tab-count");
    const portStatEl = document.getElementById("sense-port-stat");
    const browserStatEl = document.getElementById("sense-browser-stat");
    const tabsBox = document.getElementById("sense-live-tabs");
    const extPathCode = document.getElementById("sense-ext-path");

    const st = senseStatus || {};
    if (extPathCode && st.extensionDir) extPathCode.textContent = st.extensionDir;
    if (badgeEl) {
      if (st.connected) {
        badgeEl.className = "badge ok";
        badgeEl.textContent = st.sharedInstance ? "🟢 浏览器扩展已在线（共享主桥接）" : "🟢 浏览器扩展已在线";
      } else if (st.listening) {
        badgeEl.className = "badge warn";
        badgeEl.textContent = st.sharedInstance ? "🟡 已连接主桥接 · 等待浏览器扩展" : "🟡 桥接就绪 · 等待浏览器扩展连接";
      } else {
        badgeEl.className = "badge danger";
        badgeEl.textContent = st.lastError ? `🔴 ${st.lastError}` : "🔴 桥接未监听";
      }
    }
    if (tabCountEl) tabCountEl.textContent = st.connected ? `${st.tabCount || 0} 个标签页` : "--";
    if (portStatEl) portStatEl.textContent = st.port ? `127.0.0.1:${st.port}` : "--";
    if (browserStatEl) {
      browserStatEl.textContent = st.connected
        ? `${st.browser?.name || "Browser"} v${st.browser?.extensionVersion || "1.0"}`
        : "未连接";
    }
    if (tabsBox) {
      const tabs = Array.isArray(st.tabs) ? st.tabs : [];
      if (!st.connected) {
        tabsBox.innerHTML = `<div class="muted">浏览器扩展尚未连接。点击上方「📂 打开浏览器扩展目录」，在 Edge（<code>edge://extensions</code>）或 Chrome（<code>chrome://extensions</code>）开启「开发人员模式」→「加载解压缩的扩展」选中该目录即可秒连~</div>`;
      } else if (!tabs.length) {
        tabsBox.innerHTML = `<div class="muted">当前浏览器没有可见标签页。</div>`;
      } else {
        tabsBox.innerHTML = tabs.slice(0, 18).map((t) => `
          <div class="win-item" style="gap:8px;">
            <span class="win-title" title="${escHtml(t.url)}">
              ${t.active ? '<span class="badge ok" style="margin-right:5px;">当前页</span>' : ""}
              ${!t.allowed ? '<span class="badge danger" style="margin-right:5px;">隐私跳过</span>' : ""}
              ${escHtml(t.title || t.url)}
            </span>
            <button type="button" class="btn sm" data-sense-action="read-tab" data-tab-id="${Number(t.id)}">直读此页</button>
          </div>
        `).join("");
      }
    }
  }

  function renderTagList(containerId, items, kind) {
    const box = document.getElementById(containerId);
    if (!box) return;
    if (!items || !items.length) {
      box.innerHTML = '<span class="muted">暂无规则</span>';
      return;
    }
    box.innerHTML = items.map((item, idx) => `
      <span class="prog-tag">
        <span>${escHtml(item)}</span>
        <button type="button" title="移除" data-sense-action="remove-rule" data-field="${escHtml(kind)}" data-index="${idx}">×</button>
      </span>
    `).join("");
  }

  function bindDelegatedEvents(root) {
    if (root._senseBound) return;
    root._senseBound = true;
    root.addEventListener("click", (ev) => {
      const btn = ev.target.closest("[data-sense-action]");
      if (!btn) return;
      const action = btn.dataset.senseAction;
      if (action === "read-tab") {
        window.__senseTest("page", { tabId: Number(btn.dataset.tabId) });
      } else if (action === "remove-rule") {
        window.__senseRemoveRule(btn.dataset.field, Number(btn.dataset.index));
      }
    });
  }

  function renderSenseTab() {
    const root = document.getElementById("tab-sense");
    const ls = getLs();
    if (!root || !ls) return;
    bindDelegatedEvents(root);

    const prevOut = document.getElementById("sense-test-output");
    if (prevOut && prevOut.textContent) lastPreviewText = prevOut.textContent;

    const extDir = senseStatus?.extensionDir || window.state?.meta?.browserExtensionDir || "";

    root.innerHTML = `
      <div class="card stack">
        <div class="row between">
          <div>
            <div class="card-title">📡 原生实时感知 · Live Sense（零截图直读引擎）</div>
            <div class="muted">直接读取本机 Edge / Chrome 网页登录态 DOM、运行中桌面软件 UIA 文本、资源管理器路径与选中文件、剪贴板，完全不靠截图。</div>
          </div>
          <button type="button" class="master-btn ${ls.enabled ? "on" : "off"}" onclick="window.__senseToggle('enabled')">
            ${ls.enabled ? "● 原生直读：已开启" : "○ 原生直读：已停用"}
          </button>
        </div>

        <div class="status-grid">
          <div class="stat-box"><div class="stat-k">浏览器桥接状态</div><div class="stat-v"><span id="sense-conn-badge" class="badge">检测中...</span></div></div>
          <div class="stat-box"><div class="stat-k">在线标签页</div><div class="stat-v" id="sense-tab-count">--</div></div>
          <div class="stat-box"><div class="stat-k">本机监听地址</div><div class="stat-v" id="sense-port-stat">127.0.0.1:${escHtml(ls.bridgePort || 18876)}</div></div>
          <div class="stat-box"><div class="stat-k">已接入浏览器</div><div class="stat-v" id="sense-browser-stat">--</div></div>
        </div>

        <div class="row" style="gap:7px;">
          <button type="button" class="btn primary sm" onclick="window.__senseOpenExtDir()">📂 打开浏览器扩展目录</button>
          <button type="button" class="btn sm" onclick="window.__senseCopyExtDir()">📋 复制扩展路径</button>
          <button type="button" class="btn sm" onclick="window.__senseRefresh()">🔄 刷新连接态</button>
          <button type="button" class="btn sm" onclick="window.__senseReset()">↺ 仅重置直读配置</button>
        </div>
        <div class="muted" style="font-size:11.5px;">扩展目录（支持 Edge / Chrome / Chromium）：<code id="sense-ext-path">${escHtml(extDir)}</code></div>
      </div>

      <div class="card stack">
        <div class="card-title">浏览器桥接 · DOM 直操</div>
        <label class="row"><input type="checkbox" ${ls.browserActEnabled ? "checked" : ""} onchange="window.__senseSet('browserActEnabled', this.checked)">允许浏览器 DOM 直接操作</label>
        <label class="row"><input type="checkbox" ${ls.includeInteractive ? "checked" : ""} onchange="window.__senseSet('includeInteractive', this.checked)">附带交互元素编号 #N</label>
        <label class="stack">DOM 直操域名白名单（留空默认放行非黑名单站点）
          <input type="text" id="sense-act-domains" placeholder="example.com, app.example.com" value="${escHtml((ls.actDomainAllowlist || []).join(', '))}" oninput="window.__senseDomains(this.value)">
        </label>
      </div>
      <div class="card stack">
        <div class="card-title">🧪 一键实测直读预览（所见即 Agent 读到的原生数据）</div>
        <div class="row" style="gap:7px;">
          <button type="button" class="btn sm" onclick="window.__senseTest('page')">🌐 试读当前网页</button>
          <button type="button" class="btn sm" onclick="window.__senseTest('foreground')">🪟 试读前台程序文本</button>
          <button type="button" class="btn sm" onclick="window.__senseTest('explorer')">📁 试读资源管理器</button>
          <button type="button" class="btn sm" onclick="window.__senseTest('clipboard')">📋 试读剪贴板</button>
          <button type="button" class="btn sm" onclick="window.__senseTest('context')">✨ 试读一键综合上下文</button>
        </div>
        <pre id="sense-test-output" style="margin:0;padding:10px;border-radius:9px;background:var(--panel-2);border:1px solid var(--border);max-height:240px;overflow:auto;font-size:11.5px;white-space:pre-wrap;word-break:break-word;">${escHtml(lastPreviewText)}</pre>
      </div>

      <div class="card stack">
        <div class="row between">
          <div class="card-title">📑 当前浏览器已同步标签页（点击可直接试读）</div>
          <button type="button" class="btn sm" onclick="window.__senseRefresh()">刷新列表</button>
        </div>
        <div id="sense-live-tabs" class="stack" style="gap:6px;max-height:210px;overflow:auto;"></div>
      </div>

      <div class="card stack">
        <div class="card-title">🎛️ 四大感知通道独立开关</div>
        <div class="row" style="gap:14px;">
          <label class="row" style="cursor:pointer;"><input type="checkbox" ${ls.browserBridgeEnabled ? "checked" : ""} onchange="window.__senseSet('browserBridgeEnabled', this.checked)" /> 🌐 浏览器直读桥 (Edge / Chrome)</label>
          <label class="row" style="cursor:pointer;"><input type="checkbox" ${ls.desktopUiaEnabled ? "checked" : ""} onchange="window.__senseSet('desktopUiaEnabled', this.checked)" /> 🪟 桌面程序 UIA 文本直读</label>
          <label class="row" style="cursor:pointer;"><input type="checkbox" ${ls.explorerEnabled ? "checked" : ""} onchange="window.__senseSet('explorerEnabled', this.checked)" /> 📁 资源管理器目录与选中文件</label>
          <label class="row" style="cursor:pointer;"><input type="checkbox" ${ls.clipboardEnabled ? "checked" : ""} onchange="window.__senseSet('clipboardEnabled', this.checked)" /> 📋 剪贴板文本直读</label>
        </div>
      </div>

      <div class="card stack">
        <div class="card-title">🌐 浏览器正文提取与 URL 策略精细定制</div>

        <div>
          <div class="muted" style="margin-bottom:5px;">粘贴链接（URL）解析策略（单一真源控制）</div>
          <div class="seg-group">
            <button type="button" class="seg-btn ${ls.urlStrategy === "tab_first_fallback" ? "active" : ""}" onclick="window.__senseSet('urlStrategy', 'tab_first_fallback')">优先读已开标签页 → 否则常规检索</button>
            <button type="button" class="seg-btn ${ls.urlStrategy === "tab_only" ? "active" : ""}" onclick="window.__senseSet('urlStrategy', 'tab_only')">仅读已开标签页</button>
            <button type="button" class="seg-btn ${ls.urlStrategy === "silent_open_if_missing" ? "active" : ""}" onclick="window.__senseSet('urlStrategy', 'silent_open_if_missing')">未开时用登录态后台静默打开并关闭</button>
          </div>
        </div>

        <div>
          <div class="muted" style="margin-bottom:5px;">网页内容提取模式</div>
          <div class="seg-group">
            <button type="button" class="seg-btn ${ls.extractMode === "smart" ? "active" : ""}" onclick="window.__senseSet('extractMode', 'smart')">智能正文清洗 (smart)</button>
            <button type="button" class="seg-btn ${ls.extractMode === "structured" ? "active" : ""}" onclick="window.__senseSet('extractMode', 'structured')">结构化 Markdown (structured)</button>
            <button type="button" class="seg-btn ${ls.extractMode === "full_text" ? "active" : ""}" onclick="window.__senseSet('extractMode', 'full_text')">完整纯文本 (full_text)</button>
          </div>
        </div>

        <div class="row between">
          <span>单页最大返回字符数：<code>${escHtml(ls.pageMaxChars)}</code> 字</span>
          <input type="range" min="2000" max="50000" step="1000" value="${escHtml(ls.pageMaxChars)}" style="width:220px;" onchange="window.__senseSet('pageMaxChars', Number(this.value))" />
        </div>
        <div class="row between">
          <span>最大提取超链接数：<code>${escHtml(ls.maxLinks)}</code> 条</span>
          <input type="range" min="10" max="150" step="5" value="${escHtml(ls.maxLinks)}" style="width:220px;" onchange="window.__senseSet('maxLinks', Number(this.value))" />
        </div>
        <div class="row between">
          <span>静默后台打开等待渲染：<code>${escHtml(ls.silentOpenWaitMs)}</code> ms</span>
          <input type="range" min="800" max="8000" step="200" value="${escHtml(ls.silentOpenWaitMs)}" style="width:220px;" onchange="window.__senseSet('silentOpenWaitMs', Number(this.value))" />
        </div>

        <div class="row" style="gap:14px;">
          <label class="row" style="cursor:pointer;"><input type="checkbox" ${ls.includeSelection ? "checked" : ""} onchange="window.__senseSet('includeSelection', this.checked)" /> 提取鼠标划选文字</label>
          <label class="row" style="cursor:pointer;"><input type="checkbox" ${ls.includeLinks ? "checked" : ""} onchange="window.__senseSet('includeLinks', this.checked)" /> 提取页面关键链接</label>
          <label class="row" style="cursor:pointer;"><input type="checkbox" ${ls.includeTables ? "checked" : ""} onchange="window.__senseSet('includeTables', this.checked)" /> 提取表格为 Markdown</label>
          <label class="row" style="cursor:pointer;"><input type="checkbox" ${ls.includeMeta ? "checked" : ""} onchange="window.__senseSet('includeMeta', this.checked)" /> 提取 Meta 作者/摘要</label>
          <label class="row" style="cursor:pointer;"><input type="checkbox" ${ls.includeFormDrafts ? "checked" : ""} onchange="window.__senseSet('includeFormDrafts', this.checked)" /> 提取输入框草稿（自动跳过密码框）</label>
          <label class="row" style="cursor:pointer;"><input type="checkbox" ${ls.skipIncognito ? "checked" : ""} onchange="window.__senseSet('skipIncognito', this.checked)" /> 跳过无痕/隐私窗口</label>
          <label class="row" style="cursor:pointer;"><input type="checkbox" ${ls.flashBadgeOnRead ? "checked" : ""} onchange="window.__senseSet('flashBadgeOnRead', this.checked)" /> 直读时扩展图标闪烁蓝色 READ 角标</label>
        </div>
      </div>

      <div class="card stack">
        <div class="card-title">🪟 桌面程序 UIA、剪贴板与一键上下文拼装定制</div>
        <div class="row between">
          <span>UIA 控件树遍历深度：<code>${escHtml(ls.uiaMaxDepth)}</code> 层</span>
          <input type="range" min="2" max="12" step="1" value="${escHtml(ls.uiaMaxDepth)}" style="width:220px;" onchange="window.__senseSet('uiaMaxDepth', Number(this.value))" />
        </div>
        <div class="row between">
          <span>单窗口最大提取字符数：<code>${escHtml(ls.desktopMaxChars)}</code> 字</span>
          <input type="range" min="1000" max="25000" step="500" value="${escHtml(ls.desktopMaxChars)}" style="width:220px;" onchange="window.__senseSet('desktopMaxChars', Number(this.value))" />
        </div>
        <div class="row between">
          <span>剪贴板最大读取字符数：<code>${escHtml(ls.clipboardMaxChars)}</code> 字</span>
          <input type="range" min="500" max="10000" step="250" value="${escHtml(ls.clipboardMaxChars)}" style="width:220px;" onchange="window.__senseSet('clipboardMaxChars', Number(this.value))" />
        </div>
        <div class="row between">
          <span>一键上下文附带网页正文上限：<code>${escHtml(ls.contextBrowserBodyMaxChars)}</code> 字</span>
          <input type="range" min="1000" max="16000" step="500" value="${escHtml(ls.contextBrowserBodyMaxChars)}" style="width:220px;" onchange="window.__senseSet('contextBrowserBodyMaxChars', Number(this.value))" />
        </div>
        <div class="muted" style="margin-top:4px;">调用「一键感知当前上下文 (live_sense_context)」时默认包含的板块：</div>
        <div class="row" style="gap:14px;">
          <label class="row" style="cursor:pointer;"><input type="checkbox" ${ls.contextIncludeBrowser ? "checked" : ""} onchange="window.__senseSet('contextIncludeBrowser', this.checked)" /> 当前浏览器标签列表</label>
          <label class="row" style="cursor:pointer;"><input type="checkbox" ${ls.contextIncludeBrowserBody ? "checked" : ""} onchange="window.__senseSet('contextIncludeBrowserBody', this.checked)" /> 当前激活网页正文摘要</label>
          <label class="row" style="cursor:pointer;"><input type="checkbox" ${ls.contextIncludeExplorer ? "checked" : ""} onchange="window.__senseSet('contextIncludeExplorer', this.checked)" /> 资源管理器路径与选中项</label>
          <label class="row" style="cursor:pointer;"><input type="checkbox" ${ls.contextIncludeForegroundText ? "checked" : ""} onchange="window.__senseSet('contextIncludeForegroundText', this.checked)" /> 前台活跃窗口 UIA 文本</label>
          <label class="row" style="cursor:pointer;"><input type="checkbox" ${ls.contextIncludeClipboard ? "checked" : ""} onchange="window.__senseSet('contextIncludeClipboard', this.checked)" /> 剪贴板当前文本</label>
        </div>
      </div>

      <div class="card stack">
        <div class="card-title">🛡️ 隐私防线、域名/进程过滤与本机桥接安全</div>
        <div class="row between">
          <div class="seg-group">
            <button type="button" class="seg-btn ${ls.domainFilterMode === "blacklist" ? "active" : ""}" onclick="window.__senseSet('domainFilterMode', 'blacklist')">域名黑名单模式（排除以下）</button>
            <button type="button" class="seg-btn ${ls.domainFilterMode === "whitelist" ? "active" : ""}" onclick="window.__senseSet('domainFilterMode', 'whitelist')">域名白名单模式（仅允许以下）</button>
          </div>
          <label class="row" style="cursor:pointer;"><input type="checkbox" ${ls.redactSecrets ? "checked" : ""} onchange="window.__senseSet('redactSecrets', this.checked)" /> 自动脱敏 Token / API Key</label>
        </div>

        <div>
          <div class="muted" style="margin-bottom:5px;">域名过滤规则（纯域名仅严格匹配主机名，支持通配符如 <code>*bank*</code>、<code>*.example.com</code>）</div>
          <div class="row" style="margin-bottom:6px;">
            <input type="text" id="sense-domain-input" placeholder="输入域名或通配符后点击添加..." style="flex:1;min-width:180px;padding:6px 9px;border-radius:8px;border:1px solid var(--border);background:var(--panel-2);color:var(--text);" />
            <button type="button" class="btn sm" onclick="window.__senseAddRule('domainRules', 'sense-domain-input')">+ 添加域名规则</button>
          </div>
          <div id="sense-domain-tags" class="row" style="gap:6px;"></div>
        </div>

        <div>
          <div class="muted" style="margin-bottom:5px;">桌面进程黑名单（命中时直接跳过 UIA 树读取）</div>
          <div class="row" style="margin-bottom:6px;">
            <input type="text" id="sense-proc-input" placeholder="输入进程名如 KeePass、1Password..." style="flex:1;min-width:180px;padding:6px 9px;border-radius:8px;border:1px solid var(--border);background:var(--panel-2);color:var(--text);" />
            <button type="button" class="btn sm" onclick="window.__senseAddRule('processBlacklist', 'sense-proc-input')">+ 添加进程黑名单</button>
          </div>
          <div id="sense-proc-tags" class="row" style="gap:6px;"></div>
        </div>

        <div class="row" style="gap:10px;padding-top:6px;border-top:1px solid var(--border);">
          <label class="row">本机桥接端口：
            <input type="number" id="sense-port-input" min="1024" max="65535" value="${escHtml(ls.bridgePort || 18876)}" style="width:92px;padding:5px 8px;border-radius:7px;border:1px solid var(--border);background:var(--panel-2);color:var(--text);" />
          </label>
          <button type="button" class="btn sm" onclick="window.__senseSavePort()">应用端口</button>
          <label class="row" style="cursor:pointer;"><input type="checkbox" ${ls.bridgeAuthRequired ? "checked" : ""} onchange="window.__senseSet('bridgeAuthRequired', this.checked)" /> 要求扩展携带 Token 鉴权</label>
          <button type="button" class="btn sm" onclick="window.__senseCopyToken()">🔑 复制 Token</button>
          <button type="button" class="btn sm" onclick="window.__senseRotateToken()">♻️ 轮换 Token</button>
        </div>
      </div>
    `;

    renderTagList("sense-domain-tags", ls.domainRules || [], "domainRules");
    renderTagList("sense-proc-tags", ls.processBlacklist || [], "processBlacklist");
    renderSenseStatusOnly();
  }

  window.__senseToggle = (key) => {
    const ls = getLs();
    if (!ls) return;
    saveLiveSensePatch({ [key]: !ls[key] });
  };

  window.__senseDomains = value => {
    clearTimeout(domainTimer);
    domainTimer = setTimeout(() => {
      domainTimer = null;
      saveLiveSensePatch({ actDomainAllowlist: value.split(/[\s,，;；]+/).filter(Boolean) }, "DOM 直操域名白名单已更新");
    }, 260);
  };

  window.__senseSet = (key, value) => {
    saveLiveSensePatch({ [key]: value });
  };

  window.__senseSavePort = () => {
    const el = document.getElementById("sense-port-input");
    const port = Math.max(1024, Math.min(65535, Number(el?.value) || 18876));
    saveLiveSensePatch({ bridgePort: port }, `桥接端口已热切换至 127.0.0.1:${port}`);
  };

  window.__senseAddRule = (field, inputId) => {
    const ls = getLs();
    const el = document.getElementById(inputId);
    const val = String(el?.value || "").trim();
    if (!ls || !val) return;
    const list = Array.isArray(ls[field]) ? [...ls[field]] : [];
    const exists = list.some((item) => String(item).toLowerCase() === val.toLowerCase());
    el.value = "";
    if (exists) {
      if (window.showToast) window.showToast(`规则已存在：${val}`);
      return;
    }
    list.push(val);
    saveLiveSensePatch({ [field]: list }, `已添加规则：${val}`);
  };

  window.__senseRemoveRule = (field, idx) => {
    const ls = getLs();
    if (!ls || !Array.isArray(ls[field])) return;
    const list = ls[field].filter((_, i) => i !== idx);
    saveLiveSensePatch({ [field]: list }, "已移除规则");
  };

  window.__senseRefresh = () => refreshSenseStatus(false);

  window.__senseOpenExtDir = async () => {
    try {
      await window.api("/api/sense/open-ext-dir", { method: "POST", body: JSON.stringify({}) });
      if (window.showToast) window.showToast("已在资源管理器中打开浏览器扩展目录");
    } catch (e) {
      if (window.showToast) window.showToast("打开目录失败：" + e.message);
    }
  };

  window.__senseCopyExtDir = async () => {
    const p = senseStatus?.extensionDir || window.state?.meta?.browserExtensionDir || "";
    if (!p) return;
    try {
      await navigator.clipboard.writeText(p);
      if (window.showToast) window.showToast("已复制扩展目录路径，可直接在浏览器加载扩展");
    } catch {
      if (window.showToast) window.showToast("复制失败，请手动复制路径");
    }
  };

  window.__senseCopyToken = async () => {
    const ls = getLs();
    if (!ls?.bridgeToken) return;
    try {
      await navigator.clipboard.writeText(ls.bridgeToken);
      if (window.showToast) window.showToast("桥接 Token 已复制，可粘贴到浏览器扩展弹窗");
    } catch {
      if (window.showToast) window.showToast("复制失败");
    }
  };

  window.__senseRotateToken = async () => {
    try {
      const res = await window.api("/api/sense/rotate-token", { method: "POST", body: JSON.stringify({}) });
      if (res?.config?.liveSense) syncLiveSenseOnly(res.config.liveSense);
      renderSenseTab();
      if (window.showToast) window.showToast("已生成新的桥接 Token");
    } catch (e) {
      if (window.showToast) window.showToast("轮换失败：" + e.message);
    }
  };

  window.__senseReset = async () => {
    try {
      const res = await window.api("/api/sense/reset", { method: "POST", body: JSON.stringify({}) });
      if (res?.config?.liveSense) syncLiveSenseOnly(res.config.liveSense);
      if (res?.senseStatus) senseStatus = res.senseStatus;
      renderSenseTab();
      if (window.showToast) window.showToast("原生直读配置已恢复默认");
    } catch (e) {
      if (window.showToast) window.showToast("重置失败：" + e.message);
    }
  };

  window.__senseTest = async (kind, extra = {}) => {
    const out = document.getElementById("sense-test-output");
    lastPreviewText = `正在实时直读 (${kind})...`;
    if (out) out.textContent = lastPreviewText;
    try {
      const res = await window.api("/api/sense/test", {
        method: "POST",
        body: JSON.stringify({ kind, ...extra })
      });
      lastPreviewText = JSON.stringify(res?.result ?? res, null, 2);
      if (out) out.textContent = lastPreviewText;
    } catch (e) {
      lastPreviewText = `试读出错：${e.message}`;
      if (out) out.textContent = lastPreviewText;
    }
  };

  window.renderLiveSenseTab = function () {
    renderSenseTab();
    refreshSenseStatus(true);
    if (!pollTimer) {
      pollTimer = setInterval(() => {
        const el = document.getElementById("tab-sense");
        if (el && !el.classList.contains("hidden")) refreshSenseStatus(true);
      }, 4500);
    }
  };
})();
