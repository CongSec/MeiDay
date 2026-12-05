import { useAuthStore } from '@/stores/auth'
import { useUiStore, type OssErrorInfo } from '@/stores/ui'
import { describeOssError } from '@/utils/oss'
import type { CredFields } from '@/types'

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
