/**
 * 抖音链接 → 主动发言上下文（2026-11-26）。
 *
 * 与 bililink 同形态：不下载视频，只拿元数据（标题/作者/时长/点赞/简介）。
 * 数据来自 dshBili 的 douyinMeta（内部走 amagi 服务，本地签名、无头可用）。
 * 拿不到就静默跳过，不影响正常聊天。
 */
import type { Context } from '@deepseek-ai/cordis';
import type { ParseStore } from './parse-store.js';
export interface DouyinMetaLike {
    title: string;
    uploader?: string;
    durationSec?: number;
    description?: string;
    url: string;
    likes?: number;
}
export interface DouyinStoryboardLike {
    imagePath: string;
    timeline: Array<{
        index: number;
        label: string;
    }>;
}
export interface DouyinAnalysisLike {
    meta: DouyinMetaLike;
    storyboard?: DouyinStoryboardLike;
    audioPath?: string;
}
/** dshBili 暴露的服务（只依赖这一小部分） */
export interface DouyinServiceLike {
    douyinMeta?: (input: string) => Promise<DouyinMetaLike>;
    douyinAnalyze?: (input: string) => Promise<DouyinAnalysisLike>;
}
export interface DouyinLinkOptions {
    ctx: Context;
    enabled: boolean;
    /** 统一解析缓存（B站/抖音/QQ视频共用同一份实例；同一链接只解析一次） */
    store: ParseStore;
    /** recentOf 的上下文窗口（毫秒） */
    contextTtlMs?: number;
    log: (level: 'debug' | 'info' | 'warn', message: string) => void;
}
/** 从一段文本里抽第一个抖音链接 */
export declare function extractDouyinLink(text: string): string | undefined;
/** 注入给模型的上下文块（纯函数，方便单测） */
export declare function formatDouyinBlock(meta: DouyinMetaLike, storyboard?: DouyinStoryboardLike): string;
export declare class DouyinLink {
    private readonly options;
    /** 最近发过的链接（按会话）：只记 link + 时间，解析结果统一放在 ParseStore */
    private readonly recent;
    constructor(options: DouyinLinkOptions);
    /** 该链接已解析出的元数据（来自 ParseStore；没解析过就没有） */
    private metaOf;
    private service;
    /**
     * 解析一个链接：先做完整分析（带 15s 预算），失败退回元数据。
     * 网络请求只在这一个地方发生；ParseStore 保证同一 key 只跑一次，
     * 失败抛错交给它做 2 分钟负缓存。
     */
    private load;
    /** 消息里有抖音链接就返回注入块（传 chatKey 时会记进"最近发过"） */
    blockFor(text: string, chatKey?: string): Promise<string | undefined>;
    /** 观察层：看到链接就后台解析一次（不阻塞回复） */
    note(chatKey: string, text: string): Promise<void>;
    /** 这个会话最近发过的抖音视频（10 分钟内）；标题/地址从 ParseStore 里取，不在 recent 里重复存 */
    recentWithAt(chatKey: string): {
        title: string;
        url: string;
        link: string;
        at: number;
    } | undefined;
    recentOf(chatKey: string): {
        title: string;
        url: string;
        link: string;
    } | undefined;
}
