import { JupyterFrontEnd, JupyterFrontEndPlugin } from '@jupyterlab/application';
import { NotebookActions, NotebookPanel } from '@jupyterlab/notebook';
import { Widget } from '@lumino/widgets';

import { createImpactWorkspace, ImpactGraph, ImpactResultRow } from './impactWorkspace';
import { CellRun, computeStepStatuses, TrackedCell } from './planStatus';
import { ApprovedRevision, createPlanWorkspace, DecisionPoint, PlanDraft, PlanEffects, PlanMode, PlanOverview, PlanStep, WorkflowChoice } from './planWorkspace';
import { createStoryManager, SavedVersion, StoryInfo, VersionCell, VersionPlan, WarningSource } from './stories';
import { createPlanPanel, stepNumber } from './planPanel';
import { namesMade, staleReadWarning } from './staleReads';
import { adaptHint } from './changeWords';
import { differingLines } from './compareDiff';
import { scopedKernelCode } from './kernelCode';
import { createComparePage } from './compareWorkspace';
import { BetweenCell, cellsBetweenSteps, linkCellsToSteps, ownCellsFrom, sharedEndingCode } from './cellLink';

import '../style/index.css';

const PLUGIN_ID = 'jupyter-ai-first:global-prompt';
const EXPERIMENT_NOTEBOOK = 'ai_first_blank.ipynb';
// Local models can need over a minute, including loading into memory.
const MODEL_TIMEOUT_MS = 180000;

type Branch = {
  label: string;
  hypothesis: string;
  code: string;
  cells?: Array<{ title: string; purpose: string; code: string; agent_role?: string; inputs?: string[]; outputs?: string[] }>;
};

type WorkflowCell = {
  id: string;
  title: string;
  purpose: string;
  code: string;
  depends_on?: string[];
  agent_role?: string;
  inputs?: string[];
  outputs?: string[];
  reports_to?: string;
  // The chosen variant ("Drop rows: Simpler; loses rows"), so variants get different code.
  approach?: string;
};

type CellAgentSpec = {
  id: string;
  title: string;
  purpose: string;
  agent_role: string;
  inputs: string[];
  outputs: string[];
  reports_to: string;
};

type NotebookCell = {
  cell_type: string;
  source: string;
  metadata?: Record<string, unknown>;
};

type Proposal = {
  workflow: WorkflowCell[];
  decisionPoint: { title: string; description: string; action: string };
  branches: Branch[];
};

type Conversation = {
  kind: 'conversation' | 'clarification' | 'plan';
  message: string;
  question?: string;
  requires_confirmation?: boolean;
  plan?: { title?: string; steps?: string[] };
};

// What REFINE CELL can return: either reviewable code, or one clarifying
// question when the request is ambiguous in a result-changing way.
type CellRefinement =
  | { kind: 'revision'; code: string; summary: string }
  | { kind: 'clarification'; question: string; options: string[] };

// The user's pick, sent back with the original instruction on the second request.
type CellClarificationAnswer = { question: string; answer: string };

// A branch the planner can run and compare (jupyter_ai_first/planner_review.py).
type ComparableBranch = {
  id: string;
  label: string;
  hypothesis: string;
  cells: Array<Record<string, unknown> & { title: string; code: string }>;
};

type PlannerReview = {
  requires_review: boolean;
  reason: string;
  changed_names: string[];
  affected_cells: Array<{ id: string; title: string }>;
  base_code: string;
  candidate_code: string;
  summary: string;
  compare_names: string[];
  branches: ComparableBranch[];
  cell_managed: boolean;
  graph: ImpactGraph;
};

type BranchOutput = { type: string; summary: string };
type ComparisonRow = {
  name: string;
  state: 'same' | 'different' | 'unknown' | 'unavailable' | 'only_left' | 'only_right';
  left: BranchOutput | null;
  right: BranchOutput | null;
};
type BranchComparison = {
  runs: Array<{ id: string; label: string; status: string; error: string | null; printed?: string | null }>;
  comparisons: Record<string, ComparisonRow[]>;
};

// The contract between a cell agent and the planner. The planner decides; the
// cell stays the only place that writes its own source.
type PlannerHandoff = {
  title: string;
  cellId: string;
  request: string;
  review: PlannerReview;
  finalize: (choice: 'keep' | 'revision' | 'branch') => boolean;
  onCancelled: () => void;
};


function html(tag: string, className: string, text = ''): HTMLElement {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = text;
  return node;
}

function isExperimentNotebook(panel: NotebookPanel): boolean {
  const path = panel.context.path || '';
  return path.endsWith(`/${EXPERIMENT_NOTEBOOK}`) || path === EXPERIMENT_NOTEBOOK || panel.title.label === EXPERIMENT_NOTEBOOK;
}

function isExplicitComparisonRequest(request: string): boolean {
  return /\b(compare|comparison|branch|branches|fork|parallel|alternative models?|candidate models?|multiple experiments?)\b/i.test(request);
}

// A cell AI variant is named after what the user asked for ("Use the median"), at most 40 characters.
function variantNameFrom(request: string, fallback: string): string {
  const text = (request || '').trim().replace(/\s+/g, ' ');
  if (!text) return fallback;
  return text.length > 40 ? `${text.slice(0, 39).trimEnd()}…` : text;
}

function isConcreteWorkflowRequest(request: string): boolean {
  return /\b(build|create|train|implement|pipeline|workflow|model|data[- ]training)\b/i.test(request);
}

// Extension work runs in the notebook's kernel, so it waits behind a running
// cell. Each notebook says so on its activity line instead of seeming frozen.
const kernelWaitNotices = new WeakMap<NotebookPanel, (purpose: string) => void>();

async function notebookKernel(panel: NotebookPanel | null, purpose: string): Promise<any> {
  if (!panel) throw new Error(`No notebook panel is available for the ${purpose}`);
  try {
    await panel.sessionContext.ready;
  } catch (error) {
    throw new Error(`Notebook kernel startup failed for the ${purpose}: ${error instanceof Error ? error.message : 'unknown error'}`);
  }
  const kernel = panel.sessionContext.session?.kernel;
  if (!kernel) throw new Error(`No notebook kernel is available for the ${purpose}`);
  if (kernel.status === 'dead') throw new Error(`The notebook kernel is not running for the ${purpose}`);
  if (kernel.status === 'busy') kernelWaitNotices.get(panel)?.(purpose);
  return kernel;
}

function parseKernelJson(output: string, purpose: string): any {
  const text = output.trim();
  if (!text) throw new Error(`${purpose} returned no JSON response`);
  const candidates = [text, ...text.split('\n').map(line => line.trim()).filter(Boolean).reverse()];
  for (const candidate of candidates) {
    try {
      return JSON.parse(candidate);
    } catch {
      const start = candidate.indexOf('{');
      const end = candidate.lastIndexOf('}');
      if (start >= 0 && end > start) {
        try {
          return JSON.parse(candidate.slice(start, end + 1));
        } catch {
          // Continue looking for the final complete JSON line.
        }
      }
    }
  }
  throw new Error(`${purpose} returned an incomplete JSON response`);
}

async function proposeWithNotebookKernel(panel: NotebookPanel | null, request: string): Promise<Proposal> {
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
  const future = kernel.requestExecute({ code, store_history: false }) as any;
  future.onIOPub = (message: any) => {
    if (message.header?.msg_type === 'stream') output += message.content?.text || '';
    if (message.header?.msg_type === 'execute_result') {
      output += message.content?.data?.['text/plain'] || '';
    }
    if (message.header?.msg_type === 'error') {
      kernelError = `${message.content?.ename || 'Kernel error'}: ${message.content?.evalue || ''}`;
    }
  };
  try {
    await Promise.race([
      future.done,
      new Promise((_resolve, reject) => window.setTimeout(() => reject(new Error('Live planner timed out')), MODEL_TIMEOUT_MS))
    ]);
    if (kernelError) throw new Error(kernelError);
    const payload = parseKernelJson(output, 'The live planner');
    if (!Array.isArray(payload.workflow) || !payload.workflow.length) throw new Error('The live model returned no notebook cells');
    const workflow = payload.workflow.map((cell: any, index: number) => {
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
    if (!rawDecisionPoint || typeof rawDecisionPoint !== 'object') throw new Error('The live model returned no decision-point contract');
    const decisionPoint = {
      title: String(rawDecisionPoint.title || ''),
      description: String(rawDecisionPoint.description || ''),
      action: String(rawDecisionPoint.action || '')
    };
    const rawBranches = Array.isArray(payload.branches) ? payload.branches : [];
    if (isExplicitComparisonRequest(request) && rawBranches.length < 2) throw new Error('The live model returned fewer than two requested experiment branches');
    const branches = rawBranches.map((branch: any, index: number) => {
      if (!branch || typeof branch !== 'object' || !branch.label || !branch.hypothesis || !Array.isArray(branch.cells) || !branch.cells.length) {
        throw new Error(`The live model returned an incomplete experiment branch at position ${index + 1}`);
      }
      const cells = branch.cells.map((cell: any, cellIndex: number) => {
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
  } catch (error) {
    throw new Error(kernelError || (error instanceof Error ? error.message : 'The live planner did not return a response'));
  }
}

async function generateCellWithNotebookKernel(panel: NotebookPanel | null, request: string, cell: WorkflowCell, priorCellIds: string[]): Promise<WorkflowCell> {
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
  const future = kernel.requestExecute({ code, store_history: false }) as any;
  future.onIOPub = (message: any) => {
    if (message.header?.msg_type === 'stream') output += message.content?.text || '';
    if (message.header?.msg_type === 'execute_result') output += message.content?.data?.['text/plain'] || '';
    if (message.header?.msg_type === 'error') kernelError = `${message.content?.ename || 'Kernel error'}: ${message.content?.evalue || ''}`;
  };
  try {
    await Promise.race([
      future.done,
      new Promise((_resolve, reject) => window.setTimeout(() => reject(new Error('Localized cell agent timed out')), MODEL_TIMEOUT_MS))
    ]);
    if (kernelError) throw new Error(kernelError);
    const payload = parseKernelJson(output, 'The localized cell agent');
    if (!payload.code || typeof payload.code !== 'string') throw new Error('The localized cell agent returned no executable code');
    return { ...cell, code: payload.code, agent_role: payload.agent_role || cell.agent_role };
  } catch (error) {
    throw new Error(kernelError || (error instanceof Error ? error.message : 'The localized cell agent did not return a response'));
  }
}

async function refineCellWithNotebookKernel(
  panel: NotebookPanel | null,
  request: string,
  spec: CellAgentSpec,
  currentCode: string,
  priorCellIds: string[],
  clarification?: CellClarificationAnswer
): Promise<CellRefinement> {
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
    `clarification = json.loads(${JSON.stringify(JSON.stringify(clarification ?? null))}) or {}`,
    `result = build_provider().refine_cell(request=${JSON.stringify(request)}, cell=cell, current_code=${JSON.stringify(currentCode)}, prior_cell_ids=${JSON.stringify(priorCellIds)}, clarification_question=clarification.get("question"), clarification_answer=clarification.get("answer"))`,
    // globals() is the notebook's namespace: names earlier cells defined.
    'print(json.dumps(refinement_payload(result, globals())))'
]);
  let output = '';
  let kernelError = '';
  const future = kernel.requestExecute({ code, store_history: false }) as any;
  future.onIOPub = (message: any) => {
    if (message.header?.msg_type === 'stream') output += message.content?.text || '';
    if (message.header?.msg_type === 'execute_result') output += message.content?.data?.['text/plain'] || '';
    if (message.header?.msg_type === 'error') kernelError = `${message.content?.ename || 'Kernel error'}: ${message.content?.evalue || ''}`;
  };
  try {
    await Promise.race([
      future.done,
      new Promise((_resolve, reject) => window.setTimeout(() => reject(new Error('Cell refinement timed out')), MODEL_TIMEOUT_MS))
    ]);
    if (kernelError) throw new Error(kernelError);
    const result = parseCellRefinement(parseKernelJson(output, 'The localized cell refinement'));
    if (clarification && result.kind === 'clarification') throw new Error('The localized cell agent asked another question instead of returning code');
    return result;
  } catch (error) {
    throw new Error(kernelError || (error instanceof Error ? error.message : 'The localized cell refinement did not return a response'));
  }
}

function parseCellRefinement(payload: any): CellRefinement {
  if (payload?.kind === 'clarification') {
    const question = typeof payload.question === 'string' ? payload.question.trim() : '';
    const options = Array.isArray(payload.options) ? payload.options.filter((option: unknown) => typeof option === 'string' && option.trim()) : [];
    // The Python provider already validates this; re-check so a malformed
    // payload is reported as an error instead of rendering a broken question.
    if (!question || options.length < 2 || options.length > 4 || options.length !== payload.options.length) {
      throw new Error('The localized cell agent returned a malformed clarifying question');
    }
    return { kind: 'clarification', question, options };
  }
  if (!payload?.code || typeof payload.code !== 'string') throw new Error('The localized cell refinement returned no code');
  return { kind: 'revision', code: payload.code, summary: String(payload.summary || 'Revision proposed for review.') };
}

// Fiona: the clarifying-question block of the cell agent panel. It only
// renders the agent's question; decorateNotebookCells decides what an
// answer does. Kept outside decorateNotebookCells to avoid merge conflicts.
function buildClarificationBlock(): {
  node: HTMLElement;
  show: (question: string, options: string[], onAnswer: (answer: string) => void) => void;
  hide: () => void;
} {
  const node = html('div', 'aif-cell-agent-clarify');
  node.hidden = true;
  const questionText = html('div', 'aif-cell-agent-clarify-question');
  const optionRow = html('div', 'aif-cell-agent-clarify-options');
  const hint = html('div', 'aif-cell-agent-clarify-hint', 'None of these? Type your own instruction above and click Refine.');
  node.append(html('span', 'aif-cell-agent-kicker', 'AGENT QUESTION'), questionText, optionRow, hint);
  const hide = (): void => {
    node.hidden = true;
    optionRow.replaceChildren();
  };
  const show = (question: string, options: string[], onAnswer: (answer: string) => void): void => {
    questionText.textContent = question;
    optionRow.replaceChildren(...options.map(option => {
      const button = html('button', 'aif-cell-agent-clarify-option', option) as HTMLButtonElement;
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

async function converseWithNotebookKernel(
  panel: NotebookPanel | null, request: string, history: Array<{ role: string; content: string }> = [], mayAsk = true
): Promise<Conversation> {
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
  const future = kernel.requestExecute({ code, store_history: false }) as any;
  future.onIOPub = (message: any) => {
    if (message.header?.msg_type === 'stream') output += message.content?.text || '';
    if (message.header?.msg_type === 'execute_result') output += message.content?.data?.['text/plain'] || '';
    if (message.header?.msg_type === 'error') kernelError = `${message.content?.ename || 'Kernel error'}: ${message.content?.evalue || ''}`;
  };
  try {
    await Promise.race([
      future.done,
      new Promise((_resolve, reject) => window.setTimeout(() => reject(new Error('The planner timed out')), MODEL_TIMEOUT_MS))
    ]);
    if (kernelError) throw new Error(kernelError);
    const parsed = parseKernelJson(output, 'The planner');
    if (!['conversation', 'clarification', 'plan'].includes(parsed.kind)) throw new Error('Invalid supervisory turn');
    return {
      kind: parsed.kind,
      message: String(parsed.message || ''),
      question: String(parsed.question || ''),
      requires_confirmation: Boolean(parsed.requires_confirmation),
      plan: parsed.plan && typeof parsed.plan === 'object' ? parsed.plan : undefined
    } as Conversation;
  } catch (error) {
    const message = kernelError || (error instanceof Error ? error.message : 'The live model did not return a response');
    throw new Error(message);
  }
}

function cellAgentSpec(cell: WorkflowCell | { title: string; purpose: string; agent_role?: string; inputs?: string[]; outputs?: string[] }, id: string): CellAgentSpec {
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

function genericCellAgentSpec(id: string, index: number): CellAgentSpec {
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

function writeCells(panel: NotebookPanel | null, cells: NotebookCell[], append = false): void {
  const sharedModel = panel?.content.model?.sharedModel as any;
  if (!sharedModel?.cells || typeof sharedModel.insertCell !== 'function') return;
  const existingLength = Number.isFinite(sharedModel._ycells?.length)
    ? sharedModel._ycells.length
    : sharedModel.cells.length;
  sharedModel.transact(() => {
    if (!append && existingLength) sharedModel.deleteCellRange(0, existingLength);
    const insertionIndex = append ? existingLength : 0;
    if (cells.length) sharedModel.insertCells(insertionIndex, cells);
  });
  void panel?.context.save();
}

function writeWorkflowCells(panel: NotebookPanel | null, request: string, workflow: WorkflowCell[], decisionPoint: { title: string; description: string }, includeDecisionPoint: boolean): CellAgentSpec[] {
  const cells: NotebookCell[] = [
    { cell_type: 'markdown', source: `## AI-first ML workflow\n\nGlobal prompt: ${request}`, metadata: { aif: { role: 'global-supervisor', kind: 'global' } } }
  ];
  const specs: CellAgentSpec[] = [];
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
  if (minimalCellSurface) cells.splice(0, 1);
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

function removeGeneratedNotebookCells(panel: NotebookPanel | null): void {
  const sharedModel = panel?.content.model?.sharedModel as any;
  const widgets = ((panel?.content as any)?.widgets || []) as any[];
  if (!sharedModel?.deleteCellRange || !widgets.length) return;
  const generatedIndices = widgets
    .map((widget, index) => {
      const metadata = widget?.model?.metadata;
      const value = typeof metadata?.get === 'function' ? metadata.get('aif') : metadata?.aif;
      return value && typeof value === 'object' && (value.id || value.kind || value.role) ? index : -1;
    })
    .filter(index => index >= 0);
  if (!generatedIndices.length) return;
  sharedModel.transact(() => {
    generatedIndices.reverse().forEach(index => sharedModel.deleteCellRange(index, index + 1));
  });
  void panel?.context.save();
}

function writeNextWorkflowCell(panel: NotebookPanel | null, cell: WorkflowCell, firstCell: boolean): CellAgentSpec {
  if (firstCell) removeGeneratedNotebookCells(panel);
  const spec = cellAgentSpec(cell, cell.id);
  writeCells(panel, [{ cell_type: 'code', source: cell.code, metadata: { aif: spec } }], true);
  return spec;
}

function writeBranchCells(panel: NotebookPanel | null, branches: Branch[]): CellAgentSpec[] {
  const cells: NotebookCell[] = [];
  const specs: CellAgentSpec[] = [];
  branches.forEach((branch, index) => {
    cells.push({
      cell_type: 'markdown',
      source: `### Branch ${index + 1} · ${branch.label}\n\n**Reports to:** global-supervisor\n\n${branch.hypothesis}`,
      metadata: { aif: { branch: branch.label, kind: 'branch-header' } }
    });
    const branchCells = branch.cells?.length ? branch.cells : [{ title: branch.label, purpose: branch.hypothesis, code: branch.code }];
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

async function respondWithNotebookKernel(panel: NotebookPanel | null, spec: CellAgentSpec, question: string): Promise<string> {
  const kernel = await notebookKernel(panel, 'cell agent');
  const code = scopedKernelCode([
    'import json',
    'from jupyter_ai_first.providers import build_provider',
    `response = build_provider().respond_to_cell(role=${JSON.stringify(spec.agent_role)}, title=${JSON.stringify(spec.title)}, purpose=${JSON.stringify(spec.purpose)}, inputs=${JSON.stringify(spec.inputs)}, outputs=${JSON.stringify(spec.outputs)}, question=${JSON.stringify(question)})`,
    'print(json.dumps({"response": response}))'
]);
  let output = '';
  let kernelError = '';
  const future = kernel.requestExecute({ code, store_history: false }) as any;
  future.onIOPub = (message: any) => {
    if (message.header?.msg_type === 'stream') output += message.content?.text || '';
    if (message.header?.msg_type === 'execute_result') output += message.content?.data?.['text/plain'] || '';
    if (message.header?.msg_type === 'error') kernelError = `${message.content?.ename || 'Kernel error'}: ${message.content?.evalue || ''}`;
  };
  try {
    await Promise.race([
      future.done,
      new Promise((_resolve, reject) => window.setTimeout(() => reject(new Error('Cell agent timed out')), MODEL_TIMEOUT_MS))
    ]);
    if (kernelError) throw new Error(kernelError);
    const payload = parseKernelJson(output, 'The cell agent');
    if (!payload.response) throw new Error('The live cell agent returned no response');
    return String(payload.response);
  } catch (error) {
    throw new Error(kernelError || (error instanceof Error ? error.message : 'The live cell agent did not return a response'));
  }
}

// Calls planner_review as one expression with no history, so planner work
// leaves no helper names or execution counts in the user's notebook.
async function callPlannerReview(panel: NotebookPanel | null, entryPoint: string, request: unknown, purpose: string, timeoutMs: number, moduleName = 'planner_review'): Promise<any> {
  const kernel = await notebookKernel(panel, purpose);
  const code = `__import__('jupyter_ai_first.${moduleName}', fromlist=['_']).${entryPoint}(${JSON.stringify(JSON.stringify(request))})`;
  let output = '';
  let kernelError = '';
  const future = kernel.requestExecute({ code, store_history: false }) as any;
  future.onIOPub = (message: any) => {
    if (message.header?.msg_type === 'stream') output += message.content?.text || '';
    if (message.header?.msg_type === 'error') kernelError = `${message.content?.ename || 'Kernel error'}: ${message.content?.evalue || ''}`;
  };
  await Promise.race([
    future.done,
    new Promise((_resolve, reject) => window.setTimeout(() => reject(new Error(`The ${purpose} timed out`)), timeoutMs))
  ]);
  if (kernelError) throw new Error(kernelError);
  return parseKernelJson(output, `The ${purpose}`);
}

function isVersionedCell(model: any): boolean {
  const metadata = model?.metadata;
  const value = typeof metadata?.get === 'function' ? metadata.get('aif') : metadata?.aif;
  return Boolean(value && typeof value === 'object' && value.id && !value.branch);
}

function downstreamCellsAfter(panel: NotebookPanel | null, cellModel: any): Array<{ id: string; title: string; code: string; managed: boolean }> {
  const widgets = ((panel?.content as any)?.widgets || []) as any[];
  const codeModels = widgets.map(widget => widget?.model).filter(model => model?.type === 'code');
  const position = codeModels.indexOf(cellModel);
  if (position < 0) return [];
  return codeModels.slice(position + 1).map((model, offset) => {
    const metadata = model.metadata;
    const value = typeof metadata?.get === 'function' ? metadata.get('aif') : metadata?.aif;
    const number = position + offset + 2;
    return {
      id: value && typeof value === 'object' && value.id ? String(value.id) : `cell-${number}`,
      title: value && typeof value === 'object' && value.title ? String(value.title) : `Notebook cell ${number}`,
      code: String(model.sharedModel?.getSource?.() || ''),
      managed: isVersionedCell(model)
    };
  });
}

function assessRevisionWithNotebookKernel(
  panel: NotebookPanel | null,
  spec: CellAgentSpec,
  currentCode: string,
  revision: { code: string; summary: string },
  downstream: Array<{ id: string; title: string; code: string; managed: boolean }>,
  cellManaged: boolean
): Promise<PlannerReview> {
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

function comparableBranches(branches: Branch[]): ComparableBranch[] {
  return branches.map((branch, index) => ({
    id: `branch-${index + 1}`,
    label: branch.label,
    hypothesis: branch.hypothesis,
    cells: (branch.cells?.length ? branch.cells : [{ title: branch.label, purpose: branch.hypothesis, code: branch.code }]).map((cell, cellIndex) => ({
      id: `${index + 1}-${cellIndex + 1}`,
      title: cell.title,
      purpose: cell.purpose,
      code: cell.code,
      depends_on: cellIndex ? [`${index + 1}-${cellIndex}`] : [],
      inputs: cell.inputs || [],
      outputs: cell.outputs || []
    }))
  }));
}

const COMPARISON_STATE_LABELS: Record<ComparisonRow['state'], string> = {
  same: 'SAME',
  different: 'DIFFERENT',
  unknown: 'NOT COMPARABLE',
  unavailable: 'NOT AVAILABLE',
  only_left: 'LEFT ONLY',
  only_right: 'RIGHT ONLY'
};

// Comparing whole workflows adds: the user's own ending cells, run after each
// branch; and branches with steps not written yet, written on Run first.
type ComparisonExtras = {
  ending?: string[];
  unwritten?: (branch: ComparableBranch) => string[];
  // The code column in step order, with placeholders for unwritten steps.
  columnCode?: (branch: ComparableBranch) => string | null;
  // The last comparison of these exact workflows, shown again when the page reopens.
  previous?: { comparison: BranchComparison; at: number };
  onCompared?: (comparison: BranchComparison) => void;
  write?: (branch: ComparableBranch, onProgress: (message: string) => void) => Promise<ComparableBranch | string>;
};

// Side-by-side view of two branches: code first, then real outputs after an
// explicit run in isolated kernels. Nothing here writes to the notebook.
function buildBranchComparison(
  panel: NotebookPanel | null,
  branches: ComparableBranch[],
  names: string[],
  onActivity: (message: string) => void,
  onChoose?: (branch: ComparableBranch) => void,
  onResults?: (rows: ComparisonRow[]) => void,
  extras: ComparisonExtras = {}
): HTMLElement {
  const unwritten = (branch: ComparableBranch): string[] => extras.unwritten?.(branch) || [];
  const node = html('div', 'aif-compare-view');
  const toolbar = html('div', 'aif-compare-toolbar');
  const picker = (selected: number, label: string): HTMLSelectElement => {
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
  const run = html('button', 'aif-branch-run', 'RUN SIDE BY SIDE') as HTMLButtonElement;
  run.type = 'button';
  const runStatus = html('span', 'aif-branch-run-status', 'Runs on copies of notebook values in temporary kernels.');
  if (branches.length > 2) toolbar.append(leftPicker, html('span', 'aif-compare-vs', 'vs'), rightPicker);
  toolbar.append(run, runStatus);
  const columns = html('div', 'aif-compare-columns');
  const results = html('div', 'aif-compare-results');
  node.append(toolbar, columns, results);

  let comparison: BranchComparison | null = extras.previous?.comparison ?? null;
  const selected = (): [ComparableBranch, ComparableBranch] => [branches[Number(leftPicker.value)], branches[Number(rightPicker.value)]];
  const toWrite = (): ComparableBranch[] => {
    const [left, right] = selected();
    return (left.id === right.id ? [left] : [left, right]).filter(branch => unwritten(branch).length);
  };
  // One button: it writes any missing code first, and says so.
  const runLabel = (): string => {
    const pending = toWrite();
    return pending.length ? `WRITE ${pending.map(branch => branch.id).join(' + ')} & RUN SIDE BY SIDE` : 'RUN SIDE BY SIDE';
  };

  // The last cell of a workflow that sets a value, so a differing row points at its step.
  const madeIn = (branch: ComparableBranch, name: string): string =>
    [...branch.cells].reverse().find(cell => namesMade(String(cell.code), (cell.outputs as string[] | undefined) || []).has(name))?.title || '';

  // True when both workflows run exactly the same cells up to the one that makes `name`.
  const sameCodeUpTo = (a: ComparableBranch, b: ComparableBranch, name: string): boolean => {
    const upTo = (branch: ComparableBranch): string[] | null => {
      const cells = branch.cells.map(cell => String(cell.code));
      for (let index = cells.length - 1; index >= 0; index -= 1) {
        if (namesMade(cells[index], (branch.cells[index].outputs as string[] | undefined) || []).has(name)) return cells.slice(0, index + 1);
      }
      return null;
    };
    const left = upTo(a);
    const right = upTo(b);
    return left !== null && right !== null && JSON.stringify(left) === JSON.stringify(right);
  };

  const renderResults = (): void => {
    results.replaceChildren();
    if (!comparison) return;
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
      const failed = comparison?.runs.find(item => item.id === branch.id && item.status !== 'ok');
      if (failed) results.append(html('div', 'aif-compare-error', `${branch.label} did not finish: ${failed.error || 'unknown error'}`));
    });
    const rows = comparison.comparisons[`${left.id}|${right.id}`] || [];
    const leftRun = comparison.runs.find(item => item.id === left.id);
    const rightRun = comparison.runs.find(item => item.id === right.id);
    const printed = leftRun?.printed != null || rightRun?.printed != null;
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
      const value = (output: BranchOutput | null): HTMLElement => {
        const cell = html('td', '');
        cell.append(html('pre', 'aif-compare-value', output ? output.summary : '—'));
        return cell;
      };
      const state = html('td', '');
      state.append(html('span', `aif-compare-state aif-compare-state-${row.state}`, COMPARISON_STATE_LABELS[row.state]));
      const nameCell = html('td', 'aif-compare-name', row.name);
      const makers = [madeIn(left, row.name), madeIn(right, row.name)];
      const madeText = makers[0] === makers[1] ? makers[0] : makers.map((title, index) => `${title || '—'} (${[left, right][index].id})`).join(' · ');
      if (madeText) nameCell.append(html('div', 'aif-compare-made-in', `made in ${madeText}`));
      if (row.state === 'different' && sameCodeUpTo(left, right, row.name)) {
        // Identical code up to here but different values: the result changes from run to run.
        nameCell.append(html('div', 'aif-compare-made-in aif-compare-nondeterministic', 'same code in both: likely randomness (set a seed)'));
      }
      tr.append(nameCell, value(row.left), value(row.right), state);
      table.append(tr);
    });
    if (printed) {
      // What the user's own ending cells printed after each branch; shown first.
      const both = leftRun?.status === 'ok' && rightRun?.status === 'ok';
      const state: ComparisonRow['state'] = !both ? 'unavailable' : leftRun?.printed === rightRun?.printed ? 'same' : 'different';
      const tr = document.createElement('tr');
      tr.className = 'aif-compare-printed';
      const value = (text: string | null | undefined): HTMLElement => {
        const cell = html('td', '');
        cell.append(html('pre', 'aif-compare-value', text || (text === '' ? '(printed nothing)' : '—')));
        return cell;
      };
      const stateCell = html('td', '');
      stateCell.append(html('span', `aif-compare-state aif-compare-state-${state}`, COMPARISON_STATE_LABELS[state]));
      tr.append(html('td', 'aif-compare-name', 'printed by your cells'), value(leftRun?.printed), value(rightRun?.printed), stateCell);
      head.after(tr);
    }
    results.append(table);
  };

  const renderColumns = (): void => {
    const texts = selected().map(branch => [
      extras.columnCode?.(branch) ?? branch.cells.map(cell => `# ${cell.title}\n${cell.code}`).join('\n\n'),
      ...(extras.ending?.length ? [`# ── Your own cells ──\n${extras.ending.join('\n\n')}`] : [])
    ].join('\n\n'));
    // Lines that differ between the two workflows are highlighted.
    const differing = selected()[0].id === selected()[1].id ? [new Set<number>(), new Set<number>()] : differingLines(texts[0], texts[1]);
    columns.replaceChildren(...selected().map((branch, side) => {
      const column = html('article', 'aif-compare-column');
      const code = html('pre', 'aif-compare-code');
      texts[side].split('\n').forEach((line, index) => {
        code.append(html('span', differing[side].has(index) ? 'aif-compare-line aif-compare-line-diff' : 'aif-compare-line', line || ' '), '\n');
      });
      column.append(html('strong', 'aif-compare-title', branch.label), html('p', 'aif-compare-hypothesis', branch.hypothesis), code);
      if (onChoose) {
        const choose = html('button', 'aif-compare-choose', `USE “${branch.label}”`) as HTMLButtonElement;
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
    run.disabled = true;
    leftPicker.disabled = rightPicker.disabled = true;
    try {
      for (const branch of toWrite()) {
        run.textContent = `WRITING ${branch.id}…`;
        const written = await extras.write?.(branch, message => { runStatus.textContent = message; });
        if (!written || typeof written === 'string') {
          runStatus.textContent = `Not run: ${written || 'the missing code could not be written'}. The notebook is unchanged.`;
          onActivity(runStatus.textContent);
          return;
        }
        branches[branches.indexOf(branch)] = written;
        renderColumns();
      }
      run.textContent = 'RUNNING…';
      runStatus.textContent = panel?.sessionContext.session?.kernel?.status === 'busy'
        ? 'Waiting for the running cell to finish, then the workflows run…'
        : 'Each workflow is running in its own temporary kernel…';
      onActivity('Compare: running the workflows side by side.');
      // Only branches with all their code can run.
      const runnable = branches.filter(branch => !unwritten(branch).length);
      comparison = await callPlannerReview(panel, 'compare_branches_in_notebook', { branches: runnable, names, ending: extras.ending || [] }, 'workflow comparison', 120000) as BranchComparison;
      const finished = comparison.runs.filter(item => item.status === 'ok').length;
      runStatus.textContent = `${finished} of ${comparison.runs.length} workflows finished.`;
      onActivity(`Compare: ${runStatus.textContent}`);
      extras.onCompared?.(comparison);
      renderResults();
      const [left, right] = selected();
      onResults?.(comparison.comparisons[`${left.id}|${right.id}`] || []);
    } catch (error) {
      comparison = null;
      results.replaceChildren();
      runStatus.textContent = `Comparison unavailable; the notebook is unchanged${error instanceof Error ? `: ${error.message}` : '.'}`;
      onActivity(runStatus.textContent);
    } finally {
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

function decorateNotebookCells(
  panel: NotebookPanel | null, specs: CellAgentSpec[], onActivity: (message: string) => void, onPlannerReview: (handoff: PlannerHandoff) => () => void,
  onRevisionApplied: (revision: { stepId: string; title: string; code: string; request: string }, writeToCell: () => void) => Promise<void>
): void {
  const notebook = panel?.content.node;
  if (!notebook) return;
  const codeCells = Array.from(notebook.querySelectorAll('.jp-CodeCell')) as HTMLElement[];
  const codeWidgets = ((panel?.content as any)?.widgets || [])
    .filter((widget: any) => widget?.model?.type === 'code');
  const metadataFor = (index: number): CellAgentSpec | undefined => {
    const metadata = codeWidgets[index]?.model?.metadata;
    const value = typeof metadata?.get === 'function' ? metadata.get('aif') : metadata?.aif;
    if (!value || typeof value !== 'object' || !value.agent_role) return undefined;
    return cellAgentSpec({
      title: String(value.title || `Notebook cell ${index + 1}`),
      purpose: String(value.purpose || 'Ask about this cell in its current notebook context.'),
      agent_role: String(value.agent_role),
      inputs: Array.isArray(value.inputs) ? value.inputs.map(String) : [],
      outputs: Array.isArray(value.outputs) ? value.outputs.map(String) : []
    }, String(value.id || `cell-companion-${index + 1}`));
  };
  codeCells.forEach((cell, index) => {
    // Metadata is the source of truth for generated cells. Cells authored by
    // the notebook user receive the same generic companion, but are never
    // mislabeled with a specialist from a different generated sequence.
    const spec = metadataFor(index) || genericCellAgentSpec(`cell-companion-${index + 1}`, index);
    // A plan revision can change a cell's contract, so its companion is rebuilt.
    const signature = JSON.stringify(spec);
    const existingBar = cell.querySelector('.aif-cell-agent-bar');
    if (existingBar && (!metadataFor(index) || cell.dataset.aifSpec === signature || !cell.dataset.aifSpec)) {
      cell.dataset.aifSpec ||= signature;
      return;
    }
    existingBar?.remove();
    cell.classList.remove('aif-cell-agent-open');
    cell.dataset.aifSpec = signature;
    const codeModel = codeWidgets[index]?.model;
    const priorCellIds = codeWidgets.slice(0, index).map((widget: any, priorIndex: number) => {
      const metadata = widget?.model?.metadata;
      const value = typeof metadata?.get === 'function' ? metadata.get('aif') : metadata?.aif;
      return value && typeof value === 'object' && value.id ? String(value.id) : `cell-${priorIndex + 1}`;
    });
    cell.classList.add('aif-agent-cell');
    const bar = html('div', 'aif-cell-agent-bar');
    const toggle = html('button', 'aif-cell-agent-toggle', 'ASK LLM ABOUT CELL') as HTMLButtonElement;
    toggle.type = 'button';
    toggle.setAttribute('aria-label', `Ask ${spec.agent_role} about this cell`);
    const header = html('div', 'aif-cell-agent-header');
    const state = html('span', 'aif-cell-agent-state', 'HANDING OFF');
    header.append(
      html('span', 'aif-cell-agent-kicker', 'CELL AGENT'),
      html('strong', 'aif-cell-agent-role', spec.agent_role),
      state
    );
    const contract = html('div', 'aif-cell-agent-contract', `Inputs: ${spec.inputs.join(', ') || 'not specified'}  →  Outputs: ${spec.outputs.join(', ') || 'cell result'}  ·  Reports to: ${spec.reports_to}`);
    const controls = html('div', 'aif-cell-agent-controls');
    const question = document.createElement('input');
    question.className = 'aif-cell-agent-input';
    question.placeholder = 'Ask or refine this cell…';
    question.setAttribute('aria-label', `Ask ${spec.agent_role}`);
    const ask = html('button', 'aif-cell-agent-ask', 'ASK AGENT') as HTMLButtonElement;
    ask.type = 'button';
    const refine = html('button', 'aif-cell-agent-refine', 'REFINE CELL') as HTMLButtonElement;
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
    const applyRevision = html('button', 'aif-cell-agent-apply', 'APPLY REVISION') as HTMLButtonElement;
    const discardRevision = html('button', 'aif-cell-agent-discard', 'DISCARD') as HTMLButtonElement;
    applyRevision.type = 'button';
    discardRevision.type = 'button';
    revisionControls.append(applyRevision, discardRevision);
    revision.append(revisionSummary, revisionPreview, revisionControls);
    const clarify = buildClarificationBlock();
    let pendingRevision: { code: string; summary: string; baseCode: string; request: string } | null = null;
    let closePlannerReview: (() => void) | null = null;
    const cellSource = (): string => codeModel?.sharedModel?.getSource?.() || '';
    const leavePlannerReview = (): void => {
      closePlannerReview?.();
      closePlannerReview = null;
      applyRevision.hidden = false;
    };
    const dropStaleRevision = (): void => {
      leavePlannerReview();
      pendingRevision = null;
      revision.hidden = true;
      response.hidden = false;
      response.textContent = 'This cell changed after the revision was proposed, so the revision was not applied. Refine again to get a new one.';
      state.textContent = 'READY';
      onActivity(`${spec.agent_role} → High-level planner: stale revision dropped for ${spec.title}`);
    };
    const commitRevision = (code: string): void => {
      codeModel.sharedModel.setSource(code);
      void panel?.context.save();
      markApplied();
    };
    const markApplied = (): void => {
      response.hidden = false;
      response.textContent = 'Revision applied to this native Jupyter cell. Run it and any affected later cells to verify the result.';
      revision.hidden = true;
      state.textContent = 'APPLIED';
      onActivity(`${spec.agent_role} → High-level planner: approved revision applied to ${spec.title}`);
      pendingRevision = null;
    };
    // An answer never edits code. This turns it into a normal reviewed revision,
    // so a change to later results still goes through the planner.
    let lastAnswer: { question: string; answer: string } | null = null;
    const reviseFromAnswer = html('button', 'aif-cell-agent-revise-answer', 'REVISE CELL FROM THIS ANSWER') as HTMLButtonElement;
    reviseFromAnswer.type = 'button';
    reviseFromAnswer.hidden = true;
    const askQuestion = async (): Promise<void> => {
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
      } catch (error) {
        response.textContent = `Cell agent unavailable. No answer returned${error instanceof Error ? `: ${error.message}` : '.'}`;
        state.textContent = 'UNAVAILABLE';
        onActivity(`${spec.agent_role} → High-level planner: no response was returned for ${spec.title}`);
      } finally {
        ask.disabled = false;
      }
    };
    // `answered` is set only for the second request, after the user picks an
    // option: it carries the original instruction so the input box can change.
    const refineCell = async (answered?: CellClarificationAnswer & { request: string }): Promise<void> => {
      const text = answered?.request || question.value.trim() || 'Improve this cell while preserving its purpose, inputs, outputs, and notebook-native behavior.';
      const currentCode = codeModel?.sharedModel?.getSource?.() || '';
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
      } catch (error) {
        pendingRevision = null;
        response.textContent = `Cell revision unavailable. The current cell is unchanged${error instanceof Error ? `: ${error.message}` : '.'}`;
        state.textContent = 'UNAVAILABLE';
        onActivity(`${spec.agent_role} → High-level planner: revision was not returned for ${spec.title}`);
      } finally {
        ask.disabled = false;
        refine.disabled = false;
      }
    };
    applyRevision.addEventListener('click', async () => {
      const candidate = pendingRevision;
      if (!candidate || !codeModel?.sharedModel?.setSource) return;
      if (cellSource() !== candidate.baseCode) {
        dropStaleRevision();
        return;
      }
      applyRevision.disabled = true;
      try {
        // Re-check at click time: later cells may have changed since the proposal.
        const review = await assessRevisionWithNotebookKernel(panel, spec, candidate.baseCode, candidate, downstreamCellsAfter(panel, codeModel), isVersionedCell(codeModel));
        if (pendingRevision !== candidate) return;
        if (cellSource() !== candidate.baseCode) {
          dropStaleRevision();
          return;
        }
        if (!review.requires_review) {
          // Saved as a new variant of the step (the store writes the cell);
          // a cell outside the plan just gets the code.
          await onRevisionApplied({ stepId: spec.id, title: spec.title, code: candidate.code, request: candidate.request }, () => commitRevision(candidate.code));
          if (pendingRevision === candidate) markApplied();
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
            if (pendingRevision !== candidate) return false;
            if (cellSource() !== candidate.baseCode) {
              dropStaleRevision();
              return false;
            }
            closePlannerReview = null;
            applyRevision.hidden = false;
            if (choice === 'revision') {
              commitRevision(candidate.code);
            } else if (choice === 'branch') {
              // The stories store writes this cell and its downstream updates together.
              pendingRevision = null;
              revision.hidden = true;
              response.textContent = 'Trying this revision in a new workflow. Run the cells to verify its results.';
              state.textContent = 'NEW WORKFLOW';
              onActivity(`High-level planner → ${spec.agent_role}: new workflow requested from ${spec.title}`);
            } else {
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
            if (pendingRevision !== candidate) return;
            state.textContent = 'REVIEW';
            response.textContent = 'Planner review closed. The native cell is unchanged; reopen the review or discard the revision.';
          }
        });
      } catch (error) {
        response.hidden = false;
        response.textContent = `Could not reassess this revision, so it was not applied${error instanceof Error ? `: ${error.message}` : '.'}`;
      } finally {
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
      if (!lastAnswer) return;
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
      if (!agentPanel.hidden) question.focus();
    });
    window.setTimeout(() => {
      if (state.textContent === 'HANDING OFF') {
        state.textContent = 'READY';
      }
    }, 500 + index * 120);
  });
}

function markNativeBranchCells(panel: NotebookPanel | null): void {
  const notebook = panel?.content.node;
  if (!notebook) return;
  const widgets = ((panel?.content as any)?.widgets || []) as any[];
  const domCells = Array.from(notebook.querySelectorAll('.jp-Cell')) as HTMLElement[];
  widgets.forEach((widget, index) => {
    const cellNode = (widget?.node as HTMLElement | undefined) || domCells[index];
    if (!cellNode) return;
    const metadata = widget?.model?.metadata;
    const value = typeof metadata?.get === 'function' ? metadata.get('aif') : metadata?.aif;
    const text = cellNode.textContent || '';
    const branchCell = Boolean(value && typeof value === 'object' && value.branch)
      || /Branch\s+\d+\s+·/i.test(text);
    if (branchCell) cellNode.classList.add('aif-branch-native-cell');
  });
}

function buildPromptCard(input: HTMLInputElement, send: HTMLButtonElement): HTMLElement {
  const card = html('div', 'aif-prompt-card');
  const copy = html('div', 'aif-prompt-copy');
  copy.append(html('div', 'aif-eyebrow', 'GLOBAL PROMPT'), input);
  card.append(copy, send);
  return card;
}

function createPrompt(panel: NotebookPanel | null, hostNode?: HTMLElement): HTMLElement {
  const shell = html('section', 'aif-global-prompt');
  shell.setAttribute('aria-label', 'AI-first notebook global prompt');
  // The prompt lives inside the notebook's node. The notebook's keydown handler
  // (_ensureFocus) moves focus to the active cell on every key press, so the
  // prompt could not be typed into once cells existed. Keep these events here.
  ['keydown', 'mousedown', 'focusin'].forEach(type => shell.addEventListener(type, event => event.stopPropagation()));

  const topbar = html('div', 'aif-topbar');
  const status = html('span', 'aif-kernel-status');
  status.append(html('span', 'aif-status-dot'), html('span', 'aif-status-text', 'Idle'));
  topbar.append(
    html('strong', 'aif-brand', 'Jupyter'),
    html('span', 'aif-notebook-name', panel?.context.path.split('/').pop() || EXPERIMENT_NOTEBOOK),
    html('span', 'aif-supervisor', 'High-level planner'),
    status
  );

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
  thinkingCopy.append(
    html('strong', '', 'Thinking about the notebook…'),
    html('span', '', 'No cells have been created yet.')
  );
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
  const confirmPlan = html('button', 'aif-confirm-plan', 'CREATE NEXT CELL') as HTMLButtonElement;
  planCard.append(planTitle, planSteps, confirmPlan);

  const workflow = html('div', 'aif-workflow');
  workflow.hidden = true;
  const decision = html('div', 'aif-decision-point');
  const decisionCopy = html('div', 'aif-decision-copy');
  decisionCopy.append(
    html('span', 'aif-cell-label', 'DECISION POINT'),
    html('strong', '', ''),
    html('span', 'aif-cell-meta', '')
  );
  const compare = html('button', 'aif-compare', 'COMPARE EXPERIMENTS');
  decision.append(decisionCopy, compare);
  decision.hidden = true;

  const branches = html('div', 'aif-branches');
  branches.hidden = true;

  const annotation = html('div', 'aif-annotation');
  annotation.append(
    html('strong', '', 'Start with one question'),
    html('span', '', 'The notebook opens with a single global prompt and no competing controls.')
  );
  annotation.hidden = true;
  content.append(empty, thinking, activity, acknowledgements, planCard, workflow, decision, branches, annotation);
  shell.append(topbar, content);

  const notebook = hostNode || panel?.content.node;
  if (!notebook) throw new Error('Notebook host node is not available');
  notebook.classList.add('aif-notebook-host', 'aif-awaiting-prompt');
  notebook.style.position = 'relative';
  notebook.prepend(shell);
  // Planner surfaces sit on the panel, outside Jupyter's windowed cell scroller,
  // so they keep their own scrolling and do not move with the notebook.
  const plannerHost = panel?.node || notebook;
  // Planner pages start below the toolbar and the navigation bar.
  const toolbarHeight = (): number => {
    if (!panel) return 0;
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
  let proposedBranches: Branch[] = [];
  let proposedWorkflow: WorkflowCell[] = [];
  let proposedDecisionPoint = { title: '', description: '', action: '' };
  let showDecisionPoint = false;
  let comparisonRequested = false;
  let activeCellIndex = 0;
  let activeAgentSpecs: CellAgentSpec[] = [];
  let stage = 'prompt';
  let pendingRequest = '';
  let cancelActiveReview: (() => void) | null = null;
  let activePlan: VersionPlan = { request: '', title: '', steps: [] };
  let creatingFullPlan = false;

  const setActivity = (message: string): void => {
    activity.hidden = false;
    activity.textContent = message;
  };


  // One review at a time: opening another returns the earlier cell to REVIEW.
  const openPlannerReview = (handoff: PlannerHandoff): (() => void) => {
    cancelActiveReview?.();
    let closePage = (): void => undefined;
    const close = (): void => {
      if (cancelActiveReview !== cancel) return;
      cancelActiveReview = null;
      closePage();
      syncNav();
    };
    const cancel = (): void => {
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
        if (applied) void versions.applyCells(base, versions.snapshot(), label, 'review', true);
      },
      onBranch: async updates => {
        const base = versions.snapshot();
        const latest = new Map(base.cells.map(cell => [cell.key, cell.code]));
        const stale = review.graph.nodes.some(node => node.id in updates && latest.get(node.id) !== node.code);
        if (stale) return 'A later cell changed during this review. Suggest downstream cells again.';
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

  const renderAcknowledgements = (entries: Array<{ label: string; status: string }>): void => {
    acknowledgements.replaceChildren();
    entries.forEach(entry => {
      const item = html('span', 'aif-agent-acknowledgement');
      item.append(html('strong', '', entry.label), html('span', '', entry.status));
      acknowledgements.append(item);
    });
    acknowledgements.hidden = entries.length === 0;
  };

  const revealNativeNotebook = (specs: CellAgentSpec[]): void => {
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
  panel?.content.model?.cells.changed.connect(() => {
    window.clearTimeout(redecorateTimer);
    redecorateTimer = window.setTimeout(() => {
      if (notebook.classList.contains('aif-native-notebook')) {
        decorateNotebookCells(panel, activeAgentSpecs, setActivity, openPlannerReview, saveRevisionAsVariant);
      }
    }, 300);
  });

  const syncPromptBox = (): void => {
    const asking = !activePlan.steps.length && !planWorkspace.isOpen();
    stateLabel.hidden = !asking;
    promptCard.hidden = !asking;
    empty.hidden = !asking || stage !== 'prompt';
  };

  const setStage = (nextStage: string): void => {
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
    status.querySelector('.aif-status-text')!.textContent = nextStage === 'thinking' ? 'Busy' : 'Idle';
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
    if (nextStage === 'branches') window.setTimeout(() => markNativeBranchCells(panel), 100);
    syncNav();
  };

  const renderBranches = (): void => {
    branches.replaceChildren();
    branches.append(html('div', 'aif-branches-heading', 'PARALLEL IMPLEMENTATIONS · DECISION TREE'));
    const grid = html('div', 'aif-branch-grid');
    const root = html('div', 'aif-branch-tree-root');
    root.append(
      html('span', 'aif-branch-tree-root-kicker', 'SHARED INPUT'),
      html('strong', 'aif-branch-tree-root-title', 'Decision point · independent experiment lanes'),
      html('span', 'aif-branch-tree-root-meta', `One notebook context → ${proposedBranches.length} branch kernels`)
    );
    grid.append(root);
    const laneGrid = html('div', 'aif-branch-tree-branches');
    laneGrid.style.setProperty('--branch-count', String(Math.max(1, proposedBranches.length)));
    proposedBranches.forEach((branch, index) => {
      const card = html('article', 'aif-branch-tree-lane');
      const branchLabel = index < 26 ? String.fromCharCode(65 + index) : String(index + 1);
      const cardHeader = html('div', 'aif-branch-tree-lane-header');
      cardHeader.append(
        html('span', 'aif-branch-label', `BRANCH ${branchLabel}`),
        html('span', 'aif-branch-kernel', `● KERNEL · BRANCH ${branchLabel}`),
        html('span', 'aif-branch-state', 'READY')
      );
      card.style.animationDelay = `${index * 90}ms`;
      const cellStack = html('div', 'aif-branch-tree-row');
      const branchCells = branch.cells?.length ? branch.cells : [{ title: branch.label, purpose: branch.hypothesis, code: branch.code }];
      branchCells.forEach((branchCell, cellIndex) => {
        const cell = html('article', 'aif-branch-tree-node');
        cell.dataset.branch = branch.label;
        cell.dataset.cell = String(cellIndex + 1);
        const kernel = html('span', 'aif-branch-node-kernel', '●');
        kernel.title = `Kernel · branch ${branchLabel}`;
        const nodeBody = html('div', 'aif-branch-node-body');
        const cellHeader = html('div', 'aif-branch-notebook-cell-header');
        cellHeader.append(
          html('span', 'aif-branch-cell-number', `CELL ${String(cellIndex + 1).padStart(2, '0')}`),
          html('span', 'aif-branch-cell-status', 'READY')
        );
        const cellCode = document.createElement('pre');
        cellCode.className = 'aif-branch-cell-code';
        cellCode.textContent = branchCell.code;
        const cellAgent = html('button', 'aif-branch-cell-agent', 'ASK LLM ABOUT CELL') as HTMLButtonElement;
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
          } catch (error) {
            cellResponse.textContent = `Cell agent unavailable. No answer returned${error instanceof Error ? `: ${error.message}` : '.'}`;
          } finally {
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
    branches.append(
      grid,
      html('div', 'aif-result-row', 'Result comparison  ·  shared input  →  independent outcomes'),
      buildBranchComparison(panel, comparableBranches(proposedBranches), [], setActivity)
    );
  };

  const renderWorkflow = (): void => {
    (decision.querySelector('strong') as HTMLElement).textContent = proposedDecisionPoint.title;
    (decision.querySelector('.aif-cell-meta') as HTMLElement).textContent = proposedDecisionPoint.description;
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

  const materializeNextCell = async (): Promise<void> => {
    const cell = proposedWorkflow[activeCellIndex];
    if (!cell) {
      showDecisionPoint = comparisonRequested;
      setStage('workflow');
      return;
    }
    setStage('thinking');
    setActivity(`High-level planner → ${cell.agent_role || 'notebook specialist'}: assigning the next cell.`);
    await new Promise(resolve => window.setTimeout(resolve, 700));
    let generatedCell: WorkflowCell;
    try {
      setActivity(`${cell.agent_role || 'Notebook specialist'} → High-level planner: generating cell ${activeCellIndex + 1}.`);
      generatedCell = await generateCellWithNotebookKernel(panel, pendingRequest, cell, proposedWorkflow.slice(0, activeCellIndex).map(previous => previous.id));
    } catch (error) {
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
    setActivity(
      activeCellIndex >= proposedWorkflow.length
        ? `${spec.agent_role} → High-level planner: ${spec.title} is ready. Review or run the cell before comparing experiments.`
        : `${spec.agent_role} → High-level planner: ${spec.title} is ready. Review or run it, then create the next cell when ready.`
    );
    planTitle.textContent = activeCellIndex < proposedWorkflow.length
      ? `Next cell: ${proposedWorkflow[activeCellIndex].title}`
      : 'Sequential workflow ready for review';
    planSteps.replaceChildren();
    if (activeCellIndex < proposedWorkflow.length) {
      planSteps.append(
        html('li', '', `Use the outputs from “${cell.title}” as notebook context.`),
        html('li', '', `Review and approve “${proposedWorkflow[activeCellIndex].title}” as the next cell.`),
        html('li', '', 'No later cells will be created until you approve this one.')
      );
    } else {
      planSteps.append(
        html('li', '', 'The proposed sequential cells are now present one at a time.'),
        html('li', '', 'Run, edit, or ask a cell companion about each cell before continuing.'),
        html('li', '', comparisonRequested ? 'The explicit experiment decision point is now available.' : 'No experiment branches were created.')
      );
    }
    revealNativeNotebook(activeAgentSpecs);
    // Creating a planned cell is not a decision; it joins the current checkpoint.
    if (!creatingFullPlan) void versions.sync('Created a cell');
  };

  // Writes the cells a not-built workflow is missing, in step order. A failure
  // keeps what was written so far; Build again retries the rest.
  const buildWorkflow = async (): Promise<void> => {
    const state = versions.stepState();
    // What this build is for; nothing is written if another workflow or variant is current when it ends.
    const storyId = state.active;
    if (!storyId) return;
    const variants = { ...state.picks };
    const codes: Record<string, string> = {};
    for (const [index, step] of activePlan.steps.entries()) {
      const info = state.steps[step.id];
      const variant = info?.variants[state.picks[step.id]];
      if (!info || !variant || variant.has_code) continue;
      const approach = info.order.length > 1 ? `${variant.name}: ${variant.description}` : undefined;
      setActivity(`Writing ${step.title} for ${versions.location()}. A local model can take a minute or more.`);
      try {
        const cell = await generateCellWithNotebookKernel(panel, pendingRequest || activePlan.request, { ...step, code: '', approach }, activePlan.steps.slice(0, index).map(item => item.id));
        codes[step.id] = cell.code;
      } catch (error) {
        setActivity(`Stopped at ${step.title}: ${error instanceof Error ? error.message : 'the cell agent failed'}. Cells already written are kept; click Build again to retry.`);
        break;
      }
    }
    // A step whose code is saved but whose cell was deleted needs no model call:
    // the checkout after writeMissing puts its cell back.
    const statuses = stepStatuses();
    const restored = activePlan.steps.filter(step => statuses[step.id] === 'missing' && !(step.id in codes)
      && state.steps[step.id]?.variants[state.picks[step.id]]?.has_code).length;
    const written = Object.keys(codes).length;
    if (!written && !restored) return;
    const failed = await versions.writeMissing(codes, storyId, variants);
    if (failed) return;
    const total = written + restored;
    setActivity(`${versions.location()}: ${written ? 'wrote' : 'put back'} ${total} cell${total === 1 ? '' : 's'}. Run them to see its results.`);
  };

  const refreshPlanCard = (): void => {
    const next = proposedWorkflow[activeCellIndex];
    if (!next) planCard.hidden = true;
    planTitle.textContent = next ? `Next cell: ${next.title}` : 'Sequential workflow ready for review';
    planSteps.replaceChildren(
      html('li', '', next ? `Review and approve “${next.title}” as the next cell.` : 'All planned cells are in this workflow.'),
      html('li', '', 'Rerun cells after switching workflows to rebuild variables and outputs.')
    );
  };

  // Rebuilds planner state from a saved version; the notebook is already updated.
  const restoreVersionState = (version: SavedVersion): void => {
    planWorkspace.hide();
    pendingRequest = version.plan.request;
    activePlan = { ...version.plan, steps: version.plan.steps.map(step => ({ ...step })) };
    const cellsByKey = new Map(version.cells.map(cell => [cell.key, cell]));
    proposedWorkflow = activePlan.steps.map(step => ({ ...step, code: cellsByKey.get(step.id)?.code ?? step.code }));
    proposedDecisionPoint = version.plan.decision_point || { title: '', description: '', action: '' };
    proposedBranches = [];
    comparisonRequested = isExplicitComparisonRequest(pendingRequest);
    let built = 0;
    while (built < proposedWorkflow.length && cellsByKey.has(proposedWorkflow[built].id)) built += 1;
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

  const materializeApprovedPlan = async (steps: PlanStep[], mode: PlanMode, decisionPoint: DecisionPoint, choice?: WorkflowChoice): Promise<void> => {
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
        if (activeCellIndex === before) break;
      }
    } finally {
      creatingFullPlan = false;
    }
    if (mode === 'full' && activeCellIndex > 0) {
      await versions.sync('Created cells');
    }
  };

  let navTimer: number | undefined;
  const queueNavSync = (): void => {
    window.clearTimeout(navTimer);
    navTimer = window.setTimeout(() => syncNav(), 120);
  };

  if (panel) kernelWaitNotices.set(panel, purpose => setActivity(`Waiting for the running cell to finish, then the ${purpose} goes ahead…`));
  const versions = createStoryManager({
    panel: panel as NotebookPanel,
    call: request => callPlannerReview(panel, 'stories_operation_in_notebook', request, 'workflow change', MODEL_TIMEOUT_MS, 'stories'),
    getPlan: () => ({ ...activePlan, steps: activePlan.steps.map(step => ({ ...step })) }),
    onActivity: setActivity,
    beforeCheckout: () => cancelActiveReview?.(),
    onCheckedOut: version => restoreVersionState(version),
    onHistoryChange: queueNavSync
  });

  // Writes new code first, so a model failure leaves the notebook untouched.
  const applyApprovedRevision = async (revision: ApprovedRevision, newBranch: boolean): Promise<string | null> => {
    try {
      const before = versions.snapshot();
      const effects = await callPlannerReview(panel, 'plan_effects_in_notebook', {
        before: activePlan.steps,
        after: revision.steps,
        cell_keys: before.cells.map(cell => cell.key)
      }, 'plan effects', 15000, 'plan_session') as PlanEffects;
      if (JSON.stringify(effects) !== JSON.stringify(revision.effects)) return 'The notebook cells changed after this proposal. Ask for the change again.';
      const steps = revision.steps.map(step => ({ ...step }));
      const written = new Map<string, string>();
      for (const id of effects.generate) {
        const index = steps.findIndex(step => step.id === id);
        const generated = await generateCellWithNotebookKernel(
          panel,
          `${activePlan.request}\nRequested plan change: ${revision.instruction}`,
          { ...steps[index], code: '' },
          steps.slice(0, index).map(step => step.id)
        );
        written.set(id, generated.code);
        steps[index] = { ...steps[index], code: generated.code };
      }
      const base = versions.snapshot();
      if (JSON.stringify(base.cells.map(cell => cell.key)) !== JSON.stringify(before.cells.map(cell => cell.key))) {
        return 'The notebook cells changed while the new code was being written. Ask for the change again.';
      }
      const existing = new Map(base.cells.map(cell => [cell.key, cell]));
      const planned = new Set(activePlan.steps.map(step => step.id));
      const cells: VersionCell[] = [];
      steps.forEach((step, index) => {
        const current = existing.get(step.id);
        const code = written.get(step.id) ?? current?.code;
        if (code === undefined) return;
        steps[index] = { ...step, code };
        cells.push({ key: step.id, title: step.title, code, aif: { ...cellAgentSpec(step, step.id) }, output: written.has(step.id) ? '' : current?.output || '' });
      });
      // Extra generated cells outside this plan are not the revision's to remove.
      cells.push(...base.cells.filter(cell => !planned.has(cell.key) && !cells.some(item => item.key === cell.key)));
      const candidate = { plan: { ...activePlan, steps, decisions: activePlan.decisions }, cells };
      const label = `Plan revision: ${revision.summary}`.slice(0, 90);
      if (newBranch && await versions.saveAsNew()) return 'A new workflow could not be saved, so the plan was not changed.';
      const applied = await versions.applyCells(base, candidate, label, 'review', true);
      if (!applied) return 'The plan change could not be saved.';
      // Later steps written for code this change replaced now show ⚠ in the Steps panel;
      // say so here, since the planner page does not show that panel.
      const number = (id: string): string => {
        const index = steps.findIndex(step => step.id === id);
        return index < 0 ? id : `${'①②③④⑤⑥⑦⑧⑨⑩'[index] || `(${index + 1})`} ${steps[index].title}`;
      };
      const warned = Object.entries(versions.stepState().warningSources).flatMap(([stepId, sources]) =>
        sources.filter(source => written.has(source.upstream)).map(source => ({ step: number(stepId), upstream: number(source.upstream) })));
      const hint = adaptHint(warned);
      const note = `Plan updated${newBranch ? ` in a new workflow (${versions.location()})` : ''}. ${written.size ? 'Use the Run button above to rebuild the results.' : 'No cell code changed.'}${hint ? ` ${hint}` : ''}`;
      setActivity(`${note}`);
      if (activeCellIndex > 0) planWorkspace.showOverview(activePlan.request, activePlan.title, activePlan.steps, overviewView(), toolbarHeight(), note);
      syncNav();
      return null;
    } catch (error) {
      return error instanceof Error ? error.message : 'The revision could not be applied.';
    }
  };

  const planWorkspace = createPlanWorkspace(
    plannerHost,
    (entryPoint, request, purpose, timeoutMs) => callPlannerReview(panel, entryPoint, request, purpose, timeoutMs, 'plan_session'),
    {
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
    }
  );

  const nbPanel = panel as NotebookPanel;
  const runs = new Map<string, CellRun>();
  let runOrder = 0;
  let runningCells = false;

  const generatedCells = (): TrackedCell[] => {
    const found: TrackedCell[] = [];
    (nbPanel.content.model?.sharedModel.cells || []).forEach((cell: any) => {
      const aif = cell.getMetadata?.('aif');
      if (cell.cell_type === 'code' && aif?.id && !aif.branch) found.push({ id: cell.getId(), stepId: String(aif.id), source: String(cell.getSource()) });
    });
    return found;
  };
  const stepStatuses = () => computeStepStatuses(activePlan.steps, generatedCells(), runs);
  const staleCellIds = (): Set<string> => {
    const statuses = stepStatuses();
    // Running a step cannot help while a step it uses (directly or further up) has no cell yet.
    const blocked = new Set<string>();
    activePlan.steps.forEach(step => {
      if ((step.depends_on || []).some(id => statuses[id] === 'missing' || blocked.has(id))) blocked.add(step.id);
    });
    return new Set(generatedCells().filter(cell => statuses[cell.stepId] === 'stale' && !blocked.has(cell.stepId)).map(cell => cell.id));
  };
  // What "Run N cells that need it" runs: everything from the first cell that
  // is out of date to the end, as a top-to-bottom run would. A cell is out of
  // date if it is a step that needs a run, or one of the user's own cells below
  // a step that has not run since that step last ran (a cleanup cell between
  // steps, a final print). Steps that cannot run yet (an input step has no cell)
  // are left out.
  const runTargets = (): any[] => {
    const ids = staleCellIds();
    const statuses = stepStatuses();
    const stepOf = new Map(generatedCells().map(cell => [cell.id, cell.stepId]));
    const widgets = nbPanel.content.widgets as any[];
    const own = new Set(ownCellsFrom(nbPanel, 0));
    const firstStep = widgets.findIndex(widget => stepOf.has(widget.model.id));
    let lastStepRun = 0;
    let from = -1;
    for (let index = 0; index < widgets.length && from < 0; index += 1) {
      const id = widgets[index].model.id;
      if (stepOf.has(id)) {
        if (ids.has(id)) from = index;
        lastStepRun = Math.max(lastStepRun, runs.get(id)?.order ?? 0);
      } else if (own.has(widgets[index]) && firstStep >= 0 && index > firstStep && (runs.get(id)?.order ?? -1) < lastStepRun) {
        from = index;
      }
    }
    if (from < 0) return [];
    // Your own cells above step ① (imports, helpers) feed every step. When a
    // run is needed anyway, start at the first one that has not run in this
    // kernel, or changed since, as a top-to-bottom run would.
    const setupFirst = widgets.findIndex((widget, index) => index < (firstStep < 0 ? from : firstStep) && own.has(widget)
      && runs.get(widget.model.id)?.source !== String(widget.model.sharedModel.getSource()));
    if (setupFirst >= 0 && setupFirst < from) from = setupFirst;
    return widgets.slice(from).filter(widget => {
      const stepId = stepOf.get(widget.model.id);
      if (stepId) return ids.has(widget.model.id) || statuses[stepId] !== 'stale';
      return own.has(widget);
    });
  };
  // The cells the button's label counted; a click runs exactly these.
  let shownTargets: string[] = [];

  // A cell AI revision becomes a new variant of its step, named from the
  // request, and is picked in the current workflow.
  const saveRevisionAsVariant = async (
    revision: { stepId: string; title: string; code: string; request: string }, writeToCell: () => void
  ): Promise<void> => {
    if (!activePlan.steps.some(step => step.id === revision.stepId)) {
      writeToCell();
      return;
    }
    const name = variantNameFrom(revision.request, `${revision.title} (AI)`);
    const failed = await versions.addVariant(revision.stepId, revision.code, name, 'refine');
    if (failed) {
      writeToCell();
      void versions.sync(`Revised ${revision.title}`);
    } else {
      setActivity(`Saved “${name}” as a new variant of ${revision.title} in ${versions.location()}. Run the cell to see its result.`);
    }
  };

  const goToCell = (stepId: string): void => {
    planWorkspace.hide();
    if (stage === 'plan') setStage('workflow');
    const index = nbPanel.content.widgets.findIndex(widget => {
      const aif = widget.model.getMetadata('aif') as Record<string, unknown> | undefined;
      return widget.model.type === 'code' && aif?.id === stepId && !aif.branch;
    });
    if (index >= 0) {
      nbPanel.content.activeCellIndex = index;
      void nbPanel.content.scrollToCell(nbPanel.content.widgets[index]);
    }
    syncNav();
  };

  const overviewView = (): PlanOverview => ({
    statuses: stepStatuses(),
    // The first step without a cell: unwritten, failed, or deleted by hand.
    nextTitle: stage === 'thinking' || creatingFullPlan ? null : (() => {
      const statuses = stepStatuses();
      return activePlan.steps.find(step => statuses[step.id] === 'missing')?.title || null;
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
  const codeForStep = (stepId: string): string | null => versions.snapshot().cells.find(cell => cell.key === stepId)?.code ?? null;
  const cellWidgetForStep = (stepId: string): any => nbPanel.content.widgets.find(widget => {
    const aif = widget.model.getMetadata('aif') as Record<string, unknown> | undefined;
    return widget.model.type === 'code' && aif?.id === stepId && !aif.branch;
  });
  // Runs the changed step and every planned step after it, in plan order.
  const rerunFrom = async (stepId: string): Promise<void> => {
    const start = activePlan.steps.findIndex(step => step.id === stepId);
    const targets = activePlan.steps.slice(Math.max(start, 0)).map(step => cellWidgetForStep(step.id)).filter(Boolean);
    if (!targets.length || runningCells) return;
    runningCells = true;
    syncNav();
    try {
      const finished = await NotebookActions.runCells(nbPanel.content, targets, nbPanel.sessionContext);
      setActivity(finished ? `Reran ${targets.length} cell${targets.length === 1 ? '' : 's'} from the changed step. Check their outputs.` : 'A cell failed, so the cells after it were not run. Use CHECK DOWNSTREAM to get suggested fixes.');
    } catch (error) {
      setActivity(`Cells could not be run: ${error instanceof Error ? error.message : 'unknown error'}`);
    } finally {
      runningCells = false;
      syncNav();
    }
  };
  // Opens the downstream review for an upstream alternative switch: "before" is
  // the code the downstream step was written for, "after" is the code in use now.
  const checkDownstream = async (_stepId: string, source: WarningSource): Promise<void> => {
    const upstream = activePlan.steps.find(step => step.id === source.upstream);
    const builtCode = versions.variantCode(source.upstream, source.built_id) ?? undefined;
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
          if (choice === 'keep') void versions.pick(source.upstream, source.built_id);
          return true;
        },
        onCancelled: () => undefined
      });
    } catch (error) {
      setActivity(`Downstream review unavailable: ${error instanceof Error ? error.message : 'unknown error'}`);
    }
  };
  // The last comparison, reused when the compare page is reopened on exactly the same code.
  let lastComparison: { key: string; comparison: BranchComparison; at: number } | null = null;
  // Compare whole workflows: the one you are on first, then the others in order.
  // A workflow the planner suggested but nobody built is included: Run writes
  // its missing steps first (saved into it, without switching to it).
  const compareWorkflows = (): void => {
    const state = versions.stepState();
    const ordered = [...state.stories].sort((a, b) => Number(b.id === state.active) - Number(a.id === state.active));
    const missingTitles = new Map<ComparableBranch, string[]>();
    const columns = new Map<ComparableBranch, string>();
    const between = cellsBetweenSteps(nbPanel);
    // Each of the user's cells between steps goes after the nearest step above it that this workflow has.
    const anchorOf = (cell: BetweenCell, order: string[]): string | null => cell.stepsAbove.find(id => order.includes(id)) ?? null;
    const toBranch = (story: StoryInfo): ComparableBranch => {
      const { cells: stepCells, missing, order } = versions.workflowCells(story.id);
      const yours = (afterStep: string | null) => between
        .filter(cell => anchorOf(cell, order) === afterStep)
        .map(cell => ({ id: `your-cell-${cell.position}`, title: `Your cell ${cell.position}`, purpose: '', code: cell.code, inputs: [], outputs: [] }));
      const cells = [...yours(null), ...stepCells.flatMap(cell => [cell, ...yours(cell.id)])];
      const branch: ComparableBranch = {
        id: story.id,
        label: `${story.id} · ${story.name}`,
        hypothesis: story.pitch || story.path,
        cells: cells.map((cell, index) => ({ ...cell, depends_on: index ? [cells[index - 1].id] : [] }))
      };
      if (missing.length) missingTitles.set(branch, missing.map(item => String(item.contract.title)));
      const written = new Map(stepCells.map(cell => [cell.id, cell]));
      const unwrittenById = new Map(missing.map(item => [String(item.contract.id), String(item.contract.title)]));
      const show = (cell: { title: string; code: string }): string => `# ${cell.title}\n${cell.code}`;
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
    if (ending.length) notes.push(`Your own ${ending.length === 1 ? 'cell' : `${ending.length} cells`} after the last step ${ending.length === 1 ? 'runs' : 'run'} at the end of each workflow; "printed by your cells" shows what ${ending.length === 1 ? 'it' : 'they'} printed.`);
    const write = async (branch: ComparableBranch, onProgress: (message: string) => void): Promise<ComparableBranch | string> => {
      const story = versions.stepState().stories.find(item => item.id === branch.id);
      if (!story) return `${branch.id} no longer exists`;
      const { missing, picks } = versions.workflowCells(branch.id);
      const codes: Record<string, string> = {};
      for (const [index, item] of missing.entries()) {
        onProgress(`Writing ${branch.id}: ${item.contract.title} (${index + 1} of ${missing.length}). A local model can take a minute or more.`);
        try {
          const cell = await generateCellWithNotebookKernel(panel, pendingRequest || activePlan.request, { ...(item.contract as PlanStep), code: '', approach: item.approach }, item.before);
          codes[String(item.contract.id)] = cell.code;
        } catch (error) {
          return `${item.contract.title} could not be written: ${error instanceof Error ? error.message : 'the cell agent failed'}`;
        }
      }
      const failed = await versions.writeInto(branch.id, codes, picks);
      if (failed) return failed;
      onProgress(`Wrote ${missing.length} step${missing.length === 1 ? '' : 's'} into ${branch.id}. Running…`);
      setActivity(`Wrote ${branch.id}'s missing code (you are still on ${versions.location()}).`);
      return toBranch(story);
    };
    const current = state.stories.find(story => story.id === state.active);
    const key = JSON.stringify([branches.map(branch => [branch.id, branch.cells.map(cell => cell.code), missingTitles.get(branch) || []]), ending]);
    const previous = lastComparison?.key === key ? { comparison: lastComparison.comparison, at: lastComparison.at } : undefined;
    const body = branches.length >= 2
      ? buildBranchComparison(panel, branches, [], setActivity, undefined, undefined, {
        ending, unwritten: branch => missingTitles.get(branch) || [], columnCode: branch => columns.get(branch) ?? null, write, previous,
        // A comparison that wrote missing code changed the workflows, so it is keyed by the code it ran.
        onCompared: result => {
          const ran = JSON.stringify([ordered.map(toBranch).filter(branch => branch.cells.length || missingTitles.has(branch)).map(branch => [branch.id, branch.cells.map(cell => cell.code), missingTitles.get(branch) || []]), ending]);
          lastComparison = { key: ran, comparison: result, at: Date.now() };
        }
      })
      : null;
    if (!body) notes.push('At least two workflows are needed to compare.');
    comparePage.open({ title: current ? `${current.id} · ${current.name} vs. other workflows` : 'Workflows side by side', notes, body }, () => {
      comparePage.close();
      syncNav();
    });
    syncNav();
  };
  let planPanelShown = false;
  // After a workflow switch, outputs of cells that were not rerun since belong to the old workflow.
  let switchMark: { order: number; from: string } | null = null;
  let lastActive = versions.stepState().active;
  // Which variant each step uses, in step order: a workflow with the same picks
  // (e.g. one just made by Save as new) shows the same code, so its outputs still hold.
  const picksKey = (): string => {
    const state = versions.stepState();
    return JSON.stringify(state.storySteps.map(stepId => [stepId, state.picks[stepId]]));
  };
  let lastPicks = picksKey();
  versions.onChanged(() => {
    const active = versions.stepState().active;
    const picks = picksKey();
    if (lastActive && active && active !== lastActive && picks !== lastPicks) switchMark = { order: runOrder, from: lastActive };
    lastActive = active;
    lastPicks = picks;
  });
  const outputNote = (widget: any): string | null => {
    if (!switchMark || widget?.model?.type !== 'code' || !(widget.model.outputs?.length > 0)) return null;
    const run = runs.get(widget.model.id);
    if (run && run.order > switchMark.order) return null;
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
    kernelBusy: () => nbPanel.sessionContext.session?.kernel?.status === 'busy',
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
        const aif = item.model.getMetadata('aif') as Record<string, unknown> | undefined;
        return item.model.type === 'code' && aif?.id === stepId && !aif.branch;
      });
      const node = widget?.node;
      const panelNode = node?.querySelector('.aif-cell-agent-panel') as HTMLElement | null;
      const toggle = node?.querySelector('.aif-cell-agent-toggle') as HTMLButtonElement | null;
      if (panelNode?.hidden) toggle?.click();
      const question = node?.querySelector('.aif-cell-agent-input') as HTMLInputElement | null;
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
  const saveTab = html('button', 'aif-nav-save', 'Save as new workflow') as HTMLButtonElement;
  saveTab.addEventListener('click', async () => {
    const before = versions.location();
    const failed = await versions.saveAsNew();
    if (!failed) setActivity(`Now on ${versions.location()}, a copy of ${before}. The original stays as it was.`);
  });
  const undoButton = html('button', 'aif-nav-undo', 'Undo') as HTMLButtonElement;
  // Undoing a build removes cells or their code, so it takes a second click.
  const DESTRUCTIVE_UNDO = /^(New plan|Created cells|Created a cell|Built W\d+|Wrote W\d+'s code)$/;
  let undoArmed: number | undefined;
  const disarmUndo = (): void => {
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
    if (undoArmed !== undefined) disarmUndo();
    const failed = await versions.undo();
    if (!failed) setActivity(`Undid: ${label}. Rerun cells to rebuild results.`);
  });

  const planTab = html('button', 'aif-nav-tab', 'High-level planner') as HTMLButtonElement;
  const notebookTab = html('button', 'aif-nav-tab', 'Notebook') as HTMLButtonElement;
  const location = html('span', 'aif-nav-location');
  const runCells = html('button', 'aif-nav-run') as HTMLButtonElement;
  [planTab, notebookTab, undoButton, saveTab, runCells].forEach(item => { item.type = 'button'; });
  const nav = html('nav', 'aif-nav');
  nav.setAttribute('aria-label', 'Planner navigation');
  // Tabs (places to go) on the left; actions (things to do) on the right.
  nav.append(planTab, notebookTab, location, html('span', 'aif-plan-spacer'), undoButton, saveTab, runCells);

  function syncNav(): void {
    const comparing = comparePage.isOpen();
    const planOpen = planWorkspace.isOpen() || impactWorkspace.isOpen() || comparing;
    // The compare page belongs to neither tab, so neither is lit while it is open.
    planTab.classList.toggle('aif-nav-tab-on', planOpen && !comparing);
    notebookTab.classList.toggle('aif-nav-tab-on', !planOpen);
    planTab.title = activePlan.steps.length
      ? 'The full plan: chat with the planner, see every step, and revise the plan'
      : 'Ask the planner a question or describe what to build';
    location.textContent = versions.location();
    if (!runningCells) shownTargets = runTargets().map(widget => widget.model.id);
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
    if (undoArmed === undefined) undoButton.textContent = 'Undo';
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
    if (planPanel.isOpen()) planPanel.render();
    cellLinks.refresh();
  }

  planTab.addEventListener('click', () => {
    if (impactWorkspace.isOpen()) return;
    comparePage.close();
    if (activeCellIndex > 0) {
      planWorkspace.showOverview(activePlan.request, activePlan.title, activePlan.steps, overviewView(), toolbarHeight());
    } else if (planWorkspace.reopen(toolbarHeight())) {
      setStage('plan');
    } else if (activePlan.steps.length) {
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
    } else {
      // No plan yet: the planner page is where the first question is asked.
      planWorkspace.start(toolbarHeight());
    }
    syncNav();
  });
  notebookTab.addEventListener('click', () => {
    if (comparePage.isOpen()) {
      comparePage.close();
    } else if (impactWorkspace.isOpen()) {
      impactWorkspace.back();
    } else if (planWorkspace.isOpen()) {
      planWorkspace.hide();
      if (stage === 'plan') setStage(activeCellIndex > 0 ? 'workflow' : 'conversation');
    }
    syncNav();
  });
  runCells.addEventListener('click', async () => {
    const ids = new Set(shownTargets);
    const targets = nbPanel.content.widgets.filter(widget => ids.has(widget.model.id));
    if (!targets.length || runningCells) return;
    runningCells = true;
    syncNav();
    try {
      const finished = await NotebookActions.runCells(nbPanel.content, targets, nbPanel.sessionContext);
      setActivity(finished ? `Ran ${targets.length} cell${targets.length === 1 ? '' : 's'}.` : 'A cell failed, so the remaining cells were not run. Check its error in the notebook.');
    } catch (error) {
      setActivity(`Cells could not be run: ${error instanceof Error ? error.message : 'unknown error'}`);
    } finally {
      runningCells = false;
      syncNav();
    }
  });

  // Run records are kept for this browser tab per kernel, so reloading the
  // page while the same kernel runs keeps steps UP TO DATE. A restart or a new
  // kernel starts over, because its variables are gone.
  const runsKey = (): string | null => {
    const kernelId = nbPanel.sessionContext.session?.kernel?.id;
    return kernelId ? `aif-runs:${nbPanel.context.path}:${kernelId}` : null;
  };
  const saveRuns = (): void => {
    const key = runsKey();
    try {
      if (key) window.sessionStorage.setItem(key, JSON.stringify([...runs]));
    } catch {
      // Storage full or unavailable: statuses simply reset on reload.
    }
  };
  const restoreRuns = (): void => {
    const key = runsKey();
    try {
      const saved = key ? window.sessionStorage.getItem(key) : null;
      if (!saved) return;
      (JSON.parse(saved) as Array<[string, CellRun]>).forEach(([id, run]) => runs.set(id, run));
      runOrder = Math.max(runOrder, ...[...runs.values()].map(run => run.order));
    } catch {
      // A damaged record is ignored.
    }
  };
  restoreRuns();
  const onCellExecuted = (_sender: unknown, args: { notebook: unknown; cell: any; success: boolean }): void => {
    if (args.notebook !== nbPanel.content) return;
    runOrder += 1;
    runs.set(args.cell.model.id, { source: String(args.cell.model.sharedModel.getSource()), order: runOrder, ok: args.success });
    saveRuns();
    queueNavSync();
    // The user's own cell ran fine, but may show a value from a step that needs a run.
    const aif = args.cell.model.getMetadata?.('aif') as Record<string, unknown> | undefined;
    if (args.success && args.cell.model.type === 'code' && !aif?.id) {
      const statuses = stepStatuses();
      const codeByStep = new Map(generatedCells().map(cell => [cell.stepId, cell.source]));
      const warning = staleReadWarning(String(args.cell.model.sharedModel.getSource()), activePlan.steps
        .map((step, index) => ({ step, index }))
        .filter(({ step }) => codeByStep.has(step.id))
        .map(({ step, index }) => ({
          number: stepNumber(index),
          title: step.title,
          code: codeByStep.get(step.id) as string,
          outputs: step.outputs || [],
          stale: statuses[step.id] === 'stale'
        })));
      if (warning) setActivity(warning);
    }
  };
  const onKernelStatus = (_sender: unknown, state: string): void => {
    if (state !== 'restarting' && state !== 'autorestarting') return;
    runs.clear();
    // A restart keeps the kernel id, so drop its saved records too.
    saveRuns();
    queueNavSync();
  };
  const onKernelChanged = (): void => {
    runs.clear();
    restoreRuns();
    queueNavSync();
  };
  NotebookActions.executed.connect(onCellExecuted);
  nbPanel.sessionContext.statusChanged.connect(onKernelStatus);
  nbPanel.sessionContext.kernelChanged.connect(onKernelChanged);
  nbPanel.content.model?.contentChanged.connect(queueNavSync);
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
  let conversation: Array<{ role: 'user' | 'assistant'; content: string }> = [];
  let questionsAsked = 0;
  const MAX_QUESTIONS = 2;

  const submit = async (text?: string): Promise<void> => {
    const request = (text ?? input.value).trim();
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
      const described = isConcreteWorkflowRequest(conversation[0]?.content || request);
      const asking = turn.kind === 'clarification' && Boolean(turn.question) && mayAsk && !described;
      const needsPlan = !asking && ((turn.kind === 'plan' && turn.requires_confirmation) || isConcreteWorkflowRequest(request));
      if (!needsPlan) {
        if (asking) questionsAsked += 1;
        conversation.push({ role: 'assistant', content: answer });
        if (planWorkspace.isOpen()) planWorkspace.reply(answer);
        setStage('conversation');
        return;
      }
      const planRequest = conversation.reduce((textSoFar, item, index) => index === 0
        ? item.content
        : `${textSoFar}\n${item.role === 'assistant' ? 'Planner asked' : 'User answered'}: ${item.content}`, '');
      if (planWorkspace.isOpen()) planWorkspace.reply('Drafting a plan for review. A local model can take a minute or more.');
      setActivity('Drafting a plan for review. A local model can take a minute or more.');
      const draft = await callPlannerReview(panel, 'draft_plan_in_notebook', { request: planRequest }, 'plan draft', MODEL_TIMEOUT_MS, 'plan_session') as PlanDraft;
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
    } catch (error) {
      await minimumThinkingTime;
      const failure = `Planner unavailable. No notebook changes were made${error instanceof Error ? `: ${error.message}` : '.'}`;
      setActivity(failure);
      // Give the typed prompt back, so it can be sent again without retyping.
      if (text === undefined && !input.value) input.value = request;
      if (planWorkspace.isOpen()) planWorkspace.reply(failure, true);
      setStage('conversation');
    }
  };

  const compareExperiments = async (): Promise<void> => {
    if (!proposedBranches.length) {
      const stageBefore = stage;
      setStage('thinking');
      setActivity('Preparing experiment branches. A local model can take a minute or more.');
      try {
        proposedBranches = (await proposeWithNotebookKernel(panel, pendingRequest)).branches;
        if (!proposedBranches.length) throw new Error('The planner returned no branches');
      } catch (error) {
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
    if (version) restoreVersionState(version);
    // A notebook with no plan opens on the prompt box above the notebook.
    syncPromptBox();
  });
  return shell;
}

function asNotebookPanel(widget: Widget | null): NotebookPanel | null {
  const candidate = widget as any;
  if (!candidate?.content?.node) return null;
  const notebookNode = candidate.content.node as HTMLElement;
  if (!notebookNode.classList.contains('jp-Notebook') && !notebookNode.querySelector('.jp-Notebook')) return null;
  return candidate as NotebookPanel;
}

function findExperimentPanel(app: JupyterFrontEnd): NotebookPanel | null {
  const widgets = Array.from(app.shell.widgets('main'));
  const current = (app.shell as any).currentWidget as Widget | null;
  const currentPanel = asNotebookPanel(current);
  if (currentPanel && isExperimentNotebook(currentPanel)) return currentPanel;
  if (current && !widgets.includes(current)) widgets.push(current);
  for (const widget of widgets) {
    const panel = asNotebookPanel(widget);
    if (panel && isExperimentNotebook(panel)) return panel;
  }
  return null;
}

function closeDuplicateExperimentPanels(app: JupyterFrontEnd, active: NotebookPanel): void {
  const widgets = Array.from(app.shell.widgets('main'));
  widgets.forEach(widget => {
    const panel = asNotebookPanel(widget);
    if (!panel || panel === active || !isExperimentNotebook(panel)) return;
    if (panel.context.path === active.context.path) panel.close();
  });
}

function mountFromRenderedNotebook(app: JupyterFrontEnd): void {
  if (!document.body.textContent?.includes(EXPERIMENT_NOTEBOOK)) return;

  const panel = findExperimentPanel(app);
  if (!panel) return;
  closeDuplicateExperimentPanels(app, panel);
  const existingPrompt = document.querySelector('.aif-global-prompt') as HTMLElement | null;
  if (existingPrompt?.parentElement === panel.content.node) return;
  existingPrompt?.remove();
  void panel.context.ready.then(() => {
    if (!document.querySelector('.aif-global-prompt')) createPrompt(panel, panel.content.node);
  });
}

const plugin: JupyterFrontEndPlugin<void> = {
  id: PLUGIN_ID,
  autoStart: true,
  activate: (app: JupyterFrontEnd) => {
    const install = (panel: NotebookPanel): void => {
      if (!isExperimentNotebook(panel)) return;
      const attempt = (): void => {
        if (panel.content.node.querySelector('.aif-global-prompt')) return;
        createPrompt(panel);
      };
      void panel.context.ready.then(() => {
        attempt();
        window.setTimeout(attempt, 500);
        window.setTimeout(attempt, 1500);
      });
    };

    const scan = (): void => {
      const panel = findExperimentPanel(app);
      if (panel) {
        closeDuplicateExperimentPanels(app, panel);
        install(panel);
      }
      mountFromRenderedNotebook(app);
    };

    void app.restored.then(scan);
    app.shell.currentChanged?.connect((_sender, args) => {
      const panel = asNotebookPanel(args.newValue);
      if (panel) install(panel);
      mountFromRenderedNotebook(app);
    });

    const observer = new MutationObserver(() => mountFromRenderedNotebook(app));
    observer.observe(document.body, { childList: true, subtree: true });
    window.setTimeout(() => mountFromRenderedNotebook(app), 500);
    window.setTimeout(() => mountFromRenderedNotebook(app), 1500);
  }
};

export default plugin;
