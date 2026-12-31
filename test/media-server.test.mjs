import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { GOCQ_MAX_VIDEO_BYTES, lanIPv4List, pickMediaHost, startTempFileServer } from '../lib/media.js'
import { resolveConfig } from '../lib/config.js'

test('pickMediaHost：显式配置优先（去掉协议与末尾斜杠）', () => {
  assert.equal(pickMediaHost('172.16.0.44'), '172.16.0.44')
  assert.equal(pickMediaHost('http://deepseek-harness:3080/'), 'deepseek-harness')
  assert.equal(pickMediaHost('  10.0.0.8  '), '10.0.0.8')
})

test('pickMediaHost：留空时回落到本机非回环 IPv4 或 127.0.0.1', () => {
  const host = pickMediaHost('')
  assert.match(host, /^\d{1,3}(\.\d{1,3}){3}$/)
  if (lanIPv4List().length > 0) assert.ok(lanIPv4List().includes(host))
  else assert.equal(host, '127.0.0.1')
})

test('mediaHost 配置项默认空串，可原样解析', () => {
  assert.equal(resolveConfig({}).mediaHost, '')
  assert.equal(resolveConfig({ mediaHost: '172.16.0.44' }).mediaHost, '172.16.0.44')
})

test('startTempFileServer：只服务随机路径，支持 GET/HEAD/Range，close 后关闭', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-napcat-video-test-'))
  const file = join(dir, '金蝶出事了.mp4')
  const body = Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32])
  await writeFile(file, body)
  const server = await startTempFileServer(file, { host: '127.0.0.1' })
  try {
    assert.equal(server.bytes, body.length)
    assert.equal(server.fileName, '金蝶出事了.mp4')
    assert.ok(server.url.startsWith('http://127.0.0.1:'))
    assert.ok(server.url.includes('/media/'))
    const full = await fetch(server.url)
    assert.equal(full.status, 200)
    assert.equal(full.headers.get('content-type'), 'video/mp4')
    assert.deepEqual(Buffer.from(await full.arrayBuffer()), body)
    const head = await fetch(server.url, { method: 'HEAD' })
    assert.equal(head.status, 200)
    assert.equal(head.headers.get('content-length'), String(body.length))
    const partial = await fetch(server.url, { headers: { Range: 'bytes=4-7' } })
    assert.equal(partial.status, 206)
    assert.equal(partial.headers.get('content-range'), 'bytes 4-7/' + String(body.length))
    assert.deepEqual(Buffer.from(await partial.arrayBuffer()), body.subarray(4, 8))
    const wrong = await fetch(server.url.replace('/media/', '/media/x'))
    assert.equal(wrong.status, 404)
    const post = await fetch(server.url, { method: 'POST', body: 'x' })
    assert.equal(post.status, 405)
  } finally {
    await server.close()
    await rm(dir, { recursive: true, force: true })
  }
  await assert.rejects(fetch(server.url))
})

test('startTempFileServer：空文件与超限文件直接拒绝', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-napcat-video-test-'))
  try {
    const empty = join(dir, 'empty.mp4')
    await writeFile(empty, '')
    await assert.rejects(startTempFileServer(empty, { host: '127.0.0.1' }), /文件是空的/)
    const big = join(dir, 'big.mp4')
    await writeFile(big, Buffer.alloc(16))
    await assert.rejects(startTempFileServer(big, { host: '127.0.0.1', maxBytes: 8 }), /视频超过上限/)
    assert.equal(GOCQ_MAX_VIDEO_BYTES, 100 * 1024 * 1024)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
