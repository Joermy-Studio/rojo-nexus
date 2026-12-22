# Rojo Nexus — Install, Host, Client and Recovery guide

## 1. Installation
- **Installer:** `RojoNexus-Setup.exe` (per user, no admin rights). **Portable:** unpack `RojoNexus-Portable`, start `Rojo Nexus.exe`.
- Data: `%APPDATA%\RojoNexus` (settings, logs, databases, backups). Project files stay in your chosen folders.
- Studio plugin: installed by the app into `%LOCALAPPDATA%\Roblox\Plugins\RojoNexus.rbxmx`, or copy `RojoNexusStudioPlugin.rbxm` there manually.
- cloudflared: downloaded on first host start into `%APPDATA%\RojoNexus\bin` (or set a path in Settings).
- Unsigned build → SmartScreen: **More info → Run anyway**.

## 2. Host guide
1. Host / Join → **Host a project**: project folder, name, network mode.
   - **Internet (Cloudflare + direct P2P)** (default since v5): developers connect directly over the public HyperDHT (UDP holepunching, Noise-encrypted) when their networks allow it, otherwise through the public `wss://….trycloudflare.com` Quick Tunnel. No account, no port forwarding. The host keeps an encrypted address record in the DHT, so developers find a new tunnel address by themselves.
   - **Internet, direct P2P only**: no Cloudflare; fails when both networks block holepunching.
   - **LAN / VPN**: listens on all interfaces; share `ws://<your LAN/VPN IP>:<port>/nexus` (Tailscale, Radmin VPN, Hamachi, same network).
   - **Localhost**: tests on one PC. **Manual**: your own reverse proxy or named tunnel URL.
2. **Create invite** (role developer or viewer, lifetime, uses) → send privately. Revoke unused invites on the same page.
3. **Developers** page: see who is online, acknowledged revision, Studio and agent status; **Remove** a developer (token revoked immediately).
4. **Roblox Studio**: link the place, approve the plugin, confirm no overlapping sync. Your Studio becomes the writer.
5. **Stop** the session from the header; cloudflared is stopped with it. Closing the window keeps the app in the tray (sync continues). **Quit** from the tray stops everything.
6. Snapshots are created automatically every 30 min when something changed, before restores, and on demand.

## 3. Client guide
1. Paste the invite, verify project name and host fingerprint (ask the host if unsure), choose a folder.
2. Existing files: review dialog, backup, no overwrites; differing files become conflicts.
3. Work normally with any editor or Claude Code. Saved files reach the host within about a second.
4. Offline: keep working. The header shows *Offline*; all changes are synced and checked for conflicts on reconnect.
5. Address changed: with v5 on both PCs nothing to do. The app uses the direct route, or searches the DHT record every 15 s while disconnected and takes the new tunnel address when it is newer than the one it has. Joined with a code from a v4 host (no P2P data): **Network → Update host address** with the host's address code, once.

## 4. Status meanings
| Status | Meaning |
|---|---|
| Fully synchronized | Local files = host revision, no conflicts, Studio applied the latest revision (or no Studio connected). |
| Synchronizing | Local changes being sent or remote changes being applied. |
| Offline / Reconnecting / Host unavailable | No connection; changes stay local and queued. |
| Conflict detected | At least one file needs a decision; other files continue. |
| Studio changes pending | Studio has not yet applied the latest committed revision. |
| Writer unavailable | No Studio currently holds the writer lease. |
| Paused | Sync paused by you; nothing is sent or applied. |

## 5. Recovery
| Situation | What to do |
|---|---|
| Wrong edit committed | File Explorer → file → History → **Restore** that revision (creates a new revision; history is never rewritten). |
| Many files deleted by accident | If held by the guard: **Cancel** restores them locally. If already committed: Backups → snapshot → **Preview restore** → **Restore** (host). A safety snapshot is created first. |
| Host PC crashed | Restart the app; the last session reopens automatically. All accepted revisions are in `host.db` (WAL, synchronous=FULL). Clients reconnect and resend unacknowledged operations (same ids, no duplicates). |
| Host PC lost | A client folder contains the latest synced state. Start hosting that folder as a **new** project and invite everyone again (manual host transfer). Old invites stop working because the host identity changes. |
| Client data corrupted | Close the app, rename `%APPDATA%\RojoNexus\projects\<id>\client`, rejoin with a new invite; the review dialog protects local files. |
| Database check | Control method `integrity` (CLI: `nexus call integrity`) runs `PRAGMA integrity_check` on client and host databases and re-hashes every blob. Migrations back up the database file first (`*.pre-migration-vN.bak`). |
| Initial join made a mess | Local backup in `%APPDATA%\RojoNexus\projects\<id>\client\backups\*-before-initial-join\files`. |
| Snapshot export/import | Backups page → Export (JSON with all file contents) / Import (adds it as a snapshot on the host). |
