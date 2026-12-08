import { useMemo } from "react";
import { Link, useSearchParams } from "react-router-dom";

import type { Repo } from "../api/types";
import { Empty, ErrorBox, Loading } from "../components/common";
import { useApi } from "../hooks/useApi";
import { timeAgo } from "../utils/format";
import { languageColor } from "../utils/language";
import { rememberRepo } from "../utils/repo";

// Same choices as GitHub's "Type" and "Sort" menus on a repositories tab.
const TYPES = {
  all: { label: "All", test: () => true },
  public: { label: "Public", test: (r: Repo) => !r.private },
  private: { label: "Private", test: (r: Repo) => r.private },
  sources: { label: "Sources", test: (r: Repo) => !r.fork },
  forks: { label: "Forks", test: (r: Repo) => r.fork },
  archived: { label: "Archived", test: (r: Repo) => r.archived },
  templates: { label: "Templates", test: (r: Repo) => r.is_template },
} satisfies Record<string, { label: string; test: (r: Repo) => boolean }>;
type RepoType = keyof typeof TYPES;

const time = (iso: string | null) => (iso ? new Date(iso).getTime() : 0);
const SORTS = {
  pushed: { label: "Last pushed", compare: (a: Repo, b: Repo) => time(b.pushed_at) - time(a.pushed_at) },
  updated: { label: "Last updated", compare: (a: Repo, b: Repo) => time(b.updated_at) - time(a.updated_at) },
  name: { label: "Name", compare: (a: Repo, b: Repo) => a.full_name.localeCompare(b.full_name) },
  stars: { label: "Stars", compare: (a: Repo, b: Repo) => b.stargazers_count - a.stargazers_count },
} satisfies Record<string, { label: string; compare: (a: Repo, b: Repo) => number }>;
type RepoSort = keyof typeof SORTS;

/** The URL value if the menu offers it (own keys only, so not "toString"), else the default. */
function pick<K extends string>(options: Record<K, unknown>, value: string | null, fallback: K): K {
  return value !== null && Object.hasOwn(options, value) ? (value as K) : fallback;
}

const unique = (values: (string | null)[]) =>
  [...new Set(values.filter((v): v is string => !!v))].sort((a, b) => a.localeCompare(b));

export function RepositoriesPage() {
  const { data: repos, error, loading, reload } = useApi<Repo[]>("/repos");
  const [params, setParams] = useSearchParams();
  const q = params.get("q") ?? "";
  // Values the menus don't offer (e.g. edited into the URL) fall back to the defaults.
  const type = pick<RepoType>(TYPES, params.get("type"), "all");
  const language = params.get("language") ?? "";
  const owner = params.get("owner") ?? "";
  const sort = pick<RepoSort>(SORTS, params.get("sort"), "pushed");

  // Keep every filter in the URL so a filtered list can be bookmarked or shared.
  const set = (key: string, value: string, fallback = "") =>
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (value && value !== fallback) next.set(key, value);
        else next.delete(key);
        return next;
      },
      { replace: true },
    );

  const languages = useMemo(() => unique(repos?.map((r) => r.language) ?? []), [repos]);
  const owners = useMemo(() => unique(repos?.map((r) => r.owner) ?? []), [repos]);

  const shown = useMemo(() => {
    if (!repos) return [];
    const needle = q.trim().toLowerCase();
    return repos
      .filter((r) => TYPES[type].test(r))
      .filter((r) => !language || r.language === language)
      .filter((r) => !owner || r.owner === owner)
      .filter(
        (r) =>
          !needle ||
          r.full_name.toLowerCase().includes(needle) ||
          (r.description ?? "").toLowerCase().includes(needle) ||
          r.topics.some((t) => t.includes(needle)),
      )
      .sort(SORTS[sort].compare);
  }, [repos, q, type, language, owner, sort]);

  const filtered = !!(q || type !== "all" || language || owner);

  return (
    <div className="repos-page">
      <div className="repos-heading">
        <h2>Repositories</h2>
        {repos && <span className="counter">{repos.length}</span>}
        <span className="spacer" />
        <button type="button" className="btn btn-sm" onClick={reload}>
          ↻ Refresh
        </button>
      </div>

      <div className="repo-filters">
        <input
          className="input grow"
          type="search"
          placeholder="Find a repository…"
          value={q}
          onChange={(e) => set("q", e.target.value)}
          autoFocus
        />
        <label className="select-label">
          <span>Type</span>
          <select className="input input-sm" value={type} onChange={(e) => set("type", e.target.value, "all")}>
            {Object.entries(TYPES).map(([key, t]) => (
              <option key={key} value={key}>
                {t.label}
              </option>
            ))}
          </select>
        </label>
        <label className="select-label">
          <span>Language</span>
          <select className="input input-sm" value={language} onChange={(e) => set("language", e.target.value)}>
            <option value="">All</option>
            {languages.map((l) => (
              <option key={l} value={l}>
                {l}
              </option>
            ))}
          </select>
        </label>
        {owners.length > 1 && (
          <label className="select-label">
            <span>Owner</span>
            <select className="input input-sm" value={owner} onChange={(e) => set("owner", e.target.value)}>
              <option value="">All</option>
              {owners.map((o) => (
                <option key={o} value={o}>
                  {o}
                </option>
              ))}
            </select>
          </label>
        )}
        <label className="select-label">
          <span>Sort</span>
          <select className="input input-sm" value={sort} onChange={(e) => set("sort", e.target.value, "pushed")}>
            {Object.entries(SORTS).map(([key, s]) => (
              <option key={key} value={key}>
                {s.label}
              </option>
            ))}
          </select>
        </label>
      </div>

      {filtered && repos && (
        <div className="filter-summary">
          <span>
            <strong>{shown.length}</strong> result{shown.length === 1 ? "" : "s"}
            {q && (
              <>
                {" "}
                for repositories matching <strong>{q}</strong>
              </>
            )}
            {type !== "all" && (
              <>
                {" "}
                of type <strong>{TYPES[type].label}</strong>
              </>
            )}
            {language && (
              <>
                {" "}
                written in <strong>{language}</strong>
              </>
            )}
            {owner && (
              <>
                {" "}
                owned by <strong>{owner}</strong>
              </>
            )}{" "}
            sorted by <strong>{SORTS[sort].label.toLowerCase()}</strong>
          </span>
          <button type="button" className="link-btn" onClick={() => setParams({}, { replace: true })}>
            ✕ Clear filter
          </button>
        </div>
      )}

      <ErrorBox error={error} onRetry={reload} />
      {loading && !repos && <Loading what="Loading repositories" />}
      {repos && !shown.length && (
        <Empty>{filtered ? "No repositories match these filters." : "This token can't see any repositories."}</Empty>
      )}

      {shown.length > 0 && (
        <ul className="repo-list">
          {shown.map((r) => (
            <li key={r.full_name} className="repo-row">
              <div className="grow">
                <div className="repo-row-title">
                  <Link to={`/${r.full_name}`} onClick={() => rememberRepo(r.full_name)}>
                    <span className="repo-owner">{r.owner}/</span>
                    {r.name}
                  </Link>
                  <span className="pill pill-outline">
                    {r.private ? "Private" : "Public"}
                    {r.is_template ? " template" : ""}
                  </span>
                  {r.archived && <span className="pill pill-archived">Archived</span>}
                </div>
                {r.fork && <div className="muted small">Forked repository</div>}
                {r.description && <p className="repo-desc">{r.description}</p>}
                {r.topics.length > 0 && (
                  <div className="topics">
                    {r.topics.map((t) => (
                      <button key={t} type="button" className="topic" onClick={() => set("q", t)}>
                        {t}
                      </button>
                    ))}
                  </div>
                )}
                <div className="repo-meta muted small">
                  {r.language && (
                    <button type="button" className="meta-link" onClick={() => set("language", r.language ?? "")}>
                      <span className="lang-dot" style={{ background: languageColor(r.language) }} />
                      {r.language}
                    </button>
                  )}
                  {r.stargazers_count > 0 && <span title="Stars">☆ {r.stargazers_count}</span>}
                  {r.forks_count > 0 && <span title="Forks">⑂ {r.forks_count}</span>}
                  {r.open_issues_count > 0 && <span title="Open issues and pull requests">⊙ {r.open_issues_count}</span>}
                  <span>Updated {timeAgo(r.pushed_at ?? r.updated_at)}</span>
                </div>
              </div>
              <div className="repo-row-actions">
                <Link to={`/${r.full_name}/pulls`} className="btn btn-sm" onClick={() => rememberRepo(r.full_name)}>
                  Pull requests
                </Link>
                <Link to={`/${r.full_name}/actions`} className="btn btn-sm" onClick={() => rememberRepo(r.full_name)}>
                  Actions
                </Link>
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
