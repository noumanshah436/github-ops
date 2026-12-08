import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useParams, useSearchParams } from "react-router-dom";

import { api, query } from "../api/client";
import type { BranchInfo, BranchesOverview, TokenKind } from "../api/types";
import { BranchPicker } from "../components/BranchPicker";
import { Avatar, CopyButton, Empty, ErrorBox, Flash, Loading } from "../components/common";
import { Dialog } from "../components/Dialog";
import { StatusIcon } from "../components/StatusIcon";
import { useAccounts, useAction, type Account } from "../hooks/useAccounts";
import { useApi } from "../hooks/useApi";
import { timeAgo } from "../utils/format";

// Same views as GitHub's Branches page. Stale = no commits for 3 months.
const VIEWS = ["overview", "yours", "active", "stale", "all"] as const;
type View = (typeof VIEWS)[number];
const VIEW_LABELS: Record<View, string> = {
  overview: "Overview",
  yours: "Yours",
  active: "Active",
  stale: "Stale",
  all: "All",
};
const STALE_MS = 90 * 24 * 60 * 60 * 1000;
const OVERVIEW_ROWS = 5;
const PAGE_SIZE = 20;
const ACCOUNT_KEY = "gh-ops:branch-account";

// A branch with no known last-commit time is neither active nor stale: it only shows under "All".
const age = (b: BranchInfo) => (b.updated_at ? Date.now() - new Date(b.updated_at).getTime() : null);
const isActive = (b: BranchInfo) => {
  const a = age(b);
  return a !== null && a <= STALE_MS;
};
const isStale = (b: BranchInfo) => {
  const a = age(b);
  return a !== null && a > STALE_MS;
};

// statusCheckRollup state → the status/conclusion pair StatusIcon understands.
function checkIcon(state: string | null) {
  if (!state) return null;
  if (state === "PENDING" || state === "EXPECTED") return <StatusIcon status="in_progress" />;
  return <StatusIcon status="completed" conclusion={state === "SUCCESS" ? "success" : "failure"} />;
}

function savedAccount(): TokenKind | null {
  try {
    const v = localStorage.getItem(ACCOUNT_KEY);
    return v === "create" || v === "merge" ? v : null;
  } catch {
    return null;
  }
}

/** A branch deleted on this page, kept so it can be restored at the same commit. */
interface Deleted {
  branch: BranchInfo;
  sha: string;
}

type DialogState =
  | { kind: "new" }
  | { kind: "rename"; branch: BranchInfo }
  | { kind: "delete"; branch: BranchInfo }
  | { kind: "default"; branch: BranchInfo }
  | null;

export function BranchesPage() {
  const { owner = "", repo = "" } = useParams();
  const full = `${owner}/${repo}`;
  const [params, setParams] = useSearchParams();
  const view: View = (VIEWS as readonly string[]).includes(params.get("view") ?? "")
    ? (params.get("view") as View)
    : "overview";
  const q = params.get("q") ?? "";
  const page = Math.max(1, Number(params.get("page")) || 1);

  const { data, error, loading, reload } = useApi<BranchesOverview>(`/repos/${full}/branch-overview`);
  const accounts = useAccounts();
  // Branch writes need Contents: write, which GITHUB_TOKEN_MERGE usually has, so prefer it.
  const [accountKind, setAccountKind] = useState<TokenKind | null>(savedAccount);
  const account =
    accounts.find((a) => a.kind === accountKind) ?? accounts.find((a) => a.kind === "merge") ?? accounts[0] ?? null;
  const logins = new Set(accounts.map((a) => a.login.toLowerCase()));
  const action = useAction();
  const [deleted, setDeleted] = useState<Deleted[]>([]);
  const [dialog, setDialog] = useState<DialogState>(null);

  const chooseAccount = (kind: TokenKind) => {
    setAccountKind(kind);
    try {
      localStorage.setItem(ACCOUNT_KEY, kind);
    } catch {
      // remembering the choice is optional
    }
  };

  const setParam = (changes: Record<string, string>) =>
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        for (const [k, v] of Object.entries(changes)) {
          if (v && !(k === "view" && v === "overview") && !(k === "page" && v === "1")) next.set(k, v);
          else next.delete(k);
        }
        return next;
      },
      // Typing in the search box replaces the history entry; switching views adds one.
      { replace: "q" in changes },
    );

  const def = data?.default_branch ?? "";
  const all = useMemo(() => data?.branches ?? [], [data]);
  const searched = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return needle ? all.filter((b) => b.name.toLowerCase().includes(needle)) : all;
  }, [all, q]);
  const others = searched.filter((b) => b.name !== def);
  const yours = others.filter((b) => b.author_login && logins.has(b.author_login.toLowerCase()));
  const active = others.filter(isActive);
  const stale = others.filter(isStale);
  const defaultRow = searched.find((b) => b.name === def);
  const maxDiff = Math.max(1, ...all.map((b) => Math.max(b.ahead_by ?? 0, b.behind_by ?? 0)));

  const listFor: Record<Exclude<View, "overview">, BranchInfo[]> = {
    yours,
    active,
    stale,
    all: searched,
  };

  const done = (message: string) => {
    reload();
    return message;
  };
  const acting = account?.kind ?? "create";

  const restore = (d: Deleted) =>
    action.run(`restore:${d.branch.name}`, async () => {
      await api.post(`/repos/${full}/branches`, { name: d.branch.name, sha: d.sha, account: acting });
      setDeleted((list) => list.filter((x) => x !== d));
      return done(`Restored ${d.branch.name}.`);
    });

  const rowProps = {
    full,
    def,
    maxDiff,
    // No saved token that works: writes would only fail, so lock them.
    locked: !account || !!action.busy,
    onRename: (b: BranchInfo) => setDialog({ kind: "rename", branch: b }),
    onDelete: (b: BranchInfo) => setDialog({ kind: "delete", branch: b }),
    onDefault: (b: BranchInfo) => setDialog({ kind: "default", branch: b }),
  };

  const section = (title: string, rows: BranchInfo[], more?: View) => (
    <div className="box branch-box" key={title}>
      <div className="box-header branch-box-header">
        <strong>{title}</strong>
      </div>
      {rows.length ? (
        <BranchTable rows={more ? rows.slice(0, OVERVIEW_ROWS) : rows} {...rowProps} />
      ) : (
        <p className="pad muted small">No branches.</p>
      )}
      {more && rows.length > OVERVIEW_ROWS && (
        <div className="box-footer small">
          <button type="button" className="link-btn" onClick={() => setParam({ view: more, page: "" })}>
            View more {title.toLowerCase()} ({rows.length}) →
          </button>
        </div>
      )}
    </div>
  );

  const list = view === "overview" ? [] : listFor[view];
  const pages = Math.max(1, Math.ceil(list.length / PAGE_SIZE));
  const shownPage = Math.min(page, pages);

  return (
    <div>
      <div className="list-toolbar wrap">
        <div className="segmented">
          {VIEWS.map((v) => (
            <button
              key={v}
              type="button"
              className={v === view ? "active" : ""}
              onClick={() => setParam({ view: v, page: "" })}
            >
              {VIEW_LABELS[v]}
            </button>
          ))}
        </div>
        <span className="spacer" />
        <input
          className="input input-sm branch-search"
          type="search"
          placeholder="Search branches…"
          value={q}
          onChange={(e) => setParam({ q: e.target.value, page: "" })}
        />
        <AccountSelect accounts={accounts} value={account} onChange={chooseAccount} />
        <button type="button" className="btn btn-sm" onClick={reload} disabled={loading}>
          ↻
        </button>
        <button
          type="button"
          className="btn btn-sm btn-primary"
          disabled={!account}
          title={account ? undefined : "Save a token under Tokens first"}
          onClick={() => setDialog({ kind: "new" })}
        >
          New branch
        </button>
      </div>

      <ErrorBox error={error} onRetry={reload} />
      <ErrorBox error={action.error} />
      {action.notice && <Flash kind="success">{action.notice}</Flash>}
      {data?.notes.map((n) => (
        <p key={n} className="muted small">
          {n}
        </p>
      ))}

      {deleted.length > 0 && (
        <div className="box branch-box">
          <div className="box-header branch-box-header">
            <strong>Deleted just now</strong>
          </div>
          <ul className="list">
            {deleted.map((d) => (
              <li key={d.branch.name} className="list-item deleted-row">
                <span className="branch strike">{d.branch.name}</span>
                <span className="muted small grow">
                  was at <span className="mono">{d.sha.slice(0, 7)}</span>
                </span>
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={!!action.busy}
                  onClick={() => void restore(d)}
                >
                  {action.busy === `restore:${d.branch.name}` ? "Restoring…" : "Restore"}
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}

      {loading && !data && <Loading what="Loading branches" />}
      {data && q && !searched.length && <Empty>No branches match “{q}”.</Empty>}

      {data && view === "overview" && (searched.length > 0 || !q) && (
        <>
          {defaultRow && section("Default", [defaultRow])}
          {yours.length > 0 && section("Your branches", yours, "yours")}
          {section("Active branches", active, "active")}
          {stale.length > 0 && section("Stale branches", stale, "stale")}
        </>
      )}

      {data && view !== "overview" && (
        <>
          {list.length ? (
            <div className="box branch-box">
              <div className="box-header branch-box-header">
                <strong>{VIEW_LABELS[view]} branches</strong>
                <span className="counter">{list.length}</span>
              </div>
              <BranchTable rows={list.slice((shownPage - 1) * PAGE_SIZE, shownPage * PAGE_SIZE)} {...rowProps} />
            </div>
          ) : (
            !q && <Empty>No {view === "all" ? "" : VIEW_LABELS[view].toLowerCase()} branches.</Empty>
          )}
          {pages > 1 && (
            <div className="pager">
              <button
                type="button"
                className="btn btn-sm"
                disabled={shownPage <= 1}
                onClick={() => setParam({ page: String(shownPage - 1) })}
              >
                ← Previous
              </button>
              <span className="muted small">
                Page {shownPage} of {pages}
              </span>
              <button
                type="button"
                className="btn btn-sm"
                disabled={shownPage >= pages}
                onClick={() => setParam({ page: String(shownPage + 1) })}
              >
                Next →
              </button>
            </div>
          )}
        </>
      )}

      {dialog?.kind === "new" && (
        <NewBranchDialog
          branches={all.map((b) => b.name)}
          def={def}
          busy={action.busy === "new"}
          onClose={() => setDialog(null)}
          onCreate={(name, source) =>
            void action
              .run("new", async () => {
                await api.post(`/repos/${full}/branches`, { name, source, account: acting });
                return done(`Created ${name} from ${source}.`);
              })
              .then((ok) => ok && setDialog(null))
          }
        />
      )}
      {dialog?.kind === "rename" && (
        <RenameDialog
          branch={dialog.branch}
          isDefault={dialog.branch.name === def}
          busy={action.busy === "rename"}
          onClose={() => setDialog(null)}
          onRename={(newName) =>
            void action
              .run("rename", async () => {
                await api.post(`/repos/${full}/branches/${encodeBranch(dialog.branch.name)}/rename`, {
                  new_name: newName,
                  account: acting,
                });
                return done(`Renamed ${dialog.branch.name} to ${newName}.`);
              })
              .then((ok) => ok && setDialog(null))
          }
        />
      )}
      {dialog?.kind === "delete" && (
        <Dialog
          title={`Delete ${dialog.branch.name}?`}
          submitLabel="Delete branch"
          danger
          busy={action.busy === "delete"}
          onClose={() => setDialog(null)}
          onSubmit={() =>
            void action
              .run("delete", async () => {
                const b = dialog.branch;
                const gone = await api.del<{ name: string; sha: string }>(
                  `/repos/${full}/branches/${encodeBranch(b.name)}${query({ account: acting })}`,
                );
                setDeleted((list) => [{ branch: b, sha: gone.sha }, ...list.filter((x) => x.branch.name !== b.name)]);
                return done(`Deleted ${b.name}. You can restore it below while this page is open.`);
              })
              .then((ok) => ok && setDialog(null))
          }
        >
          <p>
            The branch <span className="branch">{dialog.branch.name}</span> will be deleted on GitHub. Its last commit
            is <span className="mono">{dialog.branch.sha.slice(0, 7)}</span>; you can restore it from this page.
          </p>
          {dialog.branch.pull?.state === "OPEN" && (
            <Flash kind="warn">
              Pull request #{dialog.branch.pull.number} is open from this branch. Deleting the branch closes it.
            </Flash>
          )}
          {dialog.branch.protected && <Flash kind="warn">This branch is protected; GitHub may refuse to delete it.</Flash>}
          <p className="muted small">Acting as {account?.login ?? "GITHUB_TOKEN"}.</p>
        </Dialog>
      )}
      {dialog?.kind === "default" && (
        <Dialog
          title="Change the default branch"
          submitLabel="Make default"
          danger
          busy={action.busy === "default"}
          onClose={() => setDialog(null)}
          onSubmit={() =>
            void action
              .run("default", async () => {
                await api.put(`/repos/${full}/default-branch`, { branch: dialog.branch.name, account: acting });
                return done(`${dialog.branch.name} is now the default branch.`);
              })
              .then((ok) => ok && setDialog(null))
          }
        >
          <p>
            Make <span className="branch">{dialog.branch.name}</span> the default branch instead of{" "}
            <span className="branch">{def}</span>?
          </p>
          <p className="muted small">
            New pull requests and clones will use it. This needs the <strong>Administration: write</strong> permission
            on the token of {account?.login ?? "GITHUB_TOKEN"}.
          </p>
        </Dialog>
      )}
    </div>
  );
}

// Branch names may contain "/", which stays a path separator; other characters are escaped.
const encodeBranch = (name: string) => name.split("/").map(encodeURIComponent).join("/");

// Typed spaces become hyphens; git refuses names that start or end with "-" or "/", so drop those.
const cleanName = (name: string) => name.trim().replace(/^[-/]+|[-/]+$/g, "");

function AccountSelect({
  accounts,
  value,
  onChange,
}: {
  accounts: Account[];
  value: Account | null;
  onChange: (kind: TokenKind) => void;
}) {
  if (!value) return null;
  if (accounts.length < 2) {
    return (
      <span className="muted small" title="Branch changes use this account">
        as <Avatar user={value.user} size={16} /> {value.login}
      </span>
    );
  }
  return (
    <label className="small row" title="Creating, deleting, restoring and renaming branches use this account">
      Acting as
      <select className="input input-sm" value={value.kind} onChange={(e) => onChange(e.target.value as TokenKind)}>
        {accounts.map((a) => (
          <option key={a.kind} value={a.kind}>
            {a.login} ({a.kind === "create" ? "GITHUB_TOKEN" : "GITHUB_TOKEN_MERGE"})
          </option>
        ))}
      </select>
    </label>
  );
}

interface RowProps {
  full: string;
  def: string;
  maxDiff: number;
  locked: boolean;
  onRename: (b: BranchInfo) => void;
  onDelete: (b: BranchInfo) => void;
  onDefault: (b: BranchInfo) => void;
}

function BranchTable({ rows, ...props }: RowProps & { rows: BranchInfo[] }) {
  return (
    <table className="branch-table">
      <thead>
        <tr>
          <th>Branch</th>
          <th>Updated</th>
          <th className="center">Check status</th>
          <th className="center">Behind | Ahead</th>
          <th>Pull request</th>
          <th aria-label="Actions" />
        </tr>
      </thead>
      <tbody>
        {rows.map((b) => (
          <BranchRow key={b.name} b={b} {...props} />
        ))}
      </tbody>
    </table>
  );
}

function BranchRow({ b, full, def, maxDiff, locked, onRename, onDelete, onDefault }: RowProps & { b: BranchInfo }) {
  const isDefault = b.name === def;
  const user = b.author_login ? { login: b.author_login, avatar_url: b.author_avatar ?? "" } : null;
  return (
    <tr>
      <td>
        <div className="branch-name">
        <Link to={`/${full}${query({ ref: isDefault ? "" : b.name })}`} className="branch" title={`Browse ${b.name}`}>
          {b.name}
        </Link>
        <CopyButton text={b.name} label="⧉" title="Copy branch name" className="icon-btn" />
        {isDefault && <span className="pill pill-outline">default</span>}
        {b.protected && (
          <span className="pill pill-outline" title="Protected branch">
            🔒 protected
          </span>
        )}
        </div>
      </td>
      <td className="small nowrap" title={b.message ?? undefined}>
        <Avatar user={user} size={16} /> <span className="muted">{timeAgo(b.updated_at)}</span>
      </td>
      <td className="center">{checkIcon(b.checks)}</td>
      <td className="center">
        {isDefault ? <span className="pill pill-outline">Default</span> : <AheadBehind b={b} max={maxDiff} />}
      </td>
      <td className="small">
        {b.pull ? (
          <Link
            to={`/${full}/pulls/${b.pull.number}`}
            className={`pr-chip pr-${b.pull.draft && b.pull.state === "OPEN" ? "draft" : b.pull.state.toLowerCase()}`}
            title={b.pull.title}
          >
            {b.pull.state === "MERGED" ? "⮌" : b.pull.state === "CLOSED" ? "⨯" : "⇄"} #{b.pull.number}
          </Link>
        ) : null}
      </td>
      <td className="branch-actions">
        {!isDefault && b.pull?.state !== "OPEN" && (
          <Link to={`/${full}/pulls/new${query({ head: b.name })}`} className="btn btn-sm">
            New pull request
          </Link>
        )}
        <RowMenu
          b={b}
          full={full}
          isDefault={isDefault}
          disabled={locked}
          onRename={onRename}
          onDelete={onDelete}
          onDefault={onDefault}
        />
        {!isDefault && (
          <button
            type="button"
            className="icon-btn danger"
            title={`Delete ${b.name}`}
            aria-label={`Delete ${b.name}`}
            disabled={locked}
            onClick={() => onDelete(b)}
          >
            🗑
          </button>
        )}
      </td>
    </tr>
  );
}

/** GitHub's "behind | ahead" bars, relative to the default branch. */
function AheadBehind({ b, max }: { b: BranchInfo; max: number }) {
  if (b.ahead_by == null || b.behind_by == null) return <span className="muted small">–</span>;
  // Square-root scale so a branch 400 commits ahead doesn't hide one that's 3 ahead.
  const width = (n: number) => `${n ? Math.max(4, (Math.sqrt(n) / Math.sqrt(max)) * 100) : 0}%`;
  return (
    <div
      className="ahead-behind"
      title={`${b.behind_by} commit${b.behind_by === 1 ? "" : "s"} behind, ${b.ahead_by} ahead of the default branch`}
    >
      <div className="ab-side ab-behind">
        <span className="ab-count">{b.behind_by}</span>
        <span className="ab-bar" style={{ width: width(b.behind_by) }} />
      </div>
      <div className="ab-side ab-ahead">
        <span className="ab-count">{b.ahead_by}</span>
        <span className="ab-bar" style={{ width: width(b.ahead_by) }} />
      </div>
    </div>
  );
}

function RowMenu({
  b,
  full,
  isDefault,
  disabled,
  onRename,
  onDelete,
  onDefault,
}: {
  b: BranchInfo;
  full: string;
  isDefault: boolean;
  disabled: boolean;
  onRename: (b: BranchInfo) => void;
  onDelete: (b: BranchInfo) => void;
  onDefault: (b: BranchInfo) => void;
}) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => !root.current?.contains(e.target as Node) && setOpen(false);
    document.addEventListener("mousedown", onDoc);
    return () => document.removeEventListener("mousedown", onDoc);
  }, [open]);
  const pick = (fn: () => void) => () => {
    setOpen(false);
    fn();
  };
  const github = `https://github.com/${full}/tree/${b.name.split("/").map(encodeURIComponent).join("/")}`;
  return (
    <div className="row-menu" ref={root}>
      <button
        type="button"
        className="icon-btn"
        aria-label={`More actions for ${b.name}`}
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
      >
        ⋯
      </button>
      {open && (
        <ul className="row-menu-list" role="menu">
          <li>
            <Link to={`/${full}${query({ ref: isDefault ? "" : b.name })}`}>View code</Link>
          </li>
          <li>
            <Link to={`/${full}/actions${query({ branch: b.name })}`}>Actions runs</Link>
          </li>
          {!isDefault && (
            <li>
              <Link to={`/${full}/pulls/new${query({ head: b.name })}`}>Compare &amp; pull request</Link>
            </li>
          )}
          <li>
            <a href={github} target="_blank" rel="noreferrer">
              Open on GitHub ↗
            </a>
          </li>
          <li className="row-menu-sep" />
          <li>
            <button type="button" disabled={disabled} onClick={pick(() => onRename(b))}>
              Rename branch
            </button>
          </li>
          {!isDefault && (
            <li>
              <button type="button" disabled={disabled} onClick={pick(() => onDefault(b))}>
                Set as default branch
              </button>
            </li>
          )}
          {!isDefault && (
            <li>
              <button type="button" className="danger" disabled={disabled} onClick={pick(() => onDelete(b))}>
                Delete branch
              </button>
            </li>
          )}
        </ul>
      )}
    </div>
  );
}

function NewBranchDialog({
  branches,
  def,
  busy,
  onClose,
  onCreate,
}: {
  branches: string[];
  def: string;
  busy: boolean;
  onClose: () => void;
  onCreate: (name: string, source: string) => void;
}) {
  const [name, setName] = useState("");
  const [source, setSource] = useState(def);
  const clean = cleanName(name);
  const taken = branches.includes(clean);
  return (
    <Dialog
      title="Create a branch"
      submitLabel="Create new branch"
      busy={busy}
      disabled={!clean || taken || !source}
      onClose={onClose}
      onSubmit={() => onCreate(clean, source)}
    >
      <label className="field">
        <span>New branch name</span>
        <input
          className="input"
          autoFocus
          value={name}
          onChange={(e) => setName(e.target.value.replace(/\s+/g, "-"))}
          placeholder="feature/my-change"
        />
      </label>
      {taken && <p className="small danger-text">A branch with this name already exists.</p>}
      <div className="field">
        <span>Source</span>
        <BranchPicker label="from" value={source} branches={branches} onChange={setSource} />
      </div>
    </Dialog>
  );
}

function RenameDialog({
  branch,
  isDefault,
  busy,
  onClose,
  onRename,
}: {
  branch: BranchInfo;
  isDefault: boolean;
  busy: boolean;
  onClose: () => void;
  onRename: (newName: string) => void;
}) {
  const [name, setName] = useState(branch.name);
  const clean = cleanName(name);
  return (
    <Dialog
      title="Rename this branch"
      submitLabel="Rename branch"
      busy={busy}
      disabled={!clean || clean === branch.name}
      onClose={onClose}
      onSubmit={() => onRename(clean)}
    >
      <label className="field">
        <span>
          Rename <span className="branch">{branch.name}</span> to:
        </span>
        <input
          className="input"
          autoFocus
          value={name}
          onChange={(e) => setName(e.target.value.replace(/\s+/g, "-"))}
          onFocus={(e) => e.target.select()}
        />
      </label>
      <ul className="muted small dialog-notes">
        <li>Open pull requests from or into this branch are retargeted on GitHub.</li>
        <li>Branch protection rules that name it are updated.</li>
        <li>Local clones keep the old name until you run `git fetch` and rename locally.</li>
        {isDefault && <li>Renaming the default branch needs the Administration: write permission.</li>}
      </ul>
    </Dialog>
  );
}
