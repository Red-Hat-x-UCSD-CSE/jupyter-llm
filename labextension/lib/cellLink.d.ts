import { NotebookPanel } from '@jupyterlab/notebook';
import { PlanStep } from './planWorkspace';
export declare function sharedEndingCode(panel: NotebookPanel): string[];
export type BetweenCell = {
    position: number;
    code: string;
    stepsAbove: string[];
};
export declare function cellsBetweenSteps(panel: NotebookPanel): BetweenCell[];
export declare function ownCellsFrom(panel: NotebookPanel, from: number): any[];
export declare function headerText(step: PlanStep, index: number): string;
export declare function linkCellsToSteps(panel: NotebookPanel, steps: () => PlanStep[], onHover: (stepId: string | null) => void, outputNote?: (widget: any) => string | null): {
    highlightCell: (stepId: string | null) => void;
    refresh: () => void;
};
