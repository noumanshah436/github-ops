from typing import Any, Literal

from pydantic import BaseModel, Field


class RepoOut(BaseModel):
    full_name: str
    name: str = ""
    owner: str = ""
    private: bool
    default_branch: str
    pushed_at: str | None = None
    updated_at: str | None = None
    description: str | None = None
    language: str | None = None
    stargazers_count: int = 0
    forks_count: int = 0
    open_issues_count: int = 0
    fork: bool = False
    archived: bool = False
    is_template: bool = False
    topics: list[str] = Field(default_factory=list)
    html_url: str = ""


class RepoDetailOut(RepoOut):
    homepage: str | None = None
    watchers_count: int = 0
    size: int = 0
    license: str | None = None
    clone_url: str = ""
    ssh_url: str = ""
    parent: str | None = None
    languages: dict[str, int] = Field(default_factory=dict)


class ContentEntry(BaseModel):
    name: str
    path: str
    type: str
    size: int = 0


class ContentsOut(BaseModel):
    """A directory listing, or one file. `content` is set only for a text file under 1 MB."""

    type: Literal["dir", "file"]
    path: str
    entries: list[ContentEntry] = Field(default_factory=list)
    name: str = ""
    size: int = 0
    content: str | None = None
    binary: bool = False
    too_large: bool = False
    html_url: str | None = None


class ReadmeOut(BaseModel):
    name: str
    path: str
    content: str


class LatestCommitOut(BaseModel):
    sha: str
    message: str
    author_name: str
    author_login: str | None = None
    author_avatar: str | None = None
    date: str
    html_url: str


class CloneUrlOut(BaseModel):
    """HTTPS clone URL with a token in it. Secret: shown to the user on request only."""

    url: str


class CompareOut(BaseModel):
    status: str
    ahead_by: int
    behind_by: int
    commits: list[dict[str, Any]]
    files: list[dict[str, Any]]
