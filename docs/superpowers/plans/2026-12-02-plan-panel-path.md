# Plan Panel as a Connected Path Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The docked plan panel shows steps as connected cards with the data passed between neighbors on each connector.

**Architecture:** Presentation-only change in `planPanel.ts` + CSS. A pure helper picks the connector label; rendering inserts a connector element between rows.

**Tech Stack:** TypeScript JupyterLab extension, CSS.

**Spec:** `docs/superpowers/specs/2026-12-02-planner-versioning-and-side-panel-design.md` (Addendum)

## Global Constraints

- No git commands; the user commits.
- Panel width stays 320 px; chips, +, GO TO CELL, warnings and hover behavior unchanged.
- No TypeScript test runner exists in this repo; verification is `tsc`, build, and a browser check.

## Review Focus

1. Step with no outputs → plain connector, no empty label. (Task 1 Step 3 browser check, scripted plan step "Print")
2. Long variable lists → label wraps/ellipsizes inside 320 px, not overflowing. (Task 1 Step 3)
3. Hover highlighting still applies to cards, not connectors. (Task 1 Step 3)
4. NOT CREATED steps are greyed but still connected. (Task 1 Step 3, scripted 4-step plan)
5. + menu still opens above the next connector (z-index). (Task 1 Step 3)

---

### Task 1: Connected path in the plan panel

**Files:**
- Modify: `labextension/src/planPanel.ts` (render loop; new exported helper)
- Modify: `labextension/style/index.css` (panel step + connector styles)
- Modify: `~/Downloads/ersp/test-script-versioning.md` (add a check under test 1)

**Interfaces:**
- Produces: `export function connectorLabel(upper: PlanStep, lower: PlanStep): string` — upper outputs ∩ lower inputs joined by ", "; else upper outputs joined; else "".
- Rows stay `li.aif-plan-panel-step`; connectors are `li.aif-plan-panel-link` (aria-hidden) between rows, text = label.
- Missing steps get class `aif-plan-panel-step-missing`.

- [ ] **Step 1: Implement** `connectorLabel` and render a connector before every row except the first.
- [ ] **Step 2: Typecheck and build.** `cd labextension && npx tsc --noEmit -p .` (no output), then `make local-build` (exit 0).
- [ ] **Step 3: Browser check** (scripted model, test notebook copy): 4-step plan, 3 cells created → 3 connectors with labels from the plan (e.g. `df` between ① and ②); ④ greyed and connected; hover a card highlights its cell; + menu on ② is not covered by the connector below; labels stay inside the panel.
- [ ] **Step 4: Update the test script** with the connector check.
