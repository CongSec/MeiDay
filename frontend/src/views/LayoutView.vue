<script setup lang="ts">
import { computed, onMounted, onUnmounted, provide, reactive, ref } from 'vue'
import Sidebar from '@/components/Sidebar.vue'
import ProjectModal from '@/components/ProjectModal.vue'
import UploadIndicator from '@/components/UploadIndicator.vue'
import ImportModal from '@/components/ImportModal.vue'
import AppIcon from '@/components/AppIcon.vue'
import CloudStatus from '@/components/CloudStatus.vue'
import { useAuthStore } from '@/stores/auth'
import { useProjectsStore } from '@/stores/projects'
import { useTasksStore } from '@/stores/tasks'
import { useUiStore } from '@/stores/ui'
import { useRouter } from 'vue-router'
import { isDragging } from '@/utils/drag'
import { useSync } from '@/composables/useSync'
import { startSyncPoll, stopSyncPoll } from '@/composables/useSyncPoll'
import { ensureLegalCalendar } from '@/utils/legalWorkday'
import { api, type AnnouncementItem } from '@/api/client'
import AnnouncementModal from '@/components/AnnouncementModal.vue'
import VoiceCaptureCapsule from '@/components/VoiceCaptureCapsule.vue'
import { prearmVoiceCapture, voiceState } from '@/composables/useVoiceInput'
import type { Task } from '@/types'

const auth = useAuthStore()
const projects = useProjectsStore()
const tasks = useTasksStore()
const ui = useUiStore()
const router = useRouter()
const { syncing, syncNow } = useSync()

const needsUnlock = ref(false)
const unlockPw = ref('')
const rememberPw = ref(true)
const unlockErr = ref('')
const unlocking = ref(false)
const projectModalOpen = ref(false)
const importModalOpen = ref(false)

/** OSS 错误弹窗「重试」：关闭弹窗后立即重新同步，弱网恢复后无需重启 App */
function retryOss() {
  ui.closeOssError()
  void syncNow()
}

/** 手机端头部「新建任务/导入」动作：由当前子视图（今日/项目）注册；设置/回收站等页不显示 */
const mobileActions = reactive({
  newTask: null as (() => void) | null,
  /** 长按加号：语音新建（同样由今日/项目视图注册，上下文不同决定默认时间） */
  voiceNewTask: null as (() => void) | null,
  /** 手机端头部标题：当前视图/项目名称（替代固定的 MeiDay 图标与名称） */
  title: '',
})
provide('mobile-actions', mobileActions)

/** ---- 手机右滑手势：全局任意位置向右轻滑打开侧栏，抽屉打开时在右侧遮罩左滑关闭 ---- */
/** ---- 下拉刷新：页面滚动到顶部后向下拉动触发同步 ---- */
let touchStartX = 0
let touchStartY = 0
let touchStartAt = 0
let swipeOpen = false
let pullTracking = false
let pullY = 0

/** 打开侧栏的最小横向滑动距离（“轻滑”即可触发） */
const SWIPE_OPEN_DIST = 28
/** 判定为横向手势（区别于纵向滚动）的 dx 下限：超过即 preventDefault 阻断浏览器手势 */
const SWIPE_HORIZONTAL_DIST = 20
/** 允许的最大滑动时长（ms）：超过则视为慢拖，不触发开侧栏 */
const SWIPE_MAX_DURATION = 800
/** 下拉刷新的“开始接管”最小下拉距离(px)：小于它不拦截滚动，避免向下滚动列表时轻微抖动误触发刷新 */
const PULL_ENGAGE_DIST = 10
/** 下拉刷新只接管“快速下拉”：触摸后 300ms 内开始下移才算滚动；长按任务(≥300ms)后拖动属于拖拽排序，不触发刷新 */
const PULL_ENGAGE_MS = 300

/** 下拉刷新指示状态 */
const refreshState = ref<'idle' | 'pulling' | 'ready' | 'refreshing'>('idle')
const pullDist = ref(0)
const mainPull = computed(() => (refreshState.value === 'idle' ? 0 : pullDist.value))
/** 主滚动容器；transform 仅在拉动/刷新期间生效，避免影响弹窗 fixed 定位 */
const mainStyle = computed(() =>
  refreshState.value === 'idle' ? {} : { transform: `translateY(${mainPull.value}px)` },
)
const mainEl = ref<HTMLElement | null>(null)

/** 触摸点是否落在拖拽手柄等由 JS 全权控制的手势区 */
function isGestureHandle(el: EventTarget | null): boolean {
  return !!el && el instanceof HTMLElement && !!el.closest('.drag-handle')
}

/** 触摸点是否在弹窗内（任务编辑/项目/导入/附件预览等 fixed inset-0 z-50 遮罩）：
 *  弹窗内不允许下拉刷新或边缘滑动手势，避免编辑滚动时误触同步/侧栏。 */
function isInsideModal(el: EventTarget | null): boolean {
  return !!el && el instanceof HTMLElement && !!el.closest('.fixed.inset-0.z-50')
}

/** 触摸点是否在横向滚动容器内（日志表格）：内部由组件接管左右拖拽，不触发开侧栏/下拉刷新 */
function isInsideHScroll(el: EventTarget | null): boolean {
  return !!el && el instanceof HTMLElement && !!el.closest('.h-scroll')
}

/** 是否移动端布局（<1024px）：桌面端侧栏常驻，不参与边缘滑动手势 */
function isMobileLayout(): boolean {
  return window.matchMedia('(max-width: 1023px)').matches
}

/** 触摸点是否落在可交互控件上（按钮/链接/输入框等）：
 *  这些区域不做 touchstart 拦截，保证汉堡按钮等点击正常。 */
function isInteractive(el: EventTarget | null): boolean {
  if (!el || !(el instanceof HTMLElement)) return false
  return !!el.closest(
    'button, a, input, select, textarea, label, [role="button"], [contenteditable]',
  )
}

/** 是否允许“全局右滑开侧栏”：移动端、抽屉关闭、任意位置、非拖拽手柄/非同步中/非弹窗内 */
function canSwipeOpen(e: TouchEvent): boolean {
  return (
    isMobileLayout() &&
    !ui.drawerOpen &&
    !syncing.value &&
    !isGestureHandle(e.target) &&
    !isInsideModal(e.target) &&
    !isInsideHScroll(e.target)
  )
}

/** 浏览器原生“返回/前进/退出网页”手势区：这一窄条直接拦截 touchstart，
 *  抢在浏览器把滑动当成返回手势之前声明由页面处理，Chrome 就不会导航走。 */
const EDGE_BACK_ZONE = 24

function onDrawerTouchStart(e: TouchEvent) {
  const t = e.touches[0]
  if (!t) return
  touchStartX = t.clientX
  touchStartY = t.clientY
  touchStartAt = Date.now()
  const onHandle = isGestureHandle(e.target)
  const inModal = isInsideModal(e.target)
  const inHScroll = isInsideHScroll(e.target)
  // 全局右滑开侧栏：抽屉关闭、移动端、任意位置、非拖拽手柄/非同步中/非弹窗内
  swipeOpen = canSwipeOpen(e)
  // 关键：在浏览器“返回/前进”的原生手势窄条内（非交互控件上）提前拦截 touchstart，
  // 主动声明“这块区域由页面处理”，避免浏览器在咱们 touchend 开侧栏之前就把页面导航走。
  if (swipeOpen && t.clientX < EDGE_BACK_ZONE && !isInteractive(e.target)) {
    if (e.cancelable) e.preventDefault()
  }
  // 横向滚动容器内（日志表格）：左边缘同样拦截浏览器返回手势，交给我们自己拖拽
  if (inHScroll && t.clientX < EDGE_BACK_ZONE && !isInteractive(e.target)) {
    if (e.cancelable) e.preventDefault()
  }
  pullY = mainEl.value?.scrollTop ?? 0
  // 下拉刷新：抽屉关闭、页面滚动到顶部、非拖拽手柄/非同步中/非弹窗内
  pullTracking =
    !ui.drawerOpen &&
    refreshState.value !== 'refreshing' &&
    !syncing.value &&
    !!mainEl.value &&
    mainEl.value.scrollTop <= 0 &&
    !onHandle &&
    !inModal &&
    !inHScroll
}

function onDrawerTouchMove(e: TouchEvent) {
  const t = e.touches[0]
  if (!t) return
  const dx = t.clientX - touchStartX
  const dy = t.clientY - touchStartY
  // 全局右滑：一旦出现明确横向意图（dx>阈值且横向占优）就阻止浏览器返回/前进手势。
  // 阈值不宜过小，避免纵向滚动时的横向抖动把页面滚动打断。
  if (swipeOpen && dx > SWIPE_HORIZONTAL_DIST && Math.abs(dx) > Math.abs(dy)) {
    if (e.cancelable) e.preventDefault()
  }
  // 左滑关闭：抽屉打开时，一旦出现明确向左意图（dx<-阈值且横向占优）同样阻止浏览器默认手势，
  // 保证左滑关闭流畅，也不会误触浏览器返回/前进手势。
  if (ui.drawerOpen && dx < -SWIPE_HORIZONTAL_DIST && Math.abs(dx) > Math.abs(dy)) {
    if (e.cancelable) e.preventDefault()
  }
  // 下拉刷新：页面顶部向下拉动（仅接管触摸后 300ms 内的“快速下拉”，
  // 长按任务 ≥300ms 再拖动属于拖拽排序，不再触发刷新）
  if (
    !isDragging() &&
    pullTracking &&
    Date.now() - touchStartAt < PULL_ENGAGE_MS &&
    dy > PULL_ENGAGE_DIST &&
    Math.abs(dy) > Math.abs(dx) &&
    (mainEl.value?.scrollTop ?? pullY) <= pullY
  ) {
    if (e.cancelable) e.preventDefault()
    const dist = Math.min(dy * 0.45, 90)
    pullDist.value = dist
    refreshState.value = dist >= 60 ? 'ready' : 'pulling'
  }
}

async function onDrawerTouchEnd(e: TouchEvent) {
  const t = e.changedTouches[0]
  if (!t) return
  const dx = t.clientX - touchStartX
  const dy = t.clientY - touchStartY
  const dt = Date.now() - touchStartAt
  const horizontal = Math.abs(dx) >= Math.abs(dy)
  // 长按拖拽中（任务整卡拖动）不触发开侧栏/下拉刷新，交给 vue-draggable-plus 处理
  const dragging = isDragging()

  if (!dragging) {
    // 全局右滑开侧栏（任意位置向右轻滑即开）/ 抽屉打开时左滑关闭（侧栏内或遮罩上均可）
    if (swipeOpen && horizontal && dx > SWIPE_OPEN_DIST && dt <= SWIPE_MAX_DURATION) {
      ui.openDrawer()
    } else if (ui.drawerOpen && horizontal && dx < 0 && dt <= SWIPE_MAX_DURATION) {
      ui.closeDrawer()
    }

    // 下拉刷新：松手时达到阈值即触发同步
    if (pullTracking) {
      if (refreshState.value === 'ready' && !syncing.value) {
        refreshState.value = 'refreshing'
        pullDist.value = 44
        void doRefresh()
      } else {
        refreshState.value = 'idle'
        pullDist.value = 0
      }
    }
  }

  pullTracking = false
  swipeOpen = false
}

/** 下拉刷新触发同步：同步结束后收起指示器 */
async function doRefresh() {
  await syncNow()
  refreshState.value = 'idle'
  pullDist.value = 0
}

onUnmounted(() => {
  document.removeEventListener('touchstart', onDrawerTouchStart)
  document.removeEventListener('touchmove', onDrawerTouchMove)
  document.removeEventListener('touchend', onDrawerTouchEnd)
  window.removeEventListener('st:announcements', onAnnouncementsEvent)
  // 离开主界面（登出/跳登录）即停止同步轮询
  stopSyncPoll()
  // 别让还没触发的「长按判定 / 预热开麦」计时在页面卸载后把麦克风打开
  clearFabHold()
  clearFabPrearm()
})

onMounted(async () => {
  document.addEventListener('touchstart', onDrawerTouchStart, { passive: false })
  document.addEventListener('touchmove', onDrawerTouchMove, { passive: false })
  document.addEventListener('touchend', onDrawerTouchEnd, { passive: true })
  // 在线期间新公告：由同步轮询（useSyncPoll）每 2 秒查询后派发事件驱动弹窗
  window.addEventListener('st:announcements', onAnnouncementsEvent)
  if (auth.token && !auth.userKey) {
    try {
      const me = await auth.fetchMe()
      if (me.hasCreds) {
        const unlocked = await auth.tryAutoUnlock()
        needsUnlock.value = !unlocked
        if (needsUnlock.value) return
      }
    } catch {
      // 区分两类失败:
      // - 401(会话失效/被挤下线):request() 已清 token 并触发 st:unauthorized → 走登出/跳登录,
      //   此时 auth.token 已为空,不能拿陈旧凭证离线解锁;
      // - 服务器不可达(超时/断连/拒绝):token 仍在,尝试本地离线解锁(记住的密码 + 缓存凭证密文)。
      //   成功则照常 bootstrap(离线模式:轮询失败退避、云朵显示感叹号,恢复后自动重登);
      //   失败(无缓存/记住的密码过期)则弹解锁框,输入密码后仍可先尝试本地离线解锁。
      if (!auth.token) return
      const offline = await auth.tryOfflineUnlock()
      if (!offline) {
        needsUnlock.value = true
        return
      }
    }
  }
  await bootstrap()
})

async function bootstrap() {
  // F0/F1：进入追平状态——bootstrap 的加载/同步期自动写回（今日顺序对账、归档、物化、自愈）
  // 一律推迟，由 useSyncPoll 追平完成后的 finalizeSyncCatchUp 统一收敛
  tasks.setSyncCatchingUp()
  await projects.load()
  // 恢复全部真实项目缓存，侧栏角标/今日计数在进入今日视图前也准确
  await tasks.loadFromIdb([...projects.projects.map((p) => p.id)])
  // 今日任务跨项目顺序表：先恢复本地缓存（保住手动拖拽位置），再条件 GET OSS 合并。
  // 失败不再中断启动：保持本地手动顺序（todayOrderLoaded 由 loadTodayOrder 内部置位），
  // 由同步轮询重试（轮询会因失败不推进游标，下轮重拉）。
  await tasks.loadTodayOrder().catch((e) => {
    console.warn('启动时加载今日顺序失败（保留本地顺序，等待轮询重试）', e)
  })
  // 登录/自动解锁完成后启动同步协调轮询（幂等）。首轮 pollOnce 立即执行，
  // 会把未读公告一并带回（已合并进 /api/sync/state），经 st:announcements 事件弹窗。
  startSyncPoll()
  // 预取今年/明年的法定节假日安排（重复任务「每个法定工作日」用），失败静默走内置兜底
  void ensureLegalCalendar(new Date().getFullYear())
  void ensureLegalCalendar(new Date().getFullYear() + 1)
}

/** ---- 中心公告：登录后逐条弹窗 ---- */
const unreadAnn = ref<AnnouncementItem[]>([])
const annIndex = ref(0)
const annVisible = ref(false)
const annBusy = ref(false)

/** 展示一批未读公告（id 升序）。正在逐条弹窗中时不打断：用户看完当前一批后，
 *  下一轮同步轮询会再次派发事件，自动接上剩余/新增的未读。 */
function showAnnouncements(items: AnnouncementItem[]) {
  if (annVisible.value) return
  if (!items.length) return
  unreadAnn.value = items
  annIndex.value = 0
  annVisible.value = true
}

/** 同步轮询发现新公告时派发的事件（useSyncPoll 每 2 秒查询一次，
 *  未读公告已合并进 /api/sync/state 响应） */
function onAnnouncementsEvent(e: Event) {
  const detail = (e as CustomEvent<AnnouncementItem[]>).detail
  if (Array.isArray(detail)) showAnnouncements(detail)
}

/** 当前弹窗的公告（由模板按 annIndex 取） */
const currentAnnouncement = computed(() => unreadAnn.value[annIndex.value])

async function onAnnRead() {
  if (annBusy.value) return
  const cur = currentAnnouncement.value
  if (!cur) return
  annBusy.value = true
  try {
    await api.markAnnouncementRead(cur.id)
  } catch {
    /* 已读标记失败静默：本地照常推进，避免卡住用户 */
  } finally {
    annBusy.value = false
  }
  if (annIndex.value < unreadAnn.value.length - 1) {
    annIndex.value++
  } else {
    annVisible.value = false
  }
}

async function onUnlock() {
  if (!unlockPw.value) return
  unlocking.value = true
  unlockErr.value = ''
  try {
    // 先尝试本地离线解锁（服务器不可达/记住的密码过期时,只要本地有缓存凭证,
    // 输入正确密码即可离线解密出 OSS 凭证进入系统）;失败再回退服务器登录。
    const offline = await auth.tryOfflineUnlock(unlockPw.value)
    if (!offline) {
      await auth.login(auth.username, unlockPw.value, rememberPw.value)
    }
    unlockPw.value = ''
    needsUnlock.value = false
    await bootstrap()
  } catch (e) {
    unlockErr.value = (e as Error).message || '解锁失败'
  } finally {
    unlocking.value = false
  }
}

async function openProject(id: string) {
  ui.closeDrawer()
  await router.push(`/project/${id}`)
  try {
    await tasks.loadProject(id)
  } catch (e) {
    ui.toast((e as Error).message || "任务加载失败，请检查网络或 OSS 配置", "error")
  }
}

function newProject() {
  ui.closeDrawer()
  projectModalOpen.value = true
}

async function onImported(list: Task[]) {
  const subCount = list.reduce((n, t) => n + t.subtasks.length, 0)
  // 确认式导入：涉及项目的任务全部落盘成功才提示（失败时 store 已回滚并弹错误提示）
  const ok = await tasks.bulkAddConfirmed(list)
  if (ok) ui.toast(`已导入 ${list.length} 个任务${subCount ? `（含 ${subCount} 个子任务）` : ''}`)
}

/** ---- 右下角悬浮加号：短按=普通新建，长按=语音新建 ----
 * 开麦时机：**按住到「预热延迟」才开麦**，而不是按下就开。
 *  - 为什么不能按下就开：getUserMedia 一成功，系统就把本应用当成「正在录音」
 *    （iOS 会切音频会话、安卓会动音频焦点），正在播放的音乐会被压低或暂停。
 *    短按只是普通新建，本来就不该碰麦克风——用户按一次加号，音乐就停一次，体验很差；
 *  - 为什么不能等长按判定成立才开：安卓/WebView 上「申请麦克风 → 真的开始收音」有
 *    几十~几百毫秒延迟，那段声音补不回来，开头一两个字会丢；
 *  - 折中：普通点击（绝大多数 <150ms）在这段延迟内就松手了，麦克风完全不会被碰；
 *    真的按住到 250ms 才预热，此时距长按判定（450ms）还有 200ms，
 *    用户一般还没开口（还没看到胶囊/震动），开头基本不丢。
 * 长按判定只决定「要不要把这次按下当成语音」（显示胶囊、震动、进语音），不决定开麦时机。
 * 短按松手时，若预热已经开了麦，这段音频直接丢弃——不上传、不保存，普通新建照常。 */
const FAB_PREWARM_DELAY_MS = 250
const FAB_LONG_PRESS_MS = 450
let fabPrearmTimer: number | undefined
let fabHoldTimer: number | undefined
let fabLongFired = false

/** 语音会话进行中：加号让位给胶囊（同一块位置，视觉上就是加号长成了胶囊） */
const voiceActive = computed(() => voiceState.phase !== 'idle')

function clearFabHold() {
  if (fabHoldTimer !== undefined) {
    window.clearTimeout(fabHoldTimer)
    fabHoldTimer = undefined
  }
}

/** 撤掉「待预热」的计时：松手/取消后绝不能再在后台把麦克风打开 */
function clearFabPrearm() {
  if (fabPrearmTimer !== undefined) {
    window.clearTimeout(fabPrearmTimer)
    fabPrearmTimer = undefined
  }
  window.removeEventListener('pointerup', onFabWindowPointerUp)
  window.removeEventListener('pointercancel', onFabWindowPointerUp)
}

/** 兜底：指针若在按钮外抬起（指针捕获失效、被系统手势接管等），也要撤掉预热计时 */
function onFabWindowPointerUp() {
  clearFabPrearm()
}

function onFabPointerDown(e: PointerEvent) {
  if (e.pointerType === 'mouse' && e.button !== 0) return
  fabLongFired = false
  clearFabHold()
  clearFabPrearm()
  // 当前页面没注册语音入口（比如设置页）就什么都不做，别误触发
  if (!mobileActions.voiceNewTask) return
  // 把这根手指交给加号自己：手指稍微滑出按钮也不会被当成「离开」，长按判定不会丢
  try {
    ;(e.currentTarget as HTMLElement | null)?.setPointerCapture?.(e.pointerId)
  } catch {
    /* 个别环境不支持指针捕获，忽略 */
  }
  const pointerId = e.pointerId
  const startY = e.clientY
  // 先只计时、不动麦克风：短按在这之前就松手了，不该为一次普通新建去占用录音（会打断用户的音乐）
  fabPrearmTimer = window.setTimeout(() => {
    fabPrearmTimer = undefined
    if (!mobileActions.voiceNewTask) return
    // 顺带把起点高度交给语音层算「上滑取消」
    prearmVoiceCapture(pointerId, startY)
  }, FAB_PREWARM_DELAY_MS)
  window.addEventListener('pointerup', onFabWindowPointerUp)
  window.addEventListener('pointercancel', onFabWindowPointerUp)
  fabHoldTimer = window.setTimeout(() => {
    fabHoldTimer = undefined
    if (!mobileActions.voiceNewTask) return
    fabLongFired = true
    mobileActions.voiceNewTask()
  }, FAB_LONG_PRESS_MS)
}

function onFabPointerUp() {
  // 撤销「还可能要长按」的计时与「待预热」的计时；已经开起来的麦克风怎么收尾由
  // useVoiceInput 的窗口级监听负责（手指一旦上滑取消，落点未必还在按钮上，所以不能依赖这里）
  clearFabHold()
  clearFabPrearm()
}

function onFabClick() {
  // 长按已经进了语音，这次 click 不算“新建”
  if (fabLongFired) {
    fabLongFired = false
    return
  }
  mobileActions.newTask?.()
}
</script>

<template>
  <div class="h-full">
    <Sidebar @new-project="newProject" @open-project="openProject" @open-import="importModalOpen = true" />

    <div class="lg:ml-64 h-full flex flex-col">
      <header class="h-12 px-2 sm:px-4 flex items-center gap-1 sm:gap-2 bg-white border-b border-slate-100 lg:hidden">
        <button class="w-8 h-8 sm:w-9 sm:h-9 flex items-center justify-center rounded-lg text-slate-500 hover:bg-slate-100" @click="ui.openDrawer()"><AppIcon name="menu" :size="20" /></button>
        <span class="font-semibold text-sm sm:text-base min-w-0 truncate">{{ mobileActions.title || 'MeiDay' }}</span>
        <div class="ml-auto flex items-center gap-1 sm:gap-1.5">
          <CloudStatus />
        </div>
      </header>
      <!-- main 必须是定位上下文：任务卡里 sr-only 复选输入框是 position:absolute，
           若最近定位祖先为文档（ICB），它们会逃出 main 的 overflow 裁切、撑高
           documentElement 使窗口可滚动；点击底部复选框时浏览器滚动整个窗口，导致
           页面“自动滑动”/白屏错位。relative 让这些输入框以 main 为包含块并被其裁切。 -->
      <main
        ref="mainEl"
        class="relative flex-1 overflow-y-auto"
        :class="refreshState === 'pulling' ? '' : 'transition-transform duration-200'"
        :style="mainStyle"
      >
        <router-view @new-project="newProject" />
      </main>
    </div>

    <!-- 下拉刷新指示器（fixed 且 pointer-events-none，不遮挡操作） -->
    <div
      class="fixed top-0 inset-x-0 z-[45] flex justify-center pointer-events-none"
      :style="{ transform: `translateY(${refreshState !== 'idle' ? 6 : -64}px)` }"
    >
      <div class="mt-1 px-4 py-1.5 rounded-full bg-slate-900/90 text-white text-xs flex items-center gap-2 shadow-lg backdrop-blur">
        <span
          v-if="refreshState === 'refreshing'"
          class="inline-block w-3 h-3 border-2 border-white/30 border-t-white rounded-full animate-spin"
        />
        <span
          v-else
          class="inline-block text-sm leading-none transition-transform duration-150"
          :class="refreshState === 'ready' ? 'rotate-180' : ''"
        ><AppIcon name="arrow-down" :size="12" /></span>
        <span>
          {{ refreshState === 'refreshing' ? '正在同步…' : refreshState === 'ready' ? '松开立即同步' : '下拉刷新' }}
        </span>
      </div>
    </div>

    <div
      v-if="needsUnlock"
      class="fixed inset-0 z-50 bg-slate-900/55 backdrop-blur-sm flex items-center justify-center px-4"
    >
      <form
        class="modal-panel rounded-2xl p-6 w-full max-w-sm animate-modal-pop"
        @submit.prevent="onUnlock"
      >
        <div class="text-lg font-semibold mb-1">重新解锁</div>
        <div class="text-sm text-slate-500 mb-4">
          页面已刷新，安全凭证锁定。请再次输入密码以解密 OSS / 邮箱凭证（仅保存在内存中）。
        </div>
        <input
          v-model="unlockPw"
          type="password"
          name="password"
          autocomplete="current-password"
          placeholder="登录密码"
          class="w-full border rounded-lg px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-brand/50"
        />
        <label class="mt-2 flex items-center gap-2 text-xs text-slate-500 select-none">
          <input type="checkbox" v-model="rememberPw" class="accent-brand" />
          在浏览器中保存密码（7 天内刷新免重复输入）
        </label>
        <div v-if="unlockErr" class="mt-2 text-sm text-red-500">{{ unlockErr }}</div>
        <button
          type="submit"
          :disabled="unlocking"
          class="mt-4 w-full bg-brand text-white rounded-lg py-2 text-sm font-medium disabled:opacity-60"
        >
          {{ unlocking ? '解锁中…' : '解锁' }}
        </button>
      </form>
    </div>

    <ProjectModal v-model:open="projectModalOpen" />
    <ImportModal v-model:open="importModalOpen" @imported="onImported" />

    <!-- 中心公告：登录后逐条弹未读公告，全部看完才消失 -->
    <AnnouncementModal
      v-if="annVisible && currentAnnouncement"
      :title="currentAnnouncement.title"
      :content="currentAnnouncement.content"
      @read="onAnnRead"
    />


    <div v-if="ui.ossError" class="fixed inset-0 z-50 bg-slate-900/55 backdrop-blur-sm flex items-center justify-center px-4">
      <div class="modal-panel rounded-2xl p-6 w-full max-w-md animate-modal-pop">
        <div class="flex items-start gap-2">
          <span class="w-9 h-9 rounded-full bg-red-50 text-red-500 flex items-center justify-center shrink-0"><AppIcon name="alert" :size="20" /></span>
          <div class="flex-1">
            <div class="text-base font-semibold text-red-600">{{ ui.ossError.title }}</div>
            <div class="mt-1 text-sm text-slate-700">{{ ui.ossError.hint }}</div>
          </div>
        </div>

        <div class="mt-4 rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-slate-700">
          <div v-if="ui.ossError.bucket" class="pb-1">Bucket：<span class="font-mono text-amber-800">{{ ui.ossError.bucket }}</span>（Endpoint：{{ ui.ossError.endpoint }}）</div>
          <div v-if="ui.ossError.code" class="py-0.5">OSS 错误码：<span class="font-mono text-amber-800">{{ ui.ossError.code }}</span></div>
          <div v-if="ui.ossError.status" class="py-0.5">HTTP 状态：<span class="font-mono text-amber-800">{{ ui.ossError.status }}</span></div>
          <div v-if="ui.ossError.message" class="py-0.5 break-words">错误说明：<span class="font-mono text-amber-800">{{ ui.ossError.message }}</span></div>
          <div v-if="ui.ossError.request_id" class="pt-1 text-[11px] text-amber-500">RequestId：{{ ui.ossError.request_id }}</div>
        </div>

        <div class="mt-5 flex justify-end gap-2">
          <button
            class="px-4 py-2 rounded-lg text-sm font-medium border border-slate-300 text-slate-600 hover:bg-slate-100"
            @click="retryOss"
          >重试</button>
          <button
            class="px-4 py-2 rounded-lg text-sm text-white bg-red-500 hover:bg-red-600 font-medium"
            @click="ui.closeOssError()"
          >知道了</button>
        </div>
      </div>
    </div>
    <!-- 右下角圆形「新建任务」悬浮按钮（今日/项目视图注册后显示）：短按新建，长按语音新建。
         touch-action:none 是关键：手机上按住时手指 slightest 一动，浏览器会把这次触摸当成滚动接管，
         直接发 pointercancel 把录音掐断；声明这块区域不做浏览器手势，长按才稳。 -->
    <button
      v-if="mobileActions.newTask && !voiceActive"
      class="fixed bottom-6 right-6 z-40 h-14 w-14 touch-none rounded-full bg-brand text-white shadow-fab flex items-center justify-center btn-press hover:bg-brand-dark animate-fab-in"
      title="短按新建任务；长按说一句话智能新建"
      @pointerdown="onFabPointerDown"
      @pointerup="onFabPointerUp"
      @pointercancel="onFabPointerUp"
      @click="onFabClick"
      @contextmenu.prevent
    >
      <AppIcon name="plus" :size="26" :stroke-width="2" />
    </button>
    <!-- 语音输入胶囊：加号原地向左伸成一条声波+计时（无遮罩，页面照常可见） -->
    <VoiceCaptureCapsule />
    <!-- Toast 已移至 App.vue 全局渲染 -->
    <UploadIndicator />
  </div>
</template>



