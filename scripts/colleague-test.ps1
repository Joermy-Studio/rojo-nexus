param([Parameter(Mandatory = $true)][string]$Invite)
$ErrorActionPreference = "Stop"

function Find-Exe {
  $candidates = @(
    (Join-Path $PSScriptRoot "..\Rojo Nexus.exe"),
    (Join-Path $PSScriptRoot "Rojo Nexus.exe"),
    (Join-Path $env:LOCALAPPDATA "Programs\Rojo Nexus\Rojo Nexus.exe")
  )
  foreach ($c in $candidates) { if (Test-Path $c) { return (Resolve-Path $c).Path } }
  return $null
}
function Find-Script([string]$exe) {
  $base = Split-Path $exe -Parent
  $s = Join-Path $base "resources\app\dist\tools\twopc-test.js"
  if (Test-Path $s) { return $s }
  return $null
}

$exe = Find-Exe
if (-not $exe) { throw "Rojo Nexus not found. Install RojoNexus-Setup.exe or unpack RojoNexus-Portable first." }
$script = Find-Script $exe
if (-not $script) { throw "Test script not found next to $exe (resources\app\dist\tools\twopc-test.js)." }
Write-Host "Using $exe" -ForegroundColor Cyan
$env:ELECTRON_RUN_AS_NODE = "1"
& $exe $script join $Invite
$code = $LASTEXITCODE
Remove-Item Env:ELECTRON_RUN_AS_NODE
if ($code -eq 0) { Write-Host "`nALL TESTS PASSED" -ForegroundColor Green } else { Write-Host "`nSOME TESTS FAILED (see report above)" -ForegroundColor Red }
exit $code
