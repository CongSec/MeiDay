/**
 * 语音输入的「一次会话」状态机（模块级单例，全站只允许一条）。
 *
 * 生命周期：
 *   手指按下 ── prearm ──▶ 立刻申请麦克风、开始收音（此时不显示任何东西）
 *          ── commit ──▶ 长按判定成立：浮层出现、震动
 *          ── release ─▶ 松手：结束录音 → transcribing → processing → idle
 *
 * 为什么按下就开麦：
 *   麦克风从「申请」到「真的能收声」有几十~几百毫秒的物理延迟，这段时间的声音事后补不回来。
 *   所以所有「我们自己造成的等待」（长按判定 0.45 秒、等项目列表加载完）全部前移/并行，
 *   让麦克风在手指按下的那一刻就开始工作——用户一开口就能录到。
 *
 * 交互约定：
 *  - 短按（没到长按判定就松手）：这段音频直接丢弃，不上传、不保存、不提示，照常走普通新建；
 *  - 按住：松手即结束（原先「松手太早继续录 1.2 秒」的保护已取消——录音从按下就开始了，
 *    再留着反而变成「手都松了还在录」）；
 *  - 录音太短（< MIN_RECORD_MS）：不白跑一次识别，提示没听清并退回普通新建；
 *  - 浮层「停止」＝结束并识别，「取消」＝整段丢弃；识别/整理期间也能取消。
 */

import { reactive } from 'vue'
import { useAuthStore } from '@/stores/auth'
import { useUiStore } from '@/stores/ui'
import {
  MAX_RECORD_MS,
  VoiceRecordError,
  canRecordVoice,
  startRecording,
  type RecordedAudio,
  type RecordingSession,
} from '@/utils/voiceRecorder'
import { isAsrConfigured, transcribeVoice } from '@/utils/voiceAsr'
import { AsrError, resolveAsrConfig } from '@/utils/asrProviders'
import { hostOf } from '@/utils/aiLog'
import { logAudit, safeDetail } from '@/utils/audit'

/** 语音浮层当前阶段：preparing 只出现在「已经判定长按、但麦克风还没活」的极短窗口 */
export type VoicePhase = 'idle' | 'preparing' | 'recording' | 'transcribing' | 'processing'

export const voiceState = reactive({
  phase: 'idle' as VoicePhase,
  /** 已录毫秒 */
  elapsed: 0,
  /** 录音上限毫秒（给浮层画进度） */
  limitMs: MAX_RECORD_MS,
  /** 当前阶段的提示语（如「整理任务中…」） */
  label: '',
  /** 出错时的一句话提示 */
  error: '',
  /**
   * 手指已经上滑到「松开就取消」的位置（左上角胶囊据此刻变红并改文案）。
   * 只是提示，真正丢弃发生在松手那一刻。
   */
  cancelHint: false,
})

/** 本次「按下—松手」的代号：每次作废就 +1，用来丢弃还在路上的异步结果 */
let gestureId = 0
/** 手指还按着 / 这一轮录音还没收尾 */
let armed = false
/** 长按判定已成立：浮层已出现，这一轮确定是语音 */
let committed = false
/** 手指已松、但麦克风还在启动：等它活了立刻收尾 */
let pendingRelease = false
/** 按下时申请麦克风的那个 pointerId（多指时只认这一根手指） */
let armPointerId: number | null = null
let session: RecordingSession | null = null
let starting: Promise<RecordingSession | null> | null = null
/** 按下时就知道「这次开不了麦」的原因（凭证/配置/环境），到长按成立时才提示 */
let armFailure: string | null = null
/** 麦克风启动失败的原因（异步），同样等到长按成立时才提示 */
let armError: VoiceRecordError | null = null
let currentHandler: ((text: string) => Promise<void> | void) | null = null
/** 这一轮失败时退回普通新建（短按丢弃不调用它） */
let currentAbort: (() => void) | null = null
let tickTimer: number | undefined
let finishing = false
/** 按下的那一刻手指在哪（用来算上滑距离）；拿不到就放弃手势取消这条路径 */
let startY: number | null = null
/** 这一次是不是想取消（上滑过线且仍未滑回来） */
let cancelIntent = false

/**
 * 上滑取消的判定距离：手指从按下位置往上移动这么多像素，就认为用户想放弃这一句。
 * 松手才真正丢弃，所以中途滑回来还能反悔。
 */
const CANCEL_SLIDE_PX = 72

/** 当前是否有语音会话在进行（用于屏蔽重复触发） */
export function isVoiceBusy(): boolean {
  return armed || voiceState.phase !== 'idle'
}

/**
 * 实时音量 0~1，给界面画声波用（每帧调用一次即可）。
 * 没有会话时返回 0，调用方不必判断状态。
 */
export function voiceLevel(): number {
  return session ? session.level() : 0
}

/** 收尾：清定时器、摘全局监听 */
function clearTimers(): void {
  if (tickTimer !== undefined) {
    window.clearInterval(tickTimer)
    tickTimer = undefined
  }
  window.removeEventListener('pointerup', onWindowPointerUp)
  window.removeEventListener('pointercancel', onWindowPointerUp)
  window.removeEventListener('pointermove', onWindowPointerMove)
}

/** 整轮作废：停表、摘监听、清状态；还在启动中的麦克风由它自己 resolve 时关掉 */
function resetGesture(): void {
  gestureId += 1
  clearTimers()
  armed = false
  committed = false
  pendingRelease = false
  finishing = false
  armPointerId = null
  session = null
  starting = null
  currentHandler = null
  currentAbort = null
  armError = null
  armFailure = null
  startY = null
  cancelIntent = false
  voiceState.phase = 'idle'
  voiceState.elapsed = 0
  voiceState.label = ''
  voiceState.cancelHint = false
}

/**
 * 上滑取消：按住期间手指往上走，越过阈值就把这一轮标记为「想取消」，
 * 胶囊上会立刻变红并改成「松开取消」；中途滑回原位就撤销这个意图。
 */
function onWindowPointerMove(e: PointerEvent): void {
  if (!armed || !committed || startY === null) return
  if (armPointerId !== null && e.pointerId !== armPointerId) return
  // 只认「往上」：clientY 变小 = 手指上移
  const movedUp = startY - e.clientY
  const next = movedUp >= CANCEL_SLIDE_PX
  if (next === cancelIntent) return
  cancelIntent = next
  voiceState.cancelHint = next
  try {
    navigator.vibrate?.(next ? 12 : 0)
  } catch {
    /* 不支持振动的环境忽略 */
  }
}

/** 窗口级松手：手指离开屏幕就结束（短按丢弃，长按走识别，上滑取消则整段作废） */
function onWindowPointerUp(e: PointerEvent): void {
  if (!armed) return
  if (armPointerId !== null && e.pointerId !== armPointerId) return
  releaseVoiceCapture()
}

/** 计时：直接读会话的真实时长（比用 Date.now 推更准，也和最终音频一致） */
function startTick(): void {
  if (tickTimer !== undefined) return
  tickTimer = window.setInterval(() => {
    if (voiceState.phase !== 'recording' || !session) return
    voiceState.elapsed = session.elapsedMs()
    // 到上限自动结束（各家语音接口对时长都有上限，别让用户白说）
    if (voiceState.elapsed >= MAX_RECORD_MS) void finishRecording()
  }, 100)
}

function armRejected(reason: string): { ok: false; reason: string } {
  armFailure = reason
  return { ok: false, reason }
}

/**
 * 手指按下时调用：**立刻**申请麦克风并开始收音（此时不显示浮层）。
 * 返回 ok=false 表示这次根本开不了麦（凭证/配置/环境），原因留到长按成立时再说——
 * 短按路径不应该因为「没登录 / 没配语音识别」这种状态弹任何提示。
 */
export function prearmVoiceCapture(pointerId?: number, pointerStartY?: number): { ok: boolean; reason?: string } {
  if (isVoiceBusy()) return { ok: false, reason: '正在录音，先完成这一句' }

  const auth = useAuthStore()
  if (!auth.creds) return armRejected('还没有可用的凭证，请先在设置页完成配置')
  if (!isAsrConfigured(auth.creds)) {
    return armRejected('语音还用不了：请先在设置页把「AI 服务地址」和「API Key」填好（语音识别复用这一套配置）')
  }
  if (!canRecordVoice()) {
    return armRejected('当前环境不能录音（需要 HTTPS，且浏览器支持麦克风）')
  }

  gestureId += 1
  const my = gestureId
  armed = true
  committed = false
  pendingRelease = false
  finishing = false
  armPointerId = pointerId ?? null
  startY = Number.isFinite(pointerStartY) ? (pointerStartY as number) : null
  cancelIntent = false
  armFailure = null
  armError = null
  currentHandler = null
  currentAbort = null
  session = null
  voiceState.error = ''
  voiceState.cancelHint = false

  // 手指按下就开始开麦：不 await、不占住事件循环，用户一开口它就在录了。
  starting = startRecording().then(
    (s) => {
      if (my !== gestureId) {
        // 这次按下已经作废（短按/取消/重复按下）：把开起来的麦克风立刻关掉
        s.cancel()
        return null
      }
      session = s
      if (committed) {
        voiceState.phase = 'recording'
        voiceState.label = '正在听…说完松手'
        voiceState.elapsed = s.elapsedMs()
      }
      if (pendingRelease) void finishRecording()
      return s
    },
    (e) => {
      if (my !== gestureId) return null
      const err = e as VoiceRecordError
      armError = err
      if (committed) failCapture(err.message)
      return null
    },
  )

  // 松手可能落在浮层上（浮层一出现就盖住了加号），所以监听窗口而不是按钮
  window.addEventListener('pointerup', onWindowPointerUp)
  window.addEventListener('pointercancel', onWindowPointerUp)
  window.addEventListener('pointermove', onWindowPointerMove)
  return { ok: true }
}

/**
 * 长按判定成立：显示浮层、震动，并把「拿到文字之后要做什么」挂上去。
 * opts.onAbort：这一轮失败（麦克风打不开 / 识别失败 / 说得太短）时退回普通新建。
 */
export function commitVoiceCapture(
  handler: (text: string) => Promise<void> | void,
  opts?: { onAbort?: () => void },
): void {
  const ui = useUiStore()
  const abort = opts?.onAbort ?? null

  if (!armed) {
    // 按下时就开不了麦（没登录/没配识别/环境不支持）：现在才提示，短按不该被打扰
    const reason = armFailure ?? armError?.message ?? null
    armFailure = null
    armError = null
    resetGesture()
    if (reason) ui.toast(reason, 'error')
    abort?.()
    return
  }
  if (armError) {
    const reason = armError.message
    resetGesture()
    ui.toast(reason, 'error')
    abort?.()
    return
  }

  committed = true
  currentHandler = handler
  currentAbort = abort
  voiceState.error = ''
  voiceState.phase = session ? 'recording' : 'preparing'
  voiceState.label = session ? '正在听…说完松手' : '正在打开麦克风…'
  if (session) voiceState.elapsed = session.elapsedMs()
  startTick()
  try {
    navigator.vibrate?.(15)
  } catch {
    /* 不支持振动的环境忽略 */
  }
  if (pendingRelease) void finishRecording()
}

/** 手指松开/移出按钮：短按就整段丢弃，上滑取消也丢弃，长按就结束录音走识别 */
export function releaseVoiceCapture(): void {
  if (!armed) return
  armed = false
  if (cancelIntent) {
    // 上滑取消：用户明确放弃这一句，不识别、不提示，麦克风立刻关掉
    if (session) {
      try {
        session.cancel()
      } catch {
        /* 已经结束了 */
      }
      session = null
    }
    resetGesture()
    try {
      navigator.vibrate?.(8)
    } catch {
      /* 不支持振动的环境忽略 */
    }
    return
  }
  if (!committed) {
    // 短按：这段声音不要了。不上传、不保存、不提示。
    if (session) {
      try {
        session.cancel()
      } catch {
        /* 已经结束了 */
      }
      session = null
    }
    // 麦克风可能还在启动中：作废这一轮，它 resolve 时会自己 cancel
    resetGesture()
    return
  }
  if (session) {
    void finishRecording()
    return
  }
  // 麦克风还没活：等它活了立刻收尾（用户比麦克风还快的极端情况）
  if (starting) pendingRelease = true
}

/** 麦克风启动失败（已经判定长按之后）：提示 + 退回普通新建 */
function failCapture(msg: string): void {
  const abort = currentAbort
  resetGesture()
  useUiStore().toast(msg, 'error')
  abort?.()
}

/** 结束录音并走完识别 → 整理 */
async function finishRecording(): Promise<void> {
  if (finishing) return
  if (!session) {
    // 麦克风还没活：等它活了再收尾
    if (starting) pendingRelease = true
    return
  }
  if (voiceState.phase === 'transcribing' || voiceState.phase === 'processing') return

  finishing = true
  const my = gestureId
  const abort = currentAbort
  const ui = useUiStore()
  clearTimers()

  let audio: RecordedAudio
  try {
    audio = await session.stop()
  } catch (e) {
    if (my !== gestureId) return
    const err = e as VoiceRecordError
    resetGesture()
    ui.toast(
      err?.kind === 'short' ? '没听清，已切到普通新建' : err?.message || '这段录音没能保存',
      'error',
    )
    abort?.()
    return
  }
  session = null
  if (my !== gestureId) return // 已被取消

  voiceState.phase = 'transcribing'
  voiceState.label = '识别中…'

  try {
    const creds = useAuthStore().creds
    if (!creds) throw new AsrError('凭证已失效，请重新登录', 'config')
    const { text, elapsedMs } = await transcribeVoice(creds, audio)
    if (my !== gestureId) return // 已被取消：结果直接丢掉

    const cfg = resolveAsrConfig(creds)
    logAudit(
      'AI 语音识别',
      safeDetail(
        [
          // 只记「按哪种接口格式发的请求」，不做服务商猜测（地址字段已说明打到哪）
          `接口形态：${cfg.shape}`,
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
    if (my !== gestureId) return
    resetGesture()
  } catch (e) {
    if (my !== gestureId) return
    const err = e as AsrError | VoiceRecordError
    resetGesture()
    ui.toast(err?.message || '语音处理失败', 'error')
    abort?.()
  }
}

/** 浮层「停止」：结束录音并开始识别 */
export async function stopVoiceCapture(): Promise<void> {
  await finishRecording()
}

/** 浮层「取消」/页面放弃：整段丢弃，不识别、不改任务 */
export function cancelVoiceCapture(): void {
  if (session) {
    try {
      session.cancel()
    } catch {
      /* 已经结束了 */
    }
  }
  resetGesture()
}

/**
 * 兼容入口：不经过「加号按下」手势的调用方（例如任务弹窗里长按「改改」）。
 * 直接开麦并立刻进入语音态，没有「按下即预热」那一层。
 * 传入 pointer 的位置信息后，这条路径同样支持「上滑松手取消」。
 */
export async function startVoiceCapture(
  handler: (text: string) => Promise<void> | void,
  pointer?: { pointerId?: number; startY?: number },
): Promise<{ ok: boolean; reason?: string }> {
  const pre = prearmVoiceCapture(pointer?.pointerId, pointer?.startY)
  if (!pre.ok) {
    if (pre.reason) useUiStore().toast(pre.reason, 'error')
    return { ok: false, reason: pre.reason }
  }
  commitVoiceCapture(handler)
  return { ok: true }
}
