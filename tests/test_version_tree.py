"""Branching plan and generated-cell history."""

import copy
import json
import unittest

from jupyter_ai_first.version_tree import (
    MAX_VERSIONS,
    apply_operation,
    checkout_operations,
    comparison_branches,
    commit,
    empty_tree,
    add_alternative,
    amend,
    choose_alternative,
    record_review,
    remove_alternative,
    step_warnings,
    warning_sources,
    switch,
    tree_view,
    validate_tree,
)


def snapshot(code="df = data", *, title="Plan", output="", extra_step=False):
    steps = [{"id": "prepare", "title": "Prepare", "purpose": "Prepare data.", "outputs": ["df"]}]
    if extra_step:
        steps.append({"id": "score", "title": "Score", "purpose": "Score data.", "depends_on": ["prepare"]})
    return {
        "plan": {"request": "analyze", "title": title, "steps": steps},
        "cells": [{"key": "prepare", "title": "Prepare", "code": code, "aif": {"id": "prepare", "outputs": ["df"]}, "output": output}],
    }


def started():
    tree, version_id, _created = commit(empty_tree(), snapshot(), label="Initial")
    return tree, version_id


class CommitTests(unittest.TestCase):
    def test_first_commit_is_active_root(self):
        tree, version_id = started()
        self.assertEqual((version_id, tree["active_id"]), ("v1", "v1"))
        self.assertIsNone(tree["versions"]["v1"]["parent_id"])

    def test_change_creates_child_on_same_branch(self):
        tree, first = started()
        tree, second, created = commit(tree, snapshot("df = data.copy()"), label="Copy")
        self.assertTrue(created)
        self.assertEqual(tree["versions"][second]["parent_id"], first)
        self.assertEqual(tree["versions"][second]["branch"], "Main")

    def test_same_code_does_not_create_version_but_refreshes_output(self):
        tree, version_id = started()
        tree, same, created = commit(tree, snapshot(output="3 rows"), label="Run")
        self.assertFalse(created)
        self.assertEqual(same, version_id)
        self.assertEqual(tree["versions"][version_id]["cells"][0]["output"], "3 rows")

    def test_operations_do_not_mutate_input_tree(self):
        tree, _version_id = started()
        before = copy.deepcopy(tree)
        commit(tree, snapshot("df = 1"), label="Edit")
        self.assertEqual(tree, before)

    def test_history_limit_fails_visibly(self):
        tree, _version_id = started()
        for index in range(MAX_VERSIONS - 1):
            tree, _created_id, _created = commit(tree, snapshot(f"df = {index}"), label="Edit")
        with self.assertRaisesRegex(ValueError, "limit"):
            commit(tree, snapshot("df = 'too many'"), label="Edit")


class BranchingTests(unittest.TestCase):
    def test_editing_an_old_version_starts_a_branch(self):
        tree, first = started()
        tree, second, _created = commit(tree, snapshot("df = 2"), label="Second")
        tree = switch(tree, first)
        tree, third, _created = commit(tree, snapshot("df = 3"), label="Third")
        self.assertEqual(tree["versions"][third]["parent_id"], first)
        self.assertNotEqual(tree["versions"][third]["branch"], tree["versions"][second]["branch"])
        self.assertEqual(tree["versions"][second]["cells"][0]["code"], "df = 2")

    def test_review_apply_activates_revision_and_keeps_base(self):
        tree, first = started()
        tree, base, candidate = record_review(tree, base=snapshot(), candidate=snapshot("df = clean"), chosen="revision", label="Clean")
        self.assertEqual(base, first)
        self.assertEqual(tree["active_id"], candidate)
        self.assertEqual(tree["versions"][candidate]["parent_id"], first)

    def test_review_keep_preserves_unchosen_revision(self):
        tree, first = started()
        results = [{"name": "score", "state": "different"}]
        tree, _base, candidate = record_review(tree, base=snapshot(), candidate=snapshot("df = clean"), chosen="keep", label="Clean", results=results)
        self.assertEqual(tree["active_id"], first)
        self.assertEqual(tree["versions"][candidate]["label"], "Alternative: Clean")
        self.assertEqual(tree["versions"][candidate]["results"], results)

    def test_continuing_after_saved_alternative_stays_on_branch(self):
        tree, first = started()
        tree, _base, alternative = record_review(tree, base=snapshot(), candidate=snapshot("df = clean"), chosen="keep", label="Clean")
        tree, continued, _created = commit(tree, snapshot("df = next"), label="Continue")
        self.assertEqual(tree["versions"][continued]["branch"], "Main")
        rows = {row["id"]: row for row in tree_view(tree)}
        self.assertEqual((rows[continued]["depth"], rows[alternative]["depth"]), (0, 1))
        self.assertEqual([row["id"] for row in tree_view(tree)], [first, continued, alternative])

    def test_review_saves_unsaved_base_before_branching(self):
        tree, first = started()
        tree, base, candidate = record_review(tree, base=snapshot("df = manual"), candidate=snapshot("df = ai"), chosen="revision", label="AI")
        self.assertNotEqual(base, first)
        self.assertEqual(tree["versions"][base]["cells"][0]["code"], "df = manual")
        self.assertEqual(tree["versions"][candidate]["parent_id"], base)

    def test_tree_view_indents_later_children_and_marks_active_path(self):
        tree, first = started()
        tree, second, _created = commit(tree, snapshot("df = 2"), label="Second")
        tree = switch(tree, first)
        tree, third, _created = commit(tree, snapshot("df = 3"), label="Third")
        rows = {row["id"]: row for row in tree_view(tree)}
        self.assertEqual([row["id"] for row in tree_view(tree)], [first, second, third])
        self.assertEqual((rows[second]["depth"], rows[third]["depth"]), (0, 1))
        self.assertTrue(rows[first]["on_active_path"])
        self.assertFalse(rows[second]["on_active_path"])
        self.assertEqual(rows[third]["summary"], "1 cell changed")


class CheckoutTests(unittest.TestCase):
    def test_checkout_describes_delete_update_insert_and_order(self):
        operations = checkout_operations(
            [{"key": "a", "code": "1"}, {"key": "b", "code": "2"}, {"key": "gone", "code": "3"}],
            [{"key": "b", "code": "2"}, {"key": "new", "code": "4", "aif": {"id": "new"}}, {"key": "a", "code": "9"}],
        )
        self.assertEqual(operations["delete"], ["gone"])
        self.assertEqual(operations["update"], [{"key": "a", "code": "9"}])
        self.assertEqual(operations["insert"][0]["key"], "new")
        self.assertEqual(operations["order"], ["b", "new", "a"])

    def test_checkout_updates_a_changed_contract_when_code_is_the_same(self):
        operations = checkout_operations(
            [{"key": "a", "code": "1", "aif": {"id": "a", "title": "Old"}}],
            [{"key": "a", "code": "1", "aif": {"id": "a", "title": "New"}}],
        )
        self.assertEqual(operations["update"], [])
        self.assertEqual(operations["relabel"], [{"key": "a", "aif": {"id": "a", "title": "New"}}])

    def test_comparison_uses_each_versions_saved_code(self):
        tree, first = started()
        tree, second, _created = commit(tree, snapshot("df = 2"), label="Second")
        branches = comparison_branches(tree, first, second)
        self.assertEqual([branch["cells"][0]["code"] for branch in branches], ["df = data", "df = 2"])


class StoredTreeTests(unittest.TestCase):
    def test_tree_round_trips_through_notebook_json(self):
        tree, _version_id = started()
        self.assertEqual(validate_tree(json.loads(json.dumps(tree))), tree)

    def test_invalid_trees_are_rejected(self):
        tree, first = started()
        for broken in (
            {"schema": 99},
            {**tree, "active_id": "missing"},
            {**tree, "versions": {first: {**tree["versions"][first], "parent_id": first}}},
        ):
            with self.subTest(broken=broken), self.assertRaises(ValueError):
                validate_tree(broken)

    def test_operation_api_switch_returns_checkout(self):
        tree, first = started()
        tree, _second, _created = commit(tree, snapshot("df = 2"), label="Second")
        result = apply_operation({
            "operation": "switch", "tree": tree, "version_id": first,
            "current_cells": [{"key": "prepare", "code": "df = 2"}],
        })
        self.assertEqual(result["active_id"], first)
        self.assertEqual(result["checkout"]["update"], [{"key": "prepare", "code": "df = data"}])

    def test_review_branch_can_return_multi_cell_checkout(self):
        tree, _first = started()
        result = apply_operation({
            "operation": "review", "tree": tree, "base": snapshot(), "candidate": snapshot("df = clean"),
            "chosen": "revision", "label": "Clean", "current_cells": [{"key": "prepare", "code": "df = data"}],
        })
        self.assertEqual(result["version"]["id"], result["active_id"])
        self.assertEqual(result["checkout"]["update"], [{"key": "prepare", "code": "df = clean"}])


if __name__ == "__main__":
    unittest.main()


class CheckpointTests(unittest.TestCase):
    def test_amend_never_adds_versions(self):
        tree, v1 = started()
        for out in ("1", "2", "3", "4", "5"):
            tree, active = amend(tree, snapshot(output=out))
        self.assertEqual((active, len(tree["versions"])), (v1, 1))
        self.assertEqual(tree["versions"][v1]["cells"][0]["output"], "5")

    def test_amend_adds_new_cell_without_touching_edited_code(self):
        tree, v1 = started()
        grown = snapshot(code="df = edited", extra_step=True)
        grown["cells"].append({"key": "score", "title": "Score", "code": "s = 1", "aif": {"id": "score"}, "output": ""})
        tree, _ = amend(tree, grown)
        cells = {c["key"]: c["code"] for c in tree["versions"][v1]["cells"]}
        self.assertEqual(cells, {"prepare": "df = data", "score": "s = 1"})
        self.assertEqual([step["id"] for step in tree["versions"][v1]["plan"]["steps"]], ["prepare", "score"])

    def test_amend_on_empty_tree_creates_root(self):
        tree, active = amend(empty_tree(), snapshot())
        self.assertEqual((active, tree["versions"][active]["label"], tree["versions"][active]["kind"]), ("v1", "Started plan", "plan"))

    def test_switch_with_edits_saves_once(self):
        tree, v1 = started()
        tree, _v2, _ = commit(tree, snapshot(code="df = v2"), label="Revised Prepare", kind="cell")
        out = apply_operation({"operation": "switch", "tree": tree, "version_id": v1, "snapshot": snapshot(code="df = v2")})
        self.assertEqual((out["active_id"], len(out["tree"]["versions"])), (v1, 2))
        out = apply_operation({"operation": "switch", "tree": tree, "version_id": v1, "snapshot": snapshot(code="df = typed")})
        self.assertEqual(len(out["tree"]["versions"]), 3)
        self.assertEqual(out["active_id"], v1)

    def test_schema_1_history_is_discarded(self):
        old = {"schema": 1, "active_id": "v1", "next_number": 2, "branch_count": 1, "versions": {}}
        checked = validate_tree(old)
        self.assertEqual((checked["schema"], checked["versions"], checked.get("discarded_old_history")), (2, {}, True))

    def test_restore_operation_is_gone(self):
        tree, _ = started()
        with self.assertRaises(ValueError):
            apply_operation({"operation": "restore", "tree": tree, "version_id": "v1"})

    def test_discard_notice_is_reported_once_not_stored(self):
        old = {"schema": 1, "active_id": "v1", "next_number": 2, "branch_count": 1, "versions": {}}
        out = apply_operation({"operation": "load", "tree": old})
        self.assertTrue(out["discarded_old_history"])
        self.assertNotIn("discarded_old_history", out["tree"])


def two_steps():
    two = snapshot(extra_step=True)
    two["cells"].append({"key": "score", "title": "Score", "code": "s = df", "aif": {"id": "score"}, "output": ""})
    return two


class AlternativeTests(unittest.TestCase):
    def test_first_cell_becomes_alternative_a(self):
        tree, v1 = started()
        self.assertEqual(tree["alternatives"]["prepare"]["order"], ["A"])
        self.assertEqual(tree["alternatives"]["prepare"]["items"]["A"]["source"], "planner")
        self.assertEqual(tree["versions"][v1]["choices"], {"prepare": "A"})

    def test_amended_cell_becomes_alternative_a(self):
        tree, _ = started()
        tree, active = amend(tree, two_steps())
        self.assertEqual(tree["versions"][active]["choices"], {"prepare": "A", "score": "A"})

    def test_hand_edit_updates_current_alternative(self):
        tree, _ = started()
        tree, _, _ = commit(tree, snapshot(code="df = typed"), label="Revised plan", kind="plan")
        alts = tree["alternatives"]["prepare"]
        self.assertEqual((alts["order"], alts["items"]["A"]["code"]), (["A"], "df = typed"))

    def test_add_and_choose_alternative(self):
        tree, _ = started()
        tree, vb, letter = add_alternative(tree, snapshot(), step_id="prepare", code="df = other", label="Other", source="plus-blank")
        self.assertEqual((letter, tree["versions"][vb]["choices"]["prepare"]), ("B", "B"))
        self.assertEqual(tree["versions"][vb]["label"], "Prepare: added approach B")
        tree, va = choose_alternative(tree, snapshot(code="df = other"), step_id="prepare", letter="A")
        self.assertEqual(tree["versions"][va]["cells"][0]["code"], "df = data")
        self.assertEqual(tree["versions"][va]["label"], "Prepare: using approach A")

    def test_choosing_keeps_hand_edits_in_the_alternative_left(self):
        tree, _ = started()
        tree, _, _ = add_alternative(tree, snapshot(), step_id="prepare", code="df = other", label="Other", source="plus-blank")
        tree, _ = choose_alternative(tree, snapshot(code="df = other + typed"), step_id="prepare", letter="A")
        self.assertEqual(tree["alternatives"]["prepare"]["items"]["B"]["code"], "df = other + typed")

    def test_alternative_cap(self):
        tree, _ = started()
        for i in range(4):
            tree, _, _ = add_alternative(tree, snapshot(), step_id="prepare", code=f"df = {i}", label=str(i), source="plus-blank")
        with self.assertRaisesRegex(ValueError, "already has 5 approaches"):
            add_alternative(tree, snapshot(), step_id="prepare", code="df = 9", label="9", source="plus-blank")

    def test_upstream_choice_warns_downstream(self):
        tree, _, _ = commit(empty_tree(), two_steps(), label="Approved plan", kind="plan")
        tree, _, _ = add_alternative(tree, two_steps(), step_id="prepare", code="df = other", label="Other", source="plus-blank")
        self.assertEqual(step_warnings(tree), {"score": ["Built on \u2460 A, now using \u2460 B"]})
        self.assertEqual(tree["versions"][tree["active_id"]]["cells"][1]["code"], "s = df")
        tree, _ = choose_alternative(tree, two_steps(), step_id="prepare", letter="A")
        self.assertEqual(step_warnings(tree), {})

    def test_review_keep_both_adds_alternative(self):
        tree, _ = started()
        tree, base_id, cand_id = record_review(tree, base=snapshot(), candidate=snapshot(code="df = revised"), chosen="keep", label="Revision")
        self.assertEqual(tree["alternatives"]["prepare"]["order"], ["A", "B"])
        self.assertEqual(tree["alternatives"]["prepare"]["items"]["B"]["source"], "review")
        self.assertEqual((tree["versions"][base_id]["choices"]["prepare"], tree["versions"][cand_id]["choices"]["prepare"]), ("A", "B"))
        self.assertEqual(tree["alternatives"]["prepare"]["items"]["A"]["code"], "df = data")

    def test_operation_api_returns_step_state(self):
        tree, _ = started()
        out = apply_operation({"operation": "add_alternative", "tree": tree, "snapshot": snapshot(), "step_id": "prepare",
                               "code": "df = other", "label": "Other", "source": "plus-ai",
                               "current_cells": [{"key": "prepare", "code": "df = data"}]})
        self.assertEqual((out["letter"], out["choices"], out["warnings"]), ("B", {"prepare": "B"}, {}))
        self.assertEqual(out["alternatives"]["prepare"]["order"], ["A", "B"])
        self.assertEqual(out["checkout"]["update"], [{"key": "prepare", "code": "df = other"}])
        out = apply_operation({"operation": "choose_alternative", "tree": out["tree"], "snapshot": snapshot(code="df = other"),
                               "step_id": "prepare", "letter": "A", "current_cells": [{"key": "prepare", "code": "df = other"}]})
        self.assertEqual(out["checkout"]["update"], [{"key": "prepare", "code": "df = data"}])


class NewPlanTests(unittest.TestCase):
    def test_new_plan_resets_alternatives_and_reused_step_gets_new_code(self):
        tree, _ = started()
        tree, _, _ = add_alternative(tree, snapshot(), step_id="prepare", code="df = other", label="Other", source="plus-blank")
        plan_two = {"plan": {"request": "two", "title": "Two", "steps": [{"id": "prepare", "title": "Prepare"}]}, "cells": []}
        out = apply_operation({"operation": "commit", "tree": tree, "snapshot": plan_two, "label": "Plan: Two", "kind": "plan", "new_plan": True})
        self.assertEqual(out["alternatives"], {})
        new_cells = {**plan_two, "cells": [{"key": "prepare", "title": "Prepare", "code": "df = csv", "aif": {"id": "prepare"}, "output": ""}]}
        out = apply_operation({"operation": "amend", "tree": out["tree"], "snapshot": new_cells})
        active = out["tree"]["versions"][out["active_id"]]
        self.assertEqual([c["code"] for c in active["cells"]], ["df = csv"])
        self.assertEqual(out["alternatives"]["prepare"]["order"], ["A"])
        self.assertEqual(out["alternatives"]["prepare"]["items"]["A"]["code"], "df = csv")

    def test_plan_revision_branch_does_not_add_alternatives(self):
        tree, _ = started()
        out = apply_operation({"operation": "review", "tree": tree, "base": snapshot(), "candidate": snapshot(code="df = revised"),
                               "chosen": "revision", "label": "Plan revision", "alternatives": False})
        self.assertEqual(out["alternatives"]["prepare"]["order"], ["A"])
        self.assertEqual(out["choices"], {"prepare": "A"})


class LeftEditsTests(unittest.TestCase):
    def test_edits_saved_on_switch_are_labelled_with_their_version(self):
        tree, v1 = started()
        tree, v2, _ = commit(tree, snapshot(code="df = v2"), label="Revised", kind="cell")
        out = apply_operation({"operation": "switch", "tree": tree, "version_id": v1, "snapshot": snapshot(code="df = typed")})
        edits = [v for v in out["tree"]["versions"].values() if v["parent_id"] == v2]
        self.assertEqual([v["label"] for v in edits], ["Your edits (left v2)"])

    def test_switching_to_a_version_reports_edits_left_there(self):
        tree, v1 = started()
        tree, v2, _ = commit(tree, snapshot(code="df = v2"), label="Revised", kind="cell")
        out = apply_operation({"operation": "switch", "tree": tree, "version_id": v1, "snapshot": snapshot(code="df = typed")})
        self.assertIsNone(out["left_edits"])
        out = apply_operation({"operation": "switch", "tree": out["tree"], "version_id": v2, "snapshot": snapshot()})
        self.assertEqual(out["left_edits"], "v3")


class FoldAndRemoveTests(unittest.TestCase):
    def _with_b(self):
        tree, _ = started()
        tree, vb, _ = add_alternative(tree, snapshot(), step_id="prepare", code="df = other", label="Other", source="plus-blank")
        return tree, vb

    def test_back_to_back_switches_fold_into_one_version(self):
        tree, _ = self._with_b()
        tree, va = choose_alternative(tree, snapshot(code="df = other"), step_id="prepare", letter="A")
        count = len(tree["versions"])
        tree, vb = choose_alternative(tree, snapshot(code="df = data"), step_id="prepare", letter="B")
        tree, va2 = choose_alternative(tree, snapshot(code="df = other"), step_id="prepare", letter="A")
        self.assertEqual((va, vb, va2, len(tree["versions"])), (va, va, va, count))
        self.assertEqual(tree["versions"][va]["label"], "Prepare: using approach A")
        self.assertEqual(tree["versions"][va]["choices"]["prepare"], "A")
        self.assertEqual(tree["versions"][va]["cells"][0]["code"], "df = data")

    def test_switch_with_pending_edits_is_not_folded(self):
        tree, _ = self._with_b()
        tree, va = choose_alternative(tree, snapshot(code="df = other"), step_id="prepare", letter="A")
        tree, vb = choose_alternative(tree, snapshot(code="df = data # typed"), step_id="prepare", letter="B")
        self.assertNotEqual(va, vb)

    def test_switch_after_another_decision_is_not_folded(self):
        tree, _ = self._with_b()
        tree, va = choose_alternative(tree, snapshot(code="df = other"), step_id="prepare", letter="A")
        tree, vr, _ = commit(tree, snapshot(code="df = data", title="Revised"), label="Revised plan", kind="plan")
        tree, vb = choose_alternative(tree, snapshot(code="df = data", title="Revised"), step_id="prepare", letter="B")
        self.assertEqual(len({va, vr, vb}), 3)

    def test_remove_alternative(self):
        tree, _ = self._with_b()
        tree, _ = choose_alternative(tree, snapshot(code="df = other"), step_id="prepare", letter="A")
        count = len(tree["versions"])
        tree = remove_alternative(tree, step_id="prepare", letter="B")
        self.assertEqual(tree["alternatives"]["prepare"]["order"], ["A"])
        self.assertNotIn("B", tree["alternatives"]["prepare"]["items"])
        self.assertEqual(len(tree["versions"]), count)

    def test_cannot_remove_active_or_last_alternative(self):
        tree, _ = self._with_b()
        with self.assertRaisesRegex(ValueError, "in use"):
            remove_alternative(tree, step_id="prepare", letter="B")
        tree, _ = choose_alternative(tree, snapshot(code="df = other"), step_id="prepare", letter="A")
        tree = remove_alternative(tree, step_id="prepare", letter="B")
        with self.assertRaisesRegex(ValueError, "in use|only"):
            remove_alternative(tree, step_id="prepare", letter="A")

    def test_removed_letter_is_not_reused(self):
        tree, _ = self._with_b()
        tree, _ = choose_alternative(tree, snapshot(code="df = other"), step_id="prepare", letter="A")
        tree = remove_alternative(tree, step_id="prepare", letter="B")
        tree, _, letter = add_alternative(tree, snapshot(), step_id="prepare", code="df = third", label="Third", source="plus-blank")
        self.assertEqual(letter, "C")

    def test_old_checkpoint_using_removed_letter_does_not_overwrite_others(self):
        tree, vb = self._with_b()
        tree, va = choose_alternative(tree, snapshot(code="df = other"), step_id="prepare", letter="A")
        tree = remove_alternative(tree, step_id="prepare", letter="B")
        tree = switch(tree, vb)
        tree, _ = amend(tree, snapshot(code="df = other", output="ran"))
        self.assertEqual(tree["alternatives"]["prepare"]["items"]["A"]["code"], "df = data")

    def test_warning_sources_name_the_upstream_step(self):
        tree, _, _ = commit(empty_tree(), two_steps(), label="Approved plan", kind="plan")
        tree, _, _ = add_alternative(tree, two_steps(), step_id="prepare", code="df = other", label="Other", source="plus-blank")
        self.assertEqual(warning_sources(tree), {"score": [{"upstream": "prepare", "built": "A", "now": "B"}]})
