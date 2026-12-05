// Planner page for a cell change that affects later cells. It shows the changed
// dependencies and lets the user continue or branch. Nothing is written to the
// notebook until one of the decision buttons is used.

export type ImpactNode = {
  id: string;
  title: string;
  code: string;
  managed: boolean;
  state: 'changed' | 'affected' | 'unaffected';
  changed_inputs: string[];
  required_outputs: string[];
};

export type ImpactGraph = {
  nodes: ImpactNode[];
  edges: Array<{ from: string; to: string; names: string[] }>;
};

export type ImpactBranch = {
  id: string;
  label: string;
  hypothesis: string;
  cells: Array<Record<string, unknown> & { id?: unknown; title: string; code: string }>;
};

export type ImpactReview = {
  reason: string;
  changed_names: string[];
  base_code: string;
  candidate_code: string;
  summary: string;
  compare_names: string[];
  branches: ImpactBranch[];
  cell_managed: boolean;
  graph: ImpactGraph;
};

export type ImpactResultRow = {
  name: string;
  state: string;
  left: { summary: string } | null;
  right: { summary: string } | null;
};

export type ImpactRequest = { title: string; request: string; review: ImpactReview };

export type ImpactActions = {
  onContinue: (rows: ImpactResultRow[]) => void;
  onKeep: (rows: ImpactResultRow[]) => void;
  // Returns an error message, or null after the branch is created.
  onBranch: (updates: Record<string, string>, rows: ImpactResultRow[]) => Promise<string | null>;
  onBack: () => void;
};

type Suggestion = {
  node: ImpactNode;
  code: string;
  summary: string;
  changed: boolean;
  error: string;
  include: boolean;
};

const REVISION_BRANCH_ID = 'apply-revision';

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

export function createImpactWorkspace(
  host: HTMLElement,
  deps: {
    suggest: (request: unknown) => Promise<{ code: string; summary: string; changed: boolean }>;
    comparison: (branches: ImpactBranch[], names: string[], onResults: (rows: ImpactResultRow[]) => void) => HTMLElement;
    top: () => number;
  }
): {
  open: (request: ImpactRequest, actions: ImpactActions) => () => void;
  back: () => void;
  isOpen: () => boolean;
} {
  const node = el('section', 'aif-plan-workspace aif-impact-workspace');
  node.setAttribute('aria-label', 'Downstream impact review');
  node.hidden = true;
  node.addEventListener('keydown', event => event.stopPropagation());
  host.append(node);

  // Suggestions survive leaving the page. The key covers everything they were
  // generated from, so any edit to these cells asks for fresh suggestions.
  let saved: { key: string; suggestions: Suggestion[] } | null = null;
  let leave: (() => void) | null = null;

  const open = (request: ImpactRequest, actions: ImpactActions): (() => void) => {
    const { review } = request;
    const savedKey = JSON.stringify([request.title, request.request, review.base_code, review.candidate_code, review.graph.nodes.map(item => [item.id, item.code])]);
    const affected = review.graph.nodes.filter(item => item.state === 'affected');
    const updatable = affected.filter(item => item.managed);
    const handWritten = affected.filter(item => !item.managed);
    let suggestions: Suggestion[] = saved?.key === savedKey ? saved.suggestions : [];
    if (!suggestions.length) saved = null;
    let rows: ImpactResultRow[] = [];
    let busy = false;

    const status = el('div', 'aif-version-status');
    status.setAttribute('role', 'status');
    status.hidden = true;
    const setStatus = (message: string, isError = false): void => {
      status.textContent = message;
      status.hidden = !message;
      status.classList.toggle('aif-version-status-error', isError);
    };

    const back = button('aif-plan-secondary', 'BACK TO NOTEBOOK', () => actions.onBack());
    const header = el('header', 'aif-plan-header');
    const heading = el('div', 'aif-plan-heading');
    heading.append(el('span', 'aif-plan-kicker', 'HIGH-LEVEL PLANNER · DOWNSTREAM IMPACT'), el('strong', 'aif-plan-title', `Revision to ${request.title}`));
    header.append(heading, el('span', 'aif-plan-spacer'), back);

    const changes = el('div', 'aif-impact-scroll');
    changes.append(el('p', 'aif-impact-reason', review.reason));
    if (review.changed_names.length) {
      const chips = el('div', 'aif-impact-chips');
      review.changed_names.forEach(name => chips.append(el('code', 'aif-impact-chip', name)));
      changes.append(el('span', 'aif-plan-kicker', 'CHANGED VARIABLES'), chips);
    }
    changes.append(
      el('span', 'aif-plan-kicker', 'CURRENT CODE'),
      el('pre', 'aif-version-code', review.base_code),
      el('span', 'aif-plan-kicker', 'PROPOSED CODE'),
      el('pre', 'aif-version-code', review.candidate_code),
      el('p', 'aif-plan-note', review.summary)
    );
    const changePane = el('section', 'aif-plan-pane');
    changePane.append(el('div', 'aif-plan-pane-head', 'WHAT CHANGED'), changes);

    const graph = el('div', 'aif-impact-graph');
    review.graph.nodes.forEach((item, index) => {
      if (index) {
        const incoming = review.graph.edges.filter(edge => edge.to === item.id);
        const names = Array.from(new Set(incoming.flatMap(edge => edge.names)));
        graph.append(el('div', `aif-impact-link${incoming.length ? ' aif-impact-link-active' : ''}`,
          incoming.length ? (names.length ? `uses changed ${names.join(', ')}` : 'may be affected') : 'not affected'));
      }
      const card = el('article', `aif-impact-node aif-impact-node-${item.state}`);
      const top = el('div', 'aif-impact-node-top');
      const badge = item.state === 'changed' ? 'REVISED' : item.state === 'affected' ? 'AFFECTED' : 'UNCHANGED';
      top.append(el('strong', '', item.title), el('span', 'aif-impact-badge', item.managed ? badge : `${badge} · HAND-WRITTEN`));
      card.append(top, el('pre', 'aif-impact-code', item.code));
      graph.append(card);
    });
    const suggestionList = el('div', 'aif-impact-suggestions');
    const comparison = el('div', 'aif-impact-comparison');
    const center = el('div', 'aif-impact-scroll');
    center.append(graph, suggestionList, el('span', 'aif-plan-kicker', 'COMPARE RESULTS'), comparison);
    const graphPane = el('section', 'aif-plan-pane aif-plan-graph-pane');
    graphPane.append(el('div', 'aif-plan-pane-head', 'DEPENDENCIES'), center);

    const renderComparison = (): void => {
      const updates = new Map(suggestions.filter(item => item.include && item.changed && !item.error).map(item => [item.node.id, item.code]));
      const branches = review.branches.map(branch => branch.id !== REVISION_BRANCH_ID ? branch : {
        ...branch,
        label: updates.size ? 'New workflow' : branch.label,
        cells: branch.cells.map(cell => updates.has(String(cell.id)) ? { ...cell, code: updates.get(String(cell.id)) as string } : cell)
      });
      rows = [];
      comparison.replaceChildren(deps.comparison(branches, [], next => { rows = next; }));
    };

    const continueButton = button('aif-plan-approve', 'APPLY IN THIS WORKFLOW', () => {
      saved = null;
      actions.onContinue(rows);
    });
    const suggestButton = button('aif-plan-apply', 'SUGGEST DOWNSTREAM CELLS', () => void suggest());
    const createButton = button('aif-plan-apply', 'TRY IN A NEW WORKFLOW', () => void createBranch());
    createButton.hidden = true;
    const keepButton = button('aif-plan-secondary', 'KEEP CURRENT CODE', () => {
      saved = null;
      actions.onKeep(rows);
    });

    const syncButtons = (): void => {
      const count = suggestions.filter(item => item.include && item.changed && !item.error).length;
      createButton.textContent = count ? `NEW WORKFLOW WITH ${count} UPDATE${count === 1 ? '' : 'S'}` : 'NEW WORKFLOW WITH THIS REVISION';
      createButton.hidden = !suggestions.length && updatable.length > 0;
      [continueButton, keepButton, back, createButton].forEach(item => { item.disabled = busy; });
      suggestButton.disabled = busy;
      suggestButton.hidden = !updatable.length;
      suggestButton.textContent = suggestions.length ? 'SUGGEST AGAIN' : 'SUGGEST DOWNSTREAM CELLS';
      if (!review.cell_managed) {
        suggestButton.hidden = true;
        createButton.hidden = true;
      }
    };

    const renderSuggestions = (): void => {
      suggestionList.replaceChildren();
      if (!suggestions.length) return;
      suggestionList.append(el('span', 'aif-plan-kicker', 'SUGGESTED DOWNSTREAM CELLS'));
      suggestions.forEach(item => {
        const card = el('article', 'aif-impact-suggestion');
        const top = el('label', 'aif-impact-suggestion-top');
        if (item.changed && !item.error) {
          const include = el('input');
          include.type = 'checkbox';
          include.checked = item.include;
          include.setAttribute('aria-label', `Include update to ${item.node.title}`);
          include.addEventListener('change', () => {
            item.include = include.checked;
            syncButtons();
            renderComparison();
          });
          top.append(include);
        }
        top.append(el('strong', '', item.node.title));
        card.append(top);
        if (item.error) {
          card.append(el('p', 'aif-compare-error', `${item.error} This cell will stay as written.`));
        } else if (!item.changed) {
          card.append(el('p', 'aif-plan-note', 'No update needed.'));
        } else {
          const columns = el('div', 'aif-compare-columns');
          [['CURRENT', item.node.code], ['SUGGESTED', item.code]].forEach(([label, code]) => {
            const column = el('div', 'aif-impact-code-column');
            column.append(el('span', 'aif-plan-kicker', label), el('pre', 'aif-version-code', code));
            columns.append(column);
          });
          card.append(el('p', 'aif-plan-note', item.summary), columns);
        }
        suggestionList.append(card);
      });
    };

    async function suggest(): Promise<void> {
      busy = true;
      suggestions = [];
      saved = null;
      renderSuggestions();
      syncButtons();
      const prior: Array<{ title: string; code: string }> = [];
      for (const [index, item] of updatable.entries()) {
        setStatus(`Reviewing ${item.title} (${index + 1} of ${updatable.length})…`);
        try {
          const result = await deps.suggest({
            request: request.request,
            changed_title: request.title,
            before_code: review.base_code,
            after_code: review.candidate_code,
            summary: review.summary,
            cell: { id: item.id, title: item.title, code: item.code, changed_inputs: item.changed_inputs, required_outputs: item.required_outputs },
            prior_updates: prior
          });
          suggestions.push({ node: item, code: result.code, summary: result.summary, changed: result.changed, error: '', include: result.changed });
          if (result.changed) prior.push({ title: item.title, code: result.code });
        } catch (error) {
          suggestions.push({ node: item, code: item.code, summary: '', changed: false, error: error instanceof Error ? error.message : 'No suggestion returned.', include: false });
        }
        renderSuggestions();
      }
      busy = false;
      saved = { key: savedKey, suggestions };
      const updates = suggestions.filter(item => item.changed).length;
      const failed = suggestions.filter(item => item.error).length;
      setStatus(`${updates} suggested update${updates === 1 ? '' : 's'}${failed ? `, ${failed} could not be generated` : ''}. Review them before creating the new workflow.`, failed > 0);
      syncButtons();
      renderComparison();
      suggestionList.scrollIntoView({ block: 'start' });
    }

    async function createBranch(): Promise<void> {
      busy = true;
      syncButtons();
      setStatus('Creating the new workflow…');
      const updates = Object.fromEntries(suggestions.filter(item => item.include && item.changed && !item.error).map(item => [item.node.id, item.code]));
      const problem = await actions.onBranch(updates, rows);
      if (problem) setStatus(problem, true);
      else saved = null;
      busy = false;
      syncButtons();
    }

    const decisions = el('div', 'aif-impact-scroll');
    const currentOption = el('article', 'aif-impact-option');
    currentOption.append(
      el('strong', '', 'Apply in this workflow'),
      el('p', 'aif-plan-note', 'Use this revision as a new variant in the current workflow. Later cells keep their code, so rerun and check them.'),
      continueButton
    );
    const branchOption = el('article', 'aif-impact-option aif-impact-option-primary');
    branchOption.append(
      el('strong', '', 'Try it in a new workflow'),
      el('p', 'aif-plan-note', 'Keep the current workflow as it is: save a copy and try this revision there, with suggested updates to later cells.')
    );
    if (!review.cell_managed) {
      branchOption.append(el('p', 'aif-version-action-note', 'This cell is hand-written, so it is not part of any workflow and cannot start a new one.'));
    } else if (!updatable.length) {
      branchOption.append(el('p', 'aif-version-action-note', 'The affected cells are hand-written, so no updates can be suggested. You can still try this revision in a new workflow.'));
    }
    if (handWritten.length) {
      branchOption.append(el('p', 'aif-version-action-note', `Hand-written cells stay as they are: ${handWritten.map(item => item.title).join(', ')}.`));
    }
    branchOption.append(suggestButton, createButton);
    const keepOption = el('article', 'aif-impact-option');
    keepOption.append(
      el('strong', '', 'Keep current code'),
      el('p', 'aif-plan-note', 'Leave this cell unchanged and save the revision as another variant of this step.'),
      keepButton
    );
    decisions.append(status, branchOption, currentOption, keepOption);
    const decisionPane = el('section', 'aif-plan-pane');
    decisionPane.append(el('div', 'aif-plan-pane-head', 'YOUR OPTIONS'), decisions);

    const columns = el('div', 'aif-plan-columns aif-impact-columns');
    columns.append(changePane, graphPane, decisionPane);
    node.replaceChildren(header, columns);
    node.style.top = `${deps.top()}px`;
    node.hidden = false;
    renderComparison();
    renderSuggestions();
    if (suggestions.length) setStatus('Your earlier suggestions and checkbox choices were kept.');
    syncButtons();
    leave = () => {
      if (busy) setStatus('Wait for the suggestions to finish before leaving this page.');
      else actions.onBack();
    };

    return () => {
      leave = null;
      node.hidden = true;
      node.replaceChildren();
    };
  };

  return { open, back: () => leave?.(), isOpen: () => !node.hidden };
}
