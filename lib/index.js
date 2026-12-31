/**
 * dsh-napcat —— 把 DeepSeek Harness 接上 QQ（NapCat / OneBot 11）。
 *
 * 接线方式（forward 模式，NapCat 在别的机器上时用这个）：
 *   插件 --ws--> NapCat 的 WebSocket 服务
 *   用户 QQ --消息--> NapCat --事件--> 插件 --> 每会话一个 dsh agent
 *
 * 配置见 ./config.ts；安装与 NapCat 侧配置见 README.md。
 */
import { homedir } from 'node:os';
import { join } from 'node:path';
import { appendFile, mkdir, stat } from 'node:fs/promises';
import { Bridge } from './bridge.js';
import { rotateLogFile } from './maintenance.js';
import { Config, backendOf, resolveConfig } from './config.js';
import { OneBotConnection } from './onebot.js';
import { seedPersonaDir } from './persona.js';
import { listCardsInDir, readCardInDir, validCardName, writeCardInDir } from './personacard.js';
import { registerTools } from './tools.js';
import { SubscriptionStore } from './subscriptions.js';
import { ProviderRegistry } from './providers.js';
export { Config };
export const name = 'dsh-napcat';
/** tools = 注册工具；agents = 按 QQ 会话创建/恢复 agent；workspaceRegistry = 把会话挂进工作区。 */
export const inject = ['tools', 'webServer', 'agents', 'workspaceRegistry', 'sessionPersistence', 'systemPrompt', 'agentDefaultModel', 'agentPresets', 'approval', 'sessionTitle', 'attachments'];
const LEVEL_RANK = { debug: 0, info: 1, warn: 2 };
export function apply(ctx, rawConfig) {
    // volatile 字段可能没有 schema 默认值，统一用内置默认值补齐
    const config = resolveConfig(rawConfig);
    const threshold = LEVEL_RANK[config.logLevel] ?? 1;
    const logFile = join(homedir(), '.dsh', 'dsh-napcat', 'logs', 'napcat.log');
    let lastRotateAt = 0;
    const writeLog = async (line) => {
        try {
            await mkdir(join(homedir(), '.dsh', 'dsh-napcat', 'logs'), { recursive: true });
            await appendFile(logFile, line + '\n', 'utf8');
            if (Date.now() - lastRotateAt > 5 * 60_000) {
                lastRotateAt = Date.now();
                const info = await stat(logFile).catch(() => undefined);
                if (info !== undefined && info.size > 5 * 1024 * 1024)
                    await rotateLogFile(logFile, 5 * 1024 * 1024, 3);
            }
        }
        catch {
            // 文件日志失败不影响控制台
        }
    };
    const log = (level, message) => {
        if ((LEVEL_RANK[level] ?? 1) < threshold)
            return;
        const line = '[dsh-napcat] ' + message;
        if (level === 'warn')
            console.warn(line);
        else
            console.log(line);
        void writeLog(new Date().toISOString() + ' ' + level + ' ' + line);
    };
    // 连接与桥互相引用，先用一个可替换的事件入口打断循环。
    let onEvent = event => {
        log('debug', '收到事件但桥还没就绪: ' + String(event.post_type));
    };
    // 多客户端（主备）：实际连接参数取自 activeBackend；切换时 reconfigure。
    const activeAtStart = backendOf(config);
    let activeLabel = activeAtStart.label;
    const conn = new OneBotConnection({
        label: activeAtStart.label,
        mode: activeAtStart.mode,
        url: activeAtStart.url,
        host: activeAtStart.host,
        port: activeAtStart.port,
        accessToken: activeAtStart.accessToken,
        reconnectMaxAttempts: activeAtStart.reconnectMaxAttempts,
        log,
        onEvent: event => onEvent(event),
        onStatus: connected => {
            if (connected)
                log('info', activeLabel + ' 通道就绪');
            else
                log('warn', activeLabel + ' 通道断开（会自动重连 / 反向模式等待接入）');
        },
    });
    // 订阅：数据源注册表 + 订阅表（与 Bridge 共用一个 store 实例，避免双写）
    const subStore = new SubscriptionStore({ log });
    const subRegistry = new ProviderRegistry({ ctx, log });
    // 启动清理：丢掉 groups 为空的订阅、subKey 已不存在的孤儿队列项、超过 24h 的旧条目。
    // 放在插件跑起来之前做，避免运行中改文件被内存旧值覆盖回去。
    void subStore.load()
        .then(() => subStore.pruneStale({ maxAgeMs: 24 * 60 * 60_000 }))
        .catch(error => log('warn', '订阅表清理失败: ' + (error instanceof Error ? error.message : String(error))));
    const bridge = new Bridge({
        subscriptions: { store: subStore, registry: subRegistry },
        ctx,
        config,
        conn,
        log,
    });
    onEvent = event => {
        void bridge.handleEvent(event).catch(error => {
            log('warn', '处理入站事件失败: ' + (error instanceof Error ? error.message : String(error)));
        });
    };
    if (activeAtStart.mode === 'forward' && activeAtStart.accessToken === '') {
        log('warn', 'forward 模式下 accessToken 为空：' + activeAtStart.label + ' 若配了 token，连接会被拒');
    }
    // 三张内置人物卡写成文件（只补缺失的，不覆盖你改过的）
    try {
        const personaDir = join(homedir(), '.dsh', 'dsh-napcat', 'persona');
        const written = seedPersonaDir(personaDir);
        if (written.length > 0)
            log('info', '已写入内置人物卡 ' + written.length + ' 张 → ' + personaDir);
    }
    catch (error) {
        log('debug', '写入人物卡目录失败: ' + (error instanceof Error ? error.message : String(error)));
    }
    registerTools(ctx, conn, log, {
        subscriptions: { store: subStore, registry: subRegistry },
        voice: {
            enabled: config.voiceEnabled,
            ttsVoice: config.voiceTtsVoice,
        },
        activeBackend: () => backendOf(config).id,
        mediaHost: () => config.mediaHost,
        keyForSession: sessionId => bridge.keyForSession(sessionId),
        allowedGroups: () => config.groupAllowFrom,
        rememberSpace: (chatKey, spaceId) => bridge.saveMemorySpace(chatKey, spaceId),
        memeSearch: (query, limit) => bridge.searchMemeForTool(query, limit),
        memeCatalog: () => bridge.memeCatalogForTool(),
        personaDigest: (chatKey) => bridge.personaDigest(chatKey),
        personaTrait: (chatKey, text) => bridge.personaTrait(chatKey, text),
        personaCard: () => bridge.personaCardInfo(),
        personaCards: () => bridge.personaCards(),
        personaState: (chatKey) => bridge.personaState(chatKey),
        personaSetSelf: (chatKey, text) => bridge.personaSetSelf(chatKey, text),
        personaWriteDiary: (chatKey, text, date) => bridge.personaWriteDiary(chatKey, text, date),
        personaKnow: (chatKey) => bridge.personaKnow(chatKey),
        personaKnowRead: (chatKey, title) => bridge.personaKnowRead(chatKey, title),
        personaKnowWrite: (chatKey, title, content) => bridge.personaKnowWrite(chatKey, title, content),
        personaRelation: (chatKey, name) => bridge.personaRelation(chatKey, name),
        memorySearch: (chatKey, query) => bridge.memorySearch(chatKey, query),
        scheduleList: (chatKey) => bridge.scheduleList(chatKey),
        scheduleAdd: (chatKey, date, time, what) => bridge.scheduleAdd(chatKey, date, time, what),
        scheduleCancel: (chatKey, date, time) => bridge.scheduleCancel(chatKey, date, time),
    });
    // 设置页「发一条测试语音」：给指定/最近的会话发一条语音（用户在 QQ 里听得到才算通）
    try {
        const webServer = ctx.webServer;
        webServer?.register?.({
            kind: 'prefix',
            path: '/dsh-napcat/api',
            handler: (req, res) => {
                const url = new URL(req.url ?? '/', 'http://localhost');
                const reply = (code, body) => {
                    res.writeHead?.(code, { 'content-type': 'application/json; charset=utf-8' });
                    res.end?.(JSON.stringify(body));
                };
                const personaDir = join(homedir(), '.dsh', 'dsh-napcat', 'persona');
                if (url.pathname === '/dsh-napcat/api/persona/cards') {
                    reply(200, { ok: true, cards: listCardsInDir(personaDir) });
                    return;
                }
                if (url.pathname === '/dsh-napcat/api/persona/card') {
                    const name = url.searchParams.get('name') ?? '';
                    const card = readCardInDir(personaDir, name);
                    reply(card === undefined ? 404 : 200, card === undefined ? { ok: false, error: '没有这张卡: ' + name } : { ok: true, name, card });
                    return;
                }
                if (url.pathname === '/dsh-napcat/api/persona/save') {
                    // POST JSON { name, card }；名字非法/JSON 坏都直接拒绝
                    let body = '';
                    const stream = req;
                    stream.on?.('data', (chunk) => { body += String(chunk ?? ''); });
                    stream.on?.('end', () => {
                        try {
                            const parsed = JSON.parse(body);
                            const name = typeof parsed.name === 'string' ? parsed.name.trim() : '';
                            if (!validCardName(name)) {
                                reply(400, { ok: false, error: '名字只能包含字母/数字/下划线/横线/中文，1~40 字' });
                                return;
                            }
                            const result = writeCardInDir(personaDir, name, parsed.card);
                            bridge.invalidatePersona();
                            reply(result.ok ? 200 : 400, result);
                        }
                        catch (error) {
                            reply(400, { ok: false, error: '请求体不是合法 JSON: ' + (error instanceof Error ? error.message : String(error)) });
                        }
                    });
                    return;
                }
                if (url.pathname !== '/dsh-napcat/api/test-voice') {
                    res.writeHead?.(404, { 'content-type': 'text/plain; charset=utf-8' });
                    res.end?.('not found');
                    return;
                }
                const text = url.searchParams.get('text') ?? '';
                const chatId = url.searchParams.get('chat_id') ?? '';
                void bridge.testVoice({ chatId, text }).then(result => {
                    res.writeHead?.(200, { 'content-type': 'application/json; charset=utf-8' });
                    res.end?.(JSON.stringify(result));
                }).catch(error => {
                    res.writeHead?.(500, { 'content-type': 'application/json; charset=utf-8' });
                    res.end?.(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }));
                });
            },
        });
        log('info', '已挂载 /dsh-napcat/api/test-voice（设置页测试按钮用）');
    }
    catch (error) {
        log('warn', '挂载测试语音路由失败（不影响其它功能）: ' + (error instanceof Error ? error.message : String(error)));
    }
    // 群/人性格：照 dsh-im 的动态提示词上下文（按 sessionId 注入额外人设）
    ctx.inject(['systemPrompt'], promptCtx => {
        const sp = promptCtx.systemPrompt;
        if (sp?.context === undefined)
            return;
        return sp.context({
            name: 'dsh-napcat:persona',
            order: 100,
            text: assembly => bridge.personaText(assembly),
        });
    });
    // volatile 配置是"活值"：设置页保存不会重挂载插件，这里自己重建连接。
    const subscribeSettings = ctx;
    ctx.effect(() => subscribeSettings.on('settings/document-updated', ns => {
        if (ns !== 'dsh-napcat')
            return;
        const next = resolveConfig(rawConfig);
        if (JSON.stringify(next) === JSON.stringify(config))
            return;
        const wasEnabled = config.enabled;
        // 切换判定要在 Object.assign 之前取（后端对象会被整体替换）
        const beforeBackend = backendOf(config);
        const beforeJson = JSON.stringify(beforeBackend);
        Object.assign(config, next);
        bridge.invalidatePersona();
        const afterBackend = backendOf(config);
        activeLabel = afterBackend.label;
        if (next.enabled !== wasEnabled) {
            if (next.enabled) {
                log('info', '开关已打开：连接 ' + afterBackend.label);
                bridge.start();
                conn.start();
            }
            else {
                log('info', '开关已关闭：断开 ' + afterBackend.label + '，停止处理消息');
                void bridge.stop();
                void conn.stop();
            }
            return;
        }
        if (!next.enabled) {
            log('info', '配置已更新，但插件处于禁用状态，保持断开');
            return;
        }
        if (JSON.stringify(afterBackend) === beforeJson) {
            log('info', '配置已更新（设置页保存），连接参数未变，无需重连');
            return;
        }
        if (afterBackend.id !== beforeBackend.id) {
            log('info', '切换客户端：' + beforeBackend.label + ' → ' + afterBackend.label);
        }
        if (afterBackend.mode === 'forward' && afterBackend.url.trim() === '') {
            log('warn', afterBackend.label + ' 没填地址（url 为空），切换后不会连接；填好地址再保存一次');
        }
        conn.reconfigure({
            label: afterBackend.label,
            mode: afterBackend.mode,
            url: afterBackend.url,
            host: afterBackend.host,
            port: afterBackend.port,
            accessToken: afterBackend.accessToken,
            reconnectMaxAttempts: afterBackend.reconnectMaxAttempts,
        });
    }));
    ctx.effect(() => {
        if (!config.enabled) {
            log('info', 'dsh-napcat 已禁用（enabled=false）：不连接 NapCat，也不处理任何消息');
            return () => undefined;
        }
        bridge.start();
        conn.start();
        return async () => {
            await bridge.stop();
            await conn.stop();
        };
    });
    // 老配置兼容提示：warmupHistory 已并入 recentLimit（只提示，不报错）
    const legacyWarmup = rawConfig?.warmupHistory;
    if (legacyWarmup !== undefined) {
        log('info', 'warmupHistory 已并入 recentLimit（预热目标=缓冲容量），配置里这一项可以删掉');
    }
    log('info', 'dsh-napcat 已加载（客户端=' + activeAtStart.label + ', mode=' + activeAtStart.mode + (activeAtStart.mode === 'forward' ? ', url=' + activeAtStart.url : ', port=' + String(activeAtStart.port)) + (config.enabled ? '' : '，但已禁用（enabled=false）') + '）');
}
