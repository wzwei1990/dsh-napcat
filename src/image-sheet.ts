/**
 * 上下文图片联系表：多张图片拼成一张，减少多次读图/多张附图。
 * 只做像素拼接，不改内容。
 */
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const run = promisify(execFile)

export type SheetLayout = 1 | 2 | 4 | 6 | 9

export async function buildImageSheet(paths: readonly string[], out: string, layout?: SheetLayout): Promise<string> {
  if (paths.length === 0) throw new Error('没有可拼接的图片')
  const count = layout ?? (paths.length <= 1 ? 1 : paths.length <= 2 ? 2 : paths.length <= 4 ? 4 : paths.length <= 6 ? 6 : 9)
  const list = [...paths]
  while (list.length < count) list.push(list[list.length - 1] as string)
  const cell = count === 1 ? '1280:720' : count === 2 ? '960:540' : '640:360'
  const cols = count === 1 ? 1 : count === 2 ? 2 : count === 6 ? 3 : count === 9 ? 3 : 2
  const rows = count === 1 ? 1 : count === 2 ? 1 : count === 6 ? 2 : count === 9 ? 3 : 2
  const args: string[] = ['-y', '-hide_banner', '-loglevel', 'error']
  for (const path of list.slice(0, count)) args.push('-i', path)
  const scales = Array.from({ length: count }, (_, i) =>
    '[' + i + ':v]scale=' + cell + ':force_original_aspect_ratio=decrease,pad=' + cell + ':(ow-iw)/2:(oh-ih)/2[v' + i + ']')
  const layoutParts: string[] = []
  for (let row = 0; row < rows; row += 1) {
    for (let col = 0; col < cols; col += 1) {
      const x = col === 0 ? '0' : Array.from({ length: col }, () => 'w0').join('+')
      const y = row === 0 ? '0' : Array.from({ length: row }, () => 'h0').join('+')
      layoutParts.push(x + '_' + y)
    }
  }
  const inputs = Array.from({ length: count }, (_, i) => '[v' + i + ']').join('')
  const filter = count === 1
    ? scales[0] as string
    : scales.join(';') + ';' + inputs + 'xstack=inputs=' + count + ':layout=' + layoutParts.join('|') + '[out]'
  args.push('-filter_complex', filter, '-map', count === 1 ? '[v0]' : '[out]', '-frames:v', '1', out)
  await run('ffmpeg', args, { windowsHide: true, timeout: 30_000 })
  return out
}
