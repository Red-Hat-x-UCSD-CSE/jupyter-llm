# Workflows Up Front Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The planner offers 1–2 (rarely 3) complete workflows built from a shared pool of steps and variants, asks back only for goal/data facts it can't infer, and keeps unpicked workflows as "not built" ones the user can build later.

**Architecture:** `plan_session.draft_plan` returns `steps` (the pool; each step has `variants` and an optional `question`) plus `workflows` (name, pitch, picks). `stories.start` turns that into one workflow per planner workflow (only the chosen one built); a new `write_missing` operation fills in a not-built workflow's code. The planner page shows workflow cards; the Steps panel shows "(not built)", Build, and the last result. `converse` receives history, notebook context and whether it may still ask.

**Tech Stack:** Python 3 (unittest via `make test`), TypeScript JupyterLab extension (`make local-build`), no TS test harness (browser check instead).

**Spec:** `docs/superpowers/specs/2026-12-03-stories-and-variants-design.md` — section "Piece 3 scope (agreed with the user 12/4)" is binding; rule 8 is superseded by it where they differ.

## Global Constraints

- UI words: "workflow" (W1, W2…), "variant", "Steps". Never "story", "branch", "version" in user-visible text.
- No commits by the executor: the user runs git (ERSP rule). Never modify `notebooks/ai_first_blank.ipynb`; browser-test on a scratch copy.
- Back up a file before any scripted bulk edit; never open a file for writing before the new text is fully computed.
- At most 3 workflows, 3 variants per step from the planner; at most 2 clarifying questions per new plan.
- Scripted (no model) path must keep working for demos.
- Don't add features beyond this plan; flag low-value additions instead.

## Review Focus

1. Model returns workflows naming unknown steps or variants → dropped or defaulted, never a crash or an empty plan.
2. Model returns two workflows with identical picks → one workflow, and no card row is shown for a single workflow.
3. A workflow omits a step that one of its picked steps depends on → the dependency is added to that workflow.
4. Build on a not-built workflow fails partway (cell agent error) → written variants are kept, the workflow stays "not built", Build stays available as a retry.
5. User ignores a clarifying question or has already been asked twice → the planner drafts a plan with its stated default instead of asking again.

---

### Task 1: Planner returns a pool of steps, variants and workflows

**Files:**
- Modify: `jupyter_ai_first/plan_session.py` (`_PLAN_SHAPE`, `_PLAN_RULES`, `draft_plan`, `revise_plan`; add `normalize_variants`, `normalize_workflows`)
- Modify: `jupyter_ai_first/providers.py` (scripted alternative in `draft_plan`'s deterministic branch only via a helper `scripted_workflows(steps)` in plan_session)
- Test: `tests/test_plan_session.py` (new class `WorkflowDraftTests`)

**Interfaces:**
- Produces: `normalize_variants(step: Mapping) -> list[dict]` → `[{"id","name","description"}]`, ≥1 item (default `[{"id": "main", "name": step title, "description": ""}]`), ids slugged and unique, max 3.
- Produces: `normalize_workflows(raw: Any, steps: list[dict]) -> list[dict]` → `[{"name","pitch","picks": {step_id: variant_id}}]`, 1–3 items; `steps` must already carry `variants`.
- Produces: draft dict gains `"workflows"`; each step in `"steps"` gains `"variants"` and `"question"` (`""` if none); `"decisions"` is always `[]` from `draft_plan`.
- Produces: `revise_plan(...)` result gains `"workflows"` (accepts new kwarg `workflows: Sequence[Mapping] = ()`).

- [ ] **Step 1: Write the failing tests**

```python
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
        self.assertEqual([w["name"] for w in draft["workflows"]], ["Drop", "Fill"])
        self.assertEqual(draft["steps"][1]["question"], "Drop or fill?")
        self.assertEqual(draft["decisions"], [])

    def test_scripted_draft_offers_one_fixed_alternative(self):
        draft = draft_plan(DeterministicProvider(), "Build a model workflow")
        self.assertEqual(len(draft["workflows"]), 2)
        split = next(s for s in draft["steps"] if s["id"] == "split-data")
        self.assertEqual(len(split["variants"]), 2)

    def test_revision_keeps_workflows_for_surviving_steps(self):
        flows = [{"name": "A", "pitch": "", "picks": {"load": "main", "clean": "fill", "score": "main"}}]
        revised = {"summary": "s", "steps": [step("load"), step("clean", ["load"])]}
        result = revise_plan(FakePlanner(revised), request="r", steps=self.pool(), instruction="drop score", workflows=flows)
        self.assertEqual(result["workflows"][0]["picks"], {"load": "main", "clean": "main"})
```
(The last assertion: a revised `clean` without variants has only `main`, so `fill` defaults to the first variant.)

- [ ] **Step 2: Run to verify they fail**

Run: `.venv/bin/python -m pytest tests/test_plan_session.py -q -k WorkflowDraft`
Expected: FAIL (ImportError for `normalize_variants`)

- [ ] **Step 3: Implement**
- `_PLAN_SHAPE`: replace `decisions` with a step example carrying `"question"` and two `"variants"` (`id`, `name`, `description` = one-line trade-off), and `"workflows": [{"name", "pitch", "picks"}]`.
- `_PLAN_RULES`: replace the decisions sentences with: give a step `question` + 2–3 `variants` only when a careful analyst could reasonably choose differently and it changes results; each description states the trade-off in plain words; return 1 or 2 workflows, a third only if it differs from both in such a choice; the first workflow is the recommended one; each pitch states its trade-off; `summary` tells a beginner which workflow to start with if unsure and why; picks map step id → variant id; every step must appear in at least one workflow.
- `draft_plan`: steps get `variants` (via `normalize_variants`) and `question` (stripped string); `workflows = normalize_workflows(payload.get("workflows"), steps)`; drop steps used by no workflow; `decisions = []`. Deterministic branch: `workflows = scripted_workflows(steps)`.
- `scripted_workflows(steps)`: if a step `split-data` exists, give it `question` "How should the data be split?" and variants `random` "Random 80/20 split" ("Simple; class balance can shift.") and `stratified` "Stratified split" ("Keeps class balance in both sets."); return two workflows "Quick baseline" / "Balanced split" differing only there; otherwise one workflow.
- `normalize_workflows`: rules exactly as the tests pin (unknown step → dropped, unknown variant → first variant, dependencies added transitively with first variant, picks ordered by pool order, identical picks deduped keeping the first, max 3, empty → fallback `Workflow 1`, missing name → `Workflow N`).
- `revise_plan`: add `workflows` kwarg; after computing `revised`, give steps variants/question; `result["workflows"] = normalize_workflows(payload.get("workflows") or list(workflows), revised)`; drop the decisions line from the result and the "User decision" sentence from the prompt (keep `_with_user_decisions` for old purposes). Keep `normalize_decisions` (old saved drafts may still carry decisions).

- [ ] **Step 4: Run to verify they pass, then the suite**

Run: `.venv/bin/python -m pytest tests/test_plan_session.py -q && make test`
Expected: all pass. Existing decision tests that assert `draft_plan` returns decisions are updated to expect `[]` (ledger a ruling naming each).

- [ ] **Step 5: Hand off git** (user commits; add a ledger line instead)

---

### Task 2: The planner asks back, with history and a default

**Files:**
- Modify: `jupyter_ai_first/providers.py` (`LLMProvider.converse`, `DeterministicProvider.converse`, `OpenAICompatibleProvider.converse`)
- Test: `tests/test_mvc.py` (new class `ConverseAskBackTests`, using the `_provider_replying` pattern from `tests/test_cell_clarification.py`)

**Interfaces:**
- Produces: `converse(request: str, history: Sequence[Mapping[str, str]] = (), context: Sequence[str] = (), may_ask: bool = True) -> ConversationResponse`. `history` items are `{"role": "user"|"assistant", "content": str}`, oldest first.

- [ ] **Step 1: Write the failing tests**

```python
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
        roles = [m["role"] for m in sent[0]]
        self.assertEqual(roles, ["system", "user", "assistant", "user"])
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
```

- [ ] **Step 2: Run to verify they fail**

Run: `.venv/bin/python -m pytest tests/test_mvc.py -q -k AskBack`
Expected: FAIL (`converse() got an unexpected keyword argument 'history'`)

- [ ] **Step 3: Implement**
Live system prompt: keep the existing text but replace "a plan for exactly the next cell" with "a plan request", and add: "Notebook variables: <context or 'none'>. Before a plan, if the goal or a key data fact (for example which column is the outcome, or which dataset) cannot be inferred from the conversation or the notebook variables and would change the plan, return kind='clarification' with one question that states the default you will use if the user does not say (for example: I'll treat survived as the outcome — say if you meant another column). Ask one question at a time and never about techniques; technique choices become workflow alternatives." When `may_ask` is False append "Do not ask any more questions; use your stated defaults and return kind='plan'." and coerce a returned clarification to `kind="plan", requires_confirmation=True`. Messages = system, then history items, then the user request. Deterministic `converse` gains the same keyword parameters and ignores them.

- [ ] **Step 4: Run to verify they pass, then the suite**

Run: `.venv/bin/python -m pytest tests/test_mvc.py -q && make test`
Expected: all pass.

---

### Task 3: Workflows in the store: start with several, Build, last result

**Files:**
- Modify: `jupyter_ai_first/stories.py` (`start`, `view`, `apply_operation`; add `write_missing`)
- Test: `tests/test_stories.py` (new class `WorkflowStartTests`)

**Interfaces:**
- Consumes: Task 1 draft shapes (`steps` with `variants`/`question`, `workflows`).
- Produces: `start(store, snapshot, pool: Sequence[Mapping] | None = None, workflows: Sequence[Mapping] | None = None, chosen: int = 0) -> dict`. With `workflows`, creates one workflow per entry in order (W1, W2…), variants from the pool (`source` "planner", `code` None, planner id mapped to store id), step `question` stored on the store step as `"question"`, workflow `pitch` stored, `built` True only for `chosen`, `active` = the chosen one. Without `workflows`: unchanged behavior.
- Produces: `write_missing(store, codes: Mapping[str, str]) -> dict`: writes code into the active workflow's picked variants whose code is None (only steps in `codes`), refreshes `built_on`, sets `built` True when every pick has code, one undo entry `"Built Wn"`.
- Produces: `apply_operation` ops: `start` reads optional `pool`, `workflows`, `chosen`; new `write_missing` reads `codes` and returns `checkout`.
- Produces: `view()["stories"][i]["last_output"]`: the saved output of the last step in that workflow's order that has a non-empty output, else `""`.

- [ ] **Step 1: Write the failing tests**

```python
class WorkflowStartTests(unittest.TestCase):
    POOL = [{"id": "load", "title": "Load", "purpose": "p", "variants": [{"id": "main", "name": "Load", "description": ""}], "question": ""},
            {"id": "clean", "title": "Clean", "purpose": "p", "depends_on": ["load"], "question": "Drop or fill?",
             "variants": [{"id": "drop", "name": "Drop rows", "description": "Simpler."}, {"id": "fill", "name": "Fill", "description": "Keeps rows."}]}]
    FLOWS = [{"name": "Drop", "pitch": "Simpler", "picks": {"load": "main", "clean": "drop"}},
             {"name": "Fill", "pitch": "Keeps rows", "picks": {"load": "main", "clean": "fill"}}]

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
        self.assertEqual(store["steps"]["clean"]["question"], "Drop or fill?")

    def test_write_missing_builds_and_keeps_partial_progress(self):
        store = switch(self.begin(), "W2", {"plan": {"request": "r", "title": "T", "steps": []}, "cells": []})
        store = write_missing(store, {"load": "x = 1"})
        self.assertFalse(store["stories"]["W2"]["built"])
        store = write_missing(store, {"clean": "y = 2"})
        self.assertTrue(store["stories"]["W2"]["built"])
        self.assertEqual(view(store)["undo_label"], "Built W2")

    def test_write_missing_never_overwrites_written_code(self):
        store = write_missing(self.begin(), {"load": "a"})
        store = write_missing(store, {"load": "b"})
        self.assertEqual(store["steps"]["load"]["variants"]["v1"]["code"], "a")

    def test_last_output_is_latest_step_with_output(self):
        store = self.begin()
        store["stories"]["W1"]["outputs"] = {"load": "5 rows", "clean": ""}
        self.assertEqual(view(store)["stories"][0]["last_output"], "5 rows")

    def test_write_missing_operation_returns_checkout(self):
        result = apply_operation({"operation": "write_missing", "store": self.begin(), "codes": {"load": "x = 1"},
                                  "snapshot": {"plan": {"request": "r", "title": "T", "steps": []}, "cells": []}, "current_cells": []})
        self.assertIn("load", [op["key"] for op in result["checkout"]["insert"]])
```
(Adapt the last assertion's field names to what `checkout_operations` emits for inserts; the requirement is that the new cell is inserted.)

- [ ] **Step 2: Run to verify they fail**

Run: `.venv/bin/python -m pytest tests/test_stories.py -q -k WorkflowStart`
Expected: FAIL (`start() got an unexpected keyword argument 'pool'`)

- [ ] **Step 3: Implement** as the Interfaces block says. `validate_store` must accept the step's `"question"` key (default `""`). Undo for `start` stays as today ("New plan").

- [ ] **Step 4: Run to verify they pass, then the suite**

Run: `make test`
Expected: all pass.

---

### Task 4: Planner page: workflow cards, variants in the graph, BUILD

**Files:**
- Modify: `labextension/src/planWorkspace.ts`, `labextension/style/index.css`

**Interfaces:**
- Consumes: draft `steps[].variants`, `steps[].question`, `workflows` (Task 1); revision result `workflows`.
- Produces: types `PlanVariant = { id: string; name: string; description: string }`, `PlanWorkflow = { name: string; pitch: string; picks: Record<string, string> }`; `PlanStep` gains optional `variants?: PlanVariant[]`, `question?: string`, `approach?: string`; `PlanDraft` gains `workflows?: PlanWorkflow[]`.
- Produces: `onApprove(steps: PlanStep[], mode: PlanMode, decisionPoint: DecisionPoint, choice: { pool: PlanStep[]; workflows: PlanWorkflow[]; chosen: number })` — `steps` are the chosen workflow's steps in pool order, each with `approach = "<variant name>: <description>"` when its step has ≥2 variants.
- Produces: `onAsk(text: string, fresh: boolean)` — `fresh` true for the first question after `start()`.

- [ ] **Step 1: Implement**
- Cards row between header and columns, shown only when the draft has ≥2 workflows: per card "W<n> · <name>" (+ " ✓ recommended" on the first), pitch, path text (picked variant names joined " → "), and one "Choice:" line per step with ≥2 variants: `<question> <variant name>. <description>`. Clicking selects (default 0) and re-renders.
- Graph node: if the step has ≥2 variants, list their names, the selected workflow's one bold; steps not in the selected workflow get class `aif-plan-node-off` (dimmed). No path highlight.
- Approve label: `BUILD W<n> · CREATE FIRST CELL` / `BUILD W<n> · CREATE <k> CELLS` (k = chosen workflow's step count) when the draft has workflows.
- `+ ADD STEP` adds the new step to every workflow's picks with its single variant; removing a step deletes it from every workflow's picks. A chat revision sends `workflows` and replaces them with the result's.
- After `open()` with ≥2 workflows, the planner's summary is already said (it names which to start with) — no extra message.
- `ask()` passes `fresh` (true the first time after `start()`).

- [ ] **Step 2: Verify**

Run: `make local-build`
Expected: `compiled successfully`.

---

### Task 5: Notebook wiring: start several workflows, generate per variant, ask back, Build

**Files:**
- Modify: `labextension/src/stories.ts`, `labextension/src/index.ts`, `labextension/src/planPanel.ts`, `labextension/style/index.css`

**Interfaces:**
- Consumes: Task 3 operations; Task 4 `onApprove`/`onAsk`.
- Produces: `startPlan(choice?: { pool: PlanStep[]; workflows: PlanWorkflow[]; chosen: number }): Promise<void>` (passes `pool`, `workflows`, `chosen` to the `start` operation); `writeMissing(codes: Record<string, string>): Promise<string | null>`; `StoryInfo` gains `last_output: string`.
- Produces: planPanel `deps.buildWorkflow: () => Promise<void>`.

- [ ] **Step 1: Implement**
- `generateCellWithNotebookKernel`: send `purpose` as `` `${purpose} Approach: ${approach}` `` when `cell.approach` is set.
- `materializeApprovedPlan` receives `choice` and calls `versions.startPlan(choice)`.
- Ask-back in `submit`: keep `conversation: {role, content}[]` (reset when `onAsk` says `fresh`) and `questionsAsked` (reset too). Pass `history`, notebook context and `may_ask: questionsAsked < 2` to `converse` (extend the kernel code in `converseWithNotebookKernel`; get context with `notebook_context(get_ipython().user_ns)`). If the turn is a clarification with a question and asking is allowed: reply in the planner chat with message + question, count it, return. Otherwise draft; the draft request is the first user message plus each later "Planner asked: <q>\nUser answered: <a>" pair.
- `buildWorkflow()`: for each step of the active workflow whose picked variant has no code, in order, generate code with `approach` from that variant (when its step has ≥2 variants); stop at the first failure (report it); then `versions.writeMissing(codes)` with what was generated. Steps' generation context uses earlier step ids as today.
- Steps panel: option text `W2 · Fill (not built)` when not built; option `title` = last result; under the select `Last result: <last_output>` for the active workflow when non-empty; a `BUILD W<n>` button in the workflow bar when the active workflow is not built (disabled while busy).

- [ ] **Step 2: Verify**

Run: `make local-build && make test`
Expected: compiles; all tests pass.

---

### Task 6: Browser check and journal

**Files:**
- Modify: `RESEARCH_JOURNAL.md`

- [ ] **Step 1: Scratch copy** of `git show HEAD:notebooks/ai_first_blank.ipynb`, scripted model (no `AI_FIRST_MODEL_ENDPOINT`).
- [ ] **Step 2: Check:** "Build a model workflow" → two cards (Quick baseline ✓ / Balanced split) with the Choice line; graph lists the split variants with one bold; BUILD W1 creates cells; picker shows "W2 · Balanced split (not built)"; switch to W2 → shared cells only + BUILD W2; build → split cell added, "(not built)" gone; Undo works; cell headers show only "① <title>" without overlapping the Ask button.
- [ ] **Step 3: Note** that ask-back needs a live model (scripted never asks); if Ollama is available, check one ask-back turn; otherwise record it as unverified in the browser.
- [ ] **Step 4: Journal entry** (decision: workflows replace approach questions; ask-back rules; what was cut and why; verification).
