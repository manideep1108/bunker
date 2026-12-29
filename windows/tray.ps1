# Bunker's icon in the system tray: shows whether Bunker is on, opens it, and turns it on and off.
# bunker.ps1 starts it with the app. Closing the icon leaves Bunker as it is.
$ErrorActionPreference = "Stop"
Add-Type -AssemblyName System.Windows.Forms, System.Drawing, System.Net.Http

$first = $false
$mutex = New-Object System.Threading.Mutex($true, "Local\BunkerTray", [ref]$first)
if (-not $first) { exit }

$script:web = New-Object System.Net.Http.HttpClient
$script:web.Timeout = [TimeSpan]::FromSeconds(3)
$script:probe = $null
$script:on = $false
# What was asked for and is still under way: the running bunker.ps1, and what to say meanwhile and if it fails.
$script:task = $null
$script:doing = ""
$script:failed = ""

# The app's own icon, with a dot for the state.
function New-StateIcon([string]$Dot) {
  $image = New-Object System.Drawing.Bitmap 32, 32
  $draw = [System.Drawing.Graphics]::FromImage($image)
  $draw.SmoothingMode = "AntiAlias"
  $draw.FillRectangle((New-Object System.Drawing.SolidBrush ([System.Drawing.ColorTranslator]::FromHtml("#0b0b0c"))), 0, 0, 32, 32)
  $light = [System.Drawing.ColorTranslator]::FromHtml("#f5f5f4")
  $pen = New-Object System.Drawing.Pen $light, 3
  $draw.DrawArc($pen, 7, 5, 18, 20, 180, 180)
  $draw.DrawLine($pen, 7, 15, 7, 23)
  $draw.DrawLine($pen, 25, 15, 25, 23)
  $draw.DrawLine($pen, 4, 23, 28, 23)
  $draw.FillEllipse((New-Object System.Drawing.SolidBrush ([System.Drawing.ColorTranslator]::FromHtml($Dot))), 18, 18, 13, 13)
  $draw.Dispose()
  [System.Drawing.Icon]::FromHandle($image.GetHicon())
}
$icons = @{ on = New-StateIcon "#22c55e"; off = New-StateIcon "#8a8a8a"; busy = New-StateIcon "#f59e0b" }

function Start-Task([string]$Command, [string]$Doing, [string]$Failed) {
  if ($script:task) { return }
  $script:doing = $Doing
  $script:failed = $Failed
  $script:task = Start-Process powershell.exe -WindowStyle Hidden -PassThru -ArgumentList `
    "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", "`"$PSScriptRoot\bunker.ps1`"", $Command
  # Without this, Windows forgets the exit code of a program started this way.
  $null = $script:task.Handle
  Show-State
}

function Show-State {
  $busy = $null -ne $script:task
  $state = if ($busy) { "busy" } elseif ($script:on) { "on" } else { "off" }
  $text = if ($busy) { $script:doing } elseif ($script:on) { "Bunker is on" } else { "Bunker is off" }
  if ($tray.Text -eq $text) { return }
  $tray.Icon = $icons[$state]
  $tray.Text = $text
  $title.Text = $text
  $open.Enabled = -not $busy
  $turnOn.Enabled = -not $busy -and -not $script:on
  $turnOff.Enabled = -not $busy -and $script:on
}

# Asks Bunker's own address and not WSL: asking WSL would start the Linux system again after it was turned off.
function Update-State {
  if ($script:task -and $script:task.HasExited) {
    $bad = $script:task.ExitCode -ne 0
    $script:task = $null
    $script:probe = $null
    if ($bad) { $tray.ShowBalloonTip(8000, "Bunker", $script:failed, "Warning") }
  }
  if ($script:probe -and $script:probe.IsCompleted) {
    $script:on = $script:probe.Status -eq "RanToCompletion"
    if ($script:on) { $script:probe.Result.Dispose() }
    $script:probe = $null
    Show-State
  }
  if (-not $script:probe) { $script:probe = $script:web.GetAsync("http://127.0.0.1:4096/api/info") }
}

$openBunker = { Start-Task "open" "Bunker is opening..." "Bunker did not open. Run Bunker.cmd to see why." }
$menu = New-Object System.Windows.Forms.ContextMenuStrip
$title = $menu.Items.Add("Checking...")
$title.Enabled = $false
$null = $menu.Items.Add("-")
$open = $menu.Items.Add("Open Bunker", $null, $openBunker)
$turnOn = $menu.Items.Add("Turn on", $null, {
  Start-Task "start" "Bunker is starting..." "Bunker did not start. Run Bunker.cmd to see why."
})
$turnOff = $menu.Items.Add("Turn off (frees the graphics card)", $null, {
  Start-Task "stop" "Bunker is stopping..." "Bunker did not stop. Try again in a moment."
})
$null = $menu.Items.Add("-")
$quit = $menu.Items.Add("Close this icon", $null, { [System.Windows.Forms.Application]::Exit() })

$tray = New-Object System.Windows.Forms.NotifyIcon
$tray.Icon = $icons.off
$tray.Text = "Checking..."
$tray.ContextMenuStrip = $menu
$tray.add_MouseDoubleClick($openBunker)
$tray.Visible = $true

$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 1000
$timer.add_Tick({ Update-State })
$timer.Start()
Update-State

[System.Windows.Forms.Application]::Run()

$tray.Visible = $false
$tray.Dispose()
$mutex.ReleaseMutex()
