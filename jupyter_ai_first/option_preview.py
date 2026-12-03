"""Preview each clarifying option's result before the user chooses.

When the cell agent asks a clarifying question, each option can carry the code
it would put in the cell. ``preview_options`` runs every option in its own
short-lived kernel, seeded with pickled copies of the notebook variables that
code reads, and reports a small summary of the resulting DataFrame.

The notebook's own namespace is only read, never written: copies travel to the
preview kernels by pickle, so ``inplace=True``, reassignment, or global state
changes (random seeds, imports, module attributes) stay in the preview kernel,
which is shut down afterwards. A separate process also lets a slow option be
stopped by killing its kernel, which a thread in the notebook kernel cannot do.

This is isolation for comparison, not a security sandbox: option code can still
touch files or the network, exactly as it could after the user applies it.
"""

from __future__ import annotations

import ast
import base64
import json
import pickle
import time
import types
from concurrent.futures import ThreadPoolExecutor, as_completed
from dataclasses import dataclass, field
from typing import Any, Callable, Mapping, Sequence

PREVIEW_SAMPLE_ROWS = 1000
PREVIEW_RUN_TIMEOUT_S = 20.0
PREVIEW_STARTUP_TIMEOUT_S = 30.0
PREVIEW_HEAD_ROWS = 5
PREVIEW_MAX_COLUMNS = 12
PREVIEW_MAX_INPUT_BYTES = 64 * 1024 * 1024
PREVIEW_SEED = 0

# IPython puts these in the user namespace; they are not notebook data.
_IGNORED_NAMES = frozenset({"In", "Out", "get_ipython", "exit", "quit", "display"})


def is_dataframe(value: Any) -> bool:
    """Recognize a pandas DataFrame without importing pandas."""

    kind = type(value)
    return kind.__name__ == "DataFrame" and kind.__module__.startswith("pandas")


def loaded_names(code: str) -> list[str]:
    """Names the code reads, in first-use order. Raises SyntaxError."""

    tree = ast.parse(code or "", mode="exec")
    nodes = [node for node in ast.walk(tree) if isinstance(node, ast.Name) and isinstance(node.ctx, ast.Load)]
    nodes.sort(key=lambda node: (node.lineno, node.col_offset))
    return list(dict.fromkeys(node.id for node in nodes))


def assigned_names(code: str) -> list[str]:
    """Names the code assigns, in first-assignment order. Raises SyntaxError."""

    tree = ast.parse(code or "", mode="exec")
    nodes = [node for node in ast.walk(tree) if isinstance(node, ast.Name) and isinstance(node.ctx, ast.Store)]
    nodes.sort(key=lambda node: (node.lineno, node.col_offset))
    return list(dict.fromkeys(node.id for node in nodes))


@dataclass
class PreviewInputs:
    """Copies of the notebook variables the options read, ready to ship."""

    blob: bytes = b""
    imports: list[str] = field(default_factory=list)
    # name -> full row count, for DataFrames cut to the first N rows.
    sampled: dict[str, int] = field(default_factory=dict)
    # name -> why it cannot be copied; only options that read it fail.
    problems: dict[str, str] = field(default_factory=dict)
    frame_names: list[str] = field(default_factory=list)


def capture_inputs(
    namespace: Mapping[str, Any],
    names: Sequence[str],
    *,
    sample_rows: int = PREVIEW_SAMPLE_ROWS,
) -> PreviewInputs:
    """Copy the named notebook variables without modifying the namespace."""

    inputs = PreviewInputs()
    values: dict[str, Any] = {}
    for name in names:
        if name not in namespace or name.startswith("_") or name in _IGNORED_NAMES:
            continue
        value = namespace[name]
        if isinstance(value, types.ModuleType):
            module = value.__name__
            inputs.imports.append(f"import {module}" if module == name else f"import {module} as {name}")
            continue
        if isinstance(value, (types.FunctionType, type)) and getattr(value, "__module__", None) == "__main__":
            # pickle stores these by reference to __main__, which the preview
            # kernel does not have; fail loudly instead of at load time.
            inputs.problems[name] = f"`{name}` is defined in the notebook and cannot be copied to a preview kernel"
            continue
        if is_dataframe(value) and sample_rows and len(value) > sample_rows:
            inputs.sampled[name] = len(value)
            # A seeded random sample in original row order, not head(): the
            # rows an option acts on (missing values, outliers) are often not
            # at the top, and a head sample can make every option look alike.
            value = value.sample(n=sample_rows, random_state=PREVIEW_SEED).sort_index()
        try:
            pickle.dumps(value, protocol=pickle.HIGHEST_PROTOCOL)
        except Exception as error:  # noqa: BLE001 - any pickling failure means "cannot copy"
            inputs.problems[name] = f"`{name}` cannot be copied for preview ({type(error).__name__}: {error})"
            continue
        values[name] = value
        if is_dataframe(value):
            inputs.frame_names.append(name)
    inputs.blob = pickle.dumps(values, protocol=pickle.HIGHEST_PROTOCOL)
    if len(inputs.blob) > PREVIEW_MAX_INPUT_BYTES:
        problem = f"the inputs are too large to copy for preview ({len(inputs.blob) // (1024 * 1024)} MB)"
        inputs.problems.update({name: problem for name in values})
        inputs.blob = pickle.dumps({}, protocol=pickle.HIGHEST_PROTOCOL)
    return inputs


def bootstrap_code(inputs: PreviewInputs, seed: int = PREVIEW_SEED) -> str:
    """Code that recreates the copied inputs inside a fresh preview kernel.

    The blob is unpickled twice: once into the kernel's globals for the option
    to use, and once into ``__aif_originals`` so the summary can tell what the
    option changed, even when it changed its inputs in place.
    """

    encoded = base64.b64encode(inputs.blob).decode("ascii")
    lines = [
        "import base64 as __aif_base64, pickle as __aif_pickle, random as __aif_random",
        f"__aif_blob = __aif_base64.b64decode({encoded!r})",
        "globals().update(__aif_pickle.loads(__aif_blob))",
        "__aif_originals = __aif_pickle.loads(__aif_blob)",
        "del __aif_blob, __aif_base64, __aif_pickle",
        # Same seed for every option, so options that sample at random are
        # compared on equal footing.
        f"__aif_random.seed({seed})",
        "try:",
        "    import numpy as __aif_numpy",
        f"    __aif_numpy.random.seed({seed})",
        "except ImportError:",
        "    pass",
        *inputs.imports,
    ]
    return "\n".join(lines)


def _same_frame(left: Any, right: Any) -> bool:
    try:
        return bool(left.equals(right))
    except Exception:  # noqa: BLE001
        return False


def _plural(count: int, word: str) -> str:
    return f"{count:,} {word}" if count == 1 else f"{count:,} {word}s"


def _names(values: Sequence[Any], limit: int = 3) -> str:
    shown = ", ".join(str(value) for value in values[:limit])
    return shown + (f" and {len(values) - limit} more" if len(values) > limit else "")


def describe_change(before: Any, after: Any) -> str:
    """One line on how ``after`` differs from ``before``, from real counts."""

    parts: list[str] = []
    rows_before, rows_after = len(before), len(after)
    if rows_after < rows_before:
        parts.append(f"removes {rows_before - rows_after:,} of {_plural(rows_before, 'row')}")
    elif rows_after > rows_before:
        parts.append(f"adds {_plural(rows_after - rows_before, 'row')} ({rows_before:,} → {rows_after:,})")
    added = [column for column in after.columns if column not in before.columns]
    dropped = [column for column in before.columns if column not in after.columns]
    if added:
        parts.append(f"adds {'column' if len(added) == 1 else 'columns'} {_names(added)}")
    if dropped:
        parts.append(f"drops {'column' if len(dropped) == 1 else 'columns'} {_names(dropped)}")
    missing_before = int(before.isna().sum().sum())
    missing_after = int(after.isna().sum().sum())
    if missing_after != missing_before:
        # "Fills" only when no row or column was removed or added; otherwise
        # the count could drop just because missing cells were dropped.
        if rows_after == rows_before and not added and not dropped and missing_after < missing_before:
            parts.append(f"fills {_plural(missing_before - missing_after, 'missing value')}")
        else:
            parts.append(f"missing values {missing_before:,} → {missing_after:,}")
    if not parts:
        changed = _changed_values(before, after)
        if changed:
            total = sum(changed.values())
            where = _names([f"{column}" for column in changed])
            parts.append(f"changes {_plural(total, 'value')} in {where}")
        else:
            parts.append("no change to the data" if _same_frame(before, after) else "same shape, different values")
    text = "; ".join(parts)
    return text[0].upper() + text[1:]


def _changed_values(before: Any, after: Any) -> dict[str, int]:
    """Per-column count of cells that differ, when rows and columns line up."""

    try:
        if not (before.index.equals(after.index) and list(before.columns) == list(after.columns)):
            return {}
        differs = ~((before == after) | (before.isna() & after.isna()))
        counts = differs.sum()
        return {str(column): int(count) for column, count in counts.items() if count}
    except Exception:  # noqa: BLE001 - mixed dtypes that cannot be compared
        return {}


def summarize_frame(frame: Any) -> dict[str, Any]:
    """Shape, missing values per column, and the first rows as text."""

    missing = frame.isna().sum()
    missing_columns = {str(column): int(count) for column, count in missing.items() if count}
    columns = [str(column) for column in frame.columns[:PREVIEW_MAX_COLUMNS]]
    head = frame.iloc[:PREVIEW_HEAD_ROWS, :PREVIEW_MAX_COLUMNS]
    rows = [
        [str(index)] + ["NaN" if _is_missing(value) else str(value) for value in row]
        for index, row in zip(head.index, head.itertuples(index=False, name=None))
    ]
    return {
        "shape": [int(frame.shape[0]), int(frame.shape[1])],
        "missing_total": int(missing.sum()),
        "missing_columns": missing_columns,
        "columns": columns,
        "hidden_columns": max(0, int(frame.shape[1]) - len(columns)),
        "rows": rows,
    }


def _is_missing(value: Any) -> bool:
    try:
        return bool(value != value) or value is None  # NaN, NaT, None
    except Exception:  # noqa: BLE001 - array-like cells
        return False


def summarize_namespace(
    namespace: Mapping[str, Any],
    last_value: Any,
    *,
    declared_outputs: Sequence[str] = (),
    assigned: Sequence[str] = (),
    sampled: Mapping[str, int] | None = None,
) -> dict[str, Any]:
    """Pick the option's result DataFrame in a preview kernel and summarize it.

    Preference: the cell's declared outputs, then names the option assigns,
    then inputs it changed in place, then the value of its last expression.
    """

    originals: Mapping[str, Any] = namespace.get("__aif_originals") or {}
    frames = {name: value for name, value in originals.items() if is_dataframe(value)}
    result_name: str | None = None
    result: Any = None
    for name in [*declared_outputs, *assigned]:
        if is_dataframe(namespace.get(name)):
            result_name, result = name, namespace[name]
            break
    if result is None:
        for name, original in frames.items():
            current = namespace.get(name)
            if is_dataframe(current) and not _same_frame(current, original):
                result_name, result = name, current
                break
    if result is None and is_dataframe(last_value):
        result_name, result = None, last_value
    if result is None:
        return {"result": None}

    baseline_name = result_name if result_name in frames else next(iter(frames), None)
    baseline = frames.get(baseline_name) if baseline_name else None
    sampled = dict(sampled or {})
    summary = summarize_frame(result)
    summary.update({
        "result": result_name or "last expression",
        "baseline": baseline_name,
        "note": describe_change(baseline, result) if baseline is not None
        else f"Result: {_plural(int(result.shape[0]), 'row')} × {_plural(int(result.shape[1]), 'column')}",
        "sample": (
            {"name": baseline_name, "rows": len(baseline), "total_rows": sampled[baseline_name]}
            if baseline_name in sampled else None
        ),
    })
    return summary


def _summary_cell(declared_outputs: Sequence[str], assigned: Sequence[str], sampled: Mapping[str, int]) -> str:
    options = json.dumps({"declared_outputs": list(declared_outputs), "assigned": list(assigned), "sampled": dict(sampled)})
    return (
        "import json as __aif_json\n"
        "from jupyter_ai_first.option_preview import summarize_namespace as __aif_summarize\n"
        f"print('__AIF_SUMMARY__' + __aif_json.dumps(__aif_summarize(globals(), globals().get('_'), **__aif_json.loads({options!r}))))"
    )


class PreviewTimeout(RuntimeError):
    pass


class PreviewCodeError(RuntimeError):
    pass


def _run(client: Any, code: str, *, timeout: float, store_history: bool = False) -> list[str]:
    """Execute one cell in the preview kernel; return its stream output."""

    message_id = client.execute(code, store_history=store_history, allow_stdin=False)
    deadline = time.monotonic() + timeout
    output: list[str] = []
    error: str | None = None
    while True:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise PreviewTimeout(f"timed out after {timeout:g} s")
        try:
            message = client.get_iopub_msg(timeout=min(remaining, 1.0))
        except Exception:  # noqa: BLE001 - queue.Empty; keep waiting until the deadline
            continue
        if message.get("parent_header", {}).get("msg_id") != message_id:
            continue
        kind, content = message.get("msg_type"), message.get("content", {})
        if kind == "stream":
            output.append(str(content.get("text", "")))
        elif kind == "error":
            error = f"{content.get('ename', 'Error')}: {content.get('evalue', '')}"
        elif kind == "status" and content.get("execution_state") == "idle":
            break
    if error:
        raise PreviewCodeError(error)
    return output


def run_option(
    code: str,
    *,
    bootstrap: str,
    declared_outputs: Sequence[str],
    sampled: Mapping[str, int],
    timeout: float = PREVIEW_RUN_TIMEOUT_S,
    startup_timeout: float = PREVIEW_STARTUP_TIMEOUT_S,
    kernel_name: str = "python3",
) -> dict[str, Any]:
    """Run one option's code in a fresh kernel and summarize its result."""

    import subprocess

    from jupyter_client import KernelManager

    # Same transport choice as JupyterBranchExecutor (OpenShift rejects IPC).
    manager = KernelManager(kernel_name=kernel_name, transport="tcp")
    client = None
    try:
        # Keep the preview kernels' startup warnings out of the notebook
        # kernel's output stream; errors come back through the client.
        manager.start_kernel(stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        client = manager.client()
        client.start_channels()
        client.wait_for_ready(timeout=startup_timeout)
        try:
            _run(client, bootstrap, timeout=startup_timeout)
        except PreviewCodeError as error:
            return {"status": "error", "error": f"Could not copy the inputs into the preview kernel: {error}"}
        try:
            # store_history so ``_`` holds the option's last expression value.
            _run(client, code, timeout=timeout, store_history=True)
        except PreviewTimeout as error:
            return {"status": "timeout", "error": f"The option {error}; it was stopped."}
        except PreviewCodeError as error:
            return {"status": "error", "error": str(error)}
        output = _run(client, _summary_cell(declared_outputs, assigned_names(code), sampled), timeout=startup_timeout)
        marker = "__AIF_SUMMARY__"
        line = next((part for part in "".join(output).splitlines() if part.startswith(marker)), None)
        if line is None:
            return {"status": "error", "error": "The preview kernel returned no summary"}
        return {"status": "ok", **json.loads(line[len(marker):])}
    except PreviewTimeout as error:
        return {"status": "timeout", "error": f"The preview kernel {error}."}
    except Exception as error:  # noqa: BLE001 - a broken option must not break the other cards
        return {"status": "error", "error": f"Preview failed ({type(error).__name__}: {error})"}
    finally:
        if client is not None:
            client.stop_channels()
        try:
            if manager.is_alive():
                manager.shutdown_kernel(now=True)
        except Exception:  # noqa: BLE001
            pass


def preview_options(
    codes: Sequence[str | None],
    *,
    namespace: Mapping[str, Any],
    declared_outputs: Sequence[str] = (),
    emit: Callable[[dict[str, Any]], None],
    sample_rows: int = PREVIEW_SAMPLE_ROWS,
    timeout: float = PREVIEW_RUN_TIMEOUT_S,
    kernel_name: str = "python3",
) -> None:
    """Run every option in parallel and ``emit`` each result as it finishes.

    Each emitted dict carries ``option`` (its index) and ``status``: ``ok``,
    ``error``, ``timeout``, or ``skipped`` (no code to run). Results arrive in
    completion order so one slow option does not hold back the others.
    """

    names: list[str] = []
    per_option_names: dict[int, list[str]] = {}
    for index, code in enumerate(codes):
        if not code:
            emit({"option": index, "status": "skipped", "error": "This option has no code to preview."})
            continue
        try:
            per_option_names[index] = loaded_names(code)
        except SyntaxError as error:
            emit({"option": index, "status": "error", "error": f"Invalid Python: {error.msg}"})
            continue
        names.extend(per_option_names[index])
    inputs = capture_inputs(namespace, list(dict.fromkeys(names)), sample_rows=sample_rows)
    bootstrap = bootstrap_code(inputs)

    runnable: list[int] = []
    for index, option_names in per_option_names.items():
        problems = [inputs.problems[name] for name in option_names if name in inputs.problems]
        if problems:
            emit({"option": index, "status": "error", "error": "; ".join(problems)})
        else:
            runnable.append(index)
    if not runnable:
        return
    with ThreadPoolExecutor(max_workers=len(runnable)) as pool:
        futures = {
            pool.submit(
                run_option,
                codes[index] or "",
                bootstrap=bootstrap,
                declared_outputs=declared_outputs,
                sampled=inputs.sampled,
                timeout=timeout,
                kernel_name=kernel_name,
            ): index
            for index in runnable
        }
        # Emit from this thread: ipykernel routes output from worker threads
        # less predictably than output from the executing cell's own thread.
        for future in as_completed(futures):
            emit({"option": futures[future], **future.result()})


def preview_options_in_notebook(request_json: str) -> None:
    """Kernel entry point used by the lab extension.

    Reads the notebook namespace but assigns nothing in it: the extension calls
    this as a single expression, so no helper names leak into the user's
    variables. Each result is printed as one JSON line for the View to stream.
    """

    from IPython import get_ipython

    shell = get_ipython()
    if shell is None:
        raise RuntimeError("No active IPython kernel is available")
    request = json.loads(request_json)

    def emit(result: dict[str, Any]) -> None:
        print("__AIF_PREVIEW__" + json.dumps(result), flush=True)

    preview_options(
        [code if isinstance(code, str) and code.strip() else None for code in request.get("codes", [])],
        namespace=shell.user_ns,
        declared_outputs=[name for name in request.get("declared_outputs", []) if str(name).isidentifier()],
        emit=emit,
    )
    print("__AIF_PREVIEW__" + json.dumps({"done": True}), flush=True)
