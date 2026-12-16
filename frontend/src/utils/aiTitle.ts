/**
 * AI 自动起名 —— 与大模型打交道的这一层（只负责「发请求、拿回一个短名字」）。
 *
 * 设计约束（与项目整体的隐私模型一致）：
 *  - API Key 只存在于浏览器内存与本机加密凭证里，请求由浏览器直连大模型服务，
 *    不经过本项目后端；后端既看不到 Key，也看不到任务名与描述的明文。
 *  - 接口按 OpenAI 兼容格式（/chat/completions），地址与模型名都可在设置里改，
 *    默认预填阿里通义千问的兼容地址与一个能看图的模型，换平台只需改两个字段。
 *  - 纯图片任务会把图片压缩后以 base64 data URL 发给「支持图片输入」的模型；
 *    模型不支持图片时该请求会失败，由上层按「保留占位名」处理，不做二次猜测。
 */

import type { CredFields } from '@/types'

/** 内置默认服务地址：阿里通义千问的 OpenAI 兼容入口（可被设置页覆盖） */
export const DEFAULT_AI_BASE_URL = 'https://dashscope.aliyuncs.com/compatible-mode/v1'
/** 内置默认模型：能看图，也能只读文字（qwen-vl 系列支持两种输入） */
export const DEFAULT_AI_MODEL = 'qwen-vl-max'

/** 单次请求超时（毫秒）：超时视同失败，交给上层自动重试 */
const REQUEST_TIMEOUT_MS = 25000
/** 描述最多发给模型的字符数：用户的描述可能很长，截断既控成本也避免超长请求被拒 */
const MAX_DESC_CHARS = 1500
/** 图片压缩：长边上限与 JPEG 质量（先压再发，能省掉一多半流量与费用） */
const IMAGE_MAX_EDGE = 1024
const IMAGE_QUALITY = 0.7
/** 图片张数硬上限：再多也不发（请求体积会先被打爆，属于保护性截断，不是业务限制） */
const MAX_IMAGES = 20
/** 生成结果的字符上限：与提示词的「不超过 12 个汉字」对齐 */
export const AI_TITLE_MAX_CHARS = 12

/** 一次（或多次）AI 调用的 token 用量。字段含义与各家 OpenAI 兼容接口一致：
 *  - prompt：输入（系统提示 + 你的描述/图片）消耗的 token；
 *  - completion：输出（思考过程 + 名字正文）消耗的 token；
 *  - reasoning：其中「思考过程」占用的部分，思考型模型会单独返回；
 *  - total：合计（部分平台直接给总数，没给时按输入 + 输出求和）。 */
export interface AiUsage {
  promptTokens: number
  completionTokens: number
  totalTokens: number
  reasoningTokens?: number
}

/** 把接口返回的 usage 解析成统一结构；没带 usage（部分兼容实现不带）时返回 null */
function parseUsage(raw: unknown): AiUsage | null {
  if (!raw || typeof raw !== 'object') return null
  const u = raw as {
    prompt_tokens?: number
    completion_tokens?: number
    total_tokens?: number
    completion_tokens_details?: { reasoning_tokens?: number }
  }
  const promptTokens = Number(u.prompt_tokens ?? 0) || 0
  const completionTokens = Number(u.completion_tokens ?? 0) || 0
  const totalTokens = Number(u.total_tokens ?? promptTokens + completionTokens) || 0
  const reasoning = u.completion_tokens_details?.reasoning_tokens
  // 三个数全为 0 且没有 reasoning：视为「这个平台没返回用量」，不要伪造 0 消耗
  if (!promptTokens && !completionTokens && !totalTokens && !reasoning) return null
  return {
    promptTokens,
    completionTokens,
    totalTokens,
    reasoningTokens: typeof reasoning === 'number' ? reasoning : undefined,
  }
}

/** 两次调用（首轮 + 加大预算重试）的用量相加，用于日志里报「这一轮一共花了多少」 */
export function mergeAiUsage(a: AiUsage | null, b: AiUsage | null): AiUsage | null {
  if (!a) return b
  if (!b) return a
  return {
    promptTokens: a.promptTokens + b.promptTokens,
    completionTokens: a.completionTokens + b.completionTokens,
    totalTokens: a.totalTokens + b.totalTokens,
    reasoningTokens:
      a.reasoningTokens === undefined && b.reasoningTokens === undefined
        ? undefined
        : (a.reasoningTokens ?? 0) + (b.reasoningTokens ?? 0),
  }
}

/** 把用量格式化成日志里的一小段（如「输入 374 / 输出 128（思考 96）/ 合计 502」） */
export function formatAiUsage(usage: AiUsage | null): string {
  if (!usage) return '输入 - / 输出 - / 合计 -（接口未返回用量）'
  const reasoning = usage.reasoningTokens ? `（思考 ${usage.reasoningTokens}）` : ''
  return `输入 ${usage.promptTokens} / 输出 ${usage.completionTokens}${reasoning}/ 合计 ${usage.totalTokens}`
}

/** 输出 token 预算（首轮）。
 *
 * 为什么不能给小值：现在主流模型里有一批「会先思考再回答」的型号（如 DeepSeek 的
 * deepseek-flash / 各家的 reasoning 系列），它们先把预算花在看不见的思考字段上，
 * 预算给小了就会出现「思考把额度吃光 → 正文是空串 → finish_reason=length」。
 * 这个值只是上限、不是扣费额度：模型答完就停，不会因为上限高就多花钱。 */
const DEFAULT_MAX_TOKENS = 1024
/** 首轮被思考过程吃光时，用更大的预算重来一次（只在拿不到正文时才发生） */
const ESCALATED_MAX_TOKENS = 3072
/** 「测试连接」用的预算：同样要留够思考空间，否则思考型模型会返回空正文被误判 */
const TEST_MAX_TOKENS = 512

/** 起名失败原因分类：上层据此决定「是否值得重试」与提示文案 */
export class AiTitleError extends Error {
  /** 失败前已经花掉的用量（有些失败是「模型答了但内容不可用」，此时 token 已经产生，必须记进日志） */
  usage?: AiUsage | null
  /** 本次失败请求的耗时（毫秒） */
  elapsedMs?: number
  /** HTTP 状态码（网络层就失败时没有） */
  httpStatus?: number

  constructor(
    message: string,
    /** network=网络/跨域不可达；auth=Key 无效；model=模型不支持该输入；server=服务端错误；timeout=超时 */
    readonly kind: 'network' | 'auth' | 'model' | 'server' | 'timeout',
  ) {
    super(message)
    this.name = 'AiTitleError'
  }
}

/** 判断 AI 起名是否「配置齐全」：Key 是唯一必须项，地址与模型缺失时回落到内置默认 */
export function isAiConfigured(creds: CredFields | null | undefined): boolean {
  return !!creds && !!(creds.aiKey ?? '').trim()
}

/** 取实际使用的服务地址（末尾斜杠统一去掉，避免拼出 //chat/completions） */
export function aiBaseUrl(creds: CredFields): string {
  return ((creds.aiBaseUrl ?? '').trim() || DEFAULT_AI_BASE_URL).replace(/\/+$/, '')
}

/** 取实际使用的模型名 */
export function aiModelName(creds: CredFields): string {
  return (creds.aiModel ?? '').trim() || DEFAULT_AI_MODEL
}

/** 提示词：要求模型只吐一个短名字，不解释、不引号、不带日期与项目名 */
const SYSTEM_PROMPT =
  '你是任务短名生成器。用户会给一段任务描述或若干图片，请为这条任务起一个中文短名。' +
  '硬性要求：' +
  '1) 只输出名字本身，不要任何解释、不要引号、不要句号、不要「任务名：」等前缀；' +
  '2) 6~10 个汉字，最多 12 个；' +
  '3) 用名词或动宾短语概括「我要做的这件事」，不是替别人派活；' +
  '4) 描述里出现的人名（如小王、张三）只是对话参与者，除非整条任务就是关于这个人，否则不要写进名字；' +
  '5) 抓主线动作与目的，不被顺序里的次要插曲带偏；若有多步，取最终目的或最核心交付；' +
  '6) 不要包含日期、时间、金额、项目代号，也不要出现「任务」「待办」「内容」「图片」「安排」这类空泛词；' +
  '7) 聊天记录按说话人意图理解：别人说的话不是我的待办，我接下来要做的事才是；' +
  '8) 以我的角色代入，在图片或任务描述中找出我接下来要去做的事情。' +
  '示例：「今天弄完这个项目之后先去一楼吃饭，吃完饭就开始买化妆水」→「做完项目后吃饭,买化妆水」；' +
  '「把季度报表发给李总，再约下周评审」→「发报表并约评审」；' +
  '「小王说下午要交设计稿」→「交设计稿」；' +
  '「周六晚b站直播公告：需要简历修改，提前发我打码后的简历，可连麦聊。」→「看直播修改简历」。'

/** 清洗模型输出：去掉引号/书名号/句末标点/「任务名：」这类前缀，再按字数截断。
 *
 * 注意剥壳必须「反复剥到稳定」：模型常吐 `「催样品照片」。` 这种紧贴的末尾
 * 「引号 + 句号」组合，先剥引号时会因为句号还在末尾而剥不掉，先剥句号又会留下引号。 */
export function cleanAiTitle(raw: string): string {
  let text = (raw ?? '').trim()
  // 只取第一行：模型偶尔会多吐一行解释
  text = text.split(/\r?\n/)[0] ?? ''
  // 去掉常见前缀（“任务名：/名称：/标题：”）
  text = text.replace(/^(任务名|任务名称|名称|标题|短名|名字)\s*[：:]\s*/i, '')
  // 两端反复剥掉「引号/书名号/星号/句末标点/空白」，直到不再变化（最多 3 轮足够）
  const LEAD = /^[\s"'“”‘’「」『』《》*。．.，,、；;！!？?~～]+/
  const TAIL = /[\s"'“”‘’「」『』《》*。．.，,、；;！!？?~～]+$/
  for (let i = 0; i < 3; i += 1) {
    const before = text
    text = text.replace(LEAD, '').replace(TAIL, '').trim()
    if (text === before) break
  }
  return text.slice(0, AI_TITLE_MAX_CHARS)
}

/** 图片 → 压缩后的 JPEG data URL；无法解码的格式（如 HEIC）返回 null，由调用方跳过 */
export async function compressImageForAi(blob: Blob): Promise<string | null> {
  try {
    const bitmap = await createImageBitmap(blob)
    const maxEdge = Math.max(bitmap.width, bitmap.height) || 1
    const scale = Math.min(1, IMAGE_MAX_EDGE / maxEdge)
    const width = Math.max(1, Math.round(bitmap.width * scale))
    const height = Math.max(1, Math.round(bitmap.height * scale))
    const canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    const ctx = canvas.getContext('2d')
    if (!ctx) {
      bitmap.close?.()
      return null
    }
    ctx.drawImage(bitmap, 0, 0, width, height)
    bitmap.close?.()
    return canvas.toDataURL('image/jpeg', IMAGE_QUALITY)
  } catch {
    return null
  }
}

/** 起名素材：文字描述与已压缩好的图片 data URL（两者都空时调用方应直接放弃） */
export interface AiTitleInput {
  description: string
  imageDataUrls: string[]
}

/** 请求体里的一条消息内容（OpenAI 兼容格式，支持纯文本与多段图文） */
export type ContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } }

/** 一次 chat 调用的结果：正文、思考内容、结束原因、用量、耗时 */
interface ChatResult {
  /** 正式回答内容（模型真正"说"的那部分，起名只用它） */
  text: string
  /** 思考过程（部分型号会先思考再回答，这段不计入正文） */
  reasoning: string
  /** 结束原因：length=被输出上限截断，stop=正常说完了 */
  finishReason: string
  /** 本次调用的 token 用量（接口没返回时为 null） */
  usage: AiUsage | null
  /** 本次调用耗时（毫秒，含网络往返与模型生成） */
  elapsedMs: number
}

/** 对外暴露的对话结果别名（语音解析/改改复用同一套结构，避免重复定义） */
export type AiChatResult = ChatResult

/** 拼出完整的对话接口地址；用户把整段地址（…/chat/completions）直接粘进来时不再重复拼接 */
function chatEndpoint(creds: CredFields): string {
  const base = aiBaseUrl(creds)
  return /\/chat\/completions$/i.test(base) ? base : `${base}/chat/completions`
}

/** 调一次对话接口，返回结构化结果；失败时抛 AiTitleError（错误里带上已耗时与已产生的用量） */
async function chatCompletion(
  creds: CredFields,
  parts: ContentPart[],
  opts?: {
    maxTokens?: number
    timeoutMs?: number
    /** 覆盖系统提示词（语音解析/改改用各自的提示词） */
    system?: string
    /** 覆盖模型名（留空用设置里的 AI 模型） */
    model?: string
    /** 采样温度（结构化输出用低温度，减少跑偏） */
    temperature?: number
  },
): Promise<ChatResult> {
  const url = chatEndpoint(creds)
  const startedAt = Date.now()
  /** 统一构造失败：把已经花掉的时间/状态码挂到错误上，方便上层写日志 */
  const fail = (message: string, kind: AiTitleError['kind'], httpStatus?: number) => {
    const err = new AiTitleError(message, kind)
    err.elapsedMs = Date.now() - startedAt
    if (httpStatus) err.httpStatus = httpStatus
    return err
  }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), opts?.timeoutMs ?? REQUEST_TIMEOUT_MS)
  let res: Response
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${(creds.aiKey ?? '').trim()}`,
      },
      body: JSON.stringify({
        model: (opts?.model ?? '').trim() || aiModelName(creds),
        messages: [
          { role: 'system', content: opts?.system ?? SYSTEM_PROMPT },
          { role: 'user', content: parts },
        ],
        temperature: opts?.temperature ?? 0.3,
        max_tokens: opts?.maxTokens ?? DEFAULT_MAX_TOKENS,
        stream: false,
      }),
      signal: controller.signal,
    })
  } catch (e) {
    if ((e as Error)?.name === 'AbortError') {
      throw fail('AI 请求超时', 'timeout')
    }
    // 浏览器跨域被拦、DNS/网络不可达都会落到这里：提示里带上排查方向，而不是干巴巴的「failed to fetch」
    throw fail(
      '无法连接 AI 服务（可能是网络不通或该平台不允许网页直连，可在设置页点「测试连接」排查）',
      'network',
    )
  } finally {
    clearTimeout(timer)
  }

  if (!res.ok) {
    const body = await res.text().catch(() => '')
    if (res.status === 401 || res.status === 403) {
      throw fail(`AI 拒绝访问（${res.status}），请检查 API Key 是否正确`, 'auth', res.status)
    }
    if (res.status === 400) {
      // 模型不支持图片输入、请求格式不对都会返回 400：文案里点明这一点，用户才知道该换模型
      throw fail(
        `AI 请求被拒绝（400）：可能是当前模型不支持图片输入，或请求格式有误。详情：${body.slice(0, 200)}`,
        'model',
        res.status,
      )
    }
    throw fail(`AI 服务错误（${res.status}）：${body.slice(0, 200)}`, 'server', res.status)
  }

  const data = (await res.json().catch(() => null)) as
    | {
        choices?: {
          message?: { content?: string | { type?: string; text?: string }[]; reasoning_content?: string }
          finish_reason?: string
        }[]
        usage?: unknown
      }
    | null
  const message = data?.choices?.[0]?.message
  const finishReason = data?.choices?.[0]?.finish_reason ?? ''
  const reasoning = typeof message?.reasoning_content === 'string' ? message.reasoning_content : ''
  let text = ''
  if (typeof message?.content === 'string') text = message.content
  else if (Array.isArray(message?.content)) {
    // 少数兼容实现把内容拆成多段（text 片段拼接）
    text = message.content
      .map((p) => (typeof p === 'string' ? p : (p?.text ?? '')))
      .join('')
  }
  return {
    text: text.trim(),
    reasoning: reasoning.trim(),
    finishReason,
    usage: parseUsage(data?.usage),
    elapsedMs: Date.now() - startedAt,
  }
}

/** 起名结果：名字 + 这次一共发了几个请求、花了多少 token / 时间（供日志使用） */
export interface AiTitleOutcome {
  title: string
  usage: AiUsage | null
  /** 这一轮从开始到拿到结果的总耗时（可能包含「首轮空正文 → 加大预算再来一次」两次请求） */
  elapsedMs: number
  /** 实际发出的 HTTP 请求次数（1=一次成功；2=加大预算后成功） */
  calls: number
  /** 最后一次请求的结束原因（length 表示被输出上限截断） */
  finishReason: string
}

/** 用描述 + 图片生成一个任务名；素材全空时返回空名字（调用方据此不建名）。
 *
 *  失败时抛 AiTitleError，并把「已经花掉的 token / 耗时」挂在错误对象上——
 *  因为失败也可能已经真实计费（例如模型思考完却吐了空正文）。
 *
 *  opts.system 可覆盖系统提示词：语音新建要的是「能短就短」的短名（「吃饭」两个字就够），
 *  而列表里的自动起名沿用默认那份「6~10 个汉字」的提示词，两边互不影响。 */
export async function generateTaskTitle(
  creds: CredFields,
  input: AiTitleInput,
  opts?: { system?: string },
): Promise<AiTitleOutcome> {
  const description = (input.description ?? '').trim().slice(0, MAX_DESC_CHARS)
  const images = input.imageDataUrls.slice(0, MAX_IMAGES)
  if (!description && !images.length) {
    return { title: '', usage: null, elapsedMs: 0, calls: 0, finishReason: '' }
  }
  if (!isAiConfigured(creds)) throw new AiTitleError('未配置 AI Key', 'auth')

  const startedAt = Date.now()
  let calls = 0
  let usage: AiUsage | null = null

  const parts: ContentPart[] = []
  if (description) {
    parts.push({
      type: 'text',
      text: `任务内容如下（用户没有填任务名）：\n"""\n${description}\n"""\n请为这条任务起一个短名，只输出名字。`,
    })
  } else {
    parts.push({
      type: 'text',
      text: '这条任务没有任何文字，只有下面这些图片。请先理解图片内容，再为这条任务起一个短名，只输出名字。',
    })
  }
  for (const url of images) parts.push({ type: 'image_url', image_url: { url } })

  // 超时随图片数量放宽：多图 + 思考型模型的服务端处理时间会明显变长，
  // 固定 25 秒会把「本来能成功、只是慢一点」的请求误判成超时，表现成「永远没名字」。
  const timeoutMs = Math.min(
    REQUEST_TIMEOUT_MS + images.length * 3000,
    REQUEST_TIMEOUT_MS * 2 + 10000,
  )

  // 记录单次调用的用量，并在出错时把「已花掉的部分」合并进异常，保证日志不丢账
  const runOnce = async (maxTokens: number): Promise<ChatResult> => {
    try {
      const result = await chatCompletion(creds, parts, { maxTokens, timeoutMs, system: opts?.system })
      calls += 1
      usage = mergeAiUsage(usage, result.usage)
      return result
    } catch (e) {
      const err = e as AiTitleError
      if (err && typeof err === 'object') {
        // 已花掉的用量 + 从本轮开始到现在的总耗时，一起挂到异常上（日志要记全账）
        err.usage = mergeAiUsage(usage, err.usage ?? null)
        err.elapsedMs = Date.now() - startedAt
      }
      throw err
    }
  }

  // 首轮用常规预算；如果模型是「先思考再回答」的那种、把预算全花在思考上导致正文为空，
  // 就用更大的预算再来一次（只在这种情况发生，正常一次就出结果）。
  let result = await runOnce(DEFAULT_MAX_TOKENS)
  let title = cleanAiTitle(result.text)
  if (!title) {
    result = await runOnce(ESCALATED_MAX_TOKENS)
    title = cleanAiTitle(result.text)
  }
  if (!title) {
    // 抛可重试错误：交给上层「2s/6s/15s 自动重试」，而不是静默放弃等下次补扫。
    // 同时把用量挂上去——空正文的请求是真实产生 token 的，日志必须记下这笔账。
    const err = new AiTitleError(
      `AI 没有给出可用名字：${
        result.reasoning
          ? '模型把输出预算都用在了思考过程（可换非思考型模型，或换一个更"听话"的型号）'
          : '模型返回了空内容'
      }（finish_reason=${result.finishReason || '未知'}）`,
      'server',
    )
    err.usage = usage
    err.elapsedMs = Date.now() - startedAt
    throw err
  }
  return {
    title,
    usage,
    elapsedMs: Date.now() - startedAt,
    calls,
    finishReason: result.finishReason,
  }
}

/** 兼容不同平台的「纯文本对话」入口：语音解析、AI 再改改都用它，
 *  免得再去复制一份请求拼装与错误分类逻辑。 */
export interface AiChatOptions {
  system?: string
  parts: ContentPart[]
  model?: string
  maxTokens?: number
  temperature?: number
  timeoutMs?: number
}

/** 发一次纯文本/多段内容的对话请求；失败抛 AiTitleError（上层按 kind 给出人话提示） */
export async function aiChat(creds: CredFields, opts: AiChatOptions): Promise<AiChatResult> {
  if (!isAiConfigured(creds)) throw new AiTitleError('未配置 AI Key', 'auth')
  return chatCompletion(creds, opts.parts, {
    maxTokens: opts.maxTokens,
    timeoutMs: opts.timeoutMs,
    system: opts.system,
    model: opts.model,
    temperature: opts.temperature,
  })
}

/** 「测试连接」的结果：ok + 展示文案 + 可供日志使用的用量信息 */
export interface AiTestResult {
  ok: boolean
  detail: string
  usage: AiUsage | null
  elapsedMs: number
  finishReason: string
}

/** 设置页「测试连接」：发一个极小的请求，验证地址/Key/模型三者是否可用。
 *  返回 { ok, detail }，detail 在失败时给出可排查的原因（前端直接展示）。
 *
 *  注意：测试请求也要给够输出预算——只会思考不管事的型号，用 8 个 token 测试
 *  会返回「正文为空」，那不是连接失败，而是预算被思考吃光了，所以这里单独提示。 */
export async function testAiConnection(creds: CredFields): Promise<AiTestResult> {
  if (!isAiConfigured(creds)) {
    return { ok: false, detail: '还没有填 API Key', usage: null, elapsedMs: 0, finishReason: '' }
  }
  const startedAt = Date.now()
  try {
    const result = await chatCompletion(
      creds,
      [{ type: 'text', text: '回复「OK」两个字母即可。' }],
      { maxTokens: TEST_MAX_TOKENS, timeoutMs: 20000 },
    )
    const text = (result.text || '').trim()
    const base = { usage: result.usage, elapsedMs: result.elapsedMs, finishReason: result.finishReason }
    if (!text) {
      return {
        ok: true,
        detail: `已连上模型「${aiModelName(creds)}」，但正文是空的（finish_reason=${result.finishReason || '未知'}）：多为思考型模型的输出预算被思考过程吃光，起名时会自动加大预算再试`,
        ...base,
      }
    }
    return {
      ok: true,
      detail: `连接成功，模型「${aiModelName(creds)}」返回：${text.slice(0, 40)}`,
      ...base,
    }
  } catch (e) {
    const err = e as AiTitleError
    return {
      ok: false,
      detail: err.message || '连接失败',
      usage: err.usage ?? null,
      elapsedMs: err.elapsedMs ?? Date.now() - startedAt,
      finishReason: '',
    }
  }
}
