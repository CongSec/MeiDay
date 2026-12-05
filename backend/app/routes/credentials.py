import hashlib
import json
import os
import sys
from datetime import datetime, timedelta, timezone

from fastapi import APIRouter, BackgroundTasks, Depends, Request

from ..audit import client_ip, log_action
from ..auth import get_username
from ..db import get_conn
from ..schemas import CredentialsRequest, RemindersSyncRequest
from ..services.notifier import notify_cred_change_email, smtp_ready
from ..services.repeat_calendar import add_days, compute_next_reminder, diff_days_key

router = APIRouter(prefix="/api", tags=["credentials"])

_backend_ua_cache: str | None = None


def _read_machine_id() -> str:
    if sys.platform == "win32":
        try:
            import winreg

            key = winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE, r"SOFTWARE\Microsoft\Cryptography")
            try:
                value = winreg.QueryValueEx(key, "MachineGuid")[0]
            finally:
                winreg.CloseKey(key)
            return value if isinstance(value, str) else ""
        except Exception:
            return ""
    for path in ("/etc/machine-id", "/var/lib/dbus/machine-id"):
        try:
            with open(path, encoding="utf-8") as f:
                value = f.read().strip()
            if value:
                return value
        except Exception:
            continue
    return ""


def backend_ua() -> str:
    global _backend_ua_cache
    if _backend_ua_cache is None:
        raw = os.environ.get("MEIDAY_BACKEND_ID", "").strip() or _read_machine_id()
        fp = hashlib.sha256((raw or "unknown").encode("utf-8")).hexdigest()[:16]
        _backend_ua_cache = f"MeiDay/Backend/{fp}"
    return _backend_ua_cache


def _parse_reminder_time(value: str):
    """解析提醒时间，兼容带时区/不带时区的 ISO 字符串，解析失败返回 None。"""
    try:
        dt = datetime.fromisoformat(value)
    except (TypeError, ValueError):
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone(timedelta(hours=8)))
    return dt


def _iso_gt(a: str, b: str) -> bool:
    """a 的提醒时间是否严格晚于 b（用于判断服务端是否已把重复提醒推进到未来）。"""
    da, db = _parse_reminder_time(a), _parse_reminder_time(b)
    return da is not None and db is not None and da > db


@router.put("/credentials")
def update_credentials(
    body: CredentialsRequest,
    request: Request = None,
    background_tasks: BackgroundTasks = None,
    username: str = Depends(get_username),
):
    """保存（加密）存储凭证与 SMTP 配置。

    安全关键：无论 SMTP 配置是否真的被改动，只要执行到本接口（前端点击「加密保存」），
    就在【写入新配置之前】同步读出旧 SMTP 配置，并用旧配置异步发送一封“临终”安全邮件
    （[{ip}] 正在修改你的账号的密钥配置）。防止攻击者先改掉 SMTP 授权码、再加密保存，
    使通知邮箱失效、安全邮件永远发不出去。首次配置（无旧 SMTP）时提示无法发送，
    但不阻断保存，并记录审计日志。
    """
    ip = client_ip(request) if request else ""
    now = datetime.now(timezone(timedelta(hours=8))).isoformat(timespec="seconds")
    with get_conn() as conn:
        old = conn.execute(
            "SELECT smtp_user, smtp_pass, notify_email FROM smtp_creds WHERE username=?",
            (username,),
        ).fetchone()
        old_smtp = dict(old) if old else None
        conn.execute(
            "UPDATE users SET encrypted_creds=?, creds_updated_at=? WHERE username=?",
            (body.encrypted_creds, now, username),
        )
        if body.smtp_plain is not None:
            # 发件邮箱 / SMTP 授权码 / 收件邮箱均允许留空（设置页文案就是“可留空”），
            # 留空时【原样保存空值】，绝不删除 smtp_creds 整行（删行会连带让提醒/安全邮件
            # 失去配置来源）；
            #   - 是否真能发信由发送时的取值规则决定：收件邮箱留空 → 用发件邮箱；
            #     发件邮箱/授权码缺一 → 发不出去，按失败处理即可，不在这里拦、也不吞掉用户配置。
            smtp = body.smtp_plain
            conn.execute(
                """
                INSERT INTO smtp_creds (username, smtp_user, smtp_pass, notify_email, updated_at)
                VALUES (?,?,?,?,?)
                ON CONFLICT(username) DO UPDATE SET
                    smtp_user=excluded.smtp_user,
                    smtp_pass=excluded.smtp_pass,
                    notify_email=excluded.notify_email,
                    updated_at=excluded.updated_at
                """,
                (username, smtp.smtp_user, smtp.smtp_pass, smtp.notify_email, now),
            )
    if old_smtp and smtp_ready(old_smtp):
        # 用修改前的旧 SMTP 配置发“临终”邮件（响应后异步发送，不影响保存响应速度）
        background_tasks.add_task(notify_cred_change_email, username, old_smtp, ip)
    else:
        # 首次配置（或旧配置缺发件邮箱/授权码）：没有可用凭据发通知，不阻断保存，仅记录审计日志
        log_action(
            "email_suppressed", username=username,
            detail="加密保存：旧配置缺少发件邮箱/授权码，本次无法发送安全通知邮件",
        )
    return {"ok": True}


@router.put("/reminders/sync")
def sync_reminders(body: RemindersSyncRequest, username: str = Depends(get_username)):
    """按“当前已加载的项目”增量替换待提醒清单，并结合 sent_reminders 历史避免重复发送。

    - 仅替换 body.projectIds 内项目的提醒行：未加载项目的行保留不动，
      防止“部分同步”把已发送/待发送的提醒误删，导致稍后加载时重新发信；
    - is_reminded 由 sent_reminders 历史（已发送过的 task_id+subtask_id+reminder_time）
      或当前行状态决定；提醒时间变更视为新提醒，重新发送；
    - 提醒时间已过（新建时把提醒设到过去，或把提醒时间改成过去）直接标记为已过期，
      不再补发邮件，避免“添加/编辑一个提醒时间已过的任务”立刻触发邮件提醒。"""
    with get_conn() as conn:
        old = conn.execute(
            "SELECT task_id, subtask_id, project_id, start_time, end_time, reminder_time, is_reminded, repeat_rule "
            "FROM reminders WHERE username=?",
            (username,),
        ).fetchall()
        old_map = {(r["task_id"], r["subtask_id"], r["reminder_time"]): r["is_reminded"] for r in old}
        old_by_key = {(r["task_id"], r["subtask_id"]): r for r in old}
        sent = {
            (r["task_id"], r["subtask_id"], r["reminder_time"])
            for r in conn.execute(
                "SELECT task_id, subtask_id, reminder_time FROM sent_reminders WHERE username=?",
                (username,),
            ).fetchall()
        }
        if body.projectIds:
            # 逐项删除（而非 IN 拼接）：语义等价且无 SQL 拼接/空串歧义；
            # projectIds 含 '' 时仅删除未分类提醒行（该键表示未分类已加载），
            # 未加载的项目不会被误删（BUG-33）
            for pid in body.projectIds:
                conn.execute(
                    "DELETE FROM reminders WHERE username=? AND project_id=?",
                    (username, pid),
                )
        else:
            # 兼容旧客户端：未提供 projectIds 时全量替换
            conn.execute("DELETE FROM reminders WHERE username=?", (username,))
        # 同一 (task_id, subtask_id) 只能有一行（主键 username+task_id+subtask_id），
        # 取最后一次出现的状态，避免前端/客户端误发重复 id 时因唯一约束直接 500。
        dedup: dict[tuple[str, str], object] = {}
        for t in body.tasks:
            dedup[(t.id, t.subtaskId)] = t
        now = datetime.now(timezone(timedelta(hours=8)))
        for task in dedup.values():
            if not task.reminderTime or task.status != "pending":
                continue
            # 重复任务：服务器只存这一条周期规则（JSON），不预注册未来 N 条提醒；
            # 发完邮件后由 worker 按周期自行推进 reminder_time。
            rule_json = json.dumps(task.repeatRule, ensure_ascii=False) if task.repeatRule else None
            reminder_time = task.reminderTime
            start_time = task.startTime
            end_time = task.endTime
            is_reminded = 0
            if rule_json:
                # 客户端可能带着旧的提醒时间同步（服务器已把重复提醒推进到未来），
                # 若服务器侧的提醒时间严格晚于客户端提交的，说明是“回退同步”，
                # 保留服务器侧的推进状态（时间/起止/is_reminded），避免被客户端覆盖回去。
                # BUG-35 修复：回退保护仅在“客户端提交的这个提醒时间已在 sent_reminders
                # 历史中”（该时间确实已发送过、客户端只是重复同步旧时间）时才启用；
                # 用户把提醒时间改成一个比服务器已推进时间更早的新时间（未发送过）时，
                # 视为真实修改，走下方正常注册/推进逻辑，不再被静默丢弃。
                prev = old_by_key.get((task.id, task.subtaskId))
                prev_rt = prev["reminder_time"] if prev else None
                sent_key = (task.id, task.subtaskId, task.reminderTime)
                if prev_rt and _iso_gt(prev_rt, task.reminderTime) and sent_key in sent:
                    reminder_time = prev_rt
                    start_time = prev["start_time"]
                    end_time = prev["end_time"]
                    is_reminded = prev["is_reminded"]
                else:
                    rt = _parse_reminder_time(task.reminderTime)
                    # BUG-34 纵深防御（覆盖所有客户端 / 旧数据）：指定日期(dates)重复任务，
                    # 若同步上来的提醒日期不在日期列表内（例如编辑日期列表删掉了当天后，
                    # 旧客户端/旧版本仍把“当天 15:00”同步上来），直接注册会让提醒钉在
                    # 非重复日上到点照发。这里把“未来但日期非法”的提醒推进到列表中的下一次
                    # （保时刻）；日期合法或已过期的由下方分支统一处理。
                    if (
                        rt is not None
                        and rt > now
                        and task.repeatRule
                        and task.repeatRule.get("type") == "dates"
                        and task.reminderTime[:10] not in {str(d) for d in (task.repeatRule.get("dates") or [])}
                    ):
                        dates = sorted({str(d) for d in (task.repeatRule.get("dates") or [])})
                        # 路径一修复：已单日完成/删除的日期同样跳过，不与已处理日重复发信
                        processed = {str(x) for x in (task.repeatRule.get("processedDates") or [])}
                        nxt_date = next((d for d in dates if d > task.reminderTime[:10] and d not in processed), None)
                        if nxt_date is None:
                            # 日期列表已无可推进项：不注册该提醒行
                            continue
                        offset = diff_days_key(task.reminderTime[:10], nxt_date)
                        reminder_time = add_days(task.reminderTime, offset)
                        if task.startTime:
                            start_time = add_days(task.startTime, offset)
                        if task.endTime:
                            end_time = add_days(task.endTime, offset)
                    elif rt is not None and rt <= now:
                        # 提醒时间已过（新建时设到过去 / 改成过去）：按规则推进到
                        # 下一个未来时间点，避免刚同步进来就立刻发一封过期邮件。
                        nxt = None
                        cur = task.reminderTime
                        for _ in range(400):
                            n2, _off = compute_next_reminder(task.repeatRule, cur)
                            if not n2:
                                break
                            cur = n2
                            if _parse_reminder_time(cur) > now:
                                nxt = cur
                                break
                        if nxt:
                            reminder_time = nxt
                            offset = diff_days_key(task.reminderTime[:10], nxt[:10])
                            if task.startTime:
                                start_time = add_days(task.startTime, offset)
                            if task.endTime:
                                end_time = add_days(task.endTime, offset)
                        else:
                            # 规则已结束（endAfter 已过）或无法推进：不注册该提醒行
                            continue
            else:
                # 非重复任务：is_reminded 由已发送历史或当前行状态决定；
                # 提醒时间已过（新建时设到过去）直接标记为已过期，不再补发邮件。
                key3 = (task.id, task.subtaskId, task.reminderTime)
                is_reminded = 1 if (key3 in sent or old_map.get(key3, 0)) else 0
                if not is_reminded:
                    rt = _parse_reminder_time(task.reminderTime)
                    if rt is not None and rt <= now:
                        is_reminded = 1
            conn.execute(
                """
                INSERT OR REPLACE INTO reminders
                (username, task_id, subtask_id, project_id, name, description,
                 start_time, end_time, reminder_time, is_reminded, repeat_rule)
                VALUES (?,?,?,?,?,?,?,?,?,?,?)
                """,
                (username, task.id, task.subtaskId, task.projectId, task.name, task.description,
                 start_time, end_time, reminder_time, is_reminded, rule_json),
            )
    return {"ok": True, "count": len([t for t in dedup.values() if t.reminderTime and t.status == "pending"])}


