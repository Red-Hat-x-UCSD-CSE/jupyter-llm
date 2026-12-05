// Steps panel: the current workflow's steps in order, always docked next to
// the notebook. A workflow picker sits on top. Each step shows its status, the
// variant it uses with its description, "N other ways" to list the step's
// other variants one per line (with "+ Add a way"), and a warning when a step
// it uses changed variant.
import { STATUS_LABELS } from './planWorkspace';
const SOURCE_LABELS = {
    planner: 'written by the planner',
    'plus-ai': 'written by AI',
    'plus-blank': 'your copy',
    refine: 'written by the cell AI',
    review: 'from a review',
    edit: 'your edit',
    migrated: 'from older version history'
};
const HINT_KEY = 'aif-steps-hint-dismissed';
// Why a step needs a run, in words; the status itself does not say which.
const STATUS_HINTS = {
    missing: 'This step has no cell yet. Create it from the high-level planner.',
    stale: 'Run this cell: it has not run yet, its code changed, its last run failed, or a step it uses changed. If a step it uses has no cell yet, create that step first.',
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
// The first sentence of a step's purpose, at most ~120 characters.
function briefPurpose(purpose) {
    var _a;
    const text = (purpose || '').split('\n')[0].trim();
    const sentence = ((_a = text.match(/^.*?[.!?](\s|$)/)) === null || _a === void 0 ? void 0 : _a[0].trim()) || text;
    return sentence.length > 120 ? `${sentence.slice(0, 117).trimEnd()}…` : sentence;
}
function button(className, text, onClick) {
    const node = el('button', className, text);
    node.type = 'button';
    node.addEventListener('click', onClick);
    return node;
}
export function createPlanPanel(deps) {
    const node = el('aside', 'aif-plan-panel');
    node.setAttribute('aria-label', 'Steps');
    node.hidden = true;
    const header = el('header', 'aif-plan-panel-header');
    const title = el('strong', 'aif-plan-title', 'Steps');
    header.append(title);
    const hint = el('div', 'aif-plan-panel-hint');
    hint.append(el('p', '', 'Steps are the plan. Variants are alternative code for one step. A workflow is one variant picked for each step. The workflow you are on changes when you change it. Other workflows never do.'), button('aif-plan-secondary', 'GOT IT', () => {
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
    const storyBar = el('div', 'aif-story-bar');
    const list = el('ol', 'aif-plan-panel-steps');
    node.append(header, hint, storyBar, status, list);
    // Which steps have their other variants showing; kept across re-renders.
    const openRows = new Set();
    const aboutRows = new Set();
    // Which other variants have their code showing ("step:variant").
    const previews = new Set();
    let renaming = false;
    deps.host.append(node);
    let busy = null;
    // The workflow a switch is heading to, while it waits for the kernel.
    let switchingTo = null;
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
    // A message belongs to the workflow it was said on; success notes also fade.
    let saidOn = null;
    let fadeTimer;
    const say = (message, isError = false) => {
        window.clearTimeout(fadeTimer);
        status.textContent = message;
        status.hidden = !message;
        status.classList.toggle('aif-version-status-error', isError);
        saidOn = deps.stories.stepState().active;
        if (message && !isError)
            fadeTimer = window.setTimeout(() => say(''), 8000);
        if (message)
            deps.onActivity(message);
    };
    const variantName = (stepId, variantId) => { var _a, _b; return ((_b = (_a = deps.stories.stepState().steps[stepId]) === null || _a === void 0 ? void 0 : _a.variants[variantId]) === null || _b === void 0 ? void 0 : _b.name) || variantId; };
    const choose = async (step, variantId) => {
        closeMenus();
        busy = step.id;
        render();
        try {
            const failure = await deps.stories.pick(step.id, variantId);
            const { active } = deps.stories.stepState();
            if (failure)
                say(`${step.title} still uses its previous variant: ${failure}`, true);
            else
                say(`${active} now uses ${variantName(step.id, variantId)} for ${step.title}. Run its cell and the cells after it.`);
        }
        finally {
            busy = null;
            render();
        }
    };
    const remove = async (step, variantId) => {
        closeMenus();
        const name = variantName(step.id, variantId);
        busy = step.id;
        render();
        try {
            const failure = await deps.stories.removeVariant(step.id, variantId);
            say(failure ? `${name} was not removed: ${failure}` : `Removed ${name} from ${step.title}. Undo brings it back.`, Boolean(failure));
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
        // A message about another workflow no longer applies here.
        if (!status.hidden && saidOn !== deps.stories.stepState().active && busy === null)
            say('');
        const steps = deps.steps();
        const statuses = deps.statuses();
        const state = deps.stories.stepState();
        const { picks, warningSources } = state;
        title.textContent = `Steps · ${steps.length}`;
        renderStoryBar(state);
        list.replaceChildren(...steps.flatMap((step, index) => {
            const stepStatus = statuses[step.id];
            const row = el('li', `aif-plan-panel-step${step.id === highlighted ? ' aif-step-linked' : ''}${stepStatus === 'missing' ? ' aif-plan-panel-step-missing' : ''}`);
            row.dataset.stepId = step.id;
            row.addEventListener('mouseenter', () => deps.onHover(step.id));
            row.addEventListener('mouseleave', () => deps.onHover(null));
            // Click the step to see, in one line, what it does.
            const top = el('div', 'aif-plan-panel-top aif-plan-panel-top-click');
            const showing = aboutRows.has(step.id);
            top.setAttribute('role', 'button');
            top.setAttribute('aria-expanded', String(showing));
            top.title = showing ? 'Hide what this step does' : 'Show what this step does';
            top.addEventListener('click', event => {
                if (event.target.closest('.aif-plan-status'))
                    return;
                if (aboutRows.has(step.id))
                    aboutRows.delete(step.id);
                else
                    aboutRows.add(step.id);
                render();
            });
            top.append(el('span', 'aif-plan-panel-number', stepNumber(index)), el('strong', '', step.title));
            if (stepStatus) {
                const chip = el('span', `aif-plan-status aif-plan-status-${stepStatus}`, STATUS_LABELS[stepStatus]);
                chip.title = STATUS_HINTS[stepStatus];
                top.append(chip);
            }
            row.append(top);
            if (showing) {
                const about = el('p', 'aif-step-about', briefPurpose(step.purpose) || 'No description yet.');
                about.title = step.purpose;
                row.append(about);
            }
            const info = state.steps[step.id];
            const created = stepStatus !== 'missing' && deps.currentCode(step.id) !== null;
            const pickedId = picks[step.id];
            const others = ((info === null || info === void 0 ? void 0 : info.order) || []).filter(id => id !== pickedId);
            const open = openRows.has(step.id);
            const about = (variant) => [variant.description, SOURCE_LABELS[variant.source] || ''].filter(Boolean).join(' · ');
            const usedElsewhere = (variant) => (variant.used_in || []).filter(id => id !== state.active);
            // The variant in use: always visible, with what it does.
            const picked = pickedId ? info === null || info === void 0 ? void 0 : info.variants[pickedId] : undefined;
            if (picked) {
                const current = el('div', 'aif-variant-current');
                const head = el('div', 'aif-variant-head');
                head.append(el('span', 'aif-variant-dot aif-variant-dot-on', '●'), el('strong', 'aif-variant-title', picked.name), el('span', 'aif-variant-tag', 'in use'));
                const elsewhere = usedElsewhere(picked);
                if (elsewhere.length)
                    head.append(el('span', 'aif-variant-uses', `also in ${elsewhere.join(', ')}`));
                current.append(head);
                const text = about(picked);
                if (text)
                    current.append(el('p', 'aif-variant-desc', text));
                row.append(current);
            }
            const controls = el('div', 'aif-plan-panel-controls');
            if (created) {
                if (others.length) {
                    const toggle = button('aif-variant-more', open
                        ? '▴ Hide other variants'
                        : `▾ ${others.length} other variant${others.length === 1 ? '' : 's'}`, () => {
                        if (openRows.has(step.id))
                            openRows.delete(step.id);
                        else
                            openRows.add(step.id);
                        render();
                    });
                    toggle.setAttribute('aria-expanded', String(open));
                    controls.append(toggle);
                }
                // New ways are written by the cell's AI; this opens it on the step's cell.
                const another = button('aif-variant-more', '+ New variant', () => deps.tryAnotherWay(step.id));
                another.title = `Open ${step.title}'s cell AI and describe the variant you want. Applying its revision saves it as a new variant of this step.`;
                controls.append(another, button('aif-plan-panel-go', 'GO TO CELL', () => deps.goToCell(step.id)));
            }
            row.append(controls);
            // Every other way to do this step, one per line, so none is hidden.
            if (open && info && others.length) {
                const listNode = el('ul', 'aif-variant-list');
                others.forEach(variantId => {
                    const variant = info.variants[variantId];
                    const key = `${step.id}:${variantId}`;
                    const item = el('li', 'aif-variant-row');
                    const head = el('div', 'aif-variant-head');
                    const name = button('aif-variant-option', '', () => {
                        if (previews.has(key))
                            previews.delete(key);
                        else
                            previews.add(key);
                        render();
                    });
                    name.append(el('span', 'aif-variant-dot', '○'), el('span', 'aif-variant-title', variant.name));
                    name.title = previews.has(key) ? 'Hide the code' : 'Show the code';
                    name.setAttribute('aria-expanded', String(previews.has(key)));
                    head.append(name);
                    const elsewhere = usedElsewhere(variant);
                    if (elsewhere.length)
                        head.append(el('span', 'aif-variant-uses', `in ${elsewhere.join(', ')}`));
                    item.append(head);
                    const text = about(variant);
                    if (text)
                        item.append(el('p', 'aif-variant-desc', text));
                    if (previews.has(key)) {
                        const code = deps.stories.variantCode(step.id, variantId);
                        item.append(el('pre', 'aif-version-code aif-variant-code', code !== null && code !== void 0 ? code : 'No code yet.'));
                    }
                    const actions = el('div', 'aif-variant-actions');
                    const use = button('aif-plan-secondary', 'USE THIS', () => void choose(step, variantId));
                    use.disabled = busy !== null || !variant.has_code;
                    use.title = variant.has_code ? `Use ${variant.name} for ${step.title} in ${state.active}` : `${variant.name} has no code yet`;
                    actions.append(use);
                    // One another workflow uses cannot be removed, so it offers no Remove ("in W2" says why).
                    if (!elsewhere.length) {
                        const drop = button('aif-variant-remove', 'Remove', () => void remove(step, variantId));
                        drop.disabled = busy !== null;
                        drop.title = `Remove ${variant.name} from ${step.title}`;
                        actions.append(drop);
                    }
                    item.append(actions);
                    listNode.append(item);
                });
                row.append(listNode);
            }
            (warningSources[step.id] || []).forEach(source => {
                const upstreamIndex = steps.findIndex(item => item.id === source.upstream);
                const upstream = steps[upstreamIndex];
                const number = stepNumber(upstreamIndex);
                const box = el('div', 'aif-plan-panel-warning');
                box.append(el('p', '', `⚠ This step was written for ${number} ${(upstream === null || upstream === void 0 ? void 0 : upstream.title) || ''}: ${source.built}. It now uses ${source.now}, so this step may break or give different results.`));
                const actions = el('div', 'aif-plan-panel-warning-actions');
                const rerun = button('aif-plan-secondary', 'RERUN TO CHECK', () => {
                    void deps.rerunFrom(source.upstream);
                });
                rerun.title = `Run ${(upstream === null || upstream === void 0 ? void 0 : upstream.title) || 'the changed step'} and every step after it, then check the outputs`;
                const check = button('aif-plan-secondary', 'ASK AI TO ADAPT IT', () => {
                    void deps.checkDownstream(step.id, source);
                });
                check.title = 'Opens a review: see what changed, let the AI suggest an updated variant of this step, and compare results side by side';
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
    function renderStoryBar(state) {
        storyBar.replaceChildren();
        if (!state.stories.length)
            return;
        const current = state.stories.find(story => story.id === state.active);
        if (renaming && current) {
            const input = el('input', 'aif-story-rename');
            input.value = current.name;
            input.setAttribute('aria-label', `New name for ${current.id}`);
            const finish = async (save) => {
                if (!renaming)
                    return;
                renaming = false;
                if (save && input.value.trim() && input.value.trim() !== current.name) {
                    const failure = await deps.stories.renameStory(current.id, input.value);
                    // A success replaces an earlier refusal, which no longer applies.
                    if (failure)
                        say(`Not renamed: ${failure.replace(/\.$/, "")}.`, true);
                    else
                        say(`Renamed ${current.id}.`);
                }
                else if (status.classList.contains('aif-version-status-error')) {
                    say('');
                }
                render();
            };
            input.addEventListener('keydown', event => {
                if (event.key === 'Enter')
                    void finish(true);
                if (event.key === 'Escape')
                    void finish(false);
            });
            input.addEventListener('blur', () => void finish(true));
            storyBar.append(input);
            window.setTimeout(() => input.focus(), 0);
            return;
        }
        const label = el('label', 'aif-story-label');
        const select = el('select', 'aif-story-select');
        select.setAttribute('aria-label', 'Workflow');
        state.stories.forEach(story => {
            const option = el('option', '', `${story.id} · ${story.name}${story.built ? '' : ' (not built)'}`);
            option.value = story.id;
            // While a switch waits, keep showing the workflow the user picked.
            option.selected = story.id === (switchingTo !== null && switchingTo !== void 0 ? switchingTo : state.active);
            option.title = [story.pitch, story.path, story.last_output && `Last result: ${story.last_output}`].filter(Boolean).join('\n');
            select.append(option);
        });
        select.disabled = busy !== null;
        select.addEventListener('change', async () => {
            const target = select.value;
            busy = 'story';
            switchingTo = target;
            if (deps.kernelBusy())
                say(`Switching to ${target} once the running cell finishes…`);
            render();
            try {
                const failure = await deps.stories.switchStory(target);
                if (failure)
                    say(`Still on ${state.active}: ${failure}`, true);
                else
                    say(`Switched to ${target}. Its cells are in the notebook; rerun them to rebuild results.`);
            }
            finally {
                busy = null;
                switchingTo = null;
                render();
            }
        });
        label.append(el('span', 'aif-plan-kicker', 'WORKFLOW'), select);
        const rename = button('aif-plan-secondary', 'RENAME', () => { renaming = true; render(); });
        rename.disabled = busy !== null;
        rename.title = `Rename ${state.active}`;
        storyBar.append(label, rename);
        if (state.stories.length > 1) {
            // With two workflows the button names the other one; with more, the page has pickers.
            const others = state.stories.filter(story => story.id !== state.active);
            const compare = button('aif-plan-secondary', others.length === 1 ? `COMPARE WITH ${others[0].id}` : 'COMPARE WORKFLOWS', () => deps.compareWorkflows());
            compare.disabled = busy !== null;
            compare.title = 'Run whole workflows side by side in temporary kernels and see where their results differ. The notebook is not changed.';
            storyBar.append(compare);
        }
        // Steps with no code yet, or whose cell is gone from the notebook (deleted by hand).
        const missingNow = deps.statuses();
        const unwritten = state.storySteps.filter(stepId => {
            var _a, _b;
            return !((_b = (_a = state.steps[stepId]) === null || _a === void 0 ? void 0 : _a.variants[state.picks[stepId]]) === null || _b === void 0 ? void 0 : _b.has_code)
                || missingNow[stepId] === 'missing';
        }).length;
        if (current && (!current.built || unwritten) && deps.canBuild()) {
            // A workflow the planner offered but nobody built yet, or one with a cell
            // that failed to be created or was deleted: write or put back only its missing cells.
            const build = button('aif-plan-approve aif-story-build', `BUILD ${current.id}`, async () => {
                busy = 'build';
                render();
                try {
                    await deps.buildWorkflow();
                }
                finally {
                    busy = null;
                    render();
                }
            });
            build.disabled = busy !== null;
            const what = unwritten === 1 ? 'the 1 cell' : unwritten ? `the ${unwritten} cells` : 'the cells';
            build.title = `Write ${what} ${current.id} is missing. Cells it shares with other workflows are reused.`;
            storyBar.append(build);
        }
        if (current === null || current === void 0 ? void 0 : current.pitch)
            storyBar.append(el('p', 'aif-story-path', current.pitch));
        if (current)
            storyBar.append(el('p', 'aif-story-path', current.path));
        if (current === null || current === void 0 ? void 0 : current.last_output)
            storyBar.append(el('p', 'aif-story-last', `Last result: ${current.last_output}`));
    }
    // "wanted" is the user's choice; "covered" hides the panel while a full page
    // (the high-level planner or a review) is in front of the notebook,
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