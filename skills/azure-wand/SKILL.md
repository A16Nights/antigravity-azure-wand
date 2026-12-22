---
name: azure-wand
description: 苍蓝魔杖（Azure Wand）— Windows 桌面与网页低打扰可视化操控插件：内置原生实时感知直读引擎（零截图直读 Edge/Chrome 登录态网页 DOM、桌面软件 UIA 文本、资源管理器路径与选中文件、剪贴板，全开关高度客制化）、27 项 Windows UIA / OCR / 后台网页 CDP 工具 + 独立输入 15 状态动态 AI 光标（strict 不动真实鼠标、不抢焦点），支持 4 套苍蓝玻璃思考浮窗、自定义鼠标标签、Esc / Ctrl+Alt+Q 急停与高度可定制的苍蓝侧栏控制台。当用户需要直读当前浏览器页面或桌面程序数据、操控 Windows 桌面软件、识别屏幕文字、调教独立 AI 光标或打开苍蓝魔杖控制面板时使用。
---

# 苍蓝魔杖（Azure Wand）

## 核心通道选择指南

1. **原生实时感知直读（`azure-wand-sense` · 零截图首选）**：
   - 当用户粘贴网页链接、询问当前正在浏览的网页内容、或想让你了解正在运行的桌面软件/资源管理器选中文件/剪贴板时，优先调用 `live_sense_read_page`、`live_sense_browser_tabs`、`live_sense_read_app`、`live_sense_context`，毫秒级零截图直读真实数据（含浏览器登录态正文与划选文字）。
2. **完全不抢鼠标与焦点 + 独立 15 状态 AI 光标（`independent_input`）**：
   - 先调 `independent_input({ action: "status" })` 确认未暂停（`Ctrl+Alt+Q` 全局急停），再 `windows` 获取目标 `hwnd`，随后用 `click` / `type` / `key` / `scroll` / `drag` 向该 `hwnd` 投递 UIA / 窗口消息。
   - 严格禁止动用真实鼠标与抢焦点；AI 光标在屏幕置顶穿透显示并按操作在 15 个状态间自动切换。
3. **27 项综合桌面与网页操控工具（`windows_computer_use_*`）**：
   - 网页任务优先走内置后台 CDP 通道；桌面任务优先走 `snapshot` / `find` / `invoke` / `set_value`；需要坐标点击自绘界面时由低打扰模式短暂借用并展示苍蓝边缘光晕、自定义鼠标标签与苍蓝玻璃思考浮窗，按 `Esc` 立即停止。
   - 需要根据中间结果分支时，用 `windows_computer_use_run_script` 一次编排多步操作：用 `await wand.*` 调用工具，`inspect()` 输出结果，`wand.state` 在同一会话内保留状态。
   - 真人键鼠介入自动抑制默认关闭。开启后，桌面操控或独立输入返回 `COMPUTER_USE_PAUSED_BY_HUMAN_INPUT` / `HUMAN_INPUT_SUPPRESSED` 时立即让路，停止本轮重试；冷却结束后自动恢复，不重放中断的动作。
4. **打开控制面板**：
   - 仅在用户需要打开面板调参时输出 `[苍蓝魔杖](sidecar://azure-wand/wand/)`（Antigravity 2.35.1+ 会自动在侧栏弹开）或调用 `open_azure_wand_ui`，可在侧栏配置独立 AI 光标（总开关、陪伴/整洁模式、大小、光标主题包、15 状态实时点击预览）、浮窗 4 套玻璃主题、自定义鼠标标签、27 项工具开关与白名单。

## 三层提速（1.8.0）

1. **动作与回执**：用 `click_text` 按文字点击、`scroll_until` 滚动查找、`point_click` 定位点击，在一次调用内完成微闭环。Action-with-Diff 的 `changeReceipt` 返回画面是否变化及差异估计；截图失败仅记录 `error`，不要因此重复动作。
2. **浏览器 DOM 直操**：`browserActEnabled` 默认关闭。开启后，用 `live_sense_act` 在允许的页面点击、填表、滚动或等待元素出现。
3. **Pointer Lane 视觉定位**：默认 `off`。`local_dexter` 配置本地服务地址；`external_api` 配置视觉 API 地址、模型、密钥和坐标尺度。`auto` 优先本地，失败或未命中时将截图和指令发给外部 API，启用前确认可外发。
