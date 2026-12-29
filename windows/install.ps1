# Sets Bunker up on Windows 11 with an NVIDIA card. Safe to run again: what is there already is skipped.
#
#   powershell -ExecutionPolicy Bypass -File windows\install.ps1 [-Location D:\BunkerWSL] [-Share D:\Bunker\Files]
#
# It makes a WSL system called Bunker (Ubuntu 24.04) that holds the app, its engines and its models, and touches no
# other WSL system. To remove everything again, conversations and models included: wsl --unregister Bunker
param(
  [string]$Location = "$env:LOCALAPPDATA\BunkerWSL",
  [string]$Share = "$env:USERPROFILE\Documents\Bunker",
  [string]$Repository = "https://github.com/manideep1108/bunker.git",
  [string]$Branch = "windows-nvidia"
)
$ErrorActionPreference = "Stop"
$env:WSL_UTF8 = "1"
$Distro = "Bunker"
$Source = Split-Path $PSScriptRoot -Parent

function Invoke-Step([string]$What, [scriptblock]$Run) {
  Write-Host "`n== $What"
  & $Run
  if ($LASTEXITCODE) { throw "$What failed (exit code $LASTEXITCODE)." }
}

if (-not (Get-Command nvidia-smi.exe -ErrorAction SilentlyContinue)) { throw "No NVIDIA driver was found. Install it from nvidia.com first." }
& wsl.exe --version | Out-Null
if ($LASTEXITCODE) { throw "WSL is not installed. Run 'wsl --install --no-distribution' as administrator, restart Windows, then run this again." }

$existing = @(& wsl.exe --list --quiet | ForEach-Object { $_.Trim() })
if ($existing -notcontains $Distro) {
  Invoke-Step "Making the WSL system in $Location" { wsl.exe --install Ubuntu-24.04 --name $Distro --location $Location --no-launch }
}
# The Windows drives are not mounted in there, so the script goes in as text. Git may have given it Windows line ends.
Invoke-Step "Installing the system's own tools" {
  $script = (Get-Content -Raw -LiteralPath "$Source\windows\provision.sh") -replace "`r", ""
  $encoded = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($script))
  wsl.exe -d $Distro -u root --exec bash -c "echo $encoded | base64 -d | sh"
}
# wsl.conf is read when the system starts.
Invoke-Step "Restarting the WSL system" { wsl.exe --terminate $Distro }
Invoke-Step "Fetching Bunker" {
  wsl.exe -d $Distro --cd /home/bunker --exec bash -c "mkdir -p Bunker && { [ -d Bunker/bunker/.git ] || git clone --depth 1 --branch '$Branch' '$Repository' Bunker/bunker; }"
}
Invoke-Step "Installing packages" { wsl.exe -d $Distro --cd /home/bunker/Bunker/bunker --exec bun install --frozen-lockfile }
Invoke-Step "Installing the engines, and the picture and speech models (about 13 GB)" { wsl.exe -d $Distro --cd /home/bunker/Bunker/bunker --exec bin/bunker-setup all }
Invoke-Step "Building the app" { wsl.exe -d $Distro --cd /home/bunker/Bunker/bunker --exec bin/bunker build }

New-Item -ItemType Directory -Force -Path $Share | Out-Null
& "$PSScriptRoot\bunker.ps1" share $Share

Write-Host "`nDone. Double-click windows\Bunker.cmd to start Bunker, then get a chat model under Models."
