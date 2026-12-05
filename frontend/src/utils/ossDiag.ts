import { useAuthStore } from '@/stores/auth'
import { useUiStore, type OssErrorInfo } from '@/stores/ui'
import { describeOssError, type OssProbeResult } from '@/utils/oss'
import type { CredFields } from '@/types'

/**
 * 根据客户端探测结果生成一个用户可读的中文提示。
 * 已知错误码映射为固定文案，其余情况亮出真实 code/status/message，方便用户直接核对。
 */
export function hintFromProbe(probe: OssProbeResult): string {
  if (probe.ok) return 'OSS 连接正常'
  const code = String(probe.code ?? '')
  const detail = [
    probe.code ? `code=${probe.code}` : '',
    probe.status ? `HTTP ${probe.status}` : '',
    probe.message || '',
  ]
    .filter(Boolean)
    .join(' / ')
  // 网络层失败：浏览器同源策略拦截（Bucket 未配置 CORS）或真正连不上
  if (probe.network) {
    return `无法连接 OSS 存储服务：网络不可达，或被浏览器跨域拦截（常见原因是 Bucket 未配置 CORS，需允许当前网页域名）${detail ? `（${detail}）` : ''}`
  }
  switch (code) {
    case 'NoSuchBucket':
      return `OSS Bucket 不存在（可能已被删除或 Bucket 名称错误）。${detail}`
    case 'InvalidAccessKeyId':
    case 'SecurityTokenExpired':
      return `OSS AccessKey 无效或已过期。${detail}`
    case 'SignatureDoesNotMatch':
      return `OSS 签名校验失败，通常是 SecretKey 错误或本机时间不准。${detail}`
    case 'AccessDenied':
      return `OSS 访问被拒绝，请检查 RAM 策略是否授权本账号路径。${detail}`
    case 'SecondLevelDomainForbidden':
      return `OSS Bucket 访问样式被拒绝：该厂商要求虚拟主机样式（bucket.endpoint），请检查 endpoint 是否为厂商 S3 兼容域名。${detail}`
    default:
      return `OSS 请求失败：${detail}`
  }
}

function baseInfo(creds: CredFields | null, fallback: string): OssErrorInfo {
  return {
    title: 'OSS 加载失败',
    hint: fallback,
    code: null,
    status: null,
    message: null,
    request_id: null,
    bucket: creds?.bucket ?? '',
    endpoint: creds?.endpoint ?? '',
  }
}

/** 前端 OSS 操作失败时调用：直接展示本地解析出的错误信息（不再把凭证交给后端探测）。 */
export async function enrichOssError(e: unknown, fallback = describeOssError(e)): Promise<string> {
  const auth = useAuthStore()
  const ui = useUiStore()
  const creds = auth.creds
  const rest = (e ?? {}) as { code?: string | number; status?: number; message?: string }
  ui.showOssError({
    ...baseInfo(creds, fallback),
    code: rest.code != null ? String(rest.code) : null,
    status: rest.status ?? null,
    message: rest.message ?? null,
  })
  return fallback
}
