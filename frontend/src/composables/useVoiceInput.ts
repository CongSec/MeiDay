/**
 * 语音输入的「一次会话」状态机（模块级单例，全站只允许一条）。
 *
 * 生命周期：idle → recording（麦克风录音）→ transcribing（调语音识别）→ processing（调大模型整理）
 *          → idle（录音浮层关闭）。
 *
 * 交互约定：
 *  - 长按/按住开始录音；**松手即结束**（但如果刚按下不到 1.2 秒就松手，视为误触，
 *    继续录音，避免“长按刚触发就被松开”把一句完整的话截成半个字）；
 *  - 浮层上有「停止」与「取消」：停止=送识别，取消=整段丢弃、什么都不做；
 *  - 识别/整理期间也能取消（结果回来时按会话号丢弃，不会弹窗）。
 */

import { reactive } from 'vue'
import { useAuthStore } from '@/stores/auth'
import { useUiStore } from '@/stores/ui'
import {
  MAX_RECORD_MS,
  VoiceRecordError,
  canRecordVoice,
  startRecording,
  type RecordingSession,
} from '@/utils/voiceRecorder'
import { isAsrConfigured, transcribeVoice } from '@/utils/voiceAsr'
import { AsrError, resolveAsrConfig } from '@/utils/asrProviders'
import { hostOf } from '@/utils/aiLog'
import { logAudit, safeDetail } from '@/utils/audit'

/** 语音浮层当前阶段 */
export type VoicePhase = 'idle' | 'recording' | 'transcribing' | 'processing'

/** 松手太早的保护窗口：小于它松手不停止（防止长按刚触发就松手被截断） */
const RELEASE_GUARD_MS = 1200

export const voiceState = reactive({
  phase: 'idle' as VoicePhase,
  /** 已录毫秒 */
  elapsed: 0,
  /** 录音上限毫秒（给浮层画进度） */
  limitMs: MAX_RECORD_MS,
  /** 当前阶段的提示语（如「整理任务中…」） */
  label: '',
  /** 出错时的一句话提示（浮层关闭后同时 toast） */
  error: '',
})

let session: RecordingSession | null = null
let tickTimer: number | undefined
let startedAt = 0
let runId = 0
let releasing = false
/** 本轮会话的「拿到文字之后要做什么」（由 startVoiceCapture 传入） */
let currentHandler: ((text: string) => Promise<void> | void) | null = null

/** 当前是否有语音会话在进行（用于屏蔽重复触发） */
export function isVoiceBusy(): boolean {
  return voiceState.phase !== 'idle'
}

/** 收尾：清定时器、摘全局监听 */
function clearTimers() {
  if (tickTimer !== undefined) {
    window.clearInterval(tickTimer)
    tickTimer = undefined
  }
  window.removeEventListener('pointerup', onWindowPointerUp)
  window.removeEventListener('pointercancel', onWindowPointerUp)
}

/** 重置回空闲 */
function resetState() {
  clearTimers()
  session = null
  releasing = false
  currentHandler = null
  voiceState.phase = 'idle'
  voiceState.elapsed = 0
  voiceState.label = ''
}

/** 窗口级松手：按住说话的自然结束方式（浮层里的按钮是显式结束） */
function onWindowPointerUp(e: PointerEvent) {
  if (voiceState.phase !== 'recording' || releasing) return
  // 松手落点如果就是浮层上的按钮（停止/取消），交给按钮自己的 click 处理，
  // 否则会出现「点取消先被当成松手停止」的竞态
  const target = e.target as HTMLElement | null
  if (target?.closest?.('[data-voice-controls]')) return
  // 刚触发长按就松手：大概率是误触，不截断，继续录（用户可点浮层按钮结束）
  if (session && session.elapsedMs() < RELEASE_GUARD_MS) return
  void finishRecording()
}

function startTick() {
  startedAt = Date.now()
  tickTimer = window.setInterval(() => {
    if (voiceState.phase !== 'recording') return
    voiceState.elapsed = session?.elapsedMs() ?? Math.min(MAX_RECORD_MS, Date.now() - startedAt)
    // 到上限自动结束（各家语音接口对时长都有上限，别让用户白说）
    if (voiceState.elapsed >= MAX_RECORD_MS) void finishRecording()
  }, 100)
}

/** 开始一次语音输入：handler 在拿到识别文字后被调用（可以抛错，由这里兜住并收起浮层） */
export async function startVoiceCapture(
  handler: (text: string) => Promise<void> | void,
): Promise<{ ok: boolean; reason?: string }> {
  if (isVoiceBusy()) return { ok: false, reason: '正在录音，先完成这一句' }

  const auth = useAuthStore()
  const ui = useUiStore()
  if (!auth.creds) {
    ui.toast('还没有可用的凭证，请先在设置页完成配置', 'error')
    return { ok: false, reason: '缺少凭证' }
  }
  if (!isAsrConfigured(auth.creds)) {
    ui.toast('语音识别还没配置好：请在设置页填语音识别地址/Key（或先填 AI Key）', 'error')
    return { ok: false, reason: '语音识别未配置' }
  }
  if (!canRecordVoice()) {
    ui.toast('当前环境不能录音（需要 HTTPS，且浏览器支持麦克风）', 'error')
    return { ok: false, reason: '环境不支持录音' }
  }

  try {
    session = await startRecording()
  } catch (e) {
    const err = e as VoiceRecordError
    ui.toast(err?.message || '录音启动失败', 'error')
    session = null
    return { ok: false, reason: err?.message }
  }

  runId += 1
  const myRun = runId
  currentHandler = handler
  voiceState.phase = 'recording'
  voiceState.error = ''
  voiceState.label = '正在听…说完松手'
  voiceState.elapsed = 0
  startTick()
  // 松手结束：监听 window，手指/鼠标离开按钮也能收到
  window.addEventListener('pointerup', onWindowPointerUp)
  window.addEventListener('pointercancel', onWindowPointerUp)

  // 录音已经在跑，剩余流程交给 finishRecording；这里等它把整轮跑完再返回结果
  return waitForRun(myRun)
}

/** 每轮会话的收尾 Promise：浮层关闭时 resolve */
const pendingRuns = new Map<number, (r: { ok: boolean; reason?: string }) => void>()

function waitForRun(id: number): Promise<{ ok: boolean; reason?: string }> {
  return new Promise((resolve) => {
    pendingRuns.set(id, resolve)
  })
}

function resolveRun(id: number, result: { ok: boolean; reason?: string }) {
  const fn = pendingRuns.get(id)
  if (fn) {
    pendingRuns.delete(id)
    fn(result)
  }
}

/** 结束录音并走完识别 → 整理 */
async function finishRecording(): Promise<void> {
  if (voiceState.phase !== 'recording' || !session) return
  releasing = true
  clearTimers()
  const myRun = runId
  const auth = useAuthStore()
  const ui = useUiStore()
  let audio
  try {
    audio = await session.stop()
  } catch (e) {
    const err = e as VoiceRecordError
    session = null
    resetState()
    ui.toast(err?.message || '这段录音没能保存', 'error')
    resolveRun(myRun, { ok: false, reason: err?.message })
    return
  }
  session = null

  voiceState.phase = 'transcribing'
  voiceState.label = '识别中…'
  try {
    const creds = auth.creds
    if (!creds) throw new AsrError('凭证已失效，请重新登录', 'config')
    const { text, elapsedMs } = await transcribeVoice(creds, audio)
    if (myRun !== runId) return // 已被取消：结果直接丢掉
    const cfg = resolveAsrConfig(creds)
    logAudit(
      'AI 语音识别',
      safeDetail(
        [
          `服务商：${cfg.label}`,
          `地址：${hostOf(cfg.endpoint, '')}`,
          `音频 ${(audio.durationMs / 1000).toFixed(1)}s`,
          `耗时 ${(elapsedMs / 1000).toFixed(1)}s`,
          `识别 ${Array.from(text).length} 字`,
        ].join('｜'),
        320,
      ),
    )
    voiceState.phase = 'processing'
    voiceState.label = '整理任务中…'
    if (!currentHandler) throw new AsrError('语音会话状态异常，请重试', 'config')
    await currentHandler(text)
    if (myRun !== runId) return
    resetState()
    resolveRun(myRun, { ok: true })
  } catch (e) {
    if (myRun !== runId) return
    const err = e as AsrError | VoiceRecordError
    const reason = err?.message || '语音处理失败'
    resetState()
    ui.toast(reason, 'error')
    resolveRun(myRun, { ok: false, reason })
  }
}

/** 浮层「停止」：结束录音并开始识别 */
export async function stopVoiceCapture(): Promise<void> {
  await finishRecording()
}

/** 浮层「取消」：整段丢弃，不做识别、不改任务 */
export function cancelVoiceCapture(): void {
  const myRun = runId
  if (session) session.cancel()
  session = null
  resetState()
  resolveRun(myRun, { ok: false, reason: '已取消' })
  // 让还在飞的识别结果作废
  runId += 1
}
