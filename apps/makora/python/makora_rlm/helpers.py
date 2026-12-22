"""The functions a cell calls into makora: Durable's coding tools, one model call, the conversation's context, its
subagents, the session quiz, memory, the todo list, handing a plan over for review, and showing the model an image."""

# `Agents.list` shadows the builtin inside its class body; postponed annotations keep `list[...]` meaning the builtin.
from __future__ import annotations

import asyncio
import base64
import io
import os
import sys
from typing import Any, Iterator, Literal, Protocol

from makora_rlm.protocol import HostMethod


class Host(Protocol):
    """Sends one `host_request` and returns the `host_reply` value; raises `HostError` for an error reply."""

    async def call(self, method: HostMethod, params: dict[str, Any]) -> Any: ...

    def call_sync(self, method: HostMethod, params: dict[str, Any]) -> Any: ...


class HostError(Exception):
    """A host request makora answered with an error, such as a failed tool call."""


class JobRunning(RuntimeError):
    """Raised when a `BashResult` whose command still runs is asked for its full output or exit code."""


class MessageWaiting(RuntimeError):
    """Raised when a message from the user ends a wait on the host (`bash()`, `job.result()`, `collect()`): end the
    cell to read it. What was waited on runs on and reports back as a message."""


class BashResult:
    """What `await bash(...)` returns: the combined output tail and the exit code.

    A command still running after `yield_after` seconds goes on as `.job`: then `.running` is True, printing the result
    shows the output so far with a note, `.output_so_far` holds it, and `.output` and `.exit_code` raise `JobRunning`.
    `await result.job.result()` waits for the command and gives its full `BashResult`."""

    def __init__(
        self,
        output: str,
        exit_code: int | None,
        truncated: bool = False,
        full_output_path: str | None = None,
        job: Job | None = None,
        waited: float | None = None,
    ):
        self.output_so_far = output
        self._exit_code = exit_code
        self.truncated = truncated
        self.full_output_path = full_output_path
        self.job = job
        self._waited = waited

    @property
    def running(self) -> bool:
        """Whether the command still runs, asked now; False for a command that had ended when `bash` returned."""
        return self.job is not None and self.job.running

    @property
    def output(self) -> str:
        if self.job is not None:
            raise JobRunning(self._still_running())
        return self.output_so_far

    @property
    def exit_code(self) -> int:
        if self.job is not None or self._exit_code is None:
            raise JobRunning(self._still_running())
        return self._exit_code

    def _still_running(self) -> str:
        job = self.job.id if self.job is not None else "a job"
        after = f" after {self._waited:g} s" if self._waited is not None else ""
        return (
            f"bash is still running as {job}{after}: `await <result>.job.result()` waits for it and gives its full "
            "BashResult; with no cell waiting, its result arrives as a <job_result> message when it ends"
        )

    def __str__(self) -> str:
        if self.job is not None:
            return f"{self.output_so_far.rstrip()}\n[{self._still_running()}]".lstrip("\n")
        if self._exit_code == 0:
            return self.output_so_far
        return f"{self.output_so_far.rstrip()}\n[exit code {self._exit_code}]"

    def __repr__(self) -> str:
        text = self.output_so_far
        preview = text if len(text) <= 200 else f"{text[:200]}..."
        if self.job is not None:
            return f"BashResult(running as {self.job.id}, output_so_far={preview!r})"
        return f"BashResult(exit_code={self._exit_code}, output={preview!r})"


class Job:
    """A `bash()` command still running in the background: `await job.result()`, `job.running`, `await job.cancel()`."""

    def __init__(self, host: Host, summary: dict[str, Any]):
        self._host = host
        self.id: str = summary["id"]
        self.command: str = summary["command"]
        self.status: str = summary["status"]

    @property
    def running(self) -> bool:
        """Whether the command still runs, asked now."""
        self.status = self._host.call_sync("job", {"action": "get", "id": self.id})["status"]
        return self.status == "running"

    async def result(self, wait: float | None = None) -> BashResult:
        """Wait for the command to end (at most `wait` seconds; TimeoutError past it) and return its `BashResult`.
        A message from the user ends the wait with `MessageWaiting`; the command runs on."""
        reply = await self._host.call("job", {"action": "wait", "id": self.id, "wait": wait})
        if reply["kind"] == "running":
            raise TimeoutError(f"job {self.id} is still running after {wait} s")
        return _job_reply(self._host, reply, None)

    async def cancel(self) -> dict[str, Any]:
        """Stop the command and its processes; returns the job's state."""
        summary = await self._host.call("job", {"action": "cancel", "id": self.id})
        self.status = summary["status"]
        return summary

    def __repr__(self) -> str:
        return f"Job(id={self.id!r}, command={self.command!r}, status={self.status!r})"


class Jobs:
    """`jobs` in a cell: the background jobs of this conversation."""

    def __init__(self, host: Host):
        self._host = host

    async def list(self) -> list[dict[str, Any]]:
        """This conversation's background jobs, oldest first: id, command, status and exitCode once done."""
        return await self._host.call("job", {"action": "list"})


def _job_reply(host: Host, reply: dict[str, Any], waited: float | None) -> BashResult:
    if reply["kind"] == "running":
        so_far = reply.get("output", {})
        return BashResult(
            so_far.get("output", ""),
            None,
            bool(so_far.get("truncated", False)),
            None,
            Job(host, reply["job"]),
            waited,
        )
    result = reply["result"]
    return BashResult(
        result.get("output", ""),
        int(result.get("exitCode", 0)),
        bool(result.get("truncated", False)),
        result.get("fullOutputPath"),
    )


class Context:
    """`ctx` in a cell: the conversation the cell runs in."""

    def __init__(self, host: Host):
        self._host = host

    def input(self) -> str:
        """The latest user message's text."""
        return self._host.call_sync("ctx", {"what": "input"})

    async def transcript(self, limit: int = 20) -> list[dict[str, Any]]:
        """The newest `limit` transcript entries, oldest first, as dicts."""
        return await self._host.call("ctx", {"what": "transcript", "limit": limit})

    def __repr__(self) -> str:
        return "<makora ctx: ctx.input(), await ctx.transcript(limit=20)>"


class Agents:
    """`agents` in a cell: this conversation's subagents."""

    def __init__(self, host: Host):
        self._host = host

    async def list(self) -> list[dict[str, Any]]:
        """Every child of this conversation, as records."""
        return await _agents(self._host, "list", {})

    async def get(self, name: str) -> dict[str, Any]:
        """The child `name`'s record: mode, worktree, budget, state and result."""
        return await _agents(self._host, "get", {"name": name})

    async def recent(self, name: str, limit: int = 6) -> list[dict[str, Any]]:
        """The newest `limit` messages of the child `name`'s transcript, oldest first, each cut to 800 characters."""
        return await _agents(self._host, "recent", {"name": name, "limit": limit})

    def __repr__(self) -> str:
        return "<makora agents: await agents.list(), agents.get(name), agents.recent(name, limit=6)>"


class Quiz:
    """`quiz` in a cell: hands a session-quiz question bank to makora."""

    def __init__(self, host: Host):
        self._host = host

    async def publish(self, bank: dict[str, Any]) -> dict[str, Any]:
        """Check `bank` against the git range it names, render the quiz page into makora's home and open it in the
        browser; returns `{path, range, commits, opened}`. Raises `HostError` listing every problem with the bank."""
        return await self._host.call("quiz", {"bank": bank})

    def __repr__(self) -> str:
        return "<makora quiz: await quiz.publish(bank)>"


class Memory:
    """`memory` in a cell: what earlier sessions of this project concluded, from makora's memory, and saving a claim."""

    def __init__(self, host: Host):
        self._host = host

    async def search(self, query: str, limit: int = 8, episodes: bool = False) -> dict[str, Any]:
        """Claims (and with `episodes=True` raw turns) matching `query` by words and meaning, best first:
        `{hits: [...], note?}`. A claim hit has `id`, `subject`, `type`, `status` and `statement`."""
        return await self._host.call("memory", {"action": "search", "query": query, "limit": limit, "episodes": episodes})

    async def get(self, id: int) -> dict[str, Any]:
        """One claim: its statement, every earlier version, the quotes it rests on, and its disputes."""
        return await self._host.call("memory", {"action": "get", "id": id})

    async def save(
        self,
        statement: str,
        kind: Literal["fact", "decision", "preference"] = "fact",
        subject: str | None = None,
        scope: Literal["project", "global"] = "project",
        quote: str | None = None,
        files: list[str] | None = None,
        said_by_user: bool = False,
        user_asked: bool = False,
    ) -> dict[str, Any]:
        """Save one claim: a preference the user stated, a decision with its reason, or a non-obvious fact you verified;
        never file contents or progress. `quote` is exact text from this conversation backing it, `files` the
        repository-relative paths it is about. `said_by_user` when the user stated it, `user_asked` when the user asked
        to remember it (the claim is then confirmed; otherwise proposed). Returns `{id, status, subject, evidence}`, with
        `evidence` "found", "missing" (the quote is not in the conversation) or "none"."""
        return await self._host.call(
            "memory",
            _defined(
                {
                    "action": "save",
                    "statement": statement,
                    "kind": kind,
                    "subject": subject,
                    "scope": scope,
                    "quote": quote,
                    "files": files,
                    "said_by_user": said_by_user,
                    "user_asked": user_asked,
                }
            ),
        )

    def __repr__(self) -> str:
        return (
            "<makora memory: await memory.search(query, limit=8, episodes=False), memory.get(id), "
            "memory.save(statement, kind, subject, scope, quote, files, said_by_user, user_asked)>"
        )


class _AwaitableList(list[dict[str, Any]]):
    """`todos.list()`'s items: a list the cell may also `await`, like the other todos helpers."""

    def __await__(self) -> Iterator[Any]:
        yield from ()
        return self


class Todos:
    """`todos` in a cell: this conversation's todo list. Each item says what to do and what shows it is done
    (`done_when`); it is done only with evidence, and at most one item is being worked on."""

    def __init__(self, host: Host):
        self._host = host

    async def intent(self, text: str) -> list[dict[str, Any]]:
        """Set what the work is for: the title shown above the list, and never empty."""
        return await self._host.call("todos", {"action": "intent", "text": text})

    async def set(self, items: list[dict[str, str]]) -> list[dict[str, Any]]:
        """Replace the list with `items`, each `{"text": ..., "done_when": ...}`; ids `t1`, `t2`, ... in order."""
        return await self._host.call("todos", {"action": "set", "items": items})

    async def add(self, text: str, done_when: str) -> list[dict[str, Any]]:
        """Add one item at the end; `done_when` says what shows it is done."""
        return await self._host.call("todos", {"action": "add", "text": text, "done_when": done_when})

    async def start(self, id: str, by: str | None = None) -> list[dict[str, Any]]:
        """Mark item `id` as the one being worked on; the item worked on before goes back to open. `by` names the
        subagent working on it (default: this conversation's own model)."""
        params: dict[str, Any] = {"action": "start", "id": id}
        if by is not None:
            params["by"] = by
        return await self._host.call("todos", params)

    async def done(self, id: str, evidence: str) -> list[dict[str, Any]]:
        """Mark item `id` done, with `evidence` that its `done_when` holds: a test name, a command and its result."""
        return await self._host.call("todos", {"action": "done", "id": id, "evidence": evidence})

    async def block(self, id: str, reason: str) -> list[dict[str, Any]]:
        """Mark item `id` blocked, with the reason it cannot go on."""
        return await self._host.call("todos", {"action": "block", "id": id, "reason": reason})

    def list(self) -> list[dict[str, Any]]:
        """The items, oldest first: `id`, `text`, `doneWhen` and `status` (`{"kind": "open" | "doing" | "done" |
        "blocked", ...}`). Synchronous; `await todos.list()` is accepted too."""
        return _AwaitableList(self._host.call_sync("todos", {"action": "list"}))

    def __repr__(self) -> str:
        return (
            "<makora todos: todos.intent(text), await todos.set([{text, done_when}, ...]), todos.add(text, done_when), "
            "todos.start(id, by=None), todos.done(id, evidence), todos.block(id, reason), todos.list()>"
        )


async def _agents(host: Host, action: str, args: dict[str, Any]) -> Any:
    return await host.call("agents", {"action": action, "args": _defined(args)})


def _defined(value: Any) -> Any:
    """`value` without the `None` entries of its dicts, at any depth: an omitted argument takes its default."""
    if isinstance(value, dict):
        return {key: _defined(item) for key, item in value.items() if item is not None}
    return value


# The most `show()` sends to makora, which then shrinks the image to the model's limits; as pi caps clipboard reads.
MAX_SHOW_BYTES = 50 * 1024 * 1024

# Modes a PNG can hold; other PIL images are converted to RGBA first.
PNG_MODES = ("1", "L", "LA", "P", "RGB", "RGBA", "I;16")


def _image_data(image: Any) -> str:
    """The base64 of what `show()` was given: a path, bytes, the dict `await read(path)` returns for an image, or a PIL
    image (looked up only once the cell imported PIL)."""
    if isinstance(image, dict) and image.get("type") == "image" and isinstance(image.get("data"), str):
        return image["data"]
    pil = sys.modules.get("PIL.Image")
    if isinstance(image, (str, os.PathLike)):
        with open(image, "rb") as file:
            data = file.read(MAX_SHOW_BYTES + 1)
    elif isinstance(image, (bytes, bytearray, memoryview)):
        data = bytes(image)
    elif pil is not None and isinstance(image, pil.Image):
        buffer = io.BytesIO()
        (image if image.mode in PNG_MODES else image.convert("RGBA")).save(buffer, format="PNG")
        data = buffer.getvalue()
    else:
        raise TypeError(
            f"show() takes a path, bytes, an image from `await read(path)`, or a PIL image, not {type(image).__name__}"
        )
    if len(data) > MAX_SHOW_BYTES:
        raise ValueError(f"show() takes images up to {MAX_SHOW_BYTES // (1024 * 1024)} MB")
    return base64.b64encode(data).decode("ascii")


def build(host: Host) -> dict[str, Any]:
    """The helpers injected into a kernel's namespace, by name."""

    async def tool(name: str, args: dict[str, Any]) -> Any:
        return await host.call("tool", {"name": name, "args": {k: v for k, v in args.items() if v is not None}})

    async def read(path: str, offset: int | None = None, limit: int | None = None) -> str:
        """Read a file through Durable's `read` tool: all of it, or with `offset` (first line, 1-based) or `limit`
        (line count) one page, which Durable may cut at its line and byte limits."""
        return await tool("read", {"path": path, "offset": offset, "limit": limit})

    async def write(path: str, content: str) -> str:
        """Write a file through Durable's `write` tool."""
        return await tool("write", {"path": path, "content": content})

    async def edit(path: str, edits: list[dict[str, str]] | str, new: str | None = None) -> str:
        """Edit a file: `edit(path, [{"oldText": ..., "newText": ...}])`, or `edit(path, old, new)`."""
        if isinstance(edits, str):
            if new is None:
                raise TypeError("edit(path, old, new) needs the new text")
            edits = [{"oldText": edits, "newText": new}]
        return await tool("edit", {"path": path, "edits": edits})

    async def bash(command: str, timeout: float | None = None, yield_after: float | None = 30) -> BashResult:
        """Run a shell command; `timeout` in seconds stops it. One still running after `yield_after` seconds (None: wait
        for it) goes on in the background: its `BashResult` has `.job`, its `.output` and `.exit_code` raise
        `JobRunning`, and a `<job_result>` message comes when it ends unless a cell is awaiting `.job.result()` then. A
        message from the user ends the wait with `MessageWaiting`, and the command goes on in the background."""
        params = {"action": "start", "command": command, "timeout": timeout, "yield_after": yield_after}
        return _job_reply(host, await host.call("job", params), yield_after)

    async def llm(prompt: str, schema: Any = None, model: str | None = None, timeout: float = 300) -> Any:
        """One model call; with a JSON Schema (or a pydantic model class) returns the checked JSON value, else text."""
        if schema is not None and hasattr(schema, "model_json_schema"):
            schema = schema.model_json_schema()
        params: dict[str, Any] = {"prompt": prompt}
        if schema is not None:
            params["schema"] = schema
        if model is not None:
            params["model"] = model
        result = await asyncio.wait_for(host.call("llm", params), timeout)
        return result["json"] if schema is not None else result["text"]

    async def spawn(
        name: str,
        task: str,
        mode: str = "write",
        ref: str | None = None,
        base: str | None = None,
        model: str | None = None,
        budget: dict[str, Any] | None = None,
        checks: list[dict[str, Any]] | None = None,
        retry: int = 0,
        todos: list[dict[str, str]] | None = None,
    ) -> dict[str, Any]:
        """Start a subagent in its own worktree and REPL and return its record at once; an existing name returns that
        child. `mode="review"` checks out `ref` detached; `mode="write"` works on a new branch from `base`. `budget`
        takes `usd` and `minutes`. `checks` (at most 16) are run by the host in the child's worktree when it ends:
        `{"run": cmd, "expect": {"exit": 0} | {"stdout_contains": s} | "fail", "timeout_s": 120}`,
        `{"changed_files_within": [globs]}`, `{"no_new_dependencies": True}`, `{"files_exist": [paths]}`. `retry` (0 to 3)
        runs the child again with the failures when its checks fail, before it reports back. `todos`
        (`[{"text", "done_when"}, ...]`) seeds the child's todo list; its record and result carry `todos`, the items
        done of all and a line per item not done."""
        args = {
            "name": name,
            "task": task,
            "mode": mode,
            "ref": ref,
            "base": base,
            "model": model,
            "budget": budget,
            "checks": checks,
            "retry": retry,
            "todos": todos,
        }
        return await _agents(host, "spawn", args)

    async def collect(names: list[str] | str, timeout: float | None = None) -> dict[str, dict[str, Any]]:
        """Wait inside the cell until every named child finished (or `timeout` seconds passed); their records by name.
        A message from the user ends the wait with `MessageWaiting`; the children run on."""
        return await _agents(host, "collect", {"names": [names] if isinstance(names, str) else names, "timeout": timeout})

    async def send(to: str, message: str) -> Any:
        """Message a child, a sibling, `"parent"`, or `"all"` of them; a receipt, or one per member for `"all"`."""
        return await _agents(host, "send", {"to": to, "message": message})

    async def merge(name: str) -> dict[str, Any]:
        """Merge a finished write child's branch into this conversation's tree: `{merged, commit}`, or `{conflicts}`
        with the tree left clean."""
        return await _agents(host, "merge", {"name": name})

    async def stop(name: str) -> dict[str, Any]:
        """Stop the child's work; it keeps its transcript and worktree until removed."""
        return await _agents(host, "stop", {"name": name})

    async def remove(name: str) -> dict[str, Any]:
        """Stop the child and its children, and delete their worktrees (an unmerged write branch is kept)."""
        return await _agents(host, "remove", {"name": name})

    async def finish(
        status: str,
        summary: str,
        evidence: list[Any] | None = None,
        changed_files: list[str] | None = None,
    ) -> dict[str, Any]:
        """Subagents only: state how your work ended before your final answer. `status` is "passed", "failed" or
        "partial"; `evidence` items are strings, `{"ref": "path:line", "quote": "text"}` or `{"command": ..., "result":
        ...}` ("passed" needs at least one); `changed_files` lists the files you changed. Your parent's host checks it
        against your branch. Calling it again replaces the verdict."""
        args = {"status": status, "summary": summary, "evidence": evidence, "changed_files": changed_files}
        return await _agents(host, "finish", args)

    async def plan_ready(path: str) -> str:
        """Hand the finished plan at `path`, under the session's plans folder, to the user for review, then end your
        turn: the user approves it or asks for changes in a review screen, and the answer arrives as your next
        message."""
        return await host.call("planReady", {"path": os.path.abspath(path)})

    def show(image: Any) -> None:
        """Show the model `image` with this cell's result, so it sees the image next turn: a path, bytes, the value
        `await read(path)` returns for an image, or a PIL image. Makora shrinks it to the model's limits, keeps at most
        4 per cell, and writes a line to the cell's output saying what was sent, or why not."""
        host.call_sync("show", {"data": _image_data(image)})

    return {
        "show": show,
        "spawn": spawn,
        "collect": collect,
        "send": send,
        "merge": merge,
        "stop": stop,
        "remove": remove,
        "finish": finish,
        "agents": Agents(host),
        "read": read,
        "write": write,
        "edit": edit,
        "bash": bash,
        "llm": llm,
        "ctx": Context(host),
        "quiz": Quiz(host),
        "memory": Memory(host),
        "todos": Todos(host),
        "plan_ready": plan_ready,
        "HostError": HostError,
        "JobRunning": JobRunning,
        "MessageWaiting": MessageWaiting,
        "jobs": Jobs(host),
    }
