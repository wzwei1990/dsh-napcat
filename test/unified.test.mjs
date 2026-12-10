import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { UnifiedStore, renderEntities } from '../lib/unified.js'

async function seedLegacy(root) {
  const chat = join(root, 'group-1')
  const persona = join(chat, 'persona', '大肥鱼')
  await mkdir(persona, { recursive: true })
  await writeFile(join(chat, 'items.json'), JSON.stringify({ items: [
    { kind: 'setting', text: '群主叫帅哥' },
    { kind: 'person', text: '阿杰：做后端' },
  ] }))
  await writeFile(join(chat, 'summary.json'), JSON.stringify({ text: '最近在聊换工作', from: 1, to: 2 }))
  await writeFile(join(chat, 'space.json'), JSON.stringify({ id: 'space-1' }))
  await writeFile(join(persona, 'relations.json'), JSON.stringify({ 阿杰: { name: '阿杰', closeness: 4, feel: '熟', lastAt: Date.now() } }))
  await writeFile(join(persona, 'know.json'), JSON.stringify({
    阿杰: { slug: '阿杰', title: '阿杰', content: '最近在换工作', updatedAt: Date.now() },
    公司: { slug: '公司', title: '公司搬家', content: '下周三', updatedAt: Date.now() },
  }))
}

test('统一记忆图：迁移旧文件到单份 memory.json', async () => {
  const root = await mkdtemp(join(tmpdir(), 'napcat-unified-'))
  try {
    await seedLegacy(root)
    const store = new UnifiedStore(root)
    const memory = await store.load('group:1', '大肥鱼')
    assert.equal(memory.summary.text, '最近在聊换工作')
    assert.equal(memory.spaceId, 'space-1')
    const person = store.personOf(memory, '阿杰')
    assert.equal(person.role, '做后端')
    assert.equal(person.understanding, '最近在换工作')
    assert.equal(person.closeness, 4)
    assert.ok(store.factsOf(memory, 'setting', 10).includes('群主叫帅哥'))
    const topic = store.entitiesOf(memory).find(entity => entity.type === 'topic' && entity.title === '公司搬家')
    assert.ok(topic !== undefined)
    // 文件只有 memory.json 这一份
    const raw = JSON.parse(await readFile(join(root, 'group-1', 'persona', '大肥鱼', 'memory.json'), 'utf8'))
    assert.equal(raw.version, 3)
    assert.equal(raw.summary.text, '最近在聊换工作')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('统一记忆图：归档写摘要/事实/人物，并给事件连人物', async () => {
  const root = await mkdtemp(join(tmpdir(), 'napcat-unified-archive-'))
  try {
    const store = new UnifiedStore(root)
    const recentDay = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10)
    const memory = await store.applyArchive('group:1', '大肥鱼', {
      summary: '阿杰换工作了',
      people: [{ name: '阿杰', style: '做后端' }],
      setting: [{ text: '群主叫帅哥' }],
      event: [{ text: '阿杰宣布换工作', when: recentDay }],
    })
    assert.equal(memory.summary.text, '阿杰换工作了')
    assert.ok(store.personOf(memory, '阿杰') !== undefined)
    const event = memory.facts.event.find(item => item.text.includes('阿杰宣布换工作'))
    assert.ok(event !== undefined)
    assert.ok(memory.links.some(link => link.from.startsWith('event:') && link.to === 'person:阿杰'))
    assert.ok(renderEntities(memory, '阿杰怎么样了').includes('[[阿杰]]'))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('统一记忆图：日记只给提到的人连 link，并更新理解/关系', async () => {
  const root = await mkdtemp(join(tmpdir(), 'napcat-unified-diary-'))
  try {
    const store = new UnifiedStore(root)
    await store.applyArchive('group:1', '大肥鱼', { people: [{ name: '阿杰', style: '做后端' }, { name: '小美', style: '画画的' }] })
    const memory = await store.applyDiary('group:1', '大肥鱼', {
      know_updates: [{ title: '阿杰', content: '最近在换工作' }],
      relations: [{ name: '阿杰', closeness: 4, feel: '刚夸过我' }],
    }, '2026-12-03', '今天阿杰跟我说他要换工作了')
    assert.ok(memory.links.some(link => link.to === 'person:阿杰' && link.from === 'diary:2026-12-03'))
    assert.equal(memory.links.some(link => link.to === 'person:小美'), false)
    assert.equal(store.personOf(memory, '阿杰').understanding, '最近在换工作')
    assert.equal(store.personOf(memory, '阿杰').closeness, 4)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('统一记忆图：并发写同一份文件不会丢更新', async () => {
  const root = await mkdtemp(join(tmpdir(), 'napcat-unified-lock-'))
  try {
    const store = new UnifiedStore(root)
    await Promise.all(Array.from({ length: 20 }, () => store.bump('group:1', '大肥鱼', '阿杰', 0.1, '并发')))
    const memory = await store.load('group:1', '大肥鱼')
    const person = store.personOf(memory, '阿杰')
    assert.ok(person !== undefined)
    assert.ok(Math.abs(person.closeness - 4) < 1e-9) // 2 + 20×0.1
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('统一记忆图：归档与日记并发，摘要和人物都保留', async () => {
  const root = await mkdtemp(join(tmpdir(), 'napcat-unified-race-'))
  try {
    const store = new UnifiedStore(root)
    await Promise.all([
      store.applyArchive('group:1', '大肥鱼', {
        summary: '归档摘要',
        people: [{ name: '阿杰', style: '做后端' }],
        setting: [{ text: '群规' }],
      }),
      store.applyDiary('group:1', '大肥鱼', {
        know_updates: [{ title: '阿杰', content: '换工作' }],
        relations: [{ name: '阿杰', closeness: 4, feel: '熟' }],
      }, '2026-12-03', '今天阿杰说换工作'),
    ])
    const memory = await store.load('group:1', '大肥鱼')
    assert.equal(memory.summary.text, '归档摘要')
    assert.equal(store.personOf(memory, '阿杰').role, '做后端')
    assert.equal(store.personOf(memory, '阿杰').understanding, '换工作')
    assert.ok(store.factsOf(memory, 'setting', 10).includes('群规'))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('注入：没命中人物/话题时不塞随机人物', async () => {
  const root = await mkdtemp(join(tmpdir(), 'napcat-unified-nohit-'))
  try {
    const store = new UnifiedStore(root)
    const memory = await store.applyArchive('group:1', '大肥鱼', { people: [{ name: '阿杰', style: '做后端' }] })
    assert.equal(renderEntities(memory, '今天天气不错'), '')
    assert.ok(renderEntities(memory, '阿杰在吗').includes('[[阿杰]]'))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('注入：话题实体命中时只出话题', async () => {
  const root = await mkdtemp(join(tmpdir(), 'napcat-unified-topic-'))
  try {
    const store = new UnifiedStore(root)
    await store.writeTopic('group:1', '大肥鱼', '绝区零支线', '胡椒今天做了，反馈还不错')
    const memory = await store.load('group:1', '大肥鱼')
    const block = renderEntities(memory, '绝区零支线好玩吗')
    assert.ok(block.includes('[[绝区零支线]]'))
    assert.ok(!block.includes('阿杰'))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('心跳：两个群的增量分开显示', async () => {
  const { formatChatDetail } = await import('../lib/heartbeat.js')
  const text = formatChatDetail([
    { key: 'group:660610917', group: 7, priv: 0, sent: 1 },
    { key: 'group:1103089802', group: 3, priv: 0, sent: 0 },
    { key: 'private:123', group: 0, priv: 2, sent: 1 },
  ])
  assert.ok(text.includes('660610917 收7/发1'))
  assert.ok(text.includes('1103089802 收3'))
  assert.ok(text.includes('私聊123 收2/发1'))
})

test('AI 确认别名：合并同一人并迁移 link', async () => {
  const root = await mkdtemp(join(tmpdir(), 'napcat-merge-'))
  try {
    const store = new UnifiedStore(root)
    await store.applyArchive('group:1', '大肥鱼', { people: [{ name: '老灯', style: '爱接梗' }, { name: '灯忠贤', style: '收藏夹厚' }] })
    await store.mergeAlias('group:1', '大肥鱼', '老灯', '灯忠贤')
    const memory = await store.load('group:1', '大肥鱼')
    const people = Object.values(memory.entities).filter(entity => entity.type === 'person')
    assert.equal(people.length, 1)
    assert.equal(people[0].name, '老灯')
    assert.ok(people[0].aliases.includes('灯忠贤'))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
