import assert from 'node:assert/strict'
import { test } from 'node:test'

import { collectCookieAlerts } from '../lib/cookiealert.js'

test('cookie 提醒：首次失效发一次，重复状态不再发', () => {
  const first = collectCookieAlerts({ bili: 'invalid' }, {})
  assert.equal(first.lines.length, 1)
  assert.ok(first.lines[0].includes('B站 cookie 已失效'))
  const again = collectCookieAlerts({ bili: 'invalid' }, first.seen)
  assert.equal(again.lines.length, 0)
})

test('cookie 提醒：恢复时发恢复消息', () => {
  const result = collectCookieAlerts({ bili: 'ok' }, { bili: 'invalid' })
  assert.equal(result.lines.length, 1)
  assert.ok(result.lines[0].includes('已恢复'))
})

test('cookie 提醒：unknown 不发消息', () => {
  const result = collectCookieAlerts({ bili: 'unknown', douyin: 'unknown' }, {})
  assert.equal(result.lines.length, 0)
})

test('cookie 提醒：B站和抖音同时失效合并成一条', () => {
  const result = collectCookieAlerts({ bili: 'invalid', douyin: 'invalid' }, {})
  assert.equal(result.lines.length, 2)
})
