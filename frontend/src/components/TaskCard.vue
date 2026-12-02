<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { useAuthStore } from '@/stores/auth'
import { useNow } from '@/composables/useNow'
import { dateKeyOf, formatTodayTitle, todayKey } from '@/utils/time'
import { formatRepeat, isNewStyleRepeat, displayReminderTimeForRepeat, nextOccurrenceForCard } from '@/utils/repeat'
import type { Project, Subtask, Task } from '@/types'
import { VueDraggable } from 'vue-draggable-plus'
import { getDragOptions, setDragging, startPointerTrack, stopPointerTrack, trackDropPointer, lastDropPointer } from '@/utils/drag'
import { useTasksStore } from '@/stores/tasks'
import { sortSubtasks } from '@/utils/task'
import AppIcon from '@/components/AppIcon.vue'

const props = defineProps<{ task: Task; project?: Project; future?: boolean; warm?: boolean }>()
const emit = defineEmits<{
  edit: [Task]
  toggle: [string]
  delete: [string]
  editSubtask: [Task, Subtask]
  toggleSubtask: [taskId: string, subId: string]
  removeSubtask: [taskId: string, subId: string]
  /** 子任务拖出卡片落到空白区：请求把该子任务提升为主任务 */
  promoteSubtask: [parent: Task, sub: Subtask]
}>()

const auth = useAuthStore()
const tasks = useTasksStore()

/** 卡片根元素：子任务拖出卡片判定用（松手位置是否已离开卡片边界） */
const cardRoot = ref<HTMLElement | null>(null)

// 全局共享时钟（单一 30s 定时器，替代每个卡片各自 setInterval）
const { now } = useNow()

const overdue = computed(() => {
  if (props.task.status !== 'pending' || !props.task.reminderTime) return false
  const rule = props.task.repeat
  // 新模型重复任务：首次出现日前不提示（任务还未出现）；首次出现日后（含滞留期间）
  // 只要提醒时间已过就提示“已过提醒时间”，与普通任务逾期提示一致。
  if (rule && isNewStyleRepeat(rule) && rule.start) {
    if (todayKey() < rule.start) return false
  }
  // BUG-38：判定基准必须与卡片上「显示的提醒时间」一致（BUG-37 显示层会把重复任务的
  // 提醒日期推进到今天/最近重复日），否则会出现两种自相矛盾：
  //   ① 周二（非重复日）：显示还是周一 09:00，红铃铛提示周一那期已过——语义成立但观感多余；
  //   ② 周三（重复日）09:00 前：显示已推进成“今天 09:00”（尚未到点），却仍标“已过提醒时间”。
  // 这里统一改用显示值判定：仅在「显示的这次提醒确实已过」时才红——周二红（针对周一那期，
  // 延续既有滞留常亮语义），周三 09:00 到点前不红、到点后红。
  const shown = displayReminderTimeForRepeat(props.task.reminderTime, rule, props.task.status)
  if (!shown) return false
  return new Date(shown).getTime() <= now.value
})

/** 重复图标自定义气泡：悬停显示重复规则类型。
 *  原生 title 在部分环境（WebView / 触屏 / 悬停未精准落到小图标）不弹出，
 *  改用 Teleport + fixed 定位的自定义气泡，任何环境都能稳定显示，且不被卡片 overflow 裁剪。 */
const repeatTipOpen = ref(false)
const repeatTipPos = ref({ x: 0, y: 0 })
let repeatTipCleanup: (() => void) | null = null

function onRepeatTipEnter(e: MouseEvent) {
  const el = e.currentTarget as HTMLElement
  const r = el.getBoundingClientRect()
  repeatTipPos.value = { x: r.left + r.width / 2, y: r.top }
  repeatTipOpen.value = true
  // 页面滚动 / 窗口尺寸变化时隐藏，避免气泡位置错位残留
  const hide = () => (repeatTipOpen.value = false)
  window.addEventListener('scroll', hide, { capture: true })
  window.addEventListener('resize', hide)
  repeatTipCleanup = () => {
    window.removeEventListener('scroll', hide, { capture: true })
    window.removeEventListener('resize', hide)
  }
}

function onRepeatTipLeave() {
  repeatTipOpen.value = false
  repeatTipCleanup?.()
  repeatTipCleanup = null
}

onBeforeUnmount(() => {
  repeatTipCleanup?.()
  repeatTipCleanup = null
})


/** 今日任务视图的暖色主色调：true 时卡片使用琥珀/橙色系强调，项目页保持品牌蓝不变 */
const warm = computed(() => !!props.warm)

const hasSubtasks = computed(() => (props.task.subtasks?.length ?? 0) > 0)

/** 右侧竖列是否显示：提醒/开始/截止时间、重复规则、附件任一存在时渲染（未来任务卡与普通卡一致） */
const rightMetaVisible = computed(() =>
  !!(
    props.task.reminderTime ||
    props.task.startTime ||
    props.task.endTime ||
    props.task.repeat ||
    (props.task.attachments?.length ?? 0) > 0
  ),
)

/** 展开/折叠状态按 用户+任务 记忆到 localStorage（登出换账号互不干扰） */
const expandedKey = computed(() => `st_subtask_open:${auth.username}:${props.task.id}`)
const expanded = ref(localStorage.getItem(expandedKey.value) === '1')
watch(expanded, (v) => {
  if (v) localStorage.setItem(expandedKey.value, '1')
  else localStorage.removeItem(expandedKey.value)
})

/** 子任务进度：done/total（无子任务时不显示） */
const subProgress = computed(() => {
  const subs = props.task.subtasks ?? []
  if (!subs.length) return null
  return { done: subs.filter((s) => s.completed).length, total: subs.length }
})

/** 提醒时间显示：当天只显示「时:分」，非当天显示「月-日 时:分」 */
function timeStr(t: string) {
  return dateKeyOf(t) === todayKey() ? formatTodayTitle(t).slice(6) : formatTodayTitle(t)
}

/** 重复任务提醒时间显示值：未完成且带重复规则时，日期推进到“今天或之前最近的一个重复日”，
 *  时分不变（BUG-37，显示层计算，不改任务数据）；其余场景原样显示。 */
function reminderDisplay(t: string | null): string {
  return displayReminderTimeForRepeat(t, props.task.repeat, props.task.status) ?? ''
}

/** 今日日期键：读取全局时钟作为依赖，跨零点（00:00）后本行显示自动重算 */
const todayK = computed(() => {
  void now.value
  return todayKey()
})

/** 重复任务的「下一次出现日」显示文本：
 *  取值口径（今天即重复日→今天；否则下一个重复日；跳过已单日处理；无下一期为空）
 *  全部实现在 utils/repeat.ts 的 nextOccurrenceForCard（纯函数，便于单测与复用）。
 *  同年只写「月-日」（12-05），跨年补年份（2027-03-01），避免每年重复被误看成下周；
 *  算不出下一期返回 '' → 模板里整行不渲染。 */
const nextOccurrenceText = computed(() => {
  const d = nextOccurrenceForCard(props.task, todayK.value)
  if (!d) return ''
  return d.slice(0, 4) === todayK.value.slice(0, 4) ? d.slice(5) : d
})

function dateStr(t: string) {
  return t.slice(5, 10)
}

/** 子任务是否已过提醒时间（未完成） */
function subOverdue(s: Subtask) {
  return !s.completed && !!s.reminderTime && new Date(s.reminderTime).getTime() <= now.value
}

/** 子任务本地排序副本：进入/新增/同步合并时按统一链「手动 sort > 提醒 > 开始 > 创建时间」排序；
 *  拖拽过即写入 sort 手动顺序优先，新子任务无 sort 落在已排序之后按时间链排（与主任务拖拽语义一致） */
const subDragList = ref<Subtask[]>([])
watch(
  () => [props.task.subtasks, props.task.updatedAt],
  () => {
    subDragList.value = sortSubtasks(props.task.subtasks ?? [])
  },
  { immediate: true },
)
/** 子任务拖拽参数：仅手柄可拖（与整卡拖拽互不干扰） */
const subDragOptions = { ...getDragOptions({ wholeCard: false }), handle: '.sub-drag-handle' }

/** 正在拖拽的子任务 id（@start 时记录，@end 时判定是否拖出卡片） */
let draggingSubId: string | null = null

function onSubDragStart(evt?: { oldIndex?: number }) {
  setDragging(true)
  draggingSubId = evt?.oldIndex != null ? subDragList.value[evt.oldIndex]?.id ?? null : null
  // 追踪指针：松手时判断是否已拖出卡片（落到列表空白区 → 提升为主任务）
  startPointerTrack()
}

function onSubDragMove(evt: { related?: HTMLElement | null; originalEvent?: DragEvent | MouseEvent | TouchEvent | null }) {
  trackDropPointer(evt)
}

function onSubDragEnd() {
  setDragging(false)
  stopPointerTrack()
  const subId = draggingSubId
  draggingSubId = null
  const root = cardRoot.value
  // 判定是否拖出卡片边界：是 → 提升为主任务；否则 → 卡片内排序
  if (subId && root) {
    const pt = lastDropPointer()
    const r = root.getBoundingClientRect()
    const outside = pt.x < r.left || pt.x > r.right || pt.y < r.top || pt.y > r.bottom
    if (outside) {
      const sub = props.task.subtasks?.find((s) => s.id === subId)
      if (sub) {
        emit('promoteSubtask', props.task, sub)
        return
      }
    }
  }
  tasks.setSubtaskOrder(props.task.projectId, props.task.id, subDragList.value)
}
</script>

<template>
  <div
    ref="cardRoot"
    class="task-card group bg-white rounded-xl shadow-card border border-line p-3 transition hover:shadow-lift"
    :data-task-id="task.id"
    :data-task-name="task.name || ''"
    :data-future="future ? '1' : '0'"
    :class="[
      warm ? 'hover:border-amber-300' : 'hover:border-slate-200',
      overdue ? 'border-l-4 border-l-red-500' : '',
      task.status === 'completed' ? 'opacity-70' : '',
    ]"
    @click="emit('edit', task)"
  >
    <div class="flex items-center gap-3 overflow-hidden">
      <label class="shrink-0 cursor-pointer select-none" :title="future ? '提前完成该任务' : '标记完成 / 取消完成'" @click.stop>
        <input
          type="checkbox"
          class="sr-only"
          :checked="task.status === 'completed'"
          @change="emit('toggle', task.id)"
        />
        <span
          class="w-5 h-5 rounded-md border flex items-center justify-center transition-all duration-150"
          :class="task.status === 'completed'
            ? (warm ? 'bg-amber-500 border-amber-500 text-white' : 'bg-brand border-brand text-white')
            : (warm ? 'border-slate-300 bg-white text-transparent hover:border-amber-400 hover:bg-amber-500/5' : 'border-slate-300 bg-white text-transparent hover:border-brand hover:bg-brand/5')"
        >
          <AppIcon name="check" :size="13" :stroke-width="2.5" />
        </span>
      </label>
      <div class="flex-1 min-w-0">
        <div class="flex items-center gap-2 min-w-0">
          <button
            v-if="hasSubtasks && !future"
            class="shrink-0 w-6 h-6 rounded-md border border-slate-200 bg-white text-slate-600 hover:bg-slate-100 hover:text-slate-800 flex items-center justify-center text-base leading-none"
            :title="expanded ? '折叠子任务' : '展开子任务'"
            @click.stop="expanded = !expanded"
          >
            <AppIcon :name="expanded ? 'chevron-down' : 'chevron-right'" :size="14" />
          </button>
          <span
            class="font-medium text-sm truncate"
            :class="task.status === 'completed' ? 'line-through text-slate-400' : 'text-slate-800'"
            :title="task.name"
          >
            {{ task.name || '未命名任务' }}
          </span>
          <span
            v-if="overdue"
            class="shrink-0 text-red-500"
            title="已过提醒时间"
            ><AppIcon name="bell" :size="15"
          /></span>
        </div>
        <p v-if="task.description" class="mt-1 text-xs text-slate-500 clamp-2">{{ task.description }}</p>
        <!-- 子任务进度（无子任务时不显示）：分支图标 + 进度数字，进度条随内容区宽度 -->
        <div v-if="subProgress" class="mt-1">
          <div class="flex items-center gap-2 text-[11px] text-slate-400">
            <span class="inline-flex items-center gap-1" :title="`子任务进度：${subProgress.done}/${subProgress.total}`">
              <AppIcon name="branch" :size="12" />{{ subProgress.done }}/{{ subProgress.total }}
            </span>
          </div>
          <div class="mt-1 h-1 rounded-full bg-slate-100 overflow-hidden">
            <div
              class="h-full rounded-full transition-all"
              :class="subProgress.done === subProgress.total ? 'bg-emerald-500' : (warm ? 'bg-amber-500' : 'bg-brand')"
              :style="{ width: `${(subProgress.done / subProgress.total) * 100}%` }"
            />
          </div>
        </div>
      </div>
      <!-- 最右侧竖列（高度由内容决定、项间无空隙紧凑排列）：提醒贴顶；右侧列为最高内容时末行自然贴底；开始/截止精确到时分；重复图标与其右侧的下一次出现日单独成行，附件徽标在其下方 -->
      <div v-if="rightMetaVisible" class="shrink-0 self-stretch flex flex-col items-end min-w-0 text-[11px] text-slate-400">
        <span v-if="task.reminderTime" class="inline-flex items-center gap-1" title="提醒时间">
          <AppIcon name="bell" :size="12" />{{ timeStr(reminderDisplay(task.reminderTime)) }}
        </span>
        <span v-if="task.startTime" class="inline-flex items-center gap-1" title="开始时间">
          <AppIcon name="calendar" :size="12" />{{ timeStr(task.startTime) }}
        </span>
        <span v-if="task.endTime" class="inline-flex items-center gap-1" title="截止时间">
          <AppIcon name="clock" :size="12" />{{ timeStr(task.endTime) }}
        </span>
        <!-- 重复图标独占一行，下一次出现日紧贴其右侧；附件徽标另起一行（在该行下方） -->
        <span v-if="task.repeat" class="inline-flex items-center gap-1">
          <span
            class="inline-flex"
            @mouseenter="onRepeatTipEnter"
            @mouseleave="onRepeatTipLeave"
          >
            <AppIcon
              name="repeat"
              :size="12"
              :class="warm ? 'text-amber-600' : 'text-brand/90'"
            />
          </span>
          <span v-if="nextOccurrenceText" title="下一次出现">{{ nextOccurrenceText }}</span>
        </span>
        <span
          v-if="(task.attachments?.length ?? 0) > 0"
          class="inline-flex items-center gap-1 cursor-pointer"
          :class="warm ? 'text-amber-600' : 'text-brand/80'"
          :title="`${task.attachments.length} 个附件，点击打开查看/预览`"
          @click.stop="emit('edit', task)"
        >
          <AppIcon name="paperclip" :size="12" />{{ task.attachments.length }}
        </span>
      </div>
    </div>

    <!-- 展开后显示子任务（全宽展示；新增/编辑子任务请打开编辑任务弹窗） -->
    <div v-if="expanded && hasSubtasks && !future" class="mt-3 border-t border-slate-100 pt-2" @click.stop>
      <div class="flex items-center justify-between mb-2">
        <span class="text-[11px] font-medium text-slate-400 inline-flex items-center gap-1">
          <AppIcon name="branch" :size="12" />明细
        </span>
      </div>
      <VueDraggable v-model="subDragList" v-bind="subDragOptions" item-key="id" class="space-y-1.5" @start="onSubDragStart" @move="onSubDragMove" @end="onSubDragEnd">
        <div
          v-for="s in subDragList"
          :key="s.id"
          class="group/sub rounded-lg border border-slate-100 bg-slate-50/70 px-2.5 py-2 transition hover:border-slate-200"
          :class="s.completed ? 'opacity-75' : ''"
        >
          <div class="flex items-center gap-2">
            <label class="shrink-0 cursor-pointer select-none" title="标记完成" @click.stop>
              <input
                type="checkbox"
                class="sr-only"
                :checked="s.completed"
                @change="emit('toggleSubtask', task.id, s.id)"
              />
              <span
                class="w-4 h-4 rounded border flex items-center justify-center transition-all duration-150"
                :class="s.completed
                  ? (warm ? 'bg-amber-500 border-amber-500 text-white' : 'bg-brand border-brand text-white')
                  : (warm ? 'border-slate-300 bg-white text-transparent hover:border-amber-400' : 'border-slate-300 bg-white text-transparent hover:border-brand')"
              >
                <AppIcon name="check" :size="10" :stroke-width="2.5" />
              </span>
            </label>
            <span
              class="flex-1 min-w-0 text-[13px] cursor-pointer"
              :class="s.completed ? 'line-through text-slate-400' : (warm ? 'text-slate-700 hover:text-amber-600' : 'text-slate-700 hover:text-brand')"
              title="点击编辑子任务"
              @click="emit('editSubtask', task, s)"
            >
              {{ s.name || '（未命名子任务）' }}
            </span>
            <span
              v-if="(s.attachments?.length ?? 0) > 0"
              class="shrink-0 text-[11px] cursor-pointer inline-flex items-center gap-0.5"
              :class="warm ? 'text-amber-600' : 'text-brand/80'"
              :title="`${s.attachments.length} 个附件，点击查看/预览`"
              @click="emit('editSubtask', task, s)"
            >
              <AppIcon name="paperclip" :size="11" />{{ s.attachments.length }}
            </span>
            <span v-if="subOverdue(s)" class="text-red-500 shrink-0" title="已过提醒时间"><AppIcon name="bell" :size="13" /></span>
            <button
              class="shrink-0 text-slate-300 px-1.5 py-0.5 rounded-md"
              :class="warm ? 'hover:text-amber-600 hover:bg-amber-500/5' : 'hover:text-brand hover:bg-brand/5'"
              title="编辑子任务"
              @click="emit('editSubtask', task, s)"
            >
              <AppIcon name="edit" :size="14" />
            </button>
            <button
              class="shrink-0 text-slate-300 hover:text-red-500 px-1.5 py-0.5 rounded-md hover:bg-red-50"
              title="删除子任务"
              @click="emit('removeSubtask', task.id, s.id)"
            >
              <AppIcon name="close" :size="14" />
            </button>
            <span class="sub-drag-handle shrink-0 text-slate-300 cursor-grab select-none inline-flex items-center px-1" title="拖拽子任务排序"><AppIcon name="grip" :size="13" /></span>
          </div>
          <p v-if="s.description" class="mt-1 pl-6 text-[11px] text-slate-400 break-all clamp-2">
            {{ s.description }}
          </p>
          <div
            v-if="s.startTime || s.endTime || s.reminderTime"
            class="mt-1 pl-6 flex flex-wrap gap-x-3 gap-y-0.5 text-[11px] text-slate-400"
          >
            <span v-if="s.startTime" class="inline-flex items-center gap-1"><AppIcon name="calendar" :size="11" />{{ dateStr(s.startTime) }}</span>
            <span v-if="s.endTime" class="inline-flex items-center gap-1"><AppIcon name="clock" :size="11" />{{ dateStr(s.endTime) }}</span>
            <span v-if="s.reminderTime" :class="subOverdue(s) ? 'text-red-500' : ''" class="inline-flex items-center gap-1">
              <AppIcon name="bell" :size="11" />{{ timeStr(reminderDisplay(s.reminderTime)) }}
            </span>
          </div>
        </div>
      </VueDraggable>
      </div>

    <!-- 重复图标悬浮气泡：Teleport 到 body + fixed 定位，规避卡片 overflow/transform 裁剪；
          水平居中于图标上方，pointer-events-none 避免气泡自身触发 hover 状态残留 -->
    <Teleport to="body">
      <div
        v-if="repeatTipOpen"
        class="fixed z-50 rounded-lg bg-slate-800 text-white text-[11px] leading-none px-2.5 py-2 shadow-lg whitespace-nowrap pointer-events-none select-none"
        :style="{ left: repeatTipPos.x + 'px', top: repeatTipPos.y + 'px', transform: 'translate(-50%, calc(-100% - 10px))' }"
      >
        {{ formatRepeat(task.repeat) }}
      </div>
    </Teleport>
  </div>
</template>
