/**
 * 附件 → 图片 data URL 的公共管线：AI 自动起名与「AI 再改改」共用一份。
 *
 * 为什么抽出来：两处都要「筛出图片附件 → 从 OSS 下载 → 压缩 → 发给模型」，
 * 参数（并发、超时、张数上限）必须一致，否则同一张图在两个功能里表现出不同结果。
 *
 * 约定：
 *  - 只处理 type 以 image/ 开头的附件；PDF/Word 等文档不读内容（由调用方只报文件名）；
 *  - 单张失败/超时直接跳过，绝不让一张坏图毁掉整次调用；
 *  - 返回顺序与附件顺序一致（提示词里要按「第 N 张《文件名》」对上号）。
 */

import type { AttachmentMeta, CredFields } from '@/types'
import { downloadAttachment } from './attachments'
import { compressImageForAi } from './aiTitle'

/** 单张图片下载的超时：OSS 偶发卡住时不能把整个调用拖死 */
const IMAGE_DOWNLOAD_TIMEOUT_MS = 15000
/** 同时下载/压缩的图片数量：串行太慢，并发太高又会挤占带宽 */
const IMAGE_CONCURRENCY = 4
/** 一次最多取多少张图（与请求侧上限一致，避免下载一堆最后被截掉） */
export const MAX_ATTACHMENT_IMAGES = 20

/** 一张可发给模型的图片：文件名（用于提示词里标注）+ 压缩后的 data URL */
export interface AttachmentImage {
  name: string
  dataUrl: string
}

/** 是否为图片附件（文档类一律返回 false） */
export function isImageAttachment(meta: AttachmentMeta): boolean {
  return (meta.type || '').startsWith('image/')
}

/** 给 Promise 套一个超时：超时按失败处理（用于 OSS 下载这类可能挂住的调用） */
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timeout')), ms)
    promise.then(
      (v) => {
        clearTimeout(timer)
        resolve(v)
      },
      (e) => {
        clearTimeout(timer)
        reject(e)
      },
    )
  })
}

/** 收集附件里的图片并压缩成 data URL；单张失败/超时直接跳过（返回顺序与附件顺序一致） */
export async function collectAttachmentImages(
  creds: CredFields,
  attachments: AttachmentMeta[] | undefined,
  limit = MAX_ATTACHMENT_IMAGES,
): Promise<AttachmentImage[]> {
  const images = (attachments ?? []).filter(isImageAttachment).slice(0, Math.max(0, limit))
  if (!images.length) return []
  // 按下标写回：并发完成顺序不定，靠下标保证「第 N 张」与文件名对得上
  const out: (AttachmentImage | undefined)[] = new Array(images.length)
  let cursor = 0
  const workers = Array.from({ length: Math.min(IMAGE_CONCURRENCY, images.length) }, async () => {
    while (cursor < images.length) {
      const index = cursor
      cursor += 1
      const meta = images[index]
      try {
        const blob = await withTimeout(downloadAttachment(creds, meta), IMAGE_DOWNLOAD_TIMEOUT_MS)
        const dataUrl = await compressImageForAi(blob)
        if (dataUrl) out[index] = { name: meta.name || meta.id, dataUrl }
      } catch {
        /* 单张失败：跳过，继续处理下一张 */
      }
    }
  })
  await Promise.all(workers)
  return out.filter((x): x is AttachmentImage => !!x)
}
