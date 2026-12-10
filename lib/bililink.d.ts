/**
 * B 站链接 → "看过了"的上下文块。
 *
 * 目标（2026-11-04 与用户确认）：群友发链接时，机器人要能**接话/评价**，
 * 而不是回一张卡片或者复述简介。所以注入只给三类事实：
 *   ① 视频是谁发的、多长、多热
 *   ② 弹幕说明的"高光时段"（哪里被刷屏）
 *   ③ 被反复刷的弹幕（梗）
 * 然后明确要求：像看过一样随口聊，不要播报、不要贴链接。
 */
import type { Context } from '@deepseek-ai/cordis';
import type { ParseStore } from './parse-store.js';
/** dshBili 暴露的服务（只依赖这一小部分） */
export interface BiliService {
    danmaku?: (input: string, options?: {
        cid?: number;
    }) => Promise<{
        info: {
            title: string;
            up: string;
            durationSec: number;
            pageUrl: string;
            stats?: {
                view?: number;
            };
        };
        summary: {
            total: number;
            density: number;
            peaks: Array<{
                startSec: number;
                endSec: number;
                count: number;
                samples: string[];
            }>;
            samples: string[];
        };
    }>;
    subtitle?: (input: string, options?: {
        maxChars?: number;
    }) => Promise<{
        text: string;
        bvid?: string;
    }>;
    /** 分镜图（返回绝对路径与时间轴） */
    storyboard?: (input: string) => Promise<{
        imagePath: string;
        title: string;
        durationSec: number;
        timeline: Array<{
            index: number;
            atSec: number;
            label: string;
        }>;
    }>;
}
export interface BiliBlockOptions {
    ctx: Context;
    enabled: boolean;
    log: (level: 'debug' | 'info' | 'warn', message: string) => void;
}
/** 从一段文本里抽第一个 B 站链接（BV / av / b23.tv / 带参数的完整 URL） */
export declare function extractBiliLink(text: string): string | undefined;
export interface BiliData {
    info: {
        title: string;
        up: string;
        durationSec: number;
        pageUrl: string;
        stats?: {
            view?: number;
        };
    };
    summary: {
        total: number;
        density: number;
        peaks: Array<{
            startSec: number;
            endSec: number;
            count: number;
            samples: string[];
        }>;
        samples: string[];
    };
    subtitleText?: string;
    /** 分镜图路径（给模型"看画面"，也方便通道直接发图） */
    storyboardPath?: string;
    storyboardTimeline?: Array<{
        index: number;
        label: string;
    }>;
}
/** 注入块：像看过一样聊天，而不是播报 */
export declare function buildBiliBlock(data: BiliData): string;
export interface BiliContextOptions {
    ctx: Context;
    enabled: boolean;
    /** 字幕最多取多少字（有字幕时补充） */
    subtitleChars: number;
    /** 是否抽分镜（需要 dsh-bili 的 storyboard 能力 + ffmpeg） */
    storyboard: boolean;
    /** 统一解析缓存（B站/抖音/QQ视频共用同一份实例；同一链接只解析一次） */
    store: ParseStore;
    /** recentOf 的上下文窗口（毫秒） */
    contextTtlMs?: number;
    log: (level: 'debug' | 'info' | 'warn', message: string) => void;
}
export declare class BiliLink {
    private readonly options;
    private lastWarnAt;
    constructor(options: BiliContextOptions);
    private service;
    /** 最近发过的链接（按会话）：只记 link + 时间，解析结果统一放在 ParseStore */
    private readonly recent;
    /** 该链接已解析出的标题（来自 ParseStore；没解析过就是空串） */
    private titleOf;
    /**
     * 解析一个链接（弹幕 + 可选分镜/字幕），只在这里请求网络。
     * 由 ParseStore 保证同一 key 只跑一次；失败抛错交给它做 2 分钟负缓存。
     */
    private load;
    /**
     * 观察层用：看到 B 站链接就**后台**解析一次（弹幕 + 可选分镜/字幕），
     * 结果写进统一 ParseStore，另记一条轻量的"最近链接"（link + 时间）。
     * 之后被 @ 或主动发言时 blockFor 直接复用同一份结果，不再重复请求。
     * 每个会话 2 分钟内最多一次，失败静默。
     */
    note(chatKey: string, text: string): Promise<void>;
    /** 该会话最近发过的视频（10 分钟内有效）；标题从 ParseStore 里取，不在 recent 里重复存 */
    /** 给媒体脉冲用：带解析时间。 */
    recentWithAt(chatKey: string): {
        link: string;
        title: string;
        at: number;
    } | undefined;
    recentOf(chatKey: string): {
        link: string;
        title: string;
    } | undefined;
    blockFor(text: string, options?: {
        timeoutMs?: number;
    }): Promise<string | undefined>;
}
