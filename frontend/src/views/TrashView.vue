<script setup lang="ts">
import { computed, inject, onMounted, onUnmounted, ref, watch } from 'vue'
import { useAuthStore } from '@/stores/auth'
import { useProjectsStore } from '@/stores/projects'
import { useTasksStore } from '@/stores/tasks'
import { useUiStore } from '@/stores/ui'
import AppIcon from '@/components/AppIcon.vue'
import ConfirmDialog from '@/components/ConfirmDialog.vue'
import TaskModal from '@/components/TaskModal.vue'
import TimeCapsuleCalendar from '@/components/TimeCapsuleCalendar.vue'
import TimeCapsuleHeatmap from '@/components/TimeCapsuleHeatmap.vue'
import TimeCapsuleTrend from '@/components/TimeCapsuleTrend.vue'
import TimeCapsuleResources from '@/components/TimeCapsuleResources.vue'
import type JSZip from 'jszip'
import { deleteAttachments, downloadAttachment, formatSize } from '@/utils/attachments'
import { saveBlobToDevice, saveToastText } from '@/utils/saveBlob'
import { createOssClient } from '@/utils/oss'
import { dateKeyOf, formatTodayTitle, nowIso, taskTimeAnchor, todayKey } from '@/utils/time'
import { mergeRepeatProcessed } from '@/utils/repeat'
import { logAudit, logAttachmentDeletion, type AttachmentDeletionFile } from '@/utils/audit'
import { UNCATEGORIZED, type AttachmentMeta, type DeletedProject, type Project, type RepeatRule, type Task } from '@/types'

const auth = useAuthStore()
const projects = useProjectsStore()
const tasks = useTasksStore()
const ui = useUiStore()

/** 扫描时「加载今年数据」的目标年份：当前自然年（2026-01 至今） */
const CURRENT_YEAR = new Date().getFullYear()

/** 回收站同时支持活跃项目与已删除项目：导出/展示时都必须能取到项目名称 */
function projectById(id: string): Project | DeletedProject | undefined {
  if (!id || id === UNCATEGORIZED) return undefined
  return projects.byId(id) ?? (projects.deletedProjects ?? []).find((x) => x.id === id)
}

const mobileActions = inject<{ title: string } | null>('mobile-actions', null)

const deleteTarget = ref<Task | null>(null)
const scanning = ref(false)
/** 恢复/永久删除等确认式保存进行中：OSS 返回前禁用确认框按钮，防重复提交 */
const busy = ref(false)
/** 扫描前回收站不显示任何内容（文件未加载，内存中的已完成任务也不展示） */
const scanned = ref(false)
/** 扫描结果：存在回收站文件的项目 id（仅元数据，未下载文件内容） */
const scanIds = ref<string[]>([])
const scanHasUncategorized = ref(false)
/** 扫描时各项目回收站文件的最新变动时间（ISO），用于项目名列表倒序排序；无 list 权限时为 {} */
const scanLatest = ref<Record<string, string>>({})

/** 项目展开状态：默认全部折叠。按用户记忆到 localStorage（登出换账号互不干扰） */
const expandedKey = () => `trash_expanded:${auth.username}`
const expanded = ref<Record<string, boolean>>({})
function loadExpanded() {
  try {
    expanded.value = JSON.parse(localStorage.getItem(expandedKey()) ?? '{}')
  } catch {
    expanded.value = {}
  }
}
/** 搜索/筛选期间的手动折叠覆盖：与常规展开记忆分开，避免污染 localStorage 里的展开偏好 */
const collapsedWhileFiltering = ref<Record<string, boolean>>({})
function isExpanded(key: string) {
  // 搜索/筛选/批量模式期间默认全部展开（命中即见），用户手动折叠的写进覆盖表
  if (anyCondition.value || batchMode.value) return !collapsedWhileFiltering.value[key]
  return !!expanded.value[key]
}

/** 展开的项目默认展示的月份数（最近 N 个月，最新在前）；更早月份通过「加载更早月份」追加。
 *  所选年份数据已一次性全部加载进内存，追加月份只是把内存中已有月份纳入展示，不发起网络请求 */
const MONTHS_VISIBLE = 1
/** 每个项目当前已展示的月份数（切年/翻页/重新扫描时重置） */
const visibleMonths = ref<Record<string, number>>({})

/** 搜索关键词：按项目名 / 已加载项目的任务名与内容过滤 */
const searchQuery = ref('')
/** 搜索输入（防抖后写入 searchQuery，避免大列表每敲一个字符就全量过滤） */
const searchInput = ref('')
let searchTimer: ReturnType<typeof setTimeout> | undefined
watch(searchInput, (v) => {
  clearTimeout(searchTimer)
  searchTimer = setTimeout(() => {
    searchQuery.value = v
  }, 200)
})
/** 是否处于搜索状态（决定空状态文案） */
const searching = computed(() => searchQuery.value.trim().length > 0)

/* ---- 项目图筛选：任务状态 + 单一时间字段范围（按天，含当天整天） ---- */
/** 可筛选的时间字段：创建 / 开始 / 提醒 / 截止 / 完成（入舱） */
type TimeField = '' | 'created' | 'start' | 'reminder' | 'end' | 'done'
const TIME_FIELD_OPTIONS: { key: Exclude<TimeField, ''>; label: string }[] = [
  { key: 'created', label: '创建时间' },
  { key: 'start', label: '开始时间' },
  { key: 'reminder', label: '提醒时间' },
  { key: 'end', label: '截止时间' },
  { key: 'done', label: '完成/入舱时间' },
]
/** 状态筛选：已完成 / 已删除（默认全选 = 不筛） */
const statusCompleted = ref(true)
const statusDeleted = ref(true)
/** 时间字段（空 = 不限）与起止日期（YYYY-MM-DD，含首含尾；空 = 该侧不限） */
const timeField = ref<TimeField>('')
const timeFrom = ref('')
const timeTo = ref('')

/** 时间筛选中：选定字段即生效（该字段为空的任务一律排除），起止日期为可选收窄 */
const timeFilterActive = computed(() => !!timeField.value)
const statusFilterActive = computed(() => !statusCompleted.value || !statusDeleted.value)
/** 是否启用了筛选（不含关键词） */
const filtering = computed(() => statusFilterActive.value || timeFilterActive.value)
/** 是否处于「搜索或筛选」状态：决定自动展开、全月份展示、空状态文案 */
const anyCondition = computed(() => searching.value || filtering.value)
/** 当前所选时间字段的展示名 */
const timeFieldLabel = computed(() => TIME_FIELD_OPTIONS.find((o) => o.key === timeField.value)?.label ?? '')

/** 取某任务的指定时间字段原始值（ISO 字符串；缺失为空串） */
function timeRawOf(t: Task, f: TimeField): string {
  switch (f) {
    case 'created':
      return t.createdAt || ''
    case 'start':
      return t.startTime || ''
    case 'reminder':
      return t.reminderTime || ''
    case 'end':
      return t.endTime || ''
    case 'done':
      return t.updatedAt || ''
    default:
      return ''
  }
}
/** 取某任务的指定时间字段日期键（YYYY-MM-DD）：按天口径，与 dateKeyOf / 日历热力图一致 */
function timeKeyOf(t: Task, f: TimeField): string {
  return timeRawOf(t, f).slice(0, 10)
}
/** 卡片上展示的时间（YYYY-MM-DD HH:MM，精确到分但筛选按天） */
function timeTextOf(t: Task, f: TimeField): string {
  return timeRawOf(t, f).slice(0, 16).replace('T', ' ')
}
/** 状态谓词：已完成/已删除分别受对应 chip 控制；未知状态仅在两 chip 全选时保留 */
function matchStatus(t: Task): boolean {
  if (t.status === 'completed') return statusCompleted.value
  if (t.status === 'deleted') return statusDeleted.value
  return statusCompleted.value && statusDeleted.value
}
/** 时间谓词：未选字段直接通过；选了字段则「该字段为空 → 排除」，再按起止日期收窄（字符串字典序 = 时间序） */
function matchTime(t: Task): boolean {
  if (!timeFilterActive.value) return true
  const k = timeKeyOf(t, timeField.value)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(k)) return false
  if (timeFrom.value && k < timeFrom.value) return false
  if (timeTo.value && k > timeTo.value) return false
  return true
}
/** 空名字任务的展示名：卡片标题与导出 CSV 都显示「未命名任务」，搜索也按这个占位名匹配 */
const UNNAMED_TASK_NAME = '未命名任务'
/** 任务「在界面上看到的名字」：名字为空时就是占位名「未命名任务」 */
function displayTaskName(t: Task): string {
  return t.name || UNNAMED_TASK_NAME
}
/** 关键词谓词：任务名 / 描述 / 子任务名 / 子任务描述 / 附件名（含子任务附件） */
function matchKeyword(t: Task, q: string): boolean {
  if (!q) return true
  const hit = (s?: string) => !!s && s.toLowerCase().includes(q)
  // 空名字任务按卡片上显示的「未命名任务」参与搜索：搜「未命名」也能命中
  if (hit(displayTaskName(t)) || hit(t.description)) return true
  for (const sb of t.subtasks ?? []) if (hit(sb.name) || hit(sb.description)) return true
  const attHit = (arr?: AttachmentMeta[]) => (arr ?? []).some((a) => hit(a.name))
  if (attHit(t.attachments)) return true
  for (const sb of t.subtasks ?? []) if (attHit(sb.attachments)) return true
  return false
}
/** 命中来源提示：关键词不是由任务名/描述命中时，卡片上标出命中的子任务或附件 */
function keywordHitHint(t: Task, q: string): string {
  if (!q) return ''
  const hit = (s?: string) => !!s && s.toLowerCase().includes(q)
  if (hit(displayTaskName(t)) || hit(t.description)) return ''
  for (const sb of t.subtasks ?? []) {
    if (hit(sb.name) || hit(sb.description)) return `命中子任务：${sb.name || '未命名子任务'}`
  }
  const att = [...(t.attachments ?? []), ...(t.subtasks ?? []).flatMap((s) => s.attachments ?? [])].find((a) =>
    hit(a.name),
  )
  return att ? `命中附件：${att.name}` : ''
}
/** 卡片用：直接按当前关键词算命中来源提示（模板调用，避免重复取查询串） */
function hitHintOf(t: Task): string {
  return keywordHitHint(t, searchQuery.value.trim().toLowerCase())
}
/** 重置全部搜索与筛选条件 */
function resetFilters() {
  // 先杀掉待触发的防抖定时器，否则刚清空就被上一次输入回写
  clearTimeout(searchTimer)
  searchInput.value = ''
  searchQuery.value = ''
  statusCompleted.value = true
  statusDeleted.value = true
  timeField.value = ''
  timeFrom.value = ''
  timeTo.value = ''
}

/** 编辑弹窗状态（任务详情页已废弃，所有视图点击任务直接进编辑） */
const editTask = ref<Task | null>(null)
const editOpen = ref(false)
/** 重复模板 master id：非空时编辑的是「未来重复日」小块，保存走未来任务流程 */
const editTemplateMasterId = ref<string | null>(null)

/** 多视图：当前视图（默认落到日历图；数据按所选年份一次性加载进内存，切换视图不触发网络请求） */
const viewMode = ref<'list' | 'calendar' | 'heatmap' | 'trend' | 'resources'>('calendar')
const VIEW_TABS: { key: typeof viewMode.value; label: string; icon: string }[] = [
  { key: 'list', label: '项目图', icon: 'menu' },
  { key: 'calendar', label: '日历图', icon: 'calendar' },
  { key: 'heatmap', label: '热力图', icon: 'flame' },
  { key: 'trend', label: '趋势图', icon: 'chart' },
  { key: 'resources', label: '资源图', icon: 'image' },
]
/** 多视图当前查看的年份 / 月份（默认今年 / 当月） */
const viewYear = ref(CURRENT_YEAR)
const viewMonth = ref(CURRENT_YEAR + '-' + String(new Date().getMonth() + 1).padStart(2, '0'))
/** 多视图加载进行中：显示「正在下载OSS数据并进行本地计算中......」（首次进入/切年时为 true） */
const viewLoading = ref(true)
/** 年份选择弹窗：可选年份（服务器上确有回收站数据的年份，倒序）与当前选中 */
const pickerOpen = ref(false)
const pickerYears = ref<number[]>([])
const yearPicked = ref(CURRENT_YEAR)
/** 当前月的 YYYY-MM */
function currentMonthKey(): string {
  return `${CURRENT_YEAR}-${String(new Date().getMonth() + 1).padStart(2, '0')}`
}

/** 折叠/展开项目：所选年份数据已一次性加载进内存，折叠只收拢 UI（不再按需拉取） */
function toggleGroup(key: string) {
  // 搜索/筛选/批量模式期间：只翻转本次会话的覆盖表，不改动常规展开记忆
  if (anyCondition.value || batchMode.value) {
    collapsedWhileFiltering.value = { ...collapsedWhileFiltering.value, [key]: !collapsedWhileFiltering.value[key] }
    return
  }
  const next = !isExpanded(key)
  expanded.value = { ...expanded.value, [key]: next }
  localStorage.setItem(expandedKey(), JSON.stringify(expanded.value))
}

/** 展开区展示的月份分组：默认只展示最近 N 个月，更早月份通过「加载更早月份」追加（数据已在内存，纯 UI 切片） */
function visibleMonthGroups(g: TrashGroup): { key: string; tasks: Task[] }[] {
  // 搜索/筛选/批量模式期间展示全部命中月份：否则命中项被「加载更早月份」挡住，看起来像没搜到
  if (anyCondition.value || batchMode.value) return g.monthGroups
  return g.monthGroups.slice(0, visibleMonths.value[g.key] ?? MONTHS_VISIBLE)
}

/** 「加载更早月份」：把下一个更早月份纳入展示（同步、无网络请求） */
function loadMoreGroup(key: string) {
  visibleMonths.value = { ...visibleMonths.value, [key]: (visibleMonths.value[key] ?? MONTHS_VISIBLE) + 1 }
}

/** 只读本地基础数据：档案（活跃/已删除项目），不预载任何回收站文件内容 */
async function loadTrashBase() {
  if (!projects.loaded) await projects.load()
}

const MOBILE_TITLE = '时间胶囊'
/** 首次进入 / 切换账号后：静默扫描并加载当前年份数据，直接落到日历图 */
async function loadCurrentYear() {
  viewLoading.value = true
  try {
    await scanTrashMeta()
    await tasks.switchTrashYear(CURRENT_YEAR)
    await tasks.loadCapsuleActiveProjects()
    visibleMonths.value = {}
    viewYear.value = CURRENT_YEAR
    viewMonth.value = currentMonthKey()
    viewMode.value = 'calendar'
  } catch (e) {
    ui.toast((e as Error).message || '时间胶囊加载失败，请检查网络或 OSS 配置', 'error')
  } finally {
    viewLoading.value = false
  }
}

onMounted(async () => {
  if (mobileActions) mobileActions.title = MOBILE_TITLE
  loadExpanded()
  await loadTrashBase()
  await loadCurrentYear()
  logAudit('打开时间胶囊')
})
onUnmounted(() => {
  if (mobileActions && mobileActions.title === MOBILE_TITLE) mobileActions.title = ''
  // 退出时间胶囊：释放内存 + 清空 IDB 缓存（trash 数据 + etag/lm），下次进入重新下载当前年份
  void tasks.releaseTrashMemory()
})

watch(
  () => auth.creds,
  async (c) => {
    // 切换账号/登出时清空上一账号的扫描结果，避免串数据
    scanned.value = false
    scanIds.value = []
    scanLatest.value = {}
    scanHasUncategorized.value = false
    page.value = 1
    visibleMonths.value = {}
    pickerOpen.value = false
    if (c) {
      loadExpanded()
      await loadTrashBase()
      await loadCurrentYear()
    }
  },
)

/** 进行中的扫描 Promise：首屏 / 切年 / 手动点击扫描并发时复用，避免重复扫描/读到半成品索引 */
let scanInFlight: Promise<void> | null = null
/** 扫描时间胶囊：只枚举哪些项目存在回收站文件（元数据）与分片月份索引，不下载任何文件内容。
 *  首屏进入与「扫描时间胶囊文件」按钮共用；切年时按所选年份一次性拉取（配合 Last-Modified
 *  304 缓存，重复进入几乎零流量）。 */
async function scanTrashMeta(): Promise<void> {
  if (scanInFlight) return scanInFlight
  const p = (async () => {
    if (scanning.value) return
    scanning.value = true
    try {
      if (!projects.loaded) await projects.load()
      const res = await tasks.listTrashProjects()
      if (res.listed) {
        scanIds.value = res.ids
        scanLatest.value = res.latestByProject
        scanHasUncategorized.value = res.hasUncategorized
      } else {
        // 无 list 权限：降级为全部已知项目（切年时按分片缺失降级加载）
        scanIds.value = projects.projects.map((p) => p.id)
        scanLatest.value = {}
        scanHasUncategorized.value = true
      }
      scanned.value = true
      page.value = 1
      logAudit('扫描时间胶囊', `发现 ${scanIds.value.length} 个项目的胶囊数据`)
    } catch (e) {
      ui.toast((e as Error).message || '时间胶囊扫描失败，请检查网络或 OSS 配置', 'error')
    } finally {
      scanning.value = false
    }
  })()
  scanInFlight = p
  try {
    await p
  } finally {
    scanInFlight = null
  }
}

/** 点击「扫描时间胶囊文件」：先刷新元数据，再弹出一次性年份选择框（只列出服务器上确有回收站数据的年份，倒序） */
async function openYearPicker() {
  await scanTrashMeta()
  const years = new Set<number>()
  for (const months of Object.values(tasks.trashShardMonths)) {
    for (const m of months) years.add(Number(m.slice(0, 4)))
  }
  // today_trash.json 不分片，只能整体拉取后按年份过滤；无法确定历史年份，至少给出当前年
  if (scanHasUncategorized.value) years.add(CURRENT_YEAR)
  if (!years.size) {
    ui.toast('暂未发现可切换的年份数据', 'ok')
    return
  }
  pickerYears.value = [...years].sort((a, b) => b - a)
  yearPicked.value = viewYear.value
  pickerOpen.value = true
}

/** 年份选择框确认：清理上一年的内存与 IDB 缓存 → 一次性加载该年全部数据进内存 → 自动切到日历图 */
async function confirmYearPick() {
  const year = yearPicked.value
  pickerOpen.value = false
  viewLoading.value = true
  try {
    const res = await tasks.switchTrashYear(year)
    await tasks.loadCapsuleActiveProjects()
    visibleMonths.value = {}
    viewYear.value = year
    viewMonth.value = year === CURRENT_YEAR ? currentMonthKey() : `${year}-01`
    viewMode.value = 'calendar'
    page.value = 1
    if (res.projects === 0 && res.tasks === 0) ui.toast('该年份暂无胶囊数据', 'ok')
  } catch (e) {
    ui.toast((e as Error).message || '切换年份失败，请检查网络或 OSS 配置', 'error')
  } finally {
    viewLoading.value = false
  }
}

/** 切换多视图：数据已按所选年份一次性加载进内存，切换视图只改展示，不触发网络请求 */
function switchView(mode: 'list' | 'calendar' | 'heatmap' | 'trend' | 'resources') {
  viewMode.value = mode
}

/** 日历切换月份：跨年直接忽略（年份只经由「扫描时间胶囊文件」按钮切换；日历组件已有 min/max 钳制） */
function onViewMonthChange(month: string) {
  const y = Number(month.slice(0, 4))
  if (y !== viewYear.value) return
  viewMonth.value = month
}

/** 已完成任务过滤缓存：以回收站数组引用为键（数组整体替换，引用即指纹），避免每次变化都全量 filter */
const completedCache = new WeakMap<Task[], Task[]>()
/** 多视图：已完成胶囊任务（跨所有已加载年份；只统计 status=completed，按 updatedAt 归属日期） */
const completedTrashTasks = computed(() => {
  const out: Task[] = []
  for (const arr of Object.values(tasks.trash)) {
    let cached = completedCache.get(arr)
    if (!cached) {
      cached = arr.filter((t) => t.status === 'completed')
      completedCache.set(arr, cached)
    }
    out.push(...cached)
  }
  return out
})
/** 已完成活跃任务过滤缓存：以活跃数组引用为键（数组整体替换，引用即指纹） */
const completedActiveCache = new WeakMap<Task[], Task[]>()
/** 活跃列表中的已完成任务：当天完成尚未归档、仍留在活跃列表（status=completed，按 updatedAt 归属完成当天） */
const completedActiveTasks = computed(() => {
  const out: Task[] = []
  for (const arr of Object.values(tasks.tasks)) {
    let cached = completedActiveCache.get(arr)
    if (!cached) {
      cached = arr.filter((t) => t.status === 'completed')
      completedActiveCache.set(arr, cached)
    }
    out.push(...cached)
  }
  return out
})
/** 多视图：全部已完成胶囊任务 = 回收站已完成 + 活跃列表中已完成的（当天完成未归档的任务），
 *  按任务 id 防御性去重（活跃与回收站理论上互斥：归档即移出活跃列表）。 */
const completedCapsuleTasks = computed(() => {
  const seen = new Set<string>()
  const out: Task[] = []
  for (const t of [...completedTrashTasks.value, ...completedActiveTasks.value]) {
    if (seen.has(t.id)) continue
    seen.add(t.id)
    out.push(t)
  }
  return out
})
/** 胶囊外待办过滤缓存：同上，键为活跃任务数组引用 */
const pendingActiveCache = new WeakMap<Task[], Task[]>()
/** 日历图「胶囊外任务」：有开始/提醒时间或重复规则的活跃待办（仅已加载项目的 pending 任务；deleted 不计入） */
const pendingActiveTasks = computed(() => {
  const out: Task[] = []
  for (const arr of Object.values(tasks.tasks)) {
    let cached = pendingActiveCache.get(arr)
    if (!cached) {
      cached = arr.filter((t) => t.status === 'pending' && (!!t.startTime || !!t.reminderTime || !!t.repeat))
      pendingActiveCache.set(arr, cached)
    }
    out.push(...cached)
  }
  return out
})
/** 重复模板（已完成重复任务的后续出现）：扁平列表，供日历图补足今天之后的重复日 */
const repeatMastersForCalendar = computed(() =>
  Object.values(tasks.repeats)
    .flat()
    // 墓碑（R4）：已删除规则不参与日历图
    .filter((m) => !m.deletedAt)
    .map((m) => {
      // 根任务已处理日期（完成/删除）可能只写在根任务上：与模板自身的标记**取并集**，
      // 供日历图跳过已处理的未来重复日。旧实现用根覆盖模板（root ?? template），一旦某次
      // 处理只写在模板上（多端竞态 / 模板侧推进），日历就会把该日重新枚举成待办小块。
      const rootId = m.rootTaskId ?? m.template.repeatRootId ?? m.id
      const root = tasks.all.find((x) => x.id === rootId)
      const merged = mergeRepeatProcessed(m.template.repeatProcessed, root?.repeatProcessed)
      return Object.keys(merged).length ? { ...m, template: { ...m.template, repeatProcessed: merged } } : m
    }),
)
/** 项目名（多视图组件展示用） */
function projectNameOf(pid: string): string {
  if (!pid || pid === UNCATEGORIZED) return '无分类'
  return projectById(pid)?.name || '未知项目（' + pid.slice(0, 8) + '…）'
}

interface TrashGroup {
  key: string
  label: string
  deleted: boolean
  /** 已删除项目元数据（供「恢复整个项目」使用） */
  deletedProject: DeletedProject | null
  /** 按月份分组（最新在前），包含该年份全部已加载月份 */
  monthGroups: { key: string; tasks: Task[] }[]
  /** 该项目当前年份的全部胶囊任务（updatedAt 倒序），供搜索/筛选复用，避免重复取数组 */
  all: Task[]
  /** 排序键：回收站最新变动时间（ISO），用于项目名倒序；缺失时为空 */
  updatedAt: string
}

/** 各项目回收站排序缓存：以数组引用为键（数组整体替换，引用即指纹），避免分组计算反复 sort */
const trashSortCache = new WeakMap<Task[], Task[]>()
function sortedTrashArr(key: string): Task[] {
  const arr = tasks.trash[key] ?? []
  let sorted = trashSortCache.get(arr)
  if (!sorted) {
    sorted = arr.slice().sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    trashSortCache.set(arr, sorted)
  }
  return sorted
}

/** 某项目是否在本查看年份有胶囊数据：回收站有记录，或活跃列表中有「所选年份已完成」的任务 */
function hasCapsuleData(key: string): boolean {
  if ((tasks.trash[key]?.length ?? 0) > 0) return true
  const yearStr = String(viewYear.value)
  return (tasks.tasks[key] ?? []).some(
    (t) => t.status === 'completed' && dateKeyOf(t.updatedAt).slice(0, 4) === yearStr,
  )
}

/** 某项目的时间胶囊展示数据：回收站记录（已完成/已删除）+ 活跃列表中「所选年份已完成」的任务
 *  （当天完成尚未归档，仍留在活跃列表）。仅取已完成/已删除，不含未完成待办（项目图定位为归档）。 */
function capsuleGroupArr(key: string): Task[] {
  const trash = tasks.trash[key] ?? []
  const yearStr = String(viewYear.value)
  const activeCompleted = (tasks.tasks[key] ?? []).filter(
    (t) => t.status === 'completed' && dateKeyOf(t.updatedAt).slice(0, 4) === yearStr,
  )
  if (!activeCompleted.length) return sortedTrashArr(key)
  // 回收站 + 活跃已完成合并，按任务 id 去重，updatedAt 倒序
  const byId = new Map<string, Task>()
  for (const t of trash) byId.set(t.id, t)
  for (const t of activeCompleted) if (!byId.has(t.id)) byId.set(t.id, t)
  return [...byId.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
}

/** 任务按月份分组（YYYY-MM 倒序，最新在前），以数组引用为键缓存，避免分组计算反复遍历 */
const monthGroupsCache = new WeakMap<Task[], { key: string; tasks: Task[] }[]>()
function toMonthGroups(list: Task[]): { key: string; tasks: Task[] }[] {
  let groups = monthGroupsCache.get(list)
  if (groups) return groups
  const map = new Map<string, Task[]>()
  for (const t of list) {
    const m = dateKeyOf(t.updatedAt || '').slice(0, 7)
    if (m.length !== 7) continue
    const arr = map.get(m) ?? []
    arr.push(t)
    map.set(m, arr)
  }
  groups = [...map.entries()]
    .sort((a, b) => b[0].localeCompare(a[0]))
    .map(([key, tasks]) => ({ key, tasks }))
  monthGroupsCache.set(list, groups)
  return groups
}
/** 月份标签：2026-09 -> 2026年9月 */
function monthLabel(m: string): string {
  const [y, mo] = m.split('-')
  return `${y}年${Number(mo)}月`
}
/** 项目时间胶囊任务总数（所选年份数据已全部载入内存，即该年份真实总数） */
function trashTotal(g: TrashGroup): number {
  return g.monthGroups.reduce((n, m) => n + m.tasks.length, 0)
}

/** 回收站按项目分组：所选年份数据在进入/切年时已一次性全部加载进内存，直接按内存数据分组展示；
 *  只展示该年份有胶囊任务的项目（活跃 / 已删除 / 未分类 / 孤儿），统一按“回收站最新变动时间”倒序 */
const projectGroups = computed<TrashGroup[]>(() => {
  if (!scanned.value) return []
  const seen = new Set<string>()
  const groups: TrashGroup[] = []
  const push = (key: string, label: string, deleted: boolean, deletedProject: DeletedProject | null) => {
    if (seen.has(key)) return
    seen.add(key)
    const arr = capsuleGroupArr(key)
    // 该年份无胶囊数据（switchTrashYear 只把所选年份回收站数据放进内存；活跃已完成单独并入）的项目不展示
    if (!arr.length) return
    const monthGroups = toMonthGroups(arr)
    // 排序键：优先扫描到的回收站文件最新变动时间；已删除项目回退到删除时间；
    // 再回退到本地已加载任务的最新时间（arr 已按 updatedAt 倒序，取首条即最新）；全无则为空（排最后，按名称正序）
    const updatedAt =
      scanLatest.value[key] ||
      (deleted && deletedProject ? deletedProject.deletedAt : '') ||
      arr[0]?.updatedAt ||
      ''
    groups.push({ key, label, deleted, deletedProject, monthGroups, updatedAt, all: arr })
  }
  // 活跃项目：仅展示该年份内存中有数据的项目
  for (const p of projects.projects) {
    if (hasCapsuleData(p.id)) push(p.id, p.name, false, null)
  }
  // 已删除项目：仅展示该年份内存中有数据的项目（仍支持整项目恢复）
  const deletedList = [...(projects.deletedProjects ?? [])].sort((a, b) => b.deletedAt.localeCompare(a.deletedAt))
  for (const dp of deletedList) {
    if (hasCapsuleData(dp.id)) push(dp.id, dp.name, true, dp)
  }
  // 未分类回收站（today_trash.json）：切年时已按年份过滤，仅展示有数据的部分
  if (hasCapsuleData(UNCATEGORIZED)) push(UNCATEGORIZED, '无分类', false, null)
  // 扫描发现但不在档案中的历史项目（孤儿回收站）
  for (const pid of scanIds.value) {
    if (projects.byId(pid)) continue
    if ((projects.deletedProjects ?? []).some((x) => x.id === pid)) continue
    if ((tasks.trash[pid]?.length ?? 0) > 0) push(pid, `未知项目（${pid.slice(0, 8)}…）`, false, null)
  }
  // 倒序排序（新回收的排前面）；排序键缺失时按名称正序，保证顺序稳定
  groups.sort((a, b) => {
    const ta = a.updatedAt
    const tb = b.updatedAt
    if (ta && tb && ta !== tb) return ta > tb ? -1 : 1
    if (ta && !tb) return -1
    if (!ta && tb) return 1
    return a.label.localeCompare(b.label)
  })
  // 搜索/筛选（严格 AND）：状态谓词与时间谓词恒生效；关键词命中项目名只豁免「任务级关键词」这一项。
  // 无关键词且无筛选条件时走快路径，原样返回（不复制、不重算分组）
  if (!anyCondition.value) return groups
  const q = searchQuery.value.trim().toLowerCase()
  const out: TrashGroup[] = []
  for (const g of groups) {
    const nameHit = !!q && g.label.toLowerCase().includes(q)
    // g.all 已按 updatedAt 倒序（capsuleGroupArr 保证），命中后无需再 sort
    const matched = g.all.filter((t) => matchStatus(t) && matchTime(t) && (nameHit || matchKeyword(t, q)))
    if (!matched.length) continue
    out.push({ ...g, monthGroups: toMonthGroups(matched) })
  }
  return out
})
/** 当前展示（筛选后）的任务总数：无条件下即该年份全部胶囊任务数 */
const hitTotal = computed(() => projectGroups.value.reduce((n, g) => n + trashTotal(g), 0))

/* ---- 项目图批量操作（多选）：筛选 → 全选 → 批量恢复 / 批量永久删除 ---- */
/** 是否处于批量选择模式（平时界面不变，点「批量操作」才进入） */
const batchMode = ref(false)
/** 已勾选的任务 id（可跨项目、分页、月份累积） */
const selectedIds = ref<Set<string>>(new Set())
/** 勾选计数：作为 v-memo 依赖，保证勾选/取消时行能刷新 */
const batchTick = ref(0)
/** 批量操作进行中：禁用按钮与确认框，防重复提交 */
const batchBusy = ref(false)
/** 三种确认框：无条件全选 / 批量永久删除 / 批量恢复 */
const batchSelectAllOpen = ref(false)
const batchDeleteOpen = ref(false)
const batchRestoreOpen = ref(false)

/** 可被批量选中的全集：当前筛选命中的全部记录（跨项目、跨分页、跨未展开月份） */
const batchAllTasks = computed<Task[]>(() => {
  const out: Task[] = []
  const seen = new Set<string>()
  for (const g of projectGroups.value) {
    for (const mg of g.monthGroups) {
      for (const t of mg.tasks) {
        if (seen.has(t.id)) continue
        seen.add(t.id)
        out.push(t)
      }
    }
  }
  return out
})
const batchAllCount = computed(() => batchAllTasks.value.length)
const batchSelectedTasks = computed(() => batchAllTasks.value.filter((t) => selectedIds.value.has(t.id)))
const batchSelectedCount = computed(() => batchSelectedTasks.value.length)
const batchAllSelected = computed(
  () => batchAllCount.value > 0 && batchSelectedCount.value === batchAllCount.value,
)
/** 状态明细：确认框里写清楚「其中已完成 X / 已删除 Y」 */
function countByStatus(list: Task[]): { completed: number; deleted: number } {
  let completed = 0
  let deleted = 0
  for (const t of list) {
    if (t.status === 'completed') completed++
    else if (t.status === 'deleted') deleted++
  }
  return { completed, deleted }
}
const batchSelectedStat = computed(() => countByStatus(batchSelectedTasks.value))
const batchAllStat = computed(() => countByStatus(batchAllTasks.value))
/** 已选里「原项目已不存在」的条数：批量恢复时统一收进第一个现有项目（与单条恢复同规则） */
const batchOrphanCount = computed(
  () => batchSelectedTasks.value.filter((t) => !!t.projectId && !projects.byId(t.projectId)).length,
)
/** 恢复去向预览：第一个现有项目名；一个都没有时是「恢复的任务」 */
const batchFallbackName = computed(() => projects.projects[0]?.name ?? '恢复的任务')

const batchSelectAllMessage = computed(
  () =>
    `未设置任何搜索或筛选条件，将选中 ${viewYear.value} 年的全部 ${batchAllCount.value} 条记录` +
    `（已完成 ${batchAllStat.value.completed} 条 / 已删除 ${batchAllStat.value.deleted} 条）。\n` +
    '全选后仍可逐条取消勾选，再执行批量恢复或删除。',
)
const batchDeleteMessage = computed(
  () =>
    `将永久删除已选的 ${batchSelectedCount.value} 条记录` +
    `（已完成 ${batchSelectedStat.value.completed} 条 / 已删除 ${batchSelectedStat.value.deleted} 条）。\n` +
    '删除后无法恢复，记录对应的附件与重复提醒会一并清理。',
)
const batchRestoreMessage = computed(() => {
  const base =
    `将把已选的 ${batchSelectedCount.value} 条记录恢复为活跃任务` +
    `（已完成 ${batchSelectedStat.value.completed} 条 / 已删除 ${batchSelectedStat.value.deleted} 条）。\n` +
    '已完成记录恢复后仍是已完成（完成时间不变）；已删除记录恢复为待办。'
  return batchOrphanCount.value
    ? `${base}\n其中 ${batchOrphanCount.value} 条的原项目已删除，将统一归入「${batchFallbackName.value}」。`
    : base
})

/** 进入批量模式：清空已选、展开全部命中项（折叠着看不到要选什么） */
function enterBatchMode() {
  batchMode.value = true
  selectedIds.value = new Set()
  batchTick.value++
  collapsedWhileFiltering.value = {}
}
/** 退出批量模式：清空已选并关掉所有确认框 */
function exitBatchMode() {
  batchMode.value = false
  selectedIds.value = new Set()
  batchTick.value++
  batchSelectAllOpen.value = false
  batchDeleteOpen.value = false
  batchRestoreOpen.value = false
  // 批量期间产生的临时折叠覆盖一并清掉（恢复常规展开记忆）
  collapsedWhileFiltering.value = {}
}
function isSelected(t: Task): boolean {
  return selectedIds.value.has(t.id)
}
function toggleSelect(t: Task) {
  const next = new Set(selectedIds.value)
  if (next.has(t.id)) next.delete(t.id)
  else next.add(t.id)
  selectedIds.value = next
  batchTick.value++
}
/** 点「全选」：已有搜索/筛选条件 → 直接选中全部命中；什么条件都没有 → 先弹醒目确认 */
function askSelectAll() {
  if (batchAllSelected.value) {
    selectedIds.value = new Set()
    batchTick.value++
    return
  }
  if (!anyCondition.value) {
    batchSelectAllOpen.value = true
    return
  }
  selectAllNow()
}
function selectAllNow() {
  selectedIds.value = new Set(batchAllTasks.value.map((t) => t.id))
  batchTick.value++
  batchSelectAllOpen.value = false
}
function askBatchDelete() {
  if (!batchSelectedCount.value || batchBusy.value) return
  batchDeleteOpen.value = true
}
function askBatchRestore() {
  if (!batchSelectedCount.value || batchBusy.value) return
  batchRestoreOpen.value = true
}
/** 批量永久删除：确认后一次性交给 store 按项目合并写盘 */
async function confirmBatchDelete() {
  if (batchBusy.value) return
  const list = batchSelectedTasks.value
  if (!list.length) {
    batchDeleteOpen.value = false
    return
  }
  batchBusy.value = true
  try {
    const res = await tasks.batchPermanentDeleteConfirmed(list.map((t) => ({ id: t.id, projectId: t.projectId })))
    batchDeleteOpen.value = false
    if (!res.ok) return // store 已弹错误提示：保留已选，让用户重试
    const skipped = res.failedIds.length ? `，${res.failedIds.length} 条已不存在被跳过` : ''
    ui.toast(
      res.attachments
        ? `已永久删除 ${res.deleted} 条（附件 ${res.attachments} 个）${skipped}`
        : `已永久删除 ${res.deleted} 条${skipped}`,
    )
    exitBatchMode()
  } finally {
    batchBusy.value = false
  }
}
/** 批量恢复：原项目已删除的任务统一收进一个目标项目（与单条恢复同规则） */
async function confirmBatchRestore() {
  if (batchBusy.value) return
  const list = batchSelectedTasks.value
  if (!list.length) {
    batchRestoreOpen.value = false
    return
  }
  let fallbackPid: string | undefined
  if (list.some((t) => t.projectId && !projects.byId(t.projectId))) {
    const fallback = projects.projects[0]
    if (fallback) {
      fallbackPid = fallback.id
    } else {
      const p = projects.addProject('恢复的任务')
      await projects.saveNow()
      fallbackPid = p.id
    }
  }
  batchBusy.value = true
  try {
    const items = list.map((t) => ({
      id: t.id,
      toProjectId: t.projectId && !projects.byId(t.projectId) ? fallbackPid : undefined,
    }))
    const res = await tasks.batchRestoreConfirmed(items)
    batchRestoreOpen.value = false
    if (!res.ok) return
    ui.toast(
      res.failedIds.length
        ? `已恢复 ${res.restored} 条，${res.failedIds.length} 条未能恢复（仍留在胶囊，可稍后重试）`
        : `已恢复 ${res.restored} 条`,
    )
    exitBatchMode()
  } finally {
    batchBusy.value = false
  }
}
/** 搜索/筛选条件、年份或视图变化：自动退出批量模式，避免带着旧选择误操作 */
watch([searchQuery, statusCompleted, statusDeleted, timeField, timeFrom, timeTo], () => {
  if (batchMode.value) exitBatchMode()
})
watch([viewMode, viewYear], () => {
  if (batchMode.value) exitBatchMode()
})
/** 回收站项目名列表分页：每页 20 个；进入/重新扫描回到第 1 页，翻页时收起全部项目 */
const PAGE_SIZE = 20
const page = ref(1)
const jumpPage = ref(1)
const totalPages = computed(() => Math.max(1, Math.ceil(projectGroups.value.length / PAGE_SIZE)))
const paginatedGroups = computed(() => {
  const start = (page.value - 1) * PAGE_SIZE
  return projectGroups.value.slice(start, start + PAGE_SIZE)
})
/** 页码条：总页数 >7 时只显示 首页/末页/当前页附近，中间用省略号折叠 */
const pageItems = computed<(number | '…')[]>(() => {
  const total = totalPages.value
  const cur = page.value
  if (total <= 7) return Array.from({ length: total }, (_, i) => i + 1)
  const shown = new Set<number>()
  ;[1, total, cur - 1, cur, cur + 1].forEach((n) => {
    if (n >= 1 && n <= total) shown.add(n)
  })
  const items: (number | '…')[] = []
  let prev = 0
  for (const n of [...shown].sort((a, b) => a - b)) {
    if (n - prev > 1) items.push('…')
    items.push(n)
    prev = n
  }
  return items
})
function goToPage(p: number | '…') {
  if (typeof p !== 'number') return
  const target = Math.max(1, Math.min(Math.round(p) || 1, totalPages.value))
  if (target === page.value) return
  page.value = target
  collapseAll()
}
/** 收起全部项目（翻页/重新扫描时），并同步到 localStorage 记忆 */
function collapseAll() {
  expanded.value = {}
  visibleMonths.value = {}
  // 搜索/筛选期间的临时折叠覆盖一并清掉（此时展示策略是「全部展开」）
  collapsedWhileFiltering.value = {}
  localStorage.setItem(expandedKey(), JSON.stringify({}))
}
watch(totalPages, (t) => {
  if (page.value > t) {
    page.value = t
    collapseAll()
  }
})
watch(page, (v) => {
  jumpPage.value = v
})
/** 搜索/筛选条件变化：回到第 1 页，避免停在不存在的页码 */
watch([searchQuery, statusCompleted, statusDeleted, timeField, timeFrom, timeTo], () => {
  page.value = 1
})
/** 取消时间字段：同时清空起止范围，避免残留的日期在下次选字段时突然生效 */
watch(timeField, (v) => {
  if (!v) {
    timeFrom.value = ''
    timeTo.value = ''
  }
})
/** 退出搜索/筛选：清空本次会话的临时折叠覆盖 */
watch(anyCondition, (v) => {
  if (!v) collapsedWhileFiltering.value = {}
})

/** 导出/清空回收站操作进行中：禁用对应按钮，防重复提交 */
const exportBusy = ref(false)
const clearBusy = ref(false)
const clearOpen = ref(false)
const fileInput = ref<HTMLInputElement | null>(null)
/** 项目图「导出CSV」进行中：禁用按钮防重复点击 */
const csvBusy = ref(false)

/** CSV 单元格转义（RFC 4180）：含逗号/引号/换行时加双引号包裹，内部引号翻倍 */
function csvCell(v: unknown): string {
  const s = v == null ? '' : String(v)
  return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s
}
/** 时间字段格式化：YYYY-MM-DD HH:MM（与任务卡片口径一致），缺失留空 */
function fmtTime(iso?: string | null): string {
  return (iso || '').slice(0, 16).replace('T', ' ')
}

/* ---- 导出字段构造辅助：覆盖 Task / Subtask / AttachmentMeta / RepeatRule 全部字段 ---- */

/** 重复规则人类可读文本（覆盖 RepeatRule 全部子字段：type/interval/weekdays/monthDay/yearMonth/endAfter/dates/start） */
function humanRepeat(rule?: RepeatRule): string {
  if (!rule) return ''
  const typeLabel: Record<string, string> = {
    daily: '每天',
    weekly: '每周',
    workday: '每个工作日',
    monthly: '每月',
    legalWorkday: '法定工作日',
    yearly: '每年',
    dates: '指定日期',
  }
  const unit: Record<string, string> = { daily: '天', weekly: '周', monthly: '月', yearly: '年' }
  const parts: string[] = [typeLabel[rule.type] ?? rule.type]
  if (rule.interval && rule.interval > 1) parts.push(`间隔${rule.interval}${unit[rule.type] ?? '周期'}`)
  if (rule.weekdays?.length) {
    const wd = ['日', '一', '二', '三', '四', '五', '六']
    parts.push(rule.weekdays.map((w) => '周' + (wd[w] ?? w)).join('、'))
  }
  if (rule.monthDay) parts.push(`每月${rule.monthDay}日`)
  if (rule.yearMonth) parts.push(`${rule.yearMonth}月`)
  if (rule.dates?.length) parts.push(rule.dates.join('、'))
  if (rule.endAfter) parts.push(`至${rule.endAfter}止`)
  if (rule.start) parts.push(`首日${rule.start}`)
  return parts.join('，')
}

/** 子任务人类可读摘要（名+完成状态+描述+各时间+排序；旧数据可能缺失 subtasks，统一补空） */
function subtaskSummaryOf(t: Task): string {
  return (t.subtasks ?? [])
    .map((sb) => {
      const parts: string[] = [`${sb.name || '未命名子任务'}[${sb.completed ? '✓' : '✗'}]`]
      if (sb.description) parts.push(sb.description)
      if (sb.startTime) parts.push(`开始${fmtTime(sb.startTime)}`)
      if (sb.endTime) parts.push(`截止${fmtTime(sb.endTime)}`)
      if (sb.reminderTime) parts.push(`提醒${fmtTime(sb.reminderTime)}`)
      if (sb.createdAt) parts.push(`创建${fmtTime(sb.createdAt)}`)
      if (sb.updatedAt) parts.push(`更新${fmtTime(sb.updatedAt)}`)
      if (typeof sb.sort === 'number') parts.push(`排序${sb.sort}`)
      return parts.join('｜')
    })
    .join('；')
}

/** 单个附件可读详情：文件名（大小，类型，上传时间） */
function attachmentDetailOf(a: AttachmentMeta): string {
  const parts: string[] = [a.name || '未命名附件']
  if (typeof a.size === 'number') parts.push(formatSize(a.size))
  if (a.type) parts.push(a.type)
  if (a.uploadedAt) parts.push(`上传${fmtTime(a.uploadedAt)}`)
  return parts.join('，')
}

/** 全部附件可读详情（主任务 + 子任务附件） */
function attachmentSummaryOf(t: Task): string {
  return [...(t.attachments ?? []), ...(t.subtasks ?? []).flatMap((sb) => sb.attachments ?? [])]
    .map(attachmentDetailOf)
    .join('；')
}

/** 全部附件 OSS key（主任务 + 子任务附件，分号拼接） */
function attachmentKeysOf(t: Task): string {
  return [...(t.attachments ?? []), ...(t.subtasks ?? []).flatMap((sb) => sb.attachments ?? [])]
    .map((a) => a.key)
    .filter(Boolean)
    .join('；')
}

/** 单日已处理映射：日期:完成/删除，按日期升序 */
function repeatProcessedText(t: Task): string {
  if (!t.repeatProcessed) return ''
  return Object.entries(t.repeatProcessed)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([day, kind]) => `${day}:${kind === 'completed' ? '完成' : '删除'}`)
    .join('；')
}

/** 单日记录标记：rootId|日期|完成/删除 */
function repeatOccurrenceText(t: Task): string {
  if (!t.repeatOccurrence) return ''
  const { rootId, date, kind } = t.repeatOccurrence
  return `${rootId}|${date}|${kind === 'completed' ? '完成' : '删除'}`
}

/** 导出项目图当前筛选/搜索结果（CSV，UTF-8 BOM）：
 *  未筛选时导出所选年份全部胶囊任务；筛选/搜索时导出当前条件全部命中项（跨所有项目与月份，不受分页限制）。
 *  数据源与统计行「筛选出 N 个项目 / M 条记录」一致（projectGroups 的 monthGroups）。
 *  字段全量：前 14 列为任务界面可视的常用字段，后 9 列为 ID/排序/单日处理等内部完整字段（含 JSON 保真列）。 */
async function exportCsv() {
  if (csvBusy.value) return
  csvBusy.value = true
  try {
    const rows: { label: string; task: Task }[] = []
    for (const g of projectGroups.value) {
      for (const mg of g.monthGroups) {
        for (const t of mg.tasks) rows.push({ label: g.label, task: t })
      }
    }
    if (!rows.length) {
      ui.toast('没有符合条件的数据可导出', 'error')
      return
    }
    const header = [
      // —— 常用字段（任务界面可视）——
      '项目名', '任务名', '状态', '任务描述', '创建时间', '开始时间', '提醒时间', '截止时间',
      '完成/入舱时间', '耗时', '重复规则', '子任务', '附件', '是否已提醒',
      // —— 完整/内部字段 ——
      '任务ID', '项目ID', '排序', '重复根任务ID', '单日已处理', '单日记录标记', '附件Key',
      '子任务原始数据', '重复规则原始数据',
    ]
    const lines: string[] = [header.map(csvCell).join(',')]
    for (const { label, task: t } of rows) {
      const line = [
        label,                                            // 项目名
        t.name || '未命名任务',                           // 任务名
        t.status === 'deleted' ? '已删除' : '已完成',      // 状态
        t.description || '',                              // 任务描述
        fmtTime(t.createdAt),                             // 创建时间
        fmtTime(t.startTime),                             // 开始时间
        fmtTime(t.reminderTime),                          // 提醒时间
        fmtTime(t.endTime),                               // 截止时间
        fmtTime(t.updatedAt),                             // 完成/入舱时间
        durationText(t),                                  // 耗时
        humanRepeat(t.repeat),                            // 重复规则（可读）
        subtaskSummaryOf(t),                              // 子任务（可读）
        attachmentSummaryOf(t),                           // 附件（可读）
        t.isReminded ? '是' : '否',                       // 是否已提醒
        t.id,                                             // 任务ID
        t.projectId || '',                                // 项目ID
        typeof t.sort === 'number' ? String(t.sort) : '', // 排序
        t.repeatRootId || '',                             // 重复根任务ID
        repeatProcessedText(t),                           // 单日已处理
        repeatOccurrenceText(t),                          // 单日记录标记
        attachmentKeysOf(t),                              // 附件Key
        t.subtasks?.length ? JSON.stringify(t.subtasks) : '', // 子任务原始数据（保真）
        t.repeat ? JSON.stringify(t.repeat) : '',              // 重复规则原始数据（保真）
      ]
      lines.push(line.map(csvCell).join(','))
    }
    // \uFEFF（BOM）保证 Excel/WPS 正确识别 UTF-8 中文；\r\n 为 CSV 标准换行
    const blob = new Blob(['\uFEFF' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8' })
    const save = await saveBlobToDevice(blob, `时间胶囊-项目图导出-${viewYear.value}-${todayKey()}.csv`, 'text/csv')
    ui.toast(saveToastText(save, `已导出 ${rows.length} 条筛选结果`))
    logAudit('导出项目图筛选结果', `${rows.length} 条，年份 ${viewYear.value}`)
  } catch (e) {
    ui.toast((e as Error).message || '导出 CSV 失败', 'error')
  } finally {
    csvBusy.value = false
  }
}

/** 收集回收站失败项：pid + 失败原因（load-error=项目文件加载失败；shard-error=更早分片拉取失败；capped=超过 600 个月上限） */
interface TrashCollectFailure {
  pid: string
  reason: 'load-error' | 'shard-error' | 'capped'
}

/** 收集全部回收站数据（含项目名）：加载所有项目的回收站文件，返回便于导出/清空的结构。
 *  failed 记录加载失败/被截断的项目——导出/清空时据此提示数据可能不完整。 */
async function collectAllTrash(): Promise<{
  projects: { projectId: string; name: string; tasks: Task[]; project?: Project | DeletedProject }[]
  failed: TrashCollectFailure[]
}> {
  if (!projects.loaded) await projects.load()
  const res = await tasks.listTrashProjects()
  const pids = new Set<string>(res.ids)
  // 本地已加载但扫描未覆盖的项目也纳入（如无 list 权限的降级场景）
  for (const pid of Object.keys(tasks.trash)) if ((tasks.trash[pid]?.length ?? 0) > 0) pids.add(pid)
  if (!res.listed) for (const p of projects.projects) pids.add(p.id)
  pids.add(UNCATEGORIZED)
  const out: { projectId: string; name: string; tasks: Task[]; project?: Project | DeletedProject }[] = []
  const failed: TrashCollectFailure[] = []
  for (const pid of pids) {
    if (!tasks.trashLoaded.includes(pid)) {
      try {
        await tasks.loadTrash(pid)
      } catch {
        failed.push({ pid, reason: 'load-error' })
        continue
      }
    }
    // 导出/清空需要完整数据：把更早分片也全部拉进内存（防御性上限 600 个月）
    let guard = 0
    let shardFailed = false
    while (tasks.trashHasMore[pid] && guard < 600) {
      try {
        if (!(await tasks.loadMoreTrash(pid))) break
      } catch {
        failed.push({ pid, reason: 'shard-error' })
        shardFailed = true
        break
      }
      guard += 1
    }
    if (!shardFailed && tasks.trashHasMore[pid]) failed.push({ pid, reason: 'capped' })
    const arr = tasks.trash[pid] ?? []
    if (!arr.length) continue
    const meta = projectById(pid)
    out.push({
      projectId: pid,
      name: pid === UNCATEGORIZED ? '无分类' : meta?.name || `未知项目（${pid.slice(0, 8)}…）`,
      tasks: arr,
      project: pid === UNCATEGORIZED || !meta ? undefined : { ...meta },
    })
  }
  return { projects: out, failed }
}

/** 收集任务及其子任务的附件元数据（按 OSS key 去重） */
function collectAttachments(list: Task[]): AttachmentMeta[] {
  const out: AttachmentMeta[] = []
  const seen = new Set<string>()
  const push = (arr?: AttachmentMeta[]) => {
    for (const a of arr ?? []) {
      if (!a?.key || seen.has(a.key)) continue
      seen.add(a.key)
      out.push(a)
    }
  }
  for (const t of list) {
    push(t.attachments)
    for (const sb of t.subtasks ?? []) push(sb.attachments)
  }
  return out
}

/** 把备份中「导出账号」的附件 key 重映射到当前账号命名空间（users/<导出账号>/attachments/... → users/<当前账号>/attachments/...）。
 *  非标准 key（无法解析出用户名/任务/附件段）或本来就是当前账号的 key 原样返回。 */
function remapAttachmentKey(key: string, currentUsername: string): string {
  const m = /^users\/([^/]+)\/attachments\/([^/]+)\/([^/]+)$/.exec(key)
  if (!m || m[1] === currentUsername) return key
  return `users/${currentUsername}/attachments/${m[2]}/${m[3]}`
}

/** 按需加载 jszip：仅导出/导入回收站备份时才拉取压缩库，避免进入回收站页即下载 */
async function loadJSZip() {
  return (await import('jszip')).default
}

/** 一次性导出全部回收站为 ZIP 备份（任务 JSON + 附件二进制），可用来导入恢复 */
async function exportTrash() {
  if (exportBusy.value) return
  exportBusy.value = true
  try {
    const { projects: projectsData, failed } = await collectAllTrash()
    if (!projectsData.length) {
      ui.toast('时间胶囊为空，无需导出', 'error')
      return
    }
    const payload: {
      exportedAt: string
      version: number
      projects: typeof projectsData
      incomplete?: TrashCollectFailure[]
    } = { exportedAt: nowIso(), version: 1, projects: projectsData }
    // 有项目/分片加载失败：仍在 zip 里标记 incomplete（旧版导入端只读 .projects，会忽略该字段，安全）
    if (failed.length) payload.incomplete = failed
    const zip = new (await loadJSZip())()
    zip.file('data.json', JSON.stringify(payload, null, 2))
    // 附件：逐个下载原始字节写入 zip（attachments/{key}）；单附件失败不中断
    const allAtts = collectAttachments(projectsData.flatMap((p) => p.tasks))
    const attFolder = zip.folder('attachments')
    let failedAtts = 0
    if (attFolder) {
      for (const meta of allAtts) {
        try {
          if (!auth.creds) continue
          const blob = await downloadAttachment(auth.creds, meta)
          attFolder.file(meta.key, blob)
        } catch {
          failedAtts += 1
        }
      }
    }
    const blob = await zip.generateAsync({ type: 'blob' })
    const save = await saveBlobToDevice(blob, `时间胶囊备份-${todayKey()}.zip`, 'application/zip')
    const count = projectsData.reduce((n, p) => n + p.tasks.length, 0)
    // 有项目/分片加载失败：仍导出已有数据，但明确警告备份可能不完整（不再静默）
    const loadWarn = failed.length
      ? `；${failed.length} 个项目/分片加载失败（${failed.map((f) => f.pid.slice(0, 8)).slice(0, 5).join('、')}${failed.length > 5 ? ' 等' : ''}），备份可能不完整`
      : ''
    ui.toast(
      saveToastText(
        save,
        failedAtts
          ? `已导出 ${count} 条时间胶囊记录${loadWarn}（${failedAtts} 个附件下载失败）`
          : `已导出 ${count} 条时间胶囊记录及 ${allAtts.length} 个附件${loadWarn}`,
      ),
    )
    logAudit(
      '导出时间胶囊备份',
      `项目 ${projectsData.length} 个，任务 ${count} 条，附件 ${allAtts.length} 个（失败 ${failedAtts}）${failed.length ? `；${failed.length} 个加载失败：${failed.map((f) => `${f.pid}:${f.reason}`).slice(0, 10).join('、')}` : ''}`,
    )
  } catch (e) {
    ui.toast((e as Error).message || '导出失败，请检查网络或 OSS 配置', 'error')
  } finally {
    exportBusy.value = false
  }
}

function onPickImport() {
  fileInput.value?.click()
}

/** 从备份 ZIP（含附件）或旧版 JSON（无附件）导入回收站：
 *  按项目合并去重（以任务 id 为键，导入记录优先），附件按原 key 上传回 OSS，立即写盘 */
async function onImportFile(e: Event) {
  const input = e.target as HTMLInputElement
  const file = input.files?.[0]
  input.value = ''
  if (!file) return
  try {
    let data: { projects?: unknown } = {}
    const attBlobs = new Map<string, Blob>()
    let zip: JSZip | null = null
    try {
      zip = await (await loadJSZip()).loadAsync(file)
    } catch {
      zip = null
    }
    if (zip) {
      const dataFile = zip.file('data.json')
      if (!dataFile) throw new Error('备份 ZIP 缺少 data.json')
      data = JSON.parse(await dataFile.async('string'))
      const prefix = 'attachments/'
      for (const name of Object.keys(zip.files)) {
        if (!name.startsWith(prefix)) continue
        const entry = zip.files[name]
        if (entry.dir) continue
        attBlobs.set(name.slice(prefix.length), await entry.async('blob'))
      }
    } else {
      data = JSON.parse(await file.text())
    }
    if (!data || !Array.isArray(data.projects)) throw new Error('备份文件格式不正确')
    let count = 0
    let touched = 0
    let attOk = 0
    let attFailed = 0
    let remappedCount = 0
    let profileChanged = false
    for (const p of data.projects) {
      const pid = typeof p?.projectId === 'string' && p.projectId ? p.projectId : UNCATEGORIZED
      if (!Array.isArray(p.tasks)) continue
      const list = (p.tasks as Task[]).filter((t) => t && t.id)
      if (!list.length) continue
      // 项目名称随备份一起导入：缺失时注册为已删除项目，回收站可显示原名并支持整项目恢复
      if (pid !== UNCATEGORIZED && !projects.byId(pid)) {
        const meta = (p as { project?: Project | DeletedProject })?.project
        const exportedName = typeof p.name === 'string' && p.name.trim() ? p.name.trim() : ''
        const useName =
          meta?.name ||
          (exportedName && !exportedName.startsWith('未知项目（') ? exportedName : '') ||
          '已删除项目'
        const existing = (projects.deletedProjects ?? []).find((x) => x.id === pid)
        if (!existing) {
          projects.deletedProjects = [
            ...(projects.deletedProjects ?? []),
            {
              id: pid,
              name: useName,
              color: meta?.color || '#3b82f6',
              icon: meta?.icon || '📁',
              deletedAt: (meta as DeletedProject | undefined)?.deletedAt || nowIso(),
            },
          ]
          profileChanged = true
        } else if (useName !== '已删除项目' && existing.name !== useName) {
          existing.name = useName
          profileChanged = true
        }
      }
      // 附件：把 zip 中的二进制上传回用户 OSS。
      // 跨账号/换环境导入时，把备份里「导出账号」的附件 key 重映射到当前账号命名空间
      // （users/<导出账号>/attachments/... → users/<当前账号>/attachments/...），并同步改写任务
      // JSON 里的 meta.key，保证资源图可见、不与共享桶内其它账号的数据交叉（go-forward，不迁移存量）。
      if (auth.creds) {
        const metas = collectAttachments(list)
        const client = await createOssClient(auth.creds)
        for (const meta of metas) {
          const originalKey = meta.key
          const remapped = remapAttachmentKey(originalKey, auth.username)
          if (remapped !== originalKey) {
            meta.key = remapped
            remappedCount += 1
          }
          const blob = attBlobs.get(originalKey)
          if (!blob) {
            attFailed += 1
            continue
          }
          try {
            await client.put(meta.key, blob)
            attOk += 1
          } catch {
            attFailed += 1
          }
        }
      }
      const existing = tasks.trash[pid] ?? []
      tasks.trash[pid] = [...list, ...existing.filter((t) => !list.some((x) => x.id === t.id))]
      // 显式导入 = 用户要把备份里的这些记录找回来：先清除它们的「永久删除墓碑」，
      // 否则下面的写盘过滤会把它们当作已永久删除的记录剔除（表现为「导入后记录不见了」）
      await tasks.clearPurgedTombstones(pid, list.map((t) => t.id))
      const ok = await tasks.saveTrashNow(pid)
      if (ok) {
        touched += 1
        count += list.length
      }
    }
    if (profileChanged && touched > 0) await projects.saveNow()
    if (count > 0) {
      ui.toast(
        attOk || attFailed
          ? `已导入 ${count} 条时间胶囊记录（附件 ${attOk} 个成功${attFailed ? `，${attFailed} 个缺失/失败` : ''}）`
          : `已导入 ${count} 条时间胶囊记录`,
      )
      logAudit(
        '导入时间胶囊备份',
        `${count} 条，附件 ${attOk} 成功 ${attFailed} 失败${remappedCount > 0 ? `，重映射附件 ${remappedCount} 个` : ''}`,
      )
    } else {
      ui.toast('备份文件中没有可导入的任务', 'error')
    }
  } catch (err) {
    ui.toast((err as Error).message || '导入失败，请检查备份文件', 'error')
  }
}

/** 清空回收站：把所有项目的回收站置空并落盘，同时删除对应附件二进制（二次确认） */
async function clearTrash() {
  if (clearBusy.value) return
  clearBusy.value = true
  try {
    const { projects: all, failed } = await collectAllTrash()
    if (!all.length) {
      ui.toast('时间胶囊已为空')
      clearOpen.value = false
      return
    }
    let cleared = 0
    let deletedAtts = 0
    const clearedPids = new Set<string>()
    // 附件删除审计日志汇总（来源=清空时间胶囊，任务名映射到各任务）
    const delFiles: AttachmentDeletionFile[] = []
    let delTotalSize = 0
    for (const p of all) {
      const atts = collectAttachments(p.tasks)
      // 删除物理分片文件（含旧版 trash.json / today_trash.json），项目名随之从扫描结果消失
      await tasks.purgeTrashFiles(p.projectId)
      cleared += p.tasks.length
      clearedPids.add(p.projectId)
      // 清空后再清理附件二进制，避免元数据指向已删除文件
      if (atts.length && auth.creds) {
        await deleteAttachments(auth.creds, atts)
        deletedAtts += atts.length
      }
      // 收集附件 → 任务名映射（主任务与子任务附件都归主任务名）
      const nameByKey = new Map<string, string>()
      for (const t of p.tasks) {
        const tname = t.name || '未命名任务'
        for (const a of t.attachments ?? []) if (a?.key) nameByKey.set(a.key, tname)
        for (const sb of t.subtasks ?? []) for (const a of sb.attachments ?? []) if (a?.key) nameByKey.set(a.key, tname)
      }
      for (const a of atts) {
        delTotalSize += a.size || 0
        delFiles.push({ name: a.name, taskName: nameByKey.get(a.key) ?? '' })
      }
    }
    // 本地扫描结果同步移除被清空的项目
    scanIds.value = scanIds.value.filter((pid) => !clearedPids.has(pid))
    for (const pid of clearedPids) delete scanLatest.value[pid]
    if (clearedPids.has(UNCATEGORIZED)) scanHasUncategorized.value = false
    // 有项目/分片加载失败：未加载的部分不会被删除（安全），但提示用户结果不完整、需重试
    const loadWarn = failed.length
      ? `；${failed.length} 个项目/分片加载失败未清理，请检查网络后重试`
      : ''
    ui.toast(`已清空时间胶囊（${cleared} 条，清理附件 ${deletedAtts} 个）${loadWarn}`)
    logAudit('清空时间胶囊', `${cleared} 条，附件 ${deletedAtts} 个${failed.length ? `；${failed.length} 个加载失败未清理` : ''}`)
    // 附件删除审计日志（统一行为名「删除附件」，来源=清空时间胶囊）
    if (deletedAtts) {
      logAttachmentDeletion({
        source: '清空时间胶囊',
        count: deletedAtts,
        orphanCount: 0,
        totalSize: delTotalSize,
        files: delFiles,
      })
    }
  } catch (e) {
    ui.toast((e as Error).message || '清空失败，请检查网络或 OSS 配置', 'error')
  } finally {
    clearBusy.value = false
    clearOpen.value = false
  }
}

const projectOf = (id: string) => projectById(id)

async function restore(t: Task) {
  if (busy.value) return
  busy.value = true
  try {
    let toProjectId: string | undefined
    // 若任务的原项目已被删除（孤儿任务），恢复时必须归入现有项目，
    // 否则会写入已删除项目的 tasks.json，刷新后任何视图都读不到。
    if (t.projectId && !projects.byId(t.projectId)) {
      const fallback = projects.projects[0]
      if (fallback) {
        toProjectId = fallback.id
      } else {
        const p = projects.addProject('恢复的任务')
        // 兜底新建项目也立即落盘 profile，避免任务恢复成功但项目不在 profile 里形成孤儿数据
        await projects.saveNow()
        toProjectId = p.id
      }
    }
    // 确认式恢复：任务/回收站落盘成功才提示
    const ok = await tasks.restoreConfirmed(t.id, toProjectId)
    if (ok) ui.toast('已恢复')
    // store 失败时已弹错误提示，任务保持在回收站
  } finally {
    busy.value = false
  }
}

/** 恢复整个项目：无重名时还原为独立项目，重名时并入同名项目 */
async function restoreProjectGroup(g: TrashGroup) {
  if (!g.deletedProject) return
  const target = await projects.restoreProject(g.deletedProject.id)
  if (target) ui.toast('项目已恢复')
  else ui.toast('项目恢复失败', 'error')
}

function askDelete(t: Task) {
  deleteTarget.value = t
}

async function confirmDelete() {
  if (!deleteTarget.value) return
  const t = deleteTarget.value
  // 确认按钮前端立即生效：关弹窗；保存结果由回显后的 toast 提示
  deleteTarget.value = null
  const ok = await tasks.permanentDeleteConfirmed(t.projectId, t.id)
  if (ok) ui.toast('已永久删除')
}

/** 任务开始时间：取「提醒/开始」中较晚的那个
 *  （常规任务 = 提醒时间；当天提前提醒时 = 开始时间，耗时不含预告期） */
function taskStartOf(t: Task): string {
  return taskTimeAnchor(t)
}

/** 已完成任务耗时：起点（提醒/开始取较晚者）→ 完成时间（updatedAt）；无起点无法计算，不显示耗时 */
function durationText(t: Task): string {
  if (t.status !== 'completed') return ''
  const s = taskStartOf(t)
  if (!s) return ''
  const diffMs = new Date(t.updatedAt).getTime() - new Date(s).getTime()
  if (!Number.isFinite(diffMs) || diffMs < 0) return ''
  const mins = Math.round(diffMs / 60000)
  if (mins < 1) return '耗时不足1分钟'
  const d = Math.floor(mins / 1440)
  const h = Math.floor((mins % 1440) / 60)
  const m = mins % 60
  const parts: string[] = []
  if (d > 0) parts.push(`${d}天`)
  if (h > 0) parts.push(`${h}小时`)
  if (m > 0 || !parts.length) parts.push(`${m}分钟`)
  return `耗时${parts.join('')}`
}

/** 编辑弹窗：胶囊内任务用胶囊编辑（保留完成/入舱时间），胶囊外待办用普通编辑 */
const editCapsule = ref(true)
/** 日历图点开的待办小块归属日（YYYY-MM-DD）：用于按当天完成对应的重复出现 */
const editCalendarDay = ref<string | null>(null)
/** 日历图点开的待办小块：把「存入时间胶囊」换成「完成该任务」 */
const editCalendarComplete = ref(false)

/** 查找某 id 对应的重复模板 master（repeats 中 template.id 匹配，墓碑除外）；非模板返回 undefined */
function findMasterByTemplateId(taskId: string) {
  for (const pid of Object.keys(tasks.repeats)) {
    const m = (tasks.repeats[pid] ?? []).find((x) => !x.deletedAt && x.template.id === taskId)
    if (m) return m
  }
  return undefined
}

/** 打开任务编辑弹窗（任务详情页已废弃：列表/日历点击任务都直接进编辑） */
function openEdit(t: Task, day?: string) {
  editTask.value = t
  editCapsule.value = t.status !== 'pending'
  // 日历图点开的「未来重复日」小块（重复模板）：编辑保存走未来任务流程
  editTemplateMasterId.value = findMasterByTemplateId(t.id)?.id ?? null
  // 日历图点开的待办小块归属日：待办小块显示「完成该任务」按当天完成
  editCalendarDay.value = day ?? null
  editCalendarComplete.value = !!day && t.status === 'pending'
  editOpen.value = true
}

/** 编辑保存成功：关闭弹窗并提示 */
function onSaved(task: Task) {
  editOpen.value = false
  editTask.value = null
  editTemplateMasterId.value = null
  editCalendarDay.value = null
  editCalendarComplete.value = false
  ui.toast(task.status === 'pending' ? '任务已保存' : '已保存到时间胶囊')
}

/** 日历图「完成该任务」：按当天完成对应的重复出现（只影响该天，不动其它未来日与已完成日） */
async function onCalendarComplete(task: Task) {
  const day = editCalendarDay.value
  editOpen.value = false
  editTask.value = null
  editTemplateMasterId.value = null
  editCalendarDay.value = null
  editCalendarComplete.value = false
  if (!day) return
  const ok = await tasks.completeFutureOccurrence(task.id, day)
  if (ok) ui.toast('任务已完成')
}

/** 日历图「提前存入时间胶囊」确认目标：仅把对应那一天按天删除入舱（重复任务只删该天，任务保留） */
const capsuleTarget = ref<{ id: string; day: string } | null>(null)

/** 日历图待办小块「存入时间胶囊」：先关弹窗，记录归属日，弹确认框 */
function askCalendarDelete(id: string) {
  const day = editCalendarDay.value
  editOpen.value = false
  editTask.value = null
  editTemplateMasterId.value = null
  editCalendarDay.value = null
  editCalendarComplete.value = false
  if (!day) return
  capsuleTarget.value = { id, day }
}

/** 确认后按天存入时间胶囊（仅删除对应那一天的重复出现） */
async function confirmCalendarDelete() {
  const t = capsuleTarget.value
  capsuleTarget.value = null
  if (!t) return
  const ok = await tasks.deleteFutureTaskConfirmed(t.id, t.day)
  if (ok) ui.toast('已存入时间胶囊')
}
</script>

<template>
  <div class="p-4 sm:p-6 max-w-3xl mx-auto">
    <div class="hidden lg:flex items-center gap-2.5">
      <span class="w-9 h-9 rounded-lg bg-white border border-slate-200 text-brand flex items-center justify-center shrink-0">
        <AppIcon name="trash" :size="18" />
      </span>
      <h1 class="text-xl font-bold text-slate-800">时间胶囊</h1>
    </div>
    <div class="mt-0.5 flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between sm:gap-3">
      <div class="text-xs text-slate-400 leading-relaxed">把过去完成删除的时间任务存入胶囊封印起来，减少数据加载带来的性能</div>
      <!-- 导出/导入/清空/扫描：手机上两列等宽（原来四个窄按钮各占一行、右边空一片），宽屏恢复一行 -->
      <div class="grid grid-cols-2 gap-2 sm:flex sm:flex-wrap sm:items-center">
        <button
          class="inline-flex w-full items-center justify-center gap-1.5 px-3 py-1.5 rounded-lg text-xs border border-slate-200 hover:bg-slate-50 disabled:opacity-60 sm:w-auto sm:shrink-0"
          :disabled="exportBusy"
          @click="exportTrash"
        >
          <AppIcon name="download" :size="13" class="text-slate-500" />
          {{ exportBusy ? '导出中…' : '导出备份' }}
        </button>
        <button
          class="inline-flex w-full items-center justify-center gap-1.5 px-3 py-1.5 rounded-lg text-xs border border-slate-200 hover:bg-slate-50 sm:w-auto sm:shrink-0"
          @click="onPickImport"
        >
          <AppIcon name="upload" :size="13" class="text-slate-500" />
          从备份导入
        </button>
        <button
          class="inline-flex w-full items-center justify-center gap-1.5 px-3 py-1.5 rounded-lg text-xs border border-red-200 text-red-500 hover:bg-red-50 disabled:opacity-60 sm:w-auto sm:shrink-0"
          :disabled="clearBusy"
          @click="clearOpen = true"
        >
          <AppIcon name="trash" :size="13" class="shrink-0" />
          {{ clearBusy ? '清空中…' : '清空时间胶囊' }}
        </button>
        <button
          class="inline-flex w-full items-center justify-center gap-1.5 px-3 py-1.5 rounded-lg text-xs border border-slate-200 hover:bg-slate-50 disabled:opacity-60 sm:w-auto sm:shrink-0"
          :disabled="scanning || viewLoading"
          @click="openYearPicker"
        >
          <AppIcon name="search" :size="13" class="text-slate-500" />
          {{ scanning ? '扫描中…' : '扫描时间胶囊文件' }}
        </button>
      </div>
      <input ref="fileInput" type="file" accept=".zip,.json,application/json,application/zip" class="hidden" @change="onImportFile" />
    </div>

    <!-- 多视图切换：项目 / 日历 / 热力图 / 趋势 / 资源
         手机上三列等宽排（5 个正好两行、都看得见），宽屏恢复一行自动换行 -->
    <div class="mt-3 grid grid-cols-3 gap-1.5 sm:flex sm:flex-wrap sm:items-center">
      <button
        v-for="tab in VIEW_TABS"
        :key="tab.key"
        class="inline-flex w-full items-center justify-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition-colors sm:w-auto"
        :class="viewMode === tab.key ? 'bg-brand text-white' : 'border border-slate-200 text-slate-600 hover:bg-slate-50'"
        :disabled="viewLoading"
        @click="switchView(tab.key)"
      >
        <AppIcon :name="tab.icon" :size="14" />
        {{ tab.label }}
      </button>
    </div>

    <!-- 项目视图：搜索 + 按项目分组（默认视图） -->
    <div v-if="viewMode === 'list'">
    <!-- 搜索 + 筛选：关键词覆盖项目名/任务名/内容/子任务/附件名；状态与时间字段严格 AND -->
    <div class="mt-4">
      <div class="relative">
        <AppIcon name="search" :size="15" class="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
        <input
          v-model="searchInput"
          type="text"
          placeholder="搜索项目名 / 任务名 / 内容 / 子任务 / 附件名"
          class="w-full rounded-lg border border-slate-200 bg-white py-2 pl-9 pr-3 text-sm text-slate-700 placeholder:text-slate-400 focus:border-brand focus:outline-none"
        />
      </div>

      <!-- 筛选行：状态 chip + 时间字段 + 起止日期（flex-wrap，窄屏自动换行） -->
      <div class="mt-2 flex flex-wrap items-center gap-1.5">
        <button
          class="rounded-lg border px-2.5 py-1.5 text-xs transition-colors"
          :class="statusCompleted ? 'border-brand bg-brand text-white' : 'border-slate-200 text-slate-600 hover:bg-slate-50'"
          title="只看已完成的任务"
          @click="statusCompleted = !statusCompleted"
        >
          已完成
        </button>
        <button
          class="rounded-lg border px-2.5 py-1.5 text-xs transition-colors"
          :class="statusDeleted ? 'border-red-500 bg-red-500 text-white' : 'border-slate-200 text-slate-600 hover:bg-slate-50'"
          title="只看已删除（存入胶囊时删除）的任务"
          @click="statusDeleted = !statusDeleted"
        >
          已删除
        </button>

        <span class="mx-0.5 h-4 w-px bg-slate-200" aria-hidden="true"></span>

        <select
          v-model="timeField"
          class="rounded-lg border border-slate-200 bg-white px-2 py-1.5 text-xs text-slate-600 focus:border-brand focus:outline-none"
          title="按哪个时间字段筛选（按天，含当天整天）"
        >
          <option value="">不限时间</option>
          <option v-for="o in TIME_FIELD_OPTIONS" :key="o.key" :value="o.key">{{ o.label }}</option>
        </select>
        <template v-if="timeField">
          <input
            v-model="timeFrom"
            type="date"
            :max="timeTo || undefined"
            class="rounded-lg border border-slate-200 bg-white px-2 py-1 text-xs text-slate-600 focus:border-brand focus:outline-none"
            title="起始日期（含当天 00:00）"
          />
          <span class="text-xs text-slate-400">~</span>
          <input
            v-model="timeTo"
            type="date"
            :min="timeFrom || undefined"
            class="rounded-lg border border-slate-200 bg-white px-2 py-1 text-xs text-slate-600 focus:border-brand focus:outline-none"
            title="结束日期（含当天 23:59）"
          />
        </template>
        <div class="ml-auto flex items-center gap-1.5">
          <button
            v-if="!batchMode"
            class="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs text-slate-600 hover:bg-slate-50"
            title="进入批量选择模式：筛选后全选，批量恢复或批量永久删除"
            @click="enterBatchMode"
          >
            <AppIcon name="check-circle" :size="12" class="text-slate-500" />
            批量操作
          </button>
          <template v-if="!batchMode">
            <button
              class="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs text-slate-600 hover:bg-slate-50 disabled:opacity-60"
              title="导出当前筛选/搜索结果（未筛选时导出所选年份全部胶囊任务）为 CSV"
              :disabled="csvBusy"
              @click="exportCsv"
            >
              <AppIcon name="download" :size="12" class="text-slate-500" />
              {{ csvBusy ? '导出中…' : '导出CSV' }}
            </button>
            <button
              v-if="anyCondition"
              class="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs text-slate-500 hover:bg-slate-50"
              title="清空关键词与全部筛选条件"
              @click="resetFilters"
            >
              <AppIcon name="close" :size="12" />
              重置
            </button>
          </template>
        </div>
      </div>

      <!-- 批量操作条：勾选模式下替换导出/重置，全选范围覆盖当前筛选命中的全部记录 -->
      <div
        v-if="batchMode"
        class="mt-2 flex flex-wrap items-center gap-1.5 rounded-lg border border-brand/30 bg-brand/5 px-2.5 py-2"
      >
        <span class="text-xs font-medium text-slate-700">
          已选 {{ batchSelectedCount }} / {{ batchAllCount }} 条
        </span>
        <span class="text-[11px] text-slate-400">
          已完成 {{ batchSelectedStat.completed }} · 已删除 {{ batchSelectedStat.deleted }}
        </span>
        <div class="ml-auto flex flex-wrap items-center gap-1.5">
          <button
            class="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs text-slate-600 hover:bg-slate-50 disabled:opacity-60"
            :disabled="!batchAllCount || batchBusy"
            :title="batchAllSelected ? '取消全部勾选' : '全选当前筛选命中的全部记录'"
            @click="askSelectAll"
          >
            <AppIcon name="check" :size="12" class="text-slate-500" />
            {{ batchAllSelected ? '取消全选' : `全选（共 ${batchAllCount} 条）` }}
          </button>
          <button
            class="inline-flex items-center gap-1 rounded-lg border border-brand/30 px-2.5 py-1.5 text-xs text-brand hover:bg-brand/5 disabled:opacity-60"
            :disabled="!batchSelectedCount || batchBusy"
            title="批量恢复为活跃任务"
            @click="askBatchRestore"
          >
            <AppIcon name="rotate-ccw" :size="12" class="shrink-0" />
            批量恢复
          </button>
          <button
            class="inline-flex items-center gap-1 rounded-lg border border-red-200 px-2.5 py-1.5 text-xs text-red-500 hover:bg-red-50 disabled:opacity-60"
            :disabled="!batchSelectedCount || batchBusy"
            title="批量永久删除（不可恢复）"
            @click="askBatchDelete"
          >
            <AppIcon name="trash" :size="12" class="shrink-0" />
            {{ batchBusy ? '处理中…' : '批量永久删除' }}
          </button>
          <button
            class="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs text-slate-500 hover:bg-slate-50"
            :disabled="batchBusy"
            title="退出批量模式"
            @click="exitBatchMode"
          >
            <AppIcon name="close" :size="12" />
            退出批量
          </button>
        </div>
      </div>

      <div v-if="batchMode" class="mt-1.5 space-y-0.5 text-[11px] text-slate-400">
        <p>全选覆盖当前筛选命中的全部记录（含未展开的项目与月份）；未设置条件时全选会先弹确认。</p>
        <p v-if="batchSelectedCount && batchOrphanCount" class="text-amber-600">
          {{ batchOrphanCount }} 条的原项目已删除，恢复时会统一归入「{{ batchFallbackName }}」。
        </p>
      </div>

      <!-- 结果统计 / 口径提示 -->
      <div v-if="anyCondition" class="mt-1.5 flex flex-wrap gap-x-3 gap-y-1 text-[11px] text-slate-400">
        <span>筛选出 {{ projectGroups.length }} 个项目 / {{ hitTotal }} 条记录</span>
        <template v-if="timeFilterActive">
          <span>「{{ timeFieldLabel }}」为空的任务不参与时间筛选</span>
          <span v-if="!timeFrom && !timeTo">可再选起止日期收窄范围</span>
        </template>
        <span v-else>所选年份数据已全部加载，可直接搜索</span>
      </div>
    </div>

    <div v-if="!projectGroups.length" class="mt-4 py-16 text-center text-sm text-slate-400">
      <template v-if="!statusCompleted && !statusDeleted">请至少勾选「已完成」或「已删除」</template>
      <template v-else-if="anyCondition">
        <p>当前年份没有符合筛选条件的记录</p>
        <p class="mt-1.5 text-[11px] text-slate-400">
          搜索与筛选只覆盖当前选中年份，可点击右上角「扫描时间胶囊文件」切换到其他年份
        </p>
      </template>
      <template v-else>该年份暂无胶囊数据，可点击右上角「扫描时间胶囊文件」切换年份</template>
    </div>
    <div v-for="g in paginatedGroups" :key="g.key" class="mt-4">
      <div class="flex items-center gap-2 mb-2">
        <button
          class="flex items-center gap-2 flex-1 min-w-0 px-0.5 py-1 rounded-lg hover:bg-slate-50 text-left"
          :title="isExpanded(g.key) ? '点击折叠' : '点击展开并加载该项目时间胶囊'"
          @click="toggleGroup(g.key)"
        >
          <span class="w-4 flex items-center justify-center text-slate-400 shrink-0">
            <AppIcon :name="isExpanded(g.key) ? 'chevron-down' : 'chevron-right'" :size="14" />
          </span>
          <span class="text-sm font-medium text-slate-600 truncate">{{ g.label }}</span>
          <span v-if="g.deleted" class="shrink-0 text-[11px] text-slate-400">已删除项目</span>
          <span class="shrink-0 text-[11px] text-slate-400">（{{ trashTotal(g) }}）</span>
        </button>
        <button
          v-if="g.deleted"
          class="shrink-0 px-3 py-1 rounded-lg text-xs text-brand border border-brand/30 hover:bg-brand/5"
          title="恢复整个项目（重名时自动合并进同名项目）"
          @click="restoreProjectGroup(g)"
        >
          <AppIcon name="rotate-ccw" :size="12" class="shrink-0" />
          恢复整个项目
        </button>
      </div>
      <div v-if="isExpanded(g.key)" class="space-y-2">
        <div v-for="mg in visibleMonthGroups(g)" :key="mg.key">
            <div class="px-0.5 pt-1 pb-0.5 text-xs font-medium text-slate-500">
              {{ monthLabel(mg.key) }} · {{ mg.tasks.length }} 条
            </div>
            <div class="space-y-2">
              <div
                v-for="t in mg.tasks"
                :key="t.id"
                v-memo="[t.id, t.name, t.status, t.updatedAt, t.projectId, searchQuery, timeField, statusCompleted, statusDeleted, batchMode, batchTick]"
                class="cursor-pointer bg-white rounded-lg border p-4 flex flex-wrap items-center gap-3 hover:bg-slate-50/60"
                :class="batchMode && isSelected(t) ? 'border-brand bg-brand/5' : 'border-slate-200'"
                :title="batchMode ? '点击勾选 / 取消勾选该任务' : '点击编辑该任务'"
                @click="batchMode ? toggleSelect(t) : openEdit(t)"
              >
                <input
                  v-if="batchMode"
                  type="checkbox"
                  class="h-4 w-4 shrink-0 cursor-pointer accent-brand"
                  :checked="isSelected(t)"
                  :title="isSelected(t) ? '取消勾选' : '勾选该任务'"
                  @click.stop="toggleSelect(t)"
                />
              <div class="flex-1 min-w-0">
                <div class="flex items-center gap-2">
                  <span class="text-sm font-medium text-slate-700 truncate">{{ t.name || '未命名任务' }}</span>
                  <span
                    class="text-[11px] px-1.5 py-0.5 rounded-full shrink-0"
                    :class="t.status === 'deleted' ? 'bg-red-50 text-red-500' : 'bg-slate-100 text-slate-500'"
                  >
                    {{ t.status === 'deleted' ? '已删除' : '已完成' }}
                  </span>
                  <span
                    v-if="durationText(t)"
                    class="shrink-0 rounded-full border border-slate-100 bg-slate-50 px-1.5 py-0.5 text-[11px] text-slate-400"
                    :title="`开始：${taskStartOf(t).slice(0, 16)} → 完成：${t.updatedAt.slice(0, 16)}`"
                  >
                    {{ durationText(t) }}
                  </span>
                </div>
                <div class="mt-1 flex flex-wrap gap-x-4 gap-y-0.5 text-[11px] text-slate-400">
                  <span>{{ t.projectId ? (projectOf(t.projectId)?.name ?? '未知项目') : '无分类' }}</span>
                  <span>{{ formatTodayTitle(t.updatedAt) }}</span>
                  <span v-if="timeFilterActive && timeField !== 'done' && timeRawOf(t, timeField)" class="text-slate-500">
                    {{ timeFieldLabel }}：{{ timeTextOf(t, timeField) }}
                  </span>
                  <span v-if="hitHintOf(t)" class="text-brand/70">{{ hitHintOf(t) }}</span>
                </div>
              </div>
              <!-- 操作按钮：批量模式下隐藏，避免与勾选点击冲突（窄屏换行到下一行并均分宽度） -->
              <div v-if="!batchMode" class="w-full sm:w-auto flex items-center gap-1.5">
                <button
                  class="inline-flex items-center justify-center gap-1 px-3 py-1.5 rounded-lg text-xs text-slate-600 border border-slate-200 hover:bg-slate-50 flex-1 sm:flex-none shrink-0"
                  title="编辑任务"
                  @click.stop="openEdit(t)"
                >
                  <AppIcon name="edit" :size="13" class="shrink-0" />
                  编辑
                </button>
                <button
                  class="px-3 py-1.5 rounded-lg text-xs text-brand border border-brand/30 hover:bg-brand/5 flex-1 sm:flex-none shrink-0"
                  @click.stop="restore(t)"
                >
                  恢复
                </button>
                <button
                  class="px-3 py-1.5 rounded-lg text-xs text-red-500 border border-red-200 hover:bg-red-50 flex-1 sm:flex-none shrink-0"
                  @click.stop="askDelete(t)"
                >
                  永久删除
                </button>
              </div>
            </div>
            </div>
        </div>
        <button
          v-if="!anyCondition && !batchMode && (visibleMonths[g.key] ?? MONTHS_VISIBLE) < g.monthGroups.length"
          class="mt-1 w-full py-2 rounded-lg text-xs text-brand border border-brand/30 hover:bg-brand/5"
          @click="loadMoreGroup(g.key)"
        >
          <AppIcon name="chevron-down" :size="13" class="inline-block -mt-0.5 mr-1" />
          加载更早月份
        </button>
      </div>
    </div>

    <div
      v-if="totalPages > 1"
      class="mt-6 flex flex-wrap items-center justify-center gap-1.5 text-xs"
    >
      <button
        class="px-2.5 py-1.5 rounded-lg border border-slate-200 text-slate-600 hover:bg-slate-50 disabled:opacity-50 disabled:cursor-not-allowed"
        :disabled="page <= 1"
        @click="goToPage(page - 1)"
      >
        上一页
      </button>
      <template v-for="(it, i) in pageItems" :key="i">
        <span v-if="it === '…'" class="px-1 text-slate-400 select-none">…</span>
        <button
          v-else
          class="w-8 py-1.5 rounded-lg border"
          :class="it === page ? 'bg-brand text-white border-brand' : 'border-slate-200 text-slate-600 hover:bg-slate-50'"
          @click="goToPage(it)"
        >
          {{ it }}
        </button>
      </template>
      <button
        class="px-2.5 py-1.5 rounded-lg border border-slate-200 text-slate-600 hover:bg-slate-50 disabled:opacity-50 disabled:cursor-not-allowed"
        :disabled="page >= totalPages"
        @click="goToPage(page + 1)"
      >
        下一页
      </button>
      <span class="ml-2 flex items-center gap-1 text-slate-400">
        共 {{ projectGroups.length }} 个项目 / {{ totalPages }} 页
        <input
          v-model.number="jumpPage"
          type="number"
          min="1"
          :max="totalPages"
          class="w-14 rounded-lg border border-slate-200 px-1.5 py-1 text-center"
          @keyup.enter="goToPage(jumpPage)"
        />
        <button
          class="px-2 py-1 rounded-lg border border-slate-200 text-slate-600 hover:bg-slate-50"
          @click="goToPage(jumpPage)"
        >
          跳至
        </button>
      </span>
    </div>
    </div>

    <!-- 多视图：日历 / 热力图 / 趋势（数据为当前所选年份，切换视图不触发网络请求） -->
    <div v-else class="mt-4">
      <div v-if="viewLoading" class="flex items-center justify-center gap-2 rounded-lg border border-slate-200 bg-white py-16 text-sm text-slate-500">
        <AppIcon name="refresh" :size="16" class="animate-spin text-brand" />
        正在下载OSS数据并进行本地计算中......
      </div>
      <template v-else>
        <div class="mb-3 text-[11px] text-slate-400">当前展示 {{ viewYear }} 年数据；切换年份请点击「扫描时间胶囊文件」。</div>
        <TimeCapsuleResources v-if="viewMode === 'resources'" :year="viewYear" />
        <TimeCapsuleCalendar
          v-else-if="viewMode === 'calendar'"
          :tasks="completedCapsuleTasks"
          :pending="pendingActiveTasks"
          :repeats="repeatMastersForCalendar"
          :month="viewMonth"
          :min-month="viewYear + '-01'"
          :max-month="viewYear + '-12'"
          :project-name="projectNameOf"
          @change-month="onViewMonthChange"
          @open-task="openEdit"
        />
        <TimeCapsuleHeatmap
          v-else-if="viewMode === 'heatmap'"
          :tasks="completedCapsuleTasks"
          :year="viewYear"
        />
        <TimeCapsuleTrend
          v-else-if="viewMode === 'trend'"
          :tasks="completedCapsuleTasks"
          :year="viewYear"
        />
      </template>
    </div>

    <!-- 批量操作确认：未筛选时全选 / 批量永久删除 / 批量恢复 -->
    <ConfirmDialog
      :open="batchSelectAllOpen"
      title="全选本年全部记录"
      :message="batchSelectAllMessage"
      :confirm-text="`全选 ${batchAllCount} 条`"
      :disabled="batchBusy"
      @confirm="selectAllNow"
      @cancel="batchSelectAllOpen = false"
    />
    <ConfirmDialog
      :open="batchDeleteOpen"
      title="批量永久删除"
      :message="batchDeleteMessage"
      confirm-text="永久删除"
      :danger="true"
      :disabled="batchBusy"
      @confirm="confirmBatchDelete"
      @cancel="batchDeleteOpen = false"
    />
    <ConfirmDialog
      :open="batchRestoreOpen"
      title="批量恢复"
      :message="batchRestoreMessage"
      :confirm-text="`恢复 ${batchSelectedCount} 条`"
      :disabled="batchBusy"
      @confirm="confirmBatchRestore"
      @cancel="batchRestoreOpen = false"
    />

    <ConfirmDialog
      :open="!!deleteTarget"
      title="永久删除"
      message="永久删除后无法恢复，确定继续吗？"
      confirm-text="永久删除"
      :danger="true"
      @confirm="confirmDelete"
      @cancel="deleteTarget = null"
    />
    <ConfirmDialog
      :open="!!capsuleTarget"
      title="存入时间胶囊"
      message="确定将该任务存入时间胶囊吗？将仅删除对应那一天的重复出现，可在时间胶囊恢复。"
      confirm-text="存入时间胶囊"
      confirm-icon="trash"
      @confirm="confirmCalendarDelete"
      @cancel="capsuleTarget = null"
    />
    <ConfirmDialog
      :open="clearOpen"
      title="清空时间胶囊"
      message="将永久删除时间胶囊中的全部任务，且无法恢复，确定清空吗？建议先导出备份。"
      confirm-text="确认清空"
      :danger="true"
      :disabled="clearBusy"
      @confirm="clearTrash"
      @cancel="clearOpen = false"
    />

    <!-- 年份选择弹窗：一次性选择，确认后关闭并切年 -->
    <div
      v-if="pickerOpen"
      class="fixed inset-0 z-50 flex items-center justify-center bg-black/30 p-4"
      @click.self="pickerOpen = false"
    >
      <div class="w-full max-w-sm rounded-2xl bg-white p-5 shadow-xl">
        <div class="text-base font-semibold text-slate-800">选择胶囊年份</div>
        <div class="mt-1 text-xs text-slate-400">切换后将只加载该年数据并自动切换到日历图</div>
        <div class="mt-4 grid grid-cols-4 gap-2">
          <button
            v-for="y in pickerYears"
            :key="y"
            class="rounded-lg border px-2 py-2 text-sm"
            :class="y === yearPicked ? 'bg-brand text-white border-brand' : 'border-slate-200 text-slate-600 hover:bg-slate-50'"
            @click="yearPicked = y"
          >
            {{ y }}
          </button>
        </div>
        <div class="mt-5 flex justify-end gap-2">
          <button class="px-3 py-1.5 rounded-lg border border-slate-200 text-slate-600" @click="pickerOpen = false">取消</button>
          <button class="px-3 py-1.5 rounded-lg bg-brand text-white" :disabled="!!viewLoading" @click="confirmYearPick">确认切换</button>
        </div>
      </div>
    </div>

    <TaskModal
      v-model:open="editOpen"
      :task="editTask"
      :capsule-edit="editCapsule"
      :template-master-id="editTemplateMasterId"
      :calendar-complete="editCalendarComplete"
      @saved="onSaved"
      @complete="onCalendarComplete"
      @delete="askCalendarDelete"
    />
  </div>
</template>
