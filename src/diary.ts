/** 每日回顾（23:00）：把当天群聊整理成一篇日记，可选更新 self。 */
export interface DiaryPromptInput {
  chatKey: string
  cardName: string
  today: string
  self: string
  lastDiaries: Array<{ date: string; text: string }>
  /** 已经认识的人/事（标题 + 摘要） */
  pages?: ReadonlyArray<{ title: string; content: string }>
  /** 当前关系 */
  relations?: ReadonlyArray<{ name: string; closeness: number; feel: string }>
  /** mnemon 空间 id：有就让回顾轮顺手写一条长期记忆 */
  spaceId?: string
  transcript: readonly string[]
}

export function buildDiaryPrompt(input: DiaryPromptInput): string {
  return [
    '你现在做一次「当天回顾」，只输出 JSON，不要输出别的。',
    '会话：' + input.chatKey + '；你的名字：' + input.cardName + '；日期：' + input.today,
    '',
    '【你现在的自我】',
    input.self.trim() === '' ? '（还没写）' : input.self.slice(0, 400),
    '',
    '【最近两篇日记】',
    input.lastDiaries.length === 0 ? '（还没写）' : input.lastDiaries.map(d => d.date + '：' + d.text).join('\n'),
    '',
    '【已经认识的人/事】',
    (input.pages ?? []).length === 0 ? '（还没写）' : (input.pages ?? []).map(page => '[[' + page.title + ']]：' + page.content.slice(0, 80)).join('\n'),
    '【当前关系】',
    (input.relations ?? []).length === 0 ? '（还没写）' : (input.relations ?? []).map(item => item.name + '：熟 ' + String(Math.round(item.closeness)) + '/5，' + item.feel).join('\n'),
    '',
    '【今天的群聊（时间 昵称: 内容）】',
    input.transcript.join('\n'),
    '',
    '要求：',
    '1. diary：用第一人称写 3~6 行，只写今天真实发生的事（谁说了什么、你怎么想的），不要编；如果今天没有值得记的，diary 写空字符串。',
    '2. self：只有在今天的经历让你对自己的看法有变化时才重写（完整替换，≤400 字）；没变化就留空字符串。不要改名字/身份，不要复述设定。',
    '3. 不要写手机号、地址、密钥等敏感信息。',
    '4. topics：可选，1~3 条「明天想聊/想问他」的具体话题（每条 ≤30 字）；没有就空数组。不要写泛泛的“聊聊近况”。',
    '4b. life：可选，1~3 条你自己明天打算做的事（生活线，不是聊天话题），如「把绝区零支线打完」「补两集番」；没有就空数组。',
    '4c. schedule：可选，1~3 条**明天**的时间安排，格式 {"time":"HH:MM","what":"做什么"}；只写你真打算做的，不要编；没有就空数组。',
    '4d. aliases：可选，最多 3 条；**只有你确定是同一个人**的两种叫法才给 {"name":"主名","alias":"别名"}；不确定就不要给，宁可留两个。',
    '5. know_updates：最多 3 条；**只要 diary 里写到了具体的人，就至少给 1 条对应更新** {title, content}，content ≤150 字。title 必须是人物名本身（如「顿顿」），不要把事件写进标题；只有 diary 完全没提到具体的人时才可以空数组。',
    '6. relations：最多 5 条；**今天和某人有明显互动（被夸/被怼/一起玩/求助/吵架）就至少给 1 条** {name, closeness(0-5), feel(≤40 字)}。完全没有明显互动时才可以空数组。',
    '7. 输出格式：{"diary":"...","self":"...","topics":["..."],"life":[],"schedule":[],"aliases":[],"know_updates":[],"relations":[]}',
    ...(input.spaceId === undefined || input.spaceId === ''
      ? []
      : [
          '',
          '【长期记忆（mnemon）】空间 id：' + input.spaceId,
          '输出上面的 JSON 后，再调用一次 mnemon_remember({ memoryBodyIds: ["' + input.spaceId + '"], content: "【日记】' + input.today + '：<一句话概括今天>", tags: ["diary", "' + input.today + '"] })；写完不要再输出文字。',
          '如果 mnemon 调用失败，不要重试、不要改变 JSON，也不要把错误写进日记。',
        ]),
  ].join('\n')
}

export interface DiaryPayload {
  diary: string
  self: string
  topics: string[]
  life: string[]
  schedule: Array<{ time: string; what: string }>
  aliases: Array<{ name: string; alias: string }>
  knowUpdates: Array<{ title: string; content: string }>
  relations: Array<{ name: string; closeness: number; feel: string }>
}

/** 解析模型输出（容忍 ```json 围栏和多余文字）。 */
export function parseDiaryPayload(text: string): DiaryPayload | undefined {
  const trimmed = text.trim()
  if (trimmed === '') return undefined
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed)
  const candidate = fenced === null ? trimmed : (fenced[1] ?? '')
  const start = candidate.indexOf('{')
  const end = candidate.lastIndexOf('}')
  if (start < 0 || end <= start) return undefined
  try {
    const raw = JSON.parse(candidate.slice(start, end + 1)) as { diary?: unknown; self?: unknown; topics?: unknown; know_updates?: unknown; relations?: unknown }
    const topics = Array.isArray(raw.topics)
      ? raw.topics.filter((x): x is string => typeof x === 'string' && x.trim() !== '').map(x => x.trim().slice(0, 60)).slice(0, 3)
      : []
    const life = Array.isArray((raw as { life?: unknown }).life)
      ? ((raw as { life: unknown[] }).life).filter((x): x is string => typeof x === 'string' && x.trim() !== '').map(x => x.trim().slice(0, 60)).slice(0, 3)
      : []
    const schedule = Array.isArray((raw as { schedule?: unknown }).schedule)
      ? ((raw as { schedule: unknown[] }).schedule).flatMap(item => {
          if (item === null || typeof item !== 'object') return []
          const time = typeof (item as { time?: unknown }).time === 'string' ? (item as { time: string }).time.trim() : ''
          const what = typeof (item as { what?: unknown }).what === 'string' ? (item as { what: string }).what.trim() : ''
          return /^([01]?[0-9]|2[0-3]):[0-5][0-9]$/.test(time) && what !== '' ? [{ time, what: what.slice(0, 80) }] : []
        }).slice(0, 3)
      : []
    const aliases = Array.isArray((raw as { aliases?: unknown }).aliases)
      ? ((raw as { aliases: unknown[] }).aliases).flatMap(item => {
          if (item === null || typeof item !== 'object') return []
          const name = typeof (item as { name?: unknown }).name === 'string' ? (item as { name: string }).name.trim().slice(0, 40) : ''
          const alias = typeof (item as { alias?: unknown }).alias === 'string' ? (item as { alias: string }).alias.trim().slice(0, 40) : ''
          return name === '' || alias === '' || name === alias ? [] : [{ name, alias }]
        }).slice(0, 3)
      : []
    const knowUpdates = Array.isArray(raw.know_updates)
      ? raw.know_updates.flatMap(item => {
          if (item === null || typeof item !== 'object') return []
          const title = typeof (item as { title?: unknown }).title === 'string' ? (item as { title: string }).title.trim().slice(0, 40) : ''
          const content = typeof (item as { content?: unknown }).content === 'string' ? (item as { content: string }).content.trim().slice(0, 300) : ''
          return title === '' || content === '' ? [] : [{ title, content }]
        }).slice(0, 3)
      : []
    const relations = Array.isArray(raw.relations)
      ? raw.relations.flatMap(item => {
          if (item === null || typeof item !== 'object') return []
          const name = typeof (item as { name?: unknown }).name === 'string' ? (item as { name: string }).name.trim().slice(0, 40) : ''
          if (name === '') return []
          const closenessRaw = Number((item as { closeness?: unknown }).closeness)
          const closeness = Number.isFinite(closenessRaw) ? Math.min(5, Math.max(0, closenessRaw)) : 2
          const feel = typeof (item as { feel?: unknown }).feel === 'string' ? (item as { feel: string }).feel.trim().slice(0, 120) : ''
          return [{ name, closeness, feel }]
        }).slice(0, 5)
      : []
    return {
      diary: typeof raw.diary === 'string' ? raw.diary.trim().slice(0, 600) : '',
      self: typeof raw.self === 'string' ? raw.self.trim().slice(0, 800) : '',
      topics,
      life,
      schedule,
      aliases,
      knowUpdates,
      relations,
    }
  } catch {
    return undefined
  }
}

/** 解析 "HH:MM"；非法输入回退 23:00。 */
export function parseDiaryTime(text: string): { hour: number; minute: number } {
  const match = /^\s*(\d{1,2})\s*[:：]\s*(\d{1,2})\s*$/.exec(text)
  if (match === null) return { hour: 23, minute: 0 }
  const hour = Math.min(23, Math.max(0, Number(match[1])))
  const minute = Math.min(59, Math.max(0, Number(match[2])))
  return { hour, minute }
}

/** 到点后的补触发窗口（分钟）：只容忍 tick/重启延迟，过了就不再补。 */
export const DIARY_GRACE_MINUTES = 2

/** 是否到了每日回顾时间（只在目标分钟及其后 2 分钟内触发；一天一次由调用方记录）。 */
export function isDiaryDue(now: Date, time: string): boolean {
  const { hour, minute } = parseDiaryTime(time)
  if (now.getHours() !== hour) return false
  const passed = now.getMinutes() - minute
  return passed >= 0 && passed < DIARY_GRACE_MINUTES
}

/** 每日回顾只处理策略允许的群：白名单外的旧记忆目录直接忽略。 */
export function diaryKeyAllowed(key: string, groupPolicy: string, groupAllowFrom: readonly string[]): boolean {
  if (!key.startsWith('group:')) return true
  const id = key.slice('group:'.length)
  if (groupPolicy === 'disabled') return false
  if (groupPolicy === 'allowlist') return groupAllowFrom.includes(id)
  return true
}
