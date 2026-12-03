export interface PersonRecord {
    name: string;
    aliases: string[];
    /** 归档给的身份/角色/常聊话题 */
    role: string;
    /** 每日回顾/工具给的具体理解 */
    understanding: string;
    /** 0~5 */
    closeness: number;
    feel: string;
    updatedAt: number;
    lastAt: number;
}
export interface LegacyPersonSources {
    /** relations.json 的原始内容 */
    relations?: ReadonlyArray<{
        name: string;
        closeness: number;
        feel: string;
        lastAt?: number;
    }>;
    /** know.json 的页面；标题命中人物名/别名的迁进人物档 */
    pages?: ReadonlyArray<{
        title: string;
        content: string;
    }>;
    /** items 里 kind=person 的文本（name：描述） */
    peopleTexts?: readonly string[];
}
export declare function personMatches(person: PersonRecord, text: string): boolean;
export declare function renderPeople(people: readonly PersonRecord[], maxChars?: number): string;
export declare class PeopleStore {
    private readonly root;
    constructor(root: string);
    private dir;
    private file;
    list(chatKey: string, card: string, now?: number): Promise<PersonRecord[]>;
    private read;
    find(chatKey: string, card: string, name: string): Promise<PersonRecord | undefined>;
    /** 归档：只更新身份/角色，不碰 understanding/closeness。 */
    upsertIdentity(chatKey: string, card: string, name: string, role: string, aliases?: readonly string[]): Promise<PersonRecord | undefined>;
    /** 每日回顾/工具：更新对这个人的具体理解。 */
    setUnderstanding(chatKey: string, card: string, name: string, text: string, aliases?: readonly string[]): Promise<PersonRecord | undefined>;
    /** 关系：熟络度/最近感受。 */
    setRelation(chatKey: string, card: string, name: string, patch: {
        closeness?: number;
        feel?: string;
    }, now?: number): Promise<PersonRecord | undefined>;
    bump(chatKey: string, card: string, name: string, delta: number, feel: string): Promise<PersonRecord | undefined>;
    /** 命中注入：一个人只出一行。 */
    injection(chatKey: string, card: string, text: string): Promise<string>;
    /** 文件不存在时才加载旧数据并迁移（旧数据读取由调用方延迟提供）。 */
    ensure(chatKey: string, card: string, loadLegacy: () => Promise<LegacyPersonSources>): Promise<void>;
    /** 一次性迁移：relations + 人物 know 页 + 旧 items(person) → people.json。 */
    migrate(chatKey: string, card: string, legacy: LegacyPersonSources): Promise<void>;
    private savePerson;
    private write;
}
