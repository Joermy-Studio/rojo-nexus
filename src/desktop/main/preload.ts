import { contextBridge, ipcRenderer } from "electron";

type Listener = (e: { type: string; payload: unknown }) => void;

contextBridge.exposeInMainWorld("nexus", {
  invoke: async (method: string, params?: Record<string, unknown>) => {
    const r = (await ipcRenderer.invoke("nexus:invoke", method, params ?? {})) as { ok: boolean; result?: unknown; error?: string };
    if (!r.ok) throw new Error(r.error ?? "unknown error");
    return r.result;
  },
  on: (cb: Listener) => {
    const h = (_: unknown, e: { type: string; payload: unknown }) => cb(e);
    ipcRenderer.on("nexus:event", h);
    return () => ipcRenderer.removeListener("nexus:event", h);
  },
});
