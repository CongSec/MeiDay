import { ref } from 'vue'
import { api, ApiError, type SyncStateItem } from '@/api/client'
import { useAuthStore } from '@/stores/auth'
import { useProjectsStore } from '@/stores/projects'
import { useTasksStore } from '@/stores/tasks'
import { useStatsStore } from '@/stores/stats'
import { idbGet, idbPut } from '@/utils/idb'
import { flushPendingSyncReports } from '@/utils/syncReport'
import { drainPendingTasks, forcePendingTasksNextRound, hasUnfinishedPendingTasks } from './usePendingTasks'
import { refreshAiEnabled, scanPendingTaskTitles } from '@/utils/aiNaming'

/**
 * 同步协调轮询：每隔固定间隔向中心服务器查询"总版本号 + 变更列表"，
 * 有变化时只从 OSS 拉取变化的资源并与本地合并（沿用现有 updatedAt + CAS 逻辑）。
 *
 * - 纯 2 秒轮询（无 SSE）：十几人在线时峰值约 7~8 req/s，2h4g 服务器无压力；
 * - 稳态只发一个请求：远程任务认领（claim）不再每轮都发，而是看 /api/sync/state
 *   响应里的 pending_remote 标记（该账号是否还有待认领的远程任务）——标记为假时不认领，
 *   普通账号每轮轮询就只剩 /api/sync/state 这一个请求；本地若还有 ack/fail 没回收成功
 *   （hasUnfinishedPendingTasks），也会补跑一轮，保证回执不会被静默丢弃；
 * - 上报(报告变更)与拉取分离：本端先补报离线期间的待发上报，再判断是否需要拉取，
 *   避免把自己刚上报的变更再拉回来一次；
 * - 失败退避：网络/后端不可达时逐步拉长间隔（最多 30s），恢复后立即重试；
 * - 后台标签页放慢到 15s 轮询，回到前台立即同步一次。
 */

const POLL_INTERVAL_MS = 2000
const MAX_BACKOFF_MS = 30_000
const HIDDEN_INTERVAL_MS = 15_000
/** 追平门闩兜底：进入追平状态超过该时长仍未完成（如单个项目持续拉取失败），强制收敛一次，
 *  避免门闩永久卡死自动写回（今日对账 / 归档 / 物化落盘等）——此时数据可能未完全追平，
 *  但 reconcile 的 fullyLoaded 保守保留兜底，行为回退到修复前「按加载时写回」的水平。 */
const CATCH_UP_TIMEOUT_MS = 90_000
const VERSION_KEY_PREFIX = 'sync:version:'

const active = ref(false)
let timer: number | undefined
let stopped = false
let intervalMs = POLL_INTERVAL_MS
/** 本次追平门闩的启动时刻（startSyncPoll 时记录，用于超时兜底强制收敛） */
let catchUpStartedAt = 0

function versionKey(username: string): string {
  return `${VERSION_KEY_PREFIX}${username}`
}

async function loadVersion(username: string): Promise<number> {
  return (await idbGet<number>('kv', versionKey(username))) ?? 0
}

async function saveVersion(username: string, v: number): Promise<void> {
  // 版本 0 无需写入（新用户）；只有真正有版本号才持久化
  if (v > 0) await idbPut('kv', versionKey(username), v)
}

/** 全量同步：与手动刷新一致，拉全部项目 + 统计 + profile 合并。
 *  返回是否全部拉取成功（有项目失败时不推进游标，下一轮重试）。 */
async function fullSync(): Promise<boolean> {
  const projects = useProjectsStore()
  const tasks = useTasksStore()
  const stats = useStatsStore()
  await projects.flushProfile()
  await projects.load()
  await stats.load()
  // 今日任务跨项目顺序表：独立小文件，随全量同步一并刷新。
  // loadTodayOrder 出错会抛出（不再静默吞）：此时不推进游标、下一轮重试，
  // 避免「today_order 变更被消费但内容没拉到 → 本端顺序永久陈旧」。
  try {
    await tasks.loadTodayOrder()
  } catch (e) {
    console.error('全量同步：今日顺序加载失败（不推进游标，下轮重试）', e)
    return false
  }
  const projectIds = [...projects.projects.map((p) => p.id)]
  // 本地缓存不完整（全新设备/首登/缓存被清）时无法判断哪些项目今日有任务：
  // 必须全量同步所有项目，否则即使服务端要求全量，今日视图/侧栏角标仍是空的，
  // 直到手动点开项目才拉取数据。已有完整缓存时只刷「今日相关」项目，
  // 避免每次全量同步都下载所有项目（几百个项目时数据包/内存开销巨大）。
  const cachedIds = await tasks.loadFromIdb(projectIds)
  const fullyCached = projectIds.every((id) => cachedIds.includes(id))
  const ids = fullyCached
    ? [...new Set([...tasks.todayRelevantProjectIds(projectIds)])]
    : projectIds
  const failed = await tasks.syncAll(ids)
  return failed === 0
}

/** 按变更列表只拉变化的资源；返回是否全部拉取成功。
 *  单资源失败不中断其它资源，但调用方应据此不推进游标，下一轮重试失败资源。 */
async function pullChanges(changes: SyncStateItem[]): Promise<boolean> {
  const projects = useProjectsStore()
  const tasks = useTasksStore()
  const stats = useStatsStore()
  const seen = new Set<string>()
  const pulledPids = new Set<string>()
  let allOk = true
  for (const c of changes) {
    const key = `${c.res_type}:${c.project_id ?? ''}`
    if (seen.has(key)) continue
    seen.add(key)
    try {
      switch (c.res_type) {
        case 'profile':
          await projects.load()
          break
        case 'tasks': {
          if (c.project_id) {
            pulledPids.add(c.project_id)
            await tasks.syncProject(c.project_id)
          }
          break
        }
        case 'trash': {
          if (c.project_id) await tasks.loadTrash(c.project_id, true)
          break
        }
        case 'repeats': {
          if (c.project_id) {
            pulledPids.add(c.project_id)
            // force=true：会话内可能已加载过该项目的重复模板，必须强制重拉，
            // 否则别的端删除的规则会一直留在内存里，下一次 saveRepeats 就把
            // 已删除规则并集写回（R4 复活路径）
            await tasks.loadRepeats(c.project_id, true)
          }
          break
        }
        case 'stats':
          await stats.load()
          break
        case 'today_order':
          await tasks.loadTodayOrder()
          break
        default:
          break
      }
    } catch (e) {
      const err = e as { code?: string | number; status?: number }
      // 远端文件不存在等：保留本地，视为无需处理
      if (err.code === 'NoSuchKey' || err.status === 404 || err.code === 'NoSuchBucket') continue
      // 其它错误：记录但继续拉剩余资源；游标不推进，下一轮会重试该资源
      allOk = false
      console.error('同步拉取失败', c.res_type, c.project_id, e)
    }
  }
  // 拉取到 tasks/repeats 变更后立即执行到期物化：避免「repeats 已拉新、但物化要等到
  // 全量同步/跨天定时器才执行」的时序窗口——窗口内若有陈旧缓存/其它端数据，
  // 可能把同一重复日物化出第二条（重复任务 Bug）。物化内部有串行锁 + 幂等去重，安全可重复调用。
  if (pulledPids.size) {
    for (const pid of pulledPids) {
      try {
        // forceRefresh=true：物化前强制对账远端 repeats，绝不在已删除规则（墓碑）的
        // 陈旧内存上物化任务 / 把规则写回（R4）
        await tasks.materializeRepeats(pid, true)
      } catch (e) {
        // 单个项目物化失败不阻断后续资源；游标不推进，下一轮重试
        allOk = false
        console.error('拉取后物化失败', pid, e)
      }
    }
  }
  return allOk
}

/** 单次轮询：补报待发变更 -> 查版本 -> 拉变化 -> 全部成功才推进游标 */
async function pollOnce(): Promise<boolean> {
  const auth = useAuthStore()
  if (!auth.token || !auth.username) {
    stopSyncPoll()
    return true
  }
  try {
    // 1) 先把本地（含离线期间）的待发上报补报给中心服务器
    const reported = await flushPendingSyncReports(auth.username)
    // 1.6) BUG-1 修复：提醒清单待报补报——上报失败/离线期间标记保留，网络恢复后
    //      随轮询自动重试，避免"设了提醒却因一次请求失败永久缺失"
    const tasks = useTasksStore()
    await tasks.flushReminderSyncIfPending()
    // 1.6) 今日顺序表补传：拖拽/对账写云失败（缺凭证、网络抖动、CAS 连撞）时本地已标 dirty，
    //      这里每轮自动重试一次，成功后清脏标记——避免「本地是新手动顺序、云端还是旧值」长期不一致
    if (tasks.todayOrderDirty) void tasks.saveTodayOrderNow()
    // 只用于"按 id 精确排除本端刚上报的事件"。**绝不能**用服务端返回的 version(MAX(id))
    // 抬高本地游标：那会连带跳过 (本地游标, MAX] 区间内其它设备刚产生、本端尚未拉取的
    // 事件，而它们已被视为"已消费"，后端不会再补发 → 该端永久陈旧。
    const selfIds = new Set<number>(reported?.ids ?? [])
    let cur = await loadVersion(auth.username)
    // 2) 查询服务端版本与变更；未读公告已合并进同一响应（无需再单独请求）
    const state = await api.getSyncState(cur)
    // 2.5) 远程任务投递：认领「消息通知回调带项目名」暂存在服务端的任务并写进 OSS。
    //      只有网页端/APP 会调用（桌面小组件只读，不引入本模块）；服务端原子认领 +
    //      60 秒租约保证同一行只会被一个端拿到，多端同时在线也不会重复写入。
    //      这里不再每轮都发 claim：pending_remote 为假且本地没有未回收的回执时直接跳过，
    //      稳态下每轮只剩上面那一个 state 请求（多端各持一票的是服务端标记，互不影响）。
    //      老版本服务器不返回该字段（undefined）时退回「每轮都问」，行为与升级前一致。
    //      认领失败不阻断后续同步：真正的失败由服务端计数并在超限后发邮件通知。
    if (state.pending_remote !== false || hasUnfinishedPendingTasks()) {
      if (state.pending_remote === undefined) forcePendingTasksNextRound()
      await drainPendingTasks()
    }
    // AI 起名补扫：只捡「带标记 + 24 小时内新建 + 名字仍空」的任务（内部限频，每轮成本极低）
    void scanPendingTaskTitles()
    let pulledAll = true
    let cursor = cur
    if (state.full_sync) {
      pulledAll = await fullSync()
      cursor = state.version
    } else if (state.version > cur && cur > 0) {
      // 本端刚上报的事件（自己已写入 OSS）跳过，其余照常增量拉取
      const others = state.changes.filter((c) => !selfIds.has(c.id))
      pulledAll = others.length ? await pullChanges(others) : true
      // 游标只能推进到“实际拉取到的最后一条事件 id”，不能直接用总版本号：
      // 服务端每次最多返回 _STATE_LIMIT(200) 条，若待处理事件超过 200 条（长时间
      // 离线连发 / 新设备首次登录），直接用 state.version 会跳过中间未拉取的事件，
      // 造成跨设备同步漏变更。推进到最后一条实际处理的事件 id，下一轮继续拉剩余部分。
      // 必须用未过滤的 state.changes：本端自己的事件也要越过，否则会一直重问同一批。
      cursor = state.changes.length ? state.changes[state.changes.length - 1].id : state.version
    } else if (state.version > cur) {
      // 全新设备（本地无版本游标 cur=0）：本地没有任何缓存，无法判断哪些项目今日有任务，
      // 必须全量加载所有项目的任务文件（渐进分批），否则今日视图/侧栏角标为空，
      // 直到手动点开项目才从 OSS 拉取数据。加载成功后才对齐版本游标。
      const projects = useProjectsStore()
      const tasks = useTasksStore()
      await tasks.loadAllProgressive([...projects.projects.map((p) => p.id)])
      // 顺序表同样必须拿到权威值：失败则不推进游标（下轮重试），否则本端顺序会永久陈旧
      try {
        await tasks.loadTodayOrder()
      } catch (e) {
        console.error('新设备首同步：今日顺序加载失败（不推进游标，下轮重试）', e)
        return false
      }
      cursor = state.version
    }
    // 3) 只有全部拉取成功才推进本地版本游标；失败则不推进，下一轮重试失败资源
    if (pulledAll) await saveVersion(auth.username, cursor)
    // 3.5) F0/F1：检测到「无积压变更且本轮全部拉取成功」= 追平完成 → 执行最终对账 +
    //    收敛被延迟的自动写回 + 重放未落盘保存。full_sync（全量同步）与全新设备（cur=0，
    //    全量加载）同样视为已追平；本轮还有积压则保持门闩，下轮继续追平。
    //    兜底：追平长期未完成（如单个项目持续失败）时按超时强制收敛一次。
    const catchUpOverdue = Date.now() - catchUpStartedAt > CATCH_UP_TIMEOUT_MS
    if (
      catchUpOverdue ||
      (pulledAll && (state.full_sync || cur === 0 || state.changes.length === 0))
    ) {
      await tasks.finalizeSyncCatchUp()
    }
    // 4) 有未读公告时派发事件，通知主界面弹窗（弹窗中用户逐条阅读时由主界面去重，
    //    避免正在看的公告被打断；弹完后下一轮轮询自动接上新的未读）
    if (state.announcements && state.announcements.length) {
      window.dispatchEvent(new CustomEvent('st:announcements', { detail: state.announcements }))
    }
    return true
  } catch (e) {
    if (e instanceof ApiError && e.status === 401) {
      stopSyncPoll()
      return true
    }
    return false
  }
}

async function tick(): Promise<void> {
  if (stopped) return
  const ok = await pollOnce()
  intervalMs = ok ? POLL_INTERVAL_MS : Math.min(intervalMs * 2, MAX_BACKOFF_MS)
  if (stopped) return
  const delay = document.hidden ? HIDDEN_INTERVAL_MS : intervalMs
  timer = window.setTimeout(tick, delay)
}

/** 启动轮询（幂等）。立即同步一次（补报离线期间的待发上报、落后过多时全量补拉），
 *  再进入 2 秒周期轮询。新设备(cur=0)启动时会全量加载所有项目任务（见 pollOnce）。 */
export function startSyncPoll(): void {
  const auth = useAuthStore()
  if (!auth.username || !auth.token) return
  if (active.value) return
  stopped = false
  active.value = true
  intervalMs = POLL_INTERVAL_MS
  // AI 起名总开关：登录/刷新后先确认一次（缓存 5 分钟），避免关掉开关后仍发请求
  void refreshAiEnabled()
  // F0/F1：进入追平状态——首轮轮询及后续逐批追平期间，加载/同步路径的自动写回
  //（今日顺序对账、归档、物化、自愈、合并写回）一律推迟，追平完成由 finalizeSyncCatchUp 收敛
  catchUpStartedAt = Date.now()
  useTasksStore().setSyncCatchingUp()
  void (async () => {
    const ok = await pollOnce()
    intervalMs = ok ? POLL_INTERVAL_MS : Math.min(intervalMs * 2, MAX_BACKOFF_MS)
    if (!stopped) timer = window.setTimeout(tick, intervalMs)
  })()
}

/** 停止轮询（登出 / 会话失效时调用） */
export function stopSyncPoll(): void {
  stopped = true
  active.value = false
  if (timer !== undefined) window.clearTimeout(timer)
  timer = undefined
}

// 回到前台 / 网络恢复时立即同步一次，不等下一个周期
if (typeof window !== 'undefined') {
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && active.value) {
      if (timer !== undefined) window.clearTimeout(timer)
      timer = undefined
      void tick()
    }
  })
  window.addEventListener('online', () => {
    if (active.value) {
      intervalMs = POLL_INTERVAL_MS
      if (timer !== undefined) window.clearTimeout(timer)
      timer = undefined
      void tick()
    }
  })
}