import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { call, errMsg, hasBridge, type AuditEvent, type GuardDetail, type JoinPlan, type NexusEvent, type NotifyEvent, type Settings, type Status, type UiPrefs } from "./api";
import { useToast, type ToastKind } from "./toast";

export type PageId =
  | "overview" | "projects" | "hostjoin" | "activity" | "files" | "developers" | "agents" | "tasks"
  | "conflicts" | "history" | "backups" | "studio" | "network" | "settings" | "diagnostics";

interface NexusCtx {
  bridge: boolean;
  status: Status | null;
  statusError: string | null;
  refreshStatus(): Promise<void>;
  prefs: UiPrefs | null;
  setPrefs(p: Partial<UiPrefs>): Promise<void>;
  settings: Settings | null;
  saveSettings(patch: Partial<Settings>): Promise<Settings>;
  reloadSettings(): Promise<void>;
  joinPlan: JoinPlan | null;
  guard: GuardDetail | null;
  audit: AuditEvent[];
  subscribe(cb: (e: NexusEvent) => void): () => void;
  page: PageId;
  pageArg: string | null;
  navigate(page: PageId, arg?: string | null): void;
  wizardOpen: boolean;
  setWizardOpen(open: boolean): void;
}

const Ctx = createContext<NexusCtx | null>(null);

const NOTIFY_KIND: Record<string, ToastKind> = {
  conflict: "warning",
  hostDown: "error",
  guard: "warning",
  restore: "info",
  tunnel: "warning",
  studio: "info",
  tasks: "info",
  info: "info",
};

export function NexusProvider({ children }: { children: ReactNode }) {
  const toast = useToast();
  const bridge = hasBridge();
  const [status, setStatus] = useState<Status | null>(null);
  const [statusError, setStatusError] = useState<string | null>(bridge ? null : "Backend bridge not available. Start Rojo Nexus through Electron.");
  const [prefs, setPrefsState] = useState<UiPrefs | null>(null);
  const [settings, setSettings] = useState<Settings | null>(null);
  const [joinPlan, setJoinPlan] = useState<JoinPlan | null>(null);
  const [guard, setGuard] = useState<GuardDetail | null>(null);
  const [audit, setAudit] = useState<AuditEvent[]>([]);
  const [page, setPage] = useState<PageId>("overview");
  const [pageArg, setPageArg] = useState<string | null>(null);
  const [wizardOpen, setWizardOpen] = useState(false);
  const wizardDecided = useRef(false);
  const subs = useRef(new Set<(e: NexusEvent) => void>());

  const refreshStatus = useCallback(async () => {
    try {
      setStatus(await call<Status>("status"));
      setStatusError(null);
    } catch (e) {
      setStatusError(errMsg(e));
    }
  }, []);

  const reloadSettings = useCallback(async () => {
    try {
      setSettings(await call<Settings>("settings.get"));
    } catch (e) {
      toast.error("Could not load settings", errMsg(e));
    }
  }, [toast]);

  const setPrefs = useCallback(async (p: Partial<UiPrefs>) => {
    const next = await call<UiPrefs>("ui.setPrefs", p);
    setPrefsState(next);
  }, []);

  const saveSettings = useCallback(async (patch: Partial<Settings>) => {
    const next = await call<Settings>("settings.set", patch);
    setSettings(next);
    return next;
  }, []);

  useEffect(() => {
    if (!bridge) return;
    void refreshStatus();
    void reloadSettings();
    call<UiPrefs>("ui.prefs")
      .then(setPrefsState)
      .catch((e) => {
        toast.error("Could not load UI preferences", errMsg(e));
        setPrefsState({ minimizeToTray: true, theme: "dark", firstRunDone: true });
      });
    const off = window.nexus!.on((e) => {
      switch (e.type) {
        case "status":
          setStatus(e.payload as Status);
          setStatusError(null);
          break;
        case "notify": {
          const n = e.payload as NotifyEvent;
          toast.push(NOTIFY_KIND[n.kind] ?? "info", n.title, n.body);
          break;
        }
        case "session":
          if (!e.payload) {
            setJoinPlan(null);
            setGuard(null);
          }
          void refreshStatus();
          break;
        case "engine:joinPlan":
          setJoinPlan(e.payload as JoinPlan);
          break;
        case "engine:guard":
          setGuard(e.payload as GuardDetail);
          break;
        case "audit":
          setAudit((a) => [e.payload as AuditEvent, ...a].slice(0, 300));
          break;
        case "settings":
          if (e.payload) setSettings(e.payload as Settings);
          break;
        default:
          break;
      }
      for (const s of subs.current) {
        try {
          s(e);
        } catch {
        }
      }
    });
    return off;
  }, [bridge, refreshStatus, reloadSettings, toast]);

  const syncState = status?.sync?.state;
  const hasGuard = !!status?.sync?.guard;
  useEffect(() => {
    if (status && syncState !== "join_review") setJoinPlan(null);
  }, [status, syncState]);
  useEffect(() => {
    if (status && !hasGuard) setGuard(null);
  }, [status, hasGuard]);

  const lastPlanFetch = useRef(0);
  const lastGuardFetch = useRef(0);
  useEffect(() => {
    if (syncState !== "join_review" || joinPlan || Date.now() - lastPlanFetch.current < 5000) return;
    lastPlanFetch.current = Date.now();
    call<JoinPlan | null>("join.plan")
      .then((p) => {
        if (p) setJoinPlan(p);
      })
      .catch(() => undefined);
  }, [status, syncState, joinPlan]);
  useEffect(() => {
    if (!hasGuard || guard || Date.now() - lastGuardFetch.current < 5000) return;
    lastGuardFetch.current = Date.now();
    call<GuardDetail | null>("guard.details")
      .then((g) => {
        if (g) setGuard(g);
      })
      .catch(() => undefined);
  }, [status, hasGuard, guard]);

  useEffect(() => {
    if (wizardDecided.current || !prefs || !status) return;
    wizardDecided.current = true;
    if (!prefs.firstRunDone && !status.session) setWizardOpen(true);
  }, [prefs, status]);

  useEffect(() => {
    document.documentElement.dataset.theme = prefs?.theme ?? "dark";
  }, [prefs?.theme]);

  const subscribe = useCallback((cb: (e: NexusEvent) => void) => {
    subs.current.add(cb);
    return () => {
      subs.current.delete(cb);
    };
  }, []);

  const navigate = useCallback((p: PageId, arg: string | null = null) => {
    setPage(p);
    setPageArg(arg);
  }, []);

  const value = useMemo<NexusCtx>(
    () => ({ bridge, status, statusError, refreshStatus, prefs, setPrefs, settings, saveSettings, reloadSettings, joinPlan, guard, audit, subscribe, page, pageArg, navigate, wizardOpen, setWizardOpen }),
    [bridge, status, statusError, refreshStatus, prefs, setPrefs, settings, saveSettings, reloadSettings, joinPlan, guard, audit, subscribe, page, pageArg, navigate, wizardOpen],
  );
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useNexus(): NexusCtx {
  const c = useContext(Ctx);
  if (!c) throw new Error("useNexus outside NexusProvider");
  return c;
}

export function useEvent(types: string[], cb: (payload: any, type: string) => void) {
  const { subscribe } = useNexus();
  const ref = useRef(cb);
  ref.current = cb;
  const key = types.join("|");
  useEffect(() => {
    const set = new Set(key.split("|"));
    return subscribe((e) => {
      if (set.has(e.type)) ref.current(e.payload, e.type);
    });
  }, [key, subscribe]);
}

export interface CallState<T> {
  data: T | undefined;
  error: string | null;
  loading: boolean;
  reload(): Promise<void>;
  setData(d: T | undefined): void;
}

export function useCall<T>(method: string | null, params?: Record<string, unknown>, deps: unknown[] = []): CallState<T> {
  const [data, setData] = useState<T | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState<boolean>(!!method);
  const seq = useRef(0);
  const key = JSON.stringify(params ?? {});
  const reload = useCallback(async () => {
    if (!method) {
      setLoading(false);
      return;
    }
    const n = ++seq.current;
    setLoading(true);
    try {
      const d = await call<T>(method, JSON.parse(key));
      if (n === seq.current) {
        setData(d);
        setError(null);
      }
    } catch (e) {
      if (n === seq.current) setError(errMsg(e));
    } finally {
      if (n === seq.current) setLoading(false);
    }
  }, [method, key]);
  useEffect(() => {
    void reload();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reload, ...deps]);
  return { data, error, loading, reload, setData };
}

export function useNow(ms = 1000): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now()), ms);
    return () => window.clearInterval(t);
  }, [ms]);
  return now;
}

export function useThrottled(fn: () => void, ms: number): () => void {
  const ref = useRef(fn);
  ref.current = fn;
  const last = useRef(0);
  const timer = useRef<number | null>(null);
  useEffect(() => () => {
    if (timer.current) window.clearTimeout(timer.current);
  }, []);
  return useCallback(() => {
    const now = Date.now();
    const wait = ms - (now - last.current);
    if (wait <= 0) {
      last.current = now;
      ref.current();
    } else if (!timer.current) {
      timer.current = window.setTimeout(() => {
        timer.current = null;
        last.current = Date.now();
        ref.current();
      }, wait);
    }
  }, [ms]);
}
