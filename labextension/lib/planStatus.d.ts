export type StepStatus = 'missing' | 'stale' | 'current';
export type TrackedCell = {
    id: string;
    stepId: string;
    source: string;
};
export type CellRun = {
    source: string;
    order: number;
    ok: boolean;
};
type StatusStep = {
    id: string;
    depends_on: string[];
};
export declare function computeStepStatuses(steps: readonly StatusStep[], cells: readonly TrackedCell[], runs: ReadonlyMap<string, CellRun>): Record<string, StepStatus>;
export {};
