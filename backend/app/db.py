import os
import sqlite3
from datetime import datetime, timedelta, timezone
from pathlib import Path

# 数据目录：Docker 部署时用环境变量 MEIDAY_DATA_DIR 指定（镜像内默认 /data），
# 未设置时保持原行为（backend/ 目录下 dev.db），不影响本地开发。
DATA_DIR = Path(os.environ.get("MEIDAY_DATA_DIR", str(Path(__file__).resolve().parent.parent)))
DB_PATH = DATA_DIR / "dev.db"

SCHEMA = """
CREATE TABLE IF NOT EXISTS users (
    username TEXT PRIMARY KEY,
    argon2_hash TEXT NOT NULL,
    salt TEXT NOT NULL,
    encrypted_creds TEXT,
    creds_updated_at TIMESTAMP,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    -- 认证方案版本：0=旧版 argon2(明文密码)，1=argon2(SHA-256(password)) 校验子
    auth_version INTEGER NOT NULL DEFAULT 1,
    -- 登录防爆破：连续密码错误计数 / 最近一次失败时间 / 锁定截止时间
    failed_attempts INTEGER NOT NULL DEFAULT 0,
    last_failed_at TEXT,
    locked_until TEXT
);

CREATE TABLE IF NOT EXISTS smtp_creds (
    username TEXT PRIMARY KEY REFERENCES users(username) ON DELETE CASCADE,
    smtp_user TEXT NOT NULL,
    smtp_pass TEXT NOT NULL,
    notify_email TEXT NOT NULL,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- 消息通知回调 ID：一个账号可绑定多个 ID（每条带备注），外部系统凭 ID 调用
-- /api/callback 触发邮件通知。id 为全站唯一主键（大小写敏感、支持任意字符）；
-- 账号删除时级联清理。是否「开启回调」不再单独存开关：表里有记录即为开启。
CREATE TABLE IF NOT EXISTS callback_ids (
    id TEXT PRIMARY KEY,
    username TEXT NOT NULL REFERENCES users(username) ON DELETE CASCADE,
    remark TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_callback_ids_user ON callback_ids(username);

CREATE TABLE IF NOT EXISTS notify_prefs (
    username TEXT PRIMARY KEY REFERENCES users(username) ON DELETE CASCADE,
    login_success INTEGER NOT NULL DEFAULT 1,
    login_failed INTEGER NOT NULL DEFAULT 1,
    key_view INTEGER NOT NULL DEFAULT 1,
    -- 隐私日记通知：进入成功/失败默认开启，可进入日记后在日记设置里开关（仅前端隐藏入口）
    diary_unlock_success INTEGER NOT NULL DEFAULT 1,
    diary_unlock_failed INTEGER NOT NULL DEFAULT 1,
    -- AI 自动起名总开关：默认开启；关闭后前端不再发起任何大模型请求
    ai_title_enabled INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS reminders (
    username TEXT NOT NULL REFERENCES users(username) ON DELETE CASCADE,
    task_id TEXT NOT NULL,
    subtask_id TEXT NOT NULL DEFAULT '',
    project_id TEXT,
    name TEXT NOT NULL,
    description TEXT,
    start_time TEXT,
    end_time TEXT,
    reminder_time TEXT,
    is_reminded INTEGER DEFAULT 0,
    -- 重复任务提醒规则（JSON）：服务器只存这一条规则，发完邮件后自行按周期推进提醒时间
    repeat_rule TEXT,
    PRIMARY KEY (username, task_id, subtask_id)
);

CREATE TABLE IF NOT EXISTS sessions (
    token TEXT PRIMARY KEY,
    username TEXT NOT NULL REFERENCES users(username) ON DELETE CASCADE,
    expires_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sent_reminders (
    username TEXT NOT NULL REFERENCES users(username) ON DELETE CASCADE,
    task_id TEXT NOT NULL,
    subtask_id TEXT NOT NULL DEFAULT '',
    reminder_time TEXT NOT NULL,
    sent_at TEXT NOT NULL,
    PRIMARY KEY (username, task_id, subtask_id, reminder_time)
);

CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS audit_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    created_at TEXT NOT NULL,
    username TEXT,
    action TEXT NOT NULL,
    method TEXT,
    path TEXT,
    status INTEGER,
    ip TEXT,
    user_agent TEXT,
    detail TEXT,
    duration_ms INTEGER,
    is_security INTEGER DEFAULT 0,
    is_high_risk INTEGER DEFAULT 0,
    acknowledged_at TEXT,
    remind_count INTEGER DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_logs(created_at);
CREATE INDEX IF NOT EXISTS idx_audit_username ON audit_logs(username);
CREATE INDEX IF NOT EXISTS idx_audit_action ON audit_logs(action);

-- 备份日志表：用户手动清空自己的操作日志、或后台按保留天数自动清理过期日志时，
-- 都先把这些记录原样复制到本表留存（保留原 audit_logs.id，并记录归档时间
-- archived_at 与触发归档的来源 archived_by；archived_by 为空串表示自动清理），
-- 随后才从 audit_logs 删除，保证清理后服务器侧仍有可审计留痕。
CREATE TABLE IF NOT EXISTS audit_logs_backup (
    id INTEGER PRIMARY KEY,            -- 原 audit_logs.id（同一记录不会重复归档）
    created_at TEXT NOT NULL,
    username TEXT,
    action TEXT NOT NULL,
    method TEXT,
    path TEXT,
    status INTEGER,
    ip TEXT,
    user_agent TEXT,
    detail TEXT,
    duration_ms INTEGER,
    is_security INTEGER DEFAULT 0,
    is_high_risk INTEGER DEFAULT 0,
    acknowledged_at TEXT,
    remind_count INTEGER DEFAULT 0,
    archived_at TEXT,                  -- 归档（备份）时间
    archived_by TEXT                   -- 触发备份的来源：手动清空者用户名；空串=自动清理
);
CREATE INDEX IF NOT EXISTS idx_audit_backup_username ON audit_logs_backup(username);
CREATE INDEX IF NOT EXISTS idx_audit_backup_archived ON audit_logs_backup(archived_at);
-- 同步协调中心：每个用户最近发生的资源变更事件（res_type + project_id）。
-- 客户端在 OSS 写入成功后上报；其它设备轮询 /api/sync/state 按版本号增量拉取。
-- 只记录"谁的数据变了"，不存任何业务数据本身。
CREATE TABLE IF NOT EXISTS sync_changes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL REFERENCES users(username) ON DELETE CASCADE,
    res_type TEXT NOT NULL,
    project_id TEXT,
    ts TEXT NOT NULL
);
-- 中心公告：管理员通过发布脚本（publish.py）直接写入，用户登录后弹窗展示。
-- 纯文本标题+内容，不做 Markdown 渲染；用户已读状态走 users.last_seen_announcement_id 游标。
CREATE TABLE IF NOT EXISTS announcements (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL,
    content TEXT NOT NULL,
    created_at TEXT NOT NULL
);
-- 提醒 worker 每 60 秒轮询未发送提醒（is_reminded=0）：联合索引避免大表全表扫描
CREATE INDEX IF NOT EXISTS idx_reminders_due ON reminders(is_reminded, reminder_time);
-- 提醒发信失败进度（跨重启持久化）：同一提醒连续失败达到上限后不再重试。
-- 只存“失败次数 / 已停止重试”这类运行时进度，属于后台任务的保护状态而非用户设置；
-- 发送成功或提醒行消失后由 reminder_worker 删除对应行，避免无限增长。
CREATE TABLE IF NOT EXISTS reminder_failures (
    username TEXT NOT NULL,
    task_id TEXT NOT NULL,
    subtask_id TEXT NOT NULL DEFAULT '',
    reminder_time TEXT NOT NULL,
    fail_count INTEGER NOT NULL DEFAULT 0,
    suppressed INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (username, task_id, subtask_id, reminder_time)
);
CREATE INDEX IF NOT EXISTS idx_sync_changes_user ON sync_changes(username, id);
-- 远程任务投递（消息通知回调带 project 项目名时入队）：服务端不接触业务数据，
-- 只暂存“要在哪个项目下建什么任务”；网页/APP 端认领后写入 OSS，写入成功回执删行。
-- 桌面小组件为只读端，永不认领（见 services/pending_tasks.py 的 client 白名单）。
CREATE TABLE IF NOT EXISTS pending_tasks (
    id               TEXT PRIMARY KEY,
    username         TEXT NOT NULL REFERENCES users(username) ON DELETE CASCADE,
    project_name     TEXT NOT NULL,          -- 项目名（项目元数据在 OSS，服务端不存 id）
    title            TEXT NOT NULL,
    content          TEXT,
    start_time       TEXT NOT NULL,          -- 入队时刻（服务器时间，带时区）
    status           TEXT NOT NULL DEFAULT 'pending',  -- pending | failed
    fail_count       INTEGER NOT NULL DEFAULT 0,
    last_error       TEXT,
    claimed_by       TEXT,                   -- 当前认领的端标识
    claim_expires_at TEXT,                   -- 认领租约到期时刻（过期可被其它端重新认领）
    notified         INTEGER NOT NULL DEFAULT 0,  -- 失败邮件是否已发（只发一次）
    created_at       TEXT NOT NULL
);
-- 「有没有待认领记录」是每轮轮询都要回答的问题（/api/sync/state 的 pending_remote、
-- claim 前的存在性判断），把租约列纳入索引后可覆盖 status='pending' 的判定。
CREATE INDEX IF NOT EXISTS idx_pending_tasks_user ON pending_tasks(username, status, claim_expires_at);
"""


def get_conn() -> sqlite3.Connection:
    conn = sqlite3.connect(DB_PATH, timeout=5.0)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    # WAL：读写不互斥，显著降低并发下的写锁冲突（database is locked）
    conn.execute("PRAGMA journal_mode = WAL")
    # busy_timeout：锁等待最多 10 秒，瞬时竞争时等待而不是直接报错。
    # 日志清理已改为「先提交备份、再分批删除」（见 audit.delete_logs_older_than），
    # 单次写锁的持有时间降到几十毫秒级；这里放宽到 10 秒只是给偶发的重事务留余量，
    # 避免清理/大批量写入时把用户的审计日志静默丢掉。
    conn.execute("PRAGMA busy_timeout = 10000")
    return conn


def _migrate_reminders(conn: sqlite3.Connection) -> None:
    """旧版 reminders 表以 (username, task_id) 为主键、无 subtask_id 列。
    子任务提醒需要 (username, task_id, subtask_id) 三元主键，重建表迁移。"""
    cols = [r["name"] for r in conn.execute("PRAGMA table_info(reminders)").fetchall()]
    if "subtask_id" in cols:
        return
    conn.executescript(
        """
        ALTER TABLE reminders RENAME TO reminders_old;
        CREATE TABLE reminders (
            username TEXT NOT NULL REFERENCES users(username) ON DELETE CASCADE,
            task_id TEXT NOT NULL,
            subtask_id TEXT NOT NULL DEFAULT '',
            project_id TEXT,
            name TEXT NOT NULL,
            description TEXT,
            start_time TEXT,
            end_time TEXT,
            reminder_time TEXT,
            is_reminded INTEGER DEFAULT 0,
            PRIMARY KEY (username, task_id, subtask_id)
        );
        INSERT INTO reminders (username, task_id, subtask_id, project_id, name, description,
                               start_time, end_time, reminder_time, is_reminded)
        SELECT username, task_id, '', project_id, name, description,
               start_time, end_time, reminder_time, is_reminded
        FROM reminders_old;
        DROP TABLE reminders_old;
        """
    )

def _migrate_reminders_repeat_rule(conn: sqlite3.Connection) -> None:
    """旧库 reminders 表没有 repeat_rule 列，启动时补齐（重复任务提醒的周期规则）。"""
    cols = [r["name"] for r in conn.execute("PRAGMA table_info(reminders)").fetchall()]
    if "repeat_rule" not in cols:
        conn.execute("ALTER TABLE reminders ADD COLUMN repeat_rule TEXT")


def _migrate_users_v2(conn: sqlite3.Connection) -> None:
    """安全改造：去掉 users.email 列；新增 auth_version / failed_attempts / last_failed_at / locked_until。

    - email 从未用于登录或通知（通知收件人走 smtp_creds.notify_email），直接删除；
    - 历史账号 argon2 存的是明文密码哈希（legacy），auth_version 置 0；
      该迁移为测试期兼容旧密码格式的历史遗留，正式环境已无此类账号；
    - 新库 SCHEMA 默认 auth_version=1（新注册直接用 verifier）。
    """
    cols = [r["name"] for r in conn.execute("PRAGMA table_info(users)").fetchall()]
    if "email" not in cols:
        return
    old = conn.isolation_level
    conn.isolation_level = None  # 自动提交模式，PRAGMA foreign_keys 才生效
    conn.execute("PRAGMA foreign_keys=OFF")
    try:
        conn.execute(
            """
            CREATE TABLE users_new (
                username TEXT PRIMARY KEY,
                argon2_hash TEXT NOT NULL,
                salt TEXT NOT NULL,
                encrypted_creds TEXT,
                creds_updated_at TIMESTAMP,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                auth_version INTEGER NOT NULL DEFAULT 0,
                failed_attempts INTEGER NOT NULL DEFAULT 0,
                last_failed_at TEXT,
                locked_until TEXT
            )
            """
        )
        conn.execute(
            """
            INSERT INTO users_new (username, argon2_hash, salt, encrypted_creds, creds_updated_at, created_at, auth_version)
            SELECT username, argon2_hash, salt, encrypted_creds, creds_updated_at, created_at, 0 FROM users
            """
        )
        conn.execute("DROP TABLE users")
        conn.execute("ALTER TABLE users_new RENAME TO users")
        conn.execute("PRAGMA foreign_keys=ON")
    finally:
        conn.isolation_level = old


def _migrate_audit_is_security(conn: sqlite3.Connection) -> None:
    """旧库 audit_logs 表没有 is_security 列，启动时补齐（登录失败等重点记录标记）。"""
    cols = [r["name"] for r in conn.execute("PRAGMA table_info(audit_logs)").fetchall()]
    if "is_security" not in cols:
        conn.execute("ALTER TABLE audit_logs ADD COLUMN is_security INTEGER DEFAULT 0")


def _migrate_audit_logs_v2(conn: sqlite3.Connection) -> None:
    """旧库 audit_logs 表没有 is_high_risk 列，启动时补齐。

    - is_high_risk：高危操作（如显示密钥）的显眼标志。
    说明：acknowledged_at / remind_count 为历史“安全弹窗确认”遗留列，
    新版本改为邮件通知后不再使用，仅保留列避免破坏旧库结构。
    """
    cols = [r["name"] for r in conn.execute("PRAGMA table_info(audit_logs)").fetchall()]
    if "is_high_risk" not in cols:
        conn.execute("ALTER TABLE audit_logs ADD COLUMN is_high_risk INTEGER DEFAULT 0")
    if "acknowledged_at" not in cols:
        conn.execute("ALTER TABLE audit_logs ADD COLUMN acknowledged_at TEXT")
    if "remind_count" not in cols:
        conn.execute("ALTER TABLE audit_logs ADD COLUMN remind_count INTEGER DEFAULT 0")


def _migrate_notify_prefs_diary(conn: sqlite3.Connection) -> None:
    """旧库 notify_prefs 表没有隐私日记通知开关列，启动时补齐（默认开启）。

    改密/导出/导入/删除日记通知为安全保护，不可关闭，不设开关列、恒为开启。
    """
    cols = [r["name"] for r in conn.execute("PRAGMA table_info(notify_prefs)").fetchall()]
    if "diary_unlock_success" not in cols:
        conn.execute("ALTER TABLE notify_prefs ADD COLUMN diary_unlock_success INTEGER NOT NULL DEFAULT 1")
    if "diary_unlock_failed" not in cols:
        conn.execute("ALTER TABLE notify_prefs ADD COLUMN diary_unlock_failed INTEGER NOT NULL DEFAULT 1")


def _migrate_notify_prefs_ai(conn: sqlite3.Connection) -> None:
    """旧库 notify_prefs 表没有「AI 自动起名」开关列，启动时补齐（默认开启）。

    只加列、不改任何已有用户的取值：默认值由建表默认值决定，启动一律不介入，
    避免像历史上那样每次重启都把用户自己关掉的开关重新打开。
    """
    cols = [r["name"] for r in conn.execute("PRAGMA table_info(notify_prefs)").fetchall()]
    if "ai_title_enabled" not in cols:
        conn.execute(
            "ALTER TABLE notify_prefs ADD COLUMN ai_title_enabled INTEGER NOT NULL DEFAULT 1"
        )


def _clear_legacy_callback_id(conn: sqlite3.Connection) -> None:
    """一次性清空旧版「单回调 ID」列（smtp_creds.callback_id）。

    旧版每个账号只有一个 10 位随机回调 ID，现在改为 callback_ids 表里的多条自定义 ID
    （带备注）。升级时按既定口径【不迁移】旧 ID：直接清空，让用户按新版自行添加；
    用 settings 表打标记，保证只执行一次，不会每次启动重复执行。
    旧库可能仍有该列（新库已不再建此列），没有该列时只打标记不做 UPDATE。
    """
    done = conn.execute(
        "SELECT 1 FROM settings WHERE key='callback_ids_legacy_cleared'"
    ).fetchone()
    if done:
        return
    cols = [r["name"] for r in conn.execute("PRAGMA table_info(smtp_creds)").fetchall()]
    if "callback_id" in cols:
        conn.execute("UPDATE smtp_creds SET callback_id=NULL WHERE callback_id IS NOT NULL")
    conn.execute(
        "INSERT OR REPLACE INTO settings (key, value) VALUES ('callback_ids_legacy_cleared', '1')"
    )


def _migrate_pending_tasks(conn: sqlite3.Connection) -> None:
    """旧库没有 pending_tasks 表时补齐（远程任务投递，消息通知回调带项目字段时使用）。

    表结构已在 SCHEMA 中定义（CREATE TABLE IF NOT EXISTS），这里只负责：
      - 给「建表早于本功能」的旧库补建索引；
      - 把旧版 (username, status) 索引换成 (username, status, claim_expires_at)：
        后者的前缀已覆盖「该用户还有没有 status='pending' 的记录」这一每轮轮询都要回答的
        判定，索引名不变，其他查询不受影响。旧库启动时自动重建一次（表很小时瞬时完成）。
    """
    schema = conn.execute(
        "SELECT sql FROM sqlite_master WHERE type='index' AND name='idx_pending_tasks_user'"
    ).fetchone()
    if schema is None or "claim_expires_at" not in (schema["sql"] or ""):
        conn.execute("DROP INDEX IF EXISTS idx_pending_tasks_user")
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_pending_tasks_user "
        "ON pending_tasks(username, status, claim_expires_at)"
    )


def _migrate_users_last_seen(conn: sqlite3.Connection) -> None:
    """旧库 users 表没有 last_seen_announcement_id 列，启动时补齐（公告已读游标）。

    已读游标 = 用户已读到哪条公告（公告 id 单调递增），
    /api/announcements/unread 只返回 id 大于游标的公告。
    游标初始化为“当前最新公告 id”：存量用户不弹历史公告，只弹此后新发布的公告；
    新注册用户在注册时同样初始化为当时的最新公告 id（见 routes/auth.py），
    因此新用户也不弹注册前的历史公告。
    """
    cols = [r["name"] for r in conn.execute("PRAGMA table_info(users)").fetchall()]
    if "last_seen_announcement_id" in cols:
        return
    conn.execute(
        "ALTER TABLE users ADD COLUMN last_seen_announcement_id INTEGER NOT NULL DEFAULT 0"
    )
    # 仅首次启用公告功能时执行一次：把游标为 0 的存量用户统一推进到
    # “当前最新公告 id”，避免老用户一登录就被历史公告刷屏（与“新用户不弹历史公告”口径一致）。
    # 注意：此推进只在“加列”那一刻执行，之后每次启动都不再动游标，
    # 否则发布公告后服务器重启会把未登录用户的游标误推进，吞掉新公告。
    max_id = conn.execute(
        "SELECT COALESCE(MAX(id), 0) FROM announcements"
    ).fetchone()[0]
    conn.execute(
        "UPDATE users SET last_seen_announcement_id=? WHERE last_seen_announcement_id=0",
        (max_id,),
    )


def init_db() -> None:
    with get_conn() as conn:
        conn.executescript(SCHEMA)
        _migrate_reminders(conn)
        _migrate_reminders_repeat_rule(conn)
        _migrate_audit_is_security(conn)
        _migrate_audit_logs_v2(conn)
        _migrate_users_v2(conn)
        _migrate_notify_prefs_diary(conn)
        _migrate_notify_prefs_ai(conn)
        _clear_legacy_callback_id(conn)
        _migrate_pending_tasks(conn)
        _migrate_users_last_seen(conn)
        # 注意：这里【不允许】再写任何“无条件覆盖用户设置”的语句。
        # 曾经有两行：
        #   1) UPDATE smtp_creds SET callback_id=NULL ...   → 每次重启都把所有人的消息通知回调关掉；
        #   2) UPDATE notify_prefs SET login_success=1 ...  → 每次重启都把用户关掉的登录成功提醒重新打开。
        # 两者都会让后端重启改变用户自己在系统里做的设置，已移除。
        # 回调 ID 的清空只在升级那一刻执行一次（见 _clear_legacy_callback_id 的 settings 标记）。
        # 开关的默认值由建表默认值（notify_prefs 各列 DEFAULT 1）+ 用户操作决定，启动一律不介入。
        # 如需“升级后一次性改某设置”，必须用 user_version 之类的一次性迁移，且不得在常规启动时执行。
        # 清理已删除用户遗留的孤儿提醒数据（可能来自外键关闭时期写入的旧库），
        # 否则向 sent_reminders 回填会触发外键约束失败，导致启动报错。
        conn.execute(
            "DELETE FROM reminders WHERE username NOT IN (SELECT username FROM users)"
        )
        conn.execute(
            "DELETE FROM sent_reminders WHERE username NOT IN (SELECT username FROM users)"
        )
        # 同上：清掉已删除用户的发信失败进度（孤儿数据，非用户设置）
        conn.execute(
            "DELETE FROM reminder_failures WHERE username NOT IN (SELECT username FROM users)"
        )
        # 同上：清掉已删除用户遗留的回调 ID（旧库外键关闭时期可能留下孤儿行）
        conn.execute(
            "DELETE FROM callback_ids WHERE username NOT IN (SELECT username FROM users)"
        )
        # 迁移历史：把已发送(is_reminded=1)的行回填到 sent_reminders，
        # 避免老数据在下次同步时被当作“未发送”而重新发信。
        now = datetime.now(timezone(timedelta(hours=8))).isoformat(timespec="seconds")
        conn.execute(
            """
            INSERT OR IGNORE INTO sent_reminders (username, task_id, subtask_id, reminder_time, sent_at)
            SELECT username, task_id, subtask_id, reminder_time, ?
            FROM reminders
            WHERE is_reminded=1 AND reminder_time IS NOT NULL AND reminder_time != ''
              AND username IN (SELECT username FROM users)
            """,
            (now,),
        )

# ---------- 同步协调中心（/api/sync） ----------

def get_sync_version(conn: sqlite3.Connection, username: str) -> int:
    """该用户当前的总版本号 = 最近一条 sync_changes 的 id；无记录返回 0。"""
    row = conn.execute(
        "SELECT COALESCE(MAX(id), 0) AS v FROM sync_changes WHERE username=?", (username,)
    ).fetchone()
    return int(row["v"])


def add_sync_changes(username: str, events) -> tuple[int, list[int]]:
    """写入一批变更事件，返回 (该用户最新的总版本号, 本次新插入的事件 id 列表)。

    返回 id 列表是为了让上报方能"精确排除自己刚上报的事件"：若改用总版本号(MAX(id))
    抬本地游标，会连带跳过同一区间内其它设备刚产生、本端尚未拉取的事件（漏同步）。
    """
    if not events:
        with get_conn() as conn:
            return get_sync_version(conn, username), []
    with get_conn() as conn:
        before = get_sync_version(conn, username)
        ts = datetime.now(timezone.utc).isoformat(timespec="seconds")
        conn.executemany(
            "INSERT INTO sync_changes (username, res_type, project_id, ts) VALUES (?,?,?,?)",
            [(username, res_type, project_id, ts) for (res_type, project_id) in events],
        )
        # 同一次隐式写事务内其它连接无法插入，因此 id > before 且属于该用户的行就是本次插入的
        rows = conn.execute(
            "SELECT id FROM sync_changes WHERE username=? AND id>? ORDER BY id ASC",
            (username, before),
        ).fetchall()
        return get_sync_version(conn, username), [int(r["id"]) for r in rows]


def delete_sync_changes_older_than(hours: int) -> int:
    """删除超过保留时长的同步变更事件，返回删除条数（离线设备靠 full_sync 全量补拉）。"""
    cutoff = (datetime.now(timezone.utc) - timedelta(hours=hours)).isoformat(timespec="seconds")
    with get_conn() as conn:
        cur = conn.execute("DELETE FROM sync_changes WHERE ts < ?", (cutoff,))
        return cur.rowcount


def get_unread_announcements(conn: sqlite3.Connection, username: str) -> list:
    """返回某用户的未读公告（id 升序，旧→新，供逐条弹窗）。

    未读 = 公告 id 大于用户已读游标（last_seen_announcement_id）。
    新注册用户游标初始化为注册时的最新公告 id，因此不会收到历史公告。
    传入已打开的连接，便于与同步状态在同一连接内一并查询（合并进轮询响应）。
    """
    row = conn.execute(
        "SELECT last_seen_announcement_id FROM users WHERE username=?", (username,)
    ).fetchone()
    if row is None:
        return []
    last_seen = row["last_seen_announcement_id"] or 0
    rows = conn.execute(
        "SELECT id, title, content, created_at FROM announcements "
        "WHERE id > ? ORDER BY id ASC",
        (last_seen,),
    ).fetchall()
    return [
        {"id": r["id"], "title": r["title"], "content": r["content"], "created_at": r["created_at"]}
        for r in rows
    ]
