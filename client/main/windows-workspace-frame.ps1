# Only repair the non-client gap on a restored Windows 10 workspace.
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class WorkspaceFrame {
    [StructLayout(LayoutKind.Sequential)] struct Rect { public int Left, Top, Right, Bottom; }
    [StructLayout(LayoutKind.Sequential)] struct Margins { public int Left, Right, Top, Bottom; }
    [DllImport("user32.dll")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
    [DllImport("user32.dll")] static extern bool IsZoomed(IntPtr h);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll")] static extern bool GetClientRect(IntPtr h, out Rect rect);
    [DllImport("user32.dll")] static extern int MapWindowPoints(IntPtr from, IntPtr to, ref Rect rect, uint count);
    [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr h, int attr, out Rect rect, int size);
    [DllImport("dwmapi.dll")] static extern int DwmExtendFrameIntoClientArea(IntPtr h, ref Margins margins);

    public static string Sync(IntPtr h, uint owner) {
        uint pid;
        Rect frame, client;
        SetThreadDpiAwarenessContext(new IntPtr(-4)); // Per-monitor v2
        if (GetWindowThreadProcessId(h, out pid) == 0 || pid != owner ||
            !IsWindowVisible(h) || IsZoomed(h) || IsIconic(h) ||
            !GetClientRect(h, out client) || DwmGetWindowAttribute(h, 9, out frame, 16) != 0) return "skip";
        MapWindowPoints(h, IntPtr.Zero, ref client, 2);
        // DWMWA_EXTENDED_FRAME_BOUNDS excludes the invisible resize handles.
        // The first visible pixel belongs to the system rim. Leave it and the
        // custom title bar alone, covering only additional non-client pixels.
        Margins gap = new Margins {
            Left = Math.Max(0, client.Left - frame.Left - 1),
            Right = Math.Max(0, frame.Right - client.Right - 1),
            Bottom = Math.Max(0, frame.Bottom - client.Bottom - 1)
        };
        if (gap.Left + gap.Right + gap.Bottom == 0) return "aligned";
        if (Math.Max(gap.Bottom, Math.Max(gap.Left, gap.Right)) > 8 || IsZoomed(h) || IsIconic(h)) return "skip";
        return DwmExtendFrameIntoClientArea(h, ref gap) == 0 ? "extended" : "unavailable";
    }
}
'@
[WorkspaceFrame]::Sync([IntPtr][long]$env:SODUWORK_FRAME_HWND, [uint32]$env:SODUWORK_FRAME_PID)
