import { NotebookPanel } from '@jupyterlab/notebook';
import { PlanStep } from './planWorkspace';
export declare function sharedEndingCode(panel: NotebookPanel): string[];
export declare function headerText(step: PlanStep, index: number): string;
export declare function linkCellsToSteps(panel: NotebookPanel, steps: () => PlanStep[], onHover: (stepId: string | null) => void): {
    highlightCell: (stepId: string | null) => void;
    refresh: () => void;
};
