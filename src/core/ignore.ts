import fs from "node:fs";
import path from "node:path";
import ignoreFactory from "ignore";

export const SECURITY_IGNORES = [
  ".git/",
  ".env",
  ".env.*",
  "*.pem",
  "*.key",
  "*.pfx",
  "*.p12",
  "id_rsa*",
  "id_ed25519*",
  ".nexus/",
  ".claude/settings.local.json",
  ".cloudflared/",
  "*.nexus-tmp-*",
  ".nexus-tmp-*",
];

export const DEFAULT_IGNORES = [
  "node_modules/",
  "target/",
  "dist/",
  "build/",
  ".cache/",
  "*.log",
  "*.tmp",
  "*.temp",
  "*.swp",
  "*~",
  ".#*",
  "#*#",
  "Thumbs.db",
  "desktop.ini",
  ".DS_Store",
  ".vscode/",
  ".idea/",
  "*.rbxl",
  "*.rbxlx",
  "*.rbxl.lock",
  "*.rbxlx.lock",
  "sourcemap.json",
  ".mcp.json",
  ".claude/settings.local.json",
];

export const DEFAULT_ALLOWED_EXTENSIONS = [
  ".lua", ".luau", ".json", ".toml", ".yaml", ".yml", ".md", ".txt", ".csv",
  ".gitignore", ".nexusignore", ".editorconfig", ".luaurc", ".selene", ".stylua",
];

export interface SyncRulesOptions {
  allowExtensions?: string[];
  extraIgnores?: string[];
}

export class SyncRules {
  private security = ignoreFactory().add(SECURITY_IGNORES);
  private user = ignoreFactory().add(DEFAULT_IGNORES);
  private allowExt: Set<string>;

  constructor(private readonly root: string | null, opts: SyncRulesOptions = {}) {
    this.allowExt = new Set([...DEFAULT_ALLOWED_EXTENSIONS, ...(opts.allowExtensions ?? [])].map((e) => e.toLowerCase()));
    if (opts.extraIgnores?.length) this.user.add(opts.extraIgnores);
    this.reloadNexusIgnore();
  }

  reloadNexusIgnore(): void {
    this.user = ignoreFactory().add(DEFAULT_IGNORES);
    if (!this.root) return;
    const f = path.join(this.root, ".nexusignore");
    try {
      const txt = fs.readFileSync(f, "utf8");
      this.user.add(txt);
    } catch {
    }
  }

  isIgnored(rel: string, isDir: boolean): boolean {
    const p = isDir ? rel.replace(/\/?$/, "/") : rel;
    if (this.security.ignores(p)) return true;
    const segs = rel.split("/");
    for (let i = 1; i < segs.length; i++) {
      const parent = segs.slice(0, i).join("/") + "/";
      if (this.security.ignores(parent) || this.user.ignores(parent)) return true;
    }
    if (this.user.ignores(p)) return true;
    if (!isDir) {
      const base = segs[segs.length - 1]!.toLowerCase();
      const ext = base.includes(".") ? base.slice(base.lastIndexOf(".")) : "";
      if (!this.allowExt.has(ext) && !this.allowExt.has(base)) return true;
    }
    return false;
  }

  isSecurityIgnored(rel: string, isDir: boolean): boolean {
    const p = isDir ? rel.replace(/\/?$/, "/") : rel;
    if (this.security.ignores(p)) return true;
    const segs = rel.split("/");
    for (let i = 1; i < segs.length; i++) if (this.security.ignores(segs.slice(0, i).join("/") + "/")) return true;
    return false;
  }
}
