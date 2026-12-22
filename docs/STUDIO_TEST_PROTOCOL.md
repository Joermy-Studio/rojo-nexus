# Roblox Studio manual test protocol

Automated coverage (see TEST_RESULTS.md):
- **Real Studio, API level:** `Apply`/`Tree` modules executed in Roblox Studio through the Studio MCP (`execute_luau`): 11/11 checks.
- **Simulated plugin, full HTTP path:** `tests/fakeplugin.ts` speaks the plugin protocol against the real desktop bridge (pairing, place link, writer lease, files→Studio, Studio→files, wrong place, playtest pause).
- **Not automated:** the installed plugin running inside Studio with the HTTP permission prompt, Team Create replication between two Studios. Run this protocol for those.

Preparation: both PCs run Rojo Nexus with the same project, plugin installed, both Studios open the same Team Create place. Mark each step PASS/FAIL.

| # | Step | Expected |
|---|---|---|
| 1 | Start Studio with Nexus running | Widget "Rojo Nexus" (Plugins toolbar → Nexus). Roblox asks to allow HTTP to 127.0.0.1 → Allow. App shows a pairing request → Approve. |
| 2 | Studio page: Link this place, confirm no overlapping sync | Host Studio: role **writer**. Client Studio: **observer**. |
| 3 | Claude/editor creates `src/server/Test.server.luau` on PC A | Script `ServerScriptService.Test` appears in both Studios within ~1–2 s; PC B has the file. |
| 4 | Edit the file on PC B | Source updates in both Studios; widget revision rises on both. |
| 5 | Open the script in the Studio editor on PC A, edit the file on PC B | Open editor updates (UpdateSourceAsync). |
| 6 | Edit `Test` in Studio (writer side), wait 2 s | Both PCs' files contain the Studio edit; history shows origin `studio`. |
| 7 | Create a ModuleScript in `ReplicatedStorage` in Studio | File `src/shared/<Name>.luau` appears on both PCs. |
| 8 | Rename a script in Studio | File renamed (delete + create or rename) on both PCs. |
| 9 | Move a script into a Folder in Studio | File moves into the matching subfolder. |
| 10 | Delete a script in Studio | File deleted on both PCs (mass deletes ≥10 are held). |
| 11 | Rename the file on disk | Studio script renamed accordingly. |
| 12 | Press Play (F5), edit a file during play | Widget: *Playtest running · writes paused*. After stopping (~15 s) the change appears in Studio. |
| 13 | Open another place with the plugin connected | State **Wrong place**; no writes into that place. |
| 14 | Close host Studio | Lease expires after ≤30 s; client Studio may become writer. |
| 15 | Edit the same script in Studio and in the file at the same time | Studio page lists a Studio/file conflict; neither side is overwritten until resolved. |
| 16 | Restart Studio | Plugin reconnects automatically (stored pairing). |
| 17 | Disconnect in the widget | Loops stop; no further requests (check app log). |
