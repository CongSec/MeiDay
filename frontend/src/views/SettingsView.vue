<script setup lang="ts">
import { computed, inject, onMounted, onUnmounted, reactive, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import AppIcon from '@/components/AppIcon.vue'
import TutorialModal from '@/components/TutorialModal.vue'
import { useAuthStore } from '@/stores/auth'
import { useUiStore } from '@/stores/ui'
import { useStatsStore } from '@/stores/stats'
import { api } from '@/api/client'
import type { NotifyPrefs } from '@/api/client'
import { logAudit, safeDetail } from '@/utils/audit'
import { hintFromDiag } from '@/utils/ossDiag'
import { getRawApiBase } from '@/utils/serverConfig'
import type { CredFields } from '@/types'

const auth = useAuthStore()
const ui = useUiStore()
const router = useRouter()
const statsStore = useStatsStore()

/** 使用 MeiDay 天数：从首次创建项目时间算起（今天算第 1 天）；未记录时显示 — */
const statsDays = computed(() => {
  const at = statsStore.firstProjectAt
  if (!at) return '—'
  const start = new Date(at).getTime()
  if (Number.isNaN(start)) return '—'
  return `${Math.floor((Date.now() - start) / 86400000) + 1} 天`
})

/** 累计完成任务数量：所有按天净增量之和（只读展示） */
const statsCompleted = computed(() => statsStore.completedCount)
const statsReady = computed(() => statsStore.loaded && !!statsStore.stats)

/** 安全邮件通知开关（登录成功 / 登录失败）。登录成功默认开启，其余默认开启；查看密钥通知恒开启不可关闭 */
const notifyPrefs = ref<NotifyPrefs>({ login_success: true, login_failed: true, key_view: true, diary_unlock_success: true, diary_unlock_failed: true })
const notifySaving = ref(false)

async function loadNotifyPrefs() {
  try {
    notifyPrefs.value = await api.getNotifyPrefs()
  } catch {
    // 加载失败不阻塞设置页，保持默认（登录成功关闭，其余开启）
  }
}

async function setNotifyPref(key: 'login_success' | 'login_failed', val: boolean) {
  notifySaving.value = true
  try {
    notifyPrefs.value = await api.setNotifyPrefs({ [key]: val })
    ui.toast('安全邮件通知设置已保存')
    logAudit('修改设置', safeDetail('更新安全邮件通知开关：' + key))
  } catch (e) {
    ui.toast((e as Error).message || '保存失败', 'error')
    try { notifyPrefs.value = await api.getNotifyPrefs() } catch { /* 回滚失败忽略 */ }
  } finally {
    notifySaving.value = false
  }
}

/** 消息通知回调：默认关闭；「开启」生成全新回调 ID 并展示地址，「关闭」清空 ID 立即失效 */
const callbackEnabled = ref(false)
const callbackId = ref('')
const callbackBusy = ref(false)

async function loadCallbackState() {
  try {
    const r = await api.getCallbackInfo()
    callbackEnabled.value = r.enabled
    callbackId.value = r.id || ''
  } catch {
    // 加载失败不阻塞设置页，保持默认关闭态
  }
}

async function openCallback() {
  if (callbackBusy.value) return
  callbackBusy.value = true
  try {
    const r = await api.openCallback()
    callbackEnabled.value = true
    callbackId.value = r.id || ''
    ui.toast('已开启消息回调，新回调地址已生成')
    logAudit('修改设置', safeDetail('开启消息通知回调'))
  } catch (e) {
    ui.toast((e as Error).message || '开启失败', 'error')
  } finally {
    callbackBusy.value = false
  }
}

async function closeCallback() {
  if (callbackBusy.value) return
  callbackBusy.value = true
  try {
    await api.closeCallback()
    callbackEnabled.value = false
    callbackId.value = ''
    ui.toast('已关闭消息回调，旧地址已失效')
    logAudit('修改设置', safeDetail('关闭消息通知回调'))
  } catch (e) {
    ui.toast((e as Error).message || '关闭失败', 'error')
  } finally {
    callbackBusy.value = false
  }
}

const callbackUrl = computed(() => {
  // 用未代理的原始基址展示真实后端地址（dev 代理桥路径只对内部请求有意义）
  const base =
    getRawApiBase() || (typeof window !== 'undefined' ? window.location.origin : '')
  return callbackId.value && base ? `${base}/api/callback?id=${callbackId.value}` : ''
})

const mobileActions = inject<{ title: string } | null>('mobile-actions', null)

const FIELDS: { key: keyof CredFields; label: string; hint?: string; optional?: boolean }[] = [
  { key: 'ossAk', label: 'OSS AccessKey', hint: 'RAM 子账号 AccessKey' },
  { key: 'ossSk', label: 'OSS SecretKey', hint: 'RAM 子账号 SecretKey' },
  { key: 'bucket', label: 'OSS Bucket 名称' },
  { key: 'endpoint', label: 'OSS Endpoint', hint: 'S3 兼容地址：oss-cn-beijing.aliyuncs.com / cos.ap-shanghai.myqcloud.com / obs.cn-north-4.myhuaweicloud.com / MinIO / Cloudflare R2（<账号ID>.r2.cloudflarestorage.com）' },
  { key: 'smtpUser', label: '发件邮箱 (QQ)', hint: '可留空，留空则不发送邮件', optional: true },
  { key: 'smtpPass', label: 'SMTP 授权码', hint: 'QQ 邮箱设置 → 账号 → 开启 SMTP 获取；可留空', optional: true },
  { key: 'notifyEmail', label: '收件邮箱', hint: '默认同发件邮箱，可独立填写；可留空', optional: true },
]

const form = reactive<Record<keyof CredFields, string>>({
  ossAk: '',
  ossSk: '',
  bucket: '',
  endpoint: '',
  smtpUser: '',
  smtpPass: '',
  notifyEmail: '',
})

function fillFromCreds() {
  if (!auth.creds) return
  ;(Object.keys(form) as (keyof CredFields)[]).forEach((k) => {
    const v = auth.creds?.[k]
    form[k] = typeof v === 'string' ? v : ''
  })
}

// R2-BUG-2: 解锁后 auth.creds 才写入，若只在 setup 回填一次会导致设置页字段为空；
// 用 watcher 监听 creds 变化（登录/解锁/保存凭证）即时回填表单。
watch(
  () => auth.creds,
  () => fillFromCreds(),
  { immediate: true },
)

const visible = reactive<Record<string, boolean>>({})
const busy = ref(false)
const err = ref('')

/** 教程弹窗状态：kind 区分 OSS 教程 / 邮箱教程 */
const tutorialOpen = ref(false)
const tutorialKind = ref<'oss' | 'email'>('oss')
function openTutorial(kind: 'oss' | 'email') {
  tutorialKind.value = kind
  tutorialOpen.value = true
  logAudit('打开教程', safeDetail(kind === 'oss' ? '查看 OSS 配置教程' : '查看微信消息通知教程'))
}

function toggle(k: string) {
  const showing = !visible[k]
  visible[k] = showing
  const field = FIELDS.find((f) => f.key === k)
  // 只记录字段标签，绝不记录密钥/密码等明文值
  logAudit(showing ? '显示密钥' : '隐藏密钥', safeDetail(`字段：${field?.label ?? k}`))
}

const MOBILE_TITLE = '设置'
onMounted(() => {
  if (mobileActions) mobileActions.title = MOBILE_TITLE
  logAudit('打开设置')
  void loadNotifyPrefs()
  void loadCallbackState()
  // 从 OSS 加载用户统计（使用天数 / 累计完成数）；失败不阻塞设置页
  void statsStore.load().catch(() => {})
})
onUnmounted(() => {
  if (mobileActions && mobileActions.title === MOBILE_TITLE) mobileActions.title = ''
})

const pwOld = ref('')
const pwNew = ref('')
const pwConfirm = ref('')
const pwErr = ref('')
const pwBusy = ref(false)

/** 修改密码：只发送 SHA-256 校验子（不可逆密文）；改密后自动用新密钥重新加密
 *  OSS 凭证与附件文件密钥，保证解密 / 提醒 / 附件预览等功能照常可用。 */
async function changePassword() {
  pwErr.value = ''
  if (!pwOld.value || !pwNew.value || !pwConfirm.value) {
    pwErr.value = '请填写原密码与新密码'
    return
  }
  if (pwNew.value !== pwConfirm.value) {
    pwErr.value = '两次输入的新密码不一致'
    return
  }
  if (pwNew.value.length < 8) {
    pwErr.value = '新密码至少 8 位'
    return
  }
  if (pwNew.value === pwOld.value) {
    pwErr.value = '新密码不能与原密码相同'
    return
  }
  pwBusy.value = true
  try {
    await auth.changePassword(pwOld.value, pwNew.value)
    ui.toast('密码已修改')
    pwOld.value = ''
    pwNew.value = ''
    pwConfirm.value = ''
  } catch (e) {
    pwErr.value = (e as Error).message || '修改失败'
  } finally {
    pwBusy.value = false
  }
}

/** OSS 配置测试：用表单当前填写的 AK/SK/Bucket/Endpoint 调用后端直连诊断（绕过 CORS），
 *  返回真实错误码（如 NoSuchBucket / SignatureDoesNotMatch）。AK/SK 仅用于本次诊断，不落库、不打印。 */
const ossTesting = ref(false)
const ossTestMsg = ref<{ ok: boolean; text: string } | null>(null)

async function testOss() {
  ossTestMsg.value = null
  const ak = form.ossAk.trim()
  const sk = form.ossSk.trim()
  const bucket = form.bucket.trim()
  let endpoint = form.endpoint.trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '')
  if (!ak || !sk || !bucket || !endpoint) {
    ossTestMsg.value = { ok: false, text: '请先填写 OSS AccessKey、SecretKey、Bucket 与 Endpoint' }
    return
  }
  if (!/^[a-zA-Z0-9.-]+(?::\d{1,5})?(?:\/[^\s]*)?$/.test(endpoint)) {
    ossTestMsg.value = { ok: false, text: 'OSS Endpoint 格式不正确，请输入存储服务地址，如 cos.ap-shanghai.myqcloud.com' }
    return
  }
  endpoint = form.endpoint.trim()
  // 后端 oss-check 出于 SSRF 防护只对“HTTPS + 公网域名（无端口、非 IP/内网）”执行在线探测；
  // 自建 MinIO / 内网 / http 明文等场景无法在线测试，先给出说明，避免返回晦涩的 422 校验错误。
  const raw = endpoint
  const scheme = raw.toLowerCase().match(/^https?:\/\//)?.[0] ?? ''
  const hostRaw = raw.slice(scheme.length).split('/')[0]
  const host = hostRaw.replace(/^\[|\]$/g, '')
  const hasHttp = scheme.startsWith('http:')
  const hasPort = /:\d{1,5}$/.test(hostRaw)
  const isIp = /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || /^[0-9a-fA-F:]+$/.test(host)
  const isLocal = host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')
  if (hasHttp || hasPort || isIp || isLocal) {
    const why = hasHttp ? '当前为 http 明文地址' : hasPort ? '当前地址带端口' : isIp ? '当前为 IP 地址' : '当前为内网/本机地址'
    ossTestMsg.value = {
      ok: false,
      text: `${why}，后端出于安全限制（防 SSRF）只对 HTTPS 公网域名执行在线探测，无法在线测试。请确认保存后实际读写是否正常。`,
    }
    return
  }
  ossTesting.value = true
  logAudit('测试OSS配置', safeDetail('点击测试 OSS 配置连接'))
  try {
    const diag = await api.checkOss({ oss_ak: ak, oss_sk: sk, bucket, endpoint })
    const ok = !!diag.ok
    ossTestMsg.value = {
      ok,
      text: ok ? 'OSS 连接正常，配置可用 ✅' : hintFromDiag(diag),
    }
    ui.toast(ok ? 'OSS 配置测试通过' : 'OSS 配置测试失败', ok ? undefined : 'error')
  } catch (e) {
    ossTestMsg.value = { ok: false, text: (e as Error).message || '测试失败，请稍后再试' }
    ui.toast('OSS 配置测试失败', 'error')
  } finally {
    ossTesting.value = false
  }
}

async function save() {
  err.value = ''
  // 收件邮箱允许留空：留空按“与发件邮箱相同”处理，真正按发件邮箱发信，
  // 这里不再把发件邮箱填进收件邮箱输入框（避免用户看到自己没填的值）。
  // 发件邮箱 / SMTP 授权码 / 收件邮箱均为可选项（optional），留空就原样保存，不会删除配置
  const missing = FIELDS.filter((f) => !f.optional && !form[f.key].trim())
  if (missing.length) {
    err.value = `请填写：${missing.map((f) => f.label).join('、')}`
    return
  }
  // S3 兼容服务地址：允许带协议或不带协议，只校验域名/URL 字形，避免把任意 host 拼进请求。
  // 允许可选端口（如 MinIO 自建 http://192.168.x.x:9000），oss.ts 会按 IP/内网自动回退 Path-Style
  let endpoint = form.endpoint.trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '')
  if (!/^[a-zA-Z0-9.-]+(?::\d{1,5})?(?:\/[^\s]*)?$/.test(endpoint)) {
    err.value = 'OSS Endpoint 格式不正确，请输入存储服务地址，如 cos.ap-shanghai.myqcloud.com'
    return
  }
  endpoint = form.endpoint.trim()
  busy.value = true
  const oldCreds = auth.creds
  try {
    await auth.saveCredentials({
      ossAk: form.ossAk.trim(),
      ossSk: form.ossSk.trim(),
      bucket: form.bucket.trim(),
      endpoint,
      smtpUser: form.smtpUser.trim(),
      smtpPass: form.smtpPass.trim(),
      notifyEmail: form.notifyEmail.trim(),
    })
    ui.toast('凭证已加密保存')
    const changed = FIELDS.filter((f) => form[f.key].trim() !== (oldCreds?.[f.key] ?? '')).map((f) => f.label)
    // 只记录变更的字段标签，不记录任何值
    logAudit('修改设置', safeDetail(`更新存储与邮箱设置字段：${changed.length ? changed.join('、') : '无字段变化'}`))
    router.push('/today')
  } catch (e) {
    err.value = (e as Error).message || '保存失败'
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <div class="p-4 sm:p-6 max-w-2xl mx-auto">
    <div class="hidden lg:flex items-center gap-2.5">
      <span class="w-9 h-9 rounded-xl bg-white border border-line shadow-card text-brand flex items-center justify-center shrink-0">
        <AppIcon name="gear" :size="18" />
      </span>
      <h1 class="text-xl font-bold text-slate-800">设置</h1>
    </div>
    <div class="text-xs text-slate-400 mt-0.5">凭证在浏览器本地用你的密码派生密钥 AES-GCM 加密后上传</div>

    <div class="mt-4 bg-white rounded-xl shadow-sm border border-slate-100 p-4">
      <div class="flex items-center gap-2 text-sm font-semibold text-slate-800">
        <AppIcon name="chart" :size="16" class="text-brand" />
        我的统计
      </div>
      <div class="text-[11px] text-slate-400 mt-0.5">数据仅存于你的 OSS 存储桶，服务器不可修改</div>
      <div class="mt-3 grid grid-cols-1 sm:grid-cols-2 gap-3">
        <div class="rounded-lg bg-slate-50 border border-slate-100 p-3">
          <div class="text-xs text-slate-400">使用 MeiDay 天数</div>
          <div class="text-2xl font-bold text-slate-800 mt-1">
            {{ statsReady ? statsDays : '—' }}
          </div>
        </div>
        <div class="rounded-lg bg-slate-50 border border-slate-100 p-3">
          <div class="text-xs text-slate-400">累计完成任务</div>
          <div class="text-2xl font-bold text-slate-800 mt-1">
            {{ statsReady ? statsCompleted : '—' }}
          </div>
        </div>
      </div>
    </div>



    <div class="mt-4 bg-white rounded-xl shadow-sm border border-slate-100 p-4">
      <div class="space-y-4">
        <div v-for="f in FIELDS" :key="f.key">
          <label class="text-xs text-slate-500 block mb-1">
            {{ f.label }}
            <span v-if="f.hint" class="text-slate-300">（{{ f.hint }}）</span>
          </label>
          <div class="flex gap-2">
            <input
              :type="visible[f.key] ? 'text' : 'password'"
              v-model="form[f.key]"
              :name="`settings_${f.key}`"
              autocomplete="off"
              class="flex-1 border rounded-lg px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-brand/50 font-mono"
            />
            <button
              type="button"
              class="px-3 py-2 rounded-lg text-xs text-slate-500 border hover:bg-slate-50 shrink-0"
              @click="toggle(f.key)"
            >
              {{ visible[f.key] ? '隐藏' : '显示' }}
            </button>
          </div>
          <div v-if="f.key === 'notifyEmail'" class="pt-1">
            <div v-if="callbackEnabled" class="text-[11px] text-slate-400 leading-relaxed break-all">
              消息通知回调：{{ callbackUrl }}，支持 GET 与 POST。GET 通过 URL 参数传 title（邮件标题）、content（邮件正文）、dst（收件邮箱，可选）；POST 通过请求体（JSON 或表单）传同名字段，也可以把字段写在 URL 参数上（同名时以请求体为准），自动识别嵌套字段，未命中时正文兜底为完整请求体。可选传 project（项目名），会在该同名项目下新建任务（标题取 title、描述取 content、开始时间为发送时刻）
              <span
                class="cursor-pointer select-none text-brand whitespace-nowrap"
                :class="{ 'opacity-60 pointer-events-none': callbackBusy }"
                @click="closeCallback"
              >关闭</span>
            </div>
            <div v-else class="text-[11px] text-slate-400 leading-relaxed">
              消息通知回调已关闭，开启后将生成全新回调地址
              <span
                class="cursor-pointer select-none text-brand whitespace-nowrap"
                :class="{ 'opacity-60 pointer-events-none': callbackBusy }"
                @click="openCallback"
              >开启</span>
            </div>
            <button
              type="button"
              class="w-full flex items-center justify-center gap-1.5 py-2 rounded-lg text-sm text-brand hover:bg-brand/5"
              @click="openTutorial('email')"
            >
              <AppIcon name="book" :size="15" />
              不会配置？查看微信消息通知配置教程
            </button>
          </div>

          <div v-if="f.key === 'endpoint'" class="pt-1">
            <button
              type="button"
              class="w-full py-2.5 rounded-lg text-sm font-medium border border-brand text-brand hover:bg-brand/5 disabled:opacity-60"
              :disabled="ossTesting || busy"
              @click="testOss"
            >
              {{ ossTesting ? '测试中…' : '测试 OSS 配置' }}
            </button>
            <button
              type="button"
              class="mt-2 w-full flex items-center justify-center gap-1.5 py-2 rounded-lg text-sm text-brand hover:bg-brand/5"
              @click="openTutorial('oss')"
            >
              <AppIcon name="book" :size="15" />
              不会配置？查看 OSS 配置教程
            </button>
            <div v-if="ossTestMsg" class="mt-2 text-sm whitespace-pre-wrap" :class="ossTestMsg.ok ? 'text-green-600' : 'text-red-500'">
              {{ ossTestMsg.text }}
            </div>
          </div>
        </div>

        <div v-if="err" class="text-sm text-red-500">{{ err }}</div>
        <div class="text-[11px] text-slate-400 leading-relaxed">
          保存后 OSS AK/SK/Bucket/Endpoint 仅以密文存于服务器，永不可被服务器解密；SMTP 授权码与收件邮箱将明文发送给后端用于后端离线提醒（服务器沦陷仅影响邮箱，不影响 OSS 数据）。发件邮箱、SMTP 授权码、收件邮箱均可留空，留空则不会发送邮件提醒与安全通知。
        </div>

        <button
          class="w-full py-2.5 rounded-lg bg-brand text-white text-sm font-medium hover:bg-brand-dark disabled:opacity-60"
          :disabled="busy"
          @click="save"
        >
          {{ busy ? '加密保存中…' : '加密保存' }}
        </button>
      </div>
    </div>

    <div class="mt-4 bg-white rounded-xl shadow-sm border border-slate-100 p-4">
      <div class="flex items-center gap-2 text-sm font-semibold text-slate-800">
        <AppIcon name="mail" :size="16" class="text-brand" />
        安全邮件通知
      </div>
      <div class="text-[11px] text-slate-400 mt-0.5">
        登录成功 / 登录失败时通过邮件提醒（发往上方配置的收件邮箱）；查看密钥与修改密钥配置的通知为安全保护，始终开启。邮件发送失败不影响使用。
      </div>
      <div class="mt-3 space-y-3">
        <label class="flex items-center justify-between gap-3 px-1">
          <div class="min-w-0">
            <div class="text-sm text-slate-700">登录成功</div>
            <div class="text-[11px] text-slate-400">如「[IP] 登录了你的账号」</div>
          </div>
          <button
            type="button"
            role="switch"
            :aria-checked="notifyPrefs.login_success"
            :disabled="notifySaving"
            class="relative w-11 h-6 rounded-full transition-colors shrink-0 disabled:opacity-50"
            :class="notifyPrefs.login_success ? 'bg-brand' : 'bg-slate-300'"
            @click="setNotifyPref('login_success', !notifyPrefs.login_success)"
          >
            <span
              class="absolute top-0.5 left-0.5 w-5 h-5 rounded-full bg-white shadow transition-transform"
              :class="notifyPrefs.login_success ? 'translate-x-5' : ''"
            />
          </button>
        </label>

        <label class="flex items-center justify-between gap-3 px-1">
          <div class="min-w-0">
            <div class="text-sm text-slate-700">登录失败</div>
            <div class="text-[11px] text-slate-400">如「[IP] 尝试爆破你的账号，请注意修改密码」</div>
          </div>
          <button
            type="button"
            role="switch"
            :aria-checked="notifyPrefs.login_failed"
            :disabled="notifySaving"
            class="relative w-11 h-6 rounded-full transition-colors shrink-0 disabled:opacity-50"
            :class="notifyPrefs.login_failed ? 'bg-brand' : 'bg-slate-300'"
            @click="setNotifyPref('login_failed', !notifyPrefs.login_failed)"
          >
            <span
              class="absolute top-0.5 left-0.5 w-5 h-5 rounded-full bg-white shadow transition-transform"
              :class="notifyPrefs.login_failed ? 'translate-x-5' : ''"
            />
          </button>
        </label>

      </div>
    </div>
    <div class="mt-4 bg-white rounded-xl shadow-sm border border-slate-100 p-4 space-y-2">
      <div class="text-xs text-slate-400 px-1">时间胶囊与操作日志入口</div>
      <button
        class="w-full flex items-center gap-3 px-3 py-2.5 rounded-lg text-sm text-slate-700 hover:bg-slate-50 border border-slate-200 text-left"
        @click="router.push('/trash')"
      >
        <AppIcon name="trash" :size="16" class="text-slate-400 shrink-0" />
        <span>时间胶囊</span>
        <span class="ml-auto text-slate-400 text-xs shrink-0">恢复被删除的任务与项目</span>
        <AppIcon name="chevron-right" :size="14" class="text-slate-300 shrink-0" />
      </button>
      <button
        class="w-full flex items-center gap-3 px-3 py-2.5 rounded-lg text-sm text-slate-700 hover:bg-slate-50 border border-slate-200 text-left"
        @click="router.push('/logs')"
      >
        <AppIcon name="clipboard" :size="16" class="text-slate-400 shrink-0" />
        <span>操作日志</span>
        <span class="ml-auto text-slate-400 text-xs shrink-0">查看与清理操作记录</span>
        <AppIcon name="chevron-right" :size="14" class="text-slate-300 shrink-0" />
      </button>
    </div>

    <div class="mt-4 bg-white rounded-xl shadow-sm border border-slate-100 p-4">
      <div class="flex items-center gap-2 text-sm font-semibold text-slate-800">
        <AppIcon name="key" :size="16" class="text-brand" />
        修改密码
      </div>
      <div class="text-[11px] text-slate-400 mt-0.5">
        修改后 OSS 凭证与历史附件会改用新密码派生的密钥重新加密，解密、提醒、附件预览等功能不受影响。
      </div>
      <div class="mt-3 space-y-3">
        <div>
          <label class="text-xs text-slate-500 block mb-1">原密码</label>
          <input
            v-model="pwOld"
            type="password"
            autocomplete="current-password"
            class="w-full border rounded-lg px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-brand/50"
          />
        </div>
        <div>
          <label class="text-xs text-slate-500 block mb-1">新密码</label>
          <input
            v-model="pwNew"
            type="password"
            autocomplete="new-password"
            class="w-full border rounded-lg px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-brand/50"
          />
        </div>
        <div>
          <label class="text-xs text-slate-500 block mb-1">确认新密码</label>
          <input
            v-model="pwConfirm"
            type="password"
            autocomplete="new-password"
            class="w-full border rounded-lg px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-brand/50"
          />
        </div>
        <div v-if="pwErr" class="text-sm text-red-500">{{ pwErr }}</div>
        <button
          class="w-full py-2.5 rounded-lg bg-brand text-white text-sm font-medium hover:bg-brand-dark disabled:opacity-60"
          :disabled="pwBusy"
          @click="changePassword"
        >
          {{ pwBusy ? '修改中…' : '修改密码' }}
        </button>
      </div>
    </div>
  </div>

  <TutorialModal :open="tutorialOpen" :kind="tutorialKind" @close="tutorialOpen = false" />
</template>

