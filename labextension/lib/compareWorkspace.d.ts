export type ComparePage = {
    open: (request: {
        title: string;
        notes: string[];
        body: HTMLElement | null;
    }, onBack: () => void) => void;
    close: () => void;
    isOpen: () => boolean;
};
export declare function createComparePage(host: HTMLElement, top: () => number): ComparePage;
