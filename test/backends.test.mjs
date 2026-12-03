import test from 'node:test'
import assert from 'node:assert/strict'

import { BACKEND_IDS, backendOf, resolveConfig } from '../lib/config.js'

test('默认：固定两个槽位，activeBackend 落在 napcat', () => {
  const c = resolveConfig({})
  assert.deepEqual(c.backends.map(b => b.id), [...BACKEND_IDS])
  assert.equal(c.activeBackend, 'napcat')
  assert.equal(c.backends[0].label, 'NapCat')
  assert.equal(c.backends[1].label, 'qq-protocol')
  assert.equal(c.backends[1].port, 6700)
})

test('旧配置迁移：顶层 url/token/botQQ 进 napcat 槽，gocq 为空', () => {
  const c = resolveConfig({ url: 'ws://old:3001', accessToken: 'tok', botQQ: '424330152' })
  const napcat = backendOf(c, 'napcat')
  assert.equal(napcat.url, 'ws://old:3001')
  assert.equal(napcat.accessToken, 'tok')
  assert.equal(napcat.botQQ, '424330152')
  const gocq = backendOf(c, 'gocq')
  assert.equal(gocq.url, '')
  assert.equal(c.activeBackend, 'napcat')
})

test('显式 backends + activeBackend=gocq 原样保留', () => {
  const c = resolveConfig({
    activeBackend: 'gocq',
    backends: [
      { id: 'napcat', label: 'NapCat', mode: 'forward', url: 'ws://a:3001', accessToken: 'ta', host: '127.0.0.1', port: 8643, botQQ: '1', reconnectMaxAttempts: 0 },
      { id: 'gocq', label: 'qq-protocol', mode: 'forward', url: 'ws://127.0.0.1:6700', accessToken: 'tb', host: '127.0.0.1', port: 6700, botQQ: '2', reconnectMaxAttempts: 3 },
    ],
  })
  assert.equal(c.activeBackend, 'gocq')
  const active = backendOf(c)
  assert.equal(active.url, 'ws://127.0.0.1:6700')
  assert.equal(active.accessToken, 'tb')
  assert.equal(active.reconnectMaxAttempts, 3)
})

test('activeBackend 指向不存在的槽位时，回落到第一个有地址的', () => {
  const c = resolveConfig({
    activeBackend: 'nope',
    backends: [
      { id: 'napcat', label: '', mode: 'forward', url: '', accessToken: '', host: '127.0.0.1', port: 8643, botQQ: '', reconnectMaxAttempts: 0 },
      { id: 'gocq', label: '', mode: 'forward', url: 'ws://127.0.0.1:6700', accessToken: '', host: '127.0.0.1', port: 6700, botQQ: '', reconnectMaxAttempts: 0 },
    ],
  })
  assert.equal(c.activeBackend, 'gocq')
  assert.equal(backendOf(c).label, 'qq-protocol')
})

test('label 留空时回落到槽位默认名', () => {
  const c = resolveConfig({ backends: [{ id: 'gocq', label: '  ', mode: 'forward', url: 'ws://x', accessToken: '', host: '127.0.0.1', port: 6700, botQQ: '', reconnectMaxAttempts: 0 }] })
  assert.equal(backendOf(c, 'gocq').label, 'qq-protocol')
})

test('迁移兜底：显式 backends 的 napcat 槽为空，仍用顶层旧 url/token 补', () => {
  const c = resolveConfig({
    url: 'ws://127.0.0.1:6700',
    accessToken: 'old-token',
    backends: [
      { id: 'napcat', label: '', mode: 'forward', url: '', accessToken: '', host: '127.0.0.1', port: 8643, botQQ: '', reconnectMaxAttempts: 0 },
      { id: 'gocq', label: '', mode: 'forward', url: '', accessToken: '', host: '127.0.0.1', port: 6700, botQQ: '', reconnectMaxAttempts: 0 },
    ],
    activeBackend: 'napcat',
  })
  const napcat = backendOf(c, 'napcat')
  assert.equal(napcat.url, 'ws://127.0.0.1:6700')
  assert.equal(napcat.accessToken, 'old-token')
})

test('已配置的 napcat 槽不被顶层旧值覆盖', () => {
  const c = resolveConfig({
    url: 'ws://legacy:1',
    accessToken: 'legacy',
    backends: [{ id: 'napcat', label: 'NapCat', mode: 'forward', url: 'ws://a:3001', accessToken: 'ta', host: '127.0.0.1', port: 8643, botQQ: '', reconnectMaxAttempts: 0 }],
  })
  assert.equal(backendOf(c, 'napcat').url, 'ws://a:3001')
  assert.equal(backendOf(c, 'napcat').accessToken, 'ta')
})

test('槽位 token 为空时回退顶层 token（设置页脱敏场景）', () => {
  const c = resolveConfig({
    accessToken: 'top-token',
    activeBackend: 'napcat',
    backends: [{ id: 'napcat', label: 'NapCat', mode: 'forward', url: 'ws://127.0.0.1:6700', accessToken: '', host: '127.0.0.1', port: 6700, botQQ: '', reconnectMaxAttempts: 0 }],
  })
  assert.equal(backendOf(c).accessToken, 'top-token')
})

test('槽位自己有 token 时优先用自己的', () => {
  const c = resolveConfig({
    accessToken: 'top-token',
    activeBackend: 'napcat',
    backends: [{ id: 'napcat', label: 'NapCat', mode: 'forward', url: 'ws://x', accessToken: 'own-token', host: '127.0.0.1', port: 6700, botQQ: '', reconnectMaxAttempts: 0 }],
  })
  assert.equal(backendOf(c).accessToken, 'own-token')
})
