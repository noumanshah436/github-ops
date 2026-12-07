import { useEffect, useMemo, useRef, useState } from "react";

interface Props {
  label: string;
  value: string;
  branches: string[];
  onChange: (branch: string) => void;
  placeholder?: string;
}

/** GitHub-style branch dropdown: a button that opens a type-to-filter list. */
export function BranchPicker({ label, value, branches, onChange, placeholder = "Choose a branch…" }: Props) {
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState("");
  const [active, setActive] = useState(0);
  const root = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLUListElement>(null);

  const matches = useMemo(() => {
    const q = filter.trim().toLowerCase();
    if (!q) return branches;
    // Prefix matches first, then substring matches, as GitHub ranks them.
    const starts = branches.filter((b) => b.toLowerCase().startsWith(q));
    const contains = branches.filter((b) => !b.toLowerCase().startsWith(q) && b.toLowerCase().includes(q));
    return [...starts, ...contains];
  }, [branches, filter]);

  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      if (!root.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onDoc);
    return () => document.removeEventListener("mousedown", onDoc);
  }, [open]);

  useEffect(() => setActive(0), [filter, open]);

  useEffect(() => {
    list.current?.children[active]?.scrollIntoView({ block: "nearest" });
  }, [active]);

  const choose = (b: string) => {
    onChange(b);
    setOpen(false);
    setFilter("");
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActive((i) => Math.min(i + 1, matches.length - 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActive((i) => Math.max(i - 1, 0));
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (matches[active]) choose(matches[active]);
    } else if (e.key === "Escape") {
      setOpen(false);
    }
  };

  return (
    <div className="branch-picker" ref={root}>
      <button type="button" className="btn btn-sm" onClick={() => setOpen((o) => !o)}>
        <span className="muted">{label}:</span> <strong>{value || placeholder}</strong> ▾
      </button>
      {open && (
        <div className="branch-menu">
          <div className="branch-menu-header">Choose a {label} ref</div>
          <div className="branch-menu-filter">
            <input
              autoFocus
              className="input input-sm"
              placeholder="Find a branch"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              onKeyDown={onKeyDown}
            />
          </div>
          <ul className="branch-menu-list" ref={list}>
            {matches.length === 0 && <li className="branch-menu-empty muted small">Nothing to show</li>}
            {matches.map((b, i) => (
              <li
                key={b}
                className={`branch-menu-item${i === active ? " active" : ""}`}
                onMouseEnter={() => setActive(i)}
                onMouseDown={(e) => {
                  e.preventDefault();
                  choose(b);
                }}
              >
                <span className="branch-check">{b === value ? "✓" : ""}</span>
                <span className="mono">{b}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
