export interface MoodState {
    mood: number;
    energy: number;
    reason: string;
    updatedAt: number;
}
export interface PersonaState {
    self: string;
    mood: MoodState;
    diaries: Array<{
        date: string;
        text: string;
    }>;
    /** 日记里留下的「明天想聊/想问他」话题 */
    topics: string[];
    /** 她自己的生活线：明天打算做的事 */
    life: string[];
    /** 今天的日程（到点提醒用） */
    schedule: Array<{
        time: string;
        what: string;
        fired?: boolean;
    }>;
}
export interface PersonaStateOptions {
    root: string;
    log?: (level: 'debug' | 'info' | 'warn', message: string) => void;
}
export type MoodEvent = 'mention' | 'praise' | 'insult' | 'late_night' | 'ignored' | 'normal';
export declare function cardSlug(name: string): string;
export declare function defaultMood(now?: number): MoodState;
/** 把一次事件作用到心情上（纯函数，便于测试）。 */
export declare function applyMoodEvent(mood: MoodState, event: MoodEvent, now?: number): MoodState;
/** 从一条消息推断事件（纯规则，不调模型）。 */
export declare function eventOf(text: string, hour?: number): MoodEvent;
export declare function renderPersonaState(state: PersonaState, maxChars?: number, options?: {
    diaryLimit?: number;
}): string;
export declare class PersonaStateStore {
    private readonly options;
    constructor(options: PersonaStateOptions);
    private dir;
    private readText;
    load(chatKey: string, card: string, now?: number): Promise<PersonaState>;
    saveMood(chatKey: string, card: string, mood: MoodState): Promise<void>;
    saveSelf(chatKey: string, card: string, text: string): Promise<void>;
    saveDiary(chatKey: string, card: string, date: string, text: string): Promise<void>;
    loadSchedule(chatKey: string, card: string, date: string): Promise<Array<{
        time: string;
        what: string;
        fired: boolean;
    }>>;
    saveSchedule(chatKey: string, card: string, date: string, items: ReadonlyArray<{
        time: string;
        what: string;
        fired?: boolean;
    }>): Promise<void>;
    dueSchedule(chatKey: string, card: string, now?: Date, windowMinutes?: number): Promise<{
        time: string;
        what: string;
    } | undefined>;
    markScheduleFired(chatKey: string, card: string, date: string, time: string): Promise<void>;
    saveLife(chatKey: string, card: string, life: readonly string[]): Promise<void>;
    saveTopics(chatKey: string, card: string, topics: readonly string[], date?: string): Promise<void>;
    /** 原文检索：在日记里按关键词找。 */
    searchDiaries(chatKey: string, card: string, query: string, limit?: number): Promise<Array<{
        date: string;
        text: string;
    }>>;
    /** 今天是否已有日记。 */
    hasDiary(chatKey: string, card: string, date: string): Promise<boolean>;
    /** 记录一次事件并按节流持久化（同一会话 60 秒内只写一次）。 */
    recordEvent(chatKey: string, card: string, event: MoodEvent, now?: number): Promise<MoodState>;
}
