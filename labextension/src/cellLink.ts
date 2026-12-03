// Links each generated cell to its plan step: a header naming the step, and
// hover highlighting in both directions with the plan panel.

import { NotebookPanel } from '@jupyterlab/notebook';
import { PlanStep } from './planWorkspace';
import { stepNumber } from './planPanel';

function stepIdOf(widget: any): string | null {
  if (widget?.model?.type !== 'code') return null;
  const aif = widget.model.getMetadata?.('aif') as Record<string, unknown> | undefined;
  return aif?.id && !aif.branch ? String(aif.id) : null;
}

export function headerText(step: PlanStep, index: number): string {
  const inputs = (step.inputs || []).join(', ');
  const outputs = (step.outputs || []).join(', ');
  const flow = [inputs && `uses ${inputs}`, outputs && `makes ${outputs}`].filter(Boolean).join(' · ');
  return `${stepNumber(index)} ${step.title}${flow ? ` · ${flow}` : ''}`;
}

export function linkCellsToSteps(
  panel: NotebookPanel,
  steps: () => PlanStep[],
  onHover: (stepId: string | null) => void
): { highlightCell: (stepId: string | null) => void; refresh: () => void } {
  let highlighted: string | null = null;

  const refresh = (): void => {
    const plan = steps();
    panel.content.widgets.forEach((widget: any) => {
      const node: HTMLElement = widget.node;
      node.querySelector(':scope > .aif-step-header')?.remove();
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
