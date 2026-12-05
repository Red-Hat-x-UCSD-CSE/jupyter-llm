"""Initial plan suggestion and conversational plan revision."""

import json
import unittest

from jupyter_ai_first.plan_session import (
    MAX_PLAN_STEPS,
    diff_steps,
    draft_plan,
    normalize_decisions,
    normalize_steps,
    normalize_variants,
    normalize_workflows,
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

    def test_draft_no_longer_returns_decisions(self):
        # Workflows replace approach questions (piece 3, agreed 12/4).
        planner = FakePlanner({"steps": [step("clean")], "decisions": [self.decision()]})
        self.assertEqual(draft_plan(planner, "analyze")["decisions"], [])

    def test_scripted_draft_invents_no_decisions(self):
        self.assertEqual(draft_plan(DeterministicProvider(), "build a model workflow")["decisions"], [])

    def test_revision_asks_no_decision_questions(self):
        reply = {"steps": [step("clean"), step("score", ["clean"], purpose="New.")], "decisions": [
            self.decision(), self.decision(step_id="score", question="Which score?")]}
        revised = revise_plan(FakePlanner(reply), request="r", steps=self.steps, instruction="change score")
        self.assertEqual(revised["decisions"], [])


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

    def test_cells_after_new_code_need_a_run_with_a_reason(self):
        # ③ gets new code but keeps its outputs: ④ and ⑤ keep their code, yet their results are old.
        before = [step("a"), step("b", ["a"], title="Clean"), step("c", ["b"], title="Group"), step("d", ["c"], title="Plot"), step("e", ["a"])]
        after = [before[0], {**before[1], "purpose": "Fill with the median."}, *before[2:]]
        result = self.effects(before, after, ["a", "b", "c", "d", "e"])
        self.assertEqual(result["generate"], ["b"])
        self.assertEqual(result["rerun"], ["c", "d"])
        self.assertEqual(result["keep"], ["a", "c", "d", "e"])
        self.assertEqual(result["reasons"]["b"], "its job changed")
        self.assertEqual(result["reasons"]["c"], "uses the result of ② Clean, which gets new code")
        self.assertEqual(result["reasons"]["d"], "uses the result of ③ Group, which needs a run")
        self.assertNotIn("e", result["reasons"])

    def test_reasons_for_new_steps_and_changed_inputs(self):
        before = [step("a"), step("c", ["a"])]
        after = [step("a", outputs=["renamed"]), step("b", ["a"]), step("c", ["a"])]
        reasons = self.effects(before, after, ["a", "c"])["reasons"]
        self.assertEqual(reasons["b"], "new step")
        self.assertEqual(reasons["c"], "① A now makes different results")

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


class WorkflowDraftTests(unittest.TestCase):
    def pool(self):
        steps = normalize_steps([step("load"), step("clean", ["load"]), step("score", ["clean"])])
        steps[1]["variants"] = [{"id": "drop", "name": "Drop rows", "description": "Simpler; loses rows."},
                                {"id": "fill", "name": "Fill with median", "description": "Keeps rows."}]
        return [{**s, "variants": normalize_variants(s)} for s in steps]

    def test_step_without_variants_gets_one_named_after_it(self):
        self.assertEqual(normalize_variants(step("load")), [{"id": "main", "name": "Load", "description": ""}])

    def test_unknown_steps_and_variants_are_dropped_or_defaulted(self):
        flows = normalize_workflows([{"name": "A", "pitch": "p", "picks": {"load": "main", "clean": "nope", "ghost": "x", "score": "main"}}], self.pool())
        self.assertEqual(flows[0]["picks"], {"load": "main", "clean": "drop", "score": "main"})

    def test_identical_workflows_collapse_and_cap_is_three(self):
        same = {"name": "A", "pitch": "", "picks": {"load": "main", "clean": "drop", "score": "main"}}
        self.assertEqual(len(normalize_workflows([same, {**same, "name": "B"}], self.pool())), 1)
        many = [{"name": str(n), "pitch": "", "picks": {"load": "main", "clean": v}} for n, v in enumerate(["drop", "fill"])]
        many += [{"name": "c", "pitch": "", "picks": {"load": "main"}}, {"name": "d", "pitch": "", "picks": {"load": "main", "clean": "fill", "score": "main"}}]
        self.assertLessEqual(len(normalize_workflows(many, self.pool())), 3)

    def test_missing_dependency_is_added(self):
        flows = normalize_workflows([{"name": "A", "pitch": "", "picks": {"score": "main"}}], self.pool())
        self.assertEqual(set(flows[0]["picks"]), {"load", "clean", "score"})

    def test_no_usable_workflow_falls_back_to_all_first_variants(self):
        flows = normalize_workflows("junk", self.pool())
        self.assertEqual(flows, [{"name": "Workflow 1", "pitch": "", "picks": {"load": "main", "clean": "drop", "score": "main"}}])

    def test_live_draft_returns_workflows_and_no_decisions(self):
        reply = {"title": "T", "summary": "S", "steps": [step("load"), {**step("clean", ["load"]), "question": "Drop or fill?",
                 "variants": [{"id": "drop", "name": "Drop rows", "description": "Simpler."}, {"id": "fill", "name": "Fill", "description": "Keeps rows."}]}],
                 "workflows": [{"name": "Drop", "pitch": "Simpler", "picks": {"load": "main", "clean": "drop"}},
                               {"name": "Fill", "pitch": "Keeps rows", "picks": {"load": "main", "clean": "fill"}}],
                 "decisions": [{"step_id": "clean", "question": "q", "options": ["a", "b"]}]}
        draft = draft_plan(FakePlanner(reply), "analyze")
        self.assertEqual([w["name"] for w in draft["workflows"]], ["Drop rows", "Fill"])  # named from picks
        self.assertEqual(draft["steps"][1]["question"], "Drop or fill?")
        self.assertEqual(draft["decisions"], [])

    def test_steps_no_workflow_uses_are_dropped(self):
        reply = {"steps": [step("load"), step("extra")], "workflows": [{"name": "A", "pitch": "", "picks": {"load": "main"}}]}
        self.assertEqual([s["id"] for s in draft_plan(FakePlanner(reply), "analyze")["steps"]], ["load"])

    def test_scripted_draft_offers_one_fixed_alternative(self):
        draft = draft_plan(DeterministicProvider(), "Build a model workflow")
        self.assertEqual(len(draft["workflows"]), 2)
        split = next(s for s in draft["steps"] if s["id"] == "split-data")
        self.assertEqual(len(split["variants"]), 2)

    def test_revision_keeps_workflows_for_surviving_steps(self):
        flows = [{"name": "A", "pitch": "", "picks": {"load": "main", "clean": "fill", "score": "main"}}]
        revised = {"summary": "s", "steps": [step("load"), step("clean", ["load"])]}
        result = revise_plan(FakePlanner(revised), request="r", steps=self.pool(), instruction="drop score", workflows=flows)
        # The model left out clean's variants; the previous ones are kept, so the pick survives.
        self.assertEqual(result["workflows"][0]["picks"], {"load": "main", "clean": "fill"})

    def two_flows(self):
        return [{"name": "A", "pitch": "", "picks": {"load": "main", "clean": "drop", "score": "main"}},
                {"name": "B", "pitch": "", "picks": {"load": "main", "clean": "fill", "score": "main"}}]

    def test_live_workflow_labels_come_from_their_picks(self):
        # A 7B model named the "fill" workflow "Drop rows"; the card must match its picks.
        reply = {"title": "t", "summary": "s", "steps": [step("load"), step("clean", ["load"])],
                 "workflows": [{"name": "Drop rows", "pitch": "Loses rows.", "picks": {"load": "main", "clean": "fill"}},
                               {"name": "Fill", "pitch": "Keeps rows.", "picks": {"load": "main", "clean": "drop"}}]}
        reply["steps"][1]["variants"] = [{"id": "drop", "name": "Drop rows", "description": "Simpler; loses rows."},
                                         {"id": "fill", "name": "Fill with median", "description": "Keeps rows."}]
        flows = draft_plan(FakePlanner(reply), "r")["workflows"]
        self.assertEqual([(f["name"], f["pitch"]) for f in flows],
                         [("Fill with median", "Keeps rows."), ("Drop rows", "Simpler; loses rows.")])

    def test_revision_adds_a_new_step_to_every_workflow(self):
        revised = {"summary": "s", "steps": [step("load"), step("clean", ["load"]), step("score", ["clean"]), step("plot", ["score"])]}
        result = revise_plan(FakePlanner(revised), request="r", steps=self.pool(), instruction="add plot", workflows=self.two_flows())
        self.assertEqual([flow["picks"].get("plot") for flow in result["workflows"]], ["main", "main"])

    def test_revision_keeps_variants_the_model_left_out(self):
        revised = {"summary": "s", "steps": [step("load"), step("clean", ["load"]), step("score", ["clean"])]}
        result = revise_plan(FakePlanner(revised), request="r", steps=self.pool(), instruction="rename", workflows=self.two_flows())
        clean = next(s for s in result["steps"] if s["id"] == "clean")
        self.assertEqual([v["id"] for v in clean["variants"]], ["drop", "fill"])
        self.assertEqual(len(result["workflows"]), 2)


if __name__ == "__main__":
    unittest.main()


class RevisionConversationTests(unittest.TestCase):
    """Follow-ups, step numbers, grounded summaries, unasked removals and questions back."""

    def plan(self):
        return [
            step("load-data", title="Load Data", outputs=["scores"]),
            step("compute-average", ["load-data"], title="Compute the Class's Typical Score", outputs=["average"]),
            step("filter-above-average", ["compute-average"], title="Print Names of Students Above Average"),
            step("print-cell-result", ["filter-above-average"], title="Print Cell Result"),
        ]

    def test_prompt_numbers_steps_and_carries_history(self):
        planner = FakePlanner({"steps": self.plan()[:3]})
        revise_plan(planner, request="r", steps=self.plan(), instruction="now instead sort them",
                    history=[{"role": "user", "text": "print students above average"}, {"role": "planner", "text": "Adds ③ Print"}])
        prompt = planner.prompts[0]
        self.assertIn("Step 3 (id filter-above-average): Print Names of Students Above Average", prompt)
        self.assertIn("User: print students above average", prompt)
        self.assertIn("Planner: Adds ③ Print", prompt)

    def test_history_keeps_only_recent_turns(self):
        planner = FakePlanner({"steps": self.plan()})
        history = [{"role": "user", "text": f"turn {index}"} for index in range(10)]
        revise_plan(planner, request="r", steps=self.plan(), instruction="rename load", history=history)
        self.assertNotIn("turn 3", planner.prompts[0])
        self.assertIn("turn 9", planner.prompts[0])

    def test_summary_comes_from_the_diff_with_numbers(self):
        reply = {"summary": "Start with the Compute and Identify workflow.", "steps": self.plan()[:2] + [
            step("sort-names", ["compute-average"], title="Sort Names"),
            {**self.plan()[3], "depends_on": ["sort-names"]}]}
        result = revise_plan(FakePlanner(reply), request="r", steps=self.plan(), instruction="remove step 3 and add a sort step")
        texts = [line["text"] for line in result["changes"]]
        self.assertIn("Removes ③ Print Names of Students Above Average", texts)
        self.assertIn("Adds ③ Sort Names", texts)
        self.assertNotIn("Compute and Identify", result["summary"])
        self.assertEqual(result["kind"], "plan")

    def test_removal_the_user_did_not_ask_for_is_flagged(self):
        reply = {"steps": self.plan()[:3] + [step("sort-names", ["filter-above-average"], title="Sort Names")]}
        result = revise_plan(FakePlanner(reply), request="r", steps=self.plan(), instruction="add a step that sorts them alphabetically")
        self.assertEqual([item["id"] for item in result["unasked_removals"]], ["print-cell-result"])
        self.assertEqual(result["unasked_removals"][0]["number"], 4)

    def test_removal_named_by_number_title_or_last_is_not_flagged(self):
        for instruction in ("remove step 3", "remove the step that prints names above average", "drop the third step"):
            reply = {"steps": [self.plan()[0], self.plan()[1], {**self.plan()[3], "depends_on": ["compute-average"]}]}
            result = revise_plan(FakePlanner(reply), request="r", steps=self.plan(), instruction=instruction)
            self.assertEqual(result["unasked_removals"], [], instruction)
        result = revise_plan(FakePlanner({"steps": self.plan()[:3]}), request="r", steps=self.plan(), instruction="delete the last step")
        self.assertEqual(result["unasked_removals"], [])

    def test_wording_only_change_is_marked(self):
        renamed = self.plan()
        renamed[2] = {**renamed[2], "title": "Filter Students Above Average"}
        result = revise_plan(FakePlanner({"steps": renamed}), request="r", steps=self.plan(), instruction="sort them first")
        self.assertTrue(result["wording_only"])
        self.assertIn("Renames ③ Print Names of Students Above Average → Filter Students Above Average", result["summary"])

    def test_rename_that_also_changes_the_id_is_still_a_rename(self):
        # qwen renamed "inspect-data" to "look-at-data" when asked only for a new title.
        renamed = self.plan()
        renamed[1] = {**renamed[1], "id": "typical-score", "title": "Typical Score"}
        renamed[2] = {**renamed[2], "depends_on": ["typical-score"]}
        reply = {"steps": renamed, "workflows": [{"name": "W1", "picks": {"typical-score": "main"}}]}
        result = revise_plan(FakePlanner(reply), request="r", steps=self.plan(), instruction='rename step 2 to "Typical Score"')
        self.assertTrue(result["wording_only"])
        self.assertEqual([s["id"] for s in result["steps"]], [s["id"] for s in self.plan()])
        self.assertEqual(result["steps"][2]["depends_on"], ["compute-average"])
        self.assertIn("compute-average", result["workflows"][0]["picks"])
        self.assertIn("Renames ② Compute the Class's Typical Score → Typical Score", result["summary"])

    def test_new_id_with_a_new_purpose_is_still_a_replacement(self):
        replaced = self.plan()
        replaced[1] = {**replaced[1], "id": "compute-median", "title": "Median", "purpose": "Compute the median score."}
        replaced[2] = {**replaced[2], "depends_on": ["compute-median"]}
        result = revise_plan(FakePlanner({"steps": replaced}), request="r", steps=self.plan(), instruction="use the median in step 2")
        self.assertIn("compute-median", [s["id"] for s in result["steps"]])
        self.assertFalse(result["wording_only"])

    def test_second_attempt_is_logged_outside_the_kernel_reply(self):
        import contextlib, io, sys
        from unittest import mock
        bad = {"steps": [step("a", ["missing"])]}
        good = {"steps": self.plan()}
        log, reply = io.StringIO(), io.StringIO()
        with mock.patch.object(sys, "__stderr__", log), contextlib.redirect_stdout(reply):
            revise_plan(FakePlanner(bad, good), request="r", steps=self.plan(), instruction="rename load")
        self.assertIn("attempt 1 gave no valid plan", log.getvalue())
        self.assertIn("attempt 2 succeeded", log.getvalue())
        self.assertEqual(reply.getvalue(), "")

    def test_missing_step_number_asks_without_calling_the_model(self):
        planner = FakePlanner()
        result = revise_plan(planner, request="r", steps=self.plan(), instruction="remove step 7")
        self.assertEqual(result["kind"], "question")
        self.assertIn("no step 7", result["question"])
        self.assertEqual(result["options"][0], "① Load Data")
        self.assertEqual(result["answers"][2], "remove step 3 (Print Names of Students Above Average)")
        self.assertEqual(planner.prompts, [])

    def test_model_question_is_returned(self):
        reply = {"question": "Sort the names before or after filtering?", "options": ["Before", "After", "", "x", "y", "z"]}
        planner = FakePlanner(reply)
        result = revise_plan(planner, request="r", steps=self.plan(), instruction="sort them")
        self.assertEqual(result, {"kind": "question", "question": "Sort the names before or after filtering?", "options": ["Before", "After", "x", "y"]})
        self.assertIn('"question"', planner.prompts[0])

    def test_answering_a_question_forbids_another(self):
        planner = FakePlanner({"question": "Again?"}, {"steps": self.plan()})
        result = revise_plan(planner, request="r", steps=self.plan(), instruction="sort them (answer: after)", allow_question=False)
        self.assertEqual(result["kind"], "plan")
        self.assertIn("answered your question", planner.prompts[0])
        # Out-of-range numbers are not asked about either.
        result = revise_plan(FakePlanner({"steps": self.plan()}), request="r", steps=self.plan(), instruction="step 9", allow_question=False)
        self.assertEqual(result["kind"], "plan")
