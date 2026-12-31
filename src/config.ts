/** 插件配置（schemastery 校验，全部带默认值，Web UI 设置页可直接改）。 */

import type Z from '@deepseek-ai/schemastery'
import z from '@deepseek-ai/schemastery'

/**
 * 多客户端（主备）槽位：固定两个，设置页始终显示。
 * 两个槽位各存一套连接参数；同一时刻只有 activeBackend 指向的那个在连。
 */
export const BACKEND_IDS = ['napcat', 'gocq'] as const
export type BackendId = (typeof BACKEND_IDS)[number]

/** 单个客户端（OneBot 后端）的连接参数。 */
export interface BackendConfig {
  /** 固定 id：napcat / gocq（给代码用，别改）。 */
  id: string
  /** 显示名（设置页下拉里显示，默认 NapCat / qq-protocol）。 */
  label: string
  mode: 'forward' | 'reverse'
  url: string
  accessToken: string
  host: string
  port: number
  botQQ: string
  reconnectMaxAttempts: number
}

export interface Config {
  /** 总开关：关掉后不连接 NapCat、也不处理任何消息。 */
  enabled: boolean
  /** forward = 本插件主动连 NapCat 的 ws；reverse = 本插件监听、NapCat 拨进来。 */
  mode: 'forward' | 'reverse'
  /** forward 模式：NapCat 的 WebSocket 地址（如 ws://<napcat-host>:3001）。 */
  url: string
  /** OneBot access_token：forward 时作为 Authorization 发出，reverse 时校验来者。 */
  accessToken: string
  /** reverse 模式监听地址；NapCat 在别的机器上时必须是 0.0.0.0。 */
  host: string
  /** reverse 模式监听端口。 */
  port: number
  /** 机器人自己的 QQ；留空则从 meta 事件自动学习。 */
  botQQ: string
  /**
   * 多客户端（主备）：每项一套连接参数。固定含 napcat / gocq 两个槽位，
   * 由 resolveConfig 补齐（旧配置会把顶层的 url/token 迁进 napcat 槽）。
   */
  backends: BackendConfig[]
  /** 当前生效的客户端 id（必须是 backends 里的一项）。 */
  activeBackend: string
  /** 管理员 QQ（私聊、工具发送默认只对管理员开放）。 */
  adminUsers: string[]
  /** 危险操作策略：admin-only=仅管理员可发起；allow=谁都能发；off=不做词表拦截。 */
  dangerPolicy: 'admin-only' | 'allow' | 'off'
  /** 额外危险词（包含即命中）。 */
  dangerWords: string[]
  /** 让模型说拒绝时的开场句模板，支持 {category}；留空用内置。 */
  dangerReplyPrompt: string
  /** 人物表上限（0=不限制；>0 时按 weight 保留前 N 个）。 */
  peopleLimit: number
  /** 连续多少条文字回复后才允许再发表情（0=不限制）。 */
  memeMinGap: number
  /** 私聊策略：admin=仅管理员；open=任何人；disabled=关闭。 */
  dmPolicy: 'admin' | 'open' | 'disabled'
  /** dmPolicy=open 时的额外白名单（留空=不限）。 */
  allowFrom: string[]
  /** 群聊策略：open=任何群；allowlist=只允许 groupAllowFrom 里的群；disabled=关闭。 */
  groupPolicy: 'open' | 'allowlist' | 'disabled'
  /** 允许的群号。 */
  groupAllowFrom: string[]
  /** 群聊是否必须 @机器人才响应。 */
  requireMention: boolean
  /** 群聊里没 @ 但消息包含这些关键字也响应（空=只认 @ 与回复）。 */
  triggerKeywords: string[]
  /** 忽略机器人自己发出的消息（防自循环）。 */
  ignoreSelf: boolean
  /** 回复时引用原消息（QQ 里表现为"回复"气泡）。 */
  replyAsQuote: boolean
  /** 单条 QQ 消息的最大字数，超出按段落/句子分段发送；0=不分段。 */
  splitMaxChars: number
  sendIntervalMs: number
  /** 上一轮还在跑时新消息的处理策略：merge=攒到轮末合并，insert=立刻插队，hybrid=超时后插队。 */
  queueMode: 'merge' | 'insert' | 'hybrid'
  /** hybrid 模式下当前轮跑多久后开始插队（毫秒）。 */
  interruptAfterMs: number
  dryRun: boolean
  memeEnabled: boolean
  faceFallback: boolean
  memeDirs: string
  memeRecentLimit: number
  memeLooseFallback: boolean
  memeNudgeAfter: number
  outboundImageMaxBytes: number
  /** go-cqhttp/qq-protocol 发视频时临时 HTTP 媒体服务对外通告的主机（IP/主机名）；留空自动取本机内网 IPv4。 */
  mediaHost: string
  /** forward 模式连续失败多少次后放弃重连（0=无限）。 */
  reconnectMaxAttempts: number
  /** QQ 会话挂载的工作区；留空=宿主进程 cwd。 */
  workspacePath: string
  /** 每个 QQ 会话是否用 workspacePath 下的独立子目录。 */
  perChatWorkspace: boolean
  /** 人物卡名字：内置 default / tsundere / gentle，或 persona 目录里的文件名。 */
  personaName: string
  /** 会话挂载的 agent preset（留空=宿主默认）。 */
  agentPreset: string
  /** 覆盖模型 provider（留空=宿主默认）。 */
  provider: string
  /** 覆盖模型 id（留空=宿主默认）。 */
  model: string
  /** 日志级别。 */
  /** 运行心跳日志：每 N 分钟打一条状态（0=关闭） */
  /** 群里聊到已收录游戏时查 wiki（真问攻略给答案，讨论只当背景） */
  gameWikiEnabled: boolean
  /** 投递后多久没等到 turn/start 就认为会话失效（秒）；连续等两轮才重置 */
  /** 群里出现 B 站链接时，解析弹幕/字幕并注入「看过」上下文 */
  biliEnabled: boolean
  /** 有字幕时附带多少字（0 = 不取字幕） */
  biliSubtitleChars: number
  /** B 站链接是否也抽分镜（画面兜底，需 ffmpeg） */
  biliStoryboard: boolean
  /** 图片/视频/链接进入上下文的统一时间窗（分钟）。 */
  mediaContextMinutes: number
  /** 是否接收 B 站 UP 更新推送（由 dsh-bili 订阅产生） */
  /** 订阅轮询总开关（订阅表在 napcat 这里） */
  subscriptionEnabled: boolean
  /** 订阅轮询间隔（分钟，最小 5） */
  subscriptionIntervalMinutes: number
  /** 订阅数量上限 */
  subscriptionMax: number
  /** 默认订阅类型（video,dynamic） */
  subscriptionTypes: string
  /** B站评论回复 → 管理员私聊通知 */
  replyNotifyEnabled: boolean
  /** 检查间隔（分钟，低频即可） */
  replyNotifyIntervalMinutes: number
  /** 允许模型发 QQ 语音（配合 dsh-tts） */
  voiceEnabled: boolean
  /** 语音音色覆盖（留空=用 dsh-tts 的配置） */
  voiceTtsVoice: string
  /** 每条回复都发语音 */
  voiceAlways: boolean
  /** 对方发语音时，我的回复也用语音 */
  voiceMirror: boolean
  /** 只发语音不发文字 */
  voiceReplaceText: boolean
  /** 群语音触发：off=不触发；keywords=转写命中触发词；always=每条语音都触发（QQ 语音不能带 @） */
  voiceTriggerMode: 'off' | 'keywords' | 'always'
  /** 语音触发词（逗号分隔，留空=用 triggerKeywords） */
  voiceTriggerKeywords: string
  /** 设置页「测试发语音」的目标会话 */
  voiceTestChatId: string
  biliPushEnabled: boolean
  /** 推送轮询间隔（分钟） */
  biliPushIntervalMinutes: number
  /** 单次最多推几条 */
  biliPushMaxPerPush: number
  /** 推送免打扰时段（留空=不限制） */
  biliPushQuietHours: string
  sessionStartTimeoutSeconds: number
  heartbeatMinutes: number
  logLevel: 'debug' | 'info' | 'warn'
  memoryEnabled: boolean
  memoryBackend: 'mnemon' | 'file'
  memoryAutoCapture: boolean
  imageCache: 'off' | 'all'
  imageCacheMaxBytes: number
  imageCacheDailyCap: number
  imageCacheRetentionDays: number
  proactiveEnabled: boolean
  proactiveRatePerHour: number
  proactiveCooldownMinutes: number
  proactiveQuietHours: string
  /** 群里安静超过多少秒就不再主动开口（0=不限） */
  /** 热点跳队：冷却期内突然爆话题允许提前插一次（一小时最多一次） */
  /** 话题门槛：窗口内至少多少条他人消息才考虑插话 */
  proactiveHotMessages: number
  /** 冷场门：群里安静超过多少秒就不再主动开口（0=不限） */
  /** 热量自适应：按消息信息量分档（寒暄克制、热聊活跃） */
  proactiveHeatScaling: boolean
  /** 媒体脉冲：发出后最早/最晚多少秒参与 */
  mediaPulseMinSeconds: number
  mediaPulseMaxSeconds: number
  /** 热量低档上限（heat < 此值 = 寒暄档） */
  proactiveHeatLowMax: number
  /** 热聊档起点（heat >= 此值） */
  proactiveHeatHotMin: number
  proactiveFreshSeconds: number
  memorySpacePrefix: string
  memorySpaces: string
  recentLimit: number
  injectRecent: number
  injectMaxChars: number
  warmupStaleMinutes: number
  archiveEvery: number
  archiveIdleMinutes: number
  archiveEventDays: number
  /** 每日回顾（写日记）开关 */
  diaryReviewEnabled: boolean
  /** 每日回顾时间（HH:MM，默认 23:00） */
  diaryTime: string
  warmupImages: boolean
  warmupImageLimit: number
}

export const Config: Z<Config> = z.object({
  enabled: z.boolean().default(true)
    .description('总开关：关掉后不连接 NapCat、也不处理任何消息（插件仍加载，随时可开）').volatile(),
  mode: z.union([z.const('forward'), z.const('reverse')]).default('forward')
    .description('连接方式：forward=本插件连 NapCat（NapCat 在别的机器上时用这个）；reverse=本插件监听、NapCat 拨进来').volatile(),
  url: z.string().default('')
    .description('forward 模式：NapCat 的 WebSocket 地址（如 ws://<napcat-host>:3001）；留空=不连接（去设置页填）').volatile(),
  accessToken: z.string().role('secret').default('')
    .description('OneBot access_token；forward 作为 Bearer 发出，reverse 校验来者（reverse 下留空=不校验，不推荐）').volatile(),
  host: z.string().default('127.0.0.1')
    .description('reverse 模式监听地址；NapCat 在别的机器上时必须改为 0.0.0.0').volatile(),
  port: z.number().default(8643)
    .description('reverse 模式监听端口').volatile(),
  botQQ: z.string().default('')
    .description('机器人自己的 QQ；留空则从事件里自动学习（影响 @ 门控与自消息过滤）').volatile(),
  backends: z.array(z.object({
    id: z.string().default(''),
    label: z.string().default(''),
    mode: z.union([z.const('forward'), z.const('reverse')]).default('forward'),
    url: z.string().default(''),
    accessToken: z.string().role('secret').default(''),
    host: z.string().default('127.0.0.1'),
    port: z.natural().default(8643),
    botQQ: z.string().default(''),
    reconnectMaxAttempts: z.natural().default(0),
  })).default([])
    .description('多客户端（主备）：每项一套连接参数；固定两个槽位 napcat / gocq，只有 activeBackend 指向的那个在连').volatile(),
  activeBackend: z.string().default('')
    .description('当前生效的客户端（napcat / gocq）；设置页切换后插件会重建连接').volatile(),
  adminUsers: z.array(z.string()).default([])
    .description('管理员 QQ 列表（私聊 + 主动发送工具默认只对管理员开放）').volatile(),
  dangerPolicy: z.union([z.const('admin-only'), z.const('allow'), z.const('off')]).default('admin-only')
    .description('危险操作（删除/删库/强推/格式化/清空记忆等）策略：admin-only=仅管理员可发起（默认），allow=谁都能发，off=不拦截').volatile(),
  dangerWords: z.array(z.string()).default([])
    .description('额外危险词（包含即命中，正则元字符会自动转义）').volatile(),
  dangerReplyPrompt: z.string().default('')
    .description('让模型说拒绝时的开场句模板（支持 {category}；留空用内置）').volatile(),
  peopleLimit: z.natural().default(0)
    .description('人物表上限：0=不限制（默认，只留真正有辨识度的）；>0 时按权重保留前 N 个').volatile(),
  memeMinGap: z.natural().default(1)
    .description('表情包图片硬底线：至少隔几条文字回复才允许再发（0=完全不限，1=只禁止连续两条都带表情包；发不发仍由模型按评分清单判断）').volatile(),
  dmPolicy: z.union([z.const('admin'), z.const('open'), z.const('disabled')]).default('admin')
    .description('私聊策略：admin=仅管理员；open=任何人；disabled=关闭').volatile(),
  allowFrom: z.array(z.string()).default([])
    .description('dmPolicy=open 时的额外允许 QQ（留空=不限）').volatile(),
  groupPolicy: z.union([z.const('open'), z.const('allowlist'), z.const('disabled')]).default('allowlist')
    .description('群聊策略：open=任何群；allowlist=只允许下面的群；disabled=关闭').volatile(),
  groupAllowFrom: z.array(z.string()).default([])
    .description('允许的群号列表').volatile(),
  triggerKeywords: z.array(z.string()).default([])
    .description('群聊关键字触发：消息里出现任一词就响应（不要求 @；留空=只认 @）').volatile(),
  requireMention: z.boolean().default(true)
    .description('群聊必须 @机器人 才响应（关掉=任何群消息都进模型，容易刷屏）').volatile(),
  ignoreSelf: z.boolean().default(true)
    .description('忽略机器人自己发出的消息（防止自循环）').volatile(),
  replyAsQuote: z.boolean().default(false)
    .description('回复时引用原消息（QQ 里显示为"回复"）').volatile(),
  splitMaxChars: z.number().default(1200)
    .description('单条 QQ 消息最大字数，超出自动分段；0=不分段').volatile(),
  dryRun: z.boolean().default(false).description('只读模式：不向 QQ 发送任何消息（本地测试用，避免和线上实例重复发言）').volatile(),
  faceFallback: z.boolean().default(true).description('图库没有对应图时，把 [表情:描述] 换成 QQ 原生小黄脸').volatile(),
  memeEnabled: z.boolean().default(true).description('允许把 [表情:描述] 解析成 dsh-meme 图库里的图并发送').volatile(),
  memeNudgeAfter: z.natural().default(2).description('连续这么多条回复没带表情时，注入里提醒一次（0=不提醒）').volatile(),
  memeLooseFallback: z.boolean().default(false).description('描述和情绪都匹配不上时，是否仍随机发一张图（默认关：宁可不发也不发不贴题的）').volatile(),
  memeRecentLimit: z.number().default(-1).description('表情避重窗口：-1=按图库大小自动（约一半），0=不避重，正数=固定张数').volatile(),
  memeDirs: z.string().default('').description('表情库目录（分号/逗号分隔）；留空=自动扫描 DSH_HOME 下 dsh-meme 的 memes 目录').volatile(),
  outboundImageMaxBytes: z.natural().default(8388608).description('单张待发送图片的大小上限（字节，默认 8MB）').volatile(),
  mediaHost: z.string().default('').description('go-cqhttp/qq-protocol 发视频时：本插件临时 HTTP 媒体服务对外通告的主机（IP/容器名；留空=自动取本机内网 IPv4）').volatile(),
  sendIntervalMs: z.number().default(500)
    .description('分段消息之间的间隔（毫秒），避免 QQ 风控连发；0=不限').volatile(),
  queueMode: z.union([z.const('merge'), z.const('insert'), z.const('hybrid')]).default('hybrid')
    .description('上一轮还在跑时新消息怎么处理：merge=攒到本轮结束合并投递；insert=立刻追加进当前轮；hybrid=默认攒着，但当前轮已跑超过 interruptAfterMs 就插队').volatile(),
  interruptAfterMs: z.number().default(20000)
    .description('hybrid 模式下，当前轮跑超过这么久（毫秒）就把新消息插队投递，别让群友干等').volatile(),
  reconnectMaxAttempts: z.number().default(0)
    .description('forward 模式连续失败多少次后放弃重连（0=无限重试，退避封顶 60s；日志会限流）').volatile(),
  personaName: z.string().default('default')
    .description('用哪张人物卡：default / tsundere / gentle，或 ~/.dsh/dsh-napcat/persona/<名字>.json').volatile(),
  perChatWorkspace: z.boolean().default(true)
    .description('每个 QQ 会话用 workspacePath/napcat/<群号或QQ> 作为独立工作目录（便于按工作区归拢、文件隔离）').volatile(),
  workspacePath: z.string().default('')
    .description('QQ 会话挂载的工作区路径；留空=宿主进程 cwd').volatile(),
  agentPreset: z.string().default('')
    .description('QQ 会话挂载的 agent preset；留空=宿主默认').volatile(),
  provider: z.string().default('')
    .description('覆盖模型 provider；留空=宿主默认').volatile(),
  model: z.string().default('')
    .description('覆盖模型 id；留空=宿主默认').volatile(),
  gameWikiEnabled: z.boolean().default(false)
    .description('群里聊到已收录的游戏时，查一次 wiki：真问攻略就给答案，只是讨论就只当背景。默认关。').volatile(),
  biliEnabled: z.boolean().default(true)
    .description('群里出现 B 站链接时，解析视频（弹幕/字幕）后注入上下文，让机器人能接话').volatile(),
  biliSubtitleChars: z.natural().default(400)
    .description('有字幕时附带多少字（0=不取字幕）').volatile(),
  mediaContextMinutes: z.natural().default(15)
    .description('媒体上下文窗口（分钟）：窗口内图片/视频/链接都给模型，窗口外不注入').volatile(),
  biliStoryboard: z.boolean().default(true)
    .description('B 站链接也抽分镜图（需要 dsh-bili + ffmpeg）').volatile(),
  subscriptionEnabled: z.boolean().default(true)
    .description('订阅轮询总开关').volatile(),
  subscriptionIntervalMinutes: z.natural().default(10)
    .description('订阅轮询间隔（分钟，最小 5）').volatile(),
  subscriptionMax: z.natural().default(20)
    .description('订阅数量上限').volatile(),
  subscriptionTypes: z.string().default('video,dynamic')
    .description('默认订阅类型：video,dynamic').volatile(),
  // ── 语音（dsh-tts 联动）──
  // 注意：这几个字段必须在 zod schema 里且带 .volatile()，否则设置页保存会被宿主拒绝
  // （settings/rejected: Config field "xxx" is not volatile）
  voiceEnabled: z.boolean().default(true)
    .description('1. 语音总开关：允许我发 QQ 语音（关=完全不发，也不影响识别语音）').volatile(),
  voiceTtsVoice: z.string().default('')
    .description('2. 发语音用哪个音色（留空=跟 dsh-tts 设置里的音色一致）').volatile(),
  voiceAlways: z.boolean().default(false)
    .description('4. 每次回复都发语音').volatile(),
  voiceMirror: z.boolean().default(true)
    .description('5. 对方发语音时，我用语音回').volatile(),
  voiceReplaceText: z.boolean().default(false)
    .description('6. 只发语音、不发文字（语音失败自动改发文字）').volatile(),
  voiceTriggerMode: z.union(['off', 'keywords', 'always'] as const).default('off')
    .description('7. 群里发语音怎么叫到我：off=不理；keywords=说了触发词才回；always=任何语音都接').volatile(),
  voiceTriggerKeywords: z.string().default('')
    .description('8. 语音里要出现哪些词才算叫我（逗号分隔，留空=用全局 triggerKeywords）').volatile(),
  voiceTestChatId: z.string().default('')
    .description('9. 测试用：测试语音发到哪个会话（private:QQ号 或 group:群号）').volatile(),
  biliPushEnabled: z.boolean().default(true)
    .description('接收 B 站 UP 更新推送（dsh-bili 订阅 → 群）').volatile(),
  biliPushIntervalMinutes: z.natural().default(5)
    .description('推送轮询间隔（分钟）').volatile(),
  biliPushMaxPerPush: z.natural().default(5)
    .description('单次最多推几条').volatile(),
  biliPushQuietHours: z.string().default('')
    .description('B 站链接也抽分镜图（需要 dsh-bili + ffmpeg）').volatile(),
  sessionStartTimeoutSeconds: z.natural().default(20)
    .description('投递后多久没等到会话开始（秒）。慢模型/云端可调大；会等两轮才重置会话').volatile(),
  heartbeatMinutes: z.natural().default(10).description('运行心跳：每 N 分钟打一条状态摘要（0=关闭）').volatile(),
  logLevel: z.union([z.const('debug'), z.const('info'), z.const('warn')]).default('info')
    .description('日志级别').volatile(),
  memoryEnabled: z.boolean().default(true).description('开启群记忆（最近对话缓冲 + 长期记忆）').volatile(),
  memoryAutoCapture: z.boolean().default(true).description('自动记忆：模型自己判断并写入群设定/黑话/人物关系，无需用户说「记住」').volatile(),
  imageCache: z.union([z.const('off'), z.const('all')]).default('all').description('群聊图片缓存：all=群里的图片/表情包都存下来（默认，机器人才能读图并接图说话）；off=只缓存叫到机器人那一轮的图').volatile(),
  imageCacheMaxBytes: z.natural().default(2 * 1024 * 1024).description('单张图片缓存上限（字节）').volatile(),
  imageCacheDailyCap: z.natural().default(100).description('每个聊天每天最多缓存多少张图').volatile(),
  imageCacheRetentionDays: z.natural().default(7).description('图片缓存保留天数（超期自动清理）').volatile(),
  proactiveEnabled: z.boolean().default(false).description('主动发言（伪人模式）：群里有话题时自己插话（默认关闭）').volatile(),
  proactiveRatePerHour: z.number().default(3).description('频率 λ：每小时期望主动发言次数（0=不主动）').volatile(),
  proactiveCooldownMinutes: z.number().default(10).description('两次主动发言的最小间隔（分钟）').volatile(),
  proactiveQuietHours: z.string().default('00:00-08:00').description('静默时段，如 00:00-08:00,12:00-13:00').volatile(),
  proactiveHotMessages: z.natural().default(3).description('话题门槛：观察窗口内至少多少条他人消息才考虑插话（0=不设门槛）').volatile(),
  proactiveHeatScaling: z.boolean().default(true)
    .description('按消息信息量自适应频率（寒暄少说、聊正事多说）').volatile(),
  mediaPulseMinSeconds: z.natural().default(30).description('媒体脉冲：发出后至少等多少秒才参与（0=立即）').volatile(),
  mediaPulseMaxSeconds: z.natural().default(120).description('媒体脉冲：发出后超过多少秒不再参与').volatile(),
  proactiveHeatLowMax: z.natural().default(2)
    .description('热量低档上限（低于它就当寒暄处理）').volatile(),
  proactiveHeatHotMin: z.natural().default(3)
    .description('热聊档起点（达到它就放开频率）').volatile(),
  proactiveFreshSeconds: z.natural().default(300).description('冷场门：群里安静超过多少秒就不再主动开口（0=不限）').volatile(),
  memoryBackend: z.union([z.const('mnemon'), z.const('file')]).default('mnemon').description('长期记忆后端：file=本地文件（推荐，插件自管）；mnemon=交给模型用 mnemon 工具写（需在本群配置 memorySpaces）').volatile(),
  memorySpaces: z.string().default('').description('mnemon 后端用：每行 group:<群号>=<记忆空间id>（在 mnemon 面板建好空间后填 id）').volatile(),
  memorySpacePrefix: z.string().default('napcat-').description('每群一个 mnemon 记忆空间，空间名前缀').volatile(),
  recentLimit: z.natural().default(200).description('每群保留最近多少条消息').volatile(),
  injectRecent: z.natural().default(20).description('触发时注入最近多少条对话').volatile(),
  injectMaxChars: z.natural().default(4000).description('记忆注入总字符上限').volatile(),
  archiveEventDays: z.natural().default(45).description('事件类记忆保留多少天（到期自动淡出）').volatile(),
  diaryReviewEnabled: z.boolean().default(true).description('每天定时写日记/更新自我').volatile(),
  diaryTime: z.string().default('23:00').description('每日回顾时间（HH:MM，默认 23:00）').volatile(),
  archiveIdleMinutes: z.natural().default(2).description('空闲这么久后起一轮独立归档（分钟）').volatile(),
  archiveEvery: z.natural().default(50).description('归档节奏：攒够这么多条消息就让模型蒸馏一次摘要/人物卡（0=关闭）').volatile(),
  warmupStaleMinutes: z.natural().default(10).description('预热新鲜度：缓冲最新一条超过这么多分钟也算过期，会重新拉历史').volatile(),
  warmupImages: z.boolean().default(true).description('预热时把历史消息里的图片也缓存（用 file id 重新解析，解析不了=已过期）').volatile(),
  warmupImageLimit: z.natural().default(30).description('单次预热最多下载几张历史图片（每日配额之外的保护）').volatile(),
}) as unknown as Z<Config>

/** 各字段的内置默认值（与 schema 的 default 保持一致，供 volatile 字段兜底）。 */
export const DEFAULTS: Config = {
  backends: [],
  activeBackend: '',
  enabled: true,
  mode: 'forward',
  url: '',
  accessToken: '',
  host: '127.0.0.1',
  port: 8643,
  botQQ: '',
  adminUsers: [],
  dangerPolicy: 'admin-only',
  dangerWords: [],
  dangerReplyPrompt: '',
  peopleLimit: 0,
  memeMinGap: 1,
  dmPolicy: 'admin',
  allowFrom: [],
  groupPolicy: 'allowlist',
  groupAllowFrom: [],
  requireMention: true,
  triggerKeywords: [],
  ignoreSelf: true,
  replyAsQuote: false,
  splitMaxChars: 1200,
  sendIntervalMs: 500,
  queueMode: 'hybrid',
  interruptAfterMs: 20000,
  dryRun: false,
  memeEnabled: true,
  faceFallback: true,
  memeDirs: '',
  memeRecentLimit: -1,
  memeLooseFallback: false,
  memeNudgeAfter: 2,
  outboundImageMaxBytes: 8388608,
  mediaHost: '',
  reconnectMaxAttempts: 0,
  workspacePath: '',
  perChatWorkspace: true,
  personaName: 'default',
  agentPreset: '',
  provider: '',
  model: '',
  gameWikiEnabled: false,
  biliEnabled: true,
  biliSubtitleChars: 400,
  mediaContextMinutes: 15,
  biliStoryboard: true,
  subscriptionEnabled: true,
  subscriptionIntervalMinutes: 10,
  subscriptionMax: 20,
  subscriptionTypes: 'video,dynamic',
  replyNotifyEnabled: true,
  replyNotifyIntervalMinutes: 120,
  voiceEnabled: true,
  voiceTtsVoice: '',
  voiceAlways: false,
  voiceMirror: true,
  voiceReplaceText: false,
  voiceTriggerMode: 'off',
  voiceTriggerKeywords: '',
  voiceTestChatId: '',
  biliPushEnabled: true,
  biliPushIntervalMinutes: 5,
  biliPushMaxPerPush: 5,
  biliPushQuietHours: '',
  sessionStartTimeoutSeconds: 20,
  heartbeatMinutes: 10,
  logLevel: 'info',
  memoryEnabled: true,
  memoryAutoCapture: true,
  imageCache: 'all',
  imageCacheMaxBytes: 2 * 1024 * 1024,
  imageCacheDailyCap: 100,
  imageCacheRetentionDays: 7,
  proactiveEnabled: false,
  proactiveRatePerHour: 3,
  proactiveCooldownMinutes: 10,
  proactiveQuietHours: '00:00-08:00',
  proactiveHotMessages: 3,
  proactiveHeatScaling: true,
  mediaPulseMinSeconds: 30,
  mediaPulseMaxSeconds: 120,
  proactiveHeatLowMax: 2,
  proactiveHeatHotMin: 3,
  proactiveFreshSeconds: 300,
  memoryBackend: 'mnemon',
  memorySpaces: '',
  memorySpacePrefix: 'napcat-',
  recentLimit: 200,
  injectRecent: 20,
  injectMaxChars: 4000,
  warmupStaleMinutes: 10,
  archiveEvery: 50,
  archiveIdleMinutes: 2,
  archiveEventDays: 45,
  diaryReviewEnabled: true,
  diaryTime: '23:00',
  warmupImages: true,
  warmupImageLimit: 30,
}

/** volatile 字段在运行时是 `{ get(): T }` 的稳定引用（cosmokit 的 Volatile）。 */
interface VolatileRef<T> {
  get(): T
}

/** 取活值：volatile 引用调 get()，普通值原样返回。 */
export function readVolatile<T>(value: T | VolatileRef<T> | undefined): T | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value === 'object' && typeof (value as VolatileRef<T>).get === 'function') {
    return (value as VolatileRef<T>).get()
  }
  return value as T
}

/** 用内置默认值补齐调用方配置（volatile 字段读出来是引用，需要 get()）。 */
/** 单个槽位的默认参数（没配过时用它，UI 里显示为空）。 */
function slotDefault(id: string): BackendConfig {
  return {
    id,
    label: id === 'napcat' ? 'NapCat' : id === 'gocq' ? 'qq-protocol' : id,
    mode: 'forward',
    url: '',
    accessToken: '',
    host: '127.0.0.1',
    port: id === 'gocq' ? 6700 : 8643,
    botQQ: '',
    reconnectMaxAttempts: 0,
  }
}

/**
 * 把 backends 归一化成固定两个槽位（napcat / gocq），并做旧配置迁移：
 * 以前只有顶层 url/accessToken/mode/host/port/botQQ —— 这些迁进 napcat 槽，
 * gocq 槽为空，等着用户填（这样"之后切过去"不用先加一条）。
 */
function normalizeBackends(raw: unknown, legacy: Pick<Config, 'mode' | 'url' | 'accessToken' | 'host' | 'port' | 'botQQ' | 'reconnectMaxAttempts'>): BackendConfig[] {
  const incoming = new Map<string, Partial<BackendConfig>>()
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (item === null || typeof item !== 'object') continue
      const entry = item as Partial<BackendConfig>
      const id = typeof entry.id === 'string' ? entry.id.trim() : ''
      if (id !== '') incoming.set(id, entry)
    }
  }
  // 旧配置迁移：一个槽位都没有、但顶层配了地址 → 装进 napcat
  if (incoming.size === 0 && legacy.url.trim() !== '') {
    incoming.set('napcat', { ...legacy, id: 'napcat', label: 'NapCat' })
  }
  return BACKEND_IDS.map((id) => {
    const base = slotDefault(id)
    const patch = incoming.get(id)
    if (patch === undefined) return base
    const merged: BackendConfig = { ...base, ...patch, id }
    if (merged.label.trim() === '') merged.label = base.label
    // 兜底迁移：多客户端上线后，第一次保存可能把空槽位写回来（旧顶层值还在时）
    if (id === 'napcat' && merged.url.trim() === '' && legacy.url.trim() !== '') {
      merged.url = legacy.url
      merged.mode = legacy.mode
      merged.host = legacy.host
      merged.port = legacy.port
      if (merged.accessToken === '') merged.accessToken = legacy.accessToken
      if (merged.botQQ === '') merged.botQQ = legacy.botQQ
    }
    return merged
  })
}

/** 取当前生效的客户端（找不到就退回第一个槽位，保证永远有值）。 */
export function backendOf(config: Config, id?: string): BackendConfig {
  const target = id ?? config.activeBackend
  const backend = config.backends.find(item => item.id === target) ?? config.backends[0] ?? slotDefault('napcat')
  // 设置页可能拿不到脱敏后的 secret：槽位 token 为空时用顶层 token 兜底
  if (backend.accessToken.trim() === '' && config.accessToken.trim() !== '') {
    return { ...backend, accessToken: config.accessToken }
  }
  return backend
}

export function resolveConfig(input: Partial<Config> | undefined): Config {
  const merged: Config = { ...DEFAULTS }
  for (const key of Object.keys(DEFAULTS) as (keyof Config)[]) {
    const value = readVolatile(input?.[key] as unknown as Config[keyof Config])
    if (value !== undefined) (merged as unknown as Record<string, unknown>)[key] = value
  }
  // backends / activeBackend 要在其余字段之后再归一化（迁移要用到顶层旧值）
  merged.backends = normalizeBackends(merged.backends, merged)
  const wanted = typeof merged.activeBackend === 'string' ? merged.activeBackend.trim() : ''
  if (!merged.backends.some(item => item.id === wanted)) {
    const withUrl = merged.backends.find(item => item.url.trim() !== '')
    merged.activeBackend = withUrl?.id ?? BACKEND_IDS[0]
  } else {
    merged.activeBackend = wanted
  }
  return merged
}
