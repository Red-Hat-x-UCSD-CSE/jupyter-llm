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
    record_review,
    restore,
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

    def test_restore_adds_new_version_without_rewriting_history(self):
        tree, first = started()
        tree, second, _created = commit(tree, snapshot("df = 2"), label="Second")
        before = copy.deepcopy(tree["versions"])
        tree, restored, created = restore(tree, first)
        self.assertTrue(created)
        self.assertEqual(tree["versions"][restored]["parent_id"], second)
        self.assertEqual(tree["versions"][restored]["restored_from"], first)
        self.assertEqual(tree["versions"][restored]["cells"][0]["code"], "df = data")
        self.assertEqual({key: tree["versions"][key] for key in before}, before)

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
