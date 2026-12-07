/** 心跳按会话拆分的展示辅助（纯函数，便于测试）。 */
export interface ChatIntervalDelta {
    key: string;
    group: number;
    priv: number;
    sent: number;
    eval?: number;
    proactiveSent?: number;
}
export declare function shortChatKey(key: string): string;
/** 例：660610917 收7/发1，1103089802 收3 */
export declare function formatChatDetail(deltas: readonly ChatIntervalDelta[], limit?: number): string;
