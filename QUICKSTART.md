# Rojo Nexus — Quickstart

Two developers, two PCs, one Roblox place with Team Create. No server, no account, no port forwarding.

## Both PCs (once)
1. Install `RojoNexus-Setup.exe` (or unpack `RojoNexus-Portable`). Windows SmartScreen may warn because the build is not code-signed: **More info → Run anyway**.
2. Start Rojo Nexus. The setup wizard asks for your display name.
3. **Roblox Studio** page → **Install plugin**. Restart Roblox Studio once.

## PC A — host
1. **Host / Join → Host a project** → choose the project folder (an existing Rojo project or an empty folder) → network **Internet (Cloudflare + direct P2P)** → **Start hosting**.
   cloudflared is downloaded automatically the first time (official GitHub release, signature checked).
2. **Create invite** → **Copy**. Send the code to PC B through a private channel (it is a secret, single use, expires).

## PC B — join
1. **Host / Join → Join a project** → paste the invite → check project name and host fingerprint → choose an empty (or existing) folder → **Join**.
2. If the folder already has files you get a review (download / identical / different / local only). A backup is made first. Nothing is overwritten; differing files become conflicts.

## Studio (both PCs)
1. Open the **same Team Create place**.
2. The Nexus plugin connects automatically. The first time Roblox asks: *allow HTTP requests to 127.0.0.1?* → **Allow**.
3. In the desktop app (**Roblox Studio** page): **Approve** the pairing request, **Link this place**, and confirm that Rojo serve / Roblox Script Sync is **not** running for the same folders.
4. The host's Studio becomes the **writer**; the other Studio is an **observer** (Team Create replicates).

## Claude Code (both PCs, optional)
**Settings → Claude Code → Set up** registers the `rojo-nexus` MCP server for this project folder (local scope, nothing global) and adds the workflow rules to `CLAUDE.md`. Start `claude` in the project folder; `/mcp` shows `rojo-nexus`.

## Check
**Diagnostics → Run connectivity test**. The header says **Fully synchronized** when files, host and Studio agree.

## When the tunnel address changes
Quick tunnels have no uptime guarantee; a restart gives a new address. Since v5 (on both PCs) the client connects directly or finds the new address by itself. Only a client that joined with a code from v4 needs it once: Host: **Network → Copy address code**. Client: **Network → Update host address** → paste. Credentials stay valid.
