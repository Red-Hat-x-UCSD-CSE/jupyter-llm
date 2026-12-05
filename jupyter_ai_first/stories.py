"""Stories: one notebook plan, explored as steps with named variants.

A step is one part of the plan (its contract: title, purpose, inputs, ...).
A variant is one way to do a step: a name and code that never changes once
written. A story picks one variant for each of its own steps. The story the
user is on changes when they change it; other stories never do.

The store is plain JSON kept in notebook metadata (``aif_stories``). Every
operation takes a store and returns a new one; nothing here runs code.
Kernel variables are not stored, so switching stories restores code and the
user reruns cells to rebuild results.
"""

from __future__ import annotations

import copy
import json
import re
from datetime import datetime, timezone
from typing import Any, Mapping, Sequence

from .plan_session import normalize_steps

SCHEMA_VERSION = 3
MAX_STORE_BYTES = 4 * 1024 * 1024
MAX_VARIANTS_PER_STEP = 26
MAX_STORIES = 20
MAX_UNDO = 20
MAX_OUTPUT_CHARS = 300
MAX_NAME_CHARS = 60
CONTRACT_FIELDS = ("id", "title", "purpose", "agent_role", "inputs", "outputs", "depends_on")
_STATE_KEYS = ("steps", "stories", "story_order", "active", "next_story", "request", "title")


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def empty_store() -> dict[str, Any]:
    return {
        "schema": SCHEMA_VERSION,
        "steps": {},
        "stories": {},
        "story_order": [],
        "active": None,
        "next_story": 1,
        "request": "",
        "title": "",
        "undo": [],
    }


def validate_store(store: Any) -> dict[str, Any]:
    """Return a private copy of a stored store, or raise if it is unsafe to use."""

    if store is None:
        return empty_store()
    if not isinstance(store, Mapping) or store.get("schema") != SCHEMA_VERSION:
        raise ValueError("The saved workflows have an unsupported format")
    copied = copy.deepcopy(dict(store))
    for key, default in empty_store().items():
        copied.setdefault(key, copy.deepcopy(default))
    steps, stories = copied["steps"], copied["stories"]
    if not isinstance(steps, dict) or not isinstance(stories, dict):
        raise ValueError("The saved workflows are missing their steps or workflows")
    if sorted(copied["story_order"]) != sorted(stories):
        raise ValueError("The saved workflow list does not match the workflows")
    active = copied["active"]
    if (active is None) != (not stories) or (active is not None and active not in stories):
        raise ValueError("The saved workflows have an invalid current workflow")
    for step_id, step in steps.items():
        if sorted(step.get("order") or []) != sorted(step.get("variants") or {}):
            raise ValueError(f"Step {step_id} has an inconsistent variant list")
    for story_id, story in stories.items():
        for step_id in story.get("steps") or []:
            if step_id not in steps:
                raise ValueError(f"{story_id} uses an unknown step {step_id!r}")
            if story.get("picks", {}).get(step_id) not in steps[step_id]["variants"]:
                raise ValueError(f"{story_id} picks a missing variant for {step_id!r}")
        story.setdefault("outputs", {})
    return copied


def normalize_snapshot(snapshot: Mapping[str, Any]) -> dict[str, Any]:
    plan = snapshot.get("plan") or {}
    cells: list[dict[str, Any]] = []
    keys: set[str] = set()
    for raw in snapshot.get("cells") or []:
        key = str(raw.get("key") or "")
        if not key or key in keys:
            raise ValueError(f"Generated cell key {key!r} is missing or repeated")
        keys.add(key)
        cells.append({
            "key": key,
            "title": str(raw.get("title") or key),
            "code": str(raw.get("code") or ""),
            "aif": dict(raw.get("aif") or {}),
            "output": str(raw.get("output") or "")[:MAX_OUTPUT_CHARS],
        })
    return {
        "plan": {
            "request": str(plan.get("request") or ""),
            "title": str(plan.get("title") or ""),
            "steps": normalize_steps(list(plan.get("steps") or [])),
        },
        "cells": cells,
    }


def _contract(step: Mapping[str, Any]) -> dict[str, Any]:
    return {field: copy.deepcopy(step.get(field)) for field in CONTRACT_FIELDS if field in step}


def _state(store: Mapping[str, Any]) -> dict[str, Any]:
    return copy.deepcopy({key: store[key] for key in _STATE_KEYS})


def _check_size(store: dict[str, Any]) -> None:
    while len(json.dumps(store).encode()) > MAX_STORE_BYTES:
        if not store["undo"]:
            raise ValueError("The workflows are too large to save in this notebook")
        store["undo"].pop(0)


def _push_undo(store: dict[str, Any], label: str, prior: Mapping[str, Any]) -> None:
    store["undo"].append({"label": label, "state": copy.deepcopy(dict(prior))})
    del store["undo"][:-MAX_UNDO]
    _check_size(store)


def _new_step(store: dict[str, Any], contract: Mapping[str, Any], aif: Mapping[str, Any] | None = None) -> None:
    step_id = str(contract["id"])
    store["steps"][step_id] = {"contract": _contract(contract), "aif": dict(aif or {}), "variants": {}, "order": [], "next_id": 1}


def _unique_name(step: Mapping[str, Any], name: str) -> str:
    base = name.strip() or "Variant"
    taken = {variant["name"] for variant in step["variants"].values()}
    candidate, number = base, 2
    while candidate in taken:
        candidate = f"{base} {number}"
        number += 1
    return candidate


def _new_variant(
    store: dict[str, Any], step_id: str, name: str, description: str, code: str | None, source: str,
    built_on: Mapping[str, str] | None = None,
) -> str:
    step = store["steps"][step_id]
    if len(step["order"]) >= MAX_VARIANTS_PER_STEP:
        raise ValueError(f"{_title(store, step_id)} already has {MAX_VARIANTS_PER_STEP} variants")
    variant_id = f"v{step['next_id']}"
    step["next_id"] += 1
    step["order"].append(variant_id)
    step["variants"][variant_id] = {
        "name": _unique_name(step, name),
        "description": description,
        "code": code,
        "source": source,
        "built_on": dict(built_on or {}),
        "created_at": _now(),
    }
    return variant_id


def _title(store: Mapping[str, Any], step_id: str) -> str:
    step = store["steps"].get(step_id) or {}
    return str((step.get("contract") or {}).get("title") or step_id)


def _built_on(store: Mapping[str, Any], story: Mapping[str, Any], step_id: str) -> dict[str, str]:
    """The variants this step's inputs use in a story right now."""

    depends = (store["steps"][step_id]["contract"].get("depends_on") or [])
    return {dep: story["picks"][dep] for dep in depends if dep in story["picks"]}


def _start_workflows(
    old: dict[str, Any], snap: dict[str, Any], pool: Sequence[Mapping[str, Any]], workflows: Sequence[Mapping[str, Any]], chosen: int,
) -> dict[str, Any]:
    """One workflow per planner workflow over a shared pool of steps; only ``chosen`` is built."""

    new = empty_store()
    new["undo"] = old["undo"]
    new["request"], new["title"] = snap["plan"]["request"], snap["plan"]["title"]
    contracts = normalize_steps([dict(step) for step in pool])
    ids: dict[str, dict[str, str]] = {}
    for contract, raw in zip(contracts, pool):
        step_id = contract["id"]
        _new_step(new, contract)
        new["steps"][step_id]["question"] = str(raw.get("question") or "")
        ids[step_id] = {}
        for variant in raw.get("variants") or [{"id": "main", "name": contract.get("title") or step_id}]:
            ids[step_id][str(variant["id"])] = _new_variant(new, step_id, str(variant.get("name") or step_id), str(variant.get("description") or ""), None, "planner")
    chosen = chosen if 0 <= chosen < len(workflows) else 0
    for index, workflow in enumerate(workflows):
        story_id = f"W{index + 1}"
        picks = workflow.get("picks") or {}
        story = {"id": story_id, "name": str(workflow.get("name") or f"Workflow {index + 1}"), "pitch": str(workflow.get("pitch") or ""),
                 "steps": [], "picks": {}, "built": index == chosen, "outputs": {}}
        for contract in contracts:
            step_id = contract["id"]
            if step_id in picks:
                story["steps"].append(step_id)
                story["picks"][step_id] = ids[step_id].get(str(picks[step_id])) or new["steps"][step_id]["order"][0]
        new["stories"][story_id] = story
        new["story_order"].append(story_id)
    new["active"] = f"W{chosen + 1}"
    new["next_story"] = len(workflows) + 1
    if old["stories"]:
        _push_undo(new, "New plan", _state(old))
    _check_size(new)
    return new


def start(
    store: Any, snapshot: Mapping[str, Any], pool: Sequence[Mapping[str, Any]] | None = None,
    workflows: Sequence[Mapping[str, Any]] | None = None, chosen: int = 0,
) -> dict[str, Any]:
    """Begin a new plan: one built story whose variants are the plan's steps, or one per planner workflow."""

    old = validate_store(store)
    snap = normalize_snapshot(snapshot)
    if workflows and pool:
        return _start_workflows(old, snap, pool, workflows, chosen)
    new = empty_store()
    new["undo"] = old["undo"]
    new["request"], new["title"] = snap["plan"]["request"], snap["plan"]["title"]
    cells = {cell["key"]: cell for cell in snap["cells"]}
    contracts = list(snap["plan"]["steps"])
    planned = {step["id"] for step in contracts}
    contracts += [{"id": key, "title": cell["title"]} for key, cell in cells.items() if key not in planned]
    story = {"id": "W1", "name": snap["plan"]["title"] or "Workflow 1", "pitch": "", "steps": [], "picks": {}, "built": True, "outputs": {}}
    for contract in contracts:
        step_id = contract["id"]
        cell = cells.get(step_id)
        _new_step(new, contract, cell["aif"] if cell else None)
        story["steps"].append(step_id)
        story["picks"][step_id] = _new_variant(new, step_id, contract.get("title") or step_id, "", cell["code"] if cell else None, "planner")
        if cell:
            story["outputs"][step_id] = cell["output"]
    for step_id in story["steps"]:
        variant = new["steps"][step_id]["variants"][story["picks"][step_id]]
        if variant["code"] is not None:
            variant["built_on"] = _built_on(new, story, step_id)
    new["stories"]["W1"] = story
    new["story_order"] = ["W1"]
    new["active"] = "W1"
    new["next_story"] = 2
    if old["stories"]:
        _push_undo(new, "New plan", _state(old))
    _check_size(new)
    return new


def _without_outputs(state: Mapping[str, Any]) -> dict[str, Any]:
    trimmed = copy.deepcopy(dict(state))
    for story in trimmed["stories"].values():
        story.pop("outputs", None)
    # Cell metadata refreshes are bookkeeping, not a change the user made.
    for step in trimmed["steps"].values():
        step.pop("aif", None)
    return trimmed


def _picked_elsewhere(store: Mapping[str, Any], story_id: str, step_id: str, variant_id: str) -> bool:
    return any(
        other_id != story_id and other.get("picks", {}).get(step_id) == variant_id
        for other_id, other in store["stories"].items()
    )


def _sync_into(store: dict[str, Any], snap: Mapping[str, Any]) -> None:
    """Make the current story match the notebook. Changed code becomes a new variant."""

    story = store["stories"][store["active"]]
    cells = {cell["key"]: cell for cell in snap["cells"]}
    contracts = {step["id"]: step for step in snap["plan"]["steps"]}
    wanted = list(contracts) + [key for key in cells if key not in contracts]
    for step_id in wanted:
        contract = contracts.get(step_id) or {"id": step_id, "title": cells[step_id]["title"]}
        if step_id not in store["steps"]:
            _new_step(store, contract)
        elif step_id in contracts:
            store["steps"][step_id]["contract"] = _contract(contract)
        if step_id not in story["picks"]:
            story["picks"][step_id] = _new_variant(store, step_id, contract.get("title") or step_id, "", None, "planner")
    story["steps"] = wanted
    story["picks"] = {step_id: story["picks"][step_id] for step_id in wanted}
    story["outputs"] = {step_id: text for step_id, text in story["outputs"].items() if step_id in wanted}
    for step_id in wanted:
        cell = cells.get(step_id)
        if cell is None:
            continue
        step = store["steps"][step_id]
        if cell["aif"]:
            step["aif"] = dict(cell["aif"])
        variant_id = story["picks"][step_id]
        variant = step["variants"][variant_id]
        story["outputs"][step_id] = cell["output"]
        if variant["code"] == cell["code"]:
            continue
        if variant["code"] is None:
            variant["code"] = cell["code"]
        elif (variant.get("source") == "edit" or variant.get("open_edit")) and not _picked_elsewhere(store, story["id"], step_id, variant_id):
            # Fork only when needed: the user's own edit, used by no other
            # workflow, changes in place. Planner/AI code and shared variants
            # are kept, and the edit becomes a new variant.
            variant["code"] = cell["code"]
        else:
            base = re.sub(r" \(edited\)( \d+)?$", "", variant["name"])
            story["picks"][step_id] = _new_variant(store, step_id, f"{base} (edited)", f"Based on {variant['name']}", cell["code"], "edit")
            story["pitch"] = ""
            variant = step["variants"][story["picks"][step_id]]
            variant["open_edit"] = True
        variant["built_on"] = _built_on(store, story, step_id)
    store["request"] = snap["plan"]["request"] or store["request"]
    store["title"] = snap["plan"]["title"] or store["title"]


def sync(store: Any, snapshot: Mapping[str, Any], label: str) -> dict[str, Any]:
    """Record the notebook into the current story; undoable when it changed anything."""

    updated = validate_store(store)
    if updated["active"] is None:
        return start(updated, snapshot)
    prior = _state(updated)
    _sync_into(updated, normalize_snapshot(snapshot))
    if _without_outputs(_state(updated)) != _without_outputs(prior):
        _push_undo(updated, label or "Updated cells", prior)
    _check_size(updated)
    return updated


def _variant_name(store: Mapping[str, Any], step_id: str, variant_id: str) -> str:
    variant = store["steps"].get(step_id, {}).get("variants", {}).get(variant_id)
    return variant["name"] if variant else variant_id


def warning_sources(store: Any) -> dict[str, list[dict[str, str]]]:
    """Steps in the current story written against a different upstream variant."""

    checked = validate_store(store)
    story = checked["stories"].get(checked["active"] or "")
    if not story:
        return {}
    from .planner_review import analyze_cell, _same_program

    picks = story["picks"]
    sources: dict[str, list[dict[str, str]]] = {}
    for step_id in story["steps"]:
        variant = checked["steps"][step_id]["variants"][picks[step_id]]
        for dep, built in (variant.get("built_on") or {}).items():
            if dep in picks and picks[dep] != built:
                # Only warn when the change can reach this step: not for comment
                # or formatting edits, nor for values this step does not read.
                old_code = checked["steps"][dep]["variants"].get(built, {}).get("code")
                new_code = checked["steps"][dep]["variants"][picks[dep]].get("code")
                if old_code is not None and new_code is not None and variant.get("code") is not None:
                    if _same_program(old_code, new_code):
                        continue
                    before, after, reader = analyze_cell(old_code), analyze_cell(new_code), analyze_cell(variant["code"])
                    if before.analyzable and after.analyzable and reader.analyzable and not (reader.reads & (before.writes | after.writes)):
                        continue
                sources.setdefault(step_id, []).append({
                    "upstream": dep,
                    "built": _variant_name(checked, dep, built),
                    "now": _variant_name(checked, dep, picks[dep]),
                    "built_id": built,
                    "now_id": picks[dep],
                })
    return sources


def story_snapshot(store: Any, story_id: str) -> dict[str, Any]:
    """A story as the notebook should show it: its plan and its written cells."""

    checked = validate_store(store)
    story = checked["stories"][story_id]
    steps, cells = [], []
    for step_id in story["steps"]:
        step = checked["steps"][step_id]
        steps.append(copy.deepcopy(step["contract"]))
        variant = step["variants"][story["picks"][step_id]]
        if variant["code"] is None:
            continue
        cells.append({
            "key": step_id,
            "title": _title(checked, step_id),
            "code": variant["code"],
            "aif": {**step["contract"], **step.get("aif", {})},
            "output": story["outputs"].get(step_id, ""),
        })
    return {"plan": {"request": checked["request"], "title": checked["title"], "steps": steps, "decision_point": {}, "decisions": []}, "cells": cells}


def view(store: Any) -> dict[str, Any]:
    """Everything the notebook UI shows, plus the store to save."""

    checked = validate_store(store)
    story = checked["stories"].get(checked["active"] or "")
    sources = warning_sources(checked)
    return {
        "store": checked,
        "active": checked["active"],
        "stories": [
            {
                "id": story_id,
                "name": item["name"],
                "pitch": item.get("pitch", ""),
                "built": item["built"],
                "path": " → ".join(_variant_name(checked, step_id, item["picks"][step_id]) for step_id in item["steps"]),
                "step_count": len(item["steps"]),
                # Only the final step's output is the workflow's result.
                "last_output": item["outputs"].get(item["steps"][-1], "") if item["steps"] else "",
            }
            for story_id in checked["story_order"]
            for item in [checked["stories"][story_id]]
        ],
        "steps": {
            step_id: {
                "title": _title(checked, step_id),
                "order": list(step["order"]),
                "variants": {
                    variant_id: {
                        "name": variant["name"],
                        "description": variant["description"],
                        "source": variant["source"],
                        "has_code": variant["code"] is not None,
                        "used_in": [other for other in checked["story_order"] if checked["stories"][other]["picks"].get(step_id) == variant_id],
                    }
                    for variant_id, variant in step["variants"].items()
                },
            }
            for step_id, step in checked["steps"].items()
        },
        "picks": dict(story["picks"]) if story else {},
        "story_steps": list(story["steps"]) if story else [],
        "warnings": {
            step_id: [f"Written for {_title(checked, row['upstream'])}: {row['built']}, now using {row['now']}" for row in rows]
            for step_id, rows in sources.items()
        },
        "warning_sources": sources,
        "undo_label": checked["undo"][-1]["label"] if checked["undo"] else None,
    }


def _close_edits(store: dict[str, Any], step_id: str | None = None) -> None:
    """An edit stays open (changeable in place) only until the user moves on."""

    for key, step in store["steps"].items():
        if step_id is None or key == step_id:
            for variant in step["variants"].values():
                variant.pop("open_edit", None)


def _active_story(store: dict[str, Any]) -> dict[str, Any]:
    if store["active"] is None:
        raise ValueError("There is no workflow yet")
    return store["stories"][store["active"]]


def _variant(store: Mapping[str, Any], step_id: str, variant_id: str) -> dict[str, Any]:
    variant = store["steps"].get(step_id, {}).get("variants", {}).get(variant_id)
    if variant is None:
        raise KeyError(f"Step {step_id!r} has no variant {variant_id!r}")
    return variant


def pick(store: Any, step_id: str, variant_id: str) -> dict[str, Any]:
    """Use another variant for one step of the current story."""

    updated = validate_store(store)
    variant = _variant(updated, step_id, variant_id)
    story = _active_story(updated)
    if step_id not in story["steps"]:
        raise KeyError(f"{story['id']} has no step {step_id!r}")
    if story["picks"][step_id] == variant_id:
        return updated
    prior = _state(updated)
    story["picks"][step_id] = variant_id
    story["outputs"].pop(step_id, None)
    # The planner's pitch described the original picks; it no longer fits.
    story["pitch"] = ""
    _close_edits(updated, step_id)
    _push_undo(updated, f"{_title(updated, step_id)} → {variant['name']}", prior)
    return updated


def add_variant(
    store: Any, step_id: str, name: str, description: str, code: str | None, source: str, select: bool = True,
) -> tuple[dict[str, Any], str]:
    """Add another way to do a step. It is picked in the current story unless ``select`` is false."""

    updated = validate_store(store)
    if step_id not in updated["steps"]:
        raise KeyError(f"Unknown step {step_id!r}")
    story = _active_story(updated)
    prior = _state(updated)
    variant_id = _new_variant(updated, step_id, name, description, code, source, _built_on(updated, story, step_id))
    variant = updated["steps"][step_id]["variants"][variant_id]
    if select and step_id in story["steps"]:
        story["picks"][step_id] = variant_id
        story["outputs"].pop(step_id, None)
        story["pitch"] = ""
        label = f"{_title(updated, step_id)} → {variant['name']}"
    else:
        label = f"Added {variant['name']} to {_title(updated, step_id)}"
    _push_undo(updated, label, prior)
    return updated, variant_id


def remove_variant(store: Any, step_id: str, variant_id: str) -> dict[str, Any]:
    """Drop a variant no story uses. Its id is never given to another variant."""

    updated = validate_store(store)
    variant = _variant(updated, step_id, variant_id)
    users = [story_id for story_id, story in updated["stories"].items() if story["picks"].get(step_id) == variant_id]
    if users:
        raise ValueError(f"{variant['name']} is used by {', '.join(users)}; pick another variant there first")
    step = updated["steps"][step_id]
    if len(step["order"]) <= 1:
        raise ValueError(f"{variant['name']} is the only variant of {_title(updated, step_id)}")
    prior = _state(updated)
    step["order"].remove(variant_id)
    del step["variants"][variant_id]
    _push_undo(updated, f"Removed {variant['name']}", prior)
    return updated


def save_as_new(store: Any, name: str | None = None) -> dict[str, Any]:
    """Copy the current story and switch to the copy; the original stays as it was."""

    updated = validate_store(store)
    source = _active_story(updated)
    if len(updated["stories"]) >= MAX_STORIES:
        raise ValueError(f"A notebook can have at most {MAX_STORIES} workflows")
    # The first copy is how an experiment starts; a copy of a workflow that
    # already has a twin would only pile up identical workflows.
    twin = next((other for other in updated["story_order"] if other != source["id"]
                 and updated["stories"][other]["steps"] == source["steps"]
                 and updated["stories"][other]["picks"] == source["picks"]), None)
    if twin is not None:
        raise ValueError(f"{source['id']} is the same as {twin}. Change a step first, or switch to {twin}")
    prior = _state(updated)
    story_id = f"W{updated['next_story']}"
    updated["next_story"] += 1
    given = (name or "").strip()
    updated["stories"][story_id] = {
        **copy.deepcopy(source), "id": story_id, "name": given or f"Copy of {source['id']}",
        # What it was copied from, so its name can say how it differs ("W2 + Sort names").
        "copy_of": {"id": source["id"], "steps": list(source["steps"]), "picks": dict(source["picks"])},
        # A name the user gives (here or by renaming) is never replaced.
        "auto_name": not given,
    }
    updated["story_order"].append(story_id)
    updated["active"] = story_id
    _close_edits(updated)
    _push_undo(updated, f"Saved {story_id}", prior)
    return updated


def auto_name(store: Mapping[str, Any], story: Mapping[str, Any]) -> str | None:
    """A copy's name from how it differs from what it was copied from, e.g. "W2 + Sort names".

    None for a workflow that is not an unrenamed copy.
    """

    base = story.get("copy_of")
    if not story.get("auto_name") or not isinstance(base, Mapping):
        return None
    base_steps, base_picks = list(base.get("steps") or []), dict(base.get("picks") or {})
    parts: list[str] = []
    for step_id in story["steps"]:
        if step_id not in base_steps:
            parts.append(_title(store, step_id))
        elif story["picks"][step_id] != base_picks.get(step_id):
            parts.append(store["steps"][step_id]["variants"][story["picks"][step_id]]["name"])
    parts += [f"no {_title(store, step_id)}" for step_id in base_steps if step_id not in story["steps"] and step_id in store["steps"]]
    return f"{base['id']} + {', '.join(parts)}" if parts else f"Copy of {base['id']}"


def _refresh_auto_names(store: dict[str, Any]) -> None:
    """Keep unrenamed copies named after how they differ; names stay unique."""

    for story_id in store["story_order"]:
        story = store["stories"][story_id]
        name = auto_name(store, story)
        if name is None:
            continue
        name = name[:MAX_NAME_CHARS].rstrip()
        taken = {other["name"].lower() for other_id, other in store["stories"].items() if other_id != story_id}
        candidate, count = name, 2
        while candidate.lower() in taken:
            suffix = f" ({count})"
            candidate = name[:MAX_NAME_CHARS - len(suffix)].rstrip() + suffix
            count += 1
        story["name"] = candidate


def rename_story(store: Any, story_id: str, name: str) -> dict[str, Any]:
    updated = validate_store(store)
    if story_id not in updated["stories"]:
        raise KeyError(f"Unknown workflow {story_id!r}")
    clean = " ".join(name.split())[:MAX_NAME_CHARS].rstrip()
    if not clean:
        raise ValueError("A workflow needs a name")
    if clean == updated["stories"][story_id]["name"]:
        return updated
    taken = next((other for other, item in updated["stories"].items() if other != story_id and item["name"].lower() == clean.lower()), None)
    if taken:
        raise ValueError(f"{taken} is already called {clean!r}. Pick a different name")
    prior = _state(updated)
    updated["stories"][story_id]["name"] = clean
    updated["stories"][story_id]["auto_name"] = False
    _push_undo(updated, f"Renamed {story_id}", prior)
    return updated


def switch(store: Any, story_id: str, snapshot: Mapping[str, Any]) -> dict[str, Any]:
    """Go to another story. Unsaved edits stay with the story being left."""

    updated = validate_store(store)
    if story_id not in updated["stories"]:
        raise KeyError(f"Unknown workflow {story_id!r}")
    if updated["active"] == story_id:
        return updated
    if updated["active"] is not None:
        updated = sync(updated, snapshot, f"Your edits in {updated['active']}")
    # Switching is undoable on its own, so Undo never reverts the story just left.
    prior = _state(updated)
    updated["active"] = story_id
    _close_edits(updated)
    _push_undo(updated, f"Switched to {story_id}", prior)
    return updated


def add_step(store: Any, step_id: str) -> dict[str, Any]:
    """Add a step another story has, with the steps it needs, to the current story."""

    updated = validate_store(store)
    if step_id not in updated["steps"]:
        raise KeyError(f"Unknown step {step_id!r}")
    story = _active_story(updated)
    if step_id in story["steps"]:
        raise ValueError(f"{story['id']} already has {_title(updated, step_id)}")
    prior = _state(updated)

    def include(target: str, seen: frozenset[str]) -> None:
        if target in story["steps"] or target in seen:
            return
        for dep in updated["steps"][target]["contract"].get("depends_on") or []:
            if dep in updated["steps"]:
                include(dep, seen | {target})
        owner = next((other for other in updated["stories"].values() if target in other["picks"]), None)
        story["steps"].append(target)
        story["picks"][target] = owner["picks"][target] if owner else updated["steps"][target]["order"][0]

    include(step_id, frozenset())
    _push_undo(updated, f"Added {_title(updated, step_id)}", prior)
    return updated


def undo(store: Any) -> dict[str, Any]:
    updated = validate_store(store)
    if not updated["undo"]:
        raise ValueError("Nothing to undo")
    entry = updated["undo"].pop()
    updated.update(copy.deepcopy(entry["state"]))
    return validate_store(updated)


def write_missing(
    store: Any, codes: Mapping[str, str], story_id: str | None = None, variants: Mapping[str, str] | None = None,
    other_story: bool = False,
) -> dict[str, Any]:
    """Write code into the current workflow's variants that have none yet; never overwrite code.

    A build takes minutes. story_id and variants say what it was written for;
    code is not written into a different workflow or a variant picked since.
    With other_story, code goes into story_id even when another workflow is
    open (Compare writes a suggested workflow without switching to it).
    """

    updated = validate_store(store)
    if other_story:
        if story_id not in updated["stories"]:
            raise ValueError(f"There is no workflow {story_id}")
        story = updated["stories"][story_id]
    else:
        story = _active_story(updated)
    if story_id is not None and story["id"] != story_id:
        raise ValueError(f"{story['id']} is open now, but the cells were written for {story_id}. Nothing was saved; switch back and Build again.")
    prior = _state(updated)
    wrote = False
    for step_id in story["steps"]:
        if variants is not None and variants.get(step_id) != story["picks"][step_id]:
            continue
        variant = updated["steps"][step_id]["variants"][story["picks"][step_id]]
        if variant["code"] is None and step_id in codes:
            variant["code"] = str(codes[step_id])
            wrote = True
    if not wrote:
        return updated
    for step_id in story["steps"]:
        variant = updated["steps"][step_id]["variants"][story["picks"][step_id]]
        if variant["code"] is not None:
            variant["built_on"] = _built_on(updated, story, step_id)
    story["built"] = all(updated["steps"][step_id]["variants"][story["picks"][step_id]]["code"] is not None for step_id in story["steps"])
    _push_undo(updated, f"Wrote {story['id']}'s code" if other_story and story["id"] != updated["active"] else f"Built {story['id']}", prior)
    return updated


def checkout_operations(current_cells: Any, target_cells: Any) -> dict[str, Any]:
    """Describe how to make the generated cells match a target story."""

    current = {str(cell["key"]): str(cell.get("code") or "") for cell in current_cells}
    current_aif = {str(cell["key"]): cell.get("aif") for cell in current_cells}
    target_keys = [str(cell["key"]) for cell in target_cells]
    wanted = set(target_keys)
    return {
        "delete": [key for key in current if key not in wanted],
        "update": [
            {"key": str(cell["key"]), "code": str(cell.get("code") or "")}
            for cell in target_cells
            if str(cell["key"]) in current and current[str(cell["key"])] != str(cell.get("code") or "")
        ],
        "insert": [
            {"key": str(cell["key"]), "code": str(cell.get("code") or ""), "aif": dict(cell.get("aif") or {})}
            for cell in target_cells
            if str(cell["key"]) not in current
        ],
        # A step's contract can change while its code stays the same.
        "relabel": [
            {"key": str(cell["key"]), "aif": dict(cell["aif"])}
            for cell in target_cells
            if str(cell["key"]) in current and cell.get("aif") and current_aif[str(cell["key"])] not in (None, cell["aif"])
        ],
        "order": target_keys,
    }


def migrate_version_tree(tree: Mapping[str, Any]) -> dict[str, Any]:
    """Turn an old version tree into stories: its current version becomes W1.

    Each step's lettered approaches become named variants in their old order.
    Branch history is not kept, as schema 1 history was not kept before it.
    """

    if not isinstance(tree, Mapping) or tree.get("schema") != 2 or not tree.get("active_id"):
        return empty_store()
    version = tree["versions"][tree["active_id"]]
    plan = version.get("plan") or {}
    store = empty_store()
    store["request"], store["title"] = str(plan.get("request") or ""), str(plan.get("title") or "")
    cells = {cell["key"]: cell for cell in version.get("cells") or []}
    contracts = normalize_steps(list(plan.get("steps") or []))
    planned = {step["id"] for step in contracts}
    contracts += [{"id": key, "title": cell.get("title") or key} for key, cell in cells.items() if key not in planned]
    choices = version.get("choices") or {}
    story = {"id": "W1", "name": store["title"] or "Workflow 1", "pitch": "", "steps": [], "picks": {}, "built": True, "outputs": {}}
    for contract in contracts:
        step_id = contract["id"]
        title = contract.get("title") or step_id
        cell = cells.get(step_id)
        _new_step(store, contract, cell.get("aif") if cell else None)
        alts = (tree.get("alternatives") or {}).get(step_id) or {"order": [], "items": {}}
        letters: dict[str, str] = {}
        for letter in alts["order"]:
            item = alts["items"][letter]
            name = str(item.get("label") or "").strip() or title
            if name in {v["name"] for v in store["steps"][step_id]["variants"].values()}:
                name = f"{name} ({letter})"
            letters[letter] = _new_variant(store, step_id, name, "", item.get("code"), "migrated", item.get("built_on"))
        picked = letters.get(choices.get(step_id, ""))
        if picked is None:
            picked = _new_variant(store, step_id, title, "", cell["code"] if cell else None, "migrated")
        variant = store["steps"][step_id]["variants"][picked]
        if cell and variant["code"] != cell["code"]:
            picked = _new_variant(store, step_id, f"{variant['name']} (edited)", f"Based on {variant['name']}", cell["code"], "edit")
        story["steps"].append(step_id)
        story["picks"][step_id] = picked
        if cell:
            story["outputs"][step_id] = str(cell.get("output") or "")[:MAX_OUTPUT_CHARS]
    # Old built_on values name letters; translate them to the new variant ids.
    for step_id in story["steps"]:
        for variant in store["steps"][step_id]["variants"].values():
            variant["built_on"] = {}
        variant = store["steps"][step_id]["variants"][story["picks"][step_id]]
        if variant["code"] is not None:
            variant["built_on"] = _built_on(store, story, step_id)
    store["stories"]["W1"] = story
    store["story_order"] = ["W1"]
    store["active"] = "W1"
    store["next_story"] = 2
    store["migrated"] = True
    _check_size(store)
    return store


_OLD_ID_TEXT = re.compile(r'"V(\d+)"|\b(Copy of|Saved|Switched to|Renamed|edits in) V(\d+)\b')


def _rename_old_ids(raw: Any) -> Any:
    """Stores saved before workflows were named W1, W2… used V1, V2…: rename them."""

    if not isinstance(raw, Mapping) or not any(str(key).startswith("V") for key in raw.get("stories") or {}):
        return raw
    text = _OLD_ID_TEXT.sub(lambda m: f'"W{m.group(1)}"' if m.group(1) else f"{m.group(2)} W{m.group(3)}", json.dumps(raw))
    return json.loads(text)


def apply_operation(request: Mapping[str, Any]) -> dict[str, Any]:
    """Run one stories operation and return what the notebook UI needs."""

    operation = request.get("operation")
    raw = request.get("store")
    if raw is None and request.get("old_tree") is not None:
        raw = migrate_version_tree(request["old_tree"])
    store = validate_store(_rename_old_ids(raw))
    migrated = bool(store.pop("migrated", False))
    snapshot = request.get("snapshot")
    checkout = False
    notice = ""
    if operation == "load":
        pass
    elif operation == "start":
        store = start(store, snapshot, request.get("pool"), request.get("workflows"), int(request.get("chosen") or 0))
    elif operation == "sync":
        store = sync(store, snapshot, str(request.get("label") or ""))
    elif operation == "apply_cells":
        select = request.get("select") is not False
        name = str(request.get("name") or "Revision")
        store = sync(store, snapshot, "Updated cells")
        if request.get("plan") is not None:
            # A plan revision may add or drop steps; existing code is kept as it is.
            # Drop only cells of steps the revision removed; copies and extra cells stay.
            kept = {str(step.get("id")) for step in request["plan"].get("steps") or []}
            old_plan = {str(step.get("id")) for step in (snapshot or {}).get("plan", {}).get("steps") or []}
            cells = [cell for cell in story_snapshot(store, store["active"])["cells"] if cell["key"] in kept or cell["key"] not in old_plan]
            store = sync(store, {"plan": request["plan"], "cells": cells}, name)
        story = store["stories"][store["active"]]
        unwritten = {
            str(step_id): str(code) for step_id, code in (request.get("cells") or {}).items()
            if step_id in story["picks"] and store["steps"][step_id]["variants"][story["picks"][step_id]]["code"] is None
        }
        if unwritten:
            current = story_snapshot(store, store["active"])
            current["cells"] += [{"key": key, "title": key, "code": code} for key, code in unwritten.items()]
            store = sync(store, current, name)
        for step_id, code in (request.get("cells") or {}).items():
            if str(step_id) not in unwritten:
                store, _ = add_variant(store, str(step_id), name, "", str(code), str(request.get("source") or "review"), select=select)
        checkout = select
    elif operation == "write_missing":
        store = write_missing(
            sync(store, snapshot, "Updated cells") if snapshot is not None else store,
            dict(request.get("codes") or {}),
            story_id=request.get("story_id"),
            variants=request.get("variants"),
        )
        checkout = True
    elif operation == "write_into":
        # Code for a workflow you are not on: saved there, the notebook stays as it is.
        store = write_missing(
            sync(store, snapshot, "Updated cells") if snapshot is not None and store["active"] else store,
            dict(request.get("codes") or {}),
            story_id=str(request["story_id"]),
            variants=request.get("variants"),
            other_story=True,
        )
    elif operation == "pick":
        store = pick(sync(store, snapshot, "Updated cells"), str(request["step_id"]), str(request["variant_id"]))
        checkout = True
    elif operation == "add_variant":
        store = sync(store, snapshot, "Updated cells")
        store, _ = add_variant(
            store, str(request["step_id"]), str(request.get("name") or ""), str(request.get("description") or ""),
            request.get("code"), str(request.get("source") or "plus-blank"),
        )
        checkout = True
    elif operation == "remove_variant":
        store = remove_variant(store, str(request["step_id"]), str(request["variant_id"]))
    elif operation == "save_as_new":
        store = save_as_new(sync(store, snapshot, "Updated cells"), request.get("name"))
    elif operation == "rename_story":
        store = rename_story(store, str(request["story_id"]), str(request.get("name") or ""))
    elif operation == "switch":
        store = switch(store, str(request["story_id"]), snapshot)
        checkout = True
    elif operation == "add_step":
        store = add_step(sync(store, snapshot, "Updated cells"), str(request["step_id"]))
        checkout = True
    elif operation == "undo":
        synced = sync(store, snapshot, "Your unsaved edit") if snapshot is not None and store["active"] else store
        if len(synced["undo"]) != len(store["undo"]) or synced["undo"][-1:] != store["undo"][-1:]:
            # An unsaved edit would be overwritten: keep it first, undo on the next click.
            store = synced
            notice = "Your unsaved edit was kept as a variant first. Click Undo again to undo it."
        else:
            store = undo(store)
            checkout = True
    else:
        raise ValueError(f"Unknown workflows operation {operation!r}")
    _refresh_auto_names(store)
    result = view(store)
    result["migrated"] = migrated
    if notice:
        result["notice"] = notice
    if checkout and store["active"]:
        story = story_snapshot(store, store["active"])
        result["story"] = story
        result["checkout"] = checkout_operations(request.get("current_cells") or [], story["cells"])
    return result


def stories_operation_in_notebook(request_json: str) -> None:
    print(json.dumps(apply_operation(json.loads(request_json))), flush=True)
