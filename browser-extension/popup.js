const statusPill = document.getElementById("statusPill");
const enabledChk = document.getElementById("enabledChk");
const portInput = document.getElementById("portInput");
const tokenInput = document.getElementById("tokenInput");
const syncInfo = document.getElementById("syncInfo");
const errText = document.getElementById("errText");
const saveBtn = document.getElementById("saveBtn");

function render(state) {
  if (!state) return;
  const cfg = state.config || {};
  enabledChk.checked = cfg.enabled !== false;
  portInput.value = cfg.bridgePort || 18876;
  tokenInput.value = cfg.bridgeToken || "";

  if (!enabledChk.checked) {
    statusPill.textContent = "已暂停";
    statusPill.className = "pill";
  } else if (state.connected) {
    statusPill.textContent = "已连接";
    statusPill.className = "pill ok";
  } else {
    statusPill.textContent = "未连接";
    statusPill.className = "pill err";
  }

  syncInfo.textContent = `已同步标签页：${state.lastTabCount ?? 0} 个`;
  errText.textContent = state.connected ? "" : (state.lastError || "请确认 Antigravity 苍蓝魔杖侧栏正在运行");
}

function loadState() {
  chrome.runtime.sendMessage({ type: "get_state" }, (res) => {
    render(res);
  });
}

saveBtn.addEventListener("click", () => {
  saveBtn.disabled = true;
  saveBtn.textContent = "重连中...";
  chrome.runtime.sendMessage(
    {
      type: "save_config",
      config: {
        enabled: enabledChk.checked,
        bridgePort: Number(portInput.value) || 18876,
        bridgeToken: tokenInput.value.trim()
      }
    },
    (res) => {
      saveBtn.disabled = false;
      saveBtn.textContent = "保存并立即重连";
      render(res);
    }
  );
});

loadState();
