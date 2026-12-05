"""消息通知回调（Webhook）：外部系统调用本接口触发邮件通知。

- GET  /api/callback?id=<回调ID>&title=xxx&content=xxx&dst=xxx&project=xxx
- POST /api/callback?id=<回调ID>  （id 放 URL；title/content/dst/project 放请求体：JSON 或表单）
- POST /api/callback             （id/title/content/dst/project 全放请求体：JSON 或表单）
  公开接口，无需登录，凭 id 鉴权到对应账号；用该账号的 SMTP 配置发信。
  id 来自 callback_ids 表：一个账号可绑定多个 id，每条可带备注（备注只用于账号侧识别，
  不影响鉴权本身）。所有 id 同时有效；删掉某条 id 后该 id 立即失效。
  同一个 id 全站唯一（大小写敏感），支持任意字符（含中文/符号），长度 1-64。
  - title 作邮件主题、content 作邮件正文；
  - dst 可选：合法则发往 dst，缺省/留空发往账号配置的收件邮箱；
  - project 可选：项目名。填了就【在照常发信之后】额外投递一条远程任务——
    标题取 title、描述取 content、开始时间取本次回调的服务器时刻，
    由网页端/APP 端认领后写进该项目（桌面小组件只读，永不认领）。
    project 缺省时行为与旧版完全一致，只发邮件不建任务；
  - dst 非法或发送失败：给账号配置的收件邮箱发一封「报错回显」邮件；
    回显邮件发送失败则仅记录日志，不重试、不影响响应。
  - POST 请求里 title/content/dst/project 也可以写在 URL 查询串上（请求体优先、
    查询串兜底）。这样「project 拼在 URL、正文放 JSON 体」的写法无需改造即可建任务。

字段别名归一化（外部系统字段名可不同，无需改造对方）：
  - content 也认 body/text/message/msg/description/summary/detail/data/payload 等；
  - title 也认 subject/heading/name/event/msg_type 等；
  - dst 也认 to/email/target/recipient 等；
  - project 也认 project_name/projectName/category/分类/项目 等；
  - 自动递归下探嵌套对象（如企业微信 {"text":{"content":...}}、飞书 {"content":{"text":...}}，最多 3 层）；
  - POST 未命中任何内容字段时，把整个请求体序列化作为正文兜底，保证邮件内容不为空。
  想增加识别的字段名：在下方 _TITLE_KEYS / _CONTENT_KEYS / _DST_KEYS / _PROJECT_KEYS 元组里追加即可。

账号侧接口（需登录，供设置页管理回调 ID 列表；列表为空即等于未开启回调）：
- GET    /api/callback/info  查询当前账号的全部回调 ID（含备注）
- POST   /api/callback/ids   添加一个回调 ID（自定义、全站唯一；备注只在添加时填写，之后不可修改）
- DELETE /api/callback/ids   删除一个回调 ID（?id=...，删除后立即失效）
"""

import json
import sqlite3
import urllib.parse
from datetime import datetime, timedelta, timezone
from email.utils import parseaddr

from fastapi import APIRouter, Depends, Query, Request, Response
from fastapi.responses import JSONResponse

from ..audit import client_ip, log_action
from ..auth import get_username
from ..db import get_conn
from ..schemas import (
    CALLBACK_ID_LIMIT,
    CALLBACK_ID_MAX_LEN,
    CALLBACK_REMARK_MAX_LEN,
    CallbackIdAddRequest,
)
from ..services import pending_tasks as pending_svc
from ..services.mailer import send_callback_email, send_callback_error_email
from ..services.notifier import make_rcpt

router = APIRouter(prefix="/api", tags=["callback"])

# 北京时间：落库时间戳与其它表保持一致（ISO 秒级）
_TZ = timezone(timedelta(hours=8))


def _is_valid_email(addr: str) -> bool:
    """宽松邮箱校验：必须有 @，且 @ 后域名含点，供回调 dst 使用。"""
    addr = (addr or "").strip()
    if not addr or "@" not in addr:
        return False
    _, real = parseaddr(addr)
    if not real or "@" not in real:
        return False
    domain = real.rsplit("@", 1)[1]
    return bool(domain) and "." in domain


def _smtp_dns_hint(exc: Exception) -> str:
    """SMTP 域名解析失败（如 getaddrinfo / Name or service not known）时给出自查提示。"""
    text = str(exc).lower()
    keywords = (
        "getaddrinfo", "name or service not known", "gaierror",
        "temporary failure in name resolution", "nodename nor servname",
    )
    if any(k in text for k in keywords):
        return "（提示：服务器无法解析 SMTP 域名，多为服务器本机网络/DNS 问题；请在服务器上执行 nslookup smtp.qq.com 检查，或设置环境变量 MEIDAY_SMTP_HOST 指向可解析的 SMTP 地址）"
    return ""


def _clip(text: str, limit: int) -> str:
    """压缩为单行并按长度截断（detail 字段整体还有 2000 字符上限）。"""
    text = " ".join((text or "").split())
    return text if len(text) <= limit else text[:limit] + "…"


def _callback_params(title: str, content: str, project: str = "") -> str:
    """回调请求携带的原始参数摘要，用于「外部回调触发」请求级日志（原样呈现，空值标 '(空)'）。"""
    t = _clip(title, 200)
    c = _clip(content, 600)
    p = _clip(project, 100)
    return (
        f"参数标题：{t or '(空)'}；参数正文：{c or '(空)'}"
        + (f"；项目：{p}" if p else "")
    )


def _id_label(cid: str, remark: str = "") -> str:
    """日志里用来区分「这次命中的是哪个回调 ID」的短标签（含备注，便于多 ID 场景排查）。"""
    text = f"回调ID：{_clip(cid, 80)}"
    if remark:
        text += f"（备注：{_clip(remark, 60)}）"
    return text


# =====================================================================
# 字段别名归一化（方案1）
# ---------------------------------------------------------------------
# 外部系统的字段名和本系统语义不一致（如正文用 body 而非 content），
# 这里按【优先级顺序】认领别名：排在前面的字段名优先，取第一个非空值。
#
# 【想增加识别的字段名】→ 在下方对应元组里追加即可，例如：
#   _CONTENT_KEYS = (... "msg_content", "notification_text", ...)
# 追加后，外部系统用该字段名传参也会被识别为邮件正文/主题/收件人。
# 注意：越靠前优先级越高；原标准字段（content/title/dst）永远最优先。
# =====================================================================
_TITLE_KEYS = (
    "title",          # 标准字段
    "subject", "heading", "header", "headline", "name",
    "event", "event_type", "msgtype", "msg_type", "type",
)
_CONTENT_KEYS = (
    "content",        # 标准字段
    "body", "text", "message", "msg", "description",
    "summary", "detail", "data", "payload", "remark", "notice",
    "content_text", "content_plain", "plain",
)
_DST_KEYS = (
    "dst",            # 标准字段
    "to", "to_email", "email", "target", "recipient",
    "send_to", "notify_email", "mail", "mail_to", "address",
)
# 项目名（可选）：填了就额外投递一条远程任务到该项目。
# 注意 "name"/"type" 等宽泛别名不能放进来——它们常被 title 用作事件名，会误判成项目。
_PROJECT_KEYS = (
    "project",        # 标准字段
    "project_name", "projectName", "projectTitle",
    "category", "category_name", "分类", "项目",
)
# 嵌套对象最多下探层数（如 data.payload.content 这种三层包裹）
_NEST_DEPTH = 3


def _first_string(data, keys: tuple, depth: int = 0) -> str:
    """按 keys 优先级取第一个非空值：先查当前层直接键，再按值顺序递归下探嵌套（最多 _NEST_DEPTH 层）。"""
    if data is None or depth > _NEST_DEPTH:
        return ""
    if isinstance(data, dict):
        for k in keys:
            v = data.get(k)
            if isinstance(v, str):
                if v.strip():
                    return v
            elif isinstance(v, (int, float)) and not isinstance(v, bool):
                return str(v)
        for v in data.values():
            found = _first_string(v, keys, depth + 1)
            if found:
                return found
    elif isinstance(data, list):
        for item in data[:5]:
            found = _first_string(item, keys, depth + 1)
            if found:
                return found
    return ""


def _payload_fallback(data) -> str:
    """兜底（方案3）：未命中任何内容字段时，把整个请求体序列化为文本，保证邮件正文非空。"""
    try:
        text = json.dumps(data, ensure_ascii=False)
    except Exception:
        text = str(data)
    return _clip(text, 1500)


def _extract_callback_params(
    data,
    *,
    fallback_content: bool = True,
    extra_query: dict | None = None,
) -> tuple[str, str, str, str]:
    """从请求体/查询参数中按别名提取 (title, content, dst, project)。

    - 请求体本身是字符串（如 JSON 字符串 body）：直接当作正文；
    - POST 默认开启兜底（方案3）：未命中 content 且请求体非空时，整个请求体序列化作为正文；
    - GET 关闭兜底（查询参数不该整包进正文），仍支持别名提取；
    - extra_query：URL 查询串参数。POST 请求里这些参数同样参与提取（请求体优先，
      查询串兜底），使「project 等字段放 URL、正文放请求体」的旧写法继续可用；
    - project 为空表示「只要邮件通知」的旧行为，不建任务。
    """
    if isinstance(data, str):
        # 整包即正文：但仍允许从 URL 查询串补齐 title/dst/project，避免「正文放 body、
        # 其余字段放 URL」的组合被吞掉
        query = extra_query or {}
        return (
            _first_string(query, _TITLE_KEYS),
            data,
            _first_string(query, _DST_KEYS),
            _first_string(query, _PROJECT_KEYS).strip(),
        )
    if not isinstance(data, dict):
        data = {}
    query = extra_query or {}
    # 请求体优先：同一字段两处都传时以请求体为准；请求体没有的字段再从查询串取
    title = _first_string(data, _TITLE_KEYS) or _first_string(query, _TITLE_KEYS)
    content = _first_string(data, _CONTENT_KEYS) or _first_string(query, _CONTENT_KEYS)
    dst = _first_string(data, _DST_KEYS) or _first_string(query, _DST_KEYS)
    project = (
        _first_string(data, _PROJECT_KEYS) or _first_string(query, _PROJECT_KEYS)
    ).strip()
    if fallback_content and not content and data:
        content = _payload_fallback(data)
    return title, content, dst, project


# ---------- 回调 ID 的校验与列表（账号侧） ----------

def _clean_callback_id(raw: str) -> tuple[str, str]:
    """归一化并校验回调 ID：去首尾空格、长度 1-64。

    返回 (归一化后的 id, 错误信息)；错误信息为空串表示校验通过。
    字符集不做限制（中文/符号/emoji 均可），但含 # & + 等字符时调用方必须做 URL 编码。
    """
    cid = (raw or "").strip()
    if not cid:
        return "", "回调 ID 不能为空"
    if len(cid) > CALLBACK_ID_MAX_LEN:
        return "", f"回调 ID 最长 {CALLBACK_ID_MAX_LEN} 个字符"
    return cid, ""


def _clean_remark(raw: str) -> tuple[str, str]:
    """归一化并校验备注：去首尾空格、长度不超过上限；允许为空。"""
    remark = (raw or "").strip()
    if len(remark) > CALLBACK_REMARK_MAX_LEN:
        return "", f"备注最长 {CALLBACK_REMARK_MAX_LEN} 个字符"
    return remark, ""


def _callback_ids_of(conn, username: str) -> list[dict]:
    """该账号绑定的全部回调 ID（新添加的排在前面）。"""
    rows = conn.execute(
        "SELECT id, remark, created_at FROM callback_ids WHERE username=? "
        "ORDER BY created_at DESC, id ASC",
        (username,),
    ).fetchall()
    return [
        {"id": r["id"], "remark": r["remark"] or "", "created_at": r["created_at"]}
        for r in rows
    ]


def _callback_payload(conn, username: str) -> dict:
    """账号侧统一响应：enabled 表示是否绑定了任意回调 ID（列表为空即未开启）。"""
    items = _callback_ids_of(conn, username)
    return {"enabled": bool(items), "ids": items}


async def _parse_post_body(request: Request) -> "dict | str":
    """POST 请求体解析：兼容 JSON body 与表单（application/x-www-form-urlencoded）。

    JSON 顶层可能是对象、字符串（整包即正文）或其它标量，原样返回，交给 _extract_callback_params 归一化。
    表单：urlencoded 用标准库直接解析（不依赖 python-multipart，线上环境没装也能生效）；
    multipart/form-data 才走 request.form()（需要 python-multipart，缺失时降级为空字典）。
    """
    ctype = (request.headers.get("content-type") or "").lower()
    try:
        if "application/json" in ctype:
            data = await request.json()
            return data if isinstance(data, (dict, str)) else {}
        if "application/x-www-form-urlencoded" in ctype:
            raw = await request.body()
            parsed = urllib.parse.parse_qs(
                raw.decode("utf-8", "replace"), keep_blank_values=True
            )
            return {k: v[0] if v else "" for k, v in parsed.items()}
        form = await request.form()
        return {k: str(v) for k, v in form.items()}
    except Exception:
        return {}


async def _echo_error(
    cred: dict,
    *,
    title: str,
    content: str,
    target: str,
    reason: str,
    ip: str,
    username: str,
    method: str,
    path: str,
) -> None:
    """报错回显：把失败原因发往账号配置的收件邮箱（收件邮箱留空则回落发件邮箱）；回显本身失败仅记日志。"""
    rcpt = make_rcpt(dict(cred))
    try:
        await send_callback_error_email(
            cred["smtp_user"],
            cred["smtp_pass"],
            rcpt,
            title=title,
            content=content,
            target=target,
            reason=reason,
            ip=ip,
        )
        log_action(
            "email_send", username=username, method=method, path=path, status=200,
            ip=ip,
            detail=f"回调报错回显 收件 {rcpt}：{reason[:120]}；邮件标题：{_clip(title,200)}；正文预览：{_clip(content,300)}",
        )
    except Exception as exc:
        log_action(
            "email_fail", username=username, method=method, path=path, status=500,
            ip=ip,
            detail=f"回调报错回显发送失败：{_clip(str(exc),300)}；邮件标题：{_clip(title,200)}；正文预览：{_clip(content,300)}",
        )


async def _handle_callback(
    request: Request,
    method: str,
    path: str,
    id: str,
    title: str,
    content: str,
    dst: str,
    project: str = "",
) -> JSONResponse:
    ip = client_ip(request)
    try:
        return await _handle_callback_impl(
            request, method, path, id, title, content, dst, project, ip
        )
    except Exception:
        # /api/callback 已加入中间件 _SKIP_PATHS，这里兜底补一条 500 请求日志，
        # 避免未预期异常在网页日志/服务器日志里完全不可见
        log_action(
            "外部回调触发", username=None, method=method, path=path, status=500,
            ip=ip, detail="服务端异常",
        )
        raise


async def _handle_callback_impl(
    request: Request,
    method: str,
    path: str,
    id: str,
    title: str,
    content: str,
    dst: str,
    project: str,
    ip: str,
) -> JSONResponse:
    cid = (id or "").strip()
    # 一次查询即可拿到「归属账号 + 备注 + 该账号 SMTP 配置」；查不到 id 即无效。
    with get_conn() as conn:
        owner = conn.execute(
            "SELECT username, remark FROM callback_ids WHERE id=?", (cid,)
        ).fetchone()
        cred = None
        if owner is not None:
            smtp = conn.execute(
                "SELECT username, smtp_user, smtp_pass, notify_email FROM smtp_creds WHERE username=?",
                (owner["username"],),
            ).fetchone()
            # 账号从未配置过 SMTP 时该行可能不存在：用空值占位，交给下方统一判定「发不出去」
            cred = dict(smtp) if smtp else {
                "username": owner["username"],
                "smtp_user": "",
                "smtp_pass": "",
                "notify_email": "",
            }
    if owner is None:
        # 无效 ID：无法归属到任何账号，保留一条匿名请求日志（仅服务器/数据库可见），
        # 与旧行为一致，网页操作日志页不展示（username 为空）
        log_action(
            "外部回调触发", username=None, method=method, path=path, status=403,
            ip=ip, detail=f"无效的回调 ID：{_clip(cid, 80)}",
        )
        return JSONResponse(status_code=403, content={"ok": False, "detail": "无效的回调 ID"})
    username = owner["username"]
    remark = owner["remark"] or ""
    id_label = _id_label(cid, remark)

    # 实际发信时的邮件主题/正文（含空值兜底），与收件人收到的邮件一致；
    # raw 则是请求携带的原始参数，便于对照"调用方传了什么"与"邮件发出了什么"
    subject = (title or "").strip() or "【MeiDay 通知】"
    body = (content or "").strip() or "（无内容）"
    raw = _callback_params(title, content, project)

    def _log_trigger(status: int, detail: str) -> None:
        """请求级日志：归属到该回调 ID 所属账号，网页操作日志可见。"""
        log_action(
            "外部回调触发", username=username, method=method, path=path, status=status,
            ip=ip, detail=detail,
        )

    if not (cred["smtp_user"] and cred["smtp_pass"] and make_rcpt(dict(cred))):
        # 收件邮箱留空时不拦：发送时回落到发件邮箱。只有“发件邮箱/授权码缺失”、
        # 或连收件人都无法确定（发件邮箱也为空）时才发不出去，直接返回明确原因。
        _log_trigger(400, f"{id_label}；该账号未配置可用的发件邮箱/授权码（未发信）；{raw}")
        return JSONResponse(
            status_code=400,
            content={"ok": False, "detail": "该账号未配置可用的发件邮箱或授权码，无法发送（请在设置页填写发件邮箱与 SMTP 授权码）"},
        )

    target = (dst or "").strip()
    if target and not _is_valid_email(target):
        # dst 非法：不发送正文邮件，向账号收件邮箱回显报错
        _log_trigger(400, f"{id_label}；dst 收件邮箱格式不正确，未发送；{raw}")
        await _echo_error(
            cred, title=title, content=content, target=target,
            reason="dst 邮箱格式不正确", ip=ip, username=username,
            method=method, path=path,
        )
        return JSONResponse(status_code=400, content={"ok": False, "detail": "dst 邮箱格式不正确"})

    # 收件人：dst 优先 → 收件邮箱 → 发件邮箱（收件邮箱留空时）
    to = target or make_rcpt(dict(cred))
    try:
        await send_callback_email(cred["smtp_user"], cred["smtp_pass"], to, title, content)
    except Exception as exc:
        log_action(
            "email_fail", username=username, method=method, path=path, status=500,
            ip=ip,
            detail=f"回调发送失败 收件 {to}；{id_label}；邮件标题：{_clip(subject,200)}；邮件正文：{_clip(body,600)}；错误：{_clip(str(exc),300)}",
        )
        _log_trigger(500, f"{id_label}；回调发送失败 收件 {to}；{raw}")
        reason = f"邮件发送失败：{exc}{_smtp_dns_hint(exc)}"
        await _echo_error(
            cred, title=title, content=content, target=to,
            reason=reason, ip=ip, username=username,
            method=method, path=path,
        )
        # 邮件失败也不阻断远程建任务：任务投递与邮件通知是两条独立的通道
        queued = _enqueue_task(username, title, content, project, ip, method, path)
        return JSONResponse(
            status_code=500,
            content={"ok": False, "detail": "邮件发送失败", "task_queued": queued},
        )

    _log_trigger(200, f"{id_label}；回调通知 收件 {to}；{raw}")
    log_action(
        "email_send", username=username, method=method, path=path, status=200,
        ip=ip,
        detail=f"回调通知 收件 {to}；{id_label}；邮件标题：{_clip(subject,200)}；邮件正文：{_clip(body,600)}",
    )
    queued = _enqueue_task(username, title, content, project, ip, method, path)
    return JSONResponse(content={"ok": True, "sent_to": to, "task_queued": queued})


def _enqueue_task(
    username: str,
    title: str,
    content: str,
    project: str,
    ip: str,
    method: str,
    path: str,
) -> bool:
    """有项目名时投递一条远程任务（邮件之后执行）；投递异常不影响本次回调结果。

    注意：调用方没传 title 时这里【保留空串】，不再预填「【MeiDay 通知】」占位名。
    原因：占位名会让客户端无法区分「外部系统没填标题」与「外部系统正好就传了这几个字」，
    而前者需要由客户端用正文自动生成任务名（AI 起名，见前端 utils/aiNaming.ts）。
    邮件主题的占位名不受影响（发信链路自己会兜底）。
    """
    if not project:
        return False
    try:
        pending_svc.enqueue(
            username,
            project_name=project,
            title=(title or "").strip(),
            content=content or "",
        )
        return True
    except Exception as exc:
        log_action(
            "远程任务投递失败", username=username, method=method, path=path, status=500,
            ip=ip, detail=f"入队失败 项目：{_clip(project,100)}；{_clip(str(exc),300)}",
        )
        return False


@router.get("/callback")
async def callback_get(
    request: Request,
    id: str = Query(default=""),
    title: str = Query(default=""),
    content: str = Query(default=""),
    dst: str = Query(default=""),
    project: str = Query(default=""),
):
    """公开回调入口（GET）：?id=回调ID&title=主题&content=正文&dst=可选收件邮箱&project=可选项目名；
    title/content/dst/project 支持常见别名（如 ?body=正文&subject=主题&to=收件邮箱&project_name=项目名）
    """
    # 读取全部查询参数（含未声明的别名键，如 body/subject/to），再按别名提取
    params = dict(request.query_params)
    params.setdefault("title", title)
    params.setdefault("content", content)
    params.setdefault("dst", dst)
    params.setdefault("project", project)
    t, c, d, p = _extract_callback_params(params, fallback_content=False)
    return await _handle_callback(request, "GET", "/api/callback", id, t, c, d, p)


@router.post("/callback")
async def callback_post(
    request: Request,
    id: str = Query(default=""),
):
    """公开回调入口（POST）：id 可放 URL（?id=）或请求体（JSON/表单，URL 优先）；
    title/content/dst/project 优先从请求体提取，也认 URL 查询串（请求体优先）——
    外部系统常把 project 等简单字段拼在 URL、正文放请求体，这种写法同样生效。
    支持常见字段别名（如 body/text/message/subject/project_name），可自动下探嵌套对象；
    未命中内容字段时兜底为整个请求体文本（方案3）。
    带 project 时在发信之后额外投递一条远程任务。
    """
    data = await _parse_post_body(request)
    body_id = str(data.get("id", "")) if isinstance(data, dict) else ""
    # 查询串参数：只取出与回调字段相关的键参与归一化（含 id 也没关系，提取时不会被误用）
    query = dict(request.query_params)
    title, content, dst, project = _extract_callback_params(data, extra_query=query)
    return await _handle_callback(
        request,
        "POST",
        "/api/callback",
        id or body_id,
        title,
        content,
        dst,
        project,
    )


@router.get("/callback/info")
def get_callback_info(response: Response, username: str = Depends(get_username)):
    """查询当前账号的全部回调 ID（含备注）；敏感配置，禁止缓存。空列表 = 未开启回调。"""
    response.headers["Cache-Control"] = "no-store"
    with get_conn() as conn:
        return _callback_payload(conn, username)


@router.post("/callback/ids")
def add_callback_id(
    body: CallbackIdAddRequest,
    response: Response,
    username: str = Depends(get_username),
):
    """添加一个自定义回调 ID（可带备注）。id 全站唯一（大小写敏感），支持任意字符，长度 1-64。"""
    response.headers["Cache-Control"] = "no-store"
    cid, err = _clean_callback_id(body.id)
    if err:
        return JSONResponse(status_code=400, content={"ok": False, "detail": err})
    remark, rerr = _clean_remark(body.remark)
    if rerr:
        return JSONResponse(status_code=400, content={"ok": False, "detail": rerr})
    with get_conn() as conn:
        owner = conn.execute("SELECT username FROM callback_ids WHERE id=?", (cid,)).fetchone()
        if owner is not None:
            detail = (
                "该回调 ID 你已添加过，无需重复添加"
                if owner["username"] == username
                else "该回调 ID 已被其他账号占用，请换一个"
            )
            return JSONResponse(status_code=409, content={"ok": False, "detail": detail})
        count = conn.execute(
            "SELECT COUNT(1) AS c FROM callback_ids WHERE username=?", (username,)
        ).fetchone()["c"]
        if count >= CALLBACK_ID_LIMIT:
            return JSONResponse(
                status_code=400,
                content={"ok": False, "detail": f"最多绑定 {CALLBACK_ID_LIMIT} 个回调 ID，请先删除不用的"},
            )
        now = datetime.now(_TZ).isoformat(timespec="seconds")
        try:
            conn.execute(
                "INSERT INTO callback_ids (id, username, remark, created_at) VALUES (?,?,?,?)",
                (cid, username, remark, now),
            )
        except sqlite3.IntegrityError:
            # 并发窗口：上面查重之后、写入之前恰好被别的账号抢先添加同名 ID。
            # 唯一主键会挡住重复写入，这里翻译成同样的 409，而不是 500。
            return JSONResponse(
                status_code=409,
                content={"ok": False, "detail": "该回调 ID 已被其他账号占用，请换一个"},
            )
        payload = _callback_payload(conn, username)
    log_action(
        "添加回调ID", username=username, method="POST", path="/api/callback/ids", status=200,
        detail=f"新增 {_id_label(cid, remark)}",
    )
    return {"ok": True, **payload}


@router.delete("/callback/ids")
def remove_callback_id(
    response: Response,
    id: str = Query(default=""),
    username: str = Depends(get_username),
):
    """删除一个回调 ID（删除后该 ID 立即失效，无法再触发任何通知）。"""
    response.headers["Cache-Control"] = "no-store"
    cid, err = _clean_callback_id(id)
    if err:
        return JSONResponse(status_code=400, content={"ok": False, "detail": err})
    with get_conn() as conn:
        owner = conn.execute(
            "SELECT username, remark FROM callback_ids WHERE id=?", (cid,)
        ).fetchone()
        if owner is None or owner["username"] != username:
            return JSONResponse(status_code=404, content={"ok": False, "detail": "未找到该回调 ID"})
        remark = owner["remark"] or ""
        conn.execute("DELETE FROM callback_ids WHERE id=? AND username=?", (cid, username))
        payload = _callback_payload(conn, username)
    log_action(
        "删除回调ID", username=username, method="DELETE", path="/api/callback/ids", status=200,
        detail=f"删除 {_id_label(cid, remark)}",
    )
    return {"ok": True, **payload}
