param([switch]$Lan)
$ErrorActionPreference = "Stop"
$candidates = @(
  (Join-Path $PSScriptRoot "..\Rojo Nexus.exe"),
  (Join-Path $PSScriptRoot "Rojo Nexus.exe"),
  (Join-Path $env:LOCALAPPDATA "Programs\Rojo Nexus\Rojo Nexus.exe")
)
$exe = $null
foreach ($c in $candidates) { if (Test-Path $c) { $exe = (Resolve-Path $c).Path; break } }
$script = $null
if ($exe) { $script = Join-Path (Split-Path $exe -Parent) "resources\app\dist\tools\twopc-test.js" }
if ($exe -and (Test-Path $script)) {
  $env:ELECTRON_RUN_AS_NODE = "1"
  if ($Lan) { $env:NEXUS_TEST_NETWORK = "lan" }
  & $exe $script host
} else {
  $repo = Split-Path $PSScriptRoot -Parent
  $dev = Join-Path $repo "dist\tools\twopc-test.js"
  if (-not (Test-Path $dev)) { throw "Rojo Nexus not found and no development build at $dev" }
  if ($Lan) { $env:NEXUS_TEST_NETWORK = "lan" }
  node $dev host
}
exit $LASTEXITCODE
