<script setup lang="ts">
/**
 * 语音输入胶囊：右下角原地伸出的一条「会听你说话」的线。
 *
 * 设计约定（和 useVoiceInput 的分工）：
 *  - 这个组件只负责画，不碰任何录音逻辑；状态全在 useVoiceInput 的模块级单例里。
 *  - 音频音量每帧从 voiceLevel() 现取，直接写进 DOM 的 transform，不走 Vue 响应式，
 *    避免每帧触发组件重渲染（手机上一帧一次渲染会明显掉帧）。
 *  - 没有全屏遮罩：录音时页面照常可见，用户不会觉得「被一个弹窗挡住」。
 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { voiceLevel, voiceState } from '@/composables/useVoiceInput'

/** 声波柱子数量：11 根刚好填满左侧，再多就挤 */
const BAR_COUNT = 11
/** 展开后的宽度（px）：够放下 11 根柱子和计时，又不至于挡住半屏 */
const EXPANDED_WIDTH = 176

const visible = computed(() => voiceState.phase !== 'idle')
const thinking = computed(
  () => voiceState.phase === 'transcribing' || voiceState.phase === 'processing',
)
const cancelling = computed(() => voiceState.cancelHint)

/** 右侧那一段文字：录音时是计时，识别/整理时是状态，要取消时是提示 */
const caption = computed(() => {
  if (cancelling.value) return '松开取消'
  if (voiceState.phase === 'transcribing') return '识别中'
  if (voiceState.phase === 'processing') return '整理中'
  return elapsedText.value
})

/** 计时：0:07 这种紧凑格式，够看清又不占地方 */
const elapsedText = computed(() => {
  const total = Math.floor(voiceState.elapsed / 1000)
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`
})

const barsBox = ref<HTMLElement | null>(null)
/** 每根柱子的当前高度（0~1），各自平滑逼近真实音量，柱子之间形成波浪拖尾 */
const levels = new Array(BAR_COUNT).fill(0)
let raf = 0
let t = 0

function renderFrame(): void {
  t += 0.016
  const raw = voiceLevel()
  const bars = barsBox.value?.children
  for (let i = 0; i < BAR_COUNT; i += 1) {
    // 越靠左跟得越快、越靠右越迟钝，说话时就会像一道波从左往右推过去
    const follow = 0.62 - i * 0.035
    levels[i] += (raw - levels[i]) * follow
    // 叠一层缓慢的正弦起伏，即使一字一顿也不会僵成一根直线
    const sway = 0.5 + 0.5 * Math.sin(t * 2.4 + i * 0.62)
    const h = Math.min(1, levels[i] * (0.6 + 0.6 * sway))
    const bar = bars?.[i] as HTMLElement | undefined
    if (bar) bar.style.transform = `scaleY(${0.16 + h * 0.84})`
  }
  raf = requestAnimationFrame(renderFrame)
}

function startWave(): void {
  if (raf) return
  raf = requestAnimationFrame(renderFrame)
}

/** 停帧并把柱子定住：等结果时不该继续跳，那会让人以为还在录 */
function freezeWave(): void {
  if (!raf) return
  cancelAnimationFrame(raf)
  raf = 0
  const bars = barsBox.value?.children
  for (let i = 0; i < BAR_COUNT; i += 1) {
    levels[i] = 0
    const bar = bars?.[i] as HTMLElement | undefined
    if (bar) bar.style.transform = `scaleY(${[0.34, 0.52, 0.44, 0.62, 0.4][i % 5]})`
  }
}

watch(
  () => voiceState.phase,
  (phase) => {
    if (phase === 'recording' || phase === 'preparing') startWave()
    else freezeWave()
  },
)

onMounted(() => {
  if (voiceState.phase === 'recording' || voiceState.phase === 'preparing') startWave()
})
onBeforeUnmount(() => {
  if (raf) cancelAnimationFrame(raf)
  raf = 0
})
</script>

<template>
  <!-- z-[70]：任务弹窗里长按「改改」也要能看见录音状态，所以这条胶囊要压在所有弹窗之上 -->
  <div class="pointer-events-none fixed bottom-6 right-6 z-[70] select-none">
    <div
      class="voice-capsule flex h-14 items-center overflow-hidden rounded-full text-white"
      :class="{ 'is-hidden': !visible, 'is-cancel': cancelling }"
      :style="{ width: visible ? EXPANDED_WIDTH + 'px' : '56px' }"
    >
      <!-- 左：随声音起伏的声波 -->
      <div
        ref="barsBox"
        class="voice-bars relative flex h-full shrink-0 items-center gap-[4px] pl-4"
        :class="{ 'is-thinking': thinking }"
      >
        <span v-for="n in BAR_COUNT" :key="n" class="wave-bar" />
        <!-- 等结果时扫过声波的一道细光，表示还在动、但已经不是录音了 -->
        <span v-if="thinking" class="wave-sweep" />
      </div>

      <!-- 右：计时 / 状态文字 -->
      <span class="caption">{{ caption }}</span>
    </div>
  </div>
</template>

<style scoped>
.voice-capsule {
  background-image: linear-gradient(135deg, #5566d8 0%, #4557c9 45%, #3a49ad 100%);
  box-shadow:
    0 10px 28px -10px rgba(58, 73, 173, 0.65),
    0 2px 8px rgba(17, 20, 26, 0.14),
    inset 0 1px 0 rgba(255, 255, 255, 0.22);
  transition:
    width 0.24s cubic-bezier(0.21, 1.02, 0.73, 1),
    opacity 0.18s ease-out,
    background-color 0.18s ease-out,
    box-shadow 0.18s ease-out;
}

/* 收起时缩回加号大小并淡出，和加号的出现正好接上 */
.voice-capsule.is-hidden {
  opacity: 0;
  pointer-events: none;
}

/* 上滑要取消：整条变红，给出「这一句不要了」的明确信号 */
.voice-capsule.is-cancel {
  background-image: linear-gradient(135deg, #e27676 0%, #ce3f3f 55%, #b53737 100%);
  box-shadow:
    0 10px 28px -10px rgba(206, 63, 63, 0.6),
    0 2px 8px rgba(17, 20, 26, 0.14),
    inset 0 1px 0 rgba(255, 255, 255, 0.2);
}

.wave-bar {
  height: 22px;
  width: 3px;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.92);
  transform: scaleY(0.16);
  transform-origin: center;
  will-change: transform;
}

.voice-bars.is-thinking {
  opacity: 0.38;
  transition: opacity 0.2s ease-out;
}

.wave-sweep {
  position: absolute;
  inset: 0;
  background: linear-gradient(
    90deg,
    rgba(255, 255, 255, 0) 0%,
    rgba(255, 255, 255, 0.55) 50%,
    rgba(255, 255, 255, 0) 100%
  );
  animation: wave-sweep 1.4s cubic-bezier(0.45, 0, 0.55, 1) infinite;
}

@keyframes wave-sweep {
  from {
    transform: translateX(-100%);
  }
  to {
    transform: translateX(100%);
  }
}

.caption {
  margin-left: auto;
  padding-right: 16px;
  font-size: 13px;
  font-weight: 500;
  letter-spacing: 0.01em;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  opacity: 0.96;
}

@media (prefers-reduced-motion: reduce) {
  .wave-sweep {
    animation: none;
    opacity: 0;
  }
  .voice-capsule {
    transition-duration: 0.01ms;
  }
}
</style>
