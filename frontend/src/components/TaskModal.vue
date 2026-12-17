<script setup lang="ts">
import { computed, nextTick, onUnmounted, ref, watch } from 'vue'
import { useProjectsStore } from '@/stores/projects'
import { useAuthStore } from '@/stores/auth'
import { useTasksStore } from '@/stores/tasks'
import { dateKeyOf, fromLocalInput, nowIso, taskTimeAnchor, toLocalInput, todayKey } from '@/utils/time'
import { useUiStore } from '@/stores/ui'
import { deleteAttachments, downloadAttachment, formatSize, isPreviewable, ossFileName } from '@/utils/attachments'
import { base64ToFile, imageFileName, imageFingerprint, MAX_SHOWN_IMAGES, readRecentImages, type RecentImageData } from '@/utils/recentImages'
import { cancelSessionUploads, cancelUploadByMetaId, commitUploads, enqueueUploads, getActiveUploadCount, getSessionInflight, subscribeUploads, type BackgroundUploadState, type InFlightUpload } from '@/utils/backgroundUpload'
import AttachmentPreviewModal from './AttachmentPreviewModal.vue'
import QuickDurationChips from './QuickDurationChips.vue'
import { logAttachmentDeletion } from '@/utils/audit'
import { saveBlobToDevice } from '@/utils/saveBlob'
import { ensureLegalCalendar } from '@/utils/legalWorkday'
import { currentOrNextOccurrence, firstOccurrenceDate, isNewStyleRepeat, isRepeatDay, repeatShapeEquals } from '@/utils/repeat'
import { REPEAT_TYPES } from '@/types'
import type { AttachmentMeta, RepeatRule, RepeatType, Subtask, SubtaskDraft, Task, TaskDraft } from '@/types'
import AppIcon from '@/components/AppIcon.vue'
import { isAiConfigured, AiTitleError } from '@/utils/aiTitle'
import { getAiEnabledCache, scheduleTitleNaming } from '@/utils/aiNaming'
import {
  createAiCallStats,
  logAiTaskUsage,
  refineTaskDraft,
  type RefineRound,
  type SpeechContext,
} from '@/utils/aiTaskParse'
import { collectAttachmentImages } from '@/utils/attachmentImages'
import { startVoiceCapture } from '@/composables/useVoiceInput'

const props = defineProps<{
  open: boolean
  projectId?: string
  task?: Task | null
  /** 新建时默认的开始时间（datetime-local 字符串） */
  initialStart?: string
  /** 子任务模式：复用主任务弹窗新增/编辑子任务 */
  subtaskMode?: boolean
  subtask?: Subtask | null
  parentTask?: Task | null
  /** 非空时表示正在编辑“未来任务”里的重复出现模板：保存走 saveFutureOccurrenceConfirmed（masterId = 重复任务源任务 id） */
  templateMasterId?: string | null
  /** 时间胶囊编辑模式：任务保持在胶囊内（状态不变），保存写回胶囊而不是活跃任务；保留完成/入舱时间 */
  capsuleEdit?: boolean
  /** 日历图里点击待办小块：把「存入时间胶囊」按钮换成「完成该任务」 */
  calendarComplete?: boolean
  /** 语音新建时预填的草稿（名称/描述/开始/截止/提醒/重复/项目 + 最初识别原文）；
   *  只在「新建主任务」时生效，编辑已有任务/子任务/胶囊编辑一律忽略 */
  initialDraft?: TaskDraft | null
}>()
const emit = defineEmits<{
  'update:open': [boolean]
  saved: [Task]
  savedSubtask: [parentTaskId: string, subtask: Subtask]
  delete: [string]
  /** 日历图里「完成该任务」：通知父组件按当天完成对应重复出现 */
  complete: [Task]
}>()

const projects = useProjectsStore()
const tasks = useTasksStore()
const auth = useAuthStore()
const ui = useUiStore()
/** 默认项目：今日视图新建任务固定选中「项目列表里的第一个」（项目顺序即侧边栏拖拽顺序），
 *  不再记忆上次选择；进入项目页新建时由 projectId prop 固定为当前项目，编辑已有任务时仍用任务原项目。 */
/** 所属项目下拉选项：时间胶囊编辑时任务可能属于已删除项目，需一并提供，避免无法保留原项目 */
const projectOptions = computed(() =>
  props.capsuleEdit
    ? [...projects.projects, ...(projects.deletedProjects ?? [])]
    : projects.projects,
)

/** 弹窗标题：时间胶囊编辑模式单独命名，区分于普通任务编辑 */
const modalTitle = computed(() => {
  if (props.subtaskMode) return props.subtask ? '编辑子任务' : '添加子任务'
  if (props.capsuleEdit) return '编辑时间胶囊任务'
  return props.task ? '编辑任务' : '新建任务'
})

const name = ref('')
const description = ref('')
const start = ref('')
const end = ref('')
const reminder = ref('')
const projectId = ref('')
const status = ref<'pending' | 'completed'>('pending')
const err = ref('')

/** 子任务本地编辑列表（新增/勾选/编辑/删除；保存时随主任务写回，普通编辑与时间胶囊编辑共用，不丢子任务附件） */
const capsuleSubs = ref<Subtask[]>([])
/** 正在编辑的子任务下标：-1 = 新增，null = 未在编辑 */
const capsuleSubEditIndex = ref<number | null>(null)
/** 子任务编辑表单（名称/描述/起止/提醒，新增与编辑共用） */
const capsuleSubForm = ref({ name: '', description: '', startTime: '', endTime: '', reminderTime: '' })

/** 重复任务设置（仅主任务；子任务不支持重复） */
const repeatEnabled = ref(false)
const repeatType = ref<RepeatType>('daily')
const repeatInterval = ref(1)
const repeatWeekdays = ref<number[]>([])
const repeatMonthDay = ref(1)
/** 每年重复：目标月份（1-12），默认取开始日期所在月 */
const repeatYearMonth = ref(1)
const repeatEndAfter = ref('')
/** 指定日期重复：勾选的多个特定日期（YYYY-MM-DD，升序去重，每个日期各出现一次） */
const repeatDates = ref<string[]>([])
/** 月历多选器：当前查看的年月（0 基月） */
const repeatDateView = ref({ y: new Date().getFullYear(), m: new Date().getMonth() })
/** 月历多选器：本次勾选、待「添加选中」一次性提交的日期集合 */
const repeatDateSelection = ref<Set<string>>(new Set())
watch(
  () => props.open,
  (v) => {
    if (v) {
      void ensureLegalCalendar(new Date().getFullYear())
      void ensureLegalCalendar(new Date().getFullYear() + 1)
    }
  },
)
const monthDayTouched = ref(false)
const yearMonthTouched = ref(false)
const WEEKDAY_SHORT = ['日', '一', '二', '三', '四', '五', '六']

/** 是否为「新模型」重复任务：编辑时看任务规则是否带 start（老重复数据走旧逻辑）；
 *  新建时勾选重复即按新模型（提醒时间只选时分）。 */
const isNewStyleRepeatTask = computed(() => {
  if (props.subtaskMode) return false
  if (props.task?.repeat) return isNewStyleRepeat(props.task.repeat)
  return repeatEnabled.value
})

/** 勾选/取消重复任务：提醒时间在「仅时分」与「完整日期时间」输入间切换 */
watch(repeatEnabled, (v) => {
  if (props.subtaskMode) return
  if (v) {
    // 切换为重复（新模型）：把完整 datetime 退化为时分，匹配 time 输入框
    if (isNewStyleRepeatTask.value && reminder.value.length > 5) {
      reminder.value = reminder.value.slice(11, 16)
    }
  } else if (isNewStyleRepeatTask.value || isNewStyleRepeat(props.task?.repeat)) {
    // 取消重复：恢复为完整 datetime（基于任务原有提醒时间，避免遗留纯时分值）
    const orig = props.task?.reminderTime
    if (orig) reminder.value = toLocalInput(orig)
  }
})

/** 用户勾选「重复任务」：清空开始/截止时间（重复任务周期由规则相位 rule.start 决定，开始/截止不参与）；
 *  仅用户手动勾选时触发（@change），打开已是重复任务的编辑弹窗不会被清空；
 *  输入框不锁定，用户仍可手动再填开始/截止时间 */
function onRepeatToggle() {
  if (repeatEnabled.value) {
    start.value = ''
    end.value = ''
  }
}


/** 新建任务时提前生成 id，供附件 OSS 路径与最终任务共用 */
const localTaskId = ref('')
/** 附件 OSS 目录归属：子任务归父任务，主任务归任务自身 */
const taskIdForAtt = computed(() =>
  props.subtaskMode ? (props.parentTask?.id ?? '') : (props.task?.id ?? localTaskId.value),
)
const attachments = ref<AttachmentMeta[]>([])
/** 打开弹窗时已有的附件 id（保存后清空），用于“取消”时清理本次新上传的孤文件 */
const originalIds = ref<Set<string>>(new Set())
/** 本次打开弹窗中被移除的附件（仅在保存时真正删除 OSS 文件；取消保存则保留） */
const removedAttachments = ref<AttachmentMeta[]>([])
const savedFlag = ref(false)
/** 保存已提交（后台写 OSS 中）：仅用于防重复提交，弹窗已立即关闭 */
const saving = ref(false)
const uploading = ref(false)
const activeUploadCount = ref(0)
/** 本次打开弹窗中正在排队 / 上传中的文件（附件区显示“等待上传…/正在上传…”行） */
const inflightUploads = ref<InFlightUpload[]>([])
/** 附件后台上传队列的会话标识：每次打开弹窗一个新会话（选择文件即入队上传，保存不等待） */
const sessionUid = ref('')
let unsubUploads: (() => void) | null = null
/** 新子任务在打开弹窗时生成 id（附件上传归属与最终保存共用，避免保存时才确定） */
const localSubtaskId = ref('')
const uploadErr = ref('')
const previewMeta = ref<AttachmentMeta | null>(null)
/** 附件区小提示条候选：相册最近新增图片（截图/照片），勾选后加入附件列表并移除 */
const recentImageOffers = ref<RecentImageData[]>([])
const fileInput = ref<HTMLInputElement | null>(null)
/** 描述文本框引用：内容变多时自动增高 */
const descriptionRef = ref<HTMLTextAreaElement | null>(null)
/** 名称输入框引用：新建任务/子任务时自动聚焦 */
const nameInputRef = ref<HTMLInputElement | null>(null)
/** 拖放高亮：拖文件到弹窗时提示可上传附件 */
const isDragOver = ref(false)
let dragDepth = 0

/** 描述文本框随内容自动增高（上限 200px，超出出现滚动条） */
function autoResizeDescription() {
  const el = descriptionRef.value
  if (!el) return
  el.style.height = 'auto'
  el.style.height = `${Math.min(el.scrollHeight, 200)}px`
}

watch(
  () => props.open,
  (v) => {
    if (!v) {
      recentImageOffers.value = []
      inflightUploads.value = []
      refineHistory.value = []
      return
    }
    // 新会话：重置后台上传队列订阅（旧会话已由保存/取消清理，这里只换订阅）
    sessionUid.value = crypto.randomUUID()
    // 每次打开都是新会话：改改历史不跨弹窗复用
    refineHistory.value = []
    unsubUploads?.()
    unsubUploads = subscribeUploads(sessionUid.value, onBackgroundUpload)
    uploading.value = false
    const isSub = !!props.subtaskMode
    const t = isSub ? null : props.task
    const s = isSub ? props.subtask : null
    name.value = isSub ? (s?.name ?? '') : (t?.name ?? '')
    description.value = isSub ? (s?.description ?? '') : (t?.description ?? '')
    start.value = isSub
      ? toLocalInput(s?.startTime)
      : toLocalInput(t?.startTime) || (t ? '' : props.initialStart ?? '')
    end.value = toLocalInput(isSub ? s?.endTime : t?.endTime)
    const _rt = toLocalInput(isSub ? s?.reminderTime : t?.reminderTime)
    reminder.value = !isSub && t?.repeat && isNewStyleRepeat(t.repeat) ? (_rt ? _rt.slice(11, 16) : '') : _rt
    projectId.value = t?.projectId ?? props.projectId ?? (projects.projects[0]?.id ?? '')
    status.value = t?.status === 'completed' ? 'completed' : 'pending'
    const r = isSub ? null : (t?.repeat ?? null)
    repeatEnabled.value = !!r
    repeatType.value = r?.type === 'workday' ? 'legalWorkday' : (r?.type ?? 'daily') // 旧「每个工作日」并入「每个法定工作日」
    repeatInterval.value = Math.max(1, r?.interval || 1)
    repeatWeekdays.value = r?.weekdays ? [...r.weekdays] : []
    repeatMonthDay.value = r?.monthDay ?? (start.value ? new Date(start.value).getDate() : 1)
    monthDayTouched.value = !!r?.monthDay
    repeatYearMonth.value = r?.yearMonth ?? (start.value ? new Date(start.value).getMonth() + 1 : new Date().getMonth() + 1)
    yearMonthTouched.value = !!r?.yearMonth
    repeatEndAfter.value = r?.endAfter ?? ''
    repeatDates.value = r?.dates ? [...r.dates].sort() : []
    repeatDateSelection.value = new Set()
    const _now = new Date()
    repeatDateView.value = { y: _now.getFullYear(), m: _now.getMonth() }
    err.value = ''
    uploadErr.value = ''
    localTaskId.value = t?.id ?? crypto.randomUUID()
    localSubtaskId.value = isSub ? (s?.id ?? crypto.randomUUID()) : ''
    attachments.value = [...(isSub ? (s?.attachments ?? []) : (t?.attachments ?? []))]
    originalIds.value = new Set(attachments.value.map((a) => a.id))
    removedAttachments.value = []
    // 子任务本地编辑列表（普通编辑与时间胶囊编辑共用：副本，避免直接改任务数据）
    capsuleSubs.value = isSub ? [] : [...(t?.subtasks ?? [])].map((s) => ({ ...s }))
    capsuleSubEditIndex.value = null
    savedFlag.value = false
    previewMeta.value = null
    // 语音新建的预填草稿：在上面那套默认值之后覆盖（草稿里空着的字段保持默认，
    // 例如项目页新建时开始时间仍为空、今日页仍默认当前时刻）
    const draft = isSub ? null : props.task ? null : props.initialDraft
    if (draft) applyDraftToForm(draft)
    void nextTick(autoResizeDescription)
    // 新建任务/子任务：光标默认聚焦到名称输入框；编辑已有任务时不自动聚焦。
    // 语音预填的草稿不再自动聚焦——用户刚说完话，立刻弹起手机键盘会挡住刚填好的内容。
    const isCreating = isSub ? !s : !t
    if (isCreating && !draft) void nextTick(() => nameInputRef.value?.focus())
    // App 端：检测相册最近新增图片（截图/照片），新建/编辑任务、新建子任务都会提示
    void offerRecentImages()
  },
)

watch(repeatType, (t) => {
  // 切到“每周”且未勾选星期时，默认按开始日期所在星期；切到“每月”默认按开始日期
  if (t === 'weekly' && !repeatWeekdays.value.length) {
    const dt = start.value ? new Date(start.value) : new Date()
    repeatWeekdays.value = [dt.getDay()]
  } else if (t === 'monthly' && !monthDayTouched.value) {
    const d = start.value ? new Date(start.value).getDate() : new Date().getDate()
    repeatMonthDay.value = d
  } else if (t === 'yearly' && !yearMonthTouched.value) {
    // 切到“每年”：月份默认按开始日期所在月，日期默认按开始日期所在日
    const dt = start.value ? new Date(start.value) : new Date()
    repeatYearMonth.value = dt.getMonth() + 1
    repeatMonthDay.value = dt.getDate()
  }
})

/** 切“每年”的月份时，日期联动钳制到该月天数上限（如 2 月 31 → 29） */
watch(repeatYearMonth, (m) => {
  const max = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][m - 1] ?? 31
  if (repeatMonthDay.value > max) repeatMonthDay.value = max
})

/** 纯关闭弹窗（不清理附件；保存提交后立即调用） */
function close() {
  emit('update:open', false)
}

/** 用户主动取消（点取消/空白处）：关闭并清理本次新上传的孤文件（未保存的编辑不保留） */
function cancel() {
  // 正在保存时视为提交后的关闭，附件属于正在保存的任务，不清理
  if (saving.value) {
    close()
    return
  }
  // 取消：停止本次会话的后台上传并清理孤文件（未保存的编辑不保留）
  cancelSessionUploads(sessionUid.value)
  cleanupNewUploads()
  savedFlag.value = false
  close()
}

/** 清理本次打开弹窗中新上传但未保存（或保存失败）的 OSS 孤文件 */
function cleanupNewUploads() {
  if (!auth.creds) return
  const newOnes = attachments.value.filter((a) => !originalIds.value.has(a.id))
  if (newOnes.length) void deleteAttachments(auth.creds, newOnes)
  // 附件删除审计日志（统一行为名「删除附件」，来源=上传清理；未保存故无对应任务）
  if (newOnes.length) {
    logAttachmentDeletion({
      source: '上传清理',
      count: newOnes.length,
      orphanCount: newOnes.length,
      totalSize: newOnes.reduce((s, a) => s + (a.size || 0), 0),
      files: newOnes.map((a) => ({ name: a.name, taskName: '' })),
    })
  }
}

/** 把语音草稿铺进表单：只覆盖草稿里明确给了的字段，其余保持上面的默认值。
 *  重复规则要先铺（提醒输入框的类型/时分截断依赖 repeatEnabled），提醒最后铺。 */
function applyDraftToForm(d: TaskDraft, opts?: { allowSubtaskRemoval?: boolean }): void {
  if (d.name !== undefined) name.value = d.name
  if (d.description !== undefined) description.value = d.description
  if (d.start !== undefined) start.value = d.start
  if (d.end !== undefined) end.value = d.end

  const r = d.repeat ?? null
  repeatEnabled.value = !!r
  if (r) {
    repeatType.value = r.type
    repeatInterval.value = Math.max(1, r.interval || 1)
    repeatWeekdays.value = r.weekdays ? [...r.weekdays] : []
    repeatMonthDay.value =
      r.monthDay ?? (d.start ? new Date(d.start).getDate() : 1)
    // 草稿给了明确的「几号」就是用户意图，打个 touched 标记，
    // 否则 repeatType 的 watcher 会用开始日把 5 号覆盖成当天
    monthDayTouched.value = r.monthDay !== undefined
    repeatYearMonth.value =
      r.yearMonth ?? (d.start ? new Date(d.start).getMonth() + 1 : new Date().getMonth() + 1)
    yearMonthTouched.value = r.yearMonth !== undefined
    repeatDates.value = r.dates ? [...r.dates].sort() : []
  }

  if (d.projectId && projectOptions.value.some((p) => p.id === d.projectId)) {
    projectId.value = d.projectId
  }
  if (d.reminder !== undefined) {
    // 重复任务的提醒只有时分；普通任务是完整日期时间
    reminder.value = d.reminder && d.reminder.length > 5 && isNewStyleRepeatTask.value
      ? d.reminder.slice(11, 16)
      : d.reminder
  }
  // 子任务：undefined = 草稿没提（保持面板原样）；给了数组才覆盖/增删
  if (d.subtasks !== undefined) applySubtaskDraft(d.subtasks, !!opts?.allowSubtaskRemoval)
}

/** 子任务条数/名单条上限：与解析层保持一致，避免两边口径分叉。
 *  「每隔 N 分钟排到某个时间」可能有几十条，上限给小了会把用户要的条目截掉。 */
const SUBTASK_MAX = 60
const SUBTASK_NAME_MAX = 24
const SUBTASK_DESC_MAX = 5000

/** 「再改改」里出现这些字眼，才允许真的移除草稿没列出的旧子任务；
 *  否则一律保留——防止模型漏列，把用户手动整理好的子任务弄丢。 */
const SUBTASK_REMOVE_WORD = /删|去掉|移除|不要|取消|改成|换成|改名|改叫|别要/

/** 子任务行上的时间小字：有提醒或开始就显示一个易懂的时间（当天只显示时:分，跨天带月-日）。
 *  AI 按你的话给子任务填了时间时，这里能直接看见，不用点进编辑才知道。 */
function subtaskTimeHint(s: Subtask): string {
  const iso = taskTimeAnchor({ reminderTime: s.reminderTime, startTime: s.startTime })
  if (!iso) return ''
  const d = iso.slice(0, 10)
  const hm = iso.slice(11, 16)
  const today = todayKey()
  if (d === today) return hm
  return `${d.slice(0, 4) === today.slice(0, 4) ? d.slice(5, 10) : d} ${hm}`
}

/** 这一轮修改意见是否包含「删/改」语义（决定要不要真的移除旧子任务） */
function likelySubtaskRemoval(instruction: string): boolean {
  return SUBTASK_REMOVE_WORD.test(instruction ?? '')
}

/** 由子任务草稿造出一条可保存的子任务：
 *  认领到旧条目（old）时沿用它的 id/附件/勾选状态/创建时间；
 *  草稿里没给的字段沿用旧值（新条目则留空），保证「只覆盖用户说到的」这条原则一致。 */
function buildSubtaskFromDraft(d: SubtaskDraft, old: Subtask | null, now: string): Subtask {
  const name = (d.name ?? '').trim().slice(0, SUBTASK_NAME_MAX)
  return {
    id: old?.id ?? crypto.randomUUID(),
    name,
    description:
      d.description !== undefined ? d.description.slice(0, SUBTASK_DESC_MAX) : (old?.description ?? ''),
    startTime: d.start !== undefined ? fromLocalInput(d.start) : (old?.startTime ?? ''),
    endTime: d.end !== undefined ? fromLocalInput(d.end) : (old?.endTime ?? ''),
    reminderTime: d.reminder !== undefined ? (fromLocalInput(d.reminder) || null) : (old?.reminderTime ?? null),
    completed: old?.completed ?? false,
    sort: old?.sort,
    createdAt: old?.createdAt ?? now,
    updatedAt: now,
    attachments: old ? [...(old.attachments ?? [])] : [],
  }
}

/** 把草稿里的子任务落到弹窗的子任务面板：
 *  - 按名字（去空白后）认领已有那条，沿用 id/附件/勾选状态，避免「再改改」把附件和完成状态弄丢；
 *  - 认领不到的算新增，追加到末尾；
 *  - 草稿里没出现的旧子任务：只有这一轮明确说了删/改才移除，否则原样保留（防模型漏列）。 */
function applySubtaskDraft(list: SubtaskDraft[], allowRemove: boolean): void {
  const now = nowIso()
  const prev = capsuleSubs.value
  // 每条草稿先按名字排进队列：同名子任务可能不止一条，按出现顺序一条条认领
  const queues = new Map<string, SubtaskDraft[]>()
  for (const d of list.slice(0, SUBTASK_MAX)) {
    const n = (d.name ?? '').trim()
    if (!n) continue // 没名字的不要
    const q = queues.get(n) ?? []
    q.push(d)
    queues.set(n, q)
  }
  const next: Subtask[] = []
  for (const old of prev) {
    const q = queues.get((old.name ?? '').trim())
    const hit = q && q.length ? q.shift() : undefined
    if (hit) next.push(buildSubtaskFromDraft(hit, old, now))
    else if (!allowRemove) next.push(old) // 没提到删除 → 旧的留着
  }
  // 剩下没认领的是新增，接在末尾
  for (const [, q] of queues) {
    for (const d of q) next.push(buildSubtaskFromDraft(d, null, now))
  }
  capsuleSubs.value = next
  // 面板里正在编辑的那条可能已被换掉/删除，直接退出编辑态，避免下标指错
  capsuleSubEditIndex.value = null
}

/** 把当前表单读成一份草稿：给「AI 再改改」作为重排基准 */
function draftFromForm(): TaskDraft {
  const r: RepeatRule | null = repeatEnabled.value
    ? {
        type: repeatType.value,
        interval: Math.max(1, repeatInterval.value || 1),
        weekdays: repeatType.value === 'weekly' ? [...repeatWeekdays.value] : undefined,
        monthDay:
          repeatType.value === 'monthly' || repeatType.value === 'yearly'
            ? Math.max(1, repeatMonthDay.value || 1)
            : undefined,
        yearMonth: repeatType.value === 'yearly' ? Math.max(1, repeatYearMonth.value || 1) : undefined,
        dates: repeatType.value === 'dates' ? [...repeatDates.value].sort() : undefined,
      }
    : null
  const reminderValue = reminder.value
    ? isNewStyleRepeatTask.value && reminder.value.length > 5
      ? reminder.value.slice(11, 16)
      : reminder.value
    : ''
  return {
    name: name.value.trim(),
    description: description.value,
    start: start.value,
    end: end.value,
    reminder: reminderValue,
    repeat: r
      ? {
          type: r.type,
          interval: r.interval,
          weekdays: r.weekdays,
          monthDay: r.monthDay,
          yearMonth: r.yearMonth,
          dates: r.dates,
        }
      : null,
    projectId: projectId.value || undefined,
    // 当前面板里的子任务也交给模型当基准：它才知道「再加一个」加在哪、哪些不能动
    subtasks: capsuleSubs.value.map((s) => ({
      name: s.name,
      description: s.description || undefined,
      start: toLocalInput(s.startTime) || undefined,
      end: toLocalInput(s.endTime) || undefined,
      reminder: toLocalInput(s.reminderTime) || undefined,
    })),
    transcript: props.initialDraft?.transcript,
  }
}

/** ---- AI 再改改 ----
 * 短按：按当前已填内容 + 最初原话，让模型重排一版（以当前表单为基准，不推翻用户填的内容）
 * 长按：先说一句修改意见，再按那句话改
 * 两条路径都不自动保存，只是把表单刷新成新一版。 */
const refining = ref(false)
/** 同一弹窗内的改改历史：只在内存里，关弹窗/切任务即清空（不落库、不跨设备） */
const refineHistory = ref<RefineRound[]>([])
/** 是否展示「AI 再改改」（子任务、胶囊编辑没有这个入口） */
const canRefine = computed(() => !props.subtaskMode && !props.capsuleEdit)
const REFINE_LONG_PRESS_MS = 450
let refineHoldTimer: number | undefined
let refineLongFired = false
/** 按下「改改」时的指针信息：交给语音层算「上滑松手取消」 */
let refinePointerId: number | undefined
let refinePointerY: number | undefined

function clearRefineHold(): void {
  if (refineHoldTimer !== undefined) {
    window.clearTimeout(refineHoldTimer)
    refineHoldTimer = undefined
  }
}

function onRefinePointerDown(e: PointerEvent): void {
  if (e.pointerType === 'mouse' && e.button !== 0) return
  if (refining.value || saving.value) return
  refineLongFired = false
  refinePointerId = e.pointerId
  refinePointerY = e.clientY
  clearRefineHold()
  refineHoldTimer = window.setTimeout(() => {
    refineHoldTimer = undefined
    refineLongFired = true
    refineByVoice()
  }, REFINE_LONG_PRESS_MS)
}

function onRefinePointerUp(): void {
  clearRefineHold()
}

function onRefinePointerCancel(): void {
  clearRefineHold()
  refineLongFired = false
}

function onRefineClick(): void {
  // 长按已经走了语音，这一次 click 不再触发“一键重排”
  if (refineLongFired) {
    refineLongFired = false
    return
  }
  void runRefine('')
}

/** 长按：继续语音识别，把这句话当成修改意见 */
async function refineByVoice(): Promise<void> {
  await startVoiceCapture(
    async (text) => {
      await runRefine(text)
    },
    { pointerId: refinePointerId, startY: refinePointerY },
  )
}

/** 跑一次重排/改改（instruction 为空 = 纯重排） */
async function runRefine(instruction: string): Promise<void> {
  if (refining.value) return
  const creds = auth.creds
  if (!creds || !isAiConfigured(creds)) {
    ui.toast('AI 还没配置：请先在设置页填 AI 地址与 API Key', 'error')
    return
  }
  refining.value = true
  err.value = ''
  // 本次改改的统计：无论成败都写一条「AI 改改」日志（用户日志页可见，只记用量不记内容）
  const stats = createAiCallStats(0)
  const scene = instruction.trim() ? '弹窗长按语音改' : '弹窗短按重排'
  try {
    const base = draftFromForm()
    // 图片：把这条任务当前的图片附件（含本次新上传）下载压缩后真发给模型看；
    // 文档类不读内容，只在提示词里报文件名（见 aiTaskParse 的附件说明）。
    const images = await collectAttachmentImages(creds, attachments.value)
    stats.images = images.length
    const ctx: SpeechContext = {
      page: 'project', // 再改改时以当前表单为准，不额外给“今天”的默认值
      projects: projects.projects.map((p) => ({ id: p.id, name: p.name })),
      projectName: projects.projects.find((p) => p.id === projectId.value)?.name,
      transcript: props.initialDraft?.transcript,
      base,
      attachments: attachments.value.map((a) => ({ ...a })),
      images,
      history: refineHistory.value.slice(),
    }
    const next = await refineTaskDraft(creds, base, ctx, instruction, stats)
    // 子任务是否允许真的删除，只由这一轮的话决定（说了删/改才移除，没说就保留旧的）
    applyDraftToForm(next, { allowSubtaskRemoval: likelySubtaskRemoval(instruction) })
    // 记一轮历史：下一轮“再改改”才接得上“刚才那个/别动/再加一条”这类指代
    refineHistory.value.push({ instruction: (instruction ?? '').trim(), draft: next })
    ui.toast(
      instruction ? '已按你说的改好了，检查一下再保存' : '已按当前内容重排一版，检查一下再保存',
    )
  } catch (e) {
    const cause = e as Error
    // 发图被拒（模型不支持图片输入）时给一句能照做的提示，而不是干巴巴的 400 原文
    const rejected = e instanceof AiTitleError && e.kind === 'model'
    const msg = rejected
      ? `当前 AI 模型不支持图片输入，请到设置页换一个支持看图的模型。详情：${cause.message}`
      : cause?.message || 'AI 改改失败，稍后再试'
    err.value = msg
    ui.toast(msg, 'error')
  } finally {
    logAiTaskUsage(creds, 'AI 改改', scene, stats)
    refining.value = false
    clearRefineHold()
  }
}

/** 编辑已有主任务时移入回收站：先关弹窗，由父组件弹出确认框 */
function askDelete() {
  if (props.subtaskMode || !props.task) return
  const id = props.task.id
  cancel()
  emit('delete', id)
}

/** 日历图「完成该任务」：先关弹窗，由父组件按当天完成对应重复出现 */
function completeCalendarTask() {
  const t = props.task
  if (!t) return
  cancel()
  emit('complete', t)
}

/** 时间胶囊编辑：开始新增（index=null）或编辑（index）子任务 */
function startCapsuleSubEdit(index: number | null) {
  if (index === null) {
    capsuleSubEditIndex.value = -1
    capsuleSubForm.value = { name: '', description: '', startTime: '', endTime: '', reminderTime: '' }
    return
  }
  const s = capsuleSubs.value[index]
  if (!s) return
  capsuleSubEditIndex.value = index
  capsuleSubForm.value = {
    name: s.name ?? '',
    description: s.description ?? '',
    startTime: toLocalInput(s.startTime),
    endTime: toLocalInput(s.endTime),
    reminderTime: toLocalInput(s.reminderTime),
  }
}

/** 取消子任务编辑 */
function cancelCapsuleSubEdit() {
  capsuleSubEditIndex.value = null
}

/** 保存子任务（新增或编辑）：写入本地列表，随主任务保存时一起写回胶囊 */
function saveCapsuleSubEdit() {
  const f = capsuleSubForm.value
  const editing = capsuleSubEditIndex.value
  if (!f.name.trim() || editing === null) return
  const existing = editing === -1 ? null : capsuleSubs.value[editing]
  const now = nowIso()
  const sub: Subtask = {
    id: existing?.id ?? crypto.randomUUID(),
    name: f.name.trim(),
    description: f.description.trim(),
    startTime: fromLocalInput(f.startTime),
    endTime: fromLocalInput(f.endTime),
    reminderTime: fromLocalInput(f.reminderTime) || null,
    completed: existing?.completed ?? false,
    sort: existing?.sort,
    // 编辑保留原创建/更新时间与附件；新增子任务用当前时间
    createdAt: existing?.createdAt ?? now,
    updatedAt: existing?.updatedAt ?? now,
    attachments: existing ? [...(existing.attachments ?? [])] : [],
  }
  if (editing === -1) capsuleSubs.value.push(sub)
  else capsuleSubs.value[editing] = sub
  capsuleSubEditIndex.value = null
}

/** 勾选/取消子任务完成状态（时间胶囊编辑） */
function toggleCapsuleSub(index: number) {
  const s = capsuleSubs.value[index]
  if (s) s.completed = !s.completed
}

/** 删除子任务（时间胶囊编辑） */
function removeCapsuleSub(index: number) {
  capsuleSubs.value.splice(index, 1)
  if (capsuleSubEditIndex.value === index) capsuleSubEditIndex.value = null
  else if (capsuleSubEditIndex.value !== null && capsuleSubEditIndex.value > index) capsuleSubEditIndex.value -= 1
}

const MAX_ATTACH_SIZE = 50 * 1024 * 1024 // 单个附件最大 50MB
const MAX_ATTACH_COUNT = 10 // 每个任务最多 10 个附件

/** 校验并加入后台上传队列（文件选择 / 描述框粘贴图片共用）；成功入队返回 true，失败返回 false */
function uploadFiles(files: File[]): boolean {
  if (!files.length) return false
  uploadErr.value = ''
  try {
    const creds = auth.creds
    const username = auth.username
    if (!creds || !username) throw new Error('缺少会话信息，请重新登录')
    if (!taskIdForAtt.value) throw new Error('任务尚未创建，请先保存任务后再添加附件')
    // BUG-28: 限制附件大小与数量，避免大文件全量 base64 进内存导致浏览器卡死
    const oversized = files.find((f) => f.size > MAX_ATTACH_SIZE)
    if (oversized) throw new Error(`附件「${oversized.name}」超过 50MB 上限，请压缩后重试`)
    if (attachments.value.length + inflightUploads.value.length + files.length > MAX_ATTACH_COUNT) {
      throw new Error(`单个任务最多 ${MAX_ATTACH_COUNT} 个附件`)
    }
    // 选中的文件立即进入后台队列上传（不阻塞弹窗操作）；保存任务时未传完的部分由
    // 队列继续上传，完成后写回任务 JSON 并统一提示“文件上传成功，任务保存成功”
    enqueueUploads(
      files.map((f) => ({
        id: crypto.randomUUID(),
        uid: sessionUid.value,
        creds,
        username,
        file: f,
        taskId: taskIdForAtt.value,
        subtaskId: props.subtaskMode ? (props.subtask?.id ?? localSubtaskId.value) : null,
        projectId: props.subtaskMode ? (props.parentTask?.projectId ?? '') : projectId.value,
      })),
    )
    refreshUploading()
    return true
  } catch (err) {
    uploadErr.value = (err as Error).message || '上传失败'
    return false
  }
}

function onPickFiles(e: Event) {
  const input = e.target as HTMLInputElement
  const files = Array.from(input.files ?? [])
  if (files.length) uploadFiles(files)
  input.value = ''
}

/** 粘贴图片到附件：名称框 / 描述框共用；剪贴板含图片时直接上传（不插入文本），否则走默认粘贴 */
function pasteImagesToAttachments(e: ClipboardEvent) {
  const items = e.clipboardData?.items
  if (!items) return
  const imgs: File[] = []
  for (let i = 0; i < items.length; i++) {
    const it = items[i]
    if (it.kind === 'file' && it.type.startsWith('image/')) {
      const f = it.getAsFile()
      if (f) imgs.push(f)
    }
  }
  if (!imgs.length) return
  if (uploadFiles(imgs)) {
    e.preventDefault()
    ui.toast(`已将 ${imgs.length} 张图片添加到附件`)
  }
}

/** 是否为“已在附件里”的图片：相册图片没有稳定 id，用字节大小近似判断（重编码后同源图片大小一致） */
function isImageAlreadyAttached(item: RecentImageData): boolean {
  return attachments.value.some((a) => a.type.startsWith('image/') && a.size === item.size)
}

/** 打开任务弹窗时：App 端读取相册最近新增图片，更新附件区小提示条候选（已作为附件的自动排除） */
async function offerRecentImages() {
  if (!auth.creds || !auth.username) return
  const res = await readRecentImages()
  if (res.status === 'denied') {
    ui.toast('未获得相册读取权限，无法识别最近的图片')
    return
  }
  if (res.status !== 'ok') return
  recentImageOffers.value = res.items.filter((it) => !isImageAlreadyAttached(it))
}

/** 附件列表变化时：若某张候选图已成为附件（大小匹配），从提示条移除，避免重复添加 */
watch(
  attachments,
  () => {
    recentImageOffers.value = recentImageOffers.value.filter((it) => !isImageAlreadyAttached(it))
  },
  { deep: true },
)

/** 点击小缩略图：把图片加入附件列表（与手动选附件一致，随「保存」一起提交上传） */
function onCheckRecentImage(item: RecentImageData) {
  if (!recentImageOffers.value.includes(item)) return
  if (uploadFiles([base64ToFile(item, imageFileName(item.mime))])) {
    recentImageOffers.value = recentImageOffers.value.filter((x) => x !== item)
    ui.toast(`已将「${item.name}」添加到附件`)
  }
}

/** 拖文件到弹窗：松开时把文件上传到附件（与文件选择共用校验与上传队列） */
function onDragEnter() {
  dragDepth++
  isDragOver.value = true
}
function onDragLeave() {
  dragDepth = Math.max(0, dragDepth - 1)
  if (dragDepth === 0) isDragOver.value = false
}
function onDropFiles(e: DragEvent) {
  dragDepth = 0
  isDragOver.value = false
  const files = Array.from(e.dataTransfer?.files ?? [])
  if (!files.length) return
  if (uploadFiles(files)) ui.toast(`已将 ${files.length} 个文件添加到附件`)
}

/** 后台队列状态变化：把完成的上传加入附件展示列表；失败在未保存前显示行内错误 */
function onBackgroundUpload(item: BackgroundUploadState) {
  if (item.uid !== sessionUid.value) return
  if (item.state === 'done' && item.meta) {
    const meta = item.meta
    if (!attachments.value.some((a) => a.id === meta.id)) attachments.value.push(meta)
  } else if (item.state === 'failed' && !item.committed) {
    uploadErr.value = item.error || '上传失败'
  }
  refreshUploading()
}

function refreshUploading() {
  inflightUploads.value = getSessionInflight(sessionUid.value)
  activeUploadCount.value = getActiveUploadCount(sessionUid.value)
  uploading.value = activeUploadCount.value > 0
}

function removeAttachment(a: AttachmentMeta) {
  // 先只从列表移除；真正的 OSS 删除延迟到“保存”时执行，
  // 避免“删除→取消”就把云端附件删掉（BUG-16）
  attachments.value = attachments.value.filter((x) => x.id !== a.id)
  removedAttachments.value.push(a)
  // 该附件若仍在后台队列（未保存前删除）：取消对应上传并清理孤文件
  cancelUploadByMetaId(sessionUid.value, a.id)
}

function preview(a: AttachmentMeta) {
  previewMeta.value = a
}

async function download(a: AttachmentMeta) {
  try {
    if (!auth.creds || !auth.username) throw new Error('缺少会话信息，请重新登录')
    const blob = await downloadAttachment(auth.creds, a)
    const save = await saveBlobToDevice(blob, a.name, a.type)
    // 原生端：文件已落盘到系统下载目录，明确告知路径；Web 端浏览器自带下载栏，无需提示
    if (save.mode === 'native' && save.path) ui.toast(`已保存到 ${save.path}`)
  } catch (err) {
    uploadErr.value = (err as Error).message || '下载失败'
  }
}

// 旧「每个工作日」已并入「每个法定工作日」：下拉选项不再提供，旧数据读取时 label 统一显示为「每个法定工作日」
const REPEAT_TYPE_LABELS: Record<Exclude<RepeatType, 'workday'>, string> = {
  daily: '每天',
  weekly: '每周',
  monthly: '每月',
  yearly: '每年',
  legalWorkday: '每个法定工作日',
  dates: '指定日期',
}
function repeatTypeLabel(t: RepeatType) {
  if (t === 'workday') return REPEAT_TYPE_LABELS.legalWorkday
  return REPEAT_TYPE_LABELS[t as Exclude<RepeatType, 'workday'>] ?? t
}
const intervalLabel = computed(() => {
  if (repeatType.value === 'weekly') return '间隔（周）'
  if (repeatType.value === 'monthly') return '间隔（个月）'
  if (repeatType.value === 'yearly') return '间隔（年）'
  return '间隔（天）'
})
/** 每年重复：所选月份的天数上限（2 月按闰年允许到 29；30/31 为无效组合） */
const repeatYearMaxDay = computed(() => {
  const maxByMonth = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
  return maxByMonth[repeatYearMonth.value - 1] ?? 31
})
function toggleWeekday(wd: number) {
  const i = repeatWeekdays.value.indexOf(wd)
  if (i >= 0) repeatWeekdays.value.splice(i, 1)
  else repeatWeekdays.value.push(wd)
}

/** 指定日期：月历 42 格（周日起始），含上月/本月/下月补位格 */
const repeatCalendarCells = computed(() => {
  const { y, m } = repeatDateView.value
  const pad = (n: number) => String(n).padStart(2, '0')
  const first = new Date(y, m, 1)
  const startOffset = first.getDay()
  const cells: string[] = []
  for (let i = 0; i < 42; i++) {
    const dt = new Date(y, m, 1 - startOffset + i)
    cells.push(`${dt.getFullYear()}-${pad(dt.getMonth() + 1)}-${pad(dt.getDate())}`)
  }
  return cells
})
/** 指定日期：当前查看的月份键（YYYY-MM） */
const repeatDateMonthKey = computed(() => {
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${repeatDateView.value.y}-${pad(repeatDateView.value.m + 1)}`
})
/** 指定日期：某格是否属于当前查看的月份 */
function repeatDateInMonth(d: string): boolean {
  return d.startsWith(repeatDateMonthKey.value)
}
/** 指定日期：某天是否在本次勾选集合中 */
function repeatDateIsSelected(d: string): boolean {
  return repeatDateSelection.value.has(d)
}
/** 指定日期：某天是否已确认加入列表 */
function repeatDateIsConfirmed(d: string): boolean {
  return repeatDates.value.includes(d)
}
/** 指定日期：月历格子的样式类 */
function repeatDateCellClass(d: string): string {
  if (!repeatDateInMonth(d)) return 'invisible'
  if (d < todayKey()) return 'text-slate-300 opacity-40'
  if (repeatDateIsSelected(d) || repeatDateIsConfirmed(d)) {
    return 'bg-amber-100 border-amber-300 text-amber-800 font-medium'
  }
  return 'text-slate-600 border-slate-200 hover:bg-amber-50 hover:border-amber-300'
}
/** 指定日期：勾选/取消月历中的某天（待「添加选中」一次性提交） */
function toggleRepeatDate(d: string) {
  const s = new Set(repeatDateSelection.value)
  if (s.has(d)) s.delete(d)
  else s.add(d)
  repeatDateSelection.value = s
}
/** 指定日期：把本次勾选的全部日期一次性加入列表（升序去重） */
function addRepeatDates() {
  if (!repeatDateSelection.value.size) return
  const merged = [...new Set([...repeatDates.value, ...repeatDateSelection.value])].sort()
  repeatDates.value = merged
  repeatDateSelection.value = new Set()
}
/** 指定日期：从列表移除某天 */
function removeRepeatDate(d: string) {
  repeatDates.value = repeatDates.value.filter((x) => x !== d)
}
/** 月历翻页（跨年自动进位/借位） */
function repeatDatePrevMonth() {
  const { y, m } = repeatDateView.value
  repeatDateView.value = m === 0 ? { y: y - 1, m: 11 } : { y, m: m - 1 }
}
function repeatDateNextMonth() {
  const { y, m } = repeatDateView.value
  repeatDateView.value = m === 11 ? { y: y + 1, m: 0 } : { y, m: m + 1 }
}

/** 两个本地时间输入值（YYYY-MM-DDTHH:MM）是否落在同一个日历日 */
function sameDay(a: string, b: string): boolean {
  return a.slice(0, 10) === b.slice(0, 10)
}

/** BUG-30: 校验开始/截止/提醒时间的先后关系，返回错误文案或 null */
function validateTimes(start: string, end: string, reminder: string, skipReminderDates = false): string | null {
  const s = start ? new Date(start).getTime() : 0
  const e = end ? new Date(end).getTime() : 0
  if (s && e && s > e) return '开始时间不能晚于截止时间'
  // 新模型重复任务：提醒时间只是当天时分，不与开始/截止做日期先后比较
  if (skipReminderDates) return null
  const r = reminder ? new Date(reminder).getTime() : 0
  if (r && e && r > e) return '提醒时间不能晚于截止时间'
  // 允许「当天提前提醒」：提醒与开始落在同一个日历日时，提醒可以早于开始
  // （如 20:00 开始、17:00 提醒）。跨天仍不允许：提醒早于开始那一天会让任务在
  // 开始日之前就出现在列表/日历里，今日页与项目页口径会分裂，故只拦跨天。
  if (s && r && r < s && !sameDay(start, reminder)) {
    return '提醒时间不能早于开始时间（可以当天提前几小时，但不能提前到开始那天之前）'
  }
  return null
}

async function submit() {
  // 确认式保存进行中，禁止重复提交
  if (saving.value) return
  // 快照本次保存时“已上传完成”的附件 id：尚未传完的不在保存 JSON 中，由后台队列写回
  const savedMetaIds = new Set(attachments.value.map((a) => a.id))
  if (props.subtaskMode) {
    const timeErr = validateTimes(start.value, end.value, reminder.value)
    if (timeErr) {
      err.value = timeErr
      return
    }
    const now = nowIso()
    const sub: Subtask = {
      id: props.subtask?.id ?? localSubtaskId.value,
      name: name.value.trim(),
      description: description.value,
      startTime: fromLocalInput(start.value),
      endTime: fromLocalInput(end.value),
      reminderTime: reminder.value ? fromLocalInput(reminder.value) : null,
      completed: props.subtask?.completed ?? false,
      sort: props.subtask?.sort,
      createdAt: props.subtask?.createdAt ?? now,
      updatedAt: now,
      attachments: attachments.value,
    }
    // 点保存立即关闭弹窗；提示由回显后的 toast 负责（成功才提示，失败回滚并弹错误提示）
    saving.value = true
    emit('update:open', false)
    try {
      const ok = await tasks.saveSubtaskConfirmed(props.parentTask?.id ?? '', sub)
      if (!ok) {
        // 保存失败：store 已弹错误提示，这里清理本次新上传的孤文件并停止后台上传
        cleanupNewUploads()
        cancelSessionUploads(sessionUid.value)
        return
      }
      // 保存成功：未传完的附件由后台队列继续上传，完成后写回子任务 JSON 并统一提示
      commitUploads(sessionUid.value, { projectId: props.parentTask?.projectId ?? '', savedMetaIds })
      const remainingUploads = getActiveUploadCount(sessionUid.value)
      if (remainingUploads > 0) ui.toast(`附件后台继续上传中（剩余 ${remainingUploads} 个）`)
      savedFlag.value = true
      emit('savedSubtask', props.parentTask?.id ?? '', sub)
    } finally {
      saving.value = false
    }
    return
  }
  if (!projectId.value) {
    err.value = '请选择所属项目'
    return
  }
  const oldRepeat = props.task?.repeat ?? null
  const wasNewStyle = !!oldRepeat && isNewStyleRepeat(oldRepeat)
  // 新模型：新建的重复任务 / 原本就是新模型的重复任务（老重复数据保持旧逻辑，不迁移）
  const isNewModel = repeatEnabled.value && (!oldRepeat || wasNewStyle)
  const timeErr = validateTimes(start.value, end.value, reminder.value, isNewModel)
  if (timeErr) {
    err.value = timeErr
    return
  }
  // 重复任务：生成规则写入任务（仅主任务模式；子任务不支持重复）
  let repeat: RepeatRule | undefined
  if (repeatEnabled.value) {
    const interval = Math.max(1, Math.floor(repeatInterval.value || 1))
    repeat = { type: repeatType.value, interval }
    if (repeatType.value === 'weekly') {
      let wds = [...repeatWeekdays.value].sort((a, b) => a - b)
      if (!wds.length && start.value) wds = [new Date(start.value).getDay()]
      if (wds.length) repeat.weekdays = wds
    }
    if (repeatType.value === 'monthly') {
      repeat.monthDay = Math.min(31, Math.max(1, Math.floor(repeatMonthDay.value || 1)))
    }
    if (repeatType.value === 'yearly') {
      repeat.yearMonth = Math.min(12, Math.max(1, Math.floor(repeatYearMonth.value || 1)))
      repeat.monthDay = Math.min(repeatYearMaxDay.value, Math.max(1, Math.floor(repeatMonthDay.value || 1)))
    }
    if (repeatType.value === 'dates') {
      const ds = [...new Set(repeatDates.value)].sort()
      if (!ds.length) {
        err.value = '请至少选择一个重复日期'
        return
      }
      repeat.dates = ds
    }
    // 指定日期由日期列表自行界定，不叠加结束日期
    if (repeatEndAfter.value && repeatType.value !== 'dates') repeat.endAfter = repeatEndAfter.value
    if (isNewModel) {
      const today = todayKey()
      // 编辑时重复规则形状未变则保留原 start（相位锚点），避免每次保存重置周期相位
      const keepStart = wasNewStyle && !!oldRepeat?.start && repeatShapeEquals(oldRepeat, repeat)
      repeat.start = keepStart ? oldRepeat!.start : firstOccurrenceDate(repeat, today)
    }
  }
  // 提醒时间：新模型只保留时分，日期取“当前/下一次重复日”（相位以 rule.start 为准）
  // 编辑已有任务时默认沿用原任务日期（reminderTime/startTime/endTime），绝不把提醒拉回今天，
  // 否则完成态源任务 / 未来模板编辑会被「今天」参与生成重复任务；仅新建任务才取今天/下一次重复日。
  // 例外（BUG-34）：若旧日期已不在新规则的出现日里——例如「指定日期」列表删掉了当天、
  // 或规则被整体修改——继续沿用会让提醒时间钉在已删除/已过期的日期上（表现为：改日期列表
  // 后仍按旧日期提醒；改提醒时间时提交“旧日期+新时分”被服务器回退保护丢弃）。此时重新锚定
  // 到“今天或下一次重复日”，保证提醒只落在新规则的有效重复日上。
  // 例外（BUG-36）：旧日期虽仍是合法重复日，但若任务未完成且日期已早于今天（昨天没完成
  // 留到今天），继续沿用会让提醒日期钉在昨天、改时分也移不到今天；对“过期 + 待办”的旧日期
  // 同样重新锚定到今天/下一次重复日，其余场景（未来模板 / 已完成 / 已删除）保持原行为。
  let reminderTime: string | null = null
  if (reminder.value) {
    if (isNewModel && repeat) {
      let occDate = props.task
        ? (dateKeyOf(props.task.reminderTime || props.task.startTime || props.task.endTime) || '')
        : ''
      const start = repeat.start ?? todayKey()
      const today = todayKey()
      const stalePending = props.task?.status === 'pending' && !!occDate && occDate < today
      if (!occDate || stalePending || !(repeat.start && isRepeatDay(repeat, repeat.start, occDate))) {
        occDate = currentOrNextOccurrence(repeat, start, today)
      }
      reminderTime = fromLocalInput(`${occDate}T${reminder.value}`)
    } else {
      // 兼容从重复模式切回遗留的纯时分值：补当天日期，避免存非法 ISO
      const raw = reminder.value
      reminderTime = raw.includes('T') ? fromLocalInput(raw) : fromLocalInput(`${todayKey()}T${raw}`)
    }
  }
  const now = nowIso()
  const task: Task = {
    id: props.task?.id ?? localTaskId.value,
    name: name.value.trim(),
    description: description.value,
    // 直接采用输入框当前值，清空即清空（不再回退到旧值）
    startTime: fromLocalInput(start.value),
    endTime: fromLocalInput(end.value),
    reminderTime,
    projectId: projectId.value,
    status: props.task ? (status.value === 'completed' ? 'completed' : props.task.status === 'deleted' ? 'deleted' : 'pending') : status.value,
    isReminded: props.task?.isReminded ?? false,
    createdAt: props.task?.createdAt ?? now,
    // 时间胶囊编辑：保留完成/入舱时间不变（决定所在分片与排序，不能刷新为当前时间）
    updatedAt: props.capsuleEdit ? (props.task?.updatedAt ?? now) : now,
    // 编辑主任务时原样保留已有子任务，避免保存时丢失；子任务面板里的新增/修改随保存写回
    subtasks: capsuleSubs.value,
    attachments: attachments.value,
  }
  task.repeat = repeat
  // 保留重复链字段：编辑重复模板/日历里的某次出现时，不允许丢失归属根任务与已处理日期
  task.repeatRootId = props.task?.repeatRootId
  task.repeatProcessed = props.task?.repeatProcessed
  task.repeatOccurrence = props.task?.repeatOccurrence
  task.repeatDoneDay = props.task?.repeatDoneDay
  // AI 自动起名标记：只在【新建任务】且名字为空、并且确实有素材（描述文字或图片附件）时打上；
  // 编辑旧任务、时间胶囊编辑、未来任务模板编辑一律不参与（用户清空名字属于他的明确意愿，AI 不插手）。
  const aiNameNeeded =
    !props.task &&
    !props.capsuleEdit &&
    !props.templateMasterId &&
    !task.name &&
    (description.value.trim() !== '' || attachments.value.some((a) => (a.type || '').startsWith('image/'))) &&
    isAiConfigured(auth.creds) &&
    getAiEnabledCache() !== false
  if (aiNameNeeded) task.aiNamePending = true
  // 点保存立即关闭弹窗；提示由回显后的 toast 负责（成功才提示，失败回滚并弹错误提示）
  saving.value = true
  emit('update:open', false)
  try {
    const ok = props.capsuleEdit
      ? await tasks.saveTrashTaskConfirmed(task, { prevProjectId: props.task?.projectId ?? undefined })
      : props.templateMasterId
        ? await tasks.saveFutureOccurrenceConfirmed(task, props.templateMasterId)
        : await tasks.saveTaskConfirmed(task, { prevProjectId: props.task?.projectId ?? undefined })
    if (!ok) {
      // 保存失败：store 已弹错误提示，这里清理本次新上传的孤文件并停止后台上传
      cleanupNewUploads()
      cancelSessionUploads(sessionUid.value)
      return
    }
    // BUG-16: 真正删除“本次移除”的附件 OSS 文件（确认保存成功后才执行）
    if (removedAttachments.value.length && auth.creds) {
      void deleteAttachments(auth.creds, removedAttachments.value)
    }
    // 附件删除审计日志（统一行为名「删除附件」，来源=任务编辑，任务名=当前任务）
    if (removedAttachments.value.length) {
      logAttachmentDeletion({
        source: '任务编辑',
        count: removedAttachments.value.length,
        orphanCount: 0,
        totalSize: removedAttachments.value.reduce((s, a) => s + (a.size || 0), 0),
        files: removedAttachments.value.map((a) => ({ name: ossFileName(a.key) || a.name, taskName: task.name })),
      })
    }
    // 保存成功：未传完的附件由后台队列继续上传，完成后写回任务 JSON 并统一提示
    commitUploads(sessionUid.value, { projectId: task.projectId, savedMetaIds })
    const remainingUploads = getActiveUploadCount(sessionUid.value)
    if (remainingUploads > 0) ui.toast(`附件后台继续上传中（剩余 ${remainingUploads} 个）`)
    savedFlag.value = true
    emit('saved', task)
    // 名字空着且已打标记：弹窗已经关了，这里把「去大模型要个名字」排进后台队列，
    // 拿到后静默写回（失败自动重试，完全不打扰当前操作）
    if (aiNameNeeded) scheduleTitleNaming(task.id)
  } finally {
    saving.value = false
  }
}
onUnmounted(() => {
  unsubUploads?.()
  // 弹窗被卸载时清理尚未提交保存的上传（已提交保存的继续后台完成，不受影响）
  cancelSessionUploads(sessionUid.value)
})
</script>

<template>
  <div
    v-if="open"
    class="fixed inset-0 z-50 bg-slate-900/55 backdrop-blur-sm flex items-center justify-center px-3 py-3"
    title="点击空白处取消编辑"
    @click.self="cancel"
  >
    <div
      class="modal-panel rounded-2xl p-4 w-full max-w-xl max-h-[96dvh] overflow-y-auto animate-modal-pop transition-shadow"
      :class="isDragOver ? 'ring-2 ring-brand/70 shadow-xl' : ''"
      title="可将文件拖入此处添加为附件"
      @dragenter.prevent="onDragEnter"
      @dragover.prevent
      @dragleave="onDragLeave"
      @drop.prevent="onDropFiles"
    >
      <div class="flex items-center justify-between gap-2">
        <div class="text-base font-semibold min-w-0 truncate">
          {{ modalTitle }}
        </div>
        <!-- AI 再改改：短按=按当前已填内容重排一版；长按=继续说一句修改意见 -->
        <button
          v-if="canRefine"
          type="button"
          class="shrink-0 inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs border border-brand/40 text-brand hover:bg-brand/5 btn-press select-none disabled:opacity-60"
          :disabled="refining || saving"
          title="短按：按当前内容让 AI 重排；长按：说完再让 AI 按你的话改"
          @pointerdown="onRefinePointerDown"
          @pointerup="onRefinePointerUp"
          @pointerleave="onRefinePointerUp"
          @pointercancel="onRefinePointerCancel"
          @click="onRefineClick"
          @contextmenu.prevent
        >
          <AppIcon name="sparkle" :size="13" />
          <span>{{ refining ? '改改中…' : 'AI 再改改' }}</span>
          <AppIcon name="mic" :size="12" class="opacity-50" />
        </button>
      </div>
      <form class="mt-3 space-y-2.5" @submit.prevent="submit">
        <div>
          <label class="text-xs text-slate-500 block mb-0.5">名称 *</label>
          <!-- enterkeyhint="done"：手机端输入法动作键渲染成「确认/完成」而不是「继续」。
               WebView 只有在该属性存在时才会把动作键发成 Enter 键事件（否则
               Chromium 走 ACTION_NEXT 焦点前移，光标会跳到描述框且不保存）；
               收到 Enter 后即与本表单的隐式提交一致（@submit.prevent → submit()），
               与电脑端回车保存完全同一条路径 -->
          <input
            ref="nameInputRef"
            v-model="name"
            maxlength="200"
            enterkeyhint="done"
            class="w-full border rounded-lg px-3 py-1.5 text-sm outline-none focus:ring-2 focus:ring-brand/50"
            placeholder="任务名称"
            @paste="pasteImagesToAttachments"
          />
        </div>
        <div>
          <label class="text-xs text-slate-500 block mb-0.5">描述</label>
          <textarea
            ref="descriptionRef"
            v-model="description"
            rows="1"
            maxlength="5000"
            class="w-full border rounded-lg px-3 py-1.5 text-sm outline-none focus:ring-2 focus:ring-brand/50 resize-none max-h-[200px] overflow-y-auto"
            placeholder="可选"
            @input="autoResizeDescription"
            @paste="pasteImagesToAttachments"
          />
        </div>
        <div class="grid grid-cols-2 gap-2">
          <div>
            <label class="text-xs text-slate-500 block mb-0.5">开始时间</label>
            <input v-model="start" type="datetime-local" class="w-full min-w-0 border rounded-lg px-2 py-1.5 text-sm" />
          </div>
          <div>
            <label class="text-xs text-slate-500 block mb-0.5">截止时间</label>
            <input v-model="end" type="datetime-local" class="w-full min-w-0 border rounded-lg px-2 py-1.5 text-sm" />
          </div>
          <div>
            <label class="text-xs text-slate-500 block mb-0.5">提醒时间</label>
            <input v-model="reminder" :type="isNewStyleRepeatTask ? 'time' : 'datetime-local'" class="w-full min-w-0 border rounded-lg px-2 py-1.5 text-sm" />
          </div>
          <div v-if="!subtaskMode">
            <label class="text-xs text-slate-500 block mb-0.5">所属项目</label>
            <select v-model="projectId" class="w-full border rounded-lg px-2 py-1.5 text-sm bg-white">
              <option v-for="p in projectOptions" :key="p.id" :value="p.id">{{ p.name }}{{ p.id && !projects.projects.some((x) => x.id === p.id) ? '（已删除）' : '' }}</option>
            </select>
          </div>
          <div v-else></div>
        </div>

        <!-- 快捷时长整行：点一下按「当前时刻 + 时长」自动填提醒时间（重复任务只填时分） -->
        <QuickDurationChips :mode="isNewStyleRepeatTask ? 'time' : 'datetime'" @apply="reminder = $event" />

        <!-- 重复任务（仅主任务）：完成后按周期自动生成下一任务，所有属性保持一致，仅日期顺延。
             点击目标收敛到勾选框本身：整行/文字/图标不再触发切换，避免误勾选 -->
        <div v-if="!subtaskMode" class="rounded-lg border border-slate-100 p-2.5">
          <div class="flex items-center gap-2 text-xs text-slate-600 select-none">
            <label class="inline-flex items-center cursor-pointer" title="勾选启用重复任务">
              <input v-model="repeatEnabled" type="checkbox" class="accent-brand" @change="onRepeatToggle" />
            </label>
            <AppIcon name="repeat" :size="14" class="text-brand shrink-0" />
            <span>重复任务</span>
          </div>
          <div v-if="repeatEnabled" class="grid grid-cols-2 gap-2 pt-2">
            <div>
              <label class="text-[11px] text-slate-500 block mb-0.5">周期类型</label>
              <select v-model="repeatType" class="w-full border rounded-lg px-2 py-1.5 text-sm bg-white">
                <option v-for="r in REPEAT_TYPES" :key="r" :value="r">{{ repeatTypeLabel(r) }}</option>
              </select>
            </div>
            <div v-if="repeatType === 'daily' || repeatType === 'weekly' || repeatType === 'monthly' || repeatType === 'yearly'">
              <label class="text-[11px] text-slate-500 block mb-0.5">{{ intervalLabel }}</label>
              <input v-model.number="repeatInterval" type="number" min="1" max="365" class="w-full border rounded-lg px-2 py-1.5 text-sm" />
            </div>
            <div v-if="repeatType === 'monthly'">
              <label class="text-[11px] text-slate-500 block mb-0.5">每月第几天</label>
              <input
                v-model.number="repeatMonthDay"
                type="number"
                min="1"
                max="31"
                class="w-full border rounded-lg px-2 py-1.5 text-sm"
                @input="monthDayTouched = true"
              />
            </div>
            <div v-if="repeatType === 'yearly'">
              <label class="text-[11px] text-slate-500 block mb-0.5">每年几月</label>
              <select
                v-model.number="repeatYearMonth"
                class="w-full border rounded-lg px-2 py-1.5 text-sm bg-white"
                @change="yearMonthTouched = true"
              >
                <option v-for="m in 12" :key="m" :value="m">{{ m }} 月</option>
              </select>
            </div>
            <div v-if="repeatType === 'yearly'">
              <label class="text-[11px] text-slate-500 block mb-0.5">几号（2/29 只在闰年）</label>
              <select
                v-model.number="repeatMonthDay"
                class="w-full border rounded-lg px-2 py-1.5 text-sm bg-white"
                @change="monthDayTouched = true"
              >
                <option v-for="d in repeatYearMaxDay" :key="d" :value="d">{{ d }} 日</option>
              </select>
            </div>
            <div v-if="repeatType !== 'dates'">
              <label class="text-[11px] text-slate-500 block mb-0.5">结束日期</label>
              <input v-model="repeatEndAfter" type="date" class="w-full border rounded-lg px-2 py-1.5 text-sm" />
            </div>
            <div v-if="repeatType === 'dates'" class="col-span-2">
              <label class="text-[11px] text-slate-500 block mb-0.5">指定日期（可勾选多个日期，点「添加选中」一次性保存）</label>
              <!-- 月历多选：勾选多个日期后一次性加入并保存 -->
              <div class="rounded-lg border border-slate-200 bg-slate-50/60 p-2">
                <div class="flex items-center justify-between mb-1.5">
                  <button type="button" class="w-7 h-7 rounded-md text-slate-500 hover:bg-slate-200 text-sm leading-none" title="上一月" @click="repeatDatePrevMonth">‹</button>
                  <span class="text-xs font-medium text-slate-700">{{ repeatDateView.y }} 年 {{ repeatDateView.m + 1 }} 月</span>
                  <button type="button" class="w-7 h-7 rounded-md text-slate-500 hover:bg-slate-200 text-sm leading-none" title="下一月" @click="repeatDateNextMonth">›</button>
                </div>
                <div class="grid grid-cols-7 gap-0.5 text-center">
                  <span v-for="wd in WEEKDAY_SHORT" :key="wd" class="text-[10px] text-slate-400 py-0.5">{{ wd }}</span>
                  <button
                    v-for="(d, i) in repeatCalendarCells"
                    :key="i"
                    type="button"
                    class="h-7 rounded-md text-[11px] border transition disabled:cursor-not-allowed"
                    :class="repeatDateCellClass(d)"
                    :disabled="d < todayKey()"
                    :title="d"
                    @click="toggleRepeatDate(d)"
                  >
                    {{ Number(d.slice(8, 10)) }}
                  </button>
                </div>
              </div>
              <div class="mt-2 flex items-center justify-between gap-2">
                <span v-if="repeatDateSelection.size" class="text-[11px] text-amber-600 font-medium">已勾选 {{ repeatDateSelection.size }} 天</span>
                <span v-else class="text-[11px] text-slate-400">勾选多个日期后，点「添加选中」一次性保存</span>
                <button
                  type="button"
                  class="shrink-0 px-3 py-1.5 rounded-lg text-xs text-white bg-brand hover:bg-brand-dark disabled:opacity-50"
                  :disabled="!repeatDateSelection.size"
                  @click="addRepeatDates"
                >
                  添加选中{{ repeatDateSelection.size ? `（${repeatDateSelection.size}）` : '' }}
                </button>
              </div>
              <div v-if="repeatDates.length" class="mt-2 flex flex-wrap gap-1.5">
                <span
                  v-for="d in repeatDates"
                  :key="d"
                  class="inline-flex items-center gap-1 rounded-md border border-amber-200 bg-amber-50 px-2 py-1 text-xs text-amber-800"
                >
                  {{ d }}
                  <button type="button" class="text-amber-400 hover:text-red-500" title="移除该日期" @click="removeRepeatDate(d)">×</button>
                </span>
              </div>
              <p v-else class="mt-1 text-[11px] text-slate-400">请至少添加一个日期</p>
            </div>
            <div v-if="repeatType === 'weekly'" class="col-span-2 flex flex-wrap items-center gap-1">
              <span class="text-[11px] text-slate-500 mr-1">星期</span>
              <button
                v-for="(wd, idx) in 7"
                :key="wd"
                type="button"
                class="w-7 h-7 rounded-md text-[11px] border transition"
                :class="repeatWeekdays.includes(idx) ? 'bg-brand text-white border-brand' : 'text-slate-500 border-slate-200 hover:bg-slate-100'"
                @click="toggleWeekday(idx)"
              >
                {{ WEEKDAY_SHORT[idx] }}
              </button>
            </div>
          </div>
        </div>

        <!-- 子任务管理：普通编辑、重复任务/未来模板编辑、时间胶囊编辑共用（可直接新增/勾选/编辑/删除，保存时随主任务写回；子任务会随重复模板同步到后续出现） -->
        <div v-if="!subtaskMode" class="rounded-lg border border-slate-100 p-2.5">
          <div class="flex items-center justify-between">
            <label class="text-xs text-slate-500">子任务</label>
            <button
              type="button"
              class="inline-flex items-center gap-1 text-xs text-brand hover:text-brand-dark"
              @click="startCapsuleSubEdit(null)"
            >
              <AppIcon name="plus" :size="12" />添加子任务
            </button>
          </div>
          <div v-if="capsuleSubs.length" class="mt-1.5 space-y-1">
            <div
              v-for="(s, i) in capsuleSubs"
              :key="s.id"
              class="flex items-center gap-2 rounded-lg border border-slate-100 bg-slate-50/70 px-2 py-1.5"
              :class="s.completed ? 'opacity-75' : ''"
            >
              <button
                type="button"
                class="shrink-0 w-4 h-4 rounded border flex items-center justify-center"
                :class="s.completed ? 'bg-brand border-brand text-white' : 'border-slate-300 bg-white text-transparent'"
                :title="s.completed ? '标记为未完成' : '标记为已完成'"
                @click="toggleCapsuleSub(i)"
              >
                <AppIcon name="check" :size="10" :stroke-width="2.5" />
              </button>
              <button
                type="button"
                class="flex-1 min-w-0 text-left text-[13px]"
                :class="s.completed ? 'line-through text-slate-400' : 'text-slate-700'"
                :title="'点击编辑：' + (s.name || '（未命名子任务）')"
                @click="startCapsuleSubEdit(i)"
              >
                {{ s.name || '（未命名子任务）' }}
              </button>
              <span
                v-if="subtaskTimeHint(s)"
                class="shrink-0 text-[11px] text-slate-400"
              >{{ subtaskTimeHint(s) }}</span>
              <span
                v-if="(s.attachments?.length ?? 0) > 0"
                class="shrink-0 text-[11px] text-brand/70 inline-flex items-center gap-0.5"
              >
                <AppIcon name="paperclip" :size="11" />{{ s.attachments.length }}
              </span>
              <button
                type="button"
                class="shrink-0 text-slate-300 hover:text-red-500"
                title="删除子任务"
                @click="removeCapsuleSub(i)"
              >
                <AppIcon name="close" :size="13" />
              </button>
            </div>
          </div>
          <div v-else class="mt-1 text-[11px] text-slate-400">暂无子任务</div>
          <!-- 新增/编辑子任务表单 -->
          <div v-if="capsuleSubEditIndex !== null" class="mt-2 space-y-1.5 rounded-lg border border-slate-100 bg-white p-2">
            <input v-model="capsuleSubForm.name" type="text" placeholder="子任务名称" class="w-full border rounded-lg px-2 py-1.5 text-sm" />
            <input v-model="capsuleSubForm.description" type="text" placeholder="描述（可选）" class="w-full border rounded-lg px-2 py-1.5 text-sm" />
            <div class="grid grid-cols-2 gap-2">
              <div>
                <label class="text-[11px] text-slate-400 block mb-0.5">开始时间</label>
                <input v-model="capsuleSubForm.startTime" type="datetime-local" class="w-full border rounded-lg px-2 py-1.5 text-sm" />
              </div>
              <div>
                <label class="text-[11px] text-slate-400 block mb-0.5">结束时间</label>
                <input v-model="capsuleSubForm.endTime" type="datetime-local" class="w-full border rounded-lg px-2 py-1.5 text-sm" />
              </div>
            </div>
            <div>
              <label class="text-[11px] text-slate-400 block mb-0.5">提醒时间</label>
              <input v-model="capsuleSubForm.reminderTime" type="datetime-local" class="w-full border rounded-lg px-2 py-1.5 text-sm" />
              <!-- 快捷时长：与主任务同一套清单，点一下自动填「当前时刻 + 时长」 -->
              <QuickDurationChips mode="datetime" @apply="capsuleSubForm.reminderTime = $event" />
            </div>
            <div class="flex justify-end gap-2 pt-1">
              <button type="button" class="px-3 py-1.5 rounded-lg text-xs text-slate-600 hover:bg-slate-100" @click="cancelCapsuleSubEdit">取消</button>
              <button
                type="button"
                class="px-3 py-1.5 rounded-lg text-xs text-white bg-brand hover:bg-brand-dark disabled:opacity-50"
                :disabled="!capsuleSubForm.name.trim()"
                @click="saveCapsuleSubEdit"
              >
                {{ capsuleSubEditIndex === -1 ? '添加' : '保存' }}
              </button>
            </div>
          </div>
        </div>

        <!-- 附件：任务与子任务均支持；安全位图 / PDF 在线预览，其余（含 SVG 等脚本格式）仅下载 -->
        <div>
          <div class="flex items-center justify-between">
            <label class="text-xs text-slate-500 block">附件</label>
            <button
              type="button"
              class="text-xs text-brand font-medium hover:underline disabled:opacity-50"
              :disabled="uploading"
              @click="fileInput?.click()"
            >
              <template v-if="uploading">上传中…（剩余 {{ activeUploadCount }}）</template>
              <template v-else><span class="inline-flex items-center gap-1"><AppIcon name="plus" :size="12" />添加附件</span></template>
            </button>
          </div>
          <input ref="fileInput" type="file" multiple class="hidden" @change="onPickFiles" />
          <!-- 附件区小提示条：相册最近新增图片（截图/照片），点击缩略图即加入附件列表 -->
          <div
            v-if="recentImageOffers.length"
            class="mb-1 flex flex-wrap items-center gap-1.5 rounded-lg border border-brand/30 bg-brand/5 px-2 py-1.5"
          >
            <span class="shrink-0 text-xs text-slate-500">检测到 {{ recentImageOffers.length }} 张新图片：</span>
            <button
              v-for="item in recentImageOffers.slice(0, MAX_SHOWN_IMAGES)"
              :key="imageFingerprint(item)"
              type="button"
              class="shrink-0 cursor-pointer overflow-hidden rounded-md border border-slate-200 transition hover:ring-2 hover:ring-brand"
              :title="`${item.name}（${formatSize(item.size)}）`"
              @click="onCheckRecentImage(item)"
            >
              <img
                :src="`data:${item.mime};base64,${item.base64}`"
                class="h-10 w-10 object-cover"
                alt="新图片预览"
              />
            </button>
            <span v-if="recentImageOffers.length > MAX_SHOWN_IMAGES" class="shrink-0 text-xs text-slate-400">
              +{{ recentImageOffers.length - MAX_SHOWN_IMAGES }}
            </span>
          </div>

          <div v-if="uploadErr" class="text-xs text-red-500 mb-1">{{ uploadErr }}</div>
          <div v-if="attachments.length || inflightUploads.length" class="space-y-1">
            <!-- 先上传后绑定：正在上传的附件先占位显示，完成后变更为正式附件 -->
            <div
              v-for="u in inflightUploads"
              :key="u.id"
              class="flex items-center gap-2 rounded-lg border border-brand/20 bg-brand/5 px-2.5 py-1 text-xs"
            >
              <span class="w-3.5 h-3.5 rounded-full border-2 border-brand/30 border-t-brand animate-spin shrink-0" />
              <span class="flex-1 min-w-0 truncate text-slate-600" :title="u.fileName">{{ u.fileName }}</span>
              <span class="shrink-0 text-brand">{{ u.state === "uploading" ? "正在上传…" : "等待上传…" }}</span>
            </div>
            <div
              v-for="a in attachments"
              :key="a.id"
              class="flex items-center gap-2 rounded-lg border border-slate-100 bg-slate-50/70 px-2.5 py-1 text-xs"
            >
              <span class="shrink-0 text-brand/70 flex items-center"><AppIcon name="paperclip" :size="13" /></span>
              <span class="flex-1 min-w-0 truncate text-slate-700" :title="a.key || a.name">{{ ossFileName(a.key) || a.name }}</span>
              <span class="shrink-0 text-slate-400">{{ formatSize(a.size) }}</span>
              <button
                v-if="isPreviewable(a)"
                type="button"
                class="shrink-0 text-brand hover:underline"
                @click="preview(a)"
              >
                预览
              </button>
              <button
                type="button"
                class="shrink-0 text-slate-400 hover:text-brand px-1 py-0.5 rounded"
                title="下载"
                @click="download(a)"
              >
                <AppIcon name="download" :size="14" />
              </button>
              <button
                type="button"
                class="shrink-0 text-slate-300 hover:text-red-500 px-1 py-0.5 rounded hover:bg-red-50"
                title="删除附件"
                @click="removeAttachment(a)"
              >
                <AppIcon name="close" :size="14" />
              </button>
            </div>
          </div>
        </div>

        <div v-if="err" class="text-sm text-red-500">{{ err }}</div>
        <div class="flex justify-between items-center gap-2 pt-1">
          <div v-if="!subtaskMode && task && !capsuleEdit" class="flex items-center gap-2">
            <button
              v-if="calendarComplete"
              type="button"
              class="px-3 py-1.5 rounded-lg text-xs text-emerald-600 border border-emerald-300 hover:bg-emerald-50"
              @click="completeCalendarTask"
            >
              完成该任务
            </button>
            <button
              type="button"
              class="shrink-0 w-8 h-8 flex items-center justify-center rounded-lg text-red-500 border border-red-200 hover:bg-red-50"
              title="存入时间胶囊"
              @click="askDelete"
            >
              <AppIcon name="trash" :size="15" />
            </button>
          </div>
          <div class="flex justify-end gap-2 ml-auto">
            <button type="button" class="px-4 py-1.5 rounded-lg text-sm text-slate-600 hover:bg-slate-100 disabled:opacity-50" :disabled="saving" @click="cancel">
              取消
            </button>
            <button type="submit" class="px-4 py-1.5 rounded-lg text-sm text-white bg-brand hover:bg-brand-dark font-medium disabled:opacity-60" :disabled="saving">
              {{ saving ? '保存中…' : '保存' }}
            </button>
          </div>
        </div>
      </form>
    </div>
  </div>
  <AttachmentPreviewModal :meta="previewMeta" @close="previewMeta = null" />
</template>
