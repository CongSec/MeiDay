/** 一个任务/子任务附件的元信息（二进制内容直接存于用户 OSS，此处只存元数据） */
export interface AttachmentMeta {
  id: string
  name: string
  size: number
  type: string
  /** OSS 对象 key（位于 users/{username}/attachments/... 下） */
  key: string
  uploadedAt: string
}

export interface Subtask {
  id: string
  name: string
  description: string
  startTime: string
  endTime: string
  reminderTime: string | null
  completed: boolean
  createdAt: string
  updatedAt: string
  /** 排序位置（手动拖拽子任务后写入；缺失时按时间规则自动排序，与主任务 sort 语义一致） */
  sort?: number
  /** 附件列表（旧数据可能缺失，读取时统一补空数组） */
  attachments: AttachmentMeta[]
}

// 列表含 'workday' 仅为兼容 OSS 旧数据；新数据不再使用（与「每个法定工作日」合并，选项已移除）
export type RepeatType = 'daily' | 'weekly' | 'workday' | 'monthly' | 'legalWorkday' | 'yearly' | 'dates'

export const REPEAT_TYPES: RepeatType[] = ['daily', 'weekly', 'monthly', 'yearly', 'legalWorkday', 'dates']

/** 任务重复规则：重复生成的下一次任务，所有属性（名称/描述/时间/子任务/附件）保持一致，仅日期按周期顺延 */
export interface RepeatRule {
  type: RepeatType
  /** 每 N 个周期重复一次（天/周/月/年），默认 1 */
  interval: number
  /** 按周重复时指定星期几（0=周日…6=周六）；为空则按开始日期所在星期 */
  weekdays?: number[]
  /** 按月/按年重复时的日期（1-31，按年重复时 2 月 29 日跳过非闰年），默认按原日期 */
  monthDay?: number
  /** 按年重复时的月份（1-12），默认按开始日期所在月份 */
  yearMonth?: number
  /** 可选：重复到此日期（含）为止，之后不再生成 */
  endAfter?: string
  /** 指定日期重复：在这些特定日期（YYYY-MM-DD，升序去重）各出现一次，不循环 */
  dates?: string[]
  /** 新模型标记：首次出现日（YYYY-MM-DD），作为每周/每月重复的相位锚点；老重复数据无此字段，自动走旧逻辑 */
  start?: string
}

export interface Task {
  id: string
  name: string
  description: string
  startTime: string
  endTime: string
  reminderTime: string | null
  projectId: string
  status: 'pending' | 'completed' | 'deleted'
  isReminded: boolean
  createdAt: string
  updatedAt: string
  /** 排序位置（拖拽排序后写入；旧数据缺失时按统一时间链 提醒 > 开始 > 创建时间 排序） */
  sort?: number
  /** 子任务列表（旧数据可能缺失，读取时统一补空数组） */
  subtasks: Subtask[]
  /** 附件列表（旧数据可能缺失，读取时统一补空数组） */
  attachments: AttachmentMeta[]
  /** 重复规则（旧数据可能缺失，视为不重复） */
  repeat?: RepeatRule
  /** 重复链根任务 id（新重复模型下每个出现都归属同一根任务；旧数据缺失时回退 task.id） */
  repeatRootId?: string
  /** 根任务上记录的「单日已处理」映射：{ 'YYYY-MM-DD': 'completed' | 'deleted' }，
   *  只写在根任务上，表示该重复日已被单独完成/入舱，不再生成待办或显示 */
  repeatProcessed?: Record<string, 'completed' | 'deleted'>
  /** 单日记录标记（只写在回收站 trash 单日记录上）：指向所属重复链根任务与目标日，用于恢复/永久删除时定位 */
  repeatOccurrence?: { rootId: string; date: string; kind: 'completed' | 'deleted' }
  /** 本次完成所对应的「那一次重复出现日」（YYYY-MM-DD）：提前完成未来某次出现时它 != 完成当天，
   *  取消完成时据此精确清除 repeatProcessed 标记（否则标记清不掉，该日永久回不来）。
   *  注意：它只记录出现日，updatedAt 恒为真实完成时刻，两者不可复用。 */
  repeatDoneDay?: string
  /** AI 自动起名待办标记：新建时名字为空 → 置 true，AI 起名成功后置 false。
   *  为 true 的任务在下次打开页面时会被「补名扫描」重新捡起（限 24 小时内、单轮最多 5 条），
   *  用户自己填了名字则立即清除该标记，保证 AI 永远不覆盖人工输入。 */
  aiNamePending?: boolean
}

/** 未分类分组的项目 id：仅回收站「无分类」分组使用（today_trash.json / today_repeats.json / today_order.json）。
 *  已不再有未分类活跃任务（today.json 存储已下线），所有新任务强制归属真实项目。 */
export const UNCATEGORIZED = ''

export interface Project {
  id: string
  name: string
  color: string
  icon: string
}

/** 已删除（放入回收站）的项目：保留原信息用于「恢复整个项目」，deletedAt 为删除时间 */
export interface DeletedProject extends Project {
  deletedAt: string
}

export interface Profile {
  projects: Project[]
  /** 已删除项目（保留元数据以便整项目恢复）；旧数据可能缺失 */
  deletedProjects?: DeletedProject[]
  updated_at: string
}

/** 单月净增记录（过渡期兼容字段用）：v 为该月“完成(+1)/取消完成(-1)”净增量 */
export interface StatsMonthEntry {
  v: number
  ts: string
}

/**
 * 用户统计（全部存于用户 OSS，不上服务器）：
 * - firstProjectAt：首次创建项目时间，一旦写入永不可修改、绝不回填重算；
 * - totalCompleted：累计完成任务数（唯一真值，O(1) 读取，文件体积恒定，不随使用年限增长）；
 * - daily：**过渡期兼容字段**（旧版客户端只认 daily，求和 v 得到累计数），
 *   仅存月键 `YYYY-MM → { v, ts }`；新端确认无旧端写入后由 purgeCompatDaily 删除。
 *
 * 体积约束（用户明确要求）：文件不能随使用时间增长。因此不再保存任何按天明细——
 * 「某天完成了哪些任务」由回收站分片 trash/{YYYY-MM}.json 承担（时间胶囊热力图/趋势图读它）。
 * 注意：禁止任何“清零/从任务列表重算”的逻辑，只能做增量维护。
 */
export interface UserStats {
  /** 首次创建项目时间（东八区 ISO），一旦写入不再修改 */
  firstProjectAt?: string
  /** 累计完成任务数：完成 +1 / 取消完成 -1，只做增量维护，永不从任务列表重算 */
  totalCompleted: number
  /** 兼容旧版客户端的月度净增量：{ '2026-08': { v: 72, ts } }；Σv 恒等于 totalCompleted */
  daily?: Record<string, StatsMonthEntry>
  updated_at: string
}


/** 时间胶囊墓碑日志条目（tombstones.json）：只存 id + updatedAt，不存任务负载。
 *  供多端同步「防复活」使用：active 列表合并时按此集合剔除已被他端完成/删除归档的任务。
 *  updatedAt = 任务离开活跃列表时的 updatedAt（已完成=完成时间；已删除=删除时间）。
 *
 *  另有「永久删除墓碑」：id 形如 `purged:<任务id>`（见 stores/tasks.ts 的 PURGED_TOMBSTONE_PREFIX）。
 *  普通墓碑只挡住「活跃列表」的并集复活；回收站分片合并（多端缓存并集）由 purged 条目挡住。
 *  用 id 前缀而不是新增字段：旧版客户端 prune 时按 {id, updatedAt} 原样保留，标记不会被抹掉。 */
export interface TombstoneEntry {
  id: string
  updatedAt: string
}

/** 隐私日记：附件密文的元信息（二进制密文存于 users/{username}/diary/files/{fileId}） */
export interface DiaryFileRef {
  fileId: string
  name: string
  size: number
  mime: string
  /** 音频时长（秒），仅 audio 消息 */
  duration?: number
}

export type DiaryMessageType = 'text' | 'file' | 'audio'

/** 隐私日记：单条消息（整日文件整体加密，消息内容均为解密后内存态） */
export interface DiaryMessage {
  id: string
  type: DiaryMessageType
  /** 文本消息正文 */
  text?: string
  /** 文件/音频消息的附件引用 */
  file?: DiaryFileRef
  createdAt: string
  /** 追加到历史某天时为 true（聊天框显示「追加」标签） */
  appended?: boolean
}

/** 隐私日记：一次会话（一个批次）的消息内容。
 *  独立加密后存于 users/{username}/diary/YYYY/MM/DD/{batchId}.json，
 *  同一天的多个批次 = 多次进入系统的多份独立文件，互不覆盖。 */
export interface DiaryBatch {
  v: 1
  /** 批次（一次页面会话）的唯一 id；同一次会话跨天的消息在不同日文件夹下共用该 id */
  batchId: string
  messages: DiaryMessage[]
  createdAt: string
  updatedAt: string
}

export interface CredFields {
  ossAk: string
  ossSk: string
  bucket: string
  /** S3 兼容存储服务地址（完整域名或 URL，如 https://oss-cn-beijing.aliyuncs.com / cos.ap-shanghai.myqcloud.com / obs.cn-north-4.myhuaweicloud.com / https://<账号ID>.r2.cloudflarestorage.com） */
  endpoint: string
  smtpUser: string
  smtpPass: string
  notifyEmail: string
  /** AI 自动起名：大模型服务地址（OpenAI 兼容，如 https://dashscope.aliyuncs.com/compatible-mode/v1）
   *  可留空 → 使用内置默认地址。与 OSS/SMTP 凭证一样在浏览器本地加密后上传，服务端只见密文。 */
  aiBaseUrl?: string
  /** AI 自动起名：模型名（如 qwen-vl-max；首图为纯图片任务时该模型必须支持图片输入） */
  aiModel?: string
  /** AI 自动起名：API Key（浏览器直接调用大模型用，服务端拿不到明文） */
  aiKey?: string
  /** 语音识别：模型名（可留空 → 按 AI 服务地址自动选默认语音模型）。
   *  地址与 Key 一律复用上面的 AI 配置，不单独维护一套；只有服务商要求特殊模型名
   *  （如百炼的 qwen3-asr-flash、硅基流动的 SenseVoiceSmall）时才需要在这里填。 */
  asrModel?: string
}

/** 语音接口的三种请求形状（不同服务商只是这三种的组合）：
 *  - deepseek：POST {base}/v1/tools/asr，multipart 里塞 file
 *  - dashscope：POST {base}/chat/completions，消息内容里放 input_audio 的 base64 Data URI
 *  - openai：POST {base}/audio/transcriptions，multipart 里塞 file + model */
export type AsrShape = 'deepseek' | 'dashscope' | 'openai'

/** 重复规则的「草稿」形态（与 RepeatRule 同构，但没有 start 相位锚点：
 *  锚点由前端按“第一次出现的日期”统一计算，避免让模型算日期） */
export interface RepeatDraft {
  type: RepeatType
  interval: number
  weekdays?: number[]
  monthDay?: number
  yearMonth?: number
  dates?: string[]
}

/** 子任务草稿：所有字段都是「用户说到的才有」，没说到一律不填。
 *  时间是「表单本地值」（datetime-local 字符串）；子任务不支持重复。 */
export interface SubtaskDraft {
  name?: string
  description?: string
  /** 开始时间：YYYY-MM-DDTHH:MM */
  start?: string
  /** 截止时间：YYYY-MM-DDTHH:MM */
  end?: string
  /** 提醒时间：YYYY-MM-DDTHH:MM（子任务没有重复规则，提醒恒为完整时间） */
  reminder?: string
}

/** 语音解析出来的任务草稿：全部是「表单本地值」（datetime-local 字符串），
 *  空字符串/undefined 表示「用户没提到、不要填」。 */
export interface TaskDraft {
  name?: string
  description?: string
  /** 开始时间：YYYY-MM-DDTHH:MM */
  start?: string
  /** 截止时间：YYYY-MM-DDTHH:MM（只在语义里明确有结束点时才填） */
  end?: string
  /** 提醒时间：重复任务只用 HH:MM；普通任务用 YYYY-MM-DDTHH:MM */
  reminder?: string
  repeat?: RepeatDraft | null
  /** 命中的项目 id（只会在现有项目里挑；挑不出来为 undefined，交给弹窗默认值） */
  projectId?: string
  /** 子任务草稿：模型只在用户原话明确说出「子任务」时才给。
   *  undefined = 没给（「AI 再改改」时表示保持现有子任务不变）；[] = 明确没有子任务 */
  subtasks?: SubtaskDraft[]
  /** 最初的识别原文（供「AI 再改改」作为上下文；不写进任务） */
  transcript?: string
}

/** 重复任务的“后备模板”：完成后不立刻生成下一次，而是先把下一次出现存成模板，
 *  等 dueDate（东八区 YYYY-MM-DD）当天再由前端物化为实际任务显示。
 *  所有属性与源任务一致，物化时仅日期按周期顺延。 */
export interface RepeatMaster {
  id: string
  projectId: string
  /** 源任务 id：完成重复任务时记录，用于编辑删除重复规则时追溯清理 */ 
  sourceTaskId: string
  /** 重复链根任务 id：该 master 所属的根任务；新数据写入，旧数据缺失时回退 template.repeatRootId ?? id */ 
  rootTaskId: string
  /** 下次应生成（显示）的日期 YYYY-MM-DD（东八区） */
  dueDate: string
  /** 下一次出现的任务模板（pending，时间为该次出现的锚点时间） */
  template: Task
  createdAt: string
  updatedAt: string
  /**
   * 删除墓碑（R4 修复）：规则被删除/自然结束时不再直接从列表移除，
   * 而是标记 deletedAt 保留在列表内传播删除，防止离线端把旧规则通过
   * 「并集合并」写回复活；所有端都合并过一次后由 mergeRepeatMasters 的双端墓碑 GC 掉。
   */
  deletedAt?: string
}
