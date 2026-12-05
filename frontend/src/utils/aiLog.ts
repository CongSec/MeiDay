/**
 * AI 调用日志的「拼装层」——纯函数，不依赖 Vue / pinia / 网络，便于单测。
 *
 * 隐私红线：日志详情里【绝不】写入任务名或描述原文。任务名与描述是用户加密存在
 * 自己 OSS 里的私密数据，而审计日志是服务端明文落库；所以这里只记「规模」与「用量」：
 * 描述多少字、图片多少张、模型名、服务地址域名、耗时、token 用量、请求次数、结果。
 */

import { formatAiUsage, type AiTitleError, type AiUsage } from './aiTitle'

/** 日志详情上限：后端 ClientLogRequest.detail 截断到 500 字符，这里留余量 */
export const AI_LOG_DETAIL_MAX = 480

/** 一次 AI 起名的日志素材（不含任何任务内容原文） */
export interface AiNamingLogInfo {
  model: string
  /** 服务地址的域名部分（不写完整 URL，避免日志里出现多余敏感串） */
  host: string
  /** 本轮所有请求耗时之和（不含重试等待时间） */
  elapsedMs: number
  usage: AiUsage | null
  /** 实际发出的 HTTP 请求次数 */
  calls: number
  /** 外层重试轮数（1 = 一次就成） */
  attempts: number
  descriptionChars: number
  imageCount: number
  /** 结果描述，如「已命名（8 字）」/「失败：请求超时」 */
  outcome: string
}

/** 拼出「AI 起名」日志的详情文本。 */
export function buildAiNamingLogDetail(info: AiNamingLogInfo): string {
  const material: string[] = []
  if (info.descriptionChars) material.push(`描述 ${info.descriptionChars} 字`)
  if (info.imageCount) material.push(`图片 ${info.imageCount} 张`)
  const seconds = info.elapsedMs > 0 ? `${(info.elapsedMs / 1000).toFixed(1)}s` : '-'
  return [
    `模型：${info.model}`,
    `地址：${info.host}`,
    `耗时 ${seconds}`,
    `tokens：${formatAiUsage(info.usage)}`,
    `请求 ${info.calls} 次 / 尝试 ${info.attempts} 轮`,
    `素材：${material.join(' + ') || '无'}`,
    `结果：${info.outcome}`,
  ].join('｜')
}

/** 从服务地址里取域名（用于日志展示；地址异常时给个保守占位） */
export function hostOf(baseUrl: string | undefined, fallbackBaseUrl: string): string {
  const raw = (baseUrl ?? '').trim() || fallbackBaseUrl
  try {
    return new URL(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(raw) ? raw : `https://${raw}`).host
  } catch {
    return '地址异常'
  }
}

/** 失败原因转成日志里可读的短语 */
export function kindLabel(kind: AiTitleError['kind'] | undefined): string {
  switch (kind) {
    case 'auth':
      return 'Key 无效或无权限'
    case 'model':
      return '模型不支持这类输入'
    case 'network':
      return '网络不可达或被跨域拦截'
    case 'timeout':
      return '请求超时'
    default:
      return '模型/服务端错误'
  }
}

/** 拼出「AI 测试连接」日志的详情文本（设置页点测试按钮时写）。 */
export function buildAiTestLogDetail(info: {
  model: string
  elapsedMs: number
  usage: AiUsage | null
  ok: boolean
  reason?: string
}): string {
  const seconds = info.elapsedMs > 0 ? `${(info.elapsedMs / 1000).toFixed(1)}s` : '-'
  const parts = [
    `模型：${info.model}`,
    `耗时 ${seconds}`,
    `tokens：${formatAiUsage(info.usage)}`,
    `结果：${info.ok ? '连接成功' : '失败'}`,
  ]
  if (!info.ok && info.reason) parts.push(`原因：${info.reason}`)
  return parts.join('｜')
}
