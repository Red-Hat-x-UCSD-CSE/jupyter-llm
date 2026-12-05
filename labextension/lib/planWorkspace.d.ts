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
    variants?: PlanVariant[];
    question?: string;
    approach?: string;
};
export type PlanVariant = {
    id: string;
    name: string;
    description: string;
};
export type PlanWorkflow = {
    name: string;
    pitch: string;
    picks: Record<string, string>;
};
export type WorkflowChoice = {
    pool: PlanStep[];
    workflows: PlanWorkflow[];
    chosen: number;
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
    rerun?: string[];
    reasons?: Record<string, string>;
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
    workflows?: PlanWorkflow[];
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
    onApprove: (steps: PlanStep[], mode: PlanMode, decisionPoint: DecisionPoint, choice?: WorkflowChoice) => void;
    onCancel: () => void;
    onActivity: (message: string) => void;
    onPlanChange: (steps: PlanStep[], label: string, decisions: PlanDecision[]) => void;
    onApplyApproved: (revision: ApprovedRevision, newBranch: boolean) => Promise<string | null>;
    onAsk: (text: string, fresh: boolean) => Promise<void>;
}): {
    open: (request: string, draft: PlanDraft, top: number) => void;
    showOverview: (request: string, title: string, steps: PlanStep[], view: PlanOverview, top: number, note?: string) => void;
    refreshOverview: (view: PlanOverview) => void;
    reopen: (top: number) => boolean;
    start: (top: number) => void;
    reply: (text: string, isError?: boolean) => void;
    hide: () => void;
    isOpen: () => boolean;
};
export {};
