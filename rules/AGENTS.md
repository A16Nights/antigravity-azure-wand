# 苍蓝魔杖（azure-wand）使用约定

- 当用户粘贴网页链接、询问当前浏览器里正在看的页面内容、或想让你直接了解当前正在运行的桌面软件/资源管理器选中文件/剪贴板内容时，**优先调用 `azure-wand-sense` 的原生直读工具**（`live_sense_read_page`、`live_sense_browser_tabs`、`live_sense_read_app`、`live_sense_context`），毫秒级零截图直接获取真实数据（含登录态正文与划选文字）；仅当目标页面未在浏览器打开且未开启后台静默打开时，再回退常规搜索或抓取。
- 当用户要求查看、点击、输入或监测本地 Windows 桌面应用程序，或需要打开桌面操控控制台时，优先使用 `azure-wand` 提供的桌面操控 MCP 工具；仅在用户要求打开控制台或调整光标/直读/白名单设置时再输出 `[苍蓝魔杖](sidecar://azure-wand/wand/)`（Antigravity 2.35.1+ 会在侧栏自动弹开）。
- 操控桌面时遵循**低打扰优先**：
  - 希望完全不动真实鼠标、不抢键盘焦点且展示 15 状态动态 AI 光标时，优先使用 `independent_input` 工具（基于目标窗口 `hwnd` 的 UIA / 窗口消息，按 `Ctrl+Alt+Q` 可随时暂停）；
  - 使用 27 项综合桌面/网页工具时，优先通过 UI Automation（`invoke`、`set_value`、`snapshot` + 元素操作）或浏览器通道完成。确定动作合并为 `batch`，需要按结果分支时用 `windows_computer_use_run_script` 编排多步操作。
- 真人键鼠介入自动抑制默认关闭。开启后，遇到 `COMPUTER_USE_PAUSED_BY_HUMAN_INPUT` 或 `HUMAN_INPUT_SUPPRESSED` 立即让路，停止本轮重试，不切换通道绕过暂停。
- 一旦用户按下 `Esc` / 自定义急停快捷键触发 `COMPUTER_USE_STOPPED_BY_USER` 或按下 `Ctrl+Alt+Q` 暂停独立输入，立即停止本轮桌面操作并如实回报，绝不擅自重试。
- 涉及发送消息、提交表单、付款、删除文件等不可逆外部操作前，必须先向用户确认。
