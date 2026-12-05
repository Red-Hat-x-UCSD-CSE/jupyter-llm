import { NotebookPanel } from '@jupyterlab/notebook';
import { DecisionPoint, PlanDecision, PlanStep } from './planWorkspace';
export type VersionPlan = {
    request: string;
    title: string;
    steps: PlanStep[];
    decision_point?: DecisionPoint;
    decisions?: PlanDecision[];
};
export type VersionCell = {
    key: string;
    title: string;
    code: string;
    aif: Record<string, any>;
    output: string;
};
export type VersionSnapshot = {
    plan: VersionPlan;
    cells: VersionCell[];
};
export type VersionResult = {
    name: string;
    state: string;
    current?: string;
    revision?: string;
};
export type SavedVersion = VersionSnapshot;
export type WarningSource = {
    upstream: string;
    built: string;
    now: string;
    built_id: string;
    now_id: string;
};
export type VariantInfo = {
    name: string;
    description: string;
    source: string;
    has_code: boolean;
    used_in: string[];
};
export type StoryInfo = {
    id: string;
    name: string;
    pitch: string;
    built: boolean;
    path: string;
    step_count: number;
    last_output: string;
};
export type StepState = {
    steps: Record<string, {
        title: string;
        order: string[];
        variants: Record<string, VariantInfo>;
    }>;
    picks: Record<string, string>;
    storySteps: string[];
    warnings: Record<string, string[]>;
    warningSources: Record<string, WarningSource[]>;
    stories: StoryInfo[];
    active: string | null;
    undoLabel: string | null;
};
export type VariantSource = 'plus-ai' | 'plus-blank' | 'refine' | 'review' | 'edit';
export type WorkflowStepCode = {
    id: string;
    title: string;
    purpose: string;
    code: string;
    inputs: string[];
    outputs: string[];
};
export type UnwrittenStep = {
    contract: Record<string, any>;
    approach?: string;
    before: string[];
};
export type WorkflowCode = {
    cells: WorkflowStepCode[];
    missing: UnwrittenStep[];
    picks: Record<string, string>;
    order: string[];
};
type StoryDeps = {
    panel: NotebookPanel;
    call: (request: unknown) => Promise<any>;
    getPlan: () => VersionPlan;
    onActivity: (message: string) => void;
    beforeCheckout: () => void;
    onCheckedOut: (story: SavedVersion) => void;
    onHistoryChange: () => void;
};
export type StoryManager = {
    load: () => Promise<SavedVersion | null>;
    snapshot: () => VersionSnapshot;
    withCellCodes: (snapshot: VersionSnapshot, updates: Record<string, string>) => VersionSnapshot;
    beginDraft: () => void;
    discardDraft: () => Promise<void>;
    startPlan: (choice?: {
        pool: unknown[];
        workflows: unknown[];
        chosen: number;
    }) => Promise<void>;
    writeMissing: (codes: Record<string, string>, storyId: string, variants: Record<string, string>) => Promise<string | null>;
    sync: (label: string) => Promise<void>;
    applyCells: (base: VersionSnapshot, candidate: VersionSnapshot, name: string, source: VariantSource, select: boolean) => Promise<boolean>;
    pick: (stepId: string, variantId: string) => Promise<string | null>;
    addVariant: (stepId: string, code: string, name: string, source: VariantSource) => Promise<string | null>;
    removeVariant: (stepId: string, variantId: string) => Promise<string | null>;
    saveAsNew: () => Promise<string | null>;
    renameStory: (storyId: string, name: string) => Promise<string | null>;
    switchStory: (storyId: string) => Promise<string | null>;
    undo: () => Promise<string | null>;
    location: () => string;
    variantCode: (stepId: string, variantId: string) => string | null;
    workflowCells: (storyId: string) => WorkflowCode;
    writeInto: (storyId: string, codes: Record<string, string>, variants: Record<string, string>) => Promise<string | null>;
    stepState: () => StepState;
    onChanged: (listener: () => void) => void;
};
export declare function changedCodes(base: VersionSnapshot, candidate: VersionSnapshot): Record<string, string>;
export declare function createStoryManager(deps: StoryDeps): StoryManager;
export {};
