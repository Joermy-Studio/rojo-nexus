# Known issues and limits

## Not verified yet (needs people / a second PC)
| Item | Why open | How to verify |
|---|---|---|
| Installed plugin running inside Roblox Studio end-to-end (HTTP to the app, widget, pairing) | Roblox shows a one-time "allow HTTP to 127.0.0.1" prompt that only a person can accept; Studio must be restarted to load a new local plugin. The plugin's Apply/Tree logic did run in real Studio (11/11), and all files compile with luau-compile. | docs/STUDIO_TEST_PROTOCOL.md steps 1–17 |
| Team Create replication between two Studios (writer → observer) | Needs two Studio sessions on two accounts/PCs | Protocol steps 3–6, 14 |
| Direct P2P route between two real home networks (v5) | v5 is built but installed on neither PC yet. Tested with host and joiner on one PC over the public DHT and in a local testnet. | Install v5 on both PCs, send one new address code; the joiner's **Network → Direct P2P** must show `connected`. |
| Two physical PCs over a real tunnel | Colleague not available today. Verified on one PC: two separate processes through a real Cloudflare quick tunnel (see TEST_RESULTS.md). | `host-test.ps1` + `colleague-test.ps1` |

## Design limits
- **Quick tunnels:** no uptime guarantee; each tunnel restart gives a new address. Up to v4 clients need the address code; since v5 they connect directly over P2P or read the new address from the DHT record. Since v5.1 the host replaces a tunnel whose address stopped answering and retries failed starts without giving up (see "Added: tunnel watchdog"). Cloudflare may rate-limit quick tunnel creation; the watchdog then keeps retrying every 60 s.
- **Direct P2P (v5):** fails when both networks prevent UDP holepunching (symmetric NAT / CGNAT on both sides) or UDP is blocked; then the tunnel is used. Depends on the public HyperDHT bootstrap nodes. Windows may ask for firewall access on first listen (not observed).
- **Studio writes during Collaborative Editing:** the plugin writes `Source` through `ScriptEditorService:UpdateSourceAsync`; it assumes Team Create's collaborative editing replicates `Source` to other Studios. A Studio-side change is only exported to files after it appears in `Script.Source` of the writer's Studio.
- **Scripts inside Models, Tools, Parts or UI objects** stay Roblox-native and are not turned into files (only scripts reachable through Folders/scripts under mapped roots).
- **Rojo format subset:** `$path`, nested `$className` nodes, `*.server/*.client/*.lua(u)`, `init.*`. Not supported: `.meta.json` properties, `.model.json`, `.rbxm(x)` models, JSON/TXT/CSV data modules, `$properties`, `globIgnorePaths`, `emitLegacyScripts=false`.
- **Overlapping sync tools:** Rojo serve, Roblox Script Sync and Nexus must not manage the same scripts. Nexus cannot detect them reliably and asks for a one-time confirmation per project.
- **Locks** cannot stop an editor from writing a file locally; the host rejects the commit and the edit stays local as "blocked" until the lock is released.
- **Rename detection** pairs delete+create with identical content inside one debounce batch; a rename combined with an edit becomes delete+create (history shows two operations).
- **Live hot reload** of running playtest code is not provided (writes pause during playtests).
- **Host transfer** is manual (start hosting a synced copy as a new project, send new invites). No automatic failover by design (avoids split brain).
- **Claude Code context:** synced changes do not refresh a model's already loaded context; the generated CLAUDE.md tells agents to re-read files before editing.
- **MCP Studio operations** run only through the current Studio writer; an agent on an observer PC gets a clear refusal.
- **Same-user malware** can read local tokens (agent/admin) and DPAPI secrets of that Windows user.
- **No code signing** (no paid certificate): SmartScreen warning on first start.

## Performance (measured, see TEST_RESULTS.md)
- Small edits: ~180–280 ms from save to the other PC (localhost and real tunnel).
- Bulk imports are bounded by one durable commit per file on the host (fsync of blob + WAL): 10k files took 148 s to ingest and 91 s to download on the test machine. Batched commits / diffs are a later optimisation.
- Right after a 10k-file import a single small change took 5.6 s (queue still draining); at 1k/5k files it was 164/185 ms.
- A client that joins within seconds of a fresh tunnel start may need up to ~25 s while Cloudflare's edge propagates the new hostname (seen once in 4 runs).

## Fixed: Studio writes stayed paused after a playtest (2026-12-02)
- Writes pause while Play runs and for 15 s after the last play-mode heartbeat (`PLAYTEST_HOLD_MS`). The pause ended only by the clock: no event started a reconcile, so files saved during Play stayed out of Studio until the next unrelated event (`appliedRevision` stood still, `pendingCommands: 0`). Seen in real use (DEAD SECTOR). Workaround until the fixed build is installed: `node dist/cli/main.js call studio.pause '{"paused":false}'` at least 15 s after Play stops.
- Fix in `src/core/studio/bridge.ts`: every play-mode heartbeat re-arms a timer (`armPlaytestEnd`); when it fires, status is emitted and a reconcile runs. Tests: `tests/unit/bridge-playtest.test.ts` (fake timers) and the extended playtest case in `tests/integration/app.test.ts`; both fail without the fix. Not yet verified in real Studio; the running app needs a new package and a restart (new tunnel address).
- Shipped in package v4 (`release/RojoNexus-Setup-v4.exe`), installed on the host 2026-12-03. Real Studio, two playtests: each stop logged `playtest ended; studio writes resume` (23:01:08Z and 23:03:48Z, 2026-12-02 UTC); afterwards `appliedRevision` = `headRevision` = 372, `pendingCommands` 0. A file saved during a real Play was not observed (head stayed at 372).

## Added: direct P2P route and auto address (2026-12-03, package v5)
- Host modes `quick` (Cloudflare + P2P, default) and `p2p` (P2P only). Joiners try the local P2P forwarder first, then the tunnel URL; a working route is kept.
- The host publishes its current tunnel URL as an encrypted record in the DHT (on every new URL and every 10 min). Joiners look it up every 15 s while disconnected and every 10 min while connected.
- Stale-record guard: invites and address codes carry `urlTs` (host time of that URL); a record replaces the stored URL only when its `ts` is newer. Without it, an old record could have replaced a freshly pasted working address every 10 min.
- Switch off with `"p2p": false` in `%APPDATA%\RojoNexus\settings.json`. Tests and measurements: TEST_RESULTS.md, run 2026-12-03.

## Added: tunnel watchdog (2026-12-03, package v5.1)
- Problem seen in real use: cloudflared kept running while its quick-tunnel address no longer answered, so the host never noticed; a restart that failed once was never tried again. Both needed a manual app restart.
- `src/core/tunnel.ts`: while the tunnel runs, the host checks its own address (`GET <url>/health`, 10 s timeout, must answer 200 with `rojo-nexus`) every 30 s. After 3 failed checks in a row it kills cloudflared (`recycles` + 1) and starts a new one. A healthy check resets the counters.
- Failed starts, a missing URL after 60 s and an exited cloudflared are retried without giving up: 4, 8, 16, 32 s, then every 60 s. `stop()` ends the retries.
- `src/core/app.ts`: if setting up the tunnel throws (e.g. cloudflared missing), the whole setup is retried every 60 s while hosting in quick mode.
- The new address goes into the DHT record as before, so v5+ joiners need no action. `tunnel_expired` is now a warning that says the tunnel restarts by itself (`src/desktop/renderer/lib/derive.ts`).
- Tests: `tests/unit/tunnel-watchdog.test.ts` (5) with `tests/fake-cloudflared.cjs`; see TEST_RESULTS.md, run 2026-12-03 (tunnel watchdog). Not yet observed against a real dead Cloudflare address.

## Fixed: watchdog replacement loop (2026-12-17, package v5.2)
- Seen in the host log (`%APPDATA%\RojoNexus\logs\nexus.log`): 556 cloudflared replacements since 2026-12-01; on 2026-12-16 from 13:35 every new tunnel was replaced after 90 s, for hours, so the address changed every ~2 min and the user restarted the tunnel by hand.
- Cause, measured 2026-12-17 with a real quick tunnel: Cloudflare routes a new `*.trycloudflare.com` hostname after about 40 s (HTTP 530 before), the Windows resolver after about 62 s. The v5.1 watchdog counted failures from the first check (30 s) and replaced cloudflared after 3 (90 s). On slow days every new hostname took longer, so every replacement produced the next unrouted hostname: an endless loop. Every replacement also requested a new quick tunnel, which led to Cloudflare refusals (cloudflared exit code 1 every 60 s).
- Second bug: a failed start reported the stale watchdog message (`public address did not answer 3 checks in a row`) instead of cloudflared's own error, because `lastError` was not reset per start. The real cause of the exit-code-1 loop was therefore never logged.
- Fix (`src/core/tunnel.ts`): a tunnel that never answered is not replaced before `startupGraceMs` (5 min); after it answered once, 4 failed checks (2 min) are needed; before replacing, `probeOnline()` (HTTPS by IP to 1.1.1.1 and 8.8.8.8) must succeed, so an internet outage keeps the address. `lastError` is reset per start and holds cloudflared's last `ERR` line; after a 429 the next attempt waits 10 min. Status shows `lastRecycleReason`.
- `src/core/app.ts`: hosting no longer waits up to 45 s for the new address; the reachability check runs in the background (180 s) for the log.
- `src/core/p2p.ts`: after standby (30 s timer late by more than 90 s) the host re-announces on the DHT and republishes the address record at once.
- `src/core/studio/bridge.ts`: `dispose()` now clears the pending status timer; before, it could read the closed client DB 50 ms later and throw an uncaught `database is not open` (seen once in the test run).
- Network page: texts no longer tell the host to send a new address code after a restart; shows "Last answered" and "Self-replacements".
- Only the host needs v5.2 for the tunnel fix. Joiners on v5+ keep their P2P key and need no new code.

## Fixed: Studio refuses 127.0.0.1 (2026-12-17, package v5.4)
- Seen 2026-12-17 after a Studio restart: Connect did nothing; widget `Desktop app not reachable`, `Start Rojo Nexus. (0 Request to …`. The plugin had worked until 2026-12-16 (last `became studio writer`).
- `HttpService:RequestAsync` to `http://127.0.0.1:38766/health` from Studio (MCP `execute_luau`, Edit) returns `Request to private/reserved IP addresses is not allowed`; `[::1]` the same. That context also has its own "Assistant HTTP allowlist", so it is not identical to a plugin, but the plugin message starts with the same words. DevForum reports the same error fixed by using `localhost` instead of `127.0.0.1`.
- Fix: plugin base URL `http://localhost:<port>` (`studio-plugin/src/Http.luau`); the local API accepts Host `localhost` already and now also listens on `::1` (`src/core/local-api.ts`), in case Studio resolves `localhost` to IPv6 first.
- Studio loads the changed plugin only after a restart.

## Fixed: Studio plugin gave up after one failed connect (2026-12-17, package v5.3)
- Seen after installing v5.2: Studio showed `Desktop app not reachable` / `Start Rojo Nexus. (0 Request to …` and stayed disconnected although the app ran again.
- Cause (`studio-plugin/src/init.server.luau`): auto-connect ran exactly once, 3 s after the plugin loaded; a failed `connect()` (app not running, app restarting for an update) was never retried. Only the Connect button helped.
- Fix: a loop checks `GET /health` every 5 s while not connected (unless the user pressed Disconnect, `nexus_autoconnect` = false) and connects once the app answers; ends on `plugin.Unloading`.
- Studio does not reload a changed local plugin while it runs: after the update, click Connect once or restart Studio. From then on reconnects are automatic.

## Fixed teardown error
- "database is not open" after `stop()` had three causes (host presence timer, queued engine work, test harness); all fixed. Not seen in the last 3 full runs.
