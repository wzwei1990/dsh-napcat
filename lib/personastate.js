/**
 * 人格状态层（P1）：按「群 + 人物卡」隔离的 self / mood / diary。
 *
 * 文件位置：<memoryRoot>/<chatKey>/persona/<cardSlug>/
 *   self.md
 *   mood.json
 *   diary/YYYY-MM-DD.md
 */
import { mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { slugOf } from './paths.js';
const BASE_MOOD = 3;
const BASE_ENERGY = 4;
const MAX_MOOD = 5;
const MAX_ENERGY = 5;
export function cardSlug(name) {
    return slugOf(name);
}
export function defaultMood(now = Date.now()) {
    return { mood: BASE_MOOD, energy: BASE_ENERGY, reason: '', updatedAt: now };
}
/** 把一次事件作用到心情上（纯函数，便于测试）。 */
export function applyMoodEvent(mood, event, now = Date.now()) {
    let next = { ...mood };
    switch (event) {
        case 'mention':
            next.energy = Math.min(MAX_ENERGY, next.energy + 1);
            break;
        case 'praise':
            next.mood = Math.min(MAX_MOOD, next.mood + 1);
            break;
        case 'insult':
            next.mood = Math.max(1, next.mood - 1);
            break;
        case 'late_night':
            next.energy = Math.max(1, next.energy - 1);
            break;
        case 'ignored':
            next.mood = Math.max(1, next.mood - 1);
            break;
        default:
            break;
    }
    // 不在事件当下抵消：被夸就是 +1，回归交给 load() 里的时间衰减
    next.reason = reasonOf(event);
    next.updatedAt = now;
    return next;
}
function reasonOf(event) {
    switch (event) {
        case 'mention': return '刚被叫到';
        case 'praise': return '刚被夸';
        case 'insult': return '刚被怼';
        case 'late_night': return '夜深了';
        case 'ignored': return '没人理';
        default: return '';
    }
}
/** 从一条消息推断事件（纯规则，不调模型）。 */
export function eventOf(text, hour = new Date().getHours()) {
    const t = text.trim();
    // 先判情绪词，再判“被叫到”：否则“大肥鱼好可爱”会被 mention 吞掉
    if (/菜|笨|滚|闭嘴|傻|垃圾/.test(t))
        return 'insult';
    if (/厉害|牛逼|牛啊|可爱|喜欢你|强啊|666/.test(t))
        return 'praise';
    if (/@|小灯|大肥鱼/.test(t))
        return 'mention';
    if (hour >= 0 && hour < 6)
        return 'late_night';
    return 'normal';
}
function moodLine(mood) {
    const moodText = mood.mood >= 4 ? '心情不错' : mood.mood <= 2 ? '有点不爽' : '心情一般';
    const energyText = mood.energy >= 4 ? '精力还行' : mood.energy <= 2 ? '有点累' : '精力一般';
    return moodText + '｜' + energyText + (mood.reason === '' ? '' : '（' + mood.reason + '）');
}
export function renderPersonaState(state, maxChars = 800, options = {}) {
    const blocks = [];
    blocks.push('【你现在的状态】' + moodLine(state.mood));
    const self = state.self.trim();
    if (self !== '')
        blocks.push('【你怎么看自己】' + self.slice(0, 400));
    // 有滚动摘要时日记只留 1 篇、更短：两者讲的是同一批事，避免重复占预算
    const diaryLimit = Math.max(0, options.diaryLimit ?? 2);
    const diaries = state.diaries.slice(0, diaryLimit);
    if (diaries.length > 0) {
        const perDiary = diaryLimit === 1 ? 80 : 120;
        blocks.push('【最近的日记】\n' + diaries.map(item => item.date.slice(5) + '：' + item.text.slice(0, perDiary)).join('\n'));
    }
    const topics = state.topics ?? [];
    if (topics.length > 0) {
        blocks.push('【你这两天想聊的】' + topics.slice(0, 3).join('；'));
    }
    const life = state.life ?? [];
    if (life.length > 0) {
        blocks.push('【你最近想做的事】' + life.slice(0, 3).join('；'));
    }
    const schedule = state.schedule ?? [];
    if (schedule.length > 0) {
        blocks.push('【你今天的安排】' + schedule.map(item => item.time + ' ' + item.what).join('；'));
    }
    const text = blocks.join('\n');
    return text.length > maxChars ? text.slice(0, maxChars) + '…' : text;
}
export class PersonaStateStore {
    options;
    constructor(options) {
        this.options = options;
    }
    dir(chatKey, card) {
        return join(this.options.root, chatKey.replace(':', '-'), 'persona', cardSlug(card));
    }
    async readText(file) {
        try {
            return await readFile(file, 'utf8');
        }
        catch {
            return '';
        }
    }
    async load(chatKey, card, now = Date.now()) {
        const dir = this.dir(chatKey, card);
        const self = (await this.readText(join(dir, 'self.md'))).trim();
        let mood = defaultMood(now);
        try {
            const raw = JSON.parse(await this.readText(join(dir, 'mood.json')));
            mood = {
                mood: typeof raw.mood === 'number' ? raw.mood : BASE_MOOD,
                energy: typeof raw.energy === 'number' ? raw.energy : BASE_ENERGY,
                reason: typeof raw.reason === 'string' ? raw.reason : '',
                updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : now,
            };
        }
        catch {
            // 没有或坏了就用默认
        }
        // 时间衰减：离开基线越久，每小时向 3/4 靠 0.5（最多回基线）
        const hours = Math.max(0, (now - mood.updatedAt) / 3_600_000);
        if (hours >= 6) {
            const steps = Math.min(6, Math.floor(hours / 6));
            const drift = (value, base) => value > base ? Math.max(base, value - 0.5 * steps) : Math.min(base, value + 0.5 * steps);
            mood.mood = Math.round(drift(mood.mood, BASE_MOOD) * 10) / 10;
            mood.energy = Math.round(drift(mood.energy, BASE_ENERGY) * 10) / 10;
        }
        let schedule = [];
        try {
            const raw = JSON.parse(await this.readText(join(dir, 'schedule.json')));
            const items = raw[new Date().toISOString().slice(0, 10)];
            if (Array.isArray(items)) {
                schedule = items.flatMap(item => {
                    if (item === null || typeof item !== 'object')
                        return [];
                    const time = typeof item.time === 'string' ? item.time : '';
                    const what = typeof item.what === 'string' ? item.what : '';
                    return time === '' || what === '' ? [] : [{ time, what, ...item.fired === true ? { fired: true } : {} }];
                });
            }
        }
        catch {
            schedule = [];
        }
        let life = [];
        try {
            const raw = JSON.parse(await this.readText(join(dir, 'life.json')));
            if (Array.isArray(raw))
                life = raw.filter((x) => typeof x === 'string' && x.trim() !== '').map(x => x.trim()).slice(0, 3);
        }
        catch {
            life = [];
        }
        let topics = [];
        try {
            const raw = JSON.parse(await this.readText(join(dir, 'topics.json')));
            if (Array.isArray(raw)) {
                topics = raw.filter((x) => typeof x === 'string' && x.trim() !== '').map(x => x.trim()).slice(0, 3);
            }
            else if (raw !== null && typeof raw === 'object') {
                const record = raw;
                const date = typeof record.date === 'string' ? record.date : '';
                const ageDays = date === '' ? 99 : Math.abs(now - Date.parse(date + 'T00:00:00')) / 86_400_000;
                // 超过 2 天的“想聊”已经过时
                if (ageDays <= 2 && Array.isArray(record.topics)) {
                    topics = record.topics.filter((x) => typeof x === 'string' && x.trim() !== '').map(x => x.trim()).slice(0, 3);
                }
            }
        }
        catch {
            topics = [];
        }
        let diaries = [];
        try {
            const files = (await readdir(join(dir, 'diary'))).filter(name => name.endsWith('.md')).sort().reverse().slice(0, 2);
            diaries = await Promise.all(files.map(async (name) => ({ date: name.replace(/\.md$/, ''), text: (await this.readText(join(dir, 'diary', name))).trim() })));
        }
        catch {
            diaries = [];
        }
        return { self, mood, diaries, topics, life, schedule };
    }
    async saveMood(chatKey, card, mood) {
        const dir = this.dir(chatKey, card);
        await mkdir(dir, { recursive: true });
        const file = join(dir, 'mood.json');
        await writeFile(file + '.tmp', JSON.stringify(mood, null, 2), 'utf8');
        await rename(file + '.tmp', file);
    }
    async saveSelf(chatKey, card, text) {
        const dir = this.dir(chatKey, card);
        await mkdir(dir, { recursive: true });
        await writeFile(join(dir, 'self.md'), text.trim().slice(0, 800) + '\n', 'utf8');
    }
    async saveDiary(chatKey, card, date, text) {
        const dir = join(this.dir(chatKey, card), 'diary');
        await mkdir(dir, { recursive: true });
        const safe = /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : new Date().toISOString().slice(0, 10);
        await writeFile(join(dir, safe + '.md'), text.trim().slice(0, 600) + '\n', 'utf8');
    }
    async loadSchedule(chatKey, card, date) {
        try {
            const raw = JSON.parse(await this.readText(join(this.dir(chatKey, card), 'schedule.json')));
            const items = raw[date];
            if (!Array.isArray(items))
                return [];
            return items.flatMap(item => {
                if (item === null || typeof item !== 'object')
                    return [];
                const time = typeof item.time === 'string' ? item.time : '';
                const what = typeof item.what === 'string' ? item.what : '';
                return time === '' || what === '' ? [] : [{ time, what, fired: item.fired === true }];
            });
        }
        catch {
            return [];
        }
    }
    async saveSchedule(chatKey, card, date, items) {
        const dir = this.dir(chatKey, card);
        await mkdir(dir, { recursive: true });
        let raw = {};
        try {
            raw = JSON.parse(await this.readText(join(dir, 'schedule.json')));
        }
        catch {
            raw = {};
        }
        raw[date] = items.map(item => ({ time: item.time, what: item.what, fired: item.fired === true }));
        await writeFile(join(dir, 'schedule.json'), JSON.stringify(raw), 'utf8');
    }
    async dueSchedule(chatKey, card, now = new Date(), windowMinutes = 2) {
        const today = now.toISOString().slice(0, 10);
        const minutes = now.getHours() * 60 + now.getMinutes();
        const items = await this.loadSchedule(chatKey, card, today);
        return items.find(item => {
            if (item.fired)
                return false;
            const match = /^([0-9]{1,2}):([0-9]{2})$/.exec(item.time);
            if (match === null)
                return false;
            const due = Number(match[1]) * 60 + Number(match[2]);
            return minutes >= due && minutes < due + Math.max(1, windowMinutes);
        });
    }
    async markScheduleFired(chatKey, card, date, time) {
        const items = await this.loadSchedule(chatKey, card, date);
        const next = items.map(item => item.time === time ? { ...item, fired: true } : item);
        await this.saveSchedule(chatKey, card, date, next);
    }
    async saveLife(chatKey, card, life) {
        const dir = this.dir(chatKey, card);
        await mkdir(dir, { recursive: true });
        await writeFile(join(dir, 'life.json'), JSON.stringify(life.map(x => x.trim()).filter(x => x !== '').slice(0, 3)), 'utf8');
    }
    async saveTopics(chatKey, card, topics, date = new Date().toISOString().slice(0, 10)) {
        const dir = this.dir(chatKey, card);
        await mkdir(dir, { recursive: true });
        const clean = topics.map(x => x.trim()).filter(x => x !== '').slice(0, 3);
        await writeFile(join(dir, 'topics.json'), JSON.stringify({ date, topics: clean }), 'utf8');
    }
    /** 原文检索：在日记里按关键词找。 */
    async searchDiaries(chatKey, card, query, limit = 5) {
        const q = query.trim();
        if (q === '')
            return [];
        const dir = join(this.dir(chatKey, card), 'diary');
        let files = [];
        try {
            files = (await readdir(dir)).filter(name => name.endsWith('.md')).sort().reverse();
        }
        catch {
            return [];
        }
        const out = [];
        for (const name of files) {
            try {
                const text = await readFile(join(dir, name), 'utf8');
                if (text.includes(q))
                    out.push({ date: name.replace(/\.md$/, ''), text });
                if (out.length >= limit)
                    break;
            }
            catch {
                // 跳过坏文件
            }
        }
        return out;
    }
    /** 今天是否已有日记。 */
    async hasDiary(chatKey, card, date) {
        try {
            await readFile(join(this.dir(chatKey, card), 'diary', date + '.md'), 'utf8');
            return true;
        }
        catch {
            return false;
        }
    }
    /** 记录一次事件并按节流持久化（同一会话 60 秒内只写一次）。 */
    async recordEvent(chatKey, card, event, now = Date.now()) {
        const state = await this.load(chatKey, card, now);
        if (event === 'normal')
            return state.mood;
        const next = applyMoodEvent(state.mood, event, now);
        await this.saveMood(chatKey, card, next);
        this.options.log?.('debug', '人格状态 ' + chatKey + '：' + event + ' → ' + moodLine(next));
        return next;
    }
}
