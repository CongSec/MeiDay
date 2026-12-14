import asyncio
import json
import logging
from datetime import datetime, timedelta, timezone

from ..audit import log_action
from ..db import get_conn
from .mailer import send_reminder_email
from .repeat_calendar import add_days, compute_next_reminder, diff_days_key

TZ = timezone(timedelta(hours=8))
FAIL_LIMIT = 5

# 启动即作废：进程启动时调用一次 expire_stale_reminders()（见 main.lifespan），
# 把停机期间已到点、从未发出的提醒作废，不再补发欠账。
# 之前的漏洞：_run_cycle 只跳过“提醒时间还没到”的行，没有下限，于是停服 N 天后
# 第一轮会把欠账当待发；重复任务还按周期一天一封地爬（见 _advance_or_delete），
# 表现为“重启后连续收到一串过期提醒邮件”。

logger = logging.getLogger("meiday.reminder_worker")

# 发信失败进度（每个提醒 = username + task_id + subtask_id + reminder_time 一条）
# 持久化在 reminder_failures 表：进程重启【不会】清空，避免“重启就绕过失败上限、反复发错误邮件”。
# 内存里的 fail_counts / suppressed 只是本进程的缓存，按需从库里加载。
fail_counts: dict[tuple[str, str, str, str], int] = {}
suppressed: set[tuple[str, str, str, str]] = set()
_failures_loaded = False

# 内存状态上限：超过该数量直接整体清空缓存，避免进程长期运行导致内存无限增长（BUG-34）。
# 注意：只清内存缓存，库里仍保留真实进度，下次访问会重新加载回来。
_MAX_KEYS = 1000


def _load_failures() -> None:
    """从 reminder_failures 表加载失败进度到内存缓存（进程启动后首次使用或缓存被清空时）。"""
    global _failures_loaded
    with get_conn() as conn:
        rows = conn.execute(
            "SELECT username, task_id, subtask_id, reminder_time, fail_count, suppressed "
            "FROM reminder_failures"
        ).fetchall()
    for r in rows:
        key = (r["username"], r["task_id"], r["subtask_id"], r["reminder_time"])
        if r["fail_count"]:
            fail_counts[key] = int(r["fail_count"])
        if r["suppressed"]:
            suppressed.add(key)
    _failures_loaded = True


def _trim_state() -> None:
    """缓存只增不减会无限占用内存；超过阈值时清空内存缓存，下次使用再从库里加载。"""
    global _failures_loaded
    if len(fail_counts) > _MAX_KEYS or len(suppressed) > _MAX_KEYS:
        fail_counts.clear()
        suppressed.clear()
        _failures_loaded = False


def _record_failure(key: tuple[str, str, str, str], count: int) -> None:
    """把失败次数落库（重启后仍生效）；达到上限时同时标记“停止重试”。"""
    username, task_id, subtask_id, reminder_time = key
    is_suppressed = 1 if key in suppressed else 0
    with get_conn() as conn:
        conn.execute(
            "INSERT INTO reminder_failures "
            "(username, task_id, subtask_id, reminder_time, fail_count, suppressed, updated_at) "
            "VALUES (?,?,?,?,?,?,?) "
            "ON CONFLICT(username, task_id, subtask_id, reminder_time) DO UPDATE SET "
            "fail_count=excluded.fail_count, suppressed=excluded.suppressed, updated_at=excluded.updated_at",
            (username, task_id, subtask_id, reminder_time, count, is_suppressed,
             datetime.now(TZ).isoformat(timespec="seconds")),
        )


def _clear_failure(key: tuple[str, str, str, str]) -> None:
    """发送成功（或提醒已推进/删除）后清理该提醒的失败进度。"""
    username, task_id, subtask_id, reminder_time = key
    with get_conn() as conn:
        conn.execute(
            "DELETE FROM reminder_failures WHERE username=? AND task_id=? AND subtask_id=? AND reminder_time=?",
            (username, task_id, subtask_id, reminder_time),
        )


def _parse(t: str) -> datetime:
    dt = datetime.fromisoformat(t)
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=TZ)
    return dt


def _prune_processed(rule: dict, cur_date: str) -> dict:
    """推进后剪枝：早于/等于当前提醒日的已处理日期不再需要（推进只会向前，不会回退）。"""
    kept = sorted({str(x) for x in (rule.get("processedDates") or []) if x and x > cur_date})
    out = dict(rule)
    if kept:
        out["processedDates"] = kept
    else:
        out.pop("processedDates", None)
    return out


def _advance_or_delete(conn, row: dict, rule: dict | None) -> None:
    """按周期规则把提醒行推进到下一个「未处理」重复日（跳过 processedDates 中已单日完成/删除的日期）；
    规则结束 / 无法推进 / 规则损坏时删除该行（周期提醒停止）。推进时剪掉已过的已处理日期。"""
    if not rule:
        conn.execute(
            "DELETE FROM reminders WHERE username=? AND task_id=? AND subtask_id=? AND reminder_time=?",
            (row["username"], row["task_id"], row["subtask_id"], row["reminder_time"]),
        )
        return
    nxt, offset = compute_next_reminder(rule, row["reminder_time"])
    if nxt:
        shifted_start = add_days(row["start_time"], offset) if row["start_time"] else row["start_time"]
        shifted_end = add_days(row["end_time"], offset) if row["end_time"] else row["end_time"]
        rule = _prune_processed(rule, row["reminder_time"][:10])
        conn.execute(
            "UPDATE reminders SET reminder_time=?, start_time=?, end_time=?, is_reminded=0, repeat_rule=? "
            "WHERE username=? AND task_id=? AND subtask_id=? AND reminder_time=?",
            (nxt, shifted_start, shifted_end, json.dumps(rule, ensure_ascii=False),
             row["username"], row["task_id"], row["subtask_id"], row["reminder_time"]),
        )
    else:
        conn.execute(
            "DELETE FROM reminders WHERE username=? AND task_id=? AND subtask_id=? AND reminder_time=?",
            (row["username"], row["task_id"], row["subtask_id"], row["reminder_time"]),
        )


# 启动作废时把重复提醒推进到未来：单条最多推进多少个周期。
# 正常规则每个周期都有前进（daily 每日、weekly 每周…），停机几年也只是几百次；
# 该上限只用于兜底异常规则（如被篡改的超大 interval），避免启动时循环失控。
_EXPIRE_MAX_ADVANCE = 5000


def _advance_past(conn, row, rule: dict | None, now: datetime) -> str:
    """把「已过期」的重复提醒推进到第一个严格晚于 now 的重复日；无法推进则删除该行。

    返回 "advanced"（已推进到未来）或 "deleted"（周期结束/规则损坏，提醒停止）。
    与 _advance_or_delete 的区别：这里一次跳到未来、越过停机期间所有错过的重复日，
    而不是一次只推进一个周期——否则停服 N 天就会按周期每分钟补发一封。
    """
    username, task_id = row["username"], row["task_id"]
    subtask_id, reminder_time = row["subtask_id"], row["reminder_time"]
    if not rule:
        conn.execute(
            "DELETE FROM reminders WHERE username=? AND task_id=? AND subtask_id=? AND reminder_time=?",
            (username, task_id, subtask_id, reminder_time),
        )
        return "deleted"
    cur = reminder_time
    nxt = None
    for _ in range(_EXPIRE_MAX_ADVANCE):
        n2, _off = compute_next_reminder(rule, cur)
        if not n2:
            break
        cur = n2
        if _parse(cur) > now:
            nxt = cur
            break
    if not nxt:
        # 规则已结束（endAfter 已过 / dates 用尽 / 无法推进）：与 worker 正常推进一致，删除该行
        conn.execute(
            "DELETE FROM reminders WHERE username=? AND task_id=? AND subtask_id=? AND reminder_time=?",
            (username, task_id, subtask_id, reminder_time),
        )
        return "deleted"
    offset = diff_days_key(reminder_time[:10], nxt[:10])
    shifted_start = add_days(row["start_time"], offset) if row["start_time"] else row["start_time"]
    shifted_end = add_days(row["end_time"], offset) if row["end_time"] else row["end_time"]
    rule = _prune_processed(rule, nxt[:10])
    conn.execute(
        "UPDATE reminders SET reminder_time=?, start_time=?, end_time=?, is_reminded=0, repeat_rule=? "
        "WHERE username=? AND task_id=? AND subtask_id=? AND reminder_time=?",
        (nxt, shifted_start, shifted_end, json.dumps(rule, ensure_ascii=False),
         username, task_id, subtask_id, reminder_time),
    )
    return "advanced"


def expire_stale_reminders(now: datetime | None = None) -> None:
    """启动即作废：把停机期间已到点、尚未发出的提醒一次处理掉，不再补发。

    口径（与 /api/reminders/sync 对「提醒时间已过」的处理保持一致）：
      - 非重复提醒：直接标记 is_reminded=1（过期作废，永不补发）；
      - 重复提醒：跳过所有已错过的重复日，推进到第一个严格晚于当前时刻的日期，
        保持时分不变、起止时间同步顺延，周期链条不断；规则结束/损坏/无法推进则删除该行；
      - 同时清理这些旧时间对应的发信失败进度（内存 + reminder_failures）：
        旧时间不再有意义，避免「连续失败已停止重试」的抑制状态连累推进后的新时间。

    不写 sent_reminders：这些邮件并未真的发出，记成「已发送」会污染历史
    （worker 只依据 is_reminded 判定待发，is_reminded=1 已足够让两处都不再发信）。

    说明：只处理 is_reminded=0 且 reminder_time <= now 的行；未来的提醒、已发送的行、
    解析失败的行一律不动（解析失败的行 worker 本来就会永远跳过，发不出去）。
    只在进程启动时调用一次；启动之后的到点提醒仍按原逻辑正常发送。
    """
    now = now or datetime.now(TZ)
    expired = advanced = dropped = 0
    notes: dict[str, list[str]] = {}
    with get_conn() as conn:
        rows = conn.execute("SELECT * FROM reminders WHERE is_reminded=0").fetchall()
        for row in rows:
            rt = row["reminder_time"]
            if not rt:
                continue
            try:
                due = _parse(rt)
            except ValueError:
                continue
            if due > now:
                continue
            key = (row["username"], row["task_id"], row["subtask_id"], rt)
            # 旧提醒时间的失败进度不再有意义（时间已作废或被推进）：内存与库一起清，
            # 否则被抑制的旧 key 会一直留在内存里，挡住未来同名时间的提醒。
            fail_counts.pop(key, None)
            suppressed.discard(key)
            conn.execute(
                "DELETE FROM reminder_failures "
                "WHERE username=? AND task_id=? AND subtask_id=? AND reminder_time=?",
                key,
            )
            name = " ".join((row["name"] or "").split()) or row["task_id"]
            rule = None
            if row["repeat_rule"]:
                try:
                    rule = json.loads(row["repeat_rule"])
                except Exception:
                    rule = None
            try:
                if rule:
                    if _advance_past(conn, row, rule, now) == "advanced":
                        advanced += 1
                        note = f"{name}@{rt}→已跳过错过的重复日"
                    else:
                        dropped += 1
                        note = f"{name}@{rt}→周期已结束，提醒停止"
                else:
                    conn.execute(
                        "UPDATE reminders SET is_reminded=1 "
                        "WHERE username=? AND task_id=? AND subtask_id=? AND reminder_time=? "
                        "AND is_reminded=0",
                        key,
                    )
                    expired += 1
                    note = f"{name}@{rt}→过期作废"
            except Exception as exc:
                # 脏数据兜底：宁可标记「已提醒」（不发信），也不能让启动失败，
                # 更不能把过期提醒留在待发状态（下一轮轮询就会把它发出去）。
                logger.warning(
                    "启动作废提醒失败，改为标记已提醒 username=%s task_id=%s reminder_time=%s: %s",
                    row["username"], row["task_id"], rt, exc,
                )
                conn.execute(
                    "UPDATE reminders SET is_reminded=1 "
                    "WHERE username=? AND task_id=? AND subtask_id=? AND reminder_time=? "
                    "AND is_reminded=0",
                    key,
                )
                expired += 1
                note = f"{name}@{rt}→数据异常，已作废"
            notes.setdefault(row["username"], []).append(note)
    # 事务提交后再写审计日志（log_action 自己开连接，放在事务内会与写锁互等）
    for username, items in notes.items():
        detail = "；".join(items)
        if len(detail) > 1500:
            detail = detail[:1500] + f"…（共 {len(items)} 条）"
        log_action("提醒过期", username=username, detail=detail)
    if expired or advanced or dropped:
        logger.info(
            "启动清理：过期提醒作废 %d 条、重复提醒推进到未来 %d 条、周期结束删除 %d 条",
            expired, advanced, dropped,
        )


async def _run_cycle() -> None:
    _trim_state()
    if not _failures_loaded:
        _load_failures()
    now = datetime.now(TZ)
    with get_conn() as conn:
        rows = conn.execute(
            "SELECT * FROM reminders WHERE is_reminded=0"
        ).fetchall()
        creds = {
            r["username"]: r
            for r in conn.execute("SELECT * FROM smtp_creds").fetchall()
        }
        # 清理失败进度里已经没有对应提醒行的记录（提醒被删除/推进/完成后不再需要）：
        # 既防表无限增长，也保证同一提醒时间被重新设置时从 0 重新计数。
        conn.execute(
            "DELETE FROM reminder_failures WHERE NOT EXISTS ("
            "SELECT 1 FROM reminders r WHERE r.username=reminder_failures.username "
            "AND r.task_id=reminder_failures.task_id AND r.subtask_id=reminder_failures.subtask_id "
            "AND r.reminder_time=reminder_failures.reminder_time)"
        )

    for row in rows:
        if not row["reminder_time"]:
            continue
        key = (row["username"], row["task_id"], row["subtask_id"], row["reminder_time"])
        if key in suppressed:
            continue
        try:
            rt = _parse(row["reminder_time"])
        except ValueError:
            continue
        if rt > now:
            continue
        cred = creds.get(row["username"])
        if not cred:
            continue
        # 收件邮箱留空时用发件邮箱；发件邮箱/授权码缺失则无法发信，跳过（不报错、不重试）。
        smtp_user = (cred["smtp_user"] or "").strip()
        smtp_pass = (cred["smtp_pass"] or "").strip()
        rcpt = (cred["notify_email"] or "").strip() or smtp_user
        if not (smtp_user and smtp_pass and rcpt):
            continue
        # 路径一修复：该提醒日已被「单日完成/删除」（repeatProcessed，客户端随 repeat_rule
        # 以 processedDates 上报）——不发信，直接把行推进到下一个未处理重复日。
        # 这里也覆盖了「行已停在已处理日、客户端新规则尚未覆盖到」的竞态窗口：
        # 即便推进逻辑已跳过 processedDates，若行恰好落在已处理日上，也绝不能发信。
        if row["repeat_rule"]:
            try:
                rule = json.loads(row["repeat_rule"])
            except Exception:
                rule = None
            if rule:
                processed = {str(x) for x in (rule.get("processedDates") or [])}
                if row["reminder_time"][:10] in processed:
                    with get_conn() as conn:
                        _advance_or_delete(conn, row, rule)
                    continue
        # 原子占位：仅当该提醒仍为“未发送”且提醒时间未被改动时才标记为发送中。
        # rowcount=0 表示本周期内已被处理或行已变化，直接跳过，避免重复发送。
        with get_conn() as conn:
            cur = conn.execute(
                "UPDATE reminders SET is_reminded=1 "
                "WHERE username=? AND task_id=? AND subtask_id=? AND reminder_time=? AND is_reminded=0",
                (row["username"], row["task_id"], row["subtask_id"], row["reminder_time"]),
            )
        if cur.rowcount == 0:
            continue
        try:
            await send_reminder_email(
                smtp_user, smtp_pass, rcpt, dict(row)
            )
        except Exception as exc:
            # 发送失败：回滚占位，下个周期重试；连续失败达上限后停止重试。
            # 失败次数落库（reminder_failures），后端重启后依然生效，不会借重启无限重试。
            with get_conn() as conn:
                conn.execute(
                    "UPDATE reminders SET is_reminded=0 "
                    "WHERE username=? AND task_id=? AND subtask_id=? AND reminder_time=? AND is_reminded=1",
                    (row["username"], row["task_id"], row["subtask_id"], row["reminder_time"]),
                )
            fail_counts[key] = fail_counts.get(key, 0) + 1
            log_action(
                "email_fail", username=row["username"],
                detail=f"收件 {rcpt}；任务ID：{row['task_id']}；子任务ID：{row['subtask_id'] or '-'}；提醒时间 {row['reminder_time']}；第 {fail_counts[key]} 次失败：{exc}",
            )
            if fail_counts[key] >= FAIL_LIMIT:
                suppressed.add(key)
                log_action(
                    "email_suppressed", username=row["username"],
                    detail=f"任务ID：{row['task_id']}；子任务ID：{row['subtask_id'] or '-'}；提醒时间 {row['reminder_time']}；连续失败 {FAIL_LIMIT} 次，停止重试（重启后仍不重试）",
                )
                logger.error(
                    "提醒邮件连续失败 %d 次，停止重试 username=%s task_id=%s reminder_time=%s: %s",
                    FAIL_LIMIT, row["username"], row["task_id"], row["reminder_time"], exc,
                )
            else:
                logger.warning(
                    "发送提醒邮件失败 username=%s task_id=%s reminder_time=%s: %s",
                    row["username"], row["task_id"], row["reminder_time"], exc,
                )
            _record_failure(key, fail_counts[key])
            continue
        # 发送成功：清理该 key 的失败进度（内存 + 库），避免状态无限累积。
        fail_counts.pop(key, None)
        suppressed.discard(key)
        _clear_failure(key)
        # 发送成功：记录审计日志并写入 sent_reminders 历史，防止重复发信。
        log_action(
            "email_send", username=row["username"],
            detail=f"收件 {rcpt}；任务ID：{row['task_id']}；子任务ID：{row['subtask_id'] or '-'}；提醒时间 {row['reminder_time']}",
        )
        with get_conn() as conn:
            conn.execute(
                "INSERT OR IGNORE INTO sent_reminders "
                "(username, task_id, subtask_id, reminder_time, sent_at) VALUES (?,?,?,?,?)",
                (row["username"], row["task_id"], row["subtask_id"], row["reminder_time"],
                 datetime.now(TZ).isoformat(timespec="seconds")),
            )

        # 重复提醒：发完本封邮件后按周期规则把 reminder_time 推进到下一次（跳过已处理日）。
        # 服务器每行只存一条规则（JSON），不预注册未来 N 条提醒；
        # 用户一周不打开 App，worker 每天仍会按时推进并发信。
        # 删除任务 / 去掉重复 / 清除提醒后，同步会删除该行，全部提醒即停止。
        if row["repeat_rule"]:
            try:
                rule = json.loads(row["repeat_rule"])
            except Exception:
                rule = None
            with get_conn() as conn:
                _advance_or_delete(conn, row, rule)
            # 提醒时间已推进到下一次：旧的失败进度不再适用，清理掉，
            # 避免“上一次连续失败被抑制”连累下一次提醒。
            _clear_failure(key)


async def reminder_worker(interval: float = 60.0) -> None:
    while True:
        try:
            await _run_cycle()
        except Exception:
            logger.exception("提醒 worker 循环执行异常")
        # 对齐到每个周期的墙钟起点（默认每分钟的第 1 秒）后再 sleep：
        # 若用固定间隔从启动时刻累计，轮询点会随时间漂移，HH:MM:00 的提醒可能
        # 拖到下一分钟才被发现；按墙钟对齐后，55 分到点的提醒会在 55:00 第 1 秒
        # 被轮询到并立即发信，误差只剩当轮处理耗时本身。
        await asyncio.sleep(max(0.0, interval - datetime.now().second % interval))
