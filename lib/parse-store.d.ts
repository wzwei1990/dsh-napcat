/**
 * 统一解析缓存：B站/抖音/QQ视频/普通URL/图片/文件共用一份。
 *
 * 同一 key（规范化 URL 或 fileRef）只解析一次；并发共享 inflight；
 * 成功缓存 30 分钟，失败负缓存 2 分钟；usedAt 只标记“是否已被发言使用”，
 * 不影响缓存是否还有效。
 */
export type ParseKind = 'bili' | 'douyin' | 'qq-video' | 'url' | 'image' | 'file';
export interface ParseEntry<T = unknown> {
    key: string;
    kind: ParseKind;
    result?: T;
    block?: string;
    storyboard?: string;
    parsedAt: number;
    usedAt?: number;
    /** 媒体脉冲命中日志是否已打过（只用于日志去重） */
    hitLogged?: boolean;
    expiresAt: number;
    error?: string;
    inflight?: Promise<T | undefined>;
}
export declare const PARSE_TTL_MS: number;
export declare const PARSE_ERROR_TTL_MS: number;
export declare function canonicalKey(kind: ParseKind, raw: string): string;
export declare class ParseStore {
    private readonly now;
    private readonly entries;
    constructor(now?: () => number);
    private prune;
    get<T = unknown>(kind: ParseKind, raw: string): ParseEntry<T> | undefined;
    /** 命中缓存直接返回；否则解析一次（并发调用共享同一个 inflight）。 */
    resolve<T>(kind: ParseKind, raw: string, loader: () => Promise<{
        result?: T;
        block?: string;
        storyboard?: string;
    }>): Promise<ParseEntry<T> | undefined>;
    markUsed(kind: ParseKind, raw: string): void;
    used(kind: ParseKind, raw: string): boolean;
    size(): number;
    clear(): void;
}
