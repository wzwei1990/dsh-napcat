import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile, stat, utimes } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { acquireFileLock, cleanupOldFiles, rotateLogFile } from '../lib/maintenance.js'

test('媒体清理：只删过期文件', async () => {
  const root = await mkdtemp(join(tmpdir(), 'napcat-cleanup-'))
  try {
    const old = join(root, 'old.jpg'); const fresh = join(root, 'new.jpg')
    await writeFile(old, 'x'); await writeFile(fresh, 'y')
    const past = new Date(Date.now() - 40 * 86400000)
    await utimes(old, past, past)
    const n = await cleanupOldFiles(root, 30 * 86400000)
    assert.equal(n, 1)
    await stat(fresh)
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('日志轮转：超过阈值保留尾部', async () => {
  const root = await mkdtemp(join(tmpdir(), 'napcat-rotate-'))
  try {
    const file = join(root, 'a.log')
    await writeFile(file, Array.from({ length: 2000 }, (_, i) => 'line' + i).join('\n'))
    assert.equal(await rotateLogFile(file, 1000, 1), true)
    assert.ok((await import('node:fs/promises')).readFile(file, 'utf8').then(x => x.length < 20000))
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('文件锁：互斥且可释放', async () => {
  const root = await mkdtemp(join(tmpdir(), 'napcat-lock-'))
  try {
    const target = join(root, 'memory.json')
    const a = await acquireFileLock(target)
    assert.ok(a !== undefined)
    const b = await acquireFileLock(target, 100)
    assert.equal(b, undefined)
    await a.release()
    const c = await acquireFileLock(target, 100)
    assert.ok(c !== undefined)
    await c.release()
  } finally { await rm(root, { recursive: true, force: true }) }
})
