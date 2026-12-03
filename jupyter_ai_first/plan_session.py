"""Reviewable high-level plans, before any notebook cell exists.

The planner proposes step contracts (purpose, specialist, inputs, outputs, and
dependencies) and leaves code to each localized cell agent after approval.
Nothing here executes code or changes the notebook. When the live model is
unavailable the request fails visibly; a revision is never invented.
"""

from __future__ import annotations

import json
import re
import time
import types
from dataclasses import asdict
from typing import Any, Mapping, Sequence

from .execution import _describe_value
from .providers import (
    DeterministicProvider,
    LLMProvider,
    ProviderError,
    build_provider,
    default_decision_point,
    workflow_for_request,
)

MAX_PLAN_STEPS = 8
MAX_CONTEXT_NAMES = 30
MAX_DECISIONS = 3
MAX_DECISION_OPTIONS = 4
_DECISION_PREFIX = "User decision ("
_STEP_FIELDS = ("title", "purpose", "agent_role", "inputs", "outputs", "depends_on")
_IGNORED_NAMES = frozenset({"In", "Out", "get_ipython", "exit", "quit", "display"})

_PLAN_SHAPE = (
    '{"title": "short plan title", "summary": "one or two sentences for the user", '
    '"steps": [{"id": "inspect-data", "title": "Inspect the data", "purpose": "what this step '
    'does and why", "agent_role": "Data audit specialist", "depends_on": [], "inputs": ["data"], '
    '"outputs": ["df"]}], "decisions": [{"step_id": "clean-data", "question": "How should '
    'missing ages be handled?", "why": "This changes which passengers are analyzed.", '
    '"options": ["Exclude them", "Fill with the median"]}]}'
)
_PLAN_RULES = (
    "Rules: use the fewest small steps that satisfy the request, at most "
    f"{MAX_PLAN_STEPS}. Never write code. Use only notebook variables listed in the "
    "context or outputs of earlier steps. Never plan to download data or read files. "
    "Each depends_on entry must be the id of an earlier step. Inputs and outputs should "
    "be Python variable names when possible. List at most "
    f"{MAX_DECISIONS} decisions: choices a careful analyst could reasonably make differently "
    "and that would materially change the results, such as handling missing values or "
    "outliers, or choosing groups to compare. Attach each to the step it affects, with 2 to "
    f"{MAX_DECISION_OPTIONS} short options and one sentence on why it matters. Use an empty "
    "list when there are none. Never ask about code style or routine choices."
)


def _text_list(value: Any) -> list[str]:
    if not isinstance(value, list):
        return []
    return list(dict.fromkeys(str(item).strip() for item in value if str(item).strip()))


def _slug(value: str) -> str:
    return re.sub(r"[^a-z0-9]+", "-", value.lower()).strip("-")


def normalize_steps(raw_steps: Any) -> list[dict[str, Any]]:
    """Coerce step-shaped data without inventing a purpose or dependency."""

    if not isinstance(raw_steps, list):
        raise ProviderError("The plan has no list of steps")
    steps: list[dict[str, Any]] = []
    for index, raw in enumerate(raw_steps):
        if not isinstance(raw, dict):
            raise ProviderError(f"Plan step {index + 1} is not an object")
        title = str(raw.get("title") or "").strip()
        steps.append({
            "id": _slug(str(raw.get("id") or "")) or _slug(title) or f"step-{index + 1}",
            "title": title,
            "purpose": str(raw.get("purpose") or "").strip(),
            "code": str(raw.get("code") or ""),
            "depends_on": [_slug(item) for item in _text_list(raw.get("depends_on"))],
            "agent_role": str(raw.get("agent_role") or "Notebook specialist").strip(),
            "inputs": _text_list(raw.get("inputs")),
            "outputs": _text_list(raw.get("outputs")),
            "reports_to": "global-supervisor",
        })
    return steps


def validate_steps(steps: Sequence[Mapping[str, Any]]) -> list[str]:
    """Return every reason this plan cannot be approved."""

    if not steps:
        return ["The plan needs at least one step."]
    errors: list[str] = []
    if len(steps) > MAX_PLAN_STEPS:
        errors.append(f"The plan has {len(steps)} steps; the limit is {MAX_PLAN_STEPS}.")
    seen: set[str] = set()
    for index, step in enumerate(steps):
        label = f"Step {index + 1}"
        step_id = str(step.get("id") or "")
        if not step_id:
            errors.append(f"{label} has no id.")
        elif step_id in seen:
            errors.append(f"{label} repeats the id {step_id!r}.")
        if not str(step.get("title") or "").strip():
            errors.append(f"{label} needs a title.")
        if not str(step.get("purpose") or "").strip():
            errors.append(f"{label} needs a purpose.")
        for dependency in step.get("depends_on") or []:
            if dependency not in seen:
                errors.append(f"{label} depends on {dependency!r}, which is not an earlier step.")
        seen.add(step_id)
    return errors


def diff_steps(
    before: Sequence[Mapping[str, Any]],
    after: Sequence[Mapping[str, Any]],
) -> dict[str, Any]:
    old = {step["id"]: step for step in before}
    new = {step["id"]: step for step in after}
    changed = {
        step_id: [field for field in _STEP_FIELDS if old[step_id].get(field) != step.get(field)]
        for step_id, step in new.items()
        if step_id in old and any(old[step_id].get(field) != step.get(field) for field in _STEP_FIELDS)
    }
    order_changed = [s for s in old if s in new] != [s for s in new if s in old]
    return {
        "added": [step_id for step_id in new if step_id not in old],
        "removed": [step_id for step_id in old if step_id not in new],
        "changed": changed,
        "reordered": order_changed,
    }


def normalize_decisions(raw: Any, steps: Sequence[Mapping[str, Any]]) -> list[dict[str, Any]]:
    """Keep well-formed questions about real steps; a bad one is dropped, never guessed at."""

    if not isinstance(raw, list):
        return []
    step_ids = {step["id"] for step in steps}
    decisions: list[dict[str, Any]] = []
    seen: set[str] = set()
    for item in raw:
        if not isinstance(item, dict):
            continue
        step_id = _slug(str(item.get("step_id") or ""))
        question = str(item.get("question") or "").strip()
        options = _text_list(item.get("options"))[:MAX_DECISION_OPTIONS]
        decision_id = f"{step_id}-{_slug(question)}"[:80]
        if step_id not in step_ids or not question or len(options) < 2 or decision_id in seen:
            continue
        seen.add(decision_id)
        decisions.append({
            "id": decision_id,
            "step_id": step_id,
            "question": question,
            "why": str(item.get("why") or "").strip(),
            "options": options,
            "answer": "",
            "skipped": False,
        })
        if len(decisions) == MAX_DECISIONS:
            break
    return decisions


def plan_revision_effects(
    before: Sequence[Mapping[str, Any]],
    after: Sequence[Mapping[str, Any]],
    cell_keys: Sequence[str],
) -> dict[str, list[str]]:
    """Say what a revision to an approved plan must do to the cells that exist.

    A cell is rewritten only when its working contract changed or a step it reads
    now produces different outputs. Steps past the last existing cell stay uncreated.
    """

    existing = set(cell_keys)
    diff = diff_steps(before, after)
    rewrite = {
        step_id for step_id, fields in diff["changed"].items()
        if step_id in existing and set(fields) - {"title", "agent_role"}
    }
    new_outputs = {step_id for step_id, fields in diff["changed"].items() if "outputs" in fields}
    for step in after:
        if step["id"] in existing and new_outputs.intersection(step.get("depends_on") or []):
            rewrite.add(step["id"])
    order = [step["id"] for step in after]
    last = max((index for index, step_id in enumerate(order) if step_id in existing), default=-1)
    generate = [step_id for step_id in order[: last + 1] if step_id not in existing or step_id in rewrite]
    return {
        "generate": generate,
        "relabel": [step_id for step_id in diff["changed"] if step_id in existing and step_id not in rewrite],
        "remove": [step_id for step_id in diff["removed"] if step_id in existing],
        "keep": [step_id for step_id in order if step_id in existing and step_id not in generate],
    }


def notebook_context(namespace: Mapping[str, Any]) -> list[str]:
    """Describe variable names and shapes; cell values never enter the prompt."""

    described: list[str] = []
    for name in sorted(namespace):
        if name.startswith("_") or name in _IGNORED_NAMES:
            continue
        value = namespace[name]
        if isinstance(value, (types.ModuleType, types.FunctionType, type)):
            continue
        described.append(f"{name}: {_describe_value(value)}")
        if len(described) == MAX_CONTEXT_NAMES:
            break
    return described


def _ask_for_plan(provider: Any, user_prompt: str) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    prompt = user_prompt
    problem = "the model returned no usable plan"
    for _attempt in range(2):
        try:
            payload = provider.complete_json(
                system=(
                    "You are the high-level planning layer of an AI-first Jupyter notebook. "
                    "Return only valid JSON with no markdown fences."
                ),
                user=prompt,
            )
            steps = normalize_steps(payload.get("steps"))
            errors = validate_steps(steps)
            if not errors:
                return payload, steps
            problem = " ".join(errors)
        except (ProviderError, ValueError, TypeError, AttributeError, json.JSONDecodeError) as error:
            problem = str(error)
        prompt = f"{user_prompt}\n\nCorrection: the previous plan was invalid: {problem} Return the full corrected JSON."
    raise ProviderError(f"The planner could not produce a valid plan: {problem}")


def draft_plan(provider: LLMProvider, request: str, context: Sequence[str] = ()) -> dict[str, Any]:
    started = time.perf_counter()
    if isinstance(provider, DeterministicProvider):
        steps = normalize_steps([asdict(cell) for cell in workflow_for_request(request)])
        title, summary = "Scripted plan", "This plan is scripted because no live model is configured."
        decisions: list[dict[str, Any]] = []
    else:
        payload, steps = _ask_for_plan(
            provider,
            f"User request: {request}\nNotebook context: {json.dumps(list(context))}\n"
            f"{_PLAN_RULES}\nReturn JSON in this shape: {_PLAN_SHAPE}",
        )
        title = str(payload.get("title") or "Proposed plan")
        summary = str(payload.get("summary") or "Here is a proposed plan to review.")
        decisions = normalize_decisions(payload.get("decisions"), steps)
    return {
        "title": title,
        "summary": summary,
        "steps": steps,
        "decisions": decisions,
        "decision_point": default_decision_point(),
        "provider": getattr(provider, "name", "unknown"),
        "model": getattr(provider, "model", "unknown"),
        "live": not isinstance(provider, DeterministicProvider),
        "context": list(context),
        "latency_ms": round((time.perf_counter() - started) * 1000),
    }


def _with_user_decisions(before: str, after: str) -> str:
    """A model rewrite cannot drop a choice the user made; it can only restate it."""

    lines = after.splitlines()
    for line in before.splitlines():
        if not line.startswith(_DECISION_PREFIX) or "):" not in line:
            continue
        label = line.split("):", 1)[0] + "):"
        if not any(item.startswith(label) for item in lines):
            lines.append(line)
    return "\n".join(lines)


def revise_plan(
    provider: LLMProvider,
    *,
    request: str,
    steps: Sequence[Mapping[str, Any]],
    instruction: str,
    context: Sequence[str] = (),
    cell_keys: Sequence[str] | None = None,
) -> dict[str, Any]:
    """Propose a revised plan and its diff. The caller decides whether to apply it."""

    if isinstance(provider, DeterministicProvider):
        raise ProviderError("Chat revision needs a live model. Start Jupyter with Ollama configured.")
    current = normalize_steps([dict(step) for step in steps])
    visible = [{key: value for key, value in step.items() if key not in {"code", "reports_to"}} for step in current]
    payload, revised = _ask_for_plan(
        provider,
        f"Original request: {request}\nNotebook context: {json.dumps(list(context))}\n"
        f"Current plan: {json.dumps(visible)}\nRequested change: {instruction}\n"
        "Return the complete updated plan. Keep the id and wording of steps the change does not "
        "affect. Keep every 'User decision' line unless the requested change overrides it.\n"
        f"{_PLAN_RULES}\nReturn JSON in this shape: {_PLAN_SHAPE}",
    )
    previous = {step["id"]: step for step in current}
    for step in revised:
        if step["id"] in previous:
            step["purpose"] = _with_user_decisions(previous[step["id"]]["purpose"], step["purpose"])
    diff = diff_steps(current, revised)
    for step in revised:
        # Generated code stays valid only while the step's contract is unchanged.
        if step["id"] in previous and step["id"] not in diff["changed"]:
            step["code"] = previous[step["id"]]["code"]
        else:
            step["code"] = ""
    touched = {*diff["added"], *diff["changed"]}
    result = {
        "summary": str(payload.get("summary") or "Here is the proposed change."),
        "steps": revised,
        "diff": diff,
        # Only ask again about steps this revision actually touched.
        "decisions": [item for item in normalize_decisions(payload.get("decisions"), revised) if item["step_id"] in touched],
    }
    if cell_keys is not None:
        result["effects"] = plan_revision_effects(current, revised, cell_keys)
    return result


def _emit(payload: Mapping[str, Any]) -> None:
    print(json.dumps(payload), flush=True)


def _user_namespace() -> Mapping[str, Any]:
    from IPython import get_ipython

    shell = get_ipython()
    if shell is None:
        raise RuntimeError("No active IPython kernel is available")
    return shell.user_ns


def draft_plan_in_notebook(request_json: str) -> None:
    request = json.loads(request_json)
    _emit(draft_plan(build_provider(), request["request"], notebook_context(_user_namespace())))


def revise_plan_in_notebook(request_json: str) -> None:
    request = json.loads(request_json)
    _emit(revise_plan(
        build_provider(),
        request=request["request"],
        steps=request["steps"],
        instruction=request["instruction"],
        context=notebook_context(_user_namespace()),
        cell_keys=request.get("cell_keys"),
    ))


def plan_effects_in_notebook(request_json: str) -> None:
    request = json.loads(request_json)
    _emit(plan_revision_effects(
        normalize_steps(request["before"]),
        normalize_steps(request["after"]),
        request["cell_keys"],
    ))


def validate_plan_in_notebook(request_json: str) -> None:
    request = json.loads(request_json)
    steps = normalize_steps(request["steps"])
    errors = validate_steps(steps)
    if isinstance(build_provider(), DeterministicProvider):
        missing = [step["title"] or step["id"] for step in steps if not step["code"].strip()]
        if missing:
            errors.append(
                "Edited or new steps need a live model to write their code: " + ", ".join(missing) + "."
            )
    _emit({"valid": not errors, "errors": errors, "steps": steps})
