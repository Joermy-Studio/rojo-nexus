# Security

## Threat model
The Quick Tunnel address is public. Anyone who learns it can open a WebSocket to the host gateway. The address is **not** a credential.
Since v5 the host also listens on the public HyperDHT under a per-project public key. Knowing that key lets anyone open a P2P stream to the same gateway, exactly like knowing the tunnel address; it is not a credential either.

## Controls (implemented and tested in `tests/security`, `tests/unit`)

| Threat | Control |
|---|---|
| Unauthorized connection | Only `/nexus` upgrades; first messages limited to HELLO/AUTHENTICATE/HEARTBEAT; 10 s auth timeout; invite secret (256 bit) or client token (256 bit), compared with `timingSafeEqual` on SHA-256 hashes; tokens stored hashed on the host. |
| Token guessing | 10 failed auths per address (Cloudflare `cf-connecting-ip` or socket) in 15 min → HTTP 429 for that address; audit log entry each failure. |
| Fake host / tunnel hijack | Host Ed25519 identity key pinned from the invite; host signs `client nonce | host nonce | projectId` on every connect. Wrong key → connection refused (no auth data sent). |
| Replay | Unique operation ids, idempotent per id on the host; TLS through Cloudflare for remote mode; per-connection nonces. |
| Expired / reused invites | Expiry, max uses, revocation, all enforced at redeem time. |
| Path traversal, absolute, UNC, ADS (`file:stream`), reserved names (`CON`, `NUL`, `COM1`…), trailing dots/spaces, control characters | `normalizeRelPath` on every inbound path (host and client) and again before disk I/O. |
| Symlinks / junctions out of the project | `resolveInside` walks every existing path component with `lstat` and refuses links; walker never follows links. |
| Case collisions | Case-folded path keys; collisions become conflicts. |
| Oversized payloads / files | 24 MB frame limit (`ws` maxPayload), 8 MB per file default, 16 MB loopback body limit, inventory/manifest caps. |
| Flooding | 400 messages/s per connection (configurable) → connection closed + audit. |
| Invalid JSON / types / payloads | zod schema per message type; per-role allowlist of message types. |
| Viewer writes, foreign lock bypass | Host-side role and lock checks on every commit. |
| Unauthorized restore / admin | Admin actions only via local admin token (desktop app, CLI). Agents (MCP) get an agent token: they can request restores, not perform them. |
| Secrets in sync | Security excludes (`.env*`, `*.pem`, `*.key`, `.git/`, `.nexus/`, `.claude/settings.local.json`, `.cloudflared/`…) cannot be re-included by `.nexusignore`; host rejects such paths too. |
| Secrets in logs | Logger redacts invite codes, `token/secret/authorization` values and Bearer tokens; file contents are never logged; diagnostics export redacts tokens. |
| Credentials at rest | Client tokens and host private key in `secrets.json` protected with Windows DPAPI (CurrentUser). |
| Local API abuse | Binds 127.0.0.1 only; rejects any request with an `Origin` header (browsers) and Host headers other than 127.0.0.1/localhost (DNS rebinding); plugin needs one-time pairing approved in the desktop app; tokens in headers, never in URLs. |
| Desktop renderer | `contextIsolation`, `sandbox`, no `nodeIntegration`, strict CSP, navigation and popups blocked, IPC method allowlist. |
| cloudflared supply chain | Downloaded only from `github.com/cloudflare/cloudflared/releases`, SHA-256 compared with the release notes, Authenticode signature must be Valid and signed by Cloudflare. Existing `~/.cloudflared/config.yml` is never touched (an empty config file is passed). |
| Fake host over P2P (v5) | The host's P2P key pair comes from a random 32-byte seed per project in the SecretStore (DPAPI, entry `p2p:<projectId>`), never from public data. The stream is Noise-encrypted to that key, and the pinned Ed25519 host signature is still checked on every connect. |
| Tampered or stale address record (v5) | AES-256-GCM (12-byte IV, 16-byte tag; key `sha256("rojo-nexus/p2p-address/v1\0" + secret)`, secret only in invites and address codes) inside a DHT mutable record signed by the host's P2P key. Only `ws://`/`wss://` URLs without credentials or query are accepted, and only when the record's `ts` is newer than the project's `urlTs`, so an old record cannot replace a newer working address. |
| Studio operations from agents | Allowlist of classes and services, path validation, executed only by the active writer, logged. No remote code execution of any kind (no Luau/PowerShell from the network). |

## Not covered (by design / known limits)
- A process running as the same Windows user can read the local instance files (agent/admin tokens) and DPAPI-protected secrets. Same-user malware is out of scope.
- LAN/VPN mode uses plain `ws://`; confidentiality then relies on the VPN (Tailscale, Radmin, Hamachi encrypt). Host authenticity is still checked by the pinned key.
- A local editor can always overwrite a locked file on disk; Rojo Nexus only prevents the commit and keeps the edit as "blocked".
- Since v5 address codes carry the P2P key and the address-record secret. A leaked address code reveals how to reach the host (like the tunnel URL); it does not allow authentication.
- Direct P2P depends on the public HyperDHT bootstrap nodes (`node1`–`node3.hyperdht.org:49737`). DHT nodes that store the host's announcement learn its public key and IP address, which holepunching needs.

Report security problems privately to the project owner.
