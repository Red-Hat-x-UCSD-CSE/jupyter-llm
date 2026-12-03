import { StepStatus } from './planStatus';
export type PlanStep = {
    id: string;
    title: string;
    purpose: string;
    code: string;
    depends_on: string[];
    agent_role: string;
    inputs: string[];
    outputs: string[];
    reports_to: string;
};
export type DecisionPoint = {
    title: string;
    description: string;
    action: string;
};
export type PlanDecision = {
    id: string;
    step_id: string;
    question: string;
    why: string;
    options: string[];
    answer: string;
    skipped: boolean;
};
export type PlanEffects = {
    generate: string[];
    relabel: string[];
    remove: string[];
    keep: string[];
};
export type ApprovedRevision = {
    steps: PlanStep[];
    summary: string;
    instruction: string;
    effects: PlanEffects;
};
export type PlanDraft = {
    title: string;
    summary: string;
    steps: PlanStep[];
    decisions?: PlanDecision[];
    decision_point: DecisionPoint;
    provider: string;
    model: string;
    live: boolean;
    context: string[];
    source_label?: string;
};
export type PlanMode = 'next' | 'full';
export type PlanOverview = {
    statuses: Record<string, StepStatus>;
    nextTitle: string | null;
    cellKeys: string[];
    onGoToCell: (stepId: string) => void;
    onCreateNext: () => void;
};
export declare const STATUS_LABELS: Record<StepStatus, string>;
type KernelCall = (entryPoint: string, request: unknown, purpose: string, timeoutMs: number) => Promise<any>;
export declare function createPlanWorkspace(host: HTMLElement, call: KernelCall, callbacks: {
    onApprove: (steps: PlanStep[], mode: PlanMode, decisionPoint: DecisionPoint) => void;
    onCancel: () => void;
    onActivity: (message: string) => void;
    onPlanChange: (steps: PlanStep[], label: string, decisions: PlanDecision[]) => void;
    onApplyApproved: (revision: ApprovedRevision, newBranch: boolean) => Promise<string | null>;
}): {
    open: (request: string, draft: PlanDraft, top: number) => void;
    showOverview: (request: string, title: string, steps: PlanStep[], view: PlanOverview, top: number, note?: string) => void;
    refreshOverview: (view: PlanOverview) => void;
    reopen: (top: number) => boolean;
    hide: () => void;
    isOpen: () => boolean;
};
export {};
