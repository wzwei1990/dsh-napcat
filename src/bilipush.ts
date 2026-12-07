/**
 * B 站 UP 更新 → QQ 群推送（dsh-napcat 侧，2026-11-05）。
 *
 * 解耦设计：napcat 只是 outbox 的一个消费方，自己定时来取；
 *   - dsh-bili 没装 → 静默跳过（ctx.get('dshBili') 拿不到服务）
 *   - 取到后发消息，再 ack(id, 'napcat:<chatKey>')，避免重复推
 *   - 推送只发到订阅里指定的群（outbox 条目自带 groups）
 */

/** 队列条目（来自 subscriptions.ts 的 QueueItem，这里只取用得到的字段） */
export interface BiliOutboxItem {
  id: string
  kind: 'video' | 'dynamic'
  title: string
  url: string
  pubdate: number
  groups: string[]
  subName: string
  providerLabel: string
  extra?: string
  /** 封面/配图 URL（有就发图，失败退回纯文字） */
  coverUrl?: string
  images?: string[]
}

/** 单条更新 → 推送文字（与封面图配对发送） */
export function formatItem(item: BiliOutboxItem): string {
  const icon = item.kind === 'video' ? '🎬' : '📝'
  const meta = item.extra !== undefined && item.extra !== '' ? '（' + item.extra + '）' : ''
  const title = item.title.trim()
  const lines = [icon + ' ' + item.subName + ' 更新了' + (item.kind === 'video' ? '视频' : '动态'), title === '' ? '' : title + meta]
  if (item.url !== '') lines.push(item.url)
  return lines.filter(line => line !== '').join('\n')
}

/** 把若干条更新拼成一条群消息（没有封面的兜底格式） */
export function formatPush(items: readonly BiliOutboxItem[]): string {
  const first = items[0]
  const label = first === undefined ? '' : first.providerLabel
  const lines: string[] = ['【' + label + '更新】']
  for (const item of items) {
    const meta = item.extra !== undefined && item.extra !== '' ? '（' + item.extra + '）' : ''
    const icon = item.kind === 'video' ? '🎬' : '📝'
    lines.push(icon + ' ' + item.subName + '：' + item.title + meta)
    if (item.url !== '') lines.push('   ' + item.url)
  }
  return lines.join('\n')
}

