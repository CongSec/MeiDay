import { defineStore } from 'pinia'
import { api } from '@/api/client'
import { useAuthStore } from './auth'
import { useUiStore } from './ui'
import { useTasksStore } from './tasks'
import { useStatsStore } from './stats'
import { createOssClient, describeOssError, isOssWritesFencedError, paths } from '@/utils/oss'
import { applyDeletedProjectTombstones, compareAndSwapPut, lastModifiedOf, lmKeyOf, mergeProfile, versionToken } from '@/utils/sync'
import { canonicalJson } from '@/utils/task'
import { isProjectTaskActiveToday } from '@/utils/todayFilter'
import { enrichOssError } from '@/utils/ossDiag'
import { idbGet, idbPut, idbDel } from '@/utils/idb'
import { queueSyncChange } from '@/utils/syncReport'
import { nowIso, todayKey } from '@/utils/time'
import { logAudit, safeDetail } from '@/utils/audit'
import type { DeletedProject, Profile, Project, RepeatMaster, Task } from '@/types'

const COLORS = ['#ef4444', '#f97316', '#eab308', '#22c55e', '#06b6d4', '#3b82f6', '#8b5cf6', '#ec4899']

/** 服务端明确“该文件/存储不存在”的错误码：表示云端没有权威数据，本地缓存应作废 */
function isServerEmptyError(e: unknown): boolean {
  const err = e as { code?: string | number }
  return err?.code === 'NoSuchKey' || err?.code === 'NoSuchBucket'
}

let profileSaveTimer: number | undefined
/** profile 加载的 in-flight Promise：LayoutView 引导加载与 TodayView onMounted 可能同时
 *  调用 load()，复用同一个请求避免重复拉取 profile.json（重复 OSS 请求/内存写入）。 */
let profileLoadPromise: Promise<void> | undefined
/** 最近一次“已成功写盘”的 profile 内容指纹（用户名 + 项目/删除墓碑），
 *  供 _persist 判断内容未变时跳过无意义写盘：避免每次刷新 updated_at → OSS 版本号跳动 */
let lastSavedProfileUser: string | undefined
let lastSavedProfileFingerprint: string | undefined
/** 计算 profile 的内容指纹（忽略 updated_at，只关注业务数据是否变化） */
function profileContentFingerprint(username: string, snapshot: Profile): string {
  return `${username}|${canonicalJson(snapshot.projects)}|${canonicalJson(snapshot.deletedProjects ?? [])}`
}

export const useProjectsStore = defineStore('projects', {
  state: () => ({
    projects: [] as Project[],
    deletedProjects: [] as DeletedProject[],
    loaded: false,
  }),
  getters: {
    byId: (s) => (id: string) => s.projects.find((p) => p.id === id),
    countBy: () => (projectId: string) => {
      const tasks = useTasksStore()
      return tasks.tasks[projectId]?.filter((t) => t.status === 'pending' && isProjectTaskActiveToday(t, todayKey())).length ?? 0
    },
  },
  actions: {
    async ensureLoaded() {
      if (!this.loaded) await this.load()
    },
    async load() {
      const auth = useAuthStore()
      if (!auth.username) return
      // 并发去重：LayoutView 引导加载与 TodayView onMounted 可能同时调用 load()，
      // 复用同一个 in-flight 请求，避免重复拉取 profile.json（重复 OSS 请求/内存写入）。
      if (profileLoadPromise) return profileLoadPromise
      profileLoadPromise = this._loadProfile().finally(() => {
        profileLoadPromise = undefined
      })
      return profileLoadPromise
    },
    /** load() 的实际实现（由 load 去重后调用，避免并发重复拉取）。 */
    async _loadProfile() {
      const auth = useAuthStore()
      if (!auth.username) return
      const cached = await idbGet<Profile>('profile', auth.username)
      // R2-BUG-3: 本地已有待写盘的 profile 变更（如刚删除项目、防抖 save 尚未执行）时，
      // 不要用可能过期的 idb/OSS 缓存覆盖内存，避免删除后项目在本地/后续保存中“复活”。
      const hasPendingProfileSave = profileSaveTimer !== undefined
      if (cached && !hasPendingProfileSave) {
        this.projects = applyDeletedProjectTombstones(cached.projects ?? [], cached.deletedProjects ?? [])
        this.deletedProjects = cached.deletedProjects ?? []
      }
      if (auth.creds && !hasPendingProfileSave) {
        try {
          const client = await createOssClient(auth.creds)
          const etagKey = `etag:${auth.username}:profile`
          const lmKey = lmKeyOf(etagKey)
          // 读路径条件请求用 If-Modified-Since（Last-Modified）：阿里云 OSS 不带 ETag 头，
          // 只认 Last-Modified 回 304；etag 键保留给写路径 CAS 用，两者互不覆盖。
          const lm = await idbGet<string>('kv', lmKey)
          const res = await client.get(
            paths.profile(auth.username),
            lm ? { headers: { 'If-Modified-Since': lm } } : undefined,
          )
          if (res.res.status !== 304) {
            const remote = JSON.parse(res.content.toString()) as Profile
            if (!cached || remote.updated_at !== cached.updated_at) {
              const cleanRemote: Profile = {
                ...remote,
                projects: applyDeletedProjectTombstones(remote.projects ?? [], remote.deletedProjects ?? []),
              }
              this.projects = cleanRemote.projects
              this.deletedProjects = cleanRemote.deletedProjects ?? []
              await idbPut('profile', auth.username, cleanRemote)
            }
            const newEtag = versionToken(res.res.headers as Record<string, unknown>, res.content) ?? ''
            if (newEtag) await idbPut('kv', etagKey, newEtag)
            const newLm = lastModifiedOf(res.res.headers as Record<string, unknown>)
            if (newLm) await idbPut('kv', lmKey, newLm)
          }
        } catch (e) {
          const err = e as { code?: string | number; status?: number }
          const is304 = err.code === 304 || err.status === 304
          if (is304) {
            // 缓存与云端一致，无需处理
          } else if (isServerEmptyError(e)) {
            // 服务端 profile 已不存在（bucket/文件被删除）：本地缓存作废，
            // 避免旧项目列表被当作权威展示或在下次编辑时同步回云端
            this.projects = []
            this.deletedProjects = []
            await idbDel('profile', auth.username)
            await idbDel('kv', `etag:${auth.username}:profile`)
            await idbDel('kv', lmKeyOf(`etag:${auth.username}:profile`))
          } else {
            throw new Error(await enrichOssError(e))
          }
        }
      }
      // 已有项目的存量用户首次加载：一次性记录“首次创建项目时间”（此后永不修改）。
      // 纯新用户（无项目）不记录，等真正创建第一个项目时再由 addProject 记录。
      if (this.projects.length > 0) useStatsStore().ensureFirstProjectAt()
      // R2-REGRESSION: 拆 load()/_loadProfile() 时丢失了 loaded 标记，导致 ensureLoaded()
      // 每次都被判定为未加载、反复从 OSS 拉取 profile.json（重复请求/重复写入内存）。
      this.loaded = true
    },
    _persist() {
      const auth = useAuthStore()
      // R2-BUG-3: 在调度防抖写盘时就固定快照，避免导航触发的 load() 把旧 profile
      // 覆盖回内存后，防抖保存读到“复活”的项目列表再写回 OSS，导致删除永不生效。
      const snapshot: Profile = {
        projects: applyDeletedProjectTombstones([...this.projects], this.deletedProjects ?? []),
        deletedProjects: [...(this.deletedProjects ?? [])],
        updated_at: nowIso(),
      }
      // 项目列表/删除墓碑与上次成功写盘一致时不再调度写盘，
      // 避免每次 _persist 都刷新 updated_at → OSS 版本号跳动 → 其它端误报冲突
      if (
        auth.username &&
        lastSavedProfileUser === auth.username &&
        lastSavedProfileFingerprint === profileContentFingerprint(auth.username, snapshot)
      ) {
        return
      }
      if (auth.username) {
        void idbPut('profile', auth.username, snapshot)
      }
      if (profileSaveTimer) window.clearTimeout(profileSaveTimer)
      profileSaveTimer = window.setTimeout(() => {
        profileSaveTimer = undefined
        void this.save(snapshot)
      }, 500)
    },
    async save(snapshot?: Profile): Promise<boolean> {
      const auth = useAuthStore()
      if (!auth.creds || !auth.username) return false
      const client = await createOssClient(auth.creds)
      // 使用快照，避免登出/重置竞态下读到被清空的 store
      let profile: Profile = snapshot ?? {
        projects: applyDeletedProjectTombstones([...this.projects], this.deletedProjects ?? []),
        deletedProjects: [...(this.deletedProjects ?? [])],
        updated_at: nowIso(),
      }
      const key = paths.profile(auth.username)
      const etagKey = `etag:${auth.username}:profile`
      let knownEtag = await idbGet<string>('kv', etagKey)

      try {
      // CAS 写入 + 冲突合并：最多重试 3 次，防止多端同时改项目列表互相覆盖
      // 冲突合并是否真的引入了远端新数据：仅用于决定是否弹「已合并项目列表」提示，
      // 只是版本号过期、内容一致时静默完成，避免多端同时在线时反复误报刷屏
      let mergedNewData = false
      for (let attempt = 0; attempt < 3; attempt++) {
        const result = await compareAndSwapPut<Profile>(client, key, profile, knownEtag)
        if (result.ok) {
          if (result.etag) await idbPut('kv', etagKey, result.etag)
          // 写成功后清掉 Last-Modified，避免旧值导致后续 304 误判（Last-Modified 秒级精度）
          await idbDel('kv', lmKeyOf(etagKey))
          await idbPut('profile', auth.username, profile)
          // 记录本次成功写盘的内容指纹，供 _persist 判断后续是否真的发生了变化
          lastSavedProfileUser = auth.username
          lastSavedProfileFingerprint = profileContentFingerprint(auth.username, profile)
          // ★ 必须在"写成功"分支上报：以前只在下面的 CAS 冲突分支里上报，导致常规路径
          // 写成功（新建/改名/排序/删除项目）从不广播，其它设备永远收不到项目列表变更，
          // 只能靠手动刷新/重启才发现（跨端不同步的主因之一）。
          queueSyncChange(auth.username, 'profile')
          if (attempt > 0 && mergedNewData) useUiStore().toast('检测到其他设备同时修改，已合并项目列表', 'ok')
          return true
        }
        if (result.remote) {
          const beforeProfile = profile
          profile = mergeProfile(profile, result.remote as Profile)
          // 仅当合并结果相对“本次原本要写的内容”有实质差异（项目/删除墓碑变化）才算真合并
          if (
            canonicalJson(profile.projects) !== canonicalJson(beforeProfile.projects) ||
            canonicalJson(profile.deletedProjects ?? []) !== canonicalJson(beforeProfile.deletedProjects ?? [])
          ) {
            mergedNewData = true
          }
          knownEtag = result.remoteEtag ?? undefined
          if (!snapshot) {
            this.projects = profile.projects
            this.deletedProjects = profile.deletedProjects ?? []
          }
        } else {
          knownEtag = undefined
        }
      }
      useUiStore().toast('保存项目列表失败：检测到其他设备持续修改，请稍后重试', 'error')
      return false
      } catch (e) {
        // 登出闸门拦下的写入属于预期（用户已退出），静默放弃、不弹提示
        if (isOssWritesFencedError(e)) return false
        console.error('保存项目列表到 OSS 失败', e)
        useUiStore().toast(`保存项目列表失败：${describeOssError(e)}`, 'error')
        return false
      }
    },
    /** 立即保存 profile（取消防抖，供“确认式保存”使用）；成功返回 true，失败返回 false（已弹错误提示） */
    async saveNow(): Promise<boolean> {
      if (profileSaveTimer !== undefined) {
        window.clearTimeout(profileSaveTimer)
        profileSaveTimer = undefined
      }
      return this.save()
    },
    /** 立即落盘 profile（如果有未保存的项目变更），用于页面隐藏/登出前调用 */
    async flushProfile() {
      if (profileSaveTimer !== undefined) {
        const snapshot: Profile = {
          projects: applyDeletedProjectTombstones([...this.projects], this.deletedProjects ?? []),
          deletedProjects: [...(this.deletedProjects ?? [])],
          updated_at: nowIso(),
        }
        window.clearTimeout(profileSaveTimer)
        profileSaveTimer = undefined
        await this.save(snapshot)
      }
    },
    /** 清空本仓库内存态并取消未保存的 profile 定时任务 */
    resetAll() {
      if (profileSaveTimer !== undefined) {
        window.clearTimeout(profileSaveTimer)
        profileSaveTimer = undefined
      }
      this.projects = []
      this.deletedProjects = []
      this.loaded = false
    },
    addProject(name: string): Project {
      const p: Project = {
        id: crypto.randomUUID(),
        name,
        color: COLORS[this.projects.length % COLORS.length],
        icon: '📁',
      }
      this.projects.push(p)
      // 首次创建项目时记录起始时间；一旦写入，之后绝不修改（stats store 内守卫）
      useStatsStore().ensureFirstProjectAt()
      void this._persist()
      logAudit('新建项目', safeDetail(`项目ID：${p.id}`))
      return p
    },

    /** 确认式新建项目：先入内存并立即写盘 profile，成功返回新项目；失败回滚并返回 null（调用方据此弹提示） */
    async addProjectConfirmed(name: string): Promise<Project | null> {
      const auth = useAuthStore()
      const projectsSnap = [...this.projects]
      const deletedSnap = [...(this.deletedProjects ?? [])]
      const p = this.addProject(name)
      const ok = await this.saveNow()
      if (ok) return p
      // 失败回滚：恢复内存与 IDB，避免“提示失败但界面出现新项目”
      this.projects = projectsSnap
      this.deletedProjects = deletedSnap
      if (auth.username) {
        await idbPut('profile', auth.username, {
          projects: applyDeletedProjectTombstones([...projectsSnap], deletedSnap),
          deletedProjects: [...deletedSnap],
          updated_at: nowIso(),
        })
      }
      return null
    },
    /** 确认式重命名项目：先入内存并立即写盘 profile，成功返回 true；失败回滚并返回 false */
    async renameProjectConfirmed(id: string, name: string): Promise<boolean> {
      const p = this.byId(id)
      if (!p) return false
      const auth = useAuthStore()
      const oldName = p.name
      this.renameProject(id, name)
      const ok = await this.saveNow()
      if (ok) return true
      // 失败回滚
      p.name = oldName
      if (auth.username) {
        await idbPut('profile', auth.username, {
          projects: applyDeletedProjectTombstones([...this.projects], this.deletedProjects ?? []),
          deletedProjects: [...(this.deletedProjects ?? [])],
          updated_at: nowIso(),
        })
      }
      return false
    },
    renameProject(id: string, name: string) {
      const p = this.byId(id)
      if (!p) return
      p.name = name
      void this._persist()
      // 项目名称属于敏感数据，日志只记录项目 ID，不记录新旧名称
      logAudit('重命名项目', safeDetail(`项目ID：${id}`))
    },
    setOrder(ordered: Project[]) {
      this.projects = ordered
      void this._persist()
      logAudit('调整项目顺序', safeDetail(`共 ${ordered.length} 个项目`))
    },
    /**
     * 删除项目 = 移入回收站：项目从活跃列表移除（元数据保留到 deletedProjects 以便整项目恢复），
     * 其下全部任务移入回收站文件。不删除回收站 OSS 文件（可恢复整个项目）。
     * 确认式保存：profile + 任务 + 回收站 + 重复模板全部落盘成功才返回 true；失败回滚并返回 false。
     */
    async deleteProject(id: string): Promise<boolean> {
      const p = this.byId(id)
      if (!p) return false
      const auth = useAuthStore()
      const tasks = useTasksStore()
      // 快照：profile + 该项目任务/回收站/重复模板
      const projectsSnap = [...this.projects]
      const deletedSnap = [...(this.deletedProjects ?? [])]
      const tasksSnap = (tasks.tasks[id] ?? []).slice()
      const trashSnap = (tasks.trash[id] ?? []).slice()
      const repeatsSnap = (tasks.repeats[id] ?? []).slice()
      const tombstonesSnap = tasks.snapshotTombstones(id)
      // 变更内存
      this.projects = this.projects.filter((x) => x.id !== id)
      // 保留项目元数据（id/名称/颜色/图标 + 删除时间），供回收站「恢复整个项目」使用
      this.deletedProjects = [
        ...(this.deletedProjects ?? []).filter((x) => x.id !== id),
        { id: p.id, name: p.name, color: p.color, icon: p.icon, deletedAt: nowIso() },
      ]
      tasks.markAllDeleted(id)
      // 墓碑先落：整项目删除必须先让墓碑日志写盘，再写 tasks（防复活写顺序约束）。
      // 墓碑写盘失败 ⇒ 删除证据未上云：此时其余文件尚未写盘，直接回滚并明确报错，
      // 避免其它设备把整个项目的任务并集写回复活（与 softDeleteConfirmed 同族 BUG）。
      const okTombstone = await tasks.saveTombstonesNow(id)
      if (!okTombstone) {
        this.projects = projectsSnap
        this.deletedProjects = deletedSnap
        await tasks.rollbackProject(id, {
          tasks: tasksSnap,
          trash: trashSnap,
          repeats: repeatsSnap,
          tombstones: tombstonesSnap,
        })
        if (auth.username) {
          await idbPut('profile', auth.username, {
            projects: applyDeletedProjectTombstones([...projectsSnap], deletedSnap),
            deletedProjects: [...deletedSnap],
            updated_at: nowIso(),
          })
        }
        useUiStore().toast('删除项目失败：删除记录同步未完成，请重试', 'error')
        return false
      }
      // 立即写盘：profile + 任务 + 回收站 + 重复模板
      const [okProfile, okTasks, okTrash, okRepeats] = await Promise.all([
        this.saveNow(),
        tasks.saveProjectNow(id),
        tasks.saveTrashNow(id),
        tasks.saveRepeatsNow(id),
      ])
      if (okProfile && okTasks && okTrash && okRepeats) {
        logAudit('删除项目', safeDetail(`项目ID：${id}，其下任务已存入时间胶囊`))
        // 显式清空该项目在服务端的提醒行，避免残留提醒继续发信（BUG-12）
        if (auth.token && id) {
          try {
            await api.syncReminders([], [id])
          } catch {
            /* 网络失败不阻塞删除 */
          }
        }
        return true
      }
      // 失败回滚：恢复内存与缓存到保存前状态，避免“提示失败但界面已删除”
      this.projects = projectsSnap
      this.deletedProjects = deletedSnap
      await tasks.rollbackProject(id, {
        tasks: tasksSnap,
        trash: trashSnap,
        repeats: repeatsSnap,
        tombstones: tombstonesSnap,
      })
      if (auth.username) {
        await idbPut('profile', auth.username, {
          projects: applyDeletedProjectTombstones([...projectsSnap], deletedSnap),
          deletedProjects: [...deletedSnap],
          updated_at: nowIso(),
        })
      }
      // 注意：不删除 projects/{id}/trash.json，回收站文件保留以便「恢复整个项目」。
      return false
    },
    /** 恢复已删除项目：无重名时整项目恢复（任务从回收站还原为活跃）；重名时合并进同名现有项目。
     *  确认式保存：profile + 涉及项目的任务/回收站/重复模板全部落盘成功才返回目标项目 id；失败回滚并返回 undefined。 */
    async restoreProject(id: string): Promise<string | undefined> {
      const dp = (this.deletedProjects ?? []).find((x) => x.id === id)
      if (!dp) return undefined
      const tasks = useTasksStore()
      const auth = useAuthStore()
      // 恢复前先把该项目的回收站文件从 OSS/本地缓存加载到内存，避免刷新后整项目恢复丢任务
      try {
        await tasks.loadTrash(id)
      } catch {
        /* 网络失败时降级为本地缓存，不阻塞恢复 */
      }
      const existing = this.projects.find((x) => x.name === dp.name)
      const targetId = existing ? existing.id : dp.id
      const pids = [...new Set([id, targetId])]
      // 快照：profile + 涉及项目的任务/回收站/重复模板
      const projectsSnap = [...this.projects]
      const deletedSnap = [...(this.deletedProjects ?? [])]
      const tasksSnap = new Map<string, Task[]>()
      const trashSnap = new Map<string, Task[]>()
      const repeatsSnap = new Map<string, RepeatMaster[]>()
      const tombstonesSnap = new Map<string, ReturnType<typeof tasks.snapshotTombstones>>()
      for (const pid of pids) {
        tasksSnap.set(pid, (tasks.tasks[pid] ?? []).slice())
        trashSnap.set(pid, (tasks.trash[pid] ?? []).slice())
        repeatsSnap.set(pid, (tasks.repeats[pid] ?? []).slice())
        tombstonesSnap.set(pid, tasks.snapshotTombstones(pid))
      }
      if (existing) {
        // 重名：不新建项目，把该项目的任务（含回收站）合并进同名现有项目，避免出现重名项目
        await tasks.mergeProjectInto(id, existing.id)
        this.deletedProjects = (this.deletedProjects ?? []).filter((x) => x.id !== id)
      } else {
        // 正常恢复：原 id 原样放回活跃列表，任务从回收站还原为活跃
        this.projects.push({ id: dp.id, name: dp.name, color: dp.color, icon: dp.icon })
        this.deletedProjects = (this.deletedProjects ?? []).filter((x) => x.id !== id)
        await tasks.restoreProjectTasks(id)
      }

      // 恢复路径先落墓碑（把恢复任务的墓碑移除写盘），再写 tasks/trash，
      // 避免其他设备在「tasks 已恢复、墓碑未删」窗口内按旧墓碑误杀任务
      await Promise.all(pids.map((pid) => tasks.saveTombstonesNow(pid).catch(() => false)))
      const saves: Promise<boolean>[] = [
        this.saveNow(),
        ...pids.map((pid) => tasks.saveProjectNow(pid)),
        ...pids.map((pid) => tasks.saveTrashNow(pid)),
        ...pids.map((pid) => tasks.saveRepeatsNow(pid)),
      ]
      const results = await Promise.all(saves)
      if (results.every(Boolean)) {
        logAudit(
          existing ? '恢复项目（重名合并）' : '恢复项目',
          safeDetail(`项目ID：${id}${existing ? `，已合并入 ${existing.id}` : ''}`),
        )
        if (auth.token) {
          try {
            await tasks.syncReminders()
          } catch {
            /* 网络失败不阻塞恢复 */
          }
        }
        return targetId
      }
      // 失败回滚：恢复内存与缓存到保存前状态，避免“提示失败但界面已恢复”
      this.projects = projectsSnap
      this.deletedProjects = deletedSnap
      for (const pid of pids) {
        await tasks.rollbackProject(pid, {
          tasks: tasksSnap.get(pid) ?? [],
          trash: trashSnap.get(pid) ?? [],
          repeats: repeatsSnap.get(pid) ?? [],
          tombstones: tombstonesSnap.get(pid),
        })
      }
      if (auth.username) {
        await idbPut('profile', auth.username, {
          projects: applyDeletedProjectTombstones([...projectsSnap], deletedSnap),
          deletedProjects: [...deletedSnap],
          updated_at: nowIso(),
        })
      }
      return undefined
    },
  },
})

// 页面隐藏/关闭前尽量落盘 profile，减少“关闭过早导致项目顺序/新增项目未保存”
if (typeof window !== 'undefined') {
  const onHide = () => useProjectsStore().flushProfile()
  window.addEventListener('pagehide', onHide)
  window.addEventListener('beforeunload', onHide)
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') useProjectsStore().flushProfile()
  })
}
