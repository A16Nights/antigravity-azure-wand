# azure-wand-independent sidecar
# Windows PowerShell 5.1, STA. 一条 JSON 一行请求/响应。
# 设计目标：默认不碰主人的真实光标和键盘焦点（UIA / 窗口消息），
# 物理输入只作为显式回退，并且主人一碰鼠标键盘就立刻暂停、还原光标。

$ErrorActionPreference = 'Stop'
try {
  [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
  [Console]::InputEncoding = New-Object System.Text.UTF8Encoding($false)
  $OutputEncoding = [Console]::OutputEncoding
} catch { }

# AI 光标模式：companion = 一直陪着；clean = 用一下就收。
# 插件 config / 环境变量都可以改，运行中还能用 setCursorMode 切换。
$script:cursorMode = if ($env:AZURE_WAND_CURSOR_MODE -eq 'clean' -or $env:AZURE_WAND_CURSOR_MODE -eq 'avoidance') { $env:AZURE_WAND_CURSOR_MODE } else { 'companion' }
$script:cursorHoldMs = 2600
if ($env:AZURE_WAND_CURSOR_HOLD_MS) {
  try { $script:cursorHoldMs = [int]$env:AZURE_WAND_CURSOR_HOLD_MS } catch { }
}
# AI 光标大小（像素，24–192）。素材是 64×64，按最近邻放大/缩小。
$script:cursorSize = 64
if ($env:AZURE_WAND_CURSOR_SIZE) {
  try { $script:cursorSize = [int]$env:AZURE_WAND_CURSOR_SIZE } catch { }
}
if ($script:cursorSize -lt 24) { $script:cursorSize = 24 }
if ($script:cursorSize -gt 192) { $script:cursorSize = 192 }
# AI 光标样式：主人给的 15 只光标里选一只。
$script:styleNames = @('pointer','work','unavailiable','link','text','cross','busy','move','vert','horz','help','handwriting','dgn1','dgn2','alternate')
$script:cursorStyle = 'pointer'
if ($env:AZURE_WAND_CURSOR_STYLE) {
  $wanted = ([string]$env:AZURE_WAND_CURSOR_STYLE).ToLower()
  if ($script:styleNames -contains $wanted) { $script:cursorStyle = $wanted }
}

# 先声明 DPI 感知，再加载 WinForms / UIA。否则高 DPI 屏上截图坐标和
# UIA FromPoint 会差一个缩放比，点不中目标。
$dpiCode = @'
using System;
using System.Runtime.InteropServices;
public static class WandDpiBootstrap {
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr value);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  public static void Apply() {
    try { if (SetProcessDpiAwarenessContext(new IntPtr(-4))) return; } catch { }
    try { SetProcessDPIAware(); } catch { }
  }
}
'@
try { Add-Type -TypeDefinition $dpiCode; [WandDpiBootstrap]::Apply() } catch { }

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$script:uia = $true
try {
  Add-Type -AssemblyName WindowsBase
  Add-Type -AssemblyName UIAutomationClient
  Add-Type -AssemblyName UIAutomationTypes
} catch {
  $script:uia = $false
}

$refs = @(
  [System.Windows.Forms.Form].Assembly.Location,
  [System.Drawing.Bitmap].Assembly.Location,
  [System.Drawing.Point].Assembly.Location
)

$cs = @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Forms;

public static class WandInput
{
    public const int WH_KEYBOARD_LL = 13;
    public const int WH_MOUSE_LL = 14;

    public const int WM_KEYDOWN = 0x0100;
    public const int WM_KEYUP = 0x0101;
    public const int WM_CHAR = 0x0102;
    public const uint WM_SETTEXT = 0x000C;
    public const int WM_SYSKEYDOWN = 0x0104;
    public const int WM_SYSKEYUP = 0x0105;
    public const int WM_MOUSEMOVE = 0x0200;
    public const int WM_LBUTTONDOWN = 0x0201;
    public const int WM_LBUTTONUP = 0x0202;
    public const int WM_LBUTTONDBLCLK = 0x0203;
    public const int WM_RBUTTONDOWN = 0x0204;
    public const int WM_RBUTTONUP = 0x0205;
    public const int WM_RBUTTONDBLCLK = 0x0206;
    public const int WM_MOUSEWHEEL = 0x020A;
    public const int WM_HOTKEY = 0x0312;
    public const int WM_QUIT = 0x0012;

    public const int MK_LBUTTON = 0x0001;
    public const int MK_RBUTTON = 0x0002;

    public const int GW_OWNER = 4;
    public const int GA_ROOT = 2;
    public const int GWL_STYLE = -16;

    public const int SM_XVIRTUALSCREEN = 76;
    public const int SM_YVIRTUALSCREEN = 77;
    public const int SM_CXVIRTUALSCREEN = 78;
    public const int SM_CYVIRTUALSCREEN = 79;

    public const int SW_RESTORE = 9;
    public const int SWP_NOACTIVATE = 0x0010;
    public const int SWP_SHOWWINDOW = 0x0040;
    public static readonly IntPtr HWND_TOPMOST = new IntPtr(-1);

    public const uint INPUT_MOUSE = 0;
    public const uint INPUT_KEYBOARD = 1;

    public const uint KEYEVENTF_EXTENDEDKEY = 0x0001;
    public const uint KEYEVENTF_KEYUP = 0x0002;
    public const uint KEYEVENTF_UNICODE = 0x0004;

    public const uint MOUSEEVENTF_MOVE = 0x0001;
    public const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
    public const uint MOUSEEVENTF_LEFTUP = 0x0004;
    public const uint MOUSEEVENTF_RIGHTDOWN = 0x0008;
    public const uint MOUSEEVENTF_RIGHTUP = 0x0010;
    public const uint MOUSEEVENTF_WHEEL = 0x0800;
    public const uint MOUSEEVENTF_ABSOLUTE = 0x8000;
    public const uint MOUSEEVENTF_VIRTUALDESK = 0x4000;

    public const uint LLMHF_INJECTED = 0x00000001;
    public const uint LLKHF_INJECTED = 0x00000010;

    public const int MOD_ALT = 0x0001;
    public const int MOD_CONTROL = 0x0002;
    public const int MOD_NOREPEAT = 0x4000;
    public const int VK_MENU = 0x12;
    public const int VK_Q = 0x51;
    public const int HOTKEY_ID = 0x4453;

    [StructLayout(LayoutKind.Sequential)]
    public struct POINT { public int X; public int Y; }

    [StructLayout(LayoutKind.Sequential)]
    public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }

    [StructLayout(LayoutKind.Sequential)]
    public struct LASTINPUTINFO { public uint cbSize; public uint dwTime; }

    [StructLayout(LayoutKind.Sequential)]
    public struct MSG { public IntPtr hwnd; public uint message; public IntPtr wParam; public IntPtr lParam; public uint time; public POINT pt; }

    [StructLayout(LayoutKind.Sequential)]
    public struct MSLLHOOKSTRUCT { public POINT pt; public uint mouseData; public uint flags; public uint time; public IntPtr dwExtraInfo; }

    [StructLayout(LayoutKind.Sequential)]
    public struct KBDLLHOOKSTRUCT { public uint vkCode; public uint scanCode; public uint flags; public uint time; public IntPtr dwExtraInfo; }

    [StructLayout(LayoutKind.Sequential)]
    public struct GUITHREADINFO
    {
        public uint cbSize;
        public uint flags;
        public IntPtr hwndActive;
        public IntPtr hwndFocus;
        public IntPtr hwndCapture;
        public IntPtr hwndMenuOwner;
        public IntPtr hwndMoveSize;
        public IntPtr hwndCaret;
        public RECT rcCaret;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }

    [StructLayout(LayoutKind.Sequential)]
    public struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }

    [StructLayout(LayoutKind.Sequential)]
    public struct HARDWAREINPUT { public uint uMsg; public ushort wParamL; public ushort wParamH; }

    [StructLayout(LayoutKind.Explicit)]
    public struct INPUTUNION
    {
        [FieldOffset(0)] public MOUSEINPUT mi;
        [FieldOffset(0)] public KEYBDINPUT ki;
        [FieldOffset(0)] public HARDWAREINPUT hi;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct INPUT { public uint type; public INPUTUNION u; }

    public delegate IntPtr LowLevelProc(int nCode, IntPtr wParam, IntPtr lParam);
    public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

    [DllImport("user32.dll", SetLastError = true)]
    public static extern IntPtr SetWindowsHookEx(int idHook, LowLevelProc lpfn, IntPtr hMod, uint dwThreadId);
    [DllImport("user32.dll", SetLastError = true)]
    public static extern bool UnhookWindowsHookEx(IntPtr hhk);
    [DllImport("user32.dll")]
    public static extern IntPtr CallNextHookEx(IntPtr hhk, int nCode, IntPtr wParam, IntPtr lParam);
    [DllImport("kernel32.dll")]
    public static extern IntPtr GetModuleHandle(string lpModuleName);
    [DllImport("kernel32.dll")]
    public static extern uint GetCurrentThreadId();
    [DllImport("user32.dll")]
    public static extern int GetMessage(out MSG lpMsg, IntPtr hWnd, uint wMsgFilterMin, uint wMsgFilterMax);
    [DllImport("user32.dll")]
    public static extern bool TranslateMessage(ref MSG lpMsg);
    [DllImport("user32.dll")]
    public static extern IntPtr DispatchMessage(ref MSG lpMsg);
    [DllImport("user32.dll", SetLastError = true)]
    public static extern bool PostThreadMessage(uint idThread, uint Msg, IntPtr wParam, IntPtr lParam);
    [DllImport("user32.dll", SetLastError = true)]
    public static extern bool RegisterHotKey(IntPtr hWnd, int id, uint fsModifiers, uint vk);
    [DllImport("user32.dll", SetLastError = true)]
    public static extern bool UnregisterHotKey(IntPtr hWnd, int id);

    [DllImport("user32.dll")]
    public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")]
    public static extern bool SetForegroundWindow(IntPtr hWnd);
    [DllImport("user32.dll")]
    public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
    [DllImport("user32.dll")]
    public static extern bool IsIconic(IntPtr hWnd);
    [DllImport("user32.dll")]
    public static extern bool IsWindowVisible(IntPtr hWnd);
    [DllImport("user32.dll")]
    public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
    [DllImport("user32.dll")]
    public static extern int GetWindowTextLengthW(IntPtr hWnd);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    public static extern int GetWindowTextW(IntPtr hWnd, StringBuilder lpString, int nMaxCount);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    public static extern int GetClassNameW(IntPtr hWnd, StringBuilder lpClassName, int nMaxCount);
    [DllImport("user32.dll")]
    public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out int lpdwProcessId);
    [DllImport("user32.dll")]
    public static extern IntPtr GetWindow(IntPtr hWnd, uint uCmd);
    [DllImport("user32.dll")]
    public static extern IntPtr GetAncestor(IntPtr hwnd, uint gaFlags);
    [DllImport("user32.dll")]
    public static extern bool IsWindow(IntPtr hWnd);
    [DllImport("user32.dll")]
    public static extern IntPtr ChildWindowFromPointEx(IntPtr hWnd, POINT pt, uint flags);
    [DllImport("user32.dll")]
    public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);
    [DllImport("dwmapi.dll")]
    public static extern int DwmGetWindowAttribute(IntPtr hwnd, int dwAttribute, out RECT pvAttribute, int cbAttribute);
    [DllImport("user32.dll")]
    public static extern IntPtr WindowFromPoint(POINT point);
    [DllImport("user32.dll")]
    public static extern bool ScreenToClient(IntPtr hWnd, ref POINT lpPoint);
    [DllImport("user32.dll")]
    public static extern bool GetCursorPos(out POINT lpPoint);
    [DllImport("user32.dll")]
    public static extern bool SetCursorPos(int X, int Y);
    [DllImport("user32.dll")]
    public static extern bool GetLastInputInfo(ref LASTINPUTINFO plii);
    [DllImport("kernel32.dll")]
    public static extern ulong GetTickCount64();
    [DllImport("user32.dll")]
    public static extern bool GetGUIThreadInfo(uint idThread, ref GUITHREADINFO lpgui);
    [DllImport("user32.dll")]
    public static extern int GetSystemMetrics(int nIndex);
    [DllImport("user32.dll", SetLastError = true)]
    public static extern uint MapVirtualKey(uint uCode, uint uMapType);

    [DllImport("user32.dll", SetLastError = true)]
    public static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);
    [DllImport("user32.dll", SetLastError = true)]
    public static extern bool PostMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    public static extern IntPtr SendMessageW(IntPtr hWnd, uint Msg, IntPtr wParam, string lParam);

    [DllImport("user32.dll")]
    public static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")]
    public static extern bool SetProcessDpiAwarenessContext(IntPtr dpiContext);

    [DllImport("user32.dll", SetLastError = true)]
    public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);
    [DllImport("user32.dll")]
    public static extern IntPtr GetWindowLongPtrW(IntPtr hWnd, int nIndex);
    [DllImport("user32.dll")]
    public static extern IntPtr SetWindowLongPtrW(IntPtr hWnd, int nIndex, IntPtr dwNewLong);
    [DllImport("user32.dll")]
    public static extern IntPtr GetParent(IntPtr hWnd);

    static readonly DateTime StartTime = DateTime.UtcNow;
    static long lastUserInputTicks = 0;
    static long lastInjectedTick = 0;

    public static volatile bool Paused = false;
    public static volatile bool PhysicalActive = false;
    public static string PauseReason = "";
    public static int UserActiveMs = 800;
    static bool AllowPhysicalMouse = false;

    static readonly object heldLock = new object();
    static readonly List<ushort> heldKeys = new List<ushort>();
    static bool leftDown = false;
    static bool rightDown = false;

    static POINT savedCursor;
    static bool hasSavedCursor = false;

    public static volatile bool HumanAutoYield = false;
    public static volatile int HumanCooldownMs = 3000, HumanMoveThresholdPx = 12;
    public static long LastHumanInputUtcMs;
    static POINT humanOrigin;
    static bool haveHumanOrigin;
    static ManualResetEvent hooksReady = new ManualResetEvent(false);
    static long UtcMs() { return DateTime.UtcNow.Ticks / TimeSpan.TicksPerMillisecond - 62135596800000L; }
    public static bool HumanSuppressed() {
        return HumanAutoYield && UtcMs() - Interlocked.Read(ref LastHumanInputUtcMs) < HumanCooldownMs;
    }
    public static void ConfigureHuman(bool enabled, int cooldown, int threshold) {
        HumanCooldownMs = Math.Max(500, Math.Min(30000, cooldown));
        HumanMoveThresholdPx = Math.Max(4, Math.Min(80, threshold));
        if (HumanAutoYield == enabled) return;
        HumanAutoYield = enabled;
        if (!enabled) {
            StopHooks();
            Interlocked.Exchange(ref LastHumanInputUtcMs, 0);
            return;
        }
        haveHumanOrigin = GetCursorPos(out humanOrigin);
        StartHooks();
    }

    static IntPtr mouseHook = IntPtr.Zero;
    static IntPtr keyHook = IntPtr.Zero;
    static Thread hookThread = null;
    static uint hookThreadId = 0;
    static Thread hotkeyThread = null;
    static uint hotkeyThreadId = 0;
    static LowLevelProc mouseProc = MouseHookProc;
    static LowLevelProc keyProc = KeyHookProc;
    public static bool HotkeyRegistered = false;

    static WandInput()
    {
        try { SetProcessDpiAwarenessContext(new IntPtr(-4)); }
        catch { try { SetProcessDPIAware(); } catch { } }
        int size = Marshal.SizeOf(typeof(INPUT));
        if (IntPtr.Size == 8 && size != 40) throw new Exception("INPUT size " + size + " is not 40");
    }

    public static long LastUserInputAgeMs()
    {
        try
        {
            LASTINPUTINFO info = new LASTINPUTINFO();
            info.cbSize = (uint)Marshal.SizeOf(typeof(LASTINPUTINFO));
            if (GetLastInputInfo(ref info))
            {
                uint now = (uint)(GetTickCount64() & 0xFFFFFFFF);
                return (long)((now - info.dwTime) & 0xFFFFFFFF);
            }
        }
        catch { }
        long last = Interlocked.Read(ref lastUserInputTicks);
        if (last == 0) return -1;
        return (long)((DateTime.UtcNow.Ticks - last) / TimeSpan.TicksPerMillisecond);
    }

    public static int[] CursorPos()
    {
        POINT p;
        GetCursorPos(out p);
        return new int[] { p.X, p.Y };
    }

    public static void SetUserActiveMs(int ms)
    {
        if (ms < 0) ms = 0;
        UserActiveMs = ms;
    }

    static void TouchUserInput()
    {
        Interlocked.Exchange(ref lastUserInputTicks, DateTime.UtcNow.Ticks);
    }

    public static void SimulateUserInput()
    {
        TouchUserInput();
    }

    static IntPtr MouseHookProc(int nCode, IntPtr wParam, IntPtr lParam)
    {
        if (nCode >= 0)
        {
            MSLLHOOKSTRUCT data = (MSLLHOOKSTRUCT)Marshal.PtrToStructure(lParam, typeof(MSLLHOOKSTRUCT));
            int kind = wParam.ToInt32();
            bool injected = (data.flags & (LLMHF_INJECTED | 0x02)) != 0;
            if (!injected) TouchUserInput();
            if (HumanAutoYield) {
                bool moved = kind == 0x200 && haveHumanOrigin &&
                    Math.Abs(data.pt.X-humanOrigin.X)+Math.Abs(data.pt.Y-humanOrigin.Y) >= HumanMoveThresholdPx;
                if (kind == 0x200 && (injected || !haveHumanOrigin || moved)) {
                    humanOrigin = data.pt;
                    haveHumanOrigin = true;
                }
                if (!injected && (moved || kind == 0x201 || kind == 0x204 || kind == 0x207 || kind == 0x20A || kind == 0x20E))
                    Interlocked.Exchange(ref LastHumanInputUtcMs, UtcMs());
            }
        }
        return CallNextHookEx(mouseHook, nCode, wParam, lParam);
    }

    static IntPtr KeyHookProc(int nCode, IntPtr wParam, IntPtr lParam)
    {
        if (nCode >= 0)
        {
            KBDLLHOOKSTRUCT data = (KBDLLHOOKSTRUCT)Marshal.PtrToStructure(lParam, typeof(KBDLLHOOKSTRUCT));
            if ((data.flags & LLKHF_INJECTED) == 0)
            {
                TouchUserInput();
                if (HumanAutoYield && (wParam.ToInt32() == 0x100 || wParam.ToInt32() == 0x104))
                    Interlocked.Exchange(ref LastHumanInputUtcMs, UtcMs());
            }
        }
        return CallNextHookEx(keyHook, nCode, wParam, lParam);
    }

    public static void StartHotkey()
    {
        if (hotkeyThread != null) return;
        hotkeyThread = new Thread(HotkeyThreadProc);
        hotkeyThread.IsBackground = true;
        hotkeyThread.SetApartmentState(ApartmentState.STA);
        hotkeyThread.Start();
    }

    static void HotkeyThreadProc()
    {
        hotkeyThreadId = GetCurrentThreadId();
        try
        {
            HotkeyRegistered = RegisterHotKey(IntPtr.Zero, HOTKEY_ID, MOD_CONTROL | MOD_ALT | MOD_NOREPEAT, VK_Q);
        }
        catch { HotkeyRegistered = false; }
        MSG msg;
        while (GetMessage(out msg, IntPtr.Zero, 0, 0) > 0)
        {
            if (msg.message == WM_HOTKEY && msg.wParam.ToInt32() == HOTKEY_ID)
            {
                TogglePause("hotkey");
            }
            TranslateMessage(ref msg);
            DispatchMessage(ref msg);
        }
        UnregisterHotKey(IntPtr.Zero, HOTKEY_ID);
        hotkeyThreadId = 0;
    }

    public static void StopHotkey()
    {
        if (hotkeyThreadId != 0)
        {
            PostThreadMessage(hotkeyThreadId, WM_QUIT, IntPtr.Zero, IntPtr.Zero);
            hotkeyThreadId = 0;
        }
        hotkeyThread = null;
    }

    public static void StartHooks()
    {
        if (!HumanAutoYield || hookThread != null) return;
        hooksReady.Reset();
        hookThread = new Thread(HookThreadProc);
        hookThread.IsBackground = true;
        hookThread.SetApartmentState(ApartmentState.STA);
        hookThread.Start();
        if (!hooksReady.WaitOne(3000) || mouseHook == IntPtr.Zero || keyHook == IntPtr.Zero) {
            HumanAutoYield = false;
            StopHooks();
            throw new InvalidOperationException("Human input listener unavailable");
        }
    }

    static void HookThreadProc()
    {
        hookThreadId = GetCurrentThreadId();
        IntPtr hmod = GetModuleHandle(null);
        mouseHook = SetWindowsHookEx(WH_MOUSE_LL, mouseProc, hmod, 0);
        if (mouseHook == IntPtr.Zero) mouseHook = SetWindowsHookEx(WH_MOUSE_LL, mouseProc, IntPtr.Zero, 0);
        keyHook = SetWindowsHookEx(WH_KEYBOARD_LL, keyProc, hmod, 0);
        if (keyHook == IntPtr.Zero) keyHook = SetWindowsHookEx(WH_KEYBOARD_LL, keyProc, IntPtr.Zero, 0);

        MSG msg;
        PeekMessage(out msg, IntPtr.Zero, 0, 0, 0);
        hooksReady.Set();
        while (HumanAutoYield && GetMessage(out msg, IntPtr.Zero, 0, 0) > 0)
        {
            TranslateMessage(ref msg);
            DispatchMessage(ref msg);
        }
        if (mouseHook != IntPtr.Zero) { UnhookWindowsHookEx(mouseHook); mouseHook = IntPtr.Zero; }
        if (keyHook != IntPtr.Zero) { UnhookWindowsHookEx(keyHook); keyHook = IntPtr.Zero; }
        hookThreadId = 0;
    }

    [DllImport("user32.dll")]
    static extern bool PeekMessage(out MSG msg, IntPtr hwnd, uint min, uint max, uint remove);

    public static void StopHooks()
    {
        if (HumanAutoYield) return;
        if (hookThreadId != 0)
        {
            PostThreadMessage(hookThreadId, WM_QUIT, IntPtr.Zero, IntPtr.Zero);
            if (hookThread != null) hookThread.Join(2000);
        }
        hookThread = null;
    }

    public static void TogglePause(string reason)
    {
        if (Paused) Resume();
        else Pause(reason);
    }

    public static void Pause(string reason)
    {
        Paused = true;
        PauseReason = reason;
        ReleaseAll();
        WandOverlay.SetPaused(true);
    }

    public static void Resume()
    {
        Paused = false;
        PauseReason = "";
        WandOverlay.SetPaused(false);
    }

    public static void ReleaseAll()
    {
        lock (heldLock)
        {
            for (int i = heldKeys.Count - 1; i >= 0; i--)
            {
                try { SendKeyRaw(heldKeys[i], false, false); } catch { }
            }
            heldKeys.Clear();
            if (leftDown) { try { SendMouseRaw(MOUSEEVENTF_LEFTUP, 0, 0, 0); } catch { } leftDown = false; }
            if (rightDown) { try { SendMouseRaw(MOUSEEVENTF_RIGHTUP, 0, 0, 0); } catch { } rightDown = false; }
        }
        RestoreCursor();
    }

    static void SaveCursor()
    {
        if (!hasSavedCursor)
        {
            POINT p;
            if (GetCursorPos(out p))
            {
                savedCursor = p;
                hasSavedCursor = true;
            }
        }
    }

    static void RestoreCursor()
    {
        if (hasSavedCursor)
        {
            try { SetCursorPos(savedCursor.X, savedCursor.Y); } catch { }
            hasSavedCursor = false;
        }
    }

    static void CheckReadyForPhysical()
    {
        // 主人和 AI 可以同时操作；只认显式暂停（Ctrl+Alt+Q / pause），
        // 不再因为检测到主人在动鼠标键盘就拒绝 physical。
        if (Paused) throw new Exception("paused: " + PauseReason);
    }

    static void MoveRaw(int x, int y)
    {
        int left = GetSystemMetrics(SM_XVIRTUALSCREEN);
        int top = GetSystemMetrics(SM_YVIRTUALSCREEN);
        int width = Math.Max(1, GetSystemMetrics(SM_CXVIRTUALSCREEN));
        int height = Math.Max(1, GetSystemMetrics(SM_CYVIRTUALSCREEN));
        int nx = (int)Math.Round((x - left) * 65535.0 / Math.Max(1, width - 1));
        int ny = (int)Math.Round((y - top) * 65535.0 / Math.Max(1, height - 1));
        SendMouseRaw(MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK, nx, ny, 0);
        Thread.Sleep(12);
    }

    static void SendMouseRaw(uint flags, int dx, int dy, int data)
    {
        INPUT input = new INPUT();
        input.type = INPUT_MOUSE;
        input.u.mi.dx = dx;
        input.u.mi.dy = dy;
        input.u.mi.mouseData = (uint)data;
        input.u.mi.dwFlags = flags;
        input.u.mi.time = 0;
        input.u.mi.dwExtraInfo = IntPtr.Zero;
        INPUT[] inputs = new INPUT[] { input };
        if (SendInput(1, inputs, Marshal.SizeOf(typeof(INPUT))) != 1)
            throw new Exception("SendInput mouse failed");
        Interlocked.Exchange(ref lastInjectedTick, (long)(GetTickCount64() & 0xFFFFFFFF));
    }

    static void SendKeyRaw(ushort vk, bool down, bool extended)
    {
        INPUT input = new INPUT();
        input.type = INPUT_KEYBOARD;
        input.u.ki.wVk = vk;
        input.u.ki.wScan = 0;
        input.u.ki.dwFlags = (down ? 0u : KEYEVENTF_KEYUP) | (extended ? KEYEVENTF_EXTENDEDKEY : 0u);
        input.u.ki.time = 0;
        input.u.ki.dwExtraInfo = IntPtr.Zero;
        INPUT[] inputs = new INPUT[] { input };
        if (SendInput(1, inputs, Marshal.SizeOf(typeof(INPUT))) != 1)
            throw new Exception("SendInput keyboard failed");
        Interlocked.Exchange(ref lastInjectedTick, (long)(GetTickCount64() & 0xFFFFFFFF));
    }

    static void SendUnicodeChar(char ch)
    {
        INPUT down = new INPUT();
        down.type = INPUT_KEYBOARD;
        down.u.ki.wVk = 0;
        down.u.ki.wScan = (ushort)ch;
        down.u.ki.dwFlags = KEYEVENTF_UNICODE;
        INPUT up = down;
        up.u.ki.dwFlags = KEYEVENTF_UNICODE | KEYEVENTF_KEYUP;
        INPUT[] inputs = new INPUT[] { down, up };
        if (SendInput(2, inputs, Marshal.SizeOf(typeof(INPUT))) != 2)
            throw new Exception("SendInput unicode failed");
        Interlocked.Exchange(ref lastInjectedTick, (long)(GetTickCount64() & 0xFFFFFFFF));
    }

    public static void PhysicalClick(int x, int y, bool right, int count)
    {
        if (!AllowPhysicalMouse) throw new Exception("physical-mouse-forbidden");
        if (count < 1) count = 1;
        CheckReadyForPhysical();
        StartHooks();
        SaveCursor();
        PhysicalActive = true;
        try
        {
            MoveRaw(x, y);
            for (int i = 0; i < count; i++)
            {
                if (Paused) throw new Exception("paused: " + PauseReason);
                if (right)
                {
                    SendMouseRaw(MOUSEEVENTF_RIGHTDOWN, 0, 0, 0);
                    rightDown = true;
                    Thread.Sleep(30);
                    SendMouseRaw(MOUSEEVENTF_RIGHTUP, 0, 0, 0);
                    rightDown = false;
                }
                else
                {
                    SendMouseRaw(MOUSEEVENTF_LEFTDOWN, 0, 0, 0);
                    leftDown = true;
                    Thread.Sleep(30);
                    SendMouseRaw(MOUSEEVENTF_LEFTUP, 0, 0, 0);
                    leftDown = false;
                }
                Thread.Sleep(80);
            }
        }
        finally
        {
            PhysicalActive = false;
            ReleaseAll();
            RestoreCursor();
            StopHooks();
        }
    }

    public static void PhysicalText(string text)
    {
        CheckReadyForPhysical();
        StartHooks();
        PhysicalActive = true;
        try
        {
            int i = 0;
            foreach (char ch in text)
            {
                if (Paused) throw new Exception("paused: " + PauseReason);
                SendUnicodeChar(ch);
                i++;
                if ((i % 24) == 0) Thread.Sleep(4);
            }
        }
        finally
        {
            PhysicalActive = false;
            StopHooks();
        }
    }

    public static void PhysicalKeySequence(ushort[] keys)
    {
        if (keys == null || keys.Length == 0) throw new Exception("keys required");
        CheckReadyForPhysical();
        StartHooks();
        PhysicalActive = true;
        try
        {
            lock (heldLock)
            {
                for (int i = 0; i < keys.Length; i++)
                {
                    if (Paused) throw new Exception("paused: " + PauseReason);
                    SendKeyRaw(keys[i], true, false);
                    heldKeys.Add(keys[i]);
                    Thread.Sleep(15);
                }
            }
            Thread.Sleep(35);
        }
        finally
        {
            PhysicalActive = false;
            ReleaseAll();
            StopHooks();
        }
    }

    public static void PhysicalScroll(int x, int y, int delta)
    {
        if (!AllowPhysicalMouse) throw new Exception("physical-mouse-forbidden");
        CheckReadyForPhysical();
        StartHooks();
        SaveCursor();
        PhysicalActive = true;
        try
        {
            MoveRaw(x, y);
            SendMouseRaw(MOUSEEVENTF_WHEEL, 0, 0, delta);
            Thread.Sleep(90);
        }
        finally
        {
            PhysicalActive = false;
            RestoreCursor();
            StopHooks();
        }
    }

    public static void PhysicalDrag(int x1, int y1, int x2, int y2, int durationMs)
    {
        if (!AllowPhysicalMouse) throw new Exception("physical-mouse-forbidden");
        CheckReadyForPhysical();
        StartHooks();
        SaveCursor();
        PhysicalActive = true;
        try
        {
            MoveRaw(x1, y1);
            SendMouseRaw(MOUSEEVENTF_LEFTDOWN, 0, 0, 0);
            leftDown = true;
            int steps = Math.Max(8, Math.Min(80, durationMs / 16));
            for (int i = 1; i <= steps; i++)
            {
                if (Paused) throw new Exception("paused: " + PauseReason);
                int x = x1 + (x2 - x1) * i / steps;
                int y = y1 + (y2 - y1) * i / steps;
                MoveRaw(x, y);
                Thread.Sleep(16);
            }
            SendMouseRaw(MOUSEEVENTF_LEFTUP, 0, 0, 0);
            leftDown = false;
            Thread.Sleep(60);
        }
        finally
        {
            PhysicalActive = false;
            ReleaseAll();
            RestoreCursor();
            StopHooks();
        }
    }

    public static IntPtr FocusWindow(IntPtr hwnd)
    {
        IntPtr prev = GetForegroundWindow();
        if (hwnd == IntPtr.Zero) return prev;
        if (IsIconic(hwnd)) ShowWindow(hwnd, SW_RESTORE);
        SendKeyRaw(VK_MENU, true, false);
        try { SetForegroundWindow(hwnd); }
        finally { SendKeyRaw(VK_MENU, false, false); }
        Thread.Sleep(70);
        return prev;
    }

    public static IntPtr GetFocusWindow()
    {
        GUITHREADINFO gti = new GUITHREADINFO();
        gti.cbSize = (uint)Marshal.SizeOf(typeof(GUITHREADINFO));
        if (GetGUIThreadInfo(0, ref gti))
        {
            if (gti.hwndFocus != IntPtr.Zero) return gti.hwndFocus;
            if (gti.hwndActive != IntPtr.Zero) return gti.hwndActive;
        }
        return GetForegroundWindow();
    }

    public static IntPtr WindowAt(int x, int y)
    {
        POINT p;
        p.X = x;
        p.Y = y;
        return WindowFromPoint(p);
    }

    public static IntPtr RootOf(IntPtr hwnd)
    {
        if (hwnd == IntPtr.Zero) return IntPtr.Zero;
        IntPtr root = GetAncestor(hwnd, (uint)GA_ROOT);
        return root == IntPtr.Zero ? hwnd : root;
    }

    public static IntPtr ChildAt(IntPtr hwnd, int screenX, int screenY)
    {
        if (hwnd == IntPtr.Zero) return IntPtr.Zero;
        POINT p;
        p.X = screenX;
        p.Y = screenY;
        if (!ScreenToClient(hwnd, ref p)) return hwnd;
        IntPtr child = ChildWindowFromPointEx(hwnd, p, 0x0001 | 0x0002);
        return child == IntPtr.Zero ? hwnd : child;
    }

    public static string WindowTitle(IntPtr hwnd)
    {
        int length = GetWindowTextLengthW(hwnd);
        if (length <= 0) return "";
        StringBuilder sb = new StringBuilder(length + 2);
        GetWindowTextW(hwnd, sb, sb.Capacity);
        return sb.ToString();
    }

    public static string WindowClass(IntPtr hwnd)
    {
        StringBuilder sb = new StringBuilder(512);
        GetClassNameW(hwnd, sb, sb.Capacity);
        return sb.ToString();
    }

    public static int WindowPid(IntPtr hwnd)
    {
        int pid;
        GetWindowThreadProcessId(hwnd, out pid);
        return pid;
    }

    public static int[] WindowRect(IntPtr hwnd)
    {
        RECT r;
        if (DwmGetWindowAttribute(hwnd, 9, out r, Marshal.SizeOf(typeof(RECT))) != 0)
        {
            if (!GetWindowRect(hwnd, out r)) return new int[] { 0, 0, 0, 0 };
        }
        return new int[] { r.Left, r.Top, r.Right - r.Left, r.Bottom - r.Top };
    }

    public static long WindowExStyle(IntPtr hwnd)
    {
        return (long)GetWindowLongPtrW(hwnd, -20);
    }

    public static IntPtr[] EnumTopWindows()
    {
        List<IntPtr> list = new List<IntPtr>();
        EnumWindows(delegate(IntPtr h, IntPtr l) { list.Add(h); return true; }, IntPtr.Zero);
        return list.ToArray();
    }

    public static void PostMouseClick(IntPtr hwnd, int x, int y, bool right, int count)
    {
        if (count < 1) count = 1;
        POINT p;
        p.X = x;
        p.Y = y;
        if (!ScreenToClient(hwnd, ref p)) throw new Exception("ScreenToClient failed");
        int lp = (p.Y << 16) | (p.X & 0xFFFF);
        uint down = right ? (uint)WM_RBUTTONDOWN : (uint)WM_LBUTTONDOWN;
        uint up = right ? (uint)WM_RBUTTONUP : (uint)WM_LBUTTONUP;
        uint dbl = right ? (uint)WM_RBUTTONDBLCLK : (uint)WM_LBUTTONDBLCLK;
        int mk = right ? MK_RBUTTON : MK_LBUTTON;
        PostMessage(hwnd, WM_MOUSEMOVE, IntPtr.Zero, new IntPtr(lp));
        Thread.Sleep(8);
        for (int i = 0; i < count; i++)
        {
            uint msg = (i == 1) ? dbl : down;
            if (!PostMessage(hwnd, msg, new IntPtr(mk), new IntPtr(lp))) throw new Exception("PostMessage down failed");
            Thread.Sleep(28);
            if (!PostMessage(hwnd, up, IntPtr.Zero, new IntPtr(lp))) throw new Exception("PostMessage up failed");
            Thread.Sleep(55);
        }
    }

    public static void PostMouseScroll(IntPtr hwnd, int x, int y, int delta)
    {
        int lp = (y << 16) | (x & 0xFFFF);
        int wp = (delta << 16);
        if (!PostMessage(hwnd, WM_MOUSEWHEEL, new IntPtr(wp), new IntPtr(lp))) throw new Exception("PostMessage wheel failed");
    }

    public static void PostMouseDrag(IntPtr hwnd, int x1, int y1, int x2, int y2, int steps)
    {
        if (steps < 2) steps = 2;
        POINT a;
        a.X = x1;
        a.Y = y1;
        if (!ScreenToClient(hwnd, ref a)) throw new Exception("ScreenToClient failed");
        int lp1 = (a.Y << 16) | (a.X & 0xFFFF);
        PostMessage(hwnd, WM_MOUSEMOVE, IntPtr.Zero, new IntPtr(lp1));
        PostMessage(hwnd, WM_LBUTTONDOWN, new IntPtr(MK_LBUTTON), new IntPtr(lp1));
        for (int i = 1; i <= steps; i++)
        {
            int sx = x1 + (x2 - x1) * i / steps;
            int sy = y1 + (y2 - y1) * i / steps;
            POINT p;
            p.X = sx;
            p.Y = sy;
            if (!ScreenToClient(hwnd, ref p)) continue;
            int lp = (p.Y << 16) | (p.X & 0xFFFF);
            PostMessage(hwnd, WM_MOUSEMOVE, new IntPtr(MK_LBUTTON), new IntPtr(lp));
            Thread.Sleep(16);
        }
        POINT b;
        b.X = x2;
        b.Y = y2;
        if (ScreenToClient(hwnd, ref b))
        {
            int lp2 = (b.Y << 16) | (b.X & 0xFFFF);
            PostMessage(hwnd, WM_LBUTTONUP, IntPtr.Zero, new IntPtr(lp2));
        }
    }

    public static void PostKey(IntPtr hwnd, int vk, bool down, bool extended, bool sys)
    {
        int scan = (int)MapVirtualKey((uint)vk, 0);
        int lParam = 1 | (scan << 16);
        if (extended) lParam |= (1 << 24);
        if (!down) lParam |= (1 << 30);
        if (!down) lParam |= unchecked((int)(1u << 31));
        uint msg = down ? (sys ? (uint)WM_SYSKEYDOWN : (uint)WM_KEYDOWN) : (sys ? (uint)WM_SYSKEYUP : (uint)WM_KEYUP);
        if (!PostMessage(hwnd, msg, new IntPtr(vk), new IntPtr(lParam))) throw new Exception("PostMessage key failed");
    }

    public static void PostText(IntPtr hwnd, string text)
    {
        foreach (char ch in text)
        {
            if (!PostMessage(hwnd, WM_CHAR, new IntPtr((int)ch), new IntPtr(1))) throw new Exception("PostMessage char failed");
            Thread.Sleep(2);
        }
    }

    public static string GetWindowText(IntPtr hwnd)
    {
        return WindowTitle(hwnd);
    }

    public static bool SetTextMessage(IntPtr hwnd, string text)
    {
        SendMessageW(hwnd, WM_SETTEXT, IntPtr.Zero, text);
        return true;
    }

    public static string CapturePng(string path, int x, int y, int w, int h)
    {
        if (w <= 0 || h <= 0)
        {
            x = GetSystemMetrics(SM_XVIRTUALSCREEN);
            y = GetSystemMetrics(SM_YVIRTUALSCREEN);
            w = GetSystemMetrics(SM_CXVIRTUALSCREEN);
            h = GetSystemMetrics(SM_CYVIRTUALSCREEN);
        }
        using (Bitmap bmp = new Bitmap(w, h, PixelFormat.Format32bppArgb))
        {
            using (Graphics g = Graphics.FromImage(bmp))
            {
                g.CopyFromScreen(x, y, 0, 0, new Size(w, h), CopyPixelOperation.SourceCopy);
            }
            bmp.Save(path, ImageFormat.Png);
        }
        return path;
    }
}

public static class WandOverlay
{
    static Thread thread = null;
    static OverlayForm form = null;
    static ManualResetEvent ready = new ManualResetEvent(false);
    static bool pausedState = false;
    static readonly Dictionary<string, Image> styleImages = new Dictionary<string, Image>(StringComparer.OrdinalIgnoreCase);
    static readonly Dictionary<string, int> styleFrameCounts = new Dictionary<string, int>(StringComparer.OrdinalIgnoreCase);
    static readonly Dictionary<string, int> styleIntervals = new Dictionary<string, int>(StringComparer.OrdinalIgnoreCase);
    public static bool LastSetWindowPosOk = false;
    public static int LastSetWindowPosError = 0;
    public static int LastX = 0;
    public static int LastY = 0;
    public static bool HasLast = false;
    static string cursorStyle = "pointer";
    static string cursorMode = "companion";
    static int cursorHoldMs = 2600;
    static int cursorSize = 64;

    static readonly string[] StyleNames = {
        "pointer", "work", "unavailiable", "link", "text",
        "cross", "busy", "move", "vert", "horz",
        "help", "handwriting", "dgn1", "dgn2", "alternate"
    };

    static int DetectValidFrameCount(Bitmap bmp)
    {
        int cols = 8;
        int cell = bmp.Width >= 256 ? (bmp.Width / cols) : 64;
        if (cell < 16) cell = 64;
        int rows = Math.Max(1, bmp.Height / cell);
        int total = cols * rows;
        int lastNonEmpty = 0;
        for (int idx = 0; idx < total; idx++)
        {
            int c = idx % cols;
            int r = idx / cols;
            bool hasPx = false;
            int step = Math.Max(2, cell / 16);
            for (int y = 0; y < cell && !hasPx; y += step)
            {
                for (int x = 0; x < cell; x += step)
                {
                    if (bmp.GetPixel(c * cell + x, r * cell + y).A > 12) { hasPx = true; break; }
                }
            }
            if (hasPx) lastNonEmpty = idx + 1;
        }
        return Math.Max(1, lastNonEmpty);
    }

    public static void ConfigureStyles(string assetDir)
    {
        ConfigureStylesWithOverrides(assetDir, null, null, null);
    }

    public static void ConfigureStylesWithOverrides(
        string assetDir,
        Dictionary<string, string> overrides,
        Dictionary<string, int> metaFrames,
        Dictionary<string, int> metaIntervals)
    {
        var next = new Dictionary<string, Image>(StringComparer.OrdinalIgnoreCase);
        var nextFrames = new Dictionary<string, int>(StringComparer.OrdinalIgnoreCase);
        var nextIntervals = new Dictionary<string, int>(StringComparer.OrdinalIgnoreCase);
        for (int i = 0; i < StyleNames.Length; i++)
        {
            string name = StyleNames[i];
            string path = null;
            if (overrides != null && overrides.ContainsKey(name) && !string.IsNullOrEmpty(overrides[name]) && System.IO.File.Exists(overrides[name]))
            {
                path = overrides[name];
            }
            else if (!string.IsNullOrEmpty(assetDir))
            {
                string cand = System.IO.Path.Combine(assetDir, name + ".png");
                if (System.IO.File.Exists(cand)) path = cand;
            }
            if (string.IsNullOrEmpty(path)) continue;
            try
            {
                byte[] bytes = System.IO.File.ReadAllBytes(path);
                using (var ms = new System.IO.MemoryStream(bytes))
                using (var tmp = Image.FromStream(ms))
                {
                    Bitmap bmp = new Bitmap(tmp);
                    next[name] = bmp;
                    int fc = (metaFrames != null && metaFrames.ContainsKey(name) && metaFrames[name] > 0)
                        ? metaFrames[name]
                        : DetectValidFrameCount(bmp);
                    nextFrames[name] = fc;
                    int iv = (metaIntervals != null && metaIntervals.ContainsKey(name) && metaIntervals[name] >= 20)
                        ? metaIntervals[name]
                        : 60;
                    nextIntervals[name] = iv;
                }
            }
            catch { }
        }
        styleImages.Clear();
        styleFrameCounts.Clear();
        styleIntervals.Clear();
        foreach (var kv in next) styleImages[kv.Key] = kv.Value;
        foreach (var kv in nextFrames) styleFrameCounts[kv.Key] = kv.Value;
        foreach (var kv in nextIntervals) styleIntervals[kv.Key] = kv.Value;
        if (form != null)
        {
            Run(delegate() { form.LoadSprites(styleImages, styleFrameCounts, styleIntervals); form.ApplyStyle(cursorStyle); }, 600);
        }
    }

    public static void Start()
    {
        if (thread != null) return;
        thread = new Thread(ThreadProc);
        thread.IsBackground = true;
        thread.SetApartmentState(ApartmentState.STA);
        thread.Start();
        ready.WaitOne(5000);
    }

    static void ThreadProc()
    {
        try
        {
            Application.EnableVisualStyles();
            Application.SetUnhandledExceptionMode(UnhandledExceptionMode.CatchException);
            Application.ThreadException += delegate(object sender, ThreadExceptionEventArgs e)
            {
                try { Console.Error.WriteLine("overlay: " + e.Exception); } catch { }
            };
            AppDomain.CurrentDomain.UnhandledException += delegate(object sender, UnhandledExceptionEventArgs e)
            {
                try { Console.Error.WriteLine("overlay fatal: " + e.ExceptionObject); } catch { }
            };
            form = new OverlayForm();
            form.LoadSprites(styleImages, styleFrameCounts, styleIntervals);
            form.ApplyStyle(cursorStyle);
            form.Paused = pausedState;
            form.ApplyMode(cursorMode, cursorHoldMs);
            form.ApplySize(cursorSize);
            form.Location = new Point(-10000, -10000);
            form.Show();
            form.Hide();
            ready.Set();
            try { Application.Run(); }
            catch (Exception ex) { try { Console.Error.WriteLine("overlay run: " + ex); } catch { } }
        }
        catch { ready.Set(); }
    }

    static bool Run(Action action, int timeoutMs)
    {
        if (form == null) return false;
        try
        {
            using (ManualResetEvent done = new ManualResetEvent(false))
            {
                form.BeginInvoke(new Action(delegate() { try { action(); } finally { done.Set(); } }));
                return done.WaitOne(timeoutMs);
            }
        }
        catch { return false; }
    }

    public static void ShowAt(int x, int y)
    {
        LastX = x;
        LastY = y;
        HasLast = true;
        Start();
        Run(delegate() { form.DisplayAt(x, y); }, 900);
    }

    public static void SetMode(string mode, int holdMs)
    {
        cursorMode = (mode == "clean" || mode == "avoidance") ? mode : "companion";
        cursorHoldMs = holdMs > 0 ? holdMs : 2600;
        if (form == null) return;
        Run(delegate() { form.ApplyMode(cursorMode, cursorHoldMs); }, 400);
    }

    public static void SetSize(int size)
    {
        cursorSize = Math.Max(24, Math.Min(192, size));
        if (form == null) return;
        Run(delegate() { form.ApplySize(cursorSize); }, 900);
    }

    public static void SetStyle(string style)
    {
        string key = string.IsNullOrEmpty(style) ? "pointer" : style.ToLowerInvariant();
        bool known = false;
        for (int i = 0; i < StyleNames.Length; i++) { if (StyleNames[i] == key) { known = true; break; } }
        cursorStyle = known ? key : "pointer";
        if (form == null) return;
        Run(delegate() { form.ApplyStyle(cursorStyle); }, 500);
    }

    public static void SetPaused(bool paused)
    {
        pausedState = paused;
        if (form == null) return;
        Run(delegate() { form.Paused = paused; }, 400);
    }

    public static void Hide()
    {
        if (form == null) return;
        Run(delegate() { form.HideNow(); }, 500);
    }

    public static bool VisibleNow()
    {
        if (form == null) return false;
        try { return form.Visible; } catch { return false; }
    }

    public static int[] Bounds()
    {
        if (form == null) return new int[] { 0, 0, 0, 0 };
        try { return new int[] { form.Left, form.Top, form.Width, form.Height }; } catch { return new int[] { 0, 0, 0, 0 }; }
    }

    public static long HandleId()
    {
        if (form == null) return 0;
        try { return (long)form.Handle; } catch { return 0; }
    }

    public static void Stop()
    {
        if (form == null) return;
        Run(delegate() { form.HideNow(); Application.ExitThread(); }, 800);
    }

    sealed class OverlayForm : Form
    {
        [StructLayout(LayoutKind.Sequential)]
        struct ULW_POINT { public int x; public int y; }
        [StructLayout(LayoutKind.Sequential)]
        struct ULW_SIZE { public int cx; public int cy; }
        [StructLayout(LayoutKind.Sequential, Pack = 1)]
        struct BLENDFUNCTION { public byte BlendOp; public byte BlendFlags; public byte SourceConstantAlpha; public byte AlphaFormat; }

        [DllImport("user32.dll", SetLastError = true)]
        static extern bool UpdateLayeredWindow(IntPtr hwnd, IntPtr hdcDst, ref ULW_POINT pptDst, ref ULW_SIZE psize, IntPtr hdcSrc, ref ULW_POINT pptSrc, int crKey, ref BLENDFUNCTION pblend, int dwFlags);
        [DllImport("gdi32.dll", SetLastError = true)]
        static extern IntPtr CreateCompatibleDC(IntPtr hDC);
        [DllImport("gdi32.dll", SetLastError = true)]
        static extern bool DeleteDC(IntPtr hdc);
        [DllImport("gdi32.dll", SetLastError = true)]
        static extern IntPtr SelectObject(IntPtr hDC, IntPtr hObject);
        [DllImport("gdi32.dll", SetLastError = true)]
        static extern bool DeleteObject(IntPtr hObject);

        const int Cols = 8;
        readonly System.Windows.Forms.Timer animTimer;
        readonly System.Windows.Forms.Timer hideTimer;
        readonly System.Windows.Forms.Timer fadeTimer;
        string mode = "companion";
        int holdMs = 2600;
        Image sprite;
        Dictionary<string, Image> sprites;
        Dictionary<string, int> frameCounts;
        Dictionary<string, int> frameIntervals;
        string baseStyle = "pointer";
        int displaySize = 64;
        int cellSize = 64;
        int lastX = 0;
        int lastY = 0;
        int frame = 0;
        int frameCount = 1;
        bool paused = false;
        byte currentAlpha = 255;
        byte targetAlpha = 255;
        DateTime lastActiveUtc = DateTime.UtcNow;

        public OverlayForm()
        {
            FormBorderStyle = FormBorderStyle.None;
            ShowInTaskbar = false;
            TopMost = true;
            StartPosition = FormStartPosition.Manual;
            Size = new Size(displaySize, displaySize);
            Visible = false;
            animTimer = new System.Windows.Forms.Timer();
            animTimer.Interval = 60;
            animTimer.Tick += delegate
            {
                if (!Visible) return;
                if (frameCount > 1) frame = (frame + 1) % frameCount;
                PresentFrame();
            };
            hideTimer = new System.Windows.Forms.Timer();
            hideTimer.Tick += delegate { hideTimer.Stop(); HideNow(); };
            fadeTimer = new System.Windows.Forms.Timer();
            fadeTimer.Interval = 30;
            fadeTimer.Tick += delegate
            {
                if (!Visible) { fadeTimer.Stop(); return; }
                if (mode == "avoidance")
                {
                    double idleMs = (DateTime.UtcNow - lastActiveUtc).TotalMilliseconds;
                    targetAlpha = idleMs >= 800 ? (byte)28 : (byte)255;
                }
                else
                {
                    targetAlpha = 255;
                }
                if (currentAlpha != targetAlpha)
                {
                    int diff = targetAlpha - currentAlpha;
                    int step = targetAlpha < currentAlpha ? 42 : 76; // ~180ms fade out, ~80ms fade in
                    if (Math.Abs(diff) <= step) currentAlpha = targetAlpha;
                    else currentAlpha = (byte)(currentAlpha + (diff > 0 ? step : -step));
                    PresentFrame();
                }
            };
        }

        public void ApplyMode(string m, int h)
        {
            mode = (m == "clean" || m == "avoidance") ? m : "companion";
            holdMs = h > 0 ? h : 2600;
            if (mode == "clean" && Visible)
            {
                hideTimer.Stop();
                hideTimer.Interval = holdMs;
                hideTimer.Start();
            }
            else
            {
                hideTimer.Stop();
            }
            if (mode == "avoidance" && Visible)
            {
                lastActiveUtc = DateTime.UtcNow;
                currentAlpha = 255;
                targetAlpha = 255;
                fadeTimer.Start();
            }
            else
            {
                fadeTimer.Stop();
                currentAlpha = 255;
                targetAlpha = 255;
                if (Visible) PresentFrame();
            }
        }

        public void LoadSprites(Dictionary<string, Image> images, Dictionary<string, int> counts = null, Dictionary<string, int> intervals = null)
        {
            sprites = images != null ? images : new Dictionary<string, Image>();
            frameCounts = counts != null ? counts : new Dictionary<string, int>();
            frameIntervals = intervals != null ? intervals : new Dictionary<string, int>();
            if (!sprites.ContainsKey(baseStyle))
            {
                string first = null;
                foreach (string key in sprites.Keys) { first = key; break; }
                baseStyle = first != null ? first : "pointer";
            }
            if (sprites.ContainsKey(baseStyle)) ApplySprite(baseStyle, sprites[baseStyle]);
        }

        public void ApplyStyle(string style)
        {
            if (sprites == null || sprites.Count == 0) return;
            string key = string.IsNullOrEmpty(style) ? "pointer" : style.ToLowerInvariant();
            if (!sprites.ContainsKey(key)) key = sprites.ContainsKey("pointer") ? "pointer" : baseStyle;
            baseStyle = key;
            if (!paused && sprites.ContainsKey(key)) ApplySprite(key, sprites[key]);
        }

        void ApplySprite(string key, Image img)
        {
            if (img == null) return;
            sprite = img;
            cellSize = img.Width >= 256 ? Math.Max(32, img.Width / Cols) : 64;
            int rows = Math.Max(1, img.Height / cellSize);
            int maxPossible = Math.Max(1, Cols * rows);
            int configured = (frameCounts != null && frameCounts.ContainsKey(key) && frameCounts[key] > 0)
                ? frameCounts[key]
                : maxPossible;
            frameCount = Math.Max(1, Math.Min(maxPossible, configured));
            frame = 0;
            int iv = (frameIntervals != null && frameIntervals.ContainsKey(key) && frameIntervals[key] >= 20)
                ? frameIntervals[key]
                : 60;
            animTimer.Interval = iv;
            if (Visible) PresentFrame();
        }

        public void ApplySize(int size)
        {
            size = Math.Max(24, Math.Min(192, size));
            if (size == displaySize && Width == size && Height == size) return;
            displaySize = size;
            Size = new Size(size, size);
            if (Visible)
            {
                Location = new Point(lastX, lastY);
                WandInput.SetWindowPos(Handle, WandInput.HWND_TOPMOST, lastX, lastY, size, size,
                    (uint)(WandInput.SWP_NOACTIVATE | WandInput.SWP_SHOWWINDOW));
                PresentFrame();
            }
        }

        public bool Paused
        {
            get { return paused; }
            set
            {
                paused = value;
                if (sprites == null) return;
                if (paused && sprites.ContainsKey("unavailiable")) ApplySprite("unavailiable", sprites["unavailiable"]);
                else if (sprites.ContainsKey(baseStyle)) ApplySprite(baseStyle, sprites[baseStyle]);
            }
        }

        protected override bool ShowWithoutActivation { get { return true; } }

        protected override CreateParams CreateParams
        {
            get
            {
                CreateParams cp = base.CreateParams;
                cp.ExStyle |= 0x00080000; // WS_EX_LAYERED
                cp.ExStyle |= 0x00000020; // WS_EX_TRANSPARENT
                cp.ExStyle |= 0x08000000; // WS_EX_NOACTIVATE
                cp.ExStyle |= 0x00000080; // WS_EX_TOOLWINDOW
                return cp;
            }
        }

        public void DisplayAt(int x, int y)
        {
            lastX = x;
            lastY = y;
            lastActiveUtc = DateTime.UtcNow;
            currentAlpha = 255;
            targetAlpha = 255;
            Location = new Point(x, y);
            if (!Visible) Show();
            TopMost = false;
            TopMost = true;
            BringToFront();
            bool ok = WandInput.SetWindowPos(Handle, WandInput.HWND_TOPMOST, x, y, displaySize, displaySize,
                (uint)(WandInput.SWP_NOACTIVATE | WandInput.SWP_SHOWWINDOW));
            WandOverlay.LastSetWindowPosOk = ok;
            WandOverlay.LastSetWindowPosError = Marshal.GetLastWin32Error();
            frame = 0;
            animTimer.Start();
            hideTimer.Stop();
            if (mode == "clean")
            {
                hideTimer.Interval = holdMs;
                hideTimer.Start();
            }
            if (mode == "avoidance")
            {
                fadeTimer.Start();
            }
            else
            {
                fadeTimer.Stop();
            }
            PresentFrame();
        }

        public void HideNow()
        {
            hideTimer.Stop();
            animTimer.Stop();
            fadeTimer.Stop();
            Hide();
        }

        void PresentFrame()
        {
            if (!IsHandleCreated || IsDisposed || displaySize < 1) return;
            using (var canvas = new Bitmap(displaySize, displaySize, System.Drawing.Imaging.PixelFormat.Format32bppPArgb))
            {
                using (var g = Graphics.FromImage(canvas))
                {
                    g.Clear(Color.Transparent);
                    if (sprite != null)
                    {
                        int col = frame % Cols;
                        int row = frame / Cols;
                        if (row * cellSize + cellSize <= sprite.Height && col * cellSize + cellSize <= sprite.Width)
                        {
                            if (cellSize <= 64)
                            {
                                g.InterpolationMode = InterpolationMode.NearestNeighbor;
                                g.PixelOffsetMode = PixelOffsetMode.Half;
                            }
                            else
                            {
                                g.InterpolationMode = InterpolationMode.HighQualityBicubic;
                                g.SmoothingMode = SmoothingMode.HighQuality;
                                g.PixelOffsetMode = PixelOffsetMode.HighQuality;
                            }
                            g.DrawImage(sprite, new Rectangle(0, 0, displaySize, displaySize),
                                new Rectangle(col * cellSize, row * cellSize, cellSize, cellSize), GraphicsUnit.Pixel);
                        }
                    }
                    else
                    {
                        g.SmoothingMode = SmoothingMode.AntiAlias;
                        Color ring = Paused ? Color.Orange : Color.DeepSkyBlue;
                        using (Pen pen = new Pen(ring, 3)) g.DrawEllipse(pen, 8, 8, displaySize - 17, displaySize - 17);
                        using (SolidBrush dot = new SolidBrush(Color.White)) g.FillEllipse(dot, displaySize / 2 - 3, displaySize / 2 - 3, 6, 6);
                    }
                }
                IntPtr memDc = CreateCompatibleDC(IntPtr.Zero);
                IntPtr hBmp = canvas.GetHbitmap(Color.FromArgb(0));
                IntPtr prev = SelectObject(memDc, hBmp);
                try
                {
                    var dst = new ULW_POINT { x = lastX, y = lastY };
                    var src = new ULW_POINT { x = 0, y = 0 };
                    var sz = new ULW_SIZE { cx = displaySize, cy = displaySize };
                    var blend = new BLENDFUNCTION { BlendOp = 0, BlendFlags = 0, SourceConstantAlpha = currentAlpha, AlphaFormat = 1 };
                    UpdateLayeredWindow(Handle, IntPtr.Zero, ref dst, ref sz, memDc, ref src, 0, ref blend, 2);
                }
                finally
                {
                    SelectObject(memDc, prev);
                    DeleteObject(hBmp);
                    DeleteDC(memDc);
                }
            }
        }
    }
}

'@

Add-Type -TypeDefinition $cs -ReferencedAssemblies $refs

# ---------------------------------------------------------------- UIA helpers

function Get-UiaElementAt([int]$x, [int]$y) {
  if (-not $script:uia) { return $null }
  try {
    $pt = [System.Windows.Point]::new([double]$x, [double]$y)
    return [System.Windows.Automation.AutomationElement]::FromPoint($pt)
  } catch { return $null }
}

function Get-UiaName($el) {
  try { return [string]$el.Current.Name } catch { return '' }
}

function Get-UiaType($el) {
  try { return [string]$el.Current.ControlType.ProgrammaticName } catch { return '' }
}

function Invoke-UiaClick([int]$x, [int]$y) {
  $el = Get-UiaElementAt $x $y
  if ($null -eq $el) { return @{ ok = $false; reason = 'uia-no-element' } }
  $name = Get-UiaName $el
  $type = Get-UiaType $el
  $walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
  $cur = $el
  for ($i = 0; $i -lt 6 -and $null -ne $cur; $i++) {
    $n = Get-UiaName $cur
    $t = Get-UiaType $cur
    try {
      $p = $cur.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)
      $p.Invoke()
      return @{ ok = $true; via = 'uia'; pattern = 'Invoke'; name = $n; type = $t }
    } catch { }
    try {
      $p = $cur.GetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern)
      $p.Toggle()
      return @{ ok = $true; via = 'uia'; pattern = 'Toggle'; name = $n; type = $t }
    } catch { }
    try {
      $p = $cur.GetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern)
      $p.Select()
      return @{ ok = $true; via = 'uia'; pattern = 'Select'; name = $n; type = $t }
    } catch { }
    try { $cur = $walker.GetParent($cur) } catch { $cur = $null }
  }
  return @{ ok = $false; reason = 'uia-no-pattern'; name = $name; type = $type }
}

function Invoke-UiaClickInWindow([IntPtr]$hwnd, [int]$x, [int]$y) {
  if (-not $script:uia -or $hwnd -eq [IntPtr]::Zero) { return @{ ok = $false; reason = 'uia-no-window' } }
  try {
    $root = [System.Windows.Automation.AutomationElement]::FromHandle($hwnd)
    if ($null -eq $root) { return @{ ok = $false; reason = 'uia-no-window' } }
    $all = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
    $limit = [Math]::Min($all.Count, 4000)
    for ($i = 0; $i -lt $limit; $i++) {
      $cur = $all.Item($i)
      try {
        $r = $cur.Current.BoundingRectangle
        if ($r.IsEmpty) { continue }
        if ($x -lt $r.Left -or $x -gt $r.Right -or $y -lt $r.Top -or $y -gt $r.Bottom) { continue }
      } catch { continue }
      $n = Get-UiaName $cur
      $t = Get-UiaType $cur
      try {
        $p = $cur.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)
        $p.Invoke()
        return @{ ok = $true; via = 'uia-hwnd'; pattern = 'Invoke'; name = $n; type = $t }
      } catch { }
      try {
        $p = $cur.GetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern)
        $p.Toggle()
        return @{ ok = $true; via = 'uia-hwnd'; pattern = 'Toggle'; name = $n; type = $t }
      } catch { }
      try {
        $p = $cur.GetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern)
        $p.Select()
        return @{ ok = $true; via = 'uia-hwnd'; pattern = 'Select'; name = $n; type = $t }
      } catch { }
    }
  } catch { }
  return @{ ok = $false; reason = 'uia-no-element' }
}

function Set-UiaTextInWindow([IntPtr]$hwnd, [string]$text, [bool]$replace) {
  if (-not $script:uia -or $hwnd -eq [IntPtr]::Zero) { return @{ ok = $false; reason = 'uia-no-window' } }
  try {
    $el = [System.Windows.Automation.AutomationElement]::FromHandle($hwnd)
    if ($null -eq $el) { return @{ ok = $false; reason = 'uia-no-element' } }
    $vp = $el.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern)
    if ($replace) { $vp.SetValue($text) }
    else { $vp.SetValue([string]$vp.Current.Value + $text) }
    return @{ ok = $true; via = 'uia-hwnd'; pattern = 'Value'; name = (Get-UiaName $el); type = (Get-UiaType $el) }
  } catch {
    return @{ ok = $false; reason = 'uia-no-value' }
  }
}

function Set-UiaText([int]$x, [int]$y, [string]$text, [bool]$replace) {
  $el = Get-UiaElementAt $x $y
  if ($null -eq $el) { return @{ ok = $false; reason = 'uia-no-element' } }
  $name = Get-UiaName $el
  $type = Get-UiaType $el
  try {
    $vp = $el.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern)
    if ($replace) { $vp.SetValue($text) }
    else { $vp.SetValue([string]$vp.Current.Value + $text) }
    return @{ ok = $true; via = 'uia'; pattern = 'Value'; name = $name; type = $type }
  } catch { }
  try {
    $legacy = $el.GetCurrentPattern([System.Windows.Automation.LegacyIAccessiblePattern]::Pattern)
    $legacy.SetValue($text)
    return @{ ok = $true; via = 'uia'; pattern = 'LegacyValue'; name = $name; type = $type }
  } catch { }
  return @{ ok = $false; reason = 'uia-no-value'; name = $name; type = $type }
}

function Set-UiaFocus([int]$x, [int]$y) {
  $el = Get-UiaElementAt $x $y
  if ($null -eq $el) { return @{ ok = $false; reason = 'uia-no-element' } }
  $name = Get-UiaName $el
  $type = Get-UiaType $el
  try {
    $el.SetFocus()
    return @{ ok = $true; via = 'uia'; pattern = 'Focus'; name = $name; type = $type }
  } catch {
    return @{ ok = $false; reason = 'uia-no-focus'; name = $name; type = $type }
  }
}

function Invoke-UiaScroll([int]$x, [int]$y, [int]$delta) {
  $el = Get-UiaElementAt $x $y
  if ($null -eq $el) { return @{ ok = $false; reason = 'uia-no-element' } }
  $name = Get-UiaName $el
  $type = Get-UiaType $el
  $amount = if ($delta -gt 0) { [System.Windows.Automation.ScrollAmount]::SmallIncrement } else { [System.Windows.Automation.ScrollAmount]::SmallDecrement }
  try {
    $sp = $el.GetCurrentPattern([System.Windows.Automation.ScrollPattern]::Pattern)
    $sp.Scroll([System.Windows.Automation.ScrollAmount]::NoAmount, $amount)
    return @{ ok = $true; via = 'uia'; pattern = 'Scroll'; name = $name; type = $type }
  } catch { }
  try {
    $si = $el.GetCurrentPattern([System.Windows.Automation.ScrollItemPattern]::Pattern)
    $si.ScrollIntoView()
    return @{ ok = $true; via = 'uia'; pattern = 'ScrollItem'; name = $name; type = $type }
  } catch { }
  return @{ ok = $false; reason = 'uia-no-scroll'; name = $name; type = $type }
}

# ---------------------------------------------------------------- window list

function Get-WindowsList {
  $result = @()
  $foreground = [long][WandInput]::GetForegroundWindow()
  foreach ($h in [WandInput]::EnumTopWindows()) {
    try {
      if (-not [WandInput]::IsWindowVisible($h)) { continue }
      $title = [WandInput]::WindowTitle($h)
      if ([string]::IsNullOrWhiteSpace($title)) { continue }
      $pid2 = [WandInput]::WindowPid($h)
      $procName = ''
      try { $procName = (Get-Process -Id $pid2 -ErrorAction Stop).ProcessName } catch { }
      $rect = [WandInput]::WindowRect($h)
      $result += @{
        hwnd = [long]$h
        title = $title
        className = [WandInput]::WindowClass($h)
        process = $procName
        pid = $pid2
        rect = @{ x = $rect[0]; y = $rect[1]; w = $rect[2]; h = $rect[3] }
        foreground = ([long]$h -eq $foreground)
        iconic = [WandInput]::IsIconic($h)
      }
    } catch { }
  }
  return ,$result
}

# ---------------------------------------------------------------- keyboard map

function Get-Vk([string]$name) {
  $n = $name.Trim().ToLower()
  switch ($n) {
    'ctrl' { return 0x11 }
    'control' { return 0x11 }
    'shift' { return 0x10 }
    'alt' { return 0x12 }
    'menu' { return 0x12 }
    'win' { return 0x5B }
    'lwin' { return 0x5B }
    'rwin' { return 0x5C }
    'enter' { return 0x0D }
    'return' { return 0x0D }
    'esc' { return 0x1B }
    'escape' { return 0x1B }
    'tab' { return 0x09 }
    'space' { return 0x20 }
    'backspace' { return 0x08 }
    'delete' { return 0x2E }
    'del' { return 0x2E }
    'insert' { return 0x2D }
    'ins' { return 0x2D }
    'home' { return 0x24 }
    'end' { return 0x23 }
    'pageup' { return 0x21 }
    'pagedown' { return 0x22 }
    'up' { return 0x26 }
    'down' { return 0x28 }
    'left' { return 0x25 }
    'right' { return 0x27 }
    'capslock' { return 0x14 }
    'numlock' { return 0x90 }
    'printscreen' { return 0x2C }
    'scrolllock' { return 0x91 }
    'pause' { return 0x13 }
    'apps' { return 0x5D }
    default {
      if ($n.Length -eq 1) { return [int][char]$n.ToUpper() }
      if ($n -match '^f([1-9]|1[0-2])$') { return 0x6F + [int]$Matches[1] }
      throw "unknown key: $name"
    }
  }
}

# ---------------------------------------------------------------- status

function Get-StatusResult {
  $cursor = [WandInput]::CursorPos()
  $fg = [WandInput]::GetForegroundWindow()
  $fgTitle = ''
  try { $fgTitle = [WandInput]::WindowTitle($fg) } catch { }
  return @{
    paused = [WandInput]::Paused
    pauseReason = [WandInput]::PauseReason
    lastUserInputAgeMs = [WandInput]::LastUserInputAgeMs()
    cursor = @{ x = $cursor[0]; y = $cursor[1] }
    foreground = @{
      hwnd = [long]$fg
      title = $fgTitle
      className = [WandInput]::WindowClass($fg)
      pid = [WandInput]::WindowPid($fg)
    }
    overlay = [WandOverlay]::VisibleNow()
    overlayRect = [WandOverlay]::Bounds()
    overlayHwnd = [WandOverlay]::HandleId()
    hotkey = 'Ctrl+Alt+Q'
    hotkeyRegistered = [WandInput]::HotkeyRegistered
    uia = $script:uia
    cursorMode = $script:cursorMode
    cursorHoldMs = $script:cursorHoldMs
    cursorSize = $script:cursorSize
    cursorStyle = $script:cursorStyle
    cursorState = if ([WandInput]::Paused) { 'unavailiable' } else { $script:cursorStyle }
    userActiveMs = [WandInput]::UserActiveMs
  }
}

function Get-PausedResult {
  if (-not [WandInput]::Paused) { return $null }
  return @{
    ok = $false
    paused = $true
    reason = 'paused'
    note = '主人已经暂停/接管输入。不要继续操作；等主人说继续，再调用 action:"resume"。'
  }
}

function Show-StateAt([string]$state, [int]$x, [int]$y) {
  if ($script:styleNames -contains $state) { $script:cursorStyle = $state }
  [WandOverlay]::SetStyle($script:cursorStyle)
  [WandOverlay]::ShowAt($x, $y)
}

# ---------------------------------------------------------------- requests

function Invoke-Request($req) {
  $cmd = [string]$req.cmd

  if ($cmd -in @('click','double_click','right_click','move','drag','scroll','type','type_text','hotkey','key','focus') -and [WandInput]::HumanSuppressed()) {
    return @{ ok = $false; error = 'HUMAN_INPUT_SUPPRESSED'; message = '检测到真人物理键鼠介入，独立输入已自动抑制让路（冷却结束后自动恢复）' }
  }
  switch ($cmd) {
    'set_config' {
      $enabled = $req.humanInputAutoYield -is [bool] -and $req.humanInputAutoYield
      $cooldown = if ($null -eq $req.humanInputCooldownMs) { 3000 } else { [int]$req.humanInputCooldownMs }
      $threshold = if ($null -eq $req.humanInputMoveThresholdPx) { 12 } else { [int]$req.humanInputMoveThresholdPx }
      [WandInput]::ConfigureHuman($enabled, $cooldown, $threshold)
      return @{ ok = $true }
    }
    'ping' { return @{ pong = $true } }
    'status' { return Get-StatusResult }
    'setCursorMode' {
      $m = [string]$req.mode
      if ($m -eq 'clean' -or $m -eq 'companion' -or $m -eq 'avoidance') { $script:cursorMode = $m }
      if ($null -ne $req.holdMs) { $script:cursorHoldMs = [int]$req.holdMs }
      [WandOverlay]::SetMode($script:cursorMode, $script:cursorHoldMs)
      return @{ ok = $true; cursorMode = $script:cursorMode; cursorHoldMs = $script:cursorHoldMs }
    }
    'setCursorSize' {
      $s = [int]$req.size
      if ($s -ge 24 -and $s -le 192) { $script:cursorSize = $s }
      [WandOverlay]::SetSize($script:cursorSize)
      return @{ ok = $true; cursorSize = $script:cursorSize }
    }
    'setAssetDir' {
      $dir = [string]$req.dir
      if (-not ($dir -and (Test-Path $dir))) {
        $dir = Join-Path $PSScriptRoot 'assets\cursors'
      }
      Load-OverlayAssets $dir $req.overrides
      [WandOverlay]::SetStyle($script:cursorStyle)
      [WandOverlay]::SetSize($script:cursorSize)
      return @{ ok = $true; dir = $dir; cursorStyle = $script:cursorStyle }
    }
    'setCursorStyle' {
      $s = ([string]$req.style).ToLower()
      if ($script:styleNames -contains $s) { $script:cursorStyle = $s }
      [WandOverlay]::SetStyle($script:cursorStyle)
      return @{ ok = $true; cursorStyle = $script:cursorStyle; styles = $script:styleNames }
    }
    'simulateUserInput' {
      [WandInput]::SimulateUserInput()
      return Get-StatusResult
    }
    'debug' {
      $h = [WandOverlay]::HandleId()
      $hr = @(0, 0, 0, 0)
      $vis = $false
      $ex = 0
      if ($h -ne 0) {
        $hr = [WandInput]::WindowRect([IntPtr]$h)
        $vis = [WandInput]::IsWindowVisible([IntPtr]$h)
        $ex = [WandInput]::WindowExStyle([IntPtr]$h)
      }
      return @{
        hwnd = $h
        visible = $vis
        rect = $hr
        bounds = [WandOverlay]::Bounds()
        exStyle = ('0x{0:X}' -f $ex)
        style = if ($h -ne 0) { '0x{0:X}' -f ([long][WandInput]::GetWindowLongPtrW([IntPtr]$h, -16)) } else { '0x0' }
        parent = if ($h -ne 0) { [long][WandInput]::GetParent([IntPtr]$h) } else { 0 }
        root = if ($h -ne 0) { [long][WandInput]::RootOf([IntPtr]$h) } else { 0 }
        topmost = (($ex -band 0x8) -ne 0)
        transparent = (($ex -band 0x20) -ne 0)
        noactivate = (($ex -band 0x08000000) -ne 0)
        toolwindow = (($ex -band 0x80) -ne 0)
        setWindowPosOk = [WandOverlay]::LastSetWindowPosOk
        setWindowPosError = [WandOverlay]::LastSetWindowPosError
      }
    }
    'windows' { return @{ windows = (Get-WindowsList) } }
    'windowAt' {
      $h = [WandInput]::WindowAt([int]$req.x, [int]$req.y)
      return @{
        hwnd = [long]$h
        title = [WandInput]::WindowTitle($h)
        className = [WandInput]::WindowClass($h)
        root = [long][WandInput]::RootOf($h)
      }
    }
    'uiaInfo' {
      $el = Get-UiaElementAt ([int]$req.x) ([int]$req.y)
      if ($null -eq $el) { return @{ ok = $false; reason = 'null' } }
      $r = $el.Current.BoundingRectangle
      return @{
        ok = $true
        name = (Get-UiaName $el)
        type = (Get-UiaType $el)
        className = [string]$el.Current.ClassName
        rect = @{ x = [int]$r.X; y = [int]$r.Y; w = [int]$r.Width; h = [int]$r.Height }
      }
    }
    'winInfo' {
      $h = [IntPtr][long]$req.hwnd
      $r = [WandInput]::WindowRect($h)
      return @{
        hwnd = [long]$h
        title = [WandInput]::WindowTitle($h)
        className = [WandInput]::WindowClass($h)
        visible = [WandInput]::IsWindowVisible($h)
        iconic = [WandInput]::IsIconic($h)
        rect = @{ x = $r[0]; y = $r[1]; w = $r[2]; h = $r[3] }
        foreground = ([long][WandInput]::GetForegroundWindow() -eq [long]$h)
      }
    }
    'setUserActiveMs' {
      [WandInput]::SetUserActiveMs([int]$req.ms)
      return Get-StatusResult
    }
    'move' {
      $x = [int]$req.x
      $y = [int]$req.y
      Show-StateAt 'pointer' $x $y
      return @{ ok = $true; via = 'overlay'; x = $x; y = $y; note = '只移动 AI 光标，没有移动主人的真实光标' }
    }
    'overlay' {
      if ($req.show -eq $false) { [WandOverlay]::Hide(); return @{ ok = $true; visible = $false; cursorMode = $script:cursorMode; cursorState = $script:cursorStyle } }
      $x = if ($null -ne $req.x) { [int]$req.x } elseif ([WandOverlay]::HasLast) { [WandOverlay]::LastX } else { [WandInput]::CursorPos()[0] }
      $y = if ($null -ne $req.y) { [int]$req.y } elseif ([WandOverlay]::HasLast) { [WandOverlay]::LastY } else { [WandInput]::CursorPos()[1] }
      $st = $script:cursorStyle
      if ($null -ne $req.style) {
        $cand = ([string]$req.style).ToLower()
        if ($script:styleNames -contains $cand) { $st = $cand }
      }
      if ([string]::IsNullOrWhiteSpace($st)) { $st = 'pointer' }
      Show-StateAt $st $x $y
      return @{ ok = $true; visible = $true; x = $x; y = $y; cursorMode = $script:cursorMode; cursorSize = $script:cursorSize; cursorState = $script:cursorStyle }
    }
    'pause' {
      [WandInput]::Pause('api')
      if ([WandOverlay]::HasLast) { [WandOverlay]::ShowAt([WandOverlay]::LastX, [WandOverlay]::LastY) }
      return Get-StatusResult
    }
    'resume' {
      [WandInput]::Resume()
      $script:cursorStyle = 'pointer'
      [WandOverlay]::SetStyle('pointer')
      if ([WandOverlay]::HasLast) { [WandOverlay]::ShowAt([WandOverlay]::LastX, [WandOverlay]::LastY) }
      return Get-StatusResult
    }
    'click' {
      $x = [int]$req.x
      $y = [int]$req.y
      $button = if ($req.button) { [string]$req.button } else { 'left' }
      $count = if ($req.count) { [int]$req.count } else { 1 }
      $mode = if ($req.mode) { [string]$req.mode } else { 'auto' }
      $paused = Get-PausedResult
      if ($null -ne $paused) { return $paused }
      [WandOverlay]::Hide()

      if ($mode -eq 'physical') {
        return @{
          ok = $false; reason = 'physical-mouse-forbidden'; strictNoRealMouse = $true
          note = '严格禁止动用真实鼠标；请改用 mode:"auto"（UIA / 窗口消息），不会移动主人的鼠标'
        }
      }

      $targetHwnd = [long]$req.hwnd
      if ($targetHwnd -eq 0) {
        return @{
          ok = $false; reason = 'need-target-hwnd'; strictNoRealMouse = $true
          note = '必须提供目标窗口 hwnd（先用 windows 拿 hwnd）；只按坐标点会点到主人正在用的窗口'
        }
      }
      $target = [IntPtr]$targetHwnd
      if (-not [WandInput]::IsWindow($target)) {
        return @{ ok = $false; reason = 'target-hwnd-invalid'; hwnd = $targetHwnd }
      }
      $root = [WandInput]::RootOf($target)
      $h = [WandInput]::ChildAt($root, $x, $y)
      if ($h -eq [IntPtr]::Zero) { $h = $root }
      $cls0 = [WandInput]::WindowClass($h)
      if ($button -eq 'left' -and $count -eq 1 -and $cls0 -match 'BUTTON|Button') {
        # BM_CLICK 直接让按钮发命令，不经过鼠标消息，也不抢焦点。
        [WandInput]::PostMessage($h, 0x00F5, [IntPtr]::Zero, [IntPtr]::Zero) | Out-Null
        Show-StateAt 'link' $x $y
        return @{ ok = $true; via = 'bm_click'; hwnd = [long]$h; target = [long]$root; verified = $false; note = '按钮 BM_CLICK；不移动鼠标、不抢焦点' }
      }
      $r = Invoke-UiaClickInWindow $root $x $y
      if ($r.ok) {
        $state = if ($r.pattern -and ([string]$r.type -match 'Edit|Document|Text')) { 'text' } elseif ($r.pattern) { 'link' } else { 'pointer' }
        Show-StateAt $state $x $y
        $r['x'] = $x
        $r['y'] = $y
        $r['hwnd'] = [long]$root
        $r['button'] = $button
        $r['count'] = $count
        return $r
      }
      $h = [WandInput]::ChildAt($root, $x, $y)
      if ($h -eq [IntPtr]::Zero) { $h = $root }
      [WandInput]::PostMouseClick($h, $x, $y, ($button -eq 'right'), $count)
      $cls = [WandInput]::WindowClass($h)
      $state2 = 'pointer'
      if ($cls -match 'BUTTON|Button|SysLink|Toolbar|Menu') { $state2 = 'link' }
      elseif ($cls -match 'EDIT|Edit|TextBox') { $state2 = 'text' }
      Show-StateAt $state2 $x $y
      return @{
        ok = $true; via = 'message-hwnd'; hwnd = [long]$h; target = [long]$root
        className = $cls; verified = $false
        note = '已投递给指定窗口；不移动真实鼠标，也不经过别的窗口'
      }

      $fallbackState = 'pointer'
      $r = $null
      if ($mode -eq 'uia' -or $mode -eq 'auto') {
        $r = Invoke-UiaClick $x $y
        if ($r.ok) {
          $state = if ($r.pattern -and ([string]$r.type -match 'Edit|Document|Text')) { 'text' } elseif ($r.pattern) { 'link' } else { 'pointer' }
          Show-StateAt $state $x $y
          $r['x'] = $x
          $r['y'] = $y
          $r['button'] = $button
          $r['count'] = $count
          return $r
        }
        # UIA 没点成，但已经读到控件类型：消息点击也按控件类型给状态。
        if ($r.type) {
          $t = [string]$r.type
          if ($t -match 'Edit|Document|Text') { $fallbackState = 'text' }
          elseif ($t -match 'Button|Link|MenuItem|ListItem|TabItem|CheckBox|RadioButton|TreeItem') { $fallbackState = 'link' }
        }
        # uia 模式也允许落到窗口消息：老控件没有 InvokePattern，但消息点击有效。
      }

      if ($mode -eq 'message' -or $mode -eq 'auto' -or $mode -eq 'uia') {
        $h = [WandInput]::WindowAt($x, $y)
        if ($h -ne [IntPtr]::Zero) {
          [WandInput]::PostMouseClick($h, $x, $y, ($button -eq 'right'), $count)
          $cls = [WandInput]::WindowClass($h)
          if ($fallbackState -eq 'pointer') {
            if ($cls -match 'BUTTON|Button|SysLink|Toolbar|Menu') { $fallbackState = 'link' }
            elseif ($cls -match 'EDIT|Edit|TextBox') { $fallbackState = 'text' }
          }
          Show-StateAt $fallbackState $x $y
          return @{
            ok = $true; via = 'message'; hwnd = [long]$h
            title = [WandInput]::WindowTitle($h)
            className = $cls
            verified = $false
            note = '窗口消息已投递，目标不一定处理；请截图确认'
          }
        }
        if ($mode -eq 'message') { return @{ ok = $false; reason = 'no-window' } }
      }

      if ($mode -eq 'physical') {
        return @{
          ok = $false; reason = 'physical-mouse-forbidden'; strictNoRealMouse = $true
          note = '严格禁止动用真实鼠标；请改用 mode:"auto"（UIA / 窗口消息），不会移动主人的鼠标'
        }
      }

      Show-StateAt 'help' $x $y
      return @{
        ok = $false; reason = 'no-route'; needsPhysical = $false; strictNoRealMouse = $true
        note = 'UIA 与窗口消息都没成功；严格禁止用真实鼠标，改用其他不碰鼠标的方式或问主人'
      }
    }
    'type' {
      $text = [string]$req.text
      $mode = if ($req.mode) { [string]$req.mode } else { 'auto' }
      $replace = $false
      if ($null -ne $req.replace) { $replace = [bool]$req.replace }
      $hasPoint = ($null -ne $req.x -and $null -ne $req.y)
      $paused = Get-PausedResult
      if ($null -ne $paused) { return $paused }
      [WandOverlay]::Hide()

      if ($mode -eq 'physical') {
        return @{
          ok = $false; reason = 'physical-keyboard-forbidden'; strictNoFocusSteal = $true
          note = '严格禁止抢输入焦点；physical 键盘会切前台，已禁用。请用 type 的 auto（UIA Value / 窗口消息）'
        }
      }
      $targetHwnd = [long]$req.hwnd
      if ($targetHwnd -eq 0) {
        return @{
          ok = $false; reason = 'need-target-hwnd'; strictNoFocusSteal = $true
          note = '必须提供目标窗口 hwnd；不会把文字打进主人当前聚焦的输入框'
        }
      }
      $target = [IntPtr]$targetHwnd
      if (-not [WandInput]::IsWindow($target)) { return @{ ok = $false; reason = 'target-hwnd-invalid'; hwnd = $targetHwnd } }
      $root = [WandInput]::RootOf($target)
      $h = $root
      if ($hasPoint) {
        $child = [WandInput]::ChildAt($root, [int]$req.x, [int]$req.y)
        if ($child -ne [IntPtr]::Zero) { $h = $child }
      }

      $cls = [WandInput]::WindowClass($h)
      if ($cls -match 'EDIT|Edit|TextBox') {
        $cur = [WandInput]::GetWindowText($h)
        $want = if ($replace) { $text } else { $cur + $text }
        [WandInput]::SetTextMessage($h, $want) | Out-Null
        Start-Sleep -Milliseconds 60
        $now = [WandInput]::GetWindowText($h)
        if ($now -eq $want) {
          if ($hasPoint) { Show-StateAt 'text' ([int]$req.x) ([int]$req.y) }
          return @{ ok = $true; via = 'wm_settext'; hwnd = [long]$h; target = [long]$root; verified = $true; note = '直接写入目标 Edit 控件，未抢焦点、未移动鼠标' }
        }
      }

      $r = Set-UiaTextInWindow $h $text $replace
      if ($r.ok) {
        if ($hasPoint) { Show-StateAt 'text' ([int]$req.x) ([int]$req.y) }
        $r['hwnd'] = [long]$h
        $r['target'] = [long]$root
        return $r
      }

      [WandInput]::PostText($h, $text)
      if ($hasPoint) { Show-StateAt 'text' ([int]$req.x) ([int]$req.y) }
      return @{ ok = $true; via = 'message-hwnd'; hwnd = [long]$h; target = [long]$root; verified = $false; note = '已向目标窗口投递文字；不抢焦点' }
    }
    'key' {
      $mode = if ($req.mode) { [string]$req.mode } else { 'auto' }
      $paused = Get-PausedResult
      if ($null -ne $paused) { return $paused }
      $raw = [string]$req.keys
      if ([string]::IsNullOrWhiteSpace($raw)) { return @{ ok = $false; reason = 'keys required' } }
      $names = $raw -split '\+'
      $vks = @()
      foreach ($n in $names) { $vks += (Get-Vk $n) }

      if ($mode -eq 'physical') {
        return @{
          ok = $false; reason = 'physical-keyboard-forbidden'; strictNoFocusSteal = $true
          note = '严格禁止抢输入焦点；physical 键盘会切前台，已禁用。请用 key 的 auto（窗口消息）'
        }
      }
      $targetHwnd = [long]$req.hwnd
      if ($targetHwnd -eq 0) {
        return @{
          ok = $false; reason = 'need-target-hwnd'; strictNoFocusSteal = $true
          note = '必须提供目标窗口 hwnd；不会把按键打到主人当前聚焦的窗口'
        }
      }
      $h = [IntPtr]$targetHwnd
      if (-not [WandInput]::IsWindow($h)) { return @{ ok = $false; reason = 'target-hwnd-invalid'; hwnd = $targetHwnd } }
      foreach ($vk in $vks) { [WandInput]::PostKey($h, [int]$vk, $true, $false, $false) }
      [Array]::Reverse($vks)
      foreach ($vk in $vks) { [WandInput]::PostKey($h, [int]$vk, $false, $false, $false) }
      $script:cursorStyle = 'text'
      [WandOverlay]::SetStyle('text')
      return @{ ok = $true; via = 'message-hwnd'; hwnd = [long]$h; keys = $raw; verified = $false; note = '已向指定窗口投递按键；不抢焦点' }
    }
    'scroll' {
      $x = [int]$req.x
      $y = [int]$req.y
      $delta = if ($req.delta) { [int]$req.delta } else { -120 }
      $mode = if ($req.mode) { [string]$req.mode } else { 'auto' }
      $paused = Get-PausedResult
      if ($null -ne $paused) { return $paused }
      [WandOverlay]::Hide()

      if ($mode -eq 'physical') {
        return @{
          ok = $false; reason = 'physical-mouse-forbidden'; strictNoRealMouse = $true
          note = '严格禁止动用真实鼠标；滚轮请用 mode:"auto"（窗口消息）'
        }
      }
      $targetHwnd = [long]$req.hwnd
      if ($targetHwnd -eq 0) {
        return @{
          ok = $false; reason = 'need-target-hwnd'; strictNoRealMouse = $true
          note = '必须提供目标窗口 hwnd；只按坐标滚动会滚到主人正在用的窗口'
        }
      }
      $target = [IntPtr]$targetHwnd
      if (-not [WandInput]::IsWindow($target)) { return @{ ok = $false; reason = 'target-hwnd-invalid'; hwnd = $targetHwnd } }
      $root = [WandInput]::RootOf($target)
      $h = [WandInput]::ChildAt($root, $x, $y)
      if ($h -eq [IntPtr]::Zero) { $h = $root }
      [WandInput]::PostMouseScroll($h, $x, $y, $delta)
      Show-StateAt 'vert' $x $y
      return @{ ok = $true; via = 'message-hwnd'; hwnd = [long]$h; target = [long]$root; delta = $delta; verified = $false; note = '已投递给指定窗口；不移动真实鼠标' }
    }
    'drag' {
      $x1 = [int]$req.x
      $y1 = [int]$req.y
      $x2 = [int]$req.toX
      $y2 = [int]$req.toY
      $mode = if ($req.mode) { [string]$req.mode } else { 'auto' }
      $duration = if ($req.durationMs) { [int]$req.durationMs } else { 400 }
      $dx = $x2 - $x1
      $dy = $y2 - $y1
      $dragState = if ([Math]::Abs($dx) -gt [Math]::Abs($dy) * 1.6) { 'horz' }
                   elseif ([Math]::Abs($dy) -gt [Math]::Abs($dx) * 1.6) { 'vert' }
                   elseif ($dx * $dy -gt 0) { 'dgn1' }
                   elseif ($dx * $dy -lt 0) { 'dgn2' }
                   else { 'move' }
      $paused = Get-PausedResult
      if ($null -ne $paused) { return $paused }
      [WandOverlay]::Hide()

      if ($mode -eq 'physical') {
        return @{
          ok = $false; reason = 'physical-mouse-forbidden'; strictNoRealMouse = $true
          note = '严格禁止动用真实鼠标；拖拽请用 mode:"auto"（窗口消息）'
        }
      }
      $targetHwnd = [long]$req.hwnd
      if ($targetHwnd -eq 0) {
        return @{
          ok = $false; reason = 'need-target-hwnd'; strictNoRealMouse = $true
          note = '必须提供目标窗口 hwnd；只按坐标拖拽会拖到主人正在用的窗口'
        }
      }
      $target = [IntPtr]$targetHwnd
      if (-not [WandInput]::IsWindow($target)) { return @{ ok = $false; reason = 'target-hwnd-invalid'; hwnd = $targetHwnd } }
      $root = [WandInput]::RootOf($target)
      $h = [WandInput]::ChildAt($root, $x1, $y1)
      if ($h -eq [IntPtr]::Zero) { $h = $root }
      [WandInput]::PostMouseDrag($h, $x1, $y1, $x2, $y2, [Math]::Max(8, [int]($duration / 20)))
      Show-StateAt $dragState $x2 $y2
      return @{ ok = $true; via = 'message-hwnd'; hwnd = [long]$h; target = [long]$root; verified = $false; note = '已投递给指定窗口；不移动真实鼠标' }
    }
    'capture' {
      $path = [string]$req.path
      if ([string]::IsNullOrWhiteSpace($path)) { throw 'path required' }
      $wasVisible = [WandOverlay]::VisibleNow()
      if ($wasVisible) { [WandOverlay]::Hide() }
      try {
        $dir = [System.IO.Path]::GetDirectoryName($path)
        if (-not [string]::IsNullOrWhiteSpace($dir)) { [System.IO.Directory]::CreateDirectory($dir) | Out-Null }
        if ($req.rect) {
          if ($req.rect -is [string]) {
            $parts = $req.rect -split ','
            $x = [int]$parts[0]; $y = [int]$parts[1]; $w = [int]$parts[2]; $h = [int]$parts[3]
          } else {
            $x = [int]$req.rect.x; $y = [int]$req.rect.y; $w = [int]$req.rect.w; $h = [int]$req.rect.h
          }
          [WandInput]::CapturePng($path, $x, $y, $w, $h) | Out-Null
        } else {
          [WandInput]::CapturePng($path, 0, 0, 0, 0) | Out-Null
        }
      } finally {
        if ($wasVisible -and [WandOverlay]::HasLast) {
          [WandOverlay]::ShowAt([WandOverlay]::LastX, [WandOverlay]::LastY)
        }
      }
      return @{ ok = $true; path = $path }
    }
    'overlayShot' {
      $path = [string]$req.path
      if ([string]::IsNullOrWhiteSpace($path)) { throw 'path required' }
      $dir = [System.IO.Path]::GetDirectoryName($path)
      if (-not [string]::IsNullOrWhiteSpace($dir)) { [System.IO.Directory]::CreateDirectory($dir) | Out-Null }
      $s = 0
      if ($null -ne $req.size) { $s = [int]$req.size }
      if ($s -le 0) { $s = $script:cursorSize }
      [WandInput]::CapturePng($path, [WandOverlay]::LastX, [WandOverlay]::LastY, $s, $s) | Out-Null
      return @{ ok = $true; path = $path; x = [WandOverlay]::LastX; y = [WandOverlay]::LastY; size = $s }
    }
    'shutdown' {
      [WandOverlay]::Stop()
      [WandInput]::ConfigureHuman($false, 3000, 12)
      [WandInput]::StopHotkey()
      return @{ ok = $true }
    }
    default { throw "unknown command: $cmd" }
  }
}

function Load-OverlayAssets($dir, $overridesObj) {
  $ovDict = New-Object 'System.Collections.Generic.Dictionary[string,string]'
  $fcDict = New-Object 'System.Collections.Generic.Dictionary[string,int]'
  $ivDict = New-Object 'System.Collections.Generic.Dictionary[string,int]'

  $readMetaInto = {
    param([string]$metaDir, [string]$onlyState)
    $metaFile = Join-Path $metaDir 'meta.json'
    if (-not (Test-Path $metaFile)) { return }
    try {
      $meta = [IO.File]::ReadAllText($metaFile, [Text.Encoding]::UTF8) | ConvertFrom-Json
      if ($null -ne $meta.states) {
        foreach ($prop in $meta.states.PSObject.Properties) {
          $k = [string]$prop.Name
          if ($onlyState -and $k -ne $onlyState) { continue }
          $v = $prop.Value
          if ($null -ne $v.frames) { $fcDict[$k] = [int]$v.frames }
          if ($null -ne $v.intervalMs) { $ivDict[$k] = [int]$v.intervalMs }
        }
      }
    } catch { }
  }

  & $readMetaInto $dir $null

  if ($null -ne $overridesObj) {
    $props = if ($overridesObj -is [hashtable]) { $overridesObj.GetEnumerator() } else { $overridesObj.PSObject.Properties }
    foreach ($p in $props) {
      $k = if ($overridesObj -is [hashtable]) { [string]$p.Key } else { [string]$p.Name }
      $val = [string]$p.Value
      if ($val -and (Test-Path $val)) {
        $ovDict[$k] = $val
        $ovParent = [System.IO.Path]::GetDirectoryName($val)
        if ($ovParent) { & $readMetaInto $ovParent $k }
      }
    }
  }

  [WandOverlay]::ConfigureStylesWithOverrides($dir, $ovDict, $fcDict, $ivDict)
}

# ---------------------------------------------------------------- main

$assetDir = if ($env:AZURE_WAND_CURSOR_DIR -and (Test-Path $env:AZURE_WAND_CURSOR_DIR)) { $env:AZURE_WAND_CURSOR_DIR } else { Join-Path $PSScriptRoot 'assets\cursors' }
$initOverrides = $null
if ($env:AZURE_WAND_CURSOR_OVERRIDES) {
  try { $initOverrides = $env:AZURE_WAND_CURSOR_OVERRIDES | ConvertFrom-Json } catch { }
}
try {
  Load-OverlayAssets $assetDir $initOverrides
  [WandOverlay]::SetStyle($script:cursorStyle)
  [WandOverlay]::SetMode($script:cursorMode, $script:cursorHoldMs)
  [WandOverlay]::SetSize($script:cursorSize)
} catch { }

[WandInput]::StartHotkey()
$ready = @{
  event = 'ready'
  pid = $PID
  uia = $script:uia
  hotkey = 'Ctrl+Alt+Q'
  version = '0.2.0'
}
[Console]::Out.WriteLine((ConvertTo-Json $ready -Compress))
[Console]::Out.Flush()

while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  if ([string]::IsNullOrWhiteSpace($line)) { continue }
  $id = $null
  try {
    $req = $line | ConvertFrom-Json
    $id = $req.id
    $result = Invoke-Request $req
    if ($result -is [hashtable]) {
      $result['cursorState'] = if ([WandInput]::Paused) { 'unavailiable' } else { $script:cursorStyle }
    }
    $resp = @{ id = $id; ok = $true; result = $result }
  } catch {
    $resp = @{ id = $id; ok = $false; error = $_.Exception.Message }
  }
  [Console]::Out.WriteLine((ConvertTo-Json $resp -Compress -Depth 16))
  [Console]::Out.Flush()
  if ($req.cmd -eq 'shutdown') { break }
}


