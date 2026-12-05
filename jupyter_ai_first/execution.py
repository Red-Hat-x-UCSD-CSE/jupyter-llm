"""Explicit notebook-kernel execution adapters.

The AI-first interaction keeps proposal, approval, selection, and execution as
separate transitions.  This module is the execution boundary: the default
adapter only records a trace, while ``IPythonKernelExecutor`` is an explicit
opt-in for a real notebook kernel.
"""

from __future__ import annotations

import base64
import pickle
from dataclasses import dataclass
from typing import Any, Mapping, Protocol, Sequence

from .branches import GeneratedCell


@dataclass
class ExecutionResult:
    """The inspectable result of one generated cell."""

    executed: bool
    summary: str
    value: Any = None


@dataclass(frozen=True)
class KernelContext:
    """A deliberately selected, serialized context for a branch kernel."""

    names: tuple[str, ...]
    bootstrap_code: str
    descriptions: tuple[str, ...] = ()

    @classmethod
    def from_values(cls, values: Mapping[str, Any]) -> "KernelContext":
        names = tuple(values)
        invalid = [name for name in names if not name.isidentifier()]
        if invalid:
            raise ValueError(f"Context names must be Python identifiers: {invalid}")
        encoded = base64.b64encode(
            pickle.dumps(dict(values), protocol=pickle.HIGHEST_PROTOCOL)
        ).decode("ascii")
        assignments = "\n".join(
            f"{name} = __ai_first_context[{name!r}]" for name in names
        )
        code = (
            "import base64 as __ai_first_base64\n"
            "import pickle as __ai_first_pickle\n"
            f"__ai_first_context = __ai_first_pickle.loads(__ai_first_base64.b64decode({encoded!r}))\n"
            f"{assignments}\n"
            "del __ai_first_context, __ai_first_base64, __ai_first_pickle"
        )
        descriptions = tuple(
            f"{name}: {_describe_value(value)}" for name, value in values.items()
        )
        return cls(names=names, bootstrap_code=code, descriptions=descriptions)


class KernelExecutor(Protocol):
    """Adapter contract used by the notebook Model."""

    def execute(self, code: str) -> ExecutionResult:
        ...


class BranchExecutor(Protocol):
    """Execute one branch in an isolated kernel/session."""

    def execute_branch(self, cells: Sequence[GeneratedCell]) -> list[ExecutionResult]:
        ...


class RecordingExecutor:
    """Safe default that records intent without evaluating generated code."""

    def execute(self, code: str) -> ExecutionResult:
        del code
        return ExecutionResult(
            executed=False,
            summary="Execution recorded; no generated code was run.",
        )


class IPythonKernelExecutor:
    """Run approved code in the current IPython/Jupyter kernel.

    This is a notebook-native adapter, not a security sandbox.  It should only
    be used after a human has inspected and approved the generated cells.
    """

    def execute(self, code: str) -> ExecutionResult:
        try:
            from IPython import get_ipython
        except ImportError as error:  # pragma: no cover - depends on runtime
            raise RuntimeError("IPython is required for notebook execution") from error

        shell = get_ipython()
        if shell is None:
            raise RuntimeError("No active IPython kernel is available")

        result = shell.run_cell(code, store_history=False, silent=False)
        error = result.error_before_exec or result.error_in_exec
        if error is not None:
            raise RuntimeError(f"Kernel execution failed: {error}") from error

        if result.result is not None:
            return ExecutionResult(
                executed=True,
                summary=f"Kernel returned: {_summarize(result.result)}",
                value=result.result,
            )
        return ExecutionResult(executed=True, summary="Kernel execution completed.")


class JupyterBranchExecutor:
    """Execute one branch in a fresh Jupyter kernel.

    The Model can run multiple instances of this adapter concurrently. Each
    branch therefore gets isolated variables and a separate execution history;
    cells inside a branch still execute in order.
    """

    def __init__(
        self,
        *,
        kernel_name: str = "python3",
        startup_timeout: int = 60,
        bootstrap_code: str | None = None,
    ) -> None:
        self.kernel_name = kernel_name
        self.startup_timeout = startup_timeout
        self.bootstrap_code = bootstrap_code

    def execute_branch(self, cells: Sequence[GeneratedCell]) -> list[ExecutionResult]:
        try:
            from jupyter_client import KernelManager
        except ImportError as error:  # pragma: no cover - depends on runtime
            raise RuntimeError(
                "jupyter-client is required for parallel branch execution"
            ) from error

        # OpenShift's restricted container policy rejects ipykernel IPC socket
        # creation. The client and child kernel stay on the pod-local loopback
        # transport instead; no service or route exposes these ports.
        manager = KernelManager(kernel_name=self.kernel_name, transport="tcp")
        client = None
        try:
            manager.start_kernel()
            client = manager.client()
            client.start_channels()
            client.wait_for_ready(timeout=self.startup_timeout)
            results: list[ExecutionResult] = []
            if self.bootstrap_code:
                self._execute_cell(client, self.bootstrap_code)
            for cell in cells:
                results.append(self._execute_cell(client, cell.code))
            return results
        finally:
            if client is not None:
                client.stop_channels()
            if manager.is_alive():
                manager.shutdown_kernel(now=True)

    @staticmethod
    def _execute_cell(client: Any, code: str) -> ExecutionResult:
        message_id = client.execute(code, store_history=False, allow_stdin=False)
        output: list[str] = []
        while True:
            message = client.get_iopub_msg(timeout=120)
            if message.get("parent_header", {}).get("msg_id") != message_id:
                continue
            message_type = message.get("msg_type")
            content = message.get("content", {})
            if message_type == "status" and content.get("execution_state") == "idle":
                break
            if message_type == "stream":
                output.append(str(content.get("text", "")).strip())
            elif message_type in {"execute_result", "display_data"}:
                text = content.get("data", {}).get("text/plain")
                if text:
                    output.append(str(text).strip())
            elif message_type == "error":
                error = f"{content.get('ename', 'Error')}: {content.get('evalue', '')}"
                raise RuntimeError(f"Kernel execution failed: {error}")

        summary = "Kernel execution completed."
        if output:
            summary = f"Kernel output: {_summarize(' '.join(output))}"
        # ``summary`` is clipped for display; ``value`` keeps the full text.
        return ExecutionResult(executed=True, summary=summary, value=" ".join(output) or None)


def _summarize(value: Any, limit: int = 240) -> str:
    text = repr(value)
    return text if len(text) <= limit else f"{text[:limit - 1]}…"


def capture_ipython_context(names: Sequence[str]) -> KernelContext:
    """Capture selected variables from the current notebook kernel."""

    try:
        from IPython import get_ipython
    except ImportError as error:  # pragma: no cover - depends on runtime
        raise RuntimeError("IPython is required to capture notebook context") from error

    shell = get_ipython()
    if shell is None:
        raise RuntimeError("No active IPython kernel is available")
    missing = [name for name in names if name not in shell.user_ns]
    if missing:
        raise KeyError(f"Notebook context variables not found: {missing}")
    return KernelContext.from_values({name: shell.user_ns[name] for name in names})


def _describe_value(value: Any) -> str:
    """Describe shape without copying notebook values into the prompt."""

    value_type = type(value).__name__
    columns = getattr(value, "columns", None)
    if columns is not None:
        return f"{value_type} with columns {list(columns)[:40]!r}"
    if isinstance(value, list) and value and all(isinstance(item, dict) for item in value[:10]):
        keys = sorted({key for item in value[:10] for key in item})
        return f"list of records with keys {keys[:40]!r}"
    return value_type
