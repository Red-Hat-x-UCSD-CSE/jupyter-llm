type Managed = () => Array<{
    key: string;
    index: number;
}>;
export declare function placeCells(model: any, managed: Managed, order: string[]): void;
export {};
