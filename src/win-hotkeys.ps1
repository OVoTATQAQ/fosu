param(
  [int]$ParentPid = 0,
  [string]$BindingsB64 = ""
)

[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName System.Windows.Forms

$csharp = @"
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Windows.Forms;

public sealed class FosuHotkeyWindow : NativeWindow, IDisposable {
    private const int WM_HOTKEY = 0x0312;

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool RegisterHotKey(IntPtr hWnd, int id, uint fsModifiers, uint vk);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool UnregisterHotKey(IntPtr hWnd, int id);

    private struct Binding {
        public int Id;
        public string ActionId;
        public string Label;
        public string Action;
        public double Delta;
        public uint Modifiers;
        public uint Vk;
    }

    private readonly Dictionary<int, Binding> _bindings = new Dictionary<int, Binding>();
    private readonly List<int> _registeredIds = new List<int>();
    private readonly List<string> _okList = new List<string>();
    private readonly List<string> _failList = new List<string>();
    private readonly Timer _parentWatch;

    private static string Esc(string s) {
        if (s == null) return "";
        return s.Replace("\\", "\\\\").Replace("\"", "\\\"");
    }

    public FosuHotkeyWindow(int parentPid) {
        CreateParams cp = new CreateParams();
        cp.Caption = "fosu_global_hotkeys";
        CreateHandle(cp);

        if (parentPid > 0) {
            _parentWatch = new Timer();
            _parentWatch.Interval = 2000;
            _parentWatch.Tick += (s, e) => {
                try {
                    var p = Process.GetProcessById(parentPid);
                    if (p.HasExited) Application.Exit();
                } catch {
                    Application.Exit();
                }
            };
            _parentWatch.Start();
        }
    }

    public void AddBinding(int id, string actionId, string label, string action, double delta, uint modifiers, uint vk) {
        var b = new Binding {
            Id = id,
            ActionId = actionId,
            Label = label,
            Action = action,
            Delta = delta,
            Modifiers = modifiers,
            Vk = vk
        };
        _bindings[id] = b;
        if (RegisterHotKey(this.Handle, id, modifiers, vk)) {
            _registeredIds.Add(id);
            _okList.Add("\"" + Esc(label) + "\"");
        } else {
            _failList.Add("\"" + Esc(label) + "\"");
        }
    }

    public void EmitReady() {
        Console.Out.WriteLine(
            "{\"type\":\"ready\",\"registered\":[" + string.Join(",", _okList) +
            "],\"failed\":[" + string.Join(",", _failList) + "]}"
        );
        Console.Out.Flush();
    }

    protected override void WndProc(ref Message m) {
        if (m.Msg == WM_HOTKEY) {
            int id = m.WParam.ToInt32();
            Binding b;
            if (_bindings.TryGetValue(id, out b)) {
                string deltaStr = b.Delta.ToString(CultureInfo.InvariantCulture);
                Console.Out.WriteLine(
                    "{\"type\":\"hotkey\",\"id\":" + b.Id +
                    ",\"actionId\":\"" + Esc(b.ActionId) +
                    "\",\"action\":\"" + Esc(b.Action) +
                    "\",\"delta\":" + deltaStr +
                    ",\"label\":\"" + Esc(b.Label) + "\"}"
                );
                Console.Out.Flush();
            }
        }
        base.WndProc(ref m);
    }

    public void Dispose() {
        if (_parentWatch != null) {
            _parentWatch.Stop();
            _parentWatch.Dispose();
        }
        foreach (int id in _registeredIds) {
            UnregisterHotKey(this.Handle, id);
        }
        _registeredIds.Clear();
        if (this.Handle != IntPtr.Zero) {
            DestroyHandle();
        }
    }
}
"@

Add-Type -TypeDefinition $csharp -ReferencedAssemblies System.Windows.Forms

$win = New-Object FosuHotkeyWindow($ParentPid)
try {
  if ($BindingsB64) {
    $json = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($BindingsB64))
    $parsed = ConvertFrom-Json -InputObject $json
    if ($parsed -is [System.Array]) { $items = $parsed } else { $items = @($parsed) }
    foreach ($b in $items) {
      if ($null -eq $b) { continue }
      $win.AddBinding(
        [int]$b.id,
        [string]$b.actionId,
        [string]$b.label,
        [string]$b.action,
        [double]$b.delta,
        [uint32]$b.modifiers,
        [uint32]$b.vk
      )
    }
  }
  $win.EmitReady()
  [System.Windows.Forms.Application]::Run()
} finally {
  $win.Dispose()
}
