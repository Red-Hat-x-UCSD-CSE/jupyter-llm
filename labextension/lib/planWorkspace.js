// High-level plan review: chat, dependency graph, and step inspector. It edits
// only an in-memory draft. No notebook cell exists until the user approves.
// After approval the same page is a read-only overview with each step's status.
import { CHANGE_LABELS, effectLines } from './changeWords';
export const STATUS_LABELS = {
    missing: 'NOT CREATED',
    stale: CHANGE_LABELS.needsRun,
    current: 'UP TO DATE'
};
const HISTORY_SENT = 6;
const HISTORY_KEPT = 20;
// A revision rewrites the whole plan (~1,000+ reply tokens, 1–2 min on a 7B model) and is
// asked once more when invalid, so two attempts must fit.
const PLAN_TIMEOUT_MS = 300000;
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
function splitList(value) {
    return Array.from(new Set(value.split(',').map(item => item.trim()).filter(Boolean)));
}
const decisionLine = (decision) => `User decision (${decision.question}):`;
// Answers live in the step purpose, which is what the cell agent writes code from.
function withDecisionAnswers(steps, decisions) {
    return steps.map(step => {
        const own = decisions.filter(decision => decision.step_id === step.id);
        if (!own.length)
            return step;
        const kept = step.purpose.split('\n').filter(line => !own.some(decision => line.startsWith(decisionLine(decision))));
        own.filter(decision => decision.answer).forEach(decision => kept.push(`${decisionLine(decision)} ${decision.answer}`));
        const purpose = kept.join('\n');
        return purpose === step.purpose ? step : { ...step, purpose, code: '' };
    });
}
function graphLevels(steps) {
    const levels = new Map();
    steps.forEach(step => {
        const known = step.depends_on.filter(id => levels.has(id)).map(id => levels.get(id));
        levels.set(step.id, known.length ? Math.max(...known) + 1 : 0);
    });
    const rows = [];
    steps.forEach(step => {
        const level = levels.get(step.id);
        (rows[level] || (rows[level] = [])).push(step);
    });
    return rows.filter(Boolean);
}
export function createPlanWorkspace(host, call, callbacks) {
    const node = el('section', 'aif-plan-workspace');
    node.setAttribute('aria-label', 'High-level plan review');
    node.hidden = true;
    const title = el('strong', 'aif-plan-title');
    const source = el('span', 'aif-plan-source');
    const cancel = button('aif-plan-secondary', 'CLOSE', () => {
        hide();
        callbacks.onCancel();
    });
    const approve = button('aif-plan-approve', 'APPROVE', () => {
        if (overview)
            overview.onCreateNext();
        else
            void approvePlan();
    });
    const newPlan = button('aif-plan-secondary', 'NEW PLAN', () => start(lastTop));
    newPlan.title = 'Ask for a different plan. Nothing changes until you approve it; approving replaces the current workflows, and Undo brings them back.';
    const header = el('header', 'aif-plan-header');
    const heading = el('div', 'aif-plan-heading');
    heading.append(el('span', 'aif-plan-kicker', 'HIGH-LEVEL PLANNER'), title);
    header.append(heading, source, el('span', 'aif-plan-spacer'), newPlan, cancel, approve);
    const chat = el('div', 'aif-plan-chat');
    const composer = el('form', 'aif-plan-composer');
    const message = el('textarea', 'aif-plan-input');
    message.placeholder = 'Ask for a change to this plan…';
    message.setAttribute('aria-label', 'Ask for a change to this plan');
    message.rows = 2;
    const send = el('button', 'aif-plan-send', 'SEND');
    send.type = 'submit';
    composer.append(message, send);
    const chatPane = el('section', 'aif-plan-pane aif-plan-chat-pane');
    const decisionBox = el('div', 'aif-plan-decisions');
    chatPane.append(el('div', 'aif-plan-pane-head', 'SUPERVISOR CHAT'), chat, decisionBox, composer);
    const graph = el('div', 'aif-plan-graph');
    const addStep = button('aif-plan-secondary', '+ ADD STEP', () => addNewStep());
    const graphHead = el('div', 'aif-plan-pane-head');
    graphHead.append(el('span', '', 'PLAN GRAPH'), addStep);
    const graphPane = el('section', 'aif-plan-pane aif-plan-graph-pane');
    graphPane.append(graphHead, graph);
    const inspector = el('div', 'aif-plan-inspector');
    const inspectorPane = el('section', 'aif-plan-pane');
    inspectorPane.append(el('div', 'aif-plan-pane-head', 'STEP INSPECTOR'), inspector);
    const columns = el('div', 'aif-plan-columns');
    columns.append(chatPane, graphPane, inspectorPane);
    // Workflow cards: shown only when the planner offers more than one workflow.
    const flowsRow = el('div', 'aif-flow-cards');
    node.append(header, flowsRow, columns);
    host.append(node);
    let request = '';
    let draft = null;
    let steps = [];
    let selectedId = null;
    // Approving always creates every cell of the plan (the one-cell-at-a-time mode was removed).
    const mode = 'full';
    let pending = null;
    let busy = false;
    let overview = null;
    let decisions = [];
    // No plan yet: the chat box asks the planner instead of revising a plan.
    let starting = false;
    let lastTop = 0;
    let askedSinceStart = false;
    let workflows = [];
    let selectedFlow = 0;
    // The change requests and replies about the current plan, sent with each new request
    // so a follow-up ("now instead…") makes sense. Kept while the plan stays the same.
    let chatLog = [];
    let chatLogFor = '';
    // Set while the planner waits for the answer to its question.
    let answering = null;
    const remember = (role, text) => {
        chatLog.push({ role, text });
        if (chatLog.length > HISTORY_KEPT)
            chatLog.shift();
    };
    const resetChatLog = (forRequest) => {
        if (forRequest === chatLogFor)
            return;
        chatLog = [];
        chatLogFor = forRequest;
        answering = null;
    };
    const variantsOf = (step) => { var _a; return ((_a = step.variants) === null || _a === void 0 ? void 0 : _a.length) ? step.variants : [{ id: 'main', name: step.title, description: '' }]; };
    const offering = () => !overview && !starting && workflows.length > 1;
    const flowSteps = (index) => {
        var _a;
        const picks = (_a = workflows[index]) === null || _a === void 0 ? void 0 : _a.picks;
        return picks ? steps.filter(step => step.id in picks) : steps;
    };
    const pickedVariant = (step, index) => {
        const options = variantsOf(step);
        return options.find(option => { var _a; return option.id === ((_a = workflows[index]) === null || _a === void 0 ? void 0 : _a.picks[step.id]); }) || options[0];
    };
    const say = (text, kind = 'ai') => {
        const item = el('div', `aif-plan-message aif-plan-message-${kind}`, text);
        chat.append(item);
        chat.scrollTop = chat.scrollHeight;
        return item;
    };
    const syncControls = () => {
        const openDecisions = overview ? 0 : decisions.filter(item => !item.answer && !item.skipped).length;
        addStep.hidden = Boolean(overview) || starting;
        newPlan.hidden = starting;
        newPlan.disabled = busy || Boolean(pending);
        const placeholder = starting
            ? 'What would you like to understand or build?'
            : overview ? 'Ask for a change to this approved plan…' : 'Ask for a change to this plan…';
        message.placeholder = placeholder;
        message.setAttribute('aria-label', placeholder);
        approve.hidden = starting || (Boolean(overview) && !(overview === null || overview === void 0 ? void 0 : overview.nextTitle));
        approve.textContent = overview
            ? 'CREATE MISSING CELLS'
            : openDecisions
                ? `ANSWER ${openDecisions} DECISION${openDecisions === 1 ? '' : 'S'}`
                : workflows.length
                    ? `BUILD W${selectedFlow + 1} · CREATE ${flowSteps(selectedFlow).length} CELLS`
                    : `APPROVE · CREATE ${steps.length} CELLS`;
        approve.disabled = busy || Boolean(pending) || !steps.length || (!overview && openDecisions > 0);
        if (overview) {
            const total = steps.length;
            const current = steps.filter(step => (overview === null || overview === void 0 ? void 0 : overview.statuses[step.id]) === 'current').length;
            source.textContent = `${current} OF ${total} UP TO DATE`;
        }
        addStep.disabled = busy || Boolean(pending);
        send.disabled = busy || Boolean(pending);
        message.disabled = busy || Boolean(pending);
        cancel.disabled = busy;
    };
    const drawEdges = (shown) => {
        const canvas = graph.querySelector('.aif-plan-canvas');
        const svg = graph.querySelector('svg');
        if (!canvas || !svg)
            return;
        const base = canvas.getBoundingClientRect();
        svg.setAttribute('width', String(canvas.scrollWidth));
        svg.setAttribute('height', String(canvas.scrollHeight));
        svg.replaceChildren();
        shown.forEach(step => step.depends_on.forEach(dependency => {
            const from = canvas.querySelector(`[data-step="${CSS.escape(dependency)}"]`);
            const to = canvas.querySelector(`[data-step="${CSS.escape(step.id)}"]`);
            if (!from || !to)
                return;
            const a = from.getBoundingClientRect();
            const b = to.getBoundingClientRect();
            const x1 = a.left + a.width / 2 - base.left;
            const y1 = a.bottom - base.top;
            const x2 = b.left + b.width / 2 - base.left;
            const y2 = b.top - base.top;
            const bend = Math.max(12, (y2 - y1) / 2);
            const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
            path.setAttribute('d', `M${x1},${y1} C${x1},${y1 + bend} ${x2},${y2 - bend} ${x2},${y2}`);
            path.setAttribute('class', 'aif-plan-edge');
            svg.append(path);
        }));
    };
    const renderGraph = () => {
        if (starting) {
            graph.replaceChildren(el('p', 'aif-plan-note', 'The plan\'s steps appear here once the planner drafts them.'));
            return;
        }
        const shown = pending ? pending.steps : steps;
        const removed = pending ? steps.filter(step => pending === null || pending === void 0 ? void 0 : pending.diff.removed.includes(step.id)) : [];
        const canvas = el('div', 'aif-plan-canvas');
        canvas.append(document.createElementNS('http://www.w3.org/2000/svg', 'svg'));
        // Removed steps keep their dependencies so they stay at their old depth.
        graphLevels([...shown, ...removed]).forEach(row => {
            const rowNode = el('div', 'aif-plan-row');
            row.forEach(step => {
                var _a, _b;
                const state = (pending === null || pending === void 0 ? void 0 : pending.diff.added.includes(step.id))
                    ? 'added'
                    : (pending === null || pending === void 0 ? void 0 : pending.diff.removed.includes(step.id))
                        ? 'removed'
                        : (pending === null || pending === void 0 ? void 0 : pending.diff.changed[step.id])
                            ? 'changed'
                            : '';
                const card = button(`aif-plan-card${step.id === selectedId ? ' aif-plan-card-selected' : ''}${state ? ` aif-plan-card-${state}` : ''}`, '', () => {
                    selectedId = step.id;
                    renderGraph();
                    renderInspector();
                });
                card.dataset.step = step.id;
                if (state)
                    card.append(el('span', 'aif-plan-badge', state.toUpperCase()));
                const stepStatus = overview === null || overview === void 0 ? void 0 : overview.statuses[step.id];
                if (stepStatus)
                    card.append(el('span', `aif-plan-status aif-plan-status-${stepStatus}`, STATUS_LABELS[stepStatus]));
                if (!overview && decisions.some(item => item.step_id === step.id && !item.answer && !item.skipped)) {
                    card.append(el('span', 'aif-plan-status aif-plan-status-stale', 'DECISION NEEDED'));
                }
                const needs = step.depends_on.join(', ') || 'none';
                const gives = step.outputs.join(', ') || 'cell result';
                card.append(el('span', 'aif-plan-step-id', step.id), el('strong', 'aif-plan-card-title', step.title || 'Untitled step'), el('span', 'aif-plan-card-purpose', step.purpose || 'Add a purpose in the inspector.'), el('span', 'aif-plan-card-io', `needs ${needs}  ·  gives ${gives}`), el('span', 'aif-plan-card-agent', step.agent_role));
                if (offering()) {
                    const options = variantsOf(step);
                    if (options.length > 1) {
                        const list = el('span', 'aif-plan-card-variants');
                        const chosenId = (_a = workflows[selectedFlow]) === null || _a === void 0 ? void 0 : _a.picks[step.id];
                        options.forEach(option => list.append(el(option.id === chosenId ? 'strong' : 'span', '', option.name)));
                        card.append(list);
                    }
                    if (!(step.id in (((_b = workflows[selectedFlow]) === null || _b === void 0 ? void 0 : _b.picks) || {})))
                        card.classList.add('aif-plan-node-off');
                }
                rowNode.append(card);
            });
            canvas.append(rowNode);
        });
        graph.replaceChildren(canvas);
        requestAnimationFrame(() => drawEdges(shown));
    };
    const updateSelected = (change) => {
        const step = steps.find(item => item.id === selectedId);
        if (!step)
            return;
        change(step);
        // The contract changed, so previously generated code no longer applies.
        step.code = '';
        renderGraph();
        callbacks.onPlanChange(steps, `Edited step: ${step.title || step.id}`, decisions);
    };
    const field = (label, value, disabled, onChange, multiline = false) => {
        const wrapper = el('label', 'aif-plan-field');
        wrapper.append(el('span', '', label));
        const input = multiline ? el('textarea') : el('input');
        input.value = value;
        input.disabled = disabled;
        input.addEventListener('change', () => onChange(input.value));
        wrapper.append(input);
        return wrapper;
    };
    function renderInspector() {
        inspector.replaceChildren();
        const shown = pending ? [...pending.steps, ...steps.filter(step => pending === null || pending === void 0 ? void 0 : pending.diff.removed.includes(step.id))] : steps;
        const step = shown.find(item => item.id === selectedId);
        if (!step) {
            inspector.append(el('p', 'aif-plan-note', 'Select a step to see and edit its details.'));
            return;
        }
        const locked = busy || Boolean(pending) || Boolean(overview);
        inspector.append(el('span', 'aif-plan-step-id', step.id), field('Title', step.title, locked, value => updateSelected(item => { item.title = value.trim(); })), field('Purpose', step.purpose, locked, value => updateSelected(item => { item.purpose = value.trim(); }), true), field('Specialist', step.agent_role, locked, value => updateSelected(item => { item.agent_role = value.trim() || 'Notebook specialist'; })), field('Needs steps (comma-separated ids)', step.depends_on.join(', '), locked, value => updateSelected(item => { item.depends_on = splitList(value); })), field('Inputs', step.inputs.join(', '), locked, value => updateSelected(item => { item.inputs = splitList(value); })), field('Outputs', step.outputs.join(', '), locked, value => updateSelected(item => { item.outputs = splitList(value); })));
        if (pending)
            inspector.append(el('p', 'aif-plan-note', 'Apply or discard the proposed change before editing.'));
        if (overview) {
            const view = overview;
            if (view.statuses[step.id] === 'missing') {
                inspector.append(el('p', 'aif-plan-note', 'This step does not have a cell yet.'));
            }
            else {
                inspector.append(el('p', 'aif-plan-note', 'To change this step, ask in the chat or use its cell agent.'), button('aif-plan-apply', 'GO TO CELL', () => view.onGoToCell(step.id)));
            }
            return;
        }
        const remove = button('aif-plan-danger', 'REMOVE STEP', () => {
            var _a;
            steps = steps.filter(item => item.id !== step.id);
            steps.forEach(item => { item.depends_on = item.depends_on.filter(id => id !== step.id); });
            workflows.forEach(workflow => { delete workflow.picks[step.id]; });
            decisions = decisions.filter(item => item.step_id !== step.id);
            selectedId = ((_a = steps[0]) === null || _a === void 0 ? void 0 : _a.id) || null;
            renderAll();
            callbacks.onPlanChange(steps, `Removed step: ${step.title || step.id}`, decisions);
        });
        remove.disabled = locked;
        inspector.append(remove);
    }
    const renderDecisions = () => {
        decisionBox.replaceChildren();
        decisionBox.hidden = Boolean(overview) || !decisions.length;
        if (decisionBox.hidden)
            return;
        decisionBox.append(el('span', 'aif-plan-kicker', 'YOUR DECISIONS'));
        const locked = busy || Boolean(pending);
        decisions.forEach(decision => {
            const card = el('article', 'aif-plan-decision');
            const step = steps.find(item => item.id === decision.step_id);
            card.append(el('strong', '', decision.question));
            if (decision.why)
                card.append(el('p', 'aif-plan-note', decision.why));
            if (step)
                card.append(el('span', 'aif-plan-card-agent', `Affects: ${step.title}`));
            const options = el('div', 'aif-plan-decision-options');
            const choose = (answer, skipped) => {
                decision.answer = answer;
                decision.skipped = skipped;
                steps = withDecisionAnswers(steps, decisions);
                renderAll();
                callbacks.onPlanChange(steps, skipped ? `Skipped decision: ${decision.question}` : `Decision: ${answer}`, decisions);
            };
            decision.options.forEach(option => {
                const pick = button(`aif-plan-decision-option${decision.answer === option ? ' aif-plan-decision-on' : ''}`, option, () => choose(option, false));
                pick.setAttribute('aria-pressed', String(decision.answer === option));
                pick.disabled = locked;
                options.append(pick);
            });
            const skip = button(`aif-plan-decision-skip${decision.skipped ? ' aif-plan-decision-on' : ''}`, 'Let the AI choose', () => choose('', true));
            skip.setAttribute('aria-pressed', String(decision.skipped));
            skip.disabled = locked;
            options.append(skip);
            card.append(options);
            decisionBox.append(card);
        });
    };
    const renderFlows = () => {
        flowsRow.replaceChildren();
        flowsRow.hidden = !offering();
        if (flowsRow.hidden)
            return;
        workflows.forEach((workflow, index) => {
            const card = button(`aif-flow-card${index === selectedFlow ? ' aif-flow-card-on' : ''}`, '', () => {
                selectedFlow = index;
                renderAll();
            });
            card.setAttribute('aria-pressed', String(index === selectedFlow));
            const head = el('div', 'aif-flow-card-head');
            head.append(el('strong', '', `W${index + 1} · ${workflow.name}`));
            if (index === 0)
                head.append(el('span', 'aif-flow-card-tag', '✓ recommended'));
            card.append(head);
            if (workflow.pitch)
                card.append(el('p', 'aif-flow-card-pitch', workflow.pitch));
            const chosen = flowSteps(index);
            card.append(el('p', 'aif-flow-card-path', chosen.map(step => pickedVariant(step, index).name).join(' → ')));
            chosen.filter(step => variantsOf(step).length > 1).forEach(step => {
                const variant = pickedVariant(step, index);
                const line = el('p', 'aif-flow-card-choice');
                line.append(el('span', 'aif-plan-kicker', 'CHOICE'), document.createTextNode(` ${step.question || step.title}  ${variant.name}.${variant.description ? ` ${variant.description}` : ''}`));
                card.append(line);
            });
            flowsRow.append(card);
        });
    };
    const renderAll = () => {
        renderFlows();
        syncControls();
        renderGraph();
        renderInspector();
        renderDecisions();
    };
    function addNewStep() {
        let number = steps.length + 1;
        while (steps.some(step => step.id === `step-${number}`))
            number += 1;
        const previous = steps[steps.length - 1];
        const step = {
            id: `step-${number}`,
            title: 'New step',
            purpose: '',
            code: '',
            depends_on: previous ? [previous.id] : [],
            agent_role: 'Notebook specialist',
            inputs: [],
            outputs: [],
            reports_to: 'global-supervisor'
        };
        steps = [...steps, step];
        // A new step joins every workflow.
        workflows.forEach(workflow => { workflow.picks[step.id] = 'main'; });
        selectedId = step.id;
        renderAll();
        callbacks.onPlanChange(steps, 'Added a step', decisions);
    }
    // Puts a step the revision dropped (and the user did not ask to drop) back in place.
    const keepStep = async (revision, stepId, card) => {
        var _a, _b;
        const original = steps.find(step => step.id === stepId);
        if (!original || busy)
            return;
        const earlier = steps.slice(0, steps.indexOf(original)).map(step => step.id);
        const anchor = [...earlier].reverse().find(id => revision.steps.some(step => step.id === id));
        const at = anchor ? revision.steps.findIndex(step => step.id === anchor) + 1 : 0;
        const before = new Set(revision.steps.slice(0, at).map(step => step.id));
        const next = {
            ...revision,
            steps: [...revision.steps.slice(0, at), { ...original, depends_on: original.depends_on.filter(id => before.has(id)) }, ...revision.steps.slice(at)],
            diff: { ...revision.diff, removed: revision.diff.removed.filter(id => id !== stepId) },
            changes: (revision.changes || []).filter(change => !(change.kind === 'removed' && change.id === stepId)),
            unasked: (revision.unasked || []).filter(item => item.id !== stepId)
        };
        next.summary = (next.changes || []).map(change => change.text).join('; ') || 'No change';
        next.workflows = (_a = revision.workflows) === null || _a === void 0 ? void 0 : _a.map((workflow, index) => {
            var _a, _b, _c;
            return workflow.picks[stepId] ? workflow : {
                ...workflow,
                picks: { ...workflow.picks, [stepId]: ((_a = workflows[index]) === null || _a === void 0 ? void 0 : _a.picks[stepId]) || ((_c = (_b = original.variants) === null || _b === void 0 ? void 0 : _b[0]) === null || _c === void 0 ? void 0 : _c.id) || 'main' }
            };
        });
        if (overview) {
            try {
                next.effects = await call('plan_effects_in_notebook', { before: steps, after: next.steps, cell_keys: overview.cellKeys }, 'plan effects', 30000);
            }
            catch (error) {
                say(`Could not keep ${original.title}: ${error instanceof Error ? error.message : 'the kernel did not answer'}`, 'error');
                return;
            }
        }
        card.remove();
        if (!((_b = next.changes) === null || _b === void 0 ? void 0 : _b.length)) {
            pending = null;
            say(`Kept ${original.title}. That leaves nothing to change.`);
            remember('planner', `Kept ${original.title}; nothing left to change.`);
            renderAll();
            return;
        }
        showRevision(next);
    };
    // The planner could not tell what was meant: one question, with answers to click.
    // answers[i], when given, is the whole request rewritten for option i (e.g. the right step number).
    const showQuestion = (question, options, instruction, answers = []) => {
        const item = say(question);
        answering = { instruction, question };
        remember('planner', question);
        if (!options.length)
            return;
        const row = el('div', 'aif-plan-actions');
        options.forEach((option, index) => row.append(button('aif-plan-secondary', option, () => {
            if (busy || (answering === null || answering === void 0 ? void 0 : answering.question) !== question)
                return;
            row.querySelectorAll('button').forEach(node => { node.disabled = true; });
            message.value = option;
            void revise(answers[index]);
        })));
        item.append(row);
    };
    const showRevision = (revision) => {
        pending = revision;
        const card = el('div', 'aif-plan-message aif-plan-message-ai');
        card.append(el('p', '', 'This change:'));
        const list = el('ul', 'aif-plan-diff');
        const mark = { added: '+', removed: '−', changed: '~' };
        (revision.changes || []).forEach(change => list.append(el('li', `aif-plan-diff-${change.kind}`, `${mark[change.kind]} ${change.text}`)));
        card.append(list);
        if (revision.wordingOnly) {
            card.append(el('p', 'aif-plan-note', 'This only renames steps: no step is added, removed or rewritten. If you meant more, say which step and what it should do, e.g. "in step 3, sort the names".'));
        }
        (revision.unasked || []).forEach(item => {
            const warn = el('p', 'aif-plan-unasked', `⚠ Also removes ${'①②③④⑤⑥⑦⑧⑨⑩'[item.number - 1] || `(${item.number})`} ${item.title}. You did not ask for that.`);
            const keep = button('aif-plan-secondary aif-plan-keep', 'KEEP IT', () => void keepStep(revision, item.id, card));
            keep.title = `Keep ${item.title} in the revised plan`;
            warn.append(keep);
            card.append(warn);
        });
        // "③ Group by species": numbered as in the revised plan; a removed step keeps its old number.
        const stepName = (id) => {
            const list = revision.steps.some(step => step.id === id) ? revision.steps : steps;
            const index = list.findIndex(step => step.id === id);
            return index < 0 ? id : `${'①②③④⑤⑥⑦⑧⑨⑩'[index] || `(${index + 1})`} ${list[index].title}`;
        };
        if (revision.effects) {
            const effects = el('ul', 'aif-plan-diff');
            const style = { changed: 'aif-plan-diff-changed', stale: 'aif-plan-diff-stale', removed: 'aif-plan-diff-removed', same: '' };
            effectLines(revision.effects, stepName).forEach(line => effects.append(el('li', style[line.kind], line.text)));
            card.append(el('span', 'aif-plan-kicker', 'NOTEBOOK CELLS'), effects);
        }
        const actions = el('div', 'aif-plan-actions');
        const finish = (note) => {
            actions.replaceChildren(el('span', 'aif-plan-resolved', note));
            if (note.startsWith('DISCARDED')) {
                // Forget the whole exchange: told "the user discarded that change", the 7B
                // model still brought the discarded step back in the next proposal.
                const asked = chatLog.map(turn => turn.role).lastIndexOf('user');
                if (asked >= 0)
                    chatLog.splice(asked);
            }
            else {
                remember('planner', `The user applied: ${revision.summary}`);
            }
            pending = null;
            renderAll();
        };
        const applyToCells = async (newBranch) => {
            if (!revision.effects)
                return;
            const buttons = Array.from(actions.querySelectorAll('button'));
            buttons.forEach(item => { item.disabled = true; });
            busy = true;
            syncControls();
            const working = say(revision.effects.generate.length ? `Writing ${revision.effects.generate.length} cell${revision.effects.generate.length === 1 ? '' : 's'}. A local model can take a minute or more…` : 'Updating the notebook…');
            const problem = await callbacks.onApplyApproved({ steps: revision.steps, summary: revision.summary, instruction: revision.instruction, effects: revision.effects }, newBranch);
            if (problem) {
                working.remove();
                busy = false;
                buttons.forEach(item => { item.disabled = false; });
                say(`Nothing was changed. ${problem}`, 'error');
                syncControls();
            }
            else {
                remember('planner', `The user applied: ${revision.summary}`);
            }
        };
        const applyDraft = button('aif-plan-apply', 'APPLY', () => {
            var _a, _b;
            const remaining = new Set(revision.steps.map(step => step.id));
            const known = new Set(decisions.map(item => item.id));
            decisions = [...decisions.filter(item => remaining.has(item.step_id)), ...revision.decisions.filter(item => !known.has(item.id))];
            steps = withDecisionAnswers(revision.steps, decisions);
            if ((_a = revision.workflows) === null || _a === void 0 ? void 0 : _a.length) {
                workflows = revision.workflows;
                selectedFlow = Math.min(selectedFlow, workflows.length - 1);
            }
            if (!steps.some(step => step.id === selectedId))
                selectedId = ((_b = steps[0]) === null || _b === void 0 ? void 0 : _b.id) || null;
            callbacks.onActivity('Plan revision applied.');
            finish('APPLIED');
            callbacks.onPlanChange(steps, `Chat revision: ${revision.summary}`.slice(0, 90), decisions);
        });
        if (revision.effects) {
            actions.append(button('aif-plan-apply', 'APPLY IN A NEW WORKFLOW', () => void applyToCells(true)), button('aif-plan-secondary', 'APPLY IN THIS WORKFLOW', () => void applyToCells(false)));
        }
        else {
            actions.append(applyDraft);
        }
        actions.append(button('aif-plan-secondary', 'DISCARD', () => {
            callbacks.onActivity('Plan revision discarded.');
            finish('DISCARDED · PLAN UNCHANGED');
        }));
        card.append(actions);
        chat.append(card);
        chat.scrollTop = chat.scrollHeight;
        renderAll();
    };
    const setBusy = (next) => {
        busy = next;
        renderAll();
    };
    const ask = async () => {
        const text = message.value.trim();
        if (!text || busy)
            return;
        message.value = '';
        say(text, 'user');
        const thinking = say('Thinking about the notebook…');
        setBusy(true);
        try {
            await callbacks.onAsk(text, !askedSinceStart);
            askedSinceStart = true;
        }
        finally {
            thinking.remove();
            busy = false;
            if (!node.hidden)
                renderAll();
        }
    };
    // rewritten: the full request to send instead of combining the typed answer with the question.
    const revise = async (rewritten) => {
        if (starting)
            return ask();
        const instruction = message.value.trim();
        if (!instruction || busy || pending)
            return;
        message.value = '';
        say(instruction, 'user');
        // An answer to the planner's question goes with the request it was about,
        // and the planner may not ask again.
        const asked = answering;
        answering = null;
        const sent = asked && rewritten ? rewritten
            : asked ? `${asked.instruction} (You asked: "${asked.question}" Answer: ${instruction})` : instruction;
        // A rewritten answer says everything itself; with the earlier turns attached,
        // the 7B model renamed the step instead of removing it.
        const history = asked && rewritten ? [] : chatLog.slice(-HISTORY_SENT);
        remember('user', instruction);
        const thinking = say('Reassessing the plan…');
        setBusy(true);
        try {
            const base = { request, steps, instruction: sent, history, allow_question: !asked };
            const payload = overview ? { ...base, cell_keys: overview.cellKeys } : { ...base, workflows };
            const result = await call('revise_plan_in_notebook', payload, 'plan revision', PLAN_TIMEOUT_MS);
            thinking.remove();
            if (result.kind === 'question') {
                showQuestion(String(result.question), (result.options || []).map(String), sent, (result.answers || []).map(String));
                return;
            }
            const diff = result.diff;
            if (!diff.added.length && !diff.removed.length && !Object.keys(diff.changed).length && !diff.reordered) {
                const nothing = 'The planner returned the same plan, so nothing would change. Try naming the step and what it should do, e.g. "in step 3, sort the names".';
                say(nothing);
                remember('planner', 'The planner returned the same plan; nothing changed.');
                return;
            }
            busy = false;
            const summary = String(result.summary);
            remember('planner', `Proposed: ${summary}`);
            showRevision({
                steps: result.steps,
                diff,
                summary,
                decisions: (result.decisions || []),
                instruction,
                effects: result.effects,
                workflows: (result.workflows || undefined),
                changes: (result.changes || []),
                wordingOnly: Boolean(result.wording_only),
                unasked: (result.unasked_removals || [])
            });
        }
        catch (error) {
            thinking.remove();
            say(`The plan is unchanged. ${error instanceof Error ? error.message : 'The planner did not respond.'}`, 'error');
            remember('planner', 'The planner did not answer.');
        }
        finally {
            setBusy(false);
        }
    };
    async function approvePlan() {
        if (!draft || busy || pending)
            return;
        setBusy(true);
        try {
            const result = await call('validate_plan_in_notebook', { steps }, 'plan validation', 15000);
            if (!result.valid) {
                say(`Fix this before approving: ${result.errors.join(' ')}`, 'error');
                return;
            }
            hide();
            // Validation returns plain contracts; carry each step's variants and question back.
            const local = new Map(steps.map(step => [step.id, step]));
            const pool = result.steps.map(step => {
                var _a;
                return ({
                    ...step,
                    question: ((_a = local.get(step.id)) === null || _a === void 0 ? void 0 : _a.question) || '',
                    variants: variantsOf(local.get(step.id) || step).map(option => (variantsOf(local.get(step.id) || step).length === 1 ? { ...option, name: step.title } : option))
                });
            });
            if (!workflows.length) {
                callbacks.onApprove(pool, mode, draft.decision_point);
                return;
            }
            const picks = workflows[selectedFlow].picks;
            const chosen = pool.filter(step => step.id in picks).map(step => {
                const options = step.variants || [];
                const variant = options.find(option => option.id === picks[step.id]) || options[0];
                return options.length > 1 && variant ? { ...step, approach: `${variant.name}: ${variant.description}` } : step;
            });
            callbacks.onApprove(chosen, mode, draft.decision_point, { pool, workflows, chosen: selectedFlow });
        }
        catch (error) {
            say(`The plan was not approved. ${error instanceof Error ? error.message : 'Validation failed.'}`, 'error');
        }
        finally {
            setBusy(false);
        }
    }
    composer.addEventListener('submit', event => {
        event.preventDefault();
        void revise();
    });
    message.addEventListener('keydown', event => {
        if (event.key === 'Enter' && !event.shiftKey) {
            event.preventDefault();
            void revise();
        }
    });
    // Keep typing and scrolling inside the planner away from notebook shortcuts.
    node.addEventListener('keydown', event => event.stopPropagation());
    function hide() {
        node.hidden = true;
    }
    // An empty planner page: the place to ask the first question, or for a new plan.
    function start(top) {
        starting = true;
        askedSinceStart = false;
        chatLog = [];
        chatLogFor = '';
        answering = null;
        workflows = [];
        lastTop = top;
        overview = null;
        draft = null;
        steps = [];
        decisions = [];
        selectedId = null;
        pending = null;
        busy = false;
        title.textContent = 'New plan';
        source.textContent = '';
        source.classList.remove('aif-plan-source-live');
        chat.replaceChildren();
        say('What would you like to understand or build? Describe your data and your goal. I will answer, or draft a plan of steps for you to review before any cell is created.');
        node.style.top = `${top}px`;
        node.hidden = false;
        renderAll();
        message.focus();
    }
    const open = (nextRequest, nextDraft, top) => {
        var _a;
        starting = false;
        resetChatLog(nextRequest);
        workflows = (nextDraft.workflows || []).map(workflow => ({ ...workflow, picks: { ...workflow.picks } }));
        selectedFlow = 0;
        lastTop = top;
        overview = null;
        request = nextRequest;
        draft = nextDraft;
        steps = nextDraft.steps.map(step => ({ ...step }));
        decisions = (nextDraft.decisions || []).map(item => ({ ...item }));
        selectedId = ((_a = steps[0]) === null || _a === void 0 ? void 0 : _a.id) || null;
        pending = null;
        busy = false;
        title.textContent = nextDraft.title;
        source.textContent = nextDraft.source_label || (nextDraft.live ? `LIVE · ${nextDraft.model}` : 'SCRIPTED · NO MODEL');
        source.classList.toggle('aif-plan-source-live', nextDraft.live && !nextDraft.source_label);
        chat.replaceChildren();
        say(nextRequest, 'user');
        say(nextDraft.summary);
        if (nextDraft.context.length)
            say(`Notebook context attached: ${nextDraft.context.length} variable${nextDraft.context.length === 1 ? '' : 's'}.`);
        node.style.top = `${top}px`;
        node.hidden = false;
        renderAll();
    };
    const showOverview = (nextRequest, planTitle, nextSteps, view, top, note) => {
        var _a;
        const contract = (list) => JSON.stringify(list.map(({ code: _code, ...rest }) => rest));
        // Coming back to the same plan keeps an unapplied chat proposal.
        if (overview && pending && contract(steps) === contract(nextSteps)) {
            overview = view;
            node.style.top = `${top}px`;
            node.hidden = false;
            renderAll();
            return;
        }
        starting = false;
        workflows = [];
        lastTop = top;
        overview = view;
        draft = null;
        decisions = [];
        pending = null;
        busy = false;
        request = nextRequest;
        steps = nextSteps.map(step => ({ ...step }));
        if (!steps.some(step => step.id === selectedId))
            selectedId = ((_a = steps[0]) === null || _a === void 0 ? void 0 : _a.id) || null;
        title.textContent = planTitle || 'Approved plan';
        source.classList.remove('aif-plan-source-live');
        chat.replaceChildren();
        if (nextRequest)
            say(nextRequest, 'user');
        say('This is your approved plan. Select a step to see its status, or ask for a change below. You will see what happens to your cells before anything is applied.');
        // Coming back to the same plan shows the recent conversation about it.
        resetChatLog(nextRequest);
        answering = null;
        chatLog.slice(-HISTORY_SENT).forEach(turn => say(turn.text, turn.role === 'user' ? 'user' : 'ai'));
        if (note)
            say(note);
        node.style.top = `${top}px`;
        node.hidden = false;
        renderAll();
    };
    const refreshOverview = (view) => {
        if (!overview || node.hidden)
            return;
        const changed = JSON.stringify([overview.statuses, overview.nextTitle]) !== JSON.stringify([view.statuses, view.nextTitle]);
        overview = view;
        if (changed)
            renderAll();
    };
    // Returns to a draft the user closed, including any unapplied chat proposal.
    const reopen = (top) => {
        if ((!draft || overview) && !starting)
            return false;
        lastTop = top;
        node.style.top = `${top}px`;
        node.hidden = false;
        renderAll();
        return true;
    };
    return { open, showOverview, refreshOverview, reopen, start, reply: (text, isError) => { say(text, isError ? 'error' : 'ai'); }, hide, isOpen: () => !node.hidden };
}
//# sourceMappingURL=planWorkspace.js.map