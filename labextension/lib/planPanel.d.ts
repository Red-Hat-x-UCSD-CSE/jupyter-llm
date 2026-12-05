import { PlanStep } from './planWorkspace';
import { StepStatus } from './planStatus';
import { StepState, VariantSource, WarningSource } from './stories';
export type PlanPanelDeps = {
    host: HTMLElement;
    steps: () => PlanStep[];
    statuses: () => Record<string, StepStatus>;
    stories: {
        stepState: () => StepState;
        variantCode: (stepId: string, variantId: string) => string | null;
        addVariant: (stepId: string, code: string, name: string, source: VariantSource) => Promise<string | null>;
        pick: (stepId: string, variantId: string) => Promise<string | null>;
        removeVariant: (stepId: string, variantId: string) => Promise<string | null>;
        switchStory: (storyId: string) => Promise<string | null>;
        renameStory: (storyId: string, name: string) => Promise<string | null>;
    };
    rerunFrom: (stepId: string) => Promise<void>;
    buildWorkflow: () => Promise<void>;
    canBuild: () => boolean;
    kernelBusy: () => boolean;
    compareWorkflows: () => void;
    checkDownstream: (stepId: string, source: WarningSource) => Promise<void>;
    goToCell: (stepId: string) => void;
    tryAnotherWay: (stepId: string) => void;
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
