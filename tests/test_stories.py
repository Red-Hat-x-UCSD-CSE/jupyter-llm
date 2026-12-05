"""Stories: steps with named variants, and stories that pick one variant per step."""

import contextlib
import copy
import io
import json
import unittest
from pathlib import Path

from jupyter_ai_first.stories import (
    MAX_UNDO,
    add_step,
    apply_operation,
    stories_operation_in_notebook,
    add_variant,
    checkout_operations,
    empty_store,
    migrate_version_tree,
    pick,
    remove_variant,
    rename_story,
    save_as_new,
    switch,
    undo,
    start,
    story_snapshot,
    sync,
    validate_store,
    view,
    write_missing,
)


def plan_snapshot(codes=None, *, title="Churn plan", outputs=None, extra_step=True):
    """A two-step plan: prepare -> score. ``codes`` maps step id to cell code."""

    codes = codes or {}
    outputs = outputs or {}
    steps = [{"id": "prepare", "title": "Prepare", "purpose": "Prepare data.", "outputs": ["df"]}]
    if extra_step:
        steps.append({"id": "score", "title": "Score", "purpose": "Score data.", "depends_on": ["prepare"], "inputs": ["df"]})
    cells = [
        {"key": step["id"], "title": step["title"], "code": codes[step["id"]], "aif": {"id": step["id"]}, "output": outputs.get(step["id"], "")}
        for step in steps
        if step["id"] in codes
    ]
    return {"plan": {"request": "predict churn", "title": title, "steps": steps}, "cells": cells}


def started(codes=None):
    return start(empty_store(), plan_snapshot(codes if codes is not None else {"prepare": "df = data"}))


class StartAndViewTests(unittest.TestCase):
    def test_start_makes_one_built_story(self):
        v = view(started())
        self.assertEqual(v["active"], "W1")
        self.assertEqual([s["name"] for s in v["stories"]], ["Churn plan"])
        self.assertTrue(v["stories"][0]["built"])
        self.assertEqual(v["story_steps"], ["prepare", "score"])
        self.assertEqual(v["steps"]["prepare"]["variants"]["v1"]["name"], "Prepare")
        self.assertTrue(v["steps"]["prepare"]["variants"]["v1"]["has_code"])
        self.assertFalse(v["steps"]["score"]["variants"]["v1"]["has_code"])
        self.assertEqual(v["picks"], {"prepare": "v1", "score": "v1"})
        self.assertIsNone(v["undo_label"])

    def test_start_without_title_names_story_1(self):
        store = start(empty_store(), plan_snapshot({}, title=""))
        self.assertEqual(store["stories"]["W1"]["name"], "Workflow 1")

    def test_start_over_existing_store_can_be_undone(self):
        store = start(started(), plan_snapshot({}, title="Second"))
        self.assertEqual(view(store)["undo_label"], "New plan")

    def test_story_path_lists_variant_names(self):
        self.assertEqual(view(started())["stories"][0]["path"], "Prepare → Score")

    def test_story_snapshot_orders_cells_by_story_steps(self):
        store = started({"prepare": "df = data", "score": "s = 1"})
        snap = story_snapshot(store, "W1")
        self.assertEqual([c["key"] for c in snap["cells"]], ["prepare", "score"])
        self.assertEqual(snap["cells"][1]["code"], "s = 1")
        self.assertEqual(snap["cells"][1]["aif"]["depends_on"], ["prepare"])
        self.assertEqual([s["id"] for s in snap["plan"]["steps"]], ["prepare", "score"])
        self.assertEqual(snap["plan"]["request"], "predict churn")

    def test_story_snapshot_skips_unwritten_steps(self):
        snap = story_snapshot(started(), "W1")
        self.assertEqual([c["key"] for c in snap["cells"]], ["prepare"])

    def test_validate_none_is_empty(self):
        self.assertEqual(validate_store(None), empty_store())

    def test_validate_returns_copy(self):
        store = started()
        copied = validate_store(store)
        copied["stories"]["W1"]["name"] = "changed"
        self.assertEqual(store["stories"]["W1"]["name"], "Churn plan")

    def test_validate_rejects_dangling_pick(self):
        store = started()
        store["stories"]["W1"]["picks"]["prepare"] = "v9"
        with self.assertRaises(ValueError):
            validate_store(store)

    def test_validate_rejects_missing_active(self):
        store = started()
        store["active"] = "W7"
        with self.assertRaises(ValueError):
            validate_store(store)

    def test_validate_rejects_unknown_story_step(self):
        store = started()
        store["stories"]["W1"]["steps"].append("ghost")
        with self.assertRaises(ValueError):
            validate_store(store)

    def test_validate_rejects_wrong_schema(self):
        with self.assertRaises(ValueError):
            validate_store({"schema": 2, "versions": {}, "active_id": None})

    def test_warning_when_upstream_pick_differs_from_built_on(self):
        store = started({"prepare": "df = data", "score": "s = len(df)"})
        store["steps"]["prepare"]["variants"]["v2"] = {
            "name": "Other", "description": "", "code": "df = other", "source": "edit", "built_on": {}, "created_at": "",
        }
        store["steps"]["prepare"]["order"].append("v2")
        store["steps"]["prepare"]["next_id"] = 3
        store["steps"]["score"]["variants"]["v1"]["built_on"] = {"prepare": "v1"}
        store["stories"]["W1"]["picks"]["prepare"] = "v2"
        v = view(store)
        self.assertEqual(v["warning_sources"]["score"], [{"upstream": "prepare", "built": "Prepare", "now": "Other", "built_id": "v1", "now_id": "v2"}])
        self.assertEqual(v["warnings"]["score"], ["Written for Prepare: Prepare, now using Other"])

    def test_start_records_built_on_for_written_cells(self):
        store = started({"prepare": "df = data", "score": "s = 1"})
        self.assertEqual(store["steps"]["score"]["variants"]["v1"]["built_on"], {"prepare": "v1"})
        self.assertEqual(view(store)["warnings"], {})


class SyncTests(unittest.TestCase):
    def test_new_cell_for_unbuilt_step_sets_code_without_new_variant(self):
        store = sync(started(), plan_snapshot({"prepare": "df = data", "score": "s = 1"}), "Created Score")
        self.assertEqual(store["steps"]["score"]["order"], ["v1"])
        self.assertEqual(store["steps"]["score"]["variants"]["v1"]["code"], "s = 1")
        self.assertEqual(store["steps"]["score"]["variants"]["v1"]["built_on"], {"prepare": "v1"})

    def test_same_code_refreshes_output_without_undo_entry(self):
        store = sync(started(), plan_snapshot({"prepare": "df = data"}, outputs={"prepare": "3 rows"}), "Ran")
        self.assertEqual(store["stories"]["W1"]["outputs"]["prepare"], "3 rows")
        self.assertEqual(store["undo"], [])

    def test_hand_edit_makes_named_edit_variant(self):
        store = sync(started(), plan_snapshot({"prepare": "df = data.dropna()"}), "Edited Prepare")
        self.assertEqual(store["stories"]["W1"]["picks"]["prepare"], "v2")
        edit = store["steps"]["prepare"]["variants"]["v2"]
        self.assertEqual((edit["name"], edit["source"], edit["code"]), ("Prepare (edited)", "edit", "df = data.dropna()"))
        self.assertEqual(store["steps"]["prepare"]["variants"]["v1"]["code"], "df = data")
        self.assertEqual(view(store)["undo_label"], "Edited Prepare")

    def test_repeat_edit_updates_same_edit_variant(self):
        store = sync(started(), plan_snapshot({"prepare": "a"}), "Edit")
        store = sync(store, plan_snapshot({"prepare": "b"}), "Edit")
        self.assertEqual(store["steps"]["prepare"]["order"], ["v1", "v2"])
        self.assertEqual(store["steps"]["prepare"]["variants"]["v2"]["code"], "b")

    def test_edit_of_shared_edit_variant_makes_new_variant(self):
        store = sync(started(), plan_snapshot({"prepare": "a"}), "Edit")
        store["stories"]["W2"] = {**copy.deepcopy(store["stories"]["W1"]), "id": "W2"}
        store["story_order"].append("W2")
        store = sync(store, plan_snapshot({"prepare": "b"}), "Edit")
        self.assertEqual(store["steps"]["prepare"]["order"], ["v1", "v2", "v3"])
        self.assertEqual(store["steps"]["prepare"]["variants"]["v2"]["code"], "a")
        self.assertEqual(store["steps"]["prepare"]["variants"]["v3"]["name"], "Prepare (edited) 2")
        self.assertEqual(store["stories"]["W2"]["picks"]["prepare"], "v2")

    def test_step_removed_from_plan_leaves_story_but_stays_in_store(self):
        store = sync(started(), plan_snapshot({"prepare": "df = data"}, extra_step=False), "Removed Score")
        self.assertEqual(store["stories"]["W1"]["steps"], ["prepare"])
        self.assertNotIn("score", store["stories"]["W1"]["picks"])
        self.assertIn("score", store["steps"])
        self.assertEqual(view(store)["undo_label"], "Removed Score")

    def test_new_plan_step_appended_in_plan_order(self):
        store = start(empty_store(), plan_snapshot({"prepare": "df = data"}, extra_step=False))
        store = sync(store, plan_snapshot({"prepare": "df = data"}), "Added Score")
        self.assertEqual(store["stories"]["W1"]["steps"], ["prepare", "score"])
        self.assertIsNone(store["steps"]["score"]["variants"]["v1"]["code"])

    def test_contract_change_updates_step(self):
        snap = plan_snapshot({"prepare": "df = data"})
        snap["plan"]["steps"][0]["purpose"] = "Prepare and dedupe."
        store = sync(started(), snap, "Revised plan")
        self.assertEqual(store["steps"]["prepare"]["contract"]["purpose"], "Prepare and dedupe.")


def two_stories():
    """W1 and W2 both built from the same plan; W2 is active."""

    return save_as_new(started({"prepare": "df = data", "score": "s = 1"}))


class OperationTests(unittest.TestCase):
    def test_pick_changes_only_active_story(self):
        store, new_id = add_variant(two_stories(), "prepare", "Drop nulls", "", "df = data.dropna()", "refine")
        store = pick(store, "prepare", "v1")
        store = pick(store, "prepare", new_id)
        self.assertEqual(store["stories"]["W2"]["picks"]["prepare"], new_id)
        self.assertEqual(store["stories"]["W1"]["picks"]["prepare"], "v1")
        self.assertEqual(view(store)["undo_label"], "Prepare → Drop nulls")

    def test_pick_same_variant_adds_no_undo(self):
        store = two_stories()
        before = len(store["undo"])
        self.assertEqual(len(pick(store, "prepare", "v1")["undo"]), before)

    def test_pick_unknown_variant_raises(self):
        with self.assertRaises(KeyError):
            pick(two_stories(), "prepare", "v9")

    def test_add_variant_selects_by_default(self):
        store, new_id = add_variant(two_stories(), "prepare", "Drop nulls", "Remove blanks.", "x", "refine")
        self.assertEqual(new_id, "v2")
        self.assertEqual(store["stories"]["W2"]["picks"]["prepare"], "v2")
        self.assertEqual(store["steps"]["prepare"]["variants"]["v2"]["description"], "Remove blanks.")

    def test_add_variant_select_false_keeps_pick(self):
        store, _ = add_variant(two_stories(), "prepare", "Drop nulls", "", "x", "review", select=False)
        self.assertEqual(store["stories"]["W2"]["picks"]["prepare"], "v1")

    def test_remove_variant_used_by_other_story_refused(self):
        store, new_id = add_variant(two_stories(), "prepare", "Drop nulls", "", "x", "refine")
        store = switch(store, "W1", story_snapshot(store, "W2"))
        with self.assertRaises(ValueError):
            remove_variant(store, "prepare", new_id)

    def test_remove_last_variant_refused(self):
        store = started()
        store, new_id = add_variant(store, "prepare", "Drop nulls", "", "x", "refine")
        store = remove_variant(store, "prepare", "v1")
        with self.assertRaises(ValueError):
            remove_variant(store, "prepare", new_id)

    def test_removed_variant_id_not_reused(self):
        store, _ = add_variant(started(), "prepare", "Drop nulls", "", "x", "refine", select=False)
        store = remove_variant(store, "prepare", "v2")
        store, new_id = add_variant(store, "prepare", "Fill", "", "y", "refine")
        self.assertEqual(new_id, "v3")

    def test_save_as_new_copies_and_switches(self):
        store = two_stories()
        self.assertEqual((store["active"], store["stories"]["W2"]["name"]), ("W2", "Copy of W1"))
        self.assertEqual(store["story_order"], ["W1", "W2"])
        store, _ = add_variant(store, "prepare", "Drop nulls", "", "x", "refine")
        self.assertEqual(store["stories"]["W1"]["picks"]["prepare"], "v1")
        self.assertEqual(view(store)["undo_label"], "Prepare → Drop nulls")

    def test_save_as_new_custom_name(self):
        self.assertEqual(save_as_new(started(), "Careful")["stories"]["W2"]["name"], "Careful")

    def test_story_ids_not_reused(self):
        store, _ = add_variant(two_stories(), "prepare", "Drop nulls", "", "x", "refine")
        store = save_as_new(store)
        self.assertEqual(store["story_order"], ["W1", "W2", "W3"])

    def test_save_as_new_refuses_an_identical_second_copy(self):
        # W2 is an untouched copy of W1: another copy would be a third identical workflow.
        with self.assertRaisesRegex(ValueError, "W2 is the same as W1"):
            save_as_new(two_stories())

    def test_save_as_new_allowed_once_the_copy_differs(self):
        store, _ = add_variant(two_stories(), "prepare", "Drop nulls", "", "x", "refine")
        self.assertEqual(save_as_new(store)["active"], "W3")

    def test_rename_story(self):
        self.assertEqual(rename_story(started(), "W1", " Baseline ")["stories"]["W1"]["name"], "Baseline")
        with self.assertRaises(ValueError):
            rename_story(started(), "W1", "  ")

    def test_switch_saves_pending_edit_to_story_left(self):
        store = two_stories()
        edited = plan_snapshot({"prepare": "df = data.copy()", "score": "s = 1"})
        store = switch(store, "W1", edited)
        self.assertEqual(store["active"], "W1")
        self.assertEqual(store["steps"]["prepare"]["variants"][store["stories"]["W2"]["picks"]["prepare"]]["code"], "df = data.copy()")
        self.assertEqual(store["stories"]["W1"]["picks"]["prepare"], "v1")
        self.assertEqual([entry["label"] for entry in store["undo"][-2:]], ["Your edits in W2", "Switched to W1"])

    def test_switch_unknown_story_raises(self):
        with self.assertRaises(KeyError):
            switch(started(), "W9", plan_snapshot({"prepare": "df = data"}))

    def test_add_step_brings_missing_dependencies(self):
        store = save_as_new(started({"prepare": "df = data", "score": "s = 1"}))
        store = sync(store, {"plan": {"request": "predict churn", "title": "Churn plan", "steps": []}, "cells": []}, "Cleared")
        self.assertEqual(store["stories"]["W2"]["steps"], [])
        store = add_step(store, "score")
        self.assertEqual(store["stories"]["W2"]["steps"], ["prepare", "score"])
        self.assertEqual(store["stories"]["W2"]["picks"], {"prepare": "v1", "score": "v1"})

    def test_add_step_already_present_raises(self):
        with self.assertRaises(ValueError):
            add_step(started(), "prepare")

    def test_undo_restores_previous_story_state(self):
        store, _ = add_variant(two_stories(), "prepare", "Drop nulls", "", "x", "refine")
        store = undo(store)
        self.assertEqual(store["stories"]["W2"]["picks"]["prepare"], "v1")
        self.assertNotIn("v2", store["steps"]["prepare"]["variants"])

    def test_undo_empty_raises(self):
        with self.assertRaises(ValueError):
            undo(started())

    def test_undo_trims_to_twenty(self):
        store = started()
        for index in range(MAX_UNDO + 5):
            store = rename_story(store, "W1", f"Name {index}")
        self.assertEqual(len(store["undo"]), MAX_UNDO)

    def test_checkout_operations_deletes_steps_target_lacks(self):
        ops = checkout_operations([{"key": "a", "code": "1"}, {"key": "b", "code": "2"}], [{"key": "a", "code": "1"}])
        self.assertEqual(ops["delete"], ["b"])
        self.assertEqual(ops["order"], ["a"])


OLD_TREE = json.loads((Path(__file__).parent / "fixtures" / "version_tree_schema2.json").read_text())


class MigrationTests(unittest.TestCase):
    def test_migrate_active_version_becomes_v1(self):
        store = migrate_version_tree(OLD_TREE)
        self.assertTrue(store["migrated"])
        self.assertEqual(store["undo"], [])
        story = store["stories"]["W1"]
        self.assertEqual((story["name"], story["steps"], story["built"]), ("Churn plan", ["prepare", "score"], True))
        self.assertEqual(store["request"], "predict churn")
        validate_store(store)

    def test_migrate_letters_become_named_variants_in_order(self):
        store = migrate_version_tree(OLD_TREE)
        prepare = store["steps"]["prepare"]
        self.assertEqual([prepare["variants"][v]["code"] for v in prepare["order"]], ["df = data", "df = data.dropna()"])
        self.assertEqual({prepare["variants"][v]["source"] for v in prepare["order"]}, {"migrated"})
        self.assertEqual(store["stories"]["W1"]["picks"], {"prepare": "v2", "score": "v1"})

    def test_migrate_empty_labels_get_distinct_names(self):
        prepare = migrate_version_tree(OLD_TREE)["steps"]["prepare"]
        self.assertEqual([prepare["variants"][v]["name"] for v in prepare["order"]], ["Prepare", "Prepare (B)"])

    def test_migrate_unsaved_cell_code_becomes_edit_variant(self):
        tree = copy.deepcopy(OLD_TREE)
        active = tree["versions"][tree["active_id"]]
        next(cell for cell in active["cells"] if cell["key"] == "score")["code"] = "s = 2"
        store = migrate_version_tree(tree)
        score = store["steps"]["score"]
        picked = score["variants"][store["stories"]["W1"]["picks"]["score"]]
        self.assertEqual((picked["name"], picked["code"]), ("Score (edited)", "s = 2"))

    def test_migrate_cell_without_alternatives_gets_one_variant(self):
        tree = copy.deepcopy(OLD_TREE)
        del tree["alternatives"]["score"]
        store = migrate_version_tree(tree)
        self.assertEqual(store["steps"]["score"]["variants"]["v1"]["code"], "s = 1")

    def test_migrate_schema1_gives_empty_store(self):
        self.assertEqual(migrate_version_tree({"schema": 1, "versions": {}}), empty_store())

    def test_migrate_empty_tree_gives_empty_store(self):
        self.assertEqual(migrate_version_tree({**OLD_TREE, "versions": {}, "active_id": None}), empty_store())


class ApplyOperationTests(unittest.TestCase):
    def test_load_migrates_old_tree(self):
        result = apply_operation({"operation": "load", "store": None, "old_tree": OLD_TREE})
        self.assertTrue(result["migrated"])
        self.assertNotIn("migrated", result["store"])
        self.assertEqual(result["active"], "W1")

    def test_load_without_anything_is_empty(self):
        result = apply_operation({"operation": "load"})
        self.assertIsNone(result["active"])
        self.assertFalse(result["migrated"])

    def test_start_then_sync(self):
        result = apply_operation({"operation": "start", "snapshot": plan_snapshot({})})
        result = apply_operation({"operation": "sync", "store": result["store"], "snapshot": plan_snapshot({"prepare": "a"}), "label": "Created"})
        self.assertTrue(result["steps"]["prepare"]["variants"]["v1"]["has_code"])

    def test_switch_returns_checkout_and_story(self):
        store = two_stories()
        store = sync(store, plan_snapshot({"prepare": "df = data"}, extra_step=False), "Removed Score")
        current = story_snapshot(store, "W2")["cells"]
        result = apply_operation({"operation": "switch", "store": store, "story_id": "W1", "snapshot": story_snapshot(store, "W2"), "current_cells": current})
        self.assertEqual(result["active"], "W1")
        self.assertEqual(result["checkout"]["insert"][0]["key"], "score")
        self.assertEqual([c["key"] for c in result["story"]["cells"]], ["prepare", "score"])

    def test_pick_returns_checkout_with_new_code(self):
        store, new_id = add_variant(two_stories(), "prepare", "Drop nulls", "", "df = data.dropna()", "refine", select=False)
        snap = story_snapshot(store, "W2")
        result = apply_operation({"operation": "pick", "store": store, "step_id": "prepare", "variant_id": new_id, "snapshot": snap, "current_cells": snap["cells"]})
        self.assertEqual(result["checkout"]["update"], [{"key": "prepare", "code": "df = data.dropna()"}])

    def test_apply_cells_select_false_keeps_cells(self):
        store = two_stories()
        snap = story_snapshot(store, "W2")
        result = apply_operation({"operation": "apply_cells", "store": store, "snapshot": snap, "current_cells": snap["cells"],
                                  "cells": {"score": "s = 2"}, "name": "Planner revision", "source": "review", "select": False})
        self.assertNotIn("checkout", result)
        self.assertEqual(result["picks"]["score"], "v1")
        self.assertEqual(result["steps"]["score"]["variants"]["v2"]["name"], "Planner revision")

    def test_apply_cells_select_true_checks_out(self):
        store = two_stories()
        snap = story_snapshot(store, "W2")
        result = apply_operation({"operation": "apply_cells", "store": store, "snapshot": snap, "current_cells": snap["cells"],
                                  "cells": {"score": "s = 2"}, "name": "Planner revision", "source": "review", "select": True})
        self.assertEqual(result["checkout"]["update"], [{"key": "score", "code": "s = 2"}])

    def test_apply_cells_with_revised_plan_adds_and_removes_steps(self):
        store = started({"prepare": "df = data", "score": "s = 1"})
        base = story_snapshot(store, "W1")
        revised = copy.deepcopy(base["plan"])
        revised["steps"] = [revised["steps"][0], {"id": "report", "title": "Report", "purpose": "Report.", "depends_on": ["prepare"]}]
        result = apply_operation({"operation": "apply_cells", "store": store, "snapshot": base, "current_cells": base["cells"], "plan": revised,
                                  "cells": {"prepare": "df = data.dropna()", "report": "print(df)"}, "name": "Plan revision", "source": "review", "select": True})
        self.assertEqual(result["story_steps"], ["prepare", "report"])
        self.assertEqual(result["steps"]["report"]["order"], ["v1"])
        self.assertEqual(result["steps"]["prepare"]["variants"][result["picks"]["prepare"]]["name"], "Plan revision")
        self.assertEqual(result["checkout"]["delete"], ["score"])
        self.assertEqual([c["key"] for c in result["checkout"]["insert"]], ["report"])

    def test_planner_rewrite_warns_the_steps_that_read_it(self):
        # The planner path's "check their code" already exists: new code for a step is a
        # new variant, so a later step built on the old one gets the ⚠ warning with
        # ASK AI TO ADAPT IT (the same downstream review the cell AI uses).
        store = started({"prepare": "df = data", "score": "s = df.mean()"})
        base = story_snapshot(store, "W1")
        result = apply_operation({"operation": "apply_cells", "store": store, "snapshot": base, "current_cells": base["cells"],
                                  "cells": {"prepare": "df = data.fillna(0)"}, "name": "Plan revision", "source": "review", "select": True})
        rows = result["warning_sources"]
        self.assertEqual([(row["upstream"], row["now"]) for row in rows["score"]], [("prepare", "Plan revision")])

    def test_planner_rewrite_does_not_warn_a_step_that_ignores_it(self):
        store = started({"prepare": "df = data", "score": "s = 1"})
        base = story_snapshot(store, "W1")
        result = apply_operation({"operation": "apply_cells", "store": store, "snapshot": base, "current_cells": base["cells"],
                                  "cells": {"prepare": "df = data.fillna(0)"}, "name": "Plan revision", "source": "review", "select": True})
        self.assertNotIn("score", result["warning_sources"])

    def test_undo_returns_checkout(self):
        store, _ = add_variant(two_stories(), "prepare", "Drop nulls", "", "x", "refine")
        result = apply_operation({"operation": "undo", "store": store, "current_cells": story_snapshot(store, "W2")["cells"]})
        self.assertEqual(result["checkout"]["update"], [{"key": "prepare", "code": "df = data"}])

    def test_save_as_new_and_rename(self):
        snap = story_snapshot(started(), "W1")
        result = apply_operation({"operation": "save_as_new", "store": started(), "snapshot": snap})
        result = apply_operation({"operation": "rename_story", "store": result["store"], "story_id": "W2", "name": "Careful"})
        self.assertEqual([s["name"] for s in result["stories"]], ["Churn plan", "Careful"])

    def test_unknown_operation_raises(self):
        with self.assertRaises(ValueError):
            apply_operation({"operation": "fly", "store": started()})

    def test_entry_point_prints_json(self):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            stories_operation_in_notebook(json.dumps({"operation": "load", "store": started()}))
        self.assertEqual(json.loads(out.getvalue())["active"], "W1")


class ReviewFixTests(unittest.TestCase):
    def test_undo_after_switch_only_switches_back(self):
        store = two_stories()
        edited = plan_snapshot({"prepare": "df = data.copy()", "score": "s = 1"})
        store = switch(store, "W1", edited)
        store = undo(store)
        self.assertEqual(store["active"], "W2")
        picked = store["stories"]["W2"]["picks"]["prepare"]
        self.assertEqual(store["steps"]["prepare"]["variants"][picked]["code"], "df = data.copy()")

    def test_switch_to_same_story_adds_no_undo(self):
        store = two_stories()
        before = len(store["undo"])
        self.assertEqual(len(switch(store, "W2", story_snapshot(store, "W2"))["undo"]), before)

    def test_own_edit_variant_is_edited_in_place_after_moving_on(self):
        # Fork only when needed: coming back to your own edit does not pile up copies.
        store = sync(started(), plan_snapshot({"prepare": "a2"}), "Edit")
        store = pick(store, "prepare", "v1")
        store = pick(store, "prepare", "v2")
        store = sync(store, plan_snapshot({"prepare": "a3"}), "Edit")
        self.assertEqual(store["steps"]["prepare"]["order"], ["v1", "v2"])
        self.assertEqual(store["steps"]["prepare"]["variants"]["v2"]["code"], "a3")

    def test_editing_an_ai_variant_makes_a_new_variant(self):
        store, new_id = add_variant(started(), "prepare", "Drop nulls", "", "df = data.dropna()", "review")
        store = sync(store, plan_snapshot({"prepare": "df = data.dropna(how='all')"}), "Edit")
        self.assertEqual(store["steps"]["prepare"]["variants"][new_id]["code"], "df = data.dropna()")
        self.assertEqual(store["steps"]["prepare"]["variants"][store["stories"]["W1"]["picks"]["prepare"]]["name"], "Drop nulls (edited)")

    def test_edit_after_switch_back_makes_new_variant(self):
        store = save_as_new(sync(started(), plan_snapshot({"prepare": "a2"}), "Edit"))
        store = switch(store, "W1", story_snapshot(store, "W2"))
        store = switch(store, "W2", story_snapshot(store, "W1"))
        store = sync(store, plan_snapshot({"prepare": "a3"}), "Edit")
        self.assertEqual(store["steps"]["prepare"]["variants"]["v2"]["code"], "a2")

    def test_undo_with_unsaved_edit_keeps_edit_first(self):
        store = two_stories()
        result = apply_operation({"operation": "undo", "store": store, "snapshot": plan_snapshot({"prepare": "typed", "score": "s = 1"}),
                                  "current_cells": plan_snapshot({"prepare": "typed", "score": "s = 1"})["cells"]})
        picked = result["picks"]["prepare"]
        self.assertEqual(result["store"]["steps"]["prepare"]["variants"][picked]["code"], "typed")
        self.assertIn("Undo again", result["notice"])
        self.assertNotIn("checkout", result)

    def test_undo_without_edit_undoes(self):
        store, _ = add_variant(two_stories(), "prepare", "Drop nulls", "", "x", "refine")
        snap = story_snapshot(store, "W2")
        result = apply_operation({"operation": "undo", "store": store, "snapshot": snap, "current_cells": snap["cells"]})
        self.assertEqual(result["picks"]["prepare"], "v1")
        self.assertNotIn("notice", result)

    def test_plan_revision_keeps_copied_generated_cell(self):
        store = started({"prepare": "df = data", "score": "s = 1"})
        base = plan_snapshot({"prepare": "df = data", "score": "s = 1"})
        base["cells"].append({"key": "score#2", "title": "Score", "code": "s = 9", "aif": {"id": "score"}, "output": ""})
        store = sync(store, base, "Copied a cell")
        revised = copy.deepcopy(base["plan"])
        revised["steps"][0]["purpose"] = "Prepare again."
        result = apply_operation({"operation": "apply_cells", "store": store, "snapshot": base, "current_cells": base["cells"], "plan": revised,
                                  "cells": {"prepare": "df = data2"}, "name": "Plan revision", "source": "review", "select": True})
        self.assertEqual(result["checkout"]["delete"], [])
        self.assertIn("score#2", result["story_steps"])


class WorkflowViewTests(unittest.TestCase):
    def test_new_plan_is_workflow_w1(self):
        result = view(started())
        self.assertEqual(result["active"], "W1")
        self.assertEqual(save_as_new(started())["active"], "W2")

    def test_variant_lists_workflows_that_use_it(self):
        store, _ = add_variant(two_stories(), "prepare", "Drop nulls", "", "x", "refine")
        variants = view(store)["steps"]["prepare"]["variants"]
        self.assertEqual(variants["v1"]["used_in"], ["W1"])
        self.assertEqual(variants[store["stories"]["W2"]["picks"]["prepare"]]["used_in"], ["W2"])


class SmallFixTests(unittest.TestCase):
    def test_edit_description_names_its_source_once(self):
        store = sync(started(), plan_snapshot({"prepare": "a2"}), "Edit")
        self.assertEqual(store["steps"]["prepare"]["variants"]["v2"]["description"], "Based on Prepare")

    def test_load_renames_old_v_ids_to_w(self):
        store = two_stories()
        old = json.loads(json.dumps(store).replace('"W1"', '"V1"').replace('"W2"', '"V2"').replace("Copy of W1", "Copy of V1").replace("Saved W2", "Saved V2"))
        result = apply_operation({"operation": "load", "store": old})
        self.assertEqual(result["active"], "W2")
        self.assertEqual([item["id"] for item in result["stories"]], ["W1", "W2"])
        self.assertEqual(result["stories"][1]["name"], "Copy of W1")
        self.assertNotIn('"V1"', json.dumps(result["store"]))
        self.assertNotIn("Saved V2", json.dumps(result["store"]))
        self.assertEqual(undo(result["store"])["active"], "W1")


class QaFixTests(unittest.TestCase):
    def with_variant(self, prepare_new, score="s = len(df)"):
        store = started({"prepare": "df = data  # load", "score": score})
        store["steps"]["prepare"]["variants"]["v2"] = {
            "name": "Prepare (edited)", "description": "", "code": prepare_new, "source": "edit", "built_on": {}, "created_at": "",
        }
        store["steps"]["prepare"]["order"].append("v2")
        store["steps"]["prepare"]["next_id"] = 3
        store["stories"]["W1"]["picks"]["prepare"] = "v2"
        return view(store)["warnings"]

    def test_comment_only_edit_upstream_gives_no_warning(self):
        self.assertEqual(self.with_variant("df = data  # loaded from disk"), {})

    def test_edit_to_a_value_the_step_does_not_read_gives_no_warning(self):
        self.assertEqual(self.with_variant("df = data\nnote = 'x'", score="s = 1"), {})

    def test_edit_to_a_value_the_step_reads_still_warns(self):
        self.assertIn("score", self.with_variant("df = data.dropna()"))

    def test_rename_rejects_another_workflows_name(self):
        store = two_stories()
        with self.assertRaises(ValueError):
            rename_story(store, "W2", store["stories"]["W1"]["name"])

    def test_rename_caps_length_and_same_name_adds_no_undo(self):
        store = two_stories()
        renamed = rename_story(store, "W2", "x" * 500)
        self.assertLessEqual(len(renamed["stories"]["W2"]["name"]), 60)
        before = len(renamed["undo"])
        self.assertEqual(len(rename_story(renamed, "W2", renamed["stories"]["W2"]["name"])["undo"]), before)

    def test_pitch_is_dropped_once_the_workflow_changes(self):
        store = started({"prepare": "df = data", "score": "s = 1"})
        store["stories"]["W1"]["pitch"] = "Uses the arithmetic mean."
        store, _ = add_variant(store, "prepare", "Other", "", "df = other", "review", select=False)
        store = pick(store, "prepare", "v2")
        self.assertEqual(store["stories"]["W1"]["pitch"], "")


class WorkflowStartTests(unittest.TestCase):
    POOL = [{"id": "load", "title": "Load", "purpose": "p", "variants": [{"id": "main", "name": "Load", "description": ""}], "question": ""},
            {"id": "clean", "title": "Clean", "purpose": "p", "depends_on": ["load"], "question": "Drop or fill?",
             "variants": [{"id": "drop", "name": "Drop rows", "description": "Simpler."}, {"id": "fill", "name": "Fill", "description": "Keeps rows."}]}]
    FLOWS = [{"name": "Drop", "pitch": "Simpler", "picks": {"load": "main", "clean": "drop"}},
             {"name": "Fill", "pitch": "Keeps rows", "picks": {"load": "main", "clean": "fill"}}]
    EMPTY = {"plan": {"request": "r", "title": "T", "steps": []}, "cells": []}

    def begin(self, chosen=0):
        snap = {"plan": {"request": "r", "title": "T", "steps": self.POOL}, "cells": []}
        return start(empty_store(), snap, pool=self.POOL, workflows=self.FLOWS, chosen=chosen)

    def test_one_workflow_per_planner_workflow_only_chosen_built(self):
        result = view(self.begin(chosen=1))
        self.assertEqual([(s["id"], s["name"], s["built"]) for s in result["stories"]], [("W1", "Drop", False), ("W2", "Fill", True)])
        self.assertEqual(result["active"], "W2")
        self.assertEqual(result["stories"][0]["pitch"], "Simpler")

    def test_shared_step_is_one_variant_and_choices_are_two(self):
        store = self.begin()
        self.assertEqual(len(store["steps"]["load"]["variants"]), 1)
        self.assertEqual([v["name"] for v in store["steps"]["clean"]["variants"].values()], ["Drop rows", "Fill"])
        self.assertEqual([v["description"] for v in store["steps"]["clean"]["variants"].values()], ["Simpler.", "Keeps rows."])
        self.assertEqual(store["steps"]["clean"]["question"], "Drop or fill?")

    def test_write_missing_builds_and_keeps_partial_progress(self):
        store = switch(self.begin(), "W2", self.EMPTY)
        store = write_missing(store, {"load": "x = 1"})
        self.assertFalse(store["stories"]["W2"]["built"])
        store = write_missing(store, {"clean": "y = 2"})
        self.assertTrue(store["stories"]["W2"]["built"])
        self.assertEqual(view(store)["undo_label"], "Built W2")

    def test_write_missing_never_overwrites_written_code(self):
        store = write_missing(self.begin(), {"load": "a"})
        store = write_missing(store, {"load": "b"})
        self.assertEqual(store["steps"]["load"]["variants"]["v1"]["code"], "a")

    def test_write_missing_refuses_when_another_workflow_is_open(self):
        # Built for W2, but an Undo during the build made W1 current.
        with self.assertRaises(ValueError):
            write_missing(self.begin(), {"clean": "stratified"}, story_id="W2")

    def test_write_missing_skips_a_step_whose_pick_changed(self):
        store = switch(self.begin(), "W2", self.EMPTY)
        store = write_missing(store, {"load": "x", "clean": "y"}, story_id="W2", variants={"load": "v1", "clean": "other"})
        self.assertEqual(store["steps"]["load"]["variants"]["v1"]["code"], "x")
        self.assertTrue(all(v["code"] is None for v in store["steps"]["clean"]["variants"].values()))

    def test_write_into_fills_a_workflow_you_are_not_on(self):
        store = self.begin()  # W1 is open; W2 (Fill) was never built
        store = write_missing(store, {"load": "x = 1", "clean": "fill code"}, story_id="W2", other_story=True)
        self.assertEqual(store["active"], "W1")
        fill = store["stories"]["W2"]["picks"]["clean"]
        self.assertEqual(store["steps"]["clean"]["variants"][fill]["code"], "fill code")
        self.assertTrue(store["stories"]["W2"]["built"])
        self.assertEqual(view(store)["undo_label"], "Wrote W2's code")

    def test_write_into_operation_never_checks_out(self):
        snap = {"plan": {"request": "r", "title": "T", "steps": self.POOL}, "cells": []}
        result = apply_operation({"operation": "write_into", "store": self.begin(), "story_id": "W2",
                                  "codes": {"load": "x = 1", "clean": "fill code"}, "variants": {"load": "v1", "clean": "v2"},
                                  "snapshot": snap, "current_cells": []})
        self.assertNotIn("checkout", result)
        self.assertEqual(result["active"], "W1")
        self.assertTrue(result["stories"][1]["built"])

    def test_last_output_is_only_the_final_steps_output(self):
        store = self.begin()
        # A stray print in an earlier step is not the workflow's result.
        store["stories"]["W1"]["outputs"] = {"load": "5 rows", "clean": ""}
        self.assertEqual(view(store)["stories"][0]["last_output"], "")
        store["stories"]["W1"]["outputs"] = {"load": "5 rows", "clean": "Students above average: Ana, Ben"}
        self.assertEqual(view(store)["stories"][0]["last_output"], "Students above average: Ana, Ben")

    def test_write_missing_operation_returns_checkout(self):
        snap = {"plan": {"request": "r", "title": "T", "steps": self.POOL}, "cells": []}
        result = apply_operation({"operation": "write_missing", "store": self.begin(), "codes": {"load": "x = 1"},
                                  "snapshot": snap, "current_cells": []})
        self.assertIn("load", [op["key"] for op in result["checkout"]["insert"]])

    def test_start_operation_reads_pool_and_workflows(self):
        snap = {"plan": {"request": "r", "title": "T", "steps": self.POOL}, "cells": []}
        result = apply_operation({"operation": "start", "store": empty_store(), "snapshot": snap,
                                  "pool": self.POOL, "workflows": self.FLOWS, "chosen": 0})
        self.assertEqual([s["id"] for s in result["stories"]], ["W1", "W2"])
        self.assertEqual(result["active"], "W1")

    def test_single_plan_start_unchanged(self):
        self.assertEqual(view(started())["stories"][0]["built"], True)


if __name__ == "__main__":
    unittest.main()


class AutoNameTests(unittest.TestCase):
    """An unrenamed copy is named after how it differs ("W1 + Drop nulls"); a name the user gives stays."""

    def op(self, store, **request):
        snap = story_snapshot(store, store["active"])
        return apply_operation({"store": store, "snapshot": snap, "current_cells": snap["cells"], **request})

    def copy_with_variant(self):
        result = self.op(started({"prepare": "df = data", "score": "s = 1"}), operation="save_as_new")
        store, variant = add_variant(result["store"], "prepare", "Drop nulls", "", "x", "refine")
        return store, variant

    def test_identical_copy_is_copy_of(self):
        result = self.op(started(), operation="save_as_new")
        self.assertEqual(result["stories"][1]["name"], "Copy of W1")

    def test_copy_named_after_the_variant_it_picks(self):
        store, _ = self.copy_with_variant()
        result = self.op(store, operation="load")
        self.assertEqual(result["stories"][1]["name"], "W1 + Drop nulls")

    def test_going_back_to_the_same_picks_is_copy_of_again(self):
        store, _ = self.copy_with_variant()
        result = self.op(store, operation="pick", step_id="prepare", variant_id="v1")
        self.assertEqual(result["stories"][1]["name"], "Copy of W1")

    def test_added_and_removed_steps_are_named(self):
        result = self.op(started({"prepare": "df = data", "score": "s = 1"}), operation="save_as_new")
        store = sync(result["store"], {"plan": {"request": "predict churn", "title": "Churn plan", "steps": [
            {"id": "prepare", "title": "Prepare", "purpose": "p"},
            {"id": "plot", "title": "Plot scores", "purpose": "p", "depends_on": ["prepare"]},
        ]}, "cells": [{"key": "prepare", "title": "Prepare", "code": "df = data"}]}, "Changed plan")
        result = self.op(store, operation="load")
        self.assertEqual(result["stories"][1]["name"], "W1 + Plot scores, no Score")

    def test_renamed_copy_keeps_its_name(self):
        store, _ = self.copy_with_variant()
        renamed = self.op(store, operation="rename_story", story_id="W2", name="Careful")["store"]
        result = self.op(renamed, operation="pick", step_id="prepare", variant_id="v1")
        self.assertEqual(result["stories"][1]["name"], "Careful")
        # Renaming it to a "W1 + …" name on purpose is kept as typed, too.
        again = self.op(result["store"], operation="rename_story", story_id="W2", name="W1 + mine")
        self.assertEqual(again["stories"][1]["name"], "W1 + mine")
        self.assertEqual(self.op(again["store"], operation="load")["stories"][1]["name"], "W1 + mine")

    def test_a_name_given_when_saving_is_kept(self):
        store = save_as_new(started({"prepare": "df = data", "score": "s = 1"}), "Careful")
        store, _ = add_variant(store, "prepare", "Drop nulls", "", "x", "refine")
        self.assertEqual(self.op(store, operation="load")["stories"][1]["name"], "Careful")

    def test_auto_names_stay_unique_and_short(self):
        store, _ = self.copy_with_variant()
        store = rename_story(store, "W1", "W1 + Drop nulls")
        result = self.op(store, operation="load")
        self.assertEqual(result["stories"][1]["name"], "W1 + Drop nulls (2)")
        long_store, _ = add_variant(self.op(started({"prepare": "df = data", "score": "s = 1"}), operation="save_as_new")["store"],
                                    "prepare", "x" * 80, "", "x", "refine")
        self.assertLessEqual(len(self.op(long_store, operation="load")["stories"][1]["name"]), 60)

    def test_planner_workflows_and_old_stores_are_not_renamed(self):
        result = self.op(started(), operation="load")
        self.assertEqual(result["stories"][0]["name"], "Churn plan")
        old = save_as_new(started({"prepare": "df = data", "score": "s = 1"}))
        for key in ("copy_of", "auto_name"):
            old["stories"]["W2"].pop(key)
        old, _ = add_variant(old, "prepare", "Drop nulls", "", "x", "refine")
        self.assertEqual(self.op(old, operation="load")["stories"][1]["name"], "Copy of W1")
