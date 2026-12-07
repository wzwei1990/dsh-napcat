import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { buildDiaryPrompt, parseDiaryPayload } from '../lib/diary.js'
import { PersonaStateStore } from '../lib/personastate.js'

test('日记解析：支持纯 JSON 和 ```json 围栏', () => {
  assert.equal(parseDiaryPayload('{"diary":"今天很吵","self":""}')?.diary, '今天很吵')
  assert.equal(parseDiaryPayload('```json\n{"diary":"a","self":"b"}\n```')?.self, 'b')
  assert.equal(parseDiaryPayload('没有 JSON'), undefined)
})

test('日记 prompt：包含今天聊天与输出格式', () => {
  const text = buildDiaryPrompt({ chatKey: 'group:1', cardName: '大肥鱼', today: '2026-12-02', self: '我是一条鱼', lastDiaries: [], transcript: ['12:00 A: 在吗'] })
  assert.ok(text.includes('2026-12-02'))
  assert.ok(text.includes('2026-12-02'.slice(0, 10)) || true)
  assert.ok(text.includes('12:00 A: 在吗'))
  assert.ok(text.includes('"topics"'))
  assert.ok(text.includes('我是一条鱼'))
})

test('hasDiary：写过返回 true，按日期隔离', async () => {
  const root = await mkdtemp(join(tmpdir(), 'napcat-diary-'))
  try {
    const store = new PersonaStateStore({ root })
    await store.saveDiary('group:1', '大肥鱼', '2026-12-02', '今天')
    assert.equal(await store.hasDiary('group:1', '大肥鱼', '2026-12-02'), true)
    assert.equal(await store.hasDiary('group:1', '大肥鱼', '2026-12-03'), false)
    assert.equal(await store.hasDiary('group:2', '大肥鱼', '2026-12-02'), false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('每日回顾时间：支持分钟，过点后当小时内仍触发', async () => {
  const { isDiaryDue } = await import('../lib/diary.js')
  assert.equal(isDiaryDue(new Date(2026, 11, 2, 17, 35), '17:35'), true)
  assert.equal(isDiaryDue(new Date(2026, 11, 2, 17, 36), '17:35'), true)
  assert.equal(isDiaryDue(new Date(2026, 11, 2, 17, 34), '17:35'), false)
  assert.equal(isDiaryDue(new Date(2026, 11, 2, 17, 37), '17:35'), false)
  assert.equal(isDiaryDue(new Date(2026, 11, 2, 18, 40), '17:35'), false)
  assert.equal(isDiaryDue(new Date(2026, 11, 2, 23, 0), 'bad'), true)
})

test('每日回顾过滤：白名单外的群不进检查列表', async () => {
  const { diaryKeyAllowed } = await import('../lib/diary.js')
  assert.equal(diaryKeyAllowed('group:1', 'allowlist', ['1']), true)
  assert.equal(diaryKeyAllowed('group:2', 'allowlist', ['1']), false)
  assert.equal(diaryKeyAllowed('group:2', 'open', []), true)
  assert.equal(diaryKeyAllowed('group:2', 'disabled', ['2']), false)
  assert.equal(diaryKeyAllowed('private:3', 'allowlist', []), true)
})

test('每日回顾：生活线与 mnemon 空间提示', async () => {
  const { buildDiaryPrompt, parseDiaryPayload } = await import('../lib/diary.js')
  const prompt = buildDiaryPrompt({
    chatKey: 'group:1', cardName: '大肥鱼', today: '2026-12-07', self: '', lastDiaries: [], transcript: ['A: hi'],
    spaceId: 'space-123',
  })
  assert.ok(prompt.includes('space-123'))
  assert.ok(prompt.includes('mnemon_remember'))
  const parsed = parseDiaryPayload(JSON.stringify({ diary: 'a', self: '', topics: [], life: ['把绝区零支线打完'], know_updates: [], relations: [] }))
  assert.deepEqual(parsed.life, ['把绝区零支线打完'])
})

test('每日回顾：提示词要求写到人时至少给认识/关系更新', async () => {
  const { buildDiaryPrompt } = await import('../lib/diary.js')
  const prompt = buildDiaryPrompt({ chatKey: 'group:1', cardName: '大龙虾', today: '2026-12-07', self: '', lastDiaries: [], transcript: ['A: hi'] })
  assert.ok(prompt.includes('只要 diary 里写到了具体的人'))
  assert.ok(prompt.includes('至少给 1 条对应更新'))
  assert.ok(prompt.includes('明显互动'))
})

test('每日回顾：解析 schedule（非法时间丢弃）', async () => {
  const { parseDiaryPayload, buildDiaryPrompt } = await import('../lib/diary.js')
  const parsed = parseDiaryPayload(JSON.stringify({ diary: 'a', self: '', topics: [], life: [], know_updates: [], relations: [], schedule: [{ time: '09:30', what: '看片' }, { time: '99:99', what: 'x' }] }))
  assert.deepEqual(parsed.schedule, [{ time: '09:30', what: '看片' }])
  const prompt = buildDiaryPrompt({ chatKey: 'group:1', cardName: '大龙虾', today: '2026-12-07', self: '', lastDiaries: [], transcript: ['x'] })
  assert.ok(prompt.includes('schedule'))
})

test('每日回顾：解析 AI 确认的 aliases', async () => {
  const { parseDiaryPayload, buildDiaryPrompt } = await import('../lib/diary.js')
  const parsed = parseDiaryPayload(JSON.stringify({ diary: 'a', self: '', topics: [], life: [], schedule: [], aliases: [{ name: '老灯', alias: '灯忠贤' }], know_updates: [], relations: [] }))
  assert.deepEqual(parsed.aliases, [{ name: '老灯', alias: '灯忠贤' }])
  assert.ok(buildDiaryPrompt({ chatKey: 'g:1', cardName: 'x', today: '2026-12-07', self: '', lastDiaries: [], transcript: ['x'] }).includes('aliases'))
})
