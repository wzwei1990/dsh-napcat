import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { applyMoodEvent, defaultMood, eventOf, PersonaStateStore, renderPersonaState } from '../lib/personastate.js'

test('心情事件：@/夸/怼/深夜 识别', () => {
  assert.equal(eventOf('@大肥鱼 在吗'), 'mention')
  assert.equal(eventOf('大肥鱼今天好可爱'), 'praise')
  assert.equal(eventOf('你也太菜了'), 'insult')
  assert.equal(eventOf('夜深了', 2), 'late_night')
  assert.equal(eventOf('中午吃啥', 12), 'normal')
})

test('心情事件：被夸涨心情、被怼掉心情', () => {
  const base = defaultMood(1000)
  assert.ok(applyMoodEvent(base, 'praise', 2000).mood >= base.mood)
  assert.ok(applyMoodEvent(base, 'insult', 2000).mood <= base.mood)
  assert.ok(applyMoodEvent(base, 'mention', 2000).energy >= base.energy)
})

test('人格状态：按群/卡隔离，读写 self/日记/mood', async () => {
  const root = await mkdtemp(join(tmpdir(), 'napcat-pstate-'))
  try {
    const store = new PersonaStateStore({ root })
    await store.saveSelf('group:1', '大肥鱼', '我是一条鱼')
    await store.saveDiary('group:1', '大肥鱼', '2026-12-02', '今天群里很吵')
    await store.saveMood('group:1', '大肥鱼', { mood: 4, energy: 3, reason: '被夸', updatedAt: Date.now() })
    const a = await store.load('group:1', '大肥鱼')
    const b = await store.load('group:1', '另一张卡')
    assert.equal(a.self, '我是一条鱼')
    assert.equal(a.diaries[0]?.text, '今天群里很吵')
    assert.equal(a.mood.mood, 4)
    assert.equal(b.self, '')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('人格状态：渲染带状态/自我/日记并受长度限制', () => {
  const text = renderPersonaState({ self: '我'.repeat(600), mood: defaultMood(), diaries: [{ date: '2026-12-02', text: '今天很吵' }] }, 200)
  assert.ok(text.includes('你现在的状态'))
  assert.ok(text.length <= 201)
})

test('日记 topics：解析、保存、注入', async () => {
  const { parseDiaryPayload } = await import('../lib/diary.js')
  const parsed = parseDiaryPayload('{"diary":"a","self":"","topics":["问他新游戏","约他打本",""]}')
  assert.deepEqual(parsed.topics, ['问他新游戏', '约他打本'])
  const root = await mkdtemp(join(tmpdir(), 'napcat-topics-'))
  try {
    const store = new PersonaStateStore({ root })
    await store.saveTopics('group:1', '大肥鱼', ['问他新游戏', '约他打本'])
    const state = await store.load('group:1', '大肥鱼')
    assert.deepEqual(state.topics, ['问他新游戏', '约他打本'])
    assert.ok(renderPersonaState(state).includes('你这两天想聊的'))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('MemoryStore.chatKeys：从记忆目录反推会话 key', async () => {
  const root = await mkdtemp(join(tmpdir(), 'napcat-keys-'))
  try {
    const { MemoryStore } = await import('../lib/memory.js')
    const store = new MemoryStore({ ctx: {}, root, spacePrefix: 'napcat-', backend: 'file', recentLimit: 10, injectRecent: 5, injectMaxChars: 1000, log: () => {} })
    const { mkdir } = await import('node:fs/promises')
    await mkdir(join(root, 'group-123'), { recursive: true })
    await mkdir(join(root, 'private-456'), { recursive: true })
    const keys = await store.chatKeys()
    assert.ok(keys.includes('group:123'))
    assert.ok(keys.includes('private:456'))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('摘要存在时日记只注入 1 篇且更短', () => {
  const state = {
    self: '',
    mood: defaultMood(),
    diaries: [
      { date: '2026-12-02', text: 'A'.repeat(120) },
      { date: '2026-12-01', text: 'B'.repeat(120) },
    ],
    topics: [],
  }
  const two = renderPersonaState(state)
  const one = renderPersonaState(state, 800, { diaryLimit: 1 })
  assert.ok(two.includes('12-02') && two.includes('12-01'))
  assert.ok(one.includes('12-02') && !one.includes('12-01'))
  assert.ok(one.length < two.length)
})

test('topics 超过 2 天自动过期', async () => {
  const root = await mkdtemp(join(tmpdir(), 'napcat-topics2-'))
  try {
    const store = new PersonaStateStore({ root })
    const old = new Date(Date.now() - 3 * 86_400_000).toISOString().slice(0, 10)
    await store.saveTopics('group:1', '大肥鱼', ['旧话题'], old)
    const state = await store.load('group:1', '大肥鱼')
    assert.deepEqual(state.topics, [])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('MemoryStore 热缓存：写入后立即可见（不返回旧值）', async () => {
  const root = await mkdtemp(join(tmpdir(), 'napcat-cache-'))
  try {
    const { MemoryStore } = await import('../lib/memory.js')
    const store = new MemoryStore({ ctx: {}, root, spacePrefix: 'napcat-', backend: 'file', recentLimit: 20, injectRecent: 10, injectMaxChars: 2000, log: () => {} })
    const before = await store.readItems('group:1')
    assert.equal(before.length, 0)
    await store.mergeItemsInto('group:1', [{ kind: 'setting', text: '群规矩' }])
    const after = await store.readItems('group:1')
    assert.ok(after.some(item => item.text === '群规矩'))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('生活线：保存后注入，且不混进 topics', async () => {
  const root = await mkdtemp(join(tmpdir(), 'napcat-life-'))
  try {
    const store = new PersonaStateStore({ root })
    await store.saveLife('group:1', '大肥鱼', ['把绝区零支线打完'])
    const state = await store.load('group:1', '大肥鱼')
    assert.deepEqual(state.life, ['把绝区零支线打完'])
    assert.deepEqual(state.topics, [])
    assert.ok(renderPersonaState(state).includes('你最近想做的事'))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('原文检索：recent 与日记能按关键词搜到', async () => {
  const root = await mkdtemp(join(tmpdir(), 'napcat-search-'))
  try {
    const { MemoryStore } = await import('../lib/memory.js')
    const mem = new MemoryStore({ ctx: {}, root, spacePrefix: 'napcat-', backend: 'file', recentLimit: 50, injectRecent: 10, injectMaxChars: 2000, log: () => {} })
    await mem.appendRecent('group:1', { nick: '胡椒', text: '今天把绝区零支线做了' })
    const hits = await mem.searchRecent('group:1', '绝区零')
    assert.equal(hits.length, 1)
    assert.ok(hits[0].includes('绝区零'))
    const pstate = new PersonaStateStore({ root })
    await pstate.saveDiary('group:1', '大肥鱼', '2026-12-07', '今天胡椒做了绝区零支线')
    const diaries = await pstate.searchDiaries('group:1', '大肥鱼', '绝区零')
    assert.equal(diaries.length, 1)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('日程：到点命中、触发后不再重复', async () => {
  const root = await mkdtemp(join(tmpdir(), 'napcat-schedule-'))
  try {
    const store = new PersonaStateStore({ root })
    const today = new Date().toISOString().slice(0, 10)
    const hh = String(new Date().getHours()).padStart(2, '0')
    const mm = String(new Date().getMinutes()).padStart(2, '0')
    await store.saveSchedule('group:1', '大肥鱼', today, [{ time: hh + ':' + mm, what: '把绝区零支线打完' }])
    const due = await store.dueSchedule('group:1', '大肥鱼', new Date())
    assert.ok(due !== undefined)
    await store.markScheduleFired('group:1', '大肥鱼', today, due.time)
    assert.equal(await store.dueSchedule('group:1', '大肥鱼', new Date()), undefined)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('日程：启动补触发窗口可放宽到 10 分钟', async () => {
  const root = await mkdtemp(join(tmpdir(), 'napcat-schedule-window-'))
  try {
    const store = new PersonaStateStore({ root })
    const now = new Date()
    const past = new Date(now.getTime() - 6 * 60_000)
    const today = now.toISOString().slice(0, 10)
    const hh = String(past.getHours()).padStart(2, '0')
    const mm = String(past.getMinutes()).padStart(2, '0')
    await store.saveSchedule('group:1', '大肥鱼', today, [{ time: hh + ':' + mm, what: '补提醒' }])
    assert.equal(await store.dueSchedule('group:1', '大肥鱼', now, 2), undefined)
    assert.ok(await store.dueSchedule('group:1', '大肥鱼', now, 10) !== undefined)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
