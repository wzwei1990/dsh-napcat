/**
 * 统一人物档案（P2.1）：同一个人只存一条。
 *
 * persona/<card>/people.json：
 *   { version: 2, people: { [name]: { aliases, role, understanding, closeness, feel, ... } } }
 *
 * 归档写 role（身份/常聊），每日回顾写 understanding（近况理解），
 * 被夸/被怼写 closeness/feel；注入时只出这一块，不再分 people/know/relations。
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { slugOf } from './knowledge.js';
const MAX_PEOPLE = 50;
const MAX_TEXT = 160;
function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
}
function baseNameOf(raw) {
    const full = raw.trim().slice(0, 40);
    const base = full.split(/[（(]/)[0]?.trim() ?? '';
    return base === '' ? full : base;
}
function aliasesOf(name) {
    const out = new Set([name.trim()]);
    for (const part of name.split(/[（）()、/／,，;；]+/)) {
        const clean = part.trim();
        if (clean.length >= 2)
            out.add(clean);
    }
    return [...out].filter(item => item !== '');
}
export function personMatches(person, text) {
    return [person.name, ...person.aliases].some(name => name.length >= 2 && text.includes(name));
}
export function renderPeople(people, maxChars = 600) {
    if (people.length === 0)
        return '';
    const lines = people.map(person => {
        const parts = [];
        if (person.role !== '')
            parts.push(person.role);
        if (person.understanding !== '')
            parts.push(person.understanding);
        parts.push('熟 ' + String(Math.round(person.closeness)) + '/5' + (person.feel === '' ? '' : '，' + person.feel));
        const alias = person.aliases.length > 0 ? '（' + person.aliases.join('、') + '）' : '';
        return '[[' + person.name + ']]' + alias + '：' + parts.join('；');
    });
    const text = '【你认识的人】\n' + lines.join('\n');
    return text.length > maxChars ? text.slice(0, maxChars) + '…' : text;
}
export class PeopleStore {
    root;
    constructor(root) {
        this.root = root;
    }
    dir(chatKey, card) {
        return join(this.root, chatKey.replace(':', '-'), 'persona', slugOf(card));
    }
    file(chatKey, card) {
        return join(this.dir(chatKey, card), 'people.json');
    }
    async list(chatKey, card, now = Date.now()) {
        const raw = await this.read(chatKey, card);
        return Object.values(raw.people)
            .map(person => {
            // 每 7 天不互动，熟络度回落 0.1（只影响读取/注入，不单独写盘）
            const weeks = Math.floor(Math.max(0, now - person.lastAt) / (7 * 86_400_000));
            return { ...person, closeness: Math.max(0, person.closeness - weeks * 0.1) };
        })
            .sort((a, b) => b.lastAt - a.lastAt);
    }
    async read(chatKey, card) {
        try {
            const parsed = JSON.parse(await readFile(this.file(chatKey, card), 'utf8'));
            const people = {};
            for (const [key, value] of Object.entries(parsed.people ?? {})) {
                if (value === null || typeof value !== 'object')
                    continue;
                const item = value;
                const name = typeof item.name === 'string' && item.name.trim() !== '' ? item.name.trim() : key;
                people[key] = {
                    name,
                    aliases: Array.isArray(item.aliases) ? item.aliases.filter((x) => typeof x === 'string' && x.trim() !== '') : aliasesOf(name).filter(alias => alias !== name),
                    role: typeof item.role === 'string' ? item.role : '',
                    understanding: typeof item.understanding === 'string' ? item.understanding : '',
                    closeness: typeof item.closeness === 'number' && Number.isFinite(item.closeness) ? clamp(item.closeness, 0, 5) : 2,
                    feel: typeof item.feel === 'string' ? item.feel : '',
                    updatedAt: typeof item.updatedAt === 'number' ? item.updatedAt : Date.now(),
                    lastAt: typeof item.lastAt === 'number' ? item.lastAt : Date.now(),
                };
            }
            return { version: 2, people };
        }
        catch {
            return { version: 0, people: {} };
        }
    }
    async find(chatKey, card, name) {
        const people = await this.list(chatKey, card);
        const clean = name.trim();
        return people.find(person => person.name === clean || person.aliases.includes(clean));
    }
    /** 归档：只更新身份/角色，不碰 understanding/closeness。 */
    async upsertIdentity(chatKey, card, name, role, aliases = []) {
        const rawName = name.trim().slice(0, 40);
        if (rawName === '')
            return undefined;
        const cleanName = baseNameOf(rawName);
        const file = await this.read(chatKey, card);
        const existing = Object.values(file.people).find(person => person.name === cleanName || person.aliases.includes(cleanName) || person.aliases.includes(rawName));
        const now = Date.now();
        const merged = {
            name: existing?.name ?? cleanName,
            aliases: [...new Set([...(existing?.aliases ?? []), ...aliases.map(x => x.trim()).filter(x => x !== '' && x !== cleanName), ...aliasesOf(rawName).filter(x => x !== cleanName)])].slice(0, 8),
            role: role.trim().slice(0, MAX_TEXT) || existing?.role || '',
            understanding: existing?.understanding ?? '',
            closeness: existing?.closeness ?? 2,
            feel: existing?.feel ?? '',
            updatedAt: now,
            lastAt: existing?.lastAt ?? now,
        };
        return await this.savePerson(chatKey, card, file, merged);
    }
    /** 每日回顾/工具：更新对这个人的具体理解。 */
    async setUnderstanding(chatKey, card, name, text, aliases = []) {
        const rawName = name.trim().slice(0, 40);
        const cleanName = baseNameOf(rawName);
        const clean = text.trim().slice(0, MAX_TEXT);
        if (cleanName === '' || clean === '')
            return undefined;
        const file = await this.read(chatKey, card);
        const existing = Object.values(file.people).find(person => person.name === cleanName || person.aliases.includes(cleanName) || person.aliases.includes(rawName));
        const now = Date.now();
        const merged = {
            name: existing?.name ?? cleanName,
            aliases: [...new Set([...(existing?.aliases ?? []), ...aliases.map(x => x.trim()).filter(x => x !== '' && x !== cleanName), ...aliasesOf(rawName).filter(x => x !== cleanName)])].slice(0, 8),
            role: existing?.role ?? '',
            understanding: clean,
            closeness: existing?.closeness ?? 2,
            feel: existing?.feel ?? '',
            updatedAt: now,
            lastAt: now,
        };
        return await this.savePerson(chatKey, card, file, merged);
    }
    /** 关系：熟络度/最近感受。 */
    async setRelation(chatKey, card, name, patch, now = Date.now()) {
        const rawName = name.trim().slice(0, 40);
        const cleanName = baseNameOf(rawName);
        if (cleanName === '')
            return undefined;
        const file = await this.read(chatKey, card);
        const existing = Object.values(file.people).find(person => person.name === cleanName || person.aliases.includes(cleanName) || person.aliases.includes(rawName));
        const merged = {
            name: existing?.name ?? cleanName,
            aliases: [...new Set([...(existing?.aliases ?? []), ...aliasesOf(rawName).filter(x => x !== cleanName)])].slice(0, 8),
            role: existing?.role ?? '',
            understanding: existing?.understanding ?? '',
            closeness: clamp(patch.closeness ?? existing?.closeness ?? 2, 0, 5),
            feel: (patch.feel ?? existing?.feel ?? '').trim().slice(0, 120),
            updatedAt: now,
            lastAt: now,
        };
        return await this.savePerson(chatKey, card, file, merged);
    }
    async bump(chatKey, card, name, delta, feel) {
        const existing = await this.find(chatKey, card, name);
        return await this.setRelation(chatKey, card, name, { closeness: (existing?.closeness ?? 2) + delta, feel });
    }
    /** 命中注入：一个人只出一行。 */
    async injection(chatKey, card, text) {
        const people = await this.list(chatKey, card);
        const hit = people.filter(person => personMatches(person, text)).slice(0, 2);
        return renderPeople(hit);
    }
    /** 文件不存在时才加载旧数据并迁移（旧数据读取由调用方延迟提供）。 */
    async ensure(chatKey, card, loadLegacy) {
        const exists = await readFile(this.file(chatKey, card), 'utf8').then(() => true, () => false);
        if (exists)
            return;
        await this.migrate(chatKey, card, await loadLegacy());
    }
    /** 一次性迁移：relations + 人物 know 页 + 旧 items(person) → people.json。 */
    async migrate(chatKey, card, legacy) {
        const exists = await readFile(this.file(chatKey, card), 'utf8').then(() => true, () => false);
        if (exists)
            return;
        const people = {};
        const now = Date.now();
        const put = (name, patch) => {
            const clean = name.trim().slice(0, 40);
            if (clean === '')
                return;
            const current = people[clean];
            people[clean] = {
                name: clean,
                aliases: [...new Set([...(current?.aliases ?? []), ...aliasesOf(clean).filter(x => x !== clean)])].slice(0, 8),
                role: patch.role ?? current?.role ?? '',
                understanding: patch.understanding ?? current?.understanding ?? '',
                closeness: patch.closeness ?? current?.closeness ?? 2,
                feel: patch.feel ?? current?.feel ?? '',
                updatedAt: now,
                lastAt: patch.lastAt ?? current?.lastAt ?? now,
            };
        };
        for (const relation of legacy.relations ?? [])
            put(relation.name, { closeness: relation.closeness, feel: relation.feel, lastAt: relation.lastAt });
        for (const page of legacy.pages ?? []) {
            const person = people[page.title];
            if (person !== undefined)
                person.understanding = page.content.slice(0, MAX_TEXT);
        }
        for (const text of legacy.peopleTexts ?? []) {
            const [name, ...rest] = text.split('：');
            if (name !== undefined)
                put(name, { role: rest.join('：').slice(0, MAX_TEXT) });
        }
        const entries = Object.entries(people).sort((a, b) => b[1].lastAt - a[1].lastAt).slice(0, MAX_PEOPLE);
        await this.write(chatKey, card, { version: 2, people: Object.fromEntries(entries) });
    }
    async savePerson(chatKey, card, file, person) {
        file.people[person.name] = person;
        const entries = Object.entries(file.people).sort((a, b) => b[1].lastAt - a[1].lastAt).slice(0, MAX_PEOPLE);
        await this.write(chatKey, card, { version: 2, people: Object.fromEntries(entries) });
        return person;
    }
    async write(chatKey, card, file) {
        const dir = this.dir(chatKey, card);
        await mkdir(dir, { recursive: true });
        const path = this.file(chatKey, card);
        await writeFile(path + '.tmp', JSON.stringify(file, null, 2), 'utf8');
        await rename(path + '.tmp', path);
    }
}
