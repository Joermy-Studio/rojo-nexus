# Build

## Requirements
- Windows 10/11 x64, Node.js ≥ 22.13 (tested: Node 24.21.0, npm 11.19.0). No admin rights needed.
- Optional: `rojo` CLI (builds the `.rbxm` plugin variant; the `.rbxmx` is always built), Luau CLI for `luau-compile` syntax checks.

## Commands
| Script | What it does |
|---|---|
| `scripts\setup.ps1` | Checks Node, `npm ci`, then build. |
| `scripts\build.ps1` | `tsc` (core/cli/mcp/main) → renderer typecheck → `vite build` → Studio plugin (`plugin\RojoNexusStudioPlugin.rbxmx` + `.rbxm`). |
| `scripts\test.ps1 [-E2E] [-Stress]` | Unit + integration + security; `-E2E` adds the real Cloudflare tunnel test, `-Stress` the 1k/5k/10k file suite. |
| `scripts\dev.ps1` | Build and run the desktop app from the checkout. |
| `scripts\package.ps1` | Build + electron-builder → `release\RojoNexus-Setup.exe`, `release\RojoNexus-Portable\`, plugin files, docs. |

npm equivalents: `npm run build`, `npm test`, `npm run test:e2e`, `npm run test:stress`, `npm run package`.

## Notes
- npm ≥ 11 blocks install scripts by default; `package.json` → `allowScripts` approves exactly `electron`, `esbuild`, `electron-winstaller`.
- `asar` is disabled so the MCP server and hook can be started by Claude Code with the app's own runtime (`ELECTRON_RUN_AS_NODE=1`).
- The build is not code-signed (no paid certificate). SmartScreen shows "Windows protected your PC" → **More info → Run anyway**.
- Lockfile: `package-lock.json` pins all versions.
