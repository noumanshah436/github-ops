"""Offline tests: GitHub is never called; the client's request method is mocked."""

import asyncio
import base64
from pathlib import Path
from typing import Any

import httpx
import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient

from src.api.routes import branches as branches_route
from src.main import app
from src.services.github_client import error_message, github
from src.services.token_store import TokenStore, mask, token_store
from src.utils.checks import summarize_checks

CREATE_TOKEN = "github_pat_create_1234567890abcdefghij"
MERGE_TOKEN = "github_pat_merge_1234567890abcdefghijk"


@pytest.fixture
def env_file(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    path = tmp_path / ".env"
    monkeypatch.setattr(token_store, "env_file", path)
    monkeypatch.delenv("GITHUB_TOKEN", raising=False)
    monkeypatch.delenv("GITHUB_TOKEN_MERGE", raising=False)
    return path


@pytest.fixture
def calls(monkeypatch: pytest.MonkeyPatch) -> list[dict[str, Any]]:
    """Record GitHub calls and answer with canned JSON."""
    recorded: list[dict[str, Any]] = []

    async def fake_request(
        method: str, path: str, kind: str = "create", **kwargs: Any
    ) -> httpx.Response:
        recorded.append({"method": method, "path": path, "kind": kind, **kwargs})
        if path == "/user":
            return httpx.Response(
                200, json={"login": "octo"}, headers={"x-oauth-scopes": "repo"}
            )
        return httpx.Response(200, json={"merged": True})

    monkeypatch.setattr(github, "request", fake_request)
    return recorded


def test_tokens_saved_under_doc_names_in_env_file(env_file: Path) -> None:
    env_file.write_text("GH_OPS_PORT=9000\n", encoding="utf-8")
    store = TokenStore(env_file)
    store.put("create", f"  {CREATE_TOKEN}  ")
    store.put("merge", MERGE_TOKEN)
    assert env_file.read_text(encoding="utf-8").splitlines() == [
        "GH_OPS_PORT=9000",
        f"GITHUB_TOKEN={CREATE_TOKEN}",
        f"GITHUB_TOKEN_MERGE={MERGE_TOKEN}",
    ]
    store.delete("create")
    assert store.get("create") is None
    assert store.get("merge") == MERGE_TOKEN


def test_exported_shell_variable_is_used_when_env_file_has_none(
    env_file: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    env_file.write_text("export GITHUB_TOKEN_MERGE='quoted_value'\n", encoding="utf-8")
    monkeypatch.setenv("GITHUB_TOKEN", CREATE_TOKEN)
    store = TokenStore(env_file)
    assert (store.get("create"), store.source("create")) == (
        CREATE_TOKEN,
        "environment",
    )
    assert (store.get("merge"), store.source("merge")) == ("quoted_value", "env_file")


def test_mask_never_shows_whole_token() -> None:
    assert mask(CREATE_TOKEN) == "github_p…ghij"
    assert mask("short") == "…"


def test_checks_summary_counts_runs_and_statuses() -> None:
    runs = [
        {"status": "completed", "conclusion": "success"},
        {"status": "completed", "conclusion": "failure"},
        {"status": "in_progress", "conclusion": None},
        {"status": "completed", "conclusion": "skipped"},
    ]
    statuses = [{"state": "success"}, {"state": "error"}]
    summary = summarize_checks(runs, statuses)
    assert summary.model_dump() == {
        "total": 6,
        "success": 2,
        "failure": 2,
        "pending": 1,
        "skipped": 1,
    }


def test_saving_token_returns_masked_identity_only(
    env_file: Path, calls: list[dict[str, Any]]
) -> None:
    response = TestClient(app).put("/api/tokens/merge", json={"token": MERGE_TOKEN})
    assert response.status_code == 200
    assert MERGE_TOKEN not in response.text
    body = response.json()
    assert (body["env_name"], body["login"], body["source"]) == (
        "GITHUB_TOKEN_MERGE",
        "octo",
        "env_file",
    )
    assert f"GITHUB_TOKEN_MERGE={MERGE_TOKEN}" in env_file.read_text(encoding="utf-8")


def test_create_pr_uses_create_token(calls: list[dict[str, Any]]) -> None:
    body = {"title": "t", "head": "feature", "base": "staging"}
    assert (
        TestClient(app).post("/api/repos/acme/app/pulls", json=body).status_code == 201
    )
    assert (calls[-1]["path"], calls[-1]["kind"]) == ("/repos/acme/app/pulls", "create")


def test_approve_and_merge_use_merge_token(calls: list[dict[str, Any]]) -> None:
    client = TestClient(app)
    assert (
        client.post("/api/repos/acme/app/pulls/7/approve", json={}).status_code == 200
    )
    assert calls[-1]["kind"] == "merge"
    assert calls[-1]["json"] == {"event": "APPROVE", "body": "LGTM"}
    response = client.put(
        "/api/repos/acme/app/pulls/7/merge", json={"sha": "abc1234def"}
    )
    assert response.status_code == 200
    assert (calls[-1]["method"], calls[-1]["kind"]) == ("PUT", "merge")
    assert calls[-1]["json"] == {"sha": "abc1234def", "merge_method": "merge"}


def test_missing_token_is_a_clear_400(env_file: Path) -> None:
    response = TestClient(app).get("/api/repos")
    assert response.status_code == 400
    assert "GITHUB_TOKEN (create PR)" in response.json()["detail"]


def test_pr_detail_falls_back_to_actions_when_token_cant_read_checks(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Fine-grained token without Checks/Commit statuses permission: PR still loads."""
    from fastapi import HTTPException

    async def fake_get_json(path: str, kind: str = "create", **params: Any) -> Any:
        if path.endswith("/pulls/5"):
            return {
                "head": {"sha": "abc123", "label": "acme:feat"},
                "base": {"ref": "main"},
                "state": "open",
            }
        if path.endswith("/compare/main...acme:feat"):
            return {"behind_by": 3}
        if path.endswith("/reviews"):
            return []
        if path.endswith(("/check-runs", "/status")):
            raise HTTPException(
                403, "GitHub: Resource not accessible by personal access token"
            )
        if path.endswith("/actions/runs"):
            assert params["head_sha"] == "abc123"
            run = {
                "id": 9,
                "name": "CI",
                "status": "completed",
                "conclusion": "failure",
                "html_url": "u",
            }
            return {"workflow_runs": [run]}
        raise AssertionError(path)

    monkeypatch.setattr(github, "get_json", fake_get_json)
    response = TestClient(app).get("/api/repos/acme/app/pulls/5")
    assert response.status_code == 200
    body = response.json()
    assert body["check_runs"][0]["workflow_run_id"] == 9
    assert body["behind_by"] == 3
    assert body["checks_summary"]["failure"] == 1
    assert any("Checks: read" in n for n in body["checks_notes"])
    assert any("Commit statuses: read" in n for n in body["checks_notes"])


def test_pull_list_uses_graphql_page(monkeypatch: pytest.MonkeyPatch) -> None:
    seen: dict[str, Any] = {}

    async def fake_graphql(
        query: str, variables: dict[str, Any], kind: str = "create"
    ) -> Any:
        seen.update(variables)
        node = {
            "number": 3,
            "title": "Fix",
            "state": "MERGED",
            "isDraft": False,
            "mergedAt": "2026-11-18T10:00:00Z",
            "createdAt": "2026-11-17T10:00:00Z",
            "updatedAt": "2026-11-18T10:00:00Z",
            "url": "u",
            "headRefName": "fix/x",
            "headRefOid": "abc",
            "baseRefName": "staging",
            "author": None,
        }
        page = {
            "totalCount": 40,
            "pageInfo": {"hasNextPage": True, "endCursor": "CUR"},
            "nodes": [node],
        }
        return {"repository": {"pullRequests": page}}

    monkeypatch.setattr(github, "graphql", fake_graphql)
    response = TestClient(app).get(
        "/api/repos/acme/app/pulls", params={"state": "closed", "after": "PREV"}
    )
    assert response.status_code == 200
    body = response.json()
    assert (
        seen["states"] == ["CLOSED", "MERGED"]
        and seen["after"] == "PREV"
        and seen["first"] == 25
    )
    assert (body["total_count"], body["has_next_page"], body["end_cursor"]) == (
        40,
        True,
        "CUR",
    )
    item = body["items"][0]
    assert (item["state"], item["merged_at"], item["user"]["login"]) == (
        "closed",
        "2026-11-18T10:00:00Z",
        "ghost",
    )
    assert (item["head"]["ref"], item["base"]["ref"]) == ("fix/x", "staging")


def test_cors_allows_only_the_frontend_origin() -> None:
    client = TestClient(app)
    preflight = {"Access-Control-Request-Method": "PUT"}
    ok = client.options(
        "/api/tokens/create", headers={"Origin": "http://127.0.0.1:5173", **preflight}
    )
    assert ok.headers.get("access-control-allow-origin") == "http://127.0.0.1:5173"
    other = client.options(
        "/api/tokens/create", headers={"Origin": "https://evil.example", **preflight}
    )
    assert "access-control-allow-origin" not in other.headers
    simple = client.get("/api/health", headers={"Origin": "https://evil.example"})
    assert "access-control-allow-origin" not in simple.headers


def test_root_redirects_to_swagger() -> None:
    response = TestClient(app).get("/", follow_redirects=False)
    assert response.status_code == 307
    assert response.headers["location"] == "/docs"


def test_runs_list_is_paged(env_file: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    seen: list[dict[str, Any]] = []

    async def fake_get_json(path: str, kind: str = "create", **params: Any) -> Any:
        seen.append(params)
        return {"total_count": 2500, "workflow_runs": [{"id": 1}]}

    monkeypatch.setattr(github, "get_json", fake_get_json)
    client = TestClient(app)

    body = client.get("/api/repos/o/r/actions/runs?page=3&per_page=30").json()
    assert seen[-1]["page"] == 3 and seen[-1]["per_page"] == 30
    assert body == {
        "items": [{"id": 1}],
        "total_count": 2500,
        "page": 3,
        "per_page": 30,
        "last_page": 84,
    }

    # With a filter GitHub stops at 1,000 runs, so the last page is 34, not 84.
    body = client.get("/api/repos/o/r/actions/runs?branch=main&per_page=30").json()
    assert body["last_page"] == 34

    assert client.get("/api/repos/o/r/actions/runs?page=0").status_code == 422


def test_env_file_values_lose_only_matching_quotes(env_file: Path) -> None:
    env_file.write_text(
        'GITHUB_TOKEN="abc"\nGITHUB_TOKEN_MERGE=abc\'\n', encoding="utf-8"
    )
    store = TokenStore(env_file)
    assert store.get("create") == "abc"
    assert store.get("merge") == "abc'"


def test_github_error_messages_are_truncated() -> None:
    huge = "x" * 5000
    assert len(error_message(httpx.Response(422, json={"message": huge}))) == 500
    assert len(error_message(httpx.Response(500, text=huge))) == 500
    assert (
        error_message(httpx.Response(422, json=["not", "a", "dict"]))
        == '["not","a","dict"]'
    )


@pytest.mark.parametrize(
    ("error_type", "status"), [("FORBIDDEN", 403), ("NOT_FOUND", 502)]
)
def test_graphql_errors_in_a_200_body_raise(
    monkeypatch: pytest.MonkeyPatch, error_type: str, status: int
) -> None:
    async def fake_request(
        method: str, path: str, kind: str = "create", **kwargs: Any
    ) -> httpx.Response:
        return httpx.Response(
            200,
            json={"data": None, "errors": [{"type": error_type, "message": "nope"}]},
        )

    monkeypatch.setattr(github, "request", fake_request)
    with pytest.raises(HTTPException) as exc:
        asyncio.run(github.graphql("query { viewer { login } }", {}))
    assert (exc.value.status_code, exc.value.detail) == (status, "GitHub: nope")


def test_close_reopen_and_edit_pr_use_chosen_account(
    calls: list[dict[str, Any]],
) -> None:
    client = TestClient(app)
    assert (
        client.patch(
            "/api/repos/acme/app/pulls/7", json={"state": "closed"}
        ).status_code
        == 200
    )
    assert (calls[-1]["method"], calls[-1]["path"], calls[-1]["kind"]) == (
        "PATCH",
        "/repos/acme/app/pulls/7",
        "create",
    )
    assert calls[-1]["json"] == {"state": "closed"}
    body = {"state": "open", "title": "New title", "account": "merge"}
    assert client.patch("/api/repos/acme/app/pulls/7", json=body).status_code == 200
    assert calls[-1]["kind"] == "merge"
    assert calls[-1]["json"] == {"state": "open", "title": "New title"}
    assert client.patch("/api/repos/acme/app/pulls/7", json={}).status_code == 422


def test_comment_goes_to_the_pr_issue(calls: list[dict[str, Any]]) -> None:
    response = TestClient(app).post(
        "/api/repos/acme/app/pulls/7/comments", json={"body": "hi", "account": "merge"}
    )
    assert response.status_code == 201
    assert (calls[-1]["path"], calls[-1]["kind"], calls[-1]["json"]) == (
        "/repos/acme/app/issues/7/comments",
        "merge",
        {"body": "hi"},
    )


def test_request_changes_needs_a_comment_and_uses_merge_token(
    calls: list[dict[str, Any]],
) -> None:
    client = TestClient(app)
    assert (
        client.post(
            "/api/repos/acme/app/pulls/7/reviews", json={"event": "REQUEST_CHANGES"}
        ).status_code
        == 422
    )
    body = {"event": "REQUEST_CHANGES", "body": "Please fix"}
    assert (
        client.post("/api/repos/acme/app/pulls/7/reviews", json=body).status_code == 200
    )
    assert (calls[-1]["kind"], calls[-1]["json"]) == ("merge", body)


def test_reviewers_are_added_and_removed(calls: list[dict[str, Any]]) -> None:
    body = {"add": ["ann"], "remove": ["bob"]}
    assert (
        TestClient(app)
        .post("/api/repos/acme/app/pulls/7/requested-reviewers", json=body)
        .status_code
        == 200
    )
    assert [(c["method"], c["json"]) for c in calls] == [
        ("POST", {"reviewers": ["ann"]}),
        ("DELETE", {"reviewers": ["bob"]}),
    ]


def test_head_branch_delete_only_for_closed_pr_in_same_repo(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    pr: dict[str, Any] = {
        "state": "open",
        "head": {"ref": "feat/x", "sha": "abc", "repo": {"full_name": "acme/app"}},
    }
    deleted: list[str] = []

    async def fake_get_json(path: str, kind: str = "create", **params: Any) -> Any:
        return pr

    async def fake_request(
        method: str, path: str, kind: str = "create", **kwargs: Any
    ) -> httpx.Response:
        deleted.append(f"{method} {path}")
        return httpx.Response(204)

    monkeypatch.setattr(github, "get_json", fake_get_json)
    monkeypatch.setattr(github, "request", fake_request)
    client = TestClient(app)
    assert client.delete("/api/repos/acme/app/pulls/7/branch").status_code == 409
    pr["state"] = "closed"
    pr["head"]["repo"] = {"full_name": "someone/fork"}
    assert client.delete("/api/repos/acme/app/pulls/7/branch").status_code == 409
    pr["head"]["repo"] = {"full_name": "Acme/App"}
    assert (
        client.delete("/api/repos/acme/app/pulls/7/branch?account=merge").status_code
        == 204
    )
    assert deleted == ["DELETE /repos/acme/app/git/refs/heads/feat/x"]


def _fake_github(
    monkeypatch: pytest.MonkeyPatch, answers: dict[str, httpx.Response]
) -> list[dict[str, Any]]:
    """Answer GitHub calls by path; any other path is a 404."""
    recorded: list[dict[str, Any]] = []

    async def fake_request(
        method: str, path: str, kind: str = "create", **kwargs: Any
    ) -> httpx.Response:
        recorded.append({"method": method, "path": path, "kind": kind, **kwargs})
        response = answers.get(path)
        if response is None:
            raise HTTPException(404, "GitHub: Not Found")
        if response.status_code >= 400:
            raise HTTPException(response.status_code, f"GitHub: {response.text}")
        return response

    monkeypatch.setattr(github, "request", fake_request)
    return recorded


def test_clone_url_carries_the_chosen_token(
    env_file: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    env_file.write_text(
        f"GITHUB_TOKEN={CREATE_TOKEN}\nGITHUB_TOKEN_MERGE={MERGE_TOKEN}\n",
        encoding="utf-8",
    )
    repo = {"clone_url": "https://github.com/acme/app.git"}
    calls = _fake_github(
        monkeypatch, {"/repos/acme/app": httpx.Response(200, json=repo)}
    )
    client = TestClient(app)
    body = client.get("/api/repos/acme/app/clone-url").json()
    assert body == {
        "url": f"https://x-access-token:{CREATE_TOKEN}@github.com/acme/app.git"
    }
    body = client.get("/api/repos/acme/app/clone-url?kind=merge").json()
    assert (
        body["url"] == f"https://x-access-token:{MERGE_TOKEN}@github.com/acme/app.git"
    )
    assert calls[-1]["kind"] == "merge"


def test_contents_lists_folders_first_and_decodes_text_files(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    listing = [
        {"name": "b.txt", "path": "src/b.txt", "type": "file", "size": 3},
        {"name": "lib", "path": "src/lib", "type": "dir", "size": 0},
        {"name": "A.py", "path": "src/A.py", "type": "file", "size": 5},
    ]
    text = {
        "type": "file",
        "name": "a b.py",
        "path": "src/a b.py",
        "size": 6,
        "encoding": "base64",
        "content": base64.b64encode("héllo\n".encode()).decode(),
    }
    binary = {**text, "content": base64.b64encode(b"\x89PNG\0\0").decode()}
    calls = _fake_github(
        monkeypatch,
        {
            "/repos/o/r/contents/src": httpx.Response(200, json=listing),
            "/repos/o/r/contents/src/a%20b.py": httpx.Response(200, json=text),
            "/repos/o/r/contents/img.png": httpx.Response(200, json=binary),
        },
    )
    client = TestClient(app)
    body = client.get("/api/repos/o/r/contents?path=/src/&ref=dev").json()
    assert [e["name"] for e in body["entries"]] == ["lib", "A.py", "b.txt"]
    assert calls[-1]["params"] == {"ref": "dev"}
    body = client.get("/api/repos/o/r/contents?path=src/a b.py").json()
    assert (body["type"], body["content"], body["binary"]) == ("file", "héllo\n", False)
    body = client.get("/api/repos/o/r/contents?path=img.png").json()
    assert (body["content"], body["binary"]) == (None, True)


def test_missing_readme_and_empty_repo_are_not_errors(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _fake_github(
        monkeypatch,
        {
            "/repos/o/r/contents/": httpx.Response(
                404, text="This repository is empty."
            ),
            "/repos/o/r/commits": httpx.Response(409, text="Git Repository is empty."),
        },
    )
    client = TestClient(app)
    assert client.get("/api/repos/o/r/readme").json() is None
    assert client.get("/api/repos/o/r/latest-commit").json() is None
    assert client.get("/api/repos/o/r/contents").json()["entries"] == []
    assert client.get("/api/repos/o/r/contents?path=missing").status_code == 404


def test_branch_overview_reads_batches_and_flips_compare(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    names = [f"b{i}" for i in range(30)]
    queries: list[dict[str, Any]] = []

    async def fake_get_json(path: str, *args: Any, **params: Any) -> Any:
        return {"default_branch": "main"}

    async def fake_get_pages(path: str, **params: Any) -> list[Any]:
        return [{"name": n, "protected": n == "b1"} for n in names]

    async def fake_graphql(query: str, variables: dict[str, Any], *args: Any) -> Any:
        queries.append(variables)
        refs = {k: v for k, v in variables.items() if k[0] == "b" and k[1:].isdigit()}
        if variables["checks"]:
            raise HTTPException(403, "GitHub: Resource not accessible")
        return {
            "repository": {
                alias: {
                    "name": ref.removeprefix("refs/heads/"),
                    "target": {"oid": "abc", "committedDate": f"2026-01-{i + 1:02d}"},
                    "compare": {"aheadBy": 2, "behindBy": 5},
                    "associatedPullRequests": {"nodes": []},
                }
                for i, (alias, ref) in enumerate(refs.items())
            }
        }

    monkeypatch.setattr(github, "get_json", fake_get_json)
    monkeypatch.setattr(github, "get_pages", fake_get_pages)
    monkeypatch.setattr(github, "graphql", fake_graphql)
    body = TestClient(app).get("/api/repos/o/r/branch-overview").json()
    assert body["total_count"] == 30
    assert len(body["branches"]) == 30
    # 30 names in batches of 25: two batches with checks (refused), then two without.
    assert [len(q) - 4 for q in queries] == [25, 5, 25, 5]
    first = next(b for b in body["branches"] if b["name"] == "b1")
    # compare() runs with the default branch as head, so the counts swap.
    assert (first["ahead_by"], first["behind_by"], first["protected"]) == (5, 2, True)
    assert body["notes"]
    assert body["branches"][0]["updated_at"] >= body["branches"][-1]["updated_at"]


def test_delete_branch_returns_sha_and_refuses_default(
    env_file: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    env_file.write_text(f"GITHUB_TOKEN_MERGE={MERGE_TOKEN}\n", encoding="utf-8")
    calls = _fake_github(
        monkeypatch,
        {
            "/repos/o/r": httpx.Response(200, json={"default_branch": "main"}),
            "/repos/o/r/git/ref/heads/feature/x": httpx.Response(
                200, json={"object": {"sha": "deadbeef"}}
            ),
            "/repos/o/r/git/refs/heads/feature/x": httpx.Response(204),
        },
    )
    client = TestClient(app)
    response = client.delete("/api/repos/o/r/branches/feature/x?account=merge")
    assert response.json() == {"name": "feature/x", "sha": "deadbeef"}
    assert (calls[-1]["method"], calls[-1]["kind"]) == ("DELETE", "merge")
    assert client.delete("/api/repos/o/r/branches/main").status_code == 409


def test_create_branch_from_source_or_sha(monkeypatch: pytest.MonkeyPatch) -> None:
    calls = _fake_github(
        monkeypatch,
        {
            "/repos/o/r/commits/dev": httpx.Response(200, json={"sha": "cafe"}),
            "/repos/o/r/git/refs": httpx.Response(201, json={}),
        },
    )
    client = TestClient(app)
    response = client.post(
        "/api/repos/o/r/branches", json={"name": "new", "source": "dev"}
    )
    assert response.status_code == 201
    assert calls[-1]["json"] == {"ref": "refs/heads/new", "sha": "cafe"}
    client.post("/api/repos/o/r/branches", json={"name": "old", "sha": "beef"})
    assert calls[-1]["json"] == {"ref": "refs/heads/old", "sha": "beef"}
    assert len(calls) == 3


def test_requests_for_other_host_names_are_refused() -> None:
    client = TestClient(app)
    assert client.get("/api/health").status_code == 200
    rebound = client.get("/api/health", headers={"Host": "evil.example:8765"})
    assert rebound.status_code == 400


def test_clone_url_keeps_host_and_port_and_is_not_cached(
    env_file: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    env_file.write_text(f"GITHUB_TOKEN={CREATE_TOKEN}\n", encoding="utf-8")
    repo = {"clone_url": "https://[2001:db8::1]:8443/acme/app.git"}
    _fake_github(monkeypatch, {"/repos/acme/app": httpx.Response(200, json=repo)})
    response = TestClient(app).get("/api/repos/acme/app/clone-url")
    assert response.json()["url"] == (
        f"https://x-access-token:{CREATE_TOKEN}@[2001:db8::1]:8443/acme/app.git"
    )
    assert response.headers["cache-control"] == "no-store"


def _overview_fakes(
    monkeypatch: pytest.MonkeyPatch, checks_error: HTTPException
) -> list[dict[str, Any]]:
    queries: list[dict[str, Any]] = []

    async def fake_get_json(path: str, *args: Any, **params: Any) -> Any:
        return {"default_branch": "main"}

    async def fake_get_pages(path: str, **params: Any) -> list[Any]:
        return [{"name": "main"}]

    async def fake_graphql(query: str, variables: dict[str, Any], *args: Any) -> Any:
        queries.append(variables)
        if variables["checks"]:
            raise checks_error
        return {"repository": {"b0": {"name": "main", "target": {"oid": "a"}}}}

    monkeypatch.setattr(github, "get_json", fake_get_json)
    monkeypatch.setattr(github, "get_pages", fake_get_pages)
    monkeypatch.setattr(github, "graphql", fake_graphql)
    return queries


def test_permission_403_is_remembered_without_the_token(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(branches_route, "no_checks_cache", {})
    denied = HTTPException(
        403, "GitHub: Resource not accessible by personal access token"
    )
    queries = _overview_fakes(monkeypatch, denied)
    client = TestClient(app)
    client.get("/api/repos/Acme/App/branch-overview")
    client.get("/api/repos/acme/app/branch-overview")
    # First load: refused with checks, then read without. Second load skips the refused try.
    assert [q["checks"] for q in queries] == [True, False, False]
    for key in branches_route.no_checks_cache:
        assert CREATE_TOKEN not in key
        assert MERGE_TOKEN not in key


def test_rate_limit_403_is_raised_and_not_remembered(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(branches_route, "no_checks_cache", {})
    limited = HTTPException(403, "GitHub: API rate limit exceeded for user")
    _overview_fakes(monkeypatch, limited)
    response = TestClient(app).get("/api/repos/o/r/branch-overview")
    assert response.status_code == 403
    assert branches_route.no_checks_cache == {}


def test_blank_branch_names_are_rejected(calls: list[dict[str, Any]]) -> None:
    client = TestClient(app)
    assert (
        client.post("/api/repos/o/r/branches", json={"name": "   "}).status_code == 422
    )
    rename = client.post("/api/repos/o/r/branches/a/rename", json={"new_name": " "})
    assert rename.status_code == 422
    assert (
        client.put("/api/repos/o/r/default-branch", json={"branch": ""}).status_code
        == 422
    )
    assert calls == []


def test_rename_and_set_default_branch(monkeypatch: pytest.MonkeyPatch) -> None:
    calls = _fake_github(
        monkeypatch,
        {
            "/repos/o/r/branches/feature/x/rename": httpx.Response(
                201, json={"name": "feature/y", "commit": {"sha": "abc"}}
            ),
            "/repos/o/r": httpx.Response(200, json={"default_branch": "dev"}),
        },
    )
    client = TestClient(app)
    response = client.post(
        "/api/repos/o/r/branches/feature/x/rename",
        json={"new_name": "  feature/y ", "account": "merge"},
    )
    assert response.json() == {"name": "feature/y", "sha": "abc"}
    assert (calls[-1]["method"], calls[-1]["kind"]) == ("POST", "merge")
    assert calls[-1]["json"] == {"new_name": "feature/y"}
    response = client.put("/api/repos/o/r/default-branch", json={"branch": "dev"})
    assert response.json() == {"default_branch": "dev"}
    assert (calls[-1]["method"], calls[-1]["json"]) == (
        "PATCH",
        {"default_branch": "dev"},
    )


def test_repo_readme_and_latest_commit(monkeypatch: pytest.MonkeyPatch) -> None:
    repo = {
        "full_name": "o/r",
        "name": "r",
        "owner": {"login": "o"},
        "private": True,
        "default_branch": "main",
        "license": {"spdx_id": "MIT"},
        "clone_url": "https://github.com/o/r.git",
    }
    readme = {
        "name": "README.md",
        "path": "docs/README.md",
        "content": base64.b64encode(b"# Hi").decode(),
    }
    commit = {
        "sha": "abc",
        "html_url": "https://github.com/o/r/commit/abc",
        "author": None,
        "commit": {"message": "First line\n\nbody", "author": None},
    }
    # /languages is missing from the answers: the page still loads, without the bar.
    _fake_github(
        monkeypatch,
        {
            "/repos/o/r": httpx.Response(200, json=repo),
            "/repos/o/r/readme/docs": httpx.Response(200, json=readme),
            "/repos/o/r/commits": httpx.Response(200, json=[commit]),
        },
    )
    client = TestClient(app)
    body = client.get("/api/repos/o/r").json()
    assert (body["owner"], body["license"], body["languages"]) == ("o", "MIT", {})
    assert client.get("/api/repos/o/r/readme?path=docs").json()["content"] == "# Hi"
    body = client.get("/api/repos/o/r/latest-commit").json()
    assert (body["message"], body["author_name"]) == ("First line", "")


@pytest.mark.parametrize(
    "name",
    ["has space", "a..b", "-lead", "trail/", "x.lock", "a/.hidden", "a:b", "@", "a@{b"],
)
def test_names_git_refuses_are_rejected_locally(
    calls: list[dict[str, Any]], name: str
) -> None:
    client = TestClient(app)
    assert (
        client.post("/api/repos/o/r/branches", json={"name": name}).status_code == 422
    )
    rename = client.post("/api/repos/o/r/branches/a/rename", json={"new_name": name})
    assert rename.status_code == 422
    assert calls == []


def test_branch_needs_one_starting_point(calls: list[dict[str, Any]]) -> None:
    body = {"name": "new", "source": "dev", "sha": "abc"}
    response = TestClient(app).post("/api/repos/o/r/branches", json=body)
    assert response.status_code == 422
    assert "not both" in response.text
    assert calls == []


def test_readme_404_tells_missing_readme_from_bad_ref(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # The docs folder exists on the default branch but has no README; ref "gone" doesn't exist.
    _fake_github(
        monkeypatch,
        {"/repos/o/r/contents/docs": httpx.Response(200, json=[])},
    )
    client = TestClient(app)
    assert client.get("/api/repos/o/r/readme?path=docs").json() is None
    calls: list[dict[str, Any]] = []

    async def by_ref(method: str, path: str, kind: str = "create", **kw: Any) -> Any:
        calls.append(kw)
        raise HTTPException(404, "GitHub: No commit found for the ref gone")

    monkeypatch.setattr(github, "request", by_ref)
    assert client.get("/api/repos/o/r/readme?path=docs&ref=gone").status_code == 404


def test_checks_cache_expires_so_a_new_permission_shows_up(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(branches_route, "no_checks_cache", {})
    clock = [1000.0]
    monkeypatch.setattr(branches_route.time, "monotonic", lambda: clock[0])
    denied = HTTPException(403, "GitHub: Resource not accessible by integration")
    queries = _overview_fakes(monkeypatch, denied)
    client = TestClient(app)
    client.get("/api/repos/o/r/branch-overview")
    client.get("/api/repos/o/r/branch-overview")
    clock[0] += branches_route.NO_CHECKS_TTL_SECONDS + 1
    client.get("/api/repos/o/r/branch-overview")
    # Tried with checks, skipped while cached, tried again once the entry expired.
    assert [q["checks"] for q in queries] == [True, False, False, True, False]
