export declare const CHANGE_LABELS: {
    readonly newCode: "NEW CODE";
    readonly needsRun: "NEEDS RUN";
    readonly noChange: "NO CHANGE";
};
export type CellEffects = {
    generate: string[];
    remove: string[];
    keep: string[];
    rerun?: string[];
    reasons?: Record<string, string>;
};
export type EffectLine = {
    kind: 'changed' | 'stale' | 'removed' | 'same';
    text: string;
};
export declare function effectLines(effects: CellEffects, name: (id: string) => string): EffectLine[];
export declare function impactBadge(state: 'changed' | 'affected' | 'unaffected'): string;
export declare function impactReason(names: string[], uses: boolean): string;
export declare const IMPACT_HELP: string;
export declare function adaptHint(warned: Array<{
    step: string;
    upstream: string;
}>): string;
