"""GitHub's Branches page: list branches with their status, and create, delete, restore, rename
or make one the default."""

import asyncio
import hashlib
import logging
import time
from typing import Any
from urllib.parse import quote

from fastapi import APIRouter, HTTPException

from src.schemas.branches import (
    BranchCreateIn,
    BranchesOut,
    BranchInfo,
    BranchPull,
    BranchRefOut,
    BranchRenameIn,
    DefaultBranchIn,
)
from src.services.github_client import github
from src.services.token_store import TokenKind, token_store

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/repos/{owner}/{repo}", tags=["branches"])

MAX_BRANCHES = 500
BATCH_SIZE = 25
PARALLEL_BATCHES = 6

# Fields read for each branch. `compare(headRef: $base)` compares the branch (as base) with the
# default branch (as head), so its aheadBy is how far the branch is *behind* the default branch
# and behindBy how far it is *ahead*.
BRANCH_FRAGMENT = """
fragment BranchFields on Ref {
  name
  target {
    ... on Commit {
      oid
      committedDate
      messageHeadline
      author { name user { login avatarUrl } }
      statusCheckRollup @include(if: $checks) { state }
    }
  }
  compare(headRef: $base) { aheadBy behindBy }
  associatedPullRequests(first: 1, orderBy: {field: CREATED_AT, direction: DESC}) {
    nodes { number title state isDraft url }
  }
}
"""


def _batch_query(count: int) -> str:
    """One query that reads `count` branches by name, as aliases b0, b1, ..."""
    params = "".join(f", $b{i}: String!" for i in range(count))
    refs = " ".join(
        f"b{i}: ref(qualifiedName: $b{i}) {{ ...BranchFields }}" for i in range(count)
    )
    return (
        "query($owner: String!, $name: String!, $base: String!, $checks: Boolean!"
        f"{params}) {{ repository(owner: $owner, name: $name) {{ {refs} }} }}"
        f"{BRANCH_FRAGMENT}"
    )


CHECKS_NOTE = (
    "Check status isn't shown: the token can't read checks or commit statuses."
)

# Repositories whose check status the token can't read, so later loads skip the failing try.
# Keyed by a hash of the token (never the token itself), and forgotten after an hour so a
# permission granted later shows up.
NO_CHECKS_TTL_SECONDS = 3600
NO_CHECKS_MAX = 256
no_checks_cache: dict[tuple[str, str, str], float] = {}


def _no_checks_key(owner: str, repo: str) -> tuple[str, str, str]:
    token = token_store.get("create") or ""
    digest = hashlib.sha256(token.encode()).hexdigest()[:16]
    return digest, owner.lower(), repo.lower()


def _checks_unreadable(key: tuple[str, str, str]) -> bool:
    seen = no_checks_cache.get(key)
    if seen is None:
        return False
    if time.monotonic() - seen > NO_CHECKS_TTL_SECONDS:
        del no_checks_cache[key]
        return False
    return True


def _remember_checks_unreadable(key: tuple[str, str, str]) -> None:
    if len(no_checks_cache) >= NO_CHECKS_MAX:
        del no_checks_cache[min(no_checks_cache, key=no_checks_cache.__getitem__)]
    no_checks_cache[key] = time.monotonic()


def _is_permission_error(exc: HTTPException) -> bool:
    """A 403 because the token lacks a permission, not a rate limit or abuse block."""
    detail = str(exc.detail).lower()
    return (
        exc.status_code == 403
        and ("not accessible" in detail or "permission" in detail)
        and "rate limit" not in detail
    )


def _branch_from_node(node: dict[str, Any]) -> BranchInfo:
    commit = node.get("target") or {}
    author = commit.get("author") or {}
    user = author.get("user") or {}
    compare = node.get("compare") or {}
    pulls = (node.get("associatedPullRequests") or {}).get("nodes") or []
    pull = pulls[0] if pulls else None
    return BranchInfo(
        name=node["name"],
        sha=commit.get("oid", ""),
        updated_at=commit.get("committedDate"),
        message=commit.get("messageHeadline"),
        author_name=author.get("name"),
        author_login=user.get("login"),
        author_avatar=user.get("avatarUrl"),
        checks=(commit.get("statusCheckRollup") or {}).get("state"),
        ahead_by=compare.get("behindBy"),
        behind_by=compare.get("aheadBy"),
        pull=BranchPull(
            number=pull["number"],
            title=pull["title"],
            state=pull["state"],
            draft=pull["isDraft"],
            url=pull["url"],
        )
        if pull
        else None,
    )


async def _read_branches(
    owner: str, repo: str, base: str, names: list[str]
) -> tuple[list[dict[str, Any]], bool]:
    """Read branches by name, in batches run side by side.

    Returns (nodes, whether check status was read). If the token can't read checks, the
    batches are read again without them, and later calls skip them straight away.
    """
    key = _no_checks_key(owner, repo)
    limit = asyncio.Semaphore(PARALLEL_BATCHES)

    async def batch(chunk: list[str], checks: bool) -> list[dict[str, Any]]:
        variables: dict[str, Any] = {
            "owner": owner,
            "name": repo,
            "base": base,
            "checks": checks,
        }
        variables |= {f"b{i}": f"refs/heads/{n}" for i, n in enumerate(chunk)}
        async with limit:
            data = await github.graphql(_batch_query(len(chunk)), variables)
        # A branch deleted since it was listed comes back as null.
        return [node for node in data["repository"].values() if node]

    async def read_all(checks: bool) -> list[dict[str, Any]]:
        chunks = [names[i : i + BATCH_SIZE] for i in range(0, len(names), BATCH_SIZE)]
        # A TaskGroup cancels the other batches as soon as one fails, so a permission
        # fallback never runs alongside leftover requests from the first attempt.
        try:
            async with asyncio.TaskGroup() as group:
                tasks = [group.create_task(batch(c, checks)) for c in chunks]
        except ExceptionGroup as eg:
            raise eg.exceptions[0] from None
        return [node for task in tasks for node in task.result()]

    if _checks_unreadable(key):
        return await read_all(checks=False), False
    try:
        return await read_all(checks=True), True
    except HTTPException as exc:
        if not _is_permission_error(exc):
            raise
        logger.info("%s/%s: check status unreadable: %s", owner, repo, exc.detail)
        _remember_checks_unreadable(key)
        return await read_all(checks=False), False


@router.get("/branch-overview")
async def branch_overview(owner: str, repo: str) -> BranchesOut:
    """List branches as GitHub's **Branches** page does, most recently updated first.

    For each branch: last commit (author, date, message), check status, commits **ahead of**
    and **behind** the default branch, the latest pull request from it, and whether it's
    protected. Reads at most 500 branches (GitHub lists them alphabetically); `truncated` is
    set when there may be more.

    Args:

    - owner (str): Path. Repository owner (user or organization login).
    - repo (str): Path. Repository name.

    Returns:

    - BranchesOut: `default_branch`, `total_count` (branches returned), `truncated`, `branches`,
        and `notes` naming what's missing (check status is left out if the token can't read
        checks).

    Raises:

    - HTTPException: Any status GitHub returns, with GitHub's message (e.g. HTTP 404 if not
        found); HTTP 400 if the token isn't saved; HTTP 502/504 if GitHub can't be reached.

    """
    info, rest_branches = await asyncio.gather(
        github.get_json(f"/repos/{owner}/{repo}"),
        github.get_pages(
            f"/repos/{owner}/{repo}/branches", max_pages=MAX_BRANCHES // 100
        ),
    )
    default = info["default_branch"]
    names = [b["name"] for b in rest_branches]
    nodes, checks = await _read_branches(owner, repo, default, names)
    notes = [] if checks else [CHECKS_NOTE]
    # GitHub lists branches alphabetically, so a full read may have stopped short.
    truncated = len(names) >= MAX_BRANCHES
    if truncated:
        notes.append(
            f"Only the first {MAX_BRANCHES} branches (alphabetically) are shown; "
            "there may be more."
        )
    protected = {b["name"] for b in rest_branches if b.get("protected")}
    branches = [_branch_from_node(n) for n in nodes]
    for b in branches:
        b.protected = b.name in protected
    branches.sort(key=lambda b: b.updated_at or "", reverse=True)
    return BranchesOut(
        default_branch=default,
        total_count=len(branches),
        truncated=truncated,
        branches=branches,
        notes=notes,
    )


@router.post("/branches", status_code=201)
async def create_branch(owner: str, repo: str, body: BranchCreateIn) -> BranchRefOut:
    """Create a branch, from another branch (`source`) or from an exact commit (`sha`).

    With `sha` this also **restores** a branch that was just deleted. Needs **Contents: read &
    write** on the acting token.

    Args:

    - owner (str): Path. Repository owner (user or organization login).
    - repo (str): Path. Repository name.
    - body (BranchCreateIn): JSON body with `name`; `sha`, or `source` (default: the default
        branch); and `account`: which saved token acts, `create` (default) or `merge`.

    Returns:

    - BranchRefOut: HTTP 201 with the new branch's name and commit SHA.

    Raises:

    - HTTPException: HTTP 422 if the branch already exists or the name isn't valid; HTTP 404 if
        `source` doesn't exist; otherwise any status GitHub returns, with GitHub's message (e.g.
        HTTP 403 for a missing token permission); HTTP 400 if the token isn't saved; HTTP
        502/504 if GitHub can't be reached.

    """
    name = body.name
    sha = body.sha
    if not sha:
        source = body.source
        if not source:
            source = (await github.get_json(f"/repos/{owner}/{repo}", body.account))[
                "default_branch"
            ]
        commit = await github.get_json(
            f"/repos/{owner}/{repo}/commits/{quote(source, safe='/')}", body.account
        )
        sha = commit["sha"]
    await github.request(
        "POST",
        f"/repos/{owner}/{repo}/git/refs",
        body.account,
        json={"ref": f"refs/heads/{name}", "sha": sha},
    )
    return BranchRefOut(name=name, sha=sha)


@router.delete("/branches/{branch:path}")
async def delete_branch(
    owner: str, repo: str, branch: str, account: TokenKind = "create"
) -> BranchRefOut:
    """Delete a branch. Returns the commit it pointed at, so it can be restored.

    The default branch can't be deleted. Deleting the head branch of an **open** pull request
    closes that pull request. Needs **Contents: read & write** on the acting token.

    Args:

    - owner (str): Path. Repository owner (user or organization login).
    - repo (str): Path. Repository name.
    - branch (str): Path. Branch name; may contain `/`.
    - account (str, optional): Query. Which saved token acts: `create` (`GITHUB_TOKEN`, default)
        or `merge` (`GITHUB_TOKEN_MERGE`).

    Returns:

    - BranchRefOut: The deleted branch's name and last commit SHA; restore it with `POST
        /branches` and that `sha`.

    Raises:

    - HTTPException: HTTP 409 for the default branch; HTTP 404 if the branch doesn't exist;
        HTTP 422 if it's protected; otherwise any status GitHub returns, with GitHub's message
        (e.g. HTTP 403 for a missing token permission); HTTP 400 if the token isn't saved; HTTP
        502/504 if GitHub can't be reached.

    """
    info = await github.get_json(f"/repos/{owner}/{repo}", account)
    if branch == info["default_branch"]:
        raise HTTPException(
            409,
            "The default branch can't be deleted. Make another branch the default first.",
        )
    name = quote(branch, safe="/")
    # /git/ref/ (singular) matches the name exactly; /git/refs/ would also list prefixes.
    ref = await github.get_json(f"/repos/{owner}/{repo}/git/ref/heads/{name}", account)
    await github.request(
        "DELETE", f"/repos/{owner}/{repo}/git/refs/heads/{name}", account
    )
    return BranchRefOut(name=branch, sha=ref["object"]["sha"])


@router.post("/branches/{branch:path}/rename")
async def rename_branch(
    owner: str, repo: str, branch: str, body: BranchRenameIn
) -> BranchRefOut:
    """Rename a branch. Open pull requests and branch protection follow the new name.

    Renaming the default branch needs **Administration: write**; other branches need
    **Contents: read & write** on the acting token.

    Args:

    - owner (str): Path. Repository owner (user or organization login).
    - repo (str): Path. Repository name.
    - branch (str): Path. Current branch name; may contain `/`.
    - body (BranchRenameIn): JSON body with `new_name`, and `account`: which saved token acts,
        `create` (default) or `merge`.

    Returns:

    - BranchRefOut: The branch's new name and its commit SHA.

    Raises:

    - HTTPException: HTTP 404 if the branch doesn't exist; HTTP 422 if the new name is taken or
        not valid; otherwise any status GitHub returns, with GitHub's message (e.g. HTTP 403 for
        a missing token permission); HTTP 400 if the token isn't saved; HTTP 502/504 if GitHub
        can't be reached.

    """
    response = await github.request(
        "POST",
        f"/repos/{owner}/{repo}/branches/{quote(branch, safe='/')}/rename",
        body.account,
        json={"new_name": body.new_name},
    )
    data = response.json()
    return BranchRefOut(name=data["name"], sha=data["commit"]["sha"])


@router.put("/default-branch")
async def set_default_branch(
    owner: str, repo: str, body: DefaultBranchIn
) -> dict[str, str]:
    """Make a branch the repository's default branch.

    Needs **Administration: read & write** on the acting token.

    Args:

    - owner (str): Path. Repository owner (user or organization login).
    - repo (str): Path. Repository name.
    - body (DefaultBranchIn): JSON body with `branch`, and `account`: which saved token acts,
        `create` (default) or `merge`.

    Returns:

    - dict: `default_branch`, the new default branch.

    Raises:

    - HTTPException: HTTP 422 if the branch doesn't exist; otherwise any status GitHub returns,
        with GitHub's message (e.g. HTTP 403 for a missing token permission); HTTP 400 if the
        token isn't saved; HTTP 502/504 if GitHub can't be reached.

    """
    response = await github.request(
        "PATCH",
        f"/repos/{owner}/{repo}",
        body.account,
        json={"default_branch": body.branch},
    )
    return {"default_branch": response.json()["default_branch"]}
