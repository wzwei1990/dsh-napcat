/** 群/私聊记忆：一群一目录隔离 + 最近消息缓冲；长期记忆走 mnemon（失败则落本地 notes.md）。 */
import { appendFile, mkdir, readdir, readFile, rename, stat as fsStat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { mergeItem, pruneItems, topItems } from './memscore.js';
const RECENT_FILE = 'recent.jsonl';
const SPACE_FILE = 'space.json';
const NOTES_FILE = 'notes.md';
/** 安全审计流水（危险请求的拒绝/放行）。 */
const AUDIT_FILE = 'audit.jsonl';
const SUMMARY_FILE = 'summary.json';
const SUMMARY_LEGACY = 'summary.jsonl';
const FACTS_FILE = 'facts.json';
const ITEMS_FILE = 'items.json';
const ARCHIVE_FILE = 'archive.json';
const ARCHIVE_BATCH_FILE = 'archive-pending.jsonl';
const PEOPLE_FILE = 'people.json';
/** 从任意返回值里捞出文本（工具结果结构可能变，尽量宽松）。 */
function collectText(value, depth = 0) {
    if (depth > 6 || value === null || value === undefined)
        return '';
    if (typeof value === 'string')
        return value;
    if (Array.isArray(value))
        return value.map(item => collectText(item, depth + 1)).filter(part => part !== '').join('\n');
    if (typeof value === 'object') {
        const record = value;
        for (const key of ['text', 'content', 'value', 'result']) {
            if (record[key] !== undefined) {
                const text = collectText(record[key], depth + 1);
                if (text !== '')
                    return text;
            }
        }
    }
    return '';
}
/** 从工具返回值里递归找 memoryBodyId / id（先试 JSON，再退回正则）。 */
function findId(raw) {
    const walk = (value, depth = 0) => {
        if (depth > 6 || value === null || value === undefined)
            return undefined;
        if (Array.isArray(value)) {
            for (const item of value) {
                const found = walk(item, depth + 1);
                if (found !== undefined)
                    return found;
            }
            return undefined;
        }
        if (typeof value === 'object') {
            const record = value;
            for (const key of ['memoryBodyId', 'memoryBody', 'id']) {
                const candidate = record[key];
                if (typeof candidate === 'string' && candidate !== '')
                    return candidate;
            }
            for (const nested of Object.values(record)) {
                const found = walk(nested, depth + 1);
                if (found !== undefined)
                    return found;
            }
        }
        return undefined;
    };
    try {
        const found = walk(JSON.parse(raw));
        if (found !== undefined)
            return found;
    }
    catch {
        // 不是 JSON，退回正则
    }
    const match = /"memoryBodyId"\s*:\s*"([^"]+)"/.exec(raw) ?? /"id"\s*:\s*"([^"]+)"/.exec(raw);
    return match?.[1];
}
/** 从空间目录文本里按名字找 id（JSON 优先，失败退回正则）。 */
function findIdByName(raw, name) {
    try {
        const parsed = JSON.parse(raw);
        const found = parsed.items?.find(item => item.name === name);
        if (found?.id !== undefined && found.id !== '')
            return found.id;
    }
    catch {
        // 不是 JSON
    }
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const match = new RegExp('"id"\\s*:\\s*"([^"]+)"\\s*,\\s*"name"\\s*:\\s*"' + escaped + '"').exec(raw);
    return match?.[1];
}
/** 解析 group:<群号>=<id> 多行配置。 */
export function parseSpaceMap(raw) {
    const map = {};
    for (const line of raw.split(/\r?\n/)) {
        const match = /^\s*(group|private):(\d+)\s*=\s*(\S+)\s*$/.exec(line);
        if (match !== null)
            map[match[1] + ':' + match[2]] = match[3];
    }
    return map;
}
export class MemoryStore {
    opts;
    constructor(opts) {
        this.opts = opts;
    }
    /** 2 秒热缓存：一轮注入会多次读 items/recent，避免重复 IO */
    itemsCache = new Map();
    recentCache = new Map();
    /** 每个聊天一个目录：memory/group-<号> / memory/private-<QQ> */
    dirFor(chatKey) {
        return join(this.opts.root, chatKey.replace(':', '-'));
    }
    async ensureDir(chatKey) {
        const dir = this.dirFor(chatKey);
        await mkdir(dir, { recursive: true });
        return dir;
    }
    /** 用注册表直接调工具（插件掌握时机，不依赖模型）。 */
    async callTool(name, args, agent) {
        const registry = this.opts.ctx?.tools;
        if (registry?.execute === undefined)
            throw new Error('宿主没有 tools.execute');
        const result = await registry.execute({
            callId: 'napcat-mem-' + Date.now().toString(36),
            name,
            arguments: args,
            agent,
            // 宿主 prepareExecution 会读 exec.signal.aborted，不传就抛 TypeError
            signal: new AbortController().signal,
        });
        return collectText(result);
    }
    /** 把工具原始返回写进 _debug.log（排查解析问题用）。 */
    dumpRaw(label, raw) {
        void mkdir(this.opts.root, { recursive: true })
            .then(() => appendFile(join(this.opts.root, '_debug.log'), new Date().toISOString() + ' [' + label + '] ' + raw.slice(0, 800).replace(/\s+/g, ' ') + '\n', 'utf8'))
            .catch(() => undefined);
    }
    /** 记忆相关失败：warn 到控制台 + 追加到 memory/_debug.log，便于事后定位。 */
    reportFailure(what, error) {
        const reason = error instanceof Error ? error.message : String(error);
        this.opts.log('warn', what + ': ' + reason);
        void mkdir(this.opts.root, { recursive: true })
            .then(() => appendFile(join(this.opts.root, '_debug.log'), new Date().toISOString() + ' ' + what + ': ' + reason + '\n', 'utf8'))
            .catch(() => undefined);
    }
    /** 拿到（或创建）本聊天的 mnemon 空间 id；失败返回 undefined（自动退化为文件记忆）。 */
    async ensureSpace(chatKey, agent) {
        if (this.opts.backend === 'file')
            return undefined;
        // mnemon 的记忆操作要求"本轮 turn 的 View"，插件在轮次外调用会被拒 →
        // 空间 id 必须由用户在配置里给出（memorySpaces），插件不再自己创建/查询。
        const configured = parseSpaceMap(this.opts.spaces ?? '')[chatKey];
        if (configured !== undefined && configured !== '')
            return configured;
        try {
            const cached = JSON.parse(await readFile(join(this.dirFor(chatKey), SPACE_FILE), 'utf8'));
            if (typeof cached.id === 'string' && cached.id !== '')
                return cached.id;
        }
        catch {
            // 无缓存
        }
        return undefined;
        try {
            const dir = await this.ensureDir(chatKey);
            return undefined;
        }
        catch (error) {
            this.reportFailure('记忆空间不可用，退化为本地笔记', error);
            return undefined;
        }
    }
    /** 埋点：把 agent 的会话事件尾部写进 _debug.log，用于排查 mnemon 的 turn/View 绑定。 */
    async dumpTurnState(chatKey, agent) {
        try {
            const session = agent?.session;
            const events = session?.snapshotEvents?.() ?? [];
            const tail = events.slice(-8).map(event => event.type + (typeof event.data?.turn === 'number' ? '(' + event.data.turn + ')' : ''));
            let open;
            for (const event of events) {
                if (event.type === 'turn/start' && typeof event.data?.turn === 'number')
                    open = event.data.turn;
                else if (event.type === 'turn/end' && event.data?.turn === open)
                    open = undefined;
            }
            this.dumpRaw('turn-state', 'session=' + String(session?.id) + ' openTurn=' + String(open) + ' tail=' + tail.join(' | '));
        }
        catch (error) {
            this.dumpRaw('turn-state 失败', error instanceof Error ? error.message : String(error));
        }
    }
    /** 登记空间 id（供 napcat_memory_space 工具调用）。 */
    /** 读已登记的 mnemon 空间 id（没有就 undefined）。 */
    async readSpaceId(chatKey) {
        try {
            const raw = await readFile(join(this.dirFor(chatKey), SPACE_FILE), 'utf8');
            const parsed = JSON.parse(raw);
            return typeof parsed.id === 'string' && parsed.id !== '' ? parsed.id : undefined;
        }
        catch {
            return undefined;
        }
    }
    async saveSpace(chatKey, spaceId) {
        const dir = await this.ensureDir(chatKey);
        await writeFile(join(dir, SPACE_FILE), JSON.stringify({ id: spaceId }, null, 2), 'utf8');
    }
    /** 写一条长期记忆：优先 mnemon，失败落 notes.md。 */
    async remember(chatKey, content, agent, tags = []) {
        const text = content.trim();
        if (text === '')
            throw new Error('记忆内容为空');
        const id = await this.ensureSpace(chatKey, agent);
        if (id !== undefined) {
            try {
                await this.callTool('mnemon_remember', {
                    content: text,
                    category: 'fact',
                    importance: 3,
                    memoryBodyId: id,
                    tags: ['napcat', ...tags],
                    source: 'user',
                }, agent);
                return '已写入本群长期记忆（mnemon）';
            }
            catch (error) {
                this.reportFailure('mnemon 写入失败，落本地笔记', error);
            }
        }
        const dir = await this.ensureDir(chatKey);
        await appendFile(join(dir, NOTES_FILE), '- [' + new Date().toISOString() + '] ' + text.replace(/\s+/g, ' ') + '\n', 'utf8');
        return '已写入本群笔记（本地文件）';
    }
    /** 召回与本群相关的内容（query 用最近对话摘要）。 */
    async recall(chatKey, query, agent) {
        if (query.trim() === '')
            return '';
        // mnemon 的读取要求本轮 View，插件在轮次外调用必失败（会返回 Error 文本）→ 交给模型轮内显式回忆
        if (this.opts.backend === 'mnemon')
            return '';
        const id = await this.ensureSpace(chatKey, agent);
        if (id !== undefined) {
            try {
                const text = await this.callTool('mnemon_recall', { query, memoryBodyIds: [id], limit: 3 }, agent);
                if (text.trim() !== '')
                    return text.trim();
            }
            catch (error) {
                this.opts.log('debug', 'mnemon 召回失败: ' + (error instanceof Error ? error.message : String(error)));
            }
        }
        // 落本地笔记兜底：取最近 20 行里与 query 关键词有交集的
        try {
            const notes = await readFile(join(this.dirFor(chatKey), NOTES_FILE), 'utf8');
            const lines = notes.split('\n').filter(line => line.startsWith('- '));
            const matched = lines.filter(line => query.split(/\s+/).some(word => word.length > 1 && line.includes(word)));
            return matched.slice(-3).join('\n');
        }
        catch {
            return '';
        }
    }
    /**
     * 追加一条最近消息（滚动保留；与已有同一条消息（5 秒内同内容）会合并而不是重复追加）。
     *
     * 关于占位符（[图片] / [表情包] / [视频(12秒)] …）：
     * 它们**不是噪音**，是"有人发了什么"的唯一线索，不能丢，能补的信息尽量补：
     * - 图片：带缓存路径就写 `[图片:napcat-inbox/…]`（模型能 read_image 回看）
     * - 表情包：同一人连续多张折叠成 `[表情包×3]`（见 collapseStickers），避免刷屏
     * - 视频/语音：`[视频(12秒)]` / `[语音(3秒) 转写：…]` 本身带时长/内容
     */
    async appendRecent(chatKey, entry) {
        const text = entry.text
            .trim()
            .replace(/(?:\[表情包\]\s*){2,}/g, token => '[表情包×' + String((token.match(/\[表情包\]/g) ?? []).length) + ']');
        if (text === '')
            return;
        try {
            await this.mergeInto(chatKey, [{
                    t: entry.at ?? Date.now(),
                    nick: entry.nick.slice(0, 24),
                    text: text.slice(0, 500),
                }]);
        }
        catch (error) {
            this.opts.log('debug', '记录群消息失败: ' + (error instanceof Error ? error.message : String(error)));
        }
    }
    /** 形如 `[表情包]` / `[表情包×3]` 的行（连续表情包折叠用） */
    static isStickerRow(row) {
        return /^\[表情包(?:×\d+)?\]$/.test(row.text.trim());
    }
    /**
     * 把同一人 60 秒内的连续表情包行折叠成一条 `[表情包×N]`：
     * 群友连发三张贴纸时，历史里只留「他连发了三个表情包」，比三行占位符有用得多。
     */
    collapseStickers(rows) {
        const out = [];
        for (const row of rows) {
            const prev = out[out.length - 1];
            if (prev !== undefined &&
                MemoryStore.isStickerRow(prev) &&
                MemoryStore.isStickerRow(row) &&
                prev.nick === row.nick &&
                Math.abs(row.t - prev.t) <= 60_000) {
                const prevCount = Number(/×(\d+)/.exec(prev.text)?.[1] ?? '1');
                const rowCount = Number(/×(\d+)/.exec(row.text)?.[1] ?? '1');
                prev.text = '[表情包×' + String(prevCount + rowCount) + ']';
                prev.t = Math.min(prev.t, row.t);
                continue;
            }
            out.push({ ...row });
        }
        return out;
    }
    /**
     * 把若干行合并进 recent.jsonl（append 与预热共用）。
     * 判重：同一「5 秒时间窗 + 归一化内容」视为同一条（历史接口秒级 / 实时毫秒级 / [图片] vs [图片:文件名]）。
     * 合并时保留更完整的那条（有昵称优先，其次文本更长）。
     */
    async mergeInto(chatKey, incoming) {
        if (incoming.length === 0)
            return 0;
        const dir = await this.ensureDir(chatKey);
        const path = join(dir, RECENT_FILE);
        const normText = (text) => text.replace(/\[图片:[^\]]*\]/g, '[图片]').trim();
        /**
         * 合并同一条消息的两份记录：**逐字段取优**（不是整行二选一）。
         * - 时间取更早的（更接近消息本身的时间）
         * - 昵称取非空的那个（避免被空昵称顶掉）
         * - 文本取更长的那个（避免把 [图片:<文件名>] 降级成 [图片]，丢掉缓存引用）
         */
        const better = (left, right) => {
            const rich = (nick) => nick !== '' && nick !== '?';
            return {
                t: Math.min(left.t, right.t),
                nick: rich(left.nick) && !rich(right.nick) ? left.nick : rich(right.nick) && !rich(left.nick) ? right.nick : left.nick,
                text: right.text.length > left.text.length ? right.text : left.text,
            };
        };
        const rows = [];
        try {
            const existing = await readFile(path, 'utf8');
            for (const line of existing.split('\n')) {
                if (line.trim() === '')
                    continue;
                try {
                    const row = JSON.parse(line);
                    if (typeof row.t === 'number')
                        rows.push(row);
                }
                catch {
                    // 坏行跳过
                }
            }
        }
        catch {
            // 文件还不存在
        }
        const before = rows.length;
        let added = 0;
        for (const row of incoming) {
            // 同内容 + 5 秒内 → 合并
            // 判重必须带昵称：群里两个人前后脚发同一句话（尤其 [图片]/[表情包] 这类占位符）不是同一条消息
            const index = MemoryStore.isStickerRow(row)
                ? -1
                : rows.findIndex(existing => existing.nick === row.nick && normText(existing.text) === normText(row.text) && Math.abs(existing.t - row.t) <= 5000);
            if (index >= 0)
                rows[index] = better(rows[index], row);
            else {
                rows.push(row);
                added += 1;
            }
        }
        rows.sort((left, right) => left.t - right.t);
        // 自检压缩：把历史遗留的"同内容 + 5 秒内"重复行也合并掉（清洗旧数据用）
        const compacted = [];
        for (const row of rows) {
            const last = compacted[compacted.length - 1];
            if (last !== undefined && !MemoryStore.isStickerRow(row) && last.nick === row.nick && normText(last.text) === normText(row.text) && Math.abs(row.t - last.t) <= 5000) {
                compacted[compacted.length - 1] = better(last, row);
            }
            else {
                compacted.push(row);
            }
        }
        // 再把同一人 60 秒内连发的表情包折叠成 [表情包×N]（补全信息，同时避免历史被贴纸刷屏）
        const kept = this.collapseStickers(compacted).slice(-this.opts.recentLimit);
        const payload = kept.map(row => JSON.stringify(row)).join('\n') + '\n';
        const tmp = path + '.tmp';
        await writeFile(tmp, payload, 'utf8');
        await rename(tmp, path);
        this.recentCache.delete(chatKey);
        // 返回"真正新增的条数"（原来用 kept.length - before，缓冲满了永远是 0，日志误导）
        return added;
    }
    /**
     * 预热：把历史消息**合并**进 recent（按 时间+内容 去重；旧记录里昵称为空而新数据有昵称时自动补全）。
     * 注意：绝不能覆盖——否则每次"缓冲过期"都会把之前攒的几十上百条历史顶掉。
     */
    async seedRecent(chatKey, entries) {
        if (entries.length === 0)
            return 0;
        return this.mergeInto(chatKey, entries.map(entry => ({
            t: entry.at ?? Date.now(),
            nick: entry.nick.slice(0, 24),
            text: entry.text.slice(0, 500),
        })));
    }
    /** 读最近 N 条的时间戳（启动后用它初始化"有人在聊"的滑动窗口）。 */
    async recentTimestamps(chatKey, limit = 200) {
        try {
            const content = await readFile(join(this.dirFor(chatKey), RECENT_FILE), 'utf8');
            const result = [];
            for (const line of content.split('\n')) {
                if (line.trim() === '')
                    continue;
                try {
                    const row = JSON.parse(line);
                    if (typeof row.t === 'number')
                        result.push(row.t);
                }
                catch {
                    // 坏行跳过
                }
            }
            return result.slice(-limit);
        }
        catch {
            return [];
        }
    }
    /** 缓冲里最新一条的时间戳（毫秒；空=0）。用于判断缓冲是否"过期"。 */
    async recentNewestAt(chatKey) {
        try {
            const content = await readFile(join(this.dirFor(chatKey), RECENT_FILE), 'utf8');
            const lines = content.split('\n').filter(part => part.trim() !== '');
            for (let index = lines.length - 1; index >= 0; index -= 1) {
                try {
                    const parsed = JSON.parse(lines[index]);
                    if (typeof parsed.t === 'number')
                        return parsed.t;
                }
                catch {
                    // 坏行跳过
                }
            }
            return 0;
        }
        catch {
            return 0;
        }
    }
    /** 当前缓冲条数（用于判断是否需要预热）。 */
    async recentCount(chatKey) {
        try {
            const content = await readFile(join(this.dirFor(chatKey), RECENT_FILE), 'utf8');
            return content.split('\n').filter(part => part.trim() !== '').length;
        }
        catch {
            return 0;
        }
    }
    /** 读 recent.jsonl 的原始行（2 秒缓存，一轮注入/日记共用）。 */
    async recentRows(chatKey) {
        const cached = this.recentCache.get(chatKey);
        if (cached !== undefined && Date.now() - cached.at < 2000)
            return cached.rows;
        const rows = [];
        try {
            const content = await readFile(join(this.dirFor(chatKey), RECENT_FILE), 'utf8');
            for (const line of content.split('\n')) {
                if (line.trim() === '')
                    continue;
                try {
                    const parsed = JSON.parse(line);
                    if (typeof parsed.t === 'number')
                        rows.push({ t: parsed.t, nick: parsed.nick ?? '?', text: parsed.text ?? '' });
                }
                catch {
                    // 坏行跳过
                }
            }
        }
        catch {
            // 文件不存在
        }
        this.recentCache.set(chatKey, { at: Date.now(), rows });
        return rows;
    }
    /** 读最近 N 条，返回「昵称: 内容」行。 */
    async readRecent(chatKey, limit) {
        const rows = await this.recentRows(chatKey);
        return rows.slice(-(limit ?? this.opts.injectRecent)).map(parsed => {
            const clock = new Date(parsed.t).toTimeString().slice(0, 5) + ' ';
            return clock + parsed.nick + ': ' + parsed.text;
        });
    }
    /** 原文检索：在 recent.jsonl 里按关键词找原话。 */
    async searchRecent(chatKey, query, limit = 8) {
        const q = query.trim();
        if (q === '')
            return [];
        const rows = await this.recentRows(chatKey);
        return rows
            .filter(row => row.text.includes(q) || row.nick.includes(q))
            .slice(-limit)
            .map(row => new Date(row.t).toLocaleString('zh-CN', { hour12: false }) + ' ' + row.nick + ': ' + row.text);
    }
    /** 有记忆目录的会话 key（group:xxx / private:xxx），用于启动时没有活跃会话也能检查。 */
    async chatKeys() {
        try {
            const entries = await readdir(this.opts.root);
            return entries
                .map(name => /^(group|private)-(.+)$/.exec(name))
                .filter((m) => m !== null)
                .map(m => m[1] + ':' + m[2]);
        }
        catch {
            return [];
        }
    }
    /** 某个时间点之后的最近消息（每日回顾用，不参与归档游标）。 */
    async recentSince(chatKey, sinceMs, limit = 80) {
        const rows = await this.recentRows(chatKey);
        return rows
            .filter(parsed => parsed.t >= sinceMs)
            .slice(-limit)
            .map(parsed => {
            const clock = new Date(parsed.t).toTimeString().slice(0, 5) + ' ';
            return clock + parsed.nick + ': ' + parsed.text;
        });
    }
    // ── 归档：把冷历史蒸馏成摘要 / 人物卡（三层记忆的"温层"）───────────────
    /** 扫描磁盘上遗留的待归档批次（进程重启后恢复用）。 */
    async listPendingArchives() {
        const out = [];
        let dirs = [];
        try {
            const { readdirSync } = await import('node:fs');
            dirs = readdirSync(this.opts.root, { withFileTypes: true })
                .filter(entry => entry.isDirectory())
                .map(entry => entry.name);
        }
        catch {
            return out;
        }
        for (const name of dirs) {
            // 目录名 → chatKey：group-123 → group:123
            const chatKey = name.replace('-', ':');
            const path = join(this.opts.root, name, ARCHIVE_BATCH_FILE);
            try {
                const info = await fsStat(path);
                const raw = await readFile(path, 'utf8');
                const rows = [];
                for (const line of raw.split('\n')) {
                    if (line.trim() === '')
                        continue;
                    try {
                        const parsed = JSON.parse(line);
                        if (typeof parsed.t === 'number')
                            rows.push({ t: parsed.t });
                    }
                    catch {
                        // 坏行跳过
                    }
                }
                if (rows.length === 0)
                    continue;
                out.push({
                    chatKey,
                    path,
                    count: rows.length,
                    from: rows[0]?.t ?? 0,
                    to: rows[rows.length - 1]?.t ?? 0,
                    preparedAt: info.mtimeMs,
                });
            }
            catch {
                // 没有批次文件
            }
        }
        return out;
    }
    /** 归档状态：已处理到哪条消息（时间戳）与上次归档时间。 */
    async archiveState(chatKey) {
        try {
            const raw = await readFile(join(this.dirFor(chatKey), ARCHIVE_FILE), 'utf8');
            const parsed = JSON.parse(raw);
            return {
                archivedUpTo: typeof parsed.archivedUpTo === 'number' ? parsed.archivedUpTo : 0,
                lastAt: typeof parsed.lastAt === 'number' ? parsed.lastAt : 0,
            };
        }
        catch {
            return { archivedUpTo: 0, lastAt: 0 };
        }
    }
    async saveArchiveState(chatKey, state) {
        const dir = await this.ensureDir(chatKey);
        const path = join(dir, ARCHIVE_FILE);
        const tmp = path + '.tmp';
        await writeFile(tmp, JSON.stringify(state), 'utf8');
        await rename(tmp, path);
    }
    /** 取出「还没归档」的消息（按时间正序，最多 limit 条）。 */
    async pendingArchiveRows(chatKey, since, limit) {
        try {
            const content = await readFile(join(this.dirFor(chatKey), RECENT_FILE), 'utf8');
            const rows = [];
            for (const line of content.split('\n')) {
                if (line.trim() === '')
                    continue;
                try {
                    const parsed = JSON.parse(line);
                    if (typeof parsed.t !== 'number' || parsed.t <= since)
                        continue;
                    rows.push({ t: parsed.t, nick: parsed.nick ?? '?', text: parsed.text ?? '' });
                }
                catch {
                    // 坏行跳过
                }
            }
            rows.sort((left, right) => left.t - right.t);
            return rows.slice(0, Math.max(1, limit));
        }
        catch {
            return [];
        }
    }
    /** 把待归档批次落盘（模型用文件工具自己读，避免把几十条塞进注入）。 */
    async writeArchiveBatch(chatKey, rows) {
        const dir = await this.ensureDir(chatKey);
        const path = join(dir, ARCHIVE_BATCH_FILE);
        const lines = rows.map(row => JSON.stringify(row)).join('\n') + '\n';
        await writeFile(path, lines, 'utf8');
        return path;
    }
    /** 读评分条目（items.json）；旧数据（people.json/facts.json）首次会迁移过来。 */
    async readItems(chatKey) {
        const cached = this.itemsCache.get(chatKey);
        if (cached !== undefined && Date.now() - cached.at < 2000)
            return [...cached.items];
        try {
            const raw = await readFile(join(this.dirFor(chatKey), ITEMS_FILE), 'utf8');
            const parsed = JSON.parse(raw);
            if (Array.isArray(parsed.items)) {
                const items = [];
                for (const raw of parsed.items) {
                    if (raw === null || typeof raw !== 'object')
                        continue;
                    const item = raw;
                    const kind = item.kind;
                    if (kind !== 'summary' && kind !== 'glossary' && kind !== 'setting' && kind !== 'person'
                        && kind !== 'preference' && kind !== 'style' && kind !== 'todo' && kind !== 'event'
                        && kind !== 'trait')
                        continue;
                    const text = typeof item.text === 'string' ? item.text : '';
                    if (text.trim() === '')
                        continue;
                    const num = (value, fallback) => (typeof value === 'number' && Number.isFinite(value) ? value : fallback);
                    items.push({
                        kind,
                        key: typeof item.key === 'string' ? item.key : text.trim().toLowerCase(),
                        text,
                        score: num(item.score, 0.6),
                        hits: num(item.hits, 1),
                        createdAt: num(item.createdAt, Date.now()),
                        updatedAt: num(item.updatedAt, Date.now()),
                        lastSeenAt: num(item.lastSeenAt, Date.now()),
                        ...(typeof item.expiresAt === 'number' ? { expiresAt: item.expiresAt } : {}),
                    });
                }
                this.itemsCache.set(chatKey, { at: Date.now(), items });
                return items;
            }
        }
        catch {
            // 还没迁移
        }
        // 迁移：people.json + facts.json → items（一次性）
        const now = Date.now();
        let items = [];
        const people = await this.readPeople(chatKey);
        for (const [name, card] of Object.entries(people)) {
            const detail = [card.style, card.topics !== undefined && card.topics.length > 0 ? '常聊 ' + card.topics.join('/') : '']
                .filter(part => part !== undefined && part !== '')
                .join('；');
            items = mergeItem(items, { kind: 'person', text: name + (detail !== '' ? '：' + detail : ''), weight: card.weight }, now);
        }
        const facts = await this.readFacts(chatKey);
        for (const text of facts.glossary)
            items = mergeItem(items, { kind: 'glossary', text }, now);
        for (const text of facts.setting)
            items = mergeItem(items, { kind: 'setting', text }, now);
        if (items.length > 0)
            await this.saveItems(chatKey, items);
        return items;
    }
    async saveItems(chatKey, items) {
        const dir = await this.ensureDir(chatKey);
        const path = join(dir, ITEMS_FILE);
        const tmp = path + '.tmp';
        await writeFile(tmp, JSON.stringify({ items, updatedAt: Date.now() }), 'utf8');
        await rename(tmp, path);
        this.itemsCache.set(chatKey, { at: Date.now(), items: [...items] });
    }
    /** 合并一批新观察到 items（同 key 累加 hits），再按评分淘汰。 */
    async mergeItemsInto(chatKey, incoming, options = {}) {
        const now = Date.now();
        let items = await this.readItems(chatKey);
        for (const item of incoming)
            items = mergeItem(items, item, now);
        const pruned = pruneItems(items, { now, ...options });
        await this.saveItems(chatKey, pruned.items);
        return { kept: pruned.items.length, dropped: pruned.dropped };
    }
    /** 注入用：取某类评分最高的若干条文本。 */
    async topTexts(chatKey, kind, limit) {
        const items = await this.readItems(chatKey);
        const now = Date.now();
        return topItems(items.filter(item => item.expiresAt === undefined || item.expiresAt > now), kind, limit)
            .map(item => item.text);
    }
    /** 记一条安全审计（危险请求的拒绝/放行），落 audit.jsonl。 */
    async appendAudit(chatKey, row) {
        try {
            const dir = await this.ensureDir(chatKey);
            const file = join(dir, AUDIT_FILE);
            await appendFile(file, JSON.stringify(row) + '\n', 'utf8');
            // 审计流水只保留最近 500 条，避免无限增长
            const size = (await fsStat(file).catch(() => undefined))?.size ?? 0;
            if (size > 256 * 1024) {
                const lines = (await readFile(file, 'utf8')).split('\n').filter(line => line.trim() !== '');
                await writeFile(file + '.tmp', lines.slice(-500).join('\n') + '\n', 'utf8');
                await rename(file + '.tmp', file);
            }
        }
        catch {
            // 审计失败不影响主流程
        }
    }
    /** 读最近 N 条审计（新的在前）。 */
    async readAudit(chatKey, limit = 20) {
        try {
            const raw = await readFile(join(this.dirFor(chatKey), AUDIT_FILE), 'utf8');
            const rows = [];
            for (const line of raw.split('\n')) {
                if (line.trim() === '')
                    continue;
                try {
                    rows.push(JSON.parse(line));
                }
                catch {
                    // 坏行跳过
                }
            }
            return rows.slice(-Math.max(1, limit)).reverse();
        }
        catch {
            return [];
        }
    }
    /** 删除待归档批次文件（归档完成或放弃后调用，避免重启后重复处理）。 */
    async clearArchiveBatch(chatKey) {
        try {
            const { rm } = await import('node:fs/promises');
            await rm(join(this.dirFor(chatKey), ARCHIVE_BATCH_FILE), { force: true });
        }
        catch {
            // 文件不存在也无所谓
        }
    }
    /** 生成人类可读的记忆快照 memory.md（便于直接翻看，不参与注入）。 */
    async writeDigest(chatKey) {
        const [summary, items] = await Promise.all([this.readSummary(chatKey), this.readItems(chatKey)]);
        const pick = (kind, limit) => items
            .filter(item => item.kind === kind)
            .sort((left, right) => right.lastSeenAt - left.lastSeenAt)
            .slice(0, limit)
            .map(item => '- ' + item.text);
        const sections = [];
        sections.push('# 群记忆快照 ' + chatKey);
        sections.push('更新时间：' + new Date().toLocaleString('zh-CN'));
        if (summary !== undefined) {
            sections.push('');
            sections.push('## 近期脉络');
            sections.push(summary.text);
        }
        const blocks = [
            ['本群人物', pick('person', 10)],
            ['设定', pick('setting', 10)],
            ['偏好/忌讳', pick('preference', 10)],
            ['群氛围', pick('style', 5)],
            ['黑话', pick('glossary', 15)],
            ['待办/约定', pick('todo', 10)],
            ['性格倾向', pick('trait', 10)],
            ['事件', pick('event', 10)],
        ];
        for (const [title, lines] of blocks) {
            if (lines.length === 0)
                continue;
            sections.push('');
            sections.push('## ' + title);
            sections.push(...lines);
        }
        const dir = await this.ensureDir(chatKey);
        await writeFile(join(dir, 'memory.md'), sections.join('\n') + '\n', 'utf8');
    }
    /** 本群关系摘要（给人物卡注入用，少而精）。 */
    async digest(chatKey) {
        const items = await this.readItems(chatKey);
        const summary = await this.readSummary(chatKey);
        const pick = (kind, limit) => items
            .filter(item => item.kind === kind)
            .sort((left, right) => right.lastSeenAt - left.lastSeenAt)
            .slice(0, limit)
            .map(item => item.text.trim())
            .filter(text => text !== '');
        return {
            ...(summary === undefined ? {} : { summary: summary.text }),
            people: pick('person', 5),
            style: pick('style', 3),
            glossary: pick('glossary', 5),
            preference: pick('preference', 3),
            traits: pick('trait', 5),
        };
    }
    /** 追加一条性格倾向（同一句只记一次，最多保留 30 条）。 */
    async addTrait(chatKey, text) {
        const clean = text.replace(/\s+/g, ' ').trim().slice(0, 60);
        if (clean === '')
            return (await this.digest(chatKey)).traits;
        let items = await this.readItems(chatKey);
        const key = clean.toLowerCase();
        if (!items.some(item => item.kind === 'trait' && item.key === key)) {
            const now = Date.now();
            items = mergeItem(items, { kind: 'trait', text: clean }, now);
            const traits = items.filter(item => item.kind === 'trait');
            if (traits.length > 30) {
                traits
                    .sort((left, right) => left.lastSeenAt - right.lastSeenAt)
                    .slice(0, traits.length - 30)
                    .forEach(old => { items = items.filter(item => item !== old); });
            }
            await this.saveItems(chatKey, items);
            await this.writeDigest(chatKey).catch(() => undefined);
        }
        return (await this.digest(chatKey)).traits;
    }
    /** 读当前滚动摘要（单一版本；旧版 summary.jsonl 兜底取最后一段）。 */
    async readSummary(chatKey) {
        try {
            const raw = await readFile(join(this.dirFor(chatKey), SUMMARY_FILE), 'utf8');
            const parsed = JSON.parse(raw);
            if (typeof parsed.text === 'string' && parsed.text.trim() !== '') {
                return {
                    text: parsed.text.trim(),
                    from: typeof parsed.from === 'number' ? parsed.from : 0,
                    to: typeof parsed.to === 'number' ? parsed.to : 0,
                    updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : 0,
                };
            }
        }
        catch {
            // 没有当前版本，试旧版
        }
        const legacy = await this.readSummaries(chatKey, 1);
        const text = legacy[0];
        return text === undefined ? undefined : { text, from: 0, to: 0, updatedAt: 0 };
    }
    /** 覆盖当前滚动摘要（模型每次输出"合并后的完整版"，旧内容被替换而不是追加）。 */
    async saveSummary(chatKey, entry) {
        const dir = await this.ensureDir(chatKey);
        const path = join(dir, SUMMARY_FILE);
        const tmp = path + '.tmp';
        const payload = JSON.stringify({ text: entry.text.slice(0, 1500), from: entry.from, to: entry.to, updatedAt: Date.now() });
        await writeFile(tmp, payload, 'utf8');
        await rename(tmp, path);
    }
    /** 群级结构化事实（黑话/设定）：按内容更新，不无限堆叠。 */
    async readFacts(chatKey) {
        try {
            const raw = await readFile(join(this.dirFor(chatKey), FACTS_FILE), 'utf8');
            const parsed = JSON.parse(raw);
            const pick = (value) => Array.isArray(value)
                ? value.filter((item) => typeof item === 'string' && item.trim() !== '').slice(0, 30)
                : [];
            return { glossary: pick(parsed.glossary), setting: pick(parsed.setting) };
        }
        catch {
            return { glossary: [], setting: [] };
        }
    }
    /** 覆盖写入群级事实（模型输出的是合并后的完整列表）。 */
    async saveFacts(chatKey, facts) {
        const dir = await this.ensureDir(chatKey);
        const path = join(dir, FACTS_FILE);
        const tmp = path + '.tmp';
        const payload = JSON.stringify({
            glossary: [...new Set(facts.glossary.map(item => item.trim()).filter(item => item !== ''))].slice(0, 30),
            setting: [...new Set(facts.setting.map(item => item.trim()).filter(item => item !== ''))].slice(0, 30),
            updatedAt: Date.now(),
        });
        await writeFile(tmp, payload, 'utf8');
        await rename(tmp, path);
    }
    /** 追加一段归档摘要（旧版格式，保留兼容）。 */
    async appendSummary(chatKey, entry) {
        const dir = await this.ensureDir(chatKey);
        const path = join(dir, SUMMARY_FILE);
        const line = JSON.stringify({ from: entry.from, to: entry.to, t: Date.now(), text: entry.text.slice(0, 1200) }) + '\n';
        await appendFile(path, line, 'utf8');
    }
    /** 读最近 N 段摘要（新的在后）。 */
    async readSummaries(chatKey, limit = 3) {
        try {
            const content = await readFile(join(this.dirFor(chatKey), SUMMARY_FILE), 'utf8');
            const lines = content.split('\n').filter(part => part.trim() !== '').slice(-Math.max(1, limit));
            const out = [];
            for (const line of lines) {
                try {
                    const parsed = JSON.parse(line);
                    if (typeof parsed.text === 'string' && parsed.text.trim() !== '')
                        out.push(parsed.text.trim());
                }
                catch {
                    // 坏行跳过
                }
            }
            return out;
        }
        catch {
            return [];
        }
    }
    /** 人物群像快照（名字 → 一句话画像）。 */
    async readPeople(chatKey) {
        try {
            const raw = await readFile(join(this.dirFor(chatKey), PEOPLE_FILE), 'utf8');
            const parsed = JSON.parse(raw);
            return parsed !== null && typeof parsed === 'object' ? parsed : {};
        }
        catch {
            return {};
        }
    }
    async savePeople(chatKey, people) {
        const dir = await this.ensureDir(chatKey);
        const path = join(dir, PEOPLE_FILE);
        const tmp = path + '.tmp';
        await writeFile(tmp, JSON.stringify(people, null, 0), 'utf8');
        await rename(tmp, path);
    }
    /** 组装注入文本（含 @ 优先级指令），超预算截断。 */
    buildInjection(parts) {
        const blocks = [];
        blocks.push('这个会话来自 QQ（NapCat 渠道），聊天对象是 ' + parts.chatKey + '。');
        if (parts.mention !== undefined && parts.mention !== '') {
            blocks.push('【当前 @你 的人（优先级最高，先回答他的问题）】' + parts.mention);
        }
        if (parts.recent.length > 0) {
            blocks.push('【最近群聊（背景，用于理解话题，不要逐条回应）】\n' + parts.recent.join('\n'));
            // 只有 @ 那一轮图片是真正随消息送进来的；其余轮次图片只有记录，想看必须自己读文件
            if (parts.recent.some(line => line.includes('[图片'))) {
                blocks.push('【记录里的图片怎么看】形如 [图片:napcat-inbox/imgs/<日期>/<文件>] 的是本机已缓存的图（相对当前工作目录），'
                    + '要用 read_image 传这个相对路径才能真正看到画面；只写 [图片] 或 [图片(已过期)] 的表示当时没缓存下来，看不到内容。'
                    + '**如果这条消息本身就是图片（或者大家在聊那张图/那个表情包/那张截图），先 read_image 看完再回，不要凭文字猜内容**；'
                    + '跟当前话题无关的旧图可以跳过，避免拖慢回复。');
            }
        }
        if (this.opts.backend === 'mnemon') {
            if (parts.spaceId !== undefined && parts.spaceId !== '') {
                blocks.push('【本群长期记忆（mnemon）】空间 id = ' + parts.spaceId + '\n' +
                    '写入：mnemon_remember({ memoryBodyId: "' + parts.spaceId + '", content: "…", tags: ["napcat","' + parts.chatKey + '"] })\n' +
                    '回忆：必须显式调用 mnemon_recall({ memoryBodyIds: ["' + parts.spaceId + '"], query: "…" }) —— 不要依赖 mnemon 的自动回忆。\n' +
                    '本地注入的摘要/固定信息只作热缓存；与 mnemon 冲突时以 mnemon 为准。\n' +
                    '分层约定（写入时 content 加前缀 + tags 区分）：\n' +
                    '  【设定】群规矩 / 称呼 / 习惯 → tags 加 "setting"\n' +
                    '  【黑话】群内术语 / 缩写 → tags 加 "glossary"\n' +
                    '  【人物】成员关系 / 身份 / 别名 → tags 加 "person"\n' +
                    '  【事实】其他结论 / 约定 → 不加额外标签\n' +
                    '回答本群问题前先做固定层召回：mnemon_recall({ memoryBodyIds: ["' + parts.spaceId + '"], query: "设定 称呼 黑话 人物" })，' +
                    '再按当前话题做一次按需召回。\n' +
                    (this.opts.autoCapture === false ? '' : '【自动记忆】不需要用户说「记住」：只要本轮对话里出现了下面任一**新信息**，你就自己调用 mnemon_remember 写入（不必告知用户，也不必询问）：\n' +
                        '  · 群规矩 / 称呼习惯 / 禁忌 → content 前缀【设定】, tags 加 "setting"\n' +
                        '  · 群内术语 / 缩写 / 梗 → 前缀【黑话】, tags 加 "glossary"\n' +
                        '  · 成员身份 / 关系 / 别名 → 前缀【人物】, tags 加 "person"\n' +
                        '  · 明确的结论 / 约定 / 待办 → 前缀【事实】\n' +
                        '写入规则：①先做一次固定层召回，已存在的不重复写；②每条尽量 ≤ 60 字，写清楚「谁/什么/怎么叫」；③一次最多写 2 条，不确定就不写；④不要把闲聊、玩笑、临时情绪写进去。\n' +
                        '【更新规则】记忆不是只增不改，信息变化时必须改：\n' +
                        '  ① 先固定层召回，按「同一主体」找旧条目（同一个人的称呼 / 同一条规矩 / 同一个黑话）；\n' +
                        '  ② 若旧条目已被**修正/替换**（改名、换人、规则变更、含义变化）→ 先 mnemon_forget({ id: <旧条目 id> }) 软删，再 mnemon_remember 写入新版本；\n' +
                        '  ③ 新版本 content 末尾加（更新于 MM-DD），例如【人物】张哥=老张（更新于 10-23）；\n' +
                        '  ④ 若只是**补充细节**（旧内容仍正确）→ 直接写一条带【补充】的新条目，不要删旧的；\n' +
                        '  ⑤ 用户说「忘掉 X」或明确指出某条已不成立 → 召回后 mnemon_forget 掉对应条目，并简短确认。\n' +
                        '【静默规则】记忆的增/改/删**全部静默执行**，不要向用户汇报过程：\n' +
                        '  · 不要提「软删除 / 空间 / 条目 / mnemon / 向量 / 召回」等内部词；\n' +
                        '  · 不要罗列你做了什么操作（"我会删掉旧的再写新的"这种一律不要说）；\n' +
                        '  · 只有用户明确问「你记得什么 / 记住没」时，才用一两句说出**内容本身**；\n' +
                        '  · 用户让你记住时，确认语尽量短（≤ 15 字，口语化），例如「好，以后叫帅哥」；\n' +
                        '  · 群聊里保持自然聊天语气，不要像系统日志。'));
            }
            else {
                blocks.push('【本群长期记忆（mnemon）尚未配置空间 id】\n' +
                    '本群还没有记忆空间。需要长期记住信息前：先 mnemon_memory_body_create({ name: "' + this.opts.spacePrefix + parts.chatKey + '", description: "QQ ' + parts.chatKey + ' 的长期记忆" })，' +
                    '再 mnemon_memory_body_update({ memoryBodyId: <id>, active: true })，然后调用 napcat_memory_space({ group_id: "' + parts.chatKey.split(':')[1] + '", space_id: <id> }) 让插件记住这个 id。');
            }
        }
        if (parts.recallText !== undefined && parts.recallText !== '') {
            blocks.push('【本群长期记忆（相关片段）】\n' + parts.recallText);
        }
        // 表情提醒：连着几条没带图时，轻推一把（不是命令，只是提示）
        if (parts.memeNudge !== undefined && parts.memeNudge > 0) {
            blocks.push('【这轮可以带个表情】最近 ' + parts.memeNudge + ' 条回复都没带表情包了；如果本轮气氛合适（吐槽、接梗、搞笑、卖萌），'
                + '就在回复里加一个 [表情:情绪/动作短词]（如 无语、累了、震惊、委屈、开心），插件会在匹配的图里随机挑一张；不要背固定 caption、不要连用同一个描述。不必硬凑。');
        }
        // 表情库目录：让模型知道"库里有什么"，而不是凭空编描述；同时告诉它这轮能不能发
        if (parts.memeCatalog !== undefined && parts.memeCatalog !== '') {
            blocks.push(parts.memeCatalog);
        }
        // 要不要发表情包：给一套自评规则，让模型自己判断（硬底线由 memeAllowed 兜住"不许连发"）
        // 注意：这里只管 dsh-meme 图库的**表情包图片**（[表情: 描述]），与用户自己发的图片（[图片: 路径]）无关
        if (parts.memeCatalog !== undefined && parts.memeCatalog !== '') {
            const sinceMeme = parts.memeSinceLast ?? 0;
            const lines = [];
            lines.push('【要不要发表情包·自己评一下】表情包不是默认动作（只管图库表情包，与你读用户图片无关），先在心里按下面加减分（0~5 分）：');
            lines.push('+2 本轮情绪强烈或明显在接梗/吐槽/爆笑/卖萌/被怼');
            lines.push('+1 对方在发表情包、斗图、要表情包，或你上一句太干需要补语气');
            lines.push('+1 你的回复本身很短（1~2 句），一张表情包能替代半句话');
            lines.push('+1 图库里正好有高度贴合这个情绪的表情包（napcat_meme_search 能对上）');
            lines.push('-2 上一条回复已经带过表情包');
            lines.push('-2 在正经讨论、答疑、给步骤、贴代码/数据');
            lines.push('-1 图库没有贴合的表情包，只能勉强凑一张');
            lines.push('≥3 分才发；<3 分就纯文字。硬规则：不允许连续两条都带表情包；对方明确要表情包时不受评分限制，直接发。');
            if (parts.memeAllowed === false) {
                lines.push('**本条硬性不许发表情包**（上一条刚带过，`memeMinGap` 未满足）：这条纯文字回。');
            }
            else if (sinceMeme > 0) {
                lines.push('（距上次带表情包已隔 ' + sinceMeme + ' 条文字回复，没有连发问题。）');
            }
            blocks.push(lines.join('\n'));
        }
        // 群氛围（最高优先：决定语气与分寸）
        if (parts.facts?.style !== undefined && parts.facts.style.length > 0) {
            blocks.push('【本群氛围（决定语气）】' + parts.facts.style.join('；'));
        }
        // 偏好：谁喜欢/讨厌什么
        if (parts.facts?.preference !== undefined && parts.facts.preference.length > 0) {
            blocks.push('【本群偏好/忌讳】\n' + parts.facts.preference.map(line => '- ' + line).join('\n'));
        }
        // 待办/约定（未来）
        if (parts.facts?.todo !== undefined && parts.facts.todo.length > 0) {
            blocks.push('【待办/约定（未到期）】\n' + parts.facts.todo.map(line => '- ' + line).join('\n'));
        }
        // 最近事件（已发生，会淡出）
        if (parts.facts?.event !== undefined && parts.facts.event.length > 0) {
            blocks.push('【最近发生的事】\n' + parts.facts.event.map(line => '- ' + line).join('\n'));
        }
        // 温层：滚动摘要（每次归档合并更新，不叠加）
        if (parts.summary !== undefined && parts.summary !== '') {
            blocks.push('【近期脉络（滚动摘要，每次归档合并更新）】\n' + parts.summary);
        }
        // 群级事实：黑话 / 设定（同样覆盖式更新）
        if (parts.facts !== undefined) {
            const facts = [];
            if (parts.facts.setting.length > 0)
                facts.push('设定：' + parts.facts.setting.join('；'));
            if (parts.facts.glossary.length > 0)
                facts.push('黑话：' + parts.facts.glossary.join('、'));
            if (facts.length > 0) {
                const title = parts.spaceId === undefined || parts.spaceId === ''
                    ? '【本群固定信息（长期有效）】'
                    : '【本群固定信息（本地热缓存，冲突以 mnemon 为准）】';
                blocks.push(title + '\n' + facts.join('\n'));
            }
        }
        // 人物群像：只有一句画像，别展开成小作文
        if (parts.people !== undefined && parts.people.length > 0) {
            const lines = parts.people.slice(0, 8).map(person => {
                const bits = [];
                if (person.style !== undefined && person.style !== '')
                    bits.push(person.style);
                if (person.topics !== undefined && person.topics.length > 0)
                    bits.push('常聊 ' + person.topics.slice(0, 3).join('/'));
                return person.name + (bits.length > 0 ? '：' + bits.join('；') : '');
            });
            blocks.push('【本群人物（长期观察，说话时按这个认人）】\n' + lines.join('\n'));
        }
        // 最近用过的表情描述：明确告诉它别连着用同一个，换候选/换情绪
        if (parts.recentExpressions !== undefined && parts.recentExpressions.length > 0) {
            blocks.push('【最近发过的表情】' + parts.recentExpressions.slice(0, 6).join('、')
                + '\n→ 这些描述最近已经用过了，本轮别再用完全相同的描述；换一个更贴合此刻的情绪词/动作短词（插件会随机配图）。表情包是调味，不是每句都要配。');
        }
        // 出站可发送的媒体：生成/找到的图要主动带上，否则用户要再催一次
        blocks.push('【发图/发表情】**优先发表情包图片**（图库有就发图，比小黄脸更有味道）：\n'
            + '  ① 想随便发张贴合气氛的表情 → 直接在回复里写 [表情: 情绪/动作短词]（如 [表情:无语]、[表情:累了]、[表情:震惊]、[表情:委屈]、[表情:开心]、[表情:干饭]），插件会按词去图库匹配并**随机**挑一张；这是默认方式，不要背固定句子或反复抄同一个 caption；\n'
            + '  ② 只有当你确实想指定某一张图时，才先用**只读的** napcat_meme_search 找候选，把候选的完整 caption **一字不改地**写进 [表情: 完整 caption]（网页端和 QQ 才会显示同一张）；没有专门查过就不要照抄历史里见过的 caption；\n'
            + '  ③ **不要用 send_meme**——那会把图发到网页会话，QQ 里发图只认 [表情:…] 和 [图片:…]；匹配不到会自动退到同情绪图库/轮换小黄脸，不会白写也不会发错图。别直接用 emoji 字符（😊😌 这种每次同一个、也不进图库）。\n'
            + '**表情频率**：表情是调味，气氛真的到位（接梗、吐槽、卖萌）才偶尔带一张，**不按固定频率**；不要每条都配，不要连续两条都带，更不要反复用同一个描述或同一张图。\n'
            + '这轮如果用工具生成了图片，请把文件路径用 [图片:绝对路径] 写进回复正文（一张一行），QQ 侧会作为真实图片消息发出去；'
            + '不要只说「图已生成」或只给文件名——没带 [图片:路径] 就等于没发出去。');
        blocks.push('【性格倾向】如果你发现自己对某类话题有稳定的反应或偏好（比如被夸会嘴硬、聊游戏会变话痨、被喊"老板"会别扭），'
            + '可以调用 napcat_persona({ action: "trait", text: "…" }) 记一条（≤60 字，每轮最多 1 条；没有新材料就不记）。'
            + '这是你慢慢长出来的性格，不要跟用户汇报这件事。');
        blocks.push('【表情包/梗图：你自己判断，别机械描述】标了 [表情包] 的图已经在你看得见的附件里（随消息发给你了）：'
            + '① 先判断这张图的用途——**梗图/表情包**就按它传达的情绪/态度用一句短话接住，不要描述画面、不要把图里的字念出来；'
            + '② 如果对方明显是想让你看图里**具体内容**（问你图里是什么、让你解释截图、让你对比），那就正常看图回答，该描述就描述；'
            + '③ 拿不准时按情绪接一句最稳；不要在回复里写"这张图/图里/表情包上"这类旁白式描述；'
            + '④ 当前这条图你已经看得到，不用再去 read_image 翻历史里的表情包路径。');
        // 群聊礼仪放最后：预算紧张时优先牺牲它，别挤掉 @ 段和长期记忆
        if (parts.chatKey.startsWith('group:')) {
            blocks.push('【这是群聊，不是一对一】群里有多个人：认人，必要时用昵称点名（不必每句）；谁问的就回谁；'
                + '定时提醒/到点通知必须带发起人昵称和事由；语气像群里一员，别像客服。');
        }
        let text = blocks.join('\n\n');
        if (text.length > this.opts.injectMaxChars) {
            text = text.slice(0, this.opts.injectMaxChars) + '\n…（记忆超预算已截断，需要时请把要点压缩）';
        }
        return text;
    }
}
