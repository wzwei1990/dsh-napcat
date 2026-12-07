/**
 * 统一群记忆图（P3）。
 *
 * 一个群 + 一张人物卡只有一份 memory.json：
 *   summary / facts / entities(person|topic) / links / spaceId
 *
 * 归档、每日回顾、工具、被夸被怼都写这一份；注入只从这里出。
 * 旧文件（items/summary/people/know/relations）只在首次迁移时读，之后不再写。
 * mnemon 空间 id 存在这里；长期检索仍走 mnemon，本地是“当前态”。
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { slugOf } from './paths.js'
import { acquireFileLock } from './maintenance.js'

export type FactKind = 'glossary' | 'setting' | 'preference' | 'style' | 'todo' | 'event'

export interface FactItem {
  text: string
  weight?: number
  expiresAt?: number
}

export interface PersonEntity {
  type: 'person'
  name: string
  aliases: string[]
  role: string
  understanding: string
  closeness: number
  feel: string
  updatedAt: number
  lastAt: number
}

export interface TopicEntity {
  type: 'topic'
  title: string
  content: string
  updatedAt: number
}

export type Entity = PersonEntity | TopicEntity

export interface MemoryLink {
  from: string
  to: string
  rel: string
}

export interface UnifiedMemory {
  version: 3
  summary?: { text: string; from: number; to: number }
  facts: Record<FactKind, FactItem[]>
  entities: Record<string, Entity>
  links: MemoryLink[]
  spaceId?: string
}

export interface ArchiveLike {
  summary?: string
  people?: ReadonlyArray<{ name: string; style?: string; topics?: readonly string[] }>
  glossary?: ReadonlyArray<{ text: string; weight?: number }>
  setting?: ReadonlyArray<{ text: string; weight?: number }>
  preference?: ReadonlyArray<{ text: string; weight?: number }>
  style?: ReadonlyArray<{ text: string; weight?: number }>
  todo?: ReadonlyArray<{ text: string; weight?: number; when?: string }>
  event?: ReadonlyArray<{ text: string; weight?: number; when?: string }>
}

export interface DiaryLike {
  topics?: readonly string[]
  know_updates?: ReadonlyArray<{ title: string; content: string }>
  relations?: ReadonlyArray<{ name: string; closeness: number; feel: string }>
}

const FACT_LIMIT = 30
const ENTITY_LIMIT = 80
const TEXT_LIMIT = 300
const DAY = 86_400_000

function empty(): UnifiedMemory {
  return {
    version: 3,
    facts: { glossary: [], setting: [], preference: [], style: [], todo: [], event: [] },
    entities: {},
    links: [],
  }
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

export function baseNameOf(raw: string): string {
  const full = raw.trim().slice(0, 40)
  const base = full.split(/[（(]/)[0]?.trim() ?? ''
  return base === '' ? full : base
}

export function aliasesOf(name: string): string[] {
  const out = new Set<string>([name.trim()])
  for (const part of name.split(/[（）()、/／,，;；]+/)) {
    const clean = part.trim()
    if (clean.length >= 2) out.add(clean)
  }
  return [...out].filter(item => item !== '')
}

export function entityMatches(entity: Entity, text: string): boolean {
  if (entity.type === 'person') {
    return [entity.name, ...entity.aliases].some(name => name.length >= 2 && text.includes(name))
  }
  return [entity.title, ...aliasesOf(entity.title)].some(name => name.length >= 2 && text.includes(name))
}

export function renderEntities(memory: UnifiedMemory, text: string, maxChars = 650): string {
  const all = Object.values(memory.entities)
  const picked = all.filter(entity => entityMatches(entity, text)).slice(0, 3)
  // 没命中就不注入：否则每条无关消息都会带上两个随机人物
  if (picked.length === 0) return ''
  const lines = picked.map(entity => {
    if (entity.type === 'person') {
      const parts = [entity.role, entity.understanding].filter(part => part !== '')
      parts.push('熟 ' + String(Math.round(entity.closeness)) + '/5' + (entity.feel === '' ? '' : '，' + entity.feel))
      const alias = entity.aliases.length > 0 ? '（' + entity.aliases.join('、') + '）' : ''
      return '[[' + entity.name + ']]' + alias + '：' + parts.join('；')
    }
    return '[[' + entity.title + ']]：' + entity.content.slice(0, 150)
  })
  // 关联：命中的实体带出直接相连的事件/话题
  const keys = new Set(picked.map(entity => entity.type === 'person' ? 'person:' + entity.name : 'topic:' + entity.title))
  const related = memory.links
    .filter(link => keys.has(link.from) || keys.has(link.to))
    .map(link => (keys.has(link.from) ? link.to : link.from))
    .slice(0, 3)
  const relatedLines = [...new Set(related)]
    .map(key => memory.entities[key])
    .filter((entity): entity is Entity => entity !== undefined && !keys.has(entity.type === 'person' ? 'person:' + entity.name : 'topic:' + entity.title))
    .map(entity => '↳ ' + (entity.type === 'person' ? entity.name : entity.title))
  const textOut = '【你记得的人和事】\n' + lines.join('\n') + (relatedLines.length > 0 ? '\n' + relatedLines.join('\n') : '')
  return textOut.length > maxChars ? textOut.slice(0, maxChars) + '…' : textOut
}

export class UnifiedStore {
  /** 同一 chat+card 的写操作串行化：归档/每日回顾/回复/工具可能同时改同一份 memory.json。 */
  private readonly queues = new Map<string, Promise<unknown>>()

  constructor(private readonly root: string) {}

  private async withLock<T>(chatKey: string, card: string, fn: () => Promise<T>): Promise<T> {
    const key = chatKey + '|' + card
    const previous = this.queues.get(key) ?? Promise.resolve()
    // 前一个写失败也要继续排队，不能把后续写入卡死
    const next = previous.catch(() => undefined).then(fn)
    this.queues.set(key, next.then(() => undefined, () => undefined))
    return await next
  }

  private dir(chatKey: string, card: string): string {
    return join(this.root, chatKey.replace(':', '-'), 'persona', slugOf(card))
  }

  private file(chatKey: string, card: string): string {
    return join(this.dir(chatKey, card), 'memory.json')
  }

  private async readMemoryFile(chatKey: string, card: string): Promise<UnifiedMemory | undefined> {
    try {
      const parsed = JSON.parse(await readFile(this.file(chatKey, card), 'utf8')) as Partial<UnifiedMemory>
      if (parsed.version !== 3) return undefined
      return {
        version: 3,
        summary: parsed.summary,
        facts: { ...empty().facts, ...(parsed.facts ?? {}) },
        entities: parsed.entities ?? {},
        links: parsed.links ?? [],
        spaceId: parsed.spaceId,
      }
    } catch {
      return undefined
    }
  }

  /** 只读：不排队，原子 rename 保证读到完整文件。 */
  async load(chatKey: string, card: string): Promise<UnifiedMemory> {
    const existing = await this.readMemoryFile(chatKey, card)
    if (existing !== undefined) return existing
    // 首次迁移才需要锁，避免两个读同时迁移
    return await this.withLock(chatKey, card, async () => {
      const again = await this.readMemoryFile(chatKey, card)
      if (again !== undefined) return again
      const migrated = await this.migrate(chatKey, card)
      await this.save(chatKey, card, migrated)
      return migrated
    })
  }

  /** 写路径专用：调用方已经持有锁。 */
  private async loadUnlocked(chatKey: string, card: string): Promise<UnifiedMemory> {
    const existing = await this.readMemoryFile(chatKey, card)
    if (existing !== undefined) return existing
    const migrated = await this.migrate(chatKey, card)
    await this.save(chatKey, card, migrated)
    return migrated
  }

  async save(chatKey: string, card: string, memory: UnifiedMemory): Promise<void> {
    const dir = this.dir(chatKey, card)
    await mkdir(dir, { recursive: true })
    const path = this.file(chatKey, card)
    // 进程内已有队列；这里再加跨进程锁，避免两个 DSH 实例互相覆盖
    const lock = await acquireFileLock(path, 3000)
    try {
      await writeFile(path + '.tmp', JSON.stringify(memory, null, 2), 'utf8')
      await rename(path + '.tmp', path)
    } finally {
      await lock?.release()
    }
  }

  /** 从旧文件一次性迁移：items + summary + people + know + relations + space。 */
  private async migrate(chatKey: string, card: string): Promise<UnifiedMemory> {
    const memory = empty()
    const chatDir = join(this.root, chatKey.replace(':', '-'))
    const read = async (path: string): Promise<unknown> => {
      try {
        return JSON.parse(await readFile(path, 'utf8'))
      } catch {
        return undefined
      }
    }

    // 事实 + 旧人物
    const items = await read(join(chatDir, 'items.json')) as { items?: Array<Record<string, unknown>> } | undefined
    for (const raw of items?.items ?? []) {
      const kind = raw.kind
      const text = typeof raw.text === 'string' ? raw.text.trim() : ''
      if (text === '') continue
      if (kind === 'person') {
        const [name, ...rest] = text.split('：')
        this.putPerson(memory, name ?? text, { role: rest.join('：') })
        continue
      }
      if (kind === 'glossary' || kind === 'setting' || kind === 'preference' || kind === 'style' || kind === 'todo' || kind === 'event') {
        memory.facts[kind].push({ text, ...(typeof raw.expiresAt === 'number' ? { expiresAt: raw.expiresAt } : {}) })
      }
    }

    // 摘要
    const summary = await read(join(chatDir, 'summary.json')) as { text?: unknown; from?: unknown; to?: unknown } | undefined
    if (summary !== undefined && typeof summary.text === 'string' && summary.text.trim() !== '') {
      memory.summary = {
        text: summary.text.trim().slice(0, 1500),
        from: typeof summary.from === 'number' ? summary.from : 0,
        to: typeof summary.to === 'number' ? summary.to : 0,
      }
    }

    // 新人物档
    const people = await read(join(this.dir(chatKey, card), 'people.json')) as { people?: Record<string, Partial<PersonEntity>> } | undefined
    for (const person of Object.values(people?.people ?? {})) {
      if (person.name === undefined) continue
      this.putPerson(memory, person.name, {
        aliases: person.aliases,
        role: person.role,
        understanding: person.understanding,
        closeness: person.closeness,
        feel: person.feel,
        lastAt: person.lastAt,
      })
    }

    // 旧认识页 + 关系
    const know = await read(join(this.dir(chatKey, card), 'know.json')) as Record<string, { title?: unknown; content?: unknown }> | undefined
    const relations = await read(join(this.dir(chatKey, card), 'relations.json')) as Record<string, { name?: unknown; closeness?: unknown; feel?: unknown }> | undefined
    for (const relation of Object.values(relations ?? {})) {
      if (typeof relation.name !== 'string') continue
      this.putPerson(memory, relation.name, {
        closeness: typeof relation.closeness === 'number' ? relation.closeness : undefined,
        feel: typeof relation.feel === 'string' ? relation.feel : undefined,
      })
    }
    for (const page of Object.values(know ?? {})) {
      const title = typeof page.title === 'string' ? page.title.trim() : ''
      const content = typeof page.content === 'string' ? page.content.trim() : ''
      if (title === '' || content === '') continue
      const person = this.findPerson(memory, title)
      if (person !== undefined) {
        person.understanding = content.slice(0, TEXT_LIMIT)
      } else {
        this.putTopic(memory, title, content)
      }
    }

    // mnemon 空间
    const space = await read(join(chatDir, 'space.json')) as { id?: unknown } | undefined
    if (typeof space?.id === 'string' && space.id.trim() !== '') memory.spaceId = space.id.trim()

    // 清理过期事实
    for (const kind of Object.keys(memory.facts) as FactKind[]) {
      memory.facts[kind] = memory.facts[kind]
        .filter(item => item.expiresAt === undefined || item.expiresAt > Date.now())
        .slice(-FACT_LIMIT)
    }
    return memory
  }

  private findPerson(memory: UnifiedMemory, name: string): PersonEntity | undefined {
    return Object.values(memory.entities).find((entity): entity is PersonEntity =>
      entity.type === 'person' && (entity.name === baseNameOf(name) || entity.aliases.includes(name) || entity.name === name))
  }

  putPerson(memory: UnifiedMemory, rawName: string, patch: Partial<PersonEntity>): PersonEntity {
    const name = baseNameOf(rawName)
    const key = 'person:' + name
    const existing = memory.entities[key]
    const person: PersonEntity = existing !== undefined && existing.type === 'person'
      ? existing
      : { type: 'person', name, aliases: [], role: '', understanding: '', closeness: 2, feel: '', updatedAt: Date.now(), lastAt: Date.now() }
    person.aliases = [...new Set([...person.aliases, ...(patch.aliases ?? []), ...aliasesOf(rawName).filter(alias => alias !== name)])].slice(0, 8)
    if (patch.role !== undefined && patch.role.trim() !== '') person.role = patch.role.trim().slice(0, TEXT_LIMIT)
    if (patch.understanding !== undefined && patch.understanding.trim() !== '') person.understanding = patch.understanding.trim().slice(0, TEXT_LIMIT)
    if (patch.closeness !== undefined) person.closeness = clamp(patch.closeness, 0, 5)
    if (patch.feel !== undefined && patch.feel.trim() !== '') person.feel = patch.feel.trim().slice(0, 120)
    person.updatedAt = Date.now()
    person.lastAt = patch.lastAt ?? person.lastAt
    memory.entities[key] = person
    this.trimEntities(memory)
    return person
  }

  putTopic(memory: UnifiedMemory, title: string, content: string): TopicEntity {
    const clean = title.trim().slice(0, 40)
    const key = 'topic:' + clean
    const existing = memory.entities[key]
    const topic: TopicEntity = existing !== undefined && existing.type === 'topic'
      ? existing
      : { type: 'topic', title: clean, content: '', updatedAt: Date.now() }
    topic.content = content.trim().slice(0, TEXT_LIMIT)
    topic.updatedAt = Date.now()
    memory.entities[key] = topic
    this.trimEntities(memory)
    return topic
  }

  private trimEntities(memory: UnifiedMemory): void {
    const entries = Object.entries(memory.entities)
    if (entries.length <= ENTITY_LIMIT) return
    const kept = entries
      .sort((a, b) => {
        const left = a[1].type === 'person' ? a[1].lastAt : a[1].updatedAt
        const right = b[1].type === 'person' ? b[1].lastAt : b[1].updatedAt
        return right - left
      })
      .slice(0, ENTITY_LIMIT)
    memory.entities = Object.fromEntries(kept)
  }

  /** 归档落盘：摘要/事实/人物身份，事件自动连到提到的人/话题。 */
  async setSpaceId(chatKey: string, card: string, spaceId: string): Promise<void> {
    if (spaceId.trim() === '') return
    await this.withLock(chatKey, card, async () => {
      const memory = await this.loadUnlocked(chatKey, card)
      if (memory.spaceId === spaceId) return
      memory.spaceId = spaceId.trim()
      await this.save(chatKey, card, memory)
    })
  }

  async applyArchive(chatKey: string, card: string, payload: ArchiveLike, eventDays = 7): Promise<UnifiedMemory> {
    return await this.withLock(chatKey, card, async () => {
    const memory = await this.loadUnlocked(chatKey, card)
    if (payload.summary !== undefined && payload.summary.trim() !== '') {
      memory.summary = { text: payload.summary.trim().slice(0, 1500), from: memory.summary?.from ?? 0, to: Date.now() }
    }
    for (const person of payload.people ?? []) {
      const detail = [person.style, person.topics !== undefined && person.topics.length > 0 ? '常聊 ' + person.topics.join('/') : '']
        .filter(part => part !== undefined && part !== '')
        .join('；')
      this.putPerson(memory, person.name, { role: detail })
    }
    const kinds: Array<[FactKind, ReadonlyArray<{ text: string; weight?: number; when?: string }> | undefined]> = [
      ['glossary', payload.glossary],
      ['setting', payload.setting],
      ['preference', payload.preference],
      ['style', payload.style],
      ['todo', payload.todo],
      ['event', payload.event],
    ]
    for (const [kind, list] of kinds) {
      for (const item of list ?? []) {
        const text = item.when !== undefined && item.when !== '' ? item.text.trim() + '（' + item.when + '）' : item.text.trim()
        if (text === '') continue
        const expiresAt = kind === 'todo' && item.when !== undefined
          ? Date.parse(item.when + 'T23:59:59') + DAY
          : kind === 'event' && item.when !== undefined
            ? Date.parse(item.when + 'T12:00:00') + eventDays * DAY
            : undefined
        const existing = memory.facts[kind].find(fact => fact.text === text)
        if (existing !== undefined) {
          existing.weight = item.weight ?? existing.weight
          if (expiresAt !== undefined && Number.isFinite(expiresAt)) existing.expiresAt = expiresAt
        } else {
          memory.facts[kind].push({ text, ...(item.weight !== undefined ? { weight: item.weight } : {}), ...(expiresAt !== undefined && Number.isFinite(expiresAt) ? { expiresAt } : {}) })
        }
        // event 自动连到提到的人/话题
        if (kind === 'event') {
          for (const entity of Object.values(memory.entities)) {
            if (entityMatches(entity, text)) {
              const to = entity.type === 'person' ? 'person:' + entity.name : 'topic:' + entity.title
              if (!memory.links.some(link => link.from === 'event:' + text && link.to === to)) {
                memory.links.push({ from: 'event:' + text, to, rel: 'about' })
              }
            }
          }
        }
      }
      memory.facts[kind] = memory.facts[kind]
        .filter(fact => fact.expiresAt === undefined || fact.expiresAt > Date.now())
        .slice(-FACT_LIMIT)
    }
    this.trimEntities(memory)
    await this.save(chatKey, card, memory)
    return memory
    })
  }

  /** 每日回顾落盘：理解/关系/话题，并把日记提到的人记成 link。 */
  async applyDiary(chatKey: string, card: string, payload: DiaryLike, diaryDate: string, diaryText = ''): Promise<UnifiedMemory> {
    return await this.withLock(chatKey, card, async () => {
    const memory = await this.loadUnlocked(chatKey, card)
    for (const rel of payload.relations ?? []) {
      this.putPerson(memory, rel.name, { closeness: rel.closeness, feel: rel.feel })
    }
    for (const update of payload.know_updates ?? []) {
      // 模型常把事件塞进标题（「顿顿·资源站又加一个」）；按分隔符取前缀再匹配人物
      const base = update.title.split(/[·:：\-—]/)[0]?.trim() ?? update.title
      const person = this.findPerson(memory, update.title) ?? this.findPerson(memory, base)
      if (person !== undefined) person.understanding = update.content.trim().slice(0, TEXT_LIMIT)
      else this.putTopic(memory, update.title, update.content)
    }
    for (const topic of payload.topics ?? []) {
      // 只是她“想聊”的话题，不当作 topic 实体，避免污染认识页
      void topic
    }
    for (const entity of Object.values(memory.entities)) {
      if (entity.type === 'person' && entityMatches(entity, diaryText)) {
        // 今天的日记里确实提到谁，才连一条
        const linked = memory.links.some(link => link.from === 'diary:' + diaryDate && link.to === 'person:' + entity.name)
        if (!linked) memory.links.push({ from: 'diary:' + diaryDate, to: 'person:' + entity.name, rel: 'mentions' })
      }
    }
    await this.save(chatKey, card, memory)
    return memory
    })
  }

  /** AI 确认的同一人：把 alias 记录合并进 name，并迁移 link。 */
  async mergeAlias(chatKey: string, card: string, name: string, alias: string): Promise<void> {
    await this.withLock(chatKey, card, async () => {
      const memory = await this.loadUnlocked(chatKey, card)
      const canonical = this.findPerson(memory, name)
      const other = this.findPerson(memory, alias)
      if (canonical === undefined || other === undefined || canonical.name === other.name) {
        if (canonical !== undefined && canonical.name !== alias) {
          canonical.aliases = [...new Set([...canonical.aliases, alias])].slice(0, 8)
          await this.save(chatKey, card, memory)
        }
        return
      }
      canonical.aliases = [...new Set([...canonical.aliases, other.name, ...other.aliases, alias])].filter(item => item !== canonical.name).slice(0, 8)
      if (canonical.role === '') canonical.role = other.role
      if (canonical.understanding === '') canonical.understanding = other.understanding
      canonical.closeness = Math.max(canonical.closeness, other.closeness)
      if (other.feel !== '') canonical.feel = other.feel
      canonical.lastAt = Math.max(canonical.lastAt, other.lastAt)
      delete memory.entities['person:' + other.name]
      const from = 'person:' + other.name
      const to = 'person:' + canonical.name
      memory.links = memory.links.map(link => ({
        ...link,
        from: link.from === from ? to : link.from,
        to: link.to === from ? to : link.to,
      }))
      await this.save(chatKey, card, memory)
    })
  }

  /** 工具直接写：人物理解 / 关系 / 话题。 */
  async setUnderstanding(chatKey: string, card: string, name: string, text: string): Promise<void> {
    await this.withLock(chatKey, card, async () => {
      const memory = await this.loadUnlocked(chatKey, card)
      this.putPerson(memory, name, { understanding: text })
      await this.save(chatKey, card, memory)
    })
  }

  async setRelation(chatKey: string, card: string, name: string, closeness: number, feel: string): Promise<void> {
    await this.withLock(chatKey, card, async () => {
      const memory = await this.loadUnlocked(chatKey, card)
      this.putPerson(memory, name, { closeness, feel })
      await this.save(chatKey, card, memory)
    })
  }

  async bump(chatKey: string, card: string, name: string, delta: number, feel: string): Promise<void> {
    await this.withLock(chatKey, card, async () => {
      const memory = await this.loadUnlocked(chatKey, card)
      const person = this.findPerson(memory, name)
      this.putPerson(memory, name, { closeness: (person?.closeness ?? 2) + delta, feel })
      await this.save(chatKey, card, memory)
    })
  }

  async writeTopic(chatKey: string, card: string, title: string, content: string): Promise<void> {
    await this.withLock(chatKey, card, async () => {
      const memory = await this.loadUnlocked(chatKey, card)
      this.putTopic(memory, title, content)
      await this.save(chatKey, card, memory)
    })
  }

  /** 注入用事实：只取未过期的。 */
  factsOf(memory: UnifiedMemory, kind: FactKind, limit: number): string[] {
    const now = Date.now()
    return memory.facts[kind]
      .filter(fact => fact.expiresAt === undefined || fact.expiresAt > now)
      .sort((a, b) => (b.weight ?? 1) - (a.weight ?? 1))
      .slice(0, limit)
      .map(fact => fact.text)
  }

  entitiesOf(memory: UnifiedMemory): Entity[] {
    return Object.values(memory.entities)
  }

  personOf(memory: UnifiedMemory, name: string): PersonEntity | undefined {
    return this.findPerson(memory, name)
  }
}
