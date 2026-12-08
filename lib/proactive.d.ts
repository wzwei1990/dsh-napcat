/**
 * 主动发言（伪人模式）决策引擎。
 *
 * 设计参考（均为开源实现的做法）：
 * - revive-companion：不用固定间隔/纯随机，而用**泊松过程**决定"此刻要不要考虑说话"
 *   （p = 1 - e^(-λ·t)，λ = 每小时期望次数），间隔自然不均；带冷却与静默时段。
 * - koishi-plugin-imx：复读插话用 threshold + chance（0~1）双层控制。
 * - chat-learning：同一内容重复回复有冷却，且按群隔离。
 * - QQ 官方主动消息频控：每群 20 qpm、1000 条/群/天 → 我们保守得多。
 *
 * 配置只留 5 个（其余全部由这 5 个推导，避免互相打架）：
 *   开关 / 频率 λ / 最小间隔 / 静默时段 / 话题门槛
 *
 * 本文件只做**判定**，不发送任何消息；发送与 __SKIP__ 拦截在 bridge 里。
 */
export interface RecentMessage {
    at: number;
    text: string;
    sender?: string;
    /** 带图片/文件/视频 */
    hasMedia?: boolean;
}
export interface HeatScore {
    /** 窗口内消息条数 */
    messages: number;
    /** 有效（非寒暄）条数 */
    effective: number;
    /** 热量分 0~10 */
    heat: number;
    /** 参与人数 */
    participants: number;
    /** 有提问但没人接 */
    unansweredQuestion: boolean;
    /** 是否基本全是寒暄/刷屏 */
    allSmallTalk: boolean;
    /** 档位 */
    tier: 'low' | 'normal' | 'hot';
}
/** 一条消息是不是"寒暄/刷屏"（0 分） */
export declare function isSmallTalk(text: string): boolean;
/** 单条消息的信息量（0~4 分） */
export declare function messageScore(message: RecentMessage, options?: {
    terms?: (text: string) => boolean;
}): number;
/**
 * 窗口热量分。
 * - 分母 2.5：约 6 条认真讨论就能进"热聊"档，纯寒暄永远是 0
 * - cap 10：避免消息暴刷把概率推到 1
 */
export declare function scoreHeat(messages: readonly RecentMessage[], options?: {
    terms?: (text: string) => boolean;
    lowMax?: number;
    hotMin?: number;
}): HeatScore;
/** 三档参数：热量低时更克制，热聊时更活跃（冷却与每小时上限一起变） */
export interface TierParams {
    ratePerHour: number;
    cooldownMinutes: number;
    capPerHour: number;
    label: string;
}
export declare const TIERS: Record<HeatScore['tier'], TierParams>;
export declare function tierParamsOf(tier: HeatScore['tier']): TierParams;
export interface ProactiveOptions {
    enabled: boolean;
    /** 泊松 λ：每小时期望主动次数（0 = 不主动） */
    ratePerHour: number;
    /** 两次主动发言的最小间隔（分钟）；同时决定观察窗口与每小时上限 */
    cooldownMinutes: number;
    /** 静默时段，如 "00:00-08:00,12:00-13:00" */
    quietHours: string;
    /** 话题门槛：观察窗口内至少多少条他人消息才考虑插话（0 = 不设门槛） */
    hotMessages: number;
    /** 冷场门：最后一条消息距今超过多少秒就不开口（默认 300；0 = 不限） */
    freshSeconds?: number;
    /** 热量自适应（默认开）：按信息密度分档，寒暄更克制、热聊更活跃 */
    heatScaling?: boolean;
    /** 热量低档上限（heat < 此值 = 寒暄档，默认 2） */
    heatLowMax?: number;
    /** 热聊档起点（heat >= 此值 = 热聊档，默认 5） */
    heatHotMin?: number;
}
/** 观察窗口 = max(5 分钟, 最小间隔)：间隔越长，看的窗口也越长（不再单独配）。 */
export declare function windowMsOf(options: Pick<ProactiveOptions, 'cooldownMinutes'>): number;
/** 每小时上限由最小间隔推导：间隔 10 分钟 → 6 条/小时（另加 1 次热点跳队）。 */
export declare function maxPerHourOf(options: Pick<ProactiveOptions, 'cooldownMinutes'>): number;
/** 热点窗口固定 3 分钟；跳队阈值 = 门槛 × 1.5（不低于 6 条）。 */
export declare const HOT_WINDOW_MS: number;
export declare function hotJumpThresholdOf(options: Pick<ProactiveOptions, 'hotMessages'>): number;
/** 冷场门固定 120 秒：最后一条消息超过它就说明群里已经安静了。 */
export declare const FRESH_SECONDS = 300;
export interface ChatProactiveState {
    /** 上次成功发言时间（ms） */
    lastSpokeAt: number;
    /** 最近一小时内的发言时间（ms） */
    sentAt: number[];
    /** 连续被模型 __SKIP__ 的次数（用于退避） */
    skipStreak: number;
    /** 上次跳过的时间（ms）；太久没跳过就把退避清零，避免永久变安静 */
    lastSkipAt?: number;
    /** 上次热点跳队的时间（ms）：一小时最多跳一次 */
    hotJumpAt?: number;
    /** 上次"考虑"的时间（ms） */
    lastConsiderAt: number;
    /**
     * 本滚动小时里达到过的最高档上限。
     * 热量档会回落（热聊→闲聊→寒暄），若上限跟着即时下调，就会出现
     * "热聊时发了 3 条，冷下来按寒暄档上限 1 算 → 这一小时彻底不能再说话"。
     * 取本小时见过的最高上限，已发言就不会被追溯性判超限。
     */
    capPeak?: {
        windowStart: number;
        cap: number;
    };
}
export interface Decision {
    send: boolean;
    reason: string;
    /** 诊断用：hourly-cap 判定时，近一小时内记账的条数与当时的 cap（2026-11-12 加，用来定位"0 条却报已达上限"）。 */
    sentInHour?: number;
    capPerHour?: number;
    /** 诊断用：本次掷骰子实际用的 λ（次/小时）与冷却分钟数（档位生效时与配置值可能不同）。 */
    effectiveRate?: number;
    effectiveCooldown?: number;
}
/** 解析 "HH:MM-HH:MM,HH:MM-HH:MM" 为分钟区间（支持跨天段，如 23:00-07:00）。 */
export declare function parseQuietHours(raw: string): Array<[number, number]>;
/** 现在（本地分钟的当日偏移）是否落在静默时段内。 */
export declare function inQuietHours(minuteOfDay: number, ranges: ReadonlyArray<[number, number]>): boolean;
/**
 * 泊松命中概率：距上次"考虑"过了 elapsedMs，这段时间内至少命中一次的概率。
 * λ 用每小时期望次数换算成每毫秒，p = 1 - e^(-λt)。
 */
export declare function poissonHit(ratePerHour: number, elapsedMs: number): number;
/**
 * 连续 skip 后的退避：第 n 次连续跳过把 λ 减半，**下限 1/2**。
 * 旧实现退到 1/8，一次「闭嘴」就可能让机器人安静几个小时（2026-10-29 线上反馈）。
 */
export declare function skipBackoffFactor(skipStreak: number): number;
export declare function newChatState(): ChatProactiveState;
export declare function pruneSentAt(sentAt: number[], now: number): number[];
/**
 * 判定这次要不要主动说话。调用方负责在真正发言后 recordSpoke、被 SKIP 后 recordSkip。
 * @param recentOthers 观察窗口内的他人消息条数（调用方统计）
 */
export declare function decide(input: {
    now: number;
    minuteOfDay: number;
    options: ProactiveOptions;
    state: ChatProactiveState;
    recentOthers: number;
    /** 最后一条他人消息的时间（ms）：群里刚还在聊才考虑开口 */
    lastMessageAt?: number;
    /** 热点窗口内的消息条数（判断是否突然爆话题） */
    recentHot?: number;
    /** 窗口热量分（开 heatScaling 时用它决定档位；缺省回退到旧的固定 λ） */
    heat?: HeatScore;
    random?: () => number;
    quietRanges?: ReadonlyArray<[number, number]>;
    /** 人格状态：心情/精力影响主动意愿（不影响内容） */
    mood?: {
        mood: number;
        energy: number;
    };
    /** 关系：最近说话的人里最熟/情绪最明显的一个 */
    relation?: {
        closeness: number;
        feel: string;
    };
    /** 媒体脉冲：群里刚发的视频/链接，短暂提高接话意愿 */
    mediaBoost?: number;
}): Decision;
