import fs from "node:fs";
import path from "node:path";
import { normalizeRelPath, pathKey } from "../paths";

export type ScriptClass = "Script" | "LocalScript" | "ModuleScript";
export const SCRIPT_CLASSES: ReadonlySet<string> = new Set(["Script", "LocalScript", "ModuleScript"]);

export interface MappingRoot {
  instancePath: string[];
  fsPath: string;
  isFile: boolean;
  className: string | null;
}

export interface DesiredInstance {
  instancePath: string[];
  className: string;
  file: string | null;
  dir: string | null;
  rootIndex: number;
}

export interface ProjectMapping {
  source: string;
  name: string;
  roots: MappingRoot[];
  warnings: string[];
}

const SERVICES = new Set([
  "Workspace", "ServerScriptService", "ReplicatedStorage", "ReplicatedFirst", "ServerStorage", "StarterPlayer",
  "StarterGui", "StarterPack", "Lighting", "SoundService", "Teams", "Chat", "TextChatService", "LocalizationService", "TestService",
]);

export function defaultMapping(): ProjectMapping {
  return {
    source: "default",
    name: "Project",
    roots: [
      { instancePath: ["ServerScriptService"], fsPath: "src/server", isFile: false, className: null },
      { instancePath: ["StarterPlayer", "StarterPlayerScripts"], fsPath: "src/client", isFile: false, className: null },
      { instancePath: ["ReplicatedStorage"], fsPath: "src/shared", isFile: false, className: null },
    ],
    warnings: ["No *.project.json found; using default layout src/server, src/client, src/shared"],
  };
}

export function findProjectFile(root: string): string | null {
  const preferred = path.join(root, "default.project.json");
  if (fs.existsSync(preferred)) return "default.project.json";
  try {
    const f = fs.readdirSync(root).find((n) => n.endsWith(".project.json"));
    return f ?? null;
  } catch {
    return null;
  }
}

export function loadMapping(root: string, projectFile?: string | null): ProjectMapping {
  const file = projectFile ?? findProjectFile(root);
  if (!file) return defaultMapping();
  let json: { name?: string; tree?: Record<string, unknown> };
  try {
    json = JSON.parse(fs.readFileSync(path.join(root, file), "utf8"));
  } catch (e) {
    const m = defaultMapping();
    m.warnings.unshift(`Could not parse ${file}: ${(e as Error).message}`);
    return m;
  }
  const warnings: string[] = [];
  const roots: MappingRoot[] = [];
  const tree = json.tree ?? {};
  const visit = (node: Record<string, unknown>, at: string[]) => {
    if (typeof node.$path === "string" || (typeof node.$path === "object" && node.$path && typeof (node.$path as { optional?: string }).optional === "string")) {
      const raw = typeof node.$path === "string" ? node.$path : (node.$path as { optional: string }).optional;
      try {
        const rel = normalizeRelPath(raw);
        const abs = path.join(root, ...rel.split("/"));
        const isFile = fs.existsSync(abs) ? fs.statSync(abs).isFile() : /\.(lua|luau)$/i.test(rel);
        if (at.length === 0) warnings.push(`$path on the DataModel root is not supported (${raw})`);
        else roots.push({ instancePath: at, fsPath: rel, isFile, className: typeof node.$className === "string" ? node.$className : null });
      } catch (e) {
        warnings.push(`Ignoring $path "${raw}": ${(e as Error).message}`);
      }
    }
    for (const [k, v] of Object.entries(node)) {
      if (k.startsWith("$")) {
        if (!["$path", "$className", "$properties", "$ignoreUnknownInstances"].includes(k)) warnings.push(`Unsupported key ${k} at ${at.join(".") || "root"}`);
        continue;
      }
      if (v && typeof v === "object") visit(v as Record<string, unknown>, [...at, k]);
    }
  };
  visit(tree, []);
  for (const r of roots) if (!SERVICES.has(r.instancePath[0]!)) warnings.push(`Mapped root ${r.instancePath.join(".")} is not under a known service`);
  for (let i = 0; i < roots.length; i++)
    for (let j = 0; j < roots.length; j++)
      if (i !== j && pathKey(roots[j]!.fsPath).startsWith(pathKey(roots[i]!.fsPath) + "/")) warnings.push(`Mapped folders overlap: ${roots[i]!.fsPath} contains ${roots[j]!.fsPath}`);
  return { source: file, name: json.name ?? "Project", roots, warnings };
}

export function classifyScriptFile(fileName: string): { name: string; className: ScriptClass; init: boolean } | null {
  const m = /^(.*?)(\.server|\.client)?\.(lua|luau)$/i.exec(fileName);
  if (!m) return null;
  const stem = m[1]!;
  if (!stem || stem.endsWith(".meta") || stem.endsWith(".model")) return null;
  const kind = (m[2] ?? "").toLowerCase();
  const className: ScriptClass = kind === ".server" ? "Script" : kind === ".client" ? "LocalScript" : "ModuleScript";
  return { name: stem, className, init: stem.toLowerCase() === "init" };
}

export function desiredInstances(mapping: ProjectMapping, files: string[], dirs: string[]): { instances: DesiredInstance[]; ambiguous: string[] } {
  const out = new Map<string, DesiredInstance>();
  const ambiguous: string[] = [];
  const add = (d: DesiredInstance) => {
    const k = d.instancePath.join("\u0001");
    const prev = out.get(k);
    if (prev && (prev.file !== d.file || prev.className !== d.className)) {
      if (prev.className === "Folder" && d.className !== "Folder") {
        out.set(k, d);
        return;
      }
      if (d.className === "Folder") return;
      ambiguous.push(`${d.instancePath.join(".")} is produced by both ${prev.file} and ${d.file}`);
      return;
    }
    out.set(k, d);
  };
  mapping.roots.forEach((r, ri) => {
    if (r.isFile) {
      const f = files.find((x) => pathKey(x) === pathKey(r.fsPath));
      const c = f ? classifyScriptFile(f.split("/").pop()!) : null;
      if (f && c) add({ instancePath: r.instancePath, className: c.className, file: f, dir: null, rootIndex: ri });
      return;
    }
    const prefix = pathKey(r.fsPath) + "/";
    for (const d of dirs) {
      if (!pathKey(d).startsWith(prefix)) continue;
      const rel = d.slice(prefix.length).split("/");
      add({ instancePath: [...r.instancePath, ...rel], className: "Folder", file: null, dir: d, rootIndex: ri });
    }
    for (const f of files) {
      const k = pathKey(f);
      const inRoot = k.startsWith(prefix);
      const isRootInit = !inRoot && pathKey(f.slice(0, f.lastIndexOf("/"))) === pathKey(r.fsPath);
      if (!inRoot && !isRootInit) continue;
      const parts = f.slice(r.fsPath.length + 1).split("/");
      const fileName = parts.pop()!;
      const c = classifyScriptFile(fileName);
      if (!c) continue;
      if (c.init) {
        if (parts.length === 0) {
          if (r.instancePath.length >= 2 && !SERVICES.has(r.instancePath[r.instancePath.length - 1]!))
            add({ instancePath: r.instancePath, className: c.className, file: f, dir: r.fsPath, rootIndex: ri });
          continue;
        }
        add({ instancePath: [...r.instancePath, ...parts], className: c.className, file: f, dir: f.slice(0, f.lastIndexOf("/")), rootIndex: ri });
      } else add({ instancePath: [...r.instancePath, ...parts, c.name], className: c.className, file: f, dir: null, rootIndex: ri });
    }
  });
  const seen = new Map<string, string>();
  for (const d of out.values()) {
    const k = d.instancePath.map((s) => s.toLowerCase()).join("\u0001");
    const exact = d.instancePath.join("\u0001");
    const prev = seen.get(k);
    if (prev && prev !== exact) ambiguous.push(`${d.instancePath.join(".")} differs only by case from another instance`);
    seen.set(k, exact);
  }
  return { instances: [...out.values()], ambiguous };
}

export function rootFor(mapping: ProjectMapping, instancePath: string[]): { root: MappingRoot; index: number } | null {
  let best: { root: MappingRoot; index: number } | null = null;
  mapping.roots.forEach((r, i) => {
    if (r.instancePath.length > instancePath.length) return;
    for (let k = 0; k < r.instancePath.length; k++) if (r.instancePath[k] !== instancePath[k]) return;
    if (!best || r.instancePath.length > best.root.instancePath.length) best = { root: r, index: i };
  });
  return best;
}

export function fileForInstance(mapping: ProjectMapping, instancePath: string[], className: string, preferExt = ".luau", hasScriptChildren = false): string | null {
  const r = rootFor(mapping, instancePath);
  if (!r) return null;
  if (r.root.isFile) return instancePath.length === r.root.instancePath.length ? r.root.fsPath : null;
  const rel = instancePath.slice(r.root.instancePath.length);
  const suffix = className === "Script" ? ".server" : className === "LocalScript" ? ".client" : className === "ModuleScript" ? "" : null;
  if (className === "Folder") return rel.length ? [r.root.fsPath, ...rel].join("/") : null;
  if (suffix === null) return null;
  for (const seg of rel) if (/[<>:"/\\|?*]/.test(seg) || /[. ]$/.test(seg) || !seg) return null;
  if (rel.length === 0) return `${r.root.fsPath}/init${suffix}${preferExt}`;
  if (hasScriptChildren) return [r.root.fsPath, ...rel, `init${suffix}${preferExt}`].join("/");
  const name = rel[rel.length - 1]!;
  return [r.root.fsPath, ...rel.slice(0, -1), `${name}${suffix}${preferExt}`].join("/");
}

export function preferredExtension(files: string[]): ".luau" | ".lua" {
  let lua = 0;
  let luau = 0;
  for (const f of files) {
    if (/\.luau$/i.test(f)) luau++;
    else if (/\.lua$/i.test(f)) lua++;
  }
  return lua > luau ? ".lua" : ".luau";
}
