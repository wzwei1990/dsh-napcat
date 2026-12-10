export type SheetLayout = 1 | 2 | 4 | 6 | 9;
export declare function buildImageSheet(paths: readonly string[], out: string, layout?: SheetLayout): Promise<string>;
