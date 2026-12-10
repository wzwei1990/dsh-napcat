/**
 * QQ 会话 ↔ dsh agent 的桥。
 *
 * 入站：OneBot 消息事件 → 策略/门控 → 每个会话一个 agent → `agent.followup(用户消息)`
 * 出站：订阅会话事件（`session/event`）→ 回合结束时把助手文本按长度分段发回 QQ
 *
 * 会话 id 由 QQ 会话确定性地派生（`napcat-private-<QQ>` / `napcat-group-<群号>`），
 * 重启后 create 失败即回退 resume，于是同一 QQ 会话自动续上上下文。
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { mkdir, open } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, relative } from 'node:path';
import { installModelSelection } from '@deepseek-ai/dsh-agent';
import { collectCookieAlerts } from './cookiealert.js';
import { PersonaStateStore, eventOf, renderPersonaState } from './personastate.js';
import { UnifiedStore, renderEntities } from './unified.js';
import { formatChatDetail, shortChatKey } from './heartbeat.js';
import { cleanupOldFiles } from './maintenance.js';
import { buildDiaryPrompt, diaryKeyAllowed, isDiaryDue, parseDiaryPayload, parseDiaryTime } from './diary.js';
const installSelectionCompat = installModelSelection;
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { SessionId as makeSessionId } from '@deepseek-ai/dsh-session';
import { allowAccess, chatRefOf, isAdmin, sessionIdForChat } from './chat.js';
import { judgeSticker, readImageHeader } from './sticker.js';
import { bumpImageFreq, imageKey, loadImageFreq } from './imagefreq.js';
import { listCards, loadCard, renderPersona } from './persona.js';
import { extractMediaLink, fetchLinkCard, renderLinkBlock } from './links.js';
import { buildRefusalPrompt, cleanRefusal, detectDanger } from './danger.js';
import { findKeyword, mentions, repliesToAny, segmentsOf, shortHash, stripKeyword, titleFrom, toText } from './text.js';
import { MemoryStore } from './memory.js';
import { GameWiki } from './gamewiki.js';
import { BiliLink, extractBiliLink } from './bililink.js';
import { DouyinLink, extractDouyinLink } from './douyinlink.js';
import { ParseStore } from './parse-store.js';
import { extractHeyboxLink, fetchHeyboxPost, renderHeyboxBlock } from './heybox.js';
import { formatItem } from './bilipush.js';
import { workspaceDirFor } from './workspace.js';
import { SubscriptionStore, pollSubscription } from './subscriptions.js';
import { ProviderRegistry } from './providers.js';
import { ImageCache } from './imagecache.js';
import { buildArchivePrompt, parseArchivePayload } from './archive.js';
import { faceFor } from './faces.js';
import { defaultMemeDirs, MemeLibrary, readMemeSettings } from './meme.js';
import { localToBase64Url } from './media.js';
import { decide, FRESH_SECONDS, HOT_WINDOW_MS, inQuietHours, maxPerHourOf, newChatState, parseQuietHours, pruneSentAt, scoreHeat, windowMsOf } from './proactive.js';
import { DEFAULT_MAX_FILE_BYTES, DEFAULT_MAX_IMAGE_BYTES, DEFAULT_MAX_VIDEO_BYTES, base64UrlToBuffer, downloadToFile, downloadToFileStream, ensureInbox, fetchToBase64Url, imageMediaType, nameFromRef } from './media.js';
import { appendFile, readFile, writeFile } from 'node:fs/promises';
/** 投递后多久没收到 turn/start 就判定会话失效。 */
/** 一次合并最多几条 / 最长多少字（防刷屏把上下文撑爆）。 */
/** busy 兜底：超过这么久还没收到 turn/end，就当这一轮丢了，强制解除。 */
const BUSY_MAX_MS = 15 * 60 * 1000;
/** 记住「最近发过的视频」多久（毫秒）：触发消息不带视频时，用它补解析。 */
/** 每个会话最多记几个最近视频（只留最后一个会被用，留几个便于调试/容错）。 */
const RECENT_VIDEO_MAX = 3;
/**
 * DSH 会话侧的「append 正在发布」冲突。
 * 多个群友几乎同时说话时，turn/end 刚触发合并投递、上一次 append 还没发布完，就会撞上这个错。
 * 它**不代表会话坏掉**：重试即可，绝不能当成会话失效去重置（否则会把正常会话丢掉）。
 */
export function isAppendCollision(reason) {
    return /cannot reenter while another append/i.test(reason) || /another append is being published/i.test(reason);
}
/**
 * 上一轮还在跑时，这条新消息要不要插队（立刻追加进当前轮）。
 * @param mode merge=从不插队；insert=总是插队；hybrid=当前轮跑够久才插队
 * @param runningMs 当前轮已经跑了多久
 * @param afterMs hybrid 的阈值
 */
export function shouldInterrupt(mode, runningMs, afterMs) {
    if (mode === 'insert')
        return true;
    if (mode === 'merge')
        return false;
    return runningMs >= Math.max(1000, afterMs);
}
const MERGE_MAX_ITEMS = 6;
const MERGE_MAX_CHARS = 4000;
export class Bridge {
    opts;
    /** 群/私聊记忆（一群一目录 + mnemon 长期记忆）。 */
    mem;
    pstate;
    unified;
    /** 游戏 wiki 联动（查一次，按意图包装；失败静默） */
    gameWiki;
    /** B 站链接 → 「看过」上下文（弹幕高光 + 字幕节选） */
    biliLink;
    /** 抖音链接 → 元数据上下文（标题/作者/点赞，走 amagi） */
    douyinLink;
    /** 订阅表（B 站/以后其它平台共用） */
    /** 由 index 传入，保证工具与轮询共用同一个 store */
    subStore;
    /** 数据源注册表 */
    providers;
    /** 已尝试预热的聊天（每会话一次）。 */
    /** 上次预热尝试时间（避免频繁重试）。 */
    warmAttempts = new Map();
    chats = new Map();
    /** 每个会话最近发过的视频（触发消息不带媒体时用来补解析）。 */
    recentVideos = new Map();
    /** 已进过上下文联系表的图片路径，避免连续几轮重复拼同一批图 */
    sheetSeen = new Map();
    /**
     * 统一解析缓存：B站 / 抖音 / QQ 视频共用同一份（一份解析结果，多处复用）。
     * key = 规范化 URL 或 fileRef；成功 30 分钟、失败 2 分钟负缓存，同 key 并发只解析一次。
     */
    parseStore = new ParseStore();
    /** 已经补解析过的「会话|视频」组合，避免同一条视频被反复下载抽帧。 */
    parsedVideos = new Set();
    /** 语音识别缓存：fileRef → { path, text }（触发判定与入站处理共用，避免识别两次） */
    voiceCaches = new Map();
    bySession = new Map();
    /** 归档/失效后换用新会话 id 的后缀（下次建会话时带上）。 */
    sessionSuffixes = new Map();
    /** sessionId → 渲染好的人设块（同步注入 systemPrompt.context 用）。 */
    personaBySession = new Map();
    /** sessionId → 人设块最后一次生成时间（10 分钟缓存，避免每轮读盘）。 */
    personaBuiltAt = new Map();
    sessionEventOff;
    stopped = false;
    mentionWarned = false;
    constructor(opts) {
        this.opts = opts;
        this.gameWiki = new GameWiki({
            ctx: opts.ctx,
            enabled: opts.config.gameWikiEnabled,
            log: opts.log,
        });
        this.subStore = opts.subscriptions?.store ?? new SubscriptionStore({ log: opts.log });
        this.providers = opts.subscriptions?.registry ?? new ProviderRegistry({ ctx: opts.ctx, log: opts.log });
        this.biliLink = new BiliLink({
            ctx: opts.ctx,
            enabled: opts.config.biliEnabled,
            subtitleChars: opts.config.biliSubtitleChars,
            storyboard: opts.config.biliStoryboard,
            store: this.parseStore,
            contextTtlMs: opts.config.mediaContextMinutes * 60_000,
            log: opts.log,
        });
        this.douyinLink = new DouyinLink({ ctx: opts.ctx, enabled: true, store: this.parseStore, contextTtlMs: opts.config.mediaContextMinutes * 60_000, log: opts.log });
        const memoryRoot = normalizePath(join(normalizePath(opts.config.workspacePath) || process.cwd(), 'memory'));
        this.pstate = new PersonaStateStore({ root: memoryRoot, log: opts.log });
        this.unified = new UnifiedStore(memoryRoot);
        this.mem = new MemoryStore({
            ctx: opts.ctx,
            root: memoryRoot,
            spacePrefix: opts.config.memorySpacePrefix,
            backend: opts.config.memoryBackend,
            autoCapture: opts.config.memoryAutoCapture,
            spaces: opts.config.memorySpaces,
            recentLimit: opts.config.recentLimit,
            injectRecent: opts.config.injectRecent,
            injectMaxChars: opts.config.injectMaxChars,
            log: opts.log,
        });
        this.invalidatePersona();
    }
    start() {
        this.stopped = false;
        this.sessionEventOff = this.opts.ctx.on('session/event', (session, event) => {
            this.onSessionEvent(session, event);
        });
        // 归档定时器：60 秒检查一次。不 unref（进程常驻，unref 只影响退出，别让定时器变成孤儿）
        this.archiveTimer = setInterval(() => { void this.archiveTick(); }, 60_000);
        // 主动发言：每 60 秒补一次评估（冷清群靠消息触发会很久才掷一次骰子）
        this.proactiveTimer = setInterval(() => { void this.proactiveTick(); }, 60_000);
        // B 站 UP 更新推送：每 60 秒检查一次，但按 biliPushIntervalMinutes 节流
        this.biliPushTimer = setInterval(() => { void this.subscriptionTick(); }, 60_000);
        // B 站评论回复 → 管理员私聊（低频：默认两小时一次）
        this.replyTimer = setInterval(() => { void this.replyNotifyTick(); }, 60_000);
        // cookie 健康状态 → 管理员私聊（dsh-bili 一天查一次；这里每小时看一次状态切换）
        this.cookieHealthTimer = setInterval(() => { void this.cookieHealthTick(); }, 60_000);
        // 每日回顾：每分钟看一眼，到 diaryHour 且今天没写过就跑一次
        this.diaryTimer = setInterval(() => { void this.diaryTick(); }, 60_000);
        this.scheduleTimer = setInterval(() => { void this.scheduleTick(); }, 60_000);
        setTimeout(() => { void this.startupMaintenance(); }, 15_000);
        // 运行心跳：即使什么也没发生，也每 N 分钟打一条状态摘要
        this.stats.startedAt = Date.now();
        this.stats.lastHeartbeatAt = Date.now();
        this.heartbeatTimer = setInterval(() => { this.heartbeatTick(); }, 60_000);
        setTimeout(() => { void this.archiveTick(); }, 5_000);
        void this.restoreArchivePending();
        void this.logMemeLibrary();
        this.opts.log('info', '归档定时器已启动（每 60 秒检查；群空闲 ' + String(this.opts.config.archiveIdleMinutes) + ' 分钟后执行）');
        this.opts.log('info', '桥已就绪（每个 QQ 会话一个 agent）');
    }
    async stop() {
        this.stopped = true;
        if (this.archiveTimer !== undefined) {
            clearInterval(this.archiveTimer);
            this.archiveTimer = undefined;
        }
        if (this.proactiveTimer !== undefined) {
            clearInterval(this.proactiveTimer);
            this.proactiveTimer = undefined;
        }
        if (this.heartbeatTimer !== undefined) {
            clearInterval(this.heartbeatTimer);
            this.heartbeatTimer = undefined;
        }
        if (this.biliPushTimer !== undefined) {
            clearInterval(this.biliPushTimer);
            this.biliPushTimer = undefined;
        }
        this.sessionEventOff?.();
        this.sessionEventOff = undefined;
        // 归档会话与收集器一并释放（否则 stop 后还留着事件监听）
        for (const collector of this.archiveCollectors.values()) {
            clearTimeout(collector.timer);
            collector.resolve('');
        }
        this.archiveCollectors.clear();
        const archiveAgents = [...this.archiveAgents.values()];
        this.archiveAgents.clear();
        for (const handle of archiveAgents) {
            try {
                await handle.dispose();
            }
            catch {
                // 单个失败不影响其它
            }
        }
        const states = [...this.chats.values()];
        this.chats.clear();
        this.bySession.clear();
        for (const state of states) {
            try {
                await state.dispose();
            }
            catch {
                // 单个会话 dispose 失败不影响其它会话
            }
        }
    }
    /** 一条 OneBot 事件进站。 */
    async handleEvent(event) {
        try {
            await this.handleEventInner(event);
        }
        catch (error) {
            let cwd;
            try {
                const ref = chatRefOf(event);
                if (ref !== undefined)
                    cwd = join(normalizePath(this.opts.config.workspacePath) || process.cwd(), 'napcat', (ref.kind === 'group' ? 'group-' : 'private-') + ref.id);
            }
            catch {
                // 取不到就写默认位置
            }
            this.debugLog(cwd, '出站异常: ' + describe(error));
            throw error;
        }
    }
    // ── 群聊图片缓存 ──
    /** 每个 cwd 一个图片缓存（配额/清理按 cwd 独立）。 */
    imageCaches = new Map();
    /** 已经清理过过期目录的 cwd。 */
    /** 每个 cwd 最近一次清理时间（每小时最多扫一次）。 */
    imageCacheSweepAt = new Map();
    /** 危险请求拒绝提示的节流时间（每会话 10 分钟一次，避免刷屏）。 */
    dangerNoticeAt = new Map();
    imageCacheFor(cwd) {
        const existing = this.imageCaches.get(cwd);
        if (existing !== undefined)
            return existing;
        const cache = new ImageCache({
            cwd,
            maxBytes: this.opts.config.imageCacheMaxBytes,
            dailyCap: this.opts.config.imageCacheDailyCap,
            retentionDays: this.opts.config.imageCacheRetentionDays,
            log: this.opts.log,
        });
        this.imageCaches.set(cwd, cache);
        const lastSweep = this.imageCacheSweepAt.get(cwd) ?? 0;
        if (Date.now() - lastSweep > 3_600_000) {
            this.imageCacheSweepAt.set(cwd, Date.now());
            void cache.sweep().then(removed => {
                if (removed > 0)
                    this.opts.log('info', '清理过期图片/收件箱文件 ' + removed + ' 个: ' + cwd);
            });
        }
        return cache;
    }
    /**
     * 观察层用：把消息里的图片落盘（imageCache=all 时），并把文件名写进聊天记录，
     * 这样之后能用 read_image 回头看群里的图/表情包。
     */
    async prepareRecentText(ref, msg, rawText, nick) {
        const segments = segmentsOf(msg.message);
        const images = segments.filter(seg => seg.type === 'image');
        const faces = segments.filter(seg => seg.type === 'face' || seg.type === 'mface');
        if (this.opts.config.imageCache === 'off') {
            // 图片不缓存，但视频/语音的时长与转写仍然要写进记录（只读缓存里的转写，不额外花钱）
            let text = rawText;
            for (const seg of segments.filter(item => item.type === 'video' || item.type === 'record').slice(0, 2)) {
                const holder = seg.type === 'video' ? '[视频]' : '[语音]';
                const data = (seg.data ?? {});
                const seconds = Number(data.duration ?? 0);
                const size = Number(data.file_size ?? 0);
                const suffix = [seconds > 0 ? Math.round(seconds) + '秒' : '', size > 0 ? Math.round(size / 1024) + 'KB' : '']
                    .filter(part => part !== '').join(' ');
                const fileRef = String(data.file ?? '');
                const cached = fileRef === '' ? undefined : this.voiceCaches.get(fileRef);
                const transcript = seg.type === 'record' && cached !== undefined && cached.text.trim() !== '' ? ' 转写：' + cached.text.trim() : '';
                text = text.replace(holder, holder.replace(']', '') + (suffix === '' ? '' : '(' + suffix + ')') + ']' + transcript);
            }
            return faces.length > 0 ? text.replace(/[表情]/g, '[表情]') : text;
        }
        const hasVideoOrVoice = segments.some(seg => seg.type === 'video' || seg.type === 'record');
        if (images.length === 0 && faces.length === 0 && !hasVideoOrVoice)
            return rawText;
        let cwd = normalizePath(this.opts.config.workspacePath);
        try {
            cwd = await this.cwdFor(ref);
        }
        catch {
            // 用工作区根目录兜底
        }
        const cache = this.imageCacheFor(cwd);
        // QQ 视频与 B站/抖音链接一样后台解析：观察层先下载+抽帧，触发时直接用缓存
        const inboxDirBg = join(cwd, 'napcat-inbox');
        for (const seg of segments.filter(item => item.type === 'video').slice(0, 2)) {
            const fileRef = String(seg.data.file ?? '');
            if (fileRef !== '')
                void this.ensureVideoParsed(fileRef, inboxDirBg);
        }
        for (const face of faces.slice(0, 3)) {
            const name = String(face.data.name ?? face.data.id ?? '');
            if (name !== '')
                void cache.noteFace(ref.key, nick, name);
        }
        const saved = [];
        let stickerCount = 0;
        const inboxDir = join(cwd, 'napcat-inbox');
        for (const seg of images.slice(0, 3)) {
            const fileRef = String(seg.data.file ?? '');
            if (fileRef === '')
                continue;
            try {
                const info = await this.opts.conn.call('get_image', { file: fileRef });
                const url = info?.url;
                if (typeof url !== 'string' || url === '')
                    continue;
                const hit = await cache.save({ url, chatKey: ref.key, nick, name: nameFromRef(fileRef, 'image.png') });
                if (hit === undefined)
                    continue;
                // 表情包只记标记、不记路径：历史里给它路径，模型就会去 read_image 然后描述画面
                const summary = String(seg.data?.summary ?? '');
                const verdict = await this.stickerOfFile(hit.path, hit.bytes, summary, inboxDir);
                if (verdict.sticker) {
                    stickerCount += 1;
                }
                else {
                    // 写成相对工作目录的路径，模型才能用 read_image 直接打开（只写文件名是打不开的）
                    saved.push(relative(cwd, hit.path).replace(/\\/g, '/'));
                }
            }
            catch (error) {
                // 提升到 info：以前是 debug，图片缓存失败在线上完全不可见，
                // 历史里只剩裸 [图片]，排查时根本不知道是"没缓存"还是"没收到"。
                this.opts.log('info', '图片缓存失败（该条历史只会留下 [图片]）: ' + (error instanceof Error ? error.message : String(error)));
            }
        }
        // 视频/语音在观察层不下载（群里一刷就是一串，下载太贵），但把时长/大小带上，
        // 这样模型至少知道"有人发了一段 12 秒的视频 / 3 秒的语音"，而不是光看到占位符。
        const describeMedia = (seg) => {
            const data = (seg.data ?? {});
            const seconds = Number(data.duration ?? 0);
            const size = Number(data.file_size ?? 0);
            const suffix = [
                seconds > 0 ? Math.round(seconds) + '秒' : '',
                size > 0 ? Math.round(size / 1024) + 'KB' : '',
                typeof data.file === 'string' && data.file !== '' ? '可点开' : '',
            ].filter(part => part !== '').join(' ');
            return suffix === '' ? '' : '(' + suffix + ')';
        };
        let text = rawText;
        const videos = segments.filter(seg => seg.type === 'video');
        if (videos.length > 0) {
            let replaced = false;
            for (const seg of videos.slice(0, 2)) {
                text = text.replace('[视频]', replaced ? '[视频' + describeMedia(seg) + ']' : '[视频' + describeMedia(seg) + ']');
                replaced = true;
            }
        }
        // 记住本会话最近发过的视频：后面「有人 @机器人问那个视频」时用它补解析
        for (const seg of segments.filter(item => item.type === 'video').slice(0, 2)) {
            const fileRef = String(seg.data?.file ?? '');
            this.rememberRecentVideo(ref.key, fileRef);
        }
        const records = segments.filter(seg => seg.type === 'record');
        if (records.length > 0) {
            for (const seg of records.slice(0, 2)) {
                const fileRef = String(seg.data?.file ?? '');
                // 已经因为触发判定转写过的语音：把文字也写进记录（模型回看聊天能知道对方说了什么，且不多花钱）
                const cached = fileRef === '' ? undefined : this.voiceCaches.get(fileRef);
                const transcript = cached !== undefined && cached.text.trim() !== '' ? ' 转写：' + cached.text.trim() : '';
                text = text.replace('[语音]', '[语音' + describeMedia(seg) + ']' + transcript);
            }
        }
        // 只有表情包、没有别的文字：仍然记一条 `[表情包]`（这是"有人发了贴纸"的唯一线索），
        // 由 MemoryStore 把同一人连发的折叠成 [表情包×N]
        if (saved.length === 0 && stickerCount === 0)
            return text.trim();
        const notes = [];
        if (saved.length > 0)
            notes.push('[图片:' + saved.join(',') + ']');
        if (stickerCount > 0)
            notes.push(new Array(stickerCount).fill('[表情包]').join(' '));
        // 去掉孤立的 [图片] 占位符，避免留下「 [表情包]」这种前导空格
        const head = text.replace(/\[图片\]/g, '').trim();
        return (head === '' ? notes.join(' ') : head + ' ' + notes.join(' ')).trim();
    }
    // ── 主动发言（伪人模式）──
    /** 每聊天的主动发言状态。 */
    proactiveStates = new Map();
    /** 该聊天最近「他人消息」的时间戳（观察窗口内计数用）。 */
    chatter = new Map();
    /** 最近的群消息正文（热量分用：看内容而不是只数条数） */
    recentMsgs = new Map();
    /** 首次计数时用历史缓冲回填窗口的 promise：判定前要等它，否则重启后会误判「只有 1 条」。 */
    chatterReady = new Map();
    /** 已投递主动发言请求、等待回复拦截的聊天。 */
    pendingProactive = new Set();
    /** 每次主动发言的投递时间（用于超时清理，避免卡死后再也不插话） */
    proactiveStartedAt = new Map();
    /** 群禁言到什么时候（毫秒）：期间不发消息，也跳过主动发言。 */
    mutedUntil = new Map();
    /** 表情库（懒加载）。 */
    memeLibrary;
    /** 表情库目录摘要缓存（TTL 60 秒，图库变了能自动更上）。 */
    memeCatalogCache;
    /** 归档定时器与运行时状态（独立静默会话，输出不进 QQ）。 */
    archiveTimer;
    /** 主动发言的定时评估器（每 60 秒扫一遍有动静的群） */
    proactiveTimer;
    /** 运行心跳：每 N 分钟打一条状态摘要（用来区分"没人说话"和"出故障了"） */
    heartbeatTimer;
    biliPushTimer;
    replyTimer;
    cookieHealthTimer;
    diaryTimer;
    scheduleTimer;
    diaryRunning = false;
    diaryAttempted = new Map();
    /** 每天/每种跳过原因只提示一次，避免整点内每分钟刷屏 */
    diaryNoted = new Map();
    /** 记录「这个日期 + 这个 diaryTime」已提示过；改时间后会重新提示一次 */
    diaryDueNotedKey = '';
    diaryAgents = new Map();
    cookieHealthLastAt = 0;
    /** 上一次看到的 cookie 健康状态（只在切换时提醒） */
    cookieHealthSeen = {};
    replyTickAt = 0;
    /** 上次推送检查时间（节流用） */
    biliPushLastAt = 0;
    /** 上次订阅轮询时间（节流用） */
    subTickAt = 0;
    /** 按会话拆的计数（心跳按群展示，避免多群混在一起） */
    chatStats = new Map();
    hbChatSnapshot = new Map();
    stats = {
        startedAt: Date.now(),
        messages: 0,
        groupMessages: 0,
        privateMessages: 0,
        dispatched: 0,
        replyTurns: 0,
        proactiveTurns: 0,
        sent: 0,
        proactiveSent: 0,
        proactiveSkipped: 0,
        lastSelfSpokeAt: 0,
        proactiveEvalCount: 0,
        proactiveLastReason: '',
        proactiveLastHeat: 0,
        proactiveLastTier: '',
        proactiveLastEvalAt: 0,
        lastMessageAt: 0,
        lastHeartbeatAt: 0,
        quietWarnedAt: 0,
        /** 上次心跳时的计数快照：心跳展示两次心跳之间的增量 */
        hbSnapshot: { group: 0, priv: 0, sent: 0, reply: 0, proactive: 0, eval: 0, proactiveSent: 0, skipped: 0 },
    };
    archiveAgents = new Map();
    archiveRunning = new Set();
    archiveLastActivity = new Map();
    archiveCollectors = new Map();
    /** 最近发过的原生表情 id（避免同一句描述永远同一个表情）。 */
    recentFaceIds = [];
    /** 最近用过的表情描述（注入给模型，提示它别连着用同一个）。 */
    recentMemeCaptions = [];
    /** 待处理的归档批次（素材路径/条数/时间范围），随下一轮回复一起产出归档 JSON。 */
    archivePending = new Map();
    /** 各聊天连续几条回复没带表情（到阈值就在注入里轻推一把）。 */
    repliesSinceMeme = new Map();
    /** 归档连续几轮没产出（到 3 就丢弃重建）。 */
    archiveMiss = new Map();
    /** 最近发过的表情文件（避免连续重复同一张）。 */
    recentMemeFiles = [];
    /** 机器人自己的 QQ（配置没填时用 get_login_info 取一次后缓存）。 */
    selfQqCache = '';
    /** 上次「被硬门挡住」的提示时间（防刷屏，每群 10 分钟一条）。 */
    proactiveNoticeAt = new Map();
    /** 评估计数（每群：窗口内评估次数 + 最后一次未中原因），用于 30 分钟一条诊断 */
    proactiveEval = new Map();
    /** 记录一条他人消息（供主动发言判断"有没有人在聊"）。 */
    /** 记一条消息正文（热量分用），只留最近 40 条 */
    noteRecentMessage(ref, text, sender, hasMedia) {
        const list = this.recentMsgs.get(ref.key) ?? [];
        list.push({ at: Date.now(), text: text.slice(0, 200), sender, hasMedia });
        if (list.length > 40)
            list.splice(0, list.length - 40);
        this.recentMsgs.set(ref.key, list);
    }
    noteChatter(ref) {
        const now = Date.now();
        const windowMs = windowMsOf({ cooldownMinutes: this.opts.config.proactiveCooldownMinutes });
        const cached = this.chatter.get(ref.key);
        const list = (cached ?? []).filter(at => now - at < windowMs);
        list.push(now);
        this.chatter.set(ref.key, list);
        // 重启后第一次计数：用缓冲里的历史时间戳补齐（否则"近 10 分钟"永远从 0 开始，刚重启就被拦）
        if (cached === undefined && this.opts.config.proactiveEnabled) {
            const seeding = this.mem.recentTimestamps(ref.key, 200).then(stamps => {
                const merged = [...stamps, ...(this.chatter.get(ref.key) ?? [])].filter(at => Date.now() - at < windowMs);
                merged.sort((left, right) => left - right);
                this.chatter.set(ref.key, merged);
            });
            this.chatterReady.set(ref.key, seeding.then(() => undefined, () => undefined));
        }
    }
    /**
     * 运行心跳（每 60 秒检查一次，按配置间隔打一条 info）：
     * 回答"现在到底什么情况"——连没连上、收了多少消息、回复了几轮、主动发言开没开。
     */
    /**
     * B 站 UP 更新推送：读 dsh-bili 的 outbox（按群过滤），发到群里再 ack。
     * 完全解耦：没装 dsh-bili 时 hasService() 为 false，静默跳过。
     */
    /**
     * 订阅轮询 + 推送：
     *   ① 取一个到期订阅 → 用对应 provider 拉最新 → 写队列
     *   ② 把队列里属于本群的条目发出去 → ack
     * 没有任何 provider 时静默跳过（不提示装某个插件）。
     */
    async subscriptionTick() {
        if (this.stopped)
            return;
        if (!this.opts.config.subscriptionEnabled)
            return;
        const now = Date.now();
        const intervalMs = Math.max(1, this.opts.config.biliPushIntervalMinutes) * 60_000;
        const dueNow = this.subStore.due(now, 1);
        if (dueNow[0] !== undefined && (this.subTickAt === 0 || now - this.subTickAt >= intervalMs)) {
            this.subTickAt = now;
            const sub = dueNow[0];
            const provider = this.providers.get(sub.provider);
            if (provider === undefined) {
                this.opts.log('debug', '订阅 ' + sub.name + ' 的数据源 ' + sub.provider + ' 不可用，跳过本轮');
            }
            else {
                await pollSubscription(sub, {
                    store: this.subStore,
                    provider,
                    intervalMinutes: Math.max(5, this.opts.config.subscriptionIntervalMinutes),
                    log: this.opts.log,
                }).catch(() => undefined);
            }
        }
        // 推送：每群按自己的 chatKey 取队列。
        // 注意：队列在本插件自己的 SubscriptionStore 里（queue.jsonl），与 dsh-bili 无关，
        // 所以不能再用 biliPusher.hasService() 当门——新版 dsh-bili 已移除 pending/ack
        // 这套"数据源代管推送"的接口（改为只提供数据、推送归渠道插件），那道检查会恒为 false，
        // 导致队列里的条目永远发不出去（2026-11-13 实测：4 条待推送 9 分钟没投递）。
        // 没有 dsh-bili 时 provider 取不到数据，队列自然为空，不需要额外判空。
        const minuteOfDay = new Date(now).getHours() * 60 + new Date(now).getMinutes();
        if (inQuietHours(minuteOfDay, parseQuietHours(this.opts.config.biliPushQuietHours)))
            return;
        for (const [key, chat] of this.chats) {
            if (chat.ref.kind !== 'group')
                continue;
            const taken = this.subStore.pending('napcat:' + key, Math.max(1, this.opts.config.biliPushMaxPerPush), key);
            if (taken.length === 0)
                continue;
            // 旧内容不再推：超过 24h 的条目直接 ack 丢弃（用户 2026-11-13 明确"旧的不发了"）。
            // 启动时 pruneStale 也会清一次，这里是长跑进程的兜底。
            const cutoff = now - 24 * 60 * 60_000;
            const stale = taken.filter(item => (item.addedAt ?? 0) < cutoff || (item.pubdate > 0 && item.pubdate * 1000 < cutoff));
            const fresh = taken.filter(item => (item.addedAt ?? 0) >= cutoff && (item.pubdate <= 0 || item.pubdate * 1000 >= cutoff));
            if (stale.length > 0) {
                await this.subStore.ack(stale.map(item => item.id), 'napcat:' + key).catch(() => undefined);
                this.opts.log('info', '订阅推送 ' + key + '：丢弃 ' + String(stale.length) + ' 条超过 24h 的旧推送');
            }
            if (fresh.length === 0)
                continue;
            try {
                for (const item of fresh) {
                    await this.sendPushItem(chat, item);
                }
                await this.subStore.ack(fresh.map(item => item.id), 'napcat:' + key);
                this.opts.log('info', '订阅推送 ' + key + '：' + fresh.length + ' 条');
            }
            catch (error) {
                this.opts.log('warn', '订阅推送失败 ' + key + '（下次重试）: ' + describe(error));
            }
        }
    }
    /**
     * cookie 健康通知：读 dshBili.cookieHealth()，只在 ok↔invalid 切换时私聊管理员。
     * 每小时看一次状态；dsh-bili 自己按天检查，不产生额外网络请求。
     */
    async cookieHealthTick() {
        if (this.stopped)
            return;
        const now = Date.now();
        if (now - this.cookieHealthLastAt < 60 * 60_000)
            return;
        this.cookieHealthLastAt = now;
        const service = this.opts.ctx.get?.('dshBili');
        if (service === undefined || typeof service.cookieHealth !== 'function')
            return;
        let health;
        try {
            health = service.cookieHealth();
        }
        catch (error) {
            this.opts.log('debug', '读取 cookie 健康状态失败: ' + describe(error));
            return;
        }
        const admins = this.opts.config.adminUsers.filter(user => /^\d+$/.test(user));
        if (admins.length === 0)
            return;
        const alerts = collectCookieAlerts(health, this.cookieHealthSeen);
        Object.assign(this.cookieHealthSeen, alerts.seen);
        const lines = alerts.lines;
        if (lines.length === 0)
            return;
        const text = lines.join('\n');
        for (const user of admins) {
            try {
                await this.opts.conn.call('send_private_msg', { user_id: user, message: [{ type: 'text', data: { text } }] });
                this.opts.log('info', 'cookie 健康提醒已私聊管理员 ' + user);
            }
            catch (error) {
                this.opts.log('warn', 'cookie 健康提醒发送失败（' + user + '）: ' + describe(error));
            }
        }
    }
    /**
     * B 站评论回复通知（2026-11-05）：低频检查，**只发管理员私聊，不发群**。
     * 检查逻辑与工具 bili_reply_check 共用同一个游标（谁查过都不会重复报）。
     */
    async replyNotifyTick() {
        if (this.stopped)
            return;
        const config = this.opts.config;
        if (!config.replyNotifyEnabled)
            return;
        const admins = config.adminUsers.filter(user => /^\d+$/.test(user));
        if (admins.length === 0)
            return;
        const service = this.opts.ctx.get?.('dshBili');
        if (service?.checkReplies === undefined)
            return;
        const now = Date.now();
        const intervalMs = Math.max(30, config.replyNotifyIntervalMinutes) * 60_000;
        if (this.replyTickAt !== 0 && now - this.replyTickAt < intervalMs)
            return;
        this.replyTickAt = now;
        try {
            const results = await service.checkReplies();
            const fresh = results.filter(result => result.items.length > 0);
            if (fresh.length === 0)
                return;
            for (const result of fresh) {
                const lines = ['【B站评论有新回复】' + result.watch.bvid];
                for (const item of result.items.slice(0, 5)) {
                    lines.push('· ' + (item.author.name || '匿名') + '：' + item.message.replace(/\n+/g, ' ').slice(0, 120));
                }
                if (result.items.length > 5)
                    lines.push('… 还有 ' + String(result.items.length - 5) + ' 条');
                lines.push('https://www.bilibili.com/video/' + result.watch.bvid);
                for (const admin of admins) {
                    try {
                        await this.opts.conn.call('send_msg', {
                            message_type: 'private',
                            user_id: Number(admin),
                            message: lines.join('\n'),
                        });
                    }
                    catch (error) {
                        this.opts.log('warn', '回复通知发管理员失败 ' + admin + ': ' + describe(error));
                    }
                }
            }
            this.opts.log('info', '回复通知已发管理员：' + String(fresh.reduce((sum, result) => sum + result.items.length, 0)) + ' 条新回复');
        }
        catch (error) {
            this.opts.log('warn', '回复通知检查失败: ' + describe(error));
        }
    }
    /** 启动后维护：迁移记忆图、回顾补跑、连接参数预检。 */
    async startupMaintenance() {
        try {
            const backend = this.opts.config.backends.find(item => item.id === this.opts.config.activeBackend)
                ?? this.opts.config.backends[0];
            // 与 backendOf 一致：槽位 token 为空时回退顶层 token，避免误报
            const token = (backend?.accessToken ?? '').trim() !== '' ? backend.accessToken : this.opts.config.accessToken;
            if ((token ?? '').trim() === '') {
                this.opts.log('warn', '启动检查：当前客户端 Access Token 为空，连接 NapCat 可能 401；请到设置页填写');
            }
            const card = this.currentPersonaCard().name;
            const keys = await this.mem.chatKeys();
            for (const key of keys) {
                try {
                    await this.unified.load(key, card);
                }
                catch (error) {
                    this.opts.log('debug', '启动迁移失败 ' + key + ': ' + (error instanceof Error ? error.message : String(error)));
                }
            }
            if (keys.length > 0)
                this.opts.log('info', '启动检查：已确认 ' + String(keys.length) + ' 个会话的记忆图');
            // 媒体 TTL：只清 napcat-inbox/imgs 下 30 天前的缓存图，不碰记忆
            const inbox = join(normalizePath(this.opts.config.workspacePath) || process.cwd(), 'napcat-inbox', 'imgs');
            const removed = await cleanupOldFiles(inbox, 30 * 86_400_000);
            if (removed > 0)
                this.opts.log('info', '媒体清理：删除 ' + String(removed) + ' 个 30 天前的缓存文件');
            await this.diaryTick(true);
        }
        catch (error) {
            this.opts.log('warn', '启动维护失败: ' + (error instanceof Error ? error.message : String(error)));
        }
    }
    /** 日程到点：用她平时的语气提醒一句（不走主动发言的概率门）。 */
    async scheduleTick() {
        if (!this.opts.config.enabled || this.stopped)
            return;
        const now = new Date();
        const minutes = now.getHours() * 60 + now.getMinutes();
        if (inQuietHours(minutes, parseQuietHours(this.opts.config.proactiveQuietHours)))
            return;
        const card = this.currentPersonaCard().name;
        // 不只是活跃会话：重启后没人说话，也要能按已有 schedule.json 提醒
        const keys = new Set([...this.chats.keys(), ...(await this.mem.chatKeys())]);
        for (const key of keys) {
            try {
                const due = await this.pstate.dueSchedule(key, card, now, 10);
                if (due === undefined)
                    continue;
                const ref = this.chats.get(key)?.ref ?? this.chatRefFromKey(key);
                if (ref === undefined)
                    continue;
                if (ref.kind === 'group') {
                    const policy = this.opts.config.groupPolicy;
                    const allowed = policy === 'open' || (policy === 'allowlist' && this.opts.config.groupAllowFrom.includes(ref.id));
                    if (!allowed)
                        continue;
                }
                const chat = this.chats.get(key) ?? await this.ensureChat(ref);
                const today = now.toISOString().slice(0, 10);
                await this.pstate.markScheduleFired(key, card, today, due.time);
                this.opts.log('info', '日程到点 ' + key + '：' + due.time + ' ' + due.what);
                void this.dispatch(chat, '[日程提醒] 现在 ' + due.time + '，你之前计划：' + due.what + '。'
                    + '用你平时在群里的语气提一句（1~2 句，不要像闹钟客服，不要解释这是日程）；'
                    + '如果此刻不想说，就回 __SKIP__。', [], []);
            }
            catch (error) {
                this.opts.log('debug', '日程检查失败 ' + key + ': ' + (error instanceof Error ? error.message : String(error)));
            }
        }
    }
    bumpChatSent(key) {
        const stat = this.chatStats.get(key) ?? { group: 0, priv: 0, sent: 0, eval: 0, proactiveSent: 0, lastAt: 0 };
        stat.sent += 1;
        stat.lastAt = Date.now();
        this.chatStats.set(key, stat);
    }
    heartbeatTick() {
        const minutes = Math.floor(this.opts.config.heartbeatMinutes);
        if (minutes <= 0)
            return;
        const now = Date.now();
        if (now - this.stats.lastHeartbeatAt < minutes * 60_000)
            return;
        this.stats.lastHeartbeatAt = now;
        const upMin = Math.round((now - this.stats.startedAt) / 60_000);
        const connected = this.opts.conn.connected;
        const idleSec = this.stats.lastMessageAt === 0
            ? Math.round((now - this.stats.startedAt) / 1000)
            : Math.round((now - this.stats.lastMessageAt) / 1000);
        const cfg = this.opts.config;
        // 时刻比"距现在 N 秒"好读
        const clockOf = (at) => {
            if (at === 0)
                return '无';
            const d = new Date(at);
            const pad = (n) => String(n).padStart(2, '0');
            return pad(d.getHours()) + ':' + pad(d.getMinutes());
        };
        // 心跳展示"两次心跳之间"的增量（比从启动累计更有意义）。
        const hb = this.stats.hbSnapshot;
        const dGroup = this.stats.groupMessages - hb.group;
        const dPriv = this.stats.privateMessages - hb.priv;
        const dSent = this.stats.sent - hb.sent;
        const dReply = this.stats.replyTurns - hb.reply;
        const dProactive = this.stats.proactiveTurns - hb.proactive;
        const dEval = this.stats.proactiveEvalCount - hb.eval;
        const dProactiveSent = this.stats.proactiveSent - hb.proactiveSent;
        // 按群拆本期增量（最多列 3 个活跃会话）
        const chatDeltas = [];
        for (const [key, stat] of this.chatStats) {
            const prev = this.hbChatSnapshot.get(key) ?? { group: 0, priv: 0, sent: 0, eval: 0, proactiveSent: 0 };
            const delta = { key, group: stat.group - prev.group, priv: stat.priv - prev.priv, sent: stat.sent - prev.sent, eval: stat.eval - prev.eval, proactiveSent: stat.proactiveSent - prev.proactiveSent };
            if (delta.group + delta.priv + delta.sent + delta.eval + delta.proactiveSent > 0)
                chatDeltas.push(delta);
        }
        const chatDetail = formatChatDetail(chatDeltas);
        this.hbChatSnapshot = new Map([...this.chatStats.entries()].map(([key, stat]) => [key, { group: stat.group, priv: stat.priv, sent: stat.sent, eval: stat.eval, proactiveSent: stat.proactiveSent }]));
        // 群最新：找出最近的会话，带上它是哪个群
        let latestKey = '';
        let latestAt = 0;
        for (const [key, stat] of this.chatStats) {
            if (stat.lastAt > latestAt) {
                latestAt = stat.lastAt;
                latestKey = key;
            }
        }
        const groupCount = [...this.chats.values()].filter(chat => chat.ref.kind === 'group').length;
        const privateCount = this.chats.size - groupCount;
        this.stats.hbSnapshot = {
            group: this.stats.groupMessages,
            priv: this.stats.privateMessages,
            sent: this.stats.sent,
            reply: this.stats.replyTurns,
            proactive: this.stats.proactiveTurns,
            eval: this.stats.proactiveEvalCount,
            proactiveSent: this.stats.proactiveSent,
            skipped: this.stats.proactiveSkipped,
        };
        // 主动发言：开关 + 本期评估次数 + 真正说了几次（模型选择不说也算在触发里）
        const proactiveNow = cfg.proactiveEnabled
            ? '开 · 本期评估 ' + dEval + ' 次 · 成功 ' + dProactiveSent + ' 次'
                + (dProactive > dProactiveSent ? '（另有 ' + (dProactive - dProactiveSent) + ' 次模型选择不说）' : '')
                + (this.stats.proactiveEvalCount > 0
                    ? ' · 最近 ' + this.stats.proactiveLastReason + '（' + clockOf(this.stats.proactiveLastEvalAt) + '，热量 ' + this.stats.proactiveLastHeat + '·' + (this.stats.proactiveLastTier === '' ? '?' : this.stats.proactiveLastTier) + '）'
                    : ' · 还没评估过')
            : '关';
        this.opts.log('info', '[心跳] ' + (connected ? '在线' : 'NapCat 未连接')
            + ' | 本期：群消息 ' + dGroup + ' 条' + (dPriv > 0 ? '（私聊 ' + dPriv + '）' : '')
            + (chatDetail === '' ? '' : '（' + chatDetail + '）')
            + ' · 我发 ' + dSent + ' 条（回复 ' + dReply + ' / 主动 ' + dProactive + '）'
            + ' | 主动发言 ' + proactiveNow
            + ' | 群最新 ' + clockOf(latestAt === 0 ? 0 : latestAt) + (latestKey === '' ? '' : '（' + shortChatKey(latestKey) + '）')
            + ' · 我最后 ' + clockOf(this.stats.lastSelfSpokeAt)
            + ' | 会话 ' + this.chats.size + ' 个（群 ' + groupCount + ' / 私聊 ' + privateCount + '）');
        // 连着却长时间没消息：最常见的故障（NapCat 没把群消息上报过来）。
        // 三段门避免夜里/静默时段误报：
        //   ① 静默时段（proactiveQuietHours，默认 00:00-08:00）不告警
        //   ② 从没收到过任何消息不告警（刚启动/刚装，那是配置问题不是故障）
        //   ③ 距上次告警至少 30 分钟
        const nowLocal = new Date(now);
        const quietNow = inQuietHours(nowLocal.getHours() * 60 + nowLocal.getMinutes(), parseQuietHours(cfg.proactiveQuietHours));
        if (connected
            && !quietNow
            && this.stats.messages > 0
            && idleSec > Math.max(1800, minutes * 120)
            && now - this.stats.quietWarnedAt > 30 * 60_000) {
            this.stats.quietWarnedAt = now;
            this.opts.log('warn', '连接正常但已经 ' + Math.round(idleSec / 60) + ' 分钟没收到任何消息：'
                + '检查 NapCat 是否把群消息上报给了这个插件（允许的群 / 上报事件类型）');
        }
    }
    /**
     * 定时评估：冷清群不能只靠"来一条消息掷一次骰子"，否则十几分钟才评估一次。
     * 每 60 秒扫一遍最近还有动静的群，交给同一套决策（内部有 20 秒节流与各类硬门）。
     */
    async proactiveTick() {
        const cfg = this.opts.config;
        if (!cfg.proactiveEnabled || this.stopped)
            return;
        const now = Date.now();
        const windowMs = windowMsOf({ cooldownMinutes: cfg.proactiveCooldownMinutes });
        // 遍历"有消息的群"而不是"已建会话的群"：
        // 会话只在被 @/命中关键字时才建，之前从 chatter 反推，导致没被叫过的群永远不评估
        // （2026-10-30 线上：收消息 13 条、会话 0 个 → 主动发言一次都没跑）。
        const keys = new Set([...this.chats.keys(), ...this.chatter.keys()]);
        for (const key of keys) {
            const ref = this.chats.get(key)?.ref ?? this.chatRefFromKey(key);
            if (ref === undefined || ref.kind !== 'group')
                continue;
            const recent = (this.chatter.get(key) ?? []).filter(at => now - at < windowMs);
            if (recent.length === 0)
                continue;
            try {
                await this.maybeInterject(ref, true);
            }
            catch (error) {
                this.opts.log('debug', '定时主动评估失败: ' + key + ' — ' + describe(error));
            }
        }
    }
    /**
     * 判断并（可能）主动插话。只在群里、且用户没叫它的时候调用。
     * 判定不通过就什么都不做；通过则投递一条 [主动发言] 请求，由模型决定说还是回 __SKIP__。
     */
    async maybeInterject(ref, fromTick = false) {
        const cfg = this.opts.config;
        if (!cfg.proactiveEnabled || ref.kind !== 'group')
            return;
        // 禁言期间不插话（发了也会被 QQ 拒）
        if ((this.mutedUntil.get(ref.key) ?? 0) > Date.now())
            return;
        const state = this.proactiveStates.get(ref.key) ?? newChatState();
        const now = Date.now();
        // 上一轮主动发言还在跑（模型还没出结果）：这一轮直接跳过，别再掷骰子。
        // 否则会并发派发两轮 → 两条消息只隔一分钟左右（2026-11-16 实测：11:06 两条相隔 62.6 秒）。
        // pendingProactive 在派发后才有、lastSpokeAt 要等 turn/end 才写，两者都盖不住"正在跑"这段窗口。
        if (this.pendingProactive.has(ref.key))
            return;
        const inflightAt = this.proactiveStartedAt.get(ref.key);
        if (inflightAt !== undefined && inflightAt !== 0 && now - inflightAt < 3 * 60_000)
            return;
        // 同群 20 秒内不重复评估：定时评估与消息触发会同时进来，避免重复掷骰子
        if (state.lastConsiderAt !== 0 && now - state.lastConsiderAt < 20_000)
            return;
        const windowMs = windowMsOf({ cooldownMinutes: cfg.proactiveCooldownMinutes });
        // 重启后的第一轮：等历史回填完成再判定，否则会拿"只有 1 条"去跟门槛比。
        // 一个群重启后还没人说话（chatter 里没有该 key）也主动补一次，别让计数一直空着。
        if (!this.chatter.has(ref.key) && !this.chatterReady.has(ref.key)) {
            const windowMs0 = windowMs;
            const seeding = this.mem.recentTimestamps(ref.key, 200).then(stamps => {
                const merged = stamps.filter(at => Date.now() - at < windowMs0);
                merged.sort((left, right) => left - right);
                this.chatter.set(ref.key, merged);
                this.opts.log('debug', '主动发言计数已按历史补齐 ' + ref.key + '：' + merged.length + ' 条');
            });
            this.chatterReady.set(ref.key, seeding.then(() => undefined, () => undefined));
        }
        const pendingSeed = this.chatterReady.get(ref.key);
        if (pendingSeed !== undefined) {
            await pendingSeed.catch(() => undefined);
        }
        const recentOthers = (this.chatter.get(ref.key) ?? []).filter(at => now - at < windowMs).length;
        // 只有定时 tick 掷骰子：消息触发时也掷的话，等于把 3 次/小时的速率放大成 8~10 次/小时
        if (!fromTick) {
            // 这里**不能**写 state.lastConsiderAt：它是 decide() 算 elapsed（泊松间隔）的基准，
            // 每来一条群消息就刷新它 ⇒ 定时 tick 真正掷骰子时 elapsed 只剩 20 秒地板，
            // 概率从热聊档 12.5% 被压到 ~4%，再叠加 skipBackoff 减半 → 连续 poisson-miss，
            // 表现就是"聊得最热的时候突然哑了"（2026-11-16 线上：08:35 后近两小时 0 次发言）。
            return;
        }
        // 上一轮主动发言如果超过 3 分钟还没结束（模型卡住/事件丢失），把标记清掉，否则会永远不再评估
        const startedAt = this.proactiveStartedAt.get(ref.key);
        if (startedAt !== undefined && startedAt !== 0 && now - startedAt > 3 * 60_000) {
            this.pendingProactive.delete(ref.key);
            this.proactiveStartedAt.delete(ref.key);
            this.opts.log('warn', '上一轮主动发言超时未结束，已清理标记: ' + ref.key);
        }
        // 退避衰减：30 分钟没再跳过就清零（否则一次"闭嘴"会让它长期安静）
        if (state.skipStreak > 0 && state.lastSkipAt !== undefined && now - state.lastSkipAt > 30 * 60_000) {
            state.skipStreak = 0;
            this.proactiveStates.set(ref.key, state);
            this.opts.log('debug', '主动发言退避已清零（30 分钟没跳过）: ' + ref.key);
        }
        const local = new Date(now);
        // 只传 5 个字段：窗口 / 每小时上限 / 冷场门 / 跳队阈值全部由它们推导
        const options = {
            enabled: cfg.proactiveEnabled,
            ratePerHour: cfg.proactiveRatePerHour,
            cooldownMinutes: cfg.proactiveCooldownMinutes,
            quietHours: cfg.proactiveQuietHours,
            hotMessages: cfg.proactiveHotMessages,
            freshSeconds: cfg.proactiveFreshSeconds,
            heatScaling: cfg.proactiveHeatScaling,
            heatLowMax: cfg.proactiveHeatLowMax,
            heatHotMin: cfg.proactiveHeatHotMin,
        };
        const lastMessageAt = (this.chatter.get(ref.key) ?? []).at(-1) ?? 0;
        // 热量分：只看最近窗口内的消息内容（寒暄 0 分，聊正事/游戏高）
        const windowMsgs = (this.recentMsgs.get(ref.key) ?? []).filter(item => now - item.at < windowMs);
        const heat = scoreHeat(windowMsgs, {
            lowMax: cfg.proactiveHeatLowMax,
            hotMin: cfg.proactiveHeatHotMin,
        });
        let proactiveMood;
        try {
            const st = await this.pstate.load(ref.key, this.currentPersonaCard().name);
            proactiveMood = { mood: st.mood.mood, energy: st.mood.energy };
        }
        catch {
            proactiveMood = undefined;
        }
        let proactiveRelation;
        try {
            const senders = new Set((this.recentMsgs.get(ref.key) ?? []).slice(-10).map(item => item.sender).filter(name => name !== ''));
            const memory = await this.unified.load(ref.key, this.currentPersonaCard().name);
            const people = this.unified.entitiesOf(memory).filter((entity) => entity.type === 'person');
            const hit = people.filter(person => senders.has(person.name) || person.aliases.some(alias => senders.has(alias)));
            if (hit.length > 0) {
                const negative = hit.find(person => /怼|难过|烦|生气|不开心|委屈|吵架/.test(person.feel));
                const chosen = negative ?? hit.reduce((best, person) => person.closeness > best.closeness ? person : best);
                proactiveRelation = { closeness: chosen.closeness, feel: chosen.feel };
            }
        }
        catch {
            proactiveRelation = undefined;
        }
        const mediaPulse = this.mediaPulseOf(ref.key, now, heat.tier);
        const decision = decide({
            now,
            minuteOfDay: local.getHours() * 60 + local.getMinutes(),
            options,
            state,
            recentOthers,
            lastMessageAt,
            recentHot: (this.chatter.get(ref.key) ?? []).filter(at => now - at < HOT_WINDOW_MS).length,
            heat,
            quietRanges: parseQuietHours(cfg.proactiveQuietHours),
            ...(proactiveMood === undefined ? {} : { mood: proactiveMood }),
            ...(proactiveRelation === undefined ? {} : { relation: proactiveRelation }),
            ...(mediaPulse === undefined ? {} : { mediaBoost: 1.15 }),
        });
        // 评估记账：心跳里能看到"到底有没有在跑、最后一次为什么没发"
        this.stats.proactiveEvalCount += 1;
        const evalStat = this.chatStats.get(ref.key) ?? { group: 0, priv: 0, sent: 0, eval: 0, proactiveSent: 0, lastAt: 0 };
        evalStat.eval += 1;
        this.chatStats.set(ref.key, evalStat);
        this.stats.proactiveLastHeat = heat.heat;
        this.stats.proactiveLastTier = heat.tier;
        this.stats.proactiveLastReason = decision.reason;
        this.stats.proactiveLastEvalAt = now;
        if (this.stats.proactiveEvalCount === 1) {
            this.opts.log('info', '主动发言评估已启动: ' + ref.key + '（窗口内他人消息 ' + recentOthers + ' 条）');
        }
        state.lastConsiderAt = now;
        // 掷骰子通过就立刻落 in-flight 标记：后面构建记忆/附件的 await 期间，
        // 下一分钟的 tick 不应再掷一次（否则两轮并发、两条消息相隔一分钟）。
        if (decision.send) {
            this.pendingProactive.add(ref.key);
            this.proactiveStartedAt.set(ref.key, now);
        }
        if (decision.send && state.lastSpokeAt !== 0 && now - state.lastSpokeAt < cfg.proactiveCooldownMinutes * 60_000) {
            // 冷却期内还能发，说明走的是热点跳队：记时间，一小时只允许一次
            state.hotJumpAt = now;
            this.opts.log('info', '热点跳队：冷却期内破例一次: ' + ref.key);
        }
        this.proactiveStates.set(ref.key, state);
        if (!decision.send) {
            this.opts.log('debug', '主动发言不触发(' + decision.reason + '): ' + ref.key);
            // 统计：每群每 30 分钟最多一条 info，说明"评估了多少次、最后为什么没中"
            // 首次（at=0）不打印：刚重启时窗口内计数本来就少，打出来会误报"评估 1 次"
            const stat = this.proactiveEval.get(ref.key) ?? { count: 0, lastReason: '', at: now };
            stat.count += 1;
            stat.lastReason = decision.reason;
            if (now - stat.at > 30 * 60_000) {
                this.opts.log('info', '主动发言评估 ' + String(stat.count) + ' 次未触发（最后原因 ' + decision.reason
                    + '，近 ' + Math.round(windowMs / 60_000) + ' 分钟他人消息 ' + recentOthers + ' 条，热量 ' + heat.heat + '（' + heat.tier + '），λ=' + (decision.effectiveRate ?? cfg.proactiveRatePerHour).toFixed(2) + '/h，冷却 ' + (decision.effectiveCooldown ?? cfg.proactiveCooldownMinutes) + ' 分钟'
                    + '，skipStreak=' + state.skipStreak + '）: ' + ref.key);
                stat.count = 0;
                stat.at = now;
            }
            this.proactiveEval.set(ref.key, stat);
            // 被"硬门"挡住时用 info 说明一次（每群 30 分钟最多一条），带上实际计数便于判断是配置还是逻辑问题
            if (decision.reason !== 'poisson-miss' && decision.reason !== 'disabled') {
                const lastNotice = this.proactiveNoticeAt.get(ref.key) ?? 0;
                if (now - lastNotice > 30 * 60_000) {
                    this.proactiveNoticeAt.set(ref.key, now);
                    const hint = {
                        'quiet-hours': '当前在静默时段',
                        cooldown: '距上次发言不足 ' + cfg.proactiveCooldownMinutes + ' 分钟',
                        'hourly-cap': (() => {
                            const cap = decision.capPerHour ?? maxPerHourOf({ cooldownMinutes: cfg.proactiveCooldownMinutes });
                            const sent = decision.sentInHour ?? 0;
                            // 说清是"刚好达到"还是"超过"：热量档变低会让同一小时里已发条数超过新上限
                            const head = sent > cap ? '已超当前档上限' : '已达当前档上限';
                            const t = state.lastSpokeAt;
                            return (head +
                                '（本小时已发 ' + sent + ' 条 / 上限 ' + cap + ' 条，热量档变低会按新上限重算；lastSpokeAt=' +
                                (t === 0 ? '无' : new Date(t).toLocaleTimeString('zh-CN')) +
                                '）');
                        })(),
                        'not-enough-chatter': '近 ' + Math.round(windowMs / 60_000) + ' 分钟只有 ' + recentOthers + ' 条他人消息（门槛 ' + cfg.proactiveHotMessages + '）',
                        'stale-chat': '最后一条群消息已是 ' + Math.round((now - lastMessageAt) / 1000) + ' 秒前（冷场门 ' + FRESH_SECONDS + ' 秒）',
                        'rate-zero': 'λ=0（不主动发言）',
                    };
                    this.opts.log('info', '主动发言暂不触发（' + (hint[decision.reason] ?? decision.reason) + '）: ' + ref.key);
                }
            }
            return;
        }
        try {
            const chat = await this.ensureChat(ref);
            const recent = await this.mem.readRecent(ref.key, this.opts.config.injectRecent);
            // 主动发言也要带完整记忆块（空间 id / 固定层召回指令 / 自动记忆规则），与 @ 触发时一致
            let memoryBlock = '';
            let proactiveSpaceId;
            const proactiveKnowText = recent.slice(-3).join('\n');
            const proactiveCard = this.currentPersonaCard().name;
            const proactiveMemory = await this.unified.load(ref.key, proactiveCard);
            const proactivePersonBlock = renderEntities(proactiveMemory, proactiveKnowText);
            if (this.opts.config.memoryEnabled) {
                try {
                    proactiveSpaceId = await this.mem.ensureSpace(ref.key, chat.agent);
                    if (proactiveSpaceId !== undefined && proactiveMemory.spaceId !== proactiveSpaceId)
                        await this.unified.setSpaceId(ref.key, proactiveCard, proactiveSpaceId);
                    const recalled = this.opts.config.memoryBackend === 'file'
                        ? await this.mem.recall(ref.key, recent.slice(-5).join(' '), chat.agent)
                        : '';
                    memoryBlock = this.mem.buildInjection({ chatKey: ref.key, recent, recallText: recalled, spaceId: proactiveMemory.spaceId ?? proactiveSpaceId, recentExpressions: this.recentMemeCaptions, summary: proactiveMemory.summary?.text, facts: { glossary: this.unified.factsOf(proactiveMemory, 'glossary', 8), setting: this.unified.factsOf(proactiveMemory, 'setting', 8), preference: this.unified.factsOf(proactiveMemory, 'preference', 6), style: this.unified.factsOf(proactiveMemory, 'style', 2), todo: this.unified.factsOf(proactiveMemory, 'todo', 5), event: this.unified.factsOf(proactiveMemory, 'event', 5) }, people: [], memeNudge: this.memeNudgeFor(ref.key), memeCatalog: await this.memeCatalogText(), memeAllowed: this.memeAllowedFor(ref.key), memeSinceLast: this.repliesSinceMeme.get(ref.key) ?? 0 });
                }
                catch (error) {
                    this.opts.log('debug', '主动发言记忆注入失败: ' + (error instanceof Error ? error.message : String(error)));
                }
            }
            // 主动发言轮的记忆任务：没有空间就建好并先记一条；有空间就顺手记新信息（各限 1 条，别啰嗦）
            if (this.opts.config.memoryEnabled && this.opts.config.memoryBackend === 'mnemon') {
                const spaceName = this.opts.config.memorySpacePrefix + ref.key;
                const registerCall = ref.kind === 'group'
                    ? 'napcat_memory_space({ group_id: "' + ref.id + '", space_id: <同一个 id> })'
                    : 'napcat_memory_space({ user_id: "' + ref.id + '", space_id: <同一个 id> })';
                memoryBlock += proactiveSpaceId === undefined
                    ? '\n\n【本轮额外要求·先做这个再说话】本群还没有记忆空间。请依次执行：'
                        + '① mnemon_memory_body_create({ name: "' + spaceName + '", description: "QQ ' + ref.key + ' 的长期记忆" })'
                        + '② mnemon_memory_body_update({ memoryBodyId: <返回的 id>, active: true })'
                        + '③ ' + registerCall
                        + '④ 从上面的近期群聊里提炼 1~3 条值得长期记住的内容（群定位/成员称呼/黑话梗/重要约定），用 mnemon_remember 写进这个空间。'
                        + '全部做完后再照常插话（没有想说的仍然回 __SKIP__）。这一步只做一次，之后本群就有记忆空间了。'
                    : '\n\n【本轮小提醒】如果上面的近期群聊里出现了值得长期记住的新信息（新人设/称呼/黑话/重要约定），可以顺手调用 mnemon_remember 记 1 条（最多 1 条，没实质内容就不记）；这只是附带动作，不要因此改变插话的语气。';
            }
            // 优先参考最近几条，但不是"只准接最后一句"：允许结合更早的上下文与长期记忆来回
            const lastThree = recent.slice(-3);
            const latestSpeaker = lastThree.length === 0 ? '' : lastThree[lastThree.length - 1] ?? '';
            const anchorBlock = lastThree.length === 0
                ? ''
                : '【最近的对话（优先从这里切入）】\n' + lastThree.join('\n') + '\n\n';
            const hasImageMarker = recent.some(line => /\[图片:/.test(line));
            const imageNote = hasImageMarker
                ? '【本轮上下文含图片：图片会按 [图片: 路径] 的位置附上】\n'
                    + '【硬要求】如果图中是当前话题，必须说出图里的具体东西；不同来源的图不要强行串成一个故事。\n'
                : '';
            // 词表召回：命中就把"可能是哪个游戏 + 可查工具"交给模型，由它决定查不查
            const gameHint = await this.gameWiki.hintFor(recent.slice(-3).join('\n'), chat.ref.key);
            const biliHint = await this.biliLink.blockFor(recent.slice(-3).join('\n'));
            let douyinHint = await this.douyinLink.blockFor(recent.slice(-3).join('\n'), chat.ref.key);
            let pstateBlock = '';
            try {
                const card = this.currentPersonaCard();
                const state = await this.pstate.load(chat.ref.key, card.name);
                const knowBlock = proactivePersonBlock;
                const hasSummary = (proactiveMemory.summary?.text ?? '') !== '';
                pstateBlock = renderPersonaState(state, 800, { diaryLimit: hasSummary ? 1 : 2 }) + (knowBlock === '' ? '' : '\n' + knowBlock);
            }
            catch (error) {
                this.opts.log('debug', '人格状态注入失败: ' + describe(error));
            }
            if (douyinHint === undefined) {
                const recentDy = this.douyinLink.recentOf(chat.ref.key);
                if (recentDy !== undefined) {
                    // 10 分钟内的链接：blockFor 会命中缓存，直接带回分镜，不重复下载
                    douyinHint = await this.douyinLink.blockFor(recentDy.link, chat.ref.key);
                }
            }
            const mediaImage = mediaPulse?.imagePath === undefined ? undefined : await this.admitImage(chat.cwd ?? process.cwd(), mediaPulse.imagePath, 'video-storyboard.png');
            await this.dispatch(chat, (biliHint === undefined ? '' : biliHint + '\n\n')
                + (douyinHint === undefined ? '' : douyinHint + '\n\n')
                + (pstateBlock === '' ? '' : pstateBlock + '\n\n')
                + (gameHint === undefined ? '' : gameHint + '\n\n')
                + (memoryBlock === '' ? '' : memoryBlock + '\n\n')
                + (await this.linkHintOf(recent))
                + imageNote
                + (mediaPulse === undefined ? '' : (mediaPulse.kind === 'video'
                    ? '【群里刚发的视频】分镜已解析，如果这轮要接话，可以聊画面/内容；不想说就跳过，不要复述时间轴。\n'
                    : '【群里刚发的视频卡片】' + (mediaPulse.title === undefined ? '' : '标题：' + mediaPulse.title + '。') + '如果这轮要接话，可以聊内容；不想说就跳过。\n'))
                + anchorBlock
                + '[主动发言] 现在是主动插话窗口。\n'
                + '怎么想：先看上面的群设定、长期记忆和完整聊天记录，判断大家在聊什么、聊到哪一步，再决定你要说什么；'
                + '切入点**优先取最近这几条**（' + (latestSpeaker === '' ? '最新消息' : '最近一句来自「' + latestSpeaker.slice(0, 40) + '」') + '），'
                + '但不必死盯最后一句——如果前面几轮里有个更值得回应/补充/吐槽的点，也可以接着那个说。\n'
                + '## 先看清楚再开口\n'
                + '最近这几条里如果有 [图片: <相对路径>]，而且当前话题的重点就是那张图/表情包/截图（不是纯文字在聊别的事），'
                + '**先用 read_image 传那个相对路径看一眼**，对着图里的内容说；有 [文件: <路径>] 且大家在聊文件内容时，也先读一下文件。\n'
                + '不要图挂着不看、转头去接更早的文字话题；只跟当前话题无关的旧图可以跳过。\n'
                + '如果最新一条是链接（http/https），当前话题就是那个链接：先用 web_fetch 打开看标题再聊，打不开就说打不开。\n'
                + (recent.slice(-12).some(line => /闭嘴|别说了|安静点|少说点/.test(line))
                    ? '最近有人说过「闭嘴/别说了」：这条先别插话，回 __SKIP__ 也行；但别长期缩着，隔几条明显值得接的话照常参与。\n'
                    : '')
                + '怎么说：① 不超过 2 句、口语化，像群成员随口插话，不要像播报或客服；② 附和、补充、吐槽、接梗、追问都行；\n'
                + '③ 不要重复别人刚说过的内容，不要总结、不要列点、不要点名；④ 不要抛与本群历史和当前话题无关的新话题；\n'
                + '⑤ 拿不准或觉得这轮插话多余，就只回复 __SKIP__（三个下划线 + SKIP），我会丢弃这条。', [...(mediaImage?.blocks ?? [])], [...(mediaImage?.part === undefined ? [] : [mediaImage.part])], 'proactive');
            if (mediaPulse !== undefined) {
                this.parseStore.markUsed(mediaPulse.parseKind, mediaPulse.key);
                this.opts.log('info', '媒体脉冲使用: ' + ref.key + '（视频 ' + Math.round(mediaPulse.age / 1000) + 's）');
            }
            this.opts.log('info', '主动发言已触发: ' + ref.key + '（' + decision.reason + '）');
        }
        catch (error) {
            this.pendingProactive.delete(ref.key);
            this.opts.log('debug', '主动发言投递失败: ' + (error instanceof Error ? error.message : String(error)));
        }
    }
    /** 供 napcat_memory_space 工具登记空间 id。 */
    /** 供 napcat_memory_space 工具登记空间 id。 */
    async saveMemorySpace(chatKey, spaceId) {
        await this.mem.saveSpace(chatKey, spaceId);
        this.opts.log('info', '已登记记忆空间: ' + chatKey + ' → ' + spaceId);
    }
    /**
     * 最近几条里如果有链接（http/https），就提示模型"话题是这条链接"，
     * 并明确要求先抓取内容再聊——否则模型读不懂链接，只能抓更早的话题硬接。
     */
    async linkHintOf(lines) {
        const tail = lines.slice(-3);
        for (let index = tail.length - 1; index >= 0; index -= 1) {
            const line = tail[index] ?? '';
            const match = /https?:\/\/[^\s"'）)】]+/.exec(line);
            if (match === null)
                continue;
            // 小红书 / 网易云：自己解析（免登录能拿到的信息），失败再回落到"你自己去打开"
            const media = extractMediaLink(line);
            if (media !== undefined) {
                const card = await fetchLinkCard(media);
                if (card !== undefined) {
                    this.opts.log('debug', '链接已解析: ' + card.kind + ' ' + card.title.slice(0, 40));
                    return renderLinkBlock(card);
                }
                this.opts.log('debug', '链接解析失败，回落通用提示: ' + media.kind);
            }
            // 小黑盒：分享链接里带 link_id，直接查官方接口拿标题/摘要/正文，
            // 免得模型去 web_fetch 一个 JS 壳页面。失败仍回落到下面的通用提示。
            const heybox = extractHeyboxLink(line);
            if (heybox !== null) {
                const post = await fetchHeyboxPost(heybox.linkId);
                if (post !== null) {
                    this.opts.log('debug', '小黑盒已解析: ' + post.title.slice(0, 40));
                    return renderHeyboxBlock(post) + '\n';
                }
                this.opts.log('debug', '小黑盒解析失败，回落通用提示: link_id=' + heybox.linkId);
            }
            const url = match[0].slice(0, 200);
            const who = line.split('：')[0]?.trim() ?? '';
            return '【最新话题是一条链接' + (who === '' ? '' : '（' + who.slice(0, 20) + ' 发的）') + '】' + url + '\n'
                + '- 链接内容你看不到，除非去取：**先用 web_fetch（或 read_page）打开它**，看标题/摘要/关键信息，再围绕它说。\n'
                + '- 取不到（超时、要登录、被墙）就直说「这个链接我打不开」，**不要拿更早的话题硬接**；可以先问一句"这是啥？"再聊。\n';
        }
        return '';
    }
    /** 本轮能不能发表情：距上次带图已隔够 `memeMinGap` 条文字回复才算可以。 */
    memeAllowedFor(key) {
        const gap = Math.max(0, Math.floor(this.opts.config.memeMinGap));
        if (gap <= 1)
            return true;
        return (this.repliesSinceMeme.get(key) ?? gap) >= gap;
    }
    /** 记一轮"带没带表情"：带了清零，没带 +1（供下轮注入做频率提示）。 */
    noteReplyMemeState(key, hadMeme) {
        if (hadMeme) {
            this.repliesSinceMeme.set(key, 0);
            return;
        }
        this.repliesSinceMeme.set(key, (this.repliesSinceMeme.get(key) ?? 0) + 1);
    }
    /** 连续几条回复没带表情（到阈值才提示，0=关闭）。 */
    memeNudgeFor(key) {
        const threshold = this.opts.config.memeNudgeAfter;
        if (threshold <= 0)
            return 0;
        const missed = this.repliesSinceMeme.get(key) ?? 0;
        return missed >= threshold ? missed : 0;
    }
    /** 从磁盘恢复遗留的待归档批次（进程重启/升级后不会丢）。 */
    async restoreArchivePending() {
        try {
            const rows = await this.mem.listPendingArchives();
            let restored = 0;
            for (const row of rows) {
                if (this.archivePending.has(row.chatKey))
                    continue;
                this.archivePending.set(row.chatKey, {
                    path: row.path,
                    count: row.count,
                    from: row.from,
                    to: row.to,
                    preparedAt: row.preparedAt,
                });
                restored += 1;
            }
            if (restored > 0)
                this.opts.log('info', '恢复待归档批次 ' + String(restored) + ' 个（重启前遗留）');
        }
        catch (error) {
            this.opts.log('debug', '恢复归档批次失败: ' + describe(error));
        }
    }
    /** 从会话 key（group:123 / private:456）还原 ChatRef，用于重启后还没人说话时也能归档。 */
    chatRefFromKey(key) {
        const index = key.indexOf(':');
        if (index <= 0)
            return undefined;
        const kind = key.slice(0, index);
        const id = key.slice(index + 1);
        if ((kind !== 'group' && kind !== 'private') || id === '')
            return undefined;
        return { kind, id, key };
    }
    /** 按 sessionId 查宿主里活着的 agent（用于避开"已被写句柄占用"的冲突）。 */
    liveAgentFor(sessionId) {
        try {
            const agents = this.opts.ctx.agents;
            const live = agents?.get?.(String(sessionId));
            return live === undefined || live === null ? undefined : live;
        }
        catch {
            return undefined;
        }
    }
    /** 定时器：待归档批次 + 群空闲够了 → 起一轮独立归档（模型专门做这件事）。 */
    async archiveTick() {
        if (!this.opts.config.memoryEnabled || this.opts.config.archiveEvery === 0)
            return;
        const idleMs = Math.max(0, this.opts.config.archiveIdleMinutes) * 60_000;
        if (this.archivePending.size === 0)
            return;
        this.opts.log('debug', '归档轮检查：待处理 ' + String(this.archivePending.size) + ' 个');
        for (const [key, pending] of [...this.archivePending]) {
            if (this.archiveRunning.has(key))
                continue;
            // 重启后群里没人说话时 chats 里还没有这个会话——用 key 还原一个 ref 就够
            const ref = this.chats.get(key)?.ref ?? this.chatRefFromKey(key);
            if (ref === undefined) {
                this.opts.log('warn', '归档轮跳过 ' + key + '：取不到会话标识');
                continue;
            }
            // 空闲基准：实时活动时间；没有就退回批次生成时间（重启场景）
            const last = this.archiveLastActivity.get(key) ?? pending.preparedAt;
            const idleFor = Date.now() - last;
            if (idleFor < idleMs) {
                this.opts.log('debug', '归档轮等待空闲 ' + key + '：还需 ' + Math.ceil((idleMs - idleFor) / 1000) + ' 秒');
                continue;
            }
            this.archiveRunning.add(key);
            this.opts.log('info', '归档轮开始 ' + key + '：' + pending.count + ' 条（已空闲 ' + Math.round(idleFor / 1000) + ' 秒）');
            try {
                // 整体兜底超时：卡住也不会永远占着 running 标记
                await Promise.race([
                    this.runArchiveTurn(key, pending),
                    new Promise((_resolve, reject) => {
                        setTimeout(() => reject(new Error('归档轮超时（240s）')), 240_000);
                    }),
                ]);
            }
            catch (error) {
                this.opts.log('warn', '归档轮失败: ' + key + ' — ' + describe(error));
            }
            finally {
                this.archiveRunning.delete(key);
            }
        }
    }
    /** 攒够 archiveEvery 条就准备批次（真正执行由 archiveTick 起独立轮）。 */
    async maybePrepareArchive(ref) {
        try {
            const existing = this.archivePending.get(ref.key);
            if (existing !== undefined) {
                if (Date.now() - existing.preparedAt < 30 * 60_000)
                    return;
                this.archivePending.delete(ref.key);
            }
            const state = await this.mem.archiveState(ref.key);
            const limit = Math.max(this.opts.config.archiveEvery, 1);
            const rows = await this.mem.pendingArchiveRows(ref.key, state.archivedUpTo, limit * 2);
            if (rows.length < limit)
                return;
            const batch = rows.slice(0, limit);
            const path = await this.mem.writeArchiveBatch(ref.key, batch);
            const from = batch[0]?.t ?? 0;
            const to = batch[batch.length - 1]?.t ?? 0;
            this.archivePending.set(ref.key, { path, count: batch.length, from, to, preparedAt: Date.now() });
            this.opts.log('info', '归档批次已准备 ' + ref.key + '：' + batch.length + ' 条（空闲 ' + String(this.opts.config.archiveIdleMinutes) + ' 分钟后起独立归档轮）');
        }
        catch (error) {
            this.opts.log('debug', '归档准备失败: ' + describe(error));
        }
    }
    /** 开一个独立会话专门做归档：不进 bySession，输出不会发到 QQ。 */
    localDate(now = new Date()) {
        const y = now.getFullYear();
        const m = String(now.getMonth() + 1).padStart(2, '0');
        const d = String(now.getDate()).padStart(2, '0');
        return y + '-' + m + '-' + d;
    }
    /** 每天 diaryHour 点：对当天有消息、且今天还没写日记的群跑一次轻量回顾。 */
    async diaryTick(catchUp = false) {
        if (this.stopped || this.diaryRunning)
            return;
        if (!this.opts.config.diaryReviewEnabled)
            return;
        const now = new Date();
        if (catchUp) {
            // 启动补跑：只补“今天已经过了回顾时间但还没写”的情况，不提前跑
            const target = parseDiaryTime(this.opts.config.diaryTime);
            if (now.getHours() * 60 + now.getMinutes() < target.hour * 60 + target.minute)
                return;
        }
        else if (!isDiaryDue(now, this.opts.config.diaryTime)) {
            return;
        }
        this.diaryRunning = true;
        try {
            const today = this.localDate(now);
            const since = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
            const keys = new Set([...this.chats.keys(), ...(await this.mem.chatKeys())]
                .filter(key => diaryKeyAllowed(key, this.opts.config.groupPolicy, this.opts.config.groupAllowFrom)));
            const dueKey = today + '|' + this.opts.config.diaryTime;
            // 启动补跑没有命中时保持安静：避免每次重启都打一遍“补跑”
            if (!catchUp && this.diaryDueNotedKey !== dueKey) {
                this.diaryDueNotedKey = dueKey;
                this.opts.log('info', '每日回顾到点（' + this.opts.config.diaryTime + '），开始检查 ' + String(keys.size) + ' 个会话');
            }
            const noteSkip = (key, reason, message) => {
                const seen = this.diaryNoted.get(key);
                const stamp = dueKey + '|' + reason;
                if (seen === stamp)
                    return;
                this.diaryNoted.set(key, stamp);
                this.opts.log('info', message);
            };
            if (keys.size === 0) {
                noteSkip('_global', 'no-chat', '每日回顾：没有任何会话记忆，跳过');
                return;
            }
            let reviewed = 0;
            let skipped = 0;
            for (const key of keys) {
                if (this.diaryAttempted.get(key) === today)
                    continue;
                const chat = this.chats.get(key);
                const ref = chat?.ref ?? this.chatRefFromKey(key);
                if (ref === undefined) {
                    skipped += 1;
                    noteSkip(key, 'no-ref', '每日回顾跳过 ' + key + '：取不到会话标识');
                    continue;
                }
                const rows = await this.mem.recentSince(key, since, 80);
                if (rows.length < 3) {
                    skipped += 1;
                    if (!catchUp)
                        noteSkip(key, 'few-msgs', '每日回顾跳过 ' + key + '：今天仅 ' + String(rows.length) + ' 条消息（需 >=3）');
                    continue;
                }
                const card = this.currentPersonaCard();
                if (await this.pstate.hasDiary(key, card.name, today)) {
                    this.diaryAttempted.set(key, today);
                    skipped += 1;
                    if (!catchUp)
                        noteSkip(key, 'has-diary', '每日回顾跳过 ' + key + '：今天已经写过日记');
                    continue;
                }
                this.diaryAttempted.set(key, today);
                try {
                    await this.runDiaryReview(key, chat ?? { ref }, rows, today, card.name);
                    reviewed += 1;
                }
                catch (error) {
                    this.opts.log('warn', '每日回顾失败 ' + key + ': ' + describe(error));
                }
            }
            if (!catchUp || reviewed > 0) {
                this.opts.log('info', '每日回顾检查完成：生成 ' + String(reviewed) + ' 篇，跳过 ' + String(skipped) + ' 个会话');
            }
        }
        finally {
            this.diaryRunning = false;
        }
    }
    async runDiaryReview(key, chat, rows, today, cardName) {
        const cwd = chat.cwd ?? await this.cwdFor(chat.ref).catch(() => process.cwd());
        const handle = await this.openArchiveAgent(cwd, key, 'napcat-diary-');
        if (handle === undefined)
            return;
        this.diaryAgents.set(key, handle);
        const sessionId = String(handle.agent.session.id);
        const state = await this.pstate.load(key, cardName);
        const memory = await this.unified.load(key, cardName);
        const peopleNow = this.unified.entitiesOf(memory).filter((entity) => entity.type === 'person');
        const knowPages = this.unified.entitiesOf(memory).filter((entity) => entity.type === 'topic');
        const prompt = buildDiaryPrompt({
            chatKey: key,
            cardName,
            today,
            self: state.self,
            lastDiaries: state.diaries,
            pages: knowPages.map(page => ({ title: page.title, content: page.content })),
            relations: peopleNow.map(item => ({ name: item.name, closeness: item.closeness, feel: item.feel })),
            spaceId: memory.spaceId ?? await this.mem.ensureSpace(key, handle.agent),
            transcript: rows,
        });
        const text = await this.collectArchiveOutput(sessionId, async () => {
            await handle.agent.followup(createUserMessage({
                content: [{ type: 'text', text: prompt }],
                source: { kind: 'plugin:dsh-napcat' },
            }));
        }, 120_000);
        const payload = text.trim() === '' ? undefined : parseDiaryPayload(text);
        if (payload === undefined) {
            this.opts.log('warn', '每日回顾没产出合法 JSON ' + key + '，片段: ' + text.slice(0, 160).replace(/\s+/g, ' '));
            return;
        }
        // 模型漏了 know_updates：只重试一次，只补认识/关系，不重写日记
        const mentioned = peopleNow.filter(person => payload.diary.includes(person.name) || person.aliases.some(alias => alias.length >= 2 && payload.diary.includes(alias)));
        if (payload.diary !== '' && mentioned.length > 0 && payload.knowUpdates.length === 0) {
            try {
                const retryText = await this.collectArchiveOutput(sessionId, async () => {
                    await handle.agent.followup(createUserMessage({
                        content: [{ type: 'text', text: '上一次 know_updates 为空。请只输出 JSON：{"know_updates":[{"title":"人物名","content":"今天对他的新认识"}],"relations":[{"name":"人物名","closeness":0-5,"feel":"≤40字"}]}。日记里提到了：' + mentioned.map(person => person.name).join('、') + '。不要输出别的，不要重写日记。' }],
                        source: { kind: 'plugin:dsh-napcat' },
                    }));
                }, 60_000);
                const retry = retryText.trim() === '' ? undefined : parseDiaryPayload(retryText);
                if (retry !== undefined) {
                    payload.knowUpdates.push(...retry.knowUpdates);
                    payload.relations.push(...retry.relations);
                    this.opts.log('info', '每日回顾 ' + key + '：补写认识 ' + String(retry.knowUpdates.length) + ' 条、关系 ' + String(retry.relations.length) + ' 条');
                }
            }
            catch (error) {
                this.opts.log('warn', '每日回顾补写失败 ' + key + ': ' + (error instanceof Error ? error.message : String(error)));
            }
        }
        if (payload.diary !== '')
            await this.pstate.saveDiary(key, cardName, today, payload.diary);
        if (payload.self !== '')
            await this.pstate.saveSelf(key, cardName, payload.self);
        if (payload.topics.length > 0)
            await this.pstate.saveTopics(key, cardName, payload.topics);
        if (payload.life.length > 0)
            await this.pstate.saveLife(key, cardName, payload.life);
        if (payload.schedule.length > 0) {
            const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
            await this.pstate.saveSchedule(key, cardName, tomorrow, payload.schedule);
        }
        await this.unified.applyDiary(key, cardName, {
            topics: payload.topics,
            know_updates: payload.knowUpdates,
            relations: payload.relations,
        }, today, payload.diary);
        for (const alias of payload.aliases) {
            await this.unified.mergeAlias(key, cardName, alias.name, alias.alias);
            this.opts.log('info', '每日回顾合并同一人 ' + key + '：' + alias.name + ' ← ' + alias.alias);
        }
        // 诊断：补写后仍为空
        if (payload.diary !== '' && mentioned.length > 0 && payload.knowUpdates.length === 0) {
            this.opts.log('warn', '每日回顾 ' + key + '：日记提到 ' + mentioned.map(person => person.name).join('/') + '，但 know_updates 为空');
        }
        this.opts.log('info', '每日回顾完成 ' + key + '（日记 ' + String(payload.diary.length) + ' 字'
            + '，认识更新 ' + String(payload.knowUpdates.length) + ' 条'
            + '，关系更新 ' + String(payload.relations.length) + ' 条'
            + (payload.self === '' ? '' : '，self 已更新') + '）');
    }
    async openArchiveAgent(cwd, sessionKey, prefix = 'napcat-archive-') {
        const agents = this.opts.ctx.agents;
        let sessionId = makeSessionId(prefix + sessionKey);
        this.opts.log('debug', '归档会话: ' + String(sessionId) + '（cwd=' + cwd + '）');
        const live = agents.get?.(String(sessionId));
        if (live !== undefined)
            return { agent: live, dispose: async () => undefined };
        const defaultModel = this.opts.ctx.agentDefaultModel;
        const selection = defaultModel?.currentSelection?.();
        const agentOptions = {};
        if (selection !== undefined) {
            agentOptions.provider = selection.provider;
            agentOptions.model = selection.model;
        }
        if (this.opts.config.provider !== '')
            agentOptions.provider = this.opts.config.provider;
        if (this.opts.config.model !== '')
            agentOptions.model = this.opts.config.model;
        if (agentOptions.provider === undefined || agentOptions.model === undefined) {
            this.opts.log('warn', '归档轮没有可用模型，跳过（先配 DSH 默认模型或填 provider/model）');
            return undefined;
        }
        const presetId = this.opts.config.agentPreset.trim() === '' ? undefined : this.opts.config.agentPreset.trim();
        const presets = this.opts.ctx.agentPresets;
        const selectionRef = {
            current: {
                provider: agentOptions.provider,
                model: agentOptions.model,
                ...(selection?.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort }),
            },
            assembled: undefined,
        };
        const setup = async (agentCtx) => {
            if (presets?.mount !== undefined) {
                try {
                    await presets.mount(agentCtx, presetId);
                }
                catch (error) {
                    this.opts.log('debug', '归档 agent 挂预设失败: ' + describe(error));
                }
            }
            installSelectionCompat(agentCtx, selectionRef);
        };
        const meta = { cwd };
        if (presetId !== undefined)
            meta.agentPreset = presetId;
        let handle;
        const persistence = this.opts.ctx.sessionPersistence;
        let exists = false;
        if (persistence?.stat !== undefined) {
            try {
                exists = (await persistence.stat(sessionId)) !== undefined;
            }
            catch {
                exists = false;
            }
        }
        const ownedByOther = (error) => /already owned by an active write handle/i.test(describe(error));
        for (let attempt = 1; handle === undefined && attempt <= 3; attempt += 1) {
            const live = this.liveAgentFor(String(sessionId));
            if (live !== undefined) {
                handle = { agent: live, dispose: async () => undefined };
                break;
            }
            try {
                if (exists) {
                    handle = await agents.resume({ resumeSessionId: sessionId, agentOptions, setup });
                }
                else {
                    this.opts.log('debug', '归档会话 create: ' + String(sessionId));
                    handle = await agents.create({ sessionId, meta, agentOptions, setup });
                }
            }
            catch (error) {
                if (ownedByOther(error)) {
                    await new Promise(resolve => setTimeout(resolve, 400));
                    const late = this.liveAgentFor(String(sessionId));
                    if (late !== undefined) {
                        handle = { agent: late, dispose: async () => undefined };
                        break;
                    }
                    // 换一个带时间戳的归档会话，绝不和旧写句柄死磕
                    sessionId = makeSessionId(prefix + sessionKey + '-t' + Date.now().toString(36));
                    exists = false;
                    this.opts.log('warn', '归档会话被占用，改用新会话: ' + String(sessionId));
                    continue;
                }
                if (exists) {
                    exists = false;
                    continue;
                }
                this.opts.log('warn', '归档会话创建失败: ' + describe(error));
                return undefined;
            }
        }
        if (handle === undefined) {
            this.opts.log('warn', '归档会话多次创建失败，跳过本轮');
            return undefined;
        }
        try {
            await handle.agent.whenIdle();
        }
        catch {
            // 忽略：投递失败会另有日志
        }
        const approval = this.opts.ctx.approval;
        approval?.setPolicy?.(handle.agent, 'never');
        return handle;
    }
    /** 跑一轮归档：模型只读素材、只输出 JSON（顺带把长期条目写进 mnemon）。 */
    async runArchiveTurn(key, pending) {
        const chat = this.chats.get(key);
        const ref = chat?.ref ?? this.chatRefFromKey(key);
        if (ref === undefined) {
            this.opts.log('warn', '归档轮跳过 ' + key + '：取不到会话标识');
            return;
        }
        let cwd = chat?.cwd;
        if (cwd === undefined) {
            try {
                cwd = await this.cwdFor(ref);
            }
            catch {
                cwd = process.cwd();
            }
        }
        const handle = await this.openArchiveAgent(cwd, key);
        if (handle === undefined)
            return;
        this.archiveAgents.set(key, handle);
        const sessionId = String(handle.agent.session.id);
        // 给归档会话起个能认的名字（Web 会话列表里可点进去看完整归档过程）
        try {
            const titles = this.opts.ctx.sessionTitle;
            titles?.rename?.(handle.agent.session, '归档·' + key.replace(':', ' '));
        }
        catch {
            // 标题只是可读性，失败不影响归档
        }
        // 带上现有记忆，让模型输出"合并后的完整版"（更新而不是叠加）
        const card = this.currentPersonaCard().name;
        const memory = await this.unified.load(key, card);
        const peopleLimit = Math.max(0, Math.floor(this.opts.config.peopleLimit));
        const existingPeople = this.unified.entitiesOf(memory)
            .filter((entity) => entity.type === 'person');
        const existing = {
            summary: memory.summary?.text,
            people: (peopleLimit > 0 ? existingPeople.slice(0, peopleLimit) : existingPeople).map(person => ({
                name: person.name,
                style: [person.role, person.understanding].filter(part => part !== '').join('；') || undefined,
            })),
            glossary: this.unified.factsOf(memory, 'glossary', 15),
            setting: this.unified.factsOf(memory, 'setting', 15),
        };
        const spaceId = memory.spaceId ?? await this.mem.readSpaceId(key);
        const text = await this.collectArchiveOutput(sessionId, async () => {
            await handle.agent.followup(createUserMessage({
                content: [{ type: 'text', text: buildArchivePrompt({ path: pending.path, count: pending.count, chatKey: key, existing, spaceId, peopleLimit }) }],
                source: { kind: 'plugin:dsh-napcat' },
            }));
        }, 180_000);
        const payload = text.trim() === '' ? undefined : parseArchivePayload(text, peopleLimit);
        if (payload === undefined) {
            const misses = this.bumpArchiveMiss(key);
            this.opts.log('warn', '归档轮没产出合法 JSON（连续第 ' + misses + ' 次），片段: ' + text.slice(0, 160).replace(/\s+/g, ' '));
            if (misses >= 3) {
                this.archivePending.delete(key);
                this.archiveMiss.delete(key);
                await this.mem.clearArchiveBatch(key);
                this.opts.log('warn', '归档连续 3 次失败，丢弃该批次（下次重新准备）: ' + key);
            }
            return;
        }
        this.archiveMiss.delete(key);
        this.archivePending.delete(key);
        await this.applyArchivePayload(key, pending, payload);
        await this.mem.clearArchiveBatch(key);
    }
    /** 收集归档轮的输出（只对归档会话生效，不投递给 QQ）。 */
    async collectArchiveOutput(sessionId, send, timeoutMs) {
        const promise = new Promise(resolve => {
            const timer = setTimeout(() => {
                this.archiveCollectors.delete(sessionId);
                resolve('');
            }, timeoutMs);
            this.archiveCollectors.set(sessionId, { buffer: [], resolve, timer });
        });
        try {
            await send();
        }
        catch (error) {
            const collector = this.archiveCollectors.get(sessionId);
            if (collector !== undefined) {
                clearTimeout(collector.timer);
                this.archiveCollectors.delete(sessionId);
                collector.resolve('');
            }
            throw error;
        }
        return promise;
    }
    /** 归档落盘：条目走评分合并（同 key 累加 hits），再按评分淘汰边缘条目。 */
    async applyArchivePayload(key, pending, payload) {
        const card = this.currentPersonaCard().name;
        const memory = await this.unified.applyArchive(key, card, payload, this.opts.config.archiveEventDays);
        await this.mem.saveArchiveState(key, { archivedUpTo: pending.to, lastAt: Date.now() });
        const people = this.unified.entitiesOf(memory).filter(entity => entity.type === 'person').length;
        const facts = Object.values(memory.facts).reduce((sum, list) => sum + list.length, 0);
        this.opts.log('info', '归档完成 ' + key + '：' + pending.count + ' 条 → 摘要'
            + (memory.summary !== undefined ? '有' : '无') + '，人物 ' + String(people) + ' 位'
            + '，事实 ' + String(facts) + ' 条'
            + (payload.glossary !== undefined ? '，黑话 ' + String(payload.glossary.length) : '')
            + (payload.setting !== undefined ? '，设定 ' + String(payload.setting.length) : '')
            + (payload.preference !== undefined ? '，偏好 ' + String(payload.preference.length) : '')
            + (payload.style !== undefined ? '，氛围 ' + String(payload.style.length) : '')
            + (payload.todo !== undefined ? '，待办 ' + String(payload.todo.length) : '')
            + (payload.event !== undefined ? '，事件 ' + String(payload.event.length) : ''));
    }
    bumpArchiveMiss(key) {
        const next = (this.archiveMiss.get(key) ?? 0) + 1;
        this.archiveMiss.set(key, next);
        return next;
    }
    /** 仅把旧格式的 <归档> 块从回复里剥掉（不再依赖它归档，纯安全网）。 */
    stripArchiveBlock(text) {
        return text
            .replace(/<\s*(?:归档|archive)\s*>[\s\S]*?<\s*\/\s*(?:归档|archive)\s*>/gi, '')
            .replace(/【\s*归档\s*】[\s\S]*$/m, '')
            .trim();
    }
    /** 缓冲不足时才预热；同一聊天 5 分钟内最多尝试一次。 */
    async maybeWarmup(ref) {
        try {
            const last = this.warmAttempts.get(ref.key) ?? 0;
            if (Date.now() - last < 5 * 60_000)
                return;
            const have = await this.mem.recentCount(ref.key);
            const newest = await this.mem.recentNewestAt(ref.key);
            const staleMs = this.opts.config.warmupStaleMinutes * 60_000;
            const enough = have >= this.opts.config.recentLimit;
            const fresh = newest > 0 && Date.now() - newest <= staleMs;
            if (enough && fresh)
                return;
            this.warmAttempts.set(ref.key, Date.now());
            this.opts.log('info', '预热触发 ' + ref.key + '：已有 ' + have + ' 条，目标 ' + this.opts.config.recentLimit);
            await this.warmup(ref);
        }
        catch (error) {
            this.opts.log('warn', '预热判断失败: ' + (error instanceof Error ? error.message : String(error)));
        }
    }
    /** 用 NapCat 的历史消息接口预热 recent 缓冲（群 get_group_msg_history / 私聊 get_friend_msg_history）。 */
    async warmup(ref) {
        try {
            // 单次最多拉 300 条：recentLimit 再大也分多次补，别让 NapCat 一次要太多
            const wanted = this.opts.config.recentLimit;
            const count = Math.min(wanted, 300);
            if (wanted > count) {
                this.opts.log('info', '预热单次上限 300 条（recentLimit=' + wanted + '），会分多次补齐');
            }
            const isGroup = ref.kind === 'group';
            const action = isGroup ? 'get_group_msg_history' : 'get_friend_msg_history';
            const params = isGroup
                ? { group_id: ref.id, count, reverse_order: false }
                : { user_id: ref.id, count, reverseOrder: false };
            const data = await this.opts.conn.call(action, params);
            const list = Array.isArray(data?.messages) ? data.messages : [];
            // 历史图片：消息里存的 url 会过期，但 file id 还能用 get_image 重新解析 → 能解析就缓存
            let cache;
            let cacheCwd = '';
            let imageBudget = this.opts.config.warmupImages ? this.opts.config.warmupImageLimit : 0;
            if (imageBudget > 0) {
                try {
                    cacheCwd = await this.cwdFor(ref);
                    cache = this.imageCacheFor(cacheCwd);
                }
                catch {
                    cache = undefined;
                }
            }
            const entries = [];
            // 先把所有消息整理成条目，同时记下带图片的条目（下载留到第二轮，按"最新优先"消耗预算）
            const imageTasks = [];
            for (const item of list) {
                // 与实时路径一致的兜底：群名片 → 昵称 → QQ 号（历史接口里 card 常为空串，不能用 ?? ）
                const card = typeof item.sender?.card === 'string' ? item.sender.card.trim() : '';
                const nick = typeof item.sender?.nickname === 'string' ? item.sender.nickname.trim() : '';
                const uid = typeof item.sender?.user_id === 'number' ? String(item.sender.user_id) : '';
                const speaker = card !== '' ? card : nick !== '' ? nick : uid !== '' ? uid : '?';
                const text = toText(item.message) || String(item.raw_message ?? '');
                if (text === '')
                    continue;
                const at = typeof item.time === 'number' ? item.time * 1000 : Date.now();
                if (cache !== undefined && imageBudget > 0) {
                    const files = segmentsOf(item.message)
                        .filter(seg => seg.type === 'image')
                        .map(seg => String(seg.data.file ?? ''))
                        .filter(file => file !== '')
                        .slice(0, 3);
                    if (files.length > 0)
                        imageTasks.push({ index: entries.length, at, speaker, files });
                }
                entries.push({ nick: speaker, text, at });
            }
            // 第二轮：**最新的图片优先**消耗预算（而不是从头开始把预算喂给最旧的消息）
            imageTasks.sort((left, right) => right.at - left.at);
            for (const task of imageTasks) {
                if (imageBudget <= 0)
                    break;
                const entry = entries[task.index];
                if (entry === undefined)
                    continue;
                const names = [];
                let expired = 0;
                for (const fileRef of task.files) {
                    if (imageBudget <= 0)
                        break;
                    imageBudget -= 1;
                    try {
                        const info = await this.opts.conn.call('get_image', { file: fileRef });
                        const url = info?.url;
                        if (typeof url !== 'string' || url === '') {
                            expired += 1;
                            continue;
                        }
                        const hit = await cache?.save({ url, chatKey: ref.key, nick: task.speaker, name: nameFromRef(fileRef, 'image.png') });
                        if (hit !== undefined)
                            names.push(relative(cacheCwd, hit.path).replace(/\\/g, '/'));
                        else
                            expired += 1;
                    }
                    catch {
                        expired += 1;
                    }
                }
                if (names.length > 0) {
                    const photos = [];
                    let stickers = 0;
                    for (const name of names) {
                        const full = join(cacheCwd, name);
                        const size = statSync(full).size;
                        const verdict = await this.stickerOfFile(full, size, undefined, join(cacheCwd, 'napcat-inbox'));
                        if (verdict.sticker)
                            stickers += 1;
                        else
                            photos.push(name);
                    }
                    const parts = [];
                    if (photos.length > 0)
                        parts.push('[图片:' + photos.join(',') + ']');
                    if (stickers > 0)
                        parts.push(new Array(stickers).fill('[表情包]').join(' '));
                    entry.text = entry.text.replace(/\[图片\]/g, '').trimStart() + ' ' + parts.join(' ');
                }
                else if (expired > 0) {
                    entry.text = entry.text.replace(/\[图片\]/g, '[图片(已过期)]');
                }
            }
            {
                const seeded = await this.mem.seedRecent(ref.key, entries);
                this.opts.log('info', '预热历史 ' + ref.key + '：' + seeded + ' 条' + (this.opts.config.warmupImages ? '（图片预算已用 ' + (this.opts.config.warmupImageLimit - Math.max(0, imageBudget)) + ' 张，最新优先）' : ''));
            }
        }
        catch (error) {
            this.opts.log('warn', '预热历史失败: ' + (error instanceof Error ? error.message : String(error)));
        }
    }
    async handleEventInner(event) {
        if (this.stopped)
            return;
        if (event.post_type !== 'message')
            return;
        const msg = event;
        const ref = chatRefOf(msg);
        if (ref === undefined)
            return;
        const userId = String(msg.user_id ?? '');
        // botQQ 留空时 conn.selfId 可能是空串，这时用事件自带的 self_id 兜底；
        // 否则机器人自己发的消息（比如刚发的语音）会被当成群友消息，进而被解析/回复自己。
        const selfId = this.opts.conn.selfId !== '' ? this.opts.conn.selfId : String(msg.self_id ?? '');
        if (this.opts.config.ignoreSelf && selfId !== '' && userId === selfId) {
            this.opts.log('debug', '忽略机器人自己的消息');
            return;
        }
        if (!allowAccess(this.opts.config, ref, userId)) {
            this.opts.log('debug', '策略拒绝: ' + ref.key + ' user=' + userId);
            return;
        }
        const rawText = toText(msg.message, selfId);
        const keyword = findKeyword(rawText, this.opts.config.triggerKeywords);
        // ── 观察层：在 @门控之前，所有消息（不管有没有叫到机器人）都记进缓冲 ──
        // 昵称三级兜底：群名片(card) → 昵称(nickname) → QQ 号（QQ 群成员经常只有名片，nickname 为空）
        const senderInfo = msg.sender;
        const card = typeof senderInfo?.card === 'string' ? senderInfo.card.trim() : '';
        const nick = typeof senderInfo?.nickname === 'string' ? senderInfo.nickname.trim() : '';
        const senderNick = card !== '' ? card : nick !== '' ? nick : userId;
        // 用消息本身的时间（秒级 time × 1000），不要用"处理时刻"——否则和预热拉回的历史差几秒，去重对不上
        const messageAt = typeof msg.time === 'number' && msg.time > 0 ? msg.time * 1000 : undefined;
        // B 站链接：不管有没有 @ 我，都后台解析一次（后面被叫到时能接上"刚才那个视频"）
        if (this.opts.config.biliEnabled) {
            void this.biliLink.note(ref.key, rawText).catch(() => undefined);
        }
        if (extractDouyinLink(rawText) !== undefined) {
            void this.douyinLink.note(ref.key, rawText).catch(() => undefined);
        }
        if (this.opts.config.memoryEnabled) {
            if (this.opts.config.imageCache === 'all') {
                // 图片要落盘并写进记录（异步，不阻塞本条消息处理）
                void (async () => {
                    const text = await this.prepareRecentText(ref, msg, rawText, senderNick);
                    await this.mem.appendRecent(ref.key, { nick: senderNick, text, at: messageAt });
                })();
            }
            else {
                void this.mem.appendRecent(ref.key, { nick: senderNick, text: rawText, at: messageAt });
            }
            if (this.opts.config.recentLimit > 0) {
                void this.maybeWarmup(ref);
            }
            // 记群活动时间：归档轮要等群里闲下来才跑，避免和聊天抢
            this.archiveLastActivity.set(ref.key, Date.now());
            if (this.opts.config.archiveEvery > 0) {
                void this.maybePrepareArchive(ref);
            }
        }
        // 主动发言：记录"有人在聊"，判定推迟到门控之后（被 @ 时不插话）
        this.stats.messages += 1;
        this.stats.lastMessageAt = Date.now();
        if (ref.kind === 'group')
            this.stats.groupMessages += 1;
        else
            this.stats.privateMessages += 1;
        const chatStat = this.chatStats.get(ref.key) ?? { group: 0, priv: 0, sent: 0, eval: 0, proactiveSent: 0, lastAt: 0 };
        if (ref.kind === 'group')
            chatStat.group += 1;
        else
            chatStat.priv += 1;
        chatStat.lastAt = Date.now();
        this.chatStats.set(ref.key, chatStat);
        this.noteChatter(ref);
        this.noteRecentMessage(ref, rawText, senderNick, segmentsOf(msg.message).some(seg => seg.type === 'image' || seg.type === 'video' || seg.type === 'file' || seg.type === 'json' || seg.type === 'xml' || seg.type === 'light_app'));
        if (ref.kind === 'group' && this.opts.config.requireMention) {
            if (selfId === '') {
                if (!this.mentionWarned) {
                    this.mentionWarned = true;
                    this.opts.log('warn', '还不知道机器人自己的 QQ（botQQ 留空且事件里没带 self_id），暂不启用 @ 门控');
                }
            }
            else {
                const recent = this.chats.get(ref.key)?.recentReplyIds ?? [];
                const hit = mentions(msg.message, selfId) || repliesToAny(msg.message, recent) || keyword !== undefined;
                // QQ 语音没法带 @：按配置的语音触发模式判断它算不算"叫了机器人"
                const voiceHit = hit ? false : await this.voiceTriggered(msg, ref);
                if (!hit && voiceHit)
                    this.opts.log('info', '语音触发命中（触发词）: ' + ref.key);
                if (!hit && !voiceHit) {
                    this.opts.log('debug', '群消息未 @ 机器人且没命中关键字（已记入缓冲）: ' + ref.key);
                    // 没叫它 → 看看要不要主动插一句（判定在 proactive 里）
                    if (this.opts.config.proactiveEnabled)
                        void this.maybeInterject(ref);
                    return;
                }
            }
        }
        // ── 危险操作门禁：普通群友发这类请求直接拒，不投给模型 ──
        if (this.opts.config.dangerPolicy !== 'off') {
            const danger = detectDanger(rawText, this.opts.config.dangerWords);
            if (danger !== undefined) {
                const admin = isAdmin(this.opts.config, userId);
                const allowAnyone = this.opts.config.dangerPolicy === 'allow';
                if (!admin && !allowAnyone) {
                    void this.mem.appendAudit(ref.key, {
                        at: Date.now(), userId, nick: senderNick, role: 'member',
                        word: danger.word, category: danger.category, decision: 'rejected',
                    });
                    this.opts.log('warn', '拦截危险请求 ' + ref.key + ' user=' + userId + ' 命中=' + danger.word);
                    await this.replyDanger(ref, danger);
                    return;
                }
                void this.mem.appendAudit(ref.key, {
                    at: Date.now(), userId, nick: senderNick, role: admin ? 'admin' : 'member',
                    word: danger.word, category: danger.category, decision: 'allowed',
                });
                this.opts.log('info', '危险请求放行 ' + ref.key + ' user=' + userId + ' 命中=' + danger.word + ' role=' + (admin ? 'admin' : 'member'));
            }
        }
        const chat = await this.ensureChat(ref);
        if (this.opts.config.memoryEnabled)
            void this.mem.dumpTurnState(ref.key, chat.agent);
        // 记忆命令（插件直写，不经过模型）
        if (this.opts.config.memoryEnabled) {
            // 命令前先去掉 @段 与触发词，否则「小灯记忆」匹配不上
            let commandText = rawText.replace(/\[CQ:[^\]]*\]/g, ' ').replace(/\s+/g, ' ').trim();
            for (const word of this.opts.config.triggerKeywords) {
                if (word !== '')
                    commandText = stripKeyword(commandText, word);
            }
            commandText = commandText.trim();
            const rememberMatch = /^记住(设定|黑话|人物|事实)?[:：]?\s*([\s\S]+)$/.exec(commandText);
            if (rememberMatch !== null && rememberMatch[2] !== undefined && rememberMatch[2].trim() !== '') {
                const kind = rememberMatch[1] ?? '事实';
                const extraTag = kind === '设定' ? 'setting' : kind === '黑话' ? 'glossary' : kind === '人物' ? 'person' : '';
                const rawContent = rememberMatch[2].trim();
                const content = '【' + kind + '】' + rawContent;
                if (this.opts.config.memoryBackend === 'mnemon') {
                    // mnemon 的记忆操作要求"本轮 turn 的 View"：插件在轮次外调会被拒，
                    // 所以把请求投给模型，让它在**本轮内**创建空间/写入（注入块里也给了规范）。
                    const spaceId = await this.mem.ensureSpace(ref.key, chat.agent);
                    const spaceName = this.opts.config.memorySpacePrefix + ref.key;
                    const tags = '["napcat","' + ref.key + '"' + (extraTag === '' ? '' : ',"' + extraTag + '"') + ']';
                    const steps = spaceId !== undefined
                        ? '直接调用 mnemon_remember({ memoryBodyId: "' + spaceId + '", content: <下面内容>, tags: ' + tags + ' })'
                        : '本群还没有记忆空间，按顺序执行：\n'
                            + '1) mnemon_memory_body_create({ name: "' + spaceName + '", description: "QQ ' + ref.key + ' 的长期记忆" })\n'
                            + '2) mnemon_memory_body_update({ memoryBodyId: <上一步的 id>, active: true })\n'
                            + '3) napcat_memory_space({ group_id: "' + ref.id + '", space_id: <同一个 id> })   ← 让插件记住这个 id\n'
                            + '4) mnemon_remember({ memoryBodyId: <同一个 id>, content: <下面内容>, tags: ' + tags + ' })';
                    await this.dispatch(chat, '[记忆请求]（类别：' + kind + '）把下面这条信息写入本群长期记忆。\n' + steps + '\n\n内容（含【' + kind + '】前缀，请原样写入）：' + content + '\n\n完成后只回一句「已记住」即可。', [], []);
                    return;
                }
                const ok = await this.mem.remember(ref.key, content, chat.agent, ['group:' + ref.id]);
                await this.sendText(chat, '✅ ' + ok);
                return;
            }
            if (/^记忆\s*$/.test(commandText)) {
                if (this.opts.config.memoryBackend === 'mnemon') {
                    // mnemon 的读取需要本轮 View，插件在轮次外调用必失败 → 交给模型在轮内显式回忆
                    const spaceId = await this.mem.ensureSpace(ref.key, chat.agent);
                    const recentForQuery = await this.mem.readRecent(ref.key, 5);
                    await this.dispatch(chat, '[记忆查询] 请用 mnemon_recall 检索本群长期记忆并直接回答用户。\n'
                        + '空间 id：' + (spaceId ?? '（未配置，见上文说明）') + '\n'
                        + '查询词（可用最近群聊推断）：' + (recentForQuery.join(' ') || '本群记忆')
                        + '\n如果检索不到，就直说「本群还没有相关记忆」；不要把工具报错原文发给用户。', [], []);
                    return;
                }
                const recentForQuery = await this.mem.readRecent(ref.key, 10);
                const recalled = await this.mem.recall(ref.key, recentForQuery.join(' '), chat.agent);
                await this.sendText(chat, recalled === '' ? '本群还没有长期记忆' : '本群记忆（相关片段）：\n' + recalled);
                return;
            }
        }
        const media = await this.resolveInboundMedia(msg, chat);
        const textWithoutImageMarkers = rawText.replace(/\[图片\]/g, '').replace(/\n{2,}/g, '\n').trim();
        let memoryBlock = '';
        const cardForKnow = this.currentPersonaCard();
        const memory = await this.unified.load(ref.key, cardForKnow.name);
        const personBlock = renderEntities(memory, textWithoutImageMarkers);
        let summaryText;
        if (this.opts.config.memoryEnabled) {
            try {
                const recent = await this.mem.readRecent(ref.key);
                const history = recent.slice(0, Math.max(0, recent.length - 1));
                const query = history.slice(-5).join(' ');
                const recalled = query === '' ? '' : await this.mem.recall(ref.key, query, chat.agent);
                const spaceId = await this.mem.ensureSpace(ref.key, chat.agent);
                if (spaceId !== undefined && memory.spaceId !== spaceId)
                    await this.unified.setSpaceId(ref.key, cardForKnow.name, spaceId);
                summaryText = memory.summary?.text;
                memoryBlock = this.mem.buildInjection({ chatKey: ref.key, recent: history, recallText: recalled, spaceId: memory.spaceId ?? spaceId, recentExpressions: this.recentMemeCaptions, summary: summaryText, facts: { glossary: this.unified.factsOf(memory, 'glossary', 8), setting: this.unified.factsOf(memory, 'setting', 8), preference: this.unified.factsOf(memory, 'preference', 6), style: this.unified.factsOf(memory, 'style', 2), todo: this.unified.factsOf(memory, 'todo', 5), event: this.unified.factsOf(memory, 'event', 5) }, people: [], memeNudge: this.memeNudgeFor(ref.key), memeCatalog: await this.memeCatalogText(), memeAllowed: this.memeAllowedFor(ref.key), memeSinceLast: this.repliesSinceMeme.get(ref.key) ?? 0 });
            }
            catch (error) {
                this.opts.log('debug', '记忆注入失败: ' + (error instanceof Error ? error.message : String(error)));
            }
        }
        // 这一轮本身就是图片/文件消息时，明确要求先看再回（否则模型容易只接文字）
        // 人格状态：按消息打心情事件，并把 self/mood/最近日记注入本轮
        let pstateBlock = '';
        try {
            const card = cardForKnow;
            const event = eventOf(textWithoutImageMarkers);
            await this.pstate.recordEvent(ref.key, card.name, event);
            if ((event === 'praise' || event === 'insult') && senderNick !== '') {
                await this.unified.bump(ref.key, card.name, senderNick, event === 'praise' ? 0.3 : -0.3, event === 'praise' ? '刚夸过我' : '刚怼过我');
            }
            const knowBlock = personBlock;
            pstateBlock = renderPersonaState(await this.pstate.load(ref.key, card.name), 800, { diaryLimit: summaryText === undefined || summaryText === '' ? 2 : 1 }) + (knowBlock === '' ? '' : '\n' + knowBlock);
        }
        catch (error) {
            this.opts.log('debug', '人格状态注入失败: ' + describe(error));
        }
        const visualHint = media.notes.some(note => note.startsWith('[图片')) || media.notes.some(note => note.startsWith('[文件'))
            ? '[本轮消息主要是图片/文件] 先按上面的说明用 read_image 或读文件确认内容，再针对它回应；不要凭文字猜测画面。'
            : '';
        const linkHint = this.linkHintOf([...(await this.mem.readRecent(ref.key, 4)), rawText]);
        const hasNewMedia = media.images.length > 0 || media.notes.some(note => note.startsWith('[视频'));
        const mentionsOldTopic = /视频|链接|B站|b站|抖音|那个|刚才/.test(textWithoutImageMarkers);
        // 当前这条不是链接，但群里刚发过 B 站视频 → 告诉模型"刚才那个视频"是什么，能接上话
        const recentBili = this.opts.config.biliEnabled && extractBiliLink(textWithoutImageMarkers) === undefined && (!hasNewMedia || mentionsOldTopic)
            ? this.biliLink.recentOf(ref.key)
            : undefined;
        const recentBiliHint = recentBili === undefined
            ? ''
            : '【背景，不是当前消息】群里刚发过 B 站视频：' + recentBili.title + '（' + recentBili.link + '）\n'
                + '- 如果这几句在聊它，直接用你知道的（弹幕/标题）接话；需要更多细节就 bili_read 那个链接。\n';
        // 词表召回：命中就把"可能是哪个游戏 + 可查工具"交给模型，由它决定查不查
        const gameHint = await this.gameWiki.hintFor(textWithoutImageMarkers, chat.ref.key);
        // B 站链接：解析弹幕/字幕，让模型"看过"再接话
        const biliHint = await this.biliLink.blockFor(textWithoutImageMarkers);
        // 抖音链接：自动分析（元数据 + 分镜），失败退回元数据
        const douyinHint = await this.douyinLink.blockFor(textWithoutImageMarkers, ref.key);
        const recentDouyin = extractDouyinLink(textWithoutImageMarkers) === undefined && (!hasNewMedia || mentionsOldTopic)
            ? this.douyinLink.recentOf(ref.key)
            : undefined;
        const recentDouyinHint = recentDouyin === undefined
            ? ''
            : '【背景，不是当前消息】群里刚发过抖音视频：' + recentDouyin.title + '（' + recentDouyin.url + '）\n'
                + '- 如果这几句在聊它，用你知道的（标题/作者）接话；需要画面或台词就调 douyin_parse 那个链接。\n';
        const text = [textWithoutImageMarkers, ...media.notes, (media.images.length + (await this.mem.readRecent(ref.key, 20)).filter(line => /\[图片:/.test(line)).length > 1 ? '先看每张图的画面内容，判断哪些图属于同一主题。相关的图可以一起讲；不相关的图不要串成一个故事，只讲最新/与当前文字相关的那张。每张图上方有它所属消息的原文，按原文对应。' : ''), visualHint, biliHint ?? '', douyinHint ?? '', recentBiliHint, recentDouyinHint, gameHint ?? '', memoryBlock, pstateBlock, linkHint].filter(part => part !== '').join('\n\n');
        if (text.trim() === '') {
            this.opts.log('debug', '空消息（无文本也没有可下载的媒体），跳过: ' + ref.key);
            return;
        }
        const sentId = String(msg.message_id ?? '');
        chat.lastReplyId = sentId;
        if (sentId !== '') {
            chat.recentReplyIds = [...(chat.recentReplyIds ?? []), sentId].slice(-30);
        }
        this.dispatch(chat, text, media.blocks, media.parts, 'reply', media.images);
    }
    /** 写一行诊断到 <会话cwd>/napcat-inbox/_image-debug.log（出问题时能自查，用户随时可删）。 */
    /**
     * 判断某个已落盘的图片是不是表情包（头部特征 + 群内频次）。
     * 观察层（recent 记录）和当前消息（附件注入）共用，保证两处判定一致。
     */
    async stickerOfFile(path, bytes, summary, inbox, bump = true) {
        const header = await this.headerOfImage(path);
        const verdict = judgeSticker({ summary, bytes, header });
        let count = 0;
        try {
            const head = await this.headOfImage(path, 64 * 1024);
            if (head !== undefined) {
                const key = imageKey(head, bytes);
                // 观察层已经在 prepareRecentText 里计过数；这里只读，避免同一条消息计数翻倍
                count = bump ? await bumpImageFreq(inbox, key, bytes) : ((await loadImageFreq(inbox))[key]?.count ?? 0);
            }
        }
        catch {
            // 频次统计失败不影响判定
        }
        if (!verdict.sticker && count >= 2 && bytes <= 2 * 1024 * 1024) {
            return { sticker: true, count, reason: "群内高频图 ×" + String(count) };
        }
        return { sticker: verdict.sticker, count, reason: verdict.reason };
    }
    /** 读图片前 N 字节（频次指纹用）。 */
    async headOfImage(path, bytes) {
        try {
            const handle = await open(path, 'r');
            try {
                const buffer = Buffer.alloc(bytes);
                const read = await handle.read(buffer, 0, buffer.length, 0);
                return buffer.subarray(0, read.bytesRead);
            }
            finally {
                await handle.close();
            }
        }
        catch {
            return undefined;
        }
    }
    /** 读图片前 512 字节解析头部（表情包判定用，失败就当普通图）。 */
    async headerOfImage(path) {
        try {
            const handle = await open(path, 'r');
            try {
                const buffer = Buffer.alloc(512);
                const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
                return readImageHeader(buffer.subarray(0, bytesRead));
            }
            finally {
                await handle.close();
            }
        }
        catch {
            return undefined;
        }
    }
    debugLog(cwd, note) {
        try {
            const dir = cwd ?? join(normalizePath(this.opts.config.workspacePath) || process.cwd(), 'napcat');
            void appendFile(join(dir, 'napcat-inbox', '_image-debug.log'), new Date().toISOString() + ' v0.3.7 ' + note + '\n').catch(() => undefined);
        }
        catch {
            // 诊断日志写不了就算了
        }
    }
    /** 宿主会话 id → QQ 会话 key（工具省略 chat_id 时用来定位当前会话）。 */
    keyForSession(sessionId) {
        return this.bySession.get(sessionId);
    }
    /**
     * 最近几条里最新的一张已缓存图片 → 附件块。
     * 主动发言没有"当前消息"，只有记录里的路径；把图直接附上，模型就一定会看到。
     */
    /** 上下文图片 -> 逐张附件；每张图前插来源标注，文字与图片按序交错。 */
    async contextImageAttachments(chat, recent, currentPaths) {
        if (chat.cwd === undefined)
            return undefined;
        const seen = this.sheetSeen.get(chat.ref.key) ?? new Set();
        const current = new Set(currentPaths);
        const resolve = (path) => isAbsolute(path) ? path : join(chat.cwd, path);
        const labels = new Map();
        const clockAt = (clock) => {
            const [hour, minute] = clock.split(':').map(Number);
            const date = new Date();
            date.setHours(hour ?? 0, minute ?? 0, 0, 0);
            if (date.getTime() > Date.now() + 60_000)
                date.setDate(date.getDate() - 1);
            return date.getTime();
        };
        const cutoff = Date.now() - (this.opts.config.mediaContextMinutes || 15) * 60_000;
        for (const line of recent) {
            const match = /^(\d{2}:\d{2}) ([^:]+): .*\[图片: ?([^\]（]+)/.exec(line);
            if (match === null)
                continue;
            labels.set(resolve(match[3]), line.replace(/\[图片:[^\]]*\]/g, '').replace(/\s+/g, ' ').trim());
        }
        const paths = [];
        const history = [];
        for (const line of recent) {
            const match = /\[图片: ?([^\]（]+)/.exec(line);
            const rawPath = match?.[1]?.trim();
            if (rawPath === undefined || rawPath === '')
                continue;
            const path = resolve(rawPath);
            if (!existsSync(path) || paths.includes(path))
                continue;
            const stamp = /^(\d{2}:\d{2})/.exec(line);
            if (stamp !== null && clockAt(stamp[1]) < cutoff)
                continue;
            if (seen.has(path) && !current.has(rawPath) && !current.has(path))
                continue;
            history.push(path);
        }
        // 历史从旧到新，当前消息图排最后（最新）
        for (const path of history)
            if (!paths.includes(path))
                paths.push(path);
        for (const rawPath of currentPaths) {
            const path = resolve(rawPath);
            if (existsSync(path) && !paths.includes(path))
                paths.push(path);
        }
        if (paths.length === 0)
            return undefined;
        const blocks = [];
        const parts = [];
        for (const path of paths.slice(0, 6)) {
            const caption = current.has(path) || [...current].some(raw => resolve(raw) === path)
                ? '当前消息图片'
                : (labels.get(path) ?? '历史图片');
            blocks.push({ type: 'text', text: '【图片】' + caption });
            const admitted = await this.admitImage(chat.cwd, path, 'context-image');
            for (const block of admitted.blocks)
                blocks.push(block);
            if (admitted.part !== undefined)
                parts.push(admitted.part);
            seen.add(path);
        }
        while (seen.size > 200) {
            const first = seen.values().next().value;
            if (first === undefined)
                break;
            seen.delete(first);
        }
        this.sheetSeen.set(chat.ref.key, seen);
        return blocks.length === 0 ? undefined : { blocks, parts };
    }
    async latestImageOf(recent, cwd) {
        const base = cwd ?? process.cwd();
        for (let index = recent.length - 1; index >= Math.max(0, recent.length - 5); index -= 1) {
            const line = recent[index] ?? '';
            const match = /\[图片: ?([^\]（]+)/.exec(line);
            if (match === null)
                continue;
            const raw = (match[1] ?? '').trim();
            if (raw === '' || raw.includes('已过期'))
                continue;
            const file = isAbsolute(raw) ? raw : join(base, raw);
            if (!existsSync(file))
                continue;
            const admitted = await this.admitImage(base, file, basename(file));
            if (admitted.blocks.length === 0)
                return undefined;
            return { blocks: admitted.blocks, parts: admitted.part === undefined ? [] : [admitted.part] };
        }
        return undefined;
    }
    /**
     * 把本地图片交给宿主附件准入，产出 image content block。
     * 供两处复用：入站图片消息、主动发言时把"最新那张图"直接附上（省得模型不肯主动 read_image）。
     */
    async admitImage(cwd, path, name) {
        const out = { blocks: [] };
        try {
            const buffer = await readFile(path);
            const mediaType = imageMediaType(buffer);
            this.debugLog(cwd, '图片已读取 bytes=' + buffer.byteLength + ' type=' + String(mediaType));
            if (mediaType === undefined) {
                this.opts.log('warn', '图片类型无法识别（不是 png/jpeg/gif/webp），只给路径');
                return out;
            }
            const ctxAny = this.opts.ctx;
            const attachments = (ctxAny.get?.('attachments') ?? ctxAny.attachments);
            // 优先走附件库（与 qfish 同形态）：saveImage 返回附件句柄，消息里放 { type:'image', attachment }。
            // 关键差别：只有"附件出现"才能被宿主的 compaction-image-offload 剔除；
            // 裸 base64 的 admitPromptContent 在超图片预算时 offloadOldestImages 找不到可剔项，
            // 于是不重试、整轮丢失（2026-11-12 线上日志 IMAGE_OFFLOAD_REQUIRED 即此）。
            if (attachments?.saveImage !== undefined) {
                if (attachments.validateImage !== undefined) {
                    await attachments.validateImage({ data: buffer, mediaType, name });
                }
                const attachment = await attachments.saveImage({ data: buffer, mediaType, name });
                const block = { type: 'image', attachment };
                out.blocks.push(block);
                // 不要再额外塞一份裸 base64：admitImage 的 blocks 已经是可被宿主 offload 的"附件出现"，
                // 再往 parts 里放一份原始数据会让同一张图在请求里出现两次，且裸数据无法被剔除。
                this.debugLog(cwd, 'saveImage ok 走附件库（可被宿主 offload）');
                return out;
            }
            if (attachments?.admitPromptContent === undefined) {
                this.debugLog(cwd, '宿主既没有 saveImage 也没有 admitPromptContent，只给路径');
                return out;
            }
            const admitted = await attachments.admitPromptContent([
                { type: 'image', mediaType, data: buffer.toString('base64'), name },
            ]);
            for (const part of admitted) {
                if (part.type === 'image')
                    out.blocks.push(part);
            }
            // 回落路径：admitPromptContent 返回的同样是"持久引用"，直接进 blocks 即可；
            // 不再额外生成裸 base64 的 part（否则同一张图在请求里出现两次且裸数据不可剔除）。
            this.debugLog(cwd, 'admit ok（回落到 admitPromptContent）admitted=' + admitted.length + ' blocks=' + out.blocks.length);
        }
        catch (error) {
            this.debugLog(cwd, 'admit 失败: ' + describe(error));
            this.opts.log('warn', 'admitPromptContent 失败: ' + describe(error));
        }
        return out;
    }
    /** 把消息里的图片/文件下载到会话收件箱，返回给模型的文本注释（[图片: path]）。 */
    /**
     * 群语音算不算"叫了机器人"（QQ 语音不能带 @，只能按策略判断）：
     *   off      → 永不触发
     *   keywords → 转写文本命中触发词（voiceTriggerKeywords，留空用 triggerKeywords）才触发
     *   always   → 任何语音都触发（费 ASR + 模型额度）
     */
    /**
     * 群语音算不算"叫了机器人"（QQ 语音不能带 @）：
     *   off=不触发 | keywords=转写命中触发词才触发 | always=每条语音都触发
     */
    async voiceTriggered(msg, ref) {
        const mode = this.opts.config.voiceTriggerMode;
        if (mode === 'off')
            return false;
        const records = segmentsOf(msg.message).filter(seg => seg.type === 'record');
        if (records.length === 0)
            return false;
        if (mode === 'always')
            return true;
        const words = this.voiceTriggerWords();
        if (words.length === 0)
            return false;
        const fileRef = String(records[0]?.data?.file ?? '');
        if (fileRef === '')
            return false;
        let cwd = this.chats.get(ref.key)?.cwd;
        if (cwd === undefined) {
            try {
                cwd = await this.cwdFor(ref);
            }
            catch {
                cwd = normalizePath(this.opts.config.workspacePath) || process.cwd();
            }
        }
        const voice = await this.voiceOf(fileRef, cwd);
        const text = voice.text.trim();
        if (text === '')
            return false;
        const lowered = text.toLowerCase();
        return words.some(word => word !== '' && lowered.includes(word.toLowerCase()));
    }
    /** 语音触发词：voiceTriggerKeywords，留空则用 triggerKeywords */
    voiceTriggerWords() {
        const raw = this.opts.config.voiceTriggerKeywords.trim();
        const list = raw === '' ? [...this.opts.config.triggerKeywords] : raw.split(/[,，\s]+/);
        return list.map(word => String(word).trim()).filter(word => word !== '');
    }
    /**
     * 取一段语音的本地文件 + 转写文本（带缓存）。
     * 触发判定与入站处理都会调它，同一段语音只下载/识别一次。
     */
    async voiceOf(fileRef, cwd) {
        const cached = this.voiceCaches.get(fileRef);
        if (cached !== undefined)
            return { path: cached.path, text: cached.text };
        const inbox = await ensureInbox(cwd);
        const fileName = nameFromRef(fileRef, 'voice.mp3');
        let savedPath;
        try {
            const info = await this.opts.conn.call('get_record', { file: fileRef, out_format: 'mp3' });
            const isHttp = (v) => typeof v === 'string' && /^https?:\/\//i.test(v);
            if (isHttp(info?.url)) {
                const saved = await downloadToFile(info.url, inbox, fileName, DEFAULT_MAX_FILE_BYTES);
                savedPath = saved.path;
            }
            else if (typeof info?.base64 === 'string' && info.base64 !== '') {
                const buffer = base64UrlToBuffer(info.base64);
                savedPath = join(inbox, Date.now().toString(36) + '-' + fileName);
                await writeFile(savedPath, buffer);
            }
        }
        catch (error) {
            return { text: '', error: describe(error) };
        }
        if (savedPath === undefined)
            return { text: '', error: 'get_record 没给音频（NapCat 可能不支持）' };
        const tts = this.opts.ctx.get?.('dshTts');
        if (tts?.transcribe === undefined) {
            this.voiceCaches.set(fileRef, { path: savedPath, text: '' });
            return { path: savedPath, text: '', error: '没有安装 dsh-tts' };
        }
        try {
            const result = await tts.transcribe(savedPath);
            this.voiceCaches.set(fileRef, { path: savedPath, text: result.text });
            if (this.voiceCaches.size > 200) {
                const firstKey = this.voiceCaches.keys().next().value;
                if (firstKey !== undefined)
                    this.voiceCaches.delete(firstKey);
            }
            return { path: savedPath, text: result.text };
        }
        catch (error) {
            this.voiceCaches.set(fileRef, { path: savedPath, text: '' });
            return { path: savedPath, text: '', error: describe(error) };
        }
    }
    /**
     * 下载一个 QQ 视频并抽 9 格分镜（有 dsh-bili 时），把结果推进 notes/blocks/parts。
     * 触发链路和「最近视频补解析」共用这一段，避免两处逻辑漂移。
     */
    /** 媒体脉冲：30~120 秒内、群里已有人接、热度达标且未超频时才返回。 */
    noteMediaPulse(key, kind, age) {
        const entry = this.parseStore.get(kind, key);
        if (entry === undefined || entry.hitLogged === true)
            return;
        entry.hitLogged = true;
        this.opts.log('info', '媒体脉冲命中: ' + (kind === 'qq-video' ? '视频' : '链接') + '（' + Math.round(age / 1000) + 's，λ×1.15）');
    }
    mediaPulseOf(chatKey, now, tier) {
        if (tier === 'low')
            return undefined;
        const minMs = Math.max(0, this.opts.config.mediaPulseMinSeconds) * 1000;
        const maxMs = Math.max(this.opts.config.mediaPulseMinSeconds + 1, this.opts.config.mediaPulseMaxSeconds) * 1000;
        // 1) QQ 原生视频：只看时间窗；消息量/频率交给主动发言现有门槛
        const videos = (this.recentVideos.get(chatKey) ?? []).filter(item => now - item.at <= (this.opts.config.mediaContextMinutes || 15) * 60_000);
        const latest = videos[videos.length - 1];
        if (latest !== undefined) {
            const age = now - latest.at;
            if (age >= minMs && age <= maxMs && !this.parseStore.used('qq-video', latest.fileRef)) {
                const result = this.parseStore.get('qq-video', latest.fileRef)?.result;
                if (result !== undefined && (result.imagePath !== undefined || result.path !== undefined)) {
                    this.noteMediaPulse(latest.fileRef, 'qq-video', age);
                    return { kind: 'video', parseKind: 'qq-video', key: latest.fileRef, imagePath: result.imagePath, path: result.path, age };
                }
            }
        }
        // 2) B站/抖音卡片：同样只看时间窗 + 热度，不要求“几条后续消息”
        const bili = this.biliLink.recentWithAt(chatKey);
        const douyin = this.douyinLink.recentWithAt(chatKey);
        const candidates = [];
        if (bili !== undefined)
            candidates.push({ kind: 'bili', key: bili.link, title: bili.title, at: bili.at });
        if (douyin !== undefined)
            candidates.push({ kind: 'douyin', key: douyin.link, title: douyin.title, at: douyin.at });
        for (const item of (this.recentMsgs.get(chatKey) ?? []).slice(-20).reverse()) {
            const age = now - item.at;
            if (age < minMs || age > maxMs)
                continue;
            const biliLink = extractBiliLink(item.text);
            if (biliLink !== undefined && !candidates.some(c => c.key === biliLink)) {
                candidates.push({ kind: 'bili', key: biliLink, title: '', at: item.at });
                break;
            }
            const douyinLink = extractDouyinLink(item.text);
            if (douyinLink !== undefined && !candidates.some(c => c.key === douyinLink)) {
                candidates.push({ kind: 'douyin', key: douyinLink, title: '', at: item.at });
                break;
            }
        }
        const link = candidates
            .filter(item => now - item.at >= minMs && now - item.at <= maxMs && !this.parseStore.used(item.kind, item.key))
            .sort((a, b) => b.at - a.at)[0];
        if (link !== undefined) {
            this.noteMediaPulse(link.key, link.kind, now - link.at);
            return { kind: 'link', parseKind: link.kind, key: link.key, age: now - link.at, title: link.title };
        }
        return undefined;
    }
    /**
     * 后台解析 QQ 视频：下载 + 分镜。结果进统一 ParseStore（kind=qq-video，key=fileRef），
     * 观察层与触发层共用同一份，同 fileRef 并发也只解析一次。
     * 下载失败抛错 → 2 分钟负缓存；已下载但抽帧失败不算解析失败（视频本身还能给模型/用户）。
     */
    async ensureVideoParsed(fileRef, inbox) {
        const entry = await this.parseStore.resolve('qq-video', fileRef, () => this.loadVideo(fileRef, inbox));
        if (entry === undefined)
            return {};
        return entry.result ?? { error: entry.error };
    }
    /** 真正做下载 + 分镜的那一步（只在 ParseStore 没命中时调用）。 */
    async loadVideo(fileRef, inbox) {
        const isHttp = (v) => typeof v === 'string' && /^https?:\/\//i.test(v);
        const fileName = nameFromRef(fileRef, 'video.mp4');
        let savedPath;
        try {
            const info = await this.opts.conn.call('get_file', { file: fileRef });
            if (isHttp(info?.url)) {
                const saved = await downloadToFileStream(info.url, inbox, fileName, DEFAULT_MAX_VIDEO_BYTES);
                savedPath = saved.path;
            }
            else if (typeof info?.base64 === 'string' && info.base64 !== '') {
                const buffer = base64UrlToBuffer(info.base64);
                if (buffer.byteLength > DEFAULT_MAX_VIDEO_BYTES)
                    throw new Error('视频超过上限');
                savedPath = join(inbox, Date.now().toString(36) + '-' + fileName);
                await writeFile(savedPath, buffer);
            }
            else if (typeof info?.url === 'string' && info.url !== '') {
                throw new Error('NapCat 只给了它本机的路径（' + info.url + '），跨机器取不到');
            }
            if (savedPath === undefined)
                throw new Error('get_file 没有可下载的视频地址');
        }
        catch (error) {
            this.opts.log('debug', '后台解析视频失败: ' + describe(error));
            throw error;
        }
        const result = { path: savedPath };
        this.opts.log('info', '后台解析视频 → ' + savedPath);
        const bili = this.opts.ctx.get?.('dshBili');
        if (bili?.storyboard === undefined || !this.opts.config.biliStoryboard)
            return { result };
        try {
            const shot = await Promise.race([
                bili.storyboard(savedPath),
                new Promise((_resolve, reject) => {
                    const timer = setTimeout(() => reject(new Error('抽帧超时（90s）')), 90_000);
                    timer.unref?.();
                }),
            ]);
            result.imagePath = shot.imagePath;
            result.timeline = shot.timeline;
            this.opts.log('info', '视频分镜完成 → ' + shot.imagePath);
        }
        catch (error) {
            result.error = describe(error);
            this.opts.log('debug', '后台解析视频失败: ' + result.error);
        }
        return { result };
    }
    async parseVideoFile(fileRef, cwd, inbox, notes, blocks, parts) {
        const result = await this.ensureVideoParsed(fileRef, inbox);
        if (result.path === undefined)
            throw new Error(result.error ?? '视频解析失败');
        this.opts.log('info', '收到视频 → ' + result.path);
        if (result.imagePath !== undefined && result.timeline !== undefined) {
            const admitted = await this.admitImage(cwd, result.imagePath, 'storyboard.png');
            for (const block of admitted.blocks)
                blocks.push(block);
            if (admitted.part !== undefined)
                parts.push(admitted.part);
            notes.push('[视频: ' + result.path + ']');
            notes.push('[图片: ' + result.imagePath + ']（视频分镜，时间轴：' + result.timeline.map(item => '#' + String(item.index) + ' ' + item.label).join('  ') + '）');
        }
        else {
            notes.push('[视频: ' + result.path + ']（没有抽帧' + (result.error === undefined ? '' : '：' + result.error) + '）');
        }
    }
    /** 记住本会话最近出现的视频（观察层用它，触发时即使这条消息不带视频也能补解析）。 */
    rememberRecentVideo(chatKey, fileRef) {
        if (fileRef === '')
            return;
        const now = Date.now();
        const list = (this.recentVideos.get(chatKey) ?? []).filter(item => now - item.at <= (this.opts.config.mediaContextMinutes || 15) * 60_000);
        if (list.some(item => item.fileRef === fileRef))
            return;
        list.push({ fileRef, at: now });
        this.recentVideos.set(chatKey, list.slice(-RECENT_VIDEO_MAX));
    }
    /**
     * 触发消息自己不带视频、但本会话最近 10 分钟有人发过 → 顺手解析那个视频。
     * 否则「发完视频再问一句」这种最常见的情况，模型只看得到 [视频(12秒)]，等于没看过画面。
     */
    async parseRecentVideo(chat, cwd, inbox, notes, blocks, parts) {
        if (!this.opts.config.biliStoryboard)
            return;
        const now = Date.now();
        const list = (this.recentVideos.get(chat.ref.key) ?? []).filter(item => now - item.at <= (this.opts.config.mediaContextMinutes || 15) * 60_000);
        this.recentVideos.set(chat.ref.key, list);
        const latest = list[list.length - 1];
        if (latest === undefined)
            return;
        // 同一个视频只解析一次：否则「发过视频之后的每条 @ 消息」都会重新下载+抽帧
        const cacheKey = chat.ref.key + '|' + latest.fileRef;
        if (this.parsedVideos.has(cacheKey))
            return;
        this.parsedVideos.add(cacheKey);
        if (this.parsedVideos.size > 200) {
            const first = this.parsedVideos.values().next().value;
            if (first !== undefined)
                this.parsedVideos.delete(first);
        }
        this.opts.log('info', '触发消息不带视频，补解析最近的视频: ' + chat.ref.key);
        try {
            await this.parseVideoFile(latest.fileRef, cwd, inbox, notes, blocks, parts);
            notes.push('（上面这个视频是群里最近发的，不是本条消息附带的）');
        }
        catch (error) {
            this.debugLog(cwd, '最近视频补解析失败: ' + describe(error));
            notes.push('[视频]（群里最近发过一段视频，解析失败：' + describe(error) + '）');
        }
    }
    async resolveInboundMedia(msg, chat) {
        const media = segmentsOf(msg.message).filter(seg => seg.type === 'image' || seg.type === 'mface' || seg.type === 'file' || seg.type === 'video' || seg.type === 'record');
        // 引用回复：被引用的那条消息里的图/文件不在当前 segments 里，用 get_msg 取回来
        const replySeg = segmentsOf(msg.message).find(seg => seg.type === 'reply');
        const replyId = replySeg === undefined ? '' : String(replySeg.data?.id ?? '');
        if (replyId !== '') {
            try {
                const quoted = await this.opts.conn.call('get_msg', { message_id: replyId });
                const quotedMedia = segmentsOf(quoted?.message).filter(seg => seg.type === 'image' || seg.type === 'file' || seg.type === 'video');
                if (quotedMedia.length > 0) {
                    media.push(...quotedMedia);
                    this.debugLog(undefined, '引用消息带媒体 n=' + quotedMedia.length);
                }
            }
            catch (error) {
                this.debugLog(undefined, 'get_msg 失败: ' + describe(error));
            }
        }
        const blocks = [];
        const parts = [];
        if (media.length === 0)
            return { notes: [], blocks, parts, images: [] };
        let cwd = chat.cwd;
        if (cwd === undefined) {
            cwd = await this.cwdFor(chat.ref);
            chat.cwd = cwd;
        }
        const inbox = await ensureInbox(cwd);
        this.debugLog(cwd, '收到媒体 segments=' + media.length);
        const notes = [];
        const imagePaths = [];
        for (const seg of media) {
            const data = (seg.data ?? {});
            const fileRef = String(data.file ?? '');
            try {
                if (seg.type === 'mface') {
                    notes.push('[表情包]（群友的情绪表达：只用来判断情绪/语气，不要描述画面）');
                    continue;
                }
                if (seg.type === 'image') {
                    const info = await this.opts.conn.call('get_image', { file: fileRef });
                    const url = info?.url;
                    if (url === undefined || url === '')
                        throw new Error('get_image 没有返回 url');
                    // NapCat 的图片链接是带 rkey 的临时地址：先试 get_image 的 url，再试消息段自带的 url；
                    // 仍失败就重新 get_image 一次（拿新 rkey）。QQ 侧返回 400/403 时基本都是 rkey 失效。
                    const segmentUrl = String(seg.data?.url ?? '');
                    const candidates = [...new Set([url, segmentUrl].filter(item => /^https?:\/\//i.test(item)))];
                    const failures = [];
                    let saved;
                    const tryDownload = async (candidate) => {
                        try {
                            saved = await downloadToFile(candidate, inbox, nameFromRef(fileRef, 'image.png'), DEFAULT_MAX_IMAGE_BYTES);
                        }
                        catch (error) {
                            failures.push(describe(error));
                        }
                    };
                    for (const candidate of candidates) {
                        await tryDownload(candidate);
                        if (saved !== undefined)
                            break;
                    }
                    if (saved === undefined) {
                        try {
                            const refreshed = await this.opts.conn.call('get_image', { file: fileRef });
                            const fresh = String(refreshed?.url ?? '');
                            if (fresh !== '' && !candidates.includes(fresh))
                                await tryDownload(fresh);
                        }
                        catch (error) {
                            failures.push('重新 get_image 失败: ' + describe(error));
                        }
                    }
                    if (saved === undefined) {
                        throw new Error('图片下载失败（通常是 QQ 图片 rkey 过期，或 NapCat/协议端拿不到在线 rkey）：' + failures.slice(-2).join('；'));
                    }
                    const summary = String(seg.data?.summary ?? '');
                    const verdict = await this.stickerOfFile(saved.path, saved.bytes, summary, inbox, false);
                    const seenCount = verdict.count;
                    // 表情包照样登记成附件（模型看得懂梗，只是提示词里只许接情绪、不许描述画面）
                    const admitted = await this.admitImage(cwd, saved.path, nameFromRef(fileRef, 'image'));
                    for (const block of admitted.blocks)
                        blocks.push(block);
                    if (admitted.part !== undefined)
                        parts.push(admitted.part);
                    const attached = admitted.blocks.length > 0;
                    // 判断交回给模型：我们只把「能观察到的事实」写清楚，不替它下结论。
                    // 群里的图可能是梗图/表情包，也可能是要你看的截图/照片——按尺寸和透明通道猜永远会猜错。
                    const plainText = segmentsOf(msg.message)
                        .filter(item => item.type === 'text')
                        .map(item => String(item.data?.text ?? ''))
                        .join('')
                        .trim();
                    const caption = plainText.replace(/\[[^\]]*\]/g, '').replace(/\s+/g, '');
                    const facts = [];
                    if (verdict.sticker)
                        facts.push('看着像表情包/梗图');
                    if (seenCount >= 2)
                        facts.push('群里重复出现过（第 ' + String(seenCount + 1) + ' 次）');
                    if (caption === '')
                        facts.push('这条只有图、没配字');
                    else
                        facts.push('配的字：' + plainText.slice(0, 60));
                    imagePaths.push(saved.path);
                    this.opts.log('info', '收到图片 → ' + saved.path + ' (' + Math.round(saved.bytes / 1024) + 'KB, 第' + String(seenCount + 1) + '次) ' + facts.join('；'));
                    notes.push('[图片: ' + saved.path + ']' + (attached ? '' : '（未登记为附件，仅路径）') +
                        '（' + facts.join('；') + '。怎么回应你自己判断：像梗图/表情包就按情绪接一句、别描述画面也别念图里的字；' +
                        '对方明显是让你看图或问图里内容，就正常看图回答）');
                }
                else if (seg.type === 'record') {
                    // QQ 语音：统一走 voiceOf（带缓存，触发判定已经识别过的这里不再重复花钱）
                    const voice = await this.voiceOf(fileRef, cwd);
                    if (voice.path === undefined) {
                        notes.push('[语音]（拿不到音频文件：' + (voice.error ?? '未知') + '）');
                    }
                    else if (voice.text.trim() !== '') {
                        notes.push('[语音: ' + voice.path + '] 转写：' + voice.text.trim());
                    }
                    else {
                        notes.push('[语音: ' + voice.path + ']（' + (voice.error === undefined ? '没识别出内容' : '识别失败：' + voice.error) + '）');
                    }
                    if (this.opts.config.voiceMirror)
                        chat.replyWithVoice = true;
                }
                else if (seg.type === 'video') {
                    await this.parseVideoFile(fileRef, cwd, inbox, notes, blocks, parts);
                }
                else {
                    // NapCat 在远端（常见于 Docker）：get_file 的 url 可能是它**本机路径**，不能 fetch。
                    // 顺序照 dsh-onebot：①私聊 get_private_file_url 的 CDN 链接 ②get_file 的 base64 ③http url
                    const isHttp = (v) => typeof v === 'string' && /^https?:\/\//i.test(v);
                    const fileName = nameFromRef(fileRef, 'file');
                    let savedPath;
                    const failures = [];
                    if (chat.ref.kind === 'private') {
                        try {
                            const direct = await this.opts.conn.call('get_private_file_url', {
                                user_id: chat.ref.id,
                                file_id: fileRef,
                            });
                            if (isHttp(direct?.url)) {
                                const saved = await downloadToFile(direct.url, inbox, fileName, DEFAULT_MAX_FILE_BYTES);
                                savedPath = saved.path;
                                this.debugLog(cwd, '文件走 get_private_file_url');
                            }
                        }
                        catch (error) {
                            failures.push('get_private_file_url: ' + describe(error));
                        }
                    }
                    if (savedPath === undefined) {
                        const info = await this.opts.conn.call('get_file', { file: fileRef });
                        if (typeof info?.base64 === 'string' && info.base64 !== '') {
                            const buffer = base64UrlToBuffer(info.base64);
                            if (buffer.byteLength > DEFAULT_MAX_FILE_BYTES)
                                throw new Error('文件超过上限');
                            savedPath = join(inbox, Date.now().toString(36) + '-' + fileName);
                            await writeFile(savedPath, buffer);
                            this.debugLog(cwd, '文件走 get_file base64');
                        }
                        else if (isHttp(info?.url)) {
                            const saved = await downloadToFile(info.url, inbox, fileName, DEFAULT_MAX_FILE_BYTES);
                            savedPath = saved.path;
                            this.debugLog(cwd, '文件走 get_file url');
                        }
                        else if (typeof info?.url === 'string' && info.url !== '') {
                            // 远端 NapCat 的本地路径：拿不到字节，给出明确原因让模型能向用户解释
                            throw new Error('NapCat 只给了它本机的路径（' + info.url + '），跨机器取不到；可在 NapCat 里开启文件直链或改用图片发送');
                        }
                    }
                    if (savedPath === undefined) {
                        throw new Error('get_file 既没有 base64 也没有可下载的 url' + (failures.length > 0 ? '（' + failures.join('；') + '）' : ''));
                    }
                    this.opts.log('info', '收到文件 → ' + savedPath);
                    notes.push('[文件: ' + savedPath + ']');
                }
            }
            catch (error) {
                const reason = describe(error);
                this.opts.log('warn', '收媒体失败（' + seg.type + '）: ' + reason);
                notes.push('[' + (seg.type === 'image' ? '图片' : seg.type === 'video' ? '视频' : '文件') + ': 下载失败（' + reason + '）]');
            }
        }
        // 本条消息自己没带视频、但群里最近发过 → 补解析（「发完视频再问一句」的场景）
        const hasVideoHere = segmentsOf(msg.message).some(seg => seg.type === 'video');
        if (!hasVideoHere) {
            try {
                const inbox = await ensureInbox(cwd);
                await this.parseRecentVideo(chat, cwd, inbox, notes, blocks, parts);
            }
            catch (error) {
                this.debugLog(cwd, '最近视频补解析异常: ' + describe(error));
            }
        }
        return { notes, blocks, parts, images: imagePaths };
    }
    // ── 会话装配 ───────────────────────────────────────────────────────────────
    /** 同一聊天并发进来时只装配一次（并发 create 会撞 write handle）。 */
    pendingChats = new Map();
    ensureChat(ref) {
        const existing = this.chats.get(ref.key);
        if (existing !== undefined)
            return Promise.resolve(existing);
        const inflight = this.pendingChats.get(ref.key);
        if (inflight !== undefined)
            return inflight;
        const job = this.createChat(ref).finally(() => { this.pendingChats.delete(ref.key); });
        this.pendingChats.set(ref.key, job);
        return job;
    }
    async createChat(ref) {
        const existing = this.chats.get(ref.key);
        if (existing !== undefined)
            return existing;
        const agents = this.opts.ctx.agents;
        const cwd = await this.cwdFor(ref);
        const suffix = this.sessionSuffixes.get(ref.key);
        // 把 cwd 编进会话 id：改过 workspacePath/开关后自然换新会话，不会 resume 到旧 cwd 的半死会话
        const needsOwnDir = ref.kind === 'group' || this.opts.config.perChatWorkspace;
        const cwdTag = needsOwnDir ? '-w' + shortHash(cwd) : '';
        let sessionId = makeSessionId(sessionIdForChat(ref.key) + cwdTag + (suffix === undefined ? '' : '-' + suffix));
        // 用户归档过这个会话 → 不解除归档（尊重你的意图），改用**确定性**后缀的新会话：
        // -r1、-r2… 逐个试，取第一个没被归档的。这样重启后还是同一个，不会每次换新。
        if (this.isArchived(String(sessionId))) {
            const base = sessionIdForChat(ref.key) + cwdTag;
            for (let n = 1; n <= 99; n += 1) {
                const candidate = makeSessionId(base + '-r' + n);
                if (this.isArchived(String(candidate)))
                    continue;
                sessionId = candidate;
                this.sessionSuffixes.set(ref.key, 'r' + n);
                this.opts.log('info', '会话已被归档，改用未归档的会话: ' + String(sessionId));
                break;
            }
        }
        // 宿主注册表里已有活着的 agent（上一轮装配失败/并发场景）→ 直接复用，
        // 否则 resume/create 会撞 "already owned by an active write handle" / "already exists"
        let handle;
        const liveAgent = agents.get?.(String(sessionId));
        if (liveAgent !== undefined) {
            this.opts.log('info', '复用已存在的 agent: ' + String(sessionId));
            handle = { agent: liveAgent, dispose: async () => undefined };
        }
        const meta = { cwd };
        if (this.opts.config.agentPreset !== '')
            meta.agentPreset = this.opts.config.agentPreset;
        const agentOptions = {};
        // 照 dsh-onebot：优先用宿主默认模型服务；插件配置里的 provider/model 覆盖它
        const defaultModel = this.opts.ctx.agentDefaultModel;
        let selection = defaultModel?.currentSelection?.();
        if (selection !== undefined) {
            agentOptions.provider = selection.provider;
            agentOptions.model = selection.model;
        }
        if (this.opts.config.provider !== '')
            agentOptions.provider = this.opts.config.provider;
        if (this.opts.config.model !== '')
            agentOptions.model = this.opts.config.model;
        if (agentOptions.provider !== undefined && agentOptions.model !== undefined) {
            selection = { provider: agentOptions.provider, model: agentOptions.model, ...(selection?.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort }) };
        }
        const selectionRef = selection === undefined ? undefined : { current: selection, assembled: undefined };
        // setup：把预设挂进 agent 的 ctx，并安装模型选择（dsh-onebot 同款）
        const presetId = this.opts.config.agentPreset.trim() === '' ? undefined : this.opts.config.agentPreset.trim();
        const presets = this.opts.ctx.agentPresets;
        if (presets?.mount === undefined)
            this.opts.log('warn', '宿主没有 agentPresets 服务（agent 可能没有工具/loop）');
        const setup = async (agentCtx) => {
            if (presets?.mount !== undefined) {
                try {
                    const mounted = await presets.mount(agentCtx, presetId);
                    this.opts.log('debug', 'agent 已挂预设: ' + String(mounted?.id ?? presetId ?? 'default'));
                }
                catch (error) {
                    this.opts.log('warn', '挂预设失败: ' + describe(error));
                }
            }
            if (selectionRef === undefined) {
                this.opts.log('warn', '没有可用模型（agentDefaultModel 缺失或未选择），这一轮可能空跑');
            }
            else {
                installSelectionCompat(agentCtx, selectionRef);
                this.opts.log('debug', 'agent 模型: ' + selectionRef.current.provider + '/' + selectionRef.current.model);
            }
        };
        if (agentOptions.model === undefined) {
            this.opts.log('warn', '没有可用的模型：在「设置 → NapCat」里填 provider/model，或先给 DSH 配一个默认模型');
        }
        let created = true;
        if (handle === undefined) {
            // 照 dsh-onebot：先用 sessionPersistence.stat 探测是否已有持久化日志，避免 create 抛错
            let exists = false;
            const persistence = this.opts.ctx.sessionPersistence;
            if (persistence?.stat !== undefined) {
                try {
                    exists = (await persistence.stat(sessionId)) !== undefined;
                }
                catch {
                    exists = false;
                }
            }
            // 冲突（同一 session 已被别的活跃写句柄占用）时：先尝试复用活着的 agent，再换确定性新后缀
            const ownedByOther = (error) => /already owned by an active write handle/i.test(describe(error));
            for (let attempt = 1; handle === undefined && attempt <= 3; attempt += 1) {
                const live = this.liveAgentFor(String(sessionId));
                if (live !== undefined) {
                    handle = { agent: live, dispose: async () => undefined };
                    created = false;
                    this.opts.log('info', '复用已存在的 agent: ' + String(sessionId));
                    break;
                }
                try {
                    if (exists) {
                        created = false;
                        handle = await agents.resume({ resumeSessionId: sessionId, agentOptions, setup });
                    }
                    else {
                        created = true;
                        handle = await agents.create({ sessionId, meta, agentOptions, setup });
                    }
                }
                catch (error) {
                    if (ownedByOther(error)) {
                        // 写持有者存在但拿不到 agent（可能刚被别的路径建好）：等一下再看一次
                        await new Promise(resolve => setTimeout(resolve, 400));
                        const late = this.liveAgentFor(String(sessionId));
                        if (late !== undefined) {
                            handle = { agent: late, dispose: async () => undefined };
                            created = false;
                            break;
                        }
                        // 仍是别人的：换一个确定性新会话，别死磕
                        const base = sessionIdForChat(ref.key) + cwdTag;
                        const next = attempt + (Number(this.sessionSuffixes.get(ref.key)?.replace(/^x/, '') ?? 0) || 0);
                        this.sessionSuffixes.set(ref.key, 'x' + next);
                        sessionId = makeSessionId(base + '-x' + next);
                        exists = false;
                        this.opts.log('warn', '会话被活跃写句柄占用，改用新会话: ' + String(sessionId));
                        continue;
                    }
                    if (exists) {
                        // 有日志但 resume 失败（格式/版本问题）→ 改 create
                        this.opts.log('warn', '预检到日志但 resume 失败，改 create: ' + describe(error));
                        exists = false;
                        continue;
                    }
                    throw error;
                }
            }
            if (handle === undefined)
                throw new Error('会话获取失败（多次重试）');
        }
        // 照 dsh-onebot：create/resume 后必须等 agent 就绪（whenIdle）再投递消息，
        // 否则 followup 落不到正在初始化的 agent 上，表现为"消息进去了但这一轮不跑"
        try {
            await handle.agent.whenIdle();
        }
        catch (error) {
            try {
                await handle.dispose();
            }
            catch {
                // 以 whenIdle 的错误为准
            }
            throw error;
        }
        // QQ 渠道没人能点"同意"：审批策略设为 never（否则每轮 turn 会被 blocked）
        try {
            const approval = this.opts.ctx.approval;
            if (approval?.setPolicy !== undefined) {
                approval.setPolicy(handle.agent, 'never');
                this.opts.log('debug', '审批策略已设为 never（QQ 会话无法交互审批）');
            }
            else {
                this.opts.log('warn', '宿主没有 approval.setPolicy（可能仍会被审批挡住）');
            }
        }
        catch (error) {
            this.opts.log('warn', '设置审批策略失败: ' + describe(error));
        }
        const state = {
            ref,
            cwd,
            agent: handle.agent,
            dispose: () => handle.dispose(),
            buffer: [],
            lastReplyId: '',
            recentReplyIds: [],
            fresh: created,
            turnStarted: false,
            retried: false,
        };
        this.chats.set(ref.key, state);
        this.bySession.set(String(handle.agent.session.id), ref.key);
        // 新会话立刻生成人设块（人物卡 + 本群关系 + 性格倾向）
        await this.buildPersona(String(handle.agent.session.id), ref.key);
        // 侧边栏工作区需要显式挂载会话（否则显示未分组）
        await this.attachToWorkspace(cwd, workspaceTitle(ref), handle.agent.session.id);
        this.opts.log('info', '会话就绪: ' + ref.key + ' → ' + String(handle.agent.session.id) + ' (cwd=' + cwd + ')');
        return state;
    }
    /**
     * 把会话挂进工作区：宿主要求 **工作区路径必须等于会话 cwd**，所以每个聊天目录本身就是
     * 一个工作区（一群一格 / 一人一格）。照 dsh-onebot：resolveByPath → create(path,title) → attachSession。
     */
    /** 该会话是否已被归档（归档门禁会把每一轮判成 blocked，所以要换新会话）。 */
    isArchived(sessionId) {
        try {
            const registry = this.opts.ctx.workspaceRegistry;
            const ids = registry?.archivedSessionIds ?? [];
            return ids.some(id => String(id) === sessionId);
        }
        catch {
            return false;
        }
    }
    /** 人物卡目录：~/.dsh/dsh-napcat/persona（放 <名字>.json 就能切）。 */
    personaDir() {
        return join(homedir(), '.dsh', 'dsh-napcat', 'persona');
    }
    /** 当前人物卡：内联 JSON > persona/<name>.json > 内置卡 > 默认卡。 */
    currentPersonaCard() {
        return loadCard({
            name: this.opts.config.personaName,
            dir: this.personaDir(),
            readFile: (file) => readFileSync(file, 'utf8'),
            exists: (file) => existsSync(file),
            join: (...parts) => join(...parts),
        });
    }
    /** 工具用：本群关系摘要（含性格倾向）。 */
    async personaDigest(chatKey) {
        return await this.mem.digest(chatKey);
    }
    /** 工具用：当前人格状态（self/mood/最近日记）。 */
    async personaState(chatKey) {
        return await this.pstate.load(chatKey, this.currentPersonaCard().name);
    }
    /** 工具用：改写 self.md（受人物卡边界约束由模型自己把握）。 */
    async personaSetSelf(chatKey, text) {
        await this.pstate.saveSelf(chatKey, this.currentPersonaCard().name, text);
    }
    /** 工具用：认识页 + 关系列表。 */
    async personaKnow(chatKey) {
        const card = this.currentPersonaCard().name;
        const memory = await this.unified.load(chatKey, card);
        const people = this.unified.entitiesOf(memory).filter((entity) => entity.type === 'person');
        const topics = this.unified.entitiesOf(memory).filter((entity) => entity.type === 'topic');
        return {
            pages: topics.map(topic => ({ title: topic.title, content: topic.content })),
            relations: people.map(person => ({ name: person.name, closeness: person.closeness, feel: person.feel })),
        };
    }
    /** 工具用：读一页认识（人物优先读统一档案）。 */
    async personaKnowRead(chatKey, title) {
        const card = this.currentPersonaCard().name;
        const memory = await this.unified.load(chatKey, card);
        const person = this.unified.personOf(memory, title);
        if (person !== undefined) {
            return [person.role, person.understanding, '熟 ' + String(Math.round(person.closeness)) + '/5' + (person.feel === '' ? '' : '，' + person.feel)].filter(part => part !== '').join('；');
        }
        const topic = this.unified.entitiesOf(memory).find(entity => entity.type === 'topic' && entity.title === title);
        return topic !== undefined && topic.type === 'topic' ? topic.content : '';
    }
    /** 工具用：写/更新一页认识（人物写 understanding，不新建第二份）。 */
    async personaKnowWrite(chatKey, title, content) {
        const card = this.currentPersonaCard().name;
        const memory = await this.unified.load(chatKey, card);
        const person = this.unified.personOf(memory, title);
        if (person !== undefined)
            await this.unified.setUnderstanding(chatKey, card, person.name, content);
        else
            await this.unified.writeTopic(chatKey, card, title, content);
    }
    /** 工具用：原文检索（群消息 / 日记 / 记忆图）。 */
    async memorySearch(chatKey, query) {
        const q = query.trim();
        if (q === '')
            return '要搜什么？';
        const card = this.currentPersonaCard().name;
        const memory = await this.unified.load(chatKey, card);
        const parts = [];
        if ((memory.summary?.text ?? '').includes(q))
            parts.push('【摘要】' + memory.summary.text);
        for (const [kind, list] of Object.entries(memory.facts)) {
            for (const fact of list) {
                if (fact.text.includes(q))
                    parts.push('【' + kind + '】' + fact.text);
            }
        }
        for (const entity of this.unified.entitiesOf(memory)) {
            const text = entity.type === 'person' ? entity.name + ' ' + entity.role + ' ' + entity.understanding + ' ' + entity.feel : entity.title + ' ' + entity.content;
            if (text.includes(q))
                parts.push('【' + (entity.type === 'person' ? '人物' : '认识') + '】' + text);
        }
        const recent = await this.mem.searchRecent(chatKey, q, 8);
        if (recent.length > 0)
            parts.push('【群消息原文】\n' + recent.join('\n'));
        const diaries = await this.pstate.searchDiaries(chatKey, card, q, 3);
        if (diaries.length > 0)
            parts.push('【日记】\n' + diaries.map(item => item.date + '：' + item.text.slice(0, 200)).join('\n'));
        return parts.length === 0 ? '没有搜到与「' + q + '」相关的内容' : parts.slice(0, 8).join('\n\n');
    }
    /** 工具用：读一段关系。 */
    async personaRelation(chatKey, name) {
        const card = this.currentPersonaCard().name;
        const memory = await this.unified.load(chatKey, card);
        const person = this.unified.personOf(memory, name);
        return person === undefined ? undefined : { closeness: person.closeness, feel: person.feel };
    }
    /** 工具用：查看/添加/取消日程。 */
    async scheduleList(chatKey) {
        const card = this.currentPersonaCard().name;
        const today = new Date().toISOString().slice(0, 10);
        const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
        const lines = [];
        for (const date of [today, tomorrow]) {
            const items = await this.pstate.loadSchedule(chatKey, card, date);
            lines.push(date + '：' + (items.length === 0 ? '（空）' : items.map(item => item.time + ' ' + item.what + (item.fired ? '（已提醒）' : '')).join('；')));
        }
        return lines.join('\n');
    }
    async scheduleAdd(chatKey, date, time, what) {
        const card = this.currentPersonaCard().name;
        const items = await this.pstate.loadSchedule(chatKey, card, date);
        items.push({ time, what, fired: false });
        await this.pstate.saveSchedule(chatKey, card, date, items);
        return '已添加日程：' + date + ' ' + time + ' ' + what;
    }
    async scheduleCancel(chatKey, date, time) {
        const card = this.currentPersonaCard().name;
        const items = await this.pstate.loadSchedule(chatKey, card, date);
        const next = items.filter(item => item.time !== time);
        await this.pstate.saveSchedule(chatKey, card, date, next);
        return '已取消 ' + date + ' ' + time + ' 的日程（剩余 ' + String(next.length) + ' 条）';
    }
    /** 工具用：写一篇日记（缺省今天）。 */
    async personaWriteDiary(chatKey, text, date) {
        await this.pstate.saveDiary(chatKey, this.currentPersonaCard().name, date ?? new Date().toISOString().slice(0, 10), text);
    }
    /** 工具用：追加一条性格倾向。 */
    async personaTrait(chatKey, text) {
        const traits = await this.mem.addTrait(chatKey, text);
        // 立刻刷新本群所有人设缓存（下一轮就生效）
        for (const [sessionId, key] of this.bySession) {
            if (key === chatKey)
                await this.buildPersona(sessionId, key);
        }
        return traits;
    }
    /** 工具用：当前人物卡（展示字段）。 */
    personaCardInfo() {
        const card = this.currentPersonaCard();
        return { name: card.name, personality: card.personality, aliases: card.aliases ?? [] };
    }
    /** 工具用：列出可用人物卡（内置 + persona 目录）。 */
    personaCards() {
        let entries = [];
        try {
            entries = readdirSync(this.personaDir());
        }
        catch {
            entries = [];
        }
        return listCards(entries);
    }
    /** 配置热更新：丢掉所有人设缓存，下一轮重建。 */
    invalidatePersona() {
        this.personaBySession.clear();
        this.personaBuiltAt.clear();
    }
    /** 生成某个会话的人设块并缓存（人物卡 → 本群关系 → 性格倾向）。 */
    async buildPersona(sessionId, chatKey) {
        try {
            const digest = await this.mem.digest(chatKey);
            this.personaBySession.set(sessionId, renderPersona(this.currentPersonaCard(), digest));
            this.personaBuiltAt.set(sessionId, Date.now());
        }
        catch (error) {
            this.opts.log('debug', '生成人设块失败: ' + describe(error));
        }
    }
    /** 缓存过期（10 分钟）就重建；在 dispatch 里调用，不阻塞 systemPrompt 的同步取值。 */
    async refreshPersonaIfStale(sessionId, chatKey) {
        const built = this.personaBuiltAt.get(sessionId) ?? 0;
        if (Date.now() - built < 10 * 60_000 && this.personaBySession.has(sessionId))
            return;
        await this.buildPersona(sessionId, chatKey);
    }
    /** systemPrompt.context 的取值函数：按 assembly 里的 sessionId 取缓存好的人设块。 */
    personaText(assembly) {
        const id = assembly?.agent?.session?.id;
        if (id === undefined)
            return '';
        return this.personaBySession.get(String(id)) ?? '';
    }
    async attachToWorkspace(cwd, title, sessionId) {
        try {
            const registry = this.opts.ctx.workspaceRegistry;
            if (registry === undefined) {
                this.opts.log('warn', '宿主没有 workspaceRegistry 服务（无法挂工作区）');
                return;
            }
            let workspace = await registry.resolveByPath?.(cwd);
            if (workspace === undefined && registry.create !== undefined) {
                workspace = await registry.create(cwd, title);
                this.opts.log('info', '已创建分组（工作区）: ' + title + ' → ' + cwd);
            }
            if (workspace?.attachSession === undefined) {
                this.opts.log('warn', '工作区对象不可挂载: ' + cwd);
                return;
            }
            await workspace.attachSession(String(sessionId));
            this.opts.log('info', '会话已挂到分组: ' + String(workspace.path ?? cwd));
        }
        catch (error) {
            this.opts.log('warn', '挂工作区失败: ' + describe(error));
        }
    }
    /**
     * 会话工作目录（决定侧边栏归到哪个工作区）。
     *
     * 修复 2026-11-05：原来 `workspacePath` 留空时直接返回 process.cwd()，
     * 导致"每个会话用独立子目录"这个开关被跳过 → 所有群共用一个目录，
     * workspaceRegistry 按目录匹配时把不同群的会话全塞进第一个群的工作区格子。
     *
     * 现在的规则：
     *   - 群聊：**永远**一个群一个子目录（共用目录是错的，工作区没法按群分开）
     *   - 私聊：按 perChatWorkspace 决定
     *   - workspacePath 留空时，以宿主 cwd 为基准目录
     */
    async cwdFor(ref) {
        const configured = this.opts.config.workspacePath.trim();
        const base = configured === '' ? process.cwd() : normalizePath(configured);
        const dir = workspaceDirFor({
            base,
            fallbackBase: process.cwd(),
            chatKey: ref.key,
            kind: ref.kind,
            perChatWorkspace: this.opts.config.perChatWorkspace,
        });
        if (dir === base)
            return base;
        try {
            await mkdir(dir, { recursive: true });
        }
        catch (error) {
            this.opts.log('warn', '创建会话目录失败，退回工作区根目录: ' + describe(error));
            return base;
        }
        return dir;
    }
    /** 按文字里的 [图片: path] 原位置插图；路径不存在/已发过则保留文字。 */
    async interleaveImageMarkers(chat, text, fallback, currentImages) {
        const content = [];
        const current = new Set(currentImages.map(path => isAbsolute(path) ? path : join(chat.cwd, path)));
        const pieces = text.split(/\[图片:\s*([^\]\n（]+)\]/g);
        let attached = 0;
        for (let index = 0; index < pieces.length; index += 1) {
            const piece = pieces[index] ?? '';
            if (index % 2 === 0) {
                if (piece !== '')
                    content.push({ type: 'text', text: piece });
                continue;
            }
            const path = isAbsolute(piece.trim()) ? piece.trim() : join(chat.cwd, piece.trim());
            if (!existsSync(path)) {
                content.push({ type: 'text', text: '[图片: ' + piece + ']' });
                continue;
            }
            const isCurrent = current.has(path);
            if (!isCurrent && this.sheetSeen.get(chat.ref.key)?.has(path) === true) {
                content.push({ type: 'text', text: '[图片: ' + piece + ']' });
                continue;
            }
            const admitted = await this.admitImage(chat.cwd, path, 'context-image');
            if (admitted.blocks.length === 0) {
                content.push({ type: 'text', text: '[图片: ' + piece + ']' });
                continue;
            }
            for (const block of admitted.blocks)
                content.push(block);
            const seen = this.sheetSeen.get(chat.ref.key) ?? new Set();
            seen.add(path);
            this.sheetSeen.set(chat.ref.key, seen);
            attached += 1;
        }
        if (attached === 0 && fallback.length > 0)
            content.push(...fallback);
        return content.length === 0 ? [{ type: 'text', text }] : content;
    }
    async dispatch(chat, text, blocks = [], parts = [], kind = 'reply', currentImages = []) {
        this.debugLog(chat.cwd, 'dispatch 进入 ref=' + chat.ref.key + ' text=' + text.length + '字 blocks=' + blocks.length + ' parts=' + parts.length);
        void this.refreshPersonaIfStale(String(chat.agent.session.id), chat.ref.key);
        // 本轮还在跑：按 queueMode 决定「攒着」还是「插队」
        //   merge  —— 攒到 turn/end 合并成一条再投（对 DSH 最友好，不会把会话塞成一堆碎片）
        //   insert —— 立刻追加进当前轮（DSH 的 followup 支持 turn 中途追加，模型下一步就能看到）
        //   hybrid —— 默认攒着，但当前轮已经跑太久（默认 20s）就插队，别让群友干等
        if (chat.busy === true) {
            if (kind === 'proactive') {
                this.pendingProactive.delete(chat.ref.key);
                this.proactiveStartedAt.delete(chat.ref.key);
                this.opts.log('debug', '本轮忙，跳过这次主动发言: ' + chat.ref.key);
                return;
            }
            const mode = this.opts.config.queueMode;
            const runningMs = chat.busySince !== undefined ? Date.now() - chat.busySince : 0;
            const interrupt = shouldInterrupt(mode, runningMs, this.opts.config.interruptAfterMs);
            if (!interrupt) {
                this.queueDispatch(chat, { at: Date.now(), text, blocks, parts, kind });
                return;
            }
            // 插队：把已攒的消息并进来（顺序不乱、内容不丢），然后照常 followup。
            // busy/busySince 保持原值——当前轮还在跑，计时不能被这条重置。
            const merged = mergeQueued([...(chat.queued ?? []), { at: Date.now(), text, blocks, parts, kind }]);
            chat.queued = [];
            text = merged.text;
            blocks = merged.blocks;
            parts = merged.parts;
            this.opts.log('info', '插队投递（本轮已跑 ' + Math.round(runningMs / 1000) + 's，' + mode + ' 模式）: ' + chat.ref.key);
        }
        chat.buffer = [];
        chat.lastText = text;
        // 每次投递前重新断言「免审批」：用户在 GUI 换过权限档位也能继续工作
        try {
            const approval = this.opts.ctx.approval;
            approval?.setPolicy?.(chat.agent, 'never');
        }
        catch {
            // 尽力而为；失败时后续仍会按原策略走
        }
        if (chat.titleSet !== true) {
            chat.titleSet = true;
            try {
                const titles = this.opts.ctx.sessionTitle;
                const named = titles?.rename?.(chat.agent.session, titleFrom(text));
                this.opts.log('debug', '会话标题: ' + String(named?.title ?? titleFrom(text)));
            }
            catch (error) {
                this.opts.log('debug', '设置会话标题失败: ' + describe(error));
            }
        }
        if (parts.length > 0)
            this.debugLog(chat.cwd, '图片消息 blocks=' + blocks.length + ' parts=' + parts.length);
        chat.busy = true;
        chat.busySince = Date.now();
        let pending;
        try {
            pending = chat.agent.followup(createUserMessage({
                content: text.includes('[图片:') ? await this.interleaveImageMarkers(chat, text, blocks, currentImages) : [{ type: 'text', text }, ...blocks],
                source: { kind: 'plugin:dsh-napcat' },
            }));
            chat.busy = true;
            chat.busySince = Date.now();
            chat.appendRetries = 0;
            this.stats.dispatched += 1;
            if (kind === 'proactive')
                this.stats.proactiveTurns += 1;
            else
                this.stats.replyTurns += 1;
            this.opts.log('info', '已投递到模型: ' + chat.ref.key + ' (' + text.length + ' 字)');
        }
        catch (error) {
            chat.busy = false;
            chat.busySince = undefined;
            const reason = describe(error);
            if (isAppendCollision(reason)) {
                // 上一条 append 还在发布：攒回去延迟重投，**不重置会话**
                this.retryAppend(chat, { at: Date.now(), text, blocks, parts, kind }, reason);
                return;
            }
            this.opts.log('warn', '投递失败: ' + reason);
            void this.recoverChat(chat, error);
            return;
        }
        // followup 可能是异步的（会话被归档/删除、agent 已释放时会 reject）——必须接住，否则消息静默丢失
        if (pending !== null && typeof pending === 'object' && typeof pending.then === 'function') {
            void pending.catch((error) => {
                chat.busy = false;
                chat.busySince = undefined;
                const reason = describe(error);
                if (isAppendCollision(reason)) {
                    this.retryAppend(chat, { at: Date.now(), text, blocks, parts, kind }, reason);
                    return;
                }
                this.opts.log('warn', '投递被拒: ' + reason);
                void this.recoverChat(chat, error);
            });
        }
        chat.dispatchedAt = Date.now();
        // 新建的会话一般不会失效；只有 resume 回来的旧会话（可能已归档）才需要看门狗
        if (chat.fresh !== true)
            this.armWatchdog(chat, text);
    }
    /**
     * append 冲突后的延迟重投（指数退避 400ms→4s，最多 6 次）。
     * 只把消息攒回队列，不碰会话状态；把 busy 清掉，让重投时能正常走 dispatch。
     */
    retryAppend(chat, item, reason) {
        const attempts = chat.appendRetries ?? 0;
        if (attempts >= 6) {
            this.opts.log('warn', 'append 冲突重试 6 次仍失败，放弃这条并保留会话: ' + chat.ref.key + '（' + reason + '）');
            chat.appendRetries = 0;
            return;
        }
        chat.appendRetries = attempts + 1;
        chat.queued = pushQueued(chat.queued ?? [], item);
        const delay = Math.min(400 * 2 ** attempts, 4000);
        this.opts.log('debug', 'append 冲突，' + delay + 'ms 后重投（第 ' + (attempts + 1) + ' 次）: ' + chat.ref.key);
        if (chat.appendTimer !== undefined)
            clearTimeout(chat.appendTimer);
        chat.appendTimer = setTimeout(() => {
            chat.appendTimer = undefined;
            if (chat.busy === true)
                return; // 有别的轮在跑，等它 turn/end 时再 flush
            this.flushQueued(chat);
        }, delay);
    }
    /** busy 期间把一条投递攒起来（同一段文本只留一次）。 */
    queueDispatch(chat, item) {
        // 兜底：busy 卡太久（turn/end 丢了）就强制解除，别让后续消息永远排队
        if (chat.busy === true && (chat.busySince ?? 0) > 0 && Date.now() - (chat.busySince ?? 0) > BUSY_MAX_MS) {
            this.opts.log('warn', 'busy 超过 ' + Math.round(BUSY_MAX_MS / 60000) + ' 分钟还没 turn/end，强制解除: ' + chat.ref.key);
            chat.busy = false;
            chat.busySince = undefined;
        }
        if (chat.busy !== true) {
            // 刚被强制解除（或本来就没忙）：把积压的和这条一起立刻投掉
            const merged = mergeQueued([...(chat.queued ?? []), item]);
            chat.queued = [];
            this.opts.log('info', '忙标记已解除，立即合并投递: ' + chat.ref.key);
            this.dispatch(chat, merged.text, merged.blocks, merged.parts, item.kind);
            return;
        }
        const list = pushQueued(chat.queued ?? [], item);
        if (list === chat.queued)
            return;
        chat.queued = list;
        this.opts.log('info', '本轮还在跑，先攒着（第 ' + list.length + ' 条）: ' + chat.ref.key);
    }
    /** turn/end 后把攒下的消息合并成一条投递（最多 MERGE_MAX_ITEMS 条）。 */
    flushQueued(chat) {
        const list = chat.queued ?? [];
        chat.queued = [];
        if (list.length === 0)
            return;
        if (chat.busy === true) {
            // 防御：还在忙就放回去，等下一次 turn/end
            chat.queued = list;
            return;
        }
        if (chat.appendTimer !== undefined) {
            // 已经排了「append 冲突」重投：交给那个定时器，避免在这里再撞一次
            chat.queued = list;
            return;
        }
        const { text, blocks, parts } = mergeQueued(list);
        this.opts.log('info', '合并投递 ' + list.length + ' 条 → 1 条: ' + chat.ref.key + '（' + text.length + ' 字）');
        this.dispatch(chat, text, blocks, parts, 'reply');
    }
    /**
     * 投递后等 turn/start。**两轮**才判定会话失效：
     *   第 1 轮超时 → 只记日志、再等一轮（云端模型排队/慢启动很常见，10s 就判死会误杀活会话）；
     *   第 2 轮仍没动静 → 才认为会话已归档/失效，换新会话重投。
     */
    armWatchdog(chat, text) {
        this.armWatchdogRound(chat, text, 1);
    }
    armWatchdogRound(chat, text, round) {
        if (chat.startTimer !== undefined)
            clearTimeout(chat.startTimer);
        if (round === 1)
            chat.turnStarted = false;
        const waitMs = Math.max(5, this.opts.config.sessionStartTimeoutSeconds) * 1000 * round;
        chat.startTimer = setTimeout(() => {
            chat.startTimer = undefined;
            if (this.stopped)
                return;
            const alive = chat.turnStarted === true || (chat.lastEventAt ?? 0) > (chat.dispatchedAt ?? 0);
            if (alive)
                return;
            if (round === 1) {
                this.opts.log('warn', '会话启动偏慢（' + Math.round(waitMs / 1000) + ' 秒没动静），再等一轮: ' + chat.ref.key);
                this.armWatchdogRound(chat, text, 2);
                return;
            }
            this.opts.log('warn', '会话没有开始执行（可能已归档或失效），换新会话重投: ' + chat.ref.key);
            void this.recoverAndRetry(chat, text);
        }, waitMs);
    }
    /** 会话失效后：重建会话并把这条消息再投一次（每条消息只重试一次）。 */
    async recoverAndRetry(chat, text) {
        const ref = chat.ref;
        chat.busy = false;
        // 第一反应不是换会话（换会话=上下文丢失）：先在同一会话重投一次
        if (chat.retriedAgain !== true) {
            chat.retriedAgain = true;
            this.opts.log('warn', '会话没开始执行，先在同一会话重投一次（不换新会话）: ' + ref.key);
            this.dispatch(chat, text);
            return;
        }
        if (chat.retried === true) {
            await this.sendText(chat, '⚠️ 会话没有响应，已换新会话仍失败，请稍后再试', { record: false });
            return;
        }
        // 先静默重置，不立刻给群友发"消息没送进模型"；只有重投再失败才告知
        await this.recoverChat(chat, new Error('会话没有开始执行'), false);
        try {
            const fresh = await this.ensureChat(ref);
            fresh.retried = true;
            this.dispatch(fresh, text);
        }
        catch (error) {
            this.opts.log('warn', '重建会话失败: ' + describe(error));
            await this.sendText(chat, '⚠️ 消息没送进模型：' + describe(error) + '\n（已重置会话，再发一条会重新建）', { record: false });
        }
    }
    /** 投递失败（归档/删除/agent 释放）：丢掉旧会话状态，下次消息重新建会话，并告知用户。 */
    async recoverChat(chat, error, notify = true) {
        chat.busy = false;
        chat.busySince = undefined;
        chat.appendRetries = 0;
        if (chat.appendTimer !== undefined) {
            clearTimeout(chat.appendTimer);
            chat.appendTimer = undefined;
        }
        if ((chat.queued ?? []).length > 0) {
            this.opts.log('warn', '会话重置，丢弃 ' + String((chat.queued ?? []).length) + ' 条待投递消息: ' + chat.ref.key);
            chat.queued = [];
        }
        if (chat.startTimer !== undefined) {
            clearTimeout(chat.startTimer);
            chat.startTimer = undefined;
        }
        // 换一个会话 id：否则 create 会撞上归档/失效的旧 id，又 resume 回那个死会话
        this.sessionSuffixes.set(chat.ref.key, Date.now().toString(36));
        this.chats.delete(chat.ref.key);
        for (const [sid, key] of [...this.bySession]) {
            if (key === chat.ref.key)
                this.bySession.delete(sid);
        }
        try {
            await chat.dispose();
        }
        catch {
            // agent 可能已被宿主释放，忽略
        }
        if (notify)
            await this.sendText(chat, '⚠️ 消息没送进模型：' + describe(error) + '\n（会话状态已重置，再发一条会重新建会话）', { record: false });
    }
    // ── 出站 ───────────────────────────────────────────────────────────────────
    onSessionEvent(session, event) {
        // 归档会话的输出：只收集，不投递给 QQ
        const collector = this.archiveCollectors.get(String(session.id));
        if (collector !== undefined) {
            if (event.type === 'assistant/message') {
                const collected = messageText(event.data.message);
                if (collected.trim() !== '')
                    collector.buffer.push(collected.trim());
                return;
            }
            if (event.type === 'turn/end') {
                const text = collector.buffer.join('\n').trim();
                clearTimeout(collector.timer);
                this.archiveCollectors.delete(String(session.id));
                collector.resolve(text);
                return;
            }
            return;
        }
        if (this.stopped)
            return;
        const key = this.bySession.get(String(session.id));
        if (key === undefined) {
            if (String(session.id).includes('napcat'))
                this.opts.log('debug', '事件找不到会话映射: ' + String(session.id) + ' type=' + String(event.type));
            return;
        }
        this.opts.log('debug', '出站事件: ' + String(event.type) + ' ← ' + key);
        const chat = this.chats.get(key);
        if (chat === undefined)
            return;
        // 任何事件都说明这一轮在跑（turn/start 未必总能收到）
        chat.lastEventAt = Date.now();
        if (event.type === 'turn/start') {
            chat.busy = true;
            chat.busySince = Date.now();
            // 这一轮确实起来了：清掉「重试过」的标记，下次超时还能再走一遍自愈
            chat.retriedAgain = false;
            chat.retried = false;
            chat.buffer = [];
            return;
        }
        if (event.type === 'assistant/message') {
            const text = messageText(event.data.message);
            this.opts.log('debug', '助手文本长度: ' + text.length);
            if (text.trim() !== '')
                chat.buffer.push(text.trim());
            return;
        }
        // 兼容宿主 0.2.1-rc.2 ~ rc.5：rc.5 起 session 事件联合类型里没有 'assistant/attempt'，
        // 用 string 比较，运行时按事件类型字符串判断（两版都安全）。
        const eventType = event.type;
        if (eventType === 'assistant/attempt') {
            const stream = event.data.stream;
            const raw = JSON.stringify(stream ?? {});
            // 图片预算超限是这个插件最常见的"整轮失败"来源：上下文里带的图片太多，
            // 宿主要求剔除最旧的一批后重试。这里单独辨识，避免只留一行看不出原因的 warn。
            if (raw.includes('IMAGE_OFFLOAD_REQUIRED')) {
                const need = /"offloadImages"\s*:\s*(\d+)/.exec(raw)?.[1];
                this.opts.log('warn', '本轮因图片预算超限失败（路由图片数量超限' + (need ? '，需剔除最旧 ' + need + ' 张' : '') +
                    '）→ 该轮无回复；建议减少随消息附带的图片或在设置里调低图片保留数');
                return;
            }
            this.opts.log('warn', '一次模型尝试未提交（无正式回复）: ' + raw.slice(0, 400));
            return;
        }
        if (event.type === 'turn/end') {
            chat.busy = false;
            chat.busySince = undefined;
            this.opts.log('debug', 'turn/end 原因: ' + JSON.stringify(event.data.reason ?? {}).slice(0, 400));
            const reason = event.data.reason;
            let text = chat.buffer.join('\n').trim();
            chat.buffer = [];
            // 主动发言：拦截 __SKIP__，并记录发言/跳过
            if (this.pendingProactive.delete(key)) {
                const state = this.proactiveStates.get(key) ?? newChatState();
                const now = Date.now();
                this.proactiveStartedAt.delete(key);
                if (text === '' || /__SKIP__/i.test(text)) {
                    state.skipStreak += 1;
                    state.lastSkipAt = now;
                    state.lastConsiderAt = now;
                    this.proactiveStates.set(key, state);
                    this.stats.proactiveSkipped += 1;
                    this.opts.log('info', '主动发言跳过（模型认为没必要）: ' + key + ' skipStreak=' + state.skipStreak);
                    if (text === '' && reason.kind === 'error') {
                        this.opts.log('debug', '主动发言轮次出错（忽略）: ' + reason.error.message);
                    }
                    this.flushQueued(chat);
                    return;
                }
                state.skipStreak = 0;
                state.lastSkipAt = undefined;
                state.lastSpokeAt = now;
                state.sentAt = pruneSentAt([...state.sentAt, now], now);
                state.lastConsiderAt = now;
                this.proactiveStates.set(key, state);
                this.stats.proactiveSent += 1;
                const sentStat = this.chatStats.get(chat.ref.key) ?? { group: 0, priv: 0, sent: 0, eval: 0, proactiveSent: 0, lastAt: 0 };
                sentStat.proactiveSent += 1;
                this.chatStats.set(chat.ref.key, sentStat);
                this.opts.log('info', '主动发言已发出: ' + key + '（本小时第 ' + state.sentAt.length + ' 条）');
            }
            if (text !== '') {
                // 旧格式 <归档> 块兜底剥离（真正的归档已改独立轮，这里只是防止漏给群友）
                const cleaned = this.stripArchiveBlock(text);
                if (cleaned !== '')
                    void this.sendText(chat, cleaned);
            }
            else if (reason.kind === 'error') {
                void this.sendText(chat, '⚠️ 本轮出错：' + reason.error.message);
                // 会话存储文件被外部删掉时会 ENOENT：丢状态 + 换新 id，下一条消息自然新建日志
                if (/ENOENT|no such file/i.test(reason.error.message)) {
                    this.opts.log('warn', '会话存储文件丢失，丢弃会话状态并用新会话重投: ' + chat.ref.key);
                    const text = chat.lastText;
                    if (text !== undefined && text !== '')
                        void this.recoverAndRetry(chat, text);
                    else
                        void this.recoverChat(chat, reason.error, false);
                }
            }
            this.flushQueued(chat);
            return;
        }
    }
    /**
     * 探测本群机器人是否被禁言（群聊）。
     * 来源：get_group_member_info 的 shut_up_timestamp（秒）+ get_group_info 的 group_all_shut（全员禁言）。
     * 返回解禁时间戳（毫秒）：未禁言 = 0；查不到 = undefined（此时不做任何暂停）。
     */
    async probeMute(ref) {
        if (ref.kind !== 'group')
            return undefined;
        const selfId = await this.selfQq();
        if (selfId === '')
            return undefined;
        try {
            const member = await this.opts.conn.call('get_group_member_info', {
                group_id: ref.id,
                user_id: selfId,
                no_cache: true,
            });
            const until = Number(member?.shut_up_timestamp ?? 0);
            if (Number.isFinite(until) && until * 1000 > Date.now())
                return until * 1000;
        }
        catch {
            // 查不到成员信息就继续看全员禁言
        }
        try {
            const info = await this.opts.conn.call('get_group_info', { group_id: ref.id, no_cache: true });
            if (Number(info?.group_all_shut ?? 0) > 0)
                return Date.now() + 15 * 60_000;
        }
        catch {
            // 忽略
        }
        return 0;
    }
    /** 机器人自己的 QQ：配置优先，未配置时用 get_login_info 取一次并缓存。 */
    async selfQq() {
        const configured = this.opts.config.botQQ.trim();
        if (configured !== '')
            return configured;
        if (this.selfQqCache !== '')
            return this.selfQqCache;
        try {
            const info = await this.opts.conn.call('get_login_info');
            const id = String(info?.user_id ?? '').trim();
            if (id !== '')
                this.selfQqCache = id;
            return id;
        }
        catch {
            return '';
        }
    }
    /** 出站发送：小黄脸嵌在文字里（同一条消息），图片/表情包单独发。 */
    /** 让模型说一句幽默的拒绝（一次性会话，只让它说话、不执行）。 */
    async humorousRefusal(ref, hit) {
        try {
            const cwd = await this.cwdFor(ref);
            const handle = await this.openArchiveAgent(cwd, ref.key, 'napcat-refuse-');
            if (handle === undefined)
                return '';
            const sessionId = String(handle.agent.session.id);
            const prompt = buildRefusalPrompt(hit, this.opts.config.dangerReplyPrompt);
            const text = await this.collectArchiveOutput(sessionId, async () => {
                await handle.agent.followup(createUserMessage({
                    content: [{ type: 'text', text: prompt }],
                    source: { kind: 'plugin:dsh-napcat' },
                }));
            }, 20_000);
            return cleanRefusal(text, 60);
        }
        catch (error) {
            this.opts.log('debug', '生成幽默拒绝失败: ' + describe(error));
            return '';
        }
    }
    /** 拒绝危险请求时回一句（每会话 10 分钟最多一次，避免刷屏）。 */
    async replyDanger(ref, hit) {
        const now = Date.now();
        const last = this.dangerNoticeAt.get(ref.key) ?? 0;
        if (now - last < 10 * 60_000)
            return;
        this.dangerNoticeAt.set(ref.key, now);
        // 只说模型给的那句；拿不到就静默（不留固定文案）
        const text = await this.humorousRefusal(ref, hit);
        if (text.trim() === '') {
            this.opts.log('debug', '没能生成拒绝文案，本条静默: ' + ref.key);
            return;
        }
        try {
            const params = ref.kind === 'group' ? { group_id: ref.id, message: text } : { user_id: ref.id, message: text };
            await this.opts.conn.call('send_msg', params);
        }
        catch (error) {
            this.opts.log('debug', '发送拒绝提示失败: ' + describe(error));
        }
    }
    /**
     * 发一条文本到 QQ，并把它记进 recent 缓冲（模型下一轮才知道自己上一条说了什么）。
     * @param options.record=false 用于系统提示（如「⚠️ 消息没送进模型」）——这类话不是角色发言，
     *        记进历史只会污染上下文（实测会出现在 recent.jsonl 里当成人设台词）。
     */
    async sendText(chat, text, options = {}) {
        // 两个独立开关：每次都发 / 只在对方发语音时发
        const wantVoice = this.opts.config.voiceEnabled && text.trim() !== ''
            && (this.opts.config.voiceAlways || (this.opts.config.voiceMirror && chat.replyWithVoice === true));
        chat.replyWithVoice = false;
        // 只发语音：先发语音，成功就不再发文字；失败继续往下发文字
        if (wantVoice && this.opts.config.voiceReplaceText) {
            try {
                if (await this.sendVoiceText(chat, text)) {
                    this.stats.sent += 1;
                    this.bumpChatSent(chat.ref.key);
                    this.stats.lastSelfSpokeAt = Date.now();
                    return;
                }
            }
            catch (error) {
                this.opts.log('debug', '只发语音失败，退回文字: ' + describe(error));
            }
        }
        // 群禁言期间直接不发（QQ 会拒，还白烧一轮模型）
        const mutedUntil = this.mutedUntil.get(chat.ref.key) ?? 0;
        if (mutedUntil > Date.now()) {
            this.opts.log('info', '本群禁言中，暂停发送: ' + chat.ref.key + '（解禁 ' + new Date(mutedUntil).toLocaleTimeString('zh-CN') + '）');
            return;
        }
        const plan = await this.planOutbound(chat, text);
        const groups = splitSegments(plan.segments, this.opts.config.splitMaxChars);
        const interval = this.opts.config.sendIntervalMs;
        for (let index = 0; index < groups.length; index += 1) {
            const parts = groups[index] ?? [];
            const message = [];
            if (index === 0 && this.opts.config.replyAsQuote && chat.lastReplyId !== '') {
                message.push({ type: 'reply', data: { id: chat.lastReplyId } });
            }
            for (const part of parts) {
                message.push(part.kind === 'text' ? { type: 'text', data: { text: part.text } } : { type: 'face', data: { id: part.id } });
            }
            if (message.length === 0)
                continue;
            const ok = await this.sendSegments(chat, message);
            if (!ok)
                return;
            this.stats.sent += 1;
            this.bumpChatSent(chat.ref.key);
            this.stats.lastSelfSpokeAt = Date.now();
            this.opts.log('info', '已发送到 QQ: ' + chat.ref.key + '（' + parts.length + ' 段）');
            if (interval > 0 && index < groups.length - 1) {
                await new Promise(resolve => setTimeout(resolve, interval));
            }
        }
        // 记录自己说的话（否则 recent 缓冲里只有群友消息，模型看不到上一条自己回了什么）
        if (options.record !== false && this.opts.config.memoryEnabled && text.trim() !== '') {
            try {
                const nick = this.currentPersonaCard().name;
                await this.mem.appendRecent(chat.ref.key, { nick, text: text.trim(), at: Date.now() });
            }
            catch (error) {
                this.opts.log('debug', '记录自己的发言失败: ' + describe(error));
            }
        }
        // 图片/表情包单独发（每张一条），图自己会说话
        for (const file of plan.images) {
            await this.sendImagePath(chat, file);
        }
        // 记录这轮带没带表情（供下轮注入做频率提示）
        this.noteReplyMemeState(chat.ref.key, plan.images.length > 0 || plan.segments.some(part => part.kind === 'face'));
        // 文字已经发出：非「只发语音」模式下，语音作为额外一条追加
        if (wantVoice && !this.opts.config.voiceReplaceText) {
            void this.sendVoiceText(chat, text).catch(error => { this.opts.log('debug', '语音回复失败: ' + describe(error)); });
        }
    }
    /**
     * 设置页「发一条测试语音」用：给指定会话（或最近有对话的会话）发一条语音。
     */
    async testVoice(input = {}) {
        const text = (input.text ?? '').trim() === '' ? '你好，我是小灯，这是一条语音测试。' : String(input.text).trim();
        let target = (input.chatId ?? '').trim() !== '' ? String(input.chatId).trim() : this.opts.config.voiceTestChatId.trim();
        if (target === '') {
            for (const key of this.chats.keys())
                target = key;
        }
        if (target === '')
            return { ok: false, error: '还没有任何 QQ 会话，先在群里 @ 我一次，或在「测试目标会话」里填 private:QQ号 / group:群号' };
        const match = /^(private|group):(.+)$/.exec(target);
        if (match === null)
            return { ok: false, error: '会话格式要写成 private:QQ号 或 group:群号（当前：' + target + '）' };
        const tts = this.opts.ctx.get?.('dshTts');
        const synthesize = tts?.synthesize;
        if (synthesize === undefined)
            return { ok: false, error: '没有安装 dsh-tts（语音合成插件）' };
        try {
            const made = await synthesize(text, { voice: this.opts.config.voiceTtsVoice });
            const { readFile } = await import('node:fs/promises');
            const buffer = await readFile(made.path);
            const kind = match[1] === 'group' ? 'group' : 'private';
            const id = match[2] ?? '';
            await this.opts.conn.call('send_msg', kind === 'group'
                ? { group_id: id, message: [{ type: 'record', data: { file: 'base64://' + buffer.toString('base64') } }] }
                : { user_id: id, message: [{ type: 'record', data: { file: 'base64://' + buffer.toString('base64') } }] });
            this.opts.log('info', '测试语音已发送 → ' + target + '（' + Math.round(buffer.length / 1024) + 'KB）');
            return { ok: true, chat: target, bytes: buffer.length };
        }
        catch (error) {
            return { ok: false, error: error instanceof Error ? error.message : String(error) };
        }
    }
    /** 用语音回一句话：合成 → record 段。失败只记日志（文字已经发出去了）。 */
    async sendVoiceText(chat, text) {
        const tts = this.opts.ctx.get?.('dshTts');
        const synthesize = tts?.synthesize;
        if (synthesize === undefined) {
            this.opts.log('warn', '发语音失败：没有安装 dsh-tts');
            return false;
        }
        // 长度交给 dsh-tts（它按自己的 maxChars 截断），这里不再二次截断，保证和浏览器播放的是同一段文本
        const made = await synthesize(text, { voice: this.opts.config.voiceTtsVoice });
        const { readFile } = await import('node:fs/promises');
        const buffer = await readFile(made.path);
        const ok = await this.sendSegments(chat, [{ type: 'record', data: { file: 'base64://' + buffer.toString('base64') } }]);
        if (ok)
            this.opts.log('info', '已发送语音到 ' + chat.ref.key + '（' + Math.round(buffer.length / 1024) + 'KB）');
        return ok;
    }
    /**
     * 出站预处理：把回复里的标记解析成「文字段 + 原生表情段」和「待发图片」。
     *   [图片:<路径>] / ![alt](<路径>)  → 收集为图片，解析后单独发
     *   [表情:<描述>]                   → 图库有图就当图片发；没图就换成 QQ 原生表情，**就地嵌进文字流**
     */
    async planOutbound(chat, text) {
        const images = [];
        const pushFile = (rawPath) => {
            const cleaned = rawPath.trim().replace(/^<|>$/g, '');
            if (cleaned === '')
                return;
            const baseDir = chat.cwd ?? normalizePath(this.opts.config.workspacePath) ?? process.cwd();
            const absolute = /^([A-Za-z]:[\\/]|\/)/.test(cleaned) ? cleaned : join(baseDir, cleaned);
            if (!existsSync(absolute)) {
                this.opts.log('warn', '要发送的图片不存在，已跳过: ' + cleaned);
                return;
            }
            if (!images.includes(absolute))
                images.push(absolute);
        };
        // 1) 先把图片标记摘掉（它们不进文字流）
        let body = text
            .replace(/\[图片:([^\]]+)\]/g, (_match, raw) => {
            for (const part of raw.split(/[,，]/))
                pushFile(part);
            return '';
        })
            .replace(/!\[[^\]]*\]\(([^)\s]+)\)/g, (_match, raw) => {
            pushFile(raw);
            return '';
        });
        // 2) 再按 [表情:…] 切分文字流，小黄脸就地插进去
        const segments = [];
        const pattern = /\[表情:\s*([^\]]*)\]/g;
        let last = 0;
        let match;
        while ((match = pattern.exec(body)) !== null) {
            const before = body.slice(last, match.index);
            if (before !== '')
                segments.push({ kind: 'text', text: before });
            last = match.index + match[0].length;
            const query = (match[1] ?? '').trim();
            let resolved = false;
            if (this.opts.config.memeEnabled && query !== '') {
                const hit = await this.resolveMeme(query);
                if (hit !== undefined) {
                    pushFile(hit);
                    resolved = true;
                }
            }
            if (!resolved && this.opts.config.faceFallback) {
                const faceId = faceFor(query, this.recentFaceIds);
                if (faceId !== undefined) {
                    segments.push({ kind: 'face', id: faceId });
                    this.noteFaceSent(faceId);
                    resolved = true;
                }
            }
            if (!resolved && this.opts.config.faceFallback && query !== '') {
                // 连关键词都对不上：给一个轮换的"通用"表情，别让用户的 [表情:…] 白写
                const generic = faceFor('开心', this.recentFaceIds) ?? '14';
                segments.push({ kind: 'face', id: generic });
                this.noteFaceSent(generic);
                resolved = true;
                this.opts.log('info', '表情描述匹配不到，改用通用表情 face ' + generic + ': ' + query);
            }
            if (!resolved && query !== '')
                this.opts.log('info', '表情已丢弃（图库/表情都不可用）: ' + query);
        }
        const tail = body.slice(last);
        if (tail !== '')
            segments.push({ kind: 'text', text: tail });
        // 3) 规整文字段（去多余空行；纯空白段丢掉）
        const cleaned = [];
        for (const part of segments) {
            if (part.kind === 'face') {
                cleaned.push(part);
                continue;
            }
            const value = part.text.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n');
            if (value.trim() !== '')
                cleaned.push({ kind: 'text', text: value });
        }
        return { segments: trimParts(cleaned), images };
    }
    /**
     * 计算"避重集合"：默认按图库大小自适应（约一半），图库变大窗口自动变宽，
     * 不用手动调；`memeRecentLimit` 设正数则固定，设 0 则不避重。
     */
    async memeAvoidSet() {
        const configured = Math.floor(this.opts.config.memeRecentLimit);
        if (configured === 0)
            return new Set();
        let window = configured;
        if (configured < 0) {
            const total = await this.memeLib().size();
            // 一半左右最舒服：太少会重复，太多会导致可选图变少反而更差
            window = Math.min(50, Math.max(1, Math.floor(total / 2)));
        }
        return new Set(this.recentMemeFiles.slice(0, Math.max(0, window)));
    }
    /**
     * 在候选里挑一张"分数够、但不总是第一名"的图：取前 5 张随机挑一张。
     * 以前永远返回第一名 → 图库 146 张，实际只有几张在轮换。
     */
    pickDiverse(hits) {
        const top = hits[0];
        if (top === undefined)
            throw new Error('表情候选为空');
        const candidates = hits.slice(0, 5);
        const picked = candidates[Math.floor(Math.random() * candidates.length)];
        return picked ?? top;
    }
    /** 按描述从 dsh-meme 图库找图；同一张最近发过就换一张同情绪的，避免来回重复。 */
    async resolveMeme(query) {
        this.noteExpressionUsed(query);
        const library = this.memeLib();
        // 描述恰好是某张图的 caption 原文 → 锁定这张，不参与避重换图
        // （网页端按同一段描述显示的就是这张，换成别的会出现"两边不一致"；
        //   想要多样性靠注入「最近发过的表情」让模型换描述，而不是插件偷换图）
        const exact = await library.exact(query);
        if (exact !== undefined) {
            this.noteMemeSent(exact.file);
            return exact.file;
        }
        const avoid = await this.memeAvoidSet();
        const hits = await library.search(query, avoid, 12);
        // 在"分数接近的前几名"里随机挑：否则永远命中同一张，146 张只用到几张
        const fresh = hits.filter(hit => !avoid.has(hit.file));
        if (fresh.length > 0) {
            const picked = this.pickDiverse(fresh);
            this.noteMemeSent(picked.file);
            return picked.file;
        }
        // 描述匹配不上：退回"按情绪挑"（只认明确提到的情绪词，不再默认 daily）
        const guess = query.match(/开心|笑|好耶|满意|可爱|喜欢|卖萌|赞|棒/) ? 'happy'
            : query.match(/生气|怒|气死|讨厌|烦/) ? 'angry'
                : query.match(/难过|伤心|哭|委屈|求饶|唉/) ? 'sad'
                    : query.match(/无语|汗|尴尬|无奈/) ? 'sigh'
                        : query.match(/害羞|脸红|不好意思|羞/) ? 'shy'
                            : query.match(/困惑|疑问|惊讶|震惊|懵/) ? 'confused'
                                : query.match(/睡|困|晚安|累/) ? 'sleep'
                                    : undefined;
        if (guess !== undefined) {
            const fallback = await library.randomInTag(guess, avoid);
            if (fallback !== undefined) {
                this.noteMemeSent(fallback.file);
                return fallback.file;
            }
        }
        // 情绪也匹配不上（或该情绪用光）：默认**不发不贴题的图**，交给上层退化成小黄脸/纯文字。
        // 想要"没匹配也随便发一张"就把 memeLooseFallback 打开。
        if (this.opts.config.memeLooseFallback) {
            const anywhere = await library.randomAny(avoid);
            if (anywhere !== undefined) {
                this.noteMemeSent(anywhere.file);
                return anywhere.file;
            }
        }
        return undefined;
    }
    /** 记录用过的表情描述（注入给模型，提示别连着用同一个），最多 8 条。 */
    noteExpressionUsed(query) {
        const text = query.trim();
        if (text === '')
            return;
        if (this.recentMemeCaptions[0] === text)
            return;
        this.recentMemeCaptions.unshift(text);
        while (this.recentMemeCaptions.length > 8)
            this.recentMemeCaptions.pop();
    }
    /** 记录刚发过的原生表情（用于轮换，最多 8 个）。 */
    noteFaceSent(faceId) {
        this.recentFaceIds.unshift(faceId);
        while (this.recentFaceIds.length > 8)
            this.recentFaceIds.pop();
    }
    noteMemeSent(file) {
        // 只负责记录（最多存 50 条），实际用多少由 memeAvoidSet() 按图库大小自动决定
        this.recentMemeFiles.unshift(file);
        while (this.recentMemeFiles.length > 50)
            this.recentMemeFiles.pop();
    }
    /** 启动时把图库解析结果打到 info，方便一眼确认"扫的哪个目录、有多少张"。 */
    async logMemeLibrary() {
        if (!this.opts.config.memeEnabled) {
            this.opts.log('info', '表情功能已关闭（memeEnabled=false）');
            return;
        }
        const configured = this.opts.config.memeDirs.split(/[\n;,]/).map(part => normalizePath(part)).filter(part => part !== '');
        const dshHome = (process.env.DSH_HOME ?? '').trim() !== '' ? normalizePath(process.env.DSH_HOME ?? '') : join(homedir(), '.dsh');
        const dirs = configured.length > 0 ? configured : defaultMemeDirs(dshHome);
        if (dirs.length === 0) {
            this.opts.log('warn', '表情库为空：没找到任何图库目录（DSH_HOME=' + dshHome + '，找 <DSH_HOME>/meme-packs 或 profiles/*/node_modules/dsh-meme/memes）');
            return;
        }
        try {
            const size = await this.memeLib().size();
            this.opts.log('info', '表情库: ' + String(size) + ' 张 · 目录 ' + dirs.join(' , '));
            if (size === 0)
                this.opts.log('warn', '表情库扫到 0 张（目录存在但没有 index.db 或图片缺失）');
        }
        catch (error) {
            this.opts.log('warn', '表情库加载失败: ' + describe(error));
        }
    }
    /** 供 napcat_meme_search 工具：按描述查表情（返回 caption/tag 便于模型精确引用）。 */
    async searchMemeForTool(query, limit) {
        try {
            const hits = await this.memeLib().search(query, new Set(), Math.max(1, limit));
            return hits.map(hit => ({ caption: hit.caption, tag: hit.tag }));
        }
        catch (error) {
            this.opts.log('debug', '表情检索失败: ' + describe(error));
            return [];
        }
    }
    /** 供 napcat_meme_catalog 工具：分类 + 张数 + 示例。 */
    async memeCatalogForTool() {
        try {
            return await this.memeLib().catalog(3);
        }
        catch (error) {
            this.opts.log('debug', '表情目录失败: ' + describe(error));
            return [];
        }
    }
    /** 表情库目录摘要（缓存 60 秒；新加的表情包到期自动出现在目录里）。 */
    async memeCatalogText() {
        const cached = this.memeCatalogCache;
        if (cached !== undefined && Date.now() - cached.at < 60_000)
            return cached.text;
        if (!this.opts.config.memeEnabled) {
            this.memeCatalogCache = { text: '', at: Date.now() };
            return '';
        }
        try {
            const catalog = await this.memeLib().catalog(3, new Set(this.recentMemeFiles));
            if (catalog.length === 0) {
                this.memeCatalogCache = { text: '', at: Date.now() };
                return '';
            }
            const total = catalog.reduce((sum, entry) => sum + entry.count, 0);
            const lines = catalog.slice(0, 14).map(entry => entry.tag + '(' + entry.count + ')' + (entry.samples.length > 0 ? '：' + entry.samples.join(' / ') : ''));
            const text = '【可用表情包（共 ' + total + ' 张，按分类）】' + lines.join('；')
                + '\n想发时在回复里写 [表情: 描述]（贴近上面某分类的示例或某一类的意思）；拿不准就不发。'
                + '\n这是图库里的**表情包图片**（不是用户发的图，两者无关）：只是调味，别每条都配；情绪到位、接梗、卖萌时才用。'
                + '也可以先用 napcat_meme_search 查一下再写。';
            this.memeCatalogCache = { text, at: Date.now() };
            return text;
        }
        catch (error) {
            this.opts.log('debug', '表情库目录生成失败: ' + describe(error));
            this.memeCatalogCache = { text: '', at: Date.now() };
            return '';
        }
    }
    /** 懒加载表情库（优先配置目录，否则扫 DSH_HOME 下各 profile 里的 dsh-meme）。 */
    memeLib() {
        if (this.memeLibrary !== undefined)
            return this.memeLibrary;
        const configured = this.opts.config.memeDirs
            .split(/[\n;,]/)
            .map(part => normalizePath(part))
            .filter(part => part !== '');
        const dshHome = (process.env.DSH_HOME ?? '').trim() !== '' ? normalizePath(process.env.DSH_HOME ?? '') : join(homedir(), '.dsh');
        const settings = readMemeSettings(); // dsh-meme 的图库根目录 / 启用的包以它为准
        const dirs = configured.length > 0 ? configured : defaultMemeDirs(dshHome);
        this.memeLibrary = new MemeLibrary(dirs, (level, message) => this.opts.log(level, message), 60_000, settings.enabledPacks);
        return this.memeLibrary;
    }
    /** 把本地图片文件作为图片消息发出去（带重试/禁言处理；dryRun 时只记日志）。 */
    async sendImagePath(chat, file) {
        if (this.opts.config.dryRun) {
            this.opts.log('info', '[dryRun] 本应发送图片: ' + chat.ref.key + ' ← ' + file);
            return;
        }
        let url = '';
        let name = '';
        try {
            const packed = await localToBase64Url(file, this.opts.config.outboundImageMaxBytes);
            url = packed.url;
            name = packed.name;
        }
        catch (error) {
            this.opts.log('warn', '读取待发送图片失败: ' + describe(error));
            return;
        }
        const message = [{ type: 'image', data: { file: url } }];
        const sent = await this.sendSegments(chat, message);
        if (sent)
            this.opts.log('info', '已发送图片到 QQ: ' + chat.ref.key + ' (' + name + ')');
    }
    /** 发远端封面图（B 站图床带 Referer）；失败返回 false，由调用方退回纯文字 */
    /** 一条订阅更新：图和文字放在同一条消息里；图片失败才退回纯文字。 */
    async sendPushItem(chat, item) {
        const text = formatItem(item);
        const cover = item.coverUrl;
        if (cover === undefined || cover === '') {
            await this.sendText(chat, text);
            return;
        }
        const segmentsOf = (file) => [
            { type: 'image', data: { file } },
            { type: 'text', data: { text } },
        ];
        let firstError = '';
        try {
            const packed = await fetchToBase64Url(cover, this.opts.config.outboundImageMaxBytes, {
                Referer: 'https://www.bilibili.com/',
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
            });
            if (await this.sendSegments(chat, segmentsOf(packed.url))) {
                this.opts.log('info', '已发送订阅（图+文字）: ' + chat.ref.key);
                return;
            }
            firstError = 'sendSegments 返回失败';
        }
        catch (error) {
            firstError = describe(error);
        }
        // 兜底 1：让 NapCat 自己按 URL 拉图，和文字放同一条
        try {
            if (await this.sendSegments(chat, segmentsOf(cover))) {
                this.opts.log('info', '已发送订阅（NapCat 直连图+文字）: ' + chat.ref.key);
                return;
            }
        }
        catch (error) {
            firstError += '；NapCat 直连失败: ' + describe(error);
        }
        // 兜底 2：纯文字
        this.opts.log('warn', '订阅图片发送失败，退回纯文字: ' + firstError);
        await this.sendText(chat, text);
    }
    /** 统一的发送入口：重试 + 禁言探测；dryRun 时只记日志并返回成功。 */
    async sendSegments(chat, message) {
        if (!this.opts.config.enabled) {
            this.opts.log('debug', '插件已禁用（enabled=false），跳过发送');
            return false;
        }
        if (this.opts.config.dryRun) {
            this.opts.log('info', '[dryRun] 本应发送到 ' + chat.ref.key + ': ' + JSON.stringify(message.slice(0, 2)).slice(0, 200));
            return true;
        }
        const attempts = 3;
        for (let attempt = 0; attempt < attempts; attempt += 1) {
            try {
                const result = await this.opts.conn.call('send_msg', {
                    message_type: chat.ref.kind,
                    ...(chat.ref.kind === 'group' ? { group_id: chat.ref.id } : { user_id: chat.ref.id }),
                    message,
                });
                // OneBot 失败会返回 status=failed / retcode!=0，而不是抛异常；
                // 不校验就会把"图片发送失败"当成成功，接着发文字（订阅封面丢失的根因）。
                const retcode = Number(result?.retcode ?? 0);
                if (result?.status === 'failed' || retcode !== 0) {
                    throw new Error('send_msg 失败: retcode=' + String(retcode) + ' ' + (result?.wording ?? result?.message ?? ''));
                }
                return true;
            }
            catch (error) {
                const reason = describe(error);
                const transient = /EventChecker|result":\s*120|timeout|ECONN|socket/i.test(reason);
                if (attempt < attempts - 1 && transient) {
                    const wait = 700 * (attempt + 1);
                    this.opts.log('warn', '发送被 QQ 拒绝（第 ' + (attempt + 1) + ' 次），' + wait + 'ms 后重试: ' + chat.ref.key);
                    await new Promise(resolve => setTimeout(resolve, wait));
                    continue;
                }
                const until = await this.probeMute(chat.ref);
                if (until !== undefined && until > Date.now()) {
                    this.mutedUntil.set(chat.ref.key, until);
                    this.opts.log('warn', '检测到机器人被禁言，暂停发送: ' + chat.ref.key + '（解禁 ' + new Date(until).toLocaleTimeString('zh-CN') + '）');
                    return false;
                }
                this.opts.log('warn', '发送失败: ' + chat.ref.key + ' — ' + reason);
                return false;
            }
        }
        return false;
    }
}
/** 从助手消息里抽纯文本（工具调用等非文本段忽略）。 */
function messageText(message) {
    const content = message?.content;
    if (!Array.isArray(content))
        return '';
    const parts = [];
    for (const part of content) {
        const item = part;
        if (item.type === 'text' && typeof item.text === 'string')
            parts.push(item.text);
    }
    return parts.join('');
}
function describe(error) {
    if (error instanceof Error)
        return error.message;
    return String(error);
}
/** 路径归一化：**按当前平台**统一分隔符、去尾斜杠；Windows 额外小写（盘符/路径不区分大小写）。 */
function normalizePath(input) {
    const trimmed = input.trim();
    if (process.platform === 'win32') {
        let value = trimmed.replace(/\//g, '\\');
        while (value.length > 1 && value.endsWith('\\'))
            value = value.slice(0, -1);
        return value.toLowerCase();
    }
    // Linux / macOS：一律正斜杠（否则会生成 \workspace\memory 这种非法路径）
    let value = trimmed.replace(/\\/g, '/');
    while (value.length > 1 && value.endsWith('/'))
        value = value.slice(0, -1);
    return value;
}
/** 工作区/分组标题：群 → 群 <号>；私聊 → 私聊 <QQ>。 */
function workspaceTitle(ref) {
    const id = ref.key.replace(/^[a-z]+[:：]/, '');
    return ref.kind === 'group' ? '群 ' + id : '私聊 ' + id;
}
/** 去掉首尾纯空白文字段（表情段保留）。 */
export function trimParts(parts) {
    const out = [...parts];
    while (out.length > 0) {
        const first = out[0];
        if (first === undefined || first.kind !== 'text')
            break;
        const trimmed = first.text.replace(/^\s+/, '');
        if (trimmed === '') {
            out.shift();
            continue;
        }
        out[0] = { kind: 'text', text: trimmed };
        break;
    }
    while (out.length > 0) {
        const lastPart = out[out.length - 1];
        if (lastPart === undefined || lastPart.kind !== 'text')
            break;
        const trimmed = lastPart.text.replace(/\s+$/, '');
        if (trimmed === '') {
            out.pop();
            continue;
        }
        out[out.length - 1] = { kind: 'text', text: trimmed };
        break;
    }
    return out;
}
/**
 * 把混排片段按字数上限切成多条消息（表情不占字数、跟着当前条走）。
 * maxChars <= 0 表示不分段。
 */
export function splitSegments(parts, maxChars) {
    const groups = [];
    let current = [];
    let length = 0;
    const flush = () => {
        if (current.length > 0) {
            groups.push(current);
            current = [];
            length = 0;
        }
    };
    for (const part of parts) {
        if (part.kind === 'face') {
            current.push(part);
            continue;
        }
        let rest = part.text;
        if (maxChars <= 0) {
            current.push({ kind: 'text', text: rest });
            length += rest.length;
            continue;
        }
        while (rest !== '') {
            const room = Math.max(1, maxChars - length);
            const piece = rest.slice(0, room);
            rest = rest.slice(piece.length);
            current.push({ kind: 'text', text: piece });
            length += piece.length;
            if (length >= maxChars)
                flush();
        }
    }
    flush();
    return groups;
}
/** 把一个投递放进队列：同文本去重、超上限丢最旧的。返回原数组表示没变化。 */
export function pushQueued(list, item) {
    if (list.some(x => x.text === item.text))
        return list;
    const next = [...list, item];
    return next.length > MERGE_MAX_ITEMS ? next.slice(next.length - MERGE_MAX_ITEMS) : next;
}
/**
 * 把 busy 期间攒下的多条消息合并成一条。
 * 只有一条时保持原文（不打扰）；多条时加编号，截断到 MERGE_MAX_CHARS。
 */
export function mergeQueued(list) {
    const blocks = list.flatMap(x => x.blocks);
    const parts = list.flatMap(x => x.parts);
    const first = list[0];
    if (first !== undefined && list.length === 1)
        return { text: first.text, blocks, parts };
    const body = list
        .map((x, i) => '【第' + String(i + 1) + '条】' + x.text.trim())
        .join('\n\n');
    const text = ('【多人同时说话，合并成一条】\n' + body).slice(0, MERGE_MAX_CHARS);
    return { text, blocks, parts };
}
