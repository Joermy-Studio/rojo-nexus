$ErrorActionPreference = "Stop"
Set-Location (Split-Path $PSScriptRoot -Parent)
$node = Get-Command node -ErrorAction SilentlyContinue
if (-not $node) { Write-Host "Node.js 22.13+ is required: https://nodejs.org (LTS installer, no admin needed with the zip build)" -ForegroundColor Red; exit 1 }
$v = (node -p "process.versions.node").Split(".")
if ([int]$v[0] -lt 22 -or ([int]$v[0] -eq 22 -and [int]$v[1] -lt 13)) { Write-Host "Node $($v -join '.') is too old; need 22.13+ (node:sqlite)" -ForegroundColor Red; exit 1 }
Write-Host "Node $(node -v), npm $(npm -v)"
if (Test-Path package-lock.json) { npm ci } else { npm install }
if ($LASTEXITCODE -ne 0) { Write-Host "npm install failed" -ForegroundColor Red; exit 1 }
& (Join-Path $PSScriptRoot "build.ps1")
