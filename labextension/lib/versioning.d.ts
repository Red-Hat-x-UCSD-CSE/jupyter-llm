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
    location: () => string | null;
    load: () => Promise<SavedVersion | null>;
    commit: (label: string, kind: string) => Promise<void>;
    snapshot: () => VersionSnapshot;
    withCellCodes: (snapshot: VersionSnapshot, updates: Record<string, string>) => VersionSnapshot;
    continueBranch: (base: VersionSnapshot, after: VersionSnapshot, label: string, results: VersionResult[]) => Promise<void>;
    createBranch: (base: VersionSnapshot, candidate: VersionSnapshot, label: string, results: VersionResult[]) => Promise<boolean>;
    applyOnBranch: (base: VersionSnapshot, candidate: VersionSnapshot, label: string) => Promise<boolean>;
    recordReview: (base: VersionSnapshot, candidate: VersionSnapshot, chosen: 'keep' | 'revision', label: string, results: VersionResult[]) => Promise<void>;
};
export {};
