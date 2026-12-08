import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ParseStore, canonicalKey } from '../lib/parse-store.js'

test('ParseStore：同 key 只解析一次，并发共享', async () => {
  let calls = 0
  const store = new ParseStore()
  const loader = async () => { calls += 1; return { block: 'ok' } }
  const [a, b] = await Promise.all([
    store.resolve('bili', 'https://www.bilibili.com/video/BV1?spm_id_from=x', loader),
    store.resolve('bili', 'https://www.bilibili.com/video/BV1?spm_id_from=y', loader),
  ])
  assert.equal(calls, 1)
  assert.equal(a.block, 'ok')
  assert.equal(b.block, 'ok')
  assert.equal(store.get('bili', 'https://www.bilibili.com/video/BV1').block, 'ok')
})

test('ParseStore：失败负缓存 2 分钟', async () => {
  let now = 1_000_000
  let calls = 0
  const store = new ParseStore(() => now)
  const fail = async () => { calls += 1; throw new Error('boom') }
  await store.resolve('url', 'https://x.test/a', fail)
  await store.resolve('url', 'https://x.test/a', fail)
  assert.equal(calls, 1)
  now += 2 * 60_000 + 1
  await store.resolve('url', 'https://x.test/a', fail)
  assert.equal(calls, 2)
})

test('ParseStore：usedAt 独立于过期', async () => {
  const store = new ParseStore()
  await store.resolve('qq-video', 'file-1', async () => ({ block: 'v' }))
  store.markUsed('qq-video', 'file-1')
  assert.equal(store.used('qq-video', 'file-1'), true)
  assert.equal(store.get('qq-video', 'file-1').block, 'v')
})

test('ParseStore：URL 规范化去掉跟踪参数', () => {
  assert.equal(canonicalKey('bili', 'https://www.bilibili.com/video/BV1?spm_id_from=x&vd_source=y'), 'https://www.bilibili.com/video/BV1')
})
