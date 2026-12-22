$ErrorActionPreference = "Stop"
Set-Location (Split-Path $PSScriptRoot -Parent)
function Step($name, [scriptblock]$cmd) {
  Write-Host "==> $name" -ForegroundColor Cyan
  & $cmd
  if ($LASTEXITCODE -ne 0) { Write-Host "FAILED: $name (exit $LASTEXITCODE)" -ForegroundColor Red; exit $LASTEXITCODE }
}
if (-not (Test-Path node_modules)) { Write-Host "node_modules missing: run scripts\setup.ps1 first" -ForegroundColor Red; exit 1 }
Step "TypeScript (core, cli, mcp, desktop main)" { npx tsc -p tsconfig.json }
Step "Renderer typecheck" { npx tsc -p tsconfig.renderer.json }
Step "Renderer bundle (vite)" { npx vite build --logLevel warn }
Step "Studio plugin" { node dist/tools/build-plugin.js }
Write-Host "Build OK" -ForegroundColor Green
