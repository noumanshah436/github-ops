import { useEffect, useRef, type FormEvent, type ReactNode } from "react";

const FOCUSABLE = 'input:not([disabled]), select:not([disabled]), textarea:not([disabled]), button:not([disabled]), a[href]';

/** A small modal form, closed with Escape, Cancel or a click outside. */
export function Dialog({
  title,
  children,
  submitLabel,
  busy,
  disabled,
  danger,
  onSubmit,
  onClose,
}: {
  title: string;
  children: ReactNode;
  submitLabel: string;
  busy?: boolean;
  disabled?: boolean;
  danger?: boolean;
  onSubmit: () => void;
  onClose: () => void;
}) {
  const form = useRef<HTMLFormElement>(null);

  // Focus moves into the dialog on open and back to whatever had it (e.g. the button that
  // opened it) on close.
  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    if (!form.current?.contains(document.activeElement)) {
      form.current?.querySelector<HTMLElement>(FOCUSABLE)?.focus();
    }
    return () => opener?.focus?.();
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !busy) onClose();
      // Keep Tab inside the dialog while it's open.
      if (e.key === "Tab" && form.current) {
        const items = [...form.current.querySelectorAll<HTMLElement>(FOCUSABLE)];
        if (!items.length) return;
        const first = items[0];
        const last = items[items.length - 1];
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [busy, onClose]);

  // Every way of closing goes through here, so nothing closes the dialog while it's busy.
  const close = () => {
    if (!busy) onClose();
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!busy && !disabled) onSubmit();
  };

  return (
    <div className="dialog-backdrop" onMouseDown={(e) => e.target === e.currentTarget && close()}>
      <form ref={form} className="dialog" role="dialog" aria-modal="true" aria-label={title} onSubmit={submit}>
        <div className="dialog-header">
          <strong>{title}</strong>
          <button type="button" className="icon-btn" onClick={close} disabled={busy} aria-label="Close">
            ✕
          </button>
        </div>
        <div className="dialog-body">{children}</div>
        <div className="dialog-footer">
          <button type="button" className="btn" onClick={close} disabled={busy}>
            Cancel
          </button>
          <button type="submit" className={`btn ${danger ? "btn-danger" : "btn-primary"}`} disabled={busy || disabled}>
            {busy ? "Working…" : submitLabel}
          </button>
        </div>
      </form>
    </div>
  );
}
