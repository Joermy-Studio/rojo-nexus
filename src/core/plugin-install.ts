import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export function pluginInstallPath(): string {
  return path.join(process.env.LOCALAPPDATA ?? path.join(os.homedir(), "AppData", "Local"), "Roblox", "Plugins");
}

function cdata(s: string): string {
  return "<![CDATA[" + s.split("]]>").join("]]]]><![CDATA[>") + "]]>";
}

function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

export function buildPluginXml(srcDir: string): string {
  const main = fs.readFileSync(path.join(srcDir, "init.server.luau"), "utf8");
  const modules = fs.readdirSync(srcDir).filter((f) => f.endsWith(".luau") && f !== "init.server.luau").sort();
  let ref = 0;
  const item = (cls: string, name: string, source: string, children = "") =>
    `<Item class="${cls}" referent="RBX${ref++}"><Properties><string name="Name">${esc(name)}</string><ProtectedString name="Source">${cdata(source)}</ProtectedString></Properties>${children}</Item>`;
  const kids = modules.map((f) => item("ModuleScript", f.replace(/\.luau$/, ""), fs.readFileSync(path.join(srcDir, f), "utf8"))).join("");
  return `<roblox xmlns:xmime="http://www.w3.org/2005/05/xmlmime" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:noNamespaceSchemaLocation="http://www.roblox.com/roblox.xsd" version="4">${item("Script", "RojoNexus", main, kids)}</roblox>`;
}

export function bundledPluginFile(): string | null {
  const candidates = [
    path.resolve(__dirname, "..", "..", "plugin", "RojoNexusStudioPlugin.rbxmx"),
    path.resolve(__dirname, "..", "plugin", "RojoNexusStudioPlugin.rbxmx"),
  ];
  return candidates.find((c) => fs.existsSync(c)) ?? null;
}

export function pluginSourceDir(): string | null {
  const candidates = [path.resolve(__dirname, "..", "..", "studio-plugin", "src"), path.resolve(__dirname, "..", "..", "..", "studio-plugin", "src")];
  return candidates.find((c) => fs.existsSync(path.join(c, "init.server.luau"))) ?? null;
}

export function installPlugin(): { file: string; bytes: number; previousBackup: string | null } {
  const src = pluginSourceDir();
  const xml = src ? buildPluginXml(src) : fs.readFileSync(bundledPluginFile() ?? "", "utf8");
  if (!xml) throw new Error("plugin build not found");
  const dir = pluginInstallPath();
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "RojoNexus.rbxmx");
  let previousBackup: string | null = null;
  if (fs.existsSync(file)) {
    previousBackup = path.join(os.tmpdir(), `RojoNexus.rbxmx.${Date.now()}.bak`);
    fs.copyFileSync(file, previousBackup);
  }
  fs.writeFileSync(file + ".tmp", xml);
  fs.renameSync(file + ".tmp", file);
  return { file, bytes: Buffer.byteLength(xml), previousBackup };
}

export function ensurePluginInstalled(): { changed: boolean; file: string } {
  const src = pluginSourceDir();
  const xml = src ? buildPluginXml(src) : bundledPluginFile() ? fs.readFileSync(bundledPluginFile()!, "utf8") : null;
  const file = path.join(pluginInstallPath(), "RojoNexus.rbxmx");
  if (!xml) return { changed: false, file };
  try {
    if (fs.readFileSync(file, "utf8") === xml) return { changed: false, file };
  } catch {
  }
  installPlugin();
  return { changed: true, file };
}

export function pluginInstalled(): boolean {
  return fs.existsSync(path.join(pluginInstallPath(), "RojoNexus.rbxmx"));
}
