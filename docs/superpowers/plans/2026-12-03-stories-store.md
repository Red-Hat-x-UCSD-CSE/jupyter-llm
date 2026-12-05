# Stories Store (piece 1) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the version tree (versions, branches, letters) with a stories store (steps with named, immutable variants; stories that pick one variant per step), and show it in the existing Sequence panel.

**Architecture:** A new pure-Python module `jupyter_ai_first/stories.py` owns all rules and is called from the browser through the kernel, exactly as `version_tree.py` is today (`callPlannerReview(..., 'stories_operation_in_notebook', ..., 'stories')`). A new `labextension/src/stories.ts` replaces `versioning.ts`: it keeps the notebook-sync plumbing (snapshot, checkout, persist, queue) and drops the Versions panel. `planPanel.ts` (Sequence) shows the story selector, named variants, and Undo. Pieces 2–4 of the spec (one page, workflows, cell-AI variants) are NOT in this plan.

**Tech Stack:** Python 3 (unittest style, run with pytest), TypeScript JupyterLab extension (built with `make local-build`).

**Spec:** `docs/superpowers/specs/2026-12-03-stories-and-variants-design.md`

## Global Constraints

- Notebook metadata key for the new store: `aif_stories`. Schema number: `3`. The old key `aif_version_tree` is read only for migration and never written or deleted.
- Variant `code` never changes after it is set, with two exceptions: `None` → first code (unbuilt), and an unshared `source == "edit"` variant that is still picked (an edit in progress, see Task 2).
- Variant ids are per step, `"v1"`, `"v2"`, … from `next_id`; never reused after removal.
- Variant names are unique within a step; a clash appends `" 2"`, `" 3"`, ….
- Story ids `"V1"`, `"V2"`, … never reused. A new story copy is named `"Copy of V1"`.
- Undo keeps at most 20 entries; whole store (including undo) stays under `MAX_STORE_BYTES = 4 * 1024 * 1024`; drop oldest undo entries first to fit, then raise `ValueError` if still too large.
- `MAX_VARIANTS_PER_STEP = 26`, `MAX_STORIES = 20`, `MAX_OUTPUT_CHARS = 300`.
- User-facing words: "story", "variant", "Save as new story", "Undo". Never "version", "branch", or "approach" in new UI text.
- Never modify `notebooks/ai_first_blank.ipynb`; browser-test on a copy (see Task 8).
- Per project rule, the user runs `git` and `make` commands themselves: at each Commit step, show the command and explain it; run it only if the user says to.

## Review Focus

1. **Typing in a cell, then running it twice** — must produce one "(edited)" variant, not "(edited) (edited)". Pinned in Task 2 (`test_repeat_edit_updates_same_edit_variant`).
2. **Switching story with an unsaved hand edit** — edit is kept as a variant of the story being left. Pinned in Task 3 (`test_switch_saves_pending_edit_to_story_left`).
3. **Removing a variant another story picks** — must refuse, not break that story. Pinned in Task 3 (`test_remove_variant_used_by_other_story_refused`).
4. **Opening an old notebook whose history has two approaches with empty labels** — names must be distinct. Pinned in Task 4 (`test_migrate_empty_labels_get_distinct_names`).
5. **A corrupt or hand-edited `aif_stories`** (active story missing, pick pointing at a missing variant) — load raises a clear error and the UI leaves metadata untouched. Pinned in Task 1 (`test_validate_rejects_dangling_pick`) and Task 6 (unusable flag, carried over from `versioning.ts`).

---

## File structure

- Create `jupyter_ai_first/stories.py` — store rules, migration, operations, kernel entry point.
- Create `tests/test_stories.py` — one `TestCase` class per task.
- Create `labextension/src/stories.ts` — notebook sync + manager API (no panel UI).
- Modify `labextension/src/planPanel.ts` — story selector, named variants, "N other ways", Undo.
- Modify `labextension/src/index.ts` — use the story manager; remove Versions tab and Save version button.
- Delete (Task 8): `jupyter_ai_first/version_tree.py`, `tests/test_version_tree.py`, `labextension/src/versioning.ts`, Versions-panel CSS in `labextension/style/index.css`.

## Shared shapes (used by every task)

Store (exactly as in the spec's "Data model", plus):
```
store["story_order"]: list[str]; store["next_story"]: int; store["request"]: str; store["title"]: str
store["undo"]: list[{"label": str, "state": {steps, stories, story_order, active, next_story, request, title}}]
story["outputs"]: {step_id: str}
variant fields: name, description, code (str | None), source, built_on, created_at
```
Snapshot (unchanged from today's `normalize_snapshot`): `{"plan": {"request","title","steps":[contract…], "decision_point", "decisions"}, "cells": [{"key","title","code","aif","output"}]}`.

View returned by every operation (`view(store) -> dict`):
```
{"store": store, "active": "V1",
 "stories": [{"id","name","pitch","built","path": "Load CSV → Drop missing rows", "step_count"}],
 "steps": {step_id: {"title", "order": [vid…], "variants": {vid: {"name","description","source","has_code": bool}}}},
 "picks": {step_id: vid}, "story_steps": [step_id…],
 "warnings": {step_id: ["Written for Clean data: Drop missing rows, now using Fill with averages"]},
 "warning_sources": {step_id: [{"upstream","built","now"}]},   # built/now are variant NAMES
 "undo_label": str | None}
```
Operations that change the notebook also return `"checkout"` (same shape as today's `checkout_operations`) and `"story": {"plan": {...}, "cells": [...]}` — the active story rendered as a snapshot, used by `index.ts`'s `restoreVersionState`.

---

### Task 1: Store basics — empty, validate, start, view, warnings

**Files:**
- Create: `jupyter_ai_first/stories.py`
- Test: `tests/test_stories.py` (class `StartAndViewTests`)

**Interfaces:**
- Produces: `empty_store() -> dict`, `validate_store(store: Any) -> dict` (deep copy; `None` → empty), `start(store, snapshot) -> dict` (new store from a plan snapshot: one story V1 named from `plan.title` or `"Story 1"`, one variant per plan step named after the step title with `source "planner"` and `code` from the matching cell or `None`; pushes undo "New plan" if the old store had stories), `view(store) -> dict`, `story_snapshot(store, story_id) -> dict`, `warning_sources(store) -> dict`, `MAX_STORE_BYTES`, `MAX_VARIANTS_PER_STEP`, `MAX_STORIES`.
- Reuse `normalize_snapshot` and `content` caps from `version_tree.py` by copying them into `stories.py` (that module is deleted in Task 8; do not import from it).

- [ ] **Step 1: Write failing tests**

```python
def plan_snapshot(cells=None):  # helper; "prepare" -> "score" depends on prepare
    ...
class StartAndViewTests(unittest.TestCase):
    def test_start_makes_one_built_story(self):
        v = view(start(empty_store(), plan_snapshot({"prepare": "df = data"})))
        self.assertEqual(v["active"], "V1")
        self.assertEqual(v["story_steps"], ["prepare", "score"])
        self.assertEqual(v["steps"]["prepare"]["variants"]["v1"]["name"], "Prepare")
        self.assertTrue(v["steps"]["prepare"]["variants"]["v1"]["has_code"])
        self.assertFalse(v["steps"]["score"]["variants"]["v1"]["has_code"])
    def test_story_snapshot_orders_cells_by_story_steps(self): ...  # cells only for steps with code
    def test_validate_rejects_dangling_pick(self):
        store = start(empty_store(), plan_snapshot({"prepare": "x"}))
        store["stories"]["V1"]["picks"]["prepare"] = "v9"
        with self.assertRaises(ValueError): validate_store(store)
    def test_validate_rejects_missing_active(self): ...
    def test_validate_rejects_wrong_schema(self): ...  # schema 2 dict is NOT accepted here (migration is Task 4)
    def test_warning_when_upstream_pick_differs_from_built_on(self):
        # build store by hand: score.v1.built_on = {"prepare": "v1"}, story picks prepare v2
        self.assertEqual(view(store)["warning_sources"]["score"], [{"upstream": "prepare", "built": "Prepare", "now": "Other"}])
```

- [ ] **Step 2:** Run `.venv/bin/python -m pytest tests/test_stories.py -q` — expected: FAIL (module not found).
- [ ] **Step 3:** Implement the interfaces above in `jupyter_ai_first/stories.py`. `validate_store` checks: schema 3; `active in stories`; every story step exists in `steps`; every pick exists in that step's variants; `story_order` lists exactly the story ids. `story_snapshot` builds `plan.steps` from each story step's `contract` in story order and `cells` from picked variants whose `code` is not `None` (`aif` = contract fields as today's cells carry them: `id, title, purpose, agent_role, inputs, outputs, depends_on`).
- [ ] **Step 4:** Run the tests — expected: PASS.
- [ ] **Step 5: Commit** — `git add jupyter_ai_first/stories.py tests/test_stories.py && git commit -m "Add stories store: start, validate, view"`

---

### Task 2: `sync` — record the notebook into the active story

**Files:** Modify `jupyter_ai_first/stories.py`; Test `tests/test_stories.py` (class `SyncTests`)

**Interfaces:**
- Consumes: Task 1.
- Produces: `sync(store, snapshot, label: str) -> dict`. Replaces today's `commit` and `amend`.

Rules (in this order, per cell in the snapshot):
1. Step not in store → create it (contract from plan, or `{id, title}` from the cell), variant `v1` named after the title, `source "planner"`; append to active story `steps` (in plan order) and pick it.
2. Picked variant `code is None` → set its code (first write); set `built_on` from current picks of `depends_on`.
3. Code equals picked variant code → only refresh `story.outputs[step]`.
4. Code differs and picked variant is `source "edit"`, picked by no other story → update its code in place (edit in progress).
5. Code differs otherwise → new variant `"<picked name> (edited)"` (unique-name rule), `source "edit"`, picked; `built_on` from current picks.

Then: update every existing step's `contract` from `plan.steps`; remove from the active story any step that is absent from `plan.steps` (the step itself stays in `steps` for other stories); store `request`/`title` from the plan. Push one undo entry labelled `label` only if steps/stories changed (output-only refreshes push nothing).

- [ ] **Step 1: Write failing tests**

```python
class SyncTests(unittest.TestCase):
    def test_new_cell_for_unbuilt_step_sets_code_without_new_variant(self): ...  # order == ["v1"]
    def test_same_code_refreshes_output_without_undo_entry(self): ...  # len(undo) unchanged, outputs["prepare"] == "3 rows"
    def test_hand_edit_makes_named_edit_variant(self):
        # picks["prepare"] == "v2"; name == "Prepare (edited)"; v1 code unchanged
    def test_repeat_edit_updates_same_edit_variant(self):
        # sync edit "a", then edit "b": order == ["v1","v2"], v2 code == "b"
    def test_edit_of_shared_edit_variant_makes_new_variant(self):
        # V2 also picks v2 -> next edit creates v3 "Prepare (edited) 2"
    def test_step_removed_from_plan_leaves_story_but_stays_in_store(self): ...
    def test_new_plan_step_appended_in_plan_order(self): ...
```

- [ ] **Step 2:** Run — FAIL. **Step 3:** Implement `sync` with helper `_new_variant(store, step_id, name, description, code, source) -> str` (enforces `MAX_VARIANTS_PER_STEP` and unique names) and `_push_undo(store, label)` (snapshot of the store minus `undo`; trims to 20 and to `MAX_STORE_BYTES`). **Step 4:** Run — PASS.
- [ ] **Step 5: Commit** — `git commit -m "Stories: record notebook edits as named variants"`

---

### Task 3: Story and variant operations

**Files:** Modify `jupyter_ai_first/stories.py`; Test `tests/test_stories.py` (class `OperationTests`)

**Interfaces:**
- Consumes: Tasks 1–2.
- Produces (each returns the new store; each pushes one undo entry with the given human label):
  - `pick(store, step_id, variant_id) -> dict` — label `"<step title> → <variant name>"`; no-op (no undo) if already picked.
  - `add_variant(store, step_id, name, description, code, source, select=True) -> tuple[dict, str]` — returns new id; `select=False` keeps the current pick (used for "keep current, save the AI's version as another way").
  - `remove_variant(store, step_id, variant_id) -> dict` — `ValueError` if picked by any story or if it is the step's last variant.
  - `save_as_new(store, name: str | None = None) -> dict` — copy of active story, id `V{next_story}`, name `"Copy of V1"` by default, becomes active; `ValueError` past `MAX_STORIES`.
  - `rename_story(store, story_id, name) -> dict` — empty name refused.
  - `switch(store, story_id, snapshot) -> dict` — first `sync(store, snapshot, "Your edits in <old id>")` (so pending edits stay with the story being left), then set `active`. Pushes no extra undo entry beyond sync's.
  - `add_step(store, step_id) -> dict` — adds an existing step (from another story) to the active story with the first other story's pick; also adds any missing `depends_on` steps before it; `ValueError` if already present.
  - `undo(store) -> dict` — restores the last entry's state; `ValueError("Nothing to undo")` if empty.
  - `checkout_operations(current_cells, target_cells) -> dict` — moved verbatim from `version_tree.py`.

- [ ] **Step 1: Write failing tests**

```python
class OperationTests(unittest.TestCase):
    def test_pick_changes_only_active_story(self): ...  # V2 picks unchanged
    def test_pick_same_variant_adds_no_undo(self): ...
    def test_add_variant_select_false_keeps_pick(self): ...
    def test_remove_variant_used_by_other_story_refused(self): ...
    def test_remove_last_variant_refused(self): ...
    def test_removed_variant_id_not_reused(self): ...  # remove v2, add -> "v3"
    def test_save_as_new_copies_and_switches(self): ...  # active "V2", name "Copy of V1", V1 unchanged after later pick
    def test_switch_saves_pending_edit_to_story_left(self):
        # on V1 edit prepare code, switch to V2 with that snapshot: V1 picks edit variant, V2 does not
    def test_add_step_brings_missing_dependencies(self): ...  # V2 lacks prepare+score; add_step("score") -> ["prepare","score"]
    def test_undo_restores_previous_story_state(self): ...
    def test_undo_empty_raises(self): ...
    def test_undo_trims_to_twenty(self): ...
```

- [ ] **Step 2:** Run — FAIL. **Step 3:** Implement. **Step 4:** Run — PASS.
- [ ] **Step 5: Commit** — `git commit -m "Stories: pick, add/remove variants, save as new, switch, undo"`

---

### Task 4: Migrate schema-2 version trees

**Files:** Modify `jupyter_ai_first/stories.py`; Test `tests/test_stories.py` (class `MigrationTests`)

**Interfaces:**
- Produces: `migrate_version_tree(tree: Mapping) -> dict` — returns a schema-3 store, no undo entries, `"migrated": True` in the store (the view reports it once so the UI can say "Older version history was converted; branches were not kept").

Rules: the active version becomes story V1 (`name` = its plan title or `"Story 1"`, `steps` = its plan step order, `built` = True). For each step, each item in `tree["alternatives"][step]["order"]` becomes a variant in that order: `name` = item `label` or the step title; duplicate names get `" (<letter>)"` appended; `source "migrated"`; `code` from the item. Picks = active version `choices`. If the active version's cell code differs from the picked item's code, add `"<name> (edited)"` and pick it. Steps with a cell but no alternatives entry get one variant from the cell. Schema-1 or empty trees → `empty_store()`.

- [ ] **Step 1: Write failing tests** — build a schema-2 tree with the existing `version_tree` functions inside the test (`commit`, `add_alternative`) before Task 8 deletes them; save that tree as a JSON fixture `tests/fixtures/version_tree_schema2.json` so the test survives Task 8.

```python
class MigrationTests(unittest.TestCase):
    def test_migrate_active_version_becomes_v1(self): ...
    def test_migrate_letters_become_named_variants_in_order(self): ...
    def test_migrate_empty_labels_get_distinct_names(self):
        # two items with label "" on step "Prepare" -> names "Prepare", "Prepare (B)"
    def test_migrate_unsaved_cell_code_becomes_edit_variant(self): ...
    def test_migrate_schema1_gives_empty_store(self): ...
```

- [ ] **Step 2:** Run — FAIL. **Step 3:** Implement. **Step 4:** Run — PASS.
- [ ] **Step 5: Commit** — `git add tests/fixtures/version_tree_schema2.json …` / `git commit -m "Stories: convert old version trees"`

---

### Task 5: `apply_operation` and the kernel entry point

**Files:** Modify `jupyter_ai_first/stories.py`; Test `tests/test_stories.py` (class `ApplyOperationTests`)

**Interfaces:**
- Produces: `apply_operation(request: Mapping) -> dict` and `stories_operation_in_notebook(request_json: str) -> None` (prints JSON, like today's `version_operation_in_notebook`).

Request: `{"operation": str, "store": dict | None, "old_tree": dict | None, ...}`. If `store` is None and `old_tree` is given, migrate first. Operations and their extra fields:

| operation | fields | calls | returns checkout? |
|---|---|---|---|
| `load` | — | — | no |
| `start` | `snapshot` | `start` | no |
| `sync` | `snapshot`, `label` | `sync` | no |
| `apply_cells` | `snapshot`, `cells: {step_id: code}`, `name`, `source`, `select: bool` | `sync` then `add_variant` per cell | yes if `select` |
| `pick` | `step_id`, `variant_id`, `snapshot`, `current_cells` | `sync` then `pick` | yes |
| `add_variant` | `step_id`, `name`, `description`, `code`, `source`, `snapshot`, `current_cells` | `sync` then `add_variant` | yes |
| `remove_variant` | `step_id`, `variant_id` | `remove_variant` | no |
| `save_as_new` | `name?`, `snapshot` | `sync` then `save_as_new` | no |
| `rename_story` | `story_id`, `name` | `rename_story` | no |
| `switch` | `story_id`, `snapshot`, `current_cells` | `switch` | yes |
| `add_step` | `step_id`, `snapshot`, `current_cells` | `sync` then `add_step` | yes |
| `undo` | `current_cells` | `undo` | yes |

Every response = `view(store)` plus, where marked, `"checkout": checkout_operations(current_cells, story_snapshot(store, active)["cells"])` and `"story": story_snapshot(store, active)`. Unknown operation → `ValueError`.

- [ ] **Step 1: Write failing tests**

```python
class ApplyOperationTests(unittest.TestCase):
    def test_load_migrates_old_tree(self): ...   # uses the Task 4 fixture
    def test_switch_returns_checkout_and_story(self): ...  # checkout["delete"] lists a step V2 lacks
    def test_apply_cells_select_false_keeps_cells(self): ...  # no "checkout" key
    def test_unknown_operation_raises(self): ...
    def test_entry_point_prints_json(self): ...  # redirect stdout, json.loads works
```

- [ ] **Step 2:** Run — FAIL. **Step 3:** Implement. **Step 4:** `make test` — all PASS (old version-tree tests still pass too).
- [ ] **Step 5: Commit** — `git commit -m "Stories: operation dispatcher and kernel entry point"`

---

### Task 6: `stories.ts` — story manager replacing `versioning.ts`

**Files:**
- Create: `labextension/src/stories.ts`
- Modify: `labextension/src/index.ts` (imports, `createVersionManager` call at ~1613, call sites listed below, nav at ~1829–1866, `load` at ~2045)

**Interfaces:**
- Consumes: Task 5 operations via `call(request)` = `callPlannerReview(panel, 'stories_operation_in_notebook', request, 'stories', MODEL_TIMEOUT_MS, 'stories')`.
- Produces:

```ts
export type VariantInfo = { name: string; description: string; source: string; has_code: boolean };
export type StoryInfo = { id: string; name: string; pitch: string; built: boolean; path: string; step_count: number };
export type StepState = {
  steps: Record<string, { title: string; order: string[]; variants: Record<string, VariantInfo> }>;
  picks: Record<string, string>; storySteps: string[];
  warnings: Record<string, string[]>; warningSources: Record<string, WarningSource[]>;
  stories: StoryInfo[]; active: string | null; undoLabel: string | null;
};
export type StorySnapshot = VersionSnapshot; // same {plan, cells} shape as today
export function createStoryManager(deps: StoryDeps): {
  load(): Promise<StorySnapshot | null>;
  snapshot(): StorySnapshot;
  withCellCodes(s: StorySnapshot, updates: Record<string, string>): StorySnapshot;
  startPlan(): Promise<void>;
  sync(label: string): Promise<void>;
  applyCells(cells: Record<string, string>, name: string, source: string, select: boolean): Promise<string | null>;
  pick(stepId: string, variantId: string): Promise<string | null>;
  addVariant(stepId: string, code: string, name: string, source: string): Promise<string | null>;
  removeVariant(stepId: string, variantId: string): Promise<string | null>;
  saveAsNew(): Promise<string | null>;
  renameStory(storyId: string, name: string): Promise<string | null>;
  switchStory(storyId: string): Promise<string | null>;
  undo(): Promise<string | null>;
  endDraft(): void;
  location(): string;            // "V1 · Quick baseline"
  stepState(): StepState;
  onChanged(listener: () => void): void;
};
```
`StoryDeps` = today's `VersionDeps` minus `host`, `top`, `buildComparison`; `onCheckedOut` receives `StorySnapshot`.

Copy from `versioning.ts` unchanged: `managedCells`, `snapshot`, `outputSummary`, `enqueue`, `scheduleSave`/`persist` (key `aif_stories`), `applyCheckout`, `withCellCodes`, the `unusable` guard, `draftingPlan`/`endDraft`. `load` reads `aif_stories`, else sends `old_tree` from `aif_version_tree`; if the result has `migrated`, call `onActivity('Older version history was converted to stories; branches were not kept.')`.

Call-site mapping in `index.ts`:

| today | becomes |
|---|---|
| `versions.commit(label, kind)` (1326, 1694, 1999), `versions.amend()` (1516, 1603) | `stories.sync(label)` (use `"Updated cells"` where there was no label) |
| `versions.startPlan(...)` (2004) | `stories.startPlan()` |
| `versions.continueBranch(base, after, …)` (1278), `versions.applyOnBranch(base, candidate, label)` (1669), `versions.createBranch(…)` (1302, 1668) | `stories.applyCells(changedCodes(base, candidate), label, 'review', true)` |
| `versions.recordReview(base, candidate, 'keep', …)` (1287) | `stories.applyCells(changedCodes(base, candidate), label, 'review', false)` |
| `versions.saveCheckpoint()` (1831) | `stories.saveAsNew()` |
| `versions.button()`, `close()`, `isOpen()` | removed (Versions tab and its open/closed handling go away) |
| `versions.load()` (2045) | `stories.load()` |

`changedCodes(base, candidate): Record<string,string>` — new helper in `stories.ts`: cells in `candidate` whose code differs from `base` or are new.

Nav (~1829): the `💾 Save version` button becomes `Save as new story` (same position and style); add an `Undo` button left of it, disabled when `stepState().undoLabel` is null, `title` = `Undo: <label>`; the location text shows `stories.location()`.

- [ ] **Step 1:** Write `stories.ts` with the interface above and switch `index.ts` to it (keep `versioning.ts` file present but unused until Task 8).
- [ ] **Step 2:** `make local-build` — expected: build succeeds, no TypeScript errors. (`grep -n "versions\." labextension/src/index.ts` returns nothing.)
- [ ] **Step 3: Commit** — `git commit -m "Use the stories store from the notebook UI"`

---

### Task 7: Sequence panel shows stories and named variants

**Files:** Modify `labextension/src/planPanel.ts`, `labextension/style/index.css`

**Interfaces:**
- Consumes: Task 6 `StepState` and manager methods. `PlanPanelDeps.versions` becomes `PlanPanelDeps.stories` typed with `pick`, `addVariant`, `removeVariant`, `switchStory`, `saveAsNew`, `renameStory`, `undo`, `stepState`.

UI (matches the mockup's left panel, inside the existing Sequence panel):
- Top: a `<select aria-label="Story">` listing `V1 · <name>` for each story (switches on change), a pencil button to rename (inline input, Enter saves), and `Save as new story`.
- One row per step in `storySteps`: `<n>. <title>`, then the picked variant as a filled chip, then a text button `"<k> other way(s) ▸"` (or `"Try another way ▸"` when k = 0). Opening shows, on one line that scrolls sideways (`flex-wrap: nowrap; overflow-x: auto`), the other variant chips (click = `pick`), a `×` on each unpicked chip (calls `removeVariant`; tooltip "Remove this variant"), and `+ variant` (today's + menu: Ask AI / copy current code, now named via a name field defaulting to `"<step title> 2"`). Open/closed state is per step and survives re-render.
- Chip tooltip: the variant's description and source label.
- Warning line (from `warnings`) under a step, same placement as today, with names instead of letters.
- Replace the intro text with: `Steps are the plan. Variants are different ways to do one step. A story is one variant picked for each step. The story you are on changes when you change it. Other stories never do.`
- Messages after actions use the toast/`say` pattern already in the file: `"V1 now uses Fill with averages for Clean data. Run its cell and the cells after it."`, `"Saved V2 as a copy of V1. V1 stays as it was."`, `"Undid: <label>"`.
- Remove `MAX_ALTERNATIVES` and every "approach"/letter string.

- [ ] **Step 1:** Implement.
- [ ] **Step 2:** `make local-build` — succeeds; `grep -n -i "approach\|letter" labextension/src/planPanel.ts` returns nothing.
- [ ] **Step 3: Commit** — `git commit -m "Sequence panel: stories, named variants, undo"`

---

### Task 8: Remove the version tree and check in the browser

**Files:**
- Delete: `jupyter_ai_first/version_tree.py`, `tests/test_version_tree.py`, `labextension/src/versioning.ts`
- Modify: `labextension/style/index.css` (delete `.aif-version-*` rules), `RESEARCH_JOURNAL.md` (12/03 entry: Coblenz feedback, stories decision, migration trade-off)
- Create: `~/Downloads/ersp/test-script-stories.md` (browser checklist below)

- [ ] **Step 1:** Delete the files; `grep -rn "version_tree\|versioning" jupyter_ai_first labextension/src tests` returns nothing.
- [ ] **Step 2:** `make test` — all PASS. `make local-build` — succeeds.
- [ ] **Step 3: Browser check** on a scratch copy: copy `notebooks/ai_first_blank.ipynb` to the scratchpad keeping the name `ai_first_blank.ipynb`, then `env -u AI_FIRST_MODEL_ENDPOINT .venv/bin/jupyter lab <copy> --port 8899`. Checklist (write it into `test-script-stories.md`, then walk it):
  1. Approve a plan, create all cells → Sequence shows `V1 · <title>`, one chip per step.
  2. Edit a cell's code and run it twice → one `"<step> (edited)"` variant, picked; "1 other way ▸".
  3. Open the row, click the original variant → cell code reverts; later steps show needs-run.
  4. Save as new story → `V2 · Copy of V1` selected; pick the edited variant in V2; switch to V1 → V1 still has the original.
  5. Undo → last change reverted, notebook cells match.
  6. Reload the page → same story, picks, and names.
  7. Open a notebook saved before this change (a copy that has `aif_version_tree`) → activity line says history was converted; V1 matches its last active version.
- [ ] **Step 4: Commit** — `git commit -m "Remove the version tree; stories replace it"`; push to the fork branch only when the user says.
