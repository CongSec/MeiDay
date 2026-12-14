/**
 * 语音录制 —— 只负责「把麦克风的声音录成一段 16 位 PCM 单声道 WAV」。
 *
 * 为什么不用 MediaRecorder：
 *  - 各端录出来的编码不统一（网页是 webm/opus、iOS 是 mp4/aac、安卓 WebView 又可能是别的），
 *    而语音识别服务商普遍只吃 wav/mp3，转换又要额外引入解码器；
 *  - 自己用 WebAudio 采样再编码成 WAV，格式永远一致，切服务商不用动录音代码。
 *
 * 为什么固定 16kHz：
 *  - 语音识别用不到更高采样率，16k 既够准又能把文件压到最小（60 秒约 1.9MB，base64 后约 2.5MB，
 *    远低于各家的 8~10MB 上限）；
 *  - 浏览器不一定支持直接把 AudioContext 建成 16k（部分环境只给 44.1k/48k），
 *    因此这里做了「建 16k 失败就按设备原生采样率录、再降采样」的兜底。
 */

/** 录音失败的分类：上层据此给不同的人话提示 */
export type VoiceRecordErrorKind =
  | 'unsupported' // 当前环境没有麦克风能力（非安全上下文 / 老 WebView）
  | 'denied' // 用户或系统拒绝了麦克风授权
  | 'busy' // 设备被别的应用占用
  | 'short' // 录到的音频太短（基本是误触，不必白跑一次识别）
  | 'unknown'

export class VoiceRecordError extends Error {
  constructor(
    message: string,
    readonly kind: VoiceRecordErrorKind,
  ) {
    super(message)
    this.name = 'VoiceRecordError'
  }
}

/** 一次录音的结果 */
export interface RecordedAudio {
  /** WAV 文件（16 位 PCM、单声道、16kHz） */
  blob: Blob
  /** 同一份音频的 base64（不含 data: 前缀），给「消息内容里塞音频」的那类接口用 */
  base64: string
  /** 音频时长（毫秒） */
  durationMs: number
  /** 文件名（上传时用，服务商靠扩展名判断格式） */
  filename: string
}

/** 录音上限：超过自动停（语音识别各家上限普遍在 60~120 秒，60 秒对一句话绰绰有余） */
export const MAX_RECORD_MS = 60_000
/** 有效音频的最短时长：太短基本是误触，直接当没听清处理 */
export const MIN_RECORD_MS = 400

/** 录音中的一次会话：stop() 返回成品，cancel() 丢弃 */
export interface RecordingSession {
  stop(): Promise<RecordedAudio>
  cancel(): void
  /** 当前已录时长（毫秒） */
  elapsedMs(): number
  /**
   * 当前的说话音量，0~1（只给界面画声波用，不参与录音内容）。
   * 每帧调用一次即可，读的是分析节点里的实时波形，不额外占资源。
   */
  level(): number
}

/** 判断当前环境能不能录音（安全上下文 + 有 getUserMedia） */
export function canRecordVoice(): boolean {
  if (typeof navigator === 'undefined') return false
  if (!navigator.mediaDevices?.getUserMedia) return false
  // 非安全上下文（http:// + 局域网 IP）浏览器会直接不给麦克风
  if (typeof window !== 'undefined' && window.isSecureContext === false && !isLocalHost()) return false
  return true
}

function isLocalHost(): boolean {
  const host = typeof window !== 'undefined' ? window.location.hostname : ''
  return host === 'localhost' || host === '127.0.0.1' || host === '::1'
}

/** 把 getUserMedia 的异常翻译成人话（各平台抛的东西不一样） */
function mediaErrorToVoiceError(e: unknown): VoiceRecordError {
  const name = (e as { name?: string })?.name ?? ''
  if (name === 'NotAllowedError' || name === 'SecurityError' || name === 'PermissionDeniedError') {
    // App 端最容易踩的坑：系统里已允许麦克风，但安装包没声明 MODIFY_AUDIO_SETTINGS，
    // Capacitor 会整体拒绝 WebView 的录音请求，于是这里只能看到 NotAllowedError。
    return new VoiceRecordError(
      '没拿到麦克风权限：请在系统设置里允许录音；如果已经允许仍报错，说明当前安装包缺少录音权限声明，请更新到最新安装包',
      'denied',
    )
  }
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
    return new VoiceRecordError('没有找到可用的麦克风', 'unsupported')
  }
  if (name === 'NotReadableError' || name === 'TrackStartError') {
    return new VoiceRecordError('麦克风正被其它应用占用，请关掉后再试', 'busy')
  }
  return new VoiceRecordError((e as Error)?.message || '录音启动失败', 'unknown')
}

/** 开始录音；失败时抛 VoiceRecordError（调用方负责提示） */
export async function startRecording(): Promise<RecordingSession> {
  if (!canRecordVoice()) {
    throw new VoiceRecordError('当前环境不支持录音（需要 HTTPS 且浏览器支持麦克风）', 'unsupported')
  }
  let stream: MediaStream
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    })
  } catch (e) {
    // 排查用：连接 chrome://inspect 就能看到是哪一层拒的（WebView / 系统 / 页面非安全上下文）
    console.warn('[voice] getUserMedia failed', {
      name: (e as Error)?.name,
      message: (e as Error)?.message,
      secureContext: typeof window !== 'undefined' ? window.isSecureContext : undefined,
      hasMediaDevices: !!navigator.mediaDevices,
    })
    throw mediaErrorToVoiceError(e)
  }

  // 优先直接按 16k 建上下文；不支持的话用默认采样率，最后统一降采样
  let ctx: AudioContext
  let needsResample = false
  try {
    ctx = new AudioContext({ sampleRate: TARGET_SAMPLE_RATE })
  } catch {
    ctx = new AudioContext()
    needsResample = true
  }
  if (Math.abs(ctx.sampleRate - TARGET_SAMPLE_RATE) > 1) needsResample = true

  const source = ctx.createMediaStreamSource(stream)
  // 实时音量分析节点：只给界面画声波用，不改变录进文件的声音。
  // fftSize 256 ≈ 16ms 一个窗口，够跟上说话的起伏，又不会抖得像噪声。
  const analyser = ctx.createAnalyser()
  analyser.fftSize = 256
  analyser.smoothingTimeConstant = 0.8
  const waveBuf = new Uint8Array(analyser.fftSize)
  // 4096 的缓冲：够稳又不至于让降采样算得太碎
  const processor = ctx.createScriptProcessor(4096, 1, 1)
  const chunks: Float32Array[] = []
  let recordedMs = 0
  const startedAt = Date.now()

  processor.onaudioprocess = (ev: AudioProcessingEvent) => {
    const input = ev.inputBuffer.getChannelData(0)
    chunks.push(new Float32Array(input))
  }
  // 必须接到 destination 才会触发 onaudioprocess；用 0 增益的静音节点，避免把麦克风回放出来
  const mute = ctx.createGain()
  mute.gain.value = 0
  source.connect(analyser)
  analyser.connect(processor)
  processor.connect(mute)
  mute.connect(ctx.destination)
  // 个别 WebView 会把新建的 AudioContext 停在 suspended 状态（此时 onaudioprocess 不触发，
  // 等于一点声音都没录到）。按下就开麦的链路里这是在用户手势链上创建的，resume 一般都能成功。
  if (ctx.state === 'suspended') void ctx.resume().catch(() => {})

  let finished = false
  /** 收尾：停轨道、断开节点、关上下文（无论成功/取消都要走这里，避免麦克风一直亮着） */
  const teardown = () => {
    finished = true
    try {
      processor.disconnect()
      mute.disconnect()
      analyser.disconnect()
      source.disconnect()
    } catch {
      /* 已断开时忽略 */
    }
    processor.onaudioprocess = null
    stream.getTracks().forEach((t) => t.stop())
    void ctx.close().catch(() => {})
  }

  const collect = (): Float32Array => {
    const total = chunks.reduce((n, c) => n + c.length, 0)
    const merged = new Float32Array(total)
    let offset = 0
    for (const c of chunks) {
      merged.set(c, offset)
      offset += c.length
    }
    return merged
  }

  return {
    elapsedMs(): number {
      return finished ? recordedMs : Math.min(MAX_RECORD_MS, Date.now() - startedAt)
    },
    level(): number {
      if (finished) return 0
      analyser.getByteTimeDomainData(waveBuf)
      // 波形取样点以 128 为零电平，先转成 -1~1 再算均方根（≈ 这一瞬间有多响）
      let sum = 0
      for (let i = 0; i < waveBuf.length; i += 1) {
        const v = (waveBuf[i] - 128) / 128
        sum += v * v
      }
      const rms = Math.sqrt(sum / waveBuf.length)
      // 人说话时 rms 大致落在 0.02~0.25：先放大再开方，小声也能看出起伏，大声不爆表
      return Math.min(1, Math.pow(rms * 4.5, 0.65))
    },
    cancel(): void {
      if (finished) return
      recordedMs = Math.min(MAX_RECORD_MS, Date.now() - startedAt)
      teardown()
    },
    async stop(): Promise<RecordedAudio> {
      if (finished) throw new VoiceRecordError('这次录音已经结束了', 'unknown')
      recordedMs = Math.min(MAX_RECORD_MS, Date.now() - startedAt)
      const samples = collect()
      teardown()
      // 按真实采样率算时长（比 Date.now 更准，也用于判断“太短”）
      const durationMs = Math.round((samples.length / ctx.sampleRate) * 1000)
      if (durationMs < MIN_RECORD_MS) {
        throw new VoiceRecordError('说得太短了，再说一遍吧', 'short')
      }
      const pcm16 = needsResample ? downsampleTo16k(samples, ctx.sampleRate) : samples
      const wav = encodeWav(pcm16, TARGET_SAMPLE_RATE)
      const blob = new Blob([wav], { type: 'audio/wav' })
      return {
        blob,
        base64: await blobToBase64(blob),
        durationMs,
        filename: `voice_${Date.now()}.wav`,
      }
    },
  }
}

/** 目标采样率：语音识别的通用档位 */
const TARGET_SAMPLE_RATE = 16_000

/** 线性平均降采样：把任意采样率降到 16k（语音场景够用，且没有额外依赖） */
function downsampleTo16k(input: Float32Array, fromRate: number): Float32Array {
  if (fromRate <= TARGET_SAMPLE_RATE) return input
  const ratio = fromRate / TARGET_SAMPLE_RATE
  const outLength = Math.floor(input.length / ratio)
  const out = new Float32Array(outLength)
  for (let i = 0; i < outLength; i++) {
    const start = Math.floor(i * ratio)
    const end = Math.min(input.length, Math.floor((i + 1) * ratio))
    let sum = 0
    for (let j = start; j < end; j++) sum += input[j]
    out[i] = end > start ? sum / (end - start) : 0
  }
  return out
}

/** 把 [-1,1] 的浮点采样编码成 16 位 PCM WAV（RIFF 头 44 字节） */
function encodeWav(samples: Float32Array, sampleRate: number): ArrayBuffer {
  const bytesPerSample = 2
  const dataSize = samples.length * bytesPerSample
  const buffer = new ArrayBuffer(44 + dataSize)
  const view = new DataView(buffer)
  const writeStr = (offset: number, s: string) => {
    for (let i = 0; i < s.length; i++) view.setUint8(offset + i, s.charCodeAt(i))
  }
  writeStr(0, 'RIFF')
  view.setUint32(4, 36 + dataSize, true)
  writeStr(8, 'WAVE')
  writeStr(12, 'fmt ')
  view.setUint32(16, 16, true) // fmt 块长度
  view.setUint16(20, 1, true) // PCM
  view.setUint16(22, 1, true) // 单声道
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, sampleRate * bytesPerSample, true) // 字节率
  view.setUint16(32, bytesPerSample, true) // 块对齐
  view.setUint16(34, 16, true) // 位深
  writeStr(36, 'data')
  view.setUint32(40, dataSize, true)
  let offset = 44
  for (let i = 0; i < samples.length; i++) {
    // 削顶到 [-1,1] 再转 16 位整数
    const s = Math.max(-1, Math.min(1, samples[i]))
    view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true)
    offset += 2
  }
  return buffer
}

/** Blob → base64（去掉 data: 前缀）：给「消息里塞音频」的接口用 */
function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      const s = String(reader.result ?? '')
      resolve(s.slice(s.indexOf(',') + 1))
    }
    reader.onerror = () => reject(reader.error ?? new Error('读取录音失败'))
    reader.readAsDataURL(blob)
  })
}
