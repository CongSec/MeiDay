/**
 * 语音识别的「服务商适配层」。
 *
 * 各家语音接口看起来五花八门，其实只有三种请求形状：
 *  1) deepseek：POST {base}/v1/tools/asr，multipart 里塞一个 file 字段（没有模型参数）
 *  2) dashscope：POST {base}/chat/completions，消息内容里放 input_audio 的 base64 Data URI（百炼 qwen3-asr-flash）
 *  3) openai  ：POST {base}/audio/transcriptions，multipart 里塞 file + model
 *     —— OpenAI、硅基流动 SenseVoice、自建 vLLM 跑的 GLM-ASR、经网关转换的 MiniMax 都归这一类。
 *
 * 所以这里不绑定任何一家：地址不认识时按 openai 形状发（事实标准），
 * 设置页也可以手动指定服务商，避免地址是自建网关时判错。
 */

import type { AsrProvider, AsrShape, CredFields } from '@/types'
import { DEFAULT_AI_BASE_URL } from './aiTitle'

/** 解析完成的识别配置 */
export interface AsrConfig {
  /** 请求形状 */
  shape: AsrShape
  /** 完整接口地址（已拼好路径） */
  endpoint: string
  /** 模型名（deepseek 形状不用模型，为空串） */
  model: string
  /** 使用的 Key */
  key: string
  /** 展示用：给日志/提示看的服务商名 */
  label: string
}

/** 识别失败分类：上层据此给人话提示 */
export class AsrError extends Error {
  constructor(
    message: string,
    readonly kind: 'config' | 'auth' | 'network' | 'timeout' | 'format' | 'server' | 'empty',
    readonly httpStatus?: number,
  ) {
    super(message)
    this.name = 'AsrError'
  }
}

/** 去掉末尾斜杠 */
function trimSlash(url: string): string {
  return url.trim().replace(/\/+$/, '')
}

/** 从完整地址里取出 origin（用于把 "https://api.deepseek.com/v1" 归一成 origin） */
function originOf(url: string): string {
  try {
    const u = new URL(url)
    return `${u.protocol}//${u.host}`
  } catch {
    return ''
  }
}

/** 未填语音地址时，按 AI 地址推导一个默认值 */
export function defaultAsrBase(creds: CredFields): string {
  return trimSlash((creds.aiBaseUrl ?? '').trim() || DEFAULT_AI_BASE_URL)
}

/** 按服务商 + 地址判断请求形状；auto 时按主机名猜，猜不出来按 openai */
export function resolveAsrShape(creds: CredFields): AsrShape {
  const explicit = ((creds.asrProvider ?? '').trim() || 'auto') as AsrProvider
  if (explicit === 'deepseek' || explicit === 'dashscope' || explicit === 'openai') return explicit
  const probe = (((creds.asrUrl ?? '').trim() || (creds.aiBaseUrl ?? '').trim()) || DEFAULT_AI_BASE_URL).toLowerCase()
  if (probe.includes('api.deepseek.com')) return 'deepseek'
  if (probe.includes('dashscope') || probe.includes('aliyuncs.com') || probe.includes('qwencloud')) return 'dashscope'
  return 'openai'
}

/** 主机名 → 该形状下的默认模型（只对少数常见平台内置；其余留空，由用户填） */
function defaultAsrModel(shape: AsrShape, endpoint: string): string {
  if (shape === 'deepseek') return ''
  if (shape === 'dashscope') return 'qwen3-asr-flash'
  const host = endpoint.toLowerCase()
  if (host.includes('api.openai.com')) return 'whisper-1'
  if (host.includes('api.siliconflow.cn') || host.includes('api.siliconflow.com')) {
    return 'FunAudioLLM/SenseVoiceSmall'
  }
  return ''
}

/** 把用户填的地址/推导出的基础地址，拼成该形状的完整接口地址。
 *  已经填成完整接口地址（…/tools/asr、…/chat/completions、…/audio/transcriptions）时原样使用。 */
export function asrEndpointOf(shape: AsrShape, rawInput: string): string {
  const raw = trimSlash(rawInput)
  if (!raw) return ''
  const lower = raw.toLowerCase()
  if (lower.endsWith('/tools/asr')) return raw
  if (lower.endsWith('/chat/completions')) return shape === 'dashscope' ? raw : raw
  if (lower.endsWith('/audio/transcriptions')) return shape === 'openai' ? raw : raw
  if (shape === 'deepseek') {
    // 用户可能填 https://api.deepseek.com 或 .../v1，统一收敛到 /v1/tools/asr
    if (lower.includes('/v1')) return `${raw}/tools/asr`
    const origin = originOf(raw)
    return origin ? `${origin}/v1/tools/asr` : `${raw}/v1/tools/asr`
  }
  if (shape === 'dashscope') {
    // 百炼的对话地址：兼容模式基址 + /chat/completions
    if (lower.endsWith('/compatible-mode/v1')) return `${raw}/chat/completions`
    return `${raw}/chat/completions`
  }
  // openai 形状：基址 + /audio/transcriptions
  return `${raw}/audio/transcriptions`
}

/** 服务商展示名 */
function labelOf(shape: AsrShape): string {
  if (shape === 'deepseek') return 'DeepSeek 语音识别'
  if (shape === 'dashscope') return '阿里百炼语音识别'
  return 'OpenAI 兼容语音识别'
}

/** 汇总当前凭证下的语音识别配置 */
export function resolveAsrConfig(creds: CredFields): AsrConfig {
  const shape = resolveAsrShape(creds)
  const rawUrl = (creds.asrUrl ?? '').trim() || defaultAsrBase(creds)
  const endpoint = asrEndpointOf(shape, rawUrl)
  const model = (creds.asrModel ?? '').trim() || defaultAsrModel(shape, endpoint)
  const key = ((creds.asrKey ?? '').trim() || (creds.aiKey ?? '').trim())
  return { shape, endpoint, model, key, label: labelOf(shape) }
}

/** 配置是否可用（地址要有、Key 要有；openai 形状还要求有模型，否则服务端会 400） */
export function asrConfigProblem(cfg: AsrConfig): string | null {
  if (!cfg.endpoint) return '还没有填语音识别地址'
  if (!/^https?:\/\//i.test(cfg.endpoint)) return '语音识别地址必须以 http:// 或 https:// 开头'
  if (!cfg.key) return '还没有填语音识别 Key（也没填 AI Key 可复用）'
  if (cfg.shape === 'openai' && !cfg.model) return 'OpenAI 兼容的语音接口需要填模型名（如 whisper-1、FunAudioLLM/SenseVoiceSmall）'
  return null
}

/** 把接口返回的文本字段抠出来（三种形状的返回结构不同） */
function extractText(json: unknown): string {
  if (!json || typeof json !== 'object') return ''
  const j = json as {
    text?: unknown
    output?: { text?: unknown }
    choices?: { message?: { content?: unknown } }[]
  }
  if (typeof j.text === 'string') return j.text
  if (typeof j.output?.text === 'string') return j.output.text
  const content = j.choices?.[0]?.message?.content
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    // 百炼兼容模式可能把内容拆成多段
    return content
      .map((p) => (typeof p === 'string' ? p : ((p as { text?: string })?.text ?? '')))
      .join('')
  }
  return ''
}

/** 组装请求体：三种形状各自拼 */
function buildRequest(cfg: AsrConfig, audio: { blob: Blob; base64: string; filename: string }): {
  body: BodyInit
  headers: Record<string, string>
} {
  const headers: Record<string, string> = { Authorization: `Bearer ${cfg.key}` }
  if (cfg.shape === 'openai' || cfg.shape === 'deepseek') {
    const form = new FormData()
    // 服务商靠扩展名判断格式，文件名固定带 .wav
    form.append('file', audio.blob, audio.filename)
    if (cfg.shape === 'openai' && cfg.model) form.append('model', cfg.model)
    // 不手动设 Content-Type：浏览器要自己带 multipart 的 boundary
    return { body: form, headers }
  }
  // dashscope：走对话接口，音频以 Data URI 塞进消息内容
  headers['Content-Type'] = 'application/json'
  const body = JSON.stringify({
    model: cfg.model,
    messages: [
      {
        role: 'user',
        content: [
          {
            type: 'input_audio',
            input_audio: { data: `data:audio/wav;base64,${audio.base64}` },
          },
        ],
      },
    ],
    stream: false,
    asr_options: { enable_itn: false },
  })
  return { body, headers }
}

/** 把 HTTP 失败翻译成人话；尽量带上“下一步该做什么” */
function httpErrorToAsrError(status: number, body: string, cfg: AsrConfig): AsrError {
  const snippet = body.slice(0, 200).replace(/\s+/g, ' ').trim()
  if (status === 401 || status === 403) {
    return new AsrError(`语音识别拒绝了请求（${status}）：Key 无效或没有该模型的权限`, 'auth', status)
  }
  if (status === 404) {
    return new AsrError(
      `语音识别地址不存在（404）：当前按「${cfg.label}」的地址格式拼成了 ${cfg.endpoint}，请在设置页检查地址该填基址还是完整接口地址`,
      'config',
      status,
    )
  }
  if (status === 413) {
    return new AsrError('录音文件太大（413）：说得太长或采样率过高，换短一点再试', 'format', status)
  }
  if (status === 429) {
    return new AsrError('语音识别请求太频繁（429）：等几秒再试', 'server', status)
  }
  if (status === 400) {
    return new AsrError(
      `语音识别不接受这段音频或参数（400）：${snippet || '检查模型名与音频格式'}`,
      'format',
      status,
    )
  }
  if (status === 504 || status === 408) {
    return new AsrError(`语音识别超时（${status}）：网络慢或音频太长，稍后重试`, 'timeout', status)
  }
  return new AsrError(`语音识别服务出错（${status}）：${snippet || '稍后重试'}`, 'server', status)
}

/** 单次识别请求的超时：整段音频上传 + 转写，给足 45 秒 */
const ASR_TIMEOUT_MS = 45_000

/** 把一段 WAV 转成文字；失败抛 AsrError */
export async function transcribeWithConfig(
  cfg: AsrConfig,
  audio: { blob: Blob; base64: string; filename: string },
): Promise<{ text: string; elapsedMs: number }> {
  const problem = asrConfigProblem(cfg)
  if (problem) throw new AsrError(problem, 'config')

  const startedAt = Date.now()
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), ASR_TIMEOUT_MS)
  const { body, headers } = buildRequest(cfg, audio)
  let res: Response
  try {
    res = await fetch(cfg.endpoint, { method: 'POST', headers, body, signal: controller.signal })
  } catch (e) {
    if ((e as Error)?.name === 'AbortError') {
      throw new AsrError('语音识别超时了，网络可能不稳，再试一次', 'timeout')
    }
    throw new AsrError(
      '连不上语音识别服务：可能是网络不通，或该平台不允许网页直连（可换成允许跨域的服务商）',
      'network',
    )
  } finally {
    clearTimeout(timer)
  }

  if (!res.ok) {
    const text = await res.text().catch(() => '')
    throw httpErrorToAsrError(res.status, text, cfg)
  }
  const json = (await res.json().catch(() => null)) as unknown
  const text = extractText(json).trim()
  if (!text) throw new AsrError('没听清（识别结果为空），再说一遍吧', 'empty')
  return { text, elapsedMs: Date.now() - startedAt }
}
