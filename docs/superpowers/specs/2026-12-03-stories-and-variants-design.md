# Stories and variants: replacing the version tree

Date: 2026-12-03
Status: design approved in conversation; awaiting doc review
Replaces: the version tree, branches, and Versions page in
`2026-12-02-planner-versioning-and-side-panel-design.md`
Mockup (clickable, throwaway): https://claude.ai/artifact/LTfbeU9DpH4Afu5mBqhziY

## Why

Prof. Coblenz saw the 12/3 demo. His feedback:

- Versioning and branching are too confusing ("Branch 3 · v6"). The model
  should be a DAG like the whiteboard: steps 1..n, each step with variants,
  and a run is a path through them (V1 = A, B, D; V2 = A, C, E).
- The high-level planner should offer several workflows up front, so the
  decision points come first.
- Users need a clear notional machine.
- The AI inside a cell should create variants (Fiona's refine flow), and
  those variants should show up on the Sequence's variant page.
- Different code must never share a letter. Today a hand edit overwrites the
  chosen approach's code in place (`version_tree.py` `_sync_alternatives` and
  `_keep_pending_edits`), so "A" can mean different code in different versions.

The user is a data scientist working in the notebook. They want to try a few
whole pipelines, change one step at a time, and compare results without
tracking which setup produced which number.

## The notional machine

Shown in one line on the page:

> **Steps** are the plan. **Variants** are different ways to do one step.
> A **story** is one variant picked for each step. The story you are on
> changes when you change it. Other stories never do.

## Goals

- Replace versions and branches with **stories** (a pick per step) and
  **variants** (named, immutable code for a step).
- One page: planner, Sequence (story + steps), and notebook visible together.
  No tabs to switch between.
- The planner proposes 2–3 complete workflows; the user picks one to start.
- Variants are created from inside a cell (AI refine options, the user's own
  idea, or a hand edit).

## Non-goals

- No history of past states beyond Undo. Going back to "V1 as it was
  yesterday" is only possible if the user saved a copy first (accepted trade).
- No conversion of old branch history (see Migration).
- No changes to how cells are generated or how impact analysis works.

## Anti-goals (a failure even if it works)

- Any new number-or-branch label the user has to decode ("Branch 3 · v6").
- A story changing when the user didn't touch it.
- Two different pieces of code shown under the same variant name.
- A story showing steps it doesn't have (greyed-out placeholders etc.).

## Decisions made with the user

1. **Variants have short names** saying what they do ("Drop missing rows",
   "Fill with averages"). Letters/ids are internal only.
2. **Every code change makes a new variant.** A hand edit, an AI refine pick,
   or a "+" idea each add a variant to the step. The old variant keeps its code.
   An edit is saved via "Save as variant" with a name field, prefilled
   "<old name> (edited)".
3. **A story has only its own steps.** Switching to V2 shows exactly V2's
   steps in the notebook.
4. **The story you are on updates in place.** Going back to V1 and adding
   step 4 edits V1; no V3 is created. V2 is untouched.
5. **"Save as new story"** copies the current story (named "Copy of V1",
   renameable) and switches to the copy. This is the only way to branch.
6. **Undo** reverts the last change (up to 20). No other history.
7. **"+ add step"** offers steps from other stories ("Evaluate (from V1)",
   reusing its picked variant) or "Describe a new step".
8. **Planner proposes 2–3 complete workflows** with a one-line pitch each,
   drawn as a DAG where shared steps appear once. The user picks one to start.
   **The others are kept** as stories marked "not built"; building one later
   reuses code for variants already written and generates only the rest.
9. **Step rows show only the picked variant**, plus "N other ways ▸". Opening
   a row shows the other variants and "+ variant" on a single line that
   scrolls sideways instead of wrapping.
10. **Variants from the cell's AI** follow Fiona's refine flow: asking the AI
    about a cell returns option cards (name, description, code, "Use this
    variant") plus a "+ Your own idea" card. Picking one adds it to the step's
    variants and selects it in the current story.
11. **One page.** Planner and Sequence merge into a left panel beside the
    notebook. The Versions tab goes away. The global prompt above the notebook
    goes away; the planner's goal box is the only prompt.
12. **Migration:** for a notebook saved with schema 2, the active version
    becomes story V1. Each step's existing approaches become named variants
    (label kept, or the step title if empty). Branch history is dropped, the
    same way schema 1 history was dropped.

## Approaches considered

- **A. Replace the version tree with a stories store (chosen).** Only option
  where the code matches the notional machine.
- B. Keep the version tree, make stories labels on versions. Less code, but
  versions are immutable and "V1 updates as you work" needs mutation; the
  branch tree stays underneath.
- C. One notebook file per story. Shared steps get copied and drift; loses
  the DAG.

## Data model (stored in notebook metadata, schema 3)

```
{
  "schema": 3,
  "steps": {
    "<step_id>": {
      "contract": {id, title, purpose, agent_role, inputs, outputs, depends_on},
      "variants": {
        "<variant_id>": {
          "name": "Drop missing rows",
          "description": "Remove rows with any blank.",
          "code": "...",            // never changes after creation
          "source": "planner|refine|own-idea|edit|review|migrated",
          "built_on": {"<upstream_step_id>": "<variant_id>"},
          "created_at": "..."
        }
      },
      "order": ["<variant_id>", ...],
      "next_id": 3               // ids never reused
    }
  },
  "stories": {
    "V1": {"name": "Quick baseline", "pitch": "...", "steps": ["load", "clean", ...],
            "picks": {"load": "<variant_id>", ...}, "built": true, "outputs": {"<step_id>": "short summary"}}
  },
  "story_order": ["V1", "V2", "V3"],
  "active": "V1",
  "request": "the goal text",
  "undo": [ ...up to 20 snapshots of {steps-diff or full steps, stories, active}, with a label ]
}
```

- A variant whose code has never been written (unbuilt story) has
  `code: null` and is written when the story is built.
- A variant is "shared" when two built stories pick it; the cell header says
  "same code as V2".
- Undo snapshots may store full `stories` + only the step ids touched; the
  builder decides the exact shape within `MAX_TREE_BYTES`.

## What carries over from the current code

| Keep | From | Becomes |
|---|---|---|
| per-step `alternatives` | `version_tree.py` | each step's `variants` (now immutable, named) |
| `built_on` + `warning_sources` / `step_warnings` | `version_tree.py` | "written for X, now using Y: rerun" warning, per story |
| `checkout_operations` | `version_tree.py` | applying a story to the notebook (insert/update/delete/relabel/order) |
| `normalize_snapshot`, size caps, `validate_tree` pattern | `version_tree.py` | same checks on schema 3 |
| never-reused ids (`_next_letter` idea) | `version_tree.py` | `next_id` per step |
| plan `decisions` (2–4 options per key choice) | `plan_session.py` | seed for the 2–3 workflows |
| impact analysis | `planner_review.py` | unchanged; feeds rerun warnings |
| `run_comparison` | `planner_review.py` | comparing two stories |
| step status (`planStatus.ts`), cell headers (`cellLink.ts`) | labextension | unchanged |

Dropped: versions, `parent_id`, branches, `tree_view`, `amend`/`switch_only`
folding, `record_review`'s forced branch (a review result is just a new
variant), `_keep_pending_edits`, `MAX_ALTERNATIVES = 5` (line scrolls now;
keep a high safety cap such as 26), the Versions panel in `versioning.ts`.

## Build order (each piece usable on its own)

1. **Stories store.** New `jupyter_ai_first/stories.py` with the operations
   below, `stories_operation_in_notebook` entry point, tests. Rewire
   `versioning.ts` (or a new `stories.ts`) to call it and keep the notebook in
   sync. Remove the Versions panel.
2. **One page.** Merge `planPanel.ts` (Sequence) and the planner overview from
   `planWorkspace.ts` into one left panel beside the notebook: goal box, story
   list with "Save as new story", step rows, "+ add step", Map. Remove
   `createPrompt` (global prompt above the notebook) and the
   High-level planner / Notebook / Sequence / Versions tabs. Keep Run and Undo.
3. **Workflows up front.** Extend the plan prompt (`plan_session.py`
   `_PLAN_SHAPE` / `_PLAN_RULES`) to return 2–3 workflows sharing a step pool;
   a picker screen; unpicked workflows become unbuilt stories; "Build Vn".
4. **Variants from the cell AI.** Bring in Fiona's option cards
   (`fiona/option-result-preview`) so a cell's "Ask AI" returns options; each
   pick, own idea, or saved edit calls `add_variant`. Coordinate with Fiona
   before merging her branch.

## Piece 3 scope (agreed with the user 12/4)

Stories are called **workflows** (W1, W2…) in the UI. Reduced to what a data
scientist (often a beginner) gains most from:
- The planner returns a **pool of steps**; a step where approaches truly
  differ carries a plain-language `question` and 2–3 named **variants**, each
  with a one-line trade-off. It returns **1–2 workflows** (a third only if it
  differs in a result-changing choice). The first is the recommended one.
- **Decision questions about approach are replaced** by this: the question
  becomes the label on each workflow card ("How to handle missing ages? → Drop
  those rows. Simpler; loses 177 rows."). The planner's chat says which to pick
  when unsure. Users can still mix per step in the Steps panel.
- **Questions about goal/data stay conversational**, asked before planning,
  only when the answer changes the plan and can't be inferred; one at a time,
  at most two, each with a stated default ("I'll treat `survived` as the
  outcome — say if not"). The conversation history is sent with each turn.
- Planner page: workflow cards (name, pitch, path as text, the choice), graph
  lists each step's variants with the selected one bold (no path highlight).
  BUILD creates the selected workflow's cells; the others are kept **not built**.
- Steps panel: "(not built)" in the workflow picker, a plain **Build Wn**
  button that writes only missing variants, and the workflow's last result.
- Scripted (no model) fallback: one fixed alternative, enough for a demo.
- Cut on purpose: path highlighting, "reuses N / writes M" summaries, an
  intake form, a side-by-side results comparison (decide after the demo).

## Store operations (piece 1)

- `load(tree)`: validate, migrate schema 2 → 3.
- `start(request, workflows, chosen)`: create steps, variants, stories;
  only the chosen story is built.
- `pick(story, step, variant)`: change the active story's pick; downstream
  steps become "needs run".
- `add_variant(step, name, description, code, source)` → new id; picks it in
  the active story.
- `save_as_new(name?)` → copy of active story, becomes active.
- `switch(story_id, current_cells)` → checkout operations. Unsaved hand edits
  in the notebook are saved as a new variant ("<name> (edited)") of the story
  being left before switching, so nothing is lost.
- `add_step(contract | existing_step_id, after?)` → added to active story only.
- `remove_step(step_id)`: from active story only.
- `build(story_id)`: mark built; returns which variants still need code.
- `rename_story`, `undo`.

## Calls made while writing this (not discussed; check these)

- **Typing directly in a cell** (not via "Edit code") marks the cell
  "edited" with a "Save as variant" button. If the user switches story
  without saving, the edit is saved automatically as "<name> (edited)" so
  nothing is lost.
- **Planner chat revisions** ("add a step to remove outliers") apply to the
  active story only, the same as rule 4.
- **Adding a step from another story** whose `depends_on` steps aren't in the
  current story offers to add those too, instead of adding a broken step.
- **Undo** also updates the notebook cells to match the restored story.
- **"Not built" stories** generate code only for variants with `code: null`,
  in step order, the same way cells are generated today.

## After this project (proposal alignment, not in scope here)

Agreed 12/3 to build stories first, then:
- Per-step **checks** proposed from success criteria (editable, not forced);
  checks belong to the step, so every variant must pass the same ones.
- **Input/output warnings** (warn, don't block) when a step uses a variable
  no earlier step in the story makes.
- **Inferred intake**: the planner shows goal / data / expected output /
  success criteria as an editable summary and asks only for what it can't
  guess (a deliberate change from the proposal's form; note in the journal).
- Reorder buttons: dropped.
- **Per-variant history** (Coblenz, later): each variant keeps its own edit
  history, so the in-between edits aren't lost when an edit becomes a new
  "(edited)" variant. Deferred until the simple model is solid.

## Open for the builder

- Exact undo snapshot shape (within the size cap).
- How the workflow DAG on the picker screen is drawn (mockup uses cards +
  a steps × variants grid; whiteboard shows arrows).
- Whether a variant no story uses can be deleted (suggest: yes, from an
  opened row, never the picked one).
- Wording "other ways" vs "variants" in rows: try with users.
- Where outputs are summarized per story (mockup: per cell).
