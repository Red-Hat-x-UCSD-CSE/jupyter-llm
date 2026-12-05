type Managed = () => Array<{
    key: string;
    index: number;
}>;
export declare function placeCells(model: any, managed: Managed, order: string[]): void;
export declare function untagDuplicateSteps(model: any): number;
type Keyed = () => Array<{
    key: string;
    index: number;
}>;
export declare function rememberPlaces(model: any, managed: Keyed): void;
export declare function endInsertIndex(model: any, managed: Keyed, order: string[], key: string): number;
export {};
