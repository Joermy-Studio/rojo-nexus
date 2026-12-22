# Rojo Nexus

![Rojo Nexus – Übersicht](docs/bilder/uebersicht.png)

Rojo Nexus hält einen Roblox-Projektordner zwischen mehreren Entwicklern auf verschiedenen
PCs live synchron – und verbindet ihn mit der gemeinsamen Team-Create-Szene in Roblox
Studio. Jeder arbeitet in seinem eigenen Editor; Änderungen landen als Revisionen beim
Host und werden auf die anderen PCs und in Studio verteilt. So können mehrere Entwickler
oder KI-Agenten gleichzeitig am selben Spiel arbeiten, ohne Dateien per Hand zu tauschen.

## Was es macht

- **Dateien synchronisieren:** Ein PC ist Host, alle anderen verbinden sich per Einladung.
  Der Host ordnet Revisionen, verteilt Änderungen und hält den gemeinsamen Stand.
- **Roblox Studio anbinden:** Das Studio-Plugin schreibt freigegebene Skriptänderungen in
  die Team-Create-Szene und schickt Änderungen aus Studio zurück in die Dateien. Während
  eines Playtests pausiert der Abgleich.
- **Konflikte sicher lösen:** Änderungen werden dreiseitig zusammengeführt. Bleibt ein
  Konflikt, bleiben alle Fassungen erhalten. Locks, Offline-Warteschlange, Snapshots und
  ein Schutz gegen versehentliches Massenlöschen sind eingebaut.
- **Ohne eigenen Server:** Der Host ist direkt erreichbar – bevorzugt Peer-to-Peer über
  das öffentliche HyperDHT (UDP-Holepunching, verschlüsselt), mit einem kostenlosen
  Cloudflare-Quick-Tunnel als Rückfall. Alternativ gehen LAN, VPN oder eine feste Adresse.
- **Agenten anbinden:** Ein MCP-Server stellt Aufgaben, Locks, Konflikte, DataModel-
  Manifest und Wiederherstellungen als Werkzeuge bereit. Optional richten sich
  projektspezifische Regeln und ein lockbewusster Hook für Claude Code ein.

## Funktionen im Überblick

| Bereich | Funktion |
| --- | --- |
| Verbindung | Host/Join per Einladung, HyperDHT-P2P, Cloudflare-Quick-Tunnel, LAN, VPN oder eigene URL |
| Adresswechsel | Der Client findet eine neue Tunnel-Adresse über einen verschlüsselten, signierten Eintrag im DHT selbst |
| Zusammenarbeit | Live-Aktivität, Datei-Explorer, Entwicklerliste, Aufgaben, Konflikte, Versionsverlauf, Backups |
| Sicherheit | Vom Host vergebene Revisionen, Drei-Wege-Merge, Konfliktfassungen, Host-Locks, Offline-Queue, Schutz vor Massenlöschung |
| Roblox Studio | Eigenes Plugin, ein aktiver Writer pro Platz, Team Create übernimmt die Verteilung, Pause im Playtest |
| Agenten | MCP-Server mit 43 Werkzeugen, optionale projektspezifische Regeln und Lock-Hook für Claude Code |
| Diagnose | Verbindungstest, Protokolle, Status „Fully synchronized“, CLI für Host, Join, Status und Einladungen |

## Vorschau

| Host / Join | Einrichtung |
| --- | --- |
| ![Host / Join in Rojo Nexus](docs/bilder/host-join.png) | ![Einrichtungsassistent in Rojo Nexus](docs/bilder/einrichtung.png) |

![Aufbau von Rojo Nexus](docs/bilder/architektur.png)

## So funktioniert die Synchronisation

1. **Host startet ein Projekt:** Der Host wählt einen Projektordner und eine
   Netzwerkvariante. Er hält die Datenbank mit Revisionen, Locks, Aufgaben und Backups.
2. **Client tritt bei:** Der Client löst die Einladung ein, prüft Projektname und
   Host-Fingerabdruck und gleicht seinen Ordner ab. Existieren schon Dateien, zeigt er
   vorher eine Übersicht und legt ein Backup an.
3. **Änderungen laufen über den Host:** Der Client schickt lokale Änderungen als
   Revisionen an den Host. Der Host prüft Locks, führt Änderungen zusammen und verteilt
   die neue Revision an alle verbundenen Clients.
4. **Studio schreibt oder beobachtet:** Der Host schreibt Skripte über das Studio-Plugin
   in die Team-Create-Szene. Weitere Studios laufen als Beobachter, weil Team Create die
   Verteilung übernimmt. Änderungen aus dem Writer-Studio gehen zurück an die Dateien.
5. **Nach einer Unterbrechung:** Clients arbeiten offline weiter und schicken die
   aufgelaufenen Änderungen später nach. Der Host stellt nach einem Neustart die
   Verbindung über den DHT-Eintrag wieder her.

## Schnellstart

Voraussetzungen: Windows, Node.js 20 oder neuer, Roblox Studio mit Team Create.

**Auf beiden PCs einmalig**

1. `RojoNexus-Setup.exe` installieren oder das portable Paket entpacken.
2. Rojo Nexus starten und im Assistenten den Anzeigenamen eintragen.
3. Unter **Roblox Studio** das Plugin installieren und Studio einmal neu starten.

**Host**

1. **Host / Join → Host a project** öffnen, Projektordner und Netzwerkvariante wählen,
   dann **Start hosting**.
2. **Create invite → Copy** und die Einladung über einen privaten Kanal weitergeben.
   Die Einladung ist ein Geheimnis, einmal gültig und läuft ab.

**Client**

1. **Host / Join → Join a project** öffnen, Einladung einfügen, Projekt und
   Host-Fingerabdruck prüfen und einen Ordner wählen.
2. **Join** ausführen. Bei vorhandenen Dateien erscheint vor dem Abgleich eine Übersicht;
   nichts wird ohne Rückfrage überschrieben.

**Roblox Studio**

1. Auf beiden PCs denselben Team-Create-Platz öffnen.
2. Das Nexus-Plugin verbindet sich automatisch; die erste HTTP-Anfrage an
   `127.0.0.1` bestätigen.
3. In der App unter **Roblox Studio** die Paarung bestätigen und den Platz verknüpfen.
   Rojo serve oder Roblox Script Sync darf für dieselben Ordner nicht parallel laufen.

Die ausführliche Anleitung steht in [QUICKSTART.md](QUICKSTART.md) und
[docs/GUIDE.md](docs/GUIDE.md).

## Entwicklung und Tests

Abhängigkeiten installieren und bauen:

```powershell
powershell -ExecutionPolicy Bypass -File scripts\setup.ps1
```

Typecheck und Tests:

```powershell
npm run typecheck
npm test
```

Entwicklungsfenster starten:

```powershell
powershell -ExecutionPolicy Bypass -File scripts\dev.ps1
```

Weitere Befehle: `npm run test:e2e` für die echten Tunnel-Tests, `npm run test:stress`
für Leistungstests und `npm run package` für den Windows-Build. Details stehen in
[BUILD.md](BUILD.md) und [TEST_RESULTS.md](TEST_RESULTS.md).

## Kommandozeile

```text
node dist/cli/main.js help
```

Die CLI kann unter anderem headless hosten und beitreten, den Status abfragen,
Einladungen erzeugen, Methoden aufrufen und das Studio-Plugin installieren.

## Zwei-PC-Prüfung

Der Host startet `scripts\host-test.ps1` und erhält eine Einladung. Der zweite PC führt
`colleague-test.ps1 -Invite <Code>` in der installierten oder portablen App aus. Beide
Seiten prüfen 13 Punkte – unter anderem Anlegen, Ändern, Umbenennen, Löschen, parallele
Änderungen, Konflikt und Auflösung, Offline-Änderungen, Latenz und Endabgleich – und
schreiben Berichte.

## Aufbau

```text
src/core/        Protokoll, Pfade, Datenbank, Host, Client, Studio-Brücke, Tunnel, App-Logik
src/cli/         Kommandozeile
src/mcp/         MCP-Server über stdio
src/hooks/       optionaler PreToolUse-Hook für Claude Code
src/desktop/     Electron-Hauptprozess, Preload und React-Oberfläche
src/tools/       Plugin-Build und Zwei-PC-Test
studio-plugin/   Luau-Quelltext des Roblox-Studio-Plugins
tests/           Unit-, Integrations-, Sicherheits-, E2E- und Leistungstests
scripts/         Setup, Entwicklung, Build, Tests, Paketierung und Zwei-PC-Test
docs/            Anleitungen, Protokoll, Screenshots und Studio-Testprotokoll
```

Weitere Dokumentation: [ARCHITECTURE.md](ARCHITECTURE.md), [SECURITY.md](SECURITY.md),
[TROUBLESHOOTING.md](TROUBLESHOOTING.md), [KNOWN_ISSUES.md](KNOWN_ISSUES.md) und
[docs/PROTOCOL.md](docs/PROTOCOL.md).

## Lizenz

MIT, siehe [LICENSE](LICENSE).
