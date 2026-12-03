// Sequence panel: the approved plan's steps in order, docked next to the
// notebook. Each step shows its status, its approaches (A, B, ...), a + menu
// that adds another approach, and a warning when a step it uses switched
// approach. (Stored as "alternatives" in the version tree.)
import { STATUS_LABELS } from './planWorkspace';
const MAX_ALTERNATIVES = 5;
const SOURCE_LABELS = {
    planner: 'written by the planner',
    'plus-ai': 'written by AI',
    'plus-blank': 'your copy',
    review: 'from a review',
    restored: 'restored from an older version'
};
const HINT_KEY = 'aif-sequence-hint-dismissed';
// Why a step needs a run, in words; the status itself does not say which.
const STATUS_HINTS = {
    missing: 'This step has no cell yet. Create it from the high-level planner.',
    stale: 'Run this cell: it has not run yet, its code changed, its last run failed, or a step it uses changed.',
    current: 'This cell ran with its current code and inputs.'
};
export function stepNumber(index) {
    return index >= 0 && index < 20 ? String.fromCharCode(0x2460 + index) : String(index + 1);
}
// The data passed from one step to the next: what the lower step uses from the
// upper one, else everything the upper one produces, else nothing.
export function connectorLabel(upper, lower) {
    const outputs = upper.outputs || [];
    const used = outputs.filter(name => (lower.inputs || []).includes(name));
    return (used.length ? used : outputs).join(', ');
}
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
export function createPlanPanel(deps) {
    const node = el('aside', 'aif-plan-panel');
    node.setAttribute('aria-label', 'Step sequence');
    node.hidden = true;
    const header = el('header', 'aif-plan-panel-header');
    const title = el('strong', 'aif-plan-title', 'Sequence');
    const collapse = button('aif-plan-secondary', 'HIDE', () => setOpen(false));
    collapse.title = 'Hide the sequence. Open it again from Sequence in the navigation bar.';
    header.append(title, collapse);
    const hint = el('div', 'aif-plan-panel-hint');
    hint.append(el('p', '', 'Each step can have approaches A, B, C. Click + to try another, and click a letter to switch. Switching saves a version you can return to. Hover a step to find its cell.'), button('aif-plan-secondary', 'GOT IT', () => {
        hint.hidden = true;
        try {
            window.localStorage.setItem(HINT_KEY, '1');
        }
        catch ( /* storage unavailable: hide for this session */_a) { /* storage unavailable: hide for this session */ }
    }));
    try {
        hint.hidden = window.localStorage.getItem(HINT_KEY) === '1';
    }
    catch (_a) {
        hint.hidden = false;
    }
    const status = el('div', 'aif-version-status');
    status.setAttribute('role', 'status');
    status.hidden = true;
    const list = el('ol', 'aif-plan-panel-steps');
    node.append(header, hint, status, list);
    deps.host.append(node);
    let busy = null;
    let highlighted = null;
    let renderPending = false;
    const closeMenus = () => {
        list.querySelectorAll('details[open]').forEach(menu => { menu.open = false; });
    };
    // A click anywhere outside a + menu closes it, like a normal menu.
    node.addEventListener('click', event => {
        if (!event.target.closest('details'))
            closeMenus();
    });
    const say = (message, isError = false) => {
        status.textContent = message;
        status.hidden = !message;
        status.classList.toggle('aif-version-status-error', isError);
        if (message)
            deps.onActivity(message);
    };
    const addApproach = async (step, source) => {
        busy = step.id;
        render();
        try {
            let code;
            if (source === 'plus-ai') {
                say(`Asking the cell agent for another approach to ${step.title}…`);
                code = await deps.askForApproach(step.id);
            }
            else {
                code = deps.currentCode(step.id);
                if (code === null)
                    throw new Error('This step has no generated cell yet');
            }
            const failure = await deps.versions.addAlternative(step.id, code, source === 'plus-ai' ? 'AI approach' : 'My copy', source);
            if (failure)
                throw new Error(`the history could not be saved (${failure})`);
            say(`Added a new approach to ${step.title} and switched to it. Run its cell to see the result.`);
        }
        catch (error) {
            say(`No approach added: ${error instanceof Error ? error.message : 'unknown error'}`, true);
        }
        finally {
            busy = null;
            render();
        }
    };
    const choose = async (step, letter) => {
        closeMenus();
        busy = step.id;
        render();
        try {
            const failure = await deps.versions.chooseAlternative(step.id, letter);
            if (failure)
                say(`${step.title} still uses its previous approach: ${failure}`, true);
            else
                say(`${step.title} now uses approach ${letter}. Run its cell and the cells after it.`);
        }
        finally {
            busy = null;
            render();
        }
    };
    const remove = async (step, letter) => {
        closeMenus();
        busy = step.id;
        render();
        try {
            const failure = await deps.versions.removeAlternative(step.id, letter);
            say(failure ? `Approach ${letter} was not removed: ${failure}` : `Removed approach ${letter} from ${step.title}. Older versions still have its code.`, Boolean(failure));
        }
        finally {
            busy = null;
            render();
        }
    };
    function render() {
        // Re-rendering would close a + menu the user has open; catch up when it closes.
        if (list.querySelector('details[open]')) {
            renderPending = true;
            return;
        }
        renderPending = false;
        const steps = deps.steps();
        const statuses = deps.statuses();
        const { alternatives, choices, warningSources } = deps.versions.stepState();
        title.textContent = `Sequence · ${steps.length} step${steps.length === 1 ? '' : 's'}`;
        list.replaceChildren(...steps.flatMap((step, index) => {
            var _a;
            const stepStatus = statuses[step.id];
            const row = el('li', `aif-plan-panel-step${step.id === highlighted ? ' aif-step-linked' : ''}${stepStatus === 'missing' ? ' aif-plan-panel-step-missing' : ''}`);
            row.dataset.stepId = step.id;
            row.addEventListener('mouseenter', () => deps.onHover(step.id));
            row.addEventListener('mouseleave', () => deps.onHover(null));
            const top = el('div', 'aif-plan-panel-top');
            top.append(el('span', 'aif-plan-panel-number', stepNumber(index)), el('strong', '', step.title));
            if (stepStatus) {
                const chip = el('span', `aif-plan-status aif-plan-status-${stepStatus}`, STATUS_LABELS[stepStatus]);
                chip.title = STATUS_HINTS[stepStatus];
                top.append(chip);
            }
            row.append(top);
            const alts = alternatives[step.id];
            const created = stepStatus !== 'missing' && deps.currentCode(step.id) !== null;
            const controls = el('div', 'aif-plan-panel-controls');
            ((alts === null || alts === void 0 ? void 0 : alts.order) || []).forEach(letter => {
                var _a;
                const active = choices[step.id] === letter;
                const holder = el('span', 'aif-alt-holder');
                const chip = button(`aif-alt-chip${active ? ' aif-alt-chip-on' : ''}`, letter, () => void choose(step, letter));
                chip.disabled = active || busy !== null;
                const origin = SOURCE_LABELS[((_a = alts === null || alts === void 0 ? void 0 : alts.items[letter]) === null || _a === void 0 ? void 0 : _a.source) || ''] || '';
                const described = `Approach ${letter}${origin ? ` (${origin})` : ''}`;
                chip.title = active ? `${described}, in use` : `${described}. Click to switch ${step.title} to it.`;
                chip.setAttribute('aria-label', chip.title);
                holder.append(chip);
                // The one in use and the last one left cannot be removed.
                if (!active && ((alts === null || alts === void 0 ? void 0 : alts.order.length) || 0) > 1 && busy === null) {
                    const drop = button('aif-alt-remove', '×', () => void remove(step, letter));
                    drop.title = `Remove approach ${letter}. Older versions keep its code.`;
                    drop.setAttribute('aria-label', `Remove approach ${letter} from ${step.title}`);
                    holder.append(drop);
                }
                controls.append(holder);
            });
            if (created) {
                const count = (alts === null || alts === void 0 ? void 0 : alts.order.length) || 0;
                const plus = el('details', 'aif-alt-plus');
                const summary = el('summary', 'aif-alt-chip', busy === step.id ? '…' : '+');
                plus.append(summary);
                plus.addEventListener('toggle', () => {
                    if (!plus.open && renderPending)
                        render();
                });
                if (count >= MAX_ALTERNATIVES || busy !== null) {
                    plus.classList.add('aif-alt-plus-disabled');
                    summary.title = count >= MAX_ALTERNATIVES ? `This step has ${MAX_ALTERNATIVES} approaches, the limit. Remove one to add another.` : 'Working…';
                    summary.addEventListener('click', event => event.preventDefault());
                }
                else {
                    summary.title = 'Try another approach for this step';
                    const menu = el('div', 'aif-alt-menu');
                    menu.append(button('aif-plan-secondary', 'Ask AI for another approach', () => { plus.open = false; void addApproach(step, 'plus-ai'); }), button('aif-plan-secondary', 'Copy current code as a new approach', () => { plus.open = false; void addApproach(step, 'plus-blank'); }));
                    plus.append(menu);
                }
                controls.append(plus, button('aif-plan-panel-go', 'GO TO CELL', () => deps.goToCell(step.id)));
            }
            row.append(controls);
            const using = choices[step.id];
            const usingSource = SOURCE_LABELS[((_a = alts === null || alts === void 0 ? void 0 : alts.items[using]) === null || _a === void 0 ? void 0 : _a.source) || ''];
            if (using && ((alts === null || alts === void 0 ? void 0 : alts.order.length) || 0) > 1) {
                row.append(el('p', 'aif-plan-panel-using', `Using ${using}${usingSource ? ` · ${usingSource}` : ''}`));
            }
            (warningSources[step.id] || []).forEach(source => {
                const upstreamIndex = steps.findIndex(item => item.id === source.upstream);
                const upstream = steps[upstreamIndex];
                const number = stepNumber(upstreamIndex);
                const box = el('div', 'aif-plan-panel-warning');
                box.append(el('p', '', `⚠ This step was written for ${number} approach ${source.built}. You switched ${number} to ${source.now}, so this step may break or give different results.`));
                const actions = el('div', 'aif-plan-panel-warning-actions');
                const rerun = button('aif-plan-secondary', 'RERUN TO CHECK', () => {
                    void deps.rerunFrom(source.upstream);
                });
                rerun.title = `Run ${(upstream === null || upstream === void 0 ? void 0 : upstream.title) || 'the changed step'} and every step after it, then check the outputs`;
                const check = button('aif-plan-secondary', 'ASK AI TO ADAPT IT', () => {
                    void deps.checkDownstream(step.id, source);
                });
                check.title = 'Opens a review: see what changed, let the AI suggest an updated version of this step, and compare results side by side';
                rerun.disabled = check.disabled = busy !== null;
                actions.append(rerun, check);
                box.append(actions);
                row.append(box);
            });
            if (index === 0)
                return [row];
            const label = connectorLabel(steps[index - 1], step);
            const link = el('li', 'aif-plan-panel-link', label);
            link.setAttribute('aria-hidden', 'true');
            link.title = label ? `${steps[index - 1].title} passes ${label} to ${step.title}` : '';
            return [link, row];
        }));
    }
    // "wanted" is the user's choice; "covered" hides the panel while a full page
    // (the high-level planner, a review, Versions) is in front of the notebook,
    // so the same steps are never shown twice.
    let wanted = false;
    let covered = false;
    function apply() {
        const visible = wanted && !covered;
        node.hidden = !visible;
        deps.host.classList.toggle('aif-plan-panel-open', visible);
        if (visible)
            render();
    }
    function setOpen(open) {
        wanted = open;
        apply();
    }
    return {
        node,
        render,
        highlight: stepId => {
            highlighted = stepId;
            list.querySelectorAll('.aif-plan-panel-step').forEach(item => {
                const match = item.dataset.stepId === stepId;
                item.classList.toggle('aif-step-linked', match);
                if (match)
                    item.scrollIntoView({ block: 'nearest' });
            });
        },
        setOpen,
        setCovered: value => {
            if (value === covered)
                return;
            covered = value;
            apply();
        },
        isOpen: () => wanted
    };
}
//# sourceMappingURL=planPanel.js.map