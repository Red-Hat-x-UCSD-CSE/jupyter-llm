# Planner versioning rethink + plan side panel — design

Date: 2026-12-02 · Owner: Callie (high-level planner) · Status: approved 2026-12-02, implemented

## Why

Feedback from the 11/24 meeting with Prof. Coblenz:

1. Work out a better way of versioning: what decides that something is a new
   version, instead of every step being saved like a stack?
2. Make it visible which cell belongs to which planner step, with the planner
   line shown next to the cell on hover.

Not in this round: lock a hand-edited cell (Coblenz: hold off), the "in scope"
function (meaning unclear, ask Coblenz), connecting Fiona's option cards to
step alternatives (future work, below).

Success: after an hour of work, the version history holds a short list of
meaningful moments, and anyone looking at the notebook can tell which plan
step each cell implements while seeing Fiona's option cards and the plan at
the same time.

## Where it stands today

- `version_tree.py` + `labextension/src/versioning.ts` store a tree of
  whole-notebook snapshots (plan + generated cell code + short outputs) in
  notebook metadata. Limit 200 versions / 4 MB.
- Versions are committed on: plan creation and revision, each created cell,
  each agent revision, "Saved … before" snapshots (before switching, comparing,
  approving, new plan, revision), every restore, and 0.6 s after any cell run
  whose generated code changed (`versioning.ts:395`). Identical content is
  skipped by `content_hash`. Result: a long, mostly linear stack.
- Generated cells carry `metadata.aif.id` = the step id
  (`index.ts:1698`). Step status (missing / stale / current) is computed in
  `planStatus.ts`.
- Plan, Notebook and Versions are full-page views switched by the nav bar
  (`index.ts:1733`).

## Approaches considered

| Idea | Summary | Verdict |
|---|---|---|
| 1. Decision checkpoints | Version only when something is decided; edits fold into next checkpoint | **Picked** (with 2) |
| 2. Per-step alternatives | Each step keeps a few distinct approaches; a checkpoint records which one each step uses | **Picked** (with 1) |
| 3. Result-change versions | Version when a run changes outputs | Rejected: needs runs, noisy with random/time outputs |
| 4. Keep all, collapse in UI | Same saving, milestones in the UI | Rejected: hides the problem, doesn't answer the question |

For the panel: **A, a docked side panel next to the notebook** (picked) versus
B, a planner line inside each cell only (cheaper, but you only see one step at
a time). A keeps the hover line from B as the cell header.

## Design

### Data model (replaces schema 1; old histories are discarded, not migrated)

> **As built:** checkpoints keep the existing `plan` + `cells` snapshot (cells
> already hold per-step code and output) under the key `versions`, plus a
> `choices` map. This kept checkout code unchanged. The sketch below shows the
> intent.

```
tree = {
  schema: 2,
  active_id: "c4" | null,
  next_number, branch_count,
  steps: {                         # per-step alternatives (idea 2)
    "<step id>": {
      alternatives: {
        "A": { label, code, source: "planner"|"agent"|"plus-ai"|"plus-blank"|"review",
               created_at },
        "B": ...
      }
    }
  },
  checkpoints: {                   # notebook-level history (idea 1)
    "c4": { id, number, parent_id, label, kind, branch, created_at,
            plan,                  # plan contract, as today
            choices: { "<step id>": "A" | "B" ... },
            code:    { "<step id>": "<code at this checkpoint>" },
            outputs: { "<step id>": "<short output>" },
            results: [...] }       # saved comparison results, as today
  }
}
```

- An **alternative** is a *different approach* to a step. It is created only by:
  the planner's first cell for a step (A), the **+** button, or the "keep both"
  outcome of a downstream impact review.
- A checkpoint stores the code each step had at that moment, so in-place edits
  (below) are recoverable from older checkpoints without becoming alternatives.

### What creates a checkpoint (the rule)

A checkpoint is created only when something is **decided**:

| Event | Checkpoint label (example) |
|---|---|
| Plan approved | "Approved plan: <title>" |
| Plan revised after approval | "Revised plan" |
| Agent revision applied (APPLY) | "Revised <step>" |
| Impact review outcome chosen (continue / new branch / keep) | as today |
| Alternative chosen for a step (switching A→B) or a new one added with + | "<step>: using B" |
| Fiona option chosen via "Use this option" → APPLY | "Revised <step>" (same as agent revision) |

These no longer create versions: cell creation one at a time (folded into the
approval checkpoint, then the latest checkpoint is updated in place until the
next decision); running cells; "Saved … before" snapshots; restore/switch.

**Hand edits (decided: option a):** typing in a step's cell changes that
step's *current alternative in place*. The change is written into the next
checkpoint. Nothing is lost because the previous checkpoint still holds the old
code. Before switching checkpoints, unsaved hand edits are folded into the
active checkpoint (updated in place, not a new node).

**Switching / restoring** moves `active_id` only. Deciding something new while
on an older checkpoint creates a child there → that is the only way the
checkpoint history forks ("Branch 2"). Alternatives inside a step are not
branches.

### Plan side panel (panel A)

- A right-docked panel, open by default once a plan is approved, toggled from
  the nav bar. The full-page Plan view remains for drafting/revising before
  approval; Versions remains a full-page view.
- One row per step: number, title, status chip (reuse `planStatus.ts`),
  alternative chips (`A ▾ B`), **+** button, GO TO CELL.
- Warning on a step whose upstream step's chosen alternative differs from the
  one it was built on ("built on ① A, now using ① B"). This reuses the
  dependency analysis in `planner_review.py`; it only warns, it does not
  rewrite.
- **+** offers: "Ask AI for another approach" (cell agent, same contract) or
  "Write my own" (copy of current code). Creates a new alternative and switches
  to it (a checkpoint).
- Hand-written cells without `aif.id` are not listed.

### Cell ↔ step link

- Every generated cell gets a small header: `① Load Data · scores → average`
  (step number, title, inputs → outputs). Purpose shows on hover.
- Hover a cell → its step row highlights in the panel. Hover a step row → its
  cell highlights and scrolls into view.
- Fiona's option cards stay inside the cell, unchanged.

### Fiona's branch (decided: option b)

Merge `fiona/option-result-preview` into the planner branch so both features
run in one notebook. Her cards and step alternatives stay independent; choosing
an option becomes a normal revision → checkpoint. Conflicts found in a trial
merge (2026-12-02): only built files (`static/*.js`, `package.json`,
`index.js.map`, regenerate with the build) and `RESEARCH_JOURNAL.md` (keep both
entries). Source files merged cleanly and typecheck.

## Order of work

0. Housekeeping (Callie runs these): point `origin` at
   `Red-Hat-x-UCSD-CSE/jupyter-llm`, read the new fork-and-pull docs, commit the
   existing planner work in logical commits, merge Fiona's branch.
1. Versioning: schema 2 in `version_tree.py` with tests first, then
   `versioning.ts` call sites.
2. Side panel + cell headers + hover link.
3. Browser test with qwen 7B, journal entry, update `demo-script.md`.

## Constraints

- Prototype: no migration of schema 1 histories.
- Keep the 200-checkpoint / 4 MB limits; alternatives count toward 4 MB.
- Variables are still not stored; rerun after switching (unchanged).
- Must keep working with the local Ollama model and the fake test model.

## Non-goals

- Cell lock, "in scope", connecting Fiona's options to alternatives.
- Merging the two isolated-kernel modules (`option_preview.py`,
  `planner_review.py`). Recommended as a follow-up cleanup.
- Versioning hand-written cells.

## Left to the builder (my calls, flagged)

- Max alternatives per step: 5 (my call; + is disabled at 5 with a note).
- Alternative letters never reused after deletion (removal added later; see addendum 2).
- Panel width 320 px, collapsible (my call).
- Cell creation during "Next step" mode updates the latest checkpoint in place
  rather than adding nodes (my call; keeps one node per approval).

## Open questions for later

- Should Fiona's unchosen options become step alternatives? (Talk to Fiona.)
- What did Coblenz mean by "in scope"?
- Should the + tree eventually show alternatives as a visual tree per step?

## Addendum (2026-12-02): side panel as a connected path

Approved in chat after the first build. The panel's steps render as connected
cards in plan order, like the planner graph, with chips, +, GO TO CELL and
warnings unchanged inside each card.

- The connector between neighboring cards is labelled with the upper step's
  outputs that the lower step lists as inputs; if none overlap, the upper
  step's outputs; if it has none, an unlabelled line.
- Steps not yet created stay in the path, greyed.
- Only neighboring steps are connected; skip-level dependencies are not drawn
  (the ⚠ warnings still cover them).
- Cards reuse the planner card look (border #d1dbe8, radius 9px). No
  "needs · gives" line on cards (cell headers show it).
- Not in scope: alternatives as side branches (option B); the full-page Plan view.

## Addendum 2 (2026-12-02): folding switches, removal, warning actions

Approved in chat after testing.

- Back-to-back alternative switches with nothing else changed update one
  version instead of adding one each. Adding an alternative always adds one.
- Alternatives can be removed (× on hover, no undo: older versions keep the
  code). Not the one in use, not the last one. No version is created. Letters
  are not reused.
- The ⚠ warning offers RERUN FROM HERE and CHECK DOWNSTREAM (the existing
  impact review, "before" = the code the step was written for).
- A Save checkpoint button in the nav bar saves edits as "Saved by you" when
  something changed.
