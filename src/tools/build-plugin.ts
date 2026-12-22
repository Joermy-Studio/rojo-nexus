import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { buildPluginXml } from "../core/plugin-install";

const root = path.resolve(__dirname, "..", "..");
const src = path.join(root, "studio-plugin", "src");
const out = path.join(root, "plugin");
fs.mkdirSync(out, { recursive: true });
const xml = buildPluginXml(src);
fs.writeFileSync(path.join(out, "RojoNexusStudioPlugin.rbxmx"), xml);
console.log(`plugin/RojoNexusStudioPlugin.rbxmx (${xml.length} bytes)`);
try {
  execFileSync("rojo", ["build", path.join(root, "studio-plugin", "default.project.json"), "-o", path.join(out, "RojoNexusStudioPlugin.rbxm")], { stdio: "pipe", windowsHide: true });
  console.log("plugin/RojoNexusStudioPlugin.rbxm (rojo build)");
} catch {
  console.log("rojo CLI not available: only the .rbxmx was built (Studio loads both formats)");
}
