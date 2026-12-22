param([switch]$E2E, [switch]$Stress)
$ErrorActionPreference = "Stop"
Set-Location (Split-Path $PSScriptRoot -Parent)
npx tsc -p tsconfig.json
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
$suites = @("tests/unit", "tests/integration", "tests/security")
if ($E2E) { $suites += "tests/e2e" }
if ($Stress) { $suites += "tests/performance" }
npx vitest run @suites
exit $LASTEXITCODE
