# Rojo Nexus — Architecture

## Components

```
        direct P2P (HyperDHT, v5) + Cloudflare Quick Tunnel (wss)   optional: LAN / VPN / manual URL
                                   │
 ┌──────────── Host PC ────────────┼──────────────┐      ┌──────────── Client PC ───────────┐
 │ Desktop app (Electron main)      ▼              │      │ Desktop app (Electron main)       │
 │  ├ HostServer  (public gateway, /nexus only) ◄──┼──────┼─ SyncEngine (WebSocket client)    │
 │  │   └ HostStore (SQLite host.db + blobs)       │      │   └ ClientStore (client.db+blobs) │
 │  ├ SyncEngine  ── ws://127.0.0.1 ──► HostServer │      │  ├ StudioBridge                   │
 │  ├ StudioBridge                                 │      │  └ LocalApi 127.0.0.1:38766       │
 │  └ LocalApi 127.0.0.1:38766                     │      │        ▲            ▲             │
 │        ▲            ▲                           │      │   Studio plugin   MCP server      │
 │  Studio plugin   MCP server (Claude Code)       │      │   (observer)      (Claude Code)   │
 └─────────────────────────────────────────────────┘      └───────────────────────────────────┘
                 both Studios are in the same Team Create place
```

| Component | Code | Role |
|---|---|---|
| HostStore | `src/core/host/store.ts`, `schema.ts` | Authoritative project state: entries, global revision, operation log, conflicts, locks, tasks, messages, Studio writer lease, snapshots, audit. SQLite (`node:sqlite`, WAL, `synchronous=FULL`) + content-addressed blob store. |
| HostServer | `src/core/host/server.ts` | Public WebSocket gateway at `/nexus` (+ `/health`). Handshake, auth, ordering, broadcast, catch-up streaming with backpressure, rate limits. |
| SyncEngine | `src/core/client/engine.ts` | Per-folder client. Watcher + periodic scan, proposals, applying committed changes, conflicts, offline queue, guard, join review. The host's own folder uses the same engine over a loopback socket. |
| Connection | `src/core/client/connection.ts` | WebSocket client: host-key pinning, token auth, heartbeat, exponential backoff with jitter, DNS fallback. |
| StudioBridge | `src/core/studio/bridge.ts`, `mapping.ts` | Desktop side of the Studio live bridge: pairing, place link, writer lease, 3-way Studio⇄files reconciliation, command queue. |
| Studio plugin | `studio-plugin/src/*.luau` | Real Studio plugin: toolbar + dock widget, long-poll to 127.0.0.1, applies commands with `ScriptEditorService:UpdateSourceAsync`, reports Studio edits, DataModel manifest. |
| LocalApi | `src/core/local-api.ts` | Loopback HTTP for the plugin (`/plugin/*`) and local tools (`/control/call`, agent/admin tokens). Never tunneled. |
| NexusApp | `src/core/app.ts` | Orchestrator for desktop and CLI: settings, projects, host/join, invites, tunnel, restore, diagnostics, control methods. |
| Tunnel | `src/core/tunnel.ts`, `netdns.ts` | cloudflared download (checksum + Authenticode), Quick Tunnel lifecycle, URL from process output, restart, orphan cleanup. |
| P2P (v5) | `src/core/p2p.ts` | Direct route over the public HyperDHT: `P2PHost` listens under a per-project key (random seed in the SecretStore), pipes streams to the host server and publishes the encrypted address record; `P2PForwarder` gives joiners a local `ws://127.0.0.1:<port>/nexus`; `sealAddress` / `openAddress`. Joiners try the forwarder first, then the tunnel URL (`clientAddresses()`, `autoAddress()` in `app.ts`). |
| MCP server | `src/mcp/server.ts` | stdio MCP server (official SDK), 43 tools, forwards to LocalApi with agent token. |
| Hook | `src/hooks/pretooluse.ts` | Optional Claude Code PreToolUse hook: blocks edits of foreign-locked files; fail-open. |
| Desktop | `src/desktop/main/*`, `src/desktop/renderer/*` | Electron main (tray, notifications, IPC allowlist) and React UI. |
| CLI | `src/cli/main.ts` | Headless host/join, control calls, setup commands. |

## Data flow of one change

1. Editor/Claude saves `src/server/Wave.server.luau` on PC B.
2. B's watcher marks the path dirty; after 120 ms debounce (max 1 s) the engine reads + hashes it.
3. Disk hash ≠ shadow hash → `CHANGE_PROPOSAL {kind FILE_MODIFY, baseHash, baseRevision, contentHash, content}`. The op is persisted in the outbox first.
4. Host validates path, role, lock, hash; compares `baseHash` with the current entry:
   - equal → commit revision N+1 in one transaction (entry, op log, op result).
   - different → three-way merge (base blob, proposal, current). Clean → commit merged. Not clean → conflict record, `CHANGE_REJECTED`.
5. Host broadcasts `CHANGE_COMMITTED` (with content) to every caught-up client.
6. Each client applies revision N+1 in order. It only writes if the local file is clean (disk == shadow); unsynced local edits are never overwritten.
7. The Studio writer's bridge sees the new committed state and queues an `upsert` command; the plugin applies it and confirms; Team Create replicates it to the other Studio.

## Sync states (never conflated)

| State | Where visible |
|---|---|
| only local | `sync.dirty` / `inflight`, file state `local_pending` |
| saved on host | host revision (`sync.headRevision`) |
| arrived on other PC | developer `ackedRevision` (PRESENCE) |
| applied in Studio | `studio.appliedRevision` |

## Loop prevention
Shadow table (base reflected on disk) is updated before each write; the watcher event then sees disk == shadow → nothing to propose. Operation ids are unique and idempotent on the host (`op_results`). Studio writes are recorded in a `suppress` map in the plugin and compared with the last known source; Studio→file writes are tagged via an expected-write registry (`origin: studio`). Content hashes everywhere; the watcher is never switched off.

## Conflicts
Host-side detection by base hash. Types: modify-modify, modify-delete, delete-modify, create-create, case-collision, file-dir; rename races fall back to create/delete. The losing client keeps its file, the path is paused, base/local/remote are kept in the blob store, other paths keep syncing. Resolution = a new proposal (`resolvesConflictId`) or "take remote".

## Studio writer
One lease (30 s, renewed every 10 s) on the host with a generation number (fencing token). Commands carry the generation; the plugin drops stale ones. A forcibly revoked lease cannot be re-granted before its old expiry. Observers only report drift.

## Storage layout
`%APPDATA%\RojoNexus\` — `settings.json`, `secrets.json` (DPAPI), `logs\`, `instances\` (running instance discovery), `projects\<id>\{project.json, host\host.db, host\blobs, client\client.db, client\blobs, client\backups, studio\}`, `tunnel\`, `bin\cloudflared.exe`.
