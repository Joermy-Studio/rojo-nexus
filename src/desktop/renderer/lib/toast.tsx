import { createContext, useCallback, useContext, useMemo, useRef, useState, type ReactNode } from "react";
import { X, CircleAlert, CircleCheck, Info, TriangleAlert } from "lucide-react";

export type ToastKind = "error" | "success" | "info" | "warning";

export interface Toast {
  id: number;
  kind: ToastKind;
  title: string;
  body?: string;
}

interface ToastApi {
  push(kind: ToastKind, title: string, body?: string): void;
  error(title: string, body?: string): void;
  success(title: string, body?: string): void;
  info(title: string, body?: string): void;
}

const ToastCtx = createContext<ToastApi | null>(null);

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const nextId = useRef(1);
  const dismiss = useCallback((id: number) => setToasts((t) => t.filter((x) => x.id !== id)), []);
  const push = useCallback(
    (kind: ToastKind, title: string, body?: string) => {
      const id = nextId.current++;
      setToasts((t) => [...t.slice(-5), { id, kind, title, body }]);
      window.setTimeout(() => dismiss(id), kind === "error" ? 9000 : 5000);
    },
    [dismiss],
  );
  const api = useMemo<ToastApi>(
    () => ({
      push,
      error: (t, b) => push("error", t, b),
      success: (t, b) => push("success", t, b),
      info: (t, b) => push("info", t, b),
    }),
    [push],
  );
  return (
    <ToastCtx.Provider value={api}>
      {children}
      <div className="toasts" role="status" aria-live="polite">
        {toasts.map((t) => (
          <div key={t.id} className={`toast toast-${t.kind}`}>
            <span className="toast-icon">
              {t.kind === "error" ? <CircleAlert size={16} /> : t.kind === "success" ? <CircleCheck size={16} /> : t.kind === "warning" ? <TriangleAlert size={16} /> : <Info size={16} />}
            </span>
            <div className="toast-text">
              <div className="toast-title">{t.title}</div>
              {t.body ? <div className="toast-body">{t.body}</div> : null}
            </div>
            <button className="icon-btn" onClick={() => dismiss(t.id)} aria-label="Dismiss">
              <X size={14} />
            </button>
          </div>
        ))}
      </div>
    </ToastCtx.Provider>
  );
}

export function useToast(): ToastApi {
  const c = useContext(ToastCtx);
  if (!c) throw new Error("useToast outside ToastProvider");
  return c;
}
