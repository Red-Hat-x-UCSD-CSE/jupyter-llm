import '../style/index.css';
const PLUGIN_ID = 'jupyter-ai-first:global-prompt';
const EXPERIMENT_NOTEBOOK = 'ai_first_blank.ipynb';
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
function isConcreteWorkflowRequest(request) {
    return /\b(build|create|train|implement|pipeline|workflow|model|data[- ]training)\b/i.test(request);
}
async function notebookKernel(panel, purpose) {
    var _a;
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
    const code = [
        'from dataclasses import asdict',
        'import json',
        'from jupyter_ai_first.providers import build_provider',
        `proposal = build_provider().propose(${JSON.stringify(request)})`,
        'print(json.dumps({"workflow": [asdict(cell) for cell in proposal.workflow], "decision_point": proposal.decision_point, "branches": [asdict(branch) for branch in proposal.experiment.branches]}))',
    ].join('\n');
    let output = '';
    let kernelError = '';
    const future = kernel.requestExecute({ code });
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
            new Promise((_resolve, reject) => window.setTimeout(() => reject(new Error('Live planner timed out')), 30000))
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
        purpose: cell.purpose,
        code: cell.code,
        depends_on: cell.depends_on || [],
        agent_role: cell.agent_role || 'Notebook specialist',
        inputs: cell.inputs || [],
        outputs: cell.outputs || [],
        reports_to: cell.reports_to || 'global-supervisor'
    };
    const code = [
        'from dataclasses import asdict',
        'import json',
        'from jupyter_ai_first.branches import GeneratedCell',
        'from jupyter_ai_first.providers import build_provider',
        `cell = GeneratedCell(**json.loads(${JSON.stringify(JSON.stringify(cellPayload))}))`,
        `generated = build_provider().generate_cell(request=${JSON.stringify(request)}, cell=cell, prior_cell_ids=${JSON.stringify(priorCellIds)})`,
        'print(json.dumps(asdict(generated)))'
    ].join('\n');
    let output = '';
    let kernelError = '';
    const future = kernel.requestExecute({ code });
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
            new Promise((_resolve, reject) => window.setTimeout(() => reject(new Error('Localized cell agent timed out')), 30000))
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
    const code = [
        'import json',
        'from jupyter_ai_first.branches import GeneratedCell',
        'from jupyter_ai_first.providers import build_provider, refinement_payload',
        `cell = GeneratedCell(**json.loads(${JSON.stringify(JSON.stringify(cellPayload))}))`,
        `clarification = json.loads(${JSON.stringify(JSON.stringify(clarification !== null && clarification !== void 0 ? clarification : null))}) or {}`,
        `result = build_provider().refine_cell(request=${JSON.stringify(request)}, cell=cell, current_code=${JSON.stringify(currentCode)}, prior_cell_ids=${JSON.stringify(priorCellIds)}, clarification_question=clarification.get("question"), clarification_answer=clarification.get("answer"))`,
        'print(json.dumps(refinement_payload(result)))'
    ].join('\n');
    let output = '';
    let kernelError = '';
    const future = kernel.requestExecute({ code });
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
            new Promise((_resolve, reject) => window.setTimeout(() => reject(new Error('Cell refinement timed out')), 30000))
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
        const rawOptions = Array.isArray(payload.options) ? payload.options : [];
        const options = rawOptions
            .map((option) => {
            const label = typeof (option === null || option === void 0 ? void 0 : option.label) === 'string' ? option.label.trim() : '';
            if (!label)
                return null;
            return {
                label,
                code: typeof option.code === 'string' && option.code.trim() ? option.code : null,
                problem: typeof option.problem === 'string' && option.problem ? option.problem : null
            };
        })
            .filter((option) => option !== null);
        // The Python provider already validates this; re-check so a malformed
        // payload is reported as an error instead of rendering a broken question.
        if (!question || options.length < 2 || options.length > 4 || options.length !== rawOptions.length) {
            throw new Error('The localized cell agent returned a malformed clarifying question');
        }
        return { kind: 'clarification', question, options };
    }
    if (!(payload === null || payload === void 0 ? void 0 : payload.code) || typeof payload.code !== 'string')
        throw new Error('The localized cell refinement returned no code');
    return { kind: 'revision', code: payload.code, summary: String(payload.summary || 'Revision proposed for review.') };
}
// Run each option's code on copies of its inputs in separate preview kernels
// (jupyter_ai_first/option_preview.py). Results stream back one JSON line per
// option as each finishes, so one slow option does not hold back the others.
// The call is a single expression: it assigns no names in the user's
// namespace, and store_history is off so the execution count and `_` stay put.
async function previewOptionsWithNotebookKernel(panel, codes, declaredOutputs, onPreview) {
    const kernel = await notebookKernel(panel, 'option preview');
    const request = JSON.stringify({ codes, declared_outputs: declaredOutputs });
    const code = `__import__('jupyter_ai_first.option_preview', fromlist=['_']).preview_options_in_notebook(${JSON.stringify(request)})`;
    const marker = '__AIF_PREVIEW__';
    let buffer = '';
    let kernelError = '';
    let done = false;
    const reported = new Set();
    const consume = (text) => {
        buffer += text;
        const lines = buffer.split('\n');
        buffer = lines.pop() || '';
        lines.forEach(line => {
            const start = line.indexOf(marker);
            if (start < 0)
                return;
            try {
                const payload = JSON.parse(line.slice(start + marker.length));
                if (payload.done) {
                    done = true;
                }
                else if (Number.isInteger(payload.option) && !reported.has(payload.option)) {
                    reported.add(payload.option);
                    onPreview(payload);
                }
            }
            catch (_a) {
                // Ignore a garbled line; its option is reported as missing below.
            }
        });
    };
    const future = kernel.requestExecute({ code, store_history: false });
    future.onIOPub = (message) => {
        var _a, _b, _c, _d, _e;
        if (((_a = message.header) === null || _a === void 0 ? void 0 : _a.msg_type) === 'stream')
            consume(((_b = message.content) === null || _b === void 0 ? void 0 : _b.text) || '');
        if (((_c = message.header) === null || _c === void 0 ? void 0 : _c.msg_type) === 'error')
            kernelError = `${((_d = message.content) === null || _d === void 0 ? void 0 : _d.ename) || 'Kernel error'}: ${((_e = message.content) === null || _e === void 0 ? void 0 : _e.evalue) || ''}`;
    };
    let failure = '';
    try {
        // Kernel startup + per-option run limit (20 s) + summary, with margin.
        await Promise.race([
            future.done,
            new Promise((_resolve, reject) => window.setTimeout(() => reject(new Error('Option previews timed out')), 90000))
        ]);
        consume('\n');
        if (kernelError)
            failure = kernelError;
        else if (!done)
            failure = 'The preview did not finish';
    }
    catch (error) {
        failure = kernelError || (error instanceof Error ? error.message : 'The preview did not return a response');
    }
    // Every option gets an outcome, even when the whole request failed.
    codes.forEach((_code, index) => {
        if (!reported.has(index))
            onPreview({ option: index, status: 'error', error: failure || 'No preview was returned for this option' });
    });
}
function renderOptionPreview(target, preview) {
    target.replaceChildren();
    target.classList.toggle('aif-option-card-failed', preview.status === 'error' || preview.status === 'timeout');
    if (preview.status === 'skipped') {
        target.append(html('div', 'aif-option-card-status', preview.error || 'No code to preview.'));
        return;
    }
    if (preview.status !== 'ok') {
        target.append(html('div', 'aif-option-card-kicker', preview.status === 'timeout' ? 'TIMED OUT' : 'ERROR'), html('div', 'aif-option-card-error', preview.error || 'The option failed to run.'));
        return;
    }
    if (!preview.result || !preview.shape) {
        target.append(html('div', 'aif-option-card-status', 'Ran without errors. No table result to preview.'));
        return;
    }
    target.append(html('div', 'aif-option-card-note', preview.note || ''));
    const missing = Object.entries(preview.missing_columns || {})
        .slice(0, 4)
        .map(([column, count]) => `${column} ${count.toLocaleString()}`)
        .join(', ');
    const [rows, columns] = preview.shape;
    target.append(html('div', 'aif-option-card-meta', `${preview.result}: ${rows.toLocaleString()} × ${columns.toLocaleString()}  ·  ` +
        `${(preview.missing_total || 0).toLocaleString()} missing${missing ? ` (${missing})` : ''}`));
    if (preview.sample) {
        target.append(html('div', 'aif-option-card-sample', `Preview on a random ${preview.sample.rows.toLocaleString()} of ${preview.sample.total_rows.toLocaleString()} rows of ${preview.sample.name}.`));
    }
    const tableWrap = html('div', 'aif-option-card-table');
    const table = document.createElement('table');
    const headRow = document.createElement('tr');
    ['', ...(preview.columns || []), ...(preview.hidden_columns ? [`+${preview.hidden_columns}`] : [])]
        .forEach(name => headRow.append(html('th', '', name)));
    const body = document.createElement('tbody');
    (preview.rows || []).forEach(row => {
        const tr = document.createElement('tr');
        row.forEach((value, index) => tr.append(html(index === 0 ? 'th' : 'td', value === 'NaN' ? 'aif-option-card-nan' : '', value)));
        if (preview.hidden_columns)
            tr.append(html('td', '', '…'));
        body.append(tr);
    });
    const head = document.createElement('thead');
    head.append(headRow);
    table.append(head, body);
    tableWrap.append(table);
    target.append(tableWrap);
}
// Fiona: the clarifying-question block of the cell agent panel. It renders
// the agent's question as one card per option with a preview of that
// option's result; decorateNotebookCells decides what choosing one does.
// Kept outside decorateNotebookCells to avoid merge conflicts.
function buildClarificationBlock() {
    const node = html('div', 'aif-cell-agent-clarify');
    node.hidden = true;
    const questionText = html('div', 'aif-cell-agent-clarify-question');
    const optionRow = html('div', 'aif-cell-agent-clarify-options');
    const hint = html('div', 'aif-cell-agent-clarify-hint', 'Each preview runs on a copy of the inputs; your notebook variables are unchanged. None of these? Type your own instruction above and click Refine.');
    node.append(html('span', 'aif-cell-agent-kicker', 'AGENT QUESTION'), questionText, optionRow, hint);
    // Bumped on every show/hide so a preview that arrives late for an older
    // question is ignored instead of filling the wrong card.
    let generation = 0;
    const hide = () => {
        generation += 1;
        node.hidden = true;
        optionRow.replaceChildren();
    };
    const show = (question, options, onChoose) => {
        generation += 1;
        const current = generation;
        questionText.textContent = question;
        const previewTargets = options.map(option => {
            const card = html('article', 'aif-option-card');
            const preview = html('div', 'aif-option-card-preview');
            preview.append(html('div', 'aif-option-card-status', option.code ? 'Running on a copy of the inputs…' : `No preview: ${option.problem || 'the agent wrote no code for this option.'}`));
            const choose = html('button', 'aif-cell-agent-clarify-option', 'USE THIS OPTION');
            choose.type = 'button';
            choose.setAttribute('aria-label', `Use option: ${option.label}`);
            choose.addEventListener('click', () => {
                const index = options.indexOf(option);
                hide();
                onChoose(index);
            });
            card.append(html('strong', 'aif-option-card-label', option.label), preview, choose);
            return preview;
        });
        optionRow.replaceChildren(...previewTargets.map(target => target.parentElement));
        node.hidden = false;
        return (preview) => {
            var _a;
            const target = previewTargets[preview.option];
            if (current !== generation || !target || !((_a = options[preview.option]) === null || _a === void 0 ? void 0 : _a.code))
                return;
            renderOptionPreview(target, preview);
        };
    };
    return { node, show, hide };
}
async function converseWithNotebookKernel(panel, request) {
    const kernel = await notebookKernel(panel, 'live model request');
    const code = [
        'import json',
        'from jupyter_ai_first.providers import build_provider',
        `turn = build_provider().converse(${JSON.stringify(request)})`,
        'print(json.dumps({"kind": turn.kind, "message": turn.message, "question": turn.question, "requires_confirmation": turn.requires_confirmation, "plan": turn.plan}))'
    ].join('\n');
    let output = '';
    let kernelError = '';
    const future = kernel.requestExecute({ code });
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
            new Promise((_resolve, reject) => window.setTimeout(() => reject(new Error('Supervisor timed out')), 15000))
        ]);
        if (kernelError)
            throw new Error(kernelError);
        const parsed = parseKernelJson(output, 'The global supervisor');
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
    const code = [
        'import json',
        'from jupyter_ai_first.providers import build_provider',
        `response = build_provider().respond_to_cell(role=${JSON.stringify(spec.agent_role)}, title=${JSON.stringify(spec.title)}, purpose=${JSON.stringify(spec.purpose)}, inputs=${JSON.stringify(spec.inputs)}, outputs=${JSON.stringify(spec.outputs)}, question=${JSON.stringify(question)})`,
        'print(json.dumps({"response": response}))'
    ].join('\n');
    let output = '';
    let kernelError = '';
    const future = kernel.requestExecute({ code });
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
            new Promise((_resolve, reject) => window.setTimeout(() => reject(new Error('Cell agent timed out')), 15000))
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
async function executeBranchesInParallel(panel, branches) {
    const kernel = await notebookKernel(panel, 'branch execution');
    const payload = branches.map((branch, index) => {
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
    const serialized = JSON.stringify(JSON.stringify(payload));
    const code = [
        'import json',
        'from concurrent.futures import ThreadPoolExecutor',
        'from jupyter_ai_first.branches import GeneratedCell, ImplementationBranch',
        'from jupyter_ai_first.execution import JupyterBranchExecutor, capture_ipython_context',
        `raw = json.loads(${serialized})`,
        'required = sorted({name for branch in raw for cell in branch["cells"] for name in cell.get("inputs", []) if name.isidentifier()})',
        'missing = [name for name in required if name not in get_ipython().user_ns]',
        'if missing:',
        '    raise NameError("Run the shared notebook preparation first; missing context: " + ", ".join(missing))',
        'bootstrap = capture_ipython_context(required).bootstrap_code if required else None',
        'executor = JupyterBranchExecutor(bootstrap_code=bootstrap)',
        'branch_objects = [ImplementationBranch(id=item["id"], label=item["label"], hypothesis=item["hypothesis"], cells=[GeneratedCell(**cell) for cell in item["cells"]]) for item in raw]',
        'def run(branch):',
        '    return branch.id, executor.execute_branch(branch.cells)',
        'with ThreadPoolExecutor(max_workers=max(1, len(branch_objects))) as pool:',
        '    results = dict(pool.map(run, branch_objects))',
        'print(json.dumps({"branch_count": len(results), "completed": list(results)}))'
    ].join('\n');
    let output = '';
    let kernelError = '';
    const future = kernel.requestExecute({ code });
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
            new Promise((_resolve, reject) => window.setTimeout(() => reject(new Error('Parallel branch execution timed out')), 120000))
        ]);
        if (kernelError)
            throw new Error(kernelError);
        const result = parseKernelJson(output, 'Parallel branch execution');
        return `${result.branch_count || branches.length} isolated branch kernels completed: ${(result.completed || []).join(', ')}.`;
    }
    catch (error) {
        return `Branch execution did not complete: ${error instanceof Error ? error.message : 'the kernel returned an unknown error'}`;
    }
}
function decorateNotebookCells(panel, specs, onActivity, onBranchRequest) {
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
        // Metadata is the source of truth for generated cells. Cells authored by
        // the notebook user receive the same generic companion, but are never
        // mislabeled with a specialist from a different generated sequence.
        const spec = metadataFor(index) || genericCellAgentSpec(`cell-companion-${index + 1}`, index);
        if (!spec || cell.querySelector('.aif-cell-agent-bar'))
            return;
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
        const branch = html('button', 'aif-cell-agent-branch', 'CREATE EXPERIMENT BRANCHES');
        branch.type = 'button';
        branch.hidden = !onBranchRequest;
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
        const askQuestion = async () => {
            const text = question.value.trim() || `Explain what ${spec.title.toLowerCase()} is doing.`;
            state.textContent = 'THINKING';
            ask.disabled = true;
            agentPanel.hidden = false;
            toggle.textContent = 'HIDE CELL AGENT';
            response.hidden = false;
            response.textContent = `${spec.agent_role} is thinking…`;
            onActivity(`Global supervisor ↔ ${spec.agent_role}: ${text}`);
            try {
                const answer = await respondWithNotebookKernel(panel, spec, text);
                response.textContent = answer;
                state.textContent = 'REPORTED';
                onActivity(`${spec.agent_role} → Global supervisor: report received from ${spec.title}`);
            }
            catch (error) {
                response.textContent = `Cell agent unavailable. No answer returned${error instanceof Error ? `: ${error.message}` : '.'}`;
                state.textContent = 'UNAVAILABLE';
                onActivity(`${spec.agent_role} → Global supervisor: no response was returned for ${spec.title}`);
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
            clarify.hide();
            onActivity(answered
                ? `Global supervisor ↔ ${spec.agent_role}: user answered "${answered.answer}" for ${spec.title}`
                : `Global supervisor ↔ ${spec.agent_role}: review requested for ${spec.title}`);
            try {
                const result = await refineCellWithNotebookKernel(panel, text, spec, currentCode, priorCellIds, answered && { question: answered.question, answer: answered.answer });
                if (result.kind === 'clarification') {
                    pendingRevision = null;
                    const showPreview = clarify.show(result.question, result.options, index => {
                        const chosen = result.options[index];
                        if (!chosen)
                            return;
                        // No usable code for this option: ask the agent again with the answer.
                        if (!chosen.code) {
                            void refineCell({ request: text, question: result.question, answer: chosen.label });
                            return;
                        }
                        // The other options' code is dropped; this one becomes a normal
                        // reviewable revision, so APPLY / DISCARD work as before.
                        pendingRevision = { code: chosen.code, summary: `Option chosen: ${chosen.label}` };
                        revisionSummary.textContent = pendingRevision.summary;
                        revisionPreview.textContent = pendingRevision.code;
                        revision.hidden = false;
                        response.textContent = 'Revision proposed. Review the code below; the native cell is unchanged until you apply it.';
                        state.textContent = 'REVIEW';
                        onActivity(`${spec.agent_role} → Global supervisor: user chose "${chosen.label}" for ${spec.title}; revision ready for approval`);
                    });
                    response.textContent = 'The agent needs one decision before revising. Compare the previews below; the native cell is unchanged.';
                    state.textContent = 'QUESTION';
                    onActivity(`${spec.agent_role} → Global supervisor: clarifying question asked in ${spec.title}`);
                    const codes = result.options.map(option => option.code);
                    if (codes.some(Boolean)) {
                        void previewOptionsWithNotebookKernel(panel, codes, spec.outputs, showPreview).catch(error => {
                            codes.forEach((_code, option) => showPreview({ option, status: 'error', error: error instanceof Error ? error.message : 'Preview unavailable' }));
                        });
                    }
                    return;
                }
                pendingRevision = result;
                revisionSummary.textContent = pendingRevision.summary;
                revisionPreview.textContent = pendingRevision.code;
                revision.hidden = false;
                response.textContent = 'Revision proposed. Review the code below; the native cell is unchanged until you apply it.';
                state.textContent = 'REVIEW';
                onActivity(`${spec.agent_role} → Global supervisor: revision ready for approval in ${spec.title}`);
            }
            catch (error) {
                pendingRevision = null;
                response.textContent = `Cell revision unavailable. The current cell is unchanged${error instanceof Error ? `: ${error.message}` : '.'}`;
                state.textContent = 'UNAVAILABLE';
                onActivity(`${spec.agent_role} → Global supervisor: revision was not returned for ${spec.title}`);
            }
            finally {
                ask.disabled = false;
                refine.disabled = false;
            }
        };
        applyRevision.addEventListener('click', () => {
            var _a;
            if (!pendingRevision || !((_a = codeModel === null || codeModel === void 0 ? void 0 : codeModel.sharedModel) === null || _a === void 0 ? void 0 : _a.setSource))
                return;
            codeModel.sharedModel.setSource(pendingRevision.code);
            void (panel === null || panel === void 0 ? void 0 : panel.context.save());
            response.hidden = false;
            response.textContent = 'Revision applied to this native Jupyter cell. Run it to verify the result.';
            revision.hidden = true;
            state.textContent = 'APPLIED';
            onActivity(`${spec.agent_role} → Global supervisor: approved revision applied to ${spec.title}`);
            pendingRevision = null;
        });
        discardRevision.addEventListener('click', () => {
            pendingRevision = null;
            revision.hidden = true;
            response.hidden = false;
            response.textContent = 'Revision discarded. The current cell remains unchanged.';
            state.textContent = 'READY';
            onActivity(`${spec.agent_role} → Global supervisor: proposed revision discarded for ${spec.title}`);
        });
        ask.addEventListener('click', () => void askQuestion());
        refine.addEventListener('click', () => void refineCell());
        branch.addEventListener('click', () => onBranchRequest === null || onBranchRequest === void 0 ? void 0 : onBranchRequest(spec));
        question.addEventListener('keydown', event => {
            if (event.key === 'Enter') {
                event.preventDefault();
                void askQuestion();
            }
        });
        controls.append(question, ask, refine, branch);
        agentPanel.append(header, contract, controls, response, clarify.node, revision);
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
    const shell = html('section', 'aif-global-prompt');
    shell.setAttribute('aria-label', 'AI-first notebook global prompt');
    const topbar = html('div', 'aif-topbar');
    const status = html('span', 'aif-kernel-status');
    status.append(html('span', 'aif-status-dot'), html('span', 'aif-status-text', 'Idle'));
    topbar.append(html('strong', 'aif-brand', 'Jupyter'), html('span', 'aif-notebook-name', 'customer_retention.ipynb'), html('span', 'aif-kernel', 'Python 3 (ipykernel)'), html('span', 'aif-supervisor', 'Global supervisor'), status, html('span', 'aif-view-chip', 'Minimal view'));
    const content = html('div', 'aif-prompt-content');
    const stateLabel = html('div', 'aif-state-label', '01 · Global prompt');
    const input = document.createElement('input');
    input.className = 'aif-prompt-input';
    input.placeholder = 'What would you like to understand?';
    input.setAttribute('aria-label', 'What would you like to understand?');
    const send = document.createElement('button');
    send.className = 'aif-send';
    send.textContent = 'SEND';
    content.append(stateLabel, buildPromptCard(input, send));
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
    content.append(empty, thinking, activity, acknowledgements, planCard, workflow, decision, branches, annotation);
    shell.append(topbar, content);
    const notebook = hostNode || (panel === null || panel === void 0 ? void 0 : panel.content.node);
    if (!notebook)
        throw new Error('Notebook host node is not available');
    notebook.classList.add('aif-notebook-host', 'aif-awaiting-prompt');
    notebook.style.position = 'relative';
    notebook.prepend(shell);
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
    let requestBranchesFromCell = (_spec) => undefined;
    const setActivity = (message) => {
        activity.hidden = false;
        activity.textContent = message;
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
            decorateNotebookCells(panel, activeAgentSpecs, setActivity, requestBranchesFromCell);
        }, 900);
    };
    const setStage = (nextStage) => {
        stage = nextStage;
        shell.dataset.stage = nextStage;
        notebook.classList.toggle('aif-branch-tree-active', nextStage === 'branches');
        empty.hidden = nextStage !== 'prompt';
        thinking.hidden = nextStage !== 'thinking';
        workflow.hidden = !['workflow', 'branches'].includes(nextStage);
        decision.hidden = !showDecisionPoint || !['workflow', 'branches'].includes(nextStage);
        branches.hidden = nextStage !== 'branches';
        stateLabel.textContent = nextStage === 'prompt'
            ? '01 · Global prompt'
            : nextStage === 'thinking'
                ? '02 · Agent thinking'
                : nextStage === 'conversation'
                    ? '02 · Supervisor conversation'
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
        planCard.hidden = !['plan', 'workflow'].includes(nextStage);
        if (nextStage === 'workflow') {
            const nextCell = proposedWorkflow[activeCellIndex];
            confirmPlan.textContent = nextCell ? 'CREATE NEXT CELL' : 'SEQUENCE COMPLETE';
            confirmPlan.disabled = !nextCell;
        }
        if (nextStage === 'branches')
            window.setTimeout(() => markNativeBranchCells(panel), 100);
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
            const actions = html('div', 'aif-branch-actions');
            actions.append(html('button', 'aif-branch-action', 'VIEW'), html('button', 'aif-branch-action', 'FORK'));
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
            card.append(cardHeader, html('strong', 'aif-branch-title', branch.label), html('p', 'aif-branch-hypothesis', branch.hypothesis), cellStack, actions);
            laneGrid.append(card);
        });
        const runRow = html('div', 'aif-branch-run-row');
        const runButton = html('button', 'aif-branch-run', 'RUN BRANCHES IN PARALLEL');
        const runStatus = html('span', 'aif-branch-run-status', 'Each lane runs in an isolated Jupyter kernel after shared preparation is available.');
        runButton.addEventListener('click', async () => {
            runButton.disabled = true;
            runButton.textContent = 'RUNNING ISOLATED KERNELS…';
            runStatus.textContent = 'The branch kernels are executing independently…';
            setActivity('Global supervisor → branch kernels: parallel execution requested.');
            try {
                const result = await executeBranchesInParallel(panel, proposedBranches);
                runStatus.textContent = result;
                setActivity(`Global supervisor → branch kernels: ${result}`);
            }
            catch (error) {
                runStatus.textContent = `Branch execution unavailable; no execution was performed${error instanceof Error ? `: ${error.message}` : '.'}`;
                setActivity(runStatus.textContent);
            }
            finally {
                runButton.disabled = false;
                runButton.textContent = 'RUN BRANCHES IN PARALLEL';
            }
        });
        runRow.append(runButton, runStatus);
        grid.append(laneGrid);
        branches.append(grid, runRow, html('div', 'aif-result-row', 'Result comparison  ·  shared input  →  independent outcomes'));
    };
    requestBranchesFromCell = async (spec) => {
        var _a;
        setStage('thinking');
        setActivity(`Global supervisor ↔ ${spec.agent_role}: preparing parallel alternatives from ${spec.title}.`);
        const request = `From the sequential notebook cell “${spec.title}”, identify coherent parallel experiment alternatives that preserve the cell inputs and outputs. Return a decision-tree branch proposal.`;
        try {
            const proposal = await proposeWithNotebookKernel(panel, request);
            if (!((_a = proposal.branches) === null || _a === void 0 ? void 0 : _a.length)) {
                setStage('workflow');
                setActivity('Branch proposal unavailable. No experiment branches were created.');
                return;
            }
            proposedBranches = proposal.branches;
        }
        catch (error) {
            setStage('workflow');
            setActivity(`Branch proposal unavailable. No experiment branches were created${error instanceof Error ? `: ${error.message}` : '.'}`);
            return;
        }
        const branchSpecs = writeBranchCells(panel, proposedBranches);
        renderBranches();
        setStage('branches');
        setActivity(`Cell companion → global supervisor: ${branchSpecs.length} parallel alternatives are ready for review.`);
        revealNativeNotebook([...activeAgentSpecs, ...branchSpecs]);
        window.setTimeout(() => markNativeBranchCells(panel), 950);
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
        setActivity(`Global supervisor → ${cell.agent_role || 'notebook specialist'}: assigning the next cell.`);
        await new Promise(resolve => window.setTimeout(resolve, 700));
        let generatedCell;
        try {
            setActivity(`${cell.agent_role || 'Notebook specialist'} → Global supervisor: generating cell ${activeCellIndex + 1}.`);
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
            { label: 'Global supervisor', status: 'RECEIVED' },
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
            ? `${spec.agent_role} → Global supervisor: ${spec.title} is ready. Review or run the cell before comparing experiments.`
            : `${spec.agent_role} → Global supervisor: ${spec.title} is ready. Review or run it, then create the next cell when ready.`);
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
    };
    const materializeApprovedPlan = async () => {
        const request = pendingRequest;
        if (!request)
            return;
        confirmPlan.disabled = true;
        setStage('thinking');
        setActivity('Global supervisor → notebook: approval received; preparing only the next cell.');
        const minimumThinkingTime = new Promise(resolve => window.setTimeout(resolve, 700));
        try {
            const providerProposal = Promise.race([
                proposeWithNotebookKernel(panel, request),
                new Promise((_resolve, reject) => {
                    window.setTimeout(() => reject(new Error('Provider proposal timed out')), 30000);
                })
            ]);
            const [proposal] = await Promise.all([providerProposal, minimumThinkingTime]);
            proposedWorkflow = proposal.workflow;
            proposedDecisionPoint = proposal.decisionPoint;
            proposedBranches = proposal.branches;
            comparisonRequested = isExplicitComparisonRequest(request);
            showDecisionPoint = false;
            renderAcknowledgements([
                { label: 'Global supervisor', status: 'RECEIVED' },
                { label: 'Notebook controller', status: 'ROUTED' },
                ...proposal.workflow.map(cell => ({ label: cell.agent_role || 'Notebook specialist', status: 'QUEUED' }))
            ]);
        }
        catch (error) {
            await minimumThinkingTime;
            confirmPlan.disabled = false;
            setStage('conversation');
            setActivity(`Supervisor unavailable. No cells were created${error instanceof Error ? `: ${error.message}` : '.'}`);
            return;
        }
        activeCellIndex = 0;
        activeAgentSpecs = [];
        await materializeNextCell();
    };
    const submit = async () => {
        var _a, _b, _c;
        const request = input.value.trim();
        if (!request) {
            setActivity('Global supervisor: ask a question or describe a concrete notebook task to begin.');
            return;
        }
        pendingRequest = request;
        input.value = request;
        renderAcknowledgements([
            { label: 'Global supervisor', status: 'RECEIVED' },
            { label: 'Notebook controller', status: 'CONTEXT ATTACHED' }
        ]);
        input.value = '';
        setStage('thinking');
        setActivity('Prompt received. The global supervisor is reviewing the notebook context.');
        const minimumThinkingTime = new Promise(resolve => window.setTimeout(resolve, 1100));
        try {
            const [turn] = await Promise.all([converseWithNotebookKernel(panel, request), minimumThinkingTime]);
            setActivity(`Global supervisor: ${turn.message}${turn.question ? `  ${turn.question}` : ''}`);
            const needsPlan = (turn.kind === 'plan' && turn.requires_confirmation) || isConcreteWorkflowRequest(request);
            if (!needsPlan) {
                setStage('conversation');
                return;
            }
            planTitle.textContent = ((_a = turn.plan) === null || _a === void 0 ? void 0 : _a.title) || 'Review the next notebook-native step';
            planSteps.replaceChildren();
            const steps = ((_c = (_b = turn.plan) === null || _b === void 0 ? void 0 : _b.steps) === null || _c === void 0 ? void 0 : _c.length)
                ? turn.plan.steps
                : [turn.message, 'Approve this next cell before any notebook code is created.'];
            steps.forEach(step => planSteps.append(html('li', '', step)));
            setStage('plan');
        }
        catch (error) {
            await minimumThinkingTime;
            setActivity(`Supervisor unavailable. No notebook changes were made${error instanceof Error ? `: ${error.message}` : '.'}`);
            setStage('conversation');
        }
    };
    const compareExperiments = () => {
        const branchSpecs = writeBranchCells(panel, proposedBranches);
        notebook.classList.add('aif-branch-tree-active');
        renderBranches();
        setStage('branches');
        setActivity(`Global supervisor → ${branchSpecs.length} cell agents: parallel alternatives materialized from the shared preparation.`);
        revealNativeNotebook([...activeAgentSpecs, ...branchSpecs]);
        window.setTimeout(() => markNativeBranchCells(panel), 950);
    };
    send.addEventListener('click', () => void submit());
    confirmPlan.addEventListener('click', () => void (activeCellIndex === 0 ? materializeApprovedPlan() : materializeNextCell()));
    compare.addEventListener('click', compareExperiments);
    input.addEventListener('keydown', event => {
        if (event.key === 'Enter') {
            event.preventDefault();
            void submit();
        }
    });
    setStage(stage);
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