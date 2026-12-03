/** 人物卡目录名：统一用连字符，避免不同模块各用一套 slug。 */
export function slugOf(name: string): string {
  const slug = name.trim().replace(/[\\/:*?"<>|\s]+/g, '-').replace(/^-+|-+$/g, '')
  return slug === '' ? 'default' : slug.slice(0, 60)
}
