<#
Turns this Windows device into a Wallport display for the signed-in user:
Microsoft Edge opens the Wallport display page (/display on the address you
give) full screen at every sign-in, and the
screen and device stay awake on mains power.

    powershell -ExecutionPolicy Bypass -File windows-kiosk.ps1 -Url https://wallport.example/
    powershell -ExecutionPolicy Bypass -File windows-kiosk.ps1 -Remove

Edge's own kiosk mode (--kiosk) is deliberately not used: it runs InPrivate and
forgets the display's identity at every restart, so the display would have to be
paired again each time. An app window with its own profile keeps it.
#>
param(
  [string]$Url,
  [switch]$Remove
)

$ErrorActionPreference = 'Stop'
$name = 'Wallport display'
$shortcut = Join-Path ([Environment]::GetFolderPath('Startup')) "$name.lnk"
$profileDir = Join-Path $env:LOCALAPPDATA 'Wallport\EdgeProfile'

if ($Remove) {
  if (Test-Path $shortcut) { Remove-Item $shortcut }
  Write-Host "Removed the start-up shortcut. The pairing is kept in $profileDir; delete that folder to forget it."
  Write-Host 'Sleep settings were left as they are (Settings > System > Power).'
  exit 0
}

if (-not $Url) { throw 'Pass the Wallport address, for example: -Url https://wallport.example/' }
$parsed = [Uri]$Url
if (-not $parsed.IsAbsoluteUri -or $parsed.Scheme -notin 'http', 'https') { throw "Not a web address: $Url" }
# The display page is /display on the server, whatever path was given.
$display = $parsed.GetLeftPart([UriPartial]::Authority) + '/display'

$edge = @(
  "${env:ProgramFiles(x86)}\Microsoft\Edge\Application\msedge.exe",
  "$env:ProgramFiles\Microsoft\Edge\Application\msedge.exe"
) | Where-Object { Test-Path $_ } | Select-Object -First 1
if (-not $edge) { throw 'Microsoft Edge was not found.' }

$arguments = @(
  "--app=`"$display`"",
  '--start-fullscreen',
  "--user-data-dir=`"$profileDir`"",
  '--no-first-run',
  '--no-default-browser-check',
  '--disable-pinch',
  '--overscroll-history-navigation=0',
  '--disable-features=Translate'
) -join ' '

$shell = New-Object -ComObject WScript.Shell
$link = $shell.CreateShortcut($shortcut)
$link.TargetPath = $edge
$link.Arguments = $arguments
$link.Description = 'Shows Wallport full screen'
$link.Save()

# Never blank the screen or sleep while on mains power.
powercfg /change monitor-timeout-ac 0 | Out-Null
powercfg /change standby-timeout-ac 0 | Out-Null
powercfg /change hibernate-timeout-ac 0 | Out-Null

Write-Host "Wallport will open full screen at sign-in: $shortcut"
Write-Host 'Starting it now. To leave full screen, press Alt+F4.'
Start-Process -FilePath $edge -ArgumentList $arguments
