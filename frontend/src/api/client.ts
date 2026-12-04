import { getApiBase } from '@/utils/serverConfig'
import { markServerFail, markServerOk } from '@/utils/serverStatus'
const TOKEN_KEY = 'st_token'
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000
/** 业务请求超时（毫秒）：服务器「半死」（可连接但不响应）时快速失败,
 *  避免登出/解锁/轮询等流程无限挂起;超时按网络层失败处理（云朵显示感叹号）。 */
const REQUEST_TIMEOUT_MS = 10_000


export function getToken(): string {
  return localStorage.getItem(TOKEN_KEY) ?? ''
}

export function setToken(token: string): void {
  localStorage.setItem(TOKEN_KEY, token)
  localStorage.setItem(`${TOKEN_KEY}_at`, String(Date.now()))
  // 新登录成功后重新武装 401 通知（保证后续会话再次失效时仍能触发一次跳登录）
  unauthorizedFired = false
  // 同时重置“自动恢复已失败”闸门：下次会话失效仍允许用记住的密码再次静默恢复
  restoreFailedOnce = false
}

export function clearToken(): void {
  localStorage.removeItem(TOKEN_KEY)
  localStorage.removeItem(`${TOKEN_KEY}_at`)
}

function tokenAgeMs(): number {
  const at = Number(localStorage.getItem(`${TOKEN_KEY}_at`) ?? 0)
  return at ? Date.now() - at : 0
}

function isTokenExpiredLocal(): boolean {
  return !!getToken() && tokenAgeMs() > SESSION_TTL_MS
}

const SAVED_PW_KEY = 'st_saved_pw'
const SAVED_PW_AT_KEY = 'st_saved_pw_at'
const SAVED_PW_TTL_MS = SESSION_TTL_MS

export function savePassword(pw: string): void {
  localStorage.setItem(SAVED_PW_KEY, pw)
  localStorage.setItem(SAVED_PW_AT_KEY, String(Date.now()))
}

export function getSavedPassword(): string {
  const at = Number(localStorage.getItem(SAVED_PW_AT_KEY) ?? 0)
  if (!at) return ''
  if (Date.now() - at > SAVED_PW_TTL_MS) {
    clearSavedPassword()
    return ''
  }
  return localStorage.getItem(SAVED_PW_KEY) ?? ''
}

export function clearSavedPassword(): void {
  localStorage.removeItem(SAVED_PW_KEY)
  localStorage.removeItem(SAVED_PW_AT_KEY)
}

const USER_KEY = 'st_user'

/** 持久化当前登录用户名：刷新/重启后自动解锁、401 自动滢复都需要它（token 之外的必要信息） */
export function saveUsername(username: string): void {
  localStorage.setItem(USER_KEY, username)
}

export function getSavedUsername(): string {
  return localStorage.getItem(USER_KEY) ?? ''
}

export function clearSavedUsername(): void {
  localStorage.removeItem(USER_KEY)
}

export class ApiError extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

/** 401 跳登录事件去重：同一页面生命周期内只触发一次，避免并发 401 反复重置/清缓存/跳转 */
let unauthorizedFired = false
function fireUnauthorized(): void {
  if (unauthorizedFired) return
  unauthorizedFired = true
  window.dispatchEvent(new CustomEvent('st:unauthorized'))
}

/** 401 自动恢复钩子：由 auth store 注册，用“记住的密码”静默重新登录，
 *  返回 true 表示已成功恢复会话；false 表示无法恢复，走正常登出/跳登录。 */
export type UnauthorizedRestoreHook = () => Promise<boolean>
let restoreHook: UnauthorizedRestoreHook | null = null
export function setUnauthorizedRestoreHook(hook: UnauthorizedRestoreHook | null): void {
  restoreHook = hook
}

/** 401 自动恢复去重：并发 401 只触发一次恢复。
 *  避免多请求同时 401 时重复重登；更关键的是防止“记住的密码已失效”时
 *  每个 401 都拿错误密码重试，导致账号被误判暴力破解而锁定。 */
let restorePromise: Promise<boolean> | null = null
/** 自动恢复已经失败过的闸门：证明记住的密码已失效/错误，
 *  同一登录生命周期内不再重试（防止多次拿错误密码重登导致账号锁定）。
 *  下一次成功登录（setToken）时重置。 */
let restoreFailedOnce = false
async function attemptRestore(): Promise<boolean> {
  if (restoreFailedOnce) return false
  if (restorePromise) return restorePromise
  restorePromise = (async () => {
    try {
      return restoreHook ? await restoreHook() : false
    } catch {
      return false
    }
  })()
  try {
    const ok = await restorePromise
    if (!ok) restoreFailedOnce = true
    return ok
  } finally {
    restorePromise = null
  }
}

/** 思源插件 srcdoc 双保险：插件把登录态镜像在 plugin.storage，并在父窗口挂 __meiday_restore。
 *  当思源端口变化或 localStorage 被清时，iframe 的 localStorage 为空，此处把插件保存的
 *  登录态重新灌回 localStorage，让应用照常“已登录”。Web / APK 环境无此全局，自动跳过。 */
export function seedFromParentRestore(): void {
  if (typeof window === 'undefined') return
  try {
    const r = (window.parent as unknown as { __meiday_restore?: SessionMirrorLike }).__meiday_restore
    if (!r || !r.token) return
    if (getToken()) return // 本地已有 token，以本地为准（插件镜像会随 storage 事件同步为最新）
    localStorage.setItem(TOKEN_KEY, r.token)
    localStorage.setItem(`${TOKEN_KEY}_at`, String(r.tokenAt ?? Date.now()))
    if (r.savedPw) {
      localStorage.setItem(SAVED_PW_KEY, r.savedPw)
      localStorage.setItem(SAVED_PW_AT_KEY, String(r.savedPwAt ?? Date.now()))
    }
    if (r.username) localStorage.setItem(USER_KEY, r.username)
  } catch {
    /* 非插件环境（跨源 iframe 等）读取失败时忽略 */
  }
}

interface SessionMirrorLike {
  token?: string
  tokenAt?: number
  savedPw?: string
  savedPwAt?: number
  username?: string
}

interface RequestOpts {
  /** 已重试过一次（恢复后重发）：再 401 就不重试，直接登出 */
  retried?: boolean
  /** 是否允许触发 401 自动恢复：登录请求本身 401 是“登录失败”，
   *  不应触发恢复（否则会拿记住的密码再登一次，重复计数异常导致锁定） */
  restoreOn401?: boolean
  /** 该请求不驱动云朵连接状态：用于轮询周期内的非「可达性探测」请求
   *  （如待发上报），保证一个轮询周期只由主探测请求（getSyncState）定状态，周期内不翻转 */
  silent?: boolean
  /** 覆盖默认超时（毫秒）：探测类请求用更短超时，半死服务器下更快反映连接状态 */
  timeoutMs?: number
}
async function request<T>(
  method: string,
  path: string,
  body?: unknown,
  tokenOverride?: string,
  opts?: RequestOpts,
): Promise<T> {
  const { retried = false, restoreOn401 = true, silent = false, timeoutMs = REQUEST_TIMEOUT_MS } = opts ?? {}
  // 本地会话过期（7 天未活动）：直接视为未认证，清理本地态并跳登录。
  // 让 isTokenExpiredLocal/tokenAgeMs 真正生效，避免“本地已过期仍发请求”（BUG-36）。
  // tokenOverride 是内部重登（login 携带旧 token 判定“后台静默重登”），
  // 跳过本地过期检查，否则会拿过期 token 递归触发恢复逻辑。
  if (!tokenOverride && isTokenExpiredLocal()) {
    clearToken()
    clearSavedPassword()
    fireUnauthorized()
    throw new ApiError(401, '登录已过期，请重新登录')
  }
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  const token = tokenOverride ?? getToken()
  if (token) headers.Authorization = `Bearer ${token}`
  // 统一超时：服务器「半死」（TCP 可连但不响应）时快速失败，避免登出/解锁/轮询
  // 无限挂起。状态语义（方案 B 瞬时反馈）：
  // - 网络层失败（超时/断连/拒绝）→ 失败；
  // - 2xx/3xx/4xx（含 401：服务器活着、在应答）→ 可达；
  // - 5xx（500/502/503/504）：后端自身故障或「前置代理/网关应答但后端不可达」
  //   （vite dev 代理、/__api/ 桥接、nginx 反代在后端死掉时都会返回 502）→ 失败，
  //   否则服务器挂掉时云朵会一直被 502「误判为可达」。
  // silent 请求（如轮询内的待发上报）不驱动云朵状态，避免一个轮询周期内反复翻转。
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  let res: Response
  try {
    res = await fetch(`${getApiBase()}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: ctrl.signal,
    })
    if (!silent) {
      if (res.status >= 500) markServerFail()
      else markServerOk()
    }
  } catch {
    // 网络层失败（超时/断连/拒绝/DNS）：驱动云朵感叹号
    if (!silent) markServerFail()
    throw new ApiError(0, '网络请求失败，请检查服务器是否可达')
  } finally {
    clearTimeout(timer)
  }
  if (!res.ok) {
    let msg = res.statusText
    try {
      const j = await res.json()
      if (typeof j.detail === 'string') msg = j.detail
    } catch {
      /* ignore */
    }
    if (res.status === 401) {
      // 会话过期/被挤下线：先用“记住的密码”静默恢复，成功则用新 token 重试一次当前请求，
      // 避免“过几天就被踢去登录页”的问题。恢复失败（密码也失效/已登出）才真正登出。
      if (restoreOn401 && !retried) {
        const restored = await attemptRestore()
        if (restored) return request<T>(method, path, body, undefined, { retried: true, restoreOn401 })
      }
      clearToken()
      fireUnauthorized()
    }
    throw new ApiError(res.status, msg)
  }
  return res.json() as Promise<T>
}

export interface SmtpPlain {
  smtp_user: string
  smtp_pass: string
  notify_email: string
}

export interface MeResponse {
  username: string
  hasCreds: boolean
  /** OSS 凭证最近更新时刻（ISO 时间戳）：本地缓存凭证密文的新鲜度校验依据 */
  creds_updated_at?: string | null
}

export interface NotifyPrefs {
  login_success: boolean
  login_failed: boolean
  key_view: boolean
  /** 隐私日记「进入成功 / 进入失败」通知开关（默认开，仅进入日记后可在日记设置里开关） */
  diary_unlock_success: boolean
  diary_unlock_failed: boolean
}

/** 提醒时间快捷时长列表（分钟，升序去重；未设置时服务器返回内置默认 [10, 30, 60]） */
export interface QuickDurations {
  durations: number[]
}

export interface CaptchaResult {
  /** 验证码 id：注册时随点击答案一起回传 */
  id: string
  /** 需要点击的目标符号（如 ★） */
  target: string
  /** 3×3 网格图片（PNG 的 data URL） */
  image: string
}

export interface LoginResponse {
  sessionToken: string
  encrypted_creds: string | null
}

export interface OssCheckResult {
  ok: boolean
  cors_configured: boolean | null
  code: string | number | null
  status: number | null
  message: string | null
  request_id: string | null
}
export interface AuditLog {
  id: number
  created_at: string
  username: string | null
  action: string
  method: string
  path: string
  status: number | null
  ip: string
  user_agent: string
  detail: string
  duration_ms: number | null
  /** 安全相关记录（如密码登录失败）重点标注 */
  is_security: number
  /** 内部高危标志（如“显示密钥”），前端统一显示为“安全”标签，仅供兼容/审计使用 */
  is_high_risk: number
}

/** 操作日志筛选下拉的分面计数：每个维度只受「其他筛选条件」影响（不含它自己） */
export interface LogFacets {
  actions: { total: number; items: { action: string; count: number }[] }
  ips: { total: number; items: { ip: string; count: number }[] }
  security: { total: number; safe: number; normal: number }
}

export const api = {
  /** 注册只发送 SHA-256(password) 校验子（不可逆密文），明文密码不出浏览器；
   *  需附带点击式验证码（captchaId + captchaAnswer）防批量注册 */
  register(body: { username: string; passwordHash: string; encrypted_creds?: string | null; smtp_plain?: SmtpPlain | null; captchaId: string; captchaAnswer: number[] }) {
    return request<{ ok: true }>('POST', '/api/register', body)
  },
  /** 获取注册用的图形验证码图片 */
  getCaptcha() {
    return request<CaptchaResult>('GET', '/api/captcha')
  },
  /** 登录只发送 SHA-256(password) 校验子（不可逆密文），明文密码不出浏览器 */
  login(body: { username: string; passwordHash: string }, token?: string) {
    // restoreOn401:false —— 登录请求本身的 401 是“登录失败”（密码错/锁定），
    // 不触发自动恢复，避免拿记住的密码无限重登（递归）与重复计数导致账号锁定
    return request<LoginResponse>('POST', '/api/login', body, token, { restoreOn401: false })
  },
  logout() {
    return request<{ ok: true }>('POST', '/api/logout')
  },
  me() {
    return request<MeResponse>('GET', '/api/me')
  },
  updateCredentials(body: { encrypted_creds: string; smtp_plain?: SmtpPlain | null }) {
    return request<{ ok: true }>('PUT', '/api/credentials', body)
  },
  /** 修改密码：只发送 SHA-256 校验子（不可逆密文），明文密码不出浏览器。
   *  newEncryptedCreds 为用新密码派生密钥重加密后的凭证密文，与改密原子提交。 */
  changePassword(body: { oldPasswordHash: string; newPasswordHash: string; newEncryptedCreds?: string | null }) {
    return request<{ ok: true }>('POST', '/api/change-password', body)
  },
  syncReminders(tasks: { id: string; name: string; description: string; startTime: string | null; endTime: string | null; reminderTime: string | null; projectId: string; status: string; isReminded: boolean; subtaskId?: string; /** 重复提醒规则：服务器只存这一条规则，发完邮件后自行按周期推进 */ repeatRule?: { type: string; interval: number; weekdays?: number[]; monthDay?: number; yearMonth?: number; endAfter?: string; /** 已被单日完成/删除的重复日（YYYY-MM-DD），服务端推进时跳过，不再对已处理日发信 */ processedDates?: string[] } }[], projectIds: string[]) {
    return request<{ ok: true; count: number }>('PUT', '/api/reminders/sync', { tasks, projectIds })
  },
  /** 后端直连 OSS 诊断（绕过浏览器 CORS），返回真实错误码（如 NoSuchBucket）。
   *  AK/SK 仅用于本次诊断，后端不落库、不打印。 */
  checkOss(body: { oss_ak: string; oss_sk: string; bucket: string; endpoint: string }) {
    return request<OssCheckResult>('POST', '/api/credentials/oss-check', body)
  },
  /** 按 行为/IP/安全标签/时间段/关键词 过滤操作日志；security：''=全部，'1'=仅安全，'0'=仅非安全 */
  getLogs(params: {
    action?: string
    ip?: string
    security?: '' | '0' | '1'
    /** 时间范围起（YYYY-MM-DDTHH:MM，含） */
    start?: string
    /** 时间范围止（YYYY-MM-DDTHH:MM，含） */
    end?: string
    /** 全局关键词：匹配 时间/用户/行为+详情/方式/路径/状态/IP */
    keyword?: string
    limit?: number
    offset?: number
  } = {}) {
    const qs = new URLSearchParams()
    if (params.action) qs.set('action', params.action)
    if (params.ip) qs.set('ip', params.ip)
    if (params.security) qs.set('security', params.security)
    if (params.start) qs.set('start', params.start)
    if (params.end) qs.set('end', params.end)
    if (params.keyword) qs.set('keyword', params.keyword)
    qs.set('limit', String(params.limit ?? 100))
    qs.set('offset', String(params.offset ?? 0))
    return request<{
      total: number
      offset: number
      limit: number
      items: AuditLog[]
      facets: LogFacets
    }>('GET', `/api/logs?${qs.toString()}`)
  },
  /** 上报前端行为（任务/项目增删改、打开回收站/设置、显示密钥等） */
  logClient(action: string, detail = '') {
    return request<{ ok: true }>('POST', '/api/logs/client', { action, detail })
  },
  /** 清空当前登录用户自己的日志（不影响其他用户） */
  deleteAllLogs() {
    return request<{ ok: true; deleted: number }>('DELETE', '/api/logs/all')
  },
  /** 安全邮件通知开关（登录成功 / 登录失败 / 查看密钥） */
  getNotifyPrefs() {
    return request<NotifyPrefs>('GET', '/api/notify-prefs')
  },
  setNotifyPrefs(body: {
    login_success?: boolean
    login_failed?: boolean
    key_view?: boolean
    diary_unlock_success?: boolean
    diary_unlock_failed?: boolean
  }) {
    return request<NotifyPrefs>('PUT', '/api/notify-prefs', body)
  },
  /** 提醒时间快捷时长：当前账号的常用提醒间隔（分钟，升序）；未设置时服务器返回内置默认 [10, 30, 60] */
  getQuickDurations() {
    return request<QuickDurations>('GET', '/api/quick-durations')
  },
  /** 保存提醒时间快捷时长（整体覆盖；允许清空，清空后不再回退默认清单） */
  setQuickDurations(durations: number[]) {
    return request<QuickDurations>('PUT', '/api/quick-durations', { durations })
  },
  getLogRetention() {
    return request<{ days: number; defaultDays: number; minDays: number; maxDays: number }>(
      'GET',
      '/api/settings/log-retention',
    )
  },
  setLogRetention(days: number) {
    return request<{ ok: true; days: number }>('PUT', '/api/settings/log-retention', { days })
  },
  /** 同步协调中心：OSS 写入成功后上报变更事件（报告给中心服务器，由它通知其它设备）。
   *  ids = 本次新插入的事件 id，供轮询精确排除「自己刚上报的事件」（避免跳过别端变更）。
   *  silent：上报是数据同步、非可达性探测，不驱动云朵状态（避免轮询周期内反复翻转）。 */
  reportSyncChanges(events: SyncChangeItem[]) {
    return request<{ ok: true; version: number; ids: number[] }>('POST', '/api/sync/report', { events }, undefined, { silent: true })
  },
  /** 同步协调中心：轮询获取总版本号与 since 之后的变更列表，判断是否有数据需要拉取。
   *  轮询的主「可达性探测」请求：用更短超时（5s），半死服务器下更快反映连接状态。 */
  getSyncState(since = 0) {
    return request<SyncState>('GET', `/api/sync/state?since=${since}`, undefined, undefined, { timeoutMs: 5000 })
  },
  /** 消息通知回调：查询当前账号绑定的全部回调 ID（含备注；空列表即未开启） */
  getCallbackInfo() {
    return request<CallbackInfo>('GET', '/api/callback/info')
  },
  /** 消息通知回调：添加一个自定义回调 ID（可带备注；id 全站唯一，支持任意字符） */
  addCallbackId(id: string, remark: string) {
    return request<CallbackInfo>('POST', '/api/callback/ids', { id, remark })
  },
  /** 消息通知回调：删除一个回调 ID（删除后该地址立即失效） */
  removeCallbackId(id: string) {
    return request<CallbackInfo>('DELETE', `/api/callback/ids?id=${encodeURIComponent(id)}`)
  },
  /** 远程任务投递：认领待写进 OSS 的任务（只有网页端/APP 可认领；桌面小组件只读，会被拒）。
   *  同一行同一时刻只会被一个端拿到，避免多端同时写入产生重复任务。
   *  silent：跟随 2 秒同步轮询，不驱动云朵状态。 */
  claimPendingTasks(client: 'web' = 'web') {
    return request<{ ok: true; items: PendingTaskItem[] }>(
      'POST',
      '/api/pending-tasks/claim',
      { client },
      undefined,
      { silent: true },
    )
  },
  /** 远程任务投递：写入 OSS 成功后回执，服务端删除对应记录 */
  ackPendingTasks(ids: string[]) {
    return request<{ ok: true; removed: number }>(
      'POST',
      '/api/pending-tasks/ack',
      { ids },
      undefined,
      { silent: true },
    )
  },
  /** 远程任务投递：上报一次失败（「无此项目」由服务端直接判失败并发邮件通知） */
  failPendingTasks(id: string, reason: string) {
    return request<{ ok: boolean; failed?: boolean; fail_count?: number; detail?: string }>(
      'POST',
      '/api/pending-tasks/fail',
      { id, reason },
      undefined,
      { silent: true },
    )
  },
  /** 中心公告：一次性拉取未读公告列表（id 升序，旧→新）。
   *  注意：同步轮询已把未读公告合并进 /api/sync/state 的 announcements 字段，
   *  常规在线场景无需调用本方法，仅保留给一次性查询场景。 */
  getUnreadAnnouncements() {
    return request<{ items: AnnouncementItem[] }>('GET', '/api/announcements/unread')
  },
  /** 中心公告：把已读游标推进到 announcement_id（只前进不后退，多设备同步） */
  markAnnouncementRead(announcementId: number) {
    return request<{ ok: true }>('POST', '/api/announcements/read', { announcement_id: announcementId })
  },
}

/** 中心公告条目（纯文本标题+内容，无 Markdown 渲染） */
export interface AnnouncementItem {
  id: number
  title: string
  content: string
  created_at: string
}

/** 一条回调 ID：id 为外部调用时传的值，remark 仅用于账号侧区分用途 */
export interface CallbackId {
  id: string
  remark: string
  created_at: string
}

/** 消息通知回调信息：enabled 表示是否绑定了任意回调 ID；ids 为该账号的全部回调 ID */
export interface CallbackInfo {
  enabled: boolean
  ids: CallbackId[]
}

/** 远程任务投递条目（消息通知回调带 project 项目名时由服务端暂存）：
 *  project_name 为项目名，客户端按名字精确匹配到项目 id 后写入任务数据。 */
export interface PendingTaskItem {
  id: string
  project_name: string
  title: string
  content: string
  /** 开始时间：回调到达服务端的时刻（ISO，带时区），直接用作任务的 startTime */
  start_time: string
}

/** 同步协调中心：客户端可上报的资源类型（与各 store 一一对应） */
export type SyncResType = 'profile' | 'tasks' | 'trash' | 'repeats' | 'stats' | 'today_order'
export interface SyncChangeItem {
  res_type: SyncResType
  project_id?: string | null
}
export interface SyncStateItem {
  id: number
  res_type: string
  project_id: string | null
  ts: string
}
export interface SyncState {
  version: number
  /** true 表示本地版本落后过多（服务端事件已被清理），应全量同步 */
  full_sync: boolean
  changes: SyncStateItem[]
  /** 合并进轮询响应的未读公告（id 升序；无未读时为空数组） */
  announcements: AnnouncementItem[]
  /** 该账号是否还有待认领的远程任务（消息通知回调带项目名时入队）。
   *  只有它为 true 时才需要请求 /api/pending-tasks/claim：
   *  普通账号没有远程任务时，每轮轮询就只剩本接口这一个请求。
   *  老版本服务器不返回该字段（undefined）时客户端退回「每轮都问」的老行为。 */
  pending_remote?: boolean
}
