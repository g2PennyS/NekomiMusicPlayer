# 把无边框窗口的系统强调色边框改成指定颜色。
# Windows 11 会给聚焦窗口画一圈 #0078D4 蓝边，深色播放器上非常显眼。
# Electron 没有对应 API，这里直接调 DwmSetWindowAttribute。
#
# 用法：powershell.exe -NoProfile -ExecutionPolicy Bypass -File win-border.ps1 <HWND> <COLORREF>
# COLORREF 为 0x00BBGGRR；传入 none（0xFFFFFFFE）表示去掉边框。
param(
  [int64]$Hwnd,
  [string]$Color
)

try {
  Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class AnpBorder {
  [DllImport("dwmapi.dll")]
  public static extern int DwmSetWindowAttribute(IntPtr hwnd, int attr, ref int value, int size);
}
'@ -ErrorAction SilentlyContinue

  $value = if ($Color -eq 'none') { -2 } else { [int]$Color }
  $result = [AnpBorder]::DwmSetWindowAttribute([IntPtr]$Hwnd, 34, [ref]$value, 4)
  if ($result -ne 0) { exit 1 }
  exit 0
} catch {
  exit 1
}
