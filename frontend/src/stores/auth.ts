import { defineStore } from 'pinia'
import { api } from '@/api/client'
import { clearSavedPassword, clearSavedUsername, clearToken, getSavedPassword, getSavedUsername, getToken, savePassword, saveUsername, setToken, setUnauthorizedRestoreHook } from '@/api/client'
import type { SmtpPlain } from '@/api/client'
import { idbClearUserCache, idbGet, idbPut } from '@/utils/idb'
import { flushPendingSyncReports } from '@/utils/syncReport'
import { useUiStore } from './ui'
import { decryptCreds, deriveUserKey, encryptCreds, passwordVerifier } from '@/utils/crypto'
import type { CredFields } from '@/types'

/** ---- 本地凭证密文缓存（离线解锁的前提） ----
 *  encrypted_creds 只由服务器下发，刷新后若服务器不可达就取不到；
 *  userKey 可由「记住的密码 + 用户名」离线派生（确定性 PBKDF2）。因此把
 *  服务器下发的密文在登录/更新凭证/改密成功后缓存到 IDB（按用户名隔离），
 *  服务器挂掉时即可用记住的密码离线解密出 OSS 凭证，继续读写用户自己的 OSS 数据。
 *  密文与服务器存的是同一份，不新增明文暴露面；登出/401 由 idbClearUserCache 清除。
 *  updatedAt 记录该密文对应的服务器 creds_updated_at，用于在线时的新鲜度校验。 */
const CREDS_CACHE_PREFIX = 'creds:'
interface CredsCacheEntry {
  encrypted: string | null
  updatedAt: string | null
}

async function saveCredsCache(username: string, encrypted: string | null, updatedAt: string | null): Promise<void> {
  if (!username) return
  await idbPut('kv', `${CREDS_CACHE_PREFIX}${username}`, { encrypted, updatedAt })
}

async function loadCredsCache(username: string): Promise<CredsCacheEntry | null> {
  if (!username) return null
  return (await idbGet<CredsCacheEntry>('kv', `${CREDS_CACHE_PREFIX}${username}`)) ?? null
}

export const useAuthStore = defineStore('auth', {
  state: () => ({
    token: getToken(),
    username: '',
    hasCreds: false,
    userKey: null as CryptoKey | null,
    creds: null as CredFields | null,
    /** 服务器记录的 OSS 凭证最近更新时刻（/api/me 下发，本地缓存新鲜度校验用） */
    credsUpdatedAt: null as string | null,
    /** 登录时 OSS 凭证解密失败的提示（不阻断登录，仅提示重新配置） */
    credError: '',
  }),
  getters: {
    isLoggedIn: (s) => !!s.token,
  },
  actions: {
    /** 登录只发送 SHA-256(password) 校验子（不可逆密文），明文密码不出浏览器 */
    async login(username: string, password: string, remember = true) {
      const verifier = await passwordVerifier(password)
      const r = await api.login({ username, passwordHash: verifier })
      this.token = r.sessionToken
      setToken(r.sessionToken)
      this.userKey = await deriveUserKey(password, username)
      // 关键修复：先落用户名，再尝试解密 OSS 凭证。否则在 decryptCreds 完成、
      // fetchMe 尚未返回之间，会出现“creds 已就绪但 username 为空串”的窗口，
      // 此刻任何回收站/任务保存都会写出 users//projects/... 的空用户名键
      // （历史上 OSS 里“空文件夹”的直接来源）。fetchMe 随后会用服务端确认的用户名覆盖。
      this.username = username
      // 尝试解密 OSS 凭证：失败（旧密码/凭证损坏等）不再中断登录，否则会把用户
      // 锁在登录页却只显示莫名的“操作失败”。失败时置空 creds 并提示重新配置。
      this.credError = ''
      if (r.encrypted_creds) {
        try {
          this.creds = await decryptCreds(this.userKey, r.encrypted_creds)
        } catch (e) {
          this.creds = null
          this.credError = '无法解密已保存的 OSS 凭证（可能由旧密码或损坏数据产生），请在「设置」中重新配置 OSS 后即可正常使用'
        }
      } else {
        this.creds = null
      }
      await this.fetchMe()
      // 缓存服务器下发的凭证密文 + 更新时间，供服务器不可达时离线解锁
      await saveCredsCache(this.username, r.encrypted_creds, this.credsUpdatedAt)
      saveUsername(this.username)
      if (remember) savePassword(password)
      else clearSavedPassword()
      if (this.credError) useUiStore().toast(this.credError, 'error')
    },
    async register(body: { username: string; password: string; encrypted_creds?: string | null; smtp_plain?: SmtpPlain | null; captchaId: string; captchaAnswer: number[] }, remember = true) {
      const passwordHash = await passwordVerifier(body.password)
      await api.register({
        username: body.username,
        passwordHash,
        encrypted_creds: body.encrypted_creds,
        smtp_plain: body.smtp_plain,
        captchaId: body.captchaId,
        captchaAnswer: body.captchaAnswer,
      })
      await this.login(body.username, body.password, remember)
    },
    /** 刷新后自动解锁：用浏览器保存的密码（7 天内）重新派生 userKey。
     *  force=true 时跳过「已在内存解锁」短路，强制向服务器重登并刷新内存凭证与缓存
     *  （用于改密前的凭证新鲜度校验：内存凭证可能已在他端被更新过）。
     *  网络/后端临时不可达导致失败时不销毁保存的密码（避免反复要求重新输入）；
     *  仅当密码本身错误（登录返回 401，会触发 st:unauthorized 重置）时才清除。 */
    async tryAutoUnlock(force = false): Promise<boolean> {
      // 已在内存解锁（比如 401 自动恢复刚用记住的密码重登过），直接视为解锁成功，
      // 避免每次刷新/重启都重复重登挤占服务端会话（除非 force 强制刷新）
      if (!force && this.userKey && this.username) return true
      if (!this.username) this.username = getSavedUsername()
      if (!this.username) return false
      const pw = getSavedPassword()
      if (!pw) return false
      try {
        const verifier = await passwordVerifier(pw)
        // 携带当前有效 token 重登（自动解锁场景）：后端据此判定为同一会话的
        // 静默恢复，不再触发 login_success 邮件，避免每次刷新都轰炸邮箱。
        const r = await api.login({ username: this.username, passwordHash: verifier }, this.token || undefined)
        this.token = r.sessionToken
        setToken(r.sessionToken)
        this.userKey = await deriveUserKey(pw, this.username)
        this.creds = r.encrypted_creds ? await decryptCreds(this.userKey, r.encrypted_creds) : null
        saveUsername(this.username)
        savePassword(pw)
        // 刷新本地凭证密文缓存（同步最新密文 + 已知的更新时间）
        await saveCredsCache(this.username, r.encrypted_creds, this.credsUpdatedAt)
        return true
      } catch {
        return false
      }
    },
    async fetchMe() {
      const me = await api.me()
      this.username = me.username
      this.hasCreds = me.hasCreds
      this.credsUpdatedAt = me.creds_updated_at ?? null
      return me
    },
    async saveCredentials(fields: CredFields) {
      if (!this.userKey) throw new Error('会话密钥缺失，请重新登录')
      // 修复：用户名缺失（异常会话）时拒绝保存凭证——防止在 username 为空的情况下
      // 出现“creds 已就绪但 username 为空串”的幽灵状态，后续任何写入都会落到 users// 空用户名命名空间
      if (!this.username) throw new Error('会话用户名缺失，请重新登录后再配置 OSS')
      const encrypted = await encryptCreds(this.userKey, fields)
      // 发件邮箱 / SMTP 授权码 / 收件邮箱可留空：必须始终携带 smtp_plain（含空字符串），
      // 后端才能区分“未配置邮件”（全空 → 清除旧 SMTP 配置）与“未提交该字段”（null → 不动）。
      await api.updateCredentials({
        encrypted_creds: encrypted,
        smtp_plain: {
          smtp_user: fields.smtpUser,
          smtp_pass: fields.smtpPass,
          notify_email: fields.notifyEmail,
        },
      })
      // 同步服务器记录的更新时间并刷新本地密文缓存（离线解锁时用最新密文）
      await this.fetchMe()
      await saveCredsCache(this.username, encrypted, this.credsUpdatedAt)
      this.creds = fields
      this.hasCreds = true
      // 凭证变化后必须重新从 OSS 加载（尤其是新注册后首次配置），并清空旧内存态。
      // 先落盘未保存变更，再清空内存从 OSS 重新加载，避免改完凭证即丢未保存任务（BUG-21）
      const { useProjectsStore } = await import('./projects')
      const { useTasksStore } = await import('./tasks')
      // 修复：用户名缺失（异常会话）时跳过刷盘——此时落盘只会写进 users// 空用户名命名空间
      if (this.username) {
        await Promise.allSettled([useTasksStore().flushAll(), useProjectsStore().flushProfile()])
      }
      useProjectsStore().resetAll()
      useTasksStore().resetAll()
    },
    /** 只更新凭证里的部分字段（AI 起名的地址/模型/Key 用这个，不走 saveCredentials 的重载流程）：
     *  - 用当前内存凭证合并 patch，加密后上传；smtp_plain 传 null 表示「本次不动邮件配置」；
     *  - 不 flush / 不 reset / 不重载 OSS：AI 设置与「数据存在哪个桶」无关，没必要打断当前编辑；
     *  - 尚未配置过任何凭证（creds 为空）时拒绝：否则会写出一份半截凭证，
     *    导致下次解密后 OSS 字段全空、整个前端读不到数据。 */
    async saveCredsPatch(patch: Partial<CredFields>): Promise<void> {
      if (!this.userKey) throw new Error('会话密钥缺失，请重新登录')
      if (!this.username) throw new Error('会话用户名缺失，请重新登录后再配置 OSS')
      if (!this.creds) throw new Error('请先完成 OSS 配置并保存凭证，再设置 AI 起名')
      const merged: CredFields = { ...this.creds, ...patch }
      const encrypted = await encryptCreds(this.userKey, merged)
      await api.updateCredentials({ encrypted_creds: encrypted, smtp_plain: null })
      await this.fetchMe()
      await saveCredsCache(this.username, encrypted, this.credsUpdatedAt)
      this.creds = merged
      this.hasCreds = true
    },

/** 修改密码（旧密码校验通过后）：
     *  1. 只发送 SHA-256 校验子（不发送明文密码）；
     *  2. 用新密码派生密钥重新加密 OSS 凭证，保证后续解密 / 离线提醒仍可用；
     *  3. 更新内存中的 userKey 与浏览器保存的密码（自动解锁不失效）。 */
    async changePassword(oldPassword: string, newPassword: string) {
      const oldVerifier = await passwordVerifier(oldPassword)
      const newVerifier = await passwordVerifier(newPassword)
      const oldKey = this.userKey
      const newKey = await deriveUserKey(newPassword, this.username)
      // 防守性检查：若服务端已保存凭证、但当前内存中无法解密（creds 为 null，可能是旧密码/滞留会话导致），
      // 禁止改密：否则会把旧凭证永久遗留为新密码无法解密的孤儿数据（后端已同步拒绝）。
      if (!this.creds && this.hasCreds) {
        throw new Error("当前无法解密已保存的 OSS 凭证，请先在「设置」重新配置并保存凭证后，再修改密码")
      }
      // 凭证新鲜度守卫：他端刚改过凭证/密码时，内存里可能是旧凭证，直接用它重新加密
      // 会把旧配置写回服务器覆盖新配置。发现服务器版本更新则用记住的密码静默重登刷新，
      // 重登失败（记住的密码已失效等）则拒绝改密，避免覆盖（旧凭证回写）风险。
      try {
        const me = await api.me()
        const serverUpdatedAt = me.creds_updated_at ?? null
        if (serverUpdatedAt && serverUpdatedAt !== this.credsUpdatedAt) {
          this.credsUpdatedAt = serverUpdatedAt
          // force 重登：确保把服务器端最新密文拉回来解密，而不是跳过（内存凭证可能已过期）
          const relogged = await this.tryAutoUnlock(true)
          if (!relogged) {
            throw new Error('OSS 凭证已在他端变更，请重新登录后再修改密码')
          }
        } else {
          this.credsUpdatedAt = serverUpdatedAt
        }
      } catch (e) {
        // me() 网络失败（离线）时放行：改密请求本身会因服务器不可达而失败，交由下游报错
        if (e instanceof Error && e.message.includes('已在他端变更')) throw e
      }
      // 先用新密码派生密钥把 OSS 凭证重新加密，与改密在同一请求/事务内原子提交，
      // 避免“密码已改但凭证未加密”导致修改密码后无法解密
      const newEncryptedCreds =
        this.creds && oldKey ? await encryptCreds(newKey, this.creds) : null
      await api.changePassword({
        oldPasswordHash: oldVerifier,
        newPasswordHash: newVerifier,
        newEncryptedCreds,
      })
      this.userKey = newKey
      if (getSavedPassword()) savePassword(newPassword)
      // 改密后同步服务器更新时间并刷新本地密文缓存（旧缓存用旧密钥加密，已无法解密）
      await this.fetchMe()
      await saveCredsCache(this.username, newEncryptedCreds, this.credsUpdatedAt)
    },
    /** 离线解锁：服务器不可达时，用「记住的密码（或手动输入的密码）」+ 本地缓存的
     *  凭证密文离线派生 userKey 并解密出 OSS 凭证。成功返回 true，失败返回 false。 */
    async tryOfflineUnlock(password?: string): Promise<boolean> {
      if (this.userKey && this.creds) return true
      const username = this.username || getSavedUsername()
      if (!username) return false
      const pw = password || getSavedPassword()
      if (!pw) return false
      const cached = await loadCredsCache(username)
      if (!cached || !cached.encrypted) return false
      try {
        const key = await deriveUserKey(pw, username)
        const fields = await decryptCreds(key, cached.encrypted)
        this.userKey = key
        this.creds = fields
        this.hasCreds = true
        this.username = username
        this.credsUpdatedAt = cached.updatedAt ?? null
        return true
      } catch {
        return false
      }
    },
    async logout() {
      const username = this.username
      try {
        await api.logout()
      } catch {
        /* ignore */
      }
      // 先尽量落盘未保存变更，再清空内存，避免上次操作丢失或污染下一个账号。
      // 保存失败不阻塞登出：即使 OSS 写失败也必须完成清空与跳转（BUG-24/39）
      const { useTasksStore } = await import('./tasks')
      const { useProjectsStore } = await import('./projects')
      const { useStatsStore } = await import('./stats')
      await Promise.allSettled([
        useTasksStore().flushAll(),
        useProjectsStore().flushProfile(),
        useStatsStore().flush(),
      ])
      // 尽力把待发变更上报发给中心服务器（队列按用户隔离，登出时保留、下次登录补报）
      await flushPendingSyncReports(username)
      // BUG-1 修复：登出前尽量冲刷待报的提醒清单（须在 resetAll 清空内存之前执行，
      // 否则 rows 无法从 store 重建）；仍失败则标记保留，下次同账号登录由轮询补报
      try {
        await useTasksStore().flushReminderSyncIfPending()
      } catch {
        /* 网络失败不阻塞登出：标记已在 IDB，下次登录补报 */
      }
      // 登出同样销毁隐私日记内存密钥/解密态与空闲锁（每个账号日记独立，换账号不得残留）
      const { useDiaryStore } = await import('./diary')
      useDiaryStore().lock()
      // AI 起名：清空开关缓存与排队中的任务 id，避免把上个账号的任务带到下个账号
      const { resetAiNamingState } = await import('@/utils/aiNaming')
      resetAiNamingState()
      this.reset()
      useTasksStore().resetAll()
      useProjectsStore().resetAll()
      useStatsStore().resetAll()
      // 登出后清除该用户在本地的全部缓存，避免旧数据残留：
      // 下次登录一律以云端为权威，防止把过期数据当成本地数据展示或再次同步回云端造成冲突
      await idbClearUserCache(username)
    },
    /** 刷新/重启后从持久化用户名恢复内存态：自动解锁与 401 自动恢复都依赖 username */
    restoreUser() {
      if (!this.username) this.username = getSavedUsername()
    },

    /** 注册 401 自动恢复钩子：会话过期/被挤下线时，用记住的密码静默重登，避免强制重新输入密码。
     *  登出（token 被清）后不再自动尝试，防止“记住的密码已失效”时反复重试导致账号被锁定。 */
    registerRestoreHook() {
      setUnauthorizedRestoreHook(async () => {
        if (!getToken()) return false
        if (!this.username) this.username = getSavedUsername()
        return this.tryAutoUnlock()
      })
    },

    reset() {
      clearToken()
      clearSavedPassword()
      clearSavedUsername()
      this.token = ''
      this.username = ''
      this.hasCreds = false
      this.userKey = null
      this.creds = null
      this.credsUpdatedAt = null
      this.credError = ''
    },
  },
})
