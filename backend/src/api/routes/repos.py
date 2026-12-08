"""Repositories GITHUB_TOKEN can see: list, details, files, README, branches, comparisons."""

import asyncio
import base64
import binascii
import logging
from typing import Any
from urllib.parse import quote, urlsplit, urlunsplit

from fastapi import APIRouter, HTTPException, Response

from src.schemas.repos import (
    CloneUrlOut,
    CompareOut,
    ContentEntry,
    ContentsOut,
    LatestCommitOut,
    ReadmeOut,
    RepoDetailOut,
    RepoOut,
)
from src.services.github_client import github
from src.services.token_store import TokenKind

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/repos", tags=["repos"])

# GitHub's contents API inlines files up to 1 MB; bigger ones come back without content.
MAX_INLINE_BYTES = 1024 * 1024


def _repo_fields(r: dict[str, Any]) -> dict[str, Any]:
    """Flatten the nested objects of a GitHub repository into RepoOut/RepoDetailOut fields."""
    return {
        **r,
        "owner": (r.get("owner") or {}).get("login", ""),
        "topics": r.get("topics") or [],
        "license": (r.get("license") or {}).get("spdx_id") or None,
        "parent": (r.get("parent") or {}).get("full_name"),
    }


def _decode(encoded: str) -> tuple[str | None, bool]:
    """Decode base64 file content. Returns (text, is_binary); text is None for binary files."""
    try:
        raw = base64.b64decode(encoded)
    except (binascii.Error, ValueError):
        return None, True
    if b"\0" in raw[:8000]:
        return None, True
    try:
        return raw.decode("utf-8"), False
    except UnicodeDecodeError:
        return None, True


@router.get("")
async def list_repos() -> list[RepoOut]:
    """List repositories `GITHUB_TOKEN` can see, most recently pushed first.

    Includes repositories the account **owns**, **collaborates on**, or reaches through an
    **organization**. Reads at most 300 repositories.

    Returns:

    - list[RepoOut]: Name, owner, visibility, description, language, stars, forks, topics,
        fork/archived flags, default branch and push/update times of each repository.

    Raises:

    - HTTPException: Any status GitHub returns, with GitHub's message (e.g. HTTP 403 for a
        missing token permission, HTTP 404 if not found); HTTP 400 if the token isn't saved;
        HTTP 502/504 if GitHub can't be reached.

    """
    repos = await github.get_pages(
        "/user/repos",
        max_pages=3,
        sort="pushed",
        affiliation="owner,collaborator,organization_member",
    )
    return [RepoOut.model_validate(_repo_fields(r)) for r in repos]


@router.get("/{owner}/{repo}")
async def get_repo(owner: str, repo: str) -> RepoDetailOut:
    """Show one repository, as in the header and **About** box of its GitHub page.

    Args:

    - owner (str): Path. Repository owner (user or organization login).
    - repo (str): Path. Repository name.

    Returns:

    - RepoDetailOut: Everything in `RepoOut`, plus homepage, watchers, size, license, HTTPS and
        SSH clone URLs (without a token), the fork parent and the bytes of code per language.

    Raises:

    - HTTPException: Any status GitHub returns, with GitHub's message (e.g. HTTP 404 if not
        found); HTTP 400 if the token isn't saved; HTTP 502/504 if GitHub can't be reached.

    """
    data, languages = await asyncio.gather(
        github.get_json(f"/repos/{owner}/{repo}"),
        github.get_json(f"/repos/{owner}/{repo}/languages"),
        return_exceptions=True,
    )
    if isinstance(data, BaseException):
        raise data
    if isinstance(languages, BaseException):  # the language bar is optional
        logger.info("%s/%s: languages unreadable: %s", owner, repo, languages)
        languages = {}
    return RepoDetailOut.model_validate(
        {**_repo_fields(data), "languages": languages or {}}
    )


@router.get("/{owner}/{repo}/contents")
async def get_contents(
    owner: str, repo: str, path: str = "", ref: str | None = None
) -> ContentsOut:
    """List a directory or read a file, as on the repository's **Code** tab.

    Directories are listed folders first, then files, each alphabetically. A text file under
    1 MB comes back with its content; a binary or bigger file comes back without it.

    Args:

    - owner (str): Path. Repository owner (user or organization login).
    - repo (str): Path. Repository name.
    - path (str): Query. Path in the repository; empty for the root.
    - ref (str | None): Query. Branch, tag or commit; the default branch when omitted.

    Returns:

    - ContentsOut: `type` `dir` with `entries`, or `type` `file` with `content` (or `binary` /
        `too_large` set). The root of an empty repository is an empty directory.

    Raises:

    - HTTPException: HTTP 404 if the path or ref doesn't exist; otherwise any status GitHub
        returns, with GitHub's message; HTTP 400 if the token isn't saved; HTTP 502/504 if
        GitHub can't be reached.

    """
    clean = path.strip("/")
    try:
        data = await github.get_json(
            f"/repos/{owner}/{repo}/contents/{quote(clean, safe='/')}", ref=ref
        )
    except HTTPException as exc:
        if exc.status_code == 404 and not clean and "empty" in str(exc.detail).lower():
            return ContentsOut(type="dir", path="")
        raise
    if isinstance(data, list):
        entries = [ContentEntry.model_validate(e) for e in data]
        entries.sort(key=lambda e: (e.type != "dir", e.name.lower()))
        return ContentsOut(type="dir", path=clean, entries=entries)
    size = data.get("size", 0)
    out = ContentsOut(
        type="file",
        path=data.get("path", clean),
        name=data.get("name", ""),
        size=size,
        html_url=data.get("html_url"),
    )
    if data.get("type") != "file":  # symlink or submodule
        out.binary = True
        return out
    if size > MAX_INLINE_BYTES or data.get("encoding") != "base64":
        out.too_large = True
        return out
    out.content, out.binary = _decode(data.get("content", ""))
    return out


@router.get("/{owner}/{repo}/readme")
async def get_readme(
    owner: str, repo: str, path: str = "", ref: str | None = None
) -> ReadmeOut | None:
    """Read the README of a directory, as GitHub shows it under the file list.

    Args:

    - owner (str): Path. Repository owner (user or organization login).
    - repo (str): Path. Repository name.
    - path (str): Query. Directory; empty for the root.
    - ref (str | None): Query. Branch, tag or commit; the default branch when omitted.

    Returns:

    - ReadmeOut | None: File name, path and text, or `null` when the directory exists but has
        no README (or it isn't text), and for an empty repository.

    Raises:

    - HTTPException: HTTP 404 if the repository, `ref` or directory doesn't exist (or the token
        can't see it); otherwise any status GitHub returns, with GitHub's message; HTTP 400 if
        the token isn't saved; HTTP 502/504 if GitHub can't be reached.

    """
    clean = path.strip("/")
    suffix = f"/{quote(clean, safe='/')}" if clean else ""
    try:
        data = await github.get_json(f"/repos/{owner}/{repo}/readme{suffix}", ref=ref)
    except HTTPException as exc:
        if exc.status_code != 404:
            raise
        # GitHub answers 404 both for "no README here" and for a bad repository, ref or path.
        # Only in the first case does the directory itself exist.
        try:
            await github.get_json(
                f"/repos/{owner}/{repo}/contents/{quote(clean, safe='/')}", ref=ref
            )
        except HTTPException as missing:
            if missing.status_code == 404 and "empty" in str(missing.detail).lower():
                return None  # an empty repository has no README
            raise
        return None
    text, binary = _decode(data.get("content", ""))
    if binary or text is None:
        return None
    return ReadmeOut(name=data["name"], path=data["path"], content=text)


@router.get("/{owner}/{repo}/latest-commit")
async def latest_commit(
    owner: str, repo: str, path: str = "", ref: str | None = None
) -> LatestCommitOut | None:
    """Show the last commit that touched a path, as in the bar above GitHub's file list.

    Args:

    - owner (str): Path. Repository owner (user or organization login).
    - repo (str): Path. Repository name.
    - path (str): Query. File or directory; empty for the whole repository.
    - ref (str | None): Query. Branch, tag or commit; the default branch when omitted.

    Returns:

    - LatestCommitOut | None: SHA, first line of the message, author and date, or `null` for an
        empty repository or a path with no commits.

    Raises:

    - HTTPException: Any status GitHub returns other than 404/409, with GitHub's message; HTTP
        400 if the token isn't saved; HTTP 502/504 if GitHub can't be reached.

    """
    try:
        commits = await github.get_json(
            f"/repos/{owner}/{repo}/commits",
            sha=ref,
            path=path.strip("/"),
            per_page=1,
        )
    except HTTPException as exc:
        if exc.status_code in (404, 409):  # 409: the repository is empty
            return None
        raise
    if not commits:
        return None
    c = commits[0]
    author = c.get("author") or {}
    git_author = c["commit"].get("author") or {}
    return LatestCommitOut(
        sha=c["sha"],
        message=c["commit"]["message"].split("\n", 1)[0],
        author_name=git_author.get("name", ""),
        author_login=author.get("login"),
        author_avatar=author.get("avatar_url"),
        date=git_author.get("date", ""),
        html_url=c["html_url"],
    )


@router.get("/{owner}/{repo}/clone-url")
async def clone_url(
    owner: str, repo: str, response: Response, kind: TokenKind = "create"
) -> CloneUrlOut:
    """Build an HTTPS clone URL with a saved token in it, so `git clone` needs no login.

    The URL has the form `https://x-access-token:<token>@github.com/<owner>/<repo>.git`. It
    **contains the secret token**: the UI fetches it only when you ask to see or copy it.

    Args:

    - owner (str): Path. Repository owner (user or organization login).
    - repo (str): Path. Repository name.
    - kind (str): Query. Which token to put in the URL: `create` (`GITHUB_TOKEN`, default) or
        `merge` (`GITHUB_TOKEN_MERGE`).

    Returns:

    - CloneUrlOut: `url`, the clone URL with the token.

    Raises:

    - HTTPException: HTTP 400 if that token isn't saved; otherwise any status GitHub returns
        (e.g. HTTP 404 if the token can't see the repository); HTTP 502/504 if GitHub can't be
        reached.

    """
    data = await github.get_json(f"/repos/{owner}/{repo}", kind)
    token = github.token(kind)
    parts = urlsplit(data["clone_url"])
    # Keep host and port exactly as GitHub wrote them (IPv6 brackets included); swap the user.
    host = parts.netloc.rsplit("@", 1)[-1]
    netloc = f"x-access-token:{quote(token, safe='')}@{host}"
    # The body holds a secret: keep it out of browser and proxy caches.
    response.headers["Cache-Control"] = "no-store"
    return CloneUrlOut(url=urlunsplit(parts._replace(netloc=netloc)))


@router.get("/{owner}/{repo}/branches")
async def list_branches(owner: str, repo: str) -> list[str]:
    """List the repository's branch names. Reads at most **500** branches.

    Args:

    - owner (str): Path. Repository owner (user or organization login).
    - repo (str): Path. Repository name.

    Returns:

    - list[str]: Branch names.

    Raises:

    - HTTPException: Any status GitHub returns, with GitHub's message (e.g. HTTP 403 for a
        missing token permission, HTTP 404 if not found); HTTP 400 if the token isn't saved;
        HTTP 502/504 if GitHub can't be reached.

    """
    branches = await github.get_pages(f"/repos/{owner}/{repo}/branches", max_pages=5)
    return [b["name"] for b in branches]


@router.get("/{owner}/{repo}/compare")
async def compare(owner: str, repo: str, base: str, head: str) -> CompareOut:
    """Compare two branches, as on GitHub's **Compare** page.

    Used before creating a PR to show how far `head` is **ahead of** and **behind** `base`, and
    which commits and files differ.

    Args:

    - owner (str): Path. Repository owner (user or organization login).
    - repo (str): Path. Repository name.
    - base (str): Query. Branch the changes would merge into.
    - head (str): Query. Branch with the changes.

    Returns:

    - CompareOut: `status`, `ahead_by`, `behind_by`, `commits` and `files`.

    Raises:

    - HTTPException: HTTP 404 if either branch doesn't exist; otherwise any status GitHub
        returns, with GitHub's message (e.g. HTTP 403 for a missing token permission, HTTP 404
        if not found); HTTP 400 if the token isn't saved; HTTP 502/504 if GitHub can't be
        reached.

    """
    data = await github.get_json(f"/repos/{owner}/{repo}/compare/{base}...{head}")
    return CompareOut(
        status=data["status"],
        ahead_by=data["ahead_by"],
        behind_by=data["behind_by"],
        commits=data["commits"],
        files=data.get("files", []),
    )
