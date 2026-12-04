import { spawn } from "node:child_process";
import { isProcessBlocked, redactSensitiveText, LIVE_SENSE_DEFAULTS } from "./live-sense-config.mjs";

function runPowerShellJson(script, timeoutMs = 9000) {
  if (process.platform !== "win32") {
    return Promise.resolve({ ok: false, error: "仅支持 Windows 系统" });
  }
  const wrapped = `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8\n$ErrorActionPreference = 'Stop'\n${script}`;
  const encoded = Buffer.from(wrapped, "utf16le").toString("base64");
  return new Promise((resolve) => {
    const child = spawn(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded],
      { windowsHide: true }
    );
    let out = "";
    let err = "";
    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      resolve({ ok: false, error: `执行超时 (${timeoutMs}ms)` });
    }, timeoutMs);
    child.stdout.on("data", (d) => (out += d.toString("utf8")));
    child.stderr.on("data", (d) => (err += d.toString("utf8")));
    child.on("close", (code) => {
      clearTimeout(timer);
      const trimmed = out.trim();
      if (!trimmed) {
        resolve({ ok: false, error: err.trim() || `PowerShell 退出码 ${code}` });
        return;
      }
      try {
        resolve({ ok: true, data: JSON.parse(trimmed) });
      } catch {
        resolve({ ok: false, error: err.trim() || `JSON 解析失败: ${trimmed.slice(0, 200)}` });
      }
    });
    child.on("error", (e) => {
      clearTimeout(timer);
      resolve({ ok: false, error: e.message });
    });
  });
}

function toPsSingleQuoted(str) {
  return `'${String(str || "").replace(/'/g, "''")}'`;
}

export async function readDesktopWindowText({ hwnd, title, processName, foregroundOnly = false } = {}, liveSenseCfg = LIVE_SENSE_DEFAULTS) {
  if (!liveSenseCfg.enabled || !liveSenseCfg.desktopUiaEnabled) {
    return { ok: false, disabled: true, error: "桌面窗口 UIA 直读已在苍蓝魔杖设置中关闭" };
  }
  const maxDepth = Number(liveSenseCfg.uiaMaxDepth) || 6;
  const maxChars = Number(liveSenseCfg.desktopMaxChars) || 8000;
  const targetHwnd = Number.isFinite(Number(hwnd)) && Number(hwnd) > 0 ? Math.trunc(Number(hwnd)) : 0;
  const safeTitle = String(title || "").slice(0, 120);
  const safeProc = String(processName || "").replace(/\.exe$/i, "").slice(0, 80);
  const blRules = (Array.isArray(liveSenseCfg.processBlacklist) ? liveSenseCfg.processBlacklist : [])
    .map((r) => String(r || "").trim().toLowerCase().replace(/\.exe$/i, ""))
    .filter(Boolean);
  const psBlArray = blRules.length ? `@(${blRules.map(toPsSingleQuoted).join(",")})` : "@()";

  const ps = `
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type @"
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class LiveSenseWin32 {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int count);
}
"@

$targetHandle = [IntPtr]::Zero
$targetProc = ''
$targetPid = 0
$targetTitle = ''
$needleProc = ${toPsSingleQuoted(safeProc)}
$needleTitle = ${toPsSingleQuoted(safeTitle)}
$blacklist = ${psBlArray}

function Test-ProcBlocked([string]$procName) {
  if ([string]::IsNullOrWhiteSpace($procName)) { return $false }
  $p = $procName.Trim().ToLowerInvariant() -replace '\\.exe$', ''
  foreach ($rule in $blacklist) {
    if ([string]::IsNullOrWhiteSpace($rule)) { continue }
    if ($rule.Contains('*')) {
      $rx = '^' + ([regex]::Escape($rule) -replace '\\\\\\*', '.*') + '$'
      if ($p -match $rx) { return $true }
    } elseif ($p -eq $rule -or $p.IndexOf($rule, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) {
      return $true
    }
  }
  return $false
}

if (${targetHwnd} -gt 0) {
  $targetHandle = [IntPtr]::new([int64]${targetHwnd})
} elseif (${(!foregroundOnly && (safeTitle || safeProc)) ? "$true" : "$false"}) {
  $procs = Get-Process | Where-Object { $_.MainWindowHandle -ne 0 -and $_.MainWindowTitle }
  if ($needleProc -ne '') {
    $procs = $procs | Where-Object { ([string]$_.ProcessName).IndexOf($needleProc, [System.StringComparison]::OrdinalIgnoreCase) -ge 0 }
  }
  if ($needleTitle -ne '') {
    $procs = $procs | Where-Object { ([string]$_.MainWindowTitle).IndexOf($needleTitle, [System.StringComparison]::OrdinalIgnoreCase) -ge 0 }
  }
  $hit = $procs | Select-Object -First 1
  if ($hit) {
    $targetHandle = $hit.MainWindowHandle
    $targetProc = $hit.ProcessName
    $targetPid = $hit.Id
    $targetTitle = $hit.MainWindowTitle
  }
} else {
  $targetHandle = [LiveSenseWin32]::GetForegroundWindow()
  if ($targetHandle -eq [IntPtr]::Zero) {
    $fallback = Get-Process | Where-Object { $_.MainWindowHandle -ne 0 -and $_.MainWindowTitle } | Select-Object -First 1
    if ($fallback) {
      $targetHandle = $fallback.MainWindowHandle
      $targetProc = $fallback.ProcessName
      $targetPid = $fallback.Id
      $targetTitle = $fallback.MainWindowTitle
    }
  }
}

if ($targetHandle -eq [IntPtr]::Zero) {
  @{ found = $false; error = '未找到匹配的桌面窗口' } | ConvertTo-Json -Compress
  exit 0
}

if (-not $targetPid) {
  [uint32]$p = 0
  [void][LiveSenseWin32]::GetWindowThreadProcessId($targetHandle, [ref]$p)
  $targetPid = [int]$p
  try { $targetProc = (Get-Process -Id $targetPid -ErrorAction Stop).ProcessName } catch { $targetProc = '' }
}
if (-not $targetTitle) {
  $sb = New-Object System.Text.StringBuilder 512
  [void][LiveSenseWin32]::GetWindowText($targetHandle, $sb, 512)
  $targetTitle = $sb.ToString()
}

# Pre-UIA process blacklist short-circuit (never walk UIA tree of blocked apps)
if (Test-ProcBlocked $targetProc) {
  @{ found = $true; blocked = $true; hwnd = [int64]$targetHandle; pid = $targetPid; process = $targetProc; title = $targetTitle } | ConvertTo-Json -Compress
  exit 0
}

$root = $null
try { $root = [System.Windows.Automation.AutomationElement]::FromHandle($targetHandle) } catch { $root = $null }
if (-not $root) {
  @{ found = $true; hwnd = [int64]$targetHandle; pid = $targetPid; process = $targetProc; title = $targetTitle; text = ''; note = '该窗口未暴露 UIA 根元素' } | ConvertTo-Json -Compress
  exit 0
}

$walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
$lines = New-Object System.Collections.Generic.List[string]
$seen = New-Object System.Collections.Generic.HashSet[string]
$charCount = 0
$maxChars = ${maxChars}
$maxDepth = ${maxDepth}
$nodeBudget = 450
$visited = 0

function Add-Line([string]$s) {
  if ([string]::IsNullOrWhiteSpace($s)) { return }
  $clean = ($s -replace "\`r\`n", "\`n" -replace "\`r", "\`n").Trim()
  if ($clean.Length -lt 1) { return }
  if ($script:seen.Contains($clean)) { return }
  [void]$script:seen.Add($clean)
  $remain = $script:maxChars - $script:charCount
  if ($remain -le 0) { return }
  if ($clean.Length -gt $remain) { $clean = $clean.Substring(0, $remain) }
  $script:lines.Add($clean)
  $script:charCount += $clean.Length + 1
}

function Walk-Node($el, [int]$depth) {
  if (-not $el -or $depth -gt $script:maxDepth -or $script:charCount -ge $script:maxChars -or $script:visited -ge $script:nodeBudget) { return }
  $script:visited++
  try {
    $tp = $null
    if ($el.TryGetCurrentPattern([System.Windows.Automation.TextPattern]::Pattern, [ref]$tp)) {
      $txt = $tp.DocumentRange.GetText([Math]::Min(4000, $script:maxChars - $script:charCount))
      Add-Line $txt
    }
    $vp = $null
    if ($el.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$vp)) {
      $val = $vp.Current.Value
      Add-Line $val
    }
    $name = $el.Current.Name
    if ($name -and $name -ne $script:targetTitle) {
      Add-Line $name
    }
  } catch {}
  if ($depth -ge $script:maxDepth -or $script:charCount -ge $script:maxChars) { return }
  try {
    $child = $script:walker.GetFirstChild($el)
    while ($child -and $script:charCount -lt $script:maxChars -and $script:visited -lt $script:nodeBudget) {
      Walk-Node $child ($depth + 1)
      $child = $script:walker.GetNextSibling($child)
    }
  } catch {}
}

Walk-Node $root 0

@{
  found = $true
  hwnd = [int64]$targetHandle
  pid = $targetPid
  process = $targetProc
  title = $targetTitle
  visitedNodes = $visited
  truncated = ($charCount -ge $maxChars)
  text = ($lines -join "\`n")
} | ConvertTo-Json -Compress
`;

  const res = await runPowerShellJson(ps, 10000);
  if (!res.ok) return res;
  const data = res.data || {};
  if (!data.found) return { ok: false, error: data.error || "未找到目标窗口" };
  const safeOutTitle = redactSensitiveText(String(data.title || ""), liveSenseCfg.redactSecrets);
  if (data.blocked || isProcessBlocked(data.process, liveSenseCfg)) {
    return {
      ok: false,
      blocked: true,
      process: data.process,
      title: "[BLOCKED_PROCESS]",
      error: `进程 ${data.process} 位于隐私黑名单中，已跳过 UIA 直读`
    };
  }
  return {
    ok: true,
    hwnd: data.hwnd,
    pid: data.pid,
    process: data.process,
    title: safeOutTitle,
    visitedNodes: data.visitedNodes || 0,
    truncated: Boolean(data.truncated),
    text: redactSensitiveText(String(data.text || ""), liveSenseCfg.redactSecrets)
  };
}

export async function readExplorerContext(liveSenseCfg = LIVE_SENSE_DEFAULTS) {
  if (!liveSenseCfg.enabled || !liveSenseCfg.explorerEnabled) {
    return { ok: false, disabled: true, error: "文件资源管理器直读已在苍蓝魔杖设置中关闭" };
  }
  const ps = `
$shell = New-Object -ComObject Shell.Application
$wins = @()
foreach ($w in $shell.Windows()) {
  try {
    $fullName = [string]$w.FullName
    if ($fullName -notmatch 'explorer\\.exe$') { continue }
    $folderPath = ''
    try { $folderPath = [string]$w.Document.Folder.Self.Path } catch {}
    $selected = @()
    try {
      foreach ($item in $w.Document.SelectedItems()) {
        if ($item.Path) { $selected += [string]$item.Path }
      }
    } catch {}
    $wins += [PSCustomObject]@{
      hwnd = [int64]$w.HWND
      title = [string]$w.LocationName
      path = $folderPath
      selectedCount = [int]$selected.Count
      selectedPaths = @($selected)
    }
  } catch {}
}
@{ count = [int]$wins.Count; windows = @($wins) } | ConvertTo-Json -Depth 4 -Compress
`;
  const res = await runPowerShellJson(ps, 7000);
  if (!res.ok) return res;
  const d = res.data || {};
  const windows = Array.isArray(d.windows) ? d.windows : d.windows ? [d.windows] : [];
  return { ok: true, count: windows.length, windows };
}

export async function readClipboardText(liveSenseCfg = LIVE_SENSE_DEFAULTS) {
  if (!liveSenseCfg.enabled || !liveSenseCfg.clipboardEnabled) {
    return { ok: false, disabled: true, error: "剪贴板直读已在苍蓝魔杖设置中关闭" };
  }
  const maxChars = Number(liveSenseCfg.clipboardMaxChars) || 3000;
  const ps = `
$txt = ''
try { $txt = Get-Clipboard -Format Text -Raw -ErrorAction Stop } catch { $txt = '' }
if ($null -eq $txt) { $txt = '' }
$len = $txt.Length
$trunc = $false
if ($len -gt ${maxChars}) {
  $txt = $txt.Substring(0, ${maxChars})
  $trunc = $true
}
@{ length = $len; truncated = $trunc; text = $txt } | ConvertTo-Json -Compress
`;
  const res = await runPowerShellJson(ps, 5000);
  if (!res.ok) return res;
  const d = res.data || {};
  return {
    ok: true,
    length: Number(d.length) || 0,
    truncated: Boolean(d.truncated),
    text: redactSensitiveText(String(d.text || ""), liveSenseCfg.redactSecrets)
  };
}

export async function listActiveApps(liveSenseCfg = LIVE_SENSE_DEFAULTS) {
  if (!liveSenseCfg.enabled || !liveSenseCfg.desktopUiaEnabled) {
    return { ok: false, disabled: true, error: "桌面窗口 UIA 直读已在苍蓝魔杖设置中关闭" };
  }
  const ps = `
$list = Get-Process | Where-Object { $_.MainWindowHandle -ne 0 -and $_.MainWindowTitle } |
  Select-Object -First 40 @{N='pid';E={$_.Id}}, @{N='process';E={$_.ProcessName}}, @{N='title';E={$_.MainWindowTitle}}, @{N='hwnd';E={[int64]$_.MainWindowHandle}}
if (-not $list) { '[]' } else { @($list) | ConvertTo-Json -Compress }
`;
  const res = await runPowerShellJson(ps, 6000);
  if (!res.ok) return res;
  const raw = Array.isArray(res.data) ? res.data : res.data ? [res.data] : [];
  const apps = raw.map((w) => {
    const blocked = isProcessBlocked(w.process, liveSenseCfg);
    return {
      ...w,
      blocked,
      title: blocked ? "[BLOCKED_PROCESS]" : redactSensitiveText(String(w.title || ""), liveSenseCfg.redactSecrets)
    };
  });
  return { ok: true, count: apps.length, apps };
}
