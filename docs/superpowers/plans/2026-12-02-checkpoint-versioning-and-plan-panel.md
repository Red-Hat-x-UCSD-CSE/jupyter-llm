# Checkpoint Versioning + Plan Side Panel Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Versions are created only at decisions, each plan step keeps a short list of alternative approaches, and a docked plan panel links every generated cell to its step.

**Architecture:** History logic stays in Python (`version_tree.py`, unit-tested) and is called from the extension through the existing `version_operation_in_notebook` kernel entry point. The extension gains one focused file for the docked panel (`planPanel.ts`) and one for cell headers and hover linking (`cellLink.ts`); `versioning.ts` and `index.ts` change only at their call sites.

**Tech Stack:** Python 3 + unittest/pytest (`make test`), TypeScript JupyterLab 4 extension (`make local-build`), local Ollama `qwen2.5-coder:7b` and the fake test model for browser checks.

**Spec:** `docs/superpowers/specs/2026-12-02-planner-versioning-and-side-panel-design.md`

## Global Constraints

- **No git commands.** The user handles commits, merging Fiona's branch and PRs once the build is done. Steps that would commit are skipped.
- Schema 1 histories are discarded, not migrated (`SCHEMA_VERSION = 2`).
- Keep `MAX_VERSIONS = 200` and `MAX_TREE_BYTES = 4 * 1024 * 1024`; alternatives count toward the 4 MB.
- At most 5 alternatives per step (`MAX_ALTERNATIVES = 5`); letters A, B, C, D, E, never reused; no delete.
- Variables are still not stored; switching requires a rerun (unchanged copy: "Rerun cells after switching to rebuild variables and outputs.").
- Hand-written cells (no `metadata.aif.id`) are not versioned, not listed in the panel, get no header.
- Fiona's option cards stay inside the cell and are not connected to alternatives.
- New behavior must not fabricate cells or canned responses when the live provider is unavailable (CONTRIBUTING.md).
- Panel width 320 px, collapsible.

**Deviation from the spec's data model (my call, update the spec in Task 6):** a checkpoint keeps the existing `plan` + `cells` snapshot (which already holds per-step code and output keyed by step id) instead of separate `code`/`outputs` maps, and the internal key stays `versions`. This keeps `checkout_operations` and every existing caller working. New fields: `tree["alternatives"]` and each version's `choices`.

## Review Focus

1. **Hand edit, then a decision on another step:** the edit must ride into the new checkpoint and update the edited step's *current* alternative, not create one. (Task 2 test `test_hand_edit_updates_current_alternative`)
2. **Switching with unsaved hand edits:** the edits must survive as one "Edits before switching" checkpoint; switching with no edits must create no node. (Task 1 test `test_switch_with_edits_saves_once`)
3. **Run All on 5 cells:** one run must not add any checkpoint. (Task 1 test `test_amend_never_adds_versions`)
4. **+ "Ask AI" returns a clarifying question or fails** (Ollama busy, timeout): no alternative is created, and the panel says why. (Task 4 Step 4 manual check)
5. **Choosing alternative B of an upstream step:** downstream steps built on A must show the warning and must not be rewritten. (Task 2 test `test_upstream_choice_warns_downstream`)

---

### Task 1: Decision-only checkpoints (schema 2, amend, switch-only checkout)

**Files:**
- Modify: `jupyter_ai_first/version_tree.py` (`SCHEMA_VERSION`, `empty_tree`, `validate_tree`, new `amend`, delete `restore`, `apply_operation`)
- Test: `tests/test_version_tree.py`

**Interfaces:**
- Produces:
  - `empty_tree() -> dict` now includes `"alternatives": {}`; `"schema": 2`.
  - `validate_tree(tree)` returns `empty_tree()` plus `"discarded_old_history": True` when `tree["schema"] == 1`.
  - `amend(tree, snapshot) -> tuple[dict, str | None]`: changes the active version in place. It adds cells whose key is not in the active version, appends their plan steps if missing, and refreshes `output` for cells whose code equals the active code. It never changes existing cell code, label or kind. With no active version, it creates the root (`label="Started plan"`, `kind="plan"`). Returns `(tree, active_id)`.
  - `apply_operation` accepts `"amend"`; `"restore"` is removed; `"switch"` with `request["snapshot"]` first runs `commit(..., label="Edits before switching", kind="edit")`, which dedupes by `content_hash` so it creates nothing without edits.

- [ ] **Step 1: Write failing tests** in `tests/test_version_tree.py` (replace `restore` tests and import):

```python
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

def test_switch_with_edits_saves_once(self):
    tree, v1 = started()
    tree, v2, _ = commit(tree, snapshot(code="df = v2"), label="Revised Prepare", kind="cell")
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
```

- [ ] **Step 2: Run and see them fail**
Run: `.venv/bin/python -m pytest tests/test_version_tree.py -q`
Expected: FAIL (`amend` not defined / schema mismatch).

- [ ] **Step 3: Implement** `amend`, schema 2, the switch-with-snapshot behavior, and remove `restore` and its tests. `tree_view` rows keep their fields; drop `restored_from`.

- [ ] **Step 4: Run all tests**
Run: `make test`
Expected: all pass (count changes from 114; no failures).

---

### Task 2: Per-step alternatives

**Files:**
- Modify: `jupyter_ai_first/version_tree.py`
- Test: `tests/test_version_tree.py`

**Interfaces:**
- Consumes: Task 1 `amend`, `commit`, `empty_tree`.
- Produces:
  - `tree["alternatives"][step_id] = {"order": ["A", ...], "items": {"A": {"label": str, "code": str, "source": "planner"|"plus-ai"|"plus-blank"|"review", "built_on": {upstream_step_id: letter}, "created_at": iso}}}`
  - Every version gets `"choices": {step_id: letter}`.
  - `_sync_alternatives(tree, version_id) -> None`: for each cell in that version, if the step has no alternatives, it creates `A` (`source="planner"`). Otherwise it sets `items[choice]["code"]` to the cell code, which is decision (a): a hand edit changes the current alternative in place. Called at the end of `commit` and `amend`.
  - `add_alternative(tree, snapshot, *, step_id, code, label, source) -> tuple[dict, str, str]`: raises `ValueError("This step already has 5 alternatives")` at the cap. It assigns the next letter, records `built_on` from the active choices of the step's `depends_on`, and commits a checkpoint (`label=f"{title}: added {letter}"`, `kind="alternative"`) whose cell code is `code` and whose choice is the new letter. Returns `(tree, version_id, letter)`.
  - `choose_alternative(tree, snapshot, *, step_id, letter) -> tuple[dict, str]`: first syncs the current snapshot (so pending hand edits are kept in the old alternative), then commits `label=f"{title}: using {letter}"`, `kind="alternative"` with that alternative's code.
  - `record_review`: when the candidate changes a step's code and the cap allows it, the candidate checkpoint gets a new alternative for that step (`source="review"`). At the cap it reuses the current letter (documented limitation).
  - `step_warnings(tree) -> dict[str, list[str]]`: for the active version, returns step id → messages like `"Built on ① A, now using ① B"`. Step numbers come from plan order.
  - `apply_operation` accepts `"add_alternative"` and `"choose_alternative"` and returns `checkout` (like `commit` with `current_cells`). Every response includes `"alternatives"` (tree field), `"choices"` (active version's) and `"warnings"` (`step_warnings`).

- [ ] **Step 1: Write failing tests**

```python
def test_first_cell_becomes_alternative_a(self):
    tree, v1 = started()
    self.assertEqual(tree["alternatives"]["prepare"]["order"], ["A"])
    self.assertEqual(tree["versions"][v1]["choices"], {"prepare": "A"})

def test_hand_edit_updates_current_alternative(self):
    tree, _ = started()
    tree, _, _ = commit(tree, snapshot(code="df = typed"), label="Revised plan", kind="plan")
    alts = tree["alternatives"]["prepare"]
    self.assertEqual((alts["order"], alts["items"]["A"]["code"]), (["A"], "df = typed"))

def test_add_and_choose_alternative(self):
    tree, _ = started()
    tree, vb, letter = add_alternative(tree, snapshot(), step_id="prepare", code="df = other", label="Other", source="plus-blank")
    self.assertEqual((letter, tree["versions"][vb]["choices"]["prepare"]), ("B", "B"))
    tree, va = choose_alternative(tree, snapshot(code="df = other"), step_id="prepare", letter="A")
    self.assertEqual(tree["versions"][va]["cells"][0]["code"], "df = data")
    self.assertEqual(tree["versions"][va]["label"], "Prepare: using A")

def test_alternative_cap(self):
    tree, _ = started()
    for i in range(4):
        tree, _, _ = add_alternative(tree, snapshot(), step_id="prepare", code=f"df = {i}", label=str(i), source="plus-blank")
    with self.assertRaisesRegex(ValueError, "already has 5 alternatives"):
        add_alternative(tree, snapshot(), step_id="prepare", code="df = 9", label="9", source="plus-blank")

def test_upstream_choice_warns_downstream(self):
    two = snapshot(extra_step=True)
    two["cells"].append({"key": "score", "title": "Score", "code": "s = df", "aif": {"id": "score"}, "output": ""})
    tree, _, _ = commit(empty_tree(), two, label="Approved plan", kind="plan")
    tree, _, _ = add_alternative(tree, two, step_id="prepare", code="df = other", label="Other", source="plus-blank")
    self.assertEqual(step_warnings(tree), {"score": ["Built on ① A, now using ① B"]})
    self.assertEqual(tree["versions"][tree["active_id"]]["cells"][1]["code"], "s = df")

def test_review_keep_both_adds_alternative(self):
    tree, _ = started()
    tree, base_id, cand_id = record_review(tree, base=snapshot(), candidate=snapshot(code="df = revised"), chosen="keep", label="Revision")
    self.assertEqual(tree["alternatives"]["prepare"]["order"], ["A", "B"])
    self.assertEqual((tree["versions"][base_id]["choices"]["prepare"], tree["versions"][cand_id]["choices"]["prepare"]), ("A", "B"))
```

- [ ] **Step 2: Run and see them fail.** Run: `.venv/bin/python -m pytest tests/test_version_tree.py -q`. Expected: FAIL (names not defined).
- [ ] **Step 3: Implement** the interfaces above.
- [ ] **Step 4: Run** `make test`. Expected: all pass.

---

### Task 3: Extension uses decisions only, and exposes alternatives

**Files:**
- Modify: `labextension/src/versioning.ts` (run sync → amend; checkout uses switch with snapshot; remove restore UI; new API)
- Modify: `labextension/src/index.ts:1507` and `:1593` (`Created cell…` commits → `versions.amend()`)

**Interfaces:**
- Consumes: Task 1/2 operations `amend`, `switch` (with `snapshot`), `add_alternative`, `choose_alternative`, and the response fields `alternatives`, `choices` and `warnings`.
- Produces (added to `createVersionManager`'s return):
  - `amend: () => Promise<void>`
  - `addAlternative: (stepId: string, code: string, label: string, source: 'plus-ai' | 'plus-blank') => Promise<boolean>` (applies the checkout to the notebook, like `createBranch`)
  - `chooseAlternative: (stepId: string, letter: string) => Promise<boolean>`
  - `stepState: () => { alternatives: Record<string, { order: string[]; items: Record<string, { label: string; source: string }> }>; choices: Record<string, string>; warnings: Record<string, string[]> }`
  - `onChanged: (listener: () => void) => void` (fires after every operation, so the panel can re-render)
- `continueBranch` drops its `'Before revision'` commit. The single commit of `after` already carries pending edits.
- After `load()` returns a response with `discarded_old_history`, call `onActivity('Older version history used a previous format and was cleared.')`.

- [ ] **Step 1: Make the changes**, keeping the existing queue (`enqueue`) and `persist()` patterns.
- [ ] **Step 2: Typecheck.** Run: `cd labextension && npx tsc --noEmit -p .`. Expected: no output, exit 0.
- [ ] **Step 3: Build.** Run: `make local-build`. Expected: build completes.
- [ ] **Step 4: Browser check with the fake model** (`make local`). Approve a plan and create 3 cells one at a time, then Run All twice. Versions should show **1** checkpoint ("Approved plan…" or "Started plan"), not 4+.

---

### Task 4: Docked plan side panel

**Files:**
- Create: `labextension/src/planPanel.ts`
- Modify: `labextension/src/index.ts` (mount next to the notebook after approval; nav-bar toggle next to `Plan`)
- Modify: `labextension/style/index.css` (`.aif-plan-panel`, 320 px, collapsed state)

**Interfaces:**
- Consumes: Task 3 `stepState`, `addAlternative`, `chooseAlternative`, `onChanged`; existing `stepStatuses()` (`index.ts` ~1702), `refineCellWithNotebookKernel` (`index.ts:293`), GO TO CELL behavior from the plan overview.
- Produces: `createPlanPanel(deps: { host: HTMLElement; steps: () => PlanStep[]; statuses: () => Record<string, StepStatus>; versions: <Task 3 API>; goToCell: (stepId: string) => void; askForApproach: (stepId: string) => Promise<string>; currentCode: (stepId: string) => string; onActivity: (m: string) => void }) => { node: HTMLElement; render: () => void; highlight: (stepId: string | null) => void; setOpen: (open: boolean) => void }`.
- Each step row shows `① Title`, a status chip using the existing labels (NOT CREATED / NEEDS RUN / UP TO DATE), letter chips with the active one marked (clicking another letter calls `chooseAlternative`), a **+** menu with "Ask AI for another approach" and "Write my own", GO TO CELL, and any warning lines.
- `askForApproach` calls `refineCellWithNotebookKernel` with the request `"Write a different approach to this step that keeps the same inputs and outputs."`. If the result is a clarifying question, it throws `Error('The AI asked a question instead. Use REFINE CELL on the cell to answer it.')`. "Write my own" uses `currentCode(stepId)`.
- The **+** button is disabled at 5 alternatives, with the title "This step has 5 alternatives (the limit)".
- The panel opens by default once a plan is approved. The full-page Plan view stays for drafting and revising.

- [ ] **Step 1: Implement** `planPanel.ts` and mount it.
- [ ] **Step 2: Typecheck and build.** `cd labextension && npx tsc --noEmit -p .` then `make local-build`. Expected: clean.
- [ ] **Step 3: Browser check (fake model).** Write my own on step 1 → chips `A B`, B active, one new checkpoint. Click A → cell code returns, one more checkpoint. Step 2 shows "Built on ① A, now using ① B" only while B is active.
- [ ] **Step 4: Browser check (Ollama).** "Ask AI for another approach" makes B with different code. Then stop Ollama and click it again: the panel shows the error and no alternative or checkpoint is added.

---

### Task 5: Cell ↔ step headers and hover link

**Files:**
- Create: `labextension/src/cellLink.ts`
- Modify: `labextension/src/index.ts` (call from where `decorateNotebookCells` runs)
- Modify: `labextension/style/index.css` (`.aif-step-header`, `.aif-step-linked`)

**Interfaces:**
- Consumes: Task 4 `highlight(stepId)`; cell metadata `aif.id`, `aif.title`, `aif.inputs`, `aif.outputs`, `aif.purpose`.
- Produces: `linkCellsToSteps(panel: NotebookPanel, steps: () => PlanStep[], onHover: (stepId: string | null) => void) => { highlightCell: (stepId: string | null) => void; refresh: () => void }`.
- The header text is `${number} ${title} · ${inputs.join(', ') || '—'} → ${outputs.join(', ') || '—'}`, where the number is the circled step number (①…⑳) from plan order. `purpose` goes in the `title` attribute.
- Hovering a cell calls `onHover(stepId)` and leaving calls `onHover(null)`. The panel row's hover calls `highlightCell(stepId)`, which adds `.aif-step-linked` and runs `scrollIntoView({ block: 'nearest' })`.
- Headers sit above Fiona's option cards and the cell agent panel and don't move them.
- `refresh()` runs after checkout, alternative changes and plan revision.

- [ ] **Step 1: Implement and wire.**
- [ ] **Step 2: Typecheck and build** (same commands, clean).
- [ ] **Step 3: Browser check.** Every generated cell has a header, and hand-written cells have none. Hovering cell 3 highlights row ③. Hovering row ① highlights and scrolls to cell 1. After choosing a different alternative, the headers are still correct.

---

### Task 6: End-to-end check, journal, demo script, spec update

**Files:**
- Modify: `RESEARCH_JOURNAL.md` (new entry `## 2026-12-0X — Decision checkpoints, step alternatives, plan panel` in the existing Decision / Verification / Limitations format)
- Modify: `~/Downloads/ersp/demo-script.md` (replace §5 Versions; add the panel and + steps)
- Modify: the spec (data-model deviation noted above)

- [ ] **Step 1: Full test run.** `make test`. Expected: all pass.
- [ ] **Step 2: Demo-script run with qwen 7B.** Follow the scores scenario end to end. Record the checkpoint count after §1–§4 (target: about 5 or fewer) and compare it with the old flow.
- [ ] **Step 3: Write the journal entry,** with numbers from Step 2 and the limitations (review at cap reuses the letter; no delete; variables not stored).
- [ ] **Step 4: Stop and report to the user.** Next steps are theirs: commit, merge `fiona/option-result-preview` (expected conflicts only in built files and the journal), push to the fork, open a PR.
