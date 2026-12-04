import ipaddress
import logging
import os
import re
from datetime import datetime, timedelta, timezone
from typing import Optional

from fastapi import Request

from .db import get_conn

TZ = timezone(timedelta(hours=8))
logger = logging.getLogger("meiday.audit")

# 日志默认保留天数（可经 settings 表调整，自动清理按此保留）
DEFAULT_LOG_RETENTION_DAYS = 30
RETENTION_KEY = "log_retention_days"

# 归档/删除时的分批大小：每批独立事务、提交后立即释放写锁。
# SQLite（WAL）同一时刻只允许一个写者，写锁从第一条写入一直持有到 COMMIT；
# 一次性 DELETE 几十万行会让其它用户的写入排队十几秒并超时（审计日志静默丢失），
# 因此按主键分批删除，把单次写锁压缩到几十毫秒级。
_CLEANUP_BATCH = 2000

# 受信反向代理网段（配合 client_ip 取真实来源 IP，BUG-10 安全加固）。
# 默认仅信任本机回环 127.0.0.1/::1，覆盖 README 描述的「网页版走 Nginx 同源反代」部署；
# 若代理部署在其他主机/网段，可用环境变量 TRUSTED_PROXIES 追加（英文逗号分隔的 IP 或 CIDR）。
_TRUSTED_PROXY_NETWORKS = [
    ipaddress.ip_network(net.strip())
    for net in os.environ.get("TRUSTED_PROXIES", "").split(",")
    if net.strip()
]

# 中间件会审计的请求 -> 中文行为标签（未知请求回退为 "METHOD /path"）。
# 登录/注册/验证码/清理等路径被中间件跳过（见 main._SKIP_PATHS），由各路由自行留痕。
ACTION_LABELS = {
    ("POST", "/api/logout"): "登出",
    ("GET", "/api/me"): "获取用户信息",
    ("PUT", "/api/credentials"): "更新邮箱/存储凭证",
    ("POST", "/api/credentials/oss-check"): "测试 OSS 连接",
    ("PUT", "/api/reminders/sync"): "同步提醒清单",
    ("GET", "/api/logs"): "查看操作日志",
    ("GET", "/api/notify-prefs"): "查询通知设置",
    ("PUT", "/api/notify-prefs"): "更新通知设置",
    ("GET", "/api/callback"): "外部回调触发",
    ("POST", "/api/callback"): "外部回调触发",
    ("GET", "/api/callback/info"): "查询回调设置",
    # 回调 ID 的添加/删除由路由自行写带 id/备注的详细日志（见 main._SKIP_PATHS），
    # 这里保留标签仅用于无身份/异常请求的兜底记录。
    ("POST", "/api/callback/ids"): "添加回调 ID",
    ("DELETE", "/api/callback/ids"): "删除回调 ID",
    # 远程任务投递（消息通知回调带「项目」字段时）：claim 是 2 秒级轮询，不能逐条记请求日志，
    # 因此认领本身不落请求审计（由 services/pending_tasks 在入队/落库/失败时记录业务动作）；
    # 被拒（只读端误调）仍记一条，便于排查。
    ("POST", "/api/pending-tasks/claim"): "认领远程任务",
    ("POST", "/api/pending-tasks/ack"): "远程任务落库",
    ("POST", "/api/pending-tasks/fail"): "远程任务投递失败",
}

# 后台邮件操作的行为名（非 HTTP 请求，由 reminder worker 写入）
EMAIL_ACTIONS = ("email_send", "email_fail", "email_suppressed")


def client_ip(request: Request) -> str:
    """取真实客户端 IP（审计日志、爆破统计、安全邮件均依赖此值）。

    默认使用 TCP 连接对端地址（request.client.host），它由内核给出、不可伪造；
    但部署在受信反向代理（如 README 描述的 Nginx 同源反代）后，对端恒为代理
    地址（本机通常是 127.0.0.1），直接记录将永远拿不到真实来源 IP。

    处理方式（BUG-10 安全加固：既防伪造，又能记录真实外网 IP）：
    - 仅当 TCP 对端是受信代理（本机回环或 TRUSTED_PROXIES 指定网段）时，
      才解析代理透传的 X-Forwarded-For / X-Real-IP；
    - X-Forwarded-For 取【最右侧】的合法 IP：该条目由最后一个受信代理追加，
      客户端只能伪造左侧条目、无法覆盖右侧追加项，因此拿到真实 IP 的同时防伪造；
    - 对端不是受信代理时（客户端直连后端，如 APK 直连局域网 IP），
      一律忽略转发头、用 TCP 对端地址，杜绝伪造头污染审计/爆破统计。
    """
    client = request.client
    if not client:
        return ""
    peer = _normalize_ip(client.host) or client.host
    if _is_trusted_proxy(peer):
        xff = request.headers.get("x-forwarded-for", "")
        if xff:
            for cand in reversed([s.strip() for s in xff.split(",") if s.strip()]):
                cleaned = _normalize_ip(cand)
                if cleaned:
                    return cleaned
        xri = _normalize_ip(request.headers.get("x-real-ip", ""))
        if xri:
            return xri
    return peer


def _is_trusted_proxy(host: str) -> bool:
    """判断 TCP 对端是否属于受信反向代理（本机回环或 TRUSTED_PROXIES 网段）。"""
    if not host:
        return False
    h = host.split("%")[0].strip()  # 去掉 IPv6 zone 后缀（如 fe80::1%eth0）
    if h in ("127.0.0.1", "::1", "localhost"):
        return True
    try:
        addr = ipaddress.ip_address(h)
    except ValueError:
        return False
    return any(addr in net for net in _TRUSTED_PROXY_NETWORKS)


def _normalize_ip(entry: str) -> str:
    """清洗/规范化一个 IP 条目：去掉可能的端口、校验合法、并把 IPv4-mapped IPv6
    （如 ::ffff:10.240.4.186，uvicorn/反代可能上报这种形式）统一成普通 IPv4；
    非法则返回空串（调用方回退对端地址）。"""
    s = (entry or "").strip()
    if not s:
        return ""
    # IPv6 形如 [::1]:port 或 ::1；IPv4 形如 1.2.3.4:port 或 1.2.3.4
    if s.startswith("["):
        s = s.lstrip("[").split("]")[0]
    elif s.count(":") == 1 and s.rsplit(":", 1)[1].isdigit():
        s = s.rsplit(":", 1)[0]
    try:
        addr = ipaddress.ip_address(s)
    except ValueError:
        return ""
    # ::ffff:1.2.3.4 归一化为 1.2.3.4
    if isinstance(addr, ipaddress.IPv6Address) and addr.ipv4_mapped:
        return str(addr.ipv4_mapped)
    return s

def action_label(method: str, path: str) -> str:
    return ACTION_LABELS.get((method, path), f"{method} {path}")


def log_action(
    action: str,
    *,
    username: Optional[str] = None,
    method: str = "",
    path: str = "",
    status: Optional[int] = None,
    ip: str = "",
    user_agent: str = "",
    detail: str = "",
    duration_ms: Optional[int] = None,
    is_security: bool = False,
    is_high_risk: bool = False,
    to_db: bool = True,
) -> None:
    """写入一条审计日志。日志写入失败绝不影响业务请求。

    is_security=True 表示与账号安全相关的记录（如密码登录失败），
    数据库与服务器文件日志都会重点标注，便于排查爆破等安全事件。
    is_high_risk=True 表示更高危的操作（如"显示密钥"），日志使用
    AUDIT-HIGHRISK 前缀与更醒目的标志重点记录，便于安全审计排查。
    to_db=False 表示只写服务器文件日志、跳过数据库 INSERT：中间件用它
    过滤外网爬虫打不存在路径产生的无名 404（这类行对用户不可见，纯占库）。
    """
    user_agent = ""
    try:
        if to_db:
            with get_conn() as conn:
                conn.execute(
                    """INSERT INTO audit_logs
                       (created_at, username, action, method, path, status, ip, user_agent, detail, duration_ms, is_security, is_high_risk)
                       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)""",
                    (
                        datetime.now(TZ).isoformat(timespec="seconds"),
                        username,
                        action,
                        method,
                        path,
                        status,
                        ip,
                        (user_agent or "")[:512],
                        (detail or "")[:2000],
                        duration_ms,
                        1 if is_security else 0,
                        1 if is_high_risk else 0,
                    ),
                )
        # 成功也写一条服务器文件日志（backend/logs/app.log），便于直接 tail 查看；
        # 安全相关记录（is_security）用 WARNING 级别重点记录。
        if is_high_risk:
            prefix = "AUDIT-HIGHRISK"
        elif is_security:
            prefix = "AUDIT-SECURITY"
        else:
            prefix = "AUDIT"
        log = logger.warning if (is_security or is_high_risk) else logger.info
        log(
            "%s action=%s username=%s ip=%s method=%s path=%s status=%s duration=%sms detail=%s",
            prefix, action, username or "-", ip or "-", method or "-", path or "-",
            status if status is not None else "-",
            duration_ms if duration_ms is not None else "-",
            (detail or "")[:200],
        )
    except Exception:
        logger.exception("写入审计日志失败")


def _escape_like(text: str) -> str:
    """转义 LIKE 通配符，让用户输入按字面匹配（百分号 % 与下划线 _ 不再生效）。"""
    return text.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


def _normalize_end(end: str) -> str:
    """把起止输入规范化，保证时间范围按【闭区间】命中。

    created_at 存储为秒级 ISO（如 2026-10-08T09:30:00+08:00），字符串直接可比；
    前端 datetime-local 只给到分钟（2026-10-08T09:30），若不做处理，
    `created_at <= '...T09:30'` 会漏掉该分钟内 09:30:00 之后的日志。
    因此按输入精度自动补到该区间末尾（分钟补 :59.999，秒补 .999），
    使结束值大于该时刻内任意秒级时间戳。无法识别时原样返回。
    """
    e = end.strip()
    if not e:
        return ""
    if re.fullmatch(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}", e):
        return e + ".999"
    if re.fullmatch(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}", e):
        return e + ":59.999"
    if re.fullmatch(r"\d{4}-\d{2}-\d{2}", e):
        return e + "T23:59:59.999"
    return e


def _build_log_where(
    *,
    username: str = "",
    action: str = "",
    ip: str = "",
    security: str = "",
    start: str = "",
    end: str = "",
    keyword: str = "",
    exclude: tuple[str, ...] = (),
) -> tuple[str, list]:
    """构造操作日志查询的 WHERE 子句与参数。

    exclude 用于「分面计数」：把某个维度自身的筛选条件排除掉，使该维度的计数
    只反映「在其他筛选条件下还有多少条」（见 query_log_facets）。
    """
    where: list[str] = []
    params: list = []
    if username:
        where.append("username=?")
        params.append(username)
    if action and "action" not in exclude:
        where.append("action=?")
        params.append(action)
    if ip and "ip" not in exclude:
        where.append("ip=?")
        params.append(ip)
    if security in ("0", "1") and "security" not in exclude:
        where.append("is_security=?")
        params.append(int(security))
    start = start.strip()
    end = end.strip()
    if start:
        where.append("created_at >= ?")
        params.append(start)
    if end:
        where.append("created_at <= ?")
        params.append(_normalize_end(end))
    keyword = keyword.strip()
    if keyword:
        like = f"%{_escape_like(keyword)}%"
        # 时间同时匹配原始 ISO 与前端显示形态（T→空格）；状态按文本匹配（如搜 200）
        where.append(
            "("
            "username LIKE ? ESCAPE '\\' "
            "OR action LIKE ? ESCAPE '\\' "
            "OR method LIKE ? ESCAPE '\\' "
            "OR path LIKE ? ESCAPE '\\' "
            "OR ip LIKE ? ESCAPE '\\' "
            "OR detail LIKE ? ESCAPE '\\' "
            "OR created_at LIKE ? ESCAPE '\\' "
            "OR replace(created_at, 'T', ' ') LIKE ? ESCAPE '\\' "
            "OR CAST(status AS TEXT) LIKE ? ESCAPE '\\'"
            ")"
        )
        params.extend([like] * 9)
    clause = f"WHERE {' AND '.join(where)}" if where else ""
    return clause, params


def query_logs(
    *,
    username: str = "",
    action: str = "",
    ip: str = "",
    security: str = "",
    start: str = "",
    end: str = "",
    keyword: str = "",
    limit: int = 100,
    offset: int = 0,
) -> tuple[list[dict], int]:
    """按时间倒序返回操作日志，支持 行为/IP/安全/时间段/关键词 过滤与分页。

    - start/end：对 created_at 闭区间过滤（end 自动补秒/毫秒保证含末区间整条日志）；
    - keyword：对 时间(含空格显示形态)/用户/行为/方式/路径/状态/IP/行为详情(detail)
      做包含匹配（LIKE，按字面匹配），任一命中即返回。
    """
    clause, params = _build_log_where(
        username=username, action=action, ip=ip, security=security,
        start=start, end=end, keyword=keyword,
    )
    with get_conn() as conn:
        total = conn.execute(
            f"SELECT COUNT(*) FROM audit_logs {clause}", params
        ).fetchone()[0]
        rows = conn.execute(
            f"SELECT * FROM audit_logs {clause} ORDER BY id DESC LIMIT ? OFFSET ?",
            [*params, limit, offset],
        ).fetchall()
    items = [dict(r) for r in rows]
    for item in items:
        item.pop("user_agent", None)
    return items, total


def query_log_facets(
    *,
    username: str = "",
    action: str = "",
    ip: str = "",
    security: str = "",
    start: str = "",
    end: str = "",
    keyword: str = "",
) -> dict:
    """「行为 / IP / 安全」三个筛选下拉的分面计数（选项括号里的数字）。

    口径：每个维度的计数 = 其他所有筛选条件都生效、但不含它自己那个筛选时，
    该选项还能查到多少条。因此选了 IP 后行为下拉的数字会跟着缩，反之亦然；
    某个维度自己的选择不会裁掉它自己的候选项（否则选完就只剩一个选项）。

    返回：
    {"actions": {"total", "items": [{"action", "count"}]},
     "ips":     {"total", "items": [{"ip", "count"}]},
     "security":{"total", "safe", "normal"}}
    """
    # 行为：排除 action 自身
    action_clause, action_params = _build_log_where(
        username=username, ip=ip, security=security,
        start=start, end=end, keyword=keyword,
    )
    # IP：排除 ip 自身；空 IP 不参与分类（与旧版 /logs/ips 一致）
    ip_clause, ip_params = _build_log_where(
        username=username, action=action, security=security,
        start=start, end=end, keyword=keyword,
    )
    ip_items_clause = f"{ip_clause} AND ip <> ''" if ip_clause else "WHERE ip <> ''"
    # 安全：排除 security 自身
    sec_clause, sec_params = _build_log_where(
        username=username, action=action, ip=ip,
        start=start, end=end, keyword=keyword,
    )
    with get_conn() as conn:
        action_rows = conn.execute(
            f"SELECT action, COUNT(*) AS cnt FROM audit_logs {action_clause} "
            "GROUP BY action ORDER BY cnt DESC, action",
            action_params,
        ).fetchall()
        ip_rows = conn.execute(
            f"SELECT ip, COUNT(*) AS cnt FROM audit_logs {ip_items_clause} "
            "GROUP BY ip ORDER BY cnt DESC, ip",
            ip_params,
        ).fetchall()
        sec_rows = conn.execute(
            f"SELECT is_security, COUNT(*) AS cnt FROM audit_logs {sec_clause} "
            "GROUP BY is_security",
            sec_params,
        ).fetchall()
        # 全部IP：不筛 IP 时表格里还包含空 IP 的行，单独统计才能与「共 N 条」对上
        ip_total = conn.execute(
            f"SELECT COUNT(*) FROM audit_logs {ip_clause}", ip_params
        ).fetchone()[0]
    action_total = sum(int(r["cnt"]) for r in action_rows)
    sec_total = sum(int(r["cnt"]) for r in sec_rows)
    safe = sum(int(r["cnt"]) for r in sec_rows if r["is_security"] == 1)
    # is_security 为 NULL 的历史行按非安全计，保证 safe + normal == total
    normal = sec_total - safe
    return {
        "actions": {
            "total": action_total,
            "items": [
                {"action": r["action"], "count": int(r["cnt"])} for r in action_rows
            ],
        },
        "ips": {
            "total": int(ip_total),
            "items": [{"ip": r["ip"], "count": int(r["cnt"])} for r in ip_rows],
        },
        "security": {"total": sec_total, "safe": safe, "normal": normal},
    }


def get_all_usernames() -> list[str]:
    """返回全部用户名，供自动清理按用户独立保留遍历。"""
    with get_conn() as conn:
        rows = conn.execute("SELECT username FROM users ORDER BY username").fetchall()
    return [r["username"] for r in rows]


def _retention_key(username: Optional[str] = None) -> str:
    """保留设置按用户隔离：传 username 用个人 key，否则用全局默认 key。"""
    return RETENTION_KEY if not username else f"{RETENTION_KEY}:{username}"


def get_log_retention_days(username: Optional[str] = None) -> int:
    """读取日志保留天数设置（按用户隔离），未设置时回退全局默认，再回退硬编码 30 天。

    查找顺序（settings 表）：
    1. 传了 username 时先读个人 key log_retention_days:{username}；
    2. 个人未设置 → 读全局 key log_retention_days；
    3. 全局也未设置或值非法 → DEFAULT_LOG_RETENTION_DAYS（30）。
    所有取值夹在 1-365 之间。
    """
    keys = []
    if username:
        keys.append(_retention_key(username))  # 个人 key 优先
    keys.append(RETENTION_KEY)  # 全局 key 兜底
    try:
        with get_conn() as conn:
            for key in keys:
                row = conn.execute(
                    "SELECT value FROM settings WHERE key=?", (key,)
                ).fetchone()
                if row and str(row["value"]).isdigit():
                    return max(1, min(365, int(row["value"])))
    except Exception:
        logger.exception("读取日志保留天数失败")
    return DEFAULT_LOG_RETENTION_DAYS


def set_log_retention_days(days: int, username: Optional[str] = None) -> int:
    """保存日志保留天数（1-365 天），仅影响指定用户（传 username 时）或全局默认。"""
    days = max(1, min(365, int(days)))
    with get_conn() as conn:
        conn.execute(
            "INSERT INTO settings (key, value) VALUES (?, ?) "
            "ON CONFLICT(key) DO UPDATE SET value=excluded.value",
            (_retention_key(username), str(days)),
        )
    return days


# ---------- 清理（归档到 audit_logs_backup 后删除） ----------
#
# 并发设计（2h2g 小机器、SQLite 单写者）：
#   1) 先「一次性备份并提交」：INSERT OR IGNORE 天然幂等，备份失败则整体回滚，
#      绝不进入删除阶段 —— 保证「删了一定备份过」；
#   2) 再「按主键分批删除」：每批 _CLEANUP_BATCH 行一个独立事务，提交即释放写锁，
#      其它用户的写入最多等几十毫秒，而不是被一个十几秒的大事务堵住后超时。
#   中途崩溃最坏结果只是「备份里多了几行但没删掉」，下次清理会跳过重复行继续删，
#   不会出现「删了没备份」。调用方（log_cleanup_worker）需在线程中执行本函数，
#   避免阻塞事件循环。


def _archive_for_cleanup(scope_sql: str, scope_params: list, archived_by: str) -> None:
    """把命中 scope 的日志原样复制到 audit_logs_backup（保留原 id），单独事务提交。"""
    now = datetime.now(TZ).isoformat(timespec="seconds")
    with get_conn() as conn:
        conn.execute(
            f"""INSERT OR IGNORE INTO audit_logs_backup
               (id, created_at, username, action, method, path, status, ip,
                user_agent, detail, duration_ms, is_security, is_high_risk,
                acknowledged_at, remind_count, archived_at, archived_by)
               SELECT id, created_at, username, action, method, path, status, ip,
                      user_agent, detail, duration_ms, is_security, is_high_risk,
                      acknowledged_at, remind_count, ?, ?
               FROM audit_logs WHERE {scope_sql}""",
            # 绑定顺序：SELECT 列里的 ?(archived_at, archived_by) 先于 WHERE 里的占位符
            [now, archived_by, *scope_params],
        )


def _delete_for_cleanup(scope_sql: str, scope_params: list) -> int:
    """按主键分批删除命中 scope 的日志，每批独立事务，返回删除总条数。"""
    total = 0
    while True:
        # 1) 只读事务：取本批 id（不持写锁）
        with get_conn() as conn:
            rows = conn.execute(
                f"SELECT id FROM audit_logs WHERE {scope_sql} ORDER BY id LIMIT ?",
                [*scope_params, _CLEANUP_BATCH],
            ).fetchall()
        ids = [int(r["id"]) for r in rows]
        if not ids:
            break
        # 2) 写事务：只删这一批，提交后释放写锁
        marks = ",".join("?" * len(ids))
        with get_conn() as conn:
            cur = conn.execute(f"DELETE FROM audit_logs WHERE id IN ({marks})", ids)
            total += cur.rowcount
        if len(ids) < _CLEANUP_BATCH:
            break
    return total


def delete_logs_older_than(
    days: int,
    *,
    username: Optional[str] = None,
    null_only: bool = False,
) -> int:
    """删除创建时间早于 N 天前的日志，返回删除条数。

    安全留痕：删除前先把过期日志原样复制到 audit_logs_backup 备份表
    （保留原 id，archived_at 记录归档时间；archived_by 为空串表示自动清理触发），
    **备份事务提交成功后**才分批从 audit_logs 删除，确保清理后服务器侧仍有可审计的备份，
    且清理期间不会长时间占用数据库写锁（其它用户仍可正常读写）。

    清理范围（按用户独立保留后由清理 worker 逐用户调用）：
    - username="alice"               → 只清该用户超过其保留期的日志；
    - username=None + null_only=True → 只清无用户名的系统日志（IS NULL 或空串）；
    - username=None + null_only=False → 不限定用户，按同一 cutoff 全量清理（兼容旧行为）。
    """
    cutoff = (datetime.now(TZ) - timedelta(days=days)).isoformat(timespec="seconds")
    if username is not None:
        scope_sql, scope_params = "username = ? AND created_at < ?", [username, cutoff]
    elif null_only:
        scope_sql, scope_params = (
            "(username IS NULL OR username = '') AND created_at < ?",
            [cutoff],
        )
    else:
        scope_sql, scope_params = "created_at < ?", [cutoff]
    _archive_for_cleanup(scope_sql, scope_params, "")
    return _delete_for_cleanup(scope_sql, scope_params)


def clear_user_logs(username: str) -> int:
    """清空【当前用户自己】的操作日志，返回删除条数（不影响其他用户日志）。

    安全留痕：清理执行前，先把该用户当前的全部日志原样复制到 audit_logs_backup
    备份表（保留原 id，并记录归档时间 archived_at 与触发归档的用户 archived_by），
    备份事务提交成功后才分批从 audit_logs 删除，确保用户手动清理后服务器侧仍保留可审计的备份，
    且清理大日志量时不会长时间锁住数据库、影响其他用户。
    """
    scope_sql, scope_params = "username = ?", [username]
    _archive_for_cleanup(scope_sql, scope_params, username)
    return _delete_for_cleanup(scope_sql, scope_params)
