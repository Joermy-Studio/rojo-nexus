# Wire protocol (version 1)

Transport: WebSocket at `/nexus` (wss through Cloudflare, ws on LAN/localhost). Text frames, JSON:
`{ "v": 1, "t": "<TYPE>", "id": "<request id>?", "re": "<id answered>?", "p": { ...payload } }`.
Every frame is validated with zod (`src/core/protocol.ts`): envelope, known type, per-type payload, per-role allowlist.
Max frame 24 MB. Version negotiation in HELLO (`protocolVersion`, `minProtocolVersion`).

## Handshake
1. Client → `HELLO {protocolVersion, minProtocolVersion, clientNonce, appVersion}`
2. Host → `HELLO_HOST {protocolVersion, hostNonce, projectId, projectName, hostPublicKey, signature, epoch}`; signature = Ed25519 over `rojo-nexus-hello-v1|clientNonce|hostNonce|projectId`. Client checks key == pinned key.
3. Client → `AUTHENTICATE {mode: invite|token, inviteId+inviteSecret | clientId+token, deviceId, displayName, projectId}`
4. Host → `AUTH_SUCCESS {clientId, token? (only after invite), role, headRevision, epoch, sessionId}` or `AUTH_FAILURE {code, message}` (codes: INVALID_INVITE, INVITE_EXPIRED, INVITE_USED, INVITE_REVOKED, INVALID_TOKEN, CLIENT_REVOKED, WRONG_PROJECT, BAD_AUTH).
5. Client → `RESUME_SESSION {lastRevision, epoch}` → Host streams `OPERATION_BATCH {ops, headRevision, complete}` (with content) or `SNAPSHOT_REQUIRED`. On first join: `SNAPSHOT_REQUEST` → `SNAPSHOT_RESPONSE {revision, entries, epoch}`, then `BLOB_REQUEST {hashes≤256}` → `BLOB_RESPONSE {blobs, missing}`.

## Changes
`CHANGE_PROPOSAL {op}` / `OPERATION_BATCH_PROPOSAL {ops}` with op = `{operationId, kind, path, newPath?, baseRevision, baseHash, contentHash, content?(base64), origin, timestamp, resolvesConflictId?}`.
Kinds = the spec's FILE_CREATE, FILE_MODIFY, FILE_DELETE, FILE_RENAME, FILE_MOVE, DIRECTORY_CREATE, DIRECTORY_DELETE.
Answers: `CHANGE_COMMITTED {op: CommittedOp}` (broadcast to all caught-up clients; content omitted for the sender unless merged),
`OK {operationId, status: "idempotent", revision, hash}`, or `CHANGE_REJECTED {operationId, code, message, conflict?, currentHash?, currentRevision?}`
(codes: CONFLICT, CASE_COLLISION, LOCKED, BASE_MISMATCH, DIR_NOT_EMPTY, INVALID_PATH, IGNORED_PATH, TOO_LARGE, HASH_MISMATCH, FORBIDDEN, BAD_PAYLOAD).
`ACK {revision}` = client applied everything up to revision (→ "arrived on other PC").

## Coordination
`LOCK_REQUEST {path, scope, ttlSeconds, label, taskId?, renewLockId?}` → `LOCK_GRANTED {lock}` | `LOCK_DENIED {path, reason, heldBy?}`; `LOCK_RELEASE {lockId}`; broadcast `LOCKS_UPDATE {locks}` (also on expiry = LOCK_EXPIRED).
`CONFLICT_DETECTED {conflict}`, `CONFLICT_RESOLVE {conflictId, resolution}` → `CONFLICT_RESOLVED`.
`TASK_CREATE`, `TASK_UPDATE` → `TASKS_UPDATE {tasks}` (= TASK_CREATED / TASK_UPDATED).
`AGENT_MESSAGE_SEND` → `AGENT_MESSAGE`. `PRESENCE_UPDATE` → `PRESENCE {developers}`.
`HEARTBEAT {sentAt}` → `HEARTBEAT_ACK {sentAt, hostTime}` (every 10 s; 30 s without ack → reconnect; host drops sockets silent for 45 s).
`STATE_REQUEST` → `STATE`, `HISTORY_REQUEST` → `HISTORY`, `SNAPSHOT_CREATE`, `SNAPSHOT_LIST` → `SNAPSHOTS`. `DISCONNECT {reason}`, `ERROR {code, message}`.

## Studio over the wire
`STUDIO_LEASE_REQUEST {renewGeneration?}` → `STUDIO_LEASE {lease}` (broadcast on change); `STUDIO_LEASE_RELEASE {generation}`;
`STUDIO_MANIFEST_PUBLISH {placeId, manifest}`; `STUDIO_MANIFEST_REQUEST` → `STUDIO_MANIFEST`. Studio status travels inside PRESENCE (= STUDIO_STATUS).

## Studio plugin ⇄ desktop (loopback HTTP, 127.0.0.1:38766)
| Spec name | Endpoint |
|---|---|
| pairing | `POST /plugin/pair` → `{pairId}`; `GET /plugin/pair/:id` → `{status, sessionId, token}` once approved |
| STUDIO_STATUS | `POST /plugin/hello {placeId, gameId, placeName, mode}` → `{needInventory, status}` |
| STUDIO_APPLY_REQUEST | `GET /plugin/poll` (long poll 25 s) → `{role, generation, commands[], needInventory}` |
| STUDIO_APPLIED / STUDIO_APPLY_FAILED | `POST /plugin/result {results:[{cmdId, ok, error?, source?, className?}]}` |
| STUDIO_CHANGE_PROPOSED | `POST /plugin/change {item}` and `POST /plugin/inventory {items}` |
| manifest | `POST /plugin/manifest {manifest}` |
Headers `X-Nexus-Session` + `X-Nexus-Token`. Commands: `upsert`, `delete`, `ensureFolder`, `createInstance`, each with the writer `generation`.
