// Stories for the notebook's plan and generated cells. The rules live in
// jupyter_ai_first/stories.py; this file keeps the notebook and the stored
// stories in step: it sends snapshots, applies checkouts, and saves metadata.
//
// Steps are the plan. Variants are different ways to do one step. A story is
// one variant picked for each step. The story you are on changes when you
// change it; other stories never do.
import { NotebookActions } from '@jupyterlab/notebook';
import { endInsertIndex, placeCells, rememberPlaces, untagDuplicateSteps } from './cellOrder';
const METADATA_KEY = 'aif_stories';
const OLD_METADATA_KEY = 'aif_version_tree';
const MAX_OUTPUT_CHARS = 300;
const SAVE_DELAY_MS = 1000;
const EMPTY_STATE = { steps: {}, picks: {}, storySteps: [], warnings: {}, warningSources: {}, stories: [], active: null, undoLabel: null };
// A failure's message without the Python exception name ("ValueError: W3 is…" → "W3 is…").
function reasonOf(error) {
    return error instanceof Error ? error.message.replace(/^(?:[A-Za-z]+(?:Error|Exception)):\s*/, '') : 'unknown error';
}
function outputSummary(cell) {
    var _a;
    const outputs = typeof cell.getOutputs === 'function' ? cell.getOutputs() : [];
    for (const output of outputs) {
        const text = output.output_type === 'stream'
            ? output.text
            : output.output_type === 'error'
                ? `${output.ename}: ${output.evalue}`
                : (_a = output.data) === null || _a === void 0 ? void 0 : _a['text/plain'];
        if (text)
            return (Array.isArray(text) ? text.join('') : String(text)).trim().slice(0, MAX_OUTPUT_CHARS);
    }
    return '';
}
// Cells in `candidate` whose code differs from `base`, or that `base` lacks.
export function changedCodes(base, candidate) {
    const before = new Map(base.cells.map(cell => [cell.key, cell.code]));
    const changed = {};
    candidate.cells.forEach(cell => {
        if (before.get(cell.key) !== cell.code)
            changed[cell.key] = cell.code;
    });
    return changed;
}
export function createStoryManager(deps) {
    var _a;
    const { panel, call, onActivity } = deps;
    let store = null;
    let unusable = false;
    let queue = Promise.resolve();
    let syncTimer;
    let saveTimer;
    let saving = false;
    // While a new plan is drafted (until it is approved), the screen shows the
    // old plan's cells but the planner holds the draft, so nothing is recorded
    // and story actions wait: the stored stories stay exactly as they were.
    let draftingPlan = false;
    let state = EMPTY_STATE;
    const listeners = [];
    const absorb = (result) => {
        var _a, _b;
        store = result.store;
        state = {
            steps: result.steps || {},
            picks: result.picks || {},
            storySteps: result.story_steps || [],
            warnings: result.warnings || {},
            warningSources: result.warning_sources || {},
            stories: result.stories || [],
            active: (_a = result.active) !== null && _a !== void 0 ? _a : null,
            undoLabel: (_b = result.undo_label) !== null && _b !== void 0 ? _b : null
        };
        listeners.forEach(listener => listener());
        deps.onHistoryChange();
    };
    const enqueue = (work) => {
        const result = queue.then(work, work);
        queue = result.then(() => undefined, () => undefined);
        return result;
    };
    const sharedModel = () => { var _a; return (_a = panel.content.model) === null || _a === void 0 ? void 0 : _a.sharedModel; };
    const managedCells = () => {
        var _a;
        const seen = new Map();
        const found = [];
        (((_a = sharedModel()) === null || _a === void 0 ? void 0 : _a.cells) || []).forEach((cell, index) => {
            var _a;
            const aif = (_a = cell.getMetadata) === null || _a === void 0 ? void 0 : _a.call(cell, 'aif');
            if (cell.cell_type !== 'code' || !aif || typeof aif !== 'object' || !aif.id || aif.branch)
                return;
            const id = String(aif.id);
            const count = (seen.get(id) || 0) + 1;
            seen.set(id, count);
            found.push({ cell, key: count === 1 ? id : `${id}#${count}`, index, aif });
        });
        return found;
    };
    const snapshot = () => ({
        plan: deps.getPlan(),
        cells: draftingPlan ? [] : managedCells().map(({ cell, key, aif }) => ({
            key,
            title: String(aif.title || key),
            code: String(cell.getSource()),
            aif,
            output: outputSummary(cell)
        }))
    });
    const currentCells = () => managedCells().map(({ cell, key, aif }) => ({ key, code: String(cell.getSource()), aif }));
    // Overlapping saves make Jupyter report that the file changed on disk, so
    // writes wait for any active save and collapse into one.
    const scheduleSave = () => {
        window.clearTimeout(saveTimer);
        saveTimer = window.setTimeout(() => {
            if (saving) {
                scheduleSave();
                return;
            }
            void panel.context.save();
        }, SAVE_DELAY_MS);
    };
    const onSaveState = (_sender, saveState) => {
        saving = saveState === 'started';
    };
    panel.context.saveState.connect(onSaveState);
    const persist = () => {
        var _a;
        (_a = sharedModel()) === null || _a === void 0 ? void 0 : _a.setMetadata(METADATA_KEY, store);
        scheduleSave();
    };
    const operate = async (request) => {
        if (unusable)
            throw new Error('The saved workflows could not be read, so they were left unchanged');
        if (draftingPlan && request.operation !== 'start')
            throw new Error('Approve or discard the new plan first');
        const result = await call({ ...request, store });
        absorb(result);
        persist();
        return result;
    };
    const applyCheckout = (checkout) => {
        const model = sharedModel();
        const find = (key) => { var _a, _b; return (_b = (_a = managedCells().find(item => item.key === key)) === null || _a === void 0 ? void 0 : _a.index) !== null && _b !== void 0 ? _b : -1; };
        // Before step cells go away, note which step each own cell sat above.
        rememberPlaces(model, managedCells);
        model.transact(() => {
            var _a;
            checkout.delete
                .map(find)
                .filter(index => index >= 0)
                .sort((a, b) => b - a)
                .forEach(index => model.deleteCell(index));
            checkout.update.forEach(change => {
                const item = managedCells().find(candidate => candidate.key === change.key);
                if (!item)
                    return;
                item.cell.setSource(change.code);
                // Old outputs no longer describe this code.
                item.cell.setOutputs([]);
                item.cell.execution_count = null;
            });
            (_a = checkout.relabel) === null || _a === void 0 ? void 0 : _a.forEach(change => {
                var _a;
                (_a = managedCells().find(candidate => candidate.key === change.key)) === null || _a === void 0 ? void 0 : _a.cell.setMetadata('aif', change.aif);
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
    const checkoutOperation = (request, failure) => enqueue(async () => {
        try {
            deps.beforeCheckout();
            const result = await operate({ snapshot: snapshot(), current_cells: currentCells(), ...request });
            if (result.checkout)
                applyCheckout(result.checkout);
            if (result.story)
                deps.onCheckedOut(result.story);
            return null;
        }
        catch (error) {
            const reason = reasonOf(error);
            onActivity(`${failure}: ${reason}`);
            return reason;
        }
    });
    // Resolves to null on success, or the reason it failed.
    const plainOperation = (request, failure) => enqueue(async () => {
        try {
            await operate(request);
            return null;
        }
        catch (error) {
            const reason = reasonOf(error);
            onActivity(`${failure}: ${reason}`);
            return reason;
        }
    });
    const sync = (label) => enqueue(async () => {
        if (draftingPlan)
            return;
        try {
            const current = snapshot();
            if (!store && !current.plan.steps.length && !current.cells.length)
                return;
            await operate({ operation: 'sync', snapshot: current, label });
        }
        catch (error) {
            onActivity(`Workflow not updated: ${reasonOf(error)}`);
        }
    });
    const onExecuted = (_sender, args) => {
        if (args.notebook !== panel.content || !store)
            return;
        window.clearTimeout(syncTimer);
        // Running refreshes outputs, and keeps a hand edit as an "(edited)" variant.
        syncTimer = window.setTimeout(() => void sync('Edited a cell'), 600);
    };
    NotebookActions.executed.connect(onExecuted);
    // A pasted, duplicated or split step cell would otherwise count as an extra
    // step; it becomes the user's own cell instead. Runs after the change settles.
    let untagTimer;
    const onCellsChanged = () => {
        window.clearTimeout(untagTimer);
        untagTimer = window.setTimeout(() => {
            const model = sharedModel();
            if (model && untagDuplicateSteps(model)) {
                onActivity('A copy of a step cell is now your own cell. The step stays in its original cell.');
            }
        }, 0);
    };
    (_a = panel.content.model) === null || _a === void 0 ? void 0 : _a.cells.changed.connect(onCellsChanged);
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
            var _a, _b, _c, _d;
            const stored = (_b = (_a = sharedModel()) === null || _a === void 0 ? void 0 : _a.getMetadata) === null || _b === void 0 ? void 0 : _b.call(_a, METADATA_KEY);
            const old = stored ? null : (_d = (_c = sharedModel()) === null || _c === void 0 ? void 0 : _c.getMetadata) === null || _d === void 0 ? void 0 : _d.call(_c, OLD_METADATA_KEY);
            if (!stored && !old)
                return null;
            try {
                const result = await call({ operation: 'load', store: stored || null, old_tree: old || null });
                absorb(result);
                if (result.migrated) {
                    persist();
                    onActivity('Older version history was converted to workflows; branches were not kept.');
                }
                if (!result.active)
                    return null;
                const story = await call({ operation: 'switch', store: result.store, story_id: result.active, snapshot: snapshot(), current_cells: currentCells() });
                return story.story;
            }
            catch (error) {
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
            if (!draftingPlan || !state.active)
                return;
            draftingPlan = false;
            try {
                const result = await call({ operation: 'switch', store, story_id: state.active, snapshot: snapshot(), current_cells: currentCells() });
                if (result.story)
                    deps.onCheckedOut(result.story);
            }
            catch (error) {
                onActivity(`Could not restore ${state.active}'s plan: ${reasonOf(error)}`);
            }
        }),
        // Called when the new plan is approved: it becomes story V1 (Undo brings the old stories back).
        startPlan: choice => enqueue(async () => {
            try {
                await operate({ operation: 'start', snapshot: { plan: deps.getPlan(), cells: [] }, ...(choice ? { pool: choice.pool, workflows: choice.workflows, chosen: choice.chosen } : {}) });
            }
            catch (error) {
                onActivity(`Workflow not started: ${reasonOf(error)}`);
            }
            finally {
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
                if (result.checkout)
                    applyCheckout(result.checkout);
                if (result.story)
                    deps.onCheckedOut(result.story);
                return true;
            }
            catch (error) {
                onActivity(`Change not saved as a variant: ${reasonOf(error)}`);
                return false;
            }
        }),
        pick: (stepId, variantId) => checkoutOperation({ operation: 'pick', step_id: stepId, variant_id: variantId }, 'Variant not picked'),
        addVariant: (stepId, code, name, source) => checkoutOperation({ operation: 'add_variant', step_id: stepId, code, name, source }, 'Variant not added'),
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
                if (result.checkout)
                    applyCheckout(result.checkout);
                if (result.story)
                    deps.onCheckedOut(result.story);
                return null;
            }
            catch (error) {
                const reason = reasonOf(error);
                onActivity(`Nothing undone: ${reason}`);
                return reason;
            }
        }),
        location: () => {
            const story = state.stories.find(item => item.id === state.active);
            return story ? `${story.id} · ${story.name}` : '';
        },
        variantCode: (stepId, variantId) => { var _a, _b, _c, _d, _e; return (_e = (_d = (_c = (_b = (_a = store === null || store === void 0 ? void 0 : store.steps) === null || _a === void 0 ? void 0 : _a[stepId]) === null || _b === void 0 ? void 0 : _b.variants) === null || _c === void 0 ? void 0 : _c[variantId]) === null || _d === void 0 ? void 0 : _d.code) !== null && _e !== void 0 ? _e : null; },
        // A workflow's steps in order, each with the code of its picked variant.
        // The workflow you are on uses the notebook's cells, so unsaved edits count.
        // `missing` lists steps that have no code yet (a workflow not fully built).
        workflowCells: storyId => {
            var _a;
            const story = (_a = store === null || store === void 0 ? void 0 : store.stories) === null || _a === void 0 ? void 0 : _a[storyId];
            if (!story)
                return { cells: [], missing: [], picks: {}, order: [] };
            const live = storyId === state.active && !draftingPlan
                ? new Map(managedCells().map(({ cell, key }) => [key, String(cell.getSource())]))
                : new Map();
            const names = (value) => (Array.isArray(value) ? value.map(String) : []);
            const cells = [];
            const missing = [];
            const steps = story.steps || [];
            steps.forEach((stepId, index) => {
                var _a, _b, _c, _d, _e;
                const step = (_a = store.steps) === null || _a === void 0 ? void 0 : _a[stepId];
                if (!step)
                    return;
                const contract = step.contract || {};
                const title = String(contract.title || stepId);
                const variant = (_b = step.variants) === null || _b === void 0 ? void 0 : _b[(_c = story.picks) === null || _c === void 0 ? void 0 : _c[stepId]];
                const code = (_e = (_d = live.get(stepId)) !== null && _d !== void 0 ? _d : variant === null || variant === void 0 ? void 0 : variant.code) !== null && _e !== void 0 ? _e : null;
                if (code === null) {
                    // Same wording as Build: name the variant only when the step has several.
                    const approach = (step.order || []).length > 1 && variant ? `${variant.name}: ${variant.description || ''}` : undefined;
                    missing.push({ contract: { ...contract, id: stepId, title }, approach, before: steps.slice(0, index) });
                    return;
                }
                cells.push({ id: stepId, title, purpose: String(contract.purpose || ''), code: String(code), inputs: names(contract.inputs), outputs: names(contract.outputs) });
            });
            return { cells, missing, picks: { ...(story.picks || {}) }, order: steps.filter(stepId => { var _a; return (_a = store.steps) === null || _a === void 0 ? void 0 : _a[stepId]; }) };
        },
        writeInto: (storyId, codes, variants) => plainOperation({ operation: 'write_into', story_id: storyId, codes, variants, ...(draftingPlan ? {} : { snapshot: snapshot() }) }, `${storyId}'s code not saved`),
        stepState: () => state,
        onChanged: listener => {
            listeners.push(listener);
        }
    };
}
//# sourceMappingURL=stories.js.map