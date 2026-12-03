// Version tree for the notebook's plan and generated cells. History rules live
// in jupyter_ai_first/version_tree.py; this file reads and updates the notebook
// and renders the Versions panel.

import { NotebookActions, NotebookPanel } from '@jupyterlab/notebook';

import { DecisionPoint, PlanDecision, PlanStep } from './planWorkspace';

const METADATA_KEY = 'aif_version_tree';
const MAX_OUTPUT_CHARS = 300;
const SAVE_DELAY_MS = 1000;

export type VersionPlan = { request: string; title: string; steps: PlanStep[]; decision_point?: DecisionPoint; decisions?: PlanDecision[] };
export type VersionCell = { key: string; title: string; code: string; aif: Record<string, any>; output: string };
export type VersionSnapshot = { plan: VersionPlan; cells: VersionCell[] };
export type VersionResult = { name: string; state: string; current?: string; revision?: string };
export type StepAlternatives = Record<string, { order: string[]; items: Record<string, { label: string; source: string; code: string }> }>;
export type WarningSource = { upstream: string; built: string; now: string };
export type StepState = {
  alternatives: StepAlternatives;
  choices: Record<string, string>;
  warnings: Record<string, string[]>;
  warningSources: Record<string, WarningSource[]>;
};
export type AlternativeSource = 'plus-ai' | 'plus-blank';

export type SavedVersion = VersionSnapshot & {
  id: string;
  label: string;
  kind: string;
  branch: string;
  created_at: string;
  parent_id: string | null;
  results?: VersionResult[];
};

type VersionRow = {
  id: string;
  label: string;
  branch: string;
  created_at: string;
  depth: number;
  active: boolean;
  on_active_path: boolean;
  cell_count: number;
  summary: string;
};

type Checkout = {
  delete: string[];
  update: Array<{ key: string; code: string }>;
  insert: Array<{ key: string; code: string; aif: Record<string, any> }>;
  relabel?: Array<{ key: string; aif: Record<string, any> }>;
  order: string[];
};

type VersionDeps = {
  panel: NotebookPanel;
  host: HTMLElement;
  call: (request: unknown) => Promise<any>;
  getPlan: () => VersionPlan;
  top: () => number;
  onActivity: (message: string) => void;
  beforeCheckout: () => void;
  onCheckedOut: (version: SavedVersion) => void;
  onHistoryChange: () => void;
  buildComparison: (branches: any[]) => HTMLElement;
};

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text = ''): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = text;
  return node;
}

function button(className: string, text: string, onClick: () => void): HTMLButtonElement {
  const node = el('button', className, text);
  node.type = 'button';
  node.addEventListener('click', onClick);
  return node;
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

export function createVersionManager(deps: VersionDeps): {
  button: () => HTMLButtonElement;
  close: () => void;
  isOpen: () => boolean;
  location: () => string | null;
  load: () => Promise<SavedVersion | null>;
  commit: (label: string, kind: string) => Promise<void>;
  snapshot: () => VersionSnapshot;
  withCellCodes: (snapshot: VersionSnapshot, updates: Record<string, string>) => VersionSnapshot;
  continueBranch: (base: VersionSnapshot, after: VersionSnapshot, label: string, results: VersionResult[]) => Promise<void>;
  createBranch: (base: VersionSnapshot, candidate: VersionSnapshot, label: string, results: VersionResult[], asAlternatives?: boolean) => Promise<boolean>;
  applyOnBranch: (base: VersionSnapshot, candidate: VersionSnapshot, label: string) => Promise<boolean>;
  recordReview: (base: VersionSnapshot, candidate: VersionSnapshot, chosen: 'keep' | 'revision', label: string, results: VersionResult[]) => Promise<void>;
  amend: () => Promise<void>;
  startPlan: (label: string) => Promise<void>;
  endDraft: () => void;
  addAlternative: (stepId: string, code: string, label: string, source: AlternativeSource) => Promise<string | null>;
  chooseAlternative: (stepId: string, letter: string) => Promise<string | null>;
  removeAlternative: (stepId: string, letter: string) => Promise<string | null>;
  saveCheckpoint: () => Promise<boolean>;
  stepState: () => StepState;
  onChanged: (listener: () => void) => void;
} {
  const { panel, host, call, onActivity } = deps;
  const node = el('aside', 'aif-version-panel');
  node.setAttribute('aria-label', 'Notebook versions');
  node.hidden = true;
  const list = el('div', 'aif-version-list');
  const detail = el('div', 'aif-version-detail');
  const close = button('aif-plan-secondary', 'CLOSE', () => setOpen(false));
  const header = el('header', 'aif-version-header');
  const heading = el('div', 'aif-plan-heading');
  heading.append(el('span', 'aif-plan-kicker', 'VERSION TREE'), el('strong', 'aif-plan-title', 'Plan and generated cells'));
  header.append(heading, close);
  const note = el('p', 'aif-version-note', 'A version is saved when you decide something: approve or revise a plan, apply a revision, choose a review outcome, add or switch a step\'s approach, or click Save version. Running cells does not save one. After switching, rerun cells to rebuild variables and outputs.');
  const statusLine = el('div', 'aif-version-status');
  statusLine.setAttribute('role', 'status');
  statusLine.hidden = true;
  node.append(header, note, statusLine, list, detail);
  host.append(node);

  // The global activity line can sit behind this panel, so report results here.
  const setStatus = (message: string, isError = false): void => {
    statusLine.textContent = message;
    statusLine.hidden = !message;
    statusLine.classList.toggle('aif-version-status-error', isError);
  };

  let tree: any = null;
  let rows: VersionRow[] = [];
  let selectedId: string | null = null;
  let unusable = false;
  let queue: Promise<unknown> = Promise.resolve();
  let syncTimer: number | undefined;
  // While a new plan is drafted, the old plan's cells are still on screen but
  // belong to earlier checkpoints, so snapshots leave them out.
  let draftingPlan = false;
  let state: StepState = { alternatives: {}, choices: {}, warnings: {}, warningSources: {} };
  const listeners: Array<() => void> = [];
  // Every history response carries the tree and the step alternatives.
  const absorb = (result: any): void => {
    tree = result.tree;
    rows = result.rows;
    state = {
      alternatives: result.alternatives || {},
      choices: result.choices || {},
      warnings: result.warnings || {},
      warningSources: result.warning_sources || {}
    };
    listeners.forEach(listener => listener());
  };
  let saveTimer: number | undefined;
  let saving = false;
  const toggles: HTMLButtonElement[] = [];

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

  const refreshToggles = (): void => {
    toggles.forEach(toggle => {
      toggle.textContent = `Versions${rows.length ? ` (${rows.length})` : ''}`;
      toggle.setAttribute('aria-expanded', String(!node.hidden));
    });
    deps.onHistoryChange();
  };

  // Overlapping saves make Jupyter report that the file changed on disk, so
  // version writes wait for any active save and collapse into one.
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

  const onSaveState = (_sender: unknown, state: string): void => {
    saving = state === 'started';
  };
  panel.context.saveState.connect(onSaveState);

  const persist = (): void => {
    sharedModel()?.setMetadata(METADATA_KEY, tree);
    scheduleSave();
  };

  const operate = async (request: Record<string, unknown>, save = true): Promise<any> => {
    if (unusable) throw new Error('The saved version history could not be read, so it was left unchanged');
    const result = await call({ ...request, tree });
    absorb(result);
    if (save) persist();
    refreshToggles();
    if (!node.hidden) renderList();
    return result;
  };

  const applyCheckout = (checkout: Checkout): void => {
    const model = sharedModel();
    const find = (key: string): number => managedCells().find(item => item.key === key)?.index ?? -1;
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
      // A cell inserted in this transaction is not yet visible to managedCells(),
      // so positions are counted here; re-reading them reversed the insert order.
      const existing = managedCells();
      let index = existing.length ? existing[existing.length - 1].index + 1 : model.cells.length;
      checkout.insert.forEach(cell => {
        model.insertCell(index, { cell_type: 'code', source: cell.code, metadata: { aif: cell.aif }, outputs: [], execution_count: null });
        index += 1;
      });
    });
    // Reorder in a second transaction, once the inserted cells can be found.
    model.transact(() => {
      const slots = managedCells().map(item => item.index);
      checkout.order.forEach((key, position) => {
        const from = find(key);
        const to = slots[position];
        if (from < 0 || to === undefined || from === to) return;
        // Swap within generated slots so hand-written cells keep their places.
        model.moveCell(from, to);
        model.moveCell(to + 1, from);
      });
    });
  };

  const commitNow = async (label: string, kind: string): Promise<void> => {
    const current = snapshot();
    if (!tree && !current.plan.steps.length && !current.cells.length) return;
    await operate({ operation: 'commit', snapshot: current, label, kind });
  };

  const amend = (): Promise<void> => enqueue(async () => {
    try {
      const current = snapshot();
      if (!tree && !current.plan.steps.length && !current.cells.length) return;
      await operate({ operation: 'amend', snapshot: current });
    } catch (error) {
      onActivity(`Checkpoint not updated: ${error instanceof Error ? error.message : 'unknown error'}`);
    }
  });

  // Resolves to null on success, or the reason it failed.
  const alternativeOperation = (request: Record<string, unknown>, failure: string): Promise<string | null> => enqueue(async () => {
    try {
      deps.beforeCheckout();
      const result = await call({ ...request, tree, snapshot: snapshot(), current_cells: currentCells() });
      applyCheckout(result.checkout);
      absorb(result);
      selectedId = result.version_id;
      persist();
      refreshToggles();
      deps.onCheckedOut(result.version);
      if (!node.hidden) {
        renderList();
        await renderDetail();
      }
      return null;
    } catch (error) {
      const reason = error instanceof Error ? error.message : 'unknown error';
      onActivity(`${failure}: ${reason}`);
      return reason;
    }
  });

  const commit = (label: string, kind: string): Promise<void> => enqueue(async () => {
    try {
      await commitNow(label, kind);
    } catch (error) {
      onActivity(`Version not saved: ${error instanceof Error ? error.message : 'unknown error'}`);
    }
  });

  const currentCells = (): Array<{ key: string; code: string; aif: Record<string, any> }> =>
    managedCells().map(({ cell, key, aif }) => ({ key, code: String(cell.getSource()), aif }));

  const checkout = (versionId: string): Promise<void> => enqueue(async () => {
    try {
      deps.beforeCheckout();
      // Unsaved hand edits become one checkpoint before leaving, so nothing is lost.
      const result = await call({ operation: 'switch', tree, version_id: versionId, snapshot: snapshot(), current_cells: currentCells() });
      applyCheckout(result.checkout);
      absorb(result);
      persist();
      selectedId = result.version_id;
      refreshToggles();
      deps.onCheckedOut(result.version);
      const saved = result.created ? 'Saved your edits as a version. ' : '';
      const left = result.left_edits ? ` Edits you made here earlier are saved in ${result.left_edits}; switch there to get them back.` : '';
      const message = `${saved}Now on ${result.version.id}.${left} Rerun cells to rebuild results.`;
      onActivity(`Version tree: ${message}`);
      setStatus(message);
      renderList();
      await renderDetail();
      node.scrollTop = 0;
      list.querySelector('.aif-version-row-selected')?.scrollIntoView({ block: 'nearest' });
    } catch (error) {
      const message = `Could not change versions. The notebook was left as it was: ${error instanceof Error ? error.message : 'unknown error'}`;
      onActivity(message);
      setStatus(message, true);
    }
  });

  const compareWithCurrent = (versionId: string, target: HTMLElement): Promise<void> => enqueue(async () => {
    setStatus('Preparing comparison…');
    try {
      await commitNow('Saved edits before comparing', 'edit');
      const result = await operate({ operation: 'compare', left_id: tree.active_id, right_id: versionId }, false);
      persist();
      target.replaceChildren(deps.buildComparison(result.branches));
      setStatus(`Comparing current ${tree.active_id} with ${versionId}. Click RUN SIDE BY SIDE to see their results.`);
      target.scrollIntoView({ block: 'start' });
    } catch (error) {
      const message = `Comparison unavailable: ${error instanceof Error ? error.message : 'unknown error'}`;
      target.replaceChildren();
      setStatus(message, true);
    }
  });

  function renderList(): void {
    list.replaceChildren(...rows.map(row => {
      const item = button(`aif-version-row${row.active ? ' aif-version-row-active' : ''}${row.on_active_path ? ' aif-version-row-path' : ''}${row.id === selectedId ? ' aif-version-row-selected' : ''}`, '', () => {
        selectedId = row.id;
        setStatus('');
        renderList();
        void renderDetail();
      });
      item.style.setProperty('--version-depth', String(row.depth));
      const top = el('span', 'aif-version-row-top');
      top.append(el('span', 'aif-plan-step-id', row.id), el('strong', '', row.label));
      if (row.active) top.append(el('span', 'aif-version-current', 'CURRENT'));
      const time = new Date(row.created_at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
      item.append(top, el('span', 'aif-version-meta', `${row.branch} · ${row.summary} · ${time}`));
      return item;
    }));
    if (!rows.length) list.append(el('p', 'aif-plan-note', 'A version is saved when you draft a plan.'));
  }

  async function renderDetail(): Promise<void> {
    detail.replaceChildren();
    if (!selectedId || !tree?.versions?.[selectedId]) return;
    const version = tree.versions[selectedId] as SavedVersion;
    const isActive = tree.active_id === version.id;
    const actions = el('div', 'aif-plan-actions');
    const comparison = el('div', 'aif-version-comparison');
    const switchTo = button('aif-plan-apply', isActive ? 'CURRENT VERSION' : 'SWITCH HERE', () => void checkout(version.id));
    const compare = button('aif-plan-secondary', 'COMPARE WITH CURRENT', () => void compareWithCurrent(version.id, comparison));
    const current = tree.versions[tree.active_id];
    const sameAsCurrent = !isActive && (version as any).content_hash === current.content_hash;
    const missingCells = !version.cells.length || !current.cells.length;
    switchTo.disabled = isActive;
    compare.disabled = isActive || sameAsCurrent || missingCells;
    actions.append(switchTo, compare);
    detail.append(el('strong', 'aif-version-detail-title', `${version.id} · ${version.label}`), actions);
    // A disabled action always says why.
    const reason = isActive
      ? 'This is the current version. Select another version to switch to or compare it.'
      : sameAsCurrent
        ? `This version has the same plan and code as current ${current.id}, so there is nothing to compare.`
        : missingCells
          ? 'Comparison needs generated cells in both this version and the current version.'
          : '';
    if (reason) detail.append(el('p', 'aif-version-action-note', reason));
    // Unsaved edits left on this version were saved as a child; point to it.
    const leftEdits = Object.values(tree.versions as Record<string, any>)
      .filter(item => item.parent_id === version.id && item.kind === 'edit')
      .sort((a, b) => b.number - a.number)[0];
    if (leftEdits) detail.append(el('p', 'aif-version-action-note', `You left edits here. They are saved in ${leftEdits.id} (${leftEdits.label}).`));
    if (version.plan.steps.length) {
      const steps = el('ol', 'aif-version-steps');
      version.plan.steps.forEach(step => steps.append(el('li', '', step.title)));
      detail.append(el('span', 'aif-plan-kicker', 'PLAN'), steps);
    }
    if (version.cells.length) {
      detail.append(el('span', 'aif-plan-kicker', 'GENERATED CELLS'));
      version.cells.forEach(cell => {
        detail.append(el('div', 'aif-version-cell-title', cell.title), el('pre', 'aif-version-code', cell.code));
        if (cell.output) detail.append(el('div', 'aif-version-output', `Last output: ${cell.output}`));
      });
    }
    if (version.results?.length) {
      const results = el('ul', 'aif-version-results');
      version.results.forEach(row => results.append(el('li', '', `${row.name}: ${row.current ?? '—'} → ${row.revision ?? '—'} (${row.state})`)));
      detail.append(el('span', 'aif-plan-kicker', 'SAVED COMPARISON'), results);
    }
    detail.append(comparison);
  }

  function setOpen(open: boolean): void {
    node.hidden = !open;
    node.style.top = `${deps.top()}px`;
    host.classList.toggle('aif-versions-open', open);
    if (open) {
      selectedId = selectedId || tree?.active_id || null;
      renderList();
      void renderDetail();
    }
    refreshToggles();
    // Lets the notebook hide or restore the sequence panel behind this page.
    listeners.forEach(listener => listener());
  }

  const onExecuted = (_sender: unknown, args: { notebook: unknown }): void => {
    if (args.notebook !== panel.content || !tree) return;
    window.clearTimeout(syncTimer);
    // Running is not a decision: refresh outputs in the current checkpoint.
    syncTimer = window.setTimeout(() => void amend(), 600);
  };
  NotebookActions.executed.connect(onExecuted);
  panel.disposed.connect(() => {
    window.clearTimeout(syncTimer);
    window.clearTimeout(saveTimer);
    NotebookActions.executed.disconnect(onExecuted);
  });

  return {
    button: () => {
      const toggle = button('aif-version-toggle', 'Versions', () => setOpen(node.hidden));
      toggles.push(toggle);
      refreshToggles();
      return toggle;
    },
    close: () => {
      if (!node.hidden) setOpen(false);
    },
    isOpen: () => !node.hidden,
    location: () => {
      const active = tree?.versions?.[tree.active_id];
      return active ? `${active.branch} · ${active.id}` : null;
    },
    load: () => enqueue(async () => {
      const stored = sharedModel()?.getMetadata?.(METADATA_KEY);
      if (!stored) return null;
      try {
        const result = await call({ operation: 'load', tree: stored });
        absorb(result);
        refreshToggles();
        if (result.discarded_old_history) {
          persist();
          onActivity('Older version history used a previous format and was cleared.');
          return null;
        }
        return tree.versions[tree.active_id] as SavedVersion;
      } catch (error) {
        unusable = true;
        onActivity(`The saved version history could not be read and was left unchanged: ${error instanceof Error ? error.message : 'unknown error'}`);
        return null;
      }
    }),
    commit,
    snapshot,
    withCellCodes: (base, updates) => ({
      plan: base.plan,
      cells: base.cells.map(cell => (cell.key in updates ? { ...cell, code: updates[cell.key], output: '' } : cell))
    }),
    continueBranch: (base, after, label, results) => enqueue(async () => {
      try {
        // Pending hand edits ride into this one checkpoint with the revision.
        await operate({ operation: 'commit', snapshot: after, label, kind: 'cell', results });
      } catch (error) {
        onActivity(`Revision applied, but its version was not saved: ${error instanceof Error ? error.message : 'unknown error'}`);
      }
    }),
    createBranch: (base, candidate, label, results, asAlternatives = true) => enqueue(async () => {
      try {
        const result = await call({
          operation: 'review', tree, base, candidate, chosen: 'revision', label, results, alternatives: asAlternatives,
          current_cells: base.cells.map(cell => ({ key: cell.key, code: cell.code, aif: cell.aif }))
        });
        applyCheckout(result.checkout);
        absorb(result);
        selectedId = result.version_id;
        persist();
        refreshToggles();
        deps.onCheckedOut(result.version);
        if (!node.hidden) {
          renderList();
          await renderDetail();
        }
        return true;
      } catch (error) {
        onActivity(`Branch not created: ${error instanceof Error ? error.message : 'unknown error'}`);
        return false;
      }
    }),
    applyOnBranch: (base, candidate, label) => enqueue(async () => {
      try {
        // The candidate is built from base, so pending edits are already in it.
        const result = await call({
          operation: 'commit', tree, snapshot: candidate, label, kind: 'plan',
          current_cells: base.cells.map(cell => ({ key: cell.key, code: cell.code, aif: cell.aif }))
        });
        applyCheckout(result.checkout);
        absorb(result);
        selectedId = result.version_id;
        persist();
        refreshToggles();
        deps.onCheckedOut(result.version);
        if (!node.hidden) {
          renderList();
          await renderDetail();
        }
        return true;
      } catch (error) {
        onActivity(`Plan revision not applied: ${error instanceof Error ? error.message : 'unknown error'}`);
        return false;
      }
    }),
    amend,
    startPlan: label => enqueue(async () => {
      draftingPlan = true;
      try {
        await operate({ operation: 'commit', snapshot: snapshot(), label, kind: 'plan', new_plan: true });
      } catch (error) {
        onActivity(`Version not saved: ${error instanceof Error ? error.message : 'unknown error'}`);
      }
    }),
    endDraft: () => {
      draftingPlan = false;
    },
    addAlternative: (stepId, code, label, source) =>
      alternativeOperation({ operation: 'add_alternative', step_id: stepId, code, label, source }, 'Alternative not added'),
    chooseAlternative: (stepId, letter) =>
      alternativeOperation({ operation: 'choose_alternative', step_id: stepId, letter }, 'Alternative not chosen'),
    removeAlternative: (stepId, letter) => enqueue(async () => {
      try {
        // Removing changes the list only; it does not touch the notebook or add a version.
        await operate({ operation: 'remove_alternative', step_id: stepId, letter });
        return null;
      } catch (error) {
        const reason = error instanceof Error ? error.message : 'unknown error';
        onActivity(`Approach not removed: ${reason}`);
        return reason;
      }
    }),
    saveCheckpoint: () => enqueue(async () => {
      try {
        const result = await operate({ operation: 'commit', snapshot: snapshot(), label: 'Saved by you', kind: 'save' });
        return Boolean(result.created);
      } catch (error) {
        onActivity(`Version not saved: ${error instanceof Error ? error.message : 'unknown error'}`);
        return false;
      }
    }),
    stepState: () => state,
    onChanged: listener => {
      listeners.push(listener);
    },
    recordReview: (base, candidate, chosen, label, results) => enqueue(async () => {
      try {
        await operate({ operation: 'review', base, candidate, chosen, label, results });
      } catch (error) {
        onActivity(`Review choice applied, but its version was not saved: ${error instanceof Error ? error.message : 'unknown error'}`);
      }
    })
  };
}
