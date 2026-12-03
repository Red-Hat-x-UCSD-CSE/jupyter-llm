// Version tree for the notebook's plan and generated cells. History rules live
// in jupyter_ai_first/version_tree.py; this file reads and updates the notebook
// and renders the Versions panel.
import { NotebookActions } from '@jupyterlab/notebook';
const METADATA_KEY = 'aif_version_tree';
const MAX_OUTPUT_CHARS = 300;
const SAVE_DELAY_MS = 1000;
function el(tag, className = '', text = '') {
    const node = document.createElement(tag);
    node.className = className;
    node.textContent = text;
    return node;
}
function button(className, text, onClick) {
    const node = el('button', className, text);
    node.type = 'button';
    node.addEventListener('click', onClick);
    return node;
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
export function createVersionManager(deps) {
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
    const note = el('p', 'aif-version-note', 'Saves plans and generated cell code. Rerun cells after switching to rebuild variables and outputs.');
    const statusLine = el('div', 'aif-version-status');
    statusLine.setAttribute('role', 'status');
    statusLine.hidden = true;
    node.append(header, note, statusLine, list, detail);
    host.append(node);
    // The global activity line can sit behind this panel, so report results here.
    const setStatus = (message, isError = false) => {
        statusLine.textContent = message;
        statusLine.hidden = !message;
        statusLine.classList.toggle('aif-version-status-error', isError);
    };
    let tree = null;
    let rows = [];
    let selectedId = null;
    let unusable = false;
    let queue = Promise.resolve();
    let syncTimer;
    let saveTimer;
    let saving = false;
    const toggles = [];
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
        cells: managedCells().map(({ cell, key, aif }) => ({
            key,
            title: String(aif.title || key),
            code: String(cell.getSource()),
            aif,
            output: outputSummary(cell)
        }))
    });
    const refreshToggles = () => {
        toggles.forEach(toggle => {
            toggle.textContent = `Versions${rows.length ? ` (${rows.length})` : ''}`;
            toggle.setAttribute('aria-expanded', String(!node.hidden));
        });
        deps.onHistoryChange();
    };
    // Overlapping saves make Jupyter report that the file changed on disk, so
    // version writes wait for any active save and collapse into one.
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
    const onSaveState = (_sender, state) => {
        saving = state === 'started';
    };
    panel.context.saveState.connect(onSaveState);
    const persist = () => {
        var _a;
        (_a = sharedModel()) === null || _a === void 0 ? void 0 : _a.setMetadata(METADATA_KEY, tree);
        scheduleSave();
    };
    const operate = async (request, save = true) => {
        if (unusable)
            throw new Error('The saved version history could not be read, so it was left unchanged');
        const result = await call({ ...request, tree });
        tree = result.tree;
        rows = result.rows;
        if (save)
            persist();
        refreshToggles();
        if (!node.hidden)
            renderList();
        return result;
    };
    const applyCheckout = (checkout) => {
        const model = sharedModel();
        const find = (key) => { var _a, _b; return (_b = (_a = managedCells().find(item => item.key === key)) === null || _a === void 0 ? void 0 : _a.index) !== null && _b !== void 0 ? _b : -1; };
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
            checkout.insert.forEach(cell => {
                const existing = managedCells();
                const index = existing.length ? existing[existing.length - 1].index + 1 : model.cells.length;
                model.insertCell(index, { cell_type: 'code', source: cell.code, metadata: { aif: cell.aif }, outputs: [], execution_count: null });
            });
            const slots = managedCells().map(item => item.index);
            checkout.order.forEach((key, position) => {
                const from = find(key);
                const to = slots[position];
                if (from < 0 || to === undefined || from === to)
                    return;
                // Swap within generated slots so hand-written cells keep their places.
                model.moveCell(from, to);
                model.moveCell(to + 1, from);
            });
        });
    };
    const commitNow = async (label, kind) => {
        const current = snapshot();
        if (!tree && !current.plan.steps.length && !current.cells.length)
            return;
        await operate({ operation: 'commit', snapshot: current, label, kind });
    };
    const commit = (label, kind) => enqueue(async () => {
        try {
            await commitNow(label, kind);
        }
        catch (error) {
            onActivity(`Version not saved: ${error instanceof Error ? error.message : 'unknown error'}`);
        }
    });
    const checkout = (operation, versionId) => enqueue(async () => {
        var _a;
        try {
            deps.beforeCheckout();
            // Save edits first so leaving this version cannot lose them.
            await commitNow('Saved edits before switching', 'edit');
            const result = await call({
                operation,
                tree,
                version_id: versionId,
                current_cells: managedCells().map(({ cell, key, aif }) => ({ key, code: String(cell.getSource()), aif }))
            });
            applyCheckout(result.checkout);
            tree = result.tree;
            rows = result.rows;
            persist();
            selectedId = result.version_id;
            refreshToggles();
            deps.onCheckedOut(result.version);
            const message = operation === 'restore' && !result.created
                ? `${versionId} already matches the current version, so nothing changed.`
                : operation === 'restore'
                    ? `Restored ${versionId} as new version ${result.version.id}. Rerun cells to rebuild results.`
                    : `Now on ${result.version.id}. Rerun cells to rebuild results.`;
            onActivity(`Version tree: ${message}`);
            setStatus(message);
            renderList();
            await renderDetail();
            node.scrollTop = 0;
            (_a = list.querySelector('.aif-version-row-selected')) === null || _a === void 0 ? void 0 : _a.scrollIntoView({ block: 'nearest' });
        }
        catch (error) {
            const message = `Could not change versions. The notebook was left as it was: ${error instanceof Error ? error.message : 'unknown error'}`;
            onActivity(message);
            setStatus(message, true);
        }
    });
    const compareWithCurrent = (versionId, target) => enqueue(async () => {
        setStatus('Preparing comparison…');
        try {
            await commitNow('Saved edits before comparing', 'edit');
            const result = await operate({ operation: 'compare', left_id: tree.active_id, right_id: versionId }, false);
            persist();
            target.replaceChildren(deps.buildComparison(result.branches));
            setStatus(`Comparing current ${tree.active_id} with ${versionId}. Click RUN SIDE BY SIDE to see their results.`);
            target.scrollIntoView({ block: 'start' });
        }
        catch (error) {
            const message = `Comparison unavailable: ${error instanceof Error ? error.message : 'unknown error'}`;
            target.replaceChildren();
            setStatus(message, true);
        }
    });
    function renderList() {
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
            if (row.active)
                top.append(el('span', 'aif-version-current', 'CURRENT'));
            const time = new Date(row.created_at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
            item.append(top, el('span', 'aif-version-meta', `${row.branch} · ${row.summary} · ${time}`));
            return item;
        }));
        if (!rows.length)
            list.append(el('p', 'aif-plan-note', 'A version is saved when you draft a plan.'));
    }
    async function renderDetail() {
        var _a, _b;
        detail.replaceChildren();
        if (!selectedId || !((_a = tree === null || tree === void 0 ? void 0 : tree.versions) === null || _a === void 0 ? void 0 : _a[selectedId]))
            return;
        const version = tree.versions[selectedId];
        const isActive = tree.active_id === version.id;
        const actions = el('div', 'aif-plan-actions');
        const comparison = el('div', 'aif-version-comparison');
        const switchTo = button('aif-plan-apply', isActive ? 'CURRENT VERSION' : 'SWITCH HERE', () => void checkout('switch', version.id));
        const restore = button('aif-plan-secondary', 'RESTORE AS NEW', () => void checkout('restore', version.id));
        const compare = button('aif-plan-secondary', 'COMPARE WITH CURRENT', () => void compareWithCurrent(version.id, comparison));
        const current = tree.versions[tree.active_id];
        const sameAsCurrent = !isActive && version.content_hash === current.content_hash;
        const missingCells = !version.cells.length || !current.cells.length;
        switchTo.disabled = isActive;
        restore.disabled = isActive || sameAsCurrent;
        compare.disabled = isActive || sameAsCurrent || missingCells;
        actions.append(switchTo, restore, compare);
        detail.append(el('strong', 'aif-version-detail-title', `${version.id} · ${version.label}`), actions);
        // A disabled action always says why.
        const reason = isActive
            ? 'This is the current version. Select another version to restore or compare it.'
            : sameAsCurrent
                ? `This version has the same plan and code as current ${current.id}, so there is nothing to restore or compare.`
                : missingCells
                    ? 'Comparison needs generated cells in both this version and the current version.'
                    : '';
        if (reason)
            detail.append(el('p', 'aif-version-action-note', reason));
        if (version.plan.steps.length) {
            const steps = el('ol', 'aif-version-steps');
            version.plan.steps.forEach(step => steps.append(el('li', '', step.title)));
            detail.append(el('span', 'aif-plan-kicker', 'PLAN'), steps);
        }
        if (version.cells.length) {
            detail.append(el('span', 'aif-plan-kicker', 'GENERATED CELLS'));
            version.cells.forEach(cell => {
                detail.append(el('div', 'aif-version-cell-title', cell.title), el('pre', 'aif-version-code', cell.code));
                if (cell.output)
                    detail.append(el('div', 'aif-version-output', `Last output: ${cell.output}`));
            });
        }
        if ((_b = version.results) === null || _b === void 0 ? void 0 : _b.length) {
            const results = el('ul', 'aif-version-results');
            version.results.forEach(row => { var _a, _b; return results.append(el('li', '', `${row.name}: ${(_a = row.current) !== null && _a !== void 0 ? _a : '—'} → ${(_b = row.revision) !== null && _b !== void 0 ? _b : '—'} (${row.state})`)); });
            detail.append(el('span', 'aif-plan-kicker', 'SAVED COMPARISON'), results);
        }
        detail.append(comparison);
    }
    function setOpen(open) {
        node.hidden = !open;
        node.style.top = `${deps.top()}px`;
        host.classList.toggle('aif-versions-open', open);
        if (open) {
            selectedId = selectedId || (tree === null || tree === void 0 ? void 0 : tree.active_id) || null;
            renderList();
            void renderDetail();
        }
        refreshToggles();
    }
    const onExecuted = (_sender, args) => {
        if (args.notebook !== panel.content || !tree)
            return;
        window.clearTimeout(syncTimer);
        // Run All fires once per cell; save one version after the run settles.
        syncTimer = window.setTimeout(() => void commit('Edited generated cells', 'edit'), 600);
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
            if (!node.hidden)
                setOpen(false);
        },
        location: () => {
            var _a;
            const active = (_a = tree === null || tree === void 0 ? void 0 : tree.versions) === null || _a === void 0 ? void 0 : _a[tree.active_id];
            return active ? `${active.branch} · ${active.id}` : null;
        },
        load: () => enqueue(async () => {
            var _a, _b;
            const stored = (_b = (_a = sharedModel()) === null || _a === void 0 ? void 0 : _a.getMetadata) === null || _b === void 0 ? void 0 : _b.call(_a, METADATA_KEY);
            if (!stored)
                return null;
            try {
                const result = await call({ operation: 'load', tree: stored });
                tree = result.tree;
                rows = result.rows;
                refreshToggles();
                return tree.versions[tree.active_id];
            }
            catch (error) {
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
                await operate({ operation: 'commit', snapshot: base, label: 'Before revision', kind: 'edit' });
                await operate({ operation: 'commit', snapshot: after, label, kind: 'cell', results });
            }
            catch (error) {
                onActivity(`Revision applied, but its version was not saved: ${error instanceof Error ? error.message : 'unknown error'}`);
            }
        }),
        createBranch: (base, candidate, label, results) => enqueue(async () => {
            try {
                const result = await call({
                    operation: 'review', tree, base, candidate, chosen: 'revision', label, results,
                    current_cells: base.cells.map(cell => ({ key: cell.key, code: cell.code, aif: cell.aif }))
                });
                applyCheckout(result.checkout);
                tree = result.tree;
                rows = result.rows;
                selectedId = result.version_id;
                persist();
                refreshToggles();
                deps.onCheckedOut(result.version);
                if (!node.hidden) {
                    renderList();
                    await renderDetail();
                }
                return true;
            }
            catch (error) {
                onActivity(`Branch not created: ${error instanceof Error ? error.message : 'unknown error'}`);
                return false;
            }
        }),
        applyOnBranch: (base, candidate, label) => enqueue(async () => {
            try {
                await operate({ operation: 'commit', snapshot: base, label: 'Before plan revision', kind: 'edit' });
                const result = await call({
                    operation: 'commit', tree, snapshot: candidate, label, kind: 'plan',
                    current_cells: base.cells.map(cell => ({ key: cell.key, code: cell.code, aif: cell.aif }))
                });
                applyCheckout(result.checkout);
                tree = result.tree;
                rows = result.rows;
                selectedId = result.version_id;
                persist();
                refreshToggles();
                deps.onCheckedOut(result.version);
                if (!node.hidden) {
                    renderList();
                    await renderDetail();
                }
                return true;
            }
            catch (error) {
                onActivity(`Plan revision not applied: ${error instanceof Error ? error.message : 'unknown error'}`);
                return false;
            }
        }),
        recordReview: (base, candidate, chosen, label, results) => enqueue(async () => {
            try {
                await operate({ operation: 'review', base, candidate, chosen, label, results });
            }
            catch (error) {
                onActivity(`Review choice applied, but its version was not saved: ${error instanceof Error ? error.message : 'unknown error'}`);
            }
        })
    };
}
//# sourceMappingURL=versioning.js.map