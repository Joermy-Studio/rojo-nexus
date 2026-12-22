# Test results

Test machine: AMD Ryzen 9 9900X (24 threads), 33 GB RAM, Windows 11 Pro 10.0.26200, Node 24.21.0, Electron 38.8.6, cloudflared 2026.11.2. Date: 2026-12-01.
Raw outputs: `test-results/final-run.txt`, `test-results/stress.json`, `test-results/tunnel-e2e.json`.

## Summary
| Kind | Where | Result | Real or simulated |
|---|---|---|---|
| Unit | `tests/unit/core.test.ts` | 23/23 | real code, no network |
| Integration (spec 24.2 sequence + dirs + loop) | `tests/integration/sync.test.ts` | 10/10 | real host + 2 clients, real WebSockets, real folders (localhost) |
| App level (host/join apps, join review, Studio bridge, control API, MCP stdio, hook) | `tests/integration/app.test.ts` | 7/7 | 2 real NexusApp instances; Studio side = **simulated plugin** (`tests/fakeplugin.ts`) over the real loopback HTTP API |
| Security + network failure | `tests/security/gateway.test.ts` | 10/10 | real gateway / loopback API, crafted malicious frames |
| Cloudflare end-to-end | `tests/e2e/tunnel.e2e.test.ts` | 1/1 | **real Quick Tunnel** over the internet |
| Stress | `tests/performance/stress.test.ts` | 7/7 | real, localhost transport |
| Two-process test via real tunnel | `src/tools/twopc-test.ts` (same script the colleague runs) | **13/13 on both sides** | two separate processes on one PC, remote side connected through the public `trycloudflare.com` URL |
| Studio API (Apply/Tree modules) | executed inside Roblox Studio via Studio MCP `execute_luau` | 11/11 | **real Roblox Studio**, place "Test" |
| Plugin syntax | `luau-compile --null` (Luau 0.748) | 4/4 files compile | real compiler |
| Desktop UI smoke | `NEXUS_SMOKE_DIR` mode, every sidebar page + screenshot | 15/15 pages, 0 console errors (dev build, dev build with live host session, packaged portable build) | real Electron |
| Packaged build | `release/RojoNexus-Portable` | app starts, MCP server answers `initialize` + 43 tools with the bundled runtime, twopc-test/CLI start | real |

Final run of unit + integration + security + e2e with the final code: **51/51 passed** (`test-results/final-run.txt`).

## Run 2026-12-02 (playtest pause fix)
| Kind | Result | Note |
|---|---|---|
| `npx tsc -p tsconfig.json --noEmit` | exit 0 | |
| Unit + integration + security (`npx vitest run tests/unit tests/integration tests/security`) | **53/53 passed**, 46 s | new: `tests/unit/bridge-playtest.test.ts`; `app.test.ts` playtest case now waits for the change after the 15 s window (17 s) |
| Same two tests without the fix | fail | unit: `expected "reconcile" to be called 1 times, but got 0 times`; integration: `timeout waiting for applied after playtest window` |
| `npm run build` | ok | dist, renderer, plugin rebuilt |
| Real Roblox Studio (installed v4 on the host, 2026-12-03) | timer path seen | two playtests; after each stop `nexus.log` shows `playtest ended; studio writes resume`; afterwards `appliedRevision` = `headRevision` = 372, `pendingCommands` 0. A file saved during a real Play was not observed. |

## Run 2026-12-03 (direct P2P route + auto address, package v5)
| Kind | Result | Note |
|---|---|---|
| `npx tsc -p tsconfig.json --noEmit` | exit 0 | |
| Unit + integration + security (`npx vitest run tests/unit tests/integration tests/security`) | **64/64 passed**, 51.8 s | new: `tests/unit/p2p.test.ts` (7), `tests/integration/p2p.test.ts` (4, local HyperDHT testnet from `hyperdht/testnet`); the auto-address case also checks that an older record is rejected |
| Packaged app (`release/win-unpacked`, Electron 38.8.6 / Node 22.22.0, `ELECTRON_RUN_AS_NODE=1`) | ok | loads `hyperdht` with its native modules; echo over P2P and address record round trip |
| Public HyperDHT, host and joiner on **one** PC, 2 runs (2026-12-03 17:32 local time) | host reachable 1597 / 1342 ms; first connect + echo 793 / 320 ms; record put / get 1327 / 1049 ms and 1184 / 1247 ms | not between two networks |
| `npm run package` | `release/RojoNexus-Setup-v5.exe`, 113,957,193 bytes, SHA-256 `c107eb1253335b235e7f755657c83bcb4a7e0ec528c848ef83782763da39ebfe` | v4 and v3 kept |

## Run 2026-12-03 (tunnel watchdog, package v5.1)
| Kind | Result | Note |
|---|---|---|
| `npx tsc --noEmit` | exit 0 | |
| `tests/unit/tunnel-watchdog.test.ts` | **5/5 passed** | fake cloudflared (`tests/fake-cloudflared.cjs`, plan of `ok` / `fail` / `silent` starts): failed start retried until a URL comes; dead URL replaced exactly once, then left alone; one failed check does not recycle; restart after a killed cloudflared with failed restarts; `stop()` ends retries |
| Same tests with the watchdog parts removed | fail | checked by mutating `src/core/tunnel.ts`; original file restored byte-identical |
| Unit + integration + security (`npx vitest run tests/unit tests/integration tests/security`) | **69/69 passed**, 54.2 s | |
| `npm run package` | `release/RojoNexus-Setup-v5.1.exe`, 113,958,739 bytes, SHA-256 `69d6ddc2f8d57833c2889ee04e7c6f7a0a6aad9ffddb87ca5f4e6527d75a3eee` | v5, v4, v3 kept. Watchdog code present in `release/win-unpacked/resources/app/dist/core/tunnel.js` and `app.js` (grep). The packaged app itself was not started in this run. |
| Installed on the host (`RojoNexus-Setup-v5.1.exe /S`, exit 0, 2026-12-03 23:49 local) | ok | hosting resumed at revision 541; `call status`: tunnel `running`, `lastHealthyAt` 22:50:00Z and 22:51:00Z (health check through the real `trycloudflare.com` address passes), `recycles` 0, P2P `listening`; Studio writer `appliedRevision` = `headRevision` = 541, `pendingCommands` 0 |
| Real Cloudflare address going dead | not observed | only simulated |

## Measured performance
| Metric | Value |
|---|---|
| Save → host commit (localhost, 20 samples) | min 178 / median 188 / max 191 ms (includes 120 ms debounce) |
| Save → file on other client (localhost) | min 178 / median 188 / max 191 ms |
| Save → file on remote client through real Cloudflare tunnel | 185, 186, 227, 234, 264 ms (final run); 230–276 ms (first run) |
| Round trip host → remote → host via tunnel (two-process test, 10 samples) | min 428 / median 437 / max 441 ms |
| Quick tunnel start (process start → registered URL) | 5.6–6.1 s; plus a reachability check of `/health` before invites are issued |
| 1,000 files: host ingest / client join / full scan / small change | 10.8 s / 11.4 s / 57 ms / 164 ms |
| 5,000 files | 96.1 s / 18.7 s / 303 ms / 185 ms |
| 10,000 files | 147.9 s / 91.4 s / 1.27 s / 5.6 s (small change measured right after the bulk import) |
| 100 rapid saves of one file | converged to the last content in 1.4 s, 11 revisions (debounce coalesces) |
| 2 clients × 50 new files concurrently | 3.0 s |
| 10 forced reconnects with edits in between | converged in 1.6 s, no lost edit |
| Memory (test process with host + 2 clients, 10k files) | 425 MB RSS |

## Bugs found by the tests and fixed
- Log redaction left the value of `Authorization: Bearer x` visible.
- Host presence timer kept running after `stop()` → "database is not open" crash on session stop.
- Engine could queue work after `stop()` (same crash, rare).
- Windows caches the early NXDOMAIN of a new tunnel hostname → Node could not connect for minutes; added direct-DNS fallback.
- Client DB fsync on every statement made sync 5–10× slower; client DB/blobs now use `synchronous=NORMAL` (host stays FULL).
- O(n²) during bulk changes (in-flight paths re-scanned on every commit, periodic full scan while busy). 10k ingest 334 s → 148 s.
- Clients connecting right after a tunnel start backed off to 30 s; tunnel is now announced only when `/health` answers, early backoff capped at 10 s (join 86 s → 0.4 s).

## Not tested (see KNOWN_ISSUES.md)
- The installed plugin inside Studio talking HTTP to the app (needs the Roblox permission click + Studio restart).
- Two Studio instances in Team Create (writer/observer replication).
- Two physical PCs (colleague run pending).
- Direct P2P between two real networks (NAT types, CGNAT), the Windows firewall prompt, and a multi-hour P2P run.
- Mid-snapshot abort of a join and multi-hour soak test were not run.

## Run 2026-12-17 (watchdog loop fix, package v5.2)

| Check | Result | Notes |
|---|---|---|
| Fresh real quick tunnel, probes every 5 s after registration | edge answers 530 until t+36 s, 200 from t+41 s; 1.1.1.1 resolves from t+10 s; Windows resolver ENOTFOUND until t+57 s, resolves at t+62 s | `cloudflared` from `%APPDATA%\RojoNexus\bin`, tiny local HTTP server, script in the session scratchpad |
| P2P route to the running host (same PC, public DHT) | DHT record lookup 2.2 s, returns the current tunnel URL; `GET /health` through the P2P forwarder 200 in 88 ms | host v5.1 running |
| `npx tsc -p tsconfig.json`, `npx tsc -p tsconfig.renderer.json` | exit 0 | |
| `npx vitest run tests/unit tests/integration tests/security` | **74/74 passed** (twice), first run had one unhandled `database is not open` from `StudioBridge.emitStatus` after dispose; fixed, not seen in the next run | new watchdog tests: grace before replacing, replacement after grace, no replacement while offline, real cloudflared error instead of stale message, 10 min wait after 429 |
| New watchdog against real Cloudflare (`QuickTunnel` from `dist`, 10 s checks, 130 s) | first check `not routed yet` (debug, no warning), `tunnel address answers` after 20.3 s, `recycles` 0, URL unchanged | |
| `npm run package` | `release/RojoNexus-Setup-v5.2.exe`, 113,960,242 bytes, SHA-256 `8ae352f98d08be68ac333040d5c02b90ebab102e35a35cff549a1f2c08ebc480` | v5.1 kept; old `win-unpacked` renamed to `win-unpacked-v5.1`. `startupGraceMs` present in `release/win-unpacked/resources/app/dist/core/tunnel.js` (grep) |
| Not tested | | slow-routing day against real Cloudflare (only in unit tests), standby re-announce (code path not run), P2P between two real home networks |
| v5.2 installed on the host (`/S`, exit 0, 2026-12-17 12:05Z) | ok | hosting resumed, tunnel `tunnel address answers` after 60.2 s, `recycles` 0 |

## Run 2026-12-17 (plugin auto-reconnect, package v5.3)

| Check | Result | Notes |
|---|---|---|
| StyLua parse of `studio-plugin/src/*.luau` | ok (4 files) | `luau-compile` not installed on this PC |
| `npm run package` | `release/RojoNexus-Setup-v5.3.exe`, 113,960,735 bytes, SHA-256 `7dbe0674103a81fae1392f32546a67414857a7b6d4255c0cda946ae15d7a608c` | old `win-unpacked` kept as `win-unpacked-v5.2` |
| Installed on the host (`/S`, exit 0, 12:09Z) | app writes the new plugin to `%LOCALAPPDATA%\Roblox\Plugins\RojoNexus.rbxmx` (log `studio plugin installed/updated`, `studioRunning: true`; file contains `pluginUnloaded`) | the open Studio keeps the old plugin until Connect or a Studio restart |
| Reconnect after an app restart with the new plugin in real Studio | not tested yet | |

## Run 2026-12-17 (plugin uses localhost, package v5.4)

| Check | Result | Notes |
|---|---|---|
| Studio `execute_luau`: `RequestAsync` to `127.0.0.1` / `[::1]` | `Request to private/reserved IP addresses is not allowed` | to `localhost` in that context: `domain localhost:38766 is not in the Assistant HTTP allowlist` (MCP sandbox, not the plugin) |
| `npx vitest run tests/unit tests/integration tests/security` | 74/74 passed | |
| `npm run package` | `release/RojoNexus-Setup-v5.4.exe`, 113,961,372 bytes, SHA-256 `65a77c200aef9acc2c6f73334920462ef11a4dab0e4096f6af6ee5f8c64745d3` | old `win-unpacked` kept as `win-unpacked-v5.3` |
| Installed on the host (`/S`, exit 0) | plugin file contains `http://localhost`; `GET http://localhost:38766/health` 200; `[::1]:38766` answers (403 for Host `[::1]`, as designed) | |
| Plugin connects from real Studio via `localhost` (after Studio restart) | **ok**: `studio.status` connected, role `writer`, lease generation 26, applied = head = 2621, 0 pending, 0 conflicts | 2026-12-17 |

