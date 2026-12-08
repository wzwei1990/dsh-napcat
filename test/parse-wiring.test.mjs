// 「统一解析缓存 ParseStore」接线测试：同一链接/文件只解析一次，旧缓存字段已删除。
// 运行：npm test（会先 build，测试读 lib/ 产物）
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

import { Bridge } from '../lib/bridge.js'
import { BiliLink } from '../lib/bililink.js'
import { DouyinLink } from '../lib/douyinlink.js'
import { ParseStore } from '../lib/parse-store.js'

const BILI_TEXT = '看看这个 https://www.bilibili.com/video/BV1GJ411x7h7?spm_id_from=333.999 哈哈'
const BILI_LINK = 'https://www.bilibili.com/video/BV1GJ411x7h7?spm_id_from=333.999'
const BILI_CANONICAL = 'https://www.bilibili.com/video/BV1GJ411x7h7'

function biliService(counters) {
  return {
    danmaku: async () => {
      counters.danmaku += 1
      return {
        info: { title: 'T', up: 'U', durationSec: 90, pageUrl: BILI_CANONICAL, stats: { view: 12000 } },
        summary: { total: 42, density: 0.5, peaks: [], samples: ['梗'] },
      }
    },
    storyboard: async () => {
      counters.storyboard += 1
      return { imagePath: 'C:/tmp/story.png', title: 'T', durationSec: 90, timeline: [{ index: 1, atSec: 5, label: '00:05' }] }
    },
  }
}

function bili(counters, store, extra = {}) {
  return new BiliLink({
    ctx: { get: () => biliService(counters) },
    enabled: true,
    subtitleChars: 0,
    storyboard: true,
    store,
    log: () => {},
    ...extra,
  })
}

test('BiliLink：note 先解析，blockFor 复用同一份（不重复请求弹幕/分镜）', async () => {
  const counters = { danmaku: 0, storyboard: 0 }
  const store = new ParseStore()
  const link = bili(counters, store)

  await link.note('group:1', BILI_TEXT)
  assert.equal(counters.danmaku, 1)
  assert.equal(counters.storyboard, 1)

  const first = await link.blockFor(BILI_TEXT)
  const second = await link.blockFor(BILI_TEXT)
  assert.equal(counters.danmaku, 1, 'blockFor 不得重新请求弹幕')
  assert.equal(counters.storyboard, 1, 'blockFor 不得重新请求分镜')
  assert.equal(first, second, '同一链接应拿到同一份注入块')
  assert.ok(first.includes('标题：T'), first)
  assert.ok(first.includes('画面分镜：[图片: C:/tmp/story.png]'), first)

  assert.equal(store.size(), 1, '同一个视频只应有一条解析记录（跟踪参数被规范化掉）')
  assert.equal(store.get('bili', BILI_CANONICAL)?.block, first)

  const recent = link.recentWithAt('group:1')
  assert.equal(recent?.link, BILI_LINK)
  assert.equal(recent?.title, 'T', '标题应从 ParseStore 取，recent 只存 link + 时间')
})

test('BiliLink：同链接并发只解析一次', async () => {
  const counters = { danmaku: 0, storyboard: 0 }
  const store = new ParseStore()
  const link = bili(counters, store)
  const [a, b] = await Promise.all([link.blockFor(BILI_TEXT), link.blockFor(BILI_TEXT)])
  assert.equal(counters.danmaku, 1)
  assert.equal(counters.storyboard, 1)
  assert.equal(a, b)
})

test('BiliLink：解析失败按负缓存（2 分钟内不重试）', async () => {
  let now = 1_000_000
  const store = new ParseStore(() => now)
  let calls = 0
  const svc = {
    danmaku: async () => {
      calls += 1
      throw new Error('boom')
    },
  }
  const link = new BiliLink({ ctx: { get: () => svc }, enabled: true, subtitleChars: 0, storyboard: false, store, log: () => {} })
  assert.equal(await link.blockFor(BILI_TEXT), undefined)
  assert.equal(await link.blockFor(BILI_TEXT), undefined)
  assert.equal(calls, 1, '失败也应只解析一次')
  now += 2 * 60_000 + 1
  assert.equal(await link.blockFor(BILI_TEXT), undefined)
  assert.equal(calls, 2, '负缓存过期后才重试')
})

test('BiliLink：旧缓存字段已删除', () => {
  const link = bili({ danmaku: 0, storyboard: 0 }, new ParseStore())
  assert.equal(link.blockCache, undefined, 'blockCache 应已删除（改用 ParseStore）')
  assert.equal(link.parsing, undefined, 'parsing 应已删除（并发去重交给 ParseStore）')
  assert.deepEqual([...link.recent.keys()], [], 'recent 只保留轻量时间记录')
})

test('DouyinLink：note 先解析，blockFor 复用同一份', async () => {
  let analyzeCalls = 0
  let metaCalls = 0
  const svc = {
    douyinMeta: async () => {
      metaCalls += 1
      return { title: 'M', url: 'https://www.douyin.com/video/1' }
    },
    douyinAnalyze: async () => {
      analyzeCalls += 1
      return {
        meta: { title: 'M', uploader: 'U', durationSec: 12, likes: 3, url: 'https://www.douyin.com/video/1' },
        storyboard: { imagePath: 'C:/tmp/dy.png', timeline: [{ index: 1, label: '00:01' }] },
      }
    },
  }
  const store = new ParseStore()
  const link = new DouyinLink({ ctx: { get: () => svc }, enabled: true, store, log: () => {} })
  const text = 'https://www.douyin.com/video/1'

  await link.note('group:1', text)
  const first = await link.blockFor(text, 'group:1')
  const second = await link.blockFor(text, 'group:1')
  assert.equal(analyzeCalls, 1, '同一链接只能分析一次')
  assert.equal(metaCalls, 0, '分析成功时不需要再取元数据')
  assert.equal(first, second)
  assert.ok(first.includes('画面分镜'))
  assert.ok(first.includes('C:/tmp/dy.png'))

  const recent = link.recentWithAt('group:1')
  assert.equal(recent?.link, text)
  assert.equal(recent?.title, 'M', '标题从 ParseStore 取，recent 只存 link + 时间')
  assert.equal(link.recentOf('group:1')?.url, 'https://www.douyin.com/video/1')
})

test('DouyinLink：解析失败按负缓存，旧缓存字段已删除', async () => {
  let analyzeCalls = 0
  let metaCalls = 0
  const svc = {
    douyinMeta: async () => {
      metaCalls += 1
      throw new Error('meta-boom')
    },
    douyinAnalyze: async () => {
      analyzeCalls += 1
      throw new Error('analyze-boom')
    },
  }
  const store = new ParseStore()
  const link = new DouyinLink({ ctx: { get: () => svc }, enabled: true, store, log: () => {} })
  const text = 'https://www.douyin.com/video/2'
  assert.equal(await link.blockFor(text), undefined)
  assert.equal(await link.blockFor(text), undefined)
  assert.equal(analyzeCalls, 1, '失败也应只解析一次')
  assert.equal(metaCalls, 1)
  assert.equal(link.cache, undefined, 'cache 应已删除（改用 ParseStore）')
  assert.equal(link.analysisCache, undefined, 'analysisCache 应已删除（改用 ParseStore）')
})

// ── Bridge：QQ 视频 / 媒体脉冲都走同一个 ParseStore ──────────────────

function bridgeStub(store) {
  const b = Object.create(Bridge.prototype)
  b.parseStore = store
  b.opts = { log: () => {}, config: {}, ctx: { get: () => undefined }, conn: {} }
  return b
}

test('Bridge：QQ 视频同 fileRef 只解析一次（并发共享）', async () => {
  const store = new ParseStore()
  const b = bridgeStub(store)
  let calls = 0
  b.loadVideo = async () => {
    calls += 1
    return { result: { path: 'C:/tmp/v.mp4', imagePath: 'C:/tmp/s.png', timeline: [{ index: 1, label: '00:00' }] } }
  }
  const [a, c] = await Promise.all([b.ensureVideoParsed('file-1', 'inbox'), b.ensureVideoParsed('file-1', 'inbox')])
  assert.equal(calls, 1)
  assert.equal(a.path, 'C:/tmp/v.mp4')
  assert.equal(c.path, 'C:/tmp/v.mp4')
  const again = await b.ensureVideoParsed('file-1', 'inbox')
  assert.equal(calls, 1, '命中 ParseStore 后不再下载/抽帧')
  assert.equal(again.imagePath, 'C:/tmp/s.png')
  assert.equal(store.get('qq-video', 'file-1').result.path, 'C:/tmp/v.mp4')
})

test('Bridge：QQ 视频下载失败按负缓存（2 分钟）', async () => {
  let now = 1_000_000
  const store = new ParseStore(() => now)
  const b = bridgeStub(store)
  let calls = 0
  b.loadVideo = async () => {
    calls += 1
    throw new Error('download-boom')
  }
  const failed = await b.ensureVideoParsed('file-2', 'inbox')
  assert.equal(failed.path, undefined)
  assert.equal(failed.error, 'download-boom')
  await b.ensureVideoParsed('file-2', 'inbox')
  assert.equal(calls, 1, '负缓存内不重试')
  now += 2 * 60_000 + 1
  await b.ensureVideoParsed('file-2', 'inbox')
  assert.equal(calls, 2, '负缓存过期后重试')
})

test('Bridge：媒体脉冲的 used/markUsed 走 ParseStore（视频 + 链接）', async () => {
  const now = 2_000_000
  const store = new ParseStore(() => now)
  const b = bridgeStub(store)
  b.opts = { log: () => {}, config: { mediaPulseMinSeconds: 30, mediaPulseMaxSeconds: 120 } }
  b.recentMsgs = new Map()

  // 视频：解析过才会被当作脉冲素材
  b.recentVideos = new Map([['group:1', [{ fileRef: 'file-3', at: now - 60_000 }]]])
  b.biliLink = { recentWithAt: () => undefined }
  b.douyinLink = { recentWithAt: () => undefined }
  await store.resolve('qq-video', 'file-3', async () => ({ result: { path: 'C:/tmp/v.mp4' } }))
  const videoPulse = b.mediaPulseOf('group:1', now, 'hot')
  assert.equal(videoPulse?.kind, 'video')
  assert.equal(videoPulse?.parseKind, 'qq-video')
  assert.equal(store.used('qq-video', 'file-3'), false, '只是命中，还没用过')
  store.markUsed(videoPulse.parseKind, videoPulse.key)
  assert.equal(store.used('qq-video', 'file-3'), true)
  assert.equal(b.mediaPulseOf('group:1', now, 'hot'), undefined, '用过的视频不再命中')

  // 链接：同一条 ParseStore 记录
  b.recentVideos = new Map()
  b.biliLink = { recentWithAt: () => ({ link: BILI_CANONICAL, title: 'T', at: now - 45_000 }) }
  await store.resolve('bili', BILI_CANONICAL, async () => ({ block: 'B' }))
  const linkPulse = b.mediaPulseOf('group:1', now, 'normal')
  assert.equal(linkPulse?.kind, 'link')
  assert.equal(linkPulse?.parseKind, 'bili')
  assert.equal(linkPulse?.title, 'T')
  store.markUsed(linkPulse.parseKind, linkPulse.key)
  assert.equal(b.mediaPulseOf('group:1', now, 'normal'), undefined, '用过的链接不再命中')

  // 低热度档直接不看媒体
  assert.equal(b.mediaPulseOf('group:1', now, 'low'), undefined)
})

test('旧解析缓存字段已从产物中彻底删除', async () => {
  const read = (name) => readFile(new URL('../lib/' + name, import.meta.url), 'utf8')
  const bridge = await read('bridge.js')
  for (const name of ['videoResults', 'mediaUsed', 'mediaPulseSeen', 'mediaUseAt']) {
    assert.ok(!bridge.includes(name), 'lib/bridge.js 不应再出现 ' + name)
  }
  const bililink = await read('bililink.js')
  for (const name of ['blockCache', 'this.parsing']) {
    assert.ok(!bililink.includes(name), 'lib/bililink.js 不应再出现 ' + name)
  }
  const douyinlink = await read('douyinlink.js')
  assert.ok(!douyinlink.includes('analysisCache'), 'lib/douyinlink.js 不应再出现 analysisCache')
  assert.ok(!/\bthis\.cache\b/.test(douyinlink), 'lib/douyinlink.js 不应再出现 this.cache')
})
