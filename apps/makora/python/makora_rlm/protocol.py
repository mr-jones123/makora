"""The wire protocol between makora and a kernel; mirrors apps/makora/src/kernel/protocol.ts, change both together."""

from typing import Any, Literal, NotRequired, TypedDict

PROTOCOL_VERSION = 2


class SnapshotVar(TypedDict):
    blob: str
    bytes: int
    type: str
    group: NotRequired[list[str]]


class DroppedVar(TypedDict):
    name: str
    type: str
    reason: Literal["unpicklable", "over_cap"]
    bytes: NotRequired[int]


class SnapshotManifest(TypedDict):
    python: str
    dill: str
    imports: list[str]
    vars: dict[str, SnapshotVar]
    dropped: list[DroppedVar]


class ExecuteRequest(TypedDict):
    type: Literal["execute"]
    id: str
    code: str
    timeoutMs: int


class SnapshotRequest(TypedDict):
    type: Literal["snapshot"]
    id: str
    blobDir: str
    previous: NotRequired[SnapshotManifest | None]
    maxVariableBytes: int


class RestoreRequest(TypedDict):
    type: Literal["restore"]
    id: str
    blobDir: str
    manifest: SnapshotManifest


class MergeLoad(TypedDict):
    blob: str
    names: list[str]
    into: Literal["namespace", "conflicts"]


class MergePlan(TypedDict):
    imports: list[str]
    loads: list[MergeLoad]
    remove: list[str]


class MergeRequest(TypedDict):
    type: Literal["merge"]
    id: str
    blobDir: str
    plan: MergePlan


class CellError(TypedDict):
    name: str
    message: str
    traceback: str


class ExecuteResult(TypedDict):
    type: Literal["result"]
    id: str
    status: Literal["ok", "error", "interrupted"]
    value: NotRequired[str]
    error: NotRequired[CellError]
    durationMs: int
    maxRssBytes: int


class RestoreFailure(TypedDict):
    name: str
    reason: str


AgentAction = Literal["spawn", "collect", "send", "merge", "stop", "remove", "finish", "list", "get", "recent"]

HostMethod = Literal["tool", "llm", "ctx", "agents", "quiz", "memory", "todos", "planReady", "show", "job"]


class HostReplyOk(TypedDict):
    type: Literal["host_reply"]
    requestId: str
    ok: Literal[True]
    value: Any


class HostReplyError(TypedDict):
    """An error reply: `reason` "failed" raises `HostError` in the cell, "steered" raises `MessageWaiting`."""

    type: Literal["host_reply"]
    requestId: str
    ok: Literal[False]
    reason: Literal["failed", "steered"]
    error: str


HostReply = HostReplyOk | HostReplyError


class HostRequest(TypedDict):
    """A helper's call into makora: `tool`, `llm`, `ctx`, `agents` with `{"action": AgentAction, "args": ...}`, `quiz`
    with `{"bank": ...}`, `memory` with `{"action": "search" | "get" | "save", ...}`, `todos` with `{"action": "list" |
    "set" | "add" | "start" | "done" | "block", ...}`, `planReady` with `{"path": <absolute path>}`, `show` with
    `{"data": <base64 of an image>}`, or `job` with `{"action": "start" | "wait" | "get" | "cancel" | "list", ...}` for
    `bash()` and its jobs."""

    type: Literal["host_request"]
    requestId: str
    cellId: str
    method: HostMethod
    params: dict[str, Any]
