// Stories for the notebook's plan and generated cells. The rules live in
// jupyter_ai_first/stories.py; this file keeps the notebook and the stored
// stories in step: it sends snapshots, applies checkouts, and saves metadata.
//
// Steps are the plan. Variants are different ways to do one step. A story is
// one variant picked for each step. The story you are on changes when you
// change it; other stories never do.

import { NotebookActions, NotebookPanel } from '@jupyterlab/notebook';

import { endInsertIndex, placeCells, rememberPlaces, untagDuplicateSteps } from './cellOrder';
import { DecisionPoint, PlanDecision, PlanStep } from './planWorkspace';

const METADATA_KEY = 'aif_stories';
const OLD_METADATA_KEY = 'aif_version_tree';
const MAX_OUTPUT_CHARS = 300;
const SAVE_DELAY_MS = 1000;

export type VersionPlan = { request: string; title: string; steps: PlanStep[]; decision_point?: DecisionPoint; decisions?: PlanDecision[] };
export type VersionCell = { key: string; title: string; code: string; aif: Record<string, any>; output: string };
export type VersionSnapshot = { plan: VersionPlan; cells: VersionCell[] };
export type VersionResult = { name: string; state: string; current?: string; revision?: string };
// What a checkout restores: the current story's plan and written cells.
export type SavedVersion = VersionSnapshot;
export type WarningSource = { upstream: string; built: string; now: string; built_id: string; now_id: string };
export type VariantInfo = { name: string; description: string; source: string; has_code: boolean; used_in: string[] };
export type StoryInfo = { id: string; name: string; pitch: string; built: boolean; path: string; step_count: number; last_output: string };
export type StepState = {
  steps: Record<string, { title: string; order: string[]; variants: Record<string, VariantInfo> }>;
  picks: Record<string, string>;
  storySteps: string[];
  warnings: Record<string, string[]>;
  warningSources: Record<string, WarningSource[]>;
  stories: StoryInfo[];
  active: string | null;
  undoLabel: string | null;
};
export type VariantSource = 'plus-ai' | 'plus-blank' | 'refine' | 'review' | 'edit';
// One step of a workflow, as code to run on its own (for comparing workflows).
export type WorkflowStepCode = { id: string; title: string; purpose: string; code: string; inputs: string[]; outputs: string[] };
// A step of a workflow that has no code yet, with what the cell AI needs to write it.
export type UnwrittenStep = { contract: Record<string, any>; approach?: string; before: string[] };
// `order` is every step id in the workflow's order, written or not.
export type WorkflowCode = { cells: WorkflowStepCode[]; missing: UnwrittenStep[]; picks: Record<string, string>; order: string[] };

type Checkout = {
  delete: string[];
  update: Array<{ key: string; code: string }>;
  insert: Array<{ key: string; code: string; aif: Record<string, any> }>;
  relabel?: Array<{ key: string; aif: Record<string, any> }>;
  order: string[];
};

type StoryDeps = {
  panel: NotebookPanel;
  call: (request: unknown) => Promise<any>;
  getPlan: () => VersionPlan;
  onActivity: (message: string) => void;
  beforeCheckout: () => void;
  onCheckedOut: (story: SavedVersion) => void;
  onHistoryChange: () => void;
};

export type StoryManager = {
  load: () => Promise<SavedVersion | null>;
  snapshot: () => VersionSnapshot;
  withCellCodes: (snapshot: VersionSnapshot, updates: Record<string, string>) => VersionSnapshot;
  beginDraft: () => void;
  discardDraft: () => Promise<void>;
  startPlan: (choice?: { pool: unknown[]; workflows: unknown[]; chosen: number }) => Promise<void>;
  writeMissing: (codes: Record<string, string>, storyId: string, variants: Record<string, string>) => Promise<string | null>;
  sync: (label: string) => Promise<void>;
  applyCells: (base: VersionSnapshot, candidate: VersionSnapshot, name: string, source: VariantSource, select: boolean) => Promise<boolean>;
  pick: (stepId: string, variantId: string) => Promise<string | null>;
  addVariant: (stepId: string, code: string, name: string, source: VariantSource) => Promise<string | null>;
  removeVariant: (stepId: string, variantId: string) => Promise<string | null>;
  saveAsNew: () => Promise<string | null>;
  renameStory: (storyId: string, name: string) => Promise<string | null>;
  switchStory: (storyId: string) => Promise<string | null>;
  undo: () => Promise<string | null>;
  location: () => string;
  variantCode: (stepId: string, variantId: string) => string | null;
  workflowCells: (storyId: string) => WorkflowCode;
  writeInto: (storyId: string, codes: Record<string, string>, variants: Record<string, string>) => Promise<string | null>;
  stepState: () => StepState;
  onChanged: (listener: () => void) => void;
};

const EMPTY_STATE: StepState = { steps: {}, picks: {}, storySteps: [], warnings: {}, warningSources: {}, stories: [], active: null, undoLabel: null };

// A failure's message without the Python exception name ("ValueError: W3 is…" → "W3 is…").
function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message.replace(/^(?:[A-Za-z]+(?:Error|Exception)):\s*/, '') : 'unknown error';
}

function outputSummary(cell: any): string {
  const outputs = typeof cell.getOutputs === 'function' ? cell.getOutputs() : [];
  for (const output of outputs) {
    const text = output.output_type === 'stream'
      ? output.text
      : output.output_type === 'error'
        ? `${output.ename}: ${output.evalue}`
        : output.data?.['text/plain'];
    if (text) return (Array.isArray(text) ? text.join('') : String(text)).trim().slice(0, MAX_OUTPUT_CHARS);
  }
  return '';
}

// Cells in `candidate` whose code differs from `base`, or that `base` lacks.
export function changedCodes(base: VersionSnapshot, candidate: VersionSnapshot): Record<string, string> {
  const before = new Map(base.cells.map(cell => [cell.key, cell.code]));
  const changed: Record<string, string> = {};
  candidate.cells.forEach(cell => {
    if (before.get(cell.key) !== cell.code) changed[cell.key] = cell.code;
  });
  return changed;
}

export function createStoryManager(deps: StoryDeps): StoryManager {
  const { panel, call, onActivity } = deps;
  let store: any = null;
  let unusable = false;
  let queue: Promise<unknown> = Promise.resolve();
  let syncTimer: number | undefined;
  let saveTimer: number | undefined;
  let saving = false;
  // While a new plan is drafted (until it is approved), the screen shows the
  // old plan's cells but the planner holds the draft, so nothing is recorded
  // and story actions wait: the stored stories stay exactly as they were.
  let draftingPlan = false;
  let state: StepState = EMPTY_STATE;
  const listeners: Array<() => void> = [];

  const absorb = (result: any): void => {
    store = result.store;
    state = {
      steps: result.steps || {},
      picks: result.picks || {},
      storySteps: result.story_steps || [],
      warnings: result.warnings || {},
      warningSources: result.warning_sources || {},
      stories: result.stories || [],
      active: result.active ?? null,
      undoLabel: result.undo_label ?? null
    };
    listeners.forEach(listener => listener());
    deps.onHistoryChange();
  };

  const enqueue = <T>(work: () => Promise<T>): Promise<T> => {
    const result = queue.then(work, work);
    queue = result.then(() => undefined, () => undefined);
    return result;
  };

  const sharedModel = (): any => panel.content.model?.sharedModel;

  const managedCells = (): Array<{ cell: any; key: string; index: number; aif: Record<string, any> }> => {
    const seen = new Map<string, number>();
    const found: Array<{ cell: any; key: string; index: number; aif: Record<string, any> }> = [];
    (sharedModel()?.cells || []).forEach((cell: any, index: number) => {
      const aif = cell.getMetadata?.('aif');
      if (cell.cell_type !== 'code' || !aif || typeof aif !== 'object' || !aif.id || aif.branch) return;
      const id = String(aif.id);
      const count = (seen.get(id) || 0) + 1;
      seen.set(id, count);
      found.push({ cell, key: count === 1 ? id : `${id}#${count}`, index, aif });
    });
    return found;
  };

  const snapshot = (): VersionSnapshot => ({
    plan: deps.getPlan(),
    cells: draftingPlan ? [] : managedCells().map(({ cell, key, aif }) => ({
      key,
      title: String(aif.title || key),
      code: String(cell.getSource()),
      aif,
      output: outputSummary(cell)
    }))
  });

  const currentCells = (): Array<{ key: string; code: string; aif: Record<string, any> }> =>
    managedCells().map(({ cell, key, aif }) => ({ key, code: String(cell.getSource()), aif }));

  // Overlapping saves make Jupyter report that the file changed on disk, so
  // writes wait for any active save and collapse into one.
  const scheduleSave = (): void => {
    window.clearTimeout(saveTimer);
    saveTimer = window.setTimeout(() => {
      if (saving) {
        scheduleSave();
        return;
      }
      void panel.context.save();
    }, SAVE_DELAY_MS);
  };

  const onSaveState = (_sender: unknown, saveState: string): void => {
    saving = saveState === 'started';
  };
  panel.context.saveState.connect(onSaveState);

  const persist = (): void => {
    sharedModel()?.setMetadata(METADATA_KEY, store);
    scheduleSave();
  };

  const operate = async (request: Record<string, unknown>): Promise<any> => {
    if (unusable) throw new Error('The saved workflows could not be read, so they were left unchanged');
    if (draftingPlan && request.operation !== 'start') throw new Error('Approve or discard the new plan first');
    const result = await call({ ...request, store });
    absorb(result);
    persist();
    return result;
  };

  const applyCheckout = (checkout: Checkout): void => {
    const model = sharedModel();
    const find = (key: string): number => managedCells().find(item => item.key === key)?.index ?? -1;
    // Before step cells go away, note which step each own cell sat above.
    rememberPlaces(model, managedCells);
    model.transact(() => {
      checkout.delete
        .map(find)
        .filter(index => index >= 0)
        .sort((a, b) => b - a)
        .forEach(index => model.deleteCell(index));
      checkout.update.forEach(change => {
        const item = managedCells().find(candidate => candidate.key === change.key);
        if (!item) return;
        item.cell.setSource(change.code);
        // Old outputs no longer describe this code.
        item.cell.setOutputs([]);
        item.cell.execution_count = null;
      });
      checkout.relabel?.forEach(change => {
        managedCells().find(candidate => candidate.key === change.key)?.cell.setMetadata('aif', change.aif);
      });
    });
    // Insert each new cell straight into its place: before the next cell that
    // follows it in the target order, else after the last generated cell.
    // (Moving a just-inserted cell blanks or duplicates it in the shared model.)
    checkout.insert.forEach(cell => {
      model.transact(() => {
        const present = managedCells();
        const later = checkout.order.slice(checkout.order.indexOf(cell.key) + 1);
        const next = later.map(key => present.find(item => item.key === key)).find(Boolean);
        const index = next ? next.index : endInsertIndex(model, managedCells, checkout.order, cell.key);
        model.insertCell(index, { cell_type: 'code', source: cell.code, metadata: { aif: cell.aif }, outputs: [], execution_count: null });
      });
    });
    // Then put every generated cell in the story's order.
    placeCells(model, managedCells, checkout.order);
  };

  // Runs an operation that changes which code the notebook shows.
  // Resolves to null on success, or the reason it failed.
  const checkoutOperation = (request: Record<string, unknown>, failure: string): Promise<string | null> => enqueue(async () => {
    try {
      deps.beforeCheckout();
      const result = await operate({ snapshot: snapshot(), current_cells: currentCells(), ...request });
      if (result.checkout) applyCheckout(result.checkout);
      if (result.story) deps.onCheckedOut(result.story);
      return null;
    } catch (error) {
      const reason = reasonOf(error);
      onActivity(`${failure}: ${reason}`);
      return reason;
    }
  });

  // Resolves to null on success, or the reason it failed.
  const plainOperation = (request: Record<string, unknown>, failure: string): Promise<string | null> => enqueue(async () => {
    try {
      await operate(request);
      return null;
    } catch (error) {
      const reason = reasonOf(error);
      onActivity(`${failure}: ${reason}`);
      return reason;
    }
  });

  const sync = (label: string): Promise<void> => enqueue(async () => {
    if (draftingPlan) return;
    try {
      const current = snapshot();
      if (!store && !current.plan.steps.length && !current.cells.length) return;
      await operate({ operation: 'sync', snapshot: current, label });
    } catch (error) {
      onActivity(`Workflow not updated: ${reasonOf(error)}`);
    }
  });

  const onExecuted = (_sender: unknown, args: { notebook: unknown }): void => {
    if (args.notebook !== panel.content || !store) return;
    window.clearTimeout(syncTimer);
    // Running refreshes outputs, and keeps a hand edit as an "(edited)" variant.
    syncTimer = window.setTimeout(() => void sync('Edited a cell'), 600);
  };
  NotebookActions.executed.connect(onExecuted);
  // A pasted, duplicated or split step cell would otherwise count as an extra
  // step; it becomes the user's own cell instead. Runs after the change settles.
  let untagTimer: number | undefined;
  const onCellsChanged = (): void => {
    window.clearTimeout(untagTimer);
    untagTimer = window.setTimeout(() => {
      const model = sharedModel();
      if (model && untagDuplicateSteps(model)) {
        onActivity('A copy of a step cell is now your own cell. The step stays in its original cell.');
      }
    }, 0);
  };
  panel.content.model?.cells.changed.connect(onCellsChanged);
  // Also clean up copies saved in the notebook before this check existed.
  onCellsChanged();
  panel.disposed.connect(() => {
    window.clearTimeout(untagTimer);
    window.clearTimeout(syncTimer);
    window.clearTimeout(saveTimer);
    NotebookActions.executed.disconnect(onExecuted);
  });

  return {
    load: () => enqueue(async () => {
      const stored = sharedModel()?.getMetadata?.(METADATA_KEY);
      const old = stored ? null : sharedModel()?.getMetadata?.(OLD_METADATA_KEY);
      if (!stored && !old) return null;
      try {
        const result = await call({ operation: 'load', store: stored || null, old_tree: old || null });
        absorb(result);
        if (result.migrated) {
          persist();
          onActivity('Older version history was converted to workflows; branches were not kept.');
        }
        if (!result.active) return null;
        const story = await call({ operation: 'switch', store: result.store, story_id: result.active, snapshot: snapshot(), current_cells: currentCells() });
        return story.story as SavedVersion;
      } catch (error) {
        unusable = true;
        onActivity(`The saved workflows could not be read and were left unchanged: ${reasonOf(error)}`);
        return null;
      }
    }),
    snapshot,
    withCellCodes: (base, updates) => ({
      plan: base.plan,
      cells: base.cells.map(cell => (cell.key in updates ? { ...cell, code: updates[cell.key], output: '' } : cell))
    }),
    beginDraft: () => {
      draftingPlan = true;
    },
    // Cancelling a draft goes back to the current story and its plan.
    discardDraft: () => enqueue(async () => {
      if (!draftingPlan || !state.active) return;
      draftingPlan = false;
      try {
        const result = await call({ operation: 'switch', store, story_id: state.active, snapshot: snapshot(), current_cells: currentCells() });
        if (result.story) deps.onCheckedOut(result.story);
      } catch (error) {
        onActivity(`Could not restore ${state.active}'s plan: ${reasonOf(error)}`);
      }
    }),
    // Called when the new plan is approved: it becomes story V1 (Undo brings the old stories back).
    startPlan: choice => enqueue(async () => {
      try {
        await operate({ operation: 'start', snapshot: { plan: deps.getPlan(), cells: [] }, ...(choice ? { pool: choice.pool, workflows: choice.workflows, chosen: choice.chosen } : {}) });
      } catch (error) {
        onActivity(`Workflow not started: ${reasonOf(error)}`);
      } finally {
        draftingPlan = false;
      }
    }),
    writeMissing: (codes, storyId, variants) => checkoutOperation({ operation: 'write_missing', codes, story_id: storyId, variants }, 'Workflow not built'),
    sync,
    applyCells: (base, candidate, name, source, select) => enqueue(async () => {
      try {
        deps.beforeCheckout();
        const planChanged = JSON.stringify(base.plan.steps) !== JSON.stringify(candidate.plan.steps);
        const result = await operate({
          operation: 'apply_cells', snapshot: base, current_cells: currentCells(),
          cells: changedCodes(base, candidate), name, source, select,
          ...(planChanged ? { plan: candidate.plan } : {})
        });
        if (result.checkout) applyCheckout(result.checkout);
        if (result.story) deps.onCheckedOut(result.story);
        return true;
      } catch (error) {
        onActivity(`Change not saved as a variant: ${reasonOf(error)}`);
        return false;
      }
    }),
    pick: (stepId, variantId) => checkoutOperation({ operation: 'pick', step_id: stepId, variant_id: variantId }, 'Variant not picked'),
    addVariant: (stepId, code, name, source) =>
      checkoutOperation({ operation: 'add_variant', step_id: stepId, code, name, source }, 'Variant not added'),
    removeVariant: (stepId, variantId) => plainOperation({ operation: 'remove_variant', step_id: stepId, variant_id: variantId }, 'Variant not removed'),
    saveAsNew: () => plainOperation({ operation: 'save_as_new', snapshot: snapshot() }, 'Workflow not saved'),
    renameStory: (storyId, name) => plainOperation({ operation: 'rename_story', story_id: storyId, name }, 'Workflow not renamed'),
    switchStory: storyId => checkoutOperation({ operation: 'switch', story_id: storyId }, 'Workflow not switched'),
    undo: () => enqueue(async () => {
      try {
        deps.beforeCheckout();
        const result = await operate({ operation: 'undo', snapshot: snapshot(), current_cells: currentCells() });
        if (result.notice) {
          onActivity(result.notice);
          return result.notice;
        }
        if (result.checkout) applyCheckout(result.checkout);
        if (result.story) deps.onCheckedOut(result.story);
        return null;
      } catch (error) {
        const reason = reasonOf(error);
        onActivity(`Nothing undone: ${reason}`);
        return reason;
      }
    }),
    location: () => {
      const story = state.stories.find(item => item.id === state.active);
      return story ? `${story.id} · ${story.name}` : '';
    },
    variantCode: (stepId, variantId) => store?.steps?.[stepId]?.variants?.[variantId]?.code ?? null,
    // A workflow's steps in order, each with the code of its picked variant.
    // The workflow you are on uses the notebook's cells, so unsaved edits count.
    // `missing` lists steps that have no code yet (a workflow not fully built).
    workflowCells: storyId => {
      const story = store?.stories?.[storyId];
      if (!story) return { cells: [], missing: [], picks: {}, order: [] };
      const live = storyId === state.active && !draftingPlan
        ? new Map(managedCells().map(({ cell, key }) => [key, String(cell.getSource())]))
        : new Map<string, string>();
      const names = (value: unknown): string[] => (Array.isArray(value) ? value.map(String) : []);
      const cells: WorkflowStepCode[] = [];
      const missing: UnwrittenStep[] = [];
      const steps: string[] = story.steps || [];
      steps.forEach((stepId, index) => {
        const step = store.steps?.[stepId];
        if (!step) return;
        const contract = step.contract || {};
        const title = String(contract.title || stepId);
        const variant = step.variants?.[story.picks?.[stepId]];
        const code = live.get(stepId) ?? variant?.code ?? null;
        if (code === null) {
          // Same wording as Build: name the variant only when the step has several.
          const approach = (step.order || []).length > 1 && variant ? `${variant.name}: ${variant.description || ''}` : undefined;
          missing.push({ contract: { ...contract, id: stepId, title }, approach, before: steps.slice(0, index) });
          return;
        }
        cells.push({ id: stepId, title, purpose: String(contract.purpose || ''), code: String(code), inputs: names(contract.inputs), outputs: names(contract.outputs) });
      });
      return { cells, missing, picks: { ...(story.picks || {}) }, order: steps.filter(stepId => store.steps?.[stepId]) };
    },
    writeInto: (storyId, codes, variants) => plainOperation(
      { operation: 'write_into', story_id: storyId, codes, variants, ...(draftingPlan ? {} : { snapshot: snapshot() }) },
      `${storyId}'s code not saved`
    ),
    stepState: () => state,
    onChanged: listener => {
      listeners.push(listener);
    }
  };
}
