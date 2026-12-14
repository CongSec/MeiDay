/**
 * 语音识别的对外入口：上层只调 `transcribeVoice`，不用关心服务商是谁。
 * 这里把「地址/Key 解析」与「请求发送」串起来，并统一错误口径。
 */

import type { CredFields } from '@/types'
import { silentWav, type RecordedAudio } from './voiceRecorder'
import {
  AsrError,
  asrConfigProblem,
  resolveAsrConfig,
  transcribeWithConfig,
  type AsrConfig,
} from './asrProviders'

/** 语音识别是否已具备可用配置（地址、Key、必要的模型名都齐） */
export function isAsrConfigured(creds: CredFields | null | undefined): boolean {
  if (!creds) return false
  const cfg = resolveAsrConfig(creds)
  return !asrConfigProblem(cfg)
}

/** 当前生效的识别配置（给设置页展示“实际用的是哪个地址/模型”） */
export function currentAsrConfig(creds: CredFields): AsrConfig {
  return resolveAsrConfig(creds)
}

/** 把一段录音转成文字；失败抛 AsrError */
export async function transcribeVoice(
  creds: CredFields,
  audio: RecordedAudio,
): Promise<{ text: string; elapsedMs: number }> {
  return transcribeWithConfig(resolveAsrConfig(creds), audio)
}

/** 设置页「测试语音识别」：发 0.5 秒静音 WAV，能拿到 200 就说明地址/模型/Key 都对。
 *  静音不会产生内容，也不会被计费成有意义的识别（多数平台按音频时长计，半秒可以忽略）。 */
export async function testAsrConnection(
  creds: CredFields,
): Promise<{ ok: boolean; detail: string }> {
  const cfg = resolveAsrConfig(creds)
  const problem = asrConfigProblem(cfg)
  if (problem) return { ok: false, detail: problem }
  try {
    const blob = silentWav(0.5)
    const base64 = await blobToBase64(blob)
    await transcribeWithConfig(cfg, { blob, base64, filename: `asr_test_${Date.now()}.wav` })
    return { ok: true, detail: `连接成功（${cfg.label}，地址：${cfg.endpoint}）` }
  } catch (e) {
    const err = e as AsrError
    // 静音被识别成空文本时接口是通的，只是没有内容可返回：这算成功
    if (err?.kind === 'empty') {
      return { ok: true, detail: `连接成功（${cfg.label}，地址：${cfg.endpoint}）；静音测试没有内容，属正常` }
    }
    return { ok: false, detail: err?.message || '语音识别连接失败' }
  }
}

async function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      const s = String(reader.result ?? '')
      resolve(s.slice(s.indexOf(',') + 1))
    }
    reader.onerror = () => reject(reader.error ?? new Error('读取音频失败'))
    reader.readAsDataURL(blob)
  })
}
