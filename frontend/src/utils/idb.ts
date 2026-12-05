const DB_NAME = 'meiday'
const DB_VERSION = 5

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION)
    req.onupgradeneeded = (e) => {
      const db = req.result
      const oldVersion = (e as IDBVersionChangeEvent).oldVersion
      if (!db.objectStoreNames.contains('profile')) db.createObjectStore('profile')
      if (!db.objectStoreNames.contains('tasks')) db.createObjectStore('tasks')
      if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv')
      if (!db.objectStoreNames.contains('trash')) db.createObjectStore('trash')
      if (!db.objectStoreNames.contains('repeats')) db.createObjectStore('repeats')
      // v3 之前 tasks/trash 缓存未按用户名命名空间，无法归属到具体账号；
      // 升级时一次性清空这些“孤儿”缓存，避免登出/换号后残留脏数据。
      // 注意：onupgradeneeded 内连接仍处于 versionchange 状态，不能用 db.transaction()
      // 开新事务（会抛错导致版本变更事务被中止），必须复用升级事务 req.transaction。
      // 全新数据库（oldVersion === 0）时各仓库刚建好为空，无需清理。
      if (oldVersion > 0 && oldVersion < 4) {
        const tx = req.transaction!
        tx.objectStore('tasks').clear()
        tx.objectStore('trash').clear()
      }
    }
    req.onsuccess = () => {
      const db = req.result
      db.onversionchange = () => db.close()
      resolve(db)
    }
    req.onerror = () => reject(req.error)
  })
}

export async function idbGet<T>(store: string, key: string): Promise<T | undefined> {
  const db = await openDb()
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, 'readonly')
    const req = tx.objectStore(store).get(key)
    req.onsuccess = () => resolve(req.result as T | undefined)
    req.onerror = () => reject(req.error)
  })
}

export async function idbPut(store: string, key: string, value: unknown): Promise<void> {
  const db = await openDb()
  const plain = JSON.parse(JSON.stringify(value))
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, 'readwrite')
    tx.objectStore(store).put(plain, key)
    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(tx.error)
  })
}

export async function idbDel(store: string, key: string): Promise<void> {
  const db = await openDb()
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, 'readwrite')
    tx.objectStore(store).delete(key)
    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(tx.error)
  })
}

/** 返回 store 中 key 以给定前缀开头的所有 key（例如按用户名枚举 tasks 缓存的项目 id，
 *  无需预先知道完整 key 列表；仅遍历 key 不读值，开销小）。 */
export async function idbListKeys(store: string, prefix: string): Promise<string[]> {
  const db = await openDb()
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, 'readonly')
    const req = tx.objectStore(store).openCursor()
    const keys: string[] = []
    req.onsuccess = () => {
      const cursor = req.result
      if (!cursor) return resolve(keys)
      if (typeof cursor.key === 'string' && cursor.key.startsWith(prefix)) keys.push(cursor.key)
      cursor.continue()
    }
    req.onerror = () => reject(req.error)
  })
}
/** 删除某个 store 中 key 以给定前缀开头的所有记录 */
function idbDeletePrefix(store: IDBObjectStore, prefix: string): void {
  const req = store.openCursor()
  req.onsuccess = () => {
    const cursor = req.result
    if (!cursor) return
    if (typeof cursor.key === 'string' && cursor.key.startsWith(prefix)) cursor.delete()
    cursor.continue()
  }
}

/**
 * 清除指定用户在本浏览器上的全部本地缓存（tasks / trash / profile / kv etag）。
 * 用于登出、会话失效（401）等场景，避免旧缓存残留，防止下次登录把过期数据当作
 * 权威数据展示或再次同步回服务端造成冲突。
 */
export async function idbClearUserCache(
  username: string,
  options: { keepCachedData?: boolean } = {},
): Promise<void> {
  if (!username) return
  const db = await openDb()
  const { keepCachedData = false } = options
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(['tasks', 'trash', 'profile', 'kv', 'repeats'], 'readwrite')
    const prefix = `${username}:`
    // keepCachedData=true 用于「断网强制退出」：此时网络收尾没跑完，本地缓存里是唯一一份
    // 还没写进 OSS 的改动（配合 dirty:pids 写前队列，下次登录会重放）。
    // 若这时把缓存清掉，用户刚编辑的内容就彻底丢了，所以只清凭证密文（见文末，永远清）。
    if (!keepCachedData) {
      idbDeletePrefix(tx.objectStore('tasks'), `tasks:${prefix}`)
      idbDeletePrefix(tx.objectStore('trash'), `trash:${prefix}`)
      idbDeletePrefix(tx.objectStore('repeats'), `repeats:${prefix}`)
      idbDeletePrefix(tx.objectStore('kv'), `etag:${prefix}`)
      // Last-Modified 条件请求缓存（读路径 If-Modified-Since 用），与 etag 一一对应，登出一并清除
      idbDeletePrefix(tx.objectStore('kv'), `lm:${prefix}`)
      // 墓碑日志缓存：分片 key 为 tombshard:{username}:{projectId}:{YYYY-MM}，
      // 永久删除长库 key 为 tombpurged:{username}:{projectId}（登出一并清除，避免跨账号残留）
      idbDeletePrefix(tx.objectStore('kv'), `tombstones:${username}:`)
      idbDeletePrefix(tx.objectStore('kv'), `tombshard:${username}:`)
      idbDeletePrefix(tx.objectStore('kv'), `tombpurged:${username}:`)
      // profile 直接用用户名作 key
      tx.objectStore('profile').delete(username)
      // 统计缓存：key 为 `stats:{username}`
      idbDeletePrefix(tx.objectStore('kv'), `stats:${username}`)
      // 同步游标：登出即清除，下次登录以全量同步为准（本地数据缓存已清空，增量会漏未变化项目）
      idbDeletePrefix(tx.objectStore('kv'), `sync:version:${username}`)
    }
    // 本地凭证密文缓存（离线解锁用）：登出即清除，避免换号/重新登录后残留旧账号密文
    //（无论是否保留数据缓存，这份密文都必须清掉）
    idbDeletePrefix(tx.objectStore('kv'), `creds:${username}`)
    // 注意：sync:pending:{username}（待发上报队列）刻意保留，登出时先尽力冲刷；
    // 若当时离线，下次同账号登录会补报，避免其它设备漏掉这次变更。

    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(tx.error)
  })
}

/** 清除指定用户的「时间胶囊（回收站）」全部本地缓存（trash 数据 + 对应 etag）。
 *  退出时间胶囊页时调用：连同内存数据一并释放，下次进入重新从 OSS 下载。
 *  只清 trash 相关键，不动任务/重复模板/档案缓存。 */
export async function idbClearTrashUserCache(username: string): Promise<void> {
  if (!username) return
  const db = await openDb()
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(['trash', 'kv'], 'readwrite')
    idbDeletePrefix(tx.objectStore('trash'), `trash:${username}:`)
    // 只清 trash 相关 etag（etag:user:pid:trash[:month]），保留任务/重复模板的 etag
    const kv = tx.objectStore('kv')
    const req = kv.openCursor()
    req.onsuccess = () => {
      const cursor = req.result
      if (!cursor) return
      const key = cursor.key
      if (
        typeof key === 'string' &&
        key.includes(':trash') &&
        (key.startsWith(`etag:${username}:`) || key.startsWith(`lm:${username}:`))
      ) {
        cursor.delete()
      }
      cursor.continue()
    }
    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(tx.error)
  })
}
