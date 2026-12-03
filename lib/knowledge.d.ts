export interface KnowPage {
    slug: string;
    title: string;
    content: string;
    updatedAt: number;
}
export interface Relation {
    name: string;
    /** 0~5，越高越熟 */
    closeness: number;
    /** 最近对她的态度/她的感受，一句话 */
    feel: string;
    lastAt: number;
}
export interface KnowledgeOptions {
    root: string;
    log?: (level: 'debug' | 'info' | 'warn', message: string) => void;
}
export declare function slugOf(title: string): string;
/** 从一句话里挑出可能认识的标题（页面标题 / 关系名出现在文本中）。 */
/** 标题里的别名：支持「阿杰（杰哥）」、括号、斜杠分隔。 */
export declare function aliasesOf(title: string): string[];
export declare function matchKnowledge(text: string, pages: readonly KnowPage[], relations: readonly Relation[]): {
    pages: KnowPage[];
    relations: Relation[];
};
export declare function renderKnowledge(pages: readonly KnowPage[], relations: readonly Relation[], maxChars?: number): string;
export declare class KnowledgeStore {
    private readonly options;
    constructor(options: KnowledgeOptions);
    private dir;
    private readJson;
    list(chatKey: string, card: string): Promise<KnowPage[]>;
    /** 迁移用：不做时间衰减的原始关系。 */
    relationsRaw(chatKey: string, card: string): Promise<Relation[]>;
    relations(chatKey: string, card: string, now?: number): Promise<Relation[]>;
    writePage(chatKey: string, card: string, title: string, content: string, now?: number): Promise<KnowPage | undefined>;
    hits(chatKey: string, card: string, text: string): Promise<{
        pages: KnowPage[];
        relations: Relation[];
    }>;
    injection(chatKey: string, card: string, text: string): Promise<string>;
    private writeJson;
}
