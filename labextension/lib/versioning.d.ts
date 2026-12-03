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
export type StepAlternatives = Record<string, {
    order: string[];
    items: Record<string, {
        label: string;
        source: string;
        code: string;
    }>;
}>;
export type WarningSource = {
    upstream: string;
    built: string;
    now: string;
};
export type StepState = {
    alternatives: StepAlternatives;
    choices: Record<string, string>;
    warnings: Record<string, string[]>;
    warningSources: Record<string, WarningSource[]>;
};
export type AlternativeSource = 'plus-ai' | 'plus-blank';
export type SavedVersion = VersionSnapshot & {
    id: string;
    label: string;
    kind: string;
    branch: string;
    created_at: string;
    parent_id: string | null;
    results?: VersionResult[];
};
type VersionDeps = {
    panel: NotebookPanel;
    host: HTMLElement;
    call: (request: unknown) => Promise<any>;
    getPlan: () => VersionPlan;
    top: () => number;
    onActivity: (message: string) => void;
    beforeCheckout: () => void;
    onCheckedOut: (version: SavedVersion) => void;
    onHistoryChange: () => void;
    buildComparison: (branches: any[]) => HTMLElement;
};
export declare function createVersionManager(deps: VersionDeps): {
    button: () => HTMLButtonElement;
    close: () => void;
    isOpen: () => boolean;
    location: () => string | null;
    load: () => Promise<SavedVersion | null>;
    commit: (label: string, kind: string) => Promise<void>;
    snapshot: () => VersionSnapshot;
    withCellCodes: (snapshot: VersionSnapshot, updates: Record<string, string>) => VersionSnapshot;
    continueBranch: (base: VersionSnapshot, after: VersionSnapshot, label: string, results: VersionResult[]) => Promise<void>;
    createBranch: (base: VersionSnapshot, candidate: VersionSnapshot, label: string, results: VersionResult[], asAlternatives?: boolean) => Promise<boolean>;
    applyOnBranch: (base: VersionSnapshot, candidate: VersionSnapshot, label: string) => Promise<boolean>;
    recordReview: (base: VersionSnapshot, candidate: VersionSnapshot, chosen: 'keep' | 'revision', label: string, results: VersionResult[]) => Promise<void>;
    amend: () => Promise<void>;
    startPlan: (label: string) => Promise<void>;
    endDraft: () => void;
    addAlternative: (stepId: string, code: string, label: string, source: AlternativeSource) => Promise<string | null>;
    chooseAlternative: (stepId: string, letter: string) => Promise<string | null>;
    removeAlternative: (stepId: string, letter: string) => Promise<string | null>;
    saveCheckpoint: () => Promise<boolean>;
    stepState: () => StepState;
    onChanged: (listener: () => void) => void;
};
export {};
