import re
from typing import Annotated, Literal, Self

from pydantic import (
    AfterValidator,
    BaseModel,
    Field,
    StringConstraints,
    model_validator,
)

from src.schemas.pulls import AccountIn

# Surrounding whitespace is removed before the length check, so "   " is rejected (HTTP 422).
Name = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1)]

# Characters git never allows in a ref name (git check-ref-format), plus control characters.
_BAD_REF_CHARS = re.compile(r"[\x00-\x20\x7f~^:?*\[\\]")


def _git_branch_name(name: str) -> str:
    """Apply git's ref-name rules, so a bad name gets a clear HTTP 422 instead of GitHub's."""
    problem = None
    if _BAD_REF_CHARS.search(name):
        problem = "spaces or any of ~ ^ : ? * [ \\"
    elif ".." in name or "@{" in name or "//" in name:
        problem = '"..", "@{" or "//"'
    elif name == "@" or name.startswith(("-", "/")) or name.endswith(("/", ".")):
        problem = 'a leading "-" or "/", a trailing "/" or ".", or the name "@"'
    elif any(
        part.startswith(".") or part.endswith(".lock") for part in name.split("/")
    ):
        problem = 'a part that starts with "." or ends with ".lock"'
    if problem:
        raise ValueError(f"A branch name can't contain {problem}.")
    return name


# A name for a new or renamed branch: trimmed, non-empty and valid for git.
BranchName = Annotated[Name, AfterValidator(_git_branch_name)]


class BranchPull(BaseModel):
    number: int
    title: str
    state: Literal["OPEN", "CLOSED", "MERGED"]
    draft: bool = False
    url: str


class BranchInfo(BaseModel):
    """One row of GitHub's Branches page."""

    name: str
    sha: str
    protected: bool = False
    updated_at: str | None = None
    message: str | None = None
    author_name: str | None = None
    author_login: str | None = None
    author_avatar: str | None = None
    # State of the commit's checks: SUCCESS, FAILURE, ERROR, PENDING, EXPECTED, or null.
    checks: str | None = None
    # Commits this branch has that the default branch doesn't, and the other way round.
    ahead_by: int | None = None
    behind_by: int | None = None
    pull: BranchPull | None = None


class BranchesOut(BaseModel):
    default_branch: str
    # Branches returned. GitHub is read up to MAX_BRANCHES; `truncated` says there are more.
    total_count: int
    truncated: bool = False
    branches: list[BranchInfo]
    # Set when some columns couldn't be read (e.g. a token without Checks permission).
    notes: list[str] = Field(default_factory=list)


class BranchCreateIn(AccountIn):
    name: BranchName
    # Start the branch from this branch (or tag/commit) ...
    source: Name | None = None
    # ... or from this exact commit, e.g. to restore a branch that was just deleted.
    sha: Name | None = None

    @model_validator(mode="after")
    def _one_starting_point(self) -> Self:
        if self.source and self.sha:
            raise ValueError("Give either source or sha, not both.")
        return self


class BranchRenameIn(AccountIn):
    new_name: BranchName


class DefaultBranchIn(AccountIn):
    branch: Name


class BranchRefOut(BaseModel):
    name: str
    sha: str
