/**
 * 语音识别的对外入口：上层只调 `transcribeVoice`，不用关心服务商是谁。
 * 配置（地址 / Key / 模型）全部来自设置页「AI 自动起名」那一栏，不单独维护一套。
 */

import type { CredFields } from '@/types'
import type { RecordedAudio } from './voiceRecorder'
import { asrConfigProblem, resolveAsrConfig, transcribeWithConfig } from './asrProviders'

/** 语音识别是否已具备可用配置（AI 地址、Key、以及必要的语音模型名） */
export function isAsrConfigured(creds: CredFields | null | undefined): boolean {
  if (!creds) return false
  const cfg = resolveAsrConfig(creds)
  return !asrConfigProblem(cfg)
}

/** 把一段录音转成文字；失败抛 AsrError */
export async function transcribeVoice(
  creds: CredFields,
  audio: RecordedAudio,
): Promise<{ text: string; elapsedMs: number }> {
  return transcribeWithConfig(resolveAsrConfig(creds), audio)
}
