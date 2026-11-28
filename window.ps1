param([ValidateSet("state", "restore", "minimize")][string]$Action = "state")

Add-Type @'
using System; using System.Runtime.InteropServices; using System.Text;
public static class NotabilityWindow {
  delegate bool EnumProc(IntPtr h, IntPtr p);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc f, IntPtr p);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  public static IntPtr Find(uint[] pids) {
    IntPtr found = IntPtr.Zero;
    EnumWindows((h, p) => {
      uint pid; GetWindowThreadProcessId(h, out pid);
      if (Array.IndexOf(pids, pid) < 0 || !IsWindowVisible(h)) return true;
      var sb = new StringBuilder(256); GetWindowText(h, sb, 256);
      if (sb.ToString().EndsWith("Notability")) { found = h; return false; }
      return true;
    }, IntPtr.Zero);
    return found;
  }
}
'@

$handle = [NotabilityWindow]::Find([uint32[]](Get-Process Notability -ErrorAction Stop).Id)
if ($handle -eq [IntPtr]::Zero) { "none"; exit }
switch ($Action) {
  "restore" { [void][NotabilityWindow]::ShowWindow($handle, 4) }
  "minimize" { [void][NotabilityWindow]::ShowWindow($handle, 7) }
}
if ([NotabilityWindow]::IsIconic($handle)) { "minimized" } else { "shown" }
