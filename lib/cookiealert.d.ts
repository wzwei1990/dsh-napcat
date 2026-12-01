/** cookie 健康状态 → 管理员提醒（纯函数，便于测试）。 */
export interface CookieHealthSnapshot {
    bili?: string;
    douyin?: string;
}
export interface CookieAlertResult {
    lines: string[];
    seen: CookieHealthSnapshot;
}
/**
 * 只在 ok ↔ invalid 切换时产生提醒；unknown 不产生。
 * 返回新的 seen 快照，调用方保存即可。
 */
export declare function collectCookieAlerts(health: CookieHealthSnapshot, seen: CookieHealthSnapshot): CookieAlertResult;
