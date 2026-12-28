param([long]$WindowHandle)
$ErrorActionPreference = 'Stop'
Add-Type -ReferencedAssemblies System.Drawing -TypeDefinition @'
using System;
using System.Drawing;
using System.Runtime.InteropServices;
public static class WorkspaceFrame {
  struct Rect { public int L,T,R,B; }
  [DllImport("user32.dll")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr w, out Rect r);
  [DllImport("user32.dll")] static extern bool GetClientRect(IntPtr w, out Rect r);
  [DllImport("user32.dll")] static extern bool ClientToScreen(IntPtr w, ref Point p);
  [DllImport("user32.dll")] static extern bool PrintWindow(IntPtr w, IntPtr dc, uint flags);
  [DllImport("user32.dll")] static extern IntPtr SendMessageTimeout(IntPtr w, uint message, IntPtr wp,
    IntPtr lp, uint flags, uint timeout, out IntPtr result);
  [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr w, int attr, out Rect r, int size);
  static void Check(Bitmap image, int x, int y, string side) {
    if ((image.GetPixel(x,y).ToArgb() & 0xffffff) == 0)
      throw new Exception("Black " + side + " seam at " + x + "," + y);
  }
  static void ResizeHandle(IntPtr w, int x, int y, int expected) {
    IntPtr result;
    var point = new IntPtr((y << 16) | (x & 65535));
    if (SendMessageTimeout(w, 0x84, IntPtr.Zero, point, 2, 1500, out result) == IntPtr.Zero ||
        result.ToInt32() != expected) throw new Exception("WM_NCHITTEST failed for resize edge " + expected);
  }
  public static string Probe(IntPtr w) {
    Rect window, frame, client;
    Point origin = new Point();
    if (SetThreadDpiAwarenessContext(new IntPtr(-4)) == IntPtr.Zero || !GetWindowRect(w,out window)
        || !GetClientRect(w,out client) || !ClientToScreen(w,ref origin)
        || DwmGetWindowAttribute(w,9,out frame,16) != 0) throw new Exception("Cannot measure workspace");
    int left = origin.X-window.L, top = origin.Y-window.T;
    int x = left+client.R/2, y = top+client.B/2;
    // Hit-test the middle of each resize grip. At fractional scaling the last
    // visible pixel can already belong to the client rather than the grip.
    ResizeHandle(w, window.L+left/2, window.T+y, 10); // HTLEFT
    ResizeHandle(w, window.R-1-(window.R-origin.X-client.R)/2, window.T+y, 11); // HTRIGHT
    ResizeHandle(w, window.L+x, window.B-1-(window.B-origin.Y-client.B)/2, 15); // HTBOTTOM
    using (var image = new Bitmap(window.R-window.L,window.B-window.T)) {
      using (var g = Graphics.FromImage(image)) {
        var dc = g.GetHdc();
        try { if (!PrintWindow(w,dc,2)) throw new Exception("PrintWindow failed"); }
        finally { g.ReleaseHdc(dc); }
      }
      if (image.GetPixel(x,y).R < 220) throw new Exception("Missing light fixture");
      // Skip invisible resize margins and the outermost DWM pixel; include the first client pixel.
      for (int i=frame.L-window.L+1; i<=left; i++) Check(image,i,y,"left");
      for (int i=frame.R-window.L-2; i>=left+client.R-1; i--) Check(image,i,y,"right");
      for (int i=frame.B-window.T-2; i>=top+client.B-1; i--) Check(image,x,i,"bottom");
      return "No black seams at " + client.R + "x" + client.B;
    }
  }
}
'@
[WorkspaceFrame]::Probe([IntPtr]$WindowHandle)
