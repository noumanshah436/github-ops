import { useEffect, useMemo, useRef, useState } from "react";

import type { FileChange } from "../api/types";

/* ---------- patch parsing ---------- */

type LineKind = "add" | "del" | "ctx" | "hunk" | "note";

interface DiffLine {
  kind: LineKind;
  text: string;
  oldNo?: number;
  newNo?: number;
}

const HUNK_RE = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

function parsePatch(patch: string): DiffLine[] {
  const out: DiffLine[] = [];
  let oldNo = 0;
  let newNo = 0;
  for (const raw of patch.split("\n")) {
    const m = HUNK_RE.exec(raw);
    if (m) {
      oldNo = Number(m[1]);
      newNo = Number(m[2]);
      out.push({ kind: "hunk", text: raw });
    } else if (raw.startsWith("+")) {
      out.push({ kind: "add", text: raw.slice(1), newNo: newNo++ });
    } else if (raw.startsWith("-")) {
      out.push({ kind: "del", text: raw.slice(1), oldNo: oldNo++ });
    } else if (raw.startsWith("\\")) {
      out.push({ kind: "note", text: raw.slice(1).trim() });
    } else {
      out.push({ kind: "ctx", text: raw.slice(1), oldNo: oldNo++, newNo: newNo++ });
    }
  }
  return out;
}

interface SplitRow {
  left?: DiffLine;
  right?: DiffLine;
  full?: DiffLine; // hunk headers and notes span both sides
}

function toSplitRows(lines: DiffLine[]): SplitRow[] {
  const rows: SplitRow[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (line.kind === "hunk" || line.kind === "note") {
      rows.push({ full: line });
      i++;
    } else if (line.kind === "ctx") {
      rows.push({ left: line, right: line });
      i++;
    } else {
      // Pair a run of deletions with the run of additions that follows it.
      const dels: DiffLine[] = [];
      const adds: DiffLine[] = [];
      while (i < lines.length && lines[i].kind === "del") dels.push(lines[i++]);
      while (i < lines.length && lines[i].kind === "add") adds.push(lines[i++]);
      for (let k = 0; k < Math.max(dels.length, adds.length); k++) rows.push({ left: dels[k], right: adds[k] });
    }
  }
  return rows;
}

/* ---------- file tree ---------- */

interface TreeNode {
  name: string;
  path: string;
  dirs: Map<string, TreeNode>;
  files: FileChange[];
}

function buildTree(files: FileChange[]): TreeNode {
  const root: TreeNode = { name: "", path: "", dirs: new Map(), files: [] };
  for (const file of files) {
    const parts = file.filename.split("/");
    let node = root;
    for (const part of parts.slice(0, -1)) {
      let next = node.dirs.get(part);
      if (!next) {
        next = { name: part, path: node.path ? `${node.path}/${part}` : part, dirs: new Map(), files: [] };
        node.dirs.set(part, next);
      }
      node = next;
    }
    node.files.push(file);
  }
  return root;
}

/** Merge chains of single-child folders (`src/api/routes`) the way GitHub does. */
function compact(node: TreeNode): TreeNode {
  const dirs = new Map<string, TreeNode>();
  for (const child of node.dirs.values()) {
    let c = child;
    while (c.files.length === 0 && c.dirs.size === 1) {
      const only = [...c.dirs.values()][0];
      c = { ...only, name: `${c.name}/${only.name}` };
    }
    const done = compact(c);
    dirs.set(done.name, done);
  }
  return { ...node, dirs };
}

function fileId(filename: string): string {
  return `diff-${filename.replace(/[^a-zA-Z0-9_-]/g, "-")}`;
}

function baseName(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

const STATUS_ICON: Record<string, { icon: string; label: string }> = {
  added: { icon: "+", label: "Added" },
  removed: { icon: "−", label: "Deleted" },
  renamed: { icon: "→", label: "Renamed" },
  copied: { icon: "⧉", label: "Copied" },
  modified: { icon: "•", label: "Modified" },
  changed: { icon: "•", label: "Changed" },
  unchanged: { icon: "•", label: "Unchanged" },
};

function StatusBadge({ status }: { status: string }) {
  const s = STATUS_ICON[status] ?? STATUS_ICON.modified;
  return (
    <span className={`status-badge status-${status}`} title={s.label} aria-label={s.label}>
      {s.icon}
    </span>
  );
}

function TreeDir({
  node,
  depth,
  active,
  onSelect,
}: {
  node: TreeNode;
  depth: number;
  active: string | null;
  onSelect: (filename: string) => void;
}) {
  const [open, setOpen] = useState(true);
  const dirs = [...node.dirs.values()].sort((a, b) => a.name.localeCompare(b.name));
  const files = [...node.files].sort((a, b) => baseName(a.filename).localeCompare(baseName(b.filename)));
  const pad = (d: number) => ({ paddingLeft: 8 + d * 14 });
  return (
    <>
      {node.name && (
        <button type="button" className="tree-row tree-dir" style={pad(depth)} onClick={() => setOpen((v) => !v)} title={node.path}>
          <span className="chevron">{open ? "▾" : "▸"}</span>
          <span className="tree-folder">{open ? "📂" : "📁"}</span>
          <span className="tree-name">{node.name}</span>
        </button>
      )}
      {open && (
        <>
          {dirs.map((d) => (
            <TreeDir key={d.path} node={d} depth={node.name ? depth + 1 : depth} active={active} onSelect={onSelect} />
          ))}
          {files.map((f) => (
            <button
              type="button"
              key={f.filename}
              className={`tree-row tree-file${active === f.filename ? " active" : ""}`}
              style={pad(node.name ? depth + 1 : depth)}
              onClick={() => onSelect(f.filename)}
              title={f.filename}
            >
              <span className="chevron" />
              <span className="tree-name">{baseName(f.filename)}</span>
              <StatusBadge status={f.status} />
            </button>
          ))}
        </>
      )}
    </>
  );
}

function FileTree({
  files,
  active,
  onSelect,
}: {
  files: FileChange[];
  active: string | null;
  onSelect: (filename: string) => void;
}) {
  const [filter, setFilter] = useState("");
  const shown = useMemo(() => {
    const q = filter.trim().toLowerCase();
    return q ? files.filter((f) => f.filename.toLowerCase().includes(q)) : files;
  }, [files, filter]);
  const tree = useMemo(() => compact(buildTree(shown)), [shown]);
  return (
    <aside className="file-tree">
      <input
        className="input tree-filter"
        placeholder="Filter changed files"
        value={filter}
        onChange={(e) => setFilter(e.target.value)}
      />
      <nav className="tree-list">
        {shown.length ? (
          <TreeDir node={tree} depth={0} active={active} onSelect={onSelect} />
        ) : (
          <p className="muted small pad">No files match.</p>
        )}
      </nav>
    </aside>
  );
}

/* ---------- diff rendering ---------- */

function DiffStatBlocks({ additions, deletions }: { additions: number; deletions: number }) {
  const total = additions + deletions;
  const blocks = 5;
  const add = total ? Math.round((additions / total) * blocks) : 0;
  const del = total ? Math.min(blocks - add, Math.round((deletions / total) * blocks)) : 0;
  return (
    <span className="diffstat-blocks" aria-hidden>
      {Array.from({ length: blocks }, (_, i) => (
        <span key={i} className={i < add ? "b-add" : i < add + del ? "b-del" : "b-neutral"} />
      ))}
    </span>
  );
}

const SIGN: Record<LineKind, string> = { add: "+", del: "-", ctx: " ", hunk: "", note: "" };

function UnifiedTable({ lines }: { lines: DiffLine[] }) {
  return (
    <table className="diff-table">
      <tbody>
        {lines.map((l, i) =>
          l.kind === "hunk" || l.kind === "note" ? (
            <tr key={i} className={`dl-${l.kind}`}>
              <td className="ln" colSpan={2} />
              <td className="code">{l.text}</td>
            </tr>
          ) : (
            <tr key={i} className={`dl-${l.kind}`}>
              <td className="ln" data-ln={l.oldNo ?? ""} />
              <td className="ln" data-ln={l.newNo ?? ""} />
              <td className="code">
                <span className="sign">{SIGN[l.kind]}</span>
                {l.text}
              </td>
            </tr>
          ),
        )}
      </tbody>
    </table>
  );
}

function SplitSide({ line, side }: { line?: DiffLine; side: "old" | "new" }) {
  if (!line) {
    return (
      <>
        <td className="ln dl-empty" />
        <td className="code dl-empty" />
      </>
    );
  }
  const no = side === "old" ? line.oldNo : line.newNo;
  return (
    <>
      <td className={`ln dl-${line.kind}`} data-ln={no ?? ""} />
      <td className={`code dl-${line.kind}`}>
        <span className="sign">{SIGN[line.kind]}</span>
        {line.text}
      </td>
    </>
  );
}

function SplitTable({ lines }: { lines: DiffLine[] }) {
  const rows = useMemo(() => toSplitRows(lines), [lines]);
  return (
    <table className="diff-table split">
      <colgroup>
        <col className="ln-col" />
        <col />
        <col className="ln-col" />
        <col />
      </colgroup>
      <tbody>
        {rows.map((r, i) =>
          r.full ? (
            <tr key={i} className={`dl-${r.full.kind}`}>
              <td className="ln" />
              <td className="code" colSpan={3}>
                {r.full.text}
              </td>
            </tr>
          ) : (
            <tr key={i}>
              <SplitSide line={r.left} side="old" />
              <SplitSide line={r.right} side="new" />
            </tr>
          ),
        )}
      </tbody>
    </table>
  );
}

type Layout = "unified" | "split";

function FileDiff({
  file,
  open,
  layout,
  viewed,
  onViewed,
}: {
  file: FileChange;
  open: boolean;
  layout: Layout;
  viewed: boolean;
  onViewed: (v: boolean) => void;
}) {
  const [expanded, setExpanded] = useState(open);
  const [copied, setCopied] = useState(false);
  useEffect(() => setExpanded(open && !viewed), [open, viewed]);
  const lines = useMemo(() => (file.patch ? parsePatch(file.patch) : []), [file.patch]);
  const prev = file.previous_filename;

  const copyPath = () => {
    void navigator.clipboard.writeText(file.filename).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1200);
    });
  };

  return (
    <div className="diff-file" id={fileId(file.filename)}>
      <div className="diff-header">
        <button type="button" className="icon-btn" onClick={() => setExpanded((v) => !v)} aria-label={expanded ? "Collapse file" : "Expand file"}>
          <span className="chevron">{expanded ? "▾" : "▸"}</span>
        </button>
        <span className="diff-counts">
          <span className="add">+{file.additions}</span> <span className="del">−{file.deletions}</span>
        </span>
        <DiffStatBlocks additions={file.additions} deletions={file.deletions} />
        <span className="mono diff-filename" title={file.filename}>
          {prev && prev !== file.filename ? (
            <>
              <span className="muted">{prev}</span> → {file.filename}
            </>
          ) : (
            file.filename
          )}
        </span>
        <button type="button" className="icon-btn" onClick={copyPath} title="Copy file path">
          {copied ? "✓" : "⧉"}
        </button>
        <span className="spacer" />
        <label className={`viewed-toggle${viewed ? " on" : ""}`}>
          <input type="checkbox" checked={viewed} onChange={(e) => onViewed(e.target.checked)} />
          Viewed
        </label>
      </div>
      {expanded &&
        (file.patch ? (
          <div className="diff-body">{layout === "split" ? <SplitTable lines={lines} /> : <UnifiedTable lines={lines} />}</div>
        ) : (
          <p className="muted pad">
            {file.status === "renamed" && !file.additions && !file.deletions
              ? "File renamed without changes."
              : "Diff not shown (binary or too large)."}
          </p>
        ))}
    </div>
  );
}

export function DiffView({ files, tree = true }: { files: FileChange[]; tree?: boolean }) {
  const [layout, setLayout] = useState<Layout>(() => (localStorage.getItem("diff-layout") as Layout) || "unified");
  const [showTree, setShowTree] = useState(true);
  const [viewed, setViewed] = useState<Set<string>>(new Set());
  const [active, setActive] = useState<string | null>(null);
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => localStorage.setItem("diff-layout", layout), [layout]);

  // Highlight the file currently at the top of the viewport in the tree.
  useEffect(() => {
    const root = listRef.current;
    if (!root) return;
    const observer = new IntersectionObserver(
      (entries) => {
        const visible = entries.filter((e) => e.isIntersecting).sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top);
        if (visible[0]) setActive(visible[0].target.getAttribute("data-filename"));
      },
      { rootMargin: "-60px 0px -70% 0px" },
    );
    root.querySelectorAll<HTMLElement>(".diff-file").forEach((el, i) => {
      el.setAttribute("data-filename", files[i]?.filename ?? "");
      observer.observe(el);
    });
    return () => observer.disconnect();
  }, [files]);

  if (!files.length) return <p className="muted">No changed files.</p>;

  // Expand small diffs by default; large ones stay collapsed so the page stays fast.
  const small = files.length <= 50;
  const additions = files.reduce((n, f) => n + f.additions, 0);
  const deletions = files.reduce((n, f) => n + f.deletions, 0);

  const select = (filename: string) => {
    setActive(filename);
    document.getElementById(fileId(filename))?.scrollIntoView({ behavior: "smooth", block: "start" });
  };

  const toggleViewed = (filename: string, on: boolean) =>
    setViewed((prev) => {
      const next = new Set(prev);
      if (on) next.add(filename);
      else next.delete(filename);
      return next;
    });

  const withTree = tree && showTree;

  return (
    <div className="diff">
      <div className="diff-toolbar">
        {tree && (
          <button type="button" className="btn btn-sm" onClick={() => setShowTree((v) => !v)} title={showTree ? "Hide file tree" : "Show file tree"}>
            {showTree ? "⇤" : "⇥"} Files
          </button>
        )}
        <span className="muted small">
          {files.length} file{files.length === 1 ? "" : "s"} changed · <span className="add">+{additions}</span>{" "}
          <span className="del">−{deletions}</span>
        </span>
        <span className="spacer" />
        <span className="muted small">
          {viewed.size} / {files.length} viewed
        </span>
        <div className="segmented">
          <button type="button" className={layout === "unified" ? "active" : ""} onClick={() => setLayout("unified")}>
            Unified
          </button>
          <button type="button" className={layout === "split" ? "active" : ""} onClick={() => setLayout("split")}>
            Split
          </button>
        </div>
      </div>
      <div className={`diff-layout${withTree ? " with-tree" : ""}`}>
        {withTree && <FileTree files={files} active={active} onSelect={select} />}
        <div className="diff-files" ref={listRef}>
          {files.map((file) => (
            <FileDiff
              key={file.filename}
              file={file}
              layout={layout}
              open={small && (file.patch?.length ?? 0) < 20000}
              viewed={viewed.has(file.filename)}
              onViewed={(on) => toggleViewed(file.filename, on)}
            />
          ))}
        </div>
      </div>
    </div>
  );
}
