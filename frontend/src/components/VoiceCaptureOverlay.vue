<script setup lang="ts">
/**
 * 语音输入浮层：录音 / 识别中 / 整理中 三态共用。
 * 状态全部来自 useVoiceInput 的模块级单例，这个组件只负责画出来。
 */
import { computed } from 'vue'
import AppIcon from '@/components/AppIcon.vue'
import { voiceState, cancelVoiceCapture, stopVoiceCapture } from '@/composables/useVoiceInput'

const visible = computed(() => voiceState.phase !== 'idle')
const recording = computed(() => voiceState.phase === 'recording')
/** 已经在识别/整理（区别于「正在打开麦克风」的准备态） */
const thinking = computed(
  () => voiceState.phase === 'transcribing' || voiceState.phase === 'processing',
)
const elapsedText = computed(() => {
  const ms = voiceState.elapsed
  const s = Math.floor(ms / 1000)
  const tenth = Math.floor((ms % 1000) / 100)
  return `0:${String(s).padStart(2, '0')}.${tenth}`
})
const limitText = computed(() => `${Math.round(voiceState.limitMs / 1000)}s`)
const pct = computed(() => {
  const p = voiceState.elapsed / Math.max(1, voiceState.limitMs)
  return Math.min(100, Math.round(p * 100))
})

function onStop() {
  void stopVoiceCapture()
}
function onCancel() {
  cancelVoiceCapture()
}
</script>

<template>
  <div
    v-if="visible"
    class="fixed inset-0 z-[70] bg-slate-900/55 backdrop-blur-sm flex items-end sm:items-center justify-center px-3 pb-3 sm:pb-0"
  >
    <div class="modal-panel rounded-2xl w-full max-w-sm p-5 pb-4 animate-modal-pop">
      <div v-if="recording" class="flex flex-col items-center">
        <!-- 麦克风脉冲：录音中的“有在听”的视觉反馈 -->
        <div class="relative h-16 w-16 flex items-center justify-center">
          <span class="absolute inset-0 rounded-full bg-brand/15 animate-ping" />
          <span class="absolute h-12 w-12 rounded-full bg-brand/20" />
          <span class="relative h-10 w-10 rounded-full bg-brand text-white flex items-center justify-center shadow-fab">
            <AppIcon name="mic" :size="20" />
          </span>
        </div>
        <div class="mt-3 text-lg font-semibold tabular-nums text-slate-800">{{ elapsedText }}</div>
        <div class="text-[11px] text-slate-400 -mt-0.5 mb-2">最长 {{ limitText }}</div>
        <div class="w-full h-1.5 rounded-full bg-slate-100 overflow-hidden">
          <div class="h-full bg-brand transition-[width] duration-100" :style="{ width: pct + '%' }" />
        </div>
        <div class="mt-3 text-sm text-slate-500 text-center leading-relaxed">
          说完松手即可识别；也可以点下面的「停止」
        </div>
      </div>

      <div v-else class="flex flex-col items-center py-2">
        <span class="inline-block w-7 h-7 border-[3px] border-brand/25 border-t-brand rounded-full animate-spin" />
        <div class="mt-3 text-sm font-medium text-slate-700">{{ voiceState.label || '处理中…' }}</div>
        <div v-if="thinking" class="mt-1 text-[11px] text-slate-400">正在用你自己的语音服务识别，音频不经过 MeiDay 服务器</div>
      </div>

      <div class="mt-4 flex gap-2" data-voice-controls>
        <button
          type="button"
          class="flex-1 py-2.5 rounded-lg text-sm font-medium border border-slate-300 text-slate-600 hover:bg-slate-100"
          @click="onCancel"
        >
          取消
        </button>
        <button
          v-if="recording"
          type="button"
          class="flex-1 py-2.5 rounded-lg text-sm font-medium bg-brand text-white hover:bg-brand-dark btn-press"
          @click="onStop"
        >
          停止并识别
        </button>
      </div>
    </div>
  </div>
</template>
