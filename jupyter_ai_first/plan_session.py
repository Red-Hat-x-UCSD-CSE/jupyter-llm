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
MAX_VARIANTS = 3
MAX_WORKFLOWS = 3
_DECISION_PREFIX = "User decision ("
_STEP_FIELDS = ("title", "purpose", "agent_role", "inputs", "outputs", "depends_on")
_IGNORED_NAMES = frozenset({"In", "Out", "get_ipython", "exit", "quit", "display"})

_PLAN_SHAPE = (
    '{"title": "short plan title", "summary": "one or two sentences for the user, saying which '
    'workflow to start with if unsure and why", '
    '"steps": [{"id": "inspect-data", "title": "Inspect the data", "purpose": "what this step '
    'does and why", "agent_role": "Data audit specialist", "depends_on": [], "inputs": ["data"], '
    '"outputs": ["df"]}, {"id": "clean-data", "title": "Handle missing ages", "purpose": "what '
    'this step does and why", "agent_role": "Data cleaning specialist", "depends_on": '
    '["inspect-data"], "inputs": ["df"], "outputs": ["clean_df"], "question": "How should missing '
    'ages be handled?", "variants": [{"id": "drop", "name": "Drop rows missing age", '
    '"description": "Simpler; loses those rows."}, {"id": "fill", "name": "Fill with the median", '
    '"description": "Keeps every row; may blur age effects."}]}], '
    '"workflows": [{"name": "Drop missing ages", "pitch": "Simplest; fewer rows.", "picks": '
    '{"inspect-data": "main", "clean-data": "drop"}}, {"name": "Fill missing ages", "pitch": '
    '"Keeps every row; ages are estimated.", "picks": {"inspect-data": "main", "clean-data": "fill"}}]}'
)
_PLAN_RULES = (
    "Rules: use the fewest small steps that satisfy the request, at most "
    f"{MAX_PLAN_STEPS}. Never write code. Use only notebook variables listed in the "
    "context or outputs of earlier steps. Never plan to download data or read files. "
    "Each depends_on entry must be the id of an earlier step. Inputs and outputs should "
    "be Python variable names when possible. Give a step a plain-language 'question' and 2 to "
    f"{MAX_VARIANTS} 'variants' only when a careful analyst could reasonably choose differently "
    "and the choice would materially change the results, such as handling missing values or "
    "outliers, or choosing groups to compare. Each variant's description states its trade-off "
    "in plain words. A step with no real alternative has no variants; its single variant id is "
    "'main'. Return 1 or 2 workflows; add a third only if it differs from both in such a choice. "
    "The first workflow is the one you recommend. Name each workflow after the variants it "
    "picks and write its pitch from those variants' descriptions, so name, pitch and picks agree; "
    "never copy the example's wording. "
    "Picks map every step id in the workflow to a variant id. Every step must appear in at "
    "least one workflow. Never offer alternatives for code style or routine choices."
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


def normalize_variants(step: Mapping[str, Any]) -> list[dict[str, str]]:
    """A step's named ways to do it; a step without alternatives has one, named after it."""

    variants: list[dict[str, str]] = []
    raw = step.get("variants")
    for item in raw if isinstance(raw, list) else []:
        if not isinstance(item, Mapping):
            continue
        name = str(item.get("name") or "").strip()
        variant_id = _slug(str(item.get("id") or "")) or _slug(name)
        if not name or not variant_id or any(v["id"] == variant_id for v in variants):
            continue
        variants.append({"id": variant_id, "name": name, "description": str(item.get("description") or "").strip()})
        if len(variants) == MAX_VARIANTS:
            break
    return variants or [{"id": "main", "name": str(step.get("title") or step.get("id") or "Step"), "description": ""}]


def normalize_workflows(raw: Any, steps: Sequence[Mapping[str, Any]]) -> list[dict[str, Any]]:
    """Keep workflows that name real steps; unknown variants default, missing dependencies join."""

    by_id = {str(step["id"]): step for step in steps}
    order = [str(step["id"]) for step in steps]
    variant_ids = {step_id: [v["id"] for v in step["variants"]] for step_id, step in by_id.items()}
    workflows: list[dict[str, Any]] = []
    seen: list[dict[str, str]] = []
    for item in raw if isinstance(raw, list) else []:
        if not isinstance(item, Mapping) or not isinstance(item.get("picks"), Mapping):
            continue
        picks: dict[str, str] = {}
        for step_id, variant_id in item["picks"].items():
            step_id = _slug(str(step_id))
            if step_id in by_id:
                variant_id = _slug(str(variant_id))
                picks[step_id] = variant_id if variant_id in variant_ids[step_id] else variant_ids[step_id][0]
        pending = list(picks)
        while pending:
            for dependency in by_id[pending.pop()].get("depends_on") or []:
                if dependency in by_id and dependency not in picks:
                    picks[dependency] = variant_ids[dependency][0]
                    pending.append(dependency)
        if not picks:
            continue
        picks = {step_id: picks[step_id] for step_id in order if step_id in picks}
        if picks in seen:
            continue
        seen.append(picks)
        workflows.append({
            "name": str(item.get("name") or "").strip() or f"Workflow {len(workflows) + 1}",
            "pitch": str(item.get("pitch") or "").strip(),
            "picks": picks,
        })
        if len(workflows) == MAX_WORKFLOWS:
            break
    return workflows or [{"name": "Workflow 1", "pitch": "", "picks": {step_id: variant_ids[step_id][0] for step_id in order}}]


def _with_variants(raw_steps: Any, steps: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """normalize_steps keeps only the contract; carry each raw step's question and variants over."""

    raws = raw_steps if isinstance(raw_steps, list) else []
    for index, step in enumerate(steps):
        raw = raws[index] if index < len(raws) and isinstance(raws[index], Mapping) else {}
        source = {**step, "variants": raw.get("variants", step.get("variants"))}
        step["question"] = str(raw.get("question") or step.get("question") or "").strip()
        step["variants"] = normalize_variants(source)
    return steps


def _label_from_picks(workflows: list[dict[str, Any]], steps: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Name each workflow from the variants it picks where the workflows differ.

    Small models often give a workflow the name and pitch of another one; a
    card that contradicts its own steps misleads, so the label is derived.
    """

    if len(workflows) < 2:
        return workflows
    by_id = {step["id"]: step for step in steps}
    differing = [step_id for step_id in by_id
                 if len({workflow["picks"].get(step_id) for workflow in workflows}) > 1]
    for workflow in workflows:
        chosen = [variant for step_id in differing if step_id in workflow["picks"]
                  for variant in by_id[step_id]["variants"] if variant["id"] == workflow["picks"][step_id]]
        chosen = [variant for variant in chosen if variant["id"] != "main"] or chosen
        if chosen:
            workflow["name"] = " + ".join(variant["name"] for variant in chosen)
            workflow["pitch"] = " ".join(variant["description"] for variant in chosen if variant["description"]) or workflow["pitch"]
    return workflows


def _with_new_steps(workflows: list[dict[str, Any]], steps: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """A revised step no workflow picks (usually a step just added) joins every workflow."""

    used = {step_id for workflow in workflows for step_id in workflow["picks"]}
    for step in steps:
        if step["id"] not in used:
            for workflow in workflows:
                workflow["picks"][step["id"]] = step["variants"][0]["id"]
    return workflows


def scripted_workflows(steps: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """The no-model fallback: one fixed alternative, enough for a demo."""

    split = next((step for step in steps if step["id"] == "split-data"), None)
    if split is None:
        return normalize_workflows([], steps)
    split["question"] = "How should the data be split?"
    split["variants"] = [
        {"id": "random", "name": "Random 80/20 split", "description": "Simple; class balance can shift."},
        {"id": "stratified", "name": "Stratified split", "description": "Keeps class balance in both sets."},
    ]
    base = {step["id"]: step["variants"][0]["id"] for step in steps}
    return normalize_workflows([
        {"name": "Quick baseline", "pitch": "Simplest split; fine for balanced data.", "picks": base},
        {"name": "Balanced split", "pitch": "Keeps class balance; better when one class is rare.", "picks": {**base, "split-data": "stratified"}},
    ], steps)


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
        steps = _with_variants([], normalize_steps([asdict(cell) for cell in workflow_for_request(request)]))
        workflows = scripted_workflows(steps)
        title, summary = "Scripted plan", "This plan is scripted because no live model is configured."
        if len(workflows) > 1:
            summary += " If you are unsure, start with the first workflow."
    else:
        payload, steps = _ask_for_plan(
            provider,
            f"User request: {request}\nNotebook context: {json.dumps(list(context))}\n"
            f"{_PLAN_RULES}\nReturn JSON in this shape: {_PLAN_SHAPE}",
        )
        steps = _with_variants(payload.get("steps"), steps)
        workflows = _label_from_picks(normalize_workflows(payload.get("workflows"), steps), steps)
        used = {step_id for workflow in workflows for step_id in workflow["picks"]}
        steps = [step for step in steps if step["id"] in used]
        title = str(payload.get("title") or "Proposed plan")
        summary = str(payload.get("summary") or "Here is a proposed plan to review.")
    return {
        "title": title,
        "summary": summary,
        "steps": steps,
        "workflows": workflows,
        # Workflows replace approach questions; old saved drafts may still carry decisions.
        "decisions": [],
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
    workflows: Sequence[Mapping[str, Any]] = (),
) -> dict[str, Any]:
    """Propose a revised plan and its diff. The caller decides whether to apply it."""

    if isinstance(provider, DeterministicProvider):
        raise ProviderError("Chat revision needs a live model. Start Jupyter with Ollama configured.")
    current = normalize_steps([dict(step) for step in steps])
    visible = [{key: value for key, value in step.items() if key not in {"code", "reports_to"}} for step in current]
    for shown, original in zip(visible, steps):
        if isinstance(original, Mapping) and original.get("variants"):
            shown["variants"], shown["question"] = original.get("variants"), original.get("question", "")
    payload, revised = _ask_for_plan(
        provider,
        f"Original request: {request}\nNotebook context: {json.dumps(list(context))}\n"
        f"Current plan: {json.dumps(visible)}\nCurrent workflows: {json.dumps(list(workflows))}\n"
        f"Requested change: {instruction}\n"
        "Return the complete updated plan. Keep the id and wording of steps the change does not "
        "affect. Keep every 'User decision' line unless the requested change overrides it.\n"
        f"{_PLAN_RULES}\nReturn JSON in this shape: {_PLAN_SHAPE}",
    )
    previous = {step["id"]: step for step in current}
    for step in revised:
        if step["id"] in previous:
            step["purpose"] = _with_user_decisions(previous[step["id"]]["purpose"], step["purpose"])
    revised = _with_variants(payload.get("steps"), revised)
    # Small models often return a step without the variants they were shown;
    # keep the previous ones rather than collapsing the step to one way.
    spoke = {str(raw.get("id")) for raw in payload.get("steps") or [] if isinstance(raw, Mapping) and raw.get("variants")}
    before = {str(step.get("id")): step for step in steps if isinstance(step, Mapping)}
    for step in revised:
        old = before.get(step["id"])
        if old and old.get("variants") and step["id"] not in spoke:
            step["variants"] = normalize_variants({**step, "variants": old["variants"]})
            step["question"] = step["question"] or str(old.get("question") or "")
    diff = diff_steps(current, revised)
    for step in revised:
        # Generated code stays valid only while the step's contract is unchanged.
        if step["id"] in previous and step["id"] not in diff["changed"]:
            step["code"] = previous[step["id"]]["code"]
        else:
            step["code"] = ""
    result = {
        "summary": str(payload.get("summary") or "Here is the proposed change."),
        "steps": revised,
        "diff": diff,
        "workflows": _label_from_picks(_with_new_steps(normalize_workflows(payload.get("workflows") or list(workflows), revised), revised), revised),
        "decisions": [],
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
        workflows=request.get("workflows") or (),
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
