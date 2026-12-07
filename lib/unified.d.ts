export type FactKind = 'glossary' | 'setting' | 'preference' | 'style' | 'todo' | 'event';
export interface FactItem {
    text: string;
    weight?: number;
    expiresAt?: number;
}
export interface PersonEntity {
    type: 'person';
    name: string;
    aliases: string[];
    role: string;
    understanding: string;
    closeness: number;
    feel: string;
    updatedAt: number;
    lastAt: number;
}
export interface TopicEntity {
    type: 'topic';
    title: string;
    content: string;
    updatedAt: number;
}
export type Entity = PersonEntity | TopicEntity;
export interface MemoryLink {
    from: string;
    to: string;
    rel: string;
}
export interface UnifiedMemory {
    version: 3;
    summary?: {
        text: string;
        from: number;
        to: number;
    };
    facts: Record<FactKind, FactItem[]>;
    entities: Record<string, Entity>;
    links: MemoryLink[];
    spaceId?: string;
}
export interface ArchiveLike {
    summary?: string;
    people?: ReadonlyArray<{
        name: string;
        style?: string;
        topics?: readonly string[];
    }>;
    glossary?: ReadonlyArray<{
        text: string;
        weight?: number;
    }>;
    setting?: ReadonlyArray<{
        text: string;
        weight?: number;
    }>;
    preference?: ReadonlyArray<{
        text: string;
        weight?: number;
    }>;
    style?: ReadonlyArray<{
        text: string;
        weight?: number;
    }>;
    todo?: ReadonlyArray<{
        text: string;
        weight?: number;
        when?: string;
    }>;
    event?: ReadonlyArray<{
        text: string;
        weight?: number;
        when?: string;
    }>;
}
export interface DiaryLike {
    topics?: readonly string[];
    know_updates?: ReadonlyArray<{
        title: string;
        content: string;
    }>;
    relations?: ReadonlyArray<{
        name: string;
        closeness: number;
        feel: string;
    }>;
}
export declare function baseNameOf(raw: string): string;
export declare function aliasesOf(name: string): string[];
export declare function entityMatches(entity: Entity, text: string): boolean;
export declare function renderEntities(memory: UnifiedMemory, text: string, maxChars?: number): string;
export declare class UnifiedStore {
    private readonly root;
    /** 同一 chat+card 的写操作串行化：归档/每日回顾/回复/工具可能同时改同一份 memory.json。 */
    private readonly queues;
    constructor(root: string);
    private withLock;
    private dir;
    private file;
    private readMemoryFile;
    /** 只读：不排队，原子 rename 保证读到完整文件。 */
    load(chatKey: string, card: string): Promise<UnifiedMemory>;
    /** 写路径专用：调用方已经持有锁。 */
    private loadUnlocked;
    save(chatKey: string, card: string, memory: UnifiedMemory): Promise<void>;
    /** 从旧文件一次性迁移：items + summary + people + know + relations + space。 */
    private migrate;
    private findPerson;
    putPerson(memory: UnifiedMemory, rawName: string, patch: Partial<PersonEntity>): PersonEntity;
    putTopic(memory: UnifiedMemory, title: string, content: string): TopicEntity;
    private trimEntities;
    /** 归档落盘：摘要/事实/人物身份，事件自动连到提到的人/话题。 */
    setSpaceId(chatKey: string, card: string, spaceId: string): Promise<void>;
    applyArchive(chatKey: string, card: string, payload: ArchiveLike, eventDays?: number): Promise<UnifiedMemory>;
    /** 每日回顾落盘：理解/关系/话题，并把日记提到的人记成 link。 */
    applyDiary(chatKey: string, card: string, payload: DiaryLike, diaryDate: string, diaryText?: string): Promise<UnifiedMemory>;
    /** AI 确认的同一人：把 alias 记录合并进 name，并迁移 link。 */
    mergeAlias(chatKey: string, card: string, name: string, alias: string): Promise<void>;
    /** 工具直接写：人物理解 / 关系 / 话题。 */
    setUnderstanding(chatKey: string, card: string, name: string, text: string): Promise<void>;
    setRelation(chatKey: string, card: string, name: string, closeness: number, feel: string): Promise<void>;
    bump(chatKey: string, card: string, name: string, delta: number, feel: string): Promise<void>;
    writeTopic(chatKey: string, card: string, title: string, content: string): Promise<void>;
    /** 注入用事实：只取未过期的。 */
    factsOf(memory: UnifiedMemory, kind: FactKind, limit: number): string[];
    entitiesOf(memory: UnifiedMemory): Entity[];
    personOf(memory: UnifiedMemory, name: string): PersonEntity | undefined;
}
