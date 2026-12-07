/** 每日回顾（23:00）：把当天群聊整理成一篇日记，可选更新 self。 */
export interface DiaryPromptInput {
    chatKey: string;
    cardName: string;
    today: string;
    self: string;
    lastDiaries: Array<{
        date: string;
        text: string;
    }>;
    /** 已经认识的人/事（标题 + 摘要） */
    pages?: ReadonlyArray<{
        title: string;
        content: string;
    }>;
    /** 当前关系 */
    relations?: ReadonlyArray<{
        name: string;
        closeness: number;
        feel: string;
    }>;
    /** mnemon 空间 id：有就让回顾轮顺手写一条长期记忆 */
    spaceId?: string;
    transcript: readonly string[];
}
export declare function buildDiaryPrompt(input: DiaryPromptInput): string;
export interface DiaryPayload {
    diary: string;
    self: string;
    topics: string[];
    life: string[];
    schedule: Array<{
        time: string;
        what: string;
    }>;
    aliases: Array<{
        name: string;
        alias: string;
    }>;
    knowUpdates: Array<{
        title: string;
        content: string;
    }>;
    relations: Array<{
        name: string;
        closeness: number;
        feel: string;
    }>;
}
/** 解析模型输出（容忍 ```json 围栏和多余文字）。 */
export declare function parseDiaryPayload(text: string): DiaryPayload | undefined;
/** 解析 "HH:MM"；非法输入回退 23:00。 */
export declare function parseDiaryTime(text: string): {
    hour: number;
    minute: number;
};
/** 到点后的补触发窗口（分钟）：只容忍 tick/重启延迟，过了就不再补。 */
export declare const DIARY_GRACE_MINUTES = 2;
/** 是否到了每日回顾时间（只在目标分钟及其后 2 分钟内触发；一天一次由调用方记录）。 */
export declare function isDiaryDue(now: Date, time: string): boolean;
/** 每日回顾只处理策略允许的群：白名单外的旧记忆目录直接忽略。 */
export declare function diaryKeyAllowed(key: string, groupPolicy: string, groupAllowFrom: readonly string[]): boolean;
