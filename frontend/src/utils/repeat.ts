import type { RepeatRule, Task } from '@/types'
import { addDays, addDaysKey, dateKeyOf, diffDaysKey, nowIso, todayKey } from './time'
import { isLegalWorkday, nextLegalWorkday } from './legalWorkday'

const WEEKDAY_NAMES = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']

/** 重复规则的展示文案（卡片徽标 / 弹窗提示） */
export function formatRepeat(rule?: RepeatRule | null): string {
  if (!rule) return ''
  const n = Math.max(1, rule.interval || 1)
  switch (rule.type) {
    case 'daily':
      return n > 1 ? `每 ${n} 天` : '每天'
    case 'weekly': {
      const wds = rule.weekdays?.length ? rule.weekdays.map((w) => WEEKDAY_NAMES[w]).join('、') : ''
      const base = n > 1 ? `每 ${n} 周` : '每周'
      return wds ? `${base} · ${wds}` : base
    }
    case 'workday':
      // 旧「每个工作日」并入「每个法定工作日」，仅兼容旧 OSS 数据
      return '每个法定工作日'
    case 'monthly': {
      const day = rule.monthDay ?? 1
      const base = n > 1 ? `每 ${n} 个月` : '每月'
      return `${base} · ${day} 日`
    }
    case 'yearly': {
      const month = rule.yearMonth ?? 1
      const day = rule.monthDay ?? 1
      const base = n > 1 ? `每 ${n} 年` : '每年'
      return `${base} · ${month}月${day}日`
    }
    case 'legalWorkday':
      return '每个法定工作日'
    case 'dates': {
      const ds = [...(rule.dates ?? [])].sort()
      if (!ds.length) return '指定日期'
      const shown = ds.slice(0, 3).map((d) => d.slice(5)).join('、')
      return ds.length > 3 ? `指定日期 · ${shown} 等 ${ds.length} 天` : `指定日期 · ${shown}`
    }
  }
}

/** 月份加 N 个月（YYYY-MM-DD），day 用于指定日期并自动收敛到月末 */
function addMonthsKey(dateKey: string, months: number, day?: number): string {
  const [yStr, mStr, dStr] = dateKey.split('-')
  const y = Number(yStr)
  const m = Number(mStr)
  let ty = y
  let tm = m - 1 + months
  ty += Math.floor(tm / 12)
  tm = ((tm % 12) + 12) % 12
  const daysInMonth = new Date(Date.UTC(ty, tm + 1, 0)).getUTCDate()
  const d = Math.min(day ?? Number(dStr), daysInMonth)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${String(ty).padStart(4, '0')}-${pad(tm + 1)}-${pad(d)}`
}

function weekdayOf(dateKey: string): number {
  return new Date(`${dateKey}T00:00:00+08:00`).getDay()
}

/** 计算严格晚于 anchor（YYYY-MM-DD）的下一个重复日期；无后续日期返回 null */
export function nextRepeatDate(rule: RepeatRule, anchor: string): string | null {
  const n = Math.max(1, rule.interval || 1)
  switch (rule.type) {
    case 'daily':
      return addDaysKey(anchor, n)
    case 'weekly': {
      const wds = rule.weekdays?.length ? [...rule.weekdays].sort((a, b) => a - b) : null
      if (!wds) return addDaysKey(anchor, 7 * n)
      // 选定了多个星期时：同一“周期周”内的后续星期优先（如每周一周三，完成周一生周三），
      // 之后跳到下一周期周（周差是 interval 的整数倍）。周差用自 epoch 起的周序号计算。
      const anchorWeek = Math.floor(diffDaysKey('1970-01-01', anchor) / 7)
      // 最多覆盖到 下一个周期周（7n+6 天），再留一天兜底
      for (let i = 1; i <= 7 * n + 7; i++) {
        const d = addDaysKey(anchor, i)
        if (!wds.includes(weekdayOf(d))) continue
        const week = Math.floor(diffDaysKey('1970-01-01', d) / 7)
        if ((week - anchorWeek) % n === 0) return d
      }
      return null
    }
    case 'workday': {
      let d = addDaysKey(anchor, 1)
      for (let i = 0; i < 14; i++) {
        const wd = weekdayOf(d)
        if (wd >= 1 && wd <= 5) return d
        d = addDaysKey(d, 1)
      }
      return null
    }
    case 'monthly': {
      const day = rule.monthDay ?? Number(anchor.slice(8, 10))
      let d = addMonthsKey(anchor, n, day)
      // 若某月天数不足被收敛到 <= anchor 的同一天，再推一个周期
      if (d <= anchor) d = addMonthsKey(anchor, n * 2, day)
      return d
    }
    case 'yearly': {
      // 相位与每月一致：以锚点所在年为相位起点，年份差为 interval 整数倍
      const month = rule.yearMonth ?? Number(anchor.slice(5, 7))
      const day = rule.monthDay ?? Number(anchor.slice(8, 10))
      const anchorYear = Number(anchor.slice(0, 4))
      // 严格相位：候选年 = 锚点年 + k*n；候选年该月无此日（2/29 非闰年、非法组合如 4/31）则跳过
      for (let i = 0; i < 20000; i++) {
        const y = anchorYear + (i + 1) * n
        const daysInMonth = new Date(Date.UTC(y, month, 0)).getUTCDate()
        if (day > daysInMonth) continue
        const pad = (x: number) => String(x).padStart(2, '0')
        const key = `${String(y).padStart(4, '0')}-${pad(month)}-${pad(day)}`
        if (key > anchor) return key
      }
      // 兜底（仅 2/29 可能出现）：严格相位序列里不存在合法日（如锚点年 ≡1 mod 4 且 interval 是 4 的倍数），
      // 退化为逐年后移到下一个真实存在的重复日；首现后 rule.start 相位锚定，后续计算不会再触发兜底。
      if (month === 2 && day === 29) {
        for (let i = 1; i <= 20000; i++) {
          const y = anchorYear + i
          const daysInMonth = new Date(Date.UTC(y, month, 0)).getUTCDate()
          if (29 > daysInMonth) continue
          const pad = (x: number) => String(x).padStart(2, '0')
          const key = `${String(y).padStart(4, '0')}-${pad(month)}-${pad(day)}`
          if (key > anchor) return key
        }
      }
      return null
    }
    case 'legalWorkday':
      return nextLegalWorkday(anchor)
    case 'dates': {
      const ds = (rule.dates ?? []).filter((d) => d > anchor).sort()
      return ds.length ? ds[0] : null
    }
  }
}

/** 构造发给服务器的重复提醒规则：服务器只存这一条规则（JSON），
 *  发完邮件后由 worker 按周期自行推进 reminder_time，不预注册未来 N 条提醒。
 *  名称/描述/起止/提醒时间会上传服务器（邮件展示需要）；附件等敏感内容仍只在用户 OSS。 */

/** 判断某天（YYYY-MM-DD）是否为该重复规则的「重复日」，语义与 nextRepeatDate 完全一致。
 *  start 为相位锚点（新模型的 rule.start 首次出现日）；today < start 恒为 false。
 *  覆盖：每天/每周（多星期相位）/每月（月末收敛）/法定工作日/旧「工作日」、interval>1。 */
export function isRepeatDay(rule: RepeatRule, start: string, today: string): boolean {
  if (!start || today < start) return false
  const n = Math.max(1, rule.interval || 1)
  switch (rule.type) {
    case 'daily':
      return diffDaysKey(start, today) % n === 0
    case 'weekly': {
      const wds = rule.weekdays?.length ? [...rule.weekdays] : null
      const anchorWeek = Math.floor(diffDaysKey('1970-01-01', start) / 7)
      const todayWeek = Math.floor(diffDaysKey('1970-01-01', today) / 7)
      // 与 nextRepeatDate 一致：重复周 = 与锚点周序号差为 interval 整数倍的周
      if ((todayWeek - anchorWeek) % n !== 0) return false
      if (!wds) return weekdayOf(today) === weekdayOf(start)
      return wds.includes(weekdayOf(today))
    }
    case 'workday': {
      // 旧「每个工作日」仅兼容旧数据：忽略 interval
      const wd = weekdayOf(today)
      return wd >= 1 && wd <= 5
    }
    case 'monthly': {
      const day = rule.monthDay ?? Number(start.slice(8, 10))
      const [y, m] = today.split('-').map(Number)
      const daysInMonth = new Date(Date.UTC(y, m, 0)).getUTCDate()
      // 相位：与锚点月的月份序号差为 interval 的整数倍
      const startMonths = Number(start.slice(0, 4)) * 12 + Number(start.slice(5, 7))
      const todayMonths = Number(today.slice(0, 4)) * 12 + Number(today.slice(5, 7))
      if ((todayMonths - startMonths) % n !== 0) return false
      // 月末收敛：如每月 31 日，2 月落在最后一天（28/29）
      return Number(today.slice(8, 10)) === Math.min(day, daysInMonth)
    }
    case 'yearly': {
      const month = rule.yearMonth ?? Number(start.slice(5, 7))
      const day = rule.monthDay ?? Number(start.slice(8, 10))
      // 相位：与锚点年的年份差为 interval 的整数倍
      const startYear = Number(start.slice(0, 4))
      const todayYear = Number(today.slice(0, 4))
      if ((todayYear - startYear) % n !== 0) return false
      // 2/29 只在闰年存在：非闰年没有 2/29，天然不匹配
      return Number(today.slice(5, 7)) === month && Number(today.slice(8, 10)) === day
    }
    case 'legalWorkday':
      return isLegalWorkday(today)
    case 'dates':
      return (rule.dates ?? []).includes(today)
  }
}

/** 新模型重复任务标记：规则带 start（首次出现日）。老重复数据无此字段，自动走旧逻辑。 */
export function isNewStyleRepeat(rule?: RepeatRule | null): boolean {
  return !!rule?.start
}

/** 重复链根任务 id：新模型下每个出现都归属同一根任务；旧数据缺失时回退任务自身 id。 */
export function rootIdOf(task: Task): string {
  return task.repeatRootId ?? task.id
}

/** 以 anchor 为相位锚点，求 >= today 的最近一个重复日（today 匹配则返回 today；today 早于锚点则返回锚点）。
 *  与 nextRepeatDate 相比，本函数相位固定于 anchor（不随 today 漂移），用于编辑已有任务时计算下一次提醒/出现。 */
export function currentOrNextOccurrence(rule: RepeatRule, anchor: string, today: string): string {
  if (!anchor || today < anchor) return anchor || today
  if (rule.type === 'dates') {
    const ds = (rule.dates ?? []).filter((d) => d >= today).sort()
    return ds.length ? ds[0] : today
  }
  if (rule.type === 'yearly') {
    // 直接按年推进：相位固定于 anchor（候选年 = 锚点年 + k*interval），
    // 20000 天扫描预算对「每 N 年」（N 最大 365）不足，须按年计算。
    const n = Math.max(1, rule.interval || 1)
    const month = rule.yearMonth ?? Number(anchor.slice(5, 7))
    const day = rule.monthDay ?? Number(anchor.slice(8, 10))
    const anchorYear = Number(anchor.slice(0, 4))
    const todayYear = Number(today.slice(0, 4))
    const pad = (x: number) => String(x).padStart(2, '0')
    // 严格相位：从覆盖 today 年份的第一个候选年开始向后找（候选年该月无此日则跳过）
    let k = Math.max(0, Math.ceil((todayYear - anchorYear) / n))
    for (let i = 0; i < 4000; i++) {
      const y = anchorYear + (k + i) * n
      const daysInMonth = new Date(Date.UTC(y, month, 0)).getUTCDate()
      if (day > daysInMonth) continue
      const key = `${String(y).padStart(4, '0')}-${pad(month)}-${pad(day)}`
      if (key >= today) return key
    }
    // 兜底（仅 2/29 可能出现）：严格相位序列里不存在合法日（如锚点年 ≡1 mod 4 且 interval 是 4 的倍数）
    // 时，退化为逐年后移到下一个真实存在的重复日；首现后 rule.start 相位锚定，后续计算不会再触发兜底。
    if (month === 2 && day === 29) {
      for (let i = 0; i < 4000; i++) {
        const y = todayYear + i
        const daysInMonth = new Date(Date.UTC(y, month, 0)).getUTCDate()
        if (29 > daysInMonth) continue
        const key = `${String(y).padStart(4, '0')}-${pad(month)}-${pad(day)}`
        if (key >= today) return key
      }
    }
    return today
  }
  if (isRepeatDay(rule, anchor, today)) return today
  let d = today
  // 最大间隔：daily n 天 / weekly ≤7n+6 / monthly ≤~31n 天（n<=365 时约 1.1 万）/ 法定工作日 ≤2 天；
  // 2 万天上限覆盖全部合法规则，纯日期运算，开销可忽略。
  for (let i = 0; i < 20000; i++) {
    d = addDaysKey(d, 1)
    if (isRepeatDay(rule, anchor, d)) return d
  }
  return today
}

/** 首次出现日：今天匹配规则则今天，否则下一个重复日（新模型创建时写 rule.start / 提醒时间锚点）。 */
export function firstOccurrenceDate(rule: RepeatRule, today: string): string {
  return currentOrNextOccurrence(rule, today, today)
}

/** 合并「已处理重复日」标记：模板侧与根任务侧**取并集**（根侧同键优先）。
 *  时间胶囊日历图的模板列表、未来任务收集都依赖它：标记可能只写在根任务上、
 *  也可能只写在模板上（多端竞态 / 模板侧推进），只取一侧会让已处理的未来重复日重新冒出来
 *  （表现为「点了提前完成，那一天的待办还在」）。 */
export function mergeRepeatProcessed(
  templateProcessed?: Record<string, 'completed' | 'deleted'>,
  rootProcessed?: Record<string, 'completed' | 'deleted'>,
): Record<string, 'completed' | 'deleted'> {
  const base = templateProcessed ?? {}
  if (!rootProcessed) return base
  return { ...base, ...rootProcessed }
}

/** 两个重复规则的「形状」是否一致（不含 start 相位锚点、不含 endAfter 结束日期）。
 *  编辑时仅改内容 / 只改 start / 只改 endAfter 都不视为规则变化，避免每次保存重置周期相位；
 *  改 type / interval / 星期 / 每月日 / 指定日期列表 视为规则变化，需按新规则重排后续出现。 */
export function repeatShapeEquals(a: RepeatRule, b: RepeatRule): boolean {
  return (
    a.type === b.type &&
    a.interval === b.interval &&
    JSON.stringify(a.weekdays ?? []) === JSON.stringify(b.weekdays ?? []) &&
    (a.monthDay ?? 0) === (b.monthDay ?? 0) &&
    (a.yearMonth ?? 0) === (b.yearMonth ?? 0) &&
    JSON.stringify(a.dates ?? []) === JSON.stringify(b.dates ?? [])
  )
}

/** 从候选日期 date 起，跳过已被「单日处理」的重复日（repeatProcessed 中已 completed/deleted），
 *  返回下一个仍未处理的重复日；无剩余可生成的重复日返回 null。
 *  用于生成下一次出现时避免新模板 dueDate 落在已处理日上（否则未来任务区 / 日历图会把自己过滤掉，
 *  表现为「完成今天的重复任务后下一次迟迟不出现，要多刷新几次才出现」）。 */
export function skipProcessedRepeatDays(
  rule: RepeatRule,
  date: string,
  processed?: Record<string, string>,
): string | null {
  if (!processed) return date
  let d = date
  let guard = 0
  while (processed[d] && guard < 400) {
    const nd = nextRepeatDate(rule, d)
    if (!nd || nd <= d) return null
    d = nd
    guard++
  }
  return processed[d] ? null : d
}

/** 判断 after 之后是否还存在「未处理的重复日」（严格晚于 after、未在 processed 中、未超 endAfter）。
 *  用于按天入舱/完成后判断重复链是否自然结束：无剩余未处理重复日则无需再保留待办任务/模板。 */
export function hasNextUnprocessedRepeatDay(
  rule: RepeatRule,
  after: string,
  processed?: Record<string, string>,
  endAfter?: string,
): boolean {
  const candidate = nextRepeatDate(rule, after)
  if (!candidate) return false
  const next = skipProcessedRepeatDays(rule, candidate, processed)
  if (!next) return false
  if (endAfter && next > endAfter) return false
  return true
}

/** 上报给服务器的重复提醒规则：在 RepeatRule 基础上附带 processedDates（已被单日完成/删除的重复日）。 */
export type ReminderRulePayload = RepeatRule & { processedDates?: string[] }

/** 已处理日期上报上限：与服务端 REPEAT_PROCESSED_MAX 一致，只取最近的一批
 *  （服务端推进只关心“行所在日期之后”的已处理日，更早的已不再需要）。 */
const PROCESSED_DATES_MAX = 2000

export function buildReminderPayload(task: Task): ReminderRulePayload | undefined {
  const rule = task.repeat
  if (!rule) return undefined
  const payload: ReminderRulePayload = { type: rule.type, interval: Math.max(1, rule.interval || 1) }
  if (rule.weekdays?.length) payload.weekdays = [...rule.weekdays]
  if (rule.monthDay) payload.monthDay = rule.monthDay
  if (rule.yearMonth) payload.yearMonth = rule.yearMonth
  if (rule.dates?.length) payload.dates = [...rule.dates]
  if (rule.endAfter) payload.endAfter = rule.endAfter
  // 路径一修复：把「单日完成/删除」的重复日随规则上报，服务端推进时跳过这些日期，
  // 不再对已处理的重复日发提醒邮件（与服务端 next_repeat_date 的 processedDates 语义一致）。
  const processed = Object.keys(task.repeatProcessed ?? {})
  if (processed.length) {
    const sorted = processed.sort()
    payload.processedDates = sorted.slice(Math.max(0, sorted.length - PROCESSED_DATES_MAX))
  }
  return payload
}

/** 把任务（含子任务）的开始/截止/提醒时间整体平移 N 天（用于重复模板物化对齐） */
export function shiftTaskTimes(task: Task, days: number): Task {
  const shift = (iso: string | null): string | null => (iso ? addDays(iso, days) : iso)
  return {
    ...task,
    startTime: task.startTime ? addDays(task.startTime, days) : '',
    endTime: task.endTime ? addDays(task.endTime, days) : '',
    reminderTime: shift(task.reminderTime),
    subtasks: (task.subtasks ?? []).map((s) => ({
      ...s,
      completed: false,
      startTime: s.startTime ? addDays(s.startTime, days) : '',
      endTime: s.endTime ? addDays(s.endTime, days) : '',
      reminderTime: shift(s.reminderTime),
    })),
  }
}

/**
 * 计算重复任务的「下一次出现」（模板 + 显示日期 dueDate）。
 * - 模板属性与源任务完全一致（名称/描述/项目/附件/子任务），仅日期按周期顺延；
 * - 统一返回严格晚于 today 的最近一次重复日：今天已完成/物化的这一次绝不重复生成
 *   （dates 取列表中 > today 的最近日期；新模型以 rule.start 为相位锚点求 > today 的下一次）；
 * - 老模型（无 rule.start）从锚点逐周期推进并跳过缺失周期；
 * - endAfter 已过或规则无法推进时返回 null（链条自然结束，不再生成模板）。
 */
export function buildRepeatOccurrence(task: Task, today: string): { template: Task; dueDate: string } | null {
  const rule = task.repeat
  if (!rule) return null
  let anchorKey: string
  let date: string | null
  if (rule.type === 'dates') {
    // 指定日期：只取列表中严格晚于今天的下一个日期；无剩余日期返回 null（链条自然结束，不再生成模板）
    const physical = task.reminderTime || task.endTime || task.startTime
    anchorKey = physical ? dateKeyOf(physical) : (rule.start ?? today)
    const after = addDaysKey(today, 1)
    const nextDates = (rule.dates ?? []).filter((d) => d >= after).sort()
    date = nextDates.length ? nextDates[0] : null
  } else if (rule.start) {
    // 新模型：以 rule.start 为相位锚点，下一次出现 = 严格晚于 today 的重复日，
    // 避免提醒时间陈旧（未完成跨过多个重复日）导致在重复日完成时生成 dueDate==today 的重复任务。
    const physical = task.reminderTime || task.endTime || task.startTime
    anchorKey = physical ? dateKeyOf(physical) : rule.start
    date = currentOrNextOccurrence(rule, rule.start, addDaysKey(today, 1))
  } else {
    // 老模型（无 rule.start）：沿用原逻辑，以任务提醒/起止时间为锚点逐周期推进
    const anchor = task.reminderTime || task.endTime || task.startTime
    anchorKey = anchor ? dateKeyOf(anchor) : today
    date = nextRepeatDate(rule, anchorKey)
    if (date) {
      let guard = 0
      while (date < today && guard < 400) {
        const nd = nextRepeatDate(rule, date)
        if (!nd || nd <= date) break
        date = nd
        guard++
      }
    }
  }
  if (!date) return null
  // 跳过错过的 / 已单日处理（提前完成/入舱）的重复日：生成下一次出现时，dueDate 绝不落在
  // repeatProcessed 上，否则新模板会把自己过滤掉——表现为「完成今天的重复任务后，
  // 未来任务区 / 日历图的下一次迟迟不出现，要多刷新几次才出现」。
  date = skipProcessedRepeatDays(rule, date, task.repeatProcessed)
  if (!date) return null
  if (rule.endAfter && date > rule.endAfter) return null
  return buildOccurrenceTemplate(task, rule, anchorKey, date)
}

/** 重复规则的「形状指纹」：type / interval / weekdays / monthDay / dates 的稳定序列化。
 *  用于派生确定性出现日 id，以及与 repeatShapeEquals 一致地判断规则是否变化。
 *  不含 start / endAfter（相位与结束日不算形状）。 */
export function repeatRuleFingerprint(rule: RepeatRule): string {
  return [
    rule.type,
    String(rule.interval ?? 1),
    JSON.stringify(rule.weekdays ?? []),
    String(rule.monthDay ?? 0),
    String(rule.yearMonth ?? 0),
    JSON.stringify(rule.dates ?? []),
  ].join('|')
}

/** 稳定字符串哈希（FNV-1a 32bit），同一输入任意端/任意次结果一致 */
function fnv1a32(input: string, seed: number): number {
  let h = seed >>> 0
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return h >>> 0
}

/** 由 (根任务 id, 出现日, 规则指纹) 派生一个跨端稳定、UUID 格式的「出现日 id」。
 *
 * 背景（重复任务重复生成 Bug）：物化/重建出现时若用随机 UUID，同一逻辑重复日被
 * 不同端（或同一端不同时刻的模板快照）物化会得到不同 id，按 id 合并（mergeTasks/
 * dedupTasksById）永远无法收敛，于是出现两条重复任务。
 * 改成确定性派生后：同一重复链 + 同一出现日 + 同一规则 → 任意端都算出同一 id，
 * 多端物化/重建天然收敛为一条，从根本上消除重复。
 * 注意：id 只依赖 dueDate（出现日）而非模板时间，同一模板跨端、跨物化保持稳定。 */
export function deterministicOccurrenceId(rootId: string, date: string, rule: RepeatRule): string {
  const seed = `${rootId}\u0000${date}\u0000${repeatRuleFingerprint(rule)}`
  const words = [0x811c9dc5, 0x9e3779b9, 0x85ebca6b, 0xc2b2ae35].map((s) => fnv1a32(seed, s))
  const hex = words.map((n) => n.toString(16).padStart(8, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

/** 由（源任务、重复规则、相位锚日期、出现日）构造下一次出现的任务模板：
 *  时间按 offset 顺延、子任务重置未完成、附件浅拷贝、规则原样保留。
 *  出现日 id 用确定性派生（见 deterministicOccurrenceId），保证多端物化/重建收敛为一条。 */
export function buildOccurrenceTemplate(
  task: Task,
  rule: RepeatRule,
  anchorKey: string,
  date: string,
): { template: Task; dueDate: string } {
  const offset = diffDaysKey(anchorKey, date)
  const now = nowIso()
  const template: Task = {
    ...task,
    id: deterministicOccurrenceId(rootIdOf(task), date, rule),
    status: 'pending',
    isReminded: false,
    createdAt: now,
    updatedAt: now,
    startTime: task.startTime ? addDays(task.startTime, offset) : '',
    endTime: task.endTime ? addDays(task.endTime, offset) : '',
    reminderTime: task.reminderTime ? addDays(task.reminderTime, offset) : null,
    subtasks: (task.subtasks ?? []).map((s) => ({
      ...s,
      completed: false,
      id: crypto.randomUUID(),
      createdAt: now,
      updatedAt: now,
      startTime: s.startTime ? addDays(s.startTime, offset) : '',
      endTime: s.endTime ? addDays(s.endTime, offset) : '',
      reminderTime: s.reminderTime ? addDays(s.reminderTime, offset) : null,
      attachments: [...(s.attachments ?? [])],
    })),
    attachments: [...(task.attachments ?? [])],
    repeat: { ...rule },
    repeatRootId: task.repeatRootId ?? task.id,
    repeatProcessed: task.repeatProcessed,
    repeatOccurrence: undefined,
    // 「本次完成对应哪一次出现」只对完成那一刻的任务有意义，模板是未来的待办，必须清空
    repeatDoneDay: undefined,
  }
  return { template, dueDate: date }
}

/**
 * BUG-37 显示层工具：重复任务提醒时间的「显示值」——日期推进到“今天或之前最近的一个重复日”，
 * 时分保持不变。仅对未完成且带重复规则的任务生效；未来日期 / 无规则 / 原日期非重复日 / 已完成
 * 任务一律返回原值（任务数据本身不动，实际提醒仍由后端按周期推进保证）。
 *
 * 例（每周一、周三提醒 09:00）：周一提醒后未完成，周二（非重复日）显示仍为周一；
 * 周三（下一个重复日到来）显示推进到周三 09:00。每天重复时自动跟到当天。
 */
export function displayReminderTimeForRepeat(
  reminderTime: string | null,
  repeat: RepeatRule | null | undefined,
  status: string,
): string | null {
  if (!reminderTime || !repeat || status !== 'pending') return reminderTime
  const rtDate = dateKeyOf(reminderTime)
  const today = todayKey()
  if (rtDate > today) return reminderTime // 未来提醒不推进
  const start = repeat.start ?? rtDate
  if (!isRepeatDay(repeat, start, rtDate)) return reminderTime // 原日期非重复日（异常数据）不推进
  // 从原日期推进，取 <= 今天的最后一个重复日（保时分；预算与 nextRepeatDate 一致）
  let anchor = rtDate
  let last = rtDate
  for (let i = 0; i < 20000; i++) {
    const nxt = nextRepeatDate(repeat, anchor)
    if (!nxt || nxt > today) break
    last = nxt
    anchor = nxt
  }
  return last === rtDate ? reminderTime : `${last}${reminderTime.slice(10)}`
}

/**
 * 卡片显示层：重复任务的「下一次出现日」（YYYY-MM-DD）；没有下一期返回 ''。
 * 纯显示计算，不改任务数据。
 *  ① 今天若是尚未单日处理的重复日 → 今天（今天这一期就是"下一次"）；
 *  ② 今天不是重复日 → 自相位锚点逐期推进，取第一个严格晚于今天的重复日；
 *  ③ 跳过已单日处理（提前完成 / 提前入舱）的重复日，与生成下一期模板的口径一致；
 *  ④ 超出 rule.endAfter 或规则已用尽（dates 用完 / 无合法下一个）→ 视为没有下一期。
 *
 * 相位锚点必须是「一个真实出现日」：新模型用 rule.start；老数据回退到原提醒日（它本身即一次出现）；
 * 两者都没有才退回今天。若直接以今天为锚点，每月/每年 interval>1 的相位会漂到错的月份。
 * 同理不用 currentOrNextOccurrence：它对 dates 用尽会回退成 today，且不看 endAfter。
 */
export function nextOccurrenceForCard(task: Task, today: string): string {
  const rule = task.repeat
  if (!rule) return ''
  const anchor = rule.start || (task.reminderTime ? dateKeyOf(task.reminderTime) : today)
  const processed: Record<string, string> = { ...(task.repeatProcessed ?? {}) }
  // 兜底：完成当期的那张卡可能只带 repeatDoneDay，而没有写进 repeatProcessed
  if (task.repeatDoneDay && task.status === 'completed' && !processed[task.repeatDoneDay]) {
    processed[task.repeatDoneDay] = 'completed'
  }

  let d: string | null
  if (isRepeatDay(rule, anchor, today)) {
    // 今天就是重复日：这一期未被单日处理 → 显示今天；已完成 / 已入舱 → 顺延到下一期
    d = processed[today] ? nextRepeatDate(rule, today) : today
  } else if (anchor > today) {
    // 首现日在未来：下一次出现就是首现日
    d = anchor
  } else {
    // 今天不是重复日：自锚点逐期推进，取第一个严格晚于今天的重复日（相位与锚点保持一致）
    d = null
    let cur = anchor
    for (let i = 0; i < 20000; i++) {
      const nxt = nextRepeatDate(rule, cur)
      if (!nxt) break
      if (nxt > today) { d = nxt; break }
      cur = nxt
    }
  }
  if (!d) return ''
  d = skipProcessedRepeatDays(rule, d, processed)
  if (!d) return ''
  // 结束日期之后不再生成：视为没有下一期
  if (rule.endAfter && d > rule.endAfter) return ''
  return d
}
