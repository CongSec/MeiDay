/**
 * 「一句话 → 任务字段」的解析层。
 *
 * 分工原则：**时间判断交给模型，客户端只做格式校验与自相矛盾拦截**。
 *  - 模型拿得到「现在几点、今天周几」，让它直接输出「算好的本地完整时间」，
 *    比让客户端拿着一堆“时段词表 + 12 小时制假设”去猜更自然，也不会出现
 *    「下午 3 点说 8 点，被写成今早 8 点」这种明显不聪明的结果；
 *  - 客户端不再写死任何「几点算早上/晚上」的规则，只负责：
 *    校验时间格式合法、截止不早于开始、提醒不越过截止，以及把用户没说的字段留空。
 *
 * 产品规则（这些是业务约定，不是时间猜测，仍然在客户端兜底）：
 *  - 用户没说截止 → 截止留空（只有明确「到 X 号 / 截止 / 之前」才填）
 *  - 重复任务没说时刻 → 开始/截止/提醒都留空（只留重复规则）
 *  - 什么都没说 → 今日页开始=今天当前时刻；项目页开始留空
 *  - 提醒 = 用户说的那个时刻（说了提前 N 分钟就往前推 N）
 */

import type { AttachmentMeta, CredFields, Project, RepeatDraft, RepeatType, SubtaskDraft, TaskDraft } from '@/types'
import {
  aiChat,
  AiTitleError,
  DEFAULT_AI_BASE_URL,
  aiModelName,
  cleanAiTitle,
  generateTaskTitle,
  isAiConfigured,
  mergeAiUsage,
  type AiUsage,
  type ContentPart,
} from './aiTitle'
import { AI_LOG_DETAIL_MAX, buildAiTaskLogDetail, hostOf, kindLabel } from './aiLog'
import { logAudit, safeDetail } from './audit'
import { dateKeyOf, nowIso, todayKey } from './time'

/** 提示词里描述任务发生页面的上下文 */
export interface SpeechContext {
  /** today=今日任务页；project=某个项目页 */
  page: 'today' | 'project'
  /** 项目页时为当前项目名（只用于给模型参考，不强制把任务分到它） */
  projectName?: string
  /** 现有项目列表（含 id 与名称），模型只能从这里挑 */
  projects: Pick<Project, 'id' | 'name'>[]
  /** 今天的日期键 YYYY-MM-DD（默认取本机） */
  today?: string
  /** 当前时刻 HH:MM（默认取本机） */
  nowClock?: string
  /** 最初的识别原文（再改改时作为上下文；新建时由调用方传入） */
  transcript?: string
  /** 再改改时的当前表单内容（作为重排基准） */
  base?: TaskDraft
  /** 再改改时这条任务的全部附件（含本次新上传的）：图片会真发给模型看，文档只报文件名 */
  attachments?: AttachmentMeta[]
  /** 再改改时实际读到的图片（已压缩成 data URL，随请求一起发给模型） */
  images?: { name: string; dataUrl: string }[]
  /** 再改改时同一个弹窗内之前几轮的历史（用户意见 + 该轮结果） */
  history?: RefineRound[]
}

/** 「AI 再改改」的一轮历史：用户说了什么 + 这一轮改出来的草稿 */
export interface RefineRound {
  /** 用户这一轮的修改意见；空串表示短按的「纯重排」 */
  instruction: string
  draft: TaskDraft
}

/** 一次「AI 解析 / AI 改改」操作的累计用量（不含任何任务内容，只记规模与花费）。
 *  一次语音新建会打两次模型（解析 + 补标题），这里把两次合并成一份，供上层写【一条】日志。 */
export interface AiCallStats {
  /** 实际发出的请求次数 */
  calls: number
  okCalls: number
  failedCalls: number
  /** 所有请求耗时之和（毫秒） */
  elapsedMs: number
  usage: AiUsage | null
  /** 本次操作送出的图片张数（只记数量） */
  images: number
  /** 失败原因短语，如「解析：请求超时」 */
  failures: string[]
  /** 因为「回答不是可用 JSON」而额外发起返修的轮数（0 = 一次就成） */
  retries: number
}

/** 新建一份空的统计；images 由调用方按本次实际送出的图片张数传入 */
export function createAiCallStats(images = 0): AiCallStats {
  return { calls: 0, okCalls: 0, failedCalls: 0, elapsedMs: 0, usage: null, images, failures: [], retries: 0 }
}

/** 记一次成功请求：累加耗时与用量 */
function recordOk(stats: AiCallStats | undefined, usage: AiUsage | null, elapsedMs: number): void {
  if (!stats) return
  stats.okCalls += 1
  stats.elapsedMs += Math.max(0, elapsedMs)
  stats.usage = mergeAiUsage(stats.usage, usage)
}

/** 记一次失败请求：累加耗时与已花掉的用量（失败也可能是「模型答了但内容不可用」） */
function recordFail(stats: AiCallStats | undefined, step: string, e: unknown, elapsedMs: number): void {
  if (!stats) return
  stats.failedCalls += 1
  const err = e as AiTitleError
  stats.elapsedMs += Math.max(0, err?.elapsedMs ?? elapsedMs)
  if (err?.usage) stats.usage = mergeAiUsage(stats.usage, err.usage)
  stats.failures.push(`${step}：${kindLabel(err?.kind)}`)
}

/** 把一次操作的用量写进审计日志（用户在自己的「操作日志」页面可见）。
 *
 *  隐私红线：只写模型/域名/耗时/请求次数/token/图片张数/结果，绝不写原话、任务名、描述或文件名。
 *  没有发出任何请求时（例如未配置 Key、录音为空）不写，避免噪音。 */
export function logAiTaskUsage(
  creds: CredFields,
  action: 'AI 解析' | 'AI 改改',
  scene: string,
  stats: AiCallStats | undefined,
): void {
  if (!stats || stats.calls === 0) return
  logAudit(
    action,
    safeDetail(
      buildAiTaskLogDetail({
        scene,
        model: aiModelName(creds),
        host: hostOf(creds.aiBaseUrl, DEFAULT_AI_BASE_URL),
        elapsedMs: stats.elapsedMs,
        usage: stats.usage,
        calls: stats.calls,
        okCalls: stats.okCalls,
        failedCalls: stats.failedCalls,
        imageCount: stats.images,
        failures: stats.failures,
        retries: stats.retries,
      }),
      AI_LOG_DETAIL_MAX,
    ),
  )
}

const WEEKDAY_NAMES = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']

/** 名称长度上限：与现有 AI 起名规则一致 */
const NAME_MAX_CHARS = 12
/** 描述长度上限：与 TaskModal 的 textarea maxlength 一致 */
const DESC_MAX_CHARS = 5000
/** 子任务条数上限：防止模型一次拆出一大堆，弹窗里也没法核对。
 *  「每隔 N 分钟一直排到某个时间」这类需求条数可能是几十条（12:00→15:00 每 20 分钟 = 10 条，
 *  时间跨度更长甚至到 40+ 条），上限给小了会把用户要的条目悄悄截掉。 */
const SUBTASK_MAX = 60
/** 子任务名单条上限：比主任务短名宽松一点，要能写清「要做的一件事」 */
const SUBTASK_NAME_MAX = 24

/** 单次请求的输出额度：结构化抽取要吐「主任务字段 + 几十条子任务」，
 *  思考型模型还会先花掉一截在 reasoning 上；给少了就会出现「JSON 写到一半被截断」。 */
const INTENT_MAX_TOKENS = 4000
/** 第一次答歪后重试用的额度：再给宽一点，把「差一点点没写完」的情况捞回来 */
const INTENT_RETRY_MAX_TOKENS = 6000

/** 从模型输出里抠 JSON：兼容 ```json 围栏、前后废话、以及只给一段对象的情况。
 *  细节与「病在哪」的判定见 parseJsonFromModel（返修链路共用同一套逻辑）。 */
export function extractJson(text: string): unknown {
  return parseJsonFromModel(text).json
}

/** 回答里的大括号/中括号是否配平（忽略字符串内的符号）：用来区分「语法错」和「被截断」 */
function isBalancedJson(text: string): boolean {
  const stack: string[] = []
  let inStr = false
  let esc = false
  for (const ch of text) {
    if (inStr) {
      if (esc) esc = false
      else if (ch === '\\') esc = true
      else if (ch === '"') inStr = false
      continue
    }
    if (ch === '"') inStr = true
    else if (ch === '{') stack.push('}')
    else if (ch === '[') stack.push(']')
    else if (ch === '}' || ch === ']') {
      if (stack[stack.length - 1] !== ch) return false
      stack.pop()
    }
  }
  return !inStr && stack.length === 0
}

/** 抠 JSON 并给出「病在哪」的可读原因（给返修用）。
 *  json 非空表示拿到了对象；否则 error 说明为什么用不了，直接写进返修请求里。 */
export function parseJsonFromModel(text: string): { json: unknown; error: string | null } {
  const raw = (text ?? '').trim()
  if (!raw) return { json: null, error: '回答是空的，什么都没返回' }
  const body = raw.match(/```(?:json)?\s*([\s\S]*?)```/i)?.[1] ?? raw
  const start = body.indexOf('{')
  const end = body.lastIndexOf('}')
  if (start < 0 || end <= start) {
    return { json: null, error: '回答里没有完整的 JSON 对象，只有文字说明' }
  }
  const slice = body.slice(start, end + 1)
  if (!isBalancedJson(slice)) {
    return { json: null, error: '回答写到一半就断了：大括号或中括号没有闭合（多半是被截断）' }
  }
  try {
    return { json: JSON.parse(slice), error: null }
  } catch (e) {
    // 尾逗号这类小毛病先自动修一下，修好了就不算失败
    try {
      return { json: JSON.parse(slice.replace(/,\s*(?=[}\]])/g, '')), error: null }
    } catch {
      /* 修不动，按语法错返修 */
    }
    const msg = (e as Error)?.message ?? '语法不合法'
    return { json: null, error: `JSON 语法不合法：${msg}` }
  }
}

/** 字符串字段：非字符串/纯空白 → null（区分「没给」与「给了空串」由调用方处理） */
function asString(v: unknown): string | null {
  if (typeof v !== 'string') return null
  return v.trim()
}

/** 校验并归一「本地日期时间」：接受 2026-12-14T20:00 / 带秒 / 用空格分隔，
 *  日期不合法（如 2 月 30 日）返回 null。 */
function asLocalDateTime(v: unknown): string | null {
  const s = asString(v)
  if (!s) return null
  const m = s.replace(/\s+/g, 'T').match(/^(\d{4})-(\d{1,2})-(\d{1,2})T(\d{1,2}):(\d{2})(?::\d{2})?/)
  if (!m) return null
  const [y, mo, d, h, mi] = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5])]
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59) return null
  // 用 UTC 校验“这一天是否真实存在”（避免 2 月 30 日这类日期被放行）
  const probe = new Date(Date.UTC(y, mo - 1, d))
  if (probe.getUTCFullYear() !== y || probe.getUTCMonth() !== mo - 1 || probe.getUTCDate() !== d) return null
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${String(y).padStart(4, '0')}-${pad(mo)}-${pad(d)}T${pad(h)}:${pad(mi)}`
}

/** 校验并归一「时刻」：接受 HH:MM / 完整日期时间 / 中文“晚上8点”这类兜底写法 */
function asClock(v: unknown): string | null {
  const s = asString(v)
  if (!s) return null
  const full = asLocalDateTime(s)
  if (full) return full.slice(11, 16)
  const direct = s.match(/^(\d{1,2}):(\d{2})/)
  if (direct) {
    const h = Number(direct[1])
    const m = Number(direct[2])
    if (h <= 23 && m <= 59) return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`
  }
  return null
}

/** 提前分钟数：只接受 0~1440 的整数 */
function asMinutes(v: unknown): number | null {
  const n = typeof v === 'number' ? v : typeof v === 'string' && /^\d+$/.test(v.trim()) ? Number(v) : NaN
  if (!Number.isFinite(n)) return null
  if (n < 0 || n > 1440) return null
  return Math.floor(n)
}

/** 时刻加减分钟（同一天内；越过 0 点收敛到 00:00，越到次日收敛到 23:59） */
function shiftClock(clock: string, minutes: number): string {
  const [h, m] = clock.split(':').map(Number)
  let total = h * 60 + m - minutes
  if (total < 0) total = 0
  if (total > 23 * 60 + 59) total = 23 * 60 + 59
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`
}

/** 归一重复规则：模型可能给 null / "none" / 不合法对象 */
export function normalizeRepeatDraft(v: unknown): RepeatDraft | 'none' | null {
  if (v === null || v === undefined) return null
  if (typeof v === 'string') {
    const s = v.trim().toLowerCase()
    if (s === 'none' || s === 'null' || s === '不重复') return 'none'
    return null
  }
  if (typeof v !== 'object') return null
  const o = v as Record<string, unknown>
  const type = String(o.type ?? '').trim() as RepeatType
  const allowed: RepeatType[] = ['daily', 'weekly', 'monthly', 'yearly', 'legalWorkday', 'dates']
  if (!allowed.includes(type)) return null
  const interval = Math.max(1, Math.min(365, Math.floor(Number(o.interval ?? 1) || 1)))
  const draft: RepeatDraft = { type, interval }
  if (type === 'weekly') {
    const raw = Array.isArray(o.weekdays) ? o.weekdays : []
    const wds = raw
      .map((x) => Number(x))
      .filter((x) => Number.isInteger(x) && x >= 0 && x <= 6)
    if (wds.length) draft.weekdays = [...new Set(wds)].sort((a, b) => a - b)
  }
  if (type === 'monthly') {
    const d = Math.floor(Number(o.monthDay ?? 0))
    if (d >= 1 && d <= 31) draft.monthDay = d
  }
  if (type === 'yearly') {
    const m = Math.floor(Number(o.yearMonth ?? 0))
    const d = Math.floor(Number(o.monthDay ?? 0))
    if (m >= 1 && m <= 12) draft.yearMonth = m
    if (d >= 1 && d <= 31) draft.monthDay = d
  }
  if (type === 'dates') {
    const raw = Array.isArray(o.dates) ? o.dates : []
    const ds = raw
      .map((x) => String(x).slice(0, 10))
      .filter((x) => /^\d{4}-\d{2}-\d{2}$/.test(x))
    if (!ds.length) return null // 指定日期没有日期 = 无法成立，退回不重复
    draft.dates = [...new Set(ds)].sort()
  }
  return draft
}

/** 清洗短标题：复用「AI 自动起名」那套清洗（去引号/前缀/句末标点、截到 12 字），
 *  保证语音建的标题和列表里 AI 起的标题是同一套口径。 */
export function cleanDraftName(input: string): string {
  return cleanAiTitle(input)
}

/** 模型原始输出（只当作“语义零件”，全部按 unknown 处理） */
interface RawIntent {
  name?: unknown
  description?: unknown
  start?: unknown
  end?: unknown
  reminder?: unknown
  repeat?: unknown
  projectId?: unknown
  subtasks?: unknown
}

/** 组装发给模型的系统提示词（新建与再改改共用绝大部分规则） */
function buildSystemPrompt(ctx: SpeechContext, today: string, nowClock: string): string {
  const weekday = WEEKDAY_NAMES[new Date(`${today}T00:00:00+08:00`).getDay()]
  const projectList = ctx.projects.length
    ? ctx.projects.map((p) => `- ${p.name}（id=${p.id}）`).join('\n')
    : '（这个账号还没有任何项目）'
  // 场景要分清：语音新建 vs 弹窗里的「再改改」。旧文案在两条路径上都写“语音新建任务”，
  // 到再改改时就会和后面追加的“这次不是新建”自相矛盾，模型容易按新建的规则硬编时间。
  const pageHint = ctx.base
    ? ctx.projectName
      ? `用户正在任务弹窗里调整一条已有任务（表单当前选中的项目是「${ctx.projectName}」，可以沿用，也可以按用户的话改）`
      : '用户正在任务弹窗里调整一条已有任务（表单还没选项目）'
    : ctx.page === 'today'
      ? '用户是在「今日任务」页语音新建任务'
      : `用户是在项目「${ctx.projectName ?? ''}」页语音新建任务`
  const opening = ctx.base
    ? '你是 MeiDay 任务录入助手。用户正在一条已填好的任务上提修改意见，你要按意见把这条任务调整好，只输出 JSON。'
    : '你是 MeiDay 任务录入助手。用户说了一句话（语音转写，可能带口头语、可能没说全），你要把它整理成一条任务，只输出 JSON。'
  return [
    opening,
    `当前时间：${today} ${nowClock}（${weekday}），时区 Asia/Shanghai。所有日期推算都以这个时间为基准。`,
    pageHint + '。',
    '可用的项目（projectId 只能从这里挑）：',
    projectList,
    '',
    '输出字段（JSON）：',
    '{',
    `  "name": "任务短标题：2~${NAME_MAX_CHARS} 个汉字，能短就短（「吃饭」两个字就够）",`,
    '  "description": "把用户原话理顺后的描述：去掉口头语、补标点，不改事实、不添加用户没说的内容",',
    '  "start": "本地完整时间 YYYY-MM-DDTHH:MM，或 null",',
    '  "end": "本地完整时间 YYYY-MM-DDTHH:MM，或 null",',
    '  "reminder": "本地完整时间 YYYY-MM-DDTHH:MM，或 null；重复任务的提醒只给 HH:MM",',
    '  "repeat": "null 或 {type, interval, weekdays, monthDay, yearMonth, dates}",',
    '  "projectId": "上面列表里的项目 id，或 null",',
    '  "subtasks": "子任务数组或 null；元素 {name, description, start, end, reminder}",',
    '}',
    '',
    '硬性规则：',
    '1) 时间一律输出「已经算好的完整本地时间」，日期和星期都要按当前时间推准，别只给“几点”。',
    '2) 用户没说时间 → start=null。不要自己补一个“现在”或“今天几点”。',
    '3) 用户说了时刻、但今天这个点已经过去了 → 按离现在最近的下一次来理解，绝不能给成今天早些时候的过去时间。',
    `   例：现在 ${nowClock} 说「8 点吃药」→ 如果 8 点已经过了，就给今天或明天最近的 8 点（下午 3 点说 8 点 = 今天 20:00；晚上 9 点说 8 点 = 明天 08:00）。`,
    '4) 用户说了时段就按时段：早上/上午 → 早上那个钟点；下午/晚上 → 下午晚上那个钟点（同样遵守“过去了就顺延到下一次”）。',
    '5) 只说了日期没说时刻（周五交报告）→ start=那天 00:00，end=null，reminder=null。',
    '6) 明确区间（3 号到 5 号出差）→ start=起始日 00:00，end=结束日 23:59。',
    '7) 截止只在用户明确说了「到…/截止…/之前」时才填；其他情况 end=null。',
    '8) 提醒只在用户明确说了时刻时填：reminder = 那个时刻（说了「提前 N 分钟」就往前推 N 分钟）；只说日期没说时刻 → reminder=null。',
    '9) 重复任务：用户没说时刻 → start、end、reminder 全部 null，只给 repeat；说了时刻 → start=第一次出现的那天+该时刻，reminder=该时刻（或提前 N 分钟）。',
    '10) 重复映射：每天→daily/interval1；每隔两天→daily/interval2；每周三→weekly/weekdays[3]；周一到周五→weekly/weekdays[1,2,3,4,5]；每月5号→monthly/monthDay5；每年3月5日→yearly/yearMonth3/monthDay5；每个工作日→legalWorkday；指定几个日期→dates/dates[...]。',
    '11) 没提到重复就 repeat=null；用户明确说“不重复/去掉重复”时 repeat="none"。',
    '12) projectId 只能从上面的列表里挑；都不合适就 null，不要编。',
    // 以下三条是「AI 自动起名」那套提示词的核心要求，原样沿用以保证风格一致
    '13) name 的写法：用名词或动宾短语概括「我要做的这件事」，不是替别人派活（如「买牛奶」「发季度报表」「交设计稿」）；',
    '    能用 2~4 个字说清就用短名（「吃饭」「买菜」「交稿」），绝不为了凑长度加修饰词；',
    '    不要加「准时」「记得」「要」「准备」「去」这类填充词，除非它本身就是动作的一部分；',
    '    不要包含日期、时间、金额、项目代号；不要出现「任务」「待办」「内容」「图片」「安排」这类空泛词；',
    '    描述里出现的人名（小王、张三）只是对话参与者，除非整件事就是关于他，否则不要写进名字；',
    '    多步任务取最终目的或最核心交付，不被顺序里的次要插曲带偏。',
    '14) name 不要带引号、不要带「任务名：」前缀、不要带句号。',
    '15) 只输出 JSON 本体：不要解释、不要 markdown 代码块。',
    '16) 子任务：只有用户原话里明确说出「子任务」这个词，才允许输出 subtasks；',
    '    用户只是按先后讲步骤（先…再…／拆成几项／分几步）却没说到「子任务」→ subtasks=null，绝不主动拆；',
    '    用户说了「子任务」→ 每条 name 必须有（2~20 个汉字，写清一件要做的事）；',
    '    description/start/end/reminder 只有用户说到才填，没说到的一律 null（不要自己补时间、不要补描述）；',
    '    时间口径与主任务完全一致（完整本地时间，过去的时刻顺延到下一次）；子任务不支持重复；',
    '    用户说了条数（如“三个子任务”）就严格按条数给，没说就按原话里的条目自然拆，最多 60 条；',
    '    用户明确说“不要子任务／不用拆” → subtasks=[]（空数组表示确定没有）。',
    '17) 「每隔 N 分钟 / 每小时，从 A 到 B」这类排期（如“每 20 分钟一次，从 12:00 到 15:00”）：',
    '    把每一次的时刻都算出来、逐条列成子任务（第一条从 A 开始，最后一条不超过 B），不许合并成一条、',
    '    不许只列前几条，也不许用“……”省略；用户说“提醒”就把每条的 reminder 填成该时刻；',
    '    条数按算出来的结果给（12:00→15:00 每 20 分钟 = 10 条）。',
    '',
    'name 的示范（原话 → 标题）：',
    '「今晚 9 点吃饭」→「吃饭」；「明天下午三点跟老王过一下方案」→「过方案」；',
    '「把季度报表发给李总，再约下周评审」→「发报表并约评审」；「每天八点吃药」→「吃药」；',
    '「周六晚 b 站直播公告：需要简历修改，提前发我打码后的简历，可连麦聊」→「看直播修改简历」。',
  ].join('\n')
}

/** 历史里「这一轮结果」的紧凑快照：描述截到 2000 字，避免把请求撑爆 */
function snapshotDraft(d: TaskDraft): Record<string, unknown> {
  return {
    name: d.name ?? '',
    description: (d.description ?? '').slice(0, 2000),
    start: d.start ?? '',
    end: d.end ?? '',
    reminder: d.reminder ?? '',
    repeat: d.repeat ?? null,
    projectId: d.projectId ?? null,
    // 子任务也带进快照：再改改要给模型看「现在已经有哪些子任务、各自什么时间」，
    // 否则它没法知道「再加一个」该加在哪、也没法保留没被要求删的旧项
    subtasks: (d.subtasks ?? []).map((s) => ({
      name: s.name ?? '',
      description: (s.description ?? '').slice(0, 500),
      start: s.start ?? '',
      end: s.end ?? '',
      reminder: s.reminder ?? '',
    })),
  }
}

/** 附件说明：图片按顺序编号（会随请求发图），文档只给文件名并明确“没读过内容” */
function buildAttachmentPrompt(ctx: SpeechContext): string[] {
  const all = ctx.attachments ?? []
  if (!all.length) return ['', '（这条任务没有附件）']
  const imageAtts = all.filter((a) => (a.type || '').startsWith('image/'))
  const docAtts = all.filter((a) => !(a.type || '').startsWith('image/'))
  const readable = ctx.images ?? []
  const lines = ['', '这条任务的附件：']
  if (readable.length) {
    lines.push(`图片 ${readable.length} 张（已随本消息按顺序发给你，可以直接看图）：`)
    readable.forEach((img, i) => lines.push(`  第 ${i + 1} 张：《${img.name}》`))
  }
  const unreadable = Math.max(0, imageAtts.length - readable.length)
  if (unreadable) {
    lines.push(
      `另有 ${unreadable} 张图片没有发给模型（超过单次张数上限，或格式读不出来），不要臆测它们的内容。`,
    )
  }
  if (docAtts.length) {
    lines.push('其它附件（只给了文件名，内容没有被读取，绝对不要假装看过里面的内容）：')
    docAtts.forEach((d) => lines.push(`  《${d.name}》`))
  }
  return lines
}

/** 同一弹窗内的历史回合：用户意见 + 该轮结果，用于理解“刚才/那个/别动”这类指代 */
function buildHistoryPrompt(history: RefineRound[]): string[] {
  if (!history.length) return []
  const lines = ['', '本次对话的历史（同一个弹窗里之前几轮“再改改”）：']
  history.forEach((h, i) => {
    const ins = h.instruction.trim()
    lines.push(`第 ${i + 1} 轮｜用户：${ins || '（没有补充意见，纯重排）'}`)
    lines.push(`  这一轮的结果：${JSON.stringify(snapshotDraft(h.draft))}`)
  })
  lines.push('历史只用于理解指代；它与“当前表单”冲突时，一律以当前表单为准。')
  return lines
}

/** 再改改的补充说明（在通用提示词后追加） */
function buildRefinePrompt(base: TaskDraft, transcript: string, ctx: SpeechContext): string {
  const lines = [
    '',
    '',
    '这次不是新建，而是「在已填好的表单上继续调整」。请以下面这份“当前表单”为基准：',
    ' - 非空字段不要推翻，最多把名称/描述润色得更顺；用户主动清空的字段不要自作主张补回来；',
    ' - 只有当前为空的字段，才可以用“最初的原话”补全；',
    ' - 如果用户这次说了一句修改意见，以修改意见为准（优先级最高）；',
    ' - 子任务：只有用户这一轮提到「子任务」（新增/删除/改名/改时间）时才动 subtasks，且必须给出「完整的新清单」',
    '   （用户没要求删的旧子任务要原样保留并列出、沿用原来的名字，不要顺手改写；顺序与原来一致）；',
    '   这一轮没提子任务 → subtasks=null，表示原样不动；',
    ' - 唯一的例外（描述里写着明确要求）：如果用户把要求写进了描述框（里面有「请帮我设置/添加子任务」',
    '   「每隔 N 分钟提醒」「从 A 到 B」这类明确指令），而当前子任务列表还是空的，就把描述里的要求当成',
    '   明确指令来执行：按它拆出子任务、把每条的时间/提醒填好（已有子任务就不要再重复添加）；',
    ' - 你无法判断的字段一律返回 null，表示保持原样；确实要清空某个字段时返回空字符串 ""。',
    '',
    '当前表单（JSON）：',
    JSON.stringify(snapshotDraft(base), null, 0),
    transcript ? `最初的原话：「${transcript}」` : '（这次任务不是语音创建的，没有最初原话）',
    ...buildAttachmentPrompt(ctx),
    ...buildHistoryPrompt(ctx.history ?? []),
    '',
    '最后再强调一次：当前表单是唯一事实来源；历史与附件只用来理解用户这句话在说什么。',
  ]
  return lines.join('\n')
}

/** 归一子任务草稿：只收用户说到的字段，时间做与主任务同一套格式校验与自相矛盾拦截。
 *  返回 undefined = 模型没给（保持现状/没有子任务）；返回数组 = 模型明确给了（可能为空）。 */
function finalizeSubtasks(v: unknown): SubtaskDraft[] | undefined {
  if (!Array.isArray(v)) return undefined
  const out: SubtaskDraft[] = []
  for (const item of v.slice(0, SUBTASK_MAX)) {
    if (!item || typeof item !== 'object') continue
    const o = item as Record<string, unknown>
    const name = asString(o.name)
    if (!name) continue // 没名字的子任务没有意义，直接丢
    const sub: SubtaskDraft = { name: name.slice(0, SUBTASK_NAME_MAX) }
    const desc = asString(o.description)
    if (desc) sub.description = desc.slice(0, DESC_MAX_CHARS)
    const s = asLocalDateTime(o.start)
    if (s) sub.start = s
    const e = asLocalDateTime(o.end)
    if (e && (!s || e >= s)) sub.end = e // 截止早于开始 → 不收（与主任务同一条拦截）
    const r = asLocalDateTime(o.reminder)
    if (r && (!sub.end || r <= sub.end)) sub.reminder = r // 提醒越过截止 → 不收
    out.push(sub)
  }
  return out
}

/** 把模型给的语义零件，按产品规则落地成表单值 */
export function finalizeDraft(intent: RawIntent, ctx: SpeechContext): TaskDraft {
  const today = ctx.today ?? todayKey()
  const nowClock = ctx.nowClock ?? nowIso().slice(11, 16)
  const isRefine = !!ctx.base
  const base = ctx.base ?? {}
  /** 字段语义：字符串（含空串）= 模型明确给了；null/undefined = 模型没判断，沿用基准 */
  const given = (k: keyof RawIntent) => typeof (intent as Record<string, unknown>)[k] === 'string'

  // ---- 名称 / 描述 ----
  const nameRaw = asString(intent.name)
  const descriptionRaw = asString(intent.description)
  let name = nameRaw !== null ? cleanDraftName(nameRaw) : (base.name ?? '')
  let description = descriptionRaw !== null ? descriptionRaw.slice(0, DESC_MAX_CHARS) : (base.description ?? '')
  if (!name && description) name = cleanDraftName(description)
  if (!description && name) description = name

  // ---- 重复规则 ----
  let repeat: RepeatDraft | null
  const repeatRaw = normalizeRepeatDraft(intent.repeat)
  if (repeatRaw === 'none') repeat = null
  else if (repeatRaw) repeat = repeatRaw
  else repeat = base.repeat ?? null

  // ---- 开始 / 截止 / 提醒：模型直接给完整时间，这里只校验 ----
  const startProvided = given('start')
  const endProvided = given('end')
  const reminderProvided = given('reminder')

  let start = startProvided
    ? (asLocalDateTime(intent.start) ?? '')
    : isRefine
      ? (base.start ?? '')
      : ''
  let end = endProvided ? (asLocalDateTime(intent.end) ?? '') : isRefine ? (base.end ?? '') : ''
  let reminder = reminderProvided
    ? (asLocalDateTime(intent.reminder) ?? asClock(intent.reminder) ?? '')
    : isRefine
      ? (base.reminder ?? '')
      : ''

  // 什么都没说时的兜底：今日页默认“现在”，项目页留空；重复任务不补开始时间
  if (!start && !repeat && !isRefine && ctx.page === 'today') start = `${today}T${nowClock}`

  // 提醒只给了时分（没带日期）时：普通任务补上开始那天的日期；没有开始时间就留空
  if (reminder && !repeat && reminder.length <= 5) {
    reminder = start ? `${dateKeyOf(start)}T${reminder}` : ''
  }

  // 重复任务的提醒只保留时分（与弹窗里的“重复提醒只选时间”一致）
  if (repeat && reminder) reminder = reminder.length > 5 ? reminder.slice(11, 16) : reminder

  // ---- 校验：不产生自相矛盾的组合 ----
  if (start && end && end < start) end = ''
  if (reminder && !repeat) {
    if (end && reminder > end) reminder = ''
    if (start && reminder < start && dateKeyOf(reminder) !== dateKeyOf(start)) reminder = ''
  }

  // ---- 项目 ----
  const rawProject = asString(intent.projectId)
  const projectId =
    rawProject && ctx.projects.some((p) => p.id === rawProject)
      ? rawProject
      : isRefine
        ? base.projectId
        : undefined

  const draft: TaskDraft = { name, description, start, end, reminder, repeat, projectId }
  // ---- 子任务 ----
  // 模型给了（哪怕是空数组）才写进草稿；没给 = 不碰（再改改时表示保持现有子任务不变）。
  // 「只有用户说子任务才拆」这条由提示词负责（产品选择：不额外做本地硬拦）。
  const parsedSubs = finalizeSubtasks(intent.subtasks)
  if (parsedSubs !== undefined) draft.subtasks = parsedSubs
  if (ctx.transcript) draft.transcript = ctx.transcript
  return draft
}

/** 返修轮数上限：第一次答歪 → 把「坏掉的原文 + 病在哪」发回去让它修；修完还歪 → 再修一次。 */
const MAX_REPAIR_ROUNDS = 2

/** 拼返修请求：原提问 + 上次那段坏掉的原文 + 「具体哪里不合法」一起发回去，让它改错题而不是重算。
 *  原提问必须带上——万一上次的回答是空的或没内容，模型还能照着原题重来；
 *  带上坏答案则是为了保住已经算好的内容（几十条带时间的子任务重算最容易再翻车）。 */
function buildRepairParts(brokenText: string, reason: string, baseParts: ContentPart[]): ContentPart[] {
  const raw = (brokenText ?? '').trim()
  return [
    ...baseParts,
    {
      type: 'text',
      text:
        `你上一次的回答没能被解析成 JSON，具体原因是：${reason}。\n\n` +
        `上一次的原文如下（原样贴回）：\n"""\n${raw}\n"""\n\n` +
        '请只修格式：补全缺失的括号、去掉多余的解释文字、修正语法，让它成为一个完整合法的 JSON 对象。\n' +
        '已经算好的内容（名称、时间、子任务及其提醒时间）不要改动、不要重算、不要增减条目。\n' +
        '只输出 JSON 本体：不要解释、不要 markdown 代码块。',
    },
  ]
}

/** 调模型抽取语义零件（内部用，失败抛错误由上层提示）。
 *  答歪了（没有可用 JSON）会进入「返修」：把上次坏掉的原文 + 具体原因发回去让它修，
 *  最多修 MAX_REPAIR_ROUNDS 轮，仍不行才抛错。每次请求、每次返修都记进 stats，
 *  用户能在「操作日志」里看到「请求几次、失败几次、返修几轮」。
 *  stats 用于把「这一次操作」的请求次数/耗时/token 累计起来，最后由调用方写一条日志。 */
async function runIntent(
  creds: CredFields,
  system: string,
  parts: ContentPart[],
  timeoutMs = 45_000,
  stats?: AiCallStats,
  step = '解析',
): Promise<{ intent: RawIntent }> {
  // 没配置 Key 时直接报错、且不计入「请求次数」：根本没有发出去，日志里不该算一次请求
  if (!isAiConfigured(creds)) throw new AiTitleError('未配置 AI Key', 'auth')
  let brokenText = ''
  let reason = ''
  for (let round = 0; round <= MAX_REPAIR_ROUNDS; round += 1) {
    const repairing = round > 0
    if (stats) stats.calls += 1
    const startedAt = Date.now()
    let res: Awaited<ReturnType<typeof aiChat>>
    try {
      res = await aiChat(creds, {
        system,
        // 第一轮是正常提问；之后每轮都把「坏掉的原文 + 病在哪」发回去让它修
        parts: repairing ? buildRepairParts(brokenText, reason, parts) : parts,
        // 结构化抽取用低温度；返修时降到 0，尽量让它老实按格式写
        temperature: repairing ? 0 : 0.1,
        maxTokens: repairing ? INTENT_RETRY_MAX_TOKENS : INTENT_MAX_TOKENS,
        timeoutMs: repairing ? Math.max(timeoutMs, 60_000) : timeoutMs,
      })
    } catch (e) {
      recordFail(stats, step, e, Date.now() - startedAt)
      throw e
    }
    recordOk(stats, res.usage, res.elapsedMs)
    const parsed = parseJsonFromModel(res.text)
    if (parsed.json && typeof parsed.json === 'object') return { intent: parsed.json as RawIntent }
    brokenText = res.text
    reason = parsed.error ?? 'JSON 不可用'
    // 这次请求的 token 已经花掉，但输出不可用：把成功计数退回去，按失败记
    if (stats) {
      stats.okCalls -= 1
      stats.failedCalls += 1
      const tail =
        round < MAX_REPAIR_ROUNDS
          ? `，已返修第 ${round + 1} 轮`
          : `，返修 ${MAX_REPAIR_ROUNDS} 轮后仍不可用`
      stats.failures.push(`${step}：${reason}${tail}`)
      if (round < MAX_REPAIR_ROUNDS) stats.retries += 1
    }
  }
  throw new AiTitleError(
    'AI 连续两次修复都没能给出可用的结果。你原来的内容都保留着，可以再试一次',
    'server',
  )
}

/** 语音新建专用的起名提示词。
 *
 *  为什么不直接用 aiTitle 里那份：那份要求「6~10 个汉字」，是为了给「一段长描述」
 *  起个能概括的名字；而语音这边往往就是一句很短的话（“今晚八点吃饭”），
 *  硬套会把 2 个字的「吃饭」逼成「准时去吃晚饭」这种凑字数的结果。
 *  这里改成「能短就短、绝不凑长度」，其余风格（动作短语、不写时间/人名/空泛词）保持一致。 */
const VOICE_TITLE_PROMPT =
  '你是任务短名生成器。用户会给一段任务描述，请为这条任务起一个中文短名。' +
  '硬性要求：' +
  '1) 只输出名字本身，不要任何解释、不要引号、不要句号、不要「任务名：」等前缀；' +
  '2) 2~12 个汉字：能用 2~4 个字说清就用短名（如「吃饭」「买菜」「交稿」），' +
  '绝不为了凑长度加修饰词；' +
  '3) 不要加「准时」「记得」「要」「准备」「去」这类填充词，除非它本身就是动作的一部分；' +
  '4) 不要包含日期、时间、截止、金额、项目代号，也不要出现「任务」「待办」「内容」「安排」这类空泛词；' +
  '5) 用名词或动宾短语概括「我要做的这件事」，不是替别人派活；' +
  '6) 描述里出现的人名（小王、张三）只是参与者，除非整件事就是关于他，否则不要写进名字；' +
  '7) 多步任务取最终目的或最核心交付，不被次要插曲带偏。' +
  '示例：「今晚八点吃饭」→「吃饭」；「明天下午三点跟老王过一下方案」→「过方案」；' +
  '「把季度报表发给李总，再约下周评审」→「发报表并约评审」；' +
  '「周六晚b站直播公告：需要简历修改，提前发我打码后的简历，可连麦聊。」→「看直播修改简历」。'

/** 用描述生成一个「和现有 AI 起名一致」的标题：复用列表页那套起名函数，但换成语音专用的短名提示词。
 *  失败（Key 无效、模型不支持、网络抖动）一律静默回退到解析出的名字；失败也计入 stats。 */
async function polishName(
  creds: CredFields,
  description: string,
  fallback: string,
  stats?: AiCallStats,
): Promise<string> {
  const text = (description ?? '').trim()
  if (!text || !isAiConfigured(creds)) return fallback
  if (stats) stats.calls += 1
  const startedAt = Date.now()
  try {
    const r = await generateTaskTitle(creds, { description: text, imageDataUrls: [] }, { system: VOICE_TITLE_PROMPT })
    recordOk(stats, r.usage, r.elapsedMs)
    return cleanAiTitle(r.title) || fallback
  } catch (e) {
    recordFail(stats, '补标题', e, Date.now() - startedAt)
    return fallback
  }
}

/** 语音新建：一段话 → 任务草稿（stats 可选：传入后会把本次两次请求的用量累计进去） */
export async function parseTaskFromSpeech(
  creds: CredFields,
  transcript: string,
  ctx: SpeechContext,
  stats?: AiCallStats,
): Promise<TaskDraft> {
  const text = (transcript ?? '').trim()
  if (!text) throw new AiTitleError('没有识别到内容', 'server')
  const today = ctx.today ?? todayKey()
  const nowClock = ctx.nowClock ?? nowIso().slice(11, 16)
  const system = buildSystemPrompt(ctx, today, nowClock)
  const { intent } = await runIntent(
    creds,
    system,
    [{ type: 'text', text: `用户说：「${text}」` }],
    // 解析要吐「主任务 + 几十条子任务」，模型也可能先想一会儿；给足 45 秒再判超时
    45_000,
    stats,
    '解析',
  )
  const draft = finalizeDraft(intent, { ...ctx, today, nowClock, transcript: text })
  // 标题单独再起一次：解析提示词里虽有取名规则，但它同时背着时间/重复/分类的活，
  // 名字质量不如专用起名函数稳定；这里用「AI 自动起名」同一份提示词兜底，
  // 得到的标题与任务列表里自动补名的风格完全一致。
  draft.name = await polishName(creds, draft.description || text, draft.name ?? '', stats)
  return draft
}

/** AI 再改改：当前表单 + 图片 + 最初原话 + 历史 +（可选）一句修改意见 → 新草稿 */
export async function refineTaskDraft(
  creds: CredFields,
  base: TaskDraft,
  ctx: SpeechContext,
  instruction?: string,
  stats?: AiCallStats,
): Promise<TaskDraft> {
  const today = ctx.today ?? todayKey()
  const nowClock = ctx.nowClock ?? nowIso().slice(11, 16)
  const transcript = (ctx.transcript ?? base.transcript ?? '').trim()
  const system = buildSystemPrompt(ctx, today, nowClock) + buildRefinePrompt(base, transcript, ctx)
  const instructionText = instruction?.trim() ?? ''
  const ask = instructionText
    ? `用户的修改意见：「${instructionText}」\n请按这条意见调整当前表单。`
    : '用户没有补充意见，请按当前表单重排一版（让它更像一条完整的任务）。'
  // 图片跟在文字后面一起发：模型能“看到”附件里的图，再结合意见改表单
  const parts: ContentPart[] = [{ type: 'text', text: ask }]
  for (const img of ctx.images ?? []) parts.push({ type: 'image_url', image_url: { url: img.dataUrl } })
  // 带图时给更长的超时：下载 + 视觉理解 + 生成都比纯文字慢
  const { intent } = await runIntent(
    creds,
    system,
    parts,
    ctx.images?.length ? 60_000 : 45_000,
    stats,
    '改改',
  )
  return finalizeDraft(intent, { ...ctx, base, today, nowClock, transcript })
}
