/**
 * 认识页 + 关系状态（P2）。
 *
 * 按「群 + 人物卡」隔离：
 *   memory/<chat>/persona/<card>/know.json        { slug: { title, content, updatedAt } }
 *   memory/<chat>/persona/<card>/relations.json   { name: { closeness, feel, lastAt } }
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
const MAX_PAGES = 50;
const MAX_PAGE_CHARS = 300;
const MAX_RELATIONS = 50;
export function slugOf(title) {
    const slug = title.trim().replace(/[\\/:*?"<>|\s]+/g, '-').replace(/^-+|-+$/g, '');
    return slug === '' ? 'untitled' : slug.slice(0, 60);
}
function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
}
/** 从一句话里挑出可能认识的标题（页面标题 / 关系名出现在文本中）。 */
/** 标题里的别名：支持「阿杰（杰哥）」、括号、斜杠分隔。 */
export function aliasesOf(title) {
    const out = new Set([title.trim()]);
    for (const part of title.split(/[（）()、/／,，;；]+/)) {
        const clean = part.trim();
        if (clean !== '')
            out.add(clean);
    }
    return [...out].filter(item => item.length >= 2);
}
export function matchKnowledge(text, pages, relations) {
    const pagesHit = pages.filter(page => {
        const aliases = aliasesOf(page.title);
        if (aliases.some(alias => text.includes(alias)))
            return true;
        // 正文里出现消息中的 2~4 字片段（只取中文/字母数字，避免整句比较永远不命中）
        const tokens = text.match(/[\u4e00-\u9fffA-Za-z0-9]{2,4}/g) ?? [];
        return tokens.some(token => page.content.includes(token));
    });
    const relationsHit = relations.filter(item => aliasesOf(item.name).some(alias => text.includes(alias)));
    return { pages: pagesHit.slice(0, 2), relations: relationsHit.slice(0, 2) };
}
export function renderKnowledge(pages, relations, maxChars = 500) {
    const blocks = [];
    if (pages.length > 0) {
        blocks.push('【你认识的人和事】\n' + pages.map(page => '[[' + page.title + ']]：' + page.content.slice(0, 150)).join('\n'));
    }
    if (relations.length > 0) {
        blocks.push('【你跟他们最近的关系】\n' + relations.map(item => item.name + '：' + (item.feel === '' ? '最近没什么特别' : item.feel) + '（熟 ' + String(Math.round(item.closeness)) + '/5）').join('\n'));
    }
    const text = blocks.join('\n');
    return text.length > maxChars ? text.slice(0, maxChars) + '…' : text;
}
export class KnowledgeStore {
    options;
    constructor(options) {
        this.options = options;
    }
    dir(chatKey, card) {
        return join(this.options.root, chatKey.replace(':', '-'), 'persona', slugOf(card));
    }
    async readJson(file, fallback) {
        try {
            return JSON.parse(await readFile(file, 'utf8'));
        }
        catch {
            return fallback;
        }
    }
    async list(chatKey, card) {
        const raw = await this.readJson(join(this.dir(chatKey, card), 'know.json'), {});
        return Object.values(raw).sort((a, b) => b.updatedAt - a.updatedAt);
    }
    /** 迁移用：不做时间衰减的原始关系。 */
    async relationsRaw(chatKey, card) {
        const raw = await this.readJson(join(this.dir(chatKey, card), 'relations.json'), {});
        return Object.values(raw);
    }
    async relations(chatKey, card, now = Date.now()) {
        const raw = await this.readJson(join(this.dir(chatKey, card), 'relations.json'), {});
        return Object.values(raw)
            .map(item => {
            // 每 7 天不互动，熟络度回落 0.1（只影响读取/注入，不单独写盘）
            const weeks = Math.floor(Math.max(0, now - item.lastAt) / (7 * 86_400_000));
            const closeness = Math.max(0, item.closeness - weeks * 0.1);
            return { ...item, closeness };
        })
            .sort((a, b) => b.lastAt - a.lastAt);
    }
    async writePage(chatKey, card, title, content, now = Date.now()) {
        const cleanTitle = title.trim().slice(0, 40);
        const clean = content.trim().slice(0, MAX_PAGE_CHARS);
        if (cleanTitle === '' || clean === '')
            return undefined;
        const dir = this.dir(chatKey, card);
        await mkdir(dir, { recursive: true });
        const file = join(dir, 'know.json');
        const raw = await this.readJson(file, {});
        const slug = slugOf(cleanTitle);
        raw[slug] = { slug, title: cleanTitle, content: clean, updatedAt: now };
        // 超出上限按最近更新时间淘汰
        const entries = Object.entries(raw).sort((a, b) => b[1].updatedAt - a[1].updatedAt).slice(0, MAX_PAGES);
        await this.writeJson(file, Object.fromEntries(entries));
        return raw[slug];
    }
    async hits(chatKey, card, text) {
        const pages = await this.list(chatKey, card);
        const relations = await this.relations(chatKey, card);
        if (pages.length === 0 && relations.length === 0)
            return { pages: [], relations: [] };
        return matchKnowledge(text, pages, relations);
    }
    async injection(chatKey, card, text) {
        const hit = await this.hits(chatKey, card, text);
        return renderKnowledge(hit.pages, hit.relations);
    }
    async writeJson(file, value) {
        await writeFile(file + '.tmp', JSON.stringify(value, null, 2), 'utf8');
        await rename(file + '.tmp', file);
    }
}
