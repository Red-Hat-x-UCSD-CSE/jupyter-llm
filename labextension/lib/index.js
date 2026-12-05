import { NotebookActions } from '@jupyterlab/notebook';
import { Widget } from '@lumino/widgets';
import { createImpactWorkspace } from './impactWorkspace';
import { computeStepStatuses } from './planStatus';
import { createPlanWorkspace } from './planWorkspace';
import { createStoryManager } from './stories';
import { createPlanPanel, stepNumber } from './planPanel';
import { namesMade, staleReadWarning } from './staleReads';
import { adaptHint } from './changeWords';
import { differingLines } from './compareDiff';
import { scopedKernelCode } from './kernelCode';
import { createComparePage } from './compareWorkspace';
import { cellsBetweenSteps, linkCellsToSteps, ownCellsFrom, sharedEndingCode } from './cellLink';
import '../style/index.css';
const PLUGIN_ID = 'jupyter-ai-first:global-prompt';
const EXPERIMENT_NOTEBOOK = 'ai_first_blank.ipynb';
// Local models can need over a minute, including loading into memory.
const MODEL_TIMEOUT_MS = 180000;
function html(tag, className, text = '') {
    const node = document.createElement(tag);
    node.className = className;
    node.textContent = text;
    return node;
}
function isExperimentNotebook(panel) {
    const path = panel.context.path || '';
    return path.endsWith(`/${EXPERIMENT_NOTEBOOK}`) || path === EXPERIMENT_NOTEBOOK || panel.title.label === EXPERIMENT_NOTEBOOK;
}
function isExplicitComparisonRequest(request) {
    return /\b(compare|comparison|branch|branches|fork|parallel|alternative models?|candidate models?|multiple experiments?)\b/i.test(request);
}
// A cell AI variant is named after what the user asked for ("Use the median"), at most 40 characters.
function variantNameFrom(request, fallback) {
    const text = (request || '').trim().replace(/\s+/g, ' ');
    if (!text)
        return fallback;
    return text.length > 40 ? `${text.slice(0, 39).trimEnd()}…` : text;
}
function isConcreteWorkflowRequest(request) {
    return /\b(build|create|train|implement|pipeline|workflow|model|data[- ]training)\b/i.test(request);
}
// Extension work runs in the notebook's kernel, so it waits behind a running
// cell. Each notebook says so on its activity line instead of seeming frozen.
const kernelWaitNotices = new WeakMap();
async function notebookKernel(panel, purpose) {
    var _a, _b;
    if (!panel)
        throw new Error(`No notebook panel is available for the ${purpose}`);
    try {
        await panel.sessionContext.ready;
    }
    catch (error) {
        throw new Error(`Notebook kernel startup failed for the ${purpose}: ${error instanceof Error ? error.message : 'unknown error'}`);
    }
    const kernel = (_a = panel.sessionContext.session) === null || _a === void 0 ? void 0 : _a.kernel;
    if (!kernel)
        throw new Error(`No notebook kernel is available for the ${purpose}`);
    if (kernel.status === 'dead')
        throw new Error(`The notebook kernel is not running for the ${purpose}`);
    if (kernel.status === 'busy')
        (_b = kernelWaitNotices.get(panel)) === null || _b === void 0 ? void 0 : _b(purpose);
    return kernel;
}
function parseKernelJson(output, purpose) {
    const text = output.trim();
    if (!text)
        throw new Error(`${purpose} returned no JSON response`);
    const candidates = [text, ...text.split('\n').map(line => line.trim()).filter(Boolean).reverse()];
    for (const candidate of candidates) {
        try {
            return JSON.parse(candidate);
        }
        catch (_a) {
            const start = candidate.indexOf('{');
            const end = candidate.lastIndexOf('}');
            if (start >= 0 && end > start) {
                try {
                    return JSON.parse(candidate.slice(start, end + 1));
                }
                catch (_b) {
                    // Continue looking for the final complete JSON line.
                }
            }
        }
    }
    throw new Error(`${purpose} returned an incomplete JSON response`);
}
async function proposeWithNotebookKernel(panel, request) {
    const kernel = await notebookKernel(panel, 'live model request');
    const code = scopedKernelCode([
        'from dataclasses import asdict',
        'import json',
        'from jupyter_ai_first.providers import build_provider',
        `proposal = build_provider().propose(${JSON.stringify(request)})`,
        'print(json.dumps({"workflow": [asdict(cell) for cell in proposal.workflow], "decision_point": proposal.decision_point, "branches": [asdict(branch) for branch in proposal.experiment.branches]}))',
    ]);
    let output = '';
    let kernelError = '';
    const future = kernel.requestExecute({ code, store_history: false });
    future.onIOPub = (message) => {
        var _a, _b, _c, _d, _e, _f, _g, _h;
        if (((_a = message.header) === null || _a === void 0 ? void 0 : _a.msg_type) === 'stream')
            output += ((_b = message.content) === null || _b === void 0 ? void 0 : _b.text) || '';
        if (((_c = message.header) === null || _c === void 0 ? void 0 : _c.msg_type) === 'execute_result') {
            output += ((_e = (_d = message.content) === null || _d === void 0 ? void 0 : _d.data) === null || _e === void 0 ? void 0 : _e['text/plain']) || '';
        }
        if (((_f = message.header) === null || _f === void 0 ? void 0 : _f.msg_type) === 'error') {
            kernelError = `${((_g = message.content) === null || _g === void 0 ? void 0 : _g.ename) || 'Kernel error'}: ${((_h = message.content) === null || _h === void 0 ? void 0 : _h.evalue) || ''}`;
        }
    };
    try {
        await Promise.race([
            future.done,
            new Promise((_resolve, reject) => window.setTimeout(() => reject(new Error('Live planner timed out')), MODEL_TIMEOUT_MS))
        ]);
        if (kernelError)
            throw new Error(kernelError);
        const payload = parseKernelJson(output, 'The live planner');
        if (!Array.isArray(payload.workflow) || !payload.workflow.length)
            throw new Error('The live model returned no notebook cells');
        const workflow = payload.workflow.map((cell, index) => {
            if (!cell || typeof cell !== 'object' || !cell.id || !cell.title || !cell.purpose || !cell.code) {
                throw new Error(`The live model returned an incomplete notebook cell at position ${index + 1}`);
            }
            return {
                id: String(cell.id), title: String(cell.title), purpose: String(cell.purpose), code: String(cell.code),
                depends_on: Array.isArray(cell.depends_on) ? cell.depends_on.map(String) : [],
                agent_role: cell.agent_role ? String(cell.agent_role) : undefined,
                inputs: Array.isArray(cell.inputs) ? cell.inputs.map(String) : [],
                outputs: Array.isArray(cell.outputs) ? cell.outputs.map(String) : [],
                reports_to: cell.reports_to ? String(cell.reports_to) : undefined
            };
        });
        const rawDecisionPoint = payload.decision_point;
        if (!rawDecisionPoint || typeof rawDecisionPoint !== 'object')
            throw new Error('The live model returned no decision-point contract');
        const decisionPoint = {
            title: String(rawDecisionPoint.title || ''),
            description: String(rawDecisionPoint.description || ''),
            action: String(rawDecisionPoint.action || '')
        };
        const rawBranches = Array.isArray(payload.branches) ? payload.branches : [];
        if (isExplicitComparisonRequest(request) && rawBranches.length < 2)
            throw new Error('The live model returned fewer than two requested experiment branches');
        const branches = rawBranches.map((branch, index) => {
            if (!branch || typeof branch !== 'object' || !branch.label || !branch.hypothesis || !Array.isArray(branch.cells) || !branch.cells.length) {
                throw new Error(`The live model returned an incomplete experiment branch at position ${index + 1}`);
            }
            const cells = branch.cells.map((cell, cellIndex) => {
                if (!cell || typeof cell !== 'object' || !cell.title || !cell.purpose || !cell.code) {
                    throw new Error(`The live model returned an incomplete branch cell at position ${cellIndex + 1}`);
                }
                return { title: String(cell.title), purpose: String(cell.purpose), code: String(cell.code), agent_role: cell.agent_role ? String(cell.agent_role) : undefined, inputs: Array.isArray(cell.inputs) ? cell.inputs.map(String) : [], outputs: Array.isArray(cell.outputs) ? cell.outputs.map(String) : [] };
            });
            return {
                label: String(branch.label), hypothesis: String(branch.hypothesis), code: cells[0].code,
                cells
            };
        });
        return { workflow, decisionPoint, branches };
    }
    catch (error) {
        throw new Error(kernelError || (error instanceof Error ? error.message : 'The live planner did not return a response'));
    }
}
async function generateCellWithNotebookKernel(panel, request, cell, priorCellIds) {
    const kernel = await notebookKernel(panel, 'localized cell agent');
    const cellPayload = {
        id: cell.id,
        title: cell.title,
        purpose: cell.approach ? `${cell.purpose} Approach: ${cell.approach}` : cell.purpose,
        code: cell.code,
        depends_on: cell.depends_on || [],
        agent_role: cell.agent_role || 'Notebook specialist',
        inputs: cell.inputs || [],
        outputs: cell.outputs || [],
        reports_to: cell.reports_to || 'global-supervisor'
    };
    const code = scopedKernelCode([
        'from dataclasses import asdict',
        'import json',
        'from jupyter_ai_first.branches import GeneratedCell',
        'from jupyter_ai_first.providers import build_provider',
        `cell = GeneratedCell(**json.loads(${JSON.stringify(JSON.stringify(cellPayload))}))`,
        `generated = build_provider().generate_cell(request=${JSON.stringify(request)}, cell=cell, prior_cell_ids=${JSON.stringify(priorCellIds)})`,
        'print(json.dumps(asdict(generated)))'
    ]);
    let output = '';
    let kernelError = '';
    const future = kernel.requestExecute({ code, store_history: false });
    future.onIOPub = (message) => {
        var _a, _b, _c, _d, _e, _f, _g, _h;
        if (((_a = message.header) === null || _a === void 0 ? void 0 : _a.msg_type) === 'stream')
            output += ((_b = message.content) === null || _b === void 0 ? void 0 : _b.text) || '';
        if (((_c = message.header) === null || _c === void 0 ? void 0 : _c.msg_type) === 'execute_result')
            output += ((_e = (_d = message.content) === null || _d === void 0 ? void 0 : _d.data) === null || _e === void 0 ? void 0 : _e['text/plain']) || '';
        if (((_f = message.header) === null || _f === void 0 ? void 0 : _f.msg_type) === 'error')
            kernelError = `${((_g = message.content) === null || _g === void 0 ? void 0 : _g.ename) || 'Kernel error'}: ${((_h = message.content) === null || _h === void 0 ? void 0 : _h.evalue) || ''}`;
    };
    try {
        await Promise.race([
            future.done,
            new Promise((_resolve, reject) => window.setTimeout(() => reject(new Error('Localized cell agent timed out')), MODEL_TIMEOUT_MS))
        ]);
        if (kernelError)
            throw new Error(kernelError);
        const payload = parseKernelJson(output, 'The localized cell agent');
        if (!payload.code || typeof payload.code !== 'string')
            throw new Error('The localized cell agent returned no executable code');
        return { ...cell, code: payload.code, agent_role: payload.agent_role || cell.agent_role };
    }
    catch (error) {
        throw new Error(kernelError || (error instanceof Error ? error.message : 'The localized cell agent did not return a response'));
    }
}
async function refineCellWithNotebookKernel(panel, request, spec, currentCode, priorCellIds, clarification) {
    const kernel = await notebookKernel(panel, 'cell refinement');
    const cellPayload = {
        id: spec.id,
        title: spec.title,
        purpose: spec.purpose,
        code: currentCode,
        agent_role: spec.agent_role,
        inputs: spec.inputs,
        outputs: spec.outputs,
        reports_to: spec.reports_to
    };
    const code = scopedKernelCode([
        'import json',
        'from jupyter_ai_first.branches import GeneratedCell',
        'from jupyter_ai_first.providers import build_provider, refinement_payload',
        `cell = GeneratedCell(**json.loads(${JSON.stringify(JSON.stringify(cellPayload))}))`,
        `clarification = json.loads(${JSON.stringify(JSON.stringify(clarification !== null && clarification !== void 0 ? clarification : null))}) or {}`,
        `result = build_provider().refine_cell(request=${JSON.stringify(request)}, cell=cell, current_code=${JSON.stringify(currentCode)}, prior_cell_ids=${JSON.stringify(priorCellIds)}, clarification_question=clarification.get("question"), clarification_answer=clarification.get("answer"))`,
        // globals() is the notebook's namespace: names earlier cells defined.
        'print(json.dumps(refinement_payload(result, globals())))'
    ]);
    let output = '';
    let kernelError = '';
    const future = kernel.requestExecute({ code, store_history: false });
    future.onIOPub = (message) => {
        var _a, _b, _c, _d, _e, _f, _g, _h;
        if (((_a = message.header) === null || _a === void 0 ? void 0 : _a.msg_type) === 'stream')
            output += ((_b = message.content) === null || _b === void 0 ? void 0 : _b.text) || '';
        if (((_c = message.header) === null || _c === void 0 ? void 0 : _c.msg_type) === 'execute_result')
            output += ((_e = (_d = message.content) === null || _d === void 0 ? void 0 : _d.data) === null || _e === void 0 ? void 0 : _e['text/plain']) || '';
        if (((_f = message.header) === null || _f === void 0 ? void 0 : _f.msg_type) === 'error')
            kernelError = `${((_g = message.content) === null || _g === void 0 ? void 0 : _g.ename) || 'Kernel error'}: ${((_h = message.content) === null || _h === void 0 ? void 0 : _h.evalue) || ''}`;
    };
    try {
        await Promise.race([
            future.done,
            new Promise((_resolve, reject) => window.setTimeout(() => reject(new Error('Cell refinement timed out')), MODEL_TIMEOUT_MS))
        ]);
        if (kernelError)
            throw new Error(kernelError);
        const result = parseCellRefinement(parseKernelJson(output, 'The localized cell refinement'));
        if (clarification && result.kind === 'clarification')
            throw new Error('The localized cell agent asked another question instead of returning code');
        return result;
    }
    catch (error) {
        throw new Error(kernelError || (error instanceof Error ? error.message : 'The localized cell refinement did not return a response'));
    }
}
function parseCellRefinement(payload) {
    if ((payload === null || payload === void 0 ? void 0 : payload.kind) === 'clarification') {
        const question = typeof payload.question === 'string' ? payload.question.trim() : '';
        const options = Array.isArray(payload.options) ? payload.options.filter((option) => typeof option === 'string' && option.trim()) : [];
        // The Python provider already validates this; re-check so a malformed
        // payload is reported as an error instead of rendering a broken question.
        if (!question || options.length < 2 || options.length > 4 || options.length !== payload.options.length) {
            throw new Error('The localized cell agent returned a malformed clarifying question');
        }
        return { kind: 'clarification', question, options };
    }
    if (!(payload === null || payload === void 0 ? void 0 : payload.code) || typeof payload.code !== 'string')
        throw new Error('The localized cell refinement returned no code');
    return { kind: 'revision', code: payload.code, summary: String(payload.summary || 'Revision proposed for review.') };
}
// Fiona: the clarifying-question block of the cell agent panel. It only
// renders the agent's question; decorateNotebookCells decides what an
// answer does. Kept outside decorateNotebookCells to avoid merge conflicts.
function buildClarificationBlock() {
    const node = html('div', 'aif-cell-agent-clarify');
    node.hidden = true;
    const questionText = html('div', 'aif-cell-agent-clarify-question');
    const optionRow = html('div', 'aif-cell-agent-clarify-options');
    const hint = html('div', 'aif-cell-agent-clarify-hint', 'None of these? Type your own instruction above and click Refine.');
    node.append(html('span', 'aif-cell-agent-kicker', 'AGENT QUESTION'), questionText, optionRow, hint);
    const hide = () => {
        node.hidden = true;
        optionRow.replaceChildren();
    };
    const show = (question, options, onAnswer) => {
        questionText.textContent = question;
        optionRow.replaceChildren(...options.map(option => {
            const button = html('button', 'aif-cell-agent-clarify-option', option);
            button.type = 'button';
            button.addEventListener('click', () => {
                hide();
                onAnswer(option);
            });
            return button;
        }));
        node.hidden = false;
    };
    return { node, show, hide };
}
async function converseWithNotebookKernel(panel, request, history = [], mayAsk = true) {
    const kernel = await notebookKernel(panel, 'live model request');
    const code = scopedKernelCode([
        'import json',
        'from IPython import get_ipython',
        'from jupyter_ai_first.plan_session import notebook_context',
        'from jupyter_ai_first.providers import build_provider',
        `turn = build_provider().converse(${JSON.stringify(request)}, history=json.loads(${JSON.stringify(JSON.stringify(history))}), context=notebook_context(get_ipython().user_ns), may_ask=${mayAsk ? 'True' : 'False'})`,
        'print(json.dumps({"kind": turn.kind, "message": turn.message, "question": turn.question, "requires_confirmation": turn.requires_confirmation, "plan": turn.plan}))'
    ]);
    let output = '';
    let kernelError = '';
    const future = kernel.requestExecute({ code, store_history: false });
    future.onIOPub = (message) => {
        var _a, _b, _c, _d, _e, _f, _g, _h;
        if (((_a = message.header) === null || _a === void 0 ? void 0 : _a.msg_type) === 'stream')
            output += ((_b = message.content) === null || _b === void 0 ? void 0 : _b.text) || '';
        if (((_c = message.header) === null || _c === void 0 ? void 0 : _c.msg_type) === 'execute_result')
            output += ((_e = (_d = message.content) === null || _d === void 0 ? void 0 : _d.data) === null || _e === void 0 ? void 0 : _e['text/plain']) || '';
        if (((_f = message.header) === null || _f === void 0 ? void 0 : _f.msg_type) === 'error')
            kernelError = `${((_g = message.content) === null || _g === void 0 ? void 0 : _g.ename) || 'Kernel error'}: ${((_h = message.content) === null || _h === void 0 ? void 0 : _h.evalue) || ''}`;
    };
    try {
        await Promise.race([
            future.done,
            new Promise((_resolve, reject) => window.setTimeout(() => reject(new Error('The planner timed out')), MODEL_TIMEOUT_MS))
        ]);
        if (kernelError)
            throw new Error(kernelError);
        const parsed = parseKernelJson(output, 'The planner');
        if (!['conversation', 'clarification', 'plan'].includes(parsed.kind))
            throw new Error('Invalid supervisory turn');
        return {
            kind: parsed.kind,
            message: String(parsed.message || ''),
            question: String(parsed.question || ''),
            requires_confirmation: Boolean(parsed.requires_confirmation),
            plan: parsed.plan && typeof parsed.plan === 'object' ? parsed.plan : undefined
        };
    }
    catch (error) {
        const message = kernelError || (error instanceof Error ? error.message : 'The live model did not return a response');
        throw new Error(message);
    }
}
function cellAgentSpec(cell, id) {
    return {
        id,
        title: cell.title,
        purpose: cell.purpose,
        agent_role: cell.agent_role || 'Notebook specialist',
        inputs: cell.inputs || [],
        outputs: cell.outputs || [],
        reports_to: 'reports_to' in cell && cell.reports_to ? cell.reports_to : 'global-supervisor'
    };
}
function genericCellAgentSpec(id, index) {
    return {
        id,
        title: index === 0 ? 'Active notebook cell' : `Notebook cell ${index + 1}`,
        purpose: 'Ask about this cell in its current notebook context before changing or running it.',
        agent_role: 'Cell companion',
        inputs: ['current cell context'],
        outputs: ['answer to the notebook user'],
        reports_to: 'global-supervisor'
    };
}
function writeCells(panel, cells, append = false) {
    var _a, _b;
    const sharedModel = (_a = panel === null || panel === void 0 ? void 0 : panel.content.model) === null || _a === void 0 ? void 0 : _a.sharedModel;
    if (!(sharedModel === null || sharedModel === void 0 ? void 0 : sharedModel.cells) || typeof sharedModel.insertCell !== 'function')
        return;
    const existingLength = Number.isFinite((_b = sharedModel._ycells) === null || _b === void 0 ? void 0 : _b.length)
        ? sharedModel._ycells.length
        : sharedModel.cells.length;
    sharedModel.transact(() => {
        if (!append && existingLength)
            sharedModel.deleteCellRange(0, existingLength);
        const insertionIndex = append ? existingLength : 0;
        if (cells.length)
            sharedModel.insertCells(insertionIndex, cells);
    });
    void (panel === null || panel === void 0 ? void 0 : panel.context.save());
}
function writeWorkflowCells(panel, request, workflow, decisionPoint, includeDecisionPoint) {
    const cells = [
        { cell_type: 'markdown', source: `## AI-first ML workflow\n\nGlobal prompt: ${request}`, metadata: { aif: { role: 'global-supervisor', kind: 'global' } } }
    ];
    const specs = [];
    const minimalCellSurface = workflow.length === 1 && !includeDecisionPoint;
    workflow.forEach(cell => {
        const spec = cellAgentSpec(cell, cell.id);
        specs.push(spec);
        if (!minimalCellSurface) {
            cells.push({
                cell_type: 'markdown',
                source: `### ${cell.title}\n\n**Cell specialist:** ${spec.agent_role}\n\n${cell.purpose}\n\nReports to: ${spec.reports_to}`,
                metadata: { aif: { ...spec, kind: 'cell-header' } }
            });
        }
        cells.push({ cell_type: 'code', source: cell.code, metadata: { aif: spec } });
    });
    if (minimalCellSurface)
        cells.splice(0, 1);
    if (includeDecisionPoint) {
        cells.push({
            cell_type: 'markdown',
            source: `### Decision point: ${decisionPoint.title}\n\n${decisionPoint.description}\n\nReports to: global-supervisor`,
            metadata: { aif: { kind: 'decision-point', role: 'global-supervisor' } }
        });
    }
    // A supervisory turn is additive. The notebook remains the user's notebook:
    // existing cells, outputs, and edits are never replaced by a later prompt.
    writeCells(panel, cells, true);
    return specs;
}
function removeGeneratedNotebookCells(panel) {
    var _a, _b;
    const sharedModel = (_a = panel === null || panel === void 0 ? void 0 : panel.content.model) === null || _a === void 0 ? void 0 : _a.sharedModel;
    const widgets = (((_b = panel === null || panel === void 0 ? void 0 : panel.content) === null || _b === void 0 ? void 0 : _b.widgets) || []);
    if (!(sharedModel === null || sharedModel === void 0 ? void 0 : sharedModel.deleteCellRange) || !widgets.length)
        return;
    const generatedIndices = widgets
        .map((widget, index) => {
        var _a;
        const metadata = (_a = widget === null || widget === void 0 ? void 0 : widget.model) === null || _a === void 0 ? void 0 : _a.metadata;
        const value = typeof (metadata === null || metadata === void 0 ? void 0 : metadata.get) === 'function' ? metadata.get('aif') : metadata === null || metadata === void 0 ? void 0 : metadata.aif;
        return value && typeof value === 'object' && (value.id || value.kind || value.role) ? index : -1;
    })
        .filter(index => index >= 0);
    if (!generatedIndices.length)
        return;
    sharedModel.transact(() => {
        generatedIndices.reverse().forEach(index => sharedModel.deleteCellRange(index, index + 1));
    });
    void (panel === null || panel === void 0 ? void 0 : panel.context.save());
}
function writeNextWorkflowCell(panel, cell, firstCell) {
    if (firstCell)
        removeGeneratedNotebookCells(panel);
    const spec = cellAgentSpec(cell, cell.id);
    writeCells(panel, [{ cell_type: 'code', source: cell.code, metadata: { aif: spec } }], true);
    return spec;
}
function writeBranchCells(panel, branches) {
    const cells = [];
    const specs = [];
    branches.forEach((branch, index) => {
        var _a;
        cells.push({
            cell_type: 'markdown',
            source: `### Branch ${index + 1} · ${branch.label}\n\n**Reports to:** global-supervisor\n\n${branch.hypothesis}`,
            metadata: { aif: { branch: branch.label, kind: 'branch-header' } }
        });
        const branchCells = ((_a = branch.cells) === null || _a === void 0 ? void 0 : _a.length) ? branch.cells : [{ title: branch.label, purpose: branch.hypothesis, code: branch.code }];
        branchCells.forEach((cell, cellIndex) => {
            const spec = cellAgentSpec(cell, `${branch.label.toLowerCase().replace(/\s+/g, '-')}-${cellIndex + 1}`);
            specs.push(spec);
            cells.push({
                cell_type: 'markdown',
                source: `**${cell.title}**\n\n**Cell specialist:** ${spec.agent_role}\n\n${cell.purpose}\n\nReports to: ${spec.reports_to}`,
                metadata: { aif: { branch: branch.label, kind: 'branch-cell-header' } }
            });
            cells.push({ cell_type: 'code', source: cell.code, metadata: { aif: { ...spec, branch: branch.label, kind: 'branch-code' } } });
        });
    });
    writeCells(panel, cells, true);
    return specs;
}
async function respondWithNotebookKernel(panel, spec, question) {
    const kernel = await notebookKernel(panel, 'cell agent');
    const code = scopedKernelCode([
        'import json',
        'from jupyter_ai_first.providers import build_provider',
        `response = build_provider().respond_to_cell(role=${JSON.stringify(spec.agent_role)}, title=${JSON.stringify(spec.title)}, purpose=${JSON.stringify(spec.purpose)}, inputs=${JSON.stringify(spec.inputs)}, outputs=${JSON.stringify(spec.outputs)}, question=${JSON.stringify(question)})`,
        'print(json.dumps({"response": response}))'
    ]);
    let output = '';
    let kernelError = '';
    const future = kernel.requestExecute({ code, store_history: false });
    future.onIOPub = (message) => {
        var _a, _b, _c, _d, _e, _f, _g, _h;
        if (((_a = message.header) === null || _a === void 0 ? void 0 : _a.msg_type) === 'stream')
            output += ((_b = message.content) === null || _b === void 0 ? void 0 : _b.text) || '';
        if (((_c = message.header) === null || _c === void 0 ? void 0 : _c.msg_type) === 'execute_result')
            output += ((_e = (_d = message.content) === null || _d === void 0 ? void 0 : _d.data) === null || _e === void 0 ? void 0 : _e['text/plain']) || '';
        if (((_f = message.header) === null || _f === void 0 ? void 0 : _f.msg_type) === 'error')
            kernelError = `${((_g = message.content) === null || _g === void 0 ? void 0 : _g.ename) || 'Kernel error'}: ${((_h = message.content) === null || _h === void 0 ? void 0 : _h.evalue) || ''}`;
    };
    try {
        await Promise.race([
            future.done,
            new Promise((_resolve, reject) => window.setTimeout(() => reject(new Error('Cell agent timed out')), MODEL_TIMEOUT_MS))
        ]);
        if (kernelError)
            throw new Error(kernelError);
        const payload = parseKernelJson(output, 'The cell agent');
        if (!payload.response)
            throw new Error('The live cell agent returned no response');
        return String(payload.response);
    }
    catch (error) {
        throw new Error(kernelError || (error instanceof Error ? error.message : 'The live cell agent did not return a response'));
    }
}
// Calls planner_review as one expression with no history, so planner work
// leaves no helper names or execution counts in the user's notebook.
async function callPlannerReview(panel, entryPoint, request, purpose, timeoutMs, moduleName = 'planner_review') {
    const kernel = await notebookKernel(panel, purpose);
    const code = `__import__('jupyter_ai_first.${moduleName}', fromlist=['_']).${entryPoint}(${JSON.stringify(JSON.stringify(request))})`;
    let output = '';
    let kernelError = '';
    const future = kernel.requestExecute({ code, store_history: false });
    future.onIOPub = (message) => {
        var _a, _b, _c, _d, _e;
        if (((_a = message.header) === null || _a === void 0 ? void 0 : _a.msg_type) === 'stream')
            output += ((_b = message.content) === null || _b === void 0 ? void 0 : _b.text) || '';
        if (((_c = message.header) === null || _c === void 0 ? void 0 : _c.msg_type) === 'error')
            kernelError = `${((_d = message.content) === null || _d === void 0 ? void 0 : _d.ename) || 'Kernel error'}: ${((_e = message.content) === null || _e === void 0 ? void 0 : _e.evalue) || ''}`;
    };
    await Promise.race([
        future.done,
        new Promise((_resolve, reject) => window.setTimeout(() => reject(new Error(`The ${purpose} timed out`)), timeoutMs))
    ]);
    if (kernelError)
        throw new Error(kernelError);
    return parseKernelJson(output, `The ${purpose}`);
}
function isVersionedCell(model) {
    const metadata = model === null || model === void 0 ? void 0 : model.metadata;
    const value = typeof (metadata === null || metadata === void 0 ? void 0 : metadata.get) === 'function' ? metadata.get('aif') : metadata === null || metadata === void 0 ? void 0 : metadata.aif;
    return Boolean(value && typeof value === 'object' && value.id && !value.branch);
}
function downstreamCellsAfter(panel, cellModel) {
    var _a;
    const widgets = (((_a = panel === null || panel === void 0 ? void 0 : panel.content) === null || _a === void 0 ? void 0 : _a.widgets) || []);
    const codeModels = widgets.map(widget => widget === null || widget === void 0 ? void 0 : widget.model).filter(model => (model === null || model === void 0 ? void 0 : model.type) === 'code');
    const position = codeModels.indexOf(cellModel);
    if (position < 0)
        return [];
    return codeModels.slice(position + 1).map((model, offset) => {
        var _a, _b;
        const metadata = model.metadata;
        const value = typeof (metadata === null || metadata === void 0 ? void 0 : metadata.get) === 'function' ? metadata.get('aif') : metadata === null || metadata === void 0 ? void 0 : metadata.aif;
        const number = position + offset + 2;
        return {
            id: value && typeof value === 'object' && value.id ? String(value.id) : `cell-${number}`,
            title: value && typeof value === 'object' && value.title ? String(value.title) : `Notebook cell ${number}`,
            code: String(((_b = (_a = model.sharedModel) === null || _a === void 0 ? void 0 : _a.getSource) === null || _b === void 0 ? void 0 : _b.call(_a)) || ''),
            managed: isVersionedCell(model)
        };
    });
}
function assessRevisionWithNotebookKernel(panel, spec, currentCode, revision, downstream, cellManaged) {
    return callPlannerReview(panel, 'assess_revision_in_notebook', {
        cell: {
            id: spec.id, title: spec.title, purpose: spec.purpose, code: currentCode,
            agent_role: spec.agent_role, inputs: spec.inputs, outputs: spec.outputs, reports_to: spec.reports_to
        },
        current_code: currentCode,
        candidate_code: revision.code,
        summary: revision.summary,
        downstream,
        cell_managed: cellManaged
    }, 'planner reassessment', MODEL_TIMEOUT_MS);
}
function comparableBranches(branches) {
    return branches.map((branch, index) => {
        var _a;
        return ({
            id: `branch-${index + 1}`,
            label: branch.label,
            hypothesis: branch.hypothesis,
            cells: (((_a = branch.cells) === null || _a === void 0 ? void 0 : _a.length) ? branch.cells : [{ title: branch.label, purpose: branch.hypothesis, code: branch.code }]).map((cell, cellIndex) => ({
                id: `${index + 1}-${cellIndex + 1}`,
                title: cell.title,
                purpose: cell.purpose,
                code: cell.code,
                depends_on: cellIndex ? [`${index + 1}-${cellIndex}`] : [],
                inputs: cell.inputs || [],
                outputs: cell.outputs || []
            }))
        });
    });
}
const COMPARISON_STATE_LABELS = {
    same: 'SAME',
    different: 'DIFFERENT',
    unknown: 'NOT COMPARABLE',
    unavailable: 'NOT AVAILABLE',
    only_left: 'LEFT ONLY',
    only_right: 'RIGHT ONLY'
};
// Side-by-side view of two branches: code first, then real outputs after an
// explicit run in isolated kernels. Nothing here writes to the notebook.
function buildBranchComparison(panel, branches, names, onActivity, onChoose, onResults, extras = {}) {
    var _a, _b;
    const unwritten = (branch) => { var _a; return ((_a = extras.unwritten) === null || _a === void 0 ? void 0 : _a.call(extras, branch)) || []; };
    const node = html('div', 'aif-compare-view');
    const toolbar = html('div', 'aif-compare-toolbar');
    const picker = (selected, label) => {
        const select = document.createElement('select');
        select.className = 'aif-compare-select';
        select.setAttribute('aria-label', label);
        branches.forEach((branch, index) => {
            const option = document.createElement('option');
            option.value = String(index);
            option.textContent = branch.label;
            option.selected = index === selected;
            select.append(option);
        });
        return select;
    };
    const leftPicker = picker(0, 'Left workflow');
    const rightPicker = picker(Math.min(1, branches.length - 1), 'Right workflow');
    const run = html('button', 'aif-branch-run', 'RUN SIDE BY SIDE');
    run.type = 'button';
    const runStatus = html('span', 'aif-branch-run-status', 'Runs on copies of notebook values in temporary kernels.');
    if (branches.length > 2)
        toolbar.append(leftPicker, html('span', 'aif-compare-vs', 'vs'), rightPicker);
    toolbar.append(run, runStatus);
    const columns = html('div', 'aif-compare-columns');
    const results = html('div', 'aif-compare-results');
    node.append(toolbar, columns, results);
    let comparison = (_b = (_a = extras.previous) === null || _a === void 0 ? void 0 : _a.comparison) !== null && _b !== void 0 ? _b : null;
    const selected = () => [branches[Number(leftPicker.value)], branches[Number(rightPicker.value)]];
    const toWrite = () => {
        const [left, right] = selected();
        return (left.id === right.id ? [left] : [left, right]).filter(branch => unwritten(branch).length);
    };
    // One button: it writes any missing code first, and says so.
    const runLabel = () => {
        const pending = toWrite();
        return pending.length ? `WRITE ${pending.map(branch => branch.id).join(' + ')} & RUN SIDE BY SIDE` : 'RUN SIDE BY SIDE';
    };
    // The last cell of a workflow that sets a value, so a differing row points at its step.
    const madeIn = (branch, name) => { var _a; return ((_a = [...branch.cells].reverse().find(cell => namesMade(String(cell.code), cell.outputs || []).has(name))) === null || _a === void 0 ? void 0 : _a.title) || ''; };
    // True when both workflows run exactly the same cells up to the one that makes `name`.
    const sameCodeUpTo = (a, b, name) => {
        const upTo = (branch) => {
            const cells = branch.cells.map(cell => String(cell.code));
            for (let index = cells.length - 1; index >= 0; index -= 1) {
                if (namesMade(cells[index], branch.cells[index].outputs || []).has(name))
                    return cells.slice(0, index + 1);
            }
            return null;
        };
        const left = upTo(a);
        const right = upTo(b);
        return left !== null && right !== null && JSON.stringify(left) === JSON.stringify(right);
    };
    const renderResults = () => {
        results.replaceChildren();
        if (!comparison)
            return;
        const [left, right] = selected();
        if (left.id === right.id) {
            results.append(html('div', 'aif-compare-note', 'Choose two different workflows to compare.'));
            return;
        }
        if (toWrite().length) {
            results.append(html('div', 'aif-compare-note', `${toWrite().map(branch => branch.id).join(' and ')} still ${toWrite().length === 1 ? 'has' : 'have'} steps without code. Click the button above to write them and run.`));
            return;
        }
        [left, right].forEach(branch => {
            const failed = comparison === null || comparison === void 0 ? void 0 : comparison.runs.find(item => item.id === branch.id && item.status !== 'ok');
            if (failed)
                results.append(html('div', 'aif-compare-error', `${branch.label} did not finish: ${failed.error || 'unknown error'}`));
        });
        const rows = comparison.comparisons[`${left.id}|${right.id}`] || [];
        const leftRun = comparison.runs.find(item => item.id === left.id);
        const rightRun = comparison.runs.find(item => item.id === right.id);
        const printed = (leftRun === null || leftRun === void 0 ? void 0 : leftRun.printed) != null || (rightRun === null || rightRun === void 0 ? void 0 : rightRun.printed) != null;
        if (!rows.length && !printed) {
            results.append(html('div', 'aif-compare-note', 'These workflows produced no comparable named values.'));
            return;
        }
        const table = document.createElement('table');
        table.className = 'aif-compare-table';
        const head = document.createElement('tr');
        ['Output', left.label, right.label, 'Result'].forEach(title => head.append(html('th', '', title)));
        table.append(head);
        rows.forEach(row => {
            const tr = document.createElement('tr');
            const value = (output) => {
                const cell = html('td', '');
                cell.append(html('pre', 'aif-compare-value', output ? output.summary : '—'));
                return cell;
            };
            const state = html('td', '');
            state.append(html('span', `aif-compare-state aif-compare-state-${row.state}`, COMPARISON_STATE_LABELS[row.state]));
            const nameCell = html('td', 'aif-compare-name', row.name);
            const makers = [madeIn(left, row.name), madeIn(right, row.name)];
            const madeText = makers[0] === makers[1] ? makers[0] : makers.map((title, index) => `${title || '—'} (${[left, right][index].id})`).join(' · ');
            if (madeText)
                nameCell.append(html('div', 'aif-compare-made-in', `made in ${madeText}`));
            if (row.state === 'different' && sameCodeUpTo(left, right, row.name)) {
                // Identical code up to here but different values: the result changes from run to run.
                nameCell.append(html('div', 'aif-compare-made-in aif-compare-nondeterministic', 'same code in both: likely randomness (set a seed)'));
            }
            tr.append(nameCell, value(row.left), value(row.right), state);
            table.append(tr);
        });
        if (printed) {
            // What the user's own ending cells printed after each branch; shown first.
            const both = (leftRun === null || leftRun === void 0 ? void 0 : leftRun.status) === 'ok' && (rightRun === null || rightRun === void 0 ? void 0 : rightRun.status) === 'ok';
            const state = !both ? 'unavailable' : (leftRun === null || leftRun === void 0 ? void 0 : leftRun.printed) === (rightRun === null || rightRun === void 0 ? void 0 : rightRun.printed) ? 'same' : 'different';
            const tr = document.createElement('tr');
            tr.className = 'aif-compare-printed';
            const value = (text) => {
                const cell = html('td', '');
                cell.append(html('pre', 'aif-compare-value', text || (text === '' ? '(printed nothing)' : '—')));
                return cell;
            };
            const stateCell = html('td', '');
            stateCell.append(html('span', `aif-compare-state aif-compare-state-${state}`, COMPARISON_STATE_LABELS[state]));
            tr.append(html('td', 'aif-compare-name', 'printed by your cells'), value(leftRun === null || leftRun === void 0 ? void 0 : leftRun.printed), value(rightRun === null || rightRun === void 0 ? void 0 : rightRun.printed), stateCell);
            head.after(tr);
        }
        results.append(table);
    };
    const renderColumns = () => {
        const texts = selected().map(branch => {
            var _a, _b, _c;
            return [
                (_b = (_a = extras.columnCode) === null || _a === void 0 ? void 0 : _a.call(extras, branch)) !== null && _b !== void 0 ? _b : branch.cells.map(cell => `# ${cell.title}\n${cell.code}`).join('\n\n'),
                ...(((_c = extras.ending) === null || _c === void 0 ? void 0 : _c.length) ? [`# ── Your own cells ──\n${extras.ending.join('\n\n')}`] : [])
            ].join('\n\n');
        });
        // Lines that differ between the two workflows are highlighted.
        const differing = selected()[0].id === selected()[1].id ? [new Set(), new Set()] : differingLines(texts[0], texts[1]);
        columns.replaceChildren(...selected().map((branch, side) => {
            const column = html('article', 'aif-compare-column');
            const code = html('pre', 'aif-compare-code');
            texts[side].split('\n').forEach((line, index) => {
                code.append(html('span', differing[side].has(index) ? 'aif-compare-line aif-compare-line-diff' : 'aif-compare-line', line || ' '), '\n');
            });
            column.append(html('strong', 'aif-compare-title', branch.label), html('p', 'aif-compare-hypothesis', branch.hypothesis), code);
            if (onChoose) {
                const choose = html('button', 'aif-compare-choose', `USE “${branch.label}”`);
                choose.type = 'button';
                choose.addEventListener('click', () => onChoose(branch));
                column.append(choose);
            }
            return column;
        }));
        run.textContent = runLabel();
        renderResults();
    };
    leftPicker.addEventListener('change', renderColumns);
    rightPicker.addEventListener('change', renderColumns);
    run.addEventListener('click', async () => {
        var _a, _b, _c, _d;
        run.disabled = true;
        leftPicker.disabled = rightPicker.disabled = true;
        try {
            for (const branch of toWrite()) {
                run.textContent = `WRITING ${branch.id}…`;
                const written = await ((_a = extras.write) === null || _a === void 0 ? void 0 : _a.call(extras, branch, message => { runStatus.textContent = message; }));
                if (!written || typeof written === 'string') {
                    runStatus.textContent = `Not run: ${written || 'the missing code could not be written'}. The notebook is unchanged.`;
                    onActivity(runStatus.textContent);
                    return;
                }
                branches[branches.indexOf(branch)] = written;
                renderColumns();
            }
            run.textContent = 'RUNNING…';
            runStatus.textContent = ((_c = (_b = panel === null || panel === void 0 ? void 0 : panel.sessionContext.session) === null || _b === void 0 ? void 0 : _b.kernel) === null || _c === void 0 ? void 0 : _c.status) === 'busy'
                ? 'Waiting for the running cell to finish, then the workflows run…'
                : 'Each workflow is running in its own temporary kernel…';
            onActivity('Compare: running the workflows side by side.');
            // Only branches with all their code can run.
            const runnable = branches.filter(branch => !unwritten(branch).length);
            comparison = await callPlannerReview(panel, 'compare_branches_in_notebook', { branches: runnable, names, ending: extras.ending || [] }, 'workflow comparison', 120000);
            const finished = comparison.runs.filter(item => item.status === 'ok').length;
            runStatus.textContent = `${finished} of ${comparison.runs.length} workflows finished.`;
            onActivity(`Compare: ${runStatus.textContent}`);
            (_d = extras.onCompared) === null || _d === void 0 ? void 0 : _d.call(extras, comparison);
            renderResults();
            const [left, right] = selected();
            onResults === null || onResults === void 0 ? void 0 : onResults(comparison.comparisons[`${left.id}|${right.id}`] || []);
        }
        catch (error) {
            comparison = null;
            results.replaceChildren();
            runStatus.textContent = `Comparison unavailable; the notebook is unchanged${error instanceof Error ? `: ${error.message}` : '.'}`;
            onActivity(runStatus.textContent);
        }
        finally {
            run.disabled = false;
            leftPicker.disabled = rightPicker.disabled = false;
            run.textContent = runLabel();
        }
    });
    renderColumns();
    if (extras.previous) {
        const minutes = Math.round((Date.now() - extras.previous.at) / 60000);
        runStatus.textContent = `Results from ${minutes < 1 ? 'less than a minute' : `${minutes} minute${minutes === 1 ? '' : 's'}`} ago; the code has not changed since. Run again to refresh.`;
    }
    return node;
}
function decorateNotebookCells(panel, specs, onActivity, onPlannerReview, onRevisionApplied) {
    var _a;
    const notebook = panel === null || panel === void 0 ? void 0 : panel.content.node;
    if (!notebook)
        return;
    const codeCells = Array.from(notebook.querySelectorAll('.jp-CodeCell'));
    const codeWidgets = (((_a = panel === null || panel === void 0 ? void 0 : panel.content) === null || _a === void 0 ? void 0 : _a.widgets) || [])
        .filter((widget) => { var _a; return ((_a = widget === null || widget === void 0 ? void 0 : widget.model) === null || _a === void 0 ? void 0 : _a.type) === 'code'; });
    const metadataFor = (index) => {
        var _a, _b;
        const metadata = (_b = (_a = codeWidgets[index]) === null || _a === void 0 ? void 0 : _a.model) === null || _b === void 0 ? void 0 : _b.metadata;
        const value = typeof (metadata === null || metadata === void 0 ? void 0 : metadata.get) === 'function' ? metadata.get('aif') : metadata === null || metadata === void 0 ? void 0 : metadata.aif;
        if (!value || typeof value !== 'object' || !value.agent_role)
            return undefined;
        return cellAgentSpec({
            title: String(value.title || `Notebook cell ${index + 1}`),
            purpose: String(value.purpose || 'Ask about this cell in its current notebook context.'),
            agent_role: String(value.agent_role),
            inputs: Array.isArray(value.inputs) ? value.inputs.map(String) : [],
            outputs: Array.isArray(value.outputs) ? value.outputs.map(String) : []
        }, String(value.id || `cell-companion-${index + 1}`));
    };
    codeCells.forEach((cell, index) => {
        var _a;
        var _b;
        // Metadata is the source of truth for generated cells. Cells authored by
        // the notebook user receive the same generic companion, but are never
        // mislabeled with a specialist from a different generated sequence.
        const spec = metadataFor(index) || genericCellAgentSpec(`cell-companion-${index + 1}`, index);
        // A plan revision can change a cell's contract, so its companion is rebuilt.
        const signature = JSON.stringify(spec);
        const existingBar = cell.querySelector('.aif-cell-agent-bar');
        if (existingBar && (!metadataFor(index) || cell.dataset.aifSpec === signature || !cell.dataset.aifSpec)) {
            (_b = cell.dataset).aifSpec || (_b.aifSpec = signature);
            return;
        }
        existingBar === null || existingBar === void 0 ? void 0 : existingBar.remove();
        cell.classList.remove('aif-cell-agent-open');
        cell.dataset.aifSpec = signature;
        const codeModel = (_a = codeWidgets[index]) === null || _a === void 0 ? void 0 : _a.model;
        const priorCellIds = codeWidgets.slice(0, index).map((widget, priorIndex) => {
            var _a;
            const metadata = (_a = widget === null || widget === void 0 ? void 0 : widget.model) === null || _a === void 0 ? void 0 : _a.metadata;
            const value = typeof (metadata === null || metadata === void 0 ? void 0 : metadata.get) === 'function' ? metadata.get('aif') : metadata === null || metadata === void 0 ? void 0 : metadata.aif;
            return value && typeof value === 'object' && value.id ? String(value.id) : `cell-${priorIndex + 1}`;
        });
        cell.classList.add('aif-agent-cell');
        const bar = html('div', 'aif-cell-agent-bar');
        const toggle = html('button', 'aif-cell-agent-toggle', 'ASK LLM ABOUT CELL');
        toggle.type = 'button';
        toggle.setAttribute('aria-label', `Ask ${spec.agent_role} about this cell`);
        const header = html('div', 'aif-cell-agent-header');
        const state = html('span', 'aif-cell-agent-state', 'HANDING OFF');
        header.append(html('span', 'aif-cell-agent-kicker', 'CELL AGENT'), html('strong', 'aif-cell-agent-role', spec.agent_role), state);
        const contract = html('div', 'aif-cell-agent-contract', `Inputs: ${spec.inputs.join(', ') || 'not specified'}  →  Outputs: ${spec.outputs.join(', ') || 'cell result'}  ·  Reports to: ${spec.reports_to}`);
        const controls = html('div', 'aif-cell-agent-controls');
        const question = document.createElement('input');
        question.className = 'aif-cell-agent-input';
        question.placeholder = 'Ask or refine this cell…';
        question.setAttribute('aria-label', `Ask ${spec.agent_role}`);
        const ask = html('button', 'aif-cell-agent-ask', 'ASK AGENT');
        ask.type = 'button';
        const refine = html('button', 'aif-cell-agent-refine', 'REFINE CELL');
        refine.type = 'button';
        const response = html('div', 'aif-cell-agent-response');
        response.hidden = true;
        const agentPanel = html('div', 'aif-cell-agent-panel');
        agentPanel.hidden = true;
        const revision = html('div', 'aif-cell-agent-revision');
        revision.hidden = true;
        const revisionSummary = html('div', 'aif-cell-agent-revision-summary');
        const revisionPreview = html('pre', 'aif-cell-agent-revision-preview');
        const revisionControls = html('div', 'aif-cell-agent-revision-controls');
        const applyRevision = html('button', 'aif-cell-agent-apply', 'APPLY REVISION');
        const discardRevision = html('button', 'aif-cell-agent-discard', 'DISCARD');
        applyRevision.type = 'button';
        discardRevision.type = 'button';
        revisionControls.append(applyRevision, discardRevision);
        revision.append(revisionSummary, revisionPreview, revisionControls);
        const clarify = buildClarificationBlock();
        let pendingRevision = null;
        let closePlannerReview = null;
        const cellSource = () => { var _a, _b; return ((_b = (_a = codeModel === null || codeModel === void 0 ? void 0 : codeModel.sharedModel) === null || _a === void 0 ? void 0 : _a.getSource) === null || _b === void 0 ? void 0 : _b.call(_a)) || ''; };
        const leavePlannerReview = () => {
            closePlannerReview === null || closePlannerReview === void 0 ? void 0 : closePlannerReview();
            closePlannerReview = null;
            applyRevision.hidden = false;
        };
        const dropStaleRevision = () => {
            leavePlannerReview();
            pendingRevision = null;
            revision.hidden = true;
            response.hidden = false;
            response.textContent = 'This cell changed after the revision was proposed, so the revision was not applied. Refine again to get a new one.';
            state.textContent = 'READY';
            onActivity(`${spec.agent_role} → High-level planner: stale revision dropped for ${spec.title}`);
        };
        const commitRevision = (code) => {
            codeModel.sharedModel.setSource(code);
            void (panel === null || panel === void 0 ? void 0 : panel.context.save());
            markApplied();
        };
        const markApplied = () => {
            response.hidden = false;
            response.textContent = 'Revision applied to this native Jupyter cell. Run it and any affected later cells to verify the result.';
            revision.hidden = true;
            state.textContent = 'APPLIED';
            onActivity(`${spec.agent_role} → High-level planner: approved revision applied to ${spec.title}`);
            pendingRevision = null;
        };
        // An answer never edits code. This turns it into a normal reviewed revision,
        // so a change to later results still goes through the planner.
        let lastAnswer = null;
        const reviseFromAnswer = html('button', 'aif-cell-agent-revise-answer', 'REVISE CELL FROM THIS ANSWER');
        reviseFromAnswer.type = 'button';
        reviseFromAnswer.hidden = true;
        const askQuestion = async () => {
            const text = question.value.trim() || `Explain what ${spec.title.toLowerCase()} is doing.`;
            state.textContent = 'THINKING';
            ask.disabled = true;
            agentPanel.hidden = false;
            toggle.textContent = 'HIDE CELL AGENT';
            response.hidden = false;
            response.textContent = `${spec.agent_role} is thinking…`;
            lastAnswer = null;
            reviseFromAnswer.hidden = true;
            onActivity(`High-level planner ↔ ${spec.agent_role}: ${text}`);
            try {
                const answer = await respondWithNotebookKernel(panel, spec, text);
                response.textContent = answer;
                lastAnswer = { question: text, answer };
                reviseFromAnswer.hidden = false;
                state.textContent = 'REPORTED';
                onActivity(`${spec.agent_role} → High-level planner: report received from ${spec.title}`);
            }
            catch (error) {
                response.textContent = `Cell agent unavailable. No answer returned${error instanceof Error ? `: ${error.message}` : '.'}`;
                state.textContent = 'UNAVAILABLE';
                onActivity(`${spec.agent_role} → High-level planner: no response was returned for ${spec.title}`);
            }
            finally {
                ask.disabled = false;
            }
        };
        // `answered` is set only for the second request, after the user picks an
        // option: it carries the original instruction so the input box can change.
        const refineCell = async (answered) => {
            var _a, _b;
            const text = (answered === null || answered === void 0 ? void 0 : answered.request) || question.value.trim() || 'Improve this cell while preserving its purpose, inputs, outputs, and notebook-native behavior.';
            const currentCode = ((_b = (_a = codeModel === null || codeModel === void 0 ? void 0 : codeModel.sharedModel) === null || _a === void 0 ? void 0 : _a.getSource) === null || _b === void 0 ? void 0 : _b.call(_a)) || '';
            if (!currentCode.trim()) {
                response.hidden = false;
                response.textContent = 'This native cell has no code to refine yet.';
                state.textContent = 'READY';
                return;
            }
            state.textContent = 'THINKING';
            ask.disabled = true;
            refine.disabled = true;
            agentPanel.hidden = false;
            toggle.textContent = 'HIDE CELL AGENT';
            response.hidden = false;
            response.textContent = `${spec.agent_role} is reviewing this cell…`;
            revision.hidden = true;
            leavePlannerReview();
            clarify.hide();
            onActivity(answered
                ? `High-level planner ↔ ${spec.agent_role}: user answered "${answered.answer}" for ${spec.title}`
                : `High-level planner ↔ ${spec.agent_role}: review requested for ${spec.title}`);
            try {
                const result = await refineCellWithNotebookKernel(panel, text, spec, currentCode, priorCellIds, answered && { question: answered.question, answer: answered.answer });
                if (result.kind === 'clarification') {
                    pendingRevision = null;
                    clarify.show(result.question, result.options, answer => void refineCell({ request: text, question: result.question, answer }));
                    response.textContent = 'The agent needs one decision before revising. The native cell is unchanged.';
                    state.textContent = 'QUESTION';
                    onActivity(`${spec.agent_role} → High-level planner: clarifying question asked in ${spec.title}`);
                    return;
                }
                // Fail closed: if reassessment errors, the catch below shows no APPLY.
                const review = await assessRevisionWithNotebookKernel(panel, spec, currentCode, result, downstreamCellsAfter(panel, codeModel), isVersionedCell(codeModel));
                pendingRevision = { code: result.code, summary: result.summary, baseCode: currentCode, request: text };
                revisionSummary.textContent = review.requires_review ? `${result.summary} ${review.reason}` : result.summary;
                revisionPreview.textContent = pendingRevision.code;
                applyRevision.textContent = review.requires_review ? 'REVIEW IN PLANNER' : 'APPLY REVISION';
                revision.hidden = false;
                response.textContent = review.requires_review
                    ? 'This revision can change later cells. Review the dependencies in the planner, then apply it in this workflow or try it in a new one. The native cell is unchanged until you choose.'
                    : 'Revision proposed. Review the code below; the native cell is unchanged until you apply it.';
                state.textContent = 'REVIEW';
                onActivity(`${spec.agent_role} → High-level planner: revision ready for ${review.requires_review ? 'planner reassessment' : 'approval'} in ${spec.title}`);
            }
            catch (error) {
                pendingRevision = null;
                response.textContent = `Cell revision unavailable. The current cell is unchanged${error instanceof Error ? `: ${error.message}` : '.'}`;
                state.textContent = 'UNAVAILABLE';
                onActivity(`${spec.agent_role} → High-level planner: revision was not returned for ${spec.title}`);
            }
            finally {
                ask.disabled = false;
                refine.disabled = false;
            }
        };
        applyRevision.addEventListener('click', async () => {
            var _a;
            const candidate = pendingRevision;
            if (!candidate || !((_a = codeModel === null || codeModel === void 0 ? void 0 : codeModel.sharedModel) === null || _a === void 0 ? void 0 : _a.setSource))
                return;
            if (cellSource() !== candidate.baseCode) {
                dropStaleRevision();
                return;
            }
            applyRevision.disabled = true;
            try {
                // Re-check at click time: later cells may have changed since the proposal.
                const review = await assessRevisionWithNotebookKernel(panel, spec, candidate.baseCode, candidate, downstreamCellsAfter(panel, codeModel), isVersionedCell(codeModel));
                if (pendingRevision !== candidate)
                    return;
                if (cellSource() !== candidate.baseCode) {
                    dropStaleRevision();
                    return;
                }
                if (!review.requires_review) {
                    // Saved as a new variant of the step (the store writes the cell);
                    // a cell outside the plan just gets the code.
                    await onRevisionApplied({ stepId: spec.id, title: spec.title, code: candidate.code, request: candidate.request }, () => commitRevision(candidate.code));
                    if (pendingRevision === candidate)
                        markApplied();
                    return;
                }
                applyRevision.hidden = true;
                state.textContent = 'IN PLANNER';
                response.textContent = 'The planner is reviewing this revision. The native cell is unchanged until you choose a branch there.';
                onActivity(`${spec.agent_role} → High-level planner: downstream impact sent for reassessment from ${spec.title}`);
                closePlannerReview = onPlannerReview({
                    title: spec.title,
                    cellId: spec.id,
                    request: candidate.request,
                    review,
                    finalize: choice => {
                        if (pendingRevision !== candidate)
                            return false;
                        if (cellSource() !== candidate.baseCode) {
                            dropStaleRevision();
                            return false;
                        }
                        closePlannerReview = null;
                        applyRevision.hidden = false;
                        if (choice === 'revision') {
                            commitRevision(candidate.code);
                        }
                        else if (choice === 'branch') {
                            // The stories store writes this cell and its downstream updates together.
                            pendingRevision = null;
                            revision.hidden = true;
                            response.textContent = 'Trying this revision in a new workflow. Run the cells to verify its results.';
                            state.textContent = 'NEW WORKFLOW';
                            onActivity(`High-level planner → ${spec.agent_role}: new workflow requested from ${spec.title}`);
                        }
                        else {
                            pendingRevision = null;
                            revision.hidden = true;
                            response.textContent = 'The planner kept the current cell. The revision was discarded.';
                            state.textContent = 'READY';
                            onActivity(`High-level planner → ${spec.agent_role}: current cell kept for ${spec.title}`);
                        }
                        return true;
                    },
                    onCancelled: () => {
                        closePlannerReview = null;
                        applyRevision.hidden = false;
                        if (pendingRevision !== candidate)
                            return;
                        state.textContent = 'REVIEW';
                        response.textContent = 'Planner review closed. The native cell is unchanged; reopen the review or discard the revision.';
                    }
                });
            }
            catch (error) {
                response.hidden = false;
                response.textContent = `Could not reassess this revision, so it was not applied${error instanceof Error ? `: ${error.message}` : '.'}`;
            }
            finally {
                applyRevision.disabled = false;
            }
        });
        discardRevision.addEventListener('click', () => {
            leavePlannerReview();
            pendingRevision = null;
            revision.hidden = true;
            response.hidden = false;
            response.textContent = 'Revision discarded. The current cell remains unchanged.';
            state.textContent = 'READY';
            onActivity(`${spec.agent_role} → High-level planner: proposed revision discarded for ${spec.title}`);
        });
        reviseFromAnswer.addEventListener('click', () => {
            if (!lastAnswer)
                return;
            question.value = `${lastAnswer.question}\n\nApply this guidance to the cell: ${lastAnswer.answer.slice(0, 1200)}`;
            reviseFromAnswer.hidden = true;
            void refineCell();
        });
        ask.addEventListener('click', () => void askQuestion());
        refine.addEventListener('click', () => void refineCell());
        question.addEventListener('keydown', event => {
            if (event.key === 'Enter') {
                event.preventDefault();
                void askQuestion();
            }
        });
        controls.append(question, ask, refine);
        agentPanel.append(header, contract, controls, response, reviseFromAnswer, clarify.node, revision);
        bar.append(toggle, agentPanel);
        // Anchor the companion to the cell root. Anchoring it to the input
        // wrapper makes the control inherit editor-specific geometry and can
        // leave it visually hanging between the input and output regions.
        cell.classList.add('aif-cell-agent-anchor');
        // Keep the companion first in the cell DOM so its open state can re-enter
        // normal flow above the editor/output instead of floating between cells.
        cell.prepend(bar);
        toggle.addEventListener('click', event => {
            event.stopPropagation();
            agentPanel.hidden = !agentPanel.hidden;
            cell.classList.toggle('aif-cell-agent-open', !agentPanel.hidden);
            toggle.textContent = agentPanel.hidden ? 'ASK LLM ABOUT CELL' : 'HIDE CELL AGENT';
            if (!agentPanel.hidden)
                question.focus();
        });
        window.setTimeout(() => {
            if (state.textContent === 'HANDING OFF') {
                state.textContent = 'READY';
            }
        }, 500 + index * 120);
    });
}
function markNativeBranchCells(panel) {
    var _a;
    const notebook = panel === null || panel === void 0 ? void 0 : panel.content.node;
    if (!notebook)
        return;
    const widgets = (((_a = panel === null || panel === void 0 ? void 0 : panel.content) === null || _a === void 0 ? void 0 : _a.widgets) || []);
    const domCells = Array.from(notebook.querySelectorAll('.jp-Cell'));
    widgets.forEach((widget, index) => {
        var _a;
        const cellNode = (widget === null || widget === void 0 ? void 0 : widget.node) || domCells[index];
        if (!cellNode)
            return;
        const metadata = (_a = widget === null || widget === void 0 ? void 0 : widget.model) === null || _a === void 0 ? void 0 : _a.metadata;
        const value = typeof (metadata === null || metadata === void 0 ? void 0 : metadata.get) === 'function' ? metadata.get('aif') : metadata === null || metadata === void 0 ? void 0 : metadata.aif;
        const text = cellNode.textContent || '';
        const branchCell = Boolean(value && typeof value === 'object' && value.branch)
            || /Branch\s+\d+\s+·/i.test(text);
        if (branchCell)
            cellNode.classList.add('aif-branch-native-cell');
    });
}
function buildPromptCard(input, send) {
    const card = html('div', 'aif-prompt-card');
    const copy = html('div', 'aif-prompt-copy');
    copy.append(html('div', 'aif-eyebrow', 'GLOBAL PROMPT'), input);
    card.append(copy, send);
    return card;
}
function createPrompt(panel, hostNode) {
    var _a, _b;
    const shell = html('section', 'aif-global-prompt');
    shell.setAttribute('aria-label', 'AI-first notebook global prompt');
    // The prompt lives inside the notebook's node. The notebook's keydown handler
    // (_ensureFocus) moves focus to the active cell on every key press, so the
    // prompt could not be typed into once cells existed. Keep these events here.
    ['keydown', 'mousedown', 'focusin'].forEach(type => shell.addEventListener(type, event => event.stopPropagation()));
    const topbar = html('div', 'aif-topbar');
    const status = html('span', 'aif-kernel-status');
    status.append(html('span', 'aif-status-dot'), html('span', 'aif-status-text', 'Idle'));
    topbar.append(html('strong', 'aif-brand', 'Jupyter'), html('span', 'aif-notebook-name', (panel === null || panel === void 0 ? void 0 : panel.context.path.split('/').pop()) || EXPERIMENT_NOTEBOOK), html('span', 'aif-supervisor', 'High-level planner'), status);
    const content = html('div', 'aif-prompt-content');
    const stateLabel = html('div', 'aif-state-label', '01 · Global prompt');
    const input = document.createElement('input');
    input.className = 'aif-prompt-input';
    input.placeholder = 'What would you like to understand?';
    input.setAttribute('aria-label', 'What would you like to understand?');
    const send = document.createElement('button');
    send.className = 'aif-send';
    send.textContent = 'SEND';
    const promptCard = buildPromptCard(input, send);
    // The first question is asked here. Once a plan exists the planner tab takes
    // over and this box goes away (see syncPromptBox).
    content.append(stateLabel, promptCard);
    const empty = html('div', 'aif-empty-state', 'The notebook is ready for a question.');
    const thinking = html('div', 'aif-thinking-card');
    const thinkingCopy = html('div', 'aif-thinking-copy');
    thinkingCopy.append(html('strong', '', 'Thinking about the notebook…'), html('span', '', 'No cells have been created yet.'));
    thinking.append(html('span', 'aif-thinking-dot'), thinkingCopy, html('span', 'aif-stage-status', 'WORKING'));
    thinking.hidden = true;
    const activity = html('div', 'aif-supervisor-activity');
    activity.hidden = true;
    const acknowledgements = html('div', 'aif-agent-acknowledgements');
    acknowledgements.hidden = true;
    const planCard = html('article', 'aif-supervisor-plan');
    planCard.hidden = true;
    const planTitle = html('strong', 'aif-supervisor-plan-title');
    const planSteps = html('ol', 'aif-supervisor-plan-steps');
    const confirmPlan = html('button', 'aif-confirm-plan', 'CREATE NEXT CELL');
    planCard.append(planTitle, planSteps, confirmPlan);
    const workflow = html('div', 'aif-workflow');
    workflow.hidden = true;
    const decision = html('div', 'aif-decision-point');
    const decisionCopy = html('div', 'aif-decision-copy');
    decisionCopy.append(html('span', 'aif-cell-label', 'DECISION POINT'), html('strong', '', ''), html('span', 'aif-cell-meta', ''));
    const compare = html('button', 'aif-compare', 'COMPARE EXPERIMENTS');
    decision.append(decisionCopy, compare);
    decision.hidden = true;
    const branches = html('div', 'aif-branches');
    branches.hidden = true;
    const annotation = html('div', 'aif-annotation');
    annotation.append(html('strong', '', 'Start with one question'), html('span', '', 'The notebook opens with a single global prompt and no competing controls.'));
    annotation.hidden = true;
    content.append(empty, thinking, activity, acknowledgements, planCard, workflow, decision, branches, annotation);
    shell.append(topbar, content);
    const notebook = hostNode || (panel === null || panel === void 0 ? void 0 : panel.content.node);
    if (!notebook)
        throw new Error('Notebook host node is not available');
    notebook.classList.add('aif-notebook-host', 'aif-awaiting-prompt');
    notebook.style.position = 'relative';
    notebook.prepend(shell);
    // Planner surfaces sit on the panel, outside Jupyter's windowed cell scroller,
    // so they keep their own scrolling and do not move with the notebook.
    const plannerHost = (panel === null || panel === void 0 ? void 0 : panel.node) || notebook;
    // Planner pages start below the toolbar and the navigation bar.
    const toolbarHeight = () => {
        if (!panel)
            return 0;
        const bottom = panel.contentHeader.isVisible ? panel.contentHeader.node.getBoundingClientRect().bottom : panel.toolbar.node.getBoundingClientRect().bottom;
        return Math.max(0, bottom - panel.node.getBoundingClientRect().top);
    };
    const impactWorkspace = createImpactWorkspace(plannerHost, {
        suggest: request => callPlannerReview(panel, 'suggest_downstream_cell_in_notebook', request, 'downstream suggestion', MODEL_TIMEOUT_MS),
        top: toolbarHeight
    });
    const comparePage = createComparePage(plannerHost, toolbarHeight);
    // These are populated only by a successful live supervisory response. An
    // unavailable model must never turn into an invented workflow or branch.
    let proposedBranches = [];
    let proposedWorkflow = [];
    let proposedDecisionPoint = { title: '', description: '', action: '' };
    let showDecisionPoint = false;
    let comparisonRequested = false;
    let activeCellIndex = 0;
    let activeAgentSpecs = [];
    let stage = 'prompt';
    let pendingRequest = '';
    let cancelActiveReview = null;
    let activePlan = { request: '', title: '', steps: [] };
    let creatingFullPlan = false;
    const setActivity = (message) => {
        activity.hidden = false;
        activity.textContent = message;
    };
    // One review at a time: opening another returns the earlier cell to REVIEW.
    const openPlannerReview = (handoff) => {
        cancelActiveReview === null || cancelActiveReview === void 0 ? void 0 : cancelActiveReview();
        let closePage = () => undefined;
        const close = () => {
            if (cancelActiveReview !== cancel)
                return;
            cancelActiveReview = null;
            closePage();
            syncNav();
        };
        const cancel = () => {
            close();
            handoff.onCancelled();
        };
        cancelActiveReview = cancel;
        const { review } = handoff;
        const label = variantNameFrom(handoff.request, `Revised ${handoff.title}`);
        const changedDuringReview = `${handoff.title} changed during review, so nothing was applied.`;
        closePage = impactWorkspace.open({ title: handoff.title, request: handoff.request, review }, {
            onBack: cancel,
            onContinue: () => {
                const base = versions.snapshot();
                const applied = handoff.finalize('revision');
                close();
                setActivity(applied ? `Revision applied as a new variant of ${handoff.title}. Use the Run button in the navigation bar to run the cells marked NEEDS RUN.` : `${changedDuringReview}`);
                if (applied)
                    void versions.applyCells(base, versions.snapshot(), label, 'review', true);
            },
            onBranch: async (updates) => {
                const base = versions.snapshot();
                const latest = new Map(base.cells.map(cell => [cell.key, cell.code]));
                const stale = review.graph.nodes.some(node => node.id in updates && latest.get(node.id) !== node.code);
                if (stale)
                    return 'A later cell changed during this review. Suggest downstream cells again.';
                const candidate = versions.withCellCodes(base, { ...updates, [handoff.cellId]: review.candidate_code });
                if (!handoff.finalize('branch')) {
                    close();
                    setActivity(`${changedDuringReview}`);
                    return null;
                }
                close();
                const count = Object.keys(updates).length;
                const before = versions.location();
                const failedCopy = await versions.saveAsNew();
                if (failedCopy) {
                    setActivity(`A new workflow could not be saved, so nothing was applied: ${failedCopy}`);
                    return null;
                }
                const created = await versions.applyCells(base, candidate, `${label}${count ? ` + ${count} downstream update${count === 1 ? '' : 's'}` : ''}`, 'review', true);
                setActivity(created ? `Now on ${versions.location()}, a copy of ${before} with this revision. ${before} stays as it was. Use the Run button in the navigation bar to verify it.` : 'The revision was not applied, and the notebook cells were left unchanged.');
                return null;
            }
        });
        syncNav();
        return close;
    };
    const renderAcknowledgements = (entries) => {
        acknowledgements.replaceChildren();
        entries.forEach(entry => {
            const item = html('span', 'aif-agent-acknowledgement');
            item.append(html('strong', '', entry.label), html('span', '', entry.status));
            acknowledgements.append(item);
        });
        acknowledgements.hidden = entries.length === 0;
    };
    const revealNativeNotebook = (specs) => {
        activeAgentSpecs = specs;
        window.setTimeout(() => {
            notebook.classList.remove('aif-awaiting-prompt');
            notebook.classList.add('aif-native-notebook');
            decorateNotebookCells(panel, activeAgentSpecs, setActivity, openPlannerReview, saveRevisionAsVariant);
        }, 900);
    };
    // A moved, pasted or new cell is drawn afresh without its "Ask LLM about cell"
    // bar; add bars again once the cell list settles (cells that have one keep it).
    let redecorateTimer = 0;
    (_a = panel === null || panel === void 0 ? void 0 : panel.content.model) === null || _a === void 0 ? void 0 : _a.cells.changed.connect(() => {
        window.clearTimeout(redecorateTimer);
        redecorateTimer = window.setTimeout(() => {
            if (notebook.classList.contains('aif-native-notebook')) {
                decorateNotebookCells(panel, activeAgentSpecs, setActivity, openPlannerReview, saveRevisionAsVariant);
            }
        }, 300);
    });
    const syncPromptBox = () => {
        const asking = !activePlan.steps.length && !planWorkspace.isOpen();
        stateLabel.hidden = !asking;
        promptCard.hidden = !asking;
        empty.hidden = !asking || stage !== 'prompt';
    };
    const setStage = (nextStage) => {
        stage = nextStage;
        shell.dataset.stage = nextStage;
        notebook.classList.toggle('aif-branch-tree-active', nextStage === 'branches');
        empty.hidden = true;
        thinking.hidden = nextStage !== 'thinking';
        workflow.hidden = !['workflow', 'branches'].includes(nextStage);
        decision.hidden = !showDecisionPoint || !['workflow', 'branches'].includes(nextStage);
        syncPromptBox();
        branches.hidden = nextStage !== 'branches';
        stateLabel.textContent = nextStage === 'prompt'
            ? '01 · Global prompt'
            : nextStage === 'thinking'
                ? '02 · Agent thinking'
                : nextStage === 'conversation'
                    ? '02 · Planner conversation'
                    : nextStage === 'plan'
                        ? '02 · Plan review'
                        : nextStage === 'workflow'
                            ? '03 · Sequential workflow'
                            : '04 · Branches visible';
        status.querySelector('.aif-status-text').textContent = nextStage === 'thinking' ? 'Busy' : 'Idle';
        // The global prompt is persistent notebook chrome. It is disabled only
        // while the supervisor is actively thinking or awaiting plan approval;
        // after materialization the user can continue the conversation and append
        // another reviewable sequence without losing the current notebook.
        const canSubmit = ['prompt', 'conversation', 'workflow', 'branches'].includes(nextStage);
        send.textContent = canSubmit ? 'SEND' : 'RECEIVED';
        send.disabled = !canSubmit;
        input.disabled = !canSubmit;
        // The card is no longer shown: approving creates every cell, and a cell that
        // failed is retried with BUILD Wn in the Steps panel.
        planCard.hidden = true;
        if (nextStage === 'workflow') {
            const nextCell = proposedWorkflow[activeCellIndex];
            confirmPlan.textContent = nextCell ? 'CREATE NEXT CELL' : 'SEQUENCE COMPLETE';
            confirmPlan.disabled = !nextCell;
        }
        if (nextStage === 'branches')
            window.setTimeout(() => markNativeBranchCells(panel), 100);
        syncNav();
    };
    const renderBranches = () => {
        branches.replaceChildren();
        branches.append(html('div', 'aif-branches-heading', 'PARALLEL IMPLEMENTATIONS · DECISION TREE'));
        const grid = html('div', 'aif-branch-grid');
        const root = html('div', 'aif-branch-tree-root');
        root.append(html('span', 'aif-branch-tree-root-kicker', 'SHARED INPUT'), html('strong', 'aif-branch-tree-root-title', 'Decision point · independent experiment lanes'), html('span', 'aif-branch-tree-root-meta', `One notebook context → ${proposedBranches.length} branch kernels`));
        grid.append(root);
        const laneGrid = html('div', 'aif-branch-tree-branches');
        laneGrid.style.setProperty('--branch-count', String(Math.max(1, proposedBranches.length)));
        proposedBranches.forEach((branch, index) => {
            var _a;
            const card = html('article', 'aif-branch-tree-lane');
            const branchLabel = index < 26 ? String.fromCharCode(65 + index) : String(index + 1);
            const cardHeader = html('div', 'aif-branch-tree-lane-header');
            cardHeader.append(html('span', 'aif-branch-label', `BRANCH ${branchLabel}`), html('span', 'aif-branch-kernel', `● KERNEL · BRANCH ${branchLabel}`), html('span', 'aif-branch-state', 'READY'));
            card.style.animationDelay = `${index * 90}ms`;
            const cellStack = html('div', 'aif-branch-tree-row');
            const branchCells = ((_a = branch.cells) === null || _a === void 0 ? void 0 : _a.length) ? branch.cells : [{ title: branch.label, purpose: branch.hypothesis, code: branch.code }];
            branchCells.forEach((branchCell, cellIndex) => {
                const cell = html('article', 'aif-branch-tree-node');
                cell.dataset.branch = branch.label;
                cell.dataset.cell = String(cellIndex + 1);
                const kernel = html('span', 'aif-branch-node-kernel', '●');
                kernel.title = `Kernel · branch ${branchLabel}`;
                const nodeBody = html('div', 'aif-branch-node-body');
                const cellHeader = html('div', 'aif-branch-notebook-cell-header');
                cellHeader.append(html('span', 'aif-branch-cell-number', `CELL ${String(cellIndex + 1).padStart(2, '0')}`), html('span', 'aif-branch-cell-status', 'READY'));
                const cellCode = document.createElement('pre');
                cellCode.className = 'aif-branch-cell-code';
                cellCode.textContent = branchCell.code;
                const cellAgent = html('button', 'aif-branch-cell-agent', 'ASK LLM ABOUT CELL');
                cellAgent.type = 'button';
                const cellResponse = html('div', 'aif-branch-cell-response');
                cellResponse.hidden = true;
                const spec = cellAgentSpec(branchCell, `${branchLabel.toLowerCase()}-${cellIndex + 1}`);
                cellAgent.addEventListener('click', async () => {
                    cellAgent.disabled = true;
                    cellResponse.hidden = false;
                    cellResponse.textContent = `${spec.agent_role} is thinking…`;
                    try {
                        cellResponse.textContent = await respondWithNotebookKernel(panel, spec, `Explain ${spec.title.toLowerCase()} in this branch.`);
                    }
                    catch (error) {
                        cellResponse.textContent = `Cell agent unavailable. No answer returned${error instanceof Error ? `: ${error.message}` : '.'}`;
                    }
                    finally {
                        cellAgent.disabled = false;
                    }
                });
                nodeBody.append(cellHeader, html('strong', 'aif-branch-cell-title', branchCell.title), html('p', 'aif-branch-cell-purpose', branchCell.purpose), cellCode, cellAgent, cellResponse);
                cell.append(kernel, nodeBody);
                cellStack.append(cell);
            });
            card.append(cardHeader, html('strong', 'aif-branch-title', branch.label), html('p', 'aif-branch-hypothesis', branch.hypothesis), cellStack);
            laneGrid.append(card);
        });
        grid.append(laneGrid);
        branches.append(grid, html('div', 'aif-result-row', 'Result comparison  ·  shared input  →  independent outcomes'), buildBranchComparison(panel, comparableBranches(proposedBranches), [], setActivity));
    };
    const renderWorkflow = () => {
        decision.querySelector('strong').textContent = proposedDecisionPoint.title;
        decision.querySelector('.aif-cell-meta').textContent = proposedDecisionPoint.description;
        compare.textContent = proposedDecisionPoint.action;
        workflow.replaceChildren(html('div', 'aif-workflow-heading', 'SEQUENTIAL NOTEBOOK WORKFLOW'));
        proposedWorkflow.slice(0, activeCellIndex).forEach((cell, index) => {
            const card = html('article', 'aif-workflow-cell');
            const header = html('div', 'aif-workflow-cell-header');
            header.append(html('span', 'aif-workflow-number', `CELL ${String(index + 1).padStart(2, '0')}`), html('span', 'aif-workflow-state', 'SEQUENTIAL'));
            const code = html('code', 'aif-workflow-code', cell.code.split('\n').slice(0, 3).join('\n'));
            card.style.animationDelay = `${index * 120}ms`;
            card.append(header, html('span', 'aif-agent-role', cell.agent_role || 'Notebook specialist'), html('strong', 'aif-workflow-title', cell.title), html('p', 'aif-workflow-purpose', cell.purpose), code);
            workflow.append(card);
        });
    };
    const materializeNextCell = async () => {
        const cell = proposedWorkflow[activeCellIndex];
        if (!cell) {
            showDecisionPoint = comparisonRequested;
            setStage('workflow');
            return;
        }
        setStage('thinking');
        setActivity(`High-level planner → ${cell.agent_role || 'notebook specialist'}: assigning the next cell.`);
        await new Promise(resolve => window.setTimeout(resolve, 700));
        let generatedCell;
        try {
            setActivity(`${cell.agent_role || 'Notebook specialist'} → High-level planner: generating cell ${activeCellIndex + 1}.`);
            generatedCell = await generateCellWithNotebookKernel(panel, pendingRequest, cell, proposedWorkflow.slice(0, activeCellIndex).map(previous => previous.id));
        }
        catch (error) {
            setStage('workflow');
            setActivity(`Cell agent unavailable. No cell was created${error instanceof Error ? `: ${error.message}` : '.'}`);
            return;
        }
        proposedWorkflow[activeCellIndex] = generatedCell;
        const spec = writeNextWorkflowCell(panel, generatedCell, activeCellIndex === 0);
        activeAgentSpecs = [...activeAgentSpecs, spec];
        activeCellIndex += 1;
        renderAcknowledgements([
            { label: 'High-level planner', status: 'RECEIVED' },
            { label: 'Notebook controller', status: 'ROUTED' },
            ...proposedWorkflow.map((candidate, index) => ({
                label: candidate.agent_role || 'Notebook specialist',
                status: index < activeCellIndex ? 'RESPONDED' : 'QUEUED'
            }))
        ]);
        showDecisionPoint = comparisonRequested && activeCellIndex >= proposedWorkflow.length;
        renderWorkflow();
        setStage('workflow');
        setActivity(activeCellIndex >= proposedWorkflow.length
            ? `${spec.agent_role} → High-level planner: ${spec.title} is ready. Review or run the cell before comparing experiments.`
            : `${spec.agent_role} → High-level planner: ${spec.title} is ready. Review or run it, then create the next cell when ready.`);
        planTitle.textContent = activeCellIndex < proposedWorkflow.length
            ? `Next cell: ${proposedWorkflow[activeCellIndex].title}`
            : 'Sequential workflow ready for review';
        planSteps.replaceChildren();
        if (activeCellIndex < proposedWorkflow.length) {
            planSteps.append(html('li', '', `Use the outputs from “${cell.title}” as notebook context.`), html('li', '', `Review and approve “${proposedWorkflow[activeCellIndex].title}” as the next cell.`), html('li', '', 'No later cells will be created until you approve this one.'));
        }
        else {
            planSteps.append(html('li', '', 'The proposed sequential cells are now present one at a time.'), html('li', '', 'Run, edit, or ask a cell companion about each cell before continuing.'), html('li', '', comparisonRequested ? 'The explicit experiment decision point is now available.' : 'No experiment branches were created.'));
        }
        revealNativeNotebook(activeAgentSpecs);
        // Creating a planned cell is not a decision; it joins the current checkpoint.
        if (!creatingFullPlan)
            void versions.sync('Created a cell');
    };
    // Writes the cells a not-built workflow is missing, in step order. A failure
    // keeps what was written so far; Build again retries the rest.
    const buildWorkflow = async () => {
        const state = versions.stepState();
        // What this build is for; nothing is written if another workflow or variant is current when it ends.
        const storyId = state.active;
        if (!storyId)
            return;
        const variants = { ...state.picks };
        const codes = {};
        for (const [index, step] of activePlan.steps.entries()) {
            const info = state.steps[step.id];
            const variant = info === null || info === void 0 ? void 0 : info.variants[state.picks[step.id]];
            if (!info || !variant || variant.has_code)
                continue;
            const approach = info.order.length > 1 ? `${variant.name}: ${variant.description}` : undefined;
            setActivity(`Writing ${step.title} for ${versions.location()}. A local model can take a minute or more.`);
            try {
                const cell = await generateCellWithNotebookKernel(panel, pendingRequest || activePlan.request, { ...step, code: '', approach }, activePlan.steps.slice(0, index).map(item => item.id));
                codes[step.id] = cell.code;
            }
            catch (error) {
                setActivity(`Stopped at ${step.title}: ${error instanceof Error ? error.message : 'the cell agent failed'}. Cells already written are kept; click Build again to retry.`);
                break;
            }
        }
        // A step whose code is saved but whose cell was deleted needs no model call:
        // the checkout after writeMissing puts its cell back.
        const statuses = stepStatuses();
        const restored = activePlan.steps.filter(step => {
            var _a, _b;
            return statuses[step.id] === 'missing' && !(step.id in codes)
                && ((_b = (_a = state.steps[step.id]) === null || _a === void 0 ? void 0 : _a.variants[state.picks[step.id]]) === null || _b === void 0 ? void 0 : _b.has_code);
        }).length;
        const written = Object.keys(codes).length;
        if (!written && !restored)
            return;
        const failed = await versions.writeMissing(codes, storyId, variants);
        if (failed)
            return;
        const total = written + restored;
        setActivity(`${versions.location()}: ${written ? 'wrote' : 'put back'} ${total} cell${total === 1 ? '' : 's'}. Run them to see its results.`);
    };
    const refreshPlanCard = () => {
        const next = proposedWorkflow[activeCellIndex];
        if (!next)
            planCard.hidden = true;
        planTitle.textContent = next ? `Next cell: ${next.title}` : 'Sequential workflow ready for review';
        planSteps.replaceChildren(html('li', '', next ? `Review and approve “${next.title}” as the next cell.` : 'All planned cells are in this workflow.'), html('li', '', 'Rerun cells after switching workflows to rebuild variables and outputs.'));
    };
    // Rebuilds planner state from a saved version; the notebook is already updated.
    const restoreVersionState = (version) => {
        planWorkspace.hide();
        pendingRequest = version.plan.request;
        activePlan = { ...version.plan, steps: version.plan.steps.map(step => ({ ...step })) };
        const cellsByKey = new Map(version.cells.map(cell => [cell.key, cell]));
        proposedWorkflow = activePlan.steps.map(step => { var _a, _b; return ({ ...step, code: (_b = (_a = cellsByKey.get(step.id)) === null || _a === void 0 ? void 0 : _a.code) !== null && _b !== void 0 ? _b : step.code }); });
        proposedDecisionPoint = version.plan.decision_point || { title: '', description: '', action: '' };
        proposedBranches = [];
        comparisonRequested = isExplicitComparisonRequest(pendingRequest);
        let built = 0;
        while (built < proposedWorkflow.length && cellsByKey.has(proposedWorkflow[built].id))
            built += 1;
        activeCellIndex = built;
        showDecisionPoint = comparisonRequested && proposedWorkflow.length > 0 && built >= proposedWorkflow.length;
        activeAgentSpecs = version.cells.map(cell => cellAgentSpec({
            title: cell.title,
            purpose: String(cell.aif.purpose || 'Ask about this cell in its current notebook context.'),
            agent_role: cell.aif.agent_role ? String(cell.aif.agent_role) : undefined,
            inputs: Array.isArray(cell.aif.inputs) ? cell.aif.inputs.map(String) : [],
            outputs: Array.isArray(cell.aif.outputs) ? cell.aif.outputs.map(String) : []
        }, cell.key));
        if (proposedWorkflow.length && built === 0) {
            setStage('plan');
            planWorkspace.open(pendingRequest, {
                title: version.plan.title || 'Saved plan',
                summary: `Opened the saved plan of ${versions.location()}. Changes here update this workflow.`,
                steps: activePlan.steps,
                decisions: activePlan.decisions,
                decision_point: proposedDecisionPoint,
                provider: 'saved',
                model: '',
                live: false,
                context: [],
                source_label: `SAVED · ${versions.location()}`
            }, toolbarHeight());
            return;
        }
        renderWorkflow();
        refreshPlanCard();
        setStage('workflow');
        revealNativeNotebook(activeAgentSpecs);
    };
    const materializeApprovedPlan = async (steps, mode, decisionPoint, choice) => {
        proposedWorkflow = steps;
        activePlan = { ...activePlan, steps, decision_point: decisionPoint };
        // The old plan's cells were saved before drafting; the approved plan becomes the workflow(s) now.
        await versions.startPlan(choice);
        proposedDecisionPoint = decisionPoint;
        // Branch code is generated only if the user reaches the decision point.
        proposedBranches = [];
        comparisonRequested = isExplicitComparisonRequest(pendingRequest);
        showDecisionPoint = false;
        activeCellIndex = 0;
        activeAgentSpecs = [];
        renderAcknowledgements([
            { label: 'High-level planner', status: 'RECEIVED' },
            { label: 'Notebook controller', status: 'ROUTED' },
            ...steps.map(step => ({ label: step.agent_role || 'Notebook specialist', status: 'QUEUED' }))
        ]);
        setActivity(`High-level planner → notebook: plan approved in ${mode === 'full' ? 'full plan' : 'next step'} mode.`);
        creatingFullPlan = mode === 'full';
        try {
            await materializeNextCell();
            while (mode === 'full' && activeCellIndex > 0 && activeCellIndex < proposedWorkflow.length) {
                const before = activeCellIndex;
                await materializeNextCell();
                // A failed cell keeps its place and leaves CREATE NEXT CELL as the retry.
                if (activeCellIndex === before)
                    break;
            }
        }
        finally {
            creatingFullPlan = false;
        }
        if (mode === 'full' && activeCellIndex > 0) {
            await versions.sync('Created cells');
        }
    };
    let navTimer;
    const queueNavSync = () => {
        window.clearTimeout(navTimer);
        navTimer = window.setTimeout(() => syncNav(), 120);
    };
    if (panel)
        kernelWaitNotices.set(panel, purpose => setActivity(`Waiting for the running cell to finish, then the ${purpose} goes ahead…`));
    const versions = createStoryManager({
        panel: panel,
        call: request => callPlannerReview(panel, 'stories_operation_in_notebook', request, 'workflow change', MODEL_TIMEOUT_MS, 'stories'),
        getPlan: () => ({ ...activePlan, steps: activePlan.steps.map(step => ({ ...step })) }),
        onActivity: setActivity,
        beforeCheckout: () => cancelActiveReview === null || cancelActiveReview === void 0 ? void 0 : cancelActiveReview(),
        onCheckedOut: version => restoreVersionState(version),
        onHistoryChange: queueNavSync
    });
    // Writes new code first, so a model failure leaves the notebook untouched.
    const applyApprovedRevision = async (revision, newBranch) => {
        try {
            const before = versions.snapshot();
            const effects = await callPlannerReview(panel, 'plan_effects_in_notebook', {
                before: activePlan.steps,
                after: revision.steps,
                cell_keys: before.cells.map(cell => cell.key)
            }, 'plan effects', 15000, 'plan_session');
            if (JSON.stringify(effects) !== JSON.stringify(revision.effects))
                return 'The notebook cells changed after this proposal. Ask for the change again.';
            const steps = revision.steps.map(step => ({ ...step }));
            const written = new Map();
            for (const id of effects.generate) {
                const index = steps.findIndex(step => step.id === id);
                const generated = await generateCellWithNotebookKernel(panel, `${activePlan.request}\nRequested plan change: ${revision.instruction}`, { ...steps[index], code: '' }, steps.slice(0, index).map(step => step.id));
                written.set(id, generated.code);
                steps[index] = { ...steps[index], code: generated.code };
            }
            const base = versions.snapshot();
            if (JSON.stringify(base.cells.map(cell => cell.key)) !== JSON.stringify(before.cells.map(cell => cell.key))) {
                return 'The notebook cells changed while the new code was being written. Ask for the change again.';
            }
            const existing = new Map(base.cells.map(cell => [cell.key, cell]));
            const planned = new Set(activePlan.steps.map(step => step.id));
            const cells = [];
            steps.forEach((step, index) => {
                var _a;
                const current = existing.get(step.id);
                const code = (_a = written.get(step.id)) !== null && _a !== void 0 ? _a : current === null || current === void 0 ? void 0 : current.code;
                if (code === undefined)
                    return;
                steps[index] = { ...step, code };
                cells.push({ key: step.id, title: step.title, code, aif: { ...cellAgentSpec(step, step.id) }, output: written.has(step.id) ? '' : (current === null || current === void 0 ? void 0 : current.output) || '' });
            });
            // Extra generated cells outside this plan are not the revision's to remove.
            cells.push(...base.cells.filter(cell => !planned.has(cell.key) && !cells.some(item => item.key === cell.key)));
            const candidate = { plan: { ...activePlan, steps, decisions: activePlan.decisions }, cells };
            const label = `Plan revision: ${revision.summary}`.slice(0, 90);
            if (newBranch && await versions.saveAsNew())
                return 'A new workflow could not be saved, so the plan was not changed.';
            const applied = await versions.applyCells(base, candidate, label, 'review', true);
            if (!applied)
                return 'The plan change could not be saved.';
            // Later steps written for code this change replaced now show ⚠ in the Steps panel;
            // say so here, since the planner page does not show that panel.
            const number = (id) => {
                const index = steps.findIndex(step => step.id === id);
                return index < 0 ? id : `${'①②③④⑤⑥⑦⑧⑨⑩'[index] || `(${index + 1})`} ${steps[index].title}`;
            };
            const warned = Object.entries(versions.stepState().warningSources).flatMap(([stepId, sources]) => sources.filter(source => written.has(source.upstream)).map(source => ({ step: number(stepId), upstream: number(source.upstream) })));
            const hint = adaptHint(warned);
            const note = `Plan updated${newBranch ? ` in a new workflow (${versions.location()})` : ''}. ${written.size ? 'Use the Run button above to rebuild the results.' : 'No cell code changed.'}${hint ? ` ${hint}` : ''}`;
            setActivity(`${note}`);
            if (activeCellIndex > 0)
                planWorkspace.showOverview(activePlan.request, activePlan.title, activePlan.steps, overviewView(), toolbarHeight(), note);
            syncNav();
            return null;
        }
        catch (error) {
            return error instanceof Error ? error.message : 'The revision could not be applied.';
        }
    };
    const planWorkspace = createPlanWorkspace(plannerHost, (entryPoint, request, purpose, timeoutMs) => callPlannerReview(panel, entryPoint, request, purpose, timeoutMs, 'plan_session'), {
        onApprove: (steps, mode, decisionPoint, choice) => void materializeApprovedPlan(steps, mode, decisionPoint, choice),
        onCancel: () => {
            void versions.discardDraft();
            setStage(activeCellIndex > 0 ? 'workflow' : 'conversation');
            setActivity(activeCellIndex > 0 ? 'Back in the notebook. Open the high-level planner any time.' : 'Plan saved. No cells were created. Open the high-level planner to continue.');
        },
        onActivity: setActivity,
        onApplyApproved: applyApprovedRevision,
        onAsk: (text, fresh) => {
            if (fresh) {
                conversation = [];
                questionsAsked = 0;
            }
            return submit(text);
        },
        onPlanChange: (steps, label, decisions) => {
            activePlan = { ...activePlan, steps: steps.map(step => ({ ...step })), decisions: decisions.map(item => ({ ...item })) };
            void versions.sync(label);
        }
    });
    const nbPanel = panel;
    const runs = new Map();
    let runOrder = 0;
    let runningCells = false;
    const generatedCells = () => {
        var _a;
        const found = [];
        (((_a = nbPanel.content.model) === null || _a === void 0 ? void 0 : _a.sharedModel.cells) || []).forEach((cell) => {
            var _a;
            const aif = (_a = cell.getMetadata) === null || _a === void 0 ? void 0 : _a.call(cell, 'aif');
            if (cell.cell_type === 'code' && (aif === null || aif === void 0 ? void 0 : aif.id) && !aif.branch)
                found.push({ id: cell.getId(), stepId: String(aif.id), source: String(cell.getSource()) });
        });
        return found;
    };
    const stepStatuses = () => computeStepStatuses(activePlan.steps, generatedCells(), runs);
    const staleCellIds = () => {
        const statuses = stepStatuses();
        // Running a step cannot help while a step it uses (directly or further up) has no cell yet.
        const blocked = new Set();
        activePlan.steps.forEach(step => {
            if ((step.depends_on || []).some(id => statuses[id] === 'missing' || blocked.has(id)))
                blocked.add(step.id);
        });
        return new Set(generatedCells().filter(cell => statuses[cell.stepId] === 'stale' && !blocked.has(cell.stepId)).map(cell => cell.id));
    };
    // What "Run N cells that need it" runs: everything from the first cell that
    // is out of date to the end, as a top-to-bottom run would. A cell is out of
    // date if it is a step that needs a run, or one of the user's own cells below
    // a step that has not run since that step last ran (a cleanup cell between
    // steps, a final print). Steps that cannot run yet (an input step has no cell)
    // are left out.
    const runTargets = () => {
        var _a, _b, _c, _d;
        const ids = staleCellIds();
        const statuses = stepStatuses();
        const stepOf = new Map(generatedCells().map(cell => [cell.id, cell.stepId]));
        const widgets = nbPanel.content.widgets;
        const own = new Set(ownCellsFrom(nbPanel, 0));
        const firstStep = widgets.findIndex(widget => stepOf.has(widget.model.id));
        let lastStepRun = 0;
        let from = -1;
        for (let index = 0; index < widgets.length && from < 0; index += 1) {
            const id = widgets[index].model.id;
            if (stepOf.has(id)) {
                if (ids.has(id))
                    from = index;
                lastStepRun = Math.max(lastStepRun, (_b = (_a = runs.get(id)) === null || _a === void 0 ? void 0 : _a.order) !== null && _b !== void 0 ? _b : 0);
            }
            else if (own.has(widgets[index]) && firstStep >= 0 && index > firstStep && ((_d = (_c = runs.get(id)) === null || _c === void 0 ? void 0 : _c.order) !== null && _d !== void 0 ? _d : -1) < lastStepRun) {
                from = index;
            }
        }
        if (from < 0)
            return [];
        // Your own cells above step ① (imports, helpers) feed every step. When a
        // run is needed anyway, start at the first one that has not run in this
        // kernel, or changed since, as a top-to-bottom run would.
        const setupFirst = widgets.findIndex((widget, index) => {
            var _a;
            return index < (firstStep < 0 ? from : firstStep) && own.has(widget)
                && ((_a = runs.get(widget.model.id)) === null || _a === void 0 ? void 0 : _a.source) !== String(widget.model.sharedModel.getSource());
        });
        if (setupFirst >= 0 && setupFirst < from)
            from = setupFirst;
        return widgets.slice(from).filter(widget => {
            const stepId = stepOf.get(widget.model.id);
            if (stepId)
                return ids.has(widget.model.id) || statuses[stepId] !== 'stale';
            return own.has(widget);
        });
    };
    // The cells the button's label counted; a click runs exactly these.
    let shownTargets = [];
    // A cell AI revision becomes a new variant of its step, named from the
    // request, and is picked in the current workflow.
    const saveRevisionAsVariant = async (revision, writeToCell) => {
        if (!activePlan.steps.some(step => step.id === revision.stepId)) {
            writeToCell();
            return;
        }
        const name = variantNameFrom(revision.request, `${revision.title} (AI)`);
        const failed = await versions.addVariant(revision.stepId, revision.code, name, 'refine');
        if (failed) {
            writeToCell();
            void versions.sync(`Revised ${revision.title}`);
        }
        else {
            setActivity(`Saved “${name}” as a new variant of ${revision.title} in ${versions.location()}. Run the cell to see its result.`);
        }
    };
    const goToCell = (stepId) => {
        planWorkspace.hide();
        if (stage === 'plan')
            setStage('workflow');
        const index = nbPanel.content.widgets.findIndex(widget => {
            const aif = widget.model.getMetadata('aif');
            return widget.model.type === 'code' && (aif === null || aif === void 0 ? void 0 : aif.id) === stepId && !aif.branch;
        });
        if (index >= 0) {
            nbPanel.content.activeCellIndex = index;
            void nbPanel.content.scrollToCell(nbPanel.content.widgets[index]);
        }
        syncNav();
    };
    const overviewView = () => ({
        statuses: stepStatuses(),
        // The first step without a cell: unwritten, failed, or deleted by hand.
        nextTitle: stage === 'thinking' || creatingFullPlan ? null : (() => {
            var _a;
            const statuses = stepStatuses();
            return ((_a = activePlan.steps.find(step => statuses[step.id] === 'missing')) === null || _a === void 0 ? void 0 : _a.title) || null;
        })(),
        cellKeys: versions.snapshot().cells.map(cell => cell.key),
        onGoToCell: goToCell,
        // Same action as BUILD Wn in the Steps panel: write every missing cell.
        onCreateNext: () => {
            planWorkspace.hide();
            syncNav();
            void buildWorkflow();
        }
    });
    // Docked plan panel and cell headers link each generated cell to its step.
    const codeForStep = (stepId) => { var _a, _b; return (_b = (_a = versions.snapshot().cells.find(cell => cell.key === stepId)) === null || _a === void 0 ? void 0 : _a.code) !== null && _b !== void 0 ? _b : null; };
    const cellWidgetForStep = (stepId) => nbPanel.content.widgets.find(widget => {
        const aif = widget.model.getMetadata('aif');
        return widget.model.type === 'code' && (aif === null || aif === void 0 ? void 0 : aif.id) === stepId && !aif.branch;
    });
    // Runs the changed step and every planned step after it, in plan order.
    const rerunFrom = async (stepId) => {
        const start = activePlan.steps.findIndex(step => step.id === stepId);
        const targets = activePlan.steps.slice(Math.max(start, 0)).map(step => cellWidgetForStep(step.id)).filter(Boolean);
        if (!targets.length || runningCells)
            return;
        runningCells = true;
        syncNav();
        try {
            const finished = await NotebookActions.runCells(nbPanel.content, targets, nbPanel.sessionContext);
            setActivity(finished ? `Reran ${targets.length} cell${targets.length === 1 ? '' : 's'} from the changed step. Check their outputs.` : 'A cell failed, so the cells after it were not run. Use CHECK DOWNSTREAM to get suggested fixes.');
        }
        catch (error) {
            setActivity(`Cells could not be run: ${error instanceof Error ? error.message : 'unknown error'}`);
        }
        finally {
            runningCells = false;
            syncNav();
        }
    };
    // Opens the downstream review for an upstream alternative switch: "before" is
    // the code the downstream step was written for, "after" is the code in use now.
    const checkDownstream = async (_stepId, source) => {
        var _a;
        const upstream = activePlan.steps.find(step => step.id === source.upstream);
        const builtCode = (_a = versions.variantCode(source.upstream, source.built_id)) !== null && _a !== void 0 ? _a : undefined;
        const currentCode = codeForStep(source.upstream);
        const widget = cellWidgetForStep(source.upstream);
        if (!upstream || builtCode === undefined || currentCode === null || !widget) {
            setActivity(`The downstream review needs ${source.built}'s code, which is no longer available.`);
            return;
        }
        const spec = activeAgentSpecs.find(item => item.id === source.upstream) || cellAgentSpec(upstream, source.upstream);
        const summary = `${upstream.title} switched from ${source.built} to ${source.now}`;
        setActivity(`${summary}. Checking which later cells this affects…`);
        try {
            const review = await assessRevisionWithNotebookKernel(panel, spec, builtCode, { code: currentCode, summary }, downstreamCellsAfter(panel, widget.model), true);
            if (!review.requires_review) {
                setActivity(`No later cell reads what changed in ${upstream.title}. Rerun to confirm the outputs.`);
                return;
            }
            openPlannerReview({
                title: upstream.title,
                cellId: source.upstream,
                request: summary,
                review,
                // The switch already happened: continuing keeps it; keeping goes back.
                finalize: choice => {
                    if (choice === 'keep')
                        void versions.pick(source.upstream, source.built_id);
                    return true;
                },
                onCancelled: () => undefined
            });
        }
        catch (error) {
            setActivity(`Downstream review unavailable: ${error instanceof Error ? error.message : 'unknown error'}`);
        }
    };
    // The last comparison, reused when the compare page is reopened on exactly the same code.
    let lastComparison = null;
    // Compare whole workflows: the one you are on first, then the others in order.
    // A workflow the planner suggested but nobody built is included: Run writes
    // its missing steps first (saved into it, without switching to it).
    const compareWorkflows = () => {
        const state = versions.stepState();
        const ordered = [...state.stories].sort((a, b) => Number(b.id === state.active) - Number(a.id === state.active));
        const missingTitles = new Map();
        const columns = new Map();
        const between = cellsBetweenSteps(nbPanel);
        // Each of the user's cells between steps goes after the nearest step above it that this workflow has.
        const anchorOf = (cell, order) => { var _a; return (_a = cell.stepsAbove.find(id => order.includes(id))) !== null && _a !== void 0 ? _a : null; };
        const toBranch = (story) => {
            const { cells: stepCells, missing, order } = versions.workflowCells(story.id);
            const yours = (afterStep) => between
                .filter(cell => anchorOf(cell, order) === afterStep)
                .map(cell => ({ id: `your-cell-${cell.position}`, title: `Your cell ${cell.position}`, purpose: '', code: cell.code, inputs: [], outputs: [] }));
            const cells = [...yours(null), ...stepCells.flatMap(cell => [cell, ...yours(cell.id)])];
            const branch = {
                id: story.id,
                label: `${story.id} · ${story.name}`,
                hypothesis: story.pitch || story.path,
                cells: cells.map((cell, index) => ({ ...cell, depends_on: index ? [cells[index - 1].id] : [] }))
            };
            if (missing.length)
                missingTitles.set(branch, missing.map(item => String(item.contract.title)));
            const written = new Map(stepCells.map(cell => [cell.id, cell]));
            const unwrittenById = new Map(missing.map(item => [String(item.contract.id), String(item.contract.title)]));
            const show = (cell) => `# ${cell.title}\n${cell.code}`;
            columns.set(branch, [...yours(null).map(show), ...order.flatMap(stepId => {
                    const cell = written.get(stepId);
                    const step = cell ? show(cell) : `# ${unwrittenById.get(stepId) || stepId}\n# (no code yet: written when you click Run)`;
                    return [step, ...yours(stepId).map(show)];
                })].join('\n\n'));
            return branch;
        };
        const branches = ordered.map(toBranch).filter(branch => branch.cells.length || missingTitles.has(branch));
        const ending = sharedEndingCode(nbPanel);
        const notes = ['Each workflow runs from its first step in its own temporary kernel, using copies of any notebook values it needs. Your notebook\'s cells and variables are not changed. If a workflow has steps without code, Run first writes them into that workflow (you stay on the workflow you are on).'];
        if (between.length) {
            const which = between.map(cell => cell.position).join(', ');
            notes.push(`Your own ${between.length === 1 ? `cell ${which} runs` : `cells ${which} run`} where ${between.length === 1 ? 'it sits' : 'they sit'}: right after the step above, in every workflow.`);
        }
        if (ending.length)
            notes.push(`Your own ${ending.length === 1 ? 'cell' : `${ending.length} cells`} after the last step ${ending.length === 1 ? 'runs' : 'run'} at the end of each workflow; "printed by your cells" shows what ${ending.length === 1 ? 'it' : 'they'} printed.`);
        const write = async (branch, onProgress) => {
            const story = versions.stepState().stories.find(item => item.id === branch.id);
            if (!story)
                return `${branch.id} no longer exists`;
            const { missing, picks } = versions.workflowCells(branch.id);
            const codes = {};
            for (const [index, item] of missing.entries()) {
                onProgress(`Writing ${branch.id}: ${item.contract.title} (${index + 1} of ${missing.length}). A local model can take a minute or more.`);
                try {
                    const cell = await generateCellWithNotebookKernel(panel, pendingRequest || activePlan.request, { ...item.contract, code: '', approach: item.approach }, item.before);
                    codes[String(item.contract.id)] = cell.code;
                }
                catch (error) {
                    return `${item.contract.title} could not be written: ${error instanceof Error ? error.message : 'the cell agent failed'}`;
                }
            }
            const failed = await versions.writeInto(branch.id, codes, picks);
            if (failed)
                return failed;
            onProgress(`Wrote ${missing.length} step${missing.length === 1 ? '' : 's'} into ${branch.id}. Running…`);
            setActivity(`Wrote ${branch.id}'s missing code (you are still on ${versions.location()}).`);
            return toBranch(story);
        };
        const current = state.stories.find(story => story.id === state.active);
        const key = JSON.stringify([branches.map(branch => [branch.id, branch.cells.map(cell => cell.code), missingTitles.get(branch) || []]), ending]);
        const previous = (lastComparison === null || lastComparison === void 0 ? void 0 : lastComparison.key) === key ? { comparison: lastComparison.comparison, at: lastComparison.at } : undefined;
        const body = branches.length >= 2
            ? buildBranchComparison(panel, branches, [], setActivity, undefined, undefined, {
                ending, unwritten: branch => missingTitles.get(branch) || [], columnCode: branch => { var _a; return (_a = columns.get(branch)) !== null && _a !== void 0 ? _a : null; }, write, previous,
                // A comparison that wrote missing code changed the workflows, so it is keyed by the code it ran.
                onCompared: result => {
                    const ran = JSON.stringify([ordered.map(toBranch).filter(branch => branch.cells.length || missingTitles.has(branch)).map(branch => [branch.id, branch.cells.map(cell => cell.code), missingTitles.get(branch) || []]), ending]);
                    lastComparison = { key: ran, comparison: result, at: Date.now() };
                }
            })
            : null;
        if (!body)
            notes.push('At least two workflows are needed to compare.');
        comparePage.open({ title: current ? `${current.id} · ${current.name} vs. other workflows` : 'Workflows side by side', notes, body }, () => {
            comparePage.close();
            syncNav();
        });
        syncNav();
    };
    let planPanelShown = false;
    // After a workflow switch, outputs of cells that were not rerun since belong to the old workflow.
    let switchMark = null;
    let lastActive = versions.stepState().active;
    // Which variant each step uses, in step order: a workflow with the same picks
    // (e.g. one just made by Save as new) shows the same code, so its outputs still hold.
    const picksKey = () => {
        const state = versions.stepState();
        return JSON.stringify(state.storySteps.map(stepId => [stepId, state.picks[stepId]]));
    };
    let lastPicks = picksKey();
    versions.onChanged(() => {
        const active = versions.stepState().active;
        const picks = picksKey();
        if (lastActive && active && active !== lastActive && picks !== lastPicks)
            switchMark = { order: runOrder, from: lastActive };
        lastActive = active;
        lastPicks = picks;
    });
    const outputNote = (widget) => {
        var _a, _b;
        if (!switchMark || ((_a = widget === null || widget === void 0 ? void 0 : widget.model) === null || _a === void 0 ? void 0 : _a.type) !== 'code' || !(((_b = widget.model.outputs) === null || _b === void 0 ? void 0 : _b.length) > 0))
            return null;
        const run = runs.get(widget.model.id);
        if (run && run.order > switchMark.order)
            return null;
        return `Output below is from ${switchMark.from}. Run this cell to update it for ${versions.stepState().active}.`;
    };
    const cellLinks = linkCellsToSteps(nbPanel, () => activePlan.steps, stepId => planPanel.highlight(stepId), outputNote);
    const planPanel = createPlanPanel({
        host: plannerHost,
        steps: () => (activeCellIndex > 0 ? activePlan.steps : []),
        statuses: () => stepStatuses(),
        stories: versions,
        buildWorkflow: () => buildWorkflow(),
        canBuild: () => !creatingFullPlan,
        kernelBusy: () => { var _a, _b; return ((_b = (_a = nbPanel.sessionContext.session) === null || _a === void 0 ? void 0 : _a.kernel) === null || _b === void 0 ? void 0 : _b.status) === 'busy'; },
        compareWorkflows,
        goToCell,
        currentCode: codeForStep,
        onHover: stepId => cellLinks.highlightCell(stepId),
        onActivity: setActivity,
        rerunFrom,
        checkDownstream,
        // New ways come from the cell's own AI (Ask LLM about cell): jump to the
        // cell and open it. Its applied revision is saved as a new way of the step.
        tryAnotherWay: stepId => {
            goToCell(stepId);
            const widget = nbPanel.content.widgets.find(item => {
                const aif = item.model.getMetadata('aif');
                return item.model.type === 'code' && (aif === null || aif === void 0 ? void 0 : aif.id) === stepId && !aif.branch;
            });
            const node = widget === null || widget === void 0 ? void 0 : widget.node;
            const panelNode = node === null || node === void 0 ? void 0 : node.querySelector('.aif-cell-agent-panel');
            const toggle = node === null || node === void 0 ? void 0 : node.querySelector('.aif-cell-agent-toggle');
            if (panelNode === null || panelNode === void 0 ? void 0 : panelNode.hidden)
                toggle === null || toggle === void 0 ? void 0 : toggle.click();
            const question = node === null || node === void 0 ? void 0 : node.querySelector('.aif-cell-agent-input');
            if (question) {
                question.placeholder = 'Describe a new variant of this step (e.g. use the median)…';
                // After the jump to the cell, which moves focus to its editor.
                window.setTimeout(() => question.focus(), 300);
            }
        }
    });
    versions.onChanged(() => {
        syncNav();
    });
    const saveTab = html('button', 'aif-nav-save', 'Save as new workflow');
    saveTab.addEventListener('click', async () => {
        const before = versions.location();
        const failed = await versions.saveAsNew();
        if (!failed)
            setActivity(`Now on ${versions.location()}, a copy of ${before}. The original stays as it was.`);
    });
    const undoButton = html('button', 'aif-nav-undo', 'Undo');
    // Undoing a build removes cells or their code, so it takes a second click.
    const DESTRUCTIVE_UNDO = /^(New plan|Created cells|Created a cell|Built W\d+|Wrote W\d+'s code)$/;
    let undoArmed;
    const disarmUndo = () => {
        window.clearTimeout(undoArmed);
        undoArmed = undefined;
        undoButton.classList.remove('aif-nav-undo-armed');
        syncNav();
    };
    undoButton.addEventListener('click', async () => {
        const label = versions.stepState().undoLabel;
        if (label && DESTRUCTIVE_UNDO.test(label) && undoArmed === undefined) {
            undoArmed = window.setTimeout(disarmUndo, 5000);
            undoButton.classList.add('aif-nav-undo-armed');
            undoButton.textContent = `Click again to undo “${label}”`;
            setActivity(`Undoing “${label}” removes or replaces cells it made. Click Undo again within 5 seconds to go ahead.`);
            return;
        }
        if (undoArmed !== undefined)
            disarmUndo();
        const failed = await versions.undo();
        if (!failed)
            setActivity(`Undid: ${label}. Rerun cells to rebuild results.`);
    });
    const planTab = html('button', 'aif-nav-tab', 'High-level planner');
    const notebookTab = html('button', 'aif-nav-tab', 'Notebook');
    const location = html('span', 'aif-nav-location');
    const runCells = html('button', 'aif-nav-run');
    [planTab, notebookTab, undoButton, saveTab, runCells].forEach(item => { item.type = 'button'; });
    const nav = html('nav', 'aif-nav');
    nav.setAttribute('aria-label', 'Planner navigation');
    // Tabs (places to go) on the left; actions (things to do) on the right.
    nav.append(planTab, notebookTab, location, html('span', 'aif-plan-spacer'), undoButton, saveTab, runCells);
    function syncNav() {
        const comparing = comparePage.isOpen();
        const planOpen = planWorkspace.isOpen() || impactWorkspace.isOpen() || comparing;
        // The compare page belongs to neither tab, so neither is lit while it is open.
        planTab.classList.toggle('aif-nav-tab-on', planOpen && !comparing);
        notebookTab.classList.toggle('aif-nav-tab-on', !planOpen);
        planTab.title = activePlan.steps.length
            ? 'The full plan: chat with the planner, see every step, and revise the plan'
            : 'Ask the planner a question or describe what to build';
        location.textContent = versions.location();
        if (!runningCells)
            shownTargets = runTargets().map(widget => widget.model.id);
        const stale = shownTargets.length;
        runCells.hidden = !stale && !runningCells;
        // Like Undo and Save: running notebook cells under the compare page would change what it compares.
        runCells.disabled = runningCells || comparing;
        runCells.textContent = runningCells ? 'Running…' : `Run ${stale} cell${stale === 1 ? '' : 's'} that need it`;
        runCells.title = comparing && !runningCells
            ? 'Go back to the notebook first'
            : 'Runs from the first cell that is out of date to the end, as a top-to-bottom run would (your own cells included).';
        planWorkspace.refreshOverview(overviewView());
        // The Steps panel opens when the first planned cell exists and stays beside the notebook.
        // Before the first plan there is nothing to save or undo: hide both instead of showing them greyed out.
        const noPlanYet = activeCellIndex === 0 && !versions.stepState().stories.length;
        saveTab.hidden = noPlanYet;
        saveTab.disabled = activeCellIndex === 0 || comparing;
        const undoLabel = versions.stepState().undoLabel;
        undoButton.hidden = noPlanYet && !undoLabel;
        // On the compare page these would change workflows underneath it.
        undoButton.disabled = !undoLabel || comparing;
        if (undoArmed === undefined)
            undoButton.textContent = 'Undo';
        undoButton.title = undoLabel ? `Undo: ${undoLabel}` : 'Nothing to undo';
        saveTab.title = comparing
            ? 'Go back to the notebook first'
            : saveTab.disabled
                ? 'Approve a plan and create its first cell first'
                : 'Copy this workflow and switch to the copy. The original stays as it was.';
        if (activeCellIndex > 0 && !planPanelShown) {
            planPanelShown = true;
            planPanel.setOpen(true);
        }
        // Only one view of the plan at a time: a full page covers the sequence panel.
        planPanel.setCovered(planOpen);
        planPanel.node.style.top = `${toolbarHeight()}px`;
        if (planPanel.isOpen())
            planPanel.render();
        cellLinks.refresh();
    }
    planTab.addEventListener('click', () => {
        if (impactWorkspace.isOpen())
            return;
        comparePage.close();
        if (activeCellIndex > 0) {
            planWorkspace.showOverview(activePlan.request, activePlan.title, activePlan.steps, overviewView(), toolbarHeight());
        }
        else if (planWorkspace.reopen(toolbarHeight())) {
            setStage('plan');
        }
        else if (activePlan.steps.length) {
            planWorkspace.open(activePlan.request, {
                title: activePlan.title || 'Saved plan',
                summary: 'Opened your saved plan.',
                steps: activePlan.steps,
                decisions: activePlan.decisions,
                decision_point: activePlan.decision_point || proposedDecisionPoint,
                provider: 'saved',
                model: '',
                live: false,
                context: [],
                source_label: 'SAVED PLAN'
            }, toolbarHeight());
            setStage('plan');
        }
        else {
            // No plan yet: the planner page is where the first question is asked.
            planWorkspace.start(toolbarHeight());
        }
        syncNav();
    });
    notebookTab.addEventListener('click', () => {
        if (comparePage.isOpen()) {
            comparePage.close();
        }
        else if (impactWorkspace.isOpen()) {
            impactWorkspace.back();
        }
        else if (planWorkspace.isOpen()) {
            planWorkspace.hide();
            if (stage === 'plan')
                setStage(activeCellIndex > 0 ? 'workflow' : 'conversation');
        }
        syncNav();
    });
    runCells.addEventListener('click', async () => {
        const ids = new Set(shownTargets);
        const targets = nbPanel.content.widgets.filter(widget => ids.has(widget.model.id));
        if (!targets.length || runningCells)
            return;
        runningCells = true;
        syncNav();
        try {
            const finished = await NotebookActions.runCells(nbPanel.content, targets, nbPanel.sessionContext);
            setActivity(finished ? `Ran ${targets.length} cell${targets.length === 1 ? '' : 's'}.` : 'A cell failed, so the remaining cells were not run. Check its error in the notebook.');
        }
        catch (error) {
            setActivity(`Cells could not be run: ${error instanceof Error ? error.message : 'unknown error'}`);
        }
        finally {
            runningCells = false;
            syncNav();
        }
    });
    // Run records are kept for this browser tab per kernel, so reloading the
    // page while the same kernel runs keeps steps UP TO DATE. A restart or a new
    // kernel starts over, because its variables are gone.
    const runsKey = () => {
        var _a, _b;
        const kernelId = (_b = (_a = nbPanel.sessionContext.session) === null || _a === void 0 ? void 0 : _a.kernel) === null || _b === void 0 ? void 0 : _b.id;
        return kernelId ? `aif-runs:${nbPanel.context.path}:${kernelId}` : null;
    };
    const saveRuns = () => {
        const key = runsKey();
        try {
            if (key)
                window.sessionStorage.setItem(key, JSON.stringify([...runs]));
        }
        catch (_a) {
            // Storage full or unavailable: statuses simply reset on reload.
        }
    };
    const restoreRuns = () => {
        const key = runsKey();
        try {
            const saved = key ? window.sessionStorage.getItem(key) : null;
            if (!saved)
                return;
            JSON.parse(saved).forEach(([id, run]) => runs.set(id, run));
            runOrder = Math.max(runOrder, ...[...runs.values()].map(run => run.order));
        }
        catch (_a) {
            // A damaged record is ignored.
        }
    };
    restoreRuns();
    const onCellExecuted = (_sender, args) => {
        var _a, _b;
        if (args.notebook !== nbPanel.content)
            return;
        runOrder += 1;
        runs.set(args.cell.model.id, { source: String(args.cell.model.sharedModel.getSource()), order: runOrder, ok: args.success });
        saveRuns();
        queueNavSync();
        // The user's own cell ran fine, but may show a value from a step that needs a run.
        const aif = (_b = (_a = args.cell.model).getMetadata) === null || _b === void 0 ? void 0 : _b.call(_a, 'aif');
        if (args.success && args.cell.model.type === 'code' && !(aif === null || aif === void 0 ? void 0 : aif.id)) {
            const statuses = stepStatuses();
            const codeByStep = new Map(generatedCells().map(cell => [cell.stepId, cell.source]));
            const warning = staleReadWarning(String(args.cell.model.sharedModel.getSource()), activePlan.steps
                .map((step, index) => ({ step, index }))
                .filter(({ step }) => codeByStep.has(step.id))
                .map(({ step, index }) => ({
                number: stepNumber(index),
                title: step.title,
                code: codeByStep.get(step.id),
                outputs: step.outputs || [],
                stale: statuses[step.id] === 'stale'
            })));
            if (warning)
                setActivity(warning);
        }
    };
    const onKernelStatus = (_sender, state) => {
        if (state !== 'restarting' && state !== 'autorestarting')
            return;
        runs.clear();
        // A restart keeps the kernel id, so drop its saved records too.
        saveRuns();
        queueNavSync();
    };
    const onKernelChanged = () => {
        runs.clear();
        restoreRuns();
        queueNavSync();
    };
    NotebookActions.executed.connect(onCellExecuted);
    nbPanel.sessionContext.statusChanged.connect(onKernelStatus);
    nbPanel.sessionContext.kernelChanged.connect(onKernelChanged);
    (_b = nbPanel.content.model) === null || _b === void 0 ? void 0 : _b.contentChanged.connect(queueNavSync);
    nbPanel.disposed.connect(() => {
        window.clearTimeout(navTimer);
        NotebookActions.executed.disconnect(onCellExecuted);
    });
    nbPanel.contentHeader.widgets.filter(widget => widget.hasClass('aif-nav-host')).forEach(widget => widget.dispose());
    const navWidget = new Widget({ node: nav });
    navWidget.addClass('aif-nav-host');
    nbPanel.contentHeader.addWidget(navWidget);
    // The planner conversation since the last new plan: sent with each turn so a
    // short answer ("survived") is read as the answer to the planner's question.
    let conversation = [];
    let questionsAsked = 0;
    const MAX_QUESTIONS = 2;
    const submit = async (text) => {
        var _a;
        const request = (text !== null && text !== void 0 ? text : input.value).trim();
        if (!request) {
            setActivity('Ask a question or describe a concrete notebook task to begin.');
            return;
        }
        pendingRequest = request;
        input.value = request;
        renderAcknowledgements([
            { label: 'High-level planner', status: 'RECEIVED' },
            { label: 'Notebook controller', status: 'CONTEXT ATTACHED' }
        ]);
        input.value = '';
        setStage('thinking');
        setActivity(`Prompt received: “${request.length > 80 ? `${request.slice(0, 77)}…` : request}”. The planner is reviewing the notebook context.`);
        const minimumThinkingTime = new Promise(resolve => window.setTimeout(resolve, 1100));
        try {
            const mayAsk = questionsAsked < MAX_QUESTIONS;
            const [turn] = await Promise.all([converseWithNotebookKernel(panel, request, conversation, mayAsk), minimumThinkingTime]);
            conversation.push({ role: 'user', content: request });
            const answer = `${turn.message}${turn.question ? `  ${turn.question}` : ''}`;
            setActivity(answer);
            // A goal/data question comes first, at most twice; then plan with the stated defaults.
            // A request that already describes the workflow is planned, not questioned:
            // small models ask "mean or median?", which the plan offers as two workflows.
            const described = isConcreteWorkflowRequest(((_a = conversation[0]) === null || _a === void 0 ? void 0 : _a.content) || request);
            const asking = turn.kind === 'clarification' && Boolean(turn.question) && mayAsk && !described;
            const needsPlan = !asking && ((turn.kind === 'plan' && turn.requires_confirmation) || isConcreteWorkflowRequest(request));
            if (!needsPlan) {
                if (asking)
                    questionsAsked += 1;
                conversation.push({ role: 'assistant', content: answer });
                if (planWorkspace.isOpen())
                    planWorkspace.reply(answer);
                setStage('conversation');
                return;
            }
            const planRequest = conversation.reduce((textSoFar, item, index) => index === 0
                ? item.content
                : `${textSoFar}\n${item.role === 'assistant' ? 'Planner asked' : 'User answered'}: ${item.content}`, '');
            if (planWorkspace.isOpen())
                planWorkspace.reply('Drafting a plan for review. A local model can take a minute or more.');
            setActivity('Drafting a plan for review. A local model can take a minute or more.');
            const draft = await callPlannerReview(panel, 'draft_plan_in_notebook', { request: planRequest }, 'plan draft', MODEL_TIMEOUT_MS, 'plan_session');
            // Unsaved hand edits to the old plan's cells are kept in the old story first (Undo restores it).
            await versions.sync('Edits before new plan');
            pendingRequest = planRequest;
            activePlan = { request: planRequest, title: draft.title, steps: draft.steps.map(step => ({ ...step })), decision_point: draft.decision_point, decisions: (draft.decisions || []).map(item => ({ ...item })) };
            setStage('plan');
            setActivity(`${draft.steps.length}-step plan ready for review.`);
            planWorkspace.open(planRequest, draft, toolbarHeight());
            versions.beginDraft();
            // setStage ran before the page opened; light the planner tab now.
            syncNav();
        }
        catch (error) {
            await minimumThinkingTime;
            const failure = `Planner unavailable. No notebook changes were made${error instanceof Error ? `: ${error.message}` : '.'}`;
            setActivity(failure);
            // Give the typed prompt back, so it can be sent again without retyping.
            if (text === undefined && !input.value)
                input.value = request;
            if (planWorkspace.isOpen())
                planWorkspace.reply(failure, true);
            setStage('conversation');
        }
    };
    const compareExperiments = async () => {
        if (!proposedBranches.length) {
            const stageBefore = stage;
            setStage('thinking');
            setActivity('Preparing experiment branches. A local model can take a minute or more.');
            try {
                proposedBranches = (await proposeWithNotebookKernel(panel, pendingRequest)).branches;
                if (!proposedBranches.length)
                    throw new Error('The planner returned no branches');
            }
            catch (error) {
                setStage(stageBefore);
                setActivity(`Branch proposal unavailable. No experiment branches were created${error instanceof Error ? `: ${error.message}` : '.'}`);
                return;
            }
        }
        const branchSpecs = writeBranchCells(panel, proposedBranches);
        notebook.classList.add('aif-branch-tree-active');
        renderBranches();
        setStage('branches');
        setActivity(`High-level planner → ${branchSpecs.length} cell agents: parallel alternatives materialized from the shared preparation.`);
        revealNativeNotebook([...activeAgentSpecs, ...branchSpecs]);
        window.setTimeout(() => markNativeBranchCells(panel), 950);
    };
    send.addEventListener('click', () => void submit());
    confirmPlan.addEventListener('click', () => void materializeNextCell());
    compare.addEventListener('click', () => void compareExperiments());
    input.addEventListener('keydown', event => {
        if (event.key === 'Enter') {
            event.preventDefault();
            void submit();
        }
    });
    setStage(stage);
    void versions.load().then(version => {
        if (version)
            restoreVersionState(version);
        // A notebook with no plan opens on the prompt box above the notebook.
        syncPromptBox();
    });
    return shell;
}
function asNotebookPanel(widget) {
    var _a;
    const candidate = widget;
    if (!((_a = candidate === null || candidate === void 0 ? void 0 : candidate.content) === null || _a === void 0 ? void 0 : _a.node))
        return null;
    const notebookNode = candidate.content.node;
    if (!notebookNode.classList.contains('jp-Notebook') && !notebookNode.querySelector('.jp-Notebook'))
        return null;
    return candidate;
}
function findExperimentPanel(app) {
    const widgets = Array.from(app.shell.widgets('main'));
    const current = app.shell.currentWidget;
    const currentPanel = asNotebookPanel(current);
    if (currentPanel && isExperimentNotebook(currentPanel))
        return currentPanel;
    if (current && !widgets.includes(current))
        widgets.push(current);
    for (const widget of widgets) {
        const panel = asNotebookPanel(widget);
        if (panel && isExperimentNotebook(panel))
            return panel;
    }
    return null;
}
function closeDuplicateExperimentPanels(app, active) {
    const widgets = Array.from(app.shell.widgets('main'));
    widgets.forEach(widget => {
        const panel = asNotebookPanel(widget);
        if (!panel || panel === active || !isExperimentNotebook(panel))
            return;
        if (panel.context.path === active.context.path)
            panel.close();
    });
}
function mountFromRenderedNotebook(app) {
    var _a;
    if (!((_a = document.body.textContent) === null || _a === void 0 ? void 0 : _a.includes(EXPERIMENT_NOTEBOOK)))
        return;
    const panel = findExperimentPanel(app);
    if (!panel)
        return;
    closeDuplicateExperimentPanels(app, panel);
    const existingPrompt = document.querySelector('.aif-global-prompt');
    if ((existingPrompt === null || existingPrompt === void 0 ? void 0 : existingPrompt.parentElement) === panel.content.node)
        return;
    existingPrompt === null || existingPrompt === void 0 ? void 0 : existingPrompt.remove();
    void panel.context.ready.then(() => {
        if (!document.querySelector('.aif-global-prompt'))
            createPrompt(panel, panel.content.node);
    });
}
const plugin = {
    id: PLUGIN_ID,
    autoStart: true,
    activate: (app) => {
        var _a;
        const install = (panel) => {
            if (!isExperimentNotebook(panel))
                return;
            const attempt = () => {
                if (panel.content.node.querySelector('.aif-global-prompt'))
                    return;
                createPrompt(panel);
            };
            void panel.context.ready.then(() => {
                attempt();
                window.setTimeout(attempt, 500);
                window.setTimeout(attempt, 1500);
            });
        };
        const scan = () => {
            const panel = findExperimentPanel(app);
            if (panel) {
                closeDuplicateExperimentPanels(app, panel);
                install(panel);
            }
            mountFromRenderedNotebook(app);
        };
        void app.restored.then(scan);
        (_a = app.shell.currentChanged) === null || _a === void 0 ? void 0 : _a.connect((_sender, args) => {
            const panel = asNotebookPanel(args.newValue);
            if (panel)
                install(panel);
            mountFromRenderedNotebook(app);
        });
        const observer = new MutationObserver(() => mountFromRenderedNotebook(app));
        observer.observe(document.body, { childList: true, subtree: true });
        window.setTimeout(() => mountFromRenderedNotebook(app), 500);
        window.setTimeout(() => mountFromRenderedNotebook(app), 1500);
    }
};
export default plugin;
//# sourceMappingURL=index.js.map