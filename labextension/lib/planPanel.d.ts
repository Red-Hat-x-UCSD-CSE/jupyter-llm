import { PlanStep } from './planWorkspace';
import { StepStatus } from './planStatus';
import { AlternativeSource, StepState, WarningSource } from './versioning';
export type PlanPanelDeps = {
    host: HTMLElement;
    steps: () => PlanStep[];
    statuses: () => Record<string, StepStatus>;
    versions: {
        stepState: () => StepState;
        addAlternative: (stepId: string, code: string, label: string, source: AlternativeSource) => Promise<string | null>;
        chooseAlternative: (stepId: string, letter: string) => Promise<string | null>;
        removeAlternative: (stepId: string, letter: string) => Promise<string | null>;
    };
    rerunFrom: (stepId: string) => Promise<void>;
    checkDownstream: (stepId: string, source: WarningSource) => Promise<void>;
    goToCell: (stepId: string) => void;
    askForApproach: (stepId: string) => Promise<string>;
    currentCode: (stepId: string) => string | null;
    onHover: (stepId: string | null) => void;
    onActivity: (message: string) => void;
};
export declare function stepNumber(index: number): string;
export declare function connectorLabel(upper: PlanStep, lower: PlanStep): string;
export declare function createPlanPanel(deps: PlanPanelDeps): {
    node: HTMLElement;
    render: () => void;
    highlight: (stepId: string | null) => void;
    setOpen: (open: boolean) => void;
    setCovered: (covered: boolean) => void;
    isOpen: () => boolean;
};
