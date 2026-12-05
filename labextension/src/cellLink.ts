// Links each generated cell to its plan step: a header naming the step, and
// hover highlighting in both directions with the plan panel. Also marks where
// the user's own cells after the last step begin (the shared ending).

import { NotebookPanel } from '@jupyterlab/notebook';
import { PlanStep } from './planWorkspace';
import { stepNumber } from './planPanel';

function stepIdOf(widget: any): string | null {
  if (widget?.model?.type !== 'code') return null;
  const aif = widget.model.getMetadata?.('aif') as Record<string, unknown> | undefined;
  return aif?.id && !aif.branch ? String(aif.id) : null;
}

// Cells after the last workflow cell that are not workflow cells: the user's
// own ending (e.g. printing the result). Compare runs them after every workflow.
function endingStart(widgets: any[]): number {
  let last = -1;
  widgets.forEach((widget, index) => {
    if (stepIdOf(widget)) last = index;
  });
  return last < 0 ? -1 : last + 1;
}

export function sharedEndingCode(panel: NotebookPanel): string[] {
  const widgets = panel.content.widgets as any[];
  const start = endingStart(widgets);
  if (start < 0) return [];
  return widgets.slice(start)
    .filter(widget => widget?.model?.type === 'code' && !widget.model.getMetadata?.('aif'))
    .map(widget => String(widget.model.sharedModel.getSource()))
    .filter(code => code.trim());
}

const ENDING_NOTE = 'Your own cells: not part of any workflow. They stay here when you switch workflows, and Compare runs them after each workflow.';

// Only the step's number and name: the Steps panel already says what it uses and makes.
export function headerText(step: PlanStep, index: number): string {
  return `${stepNumber(index)} ${step.title}`;
}

export function linkCellsToSteps(
  panel: NotebookPanel,
  steps: () => PlanStep[],
  onHover: (stepId: string | null) => void
): { highlightCell: (stepId: string | null) => void; refresh: () => void } {
  let highlighted: string | null = null;

  const refresh = (): void => {
    const plan = steps();
    const ending = endingStart(panel.content.widgets as any[]);
    panel.content.widgets.forEach((widget: any, position: number) => {
      const node: HTMLElement = widget.node;
      node.querySelector(':scope > .aif-step-header')?.remove();
      node.querySelector(':scope > .aif-ending-divider')?.remove();
      if (position === ending) {
        const divider = document.createElement('div');
        divider.className = 'aif-ending-divider';
        divider.textContent = 'Your own cells · run after every workflow in Compare';
        divider.title = ENDING_NOTE;
        node.prepend(divider);
      }
      const stepId = stepIdOf(widget);
      node.classList.toggle('aif-step-linked', stepId !== null && stepId === highlighted);
      if (!stepId) return;
      const index = plan.findIndex(step => step.id === stepId);
      if (index < 0) return;
      const header = document.createElement('div');
      header.className = 'aif-step-header';
      header.textContent = headerText(plan[index], index);
      header.title = plan[index].purpose || '';
      node.prepend(header);
      if (!node.dataset.aifLinked) {
        node.dataset.aifLinked = 'true';
        // Read the id on each hover: a checkout can change the cell's step.
        node.addEventListener('mouseenter', () => onHover(stepIdOf(widget)));
        node.addEventListener('mouseleave', () => onHover(null));
      }
    });
  };

  const highlightCell = (stepId: string | null): void => {
    highlighted = stepId;
    panel.content.widgets.forEach((widget: any) => {
      const match = stepId !== null && stepIdOf(widget) === stepId;
      widget.node.classList.toggle('aif-step-linked', match);
      if (!match) return;
      // The windowed notebook scrolls itself; 'smart' leaves a visible cell alone and centers a far one.
      void panel.content.scrollToCell(widget, 'smart');
    });
  };

  let timer: number | undefined;
  panel.content.model?.cells.changed.connect(() => {
    window.clearTimeout(timer);
    timer = window.setTimeout(refresh, 150);
  });
  panel.disposed.connect(() => window.clearTimeout(timer));
  return { highlightCell, refresh };
}
