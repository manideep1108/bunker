# Bunker on Windows: start, stop and open the app, which runs in a WSL system of its own (see README.md here).
#
#   bunker.ps1 open              start it if needed, then open the app in your browser, already signed in
#   bunker.ps1 tray              show its icon in the system tray, which turns it on and off (open does this too)
#   bunker.ps1 stop              stop it, and every model it has loaded
#   bunker.ps1 share <folder>    let Bunker use one Windows folder
#   bunker.ps1 status | restart | logs | build | link | setup [part] | backup | restore <file>
param(
  [Parameter(Position = 0)][string]$Command = "open",
  [Parameter(Position = 1, ValueFromRemainingArguments = $true)][string[]]$Rest = @()
)
$ErrorActionPreference = "Stop"
$env:WSL_UTF8 = "1"
$Distro = if ($env:BUNKER_DISTRO) { $env:BUNKER_DISTRO } else { "Bunker" }
$Launcher = "/home/bunker/Bunker/bunker/bin/bunker"

function Invoke-Bunker { & wsl.exe -d $Distro --exec $Launcher @args }

function Test-Running { "$(Invoke-Bunker status)" -like "Bunker is running*" }

function Start-Bunker {
  if (Test-Running) { return }
  Write-Host "Starting Bunker..."
  # Windows ends a WSL system soon after the last program started from Windows leaves it, whatever still runs
  # inside. This hidden one stays for as long as Bunker does.
  Start-Process -FilePath "wsl.exe" -ArgumentList "-d", $Distro, "--exec", $Launcher, "hold" -WindowStyle Hidden
  for ($i = 0; $i -lt 60; $i++) {
    Start-Sleep -Milliseconds 1000
    & curl.exe -s -o NUL -m 2 "http://127.0.0.1:4096/api/info"
    if ($LASTEXITCODE -eq 0) { return }
  }
  Invoke-Bunker status
  throw "Bunker did not start. Its log: bunker.ps1 logs"
}

# A second one closes itself at once, so this is safe to call when the icon is already there.
function Show-Tray {
  Start-Process powershell.exe -WindowStyle Hidden -ArgumentList `
    "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", "`"$PSScriptRoot\tray.ps1`""
}

switch ($Command) {
  "open" {
    Show-Tray
    Start-Bunker
    $link = "$(Invoke-Bunker link)".Trim()
    if ($link -notmatch '^http://127\.0\.0\.1:\d+/#pair=[\w-]+$') { throw "No sign-in link came back. Try: bunker.ps1 status" }
    Start-Process $link
  }
  "start" { Start-Bunker; Invoke-Bunker status }
  "tray" { Show-Tray }
  "restart" { Invoke-Bunker stop; Start-Bunker; Invoke-Bunker status }
  "share" {
    if ($Rest.Count -ne 1) { throw "Give one folder: bunker.ps1 share D:\Papers" }
    $folder = (Resolve-Path -LiteralPath $Rest[0]).ProviderPath.TrimEnd("\")
    if (-not (Test-Path -LiteralPath $folder -PathType Container)) { throw "That is not a folder." }
    if ($folder -match '^\w:$') { throw "Share a folder, not a whole drive." }
    # Runs as root, so it is this folder's copy that runs and not the one inside, which Bunker's agents could change.
    $script = (Get-Content -Raw -LiteralPath "$PSScriptRoot\share.sh") -replace "`r", ""
    $script | & wsl.exe -d $Distro -u root --exec sh -s -- $folder (Split-Path $folder -Leaf)
  }
  default { Invoke-Bunker $Command @Rest }
}
if ($LASTEXITCODE) { exit $LASTEXITCODE }
