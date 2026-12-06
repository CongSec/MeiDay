const TZ_SUFFIX = '+08:00'

export function nowIso(): string {
  const d = new Date()
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${TZ_SUFFIX}`
}

export function todayKey(): string {
  return nowIso().slice(0, 10)
}

/** "2026-08-17T10:00" -> "2026-08-17T10:00:00+08:00" */
export function fromLocalInput(value: string): string {
  if (!value) return ''
  const dt = value.length === 16 ? `${value}:00` : value
  return dt.length === 19 ? `${dt}${TZ_SUFFIX}` : dt
}

/** "2026-08-17T10:00:00+08:00" -> "2026-08-17T10:00"（datetime-local 值） */
export function toLocalInput(iso: string | null | undefined): string {
  if (!iso) return ''
  return iso.slice(0, 16)
}

export function dateKeyOf(iso: string): string {
  return iso.slice(0, 10)
}

/**
 * 任务时间锚（日历横条起点 / 完成耗时起点共用）：
 * 提醒与开始同时存在时取「较晚者」，只有一个时取那一个，都没有返回空串。
 * - 常规任务（提醒 ≥ 开始）：结果是提醒时间，与旧的「提醒优先」行为完全一致；
 * - 当天提前提醒（提醒 < 开始，允许的用法）：结果是开始时间，
 *   避免把「提前几小时的预告期」算进任务区间，也避免横条从真正开始之前画起。
 */
export function taskTimeAnchor(t: { reminderTime?: string | null; startTime?: string | null }): string {
  const r = t.reminderTime || ''
  const s = t.startTime || ''
  if (!r) return s
  if (!s) return r
  const rt = new Date(r).getTime()
  const st = new Date(s).getTime()
  if (Number.isNaN(rt)) return s
  if (Number.isNaN(st)) return r
  return rt >= st ? r : s
}

export function formatTodayTitle(iso: string): string {
  const [, time] = iso.split('T')
  return `${iso.slice(5, 10)} ${time ? time.slice(0, 5) : ''}`
}

/**
 * 隐私日记消息时间：气泡上方展示。
 * 当天显示「时:分」（如 21:47）；非当天显示「月-日 时:分」（如 08-26 21:47）；
 * 跨年度后显示「年-月-日 时:分」（如 2027-01-02 21:47）。
 */
export function formatDiaryMsgTime(iso: string): string {
  const dt = new Date(iso)
  if (Number.isNaN(dt.getTime())) return iso
  const pad = (n: number) => String(n).padStart(2, '0')
  const hm = `${pad(dt.getHours())}:${pad(dt.getMinutes())}`
  const now = new Date()
  if (dt.toDateString() === now.toDateString()) return hm
  const md = `${pad(dt.getMonth() + 1)}-${pad(dt.getDate())}`
  if (dt.getFullYear() === now.getFullYear()) return `${md} ${hm}`
  return `${dt.getFullYear()}-${md} ${hm}`
}

export function sortByEndTime<T extends { endTime: string }>(tasks: T[]): T[] {
  return [...tasks].sort((a, b) => (a.endTime || '').localeCompare(b.endTime || ''))
}


/** 给带 +08:00 后缀的 ISO 时间增加 N 天（保留时分秒），用于重复任务日期顺延 */
export function addDays(iso: string, days: number): string {
  const dt = new Date(iso)
  if (Number.isNaN(dt.getTime())) return iso
  const shifted = new Date(dt.getTime() + days * 86400000)
  const pad = (n: number) => String(n).padStart(2, '0')
  const base = `${shifted.getFullYear()}-${pad(shifted.getMonth() + 1)}-${pad(shifted.getDate())}`
  const time = iso.includes('T') ? (iso.split('T')[1] ?? '') : ''
  return time ? `${base}T${time}` : base
}

/** 日期键（YYYY-MM-DD）加 N 天 */
export function addDaysKey(dateKey: string, days: number): string {
  const [y, m, d] = dateKey.split('-').map(Number)
  const dt = new Date(Date.UTC(y, m - 1, d + days))
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${dt.getUTCFullYear()}-${pad(dt.getUTCMonth() + 1)}-${pad(dt.getUTCDate())}`
}

/** 日期键（YYYY-MM-DD）加 N 个月（自然月）：月份进位/退位，日自动收尾到当月最后一天
 *  （如 2026-01-31 +1 月 → 2026-02-28，2026-01-31 +3 月 → 2026-04-30）。 */
export function addMonthsKey(dateKey: string, months: number): string {
  const [y, m, d] = dateKey.split('-').map(Number)
  const total = m - 1 + months
  const ny = y + Math.floor(total / 12)
  const nm = ((total % 12) + 12) % 12 + 1
  const lastDay = new Date(Date.UTC(ny, nm, 0)).getUTCDate()
  const nd = Math.min(d, lastDay)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${ny}-${pad(nm)}-${pad(nd)}`
}

/** 两个日期键之间的天数差（toKey - fromKey） */
export function diffDaysKey(fromKey: string, toKey: string): number {
  const a = new Date(`${fromKey}T00:00:00+08:00`).getTime()
  const b = new Date(`${toKey}T00:00:00+08:00`).getTime()
  return Math.round((b - a) / 86400000)
}
