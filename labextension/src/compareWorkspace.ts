// Compare workflows: a full page over the notebook that runs whole workflows
// side by side in temporary kernels and lists where their results differ.
// It only reads the notebook; nothing here changes cells or workflows.

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text = ''): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = text;
  return node;
}

export type ComparePage = {
  open: (request: { title: string; notes: string[]; body: HTMLElement | null }, onBack: () => void) => void;
  close: () => void;
  isOpen: () => boolean;
};

export function createComparePage(host: HTMLElement, top: () => number): ComparePage {
  const node = el('section', 'aif-plan-workspace aif-impact-workspace aif-workflow-compare');
  node.setAttribute('aria-label', 'Compare workflows');
  node.hidden = true;
  // Keep Jupyter's notebook shortcuts from firing while typing or picking here.
  node.addEventListener('keydown', event => event.stopPropagation());
  host.append(node);

  const close = (): void => {
    node.hidden = true;
    node.replaceChildren();
  };

  const open: ComparePage['open'] = (request, onBack) => {
    const header = el('header', 'aif-plan-header');
    const heading = el('div', 'aif-plan-heading');
    heading.append(el('span', 'aif-plan-kicker', 'WORKFLOWS · COMPARE'), el('strong', 'aif-plan-title', request.title));
    const back = el('button', 'aif-plan-secondary', 'BACK TO NOTEBOOK');
    back.type = 'button';
    back.addEventListener('click', onBack);
    header.append(heading, el('span', 'aif-plan-spacer'), back);
    const scroll = el('div', 'aif-impact-scroll');
    // Warnings use the same style as a branch that failed to run.
    request.notes.forEach(note => scroll.append(el('p', note.startsWith('Warning:') ? 'aif-compare-error' : 'aif-plan-note', note)));
    if (request.body) scroll.append(request.body);
    node.replaceChildren(header, scroll);
    node.style.top = `${top()}px`;
    node.hidden = false;
  };

  return { open, close, isOpen: () => !node.hidden };
}
