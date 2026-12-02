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
}
/** 解析模型输出（容忍 ```json 围栏和多余文字）。 */
export declare function parseDiaryPayload(text: string): DiaryPayload | undefined;
