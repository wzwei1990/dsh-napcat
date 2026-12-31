/** 模型可调用的工具：主动发消息、列会话、受白名单约束的原始 OneBot 调用。 */
import { defineTool } from '@deepseek-ai/dsh-tools';
import { DEFAULT_MAX_FILE_BYTES, DEFAULT_MAX_IMAGE_BYTES, DEFAULT_MAX_VIDEO_BYTES, GOCQ_MAX_VIDEO_BYTES, downloadToFile, ensureTempDir, localToBase64Url, sourceToBase64Url, startTempFileServer, } from './media.js';
import { readFile } from 'node:fs/promises';
import { rankByFileName } from './text.js';
import { splitText } from './text.js';
/** 允许通过 napcat_api 透传的动作白名单（只读 + 发消息，避免模型乱调用管理类动作）。 */
const ALLOWED_ACTIONS = new Set([
    'send_msg',
    'send_private_msg',
    'send_group_msg',
    'get_login_info',
    'get_status',
    'get_version_info',
    'get_friend_list',
    'get_group_list',
    'get_group_info',
    'get_group_member_info',
    'get_group_member_list',
    'get_stranger_info',
]);
function textOutput() {
    return {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: value }],
    };
}
function parseChatId(raw) {
    const match = /^(private|group):(.+)$/.exec(raw.trim());
    if (match === null || match[1] === undefined || match[2] === undefined) {
        throw new Error('chat_id 格式应为 private:<QQ号> 或 group:<群号>，收到: ' + raw);
    }
    const kind = match[1] === 'private' ? 'private' : 'group';
    return { kind, id: match[2].trim() };
}
export function registerTools(ctx, conn, log, deps = {}) {
    const voice = deps.voice ?? { enabled: true, ttsVoice: '' };
    const keyForSession = deps.keyForSession;
    const maxImageBytes = deps.maxImageBytes ?? DEFAULT_MAX_IMAGE_BYTES;
    const maxFileBytes = deps.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
    const isGocqBackend = () => (deps.activeBackend?.() ?? 'napcat') === 'gocq';
    /** 解析目标会话：显式 chat_id 优先，否则用当前 agent 的会话。 */
    const resolveChat = (explicit, exec) => {
        const raw = typeof explicit === 'string' && explicit.trim() !== '' ? explicit.trim() : undefined;
        if (raw !== undefined)
            return parseChatId(raw);
        const sessionId = exec?.agent?.session?.id;
        const derived = sessionId === undefined || keyForSession === undefined ? undefined : keyForSession(String(sessionId));
        if (derived === undefined || derived === '') {
            throw new Error('需要 chat_id（形如 private:123456 或 group:789012）：当前调用不在某个 QQ 会话里');
        }
        return parseChatId(derived);
    };
    const sendSegments = async (target, message, timeoutMs) => {
        const result = await conn.call('send_msg', {
            message_type: target.kind,
            ...(target.kind === 'group' ? { group_id: target.id } : { user_id: target.id }),
            message,
        }, timeoutMs);
        return result?.message_id === undefined ? undefined : String(result.message_id);
    };
    ctx.tools.register(defineTool({
        name: 'napcat_send_message',
        description: '主动给一个 QQ 会话发文本消息（不需要对方先说话）。chat_id 形如 private:123456 或 group:789012。超长文本会自动分段。',
        parameters: {
            chat_id: { type: 'string', required: true, description: '目标会话：private:<QQ号> 或 group:<群号>' },
            text: { type: 'string', required: true, description: '要发送的纯文本' },
            quote_message_id: { type: 'string', description: '可选：引用（回复）这条消息的 id' },
        },
        output: textOutput(),
        isConcurrencySafe: () => true,
        execute: async (args) => {
            const input = args;
            const target = parseChatId(input.chat_id);
            const chunks = splitText(input.text, 1200);
            const ids = [];
            for (let index = 0; index < chunks.length; index += 1) {
                const chunk = chunks[index];
                if (chunk === undefined)
                    continue;
                const message = [];
                if (index === 0 && typeof input.quote_message_id === 'string' && input.quote_message_id !== '') {
                    message.push({ type: 'reply', data: { id: input.quote_message_id } });
                }
                message.push({ type: 'text', data: { text: chunk } });
                const result = await conn.call('send_msg', {
                    message_type: target.kind,
                    ...(target.kind === 'group' ? { group_id: target.id } : { user_id: target.id }),
                    message,
                });
                if (result?.message_id !== undefined)
                    ids.push(String(result.message_id));
            }
            log('info', '工具发送 ' + input.chat_id + ' (' + chunks.length + ' 段)');
            return '已发送 ' + chunks.length + ' 段到 ' + input.chat_id + (ids.length > 0 ? '（message_id: ' + ids.join(', ') + '）' : '');
        },
    }));
    ctx.tools.register(defineTool({
        name: 'napcat_list_targets',
        description: '列出机器人账号的好友和群（用来确定 napcat_send_message 的 chat_id）。',
        parameters: {},
        output: textOutput(),
        isConcurrencySafe: () => true,
        execute: async () => {
            let friends = [];
            let groups = [];
            let firstError;
            try {
                friends = await conn.call('get_friend_list', {});
            }
            catch (error) {
                firstError = error instanceof Error ? error.message : String(error);
            }
            try {
                groups = await conn.call('get_group_list', {});
            }
            catch (error) {
                firstError = firstError ?? (error instanceof Error ? error.message : String(error));
            }
            if (friends.length === 0 && groups.length === 0 && firstError !== undefined) {
                throw new Error('取好友/群失败：' + firstError + '（多半是 NapCat 未连接：检查 mode/url/accessToken，以及反向 WS 是否已接入）');
            }
            const lines = [];
            lines.push('好友（' + friends.length + '）：');
            for (const friend of friends.slice(0, 50)) {
                lines.push('  private:' + String(friend.user_id ?? '') + '  ' + String(friend.remark ?? friend.nickname ?? ''));
            }
            lines.push('群（' + groups.length + '）：');
            for (const group of groups.slice(0, 50)) {
                lines.push('  group:' + String(group.group_id ?? '') + '  ' + String(group.group_name ?? '') + '（' + String(group.member_count ?? '?') + ' 人）');
            }
            if (friends.length === 0 && groups.length === 0)
                lines.push('（没有取到任何会话；确认 NapCat 已登录且 get_friend_list/get_group_list 可用）');
            return lines.join('\n');
        },
    }));
    ctx.tools.register(defineTool({
        name: 'napcat_api',
        description: '直接调用一个 OneBot 11 动作（只允许白名单内的只读动作与发送动作）。params_json 是 JSON 字符串，如 {"group_id":"789012","message":[{"type":"text","data":{"text":"hi"}}]}。',
        parameters: {
            action: { type: 'string', required: true, description: 'OneBot 动作名，如 get_group_list / send_group_msg' },
            params_json: { type: 'string', description: '动作参数（JSON 字符串，可省略）' },
        },
        output: textOutput(),
        isConcurrencySafe: () => true,
        execute: async (args) => {
            const input = args;
            if (!ALLOWED_ACTIONS.has(input.action)) {
                throw new Error('动作不在白名单内: ' + input.action + '（允许: ' + [...ALLOWED_ACTIONS].join(', ') + '）');
            }
            let params = {};
            if (typeof input.params_json === 'string' && input.params_json.trim() !== '') {
                const parsed = JSON.parse(input.params_json);
                if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
                    throw new Error('params_json 必须是 JSON 对象');
                }
                params = parsed;
            }
            const data = await conn.call(input.action, params);
            return JSON.stringify(data ?? null, null, 2);
        },
    }));
    ctx.tools.register(defineTool({
        name: 'napcat_schedule',
        description: '查看/添加/取消机器人的日程。action=list 查看今天和明天；add 需要 date/time/what；cancel 需要 date/time。',
        parameters: {
            action: { type: 'string', required: true, description: 'list / add / cancel' },
            date: { type: 'string', description: 'YYYY-MM-DD，add/cancel 必填' },
            time: { type: 'string', description: 'HH:MM，add/cancel 必填' },
            what: { type: 'string', description: 'add 时做什么' },
            chat_id: { type: 'string', description: '会话：private:<QQ号> 或 group:<群号>；省略=当前会话' },
        },
        output: textOutput(),
        isConcurrencySafe: () => true,
        execute: async (args, exec) => {
            const input = args;
            const target = resolveChat(input.chat_id, exec);
            const key = target.kind + ':' + target.id;
            if (input.action === 'list')
                return await (deps.scheduleList?.(key) ?? Promise.resolve('日程未接入'));
            const date = String(input.date ?? '').trim();
            const time = String(input.time ?? '').trim();
            if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^([01]?\d|2[0-3]):[0-5]\d$/.test(time))
                throw new Error('date/time 格式不对');
            if (input.action === 'add') {
                if ((input.what ?? '').trim() === '')
                    throw new Error('what 不能为空');
                return await deps.scheduleAdd(key, date, time, input.what.trim());
            }
            if (input.action === 'cancel')
                return await deps.scheduleCancel(key, date, time);
            throw new Error('action 只能是 list/add/cancel');
        },
    }));
    ctx.tools.register(defineTool({
        name: 'napcat_memory_search',
        description: '在某个 QQ 会话里按关键词搜原文：群消息记录、日记、统一记忆图（人物/话题/事实）。想找「之前谁说过什么」时用它，不要靠猜。',
        parameters: {
            query: { type: 'string', required: true, description: '关键词（中文/英文都可）' },
            chat_id: { type: 'string', description: '会话：private:<QQ号> 或 group:<群号>；省略=当前会话' },
        },
        output: textOutput(),
        isConcurrencySafe: () => true,
        execute: async (args, exec) => {
            const input = args;
            if (deps.memorySearch === undefined)
                throw new Error('原文检索未接入');
            const target = resolveChat(input.chat_id, exec);
            return await deps.memorySearch(target.kind + ':' + target.id, input.query);
        },
    }));
    ctx.tools.register(defineTool({
        name: 'napcat_send_image',
        description: '给 QQ 会话发图片（本地路径或 http(s) 链接；自动转 base64，NapCat 在远端也能发）。省略 chat_id 时发到当前会话。',
        parameters: {
            source: { type: 'string', required: true, description: '本地图片绝对路径，或 http(s) 图片链接' },
            chat_id: { type: 'string', description: '目标会话：private:<QQ号> 或 group:<群号>；省略=当前会话' },
            caption: { type: 'string', description: '可选：图片前的文字说明' },
        },
        output: textOutput(),
        isConcurrencySafe: () => true,
        execute: async (args, exec) => {
            const input = args;
            const target = resolveChat(input.chat_id, exec);
            const image = await sourceToBase64Url(input.source, maxImageBytes);
            const message = [];
            if (typeof input.caption === 'string' && input.caption.trim() !== '') {
                message.push({ type: 'text', data: { text: input.caption.trim() } });
            }
            message.push({ type: 'image', data: { file: image.url } });
            const id = await sendSegments(target, message);
            log('info', '工具发图片 ' + String(target.id) + ' (' + Math.round(image.bytes / 1024) + 'KB)');
            return '已发送图片 ' + image.name + '（' + Math.round(image.bytes / 1024) + 'KB）' + (id === undefined ? '' : '，message_id: ' + id);
        },
    }));
    ctx.tools.register(defineTool({
        name: 'napcat_send_file',
        description: '给 QQ 会话发文件（本地路径；自动转 base64 走上传接口）。省略 chat_id 时发到当前会话。',
        parameters: {
            path: { type: 'string', required: true, description: '本地文件绝对路径' },
            chat_id: { type: 'string', description: '目标会话：private:<QQ号> 或 group:<群号>；省略=当前会话' },
            name: { type: 'string', description: '可选：对方看到的文件名（默认用原文件名）' },
        },
        output: textOutput(),
        isConcurrencySafe: () => true,
        execute: async (args, exec) => {
            const input = args;
            const target = resolveChat(input.chat_id, exec);
            if (isGocqBackend()) {
                throw new Error('当前是 go-cqhttp/qq-protocol 后端：它没有实现 OneBot 的 file 消息段，也不认 base64:// 上传文件（会把 [CQ:file,...] 原样当文本发出去）。视频请改用 napcat_send_video；其他文件需要放到 qq-protocol 容器可读的本地路径。');
            }
            const file = await localToBase64Url(input.path, maxFileBytes);
            const displayName = typeof input.name === 'string' && input.name.trim() !== '' ? input.name.trim() : file.name;
            const errors = [];
            // ① 先试文件消息段（部分 NapCat 版本支持 base64）
            try {
                const id = await sendSegments(target, [{ type: 'file', data: { file: file.url, name: displayName } }]);
                log('info', '工具发文件（file 段）' + String(target.id) + ' (' + Math.round(file.bytes / 1024) + 'KB)');
                return '已发送文件 ' + displayName + '（' + Math.round(file.bytes / 1024) + 'KB）' + (id === undefined ? '' : '，message_id: ' + id);
            }
            catch (error) {
                errors.push('file 段失败: ' + (error instanceof Error ? error.message : String(error)));
            }
            // ② 退回群文件/私聊文件上传接口
            try {
                if (target.kind === 'group') {
                    await conn.call('upload_group_file', { group_id: target.id, file: file.url, name: displayName });
                }
                else {
                    await conn.call('upload_private_file', { user_id: target.id, file: file.url, name: displayName });
                }
                log('info', '工具发文件（upload）' + String(target.id) + ' (' + Math.round(file.bytes / 1024) + 'KB)');
                return '已通过上传接口发送文件 ' + displayName + '（' + Math.round(file.bytes / 1024) + 'KB）';
            }
            catch (error) {
                errors.push('上传接口失败: ' + (error instanceof Error ? error.message : String(error)));
            }
            throw new Error('发送文件失败：' + errors.join('；') + '（NapCat 远端时文件消息支持有限，可先试发图片或将文件放到公共可访问 URL）');
        },
    }));
    /** go-cqhttp/qq-protocol 把 video 段降级成原始 CQ 码文本时（转换失败），返回给用户的是一段 [CQ:video,...] 文本。 */
    const containsRawVideoCqEcho = (value, url) => {
        const needle = '[CQ:video,file=' + url;
        if (typeof value === 'string')
            return value.includes(needle);
        if (Array.isArray(value))
            return value.some(item => containsRawVideoCqEcho(item, url));
        if (value !== null && typeof value === 'object') {
            return Object.values(value).some(item => containsRawVideoCqEcho(item, url));
        }
        return false;
    };
    ctx.tools.register(defineTool({
        name: 'napcat_send_video',
        description: '给 QQ 会话发一条视频消息（本地视频绝对路径）。NapCat 后端走 base64；go-cqhttp/qq-protocol 后端自动起临时 HTTP 地址并走 video 消息段。省略 chat_id 时发到当前会话。',
        parameters: {
            path: { type: 'string', required: true, description: '本地视频文件绝对路径（如 mp4）' },
            chat_id: { type: 'string', description: '目标会话：private:<QQ号> 或 group:<群号>；省略=当前会话' },
        },
        output: textOutput(),
        isConcurrencySafe: () => true,
        execute: async (args, exec) => {
            const input = args;
            if (typeof input.path !== 'string' || input.path.trim() === '')
                throw new Error('path 不能为空');
            const target = resolveChat(input.chat_id, exec);
            if (!isGocqBackend()) {
                const file = await localToBase64Url(input.path, DEFAULT_MAX_VIDEO_BYTES);
                const id = await sendSegments(target, [{ type: 'video', data: { file: file.url } }]);
                log('info', '工具发视频（base64）' + String(target.id) + ' (' + Math.round(file.bytes / 1024) + 'KB)');
                return '已发送视频 ' + file.name + '（' + Math.round(file.bytes / 1024) + 'KB）' + (id === undefined ? '' : '，message_id: ' + id);
            }
            const server = await startTempFileServer(input.path, {
                host: deps.mediaHost?.(),
                maxBytes: GOCQ_MAX_VIDEO_BYTES,
            });
            let sent = false;
            try {
                let id;
                try {
                    id = await sendSegments(target, [{ type: 'video', data: { file: server.url } }], 180_000);
                }
                catch (error) {
                    const reason = error instanceof Error ? error.message : String(error);
                    throw new Error('go-cqhttp/qq-protocol 发送视频失败: ' + reason + '（多半是 qq-protocol 端拉取/抽封面/转码/上传视频失败，或临时地址不可达；看 qq-protocol 日志里的「视频上传失败」那条，也可设置 mediaHost 指定回调主机）');
                }
                sent = true;
                // qq-protocol 的转换失败不会报错，而是把 [CQ:video,file=...] 当文本发出去；
                // 用 get_msg 回读一次，发现是原文 CQ 码就明确报错（get_msg 不可用时不阻断）。
                if (id !== undefined) {
                    try {
                        const numericId = Number(id);
                        const got = await conn.call('get_msg', Number.isFinite(numericId) ? { message_id: numericId } : { message_id: id }, 8_000);
                        if (containsRawVideoCqEcho(got?.message, server.url)) {
                            throw new Error('go-cqhttp/qq-protocol 没把视频段当视频：它把原始 CQ 码当文本发出去了。多半是 qq-protocol 拉不到临时视频地址（检查 mediaHost 设置/容器网络互通）或 ffmpeg 抽封面/转码失败，可看 qq-protocol 日志');
                        }
                    }
                    catch (error) {
                        if (error instanceof Error && error.message.startsWith('go-cqhttp/qq-protocol 没把视频段'))
                            throw error;
                        // get_msg 不支持/查不到时无法回读校验，按发送成功处理
                    }
                }
                log('info', '工具发视频（go-cqhttp video 段）' + String(target.id) + ' (' + Math.round(server.bytes / 1024) + 'KB) → ' + server.url);
                return '已发送视频 ' + server.fileName + '（' + Math.round(server.bytes / 1024) + 'KB）' + (id === undefined ? '' : '，message_id: ' + id);
            }
            finally {
                if (sent) {
                    await server.close();
                }
                else {
                    // 发送超时/失败时多留一会儿，qq-protocol 可能还在拉视频；之后再自动关
                    const timer = setTimeout(() => { void server.close(); }, 15_000);
                    timer.unref();
                }
            }
        },
    }));
    const allowedGroups = deps.allowedGroups;
    const resolveGroup = (explicit, exec) => {
        const raw = typeof explicit === 'string' && explicit.trim() !== '' ? explicit.trim() : undefined;
        let groupId = raw;
        if (groupId === undefined) {
            const sessionId = exec?.agent?.session?.id;
            const derived = sessionId === undefined || keyForSession === undefined ? undefined : keyForSession(String(sessionId));
            if (derived !== undefined && derived.startsWith('group:'))
                groupId = derived.slice('group:'.length);
        }
        if (groupId === undefined || groupId === '')
            throw new Error('需要 group_id（当前不在群会话里就请显式传群号）');
        const allowed = allowedGroups?.() ?? [];
        if (allowed.length > 0 && !allowed.includes(groupId)) {
            throw new Error('群 ' + groupId + ' 不在 groupAllowFrom 白名单里，拒绝操作');
        }
        return groupId;
    };
    const listGroupFiles = async (groupId, folderId) => {
        // NapCat 新版移除了 get_group_file_list，改用 get_group_root_files / get_group_files_by_folder
        const attempts = [
            folderId === undefined || folderId === ''
                ? { action: 'get_group_root_files', params: { group_id: groupId } }
                : { action: 'get_group_files_by_folder', params: { group_id: groupId, folder_id: folderId } },
            { action: 'get_group_file_list', params: { group_id: groupId } },
        ];
        const errors = [];
        for (const attempt of attempts) {
            try {
                const data = await conn.call(attempt.action, attempt.params);
                if (Array.isArray(data?.files))
                    return data.files;
            }
            catch (error) {
                errors.push(attempt.action + ': ' + (error instanceof Error ? error.message : String(error)));
            }
        }
        throw new Error('列群文件失败（该 NapCat 版本可能不支持群文件接口）：' + errors.join('；'));
    };
    const sizeText = (bytes) => {
        const value = bytes ?? 0;
        if (value >= 1024 * 1024)
            return Math.round(value / 1024 / 1024) + 'MB';
        return Math.max(1, Math.round(value / 1024)) + 'KB';
    };
    ctx.tools.register(defineTool({
        name: 'napcat_list_group_files',
        description: '列出 QQ 群文件（可选按关键字模糊过滤）。用于"看看群文件里有哪些/有没有 XX 文件"。',
        parameters: {
            group_id: { type: 'string', description: '群号；省略=当前群会话' },
            keyword: { type: 'string', description: '可选：按文件名模糊过滤' },
        },
        output: textOutput(),
        isConcurrencySafe: () => true,
        execute: async (args, exec) => {
            const input = args;
            const groupId = resolveGroup(input.group_id, exec);
            const files = await listGroupFiles(groupId);
            if (files.length === 0)
                return '群 ' + groupId + ' 的文件列表是空的（或 NapCat 没返回）';
            const keyword = typeof input.keyword === 'string' && input.keyword.trim() !== '' ? input.keyword.trim() : '';
            const chosen = keyword === ''
                ? files.map(file => ({ item: file, score: 1 }))
                : rankByFileName(files, keyword, file => String(file.file_name ?? ''));
            if (chosen.length === 0) {
                return '群 ' + groupId + ' 里没有匹配「' + keyword + '」的文件；现有文件：\n' + files.slice(0, 15).map((file, index) => (index + 1) + '. ' + String(file.file_name ?? '?')).join('\n');
            }
            const lines = chosen.slice(0, 20).map((entry, index) => {
                const file = entry.item;
                return (index + 1) + '. ' + String(file.file_name ?? '?') + '  (' + sizeText(file.file_size) + ')  file_id=' + String(file.file_id ?? '');
            });
            return '群 ' + groupId + ' 匹配到 ' + chosen.length + ' 个文件：\n' + lines.join('\n');
        },
    }));
    ctx.tools.register(defineTool({
        name: 'napcat_fetch_group_file',
        description: '把 QQ 群文件下载到本地供阅读。可用 file_id 精确定位，或给（可能不完整的）文件名做模糊匹配；匹配到多个会退回候选清单。',
        parameters: {
            name: { type: 'string', description: '文件名（可以只写一部分，会模糊匹配）' },
            file_id: { type: 'string', description: '精确的 file_id（从 napcat_list_group_files 拿到）' },
            group_id: { type: 'string', description: '群号；省略=当前群会话' },
        },
        output: textOutput(),
        isConcurrencySafe: () => true,
        execute: async (args, exec) => {
            const input = args;
            const groupId = resolveGroup(input.group_id, exec);
            const files = await listGroupFiles(groupId);
            if (files.length === 0)
                throw new Error('群 ' + groupId + ' 的文件列表为空，拿不到要下载的文件');
            let target;
            if (typeof input.file_id === 'string' && input.file_id.trim() !== '') {
                const wantedId = input.file_id.trim();
                target = files.find(file => String(file.file_id ?? '') === wantedId);
                if (target === undefined)
                    throw new Error('群 ' + groupId + ' 里没有 file_id=' + input.file_id);
            }
            else {
                const query = typeof input.name === 'string' ? input.name.trim() : '';
                if (query === '')
                    throw new Error('请给 name（可用部分文件名）或 file_id');
                const ranked = rankByFileName(files, query, file => String(file.file_name ?? ''));
                if (ranked.length === 0) {
                    throw new Error('群 ' + groupId + ' 里没有匹配「' + query + '」的文件；现有：' + files.slice(0, 10).map(file => String(file.file_name ?? '?')).join('、'));
                }
                if (ranked.length > 1 && (ranked[1]?.score ?? 0) === ranked[0]?.score) {
                    const candidates = ranked.filter(entry => entry.score === ranked[0]?.score).slice(0, 8);
                    return '「' + query + '」匹配到多个同名/近似文件，请指定 file_id：\n' + candidates.map((entry, index) => (index + 1) + '. ' + String(entry.item.file_name ?? '?') + '  file_id=' + String(entry.item.file_id ?? '')).join('\n');
                }
                target = ranked[0]?.item;
            }
            if (target === undefined)
                throw new Error('没能定位到目标文件');
            const size = target.file_size ?? 0;
            if (size > maxFileBytes)
                throw new Error('文件太大（' + sizeText(size) + '，上限 ' + sizeText(maxFileBytes) + '）');
            const urlData = await conn.call('get_group_file_url', {
                group_id: groupId,
                file_id: String(target.file_id ?? ''),
                busid: target.busid ?? 102,
            });
            const url = urlData?.url;
            if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) {
                throw new Error('get_group_file_url 没返回可下载的 http 链接（NapCat 可能只给了本机路径）');
            }
            const dir = await ensureTempDir();
            const saved = await downloadToFile(url, dir, String(target.file_name ?? 'group-file'), maxFileBytes);
            const fileName = String(target.file_name ?? 'group-file');
            return '已下载群文件「' + fileName + '」（' + sizeText(saved.bytes) + '）\n[文件: ' + saved.path + ']';
        },
    }));
    // ── 人物卡 / 性格倾向 ──────────────────────────────────────────────────
    ctx.tools.register(defineTool({
        name: 'napcat_persona',
        description: '查看本群的人物卡与最近的性格倾向，或追加一条性格倾向。action=list 看概况；action=traits 只看倾向；action=cards 列出可用人物卡；action=trait 追加（模型发现自己对某类话题有稳定反应时调用，每轮最多 1 条）。',
        parameters: {
            action: { type: 'string', required: true, description: 'list / traits / trait / state / self / diary / know / know-read / know-write / relation' },
            title: { type: 'string', description: 'action=know-read/know-write 的页面标题' },
            text: { type: 'string', description: 'action=trait/self/diary 的文本' },
            date: { type: 'string', description: 'action=diary 的日期 YYYY-MM-DD（缺省今天）' },
            chat_id: { type: 'string', description: '可选：private:<QQ> 或 group:<群号>（缺省=当前会话）' },
        },
        output: textOutput(),
        isConcurrencySafe: () => true,
        execute: async (args, exec) => {
            const input = args;
            const action = String(input.action ?? 'list');
            const target = resolveChat(input.chat_id, exec);
            const key = target.kind + ':' + target.id;
            if (deps.personaDigest === undefined || deps.personaTrait === undefined || deps.personaCard === undefined) {
                return '人物卡功能未就绪（宿主里缺少 Bridge 注入）';
            }
            if (action === 'cards') {
                return '可用人物卡：' + (deps.personaCards === undefined ? '（未知）' : deps.personaCards().join(' / '))
                    + '\n切换方式：设置页「用哪张人物卡」填名字（或放 ~/.dsh/dsh-napcat/persona/<名字>.json）。';
            }
            if (action === 'know') {
                const data = await deps.personaKnow?.(key);
                if (data === undefined)
                    return '认识页不可用';
                const lines = [];
                lines.push('认识页：' + (data.pages.length === 0 ? '（还没有）' : data.pages.map(page => '[[' + page.title + ']]').join(' ')));
                lines.push('关系：' + (data.relations.length === 0 ? '（还没有）' : data.relations.map(item => item.name + ' 熟' + String(Math.round(item.closeness)) + '/5').join('、')));
                return lines.join('\n');
            }
            if (action === 'know-read') {
                const title = String(input.title ?? input.text ?? '').trim();
                if (title === '')
                    return '标题是空的';
                const content = await deps.personaKnowRead?.(key, title);
                return content === undefined || content === '' ? '没有这一页：' + title : '[[' + title + ']]\n' + content;
            }
            if (action === 'know-write') {
                const title = String(input.title ?? '').trim();
                const content = String(input.text ?? '').trim();
                if (title === '' || content === '')
                    return '标题和内容都要有';
                await deps.personaKnowWrite?.(key, title, content);
                return '已写入认识页：[[' + title + ']]';
            }
            if (action === 'relation') {
                const name = String(input.text ?? input.title ?? '').trim();
                if (name === '')
                    return '要查谁？';
                const rel = await deps.personaRelation?.(key, name);
                return rel === undefined ? '还没有对 ' + name + ' 的关系记录' : name + '：熟 ' + String(Math.round(rel.closeness)) + '/5，' + (rel.feel === '' ? '最近没什么特别' : rel.feel);
            }
            if (action === 'state') {
                const state = await deps.personaState?.(key);
                if (state === undefined)
                    return '人格状态不可用';
                const mood = state.mood.mood >= 4 ? '心情不错' : state.mood.mood <= 2 ? '有点不爽' : '心情一般';
                const energy = state.mood.energy >= 4 ? '精力还行' : state.mood.energy <= 2 ? '有点累' : '精力一般';
                const lines = ['状态：' + mood + '｜' + energy + (state.mood.reason === '' ? '' : '（' + state.mood.reason + '）')];
                lines.push('自我：' + (state.self.trim() === '' ? '（还没写）' : state.self.trim()));
                lines.push('最近日记：' + (state.diaries.length === 0 ? '（还没写）' : state.diaries.map((d) => d.date + ' ' + d.text).join(' / ')));
                return lines.join('\n');
            }
            if (action === 'self') {
                const text = String(input.text ?? '').trim();
                if (text === '')
                    return 'self 是空的';
                await deps.personaSetSelf?.(key, text);
                return '已更新自我（' + key + '）';
            }
            if (action === 'diary') {
                const text = String(input.text ?? '').trim();
                if (text === '')
                    return '日记是空的';
                await deps.personaWriteDiary?.(key, text, input.date);
                return '已写日记（' + key + '）';
            }
            if (action === 'trait') {
                const text = String(input.text ?? '').trim();
                if (text === '')
                    return '要记的倾向是空的';
                const traits = await deps.personaTrait(key, text);
                return '已记下。当前性格倾向：\n' + (traits.length === 0 ? '（还没有）' : traits.map(x => '- ' + x).join('\n'));
            }
            const digest = await deps.personaDigest(key);
            if (action === 'traits') {
                return digest.traits.length === 0 ? '这个群还没有积累性格倾向。' : digest.traits.map(x => '- ' + x).join('\n');
            }
            const card = deps.personaCard();
            const aliasText = (card.aliases ?? []).filter(a => a !== card.name);
            return '人物卡：' + card.name + (aliasText.length > 0 ? '（别名：' + aliasText.join('、') + '）' : '')
                + '\n性格：' + (card.personality === '' ? '（未设置）' : card.personality)
                + '\n最近性格倾向：' + (digest.traits.length === 0 ? '（还没有）' : digest.traits.join('；'));
        },
    }));
    // ── 记忆空间登记 ──────────────────────────────────────────────────────────
    ctx.tools.register(defineTool({
        name: 'napcat_memory_space',
        description: '把本群/私聊的 mnemon 记忆空间 id 登记给插件（插件记到本地缓存，之后自动带进上下文）。',
        parameters: {
            group_id: { type: 'string', description: '群号；私聊可省略（改用 user_id）' },
            user_id: { type: 'string', description: '私聊对方 QQ 号；群聊可省略' },
            space_id: { type: 'string', description: 'mnemon 记忆空间 id' },
        },
        output: textOutput(),
        isConcurrencySafe: () => false,
        execute: async (args, exec) => {
            const input = args;
            const spaceId = (input.space_id ?? '').trim();
            if (spaceId === '')
                throw new Error('需要 space_id');
            const sessionId = exec?.agent?.session?.id;
            const derived = sessionId === undefined || keyForSession === undefined ? undefined : keyForSession(String(sessionId));
            const groupId = (input.group_id ?? (derived?.startsWith('group:') === true ? derived.slice(6) : '')).trim();
            if (groupId !== '') {
                await deps.rememberSpace?.('group:' + groupId, spaceId);
                return '已登记：group:' + groupId + ' → ' + spaceId + '（之后自动注入给模型）';
            }
            const userId = (input.user_id ?? (derived?.startsWith('private:') === true ? derived.slice(8) : '')).trim();
            if (userId === '')
                throw new Error('需要 group_id 或 user_id（当前会话身份未知）');
            await deps.rememberSpace?.('private:' + userId, spaceId);
            return '已登记：private:' + userId + ' → ' + spaceId + '（之后自动注入给模型）';
        },
    }));
    if (deps.memeSearch !== undefined) {
        ctx.tools.register(defineTool({
            name: 'napcat_meme_search',
            description: '在本机表情图库里按描述查可用表情，返回候选描述（caption）与分类。查到后回复里写 [表情: 候选描述原文] 就能精确发出那张图。',
            parameters: {
                query: { type: 'string', required: true, description: '描述/情绪关键词，如「害羞」「摸鱼」「无语」' },
                limit: { type: 'number', description: '最多返回几条（默认 5，最多 10）' },
            },
            output: textOutput(),
            isConcurrencySafe: () => true,
            execute: async (args) => {
                const input = args;
                const limit = Math.min(10, Math.max(1, Math.floor(Number(input.limit ?? 5) || 5)));
                const hits = await deps.memeSearch(String(input.query ?? ''), limit);
                if (hits.length === 0)
                    return '没查到匹配的表情；可以换个说法，或用 napcat_meme_catalog 看分类。';
                return hits.map(hit => '- ' + hit.caption + '（分类 ' + hit.tag + '）').join('\n');
            },
        }));
    }
    if (deps.memeCatalog !== undefined) {
        ctx.tools.register(defineTool({
            name: 'napcat_meme_catalog',
            description: '列出本机表情图库的分类、张数与示例描述（想知道"有哪些图"时用）。',
            parameters: {},
            output: textOutput(),
            isConcurrencySafe: () => true,
            execute: async () => {
                const catalog = await deps.memeCatalog();
                if (catalog.length === 0)
                    return '表情图库是空的（检查 memeEnabled / memeDirs）。';
                const total = catalog.reduce((sum, entry) => sum + entry.count, 0);
                const lines = catalog.map(entry => entry.tag + '(' + entry.count + ')' + (entry.samples.length > 0 ? '：' + entry.samples.join(' / ') : ''));
                return '共 ' + total + ' 张\n' + lines.join('\n');
            },
        }));
    }
    // ── 订阅（平台无关：数据来源由 provider 决定）──────────────────────────
    if (deps.subscriptions !== undefined) {
        const { registry, store } = deps.subscriptions;
        ctx.tools.register(defineTool({
            name: 'napcat_subscribe',
            description: '订阅一个博主/UP 的新内容（视频/动态），推送目标默认是当前会话。支持哪些平台由已安装的数据源决定。',
            parameters: {
                target: { type: 'string', required: true, description: '名字 / id / 主页链接（例如 B 站的 UP 名或 mid）' },
                types: { type: 'string', description: '订阅类型，逗号分隔：video,dynamic（默认 video,dynamic）' },
                chat_id: { type: 'string', description: '推送目标：private:<QQ号> 或 group:<群号>；省略=当前会话' },
            },
            output: textOutput(),
            isConcurrencySafe: () => false,
            execute: async (args, exec) => {
                const input = args;
                try {
                    const target = resolveChat(input.chat_id, exec);
                    const chatKey = target.kind + ':' + target.id;
                    await store.load();
                    const matched = await registry.resolveTarget(input.target);
                    if (matched === undefined) {
                        return '没有可用的数据源：当前没有任何插件能提供订阅数据（搜索/解析类功能不受影响）。';
                    }
                    const { provider, resolved } = matched;
                    const types = (input.types ?? 'video,dynamic')
                        .split(/[,，]/)
                        .map(item => item.trim())
                        .filter((item) => item === 'video' || item === 'dynamic');
                    const result = await store.upsert({
                        provider: provider.id,
                        key: resolved.key,
                        name: resolved.name,
                        types: types.length > 0 ? types : ['video'],
                        groups: [chatKey],
                        ...(resolved.latestPubdate === undefined ? {} : { lastSeenPubdate: resolved.latestPubdate }),
                    });
                    return (result.created ? '已订阅：' : '已更新订阅：') + resolved.name
                        + '\n数据源：' + provider.label
                        + '\n类型：' + result.subscription.types.join(',')
                        + '\n推送目标：' + chatKey;
                }
                catch (error) {
                    return '订阅失败：' + (error instanceof Error ? error.message : String(error));
                }
            },
        }));
        ctx.tools.register(defineTool({
            name: 'napcat_unsubscribe',
            description: '取消订阅（按名字/id，或只取消当前会话的推送）。',
            parameters: {
                target: { type: 'string', required: true, description: '订阅 id（如 bili:37663924）或名字的一部分' },
                chat_id: { type: 'string', description: '只取消这个会话的推送；省略=当前会话' },
            },
            output: textOutput(),
            isConcurrencySafe: () => false,
            execute: async (args, exec) => {
                const input = args;
                await store.load();
                const subs = store.list();
                const raw = input.target.trim();
                const matched = subs.find(item => item.id === raw)
                    ?? subs.find(item => item.name === raw)
                    ?? subs.find(item => item.name.includes(raw));
                if (matched === undefined)
                    return '没有找到这个订阅：' + raw;
                const target = resolveChat(input.chat_id, exec);
                const chatKey = target.kind + ':' + target.id;
                const removed = await store.remove({ id: matched.id, group: chatKey });
                if (removed > 0)
                    return '已取消 ' + matched.name + ' 对 ' + chatKey + ' 的推送。';
                const gone = await store.remove({ id: matched.id });
                return gone > 0 ? '已删除订阅：' + matched.name : '操作失败：没有找到订阅';
            },
        }));
        ctx.tools.register(defineTool({
            name: 'napcat_subscriptions',
            description: '列出订阅（默认只看当前会话的）以及待推送内容。',
            parameters: {
                chat_id: { type: 'string', description: '只看这个会话的订阅；省略=当前会话' },
                all: { type: 'boolean', description: 'true=列出全部会话的订阅' },
            },
            output: textOutput(),
            isConcurrencySafe: () => true,
            execute: async (args, exec) => {
                const input = args;
                await store.load();
                let chatKey = '';
                if (input.all !== true) {
                    try {
                        const target = resolveChat(input.chat_id, exec);
                        chatKey = target.kind + ':' + target.id;
                    }
                    catch {
                        chatKey = '';
                    }
                }
                const subs = store.list().filter(item => chatKey === '' || item.groups.includes(chatKey));
                const lines = [];
                if (subs.length === 0)
                    lines.push(chatKey === '' ? '还没有任何订阅。' : chatKey + ' 还没有订阅。');
                else {
                    lines.push('订阅 ' + String(subs.length) + ' 个：');
                    for (const item of subs) {
                        const next = new Date(item.nextCheckAt).toLocaleTimeString('zh-CN', { hour12: false });
                        lines.push('· ' + item.name + '（' + item.provider + ' · ' + item.types.join('/') + ' · 下次 ' + next + '）');
                    }
                }
                if (chatKey !== '') {
                    const pending = store.pending('napcat:' + chatKey, 10, chatKey);
                    lines.push('');
                    lines.push(pending.length === 0 ? '待推送：无' : '待推送 ' + String(pending.length) + ' 条：');
                    for (const item of pending)
                        lines.push('· [' + item.subName + '] ' + item.title + (item.url === '' ? '' : ' → ' + item.url));
                }
                return lines.join('\n');
            },
        }));
    }
    // ---- 语音（与 dsh-tts 组合，2026-11-05）----
    ctx.tools.register(defineTool({
        name: 'napcat_send_voice',
        description: '给 QQ 会话发一条语音。可以直接给文字（用 dsh-tts 合成）或给已有音频文件路径。省略 chat_id 时发到当前会话。',
        parameters: {
            text: { type: 'string', description: '要说的话（交给 dsh-tts 合成，需要装了 dsh-tts）' },
            path: { type: 'string', description: '已有音频文件路径（mp3/wav/amr，可选；给了就不合成）' },
            chat_id: { type: 'string', description: '目标会话：private:<QQ号> 或 group:<群号>；省略=当前会话' },
        },
        output: textOutput(),
        isConcurrencySafe: () => false,
        execute: async (args, exec) => {
            const input = args;
            if (voice.enabled !== true)
                return '语音发送已关闭（设置页「语音」段里的开关）';
            const target = resolveChat(input.chat_id, exec);
            let filePath = typeof input.path === 'string' ? input.path.trim() : '';
            let how = '本地音频';
            if (filePath === '') {
                const text = typeof input.text === 'string' ? input.text.trim() : '';
                if (text === '')
                    return '要给 text（说的话）或 path（音频文件）。';
                const tts = ctx.get?.('dshTts');
                if (tts?.synthesize === undefined) {
                    return '没有可用的语音合成：装 dsh-tts 并把引擎设成 edge 或 volc（浏览器引擎没有音频文件，发不了 QQ 语音）。';
                }
                try {
                    const made = await tts.synthesize(text, {
                        source: 'napcat',
                        ...(voice.ttsVoice === '' ? {} : { voice: voice.ttsVoice }),
                    });
                    filePath = made.path;
                    how = 'dsh-tts/' + made.provider + ' 合成';
                }
                catch (error) {
                    return '语音合成失败：' + (error instanceof Error ? error.message : String(error));
                }
            }
            let base64;
            try {
                const buffer = await readFile(filePath);
                if (buffer.length === 0)
                    return '音频文件是空的：' + filePath;
                if (buffer.length > DEFAULT_MAX_FILE_BYTES)
                    return '音频文件太大（> ' + String(DEFAULT_MAX_FILE_BYTES) + ' 字节）';
                base64 = buffer.toString('base64');
            }
            catch (error) {
                return '读音频文件失败：' + (error instanceof Error ? error.message : String(error));
            }
            try {
                const id = await sendSegments(target, [{ type: 'record', data: { file: 'base64://' + base64 } }]);
                log('info', '已发送语音到 ' + target.kind + ':' + target.id + '（' + how + '）');
                return '已发送语音到 ' + target.kind + ':' + target.id + '（' + how + '，' + String(Math.round(base64.length * 0.75 / 1024)) + 'KB）'
                    + (id === undefined ? '' : '，message_id: ' + id);
            }
            catch (error) {
                const message = error instanceof Error ? error.message : String(error);
                log('warn', '发送语音失败: ' + message);
                return '发送语音失败：' + message;
            }
        },
    }));
}
