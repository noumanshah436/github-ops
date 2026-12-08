import { useEffect, useRef, useState } from "react";

import { api, query } from "../api/client";
import type { RepoDetail, TokenKind } from "../api/types";
import { useTokens } from "../hooks/useTokens";
import { CopyButton } from "./common";

type Tab = "token" | "https" | "ssh" | "cli";
const TABS: { id: Tab; label: string }[] = [
  { id: "token", label: "HTTPS + token" },
  { id: "https", label: "HTTPS" },
  { id: "ssh", label: "SSH" },
  { id: "cli", label: "GitHub CLI" },
];

/** GitHub's green "Code" button: clone URLs, including an HTTPS URL with a saved token in it. */
export function CloneMenu({ repo }: { repo: RepoDetail }) {
  const { tokens } = useTokens();
  const [open, setOpen] = useState(false);
  // Opens on plain HTTPS: the URL with the token is fetched only once its tab is picked.
  const [tab, setTab] = useState<Tab>("https");
  const [kind, setKind] = useState<TokenKind>("create");
  const [tokenUrl, setTokenUrl] = useState<string | null>(null);
  const [tokenError, setTokenError] = useState<string | null>(null);
  const [reveal, setReveal] = useState(false);
  const root = useRef<HTMLDivElement>(null);

  // Forget the URL with the token at once, in the same update that closes the menu or leaves
  // its tab, not one effect later. The menu always reopens on plain HTTPS.
  const forgetToken = () => {
    setTokenUrl(null);
    setTokenError(null);
    setReveal(false);
  };
  const close = () => {
    forgetToken();
    setTab("https");
    setOpen(false);
  };
  const pickTab = (t: Tab) => {
    if (t !== tab) forgetToken();
    setTab(t);
  };

  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      if (!root.current?.contains(e.target as Node)) close();
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && close();
    document.addEventListener("mousedown", onDoc);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDoc);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  // The URL with the token is fetched only while the menu is open on that tab, and forgotten on close.
  useEffect(() => {
    setTokenUrl(null);
    setTokenError(null);
    setReveal(false);
    if (!open || tab !== "token") return;
    let cancelled = false;
    api
      .get<{ url: string }>(`/repos/${repo.full_name}/clone-url${query({ kind })}`)
      .then((r) => !cancelled && setTokenUrl(r.url))
      .catch((e) => !cancelled && setTokenError(e instanceof Error ? e.message : String(e)));
    return () => {
      cancelled = true;
    };
  }, [open, tab, kind, repo.full_name]);

  // Never hand the token to anything rendered unless the menu is open on the token tab.
  const liveTokenUrl = open && tab === "token" ? tokenUrl : null;
  const info = tokens?.[kind];
  const masked = liveTokenUrl && info ? liveTokenUrl.replace(/\/\/([^:@/]+):[^@]+@/, (_, user: string) => `//${user}:${info.masked}@`) : null;

  let url = "";
  let command = "";
  let hint: React.ReactNode = null;
  if (tab === "token") {
    url = liveTokenUrl ?? "";
    command = liveTokenUrl ? `git clone ${liveTokenUrl}` : "";
    hint = (
      <>
        Clone without a login prompt. <strong>The URL contains your token</strong>: don't share it, and git saves it
        in the clone's <code>.git/config</code>.
      </>
    );
  } else if (tab === "https") {
    url = repo.clone_url;
    command = `git clone ${url}`;
    hint = "Clone using the web URL. Git asks for your credentials.";
  } else if (tab === "ssh") {
    url = repo.ssh_url;
    command = `git clone ${url}`;
    hint = "Use a password-protected SSH key.";
  } else {
    url = `gh repo clone ${repo.full_name}`;
    command = url;
    hint = "Work fast with GitHub's official CLI.";
  }
  const shownUrl = tab === "token" && !reveal ? masked ?? "" : url;

  return (
    <div className="clone-menu" ref={root}>
      <button type="button" className="btn btn-sm btn-primary" onClick={() => (open ? close() : setOpen(true))} aria-expanded={open}>
        &lt;&gt; Code ▾
      </button>
      {open && (
        <div className="clone-popover" role="dialog" aria-label="Clone">
          <div className="clone-title">⧉ Clone</div>
          <div className="clone-tabs" role="tablist">
            {TABS.map((t) => (
              <button
                key={t.id}
                type="button"
                role="tab"
                aria-selected={tab === t.id}
                className={tab === t.id ? "active" : ""}
                onClick={() => pickTab(t.id)}
              >
                {t.label}
              </button>
            ))}
          </div>
          <div className="clone-body">
            {tab === "token" && (
              <div className="clone-token-row">
                <span className="muted small">Token</span>
                <select
                  className="input input-sm grow"
                  value={kind}
                  onChange={(e) => {
                    forgetToken();
                    setKind(e.target.value as TokenKind);
                  }}
                >
                  {(["create", "merge"] as const).map((k) => {
                    const t = tokens?.[k];
                    const name = k === "create" ? "GITHUB_TOKEN" : "GITHUB_TOKEN_MERGE";
                    return (
                      <option key={k} value={k} disabled={!t || !!t.error}>
                        {name}
                        {t?.login ? ` (${t.login})` : " (not set)"}
                      </option>
                    );
                  })}
                </select>
              </div>
            )}
            {tab === "token" && tokenError && <div className="flash flash-error small">{tokenError}</div>}
            <div className="clone-url-row">
              <input
                className="input input-sm mono grow"
                readOnly
                value={tab === "token" && !tokenUrl && !tokenError ? "Loading…" : shownUrl}
                onFocus={(e) => e.target.select()}
                aria-label="Clone URL"
              />
              {tab === "token" && (
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={!tokenUrl}
                  onClick={() => setReveal((r) => !r)}
                  title={reveal ? "Hide the token" : "Show the token"}
                >
                  {reveal ? "Hide" : "Show"}
                </button>
              )}
              {url && (
                <CopyButton
                  text={url}
                  label={tab === "token" ? "Copy with token" : "Copy"}
                  title={tab === "token" ? "Copies the full URL, token included" : "Copy URL"}
                  className="btn btn-sm"
                />
              )}
            </div>
            <p className="muted small clone-hint">{hint}</p>
            {tab !== "cli" && command && (
              <div className="clone-actions">
                <CopyButton
                  text={command}
                  label="Copy git clone command"
                  className="btn btn-sm"
                  title={tab === "token" ? "git clone <URL with token>" : command}
                />
              </div>
            )}
          </div>
          <div className="clone-footer">
            <a href={repo.html_url} target="_blank" rel="noreferrer">
              Open on GitHub ↗
            </a>
            <a href={`${repo.html_url}/archive/refs/heads/${repo.default_branch}.zip`} target="_blank" rel="noreferrer">
              Download ZIP
            </a>
          </div>
        </div>
      )}
    </div>
  );
}
