# Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| Client shows **Host unavailable / Reconnecting** | Host offline, tunnel restarted (new address) or internet down | Host: check **Network** page. Since v5 the client finds a changed address by itself (it searches every 15 s while disconnected). If it stays offline for minutes, or joined with a v4 code, send the **address code**; client: **Network → Update host address**. Changes made meanwhile stay queued locally. |
| **Direct P2P** shows `failed`, or `not offered by the host` | Both networks prevent UDP holepunching (symmetric NAT / CGNAT on both sides), UDP blocked by a firewall, or the code came from a v4 host / P2P is off on the host (`"p2p": false` in `settings.json`) | Nothing breaks: the tunnel route is used. Host: **Network → Direct P2P** should say `listening`. Send one new address code from v5. If Windows asked for network access, allow private networks. |
| `ENOTFOUND …trycloudflare.com` right after the host started | DNS record not published yet; Windows caches the negative answer | Rojo Nexus retries with direct DNS (1.1.1.1 / 8.8.8.8). Wait ~10 s. Corporate networks that block outside DNS may need `ipconfig /flushdns`. |
| Tunnel never starts, or the header says **Tunnel expired** for a long time | cloudflared blocked by firewall/antivirus, no internet, Cloudflare rate limit | Since v5.1 the host retries by itself (4–32 s, then every 60 s) and replaces a tunnel whose address stopped answering after about 90 s; no app restart needed. If it never recovers: **Diagnostics → Export** and check `cloudflared.log`. Alternative: network mode **LAN** with Tailscale / Radmin VPN / Hamachi address. |
| **Authentication failed** | Invite expired/used/revoked, or client removed by host | Ask the host for a new invite and join again. |
| "host identity key does not match" | The address now points to a different host (or a new host installation) | Do not continue unless you expect it. Get a fresh invite from the real host. |
| File not syncing, state **blocked** | Locked by someone else, too large (8 MB), or a security-excluded name | **File Explorer** shows the reason. Locks: wait or coordinate. Size limit and extra file types: `maxFileMb` (max 20) and `allowExtensions` in `%APPDATA%\RojoNexus\settings.json`. |
| **Conflict detected** | Both sides changed the same lines | **Conflicts** page: keep local / keep remote / merge manually / save both. Other files keep syncing. |
| **Mass delete held back** | More than 20 files and 30 % deleted at once (e.g. wrong folder, git checkout) | Approve to propagate, or Cancel to restore the files from the local backup. |
| Studio plugin says **Desktop app not reachable** | App not running, other project open, port 38766 busy | Start Rojo Nexus with the project open. Change `localApiPort` in settings and the plugin's port (plugin setting `nexus_port`) if 38766 is taken. |
| Roblox never asked for HTTP permission / denied it | Permission denied earlier | Studio: **Plugins → Manage Plugins → Rojo Nexus → Permissions** → allow 127.0.0.1. |
| Studio state **Wrong place** | Studio has another place open than the one linked to the project | Open the linked place, or **Link this place** if it is intentional. |
| Studio state **needs overlap confirmation** | Safety check | Make sure Rojo `serve` / Script Sync is not syncing the same scripts, then confirm on the Roblox Studio page. |
| Studio state **Playtest running** | Play/Run mode | Writes resume ~15 s after the playtest ends. Running code is never hot-reloaded. |
| Studio state **Writer unavailable** | Another developer's Studio holds the writer lease | Normal for the observer. If the writer crashed, the lease expires after 30 s. Host can revoke it on the Studio page. |
| MCP tools say "Rojo Nexus is not running for this folder" | Claude started outside the project folder or app closed | Start `claude` inside the project folder; keep the app running. |
| SmartScreen warning | Build is not code-signed | **More info → Run anyway**. |

Logs: `%APPDATA%\RojoNexus\logs\nexus.log` (JSON lines, secrets redacted). **Diagnostics → Export** creates a zip without tokens or file contents.
