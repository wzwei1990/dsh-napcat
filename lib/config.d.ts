/** 插件配置（schemastery 校验，全部带默认值，Web UI 设置页可直接改）。 */
import type Z from '@deepseek-ai/schemastery';
/**
 * 多客户端（主备）槽位：固定两个，设置页始终显示。
 * 两个槽位各存一套连接参数；同一时刻只有 activeBackend 指向的那个在连。
 */
export declare const BACKEND_IDS: readonly ["napcat", "gocq"];
export type BackendId = (typeof BACKEND_IDS)[number];
/** 单个客户端（OneBot 后端）的连接参数。 */
export interface BackendConfig {
    /** 固定 id：napcat / gocq（给代码用，别改）。 */
    id: string;
    /** 显示名（设置页下拉里显示，默认 NapCat / qq-protocol）。 */
    label: string;
    mode: 'forward' | 'reverse';
    url: string;
    accessToken: string;
    host: string;
    port: number;
    botQQ: string;
    reconnectMaxAttempts: number;
}
export interface Config {
    /** 总开关：关掉后不连接 NapCat、也不处理任何消息。 */
    enabled: boolean;
    /** forward = 本插件主动连 NapCat 的 ws；reverse = 本插件监听、NapCat 拨进来。 */
    mode: 'forward' | 'reverse';
    /** forward 模式：NapCat 的 WebSocket 地址（如 ws://<napcat-host>:3001）。 */
    url: string;
    /** OneBot access_token：forward 时作为 Authorization 发出，reverse 时校验来者。 */
    accessToken: string;
    /** reverse 模式监听地址；NapCat 在别的机器上时必须是 0.0.0.0。 */
    host: string;
    /** reverse 模式监听端口。 */
    port: number;
    /** 机器人自己的 QQ；留空则从 meta 事件自动学习。 */
    botQQ: string;
    /**
     * 多客户端（主备）：每项一套连接参数。固定含 napcat / gocq 两个槽位，
     * 由 resolveConfig 补齐（旧配置会把顶层的 url/token 迁进 napcat 槽）。
     */
    backends: BackendConfig[];
    /** 当前生效的客户端 id（必须是 backends 里的一项）。 */
    activeBackend: string;
    /** 管理员 QQ（私聊、工具发送默认只对管理员开放）。 */
    adminUsers: string[];
    /** 危险操作策略：admin-only=仅管理员可发起；allow=谁都能发；off=不做词表拦截。 */
    dangerPolicy: 'admin-only' | 'allow' | 'off';
    /** 额外危险词（包含即命中）。 */
    dangerWords: string[];
    /** 让模型说拒绝时的开场句模板，支持 {category}；留空用内置。 */
    dangerReplyPrompt: string;
    /** 人物表上限（0=不限制；>0 时按 weight 保留前 N 个）。 */
    peopleLimit: number;
    /** 连续多少条文字回复后才允许再发表情（0=不限制）。 */
    memeMinGap: number;
    /** 私聊策略：admin=仅管理员；open=任何人；disabled=关闭。 */
    dmPolicy: 'admin' | 'open' | 'disabled';
    /** dmPolicy=open 时的额外白名单（留空=不限）。 */
    allowFrom: string[];
    /** 群聊策略：open=任何群；allowlist=只允许 groupAllowFrom 里的群；disabled=关闭。 */
    groupPolicy: 'open' | 'allowlist' | 'disabled';
    /** 允许的群号。 */
    groupAllowFrom: string[];
    /** 群聊是否必须 @机器人才响应。 */
    requireMention: boolean;
    /** 群聊里没 @ 但消息包含这些关键字也响应（空=只认 @ 与回复）。 */
    triggerKeywords: string[];
    /** 忽略机器人自己发出的消息（防自循环）。 */
    ignoreSelf: boolean;
    /** 回复时引用原消息（QQ 里表现为"回复"气泡）。 */
    replyAsQuote: boolean;
    /** 单条 QQ 消息的最大字数，超出按段落/句子分段发送；0=不分段。 */
    splitMaxChars: number;
    sendIntervalMs: number;
    /** 上一轮还在跑时新消息的处理策略：merge=攒到轮末合并，insert=立刻插队，hybrid=超时后插队。 */
    queueMode: 'merge' | 'insert' | 'hybrid';
    /** hybrid 模式下当前轮跑多久后开始插队（毫秒）。 */
    interruptAfterMs: number;
    dryRun: boolean;
    memeEnabled: boolean;
    faceFallback: boolean;
    memeDirs: string;
    memeRecentLimit: number;
    memeLooseFallback: boolean;
    memeNudgeAfter: number;
    outboundImageMaxBytes: number;
    /** go-cqhttp/qq-protocol 发视频时临时 HTTP 媒体服务对外通告的主机（IP/主机名）；留空自动取本机内网 IPv4。 */
    mediaHost: string;
    /** forward 模式连续失败多少次后放弃重连（0=无限）。 */
    reconnectMaxAttempts: number;
    /** QQ 会话挂载的工作区；留空=宿主进程 cwd。 */
    workspacePath: string;
    /** 每个 QQ 会话是否用 workspacePath 下的独立子目录。 */
    perChatWorkspace: boolean;
    /** 人物卡名字：内置 default / tsundere / gentle，或 persona 目录里的文件名。 */
    personaName: string;
    /** 会话挂载的 agent preset（留空=宿主默认）。 */
    agentPreset: string;
    /** 覆盖模型 provider（留空=宿主默认）。 */
    provider: string;
    /** 覆盖模型 id（留空=宿主默认）。 */
    model: string;
    /** 日志级别。 */
    /** 运行心跳日志：每 N 分钟打一条状态（0=关闭） */
    /** 群里聊到已收录游戏时查 wiki（真问攻略给答案，讨论只当背景） */
    gameWikiEnabled: boolean;
    /** 投递后多久没等到 turn/start 就认为会话失效（秒）；连续等两轮才重置 */
    /** 群里出现 B 站链接时，解析弹幕/字幕并注入「看过」上下文 */
    biliEnabled: boolean;
    /** 有字幕时附带多少字（0 = 不取字幕） */
    biliSubtitleChars: number;
    /** B 站链接是否也抽分镜（画面兜底，需 ffmpeg） */
    biliStoryboard: boolean;
    /** 图片/视频/链接进入上下文的统一时间窗（分钟）。 */
    mediaContextMinutes: number;
    /** 是否接收 B 站 UP 更新推送（由 dsh-bili 订阅产生） */
    /** 订阅轮询总开关（订阅表在 napcat 这里） */
    subscriptionEnabled: boolean;
    /** 订阅轮询间隔（分钟，最小 5） */
    subscriptionIntervalMinutes: number;
    /** 订阅数量上限 */
    subscriptionMax: number;
    /** 默认订阅类型（video,dynamic） */
    subscriptionTypes: string;
    /** B站评论回复 → 管理员私聊通知 */
    replyNotifyEnabled: boolean;
    /** 检查间隔（分钟，低频即可） */
    replyNotifyIntervalMinutes: number;
    /** 允许模型发 QQ 语音（配合 dsh-tts） */
    voiceEnabled: boolean;
    /** 语音音色覆盖（留空=用 dsh-tts 的配置） */
    voiceTtsVoice: string;
    /** 每条回复都发语音 */
    voiceAlways: boolean;
    /** 对方发语音时，我的回复也用语音 */
    voiceMirror: boolean;
    /** 只发语音不发文字 */
    voiceReplaceText: boolean;
    /** 群语音触发：off=不触发；keywords=转写命中触发词；always=每条语音都触发（QQ 语音不能带 @） */
    voiceTriggerMode: 'off' | 'keywords' | 'always';
    /** 语音触发词（逗号分隔，留空=用 triggerKeywords） */
    voiceTriggerKeywords: string;
    /** 设置页「测试发语音」的目标会话 */
    voiceTestChatId: string;
    biliPushEnabled: boolean;
    /** 推送轮询间隔（分钟） */
    biliPushIntervalMinutes: number;
    /** 单次最多推几条 */
    biliPushMaxPerPush: number;
    /** 推送免打扰时段（留空=不限制） */
    biliPushQuietHours: string;
    sessionStartTimeoutSeconds: number;
    heartbeatMinutes: number;
    logLevel: 'debug' | 'info' | 'warn';
    memoryEnabled: boolean;
    memoryBackend: 'mnemon' | 'file';
    memoryAutoCapture: boolean;
    imageCache: 'off' | 'all';
    imageCacheMaxBytes: number;
    imageCacheDailyCap: number;
    imageCacheRetentionDays: number;
    proactiveEnabled: boolean;
    proactiveRatePerHour: number;
    proactiveCooldownMinutes: number;
    proactiveQuietHours: string;
    /** 群里安静超过多少秒就不再主动开口（0=不限） */
    /** 热点跳队：冷却期内突然爆话题允许提前插一次（一小时最多一次） */
    /** 话题门槛：窗口内至少多少条他人消息才考虑插话 */
    proactiveHotMessages: number;
    /** 冷场门：群里安静超过多少秒就不再主动开口（0=不限） */
    /** 热量自适应：按消息信息量分档（寒暄克制、热聊活跃） */
    proactiveHeatScaling: boolean;
    /** 媒体脉冲：发出后最早/最晚多少秒参与 */
    mediaPulseMinSeconds: number;
    mediaPulseMaxSeconds: number;
    /** 热量低档上限（heat < 此值 = 寒暄档） */
    proactiveHeatLowMax: number;
    /** 热聊档起点（heat >= 此值） */
    proactiveHeatHotMin: number;
    proactiveFreshSeconds: number;
    memorySpacePrefix: string;
    memorySpaces: string;
    recentLimit: number;
    injectRecent: number;
    injectMaxChars: number;
    warmupStaleMinutes: number;
    archiveEvery: number;
    archiveIdleMinutes: number;
    archiveEventDays: number;
    /** 每日回顾（写日记）开关 */
    diaryReviewEnabled: boolean;
    /** 每日回顾时间（HH:MM，默认 23:00） */
    diaryTime: string;
    warmupImages: boolean;
    warmupImageLimit: number;
}
export declare const Config: Z<Config>;
/** 各字段的内置默认值（与 schema 的 default 保持一致，供 volatile 字段兜底）。 */
export declare const DEFAULTS: Config;
/** volatile 字段在运行时是 `{ get(): T }` 的稳定引用（cosmokit 的 Volatile）。 */
interface VolatileRef<T> {
    get(): T;
}
/** 取活值：volatile 引用调 get()，普通值原样返回。 */
export declare function readVolatile<T>(value: T | VolatileRef<T> | undefined): T | undefined;
/** 取当前生效的客户端（找不到就退回第一个槽位，保证永远有值）。 */
export declare function backendOf(config: Config, id?: string): BackendConfig;
export declare function resolveConfig(input: Partial<Config> | undefined): Config;
export {};
