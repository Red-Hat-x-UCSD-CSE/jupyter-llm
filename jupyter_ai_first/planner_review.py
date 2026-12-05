"""Planner review of cell-agent revisions, and branch result comparison.

The cell agent owns a cell's code; the global planner owns sequence and
approval. When a candidate revision could change what later cells compute, the
planner turns it into two reviewable branches (keep current / apply revision)
instead of letting the cell finalize alone.

Impact detection is static and deliberately conservative: a false positive
costs one extra review, while a false negative silently invalidates results.
It cannot see every side effect (for example, a helper that mutates a global).

Comparison runs in isolated kernels seeded with pickled copies, so the
notebook's own variables are read but never written. This is isolation for
comparison, not a security sandbox.
"""

from __future__ import annotations

import ast
import hashlib
import json
import pickle
import types
from concurrent.futures import ThreadPoolExecutor
from dataclasses import asdict, dataclass
from typing import Any, Callable, Iterable, Mapping, Sequence

from .branches import GeneratedCell, ImplementationBranch
from .execution import JupyterBranchExecutor, KernelContext
from .providers import DeterministicProvider, ProviderError, build_provider

KEEP_BRANCH_ID = "keep-current"
REVISION_BRANCH_ID = "apply-revision"

_PROBE_MARKER = "__AIF_COMPARE__"
# numpy's newer default_rng() without a seed cannot be fixed from outside.
_SEED_CODE = (
    "import random as __aif_random\n__aif_random.seed(0)\n"
    "try:\n    import numpy as __aif_numpy\n    __aif_numpy.random.seed(0)\nexcept ImportError:\n    pass\n"
    "__aif_failed = None"
)
_MAX_SUMMARY_CHARS = 600
_MAX_CONTEXT_BYTES = 64 * 1024 * 1024
_IGNORED_NAMES = frozenset({"In", "Out", "get_ipython", "exit", "quit", "display"})
_MUTATING_METHODS = frozenset({
    "add", "append", "clear", "discard", "extend", "fit", "insert",
    "partial_fit", "pop", "popitem", "remove", "reverse", "seed", "setdefault",
    "shuffle", "sort", "update",
})


@dataclass(frozen=True)
class CellEffects:
    """Names a cell reads from earlier state and names it may change."""

    reads: frozenset[str] = frozenset()
    writes: frozenset[str] = frozenset()
    # Unconditionally replaced before being read, so earlier values are dead.
    overwrites: frozenset[str] = frozenset()
    analyzable: bool = True


@dataclass(frozen=True)
class DownstreamCell:
    id: str
    title: str
    code: str
    # Hand-written cells can be flagged as affected but are never rewritten.
    managed: bool = True


@dataclass(frozen=True)
class DownstreamImpact:
    requires_review: bool
    reason: str
    changed_names: tuple[str, ...] = ()
    affected_cell_ids: tuple[str, ...] = ()


def _parse(code: str) -> ast.Module | None:
    """Parse cell code, tolerating IPython magic and shell lines."""

    try:
        return ast.parse(code or "")
    except SyntaxError:
        pass
    kept = [line for line in (code or "").splitlines() if not line.lstrip().startswith(("%", "!"))]
    try:
        return ast.parse("\n".join(kept))
    except SyntaxError:
        return None


def _root_name(node: ast.AST) -> str | None:
    while isinstance(node, (ast.Attribute, ast.Subscript, ast.Call, ast.Starred)):
        node = node.func if isinstance(node, ast.Call) else node.value
    return node.id if isinstance(node, ast.Name) else None


def _target_names(target: ast.AST) -> set[str]:
    """Plain names bound by an assignment target."""

    if isinstance(target, ast.Name):
        return {target.id}
    if isinstance(target, (ast.Tuple, ast.List)):
        return set().union(*(_target_names(item) for item in target.elts)) if target.elts else set()
    if isinstance(target, ast.Starred):
        return _target_names(target.value)
    return set()


def _bound_names(statement: ast.stmt) -> set[str]:
    """Names this top-level statement always binds."""

    if isinstance(statement, ast.Assign):
        return set().union(*(_target_names(target) for target in statement.targets))
    if isinstance(statement, ast.AnnAssign) and statement.value is not None:
        return _target_names(statement.target)
    if isinstance(statement, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
        return {statement.name}
    if isinstance(statement, (ast.Import, ast.ImportFrom)):
        return {
            alias.asname or alias.name.split(".")[0]
            for alias in statement.names
            if alias.name != "*"
        }
    return set()


def _argument_names(arguments: ast.arguments) -> set[str]:
    items = [*arguments.posonlyargs, *arguments.args, *arguments.kwonlyargs]
    items += [item for item in (arguments.vararg, arguments.kwarg) if item is not None]
    return {item.arg for item in items}


def _function_locals(node: ast.FunctionDef | ast.AsyncFunctionDef) -> set[str]:
    """Names local to a function: its arguments plus non-global assignments."""

    assigned: set[str] = set()
    outer: set[str] = set()
    for statement in node.body:
        for child in ast.walk(statement):
            if isinstance(child, ast.Name) and isinstance(child.ctx, (ast.Store, ast.Del)):
                assigned.add(child.id)
            elif isinstance(child, (ast.Global, ast.Nonlocal)):
                outer.update(child.names)
    return _argument_names(node.args) | (assigned - outer)


def _scoped_names(node: ast.AST, local: frozenset[str] = frozenset()) -> tuple[set[str], set[str]]:
    """Notebook-scope names loaded and stored, skipping inner-scope variables."""

    if isinstance(node, ast.Name):
        if node.id in local:
            return set(), set()
        return ({node.id}, set()) if isinstance(node.ctx, ast.Load) else (set(), {node.id})
    inner = local
    if isinstance(node, (ast.ListComp, ast.SetComp, ast.GeneratorExp, ast.DictComp)):
        bound = {
            child.id
            for generator in node.generators
            for child in ast.walk(generator.target)
            if isinstance(child, ast.Name)
        }
        inner = local | bound
    elif isinstance(node, ast.Lambda):
        inner = local | _argument_names(node.args)
    elif isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
        inner = local | _function_locals(node)
    loads: set[str] = set()
    stores: set[str] = set()
    for child in ast.iter_child_nodes(node):
        child_loads, child_stores = _scoped_names(child, inner)
        loads |= child_loads
        stores |= child_stores
    return loads, stores


def _mutated_roots(statement: ast.stmt) -> set[str]:
    """Objects changed in place: ``df["x"] = 1``, ``inplace=True``, ``.append``."""

    roots: set[str | None] = set()
    for node in ast.walk(statement):
        if isinstance(node, (ast.Attribute, ast.Subscript)) and isinstance(node.ctx, (ast.Store, ast.Del)):
            roots.add(_root_name(node))
        elif isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute):
            in_place = any(
                keyword.arg == "inplace"
                and isinstance(keyword.value, ast.Constant)
                and keyword.value.value is True
                for keyword in node.keywords
            )
            if in_place or node.func.attr in _MUTATING_METHODS:
                roots.add(_root_name(node.func.value))
    return {root for root in roots if root}


def analyze_cell(code: str) -> CellEffects:
    """Statically summarize what one cell reads and may change."""

    tree = _parse(code)
    if tree is None:
        return CellEffects(analyzable=False)
    reads: set[str] = set()
    writes: set[str] = set()
    defined: set[str] = set()
    for statement in tree.body:
        loaded, stored = _scoped_names(statement)
        writes |= stored
        for node in ast.walk(statement):
            if isinstance(node, ast.AugAssign) and isinstance(node.target, ast.Name) and node.target.id in stored:
                # ``x += 1`` marks x as Store but also reads its old value.
                loaded.add(node.target.id)
        reads |= loaded - defined
        bound = _bound_names(statement)
        # A mutated root must be a notebook-scope name, not a loop variable.
        writes |= bound | (_mutated_roots(statement) & loaded)
        defined |= bound
    return CellEffects(
        reads=frozenset(reads),
        writes=frozenset(writes),
        overwrites=frozenset(defined - reads),
    )


def _same_program(left: str, right: str) -> bool:
    """True when two cells differ only in comments or formatting."""

    if left == right:
        return True
    left_tree, right_tree = _parse(left), _parse(right)
    return left_tree is not None and right_tree is not None and ast.dump(left_tree) == ast.dump(right_tree)


def assess_downstream_impact(
    current_code: str,
    candidate_code: str,
    downstream: Sequence[DownstreamCell],
) -> DownstreamImpact:
    """Decide whether a candidate revision needs planner review."""

    cells = [cell for cell in downstream if cell.code.strip()]
    if _same_program(current_code, candidate_code):
        return DownstreamImpact(False, "The revision does not change what this cell executes.")
    if not cells:
        return DownstreamImpact(False, "No later cells depend on this cell.")

    before, after = analyze_cell(current_code), analyze_cell(candidate_code)
    if not (before.analyzable and after.analyzable):
        return DownstreamImpact(
            True,
            "This cell could not be analyzed, so every later cell is marked NEEDS RUN to be safe.",
            affected_cell_ids=tuple(cell.id for cell in cells),
        )

    changed = set(before.writes | after.writes)
    direct = set(changed)
    affected: list[str] = []
    unanalyzable = False
    for cell in cells:
        effects = analyze_cell(cell.code)
        if not effects.analyzable:
            unanalyzable = True
            affected.append(cell.id)
        elif effects.reads & changed:
            affected.append(cell.id)
            changed |= effects.writes
        else:
            changed -= effects.overwrites

    if not affected:
        return DownstreamImpact(False, "No later cell reads a value this revision can change.")
    names = tuple(sorted(direct))
    count = f"{len(affected)} later {'cell' if len(affected) == 1 else 'cells'}"
    reason = f"This revision can change {', '.join(names) or 'cell state'}, used by {count}."
    if unanalyzable:
        reason += " At least one later cell could not be analyzed, so it is marked NEEDS RUN to be safe."
    return DownstreamImpact(True, reason, names, tuple(affected))


def build_planner_review(
    *,
    cell: GeneratedCell,
    current_code: str,
    candidate_code: str,
    summary: str,
    downstream: Sequence[DownstreamCell],
    cell_managed: bool = True,
) -> dict[str, Any]:
    """Build the planner's keep/apply branch pair for a candidate revision."""

    impact = assess_downstream_impact(current_code, candidate_code, downstream)
    review: dict[str, Any] = {
        "requires_review": impact.requires_review,
        "reason": impact.reason,
        "changed_names": list(impact.changed_names),
        "affected_cells": [],
        "base_code": current_code,
        "candidate_code": candidate_code,
        "summary": summary,
        "compare_names": [],
        "branches": [],
    }
    if not impact.requires_review:
        return review

    live = [item for item in downstream if item.code.strip()]
    affected = set(impact.affected_cell_ids)
    last = max(index for index, item in enumerate(live) if item.id in affected)
    # Unaffected cells before the last affected one may still define its inputs.
    replay = live[: last + 1]

    def branch(branch_id: str, label: str, hypothesis: str, code: str) -> ImplementationBranch:
        edited = GeneratedCell(
            id=cell.id, title=cell.title, purpose=cell.purpose, code=code,
            agent_role=cell.agent_role, inputs=list(cell.inputs), outputs=list(cell.outputs),
        )
        later = [
            GeneratedCell(id=item.id, title=item.title, purpose="Replay this later cell.", code=item.code)
            for item in replay
        ]
        return ImplementationBranch(id=branch_id, label=label, hypothesis=hypothesis, cells=[edited, *later])

    branches = [
        branch(KEEP_BRANCH_ID, "Keep current cell", "The existing cell and downstream results stay as they are.", current_code),
        branch(REVISION_BRANCH_ID, "Apply revision", summary, candidate_code),
    ]
    names: set[str] = set(impact.changed_names)
    for item in replay:
        if item.id in affected:
            names |= analyze_cell(item.code).writes
    review.update({
        "affected_cells": [{"id": item.id, "title": item.title} for item in live if item.id in affected],
        "compare_names": sorted(name for name in names if name.isidentifier()),
        "branches": [asdict(item) for item in branches],
        "cell_managed": cell_managed,
        "graph": dependency_graph(cell, current_code, candidate_code, live, impact),
    })
    return review


def dependency_graph(
    cell: GeneratedCell,
    current_code: str,
    candidate_code: str,
    downstream: Sequence[DownstreamCell],
    impact: DownstreamImpact,
) -> dict[str, Any]:
    """Show which changed variables flow into which later cells."""

    before, after = analyze_cell(current_code), analyze_cell(candidate_code)
    changed_by = {name: cell.id for name in before.writes | after.writes}
    affected = set(impact.affected_cell_ids)
    effects = {item.id: analyze_cell(item.code) for item in downstream}
    nodes: list[dict[str, Any]] = [{
        "id": cell.id, "title": cell.title, "code": candidate_code, "managed": True,
        "state": "changed", "changed_inputs": [], "required_outputs": [],
    }]
    edges: list[dict[str, Any]] = []
    for index, item in enumerate(downstream):
        cell_effects = effects[item.id]
        changed_inputs: list[str] = []
        if item.id in affected:
            changed_inputs = sorted(cell_effects.reads & set(changed_by))
            sources: dict[str, list[str]] = {}
            for name in changed_inputs:
                sources.setdefault(changed_by[name], []).append(name)
            if not sources:
                sources[cell.id] = []
            edges.extend({"from": source, "to": item.id, "names": names} for source, names in sources.items())
            changed_by.update({name: item.id for name in cell_effects.writes})
        else:
            for name in cell_effects.overwrites:
                changed_by.pop(name, None)
        later_reads: set[str] = set()
        for later in downstream[index + 1:]:
            later_reads |= effects[later.id].reads
        nodes.append({
            "id": item.id,
            "title": item.title,
            "code": item.code,
            "managed": item.managed,
            "state": "affected" if item.id in affected else "unaffected",
            "changed_inputs": changed_inputs,
            # A suggested rewrite must keep producing what later cells read.
            "required_outputs": sorted(cell_effects.writes & later_reads),
        })
    return {"nodes": nodes, "edges": edges}


def suggest_downstream_cell(
    provider: Any,
    *,
    request: str,
    changed_title: str,
    before_code: str,
    after_code: str,
    summary: str,
    cell: Mapping[str, Any],
    prior_updates: Sequence[Mapping[str, Any]] = (),
) -> dict[str, Any]:
    """Ask the model to adapt one affected cell. Nothing is applied here."""

    if isinstance(provider, DeterministicProvider):
        raise ProviderError("Suggesting downstream cells needs a live model. Start Jupyter with Ollama configured.")
    code = str(cell["code"])
    required = [str(name) for name in cell.get("required_outputs") or []]
    changed_inputs = [str(name) for name in cell.get("changed_inputs") or []]
    earlier = "\n\n".join(f"# {item['title']}\n{item['code']}" for item in prior_updates) or "none"
    prompt = (
        f"An earlier notebook cell, {changed_title!r}, is being revised.\n"
        f"User request: {request}\nRevision summary: {summary}\n"
        f"Earlier cell before:\n{before_code}\n\nEarlier cell after:\n{after_code}\n\n"
        f"Other cells already updated for this change:\n{earlier}\n\n"
        f"Cell to review: {cell['title']}\nChanged variables it reads: {', '.join(changed_inputs) or 'unknown'}\n"
        f"Current code:\n{code}\n\n"
        "Update this cell only if the earlier change requires it. If it still works, return its "
        "current code unchanged. Do not add unrelated changes, read files, download data, or "
        "install packages. "
        f"The code must still assign: {', '.join(required) or 'nothing specific'}. "
        'Return only JSON: {"code": "...", "summary": "one short sentence"}'
    )
    problem = "the model returned no usable code"
    attempt_prompt = prompt
    for _attempt in range(2):
        try:
            payload = provider.complete_json(
                system="You update one downstream Jupyter cell after an upstream change. Return only valid JSON.",
                user=attempt_prompt,
            )
            revised = payload.get("code")
            if not isinstance(revised, str) or not revised.strip():
                raise ValueError("the model returned no code")
            revised = revised.strip()
            effects = analyze_cell(revised)
            if not effects.analyzable:
                raise ValueError("the suggested code is not valid Python")
            missing = [name for name in required if name not in effects.writes]
            if missing:
                raise ValueError(f"the suggested code no longer assigns {', '.join(missing)}")
            changed = not _same_program(code, revised)
            return {
                "id": cell["id"],
                "code": revised if changed else code,
                "changed": changed,
                "summary": str(payload.get("summary") or "") if changed else "No update needed.",
            }
        except (ProviderError, ValueError, TypeError, AttributeError) as error:
            problem = str(error)
            attempt_prompt = f"{prompt}\n\nCorrection: the previous answer was invalid: {problem}"
    raise ProviderError(f"No usable suggestion for {cell['title']}: {problem}")


def required_names(cells: Iterable[GeneratedCell]) -> list[str]:
    """Names a cell sequence needs from the notebook before it starts."""

    required: set[str] = set()
    produced: set[str] = set()
    for cell in cells:
        effects = analyze_cell(cell.code)
        required |= effects.reads - produced
        produced |= effects.overwrites
    return sorted(required)


def _function_source(value: Any) -> str | None:
    """The code of a function or class defined in the notebook, or None."""

    import inspect
    import textwrap

    try:
        return textwrap.dedent(inspect.getsource(value))
    except (OSError, TypeError):
        return None


def capture_context(namespace: Mapping[str, Any], names: Iterable[str]) -> tuple[str | None, dict[str, str]]:
    """Copy named notebook values into bootstrap code without modifying them."""

    values: dict[str, Any] = {}
    imports: list[str] = []
    problems: dict[str, str] = {}
    for name in names:
        if name not in namespace or name.startswith("_") or name in _IGNORED_NAMES:
            continue
        value = namespace[name]
        if isinstance(value, types.ModuleType):
            module = value.__name__
            imports.append(f"import {module}" if module == name else f"import {module} as {name}")
            continue
        if isinstance(value, (types.FunctionType, type)) and getattr(value, "__module__", None) == "__main__":
            source = _function_source(value)
            if source is None:
                problems[name] = f"`{name}` is defined in the notebook and its code could not be found"
            else:
                imports.append(source)
            continue
        try:
            pickle.dumps(value, protocol=pickle.HIGHEST_PROTOCOL)
        except Exception as error:  # noqa: BLE001 - any pickling failure means "cannot copy"
            problems[name] = f"`{name}` cannot be copied ({type(error).__name__})"
            continue
        values[name] = value
    if values and len(pickle.dumps(values, protocol=pickle.HIGHEST_PROTOCOL)) > _MAX_CONTEXT_BYTES:
        problems.update({name: f"`{name}` is part of a context too large to copy" for name in values})
        values = {}
    parts = [*imports]
    if values:
        parts.append(KernelContext.from_values(values).bootstrap_code)
    return ("\n".join(parts) or None), problems


def _canonical(value: Any) -> Any:
    """The same form for values a data scientist would call equal.

    numpy scalars become Python numbers, 85.0 and 85 match, and sets and dicts
    are put in a fixed order (a set's order changes from process to process).
    Lists and tuples stay different.
    """

    if type(value).__module__ == "numpy" and getattr(value, "ndim", None) == 0 and hasattr(value, "item"):
        value = value.item()
    if value is None or isinstance(value, (bool, str, bytes)):
        return value
    if isinstance(value, float):
        return int(value) if value.is_integer() else value
    if isinstance(value, (set, frozenset)):
        return ("set", sorted((_canonical(item) for item in value), key=lambda item: pickle.dumps(item, protocol=4)))
    if isinstance(value, dict):
        pairs = [(_canonical(key), _canonical(item)) for key, item in value.items()]
        return ("dict", sorted(pairs, key=lambda pair: pickle.dumps(pair[0], protocol=4)))
    if type(value) in (list, tuple):
        return (type(value).__name__, [_canonical(item) for item in value])
    return value


def _fingerprint(value: Any) -> str | None:
    """A stable digest for equality checks, or None when one is unavailable."""

    digest = hashlib.sha256()
    try:
        kind = type(value)
        if kind.__module__.startswith("pandas") and kind.__name__ in {"DataFrame", "Series"}:
            from pandas.util import hash_pandas_object

            digest.update(hash_pandas_object(value, index=True).values.tobytes())
            labels = value.columns if kind.__name__ == "DataFrame" else [value.name]
            digest.update(repr(list(labels)).encode())
            dtypes = value.dtypes.tolist() if kind.__name__ == "DataFrame" else [value.dtype]
            digest.update(repr(dtypes).encode())
        else:
            digest.update(pickle.dumps(_canonical(value), protocol=4))
    except Exception:  # noqa: BLE001 - unknown is reported rather than guessed
        return None
    return digest.hexdigest()


def _clip(text: str) -> str:
    return text if len(text) <= _MAX_SUMMARY_CHARS else f"{text[:_MAX_SUMMARY_CHARS - 1]}…"


def summarize_value(value: Any) -> dict[str, Any]:
    kind = type(value)
    if kind.__module__.startswith("pandas") and kind.__name__ == "DataFrame":
        rows, columns = value.shape
        missing = int(value.isna().sum().sum())
        text = f"{rows:,} rows × {columns:,} columns · {missing:,} missing\n{value.head(5).to_string(max_cols=8)}"
    else:
        try:
            text = repr(value)
        except Exception as error:  # noqa: BLE001
            text = f"<unprintable: {type(error).__name__}>"
    return {"type": kind.__name__, "summary": _clip(text), "fingerprint": _fingerprint(value)}


def summarize_namespace(namespace: Mapping[str, Any], names: Sequence[str]) -> dict[str, Any]:
    """Runs inside a branch kernel after the branch's cells finish."""

    # Imported modules, functions and classes are tools, not results.
    return {
        name: summarize_value(namespace[name]) for name in names
        if name in namespace and not isinstance(namespace[name], (types.ModuleType, types.FunctionType, types.BuiltinFunctionType, type))
    }


def _probe_cell(names: Sequence[str]) -> GeneratedCell:
    payload = json.dumps(list(names))
    code = (
        "import json as __aif_json\n"
        "from jupyter_ai_first.planner_review import summarize_namespace as __aif_summarize\n"
        f"print({_PROBE_MARKER!r} + __aif_json.dumps({{'outputs': __aif_summarize(globals(), __aif_json.loads({payload!r})), "
        "'failed': globals().get('__aif_failed')}), flush=True)"
    )
    return GeneratedCell(id="__aif_probe", title="Collect results", purpose="Summarize branch outputs.", code=code)


def _names_to_compare(branch: ImplementationBranch) -> list[str]:
    names: set[str] = set()
    for cell in branch.cells:
        # Declared outputs can be wrong, so also compare what the code assigns.
        names |= {name for name in cell.outputs if name.isidentifier()}
        names |= set(analyze_cell(cell.code).writes)
    return sorted(name for name in names if not name.startswith("_"))


def compare_runs(left: Mapping[str, Any], right: Mapping[str, Any]) -> list[dict[str, Any]]:
    """One row per output. ``same`` is only claimed from matching digests."""

    left_outputs, right_outputs = left.get("outputs", {}), right.get("outputs", {})
    both_ran = left.get("status") == "ok" and right.get("status") == "ok"
    rows: list[dict[str, Any]] = []
    for name in sorted(set(left_outputs) | set(right_outputs)):
        first, second = left_outputs.get(name), right_outputs.get(name)
        # A workflow that stopped at a failing step still made the values before it.
        if (first is None or second is None) and not both_ran:
            state = "unavailable"
        elif first is None:
            state = "only_right"
        elif second is None:
            state = "only_left"
        elif first.get("fingerprint") is None or second.get("fingerprint") is None:
            state = "unknown"
        else:
            state = "same" if first["fingerprint"] == second["fingerprint"] else "different"
        rows.append({"name": name, "state": state, "left": first, "right": second})
    return rows


def _wrapped_cell(code: str, cell_id: str, title: str, *, is_step: bool) -> GeneratedCell:
    """A cell run so that an error never stops the kernel run.

    A failing workflow step records "<title>: <error>" in ``__aif_failed`` and
    the cells after it are skipped, so values made before it are still
    compared. The user's own ending cells print their error instead, and like
    a notebook cell a bare expression on their last line has its value shown.
    """

    on_error = (
        f"    __aif_failed = {title!r} + ': ' + type(__aif_error).__name__ + ': ' + str(__aif_error)\n"
        if is_step else
        "    print(f'{type(__aif_error).__name__}: {__aif_error}')\n"
    )
    wrapper = (
        "import ast as __aif_ast\n"
        f"__aif_source = {code!r}\n"
        "if __aif_failed is None:\n"
        "  try:\n"
        "    __aif_tree = __aif_ast.parse(__aif_source)\n"
        "    __aif_last = __aif_tree.body.pop() if __aif_tree.body and isinstance(__aif_tree.body[-1], __aif_ast.Expr) else None\n"
        f"    exec(compile(__aif_tree, {title!r}, 'exec'), globals())\n"
        "    if __aif_last is not None:\n"
        f"        __aif_value = eval(compile(__aif_ast.Expression(__aif_last.value), {title!r}, 'eval'), globals())\n"
        "        if __aif_value is not None:\n"
        f"            {'pass' if is_step else 'print(repr(__aif_value))'}\n"
        "  except Exception as __aif_error:\n"
        + "\n".join("  " + line for line in on_error.rstrip("\n").split("\n")) + "\n"
    )
    return GeneratedCell(id=cell_id, title=title, purpose="", code=wrapper)


def run_comparison(
    branches: Sequence[ImplementationBranch],
    *,
    namespace: Mapping[str, Any],
    names: Sequence[str] | None = None,
    ending: Sequence[str] = (),
    executor_factory: Callable[[str | None], Any] | None = None,
) -> dict[str, Any]:
    """Run branches in isolated kernels and compare every ordered pair.

    ``ending`` is the user's own cells after the last workflow step. They run
    after every branch; what they print is reported as ``printed``.
    """

    base_factory = executor_factory or (lambda bootstrap: JupyterBranchExecutor(bootstrap_code=bootstrap))

    def factory(bootstrap: str | None) -> Any:
        # Same seeds in every compare kernel, so a shared random step draws the same numbers.
        return base_factory(_SEED_CODE + (f"\n{bootstrap}" if bootstrap else ""))

    # Read as written for names; run guarded so one failing cell cannot hide the branch's results.
    ending_cells = [GeneratedCell(id=f"your-cell-{index + 1}", title="", purpose="", code=code) for index, code in enumerate(ending)]
    guarded = [_wrapped_cell(code, f"your-cell-{index + 1}", f"Your cell {index + 1}", is_step=False) for index, code in enumerate(ending)]
    workflow_writes = {name for branch in branches for cell in branch.cells for name in analyze_cell(cell.code).writes}

    def run(branch: ImplementationBranch) -> dict[str, Any]:
        result: dict[str, Any] = {"id": branch.id, "label": branch.label, "status": "error", "error": None, "outputs": {}, "printed": None}
        with_ending = ImplementationBranch(id=branch.id, label=branch.label, hypothesis=branch.hypothesis, cells=[*branch.cells, *ending_cells])
        # The ending may read notebook values, but never one a workflow step makes:
        # that copy would come from the workflow the notebook is on, not this one.
        needed = sorted(set(required_names(branch.cells)) | (set(required_names(with_ending.cells)) - workflow_writes))
        try:
            # Values that cannot be copied are left out; a step that needs one
            # fails with a NameError, and the reason is added to its error.
            bootstrap, problems = capture_context(namespace, needed)
            probe_names = list(names) if names else _names_to_compare(with_ending)
            steps = [_wrapped_cell(cell.code, cell.id, cell.title, is_step=True) for cell in branch.cells]
            executed = factory(bootstrap).execute_branch([*steps, *guarded, _probe_cell(probe_names)])
            if guarded:
                printed = [str(item.value) for item in executed[len(branch.cells):-1] if item.value]
                result["printed"] = "\n".join(printed)
            text = str(executed[-1].value or "")
            if _PROBE_MARKER not in text:
                result["error"] = "The branch kernel returned no result summary."
                return result
            probed = json.loads(text.rsplit(_PROBE_MARKER, 1)[1])
            result["outputs"] = probed["outputs"]
            if probed["failed"]:
                result["error"] = probed["failed"] + (f" ({'; '.join(problems.values())})" if problems else "")
            else:
                result["status"] = "ok"
        except Exception as error:  # noqa: BLE001 - one failed branch must not hide the other
            result["error"] = str(error)
        return result

    with ThreadPoolExecutor(max_workers=max(1, len(branches))) as pool:
        runs = list(pool.map(run, branches))
    comparisons = {
        f"{left['id']}|{right['id']}": compare_runs(left, right)
        for left in runs
        for right in runs
        if left["id"] != right["id"]
    }
    return {"runs": runs, "comparisons": comparisons}


def assess_revision_in_notebook(request_json: str) -> None:
    """Kernel entry point: print the planner review as one JSON line."""

    request = json.loads(request_json)
    review = build_planner_review(
        cell=GeneratedCell(**request["cell"]),
        current_code=request["current_code"],
        candidate_code=request["candidate_code"],
        summary=request["summary"],
        downstream=[DownstreamCell(**item) for item in request["downstream"]],
        cell_managed=bool(request.get("cell_managed", True)),
    )
    print(json.dumps(review), flush=True)


def suggest_downstream_cell_in_notebook(request_json: str) -> None:
    """Kernel entry point: suggest code for one affected cell at a time."""

    request = json.loads(request_json)
    print(json.dumps(suggest_downstream_cell(build_provider(), **request)), flush=True)


def compare_branches_in_notebook(request_json: str) -> None:
    """Kernel entry point: compare branches using copies of notebook values."""

    from IPython import get_ipython

    shell = get_ipython()
    if shell is None:
        raise RuntimeError("No active IPython kernel is available")
    request = json.loads(request_json)
    branches = [
        ImplementationBranch(
            id=item["id"],
            label=item["label"],
            hypothesis=item.get("hypothesis", ""),
            cells=[GeneratedCell(**cell) for cell in item["cells"]],
        )
        for item in request["branches"]
    ]
    ending = [str(code) for code in request.get("ending") or [] if str(code).strip()]
    print(json.dumps(run_comparison(branches, namespace=shell.user_ns, names=request.get("names") or None, ending=ending)), flush=True)
