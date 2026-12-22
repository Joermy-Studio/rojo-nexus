import { useEffect, useState, type ReactNode, type MouseEvent, type CSSProperties } from "react";
import { X, Loader2, Copy, Check, CircleAlert } from "lucide-react";
import { call, errMsg } from "../lib/api";
import { useToast } from "../lib/toast";
import type { Tone } from "../lib/derive";

type Variant = "primary" | "secondary" | "danger" | "ghost";

export interface ButtonProps {
  variant?: Variant;
  size?: "sm" | "md";
  icon?: ReactNode;
  loading?: boolean;
  disabled?: boolean;
  title?: string;
  type?: "button" | "submit";
  className?: string;
  children?: ReactNode;
  onClick?: (e: MouseEvent<HTMLButtonElement>) => void;
}

export function Button({ variant = "secondary", size = "md", icon, loading, disabled, title, type = "button", className, children, onClick }: ButtonProps) {
  return (
    <button type={type} className={`btn btn-${variant} btn-${size} ${className ?? ""}`} disabled={disabled || loading} title={title} onClick={onClick}>
      {loading ? <Loader2 size={size === "sm" ? 13 : 15} className="spin" /> : icon}
      {children ? <span>{children}</span> : null}
    </button>
  );
}

export interface ConfirmSpec {
  title: string;
  body: ReactNode;
  confirmLabel?: string;
  danger?: boolean;
}

export interface ActionButtonProps extends Omit<ButtonProps, "onClick" | "loading"> {
  action: () => Promise<unknown>;
  success?: string | ((r: any) => string | null);
  errorTitle?: string;
  confirm?: ConfirmSpec;
  onDone?: (r: any) => void;
}

export function ActionButton({ action, success, errorTitle, confirm, onDone, ...rest }: ActionButtonProps) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [asking, setAsking] = useState(false);
  const run = async () => {
    setBusy(true);
    try {
      const r = await action();
      const msg = typeof success === "function" ? success(r) : success;
      if (msg) toast.success(msg);
      onDone?.(r);
    } catch (e) {
      toast.error(errorTitle ?? "Action failed", errMsg(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <Button {...rest} loading={busy} onClick={() => (confirm ? setAsking(true) : void run())} />
      {confirm ? (
        <ConfirmModal
          open={asking}
          title={confirm.title}
          confirmLabel={confirm.confirmLabel}
          danger={confirm.danger}
          onCancel={() => setAsking(false)}
          onConfirm={() => {
            setAsking(false);
            void run();
          }}
        >
          {confirm.body}
        </ConfirmModal>
      ) : null}
    </>
  );
}

export function CopyButton({ text, label = "Copy", size = "sm", disabled }: { text: string | null | undefined; label?: string; size?: "sm" | "md"; disabled?: boolean }) {
  const toast = useToast();
  const [done, setDone] = useState(false);
  return (
    <Button
      size={size}
      disabled={disabled || !text}
      icon={done ? <Check size={13} /> : <Copy size={13} />}
      onClick={async () => {
        try {
          await call("clipboard.write", { text: text ?? "" });
          setDone(true);
          window.setTimeout(() => setDone(false), 1500);
        } catch (e) {
          toast.error("Copy failed", errMsg(e));
        }
      }}
    >
      {done ? "Copied" : label}
    </Button>
  );
}

export function Card({ title, subtitle, icon, actions, children, className, flush, style }: { title?: ReactNode; subtitle?: ReactNode; icon?: ReactNode; actions?: ReactNode; children?: ReactNode; className?: string; flush?: boolean; style?: CSSProperties }) {
  return (
    <section className={`card ${className ?? ""}`} style={style}>
      {title || actions || subtitle ? (
        <header className="card-head">
          <div className="card-title-wrap">
            {icon ? <span className="card-icon">{icon}</span> : null}
            <div>
              {title ? <h3 className="card-title">{title}</h3> : null}
              {subtitle ? <div className="card-sub">{subtitle}</div> : null}
            </div>
          </div>
          {actions ? <div className="card-actions">{actions}</div> : null}
        </header>
      ) : null}
      <div className={flush ? "card-body flush" : "card-body"}>{children}</div>
    </section>
  );
}

export function PageHeader({ title, description, actions }: { title: string; description?: ReactNode; actions?: ReactNode }) {
  return (
    <div className="page-head">
      <div>
        <h1>{title}</h1>
        {description ? <p className="page-desc">{description}</p> : null}
      </div>
      {actions ? <div className="page-actions">{actions}</div> : null}
    </div>
  );
}

export function Stat({ label, value, sub, tone = "neutral", icon, onClick }: { label: string; value: ReactNode; sub?: ReactNode; tone?: Tone; icon?: ReactNode; onClick?: () => void }) {
  return (
    <div className={`stat stat-${tone} ${onClick ? "clickable" : ""}`} onClick={onClick} role={onClick ? "button" : undefined} tabIndex={onClick ? 0 : undefined}>
      <div className="stat-label">
        {icon}
        <span>{label}</span>
      </div>
      <div className="stat-value">{value}</div>
      {sub ? <div className="stat-sub">{sub}</div> : null}
    </div>
  );
}

export function Badge({ tone = "neutral", children, title, mono }: { tone?: Tone; children: ReactNode; title?: string; mono?: boolean }) {
  return (
    <span className={`badge badge-${tone} ${mono ? "mono" : ""}`} title={title}>
      {children}
    </span>
  );
}

export function StatusPill({ tone, label, pulse, title }: { tone: Tone; label: string; pulse?: boolean; title?: string }) {
  return (
    <span className={`pill pill-${tone}`} title={title}>
      <span className={`dot ${pulse ? "pulse" : ""}`} />
      {label}
    </span>
  );
}

export function Dot({ tone }: { tone: Tone }) {
  return <span className={`dot dot-${tone}`} />;
}

export function Spinner({ label }: { label?: string }) {
  return (
    <span className="spinner">
      <Loader2 size={15} className="spin" />
      {label ? <span>{label}</span> : null}
    </span>
  );
}

export function ErrorNote({ message, title }: { message: string | null | undefined; title?: string }) {
  if (!message) return null;
  return (
    <div className="note note-danger">
      <CircleAlert size={15} />
      <div>
        {title ? <strong>{title}: </strong> : null}
        {message}
      </div>
    </div>
  );
}

export function Note({ tone = "info", icon, children }: { tone?: Tone; icon?: ReactNode; children: ReactNode }) {
  return (
    <div className={`note note-${tone}`}>
      {icon}
      <div>{children}</div>
    </div>
  );
}

export function EmptyState({ icon, title, body, action }: { icon?: ReactNode; title: string; body?: ReactNode; action?: ReactNode }) {
  return (
    <div className="empty">
      {icon ? <div className="empty-icon">{icon}</div> : null}
      <div className="empty-title">{title}</div>
      {body ? <div className="empty-body">{body}</div> : null}
      {action ? <div className="empty-action">{action}</div> : null}
    </div>
  );
}

export function Modal({ open, title, onClose, children, footer, width = 560, dismissable = true }: { open: boolean; title: ReactNode; onClose: () => void; children: ReactNode; footer?: ReactNode; width?: number; dismissable?: boolean }) {
  useEffect(() => {
    if (!open || !dismissable) return;
    const h = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", h);
    return () => window.removeEventListener("keydown", h);
  }, [open, onClose, dismissable]);
  if (!open) return null;
  return (
    <div className="modal-backdrop" onMouseDown={(e) => dismissable && e.target === e.currentTarget && onClose()}>
      <div className="modal" style={{ width: `min(${width}px, calc(100vw - 48px))` }} role="dialog" aria-modal="true">
        <header className="modal-head">
          <h2>{title}</h2>
          {dismissable ? (
            <button className="icon-btn" onClick={onClose} aria-label="Close">
              <X size={16} />
            </button>
          ) : null}
        </header>
        <div className="modal-body">{children}</div>
        {footer ? <footer className="modal-foot">{footer}</footer> : null}
      </div>
    </div>
  );
}

export function ConfirmModal({ open, title, children, confirmLabel = "Confirm", danger, onConfirm, onCancel, busy, confirmDisabled }: { open: boolean; title: string; children: ReactNode; confirmLabel?: string; danger?: boolean; onConfirm: () => void; onCancel: () => void; busy?: boolean; confirmDisabled?: boolean }) {
  return (
    <Modal
      open={open}
      title={title}
      onClose={onCancel}
      width={480}
      footer={
        <>
          <Button variant="ghost" onClick={onCancel} disabled={busy}>
            Cancel
          </Button>
          <Button variant={danger ? "danger" : "primary"} onClick={onConfirm} loading={busy} disabled={confirmDisabled}>
            {confirmLabel}
          </Button>
        </>
      }
    >
      <div className="confirm-body">{children}</div>
    </Modal>
  );
}

export interface Column<T> {
  key: string;
  header: ReactNode;
  render: (row: T) => ReactNode;
  width?: string;
  align?: "left" | "right" | "center";
  className?: string;
}

export function Table<T>({ columns, rows, rowKey, empty, onRowClick, selectedKey, compact }: { columns: Column<T>[]; rows: T[]; rowKey: (r: T) => string; empty?: ReactNode; onRowClick?: (r: T) => void; selectedKey?: string | null; compact?: boolean }) {
  return (
    <div className="table-wrap">
      <table className={`table ${compact ? "compact" : ""}`}>
        <thead>
          <tr>
            {columns.map((c) => (
              <th key={c.key} style={{ width: c.width, textAlign: c.align }}>
                {c.header}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => {
            const k = rowKey(r);
            return (
              <tr key={k} className={`${onRowClick ? "clickable" : ""} ${selectedKey === k ? "selected" : ""}`} onClick={onRowClick ? () => onRowClick(r) : undefined}>
                {columns.map((c) => (
                  <td key={c.key} style={{ textAlign: c.align }} className={c.className}>
                    {c.render(r)}
                  </td>
                ))}
              </tr>
            );
          })}
        </tbody>
      </table>
      {rows.length === 0 ? <div className="table-empty">{empty ?? "Nothing here yet."}</div> : null}
    </div>
  );
}

export function Field({ label, hint, children, inline }: { label: ReactNode; hint?: ReactNode; children: ReactNode; inline?: boolean }) {
  return (
    <label className={`field ${inline ? "inline" : ""}`}>
      <span className="field-label">{label}</span>
      {children}
      {hint ? <span className="field-hint">{hint}</span> : null}
    </label>
  );
}

export function Toggle({ checked, onChange, label, disabled, hint }: { checked: boolean; onChange: (v: boolean) => void; label: ReactNode; disabled?: boolean; hint?: ReactNode }) {
  return (
    <label className={`toggle ${disabled ? "disabled" : ""}`}>
      <input type="checkbox" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
      <span className="toggle-track">
        <span className="toggle-thumb" />
      </span>
      <span className="toggle-text">
        <span>{label}</span>
        {hint ? <span className="field-hint">{hint}</span> : null}
      </span>
    </label>
  );
}

export function Checkbox({ checked, onChange, label, disabled }: { checked: boolean; onChange: (v: boolean) => void; label: ReactNode; disabled?: boolean }) {
  return (
    <label className={`checkbox ${disabled ? "disabled" : ""}`}>
      <input type="checkbox" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
      <span>{label}</span>
    </label>
  );
}

export function KV({ items }: { items: Array<[ReactNode, ReactNode] | null | false> }) {
  return (
    <dl className="kv">
      {items.filter(Boolean).map((it, i) => {
        const [k, v] = it as [ReactNode, ReactNode];
        return (
          <div className="kv-row" key={i}>
            <dt>{k}</dt>
            <dd>{v}</dd>
          </div>
        );
      })}
    </dl>
  );
}

export function Mono({ children, title }: { children: ReactNode; title?: string }) {
  return (
    <span className="mono" title={title}>
      {children}
    </span>
  );
}

export function Tabs<T extends string>({ value, onChange, tabs }: { value: T; onChange: (v: T) => void; tabs: Array<{ id: T; label: ReactNode; count?: number }> }) {
  return (
    <div className="tabs" role="tablist">
      {tabs.map((t) => (
        <button key={t.id} role="tab" aria-selected={value === t.id} className={`tab ${value === t.id ? "active" : ""}`} onClick={() => onChange(t.id)}>
          {t.label}
          {t.count !== undefined ? <span className="tab-count">{t.count}</span> : null}
        </button>
      ))}
    </div>
  );
}

export function Loading({ loading, error, children }: { loading: boolean; error: string | null; children: ReactNode }) {
  if (error) return <ErrorNote message={error} />;
  if (loading) return <Spinner label="Loading…" />;
  return <>{children}</>;
}
