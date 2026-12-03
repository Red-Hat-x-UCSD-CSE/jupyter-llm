export type ImpactNode = {
    id: string;
    title: string;
    code: string;
    managed: boolean;
    state: 'changed' | 'affected' | 'unaffected';
    changed_inputs: string[];
    required_outputs: string[];
};
export type ImpactGraph = {
    nodes: ImpactNode[];
    edges: Array<{
        from: string;
        to: string;
        names: string[];
    }>;
};
export type ImpactBranch = {
    id: string;
    label: string;
    hypothesis: string;
    cells: Array<Record<string, unknown> & {
        id?: unknown;
        title: string;
        code: string;
    }>;
};
export type ImpactReview = {
    reason: string;
    changed_names: string[];
    base_code: string;
    candidate_code: string;
    summary: string;
    compare_names: string[];
    branches: ImpactBranch[];
    cell_managed: boolean;
    graph: ImpactGraph;
};
export type ImpactResultRow = {
    name: string;
    state: string;
    left: {
        summary: string;
    } | null;
    right: {
        summary: string;
    } | null;
};
export type ImpactRequest = {
    title: string;
    request: string;
    review: ImpactReview;
};
export type ImpactActions = {
    onContinue: (rows: ImpactResultRow[]) => void;
    onKeep: (rows: ImpactResultRow[]) => void;
    onBranch: (updates: Record<string, string>, rows: ImpactResultRow[]) => Promise<string | null>;
    onBack: () => void;
};
export declare function createImpactWorkspace(host: HTMLElement, deps: {
    suggest: (request: unknown) => Promise<{
        code: string;
        summary: string;
        changed: boolean;
    }>;
    comparison: (branches: ImpactBranch[], names: string[], onResults: (rows: ImpactResultRow[]) => void) => HTMLElement;
    top: () => number;
}): {
    open: (request: ImpactRequest, actions: ImpactActions) => () => void;
    back: () => void;
    isOpen: () => boolean;
};
