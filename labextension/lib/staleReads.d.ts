export declare function namesRead(code: string): Set<string>;
export declare function namesMade(code: string, declared: readonly string[]): Set<string>;
export declare function externalReads(code: string): Set<string>;
export type StepForWarning = {
    number: string;
    title: string;
    code: string;
    outputs: readonly string[];
    stale: boolean;
};
export declare function staleReadWarning(userCode: string, steps: readonly StepForWarning[]): string | null;
