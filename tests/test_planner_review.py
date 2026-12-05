"""Cell-to-planner handoff, reassessment trigger, and branch comparison."""

import contextlib
import importlib.util
import io
import json
import unittest

from jupyter_ai_first.branches import GeneratedCell, ImplementationBranch
from jupyter_ai_first.execution import ExecutionResult, JupyterBranchExecutor
from jupyter_ai_first.providers import DeterministicProvider, ProviderError
from jupyter_ai_first.planner_review import (
    KEEP_BRANCH_ID,
    REVISION_BRANCH_ID,
    DownstreamCell,
    analyze_cell,
    suggest_downstream_cell,
    assess_downstream_impact,
    build_planner_review,
    capture_context,
    compare_runs,
    required_names,
    run_comparison,
)


def later(cell_id: str, code: str) -> DownstreamCell:
    return DownstreamCell(id=cell_id, title=cell_id.title(), code=code)


def target(code: str = "clean = raw") -> GeneratedCell:
    return GeneratedCell(id="clean", title="Clean", purpose="Prepare data.", code=code, inputs=["raw"], outputs=["clean"])


class InProcessExecutor:
    """Runs a branch in a private dict, standing in for a fresh kernel."""

    def __init__(self, bootstrap):
        self.bootstrap = bootstrap

    def execute_branch(self, cells):
        scope = {}
        if self.bootstrap:
            exec(self.bootstrap, scope)
        results = []
        for cell in cells:
            stream = io.StringIO()
            with contextlib.redirect_stdout(stream):
                exec(cell.code, scope)
            results.append(ExecutionResult(True, "ok", stream.getvalue().strip() or None))
        return results


class CellEffectsTests(unittest.TestCase):
    def test_in_place_edits_count_as_writes(self):
        for code in ("df.dropna(inplace=True)", "df['x'] = 1", "df.loc[0, 'x'] = 1", "df.append(1)", "df += 1"):
            with self.subTest(code=code):
                self.assertIn("df", analyze_cell(code).writes)
                self.assertIn("df", analyze_cell(code).reads)

    def test_local_definition_is_not_an_external_read(self):
        effects = analyze_cell("x = 1\ny = x + z")
        self.assertEqual(effects.reads, {"z"})
        self.assertEqual(effects.overwrites, {"x", "y"})

    def test_conditional_assignment_does_not_overwrite(self):
        self.assertNotIn("x", analyze_cell("if flag:\n    x = 1").overwrites)

    def test_inner_scope_variables_are_not_notebook_names(self):
        for code in (
            "y = [x for x in raw if x]",
            "y = {x: 1 for x in raw}",
            "y = sorted(raw, key=lambda x: x)",
            "def f(x):\n    z = x\n    return z\ny = f(raw)",
        ):
            with self.subTest(code=code):
                effects = analyze_cell(code)
                self.assertNotIn("x", effects.reads | effects.writes)
                self.assertIn("raw", effects.reads)

    def test_function_global_write_is_visible(self):
        self.assertIn("counter", analyze_cell("def bump():\n    global counter\n    counter = 1").writes)

    def test_function_reading_notebook_value_is_a_read(self):
        self.assertIn("raw", analyze_cell("def f():\n    return raw").reads)

    def test_magics_are_tolerated(self):
        effects = analyze_cell("%matplotlib inline\nx = y")
        self.assertTrue(effects.analyzable)
        self.assertEqual(effects.reads, {"y"})


class ReassessmentTriggerTests(unittest.TestCase):
    def test_changed_output_read_downstream_triggers_review(self):
        impact = assess_downstream_impact("df = raw", "df = raw.dropna()", [later("model", "score = df.mean()")])
        self.assertTrue(impact.requires_review)
        self.assertEqual(impact.affected_cell_ids, ("model",))

    def test_in_place_candidate_triggers_review(self):
        impact = assess_downstream_impact("print(df)", "df.dropna(inplace=True)", [later("model", "score = df.mean()")])
        self.assertTrue(impact.requires_review)

    def test_impact_propagates_through_chain(self):
        impact = assess_downstream_impact(
            "a = 1", "a = 2", [later("b", "b = a + 1"), later("c", "c = b + 1"), later("other", "z = 9")]
        )
        self.assertEqual(impact.affected_cell_ids, ("b", "c"))

    def test_overwrite_before_read_stops_impact(self):
        impact = assess_downstream_impact("a = 1", "a = 2", [later("reset", "a = 5"), later("use", "b = a")])
        self.assertFalse(impact.requires_review)

    def test_comprehension_variable_does_not_link_unrelated_cells(self):
        impact = assess_downstream_impact(
            "value = raw",
            "value = [x for x in raw if x]",
            [later("use", "score = len(value)"), later("unrelated", "other = [x for x in items]")],
        )
        self.assertEqual(impact.changed_names, ("value",))
        self.assertEqual(impact.affected_cell_ids, ("use",))

    def test_comment_only_revision_skips_review(self):
        impact = assess_downstream_impact("a = 1", "# explain\na = 1", [later("use", "b = a")])
        self.assertFalse(impact.requires_review)

    def test_no_downstream_cells_skips_review(self):
        self.assertFalse(assess_downstream_impact("a = 1", "a = 2", [later("blank", "  ")]).requires_review)

    def test_unparseable_downstream_cell_fails_safe(self):
        impact = assess_downstream_impact("a = 1", "a = 2", [later("broken", "def (")])
        self.assertTrue(impact.requires_review)
        self.assertEqual(impact.affected_cell_ids, ("broken",))


class HandoffTests(unittest.TestCase):
    def test_review_contains_keep_and_revision_branches(self):
        review = build_planner_review(
            cell=target("clean = raw"),
            current_code="clean = raw",
            candidate_code="clean = [x for x in raw if x]",
            summary="Drop empty values",
            downstream=[later("score", "score = len(clean)")],
        )
        self.assertTrue(review["requires_review"])
        branches = {branch["id"]: branch for branch in review["branches"]}
        self.assertEqual(set(branches), {KEEP_BRANCH_ID, REVISION_BRANCH_ID})
        self.assertEqual(branches[KEEP_BRANCH_ID]["cells"][0]["code"], "clean = raw")
        self.assertEqual(branches[REVISION_BRANCH_ID]["cells"][0]["code"], "clean = [x for x in raw if x]")
        self.assertEqual(review["base_code"], "clean = raw")
        self.assertIn("score", review["compare_names"])

    def test_replay_keeps_unaffected_setup_before_last_affected_cell(self):
        review = build_planner_review(
            cell=target("a = 1"), current_code="a = 1", candidate_code="a = 2", summary="Change a",
            downstream=[later("setup", "k = 10"), later("use", "b = a * k"), later("tail", "t = 1")],
        )
        self.assertEqual([cell["id"] for cell in review["branches"][0]["cells"]], ["clean", "setup", "use"])
        self.assertEqual([cell["id"] for cell in review["affected_cells"]], ["use"])

    def test_no_impact_has_no_branches(self):
        review = build_planner_review(
            cell=target("a = 1"), current_code="a = 1", candidate_code="a = 2", summary="Change a", downstream=[]
        )
        self.assertFalse(review["requires_review"])
        self.assertEqual(review["branches"], [])

    def test_review_is_json_serializable(self):
        review = build_planner_review(
            cell=target("a = 1"), current_code="a = 1", candidate_code="a = 2", summary="Change a",
            downstream=[later("use", "b = a")],
        )
        self.assertEqual(json.loads(json.dumps(review))["requires_review"], True)


class ComparisonTests(unittest.TestCase):
    def review_branches(self):
        review = build_planner_review(
            cell=target("clean = raw"),
            current_code="clean = raw",
            candidate_code="clean = [x for x in raw if x]",
            summary="Drop empty values",
            downstream=[later("score", "score = len(clean)\nlabel = 'fixed'")],
        )
        branches = [
            ImplementationBranch(
                id=item["id"], label=item["label"], hypothesis=item["hypothesis"],
                cells=[GeneratedCell(**cell) for cell in item["cells"]],
            )
            for item in review["branches"]
        ]
        return branches, review["compare_names"]

    def test_side_by_side_reports_changed_and_unchanged_outputs(self):
        branches, names = self.review_branches()
        namespace = {"raw": [1, 0, 2]}
        result = run_comparison(branches, namespace=namespace, names=names, executor_factory=InProcessExecutor)
        rows = {row["name"]: row for row in result["comparisons"][f"{KEEP_BRANCH_ID}|{REVISION_BRANCH_ID}"]}
        self.assertEqual(rows["score"]["state"], "different")
        self.assertEqual((rows["score"]["left"]["summary"], rows["score"]["right"]["summary"]), ("3", "2"))
        self.assertEqual(rows["label"]["state"], "same")

    def test_comparison_does_not_mutate_notebook_values(self):
        raw = [3, 1, 2]
        branch = ImplementationBranch(
            id="sort", label="Sort", hypothesis="", cells=[GeneratedCell(id="c", title="c", purpose="", code="raw.sort()\nn = len(raw)")]
        )
        run_comparison([branch], namespace={"raw": raw}, names=["raw"], executor_factory=InProcessExecutor)
        self.assertEqual(raw, [3, 1, 2])

    def test_failed_branch_is_isolated_and_marked_unavailable(self):
        good = ImplementationBranch(id="good", label="Good", hypothesis="", cells=[GeneratedCell(id="g", title="g", purpose="", code="x = 1")])
        bad = ImplementationBranch(id="bad", label="Bad", hypothesis="", cells=[GeneratedCell(id="b", title="b", purpose="", code="x = 1 / 0")])
        result = run_comparison([good, bad], namespace={}, names=["x"], executor_factory=InProcessExecutor)
        runs = {run["id"]: run for run in result["runs"]}
        self.assertEqual(runs["good"]["status"], "ok")
        self.assertEqual(runs["bad"]["status"], "error")
        self.assertIn("division", runs["bad"]["error"])
        self.assertEqual(result["comparisons"]["good|bad"][0]["state"], "unavailable")

    def test_uncopyable_input_is_reported_without_running(self):
        branch = ImplementationBranch(id="b", label="B", hypothesis="", cells=[GeneratedCell(id="c", title="c", purpose="", code="y = handle")])
        result = run_comparison([branch], namespace={"handle": (item for item in [1])}, names=["y"], executor_factory=InProcessExecutor)
        self.assertEqual(result["runs"][0]["status"], "error")
        self.assertIn("handle", result["runs"][0]["error"])

    def test_missing_fingerprint_is_never_called_same(self):
        left = {"status": "ok", "outputs": {"x": {"summary": "a", "fingerprint": None}}}
        right = {"status": "ok", "outputs": {"x": {"summary": "a", "fingerprint": None}}}
        self.assertEqual(compare_runs(left, right)[0]["state"], "unknown")

    def test_output_on_one_side_is_labeled(self):
        left = {"status": "ok", "outputs": {"x": {"fingerprint": "1"}}}
        right = {"status": "ok", "outputs": {"y": {"fingerprint": "2"}}}
        self.assertEqual({row["name"]: row["state"] for row in compare_runs(left, right)}, {"x": "only_left", "y": "only_right"})

    def test_assigned_output_is_compared_when_declared_name_is_wrong(self):
        branches = [
            ImplementationBranch(id=branch_id, label=branch_id, hypothesis="", cells=[
                GeneratedCell(id="c", title="c", purpose="", code=f"final = {value}", outputs=["incremented_count"])
            ])
            for branch_id, value in (("left", 3), ("right", 4))
        ]
        result = run_comparison(branches, namespace={}, executor_factory=InProcessExecutor)
        rows = {row["name"]: row["state"] for row in result["comparisons"]["left|right"]}
        self.assertEqual(rows["final"], "different")

    def test_ending_cells_run_after_each_branch_and_report_printed_text(self):
        branches = [
            ImplementationBranch(id=branch_id, label=branch_id, hypothesis="", cells=[
                GeneratedCell(id="c", title="c", purpose="", code=f"result = {value}")
            ])
            for branch_id, value in (("left", 3), ("right", 4))
        ]
        ending = ["print('result is', result)\nshown = result * 2", "shown"]
        result = run_comparison(branches, namespace={}, ending=ending, executor_factory=InProcessExecutor)
        runs = {run["id"]: run for run in result["runs"]}
        self.assertEqual(runs["left"]["printed"], "result is 3\n6")
        self.assertEqual(runs["right"]["printed"], "result is 4\n8")
        rows = {row["name"]: row["state"] for row in result["comparisons"]["left|right"]}
        self.assertEqual(rows["shown"], "different")

    def test_failing_ending_cell_reports_its_error_but_keeps_results(self):
        branch = ImplementationBranch(id="b", label="B", hypothesis="", cells=[GeneratedCell(id="c", title="c", purpose="", code="mean = 2")])
        result = run_comparison([branch], namespace={}, ending=["print(median)"], executor_factory=InProcessExecutor)
        run = result["runs"][0]
        self.assertEqual(run["status"], "ok")
        self.assertIn("NameError", run["printed"])
        self.assertIn("mean", run["outputs"])

    def test_no_ending_cells_means_no_printed_text(self):
        branch = ImplementationBranch(id="b", label="B", hypothesis="", cells=[GeneratedCell(id="c", title="c", purpose="", code="print('hi')\nx = 1")])
        result = run_comparison([branch], namespace={}, executor_factory=InProcessExecutor)
        self.assertIsNone(result["runs"][0]["printed"])

    def test_ending_cell_reading_a_notebook_value_gets_a_copy(self):
        branch = ImplementationBranch(id="b", label="B", hypothesis="", cells=[GeneratedCell(id="c", title="c", purpose="", code="x = 1")])
        result = run_comparison([branch], namespace={"scale": 10}, ending=["print(x * scale)"], executor_factory=InProcessExecutor)
        self.assertEqual(result["runs"][0]["printed"], "10")

    def test_ending_cell_never_borrows_another_workflows_value_from_the_notebook(self):
        made_result = ImplementationBranch(id="w1", label="W1", hypothesis="", cells=[GeneratedCell(id="c", title="c", purpose="", code="result = 3")])
        named_other = ImplementationBranch(id="w2", label="W2", hypothesis="", cells=[GeneratedCell(id="c", title="c", purpose="", code="median_score = 4")])
        # The notebook is on W1, so `result` exists there; W2 must not get a copy of it.
        result = run_comparison([made_result, named_other], namespace={"result": 3}, ending=["print(result)"], executor_factory=InProcessExecutor)
        runs = {run["id"]: run for run in result["runs"]}
        self.assertEqual(runs["w1"]["printed"], "3")
        self.assertIn("NameError", runs["w2"]["printed"])

    def test_equal_values_get_equal_fingerprints_across_processes(self):
        import subprocess, sys
        # A set of strings is ordered differently in each process (hash randomization).
        code = ("from jupyter_ai_first.planner_review import summarize_value; "
                "print(summarize_value({'Ana', 'Ben', 'Cal', 'Dee', 'Eli'})['fingerprint'])")
        digests = {subprocess.run([sys.executable, "-c", code], capture_output=True, text=True, check=True).stdout.strip() for _ in range(4)}
        self.assertEqual(len(digests), 1)

    def test_numpy_number_and_python_number_are_same(self):
        try:
            import numpy as np
        except ImportError:
            self.skipTest("numpy not installed")
        from jupyter_ai_first.planner_review import summarize_value
        same = lambda a, b: summarize_value(a)["fingerprint"] == summarize_value(b)["fingerprint"]
        self.assertTrue(same(85.0, np.float64(85.0)))
        self.assertTrue(same(85, 85.0))
        self.assertTrue(same({"a": [1.0, {2, 3}]}, {"a": [np.int64(1), {3, 2}]}))
        self.assertFalse(same(85.0, 85.5))
        self.assertFalse(same([1, 2], (1, 2)))

    def test_modules_and_functions_are_not_compared(self):
        import statistics
        from jupyter_ai_first.planner_review import summarize_namespace
        self.assertEqual(list(summarize_namespace({"statistics": statistics, "f": len, "x": 1}, ["statistics", "f", "x"])), ["x"])

    def test_compare_kernels_start_with_the_same_random_seed(self):
        import subprocess, sys
        bootstraps = []

        def factory(bootstrap):
            bootstraps.append(bootstrap)
            return InProcessExecutor(None)

        code = "import random\nsample = [random.random() for _ in range(3)]"
        branches = [ImplementationBranch(id=i, label=i, hypothesis="", cells=[GeneratedCell(id="c", title="c", purpose="", code=code)]) for i in ("a", "b")]
        run_comparison(branches, namespace={}, executor_factory=factory)
        # Each real compare kernel is its own process: the same start gives the same draws.
        outputs = {subprocess.run([sys.executable, "-c", f"{boot}\n{code}\nprint(sample)"], capture_output=True, text=True, check=True).stdout
                   for boot in bootstraps}
        self.assertEqual(len(bootstraps), 2)
        self.assertEqual(len(outputs), 1)

    def test_failing_step_is_named_in_the_error(self):
        from jupyter_ai_first.execution import JupyterBranchExecutor
        branch = ImplementationBranch(id="b", label="B", hypothesis="", cells=[
            GeneratedCell(id="a", title="Load", purpose="", code="x = 1"),
            GeneratedCell(id="c", title="Compute average", purpose="", code="y = 1 / 0"),
        ])
        result = run_comparison([branch], namespace={}, names=["x"])
        self.assertIn("Compute average", result["runs"][0]["error"])
        self.assertIn("ZeroDivisionError", result["runs"][0]["error"])

    def test_uncopyable_value_does_not_stop_steps_that_do_not_need_it(self):
        import threading
        branch = ImplementationBranch(id="b", label="B", hypothesis="", cells=[
            GeneratedCell(id="c", title="Mean", purpose="", code="m = sum(nums) / len(nums)"),
            GeneratedCell(id="d", title="Log", purpose="", code="lock.acquire()"),
        ])
        result = run_comparison([branch], namespace={"nums": [1, 3], "lock": threading.Lock()}, names=["m"], executor_factory=InProcessExecutor)
        run = result["runs"][0]
        # The run stops at the step that needs the lock, and says why; values made before it are kept.
        self.assertEqual(run["status"], "error")
        self.assertIn("lock", run["error"])
        self.assertEqual(run["outputs"]["m"]["summary"], "2.0")

    def test_notebook_function_is_copied_by_its_source(self):
        namespace = {}
        exec("def double(v):\n    return v * 2\n", namespace)
        namespace["double"].__module__ = "__main__"
        from jupyter_ai_first import planner_review
        original = planner_review._function_source
        planner_review._function_source = lambda fn: "def double(v):\n    return v * 2\n"
        try:
            branch = ImplementationBranch(id="b", label="B", hypothesis="", cells=[GeneratedCell(id="c", title="c", purpose="", code="y = double(4)")])
            result = run_comparison([branch], namespace=namespace, names=["y"], executor_factory=InProcessExecutor)
        finally:
            planner_review._function_source = original
        self.assertEqual(result["runs"][0]["status"], "ok")
        self.assertEqual(result["runs"][0]["outputs"]["y"]["summary"], "8")

    def test_required_names_excludes_values_made_by_the_branch(self):
        cells = [GeneratedCell(id="a", title="a", purpose="", code="b = raw"), GeneratedCell(id="c", title="c", purpose="", code="d = b")]
        self.assertEqual(required_names(cells), ["raw"])

    def test_modules_travel_as_imports(self):
        import math

        bootstrap, problems = capture_context({"m": math}, ["m"])
        self.assertEqual(problems, {})
        self.assertEqual(bootstrap, "import math as m")


class FakeSuggester:
    def __init__(self, *replies):
        self.replies = list(replies)
        self.prompts = []

    def complete_json(self, *, system, user):
        self.prompts.append(user)
        return self.replies.pop(0)


def affected_cell(code="score = len(df)\nlabel = score", required=("label",)):
    return {"id": "score", "title": "Score", "code": code, "changed_inputs": ["df"], "required_outputs": list(required)}


def suggest(provider, cell=None, **overrides):
    values = {
        "request": "drop empty", "changed_title": "Prepare", "before_code": "df = raw",
        "after_code": "df = clean(raw)", "summary": "Clean data", "cell": cell or affected_cell(),
    }
    values.update(overrides)
    return suggest_downstream_cell(provider, **values)


class DependencyGraphTests(unittest.TestCase):
    def test_graph_names_changed_variables_through_a_chain(self):
        review = build_planner_review(
            cell=target("a = 1"), current_code="a = 1", candidate_code="a = 2", summary="Change a",
            downstream=[later("b", "b = a + 1"), later("other", "z = 9"), later("c", "c = b + 1")],
        )
        states = {node["id"]: node["state"] for node in review["graph"]["nodes"]}
        self.assertEqual(states, {"clean": "changed", "b": "affected", "other": "unaffected", "c": "affected"})
        self.assertEqual(review["graph"]["edges"], [
            {"from": "clean", "to": "b", "names": ["a"]},
            {"from": "b", "to": "c", "names": ["b"]},
        ])

    def test_graph_records_outputs_later_cells_require(self):
        review = build_planner_review(
            cell=target("a = 1"), current_code="a = 1", candidate_code="a = 2", summary="Change a",
            downstream=[later("b", "b = a\nunused = 1"), later("c", "c = b")],
        )
        node = next(item for item in review["graph"]["nodes"] if item["id"] == "b")
        self.assertEqual(node["required_outputs"], ["b"])

    def test_hand_written_cell_is_marked_unmanaged(self):
        review = build_planner_review(
            cell=target("a = 1"), current_code="a = 1", candidate_code="a = 2", summary="Change a",
            downstream=[DownstreamCell(id="note", title="Note", code="b = a", managed=False)],
        )
        self.assertFalse(review["graph"]["nodes"][1]["managed"])


class DownstreamSuggestionTests(unittest.TestCase):
    def test_suggestion_returns_changed_code(self):
        result = suggest(FakeSuggester({"code": "score = df.size\nlabel = score", "summary": "Use size."}))
        self.assertTrue(result["changed"])
        self.assertEqual(result["summary"], "Use size.")

    def test_formatting_only_answer_means_no_update(self):
        code = "score = len(df)\nlabel = score"
        result = suggest(FakeSuggester({"code": f"# note\n{code}", "summary": "Comment."}))
        self.assertFalse(result["changed"])
        self.assertEqual(result["code"], code)

    def test_lost_required_output_retries_with_the_problem(self):
        provider = FakeSuggester({"code": "score = 1"}, {"code": "score = 1\nlabel = score", "summary": "Fixed."})
        self.assertTrue(suggest(provider)["changed"])
        self.assertIn("no longer assigns label", provider.prompts[1])

    def test_invalid_suggestions_fail_visibly(self):
        with self.assertRaisesRegex(ProviderError, "No usable suggestion"):
            suggest(FakeSuggester({"code": "def ("}, {"code": "def ("}))

    def test_offline_provider_does_not_invent_cells(self):
        with self.assertRaisesRegex(ProviderError, "live model"):
            suggest(DeterministicProvider())


@unittest.skipUnless(
    importlib.util.find_spec("jupyter_client") and importlib.util.find_spec("ipykernel"),
    "requires a local Jupyter kernel",
)
class RealKernelComparisonTests(unittest.TestCase):
    def test_review_branches_run_in_real_isolated_kernels(self):
        review = build_planner_review(
            cell=target("clean = raw"),
            current_code="clean = raw",
            candidate_code="clean = [x for x in raw if x]",
            summary="Drop empty values",
            downstream=[later("score", "score = len(clean)")],
        )
        branches = [
            ImplementationBranch(
                id=item["id"], label=item["label"], hypothesis=item["hypothesis"],
                cells=[GeneratedCell(**cell) for cell in item["cells"]],
            )
            for item in review["branches"]
        ]
        raw = [1, 0, 2]
        result = run_comparison(
            branches,
            namespace={"raw": raw},
            names=review["compare_names"],
            executor_factory=lambda bootstrap: JupyterBranchExecutor(bootstrap_code=bootstrap),
        )
        self.assertEqual([run["status"] for run in result["runs"]], ["ok", "ok"], result["runs"])
        rows = {row["name"]: row for row in result["comparisons"][f"{KEEP_BRANCH_ID}|{REVISION_BRANCH_ID}"]}
        self.assertEqual((rows["score"]["left"]["summary"], rows["score"]["right"]["summary"]), ("3", "2"))
        self.assertEqual(raw, [1, 0, 2])


if __name__ == "__main__":
    unittest.main()
