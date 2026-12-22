import path from "node:path";
import fs from "node:fs";
import { app, BrowserWindow, ipcMain, Tray, Menu, Notification, dialog, shell, nativeImage, safeStorage } from "electron";
import { NexusApp, type NetworkMode } from "../../core/app";
import { installPlugin, pluginInstalled, pluginInstallPath, ensurePluginInstalled } from "../../core/plugin-install";
import { execFileSync } from "node:child_process";

function isStudioRunning(): boolean {
  try {
    return /RobloxStudioBeta/i.test(execFileSync("tasklist", ["/FI", "IMAGENAME eq RobloxStudioBeta.exe", "/FO", "CSV", "/NH"], { windowsHide: true }).toString());
  } catch {
    return false;
  }
}
import { setupClaude, removeClaudeSetup, findClaudeCli } from "../../core/claude-setup";
import { findCloudflared, cloudflaredVersion, downloadCloudflared } from "../../core/tunnel";

if (!app.requestSingleInstanceLock()) {
  app.quit();
  process.exit(0);
}

let win: BrowserWindow | null = null;
let tray: Tray | null = null;
let quitting = false;
let nexus: NexusApp;

const UI_PREFS_FILE = () => path.join(nexus.dataDir, "desktop.json");
interface UiPrefs {
  minimizeToTray: boolean;
  theme: "dark" | "light";
  firstRunDone: boolean;
}
function uiPrefs(): UiPrefs {
  try {
    return { minimizeToTray: true, theme: "dark", firstRunDone: false, ...JSON.parse(fs.readFileSync(UI_PREFS_FILE(), "utf8")) };
  } catch {
    return { minimizeToTray: true, theme: "dark", firstRunDone: false };
  }
}
function saveUiPrefs(p: Partial<UiPrefs>) {
  fs.writeFileSync(UI_PREFS_FILE(), JSON.stringify({ ...uiPrefs(), ...p }, null, 2));
}

function send(type: string, payload: unknown) {
  if (win && !win.isDestroyed()) win.webContents.send("nexus:event", { type, payload });
}

function iconImage() {
  const p = path.join(__dirname, "..", "..", "..", "assets", "icon.png");
  return fs.existsSync(p) ? nativeImage.createFromPath(p) : nativeImage.createEmpty();
}

function createWindow() {
  win = new BrowserWindow({
    width: 1320,
    height: 840,
    minWidth: 980,
    minHeight: 620,
    backgroundColor: "#111216",
    title: "Rojo Nexus",
    icon: iconImage(),
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      spellcheck: false,
    },
  });
  win.removeMenu();
  win.loadFile(path.join(__dirname, "..", "..", "renderer", "index.html"));
  win.once("ready-to-show", () => win?.show());
  win.webContents.on("will-navigate", (e) => e.preventDefault());
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.on("close", (e) => {
    if (!quitting && uiPrefs().minimizeToTray) {
      e.preventDefault();
      win?.hide();
    }
  });
}

function createTray() {
  tray = new Tray(iconImage().isEmpty() ? nativeImage.createFromDataURL(TRAY_FALLBACK) : iconImage().resize({ width: 16, height: 16 }));
  tray.setToolTip("Rojo Nexus");
  const rebuild = () => {
    const paused = !!nexus.engine?.status().paused;
    tray!.setContextMenu(
      Menu.buildFromTemplate([
        { label: "Open Rojo Nexus", click: () => showWindow() },
        { type: "separator" },
        { label: paused ? "Resume sync" : "Pause sync", enabled: !!nexus.engine, click: () => nexus.engine?.pause(!paused) },
        { type: "separator" },
        { label: "Quit (stops sync)", click: () => quit() },
      ]),
    );
  };
  rebuild();
  tray.on("click", () => showWindow());
  nexus.on("engine:status", rebuild);
}

function showWindow() {
  if (!win) createWindow();
  win!.show();
  win!.focus();
}

async function quit() {
  quitting = true;
  try {
    await nexus.shutdown();
  } catch {
  }
  app.quit();
}

const TRAY_FALLBACK =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAPUlEQVR4nGNgGAWjYBSMglEwCkbBKBgFo2AUDH3w////fwYGBgYmBgYG5v///zMwMDAwMDCMglEwCkbBUAQAZf0D/dHmhtEAAAAASUVORK5CYII=";

const UI_METHODS: Record<string, (p: Record<string, unknown>) => Promise<unknown> | unknown> = {
  "ui.prefs": () => uiPrefs(),
  "ui.setPrefs": (p) => {
    saveUiPrefs(p as Partial<UiPrefs>);
    return uiPrefs();
  },
  "settings.get": () => nexus.settings,
  "settings.set": (p) => {
    const allowed = ["displayName", "cloudflaredPath", "localApiPort", "hostPort", "autoRestore", "logLevel", "notifications", "autoApproveStudioPairing"];
    const patch: Record<string, unknown> = {};
    for (const k of allowed) if (k in p) patch[k] = p[k];
    nexus.saveSettings(patch);
    return nexus.settings;
  },
  "app.autostart": (p) => {
    app.setLoginItemSettings({ openAtLogin: p.enabled === true, args: ["--hidden"] });
    return app.getLoginItemSettings().openAtLogin;
  },
  "app.autostartState": () => app.getLoginItemSettings().openAtLogin,
  "app.quit": () => quit(),
  "app.info": () => ({ version: app.getVersion(), dataDir: nexus.dataDir, safeStorage: safeStorage.isEncryptionAvailable(), platform: process.platform }),
  "dialog.pickFolder": async (p) => {
    const r = await dialog.showOpenDialog(win!, { title: String(p.title ?? "Choose project folder"), properties: ["openDirectory", "createDirectory"] });
    return r.canceled ? null : r.filePaths[0];
  },
  "projects.list": () => nexus.listProjects(),
  "projects.forget": (p) => nexus.forgetProject(String(p.projectId)),
  "session.host": async (p) => {
    const cfg = await nexus.hostProject({ root: String(p.root), name: p.name ? String(p.name) : undefined, network: (p.network as NetworkMode) ?? undefined, port: typeof p.port === "number" ? p.port : undefined, publicUrl: typeof p.publicUrl === "string" ? p.publicUrl : undefined });
    return cfg;
  },
  "session.inspectInvite": (p) => nexus.inspectInvite(String(p.code)),
  "session.join": (p) => nexus.joinProject({ inviteCode: String(p.code), root: String(p.root), requireReview: true }),
  "session.open": (p) => nexus.openProject(String(p.projectId)),
  "session.stop": () => nexus.stopSession(),
  "session.info": () => nexus.sessionInfo(),
  "invite.create": (p) => nexus.createInvite({ role: (p.role as "developer" | "viewer") ?? "developer", ttlMinutes: Number(p.ttlMinutes ?? 60), maxUses: Number(p.maxUses ?? 1) }),
  "plugin.install": () => installPlugin(),
  "plugin.status": () => ({ installed: pluginInstalled(), folder: pluginInstallPath() }),
  "claude.detect": () => ({ cli: findClaudeCli() }),
  "claude.setup": (p) => {
    if (!nexus.project) throw new Error("open a project first");
    return setupClaude(nexus.project.root, { hooks: p.hooks === true });
  },
  "claude.remove": () => {
    if (!nexus.project) throw new Error("open a project first");
    return removeClaudeSetup(nexus.project.root);
  },
  "cloudflared.status": () => {
    const exe = findCloudflared(nexus.dataDir, nexus.settings.cloudflaredPath);
    return { path: exe, version: exe ? cloudflaredVersion(exe) : null };
  },
  "cloudflared.download": async () => downloadCloudflared(path.join(nexus.dataDir, "bin"), nexus.logger.child("tunnel")),
  "conflict.export": async (p) => {
    const r = await dialog.showOpenDialog(win!, { title: "Export both versions to…", properties: ["openDirectory", "createDirectory"] });
    if (r.canceled) return null;
    return nexus.engine?.exportConflict(String(p.conflictId), r.filePaths[0]!);
  },
  "snapshot.export": async (p) => {
    const r = await dialog.showSaveDialog(win!, { title: "Export snapshot", defaultPath: `${p.snapshotId}.nexussnap.json` });
    if (r.canceled || !r.filePath) return null;
    return nexus.exportSnapshot(String(p.snapshotId), r.filePath);
  },
  "snapshot.import": async () => {
    const r = await dialog.showOpenDialog(win!, { title: "Import snapshot", properties: ["openFile"], filters: [{ name: "Rojo Nexus snapshot", extensions: ["json"] }] });
    if (r.canceled) return null;
    return nexus.importSnapshot(r.filePaths[0]!);
  },
  "shell.showItem": (p) => {
    const target = path.resolve(String(p.path));
    const allowedRoots = [nexus.dataDir, nexus.project?.root ?? "", pluginInstallPath()].filter(Boolean).map((x) => path.resolve(x).toLowerCase());
    if (!allowedRoots.some((r) => target.toLowerCase().startsWith(r))) throw new Error("path not allowed");
    shell.showItemInFolder(target);
    return true;
  },
  "clipboard.write": async (p) => {
    const { clipboard } = await import("electron");
    clipboard.writeText(String(p.text ?? ""));
    return true;
  },
};

function registerIpc() {
  ipcMain.handle("nexus:invoke", async (event, method: unknown, params: unknown) => {
    if (event.senderFrame?.url && !event.senderFrame.url.startsWith("file://")) throw new Error("forbidden sender");
    if (typeof method !== "string" || method.length > 80) throw new Error("invalid method");
    const p = params && typeof params === "object" && !Array.isArray(params) ? (params as Record<string, unknown>) : {};
    try {
      const ui = UI_METHODS[method];
      const result = ui ? await ui(p) : await nexus.control(method, p, "admin");
      return { ok: true, result: JSON.parse(JSON.stringify(result ?? null)) };
    } catch (e) {
      return { ok: false, error: (e as Error).message };
    }
  });
}

function forwardEvents() {
  const evs = ["session", "tunnel", "studio", "settings", "project", "audit", "presence", "engine:activity", "engine:conflict", "engine:locks", "engine:tasks", "engine:presence", "engine:lease", "engine:message", "engine:guard", "engine:joinPlan", "engine:hostConflicts", "engine:blocked", "engine:conflictResolved"];
  for (const ev of evs) nexus.on(ev, (payload) => send(ev, payload));
  nexus.on("notify", (n: { kind: string; title: string; body: string }) => {
    send("notify", n);
    const s = nexus.settings.notifications;
    const enabled = (n.kind === "conflict" && s.conflicts) || (n.kind === "hostDown" && s.hostDown) || (n.kind === "studio" && s.studio) || (n.kind === "tasks" && s.tasks) || ["guard", "restore", "tunnel"].includes(n.kind);
    if (enabled && Notification.isSupported() && (!win || !win.isFocused())) new Notification({ title: `Rojo Nexus: ${n.title}`, body: n.body }).show();
  });
  setInterval(() => send("status", nexus.status()), 1000);
}

async function smoke(dir: string) {
  fs.mkdirSync(dir, { recursive: true });
  const consoleLog: Array<{ level: number; message: string; source: string }> = [];
  win!.webContents.on("console-message", (_e, level, message, _line, sourceId) => consoleLog.push({ level, message, source: sourceId }));
  await new Promise((r) => setTimeout(r, 3500));
  const shot = async (name: string) => {
    const img = await win!.webContents.capturePage();
    fs.writeFileSync(path.join(dir, `${name.replace(/[^a-z0-9]+/gi, "_")}.png`), img.toPNG());
  };
  await shot("00_start");
  const labels: string[] = await win!.webContents.executeJavaScript(
    `[...document.querySelectorAll('nav button, nav a, aside button, aside a, [data-nav]')].map(e => (e.getAttribute('data-nav') || e.innerText || '').trim()).filter(Boolean)`,
  );
  let i = 1;
  for (const label of [...new Set(labels)].slice(0, 20)) {
    await win!.webContents.executeJavaScript(
      `(() => { const el = [...document.querySelectorAll('nav button, nav a, aside button, aside a, [data-nav]')].find(e => ((e.getAttribute('data-nav') || e.innerText || '').trim()) === ${JSON.stringify(label)}); if (el) el.click(); })()`,
    );
    await new Promise((r) => setTimeout(r, 900));
    await shot(`${String(i++).padStart(2, "0")}_${label}`);
  }
  const text: string = await win!.webContents.executeJavaScript("document.body.innerText.length");
  fs.writeFileSync(path.join(dir, "smoke.json"), JSON.stringify({ labels, textLength: text, console: consoleLog.filter((c) => c.level >= 2) }, null, 2));
  await quit();
}

app.whenReady().then(async () => {
  app.setAppUserModelId("dev.rojonexus.app");
  nexus = new NexusApp({});
  if (process.env.NEXUS_SMOKE_DIR) {
    registerIpc();
    forwardEvents();
    if (process.env.NEXUS_SMOKE_HOST) {
      nexus.saveSettings({ localApiPort: 0, hostPort: 0 });
      await nexus.hostProject({ root: process.env.NEXUS_SMOKE_HOST, name: "SmokeProject", network: "localhost", port: 0 });
    }
    createWindow();
    win!.once("ready-to-show", () => void smoke(process.env.NEXUS_SMOKE_DIR!));
    return;
  }
  registerIpc();
  forwardEvents();
  const hidden = process.argv.includes("--hidden");
  if (!hidden) createWindow();
  createTray();
  try {
    const r = ensurePluginInstalled();
    if (r.changed) {
      const studioRunning = isStudioRunning();
      const body = studioRunning
        ? "Restart Roblox Studio once so it loads the plugin, then click Allow when Studio asks about 127.0.0.1."
        : "Start Roblox Studio and click Allow when it asks about 127.0.0.1.";
      nexus.log.info("studio plugin installed/updated", { file: r.file, studioRunning });
      setTimeout(() => {
        send("notify", { kind: "studio", title: "Studio plugin installed", body });
        if (Notification.isSupported()) new Notification({ title: "Rojo Nexus: Studio plugin installed", body }).show();
      }, 2500);
    }
  } catch (e) {
    nexus.log.error("studio plugin install failed", { err: (e as Error).message });
  }
  await nexus.restoreLastSession().catch(() => false);
});

app.on("second-instance", () => showWindow());
app.on("window-all-closed", () => {
});
app.on("before-quit", () => {
  quitting = true;
});
