<script setup lang="ts">
import { computed, inject, onMounted, onUnmounted, reactive, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import AppIcon from '@/components/AppIcon.vue'
import ConfirmDialog from '@/components/ConfirmDialog.vue'
import TutorialModal from '@/components/TutorialModal.vue'
import { useAuthStore } from '@/stores/auth'
import { useUiStore } from '@/stores/ui'
import { useStatsStore } from '@/stores/stats'
import { api } from '@/api/client'
import type { NotifyPrefs, CallbackId, CallbackInfo } from '@/api/client'
import { logAudit, safeDetail } from '@/utils/audit'
import { hintFromProbe } from '@/utils/ossDiag'
import { probeOss } from '@/utils/oss'
import { getRawApiBase } from '@/utils/serverConfig'
import type { CredFields } from '@/types'
import { testAiConnection } from '@/utils/aiTitle'
import { buildAiTestLogDetail } from '@/utils/aiLog'
import { setAiEnabledCache } from '@/utils/aiNaming'
import { testAsrConnection } from '@/utils/voiceAsr'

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
const notifyPrefs = ref<NotifyPrefs>({ login_success: true, login_failed: true, key_view: true, diary_unlock_success: true, diary_unlock_failed: true, ai_title_enabled: true })
const notifySaving = ref(false)

async function loadNotifyPrefs() {
  try {
    notifyPrefs.value = await api.getNotifyPrefs()
    // 顺带刷新 AI 起名的本地开关缓存：设置页是用户改开关的地方，读到的就是权威值
    setAiEnabledCache(notifyPrefs.value.ai_title_enabled)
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

/** ---- AI 自动起名 ----
 * 总开关存服务端（四端同步、默认开启）；地址/模型/Key 属于凭证，跟 OSS/SMTP 一起在浏览器本地
 * 加密后上传（服务端只见密文）。改了这里不影响「数据存在哪个桶」，所以只走轻量的部分更新，
 * 不会像保存 OSS 凭证那样把任务整体重载一遍。 */
const aiBusy = ref(false)
const aiTesting = ref(false)
const aiTestMsg = ref<{ ok: boolean; text: string } | null>(null)
/** 语音识别「测试」的独立状态（和对话模型的测试互不影响） */
const asrTesting = ref(false)
const asrTestMsg = ref<{ ok: boolean; text: string } | null>(null)

async function setAiEnabled(val: boolean) {
  notifySaving.value = true
  try {
    notifyPrefs.value = await api.setNotifyPrefs({ ai_title_enabled: val })
    // 立刻让本地缓存同步，否则已排队的起名任务还可能再发一次请求
    setAiEnabledCache(val)
    ui.toast(val ? 'AI 自动起名已开启' : 'AI 自动起名已关闭')
    logAudit('修改设置', safeDetail('更新 AI 自动起名开关：' + (val ? '开启' : '关闭')))
  } catch (e) {
    ui.toast((e as Error).message || '保存失败', 'error')
    try { notifyPrefs.value = await api.getNotifyPrefs() } catch { /* 回滚失败忽略 */ }
  } finally {
    notifySaving.value = false
  }
}

/** 保存 AI 三项 + 语音识别四项：只更新凭证里的这些字段，不动 OSS/SMTP，也不重载数据 */
async function saveAiSettings() {
  aiTestMsg.value = null
  asrTestMsg.value = null
  aiBusy.value = true
  try {
    await auth.saveCredsPatch({
      aiBaseUrl: form.aiBaseUrl.trim(),
      aiModel: form.aiModel.trim(),
      aiKey: form.aiKey.trim(),
      asrProvider: form.asrProvider.trim(),
      asrUrl: form.asrUrl.trim(),
      asrModel: form.asrModel.trim(),
      asrKey: form.asrKey.trim(),
    })
    ui.toast('AI 设置已加密保存')
    logAudit('修改设置', safeDetail('更新 AI 起名/语音识别设置（地址/模型/Key 至少一项变化）'))
  } catch (e) {
    ui.toast((e as Error).message || '保存失败', 'error')
  } finally {
    aiBusy.value = false
  }
}

/** 测试语音识别：用当前输入框的值发半秒静音，验证地址/模型/Key */
async function testAsr() {
  asrTestMsg.value = null
  asrTesting.value = true
  try {
    const creds: CredFields = {
      ...(auth.creds ?? { ossAk: '', ossSk: '', bucket: '', endpoint: '', smtpUser: '', smtpPass: '', notifyEmail: '' }),
      aiBaseUrl: form.aiBaseUrl.trim(),
      aiModel: form.aiModel.trim(),
      aiKey: form.aiKey.trim(),
      asrProvider: form.asrProvider.trim(),
      asrUrl: form.asrUrl.trim(),
      asrModel: form.asrModel.trim(),
      asrKey: form.asrKey.trim(),
    }
    const r = await testAsrConnection(creds)
    asrTestMsg.value = { ok: r.ok, text: r.detail }
    logAudit('语音识别测试', safeDetail(r.detail, 320))
  } finally {
    asrTesting.value = false
  }
}

/** 测试连接：用当前输入框里的地址/模型/Key 直接发一个极小的请求，验证能否连上、Key 是否有效。
 *  结果写一条「AI 测试连接」日志（含 token 用量与耗时），方便和操作日志里其它 AI 记录对账。 */
async function testAi() {
  aiTestMsg.value = null
  aiTesting.value = true
  try {
    const creds: CredFields = {
      ...(auth.creds ?? { ossAk: '', ossSk: '', bucket: '', endpoint: '', smtpUser: '', smtpPass: '', notifyEmail: '' }),
      aiBaseUrl: form.aiBaseUrl.trim(),
      aiModel: form.aiModel.trim(),
      aiKey: form.aiKey.trim(),
    }
    const r = await testAiConnection(creds)
    aiTestMsg.value = { ok: r.ok, text: r.detail }
    logAudit(
      'AI 测试连接',
      safeDetail(
        buildAiTestLogDetail({
          model: (creds.aiModel ?? '').trim() || '内置默认',
          elapsedMs: r.elapsedMs,
          usage: r.usage,
          ok: r.ok,
          reason: r.detail,
        }),
        480,
      ),
    )
  } finally {
    aiTesting.value = false
  }
}

/** 消息通知回调：一个账号可绑定多个自定义 ID（备注只在添加时填写、之后不可修改），列表为空即未开启 */const callbackIds = ref<CallbackId[]>([])
const callbackBusy = ref(false)
/** 待添加的 ID 与备注 */
const newCallbackId = ref('')
const newCallbackRemark = ref('')

/** 用接口返回的列表刷新本地状态 */
function syncCallbackState(r: CallbackInfo) {
  callbackIds.value = r.ids
}

async function loadCallbackState() {
  try {
    syncCallbackState(await api.getCallbackInfo())
  } catch {
    // 加载失败不阻塞设置页，保持空列表
  }
}

/** 展示用真实后端基址（未套开发代理），末尾多余的 / 去掉，避免拼出 // */
const callbackBase = computed(() => {
  const base = getRawApiBase() || (typeof window !== 'undefined' ? window.location.origin : '')
  return (base || '').replace(/\/+$/, '')
})

/** 回调地址后面附带的示例参数：复制出来的整串就是可直接填写的调用模板 */
const CALLBACK_PARAM_TEMPLATE =
  '&dst=（收件邮箱,选填）&project=（项目名，传了就会在对应项目下同时创建一条任务,选填）&title=（任务标题,选填）&content=（任务描述,选填）'

/** 单条回调地址：基础地址与 ID 用实际值（ID 做 URL 编码），参数部分保留可读的示例占位 */
function callbackUrlOf(id: string): string {
  return callbackBase.value
    ? `${callbackBase.value}/api/callback?id=${encodeURIComponent(id)}${CALLBACK_PARAM_TEMPLATE}`
    : ''
}

async function addCallbackId() {
  if (callbackBusy.value) return
  const cid = newCallbackId.value.trim()
  if (!cid) {
    ui.toast('请先填写回调 ID', 'error')
    return
  }
  callbackBusy.value = true
  try {
    const r = await api.addCallbackId(cid, newCallbackRemark.value.trim())
    syncCallbackState(r)
    ui.toast('已添加回调 ID')
    logAudit('修改设置', safeDetail(`添加回调 ID：${cid}`))
    newCallbackId.value = ''
    newCallbackRemark.value = ''
  } catch (e) {
    ui.toast((e as Error).message || '添加失败', 'error')
  } finally {
    callbackBusy.value = false
  }
}

/** 待删除的回调 ID：点击删除先弹确认框（与「存入时间胶囊」同一个 ConfirmDialog 组件） */
const pendingDelete = ref<CallbackId | null>(null)
const deleteMessage = computed(() =>
  pendingDelete.value
    ? `删除回调 ID「${pendingDelete.value.id}」后，该地址立即失效，外部系统再调用会返回失败。确定删除吗？`
    : '',
)

/** 点击删除：只弹确认框，真正的删除在 confirmRemoveCallbackId 里做 */
function removeCallbackIdItem(item: CallbackId) {
  if (callbackBusy.value) return
  pendingDelete.value = item
}

async function confirmRemoveCallbackId() {
  const item = pendingDelete.value
  if (!item || callbackBusy.value) return
  callbackBusy.value = true
  try {
    const r = await api.removeCallbackId(item.id)
    syncCallbackState(r)
    ui.toast('已删除回调 ID')
    logAudit('修改设置', safeDetail(`删除回调 ID：${item.id}`))
    pendingDelete.value = null
  } catch (e) {
    ui.toast((e as Error).message || '删除失败', 'error')
  } finally {
    callbackBusy.value = false
  }
}

async function copyCallbackUrl(id: string) {
  const text = callbackUrlOf(id)
  if (!text) return
  try {
    await navigator.clipboard.writeText(text)
    ui.toast('回调地址已复制')
  } catch {
    ui.toast('复制失败，请手动选中地址复制', 'error')
  }
}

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
  // AI 自动起名（可留空：地址/模型留空时回落到内置默认，Key 留空则等于不启用 AI 起名）
  aiBaseUrl: '',
  aiModel: '',
  aiKey: '',
  // 语音识别（可留空：留空时按 AI 服务地址自动推导；Key 留空则复用上面的 AI Key）
  asrProvider: '',
  asrUrl: '',
  asrModel: '',
  asrKey: '',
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

/** OSS 配置测试：用表单当前填写的 AK/SK/Bucket/Endpoint，在客户端本地发一个带签名的极小请求
 *  （列出 1 个对象），真实校验「地址可达 + Bucket 存在 + 凭证有效」，失败时把 OSS 的真实错误码
 *  （如 NoSuchBucket / SignatureDoesNotMatch）展示出来。
 *  请求只由客户端发出（浏览器直连 / App 走原生 HTTP），服务端全程不参与，也拿不到 AK/SK。 */
const ossTesting = ref(false)
const ossTestMsg = ref<{ ok: boolean; text: string } | null>(null)

async function testOss() {
  ossTestMsg.value = null
  const ak = form.ossAk.trim()
  const sk = form.ossSk.trim()
  const bucket = form.bucket.trim()
  const endpoint = form.endpoint.trim()
  if (!ak || !sk || !bucket || !endpoint) {
    ossTestMsg.value = { ok: false, text: '请先填写 OSS AccessKey、SecretKey、Bucket 与 Endpoint' }
    return
  }
  // 只做格式自检：补全协议后能解析成 URL 即可（http、带端口、IP、localhost 都允许，自建 MinIO 也能测）
  try {
    new URL(/^https?:\/\//i.test(endpoint) ? endpoint : `https://${endpoint}`)
  } catch {
    ossTestMsg.value = { ok: false, text: 'OSS Endpoint 格式不正确，请输入存储服务地址，如 cos.ap-shanghai.myqcloud.com' }
    return
  }
  ossTesting.value = true
  logAudit('测试OSS配置', safeDetail('点击测试 OSS 配置连接'))
  try {
    const probe = await probeOss({ ossAk: ak, ossSk: sk, bucket, endpoint })
    ossTestMsg.value = {
      ok: probe.ok,
      text: probe.ok ? 'OSS 连接正常，配置可用 ✅' : hintFromProbe(probe),
    }
    ui.toast(probe.ok ? 'OSS 配置测试通过' : 'OSS 配置测试失败', probe.ok ? undefined : 'error')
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
      // AI 起名三项必须一并带上：凭证是整体加密重写的，漏掉就等于清空
      aiBaseUrl: form.aiBaseUrl.trim(),
      aiModel: form.aiModel.trim(),
      aiKey: form.aiKey.trim(),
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
            <div class="border-t border-slate-100 pt-3">
              <div class="flex items-baseline justify-between gap-2">
                <div class="text-xs font-medium text-slate-600">消息通知回调</div>
                <div class="text-[11px] text-slate-400 shrink-0">已绑定 {{ callbackIds.length }} 个 ID</div>
              </div>

              <div v-if="callbackIds.length" class="mt-1 divide-y divide-slate-100">
                <div v-for="item in callbackIds" :key="item.id" class="py-1.5 flex items-center gap-2">
                  <div class="min-w-0 flex-1 text-[12px] text-slate-700 break-all">
                    <code class="font-mono">{{ item.id }}</code>
                    <span v-if="item.remark" class="text-slate-400"> · {{ item.remark }}</span>
                  </div>
                  <button
                    type="button"
                    class="w-7 h-7 rounded-md text-slate-400 hover:text-brand hover:bg-slate-100 flex items-center justify-center shrink-0 disabled:opacity-60"
                    title="复制地址"
                    :disabled="callbackBusy"
                    @click="copyCallbackUrl(item.id)"
                  >
                    <AppIcon name="clipboard" :size="15" />
                  </button>
                  <button
                    type="button"
                    class="w-7 h-7 rounded-md text-slate-400 hover:text-red-500 hover:bg-red-50 flex items-center justify-center shrink-0 disabled:opacity-60"
                    title="删除"
                    :disabled="callbackBusy"
                    @click="removeCallbackIdItem(item)"
                  >
                    <AppIcon name="trash" :size="15" />
                  </button>
                </div>
              </div>
              <div v-else class="text-[11px] text-slate-400 mt-2">
                还没有绑定回调 ID，填一个 ID 添加后即可生效（列表为空等于未开启回调）。
              </div>

              <div class="mt-2 flex flex-col sm:flex-row gap-2">
                <input
                  v-model="newCallbackId"
                  type="text"
                  placeholder="回调 ID（自定义）"
                  autocomplete="off"
                  class="flex-1 border rounded-lg px-2.5 py-1.5 text-[12px] outline-none focus:ring-2 focus:ring-brand/50 font-mono"
                />
                <input
                  v-model="newCallbackRemark"
                  type="text"
                  placeholder="备注（可选，添加后不可修改）"
                  autocomplete="off"
                  class="sm:w-48 border rounded-lg px-2.5 py-1.5 text-[12px] outline-none focus:ring-2 focus:ring-brand/50"
                />
                <button
                  type="button"
                  class="px-3 py-1.5 rounded-lg text-[12px] font-medium text-white bg-brand hover:opacity-90 shrink-0 disabled:opacity-60"
                  :disabled="callbackBusy"
                  @click="addCallbackId"
                >添加</button>
              </div>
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
      <div class="flex items-center justify-between gap-3">
        <div class="flex items-center gap-2 text-sm font-semibold text-slate-800">
          <AppIcon name="sparkle" :size="16" class="text-brand" />
          AI 自动起名
        </div>
        <button
          type="button"
          role="switch"
          :aria-checked="notifyPrefs.ai_title_enabled"
          :disabled="notifySaving"
          class="relative w-11 h-6 rounded-full transition-colors shrink-0 disabled:opacity-50"
          :class="notifyPrefs.ai_title_enabled ? 'bg-brand' : 'bg-slate-300'"
          @click="setAiEnabled(!notifyPrefs.ai_title_enabled)"
        >
          <span
            class="absolute top-0.5 left-0.5 w-5 h-5 rounded-full bg-white shadow transition-transform"
            :class="notifyPrefs.ai_title_enabled ? 'translate-x-5' : ''"
          />
        </button>
      </div>
      <div class="text-[11px] text-slate-400 mt-0.5 leading-relaxed">
        新建任务不填名字时，自动用描述或图片生成一个短任务名
      </div>

      <div class="mt-3 space-y-3">
        <div>
          <label class="text-xs text-slate-500 block mb-1">
            AI 服务地址
          </label>
          <input
            type="text"
            v-model="form.aiBaseUrl"
            name="settings_ai_base_url"
            autocomplete="off"
            placeholder="https://dashscope.aliyuncs.com/compatible-mode/v1"
            class="w-full border rounded-lg px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-brand/50 font-mono"
          />
        </div>
        <div>
          <label class="text-xs text-slate-500 block mb-1">
            模型名
          </label>
          <input
            type="text"
            v-model="form.aiModel"
            name="settings_ai_model"
            autocomplete="off"
            placeholder="qwen-vl-max"
            class="w-full border rounded-lg px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-brand/50 font-mono"
          />
        </div>
        <div>
          <label class="text-xs text-slate-500 block mb-1">
            API Key
            <span class="text-slate-300">（加密上传，仅在你自己的浏览器里进行解密）</span>
          </label>
          <div class="flex gap-2">
            <input
              :type="visible.aiKey ? 'text' : 'password'"
              v-model="form.aiKey"
              name="settings_ai_key"
              autocomplete="off"
              placeholder="sk-..."
              class="flex-1 border rounded-lg px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-brand/50 font-mono"
            />
            <button
              type="button"
              class="px-3 py-2 rounded-lg text-xs text-slate-500 border hover:bg-slate-50 shrink-0"
              @click="toggle('aiKey')"
            >
              {{ visible.aiKey ? '隐藏' : '显示' }}
            </button>
          </div>
        </div>

        <div class="flex flex-col sm:flex-row gap-2">
          <button
            type="button"
            class="flex-1 py-2.5 rounded-lg text-sm font-medium border border-brand text-brand hover:bg-brand/5 disabled:opacity-60"
            :disabled="aiTesting || aiBusy"
            @click="testAi"
          >
            {{ aiTesting ? '测试中…' : '测试连接' }}
          </button>
          <button
            type="button"
            class="flex-1 py-2.5 rounded-lg bg-brand text-white text-sm font-medium hover:bg-brand-dark disabled:opacity-60"
            :disabled="aiBusy || aiTesting"
            @click="saveAiSettings"
          >
            {{ aiBusy ? '保存中…' : '保存 AI 设置' }}
          </button>
        </div>
        <div v-if="aiTestMsg" class="text-xs whitespace-pre-wrap" :class="aiTestMsg.ok ? 'text-green-600' : 'text-red-500'">
          {{ aiTestMsg.text }}
        </div>
      </div>
    </div>

    <!-- 语音识别：长按加号说一句话建任务 / 弹窗里「AI 再改改」长按说话 -->
    <div class="mt-4 bg-white rounded-xl shadow-sm border border-slate-100 p-4">
      <div class="flex items-center gap-2 text-sm font-semibold text-slate-800">
        <AppIcon name="mic" :size="16" class="text-brand" />
        语音识别
      </div>
      <div class="text-[11px] text-slate-400 mt-0.5 leading-relaxed">
        长按右下角加号说一句话，就能把话转成任务。音频由你自己的语音服务识别，直接在你的浏览器里请求，
        不经过 MeiDay 服务器（后端看不到录音，也看不到识别结果）。留空的项会按上面的 AI 地址自动推导。
      </div>
      <div class="mt-3 space-y-3">
        <div>
          <label class="text-xs text-slate-500 block mb-1">服务商</label>
          <select
            v-model="form.asrProvider"
            name="settings_asr_provider"
            class="w-full border rounded-lg px-3 py-2 text-sm bg-white outline-none focus:ring-2 focus:ring-brand/50"
          >
            <option value="">自动识别（按地址判断）</option>
            <option value="deepseek">DeepSeek（/v1/tools/asr）</option>
            <option value="dashscope">阿里百炼（qwen3-asr-flash）</option>
            <option value="openai">OpenAI 兼容（/audio/transcriptions）</option>
          </select>
          <div class="text-[11px] text-slate-400 mt-1">
            自动识别：api.deepseek.com 走 DeepSeek；dashscope/aliyuncs 走百炼；其余按 OpenAI 兼容转写接口。
          </div>
        </div>
        <div>
          <label class="text-xs text-slate-500 block mb-1">
            识别地址
            <span class="text-slate-300">（留空沿用 AI 地址推导）</span>
          </label>
          <input
            type="text"
            v-model="form.asrUrl"
            name="settings_asr_url"
            autocomplete="off"
            placeholder="https://api.deepseek.com（或完整接口地址）"
            class="w-full border rounded-lg px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-brand/50 font-mono"
          />
        </div>
        <div>
          <label class="text-xs text-slate-500 block mb-1">
            识别模型
            <span class="text-slate-300">（留空按服务商默认；OpenAI 兼容类必须填）</span>
          </label>
          <input
            type="text"
            v-model="form.asrModel"
            name="settings_asr_model"
            autocomplete="off"
            placeholder="qwen3-asr-flash / whisper-1 / FunAudioLLM/SenseVoiceSmall"
            class="w-full border rounded-lg px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-brand/50 font-mono"
          />
        </div>
        <div>
          <label class="text-xs text-slate-500 block mb-1">
            识别 Key
            <span class="text-slate-300">（留空复用上面的 AI Key）</span>
          </label>
          <div class="flex gap-2">
            <input
              :type="visible.asrKey ? 'text' : 'password'"
              v-model="form.asrKey"
              name="settings_asr_key"
              autocomplete="off"
              placeholder="sk-..."
              class="flex-1 border rounded-lg px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-brand/50 font-mono"
            />
            <button
              type="button"
              class="px-3 py-2 rounded-lg text-xs text-slate-500 border hover:bg-slate-50 shrink-0"
              @click="toggle('asrKey')"
            >
              {{ visible.asrKey ? '隐藏' : '显示' }}
            </button>
          </div>
        </div>
        <button
          type="button"
          class="w-full py-2.5 rounded-lg text-sm font-medium border border-brand text-brand hover:bg-brand/5 disabled:opacity-60"
          :disabled="asrTesting || aiBusy"
          @click="testAsr"
        >
          {{ asrTesting ? '测试中…' : '测试语音识别' }}
        </button>
        <div v-if="asrTestMsg" class="text-xs whitespace-pre-wrap" :class="asrTestMsg.ok ? 'text-green-600' : 'text-red-500'">
          {{ asrTestMsg.text }}
        </div>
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

  <ConfirmDialog
    :open="!!pendingDelete"
    title="删除回调 ID"
    :message="deleteMessage"
    confirm-text="删除"
    confirm-icon="trash"
    :danger="true"
    :disabled="callbackBusy"
    @confirm="confirmRemoveCallbackId"
    @cancel="pendingDelete = null"
  />

  <TutorialModal :open="tutorialOpen" :kind="tutorialKind" @close="tutorialOpen = false" />
</template>

