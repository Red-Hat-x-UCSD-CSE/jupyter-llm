"""Initial plan suggestion and conversational plan revision."""

import json
import unittest

from jupyter_ai_first.plan_session import (
    MAX_PLAN_STEPS,
    diff_steps,
    draft_plan,
    normalize_decisions,
    normalize_steps,
    notebook_context,
    plan_revision_effects,
    revise_plan,
    validate_steps,
)
from jupyter_ai_first.providers import DeterministicProvider, ProviderError


def step(step_id, depends_on=(), **overrides):
    value = {
        "id": step_id,
        "title": step_id.title(),
        "purpose": f"Do {step_id}.",
        "agent_role": "Notebook specialist",
        "depends_on": list(depends_on),
        "inputs": [],
        "outputs": [step_id],
    }
    value.update(overrides)
    return value


class FakePlanner:
    name = "fake"
    model = "fake-model"

    def __init__(self, *replies):
        self.replies = list(replies)
        self.prompts = []

    def complete_json(self, *, system, user):
        self.prompts.append(user)
        reply = self.replies.pop(0)
        if isinstance(reply, Exception):
            raise reply
        return reply


class ValidationTests(unittest.TestCase):
    def test_valid_plan_has_no_errors(self):
        self.assertEqual(validate_steps(normalize_steps([step("a"), step("b", ["a"])])), [])

    def test_forward_and_unknown_dependencies_are_rejected(self):
        errors = validate_steps(normalize_steps([step("a", ["b"]), step("b", ["missing"])]))
        self.assertEqual(len(errors), 2)

    def test_duplicate_ids_and_blank_purpose_are_rejected(self):
        errors = " ".join(validate_steps(normalize_steps([step("a"), step("a", purpose="")])))
        self.assertIn("repeats", errors)
        self.assertIn("purpose", errors)

    def test_step_limit(self):
        steps = normalize_steps([step(f"s{index}") for index in range(MAX_PLAN_STEPS + 1)])
        self.assertTrue(any("limit" in error for error in validate_steps(steps)))

    def test_empty_plan_is_invalid(self):
        self.assertTrue(validate_steps([]))


class DraftTests(unittest.TestCase):
    def test_live_draft_has_no_code_and_uses_context(self):
        planner = FakePlanner({"title": "Survival", "summary": "Start small.", "steps": [step("inspect")]})
        draft = draft_plan(planner, "analyze survival", ["data: DataFrame with columns ['age']"])
        self.assertTrue(draft["live"])
        self.assertEqual(draft["steps"][0]["code"], "")
        self.assertIn("columns", planner.prompts[0])

    def test_invalid_live_plan_retries_with_the_problem(self):
        planner = FakePlanner({"steps": [step("a", ["later"])]}, {"steps": [step("a")]})
        self.assertEqual(draft_plan(planner, "plan")["steps"][0]["id"], "a")
        self.assertIn("not an earlier step", planner.prompts[1])

    def test_failed_live_plan_is_not_replaced_with_a_script(self):
        planner = FakePlanner(ProviderError("down"), ProviderError("down"))
        with self.assertRaises(ProviderError):
            draft_plan(planner, "build a model workflow")

    def test_offline_draft_is_labeled_scripted(self):
        draft = draft_plan(DeterministicProvider(), "build a model workflow")
        self.assertFalse(draft["live"])
        self.assertIn("scripted", draft["summary"])
        self.assertTrue(all(item["code"] for item in draft["steps"]))


class RevisionTests(unittest.TestCase):
    def test_diff_reports_added_removed_and_changed(self):
        before = normalize_steps([step("a"), step("b", ["a"])])
        after = normalize_steps([step("a", purpose="New."), step("c", ["a"])])
        diff = diff_steps(before, after)
        self.assertEqual((diff["added"], diff["removed"]), (["c"], ["b"]))
        self.assertEqual(diff["changed"], {"a": ["purpose"]})

    def test_unchanged_step_keeps_code_and_changed_step_clears_it(self):
        current = [step("a", code="a = 1"), step("b", ["a"], code="b = a")]
        reply = {"summary": "Changed b.", "steps": [step("a"), step("b", ["a"], purpose="New.")]}
        revised = revise_plan(FakePlanner(reply), request="r", steps=current, instruction="change b")
        self.assertEqual([item["code"] for item in revised["steps"]], ["a = 1", ""])

    def test_revision_does_not_mutate_current_plan(self):
        current = [step("a", code="a = 1")]
        snapshot = json.dumps(current)
        revise_plan(FakePlanner({"steps": [step("b")]}), request="r", steps=current, instruction="replace")
        self.assertEqual(json.dumps(current), snapshot)

    def test_offline_revision_fails_instead_of_faking(self):
        with self.assertRaisesRegex(ProviderError, "live model"):
            revise_plan(DeterministicProvider(), request="r", steps=[step("a")], instruction="change")


class DecisionTests(unittest.TestCase):
    def setUp(self):
        self.steps = normalize_steps([step("clean"), step("score", ["clean"])])

    def decision(self, **overrides):
        return {"step_id": "clean", "question": "Handle missing ages?", "why": "Changes who is counted.",
                "options": ["Exclude", "Impute"], **overrides}

    def test_valid_decision_starts_unanswered(self):
        item = normalize_decisions([self.decision()], self.steps)[0]
        self.assertEqual((item["step_id"], item["answer"], item["skipped"]), ("clean", "", False))

    def test_malformed_decisions_are_dropped(self):
        raw = ["text", self.decision(step_id="missing"), self.decision(options=["Only"]), self.decision(question="")]
        self.assertEqual(normalize_decisions(raw, self.steps), [])
        self.assertEqual(normalize_decisions("not a list", self.steps), [])

    def test_decisions_are_limited_and_deduplicated(self):
        raw = [self.decision(), self.decision()] + [self.decision(question=f"Question {n}?") for n in range(5)]
        decisions = normalize_decisions(raw, self.steps)
        self.assertEqual(len(decisions), 3)
        self.assertEqual(len({item["id"] for item in decisions}), 3)

    def test_draft_returns_decisions(self):
        planner = FakePlanner({"steps": [step("clean")], "decisions": [self.decision()]})
        self.assertEqual(len(draft_plan(planner, "analyze")["decisions"]), 1)

    def test_scripted_draft_invents_no_decisions(self):
        self.assertEqual(draft_plan(DeterministicProvider(), "build a model workflow")["decisions"], [])

    def test_revision_only_asks_about_steps_it_touched(self):
        reply = {"steps": [step("clean"), step("score", ["clean"], purpose="New.")], "decisions": [
            self.decision(), self.decision(step_id="score", question="Which score?")]}
        revised = revise_plan(FakePlanner(reply), request="r", steps=self.steps, instruction="change score")
        self.assertEqual([item["step_id"] for item in revised["decisions"]], ["score"])


    def test_revision_cannot_drop_a_users_decision(self):
        line = "User decision (Handle missing ages?): Exclude"
        current = [step("clean", purpose=f"Clean.\n{line}")]
        revised = revise_plan(FakePlanner({"steps": [step("clean", purpose="Clean.")]}), request="r", steps=current, instruction="x")
        self.assertIn(line, revised["steps"][0]["purpose"])
        self.assertEqual(revised["diff"]["changed"], {})

    def test_revision_can_change_a_users_decision(self):
        current = [step("clean", purpose="Clean.\nUser decision (Handle missing ages?): Exclude")]
        reply = {"steps": [step("clean", purpose="Clean.\nUser decision (Handle missing ages?): Impute")]}
        purpose = revise_plan(FakePlanner(reply), request="r", steps=current, instruction="impute")["steps"][0]["purpose"]
        self.assertIn("Impute", purpose)
        self.assertNotIn("Exclude", purpose)


class ApprovedPlanEffectsTests(unittest.TestCase):
    def effects(self, before, after, keys):
        return plan_revision_effects(normalize_steps(before), normalize_steps(after), keys)

    def test_purpose_change_rewrites_only_that_cell(self):
        before = [step("a"), step("b", ["a"]), step("c", ["b"])]
        after = [step("a"), step("b", ["a"], purpose="New."), step("c", ["b"])]
        result = self.effects(before, after, ["a", "b", "c"])
        self.assertEqual(result["generate"], ["b"])
        self.assertEqual(result["keep"], ["a", "c"])

    def test_changed_output_rewrites_cells_that_read_it(self):
        before = [step("a"), step("b", ["a"]), step("c", ["b"])]
        after = [step("a", outputs=["renamed"]), step("b", ["a"]), step("c", ["b"])]
        self.assertEqual(self.effects(before, after, ["a", "b", "c"])["generate"], ["a", "b"])

    def test_title_change_keeps_code(self):
        result = self.effects([step("a")], [step("a", title="Better title")], ["a"])
        self.assertEqual((result["generate"], result["relabel"], result["keep"]), ([], ["a"], ["a"]))

    def test_step_added_between_cells_is_generated(self):
        before = [step("a"), step("c", ["a"])]
        after = [step("a"), step("b", ["a"]), step("c", ["a"])]
        self.assertEqual(self.effects(before, after, ["a", "c"])["generate"], ["b"])

    def test_step_added_after_last_cell_stays_uncreated(self):
        before = [step("a"), step("b", ["a"])]
        after = [step("a"), step("b", ["a"]), step("c", ["b"])]
        self.assertEqual(self.effects(before, after, ["a"])["generate"], [])

    def test_removed_cell_is_reported(self):
        result = self.effects([step("a"), step("b")], [step("a")], ["a", "b"])
        self.assertEqual((result["remove"], result["keep"]), (["b"], ["a"]))

    def test_revision_reports_effects_when_cells_exist(self):
        current = [step("a", code="a = 1")]
        reply = {"steps": [step("a", purpose="New.")]}
        revised = revise_plan(FakePlanner(reply), request="r", steps=current, instruction="x", cell_keys=["a"])
        self.assertEqual(revised["effects"]["generate"], ["a"])


class ContextTests(unittest.TestCase):
    def test_context_has_shapes_not_values(self):
        context = notebook_context({"secret_list": [{"name": "private"}], "_hidden": 1, "json": json})
        self.assertEqual(len(context), 1)
        self.assertIn("name", context[0])
        self.assertNotIn("private", context[0])


if __name__ == "__main__":
    unittest.main()
