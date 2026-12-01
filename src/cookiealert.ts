/** cookie 健康状态 → 管理员提醒（纯函数，便于测试）。 */
export interface CookieHealthSnapshot {
  bili?: string
  douyin?: string
}

export interface CookieAlertResult {
  lines: string[]
  seen: CookieHealthSnapshot
}

/**
 * 只在 ok ↔ invalid 切换时产生提醒；unknown 不产生。
 * 返回新的 seen 快照，调用方保存即可。
 */
export function collectCookieAlerts(health: CookieHealthSnapshot, seen: CookieHealthSnapshot): CookieAlertResult {
  const next: CookieHealthSnapshot = { ...seen }
  const lines: string[] = []
  for (const platform of ['bili', 'douyin'] as const) {
    const state = health[platform]
    const before = seen[platform]
    if (state === 'invalid' && before !== 'invalid') {
      lines.push(platform === 'bili'
        ? '【dsh-bili】B站 cookie 已失效，请在设置页更新 SESSDATA'
        : '【dsh-bili】抖音 cookie 已失效，请更新 amagi 抖音 cookie')
    }
    if (state === 'ok' && before === 'invalid') {
      lines.push(platform === 'bili' ? '【dsh-bili】B站 cookie 已恢复' : '【dsh-bili】抖音 cookie 已恢复')
    }
    next[platform] = state
  }
  return { lines, seen: next }
}
