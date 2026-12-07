/** 心跳按会话拆分的展示辅助（纯函数，便于测试）。 */

export interface ChatIntervalDelta {
  key: string
  group: number
  priv: number
  sent: number
  eval?: number
  proactiveSent?: number
}

export function shortChatKey(key: string): string {
  if (key.startsWith('group:')) return key.slice('group:'.length)
  if (key.startsWith('private:')) return '私聊' + key.slice('private:'.length)
  return key
}

/** 例：660610917 收7/发1，1103089802 收3 */
export function formatChatDetail(deltas: readonly ChatIntervalDelta[], limit = 3): string {
  return [...deltas]
    .filter(item => item.group + item.priv + item.sent + (item.eval ?? 0) + (item.proactiveSent ?? 0) > 0)
    .sort((a, b) => (b.group + b.priv + b.sent + (b.eval ?? 0) + (b.proactiveSent ?? 0)) - (a.group + a.priv + a.sent + (a.eval ?? 0) + (a.proactiveSent ?? 0)))
    .slice(0, limit)
    .map(item => shortChatKey(item.key) + ' 收' + String(item.group + item.priv)
      + (item.sent > 0 ? '/发' + String(item.sent) : '')
      + ((item.eval ?? 0) > 0 ? '/评' + String(item.eval) : '')
      + ((item.proactiveSent ?? 0) > 0 ? '/主动' + String(item.proactiveSent) : ''))
    .join('，')
}
