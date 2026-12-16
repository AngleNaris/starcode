param([string]$ManifestPath, [string]$Executable, [string]$OutputDirectory)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
if ([Threading.Thread]::CurrentThread.GetApartmentState() -ne 'STA' -or ![Environment]::UserInteractive) {
    throw 'STARCODE_WPF_DESKTOP_REQUIRED'
}
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, WindowsBase, System.Drawing
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class DesktopAudit {
    [StructLayout(LayoutKind.Sequential)] public struct Point { public int x, y; }
    [StructLayout(LayoutKind.Sequential)] public struct Rect { public int left, top, right, bottom; }
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hwnd);
    [DllImport("user32.dll")] public static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
    [DllImport("user32.dll")] public static extern int GetDpiForWindow(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool GetClientRect(IntPtr hwnd, out Rect rect);
    [DllImport("user32.dll")] static extern bool ClientToScreen(IntPtr hwnd, ref Point point);
    [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(Point point);
    [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr hwnd, int mode);
    public static int[] Client(IntPtr hwnd) {
        Rect r;
        Point p = new Point();
        if (hwnd == IntPtr.Zero || GetForegroundWindow() != hwnd ||
            !GetClientRect(hwnd, out r) || !ClientToScreen(hwnd, ref p) ||
            r.right < 2 || r.bottom < 2 || r.right > 8192 || r.bottom > 8192 ||
            r.right * r.bottom > 16000000) throw new Exception("Invalid window");
        int x = p.x, y = p.y;
        for (int i=0; i<r.right; i+=16) for (int j=0; j<r.bottom; j+=16) {
            p.x=x+i; p.y=y+j;
            if (GetAncestor(WindowFromPoint(p),2) != hwnd) throw new Exception("Occluded client");
        }
        return new int[]{ x, y, r.right, r.bottom };
    }
}
'@
if ([DesktopAudit]::SetThreadDpiAwarenessContext([IntPtr](-4)) -eq [IntPtr]::Zero) { throw 'DPI awareness unavailable' }
$bytes = [IO.File]::ReadAllBytes($ManifestPath)
function Get-BytesDigest([byte[]]$Data) {
    $algorithm = [Security.Cryptography.SHA256]::Create()
    try { return [BitConverter]::ToString($algorithm.ComputeHash($Data)).Replace('-', '').ToLowerInvariant() }
    finally { $algorithm.Dispose() }
}
$hash = Get-BytesDigest $bytes
if ($hash -cne $env:STARCODE_MANIFEST_SHA256 -or (Get-BytesDigest ([IO.File]::ReadAllBytes($Executable))) -cne $env:STARCODE_EXE_SHA256) { throw 'Input changed' }
$assembly = [IO.Path]::ChangeExtension($Executable, '.dll')
$assemblyHash = 'absent'
if ([IO.File]::Exists($assembly)) { $assemblyHash = Get-BytesDigest ([IO.File]::ReadAllBytes($assembly)) }
if ($assemblyHash -cne $env:STARCODE_DLL_SHA256) { throw 'Assembly changed' }
$manifest = [Text.Encoding]::UTF8.GetString($bytes) | ConvertFrom-Json
$start = New-Object Diagnostics.ProcessStartInfo
$start.FileName = $Executable
$start.UseShellExecute = $false
$start.WorkingDirectory = [IO.Path]::GetDirectoryName($Executable)
$app = [Diagnostics.Process]::Start($start)

function Get-OwnedWindow {
    if ($app.HasExited) { throw 'Application exited' }
    $handle = [DesktopAudit]::GetForegroundWindow()
    $window = [Windows.Automation.AutomationElement]::FromHandle($handle)
    if ($window.Current.ProcessId -ne $app.Id) { throw "WPF foreground required (app $($app.Id), main handle $($app.MainWindowHandle))" }
    if ($window.Current.FrameworkId -ne 'WPF') { throw "Unexpected UIA provider $($window.Current.FrameworkId)" }
    return $window
}

function Find-Control($window, $id) {
    $condition = New-Object Windows.Automation.PropertyCondition([Windows.Automation.AutomationElement]::AutomationIdProperty, $id)
    $matchesFound = $window.FindAll([Windows.Automation.TreeScope]::Subtree, $condition)
    if ($matchesFound.Count -ne 1) { throw "Expected unique AutomationId $id" }
    $control = $matchesFound[0]
    if ($control.Current.ProcessId -ne $app.Id -or $control.Current.IsOffscreen -or !$control.Current.IsEnabled) { throw "Unavailable $id" }
    return $control
}

function Get-Surface($window, $id) {
    if ($id -ceq 'window') { return $window }
    if ($id -ceq 'dialog' -and $window.GetCurrentPattern([Windows.Automation.WindowPattern]::Pattern).Current.IsModal) { return $window }
    return Find-Control $window $id
}

function Test-Contained($element, $parent) {
    for ($n=0; $element -and $n -lt 64; $n++) {
        if ([Windows.Automation.Automation]::Compare($element,$parent)) { return $true }
        $element = [Windows.Automation.TreeWalker]::RawViewWalker.GetParent($element)
    }
    return $false
}

function Assert-Visible($control, $rect) {
    $b = $control.Current.BoundingRectangle
    if ($b.Width -lt 1 -or $b.Height -lt 1 -or $b.Left -lt $rect[0] -or $b.Top -lt $rect[1] -or $b.Right -gt ($rect[0]+$rect[2]) -or $b.Bottom -gt ($rect[1]+$rect[3])) { throw 'Control overflow' }
    $point = New-Object Windows.Point(($b.Left+$b.Width/2),($b.Top+$b.Height/2))
    $hit = [Windows.Automation.AutomationElement]::FromPoint($point)
    if (!(Test-Contained $hit $control)) { throw 'Control occluded' }
    return @{ x=($b.Left-$rect[0]); y=($b.Top-$rect[1]); width=$b.Width; height=$b.Height }
}

function Wait-Control($id) {
    for ($i=0;$i -lt 80;$i++) {
        try { return Find-Control (Get-OwnedWindow) $id }
        catch { if ($app.HasExited -or $i -eq 79) { throw }; Start-Sleep -Milliseconds 100 }
    }
}

function Test-ExpectedState($state) {
    $window = Get-OwnedWindow
    $condition = New-Object Windows.Automation.PropertyCondition([Windows.Automation.AutomationElement]::AutomationIdProperty, $state.primary)
    $primary = $window.FindFirst([Windows.Automation.TreeScope]::Subtree, $condition)
    if (!$primary -or $primary.Current.IsOffscreen -or !$primary.Current.IsEnabled -or $primary.Current.Name -cne $state.name) { return $false }
    $focus = [Windows.Automation.AutomationElement]::FocusedElement
    if (!$focus -or $focus.Current.AutomationId -cne $state.focus) { return $false }
    try { $surface = Get-Surface $window $state.surface }
    catch { return $false }
    return $surface -and (Test-Contained $focus $surface) -and (Test-Contained $primary $surface)
}

$null = $app.WaitForInputIdle(10000)
for ($n=0; $n -lt 80; $n++) {
    $app.Refresh()
    if ($app.MainWindowHandle -ne [IntPtr]::Zero) { break }
    Start-Sleep -Milliseconds 100
}
if ($app.MainWindowHandle -eq [IntPtr]::Zero) { throw 'WPF main window missing' }
$null = [DesktopAudit]::SetForegroundWindow($app.MainWindowHandle)
if ([DesktopAudit]::GetForegroundWindow() -ne $app.MainWindowHandle) {
    [Windows.Automation.AutomationElement]::FromHandle($app.MainWindowHandle).SetFocus()
}
$rows = @()
foreach ($state in $manifest.states) {
    $actions = @()
    foreach ($action in $state.actions) {
        $target = Wait-Control $action.id
        if ($actions.Count -eq 0 -and (Test-ExpectedState $state)) { throw 'Expected state already present before interaction' }
        $null = Assert-Visible $target ([DesktopAudit]::Client([DesktopAudit]::GetForegroundWindow()))
        switch -CaseSensitive ($action.type) {
            'invoke' { $target.GetCurrentPattern([Windows.Automation.InvokePattern]::Pattern).Invoke() }
            'toggle' { $target.GetCurrentPattern([Windows.Automation.TogglePattern]::Pattern).Toggle() }
            'select' { $target.GetCurrentPattern([Windows.Automation.SelectionItemPattern]::Pattern).Select() }
            default { throw 'Unsupported UIA action' }
        }
        $actions += @{id=$action.id;type=$action.type}
        Start-Sleep -Milliseconds 200
    }
    $null = Wait-Control $state.primary
    # A mounted element can precede a binding update or focus transfer.
    for ($attempt=0; $attempt -lt 40; $attempt++) {
        if (Test-ExpectedState $state) { break }
        Start-Sleep -Milliseconds 100
    }
    Start-Sleep -Milliseconds 200
    $window = Get-OwnedWindow
    $hwnd = [IntPtr]$window.Current.NativeWindowHandle
    $rect = [DesktopAudit]::Client($hwnd)
    $dpi = [DesktopAudit]::GetDpiForWindow($hwnd)
    $focus = Find-Control $window $state.focus
    $primary = Find-Control $window $state.primary
    $surface = Get-Surface $window $state.surface
    if (!$focus.Current.HasKeyboardFocus -or !(Test-Contained $primary $surface) -or !(Test-Contained $focus $surface)) { throw 'Focus or hierarchy mismatch' }
    $null = $primary.GetCurrentPattern([Windows.Automation.InvokePattern]::Pattern)
    if ($primary.Current.Name -cne $state.name) { throw 'Primary action name mismatch' }
    if ($dpi -ne $state.dpi) { throw "DPI mismatch: actual $dpi, expected $($state.dpi)" }
    $focusBounds = Assert-Visible $focus $rect
    $primaryBounds = Assert-Visible $primary $rect
    if (![Windows.Automation.Automation]::Compare($surface,$window)) { $null = Assert-Visible $surface $rect }
    $imagePath = Join-Path $OutputDirectory ($rows.Count.ToString()+'.png')
    $bitmap = New-Object Drawing.Bitmap($rect[2],$rect[3])
    try {
        $graphics = [Drawing.Graphics]::FromImage($bitmap)
        try { $graphics.CopyFromScreen($rect[0],$rect[1],0,0,$bitmap.Size) } finally { $graphics.Dispose() }
        if (([DesktopAudit]::Client($hwnd) -join ',') -ne ($rect -join ',')) { throw 'Window moved' }
        $bitmap.Save($imagePath,[Drawing.Imaging.ImageFormat]::Png)
    } finally { $bitmap.Dispose() }
    $rows += @{
        component=$state.component; state=$state.state; kind=$state.kind; actions=$actions
        focus=$focus.Current.AutomationId; primary=$primary.Current.AutomationId; name=$primary.Current.Name
        focusBounds=$focusBounds; primaryBounds=$primaryBounds; ownerPid=$window.Current.ProcessId
        surface=$state.surface; surfaceId=$surface.Current.AutomationId; dpi=$dpi; hwnd=$hwnd.ToInt64()
        viewport=@{width=$rect[2];height=$rect[3]}
        sha256=(Get-BytesDigest ([IO.File]::ReadAllBytes($imagePath)))
    }
}
# The supervisor owns and reaps the entire job, including the application.
[Console]::WriteLine((@{
    schemaVersion=1; adapter='wpf'; runId=$env:STARCODE_EXECUTION_RUN_ID; executorId=$env:STARCODE_EXECUTOR_ID
    pid=$app.Id; manifestSha256=$hash; executableSha256=$env:STARCODE_EXE_SHA256; assemblySha256=$assemblyHash; states=$rows
} | ConvertTo-Json -Depth 8 -Compress))
