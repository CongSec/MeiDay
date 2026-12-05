/**
 * AI 自动起名 —— 编排层（什么时候起名、失败怎么重试、名字怎么安全写回）。
 *
 * 触发点共三处：
 *  1) 新建任务保存成功、名字为空（TaskModal 调用 scheduleTitleNaming）；
 *  2) 消息通知回调认领、外部系统没传标题（usePendingTasks 调用）；
 *  3) 打开页面后的补名扫描（useSyncPoll 每轮调用 scanPendingTaskTitles，内部限频）。
 *
 * 安全约束：
 *  - 总开关（后端 notify_prefs.ai_title_enabled）关闭时，一个请求都不发；
 *  - 只处理「名字为空 + 有素材」的任务；
 *  - 写回前重新读取任务，若名字已被用户填上，立刻清标记、放弃覆盖 —— 保证 AI 永不覆盖人工输入；
 *  - 失败不打扰用户：先自动重试（2s/6s/15s），仍失败就保留标记，等下次打开页面再补
 *    （限 24 小时内新建、单轮最多 5 条，避免历史积压一次烧掉一堆调用）。
 */

import { api } from '@/api/client'
import { useAuthStore } from '@/stores/auth'
import { useTasksStore } from '@/stores/tasks'
import { useUiStore } from '@/stores/ui'
import type { CredFields, Task } from '@/types'
import { downloadAttachment } from './attachments'
import {
  AI_LOG_DETAIL_MAX,
  buildAiNamingLogDetail,
  hostOf,
  kindLabel,
} from './aiLog'
import {
  AiTitleError,
  DEFAULT_AI_BASE_URL,
  aiModelName,
  compressImageForAi,
  generateTaskTitle,
  isAiConfigured,
  mergeAiUsage,
  type AiUsage,
} from './aiTitle'
import { logAudit, safeDetail } from './audit'
import { nowIso } from './time'

/** 失败后的重试间隔（毫秒）：第 1 次失败等 2 秒，第 2 次等 6 秒，第 3 次等 15 秒 */
const RETRY_DELAYS_MS = [2000, 6000, 15000]
/** 跨会话补名的时间窗：只补「最近 24 小时内新建」的，绝不碰历史任务 */
const SCAN_WINDOW_MS = 24 * 60 * 60 * 1000
/** 单轮补名条数上限：防止一开页面就批量烧调用费 */
const SCAN_MAX_PER_ROUND = 5
/** 两次补名扫描的最小间隔（毫秒）：同步轮询每十几秒一轮，靠这个限频 */
const SCAN_MIN_INTERVAL_MS = 60_000
/** 开关缓存的保鲜期：过期后重新向服务端确认一次 */
const PREF_TTL_MS = 5 * 60_000

/** 取服务地址域名的便捷封装（日志里只记域名，不记完整地址） */
function endpointHost(creds: CredFields): string {
  return hostOf(creds.aiBaseUrl, DEFAULT_AI_BASE_URL)
}

/** 已缓存的「AI 起名是否开启」；null 表示还没确认过（默认按开启处理，与服务端默认值一致） */
let aiEnabled: boolean | null = null
let prefsCheckedAt = 0
let lastScanAt = 0
let scanRunning = false
/** 正在起名的任务 id（防同一任务被并发起名） */
const namingInFlight = new Set<string>()
/** 排队中的任务 id（与 inFlight 配合去重） */
const queuedIds = new Set<string>()
/** 起名任务串行执行：图片任务很重，并发会同时压浏览器带宽与大模型配额 */
let chain: Promise<void> = Promise.resolve()
/** 首次遇到「Key 无效 / 模型不支持」时是否已经提示过：只提示一次，避免刷屏 */
let warnedAuth = false
let warnedModel = false

/** 供设置页在切换开关后立即生效（避免还要等缓存过期才不再发请求） */
export function setAiEnabledCache(value: boolean): void {
  aiEnabled = value
  prefsCheckedAt = Date.now()
}

/** 当前缓存的开关值（null=未知，按默认开启理解） */
export function getAiEnabledCache(): boolean | null {
  return aiEnabled
}

/** 用函数读取而不是直接比较模块变量：避免 TypeScript 在 await 之后保留旧收窄结果 */
function aiDisabled(): boolean {
  return aiEnabled === false
}

/** 向服务端确认总开关；网络失败时沿用上一次已知值（首次失败按开启处理，不阻断功能） */
export async function refreshAiEnabled(force = false): Promise<boolean> {
  const auth = useAuthStore()
  if (!auth.token) return false
  if (!force && aiEnabled !== null && Date.now() - prefsCheckedAt < PREF_TTL_MS) return aiEnabled
  try {
    const prefs = await api.getNotifyPrefs()
    aiEnabled = !!prefs.ai_title_enabled
    prefsCheckedAt = Date.now()
    return aiEnabled
  } catch {
    return aiEnabled ?? true
  }
}

/** 这条任务现在是否值得排队起名（名字空 + 总开关开着 + 已配置 Key） */
function shouldName(creds: CredFields | null, name: string | undefined): boolean {
  if (aiDisabled()) return false
  if ((name ?? '').trim()) return false
  return isAiConfigured(creds)
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** 目前内存里能看到的任务（只包含已加载项目的任务） */
function findTask(taskId: string): Task | undefined {
  return useTasksStore().all.find((t) => t.id === taskId)
}

/** 单张图片下载的超时：OSS 偶发卡住时不能把整个起名队列拖死 */
const IMAGE_DOWNLOAD_TIMEOUT_MS = 15000
/** 同时下载/压缩的图片数量：串行太慢（图上十几张会堵住后面的任务），并发太高又会挤占带宽 */
const IMAGE_CONCURRENCY = 4
/** 名字已生成但写回失败时的补写重试次数与间隔（多发生在同步追平/OSS 抖动时） */
const APPLY_RETRY_TIMES = 2
const APPLY_RETRY_DELAY_MS = 3000

/** 收集任务里的图片，压缩成 data URL；单张失败/超时直接跳过（不让一张坏图毁掉整次起名） */
async function collectImageDataUrls(creds: CredFields, task: Task): Promise<string[]> {
  const images = (task.attachments ?? []).filter((a) => (a.type || '').startsWith('image/'))
  if (!images.length) return []
  const out: string[] = []
  let cursor = 0
  // 限量并发：保持顺序无关，只关心拿到尽可能多的图
  const workers = Array.from({ length: Math.min(IMAGE_CONCURRENCY, images.length) }, async () => {
    while (cursor < images.length) {
      const meta = images[cursor]
      cursor += 1
      try {
        const blob = await withTimeout(downloadAttachment(creds, meta), IMAGE_DOWNLOAD_TIMEOUT_MS)
        const dataUrl = await compressImageForAi(blob)
        if (dataUrl) out.push(dataUrl)
      } catch {
        /* 单张失败：跳过，继续处理下一张 */
      }
    }
  })
  await Promise.all(workers)
  return out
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

/** 把生成的名字安全写回任务；写回前重新读取，绝不覆盖用户已经填上的名字 */
async function applyGeneratedTitle(taskId: string, title: string): Promise<boolean> {
  const tasks = useTasksStore()
  const current = findTask(taskId)
  // 任务已不存在（被删除 / 所在项目未加载）：什么也不做，保留标记等下次
  if (!current) return false
  if ((current.name ?? '').trim()) {
    // 用户在起名期间自己填了名字：立刻清标记，永不覆盖
    const cleared: Task = { ...current, aiNamePending: undefined, updatedAt: nowIso() }
    await tasks.saveTaskConfirmed(cleared)
    return true
  }
  const updated: Task = {
    ...current,
    name: title,
    aiNamePending: false,
    updatedAt: nowIso(),
  }
  return tasks.saveTaskConfirmed(updated)
}

/** 为一条任务生成名字（含自动重试 + 用量日志）。返回是否已经成功写上名字。
 *
 *  日志约定：一轮起名结束时写【一条】「AI 起名」，把多轮重试的请求次数与 token 相加，
 *  详情只记模型/地址/耗时/用量/素材规模与结果，绝不写任务名或描述原文
 *  （审计日志是服务端明文存储，而任务内容是用户加密数据）。 */
async function runOne(taskId: string): Promise<boolean> {
  const auth = useAuthStore()
  const creds = auth.creds
  // 没配 Key 时不算「调用失败」，也不记日志：压根没发请求，记了反而是噪音
  if (!creds || !isAiConfigured(creds)) return false
  // 开关尚未确认过（本次会话还没拉到偏好）：先问服务端一次再说。
  // 这一步是为了堵住「你在别的设备上关了开关，这边还没拉取就偷偷发请求」的花钱漏洞。
  if (aiEnabled === null) await refreshAiEnabled()
  if (aiDisabled()) return false

  const task = findTask(taskId)
  if (!task) return false
  if (!shouldName(creds, task.name)) return false

  // 素材：优先文字描述；没有文字时用图片（此时需要模型支持图片输入）
  let imageDataUrls: string[] = []
  const description = (task.description ?? '').trim()
  if (!description) {
    imageDataUrls = await collectImageDataUrls(creds, task)
    if (!imageDataUrls.length) {
      // 有附件但没一张读得出来（HEIC 之类、或 OSS 取不到）：记一条，方便排查「为什么没名字」
      if ((task.attachments ?? []).length > 0) {
        logAudit(
          'AI 起名',
          safeDetail(
            buildAiNamingLogDetail({
              model: aiModelName(creds),
              host: endpointHost(creds),
              elapsedMs: 0,
              usage: null,
              calls: 0,
              attempts: 0,
              descriptionChars: 0,
              imageCount: 0,
              outcome: '跳过：附件里的图片一张都读不出来（可能是格式不支持或 OSS 读取失败）',
            }),
            AI_LOG_DETAIL_MAX,
          ),
        )
      }
      return false
    }
  }

  // 本轮累计值：失败也是真实计费的，必须把每一轮的账加进来
  let attempts = 0
  let calls = 0
  let aiElapsedMs = 0
  let usage: AiUsage | null = null
  const logInfo = {
    model: aiModelName(creds),
    host: endpointHost(creds),
    descriptionChars: description.length,
    imageCount: imageDataUrls.length,
  }
  /** 写一条收尾日志（只写一次，避免一个任务刷出多条） */
  const writeLog = (outcome: string) => {
    const detail = buildAiNamingLogDetail({ ...logInfo, elapsedMs: aiElapsedMs, usage, calls, attempts, outcome })
    logAudit('AI 起名', safeDetail(detail, AI_LOG_DETAIL_MAX))
  }

  // 首次 + 3 次重试：间隔递增（2s / 6s / 15s）
  while (true) {
    try {
      attempts += 1
      const result = await generateTaskTitle(creds, { description, imageDataUrls })
      calls += result.calls
      aiElapsedMs += result.elapsedMs
      usage = mergeAiUsage(usage, result.usage)
      if (!result.title) {
        writeLog('跳过：没有可用素材')
        return false
      }
      if (await applyGeneratedTitle(taskId, result.title)) {
        writeLog(`已命名（${Array.from(result.title).length} 字）`)
        return true
      }
      // 名字拿到了但写回失败（常见于同步正在追平、或 OSS 抖动）：
      // 不要把这一个已付费得到的结果丢掉，隔几秒再补写一次。
      for (let i = 0; i < APPLY_RETRY_TIMES; i += 1) {
        await sleep(APPLY_RETRY_DELAY_MS)
        if (aiDisabled()) break
        if (await applyGeneratedTitle(taskId, result.title)) {
          writeLog(`已命名（${Array.from(result.title).length} 字，写回重试 ${i + 1} 次）`)
          return true
        }
      }
      writeLog('名字已生成，但写回任务失败（OSS 或同步冲突，稍后补扫会重试）')
      return false
    } catch (e) {
      const err = e as AiTitleError
      aiElapsedMs += err?.elapsedMs ?? 0
      usage = mergeAiUsage(usage, err?.usage ?? null)
      // Key 无效或模型不支持这类输入：重试也不会变好，直接放弃（保留标记，等下次配置修正）。
      // 但这种情况必须提示一次——否则用户只会看到「任务一直没有名字」，完全不知道原因。
      if (err?.kind === 'auth') {
        writeLog(`失败：${kindLabel(err.kind)}`)
        if (!warnedAuth) {
          warnedAuth = true
          void useUiStore().toast('AI 起名失败：API Key 无效或无权限，请在设置页检查', 'error')
        }
        return false
      }
      if (err?.kind === 'model') {
        writeLog(`失败：${kindLabel(err.kind)}`)
        if (!warnedModel) {
          warnedModel = true
          void useUiStore().toast('AI 起名失败：当前模型不支持这类内容（纯图片任务需要能看图的模型）', 'error')
        }
        return false
      }
      if (attempts > RETRY_DELAYS_MS.length) {
        writeLog(`失败：${kindLabel(err?.kind)}（已重试 ${attempts - 1} 次仍不行）`)
        return false
      }
      await sleep(RETRY_DELAYS_MS[attempts - 1])
      // 重试前再确认一次任务状态：可能已被用户手动命名或删除
      const fresh = findTask(taskId)
      if (!fresh || (fresh.name ?? '').trim()) {
        writeLog('取消：任务已被手动命名或删除（本轮已产生的用量照实记录）')
        return false
      }
      if (aiDisabled()) {
        writeLog('取消：AI 起名开关被关闭')
        return false
      }
    }
  }
}

/** 排队给某条任务起名（同一个任务不会重复排队；串行执行，避免并发打爆） */
export function scheduleTitleNaming(taskId: string): void {
  if (!taskId) return
  if (namingInFlight.has(taskId) || queuedIds.has(taskId)) return
  queuedIds.add(taskId)
  chain = chain
    .then(async () => {
      queuedIds.delete(taskId)
      namingInFlight.add(taskId)
      try {
        await runOne(taskId)
      } catch {
        /* 单条失败不影响后续队列 */
      } finally {
        namingInFlight.delete(taskId)
      }
    })
    .catch(() => {})
}

/** 补名扫描：打开页面 / 同步轮询时调用；内部限频，只有「带标记 + 24 小时内 + 名字仍空」才会被捡起 */
export async function scanPendingTaskTitles(): Promise<void> {
  if (scanRunning) return
  const auth = useAuthStore()
  if (!auth.token || !auth.creds || !isAiConfigured(auth.creds)) return
  if (aiDisabled()) return
  if (Date.now() - lastScanAt < SCAN_MIN_INTERVAL_MS) return
  scanRunning = true
  lastScanAt = Date.now()
  try {
    // 开关未知时先确认一次：避免用户关了开关、打开页面又偷偷发请求
    if (aiEnabled === null) await refreshAiEnabled()
    if (aiDisabled()) return
    const now = Date.now()
    const candidates = useTasksStore()
      .all.filter(
        (t) =>
          t.aiNamePending === true &&
          !(t.name ?? '').trim() &&
          now - new Date(t.createdAt).getTime() <= SCAN_WINDOW_MS,
      )
      .slice(0, SCAN_MAX_PER_ROUND)
    for (const t of candidates) scheduleTitleNaming(t.id)
  } catch {
    /* 扫描失败不影响同步轮询 */
  } finally {
    scanRunning = false
  }
}

/** 登出/切账号：清空内部缓存与队列，避免把上一个账号的任务 id 带到下一个账号 */
export function resetAiNamingState(): void {
  aiEnabled = null
  prefsCheckedAt = 0
  lastScanAt = 0
  warnedAuth = false
  warnedModel = false
  namingInFlight.clear()
  queuedIds.clear()
  chain = Promise.resolve()
}
