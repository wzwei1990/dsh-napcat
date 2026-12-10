/**
 * 抖音链接 → 主动发言上下文（2026-11-26）。
 *
 * 与 bililink 同形态：不下载视频，只拿元数据（标题/作者/时长/点赞/简介）。
 * 数据来自 dshBili 的 douyinMeta（内部走 amagi 服务，本地签名、无头可用）。
 * 拿不到就静默跳过，不影响正常聊天。
 */
import type { Context } from '@deepseek-ai/cordis'
import type { ParseStore } from './parse-store.js'

export interface DouyinMetaLike {
  title: string
  uploader?: string
  durationSec?: number
  description?: string
  url: string
  likes?: number
}

export interface DouyinStoryboardLike {
  imagePath: string
  timeline: Array<{ index: number; label: string }>
}

export interface DouyinAnalysisLike {
  meta: DouyinMetaLike
  storyboard?: DouyinStoryboardLike
  audioPath?: string
}

/** dshBili 暴露的服务（只依赖这一小部分） */
export interface DouyinServiceLike {
  douyinMeta?: (input: string) => Promise<DouyinMetaLike>
  douyinAnalyze?: (input: string) => Promise<DouyinAnalysisLike>
}

export interface DouyinLinkOptions {
  ctx: Context
  enabled: boolean
  /** 统一解析缓存（B站/抖音/QQ视频共用同一份实例；同一链接只解析一次） */
  store: ParseStore
  /** recentOf 的上下文窗口（毫秒） */
  contextTtlMs?: number
  log: (level: 'debug' | 'info' | 'warn', message: string) => void
}

/** 从一段文本里抽第一个抖音链接 */
export function extractDouyinLink(text: string): string | undefined {
  const matches = text.match(/https?:\/\/[^\s"'<>]+/gi) ?? []
  for (const match of matches) {
    const cleaned = match.replace(/[)，。！？、；：]+$/u, '')
    try {
      const host = new URL(cleaned).hostname
      if (host === 'douyin.com' || host.endsWith('.douyin.com') || host.endsWith('.iesdouyin.com')) return cleaned
    } catch {
      // 不是合法 URL，跳过
    }
  }
  return undefined
}

function clock(seconds: number): string {
  const total = Math.max(0, Math.round(seconds))
  return String(Math.floor(total / 60)).padStart(2, '0') + ':' + String(total % 60).padStart(2, '0')
}

function count(value: number | undefined): string {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return ''
  if (value >= 100_000_000) return (value / 100_000_000).toFixed(1).replace(/\.0$/, '') + '亿'
  if (value >= 10_000) return (value / 10_000).toFixed(1).replace(/\.0$/, '') + '万'
  return String(Math.round(value))
}

/** 注入给模型的上下文块（纯函数，方便单测） */
export function formatDouyinBlock(meta: DouyinMetaLike, storyboard?: DouyinStoryboardLike): string {
  const bits: string[] = []
  if (meta.uploader !== undefined && meta.uploader !== '') bits.push(meta.uploader)
  if (meta.durationSec !== undefined && meta.durationSec > 0) bits.push(clock(meta.durationSec))
  const likes = count(meta.likes)
  if (likes !== '') bits.push(likes + ' 赞')
  const intro = (meta.description ?? '').split('\n').slice(0, 2).join(' ').trim()
  const lines = [
    '【抖音视频】' + meta.title,
    bits.length > 0 ? bits.join(' · ') : '',
    intro === '' || intro === meta.title ? '' : '简介：' + intro.slice(0, 140),
    '链接：' + meta.url,
    storyboard === undefined
      ? '- 你已经在后台看过它的标题/简介；要聊具体画面或台词，可以调 douyin_parse 这个链接（会下载、抽音频、出 9 帧分镜），不要凭标题编。'
      : '画面分镜：[图片: ' + storyboard.imagePath + ']（' + storyboard.timeline.map(item => '#' + String(item.index) + ' ' + item.label).join('  ') + '）',
    storyboard === undefined
      ? ''
      : '- 分镜图已经给你了：能对着画面说具体内容；需要台词/声音再调 douyin_parse。',
  ]
  return lines.filter(line => line !== '').join('\n')
}

export class DouyinLink {
  private readonly options: DouyinLinkOptions
  /** 最近发过的链接（按会话）：只记 link + 时间，解析结果统一放在 ParseStore */
  private readonly recent = new Map<string, { link: string; at: number }>()

  constructor(options: DouyinLinkOptions) {
    this.options = options
  }

  /** 该链接已解析出的元数据（来自 ParseStore；没解析过就没有） */
  private metaOf(link: string): DouyinMetaLike | undefined {
    return this.options.store.get<DouyinAnalysisLike>('douyin', link)?.result?.meta
  }

  private service(): DouyinServiceLike | undefined {
    try {
      const get = this.options.ctx.get as ((name: string) => unknown) | undefined
      const svc = get?.('dshBili') as DouyinServiceLike | undefined
      if (svc === undefined || svc === null || typeof svc.douyinMeta !== 'function') return undefined
      return svc
    } catch {
      return undefined
    }
  }

  /**
   * 解析一个链接：先做完整分析（带 15s 预算），失败退回元数据。
   * 网络请求只在这一个地方发生；ParseStore 保证同一 key 只跑一次，
   * 失败抛错交给它做 2 分钟负缓存。
   */
  private async load(link: string): Promise<{ result: DouyinAnalysisLike; block: string }> {
    const service = this.service()
    if (service === undefined) throw new Error('没有 dsh-bili 服务')
    let analysis: DouyinAnalysisLike | undefined
    const analyze = service.douyinAnalyze
    if (analyze !== undefined) {
      let timer: ReturnType<typeof setTimeout> | undefined
      const guard = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('抖音分析超时 15s')), 15_000)
        timer.unref?.()
      })
      try {
        analysis = await Promise.race([analyze(link), guard]).finally(() => { if (timer !== undefined) clearTimeout(timer) })
      } catch (error) {
        this.options.log('debug', '抖音深度解析失败（退回元数据）: ' + (error instanceof Error ? error.message : String(error)))
      }
    }
    let meta = analysis?.meta
    if (meta === undefined) {
      const fn = service.douyinMeta
      if (fn === undefined) throw new Error('没有 douyinMeta 能力')
      try {
        meta = await fn(link)
      } catch (error) {
        this.options.log('debug', '抖音链接解析失败（静默）: ' + (error instanceof Error ? error.message : String(error)))
        throw error
      }
    }
    const result: DouyinAnalysisLike = { meta, storyboard: analysis?.storyboard, audioPath: analysis?.audioPath }
    return { result, block: formatDouyinBlock(meta, analysis?.storyboard) }
  }

  /** 消息里有抖音链接就返回注入块（传 chatKey 时会记进"最近发过"） */
  async blockFor(text: string, chatKey?: string): Promise<string | undefined> {
    if (!this.options.enabled) return undefined
    const link = extractDouyinLink(text)
    if (link === undefined) return undefined
    if (this.service() === undefined) return undefined
    // 同一链接只有一份解析结果：note 先解析过就直接复用，不再重复下载/分析
    const entry = await this.options.store.resolve<DouyinAnalysisLike>('douyin', link, () => this.load(link))
    const data = entry?.result
    if (data === undefined) return undefined
    if (chatKey !== undefined) this.recent.set(chatKey, { link, at: Date.now() })
    return entry?.block
  }

  /** 观察层：看到链接就后台解析一次（不阻塞回复） */
  async note(chatKey: string, text: string): Promise<void> {
    if (!this.options.enabled) return
    const link = extractDouyinLink(text)
    if (link === undefined) return
    if (this.service() === undefined) return
    const entry = await this.options.store.resolve<DouyinAnalysisLike>('douyin', link, () => this.load(link))
    const data = entry?.result
    if (data === undefined) return
    this.recent.set(chatKey, { link, at: Date.now() })
    this.options.log('info', '后台解析抖音链接：' + data.meta.title.slice(0, 40))
  }

  /** 这个会话最近发过的抖音视频（10 分钟内）；标题/地址从 ParseStore 里取，不在 recent 里重复存 */
  recentWithAt(chatKey: string): { title: string; url: string; link: string; at: number } | undefined {
    const hit = this.recent.get(chatKey)
    if (hit === undefined) return undefined
    if (Date.now() - hit.at > 10 * 60_000) {
      this.recent.delete(chatKey)
      return undefined
    }
    const meta = this.metaOf(hit.link)
    return { title: meta?.title ?? '', url: meta?.url ?? hit.link, link: hit.link, at: hit.at }
  }

  recentOf(chatKey: string): { title: string; url: string; link: string } | undefined {
    const hit = this.recentWithAt(chatKey)
    if (hit === undefined) return undefined
    return { title: hit.title, url: hit.url, link: hit.link }
  }
}
