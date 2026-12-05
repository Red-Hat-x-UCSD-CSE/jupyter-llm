import json
import types
import unittest

from jupyter_ai_first.execution import ExecutionResult, KernelContext
from jupyter_ai_first.branches import BranchExperiment, GeneratedCell, ImplementationBranch
from jupyter_ai_first.mvc import BranchNotebookModel
from jupyter_ai_first.providers import CellRevision, DeterministicProvider, OpenAICompatibleProvider, _experiment_from_payload, default_decision_point, default_workflow, validate_workflow


class BranchNotebookModelTests(unittest.TestCase):
    class FakeExecutor:
        def __init__(self):
            self.codes = []

        def execute(self, code):
            self.codes.append(code)
            return ExecutionResult(executed=True, summary="Kernel returned: 4", value=4)

    class FakeBranchExecutor:
        def __init__(self):
            self.branch_sizes = []

        def execute_branch(self, cells):
            self.branch_sizes.append(len(cells))
            return [ExecutionResult(executed=True, summary=f"branch output {index}") for index, _ in enumerate(cells)]

    class CapturingProvider:
        name = "test-provider"
        model = "test-model"

        def __init__(self):
            self.request = None

        def propose(self, request):
            self.request = request
            from jupyter_ai_first.providers import DeterministicProvider

            return DeterministicProvider().propose(request)

    def test_lifecycle_records_branching_events(self):
        model = BranchNotebookModel()
        experiment = model.generate("Compare retention by segment")
        self.assertEqual([branch.id for branch in experiment.branches], ["branch-a", "branch-b", "branch-c"])
        self.assertFalse(experiment.approved)

        model.select("branch-a")
        model.approve()
        fork = model.fork(
            "branch-a",
            label="Compact with evidence",
            hypothesis="Add an evidence check to the compact path.",
        )
        model.select(fork.id)
        selected = model.execute_selected()

        self.assertEqual(selected.id, fork.id)
        self.assertTrue(all(cell.status == "complete" for cell in selected.cells))
        self.assertIsNotNone(selected.cells[0].output_summary)
        self.assertEqual(
            [event.type for event in model.events],
            [
                "proposal_ready",
                "prompt_submitted",
                "cells_proposed",
                "branch_selected",
                "approved",
                "branch_forked",
                "branch_selected",
                "execution_recorded",
            ],
        )

    def test_execution_requires_approval(self):
        model = BranchNotebookModel()
        model.generate("Inspect the data")
        model.select("branch-a")
        with self.assertRaisesRegex(RuntimeError, "Approve"):
            model.execute_selected()

    def test_approved_selected_branch_can_use_kernel_adapter(self):
        executor = self.FakeExecutor()
        model = BranchNotebookModel(executor=executor)
        model.generate("Calculate a small result")
        model.select("branch-a")
        model.approve()
        selected = model.execute_selected()

        self.assertEqual(len(executor.codes), len(selected.cells))
        self.assertTrue(all(cell.status == "complete" for cell in selected.cells))
        self.assertTrue(model.events[-1].payload["executed"])
        self.assertEqual(model.events[-1].type, "execution_recorded")

    def test_kernel_adapter_failure_is_recorded(self):
        class FailingExecutor:
            def execute(self, code):
                raise RuntimeError("syntax error")

        model = BranchNotebookModel(executor=FailingExecutor())
        model.generate("Calculate a small result")
        model.select("branch-a")
        model.approve()
        with self.assertRaisesRegex(RuntimeError, "syntax error"):
            model.execute_selected()

        self.assertEqual(model.events[-1].type, "execution_failed")
        self.assertEqual(model.experiment.branches[0].cells[0].status, "error")

    def test_parallel_execution_uses_isolated_branch_adapter(self):
        executor = self.FakeBranchExecutor()
        model = BranchNotebookModel(branch_executor=executor)
        model.generate("Compare two approaches")
        model.approve()

        results = model.execute_parallel()

        self.assertEqual(set(results), {"branch-a", "branch-b", "branch-c"})
        self.assertEqual(sorted(executor.branch_sizes), [2, 2, 2])
        self.assertEqual(model.events[-1].type, "parallel_execution_completed")
        self.assertTrue(all(cell.status == "complete" for branch in results.values() for cell in branch.cells))

    def test_parallel_execution_supports_arbitrary_branch_fanout(self):
        executor = self.FakeBranchExecutor()
        branches = [
            ImplementationBranch(
                id=f"branch-{index}",
                label=f"Experiment {index}",
                hypothesis=f"Hypothesis {index}",
                cells=[
                    GeneratedCell(
                        id=f"cell-{index}",
                        title="Run experiment",
                        purpose="Evaluate one independent implementation.",
                        code=f"result = {index}",
                    )
                ],
            )
            for index in range(1, 5)
        ]
        model = BranchNotebookModel(branch_executor=executor)
        model.experiment = BranchExperiment(request="Compare four experiments", branches=branches)
        model.approve()

        results = model.execute_parallel()

        self.assertEqual(set(results), {"branch-1", "branch-2", "branch-3", "branch-4"})
        self.assertEqual(executor.branch_sizes, [1, 1, 1, 1])
        self.assertEqual(model.events[-1].type, "parallel_execution_completed")

    def test_cell_agent_response_reports_contract_to_supervisor(self):
        response = DeterministicProvider().respond_to_cell(
            role="Data audit specialist",
            title="Inspect the current data",
            purpose="Inspect the data already in the notebook.",
            inputs=["data"],
            outputs=["df"],
            question="What should I check before running this cell?",
        )
        self.assertIn("Data audit specialist", response)
        self.assertIn("data", response)
        self.assertIn("df", response)
        self.assertIn("global supervisor", response)

    def test_global_supervisor_does_not_materialize_workflow_for_greeting(self):
        turn = DeterministicProvider().converse("Hello")

        self.assertEqual(turn.kind, "conversation")
        self.assertFalse(turn.requires_confirmation)
        self.assertIn("will not create cells", turn.message)

    def test_global_supervisor_requires_confirmation_for_concrete_task(self):
        turn = DeterministicProvider().converse("Inspect the current data")

        self.assertEqual(turn.kind, "plan")
        self.assertTrue(turn.requires_confirmation)
        self.assertEqual(turn.plan["steps"][0], "Use the current notebook state and active cell context.")

    def test_kernel_context_serializes_only_selected_values(self):
        context = KernelContext.from_values({"data": [1, 2, 3]})
        self.assertEqual(context.names, ("data",))
        self.assertEqual(context.descriptions, ("data: list",))
        namespace = {}
        exec(context.bootstrap_code, namespace)
        self.assertEqual(namespace["data"], [1, 2, 3])

    def test_kernel_context_rejects_non_identifier_names(self):
        with self.assertRaisesRegex(ValueError, "Python identifiers"):
            KernelContext.from_values({"not-valid": 1})

    def test_provider_receives_selected_context_contract(self):
        provider = self.CapturingProvider()
        model = BranchNotebookModel(provider=provider, context_names=["data", "labels"])
        experiment = model.generate("Compare the provided data")

        self.assertEqual(experiment.request, "Compare the provided data")
        self.assertIn("Available notebook context variables: data, labels", provider.request)
        self.assertIn("Context schema:", provider.request)
        self.assertIn("do not reload them from files", provider.request)

    def test_fork_does_not_mutate_source_cells(self):
        model = BranchNotebookModel()
        model.generate("Inspect the data")
        fork = model.fork(
            "branch-a",
            label="Alternative",
            hypothesis="Try another approach.",
        )
        fork.cells[0].title = "Changed only in fork"
        self.assertNotEqual(fork.cells[0].title, model.experiment.branches[0].cells[0].title)

    def test_provider_normalizes_alternate_branch_shape(self):
        experiment = _experiment_from_payload(
            "Compare retention",
            {
                "branches": [
                    {"branch": "Baseline", "cells": [{"name": "Retention factor", "value": 1.5}]},
                    {"branch": "Alternative", "cells": [{"name": "Retention factor", "value": 1.2}]},
                ]
            },
        )
        self.assertEqual([branch.label for branch in experiment.branches], ["Baseline", "Alternative"])
        self.assertEqual(experiment.branches[0].cells[0].title, "Retention factor")
        self.assertEqual(experiment.branches[0].cells[0].code, "result = 1.5")

    def test_openai_compatible_provider_retries_without_json_mode(self):
        class FakeCompletions:
            def __init__(self):
                self.calls = []

            def create(self, **kwargs):
                self.calls.append(kwargs)
                if "response_format" in kwargs:
                    raise RuntimeError("response_format json_object is unsupported")
                return {"ok": True}

        class FakeClient:
            def __init__(self):
                self.chat = type("Chat", (), {"completions": FakeCompletions()})()

        provider = OpenAICompatibleProvider.__new__(OpenAICompatibleProvider)
        provider.client = FakeClient()
        provider.model = "portable-test-model"
        provider.json_mode = "auto"

        result = provider._chat_completion(messages=[{"role": "user", "content": "hello"}], structured=True)

        self.assertEqual(result, {"ok": True})
        self.assertEqual(len(provider.client.chat.completions.calls), 2)
        self.assertNotIn("response_format", provider.client.chat.completions.calls[-1])

    def test_default_proposal_has_sequential_workflow_before_decision(self):
        model = BranchNotebookModel()
        experiment = model.generate("Build a customer retention model")

        self.assertEqual([cell.id for cell in model.workflow], [
            "inspect-data",
            "define-features",
            "split-data",
            "prepare-features",
        ])
        self.assertEqual(model.decision_point, default_decision_point())
        self.assertEqual(experiment.branches[0].cells[1].id, "compare")
        self.assertIn("X_train", experiment.branches[0].cells[1].code)
        self.assertEqual(model.workflow[0].agent_role, "Data audit specialist")
        self.assertEqual(model.workflow[0].reports_to, "global-supervisor")
        self.assertEqual(len(default_workflow()), 4)

    def test_workflow_contract_accepts_dependency_order_and_declared_outputs(self):
        validation = validate_workflow(default_workflow())

        self.assertTrue(validation.valid, validation.errors)

    def test_workflow_contract_rejects_future_dependency_and_invalid_python(self):
        cells = [
            GeneratedCell(
                id="model",
                title="Model",
                purpose="Model",
                code="result = X_train",
                depends_on=["split"],
                inputs=["X_train"],
                outputs=["result"],
            ),
            GeneratedCell(
                id="split",
                title="Split",
                purpose="Split",
                code="if:",
                outputs=["X_train"],
            ),
        ]

        validation = validate_workflow(cells)

        self.assertFalse(validation.valid)
        self.assertTrue(any("later or unknown" in error for error in validation.errors))
        self.assertTrue(any("invalid Python" in error for error in validation.errors))

    def test_workflow_contract_rejects_unavailable_declared_input(self):
        cell = GeneratedCell(
            id="plot",
            title="Plot",
            purpose="Plot",
            code="plot = chart_source",
            inputs=["chart_source"],
            outputs=["plot"],
        )

        validation = validate_workflow([cell])

        self.assertFalse(validation.valid)
        self.assertIn("chart_source", " ".join(validation.errors))

    def test_deterministic_cell_revision_preserves_current_code(self):
        cell = GeneratedCell(
            id="inspect",
            title="Inspect data",
            purpose="Inspect the existing notebook data.",
            code="result = 1",
            outputs=["result"],
        )

        revision = DeterministicProvider().refine_cell(
            request="Make this cell clearer",
            cell=cell,
            current_code="result = 2",
            prior_cell_ids=[],
        )

        self.assertIsInstance(revision, CellRevision)
        self.assertEqual(revision.code, "result = 2")
        self.assertIn("control provider", revision.summary)


class ConverseAskBackTests(unittest.TestCase):
    def provider(self, reply):
        sent = []
        provider = OpenAICompatibleProvider.__new__(OpenAICompatibleProvider)
        provider.name, provider.model = "fake", "fake"
        def fake(*, messages, structured=False):
            sent.append(messages)
            return types.SimpleNamespace(choices=[types.SimpleNamespace(message=types.SimpleNamespace(content=json.dumps(reply)))])
        provider._chat_completion = fake
        return provider, sent

    def test_history_and_context_reach_the_model_in_order(self):
        provider, sent = self.provider({"kind": "plan", "message": "ok", "requires_confirmation": True})
        provider.converse("survived", history=[{"role": "user", "content": "Predict who survives"},
                                               {"role": "assistant", "content": "Which column is the outcome?"}], context=["df: DataFrame"])
        self.assertEqual([m["role"] for m in sent[0]], ["system", "user", "assistant", "user"])
        self.assertIn("df: DataFrame", sent[0][0]["content"])

    def test_ask_rule_states_default_and_limit(self):
        provider, sent = self.provider({"kind": "clarification", "message": "m", "question": "q"})
        provider.converse("Predict who survives")
        self.assertIn("default", sent[0][0]["content"])
        self.assertIn("one question", sent[0][0]["content"])

    def test_may_not_ask_turns_a_question_into_a_plan(self):
        provider, sent = self.provider({"kind": "clarification", "message": "m", "question": "q"})
        turn = provider.converse("Predict who survives", may_ask=False)
        self.assertIn("Do not ask", sent[0][0]["content"])
        self.assertEqual(turn.kind, "plan")
        self.assertTrue(turn.requires_confirmation)

    def test_scripted_converse_accepts_history(self):
        self.assertEqual(DeterministicProvider().converse("Hello", history=[{"role": "user", "content": "x"}]).kind, "conversation")


class ScriptedVariantCodeTests(unittest.TestCase):
    def cell(self, cell_id, purpose):
        return GeneratedCell(id=cell_id, title="t", purpose=purpose, code="")

    def test_stratified_variant_gets_its_own_code(self):
        cell = DeterministicProvider().generate_cell(request="r", cell=self.cell("split-data", "Split. Approach: Stratified split: Keeps balance."), prior_cell_ids=[])
        self.assertIn("stratify=y", cell.code)

    def test_empty_scripted_step_gets_default_code(self):
        cell = DeterministicProvider().generate_cell(request="r", cell=self.cell("inspect-data", "Inspect."), prior_cell_ids=[])
        self.assertIn("data", cell.code)


if __name__ == "__main__":
    unittest.main()
