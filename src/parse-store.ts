/**
 * 统一解析缓存：B站/抖音/QQ视频/普通URL/图片/文件共用一份。
 *
 * 同一 key（规范化 URL 或 fileRef）只解析一次；并发共享 inflight；
 * 成功缓存 30 分钟，失败负缓存 2 分钟；usedAt 只标记“是否已被发言使用”，
 * 不影响缓存是否还有效。
 */
export type ParseKind = 'bili' | 'douyin' | 'qq-video' | 'url' | 'image' | 'file'

export interface ParseEntry<T = unknown> {
  key: string
  kind: ParseKind
  result?: T
  block?: string
  storyboard?: string
  parsedAt: number
  usedAt?: number
  /** 媒体脉冲命中日志是否已打过（只用于日志去重） */
  hitLogged?: boolean
  expiresAt: number
  error?: string
  inflight?: Promise<T | undefined>
}

export const PARSE_TTL_MS = 30 * 60_000
export const PARSE_ERROR_TTL_MS = 2 * 60_000

export function canonicalKey(kind: ParseKind, raw: string): string {
  const text = raw.trim()
  if (kind === 'bili' || kind === 'douyin' || kind === 'url') {
    try {
      const url = new URL(text)
      url.hash = ''
      // 常见跟踪参数去掉，避免同一视频不同分享链接被当成两条
      for (const name of ['spm_id_from', 'vd_source', 'share_source', 'share_medium', 'share_plat', 'share_tag', 'timestamp', 'unique_k']) {
        url.searchParams.delete(name)
      }
      return url.toString()
    } catch {
      return text
    }
  }
  return text
}

export class ParseStore {
  private readonly entries = new Map<string, ParseEntry>()
  constructor(private readonly now: () => number = Date.now) {}

  private prune(): void {
    const now = this.now()
    for (const [key, entry] of this.entries) {
      if (entry.inflight === undefined && entry.expiresAt <= now) this.entries.delete(key)
    }
  }

  get<T = unknown>(kind: ParseKind, raw: string): ParseEntry<T> | undefined {
    const key = canonicalKey(kind, raw)
    const entry = this.entries.get(key)
    if (entry === undefined) return undefined
    if (entry.inflight === undefined && entry.expiresAt <= this.now()) {
      this.entries.delete(key)
      return undefined
    }
    return entry as ParseEntry<T>
  }

  /** 命中缓存直接返回；否则解析一次（并发调用共享同一个 inflight）。 */
  async resolve<T>(
    kind: ParseKind,
    raw: string,
    loader: () => Promise<{ result?: T; block?: string; storyboard?: string }>,
  ): Promise<ParseEntry<T> | undefined> {
    this.prune()
    const key = canonicalKey(kind, raw)
    const existing = this.get<T>(kind, key)
    if (existing !== undefined) {
      if (existing.inflight !== undefined) await existing.inflight
      return existing
    }
    const entry: ParseEntry<T> = { key, kind, parsedAt: this.now(), expiresAt: this.now() + PARSE_TTL_MS }
    this.entries.set(key, entry as ParseEntry)
    entry.inflight = (async () => {
      try {
        const value = await loader()
        entry.result = value.result
        entry.block = value.block
        entry.storyboard = value.storyboard
        entry.parsedAt = this.now()
        entry.expiresAt = entry.parsedAt + PARSE_TTL_MS
        entry.error = undefined
        return value.result
      } catch (error) {
        entry.error = error instanceof Error ? error.message : String(error)
        entry.parsedAt = this.now()
        entry.expiresAt = entry.parsedAt + PARSE_ERROR_TTL_MS
        return undefined
      } finally {
        entry.inflight = undefined
      }
    })()
    await entry.inflight
    return entry
  }

  markUsed(kind: ParseKind, raw: string): void {
    const entry = this.get(kind, raw)
    if (entry !== undefined) entry.usedAt = this.now()
  }

  used(kind: ParseKind, raw: string): boolean {
    return this.get(kind, raw)?.usedAt !== undefined
  }

  size(): number {
    this.prune()
    return this.entries.size
  }

  clear(): void {
    this.entries.clear()
  }
}
