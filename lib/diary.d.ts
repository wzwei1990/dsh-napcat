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
    transcript: readonly string[];
}
export declare function buildDiaryPrompt(input: DiaryPromptInput): string;
export interface DiaryPayload {
    diary: string;
    self: string;
    topics: string[];
}
/** 解析模型输出（容忍 ```json 围栏和多余文字）。 */
export declare function parseDiaryPayload(text: string): DiaryPayload | undefined;
/** 解析 "HH:MM"；非法输入回退 23:00。 */
export declare function parseDiaryTime(text: string): {
    hour: number;
    minute: number;
};
/** 是否到了每日回顾时间（小时匹配且分钟 >= 目标分钟；一天只跑一次由调用方记录）。 */
export declare function isDiaryDue(now: Date, time: string): boolean;
