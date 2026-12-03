"""A branching history of one notebook's plan and generated cells.

Each version stores the plan contract, generated cell code, and short output
summaries. It does not store kernel variables, so switching versions restores
code and the user reruns cells to rebuild results. Cells the user wrote without
planner metadata are not versioned and are never changed by a checkout.

The tree is plain JSON kept in notebook metadata. Operations return a new tree
and never rewrite an existing version's plan or code.
"""

from __future__ import annotations

import copy
import hashlib
import json
from datetime import datetime, timezone
from typing import Any, Mapping, Sequence

from .plan_session import diff_steps, normalize_steps

SCHEMA_VERSION = 2
MAX_VERSIONS = 200
MAX_TREE_BYTES = 4 * 1024 * 1024
MAX_OUTPUT_CHARS = 300
MAX_ALTERNATIVES = 5
ALTERNATIVE_LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ"
_CONTRACT_FIELDS = ("id", "title", "purpose", "agent_role", "inputs", "outputs", "depends_on")


def empty_tree() -> dict[str, Any]:
    return {"schema": SCHEMA_VERSION, "active_id": None, "next_number": 1, "branch_count": 1, "versions": {}, "alternatives": {}}


def validate_tree(tree: Any) -> dict[str, Any]:
    """Return a private copy of a stored tree, or raise if it is unsafe to use."""

    if tree is None:
        return empty_tree()
    if isinstance(tree, Mapping) and tree.get("schema") == 1:
        # Schema 1 saved every step; its histories are dropped, not converted.
        return {**empty_tree(), "discarded_old_history": True}
    if not isinstance(tree, Mapping) or tree.get("schema") != SCHEMA_VERSION:
        raise ValueError("The saved version history has an unsupported format")
    copied = copy.deepcopy(dict(tree))
    versions = copied.get("versions")
    if not isinstance(versions, dict):
        raise ValueError("The saved version history has no versions")
    active = copied.get("active_id")
    if (active is None) != (not versions) or (active is not None and active not in versions):
        raise ValueError("The saved version history has an invalid active version")
    for version_id, version in versions.items():
        seen = {version_id}
        parent = version.get("parent_id")
        while parent is not None:
            if parent not in versions or parent in seen:
                raise ValueError(f"Version {version_id} has an invalid parent")
            seen.add(parent)
            parent = versions[parent].get("parent_id")
        version.setdefault("choices", {})
    if not isinstance(copied.setdefault("alternatives", {}), dict):
        raise ValueError("The saved version history has invalid step alternatives")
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
            "decision_point": dict(plan.get("decision_point") or {}),
            "decisions": [dict(item) for item in plan.get("decisions") or []],
        },
        "cells": cells,
    }


def content_hash(snapshot: Mapping[str, Any]) -> str:
    """Identity of a version's meaning; outputs and generated plan code are excluded."""

    plan = snapshot["plan"]
    content = {
        "request": plan["request"],
        "title": plan["title"],
        "steps": [{field: step.get(field) for field in _CONTRACT_FIELDS} for step in plan["steps"]],
        "cells": [[cell["key"], cell["code"]] for cell in snapshot["cells"]],
    }
    return hashlib.sha256(json.dumps(content, sort_keys=True).encode()).hexdigest()


def _children(tree: Mapping[str, Any], version_id: str | None) -> list[dict[str, Any]]:
    children = [item for item in tree["versions"].values() if item.get("parent_id") == version_id]
    return sorted(children, key=lambda item: item["number"])


def _add_version(
    tree: dict[str, Any],
    snapshot: Mapping[str, Any],
    *,
    label: str,
    kind: str,
    parent_id: str | None,
    results: Sequence[Mapping[str, Any]] | None = None,
    force_branch: bool = False,
) -> str:
    if len(tree["versions"]) >= MAX_VERSIONS:
        raise ValueError(f"The version history reached its limit of {MAX_VERSIONS} versions")
    number = tree["next_number"]
    version_id = f"v{number}"
    parent = tree["versions"].get(parent_id) if parent_id else None
    if parent is None:
        branch = "Main"
    # A saved alternative does not end its parent's line of work.
    elif force_branch or any(child["branch"] == parent["branch"] for child in _children(tree, parent_id)):
        tree["branch_count"] += 1
        branch = f"Branch {tree['branch_count']}"
    else:
        branch = parent["branch"]
    tree["versions"][version_id] = {
        "id": version_id,
        "number": number,
        "parent_id": parent_id,
        "label": label.strip() or "Saved version",
        "kind": kind,
        "branch": branch,
        "created_at": datetime.now(timezone.utc).isoformat(),
        "plan": copy.deepcopy(snapshot["plan"]),
        "cells": copy.deepcopy(snapshot["cells"]),
        "results": [dict(row) for row in results or []],
        "content_hash": content_hash(snapshot),
    }
    tree["next_number"] = number + 1
    if len(json.dumps(tree).encode()) > MAX_TREE_BYTES:
        raise ValueError("The version history is too large to save in this notebook")
    return version_id


def commit(
    tree: Any,
    snapshot: Mapping[str, Any],
    *,
    label: str,
    kind: str = "edit",
    results: Sequence[Mapping[str, Any]] | None = None,
) -> tuple[dict[str, Any], str, bool]:
    """Save a child of the active version, unless its content is unchanged."""

    updated = validate_tree(tree)
    normalized = normalize_snapshot(snapshot)
    active_id = updated["active_id"]
    active = updated["versions"].get(active_id) if active_id else None
    if active and active["content_hash"] == content_hash(normalized):
        # New outputs for identical code refresh the summary, not the history.
        active["cells"] = normalized["cells"]
        if results:
            active["results"] = [dict(row) for row in results]
        return updated, active_id, False
    version_id = _add_version(updated, normalized, label=label, kind=kind, parent_id=active_id, results=results)
    _sync_alternatives(updated, version_id)
    updated["active_id"] = version_id
    return updated, version_id, True


def amend(tree: Any, snapshot: Mapping[str, Any]) -> tuple[dict[str, Any], str | None]:
    """Fold non-decisions into the active checkpoint without changing decided code.

    New generated cells (and their plan steps) are added, and outputs refresh
    for cells whose code is unchanged. Hand edits wait for the next decision.
    """

    updated = validate_tree(tree)
    normalized = normalize_snapshot(snapshot)
    active_id = updated["active_id"]
    if active_id is None:
        if not normalized["cells"] and not normalized["plan"]["steps"]:
            return updated, None
        version_id = _add_version(updated, normalized, label="Started plan", kind="plan", parent_id=None)
        _sync_alternatives(updated, version_id)
        updated["active_id"] = version_id
        return updated, version_id
    active = updated["versions"][active_id]
    known = {cell["key"]: cell for cell in active["cells"]}
    for cell in normalized["cells"]:
        saved = known.get(cell["key"])
        if saved is None:
            active["cells"].append(cell)
        elif saved["code"] == cell["code"]:
            saved["output"] = cell["output"]
    step_ids = {step["id"] for step in active["plan"]["steps"]}
    active["plan"]["steps"].extend(step for step in normalized["plan"]["steps"] if step["id"] not in step_ids)
    active["content_hash"] = content_hash(active)
    _sync_alternatives(updated, active_id)
    if len(json.dumps(updated).encode()) > MAX_TREE_BYTES:
        raise ValueError("The version history is too large to save in this notebook")
    return updated, active_id


def record_review(
    tree: Any,
    *,
    base: Mapping[str, Any],
    candidate: Mapping[str, Any],
    chosen: str,
    label: str,
    results: Sequence[Mapping[str, Any]] | None = None,
    as_alternatives: bool = True,
) -> tuple[dict[str, Any], str, str]:
    """Keep both outcomes of a planner review as separate lines of history."""

    if chosen not in {"keep", "revision"}:
        raise ValueError("A review must keep the cell or apply the revision")
    updated, base_id, _created = commit(tree, base, label="Before planner review", kind="edit")
    normalized = normalize_snapshot(candidate)
    if content_hash(normalized) == updated["versions"][base_id]["content_hash"]:
        return updated, base_id, base_id
    candidate_id = _add_version(
        updated,
        normalized,
        label=label if chosen == "revision" else f"Alternative: {label}",
        kind="review",
        parent_id=base_id,
        results=results,
        force_branch=True,
    )
    base_code = {cell["key"]: cell["code"] for cell in updated["versions"][base_id]["cells"]}
    # A downstream review keeps both outcomes as alternatives; a plan revision does not.
    changed = {
        cell["key"]: "review" for cell in normalized["cells"] if as_alternatives and base_code.get(cell["key"]) != cell["code"]
    }
    _sync_alternatives(updated, candidate_id, new=changed)
    updated["active_id"] = candidate_id if chosen == "revision" else base_id
    return updated, base_id, candidate_id


def _step_number(plan: Mapping[str, Any], step_id: str) -> str:
    ids = [step["id"] for step in plan["steps"]]
    index = ids.index(step_id) if step_id in ids else -1
    return chr(0x2460 + index) if 0 <= index < 20 else step_id


def _depends_on(plan: Mapping[str, Any], step_id: str) -> list[str]:
    for step in plan["steps"]:
        if step["id"] == step_id:
            return [str(item) for item in step.get("depends_on") or []]
    return []


def _sync_alternatives(
    tree: dict[str, Any],
    version_id: str,
    *,
    new: Mapping[str, str] | None = None,
    forced: Mapping[str, str] | None = None,
) -> None:
    """Record which alternative each step uses in a version.

    A step keeps its parent's alternative, whose code follows the cell: a hand
    edit changes the current alternative in place. ``new`` (step -> source)
    starts another alternative when the cap allows; ``forced`` picks one.
    """

    version = tree["versions"][version_id]
    parent = tree["versions"].get(version.get("parent_id") or "")
    inherited = dict(parent.get("choices") or {}) if parent else {}
    inherited.update(version.get("choices") or {})
    choices: dict[str, str] = {}
    touched: list[str] = []
    own = dict(version.get("choices") or {})
    for cell in version["cells"]:
        key = cell["key"]
        alts = tree["alternatives"].get(key)
        if alts is None:
            alts = tree["alternatives"][key] = {"order": [], "items": {}}
        wanted_new = (new or {}).get(key)
        if key in own and own[key] not in alts["items"] and key not in (forced or {}) and not wanted_new:
            # This version used an alternative that was later removed. Its own
            # copy of the code stays here; it must not overwrite another letter.
            choices[key] = own[key]
            continue
        lost = inherited.get(key) and inherited[key] not in alts["items"]
        if (forced or {}).get(key) in alts["items"]:
            letter = forced[key]
        elif not alts["order"] or ((wanted_new or lost) and len(alts["order"]) < MAX_ALTERNATIVES):
            letter = _next_letter(alts)
            alts["order"].append(letter)
            alts["items"][letter] = {
                "label": cell["title"] if letter == "A" else "",
                "code": cell["code"],
                "source": wanted_new or ("restored" if lost else "planner"),
                "built_on": {},
                "created_at": datetime.now(timezone.utc).isoformat(),
            }
            touched.append(key)
        else:
            letter = inherited.get(key) if inherited.get(key) in alts["items"] else alts["order"][0]
        item = alts["items"][letter]
        if item["code"] != cell["code"]:
            item["code"] = cell["code"]
            touched.append(key)
        choices[key] = letter
    version["choices"] = choices
    # Code written now is built on the alternatives its inputs use now.
    for key in touched:
        item = tree["alternatives"][key]["items"][choices[key]]
        item["built_on"] = {dep: choices[dep] for dep in _depends_on(version["plan"], key) if dep in choices}


def _next_letter(alts: dict[str, Any]) -> str:
    """Letters are never reused after a removal, so each one names one approach."""

    used = int(alts.get("used", len(alts["order"])))
    if used >= len(ALTERNATIVE_LETTERS):
        raise ValueError("This step has used every approach letter")
    alts["used"] = used + 1
    return ALTERNATIVE_LETTERS[used]


def _keep_pending_edits(tree: dict[str, Any], snapshot: Mapping[str, Any]) -> None:
    """Hand edits not yet in a checkpoint stay with the alternative being left."""

    active = tree["versions"].get(tree["active_id"] or "")
    if not active:
        return
    for cell in snapshot["cells"]:
        letter = active["choices"].get(cell["key"])
        alts = tree["alternatives"].get(cell["key"])
        if letter and alts and letter in alts["items"]:
            alts["items"][letter]["code"] = cell["code"]


def _with_code(snapshot: Mapping[str, Any], step_id: str, code: str) -> dict[str, Any]:
    if not any(cell["key"] == step_id for cell in snapshot["cells"]):
        raise KeyError(f"No generated cell for step {step_id!r}")
    return {
        "plan": snapshot["plan"],
        "cells": [{**cell, "code": code, "output": ""} if cell["key"] == step_id else cell for cell in snapshot["cells"]],
    }


def _step_title(snapshot: Mapping[str, Any], step_id: str) -> str:
    for step in snapshot["plan"]["steps"]:
        if step["id"] == step_id:
            return str(step.get("title") or step_id)
    for cell in snapshot["cells"]:
        if cell["key"] == step_id:
            return cell["title"]
    return step_id


def add_alternative(
    tree: Any,
    snapshot: Mapping[str, Any],
    *,
    step_id: str,
    code: str,
    label: str,
    source: str,
) -> tuple[dict[str, Any], str, str]:
    """Start another approach for one step and switch to it (a checkpoint)."""

    updated = validate_tree(tree)
    normalized = normalize_snapshot(snapshot)
    alts = updated["alternatives"].get(step_id) or {"order": []}
    if len(alts["order"]) >= MAX_ALTERNATIVES:
        raise ValueError(f"This step already has {MAX_ALTERNATIVES} approaches")
    if updated["active_id"] is None:
        updated, _ = amend(updated, normalized)
    _keep_pending_edits(updated, normalized)
    candidate = normalize_snapshot(_with_code(normalized, step_id, code))
    current = updated["alternatives"].get(step_id) or {"order": []}
    letter = ALTERNATIVE_LETTERS[int(current.get("used", len(current["order"])))]
    version_id = _add_version(
        updated, candidate, label=f"{_step_title(normalized, step_id)}: added approach {letter}",
        kind="alternative", parent_id=updated["active_id"],
    )
    _sync_alternatives(updated, version_id, new={step_id: source})
    updated["alternatives"][step_id]["items"][letter]["label"] = label.strip()
    updated["active_id"] = version_id
    return updated, version_id, letter


def choose_alternative(tree: Any, snapshot: Mapping[str, Any], *, step_id: str, letter: str) -> tuple[dict[str, Any], str]:
    """Switch one step to an existing alternative (a checkpoint)."""

    updated = validate_tree(tree)
    normalized = normalize_snapshot(snapshot)
    item = (updated["alternatives"].get(step_id) or {}).get("items", {}).get(letter)
    if item is None:
        raise KeyError(f"Step {step_id!r} has no alternative {letter!r}")
    active = updated["versions"].get(updated["active_id"] or "")
    if active and active["choices"].get(step_id) == letter:
        return updated, updated["active_id"]
    _keep_pending_edits(updated, normalized)
    candidate = normalize_snapshot(_with_code(normalized, step_id, item["code"]))
    label = f"{_step_title(normalized, step_id)}: using approach {letter}"
    # Toggling between alternatives is comparing, not deciding: a switch right
    # after another switch, with nothing else changed, updates that version.
    if (
        active
        and active.get("switch_only")
        and not _children(updated, active["id"])
        and active["content_hash"] == content_hash(normalized)
    ):
        active.update(plan=copy.deepcopy(candidate["plan"]), cells=copy.deepcopy(candidate["cells"]), label=label)
        active["content_hash"] = content_hash(candidate)
        _sync_alternatives(updated, active["id"], forced={step_id: letter})
        return updated, active["id"]
    version_id = _add_version(updated, candidate, label=label, kind="alternative", parent_id=updated["active_id"])
    updated["versions"][version_id]["switch_only"] = True
    _sync_alternatives(updated, version_id, forced={step_id: letter})
    updated["active_id"] = version_id
    return updated, version_id


def remove_alternative(tree: Any, *, step_id: str, letter: str) -> dict[str, Any]:
    """Drop an alternative from the step's list. Versions keep their own code."""

    updated = validate_tree(tree)
    alts = updated["alternatives"].get(step_id)
    if not alts or letter not in alts["items"]:
        raise KeyError(f"Step {step_id!r} has no alternative {letter!r}")
    active = updated["versions"].get(updated["active_id"] or "")
    if active and active["choices"].get(step_id) == letter:
        raise ValueError(f"{letter} is in use; switch to another approach first")
    if len(alts["order"]) <= 1:
        raise ValueError("This is the only approach for this step")
    alts.setdefault("used", len(alts["order"]))
    alts["order"].remove(letter)
    del alts["items"][letter]
    return updated


def warning_sources(tree: Any) -> dict[str, list[dict[str, str]]]:
    """Steps whose code was written against a different upstream alternative."""

    checked = validate_tree(tree)
    active = checked["versions"].get(checked["active_id"] or "")
    if not active:
        return {}
    choices = active["choices"]
    sources: dict[str, list[dict[str, str]]] = {}
    for key, letter in choices.items():
        item = checked["alternatives"].get(key, {}).get("items", {}).get(letter)
        for dep, built in (item or {}).get("built_on", {}).items():
            if dep in choices and choices[dep] != built:
                sources.setdefault(key, []).append({"upstream": dep, "built": built, "now": choices[dep]})
    return sources


def step_warnings(tree: Any) -> dict[str, list[str]]:
    checked = validate_tree(tree)
    active = checked["versions"].get(checked["active_id"] or "")
    warnings: dict[str, list[str]] = {}
    for key, rows in warning_sources(checked).items():
        for row in rows:
            number = _step_number(active["plan"], row["upstream"])
            warnings.setdefault(key, []).append(f"Built on {number} {row['built']}, now using {number} {row['now']}")
    return warnings


def switch(tree: Any, version_id: str) -> dict[str, Any]:
    updated = validate_tree(tree)
    if version_id not in updated["versions"]:
        raise KeyError(f"Unknown version {version_id!r}")
    updated["active_id"] = version_id
    return updated


def diff_versions(before: Mapping[str, Any] | None, after: Mapping[str, Any]) -> dict[str, Any]:
    old_cells = {cell["key"]: cell for cell in (before or {}).get("cells", [])}
    new_cells = {cell["key"]: cell for cell in after.get("cells", [])}
    return {
        "plan": diff_steps((before or {}).get("plan", {}).get("steps", []), after.get("plan", {}).get("steps", [])),
        "cells": {
            "added": [key for key in new_cells if key not in old_cells],
            "removed": [key for key in old_cells if key not in new_cells],
            "changed": [key for key, cell in new_cells.items() if key in old_cells and old_cells[key]["code"] != cell["code"]],
        },
    }


def _plural(count: int, word: str) -> str:
    return f"{count} {word}{'' if count == 1 else 's'}"


def change_summary(diff: Mapping[str, Any]) -> str:
    plan, cells = diff["plan"], diff["cells"]
    parts: list[str] = []
    for count, text in (
        (len(plan["added"]), "step added"),
        (len(plan["changed"]), "step changed"),
        (len(plan["removed"]), "step removed"),
        (len(cells["added"]), "cell added"),
        (len(cells["changed"]), "cell changed"),
        (len(cells["removed"]), "cell removed"),
    ):
        if count:
            noun, verb = text.split()
            parts.append(f"{_plural(count, noun)} {verb}")
    return ", ".join(parts) or "No plan or code change"


def tree_view(tree: Any) -> list[dict[str, Any]]:
    """Rows in tree order. The first child continues a line; later children indent."""

    checked = validate_tree(tree)
    versions = checked["versions"]
    active_path: set[str] = set()
    cursor = checked["active_id"]
    while cursor:
        active_path.add(cursor)
        cursor = versions[cursor].get("parent_id")

    rows: list[dict[str, Any]] = []
    stack = [(item, 0) for item in reversed(_children(checked, None))]
    while stack:
        version, depth = stack.pop()
        parent = versions.get(version.get("parent_id"))
        # The child continuing this branch stays in line; alternatives indent.
        children = sorted(
            _children(checked, version["id"]),
            key=lambda item: (item["branch"] != version["branch"], item["number"]),
        )
        rows.append({
            "id": version["id"],
            "number": version["number"],
            "parent_id": version.get("parent_id"),
            "label": version["label"],
            "kind": version["kind"],
            "branch": version["branch"],
            "created_at": version["created_at"],
            "depth": depth,
            "active": version["id"] == checked["active_id"],
            "on_active_path": version["id"] in active_path,
            "child_count": len(children),
            "step_count": len(version["plan"]["steps"]),
            "cell_count": len(version["cells"]),
            "summary": change_summary(diff_versions(parent, version)),
        })
        for index, child in reversed(list(enumerate(children))):
            stack.append((child, depth + (1 if index else 0)))
    return rows


def checkout_operations(
    current_cells: Sequence[Mapping[str, Any]],
    target_cells: Sequence[Mapping[str, Any]],
) -> dict[str, Any]:
    """Describe how to make the generated cells match a target version."""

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


def comparison_branches(tree: Any, left_id: str, right_id: str) -> list[dict[str, Any]]:
    checked = validate_tree(tree)
    branches: list[dict[str, Any]] = []
    for version_id in (left_id, right_id):
        version = checked["versions"].get(version_id)
        if version is None:
            raise KeyError(f"Unknown version {version_id!r}")
        branches.append({
            "id": version_id,
            "label": f"{version_id} · {version['label']}",
            "hypothesis": version["branch"],
            "cells": [
                {
                    "id": cell["key"],
                    "title": cell["title"],
                    "purpose": str(cell["aif"].get("purpose") or "Generated notebook cell."),
                    "code": cell["code"],
                    "agent_role": str(cell["aif"].get("agent_role") or "Notebook specialist"),
                    "inputs": [str(item) for item in cell["aif"].get("inputs") or []],
                    "outputs": [str(item) for item in cell["aif"].get("outputs") or []],
                }
                for cell in version["cells"]
            ],
        })
    return branches


def apply_operation(request: Mapping[str, Any]) -> dict[str, Any]:
    """Run one history operation and return the state the View needs."""

    operation = request.get("operation")
    tree = validate_tree(request.get("tree"))
    discarded = bool(tree.pop("discarded_old_history", False))
    version_id = tree["active_id"]
    created = False
    result: dict[str, Any] = {}
    if operation == "commit":
        if request.get("new_plan"):
            # Alternatives belong to one plan; a new plan's steps start fresh.
            tree["alternatives"] = {}
        tree, version_id, created = commit(
            tree, request["snapshot"], label=str(request.get("label") or ""),
            kind=str(request.get("kind") or "edit"), results=request.get("results"),
        )
        if request.get("current_cells") is not None:
            target = tree["versions"][version_id]
            result["version"] = target
            result["checkout"] = checkout_operations(request["current_cells"], target["cells"])
    elif operation == "review":
        tree, _base_id, candidate_id = record_review(
            tree, base=request["base"], candidate=request["candidate"], chosen=str(request["chosen"]),
            label=str(request.get("label") or "Planner revision"), results=request.get("results"),
            as_alternatives=request.get("alternatives") is not False,
        )
        version_id, created = tree["active_id"], True
        result["candidate_id"] = candidate_id
        if request.get("current_cells") is not None:
            target = tree["versions"][version_id]
            result["version"] = target
            result["checkout"] = checkout_operations(request["current_cells"], target["cells"])
    elif operation in {"add_alternative", "choose_alternative"}:
        step_id = str(request["step_id"])
        if operation == "add_alternative":
            tree, version_id, result["letter"] = add_alternative(
                tree, request["snapshot"], step_id=step_id, code=str(request.get("code") or ""),
                label=str(request.get("label") or ""), source=str(request.get("source") or "plus-blank"),
            )
        else:
            tree, version_id = choose_alternative(tree, request["snapshot"], step_id=step_id, letter=str(request["letter"]))
        created = True
        target = tree["versions"][version_id]
        result["version"] = target
        result["checkout"] = checkout_operations(request.get("current_cells") or [], target["cells"])
    elif operation == "remove_alternative":
        tree = remove_alternative(tree, step_id=str(request["step_id"]), letter=str(request["letter"]))
    elif operation == "amend":
        tree, version_id = amend(tree, request["snapshot"])
    elif operation == "switch":
        # Unsaved hand edits become one checkpoint; without edits nothing is added.
        if request.get("snapshot") is not None and tree["active_id"] is not None:
            left_from = tree["active_id"]
            tree, _saved_id, created = commit(tree, request["snapshot"], label=f"Your edits (left {left_from})", kind="edit")
        tree = switch(tree, str(request["version_id"]))
        version_id = tree["active_id"]
        # Edits saved when someone last left this version live in a child; say where.
        edits = [child for child in _children(tree, version_id) if child["kind"] == "edit"]
        result["left_edits"] = edits[-1]["id"] if edits else None
        target = tree["versions"][version_id]
        result["version"] = target
        result["checkout"] = checkout_operations(request.get("current_cells") or [], target["cells"])
    elif operation == "compare":
        result["branches"] = comparison_branches(tree, str(request["left_id"]), str(request["right_id"]))
    elif operation == "detail":
        target = tree["versions"][str(request["version_id"])]
        parent = tree["versions"].get(target.get("parent_id"))
        result["version"] = target
        result["diff"] = diff_versions(parent, target)
    elif operation != "load":
        raise ValueError(f"Unknown version operation {operation!r}")
    return {"tree": tree, "rows": tree_view(tree), "active_id": tree["active_id"], "version_id": version_id, "created": created, "discarded_old_history": discarded,
            "alternatives": tree["alternatives"],
            "choices": tree["versions"][tree["active_id"]]["choices"] if tree["active_id"] else {},
            "warnings": step_warnings(tree), "warning_sources": warning_sources(tree), **result}


def version_operation_in_notebook(request_json: str) -> None:
    print(json.dumps(apply_operation(json.loads(request_json))), flush=True)
