import { useMemo, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";

import { query } from "../api/client";
import type { Contents, LatestCommit, Readme, RepoDetail } from "../api/types";
import { BranchPicker } from "../components/BranchPicker";
import { CloneMenu } from "../components/CloneMenu";
import { Avatar, CopyButton, Empty, ErrorBox, Loading } from "../components/common";
import { Markdown } from "../components/Markdown";
import { useApi } from "../hooks/useApi";
import { firstLine, timeAgo } from "../utils/format";
import { formatBytes, languageColor } from "../utils/language";

const isMarkdown = (name: string) => /\.(md|markdown|mdx)$/i.test(name);

/** The repository's Code tab: header, branch picker, breadcrumbs, files or one file, README and About. */
export function RepoCodePage() {
  const { owner, repo } = useParams();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const ref = params.get("ref") ?? "";
  const path = (params.get("path") ?? "").replace(/^\/+|\/+$/g, "");
  const base = `/repos/${owner}/${repo}`;

  const { data: info, error: infoError, reload: reloadInfo } = useApi<RepoDetail>(base);
  const { data: branches } = useApi<string[]>(`${base}/branches`);
  const {
    data: contents,
    error: contentsError,
    loading,
    reload,
  } = useApi<Contents>(`${base}/contents${query({ path, ref })}`);
  const { data: commit } = useApi<LatestCommit | null>(`${base}/latest-commit${query({ path, ref })}`);
  const isDir = contents?.type === "dir" && contents.path === path;
  const { data: readme } = useApi<Readme | null>(isDir ? `${base}/readme${query({ path, ref })}` : null);

  const branch = ref || info?.default_branch || "";
  const to = (p: string, r = ref) => `/${owner}/${repo}${query({ ref: r, path: p })}`;
  const crumbs = path ? path.split("/") : [];

  return (
    <div>
      <RepoHeader info={info} owner={owner ?? ""} repo={repo ?? ""} />
      <ErrorBox error={infoError} onRetry={reloadInfo} />

      <div className="pr-layout">
        <div className="code-main">
          <div className="code-toolbar">
            <BranchPicker
              label="branch"
              value={branch}
              branches={branches ?? (branch ? [branch] : [])}
              onChange={(b) => navigate(to(path, b === info?.default_branch ? "" : b))}
            />
            {branches && (
              <Link to={`/${owner}/${repo}/branches`} className="muted small">
                ⑂ <strong>{branches.length}</strong> branch{branches.length === 1 ? "" : "es"}
              </Link>
            )}
            <nav className="breadcrumbs" aria-label="Path">
              {crumbs.length > 0 && (
                <>
                  <Link to={to("")} className="crumb-root">
                    {repo}
                  </Link>
                  {crumbs.map((c, i) => {
                    const p = crumbs.slice(0, i + 1).join("/");
                    const last = i === crumbs.length - 1;
                    return (
                      <span key={p}>
                        <span className="crumb-sep">/</span>
                        {last ? <strong>{c}</strong> : <Link to={to(p)}>{c}</Link>}
                      </span>
                    );
                  })}
                  <CopyButton text={path} label="⧉" title="Copy path" className="icon-btn" />
                </>
              )}
            </nav>
            <span className="spacer" />
            {info && <CloneMenu repo={info} />}
          </div>

          <ErrorBox error={contentsError} onRetry={reload} />
          {loading && !contents && <Loading />}

          {contents && (
            <div className="box">
              <CommitBar commit={commit} />
              {contents.type === "dir" ? (
                <FileList contents={contents} path={path} to={to} />
              ) : (
                <FileView key={contents.path} file={contents} />
              )}
            </div>
          )}

          {isDir && readme && (
            <div className="box readme">
              <div className="box-header readme-header">
                <span>☰</span> <strong>{readme.name}</strong>
              </div>
              <div className="box-body">
                <Markdown text={readme.content} />
              </div>
            </div>
          )}
        </div>

        {info && <About info={info} />}
      </div>
    </div>
  );
}

function RepoHeader({ info, owner, repo }: { info: RepoDetail | null; owner: string; repo: string }) {
  return (
    <div className="repo-header">
      <h2 className="repo-title">
        <Link to={`/repositories${query({ owner })}`} className="repo-title-owner">
          {owner}
        </Link>
        <span className="crumb-sep">/</span>
        <Link to={`/${owner}/${repo}`}>
          <strong>{repo}</strong>
        </Link>
        {info && <span className="pill pill-outline">{info.private ? "Private" : "Public"}</span>}
        {info?.archived && <span className="pill pill-archived">Archived</span>}
      </h2>
      {info?.parent && (
        <div className="muted small repo-forked">
          forked from{" "}
          <Link to={`/${info.parent}`} className="mono">
            {info.parent}
          </Link>
        </div>
      )}
      <span className="spacer" />
      {info && (
        <div className="repo-counters">
          <a className="btn btn-sm" href={`${info.html_url}/stargazers`} target="_blank" rel="noreferrer">
            ☆ Star <span className="counter">{info.stargazers_count}</span>
          </a>
          <a className="btn btn-sm" href={`${info.html_url}/forks`} target="_blank" rel="noreferrer">
            ⑂ Fork <span className="counter">{info.forks_count}</span>
          </a>
          <a className="btn btn-sm" href={info.html_url} target="_blank" rel="noreferrer">
            Open on GitHub ↗
          </a>
        </div>
      )}
    </div>
  );
}

function CommitBar({ commit }: { commit: LatestCommit | null | undefined }) {
  if (!commit) return <div className="box-header commit-bar muted small">&nbsp;</div>;
  const user = commit.author_login ? { login: commit.author_login, avatar_url: commit.author_avatar ?? "" } : null;
  return (
    <div className="box-header commit-bar">
      <Avatar user={user} size={20} />
      <strong>{commit.author_login ?? commit.author_name}</strong>
      <a href={commit.html_url} target="_blank" rel="noreferrer" className="commit-msg" title={commit.message}>
        {firstLine(commit.message)}
      </a>
      <span className="spacer" />
      <a href={commit.html_url} target="_blank" rel="noreferrer" className="mono muted">
        {commit.sha.slice(0, 7)}
      </a>
      <span className="muted small">· {timeAgo(commit.date)}</span>
    </div>
  );
}

function FileList({ contents, path, to }: { contents: Contents; path: string; to: (p: string) => string }) {
  if (!contents.entries.length && !path) return <Empty>This repository is empty.</Empty>;
  const parent = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
  return (
    <table className="file-table">
      <tbody>
        {path && (
          <tr>
            <td colSpan={2}>
              <Link to={to(parent)} className="file-link" title="Parent directory">
                <span className="file-icon">📁</span> ..
              </Link>
            </td>
          </tr>
        )}
        {contents.entries.map((e) => (
          <tr key={e.path}>
            <td>
              <Link to={to(e.path)} className="file-link">
                <span className="file-icon">{e.type === "dir" ? "📁" : e.type === "submodule" ? "📦" : "📄"}</span>
                {e.name}
              </Link>
            </td>
            <td className="muted small file-size">{e.type === "file" ? formatBytes(e.size) : ""}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function FileView({ file }: { file: Contents }) {
  const markdown = isMarkdown(file.name);
  const [mode, setMode] = useState<"preview" | "code">(markdown ? "preview" : "code");
  const lines = useMemo(() => {
    const text = file.content ?? "";
    if (!text) return [];
    const split = text.split("\n");
    if (split.length > 1 && split[split.length - 1] === "") split.pop();
    return split;
  }, [file.content]);
  const showPreview = markdown && mode === "preview";

  return (
    <>
      <div className="file-view-bar">
        {markdown && file.content != null && (
          <div className="segmented">
            <button type="button" className={mode === "preview" ? "active" : ""} onClick={() => setMode("preview")}>
              Preview
            </button>
            <button type="button" className={mode === "code" ? "active" : ""} onClick={() => setMode("code")}>
              Code
            </button>
          </div>
        )}
        <span className="muted small">
          {file.content != null && `${lines.length} line${lines.length === 1 ? "" : "s"} · `}
          {formatBytes(file.size)}
        </span>
        <span className="spacer" />
        {file.content != null && <CopyButton text={file.content} label="Copy" title="Copy file contents" />}
        {file.html_url && (
          <a className="btn btn-sm" href={file.html_url} target="_blank" rel="noreferrer">
            View on GitHub ↗
          </a>
        )}
      </div>
      {file.content == null ? (
        <Empty>
          {file.too_large
            ? "This file is too big to show here (over 1 MB)."
            : "Binary file not shown."}{" "}
          {file.html_url && (
            <a href={file.html_url} target="_blank" rel="noreferrer">
              View it on GitHub
            </a>
          )}
        </Empty>
      ) : showPreview ? (
        <div className="box-body">
          <Markdown text={file.content} />
        </div>
      ) : (
        <div className="code-view">
          <table>
            <tbody>
              {lines.map((line, i) => (
                <tr key={i} id={`L${i + 1}`}>
                  <td className="ln" data-line={i + 1} />
                  <td className="code">{line || " "}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}

function About({ info }: { info: RepoDetail }) {
  const total = Object.values(info.languages).reduce((a, b) => a + b, 0);
  const languages = Object.entries(info.languages).sort((a, b) => b[1] - a[1]);
  return (
    <aside className="sidebar">
      <div className="side-section">
        <div className="side-title">About</div>
        <p className="about-desc">{info.description || <span className="muted">No description provided.</span>}</p>
        {info.homepage && (
          <p className="small">
            🔗{" "}
            <a href={info.homepage} target="_blank" rel="noreferrer">
              {info.homepage.replace(/^https?:\/\//, "")}
            </a>
          </p>
        )}
        {info.topics.length > 0 && (
          <div className="topics">
            {info.topics.map((t) => (
              <Link key={t} to={`/repositories${query({ q: t })}`} className="topic">
                {t}
              </Link>
            ))}
          </div>
        )}
        <ul className="side-list muted">
          {info.license && <li>⚖ {info.license} license</li>}
          <li>☆ {info.stargazers_count} stars</li>
          <li>👁 {info.watchers_count} watching</li>
          <li>⑂ {info.forks_count} forks</li>
          <li>
            Default branch <span className="branch">{info.default_branch}</span>
          </li>
          <li>Updated {timeAgo(info.pushed_at ?? info.updated_at)}</li>
        </ul>
      </div>
      <div className="side-section">
        <div className="side-title">Quick links</div>
        <ul className="side-list">
          <li>
            <Link to={`/${info.full_name}/pulls`}>Pull requests</Link>
          </li>
          <li>
            <Link to={`/${info.full_name}/actions`}>Actions</Link>
          </li>
          <li>
            <Link to={`/${info.full_name}/pulls/new`}>New pull request</Link>
          </li>
        </ul>
      </div>
      {total > 0 && (
        <div className="side-section">
          <div className="side-title">Languages</div>
          <div className="lang-bar">
            {languages.map(([name, bytes]) => (
              <span
                key={name}
                style={{ width: `${(bytes / total) * 100}%`, background: languageColor(name) }}
                title={name}
              />
            ))}
          </div>
          <ul className="lang-list">
            {languages.map(([name, bytes]) => (
              <li key={name}>
                <span className="lang-dot" style={{ background: languageColor(name) }} />
                <strong>{name}</strong> <span className="muted">{((bytes / total) * 100).toFixed(1)}%</span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </aside>
  );
}
