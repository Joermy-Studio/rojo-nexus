$ErrorActionPreference = "Stop"
$repo = Split-Path $PSScriptRoot -Parent
Set-Location $repo
& (Join-Path $PSScriptRoot "build.ps1")
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
$env:CSC_IDENTITY_AUTO_DISCOVERY = "false"
npx electron-builder --win nsis dir --publish never
if ($LASTEXITCODE -ne 0) { Write-Host "electron-builder failed" -ForegroundColor Red; exit $LASTEXITCODE }
$rel = Join-Path $repo "release"
$portable = Join-Path $rel "RojoNexus-Portable"
if (Test-Path (Join-Path $rel "win-unpacked")) {
  if (Test-Path $portable) { Remove-Item $portable -Recurse -Force }
  Copy-Item (Join-Path $rel "win-unpacked") $portable -Recurse
  Copy-Item (Join-Path $repo "scripts\colleague-test.ps1") $portable
  Copy-Item (Join-Path $repo "scripts\host-test.ps1") $portable
}
Copy-Item (Join-Path $repo "plugin\RojoNexusStudioPlugin.rbxmx") $rel -Force
if (Test-Path (Join-Path $repo "plugin\RojoNexusStudioPlugin.rbxm")) { Copy-Item (Join-Path $repo "plugin\RojoNexusStudioPlugin.rbxm") $rel -Force }
foreach ($d in "README.md", "QUICKSTART.md", "TROUBLESHOOTING.md") { if (Test-Path $d) { Copy-Item $d $rel -Force } }
Get-ChildItem $rel | Select-Object Name, Length | Format-Table -AutoSize
